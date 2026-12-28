// Notification Center S1 — watcher-notification inbox state for the workbench bell.
// Mirrors useMultitableCommentInbox: a list + an unread badge count + self-scoped mark-read actions
// over the existing meta_record_subscription_notifications rows (read-state only; no delivery/prefs).
import { computed, getCurrentScope, ref } from 'vue'
import { useLocale } from '../../composables/useLocale'
import type { MetaRecordSubscriptionNotification, MetaRecordSubscriptionNotificationType } from '../types'
import { MultitableApiClient, multitableClient } from '../api/client'
import { recordLabel } from '../utils/meta-record-labels'

export function useNotificationInbox(client?: MultitableApiClient, isCurrentSession?: () => boolean) {
  const scope = getCurrentScope()
  // A pending reply can arrive before the workbench remounts the bell.
  const current = () => scope?.active !== false && (!isCurrentSession || isCurrentSession())
  const api = client ?? multitableClient
  const { isZh } = useLocale()
  const notifications = ref<MetaRecordSubscriptionNotification[]>([])
  const unreadCount = ref(0)
  const loading = ref(false)
  const listError = ref<string | null>(null)
  const bulkError = ref<string | null>(null)
  const rowErrors = ref(new Map<string, string>())
  const confirmedWhileBusy = new Set<string>()
  const error = computed(() => listError.value ?? bulkError.value ?? rowErrors.value.values().next().value ?? null)
  const busyIds = ref<string[]>([])
  const markingAllRead = ref(false)

  let listGeneration = 0
  let countGeneration = 0
  let countFloor = 0
  let countBeforeShortPage = 0
  let refreshCountAfterList = false
  let retryUnreadReconcile = false
  let acceptedWindow: string | undefined
  let listParams: { limit?: number; offset?: number } | undefined

  const hasUnread = computed(() => unreadCount.value > 0)

  function confirmRead(ids: Iterable<string>) {
    for (const id of ids) {
      rowErrors.value.delete(id)
      if (busyIds.value.includes(id)) confirmedWhileBusy.add(id)
    }
  }

  function eventLabel(eventType: MetaRecordSubscriptionNotificationType): string {
    if (eventType === 'comment.created') return recordLabel('notification.eventCommentCreated', isZh.value)
    if (eventType === 'notification.sent') return recordLabel('notification.eventNotificationSent', isZh.value)
    return recordLabel('notification.eventRecordUpdated', isZh.value)
  }

  // UI-facing actions NEVER throw — they surface failure via `error` and resolve. The bell is ambient
  // toolbar chrome; a rejected click would leak as an unhandled rejection / Vue console error.
  // Only the latest list read may write the list, loading flag, or load error.
  async function loadInbox(params?: { limit?: number; offset?: number }): Promise<MetaRecordSubscriptionNotification[]> {
    if (!current()) return notifications.value
    const req = ++listGeneration
    const windowKey = `${params?.offset ?? 0}:${params?.limit ?? ''}`
    listParams = params
    loading.value = true
    listError.value = null
    // A row click closes the panel before its failure can be seen. Keep it until confirmed or retried.
    bulkError.value = null
    try {
      const items = await api.listRecordSubscriptionNotifications(params)
      if (req !== listGeneration || !current()) return notifications.value
      // A short first page can also contradict a count that is still in flight.
      const limit = params?.limit ?? 0
      const shortFirstPage = (params?.offset ?? 0) === 0
        && Number.isInteger(limit) && limit >= 1 && limit <= 100 && items.length < limit
      countBeforeShortPage = shortFirstPage ? countGeneration : 0
      // A failed initial count can hide unread rows beyond the first page.
      if (retryUnreadReconcile) {
        refreshCountAfterList = true
      } else if (unreadCount.value > 0) {
        // A page can reveal a remote change, but only the count endpoint knows the total.
        const previousUnread = new Set(notifications.value.filter((n) => !n.readAt).map((n) => n.id))
        const readElsewhere = items.some((n) => n.readAt && previousUnread.has(n.id))
        const unread = items.filter((n) => !n.readAt)
        // A new unread item can push an older one off a full page without changing the visible count.
        const newInWindow = acceptedWindow === windowKey && items.length === params?.limit
          && unread.some((n) => !previousUnread.has(n.id))
        if (readElsewhere || unread.length > unreadCount.value || newInWindow
          || (acceptedWindow === undefined && shortFirstPage && unreadCount.value > unread.length)) refreshCountAfterList = true
      }
      acceptedWindow = windowKey
      // A later page may omit a row whose read was already confirmed while the write was pending.
      confirmRead(items.filter((item) => item.readAt).map((item) => item.id))
      notifications.value = items
      return items
    } catch (e: any) {
      if (req !== listGeneration || !current()) return notifications.value
      listError.value = e?.message ?? recordLabel('notification.loadError', isZh.value)
      return notifications.value
    } finally {
      if (req === listGeneration) {
        loading.value = false
        // A later reopen can supersede the first list requested after a mark.
        if (refreshCountAfterList || (!hasUnread.value && notifications.value.some((item) => !item.readAt))) {
          refreshCountAfterList = false
          void refreshUnreadCount()
        }
      }
    }
  }

  // Badge refresh is intentionally non-fatal: a transient failure keeps the prior count rather than
  // flashing an error on the toolbar (the bell is ambient chrome, not a primary action).
  async function refreshUnreadCount(): Promise<number> {
    if (!current()) return unreadCount.value
    const req = ++countGeneration
    retryUnreadReconcile = false
    const seen = notifications.value
    try {
      const count = await api.getRecordSubscriptionUnreadCount()
      // Only a successful count or a completed write supersedes an earlier count.
      if (req > countFloor && current()) {
        if (notifications.value !== seen) {
          const visible = notifications.value.filter((n) => !n.readAt).length
          if (count < visible || (req <= countBeforeShortPage && count > visible)) {
            if (req === countGeneration) void refreshUnreadCount()
            return unreadCount.value
          }
        }
        countFloor = req
        unreadCount.value = count
      }
    } catch {
      // Keep the badge. The next successful list may no longer show the remote read transition.
      if (req === countGeneration && req > countFloor && current()) retryUnreadReconcile = true
    }
    return unreadCount.value
  }

  async function markRead(ids: string[]): Promise<void> {
    const targets = ids.filter((id) => id && !busyIds.value.includes(id))
    if (targets.length === 0) return
    listError.value = null
    bulkError.value = null
    for (const id of targets) rowErrors.value.delete(id)
    busyIds.value = [...busyIds.value, ...targets]
    try {
      await api.markRecordSubscriptionNotificationsRead(targets)
      if (!current()) return
      const now = new Date().toISOString()
      const set = new Set(targets)
      notifications.value = notifications.value.map((n) => (set.has(n.id) && !n.readAt ? { ...n, readAt: now } : n))
      countFloor = countGeneration
      if (loading.value) {
        refreshCountAfterList = true
        void loadInbox(listParams)
      } else {
        await refreshUnreadCount()
      }
    } catch (e: any) {
      if (!current()) return
      // A late single-row failure must not displace a newer list or mark-all error.
      for (const id of targets) {
        if (!confirmedWhileBusy.has(id)) {
          rowErrors.value.set(id, e?.message ?? recordLabel('notification.loadError', isZh.value))
        }
      }
    } finally {
      for (const id of targets) confirmedWhileBusy.delete(id)
      const done = new Set(targets)
      busyIds.value = busyIds.value.filter((id) => !done.has(id))
    }
  }

  async function markAllRead(): Promise<void> {
    if (markingAllRead.value) return
    markingAllRead.value = true
    listError.value = null
    bulkError.value = null
    const displayed = notifications.value
    // A failed or pending mark may be off the page. Do not cover later arrivals.
    const known = new Set([...displayed.map((n) => n.id), ...busyIds.value, ...rowErrors.value.keys()])
    try {
      await api.markAllRecordSubscriptionNotificationsRead()
      if (!current()) return
      const now = new Date().toISOString()
      const reload = loading.value || displayed !== notifications.value
      confirmRead(known)
      notifications.value = notifications.value.map((n) => (!n.readAt && known.has(n.id) ? { ...n, readAt: now } : n))
      unreadCount.value = 0
      countFloor = countGeneration
      retryUnreadReconcile = false
      refreshCountAfterList = false
      if (reload) void loadInbox(listParams)
    } catch (e: any) {
      if (!current()) return
      bulkError.value = e?.message ?? recordLabel('notification.loadError', isZh.value)
    } finally {
      markingAllRead.value = false
    }
  }

  function isBusy(id: string): boolean {
    return busyIds.value.includes(id)
  }

  return { notifications, unreadCount, loading, error, hasUnread, eventLabel, loadInbox, refreshUnreadCount, markRead, markAllRead, markingAllRead, isBusy }
}
