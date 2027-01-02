/**
 * MO-H10-P: the customer-pack rehearsal (MX-40). It writes nothing and names only the deployment's own pack, so the
 * runner's write shape would pass whatever it answered: what has to be shown is whose sheet it read.
 */
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { createMultiOrgFixture, type ActorKey, type MultiOrgFixture, type Reply } from '../helpers/multi-org-fixture'
import { PACKS, PACK_ID, ROOT, ensureCanonical } from '../org-isolation/object-cases/h10p-prep-world'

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

describe.skipIf(!url)('MO-H10-P: stock preparation customer pack rehearsal', () => {
  let fx: MultiOrgFixture
  let directory: string

  beforeAll(async () => {
    directory = await mkdtemp(path.join(tmpdir(), 'h10p-packs-'))
    const packs = path.join(directory, 'customer-packs.json')
    await writeFile(packs, JSON.stringify(PACKS))
    vi.stubEnv('INTEGRATION_CORE_STOCK_PREPARATION_CUSTOMER_PACKS_PATH', packs)
    fx = await createMultiOrgFixture(url!)
    // Both have the table the pack goes on, so that a rehearsal of either is answered.
    await ensureCanonical(fx, 'a')
    await ensureCanonical(fx, 'b')
  }, 600_000)

  afterAll(async () => {
    await fx?.close()
    await rm(directory, { recursive: true, force: true })
    vi.unstubAllEnvs()
  }, 120_000)

  const pack = (actor: ActorKey, action: 'dry-run' | 'install', body: unknown): Promise<Reply> =>
    fx.call(actor, 'POST', `${ROOT}/customer-packs/${PACK_ID}/${action}`, { body })
  const plan = async (actor: ActorKey): Promise<Record<string, unknown>> => {
    const reply = await pack(actor, 'dry-run', {})
    expect(reply.status, `${actor}: ${reply.text.slice(0, 400)}`).toBe(200)
    const { projectId, willCreateFieldIds, alreadyStampedFieldIds } = reply.data.data
    return { projectId, willCreateFieldIds, alreadyStampedFieldIds }
  }

  it('POST /api/integration/stock-preparation/customer-packs/:packId/dry-run', async () => {
    const fresh = { willCreateFieldIds: ['ext_h10pNote'], alreadyStampedFieldIds: [] }
    expect(await plan('aAdmin')).toEqual({ projectId: `${fx.orgs.a}:integration-core`, ...fresh })
    const installed = await pack('aAdmin', 'install', { mode: 'install' })
    expect(installed.status, installed.text.slice(0, 400)).toBe(201)
    expect(await plan('aAdmin'), 'the owner sees what is installed on their sheet').toEqual({
      projectId: `${fx.orgs.a}:integration-core`, willCreateFieldIds: [], alreadyStampedFieldIds: ['ext_h10pNote'],
    })
    // The pack is bound to no organization, so it is `default`'s: the same request from `b` is refused.
    const theirs = await pack('bAdmin', 'dry-run', {})
    expect([theirs.status, theirs.data?.error?.code], theirs.text.slice(0, 400)).toEqual([403, 'CUSTOMER_PACK_NOT_ALLOWED'])
  })
})
