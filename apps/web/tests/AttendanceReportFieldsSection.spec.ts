import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createApp, h, nextTick, ref, type App } from 'vue'
import AttendanceReportFieldsSection from '../src/views/attendance/AttendanceReportFieldsSection.vue'
import { apiFetch } from '../src/utils/api'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { load as loadYaml } from 'js-yaml'
import { attendanceSessionGuardKey, createAttendanceSessionGuard } from '../src/composables/useAttendanceSessionGuard'
import { attendanceTimezoneErrorMessage } from '../src/views/attendance/attendanceTimezoneError'

vi.mock('../src/utils/api', () => ({
  apiFetch: vi.fn(),
}))

function jsonResponse(status: number, payload: unknown): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => payload,
    text: async () => JSON.stringify(payload),
  } as unknown as Response
}

async function flushUi(cycles = 5): Promise<void> {
  for (let i = 0; i < cycles; i += 1) {
    await Promise.resolve()
    await nextTick()
  }
}

function populatedCatalogPayload() {
  return {
    ok: true,
    data: {
      categories: [
        { id: 'fixed', label: '固定字段', sortOrder: 10 },
        { id: 'basic', label: '基础字段', sortOrder: 20 },
        { id: 'attendance', label: '出勤统计字段', sortOrder: 30 },
        { id: 'anomaly', label: '异常统计字段', sortOrder: 40 },
        { id: 'leave', label: '请假统计字段', sortOrder: 50 },
        { id: 'overtime', label: '加班统计字段', sortOrder: 60 },
      ],
      items: [
        { code: 'employee_name', name: '姓名', category: 'fixed', categoryLabel: '固定字段', source: 'system', unit: 'text', enabled: true, reportVisible: true, sortOrder: 1001, dingtalkFieldName: '姓名', description: '员工姓名', internalKey: 'employee.name', systemDefined: true },
        { code: 'punch_result', name: '打卡结果', category: 'basic', categoryLabel: '基础字段', source: 'system', unit: 'text', enabled: true, reportVisible: true, sortOrder: 2001, dingtalkFieldName: '打卡结果', description: '打卡是否正常', internalKey: 'record.punchResult', systemDefined: true },
        { code: 'attendance_days', name: '出勤天数', category: 'attendance', categoryLabel: '出勤统计字段', source: 'system', unit: 'days', enabled: true, reportVisible: true, sortOrder: 3001, dingtalkFieldName: '出勤天数', description: '有效出勤天数', internalKey: 'summary.attendanceDays', systemDefined: true },
        { code: 'late_count', name: '迟到次数', category: 'anomaly', categoryLabel: '异常统计字段', source: 'system', unit: 'count', enabled: true, reportVisible: false, sortOrder: 4001, dingtalkFieldName: '迟到次数', description: '迟到次数', internalKey: 'summary.lateCount', configured: true, systemDefined: true, formulaEnabled: true, formulaExpression: '={late_duration}+{early_leave_duration}', formulaScope: 'record', formulaOutputType: 'number', formulaValid: true, formulaError: null, formulaReferences: ['early_leave_duration', 'late_duration'] },
        { code: 'leave_duration', name: '请假时长', category: 'leave', categoryLabel: '请假统计字段', source: 'system', unit: 'minutes', enabled: true, reportVisible: true, sortOrder: 5001, dingtalkFieldName: '请假时长', description: '请假分钟数', internalKey: 'summary.leaveMinutes', systemDefined: true },
        { code: 'workday_overtime_duration', name: '工作日加班时长', category: 'overtime', categoryLabel: '加班统计字段', source: 'system', unit: 'minutes', enabled: false, reportVisible: true, sortOrder: 6001, dingtalkFieldName: '工作日加班时长', description: '工作日加班分钟数', internalKey: 'summary.workdayOvertimeMinutes', systemDefined: true },
      ],
      multitable: {
        available: true,
        degraded: false,
        projectId: 'org-1:attendance',
        objectId: 'attendance_report_field_catalog',
        baseId: 'base-1',
        sheetId: 'sheet-1',
        viewId: 'view-1',
        seeded: 0,
        existing: 6,
        recordCount: 6,
      },
      reportFieldConfig: {
        fieldsFingerprint: {
          algorithm: 'sha1',
          value: 'unit-test-report-fields-fingerprint',
          fieldCount: 6,
          codes: [
            'employee_name',
            'punch_result',
            'attendance_days',
            'late_count',
            'leave_duration',
            'workday_overtime_duration',
          ],
        },
        formulaDependencyGraph: {
          formulaFieldCount: 1,
          edgeCount: 2,
          blockedFormulaReferenceCount: 0,
          hasCycles: false,
          nodes: [
            { code: 'late_count', name: '迟到次数', formulaValid: true, formulaError: null, referenceCount: 2 },
          ],
          edges: [
            { from: 'late_count', to: 'early_leave_duration', type: 'field' },
            { from: 'late_count', to: 'late_duration', type: 'field' },
          ],
          blockedFormulaReferences: [],
          cycles: [],
        },
      },
    },
  }
}

function formulaEditorPayload(expression = '={late_duration}+1', scope = 'record') {
  const payload = populatedCatalogPayload() as any
  payload.data.items = [
    ...payload.data.items,
    {
      code: 'net_anomaly_minutes',
      name: '异常净时长',
      category: 'anomaly',
      categoryLabel: '异常统计字段',
      source: 'custom',
      unit: 'minutes',
      enabled: true,
      reportVisible: true,
      sortOrder: 4500,
      dingtalkFieldName: '异常净时长',
      description: '自定义公式字段',
      internalKey: 'formula.net_anomaly_minutes',
      configured: true,
      systemDefined: false,
      formulaEnabled: true,
      formulaExpression: expression,
      formulaScope: scope,
      formulaOutputType: 'duration_minutes',
      formulaValid: true,
      formulaError: null,
      formulaReferences: ['late_duration'],
    },
  ]
  payload.data.reportFieldConfig.fieldsFingerprint.fieldCount = payload.data.items.length
  payload.data.reportFieldConfig.fieldsFingerprint.codes = payload.data.items.map((item: { code: string }) => item.code)
  return payload
}

describe('AttendanceReportFieldsSection', () => {
  it('is explicitly selected by both executable CI lanes and the attendance classifier', () => {
    const filename = 'tests/AttendanceReportFieldsSection.spec.ts'
    const workflow = loadYaml(readFileSync(resolve(process.cwd(), '../../.github/workflows/attendance-web-guard.yml'), 'utf8')) as {
      on: { push: { paths: string[] } }
      jobs: Record<string, { steps: Array<{ name?: string; run?: string }> }>
    }
    const runs = Object.values(workflow.jobs).flatMap(job => job.steps).filter(step => step.run).map(step => step.run!)
    const args = (source: string) => source.replace(/\\\r?\n/g, ' ').split('\n')
      .map(line => line.replace(/#.*$/, '').trim()).filter(line => /^(?:exec )?(?:npx|pnpm\s+--filter\s+@metasheet\/web\s+exec)\s+vitest run\s/.test(line))
      .flatMap(line => line.split(/\bvitest run\s+/)[1].trim().split(/\s+/))
    expect(runs.flatMap(args)).toContain(filename)
    expect(args(readFileSync(resolve(process.cwd(), 'scripts/run-required-web-tests.sh'), 'utf8'))).toContain(filename)
    for (const path of [`apps/web/${filename}`, 'plugins/plugin-attendance/index.cjs', 'plugins/plugin-attendance/lib/attendance-report-cleaning-proposal.cjs']) {
      expect(workflow.on.push.paths).toContain(path)
      expect(runs.some(run => run.includes('case "$path" in') && run.includes(`${path}|`))).toBe(true)
    }
  })
  let app: App<Element> | null = null
  let container: HTMLDivElement | null = null
  let sessionIdentity = 'actor:org-1:epoch1'
  let sessionGuard: ReturnType<typeof createAttendanceSessionGuard>

  beforeEach(() => {
    vi.clearAllMocks()
    sessionIdentity = 'actor:org-1:epoch1'
    sessionGuard = createAttendanceSessionGuard('org-1', () => sessionIdentity)
    container = document.createElement('div')
    document.body.appendChild(container)
  })

  afterEach(() => {
    if (app) app.unmount()
    if (container) container.remove()
    app = null
    container = null
  })

  const formatDateTime = (value: string | null | undefined) => (value ? `stamp(${value})` : '--')

  function mountSection(orgId = 'org-1') {
    app = createApp(AttendanceReportFieldsSection, {
      tr: (en: string) => en,
      orgId,
      formatDateTime,
    })
    app.provide(attendanceSessionGuardKey, sessionGuard)
    app.mount(container!)
  }

  it.each(['pending', 'consumed', 'denied'])('reviews a pending cleaning proposal with %s outcome and sends only the reviewed version', async (outcome) => {
    const catalog = populatedCatalogPayload() as any
    catalog.data.cleaningReview = { enabled: true, orgId: 'org-1', sheetId: 'sheet-daily',
      fieldIds: { cleaning_requested: 'fld_requested', cleaning_reason: 'fld_reason', employee_name: 'fld_name', work_date: 'fld_date' } }
    vi.mocked(apiFetch).mockImplementation(async (url) => {
      if (String(url).includes('/cleaning-apply')) return outcome === 'denied'
        ? jsonResponse(403, { ok: false, error: { message: 'SENSITIVE_SERVER_DETAIL' } })
        : jsonResponse(200, { ok: true, data: { cleaningState: outcome === 'pending' ? 'applied_pending_cleanup' : 'consumed' } })
      if (String(url).startsWith('/api/multitable/records?')) return jsonResponse(200, { ok: true, data: { records: [
        { id: 'rec_test', version: 7, data: { fld_requested: true, fld_reason: 'Verified correction', fld_name: 'Synthetic employee', fld_date: '2026-09-01' } },
      ], hasMore: false } })
      return jsonResponse(200, catalog)
    })
    mountSection()
    await flushUi()
    const load = container!.querySelector<HTMLButtonElement>('[data-cleaning-load]')
    expect(load).not.toBeNull()
    load!.click()
    await flushUi()
    expect(container!.textContent).toContain('Verified correction')
    container!.querySelector<HTMLButtonElement>('[data-cleaning-review]')!.click()
    await flushUi()
    expect(apiFetch).not.toHaveBeenCalledWith(expect.stringContaining('/cleaning-apply'), expect.anything())
    container!.querySelector<HTMLButtonElement>('[data-cleaning-confirm]')!.click()
    await flushUi()
    expect(apiFetch).toHaveBeenCalledWith('/api/attendance/report-records/rec_test/cleaning-apply', {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Org-Id': 'org-1' }, body: JSON.stringify({ expectedVersion: 7 }),
    })
    expect(container!.textContent).toContain(outcome === 'pending' ? 'Attendance updated; proposal cleanup pending'
      : outcome === 'consumed' ? 'Attendance updated; proposal consumed' : 'Correction not confirmed')
    expect(container!.textContent).not.toContain('SENSITIVE_SERVER_DETAIL')
    expect(container!.querySelector('[data-cleaning-review]') !== null).toBe(outcome !== 'consumed')
  })

  it.each([
    { name: 'missing default rule', status: 422, code: 'ATTENDANCE_TIMEZONE_DEFAULT_REQUIRED', helper: true },
    { name: 'invalid zone', status: 422, code: 'ATTENDANCE_TIMEZONE_INVALID_ZONE', helper: true },
    { name: 'forbidden', status: 403, code: 'FORBIDDEN', helper: false },
    { name: 'other failure', status: 500, code: 'INTERNAL_ERROR', helper: false },
  ])('cleaning apply ($name) shows the fixed copy only for a known timezone code', async ({ status, code, helper }) => {
    const catalog = populatedCatalogPayload() as any
    catalog.data.cleaningReview = { enabled: true, orgId: 'org-1', sheetId: 'sheet-daily',
      fieldIds: { cleaning_requested: 'fld_requested', cleaning_reason: 'fld_reason', employee_name: 'fld_name', work_date: 'fld_date' } }
    vi.mocked(apiFetch).mockImplementation(async (url) => {
      if (String(url).includes('/cleaning-apply')) {
        return jsonResponse(status, { ok: false, error: { code, message: 'PRIVATE_SENTINEL' } })
      }
      if (String(url).startsWith('/api/multitable/records?')) return jsonResponse(200, { ok: true, data: { records: [
        { id: 'rec_test', version: 7, data: { fld_requested: true, fld_reason: 'Verified correction', fld_name: 'Synthetic employee', fld_date: '2026-09-01' } },
      ], hasMore: false } })
      return jsonResponse(200, catalog)
    })
    mountSection()
    await flushUi()
    container!.querySelector<HTMLButtonElement>('[data-cleaning-load]')!.click()
    await flushUi()
    container!.querySelector<HTMLButtonElement>('[data-cleaning-review]')!.click()
    await flushUi()
    container!.querySelector<HTMLButtonElement>('[data-cleaning-confirm]')!.click()
    await flushUi()
    const copy = attendanceTimezoneErrorMessage(code, (en, _zh) => en)
    const defaultCopy = attendanceTimezoneErrorMessage('ATTENDANCE_TIMEZONE_DEFAULT_REQUIRED', (en, _zh) => en)
    expect(container!.textContent).not.toContain('PRIVATE_SENTINEL')
    if (helper) {
      expect(copy).toBeTruthy()
      expect(container!.textContent).toContain(copy)
      expect(container!.textContent).not.toContain('Correction not confirmed')
    } else {
      expect(copy).toBeNull()
      expect(container!.textContent).toContain('Correction not confirmed')
      expect(container!.textContent).not.toContain(defaultCopy)
    }
  })

  it.each(['en', 'zh-CN'])('cleaning apply shows the invalid-zone copy (%s)', async (locale) => {
    const tr = (en: string, zh: string) => (locale === 'zh-CN' ? zh : en)
    const copy = attendanceTimezoneErrorMessage('ATTENDANCE_TIMEZONE_INVALID_ZONE', tr)
    if (!copy) throw new Error('expected fixed copy for ATTENDANCE_TIMEZONE_INVALID_ZONE')
    const catalog = populatedCatalogPayload() as any
    catalog.data.cleaningReview = { enabled: true, orgId: 'org-1', sheetId: 'sheet-daily',
      fieldIds: { cleaning_requested: 'fld_requested', cleaning_reason: 'fld_reason', employee_name: 'fld_name', work_date: 'fld_date' } }
    vi.mocked(apiFetch).mockImplementation(async (url) => {
      if (String(url).includes('/cleaning-apply')) {
        return jsonResponse(422, { ok: false, error: { code: 'ATTENDANCE_TIMEZONE_INVALID_ZONE', message: 'PRIVATE_SENTINEL' } })
      }
      if (String(url).startsWith('/api/multitable/records?')) return jsonResponse(200, { ok: true, data: { records: [
        { id: 'rec_test', version: 7, data: { fld_requested: true, fld_reason: 'Verified correction', fld_name: 'Synthetic employee', fld_date: '2026-09-01' } },
      ], hasMore: false } })
      return jsonResponse(200, catalog)
    })
    app = createApp(AttendanceReportFieldsSection, { tr, orgId: 'org-1', formatDateTime })
    app.provide(attendanceSessionGuardKey, sessionGuard)
    app.mount(container!)
    await flushUi()
    container!.querySelector<HTMLButtonElement>('[data-cleaning-load]')!.click()
    await flushUi()
    container!.querySelector<HTMLButtonElement>('[data-cleaning-review]')!.click()
    await flushUi()
    container!.querySelector<HTMLButtonElement>('[data-cleaning-confirm]')!.click()
    await flushUi()
    expect(container!.textContent).toContain(copy)
    expect(container!.textContent).not.toContain('PRIVATE_SENTINEL')
    expect(container!.textContent).not.toContain(tr(
      'Correction not confirmed. Reload to check permissions, source changes or a pending cleanup before retrying.',
      '未确认更正结果。请重载检查权限、数据变化或待清理状态后再重试。',
    ))
  })

  it.each([undefined, { enabled: false }, { enabled: true, orgId: 'other-org', sheetId: 'sheet-other',
    fieldIds: { cleaning_requested: 'fld_requested', cleaning_reason: 'fld_reason', employee_name: 'fld_name', work_date: 'fld_date' } }])('hides unavailable or cross-org cleaning review metadata: %j', async (review) => {
    const catalog = populatedCatalogPayload() as any
    catalog.data.cleaningReview = review
    vi.mocked(apiFetch).mockResolvedValue(jsonResponse(200, catalog))
    mountSection()
    await flushUi()
    expect(container!.querySelector('[data-cleaning-section]')).toBeNull()
    expect(vi.mocked(apiFetch).mock.calls.some(([url]) => String(url).startsWith('/api/multitable/records'))).toBe(false)
  })

  it.each(['stale-first', 'latest-first', 'stale-error'])('keeps current-org metadata when responses arrive %s', async order => {
    const org = ref('org-1')
    const replies = new Map<string, (response: Response) => void>()
    vi.mocked(apiFetch).mockImplementation(url => new Promise<Response>(resolve => {
      replies.set(String(url), resolve)
    }))
    const reply = (orgId: string, failed = false) => {
      const catalog = populatedCatalogPayload()
      catalog.data.items[0].name = `CATALOG_${orgId}`
      replies.get(`/api/attendance/report-fields?orgId=${orgId}`)!(failed
        ? jsonResponse(500, { ok: false, error: { message: 'OLD_METADATA_ERROR' } })
        : jsonResponse(200, { ...catalog, data: { ...catalog.data,
          cleaningReview: { enabled: true, orgId, sheetId: `sheet-${orgId}`,
            fieldIds: { cleaning_requested: 'fld_requested', cleaning_reason: 'fld_reason', employee_name: 'fld_name', work_date: 'fld_date' } },
        } }))
    }
    app = createApp({ setup: () => () => h(AttendanceReportFieldsSection, { orgId: org.value, tr: (en: string) => en, formatDateTime }) })
    app.provide(attendanceSessionGuardKey, sessionGuard)
    app.mount(container!)
    await flushUi()
    org.value = 'org-2'
    await flushUi()
    if (order !== 'latest-first') {
      reply('org-1', order === 'stale-error')
      await flushUi()
      expect(container!.textContent).toContain('Loading')
      expect(container!.textContent).not.toContain('CATALOG_org-1')
      expect(container!.textContent).not.toContain('OLD_METADATA_ERROR')
    }
    reply('org-2')
    await flushUi()
    if (order === 'latest-first') {
      reply('org-1')
      await flushUi()
    }
    expect(container!.textContent).toContain('CATALOG_org-2')
    expect(container!.textContent).not.toContain('CATALOG_org-1')
    expect(container!.querySelector('[data-cleaning-section]')).not.toBeNull()
  })

  it('discards a pending old-org list response after switching organizations', async () => {
    const org = ref('org-1')
    let resolveList!: (value: Response) => void
    const pendingList = new Promise<Response>(resolve => { resolveList = resolve })
    vi.mocked(apiFetch).mockImplementation(async url => {
      if (String(url).startsWith('/api/multitable/records?')) return pendingList
      const catalog = populatedCatalogPayload() as any
      catalog.data.cleaningReview = { enabled: true, orgId: org.value, sheetId: `sheet-${org.value}`,
        fieldIds: { cleaning_requested: 'fld_requested', cleaning_reason: 'fld_reason', employee_name: 'fld_name', work_date: 'fld_date' } }
      return jsonResponse(200, catalog)
    })
    app = createApp({ setup: () => () => h(AttendanceReportFieldsSection, { orgId: org.value, tr: (en: string) => en, formatDateTime }) })
    app.provide(attendanceSessionGuardKey, sessionGuard)
    app.mount(container!)
    await flushUi()
    container!.querySelector<HTMLButtonElement>('[data-cleaning-load]')!.click()
    await flushUi()
    org.value = 'org-2'
    await flushUi()
    resolveList(jsonResponse(200, { ok: true, data: { records: [{ id: 'rec_old', version: 1,
      data: { fld_requested: true, fld_reason: 'OLD_ORG_PRIVATE_REASON', fld_name: 'Old employee', fld_date: '2026-09-01' } }], hasMore: false } }))
    await flushUi()
    expect(container!.textContent).not.toContain('OLD_ORG_PRIVATE_REASON')
    expect(container!.querySelector('[data-cleaning-review]')).toBeNull()
    expect(container!.querySelector('[data-cleaning-confirm]')).toBeNull()
  })

  it.each(['confirm', 'apply'])('clears old-org %s state without resubmitting after organization switch', async phase => {
    const org = ref('org-1')
    let resolveApply!: (value: Response) => void
    const pendingApply = new Promise<Response>(resolve => { resolveApply = resolve })
    vi.mocked(apiFetch).mockImplementation(async url => {
      if (String(url).includes('/cleaning-apply')) return pendingApply
      if (String(url).startsWith('/api/multitable/records?')) return jsonResponse(200, { ok: true, data: { records: [
        { id: 'rec_old', version: 9, data: { fld_requested: true, fld_reason: 'OLD_ORG_REVIEW', fld_name: 'Old employee', fld_date: '2026-09-01' } },
      ], hasMore: false } })
      const catalog = populatedCatalogPayload() as any
      catalog.data.cleaningReview = { enabled: true, orgId: org.value, sheetId: `sheet-${org.value}`,
        fieldIds: { cleaning_requested: 'fld_requested', cleaning_reason: 'fld_reason', employee_name: 'fld_name', work_date: 'fld_date' } }
      return jsonResponse(200, catalog)
    })
    app = createApp({ setup: () => () => h(AttendanceReportFieldsSection, { orgId: org.value, tr: (en: string) => en, formatDateTime }) })
    app.provide(attendanceSessionGuardKey, sessionGuard)
    app.mount(container!)
    await flushUi()
    container!.querySelector<HTMLButtonElement>('[data-cleaning-load]')!.click()
    await flushUi()
    container!.querySelector<HTMLButtonElement>('[data-cleaning-review]')!.click()
    await flushUi()
    const confirm = container!.querySelector<HTMLButtonElement>('[data-cleaning-confirm]')!
    if (phase === 'apply') { confirm.click(); await flushUi() }
    org.value = 'org-2'
    await flushUi()
    expect(container!.textContent).not.toContain('OLD_ORG_REVIEW')
    expect(container!.querySelector('[data-cleaning-confirm]')).toBeNull()
    if (phase === 'confirm') confirm.click()
    resolveApply(jsonResponse(200, { ok: true, data: { cleaningState: 'consumed' } }))
    await flushUi()
    expect(container!.textContent).not.toContain('Attendance updated')
    const applies = vi.mocked(apiFetch).mock.calls.filter(([url]) => String(url).includes('/cleaning-apply'))
    expect(applies).toHaveLength(phase === 'apply' ? 1 : 0)
    if (phase === 'apply') expect(applies[0][1]).toMatchObject({ headers: { 'X-Org-Id': 'org-1' }, body: JSON.stringify({ expectedVersion: 9 }) })
  })

  it.each(['before-send', 'during-body', 'rejected-body'])('refuses an old cleaning confirmation after explicit session change: %s', async phase => {
    const catalog = populatedCatalogPayload() as any
    catalog.data.cleaningReview = { enabled: true, orgId: 'org-1', sheetId: 'sheet-daily',
      fieldIds: { cleaning_requested: 'fld_requested', cleaning_reason: 'fld_reason', employee_name: 'fld_name', work_date: 'fld_date' } }
    let finishBody!: (value: unknown) => void
    let rejectBody!: (error: Error) => void
    vi.mocked(apiFetch).mockImplementation(async url => {
      if (String(url).includes('/cleaning-apply')) return {
        ok: true, status: 200, json: () => new Promise((resolve, reject) => { finishBody = resolve; rejectBody = reject }),
      } as Response
      if (String(url).startsWith('/api/multitable/records?')) return jsonResponse(200, { ok: true, data: { records: [
        { id: 'rec_test', version: 7, data: { fld_requested: true, fld_reason: 'Synthetic draft', fld_name: 'Synthetic employee', fld_date: '2026-09-01' } },
      ], hasMore: false } })
      return jsonResponse(200, catalog)
    })
    mountSection()
    await flushUi()
    container!.querySelector<HTMLButtonElement>('[data-cleaning-load]')!.click()
    await flushUi()
    container!.querySelector<HTMLButtonElement>('[data-cleaning-review]')!.click()
    await flushUi()
    if (phase === 'before-send') sessionIdentity = 'actor:org-2:epoch2'
    container!.querySelector<HTMLButtonElement>('[data-cleaning-confirm]')!.click()
    await flushUi()
    const state = app!._instance!.setupState as unknown as { cleaningSelected: unknown; cleaningMessage: string; cleaningBusy: boolean }
    const selected = state.cleaningSelected
    const message = state.cleaningMessage
    const sent = vi.mocked(apiFetch).mock.calls.length
    if (phase !== 'before-send') {
      expect(finishBody).toBeTypeOf('function')
      sessionIdentity = 'actor:org-2:epoch2'
      if (phase === 'rejected-body') rejectBody(new Error('Synthetic body failure'))
      else finishBody({ ok: true, data: { cleaningState: 'consumed' } })
      await flushUi()
    }
    expect(state.cleaningSelected).toBe(selected)
    expect(state.cleaningMessage).toBe(message)
    expect(state.cleaningBusy).toBe(false)
    expect(vi.mocked(apiFetch).mock.calls).toHaveLength(sent)
    const applies = vi.mocked(apiFetch).mock.calls.filter(([url]) => String(url).includes('/cleaning-apply'))
    expect(applies).toHaveLength(phase === 'before-send' ? 0 : 1)
    expect(container!.textContent).not.toContain('Attendance updated; proposal consumed')
    expect(sessionGuard.stale.value).toBe(true)
  })

  it('renders DingTalk-compatible report field categories and multitable entry', async () => {
    vi.mocked(apiFetch).mockResolvedValue(jsonResponse(200, populatedCatalogPayload()))

    mountSection()
    await flushUi()

    expect(apiFetch).toHaveBeenCalledWith('/api/attendance/report-fields?orgId=org-1')
    expect(container!.textContent).toContain('Report fields')
    expect(container!.textContent).toContain('固定字段')
    expect(container!.textContent).toContain('基础字段')
    expect(container!.textContent).toContain('出勤统计字段')
    expect(container!.textContent).toContain('异常统计字段')
    expect(container!.textContent).toContain('请假统计字段')
    expect(container!.textContent).toContain('加班统计字段')
    expect(container!.textContent).toContain('Configured: 1')
    expect(container!.textContent).toContain('Formula: 1')
    expect(container!.textContent).toContain('Disabled: 1')
    expect(container!.textContent).toContain('Hidden: 1')
    expect(container!.textContent).toContain('Configuration')
    expect(container!.textContent).toContain('Formula')
    expect(container!.textContent).toContain('Mapping')
    expect(container!.textContent).toContain('Built-in')
    expect(container!.textContent).toContain('Configured')
    expect(container!.textContent).toContain('DingTalk field')
    expect(container!.textContent).toContain('Internal key')
    expect(container!.textContent).toContain('summary.lateCount')
    expect(container!.textContent).toContain('Order')
    expect(container!.textContent).toContain('4001')
    expect(container!.textContent).toContain('={late_duration}+{early_leave_duration}')
    expect(container!.textContent).toContain('References: early_leave_duration, late_duration')
    expect(container!.querySelector<HTMLAnchorElement>('a.attendance__btn')?.getAttribute('href')).toBe('/multitable/sheet-1/view-1?baseId=base-1')
    expect(container!.querySelector('[data-report-field-multitable-status]')?.textContent).toContain('Connected')
    expect(container!.querySelector('[data-report-field-multitable-detail="projectId"]')?.textContent).toContain('org-1:attendance')
    expect(container!.querySelector('[data-report-field-multitable-detail="objectId"]')?.textContent).toContain('attendance_report_field_catalog')
    expect(container!.querySelector('[data-report-field-multitable-detail="sheetId"]')?.textContent).toContain('sheet-1')
    expect(container!.querySelector('[data-report-field-multitable-detail="recordCount"]')?.textContent).toContain('6')
    expect(container!.querySelector('[data-report-field-multitable-detail="fieldsFingerprintAlgorithm"]')?.textContent).toContain('sha1')
    expect(container!.querySelector('[data-report-field-multitable-detail="fieldsFingerprint"]')?.textContent).toContain('unit-test-report-fields-fingerprint')
    expect(container!.querySelector('[data-report-field-multitable-detail="fieldsFingerprintCount"]')?.textContent).toContain('6')

    const syncButton = Array.from(container!.querySelectorAll<HTMLButtonElement>('button'))
      .find(button => button.textContent?.includes('Sync catalog'))
    expect(syncButton).toBeTruthy()
    syncButton!.click()
    await flushUi()
    expect(apiFetch).toHaveBeenCalledWith('/api/attendance/report-fields/sync?orgId=org-1', {
      method: 'POST',
    })
    const syncStatus = Array.from(container!.querySelectorAll<HTMLElement>('[role="status"]'))
      .find(element => element.textContent?.includes('Report field catalog synchronized.'))
    expect(syncStatus?.textContent).toContain('Seeded: 0')
    expect(syncStatus?.textContent).toContain('Existing: 6')
    expect(syncStatus?.textContent).toContain('Records: 6')
    expect(syncStatus?.textContent).toContain('Status: Connected')
  })

  it('renders the formula function reference panel', async () => {
    vi.mocked(apiFetch).mockResolvedValue(jsonResponse(200, populatedCatalogPayload()))

    mountSection()
    await flushUi()

    const panel = container!.querySelector('[data-report-field-formula-reference]')
    expect(panel).toBeTruthy()
    expect(container!.querySelectorAll('[data-report-field-formula-reference]')).toHaveLength(1)
    expect(panel?.textContent).toContain('Formula reference')
    expect(panel?.textContent).toContain('Record and summary scopes')
    expect(panel?.textContent).toContain('{field_code}')
    expect(panel?.textContent).toContain('{late_duration}')
    expect(panel?.textContent).toContain('{leave_type_annual_duration}')
    expect(panel?.textContent).toContain('{total_minutes}')
    expect(panel?.textContent).toContain('IF')
    expect(panel?.textContent).toContain('SUM')
    expect(panel?.textContent).toContain('DATEDIF')
    expect(panel?.textContent).toContain('CONCAT')
    expect(panel?.textContent).toContain('={late_duration}+{early_leave_duration}')
    expect(panel?.textContent).toContain('=IF({attendance_days}>0,{work_duration},0)')
    expect(panel?.textContent).toContain('NOW, TODAY, lookup functions')
  })

  it('renders all six function reference groups with descriptions and examples in tooltips', async () => {
    vi.mocked(apiFetch).mockResolvedValue(jsonResponse(200, populatedCatalogPayload()))

    mountSection()
    await flushUi()

    const panel = container!.querySelector('[data-report-field-formula-reference]')!
    const groupIds = Array.from(panel.querySelectorAll('[data-report-field-formula-reference-group]'))
      .map((el) => el.getAttribute('data-report-field-formula-reference-group'))
    expect(groupIds).toEqual(['condition', 'logical', 'math', 'aggregate', 'date', 'text'])

    expect(panel.querySelectorAll('[data-report-field-formula-function]')).toHaveLength(29)

    const ifTitle = panel.querySelector('[data-report-field-formula-function="IF"]')!.getAttribute('title') ?? ''
    expect(ifTitle).toContain('IF')
    expect(ifTitle).toContain('Conditional branch')
    expect(ifTitle).toContain('Example:')
    expect(ifTitle).toContain('IF({attendance_days}>0,1,0)')

    const sumTitle = panel.querySelector('[data-report-field-formula-function="SUM"]')!.getAttribute('title') ?? ''
    expect(sumTitle).toContain('summary scope')

    const datedifTitle = panel.querySelector('[data-report-field-formula-function="DATEDIF"]')!.getAttribute('title') ?? ''
    expect(datedifTitle).toContain('DATEDIF({work_date},DATE(2026,12,31),"D")')
  })

  it('renders the dedicated disabled-functions block with five entries', async () => {
    vi.mocked(apiFetch).mockResolvedValue(jsonResponse(200, populatedCatalogPayload()))

    mountSection()
    await flushUi()

    const block = container!.querySelector('[data-report-field-formula-reference-disabled]')!
    expect(block.textContent).toContain('Disabled functions')
    const items = Array.from(block.querySelectorAll('[data-report-field-formula-disabled-id]'))
      .map((el) => el.getAttribute('data-report-field-formula-disabled-id'))
    expect(items).toEqual(['now', 'today', 'lookup', 'cross-table', 'scripts'])
    expect(block.textContent).toContain('Non-deterministic')
    expect(block.textContent).toContain('VLOOKUP')
    expect(block.textContent).toContain('Spreadsheet-style references')
    expect(block.textContent).toContain('Free-form scripts')
  })

  it('toggles the formula reference scope and updates the scope hint', async () => {
    vi.mocked(apiFetch).mockResolvedValue(jsonResponse(200, populatedCatalogPayload()))

    mountSection()
    await flushUi()

    const recordBtn = container!.querySelector<HTMLButtonElement>('[data-report-field-formula-reference-scope-option="record"]')!
    const summaryBtn = container!.querySelector<HTMLButtonElement>('[data-report-field-formula-reference-scope-option="summary"]')!
    expect(recordBtn.getAttribute('aria-pressed')).toBe('true')
    expect(summaryBtn.getAttribute('aria-pressed')).toBe('false')

    const hint = container!.querySelector('[data-report-field-formula-reference-scope-hint]')!
    expect(hint.textContent).toContain('Record scope')
    expect(hint.textContent).toContain('reads the row value directly')

    summaryBtn.click()
    await flushUi()

    expect(recordBtn.getAttribute('aria-pressed')).toBe('false')
    expect(summaryBtn.getAttribute('aria-pressed')).toBe('true')
    expect(hint.textContent).toContain('Summary scope')
    expect(hint.textContent).toContain('SUM, AVERAGE, COUNT, or COUNTA')

    recordBtn.click()
    await flushUi()
    expect(recordBtn.getAttribute('aria-pressed')).toBe('true')
    expect(hint.textContent).toContain('Record scope')
  })

  it('renders catalog-derived referenceable chips, excluding formula and disabled fields', async () => {
    vi.mocked(apiFetch).mockResolvedValue(jsonResponse(200, populatedCatalogPayload()))

    mountSection()
    await flushUi()

    const codes = Array.from(container!.querySelectorAll('[data-report-field-formula-reference-code]'))
      .map((el) => el.getAttribute('data-report-field-formula-reference-code'))
    expect(codes).toContain('employee_name')
    expect(codes).toContain('punch_result')
    expect(codes).toContain('attendance_days')
    expect(codes).toContain('leave_duration')
    expect(codes).not.toContain('late_count')
    expect(codes).not.toContain('workday_overtime_duration')
  })

  it('switches static chips to summary aliases and hides catalog-derived chips in summary scope', async () => {
    vi.mocked(apiFetch).mockResolvedValue(jsonResponse(200, populatedCatalogPayload()))

    mountSection()
    await flushUi()

    const recordStatic = Array.from(container!.querySelectorAll('[data-report-field-formula-static-chip]'))
      .map((el) => el.getAttribute('data-report-field-formula-static-chip'))
    expect(recordStatic).toEqual(['field_code', 'late_duration', 'leave_type_annual_duration', 'total_minutes'])
    expect(container!.querySelectorAll('[data-report-field-formula-reference-code]').length).toBeGreaterThan(0)

    container!.querySelector<HTMLButtonElement>('[data-report-field-formula-reference-scope-option="summary"]')!.click()
    await flushUi()

    const summaryStatic = Array.from(container!.querySelectorAll('[data-report-field-formula-static-chip]'))
      .map((el) => el.getAttribute('data-report-field-formula-static-chip'))
    expect(summaryStatic).toEqual(['total_minutes', 'leave_minutes', 'overtime_minutes', 'work_duration', 'late_duration', 'early_leave_duration'])
    expect(summaryStatic).toContain('total_minutes')
    expect(summaryStatic).toContain('leave_minutes')
    expect(container!.querySelectorAll('[data-report-field-formula-reference-code]')).toHaveLength(0)

    const summaryHint = container!.querySelector('[data-report-field-formula-reference-scope-hint]')!
    expect(summaryHint.textContent).toContain('summary aliases')
    expect(summaryHint.textContent).toContain('Preview validates')

    container!.querySelector<HTMLButtonElement>('[data-report-field-formula-reference-scope-option="record"]')!.click()
    await flushUi()

    const recordStaticAgain = Array.from(container!.querySelectorAll('[data-report-field-formula-static-chip]'))
      .map((el) => el.getAttribute('data-report-field-formula-static-chip'))
    expect(recordStaticAgain).toEqual(['field_code', 'late_duration', 'leave_type_annual_duration', 'total_minutes'])
    expect(container!.querySelectorAll('[data-report-field-formula-reference-code]').length).toBeGreaterThan(0)
  })

  it('shows the inline editor help line pointing to the reference panel when editing', async () => {
    vi.mocked(apiFetch).mockResolvedValueOnce(jsonResponse(200, formulaEditorPayload()))

    mountSection()
    await flushUi()

    expect(container!.querySelector('[data-report-field-formula-editor-help="net_anomaly_minutes"]')).toBeNull()

    container!.querySelector<HTMLButtonElement>('[data-report-field-formula-edit="net_anomaly_minutes"]')!.click()
    await flushUi()

    const help = container!.querySelector('[data-report-field-formula-editor-help="net_anomaly_minutes"]')!
    expect(help.textContent).toContain('function reference panel above')
    expect(help.textContent).toContain('Preview before saving')
  })

  it('surfaces preview errors from the existing formula preview endpoint', async () => {
    vi.mocked(apiFetch)
      .mockResolvedValueOnce(jsonResponse(200, formulaEditorPayload()))
      .mockResolvedValueOnce(jsonResponse(200, {
        ok: true,
        data: {
          ok: false,
          error: 'Reference {foo} is not allowed in v1.',
        },
      }))

    mountSection()
    await flushUi()

    container!.querySelector<HTMLButtonElement>('[data-report-field-formula-edit="net_anomaly_minutes"]')!.click()
    await flushUi()

    const textarea = container!.querySelector<HTMLTextAreaElement>('[data-report-field-formula-expression="net_anomaly_minutes"]')!
    textarea.value = '={foo}+1'
    textarea.dispatchEvent(new Event('input', { bubbles: true }))
    await flushUi()

    container!.querySelector<HTMLButtonElement>('[data-report-field-formula-preview="net_anomaly_minutes"]')!.click()
    await flushUi()

    expect(apiFetch).toHaveBeenCalledWith('/api/attendance/report-fields/formula/preview?orgId=org-1', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ expression: '={foo}+1', formulaScope: 'record' }),
    })
    const message = container!.querySelector('[data-report-field-formula-preview-result]')!
    expect(message.textContent).toContain('Preview error')
    expect(message.textContent).toContain('Reference {foo} is not allowed in v1.')
  })

  it('renders formula dependency graph summary and blocked formula references', async () => {
    const payload = formulaEditorPayload('={late_count}+1') as any
    payload.data.reportFieldConfig.formulaDependencyGraph = {
      formulaFieldCount: 2,
      edgeCount: 3,
      blockedFormulaReferenceCount: 1,
      hasCycles: false,
      nodes: [
        { code: 'late_count', name: '迟到次数', formulaValid: true, formulaError: null, referenceCount: 2 },
        { code: 'net_anomaly_minutes', name: '异常净时长', formulaValid: false, formulaError: 'Formula field reference late_count is not supported in v1.', referenceCount: 1 },
      ],
      edges: [
        { from: 'late_count', to: 'early_leave_duration', type: 'field' },
        { from: 'late_count', to: 'late_duration', type: 'field' },
        { from: 'net_anomaly_minutes', to: 'late_count', type: 'formula' },
      ],
      blockedFormulaReferences: [
        { from: 'net_anomaly_minutes', to: 'late_count', type: 'formula' },
      ],
      cycles: [],
    }
    vi.mocked(apiFetch).mockResolvedValue(jsonResponse(200, payload))

    mountSection()
    await flushUi()

    const graph = container!.querySelector('[data-report-field-formula-dependency-graph]')
    expect(graph).toBeTruthy()
    expect(graph?.textContent).toContain('Formula dependencies')
    expect(graph?.textContent).toContain('Formula fields: 2')
    expect(graph?.textContent).toContain('References: 3')
    expect(graph?.textContent).toContain('Blocked formula refs: 1')
    expect(graph?.textContent).toContain('No cycles')
    expect(container!.querySelector('[data-report-field-formula-dependency-blocked]')?.textContent).toContain('net_anomaly_minutes -> late_count')
  })

  it('renders opt-in custom formula source mode metadata', async () => {
    const payload = populatedCatalogPayload() as any
    payload.data.items.push({
      code: 'manual_credit_minutes',
      name: '手工抵扣分钟',
      category: 'attendance',
      categoryLabel: '出勤统计字段',
      source: 'custom',
      unit: 'minutes',
      enabled: true,
      reportVisible: false,
      sortOrder: 3002,
      description: '只作为公式源',
      internalKey: 'manualCredit',
      configured: true,
      systemDefined: false,
      formulaEnabled: false,
      formulaSourceMode: 'alias',
    })
    payload.data.multitable.recordCount = payload.data.items.length
    payload.data.reportFieldConfig.fieldsFingerprint.fieldCount = payload.data.items.length
    payload.data.reportFieldConfig.fieldsFingerprint.codes = payload.data.items.map((item: { code: string }) => item.code)
    vi.mocked(apiFetch).mockResolvedValue(jsonResponse(200, payload))

    mountSection()
    await flushUi()

    expect(container!.textContent).toContain('手工抵扣分钟')
    expect(container!.textContent).toContain('Formula source')
    expect(container!.textContent).toContain('Named formula source alias')
    expect(container!.textContent).toContain('manualCredit')
  })

  it('previews and saves an existing custom formula field inline', async () => {
    const initial = formulaEditorPayload()
    const updated = formulaEditorPayload('={late_duration}+{early_leave_duration}')
    vi.mocked(apiFetch)
      .mockResolvedValueOnce(jsonResponse(200, initial))
      .mockResolvedValueOnce(jsonResponse(200, {
        ok: true,
        data: {
          ok: true,
          value: 17,
          references: ['early_leave_duration', 'late_duration'],
        },
      }))
      .mockResolvedValueOnce(jsonResponse(200, {
        ok: true,
        data: {
          operation: 'patched',
          field: updated.data.items.find((item: { code: string }) => item.code === 'net_anomaly_minutes'),
          catalog: updated.data,
        },
      }))

    mountSection()
    await flushUi()

    expect(container!.querySelector('[data-report-field-formula-edit="late_count"]')).toBeNull()
    const editButton = container!.querySelector<HTMLButtonElement>('[data-report-field-formula-edit="net_anomaly_minutes"]')
    expect(editButton).toBeTruthy()
    editButton!.click()
    await flushUi()

    const textarea = container!.querySelector<HTMLTextAreaElement>('[data-report-field-formula-expression="net_anomaly_minutes"]')
    expect(textarea).toBeTruthy()
    textarea!.value = '={late_duration}+{early_leave_duration}'
    textarea!.dispatchEvent(new Event('input', { bubbles: true }))
    await flushUi()

    container!.querySelector<HTMLButtonElement>('[data-report-field-formula-preview="net_anomaly_minutes"]')!.click()
    await flushUi()
    expect(apiFetch).toHaveBeenCalledWith('/api/attendance/report-fields/formula/preview?orgId=org-1', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ expression: '={late_duration}+{early_leave_duration}', formulaScope: 'record' }),
    })
    expect(container!.querySelector('[data-report-field-formula-preview-result]')?.textContent).toContain('Preview value: 17')
    expect(container!.querySelector('[data-report-field-formula-preview-result]')?.textContent).toContain('early_leave_duration, late_duration')

    container!.querySelector<HTMLButtonElement>('[data-report-field-formula-save="net_anomaly_minutes"]')!.click()
    await flushUi()

    expect(apiFetch).toHaveBeenCalledWith('/api/attendance/report-fields/net_anomaly_minutes/formula?orgId=org-1', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: expect.stringContaining('={late_duration}+{early_leave_duration}'),
    })
    expect(container!.textContent).toContain('Formula field saved.')
    expect(container!.textContent).toContain('={late_duration}+{early_leave_duration}')
    expect(container!.querySelector('[data-report-field-formula-editor="net_anomaly_minutes"]')).toBeNull()
  })

  it('creates a new custom formula field from the reference panel', async () => {
    const updated = formulaEditorPayload('={total_minutes}-{leave_minutes}', 'summary')
    const newField = updated.data.items.find((item: { code: string }) => item.code === 'net_anomaly_minutes')
    vi.mocked(apiFetch)
      .mockResolvedValueOnce(jsonResponse(200, populatedCatalogPayload()))
      .mockResolvedValueOnce(jsonResponse(200, {
        ok: true,
        data: {
          operation: 'created',
          field: newField,
          catalog: updated.data,
        },
      }))

    mountSection()
    await flushUi()

    container!.querySelector<HTMLInputElement>('[data-report-field-formula-create-code]')!.value = 'net_anomaly_minutes'
    container!.querySelector<HTMLInputElement>('[data-report-field-formula-create-code]')!.dispatchEvent(new Event('input', { bubbles: true }))
    container!.querySelector<HTMLInputElement>('[data-report-field-formula-create-name]')!.value = '异常净时长'
    container!.querySelector<HTMLInputElement>('[data-report-field-formula-create-name]')!.dispatchEvent(new Event('input', { bubbles: true }))
    const scopeSelect = container!.querySelector<HTMLSelectElement>('[data-report-field-formula-create-scope]')!
    expect(scopeSelect).toBeTruthy()
    scopeSelect.value = 'summary'
    scopeSelect.dispatchEvent(new Event('change', { bubbles: true }))
    container!.querySelector<HTMLTextAreaElement>('[data-report-field-formula-create-expression]')!.value = '={total_minutes}-{leave_minutes}'
    container!.querySelector<HTMLTextAreaElement>('[data-report-field-formula-create-expression]')!.dispatchEvent(new Event('input', { bubbles: true }))
    await flushUi()

    container!.querySelector<HTMLButtonElement>('[data-report-field-formula-create-save]')!.click()
    await flushUi()

    expect(apiFetch).toHaveBeenCalledWith('/api/attendance/report-fields/net_anomaly_minutes/formula?orgId=org-1', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: expect.stringContaining('"formulaScope":"summary"'),
    })
    expect(container!.textContent).toContain('Formula field saved.')
    expect(container!.textContent).toContain('net_anomaly_minutes')
    expect(container!.textContent).toContain('={total_minutes}-{leave_minutes}')
    expect(container!.textContent).toContain('Summary scope')
    const createSave = container!.querySelector<HTMLButtonElement>('[data-report-field-formula-create-save]')!
    expect(createSave.disabled).toBe(false)
    expect(createSave.textContent).toContain('Create formula')
    expect(createSave.textContent).not.toContain('Saving')
  })

  it('keeps the create-formula button idle until a save request is actually in flight', async () => {
    let resolveSave: ((response: Response) => void) | null = null
    vi.mocked(apiFetch).mockImplementation((url) => {
      if (String(url).includes('/formula')) {
        return new Promise<Response>((resolve) => {
          resolveSave = resolve
        })
      }
      return Promise.resolve(jsonResponse(200, populatedCatalogPayload()))
    })

    mountSection()
    await flushUi()

    const saveButton = () => container!.querySelector<HTMLButtonElement>('[data-report-field-formula-create-save]')!
    expect(saveButton()).toBeTruthy()
    expect(saveButton().disabled).toBe(false)
    expect(saveButton().textContent).toContain('Create formula')
    expect(saveButton().textContent).not.toContain('Saving')

    saveButton().click()
    await flushUi()
    expect(saveButton().disabled).toBe(false)
    expect(saveButton().textContent).toContain('Create formula')
    expect(saveButton().textContent).not.toContain('Saving')
    expect(container!.querySelector('[data-report-field-formula-status]')?.textContent).toContain('Formula field code is required.')
    expect(vi.mocked(apiFetch).mock.calls.some(([url]) => String(url).includes('/formula'))).toBe(false)

    const codeInput = container!.querySelector<HTMLInputElement>('[data-report-field-formula-create-code]')!
    codeInput.value = 'net_work_minutes'
    codeInput.dispatchEvent(new Event('input', { bubbles: true }))
    await flushUi()
    expect(saveButton().disabled).toBe(false)
    expect(saveButton().textContent).toContain('Create formula')

    saveButton().click()
    await flushUi()
    expect(saveButton().disabled).toBe(true)
    expect(saveButton().textContent).toContain('Saving...')
    expect(resolveSave).toBeTruthy()

    resolveSave!(jsonResponse(400, { ok: false, error: { message: 'Formula rejected' } }))
    await flushUi()
    expect(saveButton().disabled).toBe(false)
    expect(saveButton().textContent).toContain('Create formula')
    expect(saveButton().textContent).not.toContain('Saving')
    expect(container!.querySelector('[data-report-field-formula-status]')?.textContent).toContain('Formula rejected')
    expect(codeInput.value).toBe('net_work_minutes')
  })

  it('filters report fields by text and operational state', async () => {
    vi.mocked(apiFetch).mockResolvedValue(jsonResponse(200, populatedCatalogPayload()))

    mountSection()
    await flushUi()

    const searchInput = container!.querySelector<HTMLInputElement>('#attendance-report-field-search')
    const statusSelect = container!.querySelector<HTMLSelectElement>('#attendance-report-field-status-filter')
    const categorySelect = container!.querySelector<HTMLSelectElement>('#attendance-report-field-category-filter')
    const resetButton = container!.querySelector<HTMLButtonElement>('[data-report-field-reset-filters]')
    expect(searchInput).toBeTruthy()
    expect(statusSelect).toBeTruthy()
    expect(categorySelect).toBeTruthy()
    expect(resetButton).toBeTruthy()
    expect(resetButton!.disabled).toBe(true)
    expect(container!.textContent).toContain('Filtered fields: 6 / 6')

    categorySelect!.value = 'leave'
    categorySelect!.dispatchEvent(new Event('change', { bubbles: true }))
    await flushUi()
    expect(container!.textContent).toContain('Filtered fields: 1 / 6')
    expect(container!.querySelector('[data-report-field-active-filters]')?.textContent).toContain('Category: 请假统计字段')
    expect(resetButton!.disabled).toBe(false)
    expect(container!.textContent).toContain('leave_duration')
    expect(container!.textContent).not.toContain('late_count')

    statusSelect!.value = 'hidden'
    statusSelect!.dispatchEvent(new Event('change', { bubbles: true }))
    await flushUi()
    expect(container!.textContent).toContain('Filtered fields: 0 / 6')
    expect(container!.querySelector('[data-report-field-active-filters]')?.textContent).toContain('State: Hidden')
    expect(container!.textContent).toContain('No report fields match the current filters.')

    resetButton!.click()
    await flushUi()
    expect(searchInput!.value).toBe('')
    expect(statusSelect!.value).toBe('all')
    expect(categorySelect!.value).toBe('all')
    expect(resetButton!.disabled).toBe(true)
    expect(container!.querySelector('[data-report-field-active-filters]')).toBeNull()
    expect(container!.textContent).toContain('Filtered fields: 6 / 6')

    categorySelect!.value = 'all'
    categorySelect!.dispatchEvent(new Event('change', { bubbles: true }))
    statusSelect!.value = 'all'
    statusSelect!.dispatchEvent(new Event('change', { bubbles: true }))
    await flushUi()
    expect(container!.textContent).toContain('Filtered fields: 6 / 6')

    searchInput!.value = 'late_count'
    searchInput!.dispatchEvent(new Event('input', { bubbles: true }))
    await flushUi()
    expect(container!.textContent).toContain('Filtered fields: 1 / 6')
    expect(container!.textContent).toContain('late_count')
    expect(container!.textContent).not.toContain('employee_name')

    searchInput!.value = ''
    searchInput!.dispatchEvent(new Event('input', { bubbles: true }))
    statusSelect!.value = 'disabled'
    statusSelect!.dispatchEvent(new Event('change', { bubbles: true }))
    await flushUi()
    expect(container!.textContent).toContain('Filtered fields: 1 / 6')
    expect(container!.textContent).toContain('workday_overtime_duration')
    expect(container!.textContent).not.toContain('employee_name')

    statusSelect!.value = 'formula'
    statusSelect!.dispatchEvent(new Event('change', { bubbles: true }))
    await flushUi()
    expect(container!.textContent).toContain('Filtered fields: 1 / 6')
    expect(container!.querySelector('[data-report-field-active-filters]')?.textContent).toContain('State: Formula fields')
    expect(container!.textContent).toContain('late_count')
    expect(container!.textContent).not.toContain('employee_name')

    statusSelect!.value = 'hidden'
    statusSelect!.dispatchEvent(new Event('change', { bubbles: true }))
    await flushUi()
    expect(container!.textContent).toContain('Filtered fields: 1 / 6')
    expect(container!.textContent).toContain('late_count')

    searchInput!.value = 'not-a-field'
    searchInput!.dispatchEvent(new Event('input', { bubbles: true }))
    await flushUi()
    expect(container!.textContent).toContain('Filtered fields: 0 / 6')
    expect(container!.textContent).toContain('No report fields match the current filters.')
  })

  it('handles an empty initial catalog without crashing', async () => {
    vi.mocked(apiFetch).mockResolvedValue(jsonResponse(200, {
      ok: true,
      data: {
        categories: [
          { id: 'fixed', label: '固定字段', sortOrder: 10 },
          { id: 'basic', label: '基础字段', sortOrder: 20 },
        ],
        items: [],
        multitable: {
          available: false,
          degraded: true,
          reason: 'MULTITABLE_UNAVAILABLE',
          projectId: 'default:attendance',
        },
      },
    }))

    mountSection('')
    await flushUi()

    expect(apiFetch).toHaveBeenCalledWith('/api/attendance/report-fields')
    expect(container!.textContent).toContain('No report fields loaded yet.')
    expect(container!.textContent).toContain('Using built-in report field definitions')
    expect(container!.querySelector('[data-report-field-multitable-status]')?.textContent).toContain('Degraded')
    expect(container!.querySelector('[data-report-field-multitable-detail="reason"]')?.textContent).toContain('MULTITABLE_UNAVAILABLE')

    const syncButton = Array.from(container!.querySelectorAll<HTMLButtonElement>('button'))
      .find(button => button.textContent?.includes('Sync catalog'))
    expect(syncButton).toBeTruthy()
    syncButton!.click()
    await flushUi()
    const syncStatus = Array.from(container!.querySelectorAll<HTMLElement>('[role="status"]'))
      .find(element => element.textContent?.includes('Report field catalog synchronized.'))
    expect(syncStatus?.textContent).toContain('Status: Degraded')
  })

  it('shows a warning banner when droppedReservedCodes is present and hides it otherwise', async () => {
    vi.mocked(apiFetch).mockResolvedValue(jsonResponse(200, {
      ok: true,
      data: {
        categories: [{ id: 'fixed', label: '固定字段', sortOrder: 10 }],
        items: [
          { code: 'employee_name', name: '姓名', category: 'fixed', categoryLabel: '固定字段', source: 'system', unit: 'text', enabled: true, reportVisible: true, sortOrder: 1001, systemDefined: true },
        ],
        droppedReservedCodes: ['late_minutes', 'work_minutes'],
        multitable: { available: true, degraded: false, projectId: 'org-1:attendance', recordCount: 3 },
      },
    }))

    mountSection()
    await flushUi()

    const banner = container!.querySelector('[data-report-field-dropped-reserved]')
    expect(banner).toBeTruthy()
    expect(banner?.getAttribute('role')).toBe('alert')
    expect(banner?.textContent).toContain('late_minutes, work_minutes')
    expect(banner?.textContent).toContain('Rename them in the multitable catalog')

    vi.mocked(apiFetch).mockResolvedValue(jsonResponse(200, populatedCatalogPayload()))
    if (app) app.unmount()
    container!.innerHTML = ''
    mountSection()
    await flushUi()
    expect(container!.querySelector('[data-report-field-dropped-reserved]')).toBeNull()
  })

  it('renders the DingTalk punch split fields in the grid', async () => {
    vi.mocked(apiFetch).mockResolvedValue(jsonResponse(200, {
      ok: true,
      data: {
        categories: [{ id: 'basic', label: '基础字段', sortOrder: 20 }],
        items: [
          { code: 'punch_in_1', name: '上班1打卡时间', category: 'basic', categoryLabel: '基础字段', source: 'system', unit: 'dateTime', enabled: true, reportVisible: true, sortOrder: 2010, dingtalkFieldName: '上班1打卡时间', description: '第1次上班打卡时间', systemDefined: true },
          { code: 'punch_out_3', name: '下班3打卡时间', category: 'basic', categoryLabel: '基础字段', source: 'system', unit: 'dateTime', enabled: true, reportVisible: true, sortOrder: 2060, dingtalkFieldName: '下班3打卡时间', description: '第3次下班打卡时间', systemDefined: true },
          { code: 'punch_result_in_1', name: '上班1打卡结果', category: 'basic', categoryLabel: '基础字段', source: 'system', unit: 'text', enabled: true, reportVisible: true, sortOrder: 2070, dingtalkFieldName: '上班1打卡结果', description: '第1次上班打卡结果', systemDefined: true },
        ],
        droppedReservedCodes: [],
        multitable: { available: true, degraded: false, projectId: 'org-1:attendance', recordCount: 3 },
      },
    }))

    mountSection()
    await flushUi()

    const text = container!.textContent ?? ''
    expect(text).toContain('上班1打卡时间')
    expect(text).toContain('下班3打卡时间')
    expect(text).toContain('上班1打卡结果')
    const codes = Array.from(container!.querySelectorAll('code')).map(node => node.textContent)
    expect(codes).toEqual(expect.arrayContaining(['punch_in_1', 'punch_out_3', 'punch_result_in_1']))
  })

  it('renders dynamic leave/overtime subtype fields in the grid', async () => {
    vi.mocked(apiFetch).mockResolvedValue(jsonResponse(200, {
      ok: true,
      data: {
        categories: [
          { id: 'leave', label: '请假统计字段', sortOrder: 50 },
          { id: 'overtime', label: '加班统计字段', sortOrder: 60 },
        ],
        items: [
          { code: 'leave_type_annual_duration', name: '年假时长', category: 'leave', categoryLabel: '请假统计字段', source: 'system', unit: 'minutes', enabled: true, reportVisible: true, sortOrder: 5010, dingtalkFieldName: '年假时长', description: '已审批年假时长', systemDefined: true },
          { code: 'overtime_rule_ota_duration', name: '工作日加班加班时长', category: 'overtime', categoryLabel: '加班统计字段', source: 'system', unit: 'minutes', enabled: true, reportVisible: true, sortOrder: 6010, dingtalkFieldName: '工作日加班加班时长', description: '已审批工作日加班时长', systemDefined: true },
        ],
        droppedReservedCodes: [],
        multitable: { available: true, degraded: false, projectId: 'org-1:attendance', recordCount: 2 },
      },
    }))

    mountSection()
    await flushUi()

    const text = container!.textContent ?? ''
    expect(text).toContain('年假时长')
    expect(text).toContain('工作日加班加班时长')
    const codes = Array.from(container!.querySelectorAll('code')).map(node => node.textContent)
    expect(codes).toEqual(expect.arrayContaining(['leave_type_annual_duration', 'overtime_rule_ota_duration']))
  })

  it('syncs report records into the multitable object and shows the fingerprint chain', async () => {
    vi.mocked(apiFetch)
      .mockResolvedValueOnce(jsonResponse(200, populatedCatalogPayload()))
      .mockResolvedValueOnce(jsonResponse(200, {
        ok: true,
        data: {
          synced: 2,
          created: 1,
          patched: 1,
          skipped: 0,
          failed: 0,
          duplicateRowKeys: 0,
          fieldFingerprint: 'rr-field-fingerprint',
          syncedAt: '2026-05-16T12:00:00.000Z',
          multitable: {
            available: true,
            degraded: false,
            projectId: 'org-1:attendance',
            objectId: 'attendance_report_records',
            baseId: 'base-rr',
            sheetId: 'sheet-rr',
            viewId: 'view-rr',
          },
        },
      }))

    mountSection()
    await flushUi()

    const fromInput = container!.querySelector<HTMLInputElement>('[data-report-record-sync-from]')
    const toInput = container!.querySelector<HTMLInputElement>('[data-report-record-sync-to]')
    const userInput = container!.querySelector<HTMLInputElement>('[data-report-record-sync-user]')
    const syncButton = container!.querySelector<HTMLButtonElement>('[data-report-record-sync-button]')
    expect(fromInput).toBeTruthy()
    expect(toInput).toBeTruthy()
    expect(userInput).toBeTruthy()
    expect(syncButton).toBeTruthy()
    expect(syncButton!.disabled).toBe(true)

    fromInput!.value = '2026-05-01'
    fromInput!.dispatchEvent(new Event('input', { bubbles: true }))
    toInput!.value = '2026-05-31'
    toInput!.dispatchEvent(new Event('input', { bubbles: true }))
    userInput!.value = 'u-1'
    userInput!.dispatchEvent(new Event('input', { bubbles: true }))
    await flushUi()
    expect(syncButton!.disabled).toBe(false)

    syncButton!.click()
    await flushUi()

    expect(apiFetch).toHaveBeenCalledWith('/api/attendance/report-records/sync?orgId=org-1', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ from: '2026-05-01', to: '2026-05-31', userId: 'u-1' }),
    })
    const status = container!.querySelector('[data-report-record-sync-status]')
    expect(status?.textContent).toContain('Report records synchronized.')
    expect(status?.textContent).toContain('Rows: 2')
    expect(status?.textContent).toContain('Created: 1')
    expect(status?.textContent).toContain('Patched: 1')
    expect(container!.querySelector('[data-report-record-sync-detail="fieldFingerprint"]')?.textContent).toContain('rr-field-fingerprint')
    expect(container!.querySelector('[data-report-record-sync-detail="syncedAt"]')?.textContent).toContain('stamp(2026-05-16T12:00:00.000Z)')
    expect(container!.querySelector('[data-report-record-sync-detail="objectId"]')?.textContent).toContain('attendance_report_records')
    expect(container!.querySelector<HTMLAnchorElement>('[data-report-record-open-multitable]')?.getAttribute('href'))
      .toBe('/multitable/sheet-rr/view-rr?baseId=base-rr')
  })

  it('syncs report records for all users with pagination controls', async () => {
    vi.mocked(apiFetch)
      .mockResolvedValueOnce(jsonResponse(200, populatedCatalogPayload()))
      .mockResolvedValueOnce(jsonResponse(200, {
        ok: true,
        data: {
          synced: 4,
          rowsSynced: 4,
          created: 3,
          patched: 1,
          skipped: 0,
          failed: 0,
          duplicateRowKeys: 0,
          usersScanned: 2,
          usersSynced: 2,
          usersFailed: 0,
          totalUsers: 5,
          page: 2,
          pageSize: 2,
          hasNextPage: true,
          fieldFingerprint: 'bulk-field-fingerprint',
          syncedAt: '2026-05-18T12:00:00.000Z',
          multitable: {
            available: true,
            degraded: false,
            projectId: 'org-1:attendance',
            objectId: 'attendance_report_records',
            sheetId: 'sheet-rr',
            viewId: 'view-rr',
          },
        },
      }))

    mountSection()
    await flushUi()

    const fromInput = container!.querySelector<HTMLInputElement>('[data-report-record-sync-from]')!
    const toInput = container!.querySelector<HTMLInputElement>('[data-report-record-sync-to]')!
    const userInput = container!.querySelector<HTMLInputElement>('[data-report-record-sync-user]')!
    const allUsersInput = container!.querySelector<HTMLInputElement>('[data-report-record-sync-all-users]')!
    const pageInput = container!.querySelector<HTMLInputElement>('[data-report-record-sync-page]')!
    const pageSizeInput = container!.querySelector<HTMLInputElement>('[data-report-record-sync-page-size]')!
    const syncButton = container!.querySelector<HTMLButtonElement>('[data-report-record-sync-button]')!

    fromInput.value = '2026-05-01'
    fromInput.dispatchEvent(new Event('input', { bubbles: true }))
    toInput.value = '2026-05-31'
    toInput.dispatchEvent(new Event('input', { bubbles: true }))
    await flushUi()
    expect(syncButton.disabled).toBe(true)

    allUsersInput.click()
    await flushUi()
    expect(userInput.disabled).toBe(true)
    expect(pageInput.disabled).toBe(false)
    expect(pageSizeInput.disabled).toBe(false)

    pageInput.value = '2'
    pageInput.dispatchEvent(new Event('input', { bubbles: true }))
    pageSizeInput.value = '2'
    pageSizeInput.dispatchEvent(new Event('input', { bubbles: true }))
    await flushUi()
    expect(syncButton.disabled).toBe(false)

    syncButton.click()
    await flushUi()

    expect(apiFetch).toHaveBeenCalledWith('/api/attendance/report-records/sync?orgId=org-1', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ from: '2026-05-01', to: '2026-05-31', allUsers: true, page: 2, pageSize: 2 }),
    })
    const status = container!.querySelector('[data-report-record-sync-status]')
    expect(status?.textContent).toContain('Users: 2')
    expect(status?.textContent).toContain('Synced users: 2')
    expect(status?.textContent).toContain('Rows: 4')
    expect(container!.querySelector('[data-report-record-sync-detail="totalUsers"]')?.textContent).toContain('5')
    expect(container!.querySelector('[data-report-record-sync-detail="page"]')?.textContent).toContain('2')
    expect(container!.querySelector('[data-report-record-sync-detail="hasNextPage"]')?.textContent).toContain('Yes')
    expect(container!.querySelector('[data-report-record-sync-detail="fieldFingerprint"]')?.textContent).toContain('bulk-field-fingerprint')
  })

  it('shows degraded report-records sync as a non-blocking warning', async () => {
    vi.mocked(apiFetch)
      .mockResolvedValueOnce(jsonResponse(200, populatedCatalogPayload()))
      .mockResolvedValueOnce(jsonResponse(200, {
        ok: true,
        data: {
          degraded: true,
          reason: 'MULTITABLE_RECORDS_API_UNAVAILABLE',
          synced: 0,
        },
      }))

    mountSection()
    await flushUi()

    const fromInput = container!.querySelector<HTMLInputElement>('[data-report-record-sync-from]')!
    const toInput = container!.querySelector<HTMLInputElement>('[data-report-record-sync-to]')!
    const userInput = container!.querySelector<HTMLInputElement>('[data-report-record-sync-user]')!
    fromInput.value = '2026-05-01'
    fromInput.dispatchEvent(new Event('input', { bubbles: true }))
    toInput.value = '2026-05-31'
    toInput.dispatchEvent(new Event('input', { bubbles: true }))
    userInput.value = 'u-1'
    userInput.dispatchEvent(new Event('input', { bubbles: true }))
    await flushUi()

    container!.querySelector<HTMLButtonElement>('[data-report-record-sync-button]')!.click()
    await flushUi()

    const status = container!.querySelector('[data-report-record-sync-status]')
    expect(status?.textContent).toContain('Report records sync degraded.')
    expect(status?.textContent).toContain('MULTITABLE_RECORDS_API_UNAVAILABLE')
    expect(status?.className).toContain('attendance__status--warn')
    expect(container!.querySelector('[data-report-record-open-multitable]')).toBeNull()
    expect(container!.textContent).toContain('Report fields')
  })

  it('syncs date-range period summaries for a single user and shows the multitable result', async () => {
    vi.mocked(apiFetch)
      .mockResolvedValueOnce(jsonResponse(200, populatedCatalogPayload()))
      .mockResolvedValueOnce(jsonResponse(200, {
        ok: true,
        data: {
          periodType: 'date_range',
          periodKey: 'range:2026-05-01:2026-05-31',
          from: '2026-05-01',
          to: '2026-05-31',
          synced: 1,
          created: 1,
          patched: 0,
          skipped: 0,
          failed: 0,
          duplicateRowKeys: 0,
          usersScanned: 1,
          usersSynced: 1,
          usersFailed: 0,
          fieldFingerprint: 'period-field-fingerprint',
          syncedAt: '2026-05-19T12:00:00.000Z',
          multitable: {
            available: true,
            degraded: false,
            projectId: 'org-1:attendance',
            objectId: 'attendance_report_period_summaries',
            baseId: 'base-period',
            sheetId: 'sheet-period',
            viewId: 'view-period',
          },
        },
      }))

    mountSection()
    await flushUi()

    const fromInput = container!.querySelector<HTMLInputElement>('[data-report-period-summary-sync-from]')
    const toInput = container!.querySelector<HTMLInputElement>('[data-report-period-summary-sync-to]')
    const userInput = container!.querySelector<HTMLInputElement>('[data-report-period-summary-sync-user]')
    const syncButton = container!.querySelector<HTMLButtonElement>('[data-report-period-summary-sync-button]')
    expect(fromInput).toBeTruthy()
    expect(toInput).toBeTruthy()
    expect(userInput).toBeTruthy()
    expect(syncButton).toBeTruthy()
    expect(syncButton!.disabled).toBe(true)

    fromInput!.value = '2026-05-01'
    fromInput!.dispatchEvent(new Event('input', { bubbles: true }))
    toInput!.value = '2026-05-31'
    toInput!.dispatchEvent(new Event('input', { bubbles: true }))
    userInput!.value = 'u-1'
    userInput!.dispatchEvent(new Event('input', { bubbles: true }))
    await flushUi()
    expect(syncButton!.disabled).toBe(false)

    syncButton!.click()
    await flushUi()

    expect(apiFetch).toHaveBeenCalledWith('/api/attendance/report-period-summaries/sync?orgId=org-1', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ from: '2026-05-01', to: '2026-05-31', userId: 'u-1' }),
    })
    const status = container!.querySelector('[data-report-period-summary-sync-status]')
    expect(status?.textContent).toContain('Period summaries synchronized.')
    expect(status?.textContent).toContain('Period: date_range 2026-05-01..2026-05-31')
    expect(status?.textContent).toContain('Rows: 1')
    expect(status?.textContent).toContain('Created: 1')
    expect(container!.querySelector('[data-report-period-summary-sync-detail="periodType"]')?.textContent).toContain('date_range')
    expect(container!.querySelector('[data-report-period-summary-sync-detail="fieldFingerprint"]')?.textContent).toContain('period-field-fingerprint')
    expect(container!.querySelector('[data-report-period-summary-sync-detail="syncedAt"]')?.textContent).toContain('stamp(2026-05-19T12:00:00.000Z)')
    expect(container!.querySelector('[data-report-period-summary-sync-detail="objectId"]')?.textContent).toContain('attendance_report_period_summaries')
    expect(container!.querySelector<HTMLAnchorElement>('[data-report-period-summary-open-multitable]')?.getAttribute('href'))
      .toBe('/multitable/sheet-period/view-period?baseId=base-period')
  })

  it('syncs payroll-cycle period summaries for an explicit user list', async () => {
    vi.mocked(apiFetch)
      .mockResolvedValueOnce(jsonResponse(200, populatedCatalogPayload()))
      .mockResolvedValueOnce(jsonResponse(200, {
        ok: true,
        data: {
          periodType: 'payroll_cycle',
          periodKey: 'cycle:11111111-1111-4111-8111-111111111111',
          cycleId: '11111111-1111-4111-8111-111111111111',
          periodName: 'May payroll',
          from: '2026-05-01',
          to: '2026-05-31',
          synced: 2,
          created: 2,
          patched: 0,
          skipped: 0,
          failed: 0,
          duplicateRowKeys: 0,
          usersScanned: 2,
          usersSynced: 2,
          usersFailed: 0,
          fieldFingerprint: 'cycle-field-fingerprint',
          syncedAt: '2026-05-19T12:10:00.000Z',
          multitable: {
            available: true,
            degraded: false,
            projectId: 'org-1:attendance',
            objectId: 'attendance_report_period_summaries',
            sheetId: 'sheet-period',
            viewId: 'view-period',
          },
        },
      }))

    mountSection()
    await flushUi()

    const periodMode = container!.querySelector<HTMLSelectElement>('[data-report-period-summary-sync-period-mode]')!
    const userMode = container!.querySelector<HTMLSelectElement>('[data-report-period-summary-sync-user-mode]')!
    periodMode.value = 'payroll_cycle'
    periodMode.dispatchEvent(new Event('change', { bubbles: true }))
    userMode.value = 'multiple'
    userMode.dispatchEvent(new Event('change', { bubbles: true }))
    await flushUi()

    const cycleInput = container!.querySelector<HTMLInputElement>('[data-report-period-summary-sync-cycle]')!
    const userIdsInput = container!.querySelector<HTMLTextAreaElement>('[data-report-period-summary-sync-user-ids]')!
    cycleInput.value = '11111111-1111-4111-8111-111111111111'
    cycleInput.dispatchEvent(new Event('input', { bubbles: true }))
    userIdsInput.value = 'u-1, u-2\nu-3'
    userIdsInput.dispatchEvent(new Event('input', { bubbles: true }))
    await flushUi()

    container!.querySelector<HTMLButtonElement>('[data-report-period-summary-sync-button]')!.click()
    await flushUi()

    expect(apiFetch).toHaveBeenCalledWith('/api/attendance/report-period-summaries/sync?orgId=org-1', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ cycleId: '11111111-1111-4111-8111-111111111111', userIds: ['u-1', 'u-2', 'u-3'] }),
    })
    expect(container!.querySelector('[data-report-period-summary-sync-detail="cycleId"]')?.textContent)
      .toContain('11111111-1111-4111-8111-111111111111')
    expect(container!.querySelector('[data-report-period-summary-sync-detail="periodName"]')?.textContent).toContain('May payroll')
    expect(container!.querySelector('[data-report-period-summary-sync-detail="usersScanned"]')?.textContent).toContain('2')
  })

  it('syncs period summaries for all users with pagination controls', async () => {
    vi.mocked(apiFetch)
      .mockResolvedValueOnce(jsonResponse(200, populatedCatalogPayload()))
      .mockResolvedValueOnce(jsonResponse(200, {
        ok: true,
        data: {
          periodType: 'date_range',
          from: '2026-05-01',
          to: '2026-05-31',
          synced: 4,
          created: 3,
          patched: 1,
          skipped: 0,
          failed: 0,
          duplicateRowKeys: 0,
          usersScanned: 2,
          usersSynced: 2,
          usersFailed: 0,
          totalUsers: 7,
          page: 2,
          pageSize: 2,
          hasNextPage: true,
          fieldFingerprint: 'period-bulk-field-fingerprint',
          syncedAt: '2026-05-19T12:20:00.000Z',
          multitable: {
            available: true,
            degraded: false,
            projectId: 'org-1:attendance',
            objectId: 'attendance_report_period_summaries',
            sheetId: 'sheet-period',
            viewId: 'view-period',
          },
        },
      }))

    mountSection()
    await flushUi()

    const userMode = container!.querySelector<HTMLSelectElement>('[data-report-period-summary-sync-user-mode]')!
    const pageInput = container!.querySelector<HTMLInputElement>('[data-report-period-summary-sync-page]')!
    const pageSizeInput = container!.querySelector<HTMLInputElement>('[data-report-period-summary-sync-page-size]')!
    const syncButton = container!.querySelector<HTMLButtonElement>('[data-report-period-summary-sync-button]')!
    expect(pageInput.disabled).toBe(true)
    expect(pageSizeInput.disabled).toBe(true)

    userMode.value = 'all'
    userMode.dispatchEvent(new Event('change', { bubbles: true }))
    await flushUi()
    expect(pageInput.disabled).toBe(false)
    expect(pageSizeInput.disabled).toBe(false)

    container!.querySelector<HTMLInputElement>('[data-report-period-summary-sync-from]')!.value = '2026-05-01'
    container!.querySelector<HTMLInputElement>('[data-report-period-summary-sync-from]')!.dispatchEvent(new Event('input', { bubbles: true }))
    container!.querySelector<HTMLInputElement>('[data-report-period-summary-sync-to]')!.value = '2026-05-31'
    container!.querySelector<HTMLInputElement>('[data-report-period-summary-sync-to]')!.dispatchEvent(new Event('input', { bubbles: true }))
    pageInput.value = '2'
    pageInput.dispatchEvent(new Event('input', { bubbles: true }))
    pageSizeInput.value = '2'
    pageSizeInput.dispatchEvent(new Event('input', { bubbles: true }))
    await flushUi()
    expect(syncButton.disabled).toBe(false)

    syncButton.click()
    await flushUi()

    expect(apiFetch).toHaveBeenCalledWith('/api/attendance/report-period-summaries/sync?orgId=org-1', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ from: '2026-05-01', to: '2026-05-31', allUsers: true, page: 2, pageSize: 2 }),
    })
    expect(container!.querySelector('[data-report-period-summary-sync-status]')?.textContent).toContain('Users: 2')
    expect(container!.querySelector('[data-report-period-summary-sync-status]')?.textContent).toContain('Rows: 4')
    expect(container!.querySelector('[data-report-period-summary-sync-detail="totalUsers"]')?.textContent).toContain('7')
    expect(container!.querySelector('[data-report-period-summary-sync-detail="page"]')?.textContent).toContain('2')
    expect(container!.querySelector('[data-report-period-summary-sync-detail="hasNextPage"]')?.textContent).toContain('Yes')
    expect(container!.querySelector('[data-report-period-summary-sync-detail="fieldFingerprint"]')?.textContent).toContain('period-bulk-field-fingerprint')
  })

  it('shows degraded period summary sync as a non-blocking warning', async () => {
    vi.mocked(apiFetch)
      .mockResolvedValueOnce(jsonResponse(200, populatedCatalogPayload()))
      .mockResolvedValueOnce(jsonResponse(200, {
        ok: true,
        data: {
          degraded: true,
          reason: 'MULTITABLE_RECORDS_API_UNAVAILABLE',
          periodType: 'date_range',
          from: '2026-05-01',
          to: '2026-05-31',
          synced: 0,
        },
      }))

    mountSection()
    await flushUi()

    const userInput = container!.querySelector<HTMLInputElement>('[data-report-period-summary-sync-user]')!
    userInput.value = 'u-1'
    userInput.dispatchEvent(new Event('input', { bubbles: true }))
    await flushUi()

    container!.querySelector<HTMLButtonElement>('[data-report-period-summary-sync-button]')!.click()
    await flushUi()

    const status = container!.querySelector('[data-report-period-summary-sync-status]')
    expect(status?.textContent).toContain('Period summaries sync degraded.')
    expect(status?.textContent).toContain('MULTITABLE_RECORDS_API_UNAVAILABLE')
    expect(status?.className).toContain('attendance__status--warn')
    expect(container!.querySelector('[data-report-period-summary-open-multitable]')).toBeNull()
  })

  it('shows period summary sync API errors without clearing the report fields panel', async () => {
    vi.mocked(apiFetch)
      .mockResolvedValueOnce(jsonResponse(200, populatedCatalogPayload()))
      .mockResolvedValueOnce(jsonResponse(400, { ok: false }))

    mountSection()
    await flushUi()

    const userInput = container!.querySelector<HTMLInputElement>('[data-report-period-summary-sync-user]')!
    userInput.value = 'u-1'
    userInput.dispatchEvent(new Event('input', { bubbles: true }))
    await flushUi()

    container!.querySelector<HTMLButtonElement>('[data-report-period-summary-sync-button]')!.click()
    await flushUi()

    const status = container!.querySelector('[data-report-period-summary-sync-status]')
    expect(status?.textContent).toContain('Failed to sync period summaries')
    expect(status?.className).toContain('attendance__status--error')
    expect(container!.textContent).toContain('Report fields')
  })

  it('creates a daily report sync job and runs the next page', async () => {
    const jobId = '44444444-4444-4444-8444-444444444444'
    vi.mocked(apiFetch)
      .mockResolvedValueOnce(jsonResponse(200, populatedCatalogPayload()))
      .mockResolvedValueOnce(jsonResponse(201, {
        ok: true,
        data: {
          id: jobId,
          kind: 'daily_records',
          status: 'queued',
          periodSource: { from: '2026-05-01', to: '2026-05-31' },
          userSelection: { userId: 'u-1' },
          cursor: { nextPage: 1, pageSize: 25, hasNextPage: true },
          totals: { synced: 0, created: 0, patched: 0, skipped: 0, failed: 0 },
          createdAt: '2026-05-19T08:00:00.000Z',
          updatedAt: '2026-05-19T08:00:00.000Z',
        },
      }))
      .mockResolvedValueOnce(jsonResponse(200, {
        ok: true,
        data: {
          job: {
            id: jobId,
            kind: 'daily_records',
            status: 'completed',
            periodSource: { from: '2026-05-01', to: '2026-05-31' },
            userSelection: { userId: 'u-1' },
            cursor: { nextPage: 1, pageSize: 25, hasNextPage: false },
            totals: { usersScanned: 1, usersSynced: 1, synced: 2, created: 1, patched: 1, skipped: 0, failed: 0 },
            lastResult: {
              synced: 2,
              fieldFingerprint: 'job-field-fingerprint',
              multitable: {
                baseId: 'base-rr',
                sheetId: 'sheet-rr',
                viewId: 'view-rr',
              },
            },
            updatedAt: '2026-05-19T08:01:00.000Z',
          },
          pageResult: { synced: 2, hasNextPage: false },
        },
      }))

    mountSection()
    await flushUi()

    const fromInput = container!.querySelector<HTMLInputElement>('[data-report-sync-job-from]')!
    const toInput = container!.querySelector<HTMLInputElement>('[data-report-sync-job-to]')!
    const userInput = container!.querySelector<HTMLInputElement>('[data-report-sync-job-user]')!
    const pageSizeInput = container!.querySelector<HTMLInputElement>('[data-report-sync-job-page-size]')!
    const createButton = container!.querySelector<HTMLButtonElement>('[data-report-sync-job-create]')!

    fromInput.value = '2026-05-01'
    fromInput.dispatchEvent(new Event('input', { bubbles: true }))
    toInput.value = '2026-05-31'
    toInput.dispatchEvent(new Event('input', { bubbles: true }))
    userInput.value = 'u-1'
    userInput.dispatchEvent(new Event('input', { bubbles: true }))
    pageSizeInput.value = '25'
    pageSizeInput.dispatchEvent(new Event('input', { bubbles: true }))
    await flushUi()
    expect(createButton.disabled).toBe(false)

    createButton.click()
    await flushUi()

    expect(apiFetch).toHaveBeenCalledWith('/api/attendance/report-sync-jobs?orgId=org-1', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        kind: 'daily_records',
        mode: 'manual_step',
        pageSize: 25,
        periodSource: { from: '2026-05-01', to: '2026-05-31' },
        userSelection: { userId: 'u-1' },
      }),
    })
    expect(container!.querySelector('[data-report-sync-job-status]')?.textContent).toContain('Report sync job created.')
    expect(container!.querySelector(`[data-report-sync-job-row="${jobId}"]`)?.textContent).toContain('Queued')
    expect(container!.querySelector(`[data-report-sync-job-row="${jobId}"]`)?.textContent).toContain('2026-05-01..2026-05-31')

    container!.querySelector<HTMLButtonElement>(`[data-report-sync-job-run="${jobId}"]`)!.click()
    await flushUi()

    expect(apiFetch).toHaveBeenCalledWith(`/api/attendance/report-sync-jobs/${jobId}/run-next-page?orgId=org-1`, {
      method: 'POST',
    })
    expect(container!.querySelector('[data-report-sync-job-status]')?.textContent).toContain('Report sync job page completed.')
    expect(container!.querySelector(`[data-report-sync-job-row="${jobId}"]`)?.textContent).toContain('Completed')
    expect(container!.querySelector(`[data-report-sync-job-row="${jobId}"]`)?.textContent).toContain('Rows: 2')
    expect(container!.querySelector<HTMLAnchorElement>(`[data-report-sync-job-open-multitable="${jobId}"]`)?.getAttribute('href'))
      .toBe('/multitable/sheet-rr/view-rr?baseId=base-rr')
  })

  it('loads report sync jobs and cancels a queued period job', async () => {
    const jobId = '55555555-5555-4555-8555-555555555555'
    vi.mocked(apiFetch)
      .mockResolvedValueOnce(jsonResponse(200, populatedCatalogPayload()))
      .mockResolvedValueOnce(jsonResponse(200, {
        ok: true,
        data: {
          items: [
            {
              id: jobId,
              kind: 'period_summaries',
              status: 'queued',
              periodSource: { cycleId: '11111111-1111-4111-8111-111111111111' },
              userSelection: { allUsers: true },
              cursor: { nextPage: 3, pageSize: 50, hasNextPage: true },
              totals: { usersScanned: 100, synced: 98, failed: 2 },
              error: null,
              updatedAt: '2026-05-19T08:10:00.000Z',
            },
          ],
        },
      }))
      .mockResolvedValueOnce(jsonResponse(200, {
        ok: true,
        data: {
          id: jobId,
          kind: 'period_summaries',
          status: 'canceled',
          periodSource: { cycleId: '11111111-1111-4111-8111-111111111111' },
          userSelection: { allUsers: true },
          cursor: { nextPage: 3, pageSize: 50, hasNextPage: true },
          totals: { usersScanned: 100, synced: 98, failed: 2 },
          finishedAt: '2026-05-19T08:11:00.000Z',
          updatedAt: '2026-05-19T08:11:00.000Z',
        },
      }))

    mountSection()
    await flushUi()

    container!.querySelector<HTMLButtonElement>('[data-report-sync-job-load]')!.click()
    await flushUi()

    expect(apiFetch).toHaveBeenCalledWith('/api/attendance/report-sync-jobs?orgId=org-1')
    const row = container!.querySelector(`[data-report-sync-job-row="${jobId}"]`)
    expect(row?.textContent).toContain('Period summaries')
    expect(row?.textContent).toContain('cycle:11111111-1111-4111-8111-111111111111')
    expect(row?.textContent).toContain('All active users')
    expect(row?.textContent).toContain('Next page: 3')
    // The job time goes through the page's own stamp formatter, never the raw server string.
    expect(row?.querySelector('[data-report-sync-job-time]')?.textContent).toBe('stamp(2026-05-19T08:10:00.000Z)')

    container!.querySelector<HTMLButtonElement>(`[data-report-sync-job-cancel="${jobId}"]`)!.click()
    await flushUi()

    expect(apiFetch).toHaveBeenCalledWith(`/api/attendance/report-sync-jobs/${jobId}/cancel?orgId=org-1`, {
      method: 'POST',
    })
    expect(container!.querySelector('[data-report-sync-job-status]')?.textContent).toContain('Report sync job canceled.')
    expect(container!.querySelector(`[data-report-sync-job-row="${jobId}"]`)?.textContent).toContain('Canceled')
    expect(container!.querySelector<HTMLButtonElement>(`[data-report-sync-job-run="${jobId}"]`)?.disabled).toBe(true)
    expect(container!.querySelector<HTMLButtonElement>(`[data-report-sync-job-cancel="${jobId}"]`)?.disabled).toBe(true)
  })
})
