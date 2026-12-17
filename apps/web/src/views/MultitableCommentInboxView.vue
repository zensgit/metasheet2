<template>
  <section class="mt-comment-inbox">
    <header class="mt-comment-inbox__header">
      <h1>{{ commentLabel('comment.inboxTitle', isZh) }}</h1>
      <MtButton class="mt-comment-inbox__refresh" variant="primary" :disabled="loading" @click="() => void refreshInbox()">
        {{ loading ? commentLabel('comment.inboxRefreshing', isZh) : commentLabel('comment.inboxRefresh', isZh) }}
      </MtButton>
    </header>

    <div class="mt-comment-inbox__stats">
      <article class="mt-comment-inbox__stat">
        <strong>{{ unreadCount }}</strong>
        <span>{{ commentLabel('comment.unread', isZh) }}</span>
      </article>
      <article class="mt-comment-inbox__stat">
        <strong>{{ total }}</strong>
        <span>{{ commentLabel('comment.inboxTotal', isZh) }}</span>
      </article>
      <article class="mt-comment-inbox__stat">
        <strong>{{ inbox.length }}</strong>
        <span>{{ commentLabel('comment.inboxLoaded', isZh) }}</span>
      </article>
    </div>

    <p v-if="error" class="mt-comment-inbox__error">{{ error }}</p>
    <div v-else-if="loading" class="mt-comment-inbox__empty">{{ commentLabel('comment.inboxLoading', isZh) }}</div>
    <div v-else-if="!inbox.length" class="mt-comment-inbox__empty">{{ commentLabel('comment.inboxEmpty', isZh) }}</div>
    <div v-else class="mt-comment-inbox__list">
      <article v-for="item in inbox" :key="item.id" class="mt-comment-inbox__card" :class="{ 'mt-comment-inbox__card--unread': item.unread }">
        <div class="mt-comment-inbox__card-head">
          <div>
            <strong>{{ item.authorName ?? item.authorId }}</strong>
            <p class="mt-comment-inbox__meta">
              <span v-if="item.baseId" :title="item.baseId">{{ commentLabel('comment.inboxBase', isZh) }} {{ item.baseName ?? item.baseId }}</span>
              <span :title="resolveItemSheetId(item)">{{ commentLabel('comment.inboxSheet', isZh) }} {{ item.sheetName ?? resolveItemSheetId(item) }}</span>
              <span>{{ commentLabel('comment.inboxRow', isZh) }} {{ resolveItemRecordId(item) }}</span>
              <span v-if="item.viewId" :title="item.viewId">{{ commentLabel('comment.inboxView', isZh) }} {{ item.viewName ?? item.viewId }}</span>
              <span v-if="resolveItemFieldId(item)" :title="resolveItemFieldId(item) ?? undefined">{{ commentLabel('comment.inboxField', isZh) }} {{ item.fieldName ?? resolveItemFieldId(item) }}</span>
            </p>
          </div>
          <div class="mt-comment-inbox__flags">
            <span v-if="item.mentioned" class="mt-comment-inbox__badge mt-comment-inbox__badge--mention">{{ commentLabel('comment.inboxMention', isZh) }}</span>
            <span v-if="item.unread" class="mt-comment-inbox__badge mt-comment-inbox__badge--unread">{{ commentLabel('comment.unread', isZh) }}</span>
            <span v-if="item.resolved" class="mt-comment-inbox__badge">{{ commentLabel('comment.resolved', isZh) }}</span>
          </div>
        </div>

        <p class="mt-comment-inbox__content">{{ item.content }}</p>
        <div class="mt-comment-inbox__footer">
          <span>{{ formatTime(item.createdAt) }}</span>
          <div class="mt-comment-inbox__actions">
            <MtButton class="mt-comment-inbox__button" variant="primary" :disabled="openingId === item.id" @click="onOpen(item.id)">
              {{ openingId === item.id ? commentLabel('comment.inboxOpening', isZh) : commentLabel('comment.inboxOpen', isZh) }}
            </MtButton>
            <MtButton class="mt-comment-inbox__button" variant="primary" :disabled="!item.unread || busyIds.includes(item.id) || openingId === item.id" @click="onMarkRead(item.id)">
              {{ busyIds.includes(item.id) ? commentLabel('comment.submitSaving', isZh) : item.unread ? commentLabel('comment.inboxMarkRead', isZh) : commentLabel('comment.inboxRead', isZh) }}
            </MtButton>
          </div>
        </div>
      </article>
    </div>
  </section>
</template>

<script setup lang="ts">
import { onMounted, ref } from 'vue'
import { useRouter } from 'vue-router'
import { useLocale } from '../composables/useLocale'
import { commentLabel } from '../shared/comments/utils/meta-comment-labels'
import { useMultitableCommentInbox } from '../multitable/composables/useMultitableCommentInbox'
import { useMultitableCommentInboxRealtime } from '../multitable/composables/useMultitableCommentInboxRealtime'
import { multitableClient } from '../multitable/api/client'
import type { MultitableCommentInboxItem } from '../multitable/types'
import { formatBusinessTimestamp } from '../multitable/utils/business-timezone'
import { AppRouteNames } from '../router/types'
import { MtButton } from '../multitable/ui'

const { isZh } = useLocale()
const inboxState = useMultitableCommentInbox(multitableClient)
const busyIds = ref<string[]>([])
const openingId = ref<string | null>(null)
const router = useRouter()

const {
  inbox,
  unreadCount,
  total,
  loading,
  error,
  refreshInbox,
  markCommentRead,
} = inboxState

useMultitableCommentInboxRealtime({
  refreshInbox: async () => {
    await refreshInbox()
  },
})

async function onMarkRead(commentId: string) {
  if (busyIds.value.includes(commentId)) return
  busyIds.value = [...busyIds.value, commentId]
  try {
    await markCommentRead(commentId)
    await refreshInbox()
  } finally {
    busyIds.value = busyIds.value.filter((id) => id !== commentId)
  }
}

function applyLocalReadState(commentId: string) {
  const wasUnread = inbox.value.find((item) => item.id === commentId)?.unread === true
  if (!wasUnread) return
  inbox.value = inbox.value.map((item) => (
    item.id === commentId ? { ...item, unread: false } : item
  ))
  unreadCount.value = inbox.value.filter((item) => item.unread).length
}

async function onOpen(commentId: string) {
  const item = inbox.value.find((entry) => entry.id === commentId)
  if (!item || openingId.value === commentId) return

  openingId.value = commentId
  try {
    const resolvedSheetId = resolveItemSheetId(item)
    let resolvedBaseId = item.baseId ?? undefined
    let resolvedViewId = item.viewId ?? undefined
    const resolvedRecordId = resolveItemRecordId(item)
    const resolvedFieldId = resolveItemFieldId(item) ?? undefined

    if (!resolvedViewId) {
      const context = await multitableClient.loadContext({ sheetId: resolvedSheetId })
      resolvedBaseId = resolvedBaseId ?? context.base?.id ?? undefined
      resolvedViewId = context.views[0]?.id
    }

    if (!resolvedViewId) {
      throw new Error(commentLabel('comment.inboxNoMultitableView', isZh.value))
    }
    await router.push({
      name: AppRouteNames.MULTITABLE,
      params: {
        sheetId: resolvedSheetId,
        viewId: resolvedViewId,
      },
      query: {
        baseId: resolvedBaseId,
        recordId: resolvedRecordId,
        commentId: item.id,
        fieldId: resolvedFieldId,
        openComments: 'true',
      },
    })
    if (item.unread) {
      applyLocalReadState(item.id)
    }
  } catch (error: any) {
    const message = error?.message ?? commentLabel('comment.inboxOpenFailed', isZh.value)
    console.warn('[multitable-comment-inbox] open failed', error)
    inboxState.error.value = message
  } finally {
    openingId.value = null
  }
}

function resolveItemSheetId(item: MultitableCommentInboxItem): string {
  return item.sheetId ?? item.spreadsheetId ?? item.containerId
}

function resolveItemRecordId(item: MultitableCommentInboxItem): string {
  return item.recordId ?? item.rowId ?? item.targetId
}

function resolveItemFieldId(item: MultitableCommentInboxItem): string | null {
  return item.targetFieldId ?? item.fieldId ?? null
}

// 客户反馈 2026-09-24 #4c follow-up: the business timezone, fixed 24-hour format — not the browser's zone / locale.
function formatTime(value: string): string {
  return formatBusinessTimestamp(value) ?? value
}

onMounted(() => {
  void refreshInbox()
})
</script>

<style scoped>
.mt-comment-inbox {
  max-width: 1120px;
  margin: 0 auto;
  padding: 24px 20px 40px;
  display: flex;
  flex-direction: column;
  gap: 18px;
}

.mt-comment-inbox__header {
  display: flex;
  justify-content: space-between;
  align-items: flex-start;
  gap: 16px;
}

.mt-comment-inbox__header h1 {
  margin: 0;
  font-size: 28px;
}

/* .mt-comment-inbox__refresh / .mt-comment-inbox__button: ALL sharers of both classes (header
   refresh + per-card Open / Mark-read) are now <MtButton variant="primary"> — the bespoke fills
   (blue gradient / #111827) are normalized to the single --ms-color-primary token fill (intended
   UF-1 token convergence, same category as the sanctioned #409eff → primary shade normalization).
   The bespoke CSS (incl. the shared pill base and :disabled rules — MtButton owns disabled styling)
   was removed to avoid double-styling the MtButton root; the classes are kept on the elements only
   for selector stability. */

.mt-comment-inbox__stats {
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  gap: 12px;
}

.mt-comment-inbox__stat,
.mt-comment-inbox__card {
  border: 1px solid #e6e8ef;
  border-radius: 16px;
  background: #fff;
}

.mt-comment-inbox__stat {
  padding: 16px;
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.mt-comment-inbox__stat strong {
  font-size: 24px;
}

.mt-comment-inbox__stat span {
  color: #6b7280;
  font-size: 13px;
}

.mt-comment-inbox__error,
.mt-comment-inbox__empty {
  padding: 18px;
  border-radius: 16px;
  background: #f8fafc;
  color: #475569;
}

.mt-comment-inbox__list {
  display: grid;
  gap: 12px;
}

.mt-comment-inbox__card {
  padding: 16px;
  display: flex;
  flex-direction: column;
  gap: 12px;
}

.mt-comment-inbox__card--unread {
  border-color: #9eb5ff;
  box-shadow: 0 8px 20px rgba(79, 124, 255, 0.08);
}

.mt-comment-inbox__card-head {
  display: flex;
  justify-content: space-between;
  gap: 12px;
}

.mt-comment-inbox__meta {
  margin: 6px 0 0;
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
  color: #6b7280;
  font-size: 12px;
}

.mt-comment-inbox__flags {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
}

.mt-comment-inbox__badge {
  display: inline-flex;
  align-items: center;
  border-radius: 999px;
  background: #edf2ff;
  color: #3853c7;
  padding: 4px 10px;
  font-size: 12px;
}

.mt-comment-inbox__badge--unread {
  background: #e0ecff;
}

.mt-comment-inbox__badge--mention {
  background: #dcfce7;
  color: #166534;
}

.mt-comment-inbox__content {
  margin: 0;
  font-size: 14px;
  line-height: 1.6;
}

.mt-comment-inbox__footer {
  display: flex;
  justify-content: space-between;
  gap: 12px;
  color: #6b7280;
}

.mt-comment-inbox__actions {
  display: flex;
  gap: 8px;
}

@media (max-width: 720px) {
  .mt-comment-inbox__header,
  .mt-comment-inbox__card-head,
  .mt-comment-inbox__footer {
    flex-direction: column;
  }

  .mt-comment-inbox__stats {
    grid-template-columns: 1fr;
  }
}
</style>
