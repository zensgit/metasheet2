<template>
  <fieldset v-if="enabled" class="yida-reuse" data-testid="sp-yida-reuse" :disabled="locked">
    <legend>{{ forTarget ? '选择宜搭接收表单' : '在同一宜搭应用中复用连接' }}</legend>
    <p v-if="forTarget">{{ preset
      ? '核对接收表单后，点击「测试连接并读取表单字段」，自动匹配当前表的字段。'
      : '选择已保存的应用连接，或点击「新增宜搭连接」，再读取目标表单字段。' }}</p>
    <p v-if="!forTarget">选择已保存的连接即可读取另一张表。这里不会修改原表配置、启用新表或发送业务数据。</p>
    <div class="yida-reuse__row">
      <label>应用连接
        <select v-model="selectedId" data-testid="sp-yida-reuse-select" :disabled="!listed || changing || adding">
          <option value="">请选择连接</option>
          <option v-for="item in choices" :key="item.connectionId" :value="item.connectionId">
            {{ item.name }} · {{ item.appType }} · {{ item.appKeyHint }}
          </option>
        </select>
      </label>
      <button type="button" data-testid="sp-yida-reuse-reload" :disabled="!!pending" @click="reload">刷新连接列表</button>
      <button
        v-if="forTarget && !adding" type="button" data-testid="sp-yida-new-open"
        :disabled="!listed || !canRead || !!pending" @click="beginNew">新增宜搭连接</button>
    </div>
    <fieldset v-if="adding" class="yida-reuse__new" data-testid="sp-yida-new">
      <legend>新增宜搭连接</legend>
      <p>使用有权读取该表单的应用凭据。测试通过后，连接将保存在服务器。</p>
      <div class="yida-reuse__row">
        <label>连接名称<input v-model.trim="newName" maxlength="64" autocomplete="off" :disabled="!!pending" data-testid="sp-yida-new-name"></label>
        <label>应用 ID（appType）<input v-model.trim="newApp" maxlength="128" :readonly="!!preset" :disabled="!!pending" autocomplete="off" data-testid="sp-yida-new-app"></label>
        <label>测试表单 ID（formUuid）<input v-model.trim="newForm" maxlength="128" :readonly="!!preset" :disabled="!!pending" autocomplete="off" data-testid="sp-yida-new-form"></label>
        <label>组织 ID（选填）<input v-model.trim="newOrg" maxlength="128" :disabled="!!pending" autocomplete="off" data-testid="sp-yida-new-org"></label>
      </div>
      <div ref="materialInputs" class="yida-reuse__row" @input="checkMaterial">
        <label v-for="item in credentialFields" :key="item.key">{{ item.label }}
          <input
            :name="item.key" :data-testid="'sp-yida-new-' + item.key" type="password" autocomplete="off" spellcheck="false"
            :maxlength="item.key === 'userId' ? 128 : 4096" :disabled="!!pending">
        </label>
      </div>
      <p v-if="newDuplicate" role="status">已有同名连接，请更换名称或使用已保存的连接。</p>
      <div class="yida-reuse__row">
        <button type="button" data-testid="sp-yida-new-save" :disabled="!mayAdd" @click="testAndSave">
          {{ pending === 'save' ? (savingCandidate ? '正在保存连接…' : '正在测试表单…') : '测试并保存连接' }}
        </button>
        <button type="button" data-testid="sp-yida-new-cancel" @click="cancelNew">取消</button>
      </div>
    </fieldset>
    <p v-if="pending === 'list'" role="status">正在读取连接列表…</p>
    <p v-else-if="listed && !choices.length">尚无可用连接。<template v-if="!state.credentialUnavailable">可从已启用的第一张表单创建连接。</template></p>
    <details v-if="listed && !state.credentialUnavailable" :open="!connections.length" data-testid="sp-yida-reuse-create">
      <summary>从已启用表单创建命名连接</summary>
      <p>沿用第一张表单在服务器保存的应用凭据和默认执行人。创建后，同一组织内有权限的人员可以选择此连接。</p>
      <label>连接名称
        <input v-model="name" data-testid="sp-yida-reuse-name" autocomplete="off" maxlength="64" :disabled="!!pending">
      </label>
      <p v-if="duplicate">已有同名连接，请从列表选择或使用其他名称。</p>
      <p v-else-if="name && !validYidaConnectionName(name.trim())">请输入有效的连接名称，最多 64 个字符。</p>
      <label class="yida-reuse__confirm">
        <input v-model="confirmed" type="checkbox" data-testid="sp-yida-reuse-confirm" :disabled="!!pending || !nameValid">
        我确认从已启用的第一张表单创建命名连接
      </label>
      <button type="button" data-testid="sp-yida-reuse-save" :disabled="!maySave" @click="save">
        {{ pending === 'save' && !adding ? '正在创建…' : '确认创建连接' }}
      </button>
    </details>
    <p v-if="notice" role="status" data-testid="sp-yida-reuse-notice">{{ notice }}</p>
    <template v-if="selected">
      <p data-testid="sp-yida-reuse-summary">应用 {{ selected.appType }} · 所属组织 {{ selected.organizationId ?? '未提供' }} · 默认执行人 {{ selected.executorHint }}</p>
      <p v-if="!canRead" data-testid="sp-yida-reuse-disabled">需要同时开启“测试连接”和“读取表单字段”才能读取新表。</p>
      <div v-else class="yida-reuse__row">
        <label>{{ preset ? "已登记的表单 ID" : "同一应用下的新表单 ID" }}
          <input v-model.trim="formUuid" data-testid="sp-yida-reuse-form" maxlength="128" placeholder="FORM-…" autocomplete="off" :disabled="changing || !!preset">
        </label>
        <button type="button" data-testid="sp-yida-reuse-read" :class="{ primary: forTarget }" :disabled="!mayRead" @click="readForm">
          {{ pending === 'read' ? '读取中…' : '测试连接并读取表单字段' }}
        </button>
      </div>
      <p v-if="formUuid && !formValid">表单 ID 只能包含英文字母、数字、下划线或短横线。</p>
      <button
        v-if="!adding && !confirmingRevoke" type="button" class="yida-reuse__revoke" data-testid="sp-yida-reuse-revoke"
        :disabled="!!pending" @click="confirmingRevoke = true">撤销此连接</button>
      <section v-else-if="!adding" class="yida-reuse__new yida-reuse__danger" aria-label="撤销连接" data-testid="sp-yida-reuse-revoke-panel">
        <strong>撤销连接「{{ selected.name }}」？</strong>
        <p>服务器会删除这条连接保存的凭据，不能恢复。同一组织内的人员都不能再用它读取表单。</p>
        <p>已登记的表单另存有凭据，撤销后仍可继续发送。怀疑泄露时，立即并行处理两件事，哪项能先做就先做，不等另一项。关闭本地发送开关并重启后端，同时请客户管理员在钉钉或宜搭撤销或重置泄露的密钥。随后逐张更换表单凭据并完成对账。</p>
        <p>由第一张表单创建的连接，撤销后不能再从第一张表单创建，只能重新填写凭据新增。</p>
        <p v-if="fields && forTarget && preset">已填好的配置仍可保存，暂不启用。换用其他连接重新读表后，可恢复仍适用的对应和选项。</p>
        <p v-else-if="fields && forTarget">登记新表单需要可用的连接。换用其他连接重新读表后，可恢复仍适用的对应和选项。</p>
        <p v-else-if="fields">当前读取的表单字段和未保存的字段对应也会清空。</p>
        <div class="yida-reuse__row">
          <button type="button" data-testid="sp-yida-reuse-revoke-confirm" :disabled="!mayRevoke" @click="revoke">
            {{ pending === 'revoke' ? '正在撤销…' : '确认撤销' }}
          </button>
          <button type="button" data-testid="sp-yida-reuse-revoke-cancel" :disabled="!!pending" @click="confirmingRevoke = false">取消</button>
        </div>
      </section>
    </template>
    <p v-if="error" role="alert" data-testid="sp-yida-reuse-error">{{ error }}</p>
    <section v-if="fields && !forTarget" data-testid="sp-yida-reuse-catalog">
      <p role="status">新表 {{ formUuid }} 共 {{ fields.length }} 个字段。下方映射仅供本次核对，切换连接或表单后清空。</p>
      <table v-if="fields.length">
        <thead><tr><th>宜搭字段</th><th>组件 ID</th><th>类型</th><th>对应的备料字段</th></tr></thead>
        <tbody>
          <tr v-for="field in fields" :key="field.fieldId">
            <td>{{ field.label || '未命名' }}{{ field.required ? '（必填）' : '' }}</td><td>{{ field.fieldId }}</td><td>{{ yidaComponentLabel(field.componentName) }}</td>
            <td>
              <select
                v-if="field.parentId === null && yidaControlOf(field.componentName)" v-model="mapping[field.fieldId]"
                :aria-label="`${field.label || field.fieldId} 对应的备料字段`" :data-testid="`sp-yida-reuse-map-${field.fieldId}`">
                <option value="">不映射</option>
                <option v-for="source in sources(field)" :key="source.source" :value="source.source">{{ source.label }}</option>
              </select>
              <span v-else>暂不支持</span>
            </td>
          </tr>
        </tbody>
      </table>
    </section>
  </fieldset>
</template>

<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, shallowRef, watch } from 'vue'
import { useLocale } from '../../../composables/useLocale'
import { validYidaConnectionName, YidaInitializationClientError, type YidaInitializationMaterial, type createYidaInitializationClient,
  type YidaFormFieldDefinition, type YidaInitializationState, type YidaSavedConnection } from '../../../services/integration/yidaInitialization'
import { defaultMappingRows, STOCK_PREP_YIDA_SOURCE_FIELDS, yidaComponentLabel, yidaControlOf } from '../../../services/integration/yidaSetupMapping'
import type { YidaEditDestination } from '../../../services/integration/yidaOwner'
import type { YidaTargetCatalog as Catalog } from '../../../services/integration/yidaTargetSettings'
import { useWorkbenchDraft } from './workbenchDrafts'

const props = defineProps<{
  state: YidaInitializationState
  sessionClient: () => ReturnType<typeof createYidaInitializationClient>
  locked?: boolean
  forTarget?: boolean
  preset?: { appType: string; formUuid: string; connectionId?: string }
  restore?: YidaEditDestination
}>()
const emit = defineEmits<{
  'catalog-change': [catalog: Catalog | null]
  'destination-change': [destination: YidaEditDestination, edited: boolean]
}>()
const { locale } = useLocale()
const enabled = computed(() => props.state.status === 'initialized' && props.state.savedConnectionsEnabled)
const canRead = computed(() => props.state.connectionTestEnabled && props.state.formFieldsReadEnabled)
const connections = shallowRef<readonly YidaSavedConnection[]>([])
const listed = ref(false), selectedId = ref(''), name = ref(''), confirmed = ref(false), formUuid = ref('')
const choices = computed(() => connections.value.filter(item => !props.preset || item.appType === props.preset.appType))
const selected = computed(() => choices.value.find(item => item.connectionId === selectedId.value))
const duplicate = computed(() => connections.value.some(item => item.name === name.value.trim()))
const nameValid = computed(() => validYidaConnectionName(name.value.trim()) && !duplicate.value)
const formValid = computed(() => /^[A-Za-z0-9_-]{1,128}$/u.test(formUuid.value))
const notice = ref(''), error = ref('')
const pending = ref<'list' | 'save' | 'read' | 'revoke' | null>(null)
const changing = computed(() => pending.value === 'save' || pending.value === 'list' || pending.value === 'revoke')
const available = computed(() => enabled.value && !props.locked && !pending.value)
const adding = ref(false), newName = ref(''), newApp = ref(''), newForm = ref(''), newOrg = ref('')
const maySave = computed(() => !adding.value && available.value && listed.value && nameValid.value && confirmed.value)
const mayRead = computed(() => !adding.value && available.value && canRead.value && selected.value && formValid.value)
const confirmingRevoke = ref(false)
const mayRevoke = computed(() => confirmingRevoke.value && !adding.value && available.value && !!selected.value)
const materialInputs = ref<HTMLElement>()
const materialComplete = ref(false)
const materialEntered = ref(false)
const initialConnection = ref('')
let preferred = props.restore
const dirty = computed(() => Boolean(name.value || materialEntered.value || newName.value || newOrg.value
  || (!props.preset && (formUuid.value || newApp.value || newForm.value))
  || (props.forTarget && selectedId.value !== initialConnection.value)))
// The project target editor already has a leave prompt of its own.
defineExpose({ dirty, rereadForSave, revoking: computed(() => pending.value === 'revoke') })
useWorkbenchDraft(() => !props.forTarget && dirty.value)
const savingCandidate = ref(false)
const credentialFields = [
  { key: 'appKey', label: '应用 Key（appKey）' }, { key: 'appSecret', label: '应用密钥（appSecret）' },
  { key: 'systemToken', label: '系统令牌（systemToken）' }, { key: 'userId', label: '默认执行人 ID（userId）' },
] as const
const newDuplicate = computed(() => connections.value.some(item => item.name === newName.value))
const identifier = /^[A-Za-z0-9_-]{1,128}$/u
const mayAdd = computed(() => adding.value && props.forTarget && available.value && listed.value && canRead.value
  && validYidaConnectionName(newName.value) && !newDuplicate.value && identifier.test(newApp.value)
  && identifier.test(newForm.value) && materialComplete.value
  && (!props.preset || (props.preset.appType === newApp.value && props.preset.formUuid === newForm.value)))
function checkMaterial() {
  const inputs = materialInputs.value?.querySelectorAll('input')
  materialEntered.value = !!inputs && [...inputs].some(input => !!input.value)
  materialComplete.value = inputs?.length === 4 && [...inputs].every(input => !!input.value.trim())
}
function clearMaterial() {
  materialInputs.value?.querySelectorAll('input').forEach(input => { input.value = '' })
  materialEntered.value = false
  materialComplete.value = false
}
let candidateGeneration = 0
function clearNew() {
  candidateGeneration++
  clearMaterial()
  savingCandidate.value = false
  if (adding.value && preferred && !preferred.connectionId) selectedId.value = ''
  adding.value = false
  newName.value = newApp.value = newForm.value = newOrg.value = ''
}
function cancelNew() {
  if (adding.value && pending.value === 'save') {
    controller?.abort()
    if (savingCandidate.value) notice.value = '保存请求已发出，请刷新连接列表核对结果。'
  }
  clearNew()
}
function beginNew() {
  if (!props.forTarget || !available.value || !listed.value || !canRead.value) return
  clearCatalog()
  confirmingRevoke.value = false
  newApp.value = props.preset?.appType ?? preferred?.appType ?? ''
  newForm.value = props.preset?.formUuid ?? preferred?.formUuid ?? ''
  adding.value = true
}
async function testAndSave() {
  if (!mayAdd.value || !materialInputs.value) return
  // Read directly from the inputs only for this request. No reactive draft or persistent storage holds these values.
  const inputs = materialInputs.value
  const read = (key: keyof YidaInitializationMaterial) => inputs.querySelector<HTMLInputElement>(`input[name="${key}"]`)?.value ?? ''
  const material: YidaInitializationMaterial = {
    appKey: read('appKey'), appSecret: read('appSecret'), systemToken: read('systemToken'), userId: read('userId'),
  }
  const appType = newApp.value, form = newForm.value, name = newName.value, organizationId = newOrg.value
  const scope = props.state.commandId
  const generation = candidateGeneration
  clearMaterial()
  await perform('save', async signal => {
    const client = props.sessionClient()
    const test = await client.testConnection({ commandId: scope, mode: 'candidate', purpose: 'add-connection',
      material: { appKey: material.appKey, appSecret: material.appSecret },
      form: { appType, formUuid: form, systemToken: material.systemToken, userId: material.userId } }, signal)
    if (signal.aborted || test.outcome !== 'ok' || test.formRead?.outcome !== 'ok') return null
    client.assertCurrentSession()
    savingCandidate.value = true
    const saved = await client.saveConnection({ name, appType, material, ...(organizationId ? { organizationId } : {}) }, signal)
    return { saved, catalog: test.formRead.fields }
  }, result => {
    if (!result) { error.value = '测试未通过，请核对凭据、表单和执行人的读取权限。'; return }
    const { saved, catalog } = result
    if (saved.appType !== appType || (props.preset && saved.appType !== props.preset.appType)) {
      error.value = '连接返回的应用不匹配，请刷新连接列表。'; return
    }
    connections.value = [saved, ...connections.value.filter(item => item.connectionId !== saved.connectionId)]
    selectedId.value = saved.connectionId
    formUuid.value = form
    adding.value = false
    destination(true)
    fields.value = catalog
    emit('catalog-change', { connectionId: saved.connectionId, appType, formUuid: form, fields: catalog })
    notice.value = `已选择连接「${saved.name}」。`
  })
  if (generation === candidateGeneration) clearNew()
}
const fields = shallowRef<readonly YidaFormFieldDefinition[] | null>(null)
const mapping = ref<Record<string, string>>({})
function sources(field: YidaFormFieldDefinition) {
  const numeric = yidaControlOf(field.componentName) === 'number'
  return STOCK_PREP_YIDA_SOURCE_FIELDS.filter(source => (source.type === 'number') === numeric
    && (mapping.value[field.fieldId] === source.source || !Object.values(mapping.value).includes(source.source)))
}

let controller: AbortController | null = null
function clearCatalog() {
  if (pending.value === 'read') controller?.abort()
  fields.value = null
  mapping.value = {}
  emit('catalog-change', null)
}
function resetSelection() {
  listed.value = false
  initialConnection.value = ''
  selectedId.value = ''; formUuid.value = ''; confirmed.value = false
  notice.value = ''; error.value = ''; clearCatalog()
}
watch(name, () => { confirmed.value = false }, { flush: 'sync' })
watch(selectedId, () => {
  const restore = preferred
  formUuid.value = props.preset?.formUuid ?? (restore && (!selectedId.value || selected.value?.appType === restore.appType) ? restore.formUuid : '')
  confirmed.value = false; confirmingRevoke.value = false; notice.value = ''
}, { flush: 'sync' })
watch([() => props.preset?.appType, () => props.preset?.formUuid, () => props.preset?.connectionId, () => props.forTarget, () => props.locked], cancelNew, { flush: 'sync' })
watch([selectedId, formUuid], () => {
  // Removing the revoked option clears the picker. The editor still has the
  // completed mapping for this registration until a different connection is chosen.
  if (!(pending.value === 'revoke' && !selectedId.value && props.forTarget && props.preset)) clearCatalog()
  error.value = ''
}, { flush: 'sync' })
// The editor only receives destination identifiers. New connection material remains in the inputs.
function destination(edited: boolean) {
  if (!props.forTarget || !props.state.setupDraftsEnabled) return
  preferred = adding.value
    ? { connectionId: '', appType: newApp.value, formUuid: newForm.value }
    : { connectionId: selectedId.value, appType: selected.value?.appType ?? props.preset?.appType ?? preferred?.appType ?? '',
        formUuid: props.preset?.formUuid ?? formUuid.value }
  emit('destination-change', preferred, edited)
}
watch([newApp, newForm], () => {
  if (adding.value && !props.locked && listed.value) destination(true)
}, { flush: 'sync' })
watch([selectedId, formUuid], () => {
  if (!adding.value && !props.locked && listed.value && pending.value !== 'list' && pending.value !== 'revoke') destination(true)
}, { flush: 'sync' })
watch(() => props.state, () => {
  clearNew()
  preferred = props.restore
  controller?.abort()
  controller = null; pending.value = null
  connections.value = []; listed.value = false; name.value = ''
  resetSelection()
  if (enabled.value) void reload()
}, { deep: true, flush: 'sync' })
onBeforeUnmount(() => { controller?.abort(); clearNew(); clearCatalog() })
onMounted(async () => {
  await reload()
  if (!props.restore || !listed.value || !props.state.setupDraftsEnabled) return
  if (props.restore.connectionId && !selected.value) notice.value = locale.value === 'zh-CN'
    ? '原连接不可用，请重新选择。' : 'The original connection is unavailable. Choose another.'
  if (selected.value && mayRead.value) await readForm()
})

async function perform<T>(kind: NonNullable<typeof pending.value>, request: (signal: AbortSignal) => Promise<T>, apply: (value: T) => void) {
  if (!available.value) return
  if (kind !== 'revoke' || !props.forTarget || !props.preset) clearCatalog()
  const current = new AbortController()
  controller = current
  pending.value = kind; error.value = ''; notice.value = ''
  try {
    const result = await request(current.signal)
    if (current.signal.aborted || !enabled.value) return
    props.sessionClient().assertCurrentSession()
    apply(result)
  } catch (cause) {
    if (current.signal.aborted) return
    const code = cause instanceof YidaInitializationClientError ? cause.code : ''
    if (code.endsWith('_DENIED') || code === 'UNAUTHORIZED' || code === 'YIDA_INITIALIZATION_SESSION_CHANGED') {
      resetSelection(); connections.value = []; listed.value = false
      error.value = '当前账号无权操作或登录状态已变化，请重新登录。'
    } else if (code === 'YIDA_INITIALIZATION_IMPORT_CREDENTIALS_CHANGED') {
      error.value = locale.value === 'zh-CN'
        ? '这张表单的凭据已更换过，不能再导入登记时的连接。请选用已保存的连接，或新增一条连接。'
        : 'The credentials for this form have changed. You can no longer import the original connection. Select a saved connection or add a new one.'
    } else if (code === 'YIDA_INITIALIZATION_CONFLICT' || code === 'YIDA_SAVED_CONNECTION_CONFLICT') {
      error.value = kind === 'revoke' ? '此连接已被更改，未撤销。请刷新连接列表后重新核对。' : '连接或表单状态已变化，请刷新列表核对是否已有同名连接。'
    } else if (code.endsWith('_APP_MISMATCH')) {
      error.value = '应用不匹配，请选择新表单所属应用的连接。'
    } else if (code.endsWith('_CONNECTION_REVOKED') || code === 'YIDA_SAVED_CONNECTION_NOT_FOUND') {
      resetSelection(); connections.value = []
      if (preferred && !adding.value) {
        formUuid.value = preferred.formUuid
        destination(false)
      }
      error.value = '此连接已失效，请刷新连接列表。'
    } else if (code.endsWith('_DISABLED') || code === 'NOT_FOUND') {
      resetSelection(); connections.value = []; listed.value = false
      error.value = '服务器未开放此功能，请刷新页面核对开关和版本。'
    } else {
      error.value = adding.value && kind === 'save' && !savingCandidate.value ? '未能完成连接测试，请核对凭据和表单后重试。'
        : kind === 'save' ? '创建结果未确认，请先刷新列表核对。重试时使用原名称。'
        : kind === 'revoke' ? '撤销结果未确认，请刷新连接列表核对。列表中仍有此连接，表示尚未撤销。'
        : kind === 'list' ? '未能读取连接，请刷新连接列表。' : '未能读取字段，请核对连接与表单 ID 后重试。'
    }
  } finally {
    if (controller === current) { pending.value = null; controller = null }
  }
}
async function reload() {
  if (!available.value) return
  listed.value = false
  clearNew()
  resetSelection(); connections.value = []
  await perform('list', signal => props.sessionClient().listConnections(signal), list => {
    connections.value = list; listed.value = true
    const preset = props.preset
    const restore = preferred
    if (restore) {
      selectedId.value = choices.value.find(item => item.connectionId === restore.connectionId && item.appType === restore.appType)?.connectionId ?? ''
      formUuid.value = preset?.formUuid ?? restore.formUuid
    } else if (preset) selectedId.value = (preset.connectionId ? choices.value.find(item => item.connectionId === preset.connectionId)
      : choices.value.length === 1 ? choices.value[0] : undefined)?.connectionId ?? ''
    initialConnection.value = selectedId.value
    destination(false)
  })
}
async function save() {
  if (!maySave.value) return
  const input = { commandId: props.state.commandId, name: name.value.trim(), confirm: true as const }
  confirmed.value = false
  await perform('save', signal => props.sessionClient().saveConnectionFromInitialized(input, signal), item => {
    connections.value = [item, ...connections.value.filter(existing => existing.connectionId !== item.connectionId)]
    name.value = ''
    if (!choices.value.includes(item)) { notice.value = '已创建连接，但与当前目标应用不符。'; return }
    selectedId.value = item.connectionId
    notice.value = props.preset ? `已选择连接「${item.name}」。` : `已选择连接「${item.name}」，可填写新表单 ID。`
  })
}
// Sends the version on screen: a connection replaced meanwhile is refused, not revoked unseen.
async function revoke() {
  const connection = selected.value
  if (!connection || !mayRevoke.value) return
  await perform('revoke', signal => props.sessionClient().revokeConnection(connection.connectionId, connection.version, signal), () => {
    connections.value = connections.value.filter(item => item.connectionId !== connection.connectionId)
    selectedId.value = ''
    destination(false)
    notice.value = `已撤销连接「${connection.name}」，服务器不再保留这条连接的凭据。`
  })
  confirmingRevoke.value = false
}
function testSavedForm(target: Omit<Catalog, 'fields'>, signal: AbortSignal) {
  return props.sessionClient().testConnection({
    commandId: props.state.commandId, mode: 'saved', connectionId: target.connectionId,
    form: { appType: target.appType, formUuid: target.formUuid },
  }, signal)
}

// The editor locks this picker during save. Keep its catalog intact until the save is acknowledged.
// THROTTLED means the server started no exchange. Wait out its five-second cooldown once.
async function rereadForSave(target: Catalog, signal: AbortSignal): Promise<Catalog | null> {
  if (signal.aborted || pending.value || !props.forTarget || !canRead.value || selectedId.value !== target.connectionId
    || selected.value?.appType !== target.appType || formUuid.value !== target.formUuid) return null
  const result = await testSavedForm(target, signal).catch(async (reason: unknown) => {
    if (!(reason instanceof YidaInitializationClientError) || reason.code !== 'YIDA_CONNECTION_TEST_THROTTLED') throw reason
    if (signal.aborted) return null
    await new Promise<void>(resolve => {
      const timer = setTimeout(finish, 5000)
      function finish() {
        clearTimeout(timer)
        signal.removeEventListener('abort', finish)
        resolve()
      }
      signal.addEventListener('abort', finish, { once: true })
    })
    return signal.aborted ? null : testSavedForm(target, signal)
  })
  return !signal.aborted && result?.outcome === 'ok' && result.formRead?.outcome === 'ok'
    ? { ...target, fields: result.formRead.fields } : null
}

async function readForm() {
  const connection = selected.value
  if (!connection || !mayRead.value) return
  const target = { connectionId: connection.connectionId, appType: connection.appType, formUuid: formUuid.value }
  await perform('read', signal => testSavedForm(target, signal), result => {
    if (result.outcome !== 'ok' || result.formRead?.outcome !== 'ok') {
      error.value = '未能读取字段，请确认连接可用、表单属于当前应用且执行人有读取权限。'
      return
    }
    fields.value = result.formRead.fields
    if (!props.forTarget) {
      const matches = defaultMappingRows(fields.value)
      mapping.value = Object.fromEntries(fields.value.map(field => [field.fieldId, matches.find(row => row.target === field.fieldId)?.source ?? '']))
    }
    emit('catalog-change', { ...target, fields: fields.value })
  })
}
</script>

<style scoped>
.yida-reuse { display: grid; grid-template-columns: minmax(0, 1fr); gap: 8px; min-width: 0; padding: 12px; border: 1px solid var(--ms-border-light); border-radius: 8px; }
.yida-reuse legend { font-weight: 600; }
.yida-reuse__new { min-width: 0; display: grid; gap: 8px; border: 1px solid var(--ms-border-light); border-radius: 6px; }
.yida-reuse p { margin: 0; overflow-wrap: anywhere; }
.yida-reuse__row { display: flex; flex-wrap: wrap; align-items: end; gap: 10px; }
.yida-reuse__row label { display: grid; grid-template-columns: minmax(0, 1fr); gap: 4px; flex: 1 1 240px; min-width: 0; }
.yida-reuse input, .yida-reuse select { max-width: 100%; }
.yida-reuse summary { cursor: pointer; }
.yida-reuse details[open] { display: grid; gap: 10px; }
.yida-reuse__confirm { display: flex; align-items: center; gap: 6px; }
.yida-reuse table { display: block; overflow-x: auto; border-collapse: collapse; }
.yida-reuse th, .yida-reuse td { padding: 5px 8px; text-align: left; border: 1px solid var(--ms-border-light); }
.yida-reuse__revoke { justify-self: start; }
.yida-reuse__danger { padding: 10px 12px; border-color: var(--ms-color-danger); }
.yida-reuse [role="alert"] { color: var(--ms-color-danger); }
</style>
