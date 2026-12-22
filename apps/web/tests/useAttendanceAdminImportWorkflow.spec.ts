import { nextTick } from 'vue'
import { describe, expect, it, vi } from 'vitest'
import * as XLSX from 'xlsx'
import { useAttendanceAdminImportWorkflow } from '../src/views/attendance/useAttendanceAdminImportWorkflow'

function buildXlsxFile(rows: unknown[][], name = '6月考勤(5).xlsx'): File {
  const workbook = XLSX.utils.book_new()
  XLSX.utils.book_append_sheet(workbook, XLSX.utils.aoa_to_sheet(rows), '打卡日报')
  const buffer = XLSX.write(workbook, { type: 'array', bookType: 'xlsx' }) as ArrayBuffer
  return new File([buffer], name, { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' })
}

const tr = (en: string, _zh: string) => en

function jsonResponse(status: number, payload: unknown): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => payload,
    text: async () => JSON.stringify(payload),
  } as unknown as Response
}

function textResponse(status: number, text: string, contentType = 'text/plain'): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: {
      get: (name: string) => name.toLowerCase() === 'content-type' ? contentType : null,
    },
    json: async () => {
      throw new Error('Not JSON')
    },
    text: async () => text,
  } as unknown as Response
}

function createWorkflow(overrides: Parameters<typeof useAttendanceAdminImportWorkflow>[0] = {}) {
  const setStatus = overrides.setStatus ?? vi.fn()
  const setStatusFromError = overrides.setStatusFromError ?? vi.fn()
  const loadRecords = overrides.loadRecords ?? vi.fn(async () => undefined)
  const loadImportBatches = overrides.loadImportBatches ?? vi.fn(async () => undefined)
  const downloadText = overrides.downloadText ?? vi.fn()
  const apiFetch = overrides.apiFetch ?? vi.fn(async () => {
    throw new Error('Unexpected request')
  })

  const workflow = useAttendanceAdminImportWorkflow({
    tr,
    defaultTimezone: 'Asia/Shanghai',
    getOrgId: () => 'org-1',
    getUserId: () => 'user-1',
    readImportDebugOptions: () => ({
      forceUploadCsv: false,
      forceAsyncImport: false,
      forceTimeoutOnce: false,
      pollIntervalMs: null,
      pollTimeoutMs: null,
    }),
    apiFetch,
    setStatus,
    setStatusFromError,
    downloadText,
    loadRecords,
    loadImportBatches,
    ...overrides,
  })

  return {
    workflow,
    apiFetch,
    downloadText,
    loadImportBatches,
    loadRecords,
    setStatus,
    setStatusFromError,
  }
}

describe('useAttendanceAdminImportWorkflow', () => {
  it('binds prepare and preview to the organization in the import payload', async () => {
    const selectedOrgId = '00000000-0000-4000-8000-000000000111'
    const payloadOrgId = '00000000-0000-4000-8000-000000000222'
    let preparePayload: Record<string, unknown> | null = null
    let previewPayload: Record<string, unknown> | null = null
    const { workflow } = createWorkflow({
      getOrgId: () => selectedOrgId,
      apiFetch: vi.fn(async (input: string, init?: RequestInit) => {
        if (input === '/api/attendance/import/prepare') {
          preparePayload = JSON.parse(String(init?.body ?? '{}'))
          return jsonResponse(200, {
            ok: true,
            data: { commitToken: 'payload-org-token', expiresAt: '2099-01-01T00:00:00.000Z' },
          })
        }
        if (input === '/api/attendance/import/preview') {
          previewPayload = JSON.parse(String(init?.body ?? '{}'))
          return jsonResponse(200, {
            ok: true,
            data: { items: [], csvWarnings: [], groupWarnings: [], rowCount: 1 },
          })
        }
        throw new Error(`Unexpected request: ${input}`)
      }),
    })
    workflow.importForm.payload = JSON.stringify({
      orgId: payloadOrgId,
      source: 'manual',
      rows: [{ userId: 'u-1', workDate: '2026-09-12' }],
    })

    await workflow.previewImport()

    expect(preparePayload).toEqual({ orgId: payloadOrgId })
    expect(previewPayload).toMatchObject({ orgId: payloadOrgId, commitToken: 'payload-org-token' })
  })

  it('loads template and seeds payload, mode, and mapping profiles', async () => {
    const { workflow, apiFetch, setStatus } = createWorkflow({
      apiFetch: vi.fn(async (input: string) => {
        expect(input).toBe('/api/attendance/import/template')
        return jsonResponse(200, {
          ok: true,
          data: {
            payloadExample: {
              source: 'dingtalk_csv',
              mode: 'merge',
              columns: ['userId'],
            },
            mappingProfiles: [
              {
                id: 'profile-a',
                name: 'DingTalk',
                source: 'dingtalk_csv',
                description: 'Maps DingTalk CSV headers to attendance fields.',
                requiredFields: ['userId', 'workDate'],
                userMapKeyField: 'empNo',
                userMapSourceFields: ['工号', '姓名'],
                mapping: {
                  userId: '工号',
                  workDate: '日期',
                },
              },
            ],
          },
        })
      }),
    })

    await workflow.loadImportTemplate()

    expect(apiFetch).toHaveBeenCalledTimes(1)
    expect(workflow.importMode.value).toBe('merge')
    expect(JSON.parse(workflow.importForm.payload)).toEqual({
      source: 'dingtalk_csv',
      mode: 'merge',
      columns: ['userId'],
    })
    expect(workflow.importTemplateGuide.value).toEqual({
      source: 'dingtalk_csv',
      mode: 'merge',
      columns: ['userId'],
      requiredFields: [],
      sampleHeader: 'userId',
      fieldGuides: [
        { field: 'source', meaningEn: 'Import source that selects the parser and mapping path.', meaningZh: '导入来源，用于选择解析器和映射路径。' },
        { field: 'mode', meaningEn: 'Import behavior. override replaces matching user/date rows; merge keeps existing values when new fields are missing.', meaningZh: '导入行为。override 会覆盖同用户同日期记录；merge 在缺少新字段时保留已有值。' },
        { field: 'columns', meaningEn: 'Source column names or column definitions used by the template.', meaningZh: '模板使用的源列名或列定义。' },
      ],
    })
    expect(workflow.importMappingProfiles.value.map((item) => item.id)).toEqual(['profile-a'])
    expect(setStatus).toHaveBeenCalledWith('Import template loaded.', 'info', undefined)
  })

  it('downloads a CSV template from the server endpoint', async () => {
    const { workflow, downloadText, setStatus } = createWorkflow({
      apiFetch: vi.fn(async (input: string) => {
        expect(input).toBe('/api/attendance/import/template.csv')
        return textResponse(200, 'userId,workDate,firstInAt\nuser-1,2026-03-23,2026-03-23T09:00:00Z\n', 'text/csv')
      }),
    })

    await workflow.downloadImportTemplateCsv()

    expect(downloadText).toHaveBeenCalledWith(
      'attendance-import-template-attendance.csv',
      '\ufeffuserId,workDate,firstInAt\nuser-1,2026-03-23,2026-03-23T09:00:00Z\n',
      'text/csv;charset=utf-8',
    )
    expect(setStatus).toHaveBeenLastCalledWith('CSV template downloaded.', 'info', undefined)
  })

  it('falls back to the local template guide when the CSV endpoint is unavailable', async () => {
    const apiFetch = vi.fn(async (input: string) => {
      if (input === '/api/attendance/import/template.csv') {
        return jsonResponse(404, {
          ok: false,
          error: {
            code: 'NOT_FOUND',
            message: 'missing',
          },
        })
      }
      if (input === '/api/attendance/import/template') {
        return jsonResponse(200, {
          ok: true,
          data: {
            payloadExample: {
              source: 'dingtalk_csv',
              mode: 'merge',
              columns: ['userId', 'workDate', 'firstInAt'],
            },
            mappingProfiles: [],
          },
        })
      }
      throw new Error(`Unexpected request: ${input}`)
    })

    const { workflow, downloadText, setStatus } = createWorkflow({ apiFetch })

    await workflow.downloadImportTemplateCsv()

    expect(apiFetch).toHaveBeenNthCalledWith(
      1,
      '/api/attendance/import/template.csv',
      expect.objectContaining({
        headers: {
          Accept: 'text/csv',
        },
      }),
    )
    expect(apiFetch).toHaveBeenNthCalledWith(2, '/api/attendance/import/template')
    expect(downloadText).toHaveBeenCalledWith(
      'attendance-import-template-dingtalk_csv.csv',
      '\ufeffuserId,workDate,firstInAt\n,,\n',
      'text/csv;charset=utf-8',
    )
    expect(setStatus).toHaveBeenLastCalledWith('CSV template downloaded.', 'info', undefined)
  })

  it('downloads the built-in mapped template when the CSV endpoint and template JSON both fail', async () => {
    const apiFetch = vi.fn(async () => jsonResponse(530, {
      ok: false,
      error: { code: 'ORIGIN_ERROR', message: 'tunnel error' },
    }))
    const { workflow, downloadText, setStatus } = createWorkflow({ apiFetch })

    await workflow.downloadImportTemplateCsv()

    expect(downloadText).toHaveBeenCalledWith(
      'attendance-import-template-dingtalk_csv.csv',
      expect.stringContaining('UserId,日期,工号,姓名,考勤组,上班1打卡时间,下班1打卡时间'),
      'text/csv;charset=utf-8',
    )
    const csv = String(downloadText.mock.calls.at(-1)?.[1] ?? '')
    expect(csv.charCodeAt(0)).toBe(0xfeff)
    expect(csv).toContain('user@example.com')
    expect(setStatus).toHaveBeenLastCalledWith('CSV template downloaded.', 'info', undefined)
  })

  it('builds a selected profile guide with readable field meanings', async () => {
    const { workflow } = createWorkflow({
      apiFetch: vi.fn(async () => jsonResponse(200, {
        ok: true,
        data: {
          payloadExample: {
            source: 'dingtalk_csv',
            mode: 'override',
            columns: ['userId', 'workDate', 'firstInAt'],
          },
          mappingProfiles: [
            {
              id: 'profile-a',
              name: 'DingTalk',
              source: 'dingtalk_csv',
              description: 'Maps DingTalk CSV headers to attendance fields.',
              requiredFields: ['userId', 'workDate'],
              userMapKeyField: 'empNo',
              userMapSourceFields: ['工号', '姓名'],
              mapping: {
                userId: '工号',
                workDate: '日期',
                firstInAt: '上班打卡',
              },
            },
          ],
        },
      })),
    })

    await workflow.loadImportTemplate()
    workflow.importProfileId.value = 'profile-a'

    expect(workflow.selectedImportProfileGuide.value).toEqual({
      name: 'DingTalk',
      description: 'Maps DingTalk CSV headers to attendance fields.',
      requiredFields: ['userId', 'workDate'],
      userMapKeyField: 'empNo',
      userMapSourceFields: ['工号', '姓名'],
      mappingEntries: [
        {
          field: 'userId',
          targetField: 'userId',
          sourceField: '工号',
          meaningEn: 'Target attendance user ID.',
          meaningZh: '考勤目标用户 ID。',
        },
        {
          field: 'workDate',
          targetField: 'workDate',
          sourceField: '日期',
          meaningEn: 'Attendance date for the imported record.',
          meaningZh: '导入记录对应的考勤日期。',
        },
        {
          field: 'firstInAt',
          targetField: 'firstInAt',
          sourceField: '上班打卡',
          meaningEn: 'First clock-in timestamp for the day.',
          meaningZh: '当天第一次打卡时间。',
        },
      ],
    })
  })

  it('applies the selected mapping profile into the payload', () => {
    const { workflow, setStatus } = createWorkflow()

    workflow.importForm.payload = JSON.stringify({}, null, 2)
    workflow.importMappingProfiles.value = [
      {
        id: 'profile-a',
        name: 'DingTalk',
        source: 'dingtalk_csv',
        mapping: { userId: '工号', inAt: '上班打卡' },
      },
    ]
    workflow.importProfileId.value = 'profile-a'
    workflow.importMode.value = 'merge'

    workflow.applyImportProfile()

    expect(JSON.parse(workflow.importForm.payload)).toEqual({
      mappingProfileId: 'profile-a',
      mapping: { userId: '工号', inAt: '上班打卡' },
      mode: 'merge',
      source: 'dingtalk_csv',
    })
    expect(setStatus).toHaveBeenCalledWith('Applied mapping profile: DingTalk', 'info', undefined)
  })

  it('backfills group sync and user map controls from payload changes', async () => {
    const { workflow } = createWorkflow()
    const groupRuleSetId = '11111111-1111-1111-1111-111111111111'

    workflow.importForm.payload = JSON.stringify({
      source: 'manual',
      userMapKeyField: 'empNo',
      userMapSourceFields: ['工号', '姓名'],
      userMap: { empNo: { userId: 'u-1' } },
      groupSync: {
        autoCreate: true,
        autoAssignMembers: false,
        ruleSetId: groupRuleSetId,
        timezone: 'Asia/Shanghai',
      },
    })

    await nextTick()

    expect(workflow.importMode.value).toBe('override')
    expect(workflow.importUserMap.value).toEqual({ empNo: { userId: 'u-1' } })
    expect(workflow.importUserMapKeyField.value).toBe('empNo')
    expect(workflow.importUserMapSourceFields.value).toBe('工号, 姓名')
    expect(workflow.importGroupAutoCreate.value).toBe(true)
    expect(workflow.importGroupAutoAssign.value).toBe(false)
    expect(workflow.importGroupRuleSetId.value).toBe(groupRuleSetId)
    expect(workflow.importGroupTimezone.value).toBe('Asia/Shanghai')

    workflow.importForm.payload = JSON.stringify({
      source: 'manual',
    })

    await nextTick()

    expect(workflow.importUserMap.value).toBeNull()
    expect(workflow.importUserMapKeyField.value).toBe('')
    expect(workflow.importUserMapSourceFields.value).toBe('')
    expect(workflow.importGroupAutoCreate.value).toBe(false)
    expect(workflow.importGroupAutoAssign.value).toBe(false)
    expect(workflow.importGroupRuleSetId.value).toBe('')
    expect(workflow.importGroupTimezone.value).toBe('')
  })

  it('builds import payloads from the current UI controls and drops stale group sync data', async () => {
    const { workflow } = createWorkflow()
    const groupRuleSetId = '22222222-2222-2222-2222-222222222222'

    workflow.importForm.payload = JSON.stringify({
      source: 'manual',
      mode: 'merge',
      userMapKeyField: 'empNo',
      userMapSourceFields: ['工号', '姓名'],
      userMap: { empNo: { userId: 'u-1' } },
      groupSync: {
        autoCreate: true,
        autoAssignMembers: true,
        ruleSetId: groupRuleSetId,
        timezone: 'Asia/Shanghai',
      },
    })

    await nextTick()

    const initialPayload = workflow.buildImportPayload()
    expect(initialPayload).toMatchObject({
      source: 'manual',
      mode: 'merge',
      orgId: 'org-1',
      userId: 'user-1',
      userMapKeyField: 'empNo',
      userMapSourceFields: ['工号', '姓名'],
      userMap: { empNo: { userId: 'u-1' } },
      groupSync: {
        autoCreate: true,
        autoAssignMembers: true,
        ruleSetId: groupRuleSetId,
        timezone: 'Asia/Shanghai',
      },
    })

    workflow.importGroupAutoCreate.value = false
    workflow.importGroupAutoAssign.value = false
    workflow.importGroupRuleSetId.value = ''
    workflow.importGroupTimezone.value = ''
    workflow.importUserMap.value = null
    workflow.importUserMapKeyField.value = ''
    workflow.importUserMapSourceFields.value = ''

    const updatedPayload = workflow.buildImportPayload()
    expect(updatedPayload).toMatchObject({
      source: 'manual',
      mode: 'merge',
      orgId: 'org-1',
      userId: 'user-1',
    })
    expect(updatedPayload?.groupSync).toBeUndefined()
    expect(updatedPayload?.userMap).toBeUndefined()
    expect(updatedPayload?.userMapKeyField).toBeUndefined()
    expect(updatedPayload?.userMapSourceFields).toBeUndefined()
  })

  it('loads a small CSV via local file text and writes csvText into payload', async () => {
    const readFileText = vi.fn(async () => 'userId,workDate\nu-1,2026-03-12\n')
    const { workflow, apiFetch, setStatus } = createWorkflow({ readFileText })
    const file = new File(['userId,workDate\nu-1,2026-03-12\n'], 'attendance.csv', { type: 'text/csv' })

    workflow.importForm.payload = JSON.stringify({
      source: 'manual',
      convertedArtifactFileId: 'stale-artifact',
      convertedSheetName: 'stale-sheet',
      columns: ['userId', { id: '', name: 'workDate' }],
    }, null, 2)
    workflow.importMode.value = 'override'
    workflow.setImportCsvFile(file)

    await workflow.applyImportCsvFile()

    const payload = JSON.parse(workflow.importForm.payload)
    expect(apiFetch).not.toHaveBeenCalled()
    expect(readFileText).toHaveBeenCalledWith(file)
    expect(payload.orgId).toBe('org-1')
    expect(payload.csvText).toBe('userId,workDate\nu-1,2026-03-12\n')
    expect(payload.source).toBe('manual')
    expect(payload.mode).toBe('override')
    expect(payload.csvFileId).toBeUndefined()
    expect(payload.convertedArtifactFileId).toBeUndefined()
    expect(payload.convertedSheetName).toBeUndefined()
    expect(workflow.buildImportPayload()?.columns).toEqual([
      { id: 'userId', name: 'userId' },
      { id: 'workDate', name: 'workDate' },
    ])
    expect(workflow.importPayloadRowCountHint.value).toBe(1)
    expect(workflow.importPreviewLane.value).toBe('sync')
    expect(workflow.importCommitLane.value).toBe('sync')
    expect(workflow.importPreviewLaneHint.value).toBe(
      'Preview will stay in one request because 1 rows are below the chunk threshold (10000).'
    )
    expect(workflow.importCommitLaneHint.value).toBe(
      'Import will stay synchronous because 1 rows are below the async threshold (50000).'
    )
    expect(setStatus).toHaveBeenCalledWith('CSV loaded: attendance.csv', 'info', undefined)
  })

  it('uploads a large CSV file and switches preview/import lanes to async', async () => {
    const file = new File(['userId,workDate\nu-1,2026-03-12\n'], 'attendance.csv', { type: 'text/csv' })
    const { workflow, apiFetch, setStatus } = createWorkflow({
      readImportDebugOptions: () => ({
        forceUploadCsv: true,
        forceAsyncImport: false,
        forceTimeoutOnce: false,
        pollIntervalMs: null,
        pollTimeoutMs: null,
      }),
      apiFetch: vi.fn(async (input: string) => {
        expect(input).toContain('/api/attendance/import/upload?')
        return jsonResponse(201, {
          ok: true,
          data: {
            fileId: 'csv-file-1',
            rowCount: 60000,
            bytes: 1024,
            expiresAt: '2026-03-12T10:00:00.000Z',
          },
        })
      }),
    })

    workflow.importForm.payload = JSON.stringify({ source: 'manual' }, null, 2)
    workflow.setImportCsvFile(file)

    await workflow.applyImportCsvFile()

    const payload = JSON.parse(workflow.importForm.payload)
    expect(apiFetch).toHaveBeenCalledTimes(1)
    expect(payload.csvFileId).toBe('csv-file-1')
    expect(payload.csvText).toBeUndefined()
    expect(workflow.importCsvFileId.value).toBe('csv-file-1')
    expect(workflow.importCsvFileRowCountHint.value).toBe(60000)
    expect(workflow.importCsvFileExpiresAt.value).toBe('2026-03-12T10:00:00.000Z')
    expect(workflow.importPayloadRowCountHint.value).toBe(60000)
    expect(workflow.importPreviewLane.value).toBe('async')
    expect(workflow.importCommitLane.value).toBe('async')
    expect(workflow.importPreviewLaneHint.value).toBe(
      'Preview will queue an async job because 60000 rows meet the async threshold (50000).'
    )
    expect(workflow.importCommitLaneHint.value).toBe(
      'Import will queue an async job because 60000 rows meet the async threshold (50000).'
    )
    expect(setStatus).toHaveBeenCalledWith('CSV uploaded: attendance.csv (60000 rows).', 'info', undefined)
  })

  it('marks large inline rows payloads as chunked preview while keeping sync commit below async threshold', () => {
    const { workflow } = createWorkflow({
      thresholds: {
        previewChunkThreshold: 10,
        previewChunkSize: 5,
        previewAsyncThreshold: 50,
        commitAsyncThreshold: 100,
      },
    })

    workflow.importForm.payload = JSON.stringify({
      source: 'manual',
      rows: Array.from({ length: 12 }, (_, index) => ({
        userId: `u-${index + 1}`,
        workDate: '2026-03-12',
      })),
    })

    expect(workflow.importPayloadRowCountHint.value).toBe(12)
    expect(workflow.importPreviewLane.value).toBe('chunked')
    expect(workflow.importCommitLane.value).toBe('sync')
    expect(workflow.importPreviewLaneHint.value).toBe(
      'Preview will split into about 3 chunks because 12 rows exceed the chunk threshold (10).'
    )
    expect(workflow.importCommitLaneHint.value).toBe(
      'Import will stay synchronous because 12 rows are below the async threshold (100).'
    )
  })

  it('clears stale preview state and reports through setStatusFromError on preview failure', async () => {
    const setStatusFromError = vi.fn()
    const { workflow } = createWorkflow({
      setStatusFromError,
      apiFetch: vi.fn(async (input: string) => {
        if (input === '/api/attendance/import/prepare') {
          return jsonResponse(200, {
            ok: true,
            data: { commitToken: 'token-1', expiresAt: '2026-03-12T01:00:00.000Z' },
          })
        }
        if (input === '/api/attendance/import/preview') {
          return jsonResponse(500, {
            ok: false,
            error: { code: 'PREVIEW_FAILED', message: 'preview failed hard' },
          })
        }
        throw new Error(`Unexpected request: ${input}`)
      }),
    })

    workflow.importForm.payload = JSON.stringify({
      source: 'manual',
      rows: [{ userId: 'u-1', workDate: '2026-03-12' }],
    })
    workflow.importPreview.value = [
      {
        userId: 'stale-user',
        workDate: '2026-03-10',
        workMinutes: 480,
        lateMinutes: 0,
        earlyLeaveMinutes: 0,
        status: 'normal',
      },
    ]
    workflow.importCsvWarnings.value = ['stale warning']

    await workflow.previewImport()

    expect(workflow.importPreview.value).toEqual([])
    expect(workflow.importCsvWarnings.value).toEqual([])
    expect(workflow.importPreviewTask.value?.status).toBe('failed')
    expect(setStatusFromError).toHaveBeenCalledTimes(1)
    expect(setStatusFromError.mock.calls[0]?.[1]).toBe('Failed to preview import')
    expect(setStatusFromError.mock.calls[0]?.[2]).toBe('import-preview')
  })

  it.each([
    {
      name: 'preview invalid JSON',
      invoke: async (workflow: ReturnType<typeof useAttendanceAdminImportWorkflow>) => workflow.previewImport(),
      expectedMeta: {
        context: 'import-preview',
        hint: 'Fix JSON syntax in payload and retry preview.',
        action: 'retry-preview-import',
      },
    },
    {
      name: 'run invalid JSON',
      invoke: async (workflow: ReturnType<typeof useAttendanceAdminImportWorkflow>) => workflow.runImport(),
      expectedMeta: {
        context: 'import-run',
        hint: 'Fix JSON syntax in payload and retry import.',
        action: 'retry-run-import',
      },
    },
  ])('reports retry metadata for $name', async ({ invoke, expectedMeta }) => {
    const { workflow, apiFetch, setStatus } = createWorkflow()

    workflow.importForm.payload = '{'

    await invoke(workflow)

    expect(apiFetch).not.toHaveBeenCalled()
    expect(setStatus).toHaveBeenCalledWith(
      'Invalid JSON payload for import.',
      'error',
      expectedMeta,
    )
  })

  it('refreshes records and batches after a successful import commit', async () => {
    const loadRecords = vi.fn(async () => undefined)
    const loadImportBatches = vi.fn(async () => undefined)
    const { workflow, apiFetch, setStatus } = createWorkflow({
      loadRecords,
      loadImportBatches,
      apiFetch: vi.fn(async (input: string, init?: RequestInit) => {
        const url = String(input)
        if (url === '/api/attendance/import/prepare') {
          return jsonResponse(200, {
            ok: true,
            data: { commitToken: 'token-1', expiresAt: '2026-03-12T01:00:00.000Z' },
          })
        }
        if (url === '/api/attendance/import/commit' && init?.method === 'POST') {
          return jsonResponse(200, {
            ok: true,
            data: {
              imported: 2,
              processedRows: 2,
              failedRows: 0,
              meta: { groupCreated: 0, groupMembersAdded: 0 },
            },
          })
        }
        throw new Error(`Unexpected request: ${url}`)
      }),
    })

    workflow.importForm.payload = JSON.stringify({
      source: 'manual',
      rows: [
        { userId: 'u-1', workDate: '2026-03-11' },
        { userId: 'u-2', workDate: '2026-03-12' },
      ],
    })

    await workflow.runImport()

    expect(apiFetch).toHaveBeenCalledTimes(2)
    expect(loadRecords).toHaveBeenCalledTimes(1)
    expect(loadImportBatches).toHaveBeenCalledWith({ orgId: 'org-1' })
    expect(workflow.importCommitToken.value).toBe('')
    expect(workflow.importCommitTokenExpiresAt.value).toBe('')
    expect(setStatus).toHaveBeenCalledWith('Imported 2 rows. (processed=2, failed=0, elapsedMs=0)', 'info', undefined)
  })

  it.each([
    {
      label: 'records changed before apply, no stored error',
      job: { error: null, executionReasonCode: 'ATTENDANCE_IMPORT_LEGACY_PLAN_PRECONDITION_CHANGED' },
      message: 'Some attendance records changed while this import was being applied (for example a punch, an approval, or a day\'s timezone being frozen). Nothing was written. Preview the file again, then import. If this message appears again, ask an attendance administrator.',
    },
    {
      label: 'another reason, no stored error',
      job: { error: null, executionReasonCode: 'SEGMENT_CALCULATION_SUSPENDED' },
      message: 'Import job failed',
    },
    {
      label: 'records changed before apply, stored error',
      job: { error: 'stored job error', executionReasonCode: 'ATTENDANCE_IMPORT_LEGACY_PLAN_PRECONDITION_CHANGED' },
      message: 'stored job error',
    },
  ])('a failed async import job reports its failure ($label)', async ({ job, message }) => {
    const { workflow, setStatusFromError } = createWorkflow({
      readImportDebugOptions: () => ({
        forceUploadCsv: false,
        forceAsyncImport: true,
        forceTimeoutOnce: false,
        pollIntervalMs: 1,
        pollTimeoutMs: null,
      }),
      apiFetch: vi.fn(async (input: string, init?: RequestInit) => {
        const url = String(input)
        if (url === '/api/attendance/import/prepare') {
          return jsonResponse(200, {
            ok: true,
            data: { commitToken: 'token-1', expiresAt: '2099-01-01T00:00:00.000Z' },
          })
        }
        if (url === '/api/attendance/import/commit-async' && init?.method === 'POST') {
          return jsonResponse(200, {
            ok: true,
            data: { job: { id: 'job-1', status: 'queued', kind: 'commit', progress: 0, total: 1 } },
          })
        }
        if (url === '/api/attendance/import/jobs/job-1') {
          return jsonResponse(200, {
            ok: true,
            data: { id: 'job-1', status: 'failed', kind: 'commit', progress: 0, total: 1, ...job },
          })
        }
        throw new Error(`Unexpected request: ${url}`)
      }),
    })

    workflow.importForm.payload = JSON.stringify({
      source: 'manual',
      rows: [{ userId: 'u-1', workDate: '2026-03-11' }],
    })

    await workflow.runImport()

    expect(setStatusFromError).toHaveBeenCalledTimes(1)
    const [error, , context] = vi.mocked(setStatusFromError).mock.calls[0]
    expect(error).toMatchObject({ code: 'IMPORT_JOB_FAILED', message })
    expect(context).toBe('import-run')
  })

  it('blocks a macro workbook (.xlsm) at selection: no apiFetch, actionable zh error, file not stored', async () => {
    const readFileText = vi.fn(async () => 'should-not-be-read')
    const { workflow, apiFetch, setStatus } = createWorkflow({
      readFileText,
      tr: (_en: string, zh: string) => zh,
    })
    const xlsx = new File([new Uint8Array([0x50, 0x4b, 0x03, 0x04])], '6月考勤(5).xlsm', {
      type: 'application/vnd.ms-excel.sheet.macroEnabled.12',
    })
    const input = { files: [xlsx], value: '6月考勤(5).xlsm' }

    await workflow.handleImportCsvChange({ target: input } as unknown as Event)

    expect(apiFetch).not.toHaveBeenCalled()
    expect(readFileText).not.toHaveBeenCalled()
    expect(workflow.importCsvFile.value).toBeNull()
    expect(workflow.importCsvFileName.value).toBe('')
    expect(input.value).toBe('')
    expect(setStatus).toHaveBeenCalledTimes(1)
    const [message, kind, meta] = setStatus.mock.calls[0]
    expect(kind).toBe('error')
    expect(message).toContain('另存为')
    expect(message).toContain('CSV')
    expect(meta?.action).toBe('retry-preview-import')
  })

  it('blocks a spreadsheet renamed to .csv via magic bytes at selection', async () => {
    const { workflow, apiFetch, setStatus } = createWorkflow({
      tr: (_en: string, zh: string) => zh,
    })
    const renamed = new File([new Uint8Array([0x50, 0x4b, 0x03, 0x04])], 'data.csv', { type: 'text/csv' })

    await workflow.handleImportCsvChange({ target: { files: [renamed], value: 'data.csv' } } as unknown as Event)

    expect(apiFetch).not.toHaveBeenCalled()
    expect(workflow.importCsvFile.value).toBeNull()
    expect(setStatus).toHaveBeenCalledTimes(1)
    expect(setStatus.mock.calls[0][0]).toContain('另存为')
    expect(setStatus.mock.calls[0][1]).toBe('error')
  })

  it('race guard: a stale BLOCKED verdict cannot clobber a newer selection', async () => {
    const { workflow, setStatus } = createWorkflow({ tr: (_en: string, zh: string) => zh })
    let releaseSlow!: (buffer: ArrayBuffer) => void
    const slowFile = {
      name: 'slow.csv',
      slice: () => ({ arrayBuffer: () => new Promise<ArrayBuffer>(resolve => { releaseSlow = resolve }) }),
    } as unknown as File
    const fastFile = new File(['userId,workDate\nu-1,2026-03-12\n'], 'fast.csv', { type: 'text/csv' })

    const sharedInput = { files: [slowFile], value: 'slow.csv' }
    const pending = workflow.handleImportCsvChange({ target: sharedInput } as unknown as Event)
    sharedInput.files = [fastFile]
    sharedInput.value = 'fast.csv'
    await workflow.handleImportCsvChange({ target: sharedInput } as unknown as Event)
    expect(workflow.importCsvFile.value).toBe(fastFile)

    releaseSlow(new Uint8Array([0x50, 0x4b, 0x03, 0x04]).buffer)
    await pending

    expect(workflow.importCsvFile.value).toBe(fastFile)
    expect(workflow.importCsvFileName.value).toBe('fast.csv')
    expect(sharedInput.value).toBe('fast.csv')
    expect(setStatus).not.toHaveBeenCalled()
  })

  it('race guard: a stale ACCEPT verdict cannot overwrite the newer file either', async () => {
    const { workflow } = createWorkflow()
    let releaseSlow!: (buffer: ArrayBuffer) => void
    const slowFile = {
      name: 'slow.csv',
      slice: () => ({ arrayBuffer: () => new Promise<ArrayBuffer>(resolve => { releaseSlow = resolve }) }),
    } as unknown as File
    const fastFile = new File(['userId,workDate\nu-1,2026-03-12\n'], 'fast.csv', { type: 'text/csv' })

    const sharedInput = { files: [slowFile], value: 'slow.csv' }
    const pending = workflow.handleImportCsvChange({ target: sharedInput } as unknown as Event)
    sharedInput.files = [fastFile]
    sharedInput.value = 'fast.csv'
    await workflow.handleImportCsvChange({ target: sharedInput } as unknown as Event)

    releaseSlow(new TextEncoder().encode('userId,w').buffer as ArrayBuffer)
    await pending

    expect(workflow.importCsvFile.value).toBe(fastFile)
    expect(workflow.importCsvFileName.value).toBe('fast.csv')
  })

  it('still accepts a normal csv through handleImportCsvChange', async () => {
    const { workflow, apiFetch, setStatus } = createWorkflow()
    const csv = new File(['userId,workDate\nu-1,2026-03-12\n'], 'attendance.csv', { type: 'text/csv' })

    await workflow.handleImportCsvChange({ target: { files: [csv], value: 'attendance.csv' } } as unknown as Event)

    expect(apiFetch).not.toHaveBeenCalled()
    expect(setStatus).not.toHaveBeenCalled()
    expect(workflow.importCsvFile.value).toBe(csv)
    expect(workflow.importCsvFileName.value).toBe('attendance.csv')
  })

  it('defensively blocks applyImportCsvFile when a spreadsheet file slipped into state', async () => {
    const readFileText = vi.fn(async () => 'should-not-be-read')
    const { workflow, apiFetch, setStatus } = createWorkflow({
      readFileText,
      tr: (_en: string, zh: string) => zh,
    })
    const xlsx = new File([new Uint8Array([0x50, 0x4b, 0x03, 0x04])], '6月考勤(5).xlsx', {
      type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    })
    workflow.setImportCsvFile(xlsx)

    await workflow.applyImportCsvFile()

    expect(apiFetch).not.toHaveBeenCalled()
    expect(readFileText).not.toHaveBeenCalled()
    expect(setStatus).toHaveBeenCalledTimes(1)
    expect(setStatus.mock.calls[0][0]).toContain('另存为')
    expect(setStatus.mock.calls[0][1]).toBe('error')
    expect(JSON.parse(workflow.importForm.payload || '{}').csvText).toBeUndefined()
  })

  it('X1: a plain .xlsx converts to CSV at selection and loads through applyImportCsvFile', async () => {
    const readFileText = vi.fn(async () => 'should-not-be-read')
    const file = buildXlsxFile([
      ['日期', '工号', '姓名', '考勤结果'],
      ['2026-06-01', 'EMP001', '张三', '正常'],
    ])
    const { workflow, apiFetch, setStatus } = createWorkflow({
      readFileText,
      apiFetch: vi.fn(async (input: string, init?: RequestInit) => {
        expect(input).toContain('/api/attendance/import/upload-artifact?')
        expect(new URL(input, 'http://localhost').searchParams.get('filename')).toBe(file.name)
        expect(init?.method).toBe('POST')
        expect(init?.body).toBe(file)
        expect((init?.headers as Record<string, string>)['Content-Type']).toBe(file.type)
        return jsonResponse(201, {
          ok: true,
          data: {
            fileId: 'xlsx-artifact-1',
            sha256: 'a'.repeat(64),
            bytes: file.size,
            expiresAt: '2026-06-02T10:00:00.000Z',
          },
        })
      }),
    })

    await workflow.handleImportCsvChange({ target: { files: [file], value: file.name } } as unknown as Event)

    expect(workflow.importCsvFile.value).toBe(file)
    expect(workflow.importCsvConvertedSheetName.value).toBe('打卡日报')
    expect(workflow.importCsvConvertedText.value).toContain('日期,工号,姓名,考勤结果')
    expect(workflow.importCsvConvertedText.value).toContain('2026-06-01,EMP001,张三,正常')
    expect(setStatus).toHaveBeenCalledWith(expect.stringContaining('Excel converted'), 'info', undefined)

    workflow.importForm.payload = JSON.stringify({ source: 'dingtalk_csv' }, null, 2)
    await workflow.applyImportCsvFile()

    const payload = JSON.parse(workflow.importForm.payload)
    expect(payload.csvText).toBe(workflow.importCsvConvertedText.value)
    expect(payload.convertedArtifactFileId).toBe('xlsx-artifact-1')
    expect(payload.convertedSheetName).toBe('打卡日报')
    expect(payload.sha256).toBeUndefined()
    expect(payload.bytes).toBeUndefined()
    expect(readFileText).not.toHaveBeenCalled()
    expect(apiFetch).toHaveBeenCalledTimes(1)
  })

  it('X1: a converted .xlsx uploads one original artifact before a separately uploaded CSV', async () => {
    const file = buildXlsxFile([
      ['日期', '工号'],
      ['2026-06-01', 'EMP001'],
    ])
    const apiFetch = vi.fn(async (input: string, init?: RequestInit) => {
      if (input.includes('/api/attendance/import/upload-artifact?')) {
        expect(init?.body).toBe(file)
        expect((init?.headers as Record<string, string>)['Content-Type']).toBe(file.type)
        return jsonResponse(201, {
          ok: true,
          data: {
            fileId: 'xlsx-artifact-2',
            sha256: 'b'.repeat(64),
            bytes: file.size,
            expiresAt: '2026-06-02T10:00:00.000Z',
          },
        })
      }
      if (input.includes('/api/attendance/import/upload?')) {
        expect((init?.body as File).name).toBe('6月考勤(5).csv')
        return jsonResponse(201, {
          ok: true,
          data: {
            fileId: 'csv-file-2',
            rowCount: 1,
            bytes: 32,
            expiresAt: '2026-06-02T10:00:00.000Z',
          },
        })
      }
      throw new Error(`Unexpected request: ${input}`)
    })
    const { workflow } = createWorkflow({
      apiFetch,
      readImportDebugOptions: () => ({
        forceUploadCsv: true,
        forceAsyncImport: false,
        forceTimeoutOnce: false,
        pollIntervalMs: null,
        pollTimeoutMs: null,
      }),
    })

    await workflow.handleImportCsvChange({ target: { files: [file], value: file.name } } as unknown as Event)
    workflow.importForm.payload = JSON.stringify({ source: 'dingtalk_csv' }, null, 2)
    await workflow.applyImportCsvFile()

    const payload = JSON.parse(workflow.importForm.payload)
    expect(apiFetch).toHaveBeenCalledTimes(2)
    expect(payload.csvFileId).toBe('csv-file-2')
    expect(payload.csvText).toBeUndefined()
    expect(payload.convertedArtifactFileId).toBe('xlsx-artifact-2')
    expect(payload.convertedSheetName).toBe('打卡日报')
  })

  it('X1: an artifact upload error fails closed without writing provenance payload fields', async () => {
    const file = buildXlsxFile([
      ['日期', '工号'],
      ['2026-06-01', 'EMP001'],
    ])
    const { workflow, apiFetch, setStatusFromError } = createWorkflow({
      apiFetch: vi.fn(async (input: string) => {
        expect(input).toContain('/api/attendance/import/upload-artifact?')
        return jsonResponse(502, {
          ok: false,
          error: { code: 'ARTIFACT_UPLOAD_FAILED', message: 'artifact unavailable' },
        })
      }),
    })

    await workflow.handleImportCsvChange({ target: { files: [file], value: file.name } } as unknown as Event)
    workflow.importForm.payload = JSON.stringify({ source: 'dingtalk_csv' }, null, 2)
    await workflow.applyImportCsvFile()

    expect(apiFetch).toHaveBeenCalledTimes(1)
    expect(JSON.parse(workflow.importForm.payload)).toEqual({ source: 'dingtalk_csv' })
    expect(workflow.buildImportPayload()).toBeNull()
    expect(setStatusFromError).toHaveBeenCalledWith(
      expect.any(Error),
      'Failed to load CSV',
      'import-preview',
    )
  })

  it('X1: a corrupt .xlsx surfaces an actionable error and clears the selection', async () => {
    const { workflow, setStatus } = createWorkflow({ tr: (_en: string, zh: string) => zh })
    const corrupt = new File([new Uint8Array([0x50, 0x4b, 0x03, 0x04, 0x00, 0x01])], 'broken.xlsx', {
      type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    })
    const input = { files: [corrupt], value: 'broken.xlsx' }

    await workflow.handleImportCsvChange({ target: input } as unknown as Event)

    expect(workflow.importCsvFile.value).toBeNull()
    expect(workflow.importCsvConvertedText.value).toBe('')
    expect(setStatus).toHaveBeenCalledTimes(1)
    expect(setStatus.mock.calls[0][0]).toContain('另存为 CSV')
    expect(setStatus.mock.calls[0][1]).toBe('error')
    expect(input.value).toBe('')
  })

  it('X1 P2-1: a direct setImportCsvFile(csv) after an xlsx conversion must not reuse the stale converted text', async () => {
    const readFileText = vi.fn(async () => 'userId,workDate\nu-9,2026-06-02\n')
    const xlsx = buildXlsxFile([
      ['日期', '姓名'],
      ['2026-06-01', '张三'],
    ])
    const { workflow, setStatus } = createWorkflow({
      readFileText,
      apiFetch: vi.fn(async () => jsonResponse(201, {
        ok: true,
        data: {
          fileId: 'xlsx-artifact-reselection',
          sha256: 'c'.repeat(64),
          bytes: xlsx.size,
          expiresAt: '2026-06-02T10:00:00.000Z',
        },
      })),
    })
    await workflow.handleImportCsvChange({ target: { files: [xlsx], value: xlsx.name } } as unknown as Event)
    expect(workflow.importCsvConvertedText.value).toContain('2026-06-01,张三')

    const csv = new File(['userId,workDate\nu-9,2026-06-02\n'], 'fresh.csv', { type: 'text/csv' })
    workflow.importForm.payload = JSON.stringify({ source: 'manual' }, null, 2)
    await workflow.applyImportCsvFile()
    expect(JSON.parse(workflow.importForm.payload).convertedArtifactFileId).toBe('xlsx-artifact-reselection')
    workflow.setImportCsvFile(csv)
    expect(workflow.importCsvConvertedText.value).toBe('')
    expect(workflow.importCsvConvertedSheetName.value).toBe('')
    expect(workflow.importCsvConvertedArtifactFileId.value).toBe('')

    await workflow.applyImportCsvFile()

    const payload = JSON.parse(workflow.importForm.payload)
    expect(readFileText).toHaveBeenCalledWith(csv)
    expect(payload.csvText).toBe('userId,workDate\nu-9,2026-06-02\n')
    expect(String(payload.csvText)).not.toContain('张三')
    expect(payload.convertedArtifactFileId).toBeUndefined()
    expect(payload.convertedSheetName).toBeUndefined()
    expect(setStatus).toHaveBeenCalledWith(expect.stringContaining('CSV loaded'), 'info', undefined)
  })

  it('keeps converted provenance fields in the visible field guide order', () => {
    const { workflow } = createWorkflow()
    workflow.importForm.payload = JSON.stringify({
      source: 'dingtalk_csv',
      csvText: '',
      csvFileId: '',
      convertedArtifactFileId: '',
      convertedSheetName: '',
    })

    expect(workflow.importTemplateGuide.value?.fieldGuides.map(field => field.field)).toEqual([
      'source',
      'csvText',
      'csvFileId',
      'convertedArtifactFileId',
      'convertedSheetName',
    ])
  })
})
