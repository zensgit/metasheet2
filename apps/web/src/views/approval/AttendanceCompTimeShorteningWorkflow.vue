<template>
  <section data-comp-time-shortening-workflow :aria-busy="loading || writing">
    <p v-if="loading" role="status">{{ tr('Loading comp-time changes…', '正在读取调休时长变更…') }}</p>
    <p v-if="error" role="alert">{{ error }} <button v-if="!state" type="button" @click="emit('reload')">{{ tr('Reload', '重新加载') }}</button></p>
    <template v-if="round">
      <h3>{{ tr('Comp-time change request', '调休时长变更') }}</h3>
      <p>{{ statusLabel }}</p>
      <dl>
        <dt>{{ tr('Original duration', '原时长') }}</dt>
        <dd>{{ round.originalMinutes }} {{ tr('minutes', '分钟') }}</dd>
        <dt>{{ tr('Requested duration', '申请时长') }}</dt>
        <dd>{{ round.proposedMinutes }} {{ tr('minutes', '分钟') }}</dd>
        <dt>{{ tr('Reduction', '缩短时长') }}</dt>
        <dd>{{ round.originalMinutes - round.proposedMinutes }} {{ tr('minutes', '分钟') }}</dd>
        <template v-if="times">
          <dt>{{ tr('Start time', '开始时间') }}</dt><dd>{{ instant(times.start) }}</dd>
          <dt>{{ tr('Original end', '原结束时间') }}</dt><dd>{{ instant(times.end) }}</dd>
          <dt>{{ tr('Requested end', '申请结束时间') }}</dt><dd>{{ instant(times.proposedEnd) }}</dd>
        </template>
        <template v-if="balanceAdjustment">
          <dt>{{ tr('Returned to balance', '已返还额度') }}</dt><dd>{{ balanceAdjustment.returnedMinutes }} {{ tr('minutes', '分钟') }}</dd>
          <dt>{{ tr('Expired and unavailable for return', '已到期无法返还') }}</dt><dd>{{ balanceAdjustment.expiredMinutes }} {{ tr('minutes', '分钟') }}</dd>
        </template>
        <template v-if="round.comment">
          <dt>{{ tr('Decision comment', '办理意见') }}</dt><dd>{{ round.comment }}</dd>
        </template>
      </dl>
      <form v-if="canDecide" @submit.prevent>
        <label>{{ tr('Comment (required for rejection)', '办理意见（驳回必填）') }}
          <textarea v-model="comment" maxlength="500" rows="2" :disabled="writing" />
        </label>
        <button type="button" data-shortening-approve :disabled="writing" @click="decide('approve')">{{ tr('Approve change', '批准变更') }}</button>
        <button type="button" data-shortening-reject :disabled="writing || !comment.trim()" @click="decide('reject')">{{ tr('Reject change', '驳回变更') }}</button>
      </form>
    </template>
    <AttendanceCompTimeShorteningPreview v-if="canSubmit || previewEnabled" :request-id="requestId" :work-date="workDate"
      :preview-enabled="previewEnabled" :submit-enabled="canSubmit" :approved-minutes="approvedMinutes" :writing="writing"
      @request-change="launch" />
  </section>
</template>

<script setup lang="ts">
import { computed, onMounted, onScopeDispose, ref } from 'vue'
import { formatApprovalInstant } from '../../approvals/instantDisplay'
import { useAttendanceSessionGuard } from '../../composables/useAttendanceSessionGuard'
import { useLocale } from '../../composables/useLocale'
import { apiFetch } from '../../utils/api'
import { randomUuid } from '../../utils/uuid'
import AttendanceCompTimeShorteningPreview from './AttendanceCompTimeShorteningPreview.vue'

type Decision = 'approve' | 'reject'
type Command = { minutes: number, expectedMinutes: number } | { decision: Decision, fingerprint: string, comment?: string }
interface Round {
  id: string
  fingerprint: string
  status: 'pending' | 'applied' | 'rejected'
  originalMinutes: number
  proposedMinutes: number
  comment: string | null
  canDecide: boolean
  balanceAdjustment?: { returnedMinutes: number, expiredMinutes: number }
}
interface Summary { round: Round | null, canSubmit: boolean }
const props = defineProps<{
  requestId: string, workDate: string, isOwner: boolean, previewEnabled: boolean, approvedMinutes?: number,
  requestedInAt?: string, requestedOutAt?: string,
}>()
const emit = defineEmits<{ updated: [action: 'launch' | Decision], reload: [] }>()
const { isZh } = useLocale()
const tr = (en: string, zh: string) => isZh.value ? zh : en
const instant = (date: number) => formatApprovalInstant(new Date(date), isZh.value ? 'zh-CN' : 'en-US')
const session = useAttendanceSessionGuard()
const send = session.wrapFetch(apiFetch)
const base = computed(() => '/api/attendance/requests/' + encodeURIComponent(props.requestId) + '/comp-time-shortening')
const state = ref<Summary | null>(null)
const round = computed(() => state.value?.round)
const canSubmit = computed(() => props.isOwner && state.value?.canSubmit === true && round.value?.status !== 'pending'
  && validMinutes(props.approvedMinutes))
const canDecide = computed(() => round.value?.status === 'pending' && round.value.canDecide)
const statusLabel = computed(() => round.value?.status === 'pending' ? tr('Pending approval', '待审批')
  : round.value?.status === 'applied' ? tr('Applied', '已生效') : tr('Rejected', '已驳回'))
const balanceAdjustment = computed(() => {
  const r = round.value
  const adjustment = r?.balanceAdjustment
  if (r?.status !== 'applied' || !adjustment) return null
  return [adjustment.returnedMinutes, adjustment.expiredMinutes].every(value => Number.isSafeInteger(value) && value >= 0) ? adjustment : null
})
const times = computed(() => {
  const r = round.value
  if (!r || !props.requestedInAt || !props.requestedOutAt) return null
  const start = Date.parse(props.requestedInAt)
  const end = Date.parse(props.requestedOutAt)
  const effectiveMinutes = r.status === 'applied' ? r.proposedMinutes : r.originalMinutes
  if (!Number.isFinite(start) || (end - start) / 60000 !== effectiveMinutes) return null
  return { start, end: start + r.originalMinutes * 60000, proposedEnd: start + r.proposedMinutes * 60000 }
})
const comment = ref('')
const error = ref('')
const loading = ref(true)
const writing = ref(false)
const operations = new Map<string, string>()
let generation = 0
const current = (seq: number) => seq === generation && session.isCurrent()
function validMinutes(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0
}
function readSummary(body: { ok?: boolean, data?: Summary } | null): Summary {
  const data = body?.data
  if (body?.ok !== true || !data || typeof data.canSubmit !== 'boolean') throw new Error()
  const r = data.round
  if (r === null) return data
  if (!r || typeof r.id !== 'string' || !r.id.length || typeof r.fingerprint !== 'string' || !r.fingerprint.length
    || !['pending', 'applied', 'rejected'].includes(r.status) || typeof r.canDecide !== 'boolean'
    || (r.comment !== null && typeof r.comment !== 'string') || !validMinutes(r.originalMinutes)
    || !validMinutes(r.proposedMinutes) || r.proposedMinutes >= r.originalMinutes) throw new Error()
  return data
}
async function load() {
  const seq = ++generation
  loading.value = true
  state.value = null
  error.value = ''
  comment.value = ''
  try {
    const res = await send(base.value)
    if (!res.ok) throw new Error()
    const data = readSummary(await res.json())
    if (current(seq)) state.value = data
  } catch {
    if (current(seq)) error.value = tr('Could not load comp-time changes.', '无法读取调休时长变更。')
  } finally {
    if (seq === generation) loading.value = false
  }
}
async function write(path: string, payload: Command) {
  if (writing.value || !session.isCurrent()) return
  const seq = generation
  const key = JSON.stringify([path, payload])
  writing.value = true
  error.value = ''
  try {
    const operationId = operations.get(key) ?? randomUuid()
    operations.set(key, operationId)
    const res = await send(path, { method: 'POST', body: JSON.stringify({ ...payload, operationId }) })
    if (!current(seq)) return
    if (!res.ok) {
      if (res.status === 403 || res.status === 404 || res.status === 409) {
        state.value = null
        error.value = res.status === 409 ? tr('The request has changed. Reload its details.', '单据状态已变更，请重新加载原单。')
          : tr('Access to this change is unavailable.', '当前没有办理此变更的权限。')
      } else if (res.status === 400 || res.status === 422) {
        error.value = tr('The change was declined. Check the duration and comment.', '变更被拒绝，请核对时长和办理意见。')
      } else throw new Error()
      return
    }
    const data = readSummary(await res.json())
    if (!current(seq)) return
    if (!data.round) throw new Error()
    if ('minutes' in payload) {
      if (data.round.originalMinutes !== payload.expectedMinutes || data.round.proposedMinutes !== payload.minutes) throw new Error()
    } else if (data.round.id !== round.value?.id || data.round.fingerprint !== payload.fingerprint) throw new Error()
    operations.delete(key)
    state.value = data
    comment.value = ''
    emit('updated', 'minutes' in payload ? 'launch' : payload.decision)
  } catch {
    if (current(seq)) error.value = tr('Could not confirm the result. You can retry the same action.', '未能确认办理结果，可以重试同一操作。')
  } finally {
    if (seq === generation) writing.value = false
  }
}
function launch(minutes: number) {
  if (!canSubmit.value || !validMinutes(minutes) || !validMinutes(props.approvedMinutes) || minutes >= props.approvedMinutes) return
  void write(base.value, { minutes, expectedMinutes: props.approvedMinutes })
}
function decide(decision: Decision) {
  const r = round.value
  const note = comment.value.trim()
  if (!r || !canDecide.value || (decision === 'reject' && !note) || note.length > 500) return
  void write(base.value + '/' + encodeURIComponent(r.id) + '/decision', {
    decision, fingerprint: r.fingerprint, ...(note ? { comment: note } : {}),
  })
}
onMounted(load)
onScopeDispose(() => { generation++ })
</script>

<style scoped>
section { margin-block: 1rem; }
dl { display: grid; grid-template-columns: auto minmax(0, 1fr); gap: .35rem .8rem; }
dd { margin: 0; overflow-wrap: anywhere; }
form { display: flex; gap: .5rem; flex-wrap: wrap; }
label { flex-basis: 100%; }
textarea { display: block; width: min(100%, 32rem); }
button, textarea { padding: .4rem .6rem; font: inherit; }
</style>
