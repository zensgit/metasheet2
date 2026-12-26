/**
 * T9 config/schema-change history recording — real DB. Mutations append meta_config_revisions rows IN the mutation's
 * transaction (diff-first; no-op records nothing). Read-only: this slice only RECORDS — no read API/gate yet. Runs
 * only with DATABASE_URL.
 */
import express, { type Express } from 'express'
import request, { type Response } from 'supertest'
import { afterAll, beforeAll, beforeEach, describe, expect, test, vi } from 'vitest'

import { poolManager } from '../../src/integration/db/connection-pool'
import { univerMetaRouter } from '../../src/routes/univer-meta'
import { holdAfter, holdViewRow, raceParkedOrSettled, tracked, useWriterFencePinnedOff, withWriterFenceOn } from '../utils/field-row-race-harness'

const describeIfDatabase = process.env.DATABASE_URL ? describe : describe.skip
const TS = Date.now()
const BASE = `base_cr_${TS}`
const SHEET = `sheet_cr_${TS}`
const ACTOR = `user_cr_${TS}`
const SUBJECT = `user_cr_subject_${TS}`

const q = (sql: string, params: unknown[]) => poolManager.get().query(sql, params)
const MANAGER_PERMS = ['multitable:read', 'multitable:write', 'multitable:manage', 'multitable:manage-schema']
let actorPerms = MANAGER_PERMS
let app: Express
const createField = (body: Record<string, unknown>) => request(app).post('/api/multitable/fields').send({ sheetId: SHEET, ...body })
const updateField = (fieldId: string, body: Record<string, unknown>) => request(app).patch(`/api/multitable/fields/${fieldId}`).send(body)
const deleteField = (fieldId: string) => request(app).delete(`/api/multitable/fields/${fieldId}`)
const createView = (body: Record<string, unknown>) => request(app).post('/api/multitable/views').send({ sheetId: SHEET, name: 'View', ...body })
const updateView = (viewId: string, body: Record<string, unknown>) => request(app).patch(`/api/multitable/views/${viewId}`).send(body)
const deleteView = (viewId: string) => request(app).delete(`/api/multitable/views/${viewId}`)
const putSheetPermission = (accessLevel: string) => request(app).put(`/api/multitable/sheets/${SHEET}/permissions/user/${SUBJECT}`).send({ accessLevel })
const putFieldPermission = (fieldId: string, body: Record<string, unknown>) =>
  request(app).put(`/api/multitable/sheets/${SHEET}/field-permissions/${fieldId}/user/${SUBJECT}`).send(body)
const putViewPermission = (viewId: string, permission: string) =>
  request(app).put(`/api/multitable/views/${viewId}/permissions/user/${SUBJECT}`).send({ permission })
const putRowDeny = (enabled: boolean) => request(app).put(`/api/multitable/sheets/${SHEET}/row-level-read-deny`).send({ enabled })
const putConditionalRules = (rules: unknown[]) => request(app).put(`/api/multitable/sheets/${SHEET}/conditional-rules`).send({ rules })
const patchFormShare = (viewId: string, body: Record<string, unknown>) =>
  request(app).patch(`/api/multitable/sheets/${SHEET}/views/${viewId}/form-share`).send(body)
const regenerateFormShare = (viewId: string) =>
  request(app).post(`/api/multitable/sheets/${SHEET}/views/${viewId}/form-share/regenerate`).send({})
const grantActorSheetAdmin = () => q(
  `INSERT INTO spreadsheet_permissions (sheet_id, subject_type, subject_id, perm_code)
   VALUES ($1, 'user', $2, 'spreadsheet:admin')`,
  [SHEET, ACTOR],
)
const permissionEntityId = (scope: 'field' | 'sheet' | 'view', parts: string[]) => `${scope}:${JSON.stringify(parts)}`
const configRevs = async (entityId?: string) => (await q(
  `SELECT entity_type, entity_id, action, before, after, changed_keys, batch_id, actor_id
   FROM meta_config_revisions WHERE sheet_id = $1 ${entityId ? 'AND entity_id = $2' : ''} ORDER BY created_at DESC, id DESC`,
  entityId ? [SHEET, entityId] : [SHEET],
)).rows as Array<{ entity_type: string; entity_id: string; action: string; before: any; after: any; changed_keys: string[]; batch_id: string | null; actor_id: string | null }>

describeIfDatabase('multitable config-revisions recording — T9-R1 (real DB)', () => {
  beforeAll(async () => {
    app = express()
    app.use(express.json())
    // canManageFields now requires multitable:manage-schema (src/multitable/manage-schema-permission.ts)
    app.use((req, _res, next) => { ;(req as any).user = { id: ACTOR, roles: ['owner'], perms: actorPerms }; next() })
    app.use('/api/multitable', univerMetaRouter())
    await q('INSERT INTO meta_bases (id, name) VALUES ($1,$2)', [BASE, 'CR Base'])
    await q('INSERT INTO meta_sheets (id, base_id, name) VALUES ($1,$2,$3)', [SHEET, BASE, 'CR Sheet'])
    await q("INSERT INTO users (id, password_hash) VALUES ($1,'x') ON CONFLICT (id) DO NOTHING", [ACTOR])
    await q("INSERT INTO users (id, password_hash) VALUES ($1,'x') ON CONFLICT (id) DO NOTHING", [SUBJECT])
    await grantActorSheetAdmin()
  })

  afterAll(async () => {
    await q('DELETE FROM meta_config_revisions WHERE sheet_id = $1', [SHEET]).catch(() => {})
    await q('DELETE FROM meta_view_permissions WHERE view_id IN (SELECT id FROM meta_views WHERE sheet_id = $1)', [SHEET]).catch(() => {})
    await q('DELETE FROM field_permissions WHERE sheet_id = $1', [SHEET]).catch(() => {})
    await q('DELETE FROM spreadsheet_permissions WHERE sheet_id = $1', [SHEET]).catch(() => {})
    for (const t of ['meta_views', 'meta_fields', 'meta_records']) await q(`DELETE FROM ${t} WHERE sheet_id = $1`, [SHEET]).catch(() => {})
    await q('DELETE FROM meta_sheets WHERE id = $1', [SHEET]).catch(() => {})
    await q('DELETE FROM meta_bases WHERE id = $1', [BASE]).catch(() => {})
    await q('DELETE FROM users WHERE id = $1', [ACTOR]).catch(() => {})
    await q('DELETE FROM users WHERE id = $1', [SUBJECT]).catch(() => {})
  })

  beforeEach(async () => {
    await q('DELETE FROM meta_config_revisions WHERE sheet_id = $1', [SHEET])
    await q('DELETE FROM meta_view_permissions WHERE view_id IN (SELECT id FROM meta_views WHERE sheet_id = $1)', [SHEET]).catch(() => {})
    await q('DELETE FROM field_permissions WHERE sheet_id = $1', [SHEET]).catch(() => {})
    await q('DELETE FROM spreadsheet_permissions WHERE sheet_id = $1', [SHEET]).catch(() => {})
    await grantActorSheetAdmin()
    await q('DELETE FROM meta_views WHERE sheet_id = $1', [SHEET])
    await q('DELETE FROM meta_fields WHERE sheet_id = $1', [SHEET])
    await q("UPDATE meta_sheets SET row_level_read_permissions_enabled = false, conditional_read_rules = '[]'::jsonb WHERE id = $1", [SHEET])
  })

  test('sentinel: DATABASE_URL set', () => { expect(process.env.DATABASE_URL).toBeTruthy() })

  test('field CREATE → one config-revision (entity field, action create, after=config, all keys, actor)', async () => {
    const res = await createField({ name: 'Title', type: 'string' })
    expect(res.status).toBe(201)
    const fid = res.body?.data?.field?.id
    const revs = await configRevs(fid)
    expect(revs.length).toBe(1)
    expect(revs[0]).toMatchObject({ entity_type: 'field', entity_id: fid, action: 'create', actor_id: ACTOR })
    expect(revs[0].before).toBeNull()
    expect(revs[0].after).toMatchObject({ name: 'Title', type: 'string' })
    expect(revs[0].changed_keys.sort()).toEqual(['name', 'order', 'property', 'type'])
    expect(revs[0].batch_id).toBeTruthy()
  })

  test('a new field is listed even when the read that follows its create fails', async () => {
    const listed = async () => (await request(app).get(`/api/multitable/view?sheetId=${SHEET}`))
      .body?.data?.fields?.map((field: { name: string }) => field.name)
    await createField({ name: 'First', type: 'string' })
    expect(await listed()).toEqual(['First']) // now the list is cached

    const pool = poolManager.get()
    const query = pool.query.bind(pool)
    const spy = vi.spyOn(pool, 'query').mockImplementation(((sql: string, ...rest: never[]) =>
      sql === 'SELECT id, name, type, property, "order" FROM meta_fields WHERE id = $1'
        ? Promise.reject(new Error('connection lost'))
        : query(sql, ...rest)) as never)
    try {
      expect((await createField({ name: 'Second', type: 'string' })).status).toBe(500)
    } finally {
      spy.mockRestore()
    }
    expect(await listed()).toEqual(['First', 'Second'])
  })

  test('field RENAME → action update, changed_keys=[name] only, before/after the name', async () => {
    const fid = (await createField({ name: 'Old', type: 'string' })).body?.data?.field?.id
    await q('DELETE FROM meta_config_revisions WHERE sheet_id = $1', [SHEET]) // isolate the update
    const res = await updateField(fid, { name: 'New' })
    expect(res.status).toBe(200)
    const revs = await configRevs(fid)
    expect(revs.length).toBe(1)
    expect(revs[0]).toMatchObject({ action: 'update' })
    expect(revs[0].changed_keys).toEqual(['name'])
    expect(revs[0].before).toMatchObject({ name: 'Old' })
    expect(revs[0].after).toMatchObject({ name: 'New' })
  })

  // F8A: the pair must be ON the lossless whitelist the route now enforces
  // (src/multitable/field-retype-whitelist.ts) — number → text is; the old text → number
  // direction is exactly what that whitelist refuses with 400 FIELD_RETYPE_NOT_LOSSLESS.
  // What this test pins (a type change records a revision with changed_keys ∋ type) is unchanged.
  test('field RETYPE → action update, changed_keys includes type', async () => {
    const fid = (await createField({ name: 'Num', type: 'number' })).body?.data?.field?.id
    await q('DELETE FROM meta_config_revisions WHERE sheet_id = $1', [SHEET])
    await updateField(fid, { type: 'string' })
    const revs = await configRevs(fid)
    expect(revs.length).toBe(1)
    expect(revs[0].action).toBe('update')
    expect(revs[0].changed_keys).toContain('type')
  })

  test('field NO-OP update (rename to the same name) records NOTHING', async () => {
    const fid = (await createField({ name: 'Same', type: 'string' })).body?.data?.field?.id
    await q('DELETE FROM meta_config_revisions WHERE sheet_id = $1', [SHEET])
    await updateField(fid, { name: 'Same' })
    expect((await configRevs(fid)).length).toBe(0) // empty diff → no spam
  })

  test('field DELETE → action delete, before=config, after=null, batch_id (for the R2 cascade)', async () => {
    const fid = (await createField({ name: 'Gone', type: 'string' })).body?.data?.field?.id
    await q('DELETE FROM meta_config_revisions WHERE sheet_id = $1', [SHEET])
    await deleteField(fid)
    const revs = await configRevs(fid)
    expect(revs.length).toBe(1)
    expect(revs[0].action).toBe('delete')
    expect(revs[0].before).toMatchObject({ name: 'Gone', type: 'string' })
    expect(revs[0].after).toBeNull()
    expect(revs[0].batch_id).toBeTruthy()
  })

  test('deterministic order + no record-value leakage (config-only columns)', async () => {
    const a = (await createField({ name: 'A', type: 'string' })).body?.data?.field?.id
    const b = (await createField({ name: 'B', type: 'string' })).body?.data?.field?.id
    const revs = await configRevs()
    expect(revs.length).toBe(2)
    expect(revs[0].entity_id).toBe(b) // most-recent first (created_at DESC, id DESC)
    expect(revs[1].entity_id).toBe(a)
    // structure-only: the row carries config keys, never a record-data column
    for (const r of revs) expect(Object.keys(r.after ?? {}).sort()).toEqual(['name', 'order', 'property', 'type'])
  })

  test('MIDDLE INSERT: create at order 0 shifts existing fields — each shift recorded under ONE batchId', async () => {
    const a = (await createField({ name: 'A', type: 'string' })).body?.data?.field?.id // order 0
    const b = (await createField({ name: 'B', type: 'string' })).body?.data?.field?.id // order 1
    await q('DELETE FROM meta_config_revisions WHERE sheet_id = $1', [SHEET])
    const c = (await createField({ name: 'C', type: 'string', order: 0 })).body?.data?.field?.id // insert at front → A,B shift +1
    const revs = await configRevs()
    expect(revs.length).toBe(3) // C create + A,B order shifts (previously only C was recorded — the [P2] gap)
    const byId = Object.fromEntries(revs.map((r) => [r.entity_id, r]))
    expect(byId[c].action).toBe('create')
    expect(byId[a]).toMatchObject({ action: 'update' }); expect(byId[a].changed_keys).toEqual(['order'])
    expect(byId[a].before).toMatchObject({ order: 0 }); expect(byId[a].after).toMatchObject({ order: 1 })
    expect(byId[b].before).toMatchObject({ order: 1 }); expect(byId[b].after).toMatchObject({ order: 2 })
    expect(new Set(revs.map((r) => r.batch_id)).size).toBe(1) // one logical operation = one batchId
  })

  test('REORDER: moving a field shifts the fields between it — each recorded under ONE batchId', async () => {
    const a = (await createField({ name: 'A', type: 'string' })).body?.data?.field?.id // 0
    const b = (await createField({ name: 'B', type: 'string' })).body?.data?.field?.id // 1
    const c = (await createField({ name: 'C', type: 'string' })).body?.data?.field?.id // 2
    await q('DELETE FROM meta_config_revisions WHERE sheet_id = $1', [SHEET])
    await updateField(a, { order: 2 }) // A 0→2 ; B,C shift -1
    const revs = await configRevs()
    expect(revs.length).toBe(3) // A update + B,C shifts
    const byId = Object.fromEntries(revs.map((r) => [r.entity_id, r]))
    expect(byId[a].action).toBe('update'); expect(byId[a].changed_keys).toContain('order')
    expect(byId[b].changed_keys).toEqual(['order']); expect(byId[c].changed_keys).toEqual(['order'])
    expect(new Set(revs.map((r) => r.batch_id)).size).toBe(1)
  })

  describe('PATCH /fields takePlaceOf: a move to where another field stands', () => {
    useWriterFencePinnedOff()
    const LOCK_SQL = 'SELECT id, "order" FROM meta_fields WHERE sheet_id = $1 ORDER BY id FOR NO KEY UPDATE'
    const fid = (tag: string) => `fld_${tag}_${TS}`
    const move = (tag: string, onto: string) => updateField(fid(tag), { takePlaceOf: fid(onto) })
    async function seed(orders: Record<string, number>) {
      await q('DELETE FROM meta_fields WHERE sheet_id = $1', [SHEET])
      await q('DELETE FROM meta_config_revisions WHERE sheet_id = $1', [SHEET])
      for (const [tag, order] of Object.entries(orders)) {
        await q(`INSERT INTO meta_fields (id, sheet_id, name, type, property, "order") VALUES ($1,$2,$3,'string','{}'::jsonb,$4)`, [fid(tag), SHEET, `F ${tag}`, order])
      }
    }
    /** The columns as the sheet shows them: [tag, stored number]. */
    const shown = async () => ((await q('SELECT id, "order" FROM meta_fields WHERE sheet_id = $1 ORDER BY "order", id', [SHEET])).rows as Array<{ id: string; order: number }>)
      .map((row) => [row.id.split('_')[1], row.order] as [string, number])
    const numbered = (tags: string[]) => tags.map((tag, index) => [tag, index])

    test('distinct, shared and gapped numbers, every field onto every other: stored as dropped, numbered 0..n-1, each changed field in one batch', async () => {
      for (const start of [{ a: 0, b: 1, c: 2, d: 3 }, { a: 0, b: 0, c: 0, d: 0 }, { a: 0, b: 1, c: 1, d: 5 }, { d: 2, b: 7, c: 7, a: 40 }]) {
        await seed(start)
        const tags = (await shown()).map(([tag]) => tag)
        for (const from of tags) for (const onto of tags) {
          if (from === onto) continue
          await seed(start)
          const label = `${JSON.stringify(start)} ${from}->${onto}`
          const wanted = [...tags]
          wanted.splice(tags.indexOf(onto), 0, ...wanted.splice(tags.indexOf(from), 1))
          const res = await move(from, onto)
          expect(res.status, label).toBe(200)
          expect(res.body.data.field.order, label).toBe(wanted.indexOf(from))
          expect(await shown(), label).toEqual(numbered(wanted))
          const revs = await configRevs()
          const changes = Object.fromEntries(revs.map((r) => [r.entity_id.split('_')[1], [r.before.order, r.after.order]]))
          const expected = Object.entries(start).map(([tag, order]) => [tag, [order, wanted.indexOf(tag)]] as const).filter(([, [was, is]]) => was !== is)
          expect(changes, label).toEqual(Object.fromEntries(expected))
          expect(revs.every((r) => r.action === 'update' && r.changed_keys.join() === 'order' && r.actor_id === ACTOR), label).toBe(true)
          expect(new Set(revs.map((r) => r.batch_id)).size, label).toBe(1)
        }
      }
    })

    test('fields that share a number are shown in the order a move starts from', async () => {
      // Stored in the opposite order of their ids, so that the table's own row order would show them reversed.
      await seed({ d: 0, c: 0, b: 0, a: 0 })
      const view = await request(app).get('/api/multitable/view').query({ sheetId: SHEET })
      expect((view.body.data.fields as Array<{ id: string }>).map((field) => field.id)).toEqual(['a', 'b', 'c', 'd'].map(fid))
      expect((await move('b', 'a')).status).toBe(200)
      expect(await shown()).toEqual(numbered(['b', 'a', 'c', 'd']))
    })

    test('a field this member cannot see keeps its place between the others', async () => {
      await seed({ a: 0, b: 1, x: 1, c: 2 })
      await q('INSERT INTO field_permissions (sheet_id, field_id, subject_type, subject_id, visible, read_only) VALUES ($1,$2,$3,$4,false,true)', [SHEET, fid('x'), 'user', ACTOR])
      expect((await move('c', 'b')).status).toBe(200)
      expect(await shown()).toEqual(numbered(['a', 'c', 'b', 'x']))
      expect((await move('a', 'b')).status).toBe(200)
      expect(await shown()).toEqual(numbered(['c', 'b', 'a', 'x']))
    })

    test('refused: no other field of this sheet, order in the same request, a member who may not manage fields', async () => {
      const otherSheet = `${SHEET}_other`
      const start = { a: 0, b: 0, c: 4 }
      await seed(start)
      await q('INSERT INTO meta_sheets (id, base_id, name) VALUES ($1,$2,$3)', [otherSheet, BASE, 'CR Other'])
      try {
        await q(`INSERT INTO meta_fields (id, sheet_id, name, type, property, "order") VALUES ($1,$2,'F far','string','{}'::jsonb,1)`, [fid('far'), otherSheet])
        for (const body of [{ takePlaceOf: fid('gone') }, { takePlaceOf: fid('far') }, { takePlaceOf: fid('a') }, { takePlaceOf: fid('c'), order: 2 }]) {
          const res = await updateField(fid('a'), body)
          expect([res.status, res.body.error?.code], JSON.stringify(body)).toEqual([400, 'VALIDATION_ERROR'])
        }
        actorPerms = ['multitable:read', 'multitable:write']
        await q('DELETE FROM spreadsheet_permissions WHERE sheet_id = $1', [SHEET])
        expect((await move('a', 'c')).status).toBe(403)
      } finally {
        actorPerms = MANAGER_PERMS
        await q('DELETE FROM meta_sheets WHERE id = $1', [otherSheet])
      }
      expect(await shown()).toEqual(Object.entries(start))
      expect(await configRevs()).toEqual([])
    })

    test('a move that arrives during another one waits for it and starts from the order it stored', async () => {
      await seed({ a: 0, b: 0, c: 0, d: 0 })
      const hold = holdAfter(LOCK_SQL)
      try {
        const first = tracked(() => move('d', 'a'))
        const pid = await hold.reached()
        const second = tracked(() => move('a', 'c'))
        expect(await raceParkedOrSettled({ blockerPid: pid, queryText: LOCK_SQL, settled: second.settled })).toBe('parked')
        hold.release()
        expect([(await first.promise).status, (await second.promise).status]).toEqual([200, 200])
      } finally {
        hold.restore()
      }
      expect(await shown()).toEqual(numbered(['d', 'b', 'c', 'a']))
    })

    // Both renumber the later fields after their first field-row lock, so a move in between must find every row taken.
    test.each([
      ['a field is being deleted', 'DELETE FROM meta_fields WHERE id = $1', () => deleteField(fid('b')), ['a', 'c']],
      ['another field gets a new number', 'UPDATE meta_fields SET "order" = "order" - 1 WHERE sheet_id = $1 AND "order" > $2 AND "order" <= $3 AND id <> $4 RETURNING id, "order"', () => updateField(fid('a'), { order: 2 }), ['b', 'a', 'c']],
    ] as Array<[string, string, () => ReturnType<typeof deleteField>, string[]]>)('a move that arrives while %s waits for it, and both succeed', async (what, heldSql, other, wanted) => {
      await seed(what === 'a field is being deleted' ? { c: 0, b: 1, a: 2 } : { a: 0, b: 1, c: 2 })
      const hold = holdAfter(heldSql)
      try {
        const first = tracked(other)
        const pid = await hold.reached()
        const second = tracked(() => (what === 'a field is being deleted' ? move('c', 'a') : move('a', 'c')))
        expect(await raceParkedOrSettled({ blockerPid: pid, queryText: LOCK_SQL, settled: second.settled })).toBe('parked')
        hold.release()
        expect([(await first.promise).status, (await second.promise).status]).toEqual([200, 200])
      } finally {
        hold.restore()
      }
      expect((await shown()).map(([tag]) => tag)).toEqual(wanted)
    })

    test.each([
      ['a delete', () => deleteField(fid('a')), [['b', 0], ['c', 1]]],
      ['a new number', () => updateField(fid('a'), { order: 0 }), [['a', 0], ['b', 1], ['c', 2]]],
      // Already there once the move is stored: nothing is left to shift.
      ['the number the move gives it', () => updateField(fid('a'), { order: 2 }), [['b', 0], ['c', 1], ['a', 2]]],
    ] as Array<[string, () => ReturnType<typeof deleteField>, Array<[string, number]>]>)('%s that waited for a move starts from the order the move stored', async (_what, other, wanted) => {
      await seed({ a: 0, b: 1, c: 2 })
      const hold = holdAfter(LOCK_SQL)
      try {
        const first = tracked(() => move('a', 'c'))
        const pid = await hold.reached()
        const second = tracked(other)
        expect(await raceParkedOrSettled({ blockerPid: pid, queryText: LOCK_SQL, settled: second.settled })).toBe('parked')
        hold.release()
        expect([(await first.promise).status, (await second.promise).status]).toEqual([200, 200])
      } finally {
        hold.restore()
      }
      expect(await shown()).toEqual(wanted)
    })

    test('many moves at once all succeed and leave one valid order', async () => {
      await seed({ a: 0, b: 0, c: 1, d: 1, e: 9 })
      const moves = [['a', 'e'], ['e', 'a'], ['b', 'd'], ['d', 'b'], ['c', 'a'], ['a', 'c'], ['e', 'b'], ['d', 'a']]
      const results = await Promise.all(moves.map(([from, onto]) => move(from, onto)))
      expect(results.map((res) => res.status)).toEqual(moves.map(() => 200))
      const after = await shown()
      expect(after.map(([, order]) => order)).toEqual([0, 1, 2, 3, 4])
      expect(after.map(([tag]) => tag).sort()).toEqual(['a', 'b', 'c', 'd', 'e'])
    })

    test('reverting the recorded changes brings the numbers from before the move back', async () => {
      const start = { a: 0, b: 0, c: 3, d: 9 }
      await seed(start)
      expect((await move('d', 'b')).status).toBe(200)
      const revs = (await q('SELECT id FROM meta_config_revisions WHERE sheet_id = $1', [SHEET])).rows as Array<{ id: string }>
      expect(revs).toHaveLength(2) // d 9→1, b 0→2; a and c keep their numbers
      for (const { id: revisionId } of revs) {
        const preview = await request(app).post(`/api/multitable/sheets/${SHEET}/config-restore-preview`).send({ revisionId })
        expect(preview.body.data?.preview, JSON.stringify(preview.body)).toMatchObject({ driftConflict: false })
        const done = await request(app).post(`/api/multitable/sheets/${SHEET}/config-restore-execute`).send({ revisionId, previewToken: preview.body.data.previewToken })
        expect(done.status, JSON.stringify(done.body)).toBe(200)
      }
      expect(await shown()).toEqual(Object.entries(start))
    })
  })

  test('DELETE shift: deleting a middle field shifts later fields -1 — recorded under ONE batchId', async () => {
    const a = (await createField({ name: 'A', type: 'string' })).body?.data?.field?.id // 0
    const b = (await createField({ name: 'B', type: 'string' })).body?.data?.field?.id // 1
    const c = (await createField({ name: 'C', type: 'string' })).body?.data?.field?.id // 2
    await q('DELETE FROM meta_config_revisions WHERE sheet_id = $1', [SHEET])
    await deleteField(b) // B deleted (order 1) ; C shifts 2→1
    const revs = await configRevs()
    expect(revs.length).toBe(2) // B delete + C shift
    const byId = Object.fromEntries(revs.map((r) => [r.entity_id, r]))
    expect(byId[b].action).toBe('delete')
    expect(byId[c].changed_keys).toEqual(['order'])
    expect(byId[c].before).toMatchObject({ order: 2 }); expect(byId[c].after).toMatchObject({ order: 1 })
    expect(new Set(revs.map((r) => r.batch_id)).size).toBe(1)
    void a // a unused beyond setup
  })

  test('field permission create/update/delete records the changed subject grant only', async () => {
    const fid = (await createField({ name: 'Secured', type: 'string' })).body?.data?.field?.id
    const entityId = permissionEntityId('field', [fid, 'user', SUBJECT])
    await q('DELETE FROM meta_config_revisions WHERE sheet_id = $1', [SHEET])

    expect((await putFieldPermission(fid, { visible: false, readOnly: true })).status).toBe(200)
    let revs = await configRevs(entityId)
    expect(revs.length).toBe(1)
    expect(revs[0]).toMatchObject({ entity_type: 'permission', action: 'create', actor_id: ACTOR })
    expect(revs[0].before).toBeNull()
    expect(revs[0].after).toMatchObject({ fieldId: fid, subjectType: 'user', subjectId: SUBJECT, visible: false, readOnly: true })

    await q('DELETE FROM meta_config_revisions WHERE sheet_id = $1', [SHEET])
    expect((await putFieldPermission(fid, { visible: false, readOnly: false })).status).toBe(200)
    revs = await configRevs(entityId)
    expect(revs.length).toBe(1)
    expect(revs[0]).toMatchObject({ action: 'update' })
    expect(revs[0].changed_keys).toEqual(['readOnly'])
    expect(revs[0].before).toMatchObject({ readOnly: true })
    expect(revs[0].after).toMatchObject({ readOnly: false })

    await q('DELETE FROM meta_config_revisions WHERE sheet_id = $1', [SHEET])
    expect((await putFieldPermission(fid, { remove: true })).status).toBe(200)
    revs = await configRevs(entityId)
    expect(revs.length).toBe(1)
    expect(revs[0]).toMatchObject({ action: 'delete' })
    expect(revs[0].before).toMatchObject({ fieldId: fid, subjectId: SUBJECT, visible: false, readOnly: false })
    expect(revs[0].after).toBeNull()
  })

  test('sheet and view permission changes record permission revisions without whole-list leakage', async () => {
    const sheetEntityId = permissionEntityId('sheet', ['user', SUBJECT])
    expect((await putSheetPermission('write')).status).toBe(200)
    let revs = await configRevs(sheetEntityId)
    expect(revs.length).toBe(1)
    expect(revs[0]).toMatchObject({ entity_type: 'permission', action: 'create' })
    expect(revs[0].after).toMatchObject({ subjectType: 'user', subjectId: SUBJECT, accessLevel: 'write' })

    await q('DELETE FROM meta_config_revisions WHERE sheet_id = $1', [SHEET])
    expect((await putSheetPermission('read')).status).toBe(200)
    revs = await configRevs(sheetEntityId)
    expect(revs.length).toBe(1)
    expect(revs[0].changed_keys).toEqual(['accessLevel'])
    expect(revs[0].before).toMatchObject({ accessLevel: 'write' })
    expect(revs[0].after).toMatchObject({ accessLevel: 'read' })

    const viewId = (await createView({ name: 'Perm View' })).body?.data?.view?.id
    const viewEntityId = permissionEntityId('view', [viewId, 'user', SUBJECT])
    await q('DELETE FROM meta_config_revisions WHERE sheet_id = $1', [SHEET])
    expect((await putViewPermission(viewId, 'admin')).status).toBe(200)
    revs = await configRevs(viewEntityId)
    expect(revs.length).toBe(1)
    expect(revs[0]).toMatchObject({ entity_type: 'permission', action: 'create' })
    expect(revs[0].after).toMatchObject({ viewId, subjectType: 'user', subjectId: SUBJECT, permission: 'admin' })

    await q('DELETE FROM meta_config_revisions WHERE sheet_id = $1', [SHEET])
    expect((await putViewPermission(viewId, 'none')).status).toBe(200)
    revs = await configRevs(viewEntityId)
    expect(revs.length).toBe(1)
    expect(revs[0]).toMatchObject({ action: 'delete' })
    expect(revs[0].before).toMatchObject({ permission: 'admin' })
    expect(revs[0].after).toBeNull()
  })

  test('view create/update/delete records diff-first view config revisions', async () => {
    const fieldId = (await createField({ name: 'Status', type: 'string' })).body?.data?.field?.id
    await q('DELETE FROM meta_config_revisions WHERE sheet_id = $1', [SHEET])

    const create = await createView({
      name: 'Roadmap',
      type: 'grid',
      filterInfo: { conditions: [{ fieldId, operator: 'contains', value: 'open' }] },
      hiddenFieldIds: [fieldId],
    })
    expect(create.status).toBe(201)
    const viewId = create.body?.data?.view?.id
    let revs = await configRevs(viewId)
    expect(revs.length).toBe(1)
    expect(revs[0]).toMatchObject({ entity_type: 'view', action: 'create' })
    expect(revs[0].before).toBeNull()
    expect(revs[0].after).toMatchObject({ name: 'Roadmap', type: 'grid', hiddenFieldIds: [fieldId] })

    await q('DELETE FROM meta_config_revisions WHERE sheet_id = $1', [SHEET])
    expect((await updateView(viewId, { name: 'Roadmap v2', hiddenFieldIds: [] })).status).toBe(200)
    revs = await configRevs(viewId)
    expect(revs.length).toBe(1)
    expect(revs[0]).toMatchObject({ action: 'update' })
    expect(revs[0].changed_keys.sort()).toEqual(['hiddenFieldIds', 'name'])
    expect(revs[0].before).toMatchObject({ name: 'Roadmap', hiddenFieldIds: [fieldId] })
    expect(revs[0].after).toMatchObject({ name: 'Roadmap v2', hiddenFieldIds: [] })

    await q('DELETE FROM meta_config_revisions WHERE sheet_id = $1', [SHEET])
    expect((await deleteView(viewId)).status).toBe(200)
    revs = await configRevs(viewId)
    expect(revs.length).toBe(1)
    expect(revs[0]).toMatchObject({ action: 'delete' })
    expect(revs[0].before).toMatchObject({ name: 'Roadmap v2', type: 'grid' })
    expect(revs[0].after).toBeNull()
  })

  describe('saves of one view that overlap', () => {
    useWriterFencePinnedOff()
    const FILTER = { conjunction: 'and', conditions: [{ fieldId: 'fld_overlap_a', operator: 'is', value: 'open' }] }
    const SORT = { rules: [{ fieldId: 'fld_overlap_b', desc: false }] }
    const storedView = async (viewId: string) =>
      (await q('SELECT name, type, filter_info, sort_info, config FROM meta_views WHERE id = $1', [viewId])).rows[0] as
        { name: string; type: string; filter_info: unknown; sort_info: unknown; config: unknown } | undefined
    const seedView = async (name: string): Promise<string> => {
      const viewId = (await createView({ name })).body?.data?.view?.id
      await q('DELETE FROM meta_config_revisions WHERE sheet_id = $1', [SHEET])
      return viewId
    }
    /** Both requests have read the view and queue for its row, `first` ahead of `second`, before either can write. */
    const overlap = async (viewId: string, first: Record<string, unknown>, second: Record<string, unknown>) => {
      const hold = await holdViewRow(viewId)
      try {
        const a = tracked<Response>(() => updateView(viewId, first))
        await hold.waiting(1)
        const b = tracked<Response>(() => updateView(viewId, second))
        await hold.waiting(2)
        await hold.release()
        return [await a.promise, await b.promise] as const
      } finally {
        await hold.release()
      }
    }

    test.each(['off', 'on'])('different settings: both are kept, answered, served and recorded (writer fence %s)', async (fence) => {
      const viewId = await seedView('Overlap')
      const run = () => overlap(viewId, { filterInfo: FILTER }, { sortInfo: SORT })
      const [first, second] = fence === 'on' ? await withWriterFenceOn(run) : await run()
      expect([first.status, second.status]).toEqual([200, 200])

      expect(await storedView(viewId)).toMatchObject({ filter_info: FILTER, sort_info: SORT })
      expect(second.body.data.view).toMatchObject({ sortInfo: SORT, filterInfo: { conditions: [{ fieldId: 'fld_overlap_a' }] } })
      const served = await request(app).get('/api/multitable/view').query({ sheetId: SHEET, viewId })
      expect(served.status).toBe(200)
      expect(served.body.data.view).toMatchObject({ sortInfo: SORT, filterInfo: { conditions: [{ fieldId: 'fld_overlap_a' }] } })

      const revs = await configRevs(viewId)
      expect(revs.map((r) => r.changed_keys).sort()).toEqual([['filterInfo'], ['sortInfo']])
    })

    test('a save that finishes answering after a newer one does not put its older view back into service', async () => {
      const viewId = await seedView('Late answer')
      const pool = poolManager.get()
      const transaction = pool.transaction.bind(pool)
      let committed!: () => void
      const firstCommitted = new Promise<void>((resolve) => { committed = resolve })
      let answer!: () => void
      const mayAnswer = new Promise<void>((resolve) => { answer = resolve })
      const spy = vi.spyOn(pool, 'transaction').mockImplementationOnce(async (handler) => {
        const result = await transaction(handler)
        committed()
        await mayAnswer
        return result
      })
      try {
        const first = tracked<Response>(() => updateView(viewId, { filterInfo: FILTER }))
        await firstCommitted
        expect((await updateView(viewId, { sortInfo: SORT })).status).toBe(200)
        answer()
        expect((await first.promise).status).toBe(200)
      } finally {
        answer()
        spy.mockRestore()
      }
      const served = await request(app).get('/api/multitable/view').query({ sheetId: SHEET, viewId })
      expect(served.body.data.view).toMatchObject({ sortInfo: SORT, filterInfo: { conditions: [{ fieldId: 'fld_overlap_a' }] } })
    })

    test('the same setting: the later save wins and its history starts from what the earlier one stored', async () => {
      const viewId = await seedView('Original')
      const [first, second] = await overlap(viewId, { name: 'First' }, { name: 'Second' })
      expect([first.status, second.status]).toEqual([200, 200])
      expect((await storedView(viewId))?.name).toBe('Second')
      const steps = (await configRevs(viewId)).map((r) => [r.before?.name, r.after?.name])
      expect(steps).toHaveLength(2)
      expect(steps).toEqual(expect.arrayContaining([['Original', 'First'], ['First', 'Second']]))
    })

    test('a save is checked against the view as it is when written: a 400 leaves view and history alone', async () => {
      const viewId = await seedView('Checked')
      const textFieldId = (await createField({ name: 'Plain', type: 'string' })).body?.data?.field?.id
      const hold = await holdViewRow(viewId)
      try {
        await hold.query("UPDATE meta_views SET type = 'hierarchy' WHERE id = $1", [viewId])
        const save = tracked<Response>(() => updateView(viewId, { config: { parentFieldId: textFieldId } }))
        await hold.waiting(1)
        await hold.release()
        const res = await save.promise
        expect(res.status).toBe(400)
        expect(res.body.error).toEqual({
          code: 'VALIDATION_ERROR',
          message: `Hierarchy parent field must be a single-value link field: ${textFieldId}`,
        })
      } finally {
        await hold.release()
      }
      expect(await storedView(viewId)).toMatchObject({ type: 'hierarchy', config: {} })
      expect(await configRevs(viewId)).toEqual([])
    })

    test('a view deleted while the save waited: 404 and no history entry for a change that never happened', async () => {
      const viewId = await seedView('Doomed')
      const hold = await holdViewRow(viewId)
      try {
        await hold.query('DELETE FROM meta_views WHERE id = $1', [viewId])
        const save = tracked<Response>(() => updateView(viewId, { name: 'Too late' }))
        await hold.waiting(1)
        await hold.release()
        const res = await save.promise
        expect(res.status).toBe(404)
        expect(res.body.error).toEqual({ code: 'NOT_FOUND', message: `View not found: ${viewId}` })
      } finally {
        await hold.release()
      }
      expect(await configRevs(viewId)).toEqual([])
    })
  })

  test('field delete view-config cascade records a view update under the field-delete batch', async () => {
    const keepId = (await createField({ name: 'Keep', type: 'string' })).body?.data?.field?.id
    const doomedId = (await createField({ name: 'Doomed', type: 'string' })).body?.data?.field?.id
    const viewId = (await createView({
      name: 'Cascade View',
      filterInfo: { conditions: [{ fieldId: doomedId, operator: 'contains', value: 'x' }] },
      sortInfo: { rules: [{ fieldId: doomedId, direction: 'asc' }] },
      groupInfo: { fieldId: doomedId },
      hiddenFieldIds: [keepId, doomedId],
    })).body?.data?.view?.id
    await q('DELETE FROM meta_config_revisions WHERE sheet_id = $1', [SHEET])

    expect((await deleteField(doomedId)).status).toBe(200)
    const revs = await configRevs()
    const fieldRev = revs.find((r) => r.entity_type === 'field' && r.entity_id === doomedId)
    const viewRev = revs.find((r) => r.entity_type === 'view' && r.entity_id === viewId)
    expect(fieldRev).toMatchObject({ action: 'delete' })
    expect(viewRev).toMatchObject({ action: 'update' })
    expect(viewRev?.batch_id).toBe(fieldRev?.batch_id)
    expect(viewRev?.changed_keys.sort()).toEqual(['filterInfo', 'groupInfo', 'hiddenFieldIds', 'sortInfo'])
    expect(viewRev?.before).toMatchObject({ hiddenFieldIds: [keepId, doomedId] })
    expect(viewRev?.after).toMatchObject({ filterInfo: {}, sortInfo: {}, groupInfo: {}, hiddenFieldIds: [keepId] })
  })

  test('sheet-config row-deny and conditional-rules changes record sheet_config revisions', async () => {
    const fieldId = (await createField({ name: 'Flag', type: 'string' })).body?.data?.field?.id
    await q('DELETE FROM meta_config_revisions WHERE sheet_id = $1', [SHEET])

    expect((await putRowDeny(true)).status).toBe(200)
    let revs = await configRevs(SHEET)
    expect(revs.length).toBe(1)
    expect(revs[0]).toMatchObject({ entity_type: 'sheet_config', entity_id: SHEET, action: 'update' })
    expect(revs[0].changed_keys).toEqual(['rowLevelReadPermissionsEnabled'])
    expect(revs[0].before).toMatchObject({ rowLevelReadPermissionsEnabled: false })
    expect(revs[0].after).toMatchObject({ rowLevelReadPermissionsEnabled: true })

    await q('DELETE FROM meta_config_revisions WHERE sheet_id = $1', [SHEET])
    const rule = { id: 'deny_flag', fieldId, operator: 'eq', value: 'secret', effect: 'deny_read' }
    expect((await putConditionalRules([rule])).status).toBe(200)
    revs = await configRevs(SHEET)
    expect(revs.length).toBe(1)
    expect(revs[0]).toMatchObject({ entity_type: 'sheet_config', action: 'update' })
    expect(revs[0].changed_keys).toEqual(['conditionalReadRules'])
    expect(revs[0].before).toMatchObject({ conditionalReadRules: [] })
    expect(revs[0].after).toMatchObject({ conditionalReadRules: [rule] })
  })

  test('form-share patch and token regeneration record view config updates', async () => {
    const viewId = (await createView({ name: 'Public Form', type: 'form' })).body?.data?.view?.id
    await q('DELETE FROM meta_config_revisions WHERE sheet_id = $1', [SHEET])

    expect((await patchFormShare(viewId, { enabled: true, accessMode: 'public' })).status).toBe(200)
    let revs = await configRevs(viewId)
    expect(revs.length).toBe(1)
    expect(revs[0]).toMatchObject({ entity_type: 'view', action: 'update' })
    expect(revs[0].changed_keys).toEqual(['config'])
    expect(revs[0].after?.config).toMatchObject({ publicForm: { enabled: true, accessMode: 'public' } })

    await q('DELETE FROM meta_config_revisions WHERE sheet_id = $1', [SHEET])
    expect((await regenerateFormShare(viewId)).status).toBe(200)
    revs = await configRevs(viewId)
    expect(revs.length).toBe(1)
    expect(revs[0]).toMatchObject({ entity_type: 'view', action: 'update' })
    expect(revs[0].changed_keys).toEqual(['config'])
    expect(revs[0].before?.config).toHaveProperty('publicForm.publicToken')
    expect(revs[0].after?.config).toHaveProperty('publicForm.publicToken')
    expect(revs[0].after?.config.publicForm.publicToken).not.toEqual(revs[0].before?.config.publicForm.publicToken)
  })

  // === BAR-1 transaction CONSISTENCY (rollback) — a FAILING config-revision insert must roll the config write back
  // WITH it. This is the proof that the history insert is BOUND to the mutation's transaction (not appended on a
  // separate success path). Fault-injection (a BEFORE INSERT trigger that raises) is the clean construction, since
  // these routes validate before the txn and the recording is the last write in it.
  const withConfigRevisionInsertFailing = async (fn: () => Promise<void>): Promise<void> => {
    await q(`CREATE OR REPLACE FUNCTION _t9_fail_cr() RETURNS trigger AS $f$ BEGIN RAISE EXCEPTION 't9 injected config-revision failure'; END; $f$ LANGUAGE plpgsql`, [])
    await q('CREATE TRIGGER _t9_fail_cr_trg BEFORE INSERT ON meta_config_revisions FOR EACH ROW EXECUTE FUNCTION _t9_fail_cr()', [])
    try { await fn() } finally {
      await q('DROP TRIGGER IF EXISTS _t9_fail_cr_trg ON meta_config_revisions', [])
      await q('DROP FUNCTION IF EXISTS _t9_fail_cr()', [])
    }
  }

  test('BAR-1 field-permission: a failing config-revision insert rolls back the permission write (txn consistency)', async () => {
    const fid = (await createField({ name: 'RBPerm', type: 'string' })).body?.data?.field?.id
    expect((await putFieldPermission(fid, { visible: true, readOnly: false })).status).toBe(200) // baseline grant
    const before = (await q('SELECT visible, read_only FROM field_permissions WHERE sheet_id=$1 AND field_id=$2 AND subject_id=$3', [SHEET, fid, SUBJECT])).rows[0]
    await withConfigRevisionInsertFailing(async () => {
      expect((await putFieldPermission(fid, { visible: false, readOnly: true })).status).not.toBe(200) // change → records → trigger fails → rollback
    })
    const after = (await q('SELECT visible, read_only FROM field_permissions WHERE sheet_id=$1 AND field_id=$2 AND subject_id=$3', [SHEET, fid, SUBJECT])).rows[0]
    expect(after).toEqual(before) // the DELETE+INSERT rolled back with the failed history insert — grant unchanged
  })

  test('BAR-1 view: a failing config-revision insert rolls back the view update (txn consistency)', async () => {
    const vid = (await createView({ name: 'RBView' })).body?.data?.view?.id
    const before = (await q('SELECT name FROM meta_views WHERE id=$1', [vid])).rows[0]
    await withConfigRevisionInsertFailing(async () => {
      expect((await updateView(vid, { name: 'RBView CHANGED' })).status).not.toBe(200)
    })
    expect((await q('SELECT name FROM meta_views WHERE id=$1', [vid])).rows[0].name).toBe(before.name) // view config unchanged
  })

  test('BAR-1 sheet-config: a failing config-revision insert rolls back the sheet-config change (txn consistency)', async () => {
    const before = !!(await q('SELECT row_level_read_permissions_enabled AS e FROM meta_sheets WHERE id=$1', [SHEET])).rows[0].e
    await withConfigRevisionInsertFailing(async () => {
      expect((await putRowDeny(!before)).status).not.toBe(200)
    })
    expect(!!(await q('SELECT row_level_read_permissions_enabled AS e FROM meta_sheets WHERE id=$1', [SHEET])).rows[0].e).toBe(before) // unchanged
  })

  test('BAR-1 cascade: a failing config-revision insert rolls back BOTH the field delete AND the view-config cleanup', async () => {
    const doomedId = (await createField({ name: 'RBDoomed', type: 'string' })).body?.data?.field?.id
    const vid = (await createView({ name: 'RBCascade', filterInfo: { conditions: [{ fieldId: doomedId, operator: 'contains', value: 'x' }] }, hiddenFieldIds: [doomedId] })).body?.data?.view?.id
    const beforeHidden = JSON.stringify((await q('SELECT hidden_field_ids FROM meta_views WHERE id=$1', [vid])).rows[0].hidden_field_ids)
    await withConfigRevisionInsertFailing(async () => {
      expect((await deleteField(doomedId)).status).not.toBe(200)
    })
    expect((await q('SELECT id FROM meta_fields WHERE id=$1', [doomedId])).rows.length).toBe(1) // field NOT deleted (whole txn rolled back)
    expect(JSON.stringify((await q('SELECT hidden_field_ids FROM meta_views WHERE id=$1', [vid])).rows[0].hidden_field_ids)).toBe(beforeHidden) // cascade cleanup rolled back too
  })
})
