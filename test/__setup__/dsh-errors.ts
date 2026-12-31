/**
 * DSH 0.4.0-rc.1 的 @deepseek-ai/dsh-file-reference 与 @deepseek-ai/dsh-web 在
 * typert.host.js 中导入未声明的 zod。pnpm 11 全局虚拟存储布局下 zod 不在这些包的
 * 解析路径上，typert-loader 注册失败并撤回 strict 定义，浏览器端随后收到网关错误。
 *
 * 只有宿主启动日志明确证明该上游缺陷时才分类过滤，且每条错误必须同时满足：
 * 1. 首行精确等于四类已知宿主错误之一；
 * 2. 堆栈确实来自 @deepseek-ai/dsh-api-gateway/client.js。
 * 插件来源的错误、HTTP 错误以及宿主健康时的相同文案都不会被过滤。
 */

const KNOWN_UPSTREAM_TYPERT_HOST_ERRORS = new Set<string>([
  '[cordis-client-runner] syncing inspect providers failed: Error: gateway/definition-unavailable: typert gateway: dynamicCordisRunner/syncInspectManifest: its strict definition was withdrawn and SRC fallback is forbidden',
  '[ui-cordis] reading the Cordis inventory failed: Error: gateway/definition-unavailable: typert gateway: dynamicCordisRunner/inventory: its strict definition was withdrawn and SRC fallback is forbidden',
  '[session-status] Reminders could not be synchronized. Reload the page to reconnect: RemoteError: typert gateway: sessionStatus/follow: its strict definition was withdrawn and SRC fallback is forbidden',
  '[session-controller] control stream failed: RemoteError: typert gateway: session/control: its strict definition was withdrawn and SRC fallback is forbidden',
])

const DSH_GATEWAY_CLIENT_SOURCE = '@deepseek-ai/dsh-api-gateway/client.js'

export function isKnownUpstreamTypertHostError(error: string): boolean {
  const firstLine = error.split(/\r?\n/u, 1)[0] ?? ''
  return KNOWN_UPSTREAM_TYPERT_HOST_ERRORS.has(firstLine)
    && error.includes(DSH_GATEWAY_CLIENT_SOURCE)
}

export function hasUpstreamTypertZodBootFailure(hostLines: readonly string[]): boolean {
  const log = hostLines.join('\n')
  return log.includes('typert-loader')
    && log.includes('Cannot find package \'zod\'')
    && log.includes('@deepseek-ai/dsh-file-reference')
    && log.includes('@deepseek-ai/dsh-web')
}

export function filterKnownUpstreamHostErrors(
  errors: readonly string[],
  hostHasUpstreamTypertZodFailure: boolean,
): string[] {
  if (!hostHasUpstreamTypertZodFailure)
    return [...errors]
  return errors.filter(error => !isKnownUpstreamTypertHostError(error))
}
