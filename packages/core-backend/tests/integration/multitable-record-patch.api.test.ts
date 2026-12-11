import express from 'express'
import request from 'supertest'
import { afterEach, describe, expect, test, vi } from 'vitest'
import type { YjsInvalidator } from '../../src/multitable/post-commit-hooks'
import { answerSheetLiveness, isSheetLivenessQuery } from './sheet-liveness-mock'

const recordIncarnation = '00000000-0000-4000-8000-000000000001'
const reverseLinkRead = 'SELECT record_id FROM meta_links WHERE foreign_record_id = ANY($1::text[])'
const hydrationRead = 'SELECT id, version, data FROM meta_records WHERE sheet_id = $1 AND id = ANY($2::text[])'

type QueryResult = {
  rows: any[]
  rowCount?: number
}

type QueryHandler = (sql: string, params?: unknown[]) => QueryResult | Promise<QueryResult>

function createMockPool(queryHandler: QueryHandler, expectedIncarnation?: string | null) {
  const lifecycle: string[] = []
  const query = vi.fn(async (sql: string, params?: unknown[]) => {
    // SHEET LIVENESS (soft delete) — see ./sheet-liveness-mock.ts for why this translates rather
    // than enumerates. Each test keeps its own notion of which sheets exist.
    if (isSheetLivenessQuery(sql)) return answerSheetLiveness(queryHandler, params)
    return queryHandler(sql, params)
  })
  const transactionQuery = vi.fn(async (sql: string, params?: unknown[]) => {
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
  return { query, transaction, lifecycle }
}

async function createApp(args: {
  tokenPerms?: string[]
  tokenRoles?: string[]
  queryHandler: QueryHandler
  expectedIncarnation?: string | null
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
  const mockPool = createMockPool(args.queryHandler, args.expectedIncarnation)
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
    if (sql.includes(hydrationRead)) {
      hydrate(params)
      return { rows: [{ ...row, data: { ...row.data } }] }
    }
    if (sql.includes('SELECT DISTINCT field_id FROM formula_dependencies')) {
      dependencyRead(params)
      const changedFieldIds = Array.isArray(arg) ? arg : []
      return { rows: dependencies.filter(([, input]) => changedFieldIds.includes(input)).map(([field_id]) => ({ field_id })) }
    }
    if (sql.includes('SELECT field_id, depends_on_field_id FROM formula_dependencies')) {
      return { rows: dependencies.map(([field_id, depends_on_field_id]) => ({ field_id, depends_on_field_id })) }
    }
    if (sql.includes('SELECT id, data FROM meta_records WHERE id = $1 AND sheet_id = $2')) {
      return { rows: [row] }
    }
    if (sql.includes('UPDATE meta_records SET data = data || $1::jsonb, updated_at = now()')) {
      const update = JSON.parse(String(arg))
      derivedSave(update, params?.[1], params?.[2])
      row = { ...row, data: { ...row.data, ...update } }
      return { rows: [{ id: row.id }], rowCount: 1 }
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
      return { rows: [{ id: 'rec_reference', data: { fld_rate: 9 } }] }
    }
    throw new Error(`Unhandled SQL in test: ${sql}`)
  }
  return { queryHandler, dependencyRead, hydrate, derivedSave }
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
        if (sql.includes(reverseLinkRead) || sql.includes(hydrationRead)) return { rows: [] }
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
    const hadWarning = errorSpy.mock.calls.some((call) => {
      const msg = call[0]
      return typeof msg === 'string' && msg.includes('Post-commit hook failed')
    })
    expect(hadWarning).toBe(true)
    expect(errorSpy.mock.calls.map(([, error]) => error)).toEqual([invalidatorError])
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

    expect(fixture.hydrate.mock.calls).toEqual([[['sheet_ops', ['rec_1']]]])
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

  test('keeps the stored legacy expression when the indexed formula has no field expression', async () => {
    const legacyExpression = '={fld_a}*2'
    const fixture = derivedRecordFixture({
      routeFields: [...numberFields, testField('fld_total', 'Legacy', 'formula')],
      dependencies: [['fld_total', 'fld_a']],
      data: { fld_a: 2, fld_total: legacyExpression },
    })
    const { app, realtimePublishSpy } = await createApp({
      tokenPerms: ['multitable:read', 'multitable:write'],
      queryHandler: fixture.queryHandler,
    })

    const response = await patchDerivedRecord(app, { fld_a: 5 })

    expect(fixture.dependencyRead.mock.calls).toEqual([[[['fld_a'], 'sheet_ops']]])
    expect(fixture.derivedSave).not.toHaveBeenCalled()
    expect(response.body.data.record.data).toEqual({ fld_a: 5, fld_total: legacyExpression })
    expect(realtimePublishSpy.mock.calls).toEqual([[expect.objectContaining({
      fieldIds: ['fld_a'],
      recordPatches: [{ recordId: 'rec_1', version: 8, patch: { fld_a: 5 } }],
    })]])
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
    expect(errors).toHaveBeenCalledWith(expect.stringContaining('rec_1'), recalculationError)
  })
})
