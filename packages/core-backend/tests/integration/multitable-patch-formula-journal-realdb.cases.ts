/**
 * The request and worker can run on different database connections or in
 * different processes. This suite controls only the synthetic tickets' clock.
 * The route-level test in multitable-formula-patch-consistency-realdb.cases
 * separately verifies actual HTTP responses and a disappearing editor.
 */
import { randomUUID } from 'node:crypto'
import type { Request } from 'express'
import { Kysely, PostgresDialect, sql } from 'kysely'
import { Pool } from 'pg'
import { afterAll, afterEach, beforeAll, beforeEach, expect, test, vi } from 'vitest'
import { down, up } from '../../src/db/migrations/zzzz20261230093000_create_meta_patch_formula_repairs'
import { down as downEdits, up as upEdits } from '../../src/db/migrations/zzzz20261230160000_create_meta_patch_formula_edits'
import { checkPatchEdit, createPatchEditRecovery, type PatchEdit } from '../../src/multitable/patch-formula-edits'
import { poolManager } from '../../src/integration/db/connection-pool'
import { resolveRequestAccess } from '../../src/multitable/access'
import {
  checkPatchRepair, collectPatchRepairs, createJournaledPatchRepairs, recoverPatchRepairs,
} from '../../src/multitable/patch-formula-journal'
import type { PatchFormulaRepair } from '../../src/multitable/patch-formula-repair'
import { drainPatchFormulaRepairs, startPatchFormulaRecovery } from '../../src/routes/univer-meta'

const key = randomUUID().replaceAll('-', '')
const sheet = 'sheet_' + key
const base = 'base_' + key
const actor = 'editor_' + key
const tenant = 'org_' + key
const token = 'token_' + key
const record = 'rec_' + key
const input = 'fld_amount_' + key
const field = {
  id: 'fld_total_' + key, name: 'Total', type: 'formula', property: { expression: '={' + input + '}*2' },
}
const perms = ['multitable:read', 'multitable:write']
const req: PatchFormulaRepair['actor'] = { user: { id: actor, roles: ['member'], perms } }
const q = (sql: string, params: unknown[] = []) => poolManager.get().query(sql, params)
const pending = async () => (await q('SELECT * FROM meta_patch_formula_repairs WHERE record_id = $1', [record])).rows
const expire = () => q('UPDATE meta_patch_formula_repairs SET due_at = now() WHERE record_id = $1', [record])

const receipts = async () => (await q('SELECT * FROM meta_patch_formula_edits WHERE record_id = $1', [record])).rows
const expireEdits = () => q('UPDATE meta_patch_formula_edits SET due_at = now() WHERE record_id = $1', [record])

async function interrupted(request = req) {
  const edits = createPatchEditRecovery(async () => false)
  await edits.track(request, await resolveRequestAccess(request as Request), async stage => {
    await poolManager.get().transaction(({ query }) =>
      stage.record(query, sheet, new Map([[record, new Set([input])]]), true))
    stage.handoff.incomplete = true
  })
  const rows = await receipts()
  expect(rows).toHaveLength(1)
  return rows[0].ticket as string
}

async function finishEdits() {
  await expireEdits()
  const stop = startPatchFormulaRecovery()
  await stop()
  await drainPatchFormulaRepairs()
  expect(await receipts()).toHaveLength(0)
}

async function save(request = req) {
  const captured: PatchFormulaRepair[] = []
  const editAccess = await resolveRequestAccess(request as Request)
  await collectPatchRepairs({ enqueue: work => captured.push(work) }, request, { editAccess }, async onBusy => {
    onBusy(record, sheet, [{ field, inputIds: [field.id, input] }])
  })
  expect(captured).toHaveLength(1)
  expect(captured[0].targets[0].ticket).toEqual(expect.any(String))
  return captured[0]
}

function claim(owned: string[] = []) {
  const captured: PatchFormulaRepair[] = []
  return recoverPatchRepairs({
    tickets: () => owned,
    enqueue: work => captured.push(work),
  }).then(() => captured)
}

function check(work: PatchFormulaRepair) {
  return poolManager.get().transaction(async ({ query }) => {
    await query('SELECT id FROM meta_records WHERE id = $1 FOR NO KEY UPDATE', [record])
    return checkPatchRepair(query, work)
  })
}

async function resume(expected: number, changed: boolean) {
  await expire()
  const read = async () => (await q('SELECT version, data, xmin::text AS stamp FROM meta_records WHERE id = $1', [record])).rows[0]
  const before = await read()
  const stop = startPatchFormulaRecovery()
  await stop()
  await drainPatchFormulaRepairs()
  expect(await pending()).toHaveLength(0)
  const after = await read()
  expect(after).toMatchObject({ version: 2, data: { [input]: 17, [field.id]: expected } })
  expect(after.stamp !== before.stamp).toBe(changed)
  expect((await q('SELECT record_id FROM meta_record_revisions WHERE record_id = $1', [record])).rows).toEqual([])
}

export function definePatchFormulaJournalCases() {
  beforeAll(async () => {
    // A scanner must never claim work outside this isolated test fixture.
    expect((await q('SELECT 1 FROM meta_patch_formula_repairs LIMIT 1')).rows).toEqual([])
    expect((await q('SELECT 1 FROM meta_patch_formula_edits LIMIT 1')).rows).toEqual([])
    await q('INSERT INTO meta_bases (id, name) VALUES ($1, $1)', [base])
    await q('INSERT INTO meta_sheets (id, name, base_id) VALUES ($1, $1, $2)', [sheet, base])
  })

  beforeEach(async () => {
    await q(`INSERT INTO users (id, email, name, password_hash, role, permissions, is_active)
      VALUES ($1, $2, $1, 'x', 'member', $3::jsonb, TRUE)`, [actor, actor + '@example.invalid', JSON.stringify(perms)])
    await q(`INSERT INTO meta_fields (id, sheet_id, name, type, property, "order") VALUES
      ($1, $2, 'Amount', 'number', '{}', 1), ($3, $2, $4, 'formula', $5, 2)`,
    [input, sheet, field.id, field.name, field.property])
    await q('INSERT INTO meta_records (id, sheet_id, version, data) VALUES ($1, $2, 2, $3::jsonb)',
      [record, sheet, { [input]: 17, [field.id]: 20 }])
  })

  afterEach(async () => {
    vi.restoreAllMocks()
    await drainPatchFormulaRepairs()
    await q('DELETE FROM meta_patch_formula_repairs WHERE record_id = $1', [record])
    await q('DELETE FROM meta_patch_formula_edits WHERE record_id = $1', [record])
    await q('DELETE FROM record_permissions WHERE sheet_id = $1', [sheet])
    await q('UPDATE meta_sheets SET row_level_read_permissions_enabled = false WHERE id = $1 AND row_level_read_permissions_enabled', [sheet])
    await q('DELETE FROM meta_records WHERE id = $1', [record])
    await q('DELETE FROM meta_fields WHERE sheet_id = $1', [sheet])
    await q('DELETE FROM multitable_api_tokens WHERE created_by = $1', [actor])
    await q('DELETE FROM user_orgs WHERE user_id = $1', [actor])
    await q('DELETE FROM user_roles WHERE user_id = $1', [actor])
    await q('DELETE FROM users WHERE id = $1', [actor])
  })

  afterAll(async () => {
    await q('DELETE FROM meta_sheets WHERE id = $1', [sheet])
    await q('DELETE FROM meta_bases WHERE id = $1', [base])
  })

  test.each([false, true])('migration rollback protects unacknowledged work (pending=%s)', async hasWork => {
    if (hasWork) await save()
    const pool = new Pool({ connectionString: process.env.DATABASE_URL, max: 1 })
    const db = new Kysely<unknown>({ dialect: new PostgresDialect({ pool }) })
    const rollback = db.transaction().execute(async tx => {
      // All migration DDL resolves only to temporary objects on this connection.
      await sql`SET LOCAL search_path = pg_temp`.execute(tx)
      await up(tx)
      if (hasWork) {
        await sql`INSERT INTO meta_patch_formula_repairs
          SELECT work_key, ticket, due_at, sheet_id, record_id, incarnation, source_sheet_id, field_id, field_digest,
            input_field_ids, actor_id, tenant_id, api_token_id, access_mode, permission_digests
          FROM public.meta_patch_formula_repairs WHERE record_id = ${record}`.execute(tx)
      }
      await down(tx)
      const gone = await sql<{ absent: boolean }>`SELECT to_regclass('meta_patch_formula_repairs') IS NULL AS absent`.execute(tx)
      return gone.rows[0].absent
    }).finally(() => db.destroy())
    if (hasWork) {
      await expect(rollback).rejects.toMatchObject({ code: '55000', message: 'PATCH_FORMULA_REPAIRS_PENDING' })
      expect(await pending()).toHaveLength(1)
      await resume(34, true)
    } else {
      await expect(rollback).resolves.toBe(true)
      expect(await pending()).toHaveLength(0)
    }
  })

  test.each(['empty', 'edit', 'field'])('edit receipts protect migration rollback (pending=%s)', async pendingType => {
    if (pendingType === 'edit') await interrupted()
    if (pendingType === 'field') await save()
    const pool = new Pool({ connectionString: process.env.DATABASE_URL, max: 1 })
    const db = new Kysely<unknown>({ dialect: new PostgresDialect({ pool }) })
    const rollback = db.transaction().execute(async tx => {
      await sql`SET LOCAL search_path = pg_temp`.execute(tx)
      await sql`CREATE TEMP TABLE meta_records (id text PRIMARY KEY) ON COMMIT DROP`.execute(tx)
      await sql`INSERT INTO meta_records (id) VALUES (${record})`.execute(tx)
      await up(tx)
      await upEdits(tx)
      if (pendingType === 'field') {
        await sql`INSERT INTO meta_patch_formula_repairs
          SELECT * FROM public.meta_patch_formula_repairs WHERE record_id = ${record}`.execute(tx)
      }
      if (pendingType === 'edit') {
        await sql`INSERT INTO meta_patch_formula_edits
          SELECT * FROM public.meta_patch_formula_edits WHERE record_id = ${record}`.execute(tx)
      }
      await downEdits(tx)
      await down(tx)
      const gone = await sql<{ absent: boolean }>`SELECT to_regclass('meta_patch_formula_edits') IS NULL AS absent`.execute(tx)
      return gone.rows[0].absent
    }).finally(() => db.destroy())
    if (pendingType === 'field') {
      await expect(rollback).rejects.toMatchObject({ code: '55000', message: 'PATCH_FORMULA_REPAIRS_PENDING' })
      expect(await pending()).toMatchObject([{ protected_record_id: record }])
      await resume(34, true)
    } else if (pendingType === 'edit') {
      await expect(rollback).rejects.toMatchObject({ code: '55000', message: 'PATCH_FORMULA_EDITS_PENDING' })
      expect(await receipts()).toHaveLength(1)
      await finishEdits()
    } else await expect(rollback).resolves.toBe(true)
  })

  test.each(['active', 'inactive', 'no-read', 'revoked', 'removed-member', 'recreated', 'rewound', 'removed-field', 'row-denied'])(
    'edit receipts recheck the account, grant, organization, record identity and version (%s)', async state => {
      await q('INSERT INTO user_orgs (user_id, org_id, is_active) VALUES ($1, $2, true)', [actor, tenant])
      await q(`INSERT INTO multitable_api_tokens (id, name, token_hash, token_prefix, scopes, created_by, base_ids, sheet_ids)
        VALUES ($1, 'fixture', $2, 'fixture', '["records:write"]'::jsonb, $3, $4, $5)`, [token, key, actor, [base], [sheet]])
      await interrupted({ user: req.user, authenticatedTenantId: tenant, apiTokenId: token })
      if (state === 'inactive') await q('UPDATE users SET is_active = false WHERE id = $1', [actor])
      if (state === 'no-read') await q("UPDATE users SET permissions = '[]'::jsonb WHERE id = $1", [actor])
      if (state === 'revoked') await q('UPDATE multitable_api_tokens SET revoked = true WHERE id = $1', [token])
      if (state === 'removed-member') await q('UPDATE user_orgs SET is_active = false WHERE user_id = $1', [actor])
      if (state === 'removed-field') await q('DELETE FROM meta_fields WHERE id = $1', [input])
      if (state === 'row-denied') {
        await q('UPDATE meta_sheets SET row_level_read_permissions_enabled = true WHERE id = $1', [sheet])
        await q(`INSERT INTO record_permissions (sheet_id, record_id, subject_type, subject_id, access_level)
          VALUES ($1, $2, 'user', $3, 'none')`, [sheet, record, actor])
      }
      if (state === 'rewound') await q('UPDATE meta_records SET version = 1 WHERE id = $1', [record])
      if (state === 'recreated') {
        await q('DELETE FROM meta_records WHERE id = $1', [record])
        expect(await receipts()).toHaveLength(0)
        await q('INSERT INTO meta_records (id, sheet_id, version, data) VALUES ($1, $2, 2, $3::jsonb)',
          [record, sheet, { [input]: 17, [field.id]: 777 }])
      }
      const read = async () => (await q('SELECT data, version, xmin::text AS stamp FROM meta_records WHERE id = $1', [record])).rows[0]
      const before = await read()
      await finishEdits()
      if (state === 'active') expect(await read()).toMatchObject({ version: 2, data: { [field.id]: 34 } })
      else expect(await read()).toEqual(before)
      expect((await q('SELECT id FROM meta_record_revisions WHERE record_id = $1', [record])).rows).toEqual([])
    },
  )

  test('edit receipts have one claimant, skip row locks and reject an expired owner’s acknowledgement', async () => {
    const first = await interrupted()
    await expireEdits()
    const captured: PatchEdit[] = []
    let finish!: () => void
    const barrier = new Promise<void>(resolve => { finish = resolve })
    let ownerIndex = -1
    const owners = [0, 1].map(index => createPatchEditRecovery(async edit => {
      ownerIndex = index
      captured.push(edit)
      await barrier
      return true
    }))
    try {
      await poolManager.get().transaction(async ({ query }) => {
        await query('SELECT 1 FROM meta_patch_formula_edits WHERE ticket = $1 FOR UPDATE', [first])
        await owners[0].scan()
        expect(captured).toEqual([])
      })
      await Promise.all(owners.map(owner => owner.scan()))
      expect(captured).toHaveLength(1)
      expect(captured[0].ticket).not.toBe(first)
      await expireEdits()
      // Renew before a second process checks. No lease may be stolen.
      await owners[ownerIndex].scan()
      await owners[1 - ownerIndex].scan()
      expect(captured).toHaveLength(1)
      const next: PatchEdit[] = []
      const takeover = createPatchEditRecovery(async edit => { next.push(edit); return false })
      await takeover.scan()
      expect(next).toEqual([])
      await expireEdits()
      await takeover.scan()
      await takeover.drain()
      expect(next).toHaveLength(1)
      const checkOwner = (work: PatchEdit) => poolManager.get().transaction(({ query }) => checkPatchEdit(query, work))
      expect(await checkOwner(captured[0])).toBeNull()
      expect(await checkOwner(next[0])).toMatchObject({ userId: actor, isAdminRole: false })
      finish()
      await Promise.all(owners.map(owner => owner.drain()))
      expect((await receipts()).map(row => row.ticket)).toEqual([next[0].ticket])
      await finishEdits()
    } finally {
      finish()
      await Promise.all(owners.map(owner => owner.drain()))
    }
  })

  test.each([['0', '250ms'], ['31ms', '31ms'], ['1min', '250ms']])(
    'edit registration bounds lock waits and respects a shorter writer timeout (%s)', async (initial, expected) => {
      const edits = createPatchEditRecovery(async () => true)
      await edits.track(req, await resolveRequestAccess(req as Request), stage =>
        poolManager.get().transaction(async ({ query }) => {
          await query("SELECT set_config('lock_timeout', $1, true)", [initial])
          await stage.record(query, sheet, new Map([[record, new Set([input])]]), true)
          expect((await query('SHOW lock_timeout')).rows).toEqual([{ lock_timeout: expected }])
        }))
      expect(await receipts()).toHaveLength(0)
    },
  )

  test('unchanged definition and active editor recover from current inputs without a new edit', async () => {
    await save()
    await q('UPDATE meta_records SET data = data || $2::jsonb WHERE id = $1', [record, { [input]: 19 }])
    await expire()
    const stop = startPatchFormulaRecovery()
    await stop()
    await drainPatchFormulaRepairs()
    const row = (await q('SELECT version, data FROM meta_records WHERE id = $1', [record])).rows[0]
    expect(row).toMatchObject({ version: 2, data: { [input]: 19, [field.id]: 38 } })
    expect(await pending()).toEqual([])
  })

  test('a late acknowledgement cannot remove or run a newer edit of the same cell', async () => {
    const first = await save()
    const next = await save()
    expect(first.targets[0].ticket).not.toBe(next.targets[0].ticket)
    expect(await pending()).toHaveLength(1)
    expect(await check(first)).toBeNull()
    const old = createJournaledPatchRepairs(async () => 'done')
    old.enqueue(first)
    await old.drain()
    expect(await pending()).toMatchObject([{ ticket: next.targets[0].ticket }])
    await resume(34, true)
  })

  test.each([false, true])('retries the acknowledgement alone after a ticket lock timeout (replaced=%s)', async replaced => {
    const work = await save()
    const pool = poolManager.get()
    const transaction = pool.transaction.bind(pool)
    const calculate = vi.fn(async () => 'done' as const)
    const queue = createJournaledPatchRepairs(calculate)
    const warnings = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const timeouts: string[] = []
    let current = work.targets[0].ticket
    // A renewal or concurrent edit owns the ticket until the first DELETE
    // has really timed out and rolled back. No timing assumption on CI.
    await transaction(async ({ query }) => {
      const result = await query(`UPDATE meta_patch_formula_repairs SET due_at = now() + interval '8 seconds'
        ${replaced ? ', ticket = gen_random_uuid()' : ''} WHERE record_id = $1 RETURNING ticket`, [record])
      current = result.rows[0].ticket
      let release!: () => void
      const timedOut = new Promise<void>(resolve => { release = resolve })
      vi.spyOn(pool, 'transaction').mockImplementation(async run => {
        try {
          return await transaction(run)
        } catch (error) {
          timeouts.push((error as { code: string }).code)
          release()
          throw error
        }
      })
      queue.enqueue(work)
      await Promise.race([timedOut, queue.drain()])
    })
    await queue.drain()
    expect(timeouts).toEqual(['55P03'])
    expect(calculate).toHaveBeenCalledOnce()
    expect(queue.tickets()).toEqual([])
    expect(await pending()).toMatchObject(replaced ? [{ ticket: current }] : [])
    expect(warnings).not.toHaveBeenCalledWith('[multitable] Deferred formula calculation failed')
  })

  test('another editor request can register its successor while the old calculation still holds the record', async () => {
    const first = await save()
    const next = await poolManager.get().transaction(async ({ query }) => {
      await query('SELECT id FROM meta_records WHERE id = $1 FOR NO KEY UPDATE', [record])
      expect(await checkPatchRepair(query, first)).not.toBeNull()
      // Uses another connection. A lock on the journal key would force a
      // memory-only fallback and lose this newer edit if its process exits.
      return save()
    })
    expect(next.targets[0].ticket).not.toBe(first.targets[0].ticket)
    expect(await pending()).toMatchObject([{ ticket: next.targets[0].ticket, protected_record_id: record }])
    await resume(34, true)
  })

  test('a key-locked target retains its source until a protected handoff succeeds', async () => {
    const editAccess = await resolveRequestAccess(req as Request)
    const register = async () => {
      const handoff = { incomplete: false }
      await collectPatchRepairs({ enqueue: () => {} }, req, { editAccess, handoff }, async busy => {
        busy(record, sheet, [{ field, inputIds: [field.id, input] }])
      })
      return handoff.incomplete
    }
    await poolManager.get().transaction(async ({ query }) => {
      await query('SELECT id FROM meta_records WHERE id = $1 FOR UPDATE', [record])
      expect(await register()).toBe(true)
      expect(await pending()).toMatchObject([{ protected_record_id: null }])
    })
    expect(await register()).toBe(false)
    expect(await pending()).toMatchObject([{ protected_record_id: record }])
    await q('UPDATE meta_records SET yjs_incarnation = DEFAULT WHERE id = $1', [record])
    await resume(34, true)
  })

  test('an old unprotected task still requires the original collaboration identity', async () => {
    await save()
    await q('UPDATE meta_patch_formula_repairs SET protected_record_id = NULL WHERE record_id = $1', [record])
    await q('UPDATE meta_records SET yjs_incarnation = DEFAULT WHERE id = $1', [record])
    await resume(20, false)
  })

  test('one batch coalesces repeated reports without storing cell values, formula text or grants', async () => {
    const captured: PatchFormulaRepair[] = []
    const editAccess = await resolveRequestAccess(req as Request)
    await collectPatchRepairs({ enqueue: work => captured.push(work) }, req, { editAccess }, async onBusy => {
      const target = { field, inputIds: [input, field.id] }
      onBusy(record, sheet, [target])
      onBusy(record, sheet, [target])
    })
    expect(captured).toHaveLength(1)
    const rows = await pending()
    expect(rows).toMatchObject([{ ticket: captured[0].targets[0].ticket, access_mode: 'limited' }])
    expect(Object.keys(rows[0])).not.toContain('data')
    const serialized = JSON.stringify(rows)
    for (const text of [field.property.expression, ...perms]) expect(serialized).not.toContain(text)
    await resume(34, true)
  })

  test('a connection failure with unknown commit outcome leaves the generation recoverable', async () => {
    const first = await save()
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const failed = createJournaledPatchRepairs(async () => {
      throw Object.assign(new Error('synthetic connection failure'), { code: '08006' })
    })
    failed.enqueue(first)
    await failed.drain()
    expect(warn).toHaveBeenCalledWith('[multitable] Deferred formula calculation failed')
    expect(failed.tickets()).toEqual([])
    expect(await pending()).toMatchObject([{ ticket: first.targets[0].ticket }])
    await resume(34, true)
  })

  test('renews live work, then a single replica claims the expired generation', async () => {
    const first = await save()
    await expire()
    expect(await claim([first.targets[0].ticket!])).toEqual([])
    expect(await claim()).toEqual([])
    await expire()
    const [a, b] = await Promise.all([claim(), claim()])
    expect([a.length, b.length].sort()).toEqual([0, 1])
    const [claimed] = [...a, ...b]
    expect(await check(first)).toBeNull()
    expect((await check(claimed))?.access).toMatchObject({ userId: actor, isAdminRole: false })
    // The winner can also disappear before executing.
    await resume(34, true)
  })

  test('a scanner skips an uncommitted row immediately', async () => {
    const work = await save()
    await expire()
    await poolManager.get().transaction(async ({ query }) => {
      await query('SELECT ticket FROM meta_patch_formula_repairs WHERE record_id = $1 FOR UPDATE', [record])
      expect(await claim()).toHaveLength(0)
      expect(await claim([work.targets[0].ticket!])).toHaveLength(0)
    })
    await resume(34, true)
  })

  test.each(['disabled', 'deleted', 'revoked', 'password', 'no-account'] as const)(
    'a %s account cannot use the former request authority', async mode => {
      await save()
      if (mode === 'disabled') await q('UPDATE users SET is_active = FALSE WHERE id = $1', [actor])
      if (mode === 'deleted') await q('UPDATE users SET deleted_at = now() WHERE id = $1', [actor])
      if (mode === 'revoked') await q("UPDATE users SET permissions = '[]'::jsonb WHERE id = $1", [actor])
      if (mode === 'password') await q('UPDATE users SET must_change_password = TRUE WHERE id = $1', [actor])
      if (mode === 'no-account') await q('DELETE FROM users WHERE id = $1', [actor])
      await resume(20, false)
    },
  )

  test('an unprivileged request cannot inherit a later global administrator grant', async () => {
    await save({ user: { id: actor, perms: ['comments:read'] } })
    await q("UPDATE users SET role = 'admin' WHERE id = $1", [actor])
    await resume(20, false)
  })

  test('a database-resolved editor cannot inherit a later role or additional permissions', async () => {
    const original = await save({ user: { id: actor } })
    await q("INSERT INTO user_roles (user_id, role_id) VALUES ($1, 'admin')", [actor])
    await q('UPDATE users SET permissions = $2::jsonb WHERE id = $1', [actor, JSON.stringify([...perms, 'multitable:share'])])
    await expire()
    const [adopted] = await claim()
    expect(await check(original)).toBeNull()
    const access = (await check(adopted))?.access
    expect(access?.isAdminRole).toBe(false)
    expect(access?.permissions.sort()).toEqual([...perms].sort())
    await resume(34, true)
  })

  test('an empty database grant cannot become an unrestricted request after the edit', async () => {
    await q("UPDATE users SET permissions = '[]'::jsonb WHERE id = $1", [actor])
    const original = await save({ user: { id: actor } })
    expect(original.limit).toEqual({ mode: 'limited', digests: [] })
    await q('UPDATE users SET permissions = $2::jsonb WHERE id = $1', [actor, JSON.stringify(perms)])
    await resume(20, false)
  })

  test.each([
    ['multitable:write', 'multitable:*'],
    ['multitable:*', 'multitable:write'],
    ['multitable:write', '*:*'],
  ])('retains common read access when grants use different spellings (%s then %s)', async (initial, current) => {
    await save({ user: { id: actor, perms: [initial] } })
    await q('UPDATE users SET permissions = $2::jsonb WHERE id = $1',
      [actor, JSON.stringify([current, 'multitable:base:admin'])])
    await expire()
    const [adopted] = await claim()
    const access = (await check(adopted))?.access
    expect(access).toMatchObject({ isAdminRole: false, permissions: ['multitable:read'] })
    await resume(34, true)
  })

  test.each([true, false])('an administrator resolved only through RBAC still needs that role (%s)', async active => {
    await q("UPDATE users SET permissions = '[]'::jsonb WHERE id = $1", [actor])
    await q("INSERT INTO user_roles (user_id, role_id) VALUES ($1, 'admin')", [actor])
    const original = await save({ user: { id: actor } })
    expect(original.limit.mode).toBe('database')
    if (!active) {
      await q('DELETE FROM user_roles WHERE user_id = $1', [actor])
      // The original edit did not carry an explicit administrator claim.
      await q("UPDATE users SET role = 'admin' WHERE id = $1", [actor])
    }
    expect((await check(original))?.access.isAdminRole).toBe(active)
    await resume(active ? 34 : 20, active)
  })

  test('a former admin cannot use an old admin claim after demotion', async () => {
    await q("UPDATE users SET role = 'admin' WHERE id = $1", [actor])
    await save({ user: { id: actor, roles: ['admin'] } })
    await q("UPDATE users SET role = 'member', permissions = '[]'::jsonb WHERE id = $1", [actor])
    await resume(20, false)
  })

  test.each([true, false])('the verified organization still requires a live membership (%s)', async active => {
    await q('INSERT INTO user_orgs (user_id, org_id, is_active) VALUES ($1, $2, true)', [actor, tenant])
    await save({ user: req.user, authenticatedTenantId: tenant })
    if (!active) await q('UPDATE user_orgs SET is_active = false WHERE user_id = $1', [actor])
    await resume(active ? 34 : 20, active)
  })

  test.each(['active', 'unscoped', 'revoked', 'expired', 'read-only', 'other-base', 'other-sheet'])(
    'requires a live API grant for the original edit (%s)', async state => {
      await q(`INSERT INTO multitable_api_tokens (id, name, token_hash, token_prefix, scopes, created_by, base_ids, sheet_ids)
        VALUES ($1, 'fixture', $2, 'fixture', '["records:write"]'::jsonb, $3, $4, $5)`,
      [token, key, actor, state === 'unscoped' ? null : [base], state === 'unscoped' ? [] : [sheet]])
      await save({ user: { id: actor }, apiTokenId: token })
      if (state === 'revoked') await q('UPDATE multitable_api_tokens SET revoked = true WHERE id = $1', [token])
      if (state === 'expired') await q('UPDATE multitable_api_tokens SET expires_at = now() WHERE id = $1', [token])
      if (state === 'read-only') await q('UPDATE multitable_api_tokens SET scopes = $2 WHERE id = $1', [token, '["records:read"]'])
      if (state === 'other-base') await q('UPDATE multitable_api_tokens SET base_ids = $2 WHERE id = $1', [token, ['elsewhere']])
      if (state === 'other-sheet') await q('UPDATE multitable_api_tokens SET sheet_ids = $2 WHERE id = $1', [token, ['elsewhere']])
      const active = state === 'active' || state === 'unscoped'
      await resume(active ? 34 : 20, active)
    },
  )

  test('a re-created record with the same id cannot inherit an old task', async () => {
    await save()
    const [{ incarnation }] = await pending()
    await q('DELETE FROM meta_records WHERE id = $1', [record])
    expect(await pending()).toEqual([])
    await q('INSERT INTO meta_records (id, sheet_id, version, data, yjs_incarnation) VALUES ($1, $2, 2, $3::jsonb, $4)',
      [record, sheet, { [input]: 17, [field.id]: 777 }, incarnation])
    await resume(777, false)
  })

  test.each(['removed', 'replaced'])('drops a %s formula without touching the record', async mode => {
    await save()
    if (mode === 'removed') await q('DELETE FROM meta_fields WHERE id = $1', [field.id])
    else await q('UPDATE meta_fields SET property = $2::jsonb WHERE id = $1', [field.id, { expression: '=888' }])
    await resume(20, false)
  })
}
