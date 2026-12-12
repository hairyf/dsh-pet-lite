import type { Context } from '@deepseek-ai/cordis'
// 类型侧需要这两条 side-effect 导入：`ctx.webServer` / `ctx.sessions` 的 Context 增强
// 由它们各自的包声明，不导入则 tsc 看不到。
import type {} from '@deepseek-ai/dsh-host-webserver'
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { RouteContext } from './host/routes'
import { ensureElectronDownload, hasGraphicalDisplay, HelperProcess, resolveElectronPath } from './host/electron-runtime'
import { matchRoute, notFound } from './host/routes'
import { attachHost } from './host/session-stream'
import { snapshot } from './host/store'
import { createWindowToken, windowAuthPolicy, windowRendererDir, windowTokenCookie } from './host/window'
import { PLUGIN_ID, ROUTE_PREFIX, WINDOW_HTML_PATH } from './shared/constants'

/**
 * 宿主半侧（host half）—— 插件后端。
 *
 * 与 apps/desktop `packages/builtin-plugin-pet/src/index.ts` 同一套职责：
 *   - 在宿主 WebServer 上注册 `${ROUTE_PREFIX}/*` 业务路由（设置 / 清单 / 素材 / SSE）；
 *   - 把「会话活动」状态化重建后经 SSE 发布给消费端；
 *   - 按需拉起 / 守护 Electron 桌宠窗口。
 *
 * 差异：上游把窗口开合交给 Rust（Tauri `invoke` 命令），本插件自己拉起 Electron 进程。
 */

/** 需要的宿主服务：webServer（路由）、sessions（会话总线）、workspaceRegistry（归档集合）。 */
export const inject = ['webServer', 'sessions', 'workspaceRegistry']

export const name = PLUGIN_ID

export function apply(ctx: Context): void {
  // 会话总线读取面：`on` 订阅事件、`get` 惰性取服务、归档集合判定。
  attachHost(ctx as never)

  /**
   * 桌宠窗口的能力令牌。
   *
   * 窗口页面由宿主 origin 提供，但 Electron 进程没有 DSH 浏览器的登录 Cookie，
   * 因此窗口请求需要一条自己的凭据：装配期生成一次，Electron 主进程写成 HttpOnly
   * Cookie，宿主按它放行（`anonymous`）。应用内设置页不带这枚令牌，继续走 DSH 鉴权。
   */
  const windowToken = createWindowToken()
  let helper: HelperProcess | undefined
  let desktopOpen = false

  /** 当前环境能否真的开一个独立窗口（纯浏览器访问时为 false）。 */
  const desktopSupported = (): boolean => hasGraphicalDisplay() && resolveElectronPath() !== undefined

  /** 当前监听端口对应的本机 origin（素材 / 配置路由拼本机地址用）。 */
  const origin = (): string => `http://127.0.0.1:${ctx.webServer.port ?? 0}`

  const openDesktop = async (): Promise<void> => {
    if (desktopOpen)
      return
    if (!hasGraphicalDisplay())
      throw new Error('PET_DESKTOP_UNAVAILABLE: no graphical display is available')
    const port = ctx.webServer.port ?? 0
    if (!port || port <= 0)
      throw new Error('PET_WEB_PORT_UNAVAILABLE: web server is not listening yet')
    // 先复用（宿主注入 / 已有落地），确实没有才下载。反过来做会让「有 Electron 却排在
    // 下载后面」和「没有 Electron 时先被 gate 拦下、下载永远跑不到」两种错法同时成立。
    const electronPath = resolveElectronPath() ?? await ensureElectronDownload()
    if (!electronPath)
      throw new Error('PET_DESKTOP_UNAVAILABLE: no usable Electron runtime')
    const cookieName = windowTokenCookie(port)
    const process_ = new HelperProcess(
      {
        electronPath,
        env: {
          // 与上游同一组注入：窗口从宿主拿成品配置，不自己解析磁盘。
          DSH_PET_LITE_ORIGIN: `http://127.0.0.1:${port}`,
          DSH_PET_LITE_CONFIG_URL: `http://127.0.0.1:${port}${ROUTE_PREFIX}/catalog`,
          // 窗口页面与令牌必须同一来源：页面过 DSH 的 Host / Origin 栅栏，令牌过业务路由。
          DSH_PET_LITE_WINDOW_URL: `http://127.0.0.1:${port}${ROUTE_PREFIX}${WINDOW_HTML_PATH}`,
          DSH_PET_LITE_WINDOW_TOKEN: windowToken,
          DSH_PET_LITE_WINDOW_COOKIE: cookieName,
        },
      },
      {
        debug: message => ctx.logger?.debug?.(message),
        error: message => ctx.logger?.error?.(message),
        info: message => ctx.logger?.info?.(message),
        warn: message => ctx.logger?.warn?.(message),
      },
    )
    process_.start()
    helper = process_
    desktopOpen = true
  }

  const closeDesktop = async (): Promise<void> => {
    if (!desktopOpen)
      return
    helper?.stop('settings-change')
    helper = undefined
    desktopOpen = false
  }

  const routeContext: RouteContext = {
    get desktopSupported() {
      return desktopSupported()
    },
    get desktopOpen() {
      return desktopOpen
    },
    setDesktop: async (open) => {
      if (open)
        await openDesktop()
      else
        await closeDesktop()
    },
    get origin() {
      return origin()
    },
    rendererDir: windowRendererDir(),
  }

  ctx.effect(() => {
    const dispose = ctx.webServer.register({
      kind: 'prefix',
      path: ROUTE_PREFIX,
      // 持有窗口令牌的请求由本插件校验（窗口进程没有 DSH 登录态）；其余请求照旧由宿主
      // Cookie 鉴权，应用内设置页因此完全不受影响。
      // Cookie 名带端口：桌面端与 `dsh web` 同时跑时两扇窗不会互相覆盖令牌。
      auth: request => windowAuthPolicy(request.headers, windowToken, windowTokenCookie(ctx.webServer.port)),
      handler: async (req: IncomingMessage, res: ServerResponse) => {
        const url = new URL(req.url ?? '/', 'http://127.0.0.1')
        const route = matchRoute(req.method ?? 'GET', url.pathname)
        if (!route) {
          notFound(res, url.pathname)
          return
        }
        try {
          await route.handle(req, res, url, routeContext)
        }
        catch (error) {
          if (!res.headersSent)
            res.writeHead(500, { 'content-type': 'text/plain; charset=utf-8' })
          res.end(`PET_ROUTE_FAILED: ${error instanceof Error ? error.message : String(error)}`)
        }
      },
    })
    return () => {
      dispose()
      attachHost(undefined)
      void closeDesktop()
      helper = undefined
    }
  }, `${PLUGIN_ID}: routes`)

  // 启动时把「上次退出前是启用态」的桌宠拉起来。
  //
  // 这里**不**先用 `desktopSupported()` 判门：桌面能力可以现取（本机已有、宿主注入，或由
  // `ensureElectronDownload` 下载）。先判门会让「本机还没有 Electron」的桌面用户永远等不到
  // 那次下载，症状是「设置里开着、日志里什么都没有」。真正做不到的情况由 `openDesktop` 抛错，
  // 下面的日志会把原因说出来。
  ctx.effect(() => {
    const status = snapshot({ desktopSupported: desktopSupported(), desktopOpen: false })
    if (status.enabled && status.active_pet !== '') {
      void openDesktop().catch((error: unknown) => {
        ctx.logger?.warn?.(`dsh-pet-lite: desktop window not opened: ${error instanceof Error ? error.message : String(error)}`)
      })
    }
    return () => {
      void closeDesktop()
    }
  }, `${PLUGIN_ID}: desktop lifecycle`)
}
