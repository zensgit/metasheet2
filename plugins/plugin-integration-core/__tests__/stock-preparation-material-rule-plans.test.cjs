'use strict'

// Shared material rule plans: the pure rules (parsing, comparing, copying into a sheet), the library store, and
// applyMaterialRulePlan with the usage list's `origin`. The memory db has one FIFO lock per key and no rollback:
// what really happens when two writers meet is proven by the real-DB cases only. Synthetic values throughout.

const assert = require('node:assert/strict')
const { createHash } = require('node:crypto')
const { makeMemoryDb, PROJECT_TARGET_TABLE } = require('./support/stock-preparation-project-sheet-harness.cjs')
const { createDb } = require('../lib/db.cjs')
const { parseMaterialChangeRules, defaultMaterialChangeRules, isReservedPlanName } = require('../lib/stock-preparation-material-change-rules.cjs')
const {
  RULE_PLAN_TABLE, RULE_PLAN_LIMIT, RULE_PLAN_SAVED_LIMIT,
  isRulePlanId, parseRulePlan, planDigest, rowToRulePlan, ruleOrigin, copyPlanIntoRules,
} = require('../lib/stock-preparation-material-rule-plans.cjs')
const { RULE_PLAN_LOCK_PREFIX, createStockPreparationMaterialRulePlanStore } = require('../lib/stock-preparation-material-rule-plan-store.cjs')
const { PROJECT_TARGET_CREATE_LOCK_PREFIX, createStockPreparationProjectTargetStore } = require('../lib/stock-preparation-project-target-store.cjs')

const TENANT = 'tenant-plans'
const OTHER_TENANT = 'tenant-plans-other'
const PROJECT = 'PRJ-PLANS-1'
const CLOCK = new Date('2026-12-24T08:00:00Z')
const BUILTINS = [['std', '标准设备', 'Standard Equipment'], ['custom', '非标设备', 'custom equipment'], ['spare', '售后备件', 'AFTER-SALES SPARES']]
const uuid = n => '00000000-0000-4000-8000-' + String(n).padStart(12, '0')

const tests = []
function test(name, fn) { tests.push([name, fn]) }

const plan = (name, overrides = {}, more = {}) => ({ preset: 'custom', name, overrides, ...more })
const SHARED = plan('Shared A', { spec_changed: 'warn' }, { actions: { added: 'append' }, manual: { owner: 'keep' } })

async function refuses(promise, status, code) {
  const error = await promise.then(() => assert.fail('expected a refusal with ' + code), caught => caught)
  assert.equal(error.code, code, error.stack)
  assert.equal(error.status, status)
  // A refusal repeats nothing the caller sent and nothing that is stored.
  assert.doesNotMatch(error.message + JSON.stringify(error.details), /Shared|Synthetic|PRJ-|tenant-plans|srp_|sheet-1|planted|\d/)
  return error
}

// ── The pure rules ───────────────────────────────────────────────────────────────────────────────

test('a shared plan is parsed like a sheet’s plan but cannot carry a built-in name', () => {
  assert.deepEqual(parseRulePlan({ ...SHARED, name: '  Shared A ' }), SHARED)
  for (const [preset, ...names] of BUILTINS) {
    for (const name of names) {
      assert.equal(isReservedPlanName(' ' + name + ' '), true)
      assert.equal(parseRulePlan({ preset, name, overrides: {} }), null, name)
    }
  }
  for (const name of ['Shared A', '标准设备 2', '', null, undefined, 1, {}, ['标准设备']]) assert.equal(isReservedPlanName(name), false)
  for (const bad of [null, undefined, [], 'x', {}, { ...SHARED, id: 'x' }, { ...SHARED, preset: 'other' }, { ...SHARED, name: 'a\nb' },
    { ...SHARED, name: 'a'.repeat(33) }, { ...SHARED, overrides: { removed: 'auto' } }, { ...SHARED, actions: {} }]) assert.equal(parseRulePlan(bad), null)
})

test('the digest follows the content of a plan and not the order of its keys', () => {
  const reordered = { manual: { owner: 'keep' }, overrides: { spec_changed: 'warn', added: 'auto' }, name: 'Shared A', actions: { added: 'append' }, preset: 'custom' }
  const written = { ...SHARED, overrides: { added: 'auto', spec_changed: 'warn' } }
  assert.equal(planDigest(reordered), planDigest(written))
  // Stored next to every copy, so the form it is computed from must not drift.
  assert.equal(planDigest(written), createHash('sha256').update('{"actions":{"added":"append"},"manual":{"owner":"keep"},"name":"Shared A",'
    + '"overrides":{"added":"auto","spec_changed":"warn"},"preset":"custom"}').digest('hex'))
  const variants = [SHARED, written, { ...SHARED, name: 'shared a' }, { ...SHARED, preset: 'std' }, plan('Shared A', { spec_changed: 'warn' }),
    { ...SHARED, actions: { added: 'choose' } }, { ...SHARED, manual: { owner: 'reassign' } }]
  assert.equal(new Set(variants.map(planDigest)).size, variants.length)
})

test('the copy limit is the parser’s own', () => {
  const saved = Array.from({ length: RULE_PLAN_SAVED_LIMIT + 1 }, (_, n) => plan('Copy ' + n))
  const { active } = defaultMaterialChangeRules()
  assert.notEqual(parseMaterialChangeRules({ active, saved: saved.slice(1) }), null)
  assert.equal(parseMaterialChangeRules({ active, saved }), null)
})

test('a plan id is one exact string', () => {
  assert.equal(isRulePlanId('srp_' + uuid(1)), true)
  for (const id of ['srp_' + uuid(1) + '\n', ' srp_' + uuid(1), uuid(1), 'SRP_' + uuid(1), 'srp_x', ['srp_' + uuid(1)], null, undefined, 1]) {
    assert.equal(isRulePlanId(id), false, String(id))
  }
})

test('a library row never throws, whatever it holds', () => {
  const row = { id: 'srp_x', version: 2, status: 'active', plan: SHARED, updated_at: CLOCK, tenant_id: TENANT, created_by: 'someone' }
  assert.deepEqual(rowToRulePlan(row), { id: 'srp_x', version: 2, status: 'active', plan: SHARED, updatedAt: CLOCK.toISOString() })
  for (const bad of [null, undefined, 'x', [], { ...SHARED, extra: 1 }, { ...SHARED, name: '标准设备' }]) assert.equal(rowToRulePlan({ ...row, plan: bad }).plan, null)
  for (const at of [null, undefined, 'never', new Date(NaN), 5]) assert.equal(rowToRulePlan({ ...row, updated_at: at }).updatedAt, null)
  assert.equal(rowToRulePlan({ ...row, updated_at: '2026-12-24T08:00:00Z' }).updatedAt, CLOCK.toISOString())
})

const ID = 'srp_' + uuid(1)
const linkedTo = (copy, planId = ID) => ({ planId, digest: planDigest(copy) })
/** Apply, check that nothing passed in was touched or is shared with the answer, and return the answer. */
function copyInto(rules, { origin = null, shared = SHARED, replaceExisting = false } = {}) {
  const parsed = parseMaterialChangeRules(rules)
  assert.notEqual(parsed, null, 'the starting document is valid')
  const input = { rules: parsed, origin, planId: ID, plan: shared, replaceExisting }
  const before = structuredClone(input)
  const result = copyPlanIntoRules(input)
  assert.deepEqual(input, before)
  if (result.refusal) {
    assert.deepEqual(Object.keys(result), ['refusal'])
    return result
  }
  assert.deepEqual(Object.keys(result).sort(), ['replaced', 'rules'])
  assert.deepEqual(result.rules, parseMaterialChangeRules(result.rules), 'the answer is a document the sheet can store')
  assert.deepEqual(result.rules.active, shared)
  assert.deepEqual(result.rules.saved.filter(copy => copy.name.toLowerCase() === shared.name.toLowerCase()), [shared])
  for (const copy of [result.rules.active, ...result.rules.saved, ...Object.values(result.rules.builtinOverrides || {})]) copy.overrides.added = 'must'
  assert.deepEqual(input, before)
  return copyPlanIntoRules(input)
}
const applied = (rules, replaced = false) => ({ rules, replaced })
const DEFAULT = defaultMaterialChangeRules()
const COPY = plan('Synthetic copy', { path_changed: 'warn' })

test('copy: a new sheet gets the plan as its active plan and as a saved copy, and a second copy changes nothing', () => {
  const first = copyInto(DEFAULT)
  assert.deepEqual(first, applied({ active: SHARED, saved: [SHARED] }))
  assert.deepEqual(copyInto(first.rules, { origin: linkedTo(SHARED) }), first)
  assert.deepEqual(copyInto(first.rules), first)
  assert.deepEqual(copyInto({ active: COPY, saved: [COPY] }), applied({ active: SHARED, saved: [COPY, SHARED] }))
})

test('copy: a plan that exists only as the active one is kept in its built-in’s place', () => {
  const only = plan('Synthetic only here', { path_changed: 'warn' })
  assert.deepEqual(copyInto({ active: only, saved: [COPY] }), applied({ active: SHARED, saved: [COPY, SHARED], builtinOverrides: { custom: only } }))
  // An adjusted built-in under its own name, in either language, is such a plan too.
  for (const name of ['标准设备', 'Standard equipment']) {
    const adjusted = { preset: 'std', name, overrides: { path_changed: 'warn' } }
    assert.deepEqual(copyInto({ active: adjusted, saved: [] }).rules.builtinOverrides, { std: adjusted })
  }
  const spare = { preset: 'spare', name: 'Synthetic spare', overrides: {} }
  assert.deepEqual(copyInto({ active: only, saved: [], builtinOverrides: { spare } }).rules.builtinOverrides, { spare, custom: only })
})

test('copy: each condition that leaves the active plan out of the built-ins', () => {
  // It would then be lost, so all but the untouched built-in need the explicit choice.
  const lost = (start, rules) => {
    assert.deepEqual(copyInto(start), { refusal: 'sheet_changed' })
    assert.deepEqual(copyInto(start, { replaceExisting: true }), applied(rules, true))
  }
  // 1. It is an untouched built-in.
  for (const [preset, name] of BUILTINS) {
    assert.deepEqual(copyInto({ active: { preset, name, overrides: {} }, saved: [] }), applied({ active: SHARED, saved: [SHARED] }))
  }
  // 2. A saved copy has its name, even with other content.
  const saved = { ...COPY, name: 'SYNTHETIC COPY', overrides: {} }
  lost({ active: COPY, saved: [saved] }, { active: SHARED, saved: [saved, SHARED] })
  // 3. Its built-in's place is taken.
  const custom = plan('Synthetic renamed', { path_changed: 'warn' })
  lost({ active: COPY, saved: [], builtinOverrides: { custom } }, { active: SHARED, saved: [SHARED], builtinOverrides: { custom } })
  // 4. Another built-in has its name.
  const std = { preset: 'std', name: 'synthetic COPY', overrides: {} }
  lost({ active: COPY, saved: [], builtinOverrides: { std } }, { active: SHARED, saved: [SHARED], builtinOverrides: { std } })
  // 5. Its name belongs to another built-in.
  lost({ active: plan('标准设备', { path_changed: 'warn' }), saved: [] }, { active: SHARED, saved: [SHARED] })
})

test('copy: an active plan stored nowhere else on the sheet is replaced only on request, whatever the link says', () => {
  const edited = { ...SHARED, overrides: { path_changed: 'warn' } }
  // The saved copy equals the shared plan. The active plan has the same name and the sheet's own edits.
  const start = { active: edited, saved: [COPY, SHARED] }
  for (const origin of [null, linkedTo(SHARED), linkedTo(SHARED, 'srp_' + uuid(2))]) {
    assert.deepEqual(copyInto(start, { origin }), { refusal: 'sheet_changed' })
    assert.deepEqual(copyInto(start, { origin, replaceExisting: true }), applied({ active: SHARED, saved: [COPY, SHARED] }, true))
  }
  // The same edits, linked to that plan, while a different shared plan is applied.
  const next = plan('Shared next')
  const linked = { origin: linkedTo(SHARED, 'srp_' + uuid(2)), shared: next }
  assert.deepEqual(copyInto({ active: edited, saved: [SHARED] }, linked), { refusal: 'sheet_changed' })
  assert.deepEqual(copyInto({ active: edited, saved: [SHARED] }, { ...linked, replaceExisting: true }), applied({ active: next, saved: [SHARED, next] }, true))
  // Stored as a saved copy or as a built-in, or equal to the shared plan: nothing would be lost.
  const custom = plan('Synthetic renamed', { path_changed: 'warn' })
  assert.deepEqual(copyInto({ active: edited, saved: [edited] }, linked), applied({ active: next, saved: [edited, next] }))
  assert.deepEqual(copyInto({ active: custom, saved: [], builtinOverrides: { custom } }), applied({ active: SHARED, saved: [SHARED], builtinOverrides: { custom } }))
  assert.deepEqual(copyInto({ active: SHARED, saved: [], builtinOverrides: { custom } }), applied({ active: SHARED, saved: [SHARED], builtinOverrides: { custom } }))
})

test('copy: a built-in with the plan’s name is never overwritten, and an identical one becomes the copy', () => {
  const other = { ...SHARED, name: 'SHARED a' }
  for (const replaceExisting of [false, true]) {
    assert.deepEqual(copyInto({ active: DEFAULT.active, saved: [], builtinOverrides: { custom: other } }, { replaceExisting }), { refusal: 'builtin_clash' })
    // Also when it was only just put there because it existed nowhere else.
    assert.deepEqual(copyInto({ active: other, saved: [] }, { replaceExisting }), { refusal: 'builtin_clash' })
  }
  const spare = { preset: 'spare', name: 'Synthetic spare', overrides: {} }
  assert.deepEqual(copyInto({ active: SHARED, saved: [], builtinOverrides: { custom: SHARED, spare } }),
    applied({ active: SHARED, saved: [SHARED], builtinOverrides: { spare } }))
  const last = copyInto({ active: DEFAULT.active, saved: [], builtinOverrides: { custom: SHARED } })
  assert.deepEqual(last, applied({ active: SHARED, saved: [SHARED] }))
  assert.equal(Object.hasOwn(last.rules, 'builtinOverrides'), false)
  assert.deepEqual(copyInto({ active: SHARED, saved: [] }), last)
})

test('copy: an unchanged copy follows the shared plan in place, also under a new name', () => {
  const older = { ...SHARED, overrides: {} }
  const start = { active: older, saved: [COPY, older] }
  assert.deepEqual(copyInto(start, { origin: linkedTo(older) }), applied({ active: SHARED, saved: [COPY, SHARED] }))
  const renamed = { ...SHARED, name: 'Shared B' }
  assert.deepEqual(copyInto(start, { origin: linkedTo(older), shared: renamed }), applied({ active: renamed, saved: [COPY, renamed] }))
})

test('copy: the sheet’s own changes to its copy are replaced only on request', () => {
  const older = { ...SHARED, overrides: {} }
  const edited = { ...SHARED, overrides: { path_changed: 'warn' } }
  const origin = linkedTo(older)
  for (const start of [{ active: edited, saved: [edited] }, { active: edited, saved: [older] }, { active: older, saved: [edited] }, { active: SHARED, saved: [edited] }]) {
    assert.deepEqual(copyInto(start, { origin }), { refusal: 'sheet_changed' })
    assert.deepEqual(copyInto(start, { origin, replaceExisting: true }), applied({ active: SHARED, saved: [SHARED] }, true))
  }
  // The sheet made the same change the shared plan now has: nothing is lost.
  for (const replaceExisting of [false, true]) {
    assert.deepEqual(copyInto({ active: SHARED, saved: [SHARED] }, { origin, replaceExisting }), applied({ active: SHARED, saved: [SHARED] }))
  }
})

test('copy: a link that an older server left behind never costs the sheet an unrelated copy', () => {
  const older = { ...SHARED, overrides: {} }
  const edited = { ...SHARED, overrides: { path_changed: 'warn' } }
  const renamed = { ...SHARED, name: 'Shared B' }
  const choose = (start, options, rules) => {
    assert.deepEqual(copyInto(start, options), { refusal: 'sheet_changed' })
    assert.deepEqual(copyInto(start, { ...options, replaceExisting: true }), applied(rules, true))
  }
  const origin = linkedTo(older)
  // The sheet moved to COPY. Its copy of the shared plan is still there: unchanged, unchanged under the plan's
  // former name, or edited. That copy is the one that is replaced.
  for (const saved of [[older, COPY], [COPY, older]]) {
    for (const shared of [SHARED, renamed]) choose({ active: COPY, saved }, { origin, shared }, { active: shared, saved: saved.map(copy => (copy === older ? shared : copy)) })
  }
  choose({ active: COPY, saved: [edited, COPY] }, { origin }, { active: SHARED, saved: [SHARED, COPY] })
  // The active plan is the unchanged copy and the saved one was edited under the former name.
  choose({ active: older, saved: [COPY, edited] }, { origin, shared: renamed }, { active: renamed, saved: [COPY, renamed] })
  // No trace of the shared plan is left, so the link is stale and the sheet is treated like an unlinked one.
  assert.deepEqual(copyInto({ active: COPY, saved: [COPY] }, { origin }), applied({ active: SHARED, saved: [COPY, SHARED] }))
  assert.deepEqual(copyInto({ active: COPY, saved: [COPY] }, { origin, replaceExisting: true }), applied({ active: SHARED, saved: [COPY, SHARED] }))
  assert.deepEqual(copyInto({ active: edited, saved: [edited] }, { origin, shared: renamed }), applied({ active: renamed, saved: [edited, renamed] }))
})

test('copy: another copy with the plan’s name is replaced only on request, and an identical one is not a clash', () => {
  const other = { ...COPY, name: 'SHARED A' }
  assert.deepEqual(copyInto({ active: COPY, saved: [other, COPY] }), { refusal: 'name_clash' })
  assert.deepEqual(copyInto({ active: COPY, saved: [other, COPY] }, { replaceExisting: true }), applied({ active: SHARED, saved: [SHARED, COPY] }, true))
  assert.deepEqual(copyInto({ active: COPY, saved: [SHARED, COPY] }), applied({ active: SHARED, saved: [SHARED, COPY] }))
  // The sheet follows a different shared plan, so its active copy is not the one being replaced.
  const origin = linkedTo(COPY, 'srp_' + uuid(2))
  assert.deepEqual(copyInto({ active: COPY, saved: [COPY] }, { origin }), applied({ active: SHARED, saved: [COPY, SHARED] }))
  // The shared plan was renamed to the name of another copy: the sheet's own copy takes it over.
  const older = { ...SHARED, name: 'Shared before' }
  const own = { origin: linkedTo(older) }
  assert.deepEqual(copyInto({ active: older, saved: [other, older, COPY] }, own), { refusal: 'name_clash' })
  assert.deepEqual(copyInto({ active: older, saved: [other, older, COPY] }, { ...own, replaceExisting: true }), applied({ active: SHARED, saved: [SHARED, COPY] }, true))
  assert.deepEqual(copyInto({ active: older, saved: [older, SHARED, COPY] }, own), applied({ active: SHARED, saved: [SHARED, COPY] }))
})

test('copy: a full sheet refuses one more copy and still accepts a plan it already holds', () => {
  const copies = Array.from({ length: RULE_PLAN_SAVED_LIMIT }, (_, n) => plan('Copy ' + n))
  for (const replaceExisting of [false, true]) {
    assert.deepEqual(copyInto({ active: DEFAULT.active, saved: copies }, { replaceExisting }), { refusal: 'sheet_full' })
  }
  assert.equal(copyInto({ active: DEFAULT.active, saved: copies.slice(1) }).rules.saved.length, RULE_PLAN_SAVED_LIMIT)
  const held = [...copies.slice(1), SHARED]
  assert.deepEqual(copyInto({ active: DEFAULT.active, saved: held }), applied({ active: SHARED, saved: held }))
  const older = { ...SHARED, name: 'Shared before' }
  assert.deepEqual(copyInto({ active: older, saved: [...copies.slice(1), older] }, { origin: linkedTo(older) }), applied({ active: SHARED, saved: held }))
})

test('origin: what the usage list says about a sheet and its shared plan', () => {
  const older = { ...SHARED, overrides: {} }
  const edited = { ...SHARED, overrides: { path_changed: 'warn' } }
  const row = { material_rule_plan_id: ID, material_rule_plan_version: 3, material_rule_plan_digest: planDigest(older) }
  const item = (content, status = 'active') => ({ id: ID, version: 4, status, plan: content, updatedAt: null })
  for (const [active, shared, sheetChanged, planState] of [
    [older, item(older), false, 'same'],
    [edited, item(older), true, 'same'],
    [older, item(SHARED), false, 'updated'],
    [edited, item(SHARED), true, 'updated'],
    [SHARED, item(SHARED), false, 'same'],
    [older, item(older, 'retired'), false, 'retired'],
    [edited, item(older, 'retired'), true, 'retired'],
    [older, item(null), false, 'unreadable'],
    [edited, item(null, 'retired'), true, 'unreadable'],
    [edited, undefined, true, 'unreadable'],
  ]) assert.deepEqual(ruleOrigin(row, active, shared), { planId: ID, planVersion: 3, sheetChanged, planState }, planState + ' ' + sheetChanged)
  for (const id of [undefined, null, '', ' ', 1]) assert.equal(ruleOrigin({ ...row, material_rule_plan_id: id }, older, item(older)), null)
  assert.equal(ruleOrigin(row, undefined, item(older)), null)
})

// ── The library ──────────────────────────────────────────────────────────────────────────────────

function library() {
  const db = makeMemoryDb()
  let n = 0
  const store = createStockPreparationMaterialRulePlanStore({ db, idGenerator: () => uuid(n += 1), now: () => CLOCK })
  const events = []
  const request = {
    tenantId: TENANT, planId: null, expectedVersion: 0, status: 'active', plan: SHARED, actorId: 'admin-plans',
    recheckAccess: async () => true,
    onSaved: async (trx, event) => {
      assert.equal(typeof trx.advisoryXactLock, 'function')
      events.push(event)
    },
  }
  const save = patch => store.save({ ...request, ...patch })
  const change = (item, patch) => save({ planId: item.id, expectedVersion: item.version, plan: null, ...patch })
  return { db, store, events, request, save, change, rows: db.rowsOf(RULE_PLAN_TABLE) }
}

test('library: create, edit, retire and restore each advance the version once and report once', async () => {
  const { db, store, events, save, change, rows } = library()
  const created = await save({ plan: { ...SHARED, name: ' Shared A ' } })
  assert.deepEqual(created, { item: { id: ID, version: 1, status: 'active', plan: SHARED, updatedAt: CLOCK.toISOString() }, written: true })
  assert.deepEqual(rows, [{
    archived_at: null, id: ID, tenant_id: TENANT, name_key: 'shared a', plan: SHARED, version: 1, status: 'active',
    created_by: 'admin-plans', updated_by: 'admin-plans', created_at: CLOCK, updated_at: CLOCK,
  }])
  assert.deepEqual(db.calls, ['transaction', 'isolation:read committed', 'advisoryXactLock:' + RULE_PLAN_LOCK_PREFIX + TENANT,
    ...['countRows', 'selectOne', 'insertOne'].map(op => op + ':' + RULE_PLAN_TABLE)])

  const next = plan('Shared B', { added: 'auto' })
  const edited = await change(created.item, { plan: next, actorId: 'second-admin' })
  assert.deepEqual([edited.written, edited.item.version, edited.item.plan], [true, 2, next])
  assert.deepEqual([rows[0].name_key, rows[0].created_by, rows[0].updated_by], ['shared b', 'admin-plans', 'second-admin'])
  const retired = await change(edited.item, { status: 'retired' })
  assert.deepEqual([retired.item.version, retired.item.status, retired.item.plan], [3, 'retired', next])
  const restored = await change(retired.item, {})
  assert.deepEqual([restored.item.version, restored.item.status, restored.item.plan], [4, 'active', next])
  assert.deepEqual(events, ['created', 'updated', 'retired', 'restored'].map((mode, n) => ({ planId: ID, version: n + 1, mode: 'material_rule_plan_' + mode })))
  assert.deepEqual(await store.list({ tenantId: TENANT }), [restored.item])

  // Repeating what is already so writes nothing and tells nobody. The version is still checked.
  db.calls.length = 0
  assert.deepEqual(await change(restored.item, { plan: next }), { item: restored.item, written: false })
  assert.deepEqual(await change(restored.item, {}), { item: restored.item, written: false })
  await refuses(change({ ...restored.item, version: 3 }, { plan: next }), 409, 'STOCK_PREP_RULE_PLAN_CONFLICT')
  const again = await change(restored.item, { status: 'retired' })
  assert.deepEqual(await change(again.item, { status: 'retired' }), { item: again.item, written: false })
  assert.equal(events.length, 5)
  assert.equal(db.calls.filter(op => op.startsWith('updateRow')).length, 1)
})

test('library: an update names the version and status it read, and a lost update is a conflict', async () => {
  const { db, save, change, events } = library()
  const { item } = await save()
  const update = db.updateRow
  const seen = []
  db.updateRow = async (table, set, where) => {
    seen.push([Object.keys(set), where])
    return update(table, set, where)
  }
  const where = { tenant_id: TENANT, id: ID, version: 1, status: 'active' }
  await change(item, { plan: COPY })
  await change({ ...item, version: 2 }, { status: 'retired' })
  assert.deepEqual(seen, [
    [['name_key', 'plan', 'version', 'updated_by', 'updated_at'], where],
    [['status', 'version', 'updated_by', 'updated_at'], { ...where, version: 2 }],
  ])
  events.length = 0
  db.updateRow = async () => []
  await refuses(change({ ...item, version: 3 }, {}), 409, 'STOCK_PREP_RULE_PLAN_CONFLICT')
  assert.deepEqual(events, [])
})

test('library: an answer that does not confirm the write is not reported', async () => {
  const { db, save, change, events } = library()
  const { item } = await save()
  const row = { ...db.rowsOf(RULE_PLAN_TABLE)[0] }
  events.length = 0
  for (const wrong of [{ version: 1 }, { plan: SHARED }, { name_key: 'shared a' }, { tenant_id: OTHER_TENANT }, { id: 'srp_' + uuid(9) }, { status: 'retired' }, { updated_by: null }]) {
    db.updateRow = async (_table, set) => [{ ...row, ...set, ...wrong }]
    await refuses(change(item, { plan: COPY, actorId: 'second-admin' }), 500, 'STOCK_PREP_RULE_PLAN_CORRUPT')
  }
  for (const answer of [[], [{ ...row, id: undefined }]]) {
    db.insertOne = async () => answer
    await refuses(save({ plan: COPY }), 500, 'STOCK_PREP_RULE_PLAN_CORRUPT')
  }
  assert.deepEqual(events, [])
})

test('library: a request that means nothing is refused before any I/O', async () => {
  const { db, store, save } = library()
  const existing = { planId: ID, expectedVersion: 1 }
  for (const bad of [
    { tenantId: '' }, { tenantId: undefined }, { status: 'archived' }, { status: undefined },
    { plan: null }, { plan: undefined }, { plan: { ...SHARED, name: '标准设备' } }, { plan: { ...SHARED, extra: 1 } },
    { expectedVersion: 1 }, { expectedVersion: '0' }, { status: 'retired' }, { planId: undefined },
    { ...existing, planId: 'srp_x' }, { ...existing, planId: ['srp_' + uuid(1)] }, { ...existing, planId: '' },
    { ...existing, expectedVersion: 0 }, { ...existing, expectedVersion: 1.5 }, { ...existing, expectedVersion: '1' },
    { ...existing, status: 'retired' }, { ...existing, plan: undefined }, { ...existing, plan: { ...SHARED, name: ' ' } },
  ]) await refuses(save(bad), 400, 'STOCK_PREP_RULE_PLAN_REQUEST_INVALID')
  for (const missing of ['recheckAccess', 'onSaved']) await refuses(save({ [missing]: undefined }), 501, 'STOCK_PREP_RULE_PLAN_UNAVAILABLE')
  for (const tenantId of [undefined, '', ' ', 1]) await refuses(store.list({ tenantId }), 400, 'STOCK_PREP_RULE_PLAN_REQUEST_INVALID')
  assert.deepEqual(db.calls, [])
  assert.throws(() => createStockPreparationMaterialRulePlanStore({ db: {} }), /scoped db helper/)
})

test('library: a host without the locks, or a database without the table, has no library', async () => {
  for (const method of ['setTransactionIsolationLevel', 'advisoryXactLock', 'selectOneForUpdate', 'countRows', 'insertOne', 'updateRow', 'selectOne']) {
    const { db, save, rows } = library()
    const transaction = db.transaction
    db.transaction = fn => transaction(trx => fn({ ...trx, [method]: undefined }))
    await refuses(save(), 501, 'STOCK_PREP_RULE_PLAN_UNAVAILABLE')
    assert.deepEqual([db.calls, rows], [['transaction'], []])
  }
  const { db, store, save, change } = library()
  const missing = Object.assign(new Error('planted relation'), { code: '42P01' })
  for (const method of ['select', 'countRows', 'selectOneForUpdate']) db[method] = async () => { throw missing }
  await refuses(store.list({ tenantId: TENANT }), 501, 'STOCK_PREP_RULE_PLAN_UNAVAILABLE')
  await refuses(save(), 501, 'STOCK_PREP_RULE_PLAN_UNAVAILABLE')
  await refuses(change({ id: ID, version: 1 }, {}), 501, 'STOCK_PREP_RULE_PLAN_UNAVAILABLE')
  const outage = Object.assign(new Error('outage'), { code: '08006' })
  db.select = async () => { throw outage }
  await assert.rejects(store.list({ tenantId: TENANT }), error => error === outage)
})

test('library: access is confirmed under the lock, before the caller learns or changes anything', async () => {
  const { db, rows, events, save, change } = library()
  const { item } = await save()
  events.length = 0
  for (const verdict of [false, undefined, 'true']) {
    const recheckAccess = async () => {
      assert.equal(await db.transaction(trx => trx.tryAdvisoryXactLock(RULE_PLAN_LOCK_PREFIX + TENANT)), false, 'the lock is held')
      return verdict
    }
    for (const attempt of [
      () => save({ recheckAccess, plan: COPY }),
      () => save({ recheckAccess }),
      () => change(item, { recheckAccess, status: 'retired' }),
      () => change(item, { recheckAccess, plan: SHARED }),
      () => change({ ...item, version: 9 }, { recheckAccess }),
      () => change({ id: 'srp_' + uuid(9), version: 1 }, { recheckAccess }),
    ]) await refuses(attempt(), 403, 'OPERATOR_SCOPE_TENANT_MEMBERSHIP_DENIED')
  }
  assert.deepEqual([rows.length, rows[0].version, events], [1, 1, []])
})

test('library: names are unique among active plans of one tenant, whatever their case', async () => {
  const { db, save, change, rows, events } = library()
  const taken = 'STOCK_PREP_RULE_PLAN_NAME_TAKEN'
  const { item } = await save()
  const writes = () => db.calls.filter(op => /^(insertOne|updateRow):/.test(op)).length
  await refuses(save({ plan: { ...COPY, name: 'SHARED a' } }), 409, taken)
  assert.equal((await save({ tenantId: OTHER_TENANT })).item.version, 1)
  const second = (await save({ plan: COPY })).item
  await refuses(change(second, { plan: { ...COPY, name: 'SHARED A' } }), 409, taken)
  assert.equal(writes(), 3, 'a clash is found before anything is written')
  // A new spelling of its own name is a change, not a clash.
  const respelled = (await change(item, { plan: { ...SHARED, name: 'SHARED A' } })).item
  assert.deepEqual([respelled.version, respelled.plan.name], [2, 'SHARED A'])
  // Retiring frees the name. Restoring needs it to be free.
  const retired = (await change(respelled, { status: 'retired' })).item
  const successor = (await save()).item
  await refuses(change(retired, {}), 409, taken)
  assert.equal(writes(), 6)
  await change(successor, { status: 'retired' })
  assert.equal((await change(retired, {})).item.status, 'active')
  assert.deepEqual(rows.filter(row => row.status === 'active').map(row => [row.tenant_id, row.name_key]),
    [[TENANT, 'shared a'], [OTHER_TENANT, 'shared a'], [TENANT, 'synthetic copy']])
  assert.equal(events.length, 8)
})

test('library: two people creating one name at once leave one plan, and the index has the last word', async () => {
  const { db, save, change, rows, events } = library()
  const results = await Promise.allSettled([save(), save({ plan: { ...COPY, name: 'shared A' } })])
  assert.deepEqual(results.map(result => result.status), ['fulfilled', 'rejected'])
  assert.equal(results[1].reason.code, 'STOCK_PREP_RULE_PLAN_NAME_TAKEN')
  assert.deepEqual([rows.length, events.length], [1, 1])
  // A writer that got past the lock: the name check saw nothing, the database refuses.
  const copy = (await save({ plan: COPY })).item
  db.selectOne = async () => null
  await refuses(save(), 409, 'STOCK_PREP_RULE_PLAN_NAME_TAKEN')
  await refuses(change(copy, { plan: SHARED }), 409, 'STOCK_PREP_RULE_PLAN_NAME_TAKEN')
  const collision = createStockPreparationMaterialRulePlanStore({ db, idGenerator: () => uuid(1) })
  await assert.rejects(collision.save({ tenantId: TENANT, planId: null, expectedVersion: 0, status: 'active', plan: COPY,
    recheckAccess: async () => true, onSaved: async () => {} }), { code: '23505', constraint: 'integration_stock_prep_rule_plan_pkey' })
})

test('library: only this tenant’s plan can be named, and a retired one must be restored first', async () => {
  const { save, change, rows } = library()
  const { item } = await save()
  await refuses(change(item, { tenantId: OTHER_TENANT, plan: COPY }), 409, 'STOCK_PREP_RULE_PLAN_ABSENT')
  await refuses(change({ id: 'srp_' + uuid(9), version: 1 }, { status: 'retired' }), 409, 'STOCK_PREP_RULE_PLAN_ABSENT')
  const { item: retired } = await change(item, { status: 'retired' })
  for (const content of [COPY, SHARED]) await refuses(change(retired, { plan: content }), 409, 'STOCK_PREP_RULE_PLAN_RETIRED')
  assert.equal(rows[0].version, 2)
})

test('library: a damaged plan can be retired, restored and repaired', async () => {
  const { store, change, save, rows } = library()
  let { item } = await save()
  rows[0].plan = { ...SHARED, planted: true }
  assert.equal((await store.list({ tenantId: TENANT }))[0].plan, null)
  ;({ item } = await change(item, { status: 'retired' }))
  assert.deepEqual([item.status, item.plan], ['retired', null])
  ;({ item } = await change(item, {}))
  ;({ item } = await change(item, { plan: SHARED }))
  assert.deepEqual([item.version, item.plan], [4, SHARED])
})

test('library: the limit counts retired plans and one tenant only', async () => {
  const { save, change, rows, events } = library()
  for (let n = 0; n < RULE_PLAN_LIMIT; n += 1) {
    rows.push({ id: 'seed-' + n, tenant_id: OTHER_TENANT, name_key: 'n' + n, status: 'active' })
    if (n) rows.push({ id: 'own-' + n, tenant_id: TENANT, name_key: 'n' + n, status: n % 2 ? 'retired' : 'active' })
  }
  const { item } = await save()
  // The limit is reported first, so a full library does not send anyone looking for a free name.
  for (const attempt of [COPY, SHARED]) await refuses(save({ plan: attempt }), 409, 'STOCK_PREP_RULE_PLAN_LIMIT')
  assert.equal((await change(item, { plan: COPY })).written, true)
  assert.equal(events.length, 2)
})

test('library: the list puts active plans first, by name, with unreadable ones last, and shows one tenant', async () => {
  const { db, store, rows } = library()
  const row = (id, name, patch) => ({ id, tenant_id: TENANT, version: 1, status: 'active', plan: name && plan(name), updated_at: CLOCK, created_by: 'planted', ...patch })
  rows.push(row('r2', 'A retired', { status: 'retired' }), row('u2', null), row('u1', null), row('b', 'B'), row('r1', null, { status: 'retired' }), row('a', 'A'),
    row('x', 'Elsewhere', { tenant_id: OTHER_TENANT }))
  const items = await store.list({ tenantId: TENANT })
  assert.deepEqual(items.map(item => item.id), ['a', 'b', 'u1', 'u2', 'r2', 'r1'])
  for (const item of items) assert.deepEqual(Object.keys(item), ['id', 'version', 'status', 'plan', 'updatedAt'])
  assert.doesNotMatch(JSON.stringify(items), /planted|Elsewhere/)
  assert.deepEqual(db.calls, ['select:' + RULE_PLAN_TABLE])
})

test('library: a failing audit reaches the transaction that wrote the plan', async () => {
  const { db, save } = library()
  const failure = new Error('audit failed')
  let inside
  let seen
  const transaction = db.transaction
  db.transaction = fn => transaction(async trx => {
    inside = trx
    return fn(trx).catch(error => { seen = error; throw error })
  })
  await assert.rejects(save({ onSaved: async trx => { assert.equal(trx, inside); throw failure } }), error => error === failure)
  assert.equal(seen, failure)
})

// ── Applying a plan to one sheet ─────────────────────────────────────────────────────────────────

async function sheet({ rules = null, version = 0, origin = {} } = {}) {
  const lib = library()
  const { item } = await lib.save()
  const store = createStockPreparationProjectTargetStore({ db: lib.db, idGenerator: () => 'target-1', now: () => CLOCK })
  await store.create({ tenantId: TENANT, projectNo: PROJECT, sheetId: 'sheet-1', objectId: 'object-1' })
  const row = lib.db.rowsOf(PROJECT_TARGET_TABLE)[0]
  Object.assign(row, {
    material_change_rules: rules, material_change_rules_version: version, material_change_rules_history: [],
    material_rule_plan_id: null, material_rule_plan_version: null, material_rule_plan_digest: null, ...origin,
  })
  const updates = []
  const update = lib.db.updateRow
  lib.db.updateRow = async (table, set, where) => {
    updates.push({ table, set, where })
    return update(table, set, where)
  }
  const audits = []
  const request = {
    tenantId: TENANT, projectNo: PROJECT, expectedTargetId: 'target-1', expectedVersion: version, planId: item.id, expectedPlanVersion: 1, replaceExisting: false,
    recheckAccess: async () => true,
    onUpdated: async (trx, event) => {
      assert.equal(typeof trx.advisoryXactLock, 'function')
      audits.push(event)
    },
  }
  const apply = patch => store.applyMaterialRulePlan({ ...request, ...patch })
  const stored = () => [row.material_rule_plan_id, row.material_rule_plan_version, row.material_rule_plan_digest]
  lib.db.calls.length = 0
  return { ...lib, item, store, row, updates, audits, request, apply, stored }
}

test('apply: the sheet, then the plan, are locked; rules and origin are written by one statement and audited once', async () => {
  const { db, row, updates, audits, item, apply, stored } = await sheet()
  const same = { planId: ID, planVersion: 1, sheetChanged: false, planState: 'same' }
  const state = { targetId: 'target-1', projectNo: PROJECT, sheetId: 'sheet-1', status: 'active', version: 1, rules: { active: SHARED, saved: [SHARED] } }
  assert.deepEqual(await apply(), { ...state, written: true, replaced: false, origin: same })
  assert.deepEqual(db.calls, ['transaction', 'isolation:read committed', 'advisoryXactLock:' + PROJECT_TARGET_CREATE_LOCK_PREFIX + TENANT,
    'selectOneForUpdate:' + PROJECT_TARGET_TABLE, 'selectOneForUpdate:' + RULE_PLAN_TABLE, 'updateRow:' + PROJECT_TARGET_TABLE])
  assert.deepEqual(updates.map(update => Object.keys(update.set)), [['material_change_rules', 'material_change_rules_version', 'material_change_rules_history', 'updated_at',
    'material_rule_plan_id', 'material_rule_plan_version', 'material_rule_plan_digest']])
  assert.deepEqual(updates[0].where, { tenant_id: TENANT, project_no: PROJECT, id: 'target-1', sheet_id: 'sheet-1', status: 'active', material_change_rules_version: 0 })
  assert.deepEqual(stored(), [item.id, 1, planDigest(SHARED)])
  assert.deepEqual(row.material_change_rules_history, [], 'the untouched default was never a revision')
  assert.deepEqual(audits, [{ targetId: 'target-1', projectNo: PROJECT, sheetId: 'sheet-1', version: 1, planId: ID, planVersion: 1, replaced: false }])
  // Again, on the current version: nothing to write, nothing to audit.
  assert.deepEqual(await apply({ expectedVersion: 1 }), { ...state, written: false, replaced: false, origin: same })
  assert.deepEqual([updates.length, audits.length, row.material_change_rules_version], [1, 1, 1])
})

test('apply: a new version of the plan reaches the sheet only when it is applied again', async () => {
  const { store, change, item, apply, audits, row, stored } = await sheet()
  await apply()
  const next = { ...SHARED, name: 'Shared B', overrides: { added: 'auto' } }
  await change(item, { plan: next })
  const usage = async () => (await store.listMaterialChangeRulesUsage({ tenantId: TENANT }))[0]
  assert.equal(row.material_change_rules_version, 1)
  assert.deepEqual((await usage()).origin, { planId: ID, planVersion: 1, sheetChanged: false, planState: 'updated' })
  await refuses(apply({ expectedVersion: 1 }), 409, 'STOCK_PREP_RULE_PLAN_CONFLICT')
  const result = await apply({ expectedVersion: 1, expectedPlanVersion: 2 })
  assert.deepEqual([result.version, result.rules], [2, { active: next, saved: [next] }])
  assert.deepEqual(row.material_change_rules_history, [{ version: 1, active: SHARED }])
  assert.deepEqual(stored(), [ID, 2, planDigest(next)])
  assert.deepEqual((await usage()).origin, { planId: ID, planVersion: 2, sheetChanged: false, planState: 'same' })
  assert.equal(audits.length, 2)
})

test('apply: recording the origin alone is a change of the sheet', async () => {
  // The same content is already there, unlinked, or linked to an earlier version of the plan.
  for (const origin of [{}, { material_rule_plan_id: ID, material_rule_plan_version: 7, material_rule_plan_digest: planDigest(SHARED) }]) {
    const { apply, row, audits, stored } = await sheet({ rules: { active: SHARED, saved: [SHARED] }, version: 4, origin })
    const result = await apply()
    assert.deepEqual([result.written, result.replaced, result.version], [true, false, 5])
    assert.deepEqual(row.material_change_rules_history, [{ version: 4, active: SHARED }])
    assert.deepEqual(stored(), [ID, 1, planDigest(SHARED)])
    assert.equal(audits.length, 1)
  }
})

test('apply: each reason to leave the sheet alone has its own code and writes nothing', async () => {
  const linked = { material_rule_plan_id: ID, material_rule_plan_version: 1, material_rule_plan_digest: planDigest(SHARED) }
  const edited = { ...SHARED, overrides: { path_changed: 'warn' } }
  const copies = Array.from({ length: RULE_PLAN_SAVED_LIMIT }, (_, n) => plan('Synthetic ' + n))
  for (const [code, rules, origin, overridable] of [
    ['SHEET_CHANGED', { active: edited, saved: [edited] }, linked, true],
    ['SHEET_CHANGED', { active: edited, saved: [SHARED] }, {}, true],
    ['SHEET_NAME_CLASH', { active: DEFAULT.active, saved: [edited] }, {}, true],
    ['SHEET_BUILTIN_CLASH', { active: DEFAULT.active, saved: [], builtinOverrides: { custom: edited } }, {}, false],
    ['SHEET_FULL', { active: DEFAULT.active, saved: copies }, {}, false],
  ]) {
    const { apply, row, updates, audits } = await sheet({ rules, version: 2, origin })
    const before = structuredClone(row)
    await refuses(apply(), 409, 'STOCK_PREP_RULE_PLAN_' + code)
    if (!overridable) await refuses(apply({ replaceExisting: true }), 409, 'STOCK_PREP_RULE_PLAN_' + code)
    assert.deepEqual([row, updates, audits], [before, [], []])
    if (!overridable) continue
    const result = await apply({ replaceExisting: true })
    assert.deepEqual([result.written, result.replaced, result.rules], [true, true, { active: SHARED, saved: [SHARED] }])
    assert.equal(audits[0].replaced, true)
    // The plan that was active stays in the sheet's history.
    assert.deepEqual(row.material_change_rules_history, [{ version: 2, active: rules.active }])
  }
})

test('apply: the plan must be this tenant’s, current, active and readable', async () => {
  const { apply, change, save, item, rows, row, updates, audits } = await sheet()
  const foreign = (await save({ tenantId: OTHER_TENANT })).item
  await refuses(apply({ planId: foreign.id }), 409, 'STOCK_PREP_RULE_PLAN_ABSENT')
  await refuses(apply({ planId: 'srp_' + uuid(9) }), 409, 'STOCK_PREP_RULE_PLAN_ABSENT')
  await refuses(apply({ expectedPlanVersion: 2 }), 409, 'STOCK_PREP_RULE_PLAN_CONFLICT')
  rows[0].plan = { ...SHARED, planted: true }
  await refuses(apply(), 500, 'STOCK_PREP_RULE_PLAN_CORRUPT')
  rows[0].plan = SHARED
  updates.length = 0
  await change(item, { status: 'retired' })
  await refuses(apply({ expectedPlanVersion: 2 }), 409, 'STOCK_PREP_RULE_PLAN_RETIRED')
  assert.equal(updates.filter(update => update.table === PROJECT_TARGET_TABLE).length, 0)
  assert.deepEqual([row.material_change_rules_version, audits], [0, []])
})

test('apply: access lost while waiting for the plan answers 403, whatever the plan would have answered', async () => {
  const { apply, change, item, rows, row, db, updates, audits } = await sheet()
  const planLock = 'selectOneForUpdate:' + RULE_PLAN_TABLE
  const revoked = patch => {
    db.calls.length = 0
    return refuses(apply({ recheckAccess: async () => !db.calls.includes(planLock), ...patch }), 403, 'OPERATOR_SCOPE_TENANT_MEMBERSHIP_DENIED')
  }
  await revoked()
  await revoked({ planId: 'srp_' + uuid(9) })
  await revoked({ expectedPlanVersion: 2 })
  rows[0].plan = { ...SHARED, planted: true }
  await revoked()
  rows[0].plan = SHARED
  row.material_change_rules = { active: DEFAULT.active, saved: [{ ...SHARED, overrides: {} }] }
  row.material_change_rules_version = 1
  await revoked({ expectedVersion: 1 })
  await change(item, { status: 'retired' })
  await revoked({ expectedVersion: 1, expectedPlanVersion: 2 })
  assert.equal(updates.filter(update => update.table === PROJECT_TARGET_TABLE).length, 0)
  assert.deepEqual(audits, [])
})

test('apply: the sheet’s own answers come first, and the plan is not read for them', async () => {
  const { apply, store, db, row } = await sheet()
  const changed = 'STOCK_PREP_MATERIAL_CHANGE_RULES_CONFLICT'
  await refuses(apply({ recheckAccess: async () => false }), 403, 'OPERATOR_SCOPE_TENANT_MEMBERSHIP_DENIED')
  await refuses(apply({ expectedVersion: 1 }), 409, changed)
  await refuses(apply({ expectedTargetId: 'target-2' }), 409, changed)
  await refuses(apply({ projectNo: 'PRJ-NONE' }), 409, 'STOCK_PREPARATION_PROJECT_ABSENT')
  await refuses(apply({ tenantId: OTHER_TENANT }), 409, 'STOCK_PREPARATION_PROJECT_ABSENT')
  await store.archive({ tenantId: TENANT, projectNo: PROJECT, expectedTargetId: row.id })
  await refuses(apply(), 409, 'STOCK_PREPARATION_PROJECT_ARCHIVED')
  await store.restore({ tenantId: TENANT, projectNo: PROJECT, expectedTargetId: row.id })
  assert.equal(db.calls.includes('selectOneForUpdate:' + RULE_PLAN_TABLE), false)
  // A project deletion refuses writes to the registration while it is pending.
  const update = db.updateRow
  db.updateRow = async () => { throw Object.assign(new Error('planted'), { code: '55P03' }) }
  await refuses(apply(), 409, changed)
  db.updateRow = async () => []
  await refuses(apply(), 409, changed)
  // RETURNING must confirm the origin as well as the rules.
  for (const column of ['material_rule_plan_id', 'material_rule_plan_version', 'material_rule_plan_digest']) {
    db.updateRow = async (_table, set) => [{ ...row, ...set, [column]: null }]
    await refuses(apply(), 500, 'STOCK_PREP_MATERIAL_CHANGE_RULES_CORRUPT')
  }
  db.updateRow = update
  assert.equal((await apply()).written, true)
})

test('apply: an invalid request does no I/O, and an older schema has no shared plans', async () => {
  const { apply, db, row, request, store } = await sheet()
  for (const bad of [
    { expectedTargetId: ' ' }, { expectedTargetId: undefined }, { expectedVersion: -1 }, { expectedVersion: '0' }, { planId: 'srp_x' }, { planId: [ID] }, { planId: undefined },
    { expectedPlanVersion: 0 }, { expectedPlanVersion: 1.5 }, { expectedPlanVersion: '1' }, { replaceExisting: undefined }, { replaceExisting: 'true' },
  ]) await refuses(apply(bad), 400, 'STOCK_PREP_RULE_PLAN_REQUEST_INVALID')
  for (const missing of ['recheckAccess', 'onUpdated']) await refuses(apply({ [missing]: undefined }), 501, 'STOCK_PREP_RULE_PLAN_UNAVAILABLE')
  assert.deepEqual(db.calls, [])
  const lock = db.selectOneForUpdate
  db.selectOneForUpdate = async (table, where) => {
    if (table === RULE_PLAN_TABLE) throw Object.assign(new Error('planted relation'), { code: '42P01' })
    return lock(table, where)
  }
  await refuses(apply(), 501, 'STOCK_PREP_RULE_PLAN_UNAVAILABLE')
  const outage = new Error('outage')
  db.selectOneForUpdate = async (table, where) => {
    if (table === RULE_PLAN_TABLE) throw outage
    return lock(table, where)
  }
  await assert.rejects(apply(), error => error === outage)
  db.selectOneForUpdate = lock
  for (const column of ['material_rule_plan_id', 'material_rule_plan_version', 'material_rule_plan_digest']) delete row[column]
  await refuses(apply(), 501, 'STOCK_PREP_RULE_PLAN_UNAVAILABLE')
  // The ordinary save and the usage list go on working there.
  await store.updateMaterialChangeRules({ ...request, rules: { active: COPY, saved: [] } })
  assert.equal(Object.hasOwn(row, 'material_rule_plan_id'), false)
  db.calls.length = 0
  const [usage] = await store.listMaterialChangeRulesUsage({ tenantId: TENANT })
  assert.deepEqual([usage.targetId, usage.plan.name, usage.origin, db.calls.length], ['target-1', 'Synthetic copy', null, 1])
})

test('apply: two applies of one sheet version leave one winner', async () => {
  const { apply, audits, row } = await sheet()
  const results = await Promise.allSettled([apply(), apply()])
  assert.deepEqual(results.map(result => result.status), ['fulfilled', 'rejected'])
  assert.equal(results[1].reason.code, 'STOCK_PREP_MATERIAL_CHANGE_RULES_CONFLICT')
  assert.deepEqual([audits.length, row.material_change_rules_version], [1, 1])
})

test('apply: in SQL, both rows are locked FOR UPDATE under the caller’s tenant, with no lock timeout', async () => {
  const statements = []
  const row = {
    id: 'target-1', tenant_id: TENANT, project_no: PROJECT, sheet_id: 'sheet-1', status: 'active', material_change_rules: null, material_change_rules_version: 0,
    material_change_rules_history: [], material_rule_plan_id: null, material_rule_plan_version: null, material_rule_plan_digest: null,
  }
  const db = createDb({ database: {
    async query() { assert.fail('nothing runs outside the transaction') },
    async transaction(fn) {
      return fn({ async query(sql, params) {
        statements.push([sql, params])
        if (sql.includes(RULE_PLAN_TABLE)) return [{ id: ID, version: 1, status: 'active', plan: SHARED }]
        if (sql.endsWith('FOR UPDATE')) return [row]
        if (!sql.startsWith('UPDATE')) return []
        const columns = [...sql.split(' WHERE ')[0].matchAll(/"(\w+)" = \$/g)].map(match => match[1])
        return [{ ...row, ...Object.fromEntries(columns.map((column, n) => [column, typeof params[n] === 'string' && /^[[{]/.test(params[n]) ? JSON.parse(params[n]) : params[n]])) }]
      } })
    },
  } })
  const store = createStockPreparationProjectTargetStore({ db, now: () => CLOCK })
  const result = await store.applyMaterialRulePlan({
    tenantId: TENANT, projectNo: PROJECT, expectedTargetId: 'target-1', expectedVersion: 0, planId: ID, expectedPlanVersion: 1, replaceExisting: false,
    recheckAccess: async () => { statements.push(['access']); return true }, onUpdated: async () => {},
  })
  assert.equal(result.version, 1)
  const names = statements.map(([sql]) => sql)
  assert.deepEqual(names.slice(0, 6), [
    'SET TRANSACTION ISOLATION LEVEL READ COMMITTED',
    'SELECT pg_advisory_xact_lock(hashtext($1))',
    `SELECT * FROM "${PROJECT_TARGET_TABLE}" WHERE "tenant_id" = $1 AND "project_no" = $2 LIMIT 1 FOR UPDATE`,
    'access',
    `SELECT * FROM "${RULE_PLAN_TABLE}" WHERE "tenant_id" = $1 AND "id" = $2 LIMIT 1 FOR UPDATE`,
    'access',
  ])
  assert.deepEqual(statements[4][1], [TENANT, ID])
  assert.equal(names.length, 7)
  assert.match(names[6], /^UPDATE /)
})

test('usage: one query without shared plans, one more with them, and a damaged sheet has no origin', async () => {
  const { store, db, row, apply } = await sheet()
  const usage = async () => {
    db.calls.length = 0
    return store.listMaterialChangeRulesUsage({ tenantId: TENANT })
  }
  const [untouched] = await usage()
  assert.deepEqual(untouched, {
    projectNo: PROJECT, targetId: 'target-1', sheetId: 'sheet-1', status: 'active', shared: false, readable: true, version: 0,
    plan: { name: '标准设备', preset: 'std', adjusted: false }, copies: [], origin: null,
  })
  assert.deepEqual(db.calls, ['select:' + PROJECT_TARGET_TABLE])
  await apply()
  const other = { ...row, id: 'target-2', project_no: 'PRJ-PLANS-2', sheet_id: 'sheet-2' }
  db.rowsOf(PROJECT_TARGET_TABLE).push(other, { ...row, id: ' ', project_no: 'PRJ-PLANS-3', sheet_id: 'sheet-3' })
  other.material_change_rules = { active: { ...SHARED, overrides: {} }, saved: [SHARED] }
  const origins = async () => (await usage()).map(item => [item.targetId, item.origin && [item.origin.sheetChanged, item.origin.planState]])
  assert.deepEqual(await origins(), [['target-1', [false, 'same']], ['target-2', [true, 'same']], [null, null]])
  assert.deepEqual(db.calls, ['select:' + PROJECT_TARGET_TABLE, 'select:' + RULE_PLAN_TABLE])
  // Another tenant's plan of the same id would not be read as this sheet's.
  db.rowsOf(RULE_PLAN_TABLE)[0].tenant_id = OTHER_TENANT
  assert.deepEqual((await origins())[0], ['target-1', [false, 'unreadable']])
})

require('./support/fail-closed-suite-runner.cjs').runFailClosedSuite('stock-preparation-material-rule-plans.test.cjs', tests)
