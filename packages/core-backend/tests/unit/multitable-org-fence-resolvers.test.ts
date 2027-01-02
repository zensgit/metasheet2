import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { Request, Router } from 'express'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { poolManager } from '../../src/integration/db/connection-pool'
import { EventBus } from '../../src/integration/events/event-bus'
import { signInboundWebhookBody } from '../../src/multitable/automation-inbound-webhook'
import { deriveCapabilities, type ResolvedRequestAccess } from '../../src/multitable/access'
import { resolveCrossBaseWriteAuthority } from '../../src/multitable/cross-base-write-authority'
import {
  filterReadableSheetRowsForAccess, resolveBaseReadable, resolveBaseReadableForAccess, resolveBaseWritable,
  resolveCopyTargetWritable, resolveReadableSheetIds, resolveSheetCapabilities, resolveSheetCapabilitiesForAccess,
  resolveSheetReadableCapabilities,
} from '../../src/multitable/permission-service'
import { resolveSheetCapabilitiesForUser } from '../../src/multitable/sheet-capabilities'
import { assertSheetLive, isSheetLive, loadSheetLiveness, loadSheetLivenessBatch } from '../../src/multitable/sheet-liveness'
import { AutomationExecutor } from '../../src/multitable/automation-executor'
import { AutomationService } from '../../src/multitable/automation-service'
import { DingTalkGroupDestinationService } from '../../src/multitable/dingtalk-group-destination-service'
import { createAutomationRoutes } from '../../src/routes/automation'
import { BASES_OF_ORG_SQL, SHEETS_OF_ORG_SQL } from '../../src/org/object-org'
import { ORG_OF_SHEET } from '../../src/org/reference-wall'
import { apiTokensRouter } from '../../src/routes/api-tokens'
import { univerMetaRouter } from '../../src/routes/univer-meta'
import { BulkFillJobService } from '../../src/services/ai-bulk-job-service'

const strict = vi.hoisted(() => ({ on: true }))
vi.mock('../../src/org/multi-org-mode', async (original) => ({
  ...await original<typeof import('../../src/org/multi-org-mode')>(),
  isMultiOrgStrict: () => strict.on,
}))
vi.mock('../../src/rbac/service', async (original) => ({
  ...await original<typeof import('../../src/rbac/service')>(),
  isAdmin: vi.fn(async (id: string) => id === 'admin'),
  listUserPermissions: vi.fn(async () => ['multitable:read']),
}))

const single = 'SELECT deleted_at FROM meta_sheets WHERE id = $1'
const batch = 'SELECT id, deleted_at FROM meta_sheets WHERE id = ANY($1::text[])'
const owner = 'SELECT owner_id FROM meta_bases WHERE id = $1 AND deleted_at IS NULL'
const statements: Array<{ sql: string; params: unknown[] }> = []
const orgs = new Map([['trigger', 'org-a'], ['sheet-a', 'org-a'], ['sheet-b', 'org-b'], ['deleted-b', 'org-b'], ['base-a', 'org-a'], ['base-b', 'org-b']])

async function query(sql: string, params: unknown[] = []) {
  statements.push({ sql: sql.replace(/\s+/g, ' ').trim(), params })
  const id = String(params[0])
  if (sql === SHEETS_OF_ORG_SQL || sql === BASES_OF_ORG_SQL) {
    return { rows: (params[0] as string[]).filter(key => orgs.get(key) === params[1]).map(key => ({ id: key })) }
  }
  if (sql.startsWith('SELECT b.id FROM meta_bases') && sql.endsWith(ORG_OF_SHEET)) {
    const org = orgs.get(String(params[1]))
    return { rows: (params[0] as string[]).filter(key => org && orgs.get(key) === org).map(key => ({ id: key })) }
  }
  if (sql.startsWith('SELECT b.org_id FROM meta_sheets')) return { rows: [{ org_id: orgs.get(id) }] }
  if (sql.startsWith('SELECT base_id FROM meta_sheets')) return { rows: [{ base_id: id.replace('sheet-', 'base-') }] }
  if (sql === owner) return { rows: [{ owner_id: 'reader' }] }
  if (sql.startsWith('SELECT id FROM meta_bases')) return { rows: [{ id }] }
  if (sql === single) return { rows: [{ deleted_at: id === 'deleted-b' ? 'deleted' : null }] }
  if (sql === batch) return { rows: (params[0] as string[]).map(key => ({ id: key, deleted_at: key === 'deleted-b' ? 'deleted' : null })) }
  return { rows: [] }
}

beforeEach(() => {
  statements.length = 0
  strict.on = true
})

const reader = { userId: 'reader', permissions: ['multitable:read', 'multitable:base:read'], isAdminRole: false }
const admin = { ...reader, userId: 'admin', isAdminRole: true }
const empty = deriveCapabilities([], false)

function approvalRows(sql: string) {
  if (sql.includes('FROM user_permissions')) return [{ permission_code: 'approvals:read' }]
  if (sql.includes('FROM users WHERE')) return [{ role: 'admin', is_admin: true }]
  if (sql.includes('FROM approval_templates')) {
    return [{ inside: true, active_version_id: 'v1', form_schema: { fields: [
      { id: 'f1' }, { id: 'link', type: 'record-link', props: { baseId: 'base-b', sheetId: 'sheet-b' } },
    ] } }]
  }
}

const writeback = {
  mode: 'update', recordLinkFieldId: 'link', sourceTemplateVersionId: 'v1',
  mappings: [{ formFieldId: 'f1', targetFieldId: 't1', targetType: 'text' }],
}

describe.each([
  { who: 'foreign member', access: { ...reader, authenticatedTenantId: 'org-a' }, inside: false },
  { who: 'foreign administrator', access: { ...admin, authenticatedTenantId: 'org-a' }, inside: false },
  { who: 'no organization', access: reader, inside: false },
  { who: 'own member', access: { ...reader, authenticatedTenantId: 'org-b' }, inside: true },
  { who: 'own administrator', access: { ...admin, authenticatedTenantId: 'org-b' }, inside: true },
])('$who', ({ access, inside }: { access: ResolvedRequestAccess; inside: boolean }) => {
  const req = {
    user: { id: access.userId, perms: access.permissions, roles: access.isAdminRole ? ['admin'] : [], tenantId: 'org-b' },
    authenticatedTenantId: access.authenticatedTenantId,
  } as Request

  it('resolves one sheet before looking up grants or liveness', async () => {
    const result = await resolveSheetCapabilitiesForAccess(query, 'sheet-b', access)
    if (!inside) {
      expect(result).toEqual({
        access, capabilities: empty, capabilityOrigin: { source: 'global-rbac', hasSheetAssignments: false }, sheetLiveness: 'absent',
      })
      expect(statements).toEqual(access.authenticatedTenantId
        ? [{ sql: SHEETS_OF_ORG_SQL, params: [['sheet-b'], access.authenticatedTenantId] }] : [])
    }
    expect(result.capabilities.canRead).toBe(inside)
    expect(result.sheetLiveness).toBe(inside ? 'live' : 'absent')
    expect(await resolveSheetCapabilities(req, query, 'sheet-b')).toEqual(result)
    expect(await resolveSheetReadableCapabilities(req, query, 'sheet-b')).toEqual(result)
  })

  it('applies the same boundary to user-keyed capabilities', async () => {
    const result = await resolveSheetCapabilitiesForUser(query, 'sheet-b', access.userId, access.authenticatedTenantId)
    expect(result.capabilities.canRead).toBe(inside)
    if (!inside) expect(result).toEqual({ capabilities: empty, isAdminRole: false, permissions: [] })
  })

  it('filters before the administrator shortcut and all sheet-grant lookups', async () => {
    const rows = [{ id: 'sheet-b', n: 1 }, { id: 'sheet-a', n: 2 }, { id: 'sheet-b', n: 3 }]
    const visible = rows.filter(row => orgs.get(row.id) === access.authenticatedTenantId)
    expect(await filterReadableSheetRowsForAccess(query, rows, access)).toEqual(visible)
    expect(await resolveReadableSheetIds(req, query, rows.map(row => row.id))).toEqual(new Set(visible.map(row => row.id)))
    for (const { sql, params } of statements) {
      if (sql !== SHEETS_OF_ORG_SQL) expect(params.flat()).not.toContain(inside ? 'sheet-a' : 'sheet-b')
    }
  })

  it('checks the target base before the owner, global grant and copy administrator paths', async () => {
    expect(await resolveBaseReadableForAccess(query, ' base-b ', access)).toBe(inside)
    expect(await resolveBaseReadable(req, query, ' base-b ')).toBe(inside)
    expect(await resolveCopyTargetWritable(access, query, ' base-b ')).toBe(inside)
    expect(await resolveBaseWritable('reader', query, ' base-b ', access)).toBe(inside)
    const result = await resolveCrossBaseWriteAuthority({
      actorId: 'reader', sourceSheetId: 'sheet-b', targetBaseId: 'base-b', declaredBaseClaim: 'base-b', queryFn: query, access,
    })
    expect(result.ok).toBe(inside)
    if (!inside) expect(statements.every(s => s.sql === BASES_OF_ORG_SQL)).toBe(true)
  })

  it('treats foreign live and deleted sheets alike in both liveness forms', async () => {
    expect(await loadSheetLiveness(query, 'sheet-b', access)).toBe(inside ? 'live' : 'absent')
    expect(await isSheetLive(query, 'sheet-b', access)).toBe(inside)
    await expect(assertSheetLive(query, 'deleted-b', access)).rejects.toMatchObject({ code: inside ? 'SHEET_DELETED' : 'NOT_FOUND' })
    const ids = ['sheet-a', 'sheet-b', 'deleted-b', '', 'sheet-b']
    expect(await loadSheetLivenessBatch(query, ids, access)).toEqual(new Map([
      ['sheet-a', access.authenticatedTenantId === 'org-a' ? 'live' : 'absent'],
      ['sheet-b', inside ? 'live' : 'absent'], ['deleted-b', inside ? 'deleted' : 'absent'], ['', 'absent'],
    ]))
    if (!access.authenticatedTenantId) expect(statements).toEqual([])
  })
})

it('checks the copy target organization before consulting the role and only once on either path', async () => {
  for (const actor of [reader, admin]) {
    for (const org of ['org-a', 'org-b']) {
      statements.length = 0
      const role = vi.fn(() => actor.isAdminRole)
      const access = { ...actor, authenticatedTenantId: org, get isAdminRole() { return role() } }
      expect(await resolveCopyTargetWritable(access, query, 'base-b')).toBe(org === 'org-b')
      expect(role).toHaveBeenCalledTimes(org === 'org-b' ? 1 : 0)
      expect(statements.filter(s => s.sql === BASES_OF_ORG_SQL)).toHaveLength(1)
    }
  }
})

it('keeps storage ids ahead of every organization lookup', async () => {
  const storage = 'sht_el_res_' + 'a'.repeat(32)
  const access = { ...admin, authenticatedTenantId: 'org-b' }
  expect((await resolveSheetCapabilitiesForAccess(query, storage, access)).capabilities).toEqual(empty)
  expect((await resolveSheetCapabilitiesForUser(query, storage, 'admin', 'org-b')).capabilities).toEqual(empty)
  expect(await resolveReadableSheetIds(undefined, query, [storage], access)).toEqual(new Set())
  expect(await filterReadableSheetRowsForAccess(query, [{ id: storage }], access)).toEqual([])
  expect(statements).toEqual([])
})

it('uses the starting organization only without a session and denies unbound base writes', async () => {
  const acting = { actingOrgId: 'org-b' }
  expect((await resolveSheetCapabilitiesForUser(query, 'sheet-b', 'reader', undefined, acting)).capabilities.canRead).toBe(true)
  expect((await resolveSheetCapabilitiesForUser(query, 'sheet-b', 'reader', 'org-a', acting)).capabilities).toEqual(empty)
  expect(await resolveBaseWritable('reader', query, 'base-b')).toBe(false)
  expect(await loadSheetLiveness(query, 'sheet-b')).toBe('live')
})

it('propagates errors of the organization lookup', async () => {
  const fail = async () => { throw new Error('organization unavailable') }
  const access = { ...admin, authenticatedTenantId: 'org-b' }
  await expect(filterReadableSheetRowsForAccess(fail, [{ id: 'sheet-b' }], access)).rejects.toThrow('organization unavailable')
  await expect(resolveReadableSheetIds(undefined, fail, ['sheet-b'], access)).rejects.toThrow('organization unavailable')
  await expect(resolveSheetCapabilitiesForAccess(fail, 'sheet-b', access)).rejects.toThrow('organization unavailable')
  await expect(resolveCopyTargetWritable(access, fail, 'base-b')).rejects.toThrow('organization unavailable')
  await expect(loadSheetLivenessBatch(fail, ['sheet-b'], access)).rejects.toThrow('organization unavailable')
})

it('preserves the captured permission statements and parameters in compatibility mode', async () => {
  strict.on = false
  const captures = JSON.parse(readFileSync(join(__dirname, '../fixtures/attendance-mirror-fence-off-byte-identity.json'), 'utf8'))
  const id = 'sht_aoi13_identity_plain'
  const access = { ...reader, userId: 'u_aoi13_reader', authenticatedTenantId: 'org-aoi13-identity', permissions: ['multitable:read'] }
  await filterReadableSheetRowsForAccess(query, [{ id }], access)
  await resolveSheetCapabilitiesForAccess(query, id, access)
  await resolveReadableSheetIds(undefined, query, [id], access)
  await resolveSheetCapabilitiesForUser(query, id, access.userId, access.authenticatedTenantId)
  expect(statements).toEqual([1, 2, 3, 4].flatMap(n => captures[`gate${n}:reader:org:plain`].statements))
})

it('preserves the base and liveness statements in compatibility mode', async () => {
  strict.on = false
  await resolveBaseReadableForAccess(query, 'base-b', reader)
  await resolveBaseWritable('reader', query, 'base-b')
  await resolveCopyTargetWritable(admin, query, 'base-b')
  await assertSheetLive(query, 'sheet-b', {})
  await isSheetLive(query, 'sheet-b', {})
  await loadSheetLivenessBatch(query, ['sheet-b', 'sheet-b', 'sheet-a'], {})
  expect(statements).toEqual([
    { sql: owner, params: ['base-b'] }, { sql: owner, params: ['base-b'] },
    {
      sql: 'SELECT DISTINCT permission_code AS code FROM ( SELECT up.permission_code FROM user_permissions up WHERE up.user_id = $1 UNION ALL SELECT rp.permission_code FROM user_roles ur JOIN role_permissions rp ON rp.role_id = ur.role_id WHERE ur.user_id = $1 ) t',
      params: ['reader'],
    },
    { sql: 'SELECT id FROM meta_bases WHERE id = $1 AND deleted_at IS NULL', params: ['base-b'] },
    { sql: single, params: ['sheet-b'] }, { sql: single, params: ['sheet-b'] },
    { sql: batch, params: [['sheet-b', 'sheet-a']] },
  ])
})

describe('automation organization scope', () => {
  function rulesOn(sheetIds: string[], failFence = false) {
    const db = {
      selectFrom: vi.fn().mockReturnThis(),
      selectAll: vi.fn().mockReturnThis(),
      where: vi.fn().mockReturnThis(),
      orderBy: vi.fn().mockReturnThis(),
      execute: async () => sheetIds.map((sheet_id) => ({ id: `rule-${sheet_id}`, sheet_id, enabled: true })),
    }
    return new AutomationService(new EventBus(), db as never, async (sql, params = []) => {
      if (sql.includes('FROM approval_instances')) {
        expect(sql).toContain('org_id')
        return { rows: [{ bound: false, org_id: params[0] === 'instance-b' ? 'org-b' : null }] }
      }
      if (params[0] === 'unbound' && sql.startsWith('SELECT b.org_id')) return { rows: [] }
      if (params[0] === 'unbound' && sql.startsWith('SELECT deleted_at')) return { rows: [{ deleted_at: null }] }
      if (failFence && sql === SHEETS_OF_ORG_SQL) throw new Error('sheet organization lookup failed')
      return query(sql, params)
    })
  }

  it('uses the approval instance organization across the whole rule batch', async () => {
    const service = rulesOn(['sheet-a', 'sheet-b', 'deleted-b'])
    const completed = await service.loadEnabledApprovalCompletedRules('template', 'instance-b')
    expect(completed.map((rule) => rule.sheet_id)).toEqual(['sheet-b'])
    await expect(service.loadEnabledApprovalTaskCreatedRules('template', 'unbound')).resolves.toEqual([])
    await expect(service.loadEnabledApprovalCompletedRules('template')).resolves.toEqual([])
  })

  it('checks integration rules against the tenant of the completed job', async () => {
    const rules = await rulesOn(['sheet-a', 'sheet-b']).loadEnabledIntegrationRunFinishedRules('job', 'org-a')
    expect(rules.map(rule => rule.sheet_id)).toEqual(['sheet-a'])
  })

  it('propagates a failed batch fence instead of dispatching unchecked rules', async () => {
    const service = rulesOn(['sheet-b'], true)
    await expect(service.loadEnabledApprovalTaskCreatedRules('template', 'instance-b'))
      .rejects.toThrow('sheet organization lookup failed')
  })

  it('requires the verified session organization on a signed webhook', async () => {
    const service = rulesOn(['sheet-b'])
    const secret = randomUUID()
    vi.spyOn(service, 'getRule').mockResolvedValue({
      ...((await service.listRules('sheet-b'))[0]), trigger_type: 'webhook.received', trigger_config: { secret },
    })
    const execute = vi.spyOn(service, 'executeRule').mockResolvedValue({ id: 'run' } as never)
    const body = Buffer.from('{}')
    const headers = { 'x-ms-webhook-timestamp': '1', 'x-ms-webhook-signature': signInboundWebhookBody(body, secret, 1) }
    const send = (authenticatedTenantId?: string) => service.handleInboundWebhook('rule', body, {}, headers, 1000, { authenticatedTenantId })
    expect((await send('org-a')).accepted).toBe(false)
    expect((await send()).accepted).toBe(false)
    expect(execute).not.toHaveBeenCalled()
    expect((await send('org-b')).accepted).toBe(true)
  })

  it('loads record triggers only for sheets with a resolved organization', async () => {
    await expect(rulesOn(['sheet-a']).loadEnabledRules('sheet-a')).resolves.toMatchObject([{ sheet_id: 'sheet-a' }])
    await expect(rulesOn(['unbound']).loadEnabledRules('unbound')).resolves.toEqual([])
  })

  it('checks both the rule and linked writeback sheet before exposing the target schema to an admin', async () => {
    const templateId = randomUUID()
    const service = new AutomationService(new EventBus(), {} as never, async (sql, params) => {
      const rows = approvalRows(sql)
      return rows ? { rows } : query(sql, params)
    })
    const save = (sheet: string) => service.createRule(sheet, {
      triggerType: 'approval.completed', triggerConfig: { templateId }, createdBy: 'admin',
      actionType: 'write_approval_form_values', actionConfig: writeback,
    })
    await expect(save('sheet-a')).rejects.toThrow('target sheet is unavailable')
    await expect(save('unbound')).rejects.toThrow('target sheet is unavailable')
    expect(statements.some(({ sql }) => sql.includes('FROM meta_fields'))).toBe(false)
    await expect(save('sheet-b')).rejects.toThrow('unknown_target_field')
  })

  it('treats a foreign overview like a missing writeback target on create and edit', async () => {
    const target = 'sheet_123456789012345678901234'
    const db = {
      insertInto: vi.fn().mockReturnThis(), values: vi.fn().mockReturnThis(), updateTable: vi.fn().mockReturnThis(),
      set: vi.fn().mockReturnThis(), where: vi.fn().mockReturnThis(), returningAll: vi.fn().mockReturnThis(),
      execute: async () => [{ id: 'rule', enabled: false }],
    }
    const service = new AutomationService(new EventBus(), db as never, async (sql, params = []) => {
      const named = Array.isArray(params[0]) && params[0].includes(target)
      if (named && sql === SHEETS_OF_ORG_SQL && params[1] === 'org-b') return { rows: [{ id: target }] }
      if (named && sql.endsWith(ORG_OF_SHEET) && params[1] === 'sheet-b') return { rows: [{ id: target }] }
      if (named && sql.startsWith('SELECT 1 FROM meta_sheets')) return { rows: [{}] }
      if (sql.startsWith('SELECT 1 FROM approval_templates')) return { rows: [{}] }
      if (named && sql.includes("->> 'system_kind'")) return { rows: [{ id: target }] }
      // The record and the columns of the target are there, in the organization of their sheet only.
      if (sql.startsWith('SELECT count(*)::int AS found')) return { rows: [{ found: params[2] === 'org-b' ? JSON.parse(String(params[0])).length : 0 }] }
      return query(sql, params)
    })
    const shape = (targetSheetId: string) => {
      const config = {
        templateId: 'template', formDataMapping: { title: 'title' },
        resultWriteback: { targetBaseId: 'base-b', targetSheetId, targetRecordId: 'record', statusField: 'status' },
      }
      return { actionType: 'start_approval', actionConfig: config, actions: [{ type: 'start_approval' as const, config }] }
    }
    const create = (sheet: string, targetId: string) => service.createRule(sheet, {
      triggerType: 'record.created', createdBy: 'admin', executionMode: 'workflow_job_v1', enabled: false, ...shape(targetId),
    })
    strict.on = false
    // The stored rule names the sheet of the other organization, 'missing' is what the edit adds.
    const saved = JSON.parse(JSON.stringify(await create('sheet-a', 'missing')).replaceAll('missing', target))
    strict.on = true
    db.insertInto.mockClear()
    vi.spyOn(service, 'getRule').mockResolvedValue(saved)
    const refusal = { code: 'CROSS_ORG_REFERENCE', statusCode: 422 }
    for (const id of [target, 'missing']) {
      await expect(create('sheet-a', id)).rejects.toMatchObject(refusal)
      await expect(service.updateRule(saved.id, 'sheet-a', shape(id), 'admin')).rejects.toMatchObject(refusal)
    }
    const toggle = (enabled: boolean) => service.updateRule(saved.id, 'sheet-a', { enabled }, 'admin')
    await expect(toggle(true)).rejects.toMatchObject(refusal)
    expect(db.insertInto).not.toHaveBeenCalled()
    expect(db.updateTable).not.toHaveBeenCalled()
    await expect(toggle(false)).resolves.toMatchObject({ id: 'rule', enabled: false })
    await expect(create('sheet-b', target)).rejects.toMatchObject({ code: 'STOCK_PREP_OVERVIEW_READ_ONLY' })
  })

  it('keeps retry and resume bound to the original run sheet when the rule has changed sheets', async () => {
    const service = rulesOn(['sheet-b'])
    const rule = (await service.listRules('sheet-b'))[0]
    // 'trigger' is another sheet of the organization of the run.
    const current = vi.spyOn(service, 'getRule').mockResolvedValue({ ...rule, sheet_id: 'trigger' })
    vi.spyOn(service.logs, 'getById').mockResolvedValue({
      id: 'run', sheetId: 'sheet-a', ruleId: rule.id, status: 'failed', steps: [],
      triggerEvent: { recordId: 'r' }, triggeredAt: new Date().toISOString(),
    } as never)
    vi.spyOn(service['approvalBridgeService'], 'hasCreatedApprovalForAnyExecution').mockResolvedValue(false)
    vi.spyOn(service['suspensionService'], 'findByToken').mockResolvedValue({
      sheetId: 'sheet-a', ruleId: rule.id, status: 'pending', resumeCursor: { kind: 'top_level' },
      actionFingerprint: { count: 0, hash: '' },
    } as never)
    const check = async (id?: string | null) => id === 'sheet-a'
    const missing = { status: 409, code: 'RULE_MISSING_OR_DISABLED' }
    await expect(service.resumeExecution('pending', 'admin', check, { authenticatedTenantId: 'org-a' })).resolves.toMatchObject(missing)
    await expect(service.retryExecution('run', 'admin', check, { authenticatedTenantId: 'org-a' })).resolves.toMatchObject(missing)
    // For nobody's organization, and for another, the suspended run is not there, whatever the check of the route says.
    for (const access of [undefined, { authenticatedTenantId: 'org-b' }]) {
      await expect(service.resumeExecution('pending', 'admin', check, access)).resolves.toMatchObject({ status: 404, code: 'NOT_FOUND' })
    }
    // Nor is it there for its own one when the rule is on a sheet of the other.
    current.mockResolvedValue(rule)
    await expect(service.resumeExecution('pending', 'admin', check, { authenticatedTenantId: 'org-a' })).resolves.toMatchObject({ status: 404, code: 'NOT_FOUND' })
  })

  it('scopes cross-base writes to the trigger sheet even when the actor owns both target bases', async () => {
    const queryFn = async (sql: string, params: unknown[] = []) => {
      if (params[0] === 'trigger' && sql.startsWith('SELECT base_id FROM meta_sheets')) return { rows: [{ base_id: 'base-trigger' }] }
      return query(sql, params)
    }
    const executor = new AutomationExecutor({ eventBus: new EventBus(), queryFn })
    const gate = (sheet: string, base: string) => executor.evaluateCrossBaseWriteGate(queryFn, 'reader', 'trigger', sheet, base)
    await expect(gate('sheet-a', 'base-a')).resolves.toMatchObject({ crossBase: true, ok: true })
    await expect(gate('sheet-b', 'base-b')).resolves.toMatchObject({ crossBase: true, ok: false })
  })

  it('keeps the initiating organization through target resolution and base authority', async () => {
    const executor = new AutomationExecutor({ eventBus: new EventBus(), queryFn: query })
    for (const access of [{ authenticatedTenantId: 'org-a' }, { actingOrgId: 'org-a' }]) {
      const gate = await executor.evaluateCrossBaseWriteGate(query, 'reader', 'trigger', 'sheet-a', 'base-a', access)
      expect(gate).toEqual({ crossBase: true, ok: true })
    }
    expect(statements.filter(s => s.sql.startsWith('SELECT b.org_id'))).toHaveLength(0)
    expect(statements.filter(s => s.sql === BASES_OF_ORG_SQL).map(s => s.params)).toEqual([
      [['base-a'], 'org-a'], [['base-a'], 'org-a'],
    ])
  })
})

describe('sheet routes with a verified session', () => {
  afterEach(() => {
    vi.restoreAllMocks()
    vi.unstubAllEnvs()
  })

  // Invoke the registered handler after authentication, with an unverified tenant hint as a negative control.
  async function call(router: Router, method: 'post' | 'get', path: string, authenticatedTenantId?: string, sheetId = 'archived') {
    type Route = { path: string; methods: Record<string, boolean>; stack: Array<{ handle(req: unknown, res: unknown): unknown }> }
    const route = (router.stack as unknown as Array<{ route?: Route }>).find(l => l.route?.path === path && l.route.methods[method])?.route
    if (!route) throw new Error(path)
    const res = {
      statusCode: 200, body: undefined as unknown,
      status(code: number) { this.statusCode = code; return this },
      json(body: unknown) { this.body = body; return this },
    }
    await route.stack[route.stack.length - 1].handle({
      user: { id: 'admin', roles: ['admin'], tenantId: 'owner' }, authenticatedTenantId,
      params: { sheetId, executionId: 'run' }, query: { sheetId }, headers: { 'x-tenant-id': 'owner' },
      body: path.endsWith('/fwb/confirm') ? { templateId: randomUUID(), ...writeback } : { confirmSideEffects: true },
    }, res)
    return { status: res.statusCode, body: res.body }
  }

  function setupPool() {
    const query = vi.fn(async (sql: string, params: unknown[] = []) => {
      if (sql === SHEETS_OF_ORG_SQL) return { rows: params[1] === 'owner' ? (params[0] as string[]).filter(id => id === 'archived' || id === 'active').map(id => ({ id })) : [] }
      const rows = approvalRows(sql)
      if (rows) return { rows }
      if (sql.startsWith('SELECT base_id FROM meta_sheets') && params[0] === 'sheet-b') return { rows: [{ base_id: 'base-b' }] }
      const id = params[0]
      if (id === 'archived' || id === 'active') {
        const sheet = { id, base_id: 'base', name: 'Sheet', description: null, deleted_at: id === 'active' ? null : '2026-01-01' }
        if (sql.startsWith('SELECT deleted_at FROM meta_sheets') || sql.startsWith('SELECT id, base_id, name, description, deleted_at FROM meta_sheets')) return { rows: [sheet] }
        if (sql.startsWith('UPDATE meta_sheets SET deleted_at = NULL')) return { rows: [{ ...sheet, deleted_at: null }] }
      }
      return { rows: [] }
    })
    const transaction = vi.fn(async (work: (tx: { query: typeof query }) => Promise<unknown>) => work({ query }))
    vi.spyOn(poolManager, 'get').mockReturnValue({ query, transaction } as never)
    return transaction
  }

  it('restores only an administrator’s own deleted sheet', async () => {
    const transaction = setupPool()
    const router = univerMetaRouter()
    const restore = (org?: string, sheetId?: string) => call(router, 'post', '/sheets/:sheetId/restore', org, sheetId)
    const missing = await restore('owner', 'missing')
    expect(missing.status).toBe(404)
    const absent = { status: 404, body: { ok: false, error: { code: 'NOT_FOUND', message: 'No deleted sheet to restore: archived' } } }
    expect(await restore('other')).toEqual(absent)
    expect(await restore()).toEqual(absent)
    expect(transaction).not.toHaveBeenCalled()
    expect((await restore('owner')).status).toBe(200)
    expect(transaction).toHaveBeenCalledTimes(1)
  })

  it('treats a run outside the session organization as missing before retry', async () => {
    setupPool()
    const service = new AutomationService(new EventBus(), {} as never, query)
    vi.spyOn(service.logs, 'getById').mockResolvedValue({ sheetId: 'active', status: 'success' } as never)
    const router = createAutomationRoutes(service)
    const retry = (org?: string) => call(router, 'post', '/automation-executions/:executionId/retry', org)
    expect((await retry('other')).status).toBe(404)
    expect((await retry()).status).toBe(404)
    expect((await retry('owner')).status).toBe(409)
  })

  it('propagates a failed organization lookup when naming executions', async () => {
    setupPool()
    const db = { selectFrom: () => { throw new Error('execution name lookup failed') } }
    const service = new AutomationService(new EventBus(), db as never, query)
    vi.spyOn(service.logs, 'listExecutions').mockResolvedValue([{
      id: 'run', sheetId: 'active', ruleId: 'rule', status: 'success', steps: [],
    } as never])
    const reply = await call(createAutomationRoutes(service), 'get', '/automation-executions', 'owner', 'active')
    expect(reply).toMatchObject({ status: 500, body: { ok: false, error: { code: 'LOG_READ_FAILED' } } })
  })

  it('answers a confirmation for a linked sheet outside the organization as an unavailable target', async () => {
    vi.stubEnv('APPROVAL_FWB_WRITEBACK_ENABLED', 'true')
    setupPool()
    const router = createAutomationRoutes({} as never)
    const reply = await call(router, 'post', '/sheets/:sheetId/automations/fwb/confirm', 'owner', 'active')
    expect(reply).toEqual({
      status: 404, body: { ok: false, error: { code: 'FWB_TARGET_UNAVAILABLE', message: 'Target sheet is unavailable' } },
    })
  })

  it('uses the verified organization when listing a sheet’s notification destinations', async () => {
    setupPool()
    const list = vi.spyOn(DingTalkGroupDestinationService.prototype, 'listDestinations').mockResolvedValue([])
    const router = apiTokensRouter()
    const destinations = (org?: string) => call(router, 'get', '/api/multitable/dingtalk-groups', org, 'active')
    expect((await destinations('other')).status).toBe(404)
    expect((await destinations()).status).toBe(404)
    expect(list).not.toHaveBeenCalled()
    expect((await destinations('owner')).status).toBe(200)
    expect(list).toHaveBeenCalledTimes(1)
  })
})

it.each(['org-a', 'org-b', undefined])('checks the queued plan’s organization %s before processing rows', async (authenticatedTenantId) => {
  const pool = {
    query: vi.fn(async (sql: string, params: unknown[] = []) => {
      if (sql === SHEETS_OF_ORG_SQL) return query(sql, params)
      return { rows: [], rowCount: 1 }
    }),
  }
  const worker = new BulkFillJobService({ pool: pool as never, fetchFn: vi.fn() })
  worker.registerPlan('job', {
    authenticatedTenantId, actorId: 'reader', sheetId: 'sheet-b', fieldId: 'field',
    rows: [{ recordId: 'r', prompt: '', version: 1, masked: false }],
  })
  await worker.runJob('job')
  const sql = pool.query.mock.calls.map(([text]) => text)
  expect(sql.some(text => text.includes('SELECT status FROM'))).toBe(authenticatedTenantId === 'org-b')
  expect(sql.some(text => text.includes("SET status = 'errored'"))).toBe(authenticatedTenantId !== 'org-b')
})
