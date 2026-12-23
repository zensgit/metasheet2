import { computed, ref } from 'vue'
import { useLocale } from '../../composables/useLocale'
import type { MultitableCommentInboxItem, MultitableCommentInboxPage } from '../types'
import { MultitableApiClient, multitableClient } from '../api/client'
import { commentLabel } from '../utils/meta-comment-labels'

type InboxParams = { limit?: number; offset?: number }

export function useMultitableCommentInbox(client?: MultitableApiClient) {
  const api = client ?? multitableClient
  const { isZh } = useLocale()
  const fallback = (key: Parameters<typeof commentLabel>[0]) => commentLabel(key, isZh.value)
  const inbox = ref<MultitableCommentInboxItem[]>([])
  const total = ref(0)
  const unreadCount = ref(0)
  const loading = ref(false)
  const error = ref<string | null>(null)
  const busyIds = ref<string[]>([])
  // Activity can refresh the page before the initial read finishes. The badge can also refresh alone.
  let pageVersion = 0
  let unreadVersion = 0

  const hasUnread = computed(() => unreadCount.value > 0)

  function loadInbox(params?: InboxParams) {
    return readPage(++pageVersion, params)
  }

  async function readPage(version: number, params?: InboxParams): Promise<MultitableCommentInboxPage> {
    loading.value = true
    error.value = null
    try {
      const page = await api.listCommentInbox(params)
      if (version === pageVersion) {
        inbox.value = page.items
        total.value = page.total
      }
      return page
    } catch (e: any) {
      if (version === pageVersion) error.value = e.message ?? fallback('comment.errorLoadInbox')
      throw e
    } finally {
      if (version === pageVersion) loading.value = false
    }
  }

  async function refreshUnreadCount(): Promise<number> {
    const version = ++unreadVersion
    try {
      const count = await api.getCommentUnreadCount()
      if (version === unreadVersion) unreadCount.value = count
      return count
    } catch (e: any) {
      if (version === unreadVersion) error.value = e.message ?? fallback('comment.errorLoadUnreadCount')
      throw e
    }
  }

  async function refreshInbox(params?: InboxParams): Promise<void> {
    const pageId = ++pageVersion
    const countId = ++unreadVersion
    const current = () => pageId === pageVersion && countId === unreadVersion
    const page = await readPage(pageId, params)
    if (!current()) return
    const count = await api.getCommentUnreadCount()
    if (!current()) return
    unreadCount.value = count === 0 ? page.items.filter((item) => item.unread).length : count
  }

  async function markCommentRead(commentId: string): Promise<void> {
    if (busyIds.value.includes(commentId)) return
    busyIds.value = [...busyIds.value, commentId]
    error.value = null
    try {
      const wasUnread = inbox.value.find((item) => item.id === commentId)?.unread === true
      await api.markCommentRead(commentId)
      const nextItems: MultitableCommentInboxItem[] = inbox.value.map((item) =>
        item.id === commentId ? { ...item, unread: false } : item,
      )
      inbox.value = nextItems
      if (wasUnread) unreadCount.value = Math.max(0, unreadCount.value - 1)
    } catch (e: any) {
      error.value = e.message ?? fallback('comment.errorMarkRead')
      throw e
    } finally {
      busyIds.value = busyIds.value.filter((id) => id !== commentId)
    }
  }

  function clearInbox() {
    pageVersion++
    unreadVersion++
    loading.value = false
    inbox.value = []
    total.value = 0
    unreadCount.value = 0
    error.value = null
    busyIds.value = []
  }

  return {
    inbox,
    items: inbox,
    total,
    unreadCount,
    loading,
    error,
    busyIds,
    markingIds: busyIds,
    hasUnread,
    loadInbox,
    refreshInbox,
    refreshUnreadCount,
    markCommentRead,
    markRead: markCommentRead,
    clearInbox,
  }
}
