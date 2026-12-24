<template>
  <section v-if="supported" class="request-details" data-attendance-business-details>
    <h3>{{ tr('Request details', '申请详情') }}</h3>
    <p v-if="loading" role="status">{{ tr('Loading latest details…', '正在读取最新详情…') }}</p>
    <p v-if="failed" role="alert">{{ tr('Latest details are unavailable. Reload before deciding.', '最新详情不可用，请重新加载后再办理。') }}</p>
    <dl>
      <template v-for="field in fields" :key="field.label">
        <dt>{{ field.label }}</dt>
        <dd v-if="field.secondary !== undefined"><span data-attendance-zone-primary>{{ field.value }}</span><div v-if="field.secondary" class="request-details__secondary" data-attendance-zone-secondary>{{ field.secondary }}</div></dd>
        <dd v-else>{{ field.value }}</dd>
      </template>
    </dl>
    <template v-if="request.request_type === 'outdoor_punch' && photoId">
      <button type="button" :disabled="photoLoading" @click="loadPhoto">{{ tr('View photo evidence', '查看照片证据') }}</button>
      <p v-if="photoFailed" role="alert">{{ tr('Photo evidence is unavailable or access is denied.', '照片证据不可用或没有查看权限。') }}</p>
      <img v-if="photoUrl" :src="photoUrl" :alt="tr('Outdoor punch photo evidence', '外勤打卡照片证据')" />
    </template>
  </section>
</template>

<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from 'vue'
import { useAttendanceSessionGuard } from '../../composables/useAttendanceSessionGuard'
import { useLocale } from '../../composables/useLocale'
import { apiFetch } from '../../utils/api'
import {
  COMPANY_ZONE_LOADING_PLACEHOLDER, formatCompanyInstant, formatDeviceInstant, readDeviceTimezone, zoneSecondaryLine,
  type AttendanceCompanyTimezoneState,
} from '../attendance/attendanceCompanyZoneDisplay'
import { normalizeAttendanceTimeZone } from '../attendance/attendanceDateTimePresentation'
import { formatTimezoneOptionLabel } from '../attendance/attendanceTimezones'

const emit = defineEmits<{ ready: [value: boolean] }>()
// `companyZone`: the org's default-rule zone (owner ruling 2026-12-17). With it, instants are shown
// in that zone first and a differing punch or destination zone is a labeled secondary value.
// `companyZoneState`: while it loads, instants are placeholders; when it is not set, the punch zone
// only repeats the unset rule, so this device's zone is used.
const props = defineProps<{
  request: { id: string, request_type: string, metadata?: unknown }
  companyZone?: string | null
  companyZoneState?: AttendanceCompanyTimezoneState
}>()
const zoneLoading = computed(() => props.companyZoneState === 'loading')
const guard = useAttendanceSessionGuard()
const send = guard.wrapFetch(apiFetch)
const { isZh } = useLocale()
const tr = (en: string, zh: string) => isZh.value ? zh : en
const missing = () => tr('Unavailable', '不可用')
function record(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {}
}
function text(value: unknown): string {
  return typeof value === 'string' && value.trim() ? value.trim() : missing()
}
function slot(value: unknown): string {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= 2 ? String(value + 1) : missing()
}
function tripInstant(value: unknown, timezone: unknown): string {
  if (typeof value !== 'string' || typeof timezone !== 'string' || !Number.isFinite(Date.parse(value))) return missing()
  try {
    return new Intl.DateTimeFormat('sv-SE', { timeZone: timezone, year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' }).format(new Date(value))
  } catch { return missing() }
}
const displayLocale = computed(() => isZh.value ? 'zh-CN' : 'en-US')
/** A zone as its offset-first label (`+08:00 · 北京`), never the raw id; an invalid id stays as sent. */
function zoneLabel(zone: unknown, at: unknown): string {
  const valid = typeof zone === 'string' ? normalizeAttendanceTimeZone(zone) : null
  if (!valid) return text(zone)
  const instant = typeof at === 'string' && Number.isFinite(Date.parse(at)) ? new Date(at) : new Date()
  return formatTimezoneOptionLabel(valid, instant, isZh.value ? 'zh' : 'en') || text(zone)
}
/** The outdoor punch instant: company zone first, else the punch zone, else this device, always labeled. */
function punchInstant(value: unknown, zone: unknown): { value: string, secondary: string } {
  if (typeof value !== 'string' || !Number.isFinite(Date.parse(value))) return { value: missing(), secondary: '' }
  if (zoneLoading.value) return { value: COMPANY_ZONE_LOADING_PLACEHOLDER, secondary: '' }
  const own = typeof zone === 'string' && props.companyZoneState !== 'unset' ? normalizeAttendanceTimeZone(zone) : null
  const company = normalizeAttendanceTimeZone(props.companyZone)
  const shown = company ? formatCompanyInstant(value, displayLocale.value, company)
    : own ? formatCompanyInstant(value, displayLocale.value, own)
      : formatDeviceInstant(value, displayLocale.value, readDeviceTimezone())
  return { value: shown ?? missing(), secondary: company ? zoneSecondaryLine(value, displayLocale.value, own, company, isZh.value, 'request') ?? '' : '' }
}
function companyTripInstant(value: unknown, destination: unknown, company: string | null): { value: string, secondary: string } {
  if (typeof value !== 'string' || !Number.isFinite(Date.parse(value))) return { value: missing(), secondary: '' }
  if (zoneLoading.value) return { value: COMPANY_ZONE_LOADING_PLACEHOLDER, secondary: '' }
  const zone = typeof destination === 'string' ? normalizeAttendanceTimeZone(destination) : null
  return {
    value: formatCompanyInstant(value, displayLocale.value, company) ?? missing(),
    secondary: zoneSecondaryLine(value, displayLocale.value, zone, company, isZh.value, 'destination') ?? '',
  }
}
const metadata = computed(() => record(props.request.metadata))
const supported = computed(() => ['outdoor_punch', 'shift_swap', 'schedule_dispatch', 'business_trip'].includes(props.request.request_type))
const detail = ref<Record<string, unknown> | null>(null)
const loading = ref(false)
const failed = ref(false)
let generation = 0
const fields = computed(() => {
  const field = (en: string, zh: string, value: string, secondary?: string) => ({ label: tr(en, zh), value, secondary })
  const timed = (en: string, zh: string, shown: { value: string, secondary: string }) => field(en, zh, shown.value, shown.secondary)
  if (props.request.request_type === 'business_trip') {
    const trip = detail.value ?? {}
    // Not set: this device's zone stands in for it, as the page sentence above says.
    const company = normalizeAttendanceTimeZone(props.companyZoneState === 'unset' ? readDeviceTimezone() : props.companyZone)
    if (company || zoneLoading.value) {
      const fields = [
        field('Employee', '出差员工', text(trip.userId)),
        field('Destination timezone', '目的地时区', zoneLabel(trip.destinationTimezone, trip.startAt)),
        timed('Trip starts', '行程开始', companyTripInstant(trip.startAt, trip.destinationTimezone, company)),
        timed('Trip ends', '行程结束', companyTripInstant(trip.endAt, trip.destinationTimezone, company)),
      ]
      if (trip.arrangement) fields.push(timed('Effective end', '生效截止', companyTripInstant(record(trip.arrangement).effectiveEndAt, trip.destinationTimezone, company)))
      return fields
    }
    const fields = [
      field('Employee', '出差员工', text(trip.userId)),
      field('Destination timezone', '目的地时区', zoneLabel(trip.destinationTimezone, trip.startAt)),
      field('Trip starts (destination time)', '行程开始（目的地时间）', tripInstant(trip.startAt, trip.destinationTimezone)),
      field('Trip ends (destination time)', '行程结束（目的地时间）', tripInstant(trip.endAt, trip.destinationTimezone)),
    ]
    if (trip.arrangement) fields.push(field('Effective end (destination time)', '生效截止（目的地时间）', tripInstant(record(trip.arrangement).effectiveEndAt, trip.destinationTimezone)))
    return fields
  }
  if (props.request.request_type === 'outdoor_punch') {
    const outdoor = record(metadata.value.outdoorPunch)
    return [
      field('Punch direction', '打卡方向', outdoor.eventType === 'check_in' ? tr('Check-in', '上班卡') : outdoor.eventType === 'check_out' ? tr('Check-out', '下班卡') : missing()),
      timed('Punch instant', '打卡时刻', punchInstant(outdoor.occurredAt, outdoor.timezone)),
      field('Attendance timezone', '考勤时区', zoneLabel(outdoor.timezone, outdoor.occurredAt)),
      field('Outdoor detection', '外勤判定', outdoor.detection === 'outside_geofence' ? tr('Outside geofence', '围栏外') : outdoor.detection === 'marker' ? tr('Outdoor marker', '外勤标记') : missing()),
      field('Photo evidence', '照片证据', photoId.value ? tr('Attached', '已附照片') : tr('No photo attached', '未附照片')),
    ]
  }
  if (props.request.request_type === 'schedule_dispatch') {
    const dispatch = record(metadata.value.scheduleDispatch)
    return [
      field('Employee', '调度员工', text(dispatch.userId)),
      field('Target schedule group', '目标排班组', text(dispatch.targetScheduleGroupLabel ?? dispatch.targetScheduleGroupId)),
      field('Target department', '目标部门', text(dispatch.targetDepartmentRef)),
      field('Target shift', '目标班次', text(dispatch.targetShiftLabel ?? dispatch.targetShiftId)),
      field('Start date', '开始日期', text(dispatch.startDate)),
      field('End date', '结束日期', text(dispatch.endDate)),
      field('Shift slot', '班次序位', slot(dispatch.slotIndex)),
    ]
  }
  if (props.request.request_type === 'shift_swap') {
    const swap = detail.value ?? record(metadata.value.shiftSwap)
    const consent = swap.counterpartyStatus
    return [
      field('Requester', '申请人', text(swap.requesterUserId)),
      field('Requester work date', '申请人工作日期', text(swap.requesterWorkDate)),
      field('Requester shift', '申请人班次', text(swap.requesterShiftLabel ?? swap.requesterShiftId)),
      field('Requester slot', '申请人班次序位', slot(swap.requesterSlotIndex)),
      field('Counterparty', '换班对方', text(swap.counterpartyUserId)),
      field('Counterparty work date', '对方工作日期', text(swap.counterpartyWorkDate)),
      field('Counterparty shift', '对方班次', text(swap.counterpartyShiftLabel ?? swap.counterpartyShiftId)),
      field('Counterparty slot', '对方班次序位', slot(swap.counterpartySlotIndex)),
      field('Counterparty consent', '对方确认', consent === 'accepted' ? tr('Accepted', '已同意') : consent === 'rejected' ? tr('Rejected', '已拒绝') : consent === 'pending' ? tr('Awaiting consent', '待对方确认') : missing()),
    ]
  }
  return []
})
const photoId = computed(() => {
  const value = record(metadata.value.outdoorPunch).photoFileId
  return typeof value === 'string' && /^[a-zA-Z0-9_-]{1,128}$/.test(value) ? value : ''
})
const photoLoading = ref(false)
const photoFailed = ref(false)
const photoUrl = ref('')
function clearPhoto() {
  if (photoUrl.value) URL.revokeObjectURL(photoUrl.value)
  photoUrl.value = ''
}
async function loadPhoto() {
  if (!photoId.value || photoLoading.value) return
  const seq = generation
  photoLoading.value = true
  photoFailed.value = false
  try {
    const response = await send('/api/files/' + encodeURIComponent(photoId.value) + '/download')
    if (!response.ok) throw new Error()
    const blob = await response.blob()
    if (!['image/png', 'image/jpeg', 'image/gif', 'image/webp'].includes(blob.type)) throw new Error()
    if (seq !== generation || !guard.isCurrent()) return
    clearPhoto()
    photoUrl.value = URL.createObjectURL(blob)
  } catch {
    if (seq === generation && guard.isCurrent()) photoFailed.value = true
  } finally {
    if (seq === generation) photoLoading.value = false
  }
}
watch(() => props.request, async () => {
  const seq = ++generation
  detail.value = null
  failed.value = false
  loading.value = false
  photoFailed.value = false
  photoLoading.value = false
  clearPhoto()
  const type = props.request.request_type
  if (type !== 'shift_swap' && type !== 'business_trip') {
    emit('ready', true)
    return
  }
  emit('ready', false)
  loading.value = true
  const id = props.request.id
  try {
    const resource = type === 'shift_swap' ? 'shift-swap-requests' : 'business-trip-requests'
    const response = await send('/api/attendance/' + resource + '/' + encodeURIComponent(id)
      + (guard.orgId ? '?orgId=' + encodeURIComponent(guard.orgId) : ''))
    const body = await response.json()
    const data = record(type === 'shift_swap' ? body.data?.shiftSwap : body.data?.businessTrip)
    if (!response.ok || body.ok !== true || data.requestId !== id || (guard.orgId && data.orgId !== guard.orgId)) throw new Error()
    if (type === 'business_trip' && (body.data?.request?.id !== id || body.data?.request?.request_type !== type)) throw new Error()
    if (seq === generation && guard.isCurrent()) {
      detail.value = data
      emit('ready', true)
    }
  } catch {
    if (seq === generation && guard.isCurrent()) failed.value = true
  } finally {
    if (seq === generation) loading.value = false
  }
}, { immediate: true })
onBeforeUnmount(() => { generation++; clearPhoto() })
</script>

<style scoped>
.request-details { margin-block: 1rem; }
dl { display: grid; grid-template-columns: minmax(8rem, auto) 1fr; gap: .5rem 1rem; }
dt { color: var(--el-text-color-secondary); }
dd { margin: 0; overflow-wrap: anywhere; }
.request-details__secondary { font-size: .875em; color: var(--el-text-color-secondary); }
img { display: block; max-width: 100%; max-height: 28rem; margin-top: .75rem; }
</style>
