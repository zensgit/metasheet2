import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createApp, defineComponent, h, nextTick, ref, type App } from 'vue'

const h_ = vi.hoisted(() => ({
  fetchPendingCount: vi.fn(),
  getTaskSettings: vi.fn(),
}))

vi.mock('../src/tasks/tasksApi', () => ({
  fetchPendingCount: (...args: unknown[]) => h_.fetchPendingCount(...args),
  getTaskSettings: (...args: unknown[]) => h_.getTaskSettings(...args),
}))

vi.mock('../src/composables/useLocale', () => ({
  useLocale: () => ({
    locale: ref('zh-CN'),
    isZh: ref(true),
    setLocale: vi.fn(),
  }),
}))

import TasksTodoBadge from '../src/tasks/TasksTodoBadge.vue'
import { notifyTasksChanged } from '../src/tasks/tasksBadgeBus'

type Exposed = {
  reminderScope: string | null
  state: string
  count: number | null
  scope: string | null
}

let app: App | null = null
let host: HTMLElement | null = null
let exposed: Exposed | null = null

async function flush(): Promise<void> {
  await Promise.resolve()
  await Promise.resolve()
  await nextTick()
}

function mountDirect(props: { showReminder?: boolean } = {}): void {
  host = document.createElement('div')
  document.body.appendChild(host)
  app = createApp(TasksTodoBadge, { label: '任务', showReminder: true, ...props })
  exposed = app.mount(host) as unknown as Exposed
}

function mountSwitchable(initial: boolean): { shown: ReturnType<typeof ref<boolean>>; handle: ReturnType<typeof ref<Exposed | null>> } {
  const shown = ref(initial)
  const handle = ref<Exposed | null>(null)
  host = document.createElement('div')
  document.body.appendChild(host)
  const Root = defineComponent({
    name: 'ReminderBadgeHarness',
    setup() {
      return () => h(TasksTodoBadge, { label: '任务', showReminder: shown.value, ref: handle })
    },
  })
  app = createApp(Root)
  app.mount(host)
  return { shown, handle }
}

beforeEach(() => {
  h_.fetchPendingCount.mockReset().mockResolvedValue({ kind: 'ok', count: 0 })
  h_.getTaskSettings.mockReset().mockResolvedValue({ kind: 'ok', settings: { badgeScope: 'overdue' } })
})

afterEach(() => {
  app?.unmount()
  host?.remove()
  app = null
  host = null
  exposed = null
  vi.useRealTimers()
})

describe('reminder read states', () => {
  it('stays unset while the first reminder read is in flight', async () => {
    h_.fetchPendingCount.mockReturnValue(new Promise(() => {}))
    h_.getTaskSettings.mockReturnValue(new Promise(() => {}))
    mountDirect()
    await flush()
    expect(exposed?.state).toBe('loading')
    expect(exposed?.reminderScope).toBeNull()
    expect(exposed?.count).toBeNull()
  })

  it('keeps a known zero on the overdue range', async () => {
    h_.fetchPendingCount.mockResolvedValue({ kind: 'ok', count: 0 })
    h_.getTaskSettings.mockResolvedValue({ kind: 'ok', settings: { badgeScope: 'overdue' } })
    mountDirect()
    await flush()
    expect(exposed?.reminderScope).toBe('overdue')
    expect(exposed?.count).toBe(0)
    expect(exposed?.state).toBe('ready')
  })

  it('records off when settings say reminders are off', async () => {
    h_.fetchPendingCount.mockResolvedValue({ kind: 'ok', count: 1 })
    h_.getTaskSettings.mockResolvedValue({ kind: 'ok', settings: { badgeScope: 'off' } })
    mountDirect()
    await flush()
    expect(exposed?.reminderScope).toBe('off')
    expect(h_.getTaskSettings).toHaveBeenCalledWith({ suppressUnauthorizedRedirect: true })
  })

  it('records off when the count says the viewer turned reminders off', async () => {
    h_.fetchPendingCount.mockResolvedValue({ kind: 'ok', count: 0, badgeScope: 'off' })
    h_.getTaskSettings.mockResolvedValue({ kind: 'error', status: 500 })
    mountDirect()
    await flush()
    expect(exposed?.reminderScope).toBe('off')
    expect(exposed?.scope).toBe('off')
    expect(exposed?.state).toBe('ready')
  })

  it('keeps reminders off when settings say off and the count read fails', async () => {
    h_.fetchPendingCount.mockResolvedValue({ kind: 'error', status: 503 })
    h_.getTaskSettings.mockResolvedValue({ kind: 'ok', settings: { badgeScope: 'off' } })
    mountDirect()
    await flush()
    expect(exposed?.reminderScope).toBe('off')
  })

  it('marks the reminder unavailable when the count read fails', async () => {
    h_.fetchPendingCount.mockResolvedValue({ kind: 'error', status: 500 })
    h_.getTaskSettings.mockResolvedValue({ kind: 'ok', settings: { badgeScope: 'overdue' } })
    mountDirect()
    await flush()
    expect(exposed?.reminderScope).toBe('unavailable')
    expect(exposed?.state).toBe('unavailable')
    expect(exposed?.count).toBeNull()
  })

  it('marks the reminder unavailable when settings fail and the count succeeds', async () => {
    h_.fetchPendingCount.mockResolvedValue({ kind: 'ok', count: 5 })
    h_.getTaskSettings.mockResolvedValue({ kind: 'error', status: 503 })
    mountDirect()
    await flush()
    expect(exposed?.reminderScope).toBe('unavailable')
    expect(exposed?.state).toBe('ready')
    expect(exposed?.count).toBe(5)
  })

  it('does not latch a failure while the reminder row is closed', async () => {
    h_.fetchPendingCount.mockResolvedValue({ kind: 'error', status: 500 })
    mountDirect({ showReminder: false })
    await flush()
    expect(exposed?.state).toBe('unavailable')
    expect(exposed?.reminderScope).toBeNull()
    expect(h_.getTaskSettings).not.toHaveBeenCalled()
  })

  it('does not mark a failure until the open read settles', async () => {
    h_.fetchPendingCount.mockResolvedValue({ kind: 'ok', count: 4 })
    let resolveSettings!: (value: unknown) => void
    h_.getTaskSettings.mockReturnValue(new Promise((resolve) => { resolveSettings = resolve }))
    const { shown, handle } = mountSwitchable(false)
    await flush()
    expect(h_.getTaskSettings).not.toHaveBeenCalled()
    expect(handle.value?.reminderScope).toBeNull()
    shown.value = true
    await flush()
    expect(handle.value?.reminderScope).toBeNull()
    resolveSettings({ kind: 'error', status: 500 })
    await flush()
    expect(handle.value?.reminderScope).toBe('unavailable')
    expect(handle.value?.count).toBe(4)
  })

  it('keeps a newer reminder failure when an older success arrives late', async () => {
    let resolveCountA!: (value: unknown) => void
    let resolveCountB!: (value: unknown) => void
    let resolveSettingsA!: (value: unknown) => void
    let resolveSettingsB!: (value: unknown) => void
    let counts = 0
    let settings = 0
    h_.fetchPendingCount.mockImplementation(() => {
      counts += 1
      if (counts === 1) return new Promise((resolve) => { resolveCountA = resolve })
      return new Promise((resolve) => { resolveCountB = resolve })
    })
    h_.getTaskSettings.mockImplementation(() => {
      settings += 1
      if (settings === 1) return new Promise((resolve) => { resolveSettingsA = resolve })
      return new Promise((resolve) => { resolveSettingsB = resolve })
    })
    mountDirect()
    await flush()
    notifyTasksChanged()
    await flush()
    expect(counts).toBe(2)
    expect(settings).toBe(2)
    resolveCountB({ kind: 'error', status: 500 })
    resolveSettingsB({ kind: 'ok', settings: { badgeScope: 'overdue' } })
    await flush()
    expect(exposed?.reminderScope).toBe('unavailable')
    expect(exposed?.count).toBeNull()
    resolveCountA({ kind: 'ok', count: 9 })
    resolveSettingsA({ kind: 'ok', settings: { badgeScope: 'overdue' } })
    await flush()
    expect(exposed?.reminderScope).toBe('unavailable')
    expect(exposed?.count).toBeNull()
  })

  it('restores the range after a failed reminder read succeeds again', async () => {
    vi.useFakeTimers()
    h_.fetchPendingCount.mockResolvedValueOnce({ kind: 'error', status: 500 })
    h_.getTaskSettings.mockResolvedValue({ kind: 'ok', settings: { badgeScope: 'overdue' } })
    mountDirect()
    await vi.advanceTimersByTimeAsync(0)
    expect(exposed?.reminderScope).toBe('unavailable')
    expect(exposed?.count).toBeNull()
    h_.fetchPendingCount.mockResolvedValueOnce({ kind: 'ok', count: 2 })
    h_.getTaskSettings.mockResolvedValueOnce({ kind: 'ok', settings: { badgeScope: 'overdue_or_today' } })
    await vi.advanceTimersByTimeAsync(60_000)
    expect(exposed?.reminderScope).toBe('overdue_or_today')
    expect(exposed?.count).toBe(2)
    expect(exposed?.state).toBe('ready')
  })

  it('ignores a reminder that resolves after unmount and leaves no timer', async () => {
    vi.useFakeTimers()
    let resolveCount!: (value: unknown) => void
    let resolveSettings!: (value: unknown) => void
    h_.fetchPendingCount.mockReturnValue(new Promise((resolve) => { resolveCount = resolve }))
    h_.getTaskSettings.mockReturnValue(new Promise((resolve) => { resolveSettings = resolve }))
    mountDirect()
    await vi.advanceTimersByTimeAsync(0)
    expect(exposed?.state).toBe('loading')
    const calls = h_.fetchPendingCount.mock.calls.length
    app?.unmount()
    expect(vi.getTimerCount()).toBe(0)
    resolveCount({ kind: 'ok', count: 9 })
    resolveSettings({ kind: 'ok', settings: { badgeScope: 'overdue' } })
    notifyTasksChanged()
    await vi.advanceTimersByTimeAsync(180_000)
    expect(h_.fetchPendingCount).toHaveBeenCalledTimes(calls)
    expect(exposed?.reminderScope).toBeNull()
    expect(exposed?.count).toBeNull()
    app = null
    host?.remove()
    host = null
  })
})
