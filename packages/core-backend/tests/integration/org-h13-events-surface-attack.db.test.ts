/**
 * MO-H13 negative probe re-run on merged pack 7bf5c7b12a (with fix 4cdf2e3a41).
 *
 * Adapted from probe/mo-h13-h11-neg-1 (d4a3503a9a) to verify that strict mode closes the
 * entire /api/events surface (all 7 routes plus OVERRIDE DELETE) while keeping compatibility-mode
 * responses unchanged, and re-running the 6 companion H13/H11 isolation checks unchanged.
 */
import { createServer, type Server } from 'node:http'
import { randomUUID } from 'node:crypto'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import bcrypt from 'bcryptjs'
import { CLOSED_SURFACE_MOUNTS } from '../../src/org/strict-mode-surface-gate'
import { createMultiOrgFixture, type ActorKey, type MultiOrgFixture, type Reply } from '../helpers/multi-org-fixture'

vi.mock('../../src/org/multi-org-mode', async (importOriginal) => {
  const mode = await importOriginal<typeof import('../../src/org/multi-org-mode')>()
  return { ...mode, isMultiOrgStrict: mode.isMultiOrgEnabled }
})

vi.mock('../../src/data-adapters/PLMAdapter', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/data-adapters/PLMAdapter')>()
  return {
    ...actual,
    PLMAdapter: class extends actual.PLMAdapter {
      async connect(): Promise<void> { throw new Error('Offline adapter') }
    },
  }
})

vi.mock('../../src/integrations/dingtalk/client', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/integrations/dingtalk/client')>()
  const { fakeDingTalkClient } = await import('../org-isolation/entry-points/fake-dingtalk')
  return { ...actual, ...fakeDingTalkClient(() => new actual.DingTalkBusinessError('Not an issued code', null)) }
})

const url = process.env.DATABASE_URL
if (!url && process.env.EXPECT_DB === '1') throw new Error('DATABASE_URL is required when EXPECT_DB=1')

describe.skipIf(!url)('MO-H13 attack re-run: closed /api/events surface and companion fences', () => {
  let fx: MultiOrgFixture
  let hook: Server
  const hookBodies: string[] = []
  const marker = `h13probe${randomUUID().slice(0, 8)}`
  const clean = `clean-${randomUUID().slice(0, 8)}`
  const disabled = [404, 'SURFACE_DISABLED_IN_MULTI_ORG']

  beforeAll(async () => {
    fx = await createMultiOrgFixture(url!)
    hook = createServer((req, res) => {
      const parts: Buffer[] = []
      req.on('data', (chunk: Buffer) => parts.push(chunk))
      req.on('end', () => {
        hookBodies.push(Buffer.concat(parts).toString('utf8'))
        res.writeHead(200)
        res.end()
      })
    })
    await new Promise<void>(resolve => hook.listen(0, '127.0.0.1', resolve))
  }, 600_000)

  afterAll(async () => {
    vi.unstubAllEnvs()
    await new Promise<void>(resolve => hook.close(() => resolve()))
    await fx?.close()
  }, 120_000)

  const b = () => fx.objects.b
  const hookUrl = () => `http://127.0.0.1:${(hook.address() as { port: number }).port}/hook`
  const recordField = async (): Promise<string | null> =>
    (await fx.db.query('SELECT data->>$1 AS value FROM meta_records WHERE id = $2',
      [b().ids.field!, b().ids.record!])).rows[0]?.value ?? null

  const waitFor = async (read: () => Promise<string | null>, until: (value: string | null) => boolean, ms = 15_000): Promise<string | null> => {
    const deadline = Date.now() + ms
    let value = await read()
    while (!until(value) && Date.now() < deadline) {
      await new Promise(resolve => setTimeout(resolve, 250))
      value = await read()
    }
    return value
  }
  const settle = async (ms = 1_500): Promise<void> => new Promise(resolve => setTimeout(resolve, ms))

  const makeRule = async (name: string, enabled: boolean): Promise<string> => {
    const made = await fx.call('bMember', 'POST', `/api/multitable/sheets/${b().ids.sheet}/automations`, {
      body: {
        name, triggerType: 'record.updated', triggerConfig: {},
        actionType: 'update_record', actionConfig: { fields: { [b().ids.field!]: marker } }, enabled,
      },
    })
    expect(made.status, made.text).toBe(200)
    return made.data?.data?.rule?.id as string
  }

  const editRecord = (value: string) =>
    fx.call('bMember', 'PATCH', `/api/univer-meta/records/${b().ids.record}`, {
      body: { data: { [b().ids.field!]: value } },
    })

  const storeCount = async (needle: string): Promise<number> =>
    (await fx.db.query('SELECT count(*)::int AS n FROM event_store WHERE payload::text LIKE $1', [`%${needle}%`])).rows[0]?.n ?? 0

  const tableCounts = async () => (await fx.db.query(`
    SELECT
      (SELECT count(*)::int FROM event_store) AS events,
      (SELECT count(*)::int FROM event_subscriptions) AS subscriptions,
      (SELECT count(*)::int FROM event_replays) AS replays
  `)).rows[0]

  it('closes all seven /api/events endpoints and the OVERRIDE DELETE backup entry in strict mode', async () => {
    const subId = randomUUID()
    const before = await tableCounts()
    const requests: ReadonlyArray<{
      label: string
      method: string
      path: string
      body?: unknown
      headers?: Record<string, string>
    }> = [
      { label: 'GET /api/events', method: 'GET', path: '/api/events' },
      { label: 'POST /api/events/emit', method: 'POST', path: '/api/events/emit', body: { eventName: 'data.updated', payload: { secret: marker } } },
      { label: 'POST /api/events/subscribe', method: 'POST', path: '/api/events/subscribe', body: { subscriberId: `${marker}-close`, eventPattern: '*', webhookUrl: hookUrl() } },
      { label: 'DELETE /api/events/subscribe/:id', method: 'DELETE', path: `/api/events/subscribe/${subId}` },
      { label: 'OVERRIDE DELETE /api/events/subscribe/:id', method: 'POST', path: `/api/events/subscribe/${subId}`, headers: { 'x-http-method-override': 'DELETE' } },
      { label: 'POST /api/events/replay', method: 'POST', path: '/api/events/replay', body: { criteria: { event_pattern: '%' }, reason: `${marker}-close` } },
      { label: 'GET /api/events/stats', method: 'GET', path: '/api/events/stats' },
      { label: 'GET /api/events/types', method: 'GET', path: '/api/events/types' },
      { label: 'GET /api//events', method: 'GET', path: '/api//events' },
      { label: 'GET /api/EVENTS/', method: 'GET', path: '/api/EVENTS/' },
      { label: 'POST /api/events/emit/', method: 'POST', path: '/api/events/emit/', body: { eventName: 'data.updated', payload: { secret: marker } } },
    ]
    for (const actor of ['aMember', 'aAdmin', 'bAdmin'] as const satisfies readonly ActorKey[]) {
      for (const req of requests) {
        const reply = await fx.call(actor, req.method, req.path, { body: req.body, headers: req.headers })
        expect.soft([reply.status, reply.code], `${actor} ${req.label}`).toEqual(disabled)
      }
    }
    expect(await tableCounts()).toEqual(before)
  })

  it('reads nothing of another organization through /api/events in strict mode', async () => {
    const editValue = `real-${randomUUID().slice(0, 8)}`
    const edited = await editRecord(editValue)
    expect(edited.status, edited.text).toBe(200)
    await settle()
    expect(await storeCount(editValue), 'a real record edit of B landed in the global event store').toBe(0)

    const aEmit = await fx.call('aAdmin', 'POST', '/api/events/emit', {
      body: { eventName: 'data.updated', payload: { secret: `${marker}-a` } },
    })
    expect([aEmit.status, aEmit.code]).toEqual(disabled)

    const bEmit = await fx.call('bAdmin', 'POST', '/api/events/emit', {
      body: { eventName: 'data.updated', payload: { sheetId: b().ids.sheet, recordId: b().ids.record, secret: `${marker}-b` } },
    })
    expect([bEmit.status, bEmit.code]).toEqual(disabled)
    expect(await storeCount(`${marker}-b`)).toBe(0)

    const reply = await fx.call('aAdmin', 'GET', '/api/events?limit=1000')
    expect([reply.status, reply.code]).toEqual(disabled)
    expect(reply.text).not.toContain(`${marker}-b`)
    expect(reply.text).not.toContain(fx.orgs.b)
    expect(reply.text).not.toContain(b().ids.sheet!)
  })

  it('fires nothing in another organization with an event injected through /api/events', async () => {
    await makeRule(`${marker}-rule`, true)

    // Positive control: B's own member updates the record through the real record route.
    const touched = await editRecord(clean)
    expect(touched.status, touched.text).toBe(200)
    const fired = await waitFor(recordField, value => value === marker)
    expect(fired, 'the control did not fire the rule; the case below would prove nothing').toBe(marker)
    await settle()

    await fx.db.query('UPDATE meta_records SET data = jsonb_set(data, ARRAY[$1], to_jsonb($2::text)) WHERE id = $3',
      [b().ids.field!, clean, b().ids.record!])
    expect(await recordField()).toBe(clean)

    const injected = await fx.call('aAdmin', 'POST', '/api/events/emit', {
      body: {
        eventName: 'multitable.record.updated',
        payload: { sheetId: b().ids.sheet, recordId: b().ids.record, actorId: fx.users.bMember, data: { [b().ids.field!]: clean } },
      },
    })
    expect([injected.status, injected.code]).toEqual(disabled)
    await settle(1_500)
    expect(await recordField()).toBe(clean)
  })

  it('delivers no events of another organization to a \'*\' webhook of A, even one registered before strict mode', async () => {
    const strictSubscribe = await fx.call('aAdmin', 'POST', '/api/events/subscribe', {
      body: { subscriberId: `${marker}-strict-exfil`, eventPattern: '*', webhookUrl: hookUrl() },
    })
    expect([strictSubscribe.status, strictSubscribe.code]).toEqual(disabled)

    // Depth check: simulate a legacy wildcard subscription created while in compatibility mode.
    const hookBodiesBefore = hookBodies.length
    let subscriptionId: string | undefined
    const previousMode = process.env.MULTI_ORG_ENABLED
    try {
      process.env.MULTI_ORG_ENABLED = 'false'
      const registered = await fx.call('aAdmin', 'POST', '/api/events/subscribe', {
        body: { subscriberId: `${marker}-exfil`, eventPattern: '*', webhookUrl: hookUrl() },
      })
      expect(registered.status, registered.text).toBe(200)
      subscriptionId = registered.data?.data?.subscriptionId as string | undefined
      expect(subscriptionId).toBeTruthy()
    } finally {
      process.env.MULTI_ORG_ENABLED = previousMode ?? 'true'
    }

    try {
      const edited = await editRecord(`edit-${randomUUID().slice(0, 8)}`)
      expect(edited.status, edited.text).toBe(200)
      const emitted = await fx.call('bAdmin', 'POST', '/api/events/emit', {
        body: { eventName: 'multitable.record.updated', payload: { sheetId: b().ids.sheet, recordId: b().ids.record, secret: `${marker}-emit` } },
      })
      expect([emitted.status, emitted.code]).toEqual(disabled)

      const unsub = await fx.call('aAdmin', 'DELETE', `/api/events/subscribe/${subscriptionId}`)
      expect([unsub.status, unsub.code]).toEqual(disabled)
      const unsubOverride = await fx.call('aAdmin', 'POST', `/api/events/subscribe/${subscriptionId}`, {
        headers: { 'x-http-method-override': 'DELETE' },
      })
      expect([unsubOverride.status, unsubOverride.code]).toEqual(disabled)

      await settle(1_500)
      const received = hookBodies.slice(hookBodiesBefore).join('\n')
      expect(received).not.toContain(b().ids.sheet!)
      expect(received).not.toContain(`${marker}-emit`)
    } finally {
      if (subscriptionId) {
        const saved = process.env.MULTI_ORG_ENABLED
        process.env.MULTI_ORG_ENABLED = 'false'
        try {
          await fx.call('aAdmin', 'DELETE', `/api/events/subscribe/${subscriptionId}`)
        } finally {
          process.env.MULTI_ORG_ENABLED = saved ?? 'true'
        }
        await fx.db.query('DELETE FROM event_subscriptions WHERE id::text = $1 OR subscriber_id = $2', [subscriptionId, `${marker}-exfil`])
      }
    }
  })

  it('replays no stored events of another organization in strict mode, even ones persisted in compatibility mode', async () => {
    const before = await recordField()
    const hookBodiesBefore = hookBodies.length
    let subscriptionId: string | undefined
    const previousMode = process.env.MULTI_ORG_ENABLED
    try {
      process.env.MULTI_ORG_ENABLED = 'false'
      // Ensure the event type is persisted (fixture sets DISABLE_EVENT_BUS=true so system event types aren't seeded).
      await fx.db.query(
        `INSERT INTO event_types (event_name, category, is_persistent, is_async, is_transactional, max_retries, retry_delay_ms, is_active)
         VALUES ('data.updated', 'data', true, false, false, 3, 1000, true)
         ON CONFLICT (event_name) DO UPDATE SET is_persistent = true, is_active = true`,
      )
      const emitted = await fx.call('bAdmin', 'POST', '/api/events/emit', {
        body: { eventName: 'data.updated', payload: { sheetId: b().ids.sheet, recordId: b().ids.record, secret: `${marker}-b-stored` } },
      })
      expect(emitted.status, emitted.text).toBe(200)
      expect(await storeCount(`${marker}-b-stored`)).toBeGreaterThanOrEqual(1)

      const registered = await fx.call('aAdmin', 'POST', '/api/events/subscribe', {
        body: { subscriberId: `${marker}-replay`, eventPattern: '*', webhookUrl: hookUrl() },
      })
      expect(registered.status, registered.text).toBe(200)
      subscriptionId = registered.data?.data?.subscriptionId as string | undefined
    } finally {
      process.env.MULTI_ORG_ENABLED = previousMode ?? 'true'
    }

    try {
      const replay = await fx.call('aAdmin', 'POST', '/api/events/replay', {
        body: { criteria: { event_pattern: '%' }, reason: `${marker}-replay` },
      })
      expect([replay.status, replay.code]).toEqual(disabled)
      await settle(1_500)
      const received = hookBodies.slice(hookBodiesBefore).join('\n')
      expect(received).not.toContain(`${marker}-b-stored`)
      expect(await recordField()).toBe(before)
    } finally {
      if (subscriptionId) {
        const saved = process.env.MULTI_ORG_ENABLED
        process.env.MULTI_ORG_ENABLED = 'false'
        try {
          await fx.call('aAdmin', 'DELETE', `/api/events/subscribe/${subscriptionId}`)
        } finally {
          process.env.MULTI_ORG_ENABLED = saved ?? 'true'
        }
        await fx.db.query('DELETE FROM event_subscriptions WHERE id::text = $1 OR subscriber_id = $2', [subscriptionId, `${marker}-replay`])
      }
    }
  })

  it('keeps compatibility-mode responses unchanged across all seven /api/events routes and OVERRIDE DELETE', async () => {
    const previousMode = process.env.MULTI_ORG_ENABLED
    process.env.MULTI_ORG_ENABLED = 'false'
    try {
      const memberChecks: ReadonlyArray<[string, string, unknown?, Record<string, string>?]> = [
        ['GET', '/api/events'],
        ['POST', '/api/events/emit', {}],
        ['POST', '/api/events/subscribe', {}],
        ['DELETE', `/api/events/subscribe/${randomUUID()}`],
        ['POST', `/api/events/subscribe/${randomUUID()}`, undefined, { 'x-http-method-override': 'DELETE' }],
        ['POST', '/api/events/replay', {}],
        ['GET', '/api/events/stats'],
        ['GET', '/api/events/types'],
      ]
      for (const [method, route, body, headers] of memberChecks) {
        const reply = await fx.call('aMember', method, route, { body, headers })
        expect.soft([reply.status, reply.code], `aMember ${method} ${route}`).toEqual([403, 'FORBIDDEN'])
      }

      expect.soft((await fx.call('aAdmin', 'GET', '/api/events')).status).toBe(200)
      expect.soft((await fx.call('aAdmin', 'GET', '/api/events/stats')).status).toBe(200)
      expect.soft((await fx.call('aAdmin', 'GET', '/api/events/types')).status).toBe(200)

      const emitBad = await fx.call('aAdmin', 'POST', '/api/events/emit', { body: {} })
      expect.soft([emitBad.status, emitBad.code]).toEqual([400, 'VALIDATION_ERROR'])
      const emitOk = await fx.call('aAdmin', 'POST', '/api/events/emit', {
        body: { eventName: 'data.updated', payload: { secret: `${marker}-compat-emit` } },
      })
      expect.soft(emitOk.status, emitOk.text).toBe(200)

      const subBad = await fx.call('aAdmin', 'POST', '/api/events/subscribe', { body: {} })
      expect.soft([subBad.status, subBad.code]).toEqual([400, 'VALIDATION_ERROR'])

      const subOk = await fx.call('aAdmin', 'POST', '/api/events/subscribe', {
        body: { subscriberId: `${marker}-compat-sub`, eventPattern: 'data.updated', webhookUrl: hookUrl() },
      })
      expect.soft(subOk.status, subOk.text).toBe(200)
      const subId = subOk.data?.data?.subscriptionId as string | undefined
      expect.soft(subId).toBeTruthy()
      if (subId) {
        const delOk = await fx.call('aAdmin', 'DELETE', `/api/events/subscribe/${subId}`)
        expect.soft(delOk.status, delOk.text).toBe(200)
      }

      const subOverrideOk = await fx.call('aAdmin', 'POST', '/api/events/subscribe', {
        body: { subscriberId: `${marker}-compat-sub-ov`, eventPattern: 'data.updated', webhookUrl: hookUrl() },
      })
      expect.soft(subOverrideOk.status, subOverrideOk.text).toBe(200)
      const subOverrideId = subOverrideOk.data?.data?.subscriptionId as string | undefined
      expect.soft(subOverrideId).toBeTruthy()
      if (subOverrideId) {
        const delOverrideOk = await fx.call('aAdmin', 'POST', `/api/events/subscribe/${subOverrideId}`, {
          headers: { 'x-http-method-override': 'DELETE' },
        })
        expect.soft(delOverrideOk.status, delOverrideOk.text).toBe(200)
      }

      const replayBad = await fx.call('aAdmin', 'POST', '/api/events/replay', { body: {} })
      expect.soft([replayBad.status, replayBad.code]).toEqual([400, 'VALIDATION_ERROR'])
    } finally {
      process.env.MULTI_ORG_ENABLED = previousMode ?? 'true'
    }
  })

  it('leaves the neighboring paths of every closed mount alone', async () => {
    for (const mount of CLOSED_SURFACE_MOUNTS) {
      const reply: Reply = await fx.call('aMember', 'GET', `${mount}-probe-neighbor`)
      expect.soft([reply.status, reply.code], mount)
        .not.toEqual([404, 'SURFACE_DISABLED_IN_MULTI_ORG'])
    }
  })

  it('refuses a platform account without an organization on a closed surface', async () => {
    const platform = `s2a_platform_${randomUUID().slice(0, 8)}`
    const hash = await bcrypt.hash('MoS2aFixture!2345', 4)
    await fx.db.query(`INSERT INTO users (id, username, email, name, password_hash, role, is_admin, is_active, activation_status)
      VALUES ($1, $1, $2, $1, $3, 'admin', true, true, 'activated')`, [platform, `${platform}@s2a.test`, hash])
    await fx.db.query('INSERT INTO user_roles (user_id, role_id) VALUES ($1, \'admin\') ON CONFLICT DO NOTHING', [platform])
    const signIn = await fx.call(null, 'POST', '/api/auth/login', { body: { email: `${platform}@s2a.test`, password: 'MoS2aFixture!2345' } })
    expect(signIn.status, signIn.text).toBe(200)
    const token = signIn.data?.data?.token as string
    const asked = await fx.call(null, 'GET', `/api/views/${b().ids.view}/config`, { headers: { authorization: `Bearer ${token}` } })
    expect(asked.status).not.toBe(200)
  })

  it('shows no platform app instance of another organization to the acting organization', async () => {
    const listed = await fx.call('aMember', 'GET', '/api/platform/apps')
    expect(listed.status, listed.text).toBe(200)
    const appId = listed.data?.list?.[0]?.id as string | undefined
    if (!appId) return
    await fx.db.query(
      `INSERT INTO platform_app_instances (id, tenant_id, workspace_id, app_id, plugin_id, instance_key, project_id, display_name, status)
       VALUES ($1, $2, $2, $3, $3, 'primary', 'probe', $4, 'active'), ($5, $6, $6, $3, $3, 'primary', 'probe', $7, 'active')`,
      [randomUUID(), fx.orgs.a, appId, `a${marker}`, randomUUID(), fx.orgs.b, `b${marker}`])
    try {
      const after = await fx.call('aMember', 'GET', '/api/platform/apps')
      expect(after.status, after.text).toBe(200)
      expect(after.text).not.toContain(fx.orgs.b)
      expect(after.text).not.toContain(`b${marker}`)
      const one = await fx.call('aMember', 'GET', `/api/platform/apps/${appId}`)
      expect(one.status, one.text).toBe(200)
      expect(one.text).not.toContain(fx.orgs.b)
      expect(one.text).not.toContain(`b${marker}`)
    } finally {
      await fx.db.query('DELETE FROM platform_app_instances WHERE app_id = $1', [appId])
    }
  })

  it('names no other organization or person in the realtime diagnostics an administrator reads', async () => {
    const reply = await fx.call('aAdmin', 'GET', '/api/admin/realtime/diagnostics')
    expect(reply.status, reply.text).toBe(200)
    expect(reply.text).not.toContain(fx.orgs.b)
    expect(reply.text).not.toContain(fx.users.bMember)
  })

  it('refuses a bulk change to a table other than the data sources', async () => {
    const reply = await fx.call('aAdmin', 'DELETE', '/api/admin/data/bulk', {
      body: { table: 'users', filters: { id: '00000000-0000-4000-8000-000000000000' } },
    })
    expect([reply.status, reply.code]).toEqual(disabled)
  })

  it('lists no DingTalk delivery of another organization\'s rule to an administrator of A', async () => {
    const ruleId = await makeRule(`${marker}-view-rule`, false)
    await fx.db.query(
      `INSERT INTO dingtalk_person_deliveries (id, local_user_id, source_type, subject, content, success, status, automation_rule_id, record_id, org_id)
       VALUES ($1, $2, 'automation', $3, $4, true, 'success', $5, NULL, $6)`,
      [randomUUID(), fx.users.bMember, `${marker}-subject`, `${marker}-content`, ruleId, fx.orgs.b])
    const reply = await fx.call('aAdmin', 'GET', `/api/multitable/sheets/${fx.objects.a.ids.sheet}/automations/${ruleId}/dingtalk-person-deliveries`)
    if (reply.status === 200) {
      expect(reply.text).not.toContain(marker)
      expect((reply.data?.data?.deliveries ?? []).length).toBe(0)
    } else {
      expect([403, 404]).toContain(reply.status)
    }
  })
})
