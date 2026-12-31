/**
 * Real-DB integration test for F3 — write-path echo field mask.
 * Design-lock: docs/development/multitable-record-egress-fieldperm-inventory-20260529.md (#2106) §3 F3.
 *
 * PATCH /records/:recordId and POST /patch echo the written record back masked by the SAME-SHEET set
 * `visiblePropertyFieldIds` = LAYER-2 only (property.hidden). F3 upgrades the same-sheet echo to the
 * layer-2 ∧ layer-3 composite (the #2028 read-path pattern) so a `field_permissions.visible=false` value
 * is never echoed.
 *
 * UPDATED by W1-3 (docs/development/multitable-per-subject-field-write-gate-w13-designlock-20260705.md,
 * RATIFIED, merged 470250e1a): at the time F3 shipped, the WRITE gate on `PATCH /records/:recordId` was
 * untouched — writability was `canEditRecord` + `fieldById` (layer-2 hidden/readOnly/type) only, which
 * never consulted `field_permissions` — so a field could be WRITABLE yet READ-denied ("write-only-no-read").
 * W1-3 closes exactly that write-side gap (the two-part fix F3 explicitly left for later): it adds the
 * SAME layer-3 `field_permissions` pre-check `PATCH /records/:recordId` uses on grid `/patch` (which
 * ALREADY rejected a `visible=false` write before W1-3 too — this was already an inconsistency between the
 * two routes, not a new one). R2 below now asserts the field is REJECTED (403), not silently
 * written-but-unechoed — parity across every route is the point of W1-3 F5 ("route the two missing paths
 * through the EXISTING derive, unchanged" — the SAME `visible === false ⇒ forbidden` clause grid `/patch`
 * already enforced). "Write-only-no-read" is no longer reachable via any write route.
 *
 * Out of F3 scope (flagged separately in the verification doc): crossSheetRelated (returned UNMASKED at
 * record-write-service.ts:985 — a different mechanism needing per-related-sheet perms) and the realtime
 * broadcast (record-write-service.ts:~949 — a per-subscriber surface).
 *
 * POST /patch echoes ONLY computed/dependent data (`mergedRecords`), never a plain field — so a 2-field
 * sheet would make the POST /patch assertion VACUOUS (empty `records`, passes pre+post). R3 therefore uses
 * a FORMULA field (echoed at :882) with a USER_ID_2 positive-control FIRST, so the denied-omission is real.
 *
 * Seed non-negotiable: FLD_SECRET/FLD_FORMULA.property carry no `hidden` → deny is SOLELY layer-3.
 */
import { setTimeout as delay } from 'node:timers/promises'
import express, { type Express } from 'express'
import request from 'supertest'
import { afterAll, beforeAll, describe, expect, test, vi } from 'vitest'

import { poolManager } from '../../src/integration/db/connection-pool'
import { MultitableFormulaEngine } from '../../src/multitable/formula-engine'
import * as realtime from '../../src/multitable/realtime-publish'
import { univerMetaRouter } from '../../src/routes/univer-meta'
import { usePinnedServer } from '../utils/pinned-server'

const describeIfDatabase = process.env.DATABASE_URL ? describe : describe.skip

const TS = Date.now()
const BASE_ID = `base_f3_${TS}`
const SHEET_ID = `sheet_f3_${TS}`
const FLD_VISIBLE = `fld_f3_visible_${TS}` // number, readable — formula source + positive control
const FLD_SECRET = `fld_f3_secret_${TS}` // string, layer-3-denied — the full-record echo canary (PATCH)
const FLD_FORMULA = `fld_f3_formula_${TS}` // formula ={FLD_VISIBLE}+1, layer-3-denied — the computed echo (POST /patch)
const REC_ID = `rec_f3_${TS}`
const USER_ID = `u_f3_${TS}` // FLD_SECRET + FLD_FORMULA denied
const USER_ID_2 = `u_f3_other_${TS}` // no deny → positive control
const VISIBLE_INITIAL = 5
const SECRET_INITIAL = 'do-not-leak-f3-initial'

let app: Express
let currentUser: { id: string; roles: string[]; perms: string[] } = { id: USER_ID, roles: ['member'], perms: ['multitable:write'] }

const q = (sql: string, params?: unknown[]) => poolManager.get().query(sql, params)
const patchReq = (recordId: string, body: Record<string, unknown>) =>
  request(app).patch(`/api/multitable/records/${recordId}`).send(body)
const batchPatch = (body: Record<string, unknown>) =>
  request(app).post('/api/multitable/patch').send(body)
const dbField = async (fieldId: string) => {
  const r = await q('SELECT data FROM meta_records WHERE id = $1', [REC_ID])
  const data = (r.rows[0]?.data ?? {}) as Record<string, unknown>
  return data[fieldId]
}
const echoRec = (res: { body: { data?: { records?: Array<{ recordId: string; data: Record<string, unknown> }> } } }) =>
  res.body.data?.records?.find((r) => r.recordId === REC_ID)

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((done) => { resolve = done })
  return { promise, resolve }
}

async function waitsForLock(blockerPid: number, settled: () => boolean): Promise<boolean> {
  while (!settled()) {
    const answer = await q(
      `SELECT EXISTS (
         SELECT 1 FROM pg_stat_activity
         WHERE datname = current_database() AND $1::integer = ANY(pg_blocking_pids(pid))
       ) AS blocked`,
      [blockerPid],
    )
    if (answer.rows[0]?.blocked === true) return true
    await delay(10)
  }
  return false
}

describeIfDatabase('F3 write-echo field mask (real DB)', () => {
  const raceServer = usePinnedServer()

  beforeAll(async () => {
    app = express()
    app.use(express.json())
    app.use((req, _res, next) => {
      req.user = currentUser
      next()
    })
    app.use('/api/multitable', univerMetaRouter())

    await q(`INSERT INTO users (id, email, name, password_hash, role, permissions, is_active)
      VALUES ($1, $2, $1, 'x', 'member', $3::jsonb, TRUE)`,
    [USER_ID_2, USER_ID_2 + '@example.invalid', JSON.stringify(['multitable:write'])])
    await q('INSERT INTO meta_bases (id, name) VALUES ($1,$2)', [BASE_ID, 'F3 Base'])
    await q('INSERT INTO meta_sheets (id, base_id, name) VALUES ($1,$2,$3)', [SHEET_ID, BASE_ID, 'F3 Sheet'])
    await q('INSERT INTO meta_fields (id, sheet_id, name, type, property, "order") VALUES ($1,$2,$3,$4,$5::jsonb,$6)', [FLD_VISIBLE, SHEET_ID, 'Visible', 'number', '{}', 1])
    await q('INSERT INTO meta_fields (id, sheet_id, name, type, property, "order") VALUES ($1,$2,$3,$4,$5::jsonb,$6)', [FLD_SECRET, SHEET_ID, 'Secret', 'string', '{}', 2])
    await q('INSERT INTO meta_fields (id, sheet_id, name, type, property, "order") VALUES ($1,$2,$3,$4,$5::jsonb,$6)', [FLD_FORMULA, SHEET_ID, 'Derived', 'formula', JSON.stringify({ expression: `={${FLD_VISIBLE}}+1` }), 3])
    // Direct-SQL field insert bypasses the create-field path that normally records formula deps, so seed it
    // explicitly — recalculateFormulaFields gates on formula_dependencies (no row → no recompute → vacuous echo).
    await q('INSERT INTO formula_dependencies (sheet_id, field_id, depends_on_field_id, depends_on_sheet_id) VALUES ($1,$2,$3,$4)', [SHEET_ID, FLD_FORMULA, FLD_VISIBLE, SHEET_ID])
    await q('INSERT INTO meta_records (id, sheet_id, data, version) VALUES ($1,$2,$3::jsonb,1)', [REC_ID, SHEET_ID, JSON.stringify({ [FLD_VISIBLE]: VISIBLE_INITIAL, [FLD_SECRET]: SECRET_INITIAL })])
    // layer-3 read deny (subject-scoped). property carries no hidden → deny is solely here.
    await q('INSERT INTO field_permissions (sheet_id, field_id, subject_type, subject_id, visible, read_only) VALUES ($1,$2,$3,$4,$5,$6)', [SHEET_ID, FLD_SECRET, 'user', USER_ID, false, false])
    await q('INSERT INTO field_permissions (sheet_id, field_id, subject_type, subject_id, visible, read_only) VALUES ($1,$2,$3,$4,$5,$6)', [SHEET_ID, FLD_FORMULA, 'user', USER_ID, false, false])
  })

  afterAll(async () => {
    await q('DELETE FROM meta_config_revisions WHERE sheet_id = $1', [SHEET_ID]).catch(() => {})
    await q('DELETE FROM field_permissions WHERE sheet_id = $1', [SHEET_ID]).catch(() => {})
    await q('DELETE FROM meta_records WHERE sheet_id = $1', [SHEET_ID]).catch(() => {})
    await q('DELETE FROM meta_fields WHERE sheet_id = $1', [SHEET_ID]).catch(() => {})
    await q('DELETE FROM meta_sheets WHERE id = $1', [SHEET_ID]).catch(() => {})
    await q('DELETE FROM meta_bases WHERE id = $1', [BASE_ID]).catch(() => {})
    await q('DELETE FROM users WHERE id = $1', [USER_ID_2])
  })

  test('sentinel: DATABASE_URL set', () => { expect(process.env.DATABASE_URL).toBeTruthy() })

  test('R1 (PATCH bystander): editing a readable field still echoes the full record masked — a denied field is omitted', async () => {
    currentUser = { id: USER_ID, roles: ['member'], perms: ['multitable:write'] }
    const res = await patchReq(REC_ID, { sheetId: SHEET_ID, data: { [FLD_VISIBLE]: 10 } })
    expect(res.status).toBe(200)
    expect(res.body.data.record.data[FLD_VISIBLE]).toBe(10) // write applied + echoed (positive control)
    expect(res.body.data.record.data[FLD_SECRET]).toBeUndefined() // THE LEAK (RED pre-fix)
    expect(JSON.stringify(res.body)).not.toContain(SECRET_INITIAL)
  })

  test('R2 (W1-3: write-only-no-read CLOSED): PATCH a layer-3-denied field is now REJECTED (403), zero side effects — parity with grid /patch', async () => {
    // Pre-W1-3 this field was writable-but-unechoed ("write-only-no-read" — see the file header). W1-3
    // adds the SAME layer-3 field_permissions pre-check grid /patch already had (visible===false ⇒
    // forbidden) to this route too, so the write is now rejected fail-closed BEFORE it ever reaches
    // RecordService.patchRecord — no partial write, no version bump.
    currentUser = { id: USER_ID, roles: ['member'], perms: ['multitable:write'] }
    const rewrite = `do-not-leak-f3-rewrite-${TS}`
    const before = await dbField(FLD_SECRET)
    const res = await patchReq(REC_ID, { sheetId: SHEET_ID, data: { [FLD_SECRET]: rewrite } })
    expect(res.status).toBe(403)
    expect(res.body.error.message).toContain(FLD_SECRET) // caller-submitted id — same non-leak posture as grid /patch
    expect(JSON.stringify(res.body)).not.toContain(rewrite)
    expect(await dbField(FLD_SECRET)).toBe(before) // zero side effects — the write never happened
  })

  test('R3 (POST /patch computed echo): a denied FORMULA value is masked from the records echo — positive control first', async () => {
    // POST /patch echoes only computed/dependent data (mergedRecords). Use the formula field so the
    // assertion is non-vacuous. Positive control FIRST: the ungranted user DOES receive the formula value.
    currentUser = { id: USER_ID_2, roles: ['member'], perms: ['multitable:write'] }
    const granted = await batchPatch({ sheetId: SHEET_ID, changes: [{ recordId: REC_ID, fieldId: FLD_VISIBLE, value: 20 }] })
    expect(granted.status).toBe(200)
    expect(echoRec(granted)?.data?.[FLD_FORMULA]).toBeDefined() // proves the echo channel carries the formula value

    currentUser = { id: USER_ID, roles: ['member'], perms: ['multitable:write'] }
    const denied = await batchPatch({ sheetId: SHEET_ID, changes: [{ recordId: REC_ID, fieldId: FLD_VISIBLE, value: 30 }] })
    expect(denied.status).toBe(200)
    expect(echoRec(denied)?.data?.[FLD_FORMULA]).toBeUndefined() // THE LEAK (RED pre-fix, GREEN post-fix)
  })

  test('R5 (positive): an ungranted-to-deny user still gets the denied field in the PATCH echo (mask is per-subject)', async () => {
    currentUser = { id: USER_ID_2, roles: ['member'], perms: ['multitable:write'] }
    const res = await patchReq(REC_ID, { sheetId: SHEET_ID, data: { [FLD_VISIBLE]: 40 } })
    expect(res.status).toBe(200)
    expect(res.body.data.record.data[FLD_SECRET]).toBe(await dbField(FLD_SECRET)) // present, equals persisted value
    currentUser = { id: USER_ID, roles: ['member'], perms: ['multitable:write'] }
  })

  test('single-record edits save the formula and include it in the response and realtime patch for readers', async () => {
    const publish = vi.spyOn(realtime, 'publishMultitableSheetRealtime')
    try {
      currentUser = { id: USER_ID_2, roles: ['member'], perms: ['multitable:write'] }
      const allowed = await patchReq(REC_ID, { sheetId: SHEET_ID, data: { [FLD_VISIBLE]: 50 } })
      expect(allowed.status).toBe(200)
      expect(await dbField(FLD_FORMULA)).toBe(51)
      expect(allowed.body.data.record.data[FLD_FORMULA]).toBe(51)
      expect(publish).toHaveBeenCalledTimes(1)
      const allowedPayload = publish.mock.calls[0][0]
      expect(allowedPayload.spreadsheetId).toBe(SHEET_ID)
      expect(allowedPayload.fieldIds).toEqual([FLD_VISIBLE, FLD_FORMULA])
      expect(allowedPayload.recordPatches?.[0]?.patch).toEqual({ [FLD_VISIBLE]: 50, [FLD_FORMULA]: 51 })

      publish.mockClear()
      currentUser = { id: USER_ID, roles: ['member'], perms: ['multitable:write'] }
      const restricted = await patchReq(REC_ID, { sheetId: SHEET_ID, data: { [FLD_VISIBLE]: 60 } })
      expect(restricted.status).toBe(200)
      expect(await dbField(FLD_FORMULA)).toBe(61)
      expect(restricted.body.data.record.data).not.toHaveProperty(FLD_FORMULA)
      expect(publish).toHaveBeenCalledTimes(1)
      const restrictedPayload = publish.mock.calls[0][0]
      expect(restrictedPayload.spreadsheetId).toBe(SHEET_ID)
      expect(restrictedPayload.fieldIds).toEqual([FLD_VISIBLE])
      expect(restrictedPayload.recordPatches?.[0]?.patch).toEqual({ [FLD_VISIBLE]: 60 })
    } finally {
      publish.mockRestore()
    }
  })

  test.each([
    { target: 'field', table: 'meta_fields', id: FLD_FORMULA },
    { target: 'record', table: 'meta_records', id: REC_ID },
  ])('a committed edit returns while the $target row is locked and repairs after release', async ({ table, id }) => {
    currentUser = { id: USER_ID_2, roles: ['member'], perms: ['multitable:write'] }
    raceServer.setApp(app)
    const seed = await q(
      'UPDATE meta_records SET data = $1::jsonb WHERE id = $2 RETURNING version',
      [JSON.stringify({ [FLD_VISIBLE]: 10, [FLD_FORMULA]: 11, [FLD_SECRET]: SECRET_INITIAL }), REC_ID],
    )
    const version = Number(seed.rows[0]?.version)
    const lockReady = deferred<number | null>()
    const releaseLock = deferred<void>()
    let lock: Promise<void> | undefined
    let lockError: unknown
    const original = MultitableFormulaEngine.prototype.evaluateField
    const evaluate = vi.spyOn(MultitableFormulaEngine.prototype, 'evaluateField')
      .mockImplementation(async function (this: MultitableFormulaEngine, ...args) {
        const value = await original.call(this, ...args)
        if (args[0] === `={${FLD_VISIBLE}}+1` && !lock) {
          // Acquire the competing lock only after the primary PATCH has committed.
          lock = poolManager.get().transaction(async ({ query }) => {
            const result = await query(
              `SELECT pg_backend_pid() AS pid FROM ${table} WHERE id = $1 FOR NO KEY UPDATE`,
              [id],
            )
            lockReady.resolve(Number(result.rows[0]?.pid))
            await releaseLock.promise
          }).catch((error: unknown) => {
            lockError = error
            lockReady.resolve(null)
          })
          await lockReady.promise
        }
        return value
      })
    const publish = vi.spyOn(realtime, 'publishMultitableSheetRealtime')
    let settled = false
    const edit = request(raceServer.url())
      .patch(`/api/multitable/records/${REC_ID}`)
      .send({ sheetId: SHEET_ID, expectedVersion: version, data: { [FLD_VISIBLE]: 41 } })
      .timeout({ deadline: 15000 })
      .then((response) => response)
      .finally(() => { settled = true })
    try {
      const blockerPid = await Promise.race([lockReady.promise, edit.then(() => null)])
      expect(lockError).toBeUndefined()
      expect(blockerPid).toEqual(expect.any(Number))
      expect(Number.isInteger(blockerPid)).toBe(true)
      if (blockerPid === null) throw new Error('The competing lock was not acquired')
      const waited = await waitsForLock(blockerPid, () => settled)
      if (waited) releaseLock.resolve(undefined)
      const response = await edit

      expect.soft(waited).toBe(false)
      expect(response.status, response.body.error?.code).toBe(200)
      expect.soft(response.body.data.record).toMatchObject({
        version: version + 1,
        data: { [FLD_VISIBLE]: 41, [FLD_FORMULA]: 11 },
      })
      expect.soft(await dbField(FLD_VISIBLE)).toBe(41)
      expect.soft(await dbField(FLD_FORMULA)).toBe(11)
      const recordEvents = publish.mock.calls.map(([event]) => event)
        .filter((event) => event.kind === 'record-updated' && event.recordId === REC_ID)
      expect(recordEvents).toHaveLength(1)
      expect(recordEvents[0].recordPatches?.[0]?.patch).toEqual({ [FLD_VISIBLE]: 41 })
      // Finish this record's background pass before the next test installs
      // a different interleaving on the same formula and the same row.
      releaseLock.resolve(undefined)
      await lock
      await vi.waitFor(async () => {
        const stored = await q('SELECT version, data FROM meta_records WHERE id = $1', [REC_ID])
        expect(stored.rows[0]).toMatchObject({
          version: version + 1, data: { [FLD_VISIBLE]: 41, [FLD_FORMULA]: 42, [FLD_SECRET]: SECRET_INITIAL },
        })
        const repairs = publish.mock.calls.map(([event]) => event)
          .filter(event => event.recordIds?.includes(REC_ID) && event.fieldIds?.includes(FLD_FORMULA))
        expect(repairs).toHaveLength(1)
        expect(repairs[0].actorId).toBeUndefined()
        expect(repairs[0].recordPatches).toBeUndefined()
      }, { timeout: 5_000 })
    } finally {
      releaseLock.resolve(undefined)
      await Promise.allSettled([edit, lock])
      publish.mockRestore()
      evaluate.mockRestore()
      currentUser = { id: USER_ID, roles: ['member'], perms: ['multitable:write'] }
    }
  })

  test('an earlier record edit cannot overwrite a formula changed before its derived merge', async () => {
    currentUser = { id: USER_ID_2, roles: ['member'], perms: ['multitable:write', 'multitable:manage-schema'] }
    raceServer.setApp(app)
    const oldExpression = `={${FLD_VISIBLE}}+1`
    const newExpression = `={${FLD_VISIBLE}}+100`
    const original = MultitableFormulaEngine.prototype.evaluateField
    let overlap: {
      oldValue: unknown
      committedInput: unknown
      schemaStatus: number
      recomputed: unknown
      freshValue: unknown
    } | undefined
    const evaluate = vi.spyOn(MultitableFormulaEngine.prototype, 'evaluateField')
      .mockImplementation(async function (this: MultitableFormulaEngine, ...args) {
        const value = await original.call(this, ...args)
        if (args[0] === oldExpression) {
          // The record transaction has committed and the old formula is evaluated. Complete
          // the concurrent schema edit and its actual bulk recompute before the old value
          // can reach the derived UPDATE. Only timing is injected, and both writes use PostgreSQL.
          const committedInput = await dbField(FLD_VISIBLE)
          const schema = await request(raceServer.url())
            .patch(`/api/multitable/fields/${FLD_FORMULA}`)
            .send({ property: { expression: newExpression } })
            .timeout({ deadline: 10000 })
          overlap = {
            oldValue: value,
            committedInput,
            schemaStatus: schema.status,
            recomputed: schema.body.data?.bulkRecompute,
            freshValue: await dbField(FLD_FORMULA),
          }
        }
        return value
      })
    const publish = vi.spyOn(realtime, 'publishMultitableSheetRealtime')
    try {
      const edit = await request(raceServer.url())
        .patch(`/api/multitable/records/${REC_ID}`)
        .send({ sheetId: SHEET_ID, data: { [FLD_VISIBLE]: 80 } })
        .timeout({ deadline: 15000 })

      expect(overlap).toEqual({
        oldValue: 81,
        committedInput: 80,
        schemaStatus: 200,
        recomputed: { attempted: 1, recomputed: 1, taintSkipped: 0, failed: false },
        freshValue: 180,
      })
      expect(edit.status, edit.body.error?.code).toBe(200)
      expect.soft(await dbField(FLD_VISIBLE)).toBe(80)
      expect.soft(await dbField(FLD_FORMULA)).toBe(180)
      expect.soft(edit.body.data.record.data).toMatchObject({ [FLD_VISIBLE]: 80, [FLD_FORMULA]: 180 })
      const recordEvents = publish.mock.calls.map(([event]) => event)
        .filter((event) => event.kind === 'record-updated' && event.recordId === REC_ID)
      expect(recordEvents).toHaveLength(1)
      expect(recordEvents[0].recordPatches?.[0]?.patch).toEqual({ [FLD_VISIBLE]: 80 })
    } finally {
      publish.mockRestore()
      evaluate.mockRestore()
      currentUser = { id: USER_ID, roles: ['member'], perms: ['multitable:write'] }
    }
  })
})
