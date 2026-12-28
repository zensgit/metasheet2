<template>
  <div class="follow-up-table" data-test="procurement-follow-up-table">
    <button v-if="!open" type="button" :disabled="disabled" @click="start">{{ forOccurrence ? t('生成备料复核表', 'Create a stock review table') : t('把这些做成跟进表', 'Create a follow-up table from these matches') }}</button>
    <template v-else>
      <form @submit.prevent="preview">
        <label>
          {{ t('目标 Base', 'Destination Base') }}
          <select v-model="baseId" :disabled="busy !== null" required>
            <option value="" disabled>{{ t('选择目标 Base', 'Choose a destination Base') }}</option>
            <option v-for="base in bases" :key="base.id" :value="base.id">{{ base.name }}</option>
          </select>
        </label>
        <label>
          {{ t('跟进表名称', 'Follow-up table name') }}
          <input v-model.trim="name" :disabled="busy !== null" maxlength="100" required />
        </label>
        <button type="submit" :disabled="busy !== null || !baseId || !name || !!draft">{{ t('预览跟进表', 'Preview follow-up table') }}</button>
        <button type="button" :disabled="busy === 'commit'" @click="close">{{ t('取消', 'Cancel') }}</button>
      </form>
      <p v-if="forOccurrence">{{ t('本表只跟进当前核实的一个 BOM 安装位置。', 'This table tracks the one verified BOM position.') }}</p>
      <p v-else>{{ t('范围限于本次读取的前 200 个项目行位置。未判定项和此范围外的记录不进入跟进表。', 'The scope covers the first 200 project row positions in this read. Undetermined items and records outside this window are excluded.') }}</p>
      <p v-if="busy === 'bases'">{{ t('正在读取可选择的 Base…', 'Loading available Bases…') }}</p>
      <p v-if="busy === 'preview'">{{ t('正在重新核对命中范围…', 'Rechecking which records match…') }}</p>
      <p v-if="busy === 'commit'">{{ t('正在创建跟进表…', 'Creating the follow-up table…') }}</p>
      <p v-if="message" role="alert">{{ message }}</p>
      <template v-if="draft">
        <strong>{{ draft.baseName }} / {{ draft.name }}</strong>
        <p>{{ t('服务器本次核定', 'Verified for this draft') }} · {{ draft.recordCount }} {{ t('项', 'items') }}</p>
        <p>{{ t('建表后可逐项设置跟进截止日。未完成的事项会在表内标出今日到期或已逾期。', 'Set a due date for each item after creation. The table marks open items that are due today or overdue.') }}</p>
        <p v-if="draft.recordCount !== matchCount">{{ t(`上次查询命中 ${matchCount} 项，请核对本次预览。`, `The earlier query matched ${matchCount} items. Review this refreshed preview.`) }}</p>
        <p>{{ draft.audience === 'actor_only'
          ? t('受众：本次来源使用个人视图，只有发起人能查看受控跟进事项，查看时会复核源与目标权限。', 'Audience: these items come from a personal view. Only the initiator can open them, with source and destination access checked again.')
          : t('受众：查看受控事项需同时有目标表、来源视图和对应源行的读取权限。', 'Audience: each item requires read access to the destination table, source view and corresponding source record.') }}</p>
        <p>{{ t('目标表读者可见表名和工作字段。物料名称、采购回复等源值只在获准的来源入口读取。', 'Destination readers can see the table name and work fields. Material names and procurement replies are read through the authorized source.') }}</p>
        <details>
          <summary>{{ t('核对草案中的事项', 'Review items in this draft') }}</summary>
          <ol><li v-for="(item, index) in draft.items" :key="index">{{ item.label || t('来源记录', 'Source record') }}</li></ol>
        </details>
        <button type="button" :disabled="busy !== null" @click="commit">{{ t('确认创建并打开跟进表', 'Confirm and open follow-up table') }}</button>
      </template>
    </template>
  </div>
</template>

<script setup lang="ts">
import { computed, onBeforeUnmount, ref, shallowRef, watch } from 'vue'
import { useWorkbenchDraft } from './workbenchDrafts'
import { readAuthSessionSignature } from '../../../composables/authPrincipal'
import { multitableClient } from '../../../multitable/api/client'
import { commitAssistantFollowUp, previewAssistantFollowUp, type AssistantFollowUpDraft, type AssistantFollowUpSource } from '../../../multitable/api/businessAssistantDrafts'
import { PROCUREMENT_PAGE_SIZE } from '../../../services/integration/stockPreparation/procurementAssistant'

const props = defineProps<{ source: AssistantFollowUpSource; matchCount: number; isZh: boolean; disabled?: boolean }>()
const emit = defineEmits<{
  created: [target: { sheetId: string; viewId: string }]
  'access-changed': []
}>()
const t = (zh: string, en: string) => props.isZh ? zh : en
const forOccurrence = computed(() => props.source.intent === 'bom_occurrence')
const open = ref(false)
const busy = ref<'bases' | 'preview' | 'commit' | null>(null)
const bases = ref<Array<{ id: string; name: string }>>([])
const baseId = ref('')
const name = ref('')
let initialName = ''
useWorkbenchDraft(() => open.value && (!!baseId.value || name.value !== initialName))
const message = ref('')
const draft = shallowRef<AssistantFollowUpDraft | null>(null)
const session = readAuthSessionSignature()
let generation = 0

function close() {
  generation++
  open.value = false
  busy.value = null
  bases.value = []
  baseId.value = ''
  draft.value = null
  message.value = ''
}

watch(() => [props.source.projectNo, props.source.sheetId, props.source.viewId, props.source.intent, props.source.intent === 'bom_occurrence' ? props.source.reviewKey : props.source.purchaseOption], close, { flush: 'sync' })
watch([baseId, name], () => {
  draft.value = null
  message.value = ''
}, { flush: 'sync' })
onBeforeUnmount(close)

async function perform(action: NonNullable<typeof busy.value>, operation: (isCurrent: () => boolean) => Promise<void>) {
  if (busy.value) return
  const currentGeneration = ++generation
  const isCurrent = () => generation === currentGeneration && readAuthSessionSignature() === session
  if (!isCurrent()) { emit('access-changed'); return }
  busy.value = action
  message.value = ''
  try {
    await operation(isCurrent)
  } catch (error) {
    if (!isCurrent()) return
    const { status, code } = (error ?? {}) as { status?: number; code?: string }
    if (status === 401 || status === 403 || status === 404) {
      close()
      emit('access-changed')
      return
    }
    if (status === 409 || status === 410 || status === 413) draft.value = null
    if (code === 'FOLLOW_UP_EMPTY') message.value = t('重新核对后没有可创建的命中项。请重新查询项目。', 'No verified matches remain. Run the project query again.')
    else if (status === 413) message.value = t('无法在读取上限内核定本次范围，请缩小来源视图后重新查询。', 'This scope could not be verified within the read limit. Narrow the source view and run the query again.')
    else if (status === 409 || status === 410) message.value = t('来源、目标或草案版本已变化或过期，请重新预览。', 'The source, destination or draft changed or expired. Preview it again.')
    else if (status === 400) message.value = t('请检查跟进表名称和目标 Base，再重新预览。', 'Check the table name and destination Base, then preview again.')
    else message.value = t('请求未完成，请重试。', 'The request did not complete. Please retry.')
  } finally {
    if (generation === currentGeneration) busy.value = null
  }
}

function start() {
  if (open.value || props.disabled) return
  open.value = true
  const now = new Date()
  const today = now.toLocaleDateString(props.isZh ? 'zh-CN' : 'en-US')
  name.value = forOccurrence.value ? t(`备料复核 ${today}`, `Stock review ${today}`) : t(`采购跟进 ${today}`, `Purchase follow-up ${today}`)
  initialName = name.value
  void perform('bases', async isCurrent => {
    const { bases: available } = await multitableClient.listBases({ force: true })
    if (!isCurrent()) return
    bases.value = available.map(({ id, name }) => ({ id, name }))
    if (!bases.value.length) message.value = t('当前没有可选择的目标 Base。', 'No destination Base is available to this session.')
  })
}

function preview() {
  if (!baseId.value || !name.value || draft.value) return
  void perform('preview', async isCurrent => {
    const result = await previewAssistantFollowUp(baseId.value, name.value, props.source, isCurrent)
    if (!isCurrent()) return
    if (!result.draftId || result.version !== 1 || result.baseId !== baseId.value || result.name !== name.value
      || !['source_and_target', 'actor_only'].includes(result.audience)
      || !Number.isSafeInteger(result.recordCount) || result.recordCount < 1 || result.recordCount > (forOccurrence.value ? 1 : PROCUREMENT_PAGE_SIZE)
      || !Array.isArray(result.items) || result.items.length !== result.recordCount
      || !result.items.every(item => item && (item.label === null || typeof item.label === 'string'))) {
      throw new Error('Invalid follow-up preview')
    }
    draft.value = result
  })
}

function commit() {
  const frozen = draft.value
  if (!frozen || frozen.baseId !== baseId.value || frozen.name !== name.value) return
  void perform('commit', async isCurrent => {
    const result = await commitAssistantFollowUp(frozen, isCurrent)
    if (!isCurrent()) return
    if (result.baseId !== frozen.baseId || !result.sheetId || !result.viewId) throw new Error('Invalid follow-up target')
    close()
    emit('created', { sheetId: result.sheetId, viewId: result.viewId })
  })
}
defineExpose({ start, open, committing: computed(() => busy.value === 'commit') })
</script>

<style scoped>
.follow-up-table { margin-top: .75rem; }
.follow-up-table form { display: flex; flex-wrap: wrap; align-items: end; gap: .5rem; }
.follow-up-table label { display: grid; gap: .25rem; }
.follow-up-table input, .follow-up-table select, .follow-up-table button { font: inherit; padding: .35rem .6rem; }
.follow-up-table details { margin-block: .5rem; }
</style>
