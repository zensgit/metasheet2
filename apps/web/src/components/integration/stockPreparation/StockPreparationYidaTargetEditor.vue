<template>
  <section class="target-edit" data-testid="sp-yida-target-editor" @input="touched = true" @change="touched = true">
    <header>
      <strong>{{ !target ? '添加宜搭目标' : previous ? '编辑推送配置' : '关联本表' }}</strong>
      <button type="button" :disabled="saving" data-testid="sp-target-cancel" @click="close">返回列表</button>
    </header>
    <p v-if="draftStatus" role="status" data-testid="sp-target-draft-status">{{ draftStatus }}</p>
    <p v-if="restored" role="status">已恢复未完成的编辑。请核对重新读取的表单字段，确认后再保存。</p>
    <p v-if="restored?.connectionRevoked && !destination.connectionId" role="alert">原连接不可用，请重新选择连接。</p>
    <p v-else-if="restored && !destination.connectionId" role="status">请选择已保存的连接。新增连接时需重新填写凭据。</p>
    <p v-if="versionChanged" role="alert">配置已在别处修改。此草稿基于旧版本，请返回列表核对最新配置。</p>
    <div class="target-edit__info">
      <label>目标名称<input v-model.trim="name" data-testid="sp-target-name" placeholder="如 备料测试表" maxlength="64" :disabled="saving"></label>
      <label>推送范围
        <select v-model="viewId" data-testid="sp-target-view" :disabled="saving">
          <option value="">本表所选记录</option>
          <option v-if="unknownView" :value="viewId" disabled>原视图不可用，请重新选择</option>
          <option v-for="view in views" :key="view.id" :value="view.id">仅限视图 · {{ view.name }}</option>
        </select>
      </label>
      <label><input v-model="enabled" type="checkbox" :disabled="saving" data-testid="sp-target-enabled"> 启用此配置</label>
    </div>

    <div v-if="catalog" class="target-edit__destination">
      <span>接收表单 <strong>{{ catalog.formUuid }}</strong> · {{ catalog.appType }}</span>
      <button
type="button" :disabled="saving" data-testid="sp-target-connection-toggle"
        :aria-expanded="showConnection" @click="showConnection = !showConnection">
        {{ showConnection ? '收起连接' : '查看连接' }}
      </button>
    </div>
    <StockPreparationYidaConnectionReuse
      v-show="!catalog || showConnection"
      :state="state" :session-client="sessionClient" :locked="saving" for-target
      :preset="target ? { ...target, connectionId: previous?.connectionId } : undefined"
      :restore="restoreDestination" @destination-change="selectDestination" @catalog-change="readCatalog"
    />
    <p v-if="!catalog && draft" role="status" data-testid="sp-target-draft-kept">已填的对应和选项暂时保留。重新读取同一张表单后，仍适用的会恢复。</p>
    <template v-if="catalog">
      <p v-if="duplicate" role="alert">此应用下的表单已登记，请返回列表，选择「关联本表」或「编辑」。</p>
      <p v-if="unavailable" role="alert">原配置中有已删除或不支持的宜搭字段，请按当前表单重新核对。</p>
      <p v-if="rereadNote" role="status" data-testid="sp-target-reread">{{ rereadNote }}</p>
      <StockPreparationYidaFieldMap
        v-model="rows" :fields="fields" :primary="primary" :saved="!!previous" :reread="!!rereadNote" :disabled="saving"
        :issue="mapping.issue" :unsupported="catalog.fields.length - rows.length"
      />
      <div class="target-edit__checks">
        <template v-if="!target">
          <label>人工审核编号 <input
v-model.trim="reviewRef" data-testid="sp-target-review"
            placeholder="填写本次审核的编号" maxlength="128" :disabled="saving"></label>
          <small>新表单登记后会占用一个目标名额，停用后仍保留。已有目标请直接关联。</small>
        </template>
        <label class="target-edit__check">
          <input v-model="confirmed" type="checkbox" data-testid="sp-target-confirm" :disabled="saving">
          我已对照宜搭表单，确认必填项都已对应，字段类型和选项一致。
        </label>
        <label v-if="!target" class="target-edit__check">
          <input v-model="register" type="checkbox" data-testid="sp-target-register-confirm" :disabled="saving">
          我确认登记此应用和表单，永久占用一个新目标名额。
        </label>
      </div>
      <p v-if="error" ref="errorNote" role="alert" tabindex="-1" class="target-edit__error" data-testid="sp-target-error">{{ error }}</p>
      <div class="target-edit__actions">
        <small>{{ error && !confirmed ? '处理后请重新勾选确认，再保存。' : saveHint || '仅保存到当前这张表，不会向宜搭发送记录。' }}</small>
        <button type="button" :disabled="saving" @click="close">取消</button>
        <button class="primary" type="button" data-testid="sp-target-save" :disabled="!maySave" @click="save">
          {{ saving ? '正在保存…' : target ? '保存配置' : '登记并保存配置' }}
        </button>
      </div>
    </template>
  </section>
</template>

<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, ref, shallowRef, watch } from 'vue'
import { randomUuid } from '../../../utils/uuid'
import { useYidaTargetEditDraft } from '../../../composables/useYidaTargetEditDraft'
import { YidaOwnerClientError, type YidaEditDestination, type YidaEditDraft, type YidaOwnerClient, type YidaOwnerTarget } from '../../../services/integration/yidaOwner'
import { validYidaConnectionName, type createYidaInitializationClient, type YidaInitializationState } from '../../../services/integration/yidaInitialization'
import StockPreparationYidaFieldMap from './StockPreparationYidaFieldMap.vue'
import { buildTargetMapping, droppedYidaRows, targetMappingRows, type YidaSheetMapping, type YidaTargetCatalog, type YidaTargetSetting } from '../../../services/integration/yidaTargetSettings'
import type { MetaField, MetaView } from '../../../multitable/types'
import StockPreparationYidaConnectionReuse from './StockPreparationYidaConnectionReuse.vue'

const props = defineProps<{
  state: YidaInitializationState
  sessionClient: () => ReturnType<typeof createYidaInitializationClient>
  client: YidaOwnerClient
  sheetId: string
  fields: readonly MetaField[]
  views: readonly MetaView[]
  targets: readonly YidaOwnerTarget[]
  existing?: YidaOwnerTarget
  previous?: YidaTargetSetting
  restored?: YidaEditDraft
  draftUnavailable?: boolean
}>()
const emit = defineEmits<{
  close: []
  busy: [busy: boolean]
  saved: [setting: YidaTargetSetting]
  registered: [targets: readonly YidaOwnerTarget[]]
  'draft-change': [targetRef: string, draft?: YidaEditDraft]
  'draft-warning': [message: string]
}>()
const initial = props.restored?.draft
const baseVersion = initial?.baseVersion ?? props.previous?.version ?? 0
const versionChanged = !!initial && baseVersion !== (props.previous?.version ?? 0)
const restoreDestination = initial && { appType: initial.appType, formUuid: initial.formUuid,
  connectionId: props.restored?.connectionRevoked ? '' : initial.connectionId }
const destination = shallowRef<YidaEditDestination>(restoreDestination ?? {
  connectionId: props.previous?.connectionId ?? '', appType: props.existing?.appType ?? '', formUuid: props.existing?.formUuid ?? '',
})
const target = shallowRef(props.existing)
const primary = computed(() => target.value?.slot === 1)
const showConnection = ref(false)
const name = ref(initial?.name ?? props.previous?.name ?? (primary.value ? '产品资料表' : ''))
const viewId = ref(initial?.viewId ?? props.previous?.viewId ?? ''), enabled = ref(initial?.enabled ?? props.previous?.enabled ?? true)
const reviewRef = ref(initial?.reviewRef ?? ''), confirmed = ref(false), register = ref(false), saving = ref(false), error = ref('')
const catalog = shallowRef<YidaTargetCatalog | null>(null)
// Input events bubble up from every field, including the credential inputs of the connection picker.
const touched = ref(false)
defineExpose({ dirty: touched, saving })
const rows = ref<YidaSheetMapping[]>([])
const unknownView = computed(() => !!viewId.value && !props.views.some(view => view.id === viewId.value))
const duplicate = computed(() => !target.value && props.targets.some(item => item.appType === catalog.value?.appType && item.formUuid === catalog.value?.formUuid))
const unavailable = computed(() => props.previous?.config.fieldMap.some(entry => !rows.value.some(row => row.target === entry.target)))
// Every re-read clears the catalog first. What was filled in waits here until the same form is read again.
const draft = shallowRef<{ appType: string; formUuid: string; rows: YidaSheetMapping[] } | null>(null)
if (initial?.rows.length) {
  draft.value = { appType: initial.appType, formUuid: initial.formUuid,
    rows: initial.rows.map(row => ({ ...row, label: row.target, requiredByForm: false })) }
}
const rereadNote = ref('')
function readCatalog(value: YidaTargetCatalog | null) {
  if (catalog.value) draft.value = { appType: catalog.value.appType, formUuid: catalog.value.formUuid, rows: rows.value }
  showConnection.value = false
  catalog.value = value
  if (value) touched.value = true
  const kept = value && draft.value?.appType === value.appType && draft.value.formUuid === value.formUuid ? draft.value.rows : []
  rows.value = value ? targetMappingRows(value, props.fields, primary.value, props.previous, kept) : []
  rereadNote.value = kept.length ? describeReread(kept) : ''
}
function describeReread(kept: readonly YidaSheetMapping[]) {
  const dropped = droppedYidaRows(kept, rows.value)
  const added = rows.value.filter(row => !kept.some(old => old.target === row.target)).length
  return (dropped.length
    ? `已重新读取表单。${dropped.map(label => `「${label}」`).join('')}已不在表单中或改了类型，原来的对应和选项已清除，其余已保留。`
    : '已重新读取表单，已填的对应和选项都已保留。') + (added ? `表单新增 ${added} 个字段，请核对。` : '')
}
const mapping = computed(() => {
  if (!catalog.value) return { issue: '', value: null }
  try { return { issue: '', value: buildTargetMapping(catalog.value, rows.value, props.fields, primary.value) } }
  catch (reason) { return { issue: reason instanceof Error ? reason.message : '请核对字段映射。', value: null } }
})
const saveHint = computed(() => {
  if (!validYidaConnectionName(name.value)) return '请填写有效的目标名称。'
  if (unknownView.value) return '请选择可用的推送范围。'
  if (duplicate.value) return '此表单已登记，请返回列表关联。'
  if (!mapping.value.value) return '请先完成上方的字段对应。'
  if (!target.value && !reviewRef.value) return '请填写人工审核编号。'
  if (!confirmed.value || (!target.value && !register.value)) return '核对后请勾选确认。保存不会发送记录。'
  return ''
})
const maySave = computed(() => !saving.value && !saveHint.value)
watch([name, viewId, enabled, reviewRef, catalog, rows], () => {
  confirmed.value = false; register.value = false; error.value = ''
}, { deep: true, flush: 'sync' })
const lifetime = new AbortController()
onBeforeUnmount(() => lifetime.abort())
// Keep the original scope even after registration. Retrying a failed save only needs the new target id.
const scope = props.restored?.targetRef ?? props.existing?.targetRef ?? ''
const autosave = useYidaTargetEditDraft({
  client: props.client, sheetId: props.sheetId, targetRef: scope, restored: props.restored,
  enabled: props.state.setupDraftsEnabled && !props.draftUnavailable, signal: lifetime.signal,
  changed: (key, item) => emit('draft-change', key, item),
  warn: message => emit('draft-warning', message),
  snapshot() {
    const { connectionId, appType, formUuid } = destination.value
    const kept = catalog.value ? rows.value
      : draft.value?.appType === appType && draft.value.formUuid === formUuid ? draft.value.rows : []
    return { name: name.value, viewId: viewId.value, enabled: enabled.value, reviewRef: reviewRef.value,
      connectionId, appType, formUuid, baseVersion, registeredTargetRef: scope ? '' : target.value?.targetRef ?? '',
      rows: kept.map(({ fieldId, source, target, control, optionsText, yidaRequired, selection }) => ({
        fieldId, source, target, control, optionsText, yidaRequired,
        ...(selection ? { selection: JSON.parse(JSON.stringify(selection)) as typeof selection } : {}),
      })) }
  },
})
const draftStatus = autosave.status
function selectDestination(value: YidaEditDestination, edited: boolean) {
  const previous = destination.value
  if (previous.connectionId === value.connectionId && previous.appType === value.appType && previous.formUuid === value.formUuid) return
  destination.value = value
  if (edited) autosave.changed()
}
watch([name, viewId, enabled, reviewRef], autosave.changed, { flush: 'sync' })
// Replacing rows during a read isn't a user edit. Choices and source edits mutate the current rows.
watch(rows, (value, old) => { if (value === old) autosave.changed() }, { deep: true, flush: 'sync' })
async function close() {
  if (autosave.syncing()) {
    saving.value = true; emit('busy', true)
    await autosave.flush()
    if (lifetime.signal.aborted) return
    saving.value = false; emit('busy', false)
    if (autosave.failed()) return
  }
  emit('close')
}
let registrationUncertain = false
const errorNote = ref<HTMLElement | null>(null)
// The server answers with a closed code only. Each sentence names what the owner can do about that code.
const saveFailures: Readonly<Record<string, string>> = {
  YIDA_INITIALIZATION_CONFLICT: '没有保存。可能是所选连接的凭据、组织 ID，或项目号、物料编码等关键字段的对应与登记此目标时不一致，也可能是配置已在别处改过。请先返回列表刷新，再用登记时的连接和字段对应重试。',
  YIDA_INITIALIZATION_FORM_READ_REQUIRED: '没有保存。表单字段的读取结果已过期，或与当前的字段对应不符。请点「查看连接」重新读取表单字段，仍适用的对应和选项会保留。',
  YIDA_SETTING_CHANGED: '没有保存。此配置已被别处修改。请返回列表并刷新，打开最新配置后再改。',
  YIDA_SETTING_EXISTS: '没有保存。本表已有这张宜搭表单的推送配置。请返回列表并刷新，点「编辑」修改。',
  YIDA_SETTING_CONNECTION_CHANGED: '没有保存。所选连接刚刚更新过。请点「查看连接」重新读取表单字段，仍适用的对应和选项会保留。',
  YIDA_SETTING_TARGET_MISMATCH: '没有保存。所选连接的凭据、执行人或组织 ID 与登记此目标时不一致。请点「查看连接」，换回登记时使用的连接。',
  YIDA_INITIALIZATION_CONNECTION_REVOKED: '没有保存。所选的宜搭连接已停用或已被删除，请点「查看连接」换一个可用的连接。',
  YIDA_INITIALIZATION_APP_MISMATCH: '没有保存。所选连接属于另一个宜搭应用，请点「查看连接」选择此表单所在应用的连接。',
  YIDA_INITIALIZATION_INPUT: '没有保存。有字段对应或选项不符合要求，请核对必填项、字段类型和宜搭选项。',
  YIDA_OWNER_HTTP_INPUT: '没有保存。有字段对应或选项不符合要求，请核对必填项、字段类型和宜搭选项。',
  YIDA_CONNECTION_TEST_DISABLED: '没有保存。保存连接、测试连接或读取表单字段的开关未开启，请联系平台管理员。',
}
// Only the product form also seals which fields identify a record.
const primaryMismatch = '没有保存。所选连接的凭据、执行人或组织 ID，或项目号、图号等关键字段的对应，与登记此目标时不一致。请换回登记时使用的连接和对应。'
async function save() {
  const data = mapping.value.value, directory = catalog.value
  if (!maySave.value || !data || !directory) return
  const { signal } = lifetime
  saving.value = true; emit('busy', true); error.value = ''
  try {
    if (props.state.setupDraftsEnabled) await autosave.flush()
    if (signal.aborted) return
    const { connectionId } = directory
    if (!target.value) {
      if (registrationUncertain) {
        const latest = await props.client.targets(signal)
        if (signal.aborted) return
        emit('registered', latest)
        target.value = latest.find(t => t.appType === directory.appType && t.formUuid === directory.formUuid)
      }
      if (!target.value) {
        registrationUncertain = true
        const created = await props.client.registerTarget({ commandId: randomUuid(), connectionId, reviewRef: reviewRef.value,
          config: data.config }, signal)
        if (signal.aborted) return
        target.value = created.target
        emit('registered', created.targets)
      }
      if (props.state.setupDraftsEnabled) {
        autosave.changed()
        await autosave.flush()
        if (signal.aborted) return
      }
    }
    const saved = await props.client.saveSetting({
      sheetId: props.sheetId, targetRef: target.value.targetRef, expectedVersion: baseVersion,
      name: name.value, enabled: enabled.value, connectionId, ...data, confirmRequired: true,
      ...(viewId.value ? { viewId: viewId.value } : {}),
    }, signal)
    if (props.state.setupDraftsEnabled) await autosave.remove()
    if (!signal.aborted) emit('saved', saved)
  } catch (reason) {
    if (signal.aborted) return
    const refusal: { code: string; reason?: string } = reason instanceof YidaOwnerClientError ? reason : { code: '' }
    const code = refusal.reason ?? refusal.code
    confirmed.value = false; register.value = false
    error.value = !target.value ? '未确认登记结果。请刷新目标列表核对后再操作。'
      : code === 'YIDA_SETTING_TARGET_MISMATCH' && primary.value ? primaryMismatch
      : Object.hasOwn(saveFailures, code) ? saveFailures[code]
        : code.endsWith('_DENIED') ? '没有保存此配置的权限。'
          : '未确认配置保存结果。请刷新列表核对，必要时重新读表。已登记的目标无需再次登记。'
    void nextTick(() => {
      errorNote.value?.scrollIntoView?.({ block: 'center' })
      errorNote.value?.focus({ preventScroll: true })
    })
  } finally {
    if (!signal.aborted) { saving.value = false; emit('busy', false) }
  }
}
</script>

<style scoped>
.target-edit { display: grid; grid-template-columns: minmax(0, 1fr); gap: 14px; }
.target-edit p { margin: 0; }
.target-edit header, .target-edit__info, .target-edit__check, .target-edit__destination, .target-edit__actions {
  display: flex; align-items: center; flex-wrap: wrap; gap: 10px;
}
.target-edit header, .target-edit__destination { justify-content: space-between; }
.target-edit header strong { font-size: 16px; }
.target-edit__info label { display: flex; align-items: center; gap: 8px; min-width: 0; white-space: nowrap; }
.target-edit__info label:not(:last-child) { flex: 1 1 235px; }
.target-edit__info select, .target-edit__info input:not([type="checkbox"]) { flex: 1; width: 0; }
.target-edit__destination { padding: 8px 12px; border-radius: 8px; background: var(--ms-bg-page); font-size: 13px; }
.target-edit__checks { display: grid; gap: 8px; }
.target-edit__check { flex-wrap: nowrap; align-items: flex-start; gap: 7px; }
.target-edit__check input { transform: translateY(2px); }
.target-edit__actions { border-top: 1px solid var(--ms-border-light); padding-top: 12px; justify-content: flex-end; }
.target-edit small { color: var(--ms-text-2); font-size: 13px; }
.target-edit__actions small { margin-right: auto; }
.target-edit__error { padding: 10px 12px; border: 1px solid currentColor; border-radius: 8px; line-height: 1.6; }
</style>
