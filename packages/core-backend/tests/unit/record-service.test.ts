import { beforeEach, describe, expect, it, vi } from 'vitest'

import {
  RecordNotFoundError,
  RecordFieldForbiddenError,
  RecordPatchFieldValidationError,
  RecordPermissionError,
  RecordService,
  RecordValidationFailedError,
  RecordValidationError,
  VersionConflictError,
  type ConnectionPool,
  type QueryFn,
} from '../../src/multitable/record-service'
import { createYjsInvalidationPostCommitHook } from '../../src/multitable/post-commit-hooks'

const mockPublish = vi.fn()
vi.mock('../../src/multitable/realtime-publish', () => ({
  publishMultitableSheetRealtime: (...args: unknown[]) => mockPublish(...args),
}))

type QueryResponse = { rows: unknown[]; rowCount?: number | null }

const fullCapabilities = {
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
  canSendNotification: false,
  canSubmitApproval: false,
}

function createMockEventBus() {
  return {
    emit: vi.fn(),
    publish: vi.fn(),
    subscribe: vi.fn().mockReturnValue('sub_1'),
    unsubscribe: vi.fn(),
  }
}

function createMockPool(
  responses: Partial<Record<string, QueryResponse>> = {},
): ConnectionPool & { queryMock: ReturnType<typeof vi.fn> } {
  const queryMock = vi.fn(async (sql: string, _params?: unknown[]) => {
    if (sql.includes('SELECT id FROM meta_sheets WHERE id = $1 AND deleted_at IS NULL')) {
      return responses.SELECT_SHEET ?? { rows: [{ id: 'sheet_ops' }] }
    }
    if (sql.includes('FROM meta_fields WHERE sheet_id = $1')) {
      return responses.SELECT_FIELDS ?? {
        rows: [{ id: 'fld_title', name: 'Title', type: 'string', property: {} }],
      }
    }
    if (sql.includes('SELECT id FROM meta_records WHERE sheet_id = $1 AND id = ANY($2::text[])')) {
      return responses.SELECT_LINK_TARGETS ?? { rows: [] }
    }
    // Native person (人员) member-set resolution — listSheetPermissionCandidates + eligibility.
    if (sql.includes('WITH user_candidates AS')) {
      return responses.SELECT_PERSON_CANDIDATES ?? { rows: [] }
    }
    if (sql.includes('SELECT user_id, permission_code') && sql.includes('user_permissions')) {
      return responses.SELECT_PERSON_USER_ELIGIBILITY ?? { rows: [] }
    }
    if (sql.includes('SELECT user_id') && sql.includes("role_id = $2")) {
      return responses.SELECT_PERSON_ADMIN_ELIGIBILITY ?? { rows: [] }
    }
    if (sql.includes('SELECT id, permissions') && sql.includes('FROM users')) {
      return responses.SELECT_PERSON_LEGACY_ELIGIBILITY ?? { rows: [] }
    }
    if (sql.includes('SELECT role_id, permission_code FROM role_permissions')) {
      return responses.SELECT_PERSON_ROLE_PERMISSIONS ?? { rows: [] }
    }
    if (sql.includes('INSERT INTO meta_records') && sql.includes('RETURNING version')) {
      return responses.INSERT_RECORD ?? { rows: [{ version: 1 }] }
    }
    if (sql.includes('INSERT INTO meta_record_revisions')) {
      return responses.INSERT_REVISION ?? { rows: [], rowCount: 1 }
    }
    if (sql.includes('FROM meta_record_subscriptions')) {
      return responses.SELECT_RECORD_SUBSCRIPTIONS ?? { rows: [] }
    }
    if (sql.includes('INSERT INTO meta_record_subscription_notifications')) {
      return responses.INSERT_RECORD_SUBSCRIPTION_NOTIFICATIONS ?? { rows: [], rowCount: 1 }
    }
    if (sql.includes('SELECT id, config FROM meta_views WHERE sheet_id = $1 AND type = $2')) {
      return responses.SELECT_HIERARCHY_VIEWS ?? { rows: [] }
    }
    if (sql.includes('SELECT data FROM meta_records WHERE sheet_id = $1 AND id = $2 FOR UPDATE')) {
      return responses.SELECT_HIERARCHY_PARENT_RECORD ?? { rows: [] }
    }
    if (sql.includes('SELECT pg_advisory_xact_lock')) {
      return responses.ADVISORY_LOCK ?? { rows: [], rowCount: 1 }
    }
    if (sql.includes('INSERT INTO meta_field_auto_number_sequences')) {
      return responses.ALLOCATE_AUTO_NUMBER ?? { rows: [{ start_value: 1 }], rowCount: 1 }
    }
    if (sql.includes('INSERT INTO meta_links')) {
      return responses.INSERT_LINK ?? { rows: [], rowCount: 1 }
    }
    if (sql.includes('SELECT id, sheet_id, created_by, locked, locked_by') && sql.includes('FROM meta_records WHERE id = $1')) {
      return responses.SELECT_DELETE_RECORD ?? {
        rows: [{ id: 'rec_existing', sheet_id: 'sheet_ops', created_by: 'user_1', locked: false, locked_by: null, created_at: null, updated_at: null }],
      }
    }
    if (sql.includes('SELECT id, sheet_id, version, data FROM meta_records WHERE id = $1 FOR UPDATE')) {
      return responses.SELECT_DELETE_FOR_UPDATE ?? {
        rows: [{ id: 'rec_existing', sheet_id: 'sheet_ops', version: 4, data: { fld_title: 'Before' } }],
      }
    }
    if (sql.includes('SELECT id, version, data, created_by, locked, locked_by FROM meta_records WHERE id = $1 AND sheet_id = $2 FOR UPDATE')) {
      return responses.SELECT_PATCH_FOR_UPDATE ?? {
        rows: [{ id: 'rec_existing', version: 4, data: { fld_title: 'Before' }, created_by: 'user_1', locked: false, locked_by: null }],
      }
    }
    if (sql.includes('UPDATE meta_records') && sql.includes('RETURNING version')) {
      return responses.UPDATE_RECORD ?? { rows: [{ version: 5, yjs_incarnation: 'replacement' }], rowCount: 1 }
    }
    if (sql.includes('SET yjs_incarnation = DEFAULT')) return { rows: [] }
    if (sql.includes('SELECT foreign_record_id FROM meta_links WHERE field_id = $1 AND record_id = $2')) {
      return responses.SELECT_CURRENT_LINKS ?? { rows: [] }
    }
    if (sql.includes('DELETE FROM meta_links WHERE field_id = $1 AND record_id = $2 AND foreign_record_id = ANY')) {
      return responses.DELETE_STALE_LINKS ?? { rows: [], rowCount: 1 }
    }
    if (sql.includes('DELETE FROM meta_links WHERE field_id = $1 AND record_id = $2')) {
      return responses.DELETE_EMPTY_LINKS ?? { rows: [], rowCount: 1 }
    }
    if (sql.includes('DELETE FROM meta_links WHERE record_id = $1 OR foreign_record_id = $1')) {
      return responses.DELETE_LINKS ?? { rows: [], rowCount: 1 }
    }
    if (sql.includes('DELETE FROM meta_records WHERE id = $1')) {
      return responses.DELETE_RECORD ?? { rows: [], rowCount: 1 }
    }
    // #15 recycle bin: deleteRecord copies the row into meta_records_trash (base_id lookup + insert) in the
    // delete txn before the hard delete; mock both so the delete-path unit tests don't hit Unhandled SQL.
    if (sql.includes('SELECT base_id FROM meta_sheets WHERE id = $1')) {
      return responses.SELECT_SHEET_BASE ?? { rows: [{ base_id: 'base_ops' }] }
    }
    if (sql.includes('INSERT INTO meta_records_trash')) {
      return responses.INSERT_TRASH ?? { rows: [], rowCount: 1 }
    }
    throw new Error(`Unhandled SQL in test: ${sql}`)
  })

  return {
    query: queryMock as QueryFn,
    queryMock,
    transaction: vi.fn(async <T>(handler: (client: { query: QueryFn }) => Promise<T>) =>
      handler({ query: queryMock as QueryFn })),
  }
}

describe('RecordService', () => {
  let pool: ReturnType<typeof createMockPool>
  let eventBus: ReturnType<typeof createMockEventBus>

  beforeEach(() => {
    vi.clearAllMocks()
    pool = createMockPool()
    eventBus = createMockEventBus()
  })

  it('creates a record and emits realtime + eventBus notifications', async () => {
    const service = new RecordService(pool, eventBus as any)

    const result = await service.createRecord({
      sheetId: 'sheet_ops',
      data: { fld_title: 'Alpha' },
      actorId: 'user_1',
      capabilities: {
        ...fullCapabilities,
      },
    })

    expect(result.recordId).toMatch(/^rec_/)
    expect(result.version).toBe(1)
    expect(result.data).toEqual({ fld_title: 'Alpha' })
    expect(eventBus.emit).toHaveBeenCalledWith('multitable.record.created', {
      sheetId: 'sheet_ops',
      recordId: result.recordId,
      data: { fld_title: 'Alpha' },
      actorId: 'user_1',
      _eventId: expect.any(String),
    })
    expect(mockPublish).toHaveBeenCalledWith(
      expect.objectContaining({
        spreadsheetId: 'sheet_ops',
        kind: 'record-created',
        recordId: result.recordId,
        recordIds: [result.recordId],
        fieldIds: ['fld_title'],
      }),
    )
    expect(pool.queryMock).toHaveBeenCalledWith(
      expect.stringContaining('INSERT INTO meta_record_revisions'),
      expect.arrayContaining([
        expect.any(String),
        'sheet_ops',
        result.recordId,
        1,
        'create',
        'rest',
        'user_1',
        ['fld_title'],
        JSON.stringify({ fld_title: 'Alpha' }),
        JSON.stringify({ fld_title: 'Alpha' }),
      ]),
    )
  })

  it('stores only exact checkbox literals as booleans when creating a row', async () => {
    const data = { done: 'true', pending: 'false', other: 'TRUE', blank: null, text: 'false' }
    pool = createMockPool({
      SELECT_FIELDS: { rows: Object.keys(data).map(id => ({ id, type: id === 'text' ? 'string' : 'boolean' })) },
    })
    const service = new RecordService(pool, eventBus as never)
    const result = await service.createRecord({ sheetId: 'sheet_ops', data, actorId: null, capabilities: fullCapabilities })
    const expected = { done: true, pending: false, other: 'TRUE', blank: null, text: 'false' }
    expect(result.data).toEqual(expected)
    expect(pool.queryMock).toHaveBeenCalledWith(
      expect.stringContaining('INSERT INTO meta_records'),
      expect.arrayContaining([JSON.stringify(expected)]),
    )
  })

  it('A-min-create: invokes the formula recalc hook once post-insert and merges formula values into the echo', async () => {
    const service = new RecordService(pool, eventBus as any)
    const hook = vi.fn(async (_q: unknown, _sid: string, ids: string[]) => [{ recordId: ids[0], data: { fld_total: 42 } }])
    service.setFormulaRecalcHook(hook as any)

    const result = await service.createRecord({
      sheetId: 'sheet_ops',
      data: { fld_title: 'Alpha' },
      actorId: 'user_1',
      capabilities: { ...fullCapabilities },
    })

    expect(hook).toHaveBeenCalledTimes(1)
    expect(hook).toHaveBeenCalledWith(expect.any(Function), 'sheet_ops', [result.recordId])
    // formula value merged into the response echo (route then applies the field-read mask)
    expect(result.data).toEqual({ fld_title: 'Alpha', fld_total: 42 })
  })

  it('A-min-create: hook UNSET leaves create unchanged (no recalc, data = patch)', async () => {
    const service = new RecordService(pool, eventBus as any)
    const result = await service.createRecord({
      sheetId: 'sheet_ops',
      data: { fld_title: 'Alpha' },
      actorId: 'user_1',
      capabilities: { ...fullCapabilities },
    })
    expect(result.data).toEqual({ fld_title: 'Alpha' })
  })

  it('A-min-create: a hook failure does NOT fail the create (best-effort); echo falls back to patch', async () => {
    const service = new RecordService(pool, eventBus as any)
    service.setFormulaRecalcHook((async () => { throw new Error('boom') }) as any)
    const result = await service.createRecord({
      sheetId: 'sheet_ops',
      data: { fld_title: 'Alpha' },
      actorId: 'user_1',
      capabilities: { ...fullCapabilities },
    })
    expect(result.recordId).toMatch(/^rec_/)
    expect(result.data).toEqual({ fld_title: 'Alpha' }) // record committed; echo unmerged
  })

  it('creates a record with normalized multiSelect values', async () => {
    pool = createMockPool({
      SELECT_FIELDS: {
        rows: [{
          id: 'fld_tags',
          name: 'Tags',
          type: 'multiSelect',
          property: { options: [{ value: 'Urgent' }, { value: 'VIP' }] },
        }],
      },
    })
    const service = new RecordService(pool, eventBus as any)

    const result = await service.createRecord({
      sheetId: 'sheet_ops',
      data: { fld_tags: ['Urgent', 'VIP', 'Urgent'] },
      actorId: 'user_1',
      capabilities: fullCapabilities,
    })

    expect(result.data).toEqual({ fld_tags: ['Urgent', 'VIP'] })
    expect(pool.queryMock).toHaveBeenCalledWith(
      expect.stringContaining('INSERT INTO meta_records'),
      [expect.any(String), 'sheet_ops', JSON.stringify({ fld_tags: ['Urgent', 'VIP'] }), 'user_1'],
    )
  })

  // --- Native person (人员, design 2026-06-16) single-record create/patch -----
  const personCandidateRows = [
    { subject_type: 'user', subject_id: 'u1', user_name: 'U1', user_email: 'u1@x.test', user_is_active: true, permission_codes: [] },
    { subject_type: 'user', subject_id: 'u2', user_name: 'U2', user_email: 'u2@x.test', user_is_active: true, permission_codes: [] },
  ]
  const personEligibility = {
    SELECT_PERSON_CANDIDATES: { rows: personCandidateRows },
    SELECT_PERSON_USER_ELIGIBILITY: { rows: [
      { user_id: 'u1', permission_code: 'multitable:read' },
      { user_id: 'u2', permission_code: 'multitable:read' },
    ] },
  }

  it('creates a record with a native person userId[] (member ids accepted, deduped)', async () => {
    pool = createMockPool({
      SELECT_FIELDS: { rows: [{ id: 'fld_owner', name: 'Owner', type: 'person', property: { limitSingleRecord: false } }] },
      ...personEligibility,
    })
    const service = new RecordService(pool, eventBus as any)

    const result = await service.createRecord({
      sheetId: 'sheet_ops',
      data: { fld_owner: ['u1', 'u2', 'u1'] },
      actorId: 'user_1',
      capabilities: fullCapabilities,
    })

    expect(result.data).toEqual({ fld_owner: ['u1', 'u2'] })
  })

  it('rejects creating a record with a non-member userId in a native person field (SECURITY)', async () => {
    pool = createMockPool({
      SELECT_FIELDS: { rows: [{ id: 'fld_owner', name: 'Owner', type: 'person', property: { limitSingleRecord: false } }] },
      ...personEligibility,
    })
    const service = new RecordService(pool, eventBus as any)

    await expect(service.createRecord({
      sheetId: 'sheet_ops',
      data: { fld_owner: ['u1', 'intruder'] },
      actorId: 'user_1',
      capabilities: fullCapabilities,
    })).rejects.toThrow(RecordValidationError)
  })

  it('rejects creating a record with 2 users in a single-record native person field', async () => {
    pool = createMockPool({
      SELECT_FIELDS: { rows: [{ id: 'fld_owner', name: 'Owner', type: 'person', property: { limitSingleRecord: true } }] },
      ...personEligibility,
    })
    const service = new RecordService(pool, eventBus as any)

    await expect(service.createRecord({
      sheetId: 'sheet_ops',
      data: { fld_owner: ['u1', 'u2'] },
      actorId: 'user_1',
      capabilities: fullCapabilities,
    })).rejects.toThrow(RecordValidationError)
  })

  it('allocates readonly autoNumber values during create', async () => {
    pool = createMockPool({
      SELECT_FIELDS: {
        rows: [
          { id: 'fld_seq', name: 'No.', type: 'autoNumber', property: { startAt: 10 } },
          { id: 'fld_title', name: 'Title', type: 'string', property: {} },
        ],
      },
      ALLOCATE_AUTO_NUMBER: { rows: [{ start_value: 10 }] },
    })
    const service = new RecordService(pool, eventBus as any)

    const result = await service.createRecord({
      sheetId: 'sheet_ops',
      data: { fld_title: 'Alpha' },
      actorId: 'user_1',
      capabilities: fullCapabilities,
    })

    expect(result.data).toEqual({ fld_title: 'Alpha', fld_seq: 10 })
    expect(pool.queryMock).toHaveBeenCalledWith(
      expect.stringContaining('INSERT INTO meta_field_auto_number_sequences'),
      ['fld_seq', 'sheet_ops', 11, 1],
    )
    expect(pool.queryMock).toHaveBeenCalledWith(
      expect.stringContaining('INSERT INTO meta_records'),
      [expect.any(String), 'sheet_ops', JSON.stringify({ fld_title: 'Alpha', fld_seq: 10 }), 'user_1'],
    )
  })

  it('rejects client-supplied autoNumber values during create', async () => {
    pool = createMockPool({
      SELECT_FIELDS: {
        rows: [{ id: 'fld_seq', name: 'No.', type: 'autoNumber', property: {} }],
      },
    })
    const service = new RecordService(pool, eventBus as any)

    await expect(service.createRecord({
      sheetId: 'sheet_ops',
      data: { fld_seq: 99 },
      actorId: 'user_1',
      capabilities: fullCapabilities,
    })).rejects.toThrow(RecordFieldForbiddenError)
  })

  it('preserves not-found priority for missing sheets during create', async () => {
    pool = createMockPool({
      SELECT_SHEET: { rows: [] },
    })
    const service = new RecordService(pool, eventBus as any)

    await expect(service.createRecord({
      sheetId: 'sheet_missing',
      data: { fld_title: 'Alpha' },
      actorId: 'user_1',
      capabilities: {
        ...fullCapabilities,
        canCreateRecord: false,
      },
    })).rejects.toThrow(RecordNotFoundError)
  })

  it('rejects create when a linked target record is missing', async () => {
    pool = createMockPool({
      SELECT_FIELDS: {
        rows: [{
          id: 'fld_customer',
          name: 'Customer',
          type: 'link',
          property: { foreignSheetId: 'sheet_customer', limitSingleRecord: true },
        }],
      },
      SELECT_LINK_TARGETS: { rows: [] },
    })
    const service = new RecordService(pool, eventBus as any)

    await expect(service.createRecord({
      sheetId: 'sheet_ops',
      data: { fld_customer: 'rec_missing' },
      actorId: 'user_1',
      capabilities: {
        ...fullCapabilities,
      },
    })).rejects.toThrow(RecordValidationError)
  })

  it('surfaces direct field validation failures during create', async () => {
    pool = createMockPool({
      SELECT_FIELDS: {
        rows: [{
          id: 'fld_title',
          name: 'Title',
          type: 'string',
          property: {
            validation: [{ type: 'required', message: 'Title is required' }],
          },
        }],
      },
    })
    const service = new RecordService(pool, eventBus as any)

    await expect(service.createRecord({
      sheetId: 'sheet_ops',
      data: {},
      actorId: 'user_1',
      capabilities: {
        ...fullCapabilities,
      },
    })).rejects.toBeInstanceOf(RecordValidationFailedError)
  })

  it('deletes a record and emits realtime + eventBus notifications', async () => {
    const service = new RecordService(pool, eventBus as any)

    const result = await service.deleteRecord({
      recordId: 'rec_existing',
      actorId: 'user_1',
      access: { userId: 'user_1', permissions: [], isAdminRole: false },
      resolveSheetAccess: vi.fn().mockResolvedValue({
        capabilities: {
          ...fullCapabilities,
        },
      }),
    })

    expect(result).toEqual({ recordId: 'rec_existing', sheetId: 'sheet_ops' })
    expect(eventBus.emit).toHaveBeenCalledWith('multitable.record.deleted', {
      sheetId: 'sheet_ops',
      recordId: 'rec_existing',
      actorId: 'user_1',
      _eventId: expect.any(String),
    })
    expect(mockPublish).toHaveBeenCalledWith(
      expect.objectContaining({
        spreadsheetId: 'sheet_ops',
        kind: 'record-deleted',
        recordId: 'rec_existing',
        recordIds: ['rec_existing'],
      }),
    )
    expect(pool.queryMock).toHaveBeenCalledWith(
      expect.stringContaining('INSERT INTO meta_record_revisions'),
      expect.arrayContaining([
        expect.any(String),
        'sheet_ops',
        'rec_existing',
        4,
        'delete',
        'rest',
        'user_1',
        [],
        JSON.stringify({}),
        JSON.stringify({ fld_title: 'Before' }),
      ]),
    )
  })

  describe('single record patch recalculation', () => {
    const input = {
      recordId: 'rec_existing',
      sheetId: 'sheet_ops',
      data: { fld_title: 'After' },
      expectedVersion: 4,
      access: { userId: 'user_1', permissions: [], isAdminRole: false },
      capabilities: fullCapabilities,
    }
    const ownEvent = {
      spreadsheetId: input.sheetId,
      actorId: input.access.userId,
      source: 'multitable',
      kind: 'record-updated',
      recordId: input.recordId,
      recordIds: [input.recordId],
      fieldIds: ['fld_title'],
      recordPatches: [{ recordId: input.recordId, version: 5, patch: input.data }],
    }
    const legacyEvent = {
      sheetId: input.sheetId,
      recordId: input.recordId,
      data: input.data,
      actorId: input.access.userId,
      _eventId: expect.any(String),
    }

    const createService = () => new RecordService(pool, eventBus as unknown as ConstructorParameters<typeof RecordService>[1])

    it('recalculates after commit and record hooks and publishes the formula with the patch', async () => {
      const order: string[] = []
      const originalTransaction = pool.transaction
      pool.transaction = async (fn) => {
        const result = await originalTransaction(fn)
        order.push('commit')
        return result
      }
      const service = createService()
      service.setPostCommitHooks([() => { order.push('record hook') }])
      const recalc = vi.fn(async () => {
        order.push('recalculate')
        return { formulaData: { fld_total: 15 }, relatedRecords: [] }
      })
      service.setPatchRecalcHook(recalc)
      mockPublish.mockImplementationOnce(() => { order.push('publish') })
      const result = await service.patchRecord(input)
      expect(recalc.mock.calls).toEqual([[expect.any(Function), input.sheetId, input.recordId, ['fld_title'], result.fields, [
        { id: 'fld_title', name: 'Title', type: 'string', property: {} },
      ], { count: 0 }, undefined]])
      expect(order).toEqual(['commit', 'record hook', 'recalculate', 'publish'])
      expect(mockPublish.mock.calls).toEqual([[{
        ...ownEvent,
        fieldIds: ['fld_title', 'fld_total'],
        recordPatches: [{ recordId: input.recordId, version: 5, patch: { ...input.data, fld_total: 15 } }],
      }]])
      expect(eventBus.emit.mock.calls).toEqual([['multitable.record.updated', legacyEvent]])
      expect(result.version).toBe(5)
      expect(result.patch).toEqual(input.data)
    })

    it('groups affected records and fields once per sheet for hooks and realtime', async () => {
      const service = createService()
      const postCommit = vi.fn()
      const failure = new Error('Related document unavailable')
      service.setPostCommitHooks([
        (context) => { if (context.sheetId === 'other') throw failure },
        postCommit,
      ])
      service.setPatchRecalcHook(async () => ({
        formulaData: {},
        relatedRecords: [
          { sheetId: 'other', recordId: 'first', affectedFieldIds: ['lookup'] },
          { sheetId: 'other', recordId: 'second', affectedFieldIds: ['lookup', 'total'] },
          { sheetId: 'other', recordId: 'first', affectedFieldIds: ['total'] },
          { sheetId: input.sheetId, recordId: input.recordId, affectedFieldIds: ['self'] },
          { sheetId: input.sheetId, recordId: 'self-linked', affectedFieldIds: ['self'] },
          { sheetId: 'unaffected', recordId: 'third', affectedFieldIds: [] },
        ],
      }))
      const logged = vi.spyOn(console, 'error').mockImplementation(() => {})
      try {
        await service.patchRecord(input)
        expect(logged.mock.calls).toEqual([['[record-service] Post-commit hook failed for related records']])
      } finally {
        logged.mockRestore()
      }
      const context = {
        actorId: input.access.userId,
        source: 'rest',
        sheetId: input.sheetId,
        recordIds: [input.recordId],
        committedOwners: [{ recordId: input.recordId, incarnation: 'replacement', retired: true }],
      }
      expect(postCommit.mock.calls).toEqual([
        [context],
        [{ ...context, sheetId: 'other', recordIds: ['first', 'second'], committedOwners: [] }],
        [{ ...context, recordIds: [input.recordId, 'self-linked'] }],
      ])
      expect(mockPublish.mock.calls).toEqual([
        [ownEvent],
        [{ spreadsheetId: 'other', source: 'multitable', kind: 'record-updated', recordIds: ['first', 'second'], fieldIds: ['lookup', 'total'] }],
        [{ spreadsheetId: input.sheetId, source: 'multitable', kind: 'record-updated', recordIds: [input.recordId, 'self-linked'], fieldIds: ['self'] }],
      ])
    })

    it('issues only the original queries and publishes only the patch with the hook cleared', async () => {
      const service = createService()
      const recalc = vi.fn()
      service.setPatchRecalcHook(recalc)
      service.setPatchRecalcHook(null)
      await service.patchRecord(input)
      expect(recalc).not.toHaveBeenCalled()
      expect(mockPublish.mock.calls).toEqual([[ownEvent]])
      expect(pool.queryMock.mock.calls.map(([sql]) => sql)).toEqual([
        expect.stringContaining('FROM meta_fields'),
        expect.stringContaining('FROM meta_records WHERE id = $1 AND sheet_id = $2 FOR UPDATE'),
        expect.stringContaining('RETURNING version, yjs_incarnation'),
        expect.stringContaining('INSERT INTO meta_record_revisions'),
        expect.stringContaining('FROM meta_record_subscriptions'),
      ])
    })

    it('skips recalculation when the saved patch is empty', async () => {
      const service = createService()
      const recalc = vi.fn()
      service.setPatchRecalcHook(recalc)
      const result = await service.patchRecord({ ...input, data: {} })
      expect(result.version).toBe(4)
      expect(recalc).not.toHaveBeenCalled()
    })

    it.each([
      { label: 'invalid field', data: { unknown: 3 }, version: 4, locked: false, error: RecordPatchFieldValidationError },
      { label: 'version conflict', data: input.data, version: 2, locked: false, error: VersionConflictError },
      { label: 'locked record', data: input.data, version: 4, locked: true, error: RecordPermissionError },
    ])('skips recalculation after rejecting a patch for $label', async ({ data, version, locked, error }) => {
      pool = createMockPool({
        SELECT_PATCH_FOR_UPDATE: { rows: [{ id: input.recordId, version: 4, locked, created_by: 'other', locked_by: 'other' }] },
      })
      const service = createService()
      const recalc = vi.fn()
      service.setPatchRecalcHook(recalc)
      await expect(service.patchRecord({ ...input, data, expectedVersion: version })).rejects.toBeInstanceOf(error)
      expect(recalc).not.toHaveBeenCalled()
      expect(mockPublish).not.toHaveBeenCalled()
    })

    it.each([false, true])('returns the saved record and publishes the original patch when recalculation throws (staged=%s)', async staged => {
      const failure = new Error('Formula calculation unavailable')
      const logged = vi.spyOn(console, 'error').mockImplementation(() => {})
      try {
        const service = createService()
        const postCommit = vi.fn()
        service.setPostCommitHooks([postCommit])
        const handoff = { incomplete: false }
        const record = vi.fn(async () => {})
        service.setPatchRecalcHook(async () => { throw failure })
        const result = await service.patchRecord({ ...input, formulaEdit: staged ? { record, handoff } : undefined })
        expect(record).toHaveBeenCalledTimes(staged ? 1 : 0)
        expect(handoff.incomplete).toBe(staged)
        expect(result).toEqual({
          recordId: input.recordId, sheetId: input.sheetId, patch: input.data, version: 5,
          fields: [{ id: 'fld_title', name: 'Title', type: 'string', order: 0, property: {} }],
        })
        expect(logged.mock.calls).toEqual([['[record-service] Formula recalculation failed']])
        expect(postCommit).toHaveBeenCalledTimes(1)
        expect(mockPublish.mock.calls).toEqual([[ownEvent]])
        expect(eventBus.emit.mock.calls).toEqual([['multitable.record.updated', legacyEvent]])
      } finally {
        logged.mockRestore()
      }
    })
  })

  it('notifies record subscribers after a successful single-record patch and suppresses the actor', async () => {
    pool = createMockPool({
      SELECT_RECORD_SUBSCRIPTIONS: {
        rows: [{ user_id: 'watcher_1' }],
      },
    })
    const service = new RecordService(pool, eventBus as any)

    await service.patchRecord({
      recordId: 'rec_existing',
      sheetId: 'sheet_ops',
      data: { fld_title: 'After' },
      actorId: 'user_editor',
      access: { userId: 'user_editor', permissions: [], isAdminRole: false },
      capabilities: fullCapabilities,
    })

    expect(pool.queryMock).toHaveBeenCalledWith(
      expect.stringContaining('FROM meta_record_subscriptions'),
      ['sheet_ops', 'rec_existing', 'user_editor'],
    )
    expect(pool.queryMock).toHaveBeenCalledWith(
      expect.stringContaining('INSERT INTO meta_record_subscription_notifications'),
      expect.arrayContaining([
        expect.stringContaining('"user_id":"watcher_1"'),
      ]),
    )
  })

  it('rejects direct record patches that would create a hierarchy cycle', async () => {
    pool = createMockPool({
      SELECT_FIELDS: {
        rows: [
          { id: 'fld_title', name: 'Title', type: 'string', property: {}, order: 0 },
          { id: 'fld_parent', name: 'Parent', type: 'link', property: { foreignSheetId: 'sheet_ops', limitSingleRecord: true }, order: 1 },
        ],
      },
      SELECT_LINK_TARGETS: { rows: [{ id: 'rec_child' }] },
      SELECT_HIERARCHY_VIEWS: { rows: [{ id: 'view_hierarchy', config: { parentFieldId: 'fld_parent' } }] },
      SELECT_PATCH_FOR_UPDATE: {
        rows: [{ id: 'rec_root', version: 4, data: { fld_title: 'Root' }, created_by: 'user_1' }],
      },
      SELECT_HIERARCHY_PARENT_RECORD: { rows: [{ data: { fld_parent: ['rec_root'] } }] },
    })
    const service = new RecordService(pool, eventBus as any)

    await expect(service.patchRecord({
      recordId: 'rec_root',
      sheetId: 'sheet_ops',
      data: { fld_parent: ['rec_child'] },
      actorId: 'user_1',
      access: { userId: 'user_1', permissions: [], isAdminRole: false },
      capabilities: fullCapabilities,
    })).rejects.toMatchObject({ code: 'HIERARCHY_CYCLE' })
    expect(pool.queryMock).not.toHaveBeenCalledWith(expect.stringContaining('UPDATE meta_records'), expect.anything())
  })

  it('throws VersionConflictError when delete expectedVersion does not match', async () => {
    pool = createMockPool({
      SELECT_DELETE_FOR_UPDATE: {
        rows: [{ id: 'rec_existing', sheet_id: 'sheet_ops', version: 7 }],
      },
    })
    const service = new RecordService(pool, eventBus as any)

    await expect(service.deleteRecord({
      recordId: 'rec_existing',
      expectedVersion: 5,
      actorId: 'user_1',
      access: { userId: 'user_1', permissions: [], isAdminRole: false },
      resolveSheetAccess: vi.fn().mockResolvedValue({
        capabilities: {
          ...fullCapabilities,
        },
      }),
    })).rejects.toThrow(VersionConflictError)
  })

  it('rejects delete when record-level own-write policy blocks the row', async () => {
    pool = createMockPool({
      SELECT_DELETE_RECORD: {
        rows: [{ id: 'rec_existing', sheet_id: 'sheet_ops', created_by: 'user_2' }],
      },
    })
    const service = new RecordService(pool, eventBus as any)

    await expect(service.deleteRecord({
      recordId: 'rec_existing',
      actorId: 'user_1',
      access: { userId: 'user_1', permissions: [], isAdminRole: false },
      resolveSheetAccess: vi.fn().mockResolvedValue({
        capabilities: {
          ...fullCapabilities,
        },
        sheetScope: {
          hasAssignments: true,
          canRead: true,
          canWrite: false,
          canWriteOwn: true,
          canAdmin: false,
        },
      }),
    })).rejects.toThrow(RecordPermissionError)
  })

  it('throws RecordNotFoundError when deleting a missing record', async () => {
    pool = createMockPool({
      SELECT_DELETE_RECORD: { rows: [] },
    })
    const service = new RecordService(pool, eventBus as any)

    await expect(service.deleteRecord({
      recordId: 'rec_missing',
      actorId: 'user_1',
      access: { userId: 'user_1', permissions: [], isAdminRole: false },
      resolveSheetAccess: vi.fn(),
    })).rejects.toThrow(RecordNotFoundError)
  })

  it('patches a record, updates links, and invalidates Yjs state', async () => {
    const yjsInvalidator = vi.fn()
    pool = createMockPool({
      SELECT_FIELDS: {
        rows: [
          { id: 'fld_title', name: 'Title', type: 'string', property: {} },
          {
            id: 'fld_customer',
            name: 'Customer',
            type: 'link',
            property: { foreignSheetId: 'sheet_customer', limitSingleRecord: false },
          },
        ],
      },
      SELECT_LINK_TARGETS: { rows: [{ id: 'rec_customer_2' }] },
      SELECT_CURRENT_LINKS: { rows: [{ foreign_record_id: 'rec_customer_1' }] },
    })
    const service = new RecordService(pool, eventBus as any, [
      createYjsInvalidationPostCommitHook(yjsInvalidator),
    ])

    const result = await service.patchRecord({
      recordId: 'rec_existing',
      sheetId: 'sheet_ops',
      data: { fld_title: 'Updated', fld_customer: ['rec_customer_2'] },
      expectedVersion: 4,
      access: { userId: 'user_1', permissions: [], isAdminRole: false },
      capabilities: fullCapabilities,
    })

    expect(result.version).toBe(5)
    expect(result.patch).toEqual({ fld_title: 'Updated', fld_customer: ['rec_customer_2'] })
    expect(yjsInvalidator).toHaveBeenCalledWith(['rec_existing'], [{ recordId: 'rec_existing', incarnation: 'replacement', retired: true }])
    expect(pool.queryMock).toHaveBeenCalledWith(expect.stringContaining('RETURNING version, yjs_incarnation'), expect.any(Array))
    expect(pool.queryMock).toHaveBeenCalledWith(
      expect.stringContaining('UPDATE meta_records'),
      [JSON.stringify({ fld_title: 'Updated', fld_customer: ['rec_customer_2'] }), 'rec_existing', 'sheet_ops', 'user_1'],
    )
    expect(pool.queryMock).toHaveBeenCalledWith(
      expect.stringContaining('INSERT INTO meta_record_revisions'),
      expect.arrayContaining([
        expect.any(String),
        'sheet_ops',
        'rec_existing',
        5,
        'update',
        'rest',
        'user_1',
        ['fld_title', 'fld_customer'],
        JSON.stringify({ fld_title: 'Updated', fld_customer: ['rec_customer_2'] }),
        JSON.stringify({ fld_title: 'Updated', fld_customer: ['rec_customer_2'] }),
      ]),
    )
    expect(pool.queryMock).toHaveBeenCalledWith(
      expect.stringContaining('DELETE FROM meta_links WHERE field_id = $1 AND record_id = $2 AND foreign_record_id = ANY'),
      ['fld_customer', 'rec_existing', ['rec_customer_1']],
    )
    expect(pool.queryMock).toHaveBeenCalledWith(
      expect.stringContaining('INSERT INTO meta_links'),
      [expect.stringMatching(/^lnk_/), 'fld_customer', 'rec_existing', 'rec_customer_2'],
    )
  })

  it('patches a record with normalized multiSelect values', async () => {
    pool = createMockPool({
      SELECT_FIELDS: {
        rows: [{
          id: 'fld_tags',
          name: 'Tags',
          type: 'multiSelect',
          property: { options: [{ value: 'Urgent' }, { value: 'VIP' }] },
        }],
      },
    })
    const service = new RecordService(pool, eventBus as any)

    const result = await service.patchRecord({
      recordId: 'rec_existing',
      sheetId: 'sheet_ops',
      data: { fld_tags: ['VIP', 'Urgent', 'VIP'] },
      expectedVersion: 4,
      access: { userId: 'user_1', permissions: [], isAdminRole: false },
      capabilities: fullCapabilities,
    })

    expect(result.patch).toEqual({ fld_tags: ['VIP', 'Urgent'] })
    expect(pool.queryMock).toHaveBeenCalledWith(
      expect.stringContaining('UPDATE meta_records'),
      [JSON.stringify({ fld_tags: ['VIP', 'Urgent'] }), 'rec_existing', 'sheet_ops', 'user_1'],
    )
  })

  // 备料 option B (human-write-lock.ts): the REST single-record spine's OWN floor. The route gates in front of it
  // answer first in production; these pin that the service refuses on its own (defense in depth) and never writes.
  it('B: patch rejects a human-write-locked field as read-only and writes nothing', async () => {
    pool = createMockPool({
      SELECT_FIELDS: {
        rows: [{ id: 'fld_plm', name: 'PLM key', type: 'string', property: { humanWriteLock: 'plm_system' } }],
      },
    })
    const service = new RecordService(pool, eventBus as any)

    await expect(service.patchRecord({
      recordId: 'rec_existing',
      sheetId: 'sheet_ops',
      data: { fld_plm: 'HACK' },
      access: { userId: 'user_1', permissions: [], isAdminRole: true },
      capabilities: fullCapabilities,
    })).rejects.toMatchObject({ code: 'FIELD_READONLY', statusCode: 403, fieldErrors: { fld_plm: 'Field is readonly' } })
    expect(pool.queryMock).not.toHaveBeenCalledWith(expect.stringContaining('UPDATE meta_records'), expect.any(Array))
  })

  it('B: create rejects seeding a human-write-locked field with FIELD_READONLY_PLM_SYSTEM and inserts nothing', async () => {
    pool = createMockPool({
      SELECT_FIELDS: {
        rows: [
          { id: 'fld_plm', name: 'PLM key', type: 'string', property: { humanWriteLock: 'plm_system' } },
          { id: 'fld_title', name: 'Title', type: 'string', property: {} },
        ],
      },
    })
    const service = new RecordService(pool, eventBus as any)

    await expect(service.createRecord({
      sheetId: 'sheet_ops',
      data: { fld_title: 'ok', fld_plm: 'FAKE' },
      actorId: 'user_1',
      capabilities: fullCapabilities,
    })).rejects.toMatchObject({ name: 'RecordFieldForbiddenError', code: 'FIELD_READONLY_PLM_SYSTEM', fieldId: 'fld_plm' })
    expect(pool.queryMock).not.toHaveBeenCalledWith(expect.stringContaining('INSERT INTO meta_records'), expect.any(Array))

    // Control: the same create without the locked column lands.
    const created = await service.createRecord({ sheetId: 'sheet_ops', data: { fld_title: 'ok' }, actorId: 'user_1', capabilities: fullCapabilities })
    expect(created.data).toEqual({ fld_title: 'ok' })
  })

  it('patch rejects hidden fields with the legacy forbidden response classification', async () => {
    pool = createMockPool({
      SELECT_FIELDS: {
        rows: [{ id: 'fld_secret', name: 'Secret', type: 'string', property: { hidden: true } }],
      },
    })
    const service = new RecordService(pool, eventBus as any)

    await expect(service.patchRecord({
      recordId: 'rec_existing',
      sheetId: 'sheet_ops',
      data: { fld_secret: 'blocked' },
      access: { userId: 'user_1', permissions: [], isAdminRole: false },
      capabilities: fullCapabilities,
    })).rejects.toBeInstanceOf(RecordPatchFieldValidationError)

    await expect(service.patchRecord({
      recordId: 'rec_existing',
      sheetId: 'sheet_ops',
      data: { fld_secret: 'blocked' },
      access: { userId: 'user_1', permissions: [], isAdminRole: false },
      capabilities: fullCapabilities,
    })).rejects.toMatchObject({
      code: 'FIELD_HIDDEN',
      statusCode: 403,
      fieldErrors: { fld_secret: 'Field is hidden' },
    })
  })

  it('patch enforces expectedVersion before updating', async () => {
    pool = createMockPool({
      SELECT_PATCH_FOR_UPDATE: {
        rows: [{ id: 'rec_existing', version: 7, created_by: 'user_1' }],
      },
    })
    const service = new RecordService(pool, eventBus as any)

    await expect(service.patchRecord({
      recordId: 'rec_existing',
      sheetId: 'sheet_ops',
      data: { fld_title: 'Updated' },
      expectedVersion: 4,
      access: { userId: 'user_1', permissions: [], isAdminRole: false },
      capabilities: fullCapabilities,
    })).rejects.toThrow(VersionConflictError)

    expect(pool.queryMock).not.toHaveBeenCalledWith(
      expect.stringContaining('UPDATE meta_records'),
      expect.any(Array),
    )
  })

  it('patch preserves own-write policy for non-owned rows', async () => {
    pool = createMockPool({
      SELECT_PATCH_FOR_UPDATE: {
        rows: [{ id: 'rec_existing', version: 4, created_by: 'user_2' }],
      },
    })
    const service = new RecordService(pool, eventBus as any)

    await expect(service.patchRecord({
      recordId: 'rec_existing',
      sheetId: 'sheet_ops',
      data: { fld_title: 'Updated' },
      access: { userId: 'user_1', permissions: [], isAdminRole: false },
      capabilities: fullCapabilities,
      sheetScope: {
        hasAssignments: true,
        canRead: true,
        canWrite: false,
        canWriteOwn: true,
        canAdmin: false,
      },
    })).rejects.toThrow(RecordPermissionError)
  })
})
