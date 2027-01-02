import { randomUUID } from 'node:crypto'
import express, { type Request, type Response } from 'express'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { CLOSED_SURFACE_MOUNTS, isClosedSurface } from '../../src/org/strict-mode-surface-gate'
import { CLOSED_SURFACE_CASES } from '../org-isolation/manifests/matrix-expectations'
import { createMultiOrgFixture, type ActorKey, type MultiOrgFixture, type Reply } from '../helpers/multi-org-fixture'
import { concretePath } from '../org-isolation/entry-points/gate'
import { writeRequest } from '../org-isolation/entry-points/probes'
import { httpRows, type EntryRow } from '../org-isolation/entry-points/rows'

vi.mock('../../src/org/multi-org-mode', async (importOriginal) => {
  const mode = await importOriginal<typeof import('../../src/org/multi-org-mode')>()
  return { ...mode, isMultiOrgStrict: mode.isMultiOrgEnabled }
})

vi.mock('../../src/data-adapters/PLMAdapter', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/data-adapters/PLMAdapter')>()
  return { ...actual, PLMAdapter: class extends actual.PLMAdapter {
    async connect(): Promise<void> { throw new Error('Offline adapter') }
  } }
})

vi.mock('../../src/integrations/dingtalk/client', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/integrations/dingtalk/client')>()
  const { fakeDingTalkClient } = await import('../org-isolation/entry-points/fake-dingtalk')
  return { ...actual, ...fakeDingTalkClient(() => new actual.DingTalkBusinessError('Not an issued code', null)) }
})

const url = process.env.DATABASE_URL
if (!url && process.env.EXPECT_DB === '1') throw new Error('DATABASE_URL is required when EXPECT_DB=1')
const closed = httpRows().filter(row => isClosedSurface(row.path!))
// One route of every closed mount, a GET where there is one: the gate looks only at the start of a path.
const samples = CLOSED_SURFACE_MOUNTS.map(mount => {
  const routes = closed.filter(row => row.kind === 'route' && (row.path === mount || row.path!.startsWith(mount + '/')))
  return routes.find(row => row.method === 'GET') ?? routes[0]!
})
const platform = httpRows().filter(row => row.family === 'MX-34' && row.target === 'platform')
const actors = ['aMember', 'aAdmin'] as const
const disabled = [404, 'SURFACE_DISABLED_IN_MULTI_ORG']

describe.skipIf(!url)('strict mode HTTP surfaces', () => {
  let fx: MultiOrgFixture
  const view = randomUUID()
  // Express binds this method when each route is registered. Authentication and the session gate still run.
  const route = (express as unknown as { Route: { prototype: { dispatch(): void } } }).Route
  const serve = route.prototype.dispatch
  const dispatch = vi.spyOn(route.prototype, 'dispatch')
  beforeAll(async () => {
    fx = await createMultiOrgFixture(url!)
    await fx.db.query("INSERT INTO views (id, type, name) VALUES ($1, 'kanban', $2)", [view, fx.objects.b.marker])
  }, 600_000)
  afterAll(async () => {
    vi.restoreAllMocks()
    await fx?.close()
  }, 120_000)

  function ask(actor: ActorKey | null, row: EntryRow) {
    const { method, headers } = writeRequest(row)
    return fx.call(actor, method, concretePath(row.path!), { headers, body: method === 'GET' ? undefined : {} })
  }

  it('reports active sample plugins as incompatible with strict mode', async () => {
    const reply = await fx.call('aAdmin', 'GET', '/api/admin/directory/sources/readiness')
    expect(reply.status).toBe(200)
    expect(reply.data.data.strictMode).toMatchObject({
      ready: false,
      activePlugins: expect.arrayContaining(['hello-world', 'plugin-test-a', 'plugin-test-b', 'sample-basic', 'plugin-view-gantt', 'plugin-audit-logger']),
      pluginsToDisable: ['hello-world', 'plugin-test-a', 'plugin-test-b', 'sample-basic'],
    })
  })

  it('reports from the running server that every closed surface stands behind the gate', async () => {
    const { data } = await fx.call('aAdmin', 'GET', '/api/admin/directory/sources/readiness')
    const { closedSurfaces } = data.data.strictMode
    expect(closedSurfaces).toMatchObject({ gateMounted: true, servedBeforeGate: [], met: true })
    // The mounts it names are those of the closed rows, no more and no fewer.
    const mountOf = (path: string) => closedSurfaces.mounts.find((mount: string) => path === mount || path.startsWith(mount + '/'))
    expect(closed.filter(row => !mountOf(row.path!)).map(row => row.key)).toEqual([])
    expect(closedSurfaces.mounts.filter((mount: string) => !closed.some(row => mountOf(row.path!) === mount))).toEqual([])
  })

  it('advertises the gate only in strict mode', async () => {
    expect((await fx.call('aMember', 'GET', '/api/auth/me')).data.data.features.multiOrgStrict).toBe(true)
  })

  it('keeps authentication ahead of the closure, including a tunneled DELETE', async () => {
    for (const row of closed) {
      const reply = await ask(null, row)
      if (row.auth === 'session') expect.soft(reply.status, row.key).toBe(401)
      // The embedded pages have no session: the sign-in gate lets them through, this one does not.
      else expect.soft([reply.status, reply.code], row.key).toEqual(disabled)
    }
  })

  // [what is unusual, whether the router serves any of these at all, the paths, the method unless it is the row's own]
  it.each<[string, boolean, (path: string) => string[], string?]>([
    ['upper case and a trailing slash', true, path => [path.toUpperCase() + '/']],
    // Each of the first four slashes in turn: that reaches past every closed mount.
    ['a doubled slash', true, path => [...path.matchAll(/\//g)].slice(0, 4)
      .map(({ index }) => path.slice(0, index) + '/' + path.slice(index))],
    ['an encoded letter or slash', false, path => [
      path.replace(/^\/api\/(.)/, (_all, letter: string) => '/api/%' + letter.charCodeAt(0).toString(16)),
      path.replace(/^\/api\//, '/api%2F'),
    ]],
    ['HEAD', true, path => [path], 'HEAD'],
    ['OPTIONS', false, path => [path], 'OPTIONS'],
  ])('closes every path the router serves when it is asked with %s', async (_name, serves, write, method) => {
    const requests = samples.flatMap(row => write(concretePath(row.path!)).map(path => [method ?? row.method!, path] as const))
    const replies = async () => {
      const all: Reply[] = []
      for (const [verb, path] of requests) all.push(await fx.call('aAdmin', verb, path))
      return all
    }
    // Compatibility mode tells what the router serves: no handler runs, every route answers 299.
    vi.stubEnv('MULTI_ORG_ENABLED', 'false')
    dispatch.mockImplementation(((_req: Request, res: Response) => { res.sendStatus(299) }) as never)
    const served = (await replies().finally(() => {
      dispatch.mockImplementation(serve)
      vi.unstubAllEnvs()
    })).map(reply => reply.status === 299)
    expect(served.includes(true)).toBe(serves)

    dispatch.mockClear()
    const answers = await replies()
    const passed = requests.filter((_request, at) => served[at]
      && !(answers[at]!.status === 404 && (method === 'HEAD' || answers[at]!.code === disabled[1])))
    expect.soft(passed.map(request => request.join(' '))).toEqual([])
    expect(dispatch.mock.calls.length).toBe(0)
  }, 120_000)

  it('leaves neighboring paths alone', async () => {
    expect((await fx.call('aMember', 'GET', '/api/workflow-mock/status')).status).toBe(200)
  })

  it.each(platform.map(row => [row.key, row] as const))('%s requires a platform administrator', async (_key, row) => {
    for (const actor of ['aMember', 'delegate'] as const) expect.soft((await ask(actor, row)).status, actor).toBe(403)
  })

  it.each(actors)('does not read or change legacy objects for %s', async actor => {
    const path = '/api/views/' + view + '/config'
    for (const method of ['GET', 'PUT'] as const) {
      const reply = await fx.call(actor, method, path, { body: method === 'GET' ? undefined : { name: 'changed' } })
      expect.soft([reply.status, reply.code]).toEqual(disabled)
      expect.soft(reply.text).not.toContain(fx.objects.b.marker)
    }
    expect((await fx.db.query('SELECT name, config FROM views WHERE id = $1', [view])).rows)
      .toEqual([{ name: fx.objects.b.marker, config: {} }])
  })

  it.each(closed.map(row => [row.key, row] as const))('%s is closed before dispatch', async (key, row) => {
    for (const actor of actors) {
      dispatch.mockClear()
      const reply = await ask(actor, row)
      expect.soft([reply.status, reply.code], actor).toEqual(disabled)
      expect.soft(dispatch.mock.calls.length, key).toBe(0)
    }
  })

  // The bus is one for the deployment: whoever may subscribe is sent the events of every organization, and whoever may
  // publish fires the rules of every organization.
  it('takes no part in the events of the deployment, for a platform administrator either', async () => {
    const counts = async () => (await fx.db.query(`SELECT (SELECT count(*)::int FROM event_subscriptions) AS subscriptions,
      (SELECT count(*)::int FROM event_store WHERE event_name = 'multitable.record.updated') AS events,
      (SELECT count(*)::int FROM event_replays) AS replays`)).rows
    const before = await counts()
    const event = { eventName: 'multitable.record.updated', payload: { sheetId: fx.objects.b.ids.sheet, secret: fx.objects.b.marker } }
    for (const [actor, method, path, body] of [
      ['aAdmin', 'POST', '/subscribe', { subscriberId: 'outside', eventPattern: '*', webhookUrl: 'http://127.0.0.1:9/hook' }],
      ['bAdmin', 'POST', '/emit', event], ['aAdmin', 'POST', '/emit', event],
      ['aAdmin', 'POST', '/replay', { criteria: { event_pattern: '%' }, reason: 'outside' }],
      ['aAdmin', 'DELETE', '/subscribe/' + randomUUID(), undefined],
      ['aAdmin', 'GET', '', undefined], ['aAdmin', 'GET', '/stats', undefined], ['aAdmin', 'GET', '/types', undefined],
    ] as const) {
      const reply = await fx.call(actor, method, '/api/events' + path, { body })
      expect.soft([reply.status, reply.code], `${method} ${path}`).toEqual(disabled)
    }
    expect(await counts()).toEqual(before)
  })

  it('refuses a confirmed administrative restore without consuming the confirmation or updating the view', async () => {
    const snapshot = randomUUID()
    const path = '/api/admin/snapshots/' + snapshot + '/restore'
    const name = async () => (await fx.db.query('SELECT name FROM views WHERE id = $1', [view])).rows[0].name
    await fx.db.query('INSERT INTO snapshots (id, view_id, name, created_by) VALUES ($1, $2, $3, $4)',
      [snapshot, view, 'view snapshot', fx.users.bMember])
    await fx.db.query(`INSERT INTO snapshot_items (snapshot_id, item_type, item_id, data)
      VALUES ($1, 'view', $2, to_jsonb($3::text))`, [snapshot, view, JSON.stringify({ name: 'restored' })])
    try {
      vi.stubEnv('MULTI_ORG_ENABLED', 'false')
      const challenge = await fx.call('aAdmin', 'POST', path, { body: {} })
      expect(challenge.code).toBe('SAFETY_CHECK_REQUIRED')
      const token = challenge.data.confirmation.token
      const confirm = await fx.call('aAdmin', 'POST', '/api/admin/safety/confirm', {
        body: { token, typedConfirmation: 'restore_snapshot', acknowledged: true },
      })
      expect(confirm.status).toBe(200)
      const restore = () => fx.call('aAdmin', 'POST', path, { headers: { 'x-safety-token': token }, body: {} })
      vi.stubEnv('MULTI_ORG_ENABLED', 'true')
      const refused = await restore()
      expect.soft([refused.status, refused.code]).toEqual(disabled)
      expect.soft(await name()).toBe(fx.objects.b.marker)
      vi.stubEnv('MULTI_ORG_ENABLED', 'false')
      expect((await restore()).status).toBe(200)
      expect(await name()).toBe('restored')
    } finally {
      vi.unstubAllEnvs()
    }
  })

  it('refuses to deploy a change and to roll one back without touching the change, its snapshot or the view', async () => {
    const [before, after, change] = [randomUUID(), randomUUID(), randomUUID()]
    for (const [id, name, parent] of [[before, 'rolled back', null], [after, 'deployed', before]] as const) {
      await fx.db.query('INSERT INTO snapshots (id, view_id, name, created_by, parent_snapshot_id) VALUES ($1, $2, $3, $4, $5)',
        [id, view, name, fx.users.bMember, parent])
      await fx.db.query(`INSERT INTO snapshot_items (snapshot_id, item_type, item_id, data)
        VALUES ($1, 'view', $2, to_jsonb($3::text))`, [id, view, JSON.stringify({ name })])
    }
    await fx.db.query(`INSERT INTO change_requests (id, snapshot_id, title, change_type, target_environment, status, requested_by)
      VALUES ($1, $2, 'change', 'config', 'staging', 'approved', $3)`, [change, after, fx.users.bMember])
    const state = async () => (await fx.db.query(`SELECT (SELECT to_jsonb(v) FROM views v WHERE v.id::text = $1::text) AS view,
        (SELECT to_jsonb(c) FROM change_requests c WHERE c.id = $2::text) AS change,
        (SELECT jsonb_agg(to_jsonb(s) ORDER BY s.id) FROM snapshots s WHERE s.view_id::text = $1::text) AS snapshots,
        (SELECT count(*)::int FROM snapshot_restore_log l WHERE l.snapshot_id::text = ANY($3::text[])) AS restores,
        (SELECT count(*)::int FROM change_history h WHERE h.entity_id = $2::text) AS history`, [view, change, [before, after]])).rows[0]
    const steps = [['deploy', {}, 'deployed'], ['rollback', { reason: 'wrong' }, 'rolled_back']] as const
    try {
      for (const [step, body, status] of steps) {
        const ask = () => fx.call('aAdmin', 'POST', `/api/changes/${change}/${step}`, { body })
        const kept = await state()
        vi.stubEnv('MULTI_ORG_ENABLED', 'true')
        const refused = await ask()
        expect.soft([refused.status, refused.code], step).toEqual(disabled)
        expect.soft(await state(), step).toEqual(kept)
        // The same request does all of it in compatibility mode, so there was something to refuse.
        vi.stubEnv('MULTI_ORG_ENABLED', 'false')
        const reply = await ask()
        expect(reply.status, reply.text).toBe(200)
        const done = await state()
        expect([done.change.status, done.view.name]).toEqual([status, step === 'deploy' ? 'deployed' : 'rolled back'])
      }
    } finally {
      vi.unstubAllEnvs()
      await fx.db.query('UPDATE views SET name = $2, config = $3 WHERE id = $1', [view, fx.objects.b.marker, {}])
    }
  })

  it('keeps compatibility responses for both roles', async () => {
    vi.stubEnv('MULTI_ORG_ENABLED', 'false')
    try {
      expect((await fx.call('aMember', 'GET', '/api/auth/me')).data.data.features).not.toHaveProperty('multiOrgStrict')
      expect(Object.keys(CLOSED_SURFACE_CASES).sort()).toEqual(closed.map(row => row.key).sort())
      for (const row of closed) {
        const answers: string[] = []
        for (const actor of actors) {
          const reply = await ask(actor, row)
          answers.push([reply.status, reply.code].filter(Boolean).join(' '))
        }
        expect.soft(answers, row.key).toEqual(CLOSED_SURFACE_CASES[row.key])
      }
    } finally {
      vi.unstubAllEnvs()
    }
  }, 120_000)
})
