<template>
  <section class="yida-delivery" data-testid="sp-target-delivery">
    <header>
      <strong>推送核对</strong>
      <button type="button" data-testid="sp-target-preview" :disabled="busy || !settings.length || !selectedIds.length" @click="preview">
        预览 {{ selectedIds.length }} 条记录 × {{ settings.length }} 个目标
      </button>
      <button type="button" class="primary" data-testid="sp-target-send-approved" :disabled="busy || !approved.length" @click="sendApproved">
        发送已授权项（{{ approved.length }}）
      </button>
    </header>
    <p>按每个目标的来源范围分别筛选。预览和授权不会发送，只有逐项授权后才可发送。结果未确定时请先核对，勿重复创建。</p>
    <p v-if="busy" role="status">正在处理，请稍候…</p>
    <article v-for="item in items" :key="item.key" :data-testid="'sp-delivery-' + item.key">
      <header>
        <strong>{{ item.setting.name }} · {{ item.label }}</strong>
        <span role="status">{{ status(item) }}</span>
      </header>
      <p>{{ item.setting.config.target.appType }} / {{ item.setting.config.target.formUuid }} · 配置 v{{ item.setting.version }}</p>
      <template v-if="item.preview">
        <details open>
          <summary>实际发送字段和值</summary>
          <dl>
            <template v-for="(value, key) in item.preview.payload" :key="key">
              <dt>{{ columnLabel(item, String(key)) }}</dt><dd>{{ value }}</dd>
            </template>
          </dl>
        </details>
        <p v-if="item.grant">授权号 <code>{{ item.grant.grantId }}</code> · 有效至 {{ new Date(item.grant.expiresAt).toLocaleString() }}</p>
        <div class="yida-delivery__actions">
          <template v-if="!item.grant && current(item)">
            <label><input v-model="item.checked" type="checkbox" :disabled="busy" data-testid="sp-approve-check"> 确认向此表单创建这一条记录</label>
            <button type="button" :disabled="busy || !item.checked" data-testid="sp-approve" @click="authorize(item)">授权一次</button>
          </template>
          <template v-if="item.grant">
            <button v-if="sendable(item)" type="button" class="primary" :disabled="busy" data-testid="sp-send" @click="sendApproved([item])">发送此项</button>
            <button type="button" :disabled="busy" data-testid="sp-observe" @click="observe(item)">核对记录</button>
            <button v-if="revocable(item)" type="button" data-testid="sp-revoke" :disabled="busy" @click="revoke(item)">撤销授权</button>
            <template v-if="retryable(item)">
              <label><input v-model="item.retryChecked" type="checkbox" :disabled="busy" data-testid="sp-retry-check"> 确认仅重试此失败项一次</label>
              <button type="button" data-testid="sp-retry" :disabled="busy || !item.retryChecked" @click="retry(item)">仅重试此项</button>
            </template>
          </template>
        </div>
      </template>
      <p v-if="item.error" role="alert">{{ item.error }}</p>
    </article>
  </section>
</template>

<script setup lang="ts">
import { computed, onBeforeUnmount, ref, shallowReactive, watch } from 'vue'
import { randomUuid } from '../../../utils/uuid'
import { YidaOwnerClientError, type YidaOwnerApproval, type YidaOwnerClient, type YidaOwnerObservation,
  type YidaOwnerPreview } from '../../../services/integration/yidaOwner'
import type { YidaTargetSetting } from '../../../services/integration/yidaTargetSettings'
import type { MetaField } from '../../../multitable/types'

const props = defineProps<{
  client: YidaOwnerClient
  settings: readonly YidaTargetSetting[]
  fields: readonly MetaField[]
  selectedIds: readonly string[]
  labels: Readonly<Record<string, string>>
}>()
const emit = defineEmits<{ busy: [busy: boolean] }>()
interface Delivery {
  key: string
  setting: YidaTargetSetting
  recordId: string
  label: string
  filtered?: boolean
  preview?: YidaOwnerPreview
  confirmationId?: string
  grant?: YidaOwnerApproval
  observed?: YidaOwnerObservation
  checked?: boolean
  retryChecked?: boolean
  submitted?: boolean
  retrySubmissionId?: string
  retryNeedsObservation?: boolean
  uncertain?: boolean
  error?: string
}
const lifetime = new AbortController()
const { signal } = lifetime
onBeforeUnmount(() => lifetime.abort())
const items = ref<Delivery[]>([])
const busy = ref(false)
const approved = computed(() => items.value.filter(sendable))
const selection = computed(() => JSON.stringify([props.selectedIds, props.settings.map(s => [s.targetRef, s.version])]))
watch(selection, () => {
  // A sent or authorized item remains available to inspect. Never turn a new selection into a retry.
  items.value = items.value.filter(retain)
  for (const item of items.value) { item.checked = false; item.retryChecked = false }
})
function current(item: Delivery) {
  return props.selectedIds.includes(item.recordId)
    && props.settings.some(s => s.enabled && s.targetRef === item.setting.targetRef && s.version === item.setting.version)
}
function revocable(item: Delivery) {
  return item.grant?.status === 'approved' && !item.grant.revoked && !item.uncertain && !item.observed?.delivery
}
function retain(item: Delivery) {
  if (item.uncertain) return true
  if (item.observed?.delivery) return item.observed.delivery.status !== 'not_sent'
  if (item.submitted && !item.observed) return true
  if (!item.grant) return false
  // A live grant must first be revoked, even when an edit supersedes its settings.
  return item.grant.status === 'admitted' || (!!revocable(item) && item.grant.expiresAt > Date.now())
}
function sendable(item: Delivery) {
  const grant = item.grant
  return !!grant && !item.submitted && !item.uncertain && current(item) && grant.status === 'approved'
    && !grant.revoked && grant.remainingAttempts === 1 && grant.expiresAt > Date.now()
}
function retryable(item: Delivery) {
  return current(item) && !!item.submitted && !item.retryNeedsObservation && !item.uncertain && item.observed?.retryAvailable === true
    && item.observed.delivery?.status === 'prepared' && !!item.grant && !item.grant.revoked && item.grant.expiresAt > Date.now()
}
function status(item: Delivery) {
  if (item.uncertain) return '结果待核实，已暂停发送'
  const state = item.observed?.delivery?.status
  if (state === 'acknowledged') return '已收到成功应答，业务结果待核实'
  if (state === 'outcome_unknown') return '结果未知，请核对宜搭，禁止重发'
  if (state === 'dispatching') return '发送中，请稍后核对'
  if (state === 'not_sent') return '未发送'
  if (state === 'prepared') return item.observed?.retryAvailable ? '明确失败' : '已受理，结果待核实'
  if (item.submitted && revocable(item)) return '记录中未见投递，请先撤销原授权再预览'
  if (item.submitted && !item.observed) return '已提交，结果待核实'
  if (item.grant?.revoked || item.grant?.status === 'revoked') return '已撤销'
  if (item.grant && item.grant.expiresAt <= Date.now()) return '授权已过期'
  if (!current(item)) return revocable(item) ? '选择或配置已变化，请先撤销授权' : '不在当前选择范围'
  if (item.grant) return sendable(item) ? '已授权，待发送' : '请核对授权状态'
  if (item.filtered) return '不在目标范围，已跳过'
  if (item.preview) return '已匹配，待核对'
  return item.error ? '预览失败' : '正在生成预览'
}
function columnLabel(item: Delivery, key: string) {
  const source = item.setting.config.fieldMap.find(entry => entry.target === key)?.source
  const column = item.setting.columns.find(col => col.source === source)
  const field = props.fields.find(field => field.id === column?.fieldId)
  return field ? `${field.name} → ${key}` : key
}
function failure(error: unknown) {
  const code = error instanceof YidaOwnerClientError ? error.code : ''
  if (code.endsWith('_DENIED')) return '无权读取或执行此操作。'
  if (code.endsWith('_IDENTITY_RESERVED')) return '此目标已保留该记录的业务键，请核对已有结果。'
  if (code.endsWith('_CONFLICT')) return '配置、授权或记录已变化，请重新核对。'
  return code ? `操作未完成（${code}），请核对记录和权限。` : '操作未完成，请核对记录和权限。'
}
async function process(task: () => Promise<void>) {
  if (busy.value || signal.aborted) return
  busy.value = true; emit('busy', true)
  try { await task() } finally { if (!signal.aborted) { busy.value = false; emit('busy', false) } }
}
function preview() {
  const selected = selection.value
  const planned = props.settings.filter(s => s.enabled).flatMap(setting => [...new Set(props.selectedIds)].map(recordId =>
    shallowReactive<Delivery>({ key: setting.targetRef + '-' + recordId, setting, recordId, label: props.labels[recordId] || recordId })))
  return process(async () => {
    // Keep prior authorizations, attempts and ambiguous replies. Only unapproved previews may be replaced.
    const retained = items.value.filter(retain)
    const fresh = planned.filter(item => !retained.some(old => old.key === item.key))
    items.value = [...retained, ...fresh]
    for (const item of fresh) {
      if (signal.aborted || selected !== selection.value) return
      const { sheetId, targetRef, version, config } = item.setting
      try {
        const draft = await props.client.settingDraft({ sheetId, targetRef, version, recordId: item.recordId }, signal)
        if (signal.aborted || selected !== selection.value) return
        if (!draft) { item.filtered = true; continue }
        const result = await props.client.preview({ operationId: draft.operationId, rowKey: draft.rows[0].rowKey, targetRef }, signal)
        if (result.target.appType !== config.target.appType || result.target.formUuid !== config.target.formUuid
          || Object.keys(result.payload).some(key => !config.fieldMap.some(entry => entry.target === key))) {
          throw new YidaOwnerClientError('YIDA_OWNER_RESPONSE_INVALID')
        }
        if (!signal.aborted && selected === selection.value) item.preview = result
      } catch (error) { item.error = failure(error) }
    }
  })
}
function authorize(item: Delivery) {
  return process(async () => {
    if (!current(item) || !item.preview || !item.checked || item.grant) return
    item.error = ''; item.checked = false
    try {
      item.confirmationId ??= randomUuid()
      item.grant = await props.client.approve({ operationId: item.preview.operationId, rowKey: item.preview.rowKey,
        targetRef: item.setting.targetRef, confirmationId: item.confirmationId, acknowledgeOnce: true, ttlMs: 900000 }, signal)
    } catch (error) { item.error = failure(error) }
  })
}
function accept(item: Delivery, result: YidaOwnerObservation) {
  const grant = result.approval
  if (grant.operationId !== item.preview?.operationId || grant.rowKey !== item.preview.rowKey
    || grant.targetRef !== item.setting.targetRef || grant.grantId !== item.grant?.grantId) throw new YidaOwnerClientError('YIDA_OWNER_RESPONSE_INVALID')
  item.grant = grant; item.observed = result; item.uncertain = false; item.retryChecked = false
}
async function submit(item: Delivery, again: boolean) {
  if (signal.aborted || !item.grant || (again ? !item.retryChecked || !retryable(item) : !sendable(item))) return
  item.error = ''; item.retryChecked = false
  // Freeze before transport, including timeouts. A history read never clears this marker.
  item.submitted = true; item.uncertain = true
  if (again) item.retryNeedsObservation = true
  try {
    // A lost retry reply can only be retried after observation proves eligibility again.
    // Reuse the exact retry command even then, never consume a second retry.
    if (again) item.retrySubmissionId ??= randomUuid()
    const input = { grantId: item.grant.grantId, submissionId: again ? item.retrySubmissionId! : randomUuid() }
    const result = again ? await props.client.retry({ ...input, acknowledgeOnce: true }, signal) : await props.client.submit(input, signal)
    accept(item, result)
  } catch { item.error = '提交结果未确认，请按授权号核对记录，勿重新创建。' }
}
function sendApproved(entries: Delivery[] | MouseEvent) {
  const queue = Array.isArray(entries) ? entries : approved.value
  return process(async () => { for (const item of queue) await submit(item, false) })
}
function retry(item: Delivery) { return process(() => submit(item, true)) }
function observe(item: Delivery) {
  return process(async () => {
    if (!item.grant) return
    item.error = ''
    try {
      const result = await props.client.observe(item.grant.grantId, signal)
      accept(item, result)
      item.retryNeedsObservation = false
    }
    catch (error) { item.error = failure(error); item.uncertain = true }
  })
}
function revoke(item: Delivery) {
  return process(async () => {
    if (!item.grant || !revocable(item)) return
    item.error = ''
    try {
      const result = await props.client.revoke(item.grant.grantId, signal)
      if (result.status !== 'revoked' || !result.revoked) throw new YidaOwnerClientError('YIDA_OWNER_RESPONSE_INVALID')
      accept(item, { approval: result, delivery: null })
    }
    catch (error) { item.error = failure(error); item.uncertain = true }
  })
}
</script>

<style scoped>
.yida-delivery, .yida-delivery article { display: grid; grid-template-columns: minmax(0, 1fr); gap: 10px; }
.yida-delivery header, .yida-delivery__actions { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; }
.yida-delivery article { padding: 12px; border: 1px solid var(--ms-border-light); border-radius: 8px; }
.yida-delivery article header { justify-content: space-between; }
.yida-delivery dl { display: grid; grid-template-columns: minmax(0, 1fr) minmax(0, 2fr); margin: 8px 0 0; }
.yida-delivery dt { color: var(--ms-text-2); padding-right: 8px; }
.yida-delivery dt, .yida-delivery dd { margin: 0; padding-block: 6px; border-bottom: 1px solid var(--ms-border-light); overflow-wrap: anywhere; white-space: pre-wrap; }
.yida-delivery__actions label { display: inline-flex; align-items: center; gap: 6px; }
.yida-delivery p { margin: 0; color: var(--ms-text-2); overflow-wrap: anywhere; }
@media (max-width: 600px) {
  .yida-delivery dl { grid-template-columns: minmax(0, 3fr) minmax(0, 2fr); }
}
</style>
