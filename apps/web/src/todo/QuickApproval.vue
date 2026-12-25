<script setup lang="ts">
import { computed, onBeforeUnmount, ref } from 'vue'
import { previewDecision, submitDecision, type Decision, type Preview } from './quickApprovalApi'

const props = defineProps<{ isZh: boolean }>()
const dialog = ref<HTMLDialogElement | null>(null)
const emit = defineEmits<{ refresh: [] }>()

const phase = ref<'idle' | 'loading' | 'form' | 'missing' | 'submitting' | 'done'>('idle')
const preview = ref<Preview | null>(null)
const action = ref<Decision | null>(null)
const comment = ref('')
const notice = ref('')
/** Set only while the notice sends the reader to the details page. */
const detailsHref = ref('')
let seq = 0
let currentId = ''
let guard: () => void

const t = (zh: string, en: string) => (props.isZh ? zh : en)

function retire() {
  seq += 1
  if (dialog.value?.open) dialog.value.close()
  currentId = ''
  phase.value = 'idle'
  preview.value = null
  action.value = null
  comment.value = ''
  notice.value = ''
  detailsHref.value = ''
}

function retireUnlessEligible(stillEligible: (id: string) => boolean) {
  if (!currentId || phase.value === 'done' || stillEligible(currentId)) return
  if (phase.value === 'submitting') {
    preview.value = null
    action.value = null
    comment.value = ''
    return
  }
  retire()
}

onBeforeUnmount(retire)
defineExpose({ open, retire, retireUnlessEligible })

function detailsPath(id: string) {
  return `/approvals/${encodeURIComponent(id)}`
}

function needs(mode: Preview['commentRequired'], chosen: Decision) {
  return mode === 'always' || (mode === 'reject_only' && chosen === 'reject')
}

const hint = computed(() => {
  const data = preview.value
  if (!action.value) return t('请选择同意或驳回后再确认。', 'Choose approve or reject before confirming.')
  if (!data || !needs(data.commentRequired, action.value)) return ''
  return data.commentRequired === 'reject_only'
    ? t('驳回时意见必填。', 'A comment is required to reject.')
    : t('意见必填。', 'A comment is required.')
})

const ready = computed(() => {
  const data = preview.value
  const pick = action.value
  if (phase.value !== 'form' || !data || !pick) return false
  return !needs(data.commentRequired, pick) || comment.value.trim().length > 0
})

async function open(id: string, assertSession: () => void) {
  if (!dialog.value || phase.value !== 'idle') return
  const token = ++seq
  currentId = id
  guard = () => {
    if (token !== seq) throw new Error('TODO_ACTION_RETIRED')
    assertSession()
  }
  phase.value = 'loading'
  dialog.value.showModal()
  try {
    const data = await previewDecision(id, guard)
    if (token !== seq) return
    guard()
    if (data) {
      preview.value = data
      phase.value = 'form'
      return
    }
  } catch {
    if (token !== seq) return
    retire()
    return
  }
  phase.value = 'missing'
  detailsHref.value = detailsPath(id)
  notice.value = t('无法快捷审批，请打开详情处理。', 'Quick approval is unavailable. Open the details.')
}

function pick(next: Decision) {
  if (phase.value === 'form') action.value = next
}

async function submit() {
  const data = preview.value
  const pickAction = action.value
  if (!ready.value || !data || !pickAction) return
  const text = comment.value.trim()
  const token = seq
  phase.value = 'submitting'
  notice.value = ''
  const body: { action: Decision, comment?: string, expected: Preview['expected'] } = {
    action: pickAction,
    expected: data.expected,
  }
  if (needs(data.commentRequired, pickAction) || text) body.comment = text
  try {
    const result = await submitDecision(currentId, body, guard)
    if (token !== seq) return
    guard()
    notice.value = {
      ok: t('已提交。', 'Submitted.'),
      changed: t('申请状态或权限已变化，请打开详情核对。', 'The request or your access changed. Open the details.'),
      uncertain: t('提交结果尚未确认，请先查看详情，避免重复提交。', 'Check the details before submitting again.'),
    }[result]
    if (result !== 'ok') detailsHref.value = detailsPath(currentId)
    phase.value = 'done'
    preview.value = null
    emit('refresh')
  } catch {
    if (token === seq) retire()
  }
}

function cancel() {
  if (phase.value !== 'submitting') retire()
}
</script>

<template>
  <dialog ref="dialog" class="qa" aria-labelledby="decision-title" @cancel.prevent="cancel">
    <h2 id="decision-title">{{ t('快捷审批', 'Quick approval') }}</h2>
    <p v-if="phase === 'loading'" role="status">{{ t('正在读取审批信息…', 'Loading approval…') }}</p>
    <p v-if="notice" class="qa-note" data-testid="todo-approval-notice" role="status">{{ notice }}</p>
    <form v-if="preview && (phase === 'form' || phase === 'submitting')" class="qa-form" @submit.prevent="submit">
      <p class="qa-title">{{ preview.title }}</p>
      <div class="qa-row">
        <button type="button" data-testid="todo-approval-approve" :aria-pressed="action === 'approve'" :disabled="phase !== 'form'" @click="pick('approve')">{{ t('同意', 'Approve') }}</button>
        <button type="button" data-testid="todo-approval-reject" :aria-pressed="action === 'reject'" :disabled="phase !== 'form'" @click="pick('reject')">{{ t('驳回', 'Reject') }}</button>
      </div>
      <p v-if="action === 'reject'" class="qa-warn">{{ t('驳回将结束整张申请。', 'Rejection ends the entire request.') }}</p>
      <label class="qa-label">
        <span>{{ t('意见', 'Comment') }}</span>
        <textarea v-model="comment" data-testid="todo-approval-comment" rows="3" autocomplete="off" :disabled="phase !== 'form'" />
      </label>
      <p v-if="hint" class="qa-hint">{{ hint }}</p>
      <div class="qa-row">
        <button type="submit" :class="{ reject: action === 'reject' }" data-testid="todo-approval-submit" :disabled="!ready">{{ action === 'reject' ? t('确认驳回并结束申请', 'Confirm rejection and close the request') : action === 'approve' ? t('确认同意', 'Confirm approval') : t('确认', 'Confirm') }}</button>
        <button type="button" data-testid="todo-approval-cancel" :disabled="phase === 'submitting'" @click="cancel">{{ t('取消', 'Cancel') }}</button>
      </div>
    </form>
    <p v-else-if="phase === 'submitting'" role="status">{{ t('正在提交…', 'Submitting…') }}</p>
    <div v-else class="qa-row">
      <router-link v-if="detailsHref" class="qa-details" data-testid="todo-approval-details" :to="detailsHref">{{ t('打开详情', 'Open details') }}</router-link>
      <button type="button" data-testid="todo-approval-cancel" @click="cancel">
        {{ phase === 'loading' ? t('取消', 'Cancel') : t('关闭', 'Close') }}
      </button>
    </div>
  </dialog>
</template>

<style scoped>
.qa {
  margin: auto;
  width: min(28rem, calc(100vw - 32px));
  padding: 22px;
  border: 1px solid var(--el-border-color-lighter, #e2e8f0);
  border-radius: 12px;
  box-sizing: border-box;
  color: var(--el-text-color-primary, #202936);
  background: var(--el-bg-color, white);
  font-size: 14px;
}
.qa::backdrop { background: rgb(15 23 42 / 42%); }
h2 { margin: 0 0 8px; font-size: 18px; }
.qa-form, .qa-label { display: flex; flex-direction: column; gap: 8px; }
.qa-row { display: flex; flex-wrap: wrap; gap: 10px; }
.qa-title, .qa-warn, .qa-hint, .qa-note { margin: 6px 0; overflow-wrap: anywhere; }
.qa-warn { color: var(--el-color-danger, #b42318); font-weight: 600; }
textarea, button, .qa-details {
  font: inherit;
  border: 1px solid var(--el-border-color, #d0d5dd);
  border-radius: 6px;
  padding: 8px 12px;
  color: inherit;
  background: inherit;
}
textarea { width: 100%; box-sizing: border-box; resize: vertical; }
button:enabled { cursor: pointer; }
button:disabled { opacity: .55; }
button[aria-pressed='true'] { border-color: currentColor; color: var(--el-color-primary, #3465cd); }
.qa-details { text-decoration: none; }
button[type='submit'], .qa-details { background: var(--el-color-primary, #3465cd); color: white; }
button[type='submit'].reject { background: var(--el-color-danger, #b42318); }
</style>
