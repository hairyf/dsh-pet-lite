/**
 * Linux 专用：X11 指针位置查询（纯 Node，无原生模块、不依赖外部命令）。
 *
 * 【为什么不能直接用 Electron API】穿透窗收不到鼠标事件，而 Linux/X11 上
 * `screen.getCursorScreenPoint()` 返回的是 Chromium 缓存的最后一个鼠标事件位置 ——
 * 窗口建好后没有事件进来，它就冻结在旧坐标。主进程 60ms 兜底轮询拿着陈旧坐标判定，
 * 宠物永远翻不成可交互（issue #3 根因 2，实测 Electron 44 + X11）。
 *
 * 这里直接走 X11 线协议：连接握手（Xauthority 的 MIT-MAGIC-COOKIE-1） + QueryPointer。
 * 查询失败时 `get()` 返回 null，由调用方回退 Electron 原生 API。
 * QueryPointer 返回物理像素，缩放不为 1 时由调用方除以 scaleFactor。
 *
 * @module dsh-pet-lite/runtime/electron-helper/x11-pointer
 */

'use strict'

const { Buffer } = require('node:buffer')
const fs = require('node:fs')
const net = require('node:net')
const os = require('node:os')
const path = require('node:path')
const process = require('node:process')

/** X11 核心请求 opcode：QueryPointer。 */
const QUERY_POINTER = 38
/** X11 固定应答/错误包长度（32 字节）。 */
const REPLY_BYTES = 32

/**
 * 三处等待的超时上限（毫秒）。X 服务器就在本机，正常都在毫秒级；卡住只可能是 X 侧已死
 * 或套接字被挂起。超时必须丢掉整条连接重来：留在半死连接上 inFlight 会一直为真，
 * 宠物永久停在旧坐标。
 */
const CONNECT_TIMEOUT_MS = 500
const HANDSHAKE_TIMEOUT_MS = 1000
const QUERY_TIMEOUT_MS = 500

/** 从 Xauthority 里取本 display 的 MIT-MAGIC-COOKIE-1；没有则返回 null（匿名连接）。 */
function readCookie(display) {
  const file = process.env.XAUTHORITY || path.join(os.homedir(), '.Xauthority')
  let buf
  try {
    buf = fs.readFileSync(file)
  }
  catch {
    return null
  }
  const m = /^[^:]*:(\d+)(?:\.\d+)?$/.exec(display || '')
  const wantNum = m ? m[1] : null
  let off = 0
  let fallback = null
  while (off + 2 <= buf.length) {
    try {
      const family = buf.readUInt16BE(off)
      off += 2
      const readField = () => {
        const len = buf.readUInt16BE(off)
        off += 2
        const value = buf.subarray(off, off + len)
        off += len
        return value
      }
      const addr = readField()
      const num = readField().toString('latin1')
      const name = readField().toString('latin1')
      const data = readField()
      if (name !== 'MIT-MAGIC-COOKIE-1')
        continue
      const entry = { family, addr, num, name, data }
      if (wantNum !== null && num === wantNum)
        return entry
      if (fallback === null)
        fallback = entry
    }
    catch {
      break
    }
  }
  return fallback
}

/** 连接 X11 套接字：优先文件系统路径，其次 Linux 抽象命名空间（/tmp 被重映射时仍可用）。 */
function connect(display) {
  const num = (/^[^:]*:(\d+)/.exec(display) || [])[1] || '0'
  const paths = [`/tmp/.X11-unix/X${num}`, `\u0000/tmp/.X11-unix/X${num}`]
  return new Promise((resolve, reject) => {
    let index = 0
    const attempt = () => {
      if (index >= paths.length) {
        reject(new Error(`cannot connect to display ${display}`))
        return
      }
      const socket = net.connect(paths[index++])
      const fail = (error) => {
        socket.destroy()
        if (index < paths.length)
          attempt()
        else
          reject(error)
      }
      // 只在连接阶段设超时：连上后必须置 0，否则空闲的轮询连接会被当成超时踢掉。
      socket.setTimeout(CONNECT_TIMEOUT_MS)
      socket.once('timeout', () => fail(new Error('X11 connect timeout')))
      socket.once('connect', () => {
        socket.setTimeout(0)
        socket.off('error', fail)
        resolve(socket)
      })
      socket.once('error', fail)
    }
    attempt()
  })
}

/** 在 setup 应答体里定位第一块屏幕的根窗口。偏移 0/16 两种都试：个别服务器多 16 字节前缀。 */
function parseRoot(body) {
  const pad = n => (4 - (n % 4)) % 4
  for (const start of [0, 16]) {
    if (body.length < start + 16)
      continue
    const vendorLen = body.readUInt16LE(start)
    if (vendorLen < 1 || vendorLen > 255)
      continue
    const vendor = body.subarray(start + 16, start + 16 + vendorLen).toString('latin1')
    if (!/^[\x20-\x7E]+$/.test(vendor))
      continue
    const numScreens = body[start + 4]
    const numFormats = body[start + 5]
    if (numScreens < 1 || numFormats > 32)
      continue
    const screenOff = start + 16 + vendorLen + pad(vendorLen) + numFormats * 8
    if (screenOff + 4 > body.length)
      continue
    const root = body.readUInt32LE(screenOff)
    if (root !== 0)
      return root
  }
  throw new Error('cannot locate root window in X11 setup reply')
}

/** X11 连接握手；成功返回 { socket, root }。 */
function handshake(display) {
  return connect(display).then(socket =>
    new Promise((resolve, reject) => {
      const cookie = readCookie(display)
      const name = cookie ? Buffer.from(cookie.name, 'latin1') : Buffer.alloc(0)
      const data = cookie ? cookie.data : Buffer.alloc(0)
      const pad = n => (4 - (n % 4)) % 4
      const head = Buffer.alloc(12)
      head.write('l', 0, 'latin1')
      head.writeUInt16LE(11, 2)
      head.writeUInt16LE(0, 4)
      head.writeUInt16LE(name.length, 6)
      head.writeUInt16LE(data.length, 8)
      const setup = Buffer.concat([head, name, Buffer.alloc(pad(name.length)), data, Buffer.alloc(pad(data.length))])

      let buffer = Buffer.alloc(0)
      let timeout = null
      function cleanup() {
        clearTimeout(timeout)
        socket.off('data', onData)
        socket.off('error', onError)
      }
      function onData(chunk) {
        buffer = Buffer.concat([buffer, chunk])
        if (buffer.length < 8)
          return
        if (buffer[0] !== 1) {
          cleanup()
          socket.destroy()
          reject(new Error(`X11 setup failed, status=${buffer[0]}`))
          return
        }
        const total = 8 + buffer.readUInt16LE(6) * 4
        if (buffer.length < total)
          return
        cleanup()
        try {
          resolve({ socket, root: parseRoot(buffer.subarray(8)) })
        }
        catch (error) {
          socket.destroy()
          reject(error)
        }
      }
      function onError(error) {
        cleanup()
        socket.destroy()
        reject(error)
      }
      // 握手也是等待：X 侧不回 setup 应答时不能让 ensure() 永远挂着。
      timeout = setTimeout(() => {
        cleanup()
        socket.destroy()
        reject(new Error('X11 handshake timeout'))
      }, HANDSHAKE_TIMEOUT_MS)
      timeout.unref?.()
      socket.on('data', onData)
      socket.on('error', onError)
      socket.write(setup)
    }),
  )
}

/** 构造 QueryPointer 请求（根窗口坐标）。 */
function buildQueryPointerReq(root) {
  const req = Buffer.alloc(8)
  req[0] = QUERY_POINTER
  req.writeUInt16LE(2, 2)
  req.writeUInt32LE(root >>> 0, 4)
  return req
}

/**
 * 创建一个轮询式的指针提供者。
 *
 * @param {object} [options]
 * @param {number} [options.intervalMs] - 查询间隔（默认 60ms）。
 * @param {string} [options.display] - X display（默认取 DISPLAY，再退 `:0`）。
 * @returns {{ get: () => { x: number, y: number } | null, start: () => void, stop: () => void, probe: () => Promise<{ x: number, y: number }> }} 指针提供者：取最近坐标、启停轮询与单次自检。
 */
function createLinuxPointer(options = {}) {
  const intervalMs = options.intervalMs ?? 60
  const display = options.display || process.env.DISPLAY || ':0'
  let socket = null
  let root = 0
  let ensuring = null
  let pending = null
  let buffer = Buffer.alloc(0)
  let last = null
  let timer = null
  let inFlight = false
  let stopped = false

  function reset() {
    if (socket) {
      socket.removeAllListeners()
      socket.destroy()
    }
    socket = null
    root = 0
    ensuring = null
    buffer = Buffer.alloc(0)
    if (pending) {
      pending.reject(new Error('connection reset'))
      pending = null
    }
  }

  function ensure() {
    if (socket)
      return Promise.resolve()
    if (ensuring)
      return ensuring
    // 进程存活由 Electron 窗口决定：握手成功立即 unref，防止轮询连接钉住事件循环。
    ensuring = handshake(display)
      .then(({ socket: s, root: r }) => {
        s.unref?.()
        if (stopped) {
          s.destroy()
          return Promise.reject(new Error('stopped'))
        }
        socket = s
        root = r
        s.on('data', (chunk) => {
          buffer = Buffer.concat([buffer, chunk])
          while (buffer.length >= REPLY_BYTES) {
            // 单向请求若遇窗口销毁会返回异步 Error 包，直接丢弃防错位。
            if (buffer[0] !== 1) {
              buffer = buffer.subarray(REPLY_BYTES)
              continue
            }
            if (!pending)
              break
            const reply = buffer.subarray(0, REPLY_BYTES)
            buffer = buffer.subarray(REPLY_BYTES)
            const resolve = pending.resolve
            pending = null
            resolve({ x: reply.readInt16LE(16), y: reply.readInt16LE(18) })
          }
        })
        s.on('error', reset)
        s.on('close', reset)
      })
      .finally(() => {
        ensuring = null
      })
    return ensuring
  }

  function query() {
    return ensure().then(() =>
      new Promise((resolve, reject) => {
        // 应答可能永远不来（X 侧卡死）：超时即失败，由调用方 reset 掉整条连接。
        // 迟到的应答会留在 buffer 里被下一次查询当成自己的结果，只能靠重连清掉。
        const timeout = setTimeout(() => {
          pending = null
          reject(new Error('X11 QueryPointer timeout'))
        }, QUERY_TIMEOUT_MS)
        timeout.unref?.()
        pending = {
          resolve: (point) => {
            clearTimeout(timeout)
            resolve(point)
          },
          reject: (error) => {
            clearTimeout(timeout)
            reject(error)
          },
        }
        socket.write(buildQueryPointerReq(root))
      }),
    )
  }

  function tick() {
    if (inFlight || stopped)
      return
    inFlight = true
    query()
      .then((point) => {
        if (point)
          last = point
      })
      .catch(() => {
        reset()
      })
      .finally(() => {
        inFlight = false
      })
  }

  return {
    get: () => last,
    start() {
      if (timer !== null || stopped)
        return
      tick()
      timer = setInterval(tick, intervalMs)
      timer.unref?.()
    },
    stop() {
      stopped = true
      if (timer !== null)
        clearInterval(timer)
      timer = null
      reset()
    },
    /** 单次查询（自检/测试用）。 */
    probe: () =>
      handshake(display).then(({ socket: s, root: r }) =>
        new Promise((resolve, reject) => {
          let replyBuffer = Buffer.alloc(0)
          let timeout = null
          function finish() {
            clearTimeout(timeout)
            s.off('data', onData)
            s.destroy()
          }
          timeout = setTimeout(() => {
            finish()
            reject(new Error('X11 QueryPointer timeout'))
          }, QUERY_TIMEOUT_MS)
          timeout.unref?.()
          function onData(chunk) {
            replyBuffer = Buffer.concat([replyBuffer, chunk])
            if (replyBuffer.length < REPLY_BYTES)
              return
            finish()
            resolve({ x: replyBuffer.readInt16LE(16), y: replyBuffer.readInt16LE(18) })
          }
          s.on('data', onData)
          s.on('error', (error) => {
            finish()
            reject(error)
          })
          s.write(buildQueryPointerReq(r))
        })),
  }
}

module.exports = {
  createLinuxPointer,
  handshake,
  parseRoot,
  buildQueryPointerReq,
  readCookie,
  CONNECT_TIMEOUT_MS,
  HANDSHAKE_TIMEOUT_MS,
  QUERY_TIMEOUT_MS,
}

if (require.main === module) {
  createLinuxPointer()
    .probe()
    .then(
      point => process.stdout.write(`${JSON.stringify(point)}\n`),
      () => process.exit(1),
    )
}
