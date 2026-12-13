<template>
  <section class="follow-up" :aria-label="tr('跟进事项', 'Follow-up items')" :aria-busy="busy" data-testid="assistant-follow-up">
    <header class="follow-up__header">
      <h2>{{ tr('跟进事项', 'Follow-up items') }}</h2>
      <div class="follow-up__actions">
        <MtButton size="sm" :disabled="busy || draft !== null" data-testid="follow-up-refresh" @click="reload">
          {{ tr('刷新事项', 'Refresh items') }}
        </MtButton>
        <MtButton
          v-if="canExport && items.length"
          size="sm"
          :disabled="busy || draft !== null || !visibleItems.length"
          data-testid="follow-up-export"
          @click="exportItems"
        >{{ tr('导出当前事项 CSV', 'Export current items as CSV') }}</MtButton>
      </div>
    </header>
    <div v-if="filters.length > 1 || filterUnavailable" class="follow-up__filters" role="group" :aria-label="tr('筛选跟进事项', 'Filter follow-up items')">
      <MtButton
        v-for="filter in filters"
        :key="filter.key"
        size="sm"
        :variant="selected === filter.key ? 'primary' : 'ghost'"
        :aria-pressed="selected === filter.key"
        :disabled="busy || draft !== null"
        :data-testid="`follow-up-filter-${filter.key}`"
        @click="selectFilter(filter.key)"
      >
        {{ filter.name }} <span class="follow-up__count" :class="{ 'is-late': filter.key === 'overdue' && filter.count && selected !== filter.key }">{{ filter.count }}</span>
      </MtButton>
      <span v-if="hasDueDates" class="follow-up__day">
        {{ tr('今天', 'Today') }} {{ today }} · {{ businessTimezoneLabel(getBusinessTimezone(), isZh) }}
      </span>
    </div>
    <p v-if="error" role="alert" class="follow-up__error">{{ error }}</p>
    <p v-if="busy && !items.length" role="status">{{ tr('正在检查权限并读取事项…', 'Checking access and loading items…') }}</p>
    <p v-else-if="loaded && !items.length">{{ tr('当前没有可访问的跟进事项。', 'There are no follow-up items you can access here.') }}</p>
    <p v-else-if="filterUnavailable" role="status">
      {{ tr('当前筛选所需的字段已不可见。请选择其他范围。', 'This filter needs fields that are no longer visible. Choose another filter.') }}
    </p>
    <p v-else-if="loaded && !visibleItems.length" role="status">
      {{ tr('当前筛选下没有事项。', 'No items match this filter.') }}
    </p>
    <div v-if="visibleItems.length" class="follow-up__table-wrap">
      <table>
        <thead>
          <tr>
            <th scope="col">{{ tr('来源', 'Source') }}</th>
            <th scope="col">{{ tr('状态', 'Status') }}</th>
            <th scope="col">{{ tr('负责人', 'Owner') }}</th>
            <th scope="col">{{ tr('复核意见', 'Review notes') }}</th>
            <th v-if="hasDueDates" scope="col">{{ tr('跟进截止日', 'Follow-up due date') }}</th>
            <th scope="col">{{ tr('操作', 'Actions') }}</th>
          </tr>
        </thead>
        <tbody>
          <tr v-for="item in visibleItems" :key="item.id">
            <td class="follow-up__source">
              <span v-if="item.label">{{ item.label }}</span>
              <MtButton
                size="sm"
                variant="plain"
                :disabled="busy || draft !== null"
                data-testid="follow-up-source"
                @click="openEvidence(item)"
              >{{ tr('查看来源记录', 'Open source record') }}</MtButton>
            </td>
            <td :data-column="tr('状态', 'Status')">
              <select
                v-if="draft?.item.id === item.id && draft.fields.status !== undefined"
                v-model="draft.fields.status"
                :aria-label="tr('状态', 'Status')"
                :disabled="busy"
                data-testid="follow-up-status"
              >
                <option v-for="status in followUpStatuses" :key="status" :value="status">{{ statusLabel(status) }}</option>
              </select>
              <span v-else>{{ item.status ? statusLabel(item.status) : '—' }}</span>
            </td>
            <td :data-column="tr('负责人', 'Owner')">
              <input
                v-if="draft?.item.id === item.id && draft.fields.owner !== undefined"
                v-model="draft.fields.owner"
                :aria-label="tr('负责人', 'Owner')"
                :disabled="busy"
                :maxlength="ownerLimit"
                data-testid="follow-up-owner"
              >
              <span v-else>{{ item.owner === undefined ? '—' : item.owner }}</span>
            </td>
            <td :data-column="tr('复核意见', 'Review notes')">
              <textarea
                v-if="draft?.item.id === item.id && draft.fields.note !== undefined"
                v-model="draft.fields.note"
                :aria-label="tr('复核意见', 'Review notes')"
                :disabled="busy"
                :maxlength="noteLimit"
                rows="2"
                data-testid="follow-up-note"
              />
              <span v-else class="follow-up__note">{{ item.note === undefined ? '—' : item.note }}</span>
            </td>
            <td v-if="hasDueDates" class="follow-up__date" :data-column="tr('跟进截止日', 'Follow-up due date')">
              <template v-if="draft?.item.id === item.id && draft.fields.dueDate !== undefined">
                <input
                  ref="dateInputs"
                  type="date"
                  min="0001-01-01"
                  max="9999-12-31"
                  :value="draft.fields.dueDate ?? ''"
                  :aria-label="tr('跟进截止日', 'Follow-up due date')"
                  :disabled="busy"
                  data-testid="follow-up-due-date"
                  @input="changeDueDate"
                >
                <MtButton
                  v-if="draft.fields.dueDate"
                  size="sm"
                  :disabled="busy"
                  data-testid="follow-up-clear-date"
                  @click="draft.fields.dueDate = null"
                >{{ tr('清除日期', 'Clear date') }}</MtButton>
              </template>
              <template v-else>
                <time v-if="item.dueDate" :datetime="item.dueDate">{{ item.dueDate }}</time>
                <span v-else>{{ item.dueDate === null ? tr('未设置', 'Unset') : '—' }}</span>
                <span v-if="followUpReminder(item, today) === 'overdue'" class="follow-up__badge is-late" data-testid="follow-up-overdue">
                  {{ tr('已逾期', 'Overdue') }}
                </span>
                <span v-else-if="followUpReminder(item, today) === 'today'" class="follow-up__badge" data-testid="follow-up-today">
                  {{ tr('今日到期', 'Due today') }}
                </span>
              </template>
            </td>
            <td>
              <div v-if="draft?.item.id === item.id" class="follow-up__actions">
                <MtButton size="sm" variant="primary" :disabled="busy" data-testid="follow-up-save" @click="saveChanges">
                  {{ tr('保存', 'Save') }}
                </MtButton>
                <MtButton size="sm" :disabled="busy" data-testid="follow-up-cancel" @click="cancelEdit">
                  {{ tr('取消', 'Cancel') }}
                </MtButton>
              </div>
              <MtButton
                v-else-if="item.editableFields.length"
                size="sm"
                :disabled="busy || draft !== null"
                data-testid="follow-up-edit"
                @click="beginEdit(item)"
              >{{ tr('编辑事项', 'Edit item') }}</MtButton>
            </td>
          </tr>
        </tbody>
      </table>
    </div>
  </section>
</template>

<script setup lang="ts">
import { computed, onMounted, onScopeDispose, ref, watch } from 'vue'
import { onAuthSessionSwitch, readAuthSessionSignature } from '../../composables/authPrincipal'
import { sanitizeCsvRow } from '../../utils/csvFormulaCell'
import {
  followUpStatuses,
  loadFollowUpItems,
  loadFollowUpSource,
  updateFollowUpItem,
  type FollowUpFields,
  type FollowUpItem,
  type FollowUpSource,
  type FollowUpStatus,
} from '../api/businessAssistantFollowUp'
import { MtButton } from '../ui'
import { useBusinessToday } from '../composables/useBusinessToday'
import { businessTimezoneLabel, getBusinessTimezone } from '../utils/business-timezone'
import { followUpFilterLabels, type FollowUpPanel, type FollowUpRead } from '../utils/follow-up-conversation'
import { followUpReminder, matchesFollowUpFilter, type FollowUpFilter } from '../utils/follow-up-reminders'

const props = defineProps<{
  sheetId: string
  viewId: string
  isZh: boolean
  openSource: (source: FollowUpSource) => Promise<void>
  download: (blob: Blob, filename: string) => void
}>()

type Scope = Parameters<typeof loadFollowUpItems>[0]
type Draft = { item: FollowUpItem; fields: FollowUpFields }
const items = ref<FollowUpItem[]>([])
const canExport = ref(false)
const loaded = ref(false)
const busy = ref(false)
const error = ref('')
const draft = ref<Draft | null>(null)
const ownerLimit = 100
const noteLimit = 2000
const fieldKeys = ['status', 'owner', 'note', 'dueDate'] as const
const dateInputs = ref<HTMLInputElement[]>([])
const today = useBusinessToday()
const selected = ref<FollowUpFilter>('all')
const hasDueDates = computed(() => items.value.some(item => item.dueDate !== undefined))
const filters = computed(() => {
  const choices: FollowUpFilter[] = ['all']
  if (items.value.some(item => item.status !== undefined)) {
    choices.push('open')
  }
  if (items.value.some(item => item.status !== undefined && item.dueDate !== undefined)) {
    choices.push('overdue', 'today', 'undated')
  }
  return choices.map(key => ({
    key,
    name: followUpFilterLabels[key][props.isZh ? 0 : 1],
    count: items.value.filter(item => matchesFollowUpFilter(item, key, today.value)).length,
  }))
})
// Never widen the current selection on an empty or newly restricted projection.
const filterUnavailable = computed(() => items.value.length > 0 && !filters.value.some(option => option.key === selected.value))
const visibleItems = computed(() => filterUnavailable.value ? [] : items.value.filter(item =>
  item.id === draft.value?.item.id || matchesFollowUpFilter(item, selected.value, today.value),
))
const summary = computed<FollowUpPanel['summary']>(() => {
  if (!loaded.value || busy.value || draft.value || !items.value.length || filterUnavailable.value) return null
  return {
    count: visibleItems.value.length,
    rows: visibleItems.value.slice(0, 5).map(({ label, owner, dueDate }) => ({ label, owner, dueDate })),
  }
})
const statusLabels: Record<FollowUpStatus, string> = {
  待处理: 'Pending',
  跟进中: 'In progress',
  已完成: 'Completed',
}

let alive = true
let generation = 0
let signature = readAuthSessionSignature()

function tr(zh: string, en: string): string { return props.isZh ? zh : en }
function statusLabel(status: FollowUpStatus): string { return props.isZh ? status : statusLabels[status] }

function clearItems() {
  items.value = []
  draft.value = null
  canExport.value = false
  loaded.value = false
}

function captureScope(revision: number): Scope {
  const sheetId = props.sheetId
  const viewId = props.viewId
  const session = signature
  return {
    sheetId,
    viewId,
    isCurrent: () => alive && revision === generation && session === readAuthSessionSignature()
      && sheetId === props.sheetId && viewId === props.viewId,
  }
}

async function readItems(scope: Scope, accept?: () => boolean) {
  const list = await loadFollowUpItems(scope)
  if (!scope.isCurrent() || (accept && !accept())) return
  if (list.viewId !== scope.viewId || !Array.isArray(list.items)) throw new Error('Invalid follow-up list')
  items.value = list.items
  draft.value = null
  canExport.value = list.canExport === true
  loaded.value = true
}

function refresh() {
  const revision = ++generation
  error.value = ''
  clearItems()
  busy.value = false
  void run(readItems, revision)
}

function changeContext() {
  selected.value = 'all'
  refresh()
}

function syncSession() {
  const current = readAuthSessionSignature()
  if (current === signature) return false
  signature = current
  changeContext()
  return true
}

async function run(action: (scope: Scope) => Promise<void>, revision = generation) {
  const scope = captureScope(revision)
  if (!scope.sheetId || !scope.viewId || !scope.isCurrent() || busy.value) return
  error.value = ''
  busy.value = true
  try {
    await action(scope)
  } catch (cause) {
    if (!scope.isCurrent()) return
    clearItems()
    const failure = cause as { code?: string } | null
    if (failure?.code === 'VERSION_CONFLICT') {
      try {
        await readItems(scope)
      } catch {
        // The next explicit refresh uses the same current-scope read.
      }
      if (scope.isCurrent()) {
        error.value = loaded.value
          ? tr('该事项已更新，请查看最新内容后重新编辑。', 'This item changed. Review the latest version before editing again.')
          : tr('该事项已更新，请刷新后重试。', 'This item changed. Refresh the list and try again.')
      }
    } else {
      error.value = tr('当前无法访问跟进事项。请刷新后重试。', 'Follow-up items are unavailable. Refresh and try again.')
    }
  } finally {
    if (scope.isCurrent()) busy.value = false
  }
}

function reload() {
  if (syncSession() || busy.value || draft.value) return
  refresh()
}

function selectFilter(filter: FollowUpFilter) {
  if (syncSession() || busy.value || draft.value) return
  selected.value = filter
}

async function queryFollowUps(filter: FollowUpFilter, isCurrent: () => boolean): Promise<FollowUpRead> {
  if (!isCurrent() || syncSession()) return 'unavailable'
  if (draft.value) return 'editing'
  if (busy.value) return 'busy'
  let outcome: FollowUpRead = 'unavailable'
  await run(async scope => {
    // Use the same fresh projection as a table refresh. A closed assistant cannot change the filter.
    await readItems(scope, isCurrent)
    if (!scope.isCurrent() || !isCurrent()) return
    if (!items.value.length) outcome = 'empty'
    else if (!filters.value.some(option => option.key === filter)) outcome = 'missing'
    else {
      selected.value = filter
      outcome = 'ready'
    }
  })
  return outcome
}

defineExpose({ selected, summary, queryFollowUps })

function changeDueDate(event: Event) {
  if (!draft.value || draft.value.fields.dueDate === undefined) return
  const input = event.target as HTMLInputElement
  if (input.validity.valid) draft.value.fields.dueDate = input.value || null
}

function beginEdit(item: FollowUpItem) {
  if (syncSession() || busy.value || draft.value) return
  error.value = ''
  const fields: FollowUpFields = {}
  if (item.editableFields.includes('status') && item.status !== undefined) fields.status = item.status
  if (item.editableFields.includes('owner') && item.owner !== undefined) fields.owner = item.owner
  if (item.editableFields.includes('note') && item.note !== undefined) fields.note = item.note
  if (item.editableFields.includes('dueDate') && item.dueDate !== undefined) fields.dueDate = item.dueDate
  if (Object.keys(fields).length) draft.value = { item, fields }
}

function cancelEdit() {
  draft.value = null
  error.value = ''
}

function revalidateDraft({ item, fields }: Draft): Draft | null {
  if (filterUnavailable.value) return null
  if (signature === 'invalid' || !item.id || !Number.isSafeInteger(item.version) || item.version < 1) return null
  const matches = items.value.filter(row => row.id === item.id)
  const current = matches[0]
  if (matches.length !== 1 || !current || current.version !== item.version || !Array.isArray(current.editableFields)) return null
  // Recheck unchanged controls, too. An editor may contain values that are no longer readable.
  for (const key of fieldKeys) {
    if (fields[key] === undefined) continue
    const readable = typeof current[key] === 'string' || (key === 'dueDate' && current[key] === null)
    if (!current.editableFields.includes(key) || !readable || current[key] !== item[key]) return null
  }
  return { item: current, fields }
}

async function saveAndReload(scope: Scope, editing: Draft, changed: FollowUpFields) {
  const { item } = editing
  let outcome: 'saved' | 'interrupted' | 'unknown' = 'unknown'
  try {
    const receipt = await updateFollowUpItem(scope, item, changed)
    if (receipt?.id === item.id && receipt.version === item.version + 1) outcome = 'saved'
  } catch (cause) {
    const failure = cause as { status?: number; code?: string } | null
    const status = failure?.status
    if (failure?.code === 'VERSION_CONFLICT' || (status !== undefined && status >= 400 && status < 500)) throw cause
    // apiFetch marks transport failures (including connection resets) with status 0.
    if (status === 0 || (status === undefined && cause instanceof TypeError)) outcome = 'interrupted'
  }
  if (!scope.isCurrent()) return
  clearItems()
  try {
    await readItems(scope)
  } catch {
    if (!scope.isCurrent()) return
    error.value = outcome === 'saved'
      ? tr('更改已保存，但列表刷新失败。请刷新查看，无需再次保存。', 'Changes saved. The list could not be refreshed. Refresh to view your changes without saving again.')
      : tr('无法确认保存结果。请先刷新列表，核对最新内容。', 'Could not confirm the save. Refresh the list and check the latest changes first.')
    return
  }
  if (!scope.isCurrent() || outcome === 'saved') return

  // The server may have committed the write even if its response was lost. Never replay it.
  draft.value = outcome === 'interrupted' ? revalidateDraft(editing) : null
  error.value = draft.value
    ? tr('未收到保存确认。刷新时事项版本未变，已保留输入。请核对后再决定是否保存。', 'No save confirmation received. The version was unchanged on refresh. Review your edits before deciding whether to save again.')
    : tr('无法确认保存结果。列表已刷新，请先核对最新内容。', 'Could not confirm the save. Check the refreshed list before making further changes.')
}

function saveChanges() {
  if (syncSession() || !draft.value || busy.value) return
  if (dateInputs.value.some(input => !input.reportValidity())) return
  const editing = draft.value
  const { item, fields } = editing
  const changed = Object.fromEntries(fieldKeys
    .filter((key) => fields[key] !== undefined && fields[key] !== item[key])
    .map((key) => [key, fields[key]]))
  if (!Object.keys(changed).length) {
    cancelEdit()
    return
  }
  void run(scope => saveAndReload(scope, editing, changed))
}

function openEvidence(item: FollowUpItem) {
  if (syncSession() || draft.value || busy.value) return
  void run(async (scope) => {
    const source = await loadFollowUpSource(scope, item.id)
    if (!scope.isCurrent()) return
    if (!source.baseId || !source.sheetId || !source.viewId || !source.recordId) throw new Error('Invalid source locator')
    await props.openSource(source)
  })
}

function exportItems() {
  if (syncSession() || !canExport.value || !visibleItems.value.length || draft.value || busy.value) return
  const visibleIds = new Set(visibleItems.value.map(item => item.id))
  void run(async (scope) => {
    const fresh = await loadFollowUpItems(scope, 'export')
    if (!scope.isCurrent()) return
    if (fresh.viewId !== scope.viewId || fresh.canExport !== true || !Array.isArray(fresh.items)) throw new Error('Invalid follow-up export')
    const visible = fresh.items.filter(item =>
      visibleIds.has(item.id) && matchesFollowUpFilter(item, selected.value, today.value),
    )
    const definitions = [
      { key: 'label', name: tr('来源', 'Source') },
      { key: 'status', name: tr('状态', 'Status') },
      { key: 'owner', name: tr('负责人', 'Owner') },
      { key: 'note', name: tr('复核意见', 'Review notes') },
      { key: 'dueDate', name: tr('跟进截止日', 'Follow-up due date') },
    ] as const
    const columns = definitions.filter(({ key }) => visible.some(item =>
      key === 'dueDate' ? item.dueDate !== undefined : item[key] != null,
    ))
    if (columns.length) {
      const lines = [
        sanitizeCsvRow(columns.map(({ name }) => name)),
        ...visible.map((item) => sanitizeCsvRow(columns.map(({ key }) => (
          key === 'status' && item.status ? statusLabel(item.status) : item[key]
        )))),
      ]
      const blob = new Blob(['\ufeff', lines.join('\r\n'), '\r\n'], { type: 'text/csv;charset=utf-8' })
      props.download(blob, tr('跟进事项.csv', 'follow-up-items.csv'))
    } else {
      error.value = tr('当前没有可导出的事项。', 'There are no current items available to export.')
    }
    // Re-project the displayed items under ordinary view access after the export-specific authorization.
    const exportNotice = error.value
    clearItems()
    await readItems(scope)
    if (scope.isCurrent()) error.value = exportNotice
  })
}

function checkOnFocus() {
  if (!syncSession() && !busy.value && !draft.value) refresh()
}

watch(() => [props.sheetId, props.viewId], changeContext)
const unsubscribe = onAuthSessionSwitch(syncSession)
onMounted(() => {
  window.addEventListener('storage', syncSession)
  window.addEventListener('focus', checkOnFocus)
  refresh()
})
onScopeDispose(() => {
  alive = false
  unsubscribe()
  window.removeEventListener('storage', syncSession)
  window.removeEventListener('focus', checkOnFocus)
})
</script>

<style scoped>
.follow-up {
  container-type: inline-size;
  min-width: 0;
  flex: 1;
  overflow: auto;
  padding: var(--ms-space-4);
  color: var(--ms-text-1);
  font-size: 13px;
}
.follow-up__header, .follow-up__actions, .follow-up__filters {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: var(--ms-space-2);
}
.follow-up__header { justify-content: space-between; margin-bottom: var(--ms-space-3); }
.follow-up__header h2 { margin: 0; font-size: 16px; }
.follow-up__filters { margin-bottom: var(--ms-space-3); }
.follow-up__count { margin-left: var(--ms-space-1); font-variant-numeric: tabular-nums; font-weight: 600; }
.follow-up__day { margin-left: auto; color: var(--ms-text-2); font-size: 12px; }
.follow-up__date { min-width: 110px; font-variant-numeric: tabular-nums; }
.follow-up__date time { white-space: nowrap; }
.follow-up__date input[type="date"] { display: block; min-width: 145px; }
.follow-up__badge {
  display: block;
  margin-top: var(--ms-space-1);
  color: var(--ms-color-primary);
  font-size: 12px;
  font-weight: 600;
}
.follow-up .is-late { color: var(--ms-color-danger); }
.follow-up__error { color: var(--ms-color-danger); }
.follow-up__table-wrap { overflow-x: auto; }
.follow-up table { width: 100%; border-collapse: collapse; }
.follow-up th, .follow-up td {
  padding: var(--ms-space-2);
  text-align: left;
  vertical-align: top;
  border-bottom: 1px solid var(--ms-border-light);
}
.follow-up th { font-weight: 600; background: var(--ms-bg-page); }
.follow-up td { overflow-wrap: anywhere; }
.follow-up__source { min-width: 120px; }
.follow-up__source span { display: block; margin-bottom: var(--ms-space-1); }
.follow-up__note { white-space: pre-wrap; }
.follow-up select, .follow-up input, .follow-up textarea {
  box-sizing: border-box;
  min-width: 0;
  max-width: 100%;
  padding: var(--ms-space-2);
  border: 1px solid var(--ms-border);
  border-radius: var(--ms-radius-sm);
  color: var(--ms-text-1);
  background: var(--ms-bg-card);
  font: inherit;
}
/* Keep both the reminder and its action in reach when the assistant occupies a narrow pane. */
@container (max-width: 640px) {
  .follow-up__day { flex-basis: 100%; }
  .follow-up table, .follow-up tbody, .follow-up tr { display: block; }
  .follow-up thead { position: absolute; width: 1px; height: 1px; overflow: hidden; clip-path: inset(50%); }
  .follow-up tbody tr {
    border: 1px solid var(--ms-border-light);
    border-radius: var(--ms-radius-sm);
    margin-bottom: var(--ms-space-3);
    overflow: hidden;
  }
  .follow-up td {
    display: flex;
    align-items: baseline;
    flex-wrap: wrap;
    gap: var(--ms-space-2);
    padding: var(--ms-space-2) var(--ms-space-3);
    border-bottom: 0;
  }
  .follow-up td[data-column]::before {
    content: attr(data-column);
    flex: 0 0 6em;
    color: var(--ms-text-2);
  }
  .follow-up td > :is(span, input, textarea) { min-width: 0; flex: 1 1 8em; }
  .follow-up td.follow-up__source { align-items: center; background: var(--ms-bg-page); }
  .follow-up__source span { margin-bottom: 0; font-weight: 600; }
  .follow-up td > span.follow-up__badge { flex-basis: auto; margin-top: 0; }
  .follow-up td:last-child { justify-content: flex-end; }
}
</style>
