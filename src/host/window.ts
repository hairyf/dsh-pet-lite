import { Buffer } from 'node:buffer'
import { randomBytes, timingSafeEqual } from 'node:crypto'
import { join } from 'node:path'
import { WINDOW_TOKEN_COOKIE, WINDOW_TOKEN_HEADER } from '../shared/constants'
import { resolvePackageRoot } from './package-root'

/**
 * host/window.ts — 桌宠窗口的能力令牌与静态资源定位。
 *
 * 窗口页面由宿主 origin 提供（`/dsh-pet-lite/window/`），因此它的 `fetch` / `EventSource`
 * 与业务路由同源：既不会带上浏览器跨站标记，也不需要在 URL 里塞凭据。每次插件装配生成
 * 一枚随机令牌，Electron 主进程把它写成 HttpOnly Cookie；宿主只对**持有该令牌**的请求
 * 返回 `anonymous` 策略，其余请求仍走 DSH 自己的 Cookie 鉴权（应用内设置页就是那条路）。
 */

/** 请求头读取面：node:http 的原始头对象，或 Fetch 的 `Headers`。 */
export type WindowRequestHeaders = Headers | Readonly<Record<string, string | readonly string[] | undefined>>

const WINDOW_RENDERER_DIR = join(resolvePackageRoot(), 'runtime', 'electron-helper', 'renderer')

/** 桌宠窗口静态资源目录（`index.html` / `renderer.js`）。 */
export function windowRendererDir(): string {
  return WINDOW_RENDERER_DIR
}

/** 窗口页面或脚本的绝对路径。 */
export function windowAssetPath(file: 'index.html' | 'renderer.js'): string {
  return join(WINDOW_RENDERER_DIR, file)
}

/** 生成一枚窗口能力令牌（32 字节随机数的 base64url 文本）。 */
export function createWindowToken(): string {
  return randomBytes(32).toString('base64url')
}

/**
 * 某个监听端口对应的窗口令牌 Cookie 名。
 *
 * Cookie 只按主机名共享、不区分端口：同时跑两个宿主（桌面端 + `dsh web`）时，
 * 同名 Cookie 会互相覆盖，先开的那扇窗立刻变成 401。把端口写进名字即可让两个实例
 * 各持各的令牌，同时保留同一份 Path（`/dsh-pet-lite`）。
 */
export function windowTokenCookie(port: number | undefined): string {
  return `${WINDOW_TOKEN_COOKIE}-${port ?? 0}`
}

function headerValue(headers: WindowRequestHeaders, name: string): string | undefined {
  if (headers instanceof Headers)
    return headers.get(name) ?? undefined
  const value = headers[name]
  return typeof value === 'string' ? value : undefined
}

function cookieValue(header: string | undefined, name: string): string | undefined {
  if (!header)
    return undefined
  for (const part of header.split(';')) {
    const separator = part.indexOf('=')
    if (separator < 0)
      continue
    if (part.slice(0, separator).trim() !== name)
      continue
    const value = part.slice(separator + 1).trim()
    try {
      return decodeURIComponent(value)
    }
    catch {
      return undefined
    }
  }
  return undefined
}

function equals(presented: string, token: string): boolean {
  const left = Buffer.from(presented)
  const right = Buffer.from(token)
  return left.length === right.length && timingSafeEqual(left, right)
}

/**
 * 请求是否持有当前这枚窗口令牌。
 *
 * Cookie 是正常路径；请求头只给诊断与测试使用（浏览器页面不能伪造，也不该依赖它）。
 */
export function isWindowAuthorized(
  headers: WindowRequestHeaders,
  token: string,
  cookieName: string = WINDOW_TOKEN_COOKIE,
): boolean {
  if (!token)
    return false
  const presented = [
    headerValue(headers, WINDOW_TOKEN_HEADER),
    cookieValue(headerValue(headers, 'cookie'), cookieName),
  ]
  return presented.some(value => value !== undefined && equals(value, token))
}

/**
 * 窗口请求的路由鉴权策略。
 *
 * 持令牌 → `anonymous`（由本插件自己完成能力校验，不再要求 DSH Peer）；
 * 未持令牌 → `required`（应用内设置页等正常 DSH 客户端继续走宿主 Cookie）。
 */
export function windowAuthPolicy(
  headers: WindowRequestHeaders,
  token: string,
  cookieName: string = WINDOW_TOKEN_COOKIE,
): 'anonymous' | 'required' {
  return isWindowAuthorized(headers, token, cookieName) ? 'anonymous' : 'required'
}
