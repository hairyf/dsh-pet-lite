import type { IncomingMessage, ServerResponse } from 'node:http'
import type { RouteContext } from '../../src/host/routes'
import { Buffer } from 'node:buffer'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { matchRoute } from '../../src/host/routes'
import { createWindowToken, isWindowAuthorized, windowAuthPolicy, windowTokenCookie } from '../../src/host/window'
import {
  ROUTE_PREFIX,
  WINDOW_HTML_PATH,
  WINDOW_SCRIPT_PATH,
  WINDOW_TOKEN_COOKIE,
  WINDOW_TOKEN_HEADER,
} from '../../src/shared/constants'

/**
 * 桌宠窗口的宿主边界。
 *
 * 窗口页面改为宿主 origin 提供后，页面请求必须能证明「我是这枚窗口」：DSH 0.3 的入口
 * 先做 Host / Origin 栅栏，空 origin 的 file:// 页面直接 403；带内嵌凭据的 URL 又会泄漏
 * 到日志与 Referer。因此窗口用装配期生成的能力令牌 Cookie，宿主只在令牌匹配时按
 * `anonymous` 放行，其余请求继续走 DSH 自己的 Cookie 鉴权。
 */

interface Captured {
  status: number
  headers: Record<string, string | number>
  body: Buffer
}

function routeContext(rendererDir: string): RouteContext {
  return {
    desktopSupported: false,
    desktopOpen: false,
    rendererDir,
    setDesktop: async () => {},
    origin: 'http://127.0.0.1:3080',
  }
}

async function requestWindowAsset(path: string, ctx: RouteContext): Promise<Captured> {
  const route = matchRoute('GET', path)
  if (!route)
    throw new Error(`no route registered for ${path}`)

  let status = 0
  let headers: Record<string, string | number> = {}
  const chunks: Buffer[] = []
  const response = {
    writeHead: (code: number, next: Record<string, string | number>) => {
      status = code
      headers = next
    },
    end: (chunk?: Buffer | string) => {
      if (chunk !== undefined)
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))
    },
  } as unknown as ServerResponse

  await route.handle({} as IncomingMessage, response, new URL(path, 'http://127.0.0.1'), ctx)
  return { status, headers, body: Buffer.concat(chunks) }
}

let rendererDir: string

beforeEach(() => {
  rendererDir = mkdtempSync(join(tmpdir(), 'dsh-pet-lite-window-'))
  writeFileSync(join(rendererDir, 'index.html'), '<!doctype html><script src="./renderer.js"></script>')
  writeFileSync(join(rendererDir, 'renderer.js'), 'console.log("pet")')
})

afterEach(() => {
  rmSync(rendererDir, { recursive: true, force: true })
})

describe('pet window token', () => {
  it('accepts the token from its own cookie among unrelated cookies', () => {
    const token = createWindowToken()
    expect(isWindowAuthorized({ cookie: `theme=dark; ${WINDOW_TOKEN_COOKIE}=${token}; locale=zh` }, token)).toBe(true)
  })

  it('accepts the token from the diagnostic request header', () => {
    const token = createWindowToken()
    expect(isWindowAuthorized(new Headers({ [WINDOW_TOKEN_HEADER]: token }), token)).toBe(true)
  })

  it('rejects a missing, empty, malformed, or different token', () => {
    const token = createWindowToken()

    expect(isWindowAuthorized({}, token)).toBe(false)
    expect(isWindowAuthorized({ cookie: `${WINDOW_TOKEN_COOKIE}=` }, token)).toBe(false)
    expect(isWindowAuthorized({ cookie: `${WINDOW_TOKEN_COOKIE}=%E0%A4%A` }, token)).toBe(false)
    expect(isWindowAuthorized({ cookie: `${WINDOW_TOKEN_COOKIE}=${token.slice(0, -1)}` }, token)).toBe(false)
    expect(isWindowAuthorized({ cookie: `${WINDOW_TOKEN_COOKIE}=${token}` }, '')).toBe(false)
  })

  it('grants anonymous admission only to the current token', () => {
    const token = createWindowToken()

    expect(windowAuthPolicy({ cookie: `${WINDOW_TOKEN_COOKIE}=${token}` }, token)).toBe('anonymous')
    expect(windowAuthPolicy({ cookie: `${WINDOW_TOKEN_COOKIE}=stale` }, token)).toBe('required')
    expect(windowAuthPolicy({}, token)).toBe('required')
  })

  it('scopes the cookie name to the listening port', () => {
    const token = createWindowToken()
    const current = windowTokenCookie(3080)
    const other = windowTokenCookie(39999)

    expect(current).not.toBe(other)
    expect(isWindowAuthorized({ cookie: `${current}=${token}` }, token, current)).toBe(true)
    // 另一实例的 Cookie（端口不同）不能被当成这一扇窗的凭据。
    expect(isWindowAuthorized({ cookie: `${current}=${token}` }, token, other)).toBe(false)
  })

  it('issues a distinct URL-safe token on every call', () => {
    const first = createWindowToken()
    const second = createWindowToken()

    expect(first).toMatch(/^[\w-]{43}$/u)
    expect(second).toMatch(/^[\w-]{43}$/u)
    expect(first).not.toBe(second)
  })
})

describe('pet window assets', () => {
  it('serves the window page and its script from the renderer directory', async () => {
    const page = await requestWindowAsset(`${ROUTE_PREFIX}${WINDOW_HTML_PATH}`, routeContext(rendererDir))
    expect(page.status).toBe(200)
    expect(page.headers['content-type']).toBe('text/html; charset=utf-8')
    expect(page.body.toString('utf8')).toBe('<!doctype html><script src="./renderer.js"></script>')

    const script = await requestWindowAsset(`${ROUTE_PREFIX}${WINDOW_SCRIPT_PATH}`, routeContext(rendererDir))
    expect(script.status).toBe(200)
    expect(script.headers['content-type']).toBe('text/javascript; charset=utf-8')
    expect(script.body.toString('utf8')).toBe('console.log("pet")')
  })

  it('answers 500 with the missing asset name instead of an empty page', async () => {
    rmSync(join(rendererDir, 'index.html'))

    const page = await requestWindowAsset(`${ROUTE_PREFIX}${WINDOW_HTML_PATH}`, routeContext(rendererDir))
    expect(page.status).toBe(500)
    expect(page.body.toString('utf8')).toBe('PET_WINDOW_ASSET_MISSING: index.html')
  })
})
