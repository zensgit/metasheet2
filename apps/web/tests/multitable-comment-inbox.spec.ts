import { describe, it, expect, vi, beforeEach } from 'vitest'
import { useLocale } from '../src/composables/useLocale'
import type { MultitableCommentInboxPage } from '../src/multitable/types'
import { useMultitableCommentInbox } from '../src/multitable/composables/useMultitableCommentInbox'
import { MultitableApiClient } from '../src/multitable/api/client'

function createMockClient() {
  return new MultitableApiClient({
    fetchFn: vi.fn().mockResolvedValue(new Response(JSON.stringify({ ok: true, data: {} }), { status: 200 })),
  })
}

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason: Error) => void
  const promise = new Promise<T>((ok, fail) => { resolve = ok; reject = fail })
  return { promise, resolve, reject }
}

const activityPage: MultitableCommentInboxPage = {
  items: [{
    id: 'c1', containerId: 's1', targetId: 'r1', authorId: 'u2', authorName: 'Sam',
    content: 'new', mentions: [], resolved: false, createdAt: '2026-01-01', unread: true, mentioned: false,
  }],
  total: 1, limit: 10, offset: 0,
}

describe('useMultitableCommentInbox', () => {
  let client: MultitableApiClient

  beforeEach(() => {
    useLocale().setLocale('en')
    client = createMockClient()
  })

  it('loads inbox items and unread count', async () => {
    const fetch = vi.fn()
      .mockResolvedValueOnce(new Response(JSON.stringify({
        ok: true,
        data: {
          items: [{
            id: 'c1',
            containerId: 'sheet_ops',
            targetId: 'rec_1',
            targetFieldId: 'fld_notes',
            authorId: 'user_2',
            content: 'hello',
            resolved: false,
            mentions: ['user_1'],
            createdAt: '2026-04-04T00:00:00.000Z',
            unread: true,
            mentioned: true,
          }],
          total: 1,
          limit: 50,
          offset: 0,
        },
      }), { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({
        ok: true,
        data: { count: 1 },
      }), { status: 200 }))
    ;(client as any).fetch = fetch

    const state = useMultitableCommentInbox(client)
    await state.loadInbox()
    await state.refreshUnreadCount()

    expect(state.items.value).toHaveLength(1)
    expect(state.items.value[0].containerId).toBe('sheet_ops')
    expect(state.items.value[0].targetId).toBe('rec_1')
    expect(state.items.value[0].targetFieldId).toBe('fld_notes')
    expect(state.unreadCount.value).toBe(1)
  })

  it('keeps the author read after an activity event when the initial request finishes last', async () => {
    const initial = deferred<MultitableCommentInboxPage>()
    const pages = vi.spyOn(client, 'listCommentInbox')
      .mockReturnValueOnce(initial.promise)
      .mockResolvedValueOnce(activityPage)
    const counts = vi.spyOn(client, 'getCommentUnreadCount').mockResolvedValue(0)
    const state = useMultitableCommentInbox(client)
    const opening = state.refreshInbox()
    await state.refreshInbox({ limit: 10, offset: 0 })
    initial.resolve({ ...activityPage, total: 0, items: [] })
    await opening

    expect(pages).toHaveBeenLastCalledWith({ limit: 10, offset: 0 })
    expect(state.items.value).toEqual(activityPage.items)
    expect(state.total.value).toBe(1)
    expect(counts).toHaveBeenCalledTimes(1)
    expect(state.unreadCount.value).toBe(1)
  })

  it('ignores a stale error while the next page is still loading', async () => {
    const initial = deferred<MultitableCommentInboxPage>()
    const latest = deferred<MultitableCommentInboxPage>()
    vi.spyOn(client, 'listCommentInbox').mockReturnValueOnce(initial.promise).mockReturnValueOnce(latest.promise)
    const state = useMultitableCommentInbox(client)
    const first = state.loadInbox()
    const next = state.loadInbox()
    initial.reject(new Error('stale'))
    await expect(first).rejects.toThrow('stale')
    expect(state.error.value).toBeNull()
    expect(state.loading.value).toBe(true)
    latest.resolve(activityPage)
    await next
    expect(state.loading.value).toBe(false)
  })

  it('does not overwrite a newer unread count after the older page was already shown', async () => {
    const started = deferred<void>()
    const stale = deferred<number>()
    vi.spyOn(client, 'listCommentInbox').mockResolvedValue(activityPage)
    vi.spyOn(client, 'getCommentUnreadCount')
      .mockImplementationOnce(() => { started.resolve(); return stale.promise })
      .mockResolvedValueOnce(3)
    const state = useMultitableCommentInbox(client)
    const first = state.refreshInbox()
    await started.promise
    await state.refreshInbox()
    stale.resolve(9)
    await first
    expect(state.unreadCount.value).toBe(3)
  })

  it('keeps the inbox cleared when page and badge requests are pending', async () => {
    const page = deferred<MultitableCommentInboxPage>()
    const count = deferred<number>()
    vi.spyOn(client, 'listCommentInbox').mockReturnValueOnce(page.promise)
    const counts = vi.spyOn(client, 'getCommentUnreadCount').mockReturnValueOnce(count.promise).mockResolvedValue(8)
    const state = useMultitableCommentInbox(client)
    const first = state.refreshInbox()
    const badge = state.refreshUnreadCount()
    state.clearInbox()
    expect(state.loading.value).toBe(false)
    page.resolve(activityPage)
    count.resolve(7)
    await Promise.all([first, badge])
    expect(state.inbox.value).toEqual([])
    expect(state.total.value).toBe(0)
    expect(state.unreadCount.value).toBe(0)
    expect(counts).toHaveBeenCalledTimes(1)
  })

  it('marks an inbox item as read and updates unread count locally', async () => {
    const fetch = vi.fn().mockResolvedValue(new Response(null, { status: 204 }))
    ;(client as any).fetch = fetch

    const state = useMultitableCommentInbox(client)
    state.items.value = [{
      id: 'c1',
      containerId: 'sheet_ops',
      targetId: 'rec_1',
      fieldId: null,
      parentId: undefined,
      mentions: ['user_1'],
      authorId: 'user_2',
      authorName: 'Jamie',
      content: 'hello',
      resolved: false,
      createdAt: '2026-04-04T00:00:00.000Z',
      updatedAt: undefined,
      unread: true,
      mentioned: true,
    }]
    state.unreadCount.value = 1

    await state.markRead('c1')

    expect(fetch).toHaveBeenCalledWith('/api/comments/c1/read', { method: 'POST' })
    expect(state.items.value[0].unread).toBe(false)
    expect(state.unreadCount.value).toBe(0)
  })

  it('decrements the global unread count instead of recalculating from the current page', async () => {
    const fetch = vi.fn().mockResolvedValue(new Response(null, { status: 204 }))
    ;(client as any).fetch = fetch

    const state = useMultitableCommentInbox(client)
    state.items.value = [{
      id: 'c1',
      containerId: 'sheet_ops',
      targetId: 'rec_1',
      fieldId: null,
      parentId: undefined,
      mentions: ['user_1'],
      authorId: 'user_2',
      authorName: 'Jamie',
      content: 'hello',
      resolved: false,
      createdAt: '2026-04-04T00:00:00.000Z',
      updatedAt: undefined,
      unread: true,
      mentioned: false,
    }]
    state.unreadCount.value = 3

    await state.markRead('c1')

    expect(state.items.value[0].unread).toBe(false)
    expect(state.unreadCount.value).toBe(2)
  })

  it('localizes mark-read fallback when backend message is absent', async () => {
    useLocale().setLocale('zh-CN')
    const state = useMultitableCommentInbox({
      markCommentRead: vi.fn().mockRejectedValue({}),
    } as any)
    state.items.value = [{
      id: 'c1',
      containerId: 'sheet_ops',
      targetId: 'rec_1',
      fieldId: null,
      parentId: undefined,
      mentions: [],
      authorId: 'user_2',
      content: 'hello',
      resolved: false,
      createdAt: '2026-04-04T00:00:00.000Z',
      unread: true,
      mentioned: false,
    }]

    await expect(state.markRead('c1')).rejects.toThrow()

    expect(state.error.value).toBe('标记评论已读失败')
  })
})
