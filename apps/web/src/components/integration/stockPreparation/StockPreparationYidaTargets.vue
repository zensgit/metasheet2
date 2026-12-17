<template>
  <div v-if="state && client" class="sp-yida-targets">
    <button ref="opener" class="sp-yida-targets__open" type="button" data-testid="sp-target-open" @click="open">
      宜搭推送与配置<span v-if="selectedIds.length">（已选 {{ selectedIds.length }} 条）</span>
    </button>
    <Teleport to="body">
      <div v-if="opened" v-show="visible" class="sp-yida-targets__overlay" @click.self="close">
        <section
          ref="dialog" class="sp-yida-targets__panel" role="dialog" aria-modal="true" aria-label="宜搭推送与配置"
          tabindex="-1" data-testid="sp-target-dialog" @keydown="keydown"
        >
          <header class="sp-yida-targets__header">
            <h3>宜搭推送与配置</h3>
            <button type="button" :disabled="blocked" data-testid="sp-target-close" @click="close">关闭</button>
          </header>
          <div class="sp-yida-targets__body">
            <StockPreparationYidaTargetEditor
              v-if="editing" :state="state" :client="client" :session-client="sessionClient" :sheet-id="sheetId"
              :views="views" :fields="fields" :targets="targets" :existing="editing.target" :previous="editing.setting"
              @registered="targets = $event" @busy="busy = $event" @close="editing = null" @saved="saved"
            />
            <div v-show="!editing" class="sp-yida-targets__content">
              <div class="sp-yida-targets__tools">
                <strong>本表已配置 {{ settings.length }} 个目标</strong>
                <button type="button" data-testid="sp-target-reload" :disabled="blocked" @click="load">刷新列表</button>
                <button
                  v-if="canEdit" type="button" data-testid="sp-target-add" :disabled="blocked || !loaded || targets.length >= 16"
                  @click="edit()"
                >添加目标</button>
              </div>
              <p v-if="!canEdit">新增或修改映射需要同时开启“保存及复用连接”“测试连接”和“读取表单字段”。</p>
              <p v-if="error" role="alert">{{ error }}</p>
              <p v-if="notice" role="status">{{ notice }}</p>
              <p v-if="busy && !loaded" role="status">正在读取当前表配置…</p>
              <template v-if="loaded">
                <StockPreparationYidaSourceRows
                  v-if="state.sendEnabled && availableRows" :key="sourceVersion" :rows="sourceRows"
                  :selected-ids="sourceIds" :disabled="blocked" @select="manualIds = $event"
                />
                <article v-for="{ target, setting } in entries" :key="target.targetRef" class="sp-yida-targets__entry">
                  <div class="sp-yida-targets__tools">
                    <label v-if="setting">
                      <input
                        v-model="picked" :data-testid="'sp-target-pick-' + target.slot" type="checkbox" :value="target.targetRef"
                        :disabled="blocked || !state.sendEnabled || !setting.enabled"
                      >
                      <strong>{{ setting.name }}</strong>
                    </label>
                    <strong v-else>目标 {{ target.slot }}</strong>
                    <span class="sp-yida-targets__state" :data-enabled="!!setting?.enabled">
                      {{ !setting ? '已登记，未关联本表' : setting.enabled ? '已启用' : '已停用' }}
                    </span>
                    <button
                      v-if="canEdit" type="button" :disabled="blocked" :data-testid="'sp-target-edit-' + target.slot"
                      @click="edit(target, setting)"
                    >{{ setting ? '编辑' : '关联本表' }}</button>
                    <button
                      v-if="setting" type="button" :data-testid="'sp-target-toggle-' + target.slot" :disabled="blocked"
                      @click="toggle(setting)"
                    >{{ setting.enabled ? '停用' : '启用' }}</button>
                  </div>
                  <p>{{ target.appType }} / {{ target.formUuid }}</p>
                  <details v-if="setting" :data-testid="'sp-target-mapping-' + target.slot">
                    <summary>
                      {{ setting.viewId ? views.find(v => v.id === setting.viewId)?.name ?? '视图不可用' : '来源表所选记录' }}
                      · {{ setting.columns.length }} 列 · 配置 v{{ setting.version }}
                    </summary>
                    <ul>
                      <li v-for="field in setting.config.fieldMap" :key="field.target">
                        {{ columnName(setting, field.source) }} → {{ field.target }}{{ field.required ? '（必填）' : '' }}
                      </li>
                    </ul>
                  </details>
                </article>
                <p v-if="!state.sendEnabled">发送开关未开启，当前仅可管理配置。</p>
                <p v-else-if="!availableRows && !selectedIds.length">请关闭窗口，在当前多维表勾选要推送的记录后再打开。</p>
              </template>
              <StockPreparationYidaTargetDelivery
                v-if="state.sendEnabled" :key="sourceVersion" :client="client" :settings="selectedSettings" :fields="fields"
                :selected-ids="sourceIds" :labels="sourceLabels" @busy="delivering = $event" @hide-label="hiddenLabels.add($event)"
              />
            </div>
          </div>
        </section>
      </div>
    </Teleport>
  </div>
</template>

<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, shallowRef, watch } from 'vue'
import { createYidaInitializationClient, type YidaInitializationState } from '../../../services/integration/yidaInitialization'
import { createYidaOwnerClient, YidaOwnerClientError, type YidaOwnerClient, type YidaOwnerTarget } from '../../../services/integration/yidaOwner'
import type { YidaTargetSetting } from '../../../services/integration/yidaTargetSettings'
import type { MetaField, MetaView } from '../../../multitable/types'
import StockPreparationYidaSourceRows from './StockPreparationYidaSourceRows.vue'
import StockPreparationYidaTargetEditor from './StockPreparationYidaTargetEditor.vue'
import StockPreparationYidaTargetDelivery from './StockPreparationYidaTargetDelivery.vue'

const props = defineProps<{
  sheetId: string
  fields: readonly MetaField[]
  views: readonly MetaView[]
  availableRows?: readonly { id: string; label: string }[]
  selectedIds: readonly string[]
  labels: Readonly<Record<string, string>>
}>()
const opener = ref<HTMLButtonElement>(), dialog = ref<HTMLElement>()
const visible = ref(false), opened = ref(false), busy = ref(false), loaded = ref(false)
const delivering = ref(false)
const blocked = computed(() => busy.value || delivering.value)
const sourceVersion = ref(0)
const manualIds = ref<string[] | null>(null)
const hiddenLabels = ref(new Set<string>())
const sourceRows = computed(() => {
  const rows = new Map<string, { id: string; label: string }>()
  for (const { id, label } of props.availableRows ?? []) {
    if (id) rows.set(id, { id, label: hiddenLabels.value.has(id) ? id : label || id })
  }
  return [...rows.values()]
})
const sourceLabels = computed(() => props.availableRows
  ? Object.fromEntries(sourceRows.value.map(row => [row.id, row.label])) : props.labels)
const sourceIds = computed(() => {
  if (!props.availableRows) return props.selectedIds
  const ids = new Set(manualIds.value ?? props.selectedIds)
  return sourceRows.value.filter(row => ids.has(row.id)).map(row => row.id)
})
// A new page or access scope invalidates even a matching record id. Dispose the previous
// delivery (including historical field values) and abort any remaining requests.
function resetSource() {
  if (delivering.value) notice.value = '来源记录已变化，本次清单已清除。已发出的请求可能仍在处理，请先核对结果。'
  sourceVersion.value++
  delivering.value = false
  manualIds.value = visible.value ? [] : null
}
// Collapsing a group also changes availableRows. Keep rejected titles hidden for
// this sheet/view session even when the grid still holds the old display value.
watch(() => props.availableRows, resetSource)
const targets = shallowRef<readonly YidaOwnerTarget[]>([]), settings = shallowRef<readonly YidaTargetSetting[]>([])
const picked = ref<string[]>([]), error = ref(''), notice = ref('')
const editing = shallowRef<{ target?: YidaOwnerTarget; setting?: YidaTargetSetting } | null>(null)
const state = shallowRef<YidaInitializationState>(), client = shallowRef<YidaOwnerClient>()
let initialization: ReturnType<typeof createYidaInitializationClient> | undefined
const lifetime = new AbortController()
const { signal } = lifetime
const canEdit = computed(() => state.value?.savedConnectionsEnabled && state.value.connectionTestEnabled && state.value.formFieldsReadEnabled)
const entries = computed(() => targets.value.map(target => ({ target, setting: settings.value.find(s => s.targetRef === target.targetRef) })))
const selectedSettings = computed(() => loaded.value ? settings.value.filter(s => s.enabled && picked.value.includes(s.targetRef)) : [])
function clear() {
  lifetime.abort()
  initialization?.dispose(); client.value?.dispose()
  state.value = undefined; client.value = undefined
  visible.value = false; editing.value = null; targets.value = []; settings.value = []; picked.value = []
  error.value = ''; notice.value = ''
}
function sessionClient() {
  if (!initialization || signal.aborted) throw new Error('Session changed')
  initialization.assertCurrentSession()
  return initialization
}
onMounted(async () => {
  try {
    initialization = createYidaInitializationClient({ onInvalidated: clear })
    const observed = await initialization.observe(signal)
    if (signal.aborted || observed.status !== 'initialized' || !observed.multiTargetEnabled) { clear(); return }
    client.value = createYidaOwnerClient({ onInvalidated: clear })
    state.value = observed
  } catch { clear() }
})
onBeforeUnmount(clear)
async function open() {
  opened.value = true; visible.value = true
  await nextTick(); dialog.value?.focus()
  await load()
}
function close() {
  if (blocked.value) return
  editing.value = null; visible.value = false; loaded.value = false
  manualIds.value = null; opener.value?.focus()
}
function keydown(event: KeyboardEvent) {
  if (event.key === 'Escape') { event.stopPropagation(); close(); return }
  if (event.key !== 'Tab') return
  const controls = [...(dialog.value?.querySelectorAll<HTMLElement>('button:enabled,input:enabled,select:enabled,textarea:enabled,summary') ?? [])]
    .filter(element => element.getClientRects().length)
  const first = controls[0], last = controls[controls.length - 1]
  if (!first) { event.preventDefault(); dialog.value?.focus() }
  else if (event.shiftKey && (document.activeElement === first || document.activeElement === dialog.value)) { event.preventDefault(); last?.focus() }
  else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first.focus() }
}
function columnName(setting: YidaTargetSetting, source: string) {
  const column = setting.columns.find(c => c.source === source)
  return props.fields.find(f => f.id === column?.fieldId)?.name ?? '列不可用'
}
async function load() {
  if (!client.value || signal.aborted || blocked.value) return
  busy.value = true; loaded.value = false; error.value = ''; notice.value = ''
  try {
    const list = await client.value.targets(signal)
    const configured = await client.value.listSettings(props.sheetId, signal)
    if (signal.aborted) return
    if (configured.some(s => !list.some(t => t.targetRef === s.targetRef && t.appType === s.config.target.appType
      && t.formUuid === s.config.target.formUuid))) throw new Error()
    targets.value = list; settings.value = configured
    picked.value = picked.value.filter(key => configured.some(setting => setting.targetRef === key && setting.enabled))
    loaded.value = true
  } catch {
    resetSource()
    error.value = '无法读取本表的宜搭目标，请检查备料表的读取与导出权限、目标登记和多目标开关。'
  } finally { busy.value = false }
}
function edit(target?: YidaOwnerTarget, setting?: YidaTargetSetting) {
  if (blocked.value || !loaded.value || !canEdit.value) return
  editing.value = { target, setting }; notice.value = ''; error.value = ''
}
function saved(setting: YidaTargetSetting) {
  settings.value = [...settings.value.filter(s => s.targetRef !== setting.targetRef), setting]
  picked.value = picked.value.filter(key => key !== setting.targetRef)
  editing.value = null; notice.value = `已保存「${setting.name}」的配置，未发送数据。`
}
async function toggle(setting: YidaTargetSetting) {
  if (!client.value || blocked.value || signal.aborted) return
  busy.value = true; error.value = ''; notice.value = ''
  try {
    const next = await client.value.setSettingState({ sheetId: props.sheetId, targetRef: setting.targetRef,
      expectedVersion: setting.version, enabled: !setting.enabled }, signal)
    if (!signal.aborted) saved(next)
  } catch (reason) {
    loaded.value = false
    error.value = reason instanceof YidaOwnerClientError && reason.code.endsWith('_CONFLICT')
      ? '配置已在其他页面修改，请刷新列表。' : '未确认启停结果，请刷新列表核对。'
  } finally { busy.value = false }
}
</script>

<style scoped>
.sp-yida-targets__open { border: 1px solid var(--ms-border-light, #d5dae1); border-radius: 6px; background: var(--ms-bg-surface, white); padding: 6px 12px; color: inherit; cursor: pointer; }
.sp-yida-targets__overlay { position: fixed; inset: 0; z-index: 2200; display: grid; grid-template-columns: minmax(0, 1fr); place-items: center; padding: 16px; background: rgb(15 23 42 / 36%); }
.sp-yida-targets__panel { display: flex; flex-direction: column; width: min(940px, 100%); max-height: min(88vh, 920px); min-width: 0; font-size: 14px; line-height: 1.5; overflow-wrap: anywhere; background: var(--ms-bg-card); color: var(--ms-text-1); border-radius: 12px; box-shadow: 0 18px 60px rgb(15 23 42 / 18%); }
.sp-yida-targets__header, .sp-yida-targets__tools { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; }
.sp-yida-targets__header { padding: 14px 18px; border-bottom: 1px solid var(--ms-border-light, #d5dae1); justify-content: space-between; }
.sp-yida-targets__header h3 { font-size: var(--ms-font-size-section-title); margin: 0; }
.sp-yida-targets__body { overflow: auto; overscroll-behavior: contain; padding: 16px 18px; }
.sp-yida-targets__tools > strong:first-child, .sp-yida-targets__state { margin-right: auto; }
.sp-yida-targets__tools label, .sp-yida-targets__state { display: inline-flex; align-items: center; gap: 6px; }
.sp-yida-targets__state { color: var(--ms-text-2); font-size: 13px; }
.sp-yida-targets__state::before { content: ''; width: 7px; height: 7px; border-radius: 50%; background: var(--ms-text-3); }
.sp-yida-targets__state[data-enabled="true"]::before { background: var(--ms-color-success); }
.sp-yida-targets__content { display: grid; grid-template-columns: minmax(0, 1fr); gap: 12px; }
.sp-yida-targets__entry { padding: 10px 12px; border-radius: 8px; background: var(--ms-bg-page); }
.sp-yida-targets__entry p { margin: 6px 0; font-size: 13px; color: var(--ms-text-2); }
.sp-yida-targets__panel :deep(button), .sp-yida-targets__panel :deep(select), .sp-yida-targets__panel :deep(input:not([type="checkbox"])) { box-sizing: border-box; max-width: 100%; min-width: 0; min-height: 34px; font: inherit; padding: 5px 10px; border: 1px solid var(--ms-border-light, #d5dae1); border-radius: 6px; background: var(--ms-bg-surface, white); color: inherit; }
.sp-yida-targets__panel :deep(input[type="checkbox"]) { margin: 0; width: 16px; height: 16px; flex: none; vertical-align: middle; accent-color: var(--ms-color-primary); }
.sp-yida-targets__panel :deep(button:not(:disabled):hover) { border-color: var(--ms-color-primary); }
.sp-yida-targets__panel :deep(button:not(:disabled)), .sp-yida-targets__panel :deep(summary) { cursor: pointer; }
.sp-yida-targets__panel :deep(button:disabled) { color: var(--ms-color-info); background: var(--ms-bg-page); cursor: not-allowed; }
.sp-yida-targets__panel :deep(.primary:enabled) { background: var(--ms-color-primary, #2563eb); color: white; border-color: transparent; }
.sp-yida-targets__panel :deep([role="alert"]) { color: var(--ms-color-danger, #b42318); }
@media (max-width: 600px) {
  .sp-yida-targets__overlay { padding: 8px; }
  .sp-yida-targets__panel { max-height: 94vh; max-height: 94dvh; }
  .sp-yida-targets__body, .sp-yida-targets__header { padding: 12px; }
  .sp-yida-targets__tools { gap: 8px; }
}
</style>
