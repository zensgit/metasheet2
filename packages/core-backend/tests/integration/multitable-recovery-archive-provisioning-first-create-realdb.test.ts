import { randomUUID } from 'node:crypto'
import express from 'express'
import request from 'supertest'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

import { poolManager } from '../../src/integration/db/connection-pool'
import { canonicalSheetFenceKey, fenceWriterEntry } from '../../src/multitable/canonical-sheet-fence'
import { assertPluginOwnsObject, claimPluginObjectScope } from '../../src/multitable/plugin-scope'
import {
  createSheet,
  ensureObject,
  ensureSheet,
  getObjectSheetId,
  type MultitableProvisioningQueryFn,
} from '../../src/multitable/provisioning'
import { STOCK_PREP_OVERVIEW_SHEET_KIND } from '../../src/multitable/system-sheet-predicate'
import { univerMetaRouter } from '../../src/routes/univer-meta'
import { deleteFixtureAuthorizationVersions } from '../utils/multitable-db-fixture-cleanup'

if (!process.env.DATABASE_URL?.trim()) throw new Error('ARCHIVE_PROVISIONING_DATABASE_URL_REQUIRED')

const suffix = randomUUID().slice(0, 12)
const actorId = `provision-owner-${suffix}`
const baseId = `provision-base-${suffix}`
const foreignBaseId = `provision-foreign-${suffix}`
const templateBaseName = `Synthetic template ${suffix}`
const projectId = `stock-prep-project-${suffix}`
const descriptor = {
  id: 'lines',
  name: 'Synthetic stock preparation',
  fields: [{ id: 'material', name: 'Material', type: 'string' as const }],
}
const sheetId = getObjectSheetId(projectId, descriptor.id)
const pool = () => poolManager.get()
const q = (sql: string, params: unknown[] = []) => pool().query(sql, params)
const tx = <T>(run: (query: MultitableProvisioningQueryFn) => Promise<T>) =>
  pool().transaction(({ query }) => run(query))
const install = () => request(app).post('/api/multitable/templates/project-tracker/install').send({ baseName: templateBaseName })

const app = express()
app.use(express.json())
app.use((req, _res, next) => {
  req.user = { id: actorId, role: 'admin' } as express.Request['user']
  next()
})
app.use('/api/multitable', univerMetaRouter())

describe('archive writer admission for first-time sheet provisioning', () => {
  beforeAll(async () => {
    await q(
      "INSERT INTO users (id, email, name, password_hash, role, is_active, is_admin) VALUES ($1, $2, $1, 'synthetic', 'admin', true, true)",
      [actorId, `${actorId}@example.invalid`],
    )
    await q('INSERT INTO meta_bases (id, name, owner_id) VALUES ($1, $1, $3), ($2, $2, $3)', [baseId, foreignBaseId, actorId])
  })

  beforeEach(() => {
    vi.stubEnv('MULTITABLE_ENABLE_WRITER_FENCE', 'true')
    vi.stubEnv('MULTITABLE_RECOVERY_ARCHIVE_ENABLED', 'true')
    vi.stubEnv('RBAC_BYPASS', 'false')
    vi.stubEnv('RBAC_TOKEN_TRUST', 'false')
  })

  afterEach(() => vi.unstubAllEnvs())

  afterAll(() => tx(async query => {
    const bases = await query('SELECT id FROM meta_bases WHERE owner_id = $1', [actorId])
    const baseIds = (bases.rows as Array<{ id: string }>).map(({ id }) => id)
    const sheets = await query('DELETE FROM meta_sheets WHERE base_id = ANY($1::text[]) RETURNING id', [baseIds])
    const sheetIds = (sheets.rows as Array<{ id: string }>).map(({ id }) => id)
    await query('DELETE FROM meta_multitable_template_installs WHERE actor_id = $1', [actorId])
    await query('DELETE FROM meta_bases WHERE id = ANY($1::text[]) AND owner_id = $2', [baseIds, actorId])
    await query('DELETE FROM users WHERE id = $1', [actorId])
    await deleteFixtureAuthorizationVersions(query, sheetIds, [actorId])

    const remnants = await query(`
      SELECT (SELECT count(*)::int FROM meta_sheets WHERE id = ANY($1::text[]) OR base_id = ANY($2::text[])) AS sheets,
             (SELECT count(*)::int FROM meta_fields WHERE sheet_id = ANY($1::text[])) AS fields,
             (SELECT count(*)::int FROM meta_views WHERE sheet_id = ANY($1::text[])) AS views,
             (SELECT count(*)::int FROM plugin_multitable_object_registry WHERE sheet_id = ANY($1::text[])) AS registry,
             (SELECT count(*)::int FROM meta_multitable_template_installs WHERE actor_id = $3) AS installs,
             (SELECT count(*)::int FROM user_sessions WHERE user_id = $3) AS sessions
    `, [sheetIds, baseIds, actorId])
    expect(remnants.rows).toEqual([{ sheets: 0, fields: 0, views: 0, registry: 0, installs: 0, sessions: 0 }])
  }))

  it('creates and reuses an owned stock-preparation sheet with its fields', async () => {
    const provision = (pluginName: string) => tx(async query => {
      const scope = { pluginName, projectId, objectId: descriptor.id }
      await assertPluginOwnsObject(query, scope)
      const result = await ensureObject({ query, projectId, baseId, descriptor })
      await claimPluginObjectScope(query, { ...scope, sheetId: result.sheet.id })
      return result
    })
    const pluginName = 'plugin-integration-core'
    const first = await provision(pluginName)
    expect(first.sheet).toMatchObject({ id: sheetId, baseId, systemKind: null })
    expect(first.fields).toEqual([expect.objectContaining({ sheetId, name: 'Material' })])
    const replay = await provision(pluginName)
    expect(replay).toEqual(first)
    await expect(provision('plugin-other-synthetic')).rejects.toMatchObject({ code: 'MULTITABLE_OBJECT_SCOPE_FORBIDDEN' })
    expect((await q('SELECT recovery_writer_state FROM meta_sheets WHERE id = $1', [sheetId])).rows)
      .toEqual([{ recovery_writer_state: null }])
  })

  it('creates a stamped system sheet through a caller adapter that returns only rows', async () => {
    const overview = { ...descriptor, id: 'overview' }
    const created = await tx(query => ensureObject({
      query: async (sql, params) => ({ rows: (await query(sql, params)).rows }),
      projectId,
      baseId,
      descriptor: overview,
      systemKind: STOCK_PREP_OVERVIEW_SHEET_KIND,
    }))
    expect(created.sheet).toMatchObject({
      id: getObjectSheetId(projectId, overview.id),
      baseId,
      systemKind: STOCK_PREP_OVERVIEW_SHEET_KIND,
    })
  })

  it('rejects blocked and soft-deleted existing sheets and preserves an unblocked create collision', async () => {
    const id = getObjectSheetId(projectId, 'occupied')
    await q('INSERT INTO meta_sheets (id, base_id, name) VALUES ($1, $2, $3)', [id, baseId, 'Existing'])
    const input = (query: MultitableProvisioningQueryFn) => ({ query, sheetId: id, baseId, name: 'Replacement' })
    await expect(tx(query => createSheet(input(query)))).resolves.toEqual({ created: false, sheet: null })
    await expect(tx(query => ensureSheet({ ...input(query), systemKind: STOCK_PREP_OVERVIEW_SHEET_KIND })))
      .rejects.toMatchObject({ code: 'SHEET_SYSTEM_KIND_CONFLICT' })
    await q("UPDATE meta_sheets SET recovery_writer_state = 'applying' WHERE id = $1", [id])
    for (const provision of [createSheet, ensureSheet]) {
      await expect(tx(query => provision(input(query))))
        .rejects.toMatchObject({ code: 'SHEET_WRITER_BLOCKED', state: 'applying' })
    }
    await q('UPDATE meta_sheets SET deleted_at = now(), recovery_writer_state = NULL WHERE id = $1', [id])
    await expect(tx(query => createSheet(input(query)))).resolves.toEqual({ created: false, sheet: null })
    await expect(tx(query => ensureSheet(input(query)))).rejects.toThrow('Failed to ensure sheet')
    expect((await q('SELECT name, system_kind, deleted_at IS NOT NULL AS deleted FROM meta_sheets WHERE id = $1', [id])).rows)
      .toEqual([{ name: 'Existing', system_kind: null, deleted: true }])
  })

  it('does not admit a durable block committed after the empty-id probe', async () => {
    const id = getObjectSheetId(projectId, 'racing-occupant')
    let raced = false
    const create = tx(query => createSheet({
      query: async (sql, params) => {
        if (/^\s*INSERT INTO (?:public\.)?meta_sheets\b/.test(sql)) {
          raced = true
          const lock = await q('SELECT pg_try_advisory_xact_lock(hashtext($1)) AS acquired', [canonicalSheetFenceKey(id)])
          expect(lock.rows).toEqual([{ acquired: false }])
          await q(
            "INSERT INTO meta_sheets (id, base_id, name, recovery_writer_state) VALUES ($1, $2, 'Racing', 'applying')",
            [id, baseId],
          )
        }
        return query(sql, params)
      },
      baseId,
      sheetId: id,
      name: 'New',
    }))
    await expect(create).rejects.toMatchObject({ code: 'SHEET_WRITER_BLOCKED', state: 'applying' })
    expect(raced).toBe(true)
    expect((await q('SELECT name, recovery_writer_state FROM meta_sheets WHERE id = $1', [id])).rows)
      .toEqual([{ name: 'Racing', recovery_writer_state: 'applying' }])
  })

  it.each(['rowCount', 'rowsOnly'] as const)('refuses late adoption of a sheet in another base with %s', async adapter => {
    const racingDescriptor = { ...descriptor, id: `racing-foreign-${adapter}` }
    const id = getObjectSheetId(projectId, racingDescriptor.id)
    const scope = { pluginName: 'plugin-integration-core', projectId, objectId: racingDescriptor.id }
    const downstreamWrites: string[] = []
    const provision = tx(async query => {
      const routedQuery: MultitableProvisioningQueryFn = async (sql, params) => {
        if (/^\s*INSERT INTO public\.meta_sheets\b/.test(sql)) {
          await q(
            "INSERT INTO meta_sheets (id, base_id, name) VALUES ($1, $2, 'Concurrent occupant')",
            [id, foreignBaseId],
          )
        }
        if (/^\s*INSERT INTO (?:public\.)?(meta_fields|plugin_multitable_object_registry)\b/.test(sql)) {
          downstreamWrites.push(sql)
        }
        const result = await query(sql, params)
        return adapter === 'rowsOnly' ? { rows: result.rows } : result
      }
      await assertPluginOwnsObject(routedQuery, scope)
      const created = await ensureObject({ query: routedQuery, projectId, baseId, descriptor: racingDescriptor })
      await claimPluginObjectScope(routedQuery, { ...scope, sheetId: created.sheet.id })
    })
    await expect(provision).rejects.toMatchObject({ code: 'SHEET_WRITER_BLOCKED', state: null })
    expect(downstreamWrites).toEqual([])
    expect((await q('SELECT base_id, name, recovery_writer_state FROM meta_sheets WHERE id = $1', [id])).rows)
      .toEqual([{ base_id: foreignBaseId, name: 'Concurrent occupant', recovery_writer_state: null }])
    expect((await q('SELECT id FROM meta_fields WHERE sheet_id = $1', [id])).rows).toEqual([])
    expect((await q('SELECT sheet_id FROM plugin_multitable_object_registry WHERE sheet_id = $1', [id])).rows).toEqual([])
  })

  it('keeps the ordinary fence strict and refuses autocommit or SERIALIZABLE provisioning', async () => {
    const id = getObjectSheetId(projectId, 'invalid-txn')
    const provision = (query: MultitableProvisioningQueryFn) => createSheet({ query, sheetId: id, baseId, name: 'Invalid' })
    await expect(tx(query => fenceWriterEntry(query, id))).rejects.toMatchObject({ code: 'SHEET_WRITER_BLOCKED' })
    await expect(provision(q)).rejects.toMatchObject({ code: 'SHEET_WRITER_BLOCKED' })
    await expect(tx(async query => {
      await query('SET TRANSACTION ISOLATION LEVEL SERIALIZABLE')
      return provision(query)
    })).rejects.toMatchObject({ code: 'SHEET_WRITER_BLOCKED' })
    expect((await q('SELECT id FROM meta_sheets WHERE id = $1', [id])).rows).toEqual([])
  })

  it('rolls a fresh sheet and field back after later work fails', async () => {
    const rollbackProject = `${projectId}-rollback`
    const id = getObjectSheetId(rollbackProject, descriptor.id)
    await expect(tx(async query => {
      const created = await ensureObject({ query, projectId: rollbackProject, baseId, descriptor })
      expect(created.fields).toHaveLength(1)
      await query('SELECT 1 / 0')
    })).rejects.toMatchObject({ code: '22012' })
    expect((await q('SELECT id FROM meta_sheets WHERE id = $1', [id])).rows).toEqual([])
    expect((await q('SELECT id FROM meta_fields WHERE sheet_id = $1', [id])).rows).toEqual([])
  })

  it('refuses a new row whose version changes before the identity-bound read', async () => {
    const id = getObjectSheetId(projectId, 'changed-birth-row')
    let changed = false
    await expect(tx(query => createSheet({
      query: async (sql, params) => {
        const result = await query(sql, params)
        if (/^\s*INSERT INTO public\.meta_sheets\b/.test(sql)) {
          await query('SAVEPOINT change_birth_row')
          const update = await query("UPDATE meta_sheets SET name = 'Changed' WHERE id = $1", [id])
          changed = update.rowCount === 1
          await query('RELEASE SAVEPOINT change_birth_row')
        }
        return result
      },
      sheetId: id,
      baseId,
      name: 'New',
    }))).rejects.toMatchObject({ code: 'SHEET_WRITER_BLOCKED' })
    expect(changed).toBe(true)
    expect((await q('SELECT id FROM meta_sheets WHERE id = $1', [id])).rows).toEqual([])
  })

  it('installs a built-in template through HTTP with its owned base, sheets, fields and views', async () => {
    const first = await install()
    expect(first.status, JSON.stringify(first.body)).toBe(201)
    const { base, sheets, fields, views } = first.body.data
    expect(base).toMatchObject({ ownerId: actorId, name: templateBaseName })
    expect(sheets.length).toBeGreaterThan(0)
    expect(fields.length).toBeGreaterThan(0)
    expect(views.length).toBeGreaterThan(0)
    const installed = await q('SELECT id, recovery_writer_state FROM meta_sheets WHERE base_id = $1', [base.id])
    expect(installed.rows).toEqual(expect.arrayContaining(sheets.map(({ id }: { id: string }) =>
      ({ id, recovery_writer_state: null }))))
    expect((await q('SELECT id FROM meta_fields WHERE sheet_id = ANY($1::text[])', [sheets.map(({ id }: { id: string }) => id)]))
      .rows).toHaveLength(fields.length)
    expect((await q('SELECT id FROM meta_views WHERE sheet_id = ANY($1::text[])', [sheets.map(({ id }: { id: string }) => id)]))
      .rows).toHaveLength(views.length)
    const replay = await install()
    expect(replay.status).toBe(201)
    expect(replay.body).toEqual(first.body)
  })
})
