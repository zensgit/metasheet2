import { ref } from 'vue'
import { describe, expect, it, vi } from 'vitest'
import {
  buildImportBatchRollbackNotes,
  buildImportBatchRollbackConfirmationMessage,
  buildImportBatchRetryGuidance,
  buildImportBatchActionHints,
  classifyImportBatchItem,
  estimateImportBatchRollbackImpact,
  matchesImportBatchIssueFilter,
  resolveImportBatchSeverity,
  summarizeImportBatchIssueBuckets,
  summarizeImportBatchIssueClusters,
  type AttendanceImportBatch,
  summarizeImportBatchItems,
  type AttendanceImportItem,
  useAttendanceAdminImportBatches,
} from '../src/views/attendance/useAttendanceAdminImportBatches'

const tr = (en: string, _zh: string) => en

function jsonResponse(status: number, payload: unknown): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => payload,
    text: async () => JSON.stringify(payload),
  } as unknown as Response
}

function textResponse(status: number, body: string): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => {
      throw new Error('not json')
    },
    text: async () => body,
  } as unknown as Response
}

function createBatch(overrides: Partial<AttendanceImportBatch> = {}): AttendanceImportBatch {
  return {
    id: 'batch-1',
    rowCount: 2,
    status: 'completed',
    meta: null,
    ...overrides,
  }
}

function createItem(overrides: Partial<AttendanceImportItem> = {}): AttendanceImportItem {
  return {
    id: 'item-1',
    batchId: 'batch-1',
    userId: 'user-1',
    workDate: '2026-03-11',
    recordId: 'record-1',
    previewSnapshot: null,
    ...overrides,
  }
}

describe('useAttendanceAdminImportBatches', () => {
  it('classifies batch items and summarizes anomaly impact', () => {
    const items = [
      createItem({
        id: 'item-1',
        batchId: 'batch-a',
        recordId: 'record-1',
        previewSnapshot: {
          metrics: {
            status: 'normal',
            workMinutes: 480,
          },
        },
      }),
      createItem({
        id: 'item-2',
        batchId: 'batch-a',
        userId: 'user-2',
        recordId: null,
        previewSnapshot: {
          metrics: {
            status: 'late',
            workMinutes: 480,
            lateMinutes: 12,
          },
          warnings: ['late arrival'],
        },
      }),
    ]

    const summary = summarizeImportBatchItems(items)
    expect(summary).toMatchObject({
      totalItems: 2,
      anomalyItems: 1,
      warningItems: 1,
      missingRecordItems: 1,
      lateItems: 1,
      normalItems: 1,
    })
    expect(classifyImportBatchItem(items[1]!).isAnomaly).toBe(true)
    expect(classifyImportBatchItem(items[0]!).isAnomaly).toBe(false)
  })

  it('keeps missing minutes null and preserves finite zero and numeric strings', () => {
    const missing = classifyImportBatchItem(createItem({
      previewSnapshot: {
        metrics: {
          status: 'normal',
          lateMinutes: null,
        },
      },
    }))
    expect(missing).toMatchObject({
      workMinutes: null,
      lateMinutes: null,
      earlyLeaveMinutes: null,
      leaveMinutes: null,
      overtimeMinutes: null,
    })

    const finite = classifyImportBatchItem(createItem({
      previewSnapshot: {
        metrics: {
          status: 'normal',
          workMinutes: 0,
          lateMinutes: '12',
          earlyLeaveMinutes: '0',
          leaveMinutes: ' 30 ',
          overtimeMinutes: 1.5,
        },
      },
    }))
    expect(finite).toMatchObject({
      workMinutes: 0,
      lateMinutes: 12,
      earlyLeaveMinutes: 0,
      leaveMinutes: 30,
      overtimeMinutes: 1.5,
    })
  })

  it('maps non-finite and non-numeric snapshot minutes to null', () => {
    const analysis = classifyImportBatchItem(createItem({
      previewSnapshot: {
        metrics: {
          status: 'normal',
          workMinutes: Number.NaN,
          lateMinutes: 'not-a-number',
          earlyLeaveMinutes: Number.POSITIVE_INFINITY,
          leaveMinutes: true,
          overtimeMinutes: {},
        },
      },
    }))

    expect(analysis).toMatchObject({
      workMinutes: null,
      lateMinutes: null,
      earlyLeaveMinutes: null,
      leaveMinutes: null,
      overtimeMinutes: null,
    })

    const classifyWorkMinutes = (value: unknown) => classifyImportBatchItem(createItem({
      previewSnapshot: { metrics: { workMinutes: value } },
    })).workMinutes
    expect(classifyWorkMinutes('')).toBeNull()
    expect(classifyWorkMinutes('   ')).toBeNull()
    expect(classifyWorkMinutes(' 15 ')).toBe(15)
  })

  it('does not flag or count missing minutes as anomalies', () => {
    const item = createItem({
      previewSnapshot: {
        metrics: {
          status: 'normal',
        },
      },
    })
    const analysis = classifyImportBatchItem(item)

    expect(analysis.isAnomaly).toBe(false)
    expect(resolveImportBatchSeverity(analysis)).toBe('clean')
    expect(matchesImportBatchIssueFilter(analysis, 'late')).toBe(false)
    expect(matchesImportBatchIssueFilter(analysis, 'earlyLeave')).toBe(false)
    expect(matchesImportBatchIssueFilter(analysis, 'leave')).toBe(false)
    expect(matchesImportBatchIssueFilter(analysis, 'overtime')).toBe(false)
    expect(summarizeImportBatchItems([item])).toEqual({
      totalItems: 1,
      anomalyItems: 0,
      warningItems: 0,
      missingRecordItems: 0,
      lateItems: 0,
      earlyLeaveItems: 0,
      leaveItems: 0,
      overtimeItems: 0,
      normalItems: 1,
    })
    expect(summarizeImportBatchIssueClusters([item])).toEqual([
      { key: 'clean', count: 1, severity: 'clean' },
    ])
    expect(estimateImportBatchRollbackImpact(createBatch({ rowCount: 1 }), [item]).policyReviewRows).toBe(0)
  })

  it('keeps explicit zero minutes clean across analysis, filters, counts, and clusters', () => {
    const item = createItem({
      previewSnapshot: {
        metrics: {
          status: 'normal',
          workMinutes: 0,
          lateMinutes: 0,
          earlyLeaveMinutes: 0,
          leaveMinutes: 0,
          overtimeMinutes: 0,
        },
      },
    })
    const analysis = classifyImportBatchItem(item)

    expect(analysis.isAnomaly).toBe(false)
    expect(resolveImportBatchSeverity(analysis)).toBe('clean')
    expect(matchesImportBatchIssueFilter(analysis, 'anomalies')).toBe(false)
    expect(matchesImportBatchIssueFilter(analysis, 'late')).toBe(false)
    expect(matchesImportBatchIssueFilter(analysis, 'earlyLeave')).toBe(false)
    expect(matchesImportBatchIssueFilter(analysis, 'leave')).toBe(false)
    expect(matchesImportBatchIssueFilter(analysis, 'overtime')).toBe(false)
    expect(matchesImportBatchIssueFilter(analysis, 'clean')).toBe(true)
    expect(summarizeImportBatchItems([item])).toEqual({
      totalItems: 1,
      anomalyItems: 0,
      warningItems: 0,
      missingRecordItems: 0,
      lateItems: 0,
      earlyLeaveItems: 0,
      leaveItems: 0,
      overtimeItems: 0,
      normalItems: 1,
    })
    expect(summarizeImportBatchIssueClusters([item])).toEqual([
      { key: 'clean', count: 1, severity: 'clean' },
    ])
    expect(estimateImportBatchRollbackImpact(createBatch({ rowCount: 1 }), [item]).policyReviewRows).toBe(0)
  })

  it('builds issue clusters, filters, and operator hints from batch items', () => {
    const items = [
      createItem({
        id: 'item-1',
        recordId: 'record-1',
        previewSnapshot: {
          metrics: {
            status: 'normal',
            workMinutes: 480,
          },
        },
      }),
      createItem({
        id: 'item-2',
        userId: 'user-2',
        recordId: null,
        previewSnapshot: {
          metrics: {
            status: 'late',
            workMinutes: 480,
            lateMinutes: 12,
          },
          warnings: ['late arrival'],
        },
      }),
    ]

    const warningAnalysis = classifyImportBatchItem(items[1]!)
    expect(resolveImportBatchSeverity(warningAnalysis)).toBe('critical')
    expect(matchesImportBatchIssueFilter(warningAnalysis, 'missingRecord')).toBe(true)
    expect(matchesImportBatchIssueFilter(warningAnalysis, 'warnings')).toBe(true)
    expect(matchesImportBatchIssueFilter(warningAnalysis, 'late')).toBe(true)
    expect(matchesImportBatchIssueFilter(warningAnalysis, 'clean')).toBe(false)

    expect(summarizeImportBatchIssueBuckets(items)).toEqual(
      expect.arrayContaining([
        { filter: 'all', count: 2 },
        { filter: 'anomalies', count: 1 },
        { filter: 'missingRecord', count: 1 },
        { filter: 'warnings', count: 1 },
        { filter: 'late', count: 1 },
        { filter: 'clean', count: 1 },
      ]),
    )
    expect(summarizeImportBatchIssueClusters(items)).toEqual(
      expect.arrayContaining([
        { key: 'missingRecord', count: 1, severity: 'critical' },
        { key: 'warnings', count: 1, severity: 'warning' },
        { key: 'late', count: 1, severity: 'review' },
      ]),
    )
    expect(buildImportBatchActionHints(summarizeImportBatchItems(items), tr)).toEqual(
      expect.arrayContaining([
        expect.stringContaining('missing-record rows first'),
        expect.stringContaining('Export warnings'),
      ]),
    )
  })

  it('estimates rollback impact from loaded batch items', () => {
    const batch = createBatch({ id: 'batch-a', rowCount: 5 })
    const items = [
      createItem({
        id: 'item-1',
        batchId: 'batch-a',
        recordId: 'record-1',
        previewSnapshot: {
          metrics: {
            status: 'normal',
            workMinutes: 480,
          },
        },
      }),
      createItem({
        id: 'item-2',
        batchId: 'batch-a',
        userId: 'user-2',
        recordId: null,
        previewSnapshot: {
          metrics: {
            status: 'late',
            workMinutes: 420,
            lateMinutes: 18,
          },
          warnings: ['missing mapping'],
        },
      }),
    ]

    const estimate = estimateImportBatchRollbackImpact(batch, items)

    expect(estimate).toMatchObject({
      loadedItems: 2,
      totalBatchRows: 5,
      estimatedCommittedRows: 1,
      previewOnlyRows: 1,
      flaggedRows: 1,
      warningRows: 1,
      policyReviewRows: 1,
      isPartial: true,
      coveragePercent: 40,
    })
    expect(buildImportBatchRollbackNotes(estimate, tr)).toEqual(
      expect.arrayContaining([
        expect.stringContaining('Estimate is based on 2 of 5'),
        expect.stringContaining('do not show committed records yet'),
        expect.stringContaining('emitted warnings during preview'),
        expect.stringContaining('policy-sensitive'),
      ]),
    )
  })

  it('builds rollback confirmation details from an impact estimate', () => {
    const batch = createBatch({ id: 'batch-a', rowCount: 5 })
    const message = buildImportBatchRollbackConfirmationMessage(
      batch,
      {
        loadedItems: 5,
        totalBatchRows: 5,
        estimatedCommittedRows: 4,
        previewOnlyRows: 1,
        flaggedRows: 2,
        warningRows: 1,
        policyReviewRows: 1,
        coveragePercent: 100,
        isPartial: false,
      },
      'full',
      tr,
    )

    expect(message).toContain('Rollback batch batch-a?')
    expect(message).toContain('Impact basis: Full batch')
    expect(message).toContain('Coverage: 5 / 5 (100%)')
    expect(message).toContain('Estimated committed rows: 4')
    expect(message).toContain('Preview-only rows: 1')
    expect(message).toContain('This confirmation is based on exact full-batch impact.')
    expect(message).toContain('Continue rollback?')
  })

  it('builds targeted retry guidance from batch source, warnings, and policy-sensitive rows', () => {
    const batch = createBatch({
      id: 'batch-a',
      source: 'api',
      meta: {
        engine: 'bulk',
        chunkConfig: {
          itemsChunkSize: 100,
          recordsChunkSize: 50,
        },
      },
    })
    const items = [
      createItem({
        id: 'item-1',
        batchId: 'batch-a',
        recordId: null,
        previewSnapshot: {
          metrics: {
            status: 'late',
            workMinutes: 450,
            lateMinutes: 18,
          },
          warnings: ['missing mapping'],
        },
      }),
      createItem({
        id: 'item-2',
        batchId: 'batch-a',
        recordId: 'record-2',
        previewSnapshot: {
          metrics: {
            status: 'normal',
            workMinutes: 480,
          },
        },
      }),
    ]

    const summary = summarizeImportBatchItems(items)
    const estimate = estimateImportBatchRollbackImpact(batch, items)
    const steps = buildImportBatchRetryGuidance(batch, summary, estimate, tr)

    expect(steps.map((step) => step.actionLabel)).toEqual(
      expect.arrayContaining([
        'Repair mapping',
        'Retry preview',
        'Tune policy',
        'Fix upstream payload',
        'Keep chunk profile',
      ]),
    )
    expect(steps.some((step) => step.detail.includes('100/50'))).toBe(true)
  })

  it('loads batches and items', async () => {
    const apiFetch = vi.fn(async (input: string) => {
      if (input === '/api/attendance/import/batches?orgId=org-1') {
        return jsonResponse(200, {
          ok: true,
          data: { items: [createBatch({ id: 'batch-a' })] },
        })
      }
      if (input === '/api/attendance/import/batches/batch-a/items') {
        return jsonResponse(200, {
          ok: true,
          data: { items: [createItem({ id: 'item-a', batchId: 'batch-a' })] },
        })
      }
      throw new Error(`Unexpected request: ${input}`)
    })
    const batches = useAttendanceAdminImportBatches({ apiFetch, tr })

    await batches.loadImportBatches({ orgId: 'org-1' })
    await batches.loadImportBatchItems('batch-a')

    expect(batches.importBatches.value.map((item) => item.id)).toEqual(['batch-a'])
    expect(batches.importBatchSelectedId.value).toBe('batch-a')
    expect(batches.importBatchItems.value.map((item) => item.id)).toEqual(['item-a'])
  })

  it('loads exact full-batch impact through paginated item fetch', async () => {
    const apiFetch = vi.fn(async (input: string) => {
      const url = String(input)
      if (url === '/api/attendance/import/batches?orgId=org-1') {
        return jsonResponse(200, {
          ok: true,
          data: {
            items: [
              createBatch({
                id: 'batch-a',
                rowCount: 3,
                source: 'csv',
                meta: {
                  engine: 'bulk',
                },
              }),
            ],
          },
        })
      }
      if (url === '/api/attendance/import/batches/batch-a/items?page=1&pageSize=200') {
        return jsonResponse(200, {
          ok: true,
          data: {
            items: [
              createItem({
                id: 'item-1',
                batchId: 'batch-a',
                recordId: 'record-1',
                previewSnapshot: {
                  metrics: {
                    status: 'normal',
                    workMinutes: 480,
                  },
                },
              }),
              createItem({
                id: 'item-2',
                batchId: 'batch-a',
                recordId: null,
                previewSnapshot: {
                  metrics: {
                    status: 'late',
                    workMinutes: 450,
                    lateMinutes: 18,
                  },
                  warnings: ['late arrival'],
                },
              }),
            ],
            total: 3,
          },
        })
      }
      if (url === '/api/attendance/import/batches/batch-a/items?page=2&pageSize=200') {
        return jsonResponse(200, {
          ok: true,
          data: {
            items: [
              createItem({
                id: 'item-3',
                batchId: 'batch-a',
                recordId: 'record-3',
                previewSnapshot: {
                  metrics: {
                    status: 'normal',
                    workMinutes: 470,
                  },
                },
              }),
            ],
            total: 3,
          },
        })
      }
      throw new Error(`Unexpected request: ${url}`)
    })
    const batches = useAttendanceAdminImportBatches({ apiFetch, tr })

    await batches.loadImportBatches({ orgId: 'org-1' })
    await batches.loadFullImportBatchImpact('batch-a')

    expect(batches.importBatchImpactReport.value).toMatchObject({
      batchId: 'batch-a',
      mode: 'full',
      itemCount: 3,
      summary: {
        totalItems: 3,
        anomalyItems: 1,
        warningItems: 1,
        missingRecordItems: 1,
      },
      estimate: {
        totalBatchRows: 3,
        coveragePercent: 100,
        isPartial: false,
      },
    })
    expect(batches.importStatusMessage.value).toBe('Full-batch impact loaded.')
  })

  it('clears the selected batch details after rollback when that batch is open', async () => {
    const confirm = vi.fn(() => true)
    const apiFetch = vi.fn(async (input: string, init?: RequestInit) => {
      const url = String(input)
      if (url === '/api/attendance/import/batches?orgId=org-1') {
        return jsonResponse(200, {
          ok: true,
          data: { items: [createBatch({ id: 'batch-a' })] },
        })
      }
      if (url === '/api/attendance/import/batches/batch-a/items') {
        return jsonResponse(200, {
          ok: true,
          data: { items: [createItem({ id: 'item-a', batchId: 'batch-a', previewSnapshot: { foo: 'bar' } })] },
        })
      }
      if (url === '/api/attendance/import/rollback/batch-a' && init?.method === 'POST') {
        return jsonResponse(200, { ok: true, data: {} })
      }
      throw new Error(`Unexpected request: ${url}`)
    })
    const batches = useAttendanceAdminImportBatches({ apiFetch, confirm, tr })

    await batches.loadImportBatches({ orgId: 'org-1' })
    await batches.loadImportBatchItems('batch-a')
    batches.toggleImportBatchSnapshot(batches.importBatchItems.value[0]!)

    await batches.rollbackImportBatch('batch-a', { confirmMessage: 'Rollback batch-a with exact impact?' })

    expect(confirm).toHaveBeenCalledWith('Rollback batch-a with exact impact?')
    expect(batches.importBatchSelectedId.value).toBe('')
    expect(batches.importBatchItems.value).toEqual([])
    expect(batches.importBatchSnapshot.value).toBeNull()
    expect(batches.importStatusMessage.value).toBe('Import batch rolled back.')
  })

  it('exports CSV via the server endpoint first', async () => {
    const downloadCsv = vi.fn()
    const apiFetch = vi.fn(async (input: string) => {
      const url = String(input)
      if (url === '/api/attendance/import/batches/batch-a/export.csv?type=all') {
        return textResponse(200, 'batchId,itemId\nbatch-a,item-1')
      }
      throw new Error(`Unexpected request: ${url}`)
    })
    const batches = useAttendanceAdminImportBatches({
      apiFetch,
      clock: () => new Date('2026-03-12T00:00:00.000Z'),
      downloadCsv,
      tr,
    })
    batches.importBatchSelectedId.value = 'batch-a'

    await batches.exportImportBatchItemsCsv(false)

    expect(downloadCsv).toHaveBeenCalledWith(
      'attendance-import-batch-a-all-2026-03-12.csv',
      // Response.text() strips the backend BOM, so the composable re-adds it
      // before download (review #3776 P2-1) — the BOM here IS the regression lock.
      '\ufeffbatchId,itemId\nbatch-a,item-1',
    )
    expect(apiFetch).toHaveBeenCalledTimes(1)
    expect(batches.importStatusMessage.value).toBe('CSV exported.')
  })

  it('falls back to paginated item fetch when the server export endpoint is unavailable', async () => {
    const downloadCsv = vi.fn()
    const apiFetch = vi.fn(async (input: string) => {
      const url = String(input)
      if (url === '/api/attendance/import/batches/batch-a/export.csv?type=anomalies') {
        return textResponse(404, 'missing')
      }
      if (url === '/api/attendance/import/batches/batch-a/items?page=1&pageSize=200') {
        return jsonResponse(200, {
          ok: true,
          data: {
            items: [
              createItem({
                id: 'item-2',
                batchId: 'batch-a',
                userId: 'user-2',
                workDate: '2026-03-12',
                recordId: null,
                previewSnapshot: {
                  metrics: {
                    status: 'late',
                    workMinutes: 480,
                    lateMinutes: 15,
                  },
                  warnings: ['late arrival'],
                },
              }),
            ],
            total: 2,
          },
        })
      }
      if (url === '/api/attendance/import/batches/batch-a/items?page=2&pageSize=200') {
        return jsonResponse(200, {
          ok: true,
          data: {
            items: [
              createItem({
                id: 'item-1',
                batchId: 'batch-a',
                userId: 'user-1',
                workDate: '2026-03-11',
                recordId: 'record-1',
                previewSnapshot: {
                  metrics: {
                    status: 'normal',
                    workMinutes: 480,
                  },
                },
              }),
            ],
            total: 2,
          },
        })
      }
      throw new Error(`Unexpected request: ${url}`)
    })
    const batches = useAttendanceAdminImportBatches({
      apiFetch,
      clock: () => new Date('2026-03-12T00:00:00.000Z'),
      downloadCsv,
      tr,
    })
    batches.importBatchSelectedId.value = 'batch-a'

    await batches.exportImportBatchItemsCsv(true)

    expect(downloadCsv).toHaveBeenCalledTimes(1)
    const [filename, csvText] = downloadCsv.mock.calls[0]!
    expect(filename).toBe('attendance-import-batch-a-anomalies-2026-03-12.csv')
    expect(String(csvText).startsWith('\ufeff'), 'fallback export carries the Excel BOM').toBe(true)
    expect(csvText).toContain('batchId,itemId,workDate,userId,recordId,status,workMinutes,lateMinutes,earlyLeaveMinutes,leaveMinutes,overtimeMinutes,warnings')
    expect(csvText).toContain('batch-a,item-2,2026-03-12,user-2,,late,480,15,,,,late arrival')
    expect(csvText).not.toContain('item-1')
    expect(batches.importStatusMessage.value).toBe('CSV exported (1/2).')
  })

  it('exports missing minutes as empty CSV cells and zero minutes as zero', async () => {
    const downloadCsv = vi.fn()
    const apiFetch = vi.fn(async (input: string) => {
      const url = String(input)
      if (url === '/api/attendance/import/batches/batch-a/export.csv?type=all') {
        return textResponse(404, 'missing')
      }
      if (url === '/api/attendance/import/batches/batch-a/items?page=1&pageSize=200') {
        return jsonResponse(200, {
          ok: true,
          data: {
            items: [
              createItem({
                id: 'item-missing',
                batchId: 'batch-a',
                userId: 'user-2',
                workDate: '2026-03-12',
                recordId: 'record-missing',
                previewSnapshot: {
                  metrics: {
                    status: 'normal',
                  },
                },
              }),
              createItem({
                id: 'item-zero',
                batchId: 'batch-a',
                userId: 'user-1',
                workDate: '2026-03-11',
                recordId: 'record-zero',
                previewSnapshot: {
                  metrics: {
                    status: 'normal',
                    workMinutes: 0,
                    lateMinutes: 0,
                    earlyLeaveMinutes: 0,
                    leaveMinutes: 0,
                    overtimeMinutes: 0,
                  },
                },
              }),
            ],
            total: 2,
          },
        })
      }
      throw new Error(`Unexpected request: ${url}`)
    })
    const batches = useAttendanceAdminImportBatches({
      apiFetch,
      clock: () => new Date('2026-03-12T00:00:00.000Z'),
      downloadCsv,
      tr,
    })
    batches.importBatchSelectedId.value = 'batch-a'

    await batches.exportImportBatchItemsCsv(false)

    expect(downloadCsv).toHaveBeenCalledTimes(1)
    const [, csvText] = downloadCsv.mock.calls[0]!
    const rows = String(csvText).split('\n').slice(1)
    expect(rows).toEqual([
      'batch-a,item-zero,2026-03-11,user-1,record-zero,normal,0,0,0,0,0,',
      'batch-a,item-missing,2026-03-12,user-2,record-missing,normal,,,,,,',
    ])
  })

  it('marks admin forbidden on 403 responses', async () => {
    const adminForbidden = ref(false)
    const apiFetch = vi.fn(async () => jsonResponse(403, {
      ok: false,
      error: { message: 'denied' },
    }))
    const batches = useAttendanceAdminImportBatches({ adminForbidden, apiFetch, tr })

    await batches.loadImportBatches({ orgId: 'org-1' })

    expect(adminForbidden.value).toBe(true)
  })
})
