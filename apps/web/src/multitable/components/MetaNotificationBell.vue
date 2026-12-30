<template>
  <div ref="bellRef" class="meta-notif-bell" data-test="notification-bell" @keydown.capture="onBellKeydown">
    <button
      ref="btnRef"
      type="button"
      class="meta-notif-bell__btn"
      :class="{ 'meta-notif-bell__btn--attention': hasUnread }"
      :title="l('notification.bell')"
      data-test="notification-bell-btn"
      :aria-expanded="open"
      @click="toggle"
    >
      🔔 {{ l('notification.bell') }}
      <span v-if="hasUnread" class="meta-notif-bell__badge" data-test="notification-bell-badge">{{ unreadCount }}</span>
    </button>
    <div
      v-if="open"
      class="meta-notif-bell__panel"
      :class="{ 'meta-notif-bell__panel--align-left': alignLeft }"
      :style="panelStyle"
      data-test="notification-panel"
    >
      <div class="meta-notif-bell__head">
        <span class="meta-notif-bell__title">{{ l('notification.title') }}</span>
        <MtLink
          v-if="hasUnread"
          data-test="notification-mark-all"
          :disabled="markingAllRead"
          @click="onMarkAllRead"
        >{{ l('notification.markAllRead') }}</MtLink>
      </div>
      <div v-if="loading" class="meta-notif-bell__state">…</div>
      <div v-else-if="error" class="meta-notif-bell__state meta-notif-bell__state--error">{{ error }}</div>
      <div v-else-if="notifications.length === 0" class="meta-notif-bell__state" data-test="notification-empty">{{ l('notification.empty') }}</div>
      <!-- list renders independently of `error`: a transient mark-read/mark-all failure shows the error
           banner above WITHOUT replacing the still-loaded list (the dead-state the review caught). -->
      <ul v-if="!loading && notifications.length" class="meta-notif-bell__list">
        <li
          v-for="n in notifications"
          :key="n.id"
        >
          <button
            type="button"
            class="meta-notif-bell__item"
            :class="{ 'meta-notif-bell__item--unread': !n.readAt }"
            data-test="notification-item"
            @click="onItemClick(n, $event)"
          >
            <span v-if="!n.readAt" class="meta-notif-bell__dot" data-test="notification-unread-dot" aria-hidden="true"></span>
            <span v-if="!n.readAt" class="meta-notif-bell__unread" data-test="notification-unread-text">{{ l('notification.unread') }}</span>
            <span class="meta-notif-bell__body">
              <span class="meta-notif-bell__event">{{ eventLabel(n.eventType) }}</span>
              <!-- B1-S1 D0-A: a notification.sent row carries a custom message body. -->
              <span
                v-if="n.eventType === 'notification.sent' && n.message"
                class="meta-notif-bell__message"
                data-test="notification-message"
              >{{ displayMessage(n) }}</span>
            </span>
            <span class="meta-notif-bell__time">{{ formatTime(n.createdAt) }}</span>
          </button>
        </li>
      </ul>
    </div>
  </div>
</template>

<script setup lang="ts">
import { inject, onBeforeUnmount, onBeforeUpdate, onUpdated, ref, watch } from 'vue'
import { routerKey } from 'vue-router'
import { useLocale } from '../../composables/useLocale'
import { scheduleIdle } from '../../utils/scheduleIdle'
import { recordLabel, type MetaRecordLabelKey } from '../utils/meta-record-labels'
import { formatBusinessTimestamp } from '../utils/business-timezone'
import { useNotificationInbox } from '../composables/useNotificationInbox'
import { parseApprovalNotificationLink } from '../utils/approval-notification-link'
import type { MetaRecordSubscriptionNotification } from '../types'
import type { MultitableApiClient } from '../api/client'
import { MtLink } from '../ui'

const props = defineProps<{ apiClient?: MultitableApiClient; captureSession?: () => () => boolean }>()
// Keep this bell bound to its mount, even before a cross-tab change triggers the keyed remount.
const isCurrentSession = props.captureSession?.()
const open = ref(false)
const emit = defineEmits<{ (e: 'navigate', payload: { sheetId: string; recordId: string }): void }>()

const { isZh } = useLocale()
const l = (key: MetaRecordLabelKey) => recordLabel(key, isZh.value)

const { notifications, unreadCount, loading, error, hasUnread, eventLabel, loadInbox, refreshUnreadCount, markRead, markAllRead, markingAllRead } =
  useNotificationInbox(props.apiClient, canUseInbox)

// 审批和合并多行消息使用站内链接。没有路由（如独立挂载）时只标已读。
const router = inject(routerKey, null)

const alignLeft = ref(false)
const bellRef = ref<HTMLElement | null>(null)
const btnRef = ref<HTMLButtonElement | null>(null)

// An unread refresh can remove the focused link or replace the list with a loading state.
let focusedControl: Element | null = null
onBeforeUpdate(() => {
  const active = document.activeElement
  focusedControl = open.value && bellRef.value?.contains(active) ? active : null
})
onUpdated(() => {
  if (focusedControl && !focusedControl.isConnected && document.activeElement === document.body) {
    btnRef.value?.focus({ preventScroll: true })
  }
  focusedControl = null
})

const PANEL_WIDTH = 320

const GUTTER = 8
const panelStyle = ref<{ transform?: string; maxHeight: string }>()

function placePanel(): void {
  const rect = btnRef.value?.getBoundingClientRect()
  // In SSR/jsdom environments without layout, the rect collapses to all
  // zeros — treat that as "no measurement available" and keep the
  // default right-anchored alignment rather than misreading it as
  // overflowing the left edge.
  if (!rect || (rect.width === 0 && rect.right === 0)) {
    alignLeft.value = false
    panelStyle.value = undefined
    return
  }
  const vw = window.innerWidth
  const width = Math.min(PANEL_WIDTH, vw - GUTTER * 2)
  const minLeft = GUTTER
  const maxLeft = vw - GUTTER - width
  const shiftFor = (naturalLeft: number) => Math.min(Math.max(naturalLeft, minLeft), maxLeft) - naturalLeft
  const rightShift = shiftFor(rect.right - width)
  const leftShift = shiftFor(rect.left)
  const useRight = Math.abs(rightShift) <= Math.abs(leftShift)
  const shift = useRight ? rightShift : leftShift
  alignLeft.value = !useRight
  // The panel starts 6px below the bell wrapper, which can be taller than the button.
  const bottom = bellRef.value?.getBoundingClientRect().bottom ?? rect.bottom
  const available = window.innerHeight - bottom - 6 - GUTTER
  panelStyle.value = {
    transform: shift === 0 ? undefined : `translateX(${shift}px)`,
    maxHeight: `${Math.max(0, Math.min(420, available))}px`,
  }
}

watch(open, (isOpen, _prev, onCleanup) => {
  if (!isOpen) return
  window.addEventListener('resize', placePanel)
  // Other toolbar badges can move the trigger without resizing it or the viewport.
  const bell = bellRef.value
  const toolbar = bell?.parentElement
  const observer = new MutationObserver((records) => {
    if (records.some(({ target }) => !bell?.contains(target))) placePanel()
  })
  if (toolbar) observer.observe(toolbar, { childList: true, characterData: true, subtree: true })
  onCleanup(() => {
    observer.disconnect()
    window.removeEventListener('resize', placePanel)
  })
})

watch([unreadCount, isZh], () => {
  if (open.value) placePanel()
}, { flush: 'post' })

function inboxLink(n: MetaRecordSubscriptionNotification) {
  // The regular route guard rechecks course or admin access in the current organisation.
  if (n.eventType === 'notification.sent' && !n.sheetId && n.message
    && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(n.recordId)) {
    for (const path of ['/learn', '/admin/elearning']) {
      const suffix = '\n' + path
      if (n.message.endsWith(suffix)) return {
        text: n.message.slice(0, -suffix.length).trim(),
        path: path === '/admin/elearning' ? '/admin/elearning#onboarding-title' : path,
      }
    }
  }
  return parseApprovalNotificationLink(n)
}

function displayMessage(n: MetaRecordSubscriptionNotification): string {
  return inboxLink(n)?.text ?? n.message ?? ''
}

function onBellKeydown(e: KeyboardEvent): void {
  if (e.key !== 'Escape' || !open.value) return
  e.preventDefault()
  e.stopPropagation()
  open.value = false
  btnRef.value?.focus()
}

// 客户反馈 2026-09-24 #4c follow-up: the business timezone, fixed 24-hour format — not the browser's zone / locale.
function formatTime(value: string): string {
  if (!value) return ''
  return formatBusinessTimestamp(value) ?? value
}

function canUseInbox(): boolean {
  if (!isCurrentSession || isCurrentSession()) return true
  open.value = false
  return false
}

function onMarkAllRead(evt: MouseEvent): void {
  if (document.activeElement === evt.currentTarget) btnRef.value?.focus()
  if (canUseInbox()) void markAllRead()
}

async function toggle(): Promise<void> {
  if (!canUseInbox()) return
  open.value = !open.value
  if (open.value) {
    placePanel()
    await loadInbox({ limit: 50 })
  }
}

async function onItemClick(n: MetaRecordSubscriptionNotification, event: MouseEvent): Promise<void> {
  if (document.activeElement === event.currentTarget) btnRef.value?.focus()
  if (!canUseInbox()) return
  if (!n.readAt) void markRead([n.id])
  // F9b (#5664): non-record-triggered automations (webhook.received / approval.task_created|completed /
  // schedule) deliver `send_notification` rows with `record_id = ''` — there is no record to locate. The
  // navigate consumer (onNotificationNavigate in MultitableWorkbench.vue) treats any recordId as a lookup
  // target and would fetch a nonexistent record, surfacing a confusing "record not found" toast. Skip the
  // emit entirely for a blank recordId; still mark read and close the panel.
  // 催办站内通知也不挂表（sheetId 为空），同样不发 navigate。
  if (n.sheetId && n.sheetId.trim() && n.recordId && n.recordId.trim()) {
    emit('navigate', { sheetId: n.sheetId, recordId: n.recordId })
  } else {
    const link = inboxLink(n)
    if (link && router) void router.push(link.path).catch(() => undefined)
  }
  open.value = false
}

// Ambient badge: surface the unread count without requiring the panel to be
// opened — idle-deferred so it never competes with the sheet-open critical
// path, and voided on unmount so a late idle callback cannot fetch into a
// torn-down component.
let bellAlive = true
onBeforeUnmount(() => {
  bellAlive = false
})
scheduleIdle(() => {
  if (bellAlive && canUseInbox()) void refreshUnreadCount()
})
</script>

<style scoped>
.meta-notif-bell { position: relative; display: inline-block; }
.meta-notif-bell__btn { position: relative; }
.meta-notif-bell__badge { display: inline-block; min-width: 16px; padding: 0 5px; margin-left: 4px; border-radius: 9px; background: #ef4444; color: #fff; font-size: 11px; line-height: 16px; text-align: center; }
.meta-notif-bell__panel { position: absolute; right: 0; top: calc(100% + 6px); z-index: 20; box-sizing: border-box; width: 320px; max-width: calc(100vw - 16px); max-height: 420px; overflow-y: auto; background: #fff; border: 1px solid #e5e7eb; border-radius: 10px; box-shadow: 0 8px 24px rgba(15, 23, 42, 0.12); }
.meta-notif-bell__panel--align-left { left: 0; right: auto; }
.meta-notif-bell__head { display: flex; align-items: center; justify-content: space-between; padding: 10px 12px; border-bottom: 1px solid #f1f5f9; }
.meta-notif-bell__title { font-weight: 600; color: #0f172a; }
/* .meta-notif-bell__mark-all: its only sharer is now <MtLink> (UI-P2-1c T3); the bespoke #2563eb text
   is normalized to --ms-color-primary. Bespoke CSS removed (no double-styling). */
.meta-notif-bell__state { padding: 16px 12px; color: #64748b; font-size: 13px; }
.meta-notif-bell__state--error { color: #b91c1c; }
.meta-notif-bell__list { list-style: none; margin: 0; padding: 4px 0; }
.meta-notif-bell__item { display: flex; align-items: baseline; gap: 8px; width: 100%; box-sizing: border-box; padding: 8px 12px; border: 0; background: transparent; color: inherit; font: inherit; text-align: start; cursor: pointer; appearance: none; }
.meta-notif-bell__item:hover { background: #f8fafc; }
.meta-notif-bell__item--unread { background: #eff6ff; }
.meta-notif-bell__item:focus-visible { outline: 2px solid #2563eb; outline-offset: -2px; }
.meta-notif-bell__dot { flex: 0 0 auto; width: 7px; height: 7px; border-radius: 50%; background: #2563eb; align-self: center; }
.meta-notif-bell__unread { position: absolute; width: 1px; height: 1px; overflow: hidden; clip-path: inset(50%); white-space: nowrap; }
.meta-notif-bell__body { flex: 1 1 auto; display: flex; flex-direction: column; gap: 2px; min-width: 0; }
.meta-notif-bell__event { color: #0f172a; font-size: 13px; }
.meta-notif-bell__message { color: #475569; font-size: 12px; white-space: normal; word-break: break-word; }
.meta-notif-bell__time { flex: 0 0 auto; color: #94a3b8; font-size: 11px; }
@media screen and (max-width: 480px),
       screen and (orientation: landscape) and (max-width: 1024px) and (max-height: 480px) {
  .meta-notif-bell__btn { min-height: 32px; min-width: 32px; }
}
</style>
