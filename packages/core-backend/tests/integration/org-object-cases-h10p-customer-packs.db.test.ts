/**
 * MO-H10-P: whose customer pack it is. A pack carries one customer's columns and option dictionaries, and installing it
 * writes the options into the caller's own table. The deployment binds packs to organizations; a pack without a binding
 * is `default`'s. Here `a` is `default`, and each organization has one pack for the main table and one for a sandbox
 * table of its own. The deployment's one table action is bound to `a`'s sandbox table, and the allowlist also holds a
 * table no pack declares.
 *
 * The cases run in the order written.
 */
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { createMultiOrgFixture, type ActorKey, type MultiOrgFixture, type Reply } from '../helpers/multi-org-fixture'
import { ROOT, ensureCanonical } from '../org-isolation/object-cases/h10p-prep-world'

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

const SANDBOX = 'plm_stock_preparation_sandbox_h10p'
const UNCLAIMED = `${SANDBOX}_unclaimed`
const pack = (packId: string, field: string, extra: Record<string, unknown> = {}): Record<string, unknown> => ({
  packId, packVersion: 1,
  extensionFields: [{ id: field, label: `${packId} column`, type: 'select', ownership: 'plm_system' }],
  optionSets: [{ fieldId: field, options: [{ value: `10 - ${packId}-dictionary` }] }],
  ...extra,
})
const OWN = {
  a: { main: 'h10p-alpha-pack', box: 'h10p-alpha-box', boxObject: `${SANDBOX}_alpha`, mark: /alpha/i },
  b: { main: 'h10p-bravo-pack', box: 'h10p-bravo-box', boxObject: `${SANDBOX}_bravo`, mark: /bravo/i },
} as const
const PACKS = {
  [OWN.a.main]: pack(OWN.a.main, 'ext_alphaGrade'),
  [OWN.a.box]: pack(OWN.a.box, 'ext_alphaBox', { targetObjectId: OWN.a.boxObject }),
  [OWN.b.main]: pack(OWN.b.main, 'ext_bravoGrade'),
  [OWN.b.box]: pack(OWN.b.box, 'ext_bravoBox', { targetObjectId: OWN.b.boxObject }),
}

describe.skipIf(!url)('MO-H10-P: a customer pack belongs to one organization', () => {
  let fx: MultiOrgFixture
  let directory: string

  beforeAll(async () => {
    directory = await mkdtemp(path.join(tmpdir(), 'h10p-pack-orgs-'))
    const packs = path.join(directory, 'customer-packs.json')
    const bindings = path.join(directory, 'customer-pack-orgs.json')
    await writeFile(packs, JSON.stringify(PACKS))
    vi.stubEnv('INTEGRATION_CORE_STOCK_PREPARATION_CUSTOMER_PACKS_PATH', packs)
    vi.stubEnv('INTEGRATION_CORE_STOCK_PREPARATION_CUSTOMER_PACK_ORGS_PATH', bindings)
    vi.stubEnv('STOCK_PREP_SANDBOX_MODE', 'true')
    vi.stubEnv('STOCK_PREP_SANDBOX_TARGET_OBJECT_IDS', `${OWN.a.boxObject},${UNCLAIMED}`)
    vi.stubEnv('INTEGRATION_CORE_STOCK_PREPARATION_TABLE_ACTIONS_JSON', JSON.stringify([{
      actionId: 'plm.stock-preparation.pull-bom.v1', source: { externalSystemId: 'plm', kind: 'data-source:sql-readonly' },
      target: {
        sheetId: 'sheet_h10p_alpha_box', objectId: OWN.a.boxObject,
        fieldIdMap: { projectNo: 'fld_h10p_no', idempotencyKey: 'fld_h10p_key' },
      },
      extensionFieldIds: ['ext_alphaBox'],
    }]))
    vi.stubEnv('MULTITABLE_MANAGED_TABLE_RELABEL_ENABLED', 'true')
    fx = await createMultiOrgFixture(url!, {
      // `a`'s main pack is left unbound; `a`'s box pack is bound to it by name.
      beforeStart: orgs => writeFile(bindings, JSON.stringify({
        bindings: [
          { packId: OWN.a.box, orgId: orgs.a },
          { packId: OWN.b.main, orgId: orgs.b },
          { packId: OWN.b.box, orgId: orgs.b },
        ],
      })),
    })
    await ensureCanonical(fx, 'a')
    await ensureCanonical(fx, 'b')
  }, 600_000)

  afterAll(async () => {
    await fx?.close()
    await rm(directory, { recursive: true, force: true })
    vi.unstubAllEnvs()
  }, 120_000)

  const get = (actor: ActorKey, route: string): Promise<Reply> => fx.call(actor, 'GET', ROOT + route)
  const post = (actor: ActorKey, route: string, body: unknown): Promise<Reply> => fx.call(actor, 'POST', ROOT + route, { body })
  const ok = (reply: Reply): any => {
    expect(reply.status, reply.text.slice(0, 500)).toBeLessThan(300)
    return reply.data.data
  }
  /** Columns anywhere that hold this pack's dictionary value. */
  const holding = async (packId: string): Promise<number> =>
    (await fx.db.query('SELECT count(*)::int AS n FROM meta_fields WHERE property::text LIKE $1', [`%10 - ${packId}-dictionary%`])).rows[0].n
  const SIDES = [['aAdmin', 'a', 'b'], ['bAdmin', 'b', 'a']] as const

  it('lists only the packs of the caller\'s organization', async () => {
    for (const [actor, own] of SIDES) {
      const listed = ok(await get(actor, '/customer-packs'))
      expect(listed.packs.map((entry: { packId: string }) => entry.packId), actor).toEqual([OWN[own].box, OWN[own].main])
      expect(listed.packCount).toBe(2)
    }
  })

  it('reports nothing of another organization\'s packs in the preflight', async () => {
    for (const [actor, own, other] of SIDES) {
      const reply = await get(actor, '/preflight')
      const { checks } = ok(reply)
      expect([...checks.customerPacks.packIds].sort(), actor).toEqual([OWN[own].box, OWN[own].main])
      expect(reply.text, actor).not.toMatch(OWN[other].mark)
      expect(reply.text, actor).toMatch(OWN[own].mark)
    }
  })

  it('names no table of another organization in the preflight, whether project sheets are on or off', async () => {
    for (const projectSheets of ['false', 'true']) {
      vi.stubEnv('MULTITABLE_STOCK_PREP_PROJECT_SHEETS_ENABLED', projectSheets)
      const reply = await get('bAdmin', '/preflight')
      const { checks } = ok(reply)
      expect(reply.text, projectSheets).not.toMatch(OWN.a.mark)
      expect(reply.text, projectSheets).not.toContain(UNCLAIMED)
      expect(checks.sandboxWriteAuthorization.allowlist, projectSheets).toEqual([])
      // Its own table is still asked for, beside whatever the value holds now.
      expect(reply.text, projectSheets).toContain(OWN.b.boxObject)
      const own = ok(await get('aAdmin', '/preflight'))
      expect(own.checks.sandboxWriteAuthorization.allowlist, projectSheets).toEqual([OWN.a.boxObject])
    }
    delete process.env.MULTITABLE_STOCK_PREP_PROJECT_SHEETS_ENABLED
  })

  it('names no column of another organization\'s pack where a project sheet cannot be made', async () => {
    vi.stubEnv('MULTITABLE_STOCK_PREP_PROJECT_SHEETS_ENABLED', 'true')
    const REFUSED = [409, 'STOCK_PREPARATION_PROJECT_TARGET_PACK_INCOMPLETE']
    const theirs = await post('bAdmin', '/projects/H10P-PACK-NEW/target', { purpose: 'pull' })
    expect([theirs.status, theirs.data?.error?.code], theirs.text).toEqual(REFUSED)
    expect(theirs.text).not.toMatch(OWN.a.mark)
    expect(theirs.data.error.details.missingExtensionFields).toEqual([])
    // The column's own organization is told which one it is.
    const own = await post('aAdmin', '/projects/H10P-PACK-NEW/target', { purpose: 'pull' })
    expect([own.status, own.data?.error?.code], own.text).toEqual(REFUSED)
    expect(own.data.error.details.missingExtensionFields).toEqual(['ext_alphaBox'])
    delete process.env.MULTITABLE_STOCK_PREP_PROJECT_SHEETS_ENABLED
  })

  it('answers another organization\'s pack as it answers a pack nobody configured, and writes nothing', async () => {
    for (const [actor, own, other] of SIDES) {
      for (const theirs of [OWN[other].main, OWN[other].box]) {
        const before = await holding(theirs)
        for (const action of ['dry-run', 'install'] as const) {
          const body = action === 'install' ? { mode: 'install' } : {}
          const foreign = await post(actor, `/customer-packs/${theirs}/${action}`, body)
          const nobodys = await post(actor, `/customer-packs/h10p-nobody-pack/${action}`, body)
          expect([foreign.status, foreign.data?.error?.code], `${actor} ${action} ${theirs}`).toEqual([403, 'CUSTOMER_PACK_NOT_ALLOWED'])
          expect(foreign.text.split(theirs).join('h10p-nobody-pack')).toBe(nobodys.text)
          expect(foreign.status).toBe(nobodys.status)
        }
        expect(await holding(theirs), `${actor} wrote ${theirs}`).toBe(before)
      }
      // Each installs its own, which is what shows the refusals above were about the organization.
      expect((await post(actor, `/customer-packs/${OWN[own].main}/dry-run`, {})).status, actor).toBe(200)
      const installed = await post(actor, `/customer-packs/${OWN[own].main}/install`, { mode: 'install' })
      expect(installed.status, installed.text.slice(0, 500)).toBe(201)
      expect(installed.data.data.projectId).toBe(`${fx.orgs[own]}:integration-core`)
      expect(await holding(OWN[own].main)).toBe(1)
    }
    for (const [actor, own, other] of SIDES) {
      const ledger = ok(await get(actor, '/customer-packs/installs'))
      expect(ledger.installs.map((entry: { packId: string }) => entry.packId), actor).toEqual([OWN[own].main])
      expect(JSON.stringify(ledger)).not.toMatch(OWN[other].mark)
    }
  }, 120_000)

  // A sandbox table id travels hashed here, so the tables are counted: each has one, and not the other's.
  it('previews the Chinese headers without another organization\'s tables', async () => {
    const sandboxes: string[][] = []
    for (const [actor] of SIDES) {
      const { tables } = ok(await post(actor, '/managed-tables/relabel-zh', {}))
      const mine = tables.filter((table: { kind: string }) => table.kind === 'sandbox')
      // Its own pack's table and the entry no pack declares, both looked for in its own project.
      expect(mine, actor).toHaveLength(2)
      sandboxes.push(mine.map((table: { objectIdHash: string }) => table.objectIdHash))
    }
    expect(sandboxes[0]!.filter(hash => sandboxes[1]!.includes(hash))).toHaveLength(1)
  })
})
