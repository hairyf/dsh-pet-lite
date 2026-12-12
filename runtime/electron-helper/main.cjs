/**
 * dsh-pet-lite desktop helper —— Electron 主进程。
 *
 * 复刻 apps/desktop 的桌宠窗口语义（`src-tauri/src/desktop/pet.rs` 创建的 webview 窗口）：
 *
 *   - 透明、无边框、置顶（`screen-saver` 层）、不进任务栏、不可缩放、无阴影；
 *   - **整窗点击穿透**：Windows / macOS 用 `setIgnoreMouseEvents(true, { forward: true })`
 *     让渲染端靠转发的 mousemove 做命中判定；Linux/X11 没有 forward 钩子，改由主进程
 *     60ms 轮询真实光标独立判定（`pointer-target.cjs` + `x11-pointer.cjs`）；
 *   - 窗口 = 宠物包围盒 + 四周留白（气泡/菜单要地方），宠物移动时窗口逐帧跟随；
 *   - `autoplay-policy` 放开，让静音视频无需用户手势即可播放。
 *
 * 与上游的差异（本插件更简）：
 *   - 不用 stdin/stdout bridge 协议：窗口直接 fetch 宿主 HTTP 路由；
 *   - 不做多显示器 DPI 线性化、不做跨窗口碰撞、不做抛掷物理（都在渲染端或不做）；
 *   - 单窗口（上游是多宠物多窗口）。
 */

const { Buffer } = require('node:buffer')
const path = require('node:path')
const process = require('node:process')
const { app, BrowserWindow, ipcMain, Menu, screen, shell } = require('electron')
const { POINTER_POLL_MS, decideWindowIgnore, normalizeHitbox, pointerZone } = require('./pointer-target.cjs')
const { createLinuxPointer } = require('./x11-pointer.cjs')
const { applySkipTaskbar } = require('./x11-taskbar.cjs')

// 允许无用户手势直接播放（桌宠动画一加载就要动）。
app.commandLine.appendSwitch('autoplay-policy', 'no-user-gesture-required')

// 显式定名：helper 是被 `electron <main.js>` 直接拉起的，Electron 取不到 app 名会回落成
// "Electron"，userData 便落到所有这么跑的 Electron 脚本的公共目录。必须在任何
// getPath('userData') 之前设置。
app.setName('dsh-pet-lite-helper')

// Windows 透明分层窗口（WS_EX_LAYERED）在 DWM 硬件合成下会出现拖动黑边与内容丢失；
// 桌宠只渲染轻量动画，改走软件合成。非 Windows 保留硬件加速。
if (process.platform === 'win32')
  app.disableHardwareAcceleration()

/**
 * 窗口几何 —— 与 `src/shared/constants.ts` 的 `PET_BASE_WIDTH` / `PET_ASPECT` /
 * `PET_WINDOW_MARGIN` / `PET_BUBBLE_HEADROOM` **同值**。
 *
 * 这个文件是纯 CJS、不经构建（见 AGENTS「runtime/electron-helper 不进 lint/tsc 的源码树」），
 * 因此只能重复写一遍常量 —— 改动时必须两边一起改。下面的 `pet:set-bounds` 才是尺寸的
 * 真值来源，这组常量只用于**首次建窗**的初始猜测（窗口一加载渲染端就立刻纠正它）。
 */
const PET_BASE_WIDTH = 200
const WINDOW_MARGIN = 48
const BUBBLE_HEADROOM = 120

/** 宿主 origin、配置地址与窗口页面（由插件 host 半侧注入）。 */
const ORIGIN = process.env.DSH_PET_LITE_ORIGIN || ''
const CATALOG_URL = process.env.DSH_PET_LITE_CONFIG_URL || ''
/** 窗口页面地址与能力令牌；缺省时回落到 file://（仅供假宿主脚本 / 本地调试）。 */
const WINDOW_URL = process.env.DSH_PET_LITE_WINDOW_URL || ''
const WINDOW_TOKEN = process.env.DSH_PET_LITE_WINDOW_TOKEN || ''
const WINDOW_COOKIE = process.env.DSH_PET_LITE_WINDOW_COOKIE || ''

/**
 * Linux 专用：X11 指针实时查询。
 *
 * `screen.getCursorScreenPoint()` 在 X11 上返回 Chromium 缓存的最后一次鼠标事件位置 ——
 * 穿透窗收不到事件，它就冻结在旧坐标（issue #3 根因 2 的实测：Electron 44 经宿主包装后
 * 恒定返回启动后第一次查询的位置）。兜底轮询必须直接问 X server；查询失败时 `get()`
 * 返回 null，调用方回退原生 API。
 */
const linuxPointer = process.platform === 'linux' ? createLinuxPointer() : null

/** 窗口是否处于「忽略鼠标」态（Electron 没有读取 API，自己镜像）。 */
let ignoring = true

/**
 * 指针是否停在宠物身体上。
 *
 * Windows / macOS 来自渲染端 `pet:set-interactive` 上报的最近一次命中判定；Linux 来自
 * 主进程光标轮询的最近一次分区结果（渲染端根本收不到 forward 事件）。
 *
 * 【为什么主进程要记住它】拖拽结束、右键菜单关闭这两处都要「把窗口交还给命中判定」。
 * 早期版本在这里无脑翻回穿透 —— 真人双击的两次点击之间手指是不动的，没有 `pointermove`
 * 就没有下一次命中判定，窗口停在穿透态，**第二次点击直接落到下层窗口**，双击永远不成。
 * 现在改为按最近一次悬停结果落位：指针还在宠物身上就保持可交互。
 */
let hovering = false

/**
 * 宠物命中区（窗口内容区坐标，DIP），由渲染端经 `pet:set-hitbox` 上报。
 *
 * 主进程不知道宠物素材尺寸（那是宿主设置里的 `pet_size` × 素材自带 size），无法自己
 * 推导命中区，只能消费渲染端 `.dsh-pet__hitbox` 的实测矩形。单窗口，因此只有一份。
 */
let hitbox = null

/** 光标停在窗口余量区且非 busy 的连续时长（ms）：到点恢复穿透。 */
let offBodyMs = 0

/** 右键菜单是否开着（原生菜单；开着时轮询保持可交互，别让父窗口中途穿透）。 */
let menuOpen = false

/** 当前是否在拖拽/飞行中（Linux 轮询在 busy 期间一律保持可交互）。 */
let dragging = false

/**
 * 渲染端逐帧上报窗口位置与尺寸（宠物移动 = 窗口移动）的去重基准。
 *
 * 去重按「我们自己最后一次请求的矩形」而不是 `getContentBounds()`：后者的往返取整会让
 * 去重永远不命中，把每一帧都变成强制重定位。
 */
const lastRequested = new Map()

/**
 * 唯一设置点击穿透的入口。
 *
 * Windows / macOS 上 `forward: true` 让窗口在被忽略时仍收到 mousemove —— 渲染端正是
 * 靠它判定「指针进了宠物身体」。**Linux/X11 没有实现这个 forward 钩子**：整窗一旦穿透
 * 就再也收不到鼠标事件，命中判定永远不会触发（issue #3 根因 1）。因此 Linux 不传
 * `forward`，交互完全靠下面的光标轮询异步翻转。
 */
function setWindowIgnore(target, value, reassert = false) {
  if (target.isDestroyed())
    return
  if (ignoring === value && !reassert)
    return
  ignoring = value
  if (process.platform === 'linux')
    target.setIgnoreMouseEvents(value)
  else
    target.setIgnoreMouseEvents(value, { forward: true })
}

/**
 * 当前光标位置（DIP）。
 *
 * Linux 优先用 X11 QueryPointer 的实时值（物理像素 ÷ 缩放）；查询尚未就绪或失败才回退
 * Electron 原生 API（Windows / macOS 一直是它）。
 */
function currentPointer(bounds) {
  if (process.platform === 'linux') {
    const raw = linuxPointer?.get()
    if (raw) {
      const display = screen.getDisplayMatching(bounds) || screen.getPrimaryDisplay()
      const scale = Number(display?.scaleFactor) || 1
      return scale === 1 ? raw : { x: Math.round(raw.x / scale), y: Math.round(raw.y / scale) }
    }
  }
  return screen.getCursorScreenPoint()
}

/**
 * Linux 的点击穿透兜底：60ms 轮询真实光标，独立判定并翻转窗口。
 *
 *
 * 这是 issue #3 的核心修复：Linux/X11 的 forward 钩子不存在，渲染端永远收不到 pointermove，
 * 没有这条通道窗口就永久停在穿透态。判定规则与命中区在 `pointer-target.cjs`；这里只负责
 * 取光标、累计余量区停留时长、走唯一出口翻转。
 */
function startPointerFallback(target) {
  const timer = setInterval(() => {
    if (target.isDestroyed())
      return
    const box = normalizeHitbox(hitbox)
    // 命中区上报前不判定：否则会把整窗（含透明留白）当宠物，吞掉下层应用的点击。
    if (!box)
      return
    const bounds = target.getContentBounds()
    if (bounds.width < 8 || bounds.height < 8)
      return
    const point = currentPointer(bounds)
    const busy = dragging || menuOpen
    const zone = pointerZone(bounds, point, box)
    hovering = zone === 'body'
    offBodyMs = !busy && zone === 'margin' ? offBodyMs + POINTER_POLL_MS : 0
    const next = decideWindowIgnore(bounds, point, ignoring, busy, offBodyMs, box)
    if (next === ignoring) {
      // Linux/Electron 43：每次 setContentBounds 之后，frame-view 的 frame-hint pass 会把
      // X11 输入区重置回整窗（Electron #54423 之前的已知问题）。镜像状态没变也要把
      // 「穿透」重新落一次，否则宠物移动/改尺寸之后窗口会重新吞掉下层应用的点击。
      if (next && process.platform === 'linux')
        setWindowIgnore(target, true, true)
      return
    }
    if (process.env.DSH_PET_LITE_TRACE_POINTER === '1')
      process.stdout.write(`[pointer] ${zone} -> ${next ? 'ignore' : 'interactive'}\n`)
    setWindowIgnore(target, next)
  }, POINTER_POLL_MS)
  timer.unref?.()
  return () => clearInterval(timer)
}

/** 窗口尺寸：宠物本体 + 四周留白 + 上方气泡画布（按 size 百分比缩放）。 */
function windowSize(sizePercent) {
  const width = Math.round((PET_BASE_WIDTH * sizePercent) / 100)
  const height = Math.round((width * 9) / 16)
  return {
    width: width + WINDOW_MARGIN * 2,
    // 气泡画布随宠物宽度等比缩放（渲染端用同一公式，见 src/renderer/index.tsx）。
    height: height + WINDOW_MARGIN * 2 + Math.round((BUBBLE_HEADROOM * width) / PET_BASE_WIDTH),
  }
}

/** 宠物本体在窗口内的偏移（与渲染端 `petOffsetXFor` / `petOffsetY` 同源）。 */
function petOffset(sizePercent) {
  const petWidth = Math.round((PET_BASE_WIDTH * sizePercent) / 100)
  const petHeight = Math.round((petWidth * 9) / 16)
  const { width } = windowSize(sizePercent)
  return {
    petWidth,
    petHeight,
    x: Math.round((width - petWidth) / 2),
    y: WINDOW_MARGIN + Math.round((BUBBLE_HEADROOM * petWidth) / PET_BASE_WIDTH),
  }
}

function createWindow() {
  const { workArea } = screen.getPrimaryDisplay()
  const { width, height } = windowSize(100)
  const offset = petOffset(100)

  // 初始落在主屏右下角（与上游默认 corner=bottom-right 一致）。
  //
  // 落点按**宠物本体**算、不按窗口算：窗口四周有透明留白（左右各 48、上方气泡画布），
  // 拿窗口贴边会让宠物本体位置随留白漂移，宠物一大就整块顶出工作区。
  // 渲染端加载后会按宿主下发的真实尺寸重新落位，这里只保证「首帧就在该在的地方」。
  const petX = workArea.x + workArea.width - offset.petWidth - 24
  const petY = workArea.y + workArea.height - offset.petHeight - 24
  // 注意这是**窗口**左上角；渲染端拿到的是窗口内容区左上角，两者相差一个边框（无边框窗口为 0）。
  const initialX = petX - offset.x
  const initialY = petY - offset.y

  const created = new BrowserWindow({
    width,
    height,
    x: initialX,
    y: initialY,
    show: false,
    useContentSize: true,
    transparent: true,
    frame: false,
    alwaysOnTop: true,
    skipTaskbar: true,
    resizable: false,
    hasShadow: false,
    // 需要可聚焦：右键菜单与气泡里的交互要用。
    focusable: true,
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
      spellcheck: false,
      // 页面由宿主 origin 提供时与业务路由同源，同源策略保持开启。只有没有宿主页面路由的
      // 假宿主（`scripts/verify-*.mjs`）才回落到 file://，那时才需要关掉它。
      webSecurity: !WINDOW_URL,
    },
  })

  created.setAlwaysOnTop(true, 'screen-saver')
  created.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true })
  // 被其他窗口完全遮挡时不要让渲染停下来（否则宠物「消失」）。
  created.webContents.setBackgroundThrottling(false)
  // 屏蔽 Electron 默认右键菜单：菜单由渲染端自绘（与主界面一致）。
  created.webContents.on('context-menu', event => event.preventDefault())

  // Linux 的命中判定兜底（Windows / macOS 仍走渲染端 forward 通道）。
  const windowId = created.id
  const stopPointerFallback = process.platform === 'linux' ? startPointerFallback(created) : null
  created.on('closed', () => {
    stopPointerFallback?.()
    hitbox = null
    offBodyMs = 0
    hovering = false
    dragging = false
    menuOpen = false
    lastRequested.delete(windowId)
  })

  // 整窗点击穿透，从创建那一刻就生效。
  ignoring = false
  setWindowIgnore(created, true)

  // 可靠显示：只用 ready-to-show 在部分平台可能永远不触发，因此再补一条 did-finish-load
  // 兜底（上游 issue #55 的同类修复）。
  created.once('ready-to-show', () => created.show())
  // 每次真正显示后都重申「不进任务栏」：Linux 上 Electron 的 skipTaskbar 不生效，
  // 由 keepOffTaskbar 改走 X11 EWMH（见该函数注释）。
  created.on('show', () => keepOffTaskbar(created))
  created.webContents.once('did-finish-load', () => {
    setTimeout(() => {
      if (!created.isDestroyed() && !created.isVisible())
        created.show()
    }, 400)
  })

  void loaded(created).catch(error => console.error('[window] failed to load pet window:', error))
}

/** 加载渲染端页面（宿主 origin + 宿主地址 + 初始几何作为查询参数）。 */
async function loaded(target) {
  // 渲染端不知道自己在屏幕哪里，也不知道工作区多大 —— 必须由主进程下发。
  // dsh-pet 也走同一条路（它把 workArea / areas / primaryIndex 塞进查询串）。
  // 否则渲染端只能猜，猜错的表现就是「一拖就跳左上角」或「只能在原地挪一小片」。
  const bounds = target.getContentBounds()
  const { workArea } = screen.getDisplayMatching(bounds)
  const query = new URLSearchParams({
    origin: ORIGIN,
    catalog: CATALOG_URL,
    // 窗口内容区左上角（屏幕坐标，DIP）
    winX: String(bounds.x),
    winY: String(bounds.y),
    // 工作区（屏幕坐标，DIP）：拖拽与抛掷的边界都按它算
    areaX: String(workArea.x),
    areaY: String(workArea.y),
    areaWidth: String(workArea.width),
    areaHeight: String(workArea.height),
    margin: String(WINDOW_MARGIN),
    // 上方气泡画布（窗口顶部留白）：渲染端的窗口几何必须与这里同源。
    headroom: String(BUBBLE_HEADROOM),
  })
  if (!WINDOW_URL) {
    target.loadFile(path.join(__dirname, 'renderer', 'index.html'), {
      query: Object.fromEntries(query),
    })
    return
  }
  await installWindowCookie(target)
  const url = new URL(WINDOW_URL)
  for (const [key, value] of query)
    url.searchParams.set(key, value)
  await target.loadURL(url.href)
}

/**
 * 把窗口能力令牌写成 HttpOnly Cookie。
 *
 * 窗口页面与业务路由同源，页面里的 `fetch` / `EventSource` 会自动带上它 —— 渲染端因此
 * 不需要知道令牌，也不需要在 URL 里塞凭据。写失败只记日志：页面会以 401 明确报错，
 * 而不是白屏或静默半工作。
 */
async function installWindowCookie(target) {
  if (!WINDOW_TOKEN || !WINDOW_COOKIE)
    return
  const url = new URL(WINDOW_URL)
  const prefix = url.pathname.split('/').filter(Boolean)[0]
  try {
    await target.webContents.session.cookies.set({
      url: url.origin,
      name: WINDOW_COOKIE,
      value: WINDOW_TOKEN,
      path: prefix ? `/${prefix}` : '/',
      httpOnly: true,
      sameSite: 'lax',
      secure: url.protocol === 'https:',
    })
  }
  catch (error) {
    console.error('[window] failed to install pet window token cookie:', error)
  }
}

// --- IPC ---------------------------------------------------------------

ipcMain.on('pet:set-bounds', (event, bounds) => {
  const target = BrowserWindow.fromWebContents(event.sender)
  if (!target || target.isDestroyed())
    return
  const x = Number(bounds?.x)
  const y = Number(bounds?.y)
  const width = Number(bounds?.width)
  const height = Number(bounds?.height)
  if (![x, y, width, height].every(Number.isFinite))
    return
  const rect = {
    x: Math.round(x),
    y: Math.round(y),
    width: Math.round(width),
    height: Math.round(height),
  }
  if (rect.width < 8 || rect.height < 8)
    return
  const key = `${rect.x},${rect.y},${rect.width},${rect.height}`
  if (lastRequested.get(target.id) === key)
    return
  lastRequested.set(target.id, key)
  target.setContentBounds(rect, false)
  // 诊断出口：验证脚本（scripts/verify-drag.mjs）据此确认窗口真的在动。
  // 只在设了环境变量时打印，正常运行零噪音。
  if (process.env.DSH_PET_LITE_TRACE_BOUNDS === '1')
    process.stdout.write(`[bounds] ${key}\n`)
})

/**
 * 渲染端上报宠物命中区（窗口内容区坐标，DIP）。
 *
 * Linux 的轮询判定要用它；Windows / macOS 仍由渲染端自己的 pointermove 判定（forward 通道），
 * 这里只存值，不影响原有链路。
 */
ipcMain.on('pet:set-hitbox', (event, rect) => {
  const target = BrowserWindow.fromWebContents(event.sender)
  if (!target || target.isDestroyed())
    return
  hitbox = normalizeHitbox(rect)
  offBodyMs = 0
  // 诊断出口：Linux 上复现「命中区与光标对不上」时，看这一行和 [pointer] 轨迹。
  if (process.env.DSH_PET_LITE_TRACE_POINTER === '1' && hitbox)
    process.stdout.write(`[hitbox] ${hitbox.x},${hitbox.y},${hitbox.width},${hitbox.height}\n`)
})

/**
 * 渲染端在指针进/出宠物命中区时翻转可交互性。
 *
 * Linux 上这条消息不可信：窗口穿透时渲染端收不到 forward 的 pointermove，等它上报
 * 就已经太晚；而且轮询与它同时翻转会互相打架。Linux 一律由主进程轮询判定。
 */
ipcMain.on('pet:set-interactive', (event, interactive) => {
  if (process.platform === 'linux')
    return
  hovering = Boolean(interactive)
  const target = BrowserWindow.fromWebContents(event.sender)
  if (!target || target.isDestroyed())
    return
  setWindowIgnore(target, !hovering)
})

// --- 任务栏 ------------------------------------------------------------

/**
 * 读取原生窗口句柄里的 X11 XID；非 Linux、取不到或尚未映射时返回 0。
 *
 * X11 的 XID 是 32 位且远大于 0x100000；小序号说明句柄还没分配好（窗口尚未映射）。
 */
function windowXid(target) {
  if (process.platform !== 'linux' || !target || target.isDestroyed())
    return 0
  try {
    const handle = target.getNativeWindowHandle()
    if (!Buffer.isBuffer(handle) || handle.length < 4)
      return 0
    const xid = handle.readUInt32LE(0)
    return xid >= 0x100000 ? xid : 0
  }
  catch {
    return 0
  }
}

/** Linux：把窗口从任务栏摘掉（Electron 的 skipTaskbar 在 Linux 上不生效）。 */
function reassertTaskbarX11(target) {
  const xid = windowXid(target)
  if (!xid)
    return
  void applySkipTaskbar({ xid })
}

/**
 * 把窗口从任务栏摘掉。
 *
 * Windows / macOS 上 Electron 原生 `setSkipTaskbar(true)` 就够；Linux 上它不生效，
 * 必须走 X11 EWMH。show 之后窗口管理器可能异步重写状态（issue #3 根因 3 的实测：
 * `_NET_WM_STATE` 只留下 ABOVE，SKIP_TASKBAR 没落上），因此 0ms（让出当前 tick）与
 * 100ms（等窗口真正映射、WM 接管后）各补一次；失败静默，不影响桌宠本体。
 */
function keepOffTaskbar(target) {
  if (!target || target.isDestroyed())
    return
  target.setSkipTaskbar(true)
  if (process.platform !== 'linux')
    return
  reassertTaskbarX11(target)
  setTimeout(reassertTaskbarX11, 0, target)
  setTimeout(reassertTaskbarX11, 100, target)
}

// --- 唤起宿主 ----------------------------------------------------------

/**
 * 「显示主界面」的唯一实现：交给注册了 `open_url` 协议 / 地址的宿主。
 *
 * 双击宠物与右键菜单里的同名项共用这一条路径 —— 语义对齐上游 `pet_show_main_window`
 * （把宿主主窗口带到前台），而不是在桌宠窗口里打开页面：这个窗口是点击穿透的浮动层，
 * 既没有地址栏也没有返回路径，一旦导航过去就再也回不到宠物。
 *
 * 空 `open_url`（纯浏览器宿主、独立运行）时返回 false，调用方据此不做任何事 ——
 * 上游在这种环境下同样是「命令不可用」，不假装成功。
 */
function showMainWindow(openUrl) {
  if (typeof openUrl !== 'string' || !openUrl)
    return false
  // 验证脚本用 `DSH_PET_LITE_SUPPRESS_LAUNCH=1` 只走「记录」不走「交棒」：
  // `shell.openExternal` 会在没有该协议处理器的机器上弹「打开方式」，在有的机器上把真宿主
  // 抢到前台 —— 两种情况都会打断紧接着的手势断言。产品运行时不设这个变量。
  if (process.env.DSH_PET_LITE_SUPPRESS_LAUNCH === '1') {
    process.stdout.write(`[show-main] ${openUrl}\n`)
    return true
  }
  // 走系统协议：由注册了该协议的宿主把主窗口带到前台。
  void shell.openExternal(openUrl).catch(() => {})
  return true
}

// 双击宠物 → 唤起宿主（上游 `pet_show_main_window`）。
ipcMain.on('pet:show-main', (_event, payload) => {
  showMainWindow(typeof payload?.openUrl === 'string' ? payload.openUrl : '')
})

// --- 右键菜单 ----------------------------------------------------------

/**
 * 桌宠右键菜单：显示主界面 / 关闭宠物。
 *
 * 与 Tauri 桌面端 `pet_show_context_menu`（`bridge/pet.rs`）同一组项、同一语义：
 *   - **显示主界面** → 打开 `dsh://open`（与双击宠物同一条路径，见 showMainWindow）。
 *     这是官方桌面端注册并处理的协议
 *     （`desktop/deep_link.rs` 的 `is_open_request` 精确匹配 `dsh://open` 与
 *     `dsh://open/`），所以用系统协议唤起，不自己去翻窗口句柄 —— 官方桌面端、
 *     以及任何注册了该协议的宿主都能接住。
 *   - **关闭宠物** → 走本插件内部的设置写入（渲染端 PUT `/settings`），
 *     与设置页里点「关闭宠物」是同一条路径，同样持久化。
 *
 * 用 Electron 原生 `Menu.popup` 而非窗口内自绘：窗口是点击穿透的，自绘菜单还得
 * 额外维护一整块命中区；原生菜单三平台一致，也不会被窗口边界裁掉。
 */
ipcMain.on('pet:show-menu', (event, payload) => {
  const target = BrowserWindow.fromWebContents(event.sender)
  if (!target || target.isDestroyed())
    return
  // 菜单是窗口内交互：弹出期间保持可交互，否则点不到菜单项。
  menuOpen = true
  setWindowIgnore(target, false)
  const openUrl = typeof payload?.openUrl === 'string' && payload.openUrl ? payload.openUrl : ''
  const template = []
  // 宿主没给 openUrl（例如独立运行、没有桌面端）时只留「关闭宠物」，不摆一个点了没反应的项。
  if (openUrl) {
    template.push({
      label: payload?.showLabel ?? '显示主界面',
      click: () => {
        showMainWindow(openUrl)
      },
    })
  }
  template.push({
    label: payload?.closeLabel ?? '关闭宠物',
    click: () => {
      target.webContents.send('pet:menu-action', 'close-pet')
    },
  })
  const menu = Menu.buildFromTemplate(template)
  menu.popup({
    window: target,
    // 关闭（点外部 / Esc）后交还命中判定，下一次 pointermove 会重新算可交互性。
    // 拖拽中不翻穿透（`dragging` 由下面的 pet:set-dragging 维护）。
    callback: () => {
      menuOpen = false
      if (!target.isDestroyed() && !isDragging())
        setWindowIgnore(target, !hovering)
    },
  })
})

// --- 拖拽期的主进程兜底 ------------------------------------------------
//
// 【为什么必须有】窗口只有宠物那么大（几百 px）。拖动时指针很快跑到窗口外，而整窗是
// `setIgnoreMouseEvents(true, {forward: true})` 的 —— 一旦主进程把窗口翻回穿透，
// 渲染端就收不到 `pointermove`/`pointerup`，弹簧目标卡在窗口边缘，
// 表现就是「拖不出这一小片」「松手也停不下来」。
//
// dsh-pet 的对策是渲染端上报 `inputBusy`，并在主进程侧另有 60ms 光标轮询兜底
// （`pointer-target.cjs` 的 `decideWindowIgnore`）。这里做同一件事：
// 渲染端拖拽/飞行期间上报 `pet:set-dragging`，主进程据此**暂停**命中判定。

/** 当前是否在拖拽/飞行中（菜单回调也要读它）。 */
function isDragging() {
  return dragging
}

ipcMain.on('pet:set-dragging', (event, value) => {
  dragging = Boolean(value)
  const target = BrowserWindow.fromWebContents(event.sender)
  if (!target || target.isDestroyed())
    return
  if (dragging) {
    // 拖拽开始：窗口必须可交互，否则接下来的 move/up 全部收不到。
    setWindowIgnore(target, false)
    return
  }
  // 拖拽结束：交还给命中判定 —— 用最近一次悬停结果，不能无脑翻回穿透。
  // 双击的第二次点击前通常没有 pointermove，翻了就再也翻不回来（见 hovering 注释）。
  setWindowIgnore(target, !hovering)
})

/**
 * 拖拽期的窗口跟随：渲染端在拖动时把**屏幕坐标**目标位置发过来，主进程直接落窗。
 *
 * 这是「指针跑到窗口外也能继续拖」的关键 —— 不依赖窗口内事件流，主进程按收到的绝对
 * 坐标设窗，指针在哪都能跟。
 */
ipcMain.on('pet:move-to', (event, position) => {
  const target = BrowserWindow.fromWebContents(event.sender)
  if (!target || target.isDestroyed())
    return
  const x = Number(position?.x)
  const y = Number(position?.y)
  if (!Number.isFinite(x) || !Number.isFinite(y))
    return
  const bounds = target.getContentBounds()
  const key = `${Math.round(x)},${Math.round(y)},${bounds.width},${bounds.height}`
  if (lastRequested.get(target.id) === key)
    return
  lastRequested.set(target.id, key)
  target.setContentBounds({ x: Math.round(x), y: Math.round(y), width: bounds.width, height: bounds.height }, false)
  if (process.env.DSH_PET_LITE_TRACE_BOUNDS === '1')
    process.stdout.write(`[bounds] ${key}\n`)
})

// --- 尺寸变更 -----------------------------------------------------------
//
// 【没有 `pet:set-size` 了】早先渲染端会发一条「按百分比改窗口大小」，主进程用
// 自己的 `PET_BASE_WIDTH` 换算 —— 但宠物素材自带 `size`（预设多为 220），主进程不知道，
// 于是它算出来的窗口总是偏窄，宠物被裁；再加上渲染端启动时硬编码 `setSize(100)`，
// 用户拖完滑条、重开窗口又变回 100%。
//
// 现在只有一条路径：渲染端算出**完整矩形**（宠物 + 留白 + 气泡画布）走 `pet:set-bounds`，
// 主进程只负责落窗。窗口尺寸因此永远与 `<Pet size>` 一致。

/** 渲染端请求在系统浏览器打开外链（社区页等）。 */
ipcMain.on('pet:open-external', (_event, url) => {
  const value = String(url ?? '')
  if (!/^https?:\/\//u.test(value))
    return
  require('node:child_process').spawn(
    process.platform === 'win32' ? 'rundll32' : process.platform === 'darwin' ? 'open' : 'xdg-open',
    process.platform === 'win32' ? ['url.dll,FileProtocolHandler', value] : [value],
    { detached: true, stdio: 'ignore', windowsHide: true },
  ).unref()
})

// --- app lifecycle -----------------------------------------------------

app.whenReady().then(() => {
  // X11 光标查询连接在窗口之前起跑：建窗后第一拍就能拿到真实坐标。
  linuxPointer?.start()
  createWindow()
  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0)
      createWindow()
  })
})

// 桌宠窗口关了就是用户不要了：helper 退出，宿主重启目录里不再有孤儿进程。
app.on('window-all-closed', () => app.quit())

// 退出时关掉 X11 指针连接（轮询连接本身已 unref，这里只是不留悬空 socket）。
app.on('before-quit', () => linuxPointer?.stop())
