<!--
  The organization's additional display timezones (owner ruling 2026-12-22): up to three zones shown
  in one extra line beside company time. Display only, so this block has its own state and requests
  and never touches the default-rule form it sits under.
-->
<template>
  <fieldset class="attendance-display-timezones" data-attendance-display-timezones>
    <legend><h5>{{ tr('Additional display timezones', '附属显示时区') }}</h5></legend>
    <p>{{ tr(
      'Display only: one extra line, such as "Other zones: Tokyo 10:05", appears below the overview clock and below the requested times of attendance requests. Calculation, rules, punches and approvals use only the company timezone.',
      '只影响显示：总览时钟下方，以及考勤申请的申请时间下方，会多一行「其他时区：东京 10:05」。考勤计算、规则、打卡和审批都只按公司时区。',
    ) }}</p>
    <p>{{ tr(
      'Punch records, the request summary on the overview, approval lists, calendars, reports and exports do not show this line.',
      '打卡记录、总览里的申请摘要、审批列表、日历、报表和导出不显示这一行。',
    ) }}</p>
    <p data-display-timezones-company>{{ companyLine }}</p>

    <template v-if="status === 'ready'">
      <div v-for="(zone, index) in rows" :key="index" class="attendance-display-timezones__row">
        <label :for="`attendance-display-timezone-${index + 1}`">{{ rowLabel(index) }}</label>
        <AttendanceTimezoneSelect
          :id="`attendance-display-timezone-${index + 1}`"
          :name="`displayTimezone${index + 1}`"
          :model-value="zone"
          :options="options"
          :tr="tr"
          :disabled="saving"
          :aria-label="rowLabel(index)"
          :aria-invalid="rowMessages[index] ? 'true' : undefined"
          :aria-describedby="rowMessages[index] ? `attendance-display-timezone-${index + 1}-message` : undefined"
          @update:model-value="edit(index, $event)"
        />
        <p
          v-if="rowMessages[index]"
          :id="`attendance-display-timezone-${index + 1}-message`"
          class="attendance-display-timezones__problem"
          data-display-timezones-row-message
        >{{ rowMessages[index] }}</p>
      </div>
    </template>

    <!-- Always in the page, so a screen reader announces each new text. -->
    <p role="status" data-display-timezones-status>{{ statusText }}</p>
    <p v-if="refusalText" role="alert" class="attendance-display-timezones__problem" data-display-timezones-refusal>{{ refusalText }}</p>

    <div v-if="status !== 'stale'" class="attendance-display-timezones__actions">
      <!-- aria-disabled instead of disabled: a disabled button loses the focus it had when it was pressed.
           save() and load() refuse by themselves. -->
      <button
        v-if="status === 'ready'"
        type="button"
        class="attendance-display-timezones__save"
        data-display-timezones-save
        :aria-disabled="canSave ? undefined : 'true'"
        @click="save"
      >{{ saving ? tr('Saving...', '保存中...') : tr('Save display timezones', '保存附属时区') }}</button>
      <button type="button" data-display-timezones-read :aria-disabled="saving || status === 'loading' ? 'true' : undefined" @click="load">
        {{ tr('Read again', '重新读取') }}
      </button>
    </div>
  </fieldset>
</template>

<script setup lang="ts">
import { computed, onScopeDispose, ref, watch } from 'vue'
import { useAttendanceSessionGuard } from '../../composables/useAttendanceSessionGuard'
import { useLocale } from '../../composables/useLocale'
import { apiFetch } from '../../utils/api'
import AttendanceTimezoneSelect from './AttendanceTimezoneSelect.vue'
import { ATTENDANCE_DISPLAY_TIMEZONES_MAX, sameAttendanceZone } from './attendanceCompanyZoneDisplay'
import {
  buildTimezoneOptionEntries, canonicalAttendanceZoneId, formatTimezoneOptionLabel, isRecognizedAttendanceTimeZone,
} from './attendanceTimezones'

const props = defineProps<{
  tr: (en: string, zh: string) => string
  /** True while the section is on screen. The list is read the first time it is, never before. */
  active: boolean
  /** The organization's saved company timezone; null when none was read. */
  companyTimezone: string | null
}>()

const ENDPOINT = '/api/attendance/display-timezones'
interface SavedList { timezones: string[]; version: number }

const { isZh } = useLocale()
const locale = computed(() => (isZh.value ? 'zh' as const : 'en' as const))
const guard = useAttendanceSessionGuard()
const send = guard.wrapFetch(apiFetch)

type Status = 'idle' | 'loading' | 'ready' | 'failed' | 'not-enabled' | 'forbidden' | 'stale'
const status = ref<Status>('idle')
const saved = ref<SavedList>({ timezones: [], version: 0 })
/** One entry per picker, in display order; '' shows nothing. */
const rows = ref<string[]>([])
const saving = ref(false)
/** What the last confirmed save did, until the next edit, save or read. */
const confirmed = ref<'saved' | 'cleared' | null>(null)
type Refusal = 'forbidden' | 'not-enabled' | 'conflict' | 'invalid-zone' | 'company-zone' | 'refused' | 'unknown'
const refusal = ref<Refusal | null>(null)
let generation = 0

const chosen = computed(() => rows.value.filter(zone => zone !== ''))
const sameList = (a: readonly string[], b: readonly string[]) => a.length === b.length && a.every((zone, index) => zone === b[index])
const changed = computed(() => !sameList(chosen.value, saved.value.timezones))

// The server's own check of an entry (`isCityZone` in attendance-timezone-policy-routes.cjs), so that a row
// says what the server would refuse: `Japan`, `CET`, `asia/kolkata`, `+12:34`, `Etc/GMT-8`.
const CITY_ZONE = /^[A-Z][A-Za-z_-]*(?:\/[A-Z][A-Za-z0-9_+-]*)+$/
function isCityZone(zone: string): boolean {
  if (!CITY_ZONE.test(zone) || /^(?:etc|systemv)\//i.test(zone) || !isRecognizedAttendanceTimeZone(zone)) return false
  const canonical = canonicalAttendanceZoneId(zone)
  return canonical === zone || canonical.toLowerCase() !== zone.toLowerCase()
}

const rowLabel = (index: number) => props.tr(`Display timezone ${index + 1}`, `附属时区 ${index + 1}`)
const rowMessages = computed(() => rows.value.map((zone, index): string | null => {
  if (!zone) return null
  if (!isCityZone(zone)) {
    return props.tr('Choose a city timezone from the list.', '请从列表中选择城市时区。')
  }
  const earlier = rows.value.slice(0, index).findIndex(other => sameAttendanceZone(other, zone))
  if (earlier >= 0) {
    return props.tr(`Same as display timezone ${earlier + 1}. Choose another or None.`, `与附属时区 ${earlier + 1} 重复，请改选或选「不显示」。`)
  }
  return sameAttendanceZone(zone, props.companyTimezone)
    ? props.tr('This is the company timezone, already shown as the main time. Choose another or None.', '这是公司时区，已作为主要时间显示，请改选或选「不显示」。')
    : null
}))
// After an unconfirmed save only a new read tells what is stored. A second save with the old version would be
// refused as another administrator's change, also when the first one had arrived.
const canSave = computed(() => status.value === 'ready' && !saving.value && refusal.value !== 'unknown'
  && changed.value && rowMessages.value.every(message => !message))

const options = computed(() => [{ value: '', label: props.tr('None', '不显示') }, ...buildTimezoneOptionEntries(null, locale.value)])

const companyLine = computed(() => {
  const label = formatTimezoneOptionLabel(props.companyTimezone, new Date(), locale.value)
  return label
    ? props.tr(`Company timezone: ${label} (change it in Timezone above)`, `公司时区：${label}（在上方「时区」修改）`)
    : props.tr('Company timezone: no saved default rule was read for this organization', '公司时区：未读取到本组织保存的默认规则')
})

const forbiddenText = () => props.tr('Not permitted: only an attendance administrator of this organization can change these timezones.', '没有权限：只有本组织的考勤管理员可以修改附属时区。')
const notEnabledText = () => props.tr('This feature is not enabled yet. Contact your system administrator. Pages show only company time for now.', '此功能尚未启用，请联系系统管理员。目前各页面只显示公司时间。')

const statusText = computed(() => {
  switch (status.value) {
    case 'idle': return ''
    case 'loading': return props.tr('Loading display timezones...', '正在读取附属时区...')
    case 'failed': return props.tr('Could not read the display timezones, so they cannot be changed now.', '未能读取附属时区，暂时不能修改。')
    case 'not-enabled': return notEnabledText()
    case 'forbidden': return forbiddenText()
    case 'stale': return props.tr('Session changed. Reload this page.', '会话已切换，请刷新页面。')
  }
  if (changed.value) return props.tr('Unsaved changes.', '有未保存的修改。')
  if (confirmed.value === 'saved') return props.tr('Display timezones saved. Attendance calculation is not affected. The overview updates within about a minute, attendance requests when reopened.', '附属时区已保存，考勤计算不受影响。总览约一分钟内更新，考勤申请重新打开后更新。')
  if (confirmed.value === 'cleared') return props.tr('Display timezones cleared. The overview updates within about a minute, attendance requests when reopened.', '已清空附属时区。总览约一分钟内更新，考勤申请重新打开后更新。')
  return saved.value.timezones.length === 0 ? props.tr('None set. Pages show only the company timezone.', '未设置，各页面只显示公司时区。') : ''
})
const refusalText = computed(() => {
  switch (refusal.value) {
    case null: return ''
    case 'forbidden': return forbiddenText()
    case 'not-enabled': return notEnabledText()
    case 'conflict': return props.tr('Another administrator changed the list. Nothing was saved. Read it again first.', '其他管理员已修改附属时区，本次没有保存。请重新读取后再改。')
    case 'invalid-zone': return props.tr('Not saved: the server does not accept one of these timezones. Choose another.', '没有保存：服务器不接受其中一个时区，请改选。')
    case 'company-zone': return props.tr('Not saved: one of these is now the company timezone. Choose another or None.', '没有保存：其中一个时区现在是公司时区，请改选或选「不显示」。')
    case 'refused': return props.tr('Not saved. Read the list again and retry.', '没有保存，请重新读取后再试。')
    default: return props.tr('Could not confirm the save. Read the list again.', '无法确认是否已保存，请重新读取。')
  }
})

/** The list of a GET or PUT answer, or null when the body is not one this form can stand on. */
function listFrom(body: unknown): SavedList | null {
  const { ok, data } = (body ?? {}) as { ok?: unknown, data?: { timezones?: unknown, version?: unknown } | null }
  const timezones = data?.timezones
  const version = data?.version
  if (ok !== true || !Array.isArray(timezones) || timezones.length > ATTENDANCE_DISPLAY_TIMEZONES_MAX
    || !timezones.every((zone): zone is string => typeof zone === 'string')
    || typeof version !== 'number' || !Number.isSafeInteger(version) || version < 0) return null
  return { timezones: [...timezones], version }
}
const errorCode = (body: unknown) => (body as { error?: { code?: unknown } } | null)?.error?.code

function show(list: SavedList): void {
  saved.value = list
  rows.value = Array.from({ length: ATTENDANCE_DISPLAY_TIMEZONES_MAX }, (_, index) => list.timezones[index] ?? '')
}

async function load(): Promise<void> {
  if (saving.value || status.value === 'loading' || !guard.isCurrent()) return
  const current = ++generation
  status.value = 'loading'
  confirmed.value = null
  refusal.value = null
  let next: Status = 'failed'
  let list: SavedList | null = null
  try {
    const response = await send(ENDPOINT)
    const body: unknown = await response.json().catch(() => null)
    list = response.ok ? listFrom(body) : null
    if (list) next = 'ready'
    else if (response.status === 403) next = 'forbidden'
    else if (errorCode(body) === 'DB_NOT_READY') next = 'not-enabled'
  } catch { /* The read-failed state. */ }
  if (current !== generation || !guard.isCurrent()) return
  if (list) show(list)
  status.value = next
}

function refusalFrom(httpStatus: number, code: unknown): Refusal {
  if (httpStatus === 403) return 'forbidden'
  if (httpStatus === 409) return 'conflict'
  if (httpStatus === 422 && code === 'ATTENDANCE_DISPLAY_TIMEZONES_COMPANY_ZONE') return 'company-zone'
  if (httpStatus === 400) return code === 'ATTENDANCE_DISPLAY_TIMEZONES_INVALID_ZONE' ? 'invalid-zone' : 'refused'
  // Anything else may have happened after the write.
  return code === 'DB_NOT_READY' ? 'not-enabled' : 'unknown'
}

async function save(): Promise<void> {
  if (!canSave.value || !guard.isCurrent()) return
  const current = ++generation
  const timezones = [...chosen.value]
  const expectedVersion = saved.value.version
  saving.value = true
  confirmed.value = null
  refusal.value = null
  let list: SavedList | null = null
  let problem: Refusal = 'unknown'
  try {
    const response = await send(ENDPOINT, {
      method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ timezones, expectedVersion }),
    })
    const body: unknown = await response.json().catch(() => null)
    list = response.ok ? listFrom(body) : null
    if (!response.ok) problem = refusalFrom(response.status, errorCode(body))
  } catch { /* No answer: the save may or may not have happened. */ }
  if (current !== generation || !guard.isCurrent()) return
  saving.value = false
  if (list && list.version === expectedVersion + 1 && sameList(list.timezones, timezones)) {
    show(list)
    confirmed.value = timezones.length > 0 ? 'saved' : 'cleared'
  } else {
    refusal.value = problem
  }
}

function edit(index: number, zone: string): void {
  // The picker reports its value again when it loses focus. For a typed id its list does not have
  // (`Asia/Kolkata` where the browser lists `Asia/Calcutta`) it reports the label it shows. Neither is an edit.
  if (saving.value || rows.value[index] === zone || zone === formatTimezoneOptionLabel(rows.value[index], new Date(), locale.value)) return
  rows.value[index] = zone
  confirmed.value = null
  // Choosing another zone answers these two. The others ask for a new read, so they stay.
  if (refusal.value === 'invalid-zone' || refusal.value === 'company-zone') refusal.value = null
}

watch(() => props.active, active => { if (active && status.value === 'idle') void load() }, { immediate: true })
watch(guard.stale, () => {
  ++generation
  saving.value = false
  confirmed.value = null
  refusal.value = null
  show({ timezones: [], version: 0 })
  status.value = 'stale'
})
onScopeDispose(() => { ++generation })
</script>

<style scoped>
.attendance-display-timezones {
  display: grid;
  gap: 8px;
  min-width: 0;
  margin: 16px 0 0;
  padding: 12px 14px;
  border: 1px solid var(--ms-border);
  border-radius: var(--ms-radius-md);
}

.attendance-display-timezones legend {
  padding: 0 6px;
}

.attendance-display-timezones h5,
.attendance-display-timezones p {
  margin: 0;
}

.attendance-display-timezones__row {
  display: grid;
  gap: 4px;
  min-width: 0;
}

.attendance-display-timezones__problem {
  color: #c62828;
}

.attendance-display-timezones__actions {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
}

.attendance-display-timezones__actions button {
  padding: 8px 14px;
  border: 1px solid var(--ms-border);
  border-radius: var(--ms-radius-md);
  background: var(--ms-bg-card);
  color: var(--ms-text-1);
  cursor: pointer;
}

.attendance-display-timezones__actions .attendance-display-timezones__save {
  border-color: var(--ms-color-primary);
  background: var(--ms-color-primary);
  color: #fff;
}

.attendance-display-timezones__actions button[aria-disabled='true'] {
  opacity: 0.6;
  cursor: not-allowed;
}
</style>
