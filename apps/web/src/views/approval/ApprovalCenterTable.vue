<template>
  <el-table
    ref="tableRef"
    v-loading="loading"
    :data="rows"
    size="default"
    class="ms-w-100pct"
    max-height="560"
    stripe
    highlight-current-row
    :row-key="showSelection ? resolveRowKey : undefined"
    :row-class-name="rowClassName"
    @row-click="$emit('row-click', $event)"
    @selection-change="$emit('selection-change', $event)"
  >
    <el-table-column
      v-if="showSelection"
      type="selection"
      width="44"
      :selectable="selectable"
    />
    <el-table-column prop="requestNo" :label="t.colRequestNo" width="180" />
    <el-table-column :label="t.colTitle" min-width="200">
      <!-- B2-01: key-field summary — a muted second line under the title so common items are
           decidable without opening (see useApprovalListFieldSummary.ts, owned by the parent
           view and passed down here as a resolved `summaryLineFor(row)` function since its
           template-schema cache is shared across all four tabs). -->
      <template #default="{ row }: { row: UnifiedApprovalDTO }">
        <!-- B3-02 (行级未读): a dot ONLY when the caller opts in (pending tab) AND the server
             resolved this row as unread (`isRead === false`, never a guessed/inverted default —
             `undefined` on every other tab renders no dot). Test report 2026-10-08: OR when the
             caller's own `unreadDotFor` predicate says so (抄送我的 while its badge is on). -->
        <span
          v-if="(showUnreadDot && row.isRead === false) || (unreadDotFor && unreadDotFor(row))"
          class="approval-center__unread-dot"
          data-testid="approval-row-unread-dot"
        />
        {{ row.title }}
        <BatchPostProgress v-if="row.batchPost" :posts="row.batchPost.postProgress" :is-zh="isZh" />
        <span
          v-if="isAttendanceApprovalRow(row)"
          class="approval-center__attendance-tag"
          data-testid="approval-attendance-type-tag"
        >{{ attendanceTypeTagText(row, isZh) }}</span>
        <div
          v-if="summaryLineFor(row)"
          class="approval-center__row-summary"
          :title="summaryLineFor(row)"
        >
          {{ summaryLineFor(row) }}
        </div>
      </template>
    </el-table-column>
    <el-table-column :label="t.colRequester" width="120">
      <template #default="{ row }: { row: UnifiedApprovalDTO }">
        {{ row.requester?.name ?? '-' }}
      </template>
    </el-table-column>
    <el-table-column :label="t.colStatus" width="100">
      <template #default="{ row }: { row: UnifiedApprovalDTO }">
        <strong v-if="isBatchPostComplete(row)">{{ batchCompletedLabel(isZh) }}</strong>
        <StatusTag v-else v-bind="closeReasons.tagProps(row)" />
      </template>
    </el-table-column>
    <!-- An attendance time carries a zone label of any length: "(+08:00 · 北京)", or the IANA id of a
         zone without a Chinese name. The label is one unit: beside the time when it fits, else whole
         on a line of its own. 262 holds the longest id in the zone list at the label's 12px (237 of
         238px in Chromium on Windows). -->
    <el-table-column :label="t.colCreatedAt" width="262">
      <template #default="{ row }: { row: UnifiedApprovalDTO }">
        <template v-if="attendanceInstant && isAttendanceApproval(row)">
          <template v-for="{ time, label } in [splitZoneLabel(formatRowDate(row))]" :key="time">
            <span class="approval-center__instant-part">{{ time }}</span>{{ ' ' }}<span v-if="label" class="approval-center__instant-part approval-center__instant-zone">{{ label }}</span>
          </template>
        </template>
        <template v-else>{{ formatRowDate(row) }}</template>
      </template>
    </el-table-column>
    <!-- B1-03 (part 2): 已等待 aging — glanceable severity (>3d warn / >7d urgent), pending-tab
         only. The 第 X/Y 步 sub-line only renders when both numbers are present. -->
    <el-table-column v-if="showWaitColumn" :label="t.colWaiting" width="140">
      <template #default="{ row }: { row: UnifiedApprovalDTO }">
        <span :class="waitClass(row.createdAt)">{{ formatRelativeWait(row.createdAt, isZh) }}</span>
        <div
          v-if="stepProgressDisplay(row, isZh)"
          class="approval-center__wait-progress"
        >
          {{ stepProgressDisplay(row, isZh)?.text }}
        </div>
      </template>
    </el-table-column>
    <!-- Per-tab action column content differs materially (pending: inline approve/reject;
         mine: 已等待 hint + 催办; cc/completed: none) so the parent supplies it via slot rather
         than four boolean props; omitting the slot omits the column entirely (cc/completed). -->
    <el-table-column v-if="$slots.actions" :label="t.colActions" :width="actionsWidth" fixed="right">
      <template #default="{ row }: { row: UnifiedApprovalDTO }">
        <slot name="actions" :row="row" />
      </template>
    </el-table-column>
    <template #empty>
      <el-empty :description="emptyText" :image-size="100" />
    </template>
  </el-table>
</template>

<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import type { UnifiedApprovalDTO } from '../../types/approval'
import { formatRelativeWait, waitSeverity } from '../../approvals/relativeWait'
import { formatApprovalInstant } from '../../approvals/instantDisplay'
import { useLocale } from '../../composables/useLocale'
import { CENTER_TABLE_EN, CENTER_TABLE_ZH } from './approvalCenterLabels'
import { useCancelRoundCloseReasons } from '../../approvals/useCancelRoundCloseReasons'
import StatusTag from '../../components/status/StatusTag.vue'
import BatchPostProgress from './BatchPostProgress.vue'
import { batchCompletedLabel, isBatchPostComplete } from './batchPost'
import { attendanceTypeTagText, isAttendanceApprovalRow, stepProgressDisplay } from './attendanceRowDisplay'
import { isAttendanceApproval } from '../../approvals/attendanceRequestLink'
import { splitZoneLabel } from '../attendance/attendanceCompanyZoneDisplay'

// UF-5 (ui-foundation-design-lock-20260706.md §6): the shared table body behind ApprovalCenterView's
// four tabs (待我处理/我发起的/抄送我的/已完成), which previously each hand-rolled the same
// ~90-line `<el-table>` block (编号/标题/发起人/状态/发起时间/操作 columns) with copy-paste drift
// risk. Column set here is the UNION of what the four originals rendered; per-tab visibility is
// gated ONLY where the originals genuinely differed:
//   - selection column + row-key + `selection-change` — pending only (batch approve/reject)
//   - 已等待 column — pending only (mine's own 已等待 hint lives inside its `actions` slot content)
//   - 操作 column — pending (approve/reject) and mine (催办) supply an `actions` slot; cc/completed
//     supply none, so the column itself does not render (mirrors the originals having NO 操作
//     column at all on those two tabs)
// Presentation-only: every data-testid, handler, and event lives in the parent's slot content /
// prop wiring, unchanged.
// O-8 / F8-1: table chrome follows the shell locale (same singleton the parent view reads).
const { isZh } = useLocale()
const t = computed(() => (isZh.value ? CENTER_TABLE_ZH : CENTER_TABLE_EN))

const props = withDefaults(
  defineProps<{
    rows: UnifiedApprovalDTO[]
    loading: boolean
    emptyText: string
    /** Renders the selection column + enables `row-key`; pending tab only. */
    showSelection?: boolean
    /** `:selectable` predicate for the selection column (only consulted when `showSelection`). */
    selectable?: (row: UnifiedApprovalDTO) => boolean
    /** Renders the 已等待 aging column; pending tab only. */
    showWaitColumn?: boolean
    /** Width of the 操作 column when the `actions` slot is supplied (pending 150 / mine 170). */
    actionsWidth?: string | number
    /** Shared row-summary lookup owned by the parent (see useApprovalListFieldSummary.ts). */
    summaryLineFor: (row: UnifiedApprovalDTO) => string
    /**
     * B3-02 (行级未读): renders a dot next to the title for rows the server resolved as unread
     * (`row.isRead === false`). Pending tab only — the caller must NOT pass this on any other
     * tab, since `isRead` is only ever populated there.
     */
    showUnreadDot?: boolean
    /**
     * Test report 2026-10-08 — the same dot for a tab whose unread rule is NOT `isRead`
     * (抄送我的: `ccUnread`). The caller passes the predicate only while that tab's badge switch
     * is on; `undefined` (the default, and every tab before this) renders no extra dot.
     */
    unreadDotFor?: (row: UnifiedApprovalDTO) => boolean
    /**
     * UI-7 (approval-parity-master-design-lock-20260817.md §4 UI-7) — the desktop master-detail
     * pane's currently-selected row id. `undefined`/`null` (every caller before UI-7, and every
     * caller on narrower widths/mobile) renders no marker class at all — purely additive.
     */
    selectedRowId?: string | null
    /**
     * Company-zone display (owner ruling 2026-12-17): the formatter for an ATTENDANCE row's
     * 发起时间 (company zone, or the labeled device zone; never `GMT`). Every other row, and every
     * caller that passes none, keeps the shared formatter byte-for-byte.
     */
    attendanceInstant?: ((row: UnifiedApprovalDTO, value: string) => string | null) | null
  }>(),
  {
    showSelection: false,
    selectable: undefined,
    showWaitColumn: false,
    actionsWidth: 150,
    showUnreadDot: false,
    unreadDotFor: undefined,
    selectedRowId: null,
    attendanceInstant: null,
  },
)

defineEmits<{
  (e: 'row-click', row: UnifiedApprovalDTO): void
  (e: 'selection-change', rows: UnifiedApprovalDTO[]): void
}>()

const tableRef = ref<{ clearSelection: () => void } | null>(null)

// 撤销锁 P-2: a cancel-round row renders through the `cancelRound` domain (approvals/cancelRound.ts);
// every other row keeps the `approvalInstance` domain exactly as before. A rejected cancel-round row
// needs the close-reason criterion the list DTO does not carry — see useCancelRoundCloseReasons.ts.
const closeReasons = useCancelRoundCloseReasons()
watch(() => props.rows, (rows) => closeReasons.ensure(rows), { immediate: true })

// Only ever bound when `showSelection` is true (the other three tabs never had a `row-key`
// attribute on their `<el-table>` at all).
function resolveRowKey(row: UnifiedApprovalDTO): string {
  return row.id
}

// UI-7: additive selected-row marker (blue border), keyed off `selectedRowId` — returns '' (no
// class) whenever the prop is unset, so this is inert for every pre-UI-7 caller and every
// narrower-than-wide-desktop / mobile render (ApprovalCenterView only ever passes a non-null id
// once the master-detail pane is actually open).
function rowClassName({ row }: { row: UnifiedApprovalDTO; rowIndex: number }): string {
  return props.selectedRowId && row.id === props.selectedRowId ? 'approval-center-row--selected' : ''
}

function formatDate(dateStr: string | null | undefined): string {
  if (!dateStr) return '-'
  // O-8 / F8-1: same date locale rule as ApprovalDetailView's formatDate; the shared formatter
  // appends the zone the time is shown in (instantDisplay.ts).
  return formatApprovalInstant(dateStr, isZh.value ? 'zh-CN' : 'en-US') ?? dateStr
}

function formatRowDate(row: UnifiedApprovalDTO): string {
  if (row.createdAt && props.attendanceInstant && isAttendanceApproval(row)) {
    return props.attendanceInstant(row, row.createdAt) ?? row.createdAt
  }
  return formatDate(row.createdAt)
}

// B1-03: 已等待 aging severity class — shared by the 已等待 column above.
function waitClass(createdAt: string): string {
  return `approval-center__wait approval-center__wait--${waitSeverity(createdAt)}`
}

// Exposed so the parent's existing `pendingTableRef.value?.clearSelection()` guard keeps working
// unchanged against this wrapper (the parent still only attaches its ref to the pending tab's
// instance of this component).
defineExpose({
  clearSelection: () => {
    if (typeof tableRef.value?.clearSelection === 'function') {
      tableRef.value.clearSelection()
    }
  },
})
</script>

<style scoped>
/* B2-01: key-field summary line — muted, single-line, ellipsis-truncated so a long value never
   wraps the row or blows out the column width; the full text stays reachable via the native
   `:title` tooltip. */
.approval-center__row-summary {
  margin-top: 2px;
  max-width: 100%;
  overflow: hidden;
  white-space: nowrap;
  text-overflow: ellipsis;
  font-size: 12px;
  color: var(--el-text-color-secondary);
}

/* B3-02 (行级未读): a small red dot before the title — same danger tone as the rest of this file's
   urgency cues (已等待--urgent / batch-result failures), never rendered on a row whose isRead is
   `true` or `undefined`. */
.approval-center__unread-dot {
  display: inline-block;
  width: 6px;
  height: 6px;
  margin-right: 6px;
  border-radius: 50%;
  background: var(--el-color-danger);
  vertical-align: middle;
}

.approval-center__instant-part {
  display: inline-block;
}

.approval-center__instant-zone {
  font-size: 12px;
}

/* B1-03: 已等待 aging severity — normal inherits the surrounding text color; warn/urgent escalate. */
.approval-center__wait {
  display: inline-block;
  margin-right: 8px;
  font-size: 13px;
  color: var(--el-text-color-regular);
}

.approval-center__wait--warn {
  color: var(--el-color-warning);
}

.approval-center__wait--urgent {
  color: var(--el-color-danger);
}

.approval-center__attendance-tag {
  display: inline-block;
  margin-left: 6px;
  padding: 0 6px;
  border-radius: 4px;
  font-size: 12px;
  line-height: 18px;
  color: var(--el-color-primary);
  background: var(--el-color-primary-light-9);
  white-space: nowrap;
}

.approval-center__wait-progress {
  margin-top: 2px;
  font-size: 12px;
  color: var(--el-text-color-secondary);
}

/* UI-7 (approval-parity-master-design-lock-20260817.md §4 UI-7): master-detail pane selection —
   a left blue border on the row currently loaded into the detail pane (Feishu-style selected
   card), scoped via `:deep` since `row-class-name` applies the class to el-table's own internal
   `<tr>`, outside this component's template. Inert unless `selectedRowId` is passed (see
   `rowClassName` above). */
:deep(.approval-center-row--selected) {
  box-shadow: inset 3px 0 0 var(--ms-color-primary);
  background-color: var(--el-color-primary-light-9);
}
</style>
