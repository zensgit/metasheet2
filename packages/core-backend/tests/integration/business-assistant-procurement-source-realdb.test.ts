import { createHash, randomUUID } from 'node:crypto'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { poolManager } from '../../src/integration/db/connection-pool'
import { getObjectFieldId, getObjectSheetId, getObjectViewId } from '../../src/multitable/provisioning'
import {
  AssistantProcurementSourceUnavailable, resolveAssistantProcurementSource, type AssistantProcurementSource,
} from '../../src/multitable/business-assistant-procurement-source'

const projectNo = 'SYN-' + randomUUID().slice(0, 8)
const tenant = 'default'
const stage = tenant + ':integration-core'
const object = 'plm_stock_preparation_sandbox_p_' + createHash('sha256').update(tenant + ':' + projectNo).digest('hex').slice(0, 24)
const baseId = 'base-' + projectNo
const sheetId = getObjectSheetId(stage, object)
const viewId = getObjectViewId(stage, object, 'prep-fill')
const field = (key: string) => getObjectFieldId(stage, object, key)
const source: AssistantProcurementSource = { sheetId, viewId, projectNo, purchaseOption: '外购', intent: 'unanswered_purchases' }
const actor = (who: string) => ({
  userId: who + projectNo, permissions: ['multitable:read'], isAdminRole: false, authenticatedTenantId: tenant,
})
const buyer = actor('buyer-')
const viewer = actor('viewer-')
const key = (id: string) => projectNo + '-' + id
const q = (sql: string, params: unknown[] = []) => poolManager.get().query(sql, params)
const load = (who = buyer) => resolveAssistantProcurementSource(q, who, source)
const scoped = (who: typeof buyer, draft: Awaited<ReturnType<typeof load>>) =>
  resolveAssistantProcurementSource(q, who, source, draft.records.map(r => r.id), draft.disclosure)

describe.skipIf(!process.env.DATABASE_URL)('procurement source identity and historical disclosure', () => {
  beforeAll(async () => {
    vi.stubEnv('BUSINESS_ASSISTANT_ENABLED', 'true')
    vi.stubEnv('MULTITABLE_ENABLE_PERSONAL_VIEWS', 'false')
    for (const person of [buyer, viewer]) {
      await q(`INSERT INTO users(id,email,name,password_hash,role,permissions,is_active,activation_status)
        VALUES($1,$2,$1,'synthetic','member',$3::jsonb,true,'activated')`,
      [person.userId, person.userId + '@example.invalid', JSON.stringify(person.permissions)])
      await q("INSERT INTO user_orgs(user_id,org_id,is_active) VALUES($1,$2,true) ON CONFLICT(user_id,org_id) DO UPDATE SET is_active=true", [person.userId, tenant])
    }
    await q('INSERT INTO meta_bases(id,name,owner_id) VALUES($1,$1,$2)', [baseId, buyer.userId])
    await q('INSERT INTO meta_sheets(id,name,base_id,row_level_read_permissions_enabled) VALUES($1,$1,$2,true)', [sheetId, baseId])
    await q("INSERT INTO plugin_multitable_object_registry(sheet_id,project_id,object_id,plugin_name) VALUES($1,$2,$3,'plugin-integration-core')", [sheetId, stage, object])
    for (const [key, type, ownership] of [
      ['projectNo', 'string', 'plm_system'], ['active', 'boolean', 'plm_system'],
      ['componentName', 'string', 'plm_system'], ['makeOrBuy', 'select', 'human_preserved'],
      ['procurementReply', 'string', 'human_preserved'], ['procurementDone', 'boolean', 'human_preserved'],
      ['procurementReplyDate', 'date', 'human_preserved'], ['rank', 'number', 'plm_system'],
    ]) {
      const property = { stockPreparation: { ownership, ...(key === 'makeOrBuy' ? { optionSource: { type: 'config_info', key: 'make_or_buy' } } : {}) },
        ...(key === 'makeOrBuy' ? { options: [{value: '外购'}, {value: '自制'}] } : {}) }
      await q('INSERT INTO meta_fields(id,sheet_id,name,type,property) VALUES($1,$2,$3,$4,$5::jsonb)', [field(key), sheetId, key, type, JSON.stringify(property)])
    }
    await q("INSERT INTO meta_views(id,sheet_id,name,type,sort_info) VALUES($1,$2,$1,'grid',$3::jsonb)",
      [viewId, sheetId, JSON.stringify({ rules: [{fieldId: field('rank'), desc: true}] })])
    for (const [order, [id, makeOrBuy, reply, done, active]] of [
      ['pending', '外购', '', false, true], ['replied', '外购', '已确认', false, true],
      ['retired', '外购', '', false, false], ['unknown', '待定', '', false, true],
      ['denied', '外购', null, false, true], ['done', '外购', '已到货', true, true],
    ].entries()) {
      await q('INSERT INTO meta_records(id,sheet_id,data) VALUES($1,$2,$3::jsonb)', [key(String(id)), sheetId, JSON.stringify({
        [field('projectNo')]: projectNo, [field('active')]: active, [field('makeOrBuy')]: makeOrBuy,
        [field('componentName')]: id, [field('procurementReply')]: reply, [field('procurementDone')]: done, [field('rank')]: order,
      })])
    }
    await q("INSERT INTO record_permissions(sheet_id,record_id,subject_type,subject_id,access_level) VALUES($1,$2,'user',$3,'none')", [sheetId,key('denied'),viewer.userId])
  })

  afterAll(async () => {
    await q('DELETE FROM meta_sheets WHERE id=$1', [sheetId])
    await q('DELETE FROM plugin_multitable_object_registry WHERE sheet_id=$1', [sheetId])
    await q('DELETE FROM meta_bases WHERE id=$1', [baseId])
    await q('DELETE FROM users WHERE id=ANY($1::text[])', [[buyer.userId,viewer.userId]])
    vi.unstubAllEnvs()
  })

  it('keeps the two purchase questions distinct and drops unknown and denied records', async () => {
    const snapshot = await load()
    expect(snapshot.records.map(r => r.label)).toEqual(['denied','pending'])
    expect((await scoped(viewer, snapshot)).records.map(r => r.label)).toEqual(['pending'])
    const pending = await resolveAssistantProcurementSource(q, buyer, { ...source, intent: 'unfinished_purchases' })
    expect(pending.records.map(r => r.label)).toEqual(['denied','replied','pending'])
    await expect(resolveAssistantProcurementSource(q, buyer, { ...source, projectNo: 'another-project' })).rejects.toThrow(AssistantProcurementSourceUnavailable)
  })

  it('intersects unanswered and unfinished within the original view and current row permissions', async () => {
    const intersection = { ...source, intent: 'unanswered_unfinished_purchases' } as const
    const additions = [
      ['answered-later', '  ', false], ['complete', '', true], ['undetermined', null, null],
      ['malformed-done', '', 'false'], ['malformed-reply', false, false],
    ] as const
    try {
      for (const [id, reply, done] of additions) {
        await q('INSERT INTO meta_records(id,sheet_id,data) VALUES($1,$2,$3::jsonb)', [key(id), sheetId, JSON.stringify({
          [field('projectNo')]: projectNo, [field('active')]: true, [field('makeOrBuy')]: '外购',
          [field('componentName')]: id, [field('procurementReply')]: reply, [field('procurementDone')]: done, [field('rank')]: 10,
        })])
      }
      const result = await resolveAssistantProcurementSource(q, buyer, intersection)
      expect(result.records.map(row => row.label)).toEqual(['answered-later', 'denied', 'pending'])
      const restricted = await resolveAssistantProcurementSource(q, viewer, intersection)
      expect(restricted.records.map(row => row.label)).toEqual(['answered-later', 'pending'])
      await q('UPDATE meta_views SET filter_info=$2::jsonb WHERE id=$1', [viewId, JSON.stringify({
        conditions: [{ fieldId: field('componentName'), operator: 'is', value: 'pending' }],
      })])
      const narrowed = await resolveAssistantProcurementSource(q, viewer, intersection)
      expect(narrowed.records.map(row => row.id)).toEqual([key('pending')])
    } finally {
      await q("UPDATE meta_views SET filter_info='{}'::jsonb WHERE id=$1", [viewId])
      await q('DELETE FROM meta_records WHERE sheet_id=$1 AND id=ANY($2::text[])', [sheetId, additions.map(([id]) => key(id))])
    }
  })

  it('requires original filter and sort permissions even if the shared view subsequently changes', async () => {
    const initial = await load()
    await q("UPDATE meta_views SET sort_info='{}' WHERE id=$1", [viewId])
    await q("INSERT INTO field_permissions(sheet_id,field_id,subject_type,subject_id,visible) VALUES($1,$2,'user',$3,false)", [sheetId,field('rank'),viewer.userId])
    try {
      expect((await load(viewer)).records.length).toBe(1)
      await expect(scoped(viewer, initial)).rejects.toThrow(AssistantProcurementSourceUnavailable)
    } finally {
      await q('DELETE FROM field_permissions WHERE sheet_id=$1 AND field_id=$2', [sheetId, field('rank')])
      await q('UPDATE meta_views SET sort_info=$2::jsonb WHERE id=$1', [viewId, JSON.stringify({rules:[{fieldId:field('rank'),desc:true}]})])
    }
  })

  it('refuses a replaced selection field even if its id and visible definition are reused', async () => {
    const initial = await load()
    const id = field('rank')
    const removed = (await q('DELETE FROM meta_fields WHERE id=$1 RETURNING name,type,property', [id])).rows[0] as { name: string; type: string; property: unknown }
    await q('INSERT INTO meta_fields(id,sheet_id,name,type,property) VALUES($1,$2,$3,$4,$5::jsonb)', [id, sheetId, removed.name, removed.type, JSON.stringify(removed.property)])
    await expect(scoped(buyer, initial)).rejects.toBeInstanceOf(AssistantProcurementSourceUnavailable)
    expect((await load()).records.length).toBeGreaterThan(0)
  })

  it('isolates a creator’s personal selection even after they delete their private overlay', async () => {
    vi.stubEnv('MULTITABLE_ENABLE_PERSONAL_VIEWS','true')
    try {
      await q('INSERT INTO meta_view_personal_configs(view_id,user_id,config) VALUES($1,$2,$3::jsonb)', [viewId, buyer.userId, JSON.stringify({
        filterInfo:{conditions:[{fieldId:field('componentName'),operator:'is',value:'pending'}]},
      })])
      const initial = await load()
      expect(initial.records.map(r => r.label)).toEqual(['pending'])
      await q('DELETE FROM meta_view_personal_configs WHERE view_id=$1', [viewId])
      expect((await scoped(buyer, initial)).records.length).toBe(1)
      await expect(scoped(viewer, initial)).rejects.toThrow(AssistantProcurementSourceUnavailable)
    } finally { vi.stubEnv('MULTITABLE_ENABLE_PERSONAL_VIEWS','false') }
  })

  it('requires an established birth for every selected record and its grid', async () => {
    const initial = await load()
    const id = key('pending')
    const previous = (await q('SELECT created_at::text AS birth FROM meta_records WHERE id=$1', [id])).rows[0] as { birth: string }
    await q('UPDATE meta_records SET created_at=NULL WHERE id=$1', [id])
    try {
      await expect(load()).rejects.toBeInstanceOf(AssistantProcurementSourceUnavailable)
      expect((await scoped(buyer, initial)).records.map(row => row.id)).not.toContain(id)
    } finally { await q('UPDATE meta_records SET created_at=$2 WHERE id=$1', [id, previous.birth]) }
    const originalView = (await q('SELECT created_at::text AS birth FROM meta_views WHERE id=$1', [viewId])).rows[0] as { birth: string }
    await q('UPDATE meta_views SET created_at=NULL WHERE id=$1', [viewId])
    try { await expect(load()).rejects.toBeInstanceOf(AssistantProcurementSourceUnavailable) }
    finally { await q('UPDATE meta_views SET created_at=$2 WHERE id=$1', [viewId, originalView.birth]) }
  })

  it('keeps the original record after a reply, but refuses a replacement with a recycled id', async () => {
    const initial = await load()
    const id = key('pending')
    await q('UPDATE meta_records SET data=data || $2::jsonb, version=version+1 WHERE id=$1', [id, JSON.stringify({[field('procurementReply')]:'回复'})])
    expect((await load()).records.map(r => r.id)).not.toContain(id)
    expect((await scoped(buyer,initial)).records.map(r => r.id)).toContain(id)
    const old = (await q('DELETE FROM meta_records WHERE id=$1 RETURNING data', [id])).rows[0] as {data: unknown}
    await q('INSERT INTO meta_records(id,sheet_id,data) VALUES($1,$2,$3::jsonb)', [id, sheetId, JSON.stringify(old.data)])
    expect((await scoped(buyer,initial)).records.map(r => r.id)).not.toContain(id)
  })
})
