<template>
  <main class="attendance-approvals">
    <h1>{{ tr('Approval center · Attendance', '审批中心 · 考勤') }}</h1>
    <p v-if="guard.stale.value" role="alert">{{ tr('Session changed. Reload this page.', '会话已切换，请刷新页面。') }}</p>
    <template v-else>
      <nav :aria-label="tr('Attendance approvals', '考勤审批')">
        <router-link v-for="tab in tabs" :key="tab.key" :to="location(tab.key)" :aria-current="!requestId && tab.key === activeTab ? 'page' : undefined">{{ tab.label }}</router-link>
      </nav>
      <p v-if="notice" role="status">{{ notice }}</p>
      <p v-if="error" role="alert">{{ error }} <button @click="load">{{ tr('Reload', '重新加载') }}</button></p>
      <SessionOrgSwitcher v-if="needsOrg" :tr="tr" :orgs="sessionOrg.orgs.value"
        :model-value="sessionOrg.selectedOrgId.value" :loading="sessionOrg.loading.value"
        :switching="sessionOrg.switching.value" :error-message="sessionOrg.errorMessage.value" @change="switchOrg" />
      <p v-if="loading">{{ tr('Loading…', '加载中…') }}</p>
      <article v-if="item">
        <h2>{{ typeLabel(item.request_type) }} · {{ item.work_date }}</h2>
        <p>{{ tr('Employee', '员工') }} · {{ attendanceRequesterLabel(item.user_name, item.user_id, tr) }}</p>
        <p v-if="item.delegate_id">{{ tr('Filed by: ', '代办人：') }}{{ attendanceRequesterLabel(item.delegate_name, item.delegate_id, tr) }}</p>
        <p v-if="approvalStep">{{ tr('Current step', '当前步骤') }} · {{ approvalStep }}</p>
        <p>{{ tr('Status', '状态') }} · {{ statusLabel(item.status) }}</p>
        <p v-if="item.metadata?.leaveType?.name">{{ tr('Leave type', '假种') }} · {{ item.metadata.leaveType.name }}</p>
        <p v-if="item.metadata?.overtimeRule?.name">{{ tr('Overtime rule', '加班规则') }} · {{ item.metadata.overtimeRule.name }}</p>
        <p v-if="decisionNote">{{ item.status === 'rejected' ? tr('Rejection note', '驳回说明') : tr('Decision note', '审批说明') }} · {{ decisionNote }}</p>
        <p v-if="item.reason">{{ item.reason }}</p>
        <p v-if="item.metadata?.reason && !item.reason">{{ item.metadata.reason }}</p>
        <p v-if="item.metadata?.minutes">{{ tr('Minutes', '分钟') }} · {{ item.metadata.minutes }}</p>
        <template v-if="item.requested_in_at || item.requested_out_at">
          <p data-attendance-request-time-hint>{{ requestTimeHint }}</p>
          <p data-attendance-request-time>{{ requestTimeLine }}</p>
          <p v-if="requestZoneLine" data-attendance-request-zone>{{ requestZoneLine }}</p>
          <AttendanceOtherZonesLine :items="requestOtherZones" :is-zh="isZh" />
        </template>
        <AttendanceApprovalRequestDetails :request="item" :company-zone="companyZone" :company-zone-state="companyZoneState" @ready="detailsReady = $event" />
        <button v-if="confirmNextStep" type="button" @click="confirmNextStep = false">{{ tr('Review this step', '核对并办理当前步骤') }}</button>
        <p v-if="item.status === 'pending' && canDecide && isRequestParty">{{ tr('You cannot review attendance requests that involve you.', '不能办理与本人有关的考勤单') }}</p>
        <form v-if="item.status === 'pending' && canReview && !confirmNextStep" @submit.prevent>
          <label>{{ tr('Decision comment', '办理意见') }} <textarea v-model="comment" maxlength="2000" /></label>
          <button type="button" :disabled="busy || !detailsReady" @click="decide('approve')">{{ tr('Approve', '批准') }}</button>
          <button type="button" :disabled="busy || !detailsReady || !comment.trim()" @click="decide('reject')">{{ tr('Reject', '驳回') }}</button>
        </form>
        <button v-if="canWithdraw" type="button" :disabled="busy || !detailsReady" @click="decide('cancel')">{{ tr('Withdraw request', '撤回申请') }}</button>
        <AttendanceCancelRoundPanel v-if="item.request_type === 'leave' || item.request_type === 'business_trip'"
          :key="item.id" :request="item" :org-id="guard.orgId" :current-user-id="actor" :format-date-time="formatCompanyStamp" />
      </article>
      <template v-if="!requestId && !loading && !error">
        <p v-if="!rows.length">{{ tr('No requests in this list.', '当前列表没有申请。') }}</p>
        <ul><li v-for="row in rows" :key="row.id">
          <router-link :to="location(activeTab, row.id)">
            <strong>{{ attendanceRequesterLabel(row.userName, row.userId, tr) }}</strong> · {{ row.title }}
            <span v-if="row.delegateId"> · {{ tr('Filed by: ', '代办人：') }}{{ attendanceRequesterLabel(row.delegateName, row.delegateId, tr) }}</span>
          </router-link>
        </li></ul>
        <nav v-if="page > 1 || page * size < total">
          <button :disabled="page === 1" @click="page--">{{ tr('Previous', '上一页') }}</button>
          <span>{{ page }}</span>
          <button :disabled="page * size >= total" @click="page++">{{ tr('Next', '下一页') }}</button>
        </nav>
      </template>
      <AttendanceCancelRoundApproverPanel v-if="showApproverPanel" :can-decide="canDecide" :org-id="guard.orgId" :focus-request-id="requestId"
        :format-date-time="formatCompanyStamp" />
    </template>
  </main>
</template>

<script setup lang="ts">
import { createAttendanceOperationSender } from '../attendance/attendanceOperation'
import { computed, ref, watch } from 'vue'
import { useRoute } from 'vue-router'
import SessionOrgSwitcher from '../../components/SessionOrgSwitcher.vue'
import { useSessionOrg } from '../../composables/useSessionOrg'
import { ApprovalApiError, listApprovals } from '../../approvals/api'
import { canDecideCancelRoundWith } from '../../approvals/cancelRound'
import { provideAttendanceSessionGuard } from '../../composables/useAttendanceSessionGuard'
import { useAuth } from '../../composables/useAuth'
import { useLocale } from '../../composables/useLocale'
import { attendanceRequestIdOf } from './attendanceRowDisplay'
import { apiFetch } from '../../utils/api'
import { attendanceRequesterLabel, platformAttendanceRequester } from '../attendance/attendanceRequester'
import { canReviewAttendanceRequestRow } from '../attendance/attendanceRequestReviewEntitlement'
import AttendanceCancelRoundApproverPanel from '../attendance/AttendanceCancelRoundApproverPanel.vue'
import AttendanceCancelRoundPanel from '../attendance/AttendanceCancelRoundPanel.vue'
import { ATTENDANCE_TYPE_EN, ATTENDANCE_TYPE_ZH } from './approvalCenterLabels'
import AttendanceApprovalRequestDetails from './AttendanceApprovalRequestDetails.vue'
import AttendanceOtherZonesLine from '../attendance/AttendanceOtherZonesLine.vue'
import { withdrawalResource, parseWithdrawalSnapshot, type RequestSnapshot } from './attendanceRequestWithdrawal'
import {
  attendanceSnapshotInstantLabels, COMPANY_ZONE_LOADING_PLACEHOLDER, companyZoneDegradedHint, companyZonePageHint, companyZoneUnsetHint,
  formatCompanyInstant, formatDeviceInstant, otherZoneItems, readDeviceTimezone, zoneSecondaryRangeLine,
} from '../attendance/attendanceCompanyZoneDisplay'
import { normalizeAttendanceTimeZone } from '../attendance/attendanceDateTimePresentation'
import { useAttendanceCompanyTimezone } from '../attendance/useAttendanceCompanyTimezone'

type Tab = 'pending' | 'mine' | 'processed' | 'dispatch'
interface RequestDetail {
  id: string
  user_id: string
  user_name?: string | null
  delegate_id?: string | null
  delegate_name?: string | null
  org_id?: string | null
  status: string
  request_type: string
  work_date: string
  reason?: string
  requested_in_at?: string
  requested_out_at?: string
  metadata?: { resolution?: { comment?: string }, reason?: string, minutes?: number, leaveType?: { name?: string }, overtimeRule?: { name?: string },
    timezoneContextV1?: { timezone?: unknown } }
}
const route = useRoute()
const auth = useAuth()
const { isZh } = useLocale()
const tr = (en: string, zh: string) => isZh.value ? zh : en
const guard = provideAttendanceSessionGuard(auth.buildAuthHeaders()['x-tenant-id'] || '')
const send = guard.wrapFetch(apiFetch)
const canDecide = computed(() => canDecideCancelRoundWith(auth.getAccessSnapshot()))
const hasReviewTabs = computed(() => canDecide.value || auth.hasPermission('approvals:read'))
const tabs = computed(() => ([
  { key: 'pending', label: tr('Pending', '待我处理') },
  { key: 'mine', label: tr('My attendance records', '我的考勤单') },
  { key: 'dispatch', label: tr('Dispatches in my scope', '我的调度范围') },
  { key: 'processed', label: tr('Processed', '我已处理') },
] as const).filter(tab => tab.key === 'mine' || tab.key === 'dispatch' || hasReviewTabs.value))
const activeTab = computed<Tab>(() => {
  if (route.query.tab === 'dispatch') return 'dispatch'
  if (!hasReviewTabs.value || route.query.tab === 'mine') return 'mine'
  return route.query.tab === 'processed' ? 'processed' : 'pending'
})
const requestId = computed(() => typeof route.query.requestId === 'string' ? route.query.requestId : '')
function orgQuery() {
  return guard.orgId ? '?orgId=' + encodeURIComponent(guard.orgId) : ''
}
function location(tab: Tab, id?: string) {
  return { name: 'approval-attendance', query: { tab, ...(id ? { requestId: id } : {}) } }
}
function typeLabel(key: string) {
  const labels = isZh.value ? ATTENDANCE_TYPE_ZH : ATTENDANCE_TYPE_EN
  return Object.prototype.hasOwnProperty.call(labels, key) ? labels[key as keyof typeof labels] : key
}
function statusLabel(key: string) {
  const labels: Record<string, string> = { pending: tr('Pending', '待审批'), approved: tr('Approved', '已批准'), rejected: tr('Rejected', '已驳回'), cancelled: tr('Cancelled', '已取消') }
  return labels[key] ?? key
}
const size = 20
const page = ref(1)
const total = ref(0)
const rows = ref<{ id: string, title: string, userId?: string, userName?: string | null, delegateId?: unknown, delegateName?: unknown }[]>([])
const item = ref<RequestDetail | null>(null)
const approvalStep = ref<number | null>(null)
const approvalCursor = ref<{ version: number, node: string } | null>(null)
const requestSnapshot = ref<RequestSnapshot | null>(null)
const decisionNote = computed(() => item.value?.metadata?.resolution?.comment?.trim())
const actor = ref<string | null>(null)
// The employee and the person who filed the request cannot decide it (the server also refuses the
// shift-swap counterparty).
const isRequestParty = computed(() => !!item.value && !!actor.value
  && (item.value.user_id === actor.value || item.value.delegate_id === actor.value))
const canReview = computed(() => !!item.value && !!actor.value && !isRequestParty.value && (
  canDecide.value || (activeTab.value !== 'dispatch' && canReviewAttendanceRequestRow(item.value, actor.value, false))
))
const dispatchWithdrawalAllowed = ref(false)
const canWithdraw = computed(() => item.value?.status === 'pending' && !!actor.value && (
  item.value.request_type === 'schedule_dispatch' ? dispatchWithdrawalAllowed.value : item.value.user_id === actor.value
))
const detailsReady = ref(false)
// Owner ruling 2026-12-17: request times are shown in the company zone (the org's default-rule
// zone) with a page hint; a request saved in another zone shows that zone as a labeled secondary
// line. While that zone is read every time is a placeholder in its final place. When the read fails
// they fall back to the request's own zone, then to this device's zone; when the company zone is not
// set, to this device's zone (the request then only repeats the unset rule). Always labeled, never
// the raw server string, never GMT.
// The cancel-round approver panel on the pending list has no request bound: its stamps use the
// company zone read for this session's organization (the guard's, else the token's: no check).
const needsOrg = ref(false)
const showApproverPanel = computed(() => activeTab.value === 'pending' && !needsOrg.value)
const { zone: companyZone, displayTimezones, state: companyZoneState, retryIfUnavailable: retryCompanyZone } = useAttendanceCompanyTimezone({
  send,
  enabled: () => !!item.value || showApproverPanel.value,
  expectedOrgId: () => item.value ? (item.value.org_id ?? null) : (guard.orgId || undefined),
  isCurrent: () => guard.isCurrent(),
})
const displayLocale = computed(() => isZh.value ? 'zh-CN' : 'en-US')
const requestZone = computed(() => {
  const zone = item.value?.metadata?.timezoneContextV1?.timezone
  return typeof zone === 'string' ? normalizeAttendanceTimeZone(zone) : null
})
const requestTimeHint = computed(() => {
  if (companyZoneState.value === 'loading') return COMPANY_ZONE_LOADING_PLACEHOLDER
  if (companyZoneState.value === 'unset') return companyZoneUnsetHint(isZh.value)
  const at = new Date(item.value?.requested_in_at || item.value?.requested_out_at || Date.now())
  if (companyZone.value || requestZone.value) return companyZonePageHint(companyZone.value, at, isZh.value)
  return companyZoneDegradedHint(isZh.value)
})
function requestInstant(value: string | undefined): string {
  if (!value) return '--'
  if (companyZoneState.value === 'loading') return COMPANY_ZONE_LOADING_PLACEHOLDER
  const shown = companyZone.value
    ? formatCompanyInstant(value, displayLocale.value, companyZone.value)
    : requestZone.value && companyZoneState.value !== 'unset'
      ? formatCompanyInstant(value, displayLocale.value, requestZone.value)
      : formatDeviceInstant(value, displayLocale.value, readDeviceTimezone())
  return shown ?? '--'
}
// Both ends: 「申请时间 · {in} – {out}」. A single-ended request names the end it has
// (「开始／申请上班时间」 or 「结束／申请下班时间」), never a dangling 「– --」.
const requestTimeLine = computed(() => {
  const value = item.value
  if (!value) return ''
  const labels = attendanceSnapshotInstantLabels(isZh.value)
  if (value.requested_in_at && value.requested_out_at) {
    return `${tr('Requested time', '申请时间')} · ${requestInstant(value.requested_in_at)} – ${requestInstant(value.requested_out_at)}`
  }
  return value.requested_in_at
    ? `${labels.requestedInAt} · ${requestInstant(value.requested_in_at)}`
    : `${labels.requestedOutAt} · ${requestInstant(value.requested_out_at)}`
})
/** Cancel-round stamps: the company zone when read, else this device's zone, always labeled. */
function formatCompanyStamp(value: string | null | undefined): string {
  if (!value) return '--'
  if (companyZoneState.value === 'loading') return COMPANY_ZONE_LOADING_PLACEHOLDER
  const shown = companyZone.value
    ? formatCompanyInstant(value, displayLocale.value, companyZone.value)
    : formatDeviceInstant(value, displayLocale.value, readDeviceTimezone())
  return shown ?? '--'
}
const requestZoneLine = computed(() => item.value && companyZone.value
  ? zoneSecondaryRangeLine(item.value.requested_in_at, item.value.requested_out_at, displayLocale.value, requestZone.value, companyZone.value, isZh.value)
  : null)
// The requested times in the zones this organization chose to show besides the company zone.
const requestOtherZones = computed(() => item.value
  ? otherZoneItems([item.value.requested_in_at, item.value.requested_out_at], displayTimezones.value, companyZone.value, isZh.value, 'request')
  : null)
const confirmNextStep = ref(false)
const busy = ref(false)
const loading = ref(false)
const notice = ref('')
const error = ref('')
const comment = ref('')
const sessionOrg = useSessionOrg()
async function switchOrg(orgId: string) {
  if (await sessionOrg.switchSessionOrg(orgId)) window.location.reload()
}
function checkOrg(response: Response, error?: { code?: string, message?: string }) {
  if (response.status === 403 && (error?.code === 'SESSION_ORG_REQUIRED'
    || (error?.code === 'FORBIDDEN' && error.message === 'Authenticated organization not found'))) {
    throw new ApprovalApiError(error.message ?? 'Session organization required', 403, 'SESSION_ORG_REQUIRED')
  }
}
let generation = 0

async function load() {
  const seq = ++generation
  const id = requestId.value
  approvalStep.value = null
  approvalCursor.value = null
  requestSnapshot.value = null
  detailsReady.value = false
  confirmNextStep.value = false
  dispatchWithdrawalAllowed.value = false
  needsOrg.value = false
  item.value = null
  retryCompanyZone()
  rows.value = []
  error.value = ''
  loading.value = true
  try {
    if (id) {
      const response = await send('/api/attendance/requests/' + encodeURIComponent(id) + orgQuery())
      const body = await response.json()
      checkOrg(response, body.error)
      if (!response.ok || !body.ok || body.data?.request?.id !== id) throw new Error()
      const userId = await auth.getCurrentUserId()
      if (seq === generation && guard.isCurrent()) {
        approvalStep.value = body.data.approvalStep ?? null
        approvalCursor.value = body.data.approvalCursor ?? null
        requestSnapshot.value = parseWithdrawalSnapshot(body.data.requestSnapshot)
        dispatchWithdrawalAllowed.value = body.data.canWithdrawDispatch === true
        item.value = body.data.request
        actor.value = userId
      }
    } else if (activeTab.value === 'dispatch' || canDecide.value || !auth.hasPermission('approvals:read')
      || (activeTab.value === 'mine' && auth.hasPermission('attendance:read'))) {
      const path = '/api/attendance/approval-inbox?tab=' + activeTab.value + '&'
      const response = await send(path + 'page=' + page.value + '&pageSize=' + size + (guard.orgId ? '&orgId=' + encodeURIComponent(guard.orgId) : ''))
      const body = await response.json()
      checkOrg(response, body.error)
      if (!response.ok || !body.ok || !Array.isArray(body.data?.items)) throw new Error()
      if (seq === generation && guard.isCurrent()) {
        rows.value = body.data.items.map((r: RequestDetail) => ({
          id: r.id, title: typeLabel(r.request_type) + ' · ' + r.work_date, userId: r.user_id, userName: r.user_name,
          delegateId: r.delegate_id, delegateName: r.delegate_name,
        }))
        total.value = body.data.total
      }
    } else {
      const result = await listApprovals({ tab: activeTab.value, workflowKey: 'attendance.request', page: page.value, pageSize: size })
      if (seq === generation && guard.isCurrent()) {
        rows.value = result.data.map(row => {
          const id = attendanceRequestIdOf(row)
          if (!id) throw new Error('ATTENDANCE_REQUEST_REFERENCE_MISSING')
          const applicant = platformAttendanceRequester(row)
          return { id, title: row.title || row.requestNo || tr('Attendance request', '考勤申请'), userId: applicant.id, userName: applicant.name,
            delegateId: row.subject?.delegateId, delegateName: row.subject?.delegateName }
        })
        total.value = result.total
      }
    }
  } catch (cause) {
    if (seq !== generation || !guard.isCurrent()) return
    if (cause instanceof ApprovalApiError && cause.status === 403 && cause.code === 'SESSION_ORG_REQUIRED') {
      needsOrg.value = true
      error.value = tr('Select a session organization to view attendance approvals. If none is available, ask an administrator to add you to an organization.',
        '请选择会话组织以查看考勤审批。若没有可选组织，请联系管理员添加组织成员资格。')
      void sessionOrg.loadSessionOrgs()
    } else error.value = tr('Could not load attendance approvals.', '当前无法读取考勤审批。')
  } finally {
    if (seq === generation) loading.value = false
  }
}
const submitDecision = createAttendanceOperationSender()
async function decide(action: 'approve' | 'reject' | 'cancel') {
  const id = item.value?.id
  if (!id || busy.value || !detailsReady.value || (action !== 'cancel' && confirmNextStep.value)) return
  if (action === 'cancel') {
    if (!canWithdraw.value || !window.confirm(tr('Withdraw this request?', '确认撤回这张申请？'))) return
  } else if (!canReview.value || (action === 'reject' && !comment.value.trim())) return
  const type = item.value?.request_type
  let resource = 'requests'
  let withdrawalPayload: Record<string, unknown> = {}
  if (action === 'cancel') {
    if (!type || !requestSnapshot.value) {
      error.value = tr('Unable to confirm the request snapshot. Reload the request.', '无法确认单据快照，请重新加载原单。')
      return
    }
    resource = withdrawalResource(type)
    withdrawalPayload = { expectedSnapshotVersion: requestSnapshot.value.version, expectedSnapshotFingerprint: requestSnapshot.value.fingerprint }
  }
  busy.value = true
  error.value = ''
  notice.value = ''
  const submitted = generation
  try {
    const payload = action !== 'cancel' && comment.value.trim() ? { comment: comment.value.trim() } : {}
    const cursor = approvalCursor.value
    const preconditions = action === 'cancel' ? withdrawalPayload
      : cursor ? { expectedApprovalVersion: cursor.version, expectedApprovalNode: cursor.node } : null
    const path = '/api/attendance/' + resource + '/' + encodeURIComponent(id) + '/' + action + orgQuery()
    const response = await submitDecision(send, path, payload, preconditions)
    const body = await response.json()
    if (!response.ok || !body.ok) {
      if (submitted === generation) {
        const reloading = load()
        const revision = generation
        await reloading
        if (revision !== generation) return
        error.value = response.status === 403 ? tr('Permission denied.', '没有办理权限。')
          : response.status === 409 ? tr('This request has changed. Review its latest state.', '单据状态已变更，请核对最新状态。')
          : tr('Decision declined. Check the request before retrying.', '办理未成功，请核对单据后再试。')
      }
      return
    }
    if (submitted === generation) {
      comment.value = ''
      notice.value = action === 'cancel' ? tr('Request withdrawn.', '申请已撤回。') : tr('Decision submitted.', '办理意见已提交。')
      await load()
      if (requestId.value === id && item.value?.status === 'pending' && action === 'approve') confirmNextStep.value = true
    }
  } catch {
    if (submitted === generation) error.value = tr('Unable to confirm the decision. Reload the request.', '未能确认办理结果，请重新加载原单。')
  } finally {
    busy.value = false
  }
}
watch([activeTab, requestId], () => { page.value = 1; comment.value = ''; notice.value = '' }, { flush: 'sync' })
watch([activeTab, requestId, page], load, { immediate: true })
</script>

<style scoped>
.attendance-approvals { max-width: 64rem; margin: auto; padding: clamp(1rem, 3vw, 2rem); color: var(--el-text-color-primary); }
h1 { font-size: 1.6rem; }
h2 { margin-top: 0; font-size: 1.2rem; }
nav, form { display: flex; gap: .75rem; align-items: center; flex-wrap: wrap; }
nav { margin-block: 1rem; }
nav a, button { padding: .5rem .85rem; border-radius: .4rem; }
nav a { text-decoration: none; color: var(--el-text-color-regular); }
nav a:hover, nav a[aria-current="page"] { background: var(--el-color-primary-light-9); color: var(--el-color-primary); }
article, ul { border: 1px solid var(--el-border-color); background: var(--el-bg-color); border-radius: .6rem; padding: 1rem; }
ul { list-style: none; }
li + li { border-top: 1px solid var(--el-border-color-lighter); }
li a { display: block; padding: .65rem; color: var(--el-color-primary); }
button, textarea { font: inherit; border: 1px solid var(--el-border-color); background: var(--el-bg-color); }
button:enabled { cursor: pointer; }
form label { flex-basis: 100%; }
textarea { display: block; width: min(100%, 32rem); margin-block: .4rem; }
</style>
