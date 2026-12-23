import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { once } from 'node:events'
import type { Server } from 'node:http'
import express from 'express'
import jwt from 'jsonwebtoken'
import request from 'supertest'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import type { poolManager as PoolManager } from '../../src/integration/db/connection-pool'
import { getObjectFieldId, getObjectSheetId, getObjectViewId } from '../../src/multitable/provisioning'

const project = 'SYN-' + randomUUID().slice(0, 8)
const org = 'default'
const stage = org + ':integration-core'
const object = 'plm_stock_preparation_sandbox_p_' + createHash('sha256').update(org + ':' + project).digest('hex').slice(0, 24)
const sheet = getObjectSheetId(stage, object)
const fill = getObjectViewId(stage, object, 'prep-fill')
const field = (key: string) => getObjectFieldId(stage, object, key)
const admin = 'admin-shared-' + project
const member = 'member-shared-' + project
const base = 'base-' + project
const key = randomBytes(32).toString('hex')
const token = (id: string, tenant = org) => 'Bearer ' + jwt.sign({ userId: id, tenantId: tenant }, key, { expiresIn: '3m' })
const source = { projectNo: project, sheetId: sheet, viewId: fill, purchaseOption: 'buy', intent: 'unanswered_purchases' }
const input = { name: '采购待回复', source }
let server: Server
let pools: typeof PoolManager
const q = (sql: string, args: unknown[] = []) => pools.get().query(sql, args)
const path = '/api/multitable/business-assistant/shared-view-drafts'
const preview = (data: unknown = input, who = admin) =>
  request(server).post(path).set('Authorization', token(who)).send(data as Record<string, unknown>)
const commit = (id: string, who = admin, version = 1) =>
  request(server).post(path + '/' + id + '/commit').set('Authorization', token(who)).send({ version })
async function accepted() {
  const res = await preview()
  expect(res.status, JSON.stringify(res.body)).toBe(201)
  return res.body.data.draftId as string
}
const countViews = async () => Number((await q("SELECT count(*)::int AS n FROM meta_views WHERE sheet_id=$1 AND id<>$2", [sheet,fill])).rows[0].n)

describe.skipIf(!process.env.DATABASE_URL)('authorized shared purchase views through HTTP and PostgreSQL', () => {
  beforeAll(async () => {
    for (const [k, v] of Object.entries({
      NODE_ENV:'production', SECRET_PROVIDER:'env', JWT_SECRET:key, RBAC_BYPASS:'false', RBAC_TOKEN_TRUST:'false',
      RBAC_OPTIONAL:'0', DB_SSL:'false', BUSINESS_ASSISTANT_ENABLED:'true', MULTITABLE_ENABLE_PERSONAL_VIEWS:'true',
    })) vi.stubEnv(k, v)
    ;({ poolManager: pools } = await import('../../src/integration/db/connection-pool'))
    const { jwtAuthMiddleware } = await import('../../src/auth/jwt-middleware')
    const { univerMetaRouter } = await import('../../src/routes/univer-meta')
    const app = express().use(express.json()).use(jwtAuthMiddleware).use('/api/multitable', univerMetaRouter())
    server = app.listen(0, '127.0.0.1')
    await once(server, 'listening')
    for (const [id, role] of [[admin, 'admin'], [member, 'member']]) {
      await q(`INSERT INTO users(id,email,name,password_hash,role,permissions,is_active,is_admin,activation_status,local_password_set,must_change_password)
        VALUES($1,$2,$1,'synthetic',$3,$4::jsonb,true,$5,'activated',true,false)`,
      [id, id + '@example.invalid', role, JSON.stringify(['multitable:read','multitable:manage-schema','multitable:write']), role === 'admin'])
      await q("INSERT INTO user_orgs(user_id,org_id,is_active) VALUES($1,$2,true) ON CONFLICT(user_id,org_id) DO UPDATE SET is_active=true", [id, org])
    }
    await q('INSERT INTO meta_bases(id,name,owner_id) VALUES($1,$1,$2)', [base, admin])
    await q('INSERT INTO meta_sheets(id,name,base_id,row_level_read_permissions_enabled) VALUES($1,$1,$2,true)', [sheet,base])
    await q("INSERT INTO plugin_multitable_object_registry(sheet_id,project_id,object_id,plugin_name) VALUES($1,$2,$3,'plugin-integration-core')", [sheet,stage,object])
    for (const [logical, type, ownership] of [
      ['projectNo','string','plm_system'], ['makeOrBuy','select','human_preserved'], ['active','boolean','plm_system'],
      ['procurementReply','string','human_preserved'], ['procurementDone','boolean','human_preserved'], ['procurementReplyDate','date','human_preserved'],
    ]) {
      const opts = logical === 'makeOrBuy' ? [{value:'buy'},{value:'make'}] : undefined
      const property = { stockPreparation:{ ownership, ...(opts ? {optionSource:{type:'config_info',key:'make_or_buy'}} : {}) }, ...(opts ? {options:opts} : {}) }
      await q('INSERT INTO meta_fields(id,sheet_id,name,type,property) VALUES($1,$2,$3,$4,$5::jsonb)', [field(logical),sheet,logical,type,JSON.stringify(property)])
    }
    await q(`INSERT INTO meta_views(id,sheet_id,type,name,filter_info,sort_info) VALUES($1,$2,'grid','fill',$3::jsonb,$4::jsonb)`,
      [fill,sheet,JSON.stringify({conditions:[{fieldId:field('procurementReply'),operator:'contains',value:'original-private-literal'}]}),
        JSON.stringify({rules:[{fieldId:field('projectNo'),desc:true}]})])
    for (const [idx, reply] of ['', '已答复'].entries()) await q('INSERT INTO meta_records(id,sheet_id,data) VALUES($1,$2,$3::jsonb)',
      [project+'-row-'+idx,sheet,JSON.stringify({[field('projectNo')]:project,[field('makeOrBuy')]:'buy',[field('active')]:true,[field('procurementReply')]:reply,[field('procurementDone')]:false})])
  })
  afterAll(async () => {
    if (server) await new Promise<void>(resolve => server.close(() => resolve()))
    if (pools) {
      await q('DELETE FROM business_assistant_shared_view_drafts WHERE sheet_id=$1',[sheet])
      await q('DELETE FROM plugin_multitable_object_registry WHERE sheet_id=$1',[sheet])
      await q('DELETE FROM meta_sheets WHERE id=$1',[sheet])
      await q('DELETE FROM meta_bases WHERE id=$1',[base])
      await q('DELETE FROM users WHERE id=ANY($1::text[])',[[admin,member]])
    }
    vi.unstubAllEnvs()
  })

  it('previews no business rows, creates one independent grid and revision under concurrent commits, opens live data', async () => {
    const before = await countViews()
    const res = await preview()
    expect(res.status, JSON.stringify(res.body)).toBe(201)
    const draft = res.body.data
    expect(draft).toMatchObject({sheetId:sheet,name:input.name,audience:'sheet_readers'})
    expect(draft.conditions).toEqual([
      {field:'projectNo',operator:'is',value:project},{field:'makeOrBuy',operator:'is',value:'buy'},
      {field:'active',operator:'is',value:true},{field:'procurementReply',operator:'isEmpty'},
    ])
    expect(JSON.stringify(draft)).not.toContain('original-private-literal')
    expect(await countViews()).toBe(before)
    const results = await Promise.all([commit(draft.draftId),commit(draft.draftId)])
    expect(results.map(r=>r.status).sort()).toEqual([200,201])
    const newView = results[0].body.data.viewId
    expect(results[1].body.data.viewId).toBe(newView)
    expect(await countViews()).toBe(before+1)
    const cfg = (await q('SELECT filter_info,sort_info,group_info,config FROM meta_views WHERE id=$1',[newView])).rows[0]
    expect(cfg.sort_info).toEqual({})
    expect(JSON.stringify(cfg)).not.toContain('original-private-literal')
    expect((await q("SELECT id FROM meta_config_revisions WHERE entity_id=$1 AND action='create'",[newView])).rows).toHaveLength(1)
    const read = () => request(server).get('/api/multitable/view').query({sheetId:sheet,viewId:newView}).set('Authorization',token(member))
    const opened = await read()
    expect(opened.status, JSON.stringify(opened.body)).toBe(200)
    expect(opened.body.data.rows.map((r:{id:string})=>r.id)).toEqual([project+'-row-0'])
    await q('UPDATE meta_records SET data=data || $2::jsonb WHERE id=$1',[project+'-row-0',JSON.stringify({[field('procurementReply')]:'已联系'})])
    expect((await read()).body.data.rows).toEqual([])
  })

  it('saves unfinished purchases as a live unchecked condition and rechecks the new grid on replay', async () => {
    const res = await preview({ ...input, source: { ...source, intent: 'unfinished_purchases' } })
    expect(res.status, JSON.stringify(res.body)).toBe(201)
    const { draftId, conditions } = res.body.data
    expect(conditions[3]).toEqual({ field: 'procurementDone', operator: 'is', value: false })
    const saved = await commit(draftId)
    expect(saved.status).toBe(201)
    const newId = saved.body.data.viewId
    await q("INSERT INTO meta_view_permissions(view_id,subject_type,subject_id,permission) VALUES($1,'user',$2,'admin')", [fill, admin])
    try {
      const read = (viewId: string) => request(server).get('/api/multitable/view').query({ sheetId: sheet, viewId }).set('Authorization', token(member))
      expect((await read(fill).query({ assistant: 'true' })).status).toBe(403)
      expect((await read(fill)).status).toBe(403)
      expect((await read(newId)).body.data.rows).toHaveLength(2)
      await q("INSERT INTO field_permissions(sheet_id,field_id,subject_type,subject_id,visible,read_only) VALUES($1,$2,'user',$3,false,true)", [sheet,field('procurementDone'),member])
      try {
        expect((await read(newId)).status).toBe(403)
        vi.stubEnv('BUSINESS_ASSISTANT_ENABLED','false')
        expect((await read(newId)).status).toBe(403)
      } finally { vi.stubEnv('BUSINESS_ASSISTANT_ENABLED','true'); await q('DELETE FROM field_permissions WHERE sheet_id=$1 AND field_id=$2 AND subject_id=$3', [sheet,field('procurementDone'),member]) }
      await q('UPDATE meta_sheets SET row_level_read_permissions_enabled=true WHERE id=$1', [sheet])
      await q("INSERT INTO record_permissions(sheet_id,record_id,subject_type,subject_id,access_level) VALUES ($1,$2,'user',$3,'none')", [sheet, project+'-row-0', member])
      try { expect((await read(newId)).status).toBe(403) }
      finally { await q('DELETE FROM record_permissions WHERE sheet_id=$1 AND subject_id=$2', [sheet,member]) }
      // Project and purchase option were explicitly published; no origin ACL or row membership was copied.
      expect((await commit(draftId)).status).toBe(200)
    } finally { await q('DELETE FROM meta_view_permissions WHERE view_id=$1', [fill]) }
    await q('UPDATE meta_sheets SET business_assistant_disabled=true WHERE id=$1', [sheet])
    try { expect((await commit(draftId)).status).toBe(404) }
    finally { await q('UPDATE meta_sheets SET business_assistant_disabled=false WHERE id=$1', [sheet]) }
    expect((await preview({ ...input, source: { ...source, purchaseOption: 'BUY' } })).status).toBe(404)
  })

  it('rejects the intersected follow-up scope at shared preview and on a stored draft without widening it', async () => {
    const before = await countViews()
    const intersection = { ...input, source: { ...source, intent: 'unanswered_unfinished_purchases' } }
    const refused = await preview(intersection)
    expect(refused.status).toBe(400)
    expect(refused.body.error.code).toBe('VALIDATION_ERROR')
    const draftId = await accepted()
    await q('UPDATE business_assistant_shared_view_drafts SET definition=$2::jsonb WHERE id=$1',
      [draftId, JSON.stringify(intersection)])
    const attempted = await commit(draftId)
    expect(attempted.status).toBe(400)
    expect(attempted.body.error.code).toBe('VALIDATION_ERROR')
    expect(await countViews()).toBe(before)
  })

  it('checks project-sheet management clamp, draft actor, project identity, source sheet policy and access revocation', async () => {
    expect((await preview(input,member)).status).toBe(403)
    expect((await preview({...input,source:{...source, projectNo:'unrelated'}})).status).toBe(404)
    expect((await preview({...input, recordIds:['spoof']})).status).toBe(400)
    const d = await accepted()
    const n = await countViews()
    expect((await commit(d,member)).status).toBe(404)
    expect((await commit(d,admin,2)).status).toBe(409)
    expect((await request(server).post(path + '/' + d + '/commit').set('Authorization', token(admin, 'other-tenant')).send({ version:1 })).status).toBe(404)
    await q("UPDATE users SET role='member',is_admin=false WHERE id=$1", [admin])
    try { expect([403,404]).toContain((await commit(d)).status) }
    finally { await q("UPDATE users SET role='admin',is_admin=true WHERE id=$1", [admin]) }
    await q('UPDATE meta_sheets SET business_assistant_disabled=true WHERE id=$1',[sheet])
    try { expect((await commit(d)).status).toBe(404) }
    finally { await q('UPDATE meta_sheets SET business_assistant_disabled=false WHERE id=$1',[sheet]) }
    await q('UPDATE user_orgs SET is_active=false WHERE user_id=$1 AND org_id=$2',[admin,org])
    try { expect((await commit(d)).status).toBe(404) }
    finally { await q('UPDATE user_orgs SET is_active=true WHERE user_id=$1 AND org_id=$2',[admin,org]) }
    expect(await countViews()).toBe(n)
  })

  it('refuses personal overlay, source ACL and restricted field or row membership without revealing literals or counts', async () => {
    const d = await accepted()
    const n = await countViews()
    const check = async () => {
      for (const res of [await preview(), await commit(d)]) {
        expect([404,409]).toContain(res.status)
        expect(JSON.stringify(res.body)).not.toContain('private-overlay')
      }
    }
    await q('INSERT INTO meta_view_personal_configs(view_id,user_id,config) VALUES($1,$2,$3::jsonb)',[fill,admin,JSON.stringify({filterInfo:{conditions:[{fieldId:field('procurementReply'),operator:'is',value:'private-overlay'}]}})])
    try { await check() } finally { await q('DELETE FROM meta_view_personal_configs WHERE view_id=$1',[fill]) }
    await q("INSERT INTO meta_view_permissions(view_id,subject_type,subject_id,permission) VALUES($1,'user',$2,'read')",[fill,member])
    try { await check() } finally { await q('DELETE FROM meta_view_permissions WHERE view_id=$1',[fill]) }
    await q("INSERT INTO field_permissions(sheet_id,field_id,subject_type,subject_id,visible) VALUES($1,$2,'user',$3,false)",[sheet,field('makeOrBuy'),member])
    try { await check() } finally { await q('DELETE FROM field_permissions WHERE sheet_id=$1',[sheet]) }
    await q("INSERT INTO record_permissions(sheet_id,record_id,subject_type,subject_id,access_level) VALUES($1,$2,'user',$3,'none')",[sheet,project+'-row-1',member])
    try { await check() } finally { await q('DELETE FROM record_permissions WHERE sheet_id=$1',[sheet]) }
    expect(await countViews()).toBe(n)
  })

  it('refuses stale source settings, refuses expired drafts and rolls back view inserts on revision failure', async () => {
    const n = await countViews()
    const d = await accepted()
    await q('UPDATE meta_views SET sort_info=$2::jsonb WHERE id=$1',[fill,JSON.stringify({})])
    expect((await commit(d)).body.error.code).toBe('DRAFT_SOURCE_CHANGED')
    await q("UPDATE business_assistant_shared_view_drafts SET expires_at=clock_timestamp()-interval '1 minute' WHERE id=$1",[d])
    expect((await commit(d)).body.error.code).toBe('DRAFT_EXPIRED')
    const newer = await accepted()
    const fn = 'sv_test_' + randomUUID().replace(/-/g,'')
    await q(`CREATE FUNCTION ${fn}() RETURNS trigger LANGUAGE plpgsql AS $body$ BEGIN RAISE EXCEPTION 'synthetic revision failure'; END; $body$`)
    await q(`CREATE TRIGGER ${fn} BEFORE INSERT ON meta_config_revisions FOR EACH ROW WHEN (NEW.batch_id='${newer}') EXECUTE FUNCTION ${fn}()`)
    try { expect((await commit(newer)).status).toBe(503); expect(await countViews()).toBe(n) }
    finally { await q(`DROP TRIGGER ${fn} ON meta_config_revisions`); await q(`DROP FUNCTION ${fn}()`) }
    expect((await commit(newer)).status).toBe(201)
  })
})
