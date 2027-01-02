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
                :disabled="!state.sendEnabled || target.credentialUnavailable"
              >
              <span>{{ setting.name }} <small>目标 {{ target.slot }}{{ target.credentialUnavailable ? '（凭据不可用）' : '' }}</small></span>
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
              <MtIconButton
                :icon="maximized ? ScaleToOriginal : FullScreen"
                :aria-label="maximized ? '还原' : '最大化'"
                :title="maximized ? '还原' : '最大化'"
                size="sm" data-testid="sp-target-resize" @click="resize"
              />
              <MtIconButton
                :icon="Close" aria-label="关闭" title="关闭" size="sm"
                :disabled="blocked" data-testid="sp-target-close" @click="close"
              />
            </div>
          </header>
          <div ref="body" class="sp-yida-targets__body">
            <div v-if="panel === 'history'" class="sp-yida-targets__tools">
              <strong>本表已配置 {{ settings.length }} 个目标</strong>
              <button type="button" data-testid="sp-target-reload" :disabled="blocked" @click="load('both')">刷新目标</button>
            </div>
            <StockPreparationYidaOwnerActivity
              v-if="visible && panel === 'settings' && !editing && state.ownerRoleEnabled"
              @membership-required="controller.membershipRequired()"
            />
            <StockPreparationYidaTargetSettingsPanel
              v-if="visible" ref="settingsPanel" :controller="controller" :sheet-id="sheetId" :views="views" :manage="panel === 'settings'"
            >
              <template #pick="{ target, setting }">
                <label class="sp-yida-targets__pick">
                  <input
                    v-model="picked" :data-testid="'sp-target-pick-' + target.slot" type="checkbox" :value="target.targetRef"
                    :disabled="blocked || !state.sendEnabled || !setting.enabled || target.credentialUnavailable"
                  >
                  <strong>{{ setting.name }}</strong>
                </label>
              </template>
            </StockPreparationYidaTargetSettingsPanel>
            <StockPreparationPushHistory
              v-if="visible && panel === 'history' && loaded" :key="sourceVersion"
              :client="client" :sheet-id="sheetId" :available-rows="sourceRows" :settings="settings" :fields="columns"
              :send-enabled="!!state.sendEnabled" @busy="delivering = $event" @hide-label="hideHistory"
            />
            <div v-show="!editing && panel !== 'history'" class="sp-yida-targets__content" :inert="busy || undefined">
              <template v-if="visible && loaded && panel !== 'history'">
                <strong v-if="panel === 'push'">推送至 {{ selectedSettings.map(s => s.name).join('、') }}</strong>
                <strong v-if="panel === 'settings' && state.sendEnabled && enabledEntries.length">试推送 · 先选择目标和记录，再核对实际值</strong>
                <StockPreparationYidaSourceRows
                  v-if="state.sendEnabled && availableRows" :key="sourceVersion" :rows="sourceRows"
                  :selected-ids="sourceIds" :disabled="blocked" @select="manualIds = $event"
                />
                <p v-if="!state.sendEnabled">发送开关未开启，当前仅可管理配置和核对记录。</p>
                <p v-else-if="!availableRows && !selectedIds.length">请关闭窗口，在当前多维表勾选要推送的记录后再打开。</p>
              </template>
              <StockPreparationYidaTargetDelivery
                v-if="state.sendEnabled" ref="delivery" :key="sourceVersion" :client="client" :settings="selectedSettings" :fields="columns"
                :selected-ids="sourceIds" :labels="sourceLabels" :read-cell="readSourceCell"
                @busy="delivering = $event" @hide-label="hiddenLabels.add($event)"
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
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { useLocale } from '../../../composables/useLocale'
import type { YidaCellLookup } from '../../../composables/useYidaTargetDelivery'
import { useYidaTargetSettings } from '../../../composables/useYidaTargetSettings'
import type { MetaField, MetaView } from '../../../multitable/types'
import { formatDateOnlyValue } from '../../../multitable/utils/business-timezone'
import { filterPropertyVisibleFields } from '../../../multitable/utils/field-permissions'
import MtButton from '../../../multitable/ui/MtButton.vue'
import MtIconButton from '../../../multitable/ui/MtIconButton.vue'
import MtPopover from '../../../multitable/ui/MtPopover.vue'
import StockPreparationPushHistory from './StockPreparationPushHistory.vue'
import StockPreparationYidaSourceRows from './StockPreparationYidaSourceRows.vue'
import StockPreparationYidaTargetSettingsPanel from './StockPreparationYidaTargetSettingsPanel.vue'
import StockPreparationYidaTargetDelivery from './StockPreparationYidaTargetDelivery.vue'
import StockPreparationYidaOwnerActivity from './StockPreparationYidaOwnerActivity.vue'
import { YIDA_MEMBERSHIP_REQUIRED, yidaMembershipMessage } from '../../../services/integration/yidaOwnerActivity'
import { Close, FullScreen, ScaleToOriginal } from '@element-plus/icons-vue'

const emit = defineEmits<{ settingsEntry: [opened: boolean] }>()
const props = defineProps<{
  openSettingsOnEntry?: boolean
  sheetId: string
  /** All columns of the sheet, also those the current view hides. */
  fields: readonly MetaField[]
  views: readonly MetaView[]
  availableRows?: readonly { id: string; label: string }[]
  readCell?: YidaCellLookup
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
const settingsPanel = ref<InstanceType<typeof StockPreparationYidaTargetSettingsPanel>>()
const rotationUnresolved = computed(() => !!settingsPanel.value?.rotationUnresolved)
defineExpose({ rotationUnresolved, mayLeave: () => settingsPanel.value?.mayLeave() ?? true })
const menuOpen = ref(false)
const titles = { settings: '宜搭推送与配置', push: '推送到宜搭', history: '推送记录' }
type Panel = keyof typeof titles
const panel = ref<Panel>('settings')
const title = computed(() => titles[panel.value])
const visible = ref(false), opened = ref(false)
const delivering = ref(false)
const picked = ref<string[]>([])
const { locale } = useLocale()
const controller = useYidaTargetSettings({
  sheetId: () => props.sheetId,
  fields: () => props.fields,
  active: () => menuOpen.value || visible.value,
  blocked: () => delivering.value,
  onInvalidated: invalidated,
  onListLoaded: configured => {
    picked.value = picked.value.filter(key => configured.some(setting => setting.targetRef === key && setting.enabled))
  },
  onListLost: () => { picked.value = []; resetSource() },
  onSaved: setting => { picked.value = picked.value.filter(key => key !== setting.targetRef) },
  // Drop this form from the selection and invalidate any preview or approved queue made before the change.
  onRotated: targetRef => {
    delivery.value?.credentialsChanged(targetRef)
    picked.value = picked.value.filter(key => key !== targetRef)
  },
})
const { access, state, client, signal, settings, columns, enabledEntries, loaded, busy, blocked, error, notice, editing, load } = controller
const sourceVersion = ref(0)
const manualIds = ref<string[] | null>(null)
const hiddenLabels = ref(new Set<string>())
const readableFieldIds = computed(() => new Set(filterPropertyVisibleFields(columns.value).map(field => field.id)))
function readSourceCell(recordId: string, fieldId: string) {
  if (hiddenLabels.value.has(recordId) || !readableFieldIds.value.has(fieldId)) return
  const cell = props.readCell?.(recordId, fieldId)
  if (cell && columns.value.find(field => field.id === fieldId)?.type === 'date') {
    return { ...cell, value: formatDateOnlyValue(cell.value) ?? cell.value }
  }
  return cell
}
const sourceRows = computed(() => {
  const rows = new Map<string, { id: string; label: string }>()
  for (const { id, label } of props.availableRows ?? []) {
    if (id) rows.set(id, { id, label: hiddenLabels.value.has(id) ? id : label || id })
  }
  return [...rows.values()]
})
const sourceLabels = computed(() => props.availableRows
  ? Object.fromEntries(sourceRows.value.map(row => [row.id, row.label]))
  : Object.fromEntries(Object.entries(props.labels).filter(([id]) => !hiddenLabels.value.has(id))))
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
const selectedSettings = computed(() => loaded.value && state.value?.sendEnabled && panel.value !== 'history'
  ? settings.value.filter(s => s.enabled && picked.value.includes(s.targetRef)
    && enabledEntries.value.some(({ target }) => target.targetRef === s.targetRef && !target.credentialUnavailable)) : [])
const closedReason = ref('')
// A refusal ends this session's access at once. Say so where the window was, or it only seems to vanish.
function invalidated(code?: string) {
  const wasOpen = visible.value || menuOpen.value
  visible.value = false; menuOpen.value = false; picked.value = []
  if (wasOpen && controller.rotationNotice.value) {
    closedReason.value = controller.rotationNotice.value[locale.value === 'zh-CN' ? 0 : 1]
  } else if (code === YIDA_MEMBERSHIP_REQUIRED) {
    closedReason.value = locale.value === 'zh-CN' ? yidaMembershipMessage.zh : yidaMembershipMessage.en
  } else if (wasOpen && code?.endsWith('_DENIED')) {
    closedReason.value = '服务器拒绝了这次操作，窗口已关闭。可能的原因：当前账号没有此表的读取、导出或宜搭配置权限；此表已启用分批拉取试点或已归档；已配置的列已被删除。请核对后刷新页面。'
  } else if (wasOpen && code === 'UNAUTHORIZED') {
    closedReason.value = '登录已过期，窗口已关闭。请重新登录并刷新页面。如果刚才已经开始推送，请先在「推送记录」里核对哪些行已经发出，再继续。'
  }
}
// The board requests only the settings screen. Never preselect records or start a delivery.
let entryHandled = false
function honorSettingsEntry(freshStatus = false) {
  if (entryHandled || !props.openSettingsOnEntry || signal.aborted || !state.value || !client.value) return
  entryHandled = true
  void open('settings', freshStatus)
  emit('settingsEntry', true)
}
watch(() => props.openSettingsOnEntry, () => honorSettingsEntry())
onMounted(async () => {
  await controller.start()
  if (access.value === 'ready') honorSettingsEntry(true)
  // An ended session answers through closedReason or a new page, not as an unavailable setup.
  else if (props.openSettingsOnEntry && ['setup-required', 'multi-target-off', 'not-owner', 'unavailable'].includes(access.value)) emit('settingsEntry', false)
})
onBeforeUnmount(controller.dispose)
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
async function open(next: Panel, freshStatus = false) {
  if (blocked.value || signal.aborted || editing.value) return
  if (next === 'push' && (!menuOpen.value || !selectedSettings.value.length)) return
  const needsLoad = !loaded.value || (!menuOpen.value && !visible.value)
  const version = sourceVersion.value
  // Leaving the send panel invalidates the current queue. Keep the delivery
  // component alive so prior grants can still be inspected and revoked.
  if (next === 'history') {
    picked.value = []
    manualIds.value = null
    delivery.value?.recheckRetries()
  }
  menuOpen.value = false; panel.value = next
  opened.value = true; visible.value = true
  if (next === 'settings' && !freshStatus) void load(needsLoad ? 'both' : 'status')
  else if (needsLoad) void load()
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
watch(editing, value => {
  if (value) void nextTick(() => dialog.value?.querySelector<HTMLElement>('.sp-yida-targets__body')?.scrollTo?.(0, 0))
})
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
.sp-yida-targets__tools > strong:first-child { margin-right: auto; }
.sp-yida-targets__pick { display: inline-flex; align-items: center; gap: 6px; }
.sp-yida-targets__content { display: grid; grid-template-columns: minmax(0, 1fr); gap: 12px; margin-top: 12px; }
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
<style scoped src="./stock-preparation-yida-controls.css"></style>
