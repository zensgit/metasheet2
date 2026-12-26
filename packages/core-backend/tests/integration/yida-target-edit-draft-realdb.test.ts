// #7066. Real migration, PostgreSQL transactions, live integration ACL and host security.
// The project-sheet access port is synthetic. No host boot, HTTP or YiDa connection.
import { randomBytes, randomUUID } from 'node:crypto'
import type { Request } from 'express'
import { Kysely, PostgresDialect, sql } from 'kysely'
import { Pool, type PoolClient } from 'pg'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  down, up, YIDA_TARGET_EDIT_DRAFTS_DOWN_REFUSED_CODE,
} from '../../src/db/migrations/zzzz20261226100000_create_integration_yida_target_edit_drafts'
import { provisionYidaInitializationAnchor, type YidaInitializationDatabase } from '../../src/integration/yida-initialization-bootstrap'
import type { YidaSheetSourceDependencies } from '../../src/integration/yida-sheet-source'
import { createYidaTargetEditDraftRuntime } from '../../src/integration/yida-target-edit-draft-runtime'
import type { Queryable } from '../../src/multitable/automation-durable-dispatcher'
import { PluginRuntimeSecurityService } from '../../src/security/plugin-runtime-security-service'

const owner = { actorId: 'synthetic-owner', tenantId: 'synthetic-tenant', workspaceId: null }
const otherAdmin = { ...owner, actorId: 'synthetic-other-admin' }
const otherTenant = { ...owner, tenantId: 'synthetic-other-tenant' }
const sheetId = 'synthetic-sheet'
const targetRef = randomUUID()
const target = { appType: 'APP_SYNTHETIC02', formUuid: 'FORM-SYNTHETIC02' }
const linked = { ...target, slot: 2, targetRef }
const draft = (name: string) => ({
  name, viewId: '', enabled: true, reviewRef: '', connectionId: '', appType: '', formUuid: '',
  rows: [], baseVersion: 0, registeredTargetRef: '',
})

it('sentinel: YiDa target edit drafts require EXPECT_DB=1 and a dedicated DATABASE_URL', () => {
  expect(process.env.EXPECT_DB).toBe('1')
  expect(Boolean(process.env.DATABASE_URL)).toBe(true)
})
const realdb = process.env.EXPECT_DB === '1' && process.env.DATABASE_URL ? describe : describe.skip

realdb('YiDa target edit drafts in an isolated PostgreSQL schema', () => {
  let pool: Pool, db: Kysely<unknown>, admin: PoolClient, schema: string
  const database: YidaInitializationDatabase = {
    async transaction<T>(work: (trx: Queryable) => Promise<T>) {
      const client = await pool.connect()
      try {
        await client.query('BEGIN ISOLATION LEVEL READ COMMITTED')
        await client.query(`SET LOCAL search_path TO ${schema}`)
        await client.query("SET LOCAL statement_timeout = '10s'")
        const result = await work({ query: async (text, params) => {
          const { rows, rowCount } = await client.query(text, params)
          return { rows, rowCount }
        } })
        await client.query('COMMIT')
        return result
      } catch (error) {
        await client.query('ROLLBACK')
        throw error
      } finally {
        client.release()
      }
    },
  }
  const migrate = (step: typeof up) => db.transaction().execute(async trx => {
    await sql.raw(`SET LOCAL search_path TO ${schema}`).execute(trx)
    await step(trx)
  })
  beforeAll(async () => {
    vi.stubEnv('ENCRYPTION_KEY', randomBytes(32).toString('hex'))
    vi.stubEnv('ENCRYPTION_SALT', randomBytes(32).toString('hex'))
    pool = new Pool({ connectionString: process.env.DATABASE_URL, max: 5, connectionTimeoutMillis: 5000 })
    db = new Kysely<unknown>({ dialect: new PostgresDialect({ pool }) })
    admin = await pool.connect()
  })
  afterAll(async () => {
    vi.unstubAllEnvs()
    admin?.release()
    await db?.destroy()
  })
  beforeEach(async () => {
    schema = 'yida_target_edit_' + randomUUID().replaceAll('-', '')
    await admin.query(`CREATE SCHEMA ${schema}`)
    await admin.query(`SET search_path TO ${schema}`)
    await migrate(up)
  })
  afterEach(async () => {
    if (schema) await admin.query(`DROP SCHEMA ${schema} CASCADE`)
  })

  it('runs up twice, enforces sealed rows and no PUBLIC grants, and allows down only on an empty table', async () => {
    await migrate(up)
    const grants = await admin.query(`SELECT 1 FROM pg_class c,
      LATERAL aclexplode(coalesce(c.relacl, acldefault('r', c.relowner))) a
      WHERE c.oid='integration_yida_target_edit_drafts'::regclass AND a.grantee=0`)
    expect(grants.rows).toHaveLength(0)
    const insert = (version: number, payload: string) => admin.query(`INSERT INTO integration_yida_target_edit_drafts
      (tenant_id, owner_id, sheet_id, target_ref, version, payload_encrypted) VALUES ($1,$2,$3,'',$4,$5)`,
      [owner.tenantId, owner.actorId, sheetId, version, payload])
    await expect(insert(1, 'plain')).rejects.toMatchObject({ code: '23514' })
    await expect(insert(0, 'enc:synthetic')).rejects.toMatchObject({ code: '23514' })
    await insert(1, 'enc:synthetic')
    await expect(migrate(down)).rejects.toMatchObject({ code: '55000', message: YIDA_TARGET_EDIT_DRAFTS_DOWN_REFUSED_CODE })
    expect((await admin.query('DELETE FROM integration_yida_target_edit_drafts')).rowCount).toBe(1)
    await migrate(down)
    expect((await admin.query("SELECT to_regclass('integration_yida_target_edit_drafts') AS name")).rows[0].name).toBeNull()
  })

  async function initializedRuntime() {
    await admin.query(`CREATE TABLE user_roles(user_id text,role_id text);
      CREATE TABLE role_permissions(role_id text,permission_code text);
      CREATE TABLE user_permissions(user_id text,permission_code text);
      CREATE TABLE users(id text PRIMARY KEY,role text,is_active boolean,activation_status text,permissions jsonb);
      CREATE TABLE user_orgs(user_id text,org_id text,is_active boolean);
      CREATE TABLE org_isolation_rules(rule text,mode text);
      CREATE TABLE user_home_org(user_id text,org_id text);
      CREATE TABLE user_namespace_admissions(user_id text,namespace text,enabled boolean);
      CREATE TABLE integration_yida_initialization_anchor(slot int PRIMARY KEY,command_id text,owner_id text,tenant_id text,workspace_id text);
      CREATE TABLE integration_yida_initializations(slot int PRIMARY KEY,command_id text)`)
    for (const { actorId } of [owner, otherAdmin]) {
      await admin.query("INSERT INTO users VALUES($1,'admin',true,'activated','[]')", [actorId])
      await admin.query("INSERT INTO user_roles VALUES($1,'admin')", [actorId])
      await admin.query('INSERT INTO user_orgs VALUES($1,$2,true),($1,$3,true)', [actorId, owner.tenantId, otherTenant.tenantId])
    }
    const anchor = await provisionYidaInitializationAnchor({ database }, { ownerId: owner.actorId, tenantId: owner.tenantId })
    await admin.query('INSERT INTO integration_yida_initializations VALUES(1,$1)', [anchor.commandId])
    const runtime = createYidaTargetEditDraftRuntime({ database, security: new PluginRuntimeSecurityService(), readEnablement: () => 'true' })
    return (input: unknown, actor = owner) => {
      const sheet = {
        resolveAccess: async () => ({ userId: actor.actorId, live: true, canRead: true, canExport: true, bounded: false }),
        resolveProjectSheet: async () => ({ projectNo: 'SYN' }),
      } as unknown as YidaSheetSourceDependencies
      return runtime.execute({} as Request, actor, sheet, [linked], input, new AbortController().signal)
    }
  }

  it('keeps the new and linked targets separate per sheet, tenant and admin after initialization', async () => {
    const execute = await initializedRuntime()
    const save = { kind: 'save', expectedVersion: 0, sheetId, targetRef: '', draft: draft('new') }
    await execute(save)
    await execute({ ...save, targetRef, draft: { ...draft('linked'), ...target } })
    await execute({ ...save, sheetId: 'other-sheet', draft: draft('other') })
    const list = { kind: 'list', sheetId }
    for (const actor of [otherAdmin, otherTenant]) {
      // The same sheet/target key can exist in both scopes. These copied envelopes
      // have the wrong binding for their new keys and must never reach the reader.
      const copied = await admin.query(`INSERT INTO integration_yida_target_edit_drafts
        (tenant_id,owner_id,sheet_id,target_ref,version,payload_encrypted)
        SELECT $1,$2,sheet_id,target_ref,version,payload_encrypted FROM integration_yida_target_edit_drafts
        WHERE tenant_id=$3 AND owner_id=$4 AND sheet_id=$5 AND target_ref=''`,
        [actor.tenantId, actor.actorId, owner.tenantId, owner.actorId, sheetId])
      expect(copied.rowCount).toBe(1)
      await expect(execute(list, actor)).rejects.toMatchObject({ code: 'YIDA_SETUP_DRAFT_DENIED' })
    }
    await expect(execute(list)).resolves.toMatchObject({ drafts: expect.arrayContaining([
      expect.objectContaining({ targetRef: '', draft: draft('new') }),
      expect.objectContaining({ targetRef, draft: { ...draft('linked'), ...target } }),
    ]) })
    await execute({ kind: 'discard', sheetId, targetRef, expectedVersion: 1 })
    await expect(execute(list)).resolves.toMatchObject({ drafts: [{ targetRef: '', draft: draft('new') }] })
    await expect(execute({ ...list, sheetId: 'other-sheet' })).resolves.toMatchObject({ drafts: [{ draft: draft('other') }] })
    await admin.query('UPDATE users SET is_active=false WHERE id=$1', [owner.actorId])
    await expect(execute(list)).rejects.toMatchObject({ code: 'YIDA_SETUP_DRAFT_DENIED' })
  })

  it('admits one concurrent create, one concurrent update and refuses a stale discard', async () => {
    const execute = await initializedRuntime()
    for (const expectedVersion of [0, 1]) {
      const writes = ['window-one', 'window-two'].map(name => ({
        kind: 'save', sheetId, targetRef: '', expectedVersion, draft: draft(name + expectedVersion),
      }))
      const results = await Promise.allSettled(writes.map(input => execute(input)))
      const winner = results.findIndex(result => result.status === 'fulfilled')
      expect(winner).toBeGreaterThanOrEqual(0)
      expect(results[1 - winner]).toMatchObject({ status: 'rejected', reason: { code: 'YIDA_SETUP_DRAFT_CONFLICT' } })
      await expect(execute({ kind: 'list', sheetId })).resolves.toMatchObject({
        drafts: [{ targetRef: '', version: expectedVersion + 1, draft: writes[winner].draft }],
      })
    }
    await expect(execute({ kind: 'discard', sheetId, targetRef: '', expectedVersion: 1 }))
      .rejects.toMatchObject({ code: 'YIDA_SETUP_DRAFT_CONFLICT' })
    await expect(execute({ kind: 'list', sheetId })).resolves.toMatchObject({ drafts: [{ version: 2 }] })
  })

  it('expires only this tenant\'s drafts and leaves another tenant\'s old draft in place', async () => {
    const execute = await initializedRuntime()
    await execute({ kind: 'save', expectedVersion: 0, sheetId, targetRef: '', draft: draft('expired') })
    await execute({ kind: 'save', expectedVersion: 0, sheetId: 'fresh-sheet', targetRef: '', draft: draft('fresh') })
    await admin.query(`INSERT INTO integration_yida_target_edit_drafts (tenant_id,owner_id,sheet_id,target_ref,version,payload_encrypted)
      VALUES ($1,$2,$3,'',1,'enc:synthetic')`, [otherTenant.tenantId, owner.actorId, sheetId])
    await admin.query("UPDATE integration_yida_target_edit_drafts SET updated_at=NOW() - INTERVAL '31 days' WHERE sheet_id=$1", [sheetId])
    await expect(execute({ kind: 'list', sheetId })).resolves.toEqual({ drafts: [] })
    const left = await admin.query('SELECT tenant_id, sheet_id FROM integration_yida_target_edit_drafts ORDER BY sheet_id')
    expect(left.rows).toEqual([
      { tenant_id: owner.tenantId, sheet_id: 'fresh-sheet' },
      { tenant_id: otherTenant.tenantId, sheet_id: sheetId },
    ])
  })
})
