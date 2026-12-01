import { Buffer } from 'node:buffer'
import { EventEmitter } from 'node:events'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import net from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'

/**
 * `x11-pointer.cjs` 的单测 —— 只测不碰真实 X server 的部分。
 *
 * 这段是**手写的 X11 线协议**：偏移错一格就会把根窗口认成一个随机数，而 CI 没有 X11
 * 可跑。这里用合成缓冲区钉住 setup 应答的两种布局，用替身 socket 跑通
 * 握手 → QueryPointer → 取值 → 超时/重连，并验证鉴权 cookie 的解析。
 */

const requireCjs = createRequire(import.meta.url)
const helper = '../../runtime/electron-helper/'
const x11 = requireCjs(`${helper}x11-pointer.cjs`) as {
  createLinuxPointer: (options?: { intervalMs?: number, display?: string }) => {
    get: () => { x: number, y: number } | null
    start: () => void
    stop: () => void
    probe: () => Promise<{ x: number, y: number }>
  }
  handshake: (display: string) => Promise<{ socket: unknown, root: number }>
  parseRoot: (body: Buffer) => number
  buildQueryPointerReq: (root: number) => Buffer
  readCookie: (display: string) => { family: number, num: string, name: string, data: Buffer } | null
}

/** 合成一个 setup 应答体：定长头 + vendor + formats + 第一块屏幕（只保证 root 字段可读）。 */
function setupBody({ vendor = 'The X.Org Foundation', formats = 1, root = 0x831 } = {}): Buffer {
  const pad = (n: number): number => (4 - (n % 4)) % 4
  const head = Buffer.alloc(16)
  const vendorBuf = Buffer.from(vendor, 'latin1')
  head.writeUInt16LE(vendorBuf.length, 0)
  head.writeUInt16LE(0xFFFF, 2)
  head[4] = 1
  head[5] = formats
  head[6] = 0
  head[7] = 0
  head[8] = 32
  head[9] = 32
  head[10] = 8
  head[11] = 255
  const formatBuf = Buffer.alloc(formats * 8)
  const screen = Buffer.alloc(48)
  screen.writeUInt32LE(root, 0)
  return Buffer.concat([head, vendorBuf, Buffer.alloc(pad(vendorBuf.length)), formatBuf, screen])
}

/** 完整的 setup 应答（8 字节回复头 + setup 体）。 */
function setupReply(root = 0x23F): Buffer {
  const body = setupBody({ root })
  const head = Buffer.alloc(8)
  head[0] = 1
  head.writeUInt16LE(11, 2)
  head.writeUInt16LE((body.length / 4) & 0xFFFF, 6)
  return Buffer.concat([head, body])
}

/** QueryPointer 应答：坐标在偏移 16/18。 */
function queryReply(x: number, y: number): Buffer {
  const reply = Buffer.alloc(32)
  reply[0] = 1
  reply.writeInt16LE(x, 16)
  reply.writeInt16LE(y, 18)
  return reply
}

/** 替身 X11 socket：记录写入；测试通过 onWrite 决定何时回什么。 */
class FakeX11Socket extends EventEmitter {
  writes: Buffer[] = []
  unrefCalls = 0
  private timer: NodeJS.Timeout | null = null
  onWrite: (index: number, chunk: Buffer) => void = () => {}

  setTimeout(ms: number): void {
    if (this.timer)
      clearTimeout(this.timer)
    this.timer = ms > 0 ? setTimeout(() => this.emit('timeout'), ms) : null
  }

  write(chunk: Buffer, callback?: (error?: Error | null) => void): boolean {
    const index = this.writes.push(Buffer.from(chunk)) - 1
    callback?.()
    this.onWrite(index, chunk)
    return true
  }

  unref(): void {
    this.unrefCalls += 1
  }

  destroy(): void {
    if (this.timer)
      clearTimeout(this.timer)
    this.timer = null
  }
}

/** 用假 socket 替换 net.connect；返回恢复函数。 */
function patchConnect(factory: () => FakeX11Socket): () => void {
  const patched = net as { connect: typeof net.connect }
  const original = patched.connect
  patched.connect = (() => factory()) as unknown as typeof net.connect
  return () => {
    patched.connect = original
  }
}

const restores: Array<() => void> = []
afterEach(() => {
  while (restores.length)
    restores.pop()?.()
})

describe('parseRoot —— setup 应答里的根窗口', () => {
  it('标准布局：vendor 紧跟在 16 字节定长头之后', () => {
    expect(x11.parseRoot(setupBody({ root: 0x831 }))).toBe(0x831)
    expect(x11.parseRoot(setupBody({ root: 0x400, formats: 4 }))).toBe(0x400)
  })

  it('个别服务器多 16 字节前缀也能认出来', () => {
    const body = Buffer.concat([Buffer.alloc(16, 0x5A), setupBody({ root: 0x6D0 })])
    expect(x11.parseRoot(body)).toBe(0x6D0)
  })

  it('认不出根窗口时显式抛错，不返回垃圾值', () => {
    expect(() => x11.parseRoot(Buffer.alloc(64))).toThrow(/cannot locate root window/)
  })
})

describe('buildQueryPointerReq', () => {
  it('opcode 38、长度 2、根窗口在偏移 4', () => {
    const request = x11.buildQueryPointerReq(0x831)
    expect([request.length, request[0], request.readUInt16LE(2)]).toEqual([8, 38, 2])
    expect(request.readUInt32LE(4)).toBe(0x831)
  })
})

describe('readCookie —— Xauthority 的 MIT-MAGIC-COOKIE-1', () => {
  const saved = process.env.XAUTHORITY
  afterEach(() => {
    if (saved === undefined)
      delete process.env.XAUTHORITY
    else
      process.env.XAUTHORITY = saved
  })

  /** 按 Xauthority 的字段长度编码一条记录。 */
  function cookieRecord(num: string, data: Buffer): Buffer {
    const field = (value: string): Buffer => {
      const bytes = Buffer.from(value, 'latin1')
      const out = Buffer.alloc(2 + bytes.length)
      out.writeUInt16BE(bytes.length, 0)
      bytes.copy(out, 2)
      return out
    }
    const record = Buffer.concat([
      Buffer.from([0x01, 0x00]), // family = Local
      field(''),
      field(num),
      field('MIT-MAGIC-COOKIE-1'),
      field(data.toString('latin1')),
    ])
    return record
  }

  it('按 DISPLAY 的编号选中对应记录；没有匹配时回落第一条', () => {
    const dir = mkdtempSync(join(tmpdir(), 'dsh-pet-lite-xauth-'))
    const file = join(dir, 'Xauthority')
    const data0 = Buffer.from('0123456789abcdef', 'latin1')
    const data1 = Buffer.from('fedcba9876543210', 'latin1')
    writeFileSync(file, Buffer.concat([cookieRecord('0', data0), cookieRecord('1', data1)]))
    process.env.XAUTHORITY = file
    try {
      expect(x11.readCookie(':0')?.num).toBe('0')
      expect(x11.readCookie(':1')?.data.toString('hex')).toBe(data1.toString('hex'))
      // 没有 :9 的记录时回落第一条（匿名/远程会话的容错）
      expect(x11.readCookie(':9')?.num).toBe('0')
    }
    finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('createLinuxPointer —— 握手 / 查询 / 超时', () => {
  it('握手后 QueryPointer：get() 返回真实坐标，连接 unref 不钉住事件循环', async () => {
    const socket = new FakeX11Socket()
    socket.onWrite = (index) => {
      if (index === 0)
        queueMicrotask(() => socket.emit('data', setupReply(0x23F)))
      else if (index === 1)
        queueMicrotask(() => socket.emit('data', queryReply(612, 488)))
    }
    restores.push(patchConnect(() => {
      queueMicrotask(() => socket.emit('connect'))
      return socket
    }))

    const pointer = x11.createLinuxPointer({ display: ':1', intervalMs: 10_000 })
    pointer.start()
    await new Promise(resolve => setTimeout(resolve, 30))
    expect(pointer.get()).toEqual({ x: 612, y: 488 })
    expect(socket.writes[1][0]).toBe(38)
    expect(socket.unrefCalls).toBeGreaterThanOrEqual(1)
    pointer.stop()
  })

  it('x 侧不回应连接时限时失败，不把轮询永久挂住', async () => {
    restores.push(patchConnect(() => new FakeX11Socket()))
    const started = Date.now()
    await expect(x11.createLinuxPointer({ display: ':0' }).probe()).rejects.toThrow(/X11 connect timeout/)
    expect(Date.now() - started).toBeLessThan(3000)
  })
})
