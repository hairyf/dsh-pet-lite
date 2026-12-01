import { Buffer } from 'node:buffer'
import { EventEmitter } from 'node:events'
import { createRequire } from 'node:module'
import net from 'node:net'
import { afterEach, describe, expect, it } from 'vitest'

/**
 * `x11-taskbar.cjs` 的单测 —— 只测不碰真实 X server 的部分：请求编码、状态合并、
 * GetProperty 应答解析，以及「握手 → InternAtom → GetProperty → ChangeProperty →
 * ClientMessage」整条 EWMH 流程（用替身 socket 跑），失败静默。
 *
 * 这是**手写的 X11 线协议**，字段偏移错一格就会把 SKIP_TASKBAR 写成别的原子，
 * 或者 EventMask 发错让窗口管理器完全收不到消息；CI 没有 X11 可跑，只能用合成
 * 缓冲区钉住字节布局（issue #3 根因 3）。
 */

const requireCjs = createRequire(import.meta.url)
const helper = '../../runtime/electron-helper/'
const taskbar = requireCjs(`${helper}x11-taskbar.cjs`) as {
  applySkipTaskbar: (options: { xid: number, display?: string }) => Promise<boolean>
  decodePropertyAtoms: (reply: Buffer) => number[]
  encodeChangePropertyRequest: (windowId: number, propertyAtom: number, atoms: number[]) => Buffer
  encodeGetPropertyRequest: (windowId: number, propertyAtom: number, type?: number) => Buffer
  encodeInternAtomRequest: (name: string) => Buffer
  encodeSkipTaskbarClientMessage: (rootId: number, windowId: number, stateAtom: number, skipAtom: number) => Buffer
  mergeSkipAtom: (atoms: number[], skipAtom: number) => number[]
}

describe('mergeSkipAtom —— 状态合并', () => {
  it('追加 SKIP_TASKBAR 且保持原顺序', () => {
    expect(taskbar.mergeSkipAtom([0x1, 0x2], 0x3)).toEqual([0x1, 0x2, 0x3])
  })

  it('已存在时不重复追加，且不改写入参', () => {
    const atoms = [0x1, 0x3, 0x2]
    expect(taskbar.mergeSkipAtom(atoms, 0x3)).toEqual([0x1, 0x3, 0x2])
    expect(atoms).toEqual([0x1, 0x3, 0x2])
  })
})

describe('请求编码', () => {
  it('编码 InternAtom：opcode、名称长度与 4 字节对齐', () => {
    const request = taskbar.encodeInternAtomRequest('_NET_WM_STATE')
    expect(request[0]).toBe(16)
    expect(request.readUInt16LE(2)).toBe(6)
    expect(request.readUInt16LE(4)).toBe(13)
    expect(request.subarray(8, 21).toString('latin1')).toBe('_NET_WM_STATE')
  })

  it('编码 GetProperty：读取 _NET_WM_STATE 的 ATOM 列表', () => {
    const request = taskbar.encodeGetPropertyRequest(0x1200004, 0x118)
    expect(request[0]).toBe(20)
    expect(request.readUInt16LE(2)).toBe(6)
    expect(request.readUInt32LE(4)).toBe(0x1200004)
    expect(request.readUInt32LE(8)).toBe(0x118)
    expect(request.readUInt32LE(12)).toBe(4)
  })

  it('编码 ChangeProperty：格式 32、整表替换、数据长度正确', () => {
    const request = taskbar.encodeChangePropertyRequest(0x1200004, 0x118, [0x119, 0x11A])
    expect(request[0]).toBe(18)
    expect(request[1]).toBe(0)
    expect(request.readUInt16LE(2)).toBe(8)
    expect(request.readUInt32LE(4)).toBe(0x1200004)
    expect(request.readUInt32LE(8)).toBe(0x118)
    expect(request.readUInt32LE(12)).toBe(4)
    expect(request.readUInt32LE(16)).toBe(32)
    expect(request.readUInt32LE(20)).toBe(2)
    expect(request.readUInt32LE(24)).toBe(0x119)
    expect(request.readUInt32LE(28)).toBe(0x11A)
  })

  it('编码 ClientMessage：发给根窗口、ADD SKIP_TASKBAR、source=normal', () => {
    const root = 0x831
    const window = 0x1200004
    const request = taskbar.encodeSkipTaskbarClientMessage(root, window, 0x118, 0x11B)
    expect(request[0]).toBe(25)
    expect(request.readUInt16LE(2)).toBe(11)
    expect(request.readUInt32LE(4)).toBe(root)
    expect(request.readUInt32LE(8)).toBe(0x00180000)
    const event = request.subarray(12)
    expect(event[0]).toBe(33)
    expect(event[1]).toBe(32)
    expect(event.readUInt32LE(4)).toBe(window)
    expect(event.readUInt32LE(8)).toBe(0x118)
    expect(event.readUInt32LE(12)).toBe(1)
    expect(event.readUInt32LE(16)).toBe(0x11B)
    expect(event.readUInt32LE(24)).toBe(1)
  })
})

describe('decodePropertyAtoms —— GetProperty 应答布局', () => {
  it('type 在偏移 8、数量在偏移 16、数据从 32 开始', () => {
    const reply = Buffer.alloc(32 + 12)
    reply[0] = 1
    reply[1] = 32
    reply.writeUInt32LE(3, 4)
    reply.writeUInt32LE(4, 8)
    reply.writeUInt32LE(0, 12)
    reply.writeUInt32LE(3, 16)
    reply.writeUInt32LE(0x119, 32)
    reply.writeUInt32LE(0x11A, 36)
    reply.writeUInt32LE(0x11B, 40)
    expect(taskbar.decodePropertyAtoms(reply)).toEqual([0x119, 0x11A, 0x11B])
  })

  it('属性不存在（type=0）时返回空表；非 Reply 字节时抛错', () => {
    const missing = Buffer.alloc(32)
    missing[0] = 1
    missing[1] = 0
    expect(taskbar.decodePropertyAtoms(missing)).toEqual([])

    const error = Buffer.alloc(32)
    error[0] = 0
    expect(() => taskbar.decodePropertyAtoms(error)).toThrow(/GetProperty rejected/)
  })
})

/** 合成 setup 应答体（与 x11-pointer 测试同构，只需 root 字段可读）。 */
function setupReply(root = 0x23F): Buffer {
  const pad = (n: number): number => (4 - (n % 4)) % 4
  const vendor = Buffer.from('The X.Org Foundation', 'latin1')
  const head = Buffer.alloc(16)
  head.writeUInt16LE(vendor.length, 0)
  head[4] = 1
  head[5] = 1
  head[8] = 32
  head[9] = 32
  const body = Buffer.concat([head, vendor, Buffer.alloc(pad(vendor.length)), Buffer.alloc(8), Buffer.alloc(48)])
  body.writeUInt32LE(root, 16 + vendor.length + pad(vendor.length) + 8)
  const reply = Buffer.alloc(8)
  reply[0] = 1
  reply.writeUInt16LE(11, 2)
  reply.writeUInt16LE((body.length / 4) & 0xFFFF, 6)
  return Buffer.concat([reply, body])
}

/** InternAtom 应答：reply[0]=1，atom 在偏移 8。 */
function atomReply(atom: number): Buffer {
  const reply = Buffer.alloc(32)
  reply[0] = 1
  reply.writeUInt32LE(atom, 8)
  return reply
}

/** GetProperty 应答：type=ATOM、value_len 与数据。 */
function propertyReply(atoms: number[]): Buffer {
  const reply = Buffer.alloc(32 + atoms.length * 4)
  reply[0] = 1
  reply[1] = 32
  reply.writeUInt32LE(atoms.length, 4)
  reply.writeUInt32LE(4, 8)
  reply.writeUInt32LE(0, 12)
  reply.writeUInt32LE(atoms.length, 16)
  atoms.forEach((atom, index) => reply.writeUInt32LE(atom, 32 + index * 4))
  return reply
}

class FakeX11Socket extends EventEmitter {
  writes: Buffer[] = []
  onWrite: (index: number, chunk: Buffer) => void = () => {}
  setTimeout(): void {}
  write(chunk: Buffer, callback?: (error?: Error | null) => void): boolean {
    const index = this.writes.push(Buffer.from(chunk)) - 1
    callback?.()
    this.onWrite(index, chunk)
    return true
  }

  destroy(): void {}
}

const restores: Array<() => void> = []
afterEach(() => {
  while (restores.length)
    restores.pop()?.()
})

describe('applySkipTaskbar —— 整条 EWMH 流程与失败静默', () => {
  it('握手 → InternAtom → GetProperty → ChangeProperty(合并) → ClientMessage(ADD)', async () => {
    const socket = new FakeX11Socket()
    socket.onWrite = (index) => {
      if (index === 0)
        queueMicrotask(() => socket.emit('data', setupReply(0x831)))
      else if (index === 1)
        queueMicrotask(() => socket.emit('data', atomReply(0x118)))
      else if (index === 2)
        queueMicrotask(() => socket.emit('data', atomReply(0x11B)))
      else if (index === 3)
        queueMicrotask(() => socket.emit('data', propertyReply([0x121])))
    }
    const patched = net as { connect: typeof net.connect }
    const original = patched.connect
    patched.connect = (() => {
      queueMicrotask(() => socket.emit('connect'))
      return socket
    }) as unknown as typeof net.connect
    restores.push(() => {
      patched.connect = original
    })

    await expect(taskbar.applySkipTaskbar({ xid: 0x1200004, display: ':0' })).resolves.toBe(true)
    expect(socket.writes).toHaveLength(6)
    // 现有 ABOVE（0x121）必须在表里，SKIP_TASKBAR（0x11B）追加在末尾
    const change = socket.writes[4]
    expect(change[0]).toBe(18)
    expect(change.readUInt32LE(20)).toBe(2)
    expect(change.readUInt32LE(24)).toBe(0x121)
    expect(change.readUInt32LE(28)).toBe(0x11B)
    // ClientMessage：发给根窗口、ADD、SKIP_TASKBAR
    const message = socket.writes[5]
    expect(message.readUInt32LE(4)).toBe(0x831)
    const event = message.subarray(12)
    expect(event.readUInt32LE(8)).toBe(0x118)
    expect(event.readUInt32LE(12)).toBe(1)
    expect(event.readUInt32LE(16)).toBe(0x11B)
  })

  it('无 DISPLAY / XID 非法时直接返回 false，不抛错', async () => {
    expect(await taskbar.applySkipTaskbar({ xid: 0x1200004, display: '' })).toBe(false)
    expect(await taskbar.applySkipTaskbar({ xid: 0, display: ':0' })).toBe(false)
    expect(await taskbar.applySkipTaskbar({ xid: Number.NaN, display: ':0' })).toBe(false)
  })

  it('连不上 X server 时返回 false，不把失败抛给调用方', async () => {
    expect(await taskbar.applySkipTaskbar({ xid: 0x1200004, display: ':999' })).toBe(false)
  })
})
