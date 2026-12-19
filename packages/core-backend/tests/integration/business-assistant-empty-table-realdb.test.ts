import { randomBytes, randomUUID } from 'node:crypto'
import { once } from 'node:events'
import type { Server } from 'node:http'
import express from 'express'
import jwt from 'jsonwebtoken'
import request from 'supertest'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import type { poolManager as MainPoolManager } from '../../src/integration/db/connection-pool'

const suffix = randomUUID().slice(0, 12)
const owner = `draft-owner-${suffix}`
const other = `draft-other-${suffix}`
const baseId = `draft-base-${suffix}`
const permissions = ['multitable:manage-schema', 'multitable:write']
const prefix = '/api/multitable/business-assistant/drafts'
const draft = {
  kind: 'emptyTable', baseId, name: '采购跟进表',
  fields: [
    { name: '负责人', type: 'string' }, { name: '说明', type: 'longText' },
    { name: '数量', type: 'number' }, { name: '需求日期', type: 'date' },
    { name: '完成', type: 'boolean' }, { name: '状态', type: 'select', options: ['待处理', '完成'] },
  ],
  kanbanField: '状态',
}
const signingKey = randomBytes(32).toString('hex')
const auth = (id = owner, tenantId?: string) =>
  `Bearer ${jwt.sign({ userId: id, tenantId }, signingKey, { expiresIn: '5m' })}`
let server: Server
let pools: typeof MainPoolManager
const q = (sql: string, args?: unknown[]) => pools.get().query(sql, args)
const preview = (body: unknown = draft, bearer = auth()) =>
  request(server).post(prefix).set('Authorization', bearer).send(body as Record<string, unknown>)
const commit = (id: string, version = 1, bearer = auth()) =>
  request(server).post(`${prefix}/${id}/commit`).set('Authorization', bearer).send({ version })
async function makeDraft(bearer = auth()) {
  const response = await preview(draft, bearer)
  expect(response.status, JSON.stringify(response.body)).toBe(201)
  return response.body.data.draftId as string
}
const sheets = async () => (await q('SELECT id FROM meta_sheets WHERE base_id = $1', [baseId])).rows

describe.skipIf(!process.env.DATABASE_URL)('business assistant blank table through session HTTP and PostgreSQL', () => {
  beforeAll(async () => {
    vi.stubEnv('NODE_ENV', 'production')
    vi.stubEnv('SECRET_PROVIDER', 'env')
    vi.stubEnv('JWT_SECRET', signingKey)
    vi.stubEnv('RBAC_BYPASS', 'false')
    vi.stubEnv('RBAC_TOKEN_TRUST', 'false')
    vi.stubEnv('RBAC_OPTIONAL', '0')
    vi.stubEnv('DB_SSL', 'false')
    vi.stubEnv('MULTITABLE_LEGACY_WRITE_IMPLIES_MANAGE_SCHEMA', 'false')
    vi.stubEnv('BUSINESS_ASSISTANT_ENABLED', 'true')
    ;({ poolManager: pools } = await import('../../src/integration/db/connection-pool'))
    const { jwtAuthMiddleware } = await import('../../src/auth/jwt-middleware')
    const { univerMetaRouter } = await import('../../src/routes/univer-meta')
    const app = express()
    app.use(express.json())
    app.use(jwtAuthMiddleware)
    app.use('/api/multitable', univerMetaRouter())
    server = app.listen(0, '127.0.0.1')
    await once(server, 'listening')
    for (const id of [owner, other]) {
      await q(`INSERT INTO users (id,email,name,password_hash,role,permissions,is_active,is_admin,activation_status,local_password_set,must_change_password)
        VALUES ($1,$2,$1,'synthetic','member',$3::jsonb,true,false,'activated',true,false)`,
      [id, `${id}@example.invalid`, JSON.stringify(permissions)])
      await q(`INSERT INTO user_orgs (user_id,org_id,is_active) VALUES ($1,'default',true)
        ON CONFLICT (user_id,org_id) DO UPDATE SET is_active=true`, [id])
    }
    await q('INSERT INTO meta_bases (id,name,owner_id) VALUES ($1,$2,$3)', [baseId, '合成项目', owner])
  })

  afterAll(async () => {
    if (server?.listening) {
      const closed = once(server, 'close')
      server.close()
      await closed
    }
    if (pools) {
      await q('DELETE FROM meta_config_revisions WHERE actor_id IN ($1,$2)', [owner, other])
      await q('DELETE FROM meta_sheets WHERE base_id = $1', [baseId])
      await q('DELETE FROM business_assistant_empty_table_drafts WHERE base_id = $1', [baseId])
      await q('DELETE FROM meta_bases WHERE id = $1', [baseId])
      await q('DELETE FROM users WHERE id IN ($1,$2)', [owner, other])
    }
    vi.unstubAllEnvs()
  })

  it('requires a signed session and exact deployment enablement', async () => {
    expect((await request(server).post(prefix).send(draft)).status).toBe(401)
    expect((await preview(draft, 'Bearer invalid')).status).toBe(401)
    vi.stubEnv('BUSINESS_ASSISTANT_ENABLED', 'TRUE')
    try {
      expect((await preview()).body.error.code).toBe('BUSINESS_ASSISTANT_DISABLED')
    } finally {
      vi.stubEnv('BUSINESS_ASSISTANT_ENABLED', 'true')
    }
  })

  it('rejects unbounded structures, source records, extra properties and invalid kanban groups', async () => {
    const invalid = [
      { ...draft, records: [{ value: 'row' }] }, { ...draft, resultId: 'upstream' },
      { ...draft, fields: [{ name: 'X', type: 'formula' }] },
      { ...draft, fields: [{ name: 'X', type: 'string', options: ['x'] }] },
      { ...draft, fields: [draft.fields[0], draft.fields[0]] },
      { ...draft, fields: [{ name: '状态', type: 'select', options: ['a', ' a '] }] },
      { ...draft, fields: Array.from({ length: 31 }, (_, i) => ({ name: String(i), type: 'string' })) },
      { ...draft, kanbanField: '数量' },
    ]
    for (const body of invalid) expect((await preview(body)).body.error.code).toBe('VALIDATION_ERROR')
    expect(await sheets()).toHaveLength(0)
  })

  it('previews without creating business objects, freezes the layout, and deduplicates concurrent confirmations', async () => {
    const p = await preview()
    expect(p.status).toBe(201)
    const { draftId } = p.body.data
    expect(p.body.data).toMatchObject({ name: draft.name, baseId, baseName: '合成项目', fields: draft.fields, recordCount: 0,
      views: [{ type: 'grid' }, { type: 'kanban', groupField: '状态' }], version: 1 })
    expect(await sheets()).toHaveLength(0)
    expect((await commit(draftId, 2)).body.error.code).toBe('DRAFT_VERSION_CHANGED')
    expect((await commit(draftId, 1, auth(other))).status).toBe(404)
    const results = await Promise.all([commit(draftId), commit(draftId)])
    expect(results.map(r => r.status).sort(), JSON.stringify(results.map(r => r.body))).toEqual([200, 201])
    const { sheetId, viewId } = results[0].body.data
    expect(results[1].body.data).toMatchObject({ sheetId, viewId })
    expect(await sheets()).toEqual([{ id: sheetId }])
    const { rows: fields } = await q('SELECT id,name,type,property FROM meta_fields WHERE sheet_id = $1 ORDER BY "order"', [sheetId])
    expect(fields.map(({ name, type }) => ({ name, type }))).toEqual(draft.fields.map(({ name, type }) => ({ name, type })))
    expect(fields[5].property.options).toEqual([{ value: '待处理' }, { value: '完成' }])
    const { rows: views } = await q('SELECT id,type,group_info,config FROM meta_views WHERE sheet_id = $1 ORDER BY created_at,id', [sheetId])
    expect(views).toEqual([expect.objectContaining({ id: viewId, type: 'grid' }), expect.objectContaining({
      type: 'kanban', config: { groupFieldId: fields[5].id }, group_info: { fieldId: fields[5].id },
    })])
    expect((await q('SELECT id FROM meta_records WHERE sheet_id = $1', [sheetId])).rows).toHaveLength(0)
    expect((await q('SELECT id FROM meta_config_revisions WHERE batch_id = $1', [draftId])).rows).toHaveLength(8)
    expect((await q('SELECT definition FROM business_assistant_empty_table_drafts WHERE id = $1', [draftId])).rows).toEqual([{ definition: null }])
    const open = await request(server).get('/api/multitable/view').query({ sheetId, viewId }).set('Authorization', auth())
    expect(open.status, JSON.stringify(open.body)).toBe(200)
    await q(`INSERT INTO meta_view_permissions (view_id,subject_type,subject_id,permission) VALUES ($1,'user',$2,'read')`, [viewId, other])
    expect((await commit(draftId)).status).toBe(404)
    await q('DELETE FROM meta_view_permissions WHERE view_id=$1', [viewId])
    await q('UPDATE meta_sheets SET business_assistant_disabled=true WHERE id=$1', [sheetId])
    expect((await commit(draftId)).status).toBe(404)
    await q('UPDATE meta_sheets SET business_assistant_disabled=false,deleted_at=NOW() WHERE id=$1', [sheetId])
    expect((await commit(draftId)).status).toBe(404)
  })

  it('rechecks base visibility, tenant, schema permission, destination change, and expiry', async () => {
    expect((await preview(draft, auth(other))).status).toBe(404)
    const id = await makeDraft(auth(owner, 'default'))
    expect((await commit(id)).status).toBe(404)
    expect((await request(server).post(`${prefix}/${id}/commit`).set('Authorization', auth())
      .set('x-tenant-id', 'default').send({ version: 1 })).status).toBe(404)
    await q('UPDATE users SET permissions = $2::jsonb WHERE id = $1', [owner, JSON.stringify(['multitable:write'])])
    try {
      expect((await commit(id, 1, auth(owner, 'default'))).status).toBe(403)
    } finally {
      await q('UPDATE users SET permissions = $2::jsonb WHERE id = $1', [owner, JSON.stringify(permissions)])
    }
    await q('UPDATE meta_bases SET name=$2 WHERE id=$1', [baseId, '更新名称'])
    expect((await commit(id, 1, auth(owner, 'default'))).body.error.code).toBe('DRAFT_TARGET_CHANGED')
    await q("UPDATE business_assistant_empty_table_drafts SET expires_at=now()-interval '1 second' WHERE id=$1", [id])
    expect((await commit(id, 1, auth(owner, 'default'))).body.error.code).toBe('DRAFT_EXPIRED')
  })

  it('creates a grid-only table for a non-owner with Base read and both structure capabilities', async () => {
    await q('UPDATE users SET permissions = $2::jsonb WHERE id = $1', [other,
      JSON.stringify([...permissions, 'multitable:base:read'])])
    try {
      const response = await preview({ kind: 'emptyTable', baseId, name: '任务',
        fields: [{ name: '任务说明', type: 'string' }] }, auth(other))
      expect(response.status).toBe(201)
      expect(response.body.data.views).toEqual([{ name: '网格视图', type: 'grid' }])
      const created = await commit(response.body.data.draftId, 1, auth(other))
      expect(created.status).toBe(201)
      expect((await q('SELECT type FROM meta_views WHERE sheet_id = $1', [created.body.data.sheetId])).rows)
        .toEqual([{ type: 'grid' }])
      await q('UPDATE users SET permissions = $2::jsonb WHERE id = $1', [other,
        JSON.stringify(['multitable:manage-schema', 'multitable:base:read'])])
      expect((await preview(draft, auth(other))).status).toBe(403)
    } finally {
      await q('UPDATE users SET permissions = $2::jsonb WHERE id = $1', [other, JSON.stringify(permissions)])
    }
  })

  it('rolls back the sheet, fields, views, audit and claim after a late database failure, then retries', async () => {
    const id = await makeDraft()
    const before = await sheets()
    const pool = pools.get()
    const transaction = pool.transaction.bind(pool)
    const inject = vi.spyOn(pool, 'transaction').mockImplementation(handler => transaction(async client =>
      handler({ ...client, query: async (sql, params, options) => {
        if (typeof sql === 'string' && sql.startsWith('UPDATE business_assistant_empty_table_drafts') && params?.[0] === id) {
          await client.query('SELECT 1 / 0')
        }
        return client.query(sql, params, options)
      } })))
    try {
      expect((await commit(id)).status).toBe(503)
    } finally {
      inject.mockRestore()
    }
    expect(await sheets()).toEqual(before)
    expect((await q('SELECT id FROM meta_config_revisions WHERE batch_id = $1', [id])).rows).toHaveLength(0)
    expect((await q('SELECT sheet_id,view_id FROM business_assistant_empty_table_drafts WHERE id=$1', [id])).rows)
      .toEqual([{ sheet_id: null, view_id: null }])
    expect((await commit(id)).status).toBe(201)
  })

  it('creates a blank sheet and both initial views under archive fencing', async () => {
    vi.stubEnv('MULTITABLE_RECOVERY_ARCHIVE_ENABLED', 'true')
    vi.stubEnv('MULTITABLE_ENABLE_WRITER_FENCE', 'true')
    const id = await makeDraft()
    const response = await commit(id)
    expect(response.status).toBe(201)
    const { sheetId } = response.body.data
    expect((await q('SELECT type FROM meta_views WHERE sheet_id=$1 ORDER BY type', [sheetId])).rows)
      .toEqual([{ type: 'grid' }, { type: 'kanban' }])
    expect((await commit(id)).status).toBe(200)
  })

  it('refuses collisions, blocked rows, missing rows and stale snapshots on ordinary view writes', async () => {
    vi.stubEnv('MULTITABLE_RECOVERY_ARCHIVE_ENABLED', 'true')
    vi.stubEnv('MULTITABLE_ENABLE_WRITER_FENCE', 'true')
    const { createAssistantSheet, createView } = await import('../../src/multitable/provisioning')
    const sheetId = `sheet_${randomUUID()}`
    const viewId = `view_${randomUUID()}`
    const layout = { prepare: vi.fn(async () => {}), createFields: vi.fn(async () => []), recordView: vi.fn() }
    const blocked = { code: 'SHEET_WRITER_BLOCKED' }
    await expect(createAssistantSheet({ query: q, sheetId, baseId, name: 'isolated' }, layout)).rejects.toMatchObject(blocked)
    expect(layout.prepare).not.toHaveBeenCalled()
    await pools.get().transaction(async ({ query }) => {
      const view = { query, sheetId, viewId, name: 'regular' }
      await expect(createView(view)).rejects.toMatchObject(blocked)
      await query('INSERT INTO meta_sheets (id,base_id,name) VALUES ($1,$2,$3)', [sheetId, baseId, 'original'])
      await expect(createAssistantSheet({ query, sheetId, baseId, name: 'collision' }, layout)).rejects.toMatchObject(blocked)
      expect(layout.createFields).not.toHaveBeenCalled()
      await query("UPDATE meta_sheets SET recovery_writer_state='applying' WHERE id=$1", [sheetId])
      await expect(createView(view)).rejects.toMatchObject(blocked)
      await query('UPDATE meta_sheets SET recovery_writer_state=NULL WHERE id=$1', [sheetId])
      expect((await createView(view)).created).toBe(true)
    })
    await pools.get().transaction(async ({ query }) => {
      await query('SET TRANSACTION ISOLATION LEVEL SERIALIZABLE')
      await expect(createView({ query, sheetId, viewId: `view_${randomUUID()}`, name: 'stale' })).rejects.toMatchObject(blocked)
    })
    expect((await q('SELECT id FROM meta_views WHERE sheet_id=$1', [sheetId])).rows).toEqual([{ id: viewId }])
  })

  it('cannot initialize a replacement sheet after rolling back its creation savepoint', async () => {
    vi.stubEnv('MULTITABLE_RECOVERY_ARCHIVE_ENABLED', 'true')
    vi.stubEnv('MULTITABLE_ENABLE_WRITER_FENCE', 'true')
    const { createAssistantSheet } = await import('../../src/multitable/provisioning')
    const sheetId = `sheet_${randomUUID()}`
    const recordView = vi.fn()
    await pools.get().transaction(async ({ query }) => {
      await query('SAVEPOINT before_sheet')
      await expect(createAssistantSheet({ query, sheetId, baseId, name: 'first' }, {
        prepare: async () => {},
        async createFields() {
          await query('ROLLBACK TO SAVEPOINT before_sheet')
          await q('INSERT INTO meta_sheets (id,base_id,name) VALUES ($1,$2,$3)', [sheetId, baseId, 'replacement'])
          return [{ viewId: `view_${randomUUID()}`, name: 'unexpected' }]
        },
        recordView,
      })).rejects.toMatchObject({ code: 'SHEET_WRITER_BLOCKED' })
    })
    expect(recordView).not.toHaveBeenCalled()
    expect((await q('SELECT id FROM meta_views WHERE sheet_id=$1', [sheetId])).rows).toEqual([])
  })
})
