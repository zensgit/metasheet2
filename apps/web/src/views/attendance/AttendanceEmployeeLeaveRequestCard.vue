<!--
  Dedicated employee 请假申请 card (owner lock 2026-08-28).

  Display / form-UX only. Writes the same `requestForm` object AttendanceView
  already submits through POST /api/attendance/requests. Sister dedicated
  cards (leave / makeup / overtime / shift-swap) are mutually exclusive.
  First viewport is untouched.

  Duration follows start/end after a manual edit (0.5-hour steps). A preset
  click is a one-time seed from halfDayLeaveHelper (shift window + leave type
  defaultMinutesPerDay) — not a second day-length.
-->
<template>
  <section
    class="leave-card"
    data-attendance-leave-request-card
    aria-labelledby="attendance-leave-card-title"
  >
    <header class="leave-card__header">
      <h3 id="attendance-leave-card-title">{{ tr('Leave request', '请假申请') }}</h3>
      <button
        class="leave-card__text-btn"
        type="button"
        data-leave-card-cancel="header"
        @click="emit('cancel')"
      >
        {{ tr('Cancel', '取消') }}
      </button>
    </header>
    <slot name="timezone" />

    <label class="leave-card__field" for="attendance-leave-card-type">
      <span>{{ tr('Leave type', '假期类型') }}</span>
      <select
        id="attendance-leave-card-type"
        name="leaveCardType"
        :value="requestForm.leaveTypeId"
        :disabled="leaveTypes.length === 0"
        data-leave-card-type
        @change="onLeaveTypeChange"
      >
        <option value="" disabled>{{ tr('Select leave type', '选择假期类型') }}</option>
        <option v-for="item in leaveTypes" :key="item.id" :value="item.id">
          {{ item.name }}
        </option>
      </select>
      <small v-if="leaveTypes.length === 0" class="leave-card__hint" data-leave-card-empty-types>
        {{
          tr(
            'Ask an attendance admin to enable an active leave type before submitting leave requests.',
            '请联系考勤管理员启用可用请假类型后再提交请假申请。',
          )
        }}
      </small>
    </label>

    <div class="leave-card__presets" data-leave-card-presets role="group" :aria-label="tr('Time preset', '时段')">
      <button
        v-for="preset in presets"
        :key="preset.kind"
        class="leave-card__preset"
        :class="{ 'leave-card__preset--active': activePreset === preset.kind }"
        type="button"
        :disabled="!canQuickFill"
        :data-leave-card-preset="preset.kind"
        :aria-pressed="activePreset === preset.kind"
        @click="onPreset(preset.kind)"
      >
        {{ preset.label }}
      </button>
    </div>

    <div class="leave-card__range">
      <div class="leave-card__field">
        <label for="attendance-leave-card-start">{{ tr('Start', '开始') }}</label>
        <MsDateTimePicker
          :key="presetEpoch"
          :today="todayWorkDate"
          :date="startDate"
          :time="startTime"
          require-time
          :quick="Boolean(todayWorkDate)"
          :date-attrs="{
            id: 'attendance-leave-card-start',
            name: 'leaveCardStart',
            'data-leave-card-start': '',
          }"
          :time-attrs="{
            id: 'attendance-leave-card-start-time',
            name: 'leaveCardStartTime',
            'data-leave-card-start-time': '',
          }"
          @update:date="onStartEdit($event, startTime)"
          @update:time="onStartEdit(startDate, $event)"
          @invalid="startInvalid = $event"
        />
      </div>
      <div class="leave-card__field">
        <label for="attendance-leave-card-end">{{ tr('End', '结束') }}</label>
        <MsDateTimePicker
          :key="presetEpoch"
          :today="todayWorkDate"
          :date="endDate"
          :time="endTime"
          require-time
          :quick="Boolean(todayWorkDate)"
          :date-attrs="{
            id: 'attendance-leave-card-end',
            name: 'leaveCardEnd',
            'data-leave-card-end': '',
          }"
          :time-attrs="{
            id: 'attendance-leave-card-end-time',
            name: 'leaveCardEndTime',
            'data-leave-card-end-time': '',
          }"
          @update:date="onEndEdit($event, endTime)"
          @update:time="onEndEdit(endDate, $event)"
          @invalid="endInvalid = $event"
        />
      </div>
    </div>

    <small v-if="singleDateMissing" class="leave-card__hint" role="alert" data-leave-range-error>
      {{ tr('Set both leave dates or clear both.', '请同时填写或清空请假起止日期。') }}
    </small>

    <div class="leave-card__duration" data-leave-card-duration>
      <span class="leave-card__label">{{ tr('Duration', '时长') }}</span>
      <div class="leave-card__duration-row">
        <p class="leave-card__duration-value" data-leave-card-duration-value>
          <strong>{{ durationDisplayValue }}</strong>
          <span v-if="hasDuration" class="leave-card__duration-unit">{{ durationUnitLabel }}</span>
        </p>
        <button
          v-if="hasDuration"
          class="leave-card__switch"
          type="button"
          data-leave-card-unit-switch
          @click="toggleDurationUnit"
        >
          {{
            durationUnit === 'hours'
              ? tr('Switch to minutes', '改用分钟')
              : tr('Switch to hours', '改用小时')
          }}
        </button>
      </div>
    </div>

    <label
      v-if="selectedLeaveType?.requiresAttachment"
      class="leave-card__field"
      for="attendance-leave-card-attachment"
    >
      <span>{{ tr('Attachment URL', '附件链接') }}</span>
      <input
        id="attendance-leave-card-attachment"
        name="leaveCardAttachment"
        v-model="requestForm.attachmentUrl"
        type="text"
        data-leave-card-attachment
        :placeholder="tr('Required for this leave type', '该假种需要附件')"
      />
    </label>

    <label class="leave-card__field" for="attendance-leave-card-reason">
      <span>{{ tr('Reason', '原因') }}</span>
      <textarea
        id="attendance-leave-card-reason"
        name="leaveCardReason"
        v-model="requestForm.reason"
        rows="3"
        data-leave-card-reason
        :placeholder="tr('Optional', '可选')"
      />
    </label>

    <footer class="leave-card__footer">
      <button
        class="leave-card__btn"
        type="button"
        data-leave-card-cancel="footer"
        @click="emit('cancel')"
      >
        {{ tr('Cancel', '取消') }}
      </button>
      <button
        class="leave-card__btn leave-card__btn--primary"
        type="button"
        data-leave-card-submit
        :disabled="submitting || canSubmit === false || leaveTypes.length === 0 || rangeInvalid"
        @click="onSubmit"
      >
        {{ submitting ? tr('Submitting...', '提交中...') : tr('Submit request', '提交申请') }}
      </button>
    </footer>
  </section>
</template>

<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import MsDateTimePicker from '../../shared/date/MsDateTimePicker.vue'
import type { AttendanceLeaveQuickFillKind } from './halfDayLeaveHelper'
import {
  formatLeaveDurationHours,
  minutesFromDateTimeRange,
  snapMinutesToHalfHour,
  workDateFromDateTimeLocal,
  type LeaveDurationDisplayUnit,
} from './leaveRequestDurationDisplay'

type TranslateFn = (en: string, zh: string) => string

interface LeaveTypeOption {
  id: string
  name: string
  requiresAttachment?: boolean
}

interface LeaveRequestFormFields {
  leaveTypeId: string
  requestedInAt: string
  requestedOutAt: string
  reason: string
  attachmentUrl: string
  workDate: string
  minutes: string
}

const props = defineProps<{
  tr: TranslateFn
  requestForm: LeaveRequestFormFields
  leaveTypes: LeaveTypeOption[]
  canQuickFill: boolean
  submitting: boolean
  todayWorkDate?: string
  canSubmit?: boolean
  resolveTimes?: () => { requestedInAt: string; requestedOutAt: string } | null
}>()

const emit = defineEmits<{
  cancel: []
  submit: []
  quickFill: [kind: AttendanceLeaveQuickFillKind]
  invalid: [value: boolean]
}>()

const durationUnit = ref<LeaveDurationDisplayUnit>('hours')
const activePreset = ref<AttendanceLeaveQuickFillKind | null>(null)
const manualRange = ref(false)
const startInvalid = ref(false)
const endInvalid = ref(false)
const presetEpoch = ref(0)

function dateTimeParts(value: string): { date: string; time: string } {
  const [date = '', time = ''] = value.split('T', 2)
  return { date, time }
}

const startDate = computed(() => dateTimeParts(props.requestForm.requestedInAt).date)
const startTime = computed(() => dateTimeParts(props.requestForm.requestedInAt).time)
const endDate = computed(() => dateTimeParts(props.requestForm.requestedOutAt).date)
const endTime = computed(() => dateTimeParts(props.requestForm.requestedOutAt).time)
const singleDateMissing = computed(() => (startDate.value === '') !== (endDate.value === ''))
const rangeInvalid = computed(() => startInvalid.value || endInvalid.value || singleDateMissing.value)
watch(rangeInvalid, value => emit('invalid', value), { immediate: true })

const presets = computed(() => [
  { kind: 'full_day' as const, label: props.tr('Full day', '全天') },
  { kind: 'morning_half' as const, label: props.tr('Morning', '上午') },
  { kind: 'afternoon_half' as const, label: props.tr('Afternoon', '下午') },
])

const selectedLeaveType = computed(
  () => props.leaveTypes.find(item => item.id === props.requestForm.leaveTypeId) ?? null,
)

const parsedMinutes = computed(() => {
  const text = String(props.requestForm.minutes ?? '').trim()
  if (text.length === 0) return null
  const value = Number(text)
  return Number.isFinite(value) && value >= 0 ? value : null
})

const hasDuration = computed(() => !rangeInvalid.value && parsedMinutes.value !== null)

const durationDisplayValue = computed(() => {
  if (rangeInvalid.value || parsedMinutes.value === null) return '—'
  if (durationUnit.value === 'minutes') return String(Math.round(parsedMinutes.value))
  return formatLeaveDurationHours(parsedMinutes.value) || '—'
})

const durationUnitLabel = computed(() => (
  durationUnit.value === 'minutes'
    ? props.tr('min', '分钟')
    : props.tr('hours', '小时')
))

const rangeMinutes = computed(() => {
  // Unaccepted text only hides the duration. The shared form retains the last accepted range.
  if (singleDateMissing.value) return null
  if (!props.resolveTimes) return minutesFromDateTimeRange(
    props.requestForm.requestedInAt, props.requestForm.requestedOutAt,
  )
  const times = props.resolveTimes()
  const absolute = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/
  if (!times || !absolute.test(times.requestedInAt) || !absolute.test(times.requestedOutAt)) return null
  const start = Date.parse(times.requestedInAt)
  const end = Date.parse(times.requestedOutAt)
  if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) return null
  return snapMinutesToHalfHour((end - start) / 60_000)
})

function syncMinutesFromRange(): void {
  props.requestForm.minutes = rangeMinutes.value === null ? '' : String(rangeMinutes.value)
}
watch(rangeMinutes, () => { if (manualRange.value) syncMinutesFromRange() }, { flush: 'sync' })

function onLeaveTypeChange(event: Event): void {
  props.requestForm.leaveTypeId = (event.target as HTMLSelectElement).value
}

function joinDateTime(date: string, time: string): string {
  return date ? `${date}T${time}` : ''
}

function onRangeEdit(): void {
  activePreset.value = null
  manualRange.value = true
  syncMinutesFromRange()
}

function onStartEdit(date: string, time: string): void {
  props.requestForm.requestedInAt = joinDateTime(date, time)
  const workDate = workDateFromDateTimeLocal(props.requestForm.requestedInAt)
  if (workDate) props.requestForm.workDate = workDate
  onRangeEdit()
}

function onEndEdit(date: string, time: string): void {
  props.requestForm.requestedOutAt = joinDateTime(date, time)
  onRangeEdit()
}

function onSubmit(): void {
  if (!rangeInvalid.value) emit('submit')
}

function onPreset(kind: AttendanceLeaveQuickFillKind): void {
  activePreset.value = kind
  manualRange.value = false
  startInvalid.value = false
  endInvalid.value = false
  presetEpoch.value += 1
  emit('quickFill', kind)
}

function toggleDurationUnit(): void {
  durationUnit.value = durationUnit.value === 'hours' ? 'minutes' : 'hours'
}
</script>

<style scoped>
.leave-card {
  display: flex;
  flex-direction: column;
  gap: 14px;
  min-width: 0;
  padding: 16px 18px;
  border: 1px solid var(--ms-border-light);
  border-radius: var(--ms-radius-lg);
  background: var(--ms-bg-card);
  box-shadow: var(--ms-shadow-card);
}

.leave-card__header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
}

.leave-card__header h3 {
  margin: 0;
  font-size: 16px;
  font-weight: var(--ms-font-weight-title);
  color: var(--ms-text-1);
}

.leave-card__text-btn {
  padding: 0;
  border: none;
  background: none;
  color: var(--ms-text-3);
  font-size: 13px;
  cursor: pointer;
}

.leave-card__field {
  display: flex;
  flex-direction: column;
  gap: 6px;
  min-width: 0;
  font-size: 12px;
  color: var(--ms-text-2);
}

.leave-card__field select,
.leave-card__field input,
.leave-card__field textarea {
  box-sizing: border-box;
  width: 100%;
  min-width: 0;
  padding: 8px 10px;
  border: 1px solid var(--ms-border);
  border-radius: var(--ms-radius-md);
  background: var(--ms-bg-card);
  color: var(--ms-text-1);
  font-size: 14px;
}

.leave-card__field textarea {
  resize: vertical;
  min-height: 72px;
}

.leave-card__hint {
  color: var(--ms-text-3);
  font-size: 12px;
  line-height: 1.4;
}

.leave-card__presets {
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  gap: 8px;
}

.leave-card__preset {
  padding: 8px 10px;
  border: none;
  border-radius: var(--ms-radius-md);
  background: var(--ms-bg-page);
  color: var(--ms-text-1);
  font-size: 13px;
  cursor: pointer;
}

.leave-card__preset:disabled {
  opacity: 0.5;
  cursor: not-allowed;
}

.leave-card__preset--active {
  background: var(--el-color-primary-light-9);
  color: var(--ms-color-primary);
  font-weight: 600;
}

.leave-card__range {
  display: grid;
  grid-template-columns: minmax(0, 1fr) minmax(0, 1fr);
  gap: 12px;
}

.leave-card__label,
.leave-card__duration .leave-card__label {
  display: block;
  font-size: 12px;
  color: var(--ms-text-2);
}

.leave-card__duration-row {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: 12px;
  min-width: 0;
}

.leave-card__duration-value {
  margin: 4px 0 0;
  color: var(--ms-text-1);
  font-size: 28px;
  font-weight: var(--ms-font-weight-title);
  line-height: 1.2;
  font-variant-numeric: tabular-nums;
}

.leave-card__duration-value strong {
  font-weight: var(--ms-font-weight-title);
}

.leave-card__duration-unit {
  margin-left: 6px;
  font-size: 14px;
  font-weight: 400;
  color: var(--ms-text-1);
}

.leave-card__switch {
  padding: 0;
  border: none;
  background: none;
  color: var(--ms-color-primary);
  font-size: 13px;
  cursor: pointer;
}

.leave-card__footer {
  display: flex;
  justify-content: flex-end;
  gap: 8px;
}

.leave-card__btn {
  padding: 8px 14px;
  border: none;
  border-radius: var(--ms-radius-md);
  background: var(--ms-bg-page);
  color: var(--ms-text-1);
  font-size: 13px;
  cursor: pointer;
}

.leave-card__btn--primary {
  background: var(--ms-color-primary);
  color: #fff;
}

.leave-card__btn:disabled {
  opacity: 0.55;
  cursor: not-allowed;
}

@media (max-width: 640px) {
  .leave-card__range {
    grid-template-columns: minmax(0, 1fr);
  }
}
</style>
