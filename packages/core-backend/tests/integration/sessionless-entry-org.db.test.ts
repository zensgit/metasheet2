import { createHash, randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { request as httpRequest } from 'node:http'
import { Client } from 'pg'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { createMultiOrgFixture, type ActorKey, type MultiOrgFixture } from '../helpers/multi-org-fixture'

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

const sqlDigest = (sql: string) => createHash('sha256').update(sql).digest('hex').slice(0, 16)

describe.skipIf(!url)('organization of an entry without a session', () => {
  let fx: MultiOrgFixture

  beforeAll(async () => {
    fx = await createMultiOrgFixture(url!)
  }, 600_000)

  afterAll(async () => {
    vi.restoreAllMocks()
    await fx?.close()
  }, 120_000)

  async function withSuspended(orgId: string, work: () => Promise<void>) {
    await fx.db.query("UPDATE orgs SET status = 'suspended' WHERE org_id = $1", [orgId])
    try {
      await work()
    } finally {
      await fx.db.query("UPDATE orgs SET status = 'active' WHERE org_id = $1", [orgId])
    }
  }

  async function compatibility<T>(work: () => Promise<T>) {
    const { getRequestContext } = await import('../../src/context/request-context')
    const statements: string[] = []
    const send = Client.prototype.query as (...args: unknown[]) => unknown
    vi.stubEnv('MULTI_ORG_ENABLED', 'false')
    const spy = vi.spyOn(Client.prototype, 'query').mockImplementation(function (this: Client, ...args: unknown[]) {
      const sql = typeof args[0] === 'string' ? args[0] : (args[0] as { text: string }).text
      // The server's timers use the same pools; their statements do not belong to the request.
      if (getRequestContext()) statements.push(sql.replace(/\s+/g, ' ').trim())
      return send.apply(this, args)
    } as never)
    try {
      return { result: await work(), statements }
    } finally {
      spy.mockRestore()
      vi.unstubAllEnvs()
    }
  }

  it('reports enabled public forms and usable tokens per organization and counts tokens without one', async () => {
    const { readReadiness } = await import('../../src/org/readiness')
    const client = await fx.db.connect()
    try {
      await client.query('BEGIN')
      const report = async () => (await readReadiness((sql, params) => client.query(sql, params))).sessionlessEntries
      const before = await report()
      expect(before).toBeDefined()
      const { view, apiToken } = fx.objects.b.ids
      await client.query(`UPDATE meta_views SET config = jsonb_set(coalesce(config, '{}'::jsonb), '{publicForm}',
        '{"enabled":true,"publicToken":"shared"}'::jsonb) WHERE id = $1`, [view])
      const enabled = await report()
      const index = (await client.query('SELECT org_id FROM orgs ORDER BY org_id')).rows.findIndex(row => row.org_id === fx.orgs.b)
      const local = enabled!.byOrganization[index]!
      expect(local.configuredPublicForms).toBe(1)
      expect(local.usableTokens).toBeGreaterThan(0)
      // The count is of configured links: an expired one is still counted.
      await client.query(`UPDATE meta_views SET config = jsonb_set(config, '{publicForm,expiresAt}', '"2000-01-01T00:00:00Z"') WHERE id = $1`, [view])
      expect((await report())!.byOrganization[index]!.configuredPublicForms).toBe(1)
      await client.query(`UPDATE meta_views SET config = config #- '{publicForm,expiresAt}' WHERE id = $1`, [view])
      for (const column of ["revoked = true", "expires_at = now() - interval '1 day'", 'sheet_ids = ARRAY[$2::text]', 'base_ids = ARRAY[$2::text]', 'org_id = NULL']) {
        await client.query('SAVEPOINT token')
        const params = column.includes('$2') ? [apiToken, column.startsWith('sheet') ? fx.objects.a.ids.sheet : fx.objects.a.ids.base] : [apiToken]
        await client.query(`UPDATE multitable_api_tokens SET ${column} WHERE id = $1`, params)
        expect(await report()).toEqual({
          byOrganization: enabled!.byOrganization.map((row, i) => i === index ? { configuredPublicForms: 1, usableTokens: local.usableTokens - 1 } : row),
          tokensWithoutOrganization: enabled!.tokensWithoutOrganization + Number(column === 'org_id = NULL'),
        })
        await client.query('ROLLBACK TO SAVEPOINT token')
      }
      for (const change of [
        'UPDATE user_orgs SET is_active = false WHERE user_id = (SELECT created_by FROM multitable_api_tokens WHERE id = $1)',
        "UPDATE orgs SET status = 'suspended' WHERE org_id = (SELECT org_id FROM multitable_api_tokens WHERE id = $1)",
      ]) {
        await client.query('SAVEPOINT owner')
        await client.query(change, [apiToken])
        expect.soft((await report())!.byOrganization[index]!.usableTokens, change).toBeLessThan(local.usableTokens)
        await client.query('ROLLBACK TO SAVEPOINT owner')
      }
      for (const change of [
        "UPDATE meta_views SET config = jsonb_set(config, '{publicForm,enabled}', 'false') WHERE id = $1",
        `UPDATE meta_views SET config = jsonb_set(config, '{publicForm,publicToken}', '" "') WHERE id = $1`,
        'UPDATE meta_sheets s SET deleted_at = now() FROM meta_views v WHERE v.id = $1 AND s.id = v.sheet_id',
        'UPDATE meta_bases b SET deleted_at = now() FROM meta_sheets s, meta_views v WHERE v.id = $1 AND s.id = v.sheet_id AND b.id = s.base_id',
      ]) {
        await client.query('SAVEPOINT form')
        await client.query(change, [view])
        expect.soft((await report())!.byOrganization[index], change).toEqual({ configuredPublicForms: 0, usableTokens: local.usableTokens })
        await client.query('ROLLBACK TO SAVEPOINT form')
      }
      await client.query(`UPDATE meta_views SET config = config #- '{publicForm}' WHERE id = $1`, [view])
      expect((await report())!.byOrganization[index]).toEqual({ configuredPublicForms: 0, usableTokens: local.usableTokens })
      // On a database whose tokens have no organization column yet the section is left out instead of failing.
      const { readSessionlessEntriesReadiness } = await import('../../src/org/readiness')
      await client.query('ALTER TABLE multitable_api_tokens RENAME COLUMN org_id TO org_id_before')
      expect(await readSessionlessEntriesReadiness((sql, params) => client.query(sql, params))).toBeNull()
    } finally {
      await client.query('ROLLBACK')
      client.release()
    }
  })

  /** The record history of one record, with the organization of the sheet it is filed under. */
  const historyOf = async (recordId: string) => (await fx.db.query(`SELECT r.action, r.actor_id, b.org_id
    FROM meta_record_revisions r JOIN meta_sheets s ON s.id = r.sheet_id JOIN meta_bases b ON b.id = s.base_id
    WHERE r.record_id = $1 ORDER BY r.version`, [recordId])).rows
  const auditRows = async () => (await fx.db.query(`SELECT 'audit_logs' AS log, id::text AS id, org_id FROM audit_logs
    UNION ALL SELECT 'operation_audit_logs', id::text, org_id FROM operation_audit_logs`)).rows
  /** Rows of the two audit logs that appeared after `before` and name another organization than `orgId`, or none. */
  const auditedElsewhere = async (before: Array<{ log: string; id: string }>, orgId: string) => {
    const known = new Set(before.map(row => row.log + row.id))
    return (await auditRows()).filter(row => !known.has(row.log + row.id) && row.org_id !== orgId)
  }

  it('leaves a token of a disabled account out of the usable ones, also when the account holds the administrator role', async () => {
    const { readReadiness } = await import('../../src/org/readiness')
    const client = await fx.db.connect()
    try {
      await client.query('BEGIN')
      const { apiToken } = fx.objects.a.ids
      const index = (await client.query('SELECT org_id FROM orgs ORDER BY org_id')).rows.findIndex(row => row.org_id === fx.orgs.a)
      const usable = async () =>
        (await readReadiness((sql, params) => client.query(sql, params))).sessionlessEntries!.byOrganization[index]!.usableTokens
      const creator = (await client.query('SELECT created_by FROM multitable_api_tokens WHERE id = $1', [apiToken])).rows[0].created_by
      const before = await usable()
      const theirs = (await client.query('SELECT count(*)::int AS n FROM multitable_api_tokens WHERE created_by = $1 AND NOT revoked',
        [creator])).rows[0].n as number
      expect(theirs).toBeGreaterThan(0)
      // The administrator role alone changes nothing: the account stays a member and its tokens count.
      await client.query(`INSERT INTO user_roles (user_id, role_id) VALUES ($1, 'admin') ON CONFLICT DO NOTHING`, [creator])
      expect(await usable()).toBe(before)
      await client.query(`UPDATE users SET role = 'disabled' WHERE id = $1`, [creator])
      expect((await client.query('SELECT is_active FROM users WHERE id = $1', [creator])).rows).toEqual([{ is_active: true }])
      expect(await usable()).toBe(before - theirs)
    } finally {
      await client.query('ROLLBACK')
      client.release()
    }
  })

  it('counts a token as usable only for an organization that the token may act for', async () => {
    const { readReadiness } = await import('../../src/org/readiness')
    const { apiToken, apiTokenSecret } = fx.objects.a.ids
    const creator = (await fx.db.query('SELECT created_by FROM multitable_api_tokens WHERE id = $1', [apiToken])).rows[0].created_by
    const plain = `entry-${randomUUID()}`
    const padded = ` entry-${randomUUID()} `
    const sheets: Record<string, string> = {}
    for (const orgId of [plain, padded]) {
      await fx.db.query(`INSERT INTO orgs (org_id, origin, created_by) VALUES ($1, 'backfill', 'test')`, [orgId])
      const [base, sheet] = [randomUUID(), randomUUID()]
      await fx.db.query('INSERT INTO meta_bases (id, name, org_id) VALUES ($1, $2, $3)', [base, base, orgId])
      await fx.db.query('INSERT INTO meta_sheets (id, name, base_id) VALUES ($1, $2, $3)', [sheet, sheet, base])
      sheets[orgId] = sheet
    }
    // The creator, their home and the token, as data carried over from before organization ids were checked.
    const move = async (orgId: string) => {
      await fx.db.query('UPDATE user_orgs SET org_id = $2 WHERE user_id = $1', [creator, orgId])
      await fx.db.query('UPDATE user_home_org SET org_id = $2 WHERE user_id = $1', [creator, orgId])
      await fx.db.query('UPDATE multitable_api_tokens SET org_id = $2 WHERE id = $1', [apiToken, orgId])
    }
    const usable = async (orgId: string) => {
      const index = (await fx.db.query('SELECT org_id FROM orgs ORDER BY org_id')).rows.findIndex(row => row.org_id === orgId)
      const report = await readReadiness((sql, params) => fx.db.query(sql, params))
      return report.sessionlessEntries!.byOrganization[index]!.usableTokens
    }
    const read = (orgId: string) => fx.call(null, 'GET', `/api/multitable/fields?sheetId=${sheets[orgId]}`,
      { headers: { authorization: `Bearer ${apiTokenSecret}` } })
    try {
      await move(plain)
      expect(await usable(plain)).toBe(1)
      expect((await read(plain)).status).toBe(200)
      await move(padded)
      expect.soft(await read(padded)).toMatchObject({ status: 401, code: 'INVALID_API_TOKEN' })
      expect(await usable(padded)).toBe(0)
    } finally {
      await move(fx.orgs.a)
      await fx.db.query('DELETE FROM meta_sheets WHERE id = ANY($1::text[])', [Object.values(sheets)])
      await fx.db.query('DELETE FROM meta_bases WHERE org_id = ANY($1::text[])', [[plain, padded]])
      await fx.db.query(`UPDATE orgs SET status = 'suspended' WHERE org_id = ANY($1::text[])`, [[plain, padded]])
    }
  })

  it('answers the same requests in compatibility mode as before, status, headers and body', async () => {
    const root = '/api/multitable'
    const [base, sheet, field, open, shared, publicToken, sharedToken] = Array.from({ length: 7 }, () => randomUUID())
    await fx.db.query('INSERT INTO meta_bases (id, name, org_id) VALUES ($1, $2, $3)', [base, 'Fixed', fx.orgs.a])
    await fx.db.query('INSERT INTO meta_sheets (id, name, base_id) VALUES ($1, $2, $3)', [sheet, 'Fixed', base])
    await fx.db.query('INSERT INTO meta_fields (id, sheet_id, name, type, "order") VALUES ($1, $2, $3, $4, 1)', [field, sheet, 'Title', 'string'])
    const people = [fx.users.aMember, fx.users.bAdmin]
    for (const [view, token, settings] of [[open, publicToken, {}],
      [shared, sharedToken, { accessMode: 'dingtalk', allowedUserIds: [fx.users.aMember] }]] as const) {
      await fx.db.query(`INSERT INTO meta_views (id, sheet_id, name, type, config) VALUES ($1, $2, 'Fixed', 'form', $3)`,
        [view, sheet, { publicForm: { enabled: true, publicToken: token, ...settings } }])
    }
    for (const user of people) {
      await fx.db.query(`INSERT INTO user_external_identities (provider, external_key, local_user_id, corp_id, provider_open_id)
        VALUES ('dingtalk', $1, $2, $3, $4) ON CONFLICT DO NOTHING`, [randomUUID(), user, randomUUID(), randomUUID()])
    }
    const { apiToken, apiTokenSecret } = fx.objects.a.ids
    const owner = (await fx.db.query('SELECT created_by FROM multitable_api_tokens WHERE id = $1', [apiToken])).rows[0].created_by
    const limiters = await import('../../src/middleware/rate-limiter')
    /** Ids that differ between two databases, each by the part it plays. */
    const known: Array<[string, string]> = [
      ...Object.entries(fx.users).map(([name, id]): [string, string] => [id, `<user ${name}>`]),
      [fx.orgs.b, '<org b>'], [base!, '<base>'], [sheet!, '<sheet>'], [field!, '<field>'], [open!, '<form>'], [shared!, '<protected form>'],
      [publicToken!, '<link>'], [sharedToken!, '<protected link>'], [apiToken!, '<token>'],
    ]
    const normalize = (text: string) => known.reduce((done, [id, name]) => done.split(id).join(name), text)
      .replace(/[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}/g, '<uuid>')
      .replace(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:?\d{2})/g, '<time>')
    const OWN_EVERY_TIME = /^(date|etag|connection|keep-alive|x-request-id|x-correlation-id|x-response-time|traceparent)$/
    const answers: Record<string, unknown> = {}
    const ask = async (name: string, actor: ActorKey | null, method: string, route: string, body?: unknown, bearer?: string) => {
      for (const limiter of Object.values(limiters) as Array<{ _memoryStore?: { _map: Map<string, unknown> } }>) {
        limiter?._memoryStore?._map.clear()
      }
      const wire = vi.spyOn(globalThis, 'fetch')
      try {
        const reply = await fx.call(actor, method, route, { body, ...(bearer ? { headers: { authorization: `Bearer ${bearer}` } } : {}) })
        const response = await (wire.mock.results.at(-1)!.value as Promise<Response>)
        const headers = Object.fromEntries([...response.headers]
          .filter(([key]) => !OWN_EVERY_TIME.test(key))
          .map(([key, value]) => [key, /reset|retry-after/.test(key) ? '<n>' : normalize(value)]))
        answers[name] = { status: reply.status, headers, body: normalize(reply.text) }
        return reply
      } finally {
        wire.mockRestore()
      }
    }
    const submit = (name: string, actor: ActorKey | null, view: string, link: string, data: Record<string, unknown>) =>
      ask(name, actor, 'POST', `${root}/views/${view}/submit`, { publicToken: link, data })

    vi.stubEnv('MULTI_ORG_ENABLED', 'false')
    try {
      const sent = await submit('form submitted without a session', null, open!, publicToken!, { [field!]: 'one' })
      await submit('form submitted by an account of another organization', 'bAdmin', open!, publicToken!, { [field!]: 'two' })
      await submit('form submitted with an unknown field', null, open!, publicToken!, { nothing: 'three' })
      await ask('protected form opened without a session', null, 'GET', `${root}/form-context?viewId=${shared}&publicToken=${sharedToken}`)
      await submit('protected form without a session', null, shared!, sharedToken!, { [field!]: 'four' })
      await submit('protected form by a listed account', 'aMember', shared!, sharedToken!, { [field!]: 'five' })
      await submit('protected form by an unlisted account', 'bAdmin', shared!, sharedToken!, { [field!]: 'six' })
      await submit('protected form by an account without a binding', 'bMember', shared!, sharedToken!, { [field!]: 'seven' })
      const record = sent.data?.data?.record?.id as string
      const comment = { spreadsheetId: sheet, rowId: record, content: 'left-by-token' }
      await ask('comment by a token', null, 'POST', '/api/comments', comment, apiTokenSecret)
      await ask('comments read by a token', null, 'GET', `/api/comments?spreadsheetId=${sheet}`, undefined, apiTokenSecret)
      await ask('comment by a token on a record nobody has', null, 'POST', '/api/comments',
        { ...comment, rowId: 'no-such-record' }, apiTokenSecret)
      await fx.db.query('UPDATE multitable_api_tokens SET sheet_ids = $2 WHERE id = $1', [apiToken, ['another-sheet']])
      await ask('comment by a token outside the sheets it lists', null, 'POST', '/api/comments', comment, apiTokenSecret)
      await fx.db.query('UPDATE multitable_api_tokens SET sheet_ids = NULL, created_by = $2 WHERE id = $1', [apiToken, 'no-such-user'])
      await ask('token whose creator is not there', null, 'GET', `/api/comments?spreadsheetId=${sheet}`, undefined, apiTokenSecret)
    } finally {
      vi.unstubAllEnvs()
      await fx.db.query('UPDATE multitable_api_tokens SET sheet_ids = NULL, created_by = $2 WHERE id = $1', [apiToken, owner])
      await fx.db.query('DELETE FROM meta_sheets WHERE id = $1', [sheet])
      await fx.db.query('DELETE FROM meta_bases WHERE id = $1', [base])
    }
    const expected = JSON.parse(readFileSync(new URL('../fixtures/sessionless-entry-compatibility-answers.json', import.meta.url), 'utf8'))
    expect(Object.keys(answers)).toEqual(Object.keys(expected))
    for (const [name, answer] of Object.entries(answers)) expect.soft(answer, name).toEqual(expected[name])
  })

  describe('public forms', () => {
    const root = '/api/multitable'

    beforeEach(async () => {
      const { publicFormContextLimiter, publicFormSubmitLimiter } = await import('../../src/middleware/rate-limiter')
      for (const limiter of [publicFormContextLimiter, publicFormSubmitLimiter]) limiter._memoryStore._map.clear()
    })

    async function share(org: 'a' | 'b', settings: Record<string, unknown> = {}) {
      const { sheet, field } = fx.objects[org].ids
      const view = randomUUID(), publicToken = randomUUID()
      await fx.db.query(`INSERT INTO meta_views (id, sheet_id, name, type, config) VALUES ($1, $2, 'Shared', 'form', $3)`,
        [view, sheet, { publicForm: { enabled: true, publicToken, ...settings } }])
      return {
        view, publicToken,
        context: (actor: ActorKey | null) => fx.call(actor, 'GET', `${root}/form-context?viewId=${view}&publicToken=${publicToken}`),
        submit: (actor: ActorKey | null, data: Record<string, unknown> = {}) => fx.call(actor, 'POST', `${root}/views/${view}/submit`,
          { body: { publicToken, data: { [field!]: view, ...data } } }),
        records: async () => (await fx.db.query('SELECT created_by, modified_by FROM meta_records WHERE sheet_id = $1 AND data ->> $2 = $3',
          [sheet, field, view])).rows,
      }
    }

    it('opens and submits without a session until the form organization is suspended', async () => {
      const form = await share('b')
      expect((await form.context(null)).data.data.sheet.id).toBe(fx.objects.b.ids.sheet)
      const { eventBus } = await import('../../src/integration/events/event-bus')
      const { auditLog } = await import('../../src/audit/audit')
      // An audit row that somebody writes while the submission is served.
      const written: Array<Promise<void>> = []
      const listener = eventBus.subscribe('multitable.form.submitted', () => {
        written.push(auditLog({ actorId: 'form', actorType: 'system', action: 'update', resourceType: 'meta_view', resourceId: form.view }))
      })
      const logged = await auditRows()
      const sent = await form.submit(null)
      expect(sent.status).toBe(200)
      eventBus.unsubscribe(listener)
      await Promise.all(written)
      // What the submission itself writes: the history of the record, filed under the form's sheet, by nobody.
      expect(await historyOf(sent.data.data.record.id)).toEqual([{ action: 'create', actor_id: null, org_id: fx.orgs.b }])
      expect(await auditedElsewhere(logged, fx.orgs.b)).toEqual([])
      expect((await fx.db.query('SELECT org_id, org_attribution FROM audit_logs WHERE resource_id = $1', [form.view])).rows)
        .toEqual([{ org_id: fx.orgs.b, org_attribution: 'org' }])
      await withSuspended(fx.orgs.b, async () => {
        expect.soft((await form.context(null)).status).toBe(404)
        expect.soft((await form.submit(null)).status).toBe(404)
        expect.soft(await form.records()).toEqual([{ created_by: null, modified_by: null }])
      })
    })

    it('keeps the compatibility form response and statements while the organization is suspended', async () => {
      const form = await share('b')
      await withSuspended(fx.orgs.b, async () => {
        const { result, statements } = await compatibility(() => form.context(null))
        expect(result.status).toBe(200)
        expect(result.data.data.sheet.id).toBe(fx.objects.b.ids.sheet)
        expect(statements.map(sqlDigest)).toEqual([
          '128a5df6dbdcd37a', '0d06d5c8c26f81e3', 'adde6be5b8604604', '8b128cc362c7ba73', '8aa2fcde11d64abe',
        ])
      })
    })

    it.each(['bMember', 'bAdmin'] as const)('treats %s as anonymous on another organization’s public form', async actor => {
      const form = await share('a')
      const literal = randomUUID()
      await fx.db.query('UPDATE meta_views SET filter_info = $2 WHERE id = $1',
        [form.view, { conjunction: 'and', conditions: [{ fieldId: fx.objects.a.ids.field, operator: 'is', value: literal }] }])
      const anonymous = await form.context(null)
      expect(anonymous.status).toBe(200)
      expect.soft(anonymous.text).toContain('"operator":"is"')
      expect.soft(anonymous.text).not.toContain(literal)
      expect.soft((await form.context(actor)).data).toEqual(anonymous.data)
      const { eventBus } = await import('../../src/integration/events/event-bus')
      const { sessionAuditOrg } = await import('../../src/audit/audit-org')
      const { tenantContext } = await import('../../src/db/sharding/tenant-context')
      // The organization an audit row written after the submission names (that of the form), and the one a plugin working
      // for the request would be given (none: the visitor's is set aside).
      const organizations: Array<string | null | undefined> = []
      const listener = eventBus.subscribe('multitable.form.submitted', () => {
        organizations.push(sessionAuditOrg(), tenantContext.getTenantId())
      })
      const logged = await auditRows()
      const sent = await form.submit(actor)
      expect.soft(sent.status).toBe(200)
      eventBus.unsubscribe(listener)
      // The stored history names no actor and belongs to the form's organization, whoever was signed in.
      expect.soft(await historyOf(sent.data?.data?.record?.id)).toEqual([{ action: 'create', actor_id: null, org_id: fx.orgs.a }])
      expect.soft(await auditedElsewhere(logged, fx.orgs.a)).toEqual([])
      expect.soft(organizations).toEqual([fx.orgs.a, undefined])
      expect(await form.records()).toEqual([{ created_by: null, modified_by: null }])
    })

    it('requires a local member on a protected form even when the stored list names a foreign administrator', async () => {
      for (const user of [fx.users.aMember, fx.users.bAdmin]) {
        await fx.db.query(`INSERT INTO user_external_identities (provider, external_key, local_user_id, corp_id, provider_open_id)
          VALUES ('dingtalk', $1, $2, $3, $4)`, [randomUUID(), user, randomUUID(), randomUUID()])
      }
      const form = await share('a', { accessMode: 'dingtalk', allowedUserIds: [fx.users.aMember, fx.users.bAdmin] })
      expect((await form.context('aMember')).status).toBe(200)
      expect((await form.submit('aMember')).status).toBe(200)
      const nothing = randomUUID()
      const missing = {
        context: (actor: ActorKey) => fx.call(actor, 'GET', `${root}/form-context?viewId=${nothing}&publicToken=${form.publicToken}`),
        submit: (actor: ActorKey) => fx.call(actor, 'POST', `${root}/views/${nothing}/submit`,
          { body: { publicToken: form.publicToken, data: {} } }),
      }
      for (const way of ['context', 'submit'] as const) {
        expect.soft(await form[way](null)).toMatchObject({ status: 401, code: 'DINGTALK_AUTH_REQUIRED' })
        // An account of another organization, listed or not, is answered as for a form that does not exist.
        for (const actor of ['bAdmin', 'bMember'] as const) {
          const refused = await form[way](actor)
          expect.soft(refused).toMatchObject({ status: 404, code: 'NOT_FOUND' })
          expect.soft(refused).toEqual(await missing[way](actor))
        }
      }
      expect(await form.records()).toEqual([{ created_by: fx.users.aMember, modified_by: fx.users.aMember }])
      // The same person stands in a group of each organization; only the group of the form's own one admits them.
      for (const [org, status] of [[fx.orgs.a, 200], [fx.orgs.b, 403]] as const) {
        const group = randomUUID()
        await fx.db.query('INSERT INTO platform_member_groups (id, name, org_id) VALUES ($1, $2, $3)', [group, group, org])
        await fx.db.query('INSERT INTO platform_member_group_members (group_id, user_id) VALUES ($1, $2)', [group, fx.users.aMember])
        const grouped = await share('a', { accessMode: 'dingtalk', allowedMemberGroupIds: [group] })
        expect.soft((await grouped.context('aMember')).status).toBe(status)
        expect.soft((await grouped.submit('aMember')).status).toBe(status)
      }
    })

    it.each([null, 'noOrg', 'suspended', 'bMember', 'bAdmin'] as const)('does not tell %s whether the form of a link that opens nothing exists', async actor => {
      const form = await share('a')
      const context = (view: string, sheet = '') =>
        fx.call(actor, 'GET', `${root}/form-context?viewId=${view}&sheetId=${sheet}&publicToken=wrong`)
      const submit = (view: string) =>
        fx.call(actor, 'POST', `${root}/views/${view}/submit`, { body: { publicToken: 'wrong', data: {} } })
      const unknown = await context(randomUUID())
      expect(unknown.status).toBeGreaterThanOrEqual(400)
      expect.soft(await context(form.view)).toEqual(unknown)
      expect.soft(await context(form.view, fx.objects.a.ids.sheet)).toEqual(unknown)
      expect.soft(await context(form.view, randomUUID())).toEqual(unknown)
      expect.soft(await submit(form.view)).toEqual(await submit(randomUUID()))
      expect(await form.records()).toEqual([])
    })

    it('does not resolve a sheet id as a public view even for a member who can read that sheet', async () => {
      const form = await share('a')
      const read = (view: string, sheet = '') =>
        fx.call('bAdmin', 'GET', `${root}/form-context?viewId=${view}&sheetId=${sheet}&publicToken=${form.publicToken}`)
      const reply = await read(fx.objects.b.ids.sheet!)
      expect.soft(reply.status).toBe(404)
      expect.soft(reply).toEqual(await read(randomUUID()))
      // The right link with the id of another sheet opens nothing either.
      expect.soft(await read(form.view, fx.objects.b.ids.sheet!)).toEqual(reply)
      expect((await read(form.view, fx.objects.a.ids.sheet!)).status).toBe(200)
    })

    it('keeps person values, group restrictions, links and picker results in the sheet organization', async () => {
      const { sheet } = fx.objects.a.ids
      const person = randomUUID(), link = randomUUID(), restricted = randomUUID()
      await fx.db.query(`INSERT INTO meta_fields (id, sheet_id, name, type, property)
        VALUES ($1, $2, 'Person', 'person', '{}'), ($3, $2, 'Linked', 'link', $4), ($5, $2, 'Restricted', 'person', $6)`,
      [person, sheet, link, { foreignSheetId: fx.objects.b.ids.sheet }, restricted, { restrictToMemberGroupIds: [fx.targets.group] }])
      const form = await share('a')
      const context = await form.context(null)
      expect(context.status).toBe(200)
      expect.soft(context.text).not.toContain(fx.objects.b.ids.sheet)
      expect.soft(context.text).not.toContain(fx.targets.group)
      const pick = async (path: string, q: string) => {
        const reply = await fx.call('aAdmin', 'GET', `${root}/sheets/${sheet}/${path}?q=${q}`)
        expect(reply.status).toBe(200)
        return reply.data.data.items
      }
      for (const path of [`person-fields/${person}/directory`, 'form-share-candidates']) {
        expect.soft(await pick(path, fx.users.bMember)).toEqual([])
        expect.soft(JSON.stringify(await pick(path, fx.users.aMember))).toContain(fx.users.aMember)
      }
      // A record of another organization and one that nobody has get the same refusal.
      const foreignLink = await form.submit(null, { [link]: [fx.objects.b.ids.record] })
      expect.soft(foreignLink).toMatchObject({ status: 422, code: 'CROSS_ORG_REFERENCE' })
      expect.soft(foreignLink).toEqual(await form.submit(null, { [link]: [randomUUID()] }))
      for (const actor of ['bMember', null] as const) {
        const refused = await form.submit(actor, { [person]: [fx.users.bMember] })
        expect.soft(refused).toMatchObject({ status: 422, code: 'PRINCIPAL_NOT_IN_ORG' })
        expect.soft(refused).toEqual(await form.submit(actor, { [person]: [randomUUID()] }))
      }
      expect.soft(await form.records()).toEqual([])
      expect((await form.submit(null, { [person]: [fx.users.aMember] })).status).toBe(200)
    })

    it('reads what the fields of a form name in a fixed number of statements and leaves out what the write check refuses', async () => {
      const own = fx.objects.a.ids, other = fx.objects.b.ids
      const sheet = own.sheet!
      const added: string[] = []
      const field = async (name: string, type: string, property: unknown) => {
        const id = `fld_${randomUUID().replace(/-/g, '')}`
        await fx.db.query('INSERT INTO meta_fields (id, sheet_id, name, type, property, "order") VALUES ($1, $2, $3, $4, $5::jsonb, 100)',
          [id, sheet, name, type, JSON.stringify(property)])
        added.push(id)
        return id
      }
      const group = async (orgId: string) => {
        const id = randomUUID()
        await fx.db.query('INSERT INTO platform_member_groups (id, name, org_id) VALUES ($1, $2, $3)', [id, id, orgId])
        return id
      }
      const [mine, theirs] = [await group(fx.orgs.a), await group(fx.orgs.b)]
      /** One field of every kind of reference, its name saying whether a visitor may get it. */
      async function everyKind() {
        const link = await field('yes link', 'link', { foreignSheetId: sheet })
        const away = await field('no link to another organization', 'link', { foreignSheetId: other.sheet })
        const gone = await field('no link to a sheet that is gone', 'link', { foreignSheetId: randomUUID() })
        await field('yes lookup', 'lookup', { linkFieldId: link, targetFieldId: own.field })
        await field('no lookup over a foreign link', 'lookup', { linkFieldId: away, targetFieldId: other.field })
        await field('lookup over a link to a gone sheet', 'lookup', { linkFieldId: gone, targetFieldId: own.field })
        await field('yes formula', 'formula', { expression: `={${own.field}}` })
        await field('yes formula over a link', 'formula', { expression: `={${link}}` })
        await field('formula over a link to a gone sheet', 'formula', { expression: `={${gone}}` })
        await field('no formula over a foreign link', 'formula', { expression: `={${away}}` })
        await field('no formula naming a foreign field', 'formula', { expression: `={${other.field}}` })
        await field('no formula naming a gone field', 'formula', { expression: '={fld_nothing_has_this}' })
        await field('no text that keeps a foreign formula', 'string', { expression: `={${other.field}}` })
        await field('yes person of an own group', 'person', { restrictToMemberGroupIds: [mine] })
        await field('no person of a foreign group', 'person', { restrictToMemberGroupIds: [theirs] })
        await field('yes button', 'button', { actionType: 'send_notification', actionConfig: { userIds: [fx.users.aMember] } })
        await field('no button to a foreign user', 'button', { actionType: 'send_notification', actionConfig: { userIds: [fx.users.bMember] } })
        await field('no foreign base', 'string', { foreignBaseId: other.base })
        await field('yes own view', 'string', { assistantAuthoringViewId: own.view })
        await field('no foreign view', 'string', { assistantAuthoringViewId: other.view })
      }
      const form = await share('a')
      const open = async () => {
        const { publicFormContextLimiter } = await import('../../src/middleware/rate-limiter')
        publicFormContextLimiter._memoryStore._map.clear()
        const { getRequestContext } = await import('../../src/context/request-context')
        const reads: string[] = []
        const send = Client.prototype.query as (...args: unknown[]) => unknown
        const spy = vi.spyOn(Client.prototype, 'query').mockImplementation(function (this: Client, ...args: unknown[]) {
          const sql = typeof args[0] === 'string' ? args[0] : (args[0] as { text: string }).text
          if (getRequestContext() && /\b(meta_fields|meta_sheets|meta_bases|meta_views|user_orgs|platform_member_groups)\b/.test(sql)) reads.push(sql)
          return send.apply(this, args)
        } as never)
        try {
          const reply = await form.context(null)
          expect(reply.status).toBe(200)
          return { shown: (reply.data.data.fields as Array<{ id: string }>).map(row => row.id), reads: reads.length }
        } finally {
          spy.mockRestore()
        }
      }
      try {
        await everyKind()
        const once = await open()
        const { assertFieldReferences } = await import('../../src/multitable/field-reference-wall')
        const { serializeFieldRow } = await import('../../src/multitable/field-codecs')
        const stored = await fx.db.query('SELECT id, name, type, property, "order" FROM meta_fields WHERE id = ANY($1::text[])', [added])
        const accepted: string[] = []
        for (const row of stored.rows) {
          const { id, type, property } = serializeFieldRow(row)
          try {
            await assertFieldReferences((sql, params) => fx.db.query(sql, params), sheet, type, property)
            accepted.push(id)
          } catch (error) {
            expect((error as { code?: string }).code, row.name).toMatch(/^(CROSS_ORG_REFERENCE|PRINCIPAL_NOT_IN_ORG)$/)
          }
          if (/^(yes|no) /.test(row.name)) expect.soft(accepted.includes(id), row.name).toBe(row.name.startsWith('yes '))
        }
        expect(once.shown.filter(id => added.includes(id)).sort()).toEqual(accepted.sort())
        await everyKind()
        const twice = await open()
        expect(twice.shown.filter(id => added.includes(id))).toHaveLength(accepted.length * 2)
        expect(twice.reads).toBe(once.reads)
      } finally {
        await fx.db.query('DELETE FROM meta_fields WHERE id = ANY($1::text[])', [added])
      }
    })

    it('opens no public form whose organization id has white space around it, although that organization is active', async () => {
      const formOf = async (orgId: string) => {
        const [base, sheet, view, publicToken] = [randomUUID(), randomUUID(), randomUUID(), randomUUID()]
        await fx.db.query('INSERT INTO meta_bases (id, name, org_id) VALUES ($1, $2, $3)', [base, base, orgId])
        await fx.db.query('INSERT INTO meta_sheets (id, name, base_id) VALUES ($1, $2, $3)', [sheet, sheet, base])
        await fx.db.query(`INSERT INTO meta_views (id, sheet_id, name, type, config) VALUES ($1, $2, 'Shared', 'form', $3)`,
          [view, sheet, { publicForm: { enabled: true, publicToken } }])
        const reply = await fx.call(null, 'GET', `${root}/form-context?viewId=${view}&publicToken=${publicToken}`)
        await fx.db.query('DELETE FROM meta_views WHERE id = $1', [view])
        await fx.db.query('DELETE FROM meta_sheets WHERE id = $1', [sheet])
        await fx.db.query('DELETE FROM meta_bases WHERE id = $1', [base])
        return reply
      }
      const padded = ` padded-${randomUUID()} `
      await fx.db.query(`INSERT INTO orgs (org_id, origin, created_by) VALUES ($1, 'backfill', 'test')`, [padded])
      try {
        expect((await fx.db.query('SELECT status FROM orgs WHERE org_id = $1', [padded])).rows).toEqual([{ status: 'active' }])
        // The same rows under a well-formed organization open.
        expect((await formOf(fx.orgs.a)).status).toBe(200)
        expect(await formOf(padded)).toMatchObject({ status: 404, code: 'NOT_FOUND' })
      } finally {
        await fx.db.query(`UPDATE orgs SET status = 'suspended' WHERE org_id = $1`, [padded])
      }
    })

    it('checks the sheet of an authenticated draft attachment before storing bytes', async () => {
      const { getAttachmentStorageService } = await import('../../src/routes/univer-meta')
      const storage = getAttachmentStorageService()
      const stored = { id: randomUUID(), path: randomUUID(), size: 1, createdAt: new Date(), updatedAt: new Date() }
      const upload = vi.spyOn(storage, 'upload').mockResolvedValue(stored)
      const field = randomUUID(), sheet = fx.objects.b.ids.sheet!
      await fx.db.query("INSERT INTO meta_fields (id, sheet_id, name, type) VALUES ($1, $2, 'Files', 'attachment')", [field, sheet])
      const send = (actor: ActorKey | null) => {
        const body = new FormData()
        body.set('sheetId', sheet)
        body.set('fieldId', field)
        body.set('file', new Blob(['x']), 'draft.txt')
        return fx.call(actor, 'POST', root + '/attachments', { body })
      }
      expect((await send('bMember')).status).toBe(201)
      expect((await send(null)).status).toBe(401)
      // A sheet of another organization is answered as missing.
      expect((await send('aAdmin')).status).toBe(404)
      await withSuspended(fx.orgs.b, async () => {
        expect((await send('bMember')).status).toBe(403)
      })
      // The organization can also become inactive after the session check, before storage.
      const active = vi.spyOn(await import('../../src/org/org-membership'), 'isOrgActive').mockResolvedValueOnce(false)
      try {
        expect((await send('bMember')).status).toBe(404)
      } finally {
        active.mockRestore()
      }
      expect(upload).toHaveBeenCalledTimes(1)
    })

    it('refuses foreign people and groups when changing a form’s audience and omits stale selections', async () => {
      const form = await share('a', { accessMode: 'dingtalk', allowedUserIds: [fx.users.bMember], allowedMemberGroupIds: [fx.targets.group] })
      const path = `${root}/sheets/${fx.objects.a.ids.sheet}/views/${form.view}/form-share`
      const read = await fx.call('aAdmin', 'GET', path)
      expect(read.status).toBe(200)
      expect.soft(read.text).not.toContain(fx.users.bMember)
      expect.soft(read.text).not.toContain(fx.targets.group)
      // The names already stored stay with the form (they admit nobody); a new foreign or unknown one is refused.
      const otherGroup = randomUUID()
      await fx.db.query('INSERT INTO platform_member_groups (id, name, org_id) VALUES ($1, $2, $3)', [otherGroup, otherGroup, fx.orgs.b])
      const write = (users: string[], groups: string[]) =>
        fx.call('aAdmin', 'PATCH', path, { body: { allowedUserIds: users, allowedMemberGroupIds: groups } })
      for (const [foreign, nobody] of [
        [await write([fx.users.bAdmin], []), await write([randomUUID()], [])],
        [await write([], [otherGroup]), await write([], [randomUUID()])],
      ]) {
        expect.soft(foreign).toMatchObject({ status: 422, code: 'PRINCIPAL_NOT_IN_ORG' })
        expect.soft(foreign).toEqual(nobody)
      }
      expect((await fx.call('aAdmin', 'PATCH', path, {
        body: { allowedUserIds: [fx.users.aMember], allowedMemberGroupIds: [] },
      })).status).toBe(200)
    })
  })

  describe('API tokens', () => {
    const revoked = {
      status: 401,
      data: { ok: false, error: { code: 'INVALID_API_TOKEN', message: 'Token has been revoked' } },
    }
    const headers = (token: string) => ({ authorization: `Bearer ${token}`, 'x-tenant-id': fx.orgs.b })
    const fields = (token: string, sheetId: string) =>
      fx.call(null, 'GET', `/api/multitable/fields?sheetId=${sheetId}`, { headers: headers(token) })

    it('reads the issuing organization without a session and rejects the same token after suspension', async () => {
      const { apiTokenSecret, sheet, field } = fx.objects.b.ids
      const read = () => fields(apiTokenSecret!, sheet!)
      const own = await read()
      expect.soft(own.status).toBe(200)
      expect.soft(own.text).toContain(field)
      await withSuspended(fx.orgs.b, async () => {
        expect(await read()).toMatchObject(revoked)
      })
    })

    it('writes a record with a token for the organization of the token, also in its audit rows', async () => {
      const made = await fx.call('aAdmin', 'POST', '/api/multitable/api-tokens', {
        body: { name: 'writer', scopes: ['records:write'] },
      })
      const { eventBus } = await import('../../src/integration/events/event-bus')
      const { sessionAuditOrg } = await import('../../src/audit/audit-org')
      const organizations: Array<string | null> = []
      const listener = eventBus.subscribe('multitable.record.created', () => { organizations.push(sessionAuditOrg()) })
      const reply = await fx.call(null, 'POST', '/api/multitable/records', {
        headers: headers(made.data.data.plaintext), body: { sheetId: fx.objects.a.ids.sheet, data: {} },
      })
      eventBus.unsubscribe(listener)
      expect(reply.status).toBe(200)
      expect(organizations).toEqual([fx.orgs.a])
      // The audit row that the write stores in its own transaction, with the organization of its token and of its sheet.
      expect((await fx.db.query(`SELECT w.actor_id, w.operation, w.outcome, t.org_id AS token_org, b.org_id AS sheet_org
        FROM oapi_write_audit w JOIN multitable_api_tokens t ON t.id = w.token_id
        JOIN meta_sheets s ON s.id = w.sheet_id JOIN meta_bases b ON b.id = s.base_id
        WHERE w.token_id = $1`, [made.data.data.token.id])).rows)
        .toEqual([{ actor_id: fx.users.aAdmin, operation: 'create', outcome: 'committed', token_org: fx.orgs.a, sheet_org: fx.orgs.a }])
      expect(await historyOf(reply.data.data.record.id)).toEqual([{ action: 'create', actor_id: fx.users.aAdmin, org_id: fx.orgs.a }])
    })

    it('records a refused write to another organization under the token that asked, and changes nothing', async () => {
      const made = await fx.call('bAdmin', 'POST', '/api/multitable/api-tokens', {
        body: { name: 'refused writer', scopes: ['records:write'] },
      })
      const { record, sheet } = fx.objects.a.ids
      const stored = () => fx.db.query('SELECT data, version FROM meta_records WHERE id = $1 AND sheet_id = $2', [record, sheet])
      const before = (await stored()).rows
      const reply = await fx.call(null, 'DELETE', '/api/multitable/records/' + record, { headers: headers(made.data.data.plaintext) })
      expect(reply.status).toBe(404)
      expect((await stored()).rows).toEqual(before)
      // The audit of a refused write follows the answer.
      await vi.waitFor(async () => expect((await fx.db.query(
        'SELECT actor_id, operation, outcome, status_code FROM oapi_write_audit WHERE token_id = $1', [made.data.data.token.id],
      )).rows).toEqual([{ actor_id: fx.users.bAdmin, operation: 'delete', outcome: 'error', status_code: 404 }]))
    })

    it('uses the token row even for an administrator and gives foreign and unknown sheets the same answer', async () => {
      const made = await fx.call('aAdmin', 'POST', '/api/multitable/api-tokens', {
        body: { name: 'admin read', scopes: ['fields:read'] },
      })
      expect(made.status).toBe(201)
      const read = (sheet: string) => fields(made.data.data.plaintext, sheet)
      expect.soft((await read(fx.objects.a.ids.sheet!)).status).toBe(200)
      const foreign = await read(fx.objects.b.ids.sheet!)
      expect.soft(foreign).toMatchObject({ status: 404, code: 'NOT_FOUND' })
      expect(foreign).toEqual(await read('unknown-sheet'))
    })

    it('finds the target of a request the way its route does and answers a foreign one like an unknown one', async () => {
      const { apiTokenSecret, sheet, view, record } = fx.objects.a.ids
      const send = async (method: string, path: string, body?: unknown) => {
        const reply = await fx.call(null, method, '/api/multitable' + path, { headers: headers(apiTokenSecret!), body })
        return [reply.status, reply.data]
      }
      for (const path of [
        `/records/%20${record}%20`, `/view?sheetId=%20${sheet}%20`, `/view?viewId=%20${view}%20`, `/view?viewId=${sheet}`,
      ]) expect.soft((await send('GET', path))[0], path).toBe(200)
      const absent = [404, { ok: false, error: { code: 'NOT_FOUND', message: 'Sheet not found' } }]
      for (const target of [fx.objects.b.ids, { view: randomUUID(), record: randomUUID() }]) {
        expect.soft(await send('GET', '/records/' + target.record)).toEqual(absent)
        expect.soft(await send('PATCH', '/records/' + target.record, { data: {} })).toEqual(absent)
        expect.soft(await send('DELETE', '/records/' + target.record)).toEqual(absent)
        expect.soft(await send('GET', '/view?viewId=' + target.view)).toEqual(absent)
        // A sheet named in the address does not stand in for the target of a write.
        expect.soft(await send('POST', '/records?sheetId=' + sheet, { viewId: target.view, data: {} })).toEqual(absent)
      }
    })

    it('rejects a token when its creator leaves, changes home despite an active membership, or is disabled', async () => {
      const { apiTokenSecret, apiToken, sheet } = fx.objects.mover.ids
      const read = () => fields(apiTokenSecret!, sheet!)
      const user = fx.users.moved
      expect.soft((await read()).status).toBe(200)
      await fx.db.query('UPDATE multitable_api_tokens SET last_used_at = NULL WHERE id = $1', [apiToken])
      try {
        await fx.db.query('UPDATE user_orgs SET is_active = false WHERE user_id = $1', [user])
        expect.soft(await read()).toMatchObject(revoked)
        await fx.db.query('UPDATE user_orgs SET is_active = true WHERE user_id = $1', [user])
        await fx.db.query('UPDATE user_home_org SET org_id = $2 WHERE user_id = $1', [user, fx.orgs.b])
        expect.soft(await read()).toMatchObject(revoked)
        await fx.db.query('UPDATE user_home_org SET org_id = $2 WHERE user_id = $1', [user, fx.orgs.a])
        await fx.db.query('UPDATE users SET is_active = false WHERE id = $1', [user])
        expect.soft(await read()).toMatchObject(revoked)
        expect((await fx.db.query('SELECT last_used_at FROM multitable_api_tokens WHERE id = $1', [apiToken])).rows)
          .toEqual([{ last_used_at: null }])
      } finally {
        await fx.db.query('UPDATE users SET is_active = true WHERE id = $1', [user])
        await fx.db.query('UPDATE user_home_org SET org_id = $2 WHERE user_id = $1', [user, fx.orgs.a])
        await fx.db.query('UPDATE user_orgs SET is_active = true WHERE user_id = $1', [user])
      }
    })

    it('answers a token whose creator is not there like a revoked one', async () => {
      const { apiToken, apiTokenSecret, sheet } = fx.objects.a.ids
      const read = () => fields(apiTokenSecret!, sheet!)
      const creator = (await fx.db.query('SELECT created_by FROM multitable_api_tokens WHERE id = $1', [apiToken])).rows[0].created_by
      expect((await read()).status).toBe(200)
      const owner = (user: string) => fx.db.query('UPDATE multitable_api_tokens SET created_by = $2 WHERE id = $1', [apiToken, user])
      await owner(randomUUID())
      try {
        expect(await read()).toMatchObject(revoked)
      } finally {
        await owner(creator)
      }
    })

    it('takes the target of a GET from the address and never from a body', async () => {
      const { apiTokenSecret, sheet } = fx.objects.a.ids
      const wire = vi.spyOn(globalThis, 'fetch')
      await fields(apiTokenSecret!, sheet!)
      const origin = new URL(String(wire.mock.calls[0]![0])).origin
      wire.mockRestore()
      // `fetch` sends no body with a GET.
      const read = (query: string, body: unknown) => new Promise<{ status: number; text: string }>((resolve, reject) => {
        const payload = JSON.stringify(body)
        const outgoing = httpRequest(`${origin}/api/multitable/view?${query}`, {
          method: 'GET',
          headers: { ...headers(apiTokenSecret!), 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) },
        }, (incoming) => {
          let text = ''
          incoming.on('data', chunk => { text += chunk })
          incoming.on('end', () => resolve({ status: incoming.statusCode!, text }))
        })
        outgoing.on('error', reject)
        outgoing.end(payload)
      })
      const reply = await read(`sheetId=${sheet}`, { sheetId: fx.objects.b.ids.sheet })
      expect(reply.status, reply.text).toBe(200)
      expect(reply.text).toContain(sheet)
    })

    it('does not take a sheet id given as a view id for a token that is limited to that sheet', async () => {
      const { apiToken, apiTokenSecret, sheet } = fx.objects.a.ids
      const read = (query: string) => fx.call(null, 'GET', `/api/multitable/view?${query}`, { headers: headers(apiTokenSecret!) })
      const scope = (sheets: string[] | null) =>
        fx.db.query('UPDATE multitable_api_tokens SET sheet_ids = $2 WHERE id = $1', [apiToken, sheets])
      await scope([sheet!])
      try {
        expect((await read(`sheetId=${sheet}`)).status).toBe(200)
        expect(await read(`viewId=${sheet}`)).toMatchObject({ status: 403, code: 'OUT_OF_SCOPE' })
      } finally {
        await scope(null)
      }
    })

    it('rechecks the entire base and sheet allow lists and confines comments to the same scope', async () => {
      const { apiToken, apiTokenSecret, sheet, base } = fx.objects.a.ids
      const read = () => fields(apiTokenSecret!, sheet!)
      const comments = (sheetId: string) =>
        fx.call(null, 'GET', `/api/comments?containerId=${sheetId}`, { headers: headers(apiTokenSecret!) })
      const scope = (bases: string[] | null, sheets: string[] | null) =>
        fx.db.query('UPDATE multitable_api_tokens SET base_ids = $2, sheet_ids = $3 WHERE id = $1', [apiToken, bases, sheets])
      try {
        await scope([base!], [sheet!])
        expect.soft((await read()).status).toBe(200)
        expect.soft((await comments(sheet!)).text).toContain(fx.objects.a.ids.comment)
        expect.soft(await comments(fx.objects.mover.ids.sheet!)).toMatchObject({ status: 403, code: 'OUT_OF_SCOPE' })
        const foreign = await comments(fx.objects.b.ids.sheet!)
        expect.soft(foreign).toMatchObject({ status: 404, code: 'NOT_FOUND' })
        expect.soft(foreign).toEqual(await comments('unknown-sheet'))
        await scope([base!, fx.objects.b.ids.base!], [sheet!])
        expect.soft(await read()).toMatchObject(revoked)
        await scope([base!], [sheet!, fx.objects.b.ids.sheet!])
        expect.soft(await read()).toMatchObject(revoked)
      } finally {
        await scope(null, null)
      }
    })

    it('rejects an unattributed token and retains the compatibility request statement for statement', async () => {
      const { apiToken, apiTokenSecret } = fx.objects.a.ids
      const read = () => fx.call(null, 'GET', '/api/multitable/records/no-such-record', { headers: headers(apiTokenSecret!) })
      await fx.db.query('UPDATE multitable_api_tokens SET org_id = NULL WHERE id = $1', [apiToken])
      try {
        expect.soft(await read()).toMatchObject(revoked)
        const { result, statements } = await compatibility(read)
        expect(result).toMatchObject({ status: 404, code: 'NOT_FOUND' })
        // Token lookup, account gate, last use, record lookup.
        expect(statements.map(sqlDigest)).toEqual([
          'e1c766562a50c8b3', '1bc4af13d755b20f', '4139accadbaf2473', '753b29c594958a55',
        ])
      } finally {
        await fx.db.query('UPDATE multitable_api_tokens SET org_id = $2 WHERE id = $1', [apiToken, fx.orgs.a])
      }
    })
  })

  describe('application installation', () => {
    it('refuses to read or change the installation of a suspended organization before the global session gate', async () => {
      const writes = [['GET'], ['POST', {}], ['PUT', { enabled: false, notificationsEnabled: false }]] as const
      await withSuspended(fx.orgs.b, async () => {
        for (const [method, body] of writes) {
          expect.soft(await fx.call('bAdmin', method, '/api/elearning-app/installation', { body }), method)
            .toMatchObject({ status: 403, data: { error: 'ORG_CONTEXT_REQUIRED' } })
        }
      })
      expect((await fx.call('bAdmin', 'GET', '/api/elearning-app/installation')).status).toBe(200)
    })
  })

  describe('signed media tickets', () => {
    const getRange = vi.fn(async () => Buffer.from('clip'))
    let playback: string
    const play = () => fx.call(null, 'GET', playback, { headers: { 'x-tenant-id': fx.orgs.a } })

    beforeAll(async () => {
      const { issuePlaybackTicket } = await import('../helpers/elearning-playback-ticket')
      const { getBootedElearningMediaRangeStore } = await import('../../src/services/elearning-media-runtime')
      playback = '/api/elearning/media/playback?token=' + encodeURIComponent(await issuePlaybackTicket(fx))
      vi.spyOn(getBootedElearningMediaRangeStore()!, 'getRange').mockImplementation(getRange)
    })

    it('plays without a session and stops before storage when the issuing organization is suspended', async () => {
      expect(await play()).toMatchObject({ status: 200, text: 'clip' })
      await withSuspended(fx.orgs.b, async () => {
        getRange.mockClear()
        expect.soft(await play()).toMatchObject({ status: 404, data: { error: 'not_found' } })
        expect.soft(getRange).not.toHaveBeenCalled()
        const { result, statements } = await compatibility(play)
        expect(result).toMatchObject({ status: 200, text: 'clip' })
        // Begin, load item, lock course, lock assignment, commit.
        expect(statements.map(sqlDigest)).toEqual([
          'a8402858d4f1e1d2', '302cd8fe2dde8bad', '743664603af6ce07', '204e1c1c931484a5', '79663c1d3b43ceaf',
        ])
      })
    })

    it('refuses a former member even when the course assignment still exists', async () => {
      const setMember = (active: boolean) =>
        fx.db.query('UPDATE user_orgs SET is_active = $3 WHERE user_id = $1 AND org_id = $2', [fx.users.bAdmin, fx.orgs.b, active])
      await setMember(false)
      try {
        getRange.mockClear()
        expect.soft(await play()).toMatchObject({ status: 403, data: { error: 'assignment_unavailable' } })
        expect(getRange).not.toHaveBeenCalled()
      } finally {
        await setMember(true)
      }
    })
  })
})

// Closing is final, so these have an organization and a database of their own.
describe.skipIf(!url)('credentials issued before their organization is closed', () => {
  let fx: MultiOrgFixture
  const getRange = vi.fn(async () => Buffer.from('clip'))

  beforeAll(async () => {
    fx = await createMultiOrgFixture(url!)
  }, 600_000)

  afterAll(async () => {
    vi.restoreAllMocks()
    await fx?.close()
  }, 120_000)

  it('takes none of a form link, an API token and a media ticket afterwards', async () => {
    const root = '/api/multitable'
    const { sheet, field, apiToken, apiTokenSecret } = fx.objects.b.ids
    const [view, publicToken] = [randomUUID(), randomUUID()]
    await fx.db.query(`INSERT INTO meta_views (id, sheet_id, name, type, config) VALUES ($1, $2, 'Shared', 'form', $3)`,
      [view, sheet, { publicForm: { enabled: true, publicToken } }])
    const { issuePlaybackTicket } = await import('../helpers/elearning-playback-ticket')
    const { getBootedElearningMediaRangeStore } = await import('../../src/services/elearning-media-runtime')
    const playback = '/api/elearning/media/playback?token=' + encodeURIComponent(await issuePlaybackTicket(fx))
    vi.spyOn(getBootedElearningMediaRangeStore()!, 'getRange').mockImplementation(getRange)

    const open = () => fx.call(null, 'GET', `${root}/form-context?viewId=${view}&publicToken=${publicToken}`)
    const submit = () => fx.call(null, 'POST', `${root}/views/${view}/submit`, { body: { publicToken, data: { [field!]: 'sent' } } })
    const read = () => fx.call(null, 'GET', `${root}/fields?sheetId=${sheet}`, { headers: { authorization: `Bearer ${apiTokenSecret}` } })
    const play = () => fx.call(null, 'GET', playback)
    const records = async () => (await fx.db.query('SELECT count(*)::int AS n FROM meta_records WHERE sheet_id = $1', [sheet])).rows[0].n as number
    const lastUsed = async () => (await fx.db.query('SELECT last_used_at FROM multitable_api_tokens WHERE id = $1', [apiToken])).rows[0].last_used_at

    const before = await records()
    expect((await open()).status).toBe(200)
    expect((await submit()).status).toBe(200)
    expect(await records()).toBe(before + 1)
    expect((await read()).status).toBe(200)
    const used = await lastUsed()
    expect(used).not.toBeNull()
    expect(await play()).toMatchObject({ status: 200, text: 'clip' })
    expect(getRange).toHaveBeenCalledTimes(1)

    // A directory source has to be detached first; this is the row the unbind command writes.
    await fx.db.query(`UPDATE org_directory_sources SET state = 'unbound', slot = NULL WHERE org_id = $1 AND provider <> 'local'`, [fx.orgs.b])
    const closed = await fx.call('aAdmin', 'POST', `/api/admin/orgs/${fx.orgs.b}/close`)
    expect(closed.status, closed.text).toBe(200)
    expect((await fx.db.query('SELECT status FROM orgs WHERE org_id = $1', [fx.orgs.b])).rows).toEqual([{ status: 'closed' }])
    await expect(fx.db.query(`UPDATE orgs SET status = 'active', closed_at = NULL WHERE org_id = $1`, [fx.orgs.b]))
      .rejects.toMatchObject({ constraint: 'orgs_closed_final' })

    getRange.mockClear()
    const stored = await records()
    expect.soft(await open()).toMatchObject({ status: 404, code: 'NOT_FOUND' })
    expect.soft(await submit()).toMatchObject({ status: 404, code: 'NOT_FOUND' })
    expect.soft(await records()).toBe(stored)
    expect.soft(await read()).toMatchObject({ status: 401, code: 'INVALID_API_TOKEN' })
    expect.soft(await lastUsed()).toEqual(used)
    expect.soft(await play()).toMatchObject({ status: 404, data: { error: 'not_found' } })
    expect(getRange).not.toHaveBeenCalled()
  })
})
