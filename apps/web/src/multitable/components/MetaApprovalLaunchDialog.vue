<!--
  #7094 S1b 「发起流程」: one confirmed batch of selected rows → exactly one approval instance.

  On open: ONE clientRequestId is minted for this dialog session (utils/uuid.ts, works over plain HTTP) and the
  selected row ids are snapshotted; the picker lists GET …/approval-flows/launchable (linked + published +
  visible to the viewer). A single choice is preselected but the scope line is still shown. Confirm POSTs
  { templateId, rowIds, clientRequestId }; every retry in the same session reuses the SAME id, so a double
  click or a retry after a dropped answer returns the same launch (201 first, 200 replay). Once a request has
  been sent the flow choice is locked (the id is bound to it); to launch something else, close and reopen.
  The sheet id is snapshotted with the rows (the workbench may switch sheets underneath), and closing is
  ignored while a request is in flight.
-->
<template>
  <div v-if="visible" class="meta-approval-launch__overlay" @click.self="requestClose">
    <div class="meta-approval-launch" role="dialog" aria-modal="true" data-testid="approval-launch-dialog">
      <div class="meta-approval-launch__header">
        <strong>{{ isZh ? '发起流程' : 'Launch flow' }}</strong>
        <button class="meta-approval-launch__close" type="button" :aria-label="isZh ? '关闭' : 'Close'" @click="requestClose">&times;</button>
      </div>

      <p class="meta-approval-launch__scope" data-testid="approval-launch-scope">
        {{ isZh ? `本次将为已选的 ${rowIds.length} 行发起一个流程实例。` : `One flow instance will be created for the ${rowIds.length} selected rows.` }}
      </p>

      <div v-if="loading" class="meta-approval-launch__state" data-testid="approval-launch-loading">{{ isZh ? '加载中…' : 'Loading…' }}</div>
      <div v-else-if="loadError" class="meta-approval-launch__error" role="alert" data-testid="approval-launch-load-error">{{ loadError }}</div>
      <div v-else-if="flows.length === 0" class="meta-approval-launch__state" data-testid="approval-launch-empty">
        {{ isZh ? '本表没有你可发起的流程。请管理员在「表设置 → 关联流程」中关联已发布的流程。' : 'No flow can be launched from this sheet. Ask an administrator to link a published flow.' }}
      </div>
      <fieldset v-else class="meta-approval-launch__flows" :disabled="choiceLocked" data-testid="approval-launch-flows">
        <label v-for="flow in flows" :key="flow.templateId" class="meta-approval-launch__flow" data-testid="approval-launch-flow">
          <input v-model="selectedTemplateId" type="radio" name="approval-launch-flow" :value="flow.templateId" />
          <span class="meta-approval-launch__flow-name">{{ sheetApprovalFlowDisplayName(flow, isZh) }}</span>
          <span v-if="flow.positions.length > 0" class="meta-approval-launch__flow-meta">{{ flow.positions.map((position) => position.seatLabel).filter(Boolean).join(' / ') }}</span>
        </label>
      </fieldset>
      <p v-if="choiceLocked && !result" class="meta-approval-launch__state" data-testid="approval-launch-locked">
        {{ isZh ? '本次请求已发出，如需改选流程请关闭后重新发起。' : 'This request was sent; close and reopen to choose another flow.' }}
      </p>

      <div v-if="error" class="meta-approval-launch__error" role="alert" data-testid="approval-launch-error">{{ error.message }}</div>
      <div v-if="result" class="meta-approval-launch__ok" role="status" data-testid="approval-launch-result">
        <div>{{ result.replayed ? (isZh ? '已发起（重复提交，返回的是同一次发起结果）。' : 'Launched (a repeat of the same request returned the same launch).') : (isZh ? '已发起。' : 'Launched.') }}</div>
        <div class="meta-approval-launch__ids">{{ isZh ? '发起编号' : 'Launch' }}: <code data-testid="approval-launch-id">{{ result.launch.id }}</code></div>
      </div>

      <div class="meta-approval-launch__footer">
        <button type="button" class="meta-approval-launch__btn" @click="requestClose">{{ result ? (isZh ? '完成' : 'Done') : (isZh ? '取消' : 'Cancel') }}</button>
        <button
          v-if="!result"
          type="button"
          class="meta-approval-launch__btn meta-approval-launch__btn--primary"
          :disabled="!canConfirm"
          data-testid="approval-launch-confirm"
          @click="confirm"
        >{{ submitting ? (isZh ? '发起中…' : 'Launching…') : error?.kind === 'retry-same-request' ? (isZh ? '重试' : 'Retry') : (isZh ? '确认发起' : 'Launch') }}</button>
      </div>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { useLocale } from '../../composables/useLocale'
import { randomUuid } from '../../utils/uuid'
import type { MultitableApiClient } from '../api/client'
import {
  sheetApprovalFlowDisplayName,
  sheetApprovalLaunchErrorMessage,
  type LaunchableSheetApprovalFlow,
  type SheetApprovalLaunchErrorKind,
  type SheetApprovalLaunchResult,
} from '../utils/sheet-approval-flows'

const props = defineProps<{
  visible: boolean
  sheetId: string
  recordIds: string[]
  client: Pick<MultitableApiClient, 'listLaunchableSheetApprovalFlows' | 'launchSheetApproval'>
}>()
const emit = defineEmits<{
  (e: 'close'): void
  (e: 'launched', result: SheetApprovalLaunchResult): void
}>()

const { isZh } = useLocale()

const loading = ref(false)
const loadError = ref<string | null>(null)
const flows = ref<LaunchableSheetApprovalFlow[]>([])
const selectedTemplateId = ref('')
const rowIds = ref<string[]>([])
const sheetId = ref('')
const clientRequestId = ref('')
const submitting = ref(false)
const attempted = ref(false)
const error = ref<{ message: string; kind: SheetApprovalLaunchErrorKind } | null>(null)
const result = ref<SheetApprovalLaunchResult | null>(null)
let session = 0

const choiceLocked = computed(() => attempted.value && error.value?.kind !== 'final')
const canConfirm = computed(() =>
  !submitting.value
  && !loading.value
  && !result.value
  && rowIds.value.length > 0
  && Boolean(selectedTemplateId.value)
  && error.value?.kind !== 'reopen',
)

async function open(): Promise<void> {
  const current = ++session
  // One id per dialog session; every confirm / retry below reuses it.
  clientRequestId.value = randomUuid()
  rowIds.value = [...new Set(props.recordIds)]
  sheetId.value = props.sheetId
  flows.value = []
  selectedTemplateId.value = ''
  loadError.value = null
  error.value = null
  result.value = null
  attempted.value = false
  submitting.value = false
  loading.value = true
  try {
    const listed = await props.client.listLaunchableSheetApprovalFlows(sheetId.value)
    if (current !== session) return
    flows.value = listed
    if (listed.length === 1) selectedTemplateId.value = listed[0]!.templateId
  } catch (failure) {
    if (current !== session) return
    loadError.value = sheetApprovalLaunchErrorMessage(failure, isZh.value).message
  } finally {
    if (current === session) loading.value = false
  }
}

async function confirm(): Promise<void> {
  if (!canConfirm.value) return
  const current = session
  submitting.value = true
  attempted.value = true
  error.value = null
  try {
    const launched = await props.client.launchSheetApproval(sheetId.value, {
      templateId: selectedTemplateId.value,
      rowIds: rowIds.value,
      clientRequestId: clientRequestId.value,
    })
    if (current !== session) return
    result.value = launched
    emit('launched', launched)
  } catch (failure) {
    if (current !== session) return
    error.value = sheetApprovalLaunchErrorMessage(failure, isZh.value)
  } finally {
    if (current === session) submitting.value = false
  }
}

function requestClose(): void {
  // The answer to an in-flight request is the only proof of what happened; do not drop it mid-flight.
  if (submitting.value) return
  emit('close')
}

watch(
  () => props.visible,
  (visible) => {
    if (visible) void open()
    else session += 1
  },
  { immediate: true },
)
</script>

<style scoped>
.meta-approval-launch__overlay { position: fixed; inset: 0; background: rgba(0, 0, 0, 0.35); display: flex; align-items: center; justify-content: center; z-index: 2000; }
.meta-approval-launch { background: #fff; border-radius: 8px; width: min(480px, 92vw); max-height: 80vh; overflow: auto; padding: 16px 20px; box-shadow: 0 8px 24px rgba(0, 0, 0, 0.18); }
.meta-approval-launch__header { display: flex; justify-content: space-between; align-items: center; margin-bottom: 8px; }
.meta-approval-launch__close { border: none; background: none; font-size: 20px; cursor: pointer; }
.meta-approval-launch__scope { font-size: 13px; margin: 0 0 12px; }
.meta-approval-launch__flows { border: none; margin: 0 0 12px; padding: 0; display: flex; flex-direction: column; gap: 6px; }
.meta-approval-launch__flow { display: flex; align-items: center; gap: 8px; font-size: 13px; cursor: pointer; }
.meta-approval-launch__flow-meta { color: #888; font-size: 12px; }
.meta-approval-launch__state { color: #888; font-size: 12px; margin-bottom: 8px; }
.meta-approval-launch__error { color: #f56c6c; font-size: 12px; margin-bottom: 8px; }
.meta-approval-launch__ok { color: #67c23a; font-size: 12px; margin-bottom: 8px; }
.meta-approval-launch__ids code { font-size: 11px; }
.meta-approval-launch__footer { display: flex; justify-content: flex-end; gap: 8px; margin-top: 12px; }
.meta-approval-launch__btn { padding: 4px 12px; border: 1px solid #dcdfe6; border-radius: 4px; background: #fff; cursor: pointer; font-size: 12px; }
.meta-approval-launch__btn:disabled { cursor: not-allowed; opacity: 0.5; }
.meta-approval-launch__btn--primary { background: #409eff; border-color: #409eff; color: #fff; }
</style>
