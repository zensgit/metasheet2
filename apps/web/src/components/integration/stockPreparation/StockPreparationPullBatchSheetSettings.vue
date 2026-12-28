<template>
  <div class="sp-batch-sheet">
    <p v-if="notice" class="sp-batch-sheet__notice" data-testid="stock-prep-pull-batch-settings-sheet-result" :data-result="notice.kind" role="status">
      {{ pick(noticeText) }}
      <code v-if="notice.kind === 'refused'" class="sp-batch-sheet__token">{{ stockPrepErrorCopyText(notice.code, isZh) }}</code>
    </p>
    <p v-if="table && rows.length === 0" class="sp-batch-sheet__hint" data-testid="stock-prep-pull-batch-settings-sheets-empty">{{ say('sheets_empty') }}</p>
    <component :is="table ? 'table' : 'div'" v-else-if="rows.length > 0" :class="{ 'sp-batch-sheet__table': table }">
      <thead v-if="table">
        <tr>
          <th v-for="cell in CELLS" :key="cell.key">{{ say(cell.column) }}</th>
        </tr>
      </thead>
      <component :is="table ? 'tbody' : 'div'" v-for="row in rows" :key="row.projectNo">
        <component
          :is="table ? 'tr' : 'dl'"
          data-testid="stock-prep-pull-batch-settings-sheet-row"
          :data-project="row.projectNo"
          :data-captured="row.captured ? 'yes' : 'no'"
          :data-registry="row.registryStatus"
        >
          <component :is="table ? 'td' : 'div'" v-for="cell in cellsOf(row)" :key="cell.key">
            <dt v-if="!table">{{ cell.setting ? pick(STOCK_PREP_PULL_BATCH_SETTING_KEY_PLAIN[cell.setting]) : say(cell.column) }}</dt>
            <component :is="table ? 'div' : 'dd'">
              <template v-if="cell.key === 'state'">
                <span class="sp-batch-sheet__lock" data-testid="stock-prep-pull-batch-settings-sheet-lock" :data-lock="lockState(row)">{{ say(lockState(row)) }}</span>
                <span v-if="row.captured === null" class="sp-batch-sheet__hint" data-testid="stock-prep-pull-batch-settings-sheet-hint">{{ say('not_captured_hint') }}</span>
                <span v-if="lockedAtText(row)" class="sp-batch-sheet__hint" data-testid="stock-prep-pull-batch-settings-sheet-locked-at">{{ lockedAtText(row) }}</span>
                <button
                  v-if="row.may.set && canSet && (table || !isOpen(row))"
                  type="button"
                  data-testid="stock-prep-project-pull-batch-settings-set"
                  :disabled="busy"
                  @click="openForm(row)"
                >
                  {{ say('sheet_edit') }}
                </button>
              </template>
              <span v-else :data-testid="`stock-prep-pull-batch-settings-sheet-${cell.key}`">{{ cellText(row, cell.key) }}</span>
              <span v-if="cell.key === 'rule' && row.captured && ruleHelp(row.captured.firstPullBatchRule)" class="sp-batch-sheet__hint" data-testid="stock-prep-pull-batch-settings-sheet-rule-help">{{ ruleHelp(row.captured.firstPullBatchRule) }}</span>
            </component>
          </component>
        </component>
        <component :is="table ? 'tr' : 'div'" v-if="form && isOpen(row)" data-testid="stock-prep-pull-batch-settings-sheet-form">
          <component :is="table ? 'td' : 'div'" :colspan="table ? CELLS.length : undefined">
            <fieldset v-for="key in SHEET_KEYS" :key="key" class="sp-batch-sheet__setting" :data-key="key">
              <legend>{{ pick(STOCK_PREP_PULL_BATCH_SETTING_KEY_PLAIN[key]) }}</legend>
              <label v-for="value in SETTING_VALUES[key]" :key="value" class="sp-batch-sheet__option" data-testid="stock-prep-pull-batch-settings-sheet-option" :data-key="key" :data-value="value">
                <input
                  type="radio"
                  :name="`stock-prep-pull-batch-sheet-${key}`"
                  :value="value"
                  :checked="form.draft[key] === value"
                  :disabled="busy"
                  @change="form = { ...form, draft: { ...form.draft, [key]: value } }"
                >
                <span>{{ pick(stockPrepPullBatchSettingValuePlain(key, value)) }}</span>
                <span v-if="key === 'firstPullBatchRule' && ruleHelp(value)" class="sp-batch-sheet__hint" data-testid="stock-prep-pull-batch-settings-sheet-rule-help" :data-value="value">{{ ruleHelp(value) }}</span>
              </label>
            </fieldset>
            <label class="sp-batch-sheet__confirm">
              <span>{{ pick(stockPrepPullBatchConfirmPrompt(row.projectNo)) }}</span>
              <input v-model="typed" type="text" autocomplete="off" data-testid="stock-prep-pull-batch-settings-sheet-input" :disabled="busy">
            </label>
            <button
              type="button"
              data-testid="stock-prep-pull-batch-settings-sheet-save"
              :disabled="busy || Object.keys(patch).length === 0 || !typedMatches"
              @click="save"
            >
              {{ say('sheet_save') }}
            </button>
            <button type="button" data-testid="stock-prep-pull-batch-settings-sheet-cancel" :disabled="busy" @click="closeForm">{{ say('cancel') }}</button>
          </component>
        </component>
      </component>
    </component>
  </div>
</template>

<script setup lang="ts">
// The batch settings a project sheet recorded, and the one edit of them: the workbench lists every sheet as a table, a
// sheet's own 「表设置」 shows just itself. The caller owns the read (rows, help) and answers `reread` after each attempt.
// An open form belongs to the scope and session it was opened under; `isCurrent` adds what else the caller is bound to.
import { computed, onBeforeUnmount, ref, watch } from 'vue'
import { useAuth } from '../../../composables/useAuth'
import { onAuthSessionSwitch } from '../../../composables/authPrincipal'
import type { IntegrationScope } from '../../../services/integration/workbench'
import { grantedStockPrepCapabilities } from '../../../services/integration/stockPreparation/workbenchAccess'
import { stockPrepProjectNumbersMatch } from '../../../services/integration/stockPreparation/projectTarget'
import {
  STOCK_PREP_PULL_BATCH_CONFIG_LOCKED_CODE,
  STOCK_PREP_PULL_BATCH_NOT_CAPTURED_CODE,
  STOCK_PREP_PULL_BATCH_SETTING_VALUES,
  STOCK_PREP_PULL_BATCH_SHEET_SETTING_KEYS,
  STOCK_PREP_PULL_BATCH_VERSION_CONFLICT_CODE,
  changedPullBatchSettingsPatch,
  pullBatchWriteContextIsCurrent,
  readPullBatchWriteContext,
  setStockPreparationProjectPullBatchSettings,
  type StockPrepPullBatchHelp,
  type StockPrepPullBatchSettingKey,
  type StockPrepPullBatchSheetRow,
  type StockPrepPullBatchSheetSettingKey,
  type StockPrepPullBatchWriteContext,
  type StockPreparationPullBatchSettingsApi,
} from '../../../services/integration/stockPreparation/pullBatchSettings'
import {
  STOCK_PREP_PULL_BATCH_SETTING_KEY_PLAIN,
  stockPrepErrorCopyText,
  stockPrepErrorPlain,
  stockPrepPullBatchConfirmPrompt,
  stockPrepPullBatchLockedAtText,
  stockPrepPullBatchLockedKeysText,
  stockPrepPullBatchSettingValuePlain,
  stockPrepPullBatchSettingsPlain,
  type StockPrepPlainText,
} from '../../../services/integration/stockPreparation/plainLanguage'
import { useWorkbenchDraft } from './workbenchDrafts'

const props = defineProps<{
  rows: readonly StockPrepPullBatchSheetRow[]
  scope: IntegrationScope
  api: StockPreparationPullBatchSettingsApi
  reread: () => Promise<void>
  isZh: boolean
  /** Every sheet, one line each; without it one sheet's settings are laid out on their own. */
  table?: boolean
  /** The server's rule sentences; shown here when given. */
  help?: StockPrepPullBatchHelp
  disabled?: boolean
  isCurrent?: () => boolean
}>()
const emit = defineEmits<{ (e: 'saving', value: boolean): void }>()

type CellKey = 'project' | 'rule' | 'format' | 'locale' | 'placement' | 'landing' | 'state'
const CELLS: ReadonlyArray<{ key: CellKey; column: string; setting?: StockPrepPullBatchSettingKey }> = [
  { key: 'project', column: 'col_projectNo' },
  { key: 'rule', column: 'col_rule', setting: 'firstPullBatchRule' },
  { key: 'format', column: 'col_format', setting: 'labelFormat' },
  { key: 'locale', column: 'col_locale' },
  { key: 'placement', column: 'col_placement', setting: 'placement' },
  { key: 'landing', column: 'col_landing', setting: 'landing' },
  { key: 'state', column: 'col_state' },
]
const SHEET_KEYS = STOCK_PREP_PULL_BATCH_SHEET_SETTING_KEYS
const SETTING_VALUES = STOCK_PREP_PULL_BATCH_SETTING_VALUES

function pick(text: StockPrepPlainText | null | undefined): string {
  if (!text) return ''
  return props.isZh ? text.zh : text.en
}
function say(id: string): string {
  return pick(stockPrepPullBatchSettingsPlain(id))
}
function ruleHelp(value: string): string {
  const entry = props.help?.firstPullBatchRule[value]
  if (!entry) return ''
  return props.isZh ? entry['zh-CN'] : entry.en
}

const auth = useAuth()
const canSet = computed<boolean>(() => grantedStockPrepCapabilities(auth.getAccessSnapshot()).includes('projectTarget.pullBatchSettingsSet'))

function cellText(row: StockPrepPullBatchSheetRow, key: CellKey): string {
  if (key === 'project') return row.projectNo
  if (!row.captured) return '—'
  if (key === 'rule') return pick(stockPrepPullBatchSettingValuePlain('firstPullBatchRule', row.captured.firstPullBatchRule))
  if (key === 'format') return pick(stockPrepPullBatchSettingValuePlain('labelFormat', row.captured.labelFormat))
  if (key === 'locale') return say(row.labelLocale === 'en' ? 'locale_en' : 'locale_zh')
  if (key !== 'landing' && key !== 'placement') return ''
  const value = row.captured[key]
  return value === null ? say('not_applied') : `${pick(stockPrepPullBatchSettingValuePlain(key, value))} · ${say('applied')}`
}

function lockState(row: StockPrepPullBatchSheetRow): 'archived' | 'not_captured' | 'locked' | 'unlocked' {
  if (row.registryStatus === 'archived') return 'archived'
  if (!row.captured || !row.locks) return 'not_captured'
  return row.locks.firstPullBatchRule ? 'locked' : 'unlocked'
}

function lockedAtText(row: StockPrepPullBatchSheetRow): string {
  if (!row.locks || !row.locks.firstPullBatchRule) return ''
  return pick(stockPrepPullBatchLockedAtText(row.lockedAt))
}

// ── the edit ────────────────────────────────────────────────────────────────────────────────────────────────────

interface SheetForm {
  readonly projectNo: string
  readonly sheetId: string
  readonly version: number
  readonly captured: Record<string, string>
  readonly context: StockPrepPullBatchWriteContext
  draft: Record<string, string>
}
type SheetNotice =
  | { kind: 'saved' | 'unchanged' | 'mismatch' | 'not_captured' | 'conflict' | 'not_permitted' | 'archived' }
  | { kind: 'locked'; keys: StockPrepPullBatchSheetSettingKey[] }
  | { kind: 'refused'; code: string | null }

const form = ref<SheetForm | null>(null)
const typed = ref('')
const notice = ref<SheetNotice | null>(null)
const saving = ref(false)
const busy = computed(() => saving.value || props.disabled === true)
let mounted = true

const patch = computed(() => (form.value ? changedPullBatchSettingsPatch(form.value.captured, form.value.draft, SHEET_KEYS) : {}))
useWorkbenchDraft(() => Object.keys(patch.value).length > 0)
const typedMatches = computed<boolean>(() => form.value !== null && stockPrepProjectNumbersMatch(form.value.projectNo, typed.value))

function isOpen(row: StockPrepPullBatchSheetRow): boolean {
  return form.value !== null && form.value.projectNo === row.projectNo && form.value.sheetId === row.sheetId
}
/** One sheet on its own leaves out its project (the caller's heading has it) and what the open form already asks. */
function cellsOf(row: StockPrepPullBatchSheetRow) {
  if (props.table) return CELLS
  return CELLS.filter((cell) => cell.key === 'state'
    || (cell.setting && !(isOpen(row) && (SHEET_KEYS as readonly string[]).includes(cell.setting))))
}
function closeForm(): void {
  form.value = null
  typed.value = ''
}
function drop(): void {
  closeForm()
  notice.value = null
}
function openForm(row: StockPrepPullBatchSheetRow): void {
  if (!row.may.set || !row.captured || row.version === null || !canSet.value) return
  const captured = { firstPullBatchRule: row.captured.firstPullBatchRule, labelFormat: row.captured.labelFormat }
  form.value = {
    projectNo: row.projectNo, sheetId: row.sheetId, version: row.version, captured,
    context: readPullBatchWriteContext(props.scope), draft: { ...captured },
  }
  typed.value = ''
  notice.value = null
}

watch([() => props.scope.tenantId, () => props.scope.workspaceId], drop)
const stopSessionSwitch = onAuthSessionSwitch(drop)
onBeforeUnmount(() => {
  mounted = false
  stopSessionSwitch()
  // A failed re-read can remove this component mid-save; nothing it emits later would reach the caller.
  if (saving.value) emit('saving', false)
})

function stillMine(context: StockPrepPullBatchWriteContext): boolean {
  return mounted && pullBatchWriteContextIsCurrent(context, props.scope) && props.isCurrent?.() !== false
}

async function save(): Promise<void> {
  const own = form.value
  if (!own || busy.value) return
  // The click counts only for what the form was opened under; otherwise it is a cancel.
  if (!stillMine(own.context)) {
    closeForm()
    return
  }
  saving.value = true
  emit('saving', true)
  try {
    const outcome = await setStockPreparationProjectPullBatchSettings(
      { api: props.api, canSet: canSet.value },
      own.projectNo,
      typed.value,
      own.version,
      patch.value,
    )
    // An answer for a sheet, scope or session this page has left is not painted.
    if (!stillMine(own.context)) return
    if (outcome.kind === 'mismatch') {
      notice.value = { kind: 'mismatch' }
      return
    }
    closeForm()
    if (outcome.kind === 'done') {
      notice.value = { kind: outcome.result.written ? 'saved' : 'unchanged' }
    } else if (outcome.kind === 'not_permitted') {
      notice.value = { kind: 'not_permitted' }
    } else if (outcome.code === STOCK_PREP_PULL_BATCH_CONFIG_LOCKED_CODE) {
      notice.value = { kind: 'locked', keys: outcome.locked }
    } else if (outcome.code === STOCK_PREP_PULL_BATCH_NOT_CAPTURED_CODE) {
      notice.value = { kind: 'not_captured' }
    } else if (outcome.code === STOCK_PREP_PULL_BATCH_VERSION_CONFLICT_CODE) {
      notice.value = { kind: 'conflict' }
    } else if (outcome.code === 'STOCK_PREPARATION_PROJECT_ARCHIVED') {
      notice.value = { kind: 'archived' }
    } else {
      notice.value = { kind: 'refused', code: outcome.code }
    }
    // What the server holds now may differ from what this page showed: read it again.
    await props.reread()
  } finally {
    saving.value = false
    emit('saving', false)
  }
}

const noticeText = computed<StockPrepPlainText>(() => {
  const current = notice.value
  if (!current) return { zh: '', en: '' }
  switch (current.kind) {
    case 'saved': return stockPrepPullBatchSettingsPlain('sheet_saved')
    case 'unchanged': return stockPrepPullBatchSettingsPlain('unchanged')
    case 'mismatch': return stockPrepPullBatchSettingsPlain('sheet_mismatch')
    case 'not_captured': return stockPrepPullBatchSettingsPlain('sheet_not_captured')
    case 'conflict': return stockPrepPullBatchSettingsPlain('version_conflict')
    case 'not_permitted': return stockPrepPullBatchSettingsPlain('not_permitted')
    case 'locked': return stockPrepPullBatchLockedKeysText(current.keys.length > 0 ? current.keys : SHEET_KEYS)
    case 'archived': return stockPrepErrorPlain('STOCK_PREPARATION_PROJECT_ARCHIVED')
    default: return stockPrepErrorPlain(current.code ?? 'UNKNOWN')
  }
})
</script>

<style scoped>
.sp-batch-sheet__hint { display: block; margin-top: 2px; color: #4b5563; font-size: 13px; }
.sp-batch-sheet__setting { border: 1px solid #e5e7eb; border-radius: 6px; margin: 8px 0; padding: 6px 10px; }
.sp-batch-sheet__option { display: block; margin: 4px 0; }
.sp-batch-sheet__option .sp-batch-sheet__hint { margin-left: 22px; }
.sp-batch-sheet__table { width: 100%; border-collapse: collapse; font-size: 13px; }
.sp-batch-sheet__table th,
.sp-batch-sheet__table td { border-bottom: 1px solid #e5e7eb; padding: 4px 6px; text-align: left; vertical-align: top; }
.sp-batch-sheet__lock { display: block; }
.sp-batch-sheet__confirm { display: block; margin: 6px 0; }
.sp-batch-sheet__token { margin-left: 6px; font-size: 12px; }
.sp-batch-sheet button + button { margin-left: 8px; }
.sp-batch-sheet dl { margin: 0; }
.sp-batch-sheet dl > div { display: grid; grid-template-columns: 9.5rem 1fr; gap: .75rem; padding: 8px 0; border-bottom: 1px solid #e5e7eb; }
.sp-batch-sheet dt { color: #4b5563; }
.sp-batch-sheet dd { margin: 0; }
.sp-batch-sheet dd button { margin-top: 6px; }
@media (max-width: 480px) {
  .sp-batch-sheet dl > div { grid-template-columns: 1fr; gap: 2px; }
}
</style>
