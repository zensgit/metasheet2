/**
 * Projected approvals and the organization of their instance: the base they are written into, who reads them there, and
 * the operator's command that moves rows written while the deployment had one base for everybody.
 */
import { spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import path from 'node:path'
import { Kysely, PostgresDialect, sql, type Transaction } from 'kysely'
import { Client, Pool } from 'pg'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { applyBaseVerdicts } from '../../src/db/migrations/zzzz20261229230000_org_multitable_bases'
import * as migration from '../../src/db/migrations/zzzz20261229239000_approval_projection_bases'
import type { ApprovalRecordProjectionService } from '../../src/multitable/approval-record-projection-service'
import { createMigratedScratchDatabase, type MigratedScratchDatabase } from '../helpers/migrated-scratch-database'
import { orgMigrationsAfter } from '../helpers/org-migrations-after'
import { createMultiOrgFixture, type ActorKey, type MultiOrgFixture } from '../helpers/multi-org-fixture'
import { REFERENCE_COLUMNS } from '../org-isolation/manifests/reference-columns'

vi.mock('../../src/org/multi-org-mode', async (importOriginal) => {
  const mode = await importOriginal<typeof import('../../src/org/multi-org-mode')>()
  return { ...mode, isMultiOrgStrict: mode.isMultiOrgEnabled }
})
vi.mock('../../src/integrations/dingtalk/client', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/integrations/dingtalk/client')>()
  const { fakeDingTalkClient } = await import('../org-isolation/entry-points/fake-dingtalk')
  return { ...actual, ...fakeDingTalkClient(() => new actual.DingTalkBusinessError('Not an issued code', null)) }
})

const url = process.env.DATABASE_URL
if (!url && process.env.EXPECT_DB === '1') throw new Error('DATABASE_URL is required when EXPECT_DB=1')

const DEFAULT_BASE = 'base_apr_projection'
const OWN_BASE = /^base_apr_projection_[0-9a-f]{24}$/
type Move = typeof import('../../scripts/move-approval-projection-rows').moveApprovalProjectionRows
/** What a run of that command says when it finds nothing. */
const summary = { found: 0, moved: 0, left: 0, kept: 0, attached: {}, failed: 0 }

/** An approval as its creation stores it. */
async function storeInstance(
  db: Pool, orgId: string | null,
  options: { template?: string; requester?: string; status?: string; updatedAt?: string } = {},
): Promise<string> {
  const id = randomUUID()
  await db.query(
    `INSERT INTO approval_instances (id, org_id, status, version, template_id, requester_snapshot, updated_at)
     VALUES ($1, $2, $3, 1, $4, $5::jsonb, COALESCE($6::timestamptz, now()))`,
    [id, orgId, options.status ?? 'pending', options.template ?? null,
      JSON.stringify({ id: options.requester ?? 'somebody' }), options.updatedAt ?? null],
  )
  return id
}

async function storeTemplate(db: Pool): Promise<string> {
  const id = randomUUID()
  await db.query('INSERT INTO approval_templates (id, key, name) VALUES ($1, $2, $2)', [id, id])
  return id
}

/** Everything a projection writes. */
async function stored(db: Pool): Promise<unknown[]> {
  const tables = ['approval_record_projection', 'approval_projection_bases', 'meta_bases', 'meta_sheets', 'meta_fields', 'meta_records']
  return Promise.all(tables.map(async table =>
    (await db.query(`SELECT to_jsonb(t) AS row FROM ${table} t ORDER BY to_jsonb(t)::text`)).rows.map(({ row }) => row)))
}

describe.skipIf(!url)('projected approvals of several organizations', () => {
  let fx: MultiOrgFixture
  let service: ApprovalRecordProjectionService
  let move: Move
  const record = (instanceId: string) => `rec_apr_${instanceId}`
  /** Where the row of an instance lies, and what the mapping says about it. */
  const placeOf = async (instanceId: string) => (await fx.db.query<{
    mapped_base: string; mapped_sheet: string; base: string; sheet: string; org: string
  }>(
    `SELECT p.base_id AS mapped_base, p.sheet_id AS mapped_sheet, s.base_id AS base, s.id AS sheet, b.org_id AS org
       FROM approval_record_projection p
       LEFT JOIN meta_records r ON r.id = p.record_id
       LEFT JOIN meta_sheets s ON s.id = r.sheet_id
       LEFT JOIN meta_bases b ON b.id = s.base_id
      WHERE p.instance_id = $1`, [instanceId])).rows[0]!
  const registered = async (orgId: string) =>
    (await fx.db.query<{ base_id: string }>('SELECT base_id FROM approval_projection_bases WHERE org_id = $1', [orgId])).rows
  const get = async (actor: ActorKey, path: string) => {
    const reply = await fx.call(actor, 'GET', `/api/multitable${path}`)
    return { status: reply.status, text: reply.text, data: reply.data?.data }
  }
  const rowsRead = async (actor: ActorKey, sheet: string) => {
    const reply = await get(actor, `/records?sheetId=${sheet}`)
    return { status: reply.status, rows: ((reply.data?.records ?? []) as Array<{ id: string }>).map(row => row.id).sort() }
  }
  const basesListed = async (actor: ActorKey) =>
    ((await get(actor, '/bases')).data.bases as Array<{ id: string }>).map(row => row.id)

  beforeAll(async () => {
    fx = await createMultiOrgFixture(url!)
    const { ApprovalRecordProjectionService } = await import('../../src/multitable/approval-record-projection-service')
    service = new ApprovalRecordProjectionService()
    move = (await import('../../scripts/move-approval-projection-rows')).moveApprovalProjectionRows
  }, 600_000)

  afterEach(() => { vi.unstubAllEnvs() })
  afterAll(async () => { await fx?.close() }, 120_000)

  it('writes the row of an approval into the base of its organization', async () => {
    for (const key of ['a', 'b', 'mover'] as const) {
      const org = key === 'b' ? fx.orgs.b : fx.orgs.a
      const place = await placeOf(fx.objects[key].ids.approval!)
      expect(place).toMatchObject({ org, mapped_base: place.base, mapped_sheet: place.sheet })
      expect(await registered(org)).toEqual([{ base_id: place.base }])
      expect(place.base).toMatch(key === 'b' ? OWN_BASE : new RegExp(`^${DEFAULT_BASE}$`))
    }
    // The ids of a deployment with one organization stay what they are.
    expect((await placeOf(fx.objects.a.ids.approval!)).sheet).toBe(`sht_apr_proj_${fx.objects.a.ids.approvalTemplate}`)
    expect(await service.reconcile(fx.objects.b.ids.approval!)).toMatchObject({ status: 'noop' })
  })

  it('writes what a completion reports and what the sweep of the server finds into the same base', async () => {
    const { EventBus } = await import('../../src/integration/events/event-bus')
    const { ApprovalProjectionSweepScheduler } = await import('../../src/services/ApprovalProjectionSweepScheduler')
    const template = await storeTemplate(fx.db)
    const { base } = await placeOf(fx.objects.b.ids.approval!)
    const completed = await storeInstance(fx.db, fx.orgs.b, { template, status: 'approved' })
    const bus = new EventBus()
    service.subscribe(bus)
    bus.emit('approval.approved', { approval: { instanceId: completed } })
    await service.drainCompletionHandlers()
    service.unsubscribe(bus)
    const place = await placeOf(completed)
    expect(place).toMatchObject({ org: fx.orgs.b, base, mapped_base: base })

    const scheduler = new ApprovalProjectionSweepScheduler({ service })
    await scheduler.tick()
    const lost = await storeInstance(fx.db, fx.orgs.b, { template })
    expect(await scheduler.tick()).toBe(1)
    expect(await placeOf(lost)).toEqual(place)
  })

  it('makes one base when the first approvals of an organization are projected together', async () => {
    const org = `first-${randomUUID().slice(0, 8)}`
    await fx.db.query(`INSERT INTO orgs (org_id, origin, status, created_by) VALUES ($1, 'backfill', 'active', 'test')`, [org])
    // One family belongs to every organization: the same template gives each of them a sheet of its own.
    const templates = [fx.objects.b.ids.approvalTemplate!, await storeTemplate(fx.db)]
    const ids = await Promise.all([0, 1, 0, 1].map(index => storeInstance(fx.db, org, { template: templates[index] })))
    const outcomes = await Promise.all(ids.map(id => service.reconcile(id)))
    expect(outcomes.map(outcome => outcome.status)).toEqual(['projected', 'projected', 'projected', 'projected'])
    const bases = (await fx.db.query('SELECT id AS base_id FROM meta_bases WHERE org_id = $1', [org])).rows
    expect(bases).toHaveLength(1)
    expect(await registered(org)).toEqual(bases)
    const places = await Promise.all(ids.map(placeOf))
    expect(new Set(places.map(place => place.base))).toEqual(new Set([bases[0].base_id]))
    expect(new Set(places.map(place => place.sheet)).size).toBe(2)
    expect(places[0]!.sheet).not.toBe((await placeOf(fx.objects.b.ids.approval!)).sheet)
  })

  it('leaves out an approval without an active organization, counts it, and goes on with the others', async () => {
    await service.sweep()
    const template = await storeTemplate(fx.db)
    const without = [
      await storeInstance(fx.db, null, { template, updatedAt: '2000-01-01' }),
      await storeInstance(fx.db, fx.orgs.c, { template, updatedAt: '2000-01-02' }),
    ]
    for (const id of without) {
      expect(await service.reconcile(id)).toEqual({ status: 'skipped', reason: 'no-organization' })
      expect(await placeOf(id)).toBeUndefined()
    }
    const own = await storeInstance(fx.db, fx.orgs.b, { template, updatedAt: '2000-01-04' })
    expect(await service.sweep({ limit: 1 })).toEqual({ scanned: 1, reconciled: 1 })
    expect((await placeOf(own)).org).toBe(fx.orgs.b)
    expect(await service.sweep()).toEqual({ scanned: 2, reconciled: 0 })
    expect(await service.reconcileTemplateFamily(template)).toEqual({ scanned: 3, reconciled: 0 })
    await fx.db.query('DELETE FROM approval_instances WHERE id = ANY($1::text[])', [without])
  })

  it('does not write into a sheet that lies in another base', async () => {
    const org = `taken-${randomUUID().slice(0, 8)}`
    await fx.db.query(`INSERT INTO orgs (org_id, origin, status, created_by) VALUES ($1, 'backfill', 'active', 'test')`, [org])
    const template = await storeTemplate(fx.db)
    const { deriveProjectionSheetId } = await import('../../src/multitable/approval-record-projection-service')
    await fx.db.query('INSERT INTO meta_sheets (id, base_id, name) VALUES ($1, $2, $1)',
      [deriveProjectionSheetId(template, org), fx.objects.b.ids.base])
    const id = await storeInstance(fx.db, org, { template })
    await expect(service.reconcile(id)).rejects.toThrow('another base')
    expect(await placeOf(id)).toBeUndefined()
    expect(await registered(org)).toEqual([])
    await fx.db.query('DELETE FROM approval_instances WHERE id = $1', [id])
  })

  it('refuses a registration that would name a base of another organization or an ordinary one', async () => {
    const refused = async (orgId: string, baseId: string, constraint: string) =>
      expect(fx.db.query('INSERT INTO approval_projection_bases (org_id, base_id) VALUES ($1, $2)', [orgId, baseId]))
        .rejects.toMatchObject({ constraint })
    const base = async (id: string, orgId: string) =>
      fx.db.query('INSERT INTO meta_bases (id, name, org_id) VALUES ($1, $1, $2)', [id, orgId])
    const org = `bases-${randomUUID().slice(0, 8)}`
    await fx.db.query(`INSERT INTO orgs (org_id, origin, status, created_by) VALUES ($1, 'backfill', 'active', 'test')`, [org])
    const foreign = `${DEFAULT_BASE}_${'a'.repeat(24)}`
    await base(foreign, fx.orgs.b)
    await refused(org, foreign, 'approval_projection_base_same_org')
    await base(`ordinary-${org}`, org)
    await refused(org, `ordinary-${org}`, 'approval_projection_base_form')
    await refused(org, DEFAULT_BASE, 'approval_projection_base_same_org')
    const own = `${DEFAULT_BASE}_${'c'.repeat(24)}`
    await base(own, org)
    await fx.db.query(`UPDATE orgs SET status = 'closed', closed_at = now() WHERE org_id = $1`, [org])
    await refused(org, own, 'org_closed')
    await fx.db.query('DELETE FROM meta_bases WHERE id = ANY($1)', [[foreign, own]])
  })

  it('shows a member of any organization only the rows they take part in', async () => {
    await fx.moveMover()
    const { base, sheet } = await placeOf(fx.objects.b.ids.approval!)
    const foreign = await storeInstance(fx.db, fx.orgs.b, {
      template: fx.objects.b.ids.approvalTemplate, requester: fx.targets.users.bind,
    })
    await service.reconcile(foreign)
    const own = record(fx.objects.b.ids.approval!)
    expect(await rowsRead('bAdmin', sheet)).toEqual({ status: 200, rows: [own, record(foreign)].sort() })
    expect(await rowsRead('bMember', sheet)).toEqual({ status: 200, rows: [own] })
    expect((await get('bMember', `/records/${record(foreign)}?sheetId=${sheet}`)).status).toBe(403)
    // A member of the same organization with every multitable permission and no part in these approvals.
    expect(await rowsRead('moved', sheet)).toEqual({ status: 403, rows: [] })
    expect((await get('moved', '/bases')).status).toBe(200)
    expect(await basesListed('moved')).not.toContain(base)
    expect(await basesListed('bMember')).toContain(base)
    const counted = (await get('bMember', '/bases?includeRecordCounts=true')).data.bases as Array<{ id: string; recordCount: number }>
    expect(counted.find(row => row.id === base)?.recordCount).toBe(1)
    const context = async (id: string) => {
      const reply = await get('moved', `/context?baseId=${id}`)
      return [reply.status, reply.text.replaceAll(id, '')]
    }
    expect(await context(base)).toEqual(await context(`${DEFAULT_BASE}_${'f'.repeat(24)}`))
    expect((await get('bAdmin', `/bases/${base}/trash`)).status).toBe(403)

    const { resolveSheetCapabilitiesForUser } = await import('../../src/multitable/sheet-capabilities')
    const { resolveCopyTargetWritable } = await import('../../src/multitable/permission-service')
    const query = fx.db.query.bind(fx.db)
    const inB = { actingOrgId: fx.orgs.b }
    const capabilities = async (user: string) =>
      (await resolveSheetCapabilitiesForUser(query, sheet, user, undefined, inB)).capabilities
    expect(await capabilities(fx.users.moved)).toMatchObject({ canRead: false, canEditRecord: false, canManageFields: false })
    expect(await capabilities(fx.users.bMember)).toMatchObject({ canRead: true, canEditRecord: false, canManageFields: false })
    expect(await resolveCopyTargetWritable({ userId: fx.users.bAdmin, isAdminRole: true, ...inB }, query, base)).toBe(false)
  })

  it('takes a base for a projection because it is registered, not because its id looks like one', async () => {
    const lookalike = `${DEFAULT_BASE}_${'e'.repeat(24)}`
    const [plain, row] = [randomUUID(), randomUUID()]
    await fx.db.query('INSERT INTO meta_bases (id, name, org_id) VALUES ($1, $1, $2)', [lookalike, fx.orgs.b])
    await fx.db.query('INSERT INTO meta_sheets (id, base_id, name) VALUES ($1, $2, $1)', [plain, lookalike])
    await fx.db.query(`INSERT INTO meta_fields (id, sheet_id, name, type) VALUES ($1, $2, 'Name', 'string')`, [randomUUID(), plain])
    await fx.db.query(`INSERT INTO meta_records (id, sheet_id, data) VALUES ($1, $2, '{}')`, [row, plain])
    const { base, sheet } = await placeOf(fx.objects.b.ids.approval!)
    // An ordinary sheet of the organization: whoever may read its tables reads all of it.
    expect(await rowsRead('bMember', plain)).toEqual({ status: 200, rows: [row] })
    expect(await basesListed('bMember')).toEqual(expect.arrayContaining([base, lookalike]))
    expect((await get('bAdmin', `/bases/${lookalike}/trash`)).status).toBe(200)
    expect((await get('bAdmin', `/bases/${base}/trash`)).status).toBe(403)

    const rights = await import('../../src/multitable/permission-service')
    const { resolveSheetCapabilitiesForUser } = await import('../../src/multitable/sheet-capabilities')
    const run = vi.fn((sql: string, params?: unknown[]) => fx.db.query(sql, params))
    const inB = { actingOrgId: fx.orgs.b }
    expect(await rights.resolveCopyTargetWritable({ userId: fx.users.bAdmin, isAdminRole: true, ...inB }, run, lookalike)).toBe(true)
    expect(await rights.resolveCopyTargetWritable({ userId: fx.users.bAdmin, isAdminRole: true, ...inB }, run, base)).toBe(false)
    const { capabilities } = await resolveSheetCapabilitiesForUser(run, plain, fx.users.bMember, undefined, inB)
    expect(capabilities).toMatchObject({ canRead: true, canEditRecord: true })
    expect(await rights.loadApprovalProjectionParticipantSheetIds(run, [plain, sheet], fx.users.bMember)).toEqual(new Set([sheet]))

    // One statement for any number of sheets; the row switch asks the registry only about an id that can be in it.
    const asked = async (work: () => Promise<unknown>) => {
      run.mockClear()
      return [await work(), run.mock.calls.length]
    }
    const ordinary = fx.objects.b.ids.sheet!
    const denied = (id: string) => () => rights.loadRowLevelReadDenyEnabled(run, id)
    expect(await asked(() => rights.loadApprovalProjectionSheetIds(run, [ordinary, plain, sheet]))).toEqual([new Set([sheet]), 1])
    expect(await asked(denied(ordinary))).toEqual([false, 1])
    expect(await asked(denied(plain))).toEqual([false, 2])
    expect(await asked(denied(sheet))).toEqual([true, 2])
    vi.stubEnv('MULTI_ORG_ENABLED', 'false')
    const first = (await placeOf(fx.objects.a.ids.approval!)).sheet
    expect(await asked(() => rights.loadApprovalProjectionSheetIds(run, [ordinary, first]))).toEqual([new Set([first]), 1])
    expect(await asked(denied(ordinary))).toEqual([false, 1])
    expect(await asked(denied(first))).toEqual([true, 1])
    const { loadApprovalProjectionBaseIds } = await import('../../src/multitable/approval-projection-constants')
    // For sheets read in one batch: the bases are asked about together, and an ordinary one of the same shape is none.
    const inBatch = async (...bases: string[]) => {
      const projections = await loadApprovalProjectionBaseIds(run, bases)
      return bases.map(id => [rights.rowLevelReadDenyEnabledForSheet({ base_id: id }, projections), rights.rowLevelReadDenyEnabledForSheet({ base_id: id, enabled: true }, projections)])
    }
    expect(await asked(() => inBatch(lookalike, DEFAULT_BASE))).toEqual([[[false, true], [true, true]], 0])
    vi.unstubAllEnvs()
    expect(await asked(() => inBatch(lookalike, base, fx.objects.b.ids.base!))).toEqual([[[false, true], [true, true], [false, true]], 1])
    await fx.db.query('DELETE FROM meta_records WHERE id = $1', [row])
    await fx.db.query('DELETE FROM meta_sheets WHERE id = $1', [plain])
    await fx.db.query('DELETE FROM meta_bases WHERE id = $1', [lookalike])
  })

  it('answers the administrator of another organization as for a projection that does not exist', async () => {
    const { base, sheet } = await placeOf(fx.objects.b.ids.approval!)
    const answer = async (path: string, id: string) => {
      const reply = await get('aAdmin', path + id)
      return [reply.status, reply.text.replaceAll(id, '')]
    }
    expect(await answer('/records?sheetId=', sheet)).toEqual(await answer('/records?sheetId=', `sht_apr_proj_${'0'.repeat(32)}`))
    expect(await answer('/context?baseId=', base)).toEqual(await answer('/context?baseId=', `${DEFAULT_BASE}_${'0'.repeat(24)}`))
    expect(await basesListed('aAdmin')).not.toContain(base)
    expect(await basesListed('aAdmin')).toContain(DEFAULT_BASE)
  })

  it('keeps the ids of projections from clients', async () => {
    const baseId = `${DEFAULT_BASE}_${'0'.repeat(24)}`
    const sheetId = 'sht_apr_proj_client'
    const post = (path: string, body: unknown) => fx.call('bAdmin', 'POST', `/api/multitable${path}`, { body })
    const sheet = { id: sheetId, baseId: fx.objects.b.ids.base, name: 'Client' }
    const asked = async () => (await fx.db.query(
      'SELECT id FROM meta_bases WHERE id = $1 UNION ALL SELECT id FROM meta_sheets WHERE id = $2', [baseId, sheetId])).rows
    // In strict mode the server names a base and a sheet: an id of a projection that is asked for is as good as none.
    const madeBase = await post('/bases', { id: baseId, name: 'Client' })
    const madeSheet = await post('/sheets', sheet)
    expect([madeBase.status, madeSheet.status], `${madeBase.text} ${madeSheet.text}`).toEqual([201, 200])
    const [ownBase, ownSheet] = [madeBase.data.data.base.id, madeSheet.data.data.sheet.id]
    expect(ownBase.startsWith(DEFAULT_BASE)).toBe(false)
    expect(ownSheet.startsWith('sht_apr_proj_')).toBe(false)
    expect(await asked()).toEqual([])
    await fx.db.query('DELETE FROM meta_sheets WHERE id = $1', [ownSheet])
    await fx.db.query('DELETE FROM meta_bases WHERE id = $1', [ownBase])
    vi.stubEnv('MULTI_ORG_ENABLED', 'false')
    expect((await post('/bases', { id: baseId, name: 'Client' })).status).toBe(403)
    expect((await post('/sheets', sheet)).status).toBe(200)
    await fx.db.query('DELETE FROM meta_sheets WHERE id = $1', [sheetId])
  })

  it('keeps a row where it is while something hangs on it that its approval does not say, and names what', async () => {
    const template = fx.objects.b.ids.approvalTemplate!
    const sheet = `sht_apr_proj_${template}`
    const own = fx.objects.b.ids.record!
    const link = (from: string, to: string) => fx.db.query(
      'INSERT INTO meta_links (id, field_id, record_id, foreign_record_id) VALUES ($1, $2, $3, $4)', [randomUUID(), `${sheet}__status`, from, to])
    const comment = (id: string) => fx.db.query(
      `INSERT INTO meta_comments (id, spreadsheet_id, row_id, target_id, container_id, content, author_id)
       VALUES ($1, $2, $3, $3, $2, 'Note', 'somebody')`, [randomUUID(), sheet, id])
    const batch = randomUUID()
    /** One row of a batch and of its delivery: what the message was about, and the row it still opens, if it does. */
    const mergedMessage = async (id: string, live: string | null) => {
      const delivery = randomUUID()
      await fx.db.query(`INSERT INTO meta_automation_batches (id, sheet_id, rule_id, action_key, action_type, status, due_at)
        VALUES ($1, $2, 'rule', '0', 'send_notification', 'sent', now()) ON CONFLICT DO NOTHING`, [batch, sheet])
      await fx.db.query('INSERT INTO meta_automation_batch_rows (batch_id, record_id, live_record_id, root_hash) VALUES ($1, $2, $3, $4)', [batch, id, live, randomUUID()])
      await fx.db.query(`INSERT INTO meta_automation_batch_deliveries (id, batch_id, recipient_id, view_id, status) VALUES ($1, $2, $3, 'view', 'sent')`, [delivery, batch, `reader-${delivery}`])
      await fx.db.query('INSERT INTO meta_automation_batch_delivery_rows (delivery_id, record_id, live_record_id) VALUES ($1, $2, $3)', [delivery, id, live])
    }
    const cases: Array<[hangs: string, add: (id: string) => Promise<unknown>]> = [
      ['comments 2', async id => { await comment(id); await comment(id) }],
      ['links 1', id => link(id, own)],
      ['links 1', id => link(own, id)],
      ['attachments 1', id => fx.db.query(
        `INSERT INTO multitable_attachments (id, sheet_id, record_id, storage_file_id, filename, mime_type, storage_path)
         VALUES ($1, $2, $3, $1, 'note.txt', 'text/plain', $1)`, [randomUUID(), sheet, id])],
      ['permissions 1', id => fx.db.query(
        `INSERT INTO record_permissions (sheet_id, record_id, subject_type, subject_id, access_level) VALUES ($1, $2, 'user', 'somebody', 'read')`,
        [sheet, id])],
      ['subscriptions 1', id => fx.db.query(
        'INSERT INTO meta_record_subscriptions (sheet_id, record_id, user_id) VALUES ($1, $2, $3)', [sheet, id, 'somebody'])],
      ['values 1', id => fx.db.query(`UPDATE meta_records SET data = data || '{"own": "note", "empty": ""}' WHERE id = $1`, [id])],
      ['lock 1', id => fx.db.query('UPDATE meta_records SET locked = true WHERE id = $1', [id])],
      ['unsaved edits 2', id => fx.db.query(
        `INSERT INTO meta_record_yjs_control (record_id, epoch, written_seq, confirmed_seq) VALUES ($1, 'epoch', 3, 1)`, [id])],
      ['API writes 1, history 1', async id => {
        await fx.db.query(`INSERT INTO meta_record_revisions (sheet_id, record_id, version, action) VALUES ($1, $2, 2, 'update')`, [sheet, id])
        await fx.db.query(`INSERT INTO oapi_write_audit (token_id, actor_id, operation, scope, sheet_id, record_ids, outcome)
          VALUES ('token', 'somebody', 'update', 'records:write', $1, $2, 'committed')`,
          [sheet, [id]])
      }],
      // A plan somebody has looked at and not sent yet: it names its rows, and nothing else does.
      ['batch plans 1', async id => {
        const push = randomUUID()
        await fx.db.query(`INSERT INTO multitable_batch_pushes (id, sheet_id, actor_id, selection_hash, group_field_ids) VALUES ($1, $2, 'somebody', 'hash', '[]')`, [push, sheet])
        await fx.db.query(`INSERT INTO multitable_batch_push_groups (id, push_id, position, group_values, records)
          VALUES ($1, $2, 0, '[]', $3)`, [randomUUID(), push, JSON.stringify([{ id, version: 1 }])])
      }],
      // A merged message whose link still opens the row: it waits for its batch, and it has been sent.
      ['automation 2', id => mergedMessage(id, id)],
      // One whose link was emptied opens nothing any more, and goes on saying which row it was about.
      ['automation 2', id => mergedMessage(id, null)],
      ['automation 1', id => fx.db.query(`INSERT INTO automation_rules (id, sheet_id, name, trigger_type, action_type, action_config, enabled)
        VALUES ($1, $2, 'rule', 'record.created', 'update_record', $3, false)`, [randomUUID(), sheet, JSON.stringify({ targetRecordId: id })])],
      // What an event said when it happened: a run of a rule, a message to another system, one that waits for its turn.
      ['automation 1', id => fx.db.query('INSERT INTO multitable_automation_executions (id, rule_id, sheet_id, status, trigger_event) VALUES ($1, $2, $3, $4, $5)',
        [randomUUID(), rule, sheet, 'success', happened(id)])],
      ['webhooks 1', id => fx.db.query('INSERT INTO multitable_webhook_deliveries (id, webhook_id, event, payload) VALUES ($1, $2, $3, $4)',
        [randomUUID(), hook, 'record.updated', happened(id)])],
      // With the organization of the sheet it happened on, as its writer stores an event in strict mode (MO-H10c).
      ['automation 1', id => fx.db.query(`INSERT INTO meta_automation_outbox (id, event_type, payload, manifest_version, event_id, org_id)
        VALUES ($1, $2, $3, 1, $1, (SELECT b.org_id FROM meta_sheets s JOIN meta_bases b ON b.id = s.base_id WHERE s.id = $4))`,
        [randomUUID(), 'record.updated', happened(id), sheet])],
      ['AI runs 1', id => fx.db.query(`INSERT INTO multitable_ai_bulk_preview_cache (run_id, record_id, actor_id, sheet_id, field_id, preview_version, proposed_value, expires_at)
        VALUES ($1, $2, 'somebody', $3, $4, 1, 'x', now())`, [randomUUID(), id, sheet, `${sheet}__status`])],
    ]
    const happened = (id: string) => JSON.stringify({ sheetId: sheet, recordId: id })
    const [rule, hook] = [randomUUID(), randomUUID()]
    await fx.db.query(`INSERT INTO automation_rules (id, sheet_id, name, trigger_type, action_type, action_config, enabled)
      VALUES ($1, $2, 'rule', 'record.created', 'update_record', '{}', false)`, [rule, sheet])
    await fx.db.query(`INSERT INTO multitable_webhooks (id, name, url, created_by, org_id) VALUES ($1, 'hook', 'https://hook.test', 'somebody', $2)`, [hook, fx.orgs.a])
    const ids: string[] = []
    vi.stubEnv('MULTI_ORG_ENABLED', 'false')
    for (let count = 0; count <= cases.length; count += 1) {
      const id = await storeInstance(fx.db, fx.orgs.b, { template })
      expect(await service.reconcile(id)).toMatchObject({ status: 'projected' })
      ids.push(id)
    }
    vi.unstubAllEnvs()
    const [plain, ...held] = ids as [string, ...string[]]
    for (const [index, [, add]] of cases.entries()) await add(record(held[index]!))
    const tables = ['meta_links', 'meta_comments', 'multitable_attachments', 'record_permissions', 'meta_record_subscriptions',
      'multitable_batch_pushes', 'multitable_batch_push_groups', 'meta_automation_batch_rows', 'meta_automation_batch_delivery_rows',
      'multitable_automation_executions', 'multitable_webhook_deliveries', 'meta_automation_outbox', 'multitable_ai_bulk_preview_cache']
    const hanging = async () => Promise.all([...tables.map(table => `SELECT to_jsonb(t) AS row FROM ${table} t`),
      `SELECT to_jsonb(r) AS row FROM meta_records r WHERE id IN (${held.map(id => `'${record(id)}'`).join(', ')})`]
      .map(async statement => (await fx.db.query(`${statement} ORDER BY 1`)).rows))
    const before = await hanging()
    const kept = { ...summary, found: ids.length, kept: held.length, attached: {
      comments: 2, links: 2, attachments: 1, permissions: 1, subscriptions: 1, values: 1, lock: 1, 'unsaved edits': 2, 'API writes': 1, history: 1,
      'batch plans': 1, automation: 7, webhooks: 1, 'AI runs': 1,
    } }
    const { HARD_RULE_SPEC, readScanCatalog, runHardRuleCheck } = await import('../../src/org/hard-rule-scanner')
    const naming = ['x:meta_automation_batch_rows.record_id', 'x:meta_automation_batch_rows.live_record_id',
      'x:meta_automation_batch_delivery_rows.record_id', 'x:meta_automation_batch_delivery_rows.live_record_id',
      'json:multitable_automation_executions.trigger_event', 'json:multitable_webhook_deliveries.payload', 'json:meta_automation_outbox.payload',
      'x:multitable_ai_bulk_preview_cache.record_id']
    /** What the readiness scan counts of messages and events, run as it runs itself: compiling its statements takes longer than they do. */
    const scanned = async () => {
      const client = await fx.db.connect()
      try {
        await client.query('SET jit = off')
        const query = client.query.bind(client) as typeof fx.db.query
        const catalog = await readScanCatalog(query)
        const counts: Record<string, unknown> = {}
        for (const id of naming) {
          const run = await runHardRuleCheck(query, HARD_RULE_SPEC, catalog, HARD_RULE_SPEC.checks.find(check => check.id === id)!)
          counts[id] = run.state === 'ran' ? run.counts : run
        }
        return counts
      } finally { client.release(true) }
    }
    const scannedBefore = await scanned()
    for (const [id, counts] of Object.entries(scannedBefore)) expect(counts, id).toEqual({ violations: 0, dangling: 0, unresolved: 0, listed: 0 })
    const lines: string[] = []
    const log = (message: string) => { lines.push(message) }
    const said = held.map((id, index) => `approval ${id} stays where it is: ${cases[index]![0]}`).sort()
    const [counted, toldBefore] = [await move({ apply: false, log }), lines.splice(0)]
    const done = await move({ apply: true, log })
    // Nobody has cleared anything away yet: what stayed behind names no row that lies in another organization by now.
    expect(await scanned()).toEqual(scannedBefore)
    expect(counted).toEqual(kept)
    expect(toldBefore.sort()).toEqual(said)
    expect(done).toEqual({ ...kept, moved: 1 })
    expect(lines.splice(0).sort()).toEqual(said)
    expect(await hanging()).toEqual(before)
    for (const id of held) expect((await placeOf(id)).base).toBe(DEFAULT_BASE)
    const target = await placeOf(fx.objects.b.ids.approval!)
    expect(await placeOf(plain)).toEqual(target)

    // Somebody takes care of what hangs on them, and the next run moves them.
    for (const table of ['meta_comments', 'record_permissions', 'meta_record_subscriptions', 'meta_record_revisions']) {
      await fx.db.query(`DELETE FROM ${table} WHERE ${table === 'meta_comments' ? 'row_id' : 'record_id'} = ANY($1::text[])`, [held.map(record)])
    }
    await fx.db.query('DELETE FROM multitable_batch_push_groups WHERE push_id IN (SELECT id FROM multitable_batch_pushes WHERE sheet_id = $1)', [sheet])
    await fx.db.query('DELETE FROM multitable_batch_pushes WHERE sheet_id = $1', [sheet])
    await fx.db.query('DELETE FROM meta_automation_batches WHERE id = $1', [batch])
    await fx.db.query('DELETE FROM automation_rules WHERE sheet_id = $1', [sheet])
    await fx.db.query('DELETE FROM multitable_automation_executions WHERE rule_id = $1', [rule])
    await fx.db.query('DELETE FROM multitable_webhooks WHERE id = $1', [hook])
    await fx.db.query(`DELETE FROM meta_automation_outbox WHERE payload ->> 'sheetId' = $1`, [sheet])
    await fx.db.query('DELETE FROM multitable_ai_bulk_preview_cache WHERE sheet_id = $1', [sheet])
    await fx.db.query('DELETE FROM meta_links WHERE field_id = $1', [`${sheet}__status`])
    await fx.db.query('DELETE FROM oapi_write_audit WHERE sheet_id = $1', [sheet])
    await fx.db.query('UPDATE multitable_attachments SET deleted_at = now() WHERE sheet_id = $1', [sheet])
    await fx.db.query('UPDATE meta_record_yjs_control SET confirmed_seq = written_seq WHERE record_id = ANY($1::text[])', [held.map(record)])
    await fx.db.query(`UPDATE meta_records SET locked = false, data = data - 'own' WHERE id = ANY($1::text[])`, [held.map(record)])
    expect(await move({ apply: true })).toEqual({ ...summary, found: held.length, moved: held.length })
    for (const id of held) expect(await placeOf(id)).toEqual(target)
  })

  it('counts every column that names a record, or says why not', async () => {
    const { NAMES_A_RECORD } = await import('../../scripts/move-approval-projection-rows')
    const pluginRows = 'names a row of the sheets a plugin registered as its own, and a projection sheet is none of them'
    const notCounted: Record<string, string> = {
      'approval_record_projection.record_id': 'the mapping, written anew with the row',
      'oapi_write_audit.record_ids': 'a list: counted by a statement of its own',
      'meta_comments.target_id': 'names the same row as row_id',
      'meta_automation_batch_rows.live_record_id': 'the same row as record_id, or none any more',
      'meta_automation_batch_delivery_rows.live_record_id': 'the same row as record_id, or none any more',
      'meta_record_yjs_control.record_id': 'counted while it holds edits the row does not have',
      'meta_record_yjs_states.record_id': 'made from the row, and not opened again for the one that takes its place',
      'meta_record_yjs_updates.record_id': 'made from the row, and not opened again for the one that takes its place',
      'dingtalk_person_deliveries.record_id': 'says what a message was about when it was sent, and the scan only lists it',
      'attendance_report_projection_anchors.projection_record_id': pluginRows,
      'integration_yida_setting_operations.record_id': pluginRows,
    }
    const names = Object.entries(REFERENCE_COLUMNS)
      .filter(([column, entry]) => (/(^|[:,])meta_records(,|$)/.test(entry.target) || (entry.fks ?? []).some(fk => /-> meta_records\(/.test(fk)))
        // Rows of the registered sheets of the stock preparation, like the two plugins above.
        && !/^(integration_)?stock_prep_/.test(column))
      .map(([column]) => column)
    const counted = NAMES_A_RECORD.map(([, table, column]) => `${table}.${column}`)
    expect([...counted, ...Object.keys(notCounted)].sort()).toEqual(names.sort())
  })

  it('counts every document that names a record, or says why not', async () => {
    const { NAMES_A_RECORD_IN_JSON } = await import('../../scripts/move-approval-projection-rows')
    const { HARD_RULE_SPEC } = await import('../../src/org/hard-rule-scanner')
    const ticket = 'the ticket an approval was asked for: a row of a sheet of the after-sales plugin'
    const notCounted: Record<string, string> = {
      'approval_instances.metadata': ticket,
      'approval_instances.subject_snapshot': ticket,
      'multitable_automation_approval_bridges.trigger_event': 'names the same row as record_id',
      'multitable_automation_suspensions.trigger_event': 'names the same row as record_id',
    }
    const names = HARD_RULE_SPEC.checks.flatMap(check => (check.kind === 'json' && check.paths.some(([, target]) => target === 'record')
      && !/^(integration_)?stock_prep_/.test(check.table) ? [`${check.table}.${check.column}`] : []))
    const counted = NAMES_A_RECORD_IN_JSON.map(([, table, column]) => `${table}.${column}`)
    expect([...new Set([...counted, ...Object.keys(notCounted)])].sort()).toEqual([...new Set(names)].sort())
  })

  it('leaves older rows to the operator, whose command moves each of them once', async () => {
    const template = fx.objects.b.ids.approvalTemplate!
    const moved = [await storeInstance(fx.db, fx.orgs.b, { template }), await storeInstance(fx.db, fx.orgs.b, { template })]
    const unowned = await storeInstance(fx.db, null, { template })
    vi.stubEnv('MULTI_ORG_ENABLED', 'false')
    for (const id of [...moved, unowned]) expect(await service.reconcile(id)).toMatchObject({ status: 'projected' })
    await expect(move({ apply: true })).rejects.toThrow('MULTI_ORG_ENABLED')
    vi.unstubAllEnvs()
    for (const id of [...moved, unowned]) expect((await placeOf(id)).base).toBe(DEFAULT_BASE)

    // The server neither refreshes such a row where it lies nor moves it, and it holds nobody up. One of the two approvals
    // has gone on since it was projected, the other one has not.
    await fx.db.query('UPDATE approval_instances SET version = version + 1, updated_at = $2 WHERE id = $1', [moved[0], '2000-01-01'])
    let before = await stored(fx.db)
    for (const id of moved) expect(await service.reconcile(id)).toEqual({ status: 'skipped', reason: 'misplaced' })
    const next = await storeInstance(fx.db, fx.orgs.b, { template, updatedAt: '2000-01-02' })
    expect(await service.sweep({ limit: 1 })).toEqual({ scanned: 1, reconciled: 1 })
    await fx.db.query('DELETE FROM meta_records WHERE id = $1', [record(next)])
    await fx.db.query('DELETE FROM approval_record_projection WHERE instance_id = $1', [next])
    await fx.db.query('DELETE FROM approval_instances WHERE id = $1', [next])
    expect(await stored(fx.db)).toEqual(before)

    expect(await move({ apply: false })).toEqual({ ...summary, found: 3, left: 1 })
    expect(await stored(fx.db)).toEqual(before)

    // Batch by batch it says where it is, and it goes on from there.
    const inOrder = (await fx.db.query<{ id: string }>('SELECT id FROM unnest($1::text[]) AS id ORDER BY id', [[...moved, unowned]]))
      .rows.map(row => row.id)
    const lines: string[] = []
    expect(await move({ apply: false, batchSize: 1, log: (message) => { lines.push(message) } })).toEqual({ ...summary, found: 3, left: 1 })
    expect(lines).toEqual(inOrder.map((id, index) => `${index + 1} row(s) so far; to go on from here: --after ${id}`))
    expect((await move({ apply: false, after: inOrder[0] })).found).toBe(2)

    expect(await move({ apply: true, batchSize: 1 })).toEqual({ ...summary, found: 3, moved: 2, left: 1 })
    const target = await placeOf(fx.objects.b.ids.approval!)
    for (const [index, id] of moved.entries()) {
      expect(await placeOf(id)).toEqual(target)
      expect(await service.reconcile(id)).toMatchObject({ status: 'noop', version: 2 - index })
    }
    expect((await placeOf(unowned)).base).toBe(DEFAULT_BASE)
    expect((await rowsRead('aAdmin', `sht_apr_proj_${template}`)).rows).toEqual([record(unowned)])

    before = await stored(fx.db)
    expect(await move({ apply: true })).toEqual({ ...summary, found: 1, left: 1 })
    expect(await stored(fx.db)).toEqual(before)
  })

  // The command that divides templates goes through the whole database, so this case comes last.
  it('leaves the row of an approval that got a copy of its template to the operator too', async () => {
    const { deriveProjectionSheetId } = await import('../../src/multitable/approval-record-projection-service')
    const { copySharedApprovalTemplates } = await import('../../scripts/copy-shared-approval-templates')
    const template = await storeTemplate(fx.db)
    const [kept, written, deleted] = [await storeInstance(fx.db, fx.orgs.a, { template }),
      await storeInstance(fx.db, fx.orgs.a, { template }), await storeInstance(fx.db, fx.orgs.a, { template })] as const
    const approvals = [kept, written, deleted]
    // The organization with most approvals keeps the template.
    for (let count = 0; count < 4; count += 1) await storeInstance(fx.db, fx.orgs.b, { template })
    for (const id of approvals) expect(await service.reconcile(id)).toMatchObject({ status: 'projected' })
    await copySharedApprovalTemplates(fx.db, { apply: true })
    const copies = (await fx.db.query<{ id: string }>(
      'SELECT DISTINCT template_id AS id FROM approval_instances WHERE id = ANY($1::text[])', [approvals])).rows
    expect(copies).toHaveLength(1)
    const copy = copies[0]!.id
    expect(copy).not.toBe(template)
    const goOn = (id: string) =>
      fx.db.query('UPDATE approval_instances SET version = version + 1, updated_at = $2 WHERE id = $1', [id, '2000-01-01'])

    // A server that still serves one organization writes the mapping anew and leaves the row where it is. Somebody else
    // deleted a row, so only the mapping is left of it.
    vi.stubEnv('MULTI_ORG_ENABLED', 'false')
    await goOn(written)
    expect(await service.reconcile(written)).toMatchObject({ status: 'projected' })
    vi.unstubAllEnvs()
    await fx.db.query('DELETE FROM meta_records WHERE id = $1', [record(deleted)])
    const [oldSheet, newSheet] = [deriveProjectionSheetId(template), deriveProjectionSheetId(copy)]
    expect(await placeOf(kept)).toMatchObject({ mapped_sheet: oldSheet, sheet: oldSheet })
    expect(await placeOf(written)).toMatchObject({ mapped_sheet: newSheet, sheet: oldSheet })
    expect(await placeOf(deleted)).toMatchObject({ mapped_sheet: oldSheet, sheet: null })

    // The base is the right one in every case, and yet none of them is written, and none holds up another approval.
    for (const id of approvals) {
      await goOn(id)
      expect(await service.reconcile(id)).toEqual({ status: 'skipped', reason: 'misplaced' })
    }
    const next = await storeInstance(fx.db, fx.orgs.a, { template: copy, updatedAt: '2000-01-02' })
    expect(await service.sweep({ limit: 1 })).toEqual({ scanned: 1, reconciled: 1 })
    expect(await placeOf(next)).toMatchObject({ base: DEFAULT_BASE, sheet: newSheet })

    const { found, moved, left, attached, failed } = await move({ apply: true })
    expect({ attached, failed, rest: found - moved - left }).toEqual({ attached: {}, failed: 0, rest: 0 })
    for (const id of approvals) {
      expect(await placeOf(id)).toEqual(await placeOf(next))
      expect(await service.reconcile(id)).toMatchObject({ status: 'noop' })
    }
    expect(await move({ apply: false })).toMatchObject({ found: left, left })
  })
})

describe.skipIf(!url)('projected approvals of a deployment with one organization', () => {
  let scratch: MigratedScratchDatabase
  let db: Pool
  let kysely: Kysely<unknown>
  let service: ApprovalRecordProjectionService
  let move: Move
  let template: string

  const undone = async (work: (trx: Transaction<unknown>) => Promise<void>) => {
    const undo = new Error('undo')
    await expect(kysely.transaction().execute(async (trx) => {
      await work(trx)
      throw undo
    })).rejects.toBe(undo)
  }

  beforeAll(async () => {
    scratch = await createMigratedScratchDatabase(url!, 'aprproj')
    db = new Pool({ connectionString: scratch.url, max: 2 })
    kysely = new Kysely<unknown>({ dialect: new PostgresDialect({ pool: db }) })
    process.env.DATABASE_URL = scratch.url
    vi.resetModules()
    const { ApprovalRecordProjectionService } = await import('../../src/multitable/approval-record-projection-service')
    service = new ApprovalRecordProjectionService()
    move = (await import('../../scripts/move-approval-projection-rows')).moveApprovalProjectionRows
    template = await storeTemplate(db)
  }, 300_000)

  afterEach(() => { vi.unstubAllEnvs() })
  afterAll(async () => {
    process.env.DATABASE_URL = url
    await (await import('../../src/db/pg')).pool?.end()
    await db?.end()
    await scratch?.drop()
  }, 120_000)

  it('is migrated without a base and registers none', async () => {
    expect((await db.query('SELECT * FROM approval_projection_bases')).rows).toEqual([])
    expect((await db.query(`SELECT * FROM mo.mo_scoped_table_blockers() WHERE table_name = 'approval_projection_bases'`)).rows)
      .toEqual([{ table_name: 'approval_projection_bases', checked: true, unattributed: '0', unresolved: '0', drift: '0' }])
  })

  it('knows whose the base is that it makes when there are several organizations already', async () => {
    await undone(async (trx) => {
      await sql`INSERT INTO orgs (org_id, origin, created_by) VALUES ('second', 'backfill', 'test')`.execute(trx)
      // As this mode writes it: without an organization.
      await sql`INSERT INTO meta_bases (id, name) VALUES (${DEFAULT_BASE}, 'Approval Records (system)')`.execute(trx)
      const base = async () => (await sql<{ org_id: string | null; blocking: string }>`SELECT b.org_id, s.unattributed + s.unresolved + s.drift AS blocking
        FROM meta_bases b, mo.mo_scoped_table_blockers() s WHERE b.id = ${DEFAULT_BASE} AND s.table_name = 'meta_bases'`.execute(trx)).rows[0]!
      expect(await base()).toMatchObject({ org_id: null })
      expect(Number((await base()).blocking)).toBeGreaterThan(0)
      await applyBaseVerdicts(trx)
      expect(await base()).toEqual({ org_id: 'default', blocking: '0' })
      expect((await sql`SELECT * FROM approval_projection_bases`.execute(trx)).rows).toEqual([{ org_id: 'default', base_id: DEFAULT_BASE }])
    })
  })

  it.each([true, false])('is migrated where isolation is enforced already, and not taken back there (with a base: %s)', async (exists) => {
    await undone(async (trx) => {
      // The later migrations wrap the same switch guard, so they are taken back first.
      for (const later of orgMigrationsAfter('20261229239000')) await later.down(trx)
      await migration.down(trx)
      if (exists) await sql`INSERT INTO meta_bases (id, name, org_id) VALUES (${DEFAULT_BASE}, 'Approval Records (system)', 'default')`.execute(trx)
      await sql`UPDATE org_isolation_rules SET mode = 'closed', changed_by = 'test' WHERE rule = 'registry'`.execute(trx)
      await sql`UPDATE org_isolation_rules SET mode = 'enforcing', changed_by = 'test' WHERE rule IN ('single_home', 'directory_sources')`.execute(trx)
      await sql`UPDATE org_isolation_rules SET mode = 'enforcing', changed_by = 'test' WHERE rule = 'isolation'`.execute(trx)
      await migration.up(trx)
      expect((await sql`SELECT * FROM approval_projection_bases`.execute(trx)).rows)
        .toEqual(exists ? [{ org_id: 'default', base_id: DEFAULT_BASE }] : [])
      await expect(migration.down(trx)).rejects.toMatchObject({ code: '55000' })
    })
  })

  it('counts a base that went to another organization than its registration says', async () => {
    await undone(async (trx) => {
      await sql`INSERT INTO orgs (org_id, origin, created_by) VALUES ('second', 'backfill', 'test')`.execute(trx)
      await sql`INSERT INTO meta_bases (id, name, org_id) VALUES (${DEFAULT_BASE}, 'Approval Records (system)', 'default')`.execute(trx)
      const drift = async () => (await sql`SELECT * FROM mo.mo_scoped_table_blockers() WHERE table_name = 'approval_projection_bases'`.execute(trx)).rows
      const counted = [{ table_name: 'approval_projection_bases', checked: true, unattributed: '0', unresolved: '0', drift: '1' }]
      const registered = async () => (await sql`SELECT * FROM approval_projection_bases`.execute(trx)).rows
      await sql`UPDATE meta_bases SET org_id = 'second' WHERE id = ${DEFAULT_BASE}`.execute(trx)
      expect(await registered()).toEqual([{ org_id: 'default', base_id: DEFAULT_BASE }])
      expect(await drift()).toEqual(counted)
      // Given to the other organization at once, it was never registered; there it would pass for an ordinary base.
      await sql`DELETE FROM meta_bases WHERE id = ${DEFAULT_BASE}`.execute(trx)
      await sql`INSERT INTO meta_bases (id, name, org_id) VALUES (${DEFAULT_BASE}, 'Approval Records (system)', 'second')`.execute(trx)
      expect(await registered()).toEqual([])
      expect(await drift()).toEqual(counted)
    })
  })

  it('writes with the statements it had, in their order', async () => {
    const id = await storeInstance(db, 'default', { template, status: 'approved' })
    const statements: string[] = []
    const send = Client.prototype.query as (...args: unknown[]) => unknown
    const spy = vi.spyOn(Client.prototype, 'query').mockImplementation(function (this: Client, ...args: unknown[]) {
      if (typeof args[0] === 'string') statements.push(args[0].replace(/\s+/g, ' ').trim())
      return send.apply(this, args) as never
    })
    try {
      expect(await service.reconcile(id)).toEqual({ status: 'projected', version: 1 })
      expect(statements.splice(0)).toEqual([
        'SELECT i.id, i.status, i.version, i.request_no, i.template_id, i.current_node_key, i.requester_snapshot, i.created_at, i.updated_at, t.name AS template_name FROM approval_instances i LEFT JOIN approval_templates t ON t.id = i.template_id WHERE i.id = $1',
        'SELECT actor_id, occurred_at FROM approval_records WHERE instance_id = $1 AND action = ANY($2::text[]) AND to_status = $3 ORDER BY occurred_at DESC, id DESC LIMIT 1',
        'BEGIN',
        'SELECT pg_advisory_xact_lock(hashtext($1))',
        'SELECT projected_version FROM approval_record_projection WHERE instance_id = $1',
        "INSERT INTO meta_bases (id, name, icon, color, owner_id, workspace_id) VALUES ($1, $2, 'table', '#5b8def', $3, NULL) ON CONFLICT (id) DO NOTHING",
        "INSERT INTO meta_sheets (id, base_id, name, description, system_kind) VALUES ($1, $2, $3, $4, 'approval_projection') ON CONFLICT (id) DO NOTHING",
        ...Array.from({ length: 10 }, () =>
          `INSERT INTO meta_fields (id, sheet_id, name, type, property, "order") VALUES ($1, $2, $3, $4, '{}'::jsonb, $5) ON CONFLICT (id) DO NOTHING`),
        'INSERT INTO meta_records (id, sheet_id, data, version, created_by, modified_by) VALUES ($1, $2, $3::jsonb, 1, $4, $4) ON CONFLICT (id) DO UPDATE SET data = EXCLUDED.data, version = meta_records.version + 1, modified_by = EXCLUDED.modified_by, updated_at = now()',
        'INSERT INTO approval_record_projection (instance_id, base_id, sheet_id, record_id, projected_version, last_projected_at, last_error) VALUES ($1, $2, $3, $4, $5, now(), NULL) ON CONFLICT (instance_id) DO UPDATE SET base_id = EXCLUDED.base_id, sheet_id = EXCLUDED.sheet_id, record_id = EXCLUDED.record_id, projected_version = EXCLUDED.projected_version, last_projected_at = now(), last_error = NULL',
        'COMMIT',
      ])
      expect(await service.sweep()).toEqual({ scanned: 0, reconciled: 0 })
      expect(statements.splice(0)).toEqual([
        'SELECT i.id FROM approval_instances i LEFT JOIN approval_record_projection pr ON pr.instance_id = i.id WHERE i.template_id IS NOT NULL AND (pr.instance_id IS NULL OR i.version > pr.projected_version) ORDER BY i.updated_at ASC LIMIT $1',
      ])
    } finally {
      spy.mockRestore()
    }
    expect((await db.query('SELECT base_id, sheet_id FROM approval_record_projection')).rows)
      .toEqual([{ base_id: DEFAULT_BASE, sheet_id: `sht_apr_proj_${template}` }])
    // This mode does not know the registry; the base it made is in it all the same.
    expect((await db.query('SELECT * FROM approval_projection_bases')).rows).toEqual([{ org_id: 'default', base_id: DEFAULT_BASE }])
  })

  it('has nothing to move, and strict mode goes on with the base it has', async () => {
    const without = await storeInstance(db, null, { template })
    await service.reconcile(without)
    vi.stubEnv('MULTI_ORG_ENABLED', 'true')
    const before = await stored(db)
    expect(await move({ apply: true })).toEqual({ ...summary, found: 1, left: 1 })
    expect(await stored(db)).toEqual(before)
    const id = await storeInstance(db, 'default', { template })
    expect(await service.reconcile(id)).toEqual({ status: 'projected', version: 1 })
    expect((await db.query('SELECT * FROM approval_projection_bases')).rows).toEqual([{ org_id: 'default', base_id: DEFAULT_BASE }])
    expect((await db.query('SELECT DISTINCT sheet_id FROM meta_records')).rows).toEqual([{ sheet_id: `sht_apr_proj_${template}` }])
  })

  it('only counts when the command is started without its option, and refuses to move rows of one organization', async () => {
    const before = await stored(db)
    const start = (...options: string[]) => spawnSync(
      'pnpm', ['exec', 'tsx', 'scripts/move-approval-projection-rows.ts', ...options],
      { cwd: path.resolve(__dirname, '../..'), env: { ...process.env, DATABASE_URL: scratch.url }, encoding: 'utf8', timeout: 60_000 },
    )
    const counted = start()
    expect(counted.stdout).toContain('[dry-run] 1 row(s) in a base or sheet that is not their approval\'s: 0 to move, 1 without one to go to, 0 kept')
    expect(counted.status).toBe(0)
    const refused = start('--apply')
    expect(refused.stderr).toContain('MULTI_ORG_ENABLED=true')
    expect(refused.status).toBe(1)
    expect(await stored(db)).toEqual(before)
  }, 150_000)

  it('gives the base of a running deployment to the default organization', async () => {
    const registry = async (trx: Transaction<unknown>) =>
      (await sql<{ org_id: string; base_id: string }>`SELECT * FROM approval_projection_bases`.execute(trx)).rows
    const owner = async (trx: Transaction<unknown>) =>
      (await sql<{ org_id: string | null }>`SELECT org_id FROM meta_bases WHERE id = ${DEFAULT_BASE}`.execute(trx)).rows[0]!.org_id
    /** The state before the migration, with a second organization and a base nobody has been named for. */
    const withoutOwner = async (trx: Transaction<unknown>) => {
      await migration.down(trx)
      await sql`INSERT INTO orgs (org_id, origin, created_by) VALUES ('second', 'backfill', 'test')`.execute(trx)
      await sql`UPDATE meta_bases SET org_id = NULL WHERE id = ${DEFAULT_BASE}`.execute(trx)
    }
    await undone(async (trx) => {
      await withoutOwner(trx)
      await migration.up(trx)
      expect(await owner(trx)).toBe('default')
      expect(await registry(trx)).toEqual([{ org_id: 'default', base_id: DEFAULT_BASE }])
      await migration.down(trx)
      expect((await sql`SELECT 1 FROM org_backfill_evidence WHERE row_id = ${DEFAULT_BASE}`.execute(trx)).rows).toEqual([])
    })
    // Evidence for another organization is for the operator to settle.
    await undone(async (trx) => {
      await withoutOwner(trx)
      await sql`INSERT INTO org_backfill_evidence (table_name, row_id, org_id, source, noted_by)
        VALUES ('meta_bases', ${DEFAULT_BASE}, 'second', 'test', 'test')`.execute(trx)
      await migration.up(trx)
      expect(await owner(trx)).toBeNull()
      expect(await registry(trx)).toEqual([])
    })
    // A base of another organization cannot be derived again.
    await undone(async (trx) => {
      await sql`INSERT INTO orgs (org_id, origin, created_by) VALUES ('second', 'backfill', 'test')`.execute(trx)
      const base = `${DEFAULT_BASE}_${'b'.repeat(24)}`
      await sql`INSERT INTO meta_bases (id, name, org_id) VALUES (${base}, 'Second', 'second')`.execute(trx)
      await sql`INSERT INTO approval_projection_bases (org_id, base_id) VALUES ('second', ${base})`.execute(trx)
      await expect(migration.down(trx)).rejects.toMatchObject({ code: '55000' })
    })
  })
})
