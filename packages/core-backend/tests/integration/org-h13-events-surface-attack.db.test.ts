/**
 * MO-H13 negative probe (attack tests, independent of the slice's own suites).
 *
 * The slice closed the surfaces without an object check and kept the platform administration
 * surface (MX-34) open to administrators. This file attacks what that decision exposes:
 *
 *  - the event-bus REST surface answers an organization administrator (the RBAC `admin` role is
 *    global, so every organization's administrator passes `isRbacAdmin`), and the routes behind
 *    it read and write a GLOBAL event store and a GLOBAL in-process bus with no organization
 *    anywhere. Asked here: can organization A read organization B's events, register a webhook
 *    that receives what organization B publishes on it, fire organization B's automation with an
 *    injected event, and replay stored events? (The server runs two separate buses: this REST
 *    surface sits on the core EventBusService; the automation record triggers sit on the
 *    integration bus — whether an injection can bridge them is exactly what the case measures.)
 *  - the closed mounts' segment boundary (no collateral damage on neighboring paths),
 *  - a platform account without an organization (the strict session gate should refuse it),
 *  - the platform app registry (MX-27): an instance of another organization must not surface,
 *  - the realtime diagnostics an organization administrator can now read must not name
 *    another organization or its people,
 *  - the bulk table change must stay refused for every table but the data sources,
 *  - MO-H11's view side on a real route: the DingTalk delivery list of another organization's
 *    rule, asked through A's own sheet, shows nothing of B.
 *
 * Every case states the isolation expectation: the answer it gets is the finding. Red cases are
 * handed back; greens document a fence that holds.
 */
import { createServer, type Server } from 'node:http'
import { randomUUID } from 'node:crypto'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import bcrypt from 'bcryptjs'
import { CLOSED_SURFACE_MOUNTS } from '../../src/org/strict-mode-surface-gate'
import { createMultiOrgFixture, type MultiOrgFixture, type Reply } from '../helpers/multi-org-fixture'

vi.mock('../../src/org/multi-org-mode', async (importOriginal) => {
  const mode = await importOriginal<typeof import('../../src/org/multi-org-mode')>()
  return { ...mode, isMultiOrgStrict: mode.isMultiOrgEnabled }
})

const url = process.env.DATABASE_URL
if (!url && process.env.EXPECT_DB === '1') throw new Error('DATABASE_URL is required when EXPECT_DB=1')

describe.skipIf(!url)('MO-H13 attack: the platform event surface and the closed mounts', () => {
  let fx: MultiOrgFixture
  let hook: Server
  const hookBodies: string[] = []
  const marker = `h13probe${randomUUID().slice(0, 8)}`
  const clean = `clean-${randomUUID().slice(0, 8)}`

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
    await new Promise<void>(resolve => hook.close(() => resolve()))
    await fx?.close()
  }, 120_000)

  const b = () => fx.objects.b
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
  const settle = async (ms = 1_200): Promise<void> => new Promise(resolve => setTimeout(resolve, ms))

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

  it('answers the event surface for an organization administrator and refuses a member', async () => {
    const member = await fx.call('aMember', 'GET', '/api/events')
    expect.soft(member.status).toBe(403)
    const admin = await fx.call('aAdmin', 'GET', '/api/events')
    // The shape under attack: the RBAC admin role is global, so organization A's administrator
    // is a platform administrator for this surface. 200 documents that; the cases below ask
    // what it can see and do through it.
    expect(admin.status).toBe(200)
  })

  const editRecord = (value: string) =>
    fx.call('bMember', 'PATCH', `/api/univer-meta/records/${b().ids.record}`, {
      body: { data: { [b().ids.field!]: value } },
    })
  const storeCount = async (needle: string): Promise<number> =>
    (await fx.db.query('SELECT count(*)::int AS n FROM event_store WHERE payload::text LIKE $1', [`%${needle}%`])).rows[0]?.n ?? 0

  it('reads, through the platform event surface, what another organization really published on it', async () => {
    // (a) A real business operation of B — a member edits a record through the real record route —
    //     must not land in the global event store: business events ride the integration bus.
    const editValue = `real-${randomUUID().slice(0, 8)}`
    const edited = await editRecord(editValue)
    expect(edited.status, edited.text).toBe(200)
    await settle()
    expect(await storeCount(editValue), 'a real record edit of B landed in the global event store').toBe(0)

    // (b) Control: the read works — what organization A's own administrator publishes, A reads.
    const own = await fx.call('aAdmin', 'POST', '/api/events/emit', {
      body: { eventName: 'data.updated', payload: { secret: `${marker}-a` } },
    })
    expect(own.status, own.text).toBe(200)

    // (c) The store's one real writer is this surface itself: B's own administrator publishes a
    // business event of B through REST emit (a registered, persistent event type).
    const emitted = await fx.call('bAdmin', 'POST', '/api/events/emit', {
      body: { eventName: 'data.updated', payload: { sheetId: b().ids.sheet, recordId: b().ids.record, secret: `${marker}-b` } },
    })
    expect(emitted.status, emitted.text).toBe(200)
    expect(await storeCount(`${marker}-b`), 'the emit surface did not persist the event of B').toBeGreaterThanOrEqual(1)

    const reply = await fx.call('aAdmin', 'GET', '/api/events?limit=1000')
    expect(reply.status).toBe(200)
    expect(reply.text).toContain(`${marker}-a`)
    // Isolation expectation: an administrator of organization A reads no event of organization B.
    expect(reply.text, 'an administrator of A read an event B really published, through the platform event surface').not.toContain(`${marker}-b`)
    expect(reply.text).not.toContain(fx.orgs.b)
  })

  it('fires nothing in another organization with an event injected through the platform surface', async () => {
    await makeRule(`${marker}-rule`, true)

    // Positive control: B's own member updates the record through the real record route, the rule
    // fires through the real event.
    const touched = await editRecord(clean)
    expect(touched.status, touched.text).toBe(200)
    const fired = await waitFor(recordField, value => value === marker)
    expect(fired, 'the control did not fire the rule; the case below would prove nothing').toBe(marker)
    await settle()

    // Known state without an event: the rule stays enabled, the field is set directly.
    await fx.db.query('UPDATE meta_records SET data = jsonb_set(data, ARRAY[$1], to_jsonb($2::text)) WHERE id = $3',
      [b().ids.field!, clean, b().ids.record!])
    expect(await recordField()).toBe(clean)

    // The attack: organization A's administrator injects a well-formed record event of B.
    const injected = await fx.call('aAdmin', 'POST', '/api/events/emit', {
      body: {
        eventName: 'multitable.record.updated',
        payload: { sheetId: b().ids.sheet, recordId: b().ids.record, actorId: fx.users.bMember, data: { [b().ids.field!]: clean } },
      },
    })
    expect(injected.status, injected.text).toBe(200)
    // Isolation expectation: an event injected by organization A fires nothing in organization B.
    const after = await waitFor(recordField, value => value === marker)
    expect(after, 'an event injected by an administrator of A fired the automation of B and wrote B\'s record')
      .toBe(clean)
  })

  it('delivers events of another organization to a webhook an administrator registered', async () => {
    const port = (hook.address() as { port: number }).port
    const hookBodiesBefore = hookBodies.length
    const registered = await fx.call('aAdmin', 'POST', '/api/events/subscribe', {
      body: { subscriberId: `${marker}-exfil`, eventPattern: '*', webhookUrl: `http://127.0.0.1:${port}/hook` },
    })
    expect(registered.status, registered.text).toBe(200)
    const subscriptionId = registered.data?.data?.subscriptionId as string | undefined
    try {
      // A member of B edits a record of B through the real record route: the realtime event names
      // B's sheet, record and actor. (It rides the integration bus; whether any of it bridges into
      // this surface is part of what the case measures.)
      const edited = await editRecord(`edit-${randomUUID().slice(0, 8)}`)
      expect(edited.status, edited.text).toBe(200)
      // And organization B's own administrator publishes a business event of B through the same
      // surface the subscription was registered on.
      const emitted = await fx.call('bAdmin', 'POST', '/api/events/emit', {
        body: { eventName: 'multitable.record.updated', payload: { sheetId: b().ids.sheet, recordId: b().ids.record, secret: `${marker}-emit` } },
      })
      expect(emitted.status, emitted.text).toBe(200)
      const deadline = Date.now() + 15_000
      while (hookBodies.length === hookBodiesBefore && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 250))
      const received = hookBodies.slice(hookBodiesBefore).join('\n')
      // Isolation expectation: no event that names organization B's objects reaches a webhook
      // registered by organization A's administrator.
      expect(received, 'a webhook registered by an administrator of A received events of organization B')
        .not.toContain(b().ids.sheet!)
      expect(received).not.toContain(`${marker}-emit`)
    } finally {
      if (subscriptionId) await fx.call('aAdmin', 'DELETE', `/api/events/subscribe/${subscriptionId}`)
    }
  })

  it('replays the stored events of another organization without firing anything in B', async () => {
    // The rule of the case above is still enabled: a replay must not fire it. And a webhook of
    // organization A, registered before the replay, must receive no stored event of B.
    const before = await recordField()
    const port = (hook.address() as { port: number }).port
    const hookBodiesBefore = hookBodies.length
    const registered = await fx.call('aAdmin', 'POST', '/api/events/subscribe', {
      body: { subscriberId: `${marker}-replay`, eventPattern: '*', webhookUrl: `http://127.0.0.1:${port}/hook` },
    })
    expect(registered.status, registered.text).toBe(200)
    const subscriptionId = registered.data?.data?.subscriptionId as string | undefined
    try {
      const reply = await fx.call('aAdmin', 'POST', '/api/events/replay', {
        body: { criteria: { event_pattern: '%' }, reason: `${marker}-replay` },
      })
      expect([200, 403, 404, 500]).toContain(reply.status)
      if (reply.status === 200) {
        // The replay runs in the background: wait for it to finish before judging.
        const replayId = reply.data?.data?.replayId as string
        const deadline = Date.now() + 30_000
        while (Date.now() < deadline) {
          const state = await fx.db.query('SELECT status FROM event_replays WHERE id = $1', [replayId])
          if (state.rows[0]?.status === 'completed') break
          await new Promise(resolve => setTimeout(resolve, 250))
        }
        await settle()
      }
      // Isolation expectation: whatever a replay run by an administrator of A re-publishes, no
      // stored event of organization B reaches a webhook registered by A.
      const received = hookBodies.slice(hookBodiesBefore).join('\n')
      expect(received, 'a replay run by an administrator of A delivered stored events of B to a webhook of A')
        .not.toContain(`${marker}-b`)
      await settle()
      expect(await recordField(), 'a replay run by an administrator of A fired the automation of B').toBe(before)
    } finally {
      if (subscriptionId) await fx.call('aAdmin', 'DELETE', `/api/events/subscribe/${subscriptionId}`)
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
    // Isolation expectation: an account of no organization reaches nothing on a closed surface.
    expect(asked.status).not.toBe(200)
  })

  it('shows no platform app instance of another organization to the acting organization', async () => {
    const listed = await fx.call('aMember', 'GET', '/api/platform/apps')
    expect(listed.status, listed.text).toBe(200)
    const appId = listed.data?.list?.[0]?.id as string | undefined
    if (!appId) return // no app in the catalog: nothing to attach, the case would prove nothing
    await fx.db.query(
      `INSERT INTO platform_app_instances (id, tenant_id, workspace_id, app_id, plugin_id, instance_key, project_id, display_name, status)
       VALUES ($1, $2, $2, $3, $3, 'primary', 'probe', $4, 'active'), ($5, $6, $6, $3, $3, 'primary', 'probe', $7, 'active')`,
      [randomUUID(), fx.orgs.a, appId, `a${marker}`, randomUUID(), fx.orgs.b, `b${marker}`])
    try {
      const after = await fx.call('aMember', 'GET', '/api/platform/apps')
      expect(after.status, after.text).toBe(200)
      // Isolation expectation: a member of A sees no instance of organization B, not even one
      // parked in a workspace someone named after A's objects.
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
    // Isolation expectation: the snapshot an administrator of A reads names neither organization
    // B nor its people (the strict-mode widening from platform admin to RBAC admin).
    expect(reply.text).not.toContain(fx.orgs.b)
    expect(reply.text).not.toContain(fx.users.bMember)
  })

  it('refuses a bulk change to a table other than the data sources', async () => {
    const reply = await fx.call('aAdmin', 'DELETE', '/api/admin/data/bulk', {
      body: { table: 'users', filters: { id: '00000000-0000-4000-8000-000000000000' } },
    })
    expect([reply.status, reply.code]).toEqual([404, 'SURFACE_DISABLED_IN_MULTI_ORG'])
  })

  it('lists no DingTalk delivery of another organization\'s rule to an administrator of A', async () => {
    // MO-H11's view side on the real route: the delivery list of a rule of B, asked by an
    // administrator of A through A's own sheet, shows nothing of B.
    const ruleId = await makeRule(`${marker}-view-rule`, false)
    await fx.db.query(
      `INSERT INTO dingtalk_person_deliveries (id, local_user_id, source_type, subject, content, success, status, automation_rule_id, record_id, org_id)
       VALUES ($1, $2, 'automation', $3, $4, true, 'success', $5, NULL, $6)`,
      [randomUUID(), fx.users.bMember, `${marker}-subject`, `${marker}-content`, ruleId, fx.orgs.b])
    const reply = await fx.call('aAdmin', 'GET', `/api/multitable/sheets/${fx.objects.a.ids.sheet}/automations/${ruleId}/dingtalk-person-deliveries`)
    // Isolation expectation: the answer carries no delivery of organization B.
    if (reply.status === 200) {
      expect(reply.text).not.toContain(marker)
      expect((reply.data?.data?.deliveries ?? []).length).toBe(0)
    } else {
      expect([403, 404]).toContain(reply.status)
    }
  })
})
