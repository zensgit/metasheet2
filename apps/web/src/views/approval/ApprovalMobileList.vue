<template>
  <div class="approval-mobile-list" data-testid="approval-mobile-list">
    <div
      v-if="loading"
      class="approval-mobile-list__loading"
      data-testid="approval-mobile-loading"
    >
      {{ t.loading }}
    </div>
    <div
      v-else-if="approvals.length === 0"
      class="approval-mobile-list__empty"
      data-testid="approval-mobile-empty"
    >
      {{ resolvedEmptyText }}
    </div>
    <template v-for="row in approvals" v-else :key="row.id">
    <button
      type="button"
      class="approval-mobile-list__card"
      data-testid="approval-mobile-card"
      :data-approval-id="row.id"
      @click="$emit('select', row)"
    >
      <div class="approval-mobile-list__card-top">
        <span class="approval-mobile-list__title">{{ row.title ?? t.titleFallback }}</span>
        <strong v-if="isBatchPostComplete(row)">{{ batchCompletedLabel(isZh) }}</strong>
        <StatusTag v-else v-bind="closeReasons.tagProps(row)" size="sm" />
      </div>
      <div class="approval-mobile-list__meta">
        <span class="approval-mobile-list__request-no">{{ row.requestNo ?? '-' }}</span>
        <span
          v-if="isAttendanceApprovalRow(row)"
          class="approval-mobile-list__attendance-tag"
          data-testid="approval-attendance-type-tag"
        >{{ attendanceTypeTagText(row, isZh) }}</span>
        <span class="approval-mobile-list__requester">{{ row.requester?.name ?? '-' }}</span>
      </div>
      <BatchPostProgress v-if="row.batchPost" :posts="row.batchPost.postProgress" :is-zh="isZh" />
      <!-- B2-01: key-field summary — same muted glance line as the desktop table's title column,
           built from the LIVE template schema cache the parent passes down (see
           useApprovalListFieldSummary.ts for the live-label drift caveat). Absent for rows with no
           templateId or no cached schema yet. -->
      <div
        v-if="rowSummaryLine(row)"
        class="approval-mobile-list__summary"
        :title="rowSummaryLine(row)"
      >
        {{ rowSummaryLine(row) }}
      </div>
      <div
        class="approval-mobile-list__date"
        :class="`approval-mobile-list__date--${waitSeverity(row.createdAt)}`"
        :title="formatRowDate(row)"
      >
        {{ waitingPhrase(formatRelativeWait(row.createdAt, isZh), isZh) }}
      </div>
    </button>
    <BatchFillLink v-if="row.batchPost?.postLabel" :row="row" :is-zh="isZh" />
    </template>
  </div>
</template>

<script setup lang="ts">
import { computed, watch } from 'vue'
import type { FormSchema, UnifiedApprovalDTO } from '../../types/approval'
import { useLocale } from '../../composables/useLocale'
import { attendanceTypeTagText, isAttendanceApprovalRow } from './attendanceRowDisplay'
import { isAttendanceApproval } from '../../approvals/attendanceRequestLink'
import { formatRelativeWait, waitingPhrase, waitSeverity } from '../../approvals/relativeWait'
import { formatApprovalInstant } from '../../approvals/instantDisplay'
import { resolveRowSummaryLine } from '../../approvals/useApprovalListFieldSummary'
import { useCancelRoundCloseReasons } from '../../approvals/useCancelRoundCloseReasons'
import StatusTag from '../../components/status/StatusTag.vue'
import BatchFillLink from './BatchFillLink.vue'
import BatchPostProgress from './BatchPostProgress.vue'
import { batchCompletedLabel, isBatchPostComplete } from './batchPost'

// T3-1 v0 — dedicated touch-first list card (ballot Q10). Replaces the desktop
// `el-table` (fixed column widths + horizontal scroll + tiny row-click targets)
// with full-width tappable cards. Kept free of Element Plus so it stays touch
// sized and trivially mountable in tests.
//
// i18n follow-up (ballot T3-1 build-contract must-fix — "all user-facing
// labels via i18n"): the shipped v0 (#3517) hardcoded these as Chinese-only
// literals. This mirrors the app's established `useLocale()` / `isZh` pattern
// (see ApprovalDetailView.vue, useNotificationInbox.ts) instead of introducing
// a new i18n mechanism.
const props = withDefaults(
  defineProps<{
    approvals: UnifiedApprovalDTO[]
    loading?: boolean
    emptyText?: string
    // B2-01 (待办列表关键字段摘要) — live-template schema cache keyed by templateId, owned by the
    // parent (ApprovalCenterView's useApprovalListFieldSummary). This component never fetches, it
    // only formats whatever is already cached; a templateId with no entry yet (not fetched / still
    // in flight / fetch failed) or a row with no templateId simply renders no summary line.
    templateSchemas?: Map<string, FormSchema>
    // Company-zone display (owner ruling 2026-12-17): formats an attendance row's created time
    // (company zone, or the labeled device zone); other rows keep the shared formatter.
    attendanceInstant?: ((row: UnifiedApprovalDTO, value: string) => string | null) | null
  }>(),
  {
    loading: false,
    emptyText: undefined,
    templateSchemas: () => new Map(),
    attendanceInstant: null,
  },
)

defineEmits<{
  (event: 'select', row: UnifiedApprovalDTO): void
}>()

const { isZh } = useLocale()

// 撤销锁 P-2: same domain selector as the desktop table. The one read this card list can trigger is
// the close-reason detail read for a REJECTED cancel-round row (useCancelRoundCloseReasons.ts) —
// without it an approver's rejection and a system closure would render identically.
const closeReasons = useCancelRoundCloseReasons()
watch(() => props.approvals, (rows) => closeReasons.ensure(rows), { immediate: true })

const t = computed(() => (isZh.value
  ? {
      loading: '加载中…',
      empty: '暂无审批',
      titleFallback: '审批申请',
      dateLocale: 'zh-CN',
    }
  : {
      loading: 'Loading…',
      empty: 'No approvals',
      titleFallback: 'Approval request',
      dateLocale: 'en-US',
    }
))

// `emptyText` stays an explicit override from the caller (e.g. a "no search
// matches" message); when the caller does not supply one, fall back to the
// localized default rather than a hardcoded literal.
const resolvedEmptyText = computed(() => props.emptyText ?? t.value.empty)

// UF-3: status coloring/labels now come from <StatusTag domain="approvalInstance"> (see
// utils/statusDomains.ts), which absorbed this file's zh/en status dictionary — one of six
// independent status-color implementations the UI foundation design-lock audit found.

function formatDate(dateStr: string): string {
  if (!dateStr) return '-'
  return formatApprovalInstant(dateStr, t.value.dateLocale) ?? dateStr
}

// Company-zone display (owner ruling 2026-12-17): same attendance-row rule as the desktop table.
function formatRowDate(row: UnifiedApprovalDTO): string {
  if (row.createdAt && props.attendanceInstant && isAttendanceApproval(row)) {
    return props.attendanceInstant(row, row.createdAt) ?? row.createdAt
  }
  return formatDate(row.createdAt)
}

// B2-01: same row-summary glue the desktop table uses, resolved against the `templateSchemas`
// cache the parent owns and passes down as a prop.
function rowSummaryLine(row: UnifiedApprovalDTO): string {
  return resolveRowSummaryLine(props.templateSchemas, row, isZh.value)
}
</script>

<style scoped>
.approval-mobile-list {
  display: flex;
  flex-direction: column;
  gap: 12px;
}

.approval-mobile-list__loading,
.approval-mobile-list__empty {
  padding: 32px 16px;
  text-align: center;
  color: var(--el-text-color-secondary);
  font-size: 14px;
}

.approval-mobile-list__card {
  display: flex;
  flex-direction: column;
  gap: 8px;
  width: 100%;
  text-align: left;
  background: var(--ms-bg-card);
  border: 1px solid var(--el-border-color-lighter);
  border-radius: 10px;
  padding: 14px 16px;
  cursor: pointer;
  /* Touch target floor — comfortably above the 44px accessibility minimum. */
  min-height: 72px;
}

.approval-mobile-list__card:active {
  background: var(--el-fill-color-light);
}

.approval-mobile-list__card-top {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 12px;
}

/* UF-3: keep the status chip from shrinking next to the (possibly long) title, same as the
   card-top flex row previously relied on `.approval-mobile-list__status { flex-shrink: 0 }` for.
   Vue applies this component's scope id to a mounted child's root node, so this scoped selector
   reaches <StatusTag>'s root <span>. */
.approval-mobile-list__card-top :deep(.ms-status-tag) {
  flex-shrink: 0;
}

.approval-mobile-list__title {
  font-size: 15px;
  font-weight: 600;
  color: var(--el-text-color-primary);
  line-height: 1.4;
}

.approval-mobile-list__attendance-tag {
  padding: 0 6px;
  border-radius: 4px;
  font-size: 12px;
  line-height: 18px;
  color: var(--el-color-primary);
  background: var(--el-color-primary-light-9);
  white-space: nowrap;
}

.approval-mobile-list__meta {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  font-size: 13px;
  color: var(--el-text-color-regular);
}

/* B2-01: key-field summary line — muted, single-line, ellipsis-truncated (mirrors the desktop
   table's `.approval-center__row-summary`); the full text stays reachable via the native `:title`
   tooltip. */
.approval-mobile-list__summary {
  overflow: hidden;
  white-space: nowrap;
  text-overflow: ellipsis;
  font-size: 12px;
  color: var(--el-text-color-secondary);
}

.approval-mobile-list__date {
  font-size: 12px;
  color: var(--el-text-color-secondary);
}

/* B1-03: 已等待 aging severity — same warn/urgent palette as the desktop table. */
.approval-mobile-list__date--warn {
  color: var(--ms-color-warning);
}

.approval-mobile-list__date--urgent {
  color: var(--ms-color-danger);
}
</style>
