'use strict'

// ── Tenant-scoped WRITE routes: static steering tripwire ─────────────────────────────────────────────
//
// GHSA (private): the shared `resolveTenantId(req, input)` resolves the tenant from the REQUEST first
// (`input.tenantId` / `req.query.tenantId` / `req.params.tenantId`) and, for ADMINS, skips the
// tenant-mismatch check. On a tenant-scoped WRITE route that is a cross-tenant steering vector: a
// tenant_1 admin can redirect the write to another tenant's `${tenantId}:integration-core` staging
// project. A SECOND vector rides `resolveIntegrationStagingProjectId(tenantId, input.projectId)`: that
// helper returns a request-supplied `X:integration-core` projectId VERBATIM (isIntegrationCoreProjectId),
// so `projectId: "tenant_evil:integration-core"` steers the staging target regardless of the tenant.
//
// The fix for every tenant-scoped WRITE route: derive the tenant from the AUTHENTICATED principal only
// (`resolveAuthUserTenantId(req)`), and derive the staging project from that tenant WITHOUT a
// request-supplied projectId (`resolveIntegrationStagingProjectId(tenantId, undefined)`), so neither the
// body/query/params tenantId nor the projectId can move the write off the caller's own tenant.
//
// This tripwire is STATIC (parses the route source) so the class cannot silently reappear: a new write
// route, or a regression on an existing one, that reaches back for `resolveTenantId(req, input)` or
// `resolveIntegrationStagingProjectId(tenantId, input.projectId)` fails the build here.
//
// NOTE: the readonly source-run routes (`...PlmBomSourceRun`, `...ErpMaterialSourceRun`) and the sync
// PLAN route are intentionally NOT in this list — whether an explicit, audited cross-tenant admin READ
// capability is desirable is a separate decision (GHSA step 2), so they are not mechanically converted.

const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
// R-69 1b-i: a delegating route handler's chain lives in the governed entry it calls; see the module.
const { governedEntrySourceFor } = require('./support/governed-entry-source.cjs')

const ROUTES_SRC = fs.readFileSync(
  path.join(__dirname, '..', 'lib', 'http-routes.cjs'),
  'utf8',
)

// Every CONFIRMED tenant-scoped WRITE route (derives a `${tenant}:integration-core` staging target and
// then create/patch-es rows into it). erp-material-sync is the reference route hardened in #4206.
const TENANT_SCOPED_WRITE_HANDLERS = [
  'stockPreparationErpMaterialSync',
  'stockPreparationMvpSyncPersist',
  'stockPreparationMaterialMappingCandidatesSync',
  'stockPreparationMaterialMappingConfirm',
  'stockPreparationMaterialMappingRetire',
  'stockPreparationUnitConversionConfirm',
  'stockPreparationUnitConversionRetire',
  'stockPreparationGenerationRun',
  'stockPreparationExceptionResolve',
  'stockPreparationExceptionBulkResolve',
]

// Extract a handler's body: from `    async NAME(req, res) {` to the first `    },` at handler indent.
function handlerBody(src, name) {
  const startMarker = `    async ${name}(req, res) {`
  const start = src.indexOf(startMarker)
  assert.notEqual(start, -1, `handler ${name} not found in http-routes.cjs`)
  const end = src.indexOf('\n    },', start)
  assert.notEqual(end, -1, `handler ${name} has no closing brace`)
  // R-69 1b-i: a handler that delegates to a request-free governed entry is read together with that
  // entry (its chain moved there verbatim); '' for every other handler.
  const governed = governedEntrySourceFor(src, name)
  // Strip line comments so a security guard reasons about CODE, not prose: a comment that NAMES the
  // forbidden pattern (e.g. explaining why resolveTenantId is unsafe) must not trip an absence check,
  // and a comment must never satisfy a presence check either. (No handler body here has `//` outside a
  // comment.)
  return (src.slice(start, end) + governed).replace(/\/\/[^\n]*/g, '')
}

let passed = 0
let failed = 0
function check(name, fn) {
  try {
    fn()
    passed += 1
  } catch (error) {
    failed += 1
    console.error(`FAIL: ${name}`)
    console.error(error && error.message ? error.message : error)
  }
}

for (const name of TENANT_SCOPED_WRITE_HANDLERS) {
  const body = handlerBody(ROUTES_SRC, name)

  check(`${name}: does NOT derive tenant via the request-steerable resolveTenantId(req, input)`, () => {
    assert.equal(
      body.includes('resolveTenantId(req, input)'),
      false,
      `${name} calls resolveTenantId(req, input) — a tenant-scoped write must derive tenant from the authenticated principal (resolveAuthUserTenantId), never the request`,
    )
  })

  check(`${name}: derives tenant from the authenticated principal (resolveAuthUserTenantId)`, () => {
    assert.equal(
      body.includes('resolveAuthUserTenantId(req)'),
      true,
      `${name} must call resolveAuthUserTenantId(req)`,
    )
  })

  check(`${name}: does NOT let a request projectId steer the staging project`, () => {
    assert.equal(
      body.includes('resolveIntegrationStagingProjectId(tenantId, input.projectId)'),
      false,
      `${name} passes a request projectId into resolveIntegrationStagingProjectId — an X:integration-core projectId is returned verbatim, steering the staging target; pass undefined so staging is always the authenticated tenant's`,
    )
  })
}

// ── GHSA-m6qv-2rpf-q7mh step-1 FOLLOW-UP (owner re-review P1) ────────────────────────────────────
// The list above covers the business-ROW writes, which derive the tenant INLINE in the handler body.
// These SIX faces write STRUCTURE (bases/tables) or FIELD METADATA and derive the tenant inside their
// input NORMALIZER instead — so asserting on the handler body alone would be a wrapper-grep that proves
// nothing. Each check below FOLLOWS THE DELEGATION: it reads the normalizer the handler actually calls
// and asserts on THAT function's body.
const STRUCTURE_WRITE_HANDLERS = [
  'stockPreparationTargetEnsure',
  'stockPreparationSandboxTargetEnsure',
  'stockPreparationOptionsSync',
  'stockPreparationMvpEnsure',
  'stockPreparationMvpRepair',
  'stockPreparationMvpOptionsSync',
  'fieldOptionsSync',
]

// Extract a top-level `function NAME(req, rawInput = {}) { ... }` body.
function normalizerBody(src, name) {
  const startMarker = `function ${name}(req, rawInput = {}) {`
  const start = src.indexOf(startMarker)
  assert.notEqual(start, -1, `normalizer ${name} not found in http-routes.cjs`)
  const end = src.indexOf('\n}', start)
  assert.notEqual(end, -1, `normalizer ${name} has no closing brace`)
  return src.slice(start, end).replace(/\/\/[^\n]*/g, '')  // strip comments — guards reason about code, not prose
}

// Which normalizer does this handler actually call? (Read it out of the handler body — so renaming or
// swapping the normalizer cannot silently bypass this guard.)
function normalizerFor(src, handler) {
  const body = handlerBody(src, handler)
  const m = body.match(/const input = ([A-Za-z]+Input)\(req/)
  assert.ok(m, `${handler}: could not find its input normalizer call — the guard must follow the delegation, so this is a hard failure, not a skip`)
  return m[1]
}

for (const handler of STRUCTURE_WRITE_HANDLERS) {
  const normName = normalizerFor(ROUTES_SRC, handler)
  const body = normalizerBody(ROUTES_SRC, normName)

  check(`${handler} → ${normName}: does NOT derive tenant via the request-steerable resolveTenantId(req, input)`, () => {
    assert.equal(
      body.includes('resolveTenantId(req, input)'),
      false,
      `${handler}'s normalizer ${normName} calls resolveTenantId(req, input) — a tenantless platform admin may select a read tenant, but a structure/metadata write must never inherit request-selected scope`,
    )
  })

  check(`${handler} → ${normName}: derives tenant from the authenticated principal (resolveAuthUserTenantId)`, () => {
    assert.equal(
      body.includes('resolveAuthUserTenantId(req)'),
      true,
      `${handler}'s normalizer ${normName} must call resolveAuthUserTenantId(req)`,
    )
  })

  check(`${handler} → ${normName}: does NOT let a request projectId steer the staging project`, () => {
    assert.equal(
      body.includes('resolveIntegrationStagingProjectId(tenantId, input.projectId)'),
      false,
      `${handler}'s normalizer ${normName} passes a request projectId into resolveIntegrationStagingProjectId — an "X:integration-core" projectId is returned VERBATIM, steering the target regardless of tenant; pass undefined`,
    )
  })
}

// The READ faces deliberately keep the request-steerable normalizers (GHSA step 2 decides whether an
// audited cross-tenant admin READ is desirable). Pin that boundary so a future "cleanup" that points a
// WRITE handler back at a shared read normalizer is caught here.
for (const [readHandler, sharedNormalizer] of [
  ['stockPreparationTargetReadiness', 'stockPreparationTargetInput'],
  ['stockPreparationSandboxTargetReadiness', 'stockPreparationSandboxTargetInput'],
  ['stockPreparationMvpReadiness', 'stockPreparationMvpTargetInput'],
]) {
  check(`${readHandler}: still uses the shared ${sharedNormalizer} (step-2 boundary, deliberately unchanged)`, () => {
    assert.equal(normalizerFor(ROUTES_SRC, readHandler), sharedNormalizer)
  })
}

// GHSA-m6qv step-1 follow-up (owner decision A): the WRITE-path normalizers (the original three plus the
// #5721 终审 MVP repair one) must reject an explicit request baseId (fail-closed, third steering axis) and
// must NOT forward a request baseId to provisioning.
function writeVariantBody(src, name) {
  const startMarker = `function ${name}(req, rawInput = {}) {`
  const start = src.indexOf(startMarker)
  assert.notEqual(start, -1, `write normalizer ${name} not found`)
  const end = src.indexOf('\n}', start)
  return src.slice(start, end).replace(/\/\/[^\n]*/g, '')  // strip comments — guards reason about code, not prose
}
for (const name of ['stockPreparationTargetWriteInput', 'stockPreparationSandboxTargetWriteInput', 'stockPreparationMvpTargetWriteInput', 'stockPreparationMvpRepairInput']) {
  const body = writeVariantBody(ROUTES_SRC, name)
  check(`${name}: rejects an explicit request baseId (assertNoRequestBaseId)`, () => {
    assert.equal(body.includes('assertNoRequestBaseId(rawInput)'), true, `${name} must call assertNoRequestBaseId(rawInput) before building the input`)
  })
  check(`${name}: does NOT forward a request baseId into the resolved write input`, () => {
    assert.equal(body.includes('baseId: input.baseId'), false, `${name} must not carry baseId: input.baseId — a request baseId is a cross-tenant steering axis`)
  })
}

// GHSA-m6qv step-1 follow-up (owner P1): stagingInstall is a same-class tenant-scoped STRUCTURE write
// but derives INLINE in the handler (not via a *WriteInput normalizer) — the original tripwire missed it.
// Assert the handler body directly.
{
  const body = handlerBody(ROUTES_SRC, 'stagingInstall')
  check('stagingInstall: derives tenant from the authenticated principal (resolveAuthUserTenantId)', () => {
    assert.equal(body.includes('resolveAuthUserTenantId(req)'), true, 'stagingInstall must call resolveAuthUserTenantId(req)')
  })
  check('stagingInstall: does NOT derive tenant from the request-steerable resolveTenantId(req, ...)', () => {
    assert.equal(/resolveTenantId\(req,/.test(body), false, 'stagingInstall must not call resolveTenantId(req, body/input) — writes cannot inherit a tenantless platform admin request-selected read scope')
  })
  check('stagingInstall: the ONLY staging-project derivation passes undefined (no request projectId steers it)', () => {
    const calls = body.match(/resolveIntegrationStagingProjectId\(tenantId, [^)]*\)/g) || []
    assert.ok(calls.length > 0, 'stagingInstall must derive the staging project id')
    assert.ok(calls.every((c) => c === 'resolveIntegrationStagingProjectId(tenantId, undefined)'), `stagingInstall must derive the staging project with undefined (got ${JSON.stringify(calls)})`)
  })
  // Assert BOTH sources DISTINCTLY — a count>=2 could be satisfied by checking `body` twice, leaving the
  // query hole open (owner: exactly that regression stayed static-green under a count-only guard).
  check('stagingInstall: rejects an explicit baseId from the request BODY (assertNoRequestBaseId(body))', () => {
    assert.equal(body.includes('assertNoRequestBaseId(body)'), true, 'stagingInstall must call assertNoRequestBaseId(body)')
  })
  check('stagingInstall: rejects an explicit baseId from the request QUERY (assertNoRequestBaseId(query))', () => {
    assert.equal(body.includes('assertNoRequestBaseId(query)'), true, 'stagingInstall must call assertNoRequestBaseId(query) — a baseId can also arrive on the query string')
  })
}

// ── #5442 通知下一步 (F3): THE HANDOFF FACES, ENROLLED ───────────────────────────────────────────
// This file's header promises that "a new write route … that reaches back for `resolveTenantId(req,
// input)` … fails the build here". `stockPreparationHandoffAdvance` is the first tenant-scoped write
// added since that promise was made, and it was enrolled in NEITHER list — reverting its tenant
// derivation to the pre-#5445 form left this suite green (62 passed, 0 failed) while the dynamic
// witnesses in stock-preparation-handoff.test.cjs went red. The dynamic ones are the real guard; this
// one exists because dynamic witnesses can be deleted in the same commit that regresses the code.
//
// THE ASSERTIONS ARE SHAPED DIFFERENTLY FROM THE TEN ABOVE, and deliberately. Those routes are the
// resolveAuthUserTenantId era: derive the tenant from `user.tenantId` and never from the request. That
// is no longer sufficient here, because `user.tenantId` IS request-fillable — the auth middleware
// copies the x-tenant-id header onto it whenever the verified token carries no tenant claim. These two
// routes must go further and make the HOST vouch for the (principal, tenant) pairing, so what is
// pinned is the presence of `resolveOperatorValueScope(` and the ABSENCE of BOTH older derivations.
//
// The STATUS route is included even though its payload is values-free: it is still the route whose
// tenant a header used to decide, and "it only reads" is exactly the argument that left it out.
for (const name of ['stockPreparationHandoffAdvance', 'stockPreparationHandoffStatus']) {
  const body = handlerBody(ROUTES_SRC, name)

  check(`${name}: does NOT derive tenant via the request-steerable resolveTenantId(req, ...)`, () => {
    assert.equal(
      /resolveTenantId\(req,/.test(body),
      false,
      `${name} calls resolveTenantId(req, …) — it lets a tenantless platform admin select the tenant from the request, which on this route decides whose cursor moves and whose project number is announced`,
    )
  })

  check(`${name}: does NOT derive tenant from the header-fillable user.tenantId (resolveAuthUserTenantId)`, () => {
    assert.equal(
      body.includes('resolveAuthUserTenantId(req)'),
      false,
      `${name} calls resolveAuthUserTenantId(req) — that reads user.tenantId, which the auth middleware fills from the x-tenant-id HEADER when the token carries no tenant claim; on this route that header would choose whose chain advances`,
    )
  })

  check(`${name}: derives tenant through the host-vouched operator scope (resolveOperatorValueScope)`, () => {
    assert.equal(
      body.includes('resolveOperatorValueScope('),
      true,
      `${name} must resolve its tenant through resolveOperatorValueScope — the #5445 seam that prefers the VERIFIED claim, refuses a contradicting carrier, refuses a tenantless principal, and makes the host vouch for the pairing`,
    )
  })

  check(`${name}: uses the RESOLVED tenant, not one it re-derived afterwards`, () => {
    assert.equal(
      body.includes('scope.tenantId'),
      true,
      `${name} must take its tenant from the resolved scope (scope.tenantId); calling the resolver and then using something else would pass the check above while changing nothing`,
    )
  })
}

// The advance route is additionally the one that SPEAKS OUTSIDE THE SYSTEM, so pin that its
// deploy-config chain is checked against the resolved tenant before anything is written or sent.
check('stockPreparationHandoffAdvance: checks the configured chain belongs to the resolved tenant', () => {
  const body = handlerBody(ROUTES_SRC, 'stockPreparationHandoffAdvance')
  assert.equal(
    body.includes('requireStockPreparationHandoffChainForTenant(chain, tenantId)'),
    true,
    'stockPreparationHandoffAdvance must refuse a chain bound to another tenant — the DingTalk destinations are deploy config and nothing downstream relates them to the advancing tenant',
  )
})

// ── The VALUE-BEARING READS: the same tripwire, pointed the other way ────────────────────────────
//
// The GETs below are the ONLY stock-prep reads that carry customer values to the caller (project
// numbers and names, material names and quantities, an author's own entered value), and the POSTs
// beside them are the writes that AUTHOR those same values or move the chain that carries them. They
// are one set here because they answer one question — whose data is this — and they do NOT use
// `resolveAuthUserTenantId` — they use `resolveOperatorValueScope`, which is stricter still: it
// prefers a VERIFIED token claim, refuses a request-carried tenant, refuses a header that
// contradicts the claim, refuses a principal with no tenant of its own, and makes the HOST vouch for
// the (user, tenant) pairing. `user.tenantId` alone is not enough here, because the host's auth
// middleware fills that field from the `x-tenant-id` REQUEST HEADER when a token carries no tenant
// claim — so on a claimless deployment `resolveTenantId` would let a header pick whose values are
// served.
//
// WHY STATIC. Every route-level behaviour test enters through the handler and therefore only ever
// sees the scope that IS resolved; swapping `scope.tenantId` for `resolveTenantId(req, input)` at
// the derivation sites kept all nine plugin suites green. Only a source-level assertion says "this
// class of handler does not reach for the request-steerable resolver at all", and only that form
// stays true when a fifth value-bearing read arrives.
// DERIVED, NOT TYPED. A hand-kept list is a guard that can be disarmed by deleting a line from
// itself: removing the board from this array left every assertion below still passing, on a
// smaller set, and said nothing. So the set is SCANNED out of the route source — every handler
// that calls `resolveOperatorValueScope(` is by definition deciding whose VALUES it may show —
// and then cross-checked against a pinned literal. A fifth value-bearing read joins the tripwire
// automatically; deleting one becomes a visible edit to a pinned constant that this file refuses.
function operatorValueHandlerBody(src, name) {
  const body = handlerBody(src, name)
  if (!body.includes('return readRegisteredSnapshot(req, res')) return body
  const start = src.indexOf('  async function readRegisteredSnapshot(')
  const end = src.indexOf('  async function recheckDeferredAccess(', start)
  assert.ok(start >= 0 && end > start, 'the registered snapshot read must have a bounded shared handler')
  return body + src.slice(start, end)
}

function handlersCallingOperatorValueScope(src) {
  const found = []
  const pattern = /\n {4}async ([A-Za-z0-9_$]+)\(req, res\) \{/g
  let match = pattern.exec(src)
  while (match) {
    const body = operatorValueHandlerBody(src, match[1])
    if (body.includes('resolveOperatorValueScope(')) found.push(match[1])
    match = pattern.exec(src)
  }
  return found.sort()
}

/** The value-bearing reads as of this commit. A change here is a deliberate, reviewable act. */
const PINNED_VALUE_BEARING_READ_HANDLERS = [
  // 结转 (#5459). Its confirm face derives the tenant through the same host-vouched operator scope,
  // so the DERIVED scan picked it up the moment that PR landed — which is exactly what deriving the
  // set is for: a surface joined this tripwire without anyone remembering to enrol it.
  'stockPreparationCarryConfirm',
  // W4 (F3). The confirm is the WRITE half of the value-entry read directly below it, and it kept
  // `resolveAuthUserTenantId` when #5445 converted its two siblings — so reading an entered value was
  // proven and writing one was not, on the same three-route family. Converting it puts it in the
  // DERIVED scan, which is why it appears here: the pin is how a reviewer sees the family closed.
  'stockPreparationConfirmationDecisionsConfirm',
  'stockPreparationConfirmationDecisionsValueEntry',
  // 通知下一步 (#5442). The two handoff faces derive their tenant through the same host-vouched
  // operator scope, so the DERIVED set picked them up the moment that PR landed — which is the point
  // of deriving it. They are pinned here rather than special-cased: the three per-handler checks
  // below are exactly the ones #5442's own block already makes of them, so running them twice costs
  // nothing and means a future regression on either is caught by whichever guard is read first.
  'stockPreparationHandoffAdvance',
  'stockPreparationHandoffStatus',
  'stockPreparationOperatorProjectBoard',
  'stockPreparationOperatorProjectDirectory',
  'stockPreparationPrepLineExport',
  // 一个项目一张备料表 (S1, ADR adr-stock-prep-project-sheets-20261008). All three derive their tenant
  // through the host-vouched operator scope, exactly like the board: the registry they read is keyed
  // by that tenant, so ABSENT / ACTIVE / ARCHIVED is only ever a fact about the caller's own tenant.
  // The CREATE is a WRITE (it provisions a sheet and registers it) and, like the confirm, is pinned
  // here because the scope it resolves is what decides which tenant's staging project the sheet
  // lands in. All three are behind the default-OFF switch and refuse 404 before any IO without it.
  'stockPreparationProjectTargetCreate',
  'stockPreparationProjectTargetGet',
  'stockPreparationProjectTargetList',
  // S4 (ADR §6, register R-38). ARCHIVE and RESTORE are WRITES to the registry row of the caller's
  // own tenant — the tenant the scope proves keys the row they flip, so a header-fillable tenant
  // here would archive another tenant's project. Neither derives a staging project (they touch no
  // sheet), so neither is in the inline-staging set below.
  'stockPreparationProjectTargetArchive',
  'stockPreparationProjectTargetRestore',
  // S3 (ADR §5, register R-37). The project-fields GET / PATCH are the ONLY surfaces that carry the
  // three free-text project-level columns (负责人 / 备注 / 计划完成), so WHOSE registry row they read
  // or write must come from the host-vouched scope — a header-fillable tenant here would read or
  // overwrite another tenant's texts. Neither derives a staging project (they touch no sheet). The
  // overview REFRESH derives the staging project whose overview it projects into and every project
  // sheet is counted through, so it IS in the inline-staging set below — and so is the fix-round-1
  // overview ENSURE (PULL), which creates the overview in that staging project.
  'stockPreparationProjectFieldsGet',
  'stockPreparationProjectFieldsUpdate',
  // 备料分批拉取第一期 step 3 PR B (register R-53 / R-54). The pilot READ answers a readiness list about the
  // caller's OWN tenant's registry row and sheet (values-free, but WHOSE row is decided by the scope), and
  // the ENABLE is a WRITE — it bumps the sheet's generation, asks the host to stamp the sheet closed for
  // grid export and marks the registry row — keyed by the tenant this scope proves: a header-fillable
  // tenant here would mark another tenant's project pilot. Both derive their staging project in the shared
  // readiness helper (`evaluateStockPreparationProjectPilotReadiness`, from the scope's tenant with no
  // request projectId), not inline, so neither is in the inline-staging set below.
  'stockPreparationProjectPilotEnable',
  'stockPreparationProjectPilotGet',
  // 人工补充行 B4 (ADR adr-stock-prep-manual-rows-20261030 §4; register R-68). The switch READ answers the caller's
  // OWN tenant's project sheet switch and its last pull's reminder (record handles), and the SET is a WRITE — one field
  // property of that sheet's key column, through the host's provisioning port — keyed by the tenant this scope proves:
  // a header-fillable tenant here would read or flip another tenant's project switch. Both derive the staging project
  // the provisioning port is addressed to INLINE, from the scope with no request projectId (the inline set below).
  'stockPreparationProjectManualRowsGet',
  'stockPreparationProjectManualRowsSet',
  // Preview settings use the tenant registry directly, with no staging-project access.
  'stockPreparationProjectMaterialChangeRulesGet',
  'stockPreparationProjectMaterialChangeRulesSet',
  'stockPreparationMaterialChangeRulesUsage',
  // The shared rule plans: the list and the save touch the tenant's library only, the apply also its registry row.
  'stockPreparationMaterialRulePlansList',
  'stockPreparationMaterialRulePlanSave',
  'stockPreparationProjectMaterialRulePlanApply',
  // Both operations use the proven tenant for source selection and snapshot access.
  'stockPreparationInventoryStatus',
  'stockPreparationInventoryRefresh',
  'stockPreparationShortage',
  // 批次标识 BI-1b (register R-65). The pull-batch status READ answers the caller's OWN tenant's project sheet state
  // (values-free, but WHOSE sheet is decided by the scope). It derives its staging project in the shared status-deps
  // helper (`pullBatchStatusDepsFor`, from the scope's tenant with no request projectId), not inline, so it is not in
  // the inline-staging set below.
  'stockPreparationProjectPullBatchGet',
  // The default K3 warehouse code is the caller's own tenant value; the write touches that tenant's settings row only.
  'stockPreparationDefaultWarehouseGet',
  'stockPreparationDefaultWarehouseSet',
  // 批次标识 BI-7 (register R-65). The three pull-batch SETTINGS routes: the READ answers the caller's OWN tenant's
  // default and its registered sheets' captured values (with their project numbers, admin), and the two POSTs are
  // WRITES to that tenant's settings row / to one of its sheets' ledger rows — keyed by the tenant this scope proves:
  // a header-fillable tenant here would read or change another tenant's settings. None derives a staging project
  // (they touch no sheet, only the plugin ledger), so none is in the inline-staging set below.
  'stockPreparationPullBatchSettingsGet',
  'stockPreparationPullBatchSettingsSet',
  'stockPreparationProjectPullBatchSettingsSet',
  // 批次标识 BI-2 (register R-65). The per-sheet install WRITES the caller's OWN tenant's project sheet (owner gate ② per
  // sheet). It derives its staging project in its deps helper (`pullBatchInstallDepsFor`, from the scope's tenant with no
  // request projectId), not inline, so it is not in the inline-staging set below.
  'stockPreparationProjectPullBatchInstall',
  // Batch-refresh step 6d-1b (S6-5; register R-91). The two CENSUS reads answer the caller's OWN tenant's registry rows and
  // project sheets (counts; the project form also the PRIVATE component handles, admin), and the acknowledgement / revoke
  // are WRITES to that tenant's component ruling ledger — keyed by the tenant this scope proves: a header-fillable tenant
  // here would read another tenant's sheets or acknowledge a remnant on its project. They derive the staging project in
  // the shared census helpers (`readStockPreparationCensusRows` / `readStockPreparationCensusHumanFieldIds`, from the
  // scope's tenant with no request projectId), not inline, so none is in the inline-staging set below.
  'stockPreparationSheetCensusList',
  // The dispatch history resolves the PULL tenant before looking up the physical snapshot.
  'stockPreparationSnapshotDispatchHistory',
  'stockPreparationSnapshotReceivedLines',
  'stockPreparationSnapshotChanges',
  'stockPreparationProjectSnapshotBatches',
  'stockPreparationProjectSheetCensusGet',
  'stockPreparationProjectRemnantAcknowledge',
  'stockPreparationProjectRemnantAcknowledgementRevoke',
  'stockPreparationProjectOverviewRefresh',
  'stockPreparationProjectOverviewEnsure',
  // S5b (R-39) 「成员与权限」. Adding project sheets to a custom role is a WRITE (a G1 grant per sheet) and
  // the sheets it may name are the caller's OWN tenant's registry rows — keyed by the tenant this scope
  // proves, so a header-fillable tenant here would grant a role on another tenant's project sheet. The
  // other three members handlers resolve no tenant at all (roles are platform-global) and are not here.
  'stockPreparationMembersCustomRoleProjectTargets',
  // 对账限本人可见项目 WAS PINNED HERE AND IS NOT ANY MORE — said out loud, because the assertion
  // below asks whoever removes a member to say so. #5516 gave reconcile a project-visibility gate
  // that resolved an operator scope to decide WHOSE project directory answered "is this projectNo one
  // of yours"; the owner ruled on 2026-09-06 that stock-prep will not do project ownership, and the
  // gate was deleted rather than left behind a default-off env switch. With it went the only
  // `resolveOperatorValueScope(` in that handler, so the SOURCE SCAN no longer finds it and pinning it
  // here would fail the derived-equals-pinned check from the other side.
  //
  // WHAT THAT WOULD HAVE GIVEN UP, AND WHERE IT WENT INSTEAD. Leaving it at "it drops out of the
  // derived set" would have silently unwatched two derivations that have NOTHING to do with the
  // deleted gate: reconcile's LEDGER tenant (`resolveAuthUserTenantId(req)`) and its LEDGER staging
  // project (`resolveIntegrationStagingProjectId(tenantId, undefined)`), both of which predate #5516
  // and are both still there. Membership-derived coverage cannot hold them, because membership is
  // exactly what the deletion changed. They are pinned BY NAME instead, in
  // `LEDGER_WRITES_PINNED_BY_NAME` at the foot of this file, in a loop that walks its own keys —
  // see the header there for the mutation that proved the hole was real.
  //
  // THE x-tenant-id EXPOSURE THIS ROUTE STILL CARRIES, kept here because this is the entry that
  // says "the boundary is the tenant" and the next reader must not take that for "the tenant is
  // proven". `resolveAuthUserTenantId`'s body is `user.tenantId`, which is filled from the
  // `x-tenant-id` REQUEST HEADER on a deployment with the tenant-claim flag off. On the OPERATOR
  // branch the header cannot lie: `requireTableActionAccess` resolves an operator scope for its
  // refusals, a scope that contradicts the carrier is refused OPERATOR_SCOPE_TENANT_CONTRADICTED,
  // and a principal with no tenant is refused before that — so the two values are provably equal.
  // The legacy `integration:admin` branch returns from that helper (see :992-998) before the scope,
  // and its header exposure is the pre-existing one neither #5516 nor this change touches.
  // 缺件清单 (W3a). THE ONLY MEMBER WITH A VALUE-BEARING OPT-IN ON A VALUES-FREE ROUTE — it is a
  // values-free route with a value-bearing OPT-IN, and that difference is why it needs the carve-out
  // spelled out in VALUE_BEARING_READS_WITH_GATED_LEGACY_TENANT below rather than a quiet edit to
  // the blanket check. Without `includeMissingComponents: true` this handler is byte-for-byte the
  // `read`-tier trial it has always been, counts and hashes only, and it must stay reachable by the
  // legacy `integration:read` tier that has always run it.
  'tableActionDryRun',
  // R67 ④ — the background dry-run's POLL. Its stored result is `tableActionDryRun`'s response, so a
  // job enqueued with the opt-in carries the same part numbers; the poll that may read it back proves
  // the same scope, under the same carve-out below, and is otherwise the same values-free read.
  'tableActionDryRunJobGet',
].sort()

const VALUE_BEARING_READ_HANDLERS = handlersCallingOperatorValueScope(ROUTES_SRC)

check('the value-bearing read set is DERIVED from the source and is not empty', () => {
  assert.ok(
    VALUE_BEARING_READ_HANDLERS.length > 0,
    'the scan found no handler calling resolveOperatorValueScope( — the derivation broke, and every '
    + 'per-handler assertion below became vacuous',
  )
})

check('the derived set equals the pinned set (a new value-bearing read must be pinned here)', () => {
  assert.deepEqual(
    VALUE_BEARING_READ_HANDLERS,
    PINNED_VALUE_BEARING_READ_HANDLERS,
    'a handler that resolves an operator VALUE scope has been added or removed. If added: it carries '
    + 'customer values, so pin it here and let the three checks below run over it. If removed: say so '
    + 'in the pin.',
  )
})

// The ones that derive their staging project inline.
const VALUE_BEARING_READS_WITH_INLINE_STAGING = new Set([
  'stockPreparationShortage',
  // The export's SHEET is the bound table action's deploy-time target, but it now derives the
  // staging project that sheet must belong to (its tenant wall, shared with the carry) — and that
  // derivation must come from the resolved scope with no request projectId, or a caller could name
  // the project the wall compares against.
  'stockPreparationPrepLineExport',
  'stockPreparationConfirmationDecisionsValueEntry',
  // The confirm derives its staging project inline too, and it WRITES into it — so the check that
  // the project comes from the resolved scope with no request projectId matters more here than on
  // any read in this set.
  'stockPreparationConfirmationDecisionsConfirm',
  'stockPreparationOperatorProjectDirectory',
  'stockPreparationOperatorProjectBoard',
  // S3 (R-37): the overview refresh projects into the overview of, and counts every project sheet
  // through, the staging project it derives — from the resolved scope with no request projectId. The
  // fix-round-1 ENSURE creates the overview in that same staging project, derived the same way.
  'stockPreparationProjectOverviewRefresh',
  'stockPreparationProjectOverviewEnsure',
  // 通知下一步 (#6121). The advance probes the deploy-global bound sheet for "does this project have
  // rows" before it writes, so it now runs the shared target tenant wall first — and the staging
  // project that wall compares against must come from the resolved scope with no request projectId,
  // or a caller could name the project the registry is asked about.
  'stockPreparationHandoffAdvance',
  // 一个项目一张备料表 (S1). The GET derives the staging project for the deep-link handles and the
  // row scan; the CREATE derives the staging project the new sheet is PROVISIONED INTO and the
  // registry row is keyed by — a request projectId here would let a caller plant a sheet in another
  // tenant's staging project. (The list route derives none: it reads registry rows by tenant only.)
  'stockPreparationProjectTargetCreate',
  'stockPreparationProjectTargetGet',
  // 人工补充行 B4 (R-68): the switch read and set address the host's provisioning port (the key column's field read and
  // its one-key patch) in the staging project derived from the scope — a request projectId here would let a caller
  // read or flip a switch in another tenant's staging project.
  'stockPreparationProjectManualRowsGet',
  'stockPreparationProjectManualRowsSet',
  // S5b (R-39): the project-sheet add derives the staging project the G1 grant names (the plugin-scope
  // wrapper then requires the sheet to be the one derived for it) — from the scope, never the request.
  'stockPreparationMembersCustomRoleProjectTargets',
])

/**
 * THE ONE CARVE-OUT, and the stricter assertion that replaces the blanket one.
 *
 * `tableActionDryRun` is a values-free `read` route with a value-bearing OPT-IN. It cannot drop
 * `resolveTenantId` outright: the legacy `integration:read` tier has always been able to run a trial
 * and see the counts, that path derives its tenant exactly as it always did, and taking it away to
 * ship a part-number list would break a surface nobody asked to break.
 *
 * So the rule for this handler is narrower AND stronger than "never mentions resolveTenantId": the
 * VALUE path must not be able to reach it. That is asserted as an exact source form —
 *
 *     const dryRunTenantId = valueScope ? valueScope.tenantId : resolveTenantId(req, {})
 *
 * — plus "there is exactly ONE resolveTenantId call in the handler", so a second, ungated derivation
 * cannot be slipped in beside it. A handler that stopped honouring the ternary, or grew a second
 * call, fails here. Nothing else is exempt: adding a name to this set is a visible, reviewable edit.
 */
const VALUE_BEARING_READS_WITH_GATED_LEGACY_TENANT = new Map([
  ['tableActionDryRun', 'const dryRunTenantId = valueScope ? valueScope.tenantId : resolveTenantId(req, {})'],
  // R67 ④: the poll derives the tenant its job record is keyed by in the SAME gated form — the value
  // job (opt-in) is only addressable through the proven scope.
  ['tableActionDryRunJobGet', 'const dryRunTenantId = valueScope ? valueScope.tenantId : resolveTenantId(req, {})'],
])

/**
 * HANDLERS THAT DERIVE MORE THAN ONE STAGING PROJECT — the blanket inline-staging check below cannot
 * cover them (it demands that EVERY derivation read `scope.tenantId`), and leaving them out entirely
 * would mean nothing pins the one derivation that matters.
 *
 * EMPTY SINCE 2026-09-06, and kept rather than deleted. Its only member was
 * `tableActionConfirmationDecisionsReconcile`, which derived two: the deleted project gate's, from
 * `reconcileScope.tenantId`, and the LEDGER's, which predates that gate and is still there. With the
 * gate gone the handler derives one staging project again AND no longer resolves an operator scope,
 * so it is out of the derived set entirely and there is nothing here for this map to pin. The
 * machinery stays because the next handler with two derivations must land in a reviewed pair rather
 * than in a fresh idea about how to pin them.
 *
 * THE SURVIVING DERIVATION DID NOT GO UNPINNED WITH IT. `resolveIntegrationStagingProjectId(tenantId,
 * undefined)` — the ledger write's — is pinned exhaustively in `LEDGER_WRITES_PINNED_BY_NAME` below,
 * which is where it belongs now that reconcile is not in the derived set this map hangs off.
 */
const VALUE_BEARING_READS_WITH_MULTIPLE_STAGING = new Map([])

for (const name of VALUE_BEARING_READ_HANDLERS) {
  const body = operatorValueHandlerBody(ROUTES_SRC, name)

  if (VALUE_BEARING_READS_WITH_GATED_LEGACY_TENANT.has(name)) {
    const gatedForm = VALUE_BEARING_READS_WITH_GATED_LEGACY_TENANT.get(name)
    check(`${name}: the request-steerable resolveTenantId is unreachable on the VALUE path`, () => {
      assert.ok(
        body.includes(gatedForm),
        `${name} must derive its tenant as \`${gatedForm}\` — the proven scope on the value path, the legacy derivation only without it`,
      )
      assert.equal(
        (body.match(/resolveTenantId\(/g) || []).length,
        1,
        `${name} must call resolveTenantId exactly once, inside the gated ternary — a second call would be an ungated derivation`,
      )
    })
  } else {
    check(`${name}: does NOT derive tenant via the request-steerable resolveTenantId`, () => {
      assert.equal(
        /resolveTenantId\(/.test(body),
        false,
        `${name} calls resolveTenantId(...) — a VALUE-BEARING read must derive its tenant from resolveOperatorValueScope, which is the sole tenancy authority on this plane`,
      )
    })
  }

  check(`${name}: does NOT read user.tenantId directly`, () => {
    assert.equal(
      /user\.tenantId/.test(body),
      false,
      `${name} reads user.tenantId — that field is filled from the x-tenant-id REQUEST HEADER on a tenant-claimless deployment, so it is not a verified claim`,
    )
  })

  check(`${name}: derives WHOSE values through resolveOperatorValueScope`, () => {
    assert.equal(
      body.includes('resolveOperatorValueScope('),
      true,
      `${name} must resolve the operator value scope`,
    )
  })

  if (VALUE_BEARING_READS_WITH_MULTIPLE_STAGING.has(name)) {
    const expected = VALUE_BEARING_READS_WITH_MULTIPLE_STAGING.get(name)
    check(`${name}: every staging derivation is one of the two reviewed forms`, () => {
      const calls = body.match(/resolveIntegrationStagingProjectId\([^)]*\)/g) || []
      assert.ok(calls.length > 0, `${name} must derive its staging project`)
      assert.ok(
        calls.includes(expected[0]),
        `${name} must derive the VISIBILITY check's staging project as \`${expected[0]}\` — from the scope it resolved, never from the request`,
      )
      assert.ok(
        calls.every((call) => expected.includes(call)),
        `${name} grew a staging derivation nobody reviewed (got ${JSON.stringify(calls)}, expected only ${JSON.stringify(expected)})`,
      )
    })
  }

  // History uses "operator" for the verified principal and "scope" for the later project/sheet tuple.
  if (['stockPreparationSnapshotDispatchHistory', 'stockPreparationSnapshotReceivedLines', 'stockPreparationSnapshotChanges'].includes(name)) {
    check(name + ': the physical snapshot belongs to the verified operator staging project', () => {
      assert.ok(body.includes('const operator = await resolveOperatorValueScope('))
      assert.deepEqual(body.match(/resolveIntegrationStagingProjectId\([^)]*\)/g) || [], [
        'resolveIntegrationStagingProjectId(operator.tenantId, undefined)',
      ])
    })
  }

  if (VALUE_BEARING_READS_WITH_INLINE_STAGING.has(name)) {
    check(`${name}: the staging project comes from the RESOLVED SCOPE, with no request projectId`, () => {
      const calls = body.match(/resolveIntegrationStagingProjectId\([^)]*\)/g) || []
      assert.ok(calls.length > 0, `${name} must derive its staging project`)
      assert.ok(
        calls.every((call) => call === 'resolveIntegrationStagingProjectId(scope.tenantId, undefined)'),
        `${name} must derive the staging project from scope.tenantId with undefined (got ${JSON.stringify(calls)})`,
      )
    })
  }
}

// ── LEDGER WRITES PINNED BY NAME — coverage that no membership list can drop ─────────────────────
//
// WHY THIS EXISTS AS A THIRD LOOP. Both loops above are MEMBERSHIP-derived. The write list is
// hand-kept; the value-bearing list is derived by SOURCE SCAN (a handler is in it iff its body calls
// `resolveOperatorValueScope(`). Membership-derived coverage has one failure mode, and on 2026-09-06
// it fired: deleting 对账限本人可见项目 removed the only `resolveOperatorValueScope(` from
// `tableActionConfirmationDecisionsReconcile`, so the handler left the derived set as a SIDE EFFECT
// of an edit that was about something else entirely — and took with it the pins on two derivations
// the gate never owned. Nothing about those derivations changed; they simply stopped being watched.
//
// THE HOLE WAS MEASURED, NOT REASONED ABOUT. With reconcile out of the derived set and nothing here,
// both of these edits passed this whole file (they fail on the commit before the deletion):
//   - `const tenantId = resolveTenantId(req, {})` in place of `resolveAuthUserTenantId(req)` — the
//     GHSA-m6qv steering vector this file exists for, on the route whose orphan sweep rewrites other
//     people's PENDING ledger rows;
//   - `resolveIntegrationStagingProjectId(tenantId, body.parameters.projectId)` in place of
//     `(tenantId, undefined)` — the second vector, a request-supplied `X:integration-core` projectId
//     returned verbatim.
//
// SO: pinned BY NAME, in a loop that walks THIS MAP's own keys. A handler listed here is checked
// because it is listed here — not because it is still in somebody else's set — and dropping it takes
// a deliberate edit to this map rather than an unrelated refactor.
//
// AND EXHAUSTIVELY, which is the other half. The write loop's staging check is an ABSENCE check
// against one literal spelling (`resolveIntegrationStagingProjectId(tenantId, input.projectId)`), so
// `body.parameters.projectId` — the same vulnerability, spelled the way THIS route names its input —
// walks straight through it. Here EVERY derivation in the body must be one of the reviewed forms, so
// a new spelling is a failure rather than a gap.
const LEDGER_WRITES_PINNED_BY_NAME = new Map([
  ['tableActionConfirmationDecisionsReconcile', {
    // The LEDGER write's staging project, and the only one this handler derives since the project
    // gate was deleted. `reconcileConfirmationDecisions` supersedes PENDING rows inside it.
    staging: ['resolveIntegrationStagingProjectId(tenantId, undefined)'],
  }],
])

for (const [name, pin] of LEDGER_WRITES_PINNED_BY_NAME) {
  const body = handlerBody(ROUTES_SRC, name)

  check(`${name}: derives its ledger tenant from the authenticated principal (resolveAuthUserTenantId)`, () => {
    assert.equal(
      body.includes('resolveAuthUserTenantId(req)'),
      true,
      `${name} must derive the tenant it writes under from resolveAuthUserTenantId(req)`,
    )
  })

  check(`${name}: does NOT derive tenant via the request-steerable resolveTenantId, in ANY form`, () => {
    assert.equal(
      /resolveTenantId\(/.test(body),
      false,
      `${name} calls resolveTenantId(...) — that resolver reads the REQUEST first (input/query/params tenantId) and skips the mismatch check for admins, which on this ledger write is a cross-tenant steering vector`,
    )
  })

  check(`${name}: does NOT read user.tenantId directly`, () => {
    assert.equal(
      /user\.tenantId/.test(body),
      false,
      `${name} reads user.tenantId inline — go through resolveAuthUserTenantId(req) so there is one derivation to audit, not two`,
    )
  })

  check(`${name}: every staging derivation is one of the reviewed forms`, () => {
    const calls = body.match(/resolveIntegrationStagingProjectId\([^)]*\)/g) || []
    assert.ok(calls.length > 0, `${name} must derive its staging project`)
    assert.ok(
      calls.every((call) => pin.staging.includes(call)),
      `${name} grew a staging derivation nobody reviewed (got ${JSON.stringify(calls)}, expected only ${JSON.stringify(pin.staging)}) — a request-supplied projectId is returned VERBATIM by that helper, so anything but \`undefined\` in the second argument steers the write off this tenant`,
    )
    for (const form of pin.staging) {
      assert.ok(
        calls.includes(form),
        `${name} no longer derives \`${form}\` — if the derivation moved or was renamed, re-pin it here rather than deleting the entry`,
      )
    }
  })
}

console.log(`\nstock-preparation-tenant-scoped-write-guard.test.cjs: ${passed} passed, ${failed} failed`)
if (failed > 0) {
  console.error('stock-preparation-tenant-scoped-write-guard.test.cjs FAILED')
  process.exit(1)
}
console.log('stock-preparation-tenant-scoped-write-guard.test.cjs OK')
