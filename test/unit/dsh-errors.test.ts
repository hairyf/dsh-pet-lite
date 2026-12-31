import { describe, expect, it } from 'vitest'
import {
  filterKnownUpstreamHostErrors,
  hasUpstreamTypertZodBootFailure,
  isKnownUpstreamTypertHostError,
} from '../__setup__/dsh-errors'

const GATEWAY_STACK = '    at Object.sync (http://127.0.0.1:33945/plugins/??@deepseek-ai/dsh-api-gateway/client.js,...&rev=a86b8e2a7296:1:1)'

const KNOWN_HOST_MESSAGES = [
  '[cordis-client-runner] syncing inspect providers failed: Error: gateway/definition-unavailable: typert gateway: dynamicCordisRunner/syncInspectManifest: its strict definition was withdrawn and SRC fallback is forbidden',
  '[ui-cordis] reading the Cordis inventory failed: Error: gateway/definition-unavailable: typert gateway: dynamicCordisRunner/inventory: its strict definition was withdrawn and SRC fallback is forbidden',
  '[session-status] Reminders could not be synchronized. Reload the page to reconnect: RemoteError: typert gateway: sessionStatus/follow: its strict definition was withdrawn and SRC fallback is forbidden',
  '[session-controller] control stream failed: RemoteError: typert gateway: session/control: its strict definition was withdrawn and SRC fallback is forbidden',
] as const

describe('known upstream typert host errors', () => {
  it('matches only the four exact host messages thrown by the gateway client bundle', () => {
    for (const message of KNOWN_HOST_MESSAGES)
      expect(isKnownUpstreamTypertHostError(`${message}\n${GATEWAY_STACK}`)).toBe(true)

    expect(isKnownUpstreamTypertHostError(`${KNOWN_HOST_MESSAGES[0]}\n    at http://127.0.0.1:33945/plugins/??dsh-pet-lite/client.js:1:1`)).toBe(false)
    expect(isKnownUpstreamTypertHostError('[dsh-pet-lite] load pet status failed: Error: boom')).toBe(false)
    expect(isKnownUpstreamTypertHostError('404 http://127.0.0.1:33945/dsh-pet-lite/settings')).toBe(false)
  })

  it('detects only the complete zod typert-loader boot failure', () => {
    const failure = [
      'typert-loader (@deepseek-ai/dsh-typert-loader): AggregateError: typert-loader: 2 typert contributor(s) failed to register:',
      `  - typert-loader: @deepseek-ai/dsh-file-reference exports "./typert" but importing ... failed: Error [ERR_MODULE_NOT_FOUND]: Cannot find package 'zod' imported from ...`,
      `  - typert-loader: @deepseek-ai/dsh-web exports "./typert" but importing ... failed: Error [ERR_MODULE_NOT_FOUND]: Cannot find package 'zod' imported from ...`,
    ]
    expect(hasUpstreamTypertZodBootFailure(failure)).toBe(true)
    expect(hasUpstreamTypertZodBootFailure(failure.filter(line => !line.includes('dsh-web')))).toBe(false)
    expect(hasUpstreamTypertZodBootFailure(['dsh web: http://127.0.0.1:1234/?token=test'])).toBe(false)
  })

  it('filters known host noise only when the upstream boot failure was observed', () => {
    const errors = [
      `${KNOWN_HOST_MESSAGES[0]}\n${GATEWAY_STACK}`,
      `${KNOWN_HOST_MESSAGES[1]}\n${GATEWAY_STACK}`,
      '[dsh-pet-lite] load pet status failed: Error: boom',
    ]
    expect(filterKnownUpstreamHostErrors(errors, true)).toEqual(['[dsh-pet-lite] load pet status failed: Error: boom'])
    expect(filterKnownUpstreamHostErrors(errors, false)).toEqual(errors)
  })
})
