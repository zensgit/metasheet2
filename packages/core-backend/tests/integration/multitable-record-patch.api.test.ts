import express from 'express'
import request from 'supertest'
import { afterEach, describe, expect, test, vi } from 'vitest'
import type { YjsInvalidator } from '../../src/multitable/post-commit-hooks'
import { answerSheetLiveness, isSheetLivenessQuery } from './sheet-liveness-mock'

const recordIncarnation = '00000000-0000-4000-8000-000000000001'
const reverseLinkRead = 'SELECT record_id FROM meta_links WHERE foreign_record_id = ANY($1::text[])'
const patchSnapshotRead = 'SELECT id, version, data, xmin::text AS xmin FROM meta_records WHERE sheet_id = $1 AND id = ANY($2::text[])'

type QueryResult = {
  rows: any[]
  rowCount?: number
}

type QueryHandler = (sql: string, params?: unknown[]) => QueryResult | Promise<QueryResult>

function createMockPool(queryHandler: QueryHandler, expectedIncarnation?: string | null, linkedFormula = false) {
  const editTicket = '00000000-0000-4000-8000-000000000003'
  const handoffs: string[] = []
  const lifecycle: string[] = []
  const query = vi.fn(async (sql: string, params?: unknown[]) => {
    // SHEET LIVENESS (soft delete) — see ./sheet-liveness-mock.ts for why this translates rather
    // than enumerates. Each test keeps its own notion of which sheets exist.
    if (isSheetLivenessQuery(sql)) return answerSheetLiveness(queryHandler, params)
    return queryHandler(sql, params)
  })
  const transactionQuery = vi.fn(async (sql: string, params?: unknown[]) => {
    if (sql.startsWith('SELECT e.id FROM unnest($1::text[])') && sql.includes('FROM meta_links')) {
      expect(params).toEqual([['rec_1']])
      return { rows: linkedFormula ? [{ id: 'rec_1' }] : [] }
    }
    if (sql.startsWith("SELECT set_config('lock_timeout', '250ms', true)")) return { rows: [] }
    if (sql.startsWith('INSERT INTO meta_patch_formula_edits')) {
      expect(JSON.parse(String(params?.[0]))).toEqual([{ id: 'rec_1', fields: expect.any(Array) }])
      handoffs.push('record')
      return { rows: [{ ticket: editTicket }] }
    }
    if (sql === "SET LOCAL lock_timeout = '250ms'") return { rows: [] }
    if (sql.startsWith('DELETE FROM meta_patch_formula_edits')) {
      expect(params).toEqual([[editTicket]])
      handoffs.push('complete')
      return { rows: [] }
    }
    if (sql.includes('SET yjs_incarnation = DEFAULT')) {
      lifecycle.push('rotate')
      expect(expectedIncarnation).toBeDefined()
      expect(params).toEqual([['rec_1'], [expectedIncarnation]])
      return { rows: [{ id: 'rec_1' }] }
    }
    if (sql.includes('DELETE FROM meta_record_yjs_updates')) {
      lifecycle.push('clear-updates')
      expect(params).toEqual([['rec_1']])
      return { rows: [] }
    }
    return query(sql, params)
  })
  const transaction = vi.fn(async (fn: (client: { query: typeof transactionQuery }) => Promise<unknown>) => {
    lifecycle.push('begin')
    try {
      const result = await fn({ query: transactionQuery })
      lifecycle.push('commit')
      return result
    } catch (error) {
      lifecycle.push('rollback')
      throw error
    }
  })
  return { query, transaction, lifecycle, handoffs }
}

async function createApp(args: {
  tokenPerms?: string[]
  tokenRoles?: string[]
  queryHandler: QueryHandler
  expectedIncarnation?: string | null
  linkedFormula?: boolean
  yjsInvalidator?: YjsInvalidator
}) {
  vi.resetModules()
  const publishSpy = vi.fn()
  const emitSpy = vi.fn()
  const realtimePublishSpy = vi.fn()

  vi.doMock('../../src/rbac/service', () => ({
    isAdmin: vi.fn().mockResolvedValue(false),
    userHasPermission: vi.fn().mockResolvedValue(false),
    listUserPermissions: vi.fn().mockResolvedValue([]),
    invalidateUserPerms: vi.fn(),
    getPermCacheStatus: vi.fn(),
  }))
  vi.doMock('../../src/integration/events/event-bus', () => ({
    eventBus: { publish: publishSpy, emit: emitSpy },
  }))
  vi.doMock('../../src/multitable/realtime-publish', async (importOriginal) => {
    const actual = await importOriginal<typeof import('../../src/multitable/realtime-publish')>()
    return {
      ...actual,
      publishMultitableSheetRealtime: realtimePublishSpy,
    }
  })

  const { poolManager } = await import('../../src/integration/db/connection-pool')
  const univerMetaModule = await import('../../src/routes/univer-meta')
  const mockPool = createMockPool(args.queryHandler, args.expectedIncarnation, args.linkedFormula)
  vi.spyOn(poolManager, 'get').mockReturnValue(mockPool as any)

  if (args.yjsInvalidator) {
    univerMetaModule.setYjsInvalidatorForRoutes(args.yjsInvalidator)
  } else {
    univerMetaModule.setYjsInvalidatorForRoutes(null)
  }

  const app = express()
  app.use(express.json())
  app.use((req, _res, next) => {
    req.user = {
      id: 'user_patch_1',
      roles: args.tokenRoles ?? [],
      perms: args.tokenPerms ?? [],
    }
    next()
  })
  app.use('/api/multitable', univerMetaModule.univerMetaRouter())

  return { app, publishSpy, emitSpy, realtimePublishSpy, mockPool }
}

function testField(id: string, name: string, type: string, property: Record<string, unknown> = {}) {
  return { id, name, type, property, order: 0 }
}

const numberFields = [testField('fld_a', 'A', 'number'), testField('fld_b', 'B', 'number')]
const totalField = testField('fld_total', 'Total', 'formula', { expression: '={fld_a}*{fld_b}' })
const lookupField = testField('fld_lookup', 'Lookup', 'lookup', {
  linkFieldId: 'fld_link', targetFieldId: 'fld_rate', foreignSheetId: 'sheet_reference',
})

function derivedRecordFixture(options: {
  routeFields?: readonly ReturnType<typeof testField>[]
  serviceFields?: readonly ReturnType<typeof testField>[]
  afterCommitFields?: readonly ReturnType<typeof testField>[]
  denyForeignRate?: boolean
  beforeServiceFieldReads?: number
  data?: Record<string, unknown>
  dependencies?: Array<[formulaFieldId: string, inputFieldId: string]>
  hiddenFormula?: 'always' | 'after-write'
  reverseLinkError?: Error
} = {}) {
  const routeFields = options.routeFields ?? [...numberFields, totalField]
  const serviceFields = options.serviceFields ?? routeFields
  const dependencies = options.dependencies ?? [['fld_total', 'fld_a'], ['fld_total', 'fld_b']]
  const dependencyRead = vi.fn()
  const readSnapshot = vi.fn()
  const hydrate = vi.fn()
  const derivedSave = vi.fn()
  let sourceFieldReads = 0
  let row = { id: 'rec_1', version: 7, data: options.data ?? { fld_a: 2, fld_b: 3, fld_total: 6 } }
  const linkedRecords = new Set<string>()

  const queryHandler: QueryHandler = (sql, params) => {
    const [arg] = params ?? []
    if (sql.includes('FROM spreadsheet_permissions')) return { rows: [] }
    if (sql.includes('field_permissions')) {
      if (options.denyForeignRate && params?.[1] === 'sheet_reference') {
        return { rows: [{ field_id: 'fld_rate', visible: false, read_only: false }] }
      }
      const hidden = options.hiddenFormula === 'always' || (options.hiddenFormula === 'after-write' && row.version > 7)
      return { rows: hidden && params?.[1] === 'sheet_ops' ? [{ field_id: 'fld_total', visible: false, read_only: false }] : [] }
    }
    if (sql.includes('SELECT id, sheet_id FROM meta_records WHERE id = $1 AND sheet_id = $2')) {
      return { rows: [{ id: 'rec_1', sheet_id: 'sheet_ops' }] }
    }
    if (sql.includes('SELECT id, base_id, name, description FROM meta_sheets WHERE id = $1')) {
      return { rows: [{ id: arg, base_id: 'base_ops', name: 'Sheet', description: null }] }
    }
    if (/FROM meta_sheets WHERE id = ANY[\s\S]*base_id/i.test(sql)) return { rows: [] }
    if (sql.includes('SELECT row_level_read_permissions_enabled AS enabled')) {
      return { rows: [{ enabled: false, base_id: 'base_ops' }] }
    }
    if (sql.includes('SELECT id, name, type, property, "order" FROM meta_fields WHERE sheet_id = $1')) {
      if (arg === 'sheet_reference') return { rows: [testField('fld_rate', 'Rate', 'number')] }
      if (row.version > 7 && options.afterCommitFields) return { rows: [...options.afterCommitFields] }
      sourceFieldReads += 1
      const fields = sourceFieldReads <= (options.beforeServiceFieldReads ?? 1) ? routeFields : serviceFields
      return { rows: [...fields] }
    }
    if (sql.includes('SELECT id, version, data, created_by, locked, locked_by FROM meta_records WHERE id = $1 AND sheet_id = $2 FOR UPDATE')) {
      return { rows: [{ ...row, created_by: 'user_patch_1', locked: false, locked_by: null }] }
    }
    if (sql.includes('UPDATE meta_records') && sql.includes('RETURNING version, yjs_incarnation')) {
      row = { ...row, version: row.version + 1, data: { ...row.data, ...JSON.parse(String(arg)) } }
      return { rows: [{ version: row.version, yjs_incarnation: null }] }
    }
    if (sql.includes('INSERT INTO meta_record_revisions')) return { rows: [], rowCount: 1 }
    if (sql.includes('FROM meta_record_subscriptions')) return { rows: [] }
    if (sql.includes('INSERT INTO meta_record_subscription_notifications')) return { rows: [], rowCount: 0 }
    if (sql.includes(reverseLinkRead)) {
      if (options.reverseLinkError) throw options.reverseLinkError
      return { rows: [] }
    }
    if (sql.includes(patchSnapshotRead)) {
      readSnapshot(params)
      return { rows: [{ ...row, xmin: '81', data: { ...row.data } }] }
    }
    if (sql.includes('SELECT DISTINCT field_id FROM formula_dependencies')) {
      dependencyRead(params)
      const changedFieldIds = Array.isArray(arg) ? arg : []
      return { rows: dependencies.filter(([, input]) => changedFieldIds.includes(input)).map(([field_id]) => ({ field_id })) }
    }
    if (sql.includes('SELECT field_id, depends_on_field_id FROM formula_dependencies')) {
      return { rows: dependencies.map(([field_id, depends_on_field_id]) => ({ field_id, depends_on_field_id })) }
    }
    if (/SELECT (?:id, )?data FROM meta_records WHERE id = \$1 AND sheet_id = \$2/.test(sql)) {
      return { rows: [row] }
    }
    if (sql.includes('UPDATE meta_records SET data = data || $1::jsonb, updated_at = now()')) {
      expect(params?.slice(4)).toEqual([row.version, '81'])
      const update = JSON.parse(String(arg))
      derivedSave(update, params?.[1], params?.[2])
      row = { ...row, data: { ...row.data, ...update } }
      return { rows: [{ current_input: true, xmin: '82' }], rowCount: 1 }
    }
    if (sql.includes('SELECT id, version, data, locked, locked_by, locked_at FROM meta_records WHERE id = $1 AND sheet_id = $2')) {
      return { rows: [row] }
    }
    if (sql.includes('SELECT id FROM meta_records WHERE sheet_id = $1 AND id = ANY($2::text[])')) {
      return { rows: [{ id: 'rec_reference' }] }
    }
    if (sql.includes('SELECT foreign_record_id FROM meta_links WHERE field_id = $1 AND record_id = $2')) {
      return { rows: [...linkedRecords].map((foreign_record_id) => ({ foreign_record_id })) }
    }
    if (sql.includes('INSERT INTO meta_links')) {
      linkedRecords.add(String(params?.[3]))
      return { rows: [], rowCount: 1 }
    }
    if (sql.includes('SELECT field_id, record_id, foreign_record_id')) {
      return { rows: [...linkedRecords].map((foreign_record_id) => ({ field_id: 'fld_link', record_id: 'rec_1', foreign_record_id })) }
    }
    if (sql.includes('SELECT id, data FROM meta_records WHERE sheet_id = $1 AND id = ANY($2::text[])')) {
      hydrate(params)
      return { rows: [{ id: 'rec_reference', data: { fld_rate: 9 } }] }
    }
    throw new Error(`Unhandled SQL in test: ${sql}`)
  }
  return { queryHandler, dependencyRead, readSnapshot, hydrate, derivedSave }
}

function patchDerivedRecord(app: express.Express, data: Record<string, unknown>) {
  return request(app).patch('/api/multitable/records/rec_1').send({
    sheetId: 'sheet_ops',
    expectedVersion: 7,
    data,
  }).expect(200)
}

/**
 * Integration coverage for `PATCH /records/:recordId` after the M2 slice 3
 * extraction into `multitable/record-service.ts`.
 *
 * These tests are pure extraction regression guards: they lock the exact
 * SQL sequence, the response shape, and the side-effect ordering the
 * route contract has today.
 */
describe('Multitable PATCH /records/:recordId (record-service extraction)', () => {
  afterEach(async () => {
    // Clear the module-level yjs invalidator before other tests in the
    // process reset it too.
    const univerMetaModule = await import('../../src/routes/univer-meta')
    univerMetaModule.setYjsInvalidatorForRoutes(null)
    vi.restoreAllMocks()
    vi.resetModules()
  })

  test('patches a text field and returns the hydrated record payload', async () => {
    const yjsInvalidatorSpy = vi.fn(async (_: string[]) => {})
    const recalculationErrors = vi.spyOn(console, 'error').mockImplementation(() => {})
    const { app, emitSpy, realtimePublishSpy } = await createApp({
      tokenPerms: ['multitable:write'],
      expectedIncarnation: recordIncarnation,
      yjsInvalidator: yjsInvalidatorSpy,
      queryHandler: async (sql, params) => {
        if (sql.includes('FROM spreadsheet_permissions')) return { rows: [] }
        if (sql.includes('field_permissions')) return { rows: [] } // F3: echo read-back resolves field perms (no denials in this mock)
        if (sql.includes('SELECT id, sheet_id FROM meta_records WHERE id = $1 AND sheet_id = $2')) {
          expect(params).toEqual(['rec_1', 'sheet_ops'])
          return { rows: [{ id: 'rec_1', sheet_id: 'sheet_ops' }] }
        }
        if (sql.includes('SELECT id, base_id, name, description FROM meta_sheets WHERE id = $1')) {
          expect(params).toEqual(['sheet_ops'])
          return { rows: [{ id: 'sheet_ops', base_id: 'base_ops', name: 'Ops', description: null }] }
        }
        if (sql.includes('SELECT id, name, type, property, "order" FROM meta_fields WHERE sheet_id = $1')) {
          return { rows: [{ id: 'fld_title', name: 'Title', type: 'string', property: {}, order: 1 }] }
        }
        if (sql.includes('SELECT id, version, data, created_by, locked, locked_by FROM meta_records WHERE id = $1 AND sheet_id = $2 FOR UPDATE')) {
          expect(params).toEqual(['rec_1', 'sheet_ops'])
          return {
            rows: [{ id: 'rec_1', version: 7, data: { fld_title: 'Original title' }, created_by: 'user_patch_1', locked: false, locked_by: null }],
          }
        }
        if (sql.includes('UPDATE meta_records') && sql.includes('RETURNING version, yjs_incarnation')) {
          expect(params).toEqual([
            JSON.stringify({ fld_title: 'Updated title' }),
            'rec_1',
            'sheet_ops',
            'user_patch_1',
          ])
          return { rows: [{ version: 8, yjs_incarnation: recordIncarnation }] }
        }
        if (sql.includes('INSERT INTO meta_record_revisions')) {
          return { rows: [], rowCount: 1 }
        }
        if (sql.includes('FROM meta_record_subscriptions')) {
          return { rows: [] }
        }
        if (sql.includes(reverseLinkRead)) return { rows: [] }
        if (sql.includes('INSERT INTO meta_record_subscription_notifications')) {
          return { rows: [], rowCount: 0 }
        }
        if (
          sql.includes('FROM meta_records WHERE id = $1 AND sheet_id = $2') &&
          sql.includes('SELECT id, version, data')
        ) {
          return { rows: [{ id: 'rec_1', version: 8, data: { fld_title: 'Updated title' } }] }
        }
        // A: approval-projection read-guard lookup — no projection sheet in this test
        if (/FROM meta_sheets WHERE id = ANY[\s\S]*base_id/i.test(sql)) return { rows: [] }
        throw new Error(`Unhandled SQL in test: ${sql}`)
      },
    })

    const response = await request(app)
      .patch('/api/multitable/records/rec_1')
      .send({
        sheetId: 'sheet_ops',
        expectedVersion: 7,
        data: { fld_title: 'Updated title' },
      })
      .expect(200)

    expect(response.body.data.record).toMatchObject({
      id: 'rec_1',
      version: 8,
      data: { fld_title: 'Updated title' },
    })
    expect(response.body.data.commentsScope).toMatchObject({
      targetType: 'meta_record',
      targetId: 'rec_1',
      sheetId: 'sheet_ops',
      recordId: 'rec_1',
    })
    expect(yjsInvalidatorSpy).toHaveBeenCalledWith(['rec_1'], [{ recordId: 'rec_1', incarnation: recordIncarnation, retired: true }])
    expect(realtimePublishSpy).toHaveBeenCalledWith(expect.objectContaining({
      spreadsheetId: 'sheet_ops',
      actorId: 'user_patch_1',
      kind: 'record-updated',
      recordId: 'rec_1',
      recordIds: ['rec_1'],
      fieldIds: ['fld_title'],
      recordPatches: [{
        recordId: 'rec_1',
        version: 8,
        patch: { fld_title: 'Updated title' },
      }],
    }))
    expect(emitSpy).toHaveBeenCalledWith('multitable.record.updated', {
      sheetId: 'sheet_ops',
      recordId: 'rec_1',
      data: { fld_title: 'Updated title' },
      actorId: 'user_patch_1',
      _eventId: expect.any(String),
    })
    expect(recalculationErrors).not.toHaveBeenCalled()
  })

  test('returns 400 with aggregated fieldErrors when multiple EXISTING fields fail validation', async () => {
    // W1-3: both fields here EXIST and are visible/writable (pass the new layer-3 pre-check), so the
    // request reaches RecordService.patchRecord's own per-field validation, which still aggregates
    // multiple simultaneous failures into one 400 — unchanged. (A field id the layer-3 gate itself
    // rejects — e.g. unknown/hidden/readonly — never reaches this validation at all; see the two
    // dedicated W1-3 tests below for that new, earlier-and-generic 403 behavior.)
    const { app, mockPool } = await createApp({
      tokenPerms: ['multitable:write'],
      queryHandler: async (sql, _params) => {
        if (sql.includes('FROM spreadsheet_permissions')) return { rows: [] }
        if (sql.includes('field_permissions')) return { rows: [] } // F3: echo read-back resolves field perms (no denials in this mock)
        if (sql.includes('SELECT id, sheet_id FROM meta_records WHERE id = $1 AND sheet_id = $2')) {
          return { rows: [{ id: 'rec_1', sheet_id: 'sheet_ops' }] }
        }
        if (sql.includes('SELECT id, base_id, name, description FROM meta_sheets WHERE id = $1')) {
          return { rows: [{ id: 'sheet_ops', base_id: 'base_ops', name: 'Ops', description: null }] }
        }
        if (sql.includes('SELECT id, name, type, property, "order" FROM meta_fields WHERE sheet_id = $1')) {
          return {
            rows: [
              { id: 'fld_tag', name: 'Tag', type: 'select', property: { options: [{ value: 'a' }, { value: 'b' }] }, order: 1 },
              { id: 'fld_priority', name: 'Priority', type: 'select', property: { options: [{ value: 'lo' }, { value: 'hi' }] }, order: 2 },
            ],
          }
        }
        // A: approval-projection read-guard lookup — no projection sheet in this test
        if (/FROM meta_sheets WHERE id = ANY[\s\S]*base_id/i.test(sql)) return { rows: [] }
        throw new Error(`Unhandled SQL in test: ${sql}`)
      },
    })

    const response = await request(app)
      .patch('/api/multitable/records/rec_1')
      .send({
        sheetId: 'sheet_ops',
        data: { fld_tag: 'not-allowed', fld_priority: 'not-allowed-either' },
      })
      .expect(400)

    expect(response.body.error.code).toBe('VALIDATION_ERROR')
    expect(response.body.error.fieldErrors).toEqual({
      fld_tag: 'Invalid select option',
      fld_priority: 'Invalid select option',
    })
    expect(mockPool.query.mock.calls.some(([sql]) => sql.includes(reverseLinkRead))).toBe(false)
  })

  test('W1-3: an UNKNOWN field id is rejected by the layer-3 gate (403), never reaching the spine\'s "Unknown field" validation — parity with grid /patch\'s existence-oracle-safe posture', async () => {
    const { app } = await createApp({
      tokenPerms: ['multitable:write'],
      queryHandler: async (sql, _params) => {
        if (sql.includes('FROM spreadsheet_permissions')) return { rows: [] }
        if (sql.includes('field_permissions')) return { rows: [] }
        if (sql.includes('SELECT id, sheet_id FROM meta_records WHERE id = $1 AND sheet_id = $2')) {
          return { rows: [{ id: 'rec_1', sheet_id: 'sheet_ops' }] }
        }
        if (sql.includes('SELECT id, base_id, name, description FROM meta_sheets WHERE id = $1')) {
          return { rows: [{ id: 'sheet_ops', base_id: 'base_ops', name: 'Ops', description: null }] }
        }
        if (sql.includes('SELECT id, name, type, property, "order" FROM meta_fields WHERE sheet_id = $1')) {
          return { rows: [{ id: 'fld_title', name: 'Title', type: 'string', property: {}, order: 1 }] }
        }
        if (/FROM meta_sheets WHERE id = ANY[\s\S]*base_id/i.test(sql)) return { rows: [] }
        throw new Error(`Unhandled SQL in test: ${sql}`)
      },
    })

    const response = await request(app)
      .patch('/api/multitable/records/rec_1')
      .send({ sheetId: 'sheet_ops', data: { fld_missing: 'x' } })
      .expect(403)

    expect(response.body.error.code).toBe('FORBIDDEN')
    expect(response.body.error.message).toContain('fld_missing')
  })

  test('W1-3: a STRUCTURALLY read-only field (lookup) is now rejected by the earlier layer-3 gate (generic 403), not the spine\'s FIELD_READONLY shape — parity with grid /patch', async () => {
    // Before W1-3, PATCH /records/:recordId had no layer-3 gate, so this reached RecordService
    // .patchRecord's own property-level check and produced the specific FIELD_READONLY shape. Grid
    // /patch's pre-existing gate ALREADY intercepts a structurally-read-only field the same generic way
    // (its forbiddenWriteFieldIds check folds property-level readOnly into the SAME `readOnly` boolean via
    // deriveFieldPermissions) — this test now pins that this route matches that pre-existing behavior.
    const { app } = await createApp({
      tokenPerms: ['multitable:write'],
      queryHandler: async (sql, _params) => {
        if (sql.includes('FROM spreadsheet_permissions')) return { rows: [] }
        if (sql.includes('field_permissions')) return { rows: [] } // F3: echo read-back resolves field perms (no denials in this mock)
        if (sql.includes('SELECT id, sheet_id FROM meta_records WHERE id = $1 AND sheet_id = $2')) {
          return { rows: [{ id: 'rec_1', sheet_id: 'sheet_ops' }] }
        }
        if (sql.includes('SELECT id, base_id, name, description FROM meta_sheets WHERE id = $1')) {
          return { rows: [{ id: 'sheet_ops', base_id: 'base_ops', name: 'Ops', description: null }] }
        }
        if (sql.includes('SELECT id, name, type, property, "order" FROM meta_fields WHERE sheet_id = $1')) {
          return {
            rows: [
              { id: 'fld_lookup', name: 'Lookup', type: 'lookup', property: {}, order: 1 },
            ],
          }
        }
        // A: approval-projection read-guard lookup — no projection sheet in this test
        if (/FROM meta_sheets WHERE id = ANY[\s\S]*base_id/i.test(sql)) return { rows: [] }
        throw new Error(`Unhandled SQL in test: ${sql}`)
      },
    })

    const response = await request(app)
      .patch('/api/multitable/records/rec_1')
      .send({
        sheetId: 'sheet_ops',
        data: { fld_lookup: 'ignored' },
      })
      .expect(403)

    expect(response.body.error.code).toBe('FORBIDDEN')
    expect(response.body.error.message).toContain('fld_lookup')
  })

  test('returns 409 VERSION_CONFLICT when expectedVersion disagrees with row', async () => {
    const invalidate = vi.fn()
    const { app, mockPool, emitSpy, realtimePublishSpy } = await createApp({
      yjsInvalidator: invalidate,
      tokenPerms: ['multitable:write'],
      queryHandler: async (sql, _params) => {
        if (sql.includes('FROM spreadsheet_permissions')) return { rows: [] }
        if (sql.includes('field_permissions')) return { rows: [] } // F3: echo read-back resolves field perms (no denials in this mock)
        if (sql.includes('SELECT id, sheet_id FROM meta_records WHERE id = $1 AND sheet_id = $2')) {
          return { rows: [{ id: 'rec_1', sheet_id: 'sheet_ops' }] }
        }
        if (sql.includes('SELECT id, base_id, name, description FROM meta_sheets WHERE id = $1')) {
          return { rows: [{ id: 'sheet_ops', base_id: 'base_ops', name: 'Ops', description: null }] }
        }
        if (sql.includes('SELECT id, name, type, property, "order" FROM meta_fields WHERE sheet_id = $1')) {
          return { rows: [{ id: 'fld_title', name: 'Title', type: 'string', property: {}, order: 1 }] }
        }
        if (sql.includes('SELECT id, version, data, created_by, locked, locked_by FROM meta_records WHERE id = $1 AND sheet_id = $2 FOR UPDATE')) {
          return { rows: [{ id: 'rec_1', version: 11, data: { fld_title: 'Current' }, created_by: 'user_patch_1' }] }
        }
        // A: approval-projection read-guard lookup — no projection sheet in this test
        if (/FROM meta_sheets WHERE id = ANY[\s\S]*base_id/i.test(sql)) return { rows: [] }
        throw new Error(`Unhandled SQL in test: ${sql}`)
      },
    })

    const response = await request(app)
      .patch('/api/multitable/records/rec_1')
      .send({
        sheetId: 'sheet_ops',
        expectedVersion: 2,
        data: { fld_title: 'stale' },
      })
      .expect(409)

    expect(response.body.error.code).toBe('VERSION_CONFLICT')
    expect(response.body.error.serverVersion).toBe(11)
    expect(mockPool.lifecycle).toEqual(['begin', 'rollback'])
    expect(invalidate).not.toHaveBeenCalled()
    expect(emitSpy).not.toHaveBeenCalled()
    expect(realtimePublishSpy).not.toHaveBeenCalled()
    expect(mockPool.query.mock.calls.some(([sql]) => sql.includes(reverseLinkRead))).toBe(false)
  })

  test('updates link targets: diff-inserts new links and removes dropped ones', async () => {
    const yjsInvalidatorSpy = vi.fn(async (_: string[]) => { mockPool.lifecycle.push('invalidate') })
    const captured: Array<{ sql: string; params?: unknown[] }> = []
    const recalculationErrors = vi.spyOn(console, 'error').mockImplementation(() => {})
    const { app, emitSpy, realtimePublishSpy, mockPool } = await createApp({
      tokenPerms: ['multitable:write'],
      expectedIncarnation: null,
      yjsInvalidator: yjsInvalidatorSpy,
      queryHandler: async (sql, params) => {
        captured.push({ sql, ...(params !== undefined ? { params } : {}) })
        if (sql.includes('FROM spreadsheet_permissions')) return { rows: [] }
        if (sql.includes('field_permissions')) return { rows: [] } // F3: echo read-back resolves field perms (no denials in this mock)
        if (sql.includes('SELECT id, sheet_id FROM meta_records WHERE id = $1 AND sheet_id = $2')) {
          return { rows: [{ id: 'rec_1', sheet_id: 'sheet_ops' }] }
        }
        if (sql.includes('SELECT id, base_id, name, description FROM meta_sheets WHERE id = $1')) {
          return { rows: [{ id: 'sheet_ops', base_id: 'base_ops', name: 'Ops', description: null }] }
        }
        if (sql.includes('SELECT id, name, type, property, "order" FROM meta_fields WHERE sheet_id = $1')) {
          return {
            rows: [
              {
                id: 'fld_customer',
                name: 'Customer',
                type: 'link',
                property: { foreignSheetId: 'sheet_customer' },
                order: 1,
              },
            ],
          }
        }
        if (sql.includes('SELECT id FROM meta_records WHERE sheet_id = $1 AND id = ANY($2::text[])')) {
          expect(params).toEqual(['sheet_customer', ['rec_c2', 'rec_c3']])
          return { rows: [{ id: 'rec_c2' }, { id: 'rec_c3' }] }
        }
        if (sql.includes('SELECT id, version, data, created_by, locked, locked_by FROM meta_records WHERE id = $1 AND sheet_id = $2 FOR UPDATE')) {
          return {
            rows: [{ id: 'rec_1', version: 2, data: { fld_customer: ['rec_c1', 'rec_c2'] }, created_by: 'user_patch_1' }],
          }
        }
        if (sql.includes('UPDATE meta_records') && sql.includes('RETURNING version, yjs_incarnation')) {
          expect(params).toEqual([
            JSON.stringify({ fld_customer: ['rec_c2', 'rec_c3'] }),
            'rec_1',
            'sheet_ops',
            'user_patch_1',
          ])
          return { rows: [{ version: 3, yjs_incarnation: null }] }
        }
        if (sql.includes('INSERT INTO meta_record_revisions')) {
          return { rows: [], rowCount: 1 }
        }
        if (sql.includes('FROM meta_record_subscriptions')) {
          return { rows: [] }
        }
        if (sql.includes(reverseLinkRead)) return { rows: [] }
        if (sql.includes('INSERT INTO meta_record_subscription_notifications')) {
          return { rows: [], rowCount: 0 }
        }
        if (sql.includes('SELECT foreign_record_id FROM meta_links WHERE field_id = $1 AND record_id = $2')) {
          return { rows: [{ foreign_record_id: 'rec_c1' }, { foreign_record_id: 'rec_c2' }] }
        }
        if (sql.includes('DELETE FROM meta_links WHERE field_id = $1 AND record_id = $2 AND foreign_record_id = ANY($3::text[])')) {
          expect(params).toEqual(['fld_customer', 'rec_1', ['rec_c1']])
          return { rows: [], rowCount: 1 }
        }
        if (sql.includes('INSERT INTO meta_links')) {
          return { rows: [], rowCount: 1 }
        }
        if (
          sql.includes('FROM meta_records WHERE id = $1 AND sheet_id = $2') &&
          sql.includes('SELECT id, version, data')
        ) {
          return { rows: [{ id: 'rec_1', version: 3, data: { fld_customer: ['rec_c2', 'rec_c3'] } }] }
        }
        if (sql.includes('SELECT field_id, record_id, foreign_record_id')) {
          // Response hydration fetches current link values for the record
          return { rows: [
            { field_id: 'fld_customer', record_id: 'rec_1', foreign_record_id: 'rec_c2' },
            { field_id: 'fld_customer', record_id: 'rec_1', foreign_record_id: 'rec_c3' },
          ] }
        }
        // A: approval-projection read-guard lookup — no projection sheet in this test
        if (/FROM meta_sheets WHERE id = ANY[\s\S]*base_id/i.test(sql)) return { rows: [] }
        throw new Error(`Unhandled SQL in test: ${sql}`)
      },
    })

    const response = await request(app)
      .patch('/api/multitable/records/rec_1')
      .send({
        sheetId: 'sheet_ops',
        data: { fld_customer: ['rec_c2', 'rec_c3'] },
      })
      .expect(200)

    expect(response.body.data.record.data.fld_customer).toEqual(['rec_c2', 'rec_c3'])
    // Assert the tx ran: UPDATE before DELETE-links before INSERT-links.
    const updateIdx = captured.findIndex(({ sql }) => sql.includes('UPDATE meta_records') && sql.includes('RETURNING version'))
    const deleteLinksIdx = captured.findIndex(({ sql }) => sql.includes('DELETE FROM meta_links WHERE field_id = $1 AND record_id = $2 AND foreign_record_id = ANY'))
    const insertLinksIdx = captured.findIndex(({ sql }) => sql.includes('INSERT INTO meta_links'))
    expect(updateIdx).toBeGreaterThanOrEqual(0)
    expect(deleteLinksIdx).toBeGreaterThan(updateIdx)
    expect(insertLinksIdx).toBeGreaterThan(deleteLinksIdx)
    expect(mockPool.lifecycle).toEqual(['begin', 'rotate', 'clear-updates', 'commit', 'invalidate'])
    expect(yjsInvalidatorSpy).toHaveBeenCalledTimes(1)
    expect(yjsInvalidatorSpy).toHaveBeenCalledWith(['rec_1'], [{ recordId: 'rec_1', incarnation: null, retired: true }])
    expect(realtimePublishSpy).toHaveBeenCalledWith(expect.objectContaining({
      kind: 'record-updated',
      recordId: 'rec_1',
      fieldIds: ['fld_customer'],
    }))
    expect(emitSpy).toHaveBeenCalledWith('multitable.record.updated', expect.objectContaining({
      sheetId: 'sheet_ops',
      recordId: 'rec_1',
      data: { fld_customer: ['rec_c2', 'rec_c3'] },
      actorId: 'user_patch_1',
    }))
    expect(recalculationErrors).not.toHaveBeenCalled()
  })

  test('preserves best-effort Yjs invalidation: PATCH returns 200 even when the invalidator throws', async () => {
    // The yjs invalidator failure is best-effort: the PATCH still returns 200
    // and the response body is identical to the happy path.
    const invalidatorError = new Error('purge blew up')
    const yjsInvalidatorSpy = vi.fn(async (_: string[]) => {
      throw invalidatorError
    })
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})

    const { app } = await createApp({
      tokenPerms: ['multitable:write'],
      expectedIncarnation: recordIncarnation,
      yjsInvalidator: yjsInvalidatorSpy,
      queryHandler: async (sql, _params) => {
        if (sql.includes('FROM spreadsheet_permissions')) return { rows: [] }
        if (sql.includes('field_permissions')) return { rows: [] } // F3: echo read-back resolves field perms (no denials in this mock)
        if (sql.includes('SELECT id, sheet_id FROM meta_records WHERE id = $1 AND sheet_id = $2')) {
          return { rows: [{ id: 'rec_1', sheet_id: 'sheet_ops' }] }
        }
        if (sql.includes('SELECT id, base_id, name, description FROM meta_sheets WHERE id = $1')) {
          return { rows: [{ id: 'sheet_ops', base_id: 'base_ops', name: 'Ops', description: null }] }
        }
        if (sql.includes('SELECT id, name, type, property, "order" FROM meta_fields WHERE sheet_id = $1')) {
          return {
            rows: [
              { id: 'fld_files', name: 'Files', type: 'attachment', property: {}, order: 1 },
            ],
          }
        }
        if (sql.includes('FROM multitable_attachments') && sql.includes('id = ANY')) {
          return { rows: [{ id: 'att_new_1', field_id: 'fld_files' }] }
        }
        if (sql.includes('SELECT id, version, data, created_by, locked, locked_by FROM meta_records WHERE id = $1 AND sheet_id = $2 FOR UPDATE')) {
          return {
            rows: [{
              id: 'rec_1',
              version: 2,
              data: { fld_files: ['att_old_1'] },
              created_by: 'user_patch_1',
            }],
          }
        }
        if (sql.includes('UPDATE meta_records') && sql.includes('RETURNING version, yjs_incarnation')) {
          return { rows: [{ version: 3, yjs_incarnation: recordIncarnation }] }
        }
        if (sql.includes('INSERT INTO meta_record_revisions')) {
          return { rows: [], rowCount: 1 }
        }
        if (sql.includes('FROM meta_record_subscriptions')) {
          return { rows: [] }
        }
        if (sql.includes(reverseLinkRead) || sql.includes(patchSnapshotRead)) return { rows: [] }
        if (sql.includes('INSERT INTO meta_record_subscription_notifications')) {
          return { rows: [], rowCount: 0 }
        }
        if (
          sql.includes('FROM meta_records WHERE id = $1 AND sheet_id = $2') &&
          sql.includes('SELECT id, version, data')
        ) {
          return { rows: [{ id: 'rec_1', version: 3, data: { fld_files: ['att_new_1'] } }] }
        }
        // A: approval-projection read-guard lookup — no projection sheet in this test
        if (/FROM meta_sheets WHERE id = ANY[\s\S]*base_id/i.test(sql)) return { rows: [] }
        throw new Error(`Unhandled SQL in test: ${sql}`)
      },
    })

    const response = await request(app)
      .patch('/api/multitable/records/rec_1')
      .send({
        sheetId: 'sheet_ops',
        data: { fld_files: ['att_new_1'] },
      })
      .expect(200)

    expect(response.body.data.record.data.fld_files).toEqual(['att_new_1'])
    expect(yjsInvalidatorSpy).toHaveBeenCalledWith(['rec_1'], [{ recordId: 'rec_1', incarnation: recordIncarnation, retired: true }])
    // The warning log for post-commit hook failure must have fired so the
    // operator can find the stale-snapshot lag.
    expect(errorSpy.mock.calls).toEqual([['[record-service] Post-commit hook failed — downstream state may be stale until the next successful sync']])
    errorSpy.mockRestore()
  })

  test('recalculates and publishes a formula that depends on the changed field', async () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {})
    const fixture = derivedRecordFixture()
    const { app, emitSpy, realtimePublishSpy } = await createApp({
      tokenPerms: ['multitable:read', 'multitable:write'],
      queryHandler: fixture.queryHandler,
    })

    const response = await patchDerivedRecord(app, { fld_a: 5 })

    expect(fixture.dependencyRead.mock.calls).toEqual([[[['fld_a'], 'sheet_ops']]])
    expect(fixture.derivedSave.mock.calls).toEqual([[{ fld_total: 15 }, 'rec_1', 'sheet_ops']])
    expect(fixture.readSnapshot.mock.calls).toEqual([[['sheet_ops', ['rec_1']]]])
    expect(fixture.hydrate).not.toHaveBeenCalled()
    expect(response.body.data.record).toMatchObject({
      id: 'rec_1', version: 8, data: { fld_a: 5, fld_b: 3, fld_total: 15 },
    })
    expect(Object.keys(response.body.data).sort()).toEqual(['commentsScope', 'record'])
    expect(realtimePublishSpy.mock.calls).toEqual([[expect.objectContaining({
      fieldIds: ['fld_a', 'fld_total'],
      recordPatches: [{ recordId: 'rec_1', version: 8, patch: { fld_a: 5, fld_total: 15 } }],
    })]])
    expect(emitSpy).toHaveBeenCalledWith('multitable.record.updated', expect.objectContaining({ data: { fld_a: 5 } }))
    expect(errors).not.toHaveBeenCalled()
  })

  test('saves a formula that the actor cannot read without including it in the response or realtime', async () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {})
    const fixture = derivedRecordFixture({ hiddenFormula: 'always' })
    const { app, realtimePublishSpy } = await createApp({
      tokenPerms: ['multitable:read', 'multitable:write'],
      queryHandler: fixture.queryHandler,
    })

    const response = await patchDerivedRecord(app, { fld_a: 5 })

    expect(fixture.derivedSave.mock.calls).toEqual([[{ fld_total: 15 }, 'rec_1', 'sheet_ops']])
    expect(response.body.data.record.data).toEqual({ fld_a: 5, fld_b: 3 })
    expect(realtimePublishSpy.mock.calls).toEqual([[expect.objectContaining({
      fieldIds: ['fld_a'],
      recordPatches: [{ recordId: 'rec_1', version: 8, patch: { fld_a: 5 } }],
    })]])
    expect(errors).not.toHaveBeenCalled()
  })

  test('recalculates a first formula from the write snapshot and returns it in the response', async () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {})
    const fixture = derivedRecordFixture({
      routeFields: numberFields,
      serviceFields: [...numberFields, totalField],
      data: { fld_a: 2, fld_b: 3 },
    })
    const { app, realtimePublishSpy } = await createApp({
      tokenPerms: ['multitable:read', 'multitable:write'],
      queryHandler: fixture.queryHandler,
    })

    const response = await patchDerivedRecord(app, { fld_a: 5 })

    expect(fixture.derivedSave.mock.calls).toEqual([[{ fld_total: 15 }, 'rec_1', 'sheet_ops']])
    expect(response.body.data.record.data).toEqual({ fld_a: 5, fld_b: 3, fld_total: 15 })
    expect(realtimePublishSpy.mock.calls).toEqual([[expect.objectContaining({
      fieldIds: ['fld_a'],
      recordPatches: [{ recordId: 'rec_1', version: 8, patch: { fld_a: 5 } }],
    })]])
    expect(errors).not.toHaveBeenCalled()
  })

  test('hydrates the first lookup from the write snapshot before recalculating', async () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {})
    const link = testField('fld_link', 'Link', 'link', { foreignSheetId: 'sheet_reference' })
    const formula = testField('fld_total', 'Total', 'formula', { expression: '={fld_lookup}+1' })
    const fixture = derivedRecordFixture({
      routeFields: [link],
      serviceFields: [link, lookupField, formula],
      data: { fld_link: [] },
      dependencies: [['fld_total', 'fld_lookup']],
    })
    const { app, realtimePublishSpy } = await createApp({
      tokenPerms: ['multitable:read', 'multitable:write'],
      queryHandler: fixture.queryHandler,
    })

    const response = await patchDerivedRecord(app, { fld_link: ['rec_reference'] })

    expect(fixture.readSnapshot.mock.calls).toEqual([[['sheet_ops', ['rec_1']]]])
    expect(fixture.hydrate.mock.calls).toEqual([[['sheet_reference', ['rec_reference']]]])
    expect(fixture.dependencyRead.mock.calls).toEqual([[[['fld_link', 'fld_lookup'], 'sheet_ops']]])
    expect(fixture.derivedSave.mock.calls).toEqual([[{ fld_total: 10 }, 'rec_1', 'sheet_ops']])
    expect(response.body.data.record.data).toEqual({ fld_link: ['rec_reference'], fld_total: 10 })
    expect(realtimePublishSpy.mock.calls).toEqual([[expect.objectContaining({
      fieldIds: ['fld_link'],
      recordPatches: [{ recordId: 'rec_1', version: 8, patch: { fld_link: ['rec_reference'] } }],
    })]])
    expect(errors).not.toHaveBeenCalled()
  })

  test.each([
    ['the write snapshot', {
      serviceFields: [...numberFields, { ...totalField, property: { ...totalField.property, hidden: true } }],
      beforeServiceFieldReads: 2,
    }],
    ['the updated field permissions', { hiddenFormula: 'after-write' as const }],
  ] as const)('omits a previously visible formula when hidden by %s', async (_change, options) => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {})
    const fixture = derivedRecordFixture(options)
    const { app, realtimePublishSpy } = await createApp({
      tokenPerms: ['multitable:read', 'multitable:write'],
      queryHandler: fixture.queryHandler,
    })

    const response = await patchDerivedRecord(app, { fld_a: 5 })

    expect(fixture.derivedSave.mock.calls).toEqual([[{ fld_total: 15 }, 'rec_1', 'sheet_ops']])
    expect(response.body.data.record.data).toEqual({ fld_a: 5, fld_b: 3 })
    expect(realtimePublishSpy.mock.calls).toEqual([[expect.objectContaining({
      fieldIds: ['fld_a'],
      recordPatches: [{ recordId: 'rec_1', version: 8, patch: { fld_a: 5 } }],
    })]])
    expect(errors).not.toHaveBeenCalled()
  })

  test.each(['write', 'live'] as const)('preserves the stored formula when the %s schema reads a denied lookup', async (deniedSchema) => {
    const link = testField('fld_link', 'Link', 'link', { foreignSheetId: 'sheet_reference' })
    const formula = testField('fld_total', 'Total', 'formula', { expression: '={fld_lookup}+{fld_a}' })
    const calculationFields = [...numberFields, link, lookupField, formula]
    const benignFields = [...numberFields, link, lookupField, totalField]
    const fixture = derivedRecordFixture({
      routeFields: benignFields,
      serviceFields: deniedSchema === 'write' ? calculationFields : benignFields,
      beforeServiceFieldReads: 2,
      afterCommitFields: deniedSchema === 'live' ? calculationFields : benignFields,
      dependencies: [['fld_total', 'fld_a']],
      denyForeignRate: true,
    })
    const { app, realtimePublishSpy } = await createApp({
      tokenPerms: ['multitable:read', 'multitable:write'],
      queryHandler: fixture.queryHandler,
    })

    const response = await patchDerivedRecord(app, { fld_a: 5 })

    expect(fixture.dependencyRead).toHaveBeenCalledOnce()
    expect(fixture.derivedSave).not.toHaveBeenCalled()
    expect(response.body.data.record.data).toEqual({ fld_a: 5, fld_b: 3, fld_link: [] })
    expect(realtimePublishSpy.mock.calls).toEqual([[expect.objectContaining({
      fieldIds: ['fld_a'],
      recordPatches: [{ recordId: 'rec_1', version: 8, patch: { fld_a: 5 } }],
    })]])
  })

  function watchRecalculationLogs() {
    return {
      errors: vi.spyOn(console, 'error').mockImplementation(() => {}),
      warnings: vi.spyOn(console, 'warn').mockImplementation(() => {}),
    }
  }

  test('keeps the stored formula when one of its inputs no longer exists', async () => {
    const { errors, warnings } = watchRecalculationLogs()
    const fixture = derivedRecordFixture({
      routeFields: [...numberFields, testField('fld_total', 'Total', 'formula', { expression: '={fld_a}+{fld_missing}' })],
      dependencies: [['fld_total', 'fld_a']],
    })
    const { app, realtimePublishSpy } = await createApp({
      tokenPerms: ['multitable:read', 'multitable:write'],
      queryHandler: fixture.queryHandler,
    })

    const response = await patchDerivedRecord(app, { fld_a: 5 })

    expect(errors).not.toHaveBeenCalled()
    expect(warnings).not.toHaveBeenCalled()
    expect(fixture.dependencyRead).toHaveBeenCalledOnce()
    expect(fixture.derivedSave).not.toHaveBeenCalled()
    expect(response.body.data.record.data).toEqual({ fld_a: 5, fld_b: 3, fld_total: 6 })
    expect(realtimePublishSpy.mock.calls).toEqual([[expect.objectContaining({ fieldIds: ['fld_a'] })]])
  })

  function linkedInputs(query: QueryHandler, sheetId: string, unavailableId?: string): QueryHandler {
    return (sql, params) => {
      if (sql.includes('FROM field_permissions fp') && params?.[0] === 'user_patch_1' && params[1] === sheetId && unavailableId?.startsWith('fld_')) {
        return { rows: [{ field_id: unavailableId, visible: false, read_only: false }] }
      }
      if (sql.includes('SELECT row_level_read_permissions_enabled AS enabled') && params?.[0] === sheetId && unavailableId?.startsWith('rec_')) {
        return { rows: [{ enabled: true, base_id: 'base_ops' }] }
      }
      if (sql.includes('FROM record_permissions rp') && sql.includes("rp.access_level = 'none'")) {
        const requested = params?.[2]
        const denied = unavailableId?.startsWith('rec_') && params?.[1] === sheetId && (!Array.isArray(requested) || requested.includes(unavailableId))
        return { rows: denied ? [{ record_id: unavailableId }] : [] }
      }
      if (sql.includes('SELECT conditional_read_rules AS rules')) return { rows: [{ rules: null }] }
      return query(sql, params)
    }
  }

  const link = testField('fld_link', 'Link', 'link', { foreignSheetId: 'sheet_reference' })
  const linkedRates = [
    { id: 'rec_reference', data: { fld_rate: 9, fld_status: 'active' } },
    { id: 'rec_other', data: { fld_rate: 5, fld_status: 'active' } },
  ]

  test.each([
    ['keeps the stored formula when one of its lookups is not available to the request', 3, false],
    ['keeps the stored formula when one of its lookups is not available to the request and the input is unchanged', 2, false],
    ['keeps the stored formula when a readable lookup sits beside one that is not available to the request', 3, true],
  ] as const)('%s', async (_title, value, both) => {
    const { errors, warnings } = watchRecalculationLogs()
    const fixture = derivedRecordFixture({
      routeFields: [
        ...numberFields, link, lookupField, testField('fld_total', 'Total', 'formula', { expression: '={fld_lookup}*{fld_a}' }),
        ...(both ? [
          { ...lookupField, id: 'fld_other', name: 'Other' },
          testField('fld_cost', 'Cost', 'formula', { expression: '={fld_other}*{fld_a}' }),
        ] : []),
      ],
      data: { fld_a: 2, fld_link: ['rec_reference'], fld_total: 18 },
      dependencies: both ? [['fld_total', 'fld_a'], ['fld_cost', 'fld_a']] : [['fld_total', 'fld_a']],
    })
    const { app, realtimePublishSpy } = await createApp({
      tokenPerms: ['multitable:read', 'multitable:write'],
      queryHandler: linkedInputs((sql, params) => {
        if (sql.includes('SELECT field_id, record_id, foreign_record_id')) {
          return { rows: [{ field_id: 'fld_link', record_id: 'rec_1', foreign_record_id: 'rec_reference' }] }
        }
        return fixture.queryHandler(sql, params)
      }, 'sheet_ops', 'fld_lookup'),
    })

    const response = await patchDerivedRecord(app, { fld_a: value })

    expect(errors).not.toHaveBeenCalled()
    expect(warnings).not.toHaveBeenCalled()
    expect(fixture.hydrate).toHaveBeenCalledTimes(both ? 1 : 0)
    expect(fixture.derivedSave.mock.calls).toEqual(both ? [[{ fld_cost: 27 }, 'rec_1', 'sheet_ops']] : [])
    expect(response.body.data.record.data).toEqual({
      fld_a: value, fld_link: ['rec_reference'], fld_total: 18, ...(both ? { fld_cost: 27 } : {}),
    })
    expect(realtimePublishSpy.mock.calls).toEqual([[expect.objectContaining({
      fieldIds: both ? ['fld_a', 'fld_cost'] : ['fld_a'],
      recordPatches: [{ recordId: 'rec_1', version: 8, patch: { fld_a: value, ...(both ? { fld_cost: 27 } : {}) } }],
    })]])
  })

  test.each([
    ['keeps the stored formula when some linked records are not available to the request', 'row', false, false],
    ['recalculates the formula when every linked record is available', 'row', false, true],
    ['keeps the stored formula when a rollup filter is unavailable', 'filter', false, false],
    ['keeps the stored formula when the linked sheet is unavailable', 'sheet', false, false],
    ['keeps a direct sum when some linked records are unavailable', 'row', true, false],
    ['keeps a direct sum when the linked sheet is unavailable', 'sheet', true, false],
    ['recalculates a direct sum when every linked record is available', 'row', true, true],
  ] as const)('%s', async (_title, input, direct, admin) => {
    const sum = testField('fld_sum', 'Sum', 'rollup', {
      ...lookupField.property, aggregation: 'sum', filters: [{ fieldId: 'fld_status', operator: 'is', value: 'active' }],
    })
    const expression = direct ? 'RELSUMIF("fld_link","fld_rate","fld_rate","greater",{fld_a})' : '={fld_sum}*{fld_a}'
    const stored = direct ? 14 : 28
    const updated = direct ? 9 : 84
    const { errors, warnings } = watchRecalculationLogs()
    const fixture = derivedRecordFixture({
      routeFields: [...numberFields, link, ...(direct ? [] : [sum]), testField('fld_total', 'Total', 'formula', { expression })],
      data: { fld_a: 2, fld_link: linkedRates.map((row) => row.id), fld_total: stored },
      dependencies: [['fld_total', 'fld_a']],
    })
    const { app, realtimePublishSpy } = await createApp({
      tokenPerms: input === 'sheet' ? [] : ['multitable:read', 'multitable:write'],
      tokenRoles: admin ? ['admin'] : [],
      queryHandler: linkedInputs((sql, params) => {
        if (sql.includes('FROM spreadsheet_permissions') && input === 'sheet' && Array.isArray(params?.[1]) && params[1].includes('sheet_ops')) {
          return { rows: [{ sheet_id: 'sheet_ops', perm_code: 'multitable:write', subject_type: 'user' }] }
        }
        if (sql.includes('SELECT id, name, type, property, "order" FROM meta_fields') && params?.[0] === 'sheet_reference') {
          return { rows: [testField('fld_rate', 'Rate', 'number'), testField('fld_status', 'Status', 'string')] }
        }
        if (sql.includes('SELECT field_id, record_id, foreign_record_id')) {
          return { rows: linkedRates.map(({ id }) => ({ field_id: 'fld_link', record_id: 'rec_1', foreign_record_id: id })) }
        }
        if (sql.includes('SELECT id, data FROM meta_records WHERE sheet_id = $1 AND id = ANY') && params?.[0] === 'sheet_reference') {
          return { rows: linkedRates }
        }
        return fixture.queryHandler(sql, params)
      }, 'sheet_reference', input === 'row' ? 'rec_reference' : input === 'filter' ? 'fld_status' : undefined),
    })

    const response = await patchDerivedRecord(app, { fld_a: 6 })

    expect(errors).not.toHaveBeenCalled()
    expect(warnings).not.toHaveBeenCalled()
    expect(fixture.dependencyRead).toHaveBeenCalledOnce()
    expect(fixture.derivedSave.mock.calls).toEqual(admin ? [[{ fld_total: updated }, 'rec_1', 'sheet_ops']] : [])
    expect(response.body.data.record.data).toMatchObject({ fld_a: 6, fld_total: admin ? updated : stored })
    expect(realtimePublishSpy.mock.calls).toEqual([[expect.objectContaining({
      fieldIds: admin ? ['fld_a', 'fld_total'] : ['fld_a'],
      recordPatches: [{ recordId: 'rec_1', version: 8, patch: admin ? { fld_a: 6, fld_total: updated } : { fld_a: 6 } }],
    })]])
  })

  const sumAndDirect = ['fld_sum', 'fld_total', 'fld_direct']
  test.each([
    ["keeps a dependent record's formula when some of its linked records are not available to the request", 'row', ['fld_sum'], []],
    ["recalculates a dependent record's formula when every input is available", 'complete', sumAndDirect,
      [['rec_rel', { fld_total: 80 }], ['rec_rel', { fld_direct: 8 }]]],
    ["keeps a dependent record's formula when the rollup is not available to the request", 'rollup',
      ['fld_sum', 'fld_direct'], [['rec_rel', { fld_direct: 8 }]]],
    ['recalculates only the dependent record with complete inputs on the same sheet', 'mixed', sumAndDirect,
      [['rec_complete', { fld_total: 30 }], ['rec_complete', { fld_direct: 3 }]]],
    ['reports multiple concurrent changes only once for a single edit', 'concurrent', ['fld_sum'], []],
    ['reports the skipped write even when the next calculation fails', 'interrupted', [], []],
  ] as const)('%s', async (_title, scenario, fieldIds, writes) => {
    const { errors, warnings } = watchRecalculationLogs()
    const fixture = derivedRecordFixture({ routeFields: numberFields, data: { fld_a: 2 }, dependencies: [] })
    const saved = vi.fn()
    const repairFields = vi.fn()
    const checkDeleted = vi.fn()
    const registered = vi.fn()
    const acknowledged = vi.fn()
    const ticket = '00000000-0000-4000-8000-000000000002'
    const fields = [
      testField('fld_source', 'Source', 'link', { foreignSheetId: 'sheet_ops' }),
      testField('fld_sum', 'Sum', 'rollup', { linkFieldId: 'fld_source', targetFieldId: 'fld_a', aggregation: 'sum' }),
      testField('fld_total', 'Total', 'formula', { expression: '={fld_sum}*10' }),
      testField('fld_direct', 'Direct', 'formula', { expression: 'RELSUMIF("fld_source","fld_a","fld_a","greater","0")' }),
    ]
    const related = [
      { id: 'rec_rel', sheet_id: 'sheet_rel', version: 1, data: { fld_source: ['rec_1', 'rec_2'], fld_total: 70, fld_direct: 7 } },
    ]
    if (scenario === 'mixed') {
      related.push({ id: 'rec_complete', sheet_id: 'sheet_rel', version: 1, data: { fld_source: ['rec_1'], fld_total: 20, fld_direct: 2 } })
    }
    const unavailable = scenario === 'rollup' ? 'fld_sum' : scenario === 'row' || scenario === 'mixed' ? 'rec_2' : undefined
    const { app, realtimePublishSpy, mockPool } = await createApp({
      tokenPerms: ['multitable:read', 'multitable:write'],
      linkedFormula: true,
      queryHandler: linkedInputs(async (sql, params) => {
        // The schema mismatch on fld_total is terminal. Only the lock
        // refusal on fld_direct should be retried. Abort the first repair
        // at the field probe and delete the record before the second pass.
        if (scenario === 'concurrent') {
          if (sql.startsWith('INSERT INTO meta_patch_formula_repairs')) {
            const rows = JSON.parse(String(params?.[0])) as Array<{ work_key: string }>
            registered(rows)
            return { rows: rows.map(row => ({ work_key: row.work_key, ticket })) }
          }
          if (sql.startsWith('DELETE FROM meta_patch_formula_repairs')) {
            acknowledged(params)
            return { rows: [] }
          }
          if (sql.startsWith('SET LOCAL lock_timeout')) return { rows: [] }
          if (sql.startsWith('WITH locked_inputs AS') && sql.includes('FOR SHARE SKIP LOCKED')) {
            repairFields(params)
            if (repairFields.mock.calls.length === 1) throw Object.assign(new Error('Deadlock'), { code: '40P01' })
            return { rows: [] }
          }
          if (sql.startsWith('SELECT pg_try_advisory_xact_lock')) return { rows: [{ held: true }] }
          if (sql.startsWith('SELECT id FROM meta_records') && sql.includes('SKIP LOCKED')) {
            return { rows: repairFields.mock.calls.length ? [] : [{ id: 'rec_rel' }] }
          }
          if (sql.startsWith('SELECT 1 FROM meta_records')) {
            checkDeleted(params)
            return { rows: [] }
          }
        }
        if (sql.includes(reverseLinkRead)) return { rows: related.map(({ id }) => ({ record_id: id })) }
        if (sql.includes('SELECT id, sheet_id, data, version, xmin::text AS xmin FROM meta_records WHERE id = ANY')) {
          return { rows: related.map(row => ({ ...row, xmin: '21' })) }
        }
        if (sql.includes('SELECT id, sheet_id, name, type, property, "order" FROM meta_fields WHERE sheet_id = ANY')) {
          return { rows: fields.map((field) => ({ ...field, sheet_id: 'sheet_rel' })) }
        }
        if (sql.includes('SELECT id, name, type, property, "order" FROM meta_fields') && params?.[0] === 'sheet_rel') {
          return { rows: fields }
        }
        if (sql.includes('SELECT field_id, record_id, foreign_record_id')) {
          const ids = params?.[1] as string[]
          return { rows: related.filter(({ id }) => ids.includes(id)).flatMap(({ id, data }) =>
            data.fld_source.map((foreign_record_id) => ({ field_id: 'fld_source', record_id: id, foreign_record_id })),
          ) }
        }
        if (sql.includes('SELECT id, data FROM meta_records WHERE sheet_id = $1 AND id = ANY')) {
          const ids = params?.[1] as string[]
          const { rows } = await fixture.queryHandler('SELECT id, data FROM meta_records WHERE id = $1 AND sheet_id = $2', ['rec_1', 'sheet_ops'])
          return { rows: [...rows, { id: 'rec_2', data: { fld_a: 5 } }].filter(({ id }) => ids.includes(id)) }
        }
        if (sql.includes('UPDATE meta_records SET data = data || $1::jsonb') && params?.[2] === 'sheet_rel') {
          const update = JSON.parse(String(params[0]))
          if (scenario === 'interrupted') {
            if ('fld_direct' in update) throw new Error('Calculation interrupted')
            return { rows: [] }
          }
          if (scenario === 'concurrent') {
            if ('fld_direct' in update) throw Object.assign(new Error('Locked'), { code: '55P03' })
            return { rows: [] }
          }
          const prior = saved.mock.calls.some(([id]) => id === params[1])
          expect(params.slice(4)).toEqual([1, prior ? '22' : '21'])
          saved(params[1], update)
          return { rows: [{ current_input: true, xmin: prior ? '23' : '22' }] }
        }
        return fixture.queryHandler(sql, params)
      }, scenario === 'rollup' ? 'sheet_rel' : 'sheet_ops', unavailable),
    })

    const response = await patchDerivedRecord(app, { fld_a: 3 })
    expect(mockPool.handoffs).toEqual(scenario === 'interrupted' ? ['record'] : ['record', 'complete'])

    if (scenario === 'concurrent') {
      await vi.waitFor(() => expect(checkDeleted).toHaveBeenCalledWith(['rec_rel', 'sheet_rel']))
      expect(registered.mock.calls).toEqual([[[expect.objectContaining({
        record_id: 'rec_rel', sheet_id: 'sheet_rel', field_id: 'fld_direct', source_sheet_id: 'sheet_ops',
      })]]])
      await vi.waitFor(() => expect(acknowledged).toHaveBeenCalledWith([[ticket]]))
      expect(repairFields.mock.calls).toEqual([[['sheet_rel', ['fld_direct', 'fld_source']]]])
    }
    expect(response.body.data.record.data).toEqual({ fld_a: 3 })
    expect(saved.mock.calls).toEqual(writes)
    if (scenario === 'interrupted') {
      expect(errors).toHaveBeenCalledOnce()
      expect(warnings.mock.calls).toEqual([['[record-service] Skipped derived writes after a concurrent change', { count: 1 }]])
      return
    }
    expect(errors).not.toHaveBeenCalled()
    expect(realtimePublishSpy.mock.calls).toEqual([
      [expect.objectContaining({ spreadsheetId: 'sheet_ops', fieldIds: ['fld_a'] })],
      [expect.objectContaining({
        spreadsheetId: 'sheet_rel', recordIds: related.map(({ id }) => id), fieldIds,
      })],
    ])
    expect(warnings.mock.calls).toEqual(scenario === 'concurrent'
      ? [['[record-service] Skipped derived writes after a concurrent change', { count: 2 }]] : [])
  })

  test('keeps the materialized source formula in realtime when the related read fails', async () => {
    const { errors } = watchRecalculationLogs()
    const fixture = derivedRecordFixture({ reverseLinkError: new Error('unavailable') })
    const { app, realtimePublishSpy } = await createApp({
      tokenPerms: ['multitable:read', 'multitable:write'],
      queryHandler: fixture.queryHandler,
    })
    const response = await patchDerivedRecord(app, { fld_a: 5 })
    expect(response.body.data.record).toMatchObject({ version: 8, data: { fld_total: 15 } })
    expect(realtimePublishSpy.mock.calls).toEqual([[expect.objectContaining({
      recordPatches: [{ recordId: 'rec_1', version: 8, patch: { fld_a: 5, fld_total: 15 } }],
    })]])
    expect(errors.mock.calls).toEqual([['[record-service] Formula recalculation failed']])
  })

  test('still looks up direct dependants when source dependency resolution fails', async () => {
    const { errors } = watchRecalculationLogs()
    const fixture = derivedRecordFixture()
    const reads: string[] = []
    const { app } = await createApp({
      tokenPerms: ['multitable:read', 'multitable:write'],
      queryHandler: (sql, params) => {
        if (sql.includes('SELECT DISTINCT field_id FROM formula_dependencies')) {
          reads.push('source')
          throw new Error('unavailable')
        }
        if (sql.includes(reverseLinkRead)) reads.push('related')
        return fixture.queryHandler(sql, params)
      },
    })
    const response = await patchDerivedRecord(app, { fld_a: 5 })
    expect(response.body.data.record).toMatchObject({ version: 8, data: { fld_a: 5, fld_total: 6 } })
    expect(reads).toEqual(['source', 'related'])
    expect(errors.mock.calls).toEqual([['[record-service] Formula recalculation failed']])
  })

  test('returns the committed edit when recalculation fails after commit', async () => {
    const recalculationError = new Error('Could not read record links')
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {})
    const fixture = derivedRecordFixture({
      routeFields: numberFields,
      data: { fld_a: 2, fld_b: 3 },
      reverseLinkError: recalculationError,
    })
    const { app, emitSpy, realtimePublishSpy, mockPool } = await createApp({
      tokenPerms: ['multitable:read', 'multitable:write'],
      queryHandler: fixture.queryHandler,
    })

    const response = await patchDerivedRecord(app, { fld_a: 5 })

    expect(mockPool.lifecycle).toEqual(['begin', 'commit'])
    expect(response.body.data.record).toMatchObject({
      id: 'rec_1', version: 8, data: { fld_a: 5, fld_b: 3 },
    })
    expect(realtimePublishSpy.mock.calls).toEqual([[expect.objectContaining({
      fieldIds: ['fld_a'],
      recordPatches: [{ recordId: 'rec_1', version: 8, patch: { fld_a: 5 } }],
    })]])
    expect(emitSpy.mock.calls).toEqual([['multitable.record.updated', {
      sheetId: 'sheet_ops', recordId: 'rec_1', data: { fld_a: 5 }, actorId: 'user_patch_1', _eventId: expect.any(String),
    }]])
    expect(errors.mock.calls).toEqual([['[record-service] Formula recalculation failed']])
  })
})
