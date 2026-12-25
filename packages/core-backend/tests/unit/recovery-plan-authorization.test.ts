import { describe, expect, test, vi } from 'vitest'
import { deriveCapabilities } from '../../src/multitable/access'
import type { ExactAnchorPlanAuthContext } from '../../src/multitable/exact-anchor-recovery-execute'
import type { QueryFn } from '../../src/multitable/permission-service'
import type { RecoverySheetAuthority } from '../../src/multitable/recovery-authorization-stability'
import { createRecoveryPlanAuthorization } from '../../src/multitable/recovery-plan-authorization'
import { projectArchiveAttachmentCells } from '../../src/multitable/recovery-archive-attachment-plan'

const authority = (): RecoverySheetAuthority => ({
  access: { userId: 'actor', permissions: [], isAdminRole: true },
  capabilities: deriveCapabilities([], true),
  capabilityOrigin: { source: 'global-rbac', hasSheetAssignments: false },
})
const context = (): ExactAnchorPlanAuthContext => ({
  mode: 'revert', sheetId: 'source', actorId: 'actor',
  plan: { reverts: [], resurrects: [], deletedAtAnchorLiveNow: [], createdAfterAnchor: [], driftCount: 0, unchangedCount: 0 },
  revertWrites: [], deleteRecordIds: [],
})

describe('shared recovery true-delta authorization', () => {
  test.each([
    { property: {}, allowed: true },
    { property: { readOnly: true }, allowed: false },
    { property: { hidden: true }, allowed: false },
  ])('attachment-only delta respects current property $property', async ({ property, allowed }) => {
    const query: QueryFn = async (sql) => ({ rows: sql.includes('FROM meta_fields')
      ? [{ id: 'attachment', name: 'Attachment', type: 'attachment', property }]
      : sql.includes('SELECT id, created_by') ? [{ id: 'record', created_by: 'actor' }] : [] })
    const ctx = context()
    ctx.revertWrites = projectArchiveAttachmentCells([], new Map([
      ['record', { data: { attachment: [] }, version: 1 }],
    ]), [{ recordId: 'record', fieldId: 'attachment', beforeIds: [], targetIds: ['att-original'] }])
    const current = authority()
    const evaluate = createRecoveryPlanAuthorization('source', async () => current, async () => true)
    expect(await evaluate(query, ctx)).toBe(allowed)
    current.capabilities.canManageSheetAccess = false
    expect(await evaluate(query, ctx)).toBe(false)
  })

  test('uses the caller transaction and fresh resolver on every evaluation', async () => {
    const query: QueryFn = vi.fn(async () => ({ rows: [] }))
    const current = authority()
    const resolve = vi.fn(async () => current)
    const read = vi.fn(async () => true)
    const evaluate = createRecoveryPlanAuthorization('source', resolve, read)
    expect(await evaluate(query, context())).toBe(true)
    expect(resolve).toHaveBeenCalledWith(query, 'source')
    expect(read).toHaveBeenCalledWith(query, 'source', current)
    current.capabilities.canManageSheetAccess = false
    expect(await evaluate(query, context())).toBe(false)
    expect(resolve).toHaveBeenCalledTimes(2)
    expect(read).toHaveBeenCalledTimes(1)
  })

  test.each(['actor', 'manage', 'read'] as const)('%s denial precedes source record lookup', async (denial) => {
    const query = vi.fn<Parameters<QueryFn>, ReturnType<QueryFn>>(async () => ({ rows: [] }))
    const current = authority()
    if (denial === 'actor') current.access.userId = 'other'
    if (denial === 'manage') current.capabilities.canManageSheetAccess = false
    const ctx = context()
    ctx.deleteRecordIds = ['record']
    const evaluate = createRecoveryPlanAuthorization('source', async () => current, async () => denial !== 'read')
    expect(await evaluate(query, ctx)).toBe(false)
    expect(query.mock.calls.some(([sql]) => sql.includes('FROM meta_records'))).toBe(false)
  })

  test.each(['string', 'formula', 'lookup', 'rollup'] as const)('true changed %s field preserves write policy', async (type) => {
    const query: QueryFn = async (sql) => ({ rows: sql.includes('FROM meta_fields')
      ? [{ id: 'field', name: 'Field', type, property: {} }]
      : sql.includes('SELECT id, created_by') ? [{ id: 'record', created_by: 'actor' }] : [] })
    const ctx = context()
    ctx.revertWrites = [{ recordId: 'record', liveVersion: 1, changedFieldIds: ['field'], patch: { field: 'new' }, projectedData: { field: 'new' }, linkUpdates: [] }]
    expect(await createRecoveryPlanAuthorization('source', async () => authority(), async () => true)(query, ctx)).toBe(type === 'string')
  })

  test.each([
    ['a pull-owned pack column on a project sheet', { ownership: 'plm_system', preserveOnRefresh: false, extension: true }, true, false],
    ['a pull-owned pack column stored as text', JSON.stringify({ ownership: 'plm_system', extension: true }), true, false],
    ['a pinned pack column', { ownership: 'plm_system', preserveOnRefresh: true, extension: true }, true, true],
    ['a manual pack column', { ownership: 'human_preserved', preserveOnRefresh: true, extension: true }, true, true],
    ['the same pack column on a sheet without locked columns', { ownership: 'plm_system', preserveOnRefresh: false, extension: true }, false, true],
  ])('restoring %s', async (_label, stockPreparation, locked, allowed) => {
    const query: QueryFn = async (sql) => ({ rows: sql.includes('FROM meta_fields')
      ? [
          { id: 'qty', name: 'Quantity', type: 'number', property: locked ? { humanWriteLock: 'plm_system' } : {} },
          { id: 'ext_spec', name: 'Spec', type: 'string', property: { stockPreparation } },
        ]
      : sql.includes('SELECT id, created_by') ? [{ id: 'record', created_by: 'actor' }] : [] })
    const ctx = context()
    ctx.revertWrites = [{ recordId: 'record', liveVersion: 1, changedFieldIds: ['ext_spec'], patch: { ext_spec: 'old' }, projectedData: { ext_spec: 'old' }, linkUpdates: [] }]
    expect(await createRecoveryPlanAuthorization('source', async () => authority(), async () => true)(query, ctx)).toBe(allowed)
  })

  // R-66 ① (owner 2026-10-28「管理员也不能删 PLM 行」): an exact-anchor reset whose delete set holds a PLM row of a
  // stock-preparation template sheet is refused as a whole (uniform forbidden), for an ADMIN authority too.
  describe('R-66: PLM rows in a reset delete set', () => {
    const KEY_PROPERTY = { stockPreparation: { ownership: 'plm_system', preserveOnRefresh: false, required: true, key: true } }
    const plmQuery = (opts: { key: unknown; registered?: boolean; stanza?: boolean }) =>
      vi.fn<Parameters<QueryFn>, ReturnType<QueryFn>>(async (sql) => ({ rows: sql.includes('FROM meta_fields')
        ? [{ id: 'k', name: 'Key', type: 'string', property: opts.stanza === false ? {} : KEY_PROPERTY }]
        : sql.includes('plugin_multitable_object_registry') ? (opts.registered === false ? [] : [{ '?column?': 1 }])
          : sql.includes('SELECT id, created_by') ? [{ id: 'record', created_by: 'actor', data: { k: opts.key } }] : [] }))
    const resetCtx = () => {
      const ctx = context()
      ctx.mode = 'reset'
      ctx.deleteRecordIds = ['record']
      return ctx
    }
    const evaluate = () => createRecoveryPlanAuthorization('source', async () => authority(), async () => true)

    test('a keyed PLM row in deleteRecordIds ⇒ false (admin authority)', async () => {
      expect(authority().access.isAdminRole).toBe(true)
      expect(await evaluate()(plmQuery({ key: 'K-1' }), resetCtx())).toBe(false)
    })

    test('a keyless row on the same sheet ⇒ true', async () => {
      expect(await evaluate()(plmQuery({ key: '' }), resetCtx())).toBe(true)
    })

    test('a keyed row on a tagged but NOT registered copy ⇒ true', async () => {
      expect(await evaluate()(plmQuery({ key: 'K-1', registered: false }), resetCtx())).toBe(true)
    })

    test('an ordinary sheet ⇒ true and no registry statement', async () => {
      const query = plmQuery({ key: 'K-1', stanza: false })
      expect(await evaluate()(query, resetCtx())).toBe(true)
      expect(query.mock.calls.some(([sql]) => sql.includes('plugin_multitable_object_registry'))).toBe(false)
    })

    test('a revert-only plan on the PLM sheet is untouched (no delete set ⇒ no registry statement)', async () => {
      const query = plmQuery({ key: 'K-1' })
      const ctx = context()
      ctx.revertWrites = [{ recordId: 'record', liveVersion: 1, changedFieldIds: [], patch: {}, projectedData: {}, linkUpdates: [] }]
      expect(await evaluate()(query, ctx)).toBe(true)
      expect(query.mock.calls.some(([sql]) => sql.includes('plugin_multitable_object_registry'))).toBe(false)
    })
  })

  test('foreign authority denial precedes target record lookup', async () => {
    const query = vi.fn<Parameters<QueryFn>, ReturnType<QueryFn>>(async (sql) => ({ rows: sql.includes('FROM meta_fields')
      ? [{ id: 'link', name: 'Link', type: 'link', property: { foreignSheetId: 'foreign' } }]
      : sql.includes('SELECT id, created_by') ? [{ id: 'record', created_by: 'actor' }] : [] }))
    const ctx = context()
    ctx.revertWrites = [{ recordId: 'record', liveVersion: 1, changedFieldIds: ['link'], patch: {}, projectedData: {}, linkUpdates: [{ fieldId: 'link', targetIds: ['target'] }] }]
    const resolve = vi.fn(async (_query: QueryFn, sheetId: string) => {
      const current = authority()
      if (sheetId === 'foreign') current.capabilities.canRead = false
      return current
    })
    expect(await createRecoveryPlanAuthorization('source', resolve, async () => true)(query, ctx)).toBe(false)
    expect(resolve).toHaveBeenCalledWith(query, 'foreign')
    expect(query.mock.calls.some(([sql]) => sql.includes('FOR UPDATE'))).toBe(false)
  })
})
