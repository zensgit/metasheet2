import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createApp, nextTick, ref, type App } from 'vue'
import AttendanceView from '../src/views/AttendanceView.vue'
import { apiFetch } from '../src/utils/api'
import { useLocale } from '../src/composables/useLocale'

vi.mock('../src/composables/usePlugins', () => ({
  usePlugins: () => ({
    plugins: ref([
      {
        name: 'plugin-attendance',
        status: 'active',
      },
    ]),
    views: ref([]),
    navItems: ref([]),
    loading: ref(false),
    error: ref(null),
    fetchPlugins: vi.fn().mockResolvedValue(undefined),
  }),
}))

vi.mock('../src/utils/api', () => ({
  apiFetch: vi.fn(),
}))

function jsonResponse(status: number, payload: unknown): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => payload,
    text: async () => JSON.stringify(payload),
    blob: async () => new Blob([JSON.stringify(payload)], { type: 'application/json' }),
  } as unknown as Response
}

async function flushUi(cycles = 8): Promise<void> {
  for (let i = 0; i < cycles; i += 1) {
    await Promise.resolve()
    await nextTick()
  }
}

function installReportsMock(): void {
  vi.mocked(apiFetch).mockImplementation(async (input) => {
    const url = typeof input === 'string' ? input : input.url

    if (
      url.includes('userId=forbidden-user')
      && (
        url.includes('/api/attendance/summary?')
        || url.includes('/api/attendance/records?')
        || url.includes('/api/attendance/reports/requests?')
        || url.includes('/api/attendance/export?')
      )
    ) {
      return jsonResponse(403, {
        ok: false,
        error: {
          code: 'ACCESS',
          message: 'Access denied',
        },
      })
    }

    if (url.includes('/api/attendance/summary?')) {
      return jsonResponse(200, {
        ok: true,
        data: {
          total_days: 13,
          total_minutes: 5820,
          total_late_minutes: 24,
          total_early_leave_minutes: 12,
          normal_days: 6,
          late_days: 2,
          early_leave_days: 1,
          late_early_days: 3,
          partial_days: 1,
          absent_days: 0,
          adjusted_days: 1,
          off_days: 4,
          leave_minutes: 960,
          overtime_minutes: 180,
        },
      })
    }
    if (url.includes('/api/attendance/records?')) {
      return jsonResponse(200, {
        ok: true,
        data: {
          items: [
            {
              id: 'record-normal',
              work_date: '2026-04-01',
              first_in_at: '2026-04-01T09:00:00+08:00',
              last_out_at: '2026-04-01T18:00:00+08:00',
              work_minutes: 480,
              late_minutes: 0,
              early_leave_minutes: 0,
              status: 'normal',
              latestManualResultEditId: 'archived-edit',
              meta: {},
              workday_context: { timezone: 'Asia/Shanghai' },
            },
            {
              id: 'record-late',
              work_date: '2026-04-02',
              first_in_at: '2026-04-02T09:16:00+08:00',
              last_out_at: '2026-04-02T18:05:00+08:00',
              work_minutes: 469,
              late_minutes: 16,
              early_leave_minutes: 0,
              status: 'late',
              approvedPunchCorrections: [
                { requestId: 'approved-in', requestType: 'missed_check_in', requestedInAt: '2026-04-02T09:20:00+08:00', requestedOutAt: null },
                { requestId: 'approved-time', requestType: 'time_correction', requestedInAt: null, requestedOutAt: '2026-04-02T18:05:00+08:00' },
              ],
              latestManualResultEditId: 'latest-edit',
              meta: { manual_result_edit: { auditId: 'previous-edit', targetStatus: 'late' } },
              workday_context: { timezone: 'Asia/Shanghai' },
            },
            {
              id: 'record-adjusted',
              work_date: '2026-04-03',
              first_in_at: '2026-04-03T09:00:00+08:00',
              last_out_at: '2026-04-03T18:10:00+08:00',
              work_minutes: 490,
              late_minutes: 0,
              early_leave_minutes: 0,
              status: 'adjusted',
              latestManualResultEditId: null,
              meta: { manual_result_edit: { auditId: 'stale-marker' } },
              workday_context: { timezone: 'Asia/Shanghai' },
            },
          ],
          total: 3,
        },
      })
    }
    if (url.includes('/api/attendance/requests?')) {
      return jsonResponse(200, { ok: true, data: { items: [] } })
    }
    if (url.includes('/api/attendance/anomalies?')) {
      return jsonResponse(200, { ok: true, data: { items: [] } })
    }
    if (url.includes('/api/attendance/reports/requests?')) {
      return jsonResponse(200, {
        ok: true,
        data: {
          items: [
            {
              requestType: 'leave',
              status: 'pending',
              total: 2,
              minutes: 960,
            },
            {
              requestType: 'overtime',
              status: 'approved',
              total: 1,
              minutes: 180,
            },
            {
              requestType: 'missed_check_in',
              status: 'rejected',
              total: 1,
              minutes: 0,
            },
          ],
        },
      })
    }
    if (url.includes('/api/attendance/holidays?')) {
      return jsonResponse(200, { ok: true, data: { items: [] } })
    }
    if (url.includes('/api/attendance/settings')) {
      return jsonResponse(200, { ok: true, data: {} })
    }
    if (url.includes('/api/attendance/rules/default')) {
      return jsonResponse(200, { ok: true, data: {} })
    }
    if (url.includes('/api/attendance/rule-templates')) {
      return jsonResponse(200, { ok: true, data: { system: [], library: [], versions: [] } })
    }
    if (url.includes('/api/attendance/export?')) {
      return new Response('姓名,日期,状态\n张三,2026-04-01,正常\n', {
        status: 200,
        headers: { 'Content-Type': 'text/csv', 'Content-Disposition': 'attachment; filename="attendance-export.csv"' },
      })
    }

    return jsonResponse(200, { ok: true, data: { items: [], total: 0 } })
  })
}

function findFilterButton(container: HTMLElement, group: string, value: string): HTMLButtonElement {
  const button = container.querySelector<HTMLButtonElement>(
    `[data-report-filter-group="${group}"] [data-report-filter-value="${value}"]`,
  )
  expect(button, `expected ${group} filter ${value}`).toBeTruthy()
  return button as HTMLButtonElement
}

function findButtonByText(container: HTMLElement, text: string): HTMLButtonElement {
  const button = Array.from(container.querySelectorAll<HTMLButtonElement>('button'))
    .find(item => item.textContent?.includes(text))
  expect(button, `expected button containing "${text}"`).toBeTruthy()
  return button as HTMLButtonElement
}

function recordDataRows(root: ParentNode): HTMLTableRowElement[] {
  return Array.from(root.querySelectorAll<HTMLTableRowElement>('[data-report-card="records"] tbody > tr'))
    .filter(row => !row.classList.contains('attendance__table-row--meta'))
}

function recordCell(row: HTMLTableRowElement, header: string): string {
  const headers = Array.from(row.closest('table')!.tHead!.rows[0].cells)
  const index = headers.findIndex(cell => cell.textContent?.trim() === header)
  expect(index, `expected header "${header}"`).toBeGreaterThanOrEqual(0)
  return row.cells[index]?.textContent?.trim() ?? ''
}

function reportRecord(
  id: string,
  workDate: string,
  status: string,
  lateMinutes: number,
  earlyLeaveMinutes: number,
) {
  return {
    id,
    work_date: workDate,
    first_in_at: `${workDate}T09:00:00+08:00`,
    last_out_at: `${workDate}T18:00:00+08:00`,
    work_minutes: 480,
    late_minutes: lateMinutes,
    early_leave_minutes: earlyLeaveMinutes,
    status,
    meta: {},
    workday_context: { timezone: 'Asia/Shanghai' },
  }
}

describe('Attendance reports analytics', () => {
  let app: App<Element> | null = null
  let container: HTMLDivElement | null = null

  beforeEach(() => {
    vi.clearAllMocks()
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-04-15T08:00:00Z'))
    window.localStorage.clear()
    window.localStorage.setItem('metasheet_locale', 'en')
    window.history.replaceState({}, '', '/attendance?tab=reports')
    installReportsMock()
    container = document.createElement('div')
    document.body.appendChild(container)
  })

  afterEach(() => {
    if (app) app.unmount()
    if (container) container.remove()
    vi.useRealTimers()
    app = null
    container = null
  })

  it('renders a table-first report with three kpi chips and folded breakdowns', async () => {
    app = createApp(AttendanceView, { mode: 'reports' })
    app.mount(container!)
    await flushUi()

    const kpis = container!.querySelectorAll('[data-report-kpi]')
    expect(kpis).toHaveLength(3)
    expect(container?.querySelector('[data-report-kpi="records"]')?.textContent).toContain('Records')
    expect(container?.querySelector('[data-report-kpi="records"]')?.textContent).toContain('3')
    expect(container?.querySelector('[data-report-kpi="flagged"]')?.textContent).toContain('2')
    expect(container?.querySelector('[data-report-kpi="early-leave"]')?.textContent).toContain('0')

    const recordsCard = container!.querySelector('[data-report-card="records"]')
    const moreStats = container!.querySelector('[data-reports-insight="more-stats"]')
    expect(recordsCard).toBeTruthy()
    expect(moreStats).toBeTruthy()
    expect((moreStats as HTMLDetailsElement).open).toBe(false)
    expect(recordsCard!.compareDocumentPosition(moreStats!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    expect(container!.querySelector('.attendance__reports-brief')?.textContent).not.toContain('Attendance Trend')
    expect(container!.querySelector('.attendance__filters [data-record-column-picker]')).toBeTruthy()

    const trend = container!.querySelector('[data-reports-insight="trend"]')
    expect(trend?.textContent).toContain('Normal')
    expect(trend?.textContent).toContain('Late + Early')
    expect(trend?.textContent).not.toContain('Absent')
    expect(trend?.querySelectorAll('.attendance__summary-item')).toHaveLength(5)
    expect(container?.querySelector('[data-reports-insight="metrics"]')?.textContent).toContain('Overtime minutes')
    expect(container?.querySelector('[data-reports-empty="trend"]')).toBeNull()
    expect(findFilterButton(container!, 'request-status', 'pending').textContent).toContain('2')
    expect(findFilterButton(container!, 'request-type', 'overtime').textContent).toContain('1')
    expect(findFilterButton(container!, 'record-status', 'adjusted').textContent).toContain('1')
  })

  it('keeps the daily result and effective punches separate from approved requests and raw events', async () => {
    const defaultFetch = vi.mocked(apiFetch).getMockImplementation()!
    vi.mocked(apiFetch).mockImplementation(async (input, init) => {
      const url = typeof input === 'string' ? input : input.url
      if (url.includes('/api/attendance/punch/events?')) {
        return jsonResponse(200, { ok: true, data: { items: [{
          id: 'raw-in', userId: 'test-user', workDate: '2026-04-02',
          eventType: 'check_in', occurredAt: '2026-04-02T09:16:00+08:00', source: 'terminal',
        }, {
          id: 'raw-out', userId: 'test-user', workDate: '2026-04-02', eventType: 'check_out', occurredAt: '2026-04-02T18:00:00+08:00', source: 'terminal',
        }] } })
      }
      return defaultFetch(input, init)
    })
    app = createApp(AttendanceView, { mode: 'reports' })
    app.mount(container!)
    await flushUi()

    const rows = container!.querySelectorAll('[data-report-card="records"] tbody > tr')
    const late = Array.from(rows).find(row => row.textContent?.includes('2026-04-02'))!
    expect(late.textContent).toContain('Late')
    expect(late.textContent).toContain('Approved requests (Missed check-in, Time correction)')
    expect(late.textContent).toContain('Administrator edit history')
    expect(container!.querySelectorAll('.attendance__record-adjustment')).toHaveLength(2)
    late.querySelector('button')!.click()
    await flushUi()

    const detail = container!.querySelector('.attendance__record-adjustments')!
    expect(detail.textContent).toContain('latest-edit')
    expect(detail.textContent).not.toContain('previous-edit')
    expect(detail.querySelector('div')!.textContent).toMatch(/Check-in.*9:16:00 AM.*Check-out.*6:05:00 PM/)
    const requests = detail.querySelectorAll('li')
    expect(requests).toHaveLength(2)
    expect(requests[0]!.textContent).toMatch(/approved-in.*Requested check-in.*9:20:00 AM/)
    expect(requests[1]!.textContent).toMatch(/approved-time.*Requested check-out.*6:05:00 PM/)
    const rawEvents = container!.querySelectorAll('.attendance__timeline-item')
    expect(rawEvents).toHaveLength(2)
    expect(container!.textContent).toContain('already approved for this day')
    expect(container!.textContent).not.toContain('Suggested request: Time correction')
    expect(rawEvents[0]!.textContent).toMatch(/9:16:00 AM.*terminal/)
    expect(findFilterButton(container!, 'record-status', 'adjusted').textContent).toContain('1')

    const normal = Array.from(rows).find(row => row.textContent?.includes('2026-04-01'))!
    expect(normal.textContent).toContain('Normal')
    expect(normal.textContent).toContain('Administrator edit history')
    normal.querySelector('button')!.click()
    await flushUi()
    expect(container!.querySelector('.attendance__record-adjustments')!.textContent).toContain('archived-edit')
  })

  it('honours an explicit null audit result when an old manual marker is still present', async () => {
    app = createApp(AttendanceView, { mode: 'reports' })
    app.mount(container!)
    await flushUi()
    const adjusted = Array.from(container!.querySelectorAll('[data-report-card="records"] tbody > tr'))
      .find(row => row.textContent?.includes('2026-04-03'))!
    expect(adjusted.textContent).toContain('Adjusted')
    expect(adjusted.textContent).not.toContain('Administrator edit history')
    adjusted.querySelector('button')!.click()
    await flushUi()
    expect(container!.querySelector('.attendance__table-row--meta')?.textContent).not.toContain('stale-marker')
  })

  it('kpi chips filter the records table without another request', async () => {
    app = createApp(AttendanceView, { mode: 'reports' })
    app.mount(container!)
    await flushUi()

    const initialCallCount = vi.mocked(apiFetch).mock.calls.length
    container!.querySelector<HTMLButtonElement>('[data-report-kpi="flagged"]')!.click()
    await flushUi(3)

    const recordRows = Array.from(
      container!.querySelectorAll<HTMLElement>('[data-report-card="records"] tbody > tr'),
    ).filter(row => !row.classList.contains('attendance__table-row--meta'))
    expect(recordRows).toHaveLength(2)
    expect(recordRows.map(row => row.textContent || '').join('\n')).not.toContain('2026-04-01')
    expect(container!.querySelector('[data-report-kpi="flagged"]')?.classList.contains('attendance__kpi--active')).toBe(true)
    expect(vi.mocked(apiFetch).mock.calls.length).toBe(initialCallCount)

    container!.querySelector<HTMLButtonElement>('[data-report-kpi="records"]')!.click()
    await flushUi(3)
    expect(container!.querySelectorAll('[data-report-card="records"] tbody > tr')).toHaveLength(3)
  })

  it('filters request and record tables locally without extra API calls', async () => {
    app = createApp(AttendanceView, { mode: 'reports' })
    app.mount(container!)
    await flushUi()

    const initialCallCount = vi.mocked(apiFetch).mock.calls.length

    findFilterButton(container!, 'request-status', 'pending').click()
    await flushUi(3)

    const requestRows = Array.from(
      container!.querySelectorAll<HTMLElement>('[data-report-card="request-report"] tbody tr'),
    ).map(row => row.textContent?.replace(/\s+/g, ' ').trim() || '')
    expect(requestRows).toHaveLength(1)
    expect(requestRows[0]).toContain('Leave')
    expect(requestRows[0]).toContain('Pending')

    findFilterButton(container!, 'record-status', 'adjusted').click()
    await flushUi(3)

    const recordRows = Array.from(
      container!.querySelectorAll<HTMLElement>('[data-report-card="records"] tbody > tr'),
    )
      .filter(row => !row.classList.contains('attendance__table-row--meta'))
      .map(row => row.textContent?.replace(/\s+/g, ' ').trim() || '')

    expect(recordRows).toHaveLength(1)
    expect(recordRows[0]).toContain('2026-04-03')
    expect(recordRows[0]).toContain('Adjusted')
    expect(vi.mocked(apiFetch).mock.calls.length).toBe(initialCallCount)
  })

  it('applies report period presets and refreshes the reports with the new range', async () => {
    app = createApp(AttendanceView, { mode: 'reports' })
    app.mount(container!)
    await flushUi()

    const initialCallCount = vi.mocked(apiFetch).mock.calls.length

    findFilterButton(container!, 'range-preset', 'this-week').click()
    await flushUi(4)

    const fromInput = container!.querySelector<HTMLInputElement>('#attendance-from-date')
    const toInput = container!.querySelector<HTMLInputElement>('#attendance-to-date')
    const periodLabel = container!.querySelector<HTMLElement>('[data-report-period-label]')

    expect(fromInput?.value).toBe('2026-04-13')
    expect(toInput?.value).toBe('2026-04-19')
    expect(periodLabel?.textContent).toContain('Apr')
    expect(vi.mocked(apiFetch).mock.calls.length).toBeGreaterThan(initialCallCount)
    expect(vi.mocked(apiFetch).mock.calls.some((call) => String(call[0]).includes('/api/attendance/summary?'))).toBe(true)
  })

  it('blocks inverted report ranges before either reload entry point sends a request', async () => {
    app = createApp(AttendanceView, { mode: 'reports' })
    app.mount(container!)
    await flushUi()

    const fromInput = container!.querySelector<HTMLInputElement>('#attendance-from-date')
    const toInput = container!.querySelector<HTMLInputElement>('#attendance-to-date')
    const headerReload = container!.querySelector<HTMLButtonElement>('.attendance__filters > button.attendance__btn')
    const cardReload = container!.querySelector<HTMLButtonElement>(
      '[data-report-card="request-report"] .attendance__requests-header button',
    )
    expect(fromInput).toBeTruthy()
    expect(toInput).toBeTruthy()
    expect(headerReload).toBeTruthy()
    expect(cardReload).toBeTruthy()

    fromInput!.value = '2026-04-20'
    fromInput!.dispatchEvent(new Event('input'))
    toInput!.value = '2026-04-10'
    toInput!.dispatchEvent(new Event('input'))
    await flushUi(3)

    expect(fromInput!.getAttribute('aria-invalid')).toBe('true')
    expect(toInput!.getAttribute('aria-invalid')).toBe('true')
    expect(fromInput!.classList.contains('attendance__input--invalid')).toBe(true)
    expect(toInput!.classList.contains('attendance__input--invalid')).toBe(true)

    vi.mocked(apiFetch).mockClear()
    headerReload!.click()
    await flushUi(3)
    expect(apiFetch).not.toHaveBeenCalled()
    expect(container!.querySelector('.attendance__status-block')?.textContent)
      .toContain('Start date must be on or before end date.')

    cardReload!.click()
    await flushUi(3)
    expect(apiFetch).not.toHaveBeenCalled()
  })

  it('keeps equal and ascending report ranges loadable', async () => {
    app = createApp(AttendanceView, { mode: 'reports' })
    app.mount(container!)
    await flushUi()

    const fromInput = container!.querySelector<HTMLInputElement>('#attendance-from-date')!
    const toInput = container!.querySelector<HTMLInputElement>('#attendance-to-date')!
    const headerReload = container!.querySelector<HTMLButtonElement>('.attendance__filters > button.attendance__btn')!
    const cardReload = container!.querySelector<HTMLButtonElement>(
      '[data-report-card="request-report"] .attendance__requests-header button',
    )!

    fromInput.value = '2026-04-15'
    fromInput.dispatchEvent(new Event('input'))
    toInput.value = '2026-04-15'
    toInput.dispatchEvent(new Event('input'))
    await flushUi(3)

    expect(fromInput.getAttribute('aria-invalid')).toBe('false')
    expect(toInput.getAttribute('aria-invalid')).toBe('false')

    vi.mocked(apiFetch).mockClear()
    headerReload.click()
    await flushUi()
    expect(apiFetch).toHaveBeenCalled()

    fromInput.value = '2026-04-01'
    fromInput.dispatchEvent(new Event('input'))
    toInput.value = '2026-04-15'
    toInput.dispatchEvent(new Event('input'))
    await flushUi(3)

    vi.mocked(apiFetch).mockClear()
    cardReload.click()
    await flushUi()
    // The company zone was not readable on this page, so its reload reads that again too.
    const urls = vi.mocked(apiFetch).mock.calls.map(([url]) => String(url))
    expect(urls.filter(url => url.includes('/rules/me'))).toEqual(['/api/attendance/rules/me'])
    const reloaded = urls.filter(url => !url.includes('/rules/me'))
    expect(reloaded).toHaveLength(1)
    expect(reloaded[0]).toContain('/api/attendance/reports/requests?')
  })

  it('explains the account ID filter on a successful empty report', async () => {
    const fallback = vi.mocked(apiFetch).getMockImplementation()!
    vi.mocked(apiFetch).mockImplementation((input, init) =>
      String(input).includes('/attendance/records?') && String(input).includes('userId=1204')
        ? Promise.resolve(jsonResponse(200, { ok: true, data: { items: [], total: 0 } }))
        : fallback(input, init))
    app = createApp(AttendanceView, { mode: 'reports' })
    app.mount(container!)
    await flushUi()
    const input = container!.querySelector<HTMLInputElement>('#attendance-user-id')!
    input.value = '1204'
    input.dispatchEvent(new Event('input'))
    await flushUi()
    findButtonByText(container!, 'Reload report').click()
    await flushUi()
    expect(container!.textContent).toContain('Display names are not searched.')
  })

  it('clears stale report data and blocks export when the current user filter is forbidden', async () => {
    app = createApp(AttendanceView, { mode: 'reports' })
    app.mount(container!)
    await flushUi()

    expect(container?.querySelector('[data-report-kpi="records"]')?.textContent).toContain('3')
    expect(container?.querySelectorAll('[data-report-card="records"] tbody > tr')).toHaveLength(3)

    const userInput = container!.querySelector<HTMLInputElement>('#attendance-user-id')
    expect(userInput).toBeTruthy()
    userInput!.value = 'forbidden-user'
    userInput!.dispatchEvent(new Event('input'))
    await flushUi(3)

    expect(findButtonByText(container!, 'Export CSV').disabled).toBe(true)

    findButtonByText(container!, 'Reload report').click()
    await flushUi()

    const requestedUrls = vi.mocked(apiFetch).mock.calls.map(call => String(call[0]))
    expect(requestedUrls.some(url => url.includes('/api/attendance/summary?') && url.includes('userId=forbidden-user'))).toBe(true)
    expect(requestedUrls.some(url => url.includes('/api/attendance/export?') && url.includes('userId=forbidden-user'))).toBe(false)
    expect(container?.querySelector('[data-reports-state="unavailable"]')?.textContent).toContain('unavailable')
    expect(container?.querySelector('[data-reports-insight="snapshot"]')).toBeNull()
    expect(container?.querySelector('[data-reports-empty="trend"]')?.textContent).toContain('None yet')
    expect(container?.querySelector('[data-reports-empty="metrics"]')?.textContent).toContain('None yet')
    expect(container?.querySelector('[data-reports-insight="trend"] .attendance__summary-item')).toBeNull()
    expect(container?.querySelector('[data-report-card="request-report"]')?.textContent).toContain('No report data.')
    expect(container?.querySelector('[data-report-card="records"]')?.textContent).toContain('No records.')
    expect(container?.querySelectorAll('[data-report-card="records"] tbody > tr')).toHaveLength(0)
    expect(findButtonByText(container!, 'Export CSV').disabled).toBe(true)
    expect(container?.querySelector('.attendance__status-block')?.textContent).toContain('Access denied')
    expect(container?.querySelector('.attendance__status-block')?.textContent).toContain('Code: ACCESS')
  })


  it('S5: Export Excel reuses the server report CSV endpoint and is gated like CSV', async () => {
    app = createApp(AttendanceView, { mode: 'reports' })
    app.mount(container!)
    await flushUi()

    const xlsxBtn = container!.querySelector<HTMLButtonElement>('[data-testid="attendance-export-xlsx"]')
    expect(xlsxBtn, 'Export Excel button present').toBeTruthy()
    expect(xlsxBtn!.textContent).toContain('Excel')
    expect(xlsxBtn!.disabled).toBe(false)

    const before = vi.mocked(apiFetch).mock.calls.length
    xlsxBtn!.click()
    await flushUi(4)
    // reuses the SAME server export endpoint as CSV — no backend change
    const exportCalls = vi.mocked(apiFetch).mock.calls.slice(before).map(c => String(c[0]))
    const xlsxUrl = exportCalls.find(u => u.includes('/api/attendance/export?'))
    expect(xlsxUrl, 'Excel export hit /api/attendance/export').toBeTruthy()
    // threads the SAME header-mode as the CSV export (default 'label') — dropping
    // the header param from exportXlsx makes this go red.
    expect(xlsxUrl).toContain('header=label')

    // gated identically to CSV: a forbidden user filter disables both.
    const userInput = container!.querySelector<HTMLInputElement>('#attendance-user-id')
    userInput!.value = 'forbidden-user'
    userInput!.dispatchEvent(new Event('input'))
    await flushUi(3)
    expect(container!.querySelector<HTMLButtonElement>('[data-testid="attendance-export-xlsx"]')!.disabled).toBe(true)
  })

  it('explains the early-leave chip and keeps its number equal to the filtered rows for mixed early-leave records', async () => {
    window.localStorage.setItem(
      'metasheet_attendance_report_record_columns',
      '{"mode":"all","visibleCodes":[]}',
    )
    const items = [
      reportRecord('record-a', '2026-04-01', 'early_leave', 0, 20),
      reportRecord('record-b', '2026-04-02', 'adjusted', 0, 15),
      reportRecord('record-c', '2026-04-03', 'late_early', 10, 30),
    ]
    const reportFields = [
      { code: 'work_date', name: '日期', sortOrder: 1000 },
      { code: 'attendance_result', name: '考勤结果', sortOrder: 2000 },
      { code: 'early_leave_count', name: '早退次数', sortOrder: 3000 },
      { code: 'early_leave_duration', name: '早退', sortOrder: 4000 },
    ]
    const fallback = vi.mocked(apiFetch).getMockImplementation()!
    vi.mocked(apiFetch).mockImplementation(async (input, init) => {
      const url = typeof input === 'string' ? input : input.url
      if (url.includes('/api/attendance/records?')) {
        return jsonResponse(200, { ok: true, data: { items, total: 3, reportFields } })
      }
      return fallback(input, init)
    })
    app = createApp(AttendanceView, { mode: 'reports' })
    app.mount(container!)
    await flushUi()

    const earlyChip = container!.querySelector<HTMLButtonElement>('[data-report-kpi="early-leave"]')!
    expect(earlyChip.querySelector('strong')?.textContent?.trim()).toBe('1')
    expect(container!.querySelector('[data-report-kpi="flagged"] strong')?.textContent?.trim()).toBe('3')
    const note = container!.querySelector('[data-reports-kpi-note]')
    expect(note).toBeTruthy()
    expect(note!.textContent).toContain('on this page')
    expect(note!.textContent).toContain('final status')
    expect(note!.textContent).toContain('early-leave minutes')
    expect(earlyChip.title).toContain('final status')

    earlyChip.click()
    await flushUi(3)
    const filtered = recordDataRows(container!)
    expect(filtered).toHaveLength(Number(earlyChip.querySelector('strong')?.textContent?.trim()))
    expect(filtered).toHaveLength(1)
    expect(filtered[0]?.textContent).toContain('2026-04-01')
    expect(filtered[0]?.textContent).not.toContain('2026-04-02')
    expect(filtered[0]?.textContent).not.toContain('2026-04-03')
    expect(container!.querySelector('[data-report-card="records"] .attendance__records-summary')?.textContent)
      .toContain('1 of 3 on this page')

    findButtonByText(container!, 'Clear filters').click()
    await flushUi(3)
    const rows = recordDataRows(container!)
    expect(rows).toHaveLength(3)
    const rowFor = (date: string) => {
      const row = rows.find(item => item.textContent?.includes(date))
      expect(row, date).toBeTruthy()
      return row!
    }
    expect(recordCell(rowFor('2026-04-01'), 'Status')).toBe('Early leave')
    expect(recordCell(rowFor('2026-04-01'), 'Early leave count')).toBe('1')
    expect(recordCell(rowFor('2026-04-01'), 'Early leave')).toBe('20')
    expect(recordCell(rowFor('2026-04-02'), 'Status')).toBe('Adjusted')
    expect(recordCell(rowFor('2026-04-02'), 'Early leave count')).toBe('1')
    expect(recordCell(rowFor('2026-04-02'), 'Early leave')).toBe('15')
    expect(recordCell(rowFor('2026-04-03'), 'Status')).toBe('Late + Early')
    expect(recordCell(rowFor('2026-04-03'), 'Early leave count')).toBe('1')
    expect(recordCell(rowFor('2026-04-03'), 'Early leave')).toBe('30')
  })

  it('shows the early-leave chip note in Chinese', async () => {
    try {
      window.localStorage.setItem('metasheet_locale', 'zh-CN')
      useLocale().setLocale('zh-CN')
      app = createApp(AttendanceView, { mode: 'reports' })
      app.mount(container!)
      await flushUi()
      expect(container!.querySelector('[data-reports-kpi-note]')?.textContent?.trim()).toBe(
        '「异常」「早退」只统计本页记录，不是整段日期的汇总。「早退」只数最终状态为「早退」的记录，「已调整」「迟到+早退」的记录即使有早退分钟也不计入。表格的「早退」列是早退分钟，「早退次数」列有早退分钟就记一次。',
      )
    } finally {
      useLocale().setLocale('en')
    }
  })

  it('keeps the early-leave chip, the filtered rows and the page hint consistent across two pages', async () => {
    const page1 = Array.from({ length: 20 }, (_, index) => reportRecord(
      `page1-${index + 1}`,
      `2026-04-${String(index + 1).padStart(2, '0')}`,
      index < 2 ? 'early_leave' : 'normal',
      0,
      index < 2 ? 20 : 0,
    ))
    const page2 = [
      reportRecord('page2-early', '2026-04-21', 'early_leave', 0, 10),
      reportRecord('page2-adjusted', '2026-04-22', 'adjusted', 0, 15),
      reportRecord('page2-normal', '2026-04-23', 'normal', 0, 0),
    ]
    const fallback = vi.mocked(apiFetch).getMockImplementation()!
    vi.mocked(apiFetch).mockImplementation(async (input, init) => {
      const url = typeof input === 'string' ? input : input.url
      if (url.includes('/api/attendance/records?')) {
        const page = new URL(url, 'https://synthetic.invalid').searchParams.get('page')
        return jsonResponse(200, {
          ok: true,
          data: { items: page === '2' ? page2 : page1, total: 23 },
        })
      }
      return fallback(input, init)
    })
    app = createApp(AttendanceView, { mode: 'reports' })
    app.mount(container!)
    await flushUi()

    const earlyCount = () => container!.querySelector('[data-report-kpi="early-leave"] strong')?.textContent?.trim()
    const summary = () => container!.querySelector('[data-report-card="records"] .attendance__records-summary')?.textContent ?? ''
    const pagination = () => container!.querySelector('[data-report-card="records"] .attendance__pagination')!
    container!.querySelector<HTMLButtonElement>('[data-report-kpi="early-leave"]')!.click()
    await flushUi(3)

    expect(earlyCount()).toBe('2')
    expect(recordDataRows(container!)).toHaveLength(2)
    expect(summary()).toContain('2 of 20 on this page')
    expect(pagination().textContent).toContain('Page')
    expect(pagination().textContent).toContain('1 / 2')

    pagination().querySelectorAll('button')[1]!.click()
    await flushUi()

    expect(earlyCount()).toBe('1')
    expect(recordDataRows(container!)).toHaveLength(1)
    expect(recordDataRows(container!)[0]?.textContent).toContain('2026-04-21')
    expect(summary()).toContain('1 of 3 on this page')
    expect(pagination().textContent).toContain('2 / 2')
    expect(container!.querySelector('[data-reports-kpi-note]')).toBeTruthy()
  })
})
