<template>
  <section class="target-edit" data-testid="sp-yida-target-editor">
    <header>
      <strong>{{ target ? '配置目标 ' + target.slot + ' · ' + target.formUuid : '添加宜搭目标' }}</strong>
      <button type="button" :disabled="saving" data-testid="sp-target-cancel" @click="emit('close')">返回列表</button>
    </header>
    <div class="target-edit__info">
      <label>目标名称<input v-model.trim="name" data-testid="sp-target-name" maxlength="64" :disabled="saving"></label>
      <label>来源范围
        <select v-model="viewId" data-testid="sp-target-view" :disabled="saving">
          <option value="">来源表所选记录</option>
          <option v-if="unknownView" :value="viewId" disabled>原视图不可用，请重新选择</option>
          <option v-for="view in views" :key="view.id" :value="view.id">仅限视图 · {{ view.name }}</option>
        </select>
      </label>
      <label><input v-model="enabled" type="checkbox" :disabled="saving" data-testid="sp-target-enabled"> 启用此配置</label>
    </div>
    <StockPreparationYidaConnectionReuse
      :state="state" :session-client="sessionClient" :locked="saving" for-target
      :preset="target ? { ...target, connectionId: previous?.connectionId } : undefined"
      @catalog-change="readCatalog"
    />
    <template v-if="catalog">
      <p v-if="primary">产品资料表沿用七项身份字段和数量。请核对备料字段、来源列和宜搭组件。</p>
      <p v-else>选择要发送的来源列，留空的字段不发送。服务端独立保存去重标识，无需给宜搭增加接收列。</p>
      <p v-if="catalog.fields.length !== rows.length">{{ catalog.fields.length - rows.length }} 个子表或不支持的组件无法映射。</p>
      <div class="target-edit__scroll">
        <table>
          <thead><tr><th>宜搭字段</th><th v-if="primary">备料字段</th><th>来源列</th><th>宜搭必填</th></tr></thead>
          <tbody>
            <tr v-for="row in rows" :key="row.target">
              <td>
                {{ row.label }} <small>{{ row.target }} <span>· {{ controls[row.control] }}</span></small>
                <textarea
                  v-if="row.control === 'select' || row.control === 'radio'" v-model="row.optionsText" rows="2"
                  :aria-label="row.label + ' 可选值'" placeholder="可选值，每行一项" :disabled="saving"
                />
              </td>
              <td v-if="primary">
                <select v-model="row.source" :disabled="saving" :aria-label="row.label + ' 备料字段'">
                  <option value="">请选择</option>
                  <option v-for="field in standardFields(row)" :key="field.source" :value="field.source">{{ field.label }}</option>
                </select>
              </td>
              <td>
                <select
                  v-model="row.fieldId" :data-testid="`sp-target-column-${row.target}`" :disabled="saving"
                  :aria-label="row.label + ' 来源列'"
                >
                  <option value="">不发送</option>
                  <option v-if="row.fieldId && !columns(row).some(f => f.id === row.fieldId)" :value="row.fieldId" disabled>原列不可用</option>
                  <option v-for="field in columns(row)" :key="field.id" :value="field.id">{{ field.name }}</option>
                </select>
              </td>
              <td>
                <input
                  v-model="row.yidaRequired" type="checkbox" :aria-label="row.label + ' 宜搭必填'"
                  :data-testid="`sp-target-required-${row.target}`" :disabled="saving || row.requiredByForm"
                >
                <small v-if="row.requiredByForm">表单要求</small>
              </td>
            </tr>
          </tbody>
        </table>
      </div>
      <p v-if="mapping.issue" role="status">{{ mapping.issue }}</p>
      <p v-if="duplicate" role="alert">此应用下的表单已登记，请返回列表编辑对应目标。</p>
      <p v-if="unavailable" role="alert">原映射包含已删除或不支持的宜搭字段，请按当前目录重新配置。</p>
      <label class="target-edit__check">
        <input v-model="confirmed" type="checkbox" data-testid="sp-target-confirm" :disabled="saving">
        我已对照宜搭核实目录未注明的必填项，确认所有必填项均已映射，选项和列类型一致。
      </label>
      <template v-if="!target">
        <label>人工审核编号<input v-model.trim="reviewRef" data-testid="sp-target-review" maxlength="128" :disabled="saving"></label>
        <label class="target-edit__check">
          <input v-model="register" type="checkbox" data-testid="sp-target-register-confirm" :disabled="saving">
          我确认登记此应用和表单，永久占用一个新目标槽位。停用配置不会释放槽位。
        </label>
      </template>
      <button class="primary" type="button" data-testid="sp-target-save" :disabled="!maySave" @click="save">
        {{ saving ? '正在保存…' : target ? '保存此目标配置' : '登记并保存此目标' }}
      </button>
      <small>登记与保存不会向宜搭发送业务记录。</small>
    </template>
    <p v-if="error" role="alert">{{ error }}</p>
  </section>
</template>

<script setup lang="ts">
import { computed, onBeforeUnmount, ref, shallowRef, watch } from 'vue'
import { randomUuid } from '../../../utils/uuid'
import { YidaOwnerClientError, type YidaOwnerClient, type YidaOwnerTarget } from '../../../services/integration/yidaOwner'
import { validYidaConnectionName, type createYidaInitializationClient, type YidaInitializationState } from '../../../services/integration/yidaInitialization'
import { STOCK_PREP_YIDA_SOURCE_FIELDS } from '../../../services/integration/yidaSetupMapping'
import { buildTargetMapping, sourceColumnType, targetMappingRows, type YidaSheetMapping, type YidaTargetCatalog, type YidaTargetSetting } from '../../../services/integration/yidaTargetSettings'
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
const controls = { text: '文本', number: '数字', select: '下拉单选', radio: '单选' }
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
function columns(row: YidaSheetMapping) {
  return visible.value.filter(field => sourceColumnType(field) === (row.control === 'number' ? 'number' : 'string'))
}
function standardFields(row: YidaSheetMapping) {
  return STOCK_PREP_YIDA_SOURCE_FIELDS.filter(item => item.type === (row.control === 'number' ? 'number' : 'string'))
}
function readCatalog(value: YidaTargetCatalog | null) {
  catalog.value = value
  rows.value = value ? targetMappingRows(value, visible.value, primary.value, props.previous) : []
}
const mapping = computed(() => {
  if (!catalog.value) return { issue: '', value: null }
  try { return { issue: '', value: buildTargetMapping(catalog.value, rows.value, visible.value, primary.value) } }
  catch (reason) { return { issue: reason instanceof Error ? reason.message : '请核对字段映射。', value: null } }
})
const maySave = computed(() => !saving.value && !!mapping.value.value && validYidaConnectionName(name.value)
  && !unknownView.value && !duplicate.value && confirmed.value
  && (!!target.value || (register.value && reviewRef.value.length > 0)))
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
.target-edit { display: grid; grid-template-columns: minmax(0, 1fr); gap: 12px; }
.target-edit p { margin: 0; }
.target-edit header, .target-edit__info, .target-edit__check { display: flex; align-items: center; flex-wrap: wrap; gap: 10px; }
.target-edit header { justify-content: space-between; }
.target-edit__info label { display: flex; align-items: center; gap: 8px; min-width: 0; white-space: nowrap; }
.target-edit__check { flex-wrap: nowrap; align-items: flex-start; gap: 6px; }
.target-edit__check input { align-self: flex-start; transform: translateY(2px); }
.target-edit__scroll { overflow-x: auto; }
.target-edit table { width: 100%; table-layout: fixed; border-collapse: collapse; }
.target-edit th, .target-edit td { text-align: left; padding: 6px 8px; border-bottom: 1px solid var(--ms-border-light); }
.target-edit th { background: var(--ms-bg-page); }
.target-edit th:last-child, .target-edit td:last-child { width: 18%; text-align: center; }
.target-edit td select { width: 100%; }
.target-edit small { display: block; color: var(--ms-text-2); font-size: 12px; }
.target-edit small span { white-space: nowrap; }
.target-edit textarea { display: block; width: 100%; }
.target-edit button.primary { justify-self: start; }
@media (max-width: 600px) {
  .target-edit th, .target-edit td { padding: 5px 4px; }
  .target-edit th:last-child, .target-edit td:last-child { width: 60px; }
  .target-edit td select { padding-inline: 4px; }
}
</style>
