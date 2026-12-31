import type { PetSessionPayload } from '../../src/shared/types'
import { afterEach, describe, expect, it } from 'vitest'
import { attachHost, sessionStream } from '../../src/host/session-stream'

/**
 * 宿主会话总线监听的最小测试替身：记录事件处理器并可手动广播。
 * 契约按 DSH 0.4：`workspace/session-stop` 携带 `{ sessionIds }` 列表。
 */
function fakeHost() {
  const handlers = new Map<string, Set<(...args: unknown[]) => void>>()
  return {
    on(event: string, handler: (...args: unknown[]) => void) {
      const set = handlers.get(event) ?? new Set()
      set.add(handler)
      handlers.set(event, set)
      return () => set.delete(handler)
    },
    emit(event: string, ...args: unknown[]) {
      for (const handler of handlers.get(event) ?? [])
        handler(...args)
    },
    get(name: string) {
      if (name === 'sessionTitle')
        return { get: () => ({ title: '项目标题' }) }
      return undefined
    },
    workspaceRegistry: { archivedSessionIds: [] as string[] },
  }
}

function collectFrames() {
  const frames: Array<{ action: string, payload: PetSessionPayload }> = []
  const sink = {
    push(frame: string) {
      frames.push(JSON.parse(frame))
    },
    close() {},
  }
  return { frames, sink }
}

const cleanups: Array<() => void> = []

afterEach(() => {
  for (const cleanup of cleanups.splice(0))
    cleanup()
  attachHost(undefined)
})

describe('sessionStream host event bridge', () => {
  it('removes every session listed by a DSH 0.4 workspace/session-stop request', () => {
    const host = fakeHost()
    attachHost(host as never)
    const { frames, sink } = collectFrames()
    const { detach } = sessionStream.start(sink)
    cleanups.push(detach)

    const session = { id: 's1', header: { cwd: '/work/project' } }
    const second = { id: 's2', header: { cwd: '/work/other' } }
    host.emit('session/event', session, { type: 'turn/start', seq: 1, time: 1, data: { turn: 1 } })
    host.emit('session/event', second, { type: 'turn/start', seq: 1, time: 2, data: { turn: 1 } })
    expect(frames.some(frame => frame.action === 'create' && frame.payload.id === 's1')).toBe(true)
    expect(frames.some(frame => frame.action === 'create' && frame.payload.id === 's2')).toBe(true)

    frames.length = 0
    host.emit('workspace/session-stop', { sessionIds: ['s1', 's2'] })
    expect(frames.map(frame => [frame.action, frame.payload.id]).sort()).toEqual([
      ['remove', 's1'],
      ['remove', 's2'],
    ])

    // 重复停止是幂等的；未列出的会话也不受影响。
    frames.length = 0
    host.emit('workspace/session-stop', { sessionIds: ['s1'] })
    expect(frames).toEqual([])
  })

  it('handles malformed or empty session-stop requests without throwing', () => {
    const host = fakeHost()
    attachHost(host as never)
    const { frames, sink } = collectFrames()
    const { detach } = sessionStream.start(sink)
    cleanups.push(detach)

    expect(() => host.emit('workspace/session-stop', { sessionIds: [] })).not.toThrow()
    expect(() => host.emit('workspace/session-stop', {})).not.toThrow()
    expect(frames).toEqual([])
  })

  it('projects DSH 0.4 session and assistant-stream events into pet frames', () => {
    const host = fakeHost()
    attachHost(host as never)
    const { frames, sink } = collectFrames()
    const { detach } = sessionStream.start(sink)
    cleanups.push(detach)

    const session = { id: 's1', header: { cwd: '/work/project' } }
    host.emit('session/event', session, { type: 'turn/start', seq: 1, time: 1, data: { turn: 1 } })
    host.emit('agent/assistant-stream', {
      agent: { session },
      frame: { type: 'chunk', attemptId: 'a1', revision: 1, index: 0, time: 2, chunk: { type: 'reasoning-delta', text: '分析中' } },
    })
    expect(frames.some(frame => frame.payload.liveActivity?.kind === 'reasoning'
      && frame.payload.liveActivity?.text === '分析中')).toBe(true)

    frames.length = 0
    host.emit('session/event', session, {
      type: 'tool/call',
      seq: 2,
      time: 3,
      data: { turn: 1, step: 1, callId: 'c1', name: 'bash', arguments: '{"command":"pnpm test"}' },
    })
    expect(frames.some(frame => frame.payload.workStatus === 'working'
      && frame.payload.liveActivity?.name === 'bash')).toBe(true)

    frames.length = 0
    host.emit('session/event', session, {
      type: 'tool/result',
      seq: 3,
      time: 4,
      data: { turn: 1, step: 1, message: { role: 'tool', toolCallId: 'c1', content: [] } },
    })
    expect(frames.at(-1)?.payload.workStatus).toBe('result')

    frames.length = 0
    host.emit('session/event', session, {
      type: 'turn/end',
      seq: 4,
      time: 5,
      data: { turn: 1, reason: { kind: 'error', error: { message: '模型调用失败' } } },
    })
    expect(frames.at(-1)?.payload.workStatus).toBe('error')
    expect(frames.at(-1)?.payload.lastAgentError).toBe('模型调用失败')

    // DSH 0.4 的 agent/status 仍携带 agent.session.id；idle 是中断回合的兜底。
    frames.length = 0
    host.emit('session/event', session, { type: 'turn/start', seq: 5, time: 6, data: { turn: 2 } })
    frames.length = 0
    host.emit('agent/status', { status: 'idle', agent: { session } })
    expect(frames.at(-1)?.payload.workStatus).toBeUndefined()
    expect(frames.at(-1)?.payload.running).toBe(false)
  })
})
