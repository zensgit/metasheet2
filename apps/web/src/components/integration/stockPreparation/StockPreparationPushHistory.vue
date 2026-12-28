<template>
  <section class="push-history" aria-label="推送记录与物料变更" data-testid="sp-push-history-panel">
    <p v-if="!settings.length">本表还没有推送目标。请先在“推送与配置”中关联宜搭表单。</p>
    <p v-else-if="!availableRows.length">当前视图没有已加载的可见记录。请检查筛选条件或等待表格加载。</p>
    <template v-else>
      <div class="push-history__tools">
        <label>推送目标
          <select v-model="targetRef" data-testid="sp-history-target" :disabled="busy">
            <option value="">全部目标</option>
            <option v-for="setting in settings" :key="setting.targetRef" :value="setting.targetRef">
              {{ setting.name }}{{ setting.enabled ? '' : '（已停用）' }} · {{ setting.config.target.formUuid }}
            </option>
          </select>
        </label>
        <label>本页结果
          <select v-model="filter" data-testid="sp-history-filter" :disabled="busy" @change="confirmed = retry = null">
            <option v-for="option in filters" :key="option.value" :value="option.value">
              {{ option.label }}（{{ entries.filter(option.matches).length }}）
            </option>
          </select>
        </label>
        <button type="button" data-testid="sp-history-refresh" :disabled="busy" @click="refresh()">刷新记录</button>
      </div>
      <div class="push-history__tools">
        <form v-if="availableRows.length > pageSize" class="push-history__tools" @submit.prevent="search">
          <input
            v-model="keyword" type="search" aria-label="在已加载记录中查找物料" data-testid="sp-history-keyword"
            placeholder="物料名称或记录编号" :disabled="busy" maxlength="128"
          >
          <button type="submit" data-testid="sp-history-search" :disabled="busy">查找</button>
          <button v-if="matches" type="button" data-testid="sp-history-clear" :disabled="busy" @click="resetSearch">全部记录</button>
        </form>
        <span v-if="pageIds.length">{{ matches ? '匹配记录' : '当前可见记录' }} {{ offset + 1 }}–{{ offset + pageIds.length }} / {{ rowIds.length }} 条</span>
        <span v-else>已加载的可见记录中没有匹配项。</span>
        <template v-if="rowIds.length > pageSize">
          <button type="button" data-testid="sp-history-prev" :disabled="busy || !offset" @click="offset -= pageSize">上一页</button>
          <button
            type="button" data-testid="sp-history-next" :disabled="busy || offset + pageSize >= rowIds.length"
            @click="offset += pageSize"
          >下一页</button>
        </template>
      </div>
      <p>仅统计从本表配置发起的投递，对比映射字段。宜搭已应答表示接口已接收，业务办理结果请在宜搭核实。</p>
      <p v-if="!busy && pendingCount" class="push-history__pending">
        本页有 {{ pendingCount }} 项物料变更待核对。
        <button v-if="filter !== 'pending'" type="button" data-testid="sp-history-pending" @click="showPending">只看待核对</button>
      </p>
      <p v-if="error" role="alert">{{ error }}</p>
      <p v-else-if="notice" role="status">{{ notice }}</p>
      <p v-else-if="pageIds.length && !results.length" role="status">本页没有符合条件的记录。</p>
      <article
        v-for="entry in results" :key="entry.key" :data-testid="'sp-history-item-' + entry.key"
        :class="{ 'needs-review': entry.item.reviewToken, uncertain: entry.item.status === 'outcome_unknown' }"
      >
        <header>
          <strong>{{ labels.get(entry.item.recordId) }} → {{ entry.setting.name }}</strong>
          <span>{{ statusText[entry.item.status] }}</span>
        </header>
        <p>
          {{ entry.item.sourceKind === 'plm' ? 'PLM 物料' : '备料表记录' }} {{ entry.item.recordId }}
          · {{ entry.setting.config.target.formUuid }} · 配置 v{{ entry.item.settingVersion }}
          <template v-if="!entry.setting.enabled"> · 当前已停用</template>
          <template v-if="entry.item.updatedAt"> · 更新于 {{ time(entry.item.updatedAt) }}</template>
        </p>
        <p v-if="entry.item.ledgerId">投递编号 {{ entry.item.ledgerId }}</p>
        <template v-if="entry.item.grantId">
          <template v-if="retry?.entry === entry">
            <label>
              <input v-model="retry.checked" type="checkbox" data-testid="sp-history-retry-confirm" :disabled="busy">
              确认按原授权内容仅重试此失败项一次（有效至 {{ time(retry.expiresAt) }}）。
            </label>
            <button
              type="button" class="primary" data-testid="sp-history-retry" :disabled="busy || !retry.checked"
              @click="submitRetry"
            >仅重试此项</button>
          </template>
          <p v-else-if="!sendEnabled">发送开关未开启，不能重试。</p>
          <p v-else-if="!entry.setting.enabled || entry.item.settingVersion !== entry.setting.version">目标已停用或配置已变化，不能按原授权重试。</p>
          <p v-else-if="entry.item.sourceChanged">备料行内容或目标筛选条件在授权后已变化，不能按原授权重试。</p>
          <button
            v-else type="button" data-testid="sp-history-retry-check" :disabled="busy" @click="checkRetry(entry)"
          >核对能否重试</button>
        </template>
        <p v-if="entry.item.comparison === 'unavailable'">无法可靠对比，请核对来源记录和目标配置。</p>
        <p v-else-if="entry.item.comparison === 'unchanged'">推送字段未变化</p>
        <template v-else-if="entry.item.changes.length">
          <strong v-if="entry.item.reviewedAt">物料变更已核对 · {{ time(entry.item.reviewedAt) }}</strong>
          <strong v-else>物料变更待核对</strong>
          <table aria-label="物料变更">
            <thead><tr><th>字段</th><th>推送时</th><th>当前备料表</th></tr></thead>
            <tbody>
              <tr v-for="change in entry.item.changes" :key="change.fieldId">
                <th scope="row">{{ fieldNames.get(change.fieldId) }}</th>
                <td>{{ cell(change.before) }}</td>
                <td>{{ cell(change.after) }}</td>
              </tr>
            </tbody>
          </table>
          <div v-if="entry.item.reviewToken" class="push-history__tools">
            <label>
              <input
                type="checkbox" data-testid="sp-history-confirm" :disabled="busy" :checked="confirmed === entry"
                @change="confirmed = confirmed === entry ? null : entry"
              >
              我已核对此项变更，仅保存核对记录，不更新或重发至宜搭。
            </label>
            <button
              type="button" class="primary" data-testid="sp-history-review" :disabled="busy || confirmed !== entry"
              @click="review(entry)"
            >标记已核对</button>
          </div>
        </template>
      </article>
    </template>
  </section>
</template>

<script setup lang="ts">
import { computed, onBeforeUnmount, ref, shallowReactive, shallowRef, watch } from 'vue'
import { randomUuid } from '../../../utils/uuid'
import { YIDA_APPROVER_REQUIRED, YIDA_HISTORY_PAGE_SIZE as pageSize, YidaOwnerClientError,
  type YidaHistoryItem, type YidaOwnerClient } from '../../../services/integration/yidaOwner'
import type { YidaTargetSetting } from '../../../services/integration/yidaTargetSettings'
import type { MetaField } from '../../../multitable/types'

const props = defineProps<{
  client: YidaOwnerClient
  sheetId: string
  settings: readonly YidaTargetSetting[]
  availableRows: readonly { id: string; label: string }[]
  fields: readonly MetaField[]
  sendEnabled: boolean
}>()
const emit = defineEmits<{ hideLabel: [recordId: string]; busy: [busy: boolean] }>()
type Entry = { key: string; setting: YidaTargetSetting; item: YidaHistoryItem }
const statusText: Record<YidaHistoryItem['status'], string> = {
  unsubmitted: '未推送', filtered: '不在目标范围', prepared: '已准备，尚未确认发送', dispatching: '发送中，请勿重发',
  acknowledged: '已推送 · 宜搭已应答', outcome_unknown: '结果不明，请在宜搭核实，勿重发',
  not_sent: '本次未发送', reconciled_existing: '已核对到已有记录',
}
const filters: { value: string; label: string; matches: (entry: Entry) => boolean }[] = [
  { value: 'all', label: '全部', matches: () => true },
  { value: 'pending', label: '待核对', matches: ({ item }) => !!item.reviewToken },
  { value: 'changed', label: '物料有变更', matches: ({ item }) => !!item.changes.length },
  { value: 'reviewed', label: '变更已核对', matches: ({ item }) => !!item.reviewedAt },
  { value: 'sent', label: '已推送', matches: ({ item }) => item.status === 'acknowledged' },
  { value: 'unsent', label: '未推送', matches: ({ item }) => ['unsubmitted', 'not_sent'].includes(item.status) },
  { value: 'unknown', label: '结果不明', matches: ({ item }) => item.status === 'outcome_unknown' },
  { value: 'unavailable', label: '无法对比', matches: ({ item }) => item.comparison === 'unavailable' },
]
const targetRef = ref(''), filter = ref('all'), offset = ref(0)
const busy = ref(false), error = ref(''), notice = ref('')
// Server-confirmed eligibility of one failed delivery. Never restored, listed or submitted in bulk.
type Retry = { entry: Entry; grantId: string; expiresAt: number; checked: boolean }
const retry = shallowRef<Retry | null>(null)
const confirmed = shallowRef<Entry | null>(null), entries = shallowRef<Entry[]>([])
const results = computed(() => entries.value.filter((filters.find(option => option.value === filter.value) ?? filters[0]).matches))
const labels = computed(() => new Map(props.availableRows.map(row => [row.id, row.label || row.id])))
const fieldNames = computed(() => new Map(props.fields.map(field => [field.id, field.name || field.id])))
const pendingCount = computed(() => entries.value.filter(entry => entry.item.reviewToken).length)
const keyword = ref(''), matches = shallowRef<string[] | null>(null)
const rowIds = computed(() => matches.value ?? props.availableRows.map(row => row.id))
const pageIds = computed(() => rowIds.value.slice(offset.value, offset.value + pageSize))
function showPending() {
  confirmed.value = null
  filter.value = 'pending'
}
function resetSearch() {
  keyword.value = ''
  matches.value = null
  offset.value = 0
}
function search() {
  const term = keyword.value.trim().toLowerCase()
  if (!term) { resetSearch(); return }
  // Scope the next page to existing visible ids. No search text leaves the browser.
  matches.value = props.availableRows.filter(row => row.id.toLowerCase().includes(term)
    || row.label.toLowerCase().includes(term)).map(row => row.id)
  offset.value = 0
}
const time = (value: string | number) => new Date(value).toLocaleString('zh-CN', { hour12: false })
function cell(value: YidaHistoryItem['changes'][number]['before']) {
  if (value === null) return '（空）'
  if (value === '') return '（空文本）'
  return value
}
let active: AbortController | undefined
onBeforeUnmount(() => active?.abort())

function failed(reason: unknown, writing: boolean) {
  const code = reason instanceof YidaOwnerClientError ? reason.code : ''
  entries.value = []
  retry.value = null
  notice.value = ''
  for (const id of pageIds.value) emit('hideLabel', id)
  error.value = code.endsWith('_CONFLICT') ? '来源、权限或目标配置已变化，请刷新记录后重新核对。'
    : writing ? '未确认核对结果，请刷新记录后再检查。'
      : '无法读取本页推送记录，请检查读取与导出权限、目标配置后刷新。'
}

async function refresh(message = '') {
  active?.abort()
  active = new AbortController()
  const { signal } = active
  entries.value = []
  confirmed.value = null
  retry.value = null
  busy.value = false
  error.value = notice.value = ''
  const recordIds = pageIds.value
  if (!recordIds.length || !props.settings.length) return
  busy.value = true
  notice.value = '正在读取推送记录…'
  const next: Entry[] = []
  try {
    for (const setting of props.settings) {
      if (targetRef.value && setting.targetRef !== targetRef.value) continue
      const { sheetId, targetRef: target, version } = setting
      if (sheetId !== props.sheetId) throw new Error()
      const items = await props.client.history({ sheetId, targetRef: target, version, recordIds }, signal)
      if (signal.aborted) return
      for (const item of items) {
        if (item.changes.some(change => !fieldNames.value.has(change.fieldId)
          || !setting.columns.some(column => column.fieldId === change.fieldId))) throw new Error()
        next.push({ key: target + '-' + (item.ledgerId ?? 'row-' + item.recordId), setting, item })
      }
    }
    entries.value = next
    notice.value = message
  } catch (reason) {
    if (signal.aborted) return
    failed(reason, false)
    // What just happened to a delivery must outlive a failed re-read.
    if (message) error.value = message + error.value
  } finally { if (!signal.aborted) busy.value = false }
}

// Re-read the ledger after saving. A receipt never grants permission to send or retry.
async function review(entry: Entry) {
  const { item, setting } = entry
  const signal = active?.signal
  if (!signal || signal.aborted || busy.value || confirmed.value !== entry || !results.value.includes(entry)
    || item.status !== 'acknowledged' || item.comparison !== 'changed' || !item.reviewToken || !item.ledgerId) return
  busy.value = true
  confirmed.value = null
  notice.value = '正在保存核对记录…'
  try {
    await props.client.reviewChange({ sheetId: props.sheetId, targetRef: setting.targetRef, version: setting.version,
      recordId: item.recordId, ledgerId: item.ledgerId, reviewToken: item.reviewToken, confirmReviewed: true }, signal)
    if (!signal.aborted) await refresh('已保存本次核对。宜搭记录保持不变。')
  } catch (reason) {
    if (!signal.aborted) failed(reason, true)
  } finally { if (!signal.aborted) busy.value = false }
}

// A reload loses the authorization number, not the right to its single retry. Ask the server about
// this one authorization; the ledger status alone never proves that nothing was created.
async function checkRetry(entry: Entry) {
  const { item, setting } = entry
  const signal = active?.signal
  if (!signal || signal.aborted || busy.value || !props.sendEnabled || !item.grantId || !results.value.includes(entry)) return
  busy.value = true
  confirmed.value = null
  retry.value = null
  error.value = ''
  notice.value = '正在核对原授权…'
  try {
    const { approval, delivery, retryAvailable } = await props.client.observe(item.grantId, signal)
    if (signal.aborted) return
    if (!delivery || delivery.id !== item.ledgerId || approval.targetRef !== setting.targetRef) throw new YidaOwnerClientError('YIDA_OWNER_RESPONSE_INVALID')
    if (retryAvailable && approval.expiresAt > Date.now()) {
      retry.value = shallowReactive({ entry, grantId: approval.grantId, expiresAt: approval.expiresAt, checked: false })
      notice.value = '上次发送已明确失败，未创建记录。可在授权有效期内重试一次。'
    } else {
      notice.value = delivery.status === 'prepared'
        ? `此项现在不能重试。${YIDA_APPROVER_REQUIRED}上次发送也可能尚未结束，或原授权已过期、已撤销、已用过重试机会。`
        : '投递状态已变化，请刷新记录。'
    }
  } catch (reason) {
    // Nothing was sent and the list is still what the server last returned, so keep it.
    if (!signal.aborted) {
      notice.value = ''
      error.value = reason instanceof YidaOwnerClientError && reason.code === 'YIDA_SEND_APPROVAL_APPROVER_MISMATCH'
        ? YIDA_APPROVER_REQUIRED : '未能核对原授权，尚未重试。请稍后再试或刷新记录。'
    }
  } finally { if (!signal.aborted) busy.value = false }
}

async function submitRetry() {
  const pending = retry.value
  const signal = active?.signal
  if (!pending || !signal || signal.aborted || busy.value || !pending.checked || !props.sendEnabled
    || !results.value.includes(pending.entry)) return
  retry.value = null
  error.value = ''
  if (pending.expiresAt <= Date.now()) {
    notice.value = '原授权已过期，未发送。'
    return
  }
  busy.value = true
  emit('busy', true)
  notice.value = '正在重试此项…'
  let message = ''
  try {
    const result = await props.client.retry({ grantId: pending.grantId, submissionId: randomUuid(), acknowledgeOnce: true }, signal)
    message = result.status === 'acknowledged' ? '重试已收到宜搭应答，业务结果请在宜搭核实。'
      : '重试未收到成功应答，请以刷新后的状态为准，勿重新创建。'
  } catch (reason) {
    message = reason instanceof YidaOwnerClientError && reason.code === 'YIDA_SEND_APPROVAL_APPROVER_MISMATCH'
      ? YIDA_APPROVER_REQUIRED : '重试结果未确认，请以刷新后的状态为准，勿在宜搭重新创建。'
  }
  emit('busy', false)
  if (!signal.aborted) await refresh(message)
}

// Replacing a hidden label must not cause an implicit retry after a refusal.
const visibleIds = computed(() => JSON.stringify(props.availableRows.map(row => row.id)))
watch(visibleIds, resetSearch)
watch([() => props.client, () => props.sheetId, () => props.settings, () => props.fields, visibleIds, matches, offset, targetRef],
  () => { void refresh() }, { immediate: true })
</script>

<style scoped>
.push-history, .push-history article { display: grid; grid-template-columns: minmax(0, 1fr); gap: var(--ms-space-2); }
.push-history article { border: 1px solid var(--ms-border-light); border-radius: var(--ms-radius-md); padding: var(--ms-space-3); }
.push-history .needs-review { border-inline-start: 4px solid var(--ms-color-warning); }
.push-history .uncertain { border-inline-start: 4px solid var(--ms-color-danger); }
.push-history header, .push-history__tools, .push-history label { display: flex; align-items: center; gap: var(--ms-space-2); flex-wrap: wrap; }
.push-history header { justify-content: space-between; }
.push-history label { min-width: 0; }
.push-history article label { flex-wrap: nowrap; align-items: start; }
.push-history article input { flex: none; margin: var(--ms-space-1) 0 0; }
.push-history p { margin: 0; color: var(--ms-text-2); }
.push-history p.push-history__pending { font-weight: 600; color: var(--ms-text-1); }
.push-history input[type="search"] { min-width: 0; max-width: 100%; }
.push-history table { border-collapse: collapse; table-layout: fixed; width: 100%; }
.push-history th, .push-history td { text-align: left; padding: var(--ms-space-2); border-bottom: 1px solid var(--ms-border-light); }
.push-history th { background: var(--ms-bg-page); }
.push-history td { white-space: pre-wrap; }
</style>
