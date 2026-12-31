import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  defaultElectronExe,
  electronLandingDir,
  HELPER_STABLE_MS,
  helperChildEnv,
  helperRunIsStable,
  resolveElectronPath,
  restartBackoffDelayMs,
  shouldCircuitBreak,
} from '../../src/host/electron-runtime'

/**
 * Electron 路径解析优先级 —— 完全照搬 dsh-pet 的三级候选，外加本插件新增的宿主注入
 * （`DSH_ELECTRON_PATH` / `DSH_NODE` / `DSH_NODE_EXECUTABLE`）。
 *
 * 测试必须屏蔽宿主机状态：开发机上可能真的装了 `~/.dsh/electron`，那会让「都不存在」
 * 这类断言变绿或变红都毫无意义。因此每个用例都清掉相关环境变量，并把 `DSH_HOME`
 * 指到一个不存在的临时路径。
 */
const ENV_KEYS = [
  'DSH_ELECTRON_PATH',
  'DSH_NODE',
  'DSH_NODE_EXECUTABLE',
  'DSH_PET_ELECTRON_PATH',
  // 宿主形态开关：dsh-tauri 的内核进程带它，GUI 里的 helper 不带。用例必须显式控制，
  // 否则跑测试的那个进程是什么形态，断言就跟着变。
  'ELECTRON_RUN_AS_NODE',
] as const

const saved = new Map<string, string | undefined>()

beforeEach(() => {
  for (const key of ENV_KEYS) {
    saved.set(key, process.env[key])
    delete process.env[key]
  }
  process.env.DSH_HOME = '/nonexistent/dsh-pet-lite-test-home'
})

afterEach(() => {
  for (const [key, value] of saved) {
    if (value === undefined)
      delete process.env[key]
    else
      process.env[key] = value
  }
  saved.clear()
})

describe('resolveElectronPath', () => {
  it('returns undefined when nothing exists', () => {
    expect(resolveElectronPath(['/definitely/missing-1', '/definitely/missing-2'])).toBeUndefined()
  })

  it('skips missing candidates and empty values', () => {
    expect(resolveElectronPath(['', undefined, '/definitely/missing'])).toBeUndefined()
  })

  it('honours the landing path definition', () => {
    // 唯一定义处：解析与下载都走这里，避免两处字面量漂移。
    expect(defaultElectronExe().startsWith(electronLandingDir())).toBe(true)
    expect(electronLandingDir().endsWith('electron')).toBe(true)
  })

  it('ignores a host-injected path that does not exist', () => {
    process.env.DSH_ELECTRON_PATH = '/definitely/missing-host-electron'
    process.env.DSH_NODE = '/also/missing/host-node'
    process.env.DSH_NODE_EXECUTABLE = '/also/missing/host-node-executable'
    expect(resolveElectronPath()).toBeUndefined()
  })

  /**
   * dsh-tauri 的宿主注入：内核就是随包 Electron（`ELECTRON_RUN_AS_NODE=1`），
   * `DSH_NODE` / `DSH_ELECTRON_PATH` 都指向它自己。
   *
   * 此时「路径等于 process.execPath」证明的恰恰是「机器上有一个能用的 Electron」；
   * 排除它会让桌面端白白再下载几百 MB，症状是启用后窗口始终不出现（issue #2）。
   */
  it('accepts a host-injected path equal to the current executable in node-mode hosts', () => {
    process.env.ELECTRON_RUN_AS_NODE = '1'
    process.env.DSH_NODE = process.execPath
    expect(resolveElectronPath()).toBe(process.execPath)
    expect(resolveElectronPath([process.execPath])).toBe(process.execPath)
  })

  /** DSH 0.4 的 shell-env 注入 `DSH_NODE_EXECUTABLE`，桌面端下同样指向 Electron。 */
  it('accepts DSH_NODE_EXECUTABLE in node-mode hosts', () => {
    process.env.ELECTRON_RUN_AS_NODE = '1'
    process.env.DSH_NODE_EXECUTABLE = process.execPath
    expect(resolveElectronPath()).toBe(process.execPath)
  })

  /** 反过来：GUI 里的 helper 再拉起自己才是真自举，必须继续排除。 */
  it('still ignores the current executable when the host is not in node mode', () => {
    process.env.DSH_NODE = process.execPath
    expect(resolveElectronPath()).toBeUndefined()
  })

  /**
   * 打包应用（`resources/app.asar`）不是通用 Electron：给它脚本它也只会启动自己。
   * 这类宿主即使也是 Node 模式，也必须退回自下载的 Electron。
   */
  it('ignores a packaged host binary even in node mode', () => {
    const resources = mkdtempSync(join(tmpdir(), 'dsh-pet-lite-packaged-'))
    writeFileSync(join(resources, 'app.asar'), '')
    Object.defineProperty(process, 'resourcesPath', { value: resources, configurable: true })
    try {
      process.env.ELECTRON_RUN_AS_NODE = '1'
      process.env.DSH_ELECTRON_PATH = process.execPath
      expect(resolveElectronPath()).toBeUndefined()
    }
    finally {
      delete (process as { resourcesPath?: string }).resourcesPath
      rmSync(resources, { recursive: true, force: true })
    }
  })
})

/**
 * 子进程环境。
 *
 * dsh-tauri 桌面端把 `DSH_NODE` 指向随包 Electron 时**同时**注入
 * `ELECTRON_RUN_AS_NODE=1`；该变量会沿 `process.env` 继承到桌宠窗口，让 Electron
 * 以 Node 模式跑 `main.js`（没有 `app`，立刻崩溃并进入重启循环）。必须摘掉。
 */
describe('helper child environment', () => {
  it('strips ELECTRON_RUN_AS_NODE inherited from the host', () => {
    process.env.ELECTRON_RUN_AS_NODE = '1'
    try {
      expect(helperChildEnv({}).ELECTRON_RUN_AS_NODE).toBeUndefined()
    }
    finally {
      delete process.env.ELECTRON_RUN_AS_NODE
    }
  })

  it('applies caller-injected variables on top of the inherited env', () => {
    const env = helperChildEnv({ DSH_PET_LITE_ORIGIN: 'http://127.0.0.1:3080' })
    expect(env.DSH_PET_LITE_ORIGIN).toBe('http://127.0.0.1:3080')
  })
})

/** 重启退避与熔断（上游同值：750ms 起 2× 封顶 30s，连续 12 次熔断）。 */
describe('helper restart policy', () => {
  it('backs off exponentially up to a 30s ceiling', () => {
    expect(restartBackoffDelayMs(0)).toBe(750)
    expect(restartBackoffDelayMs(1)).toBe(1500)
    expect(restartBackoffDelayMs(2)).toBe(3000)
    expect(restartBackoffDelayMs(10)).toBe(30_000)
    expect(restartBackoffDelayMs(50)).toBe(30_000)
  })

  it('trips the circuit breaker at 12 consecutive crashes', () => {
    expect(shouldCircuitBreak(11)).toBe(false)
    expect(shouldCircuitBreak(12)).toBe(true)
  })

  it('treats a 3-minute run as stable', () => {
    expect(helperRunIsStable(HELPER_STABLE_MS - 1)).toBe(false)
    expect(helperRunIsStable(HELPER_STABLE_MS)).toBe(true)
  })
})
