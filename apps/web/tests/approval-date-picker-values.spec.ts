/**
 * Test report 2026-10-08, item T4a (and the adjacent E1): what ApprovalNewView submits for
 * `datetime` and `date` fields, now through the frozen D1 pickers (MsDatePicker /
 * ApprovalDateTimeInput) instead of Element Plus panels.
 *
 * approvalNewView.spec.ts replaces `element-plus` wholesale, so this file mounts the real view
 * with the real Element Plus plugin (only ElMessage is replaced) and drives the real D1 calendar.
 * The calendar stays closed until its button is clicked.
 *
 * Wall clock: `Date` is faked to a fixed local instant with NON-ZERO seconds and milliseconds before
 * the view mounts, because the datetime default time is read once, at setup. Only `Date` is faked;
 * timers stay real.
 */
import { spawnSync } from 'node:child_process'
import { resolve } from 'node:path'
import ElementPlus from 'element-plus'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createApp, defineComponent, h, nextTick, ref, type App as VueApp } from 'vue'
import { loadFormDraftServer } from '../src/approvals/serverFormDraft'
import { useLocale } from '../src/composables/useLocale'
import type { FormField, FormSchema } from '../src/types/approval'
import { mockPendingApproval, mockPublishedTemplate } from './helpers/approval-test-fixtures'

// A real ElMessage toast mounts into document.body and closes itself on a timer that can fire after
// this file's jsdom is torn down (same flake and fix as approval-detail-record-table.spec.ts); no
// test here asserts on a toast, so only ElMessage is replaced and every other export stays real.
vi.mock('element-plus', async () => {
  const actual = await vi.importActual<typeof import('element-plus')>('element-plus')
  return {
    ...actual,
    ElMessage: Object.assign(vi.fn(), {
      success: vi.fn(),
      warning: vi.fn(),
      error: vi.fn(),
      info: vi.fn(),
      closeAll: vi.fn(),
    }),
  }
})

const { saveFormDraftServerSpy, clearDraftSpy, pushSpy, routeParams } = vi.hoisted(() => ({
  pushSpy: vi.fn().mockResolvedValue(undefined),
  saveFormDraftServerSpy: vi.fn(async (..._args: unknown[]): Promise<void> => {}),
  clearDraftSpy: vi.fn(async (_id: string) => undefined),
  routeParams: { templateId: 'tpl_dates' },
}))

vi.mock('vue-router', async () => {
  const actual = await vi.importActual<typeof import('vue-router')>('vue-router')
  return {
    ...actual,
    useRouter: () => ({ push: pushSpy, back: vi.fn() }),
    useRoute: () => ({ params: routeParams, query: {}, path: '/approvals/new/tpl_dates', meta: {} }),
  }
})

vi.mock('../src/approvals/permissions', () => ({
  useApprovalPermissions: () => ({ canWrite: { value: true } }),
}))

vi.mock('../src/composables/useAuth', () => ({
  useAuth: () => ({
    getCurrentUser: () => ({ id: 'user_1' }),
    getCurrentUserId: vi.fn().mockResolvedValue('user_1'),
  }),
}))

vi.mock('../src/stores/featureFlags', () => ({
  useFeatureFlags: () => ({
    features: {
      get value() {
        return {
          attendance: false,
          workflow: false,
          attendanceAdmin: false,
          attendanceImport: false,
          plm: false,
          approvalMobile: false,
          approvalAttachments: false,
          mode: 'platform',
        }
      },
    },
  }),
}))

vi.mock('../src/approvals/serverFormDraft', () => ({
  loadFormDraftServer: vi.fn(async () => null),
  saveFormDraftServer: (...args: unknown[]) => saveFormDraftServerSpy(...args),
  clearFormDraftServer: clearDraftSpy,
  listFormDraftsServer: vi.fn(async () => []),
}))

const mockActiveTemplate = ref<any>(null)
vi.mock('../src/approvals/templateStore', () => ({
  useApprovalTemplateStore: () => ({
    get activeTemplate() { return mockActiveTemplate.value },
    get loading() { return false },
    get error() { return null },
    set error(_v: unknown) { /* noop */ },
    loadTemplate: vi.fn().mockResolvedValue(undefined),
  }),
}))

const submitApprovalSpy = vi.fn()
vi.mock('../src/approvals/store', () => ({
  useApprovalStore: () => ({
    get loading() { return false },
    get error() { return null },
    set error(_v: unknown) { /* noop */ },
    submitApproval: submitApprovalSpy,
  }),
}))

const previewApprovalRouteSpy = vi.fn(async (..._args: unknown[]) => ({ route: [], truncated: false }))
vi.mock('../src/approvals/api', () => ({
  previewApprovalRoute: (...args: unknown[]) => previewApprovalRouteSpy(...args),
  searchApprovalDirectoryUsers: vi.fn(async () => []),
  getApproval: vi.fn(),
}))

// 2026-10-08 (a Thursday) 14:23:37.456 local time. The seconds and milliseconds are deliberately not
// zero: the fix stores the default time truncated to the minute, and only a non-zero wall clock can
// show that.
const FROZEN_NOW = new Date(2026, 9, 8, 14, 23, 37, 456)

async function flushUi(cycles = 6): Promise<void> {
  for (let i = 0; i < cycles; i += 1) {
    await Promise.resolve()
    await nextTick()
  }
}

function topLevelSchema(datetimeOverrides: Partial<FormField> = {}): FormSchema {
  return {
    fields: [
      { id: 'fld_date', type: 'date', label: '出发日期' } as FormField,
      { id: 'fld_dt', type: 'datetime', label: '日期时间', ...datetimeOverrides } as FormField,
    ],
  }
}

function detailSchema(): FormSchema {
  return {
    fields: [
      {
        id: 'items',
        type: 'detail',
        label: '行程明细',
        columns: [
          { id: 'day', type: 'date', label: '日期' },
          { id: 'at', type: 'datetime', label: '到达时间' },
        ],
      } as FormField,
    ],
  }
}

/** Pure-date pickers, excluding the date half of a datetime group. */
function dateOnlyRoots(): HTMLElement[] {
  return Array.from(document.querySelectorAll<HTMLElement>('[data-ms-date]'))
    .filter((node) => !node.closest('.ms-date-time-picker'))
}

function dateTimeRoots(): HTMLElement[] {
  return Array.from(document.querySelectorAll<HTMLElement>('.ms-date-time-picker'))
}

/** Opens the D1 calendar in `scope` and chooses `iso` (the panel opens on the frozen month). */
async function pickIso(scope: ParentNode, iso: string): Promise<void> {
  const button = scope.querySelector<HTMLButtonElement>('[data-ms-date-button]')
  expect(button, 'calendar button').toBeTruthy()
  button!.click()
  await flushUi()
  const day = scope.querySelector<HTMLElement>(`[data-date="${iso}"]`)
  expect(day, `no calendar cell for ${iso}`).toBeTruthy()
  day!.click()
  await flushUi()
}

/** Types into the D1 time box and commits it. */
async function typeClock(scope: ParentNode, text: string): Promise<void> {
  const timeInput = scope.querySelector<HTMLInputElement>('.ms-time-picker input')
  expect(timeInput, 'time input').toBeTruthy()
  timeInput!.value = text
  timeInput!.dispatchEvent(new Event('input', { bubbles: true }))
  timeInput!.dispatchEvent(new Event('change', { bubbles: true }))
  await flushUi()
}

beforeEach(() => {
  useLocale().setLocale('zh-CN')
})

describe('ApprovalNewView — real date/datetime pickers (test report 2026-10-08 T4a / E1)', () => {
  let app: VueApp<Element> | null = null
  let container: HTMLDivElement | null = null

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(FROZEN_NOW)
    submitApprovalSpy.mockReset()
    submitApprovalSpy.mockResolvedValue(mockPendingApproval({ id: 'apv_dates_1' }))
    previewApprovalRouteSpy.mockClear()
    container = document.createElement('div')
    document.body.appendChild(container)
  })

  afterEach(() => {
    if (app) app.unmount()
    if (container) container.remove()
    app = null
    container = null
    routeParams.templateId = 'tpl_dates'
    vi.useRealTimers()
    vi.clearAllMocks()
    vi.mocked(loadFormDraftServer).mockReset()
    vi.mocked(loadFormDraftServer).mockResolvedValue(null)
    saveFormDraftServerSpy.mockReset()
    saveFormDraftServerSpy.mockResolvedValue(undefined)
  })

  async function mountView(formSchema: FormSchema): Promise<void> {
    mockActiveTemplate.value = mockPublishedTemplate({ id: 'tpl_dates', formSchema })
    const { default: ApprovalNewView } = await import('../src/views/approval/ApprovalNewView.vue')
    const Host = defineComponent({ setup: () => () => h(ApprovalNewView as any) })
    app = createApp(Host)
    app.use(ElementPlus)
    app.mount(container!)
    await flushUi(10)
  }

  async function clickSubmit(): Promise<void> {
    const button = Array.from(container!.querySelectorAll('button')).find((b) => b.textContent?.includes('提交审批'))
    expect(button).toBeTruthy()
    button!.click()
    await flushUi(10)
  }

  async function submit(): Promise<Record<string, unknown>> {
    await clickSubmit()
    expect(submitApprovalSpy).toHaveBeenCalledTimes(1)
    return (submitApprovalSpy.mock.calls[0][0] as { formData: Record<string, unknown> }).formData
  }

  function formItem(fieldLabel: string): HTMLElement {
    const item = Array.from(container!.querySelectorAll<HTMLElement>('.el-form-item'))
      .find((el) => el.querySelector('.el-form-item__label')?.textContent?.includes(fieldLabel))
    expect(item, `no form item labelled ${fieldLabel}`).toBeTruthy()
    return item!
  }

  function editorInput(fieldLabel: string): HTMLInputElement {
    const input = formItem(fieldLabel).querySelector<HTMLInputElement>('[data-ms-date] input')
    expect(input).toBeTruthy()
    return input!
  }

  function timeInput(fieldLabel: string): HTMLInputElement {
    const input = formItem(fieldLabel).querySelector<HTMLInputElement>('.ms-time-picker input')
    expect(input).toBeTruthy()
    return input!
  }

  it('datetime: picking only a calendar day carries the default time (form-open time, truncated to the minute), never 00:00', async () => {
    await mountView(topLevelSchema())
    const groups = dateTimeRoots()
    expect(groups).toHaveLength(1)

    await pickIso(groups[0], '2026-10-15')
    const formData = await submit()

    const value = formData.fld_dt
    expect(value).toBeInstanceOf(Date)
    const picked = value as Date
    expect([picked.getFullYear(), picked.getMonth(), picked.getDate()]).toEqual([2026, 9, 15])
    // The tester's symptom was exactly this pair reading 0/0.
    expect([picked.getHours(), picked.getMinutes(), picked.getSeconds(), picked.getMilliseconds()]).toEqual([14, 23, 0, 0])
    // The stored format is unchanged: a Date, i.e. a UTC ISO instant on the wire.
    expect(JSON.parse(JSON.stringify(formData)).fld_dt).toBe(new Date(2026, 9, 15, 14, 23, 0, 0).toISOString())
  })

  it('datetime: the input shows minute granularity (YYYY-MM-DD HH:mm), the granularity the default time is stored at', async () => {
    await mountView(topLevelSchema())
    await pickIso(dateTimeRoots()[0], '2026-10-15')
    expect(`${editorInput('日期时间').value} ${timeInput('日期时间').value}`).toBe('2026-10-15 14:23')
  })

  it('datetime: a time typed as HH:mm in the time box is kept (it was silently dropped before)', async () => {
    await mountView(topLevelSchema())
    const group = dateTimeRoots()[0]
    await pickIso(group, '2026-10-15')
    await typeClock(group, '10:30')
    const formData = await submit()

    const picked = formData.fld_dt as Date
    expect(picked).toBeInstanceOf(Date)
    expect([picked.getDate(), picked.getHours(), picked.getMinutes()]).toEqual([15, 10, 30])
  })

  it('datetime: the empty input asks for a date AND a time; an author-written placeholder still wins', async () => {
    await mountView(topLevelSchema())
    expect(editorInput('日期时间').getAttribute('placeholder')).toBe('请选择日期和时间')
    // The date-only field keeps its own placeholder.
    expect(editorInput('出发日期').getAttribute('placeholder')).toBe('请选择出发日期')

    app!.unmount()
    app = null
    await mountView(topLevelSchema({ placeholder: '请填写航班起飞时间' }))
    expect(editorInput('日期时间').getAttribute('placeholder')).toBe('请填写航班起飞时间')
  })

  it('date (E1): the picker submits the strict YYYY-MM-DD calendar string the server validates, not a Date instant', async () => {
    await mountView(topLevelSchema())
    const dates = dateOnlyRoots()
    expect(dates).toHaveLength(1)

    await pickIso(dates[0], '2026-10-15')
    const formData = await submit()

    expect(formData.fld_date).toBe('2026-10-15')
    expect(JSON.parse(JSON.stringify(formData)).fld_date).toBe('2026-10-15')
  })

  it('明细 cells: a date cell submits YYYY-MM-DD and a datetime cell carries the default time', async () => {
    await mountView(detailSchema())
    const addRow = Array.from(container!.querySelectorAll('button')).find((b) => b.textContent?.includes('添加一行'))
    expect(addRow).toBeTruthy()
    addRow!.click()
    await flushUi(10)

    // ElTableColumn also renders its cell slot once against an EMPTY placeholder row inside the
    // table's hidden column registry, so every cell editor exists twice; the placeholder copies
    // mount with the table, the real row's copies mount when the row is added — i.e. last.
    const dates = dateOnlyRoots()
    const times = dateTimeRoots()
    expect(dates).toHaveLength(2)
    expect(times).toHaveLength(2)
    await pickIso(dates[1], '2026-10-15')
    await pickIso(times[1], '2026-10-16')
    // The visible row's editors show the picks, so the controls above were the real row's.
    const rowDates = container!.querySelectorAll<HTMLInputElement>('.el-table__body [data-ms-date] input')
    const rowTime = container!.querySelector<HTMLInputElement>('.el-table__body .ms-time-picker input')
    expect(Array.from(rowDates, (input) => input.value)).toEqual(['2026-10-15', '2026-10-16'])
    expect(rowTime?.value).toBe('14:23')
    // Gate r1 NIT-1: a 明细 cell's placeholder is its column label, for the datetime cell as for every
    // sibling cell (the date cell included); only the top-level datetime field uses the generic ask.
    expect(Array.from(rowDates, (input) => input.getAttribute('placeholder'))).toEqual(['日期', '到达时间'])
    const formData = await submit()

    const rows = formData.items as Array<Record<string, unknown>>
    expect(rows).toHaveLength(1)
    expect(rows[0].day).toBe('2026-10-15')
    const at = rows[0].at as Date
    expect(at).toBeInstanceOf(Date)
    expect([at.getDate(), at.getHours(), at.getMinutes(), at.getSeconds()]).toEqual([16, 14, 23, 0])
  })

  function rangeSchema(dateType: string): FormSchema {
    return {
      fields: [
        {
          id: 'trip',
          type: 'date_range',
          label: '行程',
          props: { dateType, startLabel: '开始', endLabel: '结束' },
        } as FormField,
      ],
    }
  }

  function rangeDateInput(testId: string): HTMLInputElement {
    const input = container!.querySelector<HTMLInputElement>(`[data-testid="${testId}"]`)
    expect(input, testId).toBeTruthy()
    return input!
  }

  async function pickRangeEndpoint(testId: string, iso: string): Promise<void> {
    const root = rangeDateInput(testId).closest<HTMLElement>('[data-ms-date]')
    expect(root, testId).toBeTruthy()
    await pickIso(root!, iso)
  }

  async function typeRangeTime(testId: string, text: string): Promise<void> {
    const input = container!.querySelector<HTMLInputElement>(`[data-testid="${testId}"]`)
    expect(input, testId).toBeTruthy()
    input!.value = text
    input!.dispatchEvent(new Event('input', { bubbles: true }))
    input!.dispatchEvent(new Event('change', { bubbles: true }))
    await flushUi()
  }

  function typeInto(input: HTMLInputElement, text: string): void {
    input.value = text
    input.dispatchEvent(new Event('input', { bubbles: true }))
  }

  it('D5: clearing both ends omits the optional range from preview and submit', async () => {
    const schema = rangeSchema('date')
    schema.fields.push({ id: 'note', type: 'text', label: '备注', defaultValue: 'keep' })
    await mountView(schema)
    await pickRangeEndpoint('approval-date-range-start', '2026-10-15')
    await pickRangeEndpoint('approval-date-range-end', '2026-10-16')
    typeInto(rangeDateInput('approval-date-range-start'), '')
    await flushUi()
    await clickSubmit()
    expect(submitApprovalSpy).not.toHaveBeenCalled()

    typeInto(rangeDateInput('approval-date-range-end'), '')
    await flushUi()
    container!.querySelector<HTMLButtonElement>('[data-testid="approval-route-preview-btn"]')!.click()
    await flushUi()
    expect(previewApprovalRouteSpy.mock.calls).toStrictEqual([[{ templateId: 'tpl_dates', formData: { note: 'keep' } }]])
    expect(await submit()).toStrictEqual({ note: 'keep' })
  })

  it('D5: deleting the first detail row preserves the invalid date on the remaining row and blocks stale submission', async () => {
    await mountView({
      fields: [{
        id: 'items', type: 'detail', label: '明细',
        columns: [{ id: 'day', type: 'date', label: '日期' }],
      }],
    })
    const add = container!.querySelector<HTMLButtonElement>('.approval-new__detail-actions button')!
    add.click()
    await flushUi()
    add.click()
    await flushUi()

    // Scope to real body rows. ElTableColumn also mounts a hidden placeholder cell.
    const days = () => container!.querySelectorAll<HTMLInputElement>('.el-table__body [data-ms-date] input')
    expect(days()).toHaveLength(2)
    typeInto(days()[0], '2026-10-15')
    await flushUi()
    typeInto(days()[1], '2026-10-16')
    await flushUi()
    expect(Array.from(days(), input => input.value)).toEqual(['2026-10-15', '2026-10-16'])
    typeInto(days()[1], '2027-02-29')
    await flushUi()
    expect(days()[1].getAttribute('aria-invalid')).toBe('true')
    const remove = Array.from(container!.querySelectorAll<HTMLButtonElement>('.el-table__body button'))
      .find(button => button.textContent?.includes('删除'))
    expect(remove).toBeTruthy()
    remove!.click()
    await flushUi(10)
    expect(days()).toHaveLength(1)
    await clickSubmit()
    expect(submitApprovalSpy).not.toHaveBeenCalled()
    expect(days()[0].value).toBe('2027-02-29')
    expect(days()[0].getAttribute('aria-invalid')).toBe('true')

    typeInto(days()[0], '2028-02-29')
    await flushUi()
    expect(await submit()).toEqual({ items: [{ day: '2028-02-29' }] })
  })

  it('date_range date: both civil endpoints submit YYYY-MM-DD and the duration stays display-only', async () => {
    await mountView(rangeSchema('date'))
    expect(rangeDateInput('approval-date-range-start').getAttribute('placeholder')).toBe('开始')
    expect(rangeDateInput('approval-date-range-end').getAttribute('placeholder')).toBe('结束')
    await pickRangeEndpoint('approval-date-range-start', '2026-10-15')
    await pickRangeEndpoint('approval-date-range-end', '2026-10-16')
    expect(container!.querySelector('[data-testid="approval-date-range-duration-value"]')?.textContent).toBe('1 天')

    const formData = await submit()
    expect(formData.trip).toEqual({ start: '2026-10-15', end: '2026-10-16' })
    expect(JSON.parse(JSON.stringify(formData)).trip).toEqual({ start: '2026-10-15', end: '2026-10-16' })
    expect(JSON.stringify(formData.trip)).not.toContain('duration')
  })

  it('date_range half-day and minute keep offset-free YYYY-MM-DDTHH:mm:ss', async () => {
    for (const dateType of ['date_half_day', 'date_minute']) {
      if (app) app.unmount()
      app = null
      submitApprovalSpy.mockClear()
      await mountView(rangeSchema(dateType))
      await pickRangeEndpoint('approval-date-range-start', '2026-10-15')
      await typeRangeTime('approval-date-range-start-time', '09:00')
      await pickRangeEndpoint('approval-date-range-end', '2026-10-15')
      await typeRangeTime('approval-date-range-end-time', '10:30')
      const formData = await submit()
      expect(formData.trip).toEqual({
        start: '2026-10-15T09:00:00',
        end: '2026-10-15T10:30:00',
      })
    }
  })

  it.each(['date_half_day', 'date_minute'])('offset-free spring gap %s keeps wall clock order', async dateType => {
    await mountView(rangeSchema(dateType))
    for (const [key, time] of [['start', '02:30'], ['end', '03:15']]) {
      typeInto(rangeDateInput('approval-date-range-' + key), '2026-03-08')
      await flushUi()
      await typeRangeTime('approval-date-range-' + key + '-time', time)
    }
    expect.soft(container!.querySelector('[data-testid="approval-date-range-duration-value"]')?.textContent).toMatch(/45 (分钟|min)/)
    const formData = await submit()
    expect(formData.trip).toEqual({ start: '2026-03-08T02:30:00', end: '2026-03-08T03:15:00' })
  })

  it('a half-filled range blocks submit and route preview, and does not keep the filled end as a submit', async () => {
    await mountView(rangeSchema('date'))
    await pickRangeEndpoint('approval-date-range-start', '2026-10-15')
    await clickSubmit()
    expect(submitApprovalSpy).not.toHaveBeenCalled()
    ;(container!.querySelector('[data-testid="approval-route-preview-btn"]') as HTMLButtonElement).click()
    await flushUi()
    expect(previewApprovalRouteSpy).not.toHaveBeenCalled()

    await pickRangeEndpoint('approval-date-range-end', '2026-10-16')
    const formData = await submit()
    expect(formData.trip).toEqual({ start: '2026-10-15', end: '2026-10-16' })
  })

  it('an illegal date blocks submit of the previous accepted day; Escape restores it and a correction replaces it', async () => {
    await mountView(topLevelSchema())
    await pickIso(dateOnlyRoots()[0], '2026-10-15')
    const input = editorInput('出发日期')
    typeInto(input, '2027-02-29')
    await flushUi()
    await clickSubmit()
    expect(submitApprovalSpy).not.toHaveBeenCalled()

    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))
    await flushUi()
    expect(editorInput('出发日期').value).toBe('2026-10-15')
    const restored = await submit()
    expect(restored.fld_date).toBe('2026-10-15')

    submitApprovalSpy.mockClear()
    typeInto(editorInput('出发日期'), '2026-10-20')
    await flushUi()
    const corrected = await submit()
    expect(corrected.fld_date).toBe('2026-10-20')
  })

  it('clearing a date submits null, not the previous day', async () => {
    await mountView(topLevelSchema())
    const root = dateOnlyRoots()[0]
    await pickIso(root, '2026-10-15')
    root.querySelector<HTMLButtonElement>('[data-ms-date-button]')!.click()
    await flushUi()
    root.querySelector<HTMLButtonElement>('[data-ms-date-clear]')!.click()
    await flushUi()
    const formData = await submit()
    expect(formData.fld_date).toBeNull()
  })

  it('does not offer a cached template belonging to a different route for editing or submission', async () => {
    routeParams.templateId = 'tpl_other'
    await mountView(topLevelSchema())
    expect(dateOnlyRoots()).toHaveLength(0)
    expect(container!.querySelector('[data-testid="approval-route-preview-btn"]')).toBeNull()
    expect(submitApprovalSpy).not.toHaveBeenCalled()
  })

  it('never clears the next template draft when the first submission finishes after navigation', async () => {
    await mountView(topLevelSchema())
    clearDraftSpy.mockClear()
    pushSpy.mockClear()
    let finish!: () => void
    submitApprovalSpy.mockImplementationOnce(() => new Promise(resolve => {
      finish = () => resolve(mockPendingApproval({ id: 'apv_dates_1' }))
    }))
    await clickSubmit()
    expect(submitApprovalSpy).toHaveBeenCalledOnce()
    routeParams.templateId = 'tpl_other'
    finish()
    await flushUi(10)
    expect(clearDraftSpy.mock.calls).toEqual([['tpl_dates']])
    expect(pushSpy).not.toHaveBeenCalled()
  })

  it('hiding an invalid date or changing its field id does not block the rest of the form', async () => {
    await mountView({
      fields: [
        { id: 'show', type: 'text', label: '开关' } as FormField,
        {
          id: 'day',
          type: 'date',
          label: '日期',
          visibilityRule: { fieldId: 'show', operator: 'eq', value: 'yes' },
        } as FormField,
      ],
    })
    const show = formItem('开关').querySelector('input')
    expect(show).toBeTruthy()
    typeInto(show!, 'yes')
    await flushUi()
    typeInto(editorInput('日期'), '2027-02-29')
    await flushUi()
    await clickSubmit()
    expect(submitApprovalSpy).not.toHaveBeenCalled()

    typeInto(formItem('开关').querySelector('input')!, '')
    await flushUi()
    expect(container!.querySelector('[data-ms-date]')).toBeNull()
    await clickSubmit()
    expect(submitApprovalSpy).toHaveBeenCalledTimes(1)
    const hiddenPayload = (submitApprovalSpy.mock.calls[0][0] as { formData: Record<string, unknown> }).formData
    expect(hiddenPayload).not.toHaveProperty('day')

    submitApprovalSpy.mockClear()
    typeInto(formItem('开关').querySelector('input')!, 'yes')
    await flushUi()
    typeInto(editorInput('日期'), '2027-02-29')
    await flushUi()
    mockActiveTemplate.value.formSchema.fields[1].id = 'when'
    await flushUi()
    await clickSubmit()
    expect(submitApprovalSpy).toHaveBeenCalledTimes(1)

    submitApprovalSpy.mockClear()
    mockActiveTemplate.value = mockPublishedTemplate({
      id: 'tpl_other',
      formSchema: { fields: [{ id: 'note', type: 'text', label: '备注' } as FormField] },
    })
    await flushUi(10)
    expect(container!.textContent).not.toContain('备注')
    expect(container!.querySelector('[data-ms-date]')).toBeNull()
    expect(submitApprovalSpy).not.toHaveBeenCalled()
  })

  it('deleting a detail row drops an invalid date so the form can submit', async () => {
    await mountView({
      fields: [{
        id: 'items',
        type: 'detail',
        label: '明细',
        columns: [{ id: 'day', type: 'date', label: '日期' }],
      } as FormField],
    })
    const addRow = Array.from(container!.querySelectorAll('button')).find((b) => b.textContent?.includes('添加一行'))
    expect(addRow).toBeTruthy()
    addRow!.click()
    await flushUi()
    const dates = dateOnlyRoots()
    const input = dates[dates.length - 1].querySelector('input')
    expect(input).toBeTruthy()
    typeInto(input!, '2027-02-29')
    await flushUi()
    await clickSubmit()
    expect(submitApprovalSpy).not.toHaveBeenCalled()

    const remove = Array.from(container!.querySelectorAll<HTMLButtonElement>('.el-table__body button'))
      .find((button) => button.textContent?.includes('删除'))
    expect(remove).toBeTruthy()
    remove!.click()
    await flushUi()
    const formData = await submit()
    expect(formData.items).toEqual([])
  })

  function viewFormData(): Record<string, unknown> {
    const host = app!._instance as unknown as {
      subTree?: { component?: { setupState?: { formData?: Record<string, unknown> } } }
    }
    const data = host.subTree?.component?.setupState?.formData
    expect(data && Object.prototype.hasOwnProperty.call(data, 'fld_dt'), 'datetime form state').toBe(true)
    return data!
  }

  async function waitDraft(): Promise<void> {
    await new Promise((resolve) => setTimeout(resolve, 900))
    await flushUi()
  }

  async function settleStrayDraftSaves(): Promise<void> {
    await new Promise((resolve) => setTimeout(resolve, 1000))
    await flushUi()
    saveFormDraftServerSpy.mockClear()
  }

  function savedDraft(index = 0): Record<string, unknown> {
    return saveFormDraftServerSpy.mock.calls[index][2] as Record<string, unknown>
  }

  it('years 1-99 compose with setFullYear and display four digits', async () => {
    const early = new Date(0)
    early.setFullYear(1, 0, 2)
    early.setHours(3, 4, 5, 0)
    await mountView(topLevelSchema({ defaultValue: early }))
    expect(editorInput('日期时间').value).toBe('0001-01-02')
    expect(timeInput('日期时间').value).toBe('03:04:05')

    app!.unmount()
    app = null
    submitApprovalSpy.mockClear()
    await mountView(topLevelSchema())
    typeInto(editorInput('日期时间'), '0001-06-15')
    await flushUi()
    const formData = await submit()
    const picked = formData.fld_dt as Date
    expect(picked.getFullYear()).toBe(1)
    expect([picked.getMonth(), picked.getDate(), picked.getHours(), picked.getMinutes(), picked.getSeconds()]).toEqual([5, 15, 14, 23, 0])
    expect(editorInput('日期时间').value).toBe('0001-06-15')
  })

  it('New York spring-forward 2026-03-08 02:30 does not become 03:30 and stays invalid', async () => {
    if (process.env.APPROVAL_DATETIME_DST_CHILD === '1') {
      expect(Intl.DateTimeFormat().resolvedOptions().timeZone).toBe('America/New_York')
      const probe = new Date(2026, 2, 8, 2, 30, 0, 0)
      expect([probe.getMonth(), probe.getDate(), probe.getHours(), probe.getMinutes()]).toEqual([2, 8, 3, 30])
      await mountView(topLevelSchema())
      const group = dateTimeRoots()[0]
      typeInto(editorInput('日期时间'), '2026-03-08')
      await flushUi()
      expect(timeInput('日期时间').value).toBe('14:23')
      expect([(viewFormData().fld_dt as Date).getHours(), (viewFormData().fld_dt as Date).getMinutes()]).toEqual([14, 23])
      saveFormDraftServerSpy.mockClear()
      await typeClock(group, '02:30')
      const duringGap = viewFormData().fld_dt as Date
      expect([
        duringGap.getFullYear(),
        duringGap.getMonth(),
        duringGap.getDate(),
        duringGap.getHours(),
        duringGap.getMinutes(),
        duringGap.getSeconds(),
      ]).toEqual([2026, 2, 8, 14, 23, 0])
      expect(timeInput('日期时间').value).toBe('02:30')
      const field = formItem('日期时间')
      const alert = field.querySelector('[role="alert"]')
      expect(alert?.textContent).toContain('请改为实际存在的时刻')
      expect(editorInput('日期时间').getAttribute('aria-invalid')).toBe('true')
      expect(timeInput('日期时间').getAttribute('aria-invalid')).toBe('true')
      expect(editorInput('日期时间').getAttribute('aria-describedby')).toBe(alert?.id)
      expect(timeInput('日期时间').getAttribute('aria-describedby')).toBe(alert?.id)
      useLocale().setLocale('en')
      await flushUi()
      expect(field.querySelector('[role="alert"]')?.textContent).toContain('Enter a time that does')
      useLocale().setLocale('zh-CN')
      await flushUi()
      await clickSubmit()
      expect(submitApprovalSpy).not.toHaveBeenCalled()
      await waitDraft()
      expect(saveFormDraftServerSpy).toHaveBeenCalledTimes(1)
      expect(savedDraft()).not.toHaveProperty('fld_dt')
      saveFormDraftServerSpy.mockClear()
      const clock = timeInput('日期时间')
      // The bubbling key must be newer than Vue's listener registration.
      vi.setSystemTime(FROZEN_NOW.getTime() + 1)
      clock.focus()
      clock.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, isComposing: true }))
      await flushUi()
      expect(clock.value).toBe('02:30')
      const escape = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })
      clock.dispatchEvent(escape)
      await flushUi()
      expect(clock.value).toBe('14:23')
      expect(escape.defaultPrevented).toBe(true)
      expect(editorInput('日期时间').value).toBe('2026-03-08')
      expect(field.querySelector('[role="alert"]')).toBeNull()
      expect(clock.getAttribute('aria-invalid')).not.toBe('true')
      expect(viewFormData().fld_dt).toBe(duringGap)
      await typeClock(group, '02:30')
      expect(clock.getAttribute('aria-invalid')).toBe('true')
      await typeClock(group, '15:45')
      expect(field.querySelector('[role="alert"]')).toBeNull()
      expect(field.querySelector('.ms-time-picker input')?.getAttribute('aria-invalid')).not.toBe('true')
      expect([(viewFormData().fld_dt as Date).getHours(), (viewFormData().fld_dt as Date).getMinutes()]).toEqual([15, 45])
      await waitDraft()
      const drafted = savedDraft().fld_dt as Date
      expect([drafted.getHours(), drafted.getMinutes(), drafted.getSeconds()]).toEqual([15, 45, 0])
      return
    }

    const env: NodeJS.ProcessEnv = {}
    for (const [key, value] of Object.entries(process.env)) {
      if (value === undefined || key.startsWith('VITEST') || key === 'TZ') continue
      env[key] = value
    }
    env.APPROVAL_DATETIME_DST_CHILD = '1'
    env.TZ = 'America/New_York'
    const result = spawnSync(process.execPath, [
      resolve(process.cwd(), 'node_modules/vitest/vitest.mjs'),
      'run',
      'tests/approval-date-picker-values.spec.ts',
      '-t',
      'New York spring-forward',
      '--reporter=verbose',
    ], {
      cwd: process.cwd(),
      env,
      encoding: 'utf8',
      maxBuffer: 16 * 1024 * 1024,
      timeout: 180000,
    })
    expect(result.status).toBe(0)
    expect((result.stdout ?? '').includes('New York spring-forward')).toBe(true)
  }, 180000)

  it('autosave leaves out an unfinished date, keeps the other answers, then saves the date once it is valid again', async () => {
    await settleStrayDraftSaves()
    await mountView(topLevelSchema())
    saveFormDraftServerSpy.mockClear()
    await pickIso(dateOnlyRoots()[0], '2026-10-15')
    typeInto(editorInput('出发日期'), '2027-02-29')
    await flushUi()
    await waitDraft()
    expect(saveFormDraftServerSpy).toHaveBeenCalledTimes(1)
    expect(savedDraft()).not.toHaveProperty('fld_date')
    saveFormDraftServerSpy.mockClear()
    editorInput('出发日期').dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))
    await flushUi()
    await waitDraft()
    expect(saveFormDraftServerSpy).toHaveBeenCalledTimes(1)
    expect(savedDraft().fld_date).toBe('2026-10-15')

    saveFormDraftServerSpy.mockClear()
    const group = dateTimeRoots()[0]
    await pickIso(group, '2026-10-16')
    await typeClock(group, '')
    await waitDraft()
    expect(saveFormDraftServerSpy).toHaveBeenCalledTimes(1)
    expect(savedDraft()).not.toHaveProperty('fld_dt')
    expect(savedDraft().fld_date).toBe('2026-10-15')
    saveFormDraftServerSpy.mockClear()
    await typeClock(group, '10:30')
    await waitDraft()
    expect(saveFormDraftServerSpy).toHaveBeenCalledTimes(1)
    const restored = savedDraft().fld_dt as Date
    expect([restored.getDate(), restored.getHours(), restored.getMinutes(), restored.getSeconds()]).toEqual([16, 10, 30, 0])
  })

  it('autosave does not store a half-filled range, and stores both ends once the range is complete', async () => {
    await settleStrayDraftSaves()
    await mountView(rangeSchema('date'))
    saveFormDraftServerSpy.mockClear()
    await pickRangeEndpoint('approval-date-range-start', '2026-10-15')
    await waitDraft()
    expect(saveFormDraftServerSpy).toHaveBeenCalledTimes(1)
    expect(savedDraft()).not.toHaveProperty('trip')
    saveFormDraftServerSpy.mockClear()
    await pickRangeEndpoint('approval-date-range-end', '2026-10-16')
    await waitDraft()
    expect(saveFormDraftServerSpy).toHaveBeenCalledTimes(1)
    expect(savedDraft().trip).toEqual({ start: '2026-10-15', end: '2026-10-16' })
  })

  it('autosave leaves out only the unfinished cell of a detail row', async () => {
    await settleStrayDraftSaves()
    await mountView(detailSchema())
    Array.from(container!.querySelectorAll('button')).find((b) => b.textContent?.includes('添加一行'))!.click()
    await flushUi(10)
    // Index 1 is the real row; Element Plus also renders a placeholder copy.
    await pickIso(dateOnlyRoots()[1], '2026-10-15')
    await pickIso(dateTimeRoots()[1], '2026-10-16')
    await waitDraft()
    saveFormDraftServerSpy.mockClear()
    await typeClock(dateTimeRoots()[1], '')
    await waitDraft()
    const [row] = savedDraft().items as Array<Record<string, unknown>>
    expect(row.day).toBe('2026-10-15')
    expect(row).not.toHaveProperty('at')
  }, 15000)

  it('filling a required date rechecks that field without waiting for a submit', async () => {
    const schema = topLevelSchema()
    schema.fields[0].required = true
    await mountView(schema)
    // The validator package does not load under vitest, so a started check stays at is-validating.
    const checked = () => /is-(validating|success)/.test(formItem('出发日期').className)
    expect(checked()).toBe(false)
    await pickIso(dateTimeRoots()[0], '2026-10-16')
    expect(checked()).toBe(false)
    await pickIso(dateOnlyRoots()[0], '2026-10-15')
    expect(checked()).toBe(true)
  })

  it('autosave drops a draft when the template changed before the timer fires or before send', async () => {
    await settleStrayDraftSaves()
    await mountView(topLevelSchema())
    saveFormDraftServerSpy.mockClear()
    await pickIso(dateOnlyRoots()[0], '2026-10-15')
    routeParams.templateId = 'tpl_other'
    await waitDraft()
    expect(saveFormDraftServerSpy).not.toHaveBeenCalled()

    routeParams.templateId = 'tpl_dates'
    const pending: Array<() => void> = []
    saveFormDraftServerSpy.mockImplementation(() => new Promise((resolve) => { pending.push(resolve) }))
    await pickIso(dateTimeRoots()[0], '2026-10-16')
    await waitDraft()
    expect(saveFormDraftServerSpy).toHaveBeenCalledTimes(1)
    await typeClock(dateTimeRoots()[0], '11:00')
    await waitDraft()
    expect(saveFormDraftServerSpy).toHaveBeenCalledTimes(1)
    routeParams.templateId = 'tpl_switched'
    pending[0]?.()
    await flushUi()
    expect(saveFormDraftServerSpy).toHaveBeenCalledTimes(1)

    routeParams.templateId = 'tpl_dates'
    await typeClock(dateTimeRoots()[0], '12:15')
    await waitDraft()
    expect(saveFormDraftServerSpy).toHaveBeenCalledTimes(2)
    await typeClock(dateTimeRoots()[0], '13:00')
    await waitDraft()
    expect(saveFormDraftServerSpy).toHaveBeenCalledTimes(2)
    mockActiveTemplate.value.formSchema.fields[1].id = 'fld_when'
    await flushUi()
    pending[1]?.()
    await flushUi()
    expect(saveFormDraftServerSpy).toHaveBeenCalledTimes(2)
  }, 20000)

  it('autosave sends the snapshot frozen when its timer fired, not a later keystroke', async () => {
    await settleStrayDraftSaves()
    await mountView(topLevelSchema())
    const pending: Array<() => void> = []
    saveFormDraftServerSpy.mockImplementation(() => new Promise((resolve) => { pending.push(resolve) }))
    const group = dateTimeRoots()[0]
    await pickIso(group, '2026-10-15')
    await waitDraft()
    expect(saveFormDraftServerSpy).toHaveBeenCalledTimes(1)
    await typeClock(group, '11:00')
    await waitDraft()
    expect(saveFormDraftServerSpy).toHaveBeenCalledTimes(1)
    await typeClock(group, '16:40')
    pending[0]?.()
    await flushUi()
    expect(saveFormDraftServerSpy).toHaveBeenCalledTimes(2)
    const frozen = savedDraft(1).fld_dt as Date
    expect([frozen.getHours(), frozen.getMinutes(), frozen.getSeconds()]).toEqual([11, 0, 0])
    expect([(viewFormData().fld_dt as Date).getHours(), (viewFormData().fld_dt as Date).getMinutes()]).toEqual([16, 40])
  })

  // The API preserves restored strings. Only a pair without offsets uses wall-clock order.
  const localStart = '2026-10-15T10:00'
  const oneHourLater = new Date(Date.parse(localStart) + 3600000).toISOString()
  const restoredRanges = [
    ['09:00', '10:30', '1 小时 30 分钟'],
    ['09:00:00', '09:00', '0 分钟'],
    ['09:00', '09:00:00', '0 分钟'],
    ['18:00:00+08:00', '12:00:00Z', '2 小时'],
    ['09:00:00Z', '16:00:00+08:00', null],
  ] as const
  const cases = restoredRanges.map(([start, end, duration]) => ({
    start: `2026-10-15T${start}`, end: `2026-10-15T${end}`, duration,
  }))
  for (const dateType of ['date_half_day', 'date_minute']) {
    for (const source of ['defaultValue', 'draft']) {
      it.each([
        ...cases,
        { start: localStart, end: oneHourLater, duration: '1 小时' },
        { start: oneHourLater, end: localStart, duration: null },
      ])(`${dateType} from ${source} preserves the stored range and checks order %#`, async ({ start, end, duration }) => {
        const trip = { start, end }
        const schema = rangeSchema(dateType)
        if (source === 'defaultValue') schema.fields[0].defaultValue = trip
        else vi.mocked(loadFormDraftServer).mockResolvedValueOnce({ trip })
        await mountView(schema)
        if (source === 'draft') {
          const apply = container!.querySelector<HTMLButtonElement>('[data-testid="approval-draft-restore-apply"]')
          expect(apply).toBeTruthy()
          apply!.click()
          await flushUi()
        }
        const error = container!.querySelector('.approval-range-input__error')
        const preview = container!.querySelector<HTMLButtonElement>('[data-testid="approval-route-preview-btn"]')
        preview!.click()
        await flushUi()
        if (duration === null) {
          expect(error?.textContent).toContain('结束时间不得早于开始时间')
          expect(previewApprovalRouteSpy).not.toHaveBeenCalled()
          await clickSubmit()
          expect(submitApprovalSpy).not.toHaveBeenCalled()
          return
        }
        expect(error).toBeNull()
        expect(container!.querySelector('[data-testid="approval-date-range-duration-value"]')?.textContent).toBe(duration)
        expect(previewApprovalRouteSpy.mock.calls).toStrictEqual([[{ templateId: 'tpl_dates', formData: { trip: { start, end } } }]])
        expect(await submit()).toStrictEqual({ trip: { start, end } })
      })
    }
  }

  it.each(['2026-02-30T09:00Z', '2026-10-15T24:00', '2026-10-15T09:00+24:00', '2026-10-15T09:00.1'])(
    'blocks a malformed restored endpoint %s',
    async (start) => {
      const schema = rangeSchema('date_minute')
      schema.fields[0].defaultValue = { start, end: '2026-10-18T12:00Z' }
      await mountView(schema)
      expect(container!.querySelector('.approval-range-input__error')?.textContent).toContain('请输入有效的起止日期')
      await clickSubmit()
      expect(submitApprovalSpy).not.toHaveBeenCalled()
    },
  )

  it('preserves a restored time suffix on date edits and the offset on intentional time edits', async () => {
    const schema = rangeSchema('date_minute')
    const end = '2026-10-18T12:00:00Z'
    schema.fields[0].defaultValue = { start: '2026-10-15T09:10:31.125+08:00', end }
    await mountView(schema)
    expect(container!.querySelector('[data-testid="approval-date-range-start-offset"]')?.textContent).toBe('+08:00')
    expect(container!.querySelector('[data-testid="approval-date-range-end-offset"]')?.textContent).toBe('Z')
    await pickRangeEndpoint('approval-date-range-start', '2026-10-16')
    container!.querySelector<HTMLButtonElement>('[data-testid="approval-route-preview-btn"]')!.click()
    await flushUi()
    expect(previewApprovalRouteSpy.mock.calls).toStrictEqual([[{
      templateId: 'tpl_dates', formData: { trip: { start: '2026-10-16T09:10:31.125+08:00', end } },
    }]])
    await typeRangeTime('approval-date-range-start-time', '11:23')
    expect(await submit()).toStrictEqual({ trip: { start: '2026-10-16T11:23:00+08:00', end } })
  })
})
