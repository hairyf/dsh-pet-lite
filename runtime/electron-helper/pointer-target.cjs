/**
 * 点击穿透兜底通道的纯判定（不 require electron，可被 vitest 直接加载）。
 *
 * 【为什么需要】窗口默认整窗穿透，唯一的常规链路是 Electron 的 forward 鼠标钩子：整窗
 * `setIgnoreMouseEvents(true, { forward: true })` 之后，渲染端靠转发进来的 mousemove 做
 * 命中判定再经 IPC 翻转。这个钩子**只在 Windows / macOS 上实现**；Linux/X11 上窗口一穿透
 * 就再也收不到鼠标事件，命中判定永远不会触发，拖动、点击、右键全部落到下层窗口。
 *
 * 这里只负责算「这一拍该不该可交互」，取光标与翻转窗口都由主进程完成：
 *   - 窗口外 → 穿透；
 *   - 宠物命中区 → 可交互；
 *   - 窗口余量区（透明留白/气泡画布）→ 保持当前状态，停满 OFF_BODY_RELEASE_MS 后恢复穿透；
 *   - busy（拖拽/飞行）→ 一律可交互，位置完全不参与。
 *
 * 坐标一律 DIP（与 Electron 的 `getContentBounds()` / `screen` 坐标同一刻度）。
 * @module dsh-pet-lite/runtime/electron-helper/pointer-target
 */

'use strict'

/** 兜底轮询间隔（ms）：issue #3 报告者补丁与 dsh-pet 的 `pointer-target.js` 同值。 */
const POINTER_POLL_MS = 60

/** 光标停在窗口余量区（非 busy）的最长保持时间（ms）：超过即恢复穿透。 */
const OFF_BODY_RELEASE_MS = 400

/**
 * 归一化渲染端上报的命中区（窗口内容区坐标，DIP）。
 *
 * 渲染端在 `pet:set-hitbox` 里报 `.dsh-pet__hitbox` 的 `getBoundingClientRect()`；
 * 主进程不知道宠物素材尺寸，无法自己推导，只能消费这一份。非法值一律当「还没有命中区」。
 *
 * @param {unknown} hitbox - 渲染端上报的矩形。
 * @returns {{ x: number, y: number, width: number, height: number } | null} 归一化后的命中区；非法值为 `null`。
 */
function normalizeHitbox(hitbox) {
  if (!hitbox || typeof hitbox !== 'object')
    return null
  const x = Number(hitbox.x)
  const y = Number(hitbox.y)
  const width = Number(hitbox.width)
  const height = Number(hitbox.height)
  if (![x, y, width, height].every(Number.isFinite) || width <= 0 || height <= 0)
    return null
  return { x, y, width, height }
}

/**
 * 窗口矩形 + 窗口内命中区 → 命中区的屏幕矩形（DIP）。
 *
 * 没有命中区时退化成整窗：调用方在命中区上报前不会开始轮询，这里只保证判定函数本身
 * 不会返回 NaN 或把整窗判成「窗外」。
 *
 * @param {{ x: number, y: number, width: number, height: number }} bounds - 窗口内容区矩形。
 * @param {unknown} hitbox - 窗口内容区内的命中区。
 * @returns {{ left: number, top: number, right: number, bottom: number }} 命中区的屏幕矩形（DIP）。
 */
function hitboxScreenRect(bounds, hitbox) {
  const box = normalizeHitbox(hitbox)
  if (!box) {
    return {
      left: bounds.x,
      top: bounds.y,
      right: bounds.x + bounds.width,
      bottom: bounds.y + bounds.height,
    }
  }
  return {
    left: bounds.x + box.x,
    top: bounds.y + box.y,
    right: bounds.x + box.x + box.width,
    bottom: bounds.y + box.y + box.height,
  }
}

/**
 * 光标相对窗口的分区：'outside' | 'body' | 'margin'。
 *
 * @param {{ x: number, y: number, width: number, height: number }} bounds - 窗口内容区矩形（DIP）。
 * @param {{ x: number, y: number }} point - 真实光标位置（DIP）。
 * @param {unknown} hitbox - 窗口内容区内的命中区。
 * @returns {'outside' | 'body' | 'margin'} 光标所在分区。
 */
function pointerZone(bounds, point, hitbox) {
  if (!point || !Number.isFinite(point.x) || !Number.isFinite(point.y))
    return 'outside'
  const inWindow
    = point.x >= bounds.x
      && point.x < bounds.x + bounds.width
      && point.y >= bounds.y
      && point.y < bounds.y + bounds.height
  if (!inWindow)
    return 'outside'
  const rect = hitboxScreenRect(bounds, hitbox)
  const inBody
    = point.x >= rect.left
      && point.x <= rect.right
      && point.y >= rect.top
      && point.y <= rect.bottom
  return inBody ? 'body' : 'margin'
}

/**
 * 该不该让窗口保持穿透（`setIgnoreMouseEvents` 的第一个参数）。
 *
 * busy 期间位置完全不参与：拖拽时宠物滞后于光标，按位置判定会断掉正在使用的
 * pointermove/pointerup（“甩快了宠物自己飞出去”那类回归）。
 *
 * @param {{ x: number, y: number, width: number, height: number }} bounds - 窗口内容区矩形（DIP）。
 * @param {{ x: number, y: number }} point - 真实光标位置（DIP）。
 * @param {boolean} ignoring - 当前是否穿透（主进程镜像，避免两条通道失步）。
 * @param {boolean} busy - 渲染端是否正在使用本窗口的鼠标输入（拖拽/飞行/菜单）。
 * @param {number} [offBodyMs] - 余量区（非 busy）的连续停留时长。
 * @param {unknown} [hitbox] - 窗口内容区内的命中区。
 * @returns {boolean} 新的穿透状态。
 */
function decideWindowIgnore(bounds, point, ignoring, busy, offBodyMs = 0, hitbox = null) {
  // 首帧上报前尺寸还没落定：不要凭一个 0×0 / 个位数窗口判定可交互。
  if (!bounds || bounds.width < 8 || bounds.height < 8)
    return true
  // 渲染端还没上报命中区时没有可信的「宠物在哪」，只能保持穿透；主进程此时也不会调用。
  if (!normalizeHitbox(hitbox))
    return true
  if (busy)
    return false
  const zone = pointerZone(bounds, point, hitbox)
  if (zone === 'outside')
    return true
  if (zone === 'body')
    return false
  if (offBodyMs >= OFF_BODY_RELEASE_MS)
    return true
  return Boolean(ignoring)
}

module.exports = {
  POINTER_POLL_MS,
  OFF_BODY_RELEASE_MS,
  normalizeHitbox,
  hitboxScreenRect,
  pointerZone,
  decideWindowIgnore,
}
