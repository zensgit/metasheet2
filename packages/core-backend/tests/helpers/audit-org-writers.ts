import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { literalSqlTexts } from './authorization-input-scan'
import type { MultiOrgFixture } from './multi-org-fixture'

const owned = (org_id: string) => ({ org_id, org_attribution: 'org' })
const PLATFORM = { org_id: null, org_attribution: 'platform' }
/** Nobody is named: neither an organization nor the platform. */
const UNATTRIBUTED = { org_id: null, org_attribution: 'legacy' }

/** Turns on switches that the server reads on every request. */
async function withSwitches(names: string[], run: () => Promise<void>): Promise<void> {
  const saved = names.map(name => [name, process.env[name]] as const)
  for (const name of names) process.env[name] = 'true'
  try {
    await run()
  } finally {
    for (const [name, value] of saved) {
      if (value === undefined) delete process.env[name]
      else process.env[name] = value
    }
  }
}

// Statements inside larger commands that the fixture cannot run: maintenance plans, a sign-in grant that needs its
// evidence, a directory that would have to be reached, a graded course. They run as written, with parameters of their own.
function privateInsert(file: string, index: number) {
  const source = readFileSync(path.resolve(__dirname, '../..', file + '.ts'), 'utf8')
  const statement = literalSqlTexts(file, source).filter(sql => /^\s*INSERT INTO (operation_)?audit_logs\b/i.test(sql))[index]
  if (!statement) throw new Error('Missing insert in ' + file)
  return statement.replace(/\s+RETURNING id\s*$/i, '') + ' RETURNING org_id, org_attribution'
}

export function auditOrgWriters(fixture: () => MultiOrgFixture, setStrict: (strict: boolean) => void) {
  describe('audit org writers', () => {
    const auditRows = async (where: string, params: unknown[]) => (await fixture().db.query(
      `SELECT org_id, org_attribution FROM audit_logs WHERE ${where} ORDER BY id`, params)).rows
    const operationRows = async (where: string, params: unknown[]) => (await fixture().db.query(
      `SELECT org_id, org_attribution FROM operation_audit_logs WHERE ${where} ORDER BY occurred_at`, params)).rows

    it.each([true, false])('records only the verified session of simultaneous auditLog calls (strict %s)', async strict => {
      setStrict(strict)
      const { call, orgs } = fixture()
      // A surface that both modes serve: the header names the other organization.
      const route = '/api/admin/org-profile'
      await Promise.all((['a', 'b'] as const).map(async org => {
        const actor = org === 'a' ? 'aAdmin' : 'bAdmin'
        const headers = { 'x-tenant-id': orgs[org === 'a' ? 'b' : 'a'] }
        const { version } = (await call(actor, 'GET', route, { headers })).data.data
        const reply = await call(actor, 'PUT', route, {
          body: { name: randomUUID(), shortName: null, expectedVersion: version }, headers,
        })
        expect(reply.status, reply.text).toBe(200)
        expect(await auditRows("resource_type = 'org-profile' AND resource_id = $1 AND action_details->>'version' = $2",
          [orgs[org], String(version + 1)])).toEqual([owned(orgs[org])])
      }))
    })

    it('names an organization that is given, the platform only when it is said, and else the session', async () => {
      const { auditLog } = await import('../../src/audit/audit')
      const { runWithRequestContext } = await import('../../src/context/request-context')
      const { orgs } = fixture()
      const write = async (orgId?: string | null) => {
        const resourceId = randomUUID()
        await auditLog({
          actorType: 'system', resourceId, resourceType: 'probe', action: 'probe', ...(orgId === undefined ? {} : { orgId }),
        })
        return auditRows('resource_id = $1', [resourceId])
      }
      expect(await write()).toEqual([UNATTRIBUTED])
      expect(await write(null)).toEqual([PLATFORM])
      expect(await write(orgs.a)).toEqual([owned(orgs.a)])
      // What a request header can set is not the session.
      const context = { correlationId: 'probe', tenantId: orgs.a }
      expect(await runWithRequestContext(context, () => write())).toEqual([UNATTRIBUTED])
      const session = { ...context, authenticatedTenantId: orgs.b }
      expect(await runWithRequestContext(session, () => write())).toEqual([owned(orgs.b)])
      expect(await runWithRequestContext(session, () => write(null))).toEqual([PLATFORM])
      expect(await runWithRequestContext(session, () => write(orgs.a))).toEqual([owned(orgs.a)])
    })

    it('records a safety check for the session it stopped, and for the platform outside one', async () => {
      const { runWithRequestContext } = await import('../../src/context/request-context')
      const { logSafetyOperation } = await import('../../src/guards/audit-integration')
      const { OperationType } = await import('../../src/guards/types')
      const { orgs } = fixture()
      const userId = randomUUID()
      const check = () => logSafetyOperation({
        operationType: OperationType.CLEAR_CACHE, riskLevel: 'low', action: 'denied', timestamp: new Date(), userIp: '', userId,
      })
      await check()
      await runWithRequestContext({ correlationId: userId, authenticatedTenantId: orgs.b, tenantId: orgs.a }, check)
      expect(await operationRows('actor_id = $1', [userId])).toEqual([PLATFORM, owned(orgs.b)])
    })

    it('records the organization of a connection whose scheduled pull no longer finds somebody', async () => {
      const { syncDirectoryIntegration } = await import('../../src/directory/directory-sync')
      const { db, objects, orgs } = fixture()
      const connection = objects.b.ids.integration!
      const gone = 'gone-' + randomUUID().slice(0, 8)
      await db.query(`INSERT INTO users (id, email, password_hash, role, is_active, activation_status)
        VALUES ($1, $1 || '@example.test', 'x', 'user', true, 'activated')`, [gone])
      await db.query('INSERT INTO user_orgs (user_id, org_id, is_active) VALUES ($1, $2, true)', [gone, orgs.b])
      const { rows: [link] } = await db.query(`WITH account AS (
          INSERT INTO directory_accounts (integration_id, corp_id, external_user_id, union_id, external_key, name, is_active, last_seen_at)
          SELECT id, corp_id, $2, $2, $2, $2, true, now() FROM directory_integrations WHERE id = $1 RETURNING id
        ) INSERT INTO directory_account_links (directory_account_id, local_user_id, link_status, match_strategy)
        SELECT id, $2, 'linked', 'manual' FROM account RETURNING directory_account_id AS id`, [connection, gone])
      await withSwitches(['DIRECTORY_DEPROVISION_ENABLED'], async () => {
        expect((await syncDirectoryIntegration(connection, 'system:scheduler', 'scheduler')).run.status).toBe('completed')
      })
      expect(await auditRows("action = 'deprovision' AND resource_id = $1", [link.id])).toEqual([owned(orgs.b)])
    })

    it('records the platform for its own commands, whoever runs them', async () => {
      const { call, db, orgs, targets } = fixture()
      // The fixture suspended this organization through the server.
      expect(await auditRows("resource_type = 'organization' AND action = 'suspend' AND resource_id = $1", [orgs.c])).toEqual([PLATFORM])

      const userId = targets.users.bind
      await db.query('INSERT INTO user_orgs (user_id, org_id, is_active) VALUES ($1, $2, true)', [userId, orgs.a])
      const home = await call('bAdmin', 'POST', `/api/admin/users/${userId}/home-org`, { body: { orgId: orgs.a } })
      expect(home.status, home.text).toBe(200)
      expect(await auditRows("resource_type = 'user-home-org' AND resource_id = $1", [userId])).toEqual([PLATFORM])

      await db.query("UPDATE directory_integrations SET status = 'inactive' WHERE org_id = $1", [orgs.b])
      const { rows: [source] } = await db.query(
        "SELECT id, revision::int AS revision FROM org_directory_sources WHERE org_id = $1 AND provider = 'dingtalk'", [orgs.b])
      await withSwitches(['MULTI_ORG_DIRECTORY_SOURCES_ENABLED'], async () => {
        const unbound = await call('bAdmin', 'POST', `/api/admin/directory/sources/${source.id}/unbind`, {
          body: { expectedRevision: source.revision },
        })
        expect(unbound.status, unbound.text).toBe(200)
      })
      expect(await auditRows("resource_type = 'directory-source' AND resource_id = $1", [source.id])).toEqual([PLATFORM])
    })

    it('records the platform for the sweep of the recycle bin and the session for a cleaning by hand', async () => {
      const { call, orgs, targets, users } = fixture()
      const { moveUsersToRecycleBin, purgeDueRecycleUsers } = await import('../../src/admin/user-recycle')
      const swept = targets.users.batchBind
      await moveUsersToRecycleBin({
        actorId: users.bAdmin, rows: [{ index: 0, userId: swept }], retentionDays: 1, now: new Date(Date.now() - 3 * 86_400_000),
      })
      expect(await purgeDueRecycleUsers()).toBe(1)
      expect(await auditRows("resource_id = $1 AND action_details->>'outcome' = 'purged'", [swept])).toEqual([PLATFORM])

      const reply = await call('bAdmin', 'POST', '/api/admin/users/recycle/rescrub', {
        body: { userIds: [users.bMember], confirmText: '重新清理' },
      })
      expect(reply.status).toBe(200)
      expect(await auditRows("action = 'rescrub' AND resource_id = $1", [users.bMember])).toEqual([owned(orgs.b)])
    })

    it('records the organization of a local directory connection made without a session', async () => {
      const { getOrCreateLocalIntegration } = await import('../../src/directory/directory-sync')
      const { db, orgs } = fixture()
      const connection = await getOrCreateLocalIntegration(orgs.b)
      expect(await auditRows("resource_type = 'directory-integration' AND resource_id = $1", [connection.id])).toEqual([owned(orgs.b)])
      await db.query("UPDATE directory_integrations SET status = 'inactive' WHERE id = $1", [connection.id])
      expect((await getOrCreateLocalIntegration(orgs.b)).id).toBe(connection.id)
      expect(await auditRows("action = 'directory.local_integration.reactivate' AND resource_id = $1", [connection.id])).toEqual([owned(orgs.b)])
    })

    it('records the organization of grants and reveals from their base, and nobody for a base without one', async () => {
      const { db, call, objects, users, orgs } = fixture()
      const { issueHistoryAuditGrant } = await import('../../src/multitable/history-audit-grant-service')
      const issue = (baseId: string) => issueHistoryAuditGrant(
        db.query.bind(db), { baseId, subjectType: 'user', subjectId: users.bMember }, users.bAdmin, Date.now())
      const baseId = objects.b.ids.base!
      const grant = await issue(baseId)
      const reply = await call('bMember', 'GET', `/api/multitable/bases/${baseId}/history/events?reveal=1&reason=review`)
      expect(reply.status).toBe(200)
      expect(await operationRows("resource_id = $1 AND action = 'history_field_audit_grant.issue'", [grant.id])).toEqual([owned(orgs.b)])
      expect(await operationRows("resource_id = $1 AND action = 'history_field_audit.reveal'", [baseId])).toEqual([owned(orgs.b)])
      setStrict(false)
      const open = randomUUID()
      await db.query("INSERT INTO meta_bases (id, name) VALUES ($1, 'without an organization')", [open])
      expect(await operationRows('resource_id = $1', [(await issue(open)).id])).toEqual([UNATTRIBUTED])
    })

    it('records the organization of both the copy and its source', async () => {
      const { call, objects, orgs } = fixture()
      const sheetId = objects.b.ids.sheet!
      const reply = await call('bMember', 'POST', `/api/multitable/sheets/${sheetId}/copy`, {
        body: { withData: false, permissionMode: 'inherit' },
      })
      expect(reply.status, reply.text).toBe(201)
      expect(await operationRows(`metadata->>'sourceSheetId' = $1
        AND action IN ('multitable.sheet.copy', 'multitable.sheet.copy-source')`, [sheetId])).toEqual([owned(orgs.b), owned(orgs.b)])
    })

    it('records a refused copy for the session that asked, not for the sheet it named', async () => {
      const { db, call, objects, orgs } = fixture()
      const made = await call('aMember', 'POST', '/api/multitable/sheets', { body: { baseId: objects.a.ids.base, name: randomUUID() } })
      const sheetId = made.data.data.sheet.id
      await db.query(`INSERT INTO meta_fields (id, sheet_id, name, type, property, "order")
        VALUES ($1, $2, 'unknown', 'no-such-type', '{}'::jsonb, 9)`, [randomUUID(), sheetId])
      const refused = async (actor: 'aMember' | 'bAdmin') => {
        const reply = await call(actor, 'POST', `/api/multitable/sheets/${sheetId}/copy/dry-run`, {
          body: { withData: false, permissionMode: 'inherit' },
        })
        expect(reply.status, reply.text).toBe(422)
      }
      await refused('aMember')
      setStrict(false)
      await refused('bAdmin')
      expect(await operationRows("resource_id = $1 AND action = 'multitable.sheet.copy'", [sheetId])).toEqual([owned(orgs.a), owned(orgs.b)])
    })

    it('records the organization of the sheet whose field is converted', async () => {
      const { call, objects, orgs } = fixture()
      const made = await call('bMember', 'POST', '/api/multitable/sheets', { body: { baseId: objects.b.ids.base, name: randomUUID() } })
      const sheetId = made.data.data.sheet.id
      const field = await call('bMember', 'POST', '/api/multitable/fields', { body: { sheetId, name: 'kind', type: 'string' } })
      const fieldId = field.data.data.field.id
      const record = await call('bMember', 'POST', '/api/multitable/records', { body: { sheetId, data: { [fieldId]: 'one' } } })
      expect(record.status, record.text).toBe(200)
      await withSwitches(['MULTITABLE_ENABLE_FIELD_RETYPE_CONVERT', 'MULTITABLE_ENABLE_WRITER_FENCE'], async () => {
        const preview = await call('bMember', 'POST', `/api/multitable/fields/${fieldId}/retype-preview`, { body: { targetType: 'select' } })
        expect(preview.status, preview.text).toBe(200)
        const converted = await call('bMember', 'POST', `/api/multitable/fields/${fieldId}/retype-execute`, {
          body: { previewToken: preview.data.data.previewToken, confirm: 'convert-field-type' },
        })
        expect(converted.status, converted.text).toBe(200)
      })
      expect(await operationRows("resource_type = 'meta_field' AND resource_id = $1", [fieldId])).toEqual([owned(orgs.b)])
    })

    it('records the organization of the sheet a form write-back is confirmed on', async () => {
      const { db, call, objects, orgs } = fixture()
      const { sheet, field, approvalTemplate: templateId } = objects.a.ids
      const { rows: [template] } = await db.query('SELECT active_version_id AS version FROM approval_templates WHERE id = $1', [templateId])
      await withSwitches(['APPROVAL_FWB_WRITEBACK_ENABLED'], async () => {
        const reply = await call('aMember', 'POST', `/api/multitable/sheets/${sheet}/automations/fwb/confirm`, {
          body: {
            templateId, sourceTemplateVersionId: template.version,
            mappings: [{ formFieldId: 'reason', targetFieldId: field, targetType: 'text' }],
          },
        })
        expect(reply.status, reply.text).toBe(200)
      })
      expect(await operationRows("resource_id = $1 AND action = 'automation.fwb_confirm'", [sheet])).toEqual([owned(orgs.a)])
    })

    it('records the session for a batch of shared views and for a delegation switched off', async () => {
      const { call, orgs, users } = fixture()
      const viewId = randomUUID()
      // Strict mode does not serve the shared views at all.
      setStrict(false)
      const batch = await call('bMember', 'POST', '/api/plm-workbench/views/team/batch', { body: { action: 'archive', ids: [viewId] } })
      expect(batch.status, batch.text).toBe(200)
      expect(await operationRows('resource_id = $1', [viewId])).toEqual([owned(orgs.b)])
      setStrict(true)

      await withSwitches(['DELEGATED_SCOPE_ACTIVATION_ENABLED'], async () => {
        const route = `/api/admin/role-delegation/users/${users.delegate}/scopes`
        const scopes = await call('aAdmin', 'GET', route)
        const current = scopes.data.data.scopeActivations.find((row: { namespace: string }) => row.namespace === 'stock-prep')
        const reply = await call('aAdmin', 'POST', route + '/activation', {
          body: { namespace: 'stock-prep', enabled: false, expectedVersion: current.version },
        })
        expect(reply.status, reply.text).toBe(200)
      })
      expect(await auditRows("resource_type = 'delegated-admin-activation' AND resource_id = $1", [`${users.delegate}:stock-prep`]))
        .toEqual([owned(orgs.a)])
    })

    it.each([true, false])('records a request of attendance for the verified session, whatever it names (strict %s)', async strict => {
      setStrict(strict)
      const { call, orgs } = fixture()
      const requestId = randomUUID()
      await call('bMember', 'POST', `/api/attendance/punch?orgId=${orgs.a}`,
        { body: { orgId: orgs.a }, headers: { 'x-request-id': requestId, 'x-tenant-id': orgs.a } })
      await vi.waitFor(async () => {
        expect(await operationRows("request_id = $1 AND resource_type = 'attendance'", [requestId])).toEqual([owned(orgs.b)])
      }, { timeout: 3000 })
    })

    it('keeps a row and any organization supported by the older schema before the migration', async () => {
      const { auditLog } = await import('../../src/audit/audit')
      const { logSafetyOperation } = await import('../../src/guards/audit-integration')
      const { OperationType } = await import('../../src/guards/types')
      const { call, db, objects, orgs } = fixture()
      const made = await call('bMember', 'POST', '/api/multitable/sheets', { body: { baseId: objects.b.ids.base, name: randomUUID() } })
      const sheetId = made.data.data.sheet.id
      await db.query(`INSERT INTO meta_fields (id, sheet_id, name, type, property, "order")
        VALUES ($1, $2, 'unknown', 'no-such-type', '{}'::jsonb, 9)`, [randomUUID(), sheetId])
      const id = randomUUID()
      const added = [['audit_logs', 'org_id'], ['audit_logs', 'org_attribution'], ['operation_audit_logs', 'org_attribution']]
      const rename = async (from: string, to: string) => {
        for (const [table, column] of added) await db.query(`ALTER TABLE ${table} RENAME ${from}${column} TO ${to}${column}`)
      }
      setStrict(false)
      await rename('', 'later_')
      try {
        await auditLog({ actorType: 'system', resourceId: id, resourceType: 'probe', action: 'probe', orgId: orgs.b })
        await logSafetyOperation({
          operationType: OperationType.CLEAR_CACHE, riskLevel: 'low', action: 'denied', timestamp: new Date(), userIp: '', userId: id,
        })
        await call('bMember', 'POST', '/api/plm-workbench/views/team/batch', { body: { action: 'archive', ids: [id] } })
        await call('bMember', 'POST', `/api/multitable/sheets/${sheetId}/copy/dry-run`, { body: { withData: false, permissionMode: 'inherit' } })
        await withSwitches(['ATTENDANCE_SESSION_ORG_ENFORCE_V1'], async () => {
          await call('bMember', 'POST', '/api/attendance/punch', { body: {}, headers: { 'x-request-id': id } })
          // This row is written after the answer.
          await vi.waitFor(async () => {
            expect((await db.query('SELECT 1 FROM operation_audit_logs WHERE request_id = $1', [id])).rows).toHaveLength(1)
          }, { timeout: 3000 })
        })
      } finally {
        await rename('later_', '')
      }
      expect.soft(await auditRows('resource_id = $1', [id])).toEqual([UNATTRIBUTED])
      expect.soft(await operationRows('actor_id = $1', [id])).toEqual([UNATTRIBUTED])
      for (const [column, value] of [['resource_id', id], ['resource_id', sheetId], ['request_id', id]]) {
        expect.soft(await operationRows(`${column} = $1`, [value]), column)
          .toEqual([{ org_id: orgs.b, org_attribution: 'legacy' }])
      }
    })

    const privateWriters: Array<[string, number, (fx: MultiOrgFixture) => unknown[], 'platform'?]> = [
      ['scripts/dingtalk-corp-backfill', 0, () => [1], 'platform'],
      ['src/auth/admin-login-grant-command', 0, f => [1, 'command', f.orgs.b]],
      ['src/auth/dingtalk-identity-repair', 0, f => [randomUUID(), 'repair', '{}', f.users.bAdmin], 'platform'],
      ['src/directory/single-member-intake', 0, f => [randomUUID(), randomUUID(), randomUUID(), f.users.bAdmin, f.orgs.b]],
      ['src/services/elearning-grade-sharing', 0, f => [randomUUID(), '{}', f.users.bMember, f.orgs.b]],
      ['src/services/elearning-grade-workspace', 0, f => [randomUUID(), '{}', f.users.bMember, f.orgs.b]],
      ['src/services/elearning-gradebook', 0, f => [randomUUID(), '{}', f.users.bMember, f.orgs.b]],
      ['src/services/elearning-gradebook', 1, f => [randomUUID(), '{}', f.users.bMember, f.orgs.b]],
    ]
    it.each(privateWriters)('attributes the insert in %s #%i', async (file, index, params, platform) => {
      const fx = fixture()
      const { rows } = await fx.db.query(privateInsert(file, index), params(fx))
      expect(rows).toEqual([platform ? PLATFORM : owned(fx.orgs.b)])
    })
  })
}
