<template>
  <section class="post-panel" data-testid="batch-role-fill-panel">
    <header class="post-panel__header">
      <h2>{{ detail?.title || tr('本批填写', 'Fill this batch') }}</h2>
      <MtButton :disabled="submitting || editor?.busy" @click="close">{{ tr('返回流程详情', 'Back to workflow') }}</MtButton>
    </header>
    <p v-if="loading" role="status">{{ tr('正在读取本批记录…', 'Reading batch records…') }}</p>
    <p v-if="submitted" role="status">{{ tr('本岗位已提交。', 'Your submission has been recorded.') }}</p>
    <p v-if="error" role="alert">{{ error }}</p>
    <MtButton v-if="!loading && !detail" @click="load()">{{ tr('重新读取', 'Reload') }}</MtButton>
    <template v-if="detail?.batchPost">
      <BatchPostProgress :posts="context?.postProgress ?? detail.batchPost.postProgress" :is-zh="isZh" />
      <p v-if="isBatchPostComplete(detail)" role="status">{{ batchCompletedLabel(isZh) }}</p>
      <template v-else-if="context && canFill && !submitted">
        <h3>{{ context.handling?.postLabel }}</h3>
        <p v-if="context.deletedCount" role="status">{{ batchDeletedLabel(context.deletedCount, isZh) }}</p>
        <BatchResultEditor
          v-if="!allDeleted"
          ref="editor" :key="instanceId" :instance-id="instanceId" :context="context" :is-zh="isZh"
          :context-generation="generation" :refreshing="submitting || loading" @source-updated="sourceUpdated"
        />
        <el-form v-if="!context.handling?.blockedReason" label-position="top" @submit.prevent="submit">
          <ApprovalHandlerFields
            v-if="detail.formSchema?.fields?.length" v-model="writes" :schema="detail.formSchema" :snapshot="detail.formSnapshot"
            :field-access="detail.fieldAccess" :current-user-id="userId" :independent="true" :disabled="submitting || loading"
          />
          <el-form-item :label="tr('办理意见', 'Handling comment')" :required="detail.handlerOpinionRequired">
            <el-input v-model="comment" type="textarea" :rows="2" :disabled="submitting || loading" />
          </el-form-item>
          <p v-if="formError" role="alert">{{ formError }}</p>
          <MtButton variant="primary" data-testid="submit-post" :disabled="submitting || loading || editor?.editingLocked" @click="submit">
            {{ submitting ? tr('提交中…', 'Submitting…') : batchSubmitLabel(isZh) }}
          </MtButton>
        </el-form>
      </template>
      <p v-else-if="!loading && !submitted" role="status">{{ tr('当前没有可提交的岗位。', 'You have no outstanding position to submit.') }}</p>
    </template>
  </section>
</template>

<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, ref, watch } from 'vue'
import { dispatchAction, getApproval } from '../../approvals/api'
import { useApprovalPermissions } from '../../approvals/permissions'
import { onAuthSessionSwitch } from '../../composables/authPrincipal'
import { useAuth } from '../../composables/useAuth'
import type { UnifiedApprovalDTO } from '../../types/approval'
import { multitableClient } from '../../multitable/api/client'
import type { BatchPushContext } from '../../multitable/api/batch-push'
import { MtButton } from '../../multitable/ui'
import ApprovalHandlerFields from './ApprovalHandlerFields.vue'
import BatchPostProgress from './BatchPostProgress.vue'
import BatchResultEditor from './BatchResultEditor.vue'
import { handlerFieldStates, handlerFieldWrites, handlerFieldsMissingRequired } from './handlerFields'
import { batchCompletedLabel, batchDeletedLabel, batchSubmitLabel, isBatchPostComplete } from './batchPost'

const props = defineProps<{ instanceId: string; sheetId: string; isZh: boolean }>()
const emit = defineEmits<{ (e: 'saved'): void; (e: 'submitted'): void; (e: 'close'): void }>()
const tr = (zh: string, en: string) => props.isZh ? zh : en
const auth = useAuth()
const { canAct } = useApprovalPermissions()
const detail = ref<UnifiedApprovalDTO>()
const context = ref<BatchPushContext>()
const allDeleted = computed(() => !!context.value?.deletedCount && !context.value.rows.length && !context.value.handling?.blockedReason)
const editor = ref<InstanceType<typeof BatchResultEditor>>()
const loading = ref(false)
const submitting = ref(false)
const submitted = ref(false)
const comment = ref('')
const writes = ref<Record<string, unknown>>({})
const userId = ref<string | null>(null)
const error = ref('')
const formError = ref('')
const generation = ref(0)
const states = computed(() => handlerFieldStates(detail.value?.formSchema, detail.value?.formSnapshot, detail.value?.fieldAccess, writes.value, true))
const canFill = computed(() => {
  const d = detail.value
  return d?.status === 'pending' && d.currentNodeType === 'handler' && !!d.batchPost?.postLabel &&
    d.canDecideCurrentNode === true && canAct.value && Number.isSafeInteger(d.version) && (d.version ?? -1) >= 0
})
function accepts(data: BatchPushContext | null, approved: UnifiedApprovalDTO): data is BatchPushContext {
  const task = data?.handling
  return !!data && data.sheetId === props.sheetId && data.groupId === approved.multitableBatchGroupId &&
    !!task?.postLabel && task.postLabel === approved.batchPost?.postLabel && task.independent === true &&
    !!task.round && !!data.postProgress?.length && Array.isArray(task.missingRecordIds)
}
function unavailable() {
  context.value = detail.value = undefined
  error.value = tr('无法核对本批和本岗的填写权限，请从待办重新打开。', 'Could not verify the batch or assignment. Reopen it from your tasks.')
}
async function load(keepInput = false) {
  const turn = ++generation.value
  const id = props.instanceId
  loading.value = true
  error.value = ''
  formError.value = ''
  if (!keepInput) {
    detail.value = context.value = undefined
    comment.value = ''
    writes.value = {}
  }
  try {
    if (!id || !props.sheetId || /[/?#]/.test(id)) throw Error()
    const current = await getApproval(id)
    if (turn !== generation.value) return
    if (current.id !== id || !current.batchPost || current.batchPost.sheetId !== props.sheetId || !current.multitableBatchGroupId) {
      unavailable()
      return
    }
    if (current.batchPost.postLabel !== detail.value?.batchPost?.postLabel || current.currentNodeKey !== detail.value?.currentNodeKey) {
      comment.value = ''
      writes.value = {}
      context.value = undefined
    }
    detail.value = current
    const actor = auth.getCurrentUser()?.id
    userId.value = typeof actor === 'string' ? actor : null
    if (!canFill.value || submitted.value) {
      context.value = undefined
      return
    }
    const fresh = await multitableClient.getBatchPushContext(id)
    if (turn !== generation.value) return
    if (!accepts(fresh, current)) return unavailable()
    context.value = fresh
  } catch {
    if (turn === generation.value) unavailable()
  } finally {
    if (turn === generation.value) loading.value = false
  }
}
function sourceUpdated(fresh: BatchPushContext | null, sourceGeneration?: number) {
  if (sourceGeneration !== generation.value || !context.value || !detail.value) return
  if (!accepts(fresh, detail.value)) return unavailable()
  context.value = fresh
  formError.value = ''
  emit('saved')
}
async function submit() {
  if (submitting.value || submitted.value || loading.value || !canFill.value || !detail.value || !context.value) return
  formError.value = ''
  if (!allDeleted.value && !editor.value?.validatePost()) return
  if (handlerFieldsMissingRequired(states.value) || (detail.value.handlerOpinionRequired && !comment.value.trim())) {
    formError.value = tr('请补全流程必填项和必填办理意见。', 'Complete all required form fields and the required comment.')
    return
  }
  const own = generation.value
  const fieldWrites = handlerFieldWrites(states.value, writes.value)
  submitting.value = true
  try {
    await dispatchAction(props.instanceId, {
      action: 'handle', expectedVersion: detail.value.version,
      ...(comment.value.trim() ? { comment: comment.value.trim() } : {}),
      ...(Object.keys(fieldWrites).length ? { fieldWrites } : {}),
    })
    if (own !== generation.value) return
    submitted.value = true
    submitting.value = false
    emit('submitted')
    if (own === generation.value) await load()
  } catch (reason) {
    if (own !== generation.value) return
    submitting.value = false
    const incomplete = (reason as { code?: string } | null)?.code === 'BATCH_RESULTS_INCOMPLETE'
    await load(true)
    await nextTick()
    if (own + 1 !== generation.value || !canFill.value || submitted.value) return
    formError.value = incomplete
      ? tr('本岗仍有待填记录，请补全并保存后再提交。', 'Complete and save the remaining rows before submitting.')
      : tr('提交未获确认。已重新读取进度，请核对后重试。', 'Submission was not confirmed. Check the refreshed progress before retrying.')
    if (incomplete) editor.value?.validatePost()
  }
}
function close() {
  if ((editor.value?.dirty || comment.value || Object.keys(writes.value).length) &&
    !window.confirm(tr('离开将丢失尚未保存的填写，确认离开？', 'Leave and discard unsaved changes?'))) return
  emit('close')
}
function reset() {
  submitting.value = submitted.value = false
  userId.value = null
  void load()
}
watch([() => props.instanceId, () => props.sheetId], reset, { immediate: true })
const stop = onAuthSessionSwitch(reset)
onBeforeUnmount(() => { ++generation.value; stop() })
</script>

<style scoped>
.post-panel { margin: 16px auto; padding: 20px; width: min(1120px, 100%); box-sizing: border-box; max-height: 100%; overflow: auto; background: var(--el-bg-color); color: var(--el-text-color-primary); }
.post-panel__header { display: flex; align-items: center; justify-content: space-between; gap: 12px; flex-wrap: wrap; }
.post-panel h2, .post-panel h3 { margin-block: 8px; overflow-wrap: anywhere; }
.post-panel [role="alert"] { color: var(--el-color-danger); }
@media (max-width: 640px) { .post-panel { margin: 0; padding: 12px; } }
</style>
