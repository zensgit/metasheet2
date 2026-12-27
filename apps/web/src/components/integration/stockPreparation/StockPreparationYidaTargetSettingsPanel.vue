<!-- Configuration of one sheet's YiDa targets, shared by the sheet dialog and the project page. It can never send:
     a host that offers sending puts its own checkbox into #pick. No root element, see stock-preparation-yida-controls.css. -->
<template>
  <StockPreparationYidaTargetEditor
    v-if="c.editing && c.state && c.client" ref="editor" :state="c.state" :client="c.client" :session-client="c.sessionClient"
    :sheet-id="sheetId" :views="views" :fields="c.columns" :targets="c.targets" :existing="c.editing.target" :previous="c.editing.setting"
    :restored="c.editing.draft" :draft-unavailable="c.draftsUnavailable" @draft-change="c.updateDraft" @draft-warning="c.draftWarning = $event"
    @registered="c.targets = $event" @busy="c.busy = $event" @close="c.editing = null" @saved="c.saved"
  />
  <div v-else-if="manage" class="sp-target-settings__tools">
    <strong>本表已配置 {{ c.settings.length }} 个目标</strong>
    <button type="button" data-testid="sp-target-reload" :disabled="c.blocked" @click="c.load">刷新列表</button>
    <button
      v-if="c.canEdit" type="button" class="primary" data-testid="sp-target-add"
      :disabled="c.blocked || !c.loaded || c.targets.length >= 16" @click="c.edit()"
    >＋ 添加目标</button>
  </div>
  <p v-if="c.error" role="alert">{{ c.error }}</p>
  <p v-if="c.notice" role="status">{{ c.notice }}</p>
  <p v-if="manage && c.draftWarning" role="alert">{{ c.draftWarning }}</p>
  <p v-if="c.busy && !c.loaded" role="status">正在读取当前表配置…</p>
  <div v-if="manage" v-show="!c.editing" class="sp-target-settings__content">
    <slot v-if="!c.canEdit" name="edit-hint">
      <p>新增或修改映射需要同时开启“保存及复用连接”“测试连接”和“读取表单字段”。</p>
    </slot>
    <template v-if="c.loaded">
      <div v-for="item in c.editDrafts" :key="item.targetRef" class="sp-target-settings__tools">
        <strong>未完成的编辑 · {{ item.targetRef ? (item.draft.baseVersion ? '编辑配置' : '关联本表') : '添加目标' }}
          {{ item.draft.name || item.draft.formUuid }}</strong>
        <button type="button" :disabled="c.blocked" data-testid="sp-target-resume" @click="c.resume(item)">继续填写</button>
        <button type="button" :disabled="c.blocked" data-testid="sp-target-discard" @click="c.discard(item)">丢弃草稿</button>
      </div>
      <p v-if="c.canEdit" class="sp-target-settings__guide">
        使用已有宜搭表单，请点「关联本表」或「编辑」。要推送到另一张表单，请点「添加目标」。
      </p>
      <article v-for="{ target, setting } in c.entries" :key="target.targetRef" class="sp-target-settings__entry">
        <div class="sp-target-settings__tools">
          <slot v-if="setting" name="pick" :target="target" :setting="setting"><span><strong>{{ setting.name }}</strong></span></slot>
          <strong v-else>{{ target.slot === 1 ? '产品资料表' : '目标 ' + target.slot }}</strong>
          <span class="sp-target-settings__state" :data-enabled="!!setting?.enabled">
            {{ !setting ? '已登记，未关联本表' : setting.enabled ? '已启用' : '已停用' }}
          </span>
          <button
            v-if="c.canEdit" type="button" :disabled="c.blocked" :data-testid="'sp-target-edit-' + target.slot"
            @click="c.edit(target, setting)"
          >{{ setting ? '编辑' : '关联本表' }}</button>
          <button
            v-if="setting" type="button" :data-testid="'sp-target-toggle-' + target.slot" :disabled="c.blocked"
            @click="c.toggle(setting)"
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
    </template>
  </div>
</template>

<script setup lang="ts">
import { computed, proxyRefs, ref } from 'vue'
import { useLocale } from '../../../composables/useLocale'
import type { YidaTargetSettingsController } from '../../../composables/useYidaTargetSettings'
import type { YidaOwnerTarget } from '../../../services/integration/yidaOwner'
import type { YidaTargetSetting } from '../../../services/integration/yidaTargetSettings'
import type { MetaView } from '../../../multitable/types'
import StockPreparationYidaTargetEditor from './StockPreparationYidaTargetEditor.vue'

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
const editor = ref<InstanceType<typeof StockPreparationYidaTargetEditor>>()

function columnName(setting: YidaTargetSetting, source: string) {
  const column = setting.columns.find(item => item.source === source)
  return c.value.columns.find(field => field.id === column?.fieldId)?.name ?? '列不可用'
}
/** Only asks. The host closes, and once it has disposed the controller this does not ask again. */
function mayLeave(): boolean {
  if (c.value.state?.setupDraftsEnabled && dirty.value && !c.value.saving) {
    return window.confirm(locale.value === 'zh-CN'
      ? '配置还没有正式保存。离开后只能恢复已同步的草稿，未保存的连接凭据不会保留。确定离开吗？'
      : 'Only synced draft edits can be restored. Unsaved credentials will be lost. Leave anyway?')
  }
  return !c.value.saving && (!dirty.value || window.confirm(locale.value === 'zh-CN'
    ? '宜搭配置还没有保存，离开会丢失。确定离开吗？'
    : 'The YiDa settings are not saved and will be lost. Leave anyway?'))
}
// `editing` is cleared at once, the editor itself only with the next render.
const dirty = computed(() => !!c.value.editing && !!editor.value?.dirty)
defineExpose({ mayLeave, dirty })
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
