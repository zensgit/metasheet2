import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createApp, nextTick, ref, type App } from 'vue'
import AttendanceView from '../src/views/AttendanceView.vue'
import { attendanceTimezoneErrorMessage } from '../src/views/attendance/attendanceTimezoneError'
import { apiFetch } from '../src/utils/api'
import { useLocale } from '../src/composables/useLocale'
import * as XLSX from 'xlsx'

function timezoneCopy(code: string, locale: string): string {
  const copy = attendanceTimezoneErrorMessage(
    code,
    (en, zh) => (locale === 'zh-CN' ? zh : en),
  )
  if (!copy) throw new Error(`expected fixed copy for ${code}`)
  return copy
}

function missingDefaultRuleCopy(): string {
  return timezoneCopy('ATTENDANCE_TIMEZONE_DEFAULT_REQUIRED', 'en')
}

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

function textResponse(status: number, body: string): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    text: async () => body,
  } as unknown as Response
}

async function flushUi(cycles = 4): Promise<void> {
  for (let i = 0; i < cycles; i += 1) {
    await Promise.resolve()
    await nextTick()
  }
}

function findButton(container: HTMLElement, label: string): HTMLButtonElement {
  const button = Array.from(container.querySelectorAll('button')).find(
    candidate => candidate.textContent?.trim() === label
  )
  expect(button, `expected button "${label}"`).toBeTruthy()
  return button as HTMLButtonElement
}

function findImportSection(container: HTMLElement, locale = 'en'): HTMLElement {
  const label = locale === 'zh-CN' ? '导入（钉钉 / 手工）' : 'Import (DingTalk / Manual)'
  const heading = Array.from(container.querySelectorAll('h4')).find(
    candidate => candidate.textContent?.trim() === label
  )
  expect(heading, 'expected import section heading').toBeTruthy()
  const section = heading!.closest('.attendance__admin-section')
  expect(section, 'expected import section container').toBeTruthy()
  return section as HTMLElement
}

function unwrapRef<T>(value: unknown): T {
  if (value && typeof value === 'object' && 'value' in (value as Record<string, unknown>)) {
    return (value as { value: T }).value
  }
  return value as T
}

function unsignedJwt(payload: Record<string, unknown>): string {
  const encode = (value: Record<string, unknown>) => btoa(JSON.stringify(value))
    .replace(/=/g, '')
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
  return `${encode({ alg: 'none', typ: 'JWT' })}.${encode(payload)}.`
}

describe('Attendance import preview regression', () => {
  let app: App<Element> | null = null
  let container: HTMLDivElement | null = null

  beforeEach(() => {
    vi.clearAllMocks()
    window.localStorage.removeItem('auth_token')
    window.localStorage.setItem('metasheet_locale', 'en')
    container = document.createElement('div')
    document.body.appendChild(container)
  })

  afterEach(() => {
    if (app) app.unmount()
    if (container) container.remove()
    app = null
    container = null
    window.localStorage.removeItem('auth_token')
  })

  it('binds prepare and preview to the same non-default organization', async () => {
    const tenantId = '00000000-0000-4000-8000-000000000123'
    window.localStorage.setItem('auth_token', unsignedJwt({ id: 'qa-user', tenantId }))
    const apiFetchMock = vi.mocked(apiFetch)
    let preparePayload: Record<string, unknown> | null = null
    let previewPayload: Record<string, unknown> | null = null

    apiFetchMock.mockImplementation(async (path: string, init?: RequestInit) => {
      const url = String(path)
      if (url.startsWith('/api/attendance/import/prepare')) {
        preparePayload = JSON.parse(String(init?.body ?? '{}'))
        return jsonResponse(200, {
          ok: true,
          data: { commitToken: 'tenant-bound-token', expiresAt: '2099-01-01T00:00:00.000Z' },
        })
      }
      if (url.startsWith('/api/attendance/import/preview')) {
        previewPayload = JSON.parse(String(init?.body ?? '{}'))
        return jsonResponse(200, {
          ok: true,
          data: { items: [], csvWarnings: [], groupWarnings: [], rowCount: 1 },
        })
      }
      return jsonResponse(200, { ok: true, data: { items: [], summary: null } })
    })

    app = createApp(AttendanceView, { mode: 'admin' })
    app.mount(container!)
    await flushUi(6)

    findButton(findImportSection(container!), 'Preview').click()
    await vi.waitFor(() => expect(previewPayload).not.toBeNull())

    expect(preparePayload).toEqual({ orgId: tenantId })
    expect(previewPayload).toMatchObject({ orgId: tenantId, commitToken: 'tenant-bound-token' })
  })

  it('clears stale preview rows/warnings on preview retry failure and keeps retry action context', async () => {
    const apiFetchMock = vi.mocked(apiFetch)
    let previewRequestCount = 0

    apiFetchMock.mockImplementation(async (path: string) => {
      const url = String(path)
      if (url.startsWith('/api/attendance/import/prepare')) {
        return jsonResponse(200, {
          ok: true,
          data: {
            commitToken: `token-${previewRequestCount + 1}`,
            expiresAt: '2099-01-01T00:00:00.000Z',
          },
        })
      }

      if (url.startsWith('/api/attendance/import/preview')) {
        previewRequestCount += 1
        if (previewRequestCount === 1) {
          return jsonResponse(200, {
            ok: true,
            data: {
              items: [
                {
                  userId: 'user-old',
                  workDate: '2026-03-01',
                  workMinutes: 480,
                  lateMinutes: 5,
                  earlyLeaveMinutes: 0,
                  status: 'late',
                  warnings: ['stale-item-warning'],
                  matchedPolicies: [],
                },
              ],
              csvWarnings: ['stale-csv-warning'],
              groupWarnings: ['stale-group-warning'],
              rowCount: 1,
            },
          })
        }

        return jsonResponse(502, {
          ok: false,
          error: {
            code: 'BAD_GATEWAY',
            message: 'gateway temporarily unavailable',
          },
        })
      }

      return jsonResponse(200, {
        ok: true,
        data: {
          items: [],
          summary: null,
        },
      })
    })

    app = createApp(AttendanceView, { mode: 'admin' })
    const vm = app.mount(container!)
    await flushUi(6)

    const importSection = findImportSection(container!)

    findButton(importSection, 'Preview').click()
    await flushUi(6)

    await vi.waitFor(() => expect(container!.textContent).toContain('user-old'))
    expect(container!.textContent).toContain('user-old')
    expect(container!.textContent).toContain('CSV warnings: stale-csv-warning; stale-group-warning')

    findButton(importSection, 'Preview').click()
    await flushUi(6)

    const setupState = (vm as any).$?.setupState as Record<string, unknown>
    await vi.waitFor(() => expect(unwrapRef<boolean>(setupState.importLoading)).toBe(false))
    expect(importSection.textContent).toContain('No preview data.')
    expect(importSection.textContent).not.toContain('user-old')
    expect(importSection.textContent).not.toContain('stale-csv-warning')
    expect(container!.textContent).toContain('Import preview request hit a temporary gateway error.')
    expect(container!.textContent).toContain('Code: BAD_GATEWAY')
    expect(container!.textContent).toContain('Retry preview')

    expect(unwrapRef<any[]>(setupState.importPreview)).toHaveLength(0)
    expect(unwrapRef<string[]>(setupState.importCsvWarnings)).toEqual([])
    expect(unwrapRef<Record<string, unknown> | null>(setupState.statusMeta)?.action).toBe('retry-preview-import')
    expect(unwrapRef<Record<string, unknown> | null>(setupState.statusMeta)?.context).toBe('import-preview')

    findButton(container!, 'Retry preview').click()
    await flushUi(6)

    await vi.waitFor(() => expect(unwrapRef<boolean>(setupState.importLoading)).toBe(false))
    expect(previewRequestCount).toBe(3)
    expect(importSection.textContent).toContain('No preview data.')
    expect(importSection.textContent).not.toContain('user-old')
    expect(importSection.textContent).not.toContain('stale-csv-warning')
    expect(unwrapRef<any[]>(setupState.importPreview)).toHaveLength(0)
    expect(unwrapRef<string[]>(setupState.importCsvWarnings)).toEqual([])
    expect(unwrapRef<Record<string, unknown> | null>(setupState.statusMeta)?.action).toBe('retry-preview-import')
  })

  it('normalizes string CSV template columns before preview submit', async () => {
    const apiFetchMock = vi.mocked(apiFetch)
    let previewPayload: Record<string, any> | null = null

    apiFetchMock.mockImplementation(async (path: string, init?: RequestInit) => {
      const url = String(path)
      if (url.startsWith('/api/attendance/import/prepare')) {
        return jsonResponse(200, {
          ok: true,
          data: {
            commitToken: 'token-columns',
            expiresAt: '2099-01-01T00:00:00.000Z',
          },
        })
      }

      if (url.startsWith('/api/attendance/import/preview')) {
        previewPayload = JSON.parse(String(init?.body ?? '{}'))
        return jsonResponse(200, {
          ok: true,
          data: {
            items: [],
            csvWarnings: [],
            groupWarnings: [],
            rowCount: 1,
          },
        })
      }

      return jsonResponse(200, {
        ok: true,
        data: {
          items: [],
          summary: null,
        },
      })
    })

    app = createApp(AttendanceView, { mode: 'admin' })
    const vm = app.mount(container!)
    await flushUi(6)

    const setupState = (vm as any).$?.setupState as Record<string, any>
    setupState.importForm.payload = JSON.stringify({
      source: 'dingtalk_csv',
      columns: ['日期', 'UserId', '考勤组'],
      csvText: '日期,UserId,考勤组\n2026-03-12,u-1,白班\n',
    }, null, 2)
    await flushUi(2)

    const importSection = findImportSection(container!)
    findButton(importSection, 'Preview').click()
    await flushUi(6)

    expect(previewPayload?.columns).toEqual([
      { id: '日期', name: '日期' },
      { id: 'UserId', name: 'UserId' },
      { id: '考勤组', name: '考勤组' },
    ])
    expect(previewPayload?.csvText).toBe('日期,UserId,考勤组\n2026-03-12,u-1,白班\n')
    expect(apiFetchMock).toHaveBeenCalledWith(
      '/api/attendance/import/preview',
      expect.objectContaining({
        method: 'POST',
      }),
    )
  })

  it('blocks selecting a macro workbook (.xlsm) in the CSV import input: no import API call, actionable zh guidance', async () => {
    const { locale, setLocale } = useLocale()
    const previousLocale = locale.value
    setLocale('zh-CN')
    try {
      const apiFetchMock = vi.mocked(apiFetch)
      apiFetchMock.mockImplementation(async () => jsonResponse(200, {
        ok: true,
        data: { items: [], summary: null },
      }))

      app = createApp(AttendanceView, { mode: 'admin' })
      const vm = app.mount(container!)
      await flushUi(6)
      apiFetchMock.mockClear()

      const input = container!.querySelector('#attendance-import-csv') as HTMLInputElement | null
      expect(input, 'expected csv file input').toBeTruthy()

      const xlsx = new File([new Uint8Array([0x50, 0x4b, 0x03, 0x04])], '6月考勤(5).xlsm', {
        type: 'application/vnd.ms-excel.sheet.macroEnabled.12',
      })
      Object.defineProperty(input!, 'files', { value: [xlsx], configurable: true })
      input!.dispatchEvent(new Event('change'))
      await flushUi(6)

      const importApiCalls = apiFetchMock.mock.calls.filter(call =>
        String(call[0]).includes('/api/attendance/import'))
      expect(importApiCalls).toHaveLength(0)

      const setupState = (vm as any).$?.setupState as Record<string, unknown>
      expect(unwrapRef<File | null>(setupState.importCsvFile)).toBeNull()
      expect(unwrapRef<string>(setupState.importCsvFileName)).toBe('')
      expect(container!.textContent).toContain('检测到 Excel 文件')
      expect(container!.textContent).toContain('另存为')
      expect(unwrapRef<Record<string, unknown> | null>(setupState.statusMeta)?.action).toBe('retry-preview-import')
      expect(container!.querySelector('[data-testid="attendance-import-recognition"]'), 'no recognition panel for a blocked file').toBeNull()
    } finally {
      setLocale(previousLocale)
    }
  })

  it('maps import VALIDATION_ERROR to actionable zh copy per server diagnostic, keeping the code chip', async () => {
    const { locale, setLocale } = useLocale()
    const previousLocale = locale.value
    setLocale('zh-CN')
    try {
      const apiFetchMock = vi.mocked(apiFetch)
      let previewRequestCount = 0
      apiFetchMock.mockImplementation(async (path: string) => {
        const url = String(path)
        if (url.startsWith('/api/attendance/import/prepare')) {
          return jsonResponse(200, {
            ok: true,
            data: { commitToken: 'token-validation', expiresAt: '2099-01-01T00:00:00.000Z' },
          })
        }
        if (url.startsWith('/api/attendance/import/preview')) {
          previewRequestCount += 1
          return jsonResponse(400, {
            ok: false,
            error: {
              code: 'VALIDATION_ERROR',
              message: previewRequestCount === 1
                ? 'No rows to preview. CSV content did not yield any non-empty rows.'
                : 'CSV header must include a work date column and at least one user or attendance column',
            },
          })
        }
        return jsonResponse(200, { ok: true, data: { items: [], summary: null } })
      })

      app = createApp(AttendanceView, { mode: 'admin' })
      app.mount(container!)
      await flushUi(6)

      const zhHeading = Array.from(container!.querySelectorAll('h4')).find(
        candidate => candidate.textContent?.includes('导入（钉钉')
      )
      expect(zhHeading, 'expected zh import section heading').toBeTruthy()
      const importSection = zhHeading!.closest('.attendance__admin-section') as HTMLElement

      // Server "No rows to preview…" → row-specific zh copy + Save-As-CSV hint.
      findButton(importSection, '预览').click()
      await flushUi(6)
      await vi.waitFor(() => expect(container!.textContent).toContain('文件未解析出可导入的数据行'))
      expect(container!.textContent).toContain('文件未解析出可导入的数据行')
      expect(container!.textContent).toContain('另存为 → CSV')
      expect(container!.textContent).toContain('VALIDATION_ERROR')

      // Server header-missing diagnostic → header-specific zh copy.
      findButton(importSection, '预览').click()
      await flushUi(6)
      await vi.waitFor(() => expect(container!.textContent).toContain('CSV 表头缺少必需列'))
      expect(previewRequestCount).toBe(2)
      expect(container!.textContent).toContain('CSV 表头缺少必需列')
      expect(container!.textContent).toContain('VALIDATION_ERROR')
    } finally {
      setLocale(previousLocale)
    }
  })

  function mockTemplateEndpoint(): ReturnType<typeof vi.mocked<typeof apiFetch>> {
    const apiFetchMock = vi.mocked(apiFetch)
    apiFetchMock.mockImplementation(async (path: string) => {
      const url = String(path)
      if (url.startsWith('/api/attendance/import/template.csv')) {
        return textResponse(200, 'UserId,日期,工号,姓名,考勤组,上班1打卡时间,下班1打卡时间,考勤结果,异常原因\nuser@example.com,2026-06-01,EMP001,张三,总部日班,2026-06-01 09:00,2026-06-01 18:00,正常,\n')
      }
      if (url.startsWith('/api/attendance/import/template')) {
        return jsonResponse(200, {
          ok: true,
          data: {
            payloadExample: {
              source: 'dingtalk_csv',
              mode: 'override',
              columns: ['日期', '工号', '姓名', '考勤组', '上班1打卡时间', '下班1打卡时间', '考勤结果', '异常原因'],
              requiredFields: ['日期'],
            },
            mappingProfiles: [],
            mapping: {
              columns: [
                { sourceField: '上班1打卡时间', targetField: 'firstInAt', dataType: 'time' },
                { sourceField: '下班1打卡时间', targetField: 'lastOutAt', dataType: 'time' },
                { sourceField: '考勤结果', targetField: 'status', dataType: 'string' },
                { sourceField: '异常原因', targetField: 'exceptionReason', dataType: 'string' },
                { sourceField: '加班小时', targetField: 'overtimeHours', dataType: 'hours' },
                { sourceField: '考勤组', targetField: 'attendanceGroup', dataType: 'string' },
              ],
            },
          },
        })
      }
      return jsonResponse(200, { ok: true, data: { items: [], summary: null } })
    })
    return apiFetchMock
  }

  function stubObjectUrl() {
    const createObjectURL = vi.fn(() => 'blob:mock')
    const revokeObjectURL = vi.fn()
    Object.defineProperty(URL, 'createObjectURL', { value: createObjectURL, configurable: true })
    Object.defineProperty(URL, 'revokeObjectURL', { value: revokeObjectURL, configurable: true })
    return { createObjectURL, revokeObjectURL }
  }

  it('field picker: load template renders grouped checkboxes and selection drives the header preview + download', async () => {
    mockTemplateEndpoint()
    const { createObjectURL } = stubObjectUrl()

    app = createApp(AttendanceView, { mode: 'admin' })
    app.mount(container!)
    await flushUi(6)

    const importSection = findImportSection(container!)
    findButton(importSection, 'Load template').click()
    await flushUi(6)

    const picker = container!.querySelector('[data-testid="attendance-import-field-picker"]') as HTMLElement | null
    expect(picker, 'expected field picker card').toBeTruthy()
    expect(picker!.textContent).toContain('Punch times')

    const preview = () => (container!.querySelector('[data-testid="attendance-import-header-preview"]') as HTMLElement).textContent ?? ''
    expect(preview()).toBe('UserId,日期,工号,姓名,上班1打卡时间,下班1打卡时间,考勤结果,异常原因,考勤组')

    const overtime = Array.from(picker!.querySelectorAll('label')).find(
      candidate => candidate.textContent?.trim() === '加班小时'
    )
    expect(overtime, 'expected 加班小时 option').toBeTruthy()
    ;(overtime!.querySelector('input') as HTMLInputElement).click()
    await flushUi(2)
    expect(preview()).toContain('加班小时')

    findButton(picker!, 'Download template (selected fields)').click()
    await flushUi(2)
    expect(createObjectURL).toHaveBeenCalledTimes(1)
    expect(container!.textContent).toContain('CSV template downloaded (10 columns, with an example row).')
    const downloadedBlob = createObjectURL.mock.calls[0][0] as Blob
    // readAsText strips the BOM during decode (per spec) — check raw bytes.
    const downloadedBytes = await new Promise<Uint8Array>((resolve) => {
      const reader = new FileReader()
      reader.onload = () => resolve(new Uint8Array(reader.result as ArrayBuffer))
      reader.readAsArrayBuffer(downloadedBlob)
    })
    expect([downloadedBytes[0], downloadedBytes[1], downloadedBytes[2]], 'download carries the Excel BOM (EF BB BF)')
      .toEqual([0xef, 0xbb, 0xbf])
    // The download now carries a second (example) row, not an empty line.
    const downloadedText = new TextDecoder('utf-8').decode(downloadedBytes)
    const lines = downloadedText.replace(/^﻿/, '').split('\n').filter(Boolean)
    expect(lines).toHaveLength(2)
    expect(lines[1]).toContain('2026-06-01')
    expect(lines[1]).toContain('EMP001')
    expect(lines[1]).toContain('张三')
    // dataType-derived example on the real wire (review NIT-1): 加班小时 is
    // hours → 8.5 must land in the example row, not just base-column values.
    expect(lines[1]).toContain('8.5')
  })

  it('one-click template download: cold panel uses the server CSV without loading or changing JSON payload', async () => {
    const apiFetchMock = mockTemplateEndpoint()
    const { createObjectURL } = stubObjectUrl()

    app = createApp(AttendanceView, { mode: 'admin' })
    const vm = app.mount(container!)
    await flushUi(6)
    const setupState = (vm as any).$?.setupState as Record<string, unknown>
    const payloadBefore = (setupState.importForm as { payload: string }).payload
    apiFetchMock.mockClear()

    const importSection = findImportSection(container!)
    const download = findButton(importSection, 'Download CSV template')
    expect(download.disabled).toBe(false)
    download.click()
    await flushUi(8)

    expect(apiFetchMock).toHaveBeenCalledTimes(1)
    expect(String(apiFetchMock.mock.calls[0][0])).toBe('/api/attendance/import/template.csv')
    expect(createObjectURL).toHaveBeenCalledTimes(1)
    expect(container!.textContent).toContain('CSV template downloaded.')
    expect((setupState.importForm as { payload: string }).payload).toBe(payloadBefore)

    const downloadedBlob = createObjectURL.mock.calls[0][0] as Blob
    const downloadedBytes = await new Promise<Uint8Array>((resolve) => {
      const reader = new FileReader()
      reader.onload = () => resolve(new Uint8Array(reader.result as ArrayBuffer))
      reader.readAsArrayBuffer(downloadedBlob)
    })
    expect([downloadedBytes[0], downloadedBytes[1], downloadedBytes[2]]).toEqual([0xef, 0xbb, 0xbf])
    const downloadedText = new TextDecoder('utf-8').decode(downloadedBytes).replace(/^\ufeff/, '')
    const fallbackLines = downloadedText.split('\n').filter(Boolean)
    expect(fallbackLines).toHaveLength(2)
    expect(fallbackLines[0]).toBe('UserId,日期,工号,姓名,考勤组,上班1打卡时间,下班1打卡时间,考勤结果,异常原因')
    expect(fallbackLines[1]).toBe('user@example.com,2026-06-01,EMP001,张三,总部日班,2026-06-01 09:00,2026-06-01 18:00,正常,')
  })

  it.each([
    ['HTTP 530', () => textResponse(530, 'tunnel unavailable')],
    ['non-200', () => textResponse(502, 'gateway error')],
    ['fetch exception', () => { throw new Error('network unavailable') }],
    ['empty body', () => textResponse(200, '   ')],
  ])('download falls back to the loaded guide after %s and preserves the edited payload', async (_label, response) => {
    const apiFetchMock = vi.mocked(apiFetch)
    const { createObjectURL } = stubObjectUrl()
    apiFetchMock.mockImplementation(async (path: string) => {
      if (String(path).startsWith('/api/attendance/import/template.csv')) return response()
      return jsonResponse(200, { ok: true, data: { items: [], summary: null } })
    })

    app = createApp(AttendanceView, { mode: 'admin' })
    const vm = app.mount(container!)
    await flushUi(6)
    const setupState = (vm as any).$?.setupState as Record<string, unknown>
    const editedPayload = JSON.stringify({
      source: 'manual',
      mode: 'merge',
      columns: ['UserId', '日期', '自定义映射列'],
      customSetting: 'keep-me',
    }, null, 2)
    ;(setupState.importForm as { payload: string }).payload = editedPayload
    await flushUi(2)
    apiFetchMock.mockClear()

    findButton(findImportSection(container!), 'Download CSV template').click()
    await flushUi(6)

    expect(apiFetchMock.mock.calls.map(call => String(call[0]))).toEqual(['/api/attendance/import/template.csv'])
    expect((setupState.importForm as { payload: string }).payload).toBe(editedPayload)
    expect(createObjectURL).toHaveBeenCalledTimes(1)
    const downloadedBlob = createObjectURL.mock.calls[0][0] as Blob
    const bytes = await new Promise<Uint8Array>((resolve) => {
      const reader = new FileReader()
      reader.onload = () => resolve(new Uint8Array(reader.result as ArrayBuffer))
      reader.readAsArrayBuffer(downloadedBlob)
    })
    expect([bytes[0], bytes[1], bytes[2]]).toEqual([0xef, 0xbb, 0xbf])
    expect(new TextDecoder('utf-8').decode(bytes).replace(/^\ufeff/, '')).toBe(
      'UserId,日期,自定义映射列\nuser@example.com,2026-06-01,\n',
    )
  })

  it.each([
    ['malformed JSON', '{"source":"manual","rows":['],
    ['illegal JSON payload shape', '[]'],
  ])('download from cold panel preserves %s and uses the built-in mapped template', async (_label, editedPayload) => {
    const apiFetchMock = vi.mocked(apiFetch)
    const { createObjectURL } = stubObjectUrl()
    apiFetchMock.mockImplementation(async () => textResponse(530, 'template unavailable'))

    app = createApp(AttendanceView, { mode: 'admin' })
    const vm = app.mount(container!)
    await flushUi(6)
    const setupState = (vm as any).$?.setupState as Record<string, unknown>
    ;(setupState.importForm as { payload: string }).payload = editedPayload
    await flushUi(2)
    apiFetchMock.mockClear()

    findButton(findImportSection(container!), 'Download CSV template').click()
    await flushUi(6)

    expect(apiFetchMock.mock.calls.map(call => String(call[0]))).toEqual(['/api/attendance/import/template.csv'])
    expect((setupState.importForm as { payload: string }).payload).toBe(editedPayload)
    expect(createObjectURL).toHaveBeenCalledTimes(1)
    const downloadedBlob = createObjectURL.mock.calls[0][0] as Blob
    const bytes = await new Promise<Uint8Array>((resolve) => {
      const reader = new FileReader()
      reader.onload = () => resolve(new Uint8Array(reader.result as ArrayBuffer))
      reader.readAsArrayBuffer(downloadedBlob)
    })
    expect([bytes[0], bytes[1], bytes[2]]).toEqual([0xef, 0xbb, 0xbf])
    expect(new TextDecoder('utf-8').decode(bytes).replace(/^\ufeff/, '')).toBe(
      'UserId,日期,工号,姓名,考勤组,上班1打卡时间,下班1打卡时间,考勤结果,异常原因\nuser@example.com,2026-03-23,EMP001,张三,总部日班,2026-03-23 09:00,2026-03-23 18:00,正常,\n',
    )
  })

  async function selectImportCsv(content: string, name = 'attendance.csv') {
    const input = container!.querySelector('#attendance-import-csv') as HTMLInputElement
    expect(input, 'expected csv file input').toBeTruthy()
    const file = new File([content], name, { type: 'text/csv' })
    Object.defineProperty(input, 'files', { value: [file], configurable: true })
    input.dispatchEvent(new Event('change'))
    // FileReader (the jsdom read path) resolves on the macrotask queue, so
    // microtask-only flushes are not enough — poll briefly on real timers.
    for (let i = 0; i < 40; i += 1) {
      await new Promise(resolve => setTimeout(resolve, 5))
      await flushUi(2)
      if (container!.querySelector('[data-testid="attendance-import-recognition"]')) break
    }
  }

  it('column recognition: selecting a csv shows green recognized / grey ignored chips at once', async () => {
    mockTemplateEndpoint()

    app = createApp(AttendanceView, { mode: 'admin' })
    app.mount(container!)
    await flushUi(6)

    await selectImportCsv('姓名,日期,加班小时,自定义列\n张三,2026-06-01,1,x\n')

    const panel = container!.querySelector('[data-testid="attendance-import-recognition"]') as HTMLElement | null
    expect(panel, 'expected recognition panel').toBeTruthy()
    expect(container!.querySelector('[data-testid="attendance-import-recognition-warning"]')).toBeNull()
    const okChipEls = Array.from(panel!.querySelectorAll('.attendance__import-recognition-chip--ok'))
    const okChips = okChipEls.map(chip => chip.textContent?.trim())
    expect(okChips).toContain('加班小时')
    expect(okChips).toContain('日期')
    const overtimeChip = okChipEls.find(chip => chip.textContent?.trim() === '加班小时')
    expect(overtimeChip?.getAttribute('title')).toBe('Imports as a record field')
    const nameChip = okChipEls.find(chip => chip.textContent?.trim() === '姓名')
    expect(nameChip?.getAttribute('title')).toBe('Used for header detection / user matching')
    const greyChips = Array.from(panel!.querySelectorAll('.attendance__import-recognition-chip'))
      .filter(chip => !chip.className.includes('--ok'))
      .map(chip => chip.textContent?.trim())
    expect(greyChips).toEqual(['自定义列'])
  })

  it('column recognition: a csv without a date column shows the red required warning', async () => {
    mockTemplateEndpoint()

    app = createApp(AttendanceView, { mode: 'admin' })
    app.mount(container!)
    await flushUi(6)

    await selectImportCsv('姓名,加班小时\n张三,1\n')

    const warning = container!.querySelector('[data-testid="attendance-import-recognition-warning"]') as HTMLElement | null
    expect(warning, 'expected required-column warning').toBeTruthy()
    expect(warning!.textContent).toContain('No date column found')
  })

  it('race guard: a stale sniff verdict cannot clobber a newer selection in the shell handler', async () => {
    mockTemplateEndpoint()

    app = createApp(AttendanceView, { mode: 'admin' })
    const vm = app.mount(container!)
    await flushUi(6)
    const setupState = (vm as any).$?.setupState as Record<string, any>

    let releaseSlow!: (buffer: ArrayBuffer) => void
    const slowFile = {
      name: 'slow.csv',
      slice: () => ({ arrayBuffer: () => new Promise<ArrayBuffer>(resolve => { releaseSlow = resolve }) }),
    }
    const fastFile = new File(['姓名,日期\n张三,2026-06-01\n'], 'fast.csv', { type: 'text/csv' })

    const sharedInput = { files: [slowFile], value: 'slow.csv' }
    const pending = setupState.handleImportCsvChange({ target: sharedInput })
    sharedInput.files = [fastFile]
    sharedInput.value = 'fast.csv'
    await setupState.handleImportCsvChange({ target: sharedInput })

    releaseSlow(new Uint8Array([0x50, 0x4b, 0x03, 0x04]).buffer)
    await pending
    await flushUi(4)

    expect(unwrapRef<File | null>(setupState.importCsvFile)).toBe(fastFile)
    expect(unwrapRef<string>(setupState.importCsvFileName)).toBe('fast.csv')
    expect(sharedInput.value).toBe('fast.csv')
    expect(container!.textContent).not.toContain('This looks like an Excel file')
  })

  it('advanced options collapse by default; core fields stay visible; toggle expands', async () => {
    mockTemplateEndpoint()

    app = createApp(AttendanceView, { mode: 'admin' })
    app.mount(container!)
    await flushUi(6)

    const advanced = container!.querySelector('[data-testid="attendance-import-advanced"]') as HTMLElement | null
    expect(advanced, 'expected advanced group container').toBeTruthy()
    expect(advanced!.style.display).toBe('none')
    expect(container!.querySelector('#attendance-import-csv'), 'core csv input stays visible').toBeTruthy()
    expect(advanced!.querySelector('#attendance-import-payload'), 'payload JSON lives in advanced').toBeTruthy()

    const toggle = container!.querySelector('[data-testid="attendance-import-advanced-toggle"]') as HTMLButtonElement
    expect(toggle.getAttribute('aria-expanded')).toBe('false')
    toggle.click()
    await flushUi(2)
    expect(advanced!.style.display).not.toBe('none')
    expect(toggle.getAttribute('aria-expanded')).toBe('true')
  })

  it('X1: selecting a real .xlsx converts to CSV — status, hint, recognition, and Load CSV all run on the converted text', async () => {
    mockTemplateEndpoint()

    app = createApp(AttendanceView, { mode: 'admin' })
    const vm = app.mount(container!)
    await flushUi(6)
    const setupState = (vm as any).$?.setupState as Record<string, any>

    const workbook = XLSX.utils.book_new()
    XLSX.utils.book_append_sheet(workbook, XLSX.utils.aoa_to_sheet([
      ['日期', '工号', '姓名', '加班小时', '自定义列'],
      ['2026-06-01', 'EMP001', '张三', '1', 'x'],
    ]), '打卡日报')
    const buffer = XLSX.write(workbook, { type: 'array', bookType: 'xlsx' }) as ArrayBuffer
    const file = new File([buffer], '6月考勤(5).xlsx', {
      type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    })
    const input = container!.querySelector('#attendance-import-csv') as HTMLInputElement
    Object.defineProperty(input, 'files', { value: [file], configurable: true })
    input.dispatchEvent(new Event('change'))
    for (let i = 0; i < 60; i += 1) {
      await new Promise(resolve => setTimeout(resolve, 10))
      await flushUi(2)
      if (container!.querySelector('[data-testid="attendance-import-recognition"]')) break
    }

    expect(container!.textContent).toContain('Excel converted')
    expect(container!.querySelector('[data-testid="attendance-import-converted-hint"]')?.textContent).toContain('打卡日报')
    const panel = container!.querySelector('[data-testid="attendance-import-recognition"]')
    expect(panel, 'recognition runs on converted text').toBeTruthy()
    expect(panel!.textContent).toContain('加班小时')
    expect(container!.querySelector('[data-testid="attendance-import-recognition-warning"]')).toBeNull()

    findButton(findImportSection(container!), 'Load CSV').click()
    await flushUi(6)
    const payload = JSON.parse((setupState.importForm as { payload: string }).payload)
    expect(String(payload.csvText)).toContain('日期,工号,姓名,加班小时,自定义列')
    expect(String(payload.csvText)).toContain('2026-06-01,EMP001,张三,1,x')
  })

  function mockTemplateEndpointWithPrefs(savedKeys: string[]) {
    const prefsPuts: Array<Record<string, unknown>> = []
    const apiFetchMock = vi.mocked(apiFetch)
    apiFetchMock.mockImplementation(async (path: string, init?: RequestInit) => {
      const url = String(path)
      if (url.startsWith('/api/attendance/import/template-prefs')) {
        if (init?.method === 'PUT') {
          prefsPuts.push(JSON.parse(String(init.body ?? '{}')))
          return jsonResponse(200, { ok: true, data: { selectedKeys: [] } })
        }
        return jsonResponse(200, { ok: true, data: { selectedKeys: savedKeys } })
      }
      if (url.startsWith('/api/attendance/import/template')) {
        return jsonResponse(200, {
          ok: true,
          data: {
            payloadExample: {
              source: 'dingtalk_csv',
              mode: 'override',
              columns: ['日期', '工号', '姓名'],
              requiredFields: ['日期'],
            },
            mappingProfiles: [],
            mapping: {
              columns: [
                { sourceField: '上班1打卡时间', targetField: 'firstInAt' },
                { sourceField: '下班1打卡时间', targetField: 'lastOutAt' },
                { sourceField: '考勤结果', targetField: 'status' },
                { sourceField: '加班小时', targetField: 'overtimeHours' },
              ],
            },
          },
        })
      }
      return jsonResponse(200, { ok: true, data: { items: [], summary: null } })
    })
    return { apiFetchMock, prefsPuts }
  }

  it('PR-B: saved picker prefs restore on template load, ghost keys dropped', async () => {
    mockTemplateEndpointWithPrefs(['overtimeHours', 'ghostKey'])

    app = createApp(AttendanceView, { mode: 'admin' })
    const vm = app.mount(container!)
    await flushUi(6)
    findButton(findImportSection(container!), 'Load template').click()
    await flushUi(8)

    const preview = (container!.querySelector('[data-testid="attendance-import-header-preview"]') as HTMLElement).textContent ?? ''
    expect(preview).toBe('UserId,日期,工号,姓名,加班小时')
    // The header builder drops unknown keys anyway — the intersection guard is
    // locked at the SELECTION-SET level, where a ghost key would otherwise hide.
    const setupState = (vm as any).$?.setupState as Record<string, any>
    const selected = Array.from(unwrapRef<Set<string>>(setupState.importTemplateFieldKeys))
    expect(selected).toEqual(['overtimeHours'])
  })

  it('PR-B: toggling persists the selection; reset clears the server record', async () => {
    const { prefsPuts } = mockTemplateEndpointWithPrefs([])

    app = createApp(AttendanceView, { mode: 'admin' })
    app.mount(container!)
    await flushUi(6)
    findButton(findImportSection(container!), 'Load template').click()
    await flushUi(8)

    const picker = container!.querySelector('[data-testid="attendance-import-field-picker"]') as HTMLElement
    const overtime = Array.from(picker.querySelectorAll('label')).find(
      candidate => candidate.textContent?.trim() === '加班小时'
    )
    ;(overtime!.querySelector('input') as HTMLInputElement).click()
    await flushUi(2)
    expect(prefsPuts.length).toBeGreaterThan(0)
    expect(prefsPuts.at(-1)?.selectedKeys).toContain('overtimeHours')

    findButton(picker, 'Reset to default').click()
    await flushUi(2)
    expect(prefsPuts.at(-1)?.selectedKeys).toEqual([])
  })

  it('PR-B hardening: a late restore cannot overwrite what the user just clicked (generation guard)', async () => {
    const apiFetchMock = vi.mocked(apiFetch)
    let releasePrefs!: (value: unknown) => void
    apiFetchMock.mockImplementation(async (path: string, init?: RequestInit) => {
      const url = String(path)
      if (url.startsWith('/api/attendance/import/template-prefs')) {
        if (init?.method === 'PUT') return jsonResponse(200, { ok: true, data: { selectedKeys: [] } })
        return new Promise((resolve) => { releasePrefs = resolve }) as Promise<Response>
      }
      if (url.startsWith('/api/attendance/import/template')) {
        return jsonResponse(200, {
          ok: true,
          data: {
            payloadExample: { source: 'dingtalk_csv', mode: 'override', columns: ['日期', '工号', '姓名'], requiredFields: ['日期'] },
            mappingProfiles: [],
            mapping: { columns: [
              { sourceField: '上班1打卡时间', targetField: 'firstInAt' },
              { sourceField: '加班小时', targetField: 'overtimeHours' },
            ] },
          },
        })
      }
      return jsonResponse(200, { ok: true, data: { items: [], summary: null } })
    })

    app = createApp(AttendanceView, { mode: 'admin' })
    const vm = app.mount(container!)
    await flushUi(6)
    findButton(findImportSection(container!), 'Load template').click()
    await flushUi(6)

    // GET is still pending; the user toggles a field now.
    const setupState = (vm as any).$?.setupState as Record<string, any>
    setupState.toggleImportTemplateField('overtimeHours')
    await flushUi(2)
    const before = Array.from(unwrapRef<Set<string>>(setupState.importTemplateFieldKeys)).sort()

    // Late restore arrives with a different server-side selection — must be dropped.
    releasePrefs(jsonResponse(200, { ok: true, data: { selectedKeys: ['firstInAt'] } }))
    await flushUi(4)
    const after = Array.from(unwrapRef<Set<string>>(setupState.importTemplateFieldKeys)).sort()
    expect(after).toEqual(before)
    expect(after).toContain('overtimeHours')
  })

  it('PR-B hardening: rapid toggles serialize PUTs last-write-wins (no reorder persistence)', async () => {
    const puts: Array<{ payload: Record<string, unknown>; release: (v: unknown) => void }> = []
    const apiFetchMock = vi.mocked(apiFetch)
    apiFetchMock.mockImplementation(async (path: string, init?: RequestInit) => {
      const url = String(path)
      if (url.startsWith('/api/attendance/import/template-prefs')) {
        if (init?.method === 'PUT') {
          return new Promise((resolve) => {
            puts.push({ payload: JSON.parse(String(init.body ?? '{}')), release: resolve })
          }) as Promise<Response>
        }
        return jsonResponse(200, { ok: true, data: { selectedKeys: [] } })
      }
      if (url.startsWith('/api/attendance/import/template')) {
        return jsonResponse(200, {
          ok: true,
          data: {
            payloadExample: { source: 'dingtalk_csv', mode: 'override', columns: ['日期'], requiredFields: ['日期'] },
            mappingProfiles: [],
            mapping: { columns: [
              { sourceField: '上班1打卡时间', targetField: 'firstInAt' },
              { sourceField: '下班1打卡时间', targetField: 'lastOutAt' },
              { sourceField: '加班小时', targetField: 'overtimeHours' },
            ] },
          },
        })
      }
      return jsonResponse(200, { ok: true, data: { items: [], summary: null } })
    })

    app = createApp(AttendanceView, { mode: 'admin' })
    const vm = app.mount(container!)
    await flushUi(6)
    findButton(findImportSection(container!), 'Load template').click()
    await flushUi(6)
    const setupState = (vm as any).$?.setupState as Record<string, any>

    // three rapid changes while the first PUT is held open
    setupState.toggleImportTemplateField('overtimeHours')
    setupState.toggleImportTemplateField('firstInAt')
    setupState.toggleImportTemplateField('lastOutAt')
    await flushUi(2)

    expect(puts).toHaveLength(1)
    puts[0].release(jsonResponse(200, { ok: true, data: { selectedKeys: [] } }))
    await flushUi(4)

    // queued last-write-wins: exactly one follow-up PUT carrying the FINAL set
    expect(puts).toHaveLength(2)
    const finalSet = Array.from(unwrapRef<Set<string>>(setupState.importTemplateFieldKeys)).sort()
    expect((puts[1].payload.selectedKeys as string[]).slice().sort()).toEqual(finalSet)
    puts[1].release(jsonResponse(200, { ok: true, data: { selectedKeys: [] } }))
  })

  it('column formats table: shows required/identity/optional badges, formats, and examples', async () => {
    const apiFetchMock = vi.mocked(apiFetch)
    apiFetchMock.mockImplementation(async (path: string) => {
      const url = String(path)
      if (url.startsWith('/api/attendance/import/template-prefs')) {
        return jsonResponse(200, { ok: true, data: { selectedKeys: [] } })
      }
      if (url.startsWith('/api/attendance/import/template')) {
        return jsonResponse(200, {
          ok: true,
          data: {
            payloadExample: { source: 'dingtalk_csv', mode: 'override', columns: ['日期', '工号', '姓名'], requiredFields: ['日期'] },
            mappingProfiles: [],
            mapping: { columns: [
              { sourceField: '上班1打卡时间', targetField: 'firstInAt', dataType: 'datetime' },
              { sourceField: '加班小时', targetField: 'overtimeHours', dataType: 'hours' },
              { sourceField: '考勤结果', targetField: 'status', dataType: 'string' },
            ] },
          },
        })
      }
      return jsonResponse(200, { ok: true, data: { items: [], summary: null } })
    })

    app = createApp(AttendanceView, { mode: 'admin' })
    app.mount(container!)
    await flushUi(6)
    findButton(findImportSection(container!), 'Load template').click()
    await flushUi(8)

    const table = container!.querySelector('[data-testid="attendance-import-column-formats"]') as HTMLElement | null
    expect(table, 'expected column formats table').toBeTruthy()
    const rowText = (col: string) => {
      const codes = Array.from(table!.querySelectorAll('tbody tr'))
      const row = codes.find(tr => tr.querySelector('td code')?.textContent?.trim() === col)
      return row?.textContent ?? ''
    }
    // required date column with its exact format + example
    const dateRow = rowText('日期')
    expect(dateRow).toContain('Required')
    expect(dateRow).toContain('YYYY-MM-DD')
    expect(dateRow).toContain('2026-06-01')
    // identity pair
    expect(rowText('工号')).toContain('ID (one of)')
    expect(rowText('姓名')).toContain('ID (one of)')
    // optional supported column with dataType-derived format + example
    const overtimeRow = rowText('加班小时')
    expect(overtimeRow).toContain('Optional')
    expect(overtimeRow).toContain('8.5')
    // datetime format
    expect(rowText('上班1打卡时间')).toContain('HH:mm')
  })

  it('import preview: missing-default-rule copy on the banner and task card', async () => {
    const copy = missingDefaultRuleCopy()
    const apiFetchMock = vi.mocked(apiFetch)
    apiFetchMock.mockImplementation(async (path: string) => {
      const url = String(path)
      if (url.startsWith('/api/attendance/import/prepare')) {
        return jsonResponse(200, {
          ok: true,
          data: { commitToken: 'token-default-required', expiresAt: '2099-01-01T00:00:00.000Z' },
        })
      }
      if (url.startsWith('/api/attendance/import/preview')) {
        return jsonResponse(422, {
          ok: false,
          error: { code: 'ATTENDANCE_TIMEZONE_DEFAULT_REQUIRED', message: 'PRIVATE_SENTINEL' },
        })
      }
      return jsonResponse(200, { ok: true, data: { items: [], summary: null } })
    })

    app = createApp(AttendanceView, { mode: 'admin' })
    app.mount(container!)
    await flushUi(6)
    findButton(findImportSection(container!), 'Preview').click()
    await vi.waitFor(() => expect(container!.textContent).toContain(copy))

    const banner = container!.querySelector<HTMLElement>('.attendance__status-block--admin')!
    expect(banner.querySelector('.attendance__status--error')?.textContent?.trim()).toBe(copy)
    expect(banner.textContent).toContain('Code: ATTENDANCE_TIMEZONE_DEFAULT_REQUIRED')
    expect(banner.querySelector('button')).toBeNull()
    expect(banner.textContent).not.toContain('Retry preview')
    const taskCard = Array.from(container!.querySelectorAll('.attendance__status'))
      .find(node => node.textContent?.includes('Preview task'))
    expect(taskCard?.textContent).toContain(copy)
    expect(taskCard?.textContent).not.toContain('PRIVATE_SENTINEL')
    expect(container!.textContent).not.toContain('PRIVATE_SENTINEL')
  })

  it('import preview: chunked failure keeps the server code for the task card', async () => {
    const copy = missingDefaultRuleCopy()
    const apiFetchMock = vi.mocked(apiFetch)
    apiFetchMock.mockImplementation(async (path: string) => {
      const url = String(path)
      if (url.startsWith('/api/attendance/import/prepare')) {
        return jsonResponse(200, {
          ok: true,
          data: { commitToken: 'token-chunk', expiresAt: '2099-01-01T00:00:00.000Z' },
        })
      }
      if (url.startsWith('/api/attendance/import/preview')) {
        return jsonResponse(422, {
          ok: false,
          error: { code: 'ATTENDANCE_TIMEZONE_DEFAULT_REQUIRED', message: 'PRIVATE_SENTINEL' },
        })
      }
      return jsonResponse(200, { ok: true, data: { items: [], summary: null } })
    })

    app = createApp(AttendanceView, { mode: 'admin' })
    const vm = app.mount(container!)
    await flushUi(6)
    const setupState = (vm as any).$?.setupState as Record<string, any>
    const rows = Array.from({ length: 10000 }, () => ({ workDate: '2026-03-01', userId: 'user-1' }))
    setupState.importForm.payload = JSON.stringify({ source: 'manual', rows })
    await flushUi(2)
    findButton(findImportSection(container!), 'Preview').click()
    await vi.waitFor(() => expect(container!.textContent).toContain(copy))

    const taskCard = Array.from(container!.querySelectorAll('.attendance__status'))
      .find(node => node.textContent?.includes('Chunked preview task'))
    expect(taskCard?.textContent).toContain(copy)
    expect(taskCard?.textContent).not.toContain('Failed to preview chunk')
    expect(taskCard?.textContent).not.toContain('PRIVATE_SENTINEL')
    const banner = container!.querySelector<HTMLElement>('.attendance__status-block--admin')!
    expect(banner.querySelector('.attendance__status--error')?.textContent?.trim()).toBe(copy)
    expect(banner.textContent).toContain('Code: ATTENDANCE_TIMEZONE_DEFAULT_REQUIRED')
    expect(banner.querySelector('button')).toBeNull()
    expect(container!.textContent).not.toContain('PRIVATE_SENTINEL')
  })

  it('async import job: missing-default-rule copy on the banner and job card', async () => {
    const copy = missingDefaultRuleCopy()
    const stored = JSON.stringify({
      code: 'ATTENDANCE_TIMEZONE_DEFAULT_REQUIRED',
      message: 'PRIVATE_SENTINEL',
    })
    const apiFetchMock = vi.mocked(apiFetch)
    apiFetchMock.mockImplementation(async (path: string) => {
      const url = String(path)
      if (url.startsWith('/api/attendance/import/prepare')) {
        return jsonResponse(200, {
          ok: true,
          data: { commitToken: 'token-async', expiresAt: '2099-01-01T00:00:00.000Z' },
        })
      }
      if (url.startsWith('/api/attendance/import/preview-async')) {
        return jsonResponse(200, {
          ok: true,
          data: {
            job: {
              id: 'job-default-required',
              batchId: 'batch-default-required',
              status: 'queued',
              progress: 0,
              total: 1,
              kind: 'preview',
            },
          },
        })
      }
      if (url.startsWith('/api/attendance/import/jobs/')) {
        return jsonResponse(200, {
          ok: true,
          data: {
            id: 'job-default-required',
            batchId: 'batch-default-required',
            status: 'failed',
            progress: 0,
            total: 1,
            kind: 'preview',
            error: stored,
          },
        })
      }
      return jsonResponse(200, { ok: true, data: { items: [], summary: null } })
    })

    app = createApp(AttendanceView, { mode: 'admin' })
    const vm = app.mount(container!)
    await flushUi(6)
    const setupState = (vm as any).$?.setupState as Record<string, any>
    setupState.importForm.payload = JSON.stringify({
      source: 'manual',
      csvFileId: 'csv-file-default-required',
    })
    await flushUi(2)
    findButton(findImportSection(container!), 'Preview').click()
    await vi.waitFor(() => expect(container!.textContent).toContain(copy))
    await flushUi()

    const banner = container!.querySelector<HTMLElement>('.attendance__status-block--admin')!
    expect(banner.querySelector('.attendance__status--error')?.textContent?.trim()).toBe(copy)
    expect(banner.textContent).toContain('Code: IMPORT_JOB_FAILED')
    expect(banner.querySelector('button')).toBeNull()
    expect(banner.textContent).not.toContain('Retry import')
    expect(banner.textContent).not.toContain('Inspect job error details')
    const jobCard = Array.from(container!.querySelectorAll('.attendance__status'))
      .find(node => node.textContent?.includes('Async preview job'))
    expect(jobCard?.textContent).toContain(`Error: ${copy}`)
    expect(jobCard?.textContent).not.toContain(stored)
    expect(container!.textContent).not.toContain('PRIVATE_SENTINEL')
  })

  it.each(['en', 'zh-CN'])('import preview: invalid-zone copy on the task card, not the banner (%s)', async (locale) => {
    const previousLocale = useLocale().locale.value
    useLocale().setLocale(locale)
    try {
      const copy = timezoneCopy('ATTENDANCE_TIMEZONE_INVALID_ZONE', locale)
      const apiFetchMock = vi.mocked(apiFetch)
      apiFetchMock.mockImplementation(async (path: string) => {
        const url = String(path)
        if (url.startsWith('/api/attendance/import/prepare')) {
          return jsonResponse(200, {
            ok: true,
            data: { commitToken: 'token-invalid-zone', expiresAt: '2099-01-01T00:00:00.000Z' },
          })
        }
        if (url.startsWith('/api/attendance/import/preview')) {
          return jsonResponse(422, {
            ok: false,
            error: { code: 'ATTENDANCE_TIMEZONE_INVALID_ZONE', message: 'PRIVATE_SENTINEL' },
          })
        }
        return jsonResponse(200, { ok: true, data: { items: [], summary: null } })
      })

      app = createApp(AttendanceView, { mode: 'admin' })
      app.mount(container!)
      await flushUi(6)
      const previewLabel = locale === 'zh-CN' ? '预览' : 'Preview'
      findButton(findImportSection(container!, locale), previewLabel).click()
      await vi.waitFor(() => expect(container!.textContent).toContain(copy))
      await flushUi()

      const taskTitle = locale === 'zh-CN' ? '预览任务' : 'Preview task'
      const taskCard = Array.from(container!.querySelectorAll('.attendance__status'))
        .find(node => node.textContent?.includes(taskTitle))
      expect(taskCard?.textContent).toContain(copy)
      expect(taskCard?.textContent).not.toContain('PRIVATE_SENTINEL')
      const banner = container!.querySelector<HTMLElement>('.attendance__status-block--admin')!
      expect(banner.textContent).not.toContain(copy)
      expect(banner.querySelector('button')?.textContent?.trim()).toBe(
        locale === 'zh-CN' ? '重试预览' : 'Retry preview',
      )
    } finally {
      useLocale().setLocale(previousLocale)
    }
  })

  it('import preview: chunked failure shows the invalid-zone copy on the task card', async () => {
    const copy = timezoneCopy('ATTENDANCE_TIMEZONE_INVALID_ZONE', 'en')
    const apiFetchMock = vi.mocked(apiFetch)
    apiFetchMock.mockImplementation(async (path: string) => {
      const url = String(path)
      if (url.startsWith('/api/attendance/import/prepare')) {
        return jsonResponse(200, {
          ok: true,
          data: { commitToken: 'token-chunk-invalid-zone', expiresAt: '2099-01-01T00:00:00.000Z' },
        })
      }
      if (url.startsWith('/api/attendance/import/preview')) {
        return jsonResponse(422, {
          ok: false,
          error: { code: 'ATTENDANCE_TIMEZONE_INVALID_ZONE', message: 'PRIVATE_SENTINEL' },
        })
      }
      return jsonResponse(200, { ok: true, data: { items: [], summary: null } })
    })

    app = createApp(AttendanceView, { mode: 'admin' })
    const vm = app.mount(container!)
    await flushUi(6)
    const setupState = (vm as any).$?.setupState as Record<string, any>
    const rows = Array.from({ length: 10000 }, () => ({ workDate: '2026-03-01', userId: 'user-1' }))
    setupState.importForm.payload = JSON.stringify({ source: 'manual', rows })
    await flushUi(2)
    findButton(findImportSection(container!), 'Preview').click()
    await vi.waitFor(() => expect(container!.textContent).toContain(copy))
    await flushUi()

    const taskCard = Array.from(container!.querySelectorAll('.attendance__status'))
      .find(node => node.textContent?.includes('Chunked preview task'))
    expect(taskCard?.textContent).toContain(copy)
    expect(taskCard?.textContent).not.toContain('Failed to preview chunk')
    expect(taskCard?.textContent).not.toContain('PRIVATE_SENTINEL')
    const banner = container!.querySelector<HTMLElement>('.attendance__status-block--admin')!
    expect(banner.textContent).not.toContain(copy)
    expect(banner.querySelector('button')?.textContent?.trim()).toBe('Retry preview')
  })

  it.each(['en', 'zh-CN'])('async import job: invalid-zone copy on the banner and job card (%s)', async (locale) => {
    const previousLocale = useLocale().locale.value
    useLocale().setLocale(locale)
    try {
      const copy = timezoneCopy('ATTENDANCE_TIMEZONE_INVALID_ZONE', locale)
      const stored = JSON.stringify({
        code: 'ATTENDANCE_TIMEZONE_INVALID_ZONE',
        message: 'PRIVATE_SENTINEL',
      })
      const apiFetchMock = vi.mocked(apiFetch)
      apiFetchMock.mockImplementation(async (path: string) => {
        const url = String(path)
        if (url.startsWith('/api/attendance/import/prepare')) {
          return jsonResponse(200, {
            ok: true,
            data: { commitToken: 'token-async-invalid-zone', expiresAt: '2099-01-01T00:00:00.000Z' },
          })
        }
        if (url.startsWith('/api/attendance/import/preview-async')) {
          return jsonResponse(200, {
            ok: true,
            data: {
              job: {
                id: 'job-invalid-zone',
                batchId: 'batch-invalid-zone',
                status: 'queued',
                progress: 0,
                total: 1,
                kind: 'preview',
              },
            },
          })
        }
        if (url.startsWith('/api/attendance/import/jobs/')) {
          return jsonResponse(200, {
            ok: true,
            data: {
              id: 'job-invalid-zone',
              batchId: 'batch-invalid-zone',
              status: 'failed',
              progress: 0,
              total: 1,
              kind: 'preview',
              error: stored,
            },
          })
        }
        return jsonResponse(200, { ok: true, data: { items: [], summary: null } })
      })

      app = createApp(AttendanceView, { mode: 'admin' })
      const vm = app.mount(container!)
      await flushUi(6)
      const setupState = (vm as any).$?.setupState as Record<string, any>
      setupState.importForm.payload = JSON.stringify({
        source: 'manual',
        csvFileId: 'csv-file-invalid-zone',
      })
      await flushUi(2)
      const previewLabel = locale === 'zh-CN' ? '预览' : 'Preview'
      findButton(findImportSection(container!, locale), previewLabel).click()
      await vi.waitFor(() => expect(container!.textContent).toContain(copy))
      await flushUi()

      const hint = locale === 'zh-CN'
        ? '请先查看任务错误详情，再重试导入。'
        : 'Inspect job error details, then retry import.'
      const retry = locale === 'zh-CN' ? '重试导入' : 'Retry import'
      const banner = container!.querySelector<HTMLElement>('.attendance__status-block--admin')!
      expect(banner.querySelector('.attendance__status--error')?.textContent?.trim()).toBe(copy)
      expect(banner.textContent).toContain(hint)
      expect(banner.querySelector('button')?.textContent?.trim()).toBe(retry)
      const errorLabel = locale === 'zh-CN' ? '错误' : 'Error'
      const jobTitle = locale === 'zh-CN' ? '异步预览任务' : 'Async preview job'
      const jobCard = Array.from(container!.querySelectorAll('.attendance__status'))
        .find(node => node.textContent?.includes(jobTitle))
      expect(jobCard?.textContent).toContain(`${errorLabel}: ${copy}`)
      expect(jobCard?.textContent).not.toContain(stored)
      const taskTitle = locale === 'zh-CN' ? '预览任务' : 'Preview task'
      const taskCard = Array.from(container!.querySelectorAll('.attendance__status'))
        .find(node => node.querySelector('.attendance__requests-header span')?.textContent?.trim() === taskTitle)
      expect(taskCard?.textContent).toContain(copy)
      expect(container!.textContent).not.toContain('PRIVATE_SENTINEL')
    } finally {
      useLocale().setLocale(previousLocale)
    }
  })

  it('async import job: a plain-string stored error shows the missing-default-rule copy on the job card', async () => {
    const copy = missingDefaultRuleCopy()
    const stored = 'ATTENDANCE_TIMEZONE_DEFAULT_REQUIRED'
    const apiFetchMock = vi.mocked(apiFetch)
    apiFetchMock.mockImplementation(async (path: string) => {
      const url = String(path)
      if (url.startsWith('/api/attendance/import/prepare')) {
        return jsonResponse(200, {
          ok: true,
          data: { commitToken: 'token-async-plain', expiresAt: '2099-01-01T00:00:00.000Z' },
        })
      }
      if (url.startsWith('/api/attendance/import/preview-async')) {
        return jsonResponse(200, {
          ok: true,
          data: {
            job: {
              id: 'job-plain-default-required',
              batchId: 'batch-plain-default-required',
              status: 'queued',
              progress: 0,
              total: 1,
              kind: 'preview',
            },
          },
        })
      }
      if (url.startsWith('/api/attendance/import/jobs/')) {
        return jsonResponse(200, {
          ok: true,
          data: {
            id: 'job-plain-default-required',
            batchId: 'batch-plain-default-required',
            status: 'failed',
            progress: 0,
            total: 1,
            kind: 'preview',
            error: stored,
          },
        })
      }
      return jsonResponse(200, { ok: true, data: { items: [], summary: null } })
    })

    app = createApp(AttendanceView, { mode: 'admin' })
    const vm = app.mount(container!)
    await flushUi(6)
    const setupState = (vm as any).$?.setupState as Record<string, any>
    setupState.importForm.payload = JSON.stringify({
      source: 'manual',
      csvFileId: 'csv-file-plain-default-required',
    })
    await flushUi(2)
    findButton(findImportSection(container!), 'Preview').click()
    await vi.waitFor(() => expect(container!.textContent).toContain(copy))
    await flushUi()

    const jobCard = Array.from(container!.querySelectorAll('.attendance__status'))
      .find(node => node.textContent?.includes('Async preview job'))
    expect(jobCard?.textContent).toContain(`Error: ${copy}`)
  })

  const planChangedCode = 'ATTENDANCE_IMPORT_LEGACY_PLAN_PRECONDITION_CHANGED'

  // Literal pins: not derived from the helper under test.
  function planChangedCopy(locale: string): string {
    return locale === 'zh-CN'
      ? '导入期间，部分考勤记录已被改动（例如有人打卡、审批通过，或某天的时区已冻结），本次导入没有写入任何数据。请重新预览后再导入；如再次出现，请联系考勤管理员。'
      : 'Some attendance records changed while this import was being applied (for example a punch, an approval, or a day\'s timezone being frozen). Nothing was written. Preview the file again, then import. If this message appears again, ask an attendance administrator.'
  }

  function mockAsyncCommitJob(job: Record<string, unknown>) {
    vi.mocked(apiFetch).mockImplementation(async (path: string) => {
      const url = String(path)
      if (url.startsWith('/api/attendance/import/prepare')) {
        return jsonResponse(200, {
          ok: true,
          data: { commitToken: 'token-async-commit', expiresAt: '2099-01-01T00:00:00.000Z' },
        })
      }
      if (url.startsWith('/api/attendance/import/commit-async')) {
        return jsonResponse(200, {
          ok: true,
          data: {
            job: { id: 'job-commit', batchId: 'batch-commit', status: 'queued', progress: 0, total: 1, kind: 'commit' },
          },
        })
      }
      if (url.startsWith('/api/attendance/import/jobs/')) {
        return jsonResponse(200, {
          ok: true,
          data: { id: 'job-commit', batchId: 'batch-commit', status: 'failed', progress: 0, total: 1, kind: 'commit', ...job },
        })
      }
      return jsonResponse(200, { ok: true, data: { items: [], summary: null } })
    })
  }

  async function runMergeImport(payload: Record<string, unknown>) {
    app = createApp(AttendanceView, { mode: 'admin' })
    const vm = app.mount(container!)
    await flushUi(6)
    const setupState = (vm as any).$?.setupState as Record<string, any>
    setupState.importMode = 'merge'
    setupState.importForm.payload = JSON.stringify(payload)
    await flushUi(2)
    findImportSection(container!, useLocale().locale.value).querySelector<HTMLButtonElement>('[data-import-run]')!.click()
  }

  it.each(['en', 'zh-CN'])('import commit: records-changed 409 shows the fixed sentence on the banner (%s)', async (locale) => {
    const previousLocale = useLocale().locale.value
    useLocale().setLocale(locale)
    try {
      const copy = planChangedCopy(locale)
      vi.mocked(apiFetch).mockImplementation(async (path: string) => {
        const url = String(path)
        if (url.startsWith('/api/attendance/import/prepare')) {
          return jsonResponse(200, {
            ok: true,
            data: { commitToken: 'token-plan-changed', expiresAt: '2099-01-01T00:00:00.000Z' },
          })
        }
        if (url.startsWith('/api/attendance/import/commit')) {
          return jsonResponse(409, { ok: false, error: { code: planChangedCode, message: planChangedCode } })
        }
        return jsonResponse(200, { ok: true, data: { items: [], summary: null } })
      })

      await runMergeImport({ source: 'manual', rows: [{ userId: 'user-1', workDate: '2026-03-01' }] })
      await vi.waitFor(() => expect(container!.textContent).toContain(copy))
      await flushUi()

      const banner = container!.querySelector<HTMLElement>('.attendance__status-block--admin')!
      expect(banner.querySelector('.attendance__status--error')?.textContent?.trim()).toBe(copy)
      expect(banner.textContent).toContain(planChangedCode)
      expect(banner.querySelector('button')?.textContent?.trim()).toBe(locale === 'zh-CN' ? '重试导入' : 'Retry import')
      expect(banner.textContent).not.toContain(locale === 'zh-CN' ? '请刷新数据后重试。' : 'Refresh the data and try again.')
    } finally {
      useLocale().setLocale(previousLocale)
    }
  })

  it.each(['en', 'zh-CN'])('async import job: a records-changed refusal shows the fixed sentence on the banner and job card (%s)', async (locale) => {
    const previousLocale = useLocale().locale.value
    useLocale().setLocale(locale)
    try {
      const copy = planChangedCopy(locale)
      mockAsyncCommitJob({ error: null, executionReasonCode: planChangedCode })

      await runMergeImport({ source: 'manual', csvFileId: 'csv-file-plan-changed' })
      await vi.waitFor(() => expect(container!.textContent).toContain(copy))
      await flushUi()

      const banner = container!.querySelector<HTMLElement>('.attendance__status-block--admin')!
      expect(banner.querySelector('.attendance__status--error')?.textContent?.trim()).toBe(copy)
      expect(banner.textContent).toContain('IMPORT_JOB_FAILED')
      expect(banner.textContent).toContain(locale === 'zh-CN'
        ? '请先查看任务错误详情，再重试导入。'
        : 'Inspect job error details, then retry import.')
      expect(banner.querySelector('button')?.textContent?.trim()).toBe(locale === 'zh-CN' ? '重试导入' : 'Retry import')
      const jobTitle = locale === 'zh-CN' ? '异步导入任务' : 'Async import job'
      const errorLabel = locale === 'zh-CN' ? '错误' : 'Error'
      const jobCard = Array.from(container!.querySelectorAll('.attendance__status'))
        .find(node => node.querySelector('.attendance__requests-header span')?.textContent?.trim() === jobTitle)
      expect(jobCard?.textContent).toContain(`${errorLabel}: ${copy}`)
      expect(container!.textContent).not.toContain(locale === 'zh-CN' ? '导入任务失败' : 'Import job failed')
    } finally {
      useLocale().setLocale(previousLocale)
    }
  })

  it.each([
    { label: 'another reason, no stored error', job: { error: null, executionReasonCode: 'SEGMENT_CALCULATION_SUSPENDED' }, banner: 'Import job failed', card: null },
    { label: 'records-changed reason, stored error', job: { error: 'Worker stopped unexpectedly', executionReasonCode: planChangedCode }, banner: 'Worker stopped unexpectedly', card: 'Error: Worker stopped unexpectedly' },
  ])('async import job: other failures keep today\'s text ($label)', async ({ job, banner: bannerText, card }) => {
    mockAsyncCommitJob(job)

    await runMergeImport({ source: 'manual', csvFileId: 'csv-file-other-failure' })
    await vi.waitFor(() => expect(container!.textContent).toContain(bannerText))
    await flushUi()

    const banner = container!.querySelector<HTMLElement>('.attendance__status-block--admin')!
    expect(banner.querySelector('.attendance__status--error')?.textContent?.trim()).toBe(bannerText)
    expect(banner.querySelector('button')?.textContent?.trim()).toBe('Retry import')
    const jobCard = Array.from(container!.querySelectorAll('.attendance__status'))
      .find(node => node.querySelector('.attendance__requests-header span')?.textContent?.trim() === 'Async import job')
    expect(jobCard).toBeTruthy()
    if (card) expect(jobCard?.textContent).toContain(card)
    else expect(jobCard?.textContent).not.toContain('Error:')
    expect(container!.textContent).not.toContain(planChangedCopy('en'))
  })
})
