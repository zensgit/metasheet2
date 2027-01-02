/**
 * Batch rows (multitable/batch-rows.ts): the parser, the post-handler rule and the refusals of the loader over a fake
 * query, then both routes over a fake pool. tests/integration/multitable-batch-push.db.test.ts pins the same routes
 * over real tables.
 */
import express from 'express'
import request from 'supertest'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { poolManager } from '../../src/integration/db/connection-pool'
import { createMultitableBatchPushRoutes } from '../../src/routes/multitable-batch-push'
import { univerMetaRouter } from '../../src/routes/univer-meta'
import { usePinnedServer } from '../utils/pinned-server'
import { isRestrictedPostHandler, loadBatchRowIds, parseBatchRowsParam } from '../../src/multitable/batch-rows'

const deliveryId = '145f46c0-b547-45a2-9b42-386643d60d34'
const automationId = 'a.' + deliveryId

describe('parseBatchRowsParam', () => {
  it('ignores the parameter only when it was not sent', () => {
    expect(parseBatchRowsParam(undefined)).toEqual({ kind: 'absent' })
    expect(parseBatchRowsParam('instance_1-A')).toEqual({ kind: 'present', instanceId: 'instance_1-A' })
    for (const raw of ['', ' ', null, [], ['one', 'two'], { id: 'one' }, 'a b', "x' OR 1=1", 'plm:1', 'x'.repeat(129)]) {
      expect(parseBatchRowsParam(raw), JSON.stringify(raw)).toEqual({ kind: 'invalid' })
    }
  })
  it('keeps approval ids distinct from canonical automation delivery ids', () => {
    expect(parseBatchRowsParam(deliveryId)).toEqual({ kind: 'present', instanceId: deliveryId })
    expect(parseBatchRowsParam('a-' + deliveryId)).toEqual({ kind: 'present', instanceId: 'a-' + deliveryId })
    expect(parseBatchRowsParam(automationId)).toEqual({ kind: 'automation', deliveryId })
    for (const raw of [
      '../instance', 'a../instance', 'a.%2F', 'a.', 'a.instance', 'b.' + deliveryId,
      automationId.toUpperCase(), automationId.replace('-45a2-', '-05a2-'), automationId.replace('-9b42-', '-7b42-'),
      automationId + '/', automationId + '\n', automationId + '&id=other', [automationId], [automationId, 'instance'],
    ]) {
      expect(parseBatchRowsParam(raw), JSON.stringify(raw)).toEqual({ kind: 'invalid' })
    }
  })
})

describe('isRestrictedPostHandler', () => {
  const posts = [{ nodeKey: 'fill', userId: 'post-a' }, { nodeKey: 'fill', userId: 'post-b' }]
  const check = (userId: string, seatNodeKeys: string[] = [], list = posts) => isRestrictedPostHandler(list, { userId, initiatorId: 'sender', seatNodeKeys })
  it('refuses a person with a post, before and after they finished', () => {
    expect(check('post-a', ['fill'])).toBe(true)
    expect(check('post-a')).toBe(true)
  })
  it('lets the initiator and other readers look, except while they hold a post seat', () => {
    expect(check('sender')).toBe(false)
    expect(check('sender', ['fill'])).toBe(true)
    expect(check('sender', [], [...posts, { nodeKey: 'fill', userId: 'sender' }])).toBe(false)
    expect(check('reviewer', ['approve'])).toBe(false)
    expect(check('substitute', ['fill'])).toBe(true)
  })
  it('keeps a person with a post restricted at a later step without posts', () => {
    expect(check('post-a', ['wrap-up'])).toBe(true)
  })
  it('restricts nobody without posts', () => {
    expect(check('post-a', ['fill'], [])).toBe(false)
  })
})

describe('loadBatchRowIds', () => {
  type Options = { permissions?: string[]; readable?: boolean; sheetId?: string; active?: boolean; admin?: boolean
    posts?: boolean; member?: boolean; rules?: boolean; hidden?: string[]; deleted?: string[]; sheetDeleted?: boolean }
  const load = async (options: Options = {}) => {
    const { permissions = ['multitable:read', 'approvals:read'], readable = true, sheetId = 'sheet', active = true, admin = false,
      posts = false, member = true, hidden = [], rules = hidden.length > 0, deleted = [], sheetDeleted = false } = options
    const query = vi.fn(async (sql: string, params: unknown[] = []) => {
      const rows = (() => {
        if (/FROM multitable_batch_push_groups/.test(sql)) {
          // The fake honours the sheet only when the statement itself asks for it.
          const sheetAsked = /p\.sheet_id\s*=\s*\$2/.test(sql) ? params[1] : 'sheet'
          return params[0] === 'instance' && sheetAsked === 'sheet' ? [{ records: [{ id: 'two' }, { id: 'one' }],
            handler_results: posts ? { posts: [{ nodeKey: 'fill', userId: 'post-a' }] } : null, actor_id: 'sender' }] : []
        }
        if (/FROM approval_instances i JOIN user_orgs/.test(sql)) return member ? [{ ok: 1 }] : []
        if (/FROM approval_instances i/.test(sql)) return readable ? [{ ok: 1 }] : []
        if (/FROM users\s+WHERE id/.test(sql)) return [{ role: 'user', permissions: [], is_active: active, rbac_admin: admin }]
        if (/FROM record_permissions/.test(sql)) return hidden.map(id => ({ record_id: id, access_level: 'none' }))
        if (/jsonb_array_length.*conditional_read_rules/.test(sql)) return []
        if (/FROM meta_sheets/.test(sql) && /base_id = \$2/.test(sql)) return []
        if (/FROM meta_sheets/.test(sql)) return [{ id: params[0], base_id: 'base', deleted_at: sheetDeleted ? '2026-01-01T00:00:00.000Z' : null, enabled: rules }]
        if (/FROM meta_records\b/.test(sql)) return (params[1] as string[]).filter(id => !deleted.includes(id)).map(id => ({ id }))
        if (/permission_code AS code/.test(sql)) return permissions.map(code => ({ code }))
        return []
      })()
      return { rows, rowCount: rows.length }
    })
    // The request claims more than the database grants: only the database counts.
    const access = { userId: 'reader', permissions: ['approvals:read'], isAdminRole: true }
    return loadBatchRowIds(query as never, { instanceId: 'instance', sheetId, access })
  }
  it('returns the batch in its own order', async () => {
    expect(await load()).toEqual(['two', 'one'])
  })
  it.each([
    ['another sheet', { sheetId: 'other' }],
    ['an approval the reader may not read', { readable: false }],
    ['no approvals:read', { permissions: ['multitable:read'] }],
    ['a disabled account', { active: false }],
    ['a sheet the reader may no longer read', { permissions: ['approvals:read'] }],
    ['a deleted sheet', { sheetDeleted: true }],
    ['a hidden record in a batch without posts', { hidden: ['one'] }],
    ['a deleted record', { deleted: ['one'] }],
    ['a deleted record, for an administrator', { deleted: ['one'], admin: true }],
    ['a batch with posts of another organisation', { posts: true, member: false }],
    ['a deleted record that no rule hides, in a batch with posts', { posts: true, hidden: ['one'], deleted: ['two'] }],
  ] as Array<[string, Options]>)('gives the same null for %s', async (_label, options) => {
    expect(await load(options)).toBeNull()
  })
  it('leaves hidden records out of a batch with posts, as the batch page does', async () => {
    expect(await load({ posts: true })).toEqual(['two', 'one'])
    expect(await load({ posts: true, hidden: ['one'] })).toEqual(['two'])
    expect(await load({ posts: true, hidden: ['one'], deleted: ['one'] })).toEqual(['two'])
    expect(await load({ posts: true, hidden: ['one', 'two'] })).toEqual([])
  })
  it('applies a row rule only while the sheet has rules on, and never to an administrator', async () => {
    expect(await load({ hidden: ['one'], rules: false })).toEqual(['two', 'one'])
    expect(await load({ hidden: ['one'], admin: true })).toEqual(['two', 'one'])
  })
})

describe('batch context and source table reads', () => {
  const ids = ['r1', 'r2', 'r3', 'r4', 'r5']
  const batch = ['r2', 'r4', 'r5']
  let reader: Record<string, unknown>
  let denied: string[]
  let deleted: string[]
  let dated: boolean
  let conditional: boolean
  let recycled: string[]
  let posts: Array<{ nodeKey: string; userId: string }>
  let ruleReads: 'ok' | 'fail-once'
  let viewDenied: boolean
  let removed: string[]
  const pinned = usePinnedServer()

  beforeEach(() => {
    reader = {}
    denied = []
    deleted = []
    dated = false
    conditional = false
    recycled = []
    posts = []
    ruleReads = 'ok'
    viewDenied = false
    removed = []
    // Record reads are evaluated from the statement itself: a route that forgets the narrowing gets every row back.
    const query = vi.fn(async (sql: string, params: unknown[] = []) => {
      const text = sql.replace(/\s+/g, ' ')
      const answer = (): Record<string, unknown>[] => {
        if (/FROM meta_automation_batch_deliveries/.test(text)) {
          if (params[0] !== deliveryId || params[1] !== 'reader' || params[2] !== 'sheet' || params[3] !== 'grid') return []
          return batch.map(id => ({ live_record_id: removed.includes(id) ? null : id }))
        }
        if (/FROM meta_view_permissions/.test(text)) return viewDenied ? [{ view_id: 'grid', permissions: [] }] : []
        if (/FROM meta_views/.test(text)) return [{ id: 'grid', sheet_id: 'sheet', name: 'Grid', type: 'grid' }]
        if (text.startsWith('SELECT g.*,p.sheet_id,p.actor_id')) return [{
          id: 'group', sheet_id: 'sheet', actor_id: 'sender', records: batch.map(id => ({ id, version: 1 })), result_fields: [],
        }]
        if (/FROM multitable_batch_result_configs/.test(text)) return [{ workflow: { templateId: 'flow' } }]
        if (/FROM multitable_batch_push_groups/.test(text)) return params[0] === 'instance' && params[1] === 'sheet' ? [{ records: batch.map(id => ({ id })), handler_results: posts.length ? { posts } : null, actor_id: 'sender' }] : []
        if (/FROM approval_instances i/.test(text)) return [{ ok: 1 }]
        if (/FROM users WHERE id/.test(text)) return [{ role: 'user', permissions: [], is_active: true, rbac_admin: false }]
        if (/permission_code AS code/.test(text)) return [{ code: 'multitable:read' }, { code: 'multitable:submit-approval' }, { code: 'approvals:read' }]
        if (/row_level_read_permissions_enabled/.test(text) && ruleReads === 'fail-once') {
          ruleReads = 'ok'
          throw Object.assign(new Error('canceling statement due to statement timeout'), { code: '57014' })
        }
        if (/row_level_read_permissions_enabled/.test(text)) return [{ enabled: conditional || denied.length > 0 }]
        if (/jsonb_array_length.*conditional_read_rules/.test(text)) return conditional ? [{ ok: 1 }] : []
        if (/conditional_read_rules AS rules/.test(text)) return [{ rules: conditional
          ? [{ id: 'hide', fieldId: 'title', operator: 'eq', value: 'r4', effect: 'deny_read' }] : [] }]
        if (/FROM record_permissions/.test(text)) return denied.filter(id => (params[2] as string[] | undefined)?.includes(id) ?? true)
          .map(id => ({ record_id: id, access_level: 'none' }))
        if (/FROM meta_records_trash/.test(text)) return recycled.filter(id => (params[1] as string[]).includes(id))
          .map(id => ({ id: text.includes('record_id AS id') ? id : 'trash-' + id, record_id: id, data: { title: id } }))
        // The fences ask whether the sheet is in the approval or course projection base. It is an ordinary sheet.
        if (/FROM meta_sheets/.test(text) && /base_id = \$2/.test(text)) return []
        if (/FROM meta_sheets/.test(text)) return [{ id: 'sheet', base_id: 'base', name: 'Sheet', description: null, system_kind: null, deleted_at: null }]
        if (/property->>'timezone'/.test(text)) return [{ id: 'due', timezone: 'Asia/Tokyo' }]
        if (/FROM meta_fields/.test(text)) return [{ id: 'title', sheet_id: 'sheet', name: 'Title', type: 'string', order: 0, property: {} },
          ...(dated ? [{ id: 'due', sheet_id: 'sheet', name: 'Due', type: 'date_time', order: 1, property: { timezone: 'Asia/Tokyo', note: 'x' } }] : [])]
        if (!/FROM meta_records/.test(text)) return []
        const only = /\bid\s*=\s*ANY\(\$(\d+)/.exec(text)
        const page = /LIMIT \$(\d+) OFFSET \$(\d+)/.exec(text)
        const found = ids.filter(id => !deleted.includes(id) && (!only || (params[Number(only[1]) - 1] as string[]).includes(id)))
        if (/^\s*SELECT COUNT\(\*\)/.test(text)) return [{ n: found.length, total: found.length, c: found.length }]
        const [limit, offset] = page ? [Number(params[Number(page[1]) - 1]), Number(params[Number(page[2]) - 1])] : [found.length, 0]
        return found.slice(offset, offset + limit).map(id => ({ id, version: 1, data: { title: id }, created_at: '2026-01-01T00:00:00.000Z', total: found.length }))
      }
      const found = answer()
      const rows = text.startsWith('SELECT id,name,type FROM meta_fields') ? found.map(({ id, name, type }) => ({ id, name, type })) : found
      return { rows, rowCount: rows.length }
    })
    const transaction = (work: (client: { query: typeof query }) => Promise<unknown>) => work({ query })
    vi.spyOn(poolManager, 'get').mockReturnValue({ query, transaction } as never)
    const app = express()
    app.use((req, _res, next) => {
      Object.assign(req, { user: { id: 'reader', roles: [], perms: ['multitable:read'] } }, reader)
      next()
    })
    app.use('/api/multitable', createMultitableBatchPushRoutes(), univerMetaRouter())
    pinned.setApp(app)
  })
  afterEach(() => { vi.restoreAllMocks() })

  const view = (params: Record<string, string> = {}) => request(pinned.url()).get('/api/multitable/view').query({ sheetId: 'sheet', limit: '50', offset: '0', ...params })
  const footer = (params: Record<string, string> = {}) => request(pinned.url()).get('/api/multitable/sheets/sheet/view-aggregate').query(params)
  const rowsOf = (read: { body: { data: { rows: Array<{ id: string }> } } }) => read.body.data.rows.map(row => row.id)

  it('narrows a delivery before pagination and counting, even when no readable rows remain', async () => {
    const query = { batchRows: automationId, viewId: 'grid' }
    const first = await view({ ...query, limit: '1' })
    expect([first.status, rowsOf(first), first.body.data.page.total, first.body.data.meta.batchRows])
      .toEqual([200, ['r2'], 3, { total: 3 }])
    // A stale session claiming admin must not override current database row grants.
    reader = { user: { id: 'reader', roles: ['admin'] } }
    removed = ['r2'] // row restored under its old id, but its old delivery membership is dead
    denied = ['r4']
    const subset = await view(query)
    expect([rowsOf(subset), subset.body.data.meta.batchRows]).toEqual([['r5'], { total: 1, partial: true }])
    expect((await footer(query)).body.data).toMatchObject({ total: 1, meta: { batchRows: { partial: true } } })
    denied.push('r5')
    const empty = await view(query)
    expect([rowsOf(empty), empty.body.data.meta.batchRows]).toEqual([[], { total: 0, partial: true }])
    expect((await footer(query)).body.data.total).toBe(0)
    removed = batch
    expect(rowsOf(await view(query))).toEqual([])
  })

  it('requires the recipient session and the exact accessible view on both reads', async () => {
    const refused = async (viewId?: string) => {
      const query = { batchRows: automationId, ...(viewId ? { viewId } : {}) }
      for (const read of [await view(query), await footer(query)]) {
        expect([read.status, read.body]).toEqual([404, {
          ok: false, error: { code: 'BATCH_ROWS_UNAVAILABLE', message: '这批记录不存在，或当前不能查看' },
        }])
      }
    }
    await refused()
    await refused('other')
    viewDenied = true
    await refused('grid')
    viewDenied = false
    reader = { user: { id: 'another', roles: ['admin'] } }
    await refused('grid')
    reader = { embedToken: { id: 'embed' } }
    await refused('grid')
  })

  it('leaves deleted rows out of the approval but refuses a hidden row', async () => {
    const context = () => request(pinned.url()).get('/api/multitable/batch-push-context/instance')
    deleted = ['r4']
    const read = await context()
    expect(read.status).toBe(200)
    expect(rowsOf(read)).toEqual(['r2', 'r5'])
    expect(read.body.data.deletedCount).toBe(1)
    denied = ['r5']
    expect((await context()).status).toBe(403)
    denied = []
    deleted = batch
    expect((await context()).body.data).toMatchObject({ rows: [], deletedCount: 3 })
  })

  it('sends what a page outside the table needs to show a date-time, and no other field setting', async () => {
    dated = true
    const { data } = (await request(pinned.url()).get('/api/multitable/batch-push-context/instance')).body
    expect(data.businessTimezone).toBe('Asia/Shanghai')
    expect(data.fields).toEqual([
      { id: 'title', name: 'Title', type: 'string' },
      { id: 'due', name: 'Due', type: 'dateTime', property: { timezone: 'Asia/Tokyo' } },
    ])
  })

  it.each(['none', 'conditional', 'purged'])('omits an unreadable deletion (%s) from the batch and its source view', async mode => {
    const context = () => request(pinned.url()).get('/api/multitable/batch-push-context/instance')
    conditional = mode !== 'none'
    denied = conditional ? [] : ['r4']
    expect((await context()).status).toBe(403)
    deleted = ['r4']
    recycled = mode === 'purged' ? [] : ['r4']
    const read = await context()
    expect(read.status).toBe(200)
    expect(rowsOf(read)).toEqual(['r2', 'r5'])
    expect(read.body.data).not.toHaveProperty('deletedCount')
    expect(read.text).not.toContain('r4')
    const source = await view({ batchRows: 'instance' })
    expect(source.status).toBe(200)
    expect(rowsOf(source)).toEqual(['r2', 'r5'])
    expect(source.body.data.meta.batchRows).toEqual({ total: 2 })
    expect((await footer({ batchRows: 'instance' })).body.data.total).toBe(2)

    deleted.push('r5')
    recycled.push('r5')
    expect((await context()).body.data).toMatchObject({ rows: [{ id: 'r2' }], deletedCount: 1 })
    expect((await view({ batchRows: 'instance' })).status).toBe(404)
  })

  it.each(['batch-push-settings', 'batch-workflow-template/flow'])('explains a workflow read refusal on %s', async path => {
    const read = await request(pinned.url()).get('/api/multitable/sheets/sheet/' + path)
    expect(read.status).toBe(403)
    expect(read.body.error).toEqual({ code: 'FORBIDDEN', message: '当前账号没有查看审批流程的权限，请联系管理员开通。' })
  })

  it('reads only the batch, page by page, and says how large it is', async () => {
    const all = await view()
    expect([all.status, rowsOf(all), all.body.data.meta?.batchRows]).toEqual([200, ids, undefined])
    const one = await view({ batchRows: 'instance' })
    expect([one.status, rowsOf(one), one.body.data.page.total, one.body.data.meta.batchRows]).toEqual([200, batch, 3, { total: 3 }])
    expect(rowsOf(await view({ batchRows: 'instance', limit: '2', offset: '2' }))).toEqual(['r5'])
    expect((await footer()).body.data.total).toBe(5)
    expect((await footer({ batchRows: 'instance' })).body.data.total).toBe(3)
  })

  it('neither counts nor mentions a hidden record of a batch with posts', async () => {
    posts = [{ nodeKey: 'fill', userId: 'post-a' }]
    denied = ['r4']
    const read = await view({ batchRows: 'instance' })
    expect([read.status, rowsOf(read), read.body.data.page.total, read.body.data.meta.batchRows]).toEqual([200, ['r2', 'r5'], 2, { total: 2 }])
    expect(JSON.stringify(read.body)).not.toContain('r4')
    expect((await footer({ batchRows: 'instance' })).body.data.total).toBe(2)
  })

  it('refuses the read when it cannot learn whether records are hidden', async () => {
    denied = ['r4']
    for (const read of [view, footer]) {
      ruleReads = 'fail-once'
      const answer = await read({ batchRows: 'instance' })
      expect(ruleReads).toBe('ok')
      expect([answer.status, answer.body.data]).toEqual([500, undefined])
    }
  })

  it('answers every refusal the same way and with no rows', async () => {
    const refusal = [404, { ok: false, error: { code: 'BATCH_ROWS_UNAVAILABLE', message: '这批记录不存在，或当前不能查看' } }]
    const refused = async (why: string) => {
      for (const read of [await view({ batchRows: 'instance' }), await footer({ batchRows: 'instance' })]) expect([read.status, read.body], why).toEqual(refusal)
    }
    denied = ['r4']
    await refused('hidden record, no posts')
    denied = []
    deleted = ['r4']
    await refused('deleted record')
    posts = [{ nodeKey: 'fill', userId: 'post-a' }]
    await refused('deleted record, with posts')
    deleted = []
    posts = []
    for (const batchRows of ['unknown', '', "x' OR 1=1"]) {
      for (const read of [await view({ batchRows }), await footer({ batchRows })]) expect([read.status, read.body], batchRows).toEqual(refusal)
    }
    // An embed acts for no approval reader, even when it also carries a user.
    reader = { embedToken: { id: 'embed' } }
    for (const read of [await view({ batchRows: 'instance' }), await footer({ batchRows: 'instance' })]) expect([read.status, read.body]).toEqual(refusal)
  })
})
