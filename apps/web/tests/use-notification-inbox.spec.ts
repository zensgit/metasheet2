/**
 * Notification Center S1b — useNotificationInbox composable.
 * Locks: list/mark logic + the review-fixed invariant that UI-facing actions NEVER throw (a rejected
 * bell click would leak as an unhandled rejection / Vue console error). loadInbox + markRead resolve
 * and set `error` on failure rather than rejecting; refreshUnreadCount is non-fatal.
 */
import { describe, it, expect, vi } from 'vitest'

vi.mock('../src/composables/useLocale', () => ({ useLocale: () => ({ isZh: { value: false } }) }))

import { useNotificationInbox } from '../src/multitable/composables/useNotificationInbox'
import type { MetaRecordSubscriptionNotification } from '../src/multitable/types'

function notif(id: string, readAt: string | null = null): MetaRecordSubscriptionNotification {
  return { id, sheetId: 's1', recordId: `rec_${id}`, userId: 'u1', eventType: 'record.updated', actorId: null, revisionId: null, commentId: null, message: null, createdAt: '2026-06-16T00:00:00Z', readAt }
}
function fakeClient(over: Record<string, unknown> = {}) {
  return {
    listRecordSubscriptionNotifications: vi.fn(async () => [notif('a'), notif('b', '2026-06-16T01:00:00Z')]),
    getRecordSubscriptionUnreadCount: vi.fn(async () => 1),
    markRecordSubscriptionNotificationsRead: vi.fn(async () => 1),
    markAllRecordSubscriptionNotificationsRead: vi.fn(async () => 1),
    ...over,
  } as never
}

describe('useNotificationInbox (S1b)', () => {
  it.each(['list', 'count', 'one', 'all', 'list-error', 'one-error', 'all-error'])(
    'discards late %s results but clears busy state when the bell becomes outdated',
    async (operation) => {
      let current = true
      const result = async () => {
        if (operation.endsWith('-error')) throw new Error('late')
        return 1
      }
      const inbox = useNotificationInbox(fakeClient({
        listRecordSubscriptionNotifications: async () => { await result(); return [notif('a')] },
        getRecordSubscriptionUnreadCount: result,
        markRecordSubscriptionNotificationsRead: result,
        markAllRecordSubscriptionNotificationsRead: result,
      }), () => current)
      if (!operation.startsWith('list')) inbox.notifications.value = [notif('a')]
      inbox.unreadCount.value = 3
      const pending = operation.startsWith('list') ? inbox.loadInbox()
        : operation === 'count' ? inbox.refreshUnreadCount()
        : operation.startsWith('one') ? inbox.markRead(['a']) : inbox.markAllRead()
      current = false
      await pending
      expect(inbox.error.value).toBeNull()
      expect(inbox.notifications.value).toEqual(operation.startsWith('list') ? [] : [notif('a')])
      expect(inbox.unreadCount.value).toBe(3)
      expect(inbox.loading.value).toBe(false)
      expect(inbox.isBusy('a')).toBe(false)
      expect(inbox.markingAllRead.value).toBe(false)
    },
  )

  it('loadInbox populates notifications on success', async () => {
    const inbox = useNotificationInbox(fakeClient())
    const items = await inbox.loadInbox()
    expect(items.length).toBe(2)
    expect(inbox.notifications.value.length).toBe(2)
    expect(inbox.error.value).toBeNull()
  })

  it('loadInbox sets error and RESOLVES on failure (no unhandled rejection)', async () => {
    const inbox = useNotificationInbox(fakeClient({ listRecordSubscriptionNotifications: vi.fn(async () => { throw new Error('boom') }) }))
    await expect(inbox.loadInbox()).resolves.toBeDefined()
    expect(inbox.error.value).toBe('boom')
    expect(inbox.loading.value).toBe(false)
  })

  it.each([
    { change: 'same item read', next: [notif('a', '2026-06-16T02:00:00Z')], total: 0 },
    { change: 'more unread on page', next: [notif('a'), notif('b')], total: 7 },
    { change: 'unchanged', next: [notif('a')], total: 1 },
    { change: 'unrelated read row', next: [notif('b', '2026-06-16T02:00:00Z')], total: 1 },
  ])('remote unread count after reopening with $change', async ({ next, total }) => {
    const list = vi.fn().mockResolvedValueOnce([notif('a')]).mockResolvedValueOnce(next)
    const unread = vi.fn().mockResolvedValueOnce(1).mockResolvedValueOnce(total)
    const markRead = vi.fn()
    const markAll = vi.fn()
    const inbox = useNotificationInbox(fakeClient({
      listRecordSubscriptionNotifications: list,
      getRecordSubscriptionUnreadCount: unread,
      markRecordSubscriptionNotificationsRead: markRead,
      markAllRecordSubscriptionNotificationsRead: markAll,
    }))
    expect(await inbox.refreshUnreadCount()).toBe(1)
    await inbox.loadInbox({ limit: 50 })
    expect(unread).toHaveBeenCalledTimes(1)
    await inbox.loadInbox({ limit: 50 })
    expect(inbox.notifications.value).toEqual(next)
    await vi.waitFor(() => expect(inbox.unreadCount.value).toBe(total))
    expect(inbox.hasUnread.value).toBe(total > 0)
    expect(list.mock.calls).toEqual([[{ limit: 50 }], [{ limit: 50 }]])
    expect(unread).toHaveBeenCalledTimes(total === 1 ? 1 : 2)
    expect(markRead).not.toHaveBeenCalled()
    expect(markAll).not.toHaveBeenCalled()
  })

  it.each([
    { late: 1, next: 3, expected: 3, calls: 3 },
    { late: 1, next: null, expected: 2, calls: 3 },
    { late: 2, next: null, expected: 2, calls: 2 },
    { late: 5, next: null, expected: 5, calls: 2 },
  ])('late unread count $late after reopening with two unread rows and follow-up $next', async ({ late, next, expected, calls }) => {
    let resolveCount!: (value: number) => void
    const held = new Promise<number>((resolve) => { resolveCount = resolve })
    const unread = vi.fn().mockResolvedValueOnce(2).mockReturnValueOnce(held)
    if (next === null) unread.mockRejectedValueOnce(new Error('count failed'))
    else unread.mockResolvedValueOnce(next)
    const reopened = [notif('c'), notif('b'), notif('a', '2026-06-16T01:00:00Z')]
    const list = vi.fn().mockResolvedValueOnce([notif('a'), notif('b')]).mockResolvedValueOnce(reopened)
    const mark = vi.fn().mockResolvedValueOnce(1)
    const inbox = useNotificationInbox(fakeClient({
      listRecordSubscriptionNotifications: list,
      getRecordSubscriptionUnreadCount: unread,
      markRecordSubscriptionNotificationsRead: mark,
    }))
    expect(await inbox.refreshUnreadCount()).toBe(2)
    await inbox.loadInbox()
    const pending = inbox.markRead(['a'])
    await vi.waitFor(() => expect(unread).toHaveBeenCalledTimes(2))
    await inbox.loadInbox()
    expect(unread).toHaveBeenCalledTimes(2)
    resolveCount(late)
    await pending
    expect(unread).toHaveBeenCalledTimes(calls)
    await vi.waitFor(() => expect(inbox.unreadCount.value).toBe(expected))
    expect(inbox.notifications.value).toEqual(reopened)
    expect(inbox.error.value).toBeNull()
    expect(mark.mock.calls).toEqual([[['a']]])
  })

  it.each([
    { change: 'new unread', offset: 0, limit: 50, total: 2 },
    { change: 'unchanged', offset: 0, limit: 50, total: 1 },
    { change: 'new read', offset: 0, limit: 50, total: 1 },
    { change: 'other offset', offset: 50, limit: 50, total: 1 },
    { change: 'short page', offset: 0, limit: 50, total: 1 },
    { change: 'other limit', offset: 0, limit: 49, total: 1 },
  ])('reconciles a full unread window on reopen ($change)', async ({ change, offset, limit, total }) => {
    const readAt = '2026-06-16T01:00:00Z'
    const readRows = Array.from({ length: 49 }, (_, index) => notif(`read-${index}`, readAt))
    const firstPage = [...readRows, notif('older-unread')]
    const arrived = change === 'new read' ? notif('new-read', readAt) : notif('new-unread')
    const reopenedPage = change === 'unchanged' ? firstPage : [arrived, ...readRows].slice(0, change === 'short page' ? 49 : limit)
    const list = vi.fn().mockResolvedValueOnce(firstPage)
      .mockRejectedValueOnce(new Error('not accepted')).mockResolvedValueOnce(reopenedPage)
    const getCount = vi.fn().mockResolvedValueOnce(1).mockResolvedValueOnce(total)
    const markOne = vi.fn()
    const markAll = vi.fn()
    const inbox = useNotificationInbox(fakeClient({
      listRecordSubscriptionNotifications: list,
      getRecordSubscriptionUnreadCount: getCount,
      markRecordSubscriptionNotificationsRead: markOne,
      markAllRecordSubscriptionNotificationsRead: markAll,
    }))

    expect(await inbox.refreshUnreadCount()).toBe(1)
    await inbox.loadInbox({ limit: 50 })
    await inbox.loadInbox({ limit: 50, offset: 100 })
    expect(inbox.error.value).toBe('not accepted')
    expect(inbox.notifications.value).toEqual(firstPage)
    expect(getCount).toHaveBeenCalledTimes(1)
    await inbox.loadInbox({ limit, offset })
    expect(inbox.notifications.value).toEqual(reopenedPage)
    expect(inbox.error.value).toBeNull()
    expect(getCount).toHaveBeenCalledTimes(total === 2 ? 2 : 1)
    await vi.waitFor(() => expect(inbox.unreadCount.value).toBe(total))
    expect(markOne).not.toHaveBeenCalled()
    expect(markAll).not.toHaveBeenCalled()
  })

  it.each([
    { title: 'already read', params: { limit: 50 }, cached: 1, unread: 0, read: 1, next: 0 },
    { title: 'some unread', params: { limit: 50, offset: 0 }, cached: 3, unread: 1, read: 3, next: 2 },
    { title: 'empty', params: { limit: 1 }, cached: 3, unread: 0, read: 0, next: 1 },
    { title: 'maximum limit', params: { limit: 100 }, cached: 4, unread: 0, read: 99, next: 6 },
    { title: 'full page', params: { limit: 50 }, cached: 9, unread: 1, read: 49 },
    { title: 'matching total', params: { limit: 50 }, cached: 1, unread: 1, read: 1 },
    { title: 'offset', params: { limit: 50, offset: 50 }, cached: 3, unread: 0, read: 1 },
    { title: 'missing limit', params: { offset: 0 }, cached: 1, unread: 0, read: 1 },
    { title: 'above cap', params: { limit: 101 }, cached: 1, unread: 0, read: 1 },
    { title: 'fractional limit', params: { limit: 1.5 }, cached: 1, unread: 0, read: 1 },
  ])('short explicit first page ($title)', async ({ params, cached, unread, read, next }) => {
    const items = [
      ...Array.from({ length: unread }, (_, i) => notif(`u${i}`)),
      ...Array.from({ length: read }, (_, i) => notif(`r${i}`, '2026-06-16T01:00:00Z')),
    ]
    const get = vi.fn().mockResolvedValueOnce(cached).mockResolvedValueOnce(next)
    const list = vi.fn().mockRejectedValueOnce(new Error('list unavailable')).mockResolvedValue(items)
    const inbox = useNotificationInbox(fakeClient({
      listRecordSubscriptionNotifications: list,
      getRecordSubscriptionUnreadCount: get,
    }))
    expect(await inbox.refreshUnreadCount()).toBe(cached)
    await inbox.loadInbox(params)
    expect(inbox.error.value).toBe('list unavailable')
    expect(get).toHaveBeenCalledTimes(1)
    expect(await inbox.loadInbox(params)).toEqual(items)
    expect(inbox.error.value).toBeNull()
    expect(get).toHaveBeenCalledTimes(next == null ? 1 : 2)
    await vi.waitFor(() => expect(inbox.unreadCount.value).toBe(next ?? cached))
  })

  it.each([
    { label: 'already read', rows: 1, params: { limit: 50 }, late: 1, fresh: 0 },
    { label: 'empty', rows: 0, params: { limit: 50, offset: 0 }, late: 2, fresh: 3 },
    { label: 'newer request', rows: 1, params: { limit: 50 }, late: 1, fresh: 0 },
    { label: 'matching zero', rows: 1, params: { limit: 50 }, late: 0 },
    { label: 'full', rows: 50, params: { limit: 50 }, late: 1 },
    { label: 'offset', rows: 1, params: { limit: 50, offset: 50 }, late: 1 },
    { label: 'implicit', rows: 1, params: {}, late: 1 },
  ])('late initial total after the first page ($label)', async ({ label, rows, params, late, fresh }) => {
    let release!: (value: number) => void
    let refresh!: (value: number) => void
    const first = new Promise<number>((resolve) => { release = resolve })
    const second = new Promise<number>((resolve) => { refresh = resolve })
    const get = vi.fn().mockReturnValueOnce(first).mockReturnValueOnce(second)
    const items = Array.from({ length: rows }, (_, i) => notif(String(i), '2026-06-16T01:00:00Z'))
    const inbox = useNotificationInbox(fakeClient({
      listRecordSubscriptionNotifications: vi.fn(async () => items),
      getRecordSubscriptionUnreadCount: get,
    }))
    const pending = inbox.refreshUnreadCount()
    await inbox.loadInbox(params)
    expect(get).toHaveBeenCalledTimes(1)
    const newer = label === 'newer request' ? inbox.refreshUnreadCount() : undefined
    release(late)
    await pending
    expect(inbox.unreadCount.value).toBe(fresh == null ? late : 0)
    if (fresh != null) {
      expect(get).toHaveBeenCalledTimes(2)
      refresh(fresh)
      await newer
      await vi.waitFor(() => expect(inbox.unreadCount.value).toBe(fresh))
    }
    await inbox.loadInbox(params)
    expect(get).toHaveBeenCalledTimes(fresh == null ? 1 : 2)
    expect(inbox.error.value).toBeNull()
  })

  it.each([
    { offset: 0, rows: 50 },
    { offset: 50, rows: 0 },
  ])('does not use an earlier short page as a bound at offset $offset with $rows rows', async ({ offset, rows }) => {
    let release!: (value: number) => void
    const held = new Promise<number>((resolve) => { release = resolve })
    const get = vi.fn().mockReturnValue(held)
    const read = '2026-06-16T01:00:00Z'
    const list = vi.fn().mockResolvedValueOnce([notif('a', read)])
      .mockResolvedValueOnce(Array.from({ length: rows }, (_, i) => notif(String(i), read)))
    const inbox = useNotificationInbox(fakeClient({
      listRecordSubscriptionNotifications: list,
      getRecordSubscriptionUnreadCount: get,
    }))

    const pending = inbox.refreshUnreadCount()
    await inbox.loadInbox({ limit: 50 })
    await inbox.loadInbox({ limit: 50, offset })
    release(2)
    expect(await pending).toBe(2)
    expect(get).toHaveBeenCalledTimes(1)
  })

  it('late unread count follows a fresh server total for the same list', async () => {
    const unread = vi.fn().mockResolvedValueOnce(2).mockResolvedValueOnce(1)
    const inbox = useNotificationInbox(fakeClient({
      listRecordSubscriptionNotifications: vi.fn(async () => [notif('a'), notif('b')]),
      getRecordSubscriptionUnreadCount: unread,
    }))
    await inbox.refreshUnreadCount()
    await inbox.loadInbox()
    expect(await inbox.refreshUnreadCount()).toBe(1)
    expect(unread).toHaveBeenCalledTimes(2)
  })

  it.each([{ failures: 1, total: 0 }, { failures: 2, total: 3 }])('retry unread count on reopen after $failures failed remote-read totals', async ({ failures, total }) => {
    const read = [notif('a', '2026-06-16T01:00:00Z')]
    const list = vi.fn().mockResolvedValueOnce([notif('a')]).mockResolvedValue(read)
    const count = vi.fn().mockResolvedValueOnce(1)
    for (let i = 0; i < failures; i++) count.mockRejectedValueOnce(new Error('count unavailable'))
    let resolve!: (n: number) => void
    const held = new Promise<number>((finish) => { resolve = finish })
    count.mockReturnValueOnce(held)
    const markRead = vi.fn()
    const markAll = vi.fn()
    const inbox = useNotificationInbox(fakeClient({
      listRecordSubscriptionNotifications: list,
      getRecordSubscriptionUnreadCount: count,
      markRecordSubscriptionNotificationsRead: markRead,
      markAllRecordSubscriptionNotificationsRead: markAll,
    }))
    expect(await inbox.refreshUnreadCount()).toBe(1)
    await inbox.loadInbox()
    expect(count).toHaveBeenCalledTimes(1)
    for (let i = 0; i < failures; i++) {
      await inbox.loadInbox()
      expect(inbox.notifications.value).toEqual(read)
      expect(inbox.unreadCount.value).toBe(1)
      expect(inbox.error.value).toBeNull()
      expect(count).toHaveBeenCalledTimes(i + 2)
    }
    list.mockRejectedValueOnce(new Error('list unavailable'))
    await inbox.loadInbox()
    expect(inbox.error.value).toBe('list unavailable')
    expect(count).toHaveBeenCalledTimes(failures + 1)
    await Promise.all([inbox.loadInbox(), inbox.loadInbox()])
    await inbox.loadInbox()
    expect(count).toHaveBeenCalledTimes(failures + 2)
    resolve(total)
    await vi.waitFor(() => expect(inbox.unreadCount.value).toBe(total))
    expect(inbox.hasUnread.value).toBe(total > 0)
    expect(inbox.error.value).toBeNull()
    await inbox.loadInbox()
    expect(count).toHaveBeenCalledTimes(failures + 2)
    expect(markRead).not.toHaveBeenCalled()
    expect(markAll).not.toHaveBeenCalled()
  })

  it.each(['success', 'mark-all'])('retry unread count ignores stale failures after %s', async (outcome) => {
    let reject!: (error: Error) => void
    const old = new Promise<number>((_, fail) => { reject = fail })
    const count = vi.fn().mockResolvedValueOnce(1).mockReturnValueOnce(old).mockResolvedValueOnce(3)
    const list = vi.fn().mockResolvedValueOnce([notif('a')]).mockResolvedValue([notif('a', '2026-06-16T01:00:00Z')])
    const inbox = useNotificationInbox(fakeClient({
      listRecordSubscriptionNotifications: list,
      getRecordSubscriptionUnreadCount: count,
    }))
    await inbox.refreshUnreadCount()
    await inbox.loadInbox()
    await inbox.loadInbox()
    expect(count).toHaveBeenCalledTimes(2)
    if (outcome === 'success') await inbox.refreshUnreadCount()
    if (outcome === 'mark-all') await inbox.markAllRead()
    reject(new Error('late failure'))
    await Promise.resolve()
    await inbox.loadInbox()
    expect(inbox.unreadCount.value).toBe(outcome === 'mark-all' ? 0 : 3)
    expect(count).toHaveBeenCalledTimes(outcome === 'mark-all' ? 2 : 3)
  })

  it.each([1, 2])('reconciles a failed initial count after %i failures with a full page of read rows', async (failures) => {
    const read = Array.from({ length: 50 }, (_, i) => notif(String(i), '2026-06-16T01:00:00Z'))
    let resolve!: (count: number) => void
    const held = new Promise<number>((finish) => { resolve = finish })
    const get = vi.fn().mockReturnValue(held)
    for (let i = 0; i < failures; i++) get.mockRejectedValueOnce(new Error('count unavailable'))
    const list = vi.fn().mockRejectedValueOnce(new Error('list unavailable')).mockResolvedValue(read)
    const inbox = useNotificationInbox(fakeClient({
      getRecordSubscriptionUnreadCount: get,
      listRecordSubscriptionNotifications: list,
    }))

    expect(await inbox.refreshUnreadCount()).toBe(0)
    expect(inbox.error.value).toBeNull()
    await inbox.loadInbox({ limit: 50 })
    expect(inbox.error.value).toBe('list unavailable')
    expect(get).toHaveBeenCalledTimes(1)
    for (let i = 1; i <= failures; i++) {
      await inbox.loadInbox({ limit: 50 })
      expect(inbox.notifications.value).toEqual(read)
      expect(inbox.error.value).toBeNull()
      expect(inbox.unreadCount.value).toBe(0)
      expect(get).toHaveBeenCalledTimes(i + 1)
    }
    await inbox.loadInbox({ limit: 50 })
    expect(get).toHaveBeenCalledTimes(failures + 1)
    resolve(3)
    await vi.waitFor(() => expect(inbox.unreadCount.value).toBe(3))
    expect(inbox.hasUnread.value).toBe(true)
    await inbox.loadInbox({ limit: 50 })
    expect(get).toHaveBeenCalledTimes(failures + 1)
  })

  it('clears a failed initial count retry when mark-all succeeds', async () => {
    const get = vi.fn().mockRejectedValueOnce(new Error('count unavailable')).mockResolvedValue(7)
    const inbox = useNotificationInbox(fakeClient({
      getRecordSubscriptionUnreadCount: get,
      listRecordSubscriptionNotifications: vi.fn(async () => [notif('a', '2026-06-16T01:00:00Z')]),
    }))
    await inbox.refreshUnreadCount()
    await inbox.markAllRead()
    await inbox.loadInbox({ limit: 50 })
    expect(get).toHaveBeenCalledTimes(1)
    expect(inbox.unreadCount.value).toBe(0)
    expect(inbox.error.value).toBeNull()
  })

  it('markRead sets readAt locally + refreshes the badge on success', async () => {
    const client = fakeClient({ getRecordSubscriptionUnreadCount: vi.fn(async () => 0) })
    const inbox = useNotificationInbox(client)
    await inbox.loadInbox()
    await inbox.markRead(['a'])
    expect(inbox.notifications.value.find((n) => n.id === 'a')?.readAt).toBeTruthy()
    expect(inbox.unreadCount.value).toBe(0)
    expect((client as unknown as { markRecordSubscriptionNotificationsRead: ReturnType<typeof vi.fn> }).markRecordSubscriptionNotificationsRead).toHaveBeenCalledWith(['a'])
  })

  it('markRead sets error and RESOLVES on failure (no unhandled rejection)', async () => {
    const inbox = useNotificationInbox(fakeClient({ markRecordSubscriptionNotificationsRead: vi.fn(async () => { throw new Error('netfail') }) }))
    await inbox.loadInbox()
    await expect(inbox.markRead(['a'])).resolves.toBeUndefined()
    expect(inbox.error.value).toBe('netfail')
  })

  it('markAllRead marks every local row read and zeroes the badge', async () => {
    const inbox = useNotificationInbox(fakeClient())
    await inbox.loadInbox()
    await inbox.markAllRead()
    expect(inbox.notifications.value.every((n) => n.readAt)).toBe(true)
    expect(inbox.unreadCount.value).toBe(0)
  })

  it('markAllRead failure sets error but keeps the list; a later success clears error (no dead-state)', async () => {
    const markAll = vi.fn().mockRejectedValueOnce(new Error('boom')).mockResolvedValueOnce(1)
    const inbox = useNotificationInbox(fakeClient({ markAllRecordSubscriptionNotificationsRead: markAll }))
    await inbox.loadInbox()
    expect(inbox.notifications.value.length).toBe(2)
    await inbox.markAllRead() // fails
    expect(inbox.error.value).toBe('boom')
    expect(inbox.notifications.value.length).toBe(2) // list NOT cleared
    await inbox.markAllRead() // succeeds → error must clear (recovers the panel)
    expect(inbox.error.value).toBeNull()
    expect(inbox.notifications.value.every((n) => n.readAt)).toBe(true)
  })

  it('refreshUnreadCount keeps the prior count on failure (non-fatal badge)', async () => {
    const get = vi.fn().mockResolvedValueOnce(5).mockRejectedValueOnce(new Error('x'))
    const inbox = useNotificationInbox(fakeClient({ getRecordSubscriptionUnreadCount: get }))
    await inbox.refreshUnreadCount()
    expect(inbox.unreadCount.value).toBe(5)
    await inbox.refreshUnreadCount() // fails → keeps 5, never rejects
    expect(inbox.unreadCount.value).toBe(5)
  })
})
