/**
 * MO-H10-P: the reference to the last fill of a stock-preparation project sheet, with two organizations that use the same
 * project numbers and the same drawing numbers. Each reads only what its own sheets hold; the other's sheets and record
 * ids are answered like ones nobody has, also for its administrator and for a person who has moved over.
 */
import { randomBytes, randomUUID } from 'node:crypto'
import { createRequire } from 'node:module'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { getObjectFieldId, getObjectSheetId, getObjectViewId } from '../../src/multitable/provisioning'
import { createMultiOrgFixture, type ActorKey, type MultiOrgFixture, type ObjectSet } from '../helpers/multi-org-fixture'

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

const requirePlugin = createRequire(import.meta.url)
const { deriveStockPreparationProjectSheetObjectId } = requirePlugin(
  '../../../../plugins/plugin-integration-core/lib/stock-preparation-own-base.cjs',
)
const { buildStockPreparationTargetDescriptor } = requirePlugin(
  '../../../../plugins/plugin-integration-core/lib/stock-preparation-target-provisioning.cjs',
)

const DRAWING = 'H10P-DRAWING'
const MOUNTS = ['multitable', 'univer-meta'] as const
type Sheet = { id: string; viewId: string; field: (key: string) => string }
type Seeded = { target: Sheet; source: Sheet; targetRow: string; sourceRow: string; note: string; days: number }

describe.skipIf(!url)('MO-H10-P object cases: reference to the last fill, each organization on its own', () => {
  let fx: MultiOrgFixture
  let envBefore: string | undefined
  const seeded = {} as Record<'a' | 'b', Seeded>

  async function grant(sheet: Sheet, actor: ActorKey): Promise<void> {
    await fx.db.query(`INSERT INTO spreadsheet_permissions(sheet_id, user_id, subject_type, subject_id, perm_code)
      VALUES ($1, $2, 'user', $2, 'spreadsheet:write')`, [sheet.id, fx.users[actor]])
  }

  /** A registered project sheet of the set's organization, as the host and the plugin make one. */
  async function install(set: 'a' | 'b', projectNo: string): Promise<Sheet> {
    const org = fx.orgs[set]
    const projectId = `${org}:integration-core`
    const objectId: string = deriveStockPreparationProjectSheetObjectId(org, projectNo)
    const sheet: Sheet = {
      id: getObjectSheetId(projectId, objectId),
      viewId: getObjectViewId(projectId, objectId, 'prep-fill'),
      field: key => getObjectFieldId(projectId, objectId, key),
    }
    await fx.db.query('INSERT INTO meta_sheets (id, base_id, name) VALUES ($1, $2, $1)', [sheet.id, fx.objects[set].ids.base])
    await fx.db.query(`INSERT INTO meta_views (id, sheet_id, name, type, hidden_field_ids) VALUES ($1, $2, 'fill', 'grid', '[]')`,
      [sheet.viewId, sheet.id])
    await fx.db.query(`INSERT INTO plugin_multitable_object_registry (sheet_id, project_id, object_id, plugin_name)
      VALUES ($1, $2, $3, 'plugin-integration-core')`, [sheet.id, projectId, objectId])
    await fx.db.query(`INSERT INTO integration_stock_prep_project_target (id, tenant_id, project_no, sheet_id, object_id)
      VALUES ($1, $2, $3, $4, $5)`, [randomUUID(), org, projectNo, sheet.id, objectId])
    const template: Array<{ id: string; name: string; type: string; property: { stockPreparation: { ownership: string } } }> =
      buildStockPreparationTargetDescriptor({ locale: 'zh' }).fields
    const fields = template.map(({ id, name, type, property }) => ({
      id: sheet.field(id), name, type, property: {
        ...property,
        ...(property.stockPreparation.ownership === 'plm_system' ? { humanWriteLock: 'plm_system' } : {}),
      },
    }))
    await fx.db.query(`INSERT INTO meta_fields (id, sheet_id, name, type, property)
      SELECT id, $1, name, type, property FROM jsonb_to_recordset($2::jsonb) AS f(id text, name text, type text, property jsonb)`,
    [sheet.id, JSON.stringify(fields)])
    return sheet
  }

  async function row(sheet: Sheet, projectNo: string, values: Record<string, unknown>): Promise<string> {
    const id = `h10p-fh-${randomBytes(8).toString('hex')}`
    const cells = { projectNo, active: true, idempotencyKey: `part-${id}`, componentCode: DRAWING, componentSpec: 'S', ...values }
    const data = Object.fromEntries(Object.entries(cells).map(([key, value]) => [sheet.field(key), value]))
    await fx.db.query('INSERT INTO meta_records (id, sheet_id, data, version) VALUES ($1, $2, $3::jsonb, 1)',
      [id, sheet.id, JSON.stringify(data)])
    return id
  }

  async function seed(set: 'a' | 'b', days: number): Promise<Seeded> {
    const target = await install(set, 'H10P-FH-T')
    const source = await install(set, 'H10P-FH-S')
    const note = `note-of-${set}-${randomBytes(4).toString('hex')}`
    const actor: ActorKey = set === 'a' ? 'aMember' : 'bMember'
    await grant(target, actor)
    await grant(source, actor)
    return {
      target, source, note, days,
      targetRow: await row(target, 'H10P-FH-T', {}),
      sourceRow: await row(source, 'H10P-FH-S', { leadTimeDays: days, notes: note }),
    }
  }

  const preview = (actor: ActorKey, mount: string, sheet: Sheet, recordIds: string[], headers?: Record<string, string>) =>
    fx.call(actor, 'POST', `/api/${mount}/sheets/${sheet.id}/stock-prep-fill-history`, {
      headers, body: { recordIds, viewId: sheet.viewId },
    })

  /** What the preview of the organization's own target row has to show, and nothing else. */
  async function own(actor: ActorKey, set: 'a' | 'b'): Promise<void> {
    const mine = seeded[set]
    const other = seeded[set === 'a' ? 'b' : 'a']
    for (const mount of MOUNTS) {
      const reply = await preview(actor, mount, mine.target, [mine.targetRow])
      expect(reply.status, `${mount}: ${reply.text}`).toBe(200)
      expect(reply.data.data.rows[0].candidates, `${mount}: ${reply.text}`).toMatchObject([{
        projectNo: 'H10P-FH-S',
        values: { [mine.target.field('leadTimeDays')]: mine.days, [mine.target.field('notes')]: mine.note },
      }])
      expect(reply.data.data.rows[0].candidates, mount).toHaveLength(1)
      expect(reply.text.includes(other.note), `${mount}: the other organization's history: ${reply.text}`).toBe(false)
    }
  }

  /** Refused, and in the words for a sheet nobody has. */
  async function refused(actor: ActorKey, set: 'a', headers?: Record<string, string>): Promise<void> {
    const theirs = seeded[set]
    const nobody: Sheet = { id: `sheet_${randomUUID()}`, viewId: `view_${randomUUID()}`, field: () => '' }
    for (const mount of MOUNTS) {
      const reply = await preview(actor, mount, theirs.target, [theirs.targetRow], headers)
      const unknown = await preview(actor, mount, nobody, [randomUUID()], headers)
      expect([403, 404], `${actor} ${mount}: ${reply.status} ${reply.text}`).toContain(reply.status)
      expect(reply.text.includes(theirs.note), `${actor} ${mount}: ${reply.text}`).toBe(false)
      expect([reply.status, reply.code], `${actor} ${mount}: a sheet nobody has is answered otherwise`)
        .toEqual([unknown.status, unknown.code])
    }
  }

  beforeAll(async () => {
    envBefore = process.env.MULTITABLE_STOCK_PREP_PROJECT_SHEETS_ENABLED
    process.env.MULTITABLE_STOCK_PREP_PROJECT_SHEETS_ENABLED = 'true'
    fx = await createMultiOrgFixture(url!)
    seeded.a = await seed('a', 7)
    seeded.b = await seed('b', 11)
    // The person to be moved fills a's sheets while still there.
    await grant(seeded.a.target, 'moved')
    await grant(seeded.a.source, 'moved')
  }, 600_000)

  afterAll(async () => {
    await fx?.close()
    if (envBefore === undefined) delete process.env.MULTITABLE_STOCK_PREP_PROJECT_SHEETS_ENABLED
    else process.env.MULTITABLE_STOCK_PREP_PROJECT_SHEETS_ENABLED = envBefore
  }, 120_000)

  it('shows each organization its own history under the same project and drawing numbers', async () => {
    await own('aMember', 'a')
    await own('bMember', 'b')
    await own('moved', 'a')
  }, 120_000)

  it('refuses the sheet of the other organization to its member and its administrator', async () => {
    await refused('bMember', 'a')
    await refused('bMember', 'a', { 'x-tenant-id': fx.orgs.a })
    await refused('bAdmin', 'a')
  }, 120_000)

  it('answers a record of the other organization in a sheet of one\'s own as a record nobody has', async () => {
    const { target } = seeded.b
    const answer = async (recordId: string): Promise<unknown> => {
      const reply = await preview('bMember', 'multitable', target, [recordId])
      expect(reply.status, reply.text).toBe(200)
      expect(reply.text.includes(seeded.a.note), reply.text).toBe(false)
      const { recordId: _echo, ...rest } = reply.data.data.rows[0]
      return rest
    }
    expect(await answer(seeded.a.targetRow)).toEqual(await answer(randomUUID()))
    expect(await answer(seeded.a.sourceRow)).toEqual(await answer(randomUUID()))
  }, 120_000)

  it('refuses the sheets a person has left behind when they move to the other organization', async () => {
    await fx.moveMover()
    await refused('moved', 'a')
  }, 120_000)
})
