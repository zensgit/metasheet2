<!-- Configuration of one sheet's YiDa targets, shared by the sheet dialog and the project page. It can never send:
     a host that offers sending puts its own checkbox into #pick. No root element, see stock-preparation-yida-controls.css. -->
<template>
  <p v-if="c.notice" ref="receipt" role="status">{{ c.notice }}</p>
  <StockPreparationYidaTargetEditor
    v-if="c.editing && c.state && c.client" ref="editor" :state="c.state" :client="c.client" :session-client="c.sessionClient"
    :sheet-id="sheetId" :views="views" :fields="c.columns" :targets="c.targets" :existing="c.editing.target" :previous="c.editing.setting"
    :registration-id="c.registrationId" :restored="c.editing.draft" @draft-change="c.updateDraft" @refresh-required="c.draftIssue = $event"
    @registered="c.targets = $event" @busy="saving" @close="c.editing = null" @saved="c.saved"
  />
  <div v-else-if="manage" class="sp-target-settings__tools">
    <strong>本表已配置 {{ c.settings.length }} 个目标</strong>
    <button type="button" data-testid="sp-target-reload" :disabled="c.blocked" @click="c.load('both')">刷新列表</button>
    <button
      v-if="c.canEdit" type="button" class="primary" data-testid="sp-target-add"
      :disabled="c.blocked || !c.loaded || !!c.draftIssue || c.targets.length >= 16" @click="c.edit()"
    >＋ 添加目标</button>
  </div>
  <p v-if="manage && !c.editing && c.draftIssue" role="alert">
    {{ c.draftIssue === 'read' ? bi('无法读取草稿，请刷新列表后再编辑。', 'Could not load drafts. Refresh the list before editing.')
      : c.draftIssue === 'conflict' ? bi('草稿或配置已变，请刷新列表。', 'The draft or settings changed. Refresh the list.')
        : bi('操作结果未确认，请刷新列表核对。', 'Result unknown. Refresh the list to check.') }}
  </p>
  <p v-if="c.error" role="alert">{{ c.error }}</p>
  <p v-if="c.busy && !c.loaded" role="status">正在读取当前表配置…</p>
  <div v-if="manage" v-show="!c.editing" class="sp-target-settings__content">
    <slot v-if="!c.canEdit" name="edit-hint">
      <p>新增或修改映射需要同时开启“保存及复用连接”“测试连接”和“读取表单字段”。</p>
    </slot>
    <p v-if="!c.canEdit && c.state?.credentialRotationEnabled" class="sp-target-settings__guide">
      {{ bi('更换凭据也需要开启上述功能。', 'Changing credentials also requires saved connections, connection testing and form field reading.') }}
    </p>
    <template v-if="c.loaded">
      <div v-for="item in c.editDrafts" :key="item.targetRef" class="sp-target-settings__tools">
        <strong>{{ bi('未完成的编辑', 'Unfinished edit') }} · {{ item.draft.name || item.draft.formUuid || bi('新目标', 'New target') }}</strong>
        <button type="button" :disabled="c.blocked || !!c.draftIssue" data-testid="sp-target-resume" @click="c.resume(item)">
          {{ bi('继续填写', 'Resume') }}
        </button>
        <button type="button" :disabled="c.blocked || !!c.draftIssue" data-testid="sp-target-discard" @click="c.discard(item)">
          {{ bi('丢弃草稿', 'Discard draft') }}
        </button>
      </div>
      <p v-if="c.canEdit" class="sp-target-settings__guide">
        使用已有宜搭表单，请点「关联本表」或「编辑」。要推送到另一张表单，请点「添加目标」。
      </p>
      <article v-for="{ target, setting } in c.entries" :key="target.targetRef" class="sp-target-settings__entry">
        <div class="sp-target-settings__tools">
          <slot v-if="setting" name="pick" :target="target" :setting="setting"><span><strong>{{ setting.name }}</strong></span></slot>
          <strong v-else>{{ target.slot === 1 ? '产品资料表' : '目标 ' + target.slot }}</strong>
          <span v-if="target.credentialUnavailable" class="sp-target-settings__state">{{ bi('凭据不可用', 'Credentials unavailable') }}</span>
          <span v-else class="sp-target-settings__state" :data-enabled="!!setting?.enabled">
            {{ !setting ? '已登记，未关联本表' : setting.closedReason ? '暂未启用' : setting.enabled ? '已启用' : '已停用' }}
          </span>
          <button
            v-if="c.canEdit" type="button" :disabled="c.blocked || !!c.draftIssue" :data-testid="'sp-target-edit-' + target.slot"
            @click="c.edit(target, setting)"
          >{{ setting ? '编辑' : '关联本表' }}</button>
          <button
            v-if="setting" type="button" :data-testid="'sp-target-toggle-' + target.slot"
            :disabled="c.blocked || target.credentialUnavailable || !!setting.closedReason"
            @click="c.toggle(setting)"
          >{{ setting.enabled ? '停用' : '启用' }}</button>
          <button
            v-if="c.state?.credentialRotationEnabled" type="button" :data-testid="'sp-target-rotate-' + target.slot"
            :disabled="c.blocked || !c.canEdit || target.credentialUnavailable" @click="c.rotate(target)"
          >{{ bi('更换凭据', 'Change credentials') }}</button>
        </div>
        <p v-if="setting?.closedReason">{{ yidaClosedReasons[setting.closedReason] }}</p>
        <p>接收表单 {{ target.formUuid }} · 应用 {{ target.appType }}</p>
        <p v-if="!target.credentialUnavailable" :data-testid="'sp-target-generation-' + target.slot">
          {{ bi(`凭据第 ${target.credentialGeneration} 代`, `Credential generation ${target.credentialGeneration}`) }}
          <template v-if="target.credentialChangedAt">
            · {{ bi('上次更换', 'Last changed') }}
            <time :datetime="target.credentialChangedAt">{{ new Date(target.credentialChangedAt).toLocaleString(locale) }}</time>
          </template>
        </p>
        <StockPreparationYidaReconciliationSteps :target-ref="target.targetRef" :data-testid="'sp-target-reconciliation-' + target.slot" />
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
    </template>
  </div>
  <StockPreparationYidaCredentialRotation
    v-if="manage && c.rotating && c.state" ref="rotation" :target="c.rotating" :state="c.state"
    :session-client="c.sessionClient" @busy="c.busy = $event" @rotated="c.rotated" @close="closeRotation"
  />
</template>

<script setup lang="ts">
import { computed, proxyRefs, ref, watch } from 'vue'
import { useLocale } from '../../../composables/useLocale'
import type { YidaTargetSettingsController } from '../../../composables/useYidaTargetSettings'
import type { YidaOwnerTarget } from '../../../services/integration/yidaOwner'
import { yidaClosedReasons, type YidaTargetSetting } from '../../../services/integration/yidaTargetSettings'
import type { MetaView } from '../../../multitable/types'
import StockPreparationYidaTargetEditor from './StockPreparationYidaTargetEditor.vue'
import StockPreparationYidaCredentialRotation from './StockPreparationYidaCredentialRotation.vue'
import StockPreparationYidaReconciliationSteps from './StockPreparationYidaReconciliationSteps.vue'

const props = withDefaults(defineProps<{
  controller: YidaTargetSettingsController
  sheetId: string
  views: readonly MetaView[]
  /** False shows the messages only, while the sheet dialog is choosing records to push. */
  manage?: boolean
}>(), { manage: true })
defineSlots<{
  pick?(scope: { target: YidaOwnerTarget; setting: YidaTargetSetting }): unknown
  /** Says which server switches are missing for adding and editing. */
  'edit-hint'?(): unknown
}>()
const c = computed(() => proxyRefs(props.controller))
const { locale } = useLocale()
const bi = (zh: string, en: string) => locale.value === 'zh-CN' ? zh : en
const editor = ref<InstanceType<typeof StockPreparationYidaTargetEditor>>()
const rotation = ref<InstanceType<typeof StockPreparationYidaCredentialRotation>>()
const receipt = ref<HTMLElement>()
watch(receipt, note => note?.scrollIntoView?.({ block: 'nearest' }), { flush: 'post' })

function saving(active: boolean) {
  c.value.busy = active
  if (active) c.value.notice = ''
}
function columnName(setting: YidaTargetSetting, source: string) {
  const column = setting.columns.find(item => item.source === source)
  return c.value.columns.find(field => field.id === column?.fieldId)?.name ?? '列不可用'
}
/** Only asks. The host closes, and once it has disposed the controller this does not ask again. */
function mayLeave(): boolean {
  if (c.value.saving) return false
  if (rotationUnresolved.value) return window.confirm(bi(
    '更换凭据的结果尚未确认。离开后将无法重试原请求。确定离开吗？',
    'The outcome of the credential change is unknown. Leaving will prevent you from retrying the same request. Leave anyway?'))
  if (dirty.value && c.value.editing && c.value.state?.setupDraftsEnabled) return window.confirm(bi(
    '离开后只能恢复已同步的草稿。未保存的凭据会丢失。确定离开吗？',
    'Only synced edits can be restored. Unsaved credentials will be lost. Leave anyway?'))
  return !dirty.value || window.confirm(bi('宜搭配置还没有保存，离开会丢失。确定离开吗？',
    'The YiDa settings are not saved and will be lost. Leave anyway?'))
}
// `editing` is cleared at once, the editor itself only with the next render.
const dirty = computed(() => (!!c.value.editing && !!editor.value?.dirty) || (!!c.value.rotating && !!rotation.value?.dirty))
const rotationUnresolved = computed(() => !!c.value.rotating && !!rotation.value?.unresolved)
function closeRotation() {
  if (mayLeave()) c.value.rotating = null
}
defineExpose({ mayLeave, dirty, rotationUnresolved })
</script>

<style scoped>
.sp-target-settings__tools { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; }
.sp-target-settings__tools > strong:first-child, .sp-target-settings__state { margin-right: auto; }
.sp-target-settings__state { display: inline-flex; align-items: center; gap: 6px; color: var(--ms-text-2); font-size: 13px; }
.sp-target-settings__state::before { content: ''; width: 7px; height: 7px; border-radius: 50%; background: var(--ms-text-3); }
.sp-target-settings__state[data-enabled="true"]::before { background: var(--ms-color-success); }
.sp-target-settings__content { display: grid; grid-template-columns: minmax(0, 1fr); gap: 12px; margin-top: 12px; }
.sp-target-settings__entry { padding: 10px 12px; border-radius: 8px; background: var(--ms-bg-page); }
.sp-target-settings__guide { margin: 0; font-size: 13px; color: var(--ms-text-2); }
.sp-target-settings__entry p { margin: 6px 0; font-size: 13px; color: var(--ms-text-2); }
@media (max-width: 600px) { .sp-target-settings__tools { gap: 8px; } }
</style>
