<template>
  <div v-if="state && client" class="sp-yida-targets">
    <MtPopover :open="menuOpen" @update:open="toggleMenu">
      <template #trigger>
        <MtButton
          ref="pushButton" variant="primary" data-testid="sp-push-open" :title="pushTitle" :aria-label="pushTitle"
          :aria-expanded="menuOpen" aria-haspopup="dialog" :disabled="visible || (blocked && !menuOpen)"
        >推送 <span aria-hidden="true">▾</span></MtButton>
      </template>
      <section
        ref="menu" class="sp-yida-targets__menu sp-yida-targets__controls" data-testid="sp-push-menu" role="dialog" aria-label="选择推送目标"
        tabindex="-1" @keydown.esc.stop="dismissMenu"
      >
        <strong>宜搭目标 · 可多选</strong>
        <p v-if="busy" role="status">正在读取当前表配置…</p>
        <p v-else-if="error" role="alert">{{ error }}</p>
        <template v-else-if="loaded">
          <p v-if="!enabledEntries.length">本表尚未启用推送目标。</p>
          <div v-else class="sp-yida-targets__choices">
            <label v-for="{ target, setting } in enabledEntries" :key="target.targetRef">
              <input
                v-model="picked" type="checkbox" :value="target.targetRef" :data-testid="'sp-push-pick-' + target.slot"
                :disabled="!state.sendEnabled"
              >
              <span>{{ setting.name }} <small>目标 {{ target.slot }}</small></span>
            </label>
          </div>
          <p v-if="!state.sendEnabled">发送开关未开启，可管理配置和核对记录。</p>
          <button
            v-else-if="enabledEntries.length" type="button" class="primary" data-testid="sp-push-preview"
            :disabled="!selectedSettings.length" @click="open('push')"
          >
            {{ sourceIds.length ? '预览 ' + sourceIds.length + ' 条记录' : '选择记录' }} · {{ selectedSettings.length }} 个目标
          </button>
        </template>
        <div class="sp-yida-targets__tools">
          <button type="button" data-testid="sp-push-history" :disabled="blocked" @click="open('history')">推送记录</button>
          <button type="button" data-testid="sp-push-settings" :disabled="blocked" @click="open('settings')">推送与配置</button>
        </div>
      </section>
    </MtPopover>
    <Teleport to="body">
      <div v-if="opened" v-show="visible" class="sp-yida-targets__overlay" :class="{ 'sp-yida-targets__overlay--maximized': maximized }" @click.self="close">
        <section
          ref="dialog" class="sp-yida-targets__panel sp-yida-targets__controls" role="dialog" aria-modal="true" :aria-label="title"
          tabindex="-1" data-testid="sp-target-dialog" @keydown="keydown"
        >
          <header class="sp-yida-targets__header">
            <h3>{{ title }}</h3>
            <button
              v-if="!editing && panel !== 'history'" type="button" :disabled="blocked"
              data-testid="sp-target-history" @click="open('history')"
            >推送记录</button>
            <button
              v-if="panel !== 'settings'" type="button" :disabled="blocked"
              data-testid="sp-target-settings" @click="open('settings')"
            >推送与配置</button>
            <div class="sp-yida-targets__window-controls">
              <button type="button" data-testid="sp-target-resize" @click="resize">{{ maximized ? '还原' : '最大化' }}</button>
              <button type="button" :disabled="blocked" data-testid="sp-target-close" @click="close">关闭</button>
            </div>
          </header>
          <div ref="body" class="sp-yida-targets__body">
            <StockPreparationYidaTargetEditor
              v-if="editing" :state="state" :client="client" :session-client="sessionClient" :sheet-id="sheetId"
              :views="views" :fields="fields" :targets="targets" :existing="editing.target" :previous="editing.setting"
              @registered="targets = $event" @busy="busy = $event" @close="editing = null" @saved="saved"
            />
            <div v-if="!editing && panel !== 'push'" class="sp-yida-targets__tools">
              <strong>本表已配置 {{ settings.length }} 个目标</strong>
              <button type="button" data-testid="sp-target-reload" :disabled="blocked" @click="load">
                {{ panel === 'history' ? '刷新目标' : '刷新列表' }}
              </button>
              <button
                v-if="panel === 'settings' && canEdit" type="button" data-testid="sp-target-add" :disabled="blocked || !loaded || targets.length >= 16"
                @click="edit()"
                class="primary"
              >＋ 添加目标</button>
            </div>
            <p v-if="error" role="alert">{{ error }}</p>
            <p v-if="notice" role="status">{{ notice }}</p>
            <p v-if="busy && !loaded" role="status">正在读取当前表配置…</p>
            <StockPreparationPushHistory
              v-if="visible && panel === 'history' && loaded" :key="sourceVersion"
              :client="client" :sheet-id="sheetId" :available-rows="sourceRows" :settings="settings" :fields="fields"
              :send-enabled="!!state.sendEnabled" @busy="delivering = $event" @hide-label="hideHistory"
            />
            <div v-show="!editing && panel !== 'history'" class="sp-yida-targets__content">
              <p v-if="panel === 'settings' && !canEdit">新增或修改映射需要同时开启“保存及复用连接”“测试连接”和“读取表单字段”。</p>
              <template v-if="visible && loaded && panel !== 'history'">
                <strong v-if="panel === 'push'">推送至 {{ selectedSettings.map(s => s.name).join('、') }}</strong>
                <p v-if="panel === 'settings' && canEdit" class="sp-yida-targets__guide">
                  使用已有宜搭表单，请点「关联本表」或「编辑」。要推送到另一张表单，请点「添加目标」。
                </p>
                <article v-for="{ target, setting } in managementEntries" :key="target.targetRef" class="sp-yida-targets__entry">
                  <div class="sp-yida-targets__tools">
                    <label v-if="setting">
                      <input
                        v-model="picked" :data-testid="'sp-target-pick-' + target.slot" type="checkbox" :value="target.targetRef"
                        :disabled="blocked || !state.sendEnabled || !setting.enabled"
                      >
                      <strong>{{ setting.name }}</strong>
                    </label>
                    <strong v-else>{{ target.slot === 1 ? '产品资料表' : '目标 ' + target.slot }}</strong>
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
                  <p>接收表单 {{ target.formUuid }} · 应用 {{ target.appType }}</p>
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
                <strong v-if="panel === 'settings' && state.sendEnabled && enabledEntries.length">试推送 · 先选择目标和记录，再核对实际值</strong>
                <StockPreparationYidaSourceRows
                  v-if="state.sendEnabled && availableRows" :key="sourceVersion" :rows="sourceRows"
                  :selected-ids="sourceIds" :disabled="blocked" @select="manualIds = $event"
                />
                <p v-if="!state.sendEnabled">发送开关未开启，当前仅可管理配置和核对记录。</p>
                <p v-else-if="!availableRows && !selectedIds.length">请关闭窗口，在当前多维表勾选要推送的记录后再打开。</p>
              </template>
              <StockPreparationYidaTargetDelivery
                v-if="state.sendEnabled" ref="delivery" :key="sourceVersion" :client="client" :settings="selectedSettings" :fields="fields"
                :selected-ids="sourceIds" :labels="sourceLabels" @busy="delivering = $event" @hide-label="hiddenLabels.add($event)"
              />
            </div>
          </div>
        </section>
      </div>
    </Teleport>
  </div>
  <div v-else-if="closedReason" class="sp-yida-targets sp-yida-targets__closed" role="alert" data-testid="sp-target-closed">
    <span>{{ closedReason }}</span>
    <button type="button" data-testid="sp-target-closed-dismiss" @click="closedReason = ''">知道了</button>
  </div>
</template>

<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, shallowRef, watch } from 'vue'
import { createYidaInitializationClient, type YidaInitializationState } from '../../../services/integration/yidaInitialization'
import { createYidaOwnerClient, YidaOwnerClientError, type YidaOwnerClient, type YidaOwnerTarget } from '../../../services/integration/yidaOwner'
import type { YidaTargetSetting } from '../../../services/integration/yidaTargetSettings'
import type { MetaField, MetaView } from '../../../multitable/types'
import MtButton from '../../../multitable/ui/MtButton.vue'
import MtPopover from '../../../multitable/ui/MtPopover.vue'
import StockPreparationPushHistory from './StockPreparationPushHistory.vue'
import StockPreparationYidaSourceRows from './StockPreparationYidaSourceRows.vue'
import StockPreparationYidaTargetEditor from './StockPreparationYidaTargetEditor.vue'
import StockPreparationYidaTargetDelivery from './StockPreparationYidaTargetDelivery.vue'

const emit = defineEmits<{ settingsEntry: [opened: boolean] }>()
const props = defineProps<{
  openSettingsOnEntry?: boolean
  sheetId: string
  fields: readonly MetaField[]
  views: readonly MetaView[]
  availableRows?: readonly { id: string; label: string }[]
  selectedIds: readonly string[]
  labels: Readonly<Record<string, string>>
}>()
const dialog = ref<HTMLElement>()
const body = ref<HTMLElement>()
const maximized = ref(false)
let originalScroll = { top: 0, left: 0 }
let expandedScroll = { top: 0, left: 0 }
const pushButton = ref<InstanceType<typeof MtButton>>(), menu = ref<HTMLElement>()
const delivery = ref<InstanceType<typeof StockPreparationYidaTargetDelivery>>()
const menuOpen = ref(false)
const titles = { settings: '宜搭推送与配置', push: '推送到宜搭', history: '推送记录' }
type Panel = keyof typeof titles
const panel = ref<Panel>('settings')
const title = computed(() => titles[panel.value])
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
const pushTitle = computed(() => props.selectedIds.length ? `推送（已选 ${props.selectedIds.length} 条）` : '推送')
// A new page or access scope invalidates even a matching record id. Dispose the previous
// delivery (including historical field values) and abort any remaining requests.
function resetSource() {
  if (delivering.value) notice.value = '来源记录已变化，本次清单已清除。已发出的请求可能仍在处理，请先核对结果。'
  if (menuOpen.value) picked.value = []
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
const managementEntries = computed(() => panel.value === 'settings' ? entries.value : [])
const enabledEntries = computed(() => entries.value.flatMap(({ target, setting }) => setting?.enabled ? [{ target, setting }] : []))
const selectedSettings = computed(() => loaded.value && state.value?.sendEnabled && panel.value !== 'history'
  ? settings.value.filter(s => s.enabled && picked.value.includes(s.targetRef)) : [])
const closedReason = ref('')
// A refusal ends this session's access at once. Say so where the window was, or it only seems to vanish.
function invalidated(code?: string) {
  const wasOpen = visible.value || menuOpen.value
  clear()
  if (wasOpen && code?.endsWith('_DENIED')) {
    closedReason.value = '服务器拒绝了这次操作，窗口已关闭。可能的原因：当前账号没有此表的读取、导出或宜搭配置权限；此表已启用分批拉取试点或已归档；已配置的列已被删除。请核对后刷新页面。'
  }
}
function clear() {
  lifetime.abort()
  initialization?.dispose(); client.value?.dispose()
  state.value = undefined; client.value = undefined
  visible.value = false; menuOpen.value = false; editing.value = null; targets.value = []; settings.value = []; picked.value = []
  error.value = ''; notice.value = ''
}
function sessionClient() {
  if (!initialization || signal.aborted) throw new Error('Session changed')
  initialization.assertCurrentSession()
  return initialization
}
// The board requests only the settings screen. Never preselect records or start a delivery.
let entryHandled = false
function honorSettingsEntry() {
  if (entryHandled || !props.openSettingsOnEntry || signal.aborted || !state.value || !client.value) return
  entryHandled = true
  void open('settings')
  emit('settingsEntry', true)
}
watch(() => props.openSettingsOnEntry, honorSettingsEntry)
onMounted(async () => {
  try {
    initialization = createYidaInitializationClient({ onInvalidated: invalidated })
    const observed = await initialization.observe(signal)
    if (signal.aborted) return
    if (observed.status !== 'initialized' || !observed.multiTargetEnabled) {
      if (props.openSettingsOnEntry) emit('settingsEntry', false)
      clear()
      return
    }
    client.value = createYidaOwnerClient({ onInvalidated: invalidated })
    state.value = observed
    honorSettingsEntry()
  } catch {
    if (!signal.aborted && props.openSettingsOnEntry) emit('settingsEntry', false)
    clear()
  }
})
onBeforeUnmount(clear)
async function toggleMenu(open: boolean) {
  if (visible.value || (open && blocked.value)) return
  menuOpen.value = open
  picked.value = []
  if (!open) return
  panel.value = 'settings'
  void nextTick(() => menu.value?.focus())
  await load()
  // The popover was positioned while its contents were still loading. Keep
  // the last options reachable on small screens once all targets arrive.
  await nextTick()
  if (menu.value) {
    const room = window.innerHeight - menu.value.getBoundingClientRect().top - 16
    menu.value.style.maxHeight = `min(55vh, ${Math.max(96, room)}px)`
  }
}
function dismissMenu() {
  void toggleMenu(false)
  pushButton.value?.$el.focus()
}
function hideHistory(recordId: string) {
  hiddenLabels.value.add(recordId)
  delivery.value?.hideHistory(recordId)
}
async function open(next: Panel) {
  if (blocked.value || signal.aborted || editing.value) return
  if (next === 'push' && (!menuOpen.value || !selectedSettings.value.length)) return
  const needsLoad = !loaded.value || (!menuOpen.value && !visible.value)
  const version = sourceVersion.value
  // Leaving the send panel invalidates the current queue. Keep the delivery
  // component alive so prior grants can still be inspected and revoked.
  if (next === 'history') {
    picked.value = []
    manualIds.value = null
  }
  menuOpen.value = false; panel.value = next
  opened.value = true; visible.value = true
  if (needsLoad) void load()
  await nextTick()
  dialog.value?.focus()
  if (next === 'push' && version === sourceVersion.value && sourceIds.value.length && selectedSettings.value.length
    && visible.value && panel.value === next && !signal.aborted) void delivery.value?.preview()
}
function close() {
  if (blocked.value) return
  editing.value = null; visible.value = false; loaded.value = false; picked.value = []
  maximized.value = false
  manualIds.value = null
  void nextTick(() => pushButton.value?.$el.focus())
}
async function resize() {
  const element = body.value
  if (!element) return
  const scroll = { top: element.scrollTop, left: element.scrollLeft }
  if (!maximized.value) {
    originalScroll = scroll
    maximized.value = true
    await nextTick()
    // A larger viewport can clamp either offset. Remember where it actually landed.
    expandedScroll = { top: element.scrollTop, left: element.scrollLeft }
    return
  }
  maximized.value = false
  await nextTick()
  // Keep any scrolling done while maximized. Otherwise return to the original position.
  element.scrollTop = scroll.top === expandedScroll.top ? originalScroll.top : scroll.top
  element.scrollLeft = scroll.left === expandedScroll.left ? originalScroll.left : scroll.left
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
    if (signal.aborted || (!menuOpen.value && !visible.value)) return
    const configured = await client.value.listSettings(props.sheetId, signal)
    if (signal.aborted || (!menuOpen.value && !visible.value)) return
    if (configured.some(s => !list.some(t => t.targetRef === s.targetRef && t.appType === s.config.target.appType
      && t.formUuid === s.config.target.formUuid))) throw new Error()
    targets.value = list; settings.value = configured
    picked.value = picked.value.filter(key => configured.some(setting => setting.targetRef === key && setting.enabled))
    loaded.value = true
  } catch {
    targets.value = []; settings.value = []; picked.value = []
    resetSource()
    error.value = '无法读取本表的宜搭目标，请检查备料表的读取与导出权限、目标登记和多目标开关。'
  } finally { busy.value = false }
}
function edit(target?: YidaOwnerTarget, setting?: YidaTargetSetting) {
  if (blocked.value || !loaded.value || !canEdit.value) return
  editing.value = { target, setting }; notice.value = ''; error.value = ''
  void nextTick(() => dialog.value?.querySelector<HTMLElement>('.sp-yida-targets__body')?.scrollTo?.(0, 0))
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
.sp-yida-targets { display: inline-flex; }
.sp-yida-targets__closed { align-items: center; gap: 8px; max-width: min(520px, 92vw); font-size: 13px; color: var(--ms-color-danger, #b42318); white-space: normal; }
.sp-yida-targets__closed button { flex: none; font: inherit; }
.sp-yida-targets__menu { box-sizing: border-box; display: flex; flex-direction: column; gap: 6px; width: min(320px, 92vw); max-height: 55vh; overflow: auto; overscroll-behavior: contain; font-size: 14px; padding: 10px 14px; color: var(--ms-text-1); overflow-wrap: anywhere; }
.sp-yida-targets__choices { display: grid; gap: 6px; min-height: 32px; overflow: auto; overscroll-behavior: contain; }
.sp-yida-targets__menu p { margin: 0; color: var(--ms-text-2); }
.sp-yida-targets__menu label { display: flex; align-items: center; gap: 8px; min-height: 32px; cursor: pointer; }
.sp-yida-targets__menu label:hover, .sp-yida-targets__menu label:focus-within { background: var(--ms-bg-page); }
.sp-yida-targets__menu small { color: var(--ms-text-2); margin-left: 6px; }
.sp-yida-targets__menu .sp-yida-targets__tools { padding-top: 8px; margin-top: 4px; border-top: 1px solid var(--ms-border-light); }
.sp-yida-targets__menu .sp-yida-targets__tools button { flex: auto; }
.sp-yida-targets__overlay { position: fixed; inset: 0; z-index: 2200; display: grid; grid-template-columns: minmax(0, 1fr); place-items: center; padding: 16px; background: rgb(15 23 42 / 36%); }
.sp-yida-targets__panel { display: flex; flex-direction: column; width: min(940px, 100%); max-height: min(88vh, 920px); min-width: 0; font-size: 14px; line-height: 1.5; overflow-wrap: anywhere; background: var(--ms-bg-card); color: var(--ms-text-1); border-radius: 12px; box-shadow: 0 18px 60px rgb(15 23 42 / 18%); }
.sp-yida-targets__header, .sp-yida-targets__tools { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; }
.sp-yida-targets__header { padding: 14px 18px; border-bottom: 1px solid var(--ms-border-light, #d5dae1); justify-content: space-between; }
.sp-yida-targets__header h3 { font-size: var(--ms-font-size-section-title); margin: 0 auto 0 0; }
.sp-yida-targets__window-controls { display: flex; flex: none; gap: 6px; margin-inline-start: auto; }
.sp-yida-targets__body { overflow: auto; overscroll-behavior: contain; padding: 16px 18px; }
.sp-yida-targets__tools > strong:first-child, .sp-yida-targets__state { margin-right: auto; }
.sp-yida-targets__tools label, .sp-yida-targets__state { display: inline-flex; align-items: center; gap: 6px; }
.sp-yida-targets__state { color: var(--ms-text-2); font-size: 13px; }
.sp-yida-targets__state::before { content: ''; width: 7px; height: 7px; border-radius: 50%; background: var(--ms-text-3); }
.sp-yida-targets__state[data-enabled="true"]::before { background: var(--ms-color-success); }
.sp-yida-targets__content { display: grid; grid-template-columns: minmax(0, 1fr); gap: 12px; margin-top: 12px; }
.sp-yida-targets__entry { padding: 10px 12px; border-radius: 8px; background: var(--ms-bg-page); }
.sp-yida-targets__guide { margin: 0; font-size: 13px; color: var(--ms-text-2); }
.sp-yida-targets__entry p { margin: 6px 0; font-size: 13px; color: var(--ms-text-2); }
.sp-yida-targets__controls :deep(button), .sp-yida-targets__controls :deep(select), .sp-yida-targets__controls :deep(input:not([type="checkbox"])) { box-sizing: border-box; max-width: 100%; min-width: 0; min-height: 34px; font: inherit; padding: 5px 10px; border: 1px solid var(--ms-border-light, #d5dae1); border-radius: 6px; background: var(--ms-bg-surface, white); color: inherit; }
.sp-yida-targets__controls :deep(input[type="checkbox"]) { margin: 0; width: 16px; height: 16px; flex: none; vertical-align: middle; accent-color: var(--ms-color-primary); }
.sp-yida-targets__controls :deep(button:not(:disabled):hover) { border-color: var(--ms-color-primary); }
.sp-yida-targets__controls :deep(button:not(:disabled)), .sp-yida-targets__controls :deep(summary) { cursor: pointer; }
.sp-yida-targets__controls :deep(button:disabled) { color: var(--ms-color-info); background: var(--ms-bg-page); cursor: not-allowed; }
.sp-yida-targets__controls :deep(.primary:enabled) { background: var(--ms-color-primary, #2563eb); color: white; border-color: transparent; }
.sp-yida-targets__controls :deep([role="alert"]) { color: var(--ms-color-danger, #b42318); }
@media (max-width: 600px) {
  .sp-yida-targets__overlay { padding: 8px; }
  .sp-yida-targets__panel { max-height: 94vh; max-height: 94dvh; }
  .sp-yida-targets__body, .sp-yida-targets__header { padding: 12px; }
  .sp-yida-targets__tools { gap: 8px; }
}
.sp-yida-targets__overlay--maximized { grid-template-rows: minmax(0, 1fr); padding: 0; }
.sp-yida-targets__overlay--maximized .sp-yida-targets__panel { width: 100%; height: 100%; max-height: none; border-radius: 0; }
.sp-yida-targets__overlay--maximized .sp-yida-targets__body { flex: 1; min-height: 0; }
</style>
