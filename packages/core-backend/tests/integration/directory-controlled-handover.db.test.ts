import { randomUUID } from 'node:crypto'
import { afterAll, describe, expect, it, vi } from 'vitest'

const provider = vi.hoisted(() => ({
  token: vi.fn(),
  exchange: vi.fn(),
  user: vi.fn(),
  config: vi.fn(),
}))
vi.mock('../../src/integrations/dingtalk/client', async (original) => ({
  ...(await original<Record<string, unknown>>()),
  fetchDingTalkAppAccessToken: provider.token,
  exchangeCodeForUserAccessToken: provider.exchange,
  fetchDingTalkCurrentUser: provider.user,
  readDingTalkOauthConfig: provider.config,
  isDingTalkConfigured: () => true,
}))
import { exchangeCodeForUser } from '../../src/auth/dingtalk-oauth'
import { pool, query, transaction } from '../../src/db/pg'
import {
  applyRecycleMove,
  applyRecyclePurge,
  applyRecycleRescrub,
} from '../../src/admin/user-recycle'
import { sql } from 'kysely'
import { readHandoverSnapshot } from '../../src/directory/handover-snapshot-v1'
import { db as migrationDb } from '../../src/db/db'
import {
  up as minimizeJournals,
  down as downgradeJournals,
} from '../../src/db/migrations/zzzz20261105180000_minimize_directory_handover_journals'
import {
  applyDirectoryHandover,
  finishDirectoryHandover,
  previewDirectoryHandover,
} from '../../src/directory/controlled-handover'
import { syncDirectoryIntegration } from '../../src/directory/directory-sync'
import { listUserPermissions } from '../../src/rbac/service'
import { approvalPendingSource } from '../../src/services/approval-pending-source'
import { insertDingTalkApprovalCardDelivery } from '../../src/integrations/dingtalk/approval-card-deliveries'

const db = process.env.DATABASE_URL ? describe : describe.skip
if (process.env.EXPECT_DB === '1')
  it('DB lane must not skip', () =>
    expect(process.env.DATABASE_URL).toBeTruthy())
const q = (sql: string, args?: unknown[]) => query(sql, args)

// The fixtures live in the shared 'default' organisation, and a handover journal keeps its two
// integration rows from being deleted. Left active, they stay pull sources of 'default' for every
// file that runs after this one against the same database: the routing-policy routes, for one,
// refuse to clear a policy while the organisation has two or more. Vitest orders files by size, so
// which files those are changes whenever this file grows. They are switched off when it is done.
const fixtureIntegrationIds: string[] = []
afterAll(async () => {
  if (!process.env.DATABASE_URL || fixtureIntegrationIds.length === 0) return
  await q(
    "UPDATE directory_integrations SET status='inactive' WHERE id = ANY($1::uuid[])",
    [fixtureIntegrationIds],
  )
})

async function fixture() {
  const tag = `handover_${randomUUID()}`
  const admin = `${tag}_admin`,
    users = [`${tag}_a`, `${tag}_b`]
  const source = randomUUID(),
    target = randomUUID(),
    corp = `corp_${tag}`
  fixtureIntegrationIds.push(source, target)
  for (const id of [admin, ...users])
    await q(
      `INSERT INTO users(id,username,name,password_hash,is_active,is_admin) VALUES($1,$1,$1,'synthetic-only',true,$2)`,
      [id, id === admin],
    )
  for (const [id, app] of [
    [source, 'old'],
    [target, 'new'],
  ]) {
    const config = {
      appKey: app,
      appSecret: 'synthetic-credential',
      approvalCardLinkSecret: 'synthetic-hmac',
      identityVerification: {
        source: 'admin_console',
        corpId: corp,
        appKey: app,
        appCorpId: corp,
        checkedBy: admin,
        checkedAt: '2026-11-01T00:00:00Z',
      },
    }
    await q(
      `INSERT INTO directory_integrations(id,org_id,provider,name,corp_id,config,sync_enabled) VALUES($1::uuid,'default','dingtalk',$1::text,$2,$3,false)`,
      [id, corp, config],
    )
  }
  const departments = [randomUUID(), randomUUID()]
  await q(
    `INSERT INTO directory_departments(id,integration_id,external_department_id,name,full_path) VALUES($1,$2,'1','Root','Root')`,
    [departments[0], source],
  )
  await q(
    `INSERT INTO directory_departments(id,integration_id,external_department_id,external_parent_department_id,name,full_path) VALUES($1,$2,'2','1','Team','Root/Team')`,
    [departments[1], source],
  )
  // Non-empty target: same stable root + an unrelated department/account must survive.
  await q(
    `INSERT INTO directory_departments(integration_id,external_department_id,name,full_path) VALUES($1,'1','Root','Root'),($1,'9','Other','Other')`,
    [target],
  )
  const accounts = [randomUUID(), randomUUID()]
  for (let i = 0; i < 2; i++) {
    await q(
      `INSERT INTO directory_accounts(id,integration_id,corp_id,external_user_id,union_id,open_id,external_key,name) VALUES($1,$2,$3,$4,$5,$6,$5,$4)`,
      [
        accounts[i],
        source,
        corp,
        `${tag}_employee_${i}`,
        `${tag}_union_${i}`,
        `${tag}_open_${i}`,
      ],
    )
    await q(
      `INSERT INTO directory_account_links(directory_account_id,local_user_id,link_status,match_strategy) VALUES($1,$2,'linked','manual_admin')`,
      [accounts[i], users[i]],
    )
    await q(
      `INSERT INTO user_orgs(user_id,org_id,is_active) VALUES($1,'default',true) ON CONFLICT(user_id,org_id) DO UPDATE SET is_active=true`,
      [users[i]],
    )
    await q(
      `INSERT INTO user_external_identities(provider,external_key,local_user_id,corp_id,provider_union_id,provider_open_id,bound_by) VALUES('dingtalk',$1,$2,$3,$4,$5,$2)`,
      [
        `${corp}:${tag}_open_${i}`,
        users[i],
        corp,
        `${tag}_union_${i}`,
        `${tag}_open_${i}`,
      ],
    )
    await q(
      `INSERT INTO user_external_auth_grants(provider,local_user_id,enabled) VALUES('dingtalk',$1,true)`,
      [users[i]],
    )
    for (let j = 0; j < (i === 0 ? 2 : 1); j++) {
      const role = `${tag}_role_${i}_${j}`
      await q('INSERT INTO roles(id,name) VALUES($1,$1)', [role])
      await q('INSERT INTO user_roles(user_id,role_id) VALUES($1,$2)', [
        users[i],
        role,
      ])
      for (const code of ['approvals:read', 'approvals:act']) {
        await q(
          'INSERT INTO permissions(code,name) VALUES($1,$1) ON CONFLICT DO NOTHING',
          [code],
        )
        await q(
          'INSERT INTO role_permissions(role_id,permission_code) VALUES($1,$2)',
          [role, code],
        )
      }
    }
    await q(
      `INSERT INTO directory_account_departments(directory_account_id,directory_department_id,is_primary,is_manager) VALUES($1,$2,true,$3)`,
      [accounts[i], departments[1], i === 0],
    )
    for (let j = 0; j < (i === 0 ? 5 : 4); j++) {
      const id = `${tag}_approval_${i}_${j}`
      await q(
        `INSERT INTO approval_instances(id,status,current_node_key,title,org_id) VALUES($1,'pending','approve',$1,'default')`,
        [id],
      )
      await q(
        `INSERT INTO approval_assignments(instance_id,assignment_type,assignee_id,node_key,entry_epoch,is_active) VALUES($1,'user',$2,'approve',1,true)`,
        [id, users[i]],
      )
    }
  }
  const unrelated = randomUUID()
  await q(
    `INSERT INTO directory_accounts(id,integration_id,corp_id,external_user_id,external_key,name) VALUES($1,$2,$3,$4,$4,'Other user')`,
    [unrelated, target, corp, `${tag}_other`],
  )
  const pair = { sourceIntegrationId: source, targetIntegrationId: target }
  async function stable() {
    const result: Record<string, unknown> = {}
    for (const [table, key] of [
      ['users', 'id'],
      ['user_roles', 'user_id'],
      ['user_external_identities', 'local_user_id'],
      ['user_external_auth_grants', 'local_user_id'],
      ['user_orgs', 'user_id'],
    ] as const) {
      result[table] = (
        await q(
          `SELECT to_jsonb(t) AS row FROM ${table} t WHERE ${key}=ANY($1::text[]) ORDER BY to_jsonb(t)::text`,
          [users],
        )
      ).rows
    }
    result.approvals = (
      await q(
        'SELECT to_jsonb(t) AS row FROM approval_instances t WHERE id LIKE $1 ORDER BY id',
        [tag + '%'],
      )
    ).rows
    result.assignments = (
      await q(
        'SELECT to_jsonb(t) AS row FROM approval_assignments t WHERE instance_id LIKE $1 ORDER BY id',
        [tag + '%'],
      )
    ).rows
    result.todo = []
    for (const user of users) {
      const permissions = await listUserPermissions(user, q)
      const roles = (
        await q('SELECT role_id FROM user_roles WHERE user_id=$1', [user])
      ).rows.map((r) => r.role_id)
      const items = await approvalPendingSource.listPendingForUser({
        actorId: user,
        roles,
        permissions,
      })
      ;(result.todo as unknown[]).push({
        permissions: permissions.sort(),
        items: items
          .map((i) => ({ id: i.id, actionable: i.actionable }))
          .sort((a, b) => a.id.localeCompare(b.id)),
      })
    }
    return result
  }
  return {
    tag,
    admin,
    users,
    source,
    target,
    corp,
    departments,
    accounts,
    unrelated,
    pair,
    stable,
  }
}

db(
  'controlled same-enterprise handover (real database, synthetic users)',
  () => {
    it('atomically moves original accounts, preserves 2 users/roles/identities/9 actionable todos, restores exact membership on rollback', async () => {
      const f = await fixture(),
        before = await f.stable()
      expect(
        (before.todo as { items: unknown[] }[]).map((t) => t.items.length),
      ).toEqual([5, 4])
      const preview = await previewDirectoryHandover(f.pair, f.admin)
      expect(preview).toMatchObject({ accounts: 2, linkedUsers: 2 })
      const moved = await applyDirectoryHandover(
        f.pair,
        preview.digest,
        f.admin,
      )
      expect(await f.stable()).toEqual(before)
      expect(
        (
          await q(
            'SELECT id,integration_id FROM directory_accounts WHERE id=ANY($1::uuid[]) ORDER BY id',
            [f.accounts],
          )
        ).rows.every((r) => r.integration_id === f.target),
      ).toBe(true)
      expect(
        (
          await q('SELECT integration_id FROM directory_accounts WHERE id=$1', [
            f.unrelated,
          ])
        ).rows[0].integration_id,
      ).toBe(f.target)
      const journal = (
        await q('SELECT before_state FROM directory_handovers WHERE id=$1', [
          moved.id,
        ])
      ).rows[0].before_state
      expect(JSON.stringify(journal)).not.toContain('synthetic-credential')
      expect(JSON.stringify(journal)).not.toContain('synthetic-hmac')
      expect(JSON.stringify(journal)).not.toContain('password_hash')
      await finishDirectoryHandover(moved.id, moved.digest, f.admin, 'rollback')
      expect(await f.stable()).toEqual(before)
      expect(
        (
          await q(
            'SELECT integration_id FROM directory_accounts WHERE id=ANY($1::uuid[])',
            [f.accounts],
          )
        ).rows.every((r) => r.integration_id === f.source),
      ).toBe(true)
    })

    it('refuses rollback if a third integration has since attached a membership to a cloned department', async () => {
      const f = await fixture(),
        other = await fixture()
      const preview = await previewDirectoryHandover(f.pair, f.admin)
      const moved = await applyDirectoryHandover(
        f.pair,
        preview.digest,
        f.admin,
      )
      const args = [other.unrelated, f.target]
      await q(
        `INSERT INTO directory_account_departments(directory_account_id,directory_department_id)
        SELECT $1,id FROM directory_departments WHERE integration_id=$2 AND external_department_id='2'`,
        args,
      )
      await expect(
        finishDirectoryHandover(moved.id, moved.digest, f.admin, 'rollback'),
      ).rejects.toThrow('still in use')
      expect(
        (
          await q('SELECT state FROM directory_handovers WHERE id=$1', [
            moved.id,
          ])
        ).rows[0].state,
      ).toBe('applied')
      expect(
        (
          await q(
            'SELECT count(*)::int AS n FROM directory_account_departments WHERE directory_account_id=$1',
            [other.unrelated],
          )
        ).rows[0].n,
      ).toBe(1)
      // An explicit cleanup of our synthetic foreign fixture restores normal rollback.
      await q(
        'DELETE FROM directory_account_departments WHERE directory_account_id=$1',
        [other.unrelated],
      )
      await finishDirectoryHandover(moved.id, moved.digest, f.admin, 'rollback')
    })

    it('stores only reversible IDs and timestamps while applied and erases them at finish', async () => {
      const f = await fixture()
      await q(
        `UPDATE directory_accounts SET email='member@example.invalid', mobile='synthetic-phone',
        raw='{"nested":{"private":"synthetic-marker"}}'::jsonb WHERE integration_id=ANY($1::uuid[])`,
        [[f.source, f.target]],
      )
      const preview = await previewDirectoryHandover(f.pair, f.admin)
      const moved = await applyDirectoryHandover(
        f.pair,
        preview.digest,
        f.admin,
      )
      const readJournal = async () =>
        (
          await q('SELECT before_state FROM directory_handovers WHERE id=$1', [
            moved.id,
          ])
        ).rows[0].before_state
      const journal = await readJournal()
      expect(Object.keys(journal).sort()).toEqual([
        'accounts',
        'beforeDigest',
        'targetDepartmentIds',
        'version',
      ])
      expect(journal.beforeDigest).toBe(preview.digest)
      expect(journal.accounts.map((a: { id: string }) => a.id).sort()).toEqual(
        [...f.accounts].sort(),
      )
      for (const account of journal.accounts)
        expect(Object.keys(account).sort()).toEqual(['id', 'updated_at'])
      expect(JSON.stringify(journal)).not.toMatch(
        /example[.]invalid|synthetic-phone|synthetic-marker/,
      )
      await finishDirectoryHandover(moved.id, moved.digest, f.admin, 'finalize')
      const input = { actorId: f.admin, userId: f.users[0], index: 0 }
      expect(
        (
          await transaction((c) =>
            applyRecycleMove(c, { ...input, retentionDays: 30 }),
          )
        ).ok,
      ).toBe(true)
      expect(
        (
          await transaction((c) =>
            applyRecyclePurge(c, {
              ...input,
              passwordHash: 'synthetic-unusable',
            }),
          )
        ).ok,
      ).toBe(true)
      expect((await transaction((c) => applyRecycleRescrub(c, input))).ok).toBe(
        true,
      )
      expect(await readJournal()).toEqual({})
    })

    it('converts legacy applied journals, erases both terminal states and fences old writers and downgrade', async () => {
      const f = await fixture()
      const { source, target } = f
      const legacy = await transaction((c) => readHandoverSnapshot(c, f.pair))
      const preview = await previewDirectoryHandover(f.pair, f.admin)
      const moved = await applyDirectoryHandover(
        f.pair,
        preview.digest,
        f.admin,
      )
      await migrationDb!.transaction().execute(async (trx) => {
        // Temporary table shadows the real journal only on this connection.
        await sql`CREATE TEMP TABLE directory_handovers (id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
          source_integration_id uuid, target_integration_id uuid, after_digest text, state text NOT NULL, before_state jsonb NOT NULL)
          ON COMMIT DROP`.execute(trx)
        for (const state of ['applied', 'rolled_back', 'finalized']) {
          await sql`INSERT INTO directory_handovers (source_integration_id,target_integration_id,after_digest,state,before_state)
            VALUES(${source}::uuid,${target}::uuid,${moved.digest},${state},${JSON.stringify(legacy)}::jsonb)`.execute(
            trx,
          )
        }
        await sql`SAVEPOINT before_drift`.execute(trx)
        await sql`UPDATE directory_handovers SET after_digest='stale' WHERE state='applied'`.execute(
          trx,
        )
        await expect(minimizeJournals(trx)).rejects.toThrow(
          'retain the legacy journal',
        )
        await sql`ROLLBACK TO SAVEPOINT before_drift`.execute(trx)
        await minimizeJournals(trx)
        await sql`SAVEPOINT mixed_version`.execute(trx)
        await sql`UPDATE directory_handovers SET after_digest='stale' WHERE state='applied'`.execute(trx)
        await expect(minimizeJournals(trx)).rejects.toThrow('retain the legacy journal')
        await sql`ROLLBACK TO SAVEPOINT mixed_version`.execute(trx)
        await minimizeJournals(trx)
        const read = await sql<{
          state: string
          before_state: Record<string, unknown>
        }>`SELECT state,before_state FROM directory_handovers ORDER BY state`.execute(
          trx,
        )
        expect(read.rows[0].before_state).toEqual({
          version: 2,
          beforeDigest: preview.digest,
          accounts: legacy.accounts
            .filter((a) => a.integration_id === source)
            .map(({ id, updated_at }) => ({ id, updated_at })),
          targetDepartmentIds: legacy.departments
            .filter((d) => d.integration_id === target)
            .map((d) => d.id),
        })
        expect(read.rows.slice(1).map((r) => r.before_state)).toEqual([{}, {}])
        await expect(downgradeJournals(trx)).rejects.toThrow('Resolve applied')
        await sql`SAVEPOINT old_writer`.execute(trx)
        await expect(
          sql`UPDATE directory_handovers SET before_state=${JSON.stringify(legacy)}::jsonb WHERE state='applied'`.execute(
            trx,
          ),
        ).rejects.toThrow('directory_handover_private_journal')
        await sql`ROLLBACK TO SAVEPOINT old_writer`.execute(trx)
        for (const patch of [
          { accounts: [{ id: moved.id, updated_at: '2026-11-01T00:00:00Z', raw: { private: 'test' } }] },
          { accounts: [{ id: moved.id, updated_at: 'test@example.invalid' }] },
          { targetDepartmentIds: ['test@example.invalid'] },
        ]) {
          await expect(sql`UPDATE directory_handovers SET before_state=before_state || ${JSON.stringify(patch)}::jsonb WHERE state='applied'`.execute(trx)).rejects.toThrow()
          await sql`ROLLBACK TO SAVEPOINT old_writer`.execute(trx)
        }
        await sql`UPDATE directory_handovers SET state='rolled_back',before_state='{}'::jsonb WHERE state='applied'`.execute(
          trx,
        )
        await downgradeJournals(trx)
      })
    })

    it('both sync directions are frozen after apply; finalize releases only target without enabling it', async () => {
      const f = await fixture(),
        p = await previewDirectoryHandover(f.pair, f.admin),
        m = await applyDirectoryHandover(f.pair, p.digest, f.admin)
      provider.token.mockClear()
      for (const id of [f.source, f.target])
        await expect(syncDirectoryIntegration(id)).rejects.toMatchObject({
          code: 'DIRECTORY_SYNC_FROZEN_BY_TRANSFER',
        })
      expect(provider.token).not.toHaveBeenCalled()
      await finishDirectoryHandover(m.id, m.digest, f.admin, 'finalize')
      await expect(syncDirectoryIntegration(f.source)).rejects.toMatchObject({
        code: 'DIRECTORY_SYNC_FROZEN_BY_TRANSFER',
      })
      expect(
        (
          await q(
            'SELECT sync_enabled FROM directory_integrations WHERE id=ANY($1::uuid[])',
            [[f.source, f.target]],
          )
        ).rows.every((r) => r.sync_enabled === false),
      ).toBe(true)
      await expect(
        finishDirectoryHandover(m.id, m.digest, f.admin, 'rollback'),
      ).rejects.toThrow('not awaiting verification')
    })

    it('new source/target card insertion is blocked during verification and source remains blocked after finalize', async () => {
      const f = await fixture(),
        p = await previewDirectoryHandover(f.pair, f.admin),
        m = await applyDirectoryHandover(f.pair, p.digest, f.admin)
      const card = (integrationId: string) =>
        insertDingTalkApprovalCardDelivery(q, {
          integrationId,
          instanceId: f.tag + '_approval_0_0',
          nodeKey: 'approve',
          entryEpoch: 1,
          recipientUserId: f.users[0],
          recipientDingTalkUserId: 'synthetic',
          deliveryKind: 'work_notice_action_card',
        })
      await expect(card(f.source)).rejects.toThrow('handover blocks')
      await expect(card(f.target)).rejects.toThrow('handover blocks')
      await finishDirectoryHandover(m.id, m.digest, f.admin, 'finalize')
      await expect(card(f.source)).rejects.toThrow('handover blocks')
      expect((await card(f.target)).id).toBeTruthy()
    })

    it('rejects non-admin preview and apply without changing accounts', async () => {
      const f = await fixture()
      await expect(
        previewDirectoryHandover(f.pair, f.users[0]),
      ).rejects.toThrow('administrator')
      await expect(
        applyDirectoryHandover(f.pair, 'bad', f.users[0]),
      ).rejects.toThrow('administrator')
    })

    it.each(['corp', 'org', 'proof', 'sync', 'running', 'governance', 'card'])(
      'fails closed for %s preflight',
      async (kind) => {
        const f = await fixture(),
          before = await f.stable()
        if (kind === 'corp')
          await q('UPDATE directory_integrations SET corp_id=$2 WHERE id=$1', [
            f.target,
            'different',
          ])
        if (kind === 'org')
          await q('UPDATE directory_integrations SET org_id=$2 WHERE id=$1', [
            f.target,
            'other',
          ])
        if (kind === 'proof')
          await q(
            "UPDATE directory_integrations SET config=config-'identityVerification' WHERE id=$1",
            [f.target],
          )
        if (kind === 'sync')
          await q(
            'UPDATE directory_integrations SET sync_enabled=true WHERE id=$1',
            [f.target],
          )
        if (kind === 'running')
          await q(
            "INSERT INTO directory_sync_runs(integration_id,triggered_by,status) VALUES($1,'manual','running')",
            [f.target],
          )
        if (kind === 'governance')
          await q(
            `UPDATE directory_integrations SET config=config||'{"memberGroupSyncMode":"sync_scoped_departments"}' WHERE id=$1`,
            [f.target],
          )
        if (kind === 'card')
          await insertDingTalkApprovalCardDelivery(q, {
            integrationId: f.source,
            instanceId: f.tag + '_approval_0_0',
            nodeKey: 'approve',
            entryEpoch: 1,
            recipientUserId: f.users[0],
            recipientDingTalkUserId: 'synthetic',
            deliveryKind: 'work_notice_action_card',
          })
        await expect(
          previewDirectoryHandover(f.pair, f.admin),
        ).rejects.toThrow()
        expect(await f.stable()).toEqual(before)
      },
    )

    it('stale preview and stale rollback are rejected without undoing new changes', async () => {
      const f = await fixture(),
        p = await previewDirectoryHandover(f.pair, f.admin)
      await q('UPDATE directory_accounts SET name=$2 WHERE id=$1', [
        f.accounts[0],
        'changed',
      ])
      await expect(
        applyDirectoryHandover(f.pair, p.digest, f.admin),
      ).rejects.toThrow('stale')
      const fresh = await previewDirectoryHandover(f.pair, f.admin),
        m = await applyDirectoryHandover(f.pair, fresh.digest, f.admin)
      await q('UPDATE users SET name=$2 WHERE id=$1', [
        f.users[0],
        'new profile',
      ])
      await expect(
        finishDirectoryHandover(m.id, m.digest, f.admin, 'rollback'),
      ).rejects.toThrow('State changed')
      expect(
        (await q('SELECT name FROM users WHERE id=$1', [f.users[0]])).rows[0]
          .name,
      ).toBe('new profile')
    })

    it('late write fault rolls back account moves, department clones and journal atomically', async () => {
      const f = await fixture(),
        p = await previewDirectoryHandover(f.pair, f.admin),
        before = await f.stable()
      const fn = 'syn_fail_' + f.source.replaceAll('-', '')
      await q(
        `CREATE FUNCTION ${fn}() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.id='${f.accounts[0]}'::uuid THEN RAISE EXCEPTION 'synthetic write fault'; END IF; RETURN NEW; END $$`,
      )
      await q(
        `CREATE TRIGGER ${fn} BEFORE UPDATE ON directory_accounts FOR EACH ROW EXECUTE FUNCTION ${fn}()`,
      )
      try {
        await expect(
          applyDirectoryHandover(f.pair, p.digest, f.admin),
        ).rejects.toThrow('synthetic write fault')
      } finally {
        await q(`DROP TRIGGER ${fn} ON directory_accounts`)
        await q(`DROP FUNCTION ${fn}()`)
      }
      expect(await f.stable()).toEqual(before)
      expect((await previewDirectoryHandover(f.pair, f.admin)).digest).toBe(
        p.digest,
      )
      expect(
        (
          await q(
            'SELECT id FROM directory_handovers WHERE source_integration_id=$1',
            [f.source],
          )
        ).rows,
      ).toHaveLength(0)
    })

    it.each(['source', 'target'])(
      'refuses %s department authorization references',
      async (side) => {
        const f = await fixture()
        const dept =
          side === 'source'
            ? f.departments[1]
            : (
                await q(
                  'SELECT id FROM directory_departments WHERE integration_id=$1 LIMIT 1',
                  [f.target],
                )
              ).rows[0].id
        await q(
          `INSERT INTO delegated_role_admin_scopes(admin_user_id,namespace,directory_department_id) VALUES($1,'stock-preparation',$2)`,
          [f.admin, dept],
        )
        await expect(previewDirectoryHandover(f.pair, f.admin)).rejects.toThrow(
          'dependencies',
        )
      },
    )

    it('new target template reference prevents rollback without cascading away the reference', async () => {
      const f = await fixture(),
        p = await previewDirectoryHandover(f.pair, f.admin),
        m = await applyDirectoryHandover(f.pair, p.digest, f.admin)
      const dept = (
        await q(
          "SELECT id FROM directory_departments WHERE integration_id=$1 AND external_department_id='2'",
          [f.target],
        )
      ).rows[0].id
      const template = (
        await q(
          'INSERT INTO delegated_role_scope_templates(name) VALUES($1) RETURNING id',
          [f.tag],
        )
      ).rows[0].id
      await q(
        'INSERT INTO delegated_role_scope_template_departments(template_id,directory_department_id) VALUES($1,$2)',
        [template, dept],
      )
      await expect(
        finishDirectoryHandover(m.id, m.digest, f.admin, 'rollback'),
      ).rejects.toThrow('State changed')
      expect(
        (
          await q(
            'SELECT 1 FROM delegated_role_scope_template_departments WHERE template_id=$1',
            [template],
          )
        ).rows,
      ).toHaveLength(1)
      expect(
        (await q('SELECT 1 FROM directory_departments WHERE id=$1', [dept]))
          .rows,
      ).toHaveLength(1)
    })

    it('refuses canonical approval routing and conflicting same-name department manager metadata', async () => {
      const f = await fixture()
      await q(
        `INSERT INTO org_directory_routing_policy(org_id,purpose,canonical_integration_id) VALUES('default','approval_routing',$1)`,
        [f.source],
      )
      try {
        await expect(previewDirectoryHandover(f.pair, f.admin)).rejects.toThrow(
          'dependencies',
        )
      } finally {
        await q(
          'DELETE FROM org_directory_routing_policy WHERE canonical_integration_id=$1',
          [f.source],
        )
      }
      await q(
        `UPDATE directory_departments SET raw='{"dept_manager_userid_list":["synthetic-manager"]}' WHERE id=$1`,
        [f.departments[0]],
      )
      const p = await previewDirectoryHandover(f.pair, f.admin)
      await expect(
        applyDirectoryHandover(f.pair, p.digest, f.admin),
      ).rejects.toThrow('Target department conflict')
    })

    it('refuses permission writers already in progress instead of approving stale permissions', async () => {
      const f = await fixture(),
        p = await previewDirectoryHandover(f.pair, f.admin),
        writer = await pool!.connect()
      await writer.query('BEGIN')
      try {
        await writer.query(
          'UPDATE role_permissions SET permission_code=permission_code WHERE role_id=$1',
          [f.tag + '_role_0_0'],
        )
        await expect(
          applyDirectoryHandover(f.pair, p.digest, f.admin),
        ).rejects.toMatchObject({ code: '55P03' })
      } finally {
        await writer.query('ROLLBACK')
        writer.release()
      }
      expect((await previewDirectoryHandover(f.pair, f.admin)).digest).toBe(
        p.digest,
      )
    })

    it('an old REPEATABLE READ card writer cannot bypass the committed freeze', async () => {
      const f = await fixture(),
        p = await previewDirectoryHandover(f.pair, f.admin),
        old = await pool!.connect()
      await old.query('BEGIN ISOLATION LEVEL REPEATABLE READ')
      await old.query('SELECT id FROM directory_integrations WHERE id=$1', [
        f.target,
      ])
      try {
        await applyDirectoryHandover(f.pair, p.digest, f.admin)
        await expect(
          old.query(
            `INSERT INTO dingtalk_approval_card_deliveries(instance_id,node_key,recipient_user_id,recipient_dingtalk_user_id,delivery_kind,integration_id,entry_epoch)
        VALUES($1,'approve',$2,'synthetic','work_notice_action_card',$3,1)`,
            [f.tag + '_approval_0_0', f.users[0], f.target],
          ),
        ).rejects.toMatchObject({ code: '55000', constraint: 'directory_handover_card_insert' })
      } finally {
        await old.query('ROLLBACK')
        old.release()
      }
    })

    it.each(['rollback', 'finalize'] as const)(
      'normal mock-provider OAuth login preserves identity and allows %s',
      async (action) => {
        const f = await fixture(),
          p = await previewDirectoryHandover(f.pair, f.admin),
          m = await applyDirectoryHandover(f.pair, p.digest, f.admin)
        provider.config.mockReturnValue({
          clientId: 'synthetic',
          clientSecret: 'synthetic',
          redirectUri: 'https://synthetic.invalid/callback',
          corpId: f.corp,
        })
        provider.exchange.mockResolvedValue({ accessToken: 'synthetic' })
        for (let i = 0; i < 2; i++) {
          provider.user.mockResolvedValue({
            openId: f.tag + '_open_' + i,
            unionId: f.tag + '_union_' + i,
            nick: 'Synthetic',
            avatarUrl: '',
          })
          expect(
            (await exchangeCodeForUser('synthetic-code')).localUserId,
          ).toBe(f.users[i])
        }
        const telemetry = (
          await q(
            'SELECT local_user_id,last_login_at,profile FROM user_external_identities WHERE local_user_id=ANY($1::text[]) ORDER BY local_user_id',
            [f.users],
          )
        ).rows
        expect(telemetry.every((r) => r.last_login_at)).toBe(true)
        await finishDirectoryHandover(m.id, m.digest, f.admin, action)
        expect(
          (
            await q(
              'SELECT local_user_id,last_login_at,profile FROM user_external_identities WHERE local_user_id=ANY($1::text[]) ORDER BY local_user_id',
              [f.users],
            )
          ).rows,
        ).toEqual(telemetry)
        expect(
          ((await f.stable()).todo as { items: unknown[] }[]).map(
            (t) => t.items.length,
          ),
        ).toEqual([5, 4])
      },
    )

    it('two real competing apply transactions have exactly one winner', async () => {
      const f = await fixture(),
        p = await previewDirectoryHandover(f.pair, f.admin)
      const holder = await pool!.connect()
      await holder.query('BEGIN')
      const pid = (await holder.query('SELECT pg_backend_pid() AS pid')).rows[0]
        .pid
      await holder.query('SELECT pg_advisory_xact_lock(hashtext($1))', [
        `directory:source-sync-freeze:${[f.source, f.target].sort()[0]}`,
      ])
      const competing = Promise.allSettled([
        applyDirectoryHandover(f.pair, p.digest, f.admin),
        applyDirectoryHandover(f.pair, p.digest, f.admin),
      ])
      try {
        let waiting = false
        for (let i = 0; i < 100; i++) {
          const n = (
            await q(
              `WITH RECURSIVE blocked AS (
                SELECT pid FROM pg_stat_activity WHERE $1=ANY(pg_blocking_pids(pid))
                UNION
                SELECT a.pid FROM pg_stat_activity a JOIN blocked b ON b.pid=ANY(pg_blocking_pids(a.pid))
              ) SELECT count(*)::int AS n FROM blocked`,
              [pid],
            )
          ).rows[0].n
          if (n === 2) {
            waiting = true
            break
          }
          await new Promise((resolve) => setTimeout(resolve, 20))
        }
        expect(waiting).toBe(true)
      } finally {
        await holder.query('ROLLBACK')
        holder.release()
      }
      const outcomes = await competing
      expect(outcomes.filter((o) => o.status === 'fulfilled')).toHaveLength(1)
      expect(outcomes.filter((o) => o.status === 'rejected')).toHaveLength(1)
    })
  },
)

// D21: the handover's bump of the subject version rows is the one statement of its lock phase that
// waits behind an in-flight admission or access-graph writer. It runs before the table fences, so the
// writer it waits for can still write the tables the handover is about to fence.
db(
  'controlled handover lock order against an in-flight access-graph writer (real database)',
  () => {
    const backendPid = async (client: { query: (sql: string) => Promise<{ rows: Array<Record<string, unknown>> }> }) =>
      Number((await client.query('SELECT pg_backend_pid() AS pid')).rows[0].pid)
    const blockedBy = async (pid: number): Promise<number> => {
      for (let i = 0; i < 300; i++) {
        const rows = (
          await q(
            'SELECT pid FROM pg_stat_activity WHERE $1=ANY(pg_blocking_pids(pid))',
            [pid],
          )
        ).rows
        if (rows.length > 0) return Number(rows[0].pid)
        await new Promise((resolve) => setTimeout(resolve, 10))
      }
      throw new Error('no backend waited on the expected holder')
    }
    const relationLocks = async (pid: number) =>
      (
        await q(
          `SELECT c.relname, l.mode FROM pg_locks l JOIN pg_class c ON c.oid=l.relation
            WHERE l.pid=$1 AND l.locktype='relation' AND l.granted AND c.relkind='r' AND l.mode <> 'AccessShareLock'
            ORDER BY c.relname, l.mode`,
          [pid],
        )
      ).rows
    const early = (name: string) => () => {
      throw new Error(`${name} ended before it queued`)
    }

    it('waits for the writer holding no table fence: the writer writes a fenced table and commits, then the handover applies', async () => {
      const { lockUsersForAccessGraphWrite } = await import('../../src/directory/access-graph-mutex')
      const f = await fixture(),
        before = await f.stable(),
        preview = await previewDirectoryHandover(f.pair, f.admin)
      const writer = await pool!.connect()
      const finished: string[] = []
      let handover: Promise<{ id: string; digest: string }> | undefined
      try {
        await writer.query('BEGIN')
        const writerPid = await backendPid(writer)
        // An ordinary DingTalk login updating an existing identity is here after its lock entry: the
        // subject version row bumped, the users row held, its identity write still to come.
        expect((await lockUsersForAccessGraphWrite(writer, [f.users[0]])).has(f.users[0])).toBe(true)
        handover = applyDirectoryHandover(f.pair, preview.digest, f.admin).finally(() => finished.push('handover'))
        handover.catch(() => undefined)
        const handoverPid = await Promise.race([blockedBy(writerPid), handover.then(early('the handover'))])
        // It waits for the version row holding its own version rows only: no fence on any table.
        expect(await relationLocks(handoverPid)).toEqual([
          { relname: 'subject_authorization_versions', mode: 'RowExclusiveLock' },
        ])
        // The table lock of that identity write (any INSERT, UPDATE or DELETE takes it). Under a
        // SHARE fence it would queue behind the handover, which waits for this transaction, and
        // PostgreSQL would fail one of the two with 40P01.
        await writer.query('LOCK TABLE user_external_identities IN ROW EXCLUSIVE MODE')
        await writer.query('COMMIT')
        finished.push('write')
        const moved = await handover
        expect(finished).toEqual(['write', 'handover'])
        expect(await f.stable()).toEqual(before)
        expect(
          (
            await q(
              'SELECT integration_id FROM directory_accounts WHERE id=ANY($1::uuid[])',
              [f.accounts],
            )
          ).rows.every((r) => r.integration_id === f.target),
        ).toBe(true)
        await finishDirectoryHandover(moved.id, moved.digest, f.admin, 'rollback')
      } finally {
        await writer.query('ROLLBACK').catch(() => undefined)
        writer.release()
        await handover?.catch(() => undefined)
      }
    })

    it('refuses when a user was linked while it waited, instead of fencing a user whose version row it does not hold', async () => {
      const { lockUsersForAccessGraphWrite } = await import('../../src/directory/access-graph-mutex')
      const f = await fixture(),
        preview = await previewDirectoryHandover(f.pair, f.admin)
      const late = `${f.tag}_late`,
        lateAccount = randomUUID()
      const writer = await pool!.connect()
      let handover: Promise<unknown> | undefined
      try {
        await writer.query('BEGIN')
        const writerPid = await backendPid(writer)
        await lockUsersForAccessGraphWrite(writer, [f.users[0]])
        handover = applyDirectoryHandover(f.pair, preview.digest, f.admin)
        handover.catch(() => undefined)
        await Promise.race([blockedBy(writerPid), handover.then(early('the handover'))])
        // Committed while the handover waits: one more local user linked to a source account.
        await q(
          `INSERT INTO users(id,username,name,password_hash,is_active,is_admin) VALUES($1,$1,$1,'synthetic-only',true,false)`,
          [late],
        )
        await q(
          `INSERT INTO directory_accounts(id,integration_id,corp_id,external_user_id,external_key,name) VALUES($1,$2,$3,$4,$4,'Late member')`,
          [lateAccount, f.source, f.corp, late],
        )
        await q(
          `INSERT INTO directory_account_links(directory_account_id,local_user_id,link_status,match_strategy) VALUES($1,$2,'linked','manual_admin')`,
          [lateAccount, late],
        )
        await writer.query('COMMIT')
        await expect(handover).rejects.toMatchObject({
          code: 'DIRECTORY_HANDOVER_CONFLICT',
          message: 'Directory links changed while the handover waited',
        })
        expect(
          (
            await q(
              'SELECT count(*)::int AS n FROM directory_handovers WHERE source_integration_id=$1',
              [f.source],
            )
          ).rows[0].n,
        ).toBe(0)
        expect(
          (
            await q(
              'SELECT integration_id FROM directory_accounts WHERE id=ANY($1::uuid[])',
              [[...f.accounts, lateAccount]],
            )
          ).rows.every((r) => r.integration_id === f.source),
        ).toBe(true)
      } finally {
        await writer.query('ROLLBACK').catch(() => undefined)
        writer.release()
        await handover?.catch(() => undefined)
      }
    })
  },
)
