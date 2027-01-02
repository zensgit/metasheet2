import { randomUUID } from 'node:crypto'
import { CompiledQuery, Kysely, PostgresDialect } from 'kysely'
import { Pool } from 'pg'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { copySharedApprovalTemplates } from '../../scripts/copy-shared-approval-templates'
import * as approvals from '../../src/db/migrations/zzzz20261229238000_org_approvals'
import { CANCEL_ROUND_TEMPLATE_ID } from '../../src/db/seeds/approval-cancel-round-published-definition'
import { createMigratedScratchDatabase, type MigratedScratchDatabase } from '../helpers/migrated-scratch-database'
import { createMultiOrgFixture, type ActorKey, type MultiOrgFixture } from '../helpers/multi-org-fixture'
import { orgMigrationsAfter } from '../helpers/org-migrations-after'

const mode = vi.hoisted(() => ({ strict: true }))
vi.mock('../../src/org/multi-org-mode', async (original) => ({
  ...await original<typeof import('../../src/org/multi-org-mode')>(),
  isMultiOrgStrict: () => mode.strict,
}))
vi.mock('../../src/integrations/dingtalk/client', async (original) => {
  const actual = await original<typeof import('../../src/integrations/dingtalk/client')>()
  const { fakeDingTalkClient } = await import('../org-isolation/entry-points/fake-dingtalk')
  return { ...actual, ...fakeDingTalkClient(() => new actual.DingTalkBusinessError('test', null)) }
})

const url = process.env.DATABASE_URL
if (!url && process.env.EXPECT_DB === '1') throw new Error('approval-template-org.db.test.ts requires DATABASE_URL')

type Query = (statement: string, params?: unknown[]) => Promise<Array<Record<string, any>>>

describe.skipIf(!url)('approval templates, approvals and delegations in the database', () => {
  let scratch: MigratedScratchDatabase
  let db: Kysely<unknown>

  beforeAll(async () => {
    scratch = await createMigratedScratchDatabase(url!, 'approvalorg')
    db = new Kysely({ dialect: new PostgresDialect({ pool: new Pool({ connectionString: scratch.url, max: 2 }) }) })
  }, 300_000)

  afterAll(async () => {
    await db?.destroy()
    await scratch?.drop()
  }, 60_000)

  /** Each case has the migrated database to itself: whatever it does, the switches included, is rolled back. */
  const inTransaction = (run: (q: Query, trx: Kysely<unknown>) => Promise<void>) => async () => {
    const done = new Error('rollback')
    await db.transaction().execute(async trx => {
      await run(async (statement, params = []) =>
        (await trx.executeQuery<Record<string, any>>(CompiledQuery.raw(statement, params))).rows, trx)
      throw done
    }).catch(error => { if (error !== done) throw error })
  }
  /** The migrations that build on this one go back first. */
  const takeBackLater = async (trx: Kysely<unknown>) => {
    for (const later of orgMigrationsAfter('20261229238000')) await later.down(trx)
  }
  /** The statement fails with this constraint, and the transaction goes on. */
  const refused = async (q: Query, run: () => Promise<unknown>, expected: Record<string, unknown>) => {
    await q('SAVEPOINT attempt')
    await expect(run()).rejects.toMatchObject(expected)
    await q('ROLLBACK TO SAVEPOINT attempt')
  }

  const secondOrg = (q: Query) => q(`INSERT INTO orgs (org_id, origin, created_by) VALUES ('other', 'backfill', 'test')`)
  const template = async (q: Query, key: string, id = randomUUID()) => {
    await q('INSERT INTO approval_templates (id, key, name) VALUES ($1, $2, $2)', [id, key])
    return id
  }
  const approval = (q: Query, id: string, org: string | null, templateId: string | null = null, subject: object = {}) =>
    q(`INSERT INTO approval_instances (id, status, version, org_id, template_id, subject_snapshot)
      VALUES ($1, 'pending', 0, $2, $3, $4)`, [id, org, templateId, JSON.stringify(subject)])
  const delegation = (q: Query, id: string, delegator: string) =>
    q(`INSERT INTO approval_delegations (id, delegator_user_id, delegatee_user_id, start_at, end_at)
      VALUES ($1, $2, 'stand-in', now(), now() + interval '1 day')`, [id, delegator])
  const templates = (q: Query) => q(`SELECT key, org_id, org_attribution FROM approval_templates WHERE org_attribution <> 'system' ORDER BY key`)
  const orgOf = async (q: Query, table: string, id: string) =>
    (await q(`SELECT org_id FROM ${table} WHERE id = $1`, [id]))[0]?.org_id
  const blockers = async (q: Query) => Object.fromEntries((await q(`SELECT table_name, checked, unattributed::int, unresolved::int, drift::int
    FROM mo.mo_scoped_table_blockers() WHERE table_name LIKE 'approval%'`))
    .map(({ table_name: table, ...counts }) => [table, Object.values(counts)]))
  const dispose = (q: Query, table: string, id: string, org: string) =>
    q(`INSERT INTO org_backfill_evidence (table_name, row_id, org_id, source, level, noted_by)
      VALUES ($1, $2, $3, 'decision', 'disposition', 'test')`, [table, id, org])
  const repeat = async (q: Query) => { for (const statement of approvals.REPEAT_APPROVAL_BACKFILL) await q(statement) }
  const prepareEnforcing = async (q: Query) => {
    await q(`UPDATE org_isolation_rules SET mode = 'closed', changed_by = 'test' WHERE rule = 'registry'`)
    await q(`UPDATE org_isolation_rules SET mode = 'enforcing', changed_by = 'test' WHERE rule IN ('single_home', 'directory_sources')`)
  }
  const enforce = (q: Query) => q(`UPDATE org_isolation_rules SET mode = 'enforcing', changed_by = 'test' WHERE rule = 'isolation'`)

  it('gives everything to the only organization, also what a writer leaves that does not know the columns', inTransaction(async (q, trx) => {
    await takeBackLater(trx)
    await approvals.down(trx)
    const old = await template(q, 'old')
    await approval(q, 'of-template', null, old)
    await approval(q, 'afs:1', null, null, { projectId: 'default:after-sales' })
    await approval(q, 'plm:1', null)
    await delegation(q, 'd-old', 'nobody')
    await approvals.up(trx)

    const later = await template(q, 'later')
    await delegation(q, 'd-later', 'somebody')
    expect(await templates(q)).toEqual([
      { key: 'later', org_id: 'default', org_attribution: 'org' }, { key: 'old', org_id: 'default', org_attribution: 'org' },
    ])
    expect(await q(`SELECT id, org_id FROM approval_templates WHERE org_attribution = 'system'`)).toEqual([{ id: CANCEL_ROUND_TEMPLATE_ID, org_id: null }])
    expect(await q('SELECT id, org_id FROM approval_instances ORDER BY id COLLATE "C"')).toEqual([
      { id: 'afs:1', org_id: 'default' }, { id: 'of-template', org_id: 'default' }, { id: 'plm:1', org_id: null },
    ])
    expect(await q('SELECT id, org_id FROM approval_delegations ORDER BY id')).toEqual([
      { id: 'd-later', org_id: 'default' }, { id: 'd-old', org_id: 'default' },
    ])
    // The database adds nothing to an approval, with one organization either.
    await approval(q, 'bare', null, later)
    expect(await orgOf(q, 'approval_instances', 'bare')).toBeNull()
    expect(await blockers(q)).toEqual({
      approval_delegations: [true, 0, 0, 0], approval_instances: [true, 0, 0, 1], approval_templates: [true, 0, 0, 0],
    })
  }))

  it('attributes by use with several organizations, counts what contradicts itself and does not stop', inTransaction(async (q, trx) => {
    await takeBackLater(trx)
    await approvals.down(trx)
    await secondOrg(q)
    await q(`INSERT INTO user_orgs (user_id, org_id, is_active) VALUES ('at-home', 'other', true)`)
    const [ofDefault, ofOther] = [await template(q, 'of-default'), await template(q, 'of-other')]
    const [ofBoth, unused] = [await template(q, 'of-both'), await template(q, 'unused')]
    await approval(q, 'a1', 'default', ofDefault)
    await approval(q, 'b1', 'other', ofOther)
    await approval(q, 'b2', null, ofOther)
    await approval(q, 'x1', 'default', ofBoth)
    await approval(q, 'x2', 'other', ofBoth)
    await approval(q, 'x3', null, ofBoth)
    await approval(q, 'c1', 'default', CANCEL_ROUND_TEMPLATE_ID)
    await approval(q, 'c2', 'other', CANCEL_ROUND_TEMPLATE_ID)
    await approval(q, 'u1', null, unused)
    // Written by an older server under an id nobody registered.
    await approval(q, 's1', 'Stray')
    await approval(q, 's2', 'stray')
    await approval(q, 'afs:1', null, null, { projectId: 'other:after-sales' })
    await approval(q, 'afs:2', null, null, { projectId: 'unknown:after-sales' })
    await approval(q, 'afs:3', null)
    await approval(q, 'plm:1', null, null, { projectId: 'other:after-sales' })
    await delegation(q, 'd-home', 'at-home')
    await delegation(q, 'd-none', 'nobody')
    await approvals.up(trx)

    expect(await templates(q)).toEqual([
      { key: 'of-both', org_id: null, org_attribution: 'legacy' }, { key: 'of-default', org_id: 'default', org_attribution: 'org' },
      { key: 'of-other', org_id: 'other', org_attribution: 'org' }, { key: 'unused', org_id: null, org_attribution: 'legacy' },
    ])
    expect(Object.fromEntries((await q('SELECT id, org_id FROM approval_instances')).map(row => [row.id, row.org_id]))).toEqual({
      a1: 'default', b1: 'other', b2: 'other', x1: 'default', x2: 'other', x3: null, c1: 'default', c2: 'other', u1: null,
      s1: 'Stray', s2: 'stray', 'afs:1': 'other', 'afs:2': null, 'afs:3': null, 'plm:1': null,
    })
    expect(await q(`SELECT org_id, origin, ci_rank FROM orgs WHERE lower(org_id) = 'stray' ORDER BY ci_rank`)).toEqual([
      { org_id: 'Stray', origin: 'backfill', ci_rank: 0 }, { org_id: 'stray', origin: 'backfill', ci_rank: 1 },
    ])
    expect(await q('SELECT id, org_id FROM approval_delegations ORDER BY id')).toEqual([
      { id: 'd-home', org_id: 'other' }, { id: 'd-none', org_id: null },
    ])
    expect(await q(`SELECT row_id, source FROM org_backfill_evidence WHERE table_name = 'approval_instances' ORDER BY row_id COLLATE "C"`)).toEqual([
      { row_id: 'afs:1', source: 'ticket_org' }, { row_id: 'b2', source: 'template_org' },
    ])
    expect(await blockers(q)).toEqual({
      approval_delegations: [true, 1, 0, 0], approval_instances: [true, 0, 0, 0], approval_templates: [true, 2, 1, 0],
    })

    // What the previous version of the server writes from now on is let in and counted.
    await template(q, 'old-writer')
    await delegation(q, 'd-old-writer', 'nobody-else')
    await approval(q, 'b3', 'default', ofOther)
    await q(`UPDATE approval_instances SET org_id = 'late' WHERE id = 'u1'`)
    expect(await q(`SELECT origin FROM orgs WHERE org_id = 'late'`)).toEqual([{ origin: 'auto' }])
    expect(await blockers(q)).toEqual({
      approval_delegations: [true, 2, 0, 0], approval_instances: [true, 0, 0, 1], approval_templates: [true, 3, 1, 0],
    })
  }))

  it('can be repeated: takes in later rows and corrects a filled one after a decision', inTransaction(async (q, trx) => {
    await takeBackLater(trx)
    await approvals.down(trx)
    await secondOrg(q)
    await q(`INSERT INTO orgs (org_id, origin, created_by) VALUES ('gone', 'backfill', 'test')`)
    const [used, mixed] = [await template(q, 'used'), await template(q, 'mixed')]
    await approval(q, 'own', 'default', used)
    await approval(q, 'filled', null, used)
    await approval(q, 'mixed-a', 'default', mixed)
    await approval(q, 'mixed-b', 'other', mixed)
    await approval(q, 'mixed-empty', null, mixed)
    await approvals.up(trx)
    expect(await orgOf(q, 'approval_instances', 'filled')).toBe('default')

    const later = await template(q, 'later')
    await approval(q, 'later-1', 'other', later)
    await delegation(q, 'd-later', 'moves-in')
    // An organization that is closed by now keeps what it has.
    const past = await template(q, 'past')
    await approval(q, 'past-1', 'gone', past)
    await approval(q, 'past-2', null, past)
    await q(`UPDATE orgs SET status = 'closed', closed_at = now() WHERE org_id = 'gone'`)
    await repeat(q)
    expect(await orgOf(q, 'approval_templates', later)).toBe('other')
    expect(await orgOf(q, 'approval_delegations', 'd-later')).toBeNull()
    await q(`INSERT INTO user_orgs (user_id, org_id, is_active) VALUES ('moves-in', 'other', true)`)

    await dispose(q, 'approval_templates', used, 'other')
    await dispose(q, 'approval_templates', mixed, 'default')
    // The verdict says one thing and the row another: counted until the backfill has run again.
    expect((await blockers(q)).approval_templates).toEqual([true, 1, 0, 2])
    await repeat(q)
    const settled = async () => ({
      templates: await templates(q), instances: await q('SELECT id, org_id FROM approval_instances ORDER BY id'),
      delegation: await orgOf(q, 'approval_delegations', 'd-later'),
    })
    const first = await settled()
    expect(first).toEqual({
      templates: [
        { key: 'later', org_id: 'other', org_attribution: 'org' }, { key: 'mixed', org_id: 'default', org_attribution: 'org' },
        { key: 'past', org_id: 'gone', org_attribution: 'org' }, { key: 'used', org_id: 'other', org_attribution: 'org' },
      ],
      instances: [
        { id: 'filled', org_id: 'other' }, { id: 'later-1', org_id: 'other' }, { id: 'mixed-a', org_id: 'default' },
        { id: 'mixed-b', org_id: 'other' }, { id: 'mixed-empty', org_id: 'default' }, { id: 'own', org_id: 'default' },
        { id: 'past-1', org_id: 'gone' }, { id: 'past-2', org_id: 'gone' },
      ],
      delegation: 'other',
    })
    // An approval that named its organization itself is not moved by the decision about its template: it is counted.
    expect((await blockers(q)).approval_instances).toEqual([true, 0, 0, 2])
    // The system template serves every organization, whatever somebody notes about it.
    await dispose(q, 'approval_templates', CANCEL_ROUND_TEMPLATE_ID, 'other')
    await repeat(q)
    expect(await settled()).toEqual(first)
    expect((await blockers(q)).approval_templates).toEqual([true, 0, 0, 0])

    // A delegation is counted the same way, and follows the decision about itself.
    const delegations = async () => [await orgOf(q, 'approval_delegations', 'd-later'), (await blockers(q)).approval_delegations]
    await q(`INSERT INTO org_backfill_evidence (table_name, row_id, org_id, source, noted_by) VALUES
      ('approval_delegations', 'd-later', 'other', 'one', 'test'), ('approval_delegations', 'd-later', 'default', 'another', 'test')`)
    expect(await delegations()).toEqual(['other', [true, 0, 1, 0]])
    await dispose(q, 'approval_delegations', 'd-later', 'default')
    expect(await delegations()).toEqual(['other', [true, 0, 0, 1]])
    await repeat(q)
    expect(await delegations()).toEqual(['default', [true, 0, 0, 0]])
  }))

  it('keeps a cancellation round in the organization of the document it cancels', inTransaction(async (q, trx) => {
    const round = async (id: string, document: string, org: string | null) => {
      await approval(q, id, org, CANCEL_ROUND_TEMPLATE_ID)
      await q(`INSERT INTO approval_rounds (id, document_id, kind, engine_instance_id, requested_by, policy_snapshot_at_create)
        VALUES ($1, $2, 'cancel', $1, 'u', '{}')`, [id, document])
    }
    const orgs = async () => Object.fromEntries((await q('SELECT id, org_id FROM approval_instances')).map(row => [row.id, row.org_id]))
    await takeBackLater(trx)
    await approvals.down(trx)
    await secondOrg(q)
    const used = await template(q, 'used')
    await approval(q, 'named', 'default', used)
    await approval(q, 'document', null, used)
    await round('round', 'document', null)
    const before = await orgs()
    await approvals.up(trx)
    expect(await orgs()).toEqual({ named: 'default', document: 'default', round: 'default' })
    await approvals.down(trx)
    expect(await orgs()).toEqual(before)
    await approvals.up(trx)
    expect(await orgs()).toEqual({ named: 'default', document: 'default', round: 'default' })

    // Written by the previous version of the server later on.
    await approval(q, 'later', null, used)
    await round('later-round', 'later', null)
    await repeat(q)
    expect(await orgs()).toMatchObject({ later: 'default', 'later-round': 'default' })
    expect((await blockers(q)).approval_instances).toEqual([true, 0, 0, 0])

    // A decision about the template moves its approvals, and their rounds with them.
    await dispose(q, 'approval_templates', used, 'other')
    await repeat(q)
    expect(await orgs()).toEqual({ named: 'default', document: 'other', round: 'other', later: 'other', 'later-round': 'other' })
    expect((await blockers(q)).approval_instances).toEqual([true, 0, 0, 1])
    await q(`UPDATE approval_instances SET org_id = 'default' WHERE id = 'round'`)
    expect((await blockers(q)).approval_instances).toEqual([true, 0, 0, 2])
  }))

  it('leaves an approval open whose requester only ever belonged to another organization than its template', inTransaction(async (q, trx) => {
    await takeBackLater(trx)
    await approvals.down(trx)
    await secondOrg(q)
    await q(`INSERT INTO user_orgs (user_id, org_id, is_active) VALUES ('stays', 'default', false), ('left', 'other', false),
      ('joins', 'other', false), ('moved', 'default', false), ('moved', 'other', true)`)
    const used = await template(q, 'used')
    await approval(q, 'named', 'default', used)
    for (const requester of ['stays', 'left', 'joins', 'moved', 'unknown']) {
      await approval(q, requester, null, used)
      await q(`UPDATE approval_instances SET requester_snapshot = jsonb_build_object('id', id) WHERE id = $1`, [requester])
    }
    await approvals.up(trx)
    const orgs = async () => Object.fromEntries((await q('SELECT id, org_id FROM approval_instances')).map(row => [row.id, row.org_id]))
    const filled = { named: 'default', stays: 'default', moved: 'default', unknown: 'default' }
    expect(await orgs()).toEqual({ ...filled, left: null, joins: null })
    expect((await blockers(q)).approval_instances).toEqual([true, 0, 2, 2])

    // Somebody says whose it is. Under a template of the other organization it stays counted.
    await dispose(q, 'approval_instances', 'left', 'other')
    await q(`INSERT INTO user_orgs (user_id, org_id, is_active) VALUES ('joins', 'default', true)`)
    await repeat(q)
    expect(await orgs()).toEqual({ ...filled, left: 'other', joins: 'default' })
    expect((await blockers(q)).approval_instances).toEqual([true, 0, 0, 1])

    // A decision about the template does not take the approval of somebody who only belonged to the first one with it.
    await dispose(q, 'approval_templates', used, 'other')
    await repeat(q)
    expect(await orgs()).toEqual({ named: 'default', stays: 'default', moved: 'other', unknown: 'other', left: 'other', joins: 'other' })
    expect((await blockers(q)).approval_instances).toEqual([true, 0, 1, 2])
  }))

  it('counts an approval outside the organization of the attendance request it is about', inTransaction(async (q) => {
    await secondOrg(q)
    for (const [id, org] of [['same', 'other'], ['elsewhere', 'default'], ['nowhere', null]] as const) {
      await approval(q, id, org)
      await q(`UPDATE approval_instances SET workflow_key = 'attendance.request' WHERE id = $1`, [id])
      await q(`INSERT INTO attendance_requests (org_id, user_id, work_date, request_type, approval_instance_id, approval_workflow_key)
        VALUES ('other', 'u', '2026-01-01', 'time_correction', $1, 'attendance.request')`, [id])
    }
    expect((await blockers(q)).approval_instances).toEqual([true, 0, 0, 2])
  }))

  it('refuses to enforce isolation while an organization is missing, unsettled, outdated or contradicted', inTransaction(async (q) => {
    await secondOrg(q)
    await prepareEnforcing(q)
    const id = await template(q, 'unsettled')
    await refused(q, () => enforce(q), { constraint: 'oir_isolation_unattributed' })
    await q(`UPDATE approval_templates SET org_id = 'other', org_attribution = 'org' WHERE id = $1`, [id])
    await q(`INSERT INTO org_backfill_evidence (table_name, row_id, org_id, source, noted_by) VALUES
      ('approval_templates', $1, 'other', 'test', 'test'), ('approval_templates', $1, 'default', 'test', 'test')`, [id])
    await refused(q, () => enforce(q), { constraint: 'oir_isolation_evidence_unresolved' })
    await dispose(q, 'approval_templates', id, 'default')
    await refused(q, () => enforce(q), { constraint: 'oir_isolation_evidence_drift' })
    await repeat(q)
    await approval(q, 'elsewhere', 'other', id)
    await refused(q, () => enforce(q), { constraint: 'oir_isolation_evidence_drift' })
    await q(`UPDATE approval_instances SET org_id = NULL WHERE id = 'elsewhere'`)
    await refused(q, () => enforce(q), { constraint: 'oir_isolation_evidence_drift' })
    await q(`UPDATE approval_instances SET org_id = 'default' WHERE id = 'elsewhere'`)
    await delegation(q, 'd', 'nobody')
    await refused(q, () => enforce(q), { constraint: 'oir_isolation_unattributed' })
    await q(`UPDATE approval_delegations SET org_id = 'other' WHERE id = 'd'`)
    await enforce(q)
  }))

  it.each(['approval_templates', 'approval_delegations'])('does not enforce isolation over %s when they are registered with other columns than it checks', (table) =>
    inTransaction(async (q) => {
      await q(`UPDATE org_scoped_tables SET null_policy = 'system_rows' WHERE table_name = $1`, [table])
      expect((await blockers(q))[table]).toEqual([false, 0, 0, 0])
      await prepareEnforcing(q)
      await refused(q, () => enforce(q), { constraint: 'oir_isolation_table_unchecked' })
    })())

  it('holds every row to its organization once isolation is enforced', inTransaction(async (q) => {
    await secondOrg(q)
    await q(`INSERT INTO orgs (org_id, origin, created_by) VALUES ('gone', 'backfill', 'test')`)
    await q(`UPDATE orgs SET status = 'closed', closed_at = now() WHERE org_id = 'gone'`)
    const insert = `INSERT INTO approval_templates (key, name, org_id, org_attribution) VALUES ($1, $1, $2, $3) RETURNING id`
    const own = (await q(insert, ['own', 'default', 'org']))[0].id
    const foreign = (await q(insert, ['foreign', 'other', 'org']))[0].id
    await prepareEnforcing(q)
    await enforce(q)

    await refused(q, () => template(q, 'unknown-writer'), { code: '23502', constraint: 'org_attribution_required' })
    await refused(q, () => q(insert, ['closed', 'gone', 'org']), { constraint: 'org_closed' })
    await refused(q, () => q(insert, ['nowhere', 'nowhere', 'org']), { constraint: 'org_not_registered' })
    await refused(q, () => q(insert, ['label', 'other', 'legacy']), { constraint: 'approval_templates_attribution_shape' })
    await refused(q, () => q(`UPDATE approval_templates SET org_id = 'other' WHERE id = $1`, [own]), { constraint: 'org_id_immutable' })
    await refused(q, () => q(`UPDATE approval_templates SET org_id = NULL, org_attribution = 'system' WHERE id = $1`, [own]), { constraint: 'org_id_immutable' })
    await q(`UPDATE approval_templates SET name = 'renamed' WHERE id = $1`, [own])

    await approval(q, 'mine', 'default', own)
    await approval(q, 'round', 'other', CANCEL_ROUND_TEMPLATE_ID)
    await approval(q, 'plm:1', null)
    await refused(q, () => approval(q, 'theirs', 'default', foreign), { code: '23514', constraint: 'approval_instance_template_org' })
    await refused(q, () => approval(q, 'nobody', null, foreign), { constraint: 'approval_instance_template_org' })
    await refused(q, () => approval(q, 'late', 'gone'), { constraint: 'org_closed' })
    await refused(q, () => approval(q, 'stray', 'nowhere'), { constraint: 'org_not_registered' })
    await refused(q, () => q(`UPDATE approval_instances SET org_id = 'nowhere' WHERE id = 'plm:1'`), { constraint: 'org_not_registered' })
    await refused(q, () => q(`UPDATE approval_instances SET template_id = $1 WHERE id = 'mine'`, [foreign]), { constraint: 'approval_instance_template_org' })
    await refused(q, () => q(`UPDATE approval_instances SET org_id = 'default' WHERE id = 'round'`), { constraint: 'org_id_immutable' })
    await q(`UPDATE approval_instances SET org_id = 'other', status = 'approved' WHERE id = 'round'`)
    await refused(q, () => delegation(q, 'd', 'nobody'), { constraint: 'org_id_required' })
  }))

  it('holds a delegation to its organization once isolation is enforced', inTransaction(async (q) => {
    await secondOrg(q)
    await q(`INSERT INTO orgs (org_id, origin, created_by) VALUES ('gone', 'backfill', 'test')`)
    await q(`UPDATE orgs SET status = 'closed', closed_at = now() WHERE org_id = 'gone'`)
    await prepareEnforcing(q)
    await enforce(q)
    const delegate = (org: string) => q(`INSERT INTO approval_delegations (id, delegator_user_id, delegatee_user_id, start_at, end_at, org_id)
      VALUES ('d', 'somebody', 'stand-in', now(), now() + interval '1 day', $1)`, [org])
    await refused(q, () => delegate('gone'), { constraint: 'org_closed' })
    await delegate('other')
    await refused(q, () => q(`UPDATE approval_delegations SET org_id = 'default' WHERE id = 'd'`), { constraint: 'org_id_immutable' })
    await q(`UPDATE approval_delegations SET active = false WHERE id = 'd'`)
  }))

  it('upgrades a database that enforces isolation already, as a whole or not at all', inTransaction(async (q, trx) => {
    await takeBackLater(trx)
    await approvals.down(trx)
    await secondOrg(q)
    await q(`INSERT INTO user_orgs (user_id, org_id, is_active) VALUES ('at-home', 'other', true)`)
    const id = await template(q, 'used')
    await approval(q, 'a', 'other', id)
    await approval(q, 'empty', null, id)
    await delegation(q, 'd', 'at-home')
    await prepareEnforcing(q)
    await enforce(q)
    await refused(q, async () => {
      await approval(q, 'contradiction', 'default', id)
      await approvals.up(trx)
    }, { constraint: 'ost_isolation_enforced' })
    await approvals.up(trx)
    expect(await templates(q)).toEqual([{ key: 'used', org_id: 'other', org_attribution: 'org' }])
    expect(await orgOf(q, 'approval_instances', 'empty')).toBe('other')
    expect(await orgOf(q, 'approval_delegations', 'd')).toBe('other')
    await refused(q, () => dispose(q, 'approval_templates', id, 'default'), { constraint: 'obe_isolation_enforced' })
    await refused(q, () => approvals.down(trx), { code: '55000' })
  }))

  it('goes back to the previous release unless ownership was decided or could not be derived again', inTransaction(async (q, trx) => {
    await takeBackLater(trx)
    const id = await template(q, 'used')
    await approval(q, 'named', 'default', id)
    await approval(q, 'filled', null, id)
    await repeat(q)
    const filled = async () => Promise.all(['named', 'filled'].map(row => orgOf(q, 'approval_instances', row)))
    expect(await filled()).toEqual(['default', 'default'])
    const down = (expected: string) => [() => approvals.down(trx), { code: '55000', message: expect.stringContaining(expected) }] as const

    await q('SAVEPOINT decided')
    await dispose(q, 'approval_templates', id, 'default')
    await refused(q, ...down('evidence has been recorded'))
    await q('ROLLBACK TO SAVEPOINT decided')
    await secondOrg(q)
    await q(`INSERT INTO approval_templates (key, name, org_id, org_attribution) VALUES ('made', 'made', 'other', 'org')`)
    await refused(q, ...down('cannot be derived again'))
    await q('ROLLBACK TO SAVEPOINT decided')
    await secondOrg(q)
    await q(`UPDATE approval_instances SET org_id = 'other' WHERE id = 'filled'`)
    await refused(q, ...down('cannot be derived again'))
    await q('ROLLBACK TO SAVEPOINT decided')
    await prepareEnforcing(q)
    await refused(q, ...down('a switch has left'))
    await q('ROLLBACK TO SAVEPOINT decided')
    await q(`UPDATE org_isolation_rules SET mode = 'enforcing', changed_by = 'test' WHERE rule = 'single_home'`)
    await refused(q, ...down('a switch has left'))
    await q('ROLLBACK TO SAVEPOINT decided')
    // The latch stays when a switch goes back.
    await q(`UPDATE org_isolation_rules SET mode = 'latched', changed_by = 'test' WHERE rule = 'multi_org_data'`)
    await refused(q, ...down('is latched'))
    await q('ROLLBACK TO SAVEPOINT decided')

    await approvals.down(trx)
    expect(await filled()).toEqual(['default', null])
    expect(await q(`SELECT c.relname, a.attname FROM pg_attribute a JOIN pg_class c ON c.oid = a.attrelid
      WHERE c.relname IN ('approval_templates', 'approval_delegations') AND a.attname LIKE 'org%' AND NOT a.attisdropped`)).toEqual([])
    expect(await q(`SELECT tgname FROM pg_trigger WHERE NOT tgisinternal
      AND tgrelid IN ('approval_templates'::regclass, 'approval_instances'::regclass, 'approval_delegations'::regclass)`)).toEqual([])
    expect(await q(`SELECT proname FROM pg_proc WHERE proname LIKE 'mo\\_approval%' OR proname LIKE '%before\\_approvals'`)).toEqual([])
    expect(await blockers(q)).toEqual({})
    await approvals.up(trx)
    expect(await filled()).toEqual(['default', 'default'])
    expect(await templates(q)).toEqual([{ key: 'used', org_id: 'default', org_attribution: 'org' }])
  }))

  it('goes back only while each template can be derived from the approvals that keep their organization', inTransaction(async (q, trx) => {
    await takeBackLater(trx)
    const id = await template(q, 'used')
    await approval(q, 'named', 'default', id)
    await approval(q, 'filled', null, id)
    await repeat(q)
    // The approval that said it is gone; the one left has its organization from the template.
    await q(`DELETE FROM approval_instances WHERE id = 'named'`)
    const state = async () => [await templates(q), await orgOf(q, 'approval_instances', 'filled')]
    const before = await state()
    expect(before).toEqual([[{ key: 'used', org_id: 'default', org_attribution: 'org' }], 'default'])

    await q('SAVEPOINT several')
    await secondOrg(q)
    await refused(q, () => approvals.down(trx), { code: '55000', message: expect.stringContaining('cannot be derived again') })
    expect(await state()).toEqual(before)
    await approval(q, 'later', 'default', id)
    await approvals.down(trx)
    expect(await orgOf(q, 'approval_instances', 'filled')).toBeNull()
    await approvals.up(trx)
    expect(await state()).toEqual(before)
    await q('ROLLBACK TO SAVEPOINT several')

    // While there is one organization, that is evidence enough.
    await approvals.down(trx)
    expect(await orgOf(q, 'approval_instances', 'filled')).toBeNull()
    await approvals.up(trx)
    expect(await state()).toEqual(before)
  }))

  it('goes back also while an approval is open whose requester only ever belonged to another organization', inTransaction(async (q, trx) => {
    await takeBackLater(trx)
    await secondOrg(q)
    await q(`INSERT INTO user_orgs (user_id, org_id, is_active) VALUES ('left', 'other', false)`)
    const id = await template(q, 'used')
    await approval(q, 'named', 'default', id)
    await approval(q, 'open', null, id)
    await q(`UPDATE approval_instances SET requester_snapshot = '{"id": "left"}' WHERE id = 'open'`)
    await repeat(q)
    const state = async () => [await templates(q), await orgOf(q, 'approval_instances', 'open'), (await blockers(q)).approval_instances]
    const before = await state()
    expect(before).toEqual([[{ key: 'used', org_id: 'default', org_attribution: 'org' }], null, [true, 0, 1, 1]])
    await approvals.down(trx)
    await approvals.up(trx)
    expect(await state()).toEqual(before)
  }))

  it('keeps a key unique in the deployment, and below that in the organization', inTransaction(async q => {
    await secondOrg(q)
    const insert = (org: string | null, attribution: string) =>
      q(`INSERT INTO approval_templates (key, name, org_id, org_attribution) VALUES ('leave', 'leave', $1, $2)`, [org, attribution])
    await insert('default', 'org')
    await refused(q, () => insert('other', 'org'), { constraint: 'approval_templates_key_key' })
    await q('ALTER TABLE approval_templates DROP CONSTRAINT approval_templates_key_key')
    await q('DROP INDEX idx_approval_templates_key')
    await insert('other', 'org')
    await refused(q, () => insert('other', 'org'), { constraint: 'approval_templates_org_key' })
    await insert(null, 'system')
    await refused(q, () => insert(null, 'legacy'), { constraint: 'approval_templates_system_key' })
  }))

  it('keeps one active delegation of a person and scope in the deployment, and below that in the organization', inTransaction(async q => {
    await secondOrg(q)
    const insert = (id: string, org: string, active = true, templateId: string | null = null) =>
      q(`INSERT INTO approval_delegations (id, delegator_user_id, delegatee_user_id, scope, scope_template_id, start_at, end_at, active, org_id)
        VALUES ($1, 'moved', 'stand-in', $2, $3, now(), now() + interval '1 day', $4, $5)`, [id, templateId ? 'template' : 'all', templateId, active, org])
    await insert('before', 'default')
    await refused(q, () => insert('after', 'other'), { constraint: 'uq_approval_delegations_active' })
    // Somebody who moved delegates in the new organization, whatever stands in the old one.
    await q('DROP INDEX uq_approval_delegations_active')
    await insert('after', 'other')
    await refused(q, () => insert('twice', 'other'), { constraint: 'uq_approval_delegations_org_active' })
    await insert('ended', 'other', false)
    await insert('one template', 'other', true, 'template')
    await refused(q, () => insert('same template', 'other', true, 'template'), { constraint: 'uq_approval_delegations_org_active' })
  }))

  // The command commits its own transactions, so this case comes last in the database it shares with the others.
  it('gives every organization its own copy of a template several of them use, only when told to', async () => {
    const pool = new Pool({ connectionString: scratch.url, max: 2 })
    const q: Query = async (statement, params = []) => (await pool.query(statement, params)).rows
    const messages: string[] = []
    const run = (apply: boolean) => {
      messages.length = 0
      return copySharedApprovalTemplates(pool, { apply, log: message => { messages.push(message) } })
    }
    try {
      await secondOrg(q)
      await q(`INSERT INTO orgs (org_id, origin, created_by) VALUES ('gone', 'backfill', 'test')`)
      const [id, single] = [await template(q, 'shared'), await template(q, 'single')]
      const [v1, v2, d1, d2] = [randomUUID(), randomUUID(), randomUUID(), randomUUID()]
      await q(`INSERT INTO approval_template_versions (id, template_id, version, status, form_schema, publish_note, restored_from_version_id)
        VALUES ($1, $3, 1, 'archived', '{"form":1}', 'first', NULL), ($2, $3, 2, 'published', '{"form":2}', NULL, $1)`, [v1, v2, id])
      await q(`INSERT INTO approval_published_definitions (id, template_id, template_version_id, runtime_graph, is_active)
        VALUES ($1, $5, $3, '{"graph":1}', false), ($2, $5, $4, '{"graph":2}', true)`, [d1, d2, v1, v2, id])
      await q('UPDATE approval_templates SET active_version_id = $2, latest_version_id = $2, category = $3, sla_hours = 4 WHERE id = $1', [id, v2, 'leave'])
      for (const [name, org, version, definition] of [
        ['a1', 'default', v1, d1], ['a2', 'default', v2, d2], ['b1', 'other', v1, d1], ['b2', 'other', v2, d2], ['b3', 'other', v2, d2],
        ['c1', 'gone', v2, d2], ['empty', null, v2, d2],
      ]) {
        await approval(q, name!, org!, id, { templateId: id, templateKey: 'shared' })
        await q('UPDATE approval_instances SET template_version_id = $2, published_definition_id = $3, business_key = $4 WHERE id = $1', [name, version, definition, 'shared'])
      }
      await approval(q, 's1', 'default', single)
      await q(`UPDATE orgs SET status = 'closed', closed_at = now() WHERE org_id = 'gone'`)

      // What repeats the template of an approval, for one approval of each of the two organizations.
      await q(`INSERT INTO meta_bases (id, name, org_id) VALUES ('base', 'base', 'default')`)
      await q(`INSERT INTO meta_sheets (id, name, base_id) VALUES ('sheet', 'sheet', 'base')`)
      for (const name of ['a1', 'b1']) {
        const batch = randomUUID()
        await q('INSERT INTO approval_metrics (instance_id, template_id, started_at) VALUES ($1, $2, now())', [name, id])
        await q(`INSERT INTO dingtalk_todo_mirrors (org_id, instance_id, template_id, node_key, recipient_user_id, source_key)
          VALUES ('default', $1, $2, 'n', 'u', $1)`, [name, id])
        await q(`INSERT INTO multitable_record_approval_submissions (sheet_id, record_id, template_id, approval_instance_id, status, submitted_by, record_version_at_submit)
          VALUES ('sheet', $1, $2, $1, 'pending', 'u', 1)`, [name, id])
        await q(`INSERT INTO multitable_automation_approval_bridges
          (id, execution_id, root_execution_id, rule_id, step_index, approval_instance_id, approval_template_id, approval_published_definition_id, idempotency_key, action_fingerprint)
          VALUES ($1, $1, $1, 'rule', 0, $1, $2, $3, $1, '{}')`, [name, id, d1])
        await q(`INSERT INTO stock_prep_row_handoffs (id, tenant_id, project_no, sheet_id, view_id, creator, steps, step_index)
          VALUES ($1, $2, 'P-1', 'sheet', 'view', 'u', $3, 0)`, [batch, name === 'a1' ? 'default' : 'other', JSON.stringify([{ templateId: id }])])
        await q(`INSERT INTO stock_prep_row_handoff_flows (id, batch_id, actor_id, phase, attempt_no, config, form_data, template_id, template_version_id, published_definition_id, instance_id, status)
          VALUES ($1, $2, 'u', 'entry', 1, '{}', '{}', $3, $4, $5, $6, 'pending')`, [randomUUID(), batch, id, v1, d1, name])
      }
      await q(`INSERT INTO automation_rules (id, sheet_id, trigger_type, trigger_config, action_type)
        VALUES ('rule', 'sheet', 'approval.completed', $1, 'send_notification')`, [JSON.stringify({ templateId: id })])
      await q(`INSERT INTO approval_delegations (id, delegator_user_id, delegatee_user_id, scope, scope_template_id, start_at, end_at, org_id)
        VALUES ('of-a', 'x', 'y', 'template', $1, now(), now() + interval '1 day', 'default'),
               ('of-b', 'z', 'y', 'template', $1, now(), now() + interval '1 day', 'other')`, [id])
      for (const org of ['default', 'other']) {
        await q(`INSERT INTO approval_template_groups (id, org_id, name, sort_order, created_by) VALUES ($1, $1, 'group', 1, 'u')`, [org])
        await q(`INSERT INTO approval_template_group_backfill_batches (id, org_id, created_by) VALUES ($1, $1, 'u')`, [org])
        await q(`INSERT INTO approval_template_group_links (org_id, template_id, group_id, linked_by, linked_at) VALUES ($1, $2, $1, 'u', '2026-01-01')`, [org, id])
        await q(`INSERT INTO approval_template_group_backfill_batch_links (batch_id, org_id, template_id, group_id, linked_at) VALUES ($1, $1, $2, $1, '2026-01-01')`, [org, id])
      }

      /** What each approval shows, whichever rows it is stored in, and the organization of the template it stands under. */
      const shown = () => q(`
        SELECT i.id, i.org_id, t.org_id AS template_org, t.name, t.category, t.sla_hours, t.status, i.business_key,
               v.version, v.status AS version_status, v.form_schema, v.publish_note, d.runtime_graph, d.is_active,
               v.template_id = t.id AND d.template_id = t.id AND d.template_version_id = v.id
                 AND i.subject_snapshot = jsonb_build_object('templateId', t.id, 'templateKey', i.business_key) AS consistent,
               (SELECT array_agg(o.version ORDER BY o.version) FROM approval_template_versions o WHERE o.template_id = t.id) AS versions,
               (SELECT r.version FROM approval_template_versions l JOIN approval_template_versions r ON r.id = l.restored_from_version_id
                 WHERE l.id = t.latest_version_id AND l.id = t.active_version_id AND r.template_id = t.id) AS restored_from
          FROM approval_instances i JOIN approval_templates t ON t.id = i.template_id
          JOIN approval_template_versions v ON v.id = i.template_version_id JOIN approval_published_definitions d ON d.id = i.published_definition_id
         ORDER BY i.id`)
      /** The organization of the template that each repeating or depending row names. */
      const followers = async () => Object.fromEntries((await q(`
        SELECT r.source, r.org, t.org_id AS template_org FROM (
          SELECT 'metrics' AS source, instance_id AS org, template_id::text AS id FROM approval_metrics
          UNION ALL SELECT 'to-do', instance_id, template_id FROM dingtalk_todo_mirrors
          UNION ALL SELECT 'submission', approval_instance_id, template_id FROM multitable_record_approval_submissions
          UNION ALL SELECT 'bridge', b.approval_instance_id, d.template_id::text FROM multitable_automation_approval_bridges b
            JOIN approval_published_definitions d ON d.id::text = b.approval_published_definition_id AND d.template_id::text = b.approval_template_id
          UNION ALL SELECT 'hand-off', f.instance_id, f.template_id::text FROM stock_prep_row_handoff_flows f
            JOIN approval_instances i ON i.id = f.instance_id AND i.template_version_id = f.template_version_id AND i.published_definition_id = f.published_definition_id
          UNION ALL SELECT 'delegation', org_id, scope_template_id FROM approval_delegations WHERE scope = 'template'
          UNION ALL SELECT 'group', l.org_id, l.template_id::text FROM approval_template_group_links l
            JOIN approval_template_group_backfill_batch_links b ON b.org_id = l.org_id AND b.template_id = l.template_id AND b.linked_at = l.linked_at
        ) r JOIN approval_templates t ON t.id::text = r.id ORDER BY 1, 2`)).map(row => [`${row.source} ${row.org}`, row.template_org]))
      const before = await shown()
      const state = async () => [await shown(), await followers(), await templates(q)]
      const untouched = await state()

      expect(await run(false)).toEqual({ templates: 1, copies: 2, approvals: 3 })
      expect(messages).toEqual([
        '[dry-run] shared: stays with other, default would get a copy with 2 approval(s)',
        expect.stringMatching(/^\[choose the copy\] default, still naming shared: automation rule rule, open hand-off [-0-9a-f]{36}$/),
        '[dry-run] shared: stays with other, gone would get a copy with 1 approval(s)',
      ])
      expect(await state()).toEqual(untouched)

      expect(await run(true)).toEqual({ templates: 1, copies: 2, approvals: 3 })
      const orgs: Record<string, string> = { a1: 'default', a2: 'default', b1: 'other', b2: 'other', b3: 'other', c1: 'gone', empty: 'other' }
      expect(await shown()).toEqual(before.map(row => ({ ...row, org_id: orgs[row.id], template_org: orgs[row.id] })))
      expect(before.map(row => [row.id, row.consistent, row.versions, row.restored_from])).toEqual(Object.keys(orgs).map(name => [name, true, [1, 2], 1]))
      expect(await followers()).toEqual({
        'bridge a1': 'default', 'bridge b1': 'other', 'delegation default': 'default', 'delegation other': 'other',
        'group default': 'default', 'group other': 'other', 'hand-off a1': 'default', 'hand-off b1': 'other',
        'metrics a1': 'default', 'metrics b1': 'other', 'submission a1': 'default', 'submission b1': 'other',
        'to-do a1': 'default', 'to-do b1': 'other',
      })
      expect((await templates(q)).map(row => `${row.org_id} ${row.org_attribution} ${row.key.replace(/_[0-9a-f]{8}$/, '_#')}`).sort()).toEqual([
        'default org shared_copy_#', 'default org single', 'gone org shared_copy_#', 'other org shared',
      ])
      expect(await blockers(q)).toMatchObject({ approval_instances: [true, 0, 0, 0], approval_templates: [true, 0, 0, 0] })

      const settled = await state()
      expect(await run(true)).toEqual({ templates: 0, copies: 0, approvals: 0 })
      expect(await state()).toEqual(settled)
    } finally {
      await pool.end()
    }
  })
})

describe.skipIf(!url)('approval templates, starts and delegations of two organizations over HTTP', () => {
  let fx: MultiOrgFixture
  const root = '/api/approval-templates'

  beforeAll(async () => { fx = await createMultiOrgFixture(url!) }, 600_000)
  afterAll(async () => { await fx?.close() }, 120_000)

  const ok = async (actor: ActorKey, method: string, route: string, body?: unknown) => {
    const reply = await fx.call(actor, method, route, { body })
    expect(reply.status, `${method} ${route}: ${reply.text}`).toBeLessThan(300)
    return reply.data
  }
  const formSchema = { fields: [{ id: 'reason', type: 'text', label: 'reason', required: true }] }
  const graph = (config: object) => ({
    nodes: [
      { key: 'start', type: 'start', config: {} }, { key: 'approve', type: 'approval', config }, { key: 'end', type: 'end', config: {} },
    ],
    edges: [{ key: 'e1', source: 'start', target: 'approve' }, { key: 'e2', source: 'approve', target: 'end' }],
  })
  const make = async (actor: ActorKey, key: string, config: object = { assigneeType: 'user', assigneeIds: [fx.users[actor]] }) =>
    (await ok(actor, 'POST', root, { key, name: key, formSchema, approvalGraph: graph(config) })).id as string
  const publish = (actor: ActorKey, id: string, body: object = {}) =>
    fx.call(actor, 'POST', `${root}/${id}/publish`, { body: { policy: { allowRevoke: true }, ...body } })
  const owner = async (id: string) =>
    (await fx.db.query('SELECT org_id, org_attribution FROM approval_templates WHERE id = $1', [id])).rows[0]
  const versionOf = async (id: string) =>
    (await fx.db.query('SELECT latest_version_id FROM approval_templates WHERE id = $1', [id])).rows[0].latest_version_id as string
  /** Everything stored about the templates of an organization, with the approvals and delegations it has. */
  const stored = async (org: string) => (await fx.db.query(`
    SELECT to_jsonb(t) AS template,
           (SELECT jsonb_agg(v ORDER BY v.id) FROM approval_template_versions v WHERE v.template_id = t.id) AS versions,
           (SELECT jsonb_agg(d ORDER BY d.id) FROM approval_published_definitions d WHERE d.template_id = t.id) AS definitions,
           (SELECT jsonb_agg(l ORDER BY l.org_id) FROM approval_template_group_links l WHERE l.template_id = t.id) AS links,
           (SELECT jsonb_agg(i ORDER BY i.id) FROM approval_instances i WHERE i.org_id = $1) AS approvals,
           (SELECT jsonb_agg(d ORDER BY d.id) FROM approval_delegations d WHERE d.org_id = $1) AS delegations
      FROM approval_templates t WHERE t.org_id = $1 ORDER BY t.id`, [org])).rows
  /** A request about something of the other organization is answered as the same request about nothing. */
  const asUnknown = async (actor: ActorKey, method: string, foreign: string, route: (id: string) => string, body?: (id: string) => unknown) => {
    const nothing = randomUUID()
    const [sent, headers] = method === 'OVERRIDE' ? ['POST', { 'x-http-method-override': 'DELETE' }] : [method, {}]
    const [theirs, unknown] = await Promise.all([foreign, nothing].map(async id => {
      const { status, text } = await fx.call(actor, sent, route(id), { body: body?.(id), headers })
      return { status, text: text.replaceAll(id, '<id>') }
    }))
    expect.soft(theirs, `${actor} ${method} ${route('<id>')}`).toEqual(unknown)
    return theirs.status
  }
  const REFERENCE = expect.stringContaining('"CROSS_ORG_REFERENCE"')
  const inCompatibilityMode = async (run: () => Promise<void>) => {
    mode.strict = false
    try { await run() } finally { mode.strict = true }
  }

  it('answers for a template of the other organization as for one that does not exist, for an administrator too', async () => {
    const theirs = fx.objects.b.ids.approvalTemplate!
    const version = await versionOf(theirs)
    const before = await stored(fx.orgs.b)
    for (const actor of ['aMember', 'aAdmin'] as const) {
      const missing = (method: string, tail = '', body?: unknown) =>
        asUnknown(actor, method, theirs, id => `${root}/${id}${tail}`, () => body)
      expect.soft(await missing('GET')).toBe(404)
      expect.soft(await missing('PATCH', '', { name: 'changed' })).toBe(404)
      expect.soft(await missing('POST', '/publish', { policy: { allowRevoke: false } })).toBe(404)
      expect.soft(await missing('POST', '/clone')).toBe(404)
      expect.soft(await missing('POST', '/archive')).toBe(404)
      expect.soft(await missing('POST', '/unarchive')).toBe(404)
      expect.soft(await missing('GET', '/usage')).toBe(404)
      expect.soft(await missing('GET', '/versions')).toBe(404)
      expect.soft(await missing('GET', `/versions/${version}`)).toBe(404)
      expect.soft(await missing('POST', `/versions/${version}/restore`, { expectedLatestVersionId: version })).toBe(404)
      expect.soft(await missing('POST', '/route-preview', { sampleFormData: { reason: 'x' } })).toBe(404)
      expect.soft(await missing('POST', '/group', { groupId: fx.objects.a.ids.templateGroup })).toBe(404)
      for (const method of ['DELETE', 'OVERRIDE']) expect.soft(await missing(method, '/group')).toBe(204)
    }
    expect(await stored(fx.orgs.b)).toEqual(before)
  })

  it('gives the same answer to the letter for one id before and after the other organization has a template with it', async () => {
    const [id, theirs] = [randomUUID(), fx.objects.b.ids.approvalTemplate!]
    const version = await versionOf(theirs)
    const asks: Array<readonly [method: string, route: string, body?: unknown]> = [
      ['GET', `${root}/${id}`], ['PATCH', `${root}/${id}`, { name: 'changed' }], ['POST', `${root}/${id}/publish`, { policy: { allowRevoke: false } }],
      ['POST', `${root}/${id}/clone`], ['POST', `${root}/${id}/archive`], ['GET', `${root}/${id}/usage`], ['GET', `${root}/${id}/versions`],
      ['GET', `${root}/${id}/versions/${version}`], ['DELETE', `${root}/${id}/group`],
      ['POST', '/api/approvals', { templateId: id, formData: { reason: 'x' } }],
    ]
    const answers = async () => {
      const all: Array<{ status: number; text: string }> = []
      for (const actor of ['aMember', 'aAdmin'] as const) {
        for (const [method, route, body] of asks) {
          const { status, text } = await fx.call(actor, method, route, { body })
          all.push({ status, text })
        }
      }
      return all
    }
    const nobodys = await answers()
    const copied = await fx.db.query(`INSERT INTO approval_templates SELECT (jsonb_populate_record(t, jsonb_build_object(
      'id', $2::text, 'key', 'raw-' || $2::text, 'status', 'draft', 'latest_version_id', NULL, 'active_version_id', NULL))).*
      FROM approval_templates t WHERE t.id = $1 RETURNING org_id`, [theirs, id])
    expect(copied.rows).toEqual([{ org_id: fx.orgs.b }])
    try {
      expect(await answers()).toEqual(nobodys)
    } finally {
      await fx.db.query('DELETE FROM approval_templates WHERE id = $1', [id])
    }
  })

  it('lists, counts and groups the templates of the acting organization and the system ones', async () => {
    const [mine, theirs] = [fx.objects.a.ids.approvalTemplate!, fx.objects.b.ids.approvalTemplate!]
    await ok('aMember', 'PATCH', `${root}/${mine}`, { category: 'category of a' })
    await ok('bMember', 'PATCH', `${root}/${theirs}`, { category: 'category of b' })
    const { rows } = await fx.db.query(`SELECT id FROM approval_templates WHERE org_id = $1 OR org_attribution = 'system'`, [fx.orgs.a])
    const visible = rows.map(row => row.id).sort()
    for (const actor of ['aMember', 'aAdmin'] as const) {
      const all = await ok(actor, 'GET', `${root}?pageSize=100`)
      expect.soft(all.data.map((row: { id: string }) => row.id).sort()).toEqual(visible)
      expect.soft(all.total).toBe(visible.length)
      expect.soft(visible).toEqual(expect.arrayContaining([mine, CANCEL_ROUND_TEMPLATE_ID]))
      for (const filter of [`search=${fx.objects.b.marker}`, 'category=category%20of%20b', 'section=category:category%20of%20b']) {
        expect.soft(await ok(actor, 'GET', `${root}?${filter}`), filter).toMatchObject({ data: [], total: 0 })
      }
      const ungrouped = await ok(actor, 'GET', `${root}?section=ungrouped&pageSize=100`)
      expect.soft(ungrouped.data.map((row: { id: string }) => row.id)).not.toContain(theirs)
      expect.soft((await ok(actor, 'GET', `${root}/categories`)).data).toEqual(['category of a'])
      const preview = await fx.call(actor, 'GET', '/api/approval-template-groups/backfill/preview')
      expect.soft(preview.text).toContain('category of a')
      expect.soft(preview.text).not.toContain('category of b')
    }
    await ok('aMember', 'POST', '/api/approval-template-groups/backfill/execute', {})
    expect((await fx.db.query('SELECT org_id, template_id FROM approval_template_group_links')).rows)
      .toEqual([{ org_id: fx.orgs.a, template_id: mine }])
  })

  it('keeps the template groups of an organization and their backfill to itself', async () => {
    const groups = '/api/approval-template-groups'
    const [ofA, ofB] = [
      (await ok('aMember', 'POST', groups, { name: 'one name' })).group.id, (await ok('bMember', 'POST', groups, { name: 'one name' })).group.id,
    ]
    const batch = (await ok('bMember', 'POST', `${groups}/backfill/execute`, {})).batchId
    const kept = async () => (await fx.db.query(`SELECT
      (SELECT jsonb_agg(g ORDER BY g.id) FROM approval_template_groups g WHERE org_id = $1) AS groups,
      (SELECT jsonb_agg(l ORDER BY l.template_id) FROM approval_template_group_links l WHERE org_id = $1) AS links,
      (SELECT jsonb_agg(b ORDER BY b.id) FROM approval_template_group_backfill_batches b WHERE org_id = $1) AS batches`, [fx.orgs.b])).rows[0]
    const before = await kept()
    expect([before.links.length, before.batches.length]).toEqual([1, 1])
    const listed = async (actor: ActorKey) => (await ok(actor, 'GET', groups)).groups.map((row: { id: string }) => row.id) as string[]
    for (const actor of ['aMember', 'aAdmin'] as const) {
      const own = await listed(actor)
      expect.soft(own).toContain(ofA)
      expect.soft(own).not.toContain(ofB)
      expect.soft(await asUnknown(actor, 'PATCH', ofB, id => `${groups}/${id}`, () => ({ name: 'changed' }))).toBe(404)
      expect.soft(await asUnknown(actor, 'POST', ofB, id => `${groups}/${id}/archive`)).toBe(404)
      expect.soft(await asUnknown(actor, 'POST', ofB, id => `${groups}/${id}/unarchive`)).toBe(404)
      expect.soft(await asUnknown(actor, 'POST', ofB, () => `${groups}/reorder`, id => ({ groupIds: [...own, id] }))).toBe(400)
      expect.soft(await asUnknown(actor, 'POST', batch, id => `${groups}/backfill/batches/${id}/rollback`)).toBe(404)
      expect.soft((await fx.call(actor, 'GET', `${groups}/backfill/batches`)).text).not.toContain(batch)
    }
    expect(await kept()).toEqual(before)

    const order = (await listed('bMember')).reverse()
    await ok('bMember', 'POST', `${groups}/reorder`, { groupIds: order })
    expect(await listed('bMember')).toEqual(order)
    expect((await ok('bMember', 'GET', `${groups}/backfill/batches`)).batches).toMatchObject([{ batchId: batch }])
    await ok('bMember', 'POST', `${groups}/backfill/batches/${batch}/rollback`)
    expect((await kept()).links[0].unlinked_at).not.toBeNull()
    expect((await ok('bMember', 'POST', `${groups}/${ofB}/archive`)).group.archivedAt).not.toBeNull()
    expect((await ok('bMember', 'POST', `${groups}/${ofB}/unarchive`)).group.archivedAt).toBeNull()
  })

  it('lets an organization make, change and use its own templates, and writes whose they are', async () => {
    for (const actor of ['bMember', 'bAdmin'] as const) {
      const id = await make(actor, `own-${actor}`)
      expect.soft(await owner(id)).toEqual({ org_id: fx.orgs.b, org_attribution: 'org' })
      expect((await publish(actor, id)).status).toBe(200)
      const first = await versionOf(id)
      await ok(actor, 'PATCH', `${root}/${id}`, { name: 'renamed', approvalGraph: graph({ assigneeType: 'user', assigneeIds: [fx.users.bAdmin] }) })
      const { versions } = await ok(actor, 'GET', `${root}/${id}/versions`)
      expect(versions).toHaveLength(2)
      await ok(actor, 'GET', `${root}/${id}/versions/${first}`)
      await ok(actor, 'POST', `${root}/${id}/versions/${first}/restore`, { expectedLatestVersionId: await versionOf(id) })
      const copy = (await ok(actor, 'POST', `${root}/${id}/clone`)).id
      expect.soft(await owner(copy)).toEqual({ org_id: fx.orgs.b, org_attribution: 'org' })
      await ok(actor, 'POST', `${root}/${id}/route-preview`, { sampleFormData: { reason: 'x' } })
      await ok(actor, 'POST', '/api/approvals/preview', { templateId: id, formData: { reason: 'x' } })
      await ok(actor, 'POST', '/api/approvals', { templateId: id, formData: { reason: 'x' } })
      expect(await ok(actor, 'GET', `${root}/${id}/usage`)).toMatchObject({ instanceCount: 1 })
      await ok(actor, 'POST', `${root}/${id}/group`, { groupId: fx.objects.b.ids.templateGroup })
      await ok(actor, 'DELETE', `${root}/${id}/group`)
      expect((await ok(actor, 'POST', `${root}/${id}/archive`)).status).toBe('archived')
      expect((await ok(actor, 'POST', `${root}/${id}/unarchive`)).status).toBe('published')
      expect((await ok(actor, 'GET', `${root}/${id}`)).name).toBe('renamed')
    }
  })

  it('lets an organization read and copy a system template and refuses to change it', async () => {
    const id = CANCEL_ROUND_TEMPLATE_ID
    await fx.db.query(`INSERT INTO approval_instances (id, status, version, org_id, template_id) VALUES ('round-b', 'pending', 0, $1, $2)`, [fx.orgs.b, id])
    const version = await versionOf(id)
    const picture = async () => (await fx.db.query(`SELECT to_jsonb(t) AS template,
      (SELECT jsonb_agg(v ORDER BY v.id) FROM approval_template_versions v WHERE v.template_id = t.id) AS versions
      FROM approval_templates t WHERE id = $1`, [id])).rows
    const before = await picture()
    for (const actor of ['aMember', 'aAdmin'] as const) {
      await ok(actor, 'GET', `${root}/${id}`)
      expect((await ok(actor, 'GET', `${root}/${id}/versions`)).versions).toHaveLength(1)
      expect(await ok(actor, 'GET', `${root}/${id}/usage`)).toMatchObject({ instanceCount: 0 })
      const changes: Array<[string, string, unknown?]> = [
        ['PATCH', '', { name: 'changed' }], ['POST', '/publish', { policy: { allowRevoke: false } }],
        ['POST', '/archive'], ['POST', '/unarchive'], ['POST', `/versions/${version}/restore`, { expectedLatestVersionId: version }],
      ]
      for (const [method, tail, body] of changes) {
        const reply = await fx.call(actor, method, `${root}/${id}${tail}`, { body })
        expect.soft([reply.status, reply.code], `${actor} ${method} ${tail}`).toEqual([403, 'APPROVAL_TEMPLATE_SYSTEM_READ_ONLY'])
      }
      const copy = (await ok(actor, 'POST', `${root}/${id}/clone`)).id
      expect.soft(await owner(copy)).toEqual({ org_id: fx.orgs.a, org_attribution: 'org' })
    }
    expect(await picture()).toEqual(before)
  })

  it('makes no template and no delegation for a session without an organization', async () => {
    const delegations = '/api/approval-delegations'
    const delegation = {
      delegatorUserId: fx.users.noOrg, delegateeUserId: fx.users.aMember, scope: 'all', startAt: '2020-01-01T00:00:00Z', endAt: '2099-01-01T00:00:00Z',
    }
    const requests: Array<[string, unknown]> = [
      [root, { key: 'nobody', name: 'nobody', formSchema, approvalGraph: graph({ assigneeType: 'user', assigneeIds: [fx.users.noOrg] }) }],
      [`${root}/${CANCEL_ROUND_TEMPLATE_ID}/clone`, {}], [delegations, delegation], [`${delegations}/mine`, delegation],
    ]
    const made = async () => (await fx.db.query(`SELECT (SELECT count(*)::int FROM approval_templates) AS templates,
      (SELECT count(*)::int FROM approval_delegations) AS delegations`)).rows
    const before = await made()
    for (const [route, body] of requests) {
      const { status, code } = await fx.call('noOrg', 'POST', route, { body })
      expect.soft([status, code], route).toEqual([403, 'SESSION_ORG_REQUIRED'])
    }
    expect(await made()).toEqual(before)
  })

  it('starts an approval in the acting organization, from its own templates only', async () => {
    const [mine, theirs] = [fx.objects.a.ids.approvalTemplate!, fx.objects.b.ids.approvalTemplate!]
    const before = [await stored(fx.orgs.a), await stored(fx.orgs.b)]
    for (const actor of ['aMember', 'aAdmin'] as const) {
      for (const route of ['/api/approvals', '/api/approvals/preview']) {
        const body = (templateId: string) => ({ templateId, formData: { reason: 'x' } })
        expect.soft(await asUnknown(actor, 'POST', theirs, () => route, body)).toBe(422)
        expect.soft((await fx.call(actor, 'POST', route, { body: body(theirs) })).text).toEqual(REFERENCE)
      }
    }
    expect(await Promise.all([stored(fx.orgs.a), stored(fx.orgs.b)])).toEqual(before)

    // Two memberships do not say for which organization a person acts; the session does.
    await fx.db.query('INSERT INTO user_orgs (user_id, org_id, is_active) VALUES ($1, $2, true)', [fx.users.delegate, fx.orgs.b])
    const start = () => fx.call('delegate', 'POST', '/api/approvals', { body: { templateId: mine, formData: { reason: 'x' } } })
    try {
      const reply = await start()
      expect(reply.status, reply.text).toBe(201)
      const { rows } = await fx.db.query('SELECT org_id FROM approval_instances WHERE id = $1', [reply.data.id])
      expect(rows).toEqual([{ org_id: fx.orgs.a }])
      await inCompatibilityMode(async () => { expect((await start()).status).toBe(422) })
    } finally {
      await fx.db.query('DELETE FROM user_orgs WHERE user_id = $1 AND org_id = $2', [fx.users.delegate, fx.orgs.b])
    }
  })

  it('keeps the delegations of an organization to itself and routes no approval of another one by them', async () => {
    const list = '/api/approval-delegations'
    const window = { scope: 'all', startAt: '2020-01-01T00:00:00Z', endAt: '2099-01-01T00:00:00Z' }
    // A member of both organizations delegates in each of them for itself.
    const both = fx.users.delegate
    await fx.db.query('INSERT INTO user_orgs (user_id, org_id, is_active) VALUES ($1, $2, true)', [both, fx.orgs.b])
    const id = await make('bMember', 'member-of-both', { assigneeType: 'user', assigneeIds: [both] })
    expect((await publish('bMember', id)).status).toBe(200)
    const theirs = (await ok('bMember', 'POST', list, { ...window, delegatorUserId: fx.users.bAdmin, delegateeUserId: fx.users.bMember })).data.id
    const mine = (await ok('delegate', 'POST', `${list}/mine`, { ...window, delegateeUserId: fx.users.aAdmin })).data.id
    const elsewhere = randomUUID()
    await fx.db.query(`INSERT INTO approval_delegations (id, delegator_user_id, delegatee_user_id, scope, scope_template_id, start_at, end_at, org_id)
      VALUES ($1, $2, $3, 'template', $4, now(), now() + interval '1 day', $5)`, [elsewhere, both, fx.users.bMember, randomUUID(), fx.orgs.b])
    const { rows } = await fx.db.query('SELECT id, org_id FROM approval_delegations')
    expect(Object.fromEntries(rows.map(row => [row.id, row.org_id]))).toEqual({ [theirs]: fx.orgs.b, [mine]: fx.orgs.a, [elsewhere]: fx.orgs.b })
    const before = await stored(fx.orgs.b)
    const seen = async (actor: ActorKey, tail = '') =>
      (await ok(actor, 'GET', list + tail)).data.map((row: { id: string }) => row.id).sort()
    for (const actor of ['aMember', 'aAdmin', 'delegate'] as const) {
      expect.soft(await seen(actor)).toEqual([mine])
      expect.soft(await seen(actor, '?includeInactive=true')).toEqual([mine])
      expect.soft(await seen(actor, `?delegatorUserId=${fx.users.bAdmin}`)).toEqual([])
      expect.soft(await seen(actor, '/mine')).toEqual(actor === 'delegate' ? [mine] : [])
      expect.soft(await asUnknown(actor, 'PATCH', theirs, one => `${list}/${one}`, () => ({ active: false }))).toBe(404)
      for (const method of ['DELETE', 'OVERRIDE']) {
        expect.soft(await asUnknown(actor, method, theirs, one => `${list}/${one}`)).toBe(404)
        expect.soft(await asUnknown(actor, method, elsewhere, one => `${list}/mine/${one}`)).toBe(404)
      }
    }
    expect(await stored(fx.orgs.b)).toEqual(before)

    const approver = async () => {
      const approval = (await ok('bMember', 'POST', '/api/approvals', { templateId: id, formData: { reason: 'x' } })).id
      return (await fx.db.query('SELECT assignee_id FROM approval_assignments WHERE instance_id = $1', [approval])).rows
    }
    expect(await approver()).toEqual([{ assignee_id: both }])
    await inCompatibilityMode(async () => {
      expect(await approver()).toEqual([{ assignee_id: fx.users.aAdmin }])
      expect(await seen('aMember')).toEqual([elsewhere, mine, theirs].sort())
    })
    await ok('delegate', 'DELETE', `${list}/mine/${mine}`)
    await ok('bMember', 'DELETE', `${list}/${theirs}`)
    expect([await seen('aMember'), await seen('bMember')]).toEqual([[], [elsewhere]])
    await fx.db.query('DELETE FROM user_orgs WHERE user_id = $1 AND org_id = $2', [both, fx.orgs.b])
  })

  it('answers the delegations of an organization a page at a time', async () => {
    const list = '/api/approval-delegations'
    const ids = Array.from({ length: 201 }, (_, i) => `page-${String(i).padStart(3, '0')}`)
    // All from one moment, written from the last id to the first: the order of the rows in the table is no help.
    await fx.db.query(`INSERT INTO approval_delegations (id, delegator_user_id, delegatee_user_id, scope, scope_template_id, start_at, end_at, active, org_id)
      SELECT id, $2, $3, 'template', id, '2020-01-01', '2020-01-02', false, $4 FROM unnest($1::text[]) WITH ORDINALITY AS row(id, n) ORDER BY n DESC`,
    [ids, fx.users.aMember, fx.users.aAdmin, fx.orgs.a])
    try {
      for (const path of [`${list}?includeInactive=true&delegatorUserId=${fx.users.aMember}&`, `${list}/mine?`]) {
        const page = (n: number) => ok('aMember', 'GET', `${path}page=${n}`)
        const [first, second, none] = [await page(1), await page(2), await page(3)]
        expect([first.hasMore, second.hasMore, none.hasMore]).toEqual([true, false, false])
        expect([first.data.length, second.data.length, none.data.length]).toEqual([200, 1, 0])
        expect([...first.data, ...second.data].map((row: { id: string }) => row.id)).toEqual(ids)
      }
      expect(await ok('aMember', 'GET', list)).toMatchObject({ data: [], hasMore: false })
      await inCompatibilityMode(async () => {
        const all = await ok('aMember', 'GET', `${list}/mine`)
        expect(all.data).toHaveLength(201)
        expect(all).not.toHaveProperty('hasMore')
      })
    } finally {
      await fx.db.query("DELETE FROM approval_delegations WHERE id LIKE 'page-%'")
    }
  })

  it('takes the member groups a template may name from the acting organization', async () => {
    const group = fx.targets.group
    await ok('bAdmin', 'POST', `${root}/directory/member-groups/bind`, { orgId: fx.orgs.b, groupId: group })
    const config = { assigneeSources: [{ kind: 'user_group', groupIds: [group] }], approvalMode: 'single', emptyAssigneePolicy: 'error' }
    const [ofA, ofB] = [await make('aMember', 'group-a'), await make('bMember', 'group-b', config)]
    // Stored before the organizations were separated: no draft names a group of another one any more.
    await fx.db.query('UPDATE approval_template_versions SET approval_graph = $2 WHERE template_id = $1', [ofA, JSON.stringify(graph(config))])
    const refused = await publish('aMember', ofA, { orgId: fx.orgs.b })
    expect(refused.status, refused.text).toBe(400)
    const accepted = await publish('bMember', ofB)
    expect(accepted.status, accepted.text).toBe(200)
  })

  it('holds work without a session to the organization of what it is started for', async () => {
    const query = async (statement: string, params?: unknown[]) => {
      const { rows, rowCount } = await fx.db.query(statement, params)
      return { rows, rowCount: rowCount ?? undefined }
    }
    const [mine, theirs] = [fx.objects.a.ids.approvalTemplate!, fx.objects.b.ids.approvalTemplate!]
    const { loadBatchWorkflowTemplate } = await import('../../src/multitable/batch-workflow-template')
    const { enqueueHandoffFlow } = await import('../../src/multitable/stock-preparation-handoff-flow')
    const readable = (templateId: string, access: object) =>
      loadBatchWorkflowTemplate(query, templateId, fx.users.aMember, access).then(() => 'read', (error: { code?: string }) => error.code)
    const org = { actingOrgId: fx.orgs.a }
    expect([await readable(mine, org), await readable(theirs, org), await readable(randomUUID(), org), await readable(mine, {})])
      .toEqual(['read', 'FORBIDDEN', 'FORBIDDEN', 'FORBIDDEN'])

    const handOff = async (templateId: string) => {
      const [batchId, sheet] = [randomUUID(), fx.objects.a.ids.sheet]
      await query(`INSERT INTO stock_prep_row_handoffs (id, tenant_id, project_no, sheet_id, view_id, creator, steps, step_index)
        VALUES ($1, $2, 'P-1', $3, 'view', $4, '[]', 0)`, [batchId, fx.orgs.a, sheet, fx.users.aMember])
      const flow = await enqueueHandoffFlow(query, { batchId, actorId: fx.users.aMember, phase: 'completion_cc', config: { templateId } })
      return (await query('SELECT error_code FROM stock_prep_row_handoff_flows WHERE id = $1', [flow])).rows[0].error_code
    }
    // The own one is found, and refused only for its form.
    expect([await handOff(mine), await handOff(theirs), await handOff(randomUUID())])
      .toEqual(['HANDOFF_FLOW_TEMPLATE_MISMATCH', 'HANDOFF_FLOW_TEMPLATE_UNAVAILABLE', 'HANDOFF_FLOW_TEMPLATE_UNAVAILABLE'])
    await inCompatibilityMode(async () => {
      expect([await readable(theirs, {}), await handOff(theirs)]).toEqual(['read', 'HANDOFF_FLOW_TEMPLATE_MISMATCH'])
    })

    const { AfterSalesApprovalBridgeService } = await import('../../src/services/AfterSalesApprovalBridgeService')
    const { tenantContext } = await import('../../src/db/sharding/tenant-context')
    const refunds = new AfterSalesApprovalBridgeService(fx.db as never)
    /** `caller`: the organization the call works for (MO-H10 holds the project to it in strict mode). */
    const refund = async (project: string, caller: string | null = project.split(':')[0]!) => {
      const submit = () => refunds.submitRefundApproval({
        bridge: 'after-sales-refund', sourceSystem: 'after-sales', topic: 'refund', title: 'Refund', businessKey: randomUUID(),
        requester: { id: fx.users.bMember },
        subject: { projectId: project, ticketId: '1', ticketNo: 'T-1', title: 'Refund', refundAmount: 1 },
      })
      const { approvalId } = await (caller ? tenantContext.runAsync(caller, submit) : submit())
      return (await query('SELECT org_id FROM approval_instances WHERE id = $1', [approvalId])).rows[0].org_id
    }
    expect(await refund(`${fx.orgs.b}:after-sales`)).toBe(fx.orgs.b)
    const count = async () => (await query(`SELECT count(*)::int AS n FROM approval_instances WHERE id LIKE 'afs:%'`)).rows[0].n
    const before = await count()
    for (const project of [`${fx.orgs.c}:after-sales`, 'unknown:after-sales']) {
      await expect(refund(project), project).rejects.toThrow('The project has no active organization')
    }
    // A project that names no organization is nobody's.
    await expect(refund('after-sales')).rejects.toMatchObject({ code: 'CROSS_ORG_REFERENCE' })
    expect(await count()).toBe(before)
    await inCompatibilityMode(async () => {
      expect(await Promise.all([`${fx.orgs.b}:after-sales`, `${fx.orgs.c}:after-sales`, 'after-sales'].map(project => refund(project, null))))
        .toEqual([fx.orgs.b, null, null])
    })
  })

  it('offers the linked workflow of a batch by the members and the delegations of the acting organization', async () => {
    const { presentWorkflowLinks } = await import('../../src/multitable/batch-workflow-links')
    const { sheet, field } = fx.objects.a.ids
    const [first, second, both] = [fx.users.aMember, fx.users.aAdmin, fx.users.delegate]
    const other = (await ok('aMember', 'POST', '/api/multitable/fields', { sheetId: sheet, name: 'second post', type: 'string' })).data.field.id
    const { id } = await ok('aMember', 'POST', root, {
      key: 'linked', name: 'linked', formSchema, approvalGraph: {
        nodes: [
          { key: 'start', type: 'start', config: {} }, { key: 'end', type: 'end', config: {} },
          { key: 'collect', type: 'handler', config: {
            handlerMode: 'all', handlerWorkMode: 'independent', assigneeSources: [{ kind: 'static_user', userIds: [first, second] }],
          } },
        ],
        edges: [{ key: 'e1', source: 'start', target: 'collect' }, { key: 'e2', source: 'collect', target: 'end' }],
      },
    })
    await ok('aMember', 'POST', `${root}/${id}/publish`, { policy: { handlerDedup: 'none', allowRevoke: true } })
    const definitionId = (await fx.db.query('SELECT id FROM approval_published_definitions WHERE template_id = $1', [id])).rows[0].id
    const post = (userId: string, fieldId: string) =>
      ({ nodeKey: 'collect', userId, label: userId, fields: [{ id: fieldId, required: true, type: 'string' }] })
    await fx.db.query('INSERT INTO multitable_batch_workflow_links (sheet_id, version, links, updated_by) VALUES ($1, 1, $2::jsonb, $3)',
      [sheet, JSON.stringify([{ templateId: id, definitionId, posts: [post(first, field!), post(second, other)] }]), first])
    const offered = async () => (await presentWorkflowLinks(
      (statement, params) => fx.db.query(statement, params), sheet!, { userId: both, actingOrgId: fx.orgs.a },
      [field!, other].map(one => ({ id: one, type: 'string' as const })), false,
    )).links.map(link => link.templateId)
    const delegate = (delegator: string, org: string) => fx.db.query(`INSERT INTO approval_delegations
      (id, delegator_user_id, delegatee_user_id, start_at, end_at, org_id) VALUES ($1, $2, $3, now(), now() + interval '1 day', $4)`,
    [randomUUID(), delegator, both, org])
    await fx.db.query('INSERT INTO user_orgs (user_id, org_id, is_active) VALUES ($1, $2, true)', [both, fx.orgs.b])
    try {
      expect(await offered()).toEqual([id])
      await delegate(first, fx.orgs.b)
      expect(await offered()).toEqual([id])
      // A fixed post is not handed on, so a delegation in this organization takes the link away.
      await delegate(second, fx.orgs.a)
      expect(await offered()).toEqual([])
    } finally {
      await fx.db.query('DELETE FROM approval_delegations WHERE delegatee_user_id = $1', [both])
      await fx.db.query('DELETE FROM user_orgs WHERE user_id = $1 AND org_id = $2', [both, fx.orgs.b])
    }
  })

  it('changes nothing in compatibility mode', async () => {
    const theirs = fx.objects.b.ids.approvalTemplate!
    await inCompatibilityMode(async () => {
      expect((await ok('aMember', 'GET', `${root}/${theirs}`)).id).toBe(theirs)
      expect((await ok('aMember', 'GET', `${root}?pageSize=100`)).data.map((row: { id: string }) => row.id)).toContain(theirs)
      const id = await make('aMember', 'made-in-compatibility-mode')
      // Two organizations exist, and a server that does not separate them cannot say whose it is.
      expect(await owner(id)).toEqual({ org_id: null, org_attribution: 'legacy' })
      await ok('aMember', 'PATCH', `${root}/${CANCEL_ROUND_TEMPLATE_ID}`, { description: 'changed' })
    })
    expect((await fx.call('aMember', 'GET', `${root}/${theirs}`)).status).toBe(404)
  })
})
