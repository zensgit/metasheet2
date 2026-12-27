/**
 * Notification Center S1b — MetaNotificationBell render + interaction.
 * Bell + unread badge, panel open loads the list, unread dot, click-to-locate emits navigate +
 * marks the item read, mark-all-read. A failing client must not crash the component (P2-1).
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createApp, h, nextTick, type App } from 'vue'
import MetaNotificationBell from '../src/multitable/components/MetaNotificationBell.vue'
import { useLocale } from '../src/composables/useLocale'
import type { MetaRecordSubscriptionNotification } from '../src/multitable/types'

function notif(id: string, readAt: string | null = null): MetaRecordSubscriptionNotification {
  return { id, sheetId: 's1', recordId: `rec_${id}`, userId: 'u1', eventType: 'record.updated', actorId: null, revisionId: null, commentId: null, message: null, createdAt: '2026-06-16T00:00:00Z', readAt }
}
// F9b (#5664): non-record-triggered automations (webhook.received / approval.task_created|completed /
// schedule) deliver `send_notification` rows with `record_id = ''` — there is no record to locate.
function notifNoRecord(id: string, readAt: string | null = null): MetaRecordSubscriptionNotification {
  return { id, sheetId: 's1', recordId: '', userId: 'u1', eventType: 'notification.sent', actorId: null, revisionId: null, commentId: null, message: 'Webhook received', createdAt: '2026-06-16T00:00:00Z', readAt }
}
// B1-S1 D0-A: a durable button-delivered notification carries a custom message body.
function notifSent(id: string, message: string): MetaRecordSubscriptionNotification {
  return { id, sheetId: 's1', recordId: `rec_${id}`, userId: 'u1', eventType: 'notification.sent', actorId: null, revisionId: null, commentId: null, message, createdAt: '2026-06-16T00:00:00Z', readAt: null }
}
// The ambient unread fetch is idle-deferred (scheduleIdle → setTimeout(0) in
// jsdom), so flush drains one macrotask in addition to microtasks/ticks.
const flush = async () => { await nextTick(); await Promise.resolve(); await Promise.resolve(); await new Promise((resolve) => setTimeout(resolve, 0)); await nextTick() }

function mount(over: Record<string, unknown> = {}, onNavigate?: (p: unknown) => void, captureSession?: () => () => boolean) {
  const apiClient = {
    listRecordSubscriptionNotifications: vi.fn(async () => [notif('a'), notif('b', '2026-06-16T01:00:00Z')]),
    getRecordSubscriptionUnreadCount: vi.fn(async () => 2),
    markRecordSubscriptionNotificationsRead: vi.fn(async () => 1),
    markAllRecordSubscriptionNotificationsRead: vi.fn(async () => 1),
    ...over,
  }
  const container = document.createElement('div')
  document.body.appendChild(container)
  const app = createApp({ render: () => h(MetaNotificationBell, { apiClient: apiClient as never, captureSession, ...(onNavigate ? { onNavigate } : {}) }) })
  app.mount(container)
  return { container, app, apiClient }
}

describe('MetaNotificationBell (S1b)', () => {
  let mounted: { container: HTMLElement; app: App } | null = null
  afterEach(() => { if (mounted) { mounted.app.unmount(); mounted.container.remove(); mounted = null } })

  type Bell = ReturnType<typeof mount>
  const toggle = (m: Bell) => m.container.querySelector<HTMLButtonElement>('[data-test="notification-bell-btn"]')!.click()
  const markAll = (m: Bell) => m.container.querySelector<HTMLElement>('[data-test="notification-mark-all"]')!.click()
  const badge = (m: Bell) => m.container.querySelector('[data-test="notification-bell-badge"]')?.textContent
  const dots = (m: Bell) => m.container.querySelectorAll('[data-test="notification-unread-dot"]')
  const itemsIn = (m: Bell) => m.container.querySelectorAll('[data-test="notification-item"]')

  async function reopen(m: Bell) {
    toggle(m)
    await flush()
    toggle(m)
    await flush()
  }

  function deferred<T>() {
    let resolve!: (value: T) => void
    let reject!: (reason: unknown) => void
    const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej })
    return { promise, resolve, reject }
  }

  function queuedList() {
    const tasks: Array<ReturnType<typeof deferred<MetaRecordSubscriptionNotification[]>>> = []
    const fn = vi.fn(() => {
      const task = deferred<MetaRecordSubscriptionNotification[]>()
      tasks.push(task)
      return task.promise
    })
    return { tasks, fn }
  }

  async function startSingleRead(api: Record<string, unknown>, list = () => [notifNoRecord('a')]) {
    const m = mount({
      listRecordSubscriptionNotifications: vi.fn(async () => list()),
      getRecordSubscriptionUnreadCount: vi.fn(async () => 1),
      ...api,
    })
    mounted = m
    await flush()
    toggle(m)
    await flush()
    ;(itemsIn(m)[0] as HTMLElement).click()
    await flush()
    toggle(m)
    await flush()
    return m
  }

  it.each(['single-first', 'bulk-first'] as const)('single read failure is hidden after mark-all succeeds (%s)', async (order) => {
    const read = deferred<number>()
    const bulk = deferred<number>()
    const m = await startSingleRead({
      markRecordSubscriptionNotificationsRead: vi.fn(() => read.promise),
      markAllRecordSubscriptionNotificationsRead: vi.fn(() => bulk.promise),
    })
    markAll(m)
    await flush()
    if (order === 'single-first') {
      read.reject(new Error('read fail'))
      await flush()
      expect(m.container.querySelector('.meta-notif-bell__state--error')?.textContent).toContain('read fail')
      expect(dots(m)).toHaveLength(1)
      bulk.resolve(1)
    } else {
      bulk.resolve(1)
      await flush()
      read.reject(new Error('read fail'))
    }
    await flush()
    expect(m.container.querySelector('.meta-notif-bell__state--error')).toBeNull()
    expect(badge(m)).toBeUndefined()
    expect(dots(m)).toHaveLength(0)
    expect(itemsIn(m)).toHaveLength(1)
    expect(m.container.querySelector('[data-test="notification-message"]')?.textContent).toContain('Webhook received')
    expect(m.apiClient.listRecordSubscriptionNotifications).toHaveBeenCalledTimes(2)
    expect(m.apiClient.markRecordSubscriptionNotificationsRead.mock.calls).toEqual([[['a']]])
    expect(m.apiClient.markAllRecordSubscriptionNotificationsRead).toHaveBeenCalledTimes(1)
  })

  it('single read failure leaves the bulk error visible until retry succeeds', async () => {
    const read = deferred<number>()
    const failed = deferred<number>()
    const again = deferred<number>()
    let calls = 0
    const m = await startSingleRead({
      markRecordSubscriptionNotificationsRead: vi.fn(() => read.promise),
      markAllRecordSubscriptionNotificationsRead: vi.fn(() => (calls++ ? again.promise : failed.promise)),
    })
    markAll(m)
    await flush()
    failed.reject(new Error('mark fail'))
    await flush()
    read.reject(new Error('read fail'))
    await flush()
    expect(m.container.querySelector('.meta-notif-bell__state--error')?.textContent).toContain('mark fail')
    expect(dots(m)).toHaveLength(1)
    expect(itemsIn(m)).toHaveLength(1)
    markAll(m)
    again.resolve(1)
    await flush()
    expect(m.container.querySelector('.meta-notif-bell__state--error')).toBeNull()
    expect(dots(m)).toHaveLength(0)
  })

  it.each(['same unread', 'unrelated read', 'empty'])('keeps a fast single read failure on reopen (%s) until confirmed', async (variant) => {
    const readAt = '2026-06-16T01:00:00Z'
    const mark = vi.fn().mockRejectedValueOnce(new Error('read failed'))
    let page = [notifNoRecord('a')]
    const m = await startSingleRead({ markRecordSubscriptionNotificationsRead: mark }, () => page)
    const error = () => m.container.querySelector('.meta-notif-bell__state--error')?.textContent
    expect(error()).toContain('read failed')
    expect(dots(m)).toHaveLength(1)

    if (variant === 'unrelated read') page = [notifNoRecord('b', readAt)]
    if (variant === 'empty') page = []
    await reopen(m)
    expect(error()).toContain('read failed')
    expect(itemsIn(m)).toHaveLength(page.length)

    page = [notifNoRecord('a', readAt)]
    await reopen(m)
    expect(error()).toBeUndefined()
    expect(dots(m)).toHaveLength(0)
    page = [notifNoRecord('c')]
    await reopen(m)
    expect(error()).toBeUndefined()
    expect(mark.mock.calls).toEqual([[['a']]])
  })

  it('clears a fast single read failure while an explicit retry is pending', async () => {
    const retry = deferred<number>()
    const mark = vi.fn().mockRejectedValueOnce(new Error('read failed')).mockReturnValueOnce(retry.promise)
    const m = await startSingleRead({ markRecordSubscriptionNotificationsRead: mark })
    expect(m.container.querySelector('.meta-notif-bell__state--error')?.textContent).toContain('read failed')
    ;(itemsIn(m)[0] as HTMLElement).click()
    await flush()
    toggle(m)
    await flush()
    expect(m.container.querySelector('.meta-notif-bell__state--error')).toBeNull()
    expect(mark.mock.calls).toEqual([[['a']], [['a']]])
    retry.resolve(1)
    await flush()
    expect(m.container.querySelector('.meta-notif-bell__state--error')).toBeNull()
    expect(dots(m)).toHaveLength(0)
  })

  it('retains a failed mark across a list error until its row is read', async () => {
    const read = notifNoRecord('a', '2026-06-16T01:00:00Z')
    const list = vi.fn().mockResolvedValueOnce([notifNoRecord('a')])
      .mockRejectedValueOnce(new Error('list failed'))
      .mockResolvedValueOnce([notifNoRecord('a')])
      .mockResolvedValueOnce([read])
      .mockResolvedValue([])
    const mark = vi.fn().mockRejectedValueOnce(new Error('mark failed'))
    const m = await startSingleRead({
      listRecordSubscriptionNotifications: list,
      markRecordSubscriptionNotificationsRead: mark,
    })
    const error = () => m.container.querySelector('.meta-notif-bell__state--error')?.textContent
    expect(error()).toContain('list failed')
    await reopen(m)
    expect(error()).toContain('mark failed')
    expect(dots(m)).toHaveLength(1)
    await reopen(m)
    expect(error()).toBeUndefined()
    await reopen(m)
    expect(error()).toBeUndefined()
    expect(mark.mock.calls).toEqual([[['a']]])
  })

  it.each(['before omission', 'after omission', 'never confirmed'])('retains a failed mark only for an unconfirmed target (%s)', async (order) => {
    const marking = deferred<number>()
    const next = deferred<MetaRecordSubscriptionNotification[]>()
    const first = notifNoRecord('a')
    const read = notifNoRecord('a', '2026-06-16T01:00:00Z')
    const list = vi.fn().mockResolvedValueOnce([first])
      .mockResolvedValueOnce(order === 'never confirmed' ? [] : [read])
      .mockReturnValueOnce(next.promise)
    const m = await startSingleRead({
      listRecordSubscriptionNotifications: list,
      markRecordSubscriptionNotificationsRead: vi.fn(() => marking.promise),
    })
    expect(itemsIn(m)).toHaveLength(order === 'never confirmed' ? 0 : 1)
    expect(dots(m)).toHaveLength(0)
    await reopen(m)
    if (order === 'before omission') {
      marking.reject(new Error('mark failed'))
      await flush()
    }
    next.resolve([notifNoRecord('b')])
    await flush()
    if (order !== 'before omission') {
      marking.reject(new Error('mark failed'))
      await flush()
    }
    expect(dots(m)).toHaveLength(1)
    const error = m.container.querySelector('.meta-notif-bell__state--error')?.textContent
    if (order === 'never confirmed') expect(error).toContain('mark failed')
    else expect(error).toBeUndefined()
  })

  it('single read failure remains when the reopened list only contains a different read row', async () => {
    const read = deferred<number>()
    let calls = 0
    const m = await startSingleRead(
      { markRecordSubscriptionNotificationsRead: vi.fn(() => read.promise) },
      () => calls++ ? [notifNoRecord('b', '2026-06-16T01:00:00Z')] : [notifNoRecord('a')],
    )
    read.reject(new Error('read fail'))
    await flush()
    expect(m.container.querySelector('.meta-notif-bell__state--error')?.textContent).toContain('read fail')
    expect(dots(m)).toHaveLength(0)
    expect(itemsIn(m)).toHaveLength(1)
    expect(m.apiClient.markRecordSubscriptionNotificationsRead.mock.calls).toEqual([[['a']]])
  })

  it('a late single read failure on a confirmed row does not erase another unread row error', async () => {
    const first = deferred<number>()
    const second = deferred<number>()
    let loads = 0
    const m = await startSingleRead(
      { markRecordSubscriptionNotificationsRead: vi.fn(([id]: string[]) => id === 'a' ? first.promise : second.promise) },
      () => [notifNoRecord('a', ++loads === 3 ? '2026-06-16T01:00:00Z' : null), notifNoRecord('b')],
    )
    ;(itemsIn(m)[1] as HTMLElement).click()
    await flush()
    toggle(m)
    await flush()
    second.reject(new Error('second failed'))
    await flush()
    first.reject(new Error('first failed'))
    await flush()
    expect(dots(m)).toHaveLength(1)
    expect(m.container.querySelector('.meta-notif-bell__state--error')?.textContent).toContain('second failed')
  })

  it.each(['before', 'after'])('shows an unconfirmed row error if it settles %s readback of the first failure', async (order) => {
    const a = deferred<number>()
    const b = deferred<number>()
    const aUnread = notifNoRecord('a')
    const aRead = notifNoRecord('a', '2026-06-16T01:00:00Z')
    const bUnread = notifNoRecord('b')
    let page = [aUnread, bUnread]
    const mark = vi.fn(([id]: string[]) => id === 'a' ? a.promise : b.promise)
    const m = await startSingleRead({
      markRecordSubscriptionNotificationsRead: mark,
      getRecordSubscriptionUnreadCount: vi.fn(async () => 2),
    }, () => page)
    const error = () => m.container.querySelector('.meta-notif-bell__state--error')?.textContent

    ;(itemsIn(m)[1] as HTMLElement).click()
    await flush()
    toggle(m)
    await flush()
    expect(mark.mock.calls).toEqual([[['a']], [['b']]])

    a.reject(new Error('first row failed'))
    await flush()
    expect(error()).toContain('first row failed')
    if (order === 'before') {
      b.reject(new Error('second row failed'))
      await flush()
      expect(error()).toBe('first row failed')
    }
    page = [aRead, bUnread]
    await reopen(m)
    expect(dots(m)).toHaveLength(1)
    if (order === 'after') {
      expect(error()).toBeUndefined()
      b.reject(new Error('second row failed'))
      await flush()
    }
    expect(error()).toBe('second row failed')
    await reopen(m)
    expect(error()).toBe('second row failed')
  })

  it.each(['single first', 'bulk first', 'already shifted'])('retires an evicted row error covered by bulk read (%s)', async (order) => {
    const single = deferred<number>()
    const bulk = deferred<number>()
    const readAt = '2026-06-16T01:00:00Z'
    const fillers = Array.from({ length: 49 }, (_, i) => notifNoRecord(`filler-${i}`, readAt))
    const initial = [...fillers, notifNoRecord('a')]
    const arrived = notifNoRecord('b')
    const shifted = [arrived, ...fillers]
    const readBack = [{ ...arrived, readAt }, ...fillers]
    const list = vi.fn().mockResolvedValueOnce(initial)
      .mockResolvedValueOnce(order === 'already shifted' ? [...shifted] : initial)
      .mockResolvedValueOnce(shifted).mockResolvedValueOnce(readBack)
    const markOne = vi.fn(() => single.promise)
    const markEvery = vi.fn(() => bulk.promise)
    const m = mounted = mount({
      listRecordSubscriptionNotifications: list,
      getRecordSubscriptionUnreadCount: vi.fn(async () => 1),
      markRecordSubscriptionNotificationsRead: markOne,
      markAllRecordSubscriptionNotificationsRead: markEvery,
    })
    const error = () => m.container.querySelector('.meta-notif-bell__state--error')?.textContent

    await flush()
    toggle(m)
    await flush()
    ;(itemsIn(m)[49] as HTMLElement).click()
    await flush()
    toggle(m)
    await flush()
    markAll(m)
    await flush()
    expect(markOne.mock.calls).toEqual([[['a']]])
    expect(markEvery).toHaveBeenCalledTimes(1)

    await reopen(m)
    expect(itemsIn(m)).toHaveLength(50)
    expect(dots(m)).toHaveLength(1)
    if (order === 'single first') {
      single.reject(new Error('older single read failed'))
      await flush()
      expect(error()).toBe('older single read failed')
    }
    bulk.resolve(2)
    await flush()
    expect(list.mock.calls).toEqual(Array.from({ length: 4 }, () => [{ limit: 50 }]))
    expect(dots(m)).toHaveLength(0)
    expect(badge(m)).toBeUndefined()
    expect(error()).toBeUndefined()

    if (order !== 'single first') {
      single.reject(new Error('older single read failed'))
      await flush()
    }
    expect(error()).toBeUndefined()
    expect(itemsIn(m)).toHaveLength(50)
  })

  it('keeps the error for a new row clicked after the bulk request started', async () => {
    const bulk = deferred<number>()
    const single = deferred<number>()
    const a = notifNoRecord('a')
    const b = notifNoRecord('b')
    let page = [a]
    const mark = vi.fn(() => single.promise)
    const m = mounted = mount({
      listRecordSubscriptionNotifications: vi.fn(async () => page),
      markRecordSubscriptionNotificationsRead: mark,
      markAllRecordSubscriptionNotificationsRead: vi.fn(() => bulk.promise),
    })
    await flush()
    toggle(m)
    await flush()
    markAll(m)
    page = [b, a]
    await reopen(m)
    ;(itemsIn(m)[0] as HTMLElement).click()
    await flush()
    toggle(m)
    await flush()
    expect(mark.mock.calls).toEqual([[['b']]])
    page = [b, notifNoRecord('a', '2026-06-16T01:00:00Z')]
    bulk.resolve(1)
    await flush()
    single.reject(new Error('new read failed'))
    await flush()
    expect(dots(m)).toHaveLength(1)
    expect(m.container.querySelector('.meta-notif-bell__state--error')?.textContent).toBe('new read failed')
  })

  it('keeps the unconfirmed row error for a different row through retry', async () => {
    const retry = deferred<number>()
    const mark = vi.fn().mockRejectedValueOnce(new Error('first row failed'))
      .mockRejectedValueOnce(new Error('second row failed')).mockReturnValueOnce(retry.promise)
    const page = [notifNoRecord('a'), notifNoRecord('b')]
    const m = await startSingleRead({
      markRecordSubscriptionNotificationsRead: mark,
      getRecordSubscriptionUnreadCount: vi.fn(async () => 2),
    }, () => page)
    const error = () => m.container.querySelector('.meta-notif-bell__state--error')?.textContent
    ;(itemsIn(m)[1] as HTMLElement).click()
    await flush()
    toggle(m)
    await flush()
    expect(error()).toBe('first row failed')
    ;(itemsIn(m)[0] as HTMLElement).click()
    await flush()
    toggle(m)
    await flush()
    expect(mark.mock.calls).toEqual([[['a']], [['b']], [['a']]])
    expect(error()).toBe('second row failed')
    retry.resolve(1)
    await flush()
    expect(dots(m)).toHaveLength(1)
    expect(error()).toBe('second row failed')
  })

  it.each(['before', 'during', 'after'])('restores an unconfirmed row error settling %s a failed bulk attempt on reopen', async (order) => {
    const read = deferred<number>()
    const bulk = deferred<number>()
    const mark = vi.fn(() => read.promise)
    const markEvery = vi.fn(() => bulk.promise)
    const m = await startSingleRead({
      markRecordSubscriptionNotificationsRead: mark,
      markAllRecordSubscriptionNotificationsRead: markEvery,
    })
    const error = () => m.container.querySelector('.meta-notif-bell__state--error')?.textContent
    if (order === 'before') {
      read.reject(new Error('row failed'))
      await flush()
      expect(error()).toBe('row failed')
    }
    markAll(m)
    await flush()
    if (order === 'during') {
      read.reject(new Error('row failed'))
      await flush()
    }
    bulk.reject(new Error('bulk failed'))
    await flush()
    if (order === 'after') {
      read.reject(new Error('row failed'))
      await flush()
    }
    expect(error()).toBe('bulk failed')
    await reopen(m)
    expect(error()).toBe('row failed')
    expect(mark.mock.calls).toEqual([[['a']]])
    expect(markEvery).toHaveBeenCalledTimes(1)
    expect(dots(m)).toHaveLength(1)
  })

  it('retires an unconfirmed row error already off the page on successful bulk read', async () => {
    const mark = vi.fn().mockRejectedValueOnce(new Error('row failed'))
    const markEvery = vi.fn(async () => 2)
    let page = [notifNoRecord('a')]
    const m = await startSingleRead({
      markRecordSubscriptionNotificationsRead: mark,
      markAllRecordSubscriptionNotificationsRead: markEvery,
    }, () => page)
    const error = () => m.container.querySelector('.meta-notif-bell__state--error')?.textContent
    page = [notifNoRecord('b')]
    await reopen(m)
    expect(error()).toBe('row failed')
    markAll(m)
    await flush()
    expect(markEvery).toHaveBeenCalledTimes(1)
    expect(error()).toBeUndefined()
    expect(dots(m)).toHaveLength(0)
  })

  it('an older unread count resolving after mark-all does not restore the badge', async () => {
    const counts: Array<(value: number) => void> = []
    const m = mount({
      getRecordSubscriptionUnreadCount: vi.fn(() => new Promise<number>((resolve) => { counts.push(resolve) })),
    })
    mounted = m
    await flush()
    counts[0]!(2)
    await flush()
    expect(badge(m)).toBe('2')
    toggle(m)
    await flush()
    m.container.querySelector<HTMLElement>('[data-test="notification-item"]')!.click()
    await flush()
    const staleCount = counts[1]!
    expect(m.apiClient.markRecordSubscriptionNotificationsRead).toHaveBeenCalledWith(['a'])
    // Item click closes the panel; reopen while that count refresh is still pending.
    toggle(m)
    await flush()
    markAll(m)
    await flush()
    expect(badge(m)).toBeUndefined()
    expect(dots(m)).toHaveLength(0)
    staleCount(5)
    await flush()
    expect(badge(m)).toBeUndefined()
    expect(itemsIn(m)).toHaveLength(2)
  })

  it('ignores a first load that returns unread after mark-all and shows a new unread item from the fresh list', async () => {
    const { tasks, fn } = queuedList()
    const readAt = '2026-06-16T02:00:00Z'
    const m = mount({
      getRecordSubscriptionUnreadCount: vi.fn().mockResolvedValueOnce(2).mockResolvedValue(4),
      listRecordSubscriptionNotifications: fn,
      markAllRecordSubscriptionNotificationsRead: vi.fn(async () => 1),
    })
    mounted = m
    await flush()
    toggle(m)
    await flush()
    markAll(m)
    await flush()
    expect(fn).toHaveBeenCalledTimes(2)
    expect(fn.mock.calls[1]).toEqual(fn.mock.calls[0])
    tasks[0]!.resolve([notif('a'), notif('b')])
    await flush()
    expect(itemsIn(m)).toHaveLength(0)
    expect(dots(m)).toHaveLength(0)
    tasks[1]!.resolve([notif('a', readAt), notif('b', readAt), notif('c')])
    await flush()
    const items = [...m.container.querySelectorAll<HTMLElement>('[data-test="notification-item"]')]
    expect(items.length).toBe(3)
    expect(badge(m)).toBe('4')
    expect(items[0]!.querySelector('[data-test="notification-unread-dot"]')).toBeNull()
    expect(items[1]!.querySelector('[data-test="notification-unread-dot"]')).toBeNull()
    expect(items[2]!.querySelector('[data-test="notification-unread-dot"]')).not.toBeNull()
    expect(fn).toHaveBeenCalledTimes(2)
  })

  it('a list opened earlier does not replace the list from a later open', async () => {
    const { tasks, fn } = queuedList()
    const readAt = '2026-06-16T03:00:00Z'
    const m = mount({ listRecordSubscriptionNotifications: fn })
    mounted = m
    await flush()
    toggle(m)
    await flush()
    await reopen(m)
    tasks[1]!.resolve([notif('n1', readAt), notif('n2', readAt)])
    await flush()
    expect(itemsIn(m)).toHaveLength(2)
    expect(dots(m)).toHaveLength(0)
    tasks[0]!.resolve([notif('old')])
    await flush()
    expect(itemsIn(m)).toHaveLength(2)
    expect(dots(m)).toHaveLength(0)
    expect(fn).toHaveBeenCalledTimes(2)
  })

  it('a newer list failure stays when an older open succeeds later', async () => {
    const { tasks, fn } = queuedList()
    const m = mount({ listRecordSubscriptionNotifications: fn })
    mounted = m
    await flush()
    toggle(m)
    await flush()
    await reopen(m)
    tasks[1]!.reject(new Error('load fail'))
    await flush()
    expect(m.container.querySelector('.meta-notif-bell__state--error')?.textContent).toContain('load fail')
    expect(itemsIn(m)).toHaveLength(0)
    tasks[0]!.resolve([notif('stale'), notif('stale2')])
    await flush()
    expect(m.container.querySelector('.meta-notif-bell__state--error')?.textContent).toContain('load fail')
    expect(itemsIn(m)).toHaveLength(0)
    expect(m.container.querySelector('[data-test="notification-empty"]')).toBeNull()
    expect(fn).toHaveBeenCalledTimes(2)
  })

  it('a superseded list still in flight does not start a new list after the latest one settled', async () => {
    const { tasks, fn } = queuedList()
    const m = mount({
      getRecordSubscriptionUnreadCount: vi.fn(async () => 1),
      listRecordSubscriptionNotifications: fn,
      markAllRecordSubscriptionNotificationsRead: vi.fn(async () => 1),
    })
    mounted = m
    await flush()
    toggle(m)
    await flush()
    await reopen(m)
    tasks[1]!.resolve([notif('latest')])
    await flush()
    expect(itemsIn(m)).toHaveLength(1)
    expect(dots(m)).toHaveLength(1)
    markAll(m)
    await flush()
    expect(fn).toHaveBeenCalledTimes(2)
    expect(itemsIn(m)).toHaveLength(1)
    expect(dots(m)).toHaveLength(0)
    expect(badge(m)).toBeUndefined()
    tasks[0]!.resolve([notif('old'), notif('older')])
    await flush()
    expect(fn).toHaveBeenCalledTimes(2)
    expect(itemsIn(m)).toHaveLength(1)
    expect(dots(m)).toHaveLength(0)
    expect(badge(m)).toBeUndefined()
  })

  it.each([true, false])('returns focus only when a late count removes the focused mark-all control (%s)', async (focusMarkAll) => {
    const { fn, tasks } = queuedList()
    const m = mount({
      listRecordSubscriptionNotifications: fn,
      getRecordSubscriptionUnreadCount: vi.fn().mockResolvedValueOnce(1).mockResolvedValue(0),
    })
    mounted = m
    await flush()
    toggle(m)
    await flush()
    const bell = m.container.querySelector<HTMLButtonElement>('[data-test="notification-bell-btn"]')!
    const markAll = m.container.querySelector<HTMLButtonElement>('[data-test="notification-mark-all"]')!
    const outside = document.createElement('button')
    m.container.appendChild(outside)
    const target = focusMarkAll ? markAll : outside
    target.focus()
    expect(document.activeElement).toBe(target)
    tasks[0]!.resolve([notif('a', '2026-06-16T01:00:00Z')])
    await flush()
    expect(m.container.querySelector('[data-test="notification-mark-all"]')).toBeNull()
    expect(document.activeElement).toBe(focusMarkAll ? bell : outside)
    if (focusMarkAll) {
      bell.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
      await nextTick()
      expect(bell.getAttribute('aria-expanded')).toBe('false')
    }
    expect(m.apiClient.markAllRecordSubscriptionNotificationsRead).not.toHaveBeenCalled()
  })

  it('does not mark a new notification read if the list arrives just before the mark-all response', async () => {
    const { tasks, fn } = queuedList()
    const ack = deferred<number>()
    const count = vi.fn().mockResolvedValueOnce(2).mockResolvedValue(4)
    const m = mount({
      listRecordSubscriptionNotifications: fn,
      getRecordSubscriptionUnreadCount: count,
      markAllRecordSubscriptionNotificationsRead: vi.fn(() => ack.promise),
    })
    mounted = m
    await flush()
    toggle(m)
    await flush()
    markAll(m)
    const rows = [notif('after'), notif('before', '2026-06-16T02:00:00Z')]
    tasks[0]!.resolve(rows)
    await flush()
    const opener = m.container.querySelector<HTMLButtonElement>('[data-test="notification-bell-btn"]')!
    const first = itemsIn(m)[0] as HTMLButtonElement
    first.focus()
    expect(document.activeElement).toBe(first)
    ack.resolve(1)
    await flush()
    expect(document.activeElement).toBe(opener)
    expect(fn).toHaveBeenCalledTimes(2)
    tasks[1]!.resolve(rows)
    await flush()
    expect(dots(m)).toHaveLength(1)
    expect(badge(m)).toBe('4')
    expect(m.apiClient.markAllRecordSubscriptionNotificationsRead).toHaveBeenCalledTimes(1)
  })

  it.each([['unmount', true, 1], ['still mounted', false, 2]])('bell disposal %s', async (_name, detach, counts) => {
    const mark = deferred<number>()
    const m = mount({
      listRecordSubscriptionNotifications: vi.fn(async () => [notif('a')]),
      getRecordSubscriptionUnreadCount: vi.fn(async () => 1),
      markRecordSubscriptionNotificationsRead: vi.fn(() => mark.promise),
    })
    mounted = m
    await flush()
    toggle(m)
    await flush()
    m.container.querySelector<HTMLElement>('[data-test="notification-item"]')!.click()
    await flush()
    if (detach) {
      m.app.unmount()
      m.container.remove()
      mounted = null
    }
    mark.resolve(1)
    await flush()
    expect(m.apiClient.listRecordSubscriptionNotifications).toHaveBeenCalledTimes(1)
    expect(m.apiClient.markRecordSubscriptionNotificationsRead).toHaveBeenCalledWith(['a'])
    expect(m.apiClient.getRecordSubscriptionUnreadCount).toHaveBeenCalledTimes(counts)
  })

  it.each([false, true])('does not refresh an outdated bell after marking a row (reopened %s)', async (reopenPending) => {
    const mark = deferred<number>()
    const pending = deferred<MetaRecordSubscriptionNotification[]>()
    const list = vi.fn().mockResolvedValueOnce([notifNoRecord('a')]).mockReturnValue(pending.promise)
    const count = vi.fn().mockResolvedValueOnce(1).mockResolvedValue(0)
    let current = true
    const m = mount({
      listRecordSubscriptionNotifications: list,
      getRecordSubscriptionUnreadCount: count,
      markRecordSubscriptionNotificationsRead: vi.fn(() => mark.promise),
    }, undefined, () => () => current)
    mounted = m
    await flush()
    toggle(m)
    await flush()
    m.container.querySelector<HTMLButtonElement>('[data-test="notification-item"]')!.click()
    await flush()
    expect(m.apiClient.markRecordSubscriptionNotificationsRead).toHaveBeenCalledWith(['a'])
    if (reopenPending) {
      toggle(m)
      await flush()
    }
    current = false
    mark.resolve(1)
    await flush()
    pending.resolve([])
    await flush()
    expect(itemsIn(m)).toHaveLength(0)
    expect(m.container.querySelector('[data-test="notification-panel"]')).toBeNull()
    expect(m.container.querySelector('[data-test="notification-bell-btn"]')?.getAttribute('aria-expanded')).toBe('false')
    expect(list).toHaveBeenCalledTimes(reopenPending ? 2 : 1)
    expect(count).toHaveBeenCalledTimes(1)
    expect(badge(m)).toBe('1')
  })

  it('ignores a pending list and badge count when the bell is no longer current', async () => {
    const list = deferred<MetaRecordSubscriptionNotification[]>()
    const count = deferred<number>()
    let current = true
    const m = mount({
      listRecordSubscriptionNotifications: vi.fn(() => list.promise),
      getRecordSubscriptionUnreadCount: vi.fn(() => count.promise),
    }, undefined, () => () => current)
    mounted = m
    await flush()
    toggle(m)
    await flush()
    expect(m.apiClient.listRecordSubscriptionNotifications).toHaveBeenCalledTimes(1)
    expect(m.apiClient.getRecordSubscriptionUnreadCount).toHaveBeenCalledTimes(1)
    current = false
    list.resolve([notifNoRecord('a')])
    await flush()
    expect(m.container.querySelector('[data-test="notification-panel"]')).toBeNull()
    count.resolve(1)
    await flush()
    expect(itemsIn(m)).toHaveLength(0)
    expect(badge(m)).toBeUndefined()
  })

  it('bell disposal prevents a post-mark list reload when another open was pending', async () => {
    const { tasks, fn } = queuedList()
    const mark = deferred<number>()
    const m = mount({
      listRecordSubscriptionNotifications: fn,
      getRecordSubscriptionUnreadCount: vi.fn(async () => 1),
      markRecordSubscriptionNotificationsRead: vi.fn(() => mark.promise),
    })
    mounted = m
    await flush()
    toggle(m)
    await flush()
    tasks[0]!.resolve([notifNoRecord('a')])
    await flush()
    m.container.querySelector<HTMLElement>('[data-test="notification-item"]')!.click()
    await flush()
    toggle(m)
    await flush()
    expect(fn).toHaveBeenCalledTimes(2)
    m.app.unmount()
    m.container.remove()
    mounted = null
    mark.resolve(1)
    await flush()
    tasks[1]!.resolve([])
    await flush()
    expect(fn).toHaveBeenCalledTimes(2)
    expect(m.apiClient.getRecordSubscriptionUnreadCount).toHaveBeenCalledTimes(1)
    expect(m.apiClient.markRecordSubscriptionNotificationsRead).toHaveBeenCalledWith(['a'])
  })

  it.each([false, true])('refreshes the count after a single mark overlaps a reopen (supersede again %s)', async (again) => {
    const { tasks, fn } = queuedList()
    const ack = deferred<number>()
    const count = vi.fn().mockResolvedValueOnce(1).mockResolvedValue(0)
    const m = mount({
      listRecordSubscriptionNotifications: fn,
      getRecordSubscriptionUnreadCount: count,
      markRecordSubscriptionNotificationsRead: vi.fn(() => ack.promise),
    })
    mounted = m
    await flush()
    toggle(m)
    await flush()
    tasks[0]!.resolve([notif('a')])
    await flush()
    m.container.querySelector<HTMLElement>('[data-test="notification-item"]')!.click()
    await flush()
    toggle(m)
    await flush()
    ack.resolve(1)
    await flush()
    expect(fn).toHaveBeenCalledTimes(3)
    tasks[1]!.reject(new Error('old open'))
    await flush()
    expect(m.container.querySelector('.meta-notif-bell__state--error')).toBeNull()
    expect(m.container.querySelector('[data-test="notification-item"]')).toBeNull()
    expect(count).toHaveBeenCalledTimes(1)
    if (again) {
      await reopen(m)
      tasks[2]!.resolve([notif('obsolete')])
      await flush()
      expect(itemsIn(m)).toHaveLength(0)
      expect(count).toHaveBeenCalledTimes(1)
    }
    count.mockResolvedValue(3)
    tasks[again ? 3 : 2]!.resolve([notif('b'), notif('a', '2026-06-16T02:00:00Z')])
    await flush()
    expect(dots(m)).toHaveLength(1)
    expect(badge(m)).toBe('3')
    expect(count).toHaveBeenCalledTimes(2)
    expect(m.container.querySelector('.meta-notif-bell__state--error')).toBeNull()
    expect(m.apiClient.markRecordSubscriptionNotificationsRead).toHaveBeenCalledTimes(1)
  })

  it('rechecks a late positive count after a remote read on reopen', async () => {
    const late = deferred<number>()
    const count = vi.fn().mockResolvedValueOnce(0).mockReturnValueOnce(late.promise).mockResolvedValue(0)
    const list = vi.fn().mockResolvedValueOnce([notif('a')]).mockResolvedValue([notif('a', '2026-06-16T01:00:00Z')])
    const m = mounted = mount({
      getRecordSubscriptionUnreadCount: count,
      listRecordSubscriptionNotifications: list,
    })

    await flush()
    toggle(m)
    await flush()
    expect(dots(m)).toHaveLength(1)
    expect(count).toHaveBeenCalledTimes(2)
    await reopen(m)
    expect(dots(m)).toHaveLength(0)
    late.resolve(1)
    await flush()
    expect(badge(m)).toBeUndefined()
    expect(count).toHaveBeenCalledTimes(3)
    await reopen(m)
    expect(count).toHaveBeenCalledTimes(3)
    expect(m.apiClient.markRecordSubscriptionNotificationsRead).not.toHaveBeenCalled()
    expect(m.apiClient.markAllRecordSubscriptionNotificationsRead).not.toHaveBeenCalled()
  })

  it.each(['success', 'failure', 'zero'])('late zero after reopen rechecks the count once on %s', async (outcome) => {
    const late = deferred<number>()
    const third = deferred<number>()
    const m = mount({
      listRecordSubscriptionNotifications: vi.fn()
        .mockResolvedValueOnce([notifNoRecord('a')])
        .mockResolvedValueOnce([notifNoRecord('b'), notifNoRecord('a', '2026-06-16T01:00:00Z')]),
      getRecordSubscriptionUnreadCount: vi.fn()
        .mockResolvedValueOnce(1)
        .mockReturnValueOnce(late.promise)
        .mockReturnValueOnce(third.promise),
    })
    mounted = m
    await flush()
    toggle(m)
    await flush()
    m.container.querySelector<HTMLElement>('[data-test="notification-item"]')!.click()
    await flush()
    toggle(m)
    await flush()
    late.resolve(0)
    await flush()
    expect(m.apiClient.getRecordSubscriptionUnreadCount).toHaveBeenCalledTimes(3)
    expect(badge(m)).toBe('1')
    expect(m.container.querySelector('[data-test="notification-mark-all"]')).not.toBeNull()
    if (outcome === 'failure') third.reject(new Error('count unavailable'))
    else third.resolve(outcome === 'success' ? 3 : 0)
    await flush()
    expect(m.apiClient.getRecordSubscriptionUnreadCount).toHaveBeenCalledTimes(3)
    expect(m.apiClient.listRecordSubscriptionNotifications).toHaveBeenCalledTimes(2)
    expect(m.apiClient.markRecordSubscriptionNotificationsRead).toHaveBeenCalledTimes(1)
    expect(badge(m)).toBe(outcome === 'success' ? '3' : outcome === 'failure' ? '1' : undefined)
    if (outcome !== 'zero') expect(dots(m)).toHaveLength(1)
  })

  it('late zero after reopen defers to an already pending newer count', async () => {
    const first = deferred<number>()
    const second = deferred<number>()
    const count = vi.fn().mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise)
    const m = mount({ getRecordSubscriptionUnreadCount: count })
    mounted = m
    await flush()
    toggle(m)
    await flush()
    first.resolve(0)
    await flush()
    expect(count).toHaveBeenCalledTimes(2)
    second.resolve(2)
    await flush()
    expect(badge(m)).toBe('2')
  })

  it('late zero after reopen clears the badge if the refreshed page has no unread rows', async () => {
    const late = deferred<number>()
    const count = vi.fn().mockResolvedValueOnce(1).mockReturnValueOnce(late.promise)
    const m = mount({
      listRecordSubscriptionNotifications: vi.fn().mockResolvedValueOnce([notifNoRecord('a')]).mockResolvedValueOnce([]),
      getRecordSubscriptionUnreadCount: count,
    })
    mounted = m
    await flush()
    toggle(m)
    await flush()
    m.container.querySelector<HTMLElement>('[data-test="notification-item"]')!.click()
    await flush()
    toggle(m)
    await flush()
    late.resolve(0)
    await flush()
    expect(badge(m)).toBeUndefined()
    expect(count).toHaveBeenCalledTimes(2)
  })

  it.each(['success', 'failure'])('keeps the newest successful badge when the second request ends in %s', async (outcome) => {
    const first = deferred<number>()
    const second = deferred<number>()
    const count = vi.fn().mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise)
    const m = mount({ getRecordSubscriptionUnreadCount: count })
    mounted = m
    await flush()
    toggle(m)
    await flush()
    expect(count).toHaveBeenCalledTimes(2)
    if (outcome === 'success') second.resolve(3)
    else second.reject(new Error('count unavailable'))
    await flush()
    first.resolve(1)
    await flush()
    expect(badge(m)).toBe(outcome === 'success' ? '3' : '1')
    expect(m.container.querySelector('[data-test="notification-mark-all"]')).not.toBeNull()
  })

  it('retains the known read and the new unread when the post-mark-all reload fails', async () => {
    const { tasks, fn } = queuedList()
    const ack = deferred<number>()
    const m = mount({
      listRecordSubscriptionNotifications: fn,
      getRecordSubscriptionUnreadCount: vi.fn().mockResolvedValueOnce(1).mockResolvedValue(3),
      markAllRecordSubscriptionNotificationsRead: vi.fn(() => ack.promise),
    })
    mounted = m
    await flush()
    toggle(m)
    tasks[0]!.resolve([notif('a')])
    await flush()
    markAll(m)
    await reopen(m)
    tasks[1]!.resolve([notif('b'), notif('a')])
    await flush()
    ack.resolve(1)
    await flush()
    tasks[2]!.reject(new Error('reload failed'))
    await flush()
    expect(m.container.querySelector('.meta-notif-bell__state--error')?.textContent).toContain('reload failed')
    expect([...itemsIn(m)].map((item) => !!item.querySelector('[data-test="notification-unread-dot"]'))).toEqual([true, false])
    expect(badge(m)).toBe('3')
    expect(m.apiClient.markAllRecordSubscriptionNotificationsRead).toHaveBeenCalledTimes(1)
  })

  it('discards pre-mark counts even when the post-mark refresh fails', async () => {
    const first = deferred<number>()
    const second = deferred<number>()
    const count = vi.fn().mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise)
      .mockRejectedValueOnce(new Error('count unavailable'))
    const m = mount({ getRecordSubscriptionUnreadCount: count })
    mounted = m
    await flush()
    toggle(m)
    await flush()
    m.container.querySelector<HTMLElement>('[data-test="notification-item"]')!.click()
    await flush()
    expect(count).toHaveBeenCalledTimes(3)
    first.resolve(2)
    second.resolve(1)
    await flush()
    expect(badge(m)).toBeUndefined()
    expect(m.apiClient.markRecordSubscriptionNotificationsRead).toHaveBeenCalledWith(['a'])
  })

  it('shows the unread badge from the ambient count, then lists notifications on open', async () => {
    const m = mount(); mounted = m
    await flush()
    expect(m.container.querySelector('[data-test="notification-bell-badge"]')?.textContent).toBe('2')
    // panel is closed until clicked
    expect(m.container.querySelector('[data-test="notification-panel"]')).toBeNull()
    m.container.querySelector<HTMLButtonElement>('[data-test="notification-bell-btn"]')!.click()
    await flush()
    expect(m.container.querySelector('[data-test="notification-panel"]')).not.toBeNull()
    expect(m.container.querySelectorAll('[data-test="notification-item"]').length).toBe(2)
    // the unread one (a) shows a dot; the read one (b) does not
    expect(m.container.querySelectorAll('[data-test="notification-unread-dot"]').length).toBe(1)
  })

  it('bell disclosure Escape inside an open bell closes, is consumed, and restores the trigger', async () => {
    const onNavigate = vi.fn()
    const m = mount({}, onNavigate); mounted = m
    await flush()
    const bell = m.container.querySelector<HTMLElement>('[data-test="notification-bell"]')!
    const btn = bell.querySelector<HTMLButtonElement>('[data-test="notification-bell-btn"]')!
    const parent = vi.fn()
    m.container.addEventListener('keydown', parent)
    const up = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })
    btn.dispatchEvent(up)
    expect(up.defaultPrevented).toBe(false)
    expect(parent).toHaveBeenCalledTimes(1)
    expect(btn.getAttribute('aria-expanded')).toBe('false')
    expect(m.container.querySelector('[data-test="notification-panel"]')).toBeNull()
    btn.click()
    await flush()
    const item = m.container.querySelector<HTMLElement>('[data-test="notification-item"]')!
    expect(btn.getAttribute('aria-expanded')).toBe('true')
    item.focus()
    expect(document.activeElement).toBe(item)
    item.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true, cancelable: true }))
    expect(m.container.querySelector('[data-test="notification-panel"]')).not.toBeNull()
    await flush()
    expect(btn.getAttribute('aria-expanded')).toBe('true')
    parent.mockClear()
    const esc = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })
    item.dispatchEvent(esc)
    await flush()
    expect(esc.defaultPrevented).toBe(true)
    expect(parent).not.toHaveBeenCalled()
    expect(m.container.querySelector('[data-test="notification-panel"]')).toBeNull()
    expect(document.activeElement).toBe(btn)
    expect(btn.getAttribute('aria-expanded')).toBe('false')
    expect(m.apiClient.markRecordSubscriptionNotificationsRead).not.toHaveBeenCalled()
    expect(m.apiClient.markAllRecordSubscriptionNotificationsRead).not.toHaveBeenCalled()
    expect(onNavigate).not.toHaveBeenCalled()
  })

  it('bell disclosure closes from the trigger while loading and stays closed after the response', async () => {
    let finish!: (items: MetaRecordSubscriptionNotification[]) => void
    const list = new Promise<MetaRecordSubscriptionNotification[]>((resolve) => { finish = resolve })
    const m = mount({ listRecordSubscriptionNotifications: () => list }); mounted = m
    await flush()
    const button = m.container.querySelector<HTMLButtonElement>('[data-test="notification-bell-btn"]')!
    button.focus()
    button.click()
    await flush()
    expect(button.getAttribute('aria-expanded')).toBe('true')
    button.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))
    await flush()
    expect(button.getAttribute('aria-expanded')).toBe('false')
    finish([notif('a')])
    await flush()
    expect(m.container.querySelector('[data-test="notification-panel"]')).toBeNull()
    expect(document.activeElement).toBe(button)
    expect(m.apiClient.markRecordSubscriptionNotificationsRead).not.toHaveBeenCalled()
  })

  it('clicking an item emits navigate {sheetId, recordId} and marks it read', async () => {
    const onNavigate = vi.fn()
    const m = mount({}, onNavigate); mounted = m
    await flush()
    m.container.querySelector<HTMLButtonElement>('[data-test="notification-bell-btn"]')!.click()
    await flush()
    m.container.querySelector<HTMLElement>('[data-test="notification-item"]')!.click() // first item = unread 'a'
    await flush()
    expect(onNavigate).toHaveBeenCalledWith({ sheetId: 's1', recordId: 'rec_a' })
    expect(m.apiClient.markRecordSubscriptionNotificationsRead).toHaveBeenCalledWith(['a'])
  })

  it.each([
    ['en', 'Unread', 'Notification'],
    ['zh-CN', '未读', '通知'],
  ])('adds accessible unread text only to the unread item in %s', async (locale, status, event) => {
    const { locale: active, setLocale } = useLocale()
    const previous = active.value
    try {
      setLocale(locale)
      const message = 'Bring the quarterly report'
      const unread = notifSent('a', message)
      const read = { ...unread, id: 'b', readAt: '2026-06-16T01:00:00Z' }
      const m = mount({
        listRecordSubscriptionNotifications: vi.fn(async () => [unread, read]),
        getRecordSubscriptionUnreadCount: vi.fn(async () => 1),
      })
      mounted = m
      await flush()
      m.container.querySelector<HTMLButtonElement>('[data-test="notification-bell-btn"]')!.click()
      await flush()
      const items = Array.from(m.container.querySelectorAll('[data-test="notification-item"]'))
      expect(items).toHaveLength(2)
      const marker = items[0].querySelector('[data-test="notification-unread-text"]')
      expect(marker?.textContent?.trim()).toBe(status)
      expect(marker?.closest('[aria-hidden="true"], [hidden]')).toBeNull()
      expect(items[0].querySelector('[data-test="notification-unread-dot"]')?.getAttribute('aria-hidden')).toBe('true')
      expect(items[1].querySelector('[data-test="notification-unread-text"]')).toBeNull()
      for (const item of items) {
        expect(item.matches('[aria-label], [aria-labelledby]')).toBe(false)
        expect(item.querySelector('.meta-notif-bell__event')?.textContent?.trim()).toBe(event)
        expect(item.querySelector('[data-test="notification-message"]')?.textContent).toBe(message)
        expect(item.querySelector('.meta-notif-bell__time')?.textContent?.trim()).toBeTruthy()
      }
      expect(m.apiClient.markRecordSubscriptionNotificationsRead).not.toHaveBeenCalled()
      expect(m.apiClient.markAllRecordSubscriptionNotificationsRead).not.toHaveBeenCalled()
    } finally {
      setLocale(previous)
    }
  })

  it('lets users focus both unread and read items without marking them read', async () => {
    const m = mount(); mounted = m
    await flush()
    m.container.querySelector<HTMLButtonElement>('[data-test="notification-bell-btn"]')!.click()
    await flush()
    const rows = m.container.querySelectorAll<HTMLButtonElement>('ul.meta-notif-bell__list > li > button[data-test="notification-item"]')
    expect(rows).toHaveLength(2)
    const [unread, read] = Array.from(rows)
    for (const row of rows) {
      expect(row.type).toBe('button')
      expect(row.tabIndex).toBe(0)
      expect(row.querySelector('.meta-notif-bell__event')?.textContent?.trim()).toBeTruthy()
      row.focus()
      expect(document.activeElement).toBe(row)
    }
    expect(unread.classList.contains('meta-notif-bell__item')).toBe(true)
    expect(unread.classList.contains('meta-notif-bell__item--unread')).toBe(true)
    expect(read.classList.contains('meta-notif-bell__item--unread')).toBe(false)
    expect(unread.querySelector('[data-test="notification-unread-dot"]')).not.toBeNull()
    expect(read.querySelector('[data-test="notification-unread-dot"]')).toBeNull()
    expect(m.apiClient.markRecordSubscriptionNotificationsRead).toHaveBeenCalledTimes(0)
    read.blur()
    expect(document.activeElement).toBe(document.body)
    read.click()
    await flush()
    expect(document.activeElement).toBe(document.body)
    expect(m.apiClient.markRecordSubscriptionNotificationsRead).toHaveBeenCalledTimes(0)
    expect(m.container.querySelector('[data-test="notification-panel"]')).toBeNull()
  })

  it('restores bell focus when a focused non-record notification has no destination', async () => {
    const m = mount({ listRecordSubscriptionNotifications: vi.fn(async () => [notifNoRecord('a')]) }); mounted = m
    await flush()
    const bell = m.container.querySelector<HTMLButtonElement>('[data-test="notification-bell-btn"]')!
    bell.click()
    await flush()
    const item = m.container.querySelector<HTMLButtonElement>('[data-test="notification-item"]')!
    item.focus()
    expect(document.activeElement).toBe(item)
    item.click()
    await flush()
    expect(m.container.querySelector('[data-test="notification-panel"]')).toBeNull()
    expect(document.activeElement).toBe(bell)
  })

  it('keeps focus on a button a synchronous onNavigate handler focuses', async () => {
    const other = document.createElement('button')
    const onNavigate = vi.fn(() => { other.focus() })
    const m = mount({}, onNavigate); mounted = m
    m.container.appendChild(other)
    await flush()
    m.container.querySelector<HTMLButtonElement>('[data-test="notification-bell-btn"]')!.click()
    await flush()
    const item = m.container.querySelector<HTMLButtonElement>('[data-test="notification-item"]')!
    item.focus()
    expect(document.activeElement).toBe(item)
    item.click()
    await flush()
    expect(document.activeElement).toBe(other)
  })

  it('F9b (#5664): clicking a non-record notification (record_id = "") marks it read but does not emit navigate', async () => {
    const onNavigate = vi.fn()
    const m = mount({
      listRecordSubscriptionNotifications: vi.fn(async () => [notifNoRecord('n1')]),
      getRecordSubscriptionUnreadCount: vi.fn(async () => 1),
    }, onNavigate)
    mounted = m
    await flush()
    m.container.querySelector<HTMLButtonElement>('[data-test="notification-bell-btn"]')!.click()
    await flush()
    m.container.querySelector<HTMLElement>('[data-test="notification-item"]')!.click()
    await flush()
    expect(onNavigate).not.toHaveBeenCalled()
    expect(m.apiClient.markRecordSubscriptionNotificationsRead).toHaveBeenCalledWith(['n1'])
    // the panel still closes on click, same as a normal item
    expect(m.container.querySelector('[data-test="notification-panel"]')).toBeNull()
  })

  it('mark-all-read calls the client and the panel closes the item back to read', async () => {
    const m = mount(); mounted = m
    await flush()
    m.container.querySelector<HTMLButtonElement>('[data-test="notification-bell-btn"]')!.click()
    await flush()
    m.container.querySelector<HTMLButtonElement>('[data-test="notification-mark-all"]')!.click()
    await flush()
    expect(m.apiClient.markAllRecordSubscriptionNotificationsRead).toHaveBeenCalled()
  })

  it('mark-all-read restores opener focus on activation, ignores a duplicate click, and does not divert focus later', async () => {
    let release!: (n: number) => void
    const markAll = vi.fn(() => new Promise<number>((resolve) => { release = resolve }))
    const m = mount({ markAllRecordSubscriptionNotificationsRead: markAll }); mounted = m
    await flush()
    const opener = m.container.querySelector<HTMLButtonElement>('[data-test="notification-bell-btn"]')!
    opener.click()
    await flush()
    const link = m.container.querySelector<HTMLButtonElement>('[data-test="notification-mark-all"]')!
    link.focus()
    link.click()
    expect(document.activeElement).toBe(opener)
    expect(markAll).toHaveBeenCalledTimes(1)
    const elsewhere = document.createElement('button')
    m.container.appendChild(elsewhere)
    elsewhere.focus()
    link.click()
    expect(markAll).toHaveBeenCalledTimes(1)
    expect(document.activeElement).toBe(elsewhere)
    await nextTick()
    expect(link.disabled).toBe(true)
    expect(document.activeElement).toBe(elsewhere)
    release(1)
    await flush()
    expect(markAll).toHaveBeenCalledTimes(1)
    expect(document.activeElement).toBe(elsewhere)
    elsewhere.remove()
  })

  it('a rejected mark-all keeps opener focus so retry is reachable and a second activation calls once more', async () => {
    const markAll = vi.fn().mockRejectedValueOnce(new Error('mark fail')).mockResolvedValueOnce(1)
    const m = mount({ markAllRecordSubscriptionNotificationsRead: markAll }); mounted = m
    await flush()
    const opener = m.container.querySelector<HTMLButtonElement>('[data-test="notification-bell-btn"]')!
    opener.click()
    await flush()
    const link = m.container.querySelector<HTMLButtonElement>('[data-test="notification-mark-all"]')!
    link.focus()
    link.click()
    expect(document.activeElement).toBe(opener)
    await flush()
    expect(markAll).toHaveBeenCalledTimes(1)
    expect(document.activeElement).toBe(opener)
    expect(m.container.querySelector('.meta-notif-bell__state--error')?.textContent).toContain('mark fail')
    expect(m.container.querySelectorAll('[data-test="notification-item"]').length).toBe(2)
    const retry = m.container.querySelector<HTMLButtonElement>('[data-test="notification-mark-all"]')!
    expect(retry.disabled).toBe(false)
    retry.focus()
    expect(document.activeElement).toBe(retry)
    retry.click()
    expect(document.activeElement).toBe(opener)
    await flush()
    expect(markAll).toHaveBeenCalledTimes(2)
    expect(m.container.querySelector('.meta-notif-bell__state--error')).toBeNull()
    expect(m.container.querySelector('[data-test="notification-mark-all"]')).toBeNull()
    expect(document.activeElement).toBe(opener)
  })

  it('a failed mark-all shows the error WITHOUT hiding the still-loaded list (no dead-state)', async () => {
    const m = mount({ markAllRecordSubscriptionNotificationsRead: vi.fn(async () => { throw new Error('mark fail') }) }); mounted = m
    await flush()
    m.container.querySelector<HTMLButtonElement>('[data-test="notification-bell-btn"]')!.click()
    await flush()
    m.container.querySelector<HTMLButtonElement>('[data-test="notification-mark-all"]')!.click()
    await flush()
    expect(m.container.querySelector('.meta-notif-bell__state--error')?.textContent).toContain('mark fail')
    // the list is NOT replaced by the error — both render
    expect(m.container.querySelectorAll('[data-test="notification-item"]').length).toBe(2)
  })

  it('B1-S1 D0-A: renders the custom message for a notification.sent row', async () => {
    const m = mount({
      listRecordSubscriptionNotifications: vi.fn(async () => [notifSent('n1', 'Ship the release')]),
      getRecordSubscriptionUnreadCount: vi.fn(async () => 1),
    })
    mounted = m
    await flush()
    m.container.querySelector<HTMLButtonElement>('[data-test="notification-bell-btn"]')!.click()
    await flush()
    const message = m.container.querySelector('[data-test="notification-message"]')
    expect(message).not.toBeNull()
    expect(message?.textContent).toContain('Ship the release')
  })

  // #5745 §5.4 regression pin: a record-less notification.sent row (approval.completed / schedule /
  // webhook trigger) renders in the panel; clicking it marks it read and closes the panel WITHOUT
  // emitting navigate (F9b) — the row must not be hidden by the panel while the badge counts it.
  it('renders a record-less notification.sent row and marks it read on click without navigating', async () => {
    const onNavigate = vi.fn()
    const recordless: MetaRecordSubscriptionNotification = { ...notifSent('n_recordless', 'approval done'), recordId: '' }
    const m = mount({
      listRecordSubscriptionNotifications: vi.fn(async () => [recordless]),
      getRecordSubscriptionUnreadCount: vi.fn(async () => 1),
    }, onNavigate)
    mounted = m
    await flush()
    m.container.querySelector<HTMLButtonElement>('[data-test="notification-bell-btn"]')!.click()
    await flush()
    const items = m.container.querySelectorAll('[data-test="notification-item"]')
    expect(items.length).toBe(1)
    expect(m.container.querySelector('[data-test="notification-empty"]')).toBeNull()
    expect(m.container.querySelector('[data-test="notification-message"]')?.textContent).toContain('approval done')
    ;(items[0] as HTMLElement).click()
    await flush()
    expect(m.apiClient.markRecordSubscriptionNotificationsRead).toHaveBeenCalledWith(['n_recordless'])
    expect(onNavigate).not.toHaveBeenCalled()
    expect(m.container.querySelector('[data-test="notification-panel"]')).toBeNull()
  })

  it('fits the bell list below its anchor on rotation and toolbar wrapping without reloading', async () => {
    const previous = Object.getOwnPropertyDescriptor(window, 'innerHeight')
    let height = 844
    Object.defineProperty(window, 'innerHeight', { configurable: true, get: () => height })
    try {
      const m = mount(); mounted = m
      await flush()
      const bell = m.container.querySelector<HTMLElement>('[data-test="notification-bell"]')!
      const btn = m.container.querySelector<HTMLButtonElement>('[data-test="notification-bell-btn"]')!
      let top = 60
      btn.getBoundingClientRect = () => new DOMRect(120, top, 72, 24)
      bell.getBoundingClientRect = () => new DOMRect(120, top, 72, 28)
      toggle(m)
      await flush()
      const panel = m.container.querySelector<HTMLElement>('[data-test="notification-panel"]')!
      expect(panel.style.maxHeight).toBe('420px')
      height = 390
      window.dispatchEvent(new Event('resize'))
      await flush()
      expect(panel.style.maxHeight).toBe('288px')
      // A neighboring control wraps the toolbar without a viewport resize.
      top = 100
      m.container.prepend(document.createElement('button'))
      await flush()
      expect(panel.style.maxHeight).toBe('248px')
      height = 844
      window.dispatchEvent(new Event('resize'))
      await flush()
      expect(panel.style.maxHeight).toBe('420px')
      expect(m.apiClient.listRecordSubscriptionNotifications).toHaveBeenCalledTimes(1)
    } finally {
      if (previous) Object.defineProperty(window, 'innerHeight', previous)
      else Reflect.deleteProperty(window, 'innerHeight')
    }
  })

  it('bell panel gutter: exact shift on 320, 390, and wide screens', async () => {
    const prev = Object.getOwnPropertyDescriptor(window, 'innerWidth')
    const setWidth = (value: number) => Object.defineProperty(window, 'innerWidth', { configurable: true, get: () => value })
    const box = (left: number, right: number) => ({ left, right, width: right - left, top: 0, bottom: 0, height: 0, x: left, y: 0, toJSON: () => ({}) })
    const cases = [
      { vw: 320, left: 280, right: 320, alignLeft: false, transform: 'translateX(-8px)' },
      { vw: 390, left: 260, right: 300, alignLeft: false, transform: 'translateX(28px)' },
      { vw: 390, left: 100, right: 140, alignLeft: true, transform: 'translateX(-38px)' },
      { vw: 1280, left: 900, right: 980, alignLeft: false, transform: '' },
    ]
    try {
      const m = mount(); mounted = m
      await flush()
      const btn = m.container.querySelector<HTMLButtonElement>('[data-test="notification-bell-btn"]')!
      let current = box(cases[0].left, cases[0].right)
      btn.getBoundingClientRect = () => current
      setWidth(cases[0].vw)
      btn.click()
      await flush()
      const panel = () => m.container.querySelector<HTMLElement>('[data-test="notification-panel"]')!
      for (const [index, item] of cases.entries()) {
        if (index > 0) {
          current = box(item.left, item.right)
          setWidth(item.vw)
          window.dispatchEvent(new Event('resize'))
          await flush()
        }
        expect(panel().classList.contains('meta-notif-bell__panel--align-left')).toBe(item.alignLeft)
        expect(panel().style.transform).toBe(item.transform)
      }
      expect(m.apiClient.listRecordSubscriptionNotifications).toHaveBeenCalledTimes(1)
    } finally {
      if (prev) Object.defineProperty(window, 'innerWidth', prev)
      else Reflect.deleteProperty(window, 'innerWidth')
    }
  })

  it('repositions the open panel when a toolbar neighbor appears or disappears without a resize', async () => {
    const m = mount(); mounted = m
    await flush()
    const btn = m.container.querySelector<HTMLButtonElement>('[data-test="notification-bell-btn"]')!
    const neighbor = document.createElement('button')
    const measure = vi.spyOn(btn, 'getBoundingClientRect').mockImplementation(() =>
      new DOMRect(neighbor.isConnected ? window.innerWidth - 100 : 16, 0, 80, 30))
    toggle(m)
    await flush()
    const panel = m.container.querySelector<HTMLElement>('[data-test="notification-panel"]')!
    expect(panel.classList.contains('meta-notif-bell__panel--align-left')).toBe(true)
    m.container.prepend(neighbor)
    await flush()
    expect(panel.classList.contains('meta-notif-bell__panel--align-left')).toBe(false)
    neighbor.remove()
    await flush()
    expect(panel.classList.contains('meta-notif-bell__panel--align-left')).toBe(true)
    toggle(m)
    await flush()
    measure.mockClear()
    m.container.prepend(neighbor)
    await flush()
    expect(measure).not.toHaveBeenCalled()
    expect(m.apiClient.listRecordSubscriptionNotifications).toHaveBeenCalledTimes(1)
  })

  it('bell panel gutter: no-layout keeps the default right anchor', async () => {
    const prev = Object.getOwnPropertyDescriptor(window, 'innerWidth')
    Object.defineProperty(window, 'innerWidth', { configurable: true, get: () => 320 })
    try {
      const m = mount(); mounted = m
      await flush()
      const btn = m.container.querySelector<HTMLButtonElement>('[data-test="notification-bell-btn"]')!
      btn.getBoundingClientRect = () => ({ left: 0, right: 0, width: 0, top: 0, bottom: 0, height: 0, x: 0, y: 0, toJSON: () => ({}) })
      btn.click()
      await flush()
      const panel = m.container.querySelector<HTMLElement>('[data-test="notification-panel"]')!
      expect(panel.classList.contains('meta-notif-bell__panel--align-left')).toBe(false)
      expect(panel.style.transform).toBe('')
    } finally {
      if (prev) Object.defineProperty(window, 'innerWidth', prev)
      else Reflect.deleteProperty(window, 'innerWidth')
    }
  })

  it('bell panel gutter: resize listener is removed on close', async () => {
    const add = vi.spyOn(window, 'addEventListener')
    const remove = vi.spyOn(window, 'removeEventListener')
    try {
      const m = mount(); mounted = m
      await flush()
      const btn = m.container.querySelector<HTMLButtonElement>('[data-test="notification-bell-btn"]')!
      btn.getBoundingClientRect = () => ({ left: 900, right: 980, width: 80, top: 0, bottom: 0, height: 0, x: 900, y: 0, toJSON: () => ({}) })
      const before = add.mock.calls.length
      btn.click()
      await flush()
      const handler = add.mock.calls.slice(before).find((call) => call[0] === 'resize')?.[1]
      expect(handler).toEqual(expect.any(Function))
      btn.click()
      await flush()
      expect(remove).toHaveBeenCalledWith('resize', handler)
    } finally {
      add.mockRestore()
      remove.mockRestore()
    }
  })

  it('bell panel gutter measures the narrower trigger after marking all read', async () => {
    const previous = Object.getOwnPropertyDescriptor(window, 'innerWidth')
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 320 })
    try {
      const m = mount(); mounted = m
      await flush()
      const btn = m.container.querySelector<HTMLButtonElement>('[data-test="notification-bell-btn"]')!
      btn.getBoundingClientRect = () => {
        const width = btn.querySelector('[data-test="notification-bell-badge"]') ? 76 : 52
        return { left: 124, right: 124 + width, width, top: 0, bottom: 0, height: 0, x: 124, y: 0, toJSON: () => ({}) }
      }
      btn.click()
      await flush()
      const panel = m.container.querySelector<HTMLElement>('[data-test="notification-panel"]')!
      expect(panel.style.transform).toBe('translateX(112px)')
      m.container.querySelector<HTMLButtonElement>('[data-test="notification-mark-all"]')!.click()
      await flush()
      expect(btn.querySelector('[data-test="notification-bell-badge"]')).toBeNull()
      expect(panel.classList.contains('meta-notif-bell__panel--align-left')).toBe(true)
      expect(panel.style.transform).toBe('translateX(-116px)')
      expect(m.apiClient.listRecordSubscriptionNotifications).toHaveBeenCalledTimes(1)
    } finally {
      if (previous) Object.defineProperty(window, 'innerWidth', previous)
      else Reflect.deleteProperty(window, 'innerWidth')
    }
  })

  it('bell panel gutter stops measuring on item click and removes the listener on unmount', async () => {
    const add = vi.spyOn(window, 'addEventListener')
    const remove = vi.spyOn(window, 'removeEventListener')
    try {
      const m = mount(); mounted = m
      const btn = m.container.querySelector<HTMLButtonElement>('[data-test="notification-bell-btn"]')!
      const measure = vi.spyOn(btn, 'getBoundingClientRect')
      const listeners = () => add.mock.calls.filter(([name]) => name === 'resize')
      btn.click()
      await flush()
      expect(listeners()).toHaveLength(1)
      m.container.querySelector<HTMLElement>('[data-test="notification-item"]')!.click()
      await flush()
      expect(remove).toHaveBeenCalledWith('resize', listeners()[0][1])
      measure.mockClear()
      window.dispatchEvent(new Event('resize'))
      expect(measure).not.toHaveBeenCalled()
      btn.click()
      await flush()
      expect(listeners()).toHaveLength(2)
      remove.mockClear()
      m.app.unmount()
      m.container.remove()
      mounted = null
      expect(remove).toHaveBeenCalledWith('resize', listeners()[1][1])
    } finally {
      add.mockRestore()
      remove.mockRestore()
    }
  })

  it('viewport clip: panel aligns left when the bell sits near the left edge', async () => {
    const m = mount(); mounted = m
    await flush()
    const btn = m.container.querySelector<HTMLButtonElement>('[data-test="notification-bell-btn"]')!
    btn.getBoundingClientRect = () => ({ left: 40, right: 120, width: 80, top: 0, bottom: 0, height: 0, x: 40, y: 0, toJSON: () => ({}) })
    btn.click()
    await flush()
    expect(m.container.querySelector('[data-test="notification-panel"]')?.classList.contains('meta-notif-bell__panel--align-left')).toBe(true)
  })

  it('viewport clip: panel stays right-anchored when there is room to the left', async () => {
    const m = mount(); mounted = m
    await flush()
    const btn = m.container.querySelector<HTMLButtonElement>('[data-test="notification-bell-btn"]')!
    btn.getBoundingClientRect = () => ({ left: 900, right: 980, width: 80, top: 0, bottom: 0, height: 0, x: 900, y: 0, toJSON: () => ({}) })
    btn.click()
    await flush()
    expect(m.container.querySelector('[data-test="notification-panel"]')?.classList.contains('meta-notif-bell__panel--align-left')).toBe(false)
  })

  it('does not crash when the client fails — renders the error state instead (P2-1)', async () => {
    const m = mount({ listRecordSubscriptionNotifications: vi.fn(async () => { throw new Error('netfail') }) }); mounted = m
    await flush()
    m.container.querySelector<HTMLButtonElement>('[data-test="notification-bell-btn"]')!.click()
    await flush()
    // panel still renders; error surfaced; no throw escaped the click
    expect(m.container.querySelector('[data-test="notification-panel"]')).not.toBeNull()
    expect(m.container.querySelector('.meta-notif-bell__state--error')?.textContent).toContain('netfail')
  })
})
