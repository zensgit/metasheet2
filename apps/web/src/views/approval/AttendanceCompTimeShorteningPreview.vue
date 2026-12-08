<template>
  <section :data-comp-time-shortening-preview="previewEnabled ? '' : undefined" :data-comp-time-shortening-form="submitEnabled ? '' : undefined">
    <h3>{{ submitEnabled ? tr('Request shorter comp time', '申请缩短调休') : tr('Preview shorter comp time', '预览缩短时长') }}</h3>
    <p>{{ submitEnabled ? tr('The approved duration stays in effect until the change is approved.', '变更获批前，原时长继续生效。')
      : tr('This preview does not submit a change or calculate a balance adjustment.', '仅供预览，不提交变更，也不计算额度返还。') }}</p>
    <form @submit.prevent="previewEnabled ? loadPreview() : requestChange()">
      <label>{{ tr('New duration (minutes)', '缩短后的时长（分钟）') }}
        <input v-model="minutes" type="number" min="1" step="1" required :disabled="writing" />
      </label>
      <button v-if="previewEnabled" type="submit" :disabled="writing || pending || !validMinutes">
        {{ pending ? tr('Loading…', '加载中…') : tr('Preview', '预览') }}
      </button>
      <button v-if="submitEnabled" type="button" data-shortening-submit :disabled="writing || !canRequest" @click="requestChange">
        {{ tr('Submit change request', '提交变更申请') }}
      </button>
    </form>
    <p v-if="error" role="alert">{{ error }}</p>
    <div v-if="preview" role="status">
      <dl>
        <dt>{{ tr('Approved duration', '已批准时长') }}</dt>
        <dd>{{ preview.original.minutes }} {{ tr('minutes', '分钟') }}</dd>
        <dt>{{ tr('Proposed duration', '预览时长') }}</dt>
        <dd>{{ preview.proposed.minutes }} {{ tr('minutes', '分钟') }}</dd>
        <dt>{{ tr('Reduction', '缩短时长') }}</dt>
        <dd>{{ preview.reductionMinutes }} {{ tr('minutes', '分钟') }}</dd>
        <template v-if="preview.mode === 'time_range'">
          <dt>{{ tr('Approved time range', '已批准时段') }}</dt>
          <dd>{{ instant(preview.original.requestedInAt) }} – {{ instant(preview.original.requestedOutAt) }}</dd>
          <dt>{{ tr('Proposed time range', '预览时段') }}</dt>
          <dd>{{ instant(preview.proposed.requestedInAt) }} – {{ instant(preview.proposed.requestedOutAt) }}</dd>
        </template>
      </dl>
      <p v-if="submitEnabled">{{ tr('The preview does not calculate a balance adjustment.', '此预览不计算额度返还。') }}</p>
    </div>
  </section>
</template>

<script setup lang="ts">
import { computed, onScopeDispose, ref, watch } from 'vue'
import { formatApprovalInstant } from '../../approvals/instantDisplay'
import { useAttendanceSessionGuard } from '../../composables/useAttendanceSessionGuard'
import { useLocale } from '../../composables/useLocale'
import { apiFetch } from '../../utils/api'

interface Interval {
  minutes: number
  requestedInAt: string | null
  requestedOutAt: string | null
}
interface Preview {
  requestId: string
  workDate: string
  mode: 'minutes_only' | 'time_range'
  original: Interval
  proposed: Interval
  reductionMinutes: number
  readOnly: boolean
  submittable: boolean
  balanceEffect: string
}
const props = withDefaults(defineProps<{ requestId: string, workDate: string, previewEnabled?: boolean, submitEnabled?: boolean, approvedMinutes?: number, writing?: boolean }>(), {
  previewEnabled: true,
})
const emit = defineEmits<{ requestChange: [minutes: number] }>()
const { isZh } = useLocale()
const tr = (en: string, zh: string) => isZh.value ? zh : en
const instant = (value: string | null) => formatApprovalInstant(value, isZh.value ? 'zh-CN' : 'en-US')
const session = useAttendanceSessionGuard()
const send = session.wrapFetch(apiFetch)
const minutes = ref<number | ''>('')
const validMinutes = computed(() => typeof minutes.value === 'number' && Number.isSafeInteger(minutes.value) && minutes.value > 0)
const canRequest = computed(() => validMinutes.value && typeof minutes.value === 'number'
  && props.approvedMinutes !== undefined && minutes.value < props.approvedMinutes)
function requestChange() {
  if (props.submitEnabled && !props.writing && canRequest.value && typeof minutes.value === 'number' && session.isCurrent()) {
    emit('requestChange', minutes.value)
  }
}
const pending = ref(false)
const error = ref('')
const preview = ref<Preview | null>(null)
let generation = 0

function validInterval(interval: Interval | undefined, mode: Preview['mode']) {
  if (!interval || !Number.isSafeInteger(interval.minutes) || interval.minutes < 1) return false
  if (mode === 'minutes_only') return interval.requestedInAt === null && interval.requestedOutAt === null
  return [interval.requestedInAt, interval.requestedOutAt].every(value =>
    typeof value === 'string' && Number.isFinite(Date.parse(value)))
}

async function loadPreview() {
  if (!props.previewEnabled || props.writing || !validMinutes.value || pending.value || !session.isCurrent()) return
  const seq = ++generation
  const current = () => seq === generation && session.isCurrent()
  const target = minutes.value
  pending.value = true
  error.value = ''
  preview.value = null
  try {
    const response = await send('/api/attendance/requests/' + encodeURIComponent(props.requestId) + '/comp-time-shortening-preview', {
      method: 'POST', body: JSON.stringify({ minutes: target }),
    })
    if (!current()) return
    if (!response.ok) {
      if (response.status === 403 || response.status === 404) error.value = tr('This preview is unavailable for this request.', '当前无法预览此申请。')
      else if (response.status === 409) error.value = tr('The request has changed. Reload its details.', '单据状态已变更，请重新加载原单。')
      else if (response.status === 400 || response.status === 422) error.value = tr('Check that the new duration is shorter and the approved time range is eligible.', '请核对新时长是否较短，以及原时段能否缩短。')
      else throw new Error()
      return
    }
    const body = await response.json() as { ok?: boolean, data?: Preview }
    if (!current()) return
    const data = body?.data
    if (body?.ok !== true || !data || data.requestId !== props.requestId || data.workDate !== props.workDate
      || data.readOnly !== true || data.submittable !== false || data.balanceEffect !== 'not_calculated'
      || (data.mode !== 'minutes_only' && data.mode !== 'time_range')
      || !validInterval(data.original, data.mode) || !validInterval(data.proposed, data.mode)
      || data.proposed.minutes !== target || data.reductionMinutes <= 0
      || data.original.minutes - data.proposed.minutes !== data.reductionMinutes) throw new Error()
    preview.value = data
  } catch {
    if (current()) error.value = tr('Could not load the preview. Try again.', '无法加载预览，请重试。')
  } finally {
    if (seq === generation) pending.value = false
  }
}

watch(minutes, () => {
  generation++
  pending.value = false
  error.value = ''
  preview.value = null
}, { flush: 'sync' })
onScopeDispose(() => { generation++ })
</script>

<style scoped>
section { margin-block: 1rem; }
h3, p { margin-block: .5rem; }
form { display: flex; align-items: end; gap: .75rem; flex-wrap: wrap; }
input { display: block; width: 8rem; }
input, button { padding: .4rem .6rem; font: inherit; }
dl { display: grid; grid-template-columns: auto 1fr; gap: .35rem .8rem; }
dd { margin: 0; overflow-wrap: anywhere; }
</style>
