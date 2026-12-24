<template>
  <section class="target-edit" data-testid="sp-yida-target-editor">
    <header>
      <strong>{{ !target ? '添加宜搭目标' : previous ? '编辑推送配置' : '关联本表' }}</strong>
      <button type="button" :disabled="saving" data-testid="sp-target-cancel" @click="emit('close')">返回列表</button>
    </header>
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
      @catalog-change="readCatalog"
    />
    <template v-if="catalog">
      <p v-if="duplicate" role="alert">此应用下的表单已登记，请返回列表，选择「关联本表」或「编辑」。</p>
      <p v-if="unavailable" role="alert">原配置中有已删除或不支持的宜搭字段，请按当前表单重新核对。</p>
      <StockPreparationYidaFieldMap
        v-model="rows" :fields="visible" :primary="primary" :saved="!!previous" :disabled="saving"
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
      <div class="target-edit__actions">
        <small>{{ saveHint || '仅保存配置，不会向宜搭发送记录。' }}</small>
        <button type="button" :disabled="saving" @click="emit('close')">取消</button>
        <button class="primary" type="button" data-testid="sp-target-save" :disabled="!maySave" @click="save">
          {{ saving ? '正在保存…' : target ? '保存配置' : '登记并保存配置' }}
        </button>
      </div>
    </template>
    <p v-if="error" role="alert">{{ error }}</p>
  </section>
</template>

<script setup lang="ts">
import { computed, onBeforeUnmount, ref, shallowRef, watch } from 'vue'
import { randomUuid } from '../../../utils/uuid'
import { YidaOwnerClientError, type YidaOwnerClient, type YidaOwnerTarget } from '../../../services/integration/yidaOwner'
import { validYidaConnectionName, type createYidaInitializationClient, type YidaInitializationState } from '../../../services/integration/yidaInitialization'
import StockPreparationYidaFieldMap from './StockPreparationYidaFieldMap.vue'
import { buildTargetMapping, targetMappingRows, type YidaSheetMapping, type YidaTargetCatalog, type YidaTargetSetting } from '../../../services/integration/yidaTargetSettings'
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
}>()
const emit = defineEmits<{
  close: []
  busy: [busy: boolean]
  saved: [setting: YidaTargetSetting]
  registered: [targets: readonly YidaOwnerTarget[]]
}>()
const target = shallowRef(props.existing)
const primary = computed(() => target.value?.slot === 1)
const showConnection = ref(false)
const name = ref(props.previous?.name ?? (primary.value ? '产品资料表' : ''))
const viewId = ref(props.previous?.viewId ?? ''), enabled = ref(props.previous?.enabled ?? true)
const reviewRef = ref(''), confirmed = ref(false), register = ref(false), saving = ref(false), error = ref('')
const catalog = shallowRef<YidaTargetCatalog | null>(null)
const rows = ref<YidaSheetMapping[]>([])
const unknownView = computed(() => !!viewId.value && !props.views.some(view => view.id === viewId.value))
const duplicate = computed(() => !target.value && props.targets.some(item => item.appType === catalog.value?.appType && item.formUuid === catalog.value?.formUuid))
const unavailable = computed(() => props.previous?.config.fieldMap.some(entry => !rows.value.some(row => row.target === entry.target)))
const visible = computed(() => {
  const hidden = props.views.find(view => view.id === viewId.value)?.hiddenFieldIds ?? []
  return props.fields.filter(field => !hidden.includes(field.id))
})
function readCatalog(value: YidaTargetCatalog | null) {
  showConnection.value = false
  catalog.value = value
  rows.value = value ? targetMappingRows(value, visible.value, primary.value, props.previous) : []
}
const mapping = computed(() => {
  if (!catalog.value) return { issue: '', value: null }
  try { return { issue: '', value: buildTargetMapping(catalog.value, rows.value, visible.value, primary.value) } }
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
let registrationUncertain = false
async function save() {
  const data = mapping.value.value, directory = catalog.value
  if (!maySave.value || !data || !directory) return
  const { signal } = lifetime
  saving.value = true; emit('busy', true); error.value = ''
  try {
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
    }
    const saved = await props.client.saveSetting({
      sheetId: props.sheetId, targetRef: target.value.targetRef, expectedVersion: props.previous?.version ?? 0,
      name: name.value, enabled: enabled.value, connectionId, ...data, confirmRequired: true,
      ...(viewId.value ? { viewId: viewId.value } : {}),
    }, signal)
    if (!signal.aborted) emit('saved', saved)
  } catch (reason) {
    if (signal.aborted) return
    const code = reason instanceof YidaOwnerClientError ? reason.code : ''
    confirmed.value = false; register.value = false
    error.value = !target.value ? '未确认登记结果。请刷新目标列表核对后再操作。'
      : code.endsWith('_CONFLICT') ? '目标或映射已变更，请返回列表刷新后再编辑。'
        : code.endsWith('_DENIED') ? '没有保存此配置的权限。'
          : '未确认配置保存结果。请刷新列表核对，必要时重新读表。已登记的目标无需再次登记。'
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
</style>
