import { createHash } from 'node:crypto'
import { describe, expect, it, vi } from 'vitest'

import type { QueryFn } from '../../src/multitable/permission-service'
import { getObjectSheetId } from '../../src/multitable/provisioning'
import {
  enableRecoveryArchiveSheetScope,
  isRecoveryArchiveSheetScopeSetupEnabled,
  readRecoveryArchiveSheetScope,
} from '../../src/multitable/recovery-archive-sheet-scope'

const TENANT = 'tenant-scope'
const PROJECT_NO = 'SYNTHETIC-1'
const PROJECT_ID = `${TENANT}:integration-core`
const OBJECT_ID = `plm_stock_preparation_sandbox_p_${createHash('sha256').update(`${TENANT}:${PROJECT_NO}`).digest('hex').slice(0, 24)}`
const SHEET_ID = getObjectSheetId(PROJECT_ID, OBJECT_ID)
const REGISTERED = { tenant_id: TENANT, project_no: PROJECT_NO, project_id: PROJECT_ID, object_id: OBJECT_ID }

const column = (id: string, locked: boolean, stanza: Record<string, unknown> = { ownership: 'plm_system' }) =>
  ({ id, property: { stockPreparation: stanza, ...(locked ? { humanWriteLock: 'plm_system' } : {}) } })
const LOCKED = [column('key', true), column('qty', true), column('note', false, { ownership: 'human' }),
  column('ext_spec', false, { ownership: 'plm_system', extension: true })]

type World = {
  fields: unknown[]
  registrations: Array<Record<string, unknown>>
  deletedAt: string | null
  base: boolean // a live base without a workspace
  confirmed: boolean
  workspace: string | null // what sheet_workspace answers
}

/** Answers the module's own statements; the SQL itself is proved by the real-database suites. */
function database(overrides: Partial<World> = {}) {
  const world: World = { fields: LOCKED, registrations: [REGISTERED], deletedAt: null, base: true, confirmed: false, workspace: null, ...overrides }
  const log: string[] = []
  const written: unknown[][] = []
  const query = (async (sql: string, params: unknown[] = []) => {
    const answer = (step: string, rows: unknown[]) => {
      log.push(step)
      return { rows, rowCount: rows.length }
    }
    if (sql.includes('INSERT INTO public.stock_prep_archive_sheet_scopes')) {
      if (world.confirmed) return answer('insert', [])
      written.push(params)
      world.confirmed = true
      world.workspace = params[4] as string
      return answer('insert', [{ sheet_id: SHEET_ID }])
    }
    if (sql.includes('INSERT INTO operation_audit_logs')) return answer('audit', [])
    if (sql.includes('sheet_workspace($1)')) return answer('workspace', [{ workspace_id: world.workspace }])
    if (sql.includes('FROM public.stock_prep_archive_sheet_scopes')) return answer('confirmed', world.confirmed ? [{}] : [])
    if (sql.includes('integration_stock_prep_project_target')) {
      return answer(sql.includes('FOR SHARE OF t, r') ? 'registration:locked' : 'registration', world.registrations)
    }
    if (sql.includes('SELECT deleted_at FROM meta_sheets')) return answer('sheet:locked', [{ deleted_at: world.deletedAt }])
    if (sql.includes('SELECT base_id FROM public.meta_sheets')) return answer('sheet', [{ base_id: 'base_legacy' }])
    if (sql.includes('FROM public.meta_fields')) return answer('fields', world.fields)
    if (sql.includes('FROM public.meta_bases')) return answer('base:locked', world.base ? [{ id: 'base_legacy' }] : [])
    throw new Error('Unexpected statement')
  }) as unknown as QueryFn
  const authorize = vi.fn(async () => {
    log.push('authorize')
    return true
  })
  return { world, log, written, query, authorize, actor: { sheetId: SHEET_ID, actorId: 'administrator', authorize } }
}

describe('recovery archive sheet scope', () => {
  it('is switched on by the exact literal only', () => {
    expect(isRecoveryArchiveSheetScopeSetupEnabled({ STOCK_PREP_ARCHIVE_SHEET_SCOPE_SETUP_ENABLED: 'true' })).toBe(true)
    for (const value of [undefined, '', 'false', 'TRUE', ' true', 'true ', '1']) {
      expect(isRecoveryArchiveSheetScopeSetupEnabled({ STOCK_PREP_ARCHIVE_SHEET_SCOPE_SETUP_ENABLED: value })).toBe(false)
    }
  })

  it('locks, judges authority again, stores the registered tenant and audits once', async () => {
    const db = database()
    await expect(enableRecoveryArchiveSheetScope(db.query, db.actor)).resolves.toEqual({ created: true })
    expect(db.log).toEqual(['registration:locked', 'sheet:locked', 'authorize', 'sheet', 'base:locked', 'fields', 'insert', 'workspace', 'audit'])
    expect(db.written).toEqual([[SHEET_ID, 'base_legacy', PROJECT_ID, OBJECT_ID, TENANT, 'administrator']])

    await expect(enableRecoveryArchiveSheetScope(db.query, db.actor)).resolves.toEqual({ created: false })
    expect(db.written).toHaveLength(1)
    expect(db.log.filter(step => step === 'audit')).toHaveLength(1)
  })

  it('refuses when authority was withdrawn while it waited for the locks', async () => {
    const db = database()
    db.authorize.mockResolvedValue(false)
    await expect(enableRecoveryArchiveSheetScope(db.query, db.actor)).rejects.toMatchObject({ code: 'RECOVERY_ARCHIVE_SHEET_SCOPE_DENIED' })
    expect(db.written).toEqual([])
  })

  it('refuses a session of another tenant and does not call its sheet available', async () => {
    const db = database()
    const stranger = { ...db.actor, tenantId: 'another-tenant' }
    await expect(enableRecoveryArchiveSheetScope(db.query, stranger)).rejects.toMatchObject({ code: 'RECOVERY_ARCHIVE_SHEET_SCOPE_DENIED' })
    await expect(readRecoveryArchiveSheetScope(db.query, stranger)).resolves.toBe('unsupported')
    expect(db.written).toEqual([])
    await expect(readRecoveryArchiveSheetScope(db.query, { ...db.actor, tenantId: TENANT })).resolves.toBe('available')
  })

  it.each([
    ['no registration', []],
    ['two registrations', [REGISTERED, REGISTERED]],
    ['a blank tenant', [{ ...REGISTERED, tenant_id: '' }]],
    ['a project handle of another tenant', [{ ...REGISTERED, project_id: 'another-tenant:integration-core' }]],
    ['another project number', [{ ...REGISTERED, project_no: 'SYNTHETIC-2' }]],
    ['a shared master object', [{ ...REGISTERED, object_id: 'plm_stock_preparation_main' }]],
  ])('refuses %s', async (_name, registrations) => {
    const db = database({ registrations })
    await expect(enableRecoveryArchiveSheetScope(db.query, db.actor)).rejects.toMatchObject({ code: 'RECOVERY_ARCHIVE_SHEET_SCOPE_UNSUPPORTED' })
    await expect(readRecoveryArchiveSheetScope(db.query, db.actor)).resolves.toBe('unsupported')
    expect(db.written).toEqual([])
  })

  it.each([
    ['none of its pull columns is locked', [column('key', false), column('qty', false)]],
    ['one of them is not', [column('key', true), column('qty', false)]],
    ['it has none', [column('note', false, { ownership: 'human' })]],
  ])('refuses a registered sheet when %s', async (_name, fields) => {
    const db = database({ fields })
    await expect(enableRecoveryArchiveSheetScope(db.query, db.actor)).rejects.toMatchObject({ code: 'RECOVERY_ARCHIVE_SHEET_SCOPE_COLUMNS_UNLOCKED' })
    await expect(readRecoveryArchiveSheetScope(db.query, db.actor)).resolves.toBe('unlocked')
    expect(db.written).toEqual([])
    expect(db.log).not.toContain('audit')
  })

  it('refuses a deleted sheet and a base that is gone or already has a workspace', async () => {
    const deleted = database({ deletedAt: '2026-12-23T00:00:00.000Z' })
    await expect(enableRecoveryArchiveSheetScope(deleted.query, deleted.actor)).rejects.toMatchObject({ code: 'SHEET_DELETED' })
    const base = database({ base: false })
    await expect(enableRecoveryArchiveSheetScope(base.query, base.actor)).rejects.toMatchObject({ code: 'RECOVERY_ARCHIVE_SHEET_SCOPE_UNSUPPORTED' })
    expect([...deleted.written, ...base.written]).toEqual([])
  })

  it('never revives a confirmation that no longer matches', async () => {
    const db = database({ confirmed: true, workspace: null })
    await expect(readRecoveryArchiveSheetScope(db.query, db.actor)).resolves.toBe('invalid')
    await expect(enableRecoveryArchiveSheetScope(db.query, db.actor)).rejects.toMatchObject({ code: 'RECOVERY_ARCHIVE_SHEET_SCOPE_CHANGED' })
    expect(db.written).toEqual([])
    expect(db.log).not.toContain('audit')
  })

  it('distinguishes a workspace of the base from a confirmed sheet and hides both without authority', async () => {
    const base = database({ workspace: 'base-workspace' })
    await expect(readRecoveryArchiveSheetScope(base.query, base.actor)).resolves.toBe('base')
    const enabled = database({ confirmed: true, workspace: TENANT })
    await expect(readRecoveryArchiveSheetScope(enabled.query, enabled.actor)).resolves.toBe('enabled')
    enabled.authorize.mockResolvedValue(false)
    await expect(readRecoveryArchiveSheetScope(enabled.query, enabled.actor)).rejects.toMatchObject({ code: 'RECOVERY_ARCHIVE_SHEET_SCOPE_DENIED' })
  })
})
