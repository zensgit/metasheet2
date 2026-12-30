import { randomUUID } from 'node:crypto'
import { expect, it, vi } from 'vitest'
import type { MultiOrgFixture, OrgKey } from './multi-org-fixture'

async function makeTarget({ db, orgs, users }: MultiOrgFixture, org: OrgKey) {
  const base = randomUUID()
  const sheet = randomUUID()
  const record = randomUUID()
  // Base write authority is explicit even when the platform administrator acts across organizations.
  await db.query('INSERT INTO meta_bases (id, name, org_id, owner_id) VALUES ($1, $1, $2, $3)', [base, orgs[org], users.aAdmin])
  await db.query('INSERT INTO meta_sheets (id, name, base_id) VALUES ($1, $1, $2)', [sheet, base])
  await db.query('INSERT INTO meta_records (id, sheet_id, data, version) VALUES ($1, $2, $3, 1)', [record, sheet, {}])
  return { base, sheet, record }
}

export function mirrorWallCases(get: () => MultiOrgFixture, setStrict: (strict: boolean) => void) {
  const modes = [
    { strict: true, org: 'b', refused: true },
    { strict: true, org: 'a', refused: false },
    { strict: false, org: 'b', refused: false },
  ] as const

  it.each(modes)('mirror add and remove in org $org, strict=$strict', async ({ org, strict, refused }) => {
    setStrict(strict)
    const fixture = get()
    const { db, call, objects } = fixture
    const source = objects.a.ids
    const target = await makeTarget(fixture, org)
    const forward = randomUUID()
    const mirror = randomUUID()
    await db.query(`INSERT INTO meta_fields (id, sheet_id, name, type, property, "order")
      VALUES ($1, $2, 'forward', 'link', $3, 1), ($4, $5, 'mirror', 'link', $6, 11)`, [
      forward, target.sheet, { foreignSheetId: source.sheet, foreignBaseId: source.base, twoWay: true, mirrorFieldId: mirror },
      mirror, source.sheet, { foreignSheetId: target.sheet, foreignBaseId: target.base, twoWay: true, mirrorFieldId: forward, mirrorOf: forward },
    ])
    vi.stubEnv('MULTITABLE_ENABLE_CROSSBASE_MIRROR_WRITE', 'true')
    try {
      for (const action of ['add', 'remove']) {
        if (action === 'remove' && refused) {
          await db.query('INSERT INTO meta_links (field_id, record_id, foreign_record_id) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING', [forward, target.record, source.record])
        }
        const send = (foreignRecordId: string) => call('aAdmin', 'POST', '/api/multitable/crossbase/mirror-link', {
          body: { sheetId: source.sheet, fieldId: mirror, recordId: source.record, targetBaseId: target.base, foreignRecordId, action },
        })
        if (strict) {
          const unknown = await send(randomUUID())
          const foreign = await send(refused ? target.record : objects.b.ids.record!)
          expect([foreign.status, foreign.text], action).toEqual([unknown.status, unknown.text])
          expect(foreign).toMatchObject(refused
            ? { status: 422, code: 'MIRROR_PAIRING_INVALID' }
            : { status: 403, code: 'MIRROR_LINK_TARGET_UNAVAILABLE' })
          expect((await db.query('SELECT 1 FROM meta_links WHERE field_id = $1', [forward])).rowCount).toBe(Number(action === 'remove'))
        }
        if (!refused) {
          const reply = await send(target.record)
          expect(reply.status, reply.text).toBe(200)
        }
        const edges = await db.query('SELECT * FROM meta_links WHERE field_id = $1', [forward])
        expect.soft(edges.rowCount, action).toBe(Number((action === 'add') !== refused))
      }
    } finally {
      vi.unstubAllEnvs()
      await db.query('DELETE FROM meta_fields WHERE id = ANY($1::text[])', [[mirror, forward]])
    }
  })

  it.each(modes)('automation mutation in org $org, strict=$strict', async ({ org, strict, refused }) => {
    setStrict(strict)
    const fixture = get()
    const { db, users, objects } = fixture
    const source = objects.a.ids
    const target = await makeTarget(fixture, org)
    const { AutomationExecutor } = await import('../../src/multitable/automation-executor')
    const { EventBus } = await import('../../src/integration/events/event-bus')
    const { poolManager } = await import('../../src/integration/db/connection-pool')
    const pool = poolManager.get()
    const executor = new AutomationExecutor({
      eventBus: new EventBus(), queryFn: pool.query.bind(pool), transaction: handler => pool.transaction(handler),
    })
    for (const sheetId of refused ? [target.sheet, randomUUID()] : [target.sheet]) {
      const targetIds = { targetSheetId: sheetId, targetBaseId: target.base, targetRecordId: target.record }
      for (const action of [
        { type: 'create_record', config: { sheetId, targetBaseId: target.base } },
        { type: 'update_record', config: { ...targetIds, fields: { value: 'new' } } },
        { type: 'lock_record', config: { ...targetIds, locked: true } },
        { type: 'lock_record', config: { ...targetIds, locked: false } },
        { type: 'delete_record', config: targetIds },
      ] as const) {
        const execution = await executor.execute({
          id: randomUUID(), name: action.type, enabled: true, sheetId: source.sheet, createdBy: users.aAdmin, createdAt: new Date().toISOString(),
          trigger: { type: 'record.created', config: {} }, actions: [action],
        }, { sheetId: source.sheet, recordId: source.record, actorId: users.aAdmin, data: {} })
        const step = execution.steps[0]
        if (refused) {
          expect(step, action.type).toMatchObject({
            status: 'failed', error: `Cross-base write target sheet ${sheetId} is missing or soft-deleted (no resolvable base)`,
          })
          const records = await db.query('SELECT id, version, data, locked FROM meta_records WHERE sheet_id = $1', [target.sheet])
          expect(records.rows).toEqual([{ id: target.record, version: 1, data: {}, locked: false }])
        } else expect(step?.status, step?.error).toBe('success')
      }
    }
    if (!refused) {
      const records = await db.query('SELECT id FROM meta_records WHERE sheet_id = $1', [target.sheet])
      expect(records.rowCount).toBe(1)
      expect(records.rows[0].id).not.toBe(target.record)
    }
  })
}
