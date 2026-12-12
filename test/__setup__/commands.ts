import type { BrowserContext, Page } from 'playwright'
import type { BrowserCommand } from 'vitest/node'
import type { ShellScaffold } from './shell'
import { launchShell, logs } from './shell'
import { exchangeProcessLaunchToken } from './shell.utils'

interface BrowserDshSession {
  scaffold: ShellScaffold
  page?: Page
  errors: () => string[]
}

export interface DshRouteResponse {
  status: number
  contentType: string
  body: string
}

const sessions = new Map<string, BrowserDshSession>()

/**
 * Playwright provider 的读取面（与 `PlaywrightBrowserProvider` 同形）。
 *
 * `BrowserCommandContext` 自身不带 Playwright 的 `BrowserContext`，provider 才是持有者：
 * 它按 sessionId 维护 `contexts` / `pages` 两张表。这里按同一把 key 取用。
 */
interface PlaywrightProviderLike {
  contexts?: Map<string, BrowserContext>
  pages?: Map<string, Page>
}

function providerOf(context: { provider: unknown }): PlaywrightProviderLike {
  return context.provider as PlaywrightProviderLike
}

export const launchDsh: BrowserCommand<[], { baseUrl: string }> = async (context) => {
  if (context.provider.name !== 'playwright')
    throw new Error('DSH browser tests require the Playwright browser provider')

  const existing = sessions.get(context.sessionId)
  if (existing)
    return { baseUrl: existing.scaffold.baseUrl }

  const scaffold = await launchShell()
  sessions.set(context.sessionId, { scaffold, errors: () => [] })

  const exchange = await exchangeProcessLaunchToken(scaffold.baseUrl, scaffold.processLaunchUrl)
  if (exchange) {
    const browserContext = providerOf(context).contexts?.get(context.sessionId)
    if (browserContext)
      await browserContext.addCookies([exchange.cookie])
  }

  return { baseUrl: scaffold.baseUrl }
}

export const openDshPage: BrowserCommand<[], { url: string }> = async (context) => {
  const session = sessions.get(context.sessionId)
  if (!session)
    throw new Error('DSH shell must be launched before opening the page')

  const browserContext = providerOf(context).contexts?.get(context.sessionId)
  if (!browserContext)
    throw new Error('no Playwright browser context is attached to this session')

  const page = await browserContext.newPage()
  const consoleTripwire = logs(page)

  await page.goto(session.scaffold.baseUrl, { waitUntil: 'load' })
  session.page = page
  session.errors = consoleTripwire.errors
  return { url: page.url() }
}

export const getDshErrors: BrowserCommand<[], string[]> = async (context) => {
  const session = sessions.get(context.sessionId)
  if (!session?.page)
    return []
  return session.errors()
}

/**
 * 带 / 不带宿主登录凭据请求一条路由（Node 侧发起，不受浏览器 CORS 影响）。
 *
 * 桌宠窗口与业务路由的鉴权边界是「有没有凭据」，因此测试必须能精确控制这一个变量。
 */
export const fetchDsh: BrowserCommand<[path: string, authenticated?: boolean], DshRouteResponse> = async (context, path, authenticated = true) => {
  const session = sessions.get(context.sessionId)
  if (!session)
    throw new Error('DSH shell must be launched before requesting routes')

  const headers = authenticated && session.scaffold.cookieHeader
    ? { cookie: session.scaffold.cookieHeader }
    : undefined
  const response = await fetch(new URL(path, session.scaffold.baseUrl), {
    headers,
    signal: AbortSignal.timeout(30_000),
  })
  return {
    status: response.status,
    contentType: response.headers.get('content-type') ?? '',
    body: await response.text(),
  }
}

export const closeDsh: BrowserCommand<[], void> = async (context) => {
  const session = sessions.get(context.sessionId)
  if (!session)
    return

  sessions.delete(context.sessionId)
  await session.page?.close()
  await session.scaffold.close()
}
