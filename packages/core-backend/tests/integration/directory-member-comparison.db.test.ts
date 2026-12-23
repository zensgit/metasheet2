import { randomUUID } from 'node:crypto'
import { afterEach, describe, expect, it, vi } from 'vitest'
import * as db from '../../src/db/pg'
import { query } from '../../src/db/pg'
import { resolveDirectoryAdapter } from '../../src/directory/directory-adapter-registry'
import {
  applyDirectoryMemberBatch,
  parseMemberBatch,
  readDirectoryMemberComparison,
} from '../../src/directory/member-comparison'
import type { DirectoryMemberRecord } from '../../src/directory/directory-adapter'

async function fixture(count = 1) {
  const target = randomUUID(),
    old = randomUUID(),
    local = randomUUID(),
    actor = randomUUID()
  const org = 'org-' + target,
    corp = 'corp-' + target
  const app = {
    appKey: 'test',
    appSecret: 'fixture',
    rootDepartmentId: '1',
    corpName: 'Test Corp',
    appName: 'Test App',
    identityVerification: {
      source: 'admin_console',
      corpId: corp,
      corpName: 'Test Corp',
      appKey: 'test',
      appName: 'Test App',
      appCorpName: 'Test Corp',
      appCorpId: corp,
      checkedBy: actor,
      checkedAt: '2026-12-01T00:00:00Z',
    },
  }
  for (const [id, status] of [
    [target, 'active'],
    [old, 'paused'],
  ])
    await query(
      "INSERT INTO directory_integrations(id,org_id,name,provider,corp_id,status,config,last_success_at) VALUES($1::uuid,$2,$1::text,'dingtalk',$3,$4,$5,now())",
      [id, org, corp, status, app],
    )
  await query(
    "INSERT INTO directory_integrations(id,org_id,name,provider,corp_id,status,config) VALUES($1,$2,'local','local','local:'||$2,'active','{}')",
    [local, org],
  )
  const rd = randomUUID(),
    ld = randomUUID()
  for (const [id, integration, provider, external, name] of [
    [rd, target, 'dingtalk', 'A', '钉钉甲'],
    [ld, local, 'local', '1', '本地甲'],
  ]) {
    await query(
      'INSERT INTO directory_departments(id,integration_id,provider,external_department_id,external_parent_department_id,name,full_path) VALUES($1,$2,$3,$4,$5,$6,$6)',
      [id, integration, provider, external, provider === 'local' ? null : '1', name],
    )
  }
  await query(
    "INSERT INTO directory_department_bindings(org_id,local_integration_id,local_department_id,remote_integration_id,remote_department_id,local_provider,remote_provider) VALUES($1,$2,$3,$4,$5,'local','dingtalk')",
    [org, local, ld, target, rd],
  )
  const adapter = resolveDirectoryAdapter('dingtalk')
  vi.spyOn(adapter, 'fetchDepartments').mockResolvedValue(
    new Map(
      ['1', 'A', 'B'].map((id) => [id, { id, parentId: id === '1' ? null : '1', name: id, order: 0, source: {} }]),
    ),
  )
  const people = new Map<string, DirectoryMemberRecord>()
  for (let i = 0; i < count; i++) {
    const id = 'p-' + String(i).padStart(3, '0')
    people.set(id, {
      userId: id,
      unionId: 'u-' + target + '-' + id,
      openId: 'o-' + target + '-' + id,
      name: '同名成员',
      departmentIds: i % 2 === 0 ? ['A', 'B', 'forbidden'] : ['A'],
      source: {},
    })
  }
  vi.spyOn(adapter, 'fetchMembers').mockImplementation(async () => people)
  const seedAccount = async (index: number, integration = target, state?: 'unbound' | 'conflict') => {
    const m = [...people.values()][index],
      id = randomUUID()
    await query(
      "INSERT INTO directory_accounts(id,integration_id,provider,corp_id,external_user_id,union_id,open_id,external_key,name,is_active) VALUES($1,$2,'dingtalk',$3,$4,$5,$6,$5,$7,$8)",
      [id, integration, corp, m.userId, m.unionId, m.openId, m.name, integration === target],
    )
    if (state)
      await query(
        'INSERT INTO directory_account_links(directory_account_id,link_status,match_strategy) VALUES($1,$2,$3)',
        [id, state === 'unbound' ? 'unmatched' : 'pending', state === 'unbound' ? 'manual_unbound' : 'ambiguous'],
      )
    return id
  }
  const read = () => readDirectoryMemberComparison(target, org)
  const apply = (action: 'grant' | 'create', members: { externalUserId: string; selectionKey: string }[]) =>
    applyDirectoryMemberBatch(target, org, actor, {
      action,
      members: members.map(({ externalUserId, selectionKey }) => ({ externalUserId, selectionKey })),
    })
  return { target, org, actor, corp, old, people, seedAccount, read, apply }
}

afterEach(() => vi.restoreAllMocks())
if (process.env.EXPECT_DB === '1')
  it('requires a real postgres database', () => expect(process.env.DATABASE_URL).toBeTruthy())
describe.skipIf(!process.env.DATABASE_URL)('department member comparison and reviewed batch intake', () => {
  it('compares every visible member once and distinguishes mirror scope, local department, holds and duplicate contact identities', async () => {
    const f = await fixture(27)
    await f.seedAccount(0)
    await f.seedAccount(1, f.old, 'unbound')
    await f.seedAccount(2, f.target, 'unbound')
    await f.seedAccount(3, f.target, 'conflict')
    f.people.get('p-024')!.email = 'collision@example.invalid'
    f.people.get('p-025')!.email = 'Collision@example.invalid'
    const report = await f.read()
    expect(report.rootDepartmentId).toBe('1')
    expect(report.lastSuccessAt).toBeTruthy()
    expect(report.departments.find((d) => d.id === 'A')?.localDepartment).toBe('本地甲')
    expect(report.departments.find((d) => d.id === 'B')?.localDepartment).toBe(null)
    expect(report.members).toHaveLength(27)
    expect(report.members.filter((m) => m.synced)).toHaveLength(3)
    expect(report.members.filter((m) => m.action === 'create')).toHaveLength(22)
    expect(report.members.filter((m) => m.category === 'conflict')).toHaveLength(3)
    expect(report.members[0]).toMatchObject({ linked: false, grantEnabled: false, departmentIds: ['A', 'B'] })
    expect(report.members[1]).toMatchObject({
      category: 'historical',
      action: null,
      reason: '目录账号归属旧连接，管理员已明确解绑',
    })
    expect(report.members[2]).toMatchObject({ category: 'manual_unbound', action: null })
    expect((await f.apply('create', report.members.slice(1, 4))).items.map((i) => i.status)).toEqual([
      'skipped',
      'skipped',
      'skipped',
    ])
    expect((await query('SELECT count(*)::int AS n FROM user_orgs WHERE org_id=$1', [f.org])).rows[0].n).toBe(0)
    await expect(readDirectoryMemberComparison(f.target, 'other-tenant')).rejects.toThrow('not found')
  })
  it('creates and links exactly the confirmed users, leaves grant off, and grants only on a separate explicit selection', async () => {
    const f = await fixture(7)
    await f.seedAccount(0)
    const preview = await f.read(),
      selected = [preview.members[0], preview.members[6]]
    const create = await f.apply('create', selected)
    expect(create.items).toMatchObject([{ status: 'changed' }, { status: 'changed' }])
    expect((await f.apply('create', selected)).items.map((i) => i.status)).toEqual(['already_done', 'already_done'])
    let latest = await f.read()
    expect(latest.members.filter((m) => m.linked)).toHaveLength(2)
    expect(latest.members.filter((m) => m.grantEnabled)).toHaveLength(0)
    expect(latest.members[6]).toMatchObject({ category: 'bound_pending', action: 'grant', grantEnabled: false })
    const grant = [latest.members[6]]
    expect((await f.apply('grant', grant)).items[0].status).toBe('changed')
    expect((await f.apply('grant', grant)).items[0].status).toBe('already_done')
    latest = await f.read()
    expect(latest.members.filter((m) => m.grantEnabled).map((m) => m.externalUserId)).toEqual(['p-006'])
    expect((await query('SELECT count(*)::int AS n FROM user_orgs WHERE org_id=$1', [f.org])).rows[0].n).toBe(2)
  })
  it('rejects replaced stable identities, removed scope, a new old-owner claim, forged keys and implicit grants', async () => {
    const f = await fixture(4),
      before = await f.read()
    f.people.get('p-000')!.unionId += '-changed'
    await f.seedAccount(2, f.old)
    f.people.delete('p-001')
    before.members[3].selectionKey = '0'.repeat(64)
    expect((await f.apply('create', before.members)).items.map((i) => i.status)).toEqual(Array(4).fill('skipped'))
    const members = [{ externalUserId: 'id', selectionKey: '0'.repeat(64) }]
    for (const body of [
      { members },
      { action: 'grant', members: [...members, ...members] },
      { action: 'create', members, enableDingTalkGrant: true },
    ])
      expect(() => parseMemberBatch(body)).toThrow()
  })
  it('remains idempotent when reviewers submit the same creation concurrently', async () => {
    const f = await fixture()
    await f.seedAccount(0)
    const { members } = await f.read()
    await Promise.all([f.apply('create', members), f.apply('create', members)])
    expect((await f.apply('create', members)).items[0].status).toBe('already_done')
    expect((await query('SELECT count(*)::int AS n FROM user_orgs WHERE org_id=$1', [f.org])).rows[0].n).toBe(1)
    expect((await f.read()).members[0].grantEnabled).toBe(false)
  })
  it('honors a transition to strict grants, including a prior confirmed legacy selection', async () => {
    const f = await fixture()
    expect((await f.apply('create', (await f.read()).members)).items[0].status).toBe('changed')
    const selected = (await f.read()).members
    expect(selected[0].action).toBe('grant')
    // Scope transitions are deliberately irreversible. Read our fixture through one
    // transaction and roll it back so later ordinary-login suites see their true scope.
    const client = await db.pool!.connect()
    await client.query('BEGIN')
    const read = vi.spyOn(db, 'query').mockImplementation(client.query.bind(client))
    try {
      await query('INSERT INTO directory_connection_login_scope(connection_id,command_id) VALUES($1,$2)', [
        f.target,
        randomUUID(),
      ])
      expect((await f.read()).members[0]).toMatchObject({ linked: true, grantEnabled: false, action: null })
      expect((await f.apply('grant', selected)).items[0].status).toBe('skipped')
      expect(
        (
          await query(
            'SELECT 1 FROM user_external_auth_grants g JOIN user_orgs m ON m.user_id=g.local_user_id WHERE m.org_id=$1 AND g.enabled',
            [f.org],
          )
        ).rows,
      ).toHaveLength(0)
    } finally {
      read.mockRestore()
      await client.query('ROLLBACK')
      client.release()
    }
  })
  it('allows browsing provider scope before verification and keeps local details and mutations unavailable', async () => {
    const f = await fixture()
    const selection = (await f.read()).members
    expect((await f.apply('create', selection)).items[0].status).toBe('changed')
    await query("UPDATE directory_integrations SET config=config-'identityVerification' WHERE id=$1", [f.target])
    const report = await f.read()
    expect(report.verified).toBe(false)
    expect(report.members[0]).toMatchObject({
      name: '同名成员',
      category: 'conflict',
      action: null,
      localAccount: null,
    })
    expect(report.departments.every((d) => d.localDepartment === null)).toBe(true)
    await expect(f.apply('grant', selection)).rejects.toThrow('Confirm the active application')
  })
  it('shows a new pending account as linked before activation, without exposing credentials or granting login', async () => {
    vi.stubEnv('DIRECTORY_PENDING_ACTIVATION_ENABLED', 'true')
    try {
      const f = await fixture()
      const before = (await f.read()).members
      expect((await f.apply('create', before)).items[0].status).toBe('changed')
      expect((await f.read()).members[0]).toMatchObject({
        linked: true,
        category: 'bound_pending',
        reason: '本地账号待激活',
        action: null,
        grantEnabled: false,
      })
      expect((await f.apply('create', before)).items[0].status).toBe('already_done')
    } finally {
      vi.unstubAllEnvs()
    }
  })
  it('holds a linked local user when another DingTalk directory account also claims that holder', async () => {
    const f = await fixture(2)
    const before = (await f.read()).members
    expect((await f.apply('create', [before[0]])).items[0].status).toBe('changed')
    const grant = (await f.read()).members[0]
    const oldAccount = await f.seedAccount(1, f.old)
    await query(
      `INSERT INTO directory_account_links(directory_account_id,local_user_id,link_status,match_strategy)
      SELECT $1,l.local_user_id,'linked','manual_admin' FROM directory_account_links l
      JOIN directory_accounts a ON a.id=l.directory_account_id WHERE a.integration_id=$2 AND a.external_user_id=$3`,
      [oldAccount, f.target, grant.externalUserId],
    )
    expect((await f.read()).members[0]).toMatchObject({ category: 'conflict', action: null })
    expect((await f.apply('grant', [grant])).items[0].status).toBe('skipped')
  })
  it('keeps the link without grant when a directory member has no confirmed openId, and refuses a changed connection', async () => {
    const f = await fixture()
    f.people.get('p-000')!.openId = undefined
    const before = await f.read()
    expect((await f.apply('create', before.members)).items[0].status).toBe('changed')
    expect((await f.read()).members[0]).toMatchObject({
      category: 'bound_pending',
      linked: true,
      grantEnabled: false,
      action: null,
    })
    expect((await f.apply('grant', (await f.read()).members)).items[0].status).toBe('skipped')
    await query(
      "UPDATE directory_integrations SET config=jsonb_set(config,'{connectionDisabled}','true') WHERE id=$1",
      [f.target],
    )
    await expect(f.apply('create', before.members)).rejects.toThrow('Confirm the active application')
  })
})
