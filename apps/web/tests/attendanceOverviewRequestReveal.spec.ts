import { createApp, nextTick, reactive, ref, type App } from 'vue'
import { afterEach, describe, expect, it } from 'vitest'
import {
  ATTENDANCE_OVERVIEW_ANOMALIES_SECTION_ID,
  ATTENDANCE_OVERVIEW_REQUEST_REPORT_SECTION_ID,
  ATTENDANCE_OVERVIEW_REQUESTS_SECTION_ID,
  shouldRevealOverviewRequestTools,
} from '../src/views/attendance/attendanceOverviewRequestReveal'
import AttendanceEmployeeOvertimeRequestCard from '../src/views/attendance/AttendanceEmployeeOvertimeRequestCard.vue'
import AttendanceEmployeeShiftSwapRequestCard from '../src/views/attendance/AttendanceEmployeeShiftSwapRequestCard.vue'
import {
  formatLeaveDurationHours,
  hoursFromLeaveMinutes,
  minutesFromDateTimeRange,
} from '../src/views/attendance/leaveRequestDurationDisplay'
import { resolveTargetRequestInstant } from '../src/views/attendance/attendanceTimezoneTarget'
import {
  firstEligibleMakeupAnomaly,
  formatMakeupAnomalyOptionLabel,
  makeupTimeFieldForRequestType,
  resolveMakeupCardPrefill,
  workDateFromDateTimeLocal,
} from '../src/views/attendance/makeupRequestCardPrefill'

describe('shouldRevealOverviewRequestTools', () => {
  it('opens for the 我的申请 deep link without a focused request id', () => {
    expect(shouldRevealOverviewRequestTools(ATTENDANCE_OVERVIEW_REQUESTS_SECTION_ID, '')).toBe(true)
    expect(shouldRevealOverviewRequestTools(ATTENDANCE_OVERVIEW_REQUESTS_SECTION_ID)).toBe(true)
  })

  it('opens for approval-center focused request id even without a section', () => {
    expect(shouldRevealOverviewRequestTools('', 'request-focused')).toBe(true)
    expect(shouldRevealOverviewRequestTools(ATTENDANCE_OVERVIEW_REQUESTS_SECTION_ID, 'request-focused')).toBe(true)
  })

  it('opens for the request-form / anomalies and request-report landings', () => {
    expect(shouldRevealOverviewRequestTools(ATTENDANCE_OVERVIEW_ANOMALIES_SECTION_ID, '')).toBe(true)
    expect(shouldRevealOverviewRequestTools(ATTENDANCE_OVERVIEW_REQUEST_REPORT_SECTION_ID, '')).toBe(true)
  })

  it('stays closed for unrelated overview sections', () => {
    expect(shouldRevealOverviewRequestTools('attendance-overview-records', '')).toBe(false)
    expect(shouldRevealOverviewRequestTools('attendance-overview-decision-trace', '')).toBe(false)
    expect(shouldRevealOverviewRequestTools('', '')).toBe(false)
    expect(shouldRevealOverviewRequestTools(null, '   ')).toBe(false)
  })
})

describe('leave-card duration display (hours follow start/end, 0.5-step)', () => {
  it('treats 8.5 hours as 510 minutes and rejects free-form 8.3 display', () => {
    expect(hoursFromLeaveMinutes(510)).toBe(8.5)
    expect(formatLeaveDurationHours(510)).toBe('8.5')
    expect(formatLeaveDurationHours(480)).toBe('8')
    expect(formatLeaveDurationHours(498)).toBe('8.5')
    expect(formatLeaveDurationHours(498)).not.toBe('8.3')
  })

  it('snaps a datetime range to half-hour minutes without inventing a day length', () => {
    expect(minutesFromDateTimeRange('2026-08-28T09:00', '2026-08-28T17:30')).toBe(510)
    expect(minutesFromDateTimeRange('2026-08-28T09:00', '2026-08-28T18:00')).toBe(540)
  })
})

describe('overtime-card duration follows start/end (same 0.5-hour helpers)', () => {
  let app: App<Element> | undefined
  let root: HTMLDivElement | undefined
  afterEach(() => { app?.unmount(); root?.remove() })

  function mountCard() {
    const form = reactive({
      overtimeRuleId: 'ot-default',
      workDate: '2026-04-15',
      requestedInAt: '2026-04-15T18:00',
      requestedOutAt: '2026-04-15T20:00',
      minutes: '90',
      reason: 'keep',
    })
    root = document.createElement('div')
    document.body.appendChild(root)
    app = createApp(AttendanceEmployeeOvertimeRequestCard, {
      tr: (en: string) => en,
      requestForm: form,
      overtimeRules: [{ id: 'ot-default', name: 'Standard Overtime' }],
      submitting: false,
    })
    app.mount(root)
    return form
  }

  it.each(['start', 'end'])('clears derived minutes when %s is cleared', async field => {
    const form = mountCard()
    const input = root!.querySelector<HTMLInputElement>(`[data-overtime-card-${field}]`)!
    input.value = ''
    input.dispatchEvent(new Event('input', { bubbles: true }))
    await nextTick()
    expect(form.minutes).toBe('')
    expect(root!.querySelector('[data-overtime-card-duration-value]')!.textContent).toBe('—')
    expect(form.reason).toBe('keep')
  })

  it('snaps a 2.5-hour overtime range to 150 minutes and rejects free-form 2.3 display', async () => {
    const form = mountCard()
    const end = root!.querySelector<HTMLInputElement>('[data-overtime-card-end]')!
    end.value = '2026-04-15T20:30'
    end.dispatchEvent(new Event('input', { bubbles: true }))
    await nextTick()
    expect(form.minutes).toBe('150')
    expect(root!.querySelector('[data-overtime-card-duration-value]')!.textContent).toContain('2.5')
    expect(formatLeaveDurationHours(138)).toBe('2.5')
    expect(formatLeaveDurationHours(138)).not.toBe('2.3')
  })
})

describe('overtime-card duration on a day the clocks change', () => {
  let app: App<Element> | undefined
  let root: HTMLDivElement | undefined
  afterEach(() => { app?.unmount(); root?.remove() })

  // The page's resolver: the real converter over the shared form, plus a zone that can still be
  // loading and a choice for a repeated time.
  function mountCard(initialZone: string | null, withResolver = true) {
    const zone = ref(initialZone)
    const selected = reactive({ inAt: '', outAt: '' })
    const form = reactive({
      overtimeRuleId: 'ot-default', workDate: '2027-03-13', requestedInAt: '', requestedOutAt: '', minutes: '', reason: 'keep',
    })
    const resolveTimes = () => {
      if (!zone.value) return null
      const requestedInAt = resolveTargetRequestInstant(form.requestedInAt, zone.value, selected.inAt || undefined)
      const requestedOutAt = resolveTargetRequestInstant(form.requestedOutAt, zone.value, selected.outAt || undefined)
      return requestedInAt === null || requestedOutAt === null ? null : { requestedInAt, requestedOutAt }
    }
    root = document.createElement('div')
    document.body.appendChild(root)
    app = createApp(AttendanceEmployeeOvertimeRequestCard, {
      tr: (en: string) => en,
      requestForm: form,
      overtimeRules: [{ id: 'ot-default', name: 'Standard Overtime' }],
      submitting: false,
      ...(withResolver ? { resolveTimes } : {}),
    })
    app.mount(root)
    return { form, zone, selected }
  }

  function type(field: 'start' | 'end', value: string): void {
    const input = root!.querySelector<HTMLInputElement>(`[data-overtime-card-${field}]`)!
    input.value = value
    input.dispatchEvent(new Event('input', { bubbles: true }))
  }
  const shown = () => root!.querySelector('[data-overtime-card-duration-value]')!.textContent

  const rows = [
    // zone, start, end, real minutes, minutes between the two clock texts
    ['America/New_York', '2027-03-13T22:00', '2027-03-14T04:00', '300', '360'],
    ['America/New_York', '2027-11-06T22:00', '2027-11-07T03:00', '360', '300'],
    ['America/New_York', '2027-03-13T23:30', '2027-03-14T04:00', '210', '270'],
    ['America/New_York', '2027-03-15T22:00', '2027-03-16T04:00', '360', '360'],
    ['Europe/London', '2027-03-27T22:00', '2027-03-28T04:00', '300', '360'],
    ['Europe/London', '2027-10-30T22:00', '2027-10-31T04:00', '420', '360'],
    ['Australia/Sydney', '2027-04-03T22:00', '2027-04-04T04:00', '420', '360'],
    ['Australia/Sydney', '2027-10-02T22:00', '2027-10-03T04:00', '300', '360'],
    ['Australia/Lord_Howe', '2027-04-03T22:00', '2027-04-04T04:00', '390', '360'],
    ['Asia/Kolkata', '2027-03-13T22:00', '2027-03-14T04:00', '360', '360'],
    ['Asia/Shanghai', '2027-03-13T22:00', '2027-03-14T04:00', '360', '360'],
    ['UTC', '2027-03-13T22:00', '2027-03-14T04:00', '360', '360'],
  ] as const

  it.each(rows)('writes the real minutes in %s from %s to %s', async (zone, start, end, real) => {
    const { form } = mountCard(zone)
    type('start', start)
    type('end', end)
    await nextTick()
    expect(form.minutes).toBe(real)
    expect(shown()).toContain(formatLeaveDurationHours(real))
  })

  it.each(rows)('keeps the span of the two texts without a resolver (%s, %s to %s)', async (_zone, start, end, _real, wall) => {
    const { form } = mountCard(null, false)
    type('start', start)
    type('end', end)
    await nextTick()
    expect(form.minutes).toBe(wall)
    // As before: only typing in the card writes minutes, not a change of the shared form.
    form.requestedOutAt = start
    expect(form.minutes).toBe(wall)
  })

  it('has no minutes for a skipped start and for a reversed range', async () => {
    const { form } = mountCard('America/New_York')
    type('start', '2027-03-14T02:30')
    type('end', '2027-03-14T05:00')
    await nextTick()
    expect(form.minutes).toBe('')
    expect(shown()).toBe('—')
    type('start', '2027-03-14T06:00')
    expect(form.minutes).toBe('')
    type('start', '2027-03-14T03:30')
    expect(form.minutes).toBe('90')
  })

  it('waits for the choice of a repeated time, then follows it at once', async () => {
    const { form, selected } = mountCard('America/New_York')
    type('start', '2027-11-06T22:00')
    type('end', '2027-11-07T01:30')
    await nextTick()
    expect(form.minutes).toBe('')
    selected.outAt = '2027-11-07T05:30:00.000Z'
    expect(form.minutes).toBe('210')
    selected.outAt = '2027-11-07T06:30:00.000Z'
    expect(form.minutes).toBe('270')
    selected.outAt = ''
    expect(form.minutes).toBe('')
    expect(form.reason).toBe('keep')
  })

  it('fills the minutes when the zone arrives after the times were typed', () => {
    const { form, zone } = mountCard(null)
    type('start', '2027-03-13T22:00')
    type('end', '2027-03-14T04:00')
    expect(form.minutes).toBe('')
    zone.value = 'America/New_York'
    expect(form.minutes).toBe('300')
  })

  it.each(['start', 'end'] as const)('writes nothing before an edit, and follows an edit of %s alone', field => {
    const { form, zone } = mountCard(null)
    form.requestedInAt = '2027-03-13T22:00'
    form.requestedOutAt = '2027-03-14T04:00'
    form.minutes = '45'
    zone.value = 'America/New_York'
    expect(form.minutes).toBe('45')
    zone.value = null
    expect(form.minutes).toBe('45')
    type(field, field === 'start' ? '2027-03-13T23:00' : '2027-03-14T03:00')
    zone.value = 'America/New_York'
    expect(form.minutes).toBe('240')
  })

  it('leaves minutes that something else wrote alone, until start or end is edited in the card again', () => {
    const { form, zone } = mountCard('Asia/Shanghai')
    type('start', '2027-03-13T18:00')
    type('end', '2027-03-13T21:00')
    expect(form.minutes).toBe('180')
    form.minutes = '150'
    zone.value = null
    expect(form.minutes).toBe('150')
    zone.value = 'Asia/Shanghai'
    expect(form.minutes).toBe('150')
    form.requestedOutAt = '2027-03-13T22:00'
    expect(form.minutes).toBe('150')
    zone.value = null
    type('end', '2027-03-13T21:30')
    zone.value = 'Asia/Shanghai'
    expect(form.minutes).toBe('210')
  })

  it('replaces other minutes on an edit in the card, also when the rounded span stays the same', () => {
    const { form } = mountCard('Asia/Shanghai')
    form.requestedInAt = '2027-03-13T18:00'
    form.requestedOutAt = '2027-03-13T21:00'
    form.minutes = '45'
    type('end', '2027-03-13T21:10')
    expect(form.minutes).toBe('180')
    form.minutes = '45'
    type('start', '2027-03-13T18:10')
    expect(form.minutes).toBe('180')
  })
})

describe('shift-swap card binds the existing assignment fields only', () => {
  let app: App<Element> | undefined
  let root: HTMLDivElement | undefined
  afterEach(() => { app?.unmount(); root?.remove() })

  function mountCard(options?: { empty?: boolean }) {
    const form = reactive({
      requesterAssignmentId: options?.empty ? '' : 'assignment-a',
      counterpartyAssignmentId: options?.empty ? '' : 'assignment-b',
      reason: 'keep',
    })
    root = document.createElement('div')
    document.body.appendChild(root)
    app = createApp(AttendanceEmployeeShiftSwapRequestCard, {
      tr: (en: string) => en,
      requestForm: form,
      requesterAssignments: options?.empty ? [] : [{ id: 'assignment-a', label: 'Me · Morning · 2026-04-15 · 1' }],
      counterpartyAssignments: options?.empty ? [] : [{ id: 'assignment-b', label: 'Coworker · Evening · 2026-04-16 · 1' }],
      hasPublishedAssignments: !options?.empty,
      submitting: false,
    })
    app.mount(root)
    return form
  }

  it('writes requester, counterparty, and reason onto the shared requestForm', async () => {
    const form = mountCard()
    const requester = root!.querySelector<HTMLSelectElement>('[data-shift-swap-card-requester]')!
    const reason = root!.querySelector<HTMLInputElement>('[data-shift-swap-card-reason]')!
    expect(root!.querySelector('#attendance-shift-swap-card-title')!.textContent).toBe('Shift-swap request')
    expect(requester.value).toBe('assignment-a')
    expect(root!.querySelector<HTMLSelectElement>('[data-shift-swap-card-counterparty]')!.value).toBe('assignment-b')
    expect(reason.value).toBe('keep')
    expect(root!.querySelector('#attendance-request-work-date')).toBeNull()
    expect(root!.querySelector('#attendance-request-type')).toBeNull()

    reason.value = 'Need to swap with evening shift'
    reason.dispatchEvent(new Event('input', { bubbles: true }))
    await nextTick()
    expect(form.reason).toBe('Need to swap with evening shift')
    expect(form.requesterAssignmentId).toBe('assignment-a')
    expect(form.counterpartyAssignmentId).toBe('assignment-b')
  })

  it('shows the existing empty published-assignment hint without inventing fields', async () => {
    mountCard({ empty: true })
    expect(root!.querySelector('[data-shift-swap-card-hint]')!.textContent).toContain(
      'No published single-day regular assignments are available for shift swap yet.',
    )
    expect(root!.querySelector<HTMLSelectElement>('[data-shift-swap-card-requester]')!.disabled).toBe(true)
    expect(root!.querySelector<HTMLSelectElement>('[data-shift-swap-card-counterparty]')!.disabled).toBe(true)
    expect(root!.querySelector('[data-shift-swap-card-reason]')).toBeTruthy()
    expect(root!.querySelectorAll('input, select, textarea')).toHaveLength(3)
  })
})

describe('makeup-card prefill (skip pending; do not invent types)', () => {
  const zh = (_en: string, chinese: string) => chinese

  it('prefills the first non-pending anomaly and skips pending-only lists', () => {
    const open = {
      recordId: 'record-open',
      workDate: '2026-08-29',
      state: 'open',
      suggestedRequestType: 'missed_check_in',
    }
    const pending = {
      recordId: 'record-pending',
      workDate: '2026-08-28',
      state: 'pending',
      suggestedRequestType: 'missed_check_out',
    }
    expect(firstEligibleMakeupAnomaly([pending, open])).toEqual(open)
    expect(resolveMakeupCardPrefill([pending, open], '2026-08-29')).toEqual({
      workDate: '2026-08-29',
      requestType: 'missed_check_in',
      anomaly: open,
    })
    expect(resolveMakeupCardPrefill([pending], '2026-08-29')).toEqual({
      workDate: '2026-08-29',
      requestType: 'missed_check_in',
      anomaly: null,
    })
    expect(resolveMakeupCardPrefill([], '2026-08-29')).toEqual({
      workDate: '2026-08-29',
      requestType: 'missed_check_in',
      anomaly: null,
    })
  })

  it('labels eligible anomalies without inventing a type, and maps time to the shared form field', () => {
    expect(formatMakeupAnomalyOptionLabel(
      { workDate: '2026-08-29', suggestedRequestType: 'missed_check_in' },
      '2026-08-29',
      zh,
    )).toBe('今天 · 上班缺卡')
    expect(formatMakeupAnomalyOptionLabel(
      { workDate: '2026-08-28', suggestedRequestType: 'missed_check_out' },
      '2026-08-29',
      zh,
    )).toBe('昨天 · 下班缺卡')
    expect(formatMakeupAnomalyOptionLabel(
      { workDate: '2026-08-20', suggestedRequestType: null },
      '2026-08-29',
      zh,
    )).toBe('8月20日 · 时间更正')
    expect(makeupTimeFieldForRequestType('missed_check_in')).toBe('requestedInAt')
    expect(makeupTimeFieldForRequestType('missed_check_out')).toBe('requestedOutAt')
    expect(makeupTimeFieldForRequestType('time_correction')).toBe('requestedInAt')
    expect(workDateFromDateTimeLocal('2026-08-29T09:02')).toBe('2026-08-29')
    expect(workDateFromDateTimeLocal('')).toBeNull()
  })
})
