<template>
  <div class="shared-view">
    <button v-if="!open" type="button" :disabled="disabled" @click="start">{{ t('保存共享筛选视图', 'Save a shared filtered view') }}</button>
    <template v-else>
      <form @submit.prevent="run('preview')">
        <label>{{ t('共享视图名称', 'Shared view name') }} <input v-model.trim="name" maxlength="100" required :disabled="busy"></label>
        <button type="submit" :disabled="busy || !!draft || !name">{{ t('预览共享规则', 'Preview shared rules') }}</button>
        <button type="button" :disabled="busy" @click="clear">{{ t('取消', 'Cancel') }}</button>
      </form>
      <p v-if="error" role="alert">{{ error }}</p>
      <template v-if="draft">
        <strong>{{ draft.name }}</strong>
        <p>{{ t('受众：当前表的读者。可见记录按每位读者的现行权限和以下网格规则实时筛选。', 'Audience: readers of this sheet. Each reader sees live records under their own permissions and the following grid rules.') }}</p>
        <ol><li v-for="rule in draft.conditions" :key="rule.field">{{ fieldName(rule.field) }} ·
          {{ rule.operator === 'isEmpty' ? t('为空', 'is empty') : t('等于', 'equals') + ' ' + displayValue(rule.value) }}</li></ol>
        <p>{{ t('确认后，这组规则及其中的项目号和外购选项将用于新的独立网格。原视图的筛选、排序、成员和本次命中清单均不复制。', 'Confirmation publishes these rules, including the project number and purchase option, in an independent grid. The original filters, sort, membership and matched list are excluded.') }}</p>
        <p>{{ t('网格只选有效标记为真的行，文本和布尔条件沿用网格匹配规则。原视图权限后续变化不会自动同步到这个独立视图。', 'The grid requires an active value of true and uses native text and checkbox comparisons. Later access changes on the original view do not transfer to this independent view.') }}</p>
        <button type="button" :disabled="busy" @click="run('commit')">{{ t('确认保存并打开共享视图', 'Confirm and open shared view') }}</button>
      </template>
    </template>
  </div>
</template>

<script setup lang="ts">
import { computed, onBeforeUnmount, ref, shallowRef, watch } from 'vue'
import { useWorkbenchDraft } from './workbenchDrafts'
import { readAuthSessionSignature } from '../../../composables/authPrincipal'
import { commitAssistantSharedView, previewAssistantSharedView, type AssistantPurchaseFollowUpSource, type AssistantSharedViewDraft } from '../../../multitable/api/businessAssistantDrafts'
import { PROCUREMENT_FIELDS } from '../../../services/integration/stockPreparation/procurementAssistant'

const props = defineProps<{ source: AssistantPurchaseFollowUpSource; isZh: boolean; disabled?: boolean }>()
const emit = defineEmits<{ saved: [target: { sheetId: string; viewId: string }]; 'access-changed': [] }>()
const t = (zh: string, en: string) => props.isZh ? zh : en
const open = ref(false)
const pending = ref<'preview' | 'commit' | null>(null)
const busy = computed(() => pending.value !== null)
const error = ref('')
const initialName = t('采购跟进', 'Purchase follow-up')
const name = ref(initialName)
useWorkbenchDraft(() => open.value && name.value !== initialName)
const draft = shallowRef<AssistantSharedViewDraft | null>(null)
const session = readAuthSessionSignature()
let generation = 0
type Rule = AssistantSharedViewDraft['conditions'][number]
const fieldName = (key: Rule['field']) => t(PROCUREMENT_FIELDS[key][0], PROCUREMENT_FIELDS[key][1])
const displayValue = (v: Rule['value']) => v === true ? t('真', 'true') : v === false ? t('假', 'false') : v

function matchesRequestedConditions(conditions: Rule[], source: AssistantPurchaseFollowUpSource) {
  const expected: Rule[] = [
    { field: 'projectNo', operator: 'is', value: source.projectNo },
    { field: 'makeOrBuy', operator: 'is', value: source.purchaseOption },
    { field: 'active', operator: 'is', value: true },
    source.intent === 'unanswered_purchases'
      ? { field: 'procurementReply', operator: 'isEmpty' }
      : { field: 'procurementDone', operator: 'is', value: false },
  ]
  return Array.isArray(conditions) && conditions.length === expected.length
    && expected.every(rule => conditions.some(c => c?.field === rule.field && c.operator === rule.operator && c.value === rule.value))
}

function start() {
  if (!props.disabled) open.value = true
}
defineExpose({ start, open, committing: computed(() => pending.value === 'commit') })

function clear() {
  generation++
  open.value = false
  pending.value = null
  error.value = ''
  draft.value = null
}
watch(() => [props.source.sheetId, props.source.viewId, props.source.projectNo, props.source.intent, props.source.purchaseOption], clear, { flush: 'sync' })
watch(name, () => { draft.value = null; error.value = '' }, { flush: 'sync' })
onBeforeUnmount(clear)

async function run(action: 'preview' | 'commit') {
  if (busy.value || !name.value || (action === 'commit' && !draft.value)) return
  const current = ++generation
  const isCurrent = () => current === generation && readAuthSessionSignature() === session
  if (!isCurrent()) { emit('access-changed'); return }
  pending.value = action
  error.value = ''
  try {
    if (action === 'preview') {
      const result = await previewAssistantSharedView(name.value, props.source, isCurrent)
      if (!isCurrent()) return
      if (!result.draftId || result.version !== 1 || result.name !== name.value || result.sheetId !== props.source.sheetId
        || result.audience !== 'sheet_readers' || !matchesRequestedConditions(result.conditions, props.source)) throw Error('Invalid preview')
      draft.value = result
    } else {
      const result = await commitAssistantSharedView(draft.value!, isCurrent)
      if (!isCurrent()) return
      if (!result.viewId || result.sheetId !== props.source.sheetId) throw Error('Invalid view')
      clear()
      emit('saved', { sheetId: result.sheetId, viewId: result.viewId })
    }
  } catch (cause) {
    if (!isCurrent()) return
    const { code, status } = cause as { code?: string; status?: number }
    if (status === 401 || status === 404 || code === 'BUSINESS_ASSISTANT_DISABLED') { clear(); emit('access-changed'); return }
    if (status === 403 || status === 410 || code === 'SHARED_VIEW_RESTRICTED' || code === 'DRAFT_SOURCE_CHANGED' || code === 'DRAFT_VERSION_CHANGED') draft.value = null
    if (code === 'SHARED_VIEW_RESTRICTED') error.value = t('来源含个人或受限配置，无法向本表读者发布。可创建受控跟进表。', 'The source is personal or restricted. Use a controlled follow-up table for these items.')
    else if (status === 403) error.value = t('当前无法管理本表的共享视图，请检查权限和助理策略。', 'Shared view management is unavailable. Check access and assistant policy.')
    else if (code === 'DRAFT_SOURCE_CHANGED' || code === 'DRAFT_VERSION_CHANGED' || status === 410) error.value = t('草案范围变化或已过期，请重新预览。', 'The draft changed or expired. Preview it again.')
    else error.value = t('操作未完成，请重试。', 'The action did not complete. Please retry.')
  } finally {
    if (generation === current) pending.value = null
  }
}
</script>

<style scoped>
.shared-view { margin-top: .75rem; }
.shared-view form { display: flex; flex-wrap: wrap; gap: .5rem; align-items: end; }
.shared-view label { display: grid; gap: .25rem; }
.shared-view input, .shared-view button { font: inherit; padding: .35rem .6rem; }
</style>
