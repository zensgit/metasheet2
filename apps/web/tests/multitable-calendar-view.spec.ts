import { afterEach, describe, expect, it, vi } from 'vitest'
import { createApp, effectScope, h, nextTick, ref } from 'vue'
import type { MetaField } from '../src/multitable/types'
import { resolveCalendarViewConfig } from '../src/multitable/utils/view-config'
import MetaCalendarView from '../src/multitable/components/MetaCalendarView.vue'
import MetaViewManager from '../src/multitable/components/MetaViewManager.vue'
import { useLocale } from '../src/composables/useLocale'
import { VIEW_SETTINGS_LOCKED_HINT, changeControl, isLockedWith, mountViewWithSettings } from './helpers/multitableViewSettingsHarness'
import { businessTodayKey, resetBusinessTimezone } from '../src/multitable/utils/business-timezone'
import { useCalendarHolidays } from '../src/multitable/composables/useCalendarHolidays'
import { useFormPickerSession } from '../src/multitable/composables/useFormPickerSession'
import * as calendarApi from '../src/services/attendance/effectiveCalendar'
import type { CalendarEffectiveItem, CalendarEffectiveResponse } from '../src/services/attendance/effectiveCalendar'
import { buildCalendarDayMarks, readCalendarEffectiveUserItems } from '../src/services/attendance/calendarDayMarks'

// Days relative to the day the calendar opens on — the business today (客户反馈 2026-09-24 #4c follow-up), never
// the browser's day (the old local-midnight + UTC-date form was also a day early on UTC+ hosts).
function isoDate(offsetDays = 0): string {
  const [year, month, day] = businessTodayKey().split('-').map(Number)
  return new Date(Date.UTC(year, month - 1, day + offsetDays)).toISOString().slice(0, 10)
}

describe('calendar field defaults', () => {
  const f = (id: string, type: MetaField['type']): MetaField => ({ id, name: id, type })

  it('uses the first dateTime or date after text and number', () => {
    const fields = [f('title', 'string'), f('amount', 'number'), f('when', 'dateTime'), f('until', 'date')]
    const resolved = resolveCalendarViewConfig(fields)
    expect(resolved.titleFieldId).toBe('title')
    expect(resolved.dateFieldId).toBe('when')
    expect(resolved.endDateFieldId).toBe('until')
  })

  it('uses column order even when date comes before date-time', () => {
    const date = f('day', 'date')
    const time = f('time', 'dateTime')
    expect(resolveCalendarViewConfig([date, time])).toMatchObject({ dateFieldId: 'day', endDateFieldId: 'time' })
  })

  it('accepts new settings after the parent saves a manual field choice', async () => {
    const fields = [f('Title', 'string'), f('Amount', 'number')]
    const viewConfig = ref<Record<string, unknown>>({})
    const container = document.createElement('div')
    const app = createApp({
      render: () => h(MetaCalendarView, {
        fields, rows: [], loading: false, viewConfig: viewConfig.value,
        onUpdateViewConfig: ({ config }: { config: Record<string, unknown> }) => { viewConfig.value = config },
      }),
    })
    app.mount(container)
    try {
      const picker = container.querySelector<HTMLSelectElement>('.meta-calendar__field-select')!
      picker.value = 'Title'
      picker.dispatchEvent(new Event('change'))
      await nextTick()
      expect(viewConfig.value).toMatchObject({ dateFieldId: 'Title', endDateFieldId: null })
      expect(container.querySelector('.meta-calendar__field-label strong')?.textContent).toBe('Title')

      viewConfig.value = { dateFieldId: 'Amount', defaultView: 'week' }
      await nextTick()
      expect(container.querySelector('.meta-calendar__field-label strong')?.textContent).toBe('Amount')
      expect(container.querySelector<HTMLSelectElement>('.meta-calendar__mode-select')?.value).toBe('week')
    } finally {
      app.unmount()
    }
  })

  it('uses the same defaults in view settings and keeps all manual options', async () => {
    const container = document.createElement('div')
    const fields = [f('title', 'string'), f('amount', 'number'), f('when', 'dateTime'), f('until', 'date')]
    const app = createApp(MetaViewManager, {
      visible: true, sheetId: 'sheet', activeViewId: 'calendar', fields,
      views: [{ id: 'calendar', sheetId: 'sheet', name: 'Calendar', type: 'calendar' }],
    })
    app.mount(container)
    try {
      await nextTick()
      container.querySelector<HTMLButtonElement>('.meta-view-mgr__action[title="Configure"]')!.click()
      await nextTick()
      const [start, end, title] = container.querySelectorAll<HTMLSelectElement>('.meta-view-mgr__config select')
      expect([start.value, end.value, title.value]).toEqual(['when', 'until', 'title'])
      for (const picker of [start, end]) {
        expect(Array.from(picker.options, option => option.value)).toEqual(['', 'title', 'amount', 'when', 'until'])
      }
    } finally {
      app.unmount()
    }
  })

  it('keeps a saved text id', () => {
    const fields = [f('title', 'string'), f('amount', 'number'), f('when', 'dateTime')]
    const resolved = resolveCalendarViewConfig(fields, { dateFieldId: 'title', endDateFieldId: 'amount' })
    expect(resolved.dateFieldId).toBe('title')
    expect(resolved.endDateFieldId).toBe('amount')
  })

  it('retains a saved start that is missing', () => {
    const fields = [f('title', 'string'), f('when', 'dateTime'), f('until', 'date')]
    const resolved = resolveCalendarViewConfig(fields, { dateFieldId: 'gone' })
    expect(resolved.dateFieldId).toBe('gone')
    expect(resolved.endDateFieldId).toBe('gone')
  })

  it('uses the start when no later date exists', () => {
    const fields = [f('early', 'date'), f('title', 'string'), f('late', 'dateTime')]
    const resolved = resolveCalendarViewConfig(fields, { dateFieldId: 'late', endDateFieldId: null })
    expect(resolved.dateFieldId).toBe('late')
    expect(resolved.endDateFieldId).toBe('late')
  })

  it('shows the manual choices when there is no date field', async () => {
    const fields = [f('Title', 'string'), f('Amount', 'number')]
    expect(resolveCalendarViewConfig(fields)).toMatchObject({
      dateFieldId: null, endDateFieldId: null, titleFieldId: 'Title',
    })
    const container = document.createElement('div')
    const app = createApp(MetaCalendarView, { fields, rows: [], loading: false })
    app.mount(container)
    try {
      await nextTick()
      const picker = container.querySelector<HTMLSelectElement>('.meta-calendar__field-select')
      expect(picker?.value).toBe('')
      expect(Array.from(picker!.options, option => option.value)).toEqual(['', 'Title', 'Amount'])
    } finally {
      app.unmount()
    }
  })
})

describe('MetaCalendarView', () => {
  afterEach(() => {
    useLocale().setLocale('en')
    vi.useRealTimers()
    document.body.innerHTML = ''
  })

  it('renders persisted default view and emits config changes when switching modes', async () => {
    const container = document.createElement('div')
    document.body.appendChild(container)
    const updateViewConfig = vi.fn()

    const app = createApp({
      render() {
        return h(MetaCalendarView, {
          rows: [
            {
              id: 'rec_1',
              version: 1,
              data: {
                fld_title: 'Pilot',
                fld_start: isoDate(0),
                fld_end: isoDate(1),
              },
            },
          ],
          fields: [
            { id: 'fld_title', name: 'Title', type: 'string' },
            { id: 'fld_start', name: 'Start', type: 'date' },
            { id: 'fld_end', name: 'End', type: 'date' },
          ],
          loading: false,
          canCreate: true,
          viewConfig: {
            dateFieldId: 'fld_start',
            endDateFieldId: 'fld_end',
            titleFieldId: 'fld_title',
            defaultView: 'week',
            weekStartsOn: 1,
          },
          onUpdateViewConfig: updateViewConfig,
        })
      },
    })

    app.mount(container)
    await nextTick()

    expect((container.querySelector('.meta-calendar__mode-select') as HTMLSelectElement).value).toBe('week')
    expect(container.querySelectorAll('.meta-calendar__cell').length).toBe(7)

    const modeSelect = container.querySelector('.meta-calendar__mode-select') as HTMLSelectElement
    modeSelect.value = 'day'
    modeSelect.dispatchEvent(new Event('change', { bubbles: true }))
    await nextTick()

    expect(updateViewConfig).toHaveBeenCalledWith({
      config: expect.objectContaining({
        dateFieldId: 'fld_start',
        endDateFieldId: 'fld_end',
        titleFieldId: 'fld_title',
        defaultView: 'day',
        weekStartsOn: 1,
      }),
    })
    expect(container.querySelector('.meta-calendar__day-view')).not.toBeNull()

    app.unmount()
    container.remove()
  })

  it('emits quick-create payload with start and end dates from the visible anchor day', async () => {
    const container = document.createElement('div')
    document.body.appendChild(container)
    const createSpy = vi.fn()

    const app = createApp({
      render() {
        return h(MetaCalendarView, {
          rows: [],
          fields: [
            { id: 'fld_title', name: 'Title', type: 'string' },
            { id: 'fld_start', name: 'Start', type: 'date' },
            { id: 'fld_end', name: 'End', type: 'date' },
          ],
          loading: false,
          canCreate: true,
          viewConfig: {
            dateFieldId: 'fld_start',
            endDateFieldId: 'fld_end',
            titleFieldId: 'fld_title',
            defaultView: 'day',
          },
          onCreateRecord: createSpy,
        })
      },
    })

    app.mount(container)
    await nextTick()

    const button = container.querySelector('.meta-calendar__create-btn') as HTMLButtonElement | null
    expect(button).not.toBeNull()
    button!.click()

    // 客户反馈 2026-09-24 #4c follow-up: the calendar opens on the BUSINESS today (Asia/Shanghai default), not
    // the browser's day — they differ for part of every day on a runner outside UTC+8.
    const expectedDate = businessTodayKey()
    expect(createSpy).toHaveBeenCalledWith({
      fld_start: expectedDate,
      fld_end: expectedDate,
    })

    app.unmount()
    container.remove()
  })

  it('renders shared lunar and holiday metadata in the multitable calendar grid', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-02-03T12:00:00Z'))

    const container = document.createElement('div')
    document.body.appendChild(container)
    const visibleRangeSpy = vi.fn()

    const app = createApp({
      render() {
        return h(MetaCalendarView, {
          rows: [
            {
              id: 'rec_1',
              version: 1,
              data: {
                fld_title: 'Contract renewal',
                fld_start: '2026-02-17',
              },
            },
          ],
          fields: [
            { id: 'fld_title', name: 'Title', type: 'string' },
            { id: 'fld_start', name: 'Start', type: 'date' },
          ],
          loading: false,
          calendarHolidays: [
            { id: 'holiday_spring', date: '2026-02-17', name: '春节', isWorkingDay: false },
            { id: 'working_sat', date: '2026-02-21', name: '调休', isWorkingDay: true },
          ],
          viewConfig: {
            dateFieldId: 'fld_start',
            titleFieldId: 'fld_title',
            defaultView: 'month',
            weekStartsOn: 0,
          },
          onVisibleRangeChange: visibleRangeSpy,
        })
      },
    })

    app.mount(container)
    await nextTick()

    expect(container.textContent).toContain('春节')
    expect(container.textContent).toContain('调休')
    expect(container.querySelector('.meta-calendar__lunar')?.textContent?.trim()).toBeTruthy()
    expect(visibleRangeSpy).toHaveBeenCalledWith({ from: '2026-02-01', to: '2026-03-14' })

    app.unmount()
    container.remove()
  })

  it('renders a calendar holiday sync notice when the workbench passes one', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-05-01T12:00:00Z'))

    const container = document.createElement('div')
    document.body.appendChild(container)

    const app = createApp({
      render() {
        return h(MetaCalendarView, {
          rows: [],
          fields: [
            { id: 'fld_title', name: 'Title', type: 'string' },
            { id: 'fld_start', name: 'Start', type: 'date' },
          ],
          loading: false,
          calendarHolidayNotice: 'No public holiday data is synced for this range.',
          viewConfig: {
            dateFieldId: 'fld_start',
            titleFieldId: 'fld_title',
            defaultView: 'month',
            weekStartsOn: 0,
          },
        })
      },
    })

    app.mount(container)
    await nextTick()

    const notice = container.querySelector('.meta-calendar__notice')
    expect(notice).not.toBeNull()
    expect(notice?.getAttribute('role')).toBe('status')
    expect(notice?.textContent).toContain('No public holiday data')

    app.unmount()
    container.remove()
  })

  // ===== Step 4 PR1: effective-calendar chip rendering =====
  // The 6 cases below pin the contract between Workbench (which maps API
  // items to CalendarEffectiveChip) and MetaCalendarView (which renders the
  // chip with tooltip + override/overlay markers). UI is scope C (minimal):
  //   - existing --working / --rest classes unchanged
  //   - calendar_policy override -> --overridden + title tooltip with chain
  //   - overlay present -> --with-overlay + overlay summary in tooltip
  //   - legacy chips (no effective/base/layers/overlays) keep working with no
  //     tooltip and no override marker (backward-compat for PR2 callers).
  function mountChipCalendar(holidays: any[]) {
    const container = document.createElement('div')
    document.body.appendChild(container)
    const app = createApp({
      render() {
        return h(MetaCalendarView, {
          rows: [],
          fields: [
            { id: 'fld_title', name: 'Title', type: 'string' },
            { id: 'fld_start', name: 'Start', type: 'date' },
          ],
          loading: false,
          calendarHolidays: holidays,
          viewConfig: {
            dateFieldId: 'fld_start',
            titleFieldId: 'fld_title',
            defaultView: 'month',
            weekStartsOn: 0,
          },
        })
      },
    })
    app.mount(container)
    return { app, container }
  }
  function findChipByText(container: HTMLElement, text: string): HTMLElement | null {
    return Array.from(container.querySelectorAll('.meta-calendar__holiday')).find(
      (el) => el.textContent?.trim() === text,
    ) as HTMLElement | null
  }
  function findChipContainingText(container: HTMLElement, text: string): HTMLElement | null {
    return Array.from(container.querySelectorAll('.meta-calendar__holiday')).find(
      (el) => el.textContent?.includes(text),
    ) as HTMLElement | null
  }

  it('§4-PR1 case 1: national base chip renders with tooltip naming effective.source=national, no override marker', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-10-02T00:00:00Z'))

    const { app, container } = mountChipCalendar([
      {
        id: 'h_nat',
        date: '2026-10-01',
        name: 'National Day',
        isWorkingDay: false,
        base: { isWorkingDay: false, source: 'national', name: 'National Day', holidayId: 'h_nat' },
        effective: { isWorkingDay: false, source: 'national', label: 'National Day' },
        layers: [{ kind: 'holiday', source: 'national', isWorkingDay: false, label: 'National Day' }],
        overlays: [],
      },
    ])
    await nextTick()

    const chip = findChipByText(container, 'National Day')
    expect(chip).not.toBeNull()
    expect(chip!.classList.contains('meta-calendar__holiday--rest')).toBe(true)
    expect(chip!.classList.contains('meta-calendar__holiday--overridden')).toBe(false)
    expect(chip!.classList.contains('meta-calendar__holiday--with-overlay')).toBe(false)
    expect(chip!.classList.contains('calendar-source--national')).toBe(true)
    const title = chip!.getAttribute('title') ?? ''
    expect(title).toContain('2026-10-01')
    expect(title).toContain('Statutory holiday')
    expect(title).toContain('Rest day')

    app.unmount()
    container.remove()
  })

  it('PR-B: generated holiday dayIndex=1 keeps the festival anchor visible plus the rest badge', async () => {
    useLocale().setLocale('zh-CN')
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-10-02T00:00:00Z'))

    const { app, container } = mountChipCalendar([
      {
        id: 'h_nat_cn',
        date: '2026-10-01',
        name: '国庆节-1',
        isWorkingDay: false,
        base: { isWorkingDay: false, source: 'national', name: '国庆节-1', holidayId: 'h_nat_cn', dayIndex: 1 },
        effective: { isWorkingDay: false, source: 'national', label: '国庆节-1' },
        layers: [{ kind: 'holiday', source: 'national', isWorkingDay: false, label: '国庆节-1' }],
        overlays: [],
      },
    ])
    await nextTick()

    const chip = findChipContainingText(container, '国庆节')
    expect(chip).not.toBeNull()
    expect(chip!.textContent).toContain('休')
    expect(chip!.textContent?.includes('国庆节-1')).toBe(false)
    expect(chip!.classList.contains('calendar-source--national')).toBe(true)

    app.unmount()
    container.remove()
  })

  it('PR-B: generated holiday continuation days show only the rest badge and keep raw holiday name in tooltip', async () => {
    useLocale().setLocale('zh-CN')
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-10-03T00:00:00Z'))

    const { app, container } = mountChipCalendar([
      {
        id: 'h_nat_cn_2',
        date: '2026-10-02',
        name: '国庆节 DAY2',
        isWorkingDay: false,
        base: { isWorkingDay: false, source: 'national', name: '国庆节 DAY2', holidayId: 'h_nat_cn_2', dayIndex: 2 },
        effective: { isWorkingDay: false, source: 'national', label: '国庆节 DAY2' },
        layers: [{ kind: 'holiday', source: 'national', isWorkingDay: false, label: '国庆节 DAY2' }],
        overlays: [],
      },
    ])
    await nextTick()

    const chip = findChipByText(container, '休')
    expect(chip).not.toBeNull()
    expect(chip!.getAttribute('title') ?? '').toContain('国庆节 DAY2')

    app.unmount()
    container.remove()
  })

  it('§4-PR1 case 2: org override on national gets --overridden + tooltip names both layers', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-10-06T00:00:00Z'))

    const { app, container } = mountChipCalendar([
      {
        id: 'pol_org_1',
        date: '2026-10-05',
        name: 'Org swap',
        isWorkingDay: true,
        base: { isWorkingDay: false, source: 'national', name: 'National Day', holidayId: 'h_nat_5' },
        effective: { isWorkingDay: true, source: 'org', label: 'Org swap', policyId: 'pol_org_1' },
        layers: [
          { kind: 'holiday', source: 'national', isWorkingDay: false, label: 'National Day' },
          { kind: 'calendar_policy', source: 'org', isWorkingDay: true, label: 'Org swap', refId: 'pol_org_1' },
        ],
        overlays: [],
      },
    ])
    await nextTick()

    const chip = findChipByText(container, 'Org swap')
    expect(chip).not.toBeNull()
    expect(chip!.classList.contains('meta-calendar__holiday--working')).toBe(true)
    expect(chip!.classList.contains('meta-calendar__holiday--overridden')).toBe(true)
    expect(chip!.classList.contains('calendar-source--company-policy')).toBe(true)
    const title = chip!.getAttribute('title') ?? ''
    expect(title).toContain('national:')
    expect(title).toContain('National Day')
    expect(title).toContain('org:')
    expect(title).toContain('Org swap')

    app.unmount()
    container.remove()
  })

  it('§4-PR1 case 3: group-source override marks --overridden with group layer in tooltip', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-10-06T00:00:00Z'))

    const { app, container } = mountChipCalendar([
      {
        id: 'pol_grp_1',
        date: '2026-10-05',
        name: 'Production rest',
        isWorkingDay: false,
        base: { isWorkingDay: true, source: 'rule' },
        effective: { isWorkingDay: false, source: 'group', label: 'Production rest', policyId: 'pol_grp_1' },
        layers: [
          { kind: 'base_rule', source: 'rule', isWorkingDay: true },
          { kind: 'calendar_policy', source: 'group', isWorkingDay: false, label: 'Production rest', refId: 'pol_grp_1' },
        ],
        overlays: [],
      },
    ])
    await nextTick()

    const chip = findChipByText(container, 'Production rest')
    expect(chip).not.toBeNull()
    expect(chip!.classList.contains('meta-calendar__holiday--rest')).toBe(true)
    expect(chip!.classList.contains('meta-calendar__holiday--overridden')).toBe(true)
    expect(chip!.classList.contains('calendar-source--company-policy')).toBe(true)
    const title = chip!.getAttribute('title') ?? ''
    expect(title).toContain('group:')

    app.unmount()
    container.remove()
  })

  it('§4-PR1 case 4: user-source override marks --overridden with user layer in tooltip', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-10-06T00:00:00Z'))

    const { app, container } = mountChipCalendar([
      {
        id: 'pol_usr_1',
        date: '2026-10-05',
        name: 'User confirm',
        isWorkingDay: true,
        base: { isWorkingDay: false, source: 'national', name: 'National Day', holidayId: 'h_5' },
        effective: { isWorkingDay: true, source: 'user', label: 'User confirm', policyId: 'pol_usr_1' },
        layers: [
          { kind: 'holiday', source: 'national', isWorkingDay: false, label: 'National Day' },
          { kind: 'calendar_policy', source: 'user', isWorkingDay: true, label: 'User confirm', refId: 'pol_usr_1' },
        ],
        overlays: [],
      },
    ])
    await nextTick()

    const chip = findChipByText(container, 'User confirm')
    expect(chip!.classList.contains('meta-calendar__holiday--overridden')).toBe(true)
    expect(chip!.classList.contains('calendar-source--company-policy')).toBe(true)
    const title = chip!.getAttribute('title') ?? ''
    expect(title).toContain('user:')
    expect(title).toContain('User confirm')

    app.unmount()
    container.remove()
  })

  it('§4-PR1 case 5: overlay-present chip gets --with-overlay class and overlay summary in tooltip', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-08-16T00:00:00Z'))

    const { app, container } = mountChipCalendar([
      {
        id: 'h_overlay_day',
        date: '2026-08-15',
        name: 'Leave + OT',
        isWorkingDay: false,
        base: { isWorkingDay: false, source: 'manual', name: 'Manual rest', holidayId: 'h_man_1' },
        effective: { isWorkingDay: false, source: 'manual', label: 'Leave + OT' },
        layers: [{ kind: 'holiday', source: 'manual', isWorkingDay: false, label: 'Manual rest' }],
        overlays: [
          { kind: 'personal_leave', source: 'attendance_requests', requestType: 'leave', minutes: 240, status: 'approved', refId: 'req_1' },
          { kind: 'overtime', source: 'attendance_requests', requestType: 'overtime', minutes: 180, status: 'approved', refId: 'req_2' },
        ],
      },
    ])
    await nextTick()

    const chip = findChipByText(container, 'Manual rest')
    expect(chip!.classList.contains('meta-calendar__holiday--with-overlay')).toBe(true)
    expect(chip!.classList.contains('calendar-source--company-policy')).toBe(true)
    const title = chip!.getAttribute('title') ?? ''
    expect(title).toContain('Overlays:')
    expect(title).toContain('Leave')
    expect(title).toContain('240m')
    expect(title).toContain('Overtime')
    expect(title).toContain('180m')

    app.unmount()
    container.remove()
  })

  it('§4-PR1 case 5b: overlay-only rule day renders the overlay label (not generic "Working day") and keeps --with-overlay', async () => {
    useLocale().setLocale('zh-CN')
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-08-16T00:00:00Z'))

    // Workbench maps via effectiveCalendarItemToChip which now falls back to
    // the first overlay's kind label when neither effective.label nor
    // base.name is set — typical scenario: plain Mon-Fri workday with an
    // approved leave request and no calendar_policy override.
    const { app, container } = mountChipCalendar([
      {
        id: '2026-08-15|rule|',
        date: '2026-08-15',
        name: 'Leave',
        isWorkingDay: true,
        base: { isWorkingDay: true, source: 'rule' },
        effective: { isWorkingDay: true, source: 'rule' },
        layers: [{ kind: 'base_rule', source: 'rule', isWorkingDay: true }],
        overlays: [
          { kind: 'personal_leave', source: 'attendance_requests', requestType: 'leave', minutes: 240, status: 'approved', refId: 'req_l' },
        ],
      },
    ])
    await nextTick()

    const chip = findChipContainingText(container, '假 4h')
    expect(chip).not.toBeNull()
    expect(chip!.classList.contains('meta-calendar__holiday--working')).toBe(true)
    expect(chip!.classList.contains('meta-calendar__holiday--overridden')).toBe(false)
    expect(chip!.classList.contains('meta-calendar__holiday--with-overlay')).toBe(true)
    expect(chip!.textContent).toContain('班')
    // No legacy overlay-derived chip.name or generic fallback should be shown.
    expect(chip!.textContent?.includes('Leave')).toBe(false)
    expect(chip!.textContent?.includes('Working day')).toBe(false)
    const title = chip!.getAttribute('title') ?? ''
    expect(title).toContain('请假')
    expect(title).toContain('240m')

    app.unmount()
    container.remove()
  })

  it('§4-PR1 case 6: legacy CalendarHoliday payload (no effective/layers) renders without tooltip or override marker (backward-compat for PR2)', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-02-18T00:00:00Z'))

    const { app, container } = mountChipCalendar([
      { id: 'legacy_1', date: '2026-02-17', name: 'Legacy spring', isWorkingDay: false },
    ])
    await nextTick()

    const chip = findChipByText(container, 'Legacy spring')
    expect(chip).not.toBeNull()
    expect(chip!.classList.contains('meta-calendar__holiday--rest')).toBe(true)
    expect(chip!.classList.contains('meta-calendar__holiday--overridden')).toBe(false)
    expect(chip!.classList.contains('meta-calendar__holiday--with-overlay')).toBe(false)
    // buildHolidayTooltip returns undefined for legacy payloads -> title attribute absent or empty
    const title = chip!.getAttribute('title')
    expect(title === null || title === '').toBe(true)

    app.unmount()
    container.remove()
  })

  it('localizes calendar view chrome while keeping event and holiday names raw', async () => {
    useLocale().setLocale('zh-CN')
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-02-03T12:00:00Z'))

    const container = document.createElement('div')
    document.body.appendChild(container)

    const app = createApp({
      render() {
        return h(MetaCalendarView, {
          rows: [
            {
              id: 'rec_1',
              version: 1,
              data: {
                fld_title: 'Contract renewal',
                fld_start: '2026-02-17',
              },
            },
          ],
          fields: [
            { id: 'fld_title', name: 'Title', type: 'string' },
            { id: 'fld_start', name: 'Start', type: 'date' },
          ],
          loading: false,
          canCreate: true,
          calendarHolidays: [
            { id: 'holiday_spring', date: '2026-02-17', name: '春节', isWorkingDay: false },
          ],
          viewConfig: {
            dateFieldId: 'fld_start',
            titleFieldId: 'fld_title',
            defaultView: 'month',
            weekStartsOn: 0,
          },
        })
      },
    })

    app.mount(container)
    await nextTick()

    expect(container.textContent).toContain('今天')
    expect(container.textContent).toContain('+ 添加记录')
    expect(container.textContent).toContain('视图')
    expect(container.textContent).toContain('更改')
    expect(container.textContent).toContain('春节')
    expect(container.textContent).toContain('Contract renewal')
    expect(container.querySelectorAll('[aria-label]')).toHaveLength(42)
    expect(container.querySelectorAll('[title]')).toHaveLength(0)
    expect(container.querySelectorAll('[placeholder]')).toHaveLength(0)
    expect(container.querySelector('.meta-calendar__cell')?.getAttribute('aria-label')).toContain('2026年')

    app.unmount()
  })

  // #6181 (the rule #6178 applies to `date` cells): a `date` field holding a stored INSTANT lands on the day it
  // falls on in the business timezone (Asia/Shanghai default) — `2026-09-17T16:00:00.000Z` is 09-18 00:00 there —
  // never the UTC day its first ten characters name (09-17); a day as written keeps its day. The start AND the end
  // field go through the same rule.
  it('#6181: a date field holding an instant lands on its business-timezone day; a day as written keeps its day', async () => {
    resetBusinessTimezone()
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-09-10T04:00:00.000Z'))

    const container = document.createElement('div')
    document.body.appendChild(container)

    const app = createApp({
      render() {
        return h(MetaCalendarView, {
          rows: [
            { id: 'rec_instant', version: 1, data: { fld_title: 'PLM refresh', fld_start: '2026-09-17T16:00:00.000Z' } },
            { id: 'rec_written', version: 1, data: { fld_title: 'Written day', fld_start: '2026-09-18' } },
            {
              id: 'rec_span',
              version: 1,
              data: { fld_title: 'Instant span', fld_start: '2026-09-20T16:00:00.000Z', fld_end: '2026-09-22T16:00:00.000Z' },
            },
          ],
          fields: [
            { id: 'fld_title', name: 'Title', type: 'string' },
            { id: 'fld_start', name: 'Start', type: 'date' },
            { id: 'fld_end', name: 'End', type: 'date' },
          ],
          loading: false,
          viewConfig: {
            dateFieldId: 'fld_start',
            endDateFieldId: 'fld_end',
            titleFieldId: 'fld_title',
            defaultView: 'month',
            weekStartsOn: 0,
          },
        })
      },
    })

    app.mount(container)
    await nextTick()

    const daysOf = (title: string) => Array.from(container.querySelectorAll('.meta-calendar__cell'))
      .filter((cell) => !cell.classList.contains('meta-calendar__cell--outside'))
      .filter((cell) => Array.from(cell.querySelectorAll('.meta-calendar__event')).some((el) => (el.textContent ?? '').includes(title)))
      .map((cell) => cell.querySelector('.meta-calendar__day-num')?.textContent?.trim())

    expect(daysOf('PLM refresh')).toEqual(['18']) // UTC day (old first-ten-characters bucketing): 17
    expect(daysOf('Written day')).toEqual(['18']) // a day as written keeps its day
    expect(daysOf('Instant span')).toEqual(['21', '22', '23']) // UTC days would be 20-22

    app.unmount()
    container.remove()
  })
})

// Owner decision 2026-12-24 follow-up: the settings a view component edits in place are the view's SHARED settings.
describe('MetaCalendarView: in-place settings belong to one view and to a write that was accepted', () => {
  const fields: MetaField[] = [
    { id: 'title', name: 'Title', type: 'string' },
    { id: 'when', name: 'When', type: 'date' },
    { id: 'until', name: 'Until', type: 'date' },
  ]
  const base = { rows: [], fields, loading: false }
  const config = (dateFieldId: string, defaultView: string) => ({
    dateFieldId, endDateFieldId: dateFieldId === 'when' ? 'until' : 'when', titleFieldId: 'title', defaultView, weekStartsOn: 0,
  })
  const modeSelect = (root: HTMLElement) => root.querySelector('.meta-calendar__mode-select') as HTMLSelectElement
  const changeButton = (root: HTMLElement) => root.querySelector('.meta-calendar__change-btn') as HTMLButtonElement
  const modeOf = (root: HTMLElement) => root.querySelector('.meta-calendar__grid--month') ? 'month'
    : root.querySelector('.meta-calendar__grid--week') ? 'week' : 'day'
  const dateFieldOf = (root: HTMLElement) => root.querySelector('.meta-calendar__field-label strong')?.textContent

  afterEach(() => { document.body.innerHTML = '' })

  it.each([[false, 1], [true, 0]])('a drag in progress when the settings are reset (refused: %s) writes %i change', async (refused, writes) => {
    const onPatchCell = vi.fn()
    const rows = [{ id: 'rec_1', version: 1, data: { title: 'Pilot', when: businessTodayKey() } }]
    const view = mountViewWithSettings(MetaCalendarView, { ...base, rows, canEdit: true, onPatchCell }, { viewConfig: { ...config('when', 'month'), endDateFieldId: null } })
    await nextTick()
    const event = view.container.querySelector('.meta-calendar__event')!
    event.dispatchEvent(new Event('dragstart', { bubbles: true }))
    if (refused) view.state.viewConfigRefusals += 1
    await nextTick()
    Array.from(view.container.querySelectorAll('.meta-calendar__cell:not(.meta-calendar__cell--outside)'))
      .find((cell) => !cell.querySelector('.meta-calendar__event'))!.dispatchEvent(new Event('drop', { bubbles: true }))
    expect(onPatchCell).toHaveBeenCalledTimes(writes)
    view.unmount()
  })

  it('locked member: the date field cannot be changed (hint); month / week / day is a local choice that is never sent', async () => {
    const view = mountViewWithSettings(MetaCalendarView, base, { viewConfig: config('when', 'month'), viewSettingsLockedHint: VIEW_SETTINGS_LOCKED_HINT })
    await nextTick()
    expect(isLockedWith(changeButton(view.container), VIEW_SETTINGS_LOCKED_HINT)).toBe(true)
    changeButton(view.container).click()
    expect(modeSelect(view.container).disabled).toBe(false)
    await changeControl(modeSelect(view.container), 'week')
    expect(view.emitted).toEqual([])
    expect(dateFieldOf(view.container)).toBe('When')
    expect(modeOf(view.container)).toBe('week')
    // A reload hands the same stored config again: the local mode stays for this view, and is gone with the view.
    view.state.viewConfig = config('when', 'month')
    await nextTick()
    expect(modeOf(view.container)).toBe('week')
    view.state.viewId = 'view_b'
    await nextTick()
    expect(modeOf(view.container)).toBe('month')
    view.unmount()
  })

  it('locked member without a stored date field: the field picker is disabled under the hint', async () => {
    const view = mountViewWithSettings(MetaCalendarView, { ...base, fields: [fields[0]] }, { viewSettingsLockedHint: VIEW_SETTINGS_LOCKED_HINT })
    await nextTick()
    const picker = view.container.querySelector('.meta-calendar__field-select') as HTMLSelectElement
    expect(isLockedWith(picker, VIEW_SETTINGS_LOCKED_HINT)).toBe(true)
    expect(view.container.querySelector('.meta-calendar__picker p')?.textContent).toBe(VIEW_SETTINGS_LOCKED_HINT)
    await changeControl(picker, '')
    expect(view.emitted).toEqual([])
    view.unmount()
  })

  it('a refused write shows the stored settings again; the next view shows and saves its OWN settings', async () => {
    const view = mountViewWithSettings(MetaCalendarView, base, { viewConfig: config('when', 'month') })
    await nextTick()
    expect(changeButton(view.container).disabled).toBe(false)
    expect(changeButton(view.container).hasAttribute('title')).toBe(false)
    await changeControl(modeSelect(view.container), 'week')
    expect(view.emitted).toEqual([{ config: config('when', 'week') }])
    expect(modeOf(view.container)).toBe('week')
    view.state.viewConfigRefusals += 1
    await nextTick()
    expect(modeOf(view.container)).toBe('month')

    await changeControl(modeSelect(view.container), 'week') // refused again, not reported yet
    view.state.viewId = 'view_b'
    view.state.viewConfig = config('until', 'day')
    await nextTick()
    expect(dateFieldOf(view.container)).toBe('Until')
    expect(modeOf(view.container)).toBe('day')
    await changeControl(modeSelect(view.container), 'month')
    expect(view.emitted[2]).toEqual({ config: config('until', 'month') })
    view.unmount()
  })
})

describe('workbench calendar day marks', () => {
  function calendarSource() {
    return {
      read: calendarApi.fetchEffectiveCalendar,
      project: calendarApi.projectCalendarHolidays,
    }
  }

  function item(
    date: string,
    source: CalendarEffectiveItem['base']['source'],
    isWorkingDay: boolean,
    layers: CalendarEffectiveItem['layers'] = [],
    overlays: CalendarEffectiveItem['overlays'] = [],
  ): CalendarEffectiveItem {
    return {
      date,
      base: { source, isWorkingDay, name: 'private base note' },
      effective: { source, isWorkingDay, label: 'private effective note' },
      layers,
      overlays,
    }
  }

  const visible = { from: '2026-10-01', to: '2026-10-31' }
  const october: CalendarEffectiveResponse = {
    mode: 'userId', ...visible, timezone: null, items: [item(visible.from, 'national', false)],
  }

  it('shares one range read and drops a late result after same-token permission loss', async () => {
    const scope = effectScope()
    const user = ref<string | null>(null)
    const read = vi.spyOn(calendarApi, 'fetchEffectiveCalendar').mockResolvedValue(october)
    try {
      const loader = scope.run(() => useCalendarHolidays(user, () => true, calendarSource()))!
      await loader.load(visible)
      expect(read).not.toHaveBeenCalled()
      user.value = 'viewer'
      await vi.waitFor(() => expect(loader.state.value).toBe('ready'))
      await loader.load(visible)
      expect(read.mock.calls).toEqual([[{ ...visible, userId: 'viewer', suppressUnauthorizedRedirect: true }]])
      expect([...loader.calendarDayMarks.value]).toEqual([[visible.from, 'rest']])
      expect(loader.calendarHolidays.value).toHaveLength(1)

      window.dispatchEvent(new StorageEvent('storage', { key: 'user_permissions' }))
      expect(loader.calendarDayMarks.value.size).toBe(0)
      expect(loader.calendarHolidays.value).toEqual([])
      expect(read).toHaveBeenCalledTimes(1)

      const pending = loader.load(visible)
      window.dispatchEvent(new StorageEvent('storage', { key: 'user_roles' }))
      await pending
      expect(loader.calendarDayMarks.value.size).toBe(0)
      expect(loader.calendarHolidays.value).toEqual([])
      expect(read).toHaveBeenCalledTimes(2)

      read.mockRejectedValueOnce(new Error('FORBIDDEN'))
      await loader.load(visible)
      expect(loader.state.value).toBe('error')
      expect(loader.calendarDayMarks.value.size).toBe(0)
      await loader.load(visible)
      expect(loader.calendarDayMarks.value.size).toBe(1)
      expect(read).toHaveBeenCalledTimes(4)
    } finally {
      scope.stop()
      read.mockRestore()
    }
  })

  it('hides loaded marks and holiday chips on read immediately after silent session loss', async () => {
    const scope = effectScope()
    let owned = true
    const read = vi.spyOn(calendarApi, 'fetchEffectiveCalendar').mockResolvedValue(october)
    try {
      const loader = scope.run(() => useCalendarHolidays(ref('viewer'), () => owned, calendarSource()))!
      await loader.load(visible)
      expect(loader.calendarDayMarks.value.size).toBe(1)
      expect(loader.calendarHolidays.value).toHaveLength(1)

      owned = false
      expect(loader.calendarDayMarks.value.size).toBe(0)
      expect(loader.calendarHolidays.value).toEqual([])
      expect(read).toHaveBeenCalledTimes(1)
    } finally {
      scope.stop()
      read.mockRestore()
    }
  })

  it('ignores an earlier month and rejects a late response after a silent owner change', async () => {
    const scope = effectScope()
    let owned = true
    let finish!: (value: CalendarEffectiveResponse) => void
    const read = vi.spyOn(calendarApi, 'fetchEffectiveCalendar')
      .mockImplementationOnce(() => new Promise<CalendarEffectiveResponse>((resolve) => { finish = resolve }))
      .mockResolvedValue(october)
    try {
      const loader = scope.run(() => useCalendarHolidays(ref('viewer'), () => owned, calendarSource()))!
      const september = { from: '2026-09-01', to: '2026-09-30' }
      const previous = loader.load(september)
      await loader.load(visible)
      finish({ ...october, ...september, items: [item(september.from, 'manual', true)] })
      await previous
      expect([...loader.calendarDayMarks.value]).toEqual([[visible.from, 'rest']])
      expect(loader.calendarHolidays.value.map(chip => chip.date)).toEqual([visible.from])
      loader.retire()
      await loader.load(visible)
      expect(loader.calendarDayMarks.value.size).toBe(0)
      expect(read).toHaveBeenCalledTimes(2)
      const second = scope.run(() => useCalendarHolidays(ref('next'), () => owned, calendarSource()))!
      const pending = second.load(visible)
      owned = false
      await pending
      expect(second.calendarHolidays.value).toEqual([])
      expect(second.calendarDayMarks.value.size).toBe(0)
      expect(read).toHaveBeenCalledTimes(3)
    } finally {
      scope.stop()
      read.mockRestore()
    }
  })

  it('checks the tenant before a cache hit and does not reuse the old viewer after switching back', async () => {
    const scope = effectScope()
    const saved = localStorage.getItem('tenantId')
    const read = vi.spyOn(calendarApi, 'fetchEffectiveCalendar').mockResolvedValue(october)
    try {
      localStorage.setItem('tenantId', 'org-a')
      const loader = scope.run(() => {
        const sessions = useFormPickerSession(() => {})
        const owner = sessions.capture()
        return useCalendarHolidays(ref('viewer'), () => !!owner && sessions.holds(owner), calendarSource())
      })!
      await loader.load(visible)
      expect(loader.calendarDayMarks.value.size).toBe(1)
      localStorage.setItem('tenantId', 'org-b')
      await loader.load(visible)
      expect(loader.calendarDayMarks.value.size).toBe(0)
      expect(loader.calendarHolidays.value).toEqual([])
      localStorage.setItem('tenantId', 'org-a')
      await loader.load({ ...visible, to: '2026-11-01' })
      expect(read).toHaveBeenCalledTimes(1)
    } finally {
      scope.stop()
      read.mockRestore()
      if (saved === null) localStorage.removeItem('tenantId')
      else localStorage.setItem('tenantId', saved)
    }
  })

  it('uses only in-range holiday or policy sources and the effective working state', () => {
    const policyDay = item('2026-10-03', 'rule', true, [
      { kind: 'calendar_policy', source: 'user', isWorkingDay: true, label: 'private policy note' },
    ])
    policyDay.base.isWorkingDay = false
    const marks = buildCalendarDayMarks([
      item('2026-10-01', 'national', false),
      item('2026-10-02', 'manual', true),
      policyDay,
      item('2026-10-04', 'rule', false),
      item('2026-10-05', 'rule', false, [], [
        { kind: 'personal_leave', source: 'attendance_requests', label: 'private leave note' },
      ]),
      item('2026-10-06', 'rule', true, [], [
        { kind: 'overtime', source: 'attendance_requests', label: 'private overtime note' },
      ]),
      item('2026-10-07T00:00:00', 'national', false),
      item('2026-02-30', 'national', false),
      item('2026-09-30', 'national', false),
      item('2026-11-01', 'national', false),
    ], '2026-10-01', '2026-10-31')
    expect([...marks]).toEqual([
      ['2026-10-01', 'rest'],
      ['2026-10-02', 'work'],
      ['2026-10-03', 'work'],
    ])
    expect(JSON.stringify([...marks])).not.toContain('private')
  })

  it('rejects a response for another mode or range', () => {
    const response = (overrides: Partial<CalendarEffectiveResponse> = {}): CalendarEffectiveResponse => ({
      mode: 'userId',
      from: '2026-10-01',
      to: '2026-10-31',
      timezone: null,
      items: [item('2026-10-01', 'national', false)],
      ...overrides,
    })
    expect(readCalendarEffectiveUserItems(response(), '2026-10-01', '2026-10-31')).toHaveLength(1)
    expect(readCalendarEffectiveUserItems(response({ mode: 'orgOnly' }), '2026-10-01', '2026-10-31')).toBeNull()
    expect(readCalendarEffectiveUserItems(response({ from: '2026-10-02' }), '2026-10-01', '2026-10-31')).toBeNull()
    expect(readCalendarEffectiveUserItems(response({ to: '2026-10-30' }), '2026-10-01', '2026-10-31')).toBeNull()
  })

  it('rejects non-boolean working states and malformed layers', () => {
    const invalidEffective = item('2026-10-01', 'national', false)
    invalidEffective.effective.isWorkingDay = 'false' as unknown as boolean
    const invalidBase = item('2026-10-02', 'manual', true)
    invalidBase.base.isWorkingDay = 'true' as unknown as boolean
    const invalidPolicy = item('2026-10-03', 'rule', false)
    invalidPolicy.layers = [{
      kind: 'calendar_policy', source: 'user', isWorkingDay: 'false',
    }] as unknown as CalendarEffectiveItem['layers']
    const invalidHolidayLayers = item('2026-10-04', 'national', false, [
      { kind: 'holiday', source: 'national', isWorkingDay: false },
      { kind: 'calendar_policy', source: 'national', isWorkingDay: false },
    ])
    expect(buildCalendarDayMarks([
      invalidEffective,
      invalidBase,
      invalidPolicy,
      invalidHolidayLayers,
    ], '2026-10-01', '2026-10-31').size).toBe(0)
  })

  it('rejects invalid or reversed ranges', () => {
    const items = [item('2026-10-01', 'national', false)]
    expect(buildCalendarDayMarks(items, '20261001', '2026-10-31').size).toBe(0)
    expect(buildCalendarDayMarks(items, '2026-10-31', '2026-10-01').size).toBe(0)
  })
})
