/**
 * MO-H10-P: the conflict policies of a project sheet (MX-40). A dedicated case: the route answers an organization that
 * has no such project 409, which the shared runner does not take as the refusal of a read.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { createMultiOrgFixture, type ActorKey, type MultiOrgFixture, type Reply } from '../helpers/multi-org-fixture'
import { aboutNobody, injectOrg, saysWithoutIds } from '../org-isolation/entry-points/probes'
import { ACTION_ENV, BASE, expectSaved, project, savePolicies } from '../org-isolation/object-cases/h10p-actions'
import { rowOf } from '../org-isolation/object-cases/runner'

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

const KEY = 'GET /api/integration/table-actions/:actionId/conflict-policies'

describe.skipIf(!url)('MO-H10-P: conflict policies of a project of another organization', () => {
  let fx: MultiOrgFixture

  beforeAll(async () => {
    for (const [name, value] of Object.entries(ACTION_ENV)) vi.stubEnv(name, value)
    fx = await createMultiOrgFixture(url!)
  }, 600_000)

  afterAll(async () => {
    await fx?.close()
    vi.unstubAllEnvs()
  }, 120_000)

  const policiesOf = (projectNo: string): string => `${BASE}/conflict-policies?projectNo=${projectNo}`

  async function refused(actor: ActorKey, projectNo: string, status: number, code: string, named?: string): Promise<void> {
    const ask = (one: string): Promise<Reply> => {
      const target = { url: policiesOf(one), byId: true, closedQuery: false }
      const { url: sent, headers } = named ? injectOrg(target, named) : { url: target.url, headers: {} }
      return fx.call(actor, 'GET', sent, { headers })
    }
    const reply = await ask(projectNo)
    expect([reply.status, reply.code], `${actor}: ${reply.text}`).toEqual([status, code])
    const unknown = aboutNobody(policiesOf(projectNo)).split('projectNo=')[1]!
    expect(unknown).not.toBe(projectNo)
    expect(saysWithoutIds(reply), `${actor}: a project nobody has is answered otherwise`).toBe(saysWithoutIds(await ask(unknown)))
  }

  it(`${rowOf(KEY).caseId} is read by the organization of the project sheet only`, async () => {
    const a = await project(fx, 'a')
    const b = await project(fx, 'b')
    const mover = await project(fx, 'mover')
    await savePolicies(fx, 'a', a)
    await savePolicies(fx, 'b', b)
    await savePolicies(fx, 'mover', mover)
    await expectSaved(fx, 'aMember', a)
    await expectSaved(fx, 'bMember', b)
    await expectSaved(fx, 'moved', mover)
    await fx.moveMover()

    for (const actor of ['bMember', 'bAdmin'] as const) {
      await refused(actor, a.projectNo!, 409, 'STOCK_PREPARATION_PROJECT_ABSENT')
      await refused(actor, a.projectNo!, 403, 'TENANT_MISMATCH', fx.orgs.a)
    }
    await refused('aAdmin', b.projectNo!, 409, 'STOCK_PREPARATION_PROJECT_ABSENT')
    await refused('moved', mover.projectNo!, 409, 'STOCK_PREPARATION_PROJECT_ABSENT')
  }, 300_000)
})
