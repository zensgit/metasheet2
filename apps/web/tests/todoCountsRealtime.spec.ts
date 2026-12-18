import { afterEach, describe, expect, it, vi } from 'vitest'
import { createApp, defineComponent, h, nextTick, type App as VueApp } from 'vue'

// Exercises the REAL `useTodoCountsRealtime` normalizer (mirrors
// `approvalCountsRealtime.spec.ts`'s structure for its sibling composable) — the badge's own spec
// (`approvalNavTodoBadge.spec.ts`) mocks this module entirely, so without this file the
// malformed-push handling (`normalizePayload`/`normalizeSources` returning `null`) would run under
// no test at all.

const socketHandlers = new Map<string, (payload?: unknown) => void>()
const disconnectSpy = vi.fn()
const ioSpy = vi.fn(() => ({
  on: (event: string, handler: (payload?: unknown) => void) => {
    socketHandlers.set(event, handler)
  },
  disconnect: disconnectSpy,
}))

vi.mock('socket.io-client', () => ({
  io: ioSpy,
}))

vi.mock('../src/composables/useAuth', () => ({
  useAuth: () => ({
    getToken: vi.fn().mockReturnValue('jwt-token'),
  }),
}))

describe('useTodoCountsRealtime', () => {
  let app: VueApp<Element> | null = null
  let host: HTMLDivElement | null = null

  afterEach(() => {
    app?.unmount()
    host?.remove()
    app = null
    host = null
    socketHandlers.clear()
    ioSpy.mockClear()
    disconnectSpy.mockClear()
  })

  async function mountAndSubscribe(received: (payload: unknown) => void, onTasksCountsUpdated?: () => void, onReconnected?: () => void) {
    const { useTodoCountsRealtime } = await import('../src/todo/useTodoCountsRealtime')
    let reconnect: (() => Promise<unknown>) | null = null
    const Component = defineComponent({
      setup() {
        reconnect = useTodoCountsRealtime({ onCountsUpdated: received, onTasksCountsUpdated, onReconnected }).reconnect
        return () => h('div')
      },
    })

    host = document.createElement('div')
    document.body.appendChild(host)
    app = createApp(Component)
    app.mount(host)
    await nextTick()
    await reconnect?.()
  }

  it('reconnects with a replacement account and ignores callbacks on the retired socket', async () => {
    const { notifyAuthPrincipalChange } = await import('../src/composables/authPrincipal')
    const received = vi.fn()
    await mountAndSubscribe(received)
    const old = socketHandlers.get('todo:counts-updated')!
    notifyAuthPrincipalChange()
    await nextTick()
    expect(disconnectSpy).toHaveBeenCalledTimes(1)
    expect(ioSpy).toHaveBeenCalledTimes(2)
    old({ count: 3, sources: { approval: 'ok' } })
    expect(received).not.toHaveBeenCalled()
    socketHandlers.get('todo:counts-updated')!({ count: 2, sources: { task: 'ok' } })
    expect(received).toHaveBeenCalledTimes(1)
  })

  it('invalidates on reconnect without a following event, but not on the first connect', async () => {
    const received = vi.fn()
    const reconnected = vi.fn()
    await mountAndSubscribe(received, undefined, reconnected)
    const connect = socketHandlers.get('connect')!

    connect()
    expect(reconnected).not.toHaveBeenCalled()
    connect()

    expect(reconnected).toHaveBeenCalledTimes(1)
    expect(received).not.toHaveBeenCalled()
  })

  it('ignores a stale socket reconnect after account replacement and hears only the replacement', async () => {
    const reconnected = vi.fn()
    await mountAndSubscribe(vi.fn(), undefined, reconnected)
    const { notifyAuthPrincipalChange } = await import('../src/composables/authPrincipal')
    const oldConnect = socketHandlers.get('connect')!
    oldConnect()

    notifyAuthPrincipalChange()
    await nextTick()
    expect(ioSpy).toHaveBeenCalledTimes(2)
    oldConnect()
    expect(reconnected).not.toHaveBeenCalled()

    const replacementConnect = socketHandlers.get('connect')!
    replacementConnect()
    expect(reconnected).not.toHaveBeenCalled()
    replacementConnect()
    expect(reconnected).toHaveBeenCalledTimes(1)
  })

  // Mutation guard (P3 hygiene, 2026-09-19, re-run this round rather than carried forward):
  // `cp` backup of `useTodoCountsRealtime.ts` → change the subscribed event string from
  // `'todo:counts-updated'` to `'approval:counts-updated'` (the wrong-event mutation named in
  // `impl-gate-B2-round2-20260918.md` P3-5) → `npx vitest run todoCountsRealtime` → 1 failed
  // / 4 passed, exactly this test, at the `toHaveBeenCalledWith` assertion (received 0 calls,
  // since the socket now only wires the approval-side event) → `cp` restore → `cmp`
  // byte-identical → 5/5 green again.
  it('subscribes to todo:counts-updated and normalizes a well-formed push', async () => {
    const received = vi.fn()
    await mountAndSubscribe(received)

    expect(ioSpy).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({
      path: '/socket.io',
      auth: { token: 'jwt-token' },
    }))

    socketHandlers.get('todo:counts-updated')?.({
      count: 5,
      sources: { approval: 'ok' },
      reason: 'approval-decision',
      updatedAt: '2026-09-18T00:00:00.000Z',
    })

    expect(received).toHaveBeenCalledWith({
      count: 5,
      sources: { approval: 'ok' },
      degraded: false,
      reason: 'approval-decision',
      updatedAt: '2026-09-18T00:00:00.000Z',
    })
  })

  it('listens to tasks:counts-updated only when a callback is given', async () => {
    await mountAndSubscribe(vi.fn())
    expect(socketHandlers.has('todo:counts-updated')).toBe(true)
    expect(socketHandlers.has('tasks:counts-updated')).toBe(false)
  })

  it('a tasks:counts-updated signal calls the callback with nothing from its payload, on the one socket', async () => {
    const received = vi.fn()
    const onTasks = vi.fn()
    await mountAndSubscribe(received, onTasks)

    expect(ioSpy).toHaveBeenCalledTimes(1)
    socketHandlers.get('tasks:counts-updated')?.({ count: 9 })

    expect(onTasks).toHaveBeenCalledTimes(1)
    expect(onTasks).toHaveBeenCalledWith()
    expect(received).not.toHaveBeenCalled()
  })

  it('drops a push with a non-numeric count rather than guessing', async () => {
    const received = vi.fn()
    await mountAndSubscribe(received)

    socketHandlers.get('todo:counts-updated')?.({ count: 'five', sources: { approval: 'ok' } })

    expect(received).not.toHaveBeenCalled()
  })

  it('drops a push missing `sources` rather than treating it as all-ok', async () => {
    const received = vi.fn()
    await mountAndSubscribe(received)

    socketHandlers.get('todo:counts-updated')?.({ count: 5 })

    expect(received).not.toHaveBeenCalled()
  })

  it('drops a push whose sources map carries an unrecognized status', async () => {
    const received = vi.fn()
    await mountAndSubscribe(received)

    socketHandlers.get('todo:counts-updated')?.({ count: 5, sources: { approval: 'stale' } })

    expect(received).not.toHaveBeenCalled()
  })

  it('drops a non-object push outright', async () => {
    const received = vi.fn()
    await mountAndSubscribe(received)

    socketHandlers.get('todo:counts-updated')?.(null)
    socketHandlers.get('todo:counts-updated')?.('not an object')

    expect(received).not.toHaveBeenCalled()
  })
})
