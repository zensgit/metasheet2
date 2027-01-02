'use strict'

const assert = require('node:assert/strict')
const { test } = require('node:test')
const { createStockPreparationAuditStore } = require('../lib/stock-preparation-audit-store.cjs')
const { sheetWriteScopeKey } = require('../lib/stock-preparation-project-write-lock.cjs')
const { lockProjectActivity, withProjectDeleteActivity } = require('../lib/stock-preparation-project-delete-activity.cjs')

// The Pg acceptance fixture runs the real collectors. These tests isolate the transaction and
// exercise its binding, error consumption, revalidation and audit with deterministic planner rows.
function loadService() {
  const stubs = new Map()
  for (const [part, key] of [['sheets', 'Sheets'], ['business', 'Business'], ['runtime', 'Runtime']]) {
    const path = require.resolve(`../lib/stock-preparation-project-delete-${part}.cjs`)
    stubs.set(path, require.cache[path])
    require.cache[path] = { exports: {
      [`plan${key}`]: async tx => {
        const [row] = await tx.query('plan ' + part)
        return { identityPresent: !!row, selected: new Map(), fingerprint: row?.fingerprint || 'empty', tables: [], counts: { [part]: row ? 1 : 0 } }
      },
      [`delete${key}`]: async tx => tx.query('delete ' + part),
      discoverProjectDeleteSheetScope: async () => ['scoped-sheet'], businessDeleteFenceKeys: () => [], runtimeFenceKeys: () => [],
      existsProjectRoot: async (tx, _scope, { sharedRecreated }) => sharedRecreated || (await tx.query('plan sheets')).length > 0,
    } }
  }
  try { return require('../lib/stock-preparation-project-delete.cjs').createStockPreparationProjectDelete } finally {
    for (const [path, original] of stubs) {
      if (original) require.cache[path] = original
      else delete require.cache[path]
    }
  }
}
const createService = loadService()
const { sharedHandoffTargetId } = require('../lib/stock-preparation-project-delete.cjs')
const scope = { tenantId: 'T', projectNo: 'P', actor: 'A' }
const codes = { busy: 'STOCK_PREPARATION_PROJECT_DELETE_BUSY', stale: 'STOCK_PREPARATION_PROJECT_DELETE_STALE', challenge: 'STOCK_PREPARATION_PROJECT_DELETE_CHALLENGE_INVALID', failed: 'STOCK_PREPARATION_PROJECT_DELETE_FAILED' }

function fixture() {
  const h = { data: { sheets: 'one', business: 'two', runtime: 'three', audit: [], claims: [] }, mayDelete: true, now: Date.now(), events: [] }
  const database = {
    async transaction(run) {
      const data = structuredClone(h.data)
      const result = await run({ async query(sql, params) {
        h.events.push(sql)
        if (sql.startsWith('SET ') || sql.startsWith('SAVEPOINT ') || sql.startsWith('ROLLBACK TO SAVEPOINT ')) return []
        if (h.dbDenied) {
          assert.ok(h.events.includes('SET LOCAL row_security = off'))
          throw Object.assign(new Error('sensitive role details'), { code: '42501' })
        }
        if (sql.startsWith('SELECT pg_try')) return [{ locked: !h.locked }]
        if (sql.startsWith('SELECT count(*) = 3 AS ready')) return [{ ready: !h.partialRollout }]
        if (sql.startsWith('SELECT id FROM meta_bases')) return []
        if (sql.startsWith('SELECT scope_key FROM integration_stock_prep_project_write_lock')) {
          assert.deepEqual(params, [[sheetWriteScopeKey('scoped-sheet')]])
          assert.match(sql, /ORDER BY scope_key FOR UPDATE NOWAIT$/)
          if (h.busyRow === 'lease') throw Object.assign(new Error('busy'), { code: '55P03' })
          return []
        }
        if (sql.startsWith('SELECT id FROM integration_stock_prep_project_target')) {
          assert.deepEqual(params, ['T', 'P'])
          assert.match(sql, /WHERE tenant_id = \$1 AND project_no = \$2 FOR UPDATE NOWAIT$/)
          if (h.busyRow === 'registration') throw Object.assign(new Error('busy'), { code: '55P03' })
          return []
        }
        if (sql.startsWith('SELECT public.stock_prep_project_delete_fence')) {
          assert.ok(params[0].every(k => ['stage:T:integration-core', 'registry-target:["T","P"]', 'sheet:scoped-sheet'].includes(k)))
          if (h.sqlBusy) throw Object.assign(new Error('SQL values must be hidden'), { code: '55P03' })
          return []
        }
        if (sql.startsWith('plan ')) {
          const fp = data[sql.slice(5)]
          return fp ? [{ fingerprint: fp }] : []
        }
        if (sql.startsWith('delete ')) {
          if (sql === h.failAt) throw new Error('sensitive storage message')
          delete data[sql.slice(7)]
          return []
        }
        if (sql.startsWith('INSERT INTO integration_stock_prep_project_delete_challenges')) {
          const [id, tenant, project, actor, fingerprint, code_digest, ttl] = params
          const expires_at = new Date(h.now + ttl * 1000).toISOString()
          data.claims = data.claims.filter(c => !(c.tenant === tenant && c.project === project && c.actor === actor))
          data.claims.push({ id, tenant, project, actor, fingerprint, code_digest, expires_at })
          return [{ expires_at }]
        }
        if (sql.startsWith('DELETE FROM integration_stock_prep_project_delete_challenges WHERE id IN')) return []
        if (sql.startsWith('DELETE FROM integration_stock_prep_project_delete_challenges')) {
          assert.match(sql, /WHERE id = \$1 AND tenant_id = \$2 AND project_no = \$3 AND actor = \$4 AND expires_at > clock_timestamp\(\)/)
          const [id, tenant, project, actor] = params
          const ix = data.claims.findIndex(c => c.id === id && c.tenant === tenant && c.project === project && c.actor === actor && Date.parse(c.expires_at) > h.now)
          return ix < 0 ? [] : data.claims.splice(ix, 1)
        }
        if (sql.startsWith('SELECT greatest(clock_timestamp(), max(created_at)')) return [{ delete_time: new Date(h.now).toISOString() }]
        if (sql.startsWith('INSERT INTO "integration_stock_prep_audit"')) {
          if (h.failAt === 'audit') throw new Error('sensitive audit error')
          if (h.failAt === 'suppressed_audit') return []
          data.audit.push(params)
          return [{ id: params[0] }]
        }
        if (sql.startsWith('SELECT to_regclass(')) return [{ installed: !h.preMigration }]
        if (sql.startsWith('SELECT d.id, EXISTS')) {
          const matches = data.audit.filter(r => r[1] === params[0] && r[3] === params[1])
          const deletion = matches.findLast(r => r[4] === 'project_delete' && r[6] === 'confirmed')
          return deletion ? [{ id: deletion[0], recreated: matches.some(r => r[4] === 'project_target_create'
            && r[5] === deletion[0] && r[6] === 'shared_recreated') }] : []
        }
        throw new Error('unexpected statement')
      } })
      h.data = data
      return result
    },
  }
  h.handoffTargetId = (projectNo = scope.projectNo) => sharedHandoffTargetId(database, { ...scope, projectNo })
  const auditStore = createStockPreparationAuditStore({ db: { insertOne() { assert.fail('outside transaction') }, select() {} }, idGenerator: () => 'audit-1' })
  h.service = createService({ database, auditStore, authorizeWithin: async (_tx, current) => {
    assert.equal(typeof current.actor, 'string')
    h.events.push('check live authority')
    if (!h.mayDelete || (h.revokeDuringPreparation && h.prepared)) throw Object.assign(new Error('secret'), { code: 'FORBIDDEN', status: 403 })
    return async () => { h.events.push('take sheet versions'); h.prepared = true; return {} }
  } })
  return h
}
function confirmation(preview, extra = {}) { return { ...scope, challengeId: preview.challengeId, verificationCode: preview.verificationCode, ...extra } }
const reject = (call, code, status = 409) => assert.rejects(call, error => error.code === code && error.status === status && !/secret|sensitive/.test(error.message))

test('code is bound to actor, tenant, project and latest preview; a wrong answer consumes it', async () => {
  const h = fixture()
  const p = await h.service.preview(scope)
  assert.match(p.verificationCode, /^[A-F0-9]{8}$/)
  assert.equal(Date.parse(p.expiresAt) - h.now, 300_000)
  assert.equal(h.data.claims[0].code_digest.length, 64)
  for (const change of [{ tenantId: 'other' }, { projectNo: 'other' }, { actor: 'other' }]) {
    await reject(h.service.confirm(confirmation(p, change)), codes.challenge)
    assert.equal(h.data.claims.length, 1)
  }
  const p2 = await h.service.preview(scope)
  assert.notEqual(p.challengeId, p2.challengeId)
  await reject(h.service.confirm(confirmation(p)), codes.challenge)
  await reject(h.service.confirm(confirmation(p2, { verificationCode: 'wrong' })), codes.challenge)
  await reject(h.service.confirm(confirmation(p2)), codes.challenge)
  assert.equal(h.data.claims.length, 0)
  assert.deepEqual(h.data.audit, [])
})

test('enforces DB expiry, live role, and both lock refusals before writes', async () => {
  const h = fixture()
  const p = await h.service.preview(scope)
  h.mayDelete = false
  await reject(h.service.confirm(confirmation(p)), 'FORBIDDEN', 403)
  h.mayDelete = true
  h.partialRollout = true
  await reject(h.service.confirm(confirmation(p)), 'STOCK_PREPARATION_PROJECT_DELETE_UNAVAILABLE', 503)
  await reject(h.service.preview(scope), 'STOCK_PREPARATION_PROJECT_DELETE_UNAVAILABLE', 503)
  h.partialRollout = false
  h.locked = true
  await reject(h.service.confirm(confirmation(p)), codes.busy)
  h.locked = false
  h.sqlBusy = true
  await reject(h.service.confirm(confirmation(p)), codes.busy)
  h.sqlBusy = false
  h.now = Date.parse(p.expiresAt)
  await reject(h.service.confirm(confirmation(p)), codes.challenge)
  assert.deepEqual(h.data.audit, [])
  assert.equal(h.data.sheets, 'one')
})

test('delete pins lease and registration before sheet locks and can retry a busy row', async () => {
  const h = fixture()
  const preview = await h.service.preview(scope)
  const before = structuredClone(h.data)
  for (const row of ['lease', 'registration']) {
    h.busyRow = row
    await reject(h.service.confirm(confirmation(preview)), codes.busy)
    assert.equal(h.prepared, undefined)
    assert.deepEqual(h.data, before)
  }
  h.busyRow = null
  h.events.length = 0
  await h.service.confirm(confirmation(preview))
  const lease = h.events.findIndex(sql => sql.startsWith('SELECT scope_key FROM'))
  const registration = h.events.findIndex(sql => sql.startsWith('SELECT id FROM integration_stock_prep_project_target'))
  assert.ok(lease >= 0 && lease < registration && registration < h.events.indexOf('take sheet versions'))
})

test('confirmation releases the initial authority locks and rechecks live authority between sheet and record work', async () => {
  const h = fixture()
  const preview = await h.service.preview(scope)
  const before = structuredClone(h.data)
  h.events.length = 0
  h.revokeDuringPreparation = true
  await reject(h.service.confirm(confirmation(preview)), 'FORBIDDEN', 403)
  assert.deepEqual(h.events.filter(event => event === 'check live authority' || event === 'take sheet versions' || event.includes('project_delete_initial_authority')), [
    'SAVEPOINT project_delete_initial_authority', 'check live authority',
    'ROLLBACK TO SAVEPOINT project_delete_initial_authority', 'take sheet versions', 'check live authority',
  ])
  assert.deepEqual(h.data, before)
})

test('pre-migration scheduled pulls skip private-table reads and projects with no removal marker skip the root lookup', async () => {
  const h = fixture()
  h.preMigration = true
  assert.equal(await h.service.isDeleted(scope), false)
  assert.ok(!h.events.some(sql => sql.includes('FROM integration_stock_prep_audit')))
  h.preMigration = false
  h.events.length = 0
  assert.equal(await h.service.isDeleted(scope), false)
  assert.ok(h.events.some(sql => sql.includes('FROM integration_stock_prep_audit')))
  assert.ok(!h.events.includes('plan sheets'))
})

test('restricted DB role refuses preview, confirmation and scheduled preflight when visibility or privileges are incomplete', async () => {
  const h = fixture()
  const p = await h.service.preview(scope)
  const before = structuredClone(h.data)
  h.dbDenied = true
  for (const action of [() => h.service.preview(scope), () => h.service.confirm(confirmation(p)), () => h.service.isDeleted(scope)]) {
    h.events.length = 0
    await reject(action(), 'STOCK_PREPARATION_PROJECT_DELETE_UNAVAILABLE', 503)
    assert.deepEqual(h.data, before)
  }
})

test('an equal-count content change invalidates and consumes the prior preview', async () => {
  const h = fixture()
  const p = await h.service.preview(scope)
  h.data.business = 'same count, different content'
  await reject(h.service.confirm(confirmation(p)), codes.stale)
  assert.ok(h.events.includes('ROLLBACK TO SAVEPOINT project_delete_sheet_versions'))
  h.data.business = 'two'
  await reject(h.service.confirm(confirmation(p)), codes.challenge)
  assert.deepEqual(h.data.audit, [])
})

test('mid-purge, audit failure, and a suppressed audit insert each roll back all changes; successful replay cannot write twice', async () => {
  const h = fixture()
  const p = await h.service.preview(scope)
  const before = structuredClone(h.data)
  for (const failure of ['delete business', 'audit', 'suppressed_audit']) {
    h.failAt = failure
    await reject(h.service.confirm(confirmation(p)), codes.failed, 500)
    assert.deepEqual(h.data, before)
  }
  h.failAt = null
  const counts = { sheets: 1, business: 1, runtime: 1 }
  assert.deepEqual(await h.service.confirm(confirmation(p)), { tenantId: 'T', projectNo: 'P', counts, auditId: 'audit-1' })
  assert.deepEqual(h.data.audit, [['audit-1', 'T', null, 'P', 'project_delete', p.challengeId, 'confirmed', 'A', JSON.stringify({ counts }), new Date(h.now).toISOString()]])
  assert.equal(await h.service.isDeleted(scope), true)
  h.data.sheets = 'recreated empty sheet'
  assert.equal(await h.service.isDeleted(scope), false)
  await reject(h.service.confirm(confirmation(p)), codes.challenge)
})

test('explicit shared recreation consumes the current deletion generation and survives an uncertain response', async () => {
  const h = fixture()
  delete h.data.sheets
  const deleted = '00000000-0000-4000-8000-000000000001'
  const next = '00000000-0000-4000-8000-000000000002'
  const reopen = () => h.service.recreateShared({ ...scope, deletionId: deleted })
  const state = (status, deletionId) => ({ tenantId: scope.tenantId, projectNo: scope.projectNo, status, deletionId })
  assert.deepEqual(await h.service.sharedRecreationStatus(scope), state('ready', null))
  assert.notEqual(await h.handoffTargetId(), await h.handoffTargetId('Q'))
  await reject(reopen(), 'STOCK_PREPARATION_PROJECT_RECREATE_STALE')
  h.data.audit.push([deleted, 'T', null, 'P', 'project_delete', 'first', 'confirmed', 'A'])
  assert.deepEqual(await h.service.sharedRecreationStatus(scope), state('deleted', deleted))
  assert.equal(await h.handoffTargetId(), null)
  h.locked = true
  await reject(reopen(), codes.busy)
  h.locked = false
  h.failAt = 'suppressed_audit'
  await reject(reopen(), codes.failed, 500)
  assert.equal(await h.service.isDeleted(scope), true)
  h.failAt = null
  assert.deepEqual(await reopen(), state('ready', deleted))
  assert.deepEqual(await reopen(), state('ready', deleted))
  assert.equal(h.data.audit.length, 2)
  assert.deepEqual(h.data.audit[1], ['audit-1', 'T', null, 'P', 'project_target_create', deleted, 'shared_recreated', 'A', '{}'])
  assert.equal(await h.service.isDeleted(scope), false)
  assert.equal(await h.service.wasDeleted(scope), true)
  const firstTurn = await h.handoffTargetId()
  assert.ok(firstTurn)
  assert.notEqual(firstTurn, deleted)
  assert.equal(await h.handoffTargetId(), firstTurn)
  h.data.audit.push([next, 'T', null, 'P', 'project_delete', 'second', 'confirmed', 'A'])
  assert.deepEqual(await h.service.sharedRecreationStatus(scope), state('deleted', next))
  assert.equal(await h.handoffTargetId(), null)
  await reject(reopen(), 'STOCK_PREPARATION_PROJECT_RECREATE_STALE')
  assert.equal(await h.service.isDeleted(scope), true)
  await h.service.recreateShared({ ...scope, deletionId: next })
  const nextTurn = await h.handoffTargetId()
  assert.ok(nextTurn)
  assert.notEqual(nextTurn, next)
  assert.notEqual(nextTurn, firstTurn)
  assert.equal(await h.service.isDeleted(scope), false)
})

test('activity holds shared project/tenant fallback keys across work and refuses a conflicting deletion before entering it', async () => {
  const events = []
  const tx = { query: async (sql, values) => { events.push([sql.match(/pg_(\w+)\(/)[1], ...values]); return [{ locked: true, released: true }] } }
  const database = { withConnection: async work => { events.push('checkout'); await work(tx); events.push('release') } }
  await withProjectDeleteActivity(database, scope, async () => events.push('work'))
  await withProjectDeleteActivity(database, { tenantId: 'T', projectNo: null }, async () => events.push('legacy_work'))
  await lockProjectActivity(tx, scope)
  assert.deepEqual(events, [
    'checkout', ['try_advisory_lock_shared', 6991, '["T","P"]'], 'work', ['advisory_unlock_shared', 6991, '["T","P"]'], 'release',
    'checkout', ['try_advisory_lock_shared', 6991, '["T",null]'], 'legacy_work', ['advisory_unlock_shared', 6991, '["T",null]'], 'release',
    ['try_advisory_xact_lock', 6991, '["T",null]'], ['try_advisory_xact_lock', 6991, '["T","P"]'],
  ])
  const unavailable = { withConnection: work => work({ query: async () => [{ locked: false }] }) }
  await reject(withProjectDeleteActivity(unavailable, scope, () => assert.fail('busy operation ran')), codes.busy)
})

test('an operation begun before the latest deletion is stale, even after the project is recreated', async () => {
  const { wasProjectDeletedSince } = require('../lib/stock-preparation-project-delete.cjs')
  const at = '2026-01-02T03:04:05.000Z'
  const database = ({ installed = true, deletion = { id: 'receipt', recreated: true, created_at: new Date(at) } } = {}) => ({
    transaction: work => work({ query: async sql => {
      if (sql.startsWith('SET ')) return []
      if (sql.includes('AS installed')) return [{ installed }]
      assert.ok(sql.startsWith('SELECT d.id, EXISTS'))
      return deletion ? [deletion] : []
    } }),
  })
  const since = (value, options) => wasProjectDeletedSince(database(options), { ...scope, since: value })
  assert.equal(await since('2026-01-02T03:04:04.999Z'), true)
  assert.equal(await since(at), true)
  assert.equal(await since('2026-01-02T03:04:05.001Z'), false)
  assert.equal(await since(at, { deletion: null }), false)
  assert.equal(await since(at, { installed: false }), false)
  for (const invalid of [undefined, null, 'not a date']) await assert.rejects(since(invalid), { status: 422 })
  await assert.rejects(since(at, { deletion: { id: 'receipt' } }), { code: codes.failed })
})
