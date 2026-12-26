'use strict'

// 一个项目一张备料表 — THE CALL-SITE GUARD (S1 of ADR adr-stock-prep-project-sheets-20261008 §3
// 「防止漏传」), in the form of stock-preparation-tenant-scoped-write-guard.test.cjs: a SOURCE scan of
// http-routes.cjs, because a route-level behaviour test can only see the lookups it drives.
//
// WHAT IT PINS. While the switch is on, `getTableAction` resolves the SHEET from the project
// registry, keyed by `projectNo`. A lookup that forgets the number would either be refused 400 by
// the overlay (harmless but a broken route) or — if it also declared a purpose the overlay skips —
// silently read the OLD mixed sheet. So:
//   C-01 every `tableActions.getTableAction(` call in the route source carries EITHER a `projectNo`
//        key OR an explicit `targetPurpose: 'source'` / `targetPurpose: 'readiness'`;
//   C-02 the SOURCE-only lookups are exactly the four the ADR names (overview list, source
//        preflight, source-binding picker, source-binding set) — pinned by handler, so a fifth
//        `'source'` must be argued here;
//   C-03 the READINESS lookups are exactly the five large-BOM job routes (they work on the stored
//        snapshot) plus the directory's switch-off probe — pinned by handler;
//   C-04 every write route the ADR lists runs the resolved-target tenant wall
//        (`assertResolvedProjectTargetTenancy(`) after its lookup — pinned by handler;
//   C-05 the registry construction wires `resolveProjectTarget` through
//        `resolveProjectTargetForAction` with a staging project derived from the lookup's tenant
//        and `undefined` (never a request projectId);
//   C-06 (R1) the three large-BOM routes that work on a STORED snapshot — plan, apply-start,
//        apply-run — look the registry up by the job's own projectNo and run
//        `assertLargeBomJobTargetMatchesProjectTarget(` on the stored target BEFORE any IO on it
//        (apply-run on both the expansion snapshot and the apply job's target, before the gate);
//   C-07 (R2) pin all lib callers of getTableAction. Preflight alone probes readiness without
//        a project. The host's original-row proof reads the locked registration by tenant and
//        project without a route or a second checkout (C-07b).
//   C-08 (E2b) `projectSheetGateFor` reads the switch live and the registry objectId from the
//        RESOLVED target, never a literal and never the deployment objectId.
//   C-09 (S2, R-36; fix round 1) the project-sheet CREATE reads the deployment's env binding (a
//        'readiness' lookup, never overlaid), plans AND pre-flights the customer packs (and the
//        tenant-claim door) BEFORE the cap read and provisioning, installs them AFTER provisioning
//        and BEFORE it registers — so a failed install leaves no registered row; the REPLAY heals the
//        G1 grant before it plans or heals the packs.
//   C-01 also rejects `projectNo: undefined` (key present, no value — E2e).
//   C-10 (S4, R-38) the two lifecycle handlers: PULL gate → switch → no IO before the switch; the
//        typed confirmation is checked (pure) BEFORE the scope and every await; the tenant comes
//        from the host-vouched scope; the store transition precedes the ONE audit append with the
//        088 action; and neither handler reaches the host — no provisioning, no records, no grant,
//        no table-action lookup — because archiving never touches the sheet.
//   C-11 (S4) the confirm route hands `confirmConfirmationDecision` the archived-project hook only
//        while the switch is on, the hook refuses 409 ARCHIVED from the registry keyed by the
//        verified tenant, and the module calls it on the located row BEFORE any state check or patch.
//   C-12 (S4 fix round 1) the create REPLAY heals only inside `store.withActiveRowLocked`: the grant
//        heal, the pack plan and the pack install all sit inside that callback (on the row the lock
//        re-read), and no replay heal call remains outside it.
//
// Mutation: delete `projectNo` from any one lookup, or change a `'source'` to `'write'`, or drop a
// wall call, and the corresponding check reds naming the handler.

const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
// R-69 1b-i: a delegating route handler's chain lives in the governed entry it calls; see the module.
const { governedEntrySourceFor } = require('./support/governed-entry-source.cjs')

const LIB = path.join(__dirname, '..', 'lib')
// Comments stripped BEFORE scanning so prose can neither satisfy nor trip a check.
const stripComments = (source) => source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '')
const SRC = fs.readFileSync(path.join(LIB, 'http-routes.cjs'), 'utf8')
const CODE = stripComments(SRC)
const PREFLIGHT_CODE = stripComments(fs.readFileSync(path.join(LIB, 'stock-preparation-preflight.cjs'), 'utf8'))

/** The handler (`    async NAME(req, res) {`) a source offset sits in, or null outside any handler. */
function handlerAt(offset, code = CODE) {
  const pattern = /\n {4}async ([A-Za-z0-9_$]+)\(req, res\) \{/g
  let current = null
  let match = pattern.exec(code)
  while (match && match.index < offset) {
    current = match[1]
    match = pattern.exec(code)
  }
  return current
}

/** Every `getTableAction(` call with its balanced argument text. */
function getTableActionCalls(code = CODE) {
  const calls = []
  const needle = 'getTableAction('
  let from = 0
  for (;;) {
    const at = code.indexOf(needle, from)
    if (at < 0) break
    let depth = 0
    let end = at + needle.length - 1
    for (let i = at + needle.length - 1; i < code.length; i += 1) {
      const ch = code[i]
      if (ch === '(') depth += 1
      if (ch === ')') {
        depth -= 1
        if (depth === 0) { end = i; break }
      }
    }
    const args = code.slice(at + needle.length, end)
    calls.push({ offset: at, handler: handlerAt(at, code), args })
    from = end
  }
  return calls
}

let passed = 0
let failed = 0
function check(name, fn) {
  try { fn(); passed += 1 } catch (error) { failed += 1; console.error(`FAIL: ${name}`); console.error(error && error.message ? error.message : error) }
}

const calls = getTableActionCalls().filter((call) => call.handler)
check('the scan finds the route lookups (derivation is not vacuous)', () => {
  assert.ok(calls.length >= 20, `expected at least 20 getTableAction lookups inside handlers, found ${calls.length}`)
})

const purposeOf = (args) => {
  const m = args.match(/targetPurpose:\s*'([a-z]+)'/)
  return m ? m[1] : null
}
// E2e: a key that is PRESENT but explicitly `undefined` is not a projectNo — the overlay would 400 it
// with the switch on, so a route written that way is a broken route the scan must not bless.
const carriesProjectNo = (args) => {
  if (/projectNo:\s*undefined\b/.test(args)) return false
  return /(^|[\s{,])projectNo\b/.test(args)
}

check('C-01 self-check (E2e): the projectNo predicate takes a shorthand or a valued key and rejects an explicit undefined', () => {
  assert.ok(carriesProjectNo('{ actionId, projectNo }'))
  assert.ok(carriesProjectNo("{ actionId, projectNo: firstString(x), targetPurpose: 'write' }"))
  assert.ok(carriesProjectNo('{\n  ...routeScope,\n  actionId,\n  projectNo: job.parameters && job.parameters.projectNo,\n}'))
  assert.ok(!carriesProjectNo('{ actionId, projectNo: undefined }'))
  assert.ok(!carriesProjectNo("{ actionId, projectNo: undefined, targetPurpose: 'write' }"))
  assert.ok(!carriesProjectNo("{ actionId, targetPurpose: 'write' }"))
})

check('C-01 every lookup carries projectNo or an explicit source / readiness purpose', () => {
  const offenders = calls
    .filter((call) => !(carriesProjectNo(call.args) || purposeOf(call.args) === 'source' || purposeOf(call.args) === 'readiness'))
    .map((call) => call.handler)
  assert.deepEqual(offenders, [], 'these handlers look up the table action without a projectNo and without declaring a source/readiness purpose')
})

check('C-02 the SOURCE-only lookups are exactly the four the ADR names', () => {
  const sourceHandlers = [...new Set(calls.filter((call) => purposeOf(call.args) === 'source').map((call) => call.handler))].sort()
  assert.deepEqual(sourceHandlers, [
    'integrationHubOverview',
    'stockPreparationSourceBindingGet',
    'stockPreparationSourceBindingSet',
    'stockPreparationSourcePreflight',
  ].sort())
  for (const call of calls.filter((c) => purposeOf(c.args) === 'source')) {
    assert.ok(!carriesProjectNo(call.args), `${call.handler}: a source-only lookup names no project`)
  }
})

check('C-03 the READINESS lookups are exactly the five large-BOM job routes and the directory probe', () => {
  const readinessHandlers = [...new Set(calls.filter((call) => purposeOf(call.args) === 'readiness').map((call) => call.handler))].sort()
  // (The plan route works on the stored snapshot; since R1 it looks the registry up by the job's
  // own projectNo with a 'read' purpose — C-06 — which is a project lookup, not a readiness probe.)
  assert.deepEqual(readinessHandlers, [
    'stockPreparationOperatorProjectDirectory',
    // S2 (R-36): the project-sheet create reads the DEPLOYMENT's own action (env target objectId +
    // declared ext band) to decide which customer packs the new sheet must carry. A 'readiness'
    // purpose is right — it is never overlaid, so it cannot resolve the project sheet it is about
    // to create — and C-09 pins where in the handler it runs.
    'stockPreparationProjectTargetCreate',
    'tableActionLargeBomApplyJobGet',
    'tableActionLargeBomApplyJobRun',
    'tableActionLargeBomApplyJobStart',
    'tableActionLargeBomExpansionJobCancel',
    'tableActionLargeBomExpansionJobGet',
  ].sort())
})

check('C-04 every ADR write route runs the resolved-target tenant wall after its lookup', () => {
  const WALLED = [
    'tableActionDryRun',
    'tableActionApply',
    'tableActionConfirmationDecisionsReconcile',
    'tableActionMvpPersist',
    'tableActionLargeBomExpansionJobStart',
    'tableActionConflictPoliciesList',
    'tableActionConflictPoliciesSave',
    'tableActionConflictPoliciesDelete',
  ]
  for (const handler of WALLED) {
    const start = CODE.indexOf(`    async ${handler}(req, res) {`)
    assert.notEqual(start, -1, `${handler} exists`)
    const end = CODE.indexOf('\n    },', start)
    // R-69 1b-i: `tableActionDryRun` is read with the governed entry it delegates to.
    const body = CODE.slice(start, end) + governedEntrySourceFor(CODE, handler)
    const lookupAt = body.indexOf('getTableAction(')
    const wallAt = body.indexOf('assertResolvedProjectTargetTenancy(')
    assert.notEqual(lookupAt, -1, `${handler}: has a lookup`)
    assert.notEqual(wallAt, -1, `${handler}: runs assertResolvedProjectTargetTenancy`)
    assert.ok(wallAt > lookupAt, `${handler}: the wall runs AFTER the lookup`)
  }
  // The large-BOM apply-run re-reads the registry per chunk (a WRITE lookup) and feeds the gate.
  const runStart = CODE.indexOf('    async tableActionLargeBomApplyJobRun(req, res) {')
  assert.notEqual(runStart, -1, 'the large-BOM apply-run handler exists')
  const runBody = CODE.slice(runStart, CODE.indexOf('\n    },', runStart))
  assert.match(runBody, /getTableAction\(\{[\s\S]*?projectNo: runExpansionJob\.parameters && runExpansionJob\.parameters\.projectNo,[\s\S]*?targetPurpose: 'write',/, 'apply-run re-resolves the registry row for the run')
  assert.match(runBody, /projectSheetGate: projectSheetGateFor\(runProjectAction\)/, 'apply-run builds its gate input from that re-read')
  // The small apply builds its gate input from the overlaid action.
  const applyStart = CODE.indexOf('    async tableActionApply(req, res) {')
  const applyBody = CODE.slice(applyStart, CODE.indexOf('\n    },', applyStart))
  assert.match(applyBody, /projectSheetGate: projectSheetGateFor\(action\)/, 'apply hands the gate the overlay marker')
})

check('C-05 the registry wires the overlay through resolveProjectTargetForAction with a tenant-derived staging project', () => {
  const wiring = CODE.slice(CODE.indexOf('const tableActions = createStockPreparationTableActionRegistry({'), CODE.indexOf('const customerPackCatalog = createCustomerPackCatalog({'))
  // S2: the resolver also receives the looked-up action's declared ext band (server config, from the
  // registry), and hands it to the binding — never anything from the request.
  assert.match(wiring, /resolveProjectTarget: stockPreparationProjectTargets\s*\?\s*async \(\{ tenantId, projectNo, targetPurpose, extensionFieldIds \}\) => resolveProjectTargetForAction\(\{/)
  assert.match(wiring, /\n\s*extensionFieldIds,\n\s*env: process\.env,/, 'the resolver forwards the band it was handed, verbatim')
  assert.match(wiring, /projectId: resolveIntegrationStagingProjectId\(tenantId, undefined\)/)
  assert.ok(!/projectId: resolveIntegrationStagingProjectId\(tenantId, [^u]/.test(wiring), 'never a request projectId')
  assert.match(wiring, /env: process\.env/, 'the switch is read per call, from the live environment')
})

check('C-06 (R1) the three snapshot-driven large-BOM routes refuse a stale job target before any IO on it', () => {
  const ROUTES = {
    // S4 (R-38): the plan's lookup became a WRITE purpose — ADR §6 puts 大 BOM with dry-run / apply,
    // so an archived project refuses 409 ARCHIVED at the plan instead of planning a write.
    tableActionLargeBomExpansionJobPlan: { projectNo: 'job.parameters && job.parameters.projectNo', purpose: 'write', targets: ['action.target'] },
    tableActionLargeBomApplyJobStart: { projectNo: 'expansionJob.parameters && expansionJob.parameters.projectNo', purpose: 'write', targets: ['snapshotAction.target'] },
    tableActionLargeBomApplyJobRun: { projectNo: 'runExpansionJob.parameters && runExpansionJob.parameters.projectNo', purpose: 'write', targets: ['runSnapshotAction.target', 'pendingJob.target'] },
  }
  for (const [handler, spec] of Object.entries(ROUTES)) {
    const start = CODE.indexOf(`    async ${handler}(req, res) {`)
    assert.notEqual(start, -1, `${handler} exists`)
    const body = CODE.slice(start, CODE.indexOf('\n    },', start))
    const lookup = getTableActionCalls(body).find((call) => call.args.includes(`projectNo: ${spec.projectNo}`))
    assert.ok(lookup, `${handler}: looks the registry up by the job's own projectNo`)
    assert.equal(purposeOf(lookup.args), spec.purpose, `${handler}: lookup purpose`)
    for (const target of spec.targets) {
      const escaped = target.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
      const at = body.search(new RegExp(`assertLargeBomJobTargetMatchesProjectTarget\\(\\s*${escaped},`))
      assert.notEqual(at, -1, `${handler}: checks ${target} against the registry`)
      // ...before the field probe, the existing-row / foreign-row reads and the write gate.
      for (const io of ['assertTargetFieldsExist(', 'assertTargetSheetHoldsNoForeignActiveRows(', 'readExistingStockPreparationRows(', 'assertStockPrepApplyAllowed(', 'createLargeBomCheckpointApplyJob(', 'runLargeBomCheckpointApplyJobChunk(', 'prepareLargePlanPullBatch(', 'assertLargeApprovePullBatch(']) {
        const ioAt = body.indexOf(io)
        if (ioAt !== -1) assert.ok(at < ioAt, `${handler}: the staleness check on ${target} precedes ${io}`)
      }
    }
  }
  // The helper itself: both ids must match, the refusal is a typed 409.
  const helperStart = CODE.indexOf('function assertLargeBomJobTargetMatchesProjectTarget(')
  assert.notEqual(helperStart, -1, 'the helper exists')
  const helper = CODE.slice(helperStart, CODE.indexOf('\n  }\n', helperStart))
  assert.match(helper, /if \(!projectAction \|\| !isPlainObject\(projectAction\.projectTarget\)\) return/, 'a no-op without the overlay marker (switch off stays byte-identical)')
  assert.match(helper, /stored\.objectId === registry\.objectId/)
  assert.match(helper, /stored\.sheetId === registry\.sheetId/)
  assert.match(helper, /if \(objectIdMatches && sheetIdMatches\) return/)
  assert.match(helper, /409,\s*'STOCK_PREPARATION_JOB_TARGET_STALE'/)
})

check('C-07 (R2) the preflight env-binding probe is a readiness lookup, and all lib callers of getTableAction are pinned', () => {
  const probes = getTableActionCalls(PREFLIGHT_CODE)
  assert.ok(probes.length >= 1, 'the preflight looks the action up')
  for (const probe of probes) {
    assert.equal(purposeOf(probe.args), 'readiness', `preflight lookup must declare readiness: (${probe.args.trim()})`)
    assert.ok(!carriesProjectNo(probe.args), 'the env-binding probe names no project')
  }
  const callers = fs.readdirSync(LIB)
    .filter((name) => name.endsWith('.cjs'))
    .filter((name) => /\.getTableAction\(/.test(stripComments(fs.readFileSync(path.join(LIB, name), 'utf8'))))
    .sort()
  assert.deepEqual(callers, ['http-routes.cjs', 'stock-preparation-preflight.cjs', 'stock-preparation-selected-original-proof.cjs'])
})

check('C-07b the original proof uses one scoped read of the locked active project and rejects deployment fallback', () => {
  const proof = stripComments(fs.readFileSync(path.join(LIB, 'stock-preparation-selected-original-proof.cjs'), 'utf8'))
  const reads = getTableActionCalls(proof)
  assert.equal(reads.length, 1)
  assert.deepEqual(reads[0].args.replace(/\s+/g, ''), "{tenantId,projectNo,targetPurpose:'read'}")
  const lock = proof.indexOf("await trx.selectOneForUpdate('integration_stock_prep_project_target', target)")
  const resolve = proof.indexOf('await resolveAction(db, scope, registry, actions, provisioning)')
  assert.ok(lock !== -1 && lock < resolve)
  const checks = proof.slice(lock, resolve)
  assert.match(checks, /registry\?\.id !== registrationId/)
  assert.match(checks, /registry\.status !== 'active'/)
  assert.match(checks, /registry\.object_id !== deriveProjectSheetObjectId\(tenantId, projectNo\)/)
  assert.match(proof, /buildProjectTargetBinding\(\{ provisioning, projectId: tenantId \+ ':integration-core', target, extensionFieldIds \}\)/)
  assert.match(proof, /action\.projectTarget\?\.projectNo !== projectNo/)
  assert.match(proof, /action\.target\.sheetId !== sheetId/)
  assert.match(proof, /action\.target\.objectId !== registry\.object_id/)
})

check('C-08 (E2b) projectSheetGateFor reads the switch per call and the registry objectId from the resolved target', () => {
  const start = CODE.indexOf('function projectSheetGateFor(action) {')
  assert.notEqual(start, -1, 'the gate-input builder exists')
  const body = CODE.slice(start, CODE.indexOf('\n  }\n', start))
  assert.match(body, /enabled: stockPreparationProjectSheetsEnabled\(process\.env\)/, 'enabled is the live switch, never a literal')
  assert.ok(!/enabled:\s*true/.test(body), 'enabled is not hard-coded')
  assert.match(body, /registeredProjectObjectId: action\.target && typeof action\.target\.objectId === 'string' \? action\.target\.objectId : null/, 'the registry objectId is the RESOLVED target\'s')
  assert.ok(!/registeredProjectObjectId:[^\n]*deploymentTargetObjectId/.test(body), 'never the deployment objectId')
  assert.match(body, /deploymentTargetObjectId: typeof action\.projectTarget\.deploymentTargetObjectId === 'string'/)
})

check('the five project-sheet routes check the switch BEFORE any IO and the create route is PULL-gated', () => {
  for (const handler of ['stockPreparationProjectTargetGet', 'stockPreparationProjectTargetCreate', 'stockPreparationProjectTargetList', 'stockPreparationProjectTargetArchive', 'stockPreparationProjectTargetRestore']) {
    const start = CODE.indexOf(`    async ${handler}(req, res) {`)
    const body = CODE.slice(start, CODE.indexOf('\n    },', start))
    const gateAt = body.indexOf('requireAccess(req, ')
    const switchAt = body.indexOf('requireProjectSheetsEnabled()')
    assert.notEqual(switchAt, -1, `${handler}: checks the switch`)
    assert.ok(gateAt !== -1 && gateAt < switchAt, `${handler}: the permission gate precedes the switch check`)
    const firstAwait = body.indexOf('await ')
    assert.ok(firstAwait === -1 || firstAwait > switchAt, `${handler}: no IO before the switch check`)
    assert.match(body, /resolveOperatorValueScope\(\{/, `${handler}: tenant from the host-vouched scope`)
  }
  const createStart = CODE.indexOf('    async stockPreparationProjectTargetCreate(req, res) {')
  const createBody = CODE.slice(createStart, CODE.indexOf('\n    },', createStart))
  assert.match(createBody, /requireAccess\(req, STOCK_PREP_PULL\)/)
  assert.match(CODE, /const PROJECT_TARGET_CREATE_KEYS = new Set\(\['purpose'\]\)/, 'only the pull selector can extend the empty provision body')
  assert.match(createBody, /normalizeStockPreparationConfirmBody\(requestBody\(req\), PROJECT_TARGET_CREATE_KEYS/)
  assert.match(createBody, /'purpose' in input && input\.purpose !== 'pull'/, 'reject unknown selectors')
  const checkAt = createBody.indexOf("if (input.purpose === 'pull') await requirePullableProject(req, res, tenantId, projectNo)")
  assert.ok(checkAt > createBody.indexOf('store.count(') && checkAt < createBody.indexOf('provisionProjectSheet('))
  const precheck = CODE.slice(CODE.indexOf('  async function requirePullableProject('), CODE.indexOf('  async function runAuthorizedStockPrepPull('))
  const lookups = getTableActionCalls(precheck)
  assert.equal(lookups.length, 1)
  assert.equal(purposeOf(lookups[0].args), 'source')
  assert.ok(!carriesProjectNo(lookups[0].args))
  assert.match(precheck, /assertB2aStockPreparationReadAuthorized\([\s\S]*loadTableActionSourceAdapter\([\s\S]*checkStockPreparationProjectSource\(/)
  assert.match(createBody, /store\.count\(\{ tenantId \}\)[\s\S]*?MAX_PROJECT_TARGETS_PER_TENANT/, 'the cap is checked before provisioning')
  assert.ok(createBody.indexOf('store.count(') < createBody.indexOf('provisionProjectSheet('), 'cap before provision')
  assert.ok(createBody.indexOf('provisionProjectSheet(') < createBody.indexOf('store.create('), 'provision before register')
  // S2 fix round 1: the grant moved into one `healGrant` closure the replay leg calls FIRST; on the
  // create leg it still runs only after the registry row exists.
  assert.ok(createBody.indexOf('store.create(') < createBody.indexOf('if (!grant) grant = await healGrant(registered)'), 'register before the create leg\'s grant')
  assert.match(createBody, /roleIds: resolveProjectSheetGrantRoleIds\(process\.env\)/, 'roles from server config, never the request')
})

check('C-10 (S4) archive / restore: PULL gate → switch → pure confirmation → scope → lease → transition → one audit row; no host IO', () => {
  const EXPECTED = {
    stockPreparationProjectTargetArchive: { call: 'store.archive(', action: 'STOCK_PREPARATION_PROJECT_TARGET_ARCHIVE_AUDIT_ACTION' },
    stockPreparationProjectTargetRestore: { call: 'store.restore(', action: 'STOCK_PREPARATION_PROJECT_TARGET_RESTORE_AUDIT_ACTION' },
  }
  for (const [handler, spec] of Object.entries(EXPECTED)) {
    const start = CODE.indexOf(`    async ${handler}(req, res) {`)
    assert.notEqual(start, -1, `${handler} exists`)
    const body = CODE.slice(start, CODE.indexOf('\n    },', start))
    assert.match(body, /^ {4}async [A-Za-z]+\(req, res\) \{\n {6}const user = requireAccess\(req, STOCK_PREP_PULL\)\n {6}requireProjectSheetsEnabled\(\)\n/, `${handler}: the PULL gate is the first statement and the switch the second`)
    const switchAt = body.indexOf('requireProjectSheetsEnabled()')
    const confirmAt = body.indexOf('const { projectNo, expectedTargetId } = stockPreparationProjectTargetLifecycleRequest(req)')
    const scopeAt = body.indexOf('resolveOperatorValueScope({')
    const firstAwait = body.indexOf('await ')
    const transitionAt = body.indexOf(spec.call)
    const appendAt = body.indexOf('audit.append(')
    assert.ok(confirmAt > switchAt, `${handler}: the confirmation is checked after the switch`)
    assert.ok(confirmAt < firstAwait && confirmAt < scopeAt, `${handler}: the confirmation is checked before ANY IO and before the scope`)
    assert.ok(scopeAt !== -1 && scopeAt < transitionAt, `${handler}: the tenant comes from the host-vouched scope, before the transition`)
    assert.ok(body.includes(`${spec.call}{ tenantId, projectNo, expectedTargetId, actorId: actor })`), `${handler}: the transition must also match the confirmed registration`)
    assert.match(body, /await withProjectLifecycleLease\(store, tenantId, projectNo, \(fence\) =>\s*store\.(archive|restore)\(\{ tenantId, projectNo, actorId: actor, fence \}\)\)/, `${handler}: only the verified scope and its server-held lease can drive the transition`)
    assert.ok(transitionAt !== -1 && appendAt > transitionAt, `${handler}: the audit row follows the transition`)
    assert.equal((body.match(/audit\.append\(/g) || []).length, 1, `${handler}: exactly ONE audit row`)
    assert.ok(body.includes(`action: ${spec.action},`), `${handler}: audited under the 088 action`)
    assert.ok(body.includes(`requireStockPreparationAuditVocabulary(audit, ${spec.action}, '088', tenantId)`), `${handler}: the vocabulary is probed before the transition`)
    for (const forbidden of ['provisioning', 'getMultitableRecordsApi(', 'getMultitableProvisioning(', 'grantProjectSheetRoles(', 'getTableAction(', 'resolveTenantId(', 'user.tenantId']) {
      assert.ok(!body.includes(forbidden), `${handler}: must not reach ${forbidden} — archiving never touches the sheet, its grants or a request-steerable tenant`)
    }
  }
  const request = CODE.slice(CODE.indexOf('function stockPreparationProjectConfirmation(req, allowedKeys) {'), CODE.indexOf('function stockPreparationProjectTargetLifecycleResponse('))
  assert.match(request, /normalizeStockPreparationConfirmBody\(\s*requestBody\(req\),\s*allowedKeys,/, 'the body is checked against its closed allowlist')
  assert.match(request, /stockPreparationProjectConfirmation\(req, VALID_STOCK_PREPARATION_PROJECT_TARGET_LIFECYCLE_BODY_KEYS\)/, 'archive and restore use their own allowlist')
  assert.match(request, /if \(confirmProjectNo !== projectNo\) \{/, 'the confirmation must equal the path number exactly')
  assert.match(request, /if \(typeof expectedTargetId !== 'string' \|\| !expectedTargetId\.trim\(\)\) \{/, 'a registration handle is required before IO')
  assert.match(CODE, /const VALID_STOCK_PREPARATION_PROJECT_TARGET_LIFECYCLE_BODY_KEYS = new Set\(\['confirmProjectNo', 'expectedTargetId'\]\)/, 'only the typed number and registration handle')
  assert.match(CODE, /const VALID_STOCK_PREPARATION_PROJECT_PILOT_ENABLE_BODY_KEYS = new Set\(\['confirmProjectNo'\]\)/, 'pilot enable still accepts only the typed number')
})

check('C-11 (S4) confirm: the archived-project hook is wired only with the switch on and runs inside the write, before the patch', () => {
  const start = CODE.indexOf('    async stockPreparationConfirmationDecisionsConfirm(req, res) {')
  const body = CODE.slice(start, CODE.indexOf('\n    },', start))
  assert.match(body, /const assertProjectWritable = stockPreparationProjectSheetsEnabled\(process\.env\)\s*\?/, 'the hook exists only while the switch is on')
  assert.match(body, /requireStockPreparationProjectTargets\(\)\.get\(\{ tenantId, projectNo: ledgerProjectNo \}\)/, 'the registry is read under the VERIFIED tenant and the ledger row\'s own project')
  assert.match(body, /registered && registered\.status === 'archived'[\s\S]*?409, 'STOCK_PREPARATION_PROJECT_ARCHIVED'/, 'archived refuses 409 ARCHIVED')
  assert.match(body, /\.\.\.\(assertProjectWritable \? \{ assertProjectWritable \} : \{\}\)/, 'handed to the write')
  const MODULE = stripComments(fs.readFileSync(path.join(LIB, 'stock-preparation-confirmation-decisions.cjs'), 'utf8').replace(/\r\n/g, '\n'))
  const fnStart = MODULE.indexOf('async function confirmConfirmationDecision(')
  const fn = MODULE.slice(fnStart, MODULE.indexOf('\n}\n', fnStart))
  const hookAt = fn.indexOf('await assertProjectWritable(optionalString(readCell(record, \'projectNo\')))')
  assert.notEqual(hookAt, -1, 'the module calls the hook with the located row\'s project cell')
  assert.ok(hookAt > fn.indexOf('const record = matches[0]'), 'after the row is located')
  for (const later of ["readCell(record, 'status')", 'scoped.patchRecord(']) {
    assert.ok(hookAt < fn.indexOf(later), `the hook runs before ${later}`)
  }
})

check('C-12 (S4 fix round 1) the create replay heals only inside the locked re-check of its registry row', () => {
  const createStart = CODE.indexOf('    async stockPreparationProjectTargetCreate(req, res) {')
  const body = CODE.slice(createStart, CODE.indexOf('\n    },', createStart))
  const lockAt = body.indexOf('await store.withActiveRowLocked({ tenantId, projectNo }, async (locked) => {')
  assert.notEqual(lockAt, -1, 'the replay goes through withActiveRowLocked, keyed by the scope tenant and the path number')
  const lockEnd = body.indexOf('\n        })\n', lockAt)
  assert.notEqual(lockEnd, -1, 'the locked callback closes')
  const inside = body.slice(lockAt, lockEnd)
  for (const call of ['healGrant(locked)', 'planPacks()', 'installPacks(replayPlan, locked.objectId)']) {
    assert.ok(inside.includes(call), `the replay's ${call} runs inside the locked callback`)
  }
  const replayLeg = body.slice(body.indexOf('      if (registered) {'), body.indexOf('      } else {', body.indexOf('      if (registered) {')))
  assert.ok(!/healGrant\(registered\)/.test(replayLeg), 'no grant heal on the unlocked read remains in the replay leg')
  assert.ok(!/installPacks\([^)]*registered\.objectId\)/.test(replayLeg), 'no pack heal on the unlocked read remains in the replay leg')
  const STORE_CODE = stripComments(fs.readFileSync(path.join(LIB, 'stock-preparation-project-target-store.cjs'), 'utf8').replace(/\r\n/g, '\n'))
  const fnStart = STORE_CODE.indexOf('async function withActiveRowLocked(')
  assert.notEqual(fnStart, -1, 'the store exposes the locked re-check')
  const fn = STORE_CODE.slice(fnStart, STORE_CODE.indexOf('\n  }\n', fnStart))
  const lockCall = fn.indexOf('await trx.advisoryXactLock(`${PROJECT_TARGET_CREATE_LOCK_PREFIX}${tenantId}`)')
  const readCall = fn.indexOf('trx.selectOneForUpdate(')
  const statusCheck = fn.indexOf("if (current.status !== 'active') {")
  const callback = fn.indexOf('return fn(rowToPublicTarget(current))')
  assert.ok(lockCall !== -1 && lockCall < readCall && readCall < statusCheck && statusCheck < callback, 'lock → FOR UPDATE read → active check → callback, in that order, on the transaction handle')
})

check('C-09 (S2) create: plan + pre-flight before provisioning, install before register; replay: grant heal before the pack heal', () => {
  const createStart = CODE.indexOf('    async stockPreparationProjectTargetCreate(req, res) {')
  const body = CODE.slice(createStart, CODE.indexOf('\n    },', createStart))
  const lookupAt = body.indexOf('getTableAction(')
  const planAt = body.indexOf('planProjectSheetCustomerPacks(')
  // CREATE leg.
  const createPlanAt = body.indexOf('const createPlan = await planPacks()')
  const preflightAt = body.indexOf('await preflightProjectSheetCustomerPacks(')
  const capAt = body.indexOf('await store.count({ tenantId })')
  const provisionAt = body.indexOf('provisionProjectSheet(')
  const installAt = body.indexOf('installPacks(createPlan, provisioned.objectId)')
  const registerAt = body.indexOf('store.create(')
  // REPLAY leg (S4 fix round 1: inside the locked re-check — C-12 pins the enclosure).
  const replayGrantAt = body.indexOf('const lockedGrant = await healGrant(locked)')
  const replayPlanAt = body.indexOf('const replayPlan = await planPacks()')
  const healAt = body.indexOf('installPacks(replayPlan, locked.objectId)')
  assert.ok(lookupAt !== -1 && planAt !== -1 && lookupAt < planAt, 'the env binding is read before the plan')
  assert.ok(createPlanAt !== -1 && preflightAt !== -1 && createPlanAt < preflightAt, 'create: the plan precedes the pre-flight')
  assert.ok(capAt !== -1 && preflightAt < capAt, 'create: every sheet-independent refusal precedes the cap read')
  assert.ok(provisionAt !== -1 && capAt < provisionAt, 'create: the cap precedes provisioning')
  assert.ok(installAt !== -1 && provisionAt < installAt, 'create: the packs are installed onto the sheet that was just provisioned')
  assert.ok(registerAt !== -1 && installAt < registerAt, 'create: INSTALL BEFORE REGISTER — a failed install leaves no registered row')
  assert.ok(replayGrantAt !== -1 && replayPlanAt !== -1 && replayGrantAt < replayPlanAt, 'replay: the G1 grant heal precedes the pack plan')
  assert.ok(healAt !== -1 && replayPlanAt < healAt, 'replay: the pack heal runs through the same install')
  assert.match(body, /getTableAction\(\{\s*actionId: PLM_STOCK_PREPARATION_ACTION_ID,\s*tenantId,\s*targetPurpose: 'readiness',\s*\}\)/, 'the env binding probe is a tenant-scoped readiness lookup')
  assert.match(body, /packCatalog: customerPackCatalog,\s*packInstallStore: stockPreparationPackInstalls,/, 'packs come from the server-held catalog and the install ledger, never the request')
  assert.match(body, /tenantClaimVerified: scope\.tenantClaimVerified === true,/, 'the claim door reads the host-vouched scope, never the request')
})

check('C-13 (S3 fix round 1) the four S3 routes: gate → switch before any IO; the overview is PROVISIONED only by the PULL ensure; the OPERATE refresh never provisions and cools down before any refresh IO', () => {
  const EXPECTED = {
    stockPreparationProjectFieldsGet: 'STOCK_PREP_OPERATE',
    stockPreparationProjectFieldsUpdate: 'STOCK_PREP_OPERATE',
    stockPreparationProjectOverviewRefresh: 'STOCK_PREP_OPERATE',
    stockPreparationProjectOverviewEnsure: 'STOCK_PREP_PULL',
  }
  for (const [handler, code] of Object.entries(EXPECTED)) {
    const start = CODE.indexOf(`    async ${handler}(req, res) {`)
    assert.notEqual(start, -1, `${handler} exists`)
    const body = CODE.slice(start, CODE.indexOf('\n    },', start))
    assert.match(body, new RegExp(`^ {4}async [A-Za-z]+\\(req, res\\) \\{\\n {6}const user = requireAccess\\(req, ${code}\\)\\n {6}requireProjectSheetsEnabled\\(\\)\\n`), `${handler}: the ${code} gate is the first statement and the switch the second`)
    const firstAwait = body.indexOf('await ')
    assert.ok(firstAwait > body.indexOf('requireProjectSheetsEnabled()'), `${handler}: no IO before the switch`)
    assert.match(body, /resolveOperatorValueScope\(\{/, `${handler}: tenant from the host-vouched scope`)
    for (const forbidden of ['resolveTenantId(', 'user.tenantId', 'input.projectId', 'body.projectId']) {
      assert.ok(!body.includes(forbidden), `${handler}: must not reach ${forbidden}`)
    }
  }
  const refreshStart = CODE.indexOf('    async stockPreparationProjectOverviewRefresh(req, res) {')
  const refreshBody = CODE.slice(refreshStart, CODE.indexOf('\n    },', refreshStart))
  for (const forbidden of ['ensureProjectOverviewSheet(', 'ensureProjectOverviewAndGrant(', 'grantProjectOverviewRoles(', 'ensureObject(']) {
    assert.ok(!refreshBody.includes(forbidden), `the OPERATE refresh must not provision (${forbidden})`)
  }
  const cooldownAt = refreshBody.indexOf('projectOverviewRefreshStartedAt.get(tenantId)')
  const storeAt = refreshBody.indexOf('requireStockPreparationProjectOverview()')
  const scopeAt = refreshBody.indexOf('resolveOperatorValueScope({')
  assert.ok(scopeAt !== -1 && cooldownAt > scopeAt && cooldownAt < storeAt, 'the cooldown is decided on the VERIFIED tenant, before any store / host / audit work')
  const ensureStart = CODE.indexOf('    async stockPreparationProjectOverviewEnsure(req, res) {')
  const ensureBody = CODE.slice(ensureStart, CODE.indexOf('\n    },', ensureStart))
  assert.match(ensureBody, /normalizeStockPreparationConfirmBody\(requestBody\(req\), VALID_EMPTY_REQUEST_KEYS/, 'ensure: an EMPTY closed body')
  assert.match(ensureBody, /ensureProjectOverviewAndGrant\(\{ audit, tenantId, projectId: targetProjectId, actor \}\)/, 'ensure: the shared provisioning + G1 READ leg, on the scope-derived staging project')
  const helper = CODE.slice(CODE.indexOf('  async function ensureProjectOverviewAndGrant('), CODE.indexOf('  async function ensureProjectOverviewBestEffort('))
  assert.match(helper, /roleIds: resolveProjectSheetGrantRoleIds\(process\.env\)/, 'the overview READ grant: roles from server config, never the request')
})

// C-14 (人工补充行 B4, ADR adr-stock-prep-manual-rows-20261030 §4; register R-68) THE PER-SHEET SWITCH: both handlers
// are ADMIN → switch first; the tenant from the host-vouched scope and the staging project from it (no request
// projectId); the SET's typed confirmation is pure and precedes the scope; the write happens ONLY inside the registry's
// locked re-check, ONLY through the switch library (whose one host write is a one-key provisioning patch — never raw
// SQL), and the one audit row (088's project_fields_update, a closed mode) follows it; the READ writes nothing.
check('C-14 (B4) the switch routes: READ = PULL gate, SET = ADMIN gate → switch before any IO; scope-derived tenant and staging; the SET writes one key-column property through the provisioning port inside the locked re-check, then audits', () => {
  const bodyOf = (handler) => {
    const start = CODE.indexOf(`    async ${handler}(req, res) {`)
    assert.notEqual(start, -1, `${handler} exists`)
    return CODE.slice(start, CODE.indexOf('\n    },', start))
  }
  // B4 fix round 1 (OQ4): the READ is the PULL tier (the reminder is for the people who pull); the SET stays ADMIN (OQ6).
  const GATES = { stockPreparationProjectManualRowsGet: 'STOCK_PREP_PULL', stockPreparationProjectManualRowsSet: 'STOCK_PREP_ADMIN' }
  for (const [handler, gate] of Object.entries(GATES)) {
    const body = bodyOf(handler)
    assert.match(body, new RegExp(`^ {4}async [A-Za-z]+\\(req, res\\) \\{\\n {6}const user = requireAccess\\(req, ${gate}\\)\\n {6}requireProjectSheetsEnabled\\(\\)\\n`), `${handler}: the ${gate} gate is the first statement and the switch the second`)
    assert.ok(body.indexOf('await ') > body.indexOf('requireProjectSheetsEnabled()'), `${handler}: no IO before the switch`)
    assert.match(body, /resolveOperatorValueScope\(\{/, `${handler}: tenant from the host-vouched scope`)
    const staging = body.match(/resolveIntegrationStagingProjectId\([^)]*\)/g) || []
    assert.deepEqual(staging, ['resolveIntegrationStagingProjectId(scope.tenantId, undefined)'], `${handler}: the staging project is derived once, from the scope, with no request projectId`)
    for (const forbidden of ['resolveTenantId(', 'user.tenantId', 'input.projectId', 'body.projectId', '.query(', 'UPDATE ', 'patchObjectFieldProperty(']) {
      assert.ok(!body.includes(forbidden), `${handler}: must not reach ${forbidden}`)
    }
  }
  const getBody = bodyOf('stockPreparationProjectManualRowsGet')
  for (const forbidden of ['setManualRowsPolicy(', 'audit.append(', 'withActiveRowLocked(', 'requireStockPreparationAudit()']) {
    assert.ok(!getBody.includes(forbidden), `the READ writes nothing (${forbidden})`)
  }
  assert.match(getBody, /readManualRowsLastPull\(\{ store: context\.storage, sheetId: row\.sheetId \}\)/, 'the reminder is read from the plugin\'s own storage, keyed by the REGISTRY row\'s sheet')
  assert.match(getBody, /callerMaySet: hasPermission\(user, STOCK_PREP_ADMIN\)/, 'the READ offers `may.set` only to the caller the SET gate would admit')
  const setBody = bodyOf('stockPreparationProjectManualRowsSet')
  const supportedAt = setBody.indexOf('if (!manualRowsSupportedOnObject(registered.objectId)) {')
  assert.ok(supportedAt !== -1 && supportedAt < setBody.indexOf('store.withActiveRowLocked('), 'a sheet the host never offers manual rows on is refused before the sheet is touched')
  const requestAt = setBody.indexOf('stockPreparationManualRowsSwitchRequest(req)')
  const scopeAt = setBody.indexOf('resolveOperatorValueScope({')
  const lockAt = setBody.indexOf('store.withActiveRowLocked(')
  const writeAt = setBody.indexOf('setManualRowsPolicy(')
  const appendAt = setBody.indexOf('audit.append(')
  assert.ok(requestAt !== -1 && scopeAt !== -1 && requestAt < scopeAt, 'the typed confirmation and the closed policy are checked (pure) before the scope and every await')
  assert.ok(lockAt !== -1 && writeAt > lockAt, 'the write runs inside the registry\'s locked re-check')
  assert.equal((setBody.match(/setManualRowsPolicy\(/g) || []).length, 1, 'exactly one write call')
  assert.match(setBody, /objectId: locked\.objectId, policy, setting \}\)/, 'the write is addressed by the LOCKED registry row\'s objectId, never the request')
  assert.ok(appendAt > writeAt, 'the audit row follows the write')
  assert.match(setBody, /if \(change\.written\) \{\s*await audit\.append\(\{[\s\S]*?action: STOCK_PREPARATION_PROJECT_FIELDS_UPDATE_AUDIT_ACTION,[\s\S]*?mode: setting === 'unnumberedParents' \? 'manual_unnumbered_parents' : STOCK_PREPARATION_MANUAL_ROWS_AUDIT_MODES\[policy\],/, 'ONE row, 088\'s project_fields_update, a closed mode, only when written')
  const unconfirmedAt = setBody.indexOf('if (change.unconfirmed) throw manualRowsSwitchUnconfirmedError(change.unconfirmed)')
  assert.ok(unconfirmedAt > appendAt, 'an unconfirmed write is AUDITED before it answers 500 — a landed switch change is never left unaudited')
  assert.match(setBody, /confirmed: change\.unconfirmed === null,/, 'the row says whether the read-back confirmed the write')
  assert.match(CODE, /const STOCK_PREPARATION_MANUAL_ROWS_AUDIT_MODES = Object\.freeze\(\{\s*allowed: 'manual_rows_allowed',\s*disabled: 'manual_rows_disabled',\s*\}\)/, 'the two closed audit modes')
  // The library: its ONE host write is the one-key patch of the key column; it has no SQL of its own.
  const LIB_CODE = stripComments(fs.readFileSync(path.join(LIB, 'stock-preparation-manual-rows.cjs'), 'utf8'))
  assert.equal((LIB_CODE.match(/patchObjectFieldProperty\(/g) || []).length, 1, 'the switch library has exactly one provisioning write')
  assert.match(LIB_CODE, /port\.patchObjectFieldProperty\(\{\s*projectId,\s*objectId,\s*fieldId: MANUAL_ROWS_KEY_FIELD_ID,\s*propertyPatch: parentSetting \? \{ stockPreparationUnnumberedParents: enabled \} : \{ \[MANUAL_ROWS_POLICY_PROPERTY_KEY\]: policy \},\s*\}\)/, 'one key, the switch, on the key column — never the lock or the stanza')
  for (const forbidden of ['.query(', 'UPDATE ', 'INSERT ', 'DELETE ']) {
    assert.ok(!LIB_CODE.includes(forbidden), `the switch library has no raw SQL (${forbidden})`)
  }
})

// C-15 (批次标识 BI-2, register R-65) BORN READY in the create handler: exactly one call, on the CREATE leg only — after the
// packs are installed onto the just-provisioned sheet and BEFORE it is registered (no pull lane can resolve an
// unregistered project, so the empty read is stable) — and the response key only when the birth answered; the replay
// leg never births. The deps builder reads the switch FIRST and answers null while off (the create is then IO-identical).
check('C-15 (BI-2) create: bornReadyBestEffort( lies after installPacks(createPlan and before store.create(; the replay leg has none; OFF answers null before any IO', () => {
  const createStart = CODE.indexOf('    async stockPreparationProjectTargetCreate(req, res) {')
  const body = CODE.slice(createStart, CODE.indexOf('\n    },', createStart))
  assert.equal((body.match(/bornReadyBestEffort\(/g) || []).length, 1, 'one birth call')
  const installAt = body.indexOf('installPacks(createPlan, provisioned.objectId)')
  const birthAt = body.indexOf('pullBatchInstall.bornReadyBestEffort(pullBatchBirthDepsFor({ tenantId, projectNo, provisioned, createPlan, actor }))')
  const registerAt = body.indexOf('registered = await store.create({')
  assert.ok(installAt !== -1 && birthAt > installAt && birthAt < registerAt, 'after the pack install, before the register')
  const replayStart = body.indexOf('const healed = await store.withActiveRowLocked(')
  const replayEnd = body.indexOf('} else {', replayStart)
  assert.ok(replayStart !== -1 && !body.slice(replayStart, replayEnd).includes('bornReady'), 'the replay leg never births')
  assert.match(body, /\.\.\.\(provisioned && provisioned\.pullBatchBand \? \{ pullBatchBand: provisioned\.pullBatchBand \} : \{\}\),/, 'the answer key only when the birth answered')
  const builderStart = CODE.indexOf('  function pullBatchBirthDepsFor(')
  const builder = CODE.slice(builderStart, CODE.indexOf('\n  }\n', builderStart))
  const switchAt = builder.indexOf('if (!pullBatchLanes.stockPrepPullBatchEnabled() || !provisioned) return null')
  assert.ok(switchAt !== -1, 'the switch is read first')
  for (const io of ['getMultitableRecordsApi(', 'stockPreparationPullBatchStore', 'pullBatchAuditWithinFor(', 'context.api']) {
    const at = builder.indexOf(io)
    assert.ok(at === -1 || at > switchAt, `${io} only after the switch`)
  }
})

// C-16 (BI-2) THE INSTALL ROUTE: ADMIN gate → the project-sheets switch → the closed body (pure) → the pull-batch switch for
// install / abort → the typed project number, all before any await; the WRITE lookup carries projectNo; the resolved
// target is walled to the tenant; the handler never derives a tenant from the request.
check('C-16 (BI-2) the install route: gate → switch → pure body → pull-batch switch → typed confirmation before any await; a write lookup walled to the tenant', () => {
  const start = CODE.indexOf('    async stockPreparationProjectPullBatchInstall(req, res) {')
  assert.notEqual(start, -1, 'the handler exists in the 4-space shape')
  const body = CODE.slice(start, CODE.indexOf('\n    },', start))
  const gateAt = body.indexOf('requireAccess(req, STOCK_PREP_ADMIN)')
  const switchAt = body.indexOf('requireProjectSheetsEnabled()')
  const bodyAt = body.indexOf('pullBatchInstall.normalizePullBatchInstallBody(requestBody(req))')
  const offAt = body.indexOf("throw new HttpRouteError(409, 'STOCK_PREP_PULL_BATCH_DISABLED'")
  const confirmAt = body.indexOf('body.confirmProjectNo !== projectNo')
  const firstAwait = body.indexOf('await ')
  assert.ok(gateAt === body.indexOf('const user = ') + 'const user = '.length, 'the ADMIN gate is the first statement')
  assert.ok(gateAt < switchAt && switchAt < bodyAt && bodyAt < offAt && offAt < confirmAt, 'the order')
  assert.ok(firstAwait > confirmAt, 'no IO before the switch, the body and the typed confirmation')
  assert.match(body, /targetPurpose: 'write',/, 'a WRITE lookup')
  assert.match(body, /await assertResolvedProjectTargetTenancy\(action, tenantId\)/, 'the tenant wall (awaited)')
  assert.ok(!body.includes('resolveTenantId('), 'never a request-derived tenant')
  assert.ok(!body.includes('resolveIntegrationStagingProjectId('), 'the staging project is derived in the deps helper, never inline')
})

if (failed) {
  console.error(`stock-preparation-project-target-call-site-guard.test.cjs FAILED (${failed} of ${passed + failed})`)
  process.exit(1)
}
console.log(`✓ stock-preparation-project-target-call-site-guard (${passed} checks)`)
