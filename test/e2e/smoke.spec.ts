import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { commands } from 'vitest/browser'

declare module 'vitest/browser' {
  interface BrowserCommands {
    launchDsh: () => Promise<{ baseUrl: string }>
    fetchDsh: (path: string, authenticated?: boolean) => Promise<{ status: number, contentType: string, body: string }>
    openDshPage: () => Promise<{ url: string, status: number }>
    openPetSettings: () => Promise<{ accountMenuItems: string[], petMenuText: string | null, hasPetPage: boolean }>
    getDshErrors: () => Promise<string[]>
    closeDsh: () => Promise<void>
  }
}

describe('dSH shell browser mode smoke test', () => {
  let shell: Awaited<ReturnType<typeof commands.openDshPage>>

  beforeAll(async () => {
    await commands.launchDsh()
    shell = await commands.openDshPage()
  })

  afterAll(async () => {
    await commands.closeDsh()
  })

  it('opens the authenticated DSH shell in Chromium', async () => {
    expect(shell.status).toBe(200)
    const url = new URL(shell.url)
    expect(url.protocol).toMatch(/^https?:$/u)
    expect(url.pathname).toBe('/')
    expect(await commands.getDshErrors()).toEqual([])
  })

  it('serves the pet status route to the authenticated host page', async () => {
    const response = await commands.fetchDsh('/dsh-pet-lite/settings', true)
    expect(response.status).toBe(200)
  })

  it('refuses pet routes without any credential', async () => {
    const settings = await commands.fetchDsh('/dsh-pet-lite/settings', false)
    const windowPage = await commands.fetchDsh('/dsh-pet-lite/window/', false)
    expect(settings.status).toBe(401)
    expect(windowPage.status).toBe(401)
  })

  it('serves the pet window page and its script from the host origin', async () => {
    const page = await commands.fetchDsh('/dsh-pet-lite/window/', true)
    expect(page.status).toBe(200)
    expect(page.contentType).toContain('text/html')
    // 页面必须引用脚本路由（相对路径解析到 /dsh-pet-lite/window/renderer.js）。
    expect(page.body).toContain('./renderer.js')

    const script = await commands.fetchDsh('/dsh-pet-lite/window/renderer.js', true)
    expect(script.status).toBe(200)
    expect(script.contentType).toContain('text/javascript')
  })

  it('mounts the pet settings section and account-menu entry in real DSH', async () => {
    const probe = await commands.openPetSettings()
    expect(probe.hasPetPage).toBe(true)
    expect(probe.accountMenuItems.length).toBeGreaterThan(0)
    expect(probe.petMenuText).toMatch(/^(?:启用宠物|关闭宠物|Enable pet|Close pet)$/u)
    expect(probe.accountMenuItems).toContain(probe.petMenuText)
    expect(await commands.getDshErrors()).toEqual([])
  })
})
