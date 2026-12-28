<!-- The YiDa part of a project's sheet settings: which form this project's sheet goes to and how its columns map.
     It cannot send. Records are chosen, previewed, approved and sent in the multitable. -->
<template>
  <div class="sp-project-yida" data-testid="stock-prep-project-yida">
    <div class="sp-project-yida__head">
      <h4>{{ bi('宜搭', 'Yida') }}</h4>
      <template v-if="allowed">
        <button
          type="button" data-testid="stock-prep-project-board-yida" :disabled="openingSheet || sheetBlocked"
          :title="bi('在本项目的备料表里勾选记录、预览、授权和发送', 'Choose records, preview, approve and send in this project’s sheet')"
          @click="emit('open-sheet')"
        >{{ openingSheet ? bi('正在打开…', 'Opening…') : bi('到多维表推送', 'Push from the multitable') }}</button>
        <button type="button" data-testid="stock-prep-project-yida-toggle" :aria-expanded="open" @click="toggle">
          {{ open ? bi('收起', 'Collapse') : bi('配置推送目标', 'Configure push targets') }}
        </button>
      </template>
    </div>
    <p v-if="!allowed" data-testid="stock-prep-project-yida-admin-only">
      {{ bi('宜搭推送目标由平台管理员配置，请联系平台管理员。', 'A platform administrator configures the Yida push targets. Please contact them.') }}
    </p>
    <p v-if="allowed && sheetError" role="alert" data-testid="stock-prep-project-yida-error">
      {{ bi('无法打开本项目的宜搭推送。请核对项目表是否有效，以及是否有读取和导出权限。', 'Check that this project has an active sheet and you can read and export it.') }}
    </p>
    <!-- Closed means closed: no request, no client and nothing said about the server. -->
    <div v-if="allowed && open" class="sp-yida-targets__controls" data-testid="stock-prep-project-yida-body">
      <p role="status" data-testid="stock-prep-project-yida-state" :data-state="shown">
        {{ bi(message.zh, message.en) }}
        <button v-if="message.action === 'recheck'" type="button" data-testid="stock-prep-project-yida-recheck" @click="emit('recheck')">
          {{ bi('重新核对', 'Check again') }}
        </button>
        <button v-if="setupLink" type="button" data-testid="stock-prep-project-yida-setup" @click="emit('open-setup')">
          {{ bi(setupLink.zh, setupLink.en) }}
        </button>
        <button v-if="message.action === 'retry'" type="button" data-testid="stock-prep-project-yida-retry" @click="begin">
          {{ shown === 'session-changed' ? bi('重新打开', 'Open again') : bi('重新读取', 'Read again') }}
        </button>
      </p>
      <StockPreparationYidaOwnerActivity
        v-if="controller?.ownerRoleEnabled.value || shown === 'membership-required'"
        :read-only="shown === 'membership-required'" @membership-required="controller?.membershipRequired()"
      />
      <!-- A failed list refresh must not dismiss a successful credential change and its next steps. -->
      <template v-if="controller && configured && (shown === 'ready' || keepRotationOpen)">
        <p v-if="controller.saving.value" role="status" data-testid="stock-prep-project-yida-saving">
          {{ bi('正在保存，完成后才能收起或离开。', 'Saving. Wait for it to finish before collapsing or leaving.') }}
        </p>
        <p v-if="unseenColumns" role="status" data-testid="stock-prep-project-yida-unseen">
          {{ bi('有配置用到了这里没有列出的列：可能刚刚新增、已被删除，或当前账号不能查看。修改前请先收起再打开核对，避免覆盖原来的对应。',
            'A saved mapping uses a column that is not listed here: it may be new, deleted, or not visible to your account. Collapse this and open it again before editing, so the mapping is not overwritten.') }}
        </p>
        <StockPreparationYidaTargetSettingsPanel
          ref="panel" :controller="controller" :sheet-id="sheetId" :views="configured.views"
        >
          <template #edit-hint>
            <p data-testid="stock-prep-project-yida-switches">{{ switchHint }}</p>
          </template>
        </StockPreparationYidaTargetSettingsPanel>
      </template>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed, onBeforeUnmount, ref, shallowRef, watch } from 'vue'
import { useLocale } from '../../../composables/useLocale'
import { useYidaTargetSettings, type YidaSettingsAccess, type YidaTargetSettingsController } from '../../../composables/useYidaTargetSettings'
import type { StockPreparationProjectTargetApi, StockPrepProjectTargetState, StockPrepYidaConfiguration } from '../../../services/integration/stockPreparation/projectTarget'
import StockPreparationYidaTargetSettingsPanel from './StockPreparationYidaTargetSettingsPanel.vue'
import StockPreparationYidaOwnerActivity from './StockPreparationYidaOwnerActivity.vue'
import { yidaMembershipMessage } from '../../../services/integration/yidaOwnerActivity'

const props = defineProps<{
  projectNo: string
  /** The active sheet as last confirmed by the registry. Empty = not confirmed. */
  sheetId: string
  sheetStatus: StockPrepProjectTargetState['status'] | null
  api: StockPreparationProjectTargetApi
  /** Does the page still show the same session and scope? */
  isCurrent: () => boolean
  allowed: boolean
  openingSheet: boolean
  /** The page cannot open the sheet right now, because the project is being read or was not read. */
  sheetBlocked: boolean
  sheetError: boolean
}>()
const emit = defineEmits<{ (e: 'open-sheet'): void; (e: 'open-setup'): void; (e: 'recheck'): void }>()
const { locale } = useLocale()
const bi = (zh: string, en: string) => locale.value === 'zh-CN' ? zh : en

type Shown = Exclude<StockPrepYidaConfiguration['status'] | YidaSettingsAccess, 'idle' | 'checking'> | 'reading' | 'no-fields' | 'sheet-unavailable' | 'list-unavailable'
interface Message { zh: string; en: string; action?: 'recheck' | 'retry' }
const messages: Record<Exclude<Shown, 'ready'>, Message> = {
  'membership-required': yidaMembershipMessage,
  reading: { zh: '正在读取宜搭配置…', en: 'Reading the Yida settings…' },
  absent: { zh: '本项目还没有备料表。请先从 PLM 拉取，建表后再配置宜搭。', en: 'This project has no sheet yet. Pull it from PLM first, then configure Yida.' },
  archived: { zh: '本项目的备料表已归档，不能配置宜搭。请先恢复。', en: 'This project’s sheet is archived. Restore it before configuring Yida.' },
  'sheets-disabled': { zh: '当前部署没有启用按项目建表，不能在这里配置宜搭。', en: 'This deployment does not use project sheets, so Yida cannot be configured here.' },
  changed: { zh: '暂时没有核对上本项目的备料表。', en: 'This project’s sheet could not be confirmed.', action: 'recheck' },
  unreadable: { zh: '当前账号不能打开这张备料表，请核对读取权限。', en: 'Your account cannot open this sheet. Check its read permission.' },
  'sheet-unavailable': { zh: '暂时读不到本项目的备料表。', en: 'This project’s sheet cannot be read right now.', action: 'retry' },
  'no-fields': { zh: '这张备料表没有当前账号可见的列，请核对列权限。', en: 'Your account cannot see any column of this sheet. Check the column permissions.', action: 'retry' },
  'no-export': { zh: '配置宜搭需要这张表的导出权限，当前账号没有。', en: 'Configuring Yida needs export permission on this sheet. Your account does not have it.' },
  'export-closed': { zh: '本表已启用分批拉取试点，通用导出已关闭，因此不能配置或推送宜搭。', en: 'This sheet is in the batched-pull pilot, which closes export. Yida cannot be configured or used for it.' },
  'setup-required': { zh: '宜搭还没有完成首次接入。', en: 'First-time Yida setup is not finished.', action: 'retry' },
  'multi-target-off': { zh: '首次接入已完成，但服务器没有开启多目标配置。请联系实施人员开启。', en: 'First-time setup is finished, but the server has not turned on multiple targets. Ask the implementation team.' },
  'not-owner': { zh: '只有首次接入时登记的负责人账号可以配置宜搭，并且该账号需要集成管理员权限。', en: 'Only the owner account registered at first-time setup can configure Yida. It also needs integration administrator permission.' },
  'sheet-denied': { zh: '服务器拒绝了本表的宜搭配置。请核对读取和导出权限、所用的列是否已被删除或当前账号不能读取，以及本表是否已归档或启用分批拉取试点。', en: 'The server refused Yida settings for this sheet. Check read and export permission, whether a column it uses was deleted or cannot be read by your account, and whether the sheet is archived or in the batched-pull pilot.', action: 'retry' },
  unavailable: { zh: '读不到宜搭配置。多半是还没有开启宜搭，也可能是没有登记接入负责人，或者网络不通。请联系实施人员。', en: 'The Yida settings cannot be read. Most often Yida is not turned on. It can also mean no setup owner was registered, or the network is down. Ask the implementation team.' },
  'list-unavailable': { zh: '首次接入已完成，但暂时读不到本表的宜搭配置。请重新读取；还是不行，请联系实施人员。', en: 'First-time setup is finished, but the Yida settings of this sheet cannot be read right now. Read them again. If that does not help, ask the implementation team.', action: 'retry' },
  'session-changed': { zh: '登录状态已变化，请重新打开。', en: 'Your sign-in changed. Open this again.', action: 'retry' },
}

const open = ref(false)
const answer = shallowRef<StockPrepYidaConfiguration | null>(null)
/** One controller per reading: an ended one never comes back. */
const controller = shallowRef<YidaTargetSettingsController>()
const panel = ref<InstanceType<typeof StockPreparationYidaTargetSettingsPanel>>()
const configured = computed(() => answer.value?.status === 'ready' ? answer.value : null)
const shown = computed<Shown>(() => {
  if (props.sheetStatus === 'absent' || props.sheetStatus === 'archived') return props.sheetStatus
  if (!answer.value) return 'reading'
  // A failed read of the sheet says nothing about YiDa, and reading again can help.
  if (answer.value.status !== 'ready') return answer.value.status === 'unavailable' ? 'sheet-unavailable' : answer.value.status
  // Only a sheet the registry confirmed to the page gets an editor. A later confirmation would remount this part.
  if (answer.value.sheetId !== props.sheetId) return 'changed'
  if (!answer.value.fields.length) return 'no-fields'
  const access = controller.value?.access.value ?? 'checking'
  // Once the setup status was read, YiDa is known to be on and to have an owner.
  if (access === 'unavailable' && controller.value?.state.value) return 'list-unavailable'
  if (access === 'ready' && controller.value?.loaded.value && !controller.value.columns.value.length) return 'no-fields'
  return access === 'idle' || access === 'checking' ? 'reading' : access
})
const keepRotationOpen = computed(() => !!controller.value?.rotating.value
  && (shown.value === 'list-unavailable' || shown.value === 'multi-target-off' || shown.value === 'no-fields'))
const message = computed<Message>(() => {
  if (controller.value?.rotationNotice.value) {
    const [zh, en] = controller.value.rotationNotice.value
    return { zh, en, action: 'retry' }
  }
  if (shown.value !== 'ready') return messages[shown.value]
  return controller.value?.state.value?.sendEnabled
    ? { zh: '勾选记录、预览、授权和发送在多维表里进行。', en: 'Choose records, preview, approve and send in the multitable.' }
    : { zh: '发送开关未开启，这里只管理配置。', en: 'Sending is turned off. Only the settings are managed here.' }
})
const setupLink = computed(() => shown.value === 'setup-required' ? { zh: '去完成首次接入', en: 'Finish first-time setup' }
  : shown.value === 'multi-target-off' ? { zh: '查看首次接入', en: 'View first-time setup' } : null)
const switchHint = computed(() => {
  const missing = controller.value?.missingEditSwitches.value ?? []
  return bi(`可以查看和启停。新增或修改还需要开启：${missing.map(item => item.zh).join('、')}。`,
    `You can view, enable and disable. Adding or editing also needs: ${missing.map(item => item.en).join(', ')}.`)
})
const unseenColumns = computed(() => controller.value?.settings.value.some(setting =>
  setting.columns.some(column => !controller.value?.columns.value.some(field => field.id === column.fieldId))))

let attempt = 0
/** Has this attempt read the sheet, or begun to? An absent or archived one needs no read. */
let asked = false
function stop() {
  attempt += 1
  asked = false
  controller.value?.dispose()
  controller.value = undefined
  answer.value = null
}
/** The sheet first: a problem with the sheet never causes a request to the YiDa routes. */
async function begin() {
  stop()
  const mine = attempt
  if (props.sheetStatus === 'absent' || props.sheetStatus === 'archived') return
  asked = true
  const read = await props.api.readYidaConfiguration?.(props.projectNo, props.sheetId || null, () => mine === attempt && props.isCurrent())
    .catch(() => undefined)
  if (mine !== attempt) return
  answer.value = read ?? { status: 'unavailable' }
  if (read?.status !== 'ready' || read.sheetId !== props.sheetId || !read.fields.length) return
  const next = useYidaTargetSettings({ sheetId: () => props.sheetId, fields: () => read.fields, active: () => open.value })
  controller.value = next
  await next.start()
  if (next.access.value === 'ready') await next.load()
}
// Nothing remounts this part while the page confirms no other sheet, so it reads on by itself: after 重新核对 confirmed
// the same sheet again, and when an absent or archived sheet, which needs no read, is no longer known to be one.
watch(() => props.sheetStatus, (status) => {
  if (!open.value) return
  if (shown.value === 'changed' ? status === 'active' : !asked) void begin()
})

const saving = computed(() => !!controller.value?.saving.value)
/** Only asks. The page has another editor to ask, and closes both only when both agree. */
function mayLeave(): boolean {
  return panel.value?.mayLeave() ?? true
}
/** Collapsed at once after an agreed leave, so the other checks on the same way out do not ask a second time. */
function close() {
  open.value = false
  stop()
}
const dirty = computed(() => !!panel.value?.dirty)
defineExpose({ saving, dirty, mayLeave, close })
function toggle() {
  if (open.value) { if (mayLeave()) close(); return }
  open.value = true
  void begin()
}

function warnBeforeUnload(event: BeforeUnloadEvent) {
  event.preventDefault()
  event.returnValue = true
}
watch(() => !!panel.value?.dirty, (dirty, _previous, onCleanup) => {
  if (!dirty) return
  window.addEventListener('beforeunload', warnBeforeUnload)
  onCleanup(() => window.removeEventListener('beforeunload', warnBeforeUnload))
})
onBeforeUnmount(stop)
</script>

<style scoped src="./stock-preparation-yida-controls.css"></style>
<style scoped>
.sp-project-yida { min-width: 0; }
.sp-project-yida__head { display: flex; align-items: center; flex-wrap: wrap; gap: var(--ms-space-2) var(--ms-space-3); }
.sp-project-yida h4 { margin: 0 auto 0 0; font-size: 14px; }
.sp-project-yida p { margin: 4px 0; color: var(--ms-text-2); }
.sp-project-yida p[role="alert"] { color: var(--ms-color-danger); }
.sp-project-yida__head button { padding: 0; border: 0; background: none; color: var(--sp-accent, var(--ms-color-primary)); font: inherit; text-decoration: underline; cursor: pointer; }
.sp-project-yida__head button:disabled { color: var(--ms-text-3); cursor: not-allowed; }
.sp-project-yida button:focus-visible { outline: 2px solid var(--sp-accent, var(--ms-color-primary)); outline-offset: 2px; }
.sp-yida-targets__controls { margin-top: var(--ms-space-3); padding: var(--ms-space-3); border: 1px solid var(--ms-border-light); border-radius: 8px; overflow-wrap: anywhere; }
</style>
