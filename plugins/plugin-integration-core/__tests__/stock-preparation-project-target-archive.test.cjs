'use strict'

// 一个项目一张备料表 — S4 归档与恢复 (ADR adr-stock-prep-project-sheets-20261008 §6; register R-38).
// The real route stack over the shared project-sheet substrate (support/stock-preparation-project-
// sheet-harness.cjs: the REAL registry store over a memory db, a host whose provisioning records every
// call), plus a ledger substrate (fixtures/stock-preparation-multitable-fakes.cjs) for the confirm row.
//
//   A-01 SWITCH OFF: archive / restore answer 404 STOCK_PREPARATION_PROJECT_SHEETS_DISABLED with ZERO
//        IO — no registry statement, no host call, no audit row — for every tier the gate admits,
//        even with a registered row; a caller below PULL is refused by the gate FIRST.
//   A-02 THE TIERS (Q2: 归档 / 恢复归拉取人员): the floor operator (read+operate), a read-only caller,
//        pull without operate and anonymous are refused at the gate with zero IO and the row
//        unchanged; the 拉取人员, stock-prep:admin and the platform admin each archive AND restore.
//   A-03 THE TYPED CONFIRMATION: a missing, different, case-folded, prefix, or non-string
//        `confirmProjectNo` is 400 STOCK_PREPARATION_PROJECT_CONFIRM_MISMATCH; an extra body key or a
//        malformed path number is 400 REQUEST_INVALID — all before ANY IO, values-free (the refusal
//        names the field and never echoes either number).
//   A-04 ARCHIVE DOES ONE THING: the registry row → archived (archived_at / archived_by), ONE audit row
//        `project_target_archive` — and nothing else: no host call at all (no provisioning, no grant,
//        no delete), no records call; the sheet object and its columns are exactly as they were; GET
//        target still names the SAME sheet, `may.restore` for a puller only.
//   A-05 TYPED 409s: archiving an archived project is ALREADY_ARCHIVED, restoring an active one is
//        NOT_ARCHIVED, an unregistered (or another tenant's) project is ABSENT — no audit row, no row
//        moved.
//   A-06 RESTORE: archived → active, ONE audit row `project_target_restore`, the SAME sheet — and the
//        pull is usable again: the dry run that answered 409 ARCHIVED is 200 ready.
//   A-07 THE 200 CAP COUNTS ARCHIVED ROWS: at 200 (archived included) a new create is 409 LIMIT;
//        archiving frees nothing; restoring at the cap is NOT refused (the row was already counted).
//   A-08 THE §6 ROUTE TABLE, row by row, on one archived project: create, dry-run, apply, reconcile,
//        mvp-persist, 大 BOM expansion-start / plan / apply-start / apply-run, conflict-policies save
//        / delete, 结转 carry/confirm, 交接推进 and (人工补充行 B4) the manual-rows switch SET each refuse 409
//        STOCK_PREPARATION_PROJECT_ARCHIVED with no write (no record written, no audit row, no cursor move,
//        no apply-job step, no sheet provisioned, no field property patched); and 看板, 导出, 交接状态,
//        conflict-policies list and GET target answer EXACTLY what they answered before the archive — GET
//        target and the switch READ moving only their lifecycle fields (status, archivedAt, may.*).
//   A-09 confirm 裁决 (the §6 row's first member): with the switch on, confirming a decision whose
//        ledger row names an archived project is 409 ARCHIVED and the ledger is NOT patched; 录入值回读
//        still answers; restore → the same confirm succeeds; switch off → the registry is never
//        consulted and the confirm is unchanged; a registry read that fails refuses (fail-closed).
//   A-10 (fix round 1) THE CREATE-REPLAY RACE, forced on the harness's real per-key mutex: (a) an
//        archive that commits right after the create route's unlocked read makes the replay refuse
//        409 ARCHIVED with no grant, no pack write and no audit row of its own; (b) an archive that
//        arrives WHILE the replay heals waits for the heal (the lock is held across it) and then
//        archives.
//
// Synthetic values only.

const assert = require('node:assert/strict')
const { withRefreshGovernance } = require('./support/stock-preparation-refresh-governance-wiring.cjs')
const path = require('node:path')

const LIB = path.join(__dirname, '..', 'lib')
const projectSheet = require(path.join(__dirname, 'support', 'stock-preparation-project-sheet-harness.cjs'))
const { AUDIT_TABLE, createStockPreparationAuditStore } = require('../lib/stock-preparation-audit-store.cjs')
const { createStockPreparationHandoffStore, HANDOFF_TABLE } = require('../lib/stock-preparation-handoff-store.cjs')
const httpRoutes = require(path.join(LIB, 'http-routes.cjs'))
const {
  STOCK_PREP_ADMIN,
  STOCK_PREP_OPERATE,
  STOCK_PREP_PULL,
  STOCK_PREP_READ,
} = require(path.join(LIB, 'stock-preparation-workbench-access.cjs'))
const { PLM_STOCK_PREPARATION_ACTION_ID } = require(path.join(LIB, 'stock-preparation-table-actions.cjs'))
const { MAX_PROJECT_TARGETS_PER_TENANT, PROJECT_SHEETS_ENABLED_ENV } = require(path.join(LIB, 'stock-preparation-project-targets.cjs'))
const { createStockPreparationProjectTargetStore } = require(path.join(LIB, 'stock-preparation-project-target-store.cjs'))
const largeBomJobs = require(path.join(LIB, 'stock-preparation-large-bom-jobs.cjs'))
const {
  OBJECT_ID: LEDGER_OBJECT_ID,
  FIRST_CUT_CONFLICT_TYPE,
  STATUSES,
  RESOLUTION_ACTIONS,
} = require(path.join(LIB, 'stock-preparation-confirmation-decisions.cjs'))
const {
  makeFakeProvisioning,
  makeStrictRecordsApi,
  physicalFieldId,
  physicalRow,
} = require(path.join(__dirname, 'fixtures', 'stock-preparation-multitable-fakes.cjs'))

const TENANT = 'tenant-s4-archive'
const OTHER_TENANT = 'tenant-s4-foreign'
const PROJECT = 'PRJ-S4-A1'
const OTHER_PROJECT = 'PRJ-S4-A2'

const ARCHIVE_PATH = '/api/integration/stock-preparation/projects/:projectNo/target/archive'
const RESTORE_PATH = '/api/integration/stock-preparation/projects/:projectNo/target/restore'
const TARGET_PATH = '/api/integration/stock-preparation/projects/:projectNo/target'
const DRY_RUN_PATH = '/api/integration/table-actions/:actionId/dry-run'
const APPLY_PATH = '/api/integration/table-actions/:actionId/apply'
const RECONCILE_PATH = '/api/integration/table-actions/:actionId/confirmation-decisions/reconcile'
const MVP_PERSIST_PATH = '/api/integration/table-actions/:actionId/mvp-persist'
const JOBS_PATH = '/api/integration/table-actions/:actionId/large-bom/expansion-jobs'
const PLAN_PATH = `${JOBS_PATH}/:jobId/plan`
const APPLY_START_PATH = `${JOBS_PATH}/:jobId/apply-jobs`
const APPLY_RUN_PATH = `${JOBS_PATH}/:jobId/apply-jobs/:applyJobId/run`
const POLICIES_PATH = '/api/integration/table-actions/:actionId/conflict-policies'
const CARRY_PATH = '/api/integration/stock-preparation/carry/confirm'
const HANDOFF_PATH = '/api/integration/stock-preparation/handoff'
const HANDOFF_ADVANCE_PATH = '/api/integration/stock-preparation/handoff/advance'
const BOARD_PATH = '/api/integration/stock-preparation/projects/:projectNo/board'
const EXPORT_PATH = '/api/integration/stock-preparation/prep-lines/export'
const CONFIRM_PATH = '/api/integration/stock-preparation/confirmation-decisions/confirm'
const VALUE_ENTRY_PATH = '/api/integration/stock-preparation/confirmation-decisions/value-entry'
// 人工补充行 B4 (R-68): the per-sheet switch — its SET is a §6 write row, its READ a read row.
const MANUAL_ROWS_PATH = '/api/integration/stock-preparation/projects/:projectNo/target/manual-rows'
const ACTION_ID = PLM_STOCK_PREPARATION_ACTION_ID
const JOB_SCOPE = Object.freeze({ tenantId: TENANT, workspaceId: 'workspace-default' })
const MVP_PERSIST_ENV = 'MULTITABLE_STOCK_PREP_TABLE_ACTION_MVP_PERSIST_ENABLED'

const FLOOR = Object.freeze({ id: 'u_s4_floor', tenantId: TENANT, permissions: [STOCK_PREP_READ, STOCK_PREP_OPERATE] })
const READ_ONLY = Object.freeze({ id: 'u_s4_read', tenantId: TENANT, permissions: [STOCK_PREP_READ] })
const PULL_NO_OPERATE = Object.freeze({ id: 'u_s4_pull_no_op', tenantId: TENANT, permissions: [STOCK_PREP_READ, STOCK_PREP_PULL] })
const PULLER = Object.freeze({ id: 'u_s4_pull', tenantId: TENANT, permissions: [STOCK_PREP_READ, STOCK_PREP_OPERATE, STOCK_PREP_PULL] })
const WORKBENCH_ADMIN = Object.freeze({ id: 'u_s4_wb', tenantId: TENANT, permissions: [STOCK_PREP_ADMIN] })
const PLATFORM_ADMIN = Object.freeze({ id: 'u_s4_admin', tenantId: TENANT, roles: ['admin'], permissions: ['integration:admin'] })

const confirm = (h, projectNo) => ({ confirmProjectNo: projectNo, expectedTargetId: h.registryRows().find(row => row.project_no === projectNo)?.id ?? 'missing' })
const archive = (h, user, projectNo = PROJECT, body = confirm(h, projectNo)) => projectSheet.call(h.routes, 'POST', ARCHIVE_PATH, { user, params: { projectNo }, body })
const restore = (h, user, projectNo = PROJECT, body = confirm(h, projectNo)) => projectSheet.call(h.routes, 'POST', RESTORE_PATH, { user, params: { projectNo }, body })
const getTarget = (h, user, projectNo = PROJECT) => projectSheet.call(h.routes, 'GET', TARGET_PATH, { user, params: { projectNo }, query: { tenantId: TENANT } })
const dryRun = (h, user = PULLER, projectNo = PROJECT) => projectSheet.call(h.routes, 'POST', DRY_RUN_PATH, { user, params: { actionId: ACTION_ID }, body: { parameters: { projectNo } }, query: { tenantId: TENANT } })

function mount(options = {}) {
  return projectSheet.mountProjectSheetRoutes({ tenantId: TENANT, projectNo: PROJECT, switchOn: true, ...options })
}

function snapshotObject(h, objectId) {
  const object = h.provisioning.objects.get(`${h.staging}/${objectId}`)
  assert.ok(object, 'the project sheet object exists on the host')
  return JSON.stringify({ name: object.name, baseId: object.baseId, fields: [...object.fields.entries()] })
}

const tests = []
const test = (name, fn) => tests.push([name, fn])

test('A-01 switch OFF: archive / restore are 404 DISABLED with zero IO for every admitted tier; below PULL the gate refuses first', async () => {
  const h = mount({ switchOn: false })
  try {
    h.seedRegistryRow(PROJECT)
    for (const user of [PULLER, WORKBENCH_ADMIN, PLATFORM_ADMIN]) {
      for (const [label, run] of [['archive', archive], ['restore', restore]]) {
        const res = await run(h, user)
        assert.equal(res.statusCode, 404, `${label} as ${user.id}: ${JSON.stringify(res.body)}`)
        assert.equal(res.body.error.code, 'STOCK_PREPARATION_PROJECT_SHEETS_DISABLED')
      }
    }
    for (const user of [FLOOR, READ_ONLY, PULL_NO_OPERATE]) {
      for (const run of [archive, restore]) {
        const res = await run(h, user)
        assert.equal(res.statusCode, 403, `${user.id}: ${JSON.stringify(res.body)}`)
        assert.equal(res.body.error.code, 'FORBIDDEN')
      }
    }
    assert.deepEqual(h.db.calls, [], 'no registry statement while the switch is off')
    assert.deepEqual(h.provisioning.calls, [], 'no host call')
    assert.deepEqual(h.auditAppends, [], 'no audit row')
    assert.equal(h.registryRows()[0].status, 'active', 'the registered row did not move')
  } finally { h.restore() }
})

test('A-02 tiers: floor / read-only / pull-without-operate / anonymous refused with zero IO; puller, stock-prep:admin and platform admin archive and restore', async () => {
  for (const user of [undefined, FLOOR, READ_ONLY, PULL_NO_OPERATE]) {
    const h = mount()
    try {
      h.seedRegistryRow(PROJECT)
      const refusedArchive = await archive(h, user)
      assert.equal(refusedArchive.statusCode, user ? 403 : 401, `archive as ${user ? user.id : 'anonymous'}: ${JSON.stringify(refusedArchive.body)}`)
      h.registryRows()[0].status = 'archived'
      h.registryRows()[0].archived_at = new Date('2026-10-09T00:00:00Z')
      const refusedRestore = await restore(h, user)
      assert.equal(refusedRestore.statusCode, user ? 403 : 401, `restore as ${user ? user.id : 'anonymous'}`)
      assert.deepEqual(h.db.calls, [], 'a refused caller costs no registry statement')
      assert.deepEqual(h.provisioning.calls, [], 'a refused caller costs no host call')
      assert.deepEqual(h.auditAppends, [], 'a refused caller writes no audit row')
      assert.equal(h.registryRows()[0].status, 'archived', 'the row is exactly as the test left it')
    } finally { h.restore() }
  }
  for (const user of [PULLER, WORKBENCH_ADMIN, PLATFORM_ADMIN]) {
    const h = mount()
    try {
      const { sheetId } = h.seedRegistryRow(PROJECT)
      const archived = await archive(h, user)
      assert.equal(archived.statusCode, 200, `archive as ${user.id}: ${JSON.stringify(archived.body)}`)
      assert.equal(archived.body.data.status, 'archived')
      const restored = await restore(h, user)
      assert.equal(restored.statusCode, 200, `restore as ${user.id}: ${JSON.stringify(restored.body)}`)
      assert.equal(restored.body.data.status, 'active')
      assert.equal(restored.body.data.sheetId, sheetId)
      assert.deepEqual(h.auditAppends.map((entry) => [entry.action, entry.actor]), [
        ['project_target_archive', user.id],
        ['project_target_restore', user.id],
      ])
    } finally { h.restore() }
  }
})

test('A-03 the typed confirmation: mismatch / missing / folded / prefix / non-string → 400 CONFIRM_MISMATCH; extra key or bad path → 400 REQUEST_INVALID; all before any IO, values-free', async () => {
  const h = mount()
  try {
    h.seedRegistryRow(PROJECT)
    h.seedRegistryRow(OTHER_PROJECT)
    for (const [label, run] of [['archive', archive], ['restore', restore]]) {
      for (const body of [{}, { confirmProjectNo: OTHER_PROJECT }, { confirmProjectNo: PROJECT.toLowerCase() }, { confirmProjectNo: PROJECT.slice(0, -1) }, { confirmProjectNo: `${PROJECT}-X` }, { confirmProjectNo: 7 }, { confirmProjectNo: '' }, { confirmProjectNo: null }]) {
        const res = await run(h, PULLER, PROJECT, body)
        assert.equal(res.statusCode, 400, `${label} ${JSON.stringify(body)}: ${JSON.stringify(res.body)}`)
        assert.equal(res.body.error.code, 'STOCK_PREPARATION_PROJECT_CONFIRM_MISMATCH')
        assert.deepEqual({ ...res.body.error.details }, { field: 'confirmProjectNo' })
        const text = JSON.stringify(res.body)
        assert.ok(!text.includes(PROJECT) && !text.includes(OTHER_PROJECT) && !text.includes(PROJECT.toLowerCase()), `${label}: the refusal echoes neither number`)
      }
      const extra = await run(h, PULLER, PROJECT, { confirmProjectNo: PROJECT, tenantId: TENANT })
      assert.equal(extra.statusCode, 400)
      assert.equal(extra.body.error.code, 'STOCK_PREPARATION_PROJECT_TARGET_REQUEST_INVALID')
      for (const bad of ['a b', '-leading', 'x'.repeat(81)]) {
        const res = await run(h, PULLER, bad, { confirmProjectNo: bad })
        assert.equal(res.statusCode, 400, `${label} path ${JSON.stringify(bad)}`)
        assert.equal(res.body.error.code, 'STOCK_PREPARATION_PROJECT_TARGET_REQUEST_INVALID')
      }
    }
    assert.deepEqual(h.db.calls, [], 'no registry statement for a refused confirmation')
    assert.deepEqual(h.provisioning.calls, [])
    assert.deepEqual(h.auditAppends, [])
    assert.deepEqual(h.registryRows().map((row) => row.status), ['active', 'active'])
    // The same trim the path value gets: surrounding whitespace is not a mismatch.
    const trimmed = await archive(h, PULLER, PROJECT, { ...confirm(h, PROJECT), confirmProjectNo: ` ${PROJECT} ` })
    assert.equal(trimmed.statusCode, 200, JSON.stringify(trimmed.body))
    assert.deepEqual(h.registryRows().map((row) => row.status), ['archived', 'active'], 'only the confirmed project moved')
  } finally { h.restore() }
})

test('A-04 archive changes the registry row and writes one audit row — no host call, no records call, the sheet and its grants untouched', async () => {
  const h = mount({ grantRoleIds: ['stock-prep_frontline'] })
  try {
    const { sheetId, objectId } = h.seedRegistryRow(PROJECT)
    const sheetBefore = snapshotObject(h, objectId)
    const res = await archive(h, PULLER)
    assert.equal(res.statusCode, 200, JSON.stringify(res.body))
    assert.deepEqual({ ...res.body.data, archivedAt: typeof res.body.data.archivedAt }, {
      projectNo: PROJECT, status: 'archived', sheetId, archivedAt: 'string', restoredAt: null,
      may: { create: false, archive: false, restore: true },
    })
    const row = h.registryRows()[0]
    assert.equal(row.status, 'archived')
    assert.equal(row.archived_by, PULLER.id)
    assert.ok(row.archived_at instanceof Date, 'archived_at stamped (087 CHECK: archived ⇔ archived_at)')
    assert.equal(row.sheet_id, sheetId, 'the row still names the same sheet')
    assert.deepEqual(h.auditAppends, [{
      tenantId: TENANT, projectId: PROJECT, action: 'project_target_archive', subjectId: sheetId,
      mode: 'archived', actor: PULLER.id, detail: { fromStatus: 'active', toStatus: 'archived' },
    }])
    // NOTHING on the host: no provisioning verb, no grant (G1 is configured and still not called), no
    // delete — and the sheet object, columns included, is byte-for-byte what it was.
    assert.deepEqual(h.provisioning.calls, [], 'archive makes no host call at all')
    assert.deepEqual(h.provisioning.grantCalls, [], 'grants untouched')
    assert.deepEqual(h.records.calls, [], 'no records read or write')
    assert.equal(snapshotObject(h, objectId), sheetBefore, 'the sheet is exactly as it was')
    // GET target still names the same sheet; the floor can still open it, only a puller may restore.
    const asPuller = await getTarget(h, PULLER)
    assert.equal(asPuller.body.data.targetId, row.id)
    assert.equal(asPuller.body.data.status, 'archived')
    assert.equal(asPuller.body.data.sheetId, sheetId)
    assert.deepEqual(asPuller.body.data.may, { create: false, archive: false, restore: true })
    const asFloor = await getTarget(h, FLOOR)
    assert.ok(!('targetId' in asFloor.body.data))
    assert.equal(asFloor.body.data.sheetId, sheetId)
    assert.equal(typeof asFloor.body.data.viewId, 'string', 'the floor keeps the deep link')
    assert.deepEqual(asFloor.body.data.may, { create: false, archive: false, restore: false })
  } finally { h.restore() }
})

test('A-05 typed 409s: archive of archived, restore of active, unregistered and foreign-tenant projects — no audit row, nothing moved', async () => {
  const h = mount()
  try {
    h.seedRegistryRow(PROJECT)
    h.seedRegistryRow(OTHER_PROJECT, { tenant: OTHER_TENANT })
    const notArchived = await restore(h, PULLER)
    assert.equal(notArchived.statusCode, 409, JSON.stringify(notArchived.body))
    assert.equal(notArchived.body.error.code, 'STOCK_PREPARATION_PROJECT_NOT_ARCHIVED')
    assert.equal((await archive(h, PULLER)).statusCode, 200)
    const again = await archive(h, PULLER)
    assert.equal(again.statusCode, 409)
    assert.equal(again.body.error.code, 'STOCK_PREPARATION_PROJECT_ALREADY_ARCHIVED')
    for (const run of [archive, restore]) {
      const absent = await run(h, PULLER, 'PRJ-S4-NOPE')
      assert.equal(absent.statusCode, 409)
      assert.equal(absent.body.error.code, 'STOCK_PREPARATION_PROJECT_ABSENT')
      // Another tenant's project with the same shape of number is ABSENT here, and untouched.
      const foreign = await run(h, PULLER, OTHER_PROJECT)
      assert.equal(foreign.statusCode, 409)
      assert.equal(foreign.body.error.code, 'STOCK_PREPARATION_PROJECT_ABSENT')
    }
    assert.deepEqual(h.auditAppends.map((entry) => entry.action), ['project_target_archive'], 'only the one real transition is audited')
    assert.equal(h.registryRows().find((row) => row.tenant_id === OTHER_TENANT).status, 'active')
  } finally { h.restore() }
})

test('A-06 restore: archived → active on the SAME sheet, one audit row, and the pull is usable again (the dry run answers 200 ready)', async () => {
  const h = mount()
  try {
    const { sheetId } = h.seedRegistryRow(PROJECT, { archived: true })
    const refused = await dryRun(h)
    assert.equal(refused.statusCode, 409, JSON.stringify(refused.body))
    assert.equal(refused.body.error.code, 'STOCK_PREPARATION_PROJECT_ARCHIVED')
    const res = await restore(h, PULLER)
    assert.equal(res.statusCode, 200, JSON.stringify(res.body))
    assert.equal(res.body.data.status, 'active')
    assert.equal(res.body.data.sheetId, sheetId)
    assert.equal(res.body.data.archivedAt, null)
    assert.equal(typeof res.body.data.restoredAt, 'string')
    assert.deepEqual(res.body.data.may, { create: false, archive: true, restore: false })
    const row = h.registryRows()[0]
    assert.equal(row.archived_at, null, '087 CHECK: active ⇔ archived_at NULL')
    assert.equal(row.restored_by, PULLER.id)
    assert.deepEqual(h.auditAppends.map((entry) => [entry.action, entry.projectId, entry.subjectId, entry.mode]), [['project_target_restore', PROJECT, sheetId, 'restored']])
    assert.ok(!h.provisioning.calls.some((call) => ['ensureObject', 'grantSheetRoleWrite'].includes(call[0])), 'no second sheet, no grant on restore')
    const pulled = await dryRun(h)
    assert.equal(pulled.statusCode, 200, `the pull works again after restore: ${JSON.stringify(pulled.body)}`)
    assert.equal(pulled.body.data.status, 'ready')
  } finally { h.restore() }
})

test('A-11 a confirmation cannot follow a project number onto a new registration, even on the same sheet', async () => {
  const h = mount()
  try {
    const create = () => projectSheet.call(h.routes, 'POST', TARGET_PATH, { user: WORKBENCH_ADMIN, params: { projectNo: PROJECT }, body: {} })
    const read = async () => (await getTarget(h, PULLER)).body.data
    // As on the wire, a GET that omits the handle can only supply the old, number-only confirmation.
    const confirmed = (target) => ({ confirmProjectNo: target.projectNo, ...(target.targetId && { expectedTargetId: target.targetId }) })
    assert.equal((await create()).statusCode, 201)
    const oldActive = await read()
    assert.equal((await archive(h, PULLER, PROJECT, confirmed(oldActive))).statusCode, 200)
    const oldArchived = await read()

    // Permanent deletion removes the registration and its sheet. Recreating derives the same sheet id.
    h.registryRows().splice(0)
    h.provisioning.objects.clear()
    assert.equal((await create()).statusCode, 201)
    const fresh = await read()
    assert.equal(fresh.sheetId, oldActive.sheetId)

    for (const [run, prior] of [[archive, oldActive], [restore, oldArchived]]) {
      const before = { ...h.registryRows()[0] }
      assert.equal(before.status, prior.status)
      const auditCount = h.auditAppends.length
      const key = h.projectWriteLock.scopeKeyFor(fresh.sheetId)
      const observation = await h.projectWriteLock.observeGeneration(key)
      const refused = await run(h, PULLER, PROJECT, confirmed(prior))
      assert.equal(refused.statusCode, 409)
      assert.deepEqual(await h.projectWriteLock.observeGeneration(key), observation, 'a stale prompt must not invalidate the replacement’s plans')
      assert.equal(fresh.targetId, h.registryRows()[0].id)
      assert.notEqual(fresh.targetId, prior.targetId)
      assert.equal(refused.body.error.code, 'STOCK_PREPARATION_PROJECT_TARGET_REPLACED')
      assert.deepEqual({ ...refused.body.error.details }, { field: 'expectedTargetId' })
      for (const value of [TENANT, PROJECT, prior.targetId, fresh.targetId, fresh.sheetId]) {
        assert.ok(!JSON.stringify(refused.body).includes(value), 'a refusal must not echo any handle or project value')
      }
      assert.deepEqual(h.registryRows()[0], before)
      assert.equal(h.auditAppends.length, auditCount)
      if (run === archive) assert.equal((await dryRun(h)).statusCode, 200, 'the new registration remains pullable')
      assert.equal((await run(h, PULLER, PROJECT, confirmed(await read()))).statusCode, 200, 'reopening permits the transition')
    }
  } finally { h.restore() }
})

test('A-12 old pages and malformed registration handles cannot confirm by project number alone', async () => {
  for (const run of [archive, restore]) {
    const h = mount()
    try {
      h.seedRegistryRow(PROJECT, { archived: run === restore })
      for (const extra of [{}, { expectedTargetId: '' }, { expectedTargetId: ' ' }, { expectedTargetId: 1 }]) {
        const res = await run(h, PULLER, PROJECT, { confirmProjectNo: PROJECT, ...extra })
        assert.equal(res.statusCode, 409)
        assert.equal(res.body.error.code, 'STOCK_PREPARATION_PROJECT_RELOAD_REQUIRED')
        assert.match(res.body.error.message, /reload/i)
        assert.match(res.body.error.message, /刷新页面.*重新打开项目/)
      }
      assert.deepEqual(h.db.calls, [])
      assert.deepEqual(h.auditAppends, [])
    } finally { h.restore() }
  }
})

test('A-07 the 200 cap counts archived rows: a new create is 409 LIMIT; archiving frees nothing; restore at the cap is not re-checked', async () => {
  const h = mount()
  try {
    for (let i = 0; i < MAX_PROJECT_TARGETS_PER_TENANT; i += 1) h.seedRegistryRow(`PRJ-S4-CAP-${i}`, { archived: i === 0 })
    const create = () => projectSheet.call(h.routes, 'POST', TARGET_PATH, { user: PULLER, params: { projectNo: 'PRJ-S4-CAP-NEW' }, body: {} })
    let res = await create()
    assert.equal(res.statusCode, 409, JSON.stringify(res.body))
    assert.equal(res.body.error.code, 'STOCK_PREPARATION_PROJECT_TARGET_LIMIT')
    assert.equal((await archive(h, PULLER, 'PRJ-S4-CAP-1')).statusCode, 200)
    res = await create()
    assert.equal(res.statusCode, 409, 'archiving does not free a slot — the archived sheet is a live sheet')
    assert.equal(res.body.error.code, 'STOCK_PREPARATION_PROJECT_TARGET_LIMIT')
    const restored = await restore(h, PULLER, 'PRJ-S4-CAP-0')
    assert.equal(restored.statusCode, 200, `restore at the cap is not refused: ${JSON.stringify(restored.body)}`)
    assert.equal(h.registryRows().filter((row) => row.tenant_id === TENANT).length, MAX_PROJECT_TARGETS_PER_TENANT, 'no row added or removed')
    assert.ok(!h.provisioning.calls.some((call) => call[0] === 'ensureObject'), 'nothing provisioned')
  } finally { h.restore() }
})

/** A completed, planned large-BOM job written straight into the route's durable storage. */
const swlLockLib = require(path.join(__dirname, '..', 'lib', 'stock-preparation-project-write-lock.cjs'))

async function seedPlannedExpansionJob(h, { jobId, target, projectNo = PROJECT }) {
  const at = '2026-10-09T00:00:00.000Z'
  // Codex review P1-b: a seeded expansion + plan carries what the routes record — the target sheet's write
  // generation observed from the mounted lock (none when no lock service is wired).
  const seedLock = h.projectWriteLock
  const writeObservation = seedLock && target && typeof target.sheetId === 'string'
    ? swlLockLib.writeObservationFromGeneration(await seedLock.observeGeneration(swlLockLib.sheetWriteScopeKey(target.sheetId)))
    : null
  // Batch-refresh step 4 PR-3b: ...and the not-governed verdict the plan route records (its REAL consult over the
  // mounted governance), which the approval requires.
  const governanceVerdict = h.refresh && target && typeof target.sheetId === 'string'
    ? require(path.join(LIB, 'stock-preparation-refresh-lanes.cjs')).largeLaneVerdictOf(await h.refresh.governance.consult({ tenantId: TENANT, projectNo, sheetId: target.sheetId }), 'large_plan')
    : null
  const job = {
    jobId, ...JOB_SCOPE, actionId: ACTION_ID,
    status: 'completed', authoritative: true, projectNoPresent: true,
    parameters: { projectNo },
    principal: PLATFORM_ADMIN.id,
    actionSnapshot: { actionId: ACTION_ID, source: { externalSystemId: 'plm_sql_source_synthetic', kind: 'data-source:sql-readonly' }, target },
    sourceKind: 'data-source:sql-readonly',
    artifactRevision: 'artifact-1',
    artifact: { version: 1, revision: 'artifact-1', status: 'expanded', rows: [], summary: {}, sealedAt: at },
    planRevision: 'plan-1',
    planArtifact: { revision: 'plan-1', artifactRevision: 'artifact-1', plan: { revision: 'plan-1', decisions: [], plannedAt: at }, existingRowCount: 0, plannedAt: at },
    progress: { rowsExpanded: 0, readCount: 0, frontierRemaining: 0, completedChunks: 1 },
    budgets: {},
    evidence: { sourceKind: 'data-source:sql-readonly', readObjects: [], errorTypes: [], readDiagnosticShapePresent: false },
    createdAt: at, updatedAt: at,
    ...(writeObservation ? { writeObservation, planWriteObservation: writeObservation } : {}),
    ...(governanceVerdict ? { governanceVerdict: { ...governanceVerdict } } : {}),
  }
  await h.context.storage.set(largeBomJobs.__internals.backgroundJobKey({ ...JOB_SCOPE, actionId: ACTION_ID, jobId }), job)
}

/** Status + error code: the short form a failure message names (a 200 is `200:ok`). */
const outcome = (res) => `${res.statusCode}:${(res.body && res.body.error && res.body.error.code) || 'ok'}`
/**
 * The export's Content-Disposition, split around the ONE wall-clock segment it carries: the route stamps the
 * filename with the current second (`stockPreparationExportTimestamp()`), so two calls that straddle a second
 * boundary differ there and nowhere else. Fully anchored: prefix (incl. the sanitized project token) and suffix
 * stay byte-compared; only `\d{8}T\d{6}Z` is replaced.
 */
const EXPORT_DISPOSITION_RE = /^(attachment; filename="stock-prep-[A-Za-z0-9._-]+-)(\d{8}T\d{6}Z)(\.xlsx")$/
const EXPORT_TIMESTAMP_MASK = '<export-second>'
const maskExportTimestamp = (headers) => {
  const value = headers['Content-Disposition']
  if (typeof value !== 'string' || !EXPORT_DISPOSITION_RE.test(value)) return headers
  return { ...headers, 'Content-Disposition': value.replace(EXPORT_DISPOSITION_RE, `$1${EXPORT_TIMESTAMP_MASK}$3`) }
}
/**
 * The WHOLE answer — status, JSON body, headers and a streamed body — for "byte-identical" claims. The only
 * byte not compared is the export filename's seconds timestamp (see EXPORT_DISPOSITION_RE).
 */
const fullAnswer = (res) => JSON.stringify({
  status: res.statusCode,
  body: res.body === undefined ? null : res.body,
  headers: maskExportTimestamp(res.headers || {}),
  sent: res.sentBuffer === undefined ? null : Buffer.from(res.sentBuffer).toString('base64'),
})

test('a pre-cleanup SQL host can export active and archived sheets', async () => {
  const previous = process.env.STOCK_PREPARATION_PROJECT_DELETE_ENABLED
  process.env.STOCK_PREPARATION_PROJECT_DELETE_ENABLED = 'false'
  const h = mount({ serviceExtras: {
    stockPreparationProjectDeletionStatus: async () => false,
    stockPreparationXlsxExport: { async buildWorkbookBuffer() { return Buffer.from('xlsx-synthetic') } },
  } })
  try {
    let installed = false
    h.context.api.database = { transaction: run => run({ async query(sql) {
      if (sql.startsWith('SET ')) return []
      assert.match(sql, /to_regclass.*project_delete_challenges/)
      assert.match(sql, /pg_get_constraintdef/)
      return [{ installed }]
    } }) }
    const exportFile = () => projectSheet.call(h.routes, 'GET', EXPORT_PATH, { user: FLOOR, query: { projectNo: PROJECT } })
    const { sheetId, objectId } = h.seedRegistryRow(PROJECT)
    const fid = key => h.provisioning.getFieldId(h.staging, objectId, key)
    await h.records.createRecord({ sheetId, data: { [fid('projectNo')]: PROJECT, [fid('active')]: true, [fid('idempotencyKey')]: 'line' } })
    assert.equal((await exportFile()).statusCode, 200)
    h.registryRows()[0].status = 'archived'
    assert.equal((await exportFile()).statusCode, 200)
    for (const value of [true, null]) {
      installed = value
      assert.equal((await exportFile()).statusCode, 503)
    }
    installed = false
    process.env.STOCK_PREPARATION_PROJECT_DELETE_ENABLED = 'true'
    assert.equal((await exportFile()).statusCode, 503)
    process.env.STOCK_PREPARATION_PROJECT_DELETE_ENABLED = 'false'
    h.context.api.database.transaction = async () => { throw new Error('offline') }
    assert.equal((await exportFile()).statusCode, 503)
    assert.deepEqual(h.auditAppends.map(entry => entry.mode), ['export', 'export'])
  } finally {
    h.restore()
    if (previous === undefined) delete process.env.STOCK_PREPARATION_PROJECT_DELETE_ENABLED
    else process.env.STOCK_PREPARATION_PROJECT_DELETE_ENABLED = previous
  }
})

test('a deletion cannot fall between reading an export and recording its time', async () => {
  const events = []
  let deleting = true
  let released = true
  const h = mount({
    writerActivity: {
      withConnection: fn => fn({
        async query(sql, [, key]) {
          assert.deepEqual(JSON.parse(key), [TENANT, PROJECT])
          if (sql.includes('pg_try_advisory_lock_shared')) {
            events.push('lock')
            return [{ locked: !deleting }]
          }
          events.push('release')
          return [{ released }]
        },
      }),
    },
    serviceExtras: {
      stockPreparationXlsxExport: { async buildWorkbookBuffer() { events.push('build'); return Buffer.from('xlsx-synthetic') } },
    },
  })
  try {
    const { sheetId, objectId } = h.seedRegistryRow(PROJECT)
    const fid = key => h.provisioning.getFieldId(h.staging, objectId, key)
    await h.records.createRecord({ sheetId, data: { [fid('projectNo')]: PROJECT, [fid('active')]: true, [fid('idempotencyKey')]: 'line' } })
    const exportFile = () => projectSheet.call(h.routes, 'GET', EXPORT_PATH, { user: FLOOR, query: { projectNo: PROJECT } })
    h.context.api.database = { transaction: run => run({ async query(sql, [, key]) {
      assert.match(sql, /pg_try_advisory_xact_lock_shared/)
      assert.deepEqual(JSON.parse(key), [TENANT, PROJECT])
      events.push('transaction')
      return [{ locked: true }]
    } }) }
    const append = h.services.stockPreparationAuditStore.append
    h.services.stockPreparationAuditStore.appendWithin = (tx, entry) => {
      assert.equal(typeof tx.insertOne, 'function')
      events.push(entry.mode)
      return append(entry)
    }
    const busy = await exportFile()
    assert.equal(busy.statusCode, 409)
    assert.equal(busy.body.error.code, 'STOCK_PREPARATION_PROJECT_DELETE_BUSY')
    assert.deepEqual(events, ['lock'])
    deleting = false
    assert.equal((await exportFile()).statusCode, 200)
    assert.deepEqual(events, ['lock', 'lock', 'build', 'transaction', 'release', 'export'])
    released = false
    const refused = await exportFile()
    assert.equal(refused.statusCode, 409)
    assert.equal(refused.sentBuffer, undefined)
    assert.deepEqual(h.auditAppends.map(entry => entry.mode), ['export'])
    delete h.context.api.database
    assert.equal((await exportFile()).statusCode, 409)
    assert.deepEqual(h.auditAppends.map(entry => entry.mode), ['export'])
  } finally { h.restore() }
})

test('a pending resend stays with its original registration when the same project sheet is rebuilt', async () => {
  const db = projectSheet.makeMemoryDb()
  const store = createStockPreparationHandoffStore({ db })
  let locked = false
  let sent = 0
  const h = mount({
    writerActivity: { withConnection: fn => fn({
      async query(sql) {
        locked = sql.includes('pg_try_advisory_lock_shared')
        return [locked ? { locked: true } : { released: true }]
      },
    }) },
    configExtras: { stockPreparationHandoff: {
      tenantId: TENANT,
      steps: [{ key: 'prep_entry', handlerUserIds: [FLOOR.id] }, { key: 'final_review', handlerUserIds: [PULLER.id] }],
      notify: { groupDestinationId: 'group' },
      terminal: { groupDestinationIds: ['warehouse', 'purchasing'] },
    } },
    serviceExtras: {
      stockPreparationHandoffStore: store,
      stockPreparationHandoffNotifier: { async sendToDestinations() { sent++; return { delivered: 1, failed: 0 } } },
    },
  })
  try {
    const query = { projectNo: PROJECT }
    const status = async (user = FLOOR) => (await projectSheet.call(h.routes, 'GET', HANDOFF_PATH, { user, query })).body.data
    const press = (fromStepKey, expectedTargetId) => projectSheet.call(h.routes, 'POST', HANDOFF_ADVANCE_PATH, {
      user: FLOOR, body: { ...query, fromStepKey, ...(expectedTargetId && { expectedTargetId }) },
    })
    const { sheetId, objectId } = h.seedRegistryRow()
    await store.advance({ tenantId: TENANT, ...query, expectedStepIndex: 0, toStepIndex: 1, actor: FLOOR.id })
    const owed = await status()
    assert.equal(owed.resendableStepKey, 'prep_entry')
    assert.ok(owed.expectedTargetId)
    assert.notEqual(owed.expectedTargetId, h.registryRows()[0].id)
    assert.equal((await status()).expectedTargetId, owed.expectedTargetId)
    assert.equal((await status({ ...READ_ONLY, id: FLOOR.id })).expectedTargetId, null)
    assert.equal((await status(WORKBENCH_ADMIN)).expectedTargetId, null)
    db.rowsOf(HANDOFF_TABLE).splice(0)
    h.registryRows()[0].id = 'replacement'
    const key = h.provisioning.getFieldId(h.staging, objectId, 'projectNo')
    await h.records.createRecord({ sheetId, data: { [key]: PROJECT } })
    const current = await status()
    assert.ok(current.expectedTargetId)
    assert.notEqual(current.expectedTargetId, 'replacement')
    assert.notEqual(current.expectedTargetId, owed.expectedTargetId)
    assert.equal((await status(PULLER)).expectedTargetId, current.expectedTargetId)
    assert.equal((await status(WORKBENCH_ADMIN)).expectedTargetId, null)
    const get = h.projectTargetStore.get
    h.projectTargetStore.get = input => {
      assert.ok(locked)
      return get(input)
    }
    for (const id of [undefined, owed.expectedTargetId, 'replacement']) {
      const stale = await press(owed.resendableStepKey, id)
      assert.equal(stale.statusCode, 409)
      assert.equal(stale.body.error.code, 'STOCK_PREPARATION_PROJECT_RELOAD_REQUIRED')
    }
    assert.deepEqual(db.rowsOf(HANDOFF_TABLE), [])
    assert.equal(sent, 0)
    assert.equal(h.auditAppends.length, 0)
    assert.equal((await press(current.currentStepKey, current.expectedTargetId)).body.data.changed, true)
    assert.equal(sent, 1)
    assert.equal(locked, false)
  } finally { h.restore() }
})

test('a rebuilt sheet starts without prior exports or lost hops, then keeps its own history across archive and restore', async () => {
  const db = projectSheet.makeMemoryDb()
  const h = mount({
    configExtras: {
      stockPreparationHandoff: {
        tenantId: TENANT,
        steps: [{ key: 'prep_entry', handlerUserIds: [FLOOR.id] }, { key: 'final_review', handlerUserIds: [PULLER.id] }],
        notify: { groupDestinationId: 'group' },
        terminal: { groupDestinationIds: ['warehouse', 'purchasing'] },
      },
    },
    serviceExtras: { stockPreparationHandoffStore: createStockPreparationHandoffStore({ db }) },
  })
  try {
    h.services.stockPreparationAuditStore.list = createStockPreparationAuditStore({ db }).list
    const rows = db.rowsOf(AUDIT_TABLE)
    const scope = { tenant_id: TENANT, project_id: PROJECT }
    const exported = { ...scope, action: 'prep_line_export', mode: 'export' }
    const lost = { ...scope, action: 'handoff_advance', mode: 'notification_lost' }
    const deleted = { ...scope, action: 'project_delete', mode: 'confirmed' }
    // The old sheet, registration and cursor are gone. Only the audit survives both deletions.
    rows.push(
      { ...deleted, created_at: '2026-09-30T00:00:00Z' },
      { ...exported, created_at: '2026-10-01T00:00:00Z' },
      { ...lost, created_at: '2026-10-01T00:00:00Z', detail: { lostStepIndex: 0 } },
      { ...deleted, created_at: '2026-10-02T00:00:00Z' },
    )
    const params = { projectNo: PROJECT }
    const created = await projectSheet.call(h.routes, 'POST', TARGET_PATH, { user: PULLER, params, body: {} })
    assert.equal(created.statusCode, 201)
    const { sheetId, objectId } = created.body.data
    const fid = key => h.provisioning.getFieldId(h.staging, objectId, key)
    await h.records.createRecord({ sheetId, data: { [fid('projectNo')]: PROJECT, [fid('active')]: true, [fid('idempotencyKey')]: 'line' } })
    const status = async () => {
      const board = await projectSheet.call(h.routes, 'GET', BOARD_PATH, { user: FLOOR, params })
      const handoff = await projectSheet.call(h.routes, 'GET', HANDOFF_PATH, { user: FLOOR, query: params })
      assert.equal(board.statusCode, 200)
      assert.equal(board.body.data.pulledRowCount, 1)
      assert.equal(handoff.statusCode, 200)
      assert.equal(handoff.body.data.stepIndex, 0)
      assert.equal(handoff.body.data.isCurrentHandler, true)
      return [board.body.data.lastExportAt, handoff.body.data.lostStepKeys]
    }
    assert.deepEqual(await status(), [null, []])
    const current = '2026-10-10T00:00:00Z'
    rows.push(
      { ...exported, created_at: current },
      { ...lost, created_at: current, detail: { lostStepIndex: 1 } },
      { ...deleted, mode: 'failed', created_at: '2026-10-11T00:00:00Z' },
    )
    const beforeArchive = h.auditAppends.length
    assert.equal((await archive(h, PULLER)).statusCode, 200)
    assert.equal((await restore(h, PULLER)).statusCode, 200)
    // The harness captures appends separately. Include both lifecycle events in the read fixture.
    for (const { action, mode } of h.auditAppends.slice(beforeArchive)) {
      rows.push({ ...scope, action, mode, created_at: '2026-10-12T00:00:00Z' })
    }
    assert.deepEqual(await status(), [current, ['final_review']])
    const history = await projectSheet.call(h.routes, 'GET', '/api/integration/stock-preparation/audit', {
      user: PLATFORM_ADMIN, query: { tenantId: TENANT, projectId: PROJECT },
    })
    assert.equal(history.statusCode, 200)
    const entries = history.body.data.entries
    assert.deepEqual(entries.filter(e => e.action === 'prep_line_export').map(e => e.createdAt), [current, '2026-10-01T00:00:00Z'])
    assert.deepEqual(entries.filter(e => e.mode === 'notification_lost').map(e => e.detail.lostStepIndex), [1, 0])
    assert.equal(entries.filter(e => e.action === 'project_delete' && e.mode === 'confirmed').length, 2)
  } finally { h.restore() }
})

test('A-08 the §6 route table on one archived project: every write row refuses 409 ARCHIVED with no effect; every read row answers exactly as before the archive', async () => {
  const handoffCalls = []
  const handoffStore = {
    async get() { handoffCalls.push('get'); return null },
    async advance() { handoffCalls.push('advance'); throw new Error('unexpected handoff advance') },
    async claimNotification() { handoffCalls.push('claimNotification'); throw new Error('unexpected handoff claim') },
  }
  const previousMvp = process.env[MVP_PERSIST_ENV]
  process.env[MVP_PERSIST_ENV] = 'true'
  const h = mount({
    // 人工补充行 B4: the switch reads the key column through the host's per-field read port.
    fieldReads: true,
    configExtras: {
      stockPreparationHandoff: {
        tenantId: TENANT,
        steps: [{ key: 'prep_entry', handlerUserIds: [PLATFORM_ADMIN.id] }],
        notify: { groupDestinationId: 'dest-prep-s4' },
        terminal: { groupDestinationIds: ['dest-warehouse-s4'], exportPath: '/stock-prep' },
      },
    },
    serviceExtras: {
      stockPreparationHandoffStore: handoffStore,
      stockPreparationConfirmationDecisionLease: { async acquire() { return { leaseId: 'lease_s4' } }, async release() { return true }, async renew() { return true } },
      stockPreparationXlsxExport: { async buildWorkbookBuffer() { return Buffer.from('xlsx-synthetic') } },
    },
  })
  try {
    const { sheetId, objectId } = h.seedRegistryRow(PROJECT)
    // One material row in THIS project's sheet, so the export has something to export.
    const fid = (fieldId) => h.provisioning.getFieldId(h.staging, objectId, fieldId)
    await h.records.createRecord({ sheetId, data: { [fid('projectNo')]: PROJECT, [fid('active')]: true, [fid('idempotencyKey')]: 'idem-s4-1' } })
    const projectTarget = { sheetId, objectId, fieldIdMap: {} }
    await seedPlannedExpansionJob(h, { jobId: 'job-s4-apply', target: projectTarget })
    const jobParams = (jobId, applyJobId) => ({ actionId: ACTION_ID, jobId, ...(applyJobId ? { applyJobId } : {}) })
    // An apply job approved while the project was ACTIVE — the archive must stop its run.
    const approved = await projectSheet.call(h.routes, 'POST', APPLY_START_PATH, { user: PLATFORM_ADMIN, params: jobParams('job-s4-apply'), body: { confirm: { acceptManualConfirmHold: true } }, query: { tenantId: TENANT } })
    assert.equal(approved.statusCode, 202, JSON.stringify(approved.body))
    const applyJobId = approved.body.data.jobId
    // Expanded AFTER that approval (P1-b: an expansion observed before it would now be stale).
    await seedPlannedExpansionJob(h, { jobId: 'job-s4-plan', target: projectTarget })

    // THE READ ROWS, BEFORE: 看板, 导出, 交接状态, conflict-policies list.
    const reads = {
      board: () => projectSheet.call(h.routes, 'GET', BOARD_PATH, { user: FLOOR, params: { projectNo: PROJECT }, query: { tenantId: TENANT } }),
      export: () => projectSheet.call(h.routes, 'GET', EXPORT_PATH, { user: FLOOR, query: { projectNo: PROJECT } }),
      handoffStatus: () => projectSheet.call(h.routes, 'GET', HANDOFF_PATH, { user: FLOOR, query: { projectNo: PROJECT } }),
      policiesList: () => projectSheet.call(h.routes, 'GET', POLICIES_PATH, { user: PLATFORM_ADMIN, params: { actionId: ACTION_ID }, query: { tenantId: TENANT, projectNo: PROJECT } }),
    }
    const before = {}
    const beforeFull = {}
    for (const [label, run] of Object.entries(reads)) {
      const res = await run()
      before[label] = outcome(res)
      if (label === 'export') assert.match(res.headers['Content-Disposition'], EXPORT_DISPOSITION_RE, 'export (before): the filename has the shape the mask expects')
      beforeFull[label] = fullAnswer(res)
    }
    assert.equal(before.board, '200:ok', `the board answers while active: ${before.board}`)
    assert.equal(before.export, '200:ok', `the export answers while active: ${before.export}`)
    assert.equal(before.handoffStatus, '200:ok')
    assert.equal(before.policiesList, '200:ok')
    const targetBefore = await getTarget(h, FLOOR)
    assert.equal(targetBefore.statusCode, 200)
    // 人工补充行 B4: the switch READ, before (ADMIN; the key column carries no switch yet → allowed by default).
    const manualRowsRead = () => projectSheet.call(h.routes, 'GET', MANUAL_ROWS_PATH, { user: WORKBENCH_ADMIN, params: { projectNo: PROJECT }, query: { tenantId: TENANT } })
    const switchBefore = await manualRowsRead()
    assert.equal(switchBefore.statusCode, 200, JSON.stringify(switchBefore.body))
    assert.equal(switchBefore.body.data.status, 'active')
    assert.equal(switchBefore.body.data.policy, 'allowed')
    assert.equal(switchBefore.body.data.may.set, true)
    const turn = await projectSheet.call(h.routes, 'GET', HANDOFF_PATH, { user: PLATFORM_ADMIN, query: { projectNo: PROJECT } })

    // ARCHIVE.
    const archived = await archive(h, PULLER)
    assert.equal(archived.statusCode, 200, JSON.stringify(archived.body))
    const auditAfterArchive = h.auditAppends.length
    const recordWrites = () => h.records.calls.filter((call) => call[0] === 'createRecord' || call[0] === 'patchRecord').length
    const writesBefore = recordWrites()
    h.provisioning.calls.length = 0

    // THE WRITE ROWS — 建表、dry-run、apply、大 BOM、reconcile、mvp-persist、conflict-policies 写、结转、交接推进.
    const writes = [
      ['create', () => projectSheet.call(h.routes, 'POST', TARGET_PATH, { user: PULLER, params: { projectNo: PROJECT }, body: {} })],
      ['dry-run', () => dryRun(h)],
      ['apply', () => projectSheet.call(h.routes, 'POST', APPLY_PATH, { user: PULLER, params: { actionId: ACTION_ID }, body: { parameters: { projectNo: PROJECT } }, query: { tenantId: TENANT } })],
      ['reconcile', () => projectSheet.call(h.routes, 'POST', RECONCILE_PATH, { user: PLATFORM_ADMIN, params: { actionId: ACTION_ID }, body: { parameters: { projectNo: PROJECT } } })],
      ['mvp-persist', () => projectSheet.call(h.routes, 'POST', MVP_PERSIST_PATH, { user: PLATFORM_ADMIN, params: { actionId: ACTION_ID }, body: { parameters: { projectNo: PROJECT } } })],
      ['large-bom expansion-start', () => projectSheet.call(h.routes, 'POST', JOBS_PATH, { user: PULLER, params: { actionId: ACTION_ID }, body: { parameters: { projectNo: PROJECT } }, query: { tenantId: TENANT } })],
      ['large-bom plan', () => projectSheet.call(h.routes, 'POST', PLAN_PATH, { user: PLATFORM_ADMIN, params: jobParams('job-s4-plan'), body: {}, query: { tenantId: TENANT } })],
      ['large-bom apply-start', () => projectSheet.call(h.routes, 'POST', APPLY_START_PATH, { user: PLATFORM_ADMIN, params: jobParams('job-s4-plan'), body: { confirm: { acceptManualConfirmHold: true } }, query: { tenantId: TENANT } })],
      ['large-bom apply-run', () => projectSheet.call(h.routes, 'POST', APPLY_RUN_PATH, { user: PLATFORM_ADMIN, params: jobParams('job-s4-apply', applyJobId), body: {}, query: { tenantId: TENANT } })],
      ['conflict-policies save', () => projectSheet.call(h.routes, 'PUT', POLICIES_PATH, { user: PLATFORM_ADMIN, params: { actionId: ACTION_ID }, body: {}, query: { tenantId: TENANT, projectNo: PROJECT } })],
      ['conflict-policies delete', () => projectSheet.call(h.routes, 'DELETE', POLICIES_PATH, { user: PLATFORM_ADMIN, params: { actionId: ACTION_ID }, body: {}, query: { tenantId: TENANT, projectNo: PROJECT } })],
      ['carry confirm', () => projectSheet.call(h.routes, 'POST', CARRY_PATH, { user: PLATFORM_ADMIN, body: { decision: { idempotencyKey: JSON.stringify({ projectNo: PROJECT }) } } })],
      ['handoff advance', () => projectSheet.call(h.routes, 'POST', HANDOFF_ADVANCE_PATH, { user: PLATFORM_ADMIN, body: { projectNo: PROJECT, fromStepKey: 'prep_entry', expectedTargetId: turn.body.data.expectedTargetId } })],
      // 人工补充行 B4 (ADR §4): the switch SET — 「已归档时 POST 回 409」 — with a well-formed, confirmed body.
      ['manual-rows switch', () => projectSheet.call(h.routes, 'POST', MANUAL_ROWS_PATH, { user: WORKBENCH_ADMIN, params: { projectNo: PROJECT }, body: { confirmProjectNo: PROJECT, policy: 'disabled' } })],
    ]
    for (const [label, run] of writes) {
      const res = await run()
      assert.equal(res.statusCode, 409, `${label}: ${JSON.stringify(res.body)}`)
      assert.equal(res.body.error.code, 'STOCK_PREPARATION_PROJECT_ARCHIVED', label)
      assert.deepEqual({ ...res.body.error.details }, { field: 'projectNo' }, `${label}: values-free details`)
    }
    assert.equal(h.auditAppends.length, auditAfterArchive, 'no write row wrote an audit row')
    assert.equal(recordWrites(), writesBefore, 'no record was created or patched')
    assert.ok(!h.provisioning.calls.some((call) => call[0] === 'ensureObject' || call[0] === 'grantSheetRoleWrite'), 'no sheet provisioned, no grant')
    assert.ok(!h.provisioning.calls.some((call) => call[0] === 'patchObjectFieldProperty' || call[0] === 'getObjectField'), 'the switch SET read and patched no field property')
    assert.ok(!handoffCalls.includes('advance') && !handoffCalls.includes('claimNotification'), 'the handoff cursor did not move and nobody was notified')
    const applyJob = await h.context.storage.get(largeBomJobs.__internals.checkpointApplyJobKey({ ...JOB_SCOPE, actionId: ACTION_ID, applyJobId }))
    assert.equal(applyJob.status, 'queued', 'the approved apply job did not run a chunk')
    assert.equal(applyJob.checkpoint.nextDecisionIndex, 0)

    // THE READ ROWS, AFTER: byte-identical to what they answered before the archive (status, body,
    // headers, the exported workbook).
    for (const [label, run] of Object.entries(reads)) {
      const res = await run()
      assert.equal(outcome(res), before[label], `${label} answers exactly as before the archive`)
      if (label === 'export') assert.match(res.headers['Content-Disposition'], EXPORT_DISPOSITION_RE, 'export (after): the filename has the shape the mask expects')
      assert.equal(fullAnswer(res), beforeFull[label], `${label}: the whole answer is byte-identical`)
    }
    // GET target still reads; only the lifecycle fields move.
    const target = await getTarget(h, FLOOR)
    assert.equal(target.statusCode, 200)
    assert.equal(target.body.data.status, 'archived')
    const withoutLifecycle = (data) => {
      const { status: _status, archivedAt: _archivedAt, may: _may, ...rest } = data
      return rest
    }
    assert.deepEqual(withoutLifecycle(target.body.data), withoutLifecycle(targetBefore.body.data), 'GET target: only status, archivedAt and may.* change')
    assert.notEqual(target.body.data.archivedAt, targetBefore.body.data.archivedAt)
    // 人工补充行 B4 (ADR §4 「GET 照常回答」): the switch READ still answers; only status and may.set move.
    const switchAfter = await manualRowsRead()
    assert.equal(switchAfter.statusCode, 200, JSON.stringify(switchAfter.body))
    assert.equal(switchAfter.body.data.status, 'archived')
    assert.equal(switchAfter.body.data.may.set, false)
    const withoutSwitchLifecycle = (data) => {
      const { status: _status, may: _may, ...rest } = data
      return rest
    }
    assert.deepEqual(withoutSwitchLifecycle(switchAfter.body.data), withoutSwitchLifecycle(switchBefore.body.data), 'the switch READ: only status and may.* change')

    // RESTORE → the same lane is open again (positive control for every 409 above).
    assert.equal((await restore(h, PULLER)).statusCode, 200)
    // Both lifecycle leases advanced the epoch. A fresh expansion can plan, the old one is stale.
    const plan = jobId => projectSheet.call(h.routes, 'POST', PLAN_PATH, { user: PLATFORM_ADMIN, params: jobParams(jobId), body: {}, query: { tenantId: TENANT } })
    const stale = await plan('job-s4-plan')
    assert.equal(stale.statusCode, 409)
    assert.equal(stale.body.error.code, 'STOCK_PREP_PROJECT_PLAN_SUPERSEDED')
    assert.equal(stale.body.error.details.reason, 'expansion_stale')
    await seedPlannedExpansionJob(h, { jobId: 'job-s4-restored', target: projectTarget })
    assert.equal((await plan('job-s4-restored')).statusCode, 200)
    assert.equal((await dryRun(h)).statusCode, 200)
  } finally {
    h.restore()
    if (previousMvp === undefined) delete process.env[MVP_PERSIST_ENV]
    else process.env[MVP_PERSIST_ENV] = previousMvp
  }
})

test('A-10 (fix round 1) the create-replay race: an archive after the unlocked read → 409 ARCHIVED, nothing healed; an archive during the heal waits for it', async () => {
  const create = (h) => projectSheet.call(h.routes, 'POST', TARGET_PATH, { user: PULLER, params: { projectNo: PROJECT }, body: {} })
  const packWrites = (h) => h.db.calls.filter((call) => call.startsWith(`upsertOne:${projectSheet.PACK_INSTALL_TABLE}`) || call.startsWith(`insertOne:${projectSheet.PACK_INSTALL_TABLE}`)).length

  // (a) The route's FIRST registry read (outside any lock) answers ACTIVE; a real archive, through its
  // own route, commits immediately after it — the window the locked re-check exists to close.
  let h = mount({ grantRoleIds: ['stock-prep_frontline'] })
  try {
    h.seedRegistryRow(PROJECT)
    const unlockedRead = h.db.selectOne
    let raced = false
    h.db.selectOne = async (table, where) => {
      const row = await unlockedRead.call(h.db, table, where)
      if (!raced && table === projectSheet.PROJECT_TARGET_TABLE && row && row.status === 'active') {
        raced = true
        const snapshot = { ...row }
        const archived = await archive(h, PULLER)
        assert.equal(archived.statusCode, 200, `the racing archive commits: ${JSON.stringify(archived.body)}`)
        return snapshot
      }
      return row
    }
    const res = await create(h)
    assert.ok(raced, 'the interleaving was forced')
    assert.equal(res.statusCode, 409, JSON.stringify(res.body))
    assert.equal(res.body.error.code, 'STOCK_PREPARATION_PROJECT_ARCHIVED')
    assert.deepEqual({ ...res.body.error.details }, { field: 'projectNo' })
    assert.deepEqual(h.provisioning.grantCalls, [], 'the G1 grant was NOT re-run on the archived sheet')
    assert.ok(!h.provisioning.calls.some((call) => ['ensureMissingObjectFields', 'patchObjectFieldProperty', 'ensureObject'].includes(call[0])), 'no pack or sheet write')
    assert.equal(packWrites(h), 0, 'no pack ledger write')
    assert.deepEqual(h.auditAppends.map((entry) => entry.action), ['project_target_archive'], 'only the archive is audited')
    assert.equal(h.registryRows()[0].status, 'archived')
  } finally { h.restore() }

  // (b) The replay is INSIDE its heal (the G1 grant port is mid-call) when an archive arrives: the
  // archive must wait for the per-tenant lock the replay holds, then archive.
  h = mount({ grantRoleIds: ['stock-prep_frontline'] })
  try {
    h.seedRegistryRow(PROJECT)
    const grantPort = h.provisioning.grantSheetRoleWrite
    let archiveInFlight = null
    let statusWhileHealing = null
    h.provisioning.grantSheetRoleWrite = async (input) => {
      if (!archiveInFlight) {
        archiveInFlight = archive(h, PULLER)
        for (let turn = 0; turn < 20; turn += 1) await new Promise((resolve) => { setImmediate(resolve) })
        statusWhileHealing = h.registryRows()[0].status
      }
      return grantPort.call(h.provisioning, input)
    }
    const replay = await create(h)
    assert.equal(replay.statusCode, 200, JSON.stringify(replay.body))
    assert.equal(replay.body.data.created, false)
    assert.equal(statusWhileHealing, 'active', 'the archive did not slip in while the replay was healing')
    const archived = await archiveInFlight
    assert.equal(archived.statusCode, 200, `the archive then goes through: ${JSON.stringify(archived.body)}`)
    assert.equal(h.registryRows()[0].status, 'archived')
    assert.deepEqual(h.auditAppends.map((entry) => entry.action), ['project_target_grant', 'project_target_archive'], 'the heal finished (and was audited) before the archive')
  } finally { h.restore() }
})

const expireLease = (h, scopeKey, time = 0) => h.lockDb.updateRow(swlLockLib.PROJECT_WRITE_LOCK_TABLE,
  { lease_expires_at: new Date(time).toISOString() }, { scope_key: scopeKey })

test('A-11 archive and restore refuse a live or grace-period writer, then take over an abandoned lease', async () => {
  for (const run of [archive, restore]) {
    const h = mount()
    try {
      const { sheetId } = h.seedRegistryRow(PROJECT, { archived: run === restore })
      const key = h.projectWriteLock.scopeKeyFor(sheetId)
      await h.projectWriteLock.acquire(key, { purpose: 'large_apply_chunk', tenantId: TENANT })
      for (const inGrace of [false, true]) {
        if (inGrace) await expireLease(h, key, Date.now() - 1000)
        const res = await run(h, PULLER)
        assert.equal(res.statusCode, 409)
        assert.equal(res.body.error.code, 'STOCK_PREP_PROJECT_WRITE_LOCKED')
        assert.ok(![PROJECT, TENANT, sheetId].some(value => JSON.stringify(res.body).includes(value)))
        assert.equal(h.registryRows()[0].status, run === restore ? 'archived' : 'active')
        assert.equal(h.auditAppends.length, 0)
      }
      await expireLease(h, key)
      assert.equal((await run(h, PULLER)).statusCode, 200)
      const state = await h.projectWriteLock.readState(key)
      assert.equal(state.lastInterruptedPurpose, 'large_apply_chunk')
      assert.equal(state.leaseHeld, false)
      assert.equal(h.auditAppends.length, 1)
    } finally { h.restore() }
  }
})

test('A-12 archive and restore fail closed without the write lock service', async () => {
  const h = mount({ serviceExtras: { stockPreparationProjectWriteLock: null } })
  try {
    h.seedRegistryRow(PROJECT)
    h.seedRegistryRow(OTHER_PROJECT, { archived: true })
    for (const [run, no] of [[archive, PROJECT], [restore, OTHER_PROJECT]]) {
      const res = await run(h, PULLER, no)
      assert.equal(res.statusCode, 501)
      assert.equal(res.body.error.code, 'STOCK_PREP_PROJECT_WRITE_LOCK_UNAVAILABLE')
    }
    assert.deepEqual(h.registryRows().map(row => row.status), ['active', 'archived'])
    assert.equal(h.auditAppends.length, 0)
  } finally { h.restore() }
})

test('A-13 a lifecycle lease taken over while waiting for the tenant lock cannot change the registry', async () => {
  const h = mount()
  try {
    const { sheetId } = h.seedRegistryRow(PROJECT)
    const key = h.projectWriteLock.scopeKeyFor(sheetId)
    const transaction = h.db.transaction
    h.db.transaction = fn => transaction(async trx => {
      const take = trx.advisoryXactLock
      trx.advisoryXactLock = async name => {
        await expireLease(h, key)
        await h.projectWriteLock.acquire(key, { purpose: 'small_apply', tenantId: TENANT })
        await take(name)
      }
      return fn(trx)
    })
    const res = await archive(h, PULLER)
    assert.equal(res.statusCode, 409)
    assert.equal(res.body.error.code, 'STOCK_PREP_PROJECT_WRITE_LEASE_LOST')
    assert.equal(h.registryRows()[0].status, 'active')
    assert.equal(h.auditAppends.length, 0)
    assert.equal((await h.projectWriteLock.readState(key)).leasePurpose, 'small_apply')
  } finally { h.restore() }
})

test('A-14 carry rechecks the project after acquiring the lease, before reading or patching records', async () => {
  const h = mount()
  try {
    const { sheetId, objectId } = h.seedRegistryRow(PROJECT)
    const componentSourceId = 'component'
    const key = step => JSON.stringify({ projectNo: PROJECT, componentSourceId, parentSourceId: null, path: [step, componentSourceId] })
    const decision = {
      decision: 'carry_via_confirm', idempotencyKey: key('new'), sourceIdempotencyKey: key('old'),
      componentSourceId, carryKey: 'component_source_id', manualRowReattach: 'propose_confirm',
      carryFields: ['notes'], writeVia: 'k2_confirm', requiresConfirm: true, carry: true,
    }
    for (const [step, active] of [['old', false], ['new', true]]) {
      const row = { projectNo: PROJECT, componentSourceId, active, idempotencyKey: key(step) }
      if (!active) row.notes = 'synthetic'
      const data = Object.fromEntries(Object.entries(row).map(([field, value]) => [h.provisioning.getFieldId(h.staging, objectId, field), value]))
      await h.records.createRecord({ sheetId, data })
    }
    h.records.calls.length = 0
    h.lockDb.pauses.selectOne = async () => {
      delete h.lockDb.pauses.selectOne
      assert.equal((await archive(h, PULLER)).statusCode, 200)
    }
    const carry = () => projectSheet.call(h.routes, 'POST', CARRY_PATH, { user: PLATFORM_ADMIN, body: { decision } })
    const res = await carry()
    assert.equal(h.registryRows()[0].status, 'archived')
    assert.equal(res.statusCode, 409)
    assert.equal(res.body.error.code, 'STOCK_PREPARATION_PROJECT_ARCHIVED')
    assert.equal(h.records.calls.length, 0)
    assert.equal((await h.projectWriteLock.readState(h.projectWriteLock.scopeKeyFor(sheetId))).leaseHeld, false)
    assert.equal((await restore(h, PULLER)).statusCode, 200)
    assert.equal((await carry()).statusCode, 200)
    assert.equal(h.records.calls.filter(([op]) => op === 'patchRecord').length, 1)
  } finally { h.restore() }
})

test('A-15 manual writer blocks the registration after the lease row is pinned; timeout is busy and releases the lease', async () => {
  const h = mount()
  try {
    const { sheetId } = h.seedRegistryRow(PROJECT)
    const readLocked = h.db.selectOneForUpdate
    const order = []
    h.db.selectOneForUpdate = async (table, where) => {
      order.push(table)
      if (table === projectSheet.PROJECT_TARGET_TABLE) throw Object.assign(new Error('synthetic timeout'), { code: '55P03' })
      return readLocked(table, where)
    }
    const res = await archive(h, PULLER)
    assert.deepEqual(order, [swlLockLib.PROJECT_WRITE_LOCK_TABLE, projectSheet.PROJECT_TARGET_TABLE])
    assert.equal(res.statusCode, 409)
    assert.equal(res.body.error.code, 'STOCK_PREP_PROJECT_WRITE_LOCKED')
    assert.equal(h.registryRows()[0].status, 'active')
    assert.equal(h.auditAppends.length, 0)
    assert.equal((await h.projectWriteLock.readState(h.projectWriteLock.scopeKeyFor(sheetId))).leaseHeld, false)
  } finally { h.restore() }
})

test('A-16 selected dispatch excludes only its own project sheet', async () => {
  const h = mount()
  try {
    const { sheetId } = h.seedRegistryRow(PROJECT)
    h.seedRegistryRow(OTHER_PROJECT)
    const { withSelectedDispatchWriteFence } = require('../lib/stock-preparation-selected-dispatch-service.cjs')
    const dispatch = withSelectedDispatchWriteFence(h.projectWriteLock, fence => fence)
    await dispatch({ ctx: { scope: { tenantId: TENANT, sheetId } }, operationId: 'synthetic' }, async () => {
      const busy = await archive(h, PULLER)
      assert.equal(busy.statusCode, 409)
      assert.equal(busy.body.error.code, 'STOCK_PREP_PROJECT_WRITE_LOCKED')
      assert.equal((await archive(h, PULLER, OTHER_PROJECT)).statusCode, 200)
    })
    assert.deepEqual(h.registryRows().map(row => row.status), ['active', 'archived'])
  } finally { h.restore() }
})

// ── A-09: confirm 裁决 on the ledger substrate ─────────────────────────────────────────────────────

const STAGING = `${TENANT}:integration-core`
const LEDGER_SHEET = 'sheet_s4_confirmation_decisions'
const DECISION_ID = 'decision_s4_1'
const FINGERPRINT = 'sha16:0123456789abcdef'

function mountLedger({ switchOn = true, registryGetFails = false } = {}) {
  const routes = new Map()
  const auditAppends = []
  const row = physicalRow(STAGING, LEDGER_OBJECT_ID, {
    decisionId: DECISION_ID,
    projectNo: PROJECT,
    conflictType: FIRST_CUT_CONFLICT_TYPE,
    status: STATUSES.PENDING,
    inputFingerprint: FINGERPRINT,
    sourceRevision: 'rev-s4',
  }, 'rec_s4_1')
  row.sheetId = LEDGER_SHEET
  const records = makeStrictRecordsApi({ stagingProjectId: STAGING, objectIdBySheetId: { [LEDGER_SHEET]: LEDGER_OBJECT_ID }, rowsBySheet: { [LEDGER_SHEET]: [row] } })
  const provisioning = {
    ...makeFakeProvisioning({ stagingProjectId: STAGING, sheetIdByObjectId: { [LEDGER_OBJECT_ID]: LEDGER_SHEET } }),
    async ensureObject() { throw new Error('unexpected provisioning write: ensureObject') },
  }
  const db = projectSheet.makeMemoryDb()
  const store = createStockPreparationProjectTargetStore({ db })
  const services = {}
  for (const [name, methods] of Object.entries({
    externalSystemRegistry: ['upsertExternalSystem', 'getExternalSystem', 'getExternalSystemForAdapter', 'deleteExternalSystem', 'listExternalSystems'],
    adapterRegistry: ['createAdapter', 'listAdapterKinds'],
    pipelineRegistry: ['upsertPipeline', 'getPipeline', 'listPipelines', 'listPipelineRuns'],
    pipelineRunner: ['runPipeline'],
    deadLetterStore: ['listDeadLetters'],
    stagingInstaller: ['installStaging', 'listStagingDescriptors'],
    templateRegistry: ['upsertTemplate', 'getTemplate', 'listTemplates', 'deleteTemplate', 'instantiateTemplate'],
    readSourceConfigStore: ['saveVersion', 'list', 'get', 'approve', 'retire', 'listAudit', 'getForRuntime'],
    readSourceCompositionConfigStore: ['saveVersion', 'list', 'get', 'approve', 'retire', 'listAudit', 'getForRuntime'],
    bridgeAgentChecklistStore: ['saveVersion', 'approve', 'retire', 'getForApply'],
  })) {
    services[name] = {}
    for (const method of methods) services[name][method] = async () => { throw new Error(`unexpected service call: ${method}`) }
  }
  services.stockPreparationAuditStore = { async append(entry) { auditAppends.push(entry); return { ok: true } } }
  services.tenantPrincipalDirectory = { async verifyTenantMembership() { return { member: true } } }
  services.stockPreparationProjectTargetStore = registryGetFails
    ? { ...store, async get() { throw Object.assign(new Error('registry unreachable'), { status: 503, code: 'SYNTHETIC_REGISTRY_DOWN' }) } }
    : store
  const previous = process.env[PROJECT_SHEETS_ENABLED_ENV]
  if (switchOn) process.env[PROJECT_SHEETS_ENABLED_ENV] = 'true'
  else delete process.env[PROJECT_SHEETS_ENABLED_ENV]
  httpRoutes.registerIntegrationRoutes({
    context: { api: { http: { addRoute(method, routePath, handler) { routes.set(`${method.toUpperCase()} ${routePath}`, handler) } }, multitable: { provisioning, records } }, storage: new Map(), config: {} },
    services: withRefreshGovernance(services),
    logger: { info() {}, warn() {}, error() {} },
  })
  return {
    routes, auditAppends, records, db, store,
    registerProject(status) {
      db.rowsOf(projectSheet.PROJECT_TARGET_TABLE).push({ id: 'seed-ledger', tenant_id: TENANT, project_no: PROJECT, sheet_id: 'sheet_s4_ledger_project', object_id: 'plm_stock_preparation_sandbox_p_000000000000000000000000', status, archived_at: status === 'archived' ? new Date('2026-10-09T00:00:00Z') : null, created_at: new Date('2026-10-08T00:00:00Z') })
      db.calls.length = 0
    },
    restore() { if (previous === undefined) delete process.env[PROJECT_SHEETS_ENABLED_ENV]; else process.env[PROJECT_SHEETS_ENABLED_ENV] = previous },
  }
}

const confirmDecision = (m) => projectSheet.call(m.routes, 'POST', CONFIRM_PATH, {
  user: FLOOR,
  body: { decisionId: DECISION_ID, inputFingerprint: FINGERPRINT, resolutionAction: RESOLUTION_ACTIONS.KEEP_MULTIPLE_ROWS },
})
const ledgerStatus = (m) => m.records.rows(LEDGER_SHEET)[0].data[physicalFieldId(STAGING, LEDGER_OBJECT_ID, 'status')]

test('A-09 confirm 裁决: archived → 409 ARCHIVED with the ledger untouched; value read-back still answers; restore → confirms; switch off → never consulted; registry down → refused', async () => {
  // Switch ON, the decision's project ARCHIVED.
  let m = mountLedger()
  try {
    m.registerProject('archived')
    const res = await confirmDecision(m)
    assert.equal(res.statusCode, 409, JSON.stringify(res.body))
    assert.equal(res.body.error.code, 'STOCK_PREPARATION_PROJECT_ARCHIVED')
    assert.deepEqual({ ...res.body.error.details }, { field: 'projectNo' })
    assert.equal(m.records.patchCallCount, 0, 'the ledger was not patched (不改账本)')
    assert.equal(ledgerStatus(m), STATUSES.PENDING)
    assert.ok(m.db.calls.some((call) => call === `selectOne:${projectSheet.PROJECT_TARGET_TABLE}`), 'the registry was asked')
    // The intent row lands first, as for every refusal of this route ("audit row + error").
    assert.deepEqual(m.auditAppends.map((entry) => [entry.action, entry.mode, entry.projectId]), [['exception_resolve', 'confirmation_decision_requested', PROJECT]])
    // 录入值回读 is a read: it still answers on an archived project.
    const readBack = await projectSheet.call(m.routes, 'GET', VALUE_ENTRY_PATH, { user: FLOOR, query: { decisionId: DECISION_ID } })
    assert.equal(readBack.statusCode, 200, JSON.stringify(readBack.body))
    // RESTORE (the store's own transition) → the very same confirm goes through.
    await m.store.restore({ tenantId: TENANT, projectNo: PROJECT, expectedTargetId: 'seed-ledger', actorId: PULLER.id })
    const after = await confirmDecision(m)
    assert.equal(after.statusCode, 200, JSON.stringify(after.body))
    assert.equal(ledgerStatus(m), STATUSES.CONFIRMED)
  } finally { m.restore() }

  // An ACTIVE project, and a ledger row whose project the registry does not hold: unchanged (200).
  for (const status of ['active', null]) {
    m = mountLedger()
    try {
      if (status) m.registerProject(status)
      const res = await confirmDecision(m)
      assert.equal(res.statusCode, 200, `${status || 'unregistered'}: ${JSON.stringify(res.body)}`)
    } finally { m.restore() }
  }

  // Switch OFF: the registry is never consulted, the archived row notwithstanding — byte-identical.
  m = mountLedger({ switchOn: false })
  try {
    m.registerProject('archived')
    const res = await confirmDecision(m)
    assert.equal(res.statusCode, 200, JSON.stringify(res.body))
    assert.deepEqual(m.db.calls, [], 'switch off: no registry statement')
  } finally { m.restore() }

  // Switch ON and the registry unreachable: refused (fail-closed), the ledger untouched.
  m = mountLedger({ registryGetFails: true })
  try {
    const res = await confirmDecision(m)
    assert.equal(res.statusCode, 503, JSON.stringify(res.body))
    assert.equal(m.records.patchCallCount, 0)
  } finally { m.restore() }
})

// S3 follow-ups 2 (item 5): the fail-closed runner (support/fail-closed-suite-runner.cjs) — the same per-test loop
// and output lines, plus the exit sentinel and the per-test timeout: a hung test can never end this suite with exit 0.
require('./support/fail-closed-suite-runner.cjs').runFailClosedSuite('stock-preparation-project-target-archive.test.cjs', tests, { passLine: '✓ stock-preparation-project-target-archive' })
