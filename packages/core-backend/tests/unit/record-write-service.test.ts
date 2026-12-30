import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, it, expect, vi, beforeEach } from 'vitest'
import type { Text } from 'yjs'
import {
  RecordWriteService,
  VersionConflictError,
  RecordNotFoundError,
  RecordValidationError,
  RecordFieldForbiddenError,
  type ConnectionPool,
  type FieldMutationGuard,
  type RecordWriteHelpers,
  type RecordPatchInput,
  type UniverMetaField,
  type UniverMetaRecord,
} from '../../src/multitable/record-write-service'
import { YjsRecordBridge } from '../../src/collab/yjs-record-bridge'
import { getYjsRecordOwner, YjsRecordRetiredError } from '../../src/collab/yjs-record-incarnation'
import { YjsSyncService } from '../../src/collab/yjs-sync-service'
import { createMemoryDocumentWorld, MemoryYjsDocumentStore } from '../helpers/yjs-memory-document-store'
import { createYjsInvalidationPostCommitHook } from '../../src/multitable/post-commit-hooks'

// ---------------------------------------------------------------------------
// Mock: publishMultitableSheetRealtime
// ---------------------------------------------------------------------------
const mockPublish = vi.fn()
vi.mock('../../src/multitable/realtime-publish', () => ({
  publishMultitableSheetRealtime: (...args: unknown[]) => mockPublish(...args),
}))

// ---------------------------------------------------------------------------
// Helpers factory
// ---------------------------------------------------------------------------

function createMockHelpers(overrides: Partial<RecordWriteHelpers> = {}): RecordWriteHelpers {
  return {
    normalizeLinkIds: (v) => (Array.isArray(v) ? v.map(String) : []),
    normalizeAttachmentIds: (v) => (Array.isArray(v) ? v.map(String) : []),
    normalizeJson: (v) => (v && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, unknown> : {}),
    parseLinkFieldConfig: () => null,
    buildId: (prefix) => `${prefix}_test123`,
    ensureRecordWriteAllowed: () => true,
    filterRecordDataByFieldIds: (data, ids) => {
      if (!data || typeof data !== 'object') return {}
      return Object.fromEntries(
        Object.entries(data as Record<string, unknown>).filter(([k]) => ids.has(k)),
      )
    },
    extractLookupRollupData: () => ({}),
    mergeComputedRecords: (base, extra) => {
      if ((!base || base.length === 0) && extra.length === 0) return undefined
      return [...(base ?? []), ...extra]
    },
    filterRecordFieldSummaryMap: (map) => map,
    serializeLinkSummaryMap: () => ({}),
    serializeAttachmentSummaryMap: () => ({}),
    applyLookupRollup: vi.fn().mockResolvedValue(undefined),
    computeDependentLookupRollupRecords: vi.fn().mockResolvedValue([]),
    recalculateFormulaFields: vi.fn().mockResolvedValue([]),
    loadLinkValuesByRecord: vi.fn().mockResolvedValue(new Map()),
    buildLinkSummaries: vi.fn().mockResolvedValue(new Map()),
    buildAttachmentSummaries: vi.fn().mockResolvedValue(new Map()),
    ensureAttachmentIdsExist: vi.fn().mockResolvedValue(null),
    // Native person (人员): default member set used by the person write-time validator.
    loadSheetMemberUserIds: vi.fn().mockResolvedValue(new Set(['u1', 'u2', 'u3'])),
    ...overrides,
  }
}

// ---------------------------------------------------------------------------
// Mock pool factory
// ---------------------------------------------------------------------------

function createMockPool(queryResponses: Record<string, { rows: unknown[] }> = {}): ConnectionPool {
  const defaultQueryResponse = { rows: [] }

  const queryFn = vi.fn(async (sql: string, _params?: unknown[]) => {
    // Match SQL patterns to return the correct responses
    if (sql.includes('SELECT id, version, data, created_by, locked, locked_by FROM meta_records') && sql.includes('FOR UPDATE')) {
      return queryResponses['SELECT_FOR_UPDATE'] ?? { rows: [{ id: 'rec1', version: 1, data: { fld_name: 'Before' }, created_by: 'user1', locked: false, locked_by: null }] }
    }
    if (sql.includes('UPDATE meta_records')) {
      return queryResponses['UPDATE'] ?? { rows: [{ version: 2, yjs_incarnation: null }] }
    }
    if (sql.includes('INSERT INTO meta_record_revisions')) {
      return queryResponses['INSERT_REVISION'] ?? { rows: [], rowCount: 1 }
    }
    if (sql.includes('FROM meta_record_subscriptions')) {
      return queryResponses['SELECT_RECORD_SUBSCRIPTIONS'] ?? { rows: [] }
    }
    if (sql.includes('INSERT INTO meta_record_subscription_notifications')) {
      return queryResponses['INSERT_RECORD_SUBSCRIPTION_NOTIFICATIONS'] ?? { rows: [], rowCount: 1 }
    }
    if (sql.includes('SELECT id, config FROM meta_views WHERE sheet_id = $1 AND type = $2')) {
      return queryResponses['SELECT_HIERARCHY_VIEWS'] ?? { rows: [] }
    }
    if (sql.includes('SELECT data FROM meta_records WHERE sheet_id = $1 AND id = $2 FOR UPDATE')) {
      return queryResponses['SELECT_HIERARCHY_PARENT_RECORD'] ?? { rows: [] }
    }
    if (sql.includes('SELECT id, version, data FROM meta_records')) {
      return queryResponses['SELECT_UPDATED'] ?? defaultQueryResponse
    }
    if (sql.includes('SELECT id FROM meta_records WHERE sheet_id')) {
      return queryResponses['SELECT_LINK_TARGETS'] ?? { rows: [] }
    }
    return defaultQueryResponse
  })

  return {
    query: queryFn,
    transaction: vi.fn(async <T>(handler: (client: { query: typeof queryFn }) => Promise<T>) => {
      return handler({ query: queryFn })
    }),
  }
}

// ---------------------------------------------------------------------------
// Mock eventBus factory
// ---------------------------------------------------------------------------

function createMockEventBus() {
  return {
    emit: vi.fn(),
    publish: vi.fn(),
    subscribe: vi.fn().mockReturnValue('sub_1'),
    unsubscribe: vi.fn(),
  }
}

// ---------------------------------------------------------------------------
// Shared test input builder
// ---------------------------------------------------------------------------

function buildTestFields(): UniverMetaField[] {
  return [
    { id: 'fld_name', name: 'Name', type: 'string', order: 0 },
    { id: 'fld_age', name: 'Age', type: 'number', order: 1 },
  ]
}

function buildTestInput(
  overrides: Partial<RecordPatchInput> = {},
): RecordPatchInput {
  const fields = buildTestFields()
  const fieldById = new Map(
    fields.map((f) => [f.id, { type: f.type, readOnly: false, hidden: false }]),
  )
  const changesByRecord = new Map([
    ['rec1', [{ fieldId: 'fld_name', value: 'Alice' }]],
  ])

  return {
    sheetId: 'sheet1',
    changesByRecord,
    actorId: 'user1',
    fields,
    visiblePropertyFields: fields,
    visiblePropertyFieldIds: new Set(fields.map((f) => f.id)),
    attachmentFields: [],
    fieldById: fieldById as any,
    capabilities: {
      canRead: true,
      canCreateRecord: true,
      canEditRecord: true,
      canDeleteRecord: true,
      canManageFields: true,
      canManageSheetAccess: true,
      canManageViews: true,
      canComment: true,
      canManageAutomation: true,
      canExport: true,
    },
    access: { userId: 'user1', permissions: [], isAdminRole: false },
    ...overrides,
  }
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('RecordWriteService', () => {
  let pool: ReturnType<typeof createMockPool>
  let eventBus: ReturnType<typeof createMockEventBus>
  let helpers: RecordWriteHelpers

  beforeEach(() => {
    vi.clearAllMocks()
    pool = createMockPool()
    eventBus = createMockEventBus()
    helpers = createMockHelpers()
  })

  it('should execute the full patch pipeline and return updated records', async () => {
    const service = new RecordWriteService(pool, eventBus as any, helpers)
    const input = buildTestInput()

    const result = await service.patchRecords(input)

    expect(result.updated).toHaveLength(1)
    expect(result.updated[0]).toEqual({ recordId: 'rec1', version: 2 })
  })

  it('converts only exact checkbox literals in the patch sent to storage', async () => {
    const service = new RecordWriteService(pool, eventBus as never, helpers)
    const data = { done: 'true', pending: 'false', upper: 'FALSE', padded: ' true ', other: 1, blank: null, text: 'true' }
    const input = buildTestInput()
    for (const id of Object.keys(data)) {
      input.fieldById.set(id, { type: id === 'text' ? 'string' : 'boolean', readOnly: false, hidden: false })
    }
    input.changesByRecord.set('rec1', Object.entries(data).map(([fieldId, value]) => ({ fieldId, value })))
    await service.patchRecords(input)
    const expected = { ...data, done: true, pending: false }
    expect(pool.query).toHaveBeenCalledWith(
      expect.stringContaining('UPDATE meta_records'),
      expect.arrayContaining([JSON.stringify(expected)]),
    )
  })

  it('should call eventBus.emit with correct payload', async () => {
    const service = new RecordWriteService(pool, eventBus as any, helpers)
    const input = buildTestInput()

    await service.patchRecords(input)

    expect(eventBus.emit).toHaveBeenCalledTimes(1)
    expect(eventBus.emit).toHaveBeenCalledWith('multitable.record.updated', {
      sheetId: 'sheet1',
      recordId: 'rec1',
      changes: { fld_name: 'Alice' },
      actorId: 'user1',
      _eventId: expect.any(String),
    })
  })

  it('should call publishMultitableSheetRealtime', async () => {
    const service = new RecordWriteService(pool, eventBus as any, helpers)
    const input = buildTestInput()

    await service.patchRecords(input)

    expect(mockPublish).toHaveBeenCalledTimes(1)
    expect(mockPublish).toHaveBeenCalledWith(
      expect.objectContaining({
        spreadsheetId: 'sheet1',
        kind: 'record-updated',
        recordIds: ['rec1'],
      }),
    )
  })

  it('recomputes dependent formula fields and surfaces them in the response + realtime patch', async () => {
    const recalculateFormulaFields = vi
      .fn()
      .mockResolvedValue([{ recordId: 'rec1', data: { fld_total: 42 } }])
    helpers = createMockHelpers({ recalculateFormulaFields })
    const service = new RecordWriteService(pool, eventBus as any, helpers)

    const fields: UniverMetaField[] = [
      { id: 'fld_name', name: 'Name', type: 'string', order: 0 },
      { id: 'fld_total', name: 'Total', type: 'formula', order: 1, property: { expression: '={fld_name}' } },
    ]
    const input = buildTestInput({
      fields,
      visiblePropertyFields: fields,
      visiblePropertyFieldIds: new Set(fields.map((f) => f.id)),
      fieldById: new Map(fields.map((f) => [f.id, { type: f.type, readOnly: false, hidden: false }])) as any,
    })

    const result = await service.patchRecords(input)

    // Helper is invoked with the changed field ids so it can gate on formula_dependencies.
    // 6th arg = hydratedDataByRecord (A-min): undefined here since this sheet has no lookup/rollup
    // fields, so the write-path Step-4 hydration block does not run. 7th arg = actorId (W1-1
    // design-lock §2 LOCK-F, F1): Step 4c now passes the writing actor through so the Yjs-bridge
    // helper can derive its writer-taint context from it — buildTestInput()'s default actorId.
    expect(recalculateFormulaFields).toHaveBeenCalledWith(
      expect.any(Function),
      'sheet1',
      fields,
      ['rec1'],
      ['fld_name'],
      undefined,
      'user1',
    )
    // Editing client: the computed formula value rides back in the response records.
    expect(result.records).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ recordId: 'rec1', data: expect.objectContaining({ fld_total: 42 }) }),
      ]),
    )
    // Other clients: the formula field id is in fieldIds so receivers refetch the record
    // under their own mask. recordPatches is pinned at the CALL payload level only — the
    // publisher strips it before broadcast; no value ever reaches the wire.
    const realtimePayload = mockPublish.mock.calls[0][0] as {
      fieldIds: string[]
      recordPatches: Array<{ recordId: string; patch: Record<string, unknown> }>
    }
    expect(realtimePayload.fieldIds).toEqual(expect.arrayContaining(['fld_name', 'fld_total']))
    const patchForRec1 = realtimePayload.recordPatches.find((p) => p.recordId === 'rec1')
    expect(patchForRec1?.patch).toMatchObject({ fld_name: 'Alice', fld_total: 42 })
  })

  it('adds no formula values to the response or realtime when nothing depends on the change', async () => {
    // Default mock helper reports no dependents (returns []).
    const service = new RecordWriteService(pool, eventBus as any, helpers)

    const result = await service.patchRecords(buildTestInput())

    expect(helpers.recalculateFormulaFields).toHaveBeenCalled()
    expect(result.records).toBeUndefined()
    const realtimePayload = mockPublish.mock.calls[0][0] as {
      fieldIds: string[]
      recordPatches: Array<{ recordId: string; patch: Record<string, unknown> }>
    }
    expect(realtimePayload.fieldIds).toEqual(['fld_name'])
    expect(realtimePayload.recordPatches[0].patch).toEqual({ fld_name: 'Alice' })
  })

  it('creates subscriber notifications for each updated record and skips the actor', async () => {
    pool = createMockPool({
      SELECT_RECORD_SUBSCRIPTIONS: { rows: [{ user_id: 'watcher_2' }] },
    })
    const service = new RecordWriteService(pool, eventBus as any, helpers)

    await service.patchRecords(buildTestInput({ actorId: 'user_editor' }))

    expect(pool.query).toHaveBeenCalledWith(
      expect.stringContaining('FROM meta_record_subscriptions'),
      ['sheet1', 'rec1', 'user_editor'],
    )
    expect(pool.query).toHaveBeenCalledWith(
      expect.stringContaining('INSERT INTO meta_record_subscription_notifications'),
      expect.arrayContaining([
        expect.stringContaining('"user_id":"watcher_2"'),
      ]),
    )
  })

  it('persists modified_by with the patch actor', async () => {
    const service = new RecordWriteService(pool, eventBus as any, helpers)

    await service.patchRecords(buildTestInput({ actorId: 'user_editor' }))

    const updateCall = (pool.query as any).mock.calls.find((call: unknown[]) =>
      typeof call[0] === 'string' && call[0].includes('UPDATE meta_records'),
    )
    expect(updateCall[0]).toContain('modified_by = $4')
    expect(updateCall[1]).toEqual([
      JSON.stringify({ fld_name: 'Alice' }),
      'sheet1',
      'rec1',
      'user_editor',
    ])
  })

  it('writes one record revision for each authoritative patch', async () => {
    const service = new RecordWriteService(pool, eventBus as any, helpers)

    await service.patchRecords(buildTestInput({ actorId: 'user_editor' }))

    expect(pool.query).toHaveBeenCalledWith(
      expect.stringContaining('INSERT INTO meta_record_revisions'),
      expect.arrayContaining([
        expect.any(String),
        'sheet1',
        'rec1',
        2,
        'update',
        'rest',
        'user_editor',
        ['fld_name'],
        JSON.stringify({ fld_name: 'Alice' }),
        JSON.stringify({ fld_name: 'Alice' }),
      ]),
    )
  })

  it('preserves yjs-bridge as the record revision source', async () => {
    const service = new RecordWriteService(pool, eventBus as any, helpers)

    await service.patchRecords(buildTestInput({ source: 'yjs-bridge' }))

    expect(pool.query).toHaveBeenCalledWith(
      expect.stringContaining('INSERT INTO meta_record_revisions'),
      expect.arrayContaining(['yjs-bridge']),
    )
  })

  it('preserves longText multiline values in the shared write path', async () => {
    const service = new RecordWriteService(pool, eventBus as any, helpers)
    const fields: UniverMetaField[] = [
      { id: 'fld_notes', name: 'Notes', type: 'longText', order: 0 },
    ]
    const input = buildTestInput({
      fields,
      visiblePropertyFields: fields,
      visiblePropertyFieldIds: new Set(['fld_notes']),
      fieldById: new Map([
        ['fld_notes', { type: 'longText' as const, readOnly: false, hidden: false }],
      ]) as any,
      changesByRecord: new Map([
        ['rec1', [{ fieldId: 'fld_notes', value: 'line 1\n  line 2\n' }]],
      ]),
    })

    await service.patchRecords(input)

    const updateCall = (pool.query as any).mock.calls.find((call: unknown[]) =>
      typeof call[0] === 'string' && call[0].includes('UPDATE meta_records'),
    )
    expect(JSON.parse(updateCall[1][0])).toEqual({
      fld_notes: 'line 1\n  line 2\n',
    })
  })

  it('rejects non-string longText writes in the shared write path', async () => {
    const service = new RecordWriteService(pool, eventBus as any, helpers)
    const fields: UniverMetaField[] = [
      { id: 'fld_notes', name: 'Notes', type: 'longText', order: 0 },
    ]
    const input = buildTestInput({
      fields,
      visiblePropertyFields: fields,
      visiblePropertyFieldIds: new Set(['fld_notes']),
      fieldById: new Map([
        ['fld_notes', { type: 'longText' as const, readOnly: false, hidden: false }],
      ]) as any,
      changesByRecord: new Map([
        ['rec1', [{ fieldId: 'fld_notes', value: ['line'] }]],
      ]),
    })

    await expect(service.patchRecords(input)).rejects.toThrow(RecordValidationError)
  })

  // --- Native person (人员, design 2026-06-16) write path -------------------
  function buildPersonInput(value: unknown, opts: { limitSingleRecord?: boolean } = {}) {
    const property = opts.limitSingleRecord === false ? { limitSingleRecord: false } : { limitSingleRecord: true }
    const fields: UniverMetaField[] = [{ id: 'fld_owner', name: 'Owner', type: 'person', property, order: 0 }]
    return buildTestInput({
      fields,
      visiblePropertyFields: fields,
      visiblePropertyFieldIds: new Set(['fld_owner']),
      fieldById: new Map([
        ['fld_owner', { type: 'person' as const, readOnly: false, hidden: false, property }],
      ]) as any,
      changesByRecord: new Map([['rec1', [{ fieldId: 'fld_owner', value }]]]),
    })
  }

  it('persists a member userId[] for a native person field (multi)', async () => {
    const service = new RecordWriteService(pool, eventBus as any, helpers)
    await service.patchRecords(buildPersonInput(['u1', 'u2'], { limitSingleRecord: false }))
    const updateCall = (pool.query as any).mock.calls.find((call: unknown[]) =>
      typeof call[0] === 'string' && call[0].includes('UPDATE meta_records'),
    )
    expect(JSON.parse(updateCall[1][0])).toEqual({ fld_owner: ['u1', 'u2'] })
  })

  it('rejects a non-member userId at write time (SECURITY)', async () => {
    const service = new RecordWriteService(pool, eventBus as any, helpers)
    await expect(
      service.patchRecords(buildPersonInput(['u1', 'intruder'], { limitSingleRecord: false })),
    ).rejects.toThrow(RecordValidationError)
  })

  it('rejects more than one userId when limitSingleRecord is true (single person)', async () => {
    const service = new RecordWriteService(pool, eventBus as any, helpers)
    await expect(service.patchRecords(buildPersonInput(['u1', 'u2']))).rejects.toThrow(RecordValidationError)
    // single value accepted
    await service.patchRecords(buildPersonInput(['u1']))
    const updateCall = (pool.query as any).mock.calls.find((call: unknown[]) =>
      typeof call[0] === 'string' && call[0].includes('UPDATE meta_records'),
    )
    expect(JSON.parse(updateCall[1][0])).toEqual({ fld_owner: ['u1'] })
  })

  it('resolves the sheet member set ONCE per patch (hot-path) even across multiple person cells', async () => {
    const loadSheetMemberUserIds = vi.fn().mockResolvedValue(new Set(['u1', 'u2', 'u3']))
    helpers = createMockHelpers({ loadSheetMemberUserIds })
    const service = new RecordWriteService(pool, eventBus as any, helpers)
    const fields: UniverMetaField[] = [
      { id: 'fld_a', name: 'A', type: 'person', property: { limitSingleRecord: true }, order: 0 },
      { id: 'fld_b', name: 'B', type: 'person', property: { limitSingleRecord: true }, order: 1 },
    ]
    const input = buildTestInput({
      fields,
      visiblePropertyFields: fields,
      visiblePropertyFieldIds: new Set(['fld_a', 'fld_b']),
      fieldById: new Map([
        ['fld_a', { type: 'person' as const, readOnly: false, hidden: false, property: { limitSingleRecord: true } }],
        ['fld_b', { type: 'person' as const, readOnly: false, hidden: false, property: { limitSingleRecord: true } }],
      ]) as any,
      changesByRecord: new Map([
        ['rec1', [{ fieldId: 'fld_a', value: ['u1'] }, { fieldId: 'fld_b', value: ['u2'] }]],
      ]),
    })
    await service.patchRecords(input)
    expect(loadSheetMemberUserIds).toHaveBeenCalledTimes(1)
  })

  it('clears a native person field to [] on empty value', async () => {
    const service = new RecordWriteService(pool, eventBus as any, helpers)
    await service.patchRecords(buildPersonInput([], { limitSingleRecord: false }))
    const updateCall = (pool.query as any).mock.calls.find((call: unknown[]) =>
      typeof call[0] === 'string' && call[0].includes('UPDATE meta_records'),
    )
    expect(JSON.parse(updateCall[1][0])).toEqual({ fld_owner: [] })
  })

  it('should throw VersionConflictError when expectedVersion does not match', async () => {
    pool = createMockPool({
      SELECT_FOR_UPDATE: { rows: [{ id: 'rec1', version: 5, created_by: 'user1' }] },
    })
    const service = new RecordWriteService(pool, eventBus as any, helpers)

    const changesByRecord = new Map([
      ['rec1', [{ fieldId: 'fld_name', value: 'Alice', expectedVersion: 3 }]],
    ])
    const input = buildTestInput({ changesByRecord })

    await expect(service.patchRecords(input)).rejects.toThrow(VersionConflictError)
    await expect(service.patchRecords(input)).rejects.toMatchObject({
      serverVersion: 5,
      recordId: 'rec1',
    })
  })

  it('should throw RecordNotFoundError when record does not exist', async () => {
    pool = createMockPool({
      SELECT_FOR_UPDATE: { rows: [] },
    })
    const service = new RecordWriteService(pool, eventBus as any, helpers)
    const input = buildTestInput()

    await expect(service.patchRecords(input)).rejects.toThrow(RecordNotFoundError)
  })

  it('should handle link field mutations by validating targets exist', async () => {
    const linkHelpers = createMockHelpers({
      normalizeLinkIds: () => ['foreign_rec1'],
      parseLinkFieldConfig: () => ({ foreignSheetId: 'sheet2', limitSingleRecord: false }),
    })

    const linkField: UniverMetaField = {
      id: 'fld_link',
      name: 'Related',
      type: 'link',
      order: 2,
      property: { foreignSheetId: 'sheet2' },
    }

    const linkPool = createMockPool({
      SELECT_FOR_UPDATE: { rows: [{ id: 'rec1', version: 1, created_by: 'user1' }] },
      UPDATE: { rows: [{ version: 2 }] },
      SELECT_LINK_TARGETS: { rows: [{ id: 'foreign_rec1' }] },
    })

    const fields = [...buildTestFields(), linkField]
    const fieldById = new Map<string, FieldMutationGuard>([
      ...buildTestFields().map((f) => [f.id, { type: f.type, readOnly: false, hidden: false }] as const),
      ['fld_link', { type: 'link' as const, readOnly: false, hidden: false, link: { foreignSheetId: 'sheet2', limitSingleRecord: false } }],
    ])

    const changesByRecord = new Map([
      ['rec1', [{ fieldId: 'fld_link', value: ['foreign_rec1'] }]],
    ])

    const input = buildTestInput({
      fields,
      visiblePropertyFields: fields,
      visiblePropertyFieldIds: new Set(fields.map((f) => f.id)),
      fieldById,
      changesByRecord,
    })

    const service = new RecordWriteService(linkPool, eventBus as any, linkHelpers)
    const result = await service.patchRecords(input)

    expect(result.updated).toHaveLength(1)
  })

  it.each(['rest', 'restore'] as const)('checks retained link values only on snapshot restore (source=%s)', async source => {
    const mode = await import('../../src/org/multi-org-mode')
    const strict = vi.spyOn(mode, 'isMultiOrgStrict').mockReturnValue(true)
    const tx = vi.fn(async (sql: string, params?: unknown[]) => {
      if (sql.includes('FROM meta_records') && sql.includes('FOR UPDATE')) {
        return { rows: [{ id: 'rec1', version: 1, data: { fld_name: 'Before', link: ['other'] }, created_by: 'user1' }] }
      }
      if (sql.includes('FROM meta_fields') && sql.includes('property')) {
        const ids = params?.[1] as string[]
        return { rows: ids.includes('link') ? [{ id: 'link', type: '\tLink\n', property: { foreignSheetId: 'sheet1' } }] : [] }
      }
      if (sql.includes('FROM meta_records') && sql.includes('sheet_id FROM')) {
        return { rows: [{ id: 'other', sheet_id: 'sheet2' }] }
      }
      return pool.query(sql, params)
    })
    pool.transaction = handler => handler({ query: tx })
    const service = new RecordWriteService(pool, eventBus as unknown as ConstructorParameters<typeof RecordWriteService>[1], helpers)
    try {
      const result = service.patchRecords(buildTestInput({ source }))
      if (source === 'restore') {
        await expect(result).rejects.toMatchObject({ code: 'CROSS_ORG_REFERENCE' })
        expect(tx.mock.calls.some(([sql]) => sql.includes('UPDATE meta_records'))).toBe(false)
      } else {
        await expect(result).resolves.toMatchObject({ updated: [{ recordId: 'rec1' }] })
        expect(tx.mock.calls.some(([sql]) => sql.includes('sheet_id FROM meta_records') || sql.includes('b.org_id ='))).toBe(false)
      }
    } finally {
      strict.mockRestore()
    }
  })

  it.each([false, true])('checks distinct link sheets once after validating the batch (field removed=%s)', async (removed) => {
    const mode = await import('../../src/org/multi-org-mode')
    const strict = vi.spyOn(mode, 'isMultiOrgStrict').mockReturnValue(true)
    const tx = vi.fn(async (sql: string, params?: unknown[]) => {
      if (sql.includes('FROM meta_fields') && sql.includes('property')) {
        if (removed) return { rows: [] }
        return { rows: [{ id: 'a', type: 'link', property: { foreignSheetId: 'sheet2' } }, { id: 'b', type: 'link', property: { datasheetId: 'sheet3' } }] }
      }
      if (sql.includes('SELECT id FROM meta_records WHERE sheet_id')) return { rows: [{ id: params?.[0] }] }
      if (sql.includes('SELECT id, sheet_id FROM meta_records')) return { rows: [{ id: 'sheet2', sheet_id: 'sheet2' }, { id: 'sheet3', sheet_id: 'sheet3' }] }
      return pool.query(sql, params)
    })
    pool.transaction = handler => handler({ query: tx })
    const fieldById = new Map<string, FieldMutationGuard>()
    for (const [id, foreignSheetId] of [['a', 'sheet2'], ['b', 'sheet3']] as const) {
      fieldById.set(id, { type: 'link', link: { foreignSheetId, limitSingleRecord: false }, readOnly: false, hidden: false })
    }
    const changesByRecord = new Map([
      ['r1', [{ fieldId: 'a', value: ['sheet2'] }]],
      ['r2', [{ fieldId: 'a', value: ['sheet2'] }, { fieldId: 'b', value: ['sheet3'] }]],
    ])
    const service = new RecordWriteService(pool, eventBus as unknown as ConstructorParameters<typeof RecordWriteService>[1], helpers)
    try {
      const access = { ...buildTestInput().access, authenticatedTenantId: 'org-a' }
      await expect(service.patchRecords(buildTestInput({ fieldById, changesByRecord, access })))
        .rejects.toMatchObject({ code: 'CROSS_ORG_REFERENCE' })
      const checks = tx.mock.calls.filter(([sql]) => sql.startsWith('SELECT s.id FROM meta_sheets'))
      expect(checks.map(([, params]) => params)).toEqual(removed ? [] : [[['sheet2', 'sheet3'], 'sheet1']])
      const lookups = tx.mock.calls.filter(([sql]) => sql.startsWith('SELECT id FROM meta_records WHERE sheet_id'))
      expect(lookups.map(([, params]) => params?.[2])).toEqual(['org-a', 'org-a', 'org-a'])
      expect(tx.mock.calls.some(([sql]) => sql.includes('UPDATE meta_records'))).toBe(false)
    } finally {
      strict.mockRestore()
    }
  })

  it('should throw RecordValidationError when linked records are missing', async () => {
    const linkHelpers = createMockHelpers({
      normalizeLinkIds: () => ['missing_rec'],
    })

    const linkPool = createMockPool({
      SELECT_FOR_UPDATE: { rows: [{ id: 'rec1', version: 1, created_by: 'user1' }] },
      SELECT_LINK_TARGETS: { rows: [] },
    })

    const fieldById = new Map([
      ['fld_link', { type: 'link' as const, readOnly: false, hidden: false, link: { foreignSheetId: 'sheet2', limitSingleRecord: false } }],
    ])

    const changesByRecord = new Map([
      ['rec1', [{ fieldId: 'fld_link', value: ['missing_rec'] }]],
    ])

    const input = buildTestInput({
      fieldById: fieldById as any,
      changesByRecord,
    })

    const service = new RecordWriteService(linkPool, eventBus as any, linkHelpers)
    await expect(service.patchRecords(input)).rejects.toThrow(RecordValidationError)
  })

  it('rejects hierarchy parent link updates that would create a cycle', async () => {
    const linkHelpers = createMockHelpers({
      normalizeLinkIds: (value) => (Array.isArray(value) ? value.map(String) : []),
      parseLinkFieldConfig: () => ({ foreignSheetId: 'sheet1', limitSingleRecord: true }),
    })
    const linkPool = createMockPool({
      SELECT_FOR_UPDATE: { rows: [{ id: 'rec_root', version: 1, data: { fld_title: 'Root' }, created_by: 'user1' }] },
      SELECT_LINK_TARGETS: { rows: [{ id: 'rec_child' }] },
      SELECT_HIERARCHY_VIEWS: { rows: [{ id: 'view_hierarchy', config: { parentFieldId: 'fld_parent' } }] },
      SELECT_HIERARCHY_PARENT_RECORD: { rows: [{ data: { fld_parent: ['rec_root'] } }] },
    })
    const fields: UniverMetaField[] = [
      { id: 'fld_title', name: 'Title', type: 'string', order: 0 },
      { id: 'fld_parent', name: 'Parent', type: 'link', order: 1, property: { foreignSheetId: 'sheet1', limitSingleRecord: true } },
    ]
    const fieldById = new Map([
      ['fld_title', { type: 'string' as const, readOnly: false, hidden: false }],
      ['fld_parent', { type: 'link' as const, readOnly: false, hidden: false, link: { foreignSheetId: 'sheet1', limitSingleRecord: true } }],
    ])
    const input = buildTestInput({
      sheetId: 'sheet1',
      fields,
      visiblePropertyFields: fields,
      visiblePropertyFieldIds: new Set(fields.map((field) => field.id)),
      fieldById: fieldById as any,
      changesByRecord: new Map([
        ['rec_root', [{ fieldId: 'fld_parent', value: ['rec_child'] }]],
      ]),
    })
    const service = new RecordWriteService(linkPool, eventBus as any, linkHelpers)

    await expect(service.patchRecords(input)).rejects.toThrow(RecordValidationError)
    await expect(service.patchRecords(input)).rejects.toMatchObject({ code: 'HIERARCHY_CYCLE' })
    expect(linkPool.query).not.toHaveBeenCalledWith(expect.stringContaining('UPDATE meta_records'), expect.anything())
  })

  it('uses the first link field as the server-side hierarchy parent fallback', async () => {
    const linkHelpers = createMockHelpers({
      normalizeLinkIds: (value) => (Array.isArray(value) ? value.map(String) : []),
      parseLinkFieldConfig: () => ({ foreignSheetId: 'sheet1', limitSingleRecord: true }),
    })
    const linkPool = createMockPool({
      SELECT_FOR_UPDATE: { rows: [{ id: 'rec_root', version: 1, data: { fld_title: 'Root' }, created_by: 'user1' }] },
      SELECT_LINK_TARGETS: { rows: [{ id: 'rec_child' }] },
      SELECT_HIERARCHY_VIEWS: { rows: [{ id: 'view_hierarchy', config: {} }] },
      SELECT_HIERARCHY_PARENT_RECORD: { rows: [{ data: { fld_parent: ['rec_root'] } }] },
    })
    const fields: UniverMetaField[] = [
      { id: 'fld_title', name: 'Title', type: 'string', order: 0 },
      { id: 'fld_parent', name: 'Parent', type: 'link', order: 1, property: { foreignSheetId: 'sheet1', limitSingleRecord: true } },
      { id: 'fld_related', name: 'Related', type: 'link', order: 2, property: { foreignSheetId: 'sheet1' } },
    ]
    const fieldById = new Map([
      ['fld_title', { type: 'string' as const, readOnly: false, hidden: false }],
      ['fld_parent', { type: 'link' as const, readOnly: false, hidden: false, link: { foreignSheetId: 'sheet1', limitSingleRecord: true } }],
      ['fld_related', { type: 'link' as const, readOnly: false, hidden: false, link: { foreignSheetId: 'sheet1', limitSingleRecord: false } }],
    ])
    const input = buildTestInput({
      sheetId: 'sheet1',
      fields,
      visiblePropertyFields: fields,
      visiblePropertyFieldIds: new Set(fields.map((field) => field.id)),
      fieldById: fieldById as any,
      changesByRecord: new Map([
        ['rec_root', [{ fieldId: 'fld_parent', value: ['rec_child'] }]],
      ]),
    })
    const service = new RecordWriteService(linkPool, eventBus as any, linkHelpers)

    await expect(service.patchRecords(input)).rejects.toMatchObject({ code: 'HIERARCHY_CYCLE' })
  })

  it('should trigger computed field recalculation when lookup/rollup fields exist', async () => {
    const fieldsWithLookup: UniverMetaField[] = [
      { id: 'fld_name', name: 'Name', type: 'string', order: 0 },
      { id: 'fld_lookup', name: 'Lookup', type: 'lookup', order: 1, property: {} },
    ]

    const lookupPool = createMockPool({
      SELECT_FOR_UPDATE: { rows: [{ id: 'rec1', version: 1, created_by: 'user1' }] },
      UPDATE: { rows: [{ version: 2 }] },
      SELECT_UPDATED: { rows: [{ id: 'rec1', version: 2, data: { fld_name: 'Alice' } }] },
    })

    const input = buildTestInput({
      fields: fieldsWithLookup,
      visiblePropertyFields: fieldsWithLookup,
      visiblePropertyFieldIds: new Set(fieldsWithLookup.map((f) => f.id)),
    })

    const service = new RecordWriteService(lookupPool, eventBus as any, helpers)
    await service.patchRecords(input)

    expect(helpers.applyLookupRollup).toHaveBeenCalled()
  })

  it('should not emit events when no records are updated', async () => {
    // A record whose change list is empty applies nothing (applied === 0), so no
    // update is recorded and neither realtime nor eventBus fire. (Previously this
    // leaned on the formula write-loop skip; formula is now rejected up-front in
    // validateChanges, so an empty change list is the clean "no-op" scenario.)
    const changesByRecord = new Map<string, Array<{ fieldId: string; value: unknown }>>([
      ['rec1', []],
    ])
    const input = buildTestInput({ changesByRecord })
    const service = new RecordWriteService(pool, eventBus as any, helpers)
    const result = await service.patchRecords(input)

    expect(result.updated).toHaveLength(0)
    expect(eventBus.emit).not.toHaveBeenCalled()
    expect(mockPublish).not.toHaveBeenCalled()
  })

  it('should throw RecordValidationError when record editing is not allowed', async () => {
    const restrictedHelpers = createMockHelpers({
      ensureRecordWriteAllowed: () => false,
    })

    const service = new RecordWriteService(pool, eventBus as any, restrictedHelpers)
    const input = buildTestInput()

    await expect(service.patchRecords(input)).rejects.toThrow(RecordValidationError)
  })

  // -----------------------------------------------------------------------
  // validateChanges — field writability and value constraint tests
  // -----------------------------------------------------------------------

  describe('validateChanges', () => {
    it('rejects multiple expectedVersion values for same record', async () => {
      const service = new RecordWriteService(pool, eventBus as any, helpers)
      const changesByRecord = new Map([
        ['rec1', [
          { fieldId: 'fld1', value: 'a', expectedVersion: 1 },
          { fieldId: 'fld2', value: 'b', expectedVersion: 2 },
        ]],
      ])
      const fieldById = new Map([
        ['fld1', { type: 'string' as const, readOnly: false, hidden: false }],
        ['fld2', { type: 'string' as const, readOnly: false, hidden: false }],
      ])

      await expect(service.validateChanges({ sheetId: 's1', changesByRecord, fieldById }))
        .rejects.toThrow(RecordValidationError)
      await expect(service.validateChanges({ sheetId: 's1', changesByRecord, fieldById }))
        .rejects.toThrow(/Multiple expectedVersion/)
    })

    it('rejects unknown fieldId', async () => {
      const service = new RecordWriteService(pool, eventBus as any, helpers)
      const changesByRecord = new Map([
        ['rec1', [{ fieldId: 'nonexistent', value: 'x' }]],
      ])
      const fieldById = new Map<string, any>()

      await expect(service.validateChanges({ sheetId: 's1', changesByRecord, fieldById }))
        .rejects.toThrow(RecordValidationError)
      await expect(service.validateChanges({ sheetId: 's1', changesByRecord, fieldById }))
        .rejects.toThrow(/Unknown fieldId/)
    })

    it('rejects hidden field', async () => {
      const service = new RecordWriteService(pool, eventBus as any, helpers)
      const changesByRecord = new Map([
        ['rec1', [{ fieldId: 'fld1', value: 'x' }]],
      ])
      const fieldById = new Map([
        ['fld1', { type: 'string' as const, readOnly: false, hidden: true }],
      ])

      const validation = service.validateChanges({ sheetId: 's1', changesByRecord, fieldById })
      await expect(validation).rejects.toThrow(RecordFieldForbiddenError)
      await expect(validation).rejects.toMatchObject({
        code: 'FIELD_HIDDEN',
        fieldId: 'fld1',
        message: 'Field is hidden: fld1',
      })
    })

    it('rejects readOnly field', async () => {
      const service = new RecordWriteService(pool, eventBus as any, helpers)
      const changesByRecord = new Map([
        ['rec1', [{ fieldId: 'fld1', value: 'x' }]],
      ])
      const fieldById = new Map([
        ['fld1', { type: 'string' as const, readOnly: true, hidden: false }],
      ])

      await expect(service.validateChanges({ sheetId: 's1', changesByRecord, fieldById }))
        .rejects.toThrow(RecordFieldForbiddenError)
    })

    it('rejects computed + non-data fields (formula/lookup/rollup/button)', async () => {
      const service = new RecordWriteService(pool, eventBus as any, helpers)
      // button (B1) is value-less / click-only — joins the non-data write-rejection class.
      for (const type of ['formula', 'lookup', 'rollup', 'button'] as const) {
        const changesByRecord = new Map([
          ['rec1', [{ fieldId: 'fld1', value: 'x' }]],
        ])
        const fieldById = new Map([
          ['fld1', { type, readOnly: false, hidden: false }],
        ])

        await expect(service.validateChanges({ sheetId: 's1', changesByRecord, fieldById }))
          .rejects.toThrow(RecordFieldForbiddenError)
      }
    })

    it('rejects invalid select option', async () => {
      const service = new RecordWriteService(pool, eventBus as any, helpers)
      const changesByRecord = new Map([
        ['rec1', [{ fieldId: 'fld1', value: 'invalid' }]],
      ])
      const fieldById = new Map([
        ['fld1', { type: 'select' as const, readOnly: false, hidden: false, options: ['a', 'b'] }],
      ])

      await expect(service.validateChanges({ sheetId: 's1', changesByRecord, fieldById }))
        .rejects.toThrow(RecordValidationError)
      await expect(service.validateChanges({ sheetId: 's1', changesByRecord, fieldById }))
        .rejects.toThrow(/Invalid select option/)
    })

    it('rejects scalar or invalid multiSelect options', async () => {
      const service = new RecordWriteService(pool, eventBus as any, helpers)
      const fieldById = new Map([
        ['fld_tags', { type: 'multiSelect' as const, readOnly: false, hidden: false, options: ['a', 'b'] }],
      ])

      await expect(service.validateChanges({
        sheetId: 's1',
        changesByRecord: new Map([['rec1', [{ fieldId: 'fld_tags', value: 'a' }]]]),
        fieldById,
      })).rejects.toThrow(/must be an array/)

      await expect(service.validateChanges({
        sheetId: 's1',
        changesByRecord: new Map([['rec1', [{ fieldId: 'fld_tags', value: ['x'] }]]]),
        fieldById,
      })).rejects.toThrow(/Invalid multi-select option/)
    })

    it('passes valid multiSelect array changes', async () => {
      const service = new RecordWriteService(pool, eventBus as any, helpers)
      const fieldById = new Map([
        ['fld_tags', { type: 'multiSelect' as const, readOnly: false, hidden: false, options: ['a', 'b'] }],
      ])

      await expect(service.validateChanges({
        sheetId: 's1',
        changesByRecord: new Map([['rec1', [{ fieldId: 'fld_tags', value: ['a', 'b'] }]]]),
        fieldById,
      })).resolves.not.toThrow()
    })

    it('rejects link field with multiple records when limitSingleRecord', async () => {
      const service = new RecordWriteService(pool, eventBus as any, helpers)
      const changesByRecord = new Map([
        ['rec1', [{ fieldId: 'fld1', value: ['r1', 'r2'] }]],
      ])
      const fieldById = new Map([
        ['fld1', { type: 'link' as const, readOnly: false, hidden: false, link: { foreignSheetId: 's2', limitSingleRecord: true } }],
      ])

      await expect(service.validateChanges({ sheetId: 's1', changesByRecord, fieldById }))
        .rejects.toThrow(RecordValidationError)
      await expect(service.validateChanges({ sheetId: 's1', changesByRecord, fieldById }))
        .rejects.toThrow(/single record/)
    })

    it('passes valid changes', async () => {
      const service = new RecordWriteService(pool, eventBus as any, helpers)
      const changesByRecord = new Map([
        ['rec1', [
          { fieldId: 'fld1', value: 'hello', expectedVersion: 1 },
          { fieldId: 'fld2', value: 42, expectedVersion: 1 },
        ]],
      ])
      const fieldById = new Map([
        ['fld1', { type: 'string' as const, readOnly: false, hidden: false }],
        ['fld2', { type: 'number' as const, readOnly: false, hidden: false }],
      ])

      await expect(service.validateChanges({ sheetId: 's1', changesByRecord, fieldById }))
        .resolves.not.toThrow()
    })

    it('rejects non-string longText values during preflight validation', async () => {
      const service = new RecordWriteService(pool, eventBus as any, helpers)
      const changesByRecord = new Map([
        ['rec1', [{ fieldId: 'fld_notes', value: { text: 'line' } }]],
      ])
      const fieldById = new Map([
        ['fld_notes', { type: 'longText' as const, readOnly: false, hidden: false }],
      ])

      await expect(service.validateChanges({ sheetId: 's1', changesByRecord, fieldById }))
        .rejects.toThrow(/Long text value must be a string/)
    })
  })

  // -------------------------------------------------------------------------
  // Post-commit wiring (REST → Yjs consistency hook)
  // -------------------------------------------------------------------------
  //
  // These tests prove that `patchRecords` correctly drives the injected
  // invalidator so Yjs snapshots are dropped after REST commits. The
  // isolated `yjs-rest-invalidation.test.ts` covers what `invalidateDocs`
  // actually does; this block proves the HOOK fires at all and respects
  // the `source` field that prevents bridge-originated writes from
  // destroying the live Y.Doc they just read from.
  //
  describe('post-commit hooks', () => {
    it('calls the Yjs invalidation hook with committed record IDs on a default (source unset) patch', async () => {
      const invalidator = vi.fn().mockResolvedValue(undefined)
      const service = new RecordWriteService(pool, eventBus as any, helpers, [
        createYjsInvalidationPostCommitHook(invalidator),
      ])

      await service.patchRecords(buildTestInput())

      expect(invalidator).toHaveBeenCalledTimes(1)
      expect(invalidator).toHaveBeenCalledWith(['rec1'], [{ recordId: 'rec1', incarnation: null, retired: true }])
    })

    it('invalidates before realtime broadcast and eventBus notification', async () => {
      const invalidator = vi.fn().mockResolvedValue(undefined)
      const service = new RecordWriteService(pool, eventBus as any, helpers, [
        createYjsInvalidationPostCommitHook(invalidator),
      ])

      await service.patchRecords(buildTestInput())

      expect(invalidator).toHaveBeenCalledOnce()
      expect(mockPublish).toHaveBeenCalledOnce()
      expect(eventBus.emit).toHaveBeenCalledOnce()
      expect(invalidator.mock.invocationCallOrder[0]).toBeLessThan(mockPublish.mock.invocationCallOrder[0])
      expect(invalidator.mock.invocationCallOrder[0]).toBeLessThan(eventBus.emit.mock.invocationCallOrder[0])
    })

    it('runs post-commit hooks before post-transaction recompute helpers', async () => {
      const invalidator = vi.fn().mockResolvedValue(undefined)
      const service = new RecordWriteService(pool, eventBus as any, helpers, [
        createYjsInvalidationPostCommitHook(invalidator),
      ])

      await service.patchRecords(buildTestInput())

      expect(invalidator).toHaveBeenCalledOnce()
      expect(helpers.computeDependentLookupRollupRecords).toHaveBeenCalledOnce()
      // A-full plumbing (design #2410): the helper receives the edited (source) sheet and the
      // PATCH-level changed field ids so it can gate related-formula recompute.
      expect(helpers.computeDependentLookupRollupRecords).toHaveBeenCalledWith(
        expect.any(Function),
        'sheet1',
        ['rec1'],
        ['fld_name'],
      )
      expect(invalidator.mock.invocationCallOrder[0]).toBeLessThan(
        vi.mocked(helpers.computeDependentLookupRollupRecords).mock.invocationCallOrder[0],
      )
    })

    it('runs post-commit hooks even when later recompute helpers fail', async () => {
      const invalidator = vi.fn().mockResolvedValue(undefined)
      helpers.computeDependentLookupRollupRecords = vi.fn().mockRejectedValue(new Error('recompute failed'))
      const service = new RecordWriteService(pool, eventBus as any, helpers, [
        createYjsInvalidationPostCommitHook(invalidator),
      ])

      await expect(service.patchRecords(buildTestInput())).rejects.toThrow('recompute failed')

      expect(invalidator).toHaveBeenCalledOnce()
    })

    it("calls the invalidator when source === 'rest' (explicit)", async () => {
      const invalidator = vi.fn().mockResolvedValue(undefined)
      const service = new RecordWriteService(pool, eventBus as any, helpers, [
        createYjsInvalidationPostCommitHook(invalidator),
      ])

      await service.patchRecords(buildTestInput({ source: 'rest' }))

      expect(invalidator).toHaveBeenCalledWith(['rec1'], [{ recordId: 'rec1', incarnation: null, retired: true }])
    })

    it("does NOT call the invalidator when source === 'yjs-bridge'", async () => {
      const invalidator = vi.fn().mockResolvedValue(undefined)
      const service = new RecordWriteService(pool, eventBus as any, helpers, [
        createYjsInvalidationPostCommitHook(invalidator),
      ])

      // The bridge's own writes must not invalidate the Y.Doc they were
      // derived from — that would tear out a live editor mid-session and
      // re-seed from DB that hasn't yet caught up to the bridge's commit.
      await service.patchRecords(buildTestInput({ source: 'yjs-bridge' }))

      expect(invalidator).not.toHaveBeenCalled()
    })

    it('does not fail the REST patch when the invalidator throws', async () => {
      const invalidator = vi.fn().mockRejectedValue(new Error('purge failed'))
      const service = new RecordWriteService(pool, eventBus as any, helpers, [
        createYjsInvalidationPostCommitHook(invalidator),
      ])

      const result = await service.patchRecords(buildTestInput())

      expect(result.updated).toHaveLength(1)
      expect(invalidator).toHaveBeenCalledOnce()
    })

    it('setPostCommitHooks replaces the callable post-construction', async () => {
      const service = new RecordWriteService(pool, eventBus as any, helpers)
      const first = vi.fn().mockResolvedValue(undefined)
      service.setPostCommitHooks([createYjsInvalidationPostCommitHook(first)])

      await service.patchRecords(buildTestInput())
      expect(first).toHaveBeenCalledTimes(1)

      // Replace with empty hooks → no-op, no throw.
      service.setPostCommitHooks([])
      await service.patchRecords(buildTestInput())
      expect(first).toHaveBeenCalledTimes(1) // still 1, no new call
    })

    it('passes every committed record ID (multi-record patch)', async () => {
      const invalidator = vi.fn().mockResolvedValue(undefined)
      const service = new RecordWriteService(pool, eventBus as any, helpers, [
        createYjsInvalidationPostCommitHook(invalidator),
      ])

      // Two records in the same patch. The mock pool returns version=2
      // for any UPDATE regardless of recordId, so both commit.
      const changesByRecord = new Map<string, Array<{ fieldId: string; value: unknown }>>([
        ['rec1', [{ fieldId: 'fld_name', value: 'Alice' }]],
        ['rec2', [{ fieldId: 'fld_name', value: 'Bob' }]],
      ])

      await service.patchRecords(buildTestInput({ changesByRecord }))

      expect(invalidator).toHaveBeenCalledTimes(1)
      const args = invalidator.mock.calls[0][0] as string[]
      expect(args.sort()).toEqual(['rec1', 'rec2'])
    })

    it('keeps running later hooks when an earlier hook throws', async () => {
      const failing = vi.fn().mockRejectedValue(new Error('hook failed'))
      const succeeding = vi.fn().mockResolvedValue(undefined)
      const service = new RecordWriteService(pool, eventBus as any, helpers, [failing, succeeding])

      const result = await service.patchRecords(buildTestInput())

      expect(result.updated).toHaveLength(1)
      expect(failing).toHaveBeenCalledOnce()
      expect(succeeding).toHaveBeenCalledOnce()
    })
  })

  // -------------------------------------------------------------------------
  // FOL-1 — related-record downstream invalidation
  // (followups design 2026-06-10 §2: realtime fan-out + Yjs read-side)
  // -------------------------------------------------------------------------
  describe('FOL-1 related-record downstream invalidation', () => {
    // Helper return shape per FOL-1: per-record UNMASKED `affectedFieldIds` metadata
    // (affected lookup/rollup + actually-recomputed formula ids). Records with an empty
    // affected set are echo-only — linked but untouched by this edit.
    const relatedHelperResult = [
      { sheetId: 'sheet2', recordId: 'rel_a', data: { fld_lu: [7] }, affectedFieldIds: ['fld_lu', 'fld_f'] },
      { sheetId: 'sheet2', recordId: 'rel_b', data: { fld_lu: [] }, affectedFieldIds: [] },
      { sheetId: 'sheet1', recordId: 'rel_self', data: { fld_self_lu: [7] }, affectedFieldIds: ['fld_self_lu'] },
      { sheetId: 'sheet3', recordId: 'rel_echo_only', data: { fld_other: null }, affectedFieldIds: [] },
    ]

    it('publishes one invalidation event per AFFECTED related sheet — affected gate, not echo presence', async () => {
      helpers = createMockHelpers({
        computeDependentLookupRollupRecords: vi.fn().mockResolvedValue(relatedHelperResult),
      })
      const service = new RecordWriteService(pool, eventBus as any, helpers)

      await service.patchRecords(buildTestInput())

      const payloads = mockPublish.mock.calls.map((call) => call[0] as Record<string, unknown>)
      // Main + sheet2 fan-out + same-sheet (self-link) fan-out; sheet3 has no affected
      // record → ZERO events for it despite its echo entry.
      expect(payloads).toHaveLength(3)
      expect(payloads.filter((p) => p.spreadsheetId === 'sheet3')).toHaveLength(0)

      // Main publish unchanged (R5 pin): still carries actorId + the recordPatches arg
      // (stripped by the publisher before broadcast).
      expect(payloads[0]).toMatchObject({
        spreadsheetId: 'sheet1',
        actorId: 'user1',
        kind: 'record-updated',
        recordIds: ['rec1'],
      })
      expect(payloads[0]).toHaveProperty('recordPatches')

      // Cross-sheet fan-out: affected record only (rel_b excluded), UNMASKED affected ids,
      // NO actorId key, NO recordPatches key — exact equality locks the whole call shape.
      const sheet2Payload = payloads.find((p) => p.spreadsheetId === 'sheet2')
      expect(sheet2Payload).toEqual({
        spreadsheetId: 'sheet2',
        source: 'multitable',
        kind: 'record-updated',
        recordIds: ['rel_a'],
        fieldIds: ['fld_lu', 'fld_f'],
      })

      // Same-sheet self-link fan-out: a SECOND sheet1 event, WITH actorId (the editor's
      // tab already merged the response echo — actorId prevents a redundant self-GET).
      const selfPayload = payloads.find((p) => p.spreadsheetId === 'sheet1' && p !== payloads[0])
      expect(selfPayload).toEqual({
        spreadsheetId: 'sheet1',
        actorId: 'user1',
        source: 'multitable',
        kind: 'record-updated',
        recordIds: ['rel_self'],
        fieldIds: ['fld_self_lu'],
      })
    })

    it('a REST patch retires the edited record and leaves derived documents open', async () => {
      const invalidator = vi.fn().mockResolvedValue(undefined)
      // buildTestInput() deliberately leaves `source` undefined — production-faithful: the REST
      // PATCH route passes no source, and the hook gate skips only on source === 'yjs-bridge'.
      helpers = createMockHelpers({
        computeDependentLookupRollupRecords: vi.fn().mockResolvedValue(relatedHelperResult),
      })
      const service = new RecordWriteService(pool, eventBus as any, helpers, [
        createYjsInvalidationPostCommitHook(invalidator),
      ])

      await service.patchRecords(buildTestInput())

      const invalidated = invalidator.mock.calls.map((call) => call[0] as string[])
      expect(invalidated).toEqual([['rec1']])
    })

    it('R7: yjs-bridge source never reaches the invalidator — neither source nor related ids', async () => {
      const invalidator = vi.fn().mockResolvedValue(undefined)
      helpers = createMockHelpers({
        computeDependentLookupRollupRecords: vi.fn().mockResolvedValue(relatedHelperResult),
      })
      const service = new RecordWriteService(pool, eventBus as any, helpers, [
        createYjsInvalidationPostCommitHook(invalidator),
      ])

      await service.patchRecords(buildTestInput({ source: 'yjs-bridge' }))

      expect(invalidator).not.toHaveBeenCalled()
    })

    it('R6: yjs-bridge stub path (helper → []) — zero fan-out, zero related Yjs invalidation', async () => {
      const invalidator = vi.fn().mockResolvedValue(undefined)
      // Default mock helper mirrors the index.ts bridge stub: async () => [].
      const service = new RecordWriteService(pool, eventBus as any, helpers, [
        createYjsInvalidationPostCommitHook(invalidator),
      ])

      await service.patchRecords(buildTestInput({ source: 'yjs-bridge' }))

      expect(mockPublish).toHaveBeenCalledTimes(1) // main publish only
      expect(invalidator).not.toHaveBeenCalled()
    })

    it('keeps the patch + fan-out resilient when a related post-commit hook throws', async () => {
      const invalidator = vi.fn().mockRejectedValue(new Error('purge failed'))
      helpers = createMockHelpers({
        computeDependentLookupRollupRecords: vi.fn().mockResolvedValue(relatedHelperResult),
      })
      const service = new RecordWriteService(pool, eventBus as any, helpers, [
        createYjsInvalidationPostCommitHook(invalidator),
      ])

      const result = await service.patchRecords(buildTestInput())

      expect(result.updated).toHaveLength(1)
      expect(mockPublish.mock.calls.length).toBe(3) // main + 2 fan-out events still publish
    })

    it('strips the fan-out metadata from the HTTP relatedRecords echo', async () => {
      helpers = createMockHelpers({
        computeDependentLookupRollupRecords: vi.fn().mockResolvedValue(relatedHelperResult),
      })
      const service = new RecordWriteService(pool, eventBus as any, helpers)

      const result = await service.patchRecords(buildTestInput())

      // Cross-sheet echo keeps its exact pre-FOL-1 shape: `affectedFieldIds` is internal
      // fan-out metadata (unmasked ids), never part of the response contract.
      expect(result.relatedRecords).toBeDefined()
      for (const record of result.relatedRecords!) {
        expect(Object.keys(record).sort()).toEqual(['data', 'recordId', 'sheetId'])
      }
    })
  })

  // -----------------------------------------------------------------------
  // A write made from a realtime record document
  // -----------------------------------------------------------------------
  describe('patchRecords — what a write made from a realtime record document does inside the transaction', () => {
    const statements = (pool: ConnectionPool): string[] => (pool.query as ReturnType<typeof vi.fn>).mock.calls.map((call) => String(call[0]))
    const firstIndex = (all: string[], part: string): number => all.findIndex((sql) => sql.includes(part))

    it('runs a standalone pre-write guard in the transaction and commits the record', async () => {
      const pool = createMockPool()
      const transactionQuery = vi.fn(pool.query)
      const events: string[] = []
      pool.transaction = async (run) => {
        events.push('begin')
        const result = await run({ query: transactionQuery })
        events.push('commit')
        return result
      }
      const service = new RecordWriteService(pool, createMockEventBus() as any, createMockHelpers())
      const guard = vi.fn(async () => { events.push('guard') })
      const result = await service.patchRecords(buildTestInput({ preWriteGuard: guard }))
      expect(guard).toHaveBeenCalledWith(transactionQuery)
      expect(events).toEqual(['begin', 'guard', 'commit'])
      expect(result.updated).toHaveLength(1)
    })

    it('rejects combining a pre-write guard and a document write before starting a transaction', async () => {
      const pool = createMockPool()
      const service = new RecordWriteService(pool, createMockEventBus() as any, createMockHelpers())
      const guard = vi.fn()
      const beforeRecordLocks = vi.fn()
      await expect(service.patchRecords(buildTestInput({
        preWriteGuard: guard, documentWrite: { beforeRecordLocks },
      }))).rejects.toThrow('Cannot combine preWriteGuard and documentWrite')
      expect(pool.transaction).not.toHaveBeenCalled()
      expect(pool.query).not.toHaveBeenCalled()
      expect(guard).not.toHaveBeenCalled()
      expect(beforeRecordLocks).not.toHaveBeenCalled()
    })

    it('runs once, on the query of the transaction, before any record row is locked', async () => {
      const pool = createMockPool()
      const seen: Array<{ lockedBefore: boolean; sameQuery: boolean }> = []
      const service = new RecordWriteService(pool, createMockEventBus() as any, createMockHelpers())
      await service.patchRecords(buildTestInput({
        documentWrite: {
          beforeRecordLocks: async (query) => {
            seen.push({ lockedBefore: firstIndex(statements(pool), 'FOR UPDATE') !== -1, sameQuery: query === pool.query })
            await query('SELECT 1 AS the_hold_of_the_document')
          },
        },
      }))
      expect(seen).toEqual([{ lockedBefore: false, sameQuery: true }])
      const all = statements(pool)
      const hold = firstIndex(all, 'the_hold_of_the_document')
      expect(hold).toBeGreaterThan(-1)
      expect(hold).toBeLessThan(firstIndex(all, 'FROM meta_records WHERE sheet_id = $1 AND id = $2 FOR UPDATE'))
      expect(hold).toBeLessThan(firstIndex(all, 'UPDATE meta_records'))
    })

    it('a throw gives the whole write up: no record row is locked, nothing is written, nothing is published', async () => {
      const pool = createMockPool()
      const eventBus = createMockEventBus()
      const hook = vi.fn()
      const service = new RecordWriteService(pool, eventBus as any, createMockHelpers(), [hook])
      const refusal = new Error('the document is no longer the current one')
      mockPublish.mockClear()
      await expect(service.patchRecords(buildTestInput({
        documentWrite: { beforeRecordLocks: async () => { throw refusal } },
      }))).rejects.toBe(refusal)
      const all = statements(pool)
      expect(all.filter((sql) => sql.includes('FOR UPDATE'))).toEqual([])
      expect(all.filter((sql) => sql.includes('UPDATE meta_records'))).toEqual([])
      expect(all.filter((sql) => sql.includes('INSERT INTO meta_record_revisions'))).toEqual([])
      expect(hook).not.toHaveBeenCalled()
      expect(mockPublish).not.toHaveBeenCalled()
      expect(eventBus.emit).not.toHaveBeenCalled()
    })

    it('commits a queued edit only while its observed document owns the record incarnation', async () => {
      const recordId = 'rec1'
      const incarnation = '11111111-1111-4111-8111-111111111111'
      const world = createMemoryDocumentWorld([[recordId, { incarnation, version: 1, data: { fld_name: 'Before' } }]])
      const store = new MemoryYjsDocumentStore(world)
      const sync = new YjsSyncService(store)
      const steps: string[] = []
      const lockLease = store.lockLease.bind(store)
      const lease = vi.spyOn(store, 'lockLease').mockImplementation(async (held, query) => {
        steps.push('lease')
        await new Promise<void>(resolve => setImmediate(resolve))
        const acquired = await lockLease(held, query)
        steps.push('lease-checked')
        return acquired
      })
      // Keep writes private to the transaction until its callback returns successfully.
      const transaction: ConnectionPool['transaction'] = async handler => {
        const row = structuredClone(world.records.get(recordId)!)
        const transactionQuery: ConnectionPool['query'] = async (sql, params = []) => {
          if (sql.includes('FOR KEY SHARE')) {
            steps.push('identity')
            expect(lease.mock.lastCall?.[1]).toBe(transactionQuery)
            expect(params).toEqual([recordId, incarnation])
            return { rows: params[1] === row.incarnation ? [{}] : [] }
          }
          if (sql.includes('FOR UPDATE')) {
            steps.push('lock')
            expect(params).toEqual(['sheet1', recordId])
            return { rows: [{ id: recordId, data: row.data, version: row.version, locked: false }] }
          }
          if (sql.includes('UPDATE meta_records')) {
            steps.push('update')
            expect(params.slice(1)).toEqual(['sheet1', recordId, 'user1'])
            row.data = Object.assign({}, row.data, JSON.parse(String(params[0])))
            row.version += 1
            return { rows: [{ version: row.version, yjs_incarnation: row.incarnation }] }
          }
          if (sql.includes('INSERT INTO meta_record_revisions')) {
            steps.push('revision')
            return { rows: [], rowCount: 1 }
          }
          throw new Error('Unexpected query in the record write transaction')
        }
        const result = await handler({ query: transactionQuery })
        steps.push('commit')
        world.records.set(recordId, row)
        return result
      }
      const writer = new RecordWriteService({ query: pool.query, transaction }, eventBus as never, helpers)
      const bridge = new YjsRecordBridge(sync, writer, async (id, patch, actorId) => buildTestInput({
        changesByRecord: new Map([[id, Object.entries(patch).map(([fieldId, value]) => ({ fieldId, value }))]]),
        actorId,
        source: 'yjs-bridge',
      }), {}, () => 'user1')
      const refused = vi.fn()
      bridge.setRefusalHandler(refused)
      try {
        const doc = await sync.getOrCreateDoc(recordId)
        const name = doc.getMap('fields').get('fld_name') as Text
        bridge.observe(recordId, doc)
        doc.transact(() => name.insert(name.length, '!'), 'socket1')
        await bridge.drain()

        expect(steps).toEqual(['lease', 'lease-checked', 'identity', 'lock', 'update', 'revision', 'commit'])
        expect(world.records.get(recordId)).toEqual({ incarnation, version: 2, data: { fld_name: 'Before!' } })
        expect(refused).not.toHaveBeenCalled()

        doc.transact(() => name.insert(name.length, '?'), 'socket1')
        const replacement = { incarnation: '22222222-2222-4222-8222-222222222222', version: 2, data: { fld_name: 'Replacement' } }
        world.records.set(recordId, structuredClone(replacement))
        await bridge.drain()

        expect(steps).toEqual(['lease', 'lease-checked', 'identity', 'lock', 'update', 'revision', 'commit', 'lease', 'lease-checked', 'identity'])
        expect(refused.mock.calls).toEqual([[recordId, expect.any(YjsRecordRetiredError), getYjsRecordOwner(doc)]])
        expect(world.records.get(recordId)).toEqual(replacement)
        expect(eventBus.emit).toHaveBeenCalledTimes(1)
      } finally {
        bridge.destroy()
        await sync.destroy()
      }
    })

    it('in the source it stands after the writer fence and before the first row lock of the write transaction', () => {
      const source = readFileSync(join(__dirname, '../../src/multitable/record-write-service.ts'), 'utf8')
        .split('\n').filter((line) => !/^\s*(\/\/|\*|\/\*)/.test(line)).join('\n')
      const transaction = source.indexOf('const { updates, committedOwners, mirrorOwners } = await this.pool.transaction(async ({ query }) => {')
      expect(transaction).toBeGreaterThan(-1)
      const body = source.slice(transaction)
      const fence = body.indexOf('await fenceWriterEntry(query, sheetId')
      const call = body.indexOf('if (input.documentWrite) await input.documentWrite.beforeRecordLocks(query)')
      const rowLock = body.indexOf("FROM meta_records WHERE sheet_id = $1 AND id = $2 FOR UPDATE'")
      expect(fence).toBeGreaterThan(-1)
      expect(call).toBeGreaterThan(fence)
      expect(rowLock).toBeGreaterThan(call)
      expect(source.split('input.documentWrite.beforeRecordLocks(')).toHaveLength(2)
    })
  })

  // -----------------------------------------------------------------------
  // A write made from a realtime record document that finds another version
  // -----------------------------------------------------------------------
  describe('patchRecords — a write made from a realtime record document finds another version than it expects', () => {
    type Scripted = { statements: Array<{ sql: string; params: unknown[] }>; pool: ConnectionPool }
    /** The record is at version 5; the write expects 3. Versions 4 and 5 are what `range` says. */
    function scripted(range: { revisions?: unknown[]; markers?: unknown[]; markerTable?: boolean } = {}, row: Record<string, unknown> = {}): Scripted {
      const base = createMockPool({
        SELECT_FOR_UPDATE: { rows: [{ id: 'rec1', version: 5, data: { fld_name: 'Now', fld_age: 9 }, created_by: 'user1', locked: false, locked_by: null, ...row }] },
        UPDATE: { rows: [{ version: 6 }] },
      })
      const statements: Scripted['statements'] = []
      const query = vi.fn(async (sql: string, params: unknown[] = []) => {
        statements.push({ sql, params })
        if (sql.includes('FROM meta_record_revisions') && sql.includes('version > $3')) return { rows: range.revisions ?? [] }
        if (sql.includes('information_schema.tables') && sql.includes('meta_record_version_markers')) return { rows: range.markerTable === false ? [] : [{ '?column?': 1 }] }
        if (sql.includes('FROM meta_record_version_markers')) return { rows: range.markers ?? [] }
        return (base.query as (sql: string, params?: unknown[]) => Promise<{ rows: unknown[] }>)(sql, params)
      })
      return { statements, pool: { query, transaction: vi.fn(async (handler: (client: { query: typeof query }) => Promise<unknown>) => handler({ query })) } as unknown as ConnectionPool }
    }
    const expecting = (version: number, overrides: Partial<RecordPatchInput> = {}): RecordPatchInput => buildTestInput({
      changesByRecord: new Map([['rec1', [{ fieldId: 'fld_name', value: 'Alice', expectedVersion: version }]]]),
      ...overrides,
    })
    const indexOf = (db: Scripted, part: string): number => db.statements.findIndex((statement) => statement.sql.includes(part))

    // This case runs first in the file among those that read the range: the probe of the marker
    // table remembers a table it has seen, for the life of the module.
    it('the marker table is not there yet: no marker is read, the facts carry none, and the write can still be let through', async () => {
      const db = scripted({ markerTable: false, revisions: [{ version: 4, action: 'update', source: 'automation', changed_field_ids: ['fld_age'] }] })
      const seen: unknown[] = []
      const service = new RecordWriteService(db.pool, createMockEventBus() as any, createMockHelpers())
      const result = await service.patchRecords(expecting(3, {
        documentWrite: { beforeRecordLocks: async () => undefined, onVersionMismatch: (facts) => { seen.push(facts); return 'merge' } },
      }))
      expect(indexOf(db, 'information_schema.tables')).toBeGreaterThan(-1)
      expect(indexOf(db, 'FROM meta_record_version_markers')).toBe(-1)
      expect(seen).toHaveLength(1)
      expect(seen[0]).toMatchObject({ markers: [], revisions: [{ version: 4, action: 'update', source: 'automation', changedFieldIds: ['fld_age'] }] })
      expect(result.updated).toEqual([{ recordId: 'rec1', version: 6 }])
    })

    it('whoever supplied the write is asked once, under the row lock and before anything is written, with the record as it is now and everything that advanced its version in between', async () => {
      const db = scripted({
        revisions: [{ version: 4, action: 'update', source: 'automation', changed_field_ids: ['fld_age'] }],
        markers: [{ version: 5, kind: 'lock' }],
      }, { locked: true, locked_by: 'user2', created_by: 'user1' })
      const seen: unknown[] = []
      const service = new RecordWriteService(db.pool, createMockEventBus() as any, createMockHelpers())
      await service.patchRecords(expecting(3, {
        documentWrite: { beforeRecordLocks: async () => undefined, onVersionMismatch: (facts) => { seen.push(facts); return 'merge' } },
      }))
      expect(seen).toEqual([{
        recordId: 'rec1',
        expectedVersion: 3,
        currentVersion: 5,
        currentData: { fld_name: 'Now', fld_age: 9 },
        locked: true,
        lockedBy: 'user2',
        createdBy: 'user1',
        revisions: [{ version: 4, action: 'update', source: 'automation', changedFieldIds: ['fld_age'] }],
        markers: [{ version: 5, kind: 'lock' }],
      }])
      const rowLock = indexOf(db, 'FROM meta_records WHERE sheet_id = $1 AND id = $2 FOR UPDATE')
      const revisions = indexOf(db, 'FROM meta_record_revisions')
      const markers = indexOf(db, 'FROM meta_record_version_markers')
      const update = indexOf(db, 'UPDATE meta_records')
      expect(rowLock).toBeGreaterThan(-1)
      expect(revisions).toBeGreaterThan(rowLock)
      expect(markers).toBeGreaterThan(rowLock)
      expect(update).toBeGreaterThan(Math.max(revisions, markers))
      // The range is everything after the expected version up to the current one, of this record.
      expect(db.statements[revisions].params).toEqual(['sheet1', 'rec1', 3, 5])
      expect(db.statements[markers].params).toEqual(['sheet1', 'rec1', 3, 5])
      // Neither read takes a lock.
      expect(db.statements[revisions].sql).not.toMatch(/FOR (UPDATE|SHARE)/)
      expect(db.statements[markers].sql).not.toMatch(/FOR (UPDATE|SHARE)/)
    })

    it('let through: the write goes on, on the record as it is now, and answers with the version after it', async () => {
      const db = scripted()
      const service = new RecordWriteService(db.pool, createMockEventBus() as any, createMockHelpers())
      const result = await service.patchRecords(expecting(3, {
        documentWrite: { beforeRecordLocks: async () => undefined, onVersionMismatch: () => 'merge' },
      }))
      expect(result.updated).toEqual([{ recordId: 'rec1', version: 6 }])
      expect(db.statements.filter((statement) => statement.sql.includes('UPDATE meta_records'))).toHaveLength(1)
    })

    it('not let through, whatever else is answered: the version conflict any caller gets, and nothing is written', async () => {
      for (const answer of ['refuse', undefined, null, true, 'MERGE']) {
        const db = scripted()
        const service = new RecordWriteService(db.pool, createMockEventBus() as any, createMockHelpers())
        const failure = await service.patchRecords(expecting(3, {
          documentWrite: { beforeRecordLocks: async () => undefined, onVersionMismatch: (() => answer) as never },
        })).catch((error) => error)
        expect(failure, String(answer)).toBeInstanceOf(VersionConflictError)
        expect(failure.serverVersion).toBe(5)
        expect(db.statements.filter((statement) => statement.sql.includes('UPDATE meta_records')), String(answer)).toEqual([])
      }
    })

    it('nobody to ask: the version conflict as before, and the range is not read', async () => {
      for (const documentWrite of [undefined, { beforeRecordLocks: async () => undefined }]) {
        const db = scripted()
        const service = new RecordWriteService(db.pool, createMockEventBus() as any, createMockHelpers())
        await expect(service.patchRecords(expecting(3, { documentWrite }))).rejects.toBeInstanceOf(VersionConflictError)
        expect(indexOf(db, 'FROM meta_record_revisions')).toBe(-1)
        expect(indexOf(db, 'FROM meta_record_version_markers')).toBe(-1)
      }
    })

    it('the version is the expected one: nobody is asked and the range is not read', async () => {
      const db = scripted()
      const asked = vi.fn(() => 'merge' as const)
      const service = new RecordWriteService(db.pool, createMockEventBus() as any, createMockHelpers())
      await service.patchRecords(expecting(5, { documentWrite: { beforeRecordLocks: async () => undefined, onVersionMismatch: asked } }))
      expect(asked).not.toHaveBeenCalled()
      expect(indexOf(db, 'FROM meta_record_revisions')).toBe(-1)
    })

    it('the record is at a lower version than the write expects: asked with an empty range, and no range statement is sent', async () => {
      const db = scripted()
      const seen: Array<{ revisions: unknown[]; markers: unknown[]; currentVersion: number; expectedVersion: number }> = []
      const service = new RecordWriteService(db.pool, createMockEventBus() as any, createMockHelpers())
      await expect(service.patchRecords(expecting(8, {
        documentWrite: { beforeRecordLocks: async () => undefined, onVersionMismatch: (facts) => { seen.push(facts); return 'refuse' } },
      }))).rejects.toBeInstanceOf(VersionConflictError)
      expect(seen).toEqual([expect.objectContaining({ expectedVersion: 8, currentVersion: 5, revisions: [], markers: [] })])
      expect(indexOf(db, 'FROM meta_record_revisions')).toBe(-1)
    })
  })
})
