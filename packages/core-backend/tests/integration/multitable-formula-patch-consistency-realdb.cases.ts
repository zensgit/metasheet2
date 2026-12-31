/**
 * Regression coverage for post-commit formula writes on the REST and grid endpoints.
 * Each case uses its own records. Only the order of completion is controlled.
 */
import { fork } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import express from 'express'
import request from 'supertest'
import { afterAll, beforeAll, expect, test, vi } from 'vitest'
import { poolManager } from '../../src/integration/db/connection-pool'
import { retryDeferredPatchRead } from '../../src/multitable/derived-write-fence'
import { MultitableFormulaEngine } from '../../src/multitable/formula-engine'
import * as realtime from '../../src/multitable/realtime-publish'
import {
  drainPatchFormulaRepairs, getYjsInvalidatorForRoutes, setYjsInvalidatorForRoutes, startPatchFormulaRecovery, univerMetaRouter,
} from '../../src/routes/univer-meta'
import { usePinnedServer } from '../utils/pinned-server'

type WritePath = 'single' | 'grid' | 'partial'

function deferred() {
  let resolve!: () => void
  const promise = new Promise<void>((done) => { resolve = done })
  return { promise, resolve }
}

const suffix = randomUUID().replaceAll('-', '').slice(0, 16)
const id = (label: string) => label + '_' + suffix
const base = id('base')
const orders = id('orders')
const summary = id('summary')
const plain = id('plain')
const plainQty = id('fld_plain_qty')
const plainLink = id('fld_plain_link')
const plainSum = id('fld_plain_sum')
const plainTwice = id('fld_plain_twice')
const qty = id('fld_qty')
const price = id('fld_price')
const status = id('fld_status')
const confirmed = id('fld_confirmed')
const linkedConfirmed = id('fld_linked_confirmed')
const linkedAmount = id('fld_linked_amount')
const linkedPriceAtThirty = id('fld_linked_price_at_thirty')
const twiceConfirmed = id('fld_twice_confirmed')
const atThirty = id('fld_at_thirty')
const twiceAtThirty = id('fld_twice_at_thirty')
const total = id('fld_total')
const link = id('fld_link')
const note = id('fld_note')
const sum = id('fld_sum')
const twice = id('fld_twice')
const units = id('fld_units')
const twiceUnits = id('fld_twice_units')
const formula = '={' + qty + '}*{' + price + '}'
const q = (sql: string, args: unknown[]) => poolManager.get().query(sql, args)

export function defineFormulaPatchConsistencyCases() {
  const server = usePinnedServer()
  const api = () => request(server.url())
  let settingUp = true

  beforeAll(async () => {
    const app = express()
    app.use(express.json())
    app.use((req, _res, next) => {
      const perms = ['multitable:read', 'multitable:write']
      if (settingUp) perms.push('multitable:manage-schema')
      Object.assign(req, { user: { id: id('user'), roles: ['member'], perms } })
      next()
    })
    app.use('/api/multitable', univerMetaRouter())
    server.setApp(app)
    // The deferred worker rechecks the editing account, including after restart.
    await q(`INSERT INTO users (id, email, name, password_hash, role, permissions, is_active)
      VALUES ($1, $2, $1, 'x', 'member', $3::jsonb, TRUE)`,
    [id('user'), id('user') + '@example.invalid', JSON.stringify(['multitable:read', 'multitable:write'])])
    await q('INSERT INTO meta_bases(id,name) VALUES ($1,$2)', [base, 'Synthetic orders'])
    await q('INSERT INTO meta_sheets(id,base_id,name) VALUES ($1,$2,$3),($4,$2,$5)', [orders, base, 'Orders', summary, 'Summary'])
    await q('INSERT INTO meta_sheets(id,base_id,name) VALUES ($1,$2,$3)', [plain, base, 'Plain'])
    const fields: Array<[string, string, string, object]> = [
      [plain, plainQty, 'number', {}],
      [summary, plainLink, 'link', { foreignSheetId: plain }],
      [summary, plainSum, 'rollup', { linkFieldId: plainLink, foreignSheetId: plain, targetFieldId: plainQty, aggregation: 'sum' }],
      [summary, plainTwice, 'formula', { expression: '={' + plainSum + '}*2' }],
      [orders, qty, 'number', {}],
      [orders, price, 'number', {}],
      [orders, status, 'string', {}],
      [orders, total, 'formula', { expression: formula }],
      [summary, link, 'link', { foreignSheetId: orders }],
      [summary, note, 'string', {}],
      [summary, sum, 'rollup', { linkFieldId: link, foreignSheetId: orders, targetFieldId: total, aggregation: 'sum' }],
      [summary, twice, 'formula', { expression: '={' + sum + '}*2' }],
      [summary, units, 'rollup', { linkFieldId: link, foreignSheetId: orders, targetFieldId: qty, aggregation: 'sum' }],
      [summary, twiceUnits, 'formula', { expression: '={' + units + '}*2' }],
      [summary, confirmed, 'rollup', {
        linkFieldId: link, foreignSheetId: orders, targetFieldId: qty, aggregation: 'sum',
        filters: [{ fieldId: status, operator: 'is', value: 'confirmed' }],
      }],
      [summary, twiceConfirmed, 'formula', { expression: '={' + confirmed + '}*2' }],
      [summary, linkedConfirmed, 'formula', { expression: `RELSUMIF("${link}","${qty}","${status}","is","confirmed")` }],
      [summary, linkedAmount, 'formula', { expression: `RELSUMIF("${link}","${total}","${status}","is","confirmed")` }],
      [summary, linkedPriceAtThirty, 'formula', { expression: `RELSUMIF("${link}","${price}","${total}","is","30")` }],
      [summary, atThirty, 'rollup', {
        linkFieldId: link, foreignSheetId: orders, targetFieldId: price, aggregation: 'sum',
        filters: [{ fieldId: total, operator: 'is', value: '30' }],
      }],
      [summary, twiceAtThirty, 'formula', { expression: '={' + atThirty + '}*2' }],
    ]
    for (const [i, [sheet, field, type, property]] of fields.entries()) {
      // 让路由检查字段定义并创建依赖，避免手工写入预期的依赖图。
      const response = await api().post('/api/multitable/fields')
        .send({ id: field, sheetId: sheet, name: field, type, property, order: i + 1 })
      expect(response.status, response.body.error?.message).toBeGreaterThanOrEqual(200)
      expect(response.status, response.body.error?.message).toBeLessThan(300)
    }
    settingUp = false
    for (const sheet of [orders, summary, plain]) {
      await q("INSERT INTO meta_views(id,sheet_id,name,type,filter_info,sort_info,hidden_field_ids,config) VALUES ($1,$2,'Grid','grid','{}','{}','[]','{}')",
        ['view_' + sheet, sheet])
    }
  })

  afterAll(async () => {
    const sheets = [orders, summary, plain]
    await drainPatchFormulaRepairs()
    await q('DELETE FROM meta_patch_formula_edits WHERE sheet_id = ANY($1::text[])', [sheets])
    await q('DELETE FROM meta_patch_formula_repairs WHERE sheet_id = ANY($1::text[])', [sheets])
    await q('DELETE FROM meta_config_revisions WHERE sheet_id = ANY($1::text[])', [sheets])
    await q('DELETE FROM formula_dependencies WHERE sheet_id = ANY($1::text[])', [sheets])
    await q('DELETE FROM meta_links WHERE field_id = ANY($1::text[])', [[link, plainLink]])
    await q('DELETE FROM meta_record_revisions WHERE sheet_id = ANY($1::text[])', [sheets])
    await q('DELETE FROM meta_views WHERE sheet_id = ANY($1::text[])', [sheets])
    await q('DELETE FROM meta_records WHERE sheet_id = ANY($1::text[])', [sheets])
    await q('DELETE FROM meta_fields WHERE sheet_id = ANY($1::text[])', [sheets])
    await q('DELETE FROM meta_sheets WHERE id = ANY($1::text[])', [sheets])
    await q('DELETE FROM meta_bases WHERE id = $1', [base])
    await q('DELETE FROM users WHERE id = $1', [id('user')])
  })

  async function createOrder(state = 'confirmed') {
    const res = await api().post('/api/multitable/records')
      .send({ sheetId: orders, data: { [qty]: 2, [price]: 10, [status]: state } }).expect(200)
    expect(res.body.data.record.data[total]).toBe(20)
    return res.body.data.record.id as string
  }

  async function createReport(...sources: string[]) {
    const res = await api().post('/api/multitable/records')
      .send({ sheetId: summary, data: { [link]: sources } }).expect(200)
    return res.body.data.record.id as string
  }

  async function viewRow(sheetId: string, recordId: string) {
    const res = await api().get('/api/multitable/view')
      .query({ sheetId, viewId: 'view_' + sheetId, limit: 100 }).expect(200)
    const row = res.body.data.rows.find((r: { id: string }) => r.id === recordId)
    expect(row).toBeDefined()
    return row as { version: number; data: Record<string, unknown> }
  }

  async function stored(recordId: string) {
    const result = await q('SELECT version, data FROM meta_records WHERE id = $1', [recordId])
    return result.rows[0] as { version: number; data: Record<string, unknown> }
  }

  async function edit(path: WritePath, recordId: string, expectedVersion: number, value: number | string, fieldId = qty, code = 200) {
    if (path === 'single') {
      await api().patch('/api/multitable/records/' + recordId)
        .send({ sheetId: orders, data: { [fieldId]: value }, expectedVersion }).expect(code)
    } else {
      const res = await api().post('/api/multitable/patch').send({
        sheetId: orders, viewId: 'view_' + orders,
        ...(path === 'partial' ? { partialSuccess: true } : {}),
        changes: [{ recordId, fieldId, value, expectedVersion }],
      }).expect(code)
      if (code !== 200) return
      expect(res.body.data.updated).toEqual(expect.arrayContaining([expect.objectContaining({ recordId })]))
    }
  }

  async function interrupt(
    path: WritePath, records: string[], exitAt: 'before-commit' | 'after-commit' | 'before-registration' | 'after-source' | 'before-ack' | 'after-response',
    sheetId = orders, fieldId = qty,
  ) {
    const child = fork(join(__dirname, '../utils/multitable-patch-exit-worker.ts'), [], {
      execArgv: ['--require', createRequire(__filename).resolve('tsx/cjs')],
      stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
    })
    const exited = once(child, 'exit')
    try {
      child.send({ actor: id('user'), sheetId, fieldId, records, path, exitAt })
      expect(await exited).toEqual([86, null])
    } finally {
      if (child.exitCode === null && !child.signalCode) child.kill()
    }
  }

  const pendingEdits = async (ids: string[]) => (await q(
    'SELECT * FROM meta_patch_formula_edits WHERE record_id = ANY($1::text[])', [ids],
  )).rows

  async function resumeEdits(ids: string[]) {
    await q('UPDATE meta_patch_formula_edits SET due_at = now() WHERE record_id = ANY($1::text[])', [ids])
    const stops = [startPatchFormulaRecovery(), startPatchFormulaRecovery()]
    await Promise.all(stops.map(stop => stop()))
    await drainPatchFormulaRepairs()
  }

  test.each(['single', 'grid', 'partial'] as const)('%s 提交即退出，接手补齐来源和直接、间接汇总，不重放编辑', async path => {
    const sources = [await createOrder(), await createOrder()]
    const reports = [await createReport(sources[0]), await createReport(sources[1])]
    const ids = [...sources, ...reports]
    const revisionCount = async () => (await q('SELECT id FROM meta_record_revisions WHERE record_id = ANY($1::text[])', [ids])).rows.length
    const before = await revisionCount()
    const changed = path === 'grid' ? 2 : 1
    await interrupt(path, sources, 'after-commit')
    expect(await revisionCount()).toBe(before + changed)
    expect(await stored(sources[0])).toMatchObject({ version: 2, data: { [qty]: 3, [total]: 20 } })
    expect((await stored(reports[0])).data).toMatchObject({ [linkedAmount]: 20, [linkedConfirmed]: 2 })
    expect((await q('SELECT 1 FROM meta_patch_formula_repairs WHERE record_id = ANY($1::text[])', [ids])).rows).toHaveLength(0)
    const handoff = await pendingEdits(ids)
    await resumeEdits(ids)
    for (const [index, source] of sources.entries()) {
      const value = index < changed ? 3 + index : 2
      expect(await stored(source)).toMatchObject({ version: index < changed ? 2 : 1, data: { [qty]: value, [total]: value * 10 } })
      expect(await stored(reports[index])).toMatchObject({
        version: 1, data: { [linkedConfirmed]: value, [twiceUnits]: 2 * value, [linkedAmount]: value * 10, [twice]: 20 * value },
      })
    }
    expect(handoff.map(row => row.record_id).sort()).toEqual(sources.slice(0, changed).sort())
    expect(JSON.stringify(handoff)).not.toMatch(/RELSUMIF|multitable:write|expression|password_hash|snapshot|patch|data|price/)
    expect(await pendingEdits(ids)).toHaveLength(0)
    expect(await revisionCount()).toBe(before + changed)
  }, 60_000)

  test('提交前退出，编辑、修订、补算记录一起回滚', async () => {
    const source = await createOrder()
    const revisionCount = async () => (await q('SELECT id FROM meta_record_revisions WHERE record_id = $1', [source])).rows.length
    const before = await revisionCount()
    await interrupt('grid', [source], 'before-commit')
    await resumeEdits([source])
    expect(await pendingEdits([source])).toHaveLength(0)
    expect(await revisionCount()).toBe(before)
    expect(await stored(source)).toMatchObject({ version: 1, data: { [qty]: 2, [total]: 20 } })
  }, 60_000)

  test('来源已写入而关联尚未读取时退出，仍要传播已落库的来源公式', async () => {
    const source = await createOrder()
    const report = await createReport(source)
    await interrupt('single', [source], 'after-source')
    expect(await stored(source)).toMatchObject({ version: 2, data: { [total]: 30 } })
    expect((await stored(report)).data).toMatchObject({ [linkedAmount]: 20, [twice]: 40 })
    expect(await pendingEdits([source])).toHaveLength(1)
    await resumeEdits([source])
    expect((await stored(report)).data).toMatchObject({ [linkedAmount]: 30, [twice]: 60, [linkedConfirmed]: 3 })
    expect(await pendingEdits([source])).toHaveLength(0)
  }, 60_000)

  test('遇锁登记前退出，先移交唯一受阻汇总，再释放原编辑的恢复记录', async () => {
    const source = await createOrder()
    const report = await createReport(source)
    const jobs = async () => (await q('SELECT field_id FROM meta_patch_formula_repairs WHERE record_id = $1', [report])).rows
    await poolManager.get().transaction(async ({ query }) => {
      await query('SELECT id FROM meta_fields WHERE id = $1 FOR NO KEY UPDATE', [linkedConfirmed])
      await interrupt('grid', [source], 'before-registration')
      expect(await jobs()).toHaveLength(0)
      expect(await pendingEdits([source])).toHaveLength(1)
      await q('UPDATE meta_patch_formula_edits SET due_at = now() WHERE record_id = $1', [source])
      const stop = startPatchFormulaRecovery()
      await stop()
      await vi.waitFor(async () => expect(await pendingEdits([source])).toHaveLength(0), { timeout: 10_000 })
      expect(await jobs()).toEqual([{ field_id: linkedConfirmed }])
      expect((await stored(report)).data).toMatchObject({ [linkedAmount]: 30, [linkedConfirmed]: 2, [twiceUnits]: 6 })
    })
    await drainPatchFormulaRepairs()
    expect(await jobs()).toHaveLength(0)
    expect((await stored(report)).data).toMatchObject({ [linkedAmount]: 30, [linkedConfirmed]: 3, [twiceUnits]: 6 })
    expect((await stored(source)).version).toBe(2)
  }, 60_000)

  test('受阻字段登记失败，接口成功后进程退出，仍可接手', async () => {
    const source = await createOrder()
    const report = await createReport(source)
    await poolManager.get().transaction(async ({ query }) => {
      await query('LOCK TABLE meta_patch_formula_repairs IN ACCESS EXCLUSIVE MODE')
      await query('SELECT id FROM meta_fields WHERE id = $1 FOR NO KEY UPDATE', [total])
      await interrupt('single', [source], 'after-response')
      expect(await pendingEdits([source])).toHaveLength(1)
      expect(await stored(source)).toMatchObject({ version: 2, data: { [qty]: 3, [total]: 20 } })
      expect((await stored(report)).data).toMatchObject({ [linkedAmount]: 20, [linkedConfirmed]: 3 })
    })
    await resumeEdits([source])
    expect(await pendingEdits([source])).toHaveLength(0)
    expect(await stored(source)).toMatchObject({ version: 2, data: { [total]: 30 } })
    expect((await stored(report)).data).toMatchObject({ [linkedAmount]: 30, [twice]: 60, [twiceUnits]: 6 })
  }, 60_000)

  test.each(['single', 'grid', 'partial'] as const)('%s 恢复表被独占，拒绝未受保护的编辑与修订', async path => {
    const source = await createOrder()
    const count = async () => (await q('SELECT id FROM meta_record_revisions WHERE record_id = $1', [source])).rows.length
    const before = await count()
    await poolManager.get().transaction(async ({ query }) => {
      await query('LOCK TABLE meta_patch_formula_edits IN ACCESS EXCLUSIVE MODE')
      const response = path === 'single'
        ? await api().patch('/api/multitable/records/' + source)
          .send({ sheetId: orders, expectedVersion: 1, data: { [qty]: 3 } }).timeout(5_000).expect(503)
        : await api().post('/api/multitable/patch').send({
          sheetId: orders, viewId: 'view_' + orders, partialSuccess: path === 'partial',
          changes: [{ recordId: source, fieldId: qty, value: 3, expectedVersion: 1 }],
        }).timeout(5_000).expect(path === 'partial' ? 200 : 503)
      if (path === 'partial') {
        expect(response.body.data).toMatchObject({ updated: [], failed: [{ recordId: source, code: 'FORMULA_RECOVERY_UNAVAILABLE' }] })
      } else expect(response.body.error.code).toBe('FORMULA_RECOVERY_UNAVAILABLE')
    })
    expect(await pendingEdits([source])).toHaveLength(0)
    expect(await count()).toBe(before)
    expect(await stored(source)).toMatchObject({ version: 1, data: { [qty]: 2, [total]: 20 } })
  })

  async function plainPair() {
    const create = (sheetId: string, data: Record<string, unknown>) => api().post('/api/multitable/records')
      .send({ sheetId, data }).expect(200).then(res => res.body.data.record.id as string)
    const linked = await create(plain, { [plainQty]: 2 })
    const independent = await create(plain, { [plainQty]: 2 })
    const report = await create(summary, { [plainLink]: [linked] })
    expect((await stored(report)).data[plainTwice]).toBe(4)
    return { linked, independent, report }
  }

  test('来源没有公式时，只有被关联的行需要接手补算', async () => {
    const { linked, independent, report } = await plainPair()
    const ids = [linked, independent]
    await interrupt('grid', ids, 'after-commit', plain, plainQty)
    expect((await pendingEdits(ids)).map(row => row.record_id)).toEqual([linked])
    await resumeEdits(ids)
    expect(await stored(linked)).toMatchObject({ version: 2, data: { [plainQty]: 3 } })
    expect(await stored(independent)).toMatchObject({ version: 2, data: { [plainQty]: 4 } })
    expect(await stored(report)).toMatchObject({ version: 1, data: { [plainTwice]: 6 } })
    expect(await pendingEdits(ids)).toHaveLength(0)
  }, 60_000)

  test('恢复表不可用时混合粘贴整体回滚，部分成功只拒绝需补算的行，普通独立编辑照常', async () => {
    const { linked, independent, report } = await plainPair()
    const ids = [independent, linked]
    const count = async () => (await q('SELECT id FROM meta_record_revisions WHERE record_id = ANY($1::text[])', [ids])).rows.length
    const before = await count()
    const write = (partialSuccess: boolean) => api().post('/api/multitable/patch').send({
      sheetId: plain, viewId: 'view_' + plain, partialSuccess,
      changes: ids.map(recordId => ({ recordId, fieldId: plainQty, expectedVersion: 1, value: 5 })),
    }).timeout(5_000)
    await poolManager.get().transaction(async ({ query }) => {
      await query('LOCK TABLE meta_patch_formula_edits IN ACCESS EXCLUSIVE MODE')
      expect((await write(false).expect(503)).body.error.code).toBe('FORMULA_RECOVERY_UNAVAILABLE')
      expect(await count()).toBe(before)
      for (const record of ids) expect((await stored(record)).version).toBe(1)
      const result = await write(true).expect(200)
      expect(result.body.data).toMatchObject({
        updated: [{ recordId: independent, version: 2 }], failed: [{ recordId: linked, code: 'FORMULA_RECOVERY_UNAVAILABLE' }],
      })
      await api().patch('/api/multitable/records/' + independent)
        .send({ sheetId: plain, expectedVersion: 2, data: { [plainQty]: 7 } }).timeout(5_000).expect(200)
    })
    expect(await count()).toBe(before + 2)
    expect(await stored(linked)).toMatchObject({ version: 1, data: { [plainQty]: 2 } })
    expect(await stored(independent)).toMatchObject({ version: 3, data: { [plainQty]: 7 } })
    expect((await stored(report)).data[plainTwice]).toBe(4)
    expect(await pendingEdits(ids)).toHaveLength(0)
  })

  test.each([false, true])('迟到的接手保留下一次编辑，只按最新输入补齐未完成的金额，协作模式 %s', async collab => {
    const source = await createOrder()
    const report = await createReport(source)
    const control = await createOrder()
    const controlReport = await createReport(control)
    await edit('single', control, 1, 3)
    await edit('grid', control, 2, 'pending', status)
    await interrupt('single', [source], 'after-commit')
    const [pending] = await pendingEdits([source])
    const previous = getYjsInvalidatorForRoutes()
    const invalidated = vi.fn(async () => {})
    try {
      if (collab) setYjsInvalidatorForRoutes(invalidated)
      await edit('grid', source, 2, 'pending', status)
      if (collab) expect(invalidated).toHaveBeenCalled()
    } finally {
      setYjsInvalidatorForRoutes(previous)
    }
    expect((await pendingEdits([source])).map(row => row.ticket)).toEqual([pending.ticket])
    await resumeEdits([source])
    expect(await pendingEdits([source])).toHaveLength(0)
    expect(await stored(source)).toMatchObject({ version: 3, data: { [qty]: 3, [status]: 'pending', [total]: 30 } })
    expect(await stored(report)).toMatchObject({
      version: 1, data: { [linkedConfirmed]: null, [linkedAmount]: null, [twiceUnits]: 6, [twice]: 60 },
    })
    expect((await stored(report)).data).toMatchObject(
      Object.fromEntries(Object.entries((await stored(controlReport)).data).filter(([key]) => key !== link)),
    )
  }, 60_000)

  test('接手时来源行仍被锁定则保留，释放后重新读取并补齐汇总', async () => {
    const source = await createOrder()
    const report = await createReport(source)
    await interrupt('single', [source], 'after-commit')
    const [pending] = await pendingEdits([source])
    await poolManager.get().transaction(async ({ query }) => {
      await query('SELECT id FROM meta_records WHERE id = $1 FOR NO KEY UPDATE', [source])
      await resumeEdits([source])
      const [held] = await pendingEdits([source])
      expect(held.ticket).not.toBe(pending.ticket)
      expect((await stored(source)).data[total]).toBe(20)
    })
    await resumeEdits([source])
    expect(await pendingEdits([source])).toHaveLength(0)
    expect((await stored(source)).data[total]).toBe(30)
    expect((await stored(report)).data).toMatchObject({ [linkedAmount]: 30, [twice]: 60 })
  }, 60_000)

  test('按数据库时钟自动接手，原进程退出后无需再次编辑或手工触发重算', async () => {
    const sources = [await createOrder(), await createOrder()]
    const report = await createReport(...sources)
    await interrupt('grid', sources, 'after-commit')
    expect((await stored(report)).data[linkedAmount]).toBe(40)
    expect(await pendingEdits(sources)).toHaveLength(2)
    const stop = startPatchFormulaRecovery()
    try {
      await vi.waitFor(async () => expect(await pendingEdits(sources)).toHaveLength(0), { timeout: 25_000, interval: 250 })
    } finally {
      await stop()
      await drainPatchFormulaRepairs()
    }
    expect(await stored(report)).toMatchObject({
      version: 1, data: { [linkedAmount]: 70, [linkedConfirmed]: 7, [twice]: 140, [twiceUnits]: 14 },
    })
    expect((await viewRow(summary, report)).data).toMatchObject({ [sum]: 70, [units]: 7, [linkedAmount]: 70 })
  }, 60_000)

  test('字段任务已持久化但尚未确认编辑时退出，两个任务都能收尾，后续数量不回退', async () => {
    const source = await createOrder()
    const report = await createReport(source)
    const pendingFields = async () => (await q(
      'SELECT field_id FROM meta_patch_formula_repairs WHERE record_id = $1', [report],
    )).rows
    const count = async () => (await q('SELECT id FROM meta_record_revisions WHERE record_id = ANY($1::text[])',
      [[source, report]])).rows.length
    const before = await count()
    await poolManager.get().transaction(async ({ query }) => {
      await query('SELECT id FROM meta_fields WHERE id = $1 FOR NO KEY UPDATE', [linkedConfirmed])
      await interrupt('single', [source], 'before-ack')
      expect(await pendingEdits([source])).toHaveLength(1)
      expect(await pendingFields()).toEqual([{ field_id: linkedConfirmed }])
      expect((await stored(report)).data).toMatchObject({ [linkedAmount]: 30, [linkedConfirmed]: 2 })
    })
    await edit('partial', source, 2, 7)
    expect(await pendingEdits([source])).toHaveLength(1)
    await q('UPDATE meta_patch_formula_repairs SET due_at = now() WHERE record_id = $1', [report])
    await resumeEdits([source])
    expect(await pendingFields()).toHaveLength(0)
    expect(await pendingEdits([source])).toHaveLength(0)
    expect(await count()).toBe(before + 2)
    expect(await stored(source)).toMatchObject({ version: 3, data: { [qty]: 7, [total]: 70 } })
    expect(await stored(report)).toMatchObject({
      version: 1, data: { [linkedConfirmed]: 7, [linkedAmount]: 70, [twiceUnits]: 14, [twice]: 140 },
    })
  }, 60_000)

  test('协作编辑在登记前崩溃后更新汇总行备注，仍需补齐先前受阻的 RELSUMIF', async () => {
    const source = await createOrder()
    const report = await createReport(source)
    const jobs = async () => (await q('SELECT field_id FROM meta_patch_formula_repairs WHERE record_id = $1', [report])).rows
    const previous = getYjsInvalidatorForRoutes()
    try {
      await poolManager.get().transaction(async ({ query }) => {
        await query('SELECT id FROM meta_fields WHERE id = $1 FOR NO KEY UPDATE', [linkedConfirmed])
        await interrupt('grid', [source], 'before-registration')
        expect(await pendingEdits([source])).toHaveLength(1)
        expect(await jobs()).toHaveLength(0)
        await q('UPDATE meta_patch_formula_edits SET due_at = now() WHERE record_id = $1', [source])
        const stop = startPatchFormulaRecovery()
        await stop()
        await vi.waitFor(async () => expect(await pendingEdits([source])).toHaveLength(0), { timeout: 10_000 })
        expect(await jobs()).toEqual([{ field_id: linkedConfirmed }])
        const invalidated = vi.fn(async () => {})
        setYjsInvalidatorForRoutes(invalidated)
        await api().patch('/api/multitable/records/' + report)
          .send({ sheetId: summary, data: { [note]: 'retained' }, expectedVersion: 1 }).expect(200)
        expect(invalidated).toHaveBeenCalled()
        expect((await stored(report)).data).toMatchObject({ [linkedAmount]: 30, [linkedConfirmed]: 2, [note]: 'retained' })
      })
    } finally {
      setYjsInvalidatorForRoutes(previous)
      await drainPatchFormulaRepairs()
    }
    expect(await jobs()).toHaveLength(0)
    expect(await stored(report)).toMatchObject({
      version: 2, data: { [linkedAmount]: 30, [linkedConfirmed]: 3, [twiceUnits]: 6, [note]: 'retained' },
    })
    expect((await stored(source)).version).toBe(2)
  }, 60_000)

  test('接手时关联行被独占，先保留编辑，协作文档换新后仍能补齐', async () => {
    const source = await createOrder()
    const report = await createReport(source)
    const jobs = async () => (await q(
      'SELECT protected_record_id FROM meta_patch_formula_repairs WHERE record_id = $1', [report],
    )).rows
    await interrupt('single', [source], 'after-commit')
    const [first] = await pendingEdits([source])
    await poolManager.get().transaction(async ({ query }) => {
      await query('SELECT id FROM meta_records WHERE id = $1 FOR UPDATE', [report])
      await q('UPDATE meta_patch_formula_edits SET due_at = now() WHERE record_id = $1', [source])
      const stop = startPatchFormulaRecovery()
      await stop()
      await vi.waitFor(async () => expect((await jobs()).length).toBeGreaterThan(0), { timeout: 10_000 })
      expect((await jobs()).every(row => row.protected_record_id === null)).toBe(true)
      // A writer holding FOR UPDATE can retire its old Yjs document before
      // committing. None of the interim field tickets may follow that owner.
      await query(`UPDATE meta_records SET data = data || $2::jsonb, version = version + 1, yjs_incarnation = DEFAULT
        WHERE id = $1`, [report, { [note]: 'kept' }])
    })
    await drainPatchFormulaRepairs()
    expect(await jobs()).toHaveLength(0)
    const held = await pendingEdits([source])
    expect(held).toHaveLength(1)
    expect(held[0].ticket).not.toBe(first.ticket)
    expect((await stored(report)).data).toMatchObject({ [note]: 'kept', [linkedConfirmed]: 2 })
    await resumeEdits([source])
    expect(await pendingEdits([source])).toHaveLength(0)
    expect(await stored(report)).toMatchObject({
      version: 2, data: { [note]: 'kept', [linkedConfirmed]: 3, [linkedAmount]: 30, [twiceUnits]: 6, [twice]: 60 },
    })
    expect(await stored(source)).toMatchObject({ version: 2, data: { [qty]: 3, [total]: 30 } })
  }, 60_000)

  test.each(['grid', 'partial'] as const)('%s 来源公式首次计算异常时保留恢复记录并继续计算直接汇总', async path => {
    const source = await createOrder()
    const report = await createReport(source)
    const ids = [source, report]
    const revisions = async () => (await q('SELECT id FROM meta_record_revisions WHERE record_id = ANY($1::text[])', [ids])).rows.length
    const before = await revisions()
    const calculate = vi.spyOn(MultitableFormulaEngine.prototype, 'recalculateRecordFromData')
    try {
      calculate.mockRejectedValueOnce(new Error('synthetic source failure'))
      await edit(path, source, 1, 3)
      const [first] = await pendingEdits(ids)
      expect(first?.record_id).toBe(source)
      expect(await stored(source)).toMatchObject({ version: 2, data: { [qty]: 3, [total]: 20 } })
      expect(await stored(report)).toMatchObject({
        version: 1, data: { [linkedConfirmed]: 3, [twiceUnits]: 6, [linkedAmount]: 20, [twice]: 40 },
      })
      calculate.mockRejectedValueOnce(new Error('synthetic recovery failure'))
      await resumeEdits(ids)
      const [retry] = await pendingEdits(ids)
      expect(retry.record_id).toBe(source)
      expect(retry.ticket).not.toBe(first.ticket)
    } finally {
      calculate.mockRestore()
    }
    await resumeEdits(ids)
    expect(await pendingEdits(ids)).toHaveLength(0)
    expect(await stored(source)).toMatchObject({ version: 2, data: { [qty]: 3, [total]: 30 } })
    expect(await stored(report)).toMatchObject({
      version: 1, data: { [linkedConfirmed]: 3, [twiceUnits]: 6, [linkedAmount]: 30, [twice]: 60 },
    })
    expect(await revisions()).toBe(before + 1)
  })

  test('恢复表短暂被独占时等待后正常提交，避免瞬时维护锁拒绝普通编辑', async () => {
    const source = await createOrder()
    const report = await createReport(source)
    let response!: Promise<number>
    await poolManager.get().transaction(async ({ query }) => {
      await query('LOCK TABLE meta_patch_formula_edits IN ACCESS EXCLUSIVE MODE')
      response = api().patch('/api/multitable/records/' + source)
        .send({ sheetId: orders, expectedVersion: 1, data: { [qty]: 3 } })
        .timeout(5_000).then(res => res.status)
      // Release as soon as the writer is actually blocked on our table lock.
      await vi.waitFor(async () => {
        const waiting = await query(`SELECT 1 FROM pg_locks WHERE relation = 'meta_patch_formula_edits'::regclass
          AND mode = 'RowExclusiveLock' AND NOT granted AND pg_backend_pid() = ANY(pg_blocking_pids(pid))`)
        expect(waiting.rows).toHaveLength(1)
      }, { interval: 5, timeout: 3_000 })
    })
    expect(await response).toBe(200)
    expect(await pendingEdits([source])).toHaveLength(0)
    expect(await stored(source)).toMatchObject({ version: 2, data: { [qty]: 3, [total]: 30 } })
    expect(await stored(report)).toMatchObject({ version: 1, data: { [linkedConfirmed]: 3, [linkedAmount]: 30 } })
  })

  test('编辑进程在放锁前退出，另一进程接手单条、网格和部分成功的来源及汇总', async () => {
    const sources = [await createOrder(), await createOrder(), await createOrder()]
    const reports = await Promise.all(sources.map(source => createReport(source)))
    const all = [...sources, ...reports]
    const pending = () => q('SELECT * FROM meta_patch_formula_repairs WHERE record_id = ANY($1::text[])', [all])
    const revisions = async () => (await q(
      'SELECT record_id FROM meta_record_revisions WHERE record_id = ANY($1::text[])', [all],
    )).rows.length
    const before = await revisions()
    await poolManager.get().transaction(async ({ query }) => {
      await query('SELECT id FROM meta_fields WHERE id = ANY($1::text[]) ORDER BY id FOR NO KEY UPDATE',
        [[total, linkedConfirmed, twiceUnits]])
      const child = fork(join(__dirname, '../utils/multitable-patch-exit-worker.ts'), [], {
        execArgv: ['--require', createRequire(__filename).resolve('tsx/cjs')],
        stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
      })
      const exited = once(child, 'exit')
      child.send({ actor: id('user'), sheetId: orders, fieldId: qty, records: sources })
      expect(await exited).toEqual([0, null])
      const rows = (await pending()).rows
      for (const recordId of sources) {
        expect(rows).toContainEqual(expect.objectContaining({ record_id: recordId, field_id: total }))
        expect((await stored(recordId)).data[total]).toBe(20)
      }
      for (const recordId of reports) {
        expect(rows).toContainEqual(expect.objectContaining({ record_id: recordId, field_id: linkedConfirmed }))
        expect((await stored(recordId)).data).toMatchObject({ [linkedConfirmed]: 2, [linkedAmount]: 20 })
      }
      expect(JSON.stringify(rows)).not.toMatch(/RELSUMIF|multitable:write|expression|password_hash/)
    })

    // Advance only the abandoned tickets. A second replica must not take a
    // generation another worker just claimed. No call to the edit/save routes.
    await q('UPDATE meta_patch_formula_repairs SET due_at = now() WHERE record_id = ANY($1::text[])', [all])
    const stops = [startPatchFormulaRecovery(), startPatchFormulaRecovery()]
    await Promise.all(stops.map(stop => stop()))
    await drainPatchFormulaRepairs()
    expect((await pending()).rows).toHaveLength(0)
    for (const [i, source] of sources.entries()) {
      const value = 3 + i
      expect(await stored(source)).toMatchObject({ version: 2, data: { [qty]: value, [total]: value * 10 } })
      expect(await stored(reports[i])).toMatchObject({
        version: 1,
        data: { [linkedConfirmed]: value, [linkedAmount]: value * 10, [twice]: value * 20, [twiceUnits]: value * 2 },
      })
    }
    expect(await revisions()).toBe(before + 3)
  })

  test.each(['single', 'grid', 'partial'] as const)('%s 更新后，关联表的汇总和依赖公式同时正确', async (path) => {
    const source = await createOrder()
    const report = await createReport(source)
    expect((await viewRow(summary, report)).data).toMatchObject({
      [sum]: 20, [twice]: 40, [units]: 2, [twiceUnits]: 4,
    })

    await edit(path, source, 1, 3)
    expect((await viewRow(orders, source)).data[total]).toBe(30)
    const row = await viewRow(summary, report)
    expect(row.data[units]).toBe(3)
    expect(row.data[twiceUnits]).toBe(6)
    expect(row.data[sum]).toBe(30)
    expect(row.data[twice]).toBe(60)
    // The price did not change. The newly materialized amount is the filter input.
    expect(row.data[atThirty]).toBe(10)
    expect(row.data[twiceAtThirty]).toBe(20)
    // A directly linked formula may read the new amount as either input.
    expect(row.data[linkedAmount]).toBe(30)
    expect(row.data[linkedPriceAtThirty]).toBe(10)
  })

  test('新建关联记录后首次打开即显示已确认数量，追加关联时继续更新', async () => {
    const first = await createOrder()
    const second = await createOrder()
    const report = await createReport(first)
    expect((await viewRow(summary, report)).data).toMatchObject({ [linkedConfirmed]: 2, [confirmed]: 2 })
    await api().post('/api/multitable/patch').send({
      sheetId: summary,
      changes: [{ recordId: report, fieldId: link, value: [first, second], expectedVersion: 1 }],
    }).expect(200)
    expect((await viewRow(summary, report)).data).toMatchObject({ [linkedConfirmed]: 4, [confirmed]: 4 })
  })

  test.each(['single', 'grid'] as const)('%s 只改确认状态时，按状态筛选的汇总和依赖公式同时正确', async (path) => {
    const first = await createOrder('confirmed')
    const second = await createOrder('pending')
    const report = await createReport(first, second)
    expect((await viewRow(summary, report)).data).toMatchObject({
      [units]: 4, [confirmed]: 2, [twiceConfirmed]: 4,
    })
    await edit(path, second, 1, 'confirmed', status)
    const row = await viewRow(summary, report)
    expect(row.data[units]).toBe(4)
    expect(row.data[confirmed]).toBe(4)
    expect(row.data[twiceConfirmed]).toBe(8)
    await edit(path, second, 2, 'pending', status)
    expect((await viewRow(summary, report)).data).toMatchObject({
      [units]: 4, [confirmed]: 2, [twiceConfirmed]: 4,
    })
  })

  test.each(['single', 'grid'] as const)('%s 对照，旧版本提交应被拒绝', async (path) => {
    const source = await createOrder()
    await edit(path, source, 1, 7)
    await edit(path, source, 1, 3, qty, 409)
    const row = await viewRow(orders, source)
    expect(row.version).toBe(2)
    expect(row.data).toMatchObject({ [qty]: 7, [total]: 70 })
    expect(await pendingEdits([source])).toHaveLength(0)
  })

  test('一次粘贴修改两行的不同字段，只重算各自受影响的公式', async () => {
    const a = await createOrder()
    const b = await createOrder('pending')
    const onlyA = await createReport(a)
    const onlyB = await createReport(b)
    const both = await createReport(a, b)
    const evaluate = vi.spyOn(MultitableFormulaEngine.prototype, 'evaluateField')
    try {
      const response = await api().post('/api/multitable/patch').send({
        sheetId: orders,
        changes: [
          { recordId: a, fieldId: qty, value: 3, expectedVersion: 1 },
          { recordId: b, fieldId: status, value: 'confirmed', expectedVersion: 1 },
        ],
      }).expect(200)
      const calls = evaluate.mock.calls.map(([expression]) => expression)
      expect(calls.filter(expr => expr === formula)).toHaveLength(1)
      expect(calls.filter(expr => expr === '={' + units + '}*2')).toHaveLength(2)
      expect(calls.filter(expr => expr === '={' + sum + '}*2')).toHaveLength(2)
      expect(calls.filter(expr => expr === '={' + confirmed + '}*2')).toHaveLength(3)
      expect(response.body.data.records).toEqual([{ recordId: a, data: { [total]: 30 } }])
      expect(response.body.data.relatedRecords).toEqual(expect.arrayContaining([
        { sheetId: summary, recordId: onlyA, data: expect.objectContaining({ [twice]: 60, [twiceUnits]: 6 }) },
        { sheetId: summary, recordId: onlyB, data: expect.objectContaining({ [twiceConfirmed]: 4 }) },
        { sheetId: summary, recordId: both, data: expect.objectContaining({ [twice]: 100, [twiceConfirmed]: 10 }) },
      ]))
    } finally {
      evaluate.mockRestore()
    }
    expect((await viewRow(summary, both)).data).toMatchObject({ [sum]: 50, [twice]: 100, [twiceConfirmed]: 10 })
  })

  test('部分成功时，只传播提交成功的订单', async () => {
    const ok = await createOrder()
    const conflict = await createOrder()
    const report = await createReport(ok, conflict)
    await edit('single', conflict, 1, 4)
    const response = await api().post('/api/multitable/patch').send({
      sheetId: orders, partialSuccess: true,
      changes: [
        { recordId: ok, fieldId: qty, value: 3, expectedVersion: 1 },
        { recordId: conflict, fieldId: qty, value: 9, expectedVersion: 1 },
      ],
    }).expect(200)
    expect(response.body.data.updated).toMatchObject([{ recordId: ok, version: 2 }])
    expect(response.body.data.failed).toMatchObject([{ recordId: conflict, code: 'VERSION_CONFLICT', serverVersion: 2 }])
    expect(await viewRow(orders, conflict)).toMatchObject({ version: 2, data: { [qty]: 4, [total]: 40 } })
    expect((await viewRow(summary, report)).data).toMatchObject({ [sum]: 70, [twice]: 140, [twiceConfirmed]: 14 })
  })

  test('同批次改链接和备注，按各行链接重算汇总公式', async () => {
    const original = await createOrder()
    const replacement = await createOrder()
    await edit('grid', replacement, 1, 5)
    const changed = await createReport(original)
    const unchanged = await createReport(original)
    expect((await viewRow(summary, changed)).data[twice]).toBe(40)
    const res = await api().post('/api/multitable/patch').send({
      sheetId: summary,
      changes: [
        { recordId: changed, fieldId: link, value: [replacement], expectedVersion: 1 },
        { recordId: unchanged, fieldId: note, value: 'new note', expectedVersion: 1 },
      ],
    }).expect(200)
    const echo = res.body.data.records.find((row: { recordId: string }) => row.recordId === changed)
    expect(echo.data).toMatchObject({ [twice]: 100, [twiceConfirmed]: 10 })
    expect((await viewRow(summary, changed)).data).toMatchObject({ [twice]: 100, [twiceConfirmed]: 10 })
    expect((await viewRow(summary, unchanged)).data).toMatchObject({ [note]: 'new note', [twice]: 40 })
  })

  async function overlap(
    expression: string, value: number, start: () => Promise<void>, whileHeld: () => Promise<void>,
  ) {
    const entered = deferred()
    const resume = deferred()
    const engine = MultitableFormulaEngine.prototype
    const evaluate = engine.evaluateField
    let held = false
    const spy = vi.spyOn(engine, 'evaluateField').mockImplementation(async function (this: MultitableFormulaEngine, ...args) {
      const result = await evaluate.call(this, ...args)
      if (!held && args[0] === expression && result === value) {
        held = true
        entered.resolve()
        await resume.promise
      }
      return result
    })
    const first = start()
    try {
      await Promise.race([entered.promise, first.then(() => { throw new Error('未命中第一次计算，请核对重算入口') })])
      await whileHeld()
    } finally {
      resume.resolve()
      try { await first } finally { spy.mockRestore() }
    }
  }

  test.each(['single', 'grid'] as const)('%s 较早的计算晚完成时，保留最新金额', async (path) => {
    const source = await createOrder()
    const publish = vi.spyOn(realtime, 'publishMultitableSheetRealtime')
    try {
      await overlap(formula, 30, () => edit(path, source, 1, 3), async () => {
        const interim = await viewRow(orders, source)
        expect(interim.version).toBe(2)
        await edit(path, source, interim.version, 7)
        expect((await viewRow(orders, source)).data[total]).toBe(70)
      })
      const patches = publish.mock.calls.flatMap(([event]) => event.recordPatches ?? [])
        .filter(patch => patch.recordId === source)
      // The late request may refresh v3, but must not publish v3's amount as a v2 value.
      expect(patches.find(patch => patch.version === 2)?.patch).toEqual({ [qty]: 3 })
      expect(patches.find(patch => patch.version === 3)?.patch).toEqual({ [qty]: 7, [total]: 70 })
    } finally {
      publish.mockRestore()
    }
    const final = await viewRow(orders, source)
    expect(final.version).toBe(3)
    expect(final.data[qty]).toBe(7)
    expect(final.data[total]).toBe(70)
  })

  test.each(['single', 'grid'] as const)('%s 后一次编辑无关字段时，前一次计算仍能按最新输入完成', async path => {
    const source = await createOrder()
    const report = await createReport(source)
    await overlap(formula, 30, () => edit(path, source, 1, 3), () => edit(path, source, 2, 'pending', status))
    expect(await viewRow(orders, source)).toMatchObject({
      version: 3, data: { [qty]: 3, [status]: 'pending', [total]: 30 },
    })
    expect((await viewRow(summary, report)).data).toMatchObject({ [sum]: 30, [twice]: 60 })
  })

  test.each(['single', 'grid'] as const)('%s 两笔订单同时影响同一汇总行，迟到的计算不能覆盖新结果', async path => {
    const first = await createOrder()
    const second = await createOrder()
    const report = await createReport(first, second)
    const expected = { version: 1, data: { [sum]: 100, [twice]: 200, [units]: 10, [twiceUnits]: 20 } }
    await overlap('={' + sum + '}*2', 100, () => edit(path, first, 1, 3), async () => {
      await edit(path, second, 1, 7)
      expect(await viewRow(summary, report)).toMatchObject(expected)
    })
    expect(await viewRow(summary, report)).toMatchObject(expected)
  })

  test('汇总重算已读完输入时，第三笔订单的修改仍能传到汇总行', async () => {
    const [a, b, c] = await Promise.all([createOrder(), createOrder(), createOrder()])
    const report = await createReport(a, b, c)
    const engine = MultitableFormulaEngine.prototype
    const calculate = engine.recalculateRecordFromData
    let secondDone = false
    let third: Promise<void> | undefined
    let thirdDone = false
    const spy = vi.spyOn(engine, 'recalculateRecordFromData').mockImplementation(async function (this: MultitableFormulaEngine, ...args) {
      // The first edit is retrying with quantities 3 + 7 + 2. Hold its already
      // hydrated calculation until the third edit finishes or queues behind it.
      if (args[2] === report && secondDone && !third && args[5]?.has(twiceUnits)) {
        const tx = await args[0]('SELECT pg_backend_pid() AS pid')
        const pid = (tx.rows[0] as { pid: number }).pid
        third = edit('partial', c, 1, 5).finally(() => { thirdDone = true })
        void third.catch(() => undefined)
        const deadline = Date.now() + 3_000
        while (!thirdDone && Date.now() < deadline) {
          const waiting = await q('SELECT 1 FROM pg_stat_activity WHERE $1::integer = ANY(pg_blocking_pids(pid))', [pid])
          if (waiting.rows.length) break
          await delay(10)
        }
      }
      return calculate.call(this, ...args)
    })
    try {
      await overlap('={' + sum + '}*2', 140, () => edit('grid', a, 1, 3), async () => {
        await edit('single', b, 1, 7)
        secondDone = true
      })
    } finally {
      spy.mockRestore()
      await third
    }
    expect(third).toBeDefined()
    expect(await viewRow(summary, report)).toMatchObject({
      version: 1, data: { [sum]: 150, [twice]: 300, [units]: 15, [twiceUnits]: 30, [twiceConfirmed]: 30 },
    })
  })

  test.each(['released', 'held'] as const)('目标行锁 %s 时，仅补算冲突行，不发出未写入的值', async mode => {
    const busy = await createOrder()
    const free = await createOrder()
    const report = await createReport(busy)
    const engine = MultitableFormulaEngine.prototype
    const calculate = engine.recalculateRecordFromData
    const ready = deferred()
    const release = deferred()
    let holder: Promise<void> | undefined
    let attempts = 0
    let lockedDuringRetry = false
    const spy = vi.spyOn(engine, 'recalculateRecordFromData').mockImplementation(async function (this: MultitableFormulaEngine, ...args) {
      if (args[2] !== busy) return calculate.call(this, ...args)
      attempts++
      if (attempts > 1) {
        const probe = await q('SELECT id FROM meta_records WHERE id = $1 FOR NO KEY UPDATE SKIP LOCKED', [busy])
        lockedDuringRetry = probe.rows.length === 0
        return calculate.call(this, ...args)
      }
      // A different connection keeps the lock for the first merge or the entire request.
      holder = poolManager.get().transaction(async ({ query }) => {
        await query('SELECT id FROM meta_records WHERE id = $1 FOR NO KEY UPDATE', [busy])
        ready.resolve()
        await release.promise
      })
      await Promise.race([ready.promise, holder])
      const first = await calculate.call(this, ...args)
      if (mode === 'released') {
        release.resolve()
        await holder
      }
      return first
    })
    try {
      const res = await api().post('/api/multitable/patch').send({
        sheetId: orders,
        changes: [busy, free].map(recordId => ({ recordId, fieldId: qty, value: 3, expectedVersion: 1 })),
      }).timeout({ deadline: 8_000 }).expect(200)
      expect(attempts).toBe(mode === 'released' ? 2 : 1)
      if (mode === 'released') expect(lockedDuringRetry).toBe(true)
      expect(spy.mock.calls.filter(args => args[2] === free)).toHaveLength(1)
      expect(res.body.data.updated).toHaveLength(2)
      const echoed = res.body.data.records.map((r: { recordId: string }) => r.recordId).sort()
      expect(echoed).toEqual(mode === 'released' ? [busy, free].sort() : [free])
      if (mode === 'held') {
        expect((await stored(busy)).data[total]).toBe(20)
        expect((await stored(report)).data).toMatchObject({ [twice]: 40, [twiceUnits]: 6, [linkedAmount]: 20 })
      }
    } finally {
      release.resolve()
      spy.mockRestore()
      await holder
    }
    await vi.waitFor(async () => {
      expect(await stored(busy)).toMatchObject({ version: 2, data: { [qty]: 3, [total]: 30 } })
      expect(await stored(report)).toMatchObject({
        version: 1, data: { [twice]: 60, [twiceAtThirty]: 20, [linkedAmount]: 30, [linkedPriceAtThirty]: 10 },
      })
    }, { timeout: 5_000 })
    expect(await viewRow(orders, busy)).toMatchObject({ version: 2, data: { [qty]: 3, [total]: 30 } })
    expect(await viewRow(orders, free)).toMatchObject({ version: 2, data: { [qty]: 3, [total]: 30 } })
    if (mode === 'held') {
      await edit('grid', busy, 2, 4)
      expect(await viewRow(orders, busy)).toMatchObject({ version: 3, data: { [qty]: 4, [total]: 40 } })
    }
  })

  test.each(['single', 'grid', 'partial'] as const)('%s 汇总行解锁后用最新两笔订单补齐全部公式，并通知编辑者刷新', async path => {
    const first = await createOrder()
    const second = await createOrder()
    const busy = await createReport(first, second)
    const free = await createReport(first)
    const publish = vi.spyOn(realtime, 'publishMultitableSheetRealtime')
    try {
      await poolManager.get().transaction(async ({ query }) => {
        await query('SELECT id FROM meta_records WHERE id = $1 FOR NO KEY UPDATE', [busy])
        await edit(path, first, 1, 3)
        await edit(path, second, 1, 7)
        expect((await stored(busy)).data).toMatchObject({ [twiceUnits]: 8, [twice]: 80, [linkedConfirmed]: 4 })
        expect((await stored(free)).data).toMatchObject({ [twiceUnits]: 6, [twice]: 60, [linkedConfirmed]: 3 })
        publish.mockClear()
      })
      await vi.waitFor(async () => {
        expect(await stored(busy)).toMatchObject({
          version: 1, data: {
            [twiceUnits]: 20, [twice]: 200, [twiceConfirmed]: 20,
            [linkedConfirmed]: 10, [linkedAmount]: 100, [linkedPriceAtThirty]: 10,
          },
        })
        const notifications = publish.mock.calls.map(([event]) => event)
          .filter(event => event.spreadsheetId === summary && event.recordIds?.includes(busy))
        expect(notifications.flatMap(event => event.fieldIds ?? [])).toEqual(expect.arrayContaining([twice, twiceUnits, linkedConfirmed]))
        for (const event of notifications) {
          expect(event.actorId).toBeUndefined()
          expect(event.recordPatches).toBeUndefined()
          expect(event.recordIds).toEqual([busy])
        }
      }, { timeout: 5_000 })
      const result = await viewRow(summary, busy)
      expect(result.data).toMatchObject({ [sum]: 100, [twice]: 200, [units]: 10, [linkedConfirmed]: 10 })
    } finally {
      publish.mockRestore()
    }
  })

  test.each(['row', 'field'] as const)('%s 解锁后按最新关联与编辑者可见范围补算，不持久化残缺汇总', async lock => {
    const original = await createOrder()
    const replacement = await createOrder()
    await edit('single', replacement, 1, 7)
    const report = await createReport(original)
    try {
      await poolManager.get().transaction(async ({ query }) => {
        if (lock === 'row') await query('SELECT id FROM meta_records WHERE id = $1 FOR UPDATE', [report])
        else await query('SELECT id FROM meta_fields WHERE id = $1 FOR NO KEY UPDATE', [link])
        await edit('partial', original, 1, 3)
        expect((await stored(report)).data).toMatchObject({ [twice]: 40, [linkedConfirmed]: 2 })
        await query('UPDATE meta_records SET data = data || $2::jsonb, version = version + 1 WHERE id = $1', [
          report, { [link]: [replacement] },
        ])
        await query('DELETE FROM meta_links WHERE record_id = $1', [report])
        await query('INSERT INTO meta_links (id, field_id, record_id, foreign_record_id) VALUES ($1,$2,$3,$4)',
          [randomUUID(), link, report, replacement])
        await query(`INSERT INTO field_permissions (sheet_id, field_id, subject_type, subject_id, visible, read_only)
          VALUES ($1,$2,'user',$3,false,false)`, [orders, status, id('user')])
      })
      await vi.waitFor(async () => {
        const row = await stored(report)
        expect(row).toMatchObject({
          version: 2,
          data: {
            [link]: [replacement], [twice]: 140, [twiceUnits]: 14,
            [twiceConfirmed]: 4, [linkedConfirmed]: 2, [linkedAmount]: 20,
          },
        })
        for (const field of [sum, units, confirmed]) expect(row.data).not.toHaveProperty(field)
      }, { timeout: 5_000 })
    } finally {
      await q('DELETE FROM field_permissions WHERE sheet_id = $1 AND field_id = $2 AND subject_id = $3',
        [orders, status, id('user')])
    }
  })

  test('订单金额的汇总字段被锁定时，数量汇总和其他计算组仍然立即更新', async () => {
    const source = await createOrder()
    const report = await createReport(source)
    await poolManager.get().transaction(async ({ query }) => {
      await query('SELECT id FROM meta_fields WHERE id = $1 FOR NO KEY UPDATE', [linkedAmount])
      await edit('grid', source, 1, 3)
      expect((await stored(report)).data).toMatchObject({
        [linkedConfirmed]: 3, [linkedAmount]: 20, [twice]: 60, [twiceUnits]: 6,
      })
    })
    await vi.waitFor(async () => {
      expect((await stored(report)).data).toMatchObject({
        [linkedConfirmed]: 3, [linkedAmount]: 30, [linkedPriceAtThirty]: 10,
      })
    }, { timeout: 5_000 })
  })

  test('补算区分字段锁、行锁和已不存在的输入，只有字段锁可以合并等待', async () => {
    const report = await createReport(await createOrder())
    const compute = vi.fn(async () => [])
    const attempt = () => retryDeferredPatchRead(summary, report, [{
      field: { id: linkedConfirmed, name: linkedConfirmed, type: 'formula', property: {} },
      inputIds: [id('removed'), link, linkedConfirmed],
    }], compute)
    await poolManager.get().transaction(async ({ query }) => {
      await query('SELECT id FROM meta_fields WHERE id = $1 FOR NO KEY UPDATE', [link])
      expect(await attempt()).toEqual({ busyFieldId: link })
      await query('SELECT id FROM meta_records WHERE id = $1 FOR NO KEY UPDATE', [report])
      expect(await attempt()).toBeNull()
    })
    expect(compute).not.toHaveBeenCalled()
    // The missing definition must reach the normal schema checks instead of
    // leaving this record waiting for a lock that will never exist.
    expect(await attempt()).toEqual([])
    expect(compute).toHaveBeenCalledOnce()
  })

  test('汇总行需重读且一个字段仍上锁时，先提交其他计算组，只登记受阻字段', async () => {
    const source = await createOrder()
    const report = await createReport(source)
    const pending = async () => (await q('SELECT field_id FROM meta_patch_formula_repairs WHERE record_id = $1', [report])).rows
    await poolManager.get().transaction(async ({ query }) => {
      await query('SELECT id FROM meta_fields WHERE id = $1 FOR NO KEY UPDATE', [linkedConfirmed])
      // A separate committed merge changes xmin after the report was read.
      // The synchronous retry now owns the record, but not the busy field.
      await overlap('={' + units + '}*2', 6, () => edit('grid', source, 1, 3), async () => {
        await q('UPDATE meta_records SET data = data || $2::jsonb WHERE id = $1', [report, { [note]: 'concurrent' }])
      })
      expect(await stored(report)).toMatchObject({
        version: 1, data: {
          [note]: 'concurrent', [linkedConfirmed]: 2, [linkedAmount]: 30, [twice]: 60, [twiceUnits]: 6,
        },
      })
      expect(await pending()).toEqual([{ field_id: linkedConfirmed }])
    })
    await drainPatchFormulaRepairs()
    expect(await pending()).toHaveLength(0)
    expect(await stored(report)).toMatchObject({
      version: 1, data: { [note]: 'concurrent', [linkedConfirmed]: 3, [linkedAmount]: 30, [twice]: 60, [twiceUnits]: 6 },
    })
  })

  test('排队期间被替换的关联公式保持新结果，其他目标照常补算', async () => {
    const source = await createOrder()
    const report = await createReport(source)
    const original = (await q('SELECT property FROM meta_fields WHERE id = $1', [linkedAmount])).rows[0].property
    try {
      await poolManager.get().transaction(async ({ query }) => {
        await query('SELECT id FROM meta_records WHERE id = $1 FOR NO KEY UPDATE', [report])
        await edit('single', source, 1, 3)
        await query('UPDATE meta_fields SET property = $2::jsonb WHERE id = $1', [linkedAmount, { expression: '=777' }])
        await query('UPDATE meta_records SET data = data || $2::jsonb WHERE id = $1', [report, { [linkedAmount]: 777 }])
      })
      await vi.waitFor(async () => {
        expect((await stored(report)).data).toMatchObject({
          [twice]: 60, [linkedConfirmed]: 3, [linkedAmount]: 777, [linkedPriceAtThirty]: 10,
        })
      }, { timeout: 5_000 })
    } finally {
      await q('UPDATE meta_fields SET property = $2::jsonb WHERE id = $1', [linkedAmount, original])
    }
  })

  test('网格求值期间字段定义变化，过期金额不回写也不传播，直接汇总照常更新', async () => {
    const source = await createOrder()
    const report = await createReport(source)
    const publish = vi.spyOn(realtime, 'publishMultitableSheetRealtime')
    try {
      await overlap(formula, 30, () => edit('grid', source, 1, 3), async () => {
        await q('UPDATE meta_fields SET name = $1 WHERE id = $2', ['renamed', total])
      })
      const events = publish.mock.calls.map(([event]) => event)
      expect(events.find(event => event.spreadsheetId === orders)?.recordPatches?.[0].patch).toEqual({ [qty]: 3 })
      expect(events.find(event => event.spreadsheetId === summary)?.fieldIds).not.toContain(sum)
    } finally {
      publish.mockRestore()
      await q('UPDATE meta_fields SET name = id WHERE id = $1', [total])
    }
    expect((await viewRow(orders, source)).data).toMatchObject({ [qty]: 3, [total]: 20 })
    expect((await viewRow(summary, report)).data).toMatchObject({ [twiceUnits]: 6, [twice]: 40 })
  })

  test('网格编辑者看不到筛选字段时，不能用残缺输入覆盖共享公式', async () => {
    const source = await createOrder()
    const report = await createReport(source)
    await q(`INSERT INTO field_permissions (sheet_id, field_id, subject_type, subject_id, visible, read_only)
      VALUES ($1, $2, 'user', $3, false, false)`, [orders, status, id('user')])
    try {
      const res = await api().post('/api/multitable/patch').send({
        sheetId: orders, changes: [{ recordId: source, fieldId: qty, value: 3, expectedVersion: 1 }],
      }).expect(200)
      const echo = res.body.data.relatedRecords[0].data
      expect(echo[twiceUnits]).toBe(6)
      expect(echo).not.toHaveProperty(twiceConfirmed)
      const stored = await q('SELECT data FROM meta_records WHERE sheet_id = $1 AND id = $2', [summary, report])
      expect(stored.rows[0].data).toMatchObject({ [twiceUnits]: 6, [twiceConfirmed]: 4 })
    } finally {
      await q('DELETE FROM field_permissions WHERE sheet_id = $1 AND field_id = $2 AND subject_id = $3',
        [orders, status, id('user')])
    }
  })
}
