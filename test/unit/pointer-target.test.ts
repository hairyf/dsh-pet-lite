import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

/**
 * 桌面 helper「Linux 点击穿透兜底」的判定与装配测试。
 *
 * 背景（issue #3）：Linux/X11 上 `setIgnoreMouseEvents(true, { forward: true })` 的
 * forward 钩子不存在，窗口穿透后渲染端收不到 pointermove，命中判定永远不触发，
 * 桌宠整窗永久穿透、无法交互。修法是主进程 60ms 轮询真实光标独立判定 —— 本文件把
 * 判定规则、命中区几何，以及 main.cjs 里「唯一出口 + 轮询 + X11 任务栏」的装配钉住
 * （Electron 起不来，装配只能读源码断言）。
 */

const require = createRequire(import.meta.url)
const helper = '../../runtime/electron-helper/'

interface Hitbox {
  x: number
  y: number
  width: number
  height: number
}

interface Bounds {
  x: number
  y: number
  width: number
  height: number
}

interface PointerTarget {
  POINTER_POLL_MS: number
  OFF_BODY_RELEASE_MS: number
  normalizeHitbox: (value: unknown) => Hitbox | null
  hitboxScreenRect: (bounds: Bounds, hitbox: unknown) => { left: number, top: number, right: number, bottom: number }
  pointerZone: (bounds: Bounds, point: { x: number, y: number }, hitbox: unknown) => 'outside' | 'body' | 'margin'
  decideWindowIgnore: (
    bounds: Bounds,
    point: { x: number, y: number },
    ignoring: boolean,
    busy?: boolean,
    offBodyMs?: number,
    hitbox?: unknown,
  ) => boolean
}

const {
  POINTER_POLL_MS,
  OFF_BODY_RELEASE_MS,
  normalizeHitbox,
  hitboxScreenRect,
  pointerZone,
  decideWindowIgnore,
} = require(`${helper}pointer-target.cjs`) as PointerTarget

/** 窗口内容区（DIP）：与真实桌宠窗口同量级。 */
const bounds: Bounds = { x: 1000, y: 500, width: 600, height: 520 }
/** 宠物命中区（窗口内容区坐标）：左右各 50、上方气泡画布 120 之后的身体区域。 */
const hitbox: Hitbox = { x: 100, y: 200, width: 400, height: 240 }
/** 命中区中心（屏幕坐标）。 */
const center = { x: bounds.x + hitbox.x + hitbox.width / 2, y: bounds.y + hitbox.y + hitbox.height / 2 }
/** 窗口内但在命中区外（上方气泡画布 / 四周留白）。 */
const margin = { x: bounds.x + 10, y: bounds.y + 10 }
/** 窗口外。 */
const outside = { x: bounds.x + bounds.width + 100, y: bounds.y + 100 }

describe('pointerZone —— 窗口分区的唯一来源', () => {
  it('命中区内是 body（右/下边界也算命中）', () => {
    expect(pointerZone(bounds, center, hitbox)).toBe('body')
    expect(pointerZone(bounds, {
      x: bounds.x + hitbox.x + hitbox.width,
      y: bounds.y + hitbox.y + hitbox.height,
    }, hitbox)).toBe('body')
  })

  it('窗口内、命中区外是 margin', () => {
    expect(pointerZone(bounds, margin, hitbox)).toBe('margin')
    // 命中区左侧留白与上方气泡画布都要算 margin，而不是 body
    expect(pointerZone(bounds, { x: bounds.x + hitbox.x - 1, y: center.y }, hitbox)).toBe('margin')
    expect(pointerZone(bounds, { x: center.x, y: bounds.y + hitbox.y - 1 }, hitbox)).toBe('margin')
  })

  it('窗口外是 outside（右/下边缘是开区间）', () => {
    expect(pointerZone(bounds, outside, hitbox)).toBe('outside')
    expect(pointerZone(bounds, { x: bounds.x - 1, y: center.y }, hitbox)).toBe('outside')
    expect(pointerZone(bounds, { x: bounds.x, y: bounds.y + bounds.height }, hitbox)).toBe('outside')
    expect(pointerZone(bounds, { x: bounds.x + bounds.width, y: bounds.y }, hitbox)).toBe('outside')
  })

  it('坐标非法时按窗外处理，不产生 NaN 分区', () => {
    expect(pointerZone(bounds, { x: Number.NaN, y: 0 }, hitbox)).toBe('outside')
  })
})

describe('hitboxScreenRect —— 窗口内容区坐标 → 屏幕坐标', () => {
  it('把命中区平移到窗口在屏幕上的位置', () => {
    expect(hitboxScreenRect(bounds, hitbox)).toEqual({
      left: bounds.x + hitbox.x,
      top: bounds.y + hitbox.y,
      right: bounds.x + hitbox.x + hitbox.width,
      bottom: bounds.y + hitbox.y + hitbox.height,
    })
  })

  it('没有命中区时退化成整窗（调用方此时不会开始轮询）', () => {
    expect(hitboxScreenRect(bounds, null)).toEqual({
      left: bounds.x,
      top: bounds.y,
      right: bounds.x + bounds.width,
      bottom: bounds.y + bounds.height,
    })
  })
})

describe('decideWindowIgnore —— Linux 兜底通道的判定规则', () => {
  it('光标在宠物身体上 → 不穿透（无论当前状态如何）', () => {
    expect(decideWindowIgnore(bounds, center, true, false, 0, hitbox)).toBe(false)
    expect(decideWindowIgnore(bounds, center, false, false, 0, hitbox)).toBe(false)
  })

  it('光标在窗口外 → 穿透', () => {
    expect(decideWindowIgnore(bounds, outside, false, false, 0, hitbox)).toBe(true)
    expect(decideWindowIgnore(bounds, outside, true, false, 0, hitbox)).toBe(true)
  })

  it('余量区保持当前状态，停满 400ms 才恢复穿透', () => {
    expect(decideWindowIgnore(bounds, margin, false, false, 0, hitbox)).toBe(false)
    expect(decideWindowIgnore(bounds, margin, true, false, 0, hitbox)).toBe(true)
    expect(decideWindowIgnore(bounds, margin, false, false, OFF_BODY_RELEASE_MS - 1, hitbox)).toBe(false)
    expect(decideWindowIgnore(bounds, margin, false, false, OFF_BODY_RELEASE_MS, hitbox)).toBe(true)
  })

  it('busy（拖拽/飞行）是否决权：位置完全不参与，绝不在按住时翻回穿透', () => {
    const spots = [outside, margin, center, { x: -99999, y: -99999 }]
    for (const point of spots) {
      expect(decideWindowIgnore(bounds, point, true, true, OFF_BODY_RELEASE_MS * 100, hitbox)).toBe(false)
      expect(decideWindowIgnore(bounds, point, false, true, OFF_BODY_RELEASE_MS * 100, hitbox)).toBe(false)
    }
  })

  it('命中区未上报 / 窗口尺寸未落定 → 保持穿透', () => {
    expect(decideWindowIgnore(bounds, center, true, false, 0, null)).toBe(true)
    expect(decideWindowIgnore(bounds, center, true, false, 0, { width: 0, height: 0 })).toBe(true)
    expect(decideWindowIgnore({ x: 0, y: 0, width: 4, height: 4 }, { x: 0, y: 0 }, false, false, 0, hitbox)).toBe(true)
  })

  it('轮询间隔与释放阈值是命名常量（与 dsh-pet 同值，issue 实测）', () => {
    expect(POINTER_POLL_MS).toBe(60)
    expect(OFF_BODY_RELEASE_MS).toBe(400)
  })
})

describe('normalizeHitbox —— 渲染端上报值的清洗', () => {
  it('合法的四元组原样保留（含小数）', () => {
    expect(normalizeHitbox({ x: 10.5, y: 20, width: 300, height: 200.25 })).toEqual({
      x: 10.5,
      y: 20,
      width: 300,
      height: 200.25,
    })
  })

  it('缺字段、非数字、非正尺寸一律丢弃', () => {
    for (const value of [null, undefined, {}, { x: 1, y: 2 }, { x: 1, y: 2, width: 0, height: 3 }, { x: 'a', y: 2, width: 3, height: 4 }])
      expect(normalizeHitbox(value)).toBeNull()
  })
})

describe('源码守卫 —— main.cjs / preload / 渲染端的兜底装配必须在位', () => {
  const readSource = (rel: string): string => readFileSync(fileURLToPath(new URL(rel, import.meta.url)), 'utf8')
  const main = readSource(`${helper}main.cjs`)
  const preload = readSource(`${helper}preload.cjs`)
  const renderer = readSource('../../src/renderer/index.tsx')

  it('主进程的 Linux 轮询存在且走纯判定，间隔是命名常量', () => {
    expect(main).toMatch(/require\('\.\/x11-pointer\.cjs'\)/)
    expect(main).toMatch(/require\('\.\/pointer-target\.cjs'\)/)
    expect(main).toMatch(/setInterval\(\(\) => \{/)
    expect(main).toMatch(/\}, POINTER_POLL_MS\)/)
    expect(main).toMatch(/decideWindowIgnore\(/)
    expect(main).toMatch(/getContentBounds\(\)/)
  })

  it('所有穿透翻转都走 setWindowIgnore 唯一出口', () => {
    const allCalls = main.match(/\.setIgnoreMouseEvents\(/g) ?? []
    const body = /function setWindowIgnore[\s\S]*?\n\}/.exec(main)?.[0] ?? ''
    const inBody = body.match(/\.setIgnoreMouseEvents\(/g) ?? []
    expect(inBody.length).toBeGreaterThan(0)
    expect(inBody).toHaveLength(allCalls.length)
  })

  it('穿透分支不再把 forward 当成交互前提', () => {
    expect(main).toMatch(/process\.platform === 'linux'[\s\S]{0,160}setIgnoreMouseEvents\(value\)/)
    expect(main).toMatch(/setIgnoreMouseEvents\(value, \{ forward: true \}\)/)
  })

  it('linux 穿透态在镜像不变时也会重新落一次（Electron 43 的 X11 输入区重置）', () => {
    expect(main).toMatch(/function setWindowIgnore\(target, value, reassert = false\)/)
    expect(main).toMatch(/setWindowIgnore\(target, true, true\)/)
  })

  it('窗口关闭时停掉轮询并清掉命中区/租约状态', () => {
    expect(main).toMatch(/stopPointerFallback\?\.\(\)/)
    expect(main).toMatch(/hitbox = null/)
    expect(main).toMatch(/offBodyMs = 0/)
    expect(main).toMatch(/lastRequested\.delete\(windowId\)/)
  })

  it('渲染端上报命中区，preload 暴露同名通道', () => {
    expect(preload).toMatch(/setHitbox\(rect\)/)
    expect(preload).toMatch(/'pet:set-hitbox'/)
    expect(renderer).toMatch(/setHitbox:/)
    expect(renderer).toMatch(/setHitbox\(\{/)
    expect(renderer).toMatch(/getBoundingClientRect\(\)/)
  })

  it('任务栏在 X11 上走 EWMH：show 之后重申 setSkipTaskbar', () => {
    expect(main).toMatch(/require\('\.\/x11-taskbar\.cjs'\)/)
    expect(main).toMatch(/created\.on\('show', \(\) => keepOffTaskbar\(created\)\)/)
    expect(main).toMatch(/applySkipTaskbar\(\{ xid \}\)/)
    expect(main).toMatch(/setTimeout\(reassertTaskbarX11, 100, target\)/)
  })
})
