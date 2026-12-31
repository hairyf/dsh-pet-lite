import type { BrowserContext, Page } from 'playwright'
import type { BrowserCommand } from 'vitest/node'
import type { ShellScaffold } from './shell'
import { PET_MENU_ITEM_ATTRIBUTE } from '../../src/client/constants'
import { filterKnownUpstreamHostErrors } from './dsh-errors'
import { launchShell, logs } from './shell'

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

export interface PetSettingsProbe {
  accountMenuItems: string[]
  petMenuText: string | null
  hasPetPage: boolean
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

  return { baseUrl: scaffold.baseUrl }
}

export const openDshPage: BrowserCommand<[], { url: string, status: number }> = async (context) => {
  const session = sessions.get(context.sessionId)
  if (!session)
    throw new Error('DSH shell must be launched before opening the page')

  const browserContext = providerOf(context).contexts?.get(context.sessionId)
  if (!browserContext)
    throw new Error('no Playwright browser context is attached to this session')

  await browserContext.addCookies([session.scaffold.cookie])
  const page = await browserContext.newPage()
  const consoleTripwire = logs(page)

  const response = await page.goto(session.scaffold.baseUrl, { waitUntil: 'load' })
  if (!response)
    throw new Error('DSH shell navigation returned no response')
  session.page = page
  session.errors = consoleTripwire.errors
  return { url: page.url(), status: response.status() }
}

export const getDshErrors: BrowserCommand<[], string[]> = async (context) => {
  const session = sessions.get(context.sessionId)
  if (!session?.page)
    return []
  return filterKnownUpstreamHostErrors(
    session.errors(),
    session.scaffold.hasUpstreamTypertZodFailure(),
  )
}

/**
 * 关闭首屏的预览说明与 API Key 配置向导，并等待菜单入口真正可交互。
 *
 * 英文界面按钮是「Continue」与「Configure later」；必须精确匹配，
 * 避免误点「Save and continue」或漏掉首字母小写的 Configure later。
 */
async function dismissOnboarding(page: Page): Promise<void> {
  const skip = page.getByRole('button', { name: /^(?:稍后配置|稍后|Configure later|Skip(?: for now)?|Later)$/iu }).first()
  const cont = page.getByRole('button', { name: /^(?:继续|Continue|知道了|Got it)$/iu }).first()
  const masks = page.locator('div[aria-hidden="true"][class*="mask"]')
  const entry = page.locator('button[aria-label="账号菜单"], button[aria-label="Account menu"], button[aria-label="设置"], button[aria-label="Settings"]').first()
  const deadline = Date.now() + 30_000
  let clearSince: number | null = null
  while (Date.now() < deadline) {
    if (await skip.isVisible().catch(() => false)) {
      await skip.click({ timeout: 5_000 }).catch(() => {})
      clearSince = null
      await page.waitForTimeout(150)
      continue
    }
    if (await cont.isVisible().catch(() => false)) {
      await cont.click({ timeout: 5_000 }).catch(() => {})
      clearSince = null
      await page.waitForTimeout(150)
      continue
    }
    if (await masks.count() === 0 && await entry.isVisible().catch(() => false)) {
      clearSince ??= Date.now()
      if (Date.now() - clearSince >= 800)
        return
    }
    else {
      clearSince = null
      if (await masks.count() > 0)
        await page.keyboard.press('Escape').catch(() => {})
    }
    await page.waitForTimeout(150)
  }
  const buttons = await page.getByRole('button').allTextContents().catch(() => [])
  throw new Error(`onboarding dialogs did not clear within 30s: ${JSON.stringify(buttons)}`)
}

/**
 * 打开真实 DSH 的设置面板并进入「宠物」分区。
 *
 * DSH 0.4 把设置入口收进账号菜单；这里同时兼容旧的独立设置按钮。
 * 验证 `settings.section` slot 确实由插件注册并挂载，而不是只测 HTTP 路由。
 */
export const openPetSettings: BrowserCommand<[], PetSettingsProbe> = async (context) => {
  const session = sessions.get(context.sessionId)
  if (!session?.page)
    throw new Error('DSH shell must be opened before probing pet settings')
  const page = session.page

  await dismissOnboarding(page)

  const accountMenuItems: string[] = []
  let petMenuText: string | null = null
  const direct = page.locator('button[aria-label="设置"], button[aria-label="Settings"]').first()
  if (await direct.count()) {
    await direct.click({ timeout: 15_000 })
  }
  else {
    await page.locator('button[aria-label="账号菜单"], button[aria-label="Account menu"]').first().click({ timeout: 15_000 })
    const menuItems = page.locator('[role="menuitem"]')
    const settingsItem = menuItems.filter({ hasText: /设置|Settings/ }).first()
    await settingsItem.waitFor({ state: 'visible', timeout: 15_000 })
    const petItem = page.locator(`[role="menuitem"][${PET_MENU_ITEM_ATTRIBUTE}]`).first()
    try {
      await petItem.waitFor({ state: 'visible', timeout: 10_000 })
    }
    catch (error) {
      const diagnostics = await page.evaluate(attr => ({
        lang: document.documentElement.lang,
        languages: [...navigator.languages],
        items: [...document.querySelectorAll('[role="menuitem"]')].map(item => ({
          text: item.textContent?.trim() ?? '',
          pet: item.hasAttribute(attr),
        })),
      }), PET_MENU_ITEM_ATTRIBUTE)
      throw new Error(`pet menu item was not injected into the account menu: ${JSON.stringify(diagnostics)}`, { cause: error })
    }
    petMenuText = (await petItem.textContent())?.trim() ?? null
    for (const text of await menuItems.allTextContents())
      accountMenuItems.push(text.trim())
    await settingsItem.click({ timeout: 15_000 })
  }

  const dialog = page.locator('[role="dialog"]').first()
  const nav = dialog.getByRole('button', { name: /^宠物$|^Pets$/ }).first()
  if (await nav.count())
    await nav.click({ timeout: 15_000 })
  else
    await dialog.getByText(/^宠物$|^Pets$/).first().click({ timeout: 15_000 })

  const panel = page.locator('[data-pet-page="1"]').first()
  await panel.waitFor({ state: 'visible', timeout: 20_000 })
  return { accountMenuItems, petMenuText, hasPetPage: true }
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

  const response = await session.scaffold.api(path, authenticated)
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
