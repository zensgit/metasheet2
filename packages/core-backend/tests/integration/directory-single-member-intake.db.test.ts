import { randomUUID } from 'node:crypto'
import { describe, expect, it, vi } from 'vitest'
import { listDirectoryIntegrationAccounts, previewDirectorySyncIntegration } from '../../src/directory/directory-sync'
import { resolveDirectoryAdapter } from '../../src/directory/directory-adapter-registry'
import { pool, query } from '../../src/db/pg'
import { claimDingTalkDirectoryMember } from '../../src/directory/single-member-intake'
import { waitForAdvisoryLockWaiterPid } from '../utils/permission-lifecycle-fault'

const provider = vi.hoisted(() => ({ departments: vi.fn(), detail: vi.fn(), page: vi.fn() }))
vi.mock('../../src/directory/adapters/dingtalk-directory-adapter', async (original) => ({
  ...(await original<typeof import('../../src/directory/adapters/dingtalk-directory-adapter')>()),
  fetchAllDepartments: provider.departments,
}))
vi.mock('../../src/integrations/dingtalk/client', async (original) => ({
  ...(await original<typeof import('../../src/integrations/dingtalk/client')>()),
  fetchDingTalkAppAccessToken: async () => 'fixture',
  getDingTalkUserDetail: provider.detail,
  listDingTalkDepartmentUsers: provider.page,
}))

async function fixture(oldMember = true) {
  const source = randomUUID(),
    target = randomUUID(),
    id = randomUUID(),
    other = randomUUID()
  const externalUserId = 'employee',
    corp = `intake-${randomUUID()}`,
    orgId = `intake-org-${id}`,
    union = `U-${id}`
  const actorId = `intake-${randomUUID()}`
  const config = {
    appKey: 'fixture',
    appSecret: 'fixture',
    corpName: 'Company',
    appName: 'Application',
    identityVerification: {
      source: 'admin_console',
      corpId: corp,
      corpName: 'Company',
      appKey: 'fixture',
      appName: 'Application',
      appCorpName: 'Company',
      appCorpId: corp,
      checkedBy: actorId,
      checkedAt: '2026-12-01T00:00:00Z',
    },
  }
  for (const [integrationId, status] of [
    [source, 'paused'],
    [target, 'active'],
  ]) {
    await query(
      `INSERT INTO directory_integrations(id,org_id,name,provider,corp_id,status,config) VALUES($1::uuid,$2,$1::text,'dingtalk',$3,$4,$5)`,
      [integrationId, orgId, corp, status, config],
    )
  }
  for (const [accountId, external, unionId] of [
    ...(oldMember ? [[id, externalUserId, union]] : []),
    [other, 'colleague', `U-${other}`],
  ]) {
    await query(
      `INSERT INTO directory_accounts(id,integration_id,provider,corp_id,external_user_id,union_id,external_key,name,is_active) VALUES($1,$2,'dingtalk',$3,$4,$5,$5,'old',false)`,
      [accountId, source, corp, external, unionId],
    )
    await query(
      "INSERT INTO directory_account_links(directory_account_id,link_status,match_strategy) VALUES ($1,'unmatched','none')",
      [accountId],
    )
  }
  const dept = (id: string, parentId: string | null) => [id, { id, parentId, name: id, order: 0, source: {} }] as const
  provider.departments.mockResolvedValue(new Map([dept('1', null), dept('2', '1'), dept('3', '1')]))
  const member = {
    userId: externalUserId,
    unionId: union,
    name: 'current',
    departmentIds: ['2'],
    source: { active: true },
  }
  provider.detail.mockResolvedValue(member)
  provider.page.mockResolvedValue({
    users: [{ userId: externalUserId, unionId: union }],
    hasMore: false,
    nextCursor: null,
  })
  const claim = (integrationId = target) => claimDingTalkDirectoryMember({ integrationId, orgId, externalUserId, actorId })
  const rows = async () =>
    (
      await query(
        'SELECT id,integration_id,is_active FROM directory_accounts WHERE integration_id=ANY($1::uuid[]) ORDER BY id',
        [[source, target]],
      )
    ).rows
  return { claim, rows, member, id, source, target, other, union, externalUserId, corp, orgId }
}

const db = process.env.DATABASE_URL ? describe : describe.skip
if (process.env.EXPECT_DB === '1') it('requires the database lane', () => expect(process.env.DATABASE_URL).toBeTruthy())
db('DingTalk single member intake', () => {
  it('moves only the chosen historical row and maps its current department, preserving local identity and grant state', async () => {
    const f = await fixture()
    const oldDept = randomUUID()
    await query(
      `INSERT INTO directory_departments(id,integration_id,external_department_id,name,full_path) VALUES($1,$2,'old','old','old')`,
      [oldDept, f.source],
    )
    await query(
      `INSERT INTO directory_account_departments(directory_account_id,directory_department_id) VALUES($1,$2)`,
      [f.id, oldDept],
    )
    expect(await f.claim()).toEqual({ accountId: f.id, status: 'claimed' })
    expect(await f.claim()).toEqual({ accountId: f.id, status: 'already_present' })
    expect(await f.rows()).toEqual(
      expect.arrayContaining([
        { id: f.id, integration_id: f.target, is_active: true },
        { id: f.other, integration_id: f.source, is_active: false },
      ]),
    )
    expect(
      (
        await query(
          'SELECT external_department_id FROM directory_departments WHERE integration_id=$1 ORDER BY external_department_id',
          [f.target],
        )
      ).rows,
    ).toEqual([{ external_department_id: '1' }, { external_department_id: '2' }])
    expect(
      (
        await query(
          `SELECT d.external_department_id,m.is_primary FROM directory_account_departments m JOIN directory_departments d ON d.id=m.directory_department_id WHERE directory_account_id=$1`,
          [f.id],
        )
      ).rows,
    ).toEqual([{ external_department_id: '2', is_primary: true }])
    expect(
      (
        await query(
          'SELECT local_user_id,match_strategy,link_status FROM directory_account_links WHERE directory_account_id=$1',
          [f.id],
        )
      ).rows,
    ).toEqual([{ local_user_id: null, match_strategy: 'none', link_status: 'unmatched' }])
    expect((await query('SELECT open_id FROM directory_accounts WHERE id=$1', [f.id])).rows).toEqual([
      { open_id: null },
    ])
    expect(
      (
        await query(
          "SELECT action FROM audit_logs WHERE resource_id=$1 AND event_type='DIRECTORY_SINGLE_MEMBER_INTAKE'",
          [f.id],
        )
      ).rows,
    ).toEqual([{ action: 'claim' }])
  })
  it('previews current departments and scoped binding evidence without disclosing other local accounts', async () => {
    const f = await fixture()
    const member = { ...f.member, departmentIds: ['2', 'missing', '2'] }
    const departments = await provider.departments()
    departments.get('2').name = 'Visible team'
    const adapter = resolveDirectoryAdapter('dingtalk')
    const dept = vi.spyOn(adapter, 'fetchDepartments').mockResolvedValue(departments)
    const members = vi.spyOn(adapter, 'fetchMembers').mockResolvedValue(new Map([[member.userId, member]]))
    const preview = async (bindingState: string | null, localAccountLabel: string | null = null) => {
      const result = await previewDirectorySyncIntegration(f.target)
      expect(result.sampledNewAccounts).toEqual([])
      expect(result.wouldCreateAccounts).toBe(0)
      expect(result.sampledOwnedAccounts ?? []).toEqual(bindingState === null ? [] : [{
        externalUserId: member.userId, name: member.name, departmentNames: ['Visible team'], bindingState, localAccountLabel,
      }])
    }
    try {
      const local = randomUUID()
      await query("INSERT INTO users(id,name,username,password_hash) VALUES($1,'current',$2,'fixture')", [local, 'member-' + local])
      await query('INSERT INTO user_orgs(user_id,org_id,is_active) VALUES($1,$2,true)', [local, f.orgId])
      await preview('unbound') // the local account has the same display name
      await query(`INSERT INTO directory_account_owner_reviews
        (target_integration_id, source_integration_id, account_id, corp_id, org_id, key_digest, retained_by)
        VALUES ($1, $2, $3, $4, $5, sha256(convert_to($6, 'UTF8')), 'test-admin')`,
        [f.target, f.source, f.id, f.corp, f.orgId, f.union])
      await preview('needs_review')
      await query('DELETE FROM directory_account_owner_reviews WHERE target_integration_id=$1 AND account_id=$2', [f.target, f.id])
      await query("UPDATE directory_account_links SET local_user_id=$1,link_status='linked',match_strategy='manual_admin' WHERE directory_account_id=$2", [local, f.id])
      await preview('linked', 'member-' + local)
      await query('UPDATE user_orgs SET is_active=false WHERE user_id=$1', [local])
      await preview('needs_review')
      await query('UPDATE user_orgs SET is_active=true WHERE user_id=$1', [local])
      await query("UPDATE directory_integrations SET org_id='other-preview-org' WHERE id=$1", [f.source])
      await preview(null)
      await query('UPDATE directory_integrations SET org_id=$1 WHERE id=$2', [f.orgId, f.source])
      await query("UPDATE directory_account_links SET local_user_id=NULL,link_status='unmatched',match_strategy='manual_unbound' WHERE directory_account_id=$1", [f.id])
      await query("INSERT INTO user_external_identities(provider,external_key,local_user_id,corp_id,provider_union_id) VALUES('dingtalk',$1,$2,$3,$4)",
        [f.corp + ':' + f.union, local, f.corp, f.union])
      await preview('manual_unbound')
      await query("UPDATE directory_account_links SET match_strategy='none' WHERE directory_account_id=$1", [f.id])
      await preview('linked', 'member-' + local)
      await query("UPDATE directory_integrations SET corp_id = 'other-preview-corp' WHERE id=$1", [f.source])
      await preview(null)
      await query('UPDATE directory_integrations SET corp_id=$1 WHERE id=$2', [f.corp, f.source])
      await query('UPDATE directory_accounts SET union_id=$1 WHERE id=$2', [f.union, f.other])
      await preview('needs_review')
      await query('UPDATE directory_accounts SET union_id=$1 WHERE id=$2', ['U-' + f.other, f.other])
      // An identity conflict beyond the ten displayed people still invalidates the sampled person's label.
      const tree = new Map([[member.userId, member]])
      for (let i = 1; i <= 10; i++) {
        const userId = 'other-' + i
        tree.set(userId, { ...member, userId, unionId: i === 10 ? member.unionId : 'opaque-' + i })
      }
      members.mockResolvedValueOnce(tree)
      const capped = await previewDirectorySyncIntegration(f.target)
      expect(capped.wouldCreateAccounts).toBe(9)
      expect(capped.sampledNewAccounts).toHaveLength(9)
      expect(capped.sampledOwnedAccounts).toHaveLength(1)
      expect(capped.sampledOwnedAccounts![0]).toMatchObject({ bindingState: 'needs_review', localAccountLabel: null })
      expect(capped.sampledNewAccounts.map(item => item.externalUserId)).not.toContain('other-10')
      // A scope change during the remote pull must not disclose the account from the old org.
      members.mockImplementationOnce(async () => {
        await query("UPDATE directory_integrations SET org_id='moved-preview-org' WHERE id=$1", [f.target])
        return new Map([[member.userId, member]])
      })
      await preview('needs_review')
    } finally {
      dept.mockRestore()
      members.mockRestore()
    }
  })

  it('keeps an exact external ID on page one ahead of same-name or substring matches', async () => {
    const f = await fixture()
    await query("UPDATE directory_accounts SET external_user_id='42',name='Same' WHERE id=$1", [f.id])
    await query("UPDATE directory_accounts SET external_user_id='0425',name='Same' WHERE id=$1", [f.other])
    const extra = randomUUID()
    await query(
      `INSERT INTO directory_accounts(id,integration_id,provider,corp_id,external_user_id,external_key,name,is_active)
       VALUES($1,$2,'dingtalk',$3,'other','extra','42 match',true)`, [extra, f.source, f.corp],
    )
    const page = async (offset: number, search?: string) => {
      const result = await listDirectoryIntegrationAccounts(f.source, { limit: 1, offset }, search)
      expect(result.total).toBe(3)
      return result.items.map(item => item.id)
    }
    expect(await page(0, ' 42 ')).toEqual([f.id])
    expect(await page(1, '42')).toEqual([extra])
    expect(await page(2, '42')).toEqual([f.other])
    expect(await page(0)).toEqual([extra])
    expect(await page(1)).toEqual([f.other])
  })

  it('creates only one directory record for a previously unowned employee', async () => {
    const f = await fixture(false)
    const result = await f.claim()
    expect(result.status).toBe('claimed')
    expect(await f.claim()).toEqual({ accountId: result.accountId, status: 'already_present' })
    expect(
      (
        await query('SELECT local_user_id FROM directory_account_links WHERE directory_account_id=$1', [
          result.accountId,
        ])
      ).rows,
    ).toEqual([])
    expect(await f.rows()).toHaveLength(2)
  })
  it('serializes concurrent first claims to one account and one audit receipt', async () => {
    const f = await fixture(false)
    const results = await Promise.all([f.claim(), f.claim()])
    expect(results.map((r) => r.status).sort()).toEqual(['already_present', 'claimed'])
    expect(results[0].accountId).toBe(results[1].accountId)
    expect(
      (
        await query(
          "SELECT action FROM audit_logs WHERE resource_id=$1 AND event_type='DIRECTORY_SINGLE_MEMBER_INTAKE'",
          [results[0].accountId],
        )
      ).rows,
    ).toEqual([{ action: 'claim' }])
  })
  it('waits for identity maintenance and preserves the old binding decision committed by its holder', async () => {
    const f = await fixture()
    const before = await f.rows()
    const holder = await pool!.connect()
    let claim: ReturnType<typeof f.claim> | undefined
    try {
      await holder.query('BEGIN')
      const { rows } = await holder.query("SELECT pg_backend_pid() AS pid, pg_advisory_xact_lock(hashtext('directory:identity-maintenance'))")
      claim = f.claim()
      void claim.catch(() => {}) // Observe early rejections while inspecting the second connection.
      expect(await waitForAdvisoryLockWaiterPid(rows[0].pid, { timeoutMs: 1800 })).not.toBeNull()
      await holder.query("UPDATE directory_account_links SET match_strategy='manual_unbound' WHERE directory_account_id=$1", [f.id])
      await holder.query('COMMIT')
      await expect(claim).rejects.toThrow('dependencies')
      expect(await f.rows()).toEqual(before)
      expect((await query('SELECT match_strategy FROM directory_account_links WHERE directory_account_id=$1', [f.id])).rows)
        .toEqual([{ match_strategy: 'manual_unbound' }])
    } finally {
      await holder.query('ROLLBACK')
      holder.release()
      await claim?.catch(() => {})
    }
  })
  it.each([
    { instanceStatus: 'pending', recipient: 'employee', blocked: true },
    { instanceStatus: 'approved', recipient: 'employee', blocked: false },
    { instanceStatus: 'pending', recipient: 'colleague', blocked: false },
  ])(
    'preserves $instanceStatus approval for $recipient; blocked=$blocked',
    async ({ instanceStatus, recipient, blocked }) => {
      const f = await fixture()
      const card = randomUUID()
      await query('INSERT INTO approval_instances(id,status) VALUES($1,$2)', [card, instanceStatus])
      await query(
        `INSERT INTO dingtalk_approval_card_deliveries(id,integration_id,instance_id,node_key,recipient_user_id,recipient_dingtalk_user_id,delivery_kind) VALUES($1,$2,$1,'approve','test',$3,'work_notice_action_card')`,
        [card, f.source, recipient],
      )
      const read = async () => (await query('SELECT * FROM dingtalk_approval_card_deliveries WHERE id=$1', [card])).rows
      const before = await read()
      if (blocked) await expect(f.claim()).rejects.toThrow('dependencies')
      else expect(await f.claim()).toEqual({ accountId: f.id, status: 'claimed' })
      expect(await read()).toEqual(before)
    },
  )
  it.each(['target', 'source', 'during-read'] as const)('honors an explicit connection disable at %s', async (when) => {
    const f = await fixture()
    const disable = (id: string) =>
      query('UPDATE directory_integrations SET config = config || \'{"connectionDisabled":true}\'::jsonb WHERE id=$1', [
        id,
      ])
    const before = await f.rows()
    provider.departments.mockClear()
    if (when === 'during-read') {
      provider.page.mockImplementationOnce(async () => {
        await disable(f.target)
        return { users: [{ userId: f.externalUserId }], hasMore: false, nextCursor: null }
      })
    } else {
      await disable(when === 'target' ? f.target : f.source)
    }
    await expect(f.claim()).rejects.toThrow('Connection disabled')
    expect(provider.departments).toHaveBeenCalledTimes(when === 'target' ? 0 : 1)
    expect(await f.rows()).toEqual(before)
    expect((await query('SELECT id FROM directory_departments WHERE integration_id=$1', [f.target])).rows).toEqual([])
    expect(
      (
        await query(
          "SELECT action FROM audit_logs WHERE resource_id=$1 AND event_type='DIRECTORY_SINGLE_MEMBER_INTAKE'",
          [f.id],
        )
      ).rows,
    ).toEqual([])
  })
  it.each([
    'org',
    'corp',
    'active',
    'allowed-source',
    'manual-unbound',
    'pending-owner-review',
    'retained-owner-review',
    'ambiguous',
    'union',
    'hidden',
    'retired',
    'local-identity',
    'pending-link',
    'verified-target',
    'inactive-dept',
    'during-read',
  ] as const)('refuses %s and rolls back every member and department write', async (reason) => {
    const f = await fixture()
    if (reason === 'org')
      await query("UPDATE directory_integrations SET org_id='other-fixture' WHERE id=$1", [f.source])
    if (reason === 'corp')
      await query("UPDATE directory_integrations SET corp_id='other-fixture' WHERE id=$1", [f.source])
    if (reason === 'active') await query('UPDATE directory_accounts SET is_active=true WHERE id=$1', [f.id])
    if (reason === 'allowed-source')
      await query("UPDATE directory_integrations SET status='active' WHERE id=$1", [f.source])
    if (reason === 'manual-unbound')
      await query("UPDATE directory_account_links SET match_strategy='manual_unbound' WHERE directory_account_id=$1", [
        f.id,
      ])
    if (reason === 'pending-owner-review' || reason === 'retained-owner-review') {
      await query(`INSERT INTO directory_account_owner_reviews
        (target_integration_id, source_integration_id, account_id, corp_id, org_id, key_digest, retained_by)
        VALUES ($1, $2, $3, $4, $5, sha256(convert_to($6, 'UTF8')), $7)`,
        [f.target, f.source, f.id, f.corp, f.orgId, f.union, reason === 'retained-owner-review' ? 'test-admin' : null])
    }
    if (reason === 'pending-link')
      await query("UPDATE directory_account_links SET link_status='pending' WHERE directory_account_id=$1", [f.id])
    if (reason === 'ambiguous') await query('UPDATE directory_accounts SET union_id=$1 WHERE id=$2', [f.union, f.other])
    if (reason === 'union') provider.detail.mockResolvedValue({ ...f.member, unionId: 'another-person' })
    if (reason === 'retired') provider.detail.mockResolvedValue({ ...f.member, source: { active: false } })
    if (reason === 'hidden') provider.page.mockResolvedValue({ users: [], hasMore: false, nextCursor: null })
    if (reason === 'verified-target')
      await query("UPDATE directory_integrations SET config=config-'identityVerification' WHERE id=$1", [f.target])
    if (reason === 'during-read')
      provider.page.mockImplementationOnce(async () => {
        await query("UPDATE directory_integrations SET name='updated' WHERE id=$1", [f.target])
        return { users: [{ userId: f.externalUserId }], hasMore: false, nextCursor: null }
      })
    if (reason === 'local-identity') {
      const local = randomUUID()
      await query("INSERT INTO users(id,name,password_hash) VALUES($1,'existing','fixture')", [local])
      await query(
        `INSERT INTO user_external_identities(provider,external_key,local_user_id,corp_id,provider_union_id,bound_by) VALUES('dingtalk',$1,$2,$3,$4,$2)`,
        [`${f.corp}:${f.union}`, local, f.corp, f.union],
      )
    }
    if (reason === 'inactive-dept')
      await query(
        "INSERT INTO directory_departments(integration_id,external_department_id,name,full_path,is_active) VALUES($1,'1','root','root',false)",
        [f.target],
      )
    const before = await f.rows()
    await expect(f.claim(reason === 'retained-owner-review' ? f.target.toUpperCase() : f.target)).rejects.toThrow()
    expect(await f.rows()).toEqual(before)
    expect(
      (await query('SELECT count(*)::int AS n FROM directory_departments WHERE integration_id=$1', [f.target])).rows,
    ).toEqual([{ n: reason === 'inactive-dept' ? 1 : 0 }])
    expect(
      (
        await query(
          "SELECT action FROM audit_logs WHERE resource_id=$1 AND event_type='DIRECTORY_SINGLE_MEMBER_INTAKE'",
          [f.id],
        )
      ).rows,
    ).toEqual([])
  })
})
