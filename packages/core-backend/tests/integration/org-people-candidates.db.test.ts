import { randomUUID } from 'node:crypto'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { createMultiOrgFixture, type ActorKey, type MultiOrgFixture, type Reply } from '../helpers/multi-org-fixture'

const strict = vi.hoisted(() => ({ value: true }))
vi.mock('../../src/org/multi-org-mode', async (original) => ({
  ...await original<typeof import('../../src/org/multi-org-mode')>(),
  isMultiOrgStrict: () => strict.value,
  isRequestStrict: () => strict.value,
}))

vi.mock('../../src/integrations/dingtalk/client', async (original) => {
  const actual = await original<typeof import('../../src/integrations/dingtalk/client')>()
  const { fakeDingTalkClient } = await import('../org-isolation/entry-points/fake-dingtalk')
  return { ...actual, ...fakeDingTalkClient(() => new actual.DingTalkBusinessError('Not an issued code', null)) }
})

const url = process.env.DATABASE_URL
if (!url && process.env.EXPECT_DB === '1') throw new Error('DATABASE_URL is required when EXPECT_DB=1')
const suite = url ? describe : describe.skip

async function compatibility(check: () => Promise<void>): Promise<void> {
  strict.value = false
  try {
    await check()
  } finally {
    strict.value = true
  }
}

suite('People and member groups offered to the session organization', () => {
  let fx: MultiOrgFixture
  const groupA = randomUUID()
  const groupB = randomUUID()
  const person = randomUUID()
  const restricted = randomUUID()
  const stale = randomUUID()

  async function get(actor: ActorKey, path: string): Promise<Reply> {
    const reply = await fx.call(actor, 'GET', path)
    expect(reply.status, path + ' ' + reply.text.slice(0, 300)).toBe(200)
    return reply
  }

  beforeAll(async () => {
    fx = await createMultiOrgFixture(url!)
    const { aMember, bMember } = fx.users
    // A name that a search finds in both organizations.
    await fx.db.query("UPDATE users SET name = 'member_' || id WHERE id = ANY($1::text[])", [[aMember, bMember]])
    await fx.db.query('INSERT INTO user_orgs (user_id, org_id, is_active) VALUES ($1, $2, false)', [aMember, fx.orgs.b])
    await fx.db.query(`INSERT INTO platform_member_groups (id, name, org_id)
      VALUES ($1, $2, $3), ($4, $5, $6)`, [groupA, fx.objects.a.marker, fx.orgs.a, groupB, fx.objects.b.marker, fx.orgs.b])
    // Old links in both directions must neither add to a count nor qualify a person for a restricted field.
    await fx.db.query(`INSERT INTO platform_member_group_members (group_id, user_id)
      VALUES ($1, $3), ($2, $4), ($1, $4), ($2, $3)`, [groupA, groupB, aMember, bMember])
    await fx.db.query(`INSERT INTO meta_fields (id, sheet_id, name, type, property, "order")
      VALUES ($1, $4, 'Person', 'person', '{}', 1), ($2, $4, 'Reviewers', 'person', $5, 2),
             ($3, $4, 'Former group', 'person', $6, 3)`, [
      person, restricted, stale, fx.objects.b.ids.sheet,
      JSON.stringify({ restrictToMemberGroupIds: [groupB] }), JSON.stringify({ restrictToMemberGroupIds: [groupA] }),
    ])
  }, 600_000)

  afterAll(async () => { await fx?.close() }, 120_000)

  it.each(['permission-candidates', 'form-share-candidates'])('filters users and groups before paging %s', async (route) => {
    for (const actor of ['bMember', 'bAdmin'] as const) {
      const search = async (q: string) => (await get(actor,
        `/api/multitable/sheets/${fx.objects.b.ids.sheet}/${route}?limit=1&q=${encodeURIComponent(q)}`)).data.data
      for (const id of [fx.users.aMember, groupA]) {
        expect(await search(id)).toMatchObject({ items: [], total: 0 })
        await compatibility(async () => {
          expect(await search(id)).toMatchObject({ items: [{ subjectId: id }], total: 1 })
        })
      }
      const local = await search('member_')
      expect(local).toMatchObject({ items: [{ subjectId: fx.users.bMember }], total: 1 })
      if (route === 'form-share-candidates') expect(local.hasMore).toBe(false)
      expect(await search(groupB)).toMatchObject({ items: [{ subjectId: groupB, subtitle: '1 member' }], total: 1 })
      await compatibility(async () => {
        expect(await search(groupB)).toMatchObject({ items: [{ subjectId: groupB, subtitle: '2 members' }] })
      })
    }
  })

  it.each(['bMember', 'bAdmin'] as const)('limits person field search, exact matches and restricted browsing for %s', async (actor) => {
    const { aMember, bMember } = fx.users
    const directory = async (field: string, query = '') => (await get(actor,
      `/api/multitable/sheets/${fx.objects.b.ids.sheet}/person-fields/${field}/directory${query}`)).data.data
    for (const query of [`?q=${aMember}`, `?match=exact&q=${aMember}`, `?match=exact&q=${aMember}@s2a.test`]) {
      expect(await directory(person, query)).toMatchObject({ items: [], total: 0, hasMore: false })
      await compatibility(async () => {
        expect(await directory(person, query)).toMatchObject({ items: [{ userId: aMember }], total: 1 })
      })
    }
    expect(await directory(person, `?match=exact&q=${bMember}@s2a.test`)).toMatchObject({ items: [{ userId: bMember }] })
    expect(await directory(restricted)).toMatchObject({ items: [{ userId: bMember }], total: 1, hasMore: false })
    expect(await directory(stale)).toMatchObject({ items: [], total: 0, hasMore: false })
    await compatibility(async () => { expect((await directory(stale)).total).toBe(2) })
  })

  it('still displays a stored person after membership ends', async () => {
    const { record, sheet } = fx.objects.b.ids
    await fx.db.query('UPDATE meta_records SET data = data || $2::jsonb WHERE id = $1', [
      record, JSON.stringify({ [person]: [fx.users.aMember] }),
    ])
    await fx.db.query("UPDATE users SET name = 'Former colleague' WHERE id = $1", [fx.users.aMember])
    try {
      const reply = await get('bMember', `/api/multitable/records/${record}?sheetId=${sheet}`)
      expect(reply.data.data.personSummaries[person]).toEqual([{ id: fx.users.aMember, display: 'Former colleague' }])
    } finally {
      await fx.db.query("UPDATE users SET name = 'member_' || id WHERE id = $1", [fx.users.aMember])
    }
  })

  it('filters legacy People rows before the grid, cursor, link picker and summary counts', async () => {
    const { sheet, base } = fx.objects.b.ids
    const prepare = () => fx.call('bMember', 'POST', '/api/multitable/person-fields/prepare', { body: { sheetId: sheet } })
    // Simulate a directory populated before the organization changed.
    await compatibility(async () => { expect((await prepare()).status).toBe(200) })
    const prepared = await prepare()
    expect(prepared.status, prepared.text).toBe(200)
    const people = prepared.data.data.targetSheet.id
    const link = randomUUID()
    await fx.db.query(`INSERT INTO meta_fields (id, sheet_id, type, name, property, "order")
      VALUES ($1, $2, 'link', 'Legacy person', $3, 4)`, [link, sheet, JSON.stringify(prepared.data.data.fieldProperty)])
    const paths = [
      `/api/multitable/records?sheetId=${people}`, `/api/multitable/view?sheetId=${people}`,
      `/api/multitable/records-summary?sheetId=${people}`, `/api/multitable/fields/${link}/link-options?limit=50`,
      `/api/multitable/people-search?baseId=${base}&limit=20`,
    ]
    for (const path of paths) {
      for (const actor of ['bMember', 'bAdmin'] as const) {
        const reply = await get(actor, path)
        expect.soft(reply.text, path).not.toContain(fx.users.aMember)
        expect.soft(reply.text, path).toContain(fx.users.bMember)
        if (reply.data.data.page) expect.soft(reply.data.data.page, path).toMatchObject({ total: 6, hasMore: false })
      }
      await compatibility(async () => { expect.soft((await get('bAdmin', path)).text, path).toContain(fx.users.aMember) })
    }
  })

  describe('the People sheet of a large organization', () => {
    const members = 1_001
    type Query = (text: string, params?: unknown[]) => Promise<{ rows: any[] }>
    /** Everything happens in one transaction that is not kept: other cases count the members of this organization. */
    async function inBigOrganization(check: (
      query: Query, sync: () => Promise<Array<{ recordId: string }>>, sheetId: string, reads: Array<{ text: string; rows: number }>,
    ) => Promise<void>) {
      const { syncOrganizationPeople } = await import('../../src/multitable/people-sheet-sync')
      const client = await fx.db.connect()
      try {
        await client.query('BEGIN')
        const reads: Array<{ text: string; rows: number }> = []
        const query: Query = async (text, params) => {
          const result = await client.query(text, params)
          reads.push({ text, rows: result.rows.length })
          return result
        }
        const sheetId = randomUUID()
        await query("INSERT INTO meta_sheets (id, base_id, name) VALUES ($1, $2, 'People')", [sheetId, fx.objects.b.ids.base])
        await query(`INSERT INTO users (id, username, email, name, password_hash, role, is_admin, is_active, activation_status)
          SELECT id, id, id || '@s2a.test', id, 'x', 'user', false, true, 'activated'
            FROM (SELECT 'bulk_' || lpad(n::text, 4, '0') AS id FROM generate_series(1, $1::int) n) bulk`, [members])
        await query("INSERT INTO user_orgs (user_id, org_id, is_active) SELECT id, $1, true FROM users WHERE id LIKE 'bulk%'", [fx.orgs.b])
        await check(query, () => syncOrganizationPeople(query, {
          orgId: fx.orgs.b, sheetId, userIdFieldId: 'uid', nameFieldId: 'name', retiredFieldIds: ['email'],
        }), sheetId, reads)
      } finally {
        await client.query('ROLLBACK')
        client.release()
      }
    }
    const bulk = `SELECT id, data, version FROM meta_records WHERE sheet_id = $1 AND data ->> 'uid' LIKE 'bulk%' ORDER BY data ->> 'uid', id`

    it('has each member once, and nobody of another organization', async () => {
      await inBigOrganization(async (query, sync, sheetId) => {
        expect(await sync()).toEqual([])
        const { rows } = await query(bulk, [sheetId])
        expect(rows.map(row => row.data.uid)).toEqual(Array.from({ length: members }, (_, i) => `bulk_${String(i + 1).padStart(4, '0')}`))
        const others = await query("SELECT data ->> 'uid' AS id FROM meta_records WHERE sheet_id = $1 AND data ->> 'uid' NOT LIKE 'bulk%'", [sheetId])
        const ids = others.rows.map(row => row.id)
        expect(ids).toContain(fx.users.bMember)
        expect(ids).not.toContain(fx.users.aMember)
        expect(new Set(ids).size).toBe(ids.length)
      })
    })

    it('rewrites every stale row of a member once, wherever in the batches, and then nothing', async () => {
      await inBigOrganization(async (query, sync, sheetId) => {
        await sync()
        // The last batch: a second row of one member, both with the old address; data stored as a string; a new name.
        await query(`UPDATE meta_records SET data = data || '{"email": "old@s2a.test", "kept": 1}' WHERE sheet_id = $1 AND data ->> 'uid' = 'bulk_1001'`, [sheetId])
        await query(`INSERT INTO meta_records (id, sheet_id, data, version) VALUES ('people-second', $1, '{"uid": "bulk_1001", "name": "Old", "kept": 2}', 4)`, [sheetId])
        await query(`UPDATE meta_records SET data = to_jsonb('{"uid": "bulk_1000", "name": "Old"}'::text) WHERE sheet_id = $1 AND data ->> 'uid' = 'bulk_1000'`, [sheetId])
        await query("UPDATE users SET name = '  ' WHERE id = 'bulk_0001'")
        await query("UPDATE users SET name = 'New name' WHERE id = 'bulk_0002'")
        const rewritten = await sync()
        // Without a name the id is shown, which is what stood there: that row is not stale.
        expect(rewritten).toHaveLength(4)
        expect(rewritten.map(row => row.recordId)).toContain('people-second')
        const { rows } = await query(bulk, [sheetId])
        expect(rows).toHaveLength(members + 1)
        expect(rows.filter(row => row.data.uid === 'bulk_1001').map(row => row.data).sort((a, b) => a.kept - b.kept)).toEqual([
          { uid: 'bulk_1001', name: 'bulk_1001', kept: 1 }, { uid: 'bulk_1001', name: 'bulk_1001', kept: 2 },
        ])
        expect(rows.find(row => row.data.uid === 'bulk_1000')?.data).toEqual({ uid: 'bulk_1000', name: 'bulk_1000' })
        expect(rows.find(row => row.data.uid === 'bulk_0002')?.data).toEqual({ uid: 'bulk_0002', name: 'New name' })
        expect(await sync()).toEqual([])
        expect((await query(bulk, [sheetId])).rows).toEqual(rows)
      })
    })

    it('decodes the old rows once, five hundred at a time, however many batches of members there are', async () => {
      await inBigOrganization(async (query, sync, sheetId, reads) => {
        // Rows from before: of every member, of people who left, and one that holds no person at all.
        await query(`INSERT INTO meta_records (id, sheet_id, data, version)
          SELECT 'old-' || id, $1, to_jsonb(jsonb_build_object('uid', id, 'name', CASE WHEN id = 'bulk_0700' THEN 'Old' ELSE id END)::text), 1
            FROM (SELECT id FROM users WHERE id LIKE 'bulk%' UNION ALL SELECT 'left_' || n FROM generate_series(1, 200) n) people`, [sheetId])
        await query("INSERT INTO meta_records (id, sheet_id, data, version) VALUES ('old-text', $1, '\"no object\"', 1)", [sheetId])
        reads.length = 0
        expect((await sync()).map(row => row.recordId)).toEqual(['old-bulk_0700'])
        const old = reads.filter(({ text }) => text.includes("jsonb_typeof(data) <> 'object'")).map(({ rows }) => rows)
        expect(old).toEqual([500, 500, members + 201 - 1000])
        // Nobody got a second row, and the rows of people who left are as they were.
        const { rows } = await query(`SELECT count(*)::int AS all, count(*) FILTER (WHERE id LIKE 'old-%')::int AS old,
          count(*) FILTER (WHERE id LIKE 'old-left%' AND version = 1)::int AS untouched FROM meta_records
          WHERE sheet_id = $1 AND (id LIKE 'old-%' OR data ->> 'uid' LIKE 'bulk%')`, [sheetId])
        expect(rows).toEqual([{ all: members + 201, old: members + 201, untouched: 200 }])
      })
    })

    it('is not left half written when a later batch fails', async () => {
      const sheet = fx.objects.b.ids.sheet
      const prepare = () => fx.call('bAdmin', 'POST', '/api/multitable/person-fields/prepare', { body: { sheetId: sheet } })
      const people = (await prepare()).data.data.targetSheet.id
      const names = async () => (await fx.db.query('SELECT id, data, version FROM meta_records WHERE sheet_id = $1 ORDER BY id', [people])).rows
      const before = await names()
      const { rows: [first] } = await fx.db.query(`SELECT id, name FROM users WHERE id IN (SELECT user_id FROM user_orgs WHERE org_id = $1 AND is_active) ORDER BY id LIMIT 1`, [fx.orgs.b])
      await fx.db.query("UPDATE users SET name = 'Renamed' WHERE id = $1", [first.id])
      // A member of a second batch whose row cannot be written.
      await fx.db.query(`INSERT INTO users (id, username, email, name, password_hash, role, is_admin, is_active, activation_status)
        SELECT id, id, id || '@s2a.test', id, 'x', 'user', false, true, 'activated'
          FROM (SELECT 'zz_bulk_' || lpad(n::text, 4, '0') AS id FROM generate_series(1, 501) n) bulk`)
      await fx.db.query("INSERT INTO user_orgs (user_id, org_id, is_active) SELECT id, $1, true FROM users WHERE id LIKE 'zz\\_bulk%'", [fx.orgs.b])
      await fx.db.query(`CREATE FUNCTION refuse_last() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN IF NEW.data::text LIKE '%zz_bulk_0501%' THEN RAISE EXCEPTION 'refused by the test'; END IF; RETURN NEW; END $$`)
      await fx.db.query('CREATE TRIGGER refuse_last BEFORE INSERT ON meta_records FOR EACH ROW EXECUTE FUNCTION refuse_last()')
      try {
        expect((await prepare()).status).toBe(500)
        expect(await names()).toEqual(before)
      } finally {
        await fx.db.query('DROP TRIGGER refuse_last ON meta_records')
        await fx.db.query('DROP FUNCTION refuse_last()')
        await fx.db.query('UPDATE users SET name = $2 WHERE id = $1', [first.id, first.name])
        await fx.db.query("DELETE FROM user_orgs WHERE user_id LIKE 'zz\\_bulk%'")
        await fx.db.query("DELETE FROM users WHERE id LIKE 'zz\\_bulk%'")
      }
    })
  })

  it('pages the delegation roster in one order where members were created at the same time', async () => {
    const list = async (page: number, pageSize: number): Promise<string[]> =>
      (await get('bAdmin', `/api/admin/role-delegation/users?page=${page}&pageSize=${pageSize}`)).data.data.items.map((item: { id: string }) => item.id)
    const everyone = await list(1, 100)
    const created = (await fx.db.query('SELECT id, created_at FROM users WHERE id = ANY($1::text[])', [everyone])).rows
    try {
      // Written from the last id to the first, so the order of the rows in the table is no help.
      for (const id of [...everyone].sort().reverse()) await fx.db.query("UPDATE users SET created_at = '2026-01-01' WHERE id = $1", [id])
      const sorted = (await fx.db.query('SELECT id FROM users WHERE id = ANY($1::text[]) ORDER BY id', [everyone])).rows.map(row => row.id)
      expect(await list(1, 100)).toEqual(sorted)
      const pages: string[] = []
      for (let page = 1; page <= sorted.length; page += 1) pages.push(...await list(page, 1))
      expect(pages).toEqual(sorted)
    } finally {
      for (const row of created) await fx.db.query('UPDATE users SET created_at = $2 WHERE id = $1', [row.id, row.created_at])
    }
  })

  it.each(['bMember', 'bAdmin'] as const)('limits both comment mention pickers before the extra row for %s', async (actor) => {
    const { aMember, bMember } = fx.users
    const sheet = fx.objects.b.ids.sheet
    const comments = `/api/comments/mention-candidates?spreadsheetId=${sheet}&limit=1`
    const composer = `/api/multitable/${sheet}/mention-candidates?limit=1`
    for (const [path, key] of [[comments, 'id'], [composer, 'userId']] as const) {
      const result = await get(actor, `${path}&q=member_`)
      expect(result.data.data).toMatchObject({ items: [{ [key]: bMember }], hasMore: false })
      expect((await get(actor, `${path}&q=${aMember}`)).data.data.items).toEqual([])
      await compatibility(async () => {
        expect((await get(actor, `${path}&q=${aMember}`)).data.data.items).toMatchObject([{ [key]: aMember }])
      })
    }
    const exact = `${comments}&match=exact-email&q=`
    expect((await get(actor, `${exact}${aMember}@s2a.test`)).data.data).toMatchObject({ items: [], total: 0, hasMore: false })
    expect((await get(actor, `${exact}${bMember}@s2a.test`)).data.data).toMatchObject({ items: [{ id: bMember }], total: 1 })
    await compatibility(async () => {
      expect((await get(actor, `${exact}${aMember}@s2a.test`)).data.data.items).toMatchObject([{ id: aMember }])
    })
  })

  it('keeps labels on the author’s stored mentions after a membership ends', async () => {
    const { sheet, comment } = fx.objects.b.ids
    await fx.db.query('UPDATE meta_comments SET mentions = $1::jsonb WHERE id = $2', [JSON.stringify([fx.users.aMember]), comment])
    const reply = await get('bMember', `/api/comments?spreadsheetId=${sheet}`)
    expect(reply.data.data.items).toContainEqual(expect.objectContaining({
      id: comment, mentionLabels: { [fx.users.aMember]: `member_${fx.users.aMember}` },
    }))
  })

  it.each(['bMember', 'bAdmin'] as const)('scopes author and participant approval directories and exact names for %s', async (actor) => {
    const { aMember, bMember } = fx.users
    for (const path of ['/api/approval-templates/directory/users', '/api/approvals/directory/users']) {
      expect((await get(actor, `${path}?q=${aMember}`)).data.users).toEqual([])
      expect((await get(actor, `${path}?q=member_&limit=1`)).data.users).toMatchObject([{ id: bMember }])
      await compatibility(async () => {
        expect((await get(actor, `${path}?q=${aMember}`)).data.users).toMatchObject([{ id: aMember }])
      })
    }
    for (const action of ['users', 'resolve']) {
      const path = `/api/approvals/directory/${action}?userIds=`
      expect((await get(actor, path + aMember)).data.users).toEqual([])
      expect((await get(actor, `${path}${aMember},${bMember}`)).data.users).toMatchObject([{ id: bMember }])
      await compatibility(async () => {
        expect((await get(actor, path + aMember)).data.users).toMatchObject([{ id: aMember }])
      })
    }
  })

  it('limits approval groups by both binding and owner, and counts only current members', async () => {
    await fx.db.query(`INSERT INTO approval_usable_member_groups (org_id, group_id)
      VALUES ($1, $2), ($3, $4), ($3, $2)`, [fx.orgs.a, groupA, fx.orgs.b, groupB])
    const path = '/api/approval-templates/directory/member-groups?orgId='
    for (const actor of ['bMember', 'bAdmin'] as const) {
      expect((await get(actor, path + fx.orgs.a)).data.groups).toEqual([])
      expect((await get(actor, path + fx.orgs.b)).data.groups).toMatchObject([{ id: groupB, memberCount: 1 }])
      await compatibility(async () => {
        expect((await get(actor, path + fx.orgs.a)).data.groups).toMatchObject([{ id: groupA }])
        expect((await get(actor, path + fx.orgs.b)).data.groups).toContainEqual(expect.objectContaining({ id: groupB, memberCount: 2 }))
      })
    }
    // An old entry lets the other organization use a group of this one. Its list is still not this session's to ask for.
    await fx.db.query('INSERT INTO approval_usable_member_groups (org_id, group_id) VALUES ($1, $2)', [fx.orgs.a, groupB])
    try {
      for (const actor of ['bMember', 'bAdmin'] as const) expect((await get(actor, path + fx.orgs.a)).data.groups).toEqual([])
    } finally {
      await fx.db.query('DELETE FROM approval_usable_member_groups WHERE org_id = $1 AND group_id = $2', [fx.orgs.a, groupB])
    }
  })

  it('constrains both selectors on approval group curation and the list it returns', async () => {
    const path = '/api/approval-templates/directory/member-groups/bind'
    const bind = (orgId: string, groupId: string) => fx.call('bAdmin', 'POST', path, { body: { orgId, groupId } })
    for (const response of [await bind(fx.orgs.a, groupB), await bind(fx.orgs.b, groupA)]) {
      expect(response).toMatchObject({ status: 404, code: 'PLATFORM_MEMBER_GROUP_NOT_FOUND' })
    }
    expect((await bind(fx.orgs.b, groupB)).data.groups).toMatchObject([{ id: groupB, memberCount: 1 }])
    await compatibility(async () => {
      expect((await bind(fx.orgs.a, groupA)).data.groups).toMatchObject([{ id: groupA }])
    })
  })

  it('limits approval mentions to local instances and active members even for old assignments', async () => {
    const { aMember, bMember } = fx.users
    const approval = fx.objects.b.ids.approval
    await fx.db.query(`INSERT INTO approval_assignments (instance_id, assignment_type, assignee_id, node_key, is_active)
      VALUES ($1, 'user', $2, 'approve', false)`, [approval, aMember])
    const path = `/api/approvals/${approval}/comments/mention-candidates`
    for (const actor of ['bMember', 'bAdmin'] as const) {
      expect((await get(actor, `${path}?q=${aMember}`)).data.data.users).toEqual([])
      expect((await get(actor, `${path}?q=member_&limit=1`)).data.data.users).toMatchObject([{ id: bMember }])
      expect((await fx.call(actor, 'GET', `/api/approvals/${fx.objects.a.ids.approval}/comments/mention-candidates`)).status).toBe(404)
      await compatibility(async () => {
        expect((await get(actor, `${path}?q=${aMember}`)).data.data.users).toMatchObject([{ id: aMember }])
      })
    }
  })

  it.each(['/api/admin/users', '/api/auth/users', '/api/admin/role-delegation/users'])(
    'limits the administrator search and total at %s', async (path) => {
      const search = (id: string) => get('bAdmin', `${path}?q=${id}%40s2a.test&pageSize=1`)
      expect((await search(fx.users.aMember)).data.data).toMatchObject({ items: [], total: 0 })
      expect((await search(fx.users.bMember)).data.data).toMatchObject({ items: [{ id: fx.users.bMember }], total: 1 })
      await compatibility(async () => {
        expect((await search(fx.users.aMember)).data.data).toMatchObject({ items: [{ id: fx.users.aMember }], total: 1 })
      })
    },
  )

  it('keeps a colleague whose account is switched off on the administration pages, not in the lists to pick from', async () => {
    const id = fx.targets.users.localAccount
    const admin = async (actor: ActorKey, path: string) => (await get(actor, '/api/admin' + path)).data.data
    const toggle = async (isActive: boolean) => {
      const reply = await fx.call('bAdmin', 'PATCH', `/api/admin/users/${id}/status`, { body: { isActive } })
      expect(reply.status, reply.text).toBe(200)
    }
    const membersPage = process.env.STOCK_PREP_MEMBERS_PAGE_ENABLED
    process.env.STOCK_PREP_MEMBERS_PAGE_ENABLED = 'true'
    await fx.db.query("INSERT INTO user_roles (user_id, role_id) VALUES ($1, 's2a_member'), ($1, 'stock-prep_admin')", [id])
    try {
      await toggle(false)
      for (const path of ['/api/admin/users?listFilter=account-disabled', '/api/admin/users?accountStatus=inactive', `/api/auth/users?q=${id}`,
        `/api/admin/role-delegation/users?q=${id}`]) {
        expect.soft((await get('bAdmin', path)).data.data, path).toMatchObject({ items: [{ id, is_active: false }], total: 1 })
        expect.soft((await get('aAdmin', path)).data.data, path).toMatchObject({ items: [], total: 0 })
      }
      const listed = await admin('bAdmin', `/users?meta=1&q=${id}&page=2&userId=${id}`)
      expect.soft(listed).toMatchObject({ items: [{ id }], total: 1, summary: { total: 1, accountEnabled: 0 }, roleOptions: ['user'], pinUserIncluded: true })
      const members = await admin('bAdmin', '/roles/s2a_member/members?pageSize=100')
      expect.soft(members.items).toContainEqual(expect.objectContaining({ id }))
      const catalog = await admin('bAdmin', '/roles')
      expect.soft(catalog.items.find((role: { id: string }) => role.id === 's2a_member').memberCount).toBe(members.total)
      const { builtInRoles } = (await get('bAdmin', '/api/integration/stock-preparation/members')).data.data
      expect.soft(builtInRoles.find((role: { id: string }) => role.id === 'stock-prep_admin').members)
        .toContainEqual(expect.objectContaining({ userId: id }))
      for (const path of [`users/${id}/access`, `users/${id}/member-admission`, `role-delegation/users/${id}/access`, `role-delegation/users/${id}/scopes`]) {
        expect.soft((await fx.call('bAdmin', 'GET', '/api/admin/' + path)).status, path).toBe(200)
        expect.soft((await fx.call('aAdmin', 'GET', '/api/admin/' + path)).status, path).toBe(404)
      }

      const { sheet } = fx.objects.b.ids
      expect((await get('bAdmin', `/api/approvals/directory/users?q=${id}`)).data.users).toEqual([])
      expect((await get('bAdmin', `/api/multitable/sheets/${sheet}/permission-candidates?q=${id}`)).data.data.items).toEqual([])
      const assign = await fx.call('bAdmin', 'POST', `/api/admin/role-delegation/users/${id}/member-groups/assign`, { body: { groupId: groupB } })
      expect(assign).toMatchObject({ status: 404, code: 'NOT_FOUND' })
      await toggle(true)
      expect(await admin('bAdmin', `/users?q=${id}`)).toMatchObject({ items: [{ id, is_active: true }], total: 1 })
    } finally {
      await fx.db.query('UPDATE users SET is_active = true WHERE id = $1', [id])
      await fx.db.query('DELETE FROM user_roles WHERE user_id = $1', [id])
      if (membersPage === undefined) delete process.env.STOCK_PREP_MEMBERS_PAGE_ENABLED
      else process.env.STOCK_PREP_MEMBERS_PAGE_ENABLED = membersPage
    }
  })

  it('lists deleted accounts to the administrator of their own organization', async () => {
    const id = fx.targets.users.localAccount
    const bin = async (actor: ActorKey, q: string) => (await get(actor, `/api/admin/users/recycle?q=${q}`)).data.data
    await fx.db.query('UPDATE users SET deleted_at = now() WHERE id = $1', [id])
    try {
      for (const q of ['', id]) {
        expect(await bin('bAdmin', q)).toMatchObject({ items: [{ id }], total: 1 })
        expect(await bin('aAdmin', q)).toMatchObject({ items: [], total: 0 })
        await compatibility(async () => {
          expect(await bin('aAdmin', q)).toMatchObject({ items: [{ id }], total: 1 })
        })
      }
    } finally {
      await fx.db.query('UPDATE users SET deleted_at = NULL WHERE id = $1', [id])
    }
  })

  it('offers department and position choices only from active members of the acting organization', async () => {
    const path = '/api/admin/users/profile-options'
    const { aMember, bMember } = fx.users
    const a = fx.objects.a.marker
    const b = fx.objects.b.marker
    const prior = await fx.db.query('SELECT id, department, position FROM users WHERE id = ANY($1::text[])', [[aMember, bMember]])
    const setProfile = (id: string, department: string | null, position: string | null) =>
      fx.db.query('UPDATE users SET department = $2, position = $3 WHERE id = $1', [id, department, position])
    const options = async (actor: ActorKey, suffix = '') => (await get(actor, path + suffix)).data.data
    try {
      await setProfile(aMember, a + '-department', a + '-position')
      await setProfile(bMember, b + '-department', b + '-position')
      expect((await fx.call('aMember', 'GET', path)).status).toBe(403)
      const own = await options('aAdmin', '?orgId=' + fx.orgs.b)
      expect(own.departments).toContain(a + '-department')
      expect(own.positions).toContain(a + '-position')
      expect(own.departments).not.toContain(b + '-department')
      expect(own.positions).not.toContain(b + '-position')
      const other = await options('bAdmin')
      expect(other.departments).toContain(b + '-department')
      expect(other.positions).toContain(b + '-position')
      // The inactive membership of aMember in B must never contribute a suggestion.
      expect(other.departments).not.toContain(a + '-department')
      expect(other.positions).not.toContain(a + '-position')
      await compatibility(async () => {
        const all = await options('aAdmin')
        expect(all.departments).toEqual(expect.arrayContaining([a + '-department', b + '-department']))
        expect(all.positions).toEqual(expect.arrayContaining([a + '-position', b + '-position']))
      })
    } finally {
      for (const row of prior.rows) await setProfile(row.id, row.department, row.position)
    }
  })

  it('lists, resends and revokes only invitations to accounts of the administrator’s own organization', async () => {
    const { issueInviteToken } = await import('../../src/auth/invite-tokens')
    const { recordInvite } = await import('../../src/auth/invite-ledger')
    const invite = async (userId: string): Promise<string> => {
      const email = `${userId}@s2a.test`
      const entry = await recordInvite({ userId, email, productMode: 'platform', inviteToken: issueInviteToken({ userId, email }) })
      return entry!.id
    }
    // An account of A that has not signed in yet.
    const newcomer = randomUUID()
    await fx.db.query(`INSERT INTO users (id, email, name, password_hash) VALUES ($1, $1 || '@s2a.test', 'Newcomer', 'x')`, [newcomer])
    await fx.db.query('INSERT INTO user_orgs (user_id, org_id, is_active) VALUES ($1, $2, true)', [newcomer, fx.orgs.a])
    const foreign = await invite(newcomer)
    const own = await invite(fx.targets.users.localAccount)
    const list = async (actor: ActorKey, query = '') => (await get(actor, '/api/admin/invites' + query)).data.data
    const act = (actor: ActorKey, id: string, action: string) => fx.call(actor, 'POST', `/api/admin/invites/${id}/${action}`)
    const stored = async () => (await fx.db.query('SELECT * FROM user_invites WHERE id = $1', [foreign])).rows[0]
    try {
      expect(await list('bAdmin')).toMatchObject({ items: [{ id: own }], total: 1 })
      for (const query of [`?userId=${newcomer}`, '?q=Newcomer', '?q=Newcomer&status=pending']) {
        expect.soft(await list('bAdmin', query), query).toMatchObject({ items: [], total: 0 })
        expect.soft(await list('aAdmin', query), query).toMatchObject({ items: [{ id: foreign }], total: 1 })
      }
      const before = await stored()
      expect((await fx.call('aMember', 'GET', '/api/admin/invites')).status).toBe(403)
      for (const action of ['resend', 'revoke']) {
        expect.soft((await act('aMember', foreign, action)).status, action).toBe(403)
        const missing = await act('bAdmin', randomUUID(), action)
        expect.soft([missing.status, missing.code], action).toEqual([404, 'INVITE_NOT_FOUND'])
        const refused = await act('bAdmin', foreign, action)
        expect.soft([refused.status, refused.text], action).toEqual([missing.status, missing.text])
        expect.soft((await act('bAdmin', own, action)).status, action).toBe(200)
      }
      // The membership of the account ends between the read and the write of a resend.
      const { poolManager } = await import('../../src/integration/db/connection-pool')
      const pool = poolManager.get()
      const ask = pool.query.bind(pool)
      const leaving = vi.spyOn(pool, 'query').mockImplementation(async (sql, params) => {
        const result = await ask(sql, params)
        if (sql.includes('AS account_onboarded')) await ask('UPDATE user_orgs SET is_active = false WHERE user_id = $1', [newcomer])
        return result
      })
      const late = await act('aAdmin', foreign, 'resend')
      leaving.mockRestore()
      expect([late.status, late.code]).toEqual([409, 'INVITE_RESEND_CONFLICT'])
      expect(await stored()).toEqual(before)
      // A new invitation, which names no id, is for an account of the own roster only.
      const send = (actor: ActorKey, userId: string) => fx.call(actor, 'POST', `/api/admin/users/${userId}/invite`)
      expect((await send('aMember', newcomer)).status).toBe(403)
      const nobody = await send('bAdmin', randomUUID())
      const theirs = await send('bAdmin', newcomer)
      expect([theirs.status, theirs.text]).toEqual([nobody.status, nobody.text])
      expect([nobody.status, nobody.code]).toEqual([404, 'NOT_FOUND'])
      expect(await stored()).toEqual(before)
      await compatibility(async () => {
        expect(await list('bAdmin', `?userId=${newcomer}`)).toMatchObject({ items: [{ id: foreign }], total: 1 })
        for (const action of ['resend', 'revoke']) expect((await act('bAdmin', foreign, action)).status, action).toBe(200)
      })
    } finally {
      await fx.db.query('DELETE FROM user_invites WHERE id = ANY($1)', [[foreign, own]])
      await fx.db.query('DELETE FROM users WHERE id = $1', [newcomer])
    }
  })

  it('names the sender of an invitation only when the sender is on the roster too', async () => {
    const { issueInviteToken } = await import('../../src/auth/invite-tokens')
    const { recordInvite } = await import('../../src/auth/invite-ledger')
    const userId = fx.targets.users.localAccount
    const email = `${userId}@s2a.test`
    const shown = async () => {
      const { items, total } = (await get('bAdmin', `/api/admin/invites?userId=${userId}&pageSize=1`)).data.data
      return [total, items.length, items[0].invited_by_name, items[0].invited_by_email]
    }
    for (const actor of ['aAdmin', 'bAdmin'] as const) {
      const invitedBy = fx.users[actor]
      const named = [1, 1, invitedBy, `${invitedBy}@s2a.test`]
      await recordInvite({ userId, email, productMode: 'platform', invitedBy, inviteToken: issueInviteToken({ userId, email }) })
      try {
        expect.soft(await shown(), actor).toEqual(actor === 'bAdmin' ? named : [1, 1, null, null])
        await compatibility(async () => { expect(await shown()).toEqual(named) })
      } finally {
        await fx.db.query('DELETE FROM user_invites WHERE user_id = $1', [userId])
      }
    }
  })

  it('pages invitations made at the same moment in one order', async () => {
    const { issueInviteToken } = await import('../../src/auth/invite-tokens')
    const { recordInvite } = await import('../../src/auth/invite-ledger')
    const userId = fx.targets.users.localAccount
    const email = `${userId}@s2a.test`
    try {
      const made: string[] = []
      for (let i = 0; i < 6; i++) {
        made.push((await recordInvite({ userId, email, productMode: 'platform', inviteToken: issueInviteToken({ userId, email }) }))!.id)
      }
      await fx.db.query("UPDATE user_invites SET created_at = '2026-01-01T00:00:00Z' WHERE user_id = $1", [userId])
      const seen: string[] = []
      for (let page = 1; page <= made.length; page++) {
        seen.push((await get('bAdmin', `/api/admin/invites?userId=${userId}&pageSize=1&page=${page}`)).data.data.items[0].id)
      }
      expect(seen).toEqual([...made].sort().reverse())
    } finally {
      await fx.db.query('DELETE FROM user_invites WHERE user_id = $1', [userId])
    }
  })

  it('ends a pending invitation when its account moves to another organization, which sends its own', async () => {
    const { issueInviteToken } = await import('../../src/auth/invite-tokens')
    const { recordInvite } = await import('../../src/auth/invite-ledger')
    const newcomer = randomUUID()
    const email = `${newcomer}@s2a.test`
    const invite = async () => {
      const inviteToken = issueInviteToken({ userId: newcomer, email })
      return { inviteToken, id: (await recordInvite({ userId: newcomer, email, productMode: 'platform', inviteToken, invitedBy: fx.users.aAdmin }))!.id }
    }
    const status = async (id: string) => (await fx.db.query('SELECT status FROM user_invites WHERE id = $1', [id])).rows[0].status
    const open = (token: string) => fx.call(null, 'GET', `/api/auth/invite/preview?token=${encodeURIComponent(token)}`)
    const accept = (token: string) => fx.call(null, 'POST', '/api/auth/invite/accept', { body: { token, password: 'Newcomer!Entry2345' } })
    const move = async (orgId: string) => {
      await fx.db.query('UPDATE user_orgs SET is_active = false WHERE user_id = $1', [newcomer])
      const moved = await fx.call('aAdmin', 'POST', `/api/admin/users/${newcomer}/home-org`, { body: { orgId } })
      expect(moved.status, moved.text).toBe(200)
      await fx.db.query(`INSERT INTO user_orgs (user_id, org_id, is_active) VALUES ($1, $2, true)
        ON CONFLICT (user_id, org_id) DO UPDATE SET is_active = true`, [newcomer, orgId])
    }
    await fx.db.query(`INSERT INTO users (id, email, name, password_hash) VALUES ($1, $2, 'Newcomer', 'x')`, [newcomer, email])
    await fx.db.query('INSERT INTO user_orgs (user_id, org_id, is_active) VALUES ($1, $2, true)', [newcomer, fx.orgs.a])
    try {
      const { inviteToken, id } = await invite()
      const accepted = await invite()
      await fx.db.query("UPDATE user_invites SET status = 'accepted' WHERE id = $1", [accepted.id])
      await move(fx.orgs.a)
      expect([await status(id), (await open(inviteToken)).status]).toEqual(['pending', 200])
      await compatibility(async () => {
        await move(fx.orgs.b)
        expect(await status(id)).toBe('pending')
        await move(fx.orgs.a)
      })

      await move(fx.orgs.b)
      expect([await status(id), await status(accepted.id)]).toEqual(['revoked', 'accepted'])
      for (const reply of [await open(inviteToken), await accept(inviteToken)]) expect([reply.status, reply.code]).toEqual([409, 'INVITE_NOT_PENDING'])
      expect((await fx.db.query('SELECT password_hash FROM users WHERE id = $1', [newcomer])).rows).toEqual([{ password_hash: 'x' }])

      await fx.db.query('DELETE FROM user_invites WHERE id = $1', [accepted.id])
      expect((await fx.call('bAdmin', 'POST', `/api/admin/invites/${id}/resend`)).status).toBe(404)
      const again = await fx.call('bAdmin', 'POST', `/api/admin/users/${newcomer}/invite`)
      expect(again.status, again.text).toBe(200)
      expect((await accept(again.data.data.inviteToken)).status).toBe(200)
    } finally {
      await fx.db.query('DELETE FROM user_invites WHERE user_id = $1', [newcomer])
      await fx.db.query('DELETE FROM users WHERE id = $1', [newcomer])
    }
  })

  it('uses the same roster for an off-page pinned profile, summary and role options', async () => {
    const id = fx.users.aMember
    const list = async () => (await get('bAdmin', `/api/admin/users?meta=1&q=${id}&page=2&userId=${id}`)).data.data
    expect(await list()).toMatchObject({ items: [], total: 0, summary: { total: 0 }, roleOptions: [], pinUserIncluded: false })
    await compatibility(async () => {
      expect(await list()).toMatchObject({ items: [{ id }], total: 1, summary: { total: 1 }, roleOptions: ['user'], pinUserIncluded: true })
    })
  })

  it('counts only the role members visible on the roster, including on an empty page', async () => {
    const roster = async (page: number) => (await get('bAdmin', `/api/admin/roles/s2a_member/members?pageSize=2&page=${page}`)).data.data
    const catalog = async () => (await get('bAdmin', '/api/admin/roles')).data.data.items
    expect(await roster(1)).toMatchObject({ total: 2, items: [{ id: fx.users.bMember }, { id: fx.users.bAdmin }] })
    expect(await roster(2)).toMatchObject({ total: 2, items: [] })
    expect(await catalog()).toContainEqual(expect.objectContaining({ id: 's2a_member', memberCount: 2 }))
    await compatibility(async () => {
      const everyone = (await Promise.all([1, 2, 3, 4].map(roster))).flatMap(({ items }) => items)
      expect(everyone).toContainEqual(expect.objectContaining({ id: fx.users.aMember }))
      expect(await catalog()).toContainEqual(expect.objectContaining({ id: 's2a_member', memberCount: 8 }))
    })
  })

  it.each(['users/:id/access', 'users/:id/member-admission', 'role-delegation/users/:id/scopes', 'role-delegation/users/:id/access'])(
    'treats foreign profile ids as missing at /api/admin/%s', async (route) => {
      const read = (id: string) => fx.call('bAdmin', 'GET', '/api/admin/' + route.replace(':id', id))
      const missing = await read('unknown')
      expect(missing.status).toBe(404)
      expect((await read(fx.users.aMember)).data).toEqual(missing.data)
      expect((await read(fx.users.bMember)).status).toBe(200)
      await compatibility(async () => { expect((await read(fx.users.aMember)).status).toBe(200) })
    },
  )

  it('requires the session organization for attendance searches even with another active membership', async () => {
    const search = (scope: string) => fx.call('bAdmin', 'GET', `/api/attendance-admin/users/search?${scope}&q=${fx.users.aMember}`)
    await fx.db.query('INSERT INTO user_orgs (user_id, org_id, is_active) VALUES ($1, $2, true)', [fx.users.bAdmin, fx.orgs.a])
    try {
      const unknown = await search('orgId=unknown')
      expect(unknown.status).toBe(403)
      expect((await search(`orgId=${fx.orgs.a}`)).data).toEqual(unknown.data)
      const invalid = await search('scope=unknown')
      expect(invalid.status).toBe(400)
      expect((await search('scope=global')).data).toEqual(invalid.data)
      await compatibility(async () => {
        expect((await search('scope=global')).data.data).toMatchObject({ items: [{ id: fx.users.aMember }], total: 1 })
      })
    } finally {
      await fx.db.query('DELETE FROM user_orgs WHERE user_id = $1 AND org_id = $2', [fx.users.bAdmin, fx.orgs.a])
    }
  })

  it('checks active membership for attendance search, batch resolution and profile lookup', async () => {
    const { aMember, bMember } = fx.users
    const pending = fx.targets.users.bind
    const path = '/api/attendance-admin/users'
    const search = async (id: string) => (await get('bAdmin', `${path}/search?orgId=${fx.orgs.b}&q=${id}`)).data.data
    const batch = (scope: object) => fx.call('bAdmin', 'POST', path + '/batch/resolve', {
      body: { ...scope, userIds: [aMember, bMember, pending] },
    })
    const profile = (id: string) => fx.call('bAdmin', 'GET', `${path}/${id}/access?orgId=${fx.orgs.b}`)
    await fx.db.query("UPDATE users SET activation_status = 'pending_activation' WHERE id = $1", [pending])
    try {
      expect(await search(aMember)).toMatchObject({ total: 0, items: [] })
      expect(await search(bMember)).toMatchObject({ total: 1, items: [{ id: bMember }] })
      expect(await search(pending)).toMatchObject({ total: 0, items: [] })
      expect((await batch({ orgId: fx.orgs.b })).data.data).toMatchObject({
        found: 1, missingUserIds: [aMember, pending], items: [{ id: bMember }],
      })
      expect((await batch({ scope: 'global' })).status).toBe(400)
      expect((await profile(aMember)).status).toBe(404)
      expect((await profile(pending)).status).toBe(404)
      expect((await profile(bMember)).status).toBe(200)
      await compatibility(async () => {
        expect((await batch({ scope: 'global' })).data.data.found).toBe(3)
        expect((await profile(pending)).status).toBe(200)
      })
    } finally {
      await fx.db.query("UPDATE users SET activation_status = 'activated' WHERE id = $1", [pending])
    }
  })

  it('limits people reached through a delegated department and the directory profiles on their admission page', async () => {
    const [first, second] = fx.targets.directoryAccounts
    const local = fx.users.aMember
    const foreign = fx.targets.users.localAccount
    const dept = randomUUID()
    await fx.db.query(`INSERT INTO directory_departments (id, integration_id, provider, external_department_id, name)
      VALUES ($1, $2, 'dingtalk', 'delegated', 'Delegated')`, [dept, fx.objects.a.ids.integration])
    await fx.db.query(`INSERT INTO delegated_role_admin_scopes (admin_user_id, namespace, directory_department_id)
      VALUES ($1, 'stock-prep', $2)`, [fx.users.delegate, dept])
    await fx.db.query(`INSERT INTO directory_account_departments (directory_account_id, directory_department_id)
      VALUES ($1, $3), ($2, $3)`, [first, second, dept])
    await fx.db.query(`INSERT INTO directory_account_links (directory_account_id, local_user_id, link_status, match_strategy)
      VALUES ($1, $3, 'linked', 'manual'), ($2, $4, 'linked', 'manual')`, [first, second, local, foreign])
    const path = '/api/admin/role-delegation/users'
    const search = async (id: string) => (await get('delegate', `${path}?q=${id}`)).data.data
    const memberships = async () => (await get('bAdmin', `/api/admin/users/${foreign}/member-admission`)).data.data.directoryMemberships
    try {
      expect(await search(local)).toMatchObject({ total: 1, items: [{ id: local }] })
      expect(await search(foreign)).toMatchObject({ total: 0, items: [] })
      expect(await fx.call('delegate', 'GET', `${path}/${foreign}/access`)).toMatchObject({
        status: 404, code: 'NOT_FOUND',
      })
      expect(await memberships()).toEqual([])
      await compatibility(async () => {
        expect(await search(foreign)).toMatchObject({ total: 1, items: [{ id: foreign }] })
        expect(await memberships()).toMatchObject([{ directoryAccountId: second }])
      })
    } finally {
      await fx.db.query('DELETE FROM directory_account_links WHERE directory_account_id IN ($1, $2)', [first, second])
      await fx.db.query('DELETE FROM directory_account_departments WHERE directory_department_id = $1', [dept])
      await fx.db.query('DELETE FROM delegated_role_admin_scopes WHERE directory_department_id = $1', [dept])
      await fx.db.query('DELETE FROM directory_departments WHERE id = $1', [dept])
    }
  })

  it('limits the stock-preparation role roster before counting members outside a delegated scope', async () => {
    const saved = process.env.STOCK_PREP_MEMBERS_PAGE_ENABLED
    process.env.STOCK_PREP_MEMBERS_PAGE_ENABLED = 'true'
    try {
      await fx.db.query(`INSERT INTO user_roles (user_id, role_id) VALUES ($1, 'stock-prep_admin') ON CONFLICT DO NOTHING`, [fx.targets.users.delegated])
      const read = async () => {
        const reply = await get('bAdmin', '/api/integration/stock-preparation/members')
        return reply.data.data.builtInRoles.find((role: { id: string }) => role.id === 'stock-prep_admin')
      }
      const role = await read()
      expect(role.members.map((member: { userId: string }) => member.userId)).toEqual([fx.targets.users.delegated])
      expect(role.outOfScopeMemberCount).toBe(0)
      await compatibility(async () => {
        expect((await read()).members).toContainEqual(expect.objectContaining({ userId: fx.users.delegate }))
      })
    } finally {
      if (saved === undefined) delete process.env.STOCK_PREP_MEMBERS_PAGE_ENABLED
      else process.env.STOCK_PREP_MEMBERS_PAGE_ENABLED = saved
    }
  })

  it.each(['bMember', 'bAdmin'] as const)('reports only local automation recipients to %s', async (actor) => {
    const read = async () => {
      const reply = await fx.call(actor, 'POST', `/api/multitable/sheets/${fx.objects.b.ids.sheet}/automations/dingtalk-person-recipient-status`, {
        body: { userIds: [fx.users.aMember, fx.users.bMember, 'missing'] },
      })
      expect(reply.status, reply.text).toBe(200)
      return reply.data.data.items
    }
    const items = await read()
    expect(items[0]).toEqual({ ...items[2], userId: fx.users.aMember })
    expect(items[1]).toMatchObject({ userId: fx.users.bMember, exists: true, active: true })
    await compatibility(async () => {
      expect((await read())[0]).toMatchObject({ userId: fx.users.aMember, exists: true, active: true })
    })
  })

  it('uses the session organization when a department picker has several linked integrations', async () => {
    for (const key of ['b', 'a'] as const) {
      const { ids, marker } = fx.objects[key]
      await fx.db.query(`INSERT INTO directory_departments (integration_id, external_department_id, name)
        VALUES ($1, $2, $2)`, [ids.integration, marker])
      for (const actor of ['bMember', 'bAdmin'] as const) {
        await fx.db.query(`WITH account AS (
          INSERT INTO directory_accounts (integration_id, provider, corp_id, external_user_id, external_key, name, updated_at)
          SELECT id, provider, corp_id, $2, $2, $2, $3::timestamptz FROM directory_integrations WHERE id = $1 RETURNING id
        ) INSERT INTO directory_account_links (directory_account_id, local_user_id, link_status, match_strategy)
          SELECT id, $4, 'linked', 'manual' FROM account`, [ids.integration, `${marker}-${actor}`, key === 'a' ? '2026-02-01' : '2026-01-01', fx.users[actor]])
      }
    }
    const path = '/api/approvals/directory/departments'
    for (const actor of ['bMember', 'bAdmin'] as const) {
      expect((await get(actor, path)).data.departments).toMatchObject([{ name: fx.objects.b.marker }])
      await compatibility(async () => {
        expect((await get(actor, path)).data.departments).toMatchObject([{ name: fx.objects.a.marker }])
      })
    }
  })

  it('resolves names in approval previews only for local users', async () => {
    const key = `${fx.objects.b.marker}-preview`
    const create = await fx.call('bMember', 'POST', '/api/approval-templates', { body: {
      key, name: key, formSchema: { fields: [{ id: 'reason', type: 'text', label: 'Reason' }] },
      approvalGraph: {
        nodes: [
          { key: 'start', type: 'start', config: {} },
          { key: 'chosen', type: 'approval', config: {
            assigneeSources: [{ kind: 'requester_choice', mode: 'single', scope: { type: 'company' } }], approvalMode: 'single',
          } },
          { key: 'end', type: 'end', config: {} },
        ],
        edges: [{ key: 'e1', source: 'start', target: 'chosen' }, { key: 'e2', source: 'chosen', target: 'end' }],
      },
    } })
    expect(create.status, create.text).toBe(201)
    const templateId = create.data.id
    const published = await fx.call('bMember', 'POST', `/api/approval-templates/${templateId}/publish`, { body: { policy: { allowRevoke: true } } })
    expect(published.status, published.text).toBe(200)
    const foreign = fx.users.delegate
    const local = fx.targets.users.bind
    await fx.db.query(`UPDATE users SET name = 'Label ' || id WHERE id = ANY($1::text[])`, [[foreign, local]])
    try {
      for (const actor of ['bMember', 'bAdmin'] as const) {
        for (const author of [true, false]) {
          const preview = (id: string) => author
            ? fx.call(actor, 'POST', `/api/approval-templates/${templateId}/route-preview`, { body: { sampleFormData: {}, sampleRequesterChoices: { chosen: [id] } } })
            : fx.call(actor, 'POST', '/api/approvals/preview', { body: { templateId, formData: {}, requesterChoices: { chosen: [id] } } })
          const shown = async (id: string) => {
            const reply = await preview(id)
            expect(reply.status, reply.text).toBe(200)
            return reply.data.route[0].assignees[0].name
          }
          const [refused, unknown] = [await preview(foreign), await preview(randomUUID())]
          expect([refused.status, refused.code]).toEqual([422, 'PRINCIPAL_NOT_IN_ORG'])
          expect(refused.text).toBe(unknown.text)
          expect(await shown(local)).toBe(`Label ${local}`)
          await compatibility(async () => {
            expect(await shown(foreign)).toBe(`Label ${foreign}`)
          })
        }
      }
    } finally {
      await fx.db.query('UPDATE users SET name = id WHERE id = ANY($1::text[])', [[foreign, local]])
    }
  })
})
