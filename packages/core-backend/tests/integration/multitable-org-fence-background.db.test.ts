import type { Request } from 'express'
import { Kysely, PostgresDialect } from 'kysely'
import { Pool } from 'pg'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'

import type { Database } from '../../src/db/types'
import { eventBus } from '../../src/integration/events/event-bus'
import { buildProductionFwbGateChecks, canUserWriteFwbTargetFields } from '../../src/multitable/approval-fwb-activation'
import { RECORD_LINK_SUBMIT_AUTH_STEPS } from '../../src/multitable/approval-fwb-record-link'
import { AutomationBatchWorker } from '../../src/multitable/automation-batch-worker'
import { AutomationExecutor, type AutomationDeps } from '../../src/multitable/automation-executor'
import { AutomationService } from '../../src/multitable/automation-service'
import { loadAutomationBatchRows } from '../../src/multitable/batch-rows'
import type { QueryFn } from '../../src/multitable/permission-service'
import { bindRecoveryArchiveScopeAuthorization, bindRecoveryArchiveWorkerAuthorization } from '../../src/multitable/recovery-archive-worker-authorization'
import {
  loadDatabaseFreshRecoveryAccess, resolveDatabaseRecoverySheetAuthority, resolveRecoverySheetAuthority,
} from '../../src/multitable/recovery-authorization-stability'
import { STOCK_PREPARATION_PROJECT_OVERVIEW_SYSTEM_KIND } from '../../src/multitable/stock-preparation-overview-contract'
import { authorizeWebhookDeliveryWithQuery, evaluateWebhookOwnerSheetAccess } from '../../src/multitable/webhook-delivery-authority'
import { actingForSheet } from '../../src/org/object-org'
import {
  probeRecordLinkReadableForUser,
  projectRecordLinkFormSnapshotForViewer,
  projectRecordLinkFormSnapshotsForViewerBatch,
} from '../../src/services/approval-record-link-read-projection'
import type { FormSchema } from '../../src/types/approval-product'
import { createMigratedScratchDatabase, type MigratedScratchDatabase } from '../helpers/migrated-scratch-database'

vi.mock('../../src/org/multi-org-mode', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../src/org/multi-org-mode')>(),
  isMultiOrgStrict: () => true,
}))

const baseUrl = process.env.DATABASE_URL
if (!baseUrl && process.env.EXPECT_DB === '1') throw new Error('DATABASE_URL is required when EXPECT_DB=1')
const suite = baseUrl ? describe : describe.skip

suite('organization of multitable work', () => {
  let scratch: MigratedScratchDatabase
  let db: Pool
  const query: QueryFn = (sql, params) => db.query(sql, params)
  const orgA = 'background-a', orgB = 'background-b'
  const baseA = 'base_background_a', baseB = 'base_background_b'
  const sheetA = 'sheet_background_a', sheetB = 'sheet_background_b'
  const adminId = 'background-admin', memberId = 'background-member'
  const permissions = [
    'multitable:read', 'multitable:write', 'multitable:manage-schema', 'multitable:share',
    'multitable:base:read', 'multitable:submit-approval', 'workflow:write',
  ]

  beforeAll(async () => {
    scratch = await createMigratedScratchDatabase(baseUrl!, 'mtwork')
    db = new Pool({ connectionString: scratch.url })
    for (const [org, base, sheet] of [[orgA, baseA, sheetA], [orgB, baseB, sheetB]]) {
      await db.query("INSERT INTO orgs (org_id, origin, created_by) VALUES ($1, 'auto', 'test')", [org])
      await db.query("INSERT INTO meta_bases (id, name, org_id, workspace_id) VALUES ($1, $1, $2, 'work')", [base, org])
      await db.query('INSERT INTO meta_sheets (id, base_id, name) VALUES ($1, $2, $1)', [sheet, base])
    }
    await db.query("INSERT INTO roles (id, name) VALUES ('admin', 'Admin') ON CONFLICT DO NOTHING")
    for (const id of [memberId, adminId]) {
      await db.query(`INSERT INTO users (id, username, email, name, password_hash, role, permissions, is_active, activation_status)
        VALUES ($1, $1, $2, $1, 'x', $3, $4::jsonb, true, 'activated')`,
      [id, id + '@example.test', id === adminId ? 'admin' : 'user', JSON.stringify(permissions)])
      await db.query('INSERT INTO user_orgs (user_id, org_id, is_active) VALUES ($1, $2, true)', [id, orgA])
    }
    await db.query("INSERT INTO user_roles (user_id, role_id) VALUES ($1, 'admin')", [adminId])
  }, 300_000)

  afterAll(async () => {
    await db?.end()
    await scratch?.drop()
  }, 60_000)

  it.each([memberId, adminId])('keeps recovery of related sheets within the source sheet organization for %s', async userId => {
    const org = await actingForSheet(query, sheetA)
    const authority = (sheetId: string) => resolveDatabaseRecoverySheetAuthority(query, sheetId, userId, org)
    const own = await authority(sheetA)
    expect(own.access).toMatchObject({ userId, actingOrgId: orgA })
    expect(own.access.authenticatedTenantId).toBeUndefined()
    expect(own.capabilities.canManageSheetAccess).toBe(true)
    const absent = await authority('absent')
    expect(await authority(sheetB)).toEqual(absent)
    expect(Object.values(absent.capabilities).some(Boolean)).toBe(false)
    expect(absent.access).toMatchObject({ permissions: [], isAdminRole: false })
    expect((await resolveDatabaseRecoverySheetAuthority(query, sheetA, userId)).capabilities.canRead).toBe(false)

    const req = { authenticatedTenantId: orgA, user: { id: userId, perms: permissions } } as Request
    expect((await resolveRecoverySheetAuthority(req, query, sheetA)).capabilities.canRead).toBe(true)
    expect((await resolveRecoverySheetAuthority(req, query, sheetB)).capabilities.canRead).toBe(false)
    const check = bindRecoveryArchiveScopeAuthorization(async (_, __, { access }) => access.actingOrgId === orgA)
    expect(await check(query, { actorId: userId, sheetId: sheetA, baseId: baseA, workspaceId: 'work' })).toBe(true)
  })

  it.each([memberId, adminId])('carries out a restore job only while its actor is a member of the organization of the sheet: %s', async userId => {
    const { recheckAuthority } = bindRecoveryArchiveWorkerAuthorization(async () => true)
    const job = { jobId: 'job', actorId: userId, sheetId: sheetA, baseId: baseA, workspaceId: 'work' }
    const setMembership = (active: boolean) => db.query('UPDATE user_orgs SET is_active = $2 WHERE user_id = $1', [userId, active])
    expect(await recheckAuthority(query, job)).toBe(true)
    expect(await recheckAuthority(query, { ...job, sheetId: sheetB, baseId: baseB })).toBe(false)
    await setMembership(false)
    try {
      expect(await recheckAuthority(query, job)).toBe(false)
    } finally {
      await setMembership(true)
    }
  })

  it('refreshes authority without copying stale session grants or changing the source of the organization', async () => {
    const request = { authenticatedTenantId: orgA, userId: adminId, permissions: ['*:*'], isAdminRole: true }
    const fresh = await loadDatabaseFreshRecoveryAccess(query, memberId, request)
    expect(fresh).toMatchObject({ userId: memberId, authenticatedTenantId: orgA, isAdminRole: false })
    expect(fresh.permissions).not.toContain('*:*')
    expect(fresh.actingOrgId).toBeUndefined()
    expect(await loadDatabaseFreshRecoveryAccess(query, adminId)).toEqual({ userId: '', permissions: [], isAdminRole: false })
  })

  it.each([memberId, adminId])('checks webhook history in the session and deliveries in the bound sheet organization for %s', async userId => {
    const options = { requireManageAutomation: true, refuseHiddenSheet: true }
    const check = (sheetId: string) => evaluateWebhookOwnerSheetAccess(query, userId, sheetId, { ...options, authenticatedTenantId: orgA })
    expect(await check(sheetA)).toMatchObject({ ok: true, access: { authenticatedTenantId: orgA } })
    expect(await check(sheetB)).toEqual(await check('absent'))
    expect(await evaluateWebhookOwnerSheetAccess(query, userId, sheetA, options)).toEqual(await check('absent'))
    const deliver = (sheetId: string, eventSheet = sheetId) => authorizeWebhookDeliveryWithQuery(
      query, { id: 'subscription', createdBy: userId, sheetId }, 'record.created', { sheetId: eventSheet },
    )
    expect(await deliver(sheetA)).toEqual({ deliver: true, payload: { sheetId: sheetA } })
    expect(await deliver(sheetA, sheetB)).toEqual(await deliver(sheetA, 'absent'))
    expect(await deliver('absent')).toEqual({ deliver: false, reason: 'sheet_not_live' })
  })

  it('checks a simulated principal only on a sheet visible in the caller’s session organization', async ({ onTestFinished }) => {
    vi.stubEnv('RBAC_TOKEN_TRUST', 'false')
    onTestFinished(() => { vi.unstubAllEnvs() })
    const { checkSheetContext } = await import('../../src/multitable/context-check')
    const { strictGuardLookups } = await import('../../src/rbac/strict-guard-lookups')
    const lookups = strictGuardLookups(query)
    const check = (baseId: string, sheetId: string, authenticatedTenantId?: string) => checkSheetContext(
      query, { user: { id: adminId, roles: ['admin'] }, authenticatedTenantId } as Request,
      lookups, { kind: 'target', userId: memberId }, { baseId, sheetId },
    )
    const absent = { visibility: 'unknown', context: 'unknown' }
    expect(await check(baseB, sheetB, orgA)).toEqual(absent)
    expect(await check(baseA, sheetA)).toEqual(absent)
    expect(await check(baseA, sheetA, orgA)).toEqual({ visibility: 'allow', context: 'allow' })
  })

  it('checks each approval record link on submit and redacts only unavailable links on detail and list reads', async () => {
    const own = { baseId: baseA, sheetId: sheetA, recordId: 'link-record-a' }
    const other = { baseId: baseB, sheetId: sheetB, recordId: 'link-record-b' }
    await db.query(
      `INSERT INTO meta_records (id, sheet_id, data, version, created_by)
       VALUES ($1, $2, '{}', 1, $5), ($3, $4, '{}', 1, $5)`,
      [own.recordId, sheetA, other.recordId, sheetB, memberId],
    )
    const schema: FormSchema = {
      fields: [
        { id: 'first', type: 'record-link', label: 'First', props: { baseId: baseA, sheetId: sheetA } },
        { id: 'second', type: 'record-link', label: 'Second', props: { baseId: baseB, sheetId: sheetB } },
      ],
    }
    const formSnapshot = { first: { recordId: own.recordId }, second: { recordId: other.recordId } }
    const rows = [{ formSnapshot, templateVersionId: 'v1' }]
    const schemas = new Map([['v1', schema]])
    for (const userId of [memberId, adminId]) {
      const org = { authenticatedTenantId: orgA }
      for (const pin of [own, other, { ...own, sheetId: 'missing' }]) {
        const steps: string[] = []
        expect(await probeRecordLinkReadableForUser(query, { userId, ...pin, ...org }, steps)).toBe(pin === own)
        expect(steps).toEqual(RECORD_LINK_SUBMIT_AUTH_STEPS)
      }
      const expected = { first: formSnapshot.first, second: { inaccessible: true } }
      expect(await projectRecordLinkFormSnapshotForViewer(formSnapshot, schema, userId, query, org)).toEqual(expected)
      expect(await projectRecordLinkFormSnapshotsForViewerBatch(rows, userId, query, schemas, org)).toEqual([expected])
    }
    expect(await probeRecordLinkReadableForUser(query, { userId: adminId, ...own })).toBe(false)
    expect(await projectRecordLinkFormSnapshotsForViewerBatch(rows, adminId, query, schemas))
      .toEqual([{ first: { inaccessible: true }, second: { inaccessible: true } }])
  })

  it('binds approval write-back activation and mapped fields to the rule sheet organization', async () => {
    await db.query(
      `INSERT INTO meta_fields (id, sheet_id, name, type, property, "order")
       VALUES ('write-a', $1, 'Title', 'string', '{}', 1), ('write-b', $2, 'Title', 'string', '{}', 1)`,
      [sheetA, sheetB],
    )
    const org = await actingForSheet(query, sheetA)
    const gates = buildProductionFwbGateChecks({
      queryFn: query,
      ...org,
      isAdminFn: async userId => userId === adminId,
      canReadTemplateFn: async () => true,
    })
    for (const userId of [memberId, adminId]) {
      for (const [sheetId, fieldId] of [[sheetA, 'write-a'], [sheetB, 'write-b'], ['missing', 'missing']]) {
        expect(await gates.canManageSheetAccess(userId, sheetId)).toBe(sheetId === sheetA)
        expect(await gates.canWriteSheet(userId, sheetId, 'update')).toBe(sheetId === sheetA)
        expect(await canUserWriteFwbTargetFields(query, userId, sheetId, [fieldId], 'update', org)).toBe(sheetId === sheetA)
      }
    }
    expect(await canUserWriteFwbTargetFields(query, adminId, sheetA, ['write-a'])).toBe(false)
  })

  it('rejects foreign and unknown sheet and base references before saving a rule or its branch actions', async () => {
    const service = new AutomationService(eventBus, new Kysely<Database>({ dialect: new PostgresDialect({ pool: db }) }), query)
    const create = (sheetId: string, targetBaseId: string) => service.createRule(sheetA, {
      triggerType: 'record.created', actionType: 'create_record', actionConfig: { sheetId, targetBaseId, fields: {} },
      createdBy: adminId, enabled: false,
    })
    const saved = await create(sheetA, baseA)
    const update = (targetSheetId: string, targetBaseId: string) => service.updateRule(saved.id, sheetA, {
      executionMode: 'workflow_job_v1',
      actions: [{ type: 'parallel_branch', config: { joinMode: 'all', branches: [{
        key: 'branch', actions: [{ type: 'update_record', config: { targetSheetId, targetBaseId, targetRecordId: 'record' } }],
      }] } }],
    }, adminId)
    await query("INSERT INTO meta_records (id, sheet_id, data) VALUES ('record', $1, '{}')", [sheetA])
    const refusal = { code: 'CROSS_ORG_REFERENCE', statusCode: 422 }
    for (const [sheet, base] of [[sheetB, baseA], ['missing', baseA], [sheetA, baseB], [sheetA, 'missing']]) {
      await expect(create(sheet, base)).rejects.toMatchObject(refusal)
      await expect(update(sheet, base)).rejects.toMatchObject(refusal)
    }
    expect((await query('SELECT id, actions FROM automation_rules WHERE sheet_id = $1', [sheetA])).rows)
      .toEqual([{ id: saved.id, actions: null }])
    await expect(update(sheetA, baseA)).resolves.toMatchObject({ id: saved.id })
  })

  it.each(['trigger', 'patch', 'group'] as const)('checks the rule’s %s references on create and edit', async kind => {
    const service = new AutomationService(eventBus, new Kysely<Database>({ dialect: new PostgresDialect({ pool: db }) }), query)
    const ids: string[] = []
    for (const [sheet, org] of [[sheetA, orgA], [sheetB, orgB]]) {
      const result = kind === 'group'
        ? await query('INSERT INTO platform_member_groups (name, org_id) VALUES ($1, $2) RETURNING id', [sheet, org])
        : await query("INSERT INTO meta_fields (id, sheet_id, name, type) VALUES ($1, $2, $1, 'string') RETURNING id", [kind + sheet, sheet])
      ids.push(String((result.rows[0] as { id: string }).id))
    }
    const config = (id: string) => kind === 'group'
      ? { actionType: 'send_dingtalk_person_message', actionConfig: { memberGroupIds: [id], titleTemplate: 'Title', bodyTemplate: 'Body' } }
      : { actionType: 'update_record', triggerConfig: kind === 'trigger' ? { fieldId: id } : {}, actionConfig: { fields: { [kind === 'patch' ? id : ids[0]]: 'value' } } }
    const create = (id: string) => service.createRule(sheetA, {
      triggerType: 'record.updated', ...config(id), createdBy: adminId, enabled: false,
    })
    const saved = await create(ids[0])
    const before = await query('SELECT id, trigger_config, action_config FROM automation_rules WHERE sheet_id = $1 ORDER BY id', [sheetA])
    for (const id of [ids[1], 'missing']) {
      const refusal = { code: kind === 'group' ? 'PRINCIPAL_NOT_IN_ORG' : 'CROSS_ORG_REFERENCE', statusCode: 422 }
      await expect(create(id)).rejects.toMatchObject(refusal)
      await expect(service.updateRule(saved.id, sheetA, config(id), adminId)).rejects.toMatchObject(refusal)
    }
    expect((await query('SELECT id, trigger_config, action_config FROM automation_rules WHERE sheet_id = $1 ORDER BY id', [sheetA])).rows).toEqual(before.rows)
  })

  it('treats a cross-organization automation target as a missing sheet before checking the base claim', async () => {
    const executor = new AutomationExecutor({ queryFn: query, eventBus })
    // A button and a background run alike act for the organization of the sheet the rule is on.
    expect(await actingForSheet(query, sheetA)).toEqual({ actingOrgId: orgA })
    const context = {
      executionId: 'execution', ruleId: 'rule', sheetId: sheetA, recordId: '', recordData: {},
      ruleCreatedBy: adminId, actorId: adminId, triggerEvent: {},
    }
    const resolve = (sheetId: string) => executor.resolveCrossBaseWriteTarget(query, sheetA, sheetId, sheetId === sheetA ? baseA : baseB)
    expect(await resolve(sheetA)).toEqual({ crossBase: false })
    // In one's own organization a rule is told that this sheet is read only; here it must read like any missing sheet.
    const overviewB = `sheet_${'b'.repeat(24)}`
    await query('INSERT INTO meta_sheets (id, base_id, name, system_kind) VALUES ($1, $2, $1, $3)',
      [overviewB, baseB, STOCK_PREPARATION_PROJECT_OVERVIEW_SYSTEM_KIND])
    for (const id of [sheetB, overviewB, 'missing']) {
      const step = await executor.runSingleAction({ type: 'create_record', config: { sheetId: id, fields: {} } }, context)
      expect(step).toMatchObject({ status: 'failed', error: `Cross-base write target sheet ${id} is missing or soft-deleted (no resolvable base)` })
      expect(await resolve(id)).toEqual({
        crossBase: true, resolved: false,
        error: `Cross-base write target sheet ${id} is missing or soft-deleted (no resolvable base)`,
      })
    }
  })

  const batchDeps = (fetchFn?: typeof fetch): AutomationDeps => ({
    eventBus, queryFn: query, fetchFn,
    transaction: async work => {
      const client = await db.connect()
      try {
        await client.query('BEGIN')
        const result = await work({ query: (sql, params) => client.query(sql, params) })
        await client.query('COMMIT')
        return result
      } catch (error) {
        await client.query('ROLLBACK')
        throw error
      } finally {
        client.release()
      }
    },
  })

  it('merges the messages of a rule for the organization of its sheet, and opens their link only in a session of it', async () => {
    const [ruleId, viewId, recordId] = ['rule_merge', 'view_merge', 'record_merge'] as const
    const deps = batchDeps()
    const config = { userIds: [memberId], message: '备料', mergeRows: { viewId, quietSeconds: 60, maxWaitSeconds: 300 } }
    await query("INSERT INTO meta_views (id, sheet_id, name, type, config) VALUES ($1, $2, $1, 'grid', '{}')", [viewId, sheetA])
    await query("INSERT INTO meta_records (id, sheet_id, version, data) VALUES ($1, $2, 1, '{}')", [recordId, sheetA])
    await query(`INSERT INTO automation_rules (id, sheet_id, name, trigger_type, action_type, action_config, enabled, created_by)
      VALUES ($1, $2, $1, 'record.created', 'send_notification', $3, true, $4)`, [ruleId, sheetA, JSON.stringify(config), memberId])
    const run = await new AutomationExecutor(deps).execute({
      id: ruleId, name: ruleId, enabled: true, sheetId: sheetA, trigger: { type: 'record.created', config: {} },
      actions: [{ type: 'send_notification', config }], createdBy: memberId, createdAt: '2026-12-01T00:00:00Z',
    }, { sheetId: sheetA, recordId, data: {}, _eventId: 'merge' })
    expect(run.steps[0]).toMatchObject({ status: 'success', output: { message: '已加入批次' } })
    await query("UPDATE meta_automation_batches SET due_at = statement_timestamp() - interval '1 second' WHERE rule_id = $1", [ruleId])
    await new AutomationBatchWorker(deps).scan()
    const { rows } = await query(`SELECT d.id, d.recipient_id, d.status, d.reason, b.status AS batch FROM meta_automation_batch_deliveries d
      JOIN meta_automation_batches b ON b.id = d.batch_id WHERE b.rule_id = $1`, [ruleId])
    expect(rows).toEqual([{ id: expect.any(String), recipient_id: memberId, status: 'sent', reason: null, batch: 'sent' }])
    const open = (authenticatedTenantId?: string) => loadAutomationBatchRows(query, {
      deliveryId: (rows[0] as { id: string }).id, userId: memberId, sheetId: sheetA, viewId, authenticatedTenantId,
    })
    expect(await open(orgA)).toMatchObject({ ids: [recordId], partial: false })
    expect(await open(orgB)).toBeNull()
    expect(await open()).toBeNull()
  })

  it('posts a merged message to the chats of the organization of the sheet only, and opens its link only in a session of it', async () => {
    const [ruleId, viewId, recordId] = ['rule_robots', 'view_robots', 'record_robots'] as const
    const posted: Array<string | null> = []
    const deps = batchDeps(async url => {
      posted.push(new URL(String(url)).searchParams.get('access_token'))
      return Response.json({ errcode: 0 })
    })
    vi.stubEnv('PUBLIC_APP_URL', 'https://example.invalid')
    // The creator of the rule made both: one for the sheet's organization, one while working for the other.
    for (const [id, org] of [['chat-a', orgA], ['chat-b', orgB]]) {
      await query(`INSERT INTO dingtalk_group_destinations (id, name, webhook_url, enabled, created_by, owner_org_id)
        VALUES ($1, $1, $2, true, $3, $4)`, [id, 'https://oapi.dingtalk.com/robot/send?access_token=' + id, memberId, org])
    }
    const config = { destinationIds: ['chat-a', 'chat-b'], titleTemplate: '备料', bodyTemplate: '备料', mergeRows: { viewId, quietSeconds: 60, maxWaitSeconds: 300 } }
    await query("INSERT INTO meta_views (id, sheet_id, name, type, config) VALUES ($1, $2, $1, 'grid', '{}')", [viewId, sheetA])
    await query("INSERT INTO meta_records (id, sheet_id, version, data) VALUES ($1, $2, 1, '{}')", [recordId, sheetA])
    await query(`INSERT INTO automation_rules (id, sheet_id, name, trigger_type, action_type, action_config, enabled, created_by)
      VALUES ($1, $2, $1, 'record.created', 'send_dingtalk_group_message', $3, true, $4)`, [ruleId, sheetA, JSON.stringify(config), memberId])
    try {
      const run = await new AutomationExecutor(deps).execute({
        id: ruleId, name: ruleId, enabled: true, sheetId: sheetA, trigger: { type: 'record.created', config: {} },
        actions: [{ type: 'send_dingtalk_group_message', config }], createdBy: memberId, createdAt: '2026-12-01T00:00:00Z',
      }, { sheetId: sheetA, recordId, data: {}, _eventId: 'robots' })
      expect(run.steps[0]).toMatchObject({ status: 'success', output: { message: '已加入批次' } })
      await query("UPDATE meta_automation_batches SET due_at = statement_timestamp() - interval '1 second' WHERE rule_id = $1", [ruleId])
      await new AutomationBatchWorker(deps).scan()
      expect(posted).toEqual(['chat-a'])
      const { rows } = await query(`SELECT d.id, d.destination_id, d.status, d.reason FROM meta_automation_batch_deliveries d
        JOIN meta_automation_batches b ON b.id = d.batch_id WHERE b.rule_id = $1 ORDER BY d.destination_id`, [ruleId])
      // The batch says that one of them was not reached, and holds on to nothing of the other organization.
      expect(rows).toEqual([{ id: expect.any(String), destination_id: 'chat-a', status: 'sent', reason: null }])
      expect((await query('SELECT status, reason FROM meta_automation_batches WHERE rule_id = $1', [ruleId])).rows)
        .toEqual([{ status: 'partly', reason: 'dingtalk_refused' }])
      const open = (authenticatedTenantId?: string) => loadAutomationBatchRows(query, {
        deliveryId: (rows[0] as { id: string }).id, userId: memberId, sheetId: sheetA, viewId, authenticatedTenantId,
      })
      expect(await open(orgA)).toMatchObject({ ids: [recordId], partial: false })
      expect(await open(orgB)).toBeNull()
      expect(await open()).toBeNull()
    } finally {
      vi.unstubAllEnvs()
    }
  })

  it('loads batch push records only in the verified session organization, including for a platform administrator', async () => {
    const { loadBatchSources } = await import('../../src/routes/multitable-batch-push')
    await query(`INSERT INTO meta_records (id, sheet_id, version, data) VALUES
      ('batch-source-a', $1, 1, '{}'), ('batch-source-b', $2, 1, '{}')`, [sheetA, sheetB])
    for (const userId of [memberId, adminId]) {
      const session = { userId, permissions: [], isAdminRole: false, authenticatedTenantId: orgA }
      const source = await loadBatchSources(query, session, sheetA, ['batch-source-a'])
      expect(source.access).toMatchObject({ userId, authenticatedTenantId: orgA, isAdminRole: userId === adminId })
      expect(source.rows.map(row => row.id)).toEqual(['batch-source-a'])
      const missing = { status: 404, code: 'NOT_FOUND', message: '批次或记录不存在，或当前不可读取' }
      await expect(loadBatchSources(query, session, 'missing-sheet', ['batch-source-b'])).rejects.toMatchObject(missing)
      await expect(loadBatchSources(query, session, sheetB, ['batch-source-b'])).rejects.toMatchObject(missing)
      await expect(loadBatchSources(query, { ...session, authenticatedTenantId: undefined }, sheetA, ['batch-source-a']))
        .rejects.toMatchObject(missing)
    }
  })

  it('uses the session organization for the assistant’s fresh check of a destination base', async () => {
    const { authorizeBase } = await import('../../src/multitable/business-assistant-empty-table')
    const session = { userId: adminId, permissions: [], isAdminRole: true, authenticatedTenantId: orgA }
    const client = await db.connect()
    try {
      await client.query('BEGIN')
      const tx = (sql: string, params?: unknown[]) => client.query(sql, params)
      const { fresh } = await authorizeBase(tx, baseA, session, true)
      expect(fresh).toMatchObject({ userId: adminId, authenticatedTenantId: orgA })
      const missing = { status: 404, code: 'NOT_FOUND', message: 'The resource is unavailable' }
      await expect(authorizeBase(tx, baseB, session, true)).rejects.toMatchObject(missing)
      await expect(authorizeBase(tx, baseA, { ...session, authenticatedTenantId: undefined }, true)).rejects.toMatchObject(missing)
    } finally {
      await client.query('ROLLBACK')
      client.release()
    }
  })

  it('keeps the local batch post when a page also contains an approval linked to a foreign sheet', async () => {
    const { batchPostSummaries } = await import('../../src/multitable/batch-posts')
    const { batchResultsComplete } = await import('../../src/multitable/batch-results')
    const session = { authenticatedTenantId: orgA }
    const instances = ['post-a', 'post-b']
    for (const [index, sheet] of [sheetA, sheetB].entries()) {
      const field = 'post-result-' + index
      const post = { nodeKey: 'handle', userId: adminId, label: 'Post', fields: [{ id: field, type: 'string', required: true }] }
      await query("INSERT INTO meta_fields (id, sheet_id, name, type) VALUES ($1, $2, $1, 'string')", [field, sheet])
      await query("INSERT INTO approval_instances (id, status, org_id) VALUES ($1, 'pending', $2)", [instances[index], orgA])
      await query(`WITH push AS (
        INSERT INTO multitable_batch_pushes (id, sheet_id, actor_id, selection_hash, group_field_ids)
        VALUES (gen_random_uuid(), $1, $2, 'selection', '[]') RETURNING id
      ) INSERT INTO multitable_batch_push_groups (id, push_id, position, group_values, records, instance_id, handler_results)
        SELECT gen_random_uuid(), id, 0, '[]', '[{"id":"deleted"}]', $3, $4::jsonb FROM push`,
      [sheet, adminId, instances[index], JSON.stringify({ posts: [post] })])
    }
    const summaries = await batchPostSummaries(query, instances, adminId, session)
    expect([...summaries.keys()]).toEqual([instances[0]])
    expect((await batchPostSummaries(query, instances, adminId)).size).toBe(0)
    // A deleted record requires no receipt, but the post's source sheet must still be available.
    expect(await batchResultsComplete(query, instances[0], 'handle', 1, adminId, session)).toBe(true)
    expect(await batchResultsComplete(query, instances[0], 'handle', 1, adminId)).toBe(true)
    expect(await batchResultsComplete(query, instances[1], 'handle', 1, adminId, session)).toBe(false)
    expect(await batchResultsComplete(query, instances[0], 'handle', 1, adminId, {})).toBe(false)

    const { loadBatchRowIds } = await import('../../src/multitable/batch-rows')
    const access = { userId: adminId, permissions: [], isAdminRole: true, authenticatedTenantId: orgA }
    for (const [index, sheetId] of [sheetA, sheetB].entries()) {
      const instanceId = instances[index]
      const record = 'narrow-' + index
      await query("INSERT INTO meta_records (id, sheet_id, version, data) VALUES ($1, $2, 1, '{}')", [record, sheetId])
      await query('UPDATE multitable_batch_push_groups SET records = $2::jsonb WHERE instance_id = $1',
        [instanceId, JSON.stringify([{ id: record, version: 1 }])])
      expect(await loadBatchRowIds(query, { instanceId, sheetId, access })).toEqual(index === 0 ? [record] : null)
    }

    const { notifyBatchPostInbox } = await import('../../src/services/approval-batch-inbox')
    for (const id of instances) {
      await query(`INSERT INTO approval_assignments (instance_id, assignment_type, assignee_id, node_key, entry_epoch)
        VALUES ($1, 'user', $2, 'handle', 1)`, [id, adminId])
      await notifyBatchPostInbox(query, id, 'pending')
    }
    const { rows } = await query(`SELECT message FROM meta_record_subscription_notifications
      WHERE user_id = $1 AND message LIKE '%batchInstance=post-%'`, [adminId])
    expect(rows).toEqual([{ message: expect.stringContaining('/multitable/' + sheetA + '/batch?batchInstance=post-a') }])
  })

  it('keeps both stock preparation signers in the registered project organization', async () => {
    const { currentExecutionAccess } = await import('../../src/multitable/stock-preparation-execution-scope')
    const access = await currentExecutionAccess(query, adminId, orgA)
    expect(access).toMatchObject({ userId: adminId, actingOrgId: orgA })
    expect(access).not.toHaveProperty('authenticatedTenantId')
    expect(await currentExecutionAccess(query, adminId, orgB)).toBeNull()
  })

  it('checks both registered attendance sheets against the session organization before locking them', async () => {
    const { readAttendanceCleaningSheetScope } = await import('../../src/attendance/attendance-multitable-cleaning-authority')
    const catalog = 'catalog'
    await query('INSERT INTO meta_sheets (id, base_id, name) VALUES ($1, $2, $1)', [catalog, baseA])
    await query("INSERT INTO meta_records (id, sheet_id, version, data) VALUES ('projection', $1, 1, '{}')", [sheetA])
    await query(`INSERT INTO plugin_multitable_object_registry (sheet_id, project_id, object_id, plugin_name) VALUES
      ($1, $3, 'attendance_report_field_catalog', 'plugin-attendance'),
      ($2, $3, 'attendance_report_records', 'plugin-attendance')`, [catalog, sheetA, orgA + ':attendance'])
    const scope = () => readAttendanceCleaningSheetScope(query, { orgId: orgA, projectionRecordId: 'projection' })
    expect(await scope()).toMatchObject({ catalogSheetId: catalog, projectionSheetId: sheetA })
    await query('UPDATE meta_sheets SET base_id = $2 WHERE id = $1', [catalog, baseB])
    await expect(scope()).rejects.toThrow('ATTENDANCE_CLEANING_ANCHOR_UNAVAILABLE')
  })

  it('routes approval events only to rules on sheets of the approval instance organization', async () => {
    const service = new AutomationService(eventBus, new Kysely<Database>({ dialect: new PostgresDialect({ pool: db }) }), query)
    const template = 'shared-trigger'
    await query("INSERT INTO approval_instances (id, status, org_id) VALUES ('trigger-a', 'pending', $1), ('trigger-b', 'pending', $2)", [orgA, orgB])
    for (const trigger of ['approval.completed', 'approval.task_created']) {
      for (const sheet of [sheetA, sheetB]) {
        await query(
          `INSERT INTO automation_rules (id, sheet_id, trigger_type, trigger_config, action_type, enabled, created_by)
           VALUES ($1, $2, $3, $4, 'send_notification', true, $5)`,
          [trigger + sheet, sheet, trigger, JSON.stringify({ templateId: template }), adminId],
        )
      }
      const load = (instance?: string) => trigger === 'approval.completed'
        ? service.loadEnabledApprovalCompletedRules(template, instance)
        : service.loadEnabledApprovalTaskCreatedRules(template, instance)
      expect((await load('trigger-a')).map(rule => rule.sheet_id)).toEqual([sheetA])
      expect((await load('trigger-b')).map(rule => rule.sheet_id)).toEqual([sheetB])
      expect(await load('missing')).toEqual([])
      expect(await load()).toEqual([])
    }
  })
})
