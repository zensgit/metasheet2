/**
 * MO-H10-P, group `core`: the integration-core routes whose object cases do not fit the runner's shapes (MX-40). What
 * crosses here is an outbound call made with a stored system, a process counter, a row found by its content or its name,
 * or a write on the caller's own tables that names nothing. Each is asked by organization B about organization A and then
 * done by A itself, at the runner's strength: refused like ids nobody has or kept inside B, A's rows unmoved.
 */
import { randomUUID } from 'node:crypto'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { createMultiOrgFixture, type ActorKey, type MultiOrgFixture, type Reply } from '../helpers/multi-org-fixture'
import { aboutNobody, saysWithoutIds } from '../org-isolation/entry-points/probes'
import { fakeK3, type FakeK3 } from '../org-isolation/object-cases/h10p-core-world'

// The seal open, as MO-S3 will leave it (see org-entry-points-matrix.db.test.ts).
vi.mock('../../src/org/multi-org-mode', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/org/multi-org-mode')>()
  return {
    ...actual,
    isMultiOrgStrict: (env: NodeJS.ProcessEnv = process.env, options: { buildCompleteOverride?: boolean } = {}): boolean =>
      actual.isMultiOrgStrict(env, { buildCompleteOverride: options.buildCompleteOverride ?? true }),
  }
})

const url = process.env.DATABASE_URL
if (!url && process.env.EXPECT_DB === '1') throw new Error('DATABASE_URL is required when EXPECT_DB=1')

const ROOT = '/api/integration'
const said = (reply: Reply): string => `${reply.status} ${reply.text.slice(0, 400)}`

describe.skipIf(!url)('MO-H10-P object cases: integration-core (core, routes outside the runner)', () => {
  let fx: MultiOrgFixture
  let k3: FakeK3
  /** A stored K3 system of each organization, made through the route, credentials and all. */
  const systems = { a: '', b: '' }

  beforeAll(async () => {
    k3 = await fakeK3()
    fx = await createMultiOrgFixture(url!)
    for (const [org, admin] of [['a', 'aAdmin'], ['b', 'bAdmin']] as const) {
      const made = await fx.call(admin, 'POST', `${ROOT}/external-systems`, { body: {
        name: `${fx.objects[org].marker} k3`, kind: 'erp:k3-wise-webapi', role: 'bidirectional', status: 'active',
        config: { baseUrl: k3.url }, credentials: { sessionId: 'synthetic-session' },
      } })
      if (made.status !== 201) throw new Error(`k3 system of ${org}: ${said(made)}`)
      systems[org] = made.data.data.id
    }
  }, 600_000)

  afterAll(async () => {
    await fx?.close()
    await k3?.close()
  }, 120_000)

  /** `ask(id)` by someone whose organization the system is not of: 404 as for a system nobody has, nothing sent. */
  async function refusedLikeNobody(who: ActorKey, id: string, ask: (id: string, query: string) => Promise<Reply>): Promise<void> {
    const before = k3.calls.length
    const reply = await ask(id, '')
    expect(reply.status, `${who}: ${said(reply)}`).toBe(404)
    expect(saysWithoutIds(reply), `${who}: a system nobody has is answered otherwise`).toBe(saysWithoutIds(await ask(aboutNobody(id), '')))
    const named = await ask(id, `?tenantId=${fx.orgs.a}`)
    if (who !== 'aAdmin') expect([named.status, named.code], `${who} naming A: ${said(named)}`).toEqual([403, 'TENANT_MISMATCH'])
    expect(k3.calls.length, `${who}: something was sent with that system`).toBe(before)
  }

  const smokeBody = { presetId: 'k3wise.material-detail.v1', key: 'M-001' }
  const smoke = (who: ActorKey) => (id: string, query: string) =>
    fx.call(who, 'POST', `${ROOT}/external-systems/${id}/read-smoke${query}`, { body: smokeBody })

  const probeBody = (systemId: string) => ({
    config: {
      version: 1, systemId, requiredKind: 'erp:k3-wise-webapi', object: 'material', mode: 'single_record',
      readPath: '/K3API/Material/GetDetail', readMethod: 'POST', operations: ['read'], keyField: 'FNumber', containerPaths: ['Data'],
    },
    inputs: { key: 'M-001' },
  })
  const probe = (who: ActorKey) => (id: string, query: string) =>
    fx.call(who, 'POST', `${ROOT}/external-systems/${id}/read-source-probe${query}`, { body: probeBody(id) })

  it.each([
    ['POST /api/integration/external-systems/:id/read-smoke', smoke],
    ['POST /api/integration/external-systems/:id/read-source-probe', probe],
  ] as const)('MX-40 %s', async (_key, route) => {
    for (const who of ['bMember', 'bAdmin'] as const) await refusedLikeNobody(who, systems.a, route(who))
    await refusedLikeNobody('aAdmin', systems.b, route('aAdmin'))
    // The owner of each system reads through it, and that read does leave.
    for (const [who, id] of [['aAdmin', systems.a], ['bAdmin', systems.b]] as const) {
      const before = k3.calls.length
      const reply = await route(who)(id, '')
      expect(reply.status, `${who}: ${said(reply)}`).toBe(200)
      expect(k3.calls.slice(before).filter(path => path.startsWith('/K3API/Material/GetDetail')), said(reply)).toHaveLength(1)
    }
  })

  it('MX-40 GET /api/integration/internal/k3-wise/call-audit', async () => {
    const counts = async (who: ActorKey): Promise<Record<string, number>> => {
      const reply = await fx.call(who, 'GET', `${ROOT}/internal/k3-wise/call-audit`)
      expect(reply.status, `${who}: ${said(reply)}`).toBe(200)
      return reply.data.data.counts
    }
    const before = { a: await counts('aAdmin'), b: await counts('bAdmin') }
    const read = await smoke('aAdmin')(systems.a, '')
    expect(read.status, said(read)).toBe(200)
    // A's call is counted for A and for nobody else.
    expect((await counts('aAdmin')).materialGetDetail).toBe(before.a.materialGetDetail! + 1)
    expect(await counts('bAdmin')).toEqual(before.b)
    const named = await fx.call('bAdmin', 'GET', `${ROOT}/internal/k3-wise/call-audit?tenantId=${fx.orgs.a}`)
    expect([named.status, named.code], said(named)).toEqual([403, 'TENANT_MISMATCH'])
  })

  it('MX-40 POST /api/integration/bridge-agent-checklists', async () => {
    const save = (who: ActorKey) => fx.call(who, 'POST', `${ROOT}/bridge-agent-checklists`, { body: { checklist: {
      schemaVersion: 1,
      operations: [{ op: 'add_readonly_object', objectName: `obj_${fx.objects.a.marker}`, fieldKeys: [] }],
    } } })
    const ofA = async () => ({
      checklists: (await fx.db.query(`SELECT to_jsonb(t) AS row FROM integration_bridge_agent_checklists t
        WHERE t.tenant_id = $1 ORDER BY t.id`, [fx.orgs.a])).rows,
      audit: (await fx.db.query(`SELECT to_jsonb(t) AS row FROM integration_bridge_agent_checklist_audit t
        WHERE t.tenant_id = $1 ORDER BY t.id`, [fx.orgs.a])).rows,
    })
    const first = await save('aMember')
    expect(first.status, said(first)).toBe(201)
    const mine = first.data.data.id as string
    const before = await ofA()
    // The store reuses the version that has the same content. The same content sent by B must not find A's.
    const theirs = await save('bMember')
    expect([theirs.status, theirs.data?.data?.reused, theirs.data?.data?.tenantId], said(theirs)).toEqual([201, false, fx.orgs.b])
    expect(theirs.data.data.id).not.toBe(mine)
    const again = await save('bAdmin')
    expect([again.status, again.data?.data?.id], said(again)).toEqual([200, theirs.data.data.id])
    expect(await ofA()).toEqual(before)
    const own = await save('aMember')
    expect([own.status, own.data?.data?.id, own.data?.data?.reused], said(own)).toEqual([200, mine, true])
  })

  it('MX-40 POST /api/integration/templates', async () => {
    const id = randomUUID()
    const name = `${fx.objects.a.marker}-template`
    const upsert = (who: ActorKey, body: object, query = '') =>
      fx.call(who, 'POST', `${ROOT}/templates${query}`, { body: { targetKind: 'metasheet:multitable', ...body } })
    const ofA = async () => (await fx.db.query(`SELECT to_jsonb(t) AS row FROM integration_templates t
      WHERE t.tenant_id = $1 ORDER BY t.id`, [fx.orgs.a])).rows
    const made = await upsert('aMember', { id, name })
    expect(made.status, said(made)).toBe(201)
    const before = await ofA()
    for (const who of ['bMember', 'bAdmin'] as const) {
      // By A's id: not A's row to write.
      const byId = await upsert(who, { id, name: 'taken over' })
      expect(byId.status, `${who}: ${said(byId)}`).toBeGreaterThanOrEqual(400)
      const named = await upsert(who, { id, name: 'taken over' }, `?tenantId=${fx.orgs.a}`)
      expect([named.status, named.code], said(named)).toEqual([403, 'TENANT_MISMATCH'])
    }
    // By A's name: a template of B's own.
    const byName = await upsert('bMember', { name, description: 'of B' })
    expect([byName.status, byName.data?.data?.tenantId], said(byName)).toEqual([201, fx.orgs.b])
    expect(byName.data.data.id).not.toBe(id)
    expect(await ofA()).toEqual(before)
    const own = await upsert('aMember', { id, name: 'renamed by its owner' })
    expect(own.status, said(own)).toBe(201)
    expect((await fx.db.query('SELECT name, tenant_id FROM integration_templates WHERE id = $1', [id])).rows)
      .toEqual([{ name: 'renamed by its owner', tenant_id: fx.orgs.a }])
  })

  /** The field properties of every plugin table the organization's integration project has. */
  const tables = async (org: string) => (await fx.db.query(`SELECT f.id, f.property FROM meta_fields f
    JOIN plugin_multitable_object_registry o ON o.sheet_id = f.sheet_id WHERE o.project_id = $1 ORDER BY f.id`,
  [`${org}:integration-core`])).rows

  it('MX-40 POST /api/integration/field-options/sync', async () => {
    const { a, b } = fx.orgs
    for (const admin of ['aAdmin', 'bAdmin'] as const) {
      const ensured = await fx.call(admin, 'POST', `${ROOT}/stock-preparation/target/ensure`, { body: {} })
      expect([200, 201], `${admin}: ${said(ensured)}`).toContain(ensured.status)
    }
    const value = (org: 'a' | 'b') => `opt-${fx.objects[org].marker}`
    const sync = (who: ActorKey, org: 'a' | 'b', extra: object = {}) => fx.call(who, 'POST', `${ROOT}/field-options/sync`, {
      body: { presetId: 'preset.stock-preparation.v1', optionSets: { material_type: [{ value: value(org) }] }, ...extra },
    })
    const before = await tables(a)
    expect(before.length).toBeGreaterThan(0)
    const named = await sync('bAdmin', 'b', { projectId: `${a}:integration-core` })
    expect([named.status, named.code], said(named)).toEqual([403, 'TENANT_MISMATCH'])
    const theirs = await sync('bAdmin', 'b')
    expect(theirs.status, said(theirs)).toBe(200)
    expect(await tables(a)).toEqual(before)
    expect(JSON.stringify(await tables(b))).toContain(value('b'))
    const ofB = await tables(b)
    const own = await sync('aAdmin', 'a')
    expect(own.status, said(own)).toBe(200)
    expect(JSON.stringify(await tables(a))).toContain(value('a'))
    expect(await tables(b)).toEqual(ofB)
  }, 300_000)

  it('MX-40 POST /api/integration/staging/install', async () => {
    const { a, b } = fx.orgs
    const staging = ['plm_raw_items', 'standard_materials', 'bom_cleanse', 'integration_exceptions', 'integration_run_log']
    const installed = async (org: string) => (await fx.db.query(`SELECT o.object_id, base.org_id
      FROM plugin_multitable_object_registry o JOIN meta_sheets s ON s.id = o.sheet_id JOIN meta_bases base ON base.id = s.base_id
      WHERE o.project_id = $1 AND o.object_id = ANY($2) ORDER BY o.object_id`, [`${org}:integration-core`, staging])).rows
    const install = (who: ActorKey, body: object = {}) => fx.call(who, 'POST', `${ROOT}/staging/install`, { body })
    const all = (org: string) => [...staging].sort().map(object_id => ({ object_id, org_id: org }))
    expect(await installed(a)).toEqual([])
    const named = await install('bMember', { projectId: `${a}:integration-core` })
    expect([named.status, named.code], said(named)).toEqual([403, 'TENANT_MISMATCH'])
    const theirs = await install('bMember')
    expect(await installed(a), `b installed into a's project: ${said(theirs)}`).toEqual([])
    expect([theirs.status, theirs.data?.data?.projectId], said(theirs)).toEqual([201, `${b}:integration-core`])
    expect(await installed(b)).toEqual(all(b))
    const own = await install('aMember')
    expect([own.status, own.data?.data?.projectId], said(own)).toEqual([201, `${a}:integration-core`])
    expect(await installed(a)).toEqual(all(a))
  }, 300_000)
})
