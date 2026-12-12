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
          :disabled="busy || draft !== null"
          data-testid="follow-up-export"
          @click="exportItems"
        >{{ tr('导出当前事项 CSV', 'Export current items as CSV') }}</MtButton>
      </div>
    </header>
    <p v-if="error" role="alert" class="follow-up__error">{{ error }}</p>
    <p v-if="busy && !items.length" role="status">{{ tr('正在检查权限并读取事项…', 'Checking access and loading items…') }}</p>
    <p v-else-if="loaded && !items.length">{{ tr('当前没有可访问的跟进事项。', 'There are no follow-up items you can access here.') }}</p>
    <div v-if="items.length" class="follow-up__table-wrap">
      <table>
        <thead>
          <tr>
            <th scope="col">{{ tr('来源', 'Source') }}</th>
            <th scope="col">{{ tr('状态', 'Status') }}</th>
            <th scope="col">{{ tr('负责人', 'Owner') }}</th>
            <th scope="col">{{ tr('复核意见', 'Review notes') }}</th>
            <th scope="col">{{ tr('操作', 'Actions') }}</th>
          </tr>
        </thead>
        <tbody>
          <tr v-for="item in items" :key="item.id">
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
            <td>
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
            <td>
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
            <td>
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
import { onMounted, onScopeDispose, ref, watch } from 'vue'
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
const fieldKeys = ['status', 'owner', 'note'] as const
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

async function readItems(scope: Scope) {
  const list = await loadFollowUpItems(scope)
  if (!scope.isCurrent()) return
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

function syncSession() {
  const current = readAuthSessionSignature()
  if (current === signature) return false
  signature = current
  refresh()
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

function beginEdit(item: FollowUpItem) {
  if (syncSession() || busy.value || draft.value) return
  error.value = ''
  const fields: FollowUpFields = {}
  if (item.editableFields.includes('status') && item.status !== undefined) fields.status = item.status
  if (item.editableFields.includes('owner') && item.owner !== undefined) fields.owner = item.owner
  if (item.editableFields.includes('note') && item.note !== undefined) fields.note = item.note
  if (Object.keys(fields).length) draft.value = { item, fields }
}

function cancelEdit() {
  draft.value = null
  error.value = ''
}

function revalidateDraft({ item, fields }: Draft): Draft | null {
  if (signature === 'invalid' || !item.id || !Number.isSafeInteger(item.version) || item.version < 1) return null
  const matches = items.value.filter(row => row.id === item.id)
  const current = matches[0]
  if (matches.length !== 1 || !current || current.version !== item.version || !Array.isArray(current.editableFields)) return null
  // Recheck unchanged controls, too. An editor may contain values that are no longer readable.
  for (const key of fieldKeys) {
    if (fields[key] === undefined) continue
    if (!current.editableFields.includes(key) || typeof current[key] !== 'string' || current[key] !== item[key]) return null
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
  if (syncSession() || !canExport.value || !items.value.length || draft.value || busy.value) return
  const visibleIds = new Set(items.value.map((item) => item.id))
  void run(async (scope) => {
    const fresh = await loadFollowUpItems(scope, 'export')
    if (!scope.isCurrent()) return
    if (fresh.viewId !== scope.viewId || fresh.canExport !== true || !Array.isArray(fresh.items)) throw new Error('Invalid follow-up export')
    const visible = fresh.items.filter((item) => visibleIds.has(item.id))
    const definitions = [
      { key: 'label', name: tr('来源', 'Source') },
      { key: 'status', name: tr('状态', 'Status') },
      { key: 'owner', name: tr('负责人', 'Owner') },
      { key: 'note', name: tr('复核意见', 'Review notes') },
    ] as const
    const columns = definitions.filter(({ key }) => visible.some((item) => item[key] != null))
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

watch(() => [props.sheetId, props.viewId], refresh)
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
  min-width: 0;
  flex: 1;
  overflow: auto;
  padding: var(--ms-space-4);
  color: var(--ms-text-1);
  font-size: 13px;
}
.follow-up__header, .follow-up__actions {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: var(--ms-space-2);
}
.follow-up__header { justify-content: space-between; margin-bottom: var(--ms-space-3); }
.follow-up__header h2 { margin: 0; font-size: 16px; }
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
</style>
