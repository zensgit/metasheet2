import test from 'node:test'
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'

// T4 (#3751, closeout §5b) companion contract test — the harness itself, no live server needed.
// Same posture as stock-preparation-mvp-postdeploy-smoke.test.mjs: pin the fixture invariants the
// deployed run depends on, the closed values-free projections, and the sanitizing output layer.

import {
  ALWAYS_PREP_LINE_ROUTES,
  OPTIONAL_PREP_LINE_ROUTES,
  PREP_LINE_ROUTE_UNIVERSE,
  PREP_LINE_ROW_KEYS,
  SUMMARY_HEADER,
  T4_ALLOWED_ERROR_CODES,
  T4_ALLOWED_MODES,
  buildApprovedErpSourcePrelude,
  buildApprovedSourcePrelude,
  buildExtendedSmokeFixture,
  TARGET_BINDING_ECHO_LABELS,
  buildTargetOptionSetsFixture,
  formatSummaryBlock,
  leakScanSubject,
  sandboxTargetBindingEchoValid,
  normalizePrepLineRouteTemplate,
  prepLineRowProjectionValid,
  prepLineRowResolved,
  buildRequestDefaults,
  requestJson,
  runApprovedErpSourcePrelude,
  runApprovedSourcePrelude,
  safeCode,
  safeT4Mode,
  parseArgs,
} from './stock-preparation-prep-line-extended-smoke.mjs'

import {
  ALLOWED_ERROR_CODES,
  AUDIT_ACTIONS,
  ENGINE_MESSAGE_SENTINELS,
  MISSING,
  UNREGISTERED,
  buildOptionSetsFixture,
  leakScan,
} from './stock-preparation-mvp-postdeploy-smoke.mjs'

const require = createRequire(import.meta.url)

test('fixture: salted, 3-line BOM with parent refs, and every value-bearing token is a sentinel', () => {
  const fixture = buildExtendedSmokeFixture('t123', 'stockprep-t4')
  assert.equal(fixture.projectId, 'stockprep-t4-t123')
  assert.equal(fixture.snapshotBatchId, 'smoke_t4_batch_t123')
  assert.equal(fixture.expansionResult.rows.length, 3)
  assert.deepEqual(fixture.expansionResult.rowErrors, [])
  // B and C reference A as parent so the mapper resolves parentDrawingNo in-batch.
  assert.equal(fixture.expansionResult.rows[1].parentSourceId, fixture.expansionResult.rows[0].componentSourceId)
  assert.equal(fixture.expansionResult.rows[2].parentSourceId, fixture.expansionResult.rows[0].componentSourceId)
  for (const value of [
    fixture.drawingA, fixture.drawingB, fixture.drawingC,
    fixture.unitPlm, fixture.unitErp,
    fixture.erpItemA, fixture.erpItemB, fixture.erpItemC,
    fixture.materialA.erpMaterialName, fixture.materialB.erpMaterialName, fixture.materialC.erpMaterialName,
    fixture.sourceProjectNo, fixture.projectName,
    ...fixture.expansionResult.rows.map((row) => String(row.rawQuantity)),
  ]) {
    assert.ok(fixture.sentinels.includes(value), `sentinel list must include ${value}`)
  }
  // Different salts must never collide (fresh idempotency key per run).
  const other = buildExtendedSmokeFixture('t124', 'stockprep-t4')
  assert.notEqual(other.snapshotBatchId, fixture.snapshotBatchId)
  assert.notEqual(other.drawingA, fixture.drawingA)
})

test('fixture: THE T4 CACHE-JOIN INVARIANT — each cached material code EQUALS its BOM drawing', () => {
  // This is the whole point of T4 vs the W6 smoke (whose erpCodeA deliberately differs from its
  // drawings): the exact-code auto-match ladder joins line.childDrawingNo to material.erpMaterialCode.
  const fixture = buildExtendedSmokeFixture('t123')
  assert.equal(fixture.materialA.erpMaterialCode, fixture.drawingA)
  assert.equal(fixture.materialB.erpMaterialCode, fixture.drawingB)
  assert.equal(fixture.materialC.erpMaterialCode, fixture.drawingC)
  // Each material carries a FULL ERP identity (confirm-by-mappingId requires both identifiers).
  for (const material of [fixture.materialA, fixture.materialB, fixture.materialC]) {
    assert.ok(material.erpMaterialId.length > 0)
    assert.ok(material.erpMaterialInternalId.length > 0)
    // The generic unit rule matches only when material.issueUnit (when set) equals rule.erpIssueUnit.
    assert.equal(material.issueUnit, fixture.unitErp)
    assert.equal(material.materialStatus, 'active')
  }
  // The three material identities are distinct (no accidental upsert-merge).
  const ids = new Set([fixture.materialA.erpMaterialId, fixture.materialB.erpMaterialId, fixture.materialC.erpMaterialId])
  assert.equal(ids.size, 3)
})

// #5459: sandbox-target/ensure echoes the caller's own objectId inside data.targetBinding. The global
// scan reads those two bodies without that one member; everything else stays scanned.
function sandboxEnsureBody(fixture, overrides = {}) {
  return {
    ok: true,
    data: {
      ready: true,
      mode: 'sandbox_create',
      targetBindingAvailable: true,
      targetBinding: {
        sheetId: 'sheet_0123456789abcdef',
        objectId: fixture.sandboxObjectId,
        keyField: 'projectNo',
        fieldIdMap: { projectNo: 'fld_0123456789abcdef' },
        ...overrides,
      },
      evidence: { objectIdHash: 'a'.repeat(64) },
    },
  }
}

test('leak scan: the sandbox objectId is a sentinel, and the targetBinding echo is removed only from the two sandbox-target-ensure bodies', () => {
  const fixture = buildExtendedSmokeFixture('t123')
  assert.ok(fixture.sentinels.includes(fixture.sandboxObjectId))
  assert.ok(fixture.sentinels.includes(fixture.sandboxLabel))
  assert.deepEqual([...TARGET_BINDING_ECHO_LABELS], ['sandbox-target-ensure-1', 'sandbox-target-ensure-2'])

  for (const label of TARGET_BINDING_ECHO_LABELS) {
    const body = sandboxEnsureBody(fixture)
    // RED without the strip: the raw body carries the sentinel.
    assert.equal(leakScan(body, fixture.sentinels), false)
    const subject = leakScanSubject({ label, exempt: false, body })
    assert.equal(leakScan(subject, fixture.sentinels), true)
    assert.equal(Object.hasOwn(subject.data, 'targetBinding'), false)
    assert.equal(subject.data.mode, 'sandbox_create')
    // The collected body itself is never mutated.
    assert.equal(body.data.targetBinding.objectId, fixture.sandboxObjectId)
  }

  // Any other label: the same body is scanned unchanged, so it still leaks.
  const other = sandboxEnsureBody(fixture)
  assert.equal(leakScanSubject({ label: 'target-ensure-1', body: other }), other)
  assert.equal(leakScan(leakScanSubject({ label: 'target-ensure-1', body: other }), fixture.sentinels), false)

  // Only targetBinding is removed: the objectId (or the label) anywhere else in these bodies still leaks.
  const leakyEvidence = sandboxEnsureBody(fixture)
  leakyEvidence.data.evidence = { objectId: fixture.sandboxObjectId }
  assert.equal(leakScan(leakScanSubject({ label: 'sandbox-target-ensure-1', body: leakyEvidence }), fixture.sentinels), false)
  const leakyLabel = sandboxEnsureBody(fixture)
  leakyLabel.data.optionSync = { label: fixture.sandboxLabel }
  assert.equal(leakScan(leakScanSubject({ label: 'sandbox-target-ensure-2', body: leakyLabel }), fixture.sentinels), false)

  // Null or shapeless bodies stay scannable.
  assert.deepEqual(leakScanSubject({ label: 'sandbox-target-ensure-1', body: null }), {})
  assert.equal(leakScanSubject({ label: 'sandbox-target-ensure-1', body: { ok: false } }).ok, false)
})

test('sandboxTargetBindingEchoValid: the echo must be exactly the caller objectId, name a sheet, and carry no other sentinel', () => {
  const fixture = buildExtendedSmokeFixture('t123')
  const opts = { objectId: fixture.sandboxObjectId, sentinels: fixture.sentinels }
  const valid = () => sandboxEnsureBody(fixture).data.targetBinding
  assert.equal(sandboxTargetBindingEchoValid(valid(), opts), true)
  // Absent or null (the pre-#5459 shape) fails: this route now owes the deployer its binding.
  assert.equal(sandboxTargetBindingEchoValid(undefined, opts), false)
  assert.equal(sandboxTargetBindingEchoValid(null, opts), false)
  // A different objectId, or none.
  assert.equal(sandboxTargetBindingEchoValid({ ...valid(), objectId: `${fixture.sandboxObjectId}x` }, opts), false)
  assert.equal(sandboxTargetBindingEchoValid({ ...valid(), objectId: undefined }, opts), false)
  // No sheet named.
  assert.equal(sandboxTargetBindingEchoValid({ ...valid(), sheetId: '' }, opts), false)
  // Any other plaintext sentinel inside the binding.
  assert.equal(sandboxTargetBindingEchoValid({ ...valid(), fieldIdMap: { projectNo: fixture.sandboxLabel } }, opts), false)
  assert.equal(sandboxTargetBindingEchoValid({ ...valid(), keyField: fixture.drawingA }, opts), false)
  assert.equal(sandboxTargetBindingEchoValid({ ...valid(), sheetId: `s_${fixture.sandboxObjectId}` }, opts), false)
})

test('fixture: quantity sentinels dodge ISO-timestamp millisecond substrings (>=4 decimals)', () => {
  const fixture = buildExtendedSmokeFixture('t123')
  for (const row of fixture.expansionResult.rows) {
    const decimals = String(row.rawQuantity).split('.')[1] || ''
    assert.ok(decimals.length >= 4, `quantity ${row.rawQuantity} needs >=4 decimals`)
  }
  assert.equal(leakScan({ createdAt: '2026-07-14T09:03:53.512Z' }, fixture.sentinels), true)
  assert.equal(leakScan({ echoed: fixture.drawingB }, fixture.sentinels), false)
  assert.equal(leakScan({ nested: { deep: [fixture.materialC.erpMaterialName] } }, fixture.sentinels), false)
})

test('prep-line rows: closed values-free 10-key projection (shape-lock on the W5 read)', () => {
  assert.equal(PREP_LINE_ROW_KEYS.length, 10)
  const validRow = {
    stockPrepLineId: 'stockprep_line_x', snapshotBatchId: 'smoke_t4_batch_t1', snapshotLineId: 'line_x',
    prepStatus: 'draft', mappingStatus: 'matched', unitStatus: 'converted',
    exceptionCount: 0, hasIssueQty: true, hasErpTarget: true, createdFromRunId: 'stockprep_run_x',
  }
  assert.equal(prepLineRowProjectionValid([validRow]), true)
  assert.equal(prepLineRowProjectionValid([]), true)
  // Optional handles may be ABSENT — still valid.
  const { snapshotBatchId, createdFromRunId, ...bare } = validRow
  assert.equal(prepLineRowProjectionValid([bare]), true)
  // A value-bearing key (a drawing number / quantity / unit column) breaks the shape-lock.
  assert.equal(prepLineRowProjectionValid([{ ...validRow, childDrawingNo: 'LEAK' }]), false)
  assert.equal(prepLineRowProjectionValid([{ ...validRow, issueQtyFinal: 14.0625 }]), false)
  assert.equal(prepLineRowProjectionValid('not-an-array'), false)
  assert.equal(prepLineRowProjectionValid([null]), false)
})

test('prepLineRowResolved pins the fully-resolved summary shape and refuses every degradation', () => {
  const resolved = {
    prepStatus: 'draft', mappingStatus: 'matched', unitStatus: 'converted',
    exceptionCount: 0, hasIssueQty: true, hasErpTarget: true,
  }
  assert.equal(prepLineRowResolved(resolved), true)
  assert.equal(prepLineRowResolved({ ...resolved, prepStatus: 'held' }), false)
  assert.equal(prepLineRowResolved({ ...resolved, mappingStatus: 'pending_confirm' }), false)
  assert.equal(prepLineRowResolved({ ...resolved, unitStatus: 'missing_rule' }), false)
  assert.equal(prepLineRowResolved({ ...resolved, exceptionCount: 1 }), false)
  assert.equal(prepLineRowResolved({ ...resolved, hasIssueQty: false }), false)
  assert.equal(prepLineRowResolved({ ...resolved, hasErpTarget: false }), false)
  assert.equal(prepLineRowResolved(null), false)
})

test('T4 error-code registry: a CLOSED superset of the W6 registry plus the T2 route vocabulary', () => {
  for (const code of ALLOWED_ERROR_CODES) {
    assert.ok(T4_ALLOWED_ERROR_CODES.has(code), `W6 code ${code} must stay registered`)
  }
  for (const code of [
    'STOCK_PREPARATION_ERP_MATERIAL_SYNC_REQUEST_INVALID',
    'ERP_MATERIAL_SYNC_CONFIG_INVALID',
    'ERP_MATERIAL_SYNC_TARGET_NOT_PROVISIONED',
  ]) {
    assert.ok(T4_ALLOWED_ERROR_CODES.has(code), `T2 code ${code} must be registered`)
  }
  // The probes this smoke asserts on:
  assert.equal(safeCode('CONFIRM_MAPPING_TARGET_INCOMPLETE'), 'CONFIRM_MAPPING_TARGET_INCOMPLETE')
  assert.equal(safeCode('STOCK_PREPARATION_ERP_MATERIAL_SYNC_REQUEST_INVALID'), 'STOCK_PREPARATION_ERP_MATERIAL_SYNC_REQUEST_INVALID')
  // POISON: a server echoing a business value into `code` cannot reach the output.
  assert.equal(safeCode('T4DWG-A-t123'), UNREGISTERED)
  assert.equal(safeCode('M-001 材料图号'), UNREGISTERED)
  assert.equal(safeCode(null), MISSING)
})

test('T4 triggers the full closed 8-action audit vocabulary (parity with the W5b design)', () => {
  // The harness asserts >=1 scoped row for EVERY action in AUDIT_ACTIONS; this pins that the shared
  // vocabulary is exactly the 8 the chain (sync/confirm/retire x2, run, resolve x2) can produce.
  assert.deepEqual([...AUDIT_ACTIONS].sort(), [
    'exception_bulk_resolve',
    'exception_resolve',
    'generation_run',
    'mapping_candidates_sync',
    'mapping_confirm',
    'mapping_retire',
    'unit_confirm',
    'unit_retire',
  ])
})

test('option-set fixture carries the enum literals the T4 chain writes', () => {
  const sets = buildOptionSetsFixture()
  const values = (key) => sets[key].map((option) => option.value)
  assert.ok(values('stock_preparation_run_type_v1').includes('erp_material_sync'))
  assert.ok(values('stock_preparation_run_type_v1').includes('prep_generate'))
  assert.ok(values('stock_preparation_unit_scope_type_v1').includes('generic'))
  assert.ok(values('stock_preparation_resolution_action_v1').includes('mapping_confirmed'))
  assert.ok(values('stock_preparation_match_method_v1').includes('exact_code_candidate'))
  assert.ok(values('stock_preparation_match_status_v1').includes('pending_confirm'))
  assert.ok(values('stock_preparation_material_status_v1').includes('inactive'))
})

test('engine-message sentinels ride the self-scan (stored exception texts must never cross)', () => {
  assert.ok(ENGINE_MESSAGE_SENTINELS.includes('Confirmed material mapping does not resolve to an ERP/K3 material master row'))
  assert.equal(
    leakScan({ rows: [{ message: 'BOM line does not have a unique confirmed material mapping' }] }, ENGINE_MESSAGE_SENTINELS),
    false,
  )
})

test('summary block: own header, flat values-free key=value lines', () => {
  const block = formatSummaryBlock({ pass: true, auditActionsCovered: '8/8', externalWrite: false })
  assert.equal(block.split('\n')[0], SUMMARY_HEADER)
  assert.equal(SUMMARY_HEADER, 'STOCK_PREPARATION_PREP_LINE_EXTENDED_SMOKE')
  assert.ok(block.includes('pass=true'))
  assert.ok(block.includes('auditActionsCovered=8/8'))
  assert.ok(block.includes('externalWrite=false'))
})

// ── T4-final (T3b OD-6): approved-source prelude ─────────────────────────────────────────────────

const PRELUDE_ARGS = { projectPrefix: 'stockprep-t4', approvedSourceConfigId: 'cfg_approved_ref_1', workspaceId: '' }

function scriptedReq(responses) {
  const calls = []
  const req = async (pathname, options = {}) => {
    calls.push({ pathname, options })
    const scripted = responses[calls.length - 1]
    if (!scripted) throw new Error(`unscripted request #${calls.length}: ${pathname}`)
    const accept = Array.isArray(options.accept) ? options.accept : [200]
    return { status: scripted.status, body: scripted.body, ok: accept.includes(scripted.status) }
  }
  return { calls, req }
}

function collectMust() {
  const checks = []
  return { checks, must: (name, ok, detail = '') => { checks.push({ name, ok: ok === true, detail }) } }
}

function approvedCreateResponse() {
  return {
    status: 201,
    body: { ok: true, data: {
      mode: 'internal_persist',
      evidence: { internalWriteExecuted: true, externalWriteExecuted: false, productionWrite: false, k3SaveSubmitAudit: false, plmExternalWrite: false },
      autoPersist: { persisted: true, mode: 'created', created: { batch: 1, lines: 3, run: 1 } },
    } },
  }
}

function approvedReplayResponse() {
  return {
    status: 200,
    body: { ok: true, data: {
      mode: 'internal_noop',
      evidence: { internalWriteExecuted: false, externalWriteExecuted: false, productionWrite: false, k3SaveSubmitAudit: false, plmExternalWrite: false },
      autoPersist: { persisted: false, mode: 'skipped_existing', created: { batch: 0, lines: 0, run: 0 } },
    } },
  }
}

test('prelude fixture: closed body shape, own salted id space, sentinels carry the value-bearing tokens', () => {
  const prelude = buildApprovedSourcePrelude('t123', PRELUDE_ARGS)
  assert.deepEqual(Object.keys(prelude.body).sort(), [
    'projectId', 'projectName', 'readSourceConfigId', 'snapshotBatchId', 'snapshotVersion', 'sourceProjectNo', 'syncRunId',
  ].sort())
  assert.equal(prelude.body.snapshotVersion, 1)
  assert.equal(prelude.body.readSourceConfigId, 'cfg_approved_ref_1')
  // The prelude id space can NEVER collide with the synthetic chain's fixture ids.
  const fixture = buildExtendedSmokeFixture('t123')
  assert.notEqual(prelude.body.projectId, fixture.projectId)
  assert.notEqual(prelude.body.snapshotBatchId, fixture.snapshotBatchId)
  assert.notEqual(prelude.body.syncRunId, fixture.syncRunId)
  assert.notEqual(prelude.body.sourceProjectNo, fixture.sourceProjectNo)
  // Sentinels: config reference + value-bearing tokens; the opaque projectId handle is NOT one.
  assert.deepEqual(prelude.sentinels, ['cfg_approved_ref_1', prelude.body.sourceProjectNo, prelude.body.projectName])
  assert.ok(!prelude.sentinels.includes(prelude.body.projectId))
  // workspaceId appears only when provided (an intra-tenant selector, never required).
  const scoped = buildApprovedSourcePrelude('t123', { ...PRELUDE_ARGS, workspaceId: 'w9' })
  assert.equal(scoped.body.workspaceId, 'w9')
  assert.throws(() => buildApprovedSourcePrelude('t123', { projectPrefix: 'x', approvedSourceConfigId: '' }))
})

test('prelude modes: the T4-final merged mode registry stays closed', () => {
  assert.equal(safeT4Mode('internal_persist'), 'internal_persist')
  assert.equal(safeT4Mode('internal_noop'), 'internal_noop')
  assert.equal(safeT4Mode('dry_run'), 'dry_run')
  assert.ok(T4_ALLOWED_MODES.has('created') && T4_ALLOWED_MODES.has('skipped_existing'))
  assert.equal(safeT4Mode('totally_new_mode'), UNREGISTERED)
})

test('prelude run: 201 internal_persist + 200 internal_noop replay -> all checks ok, steering-free requests', async () => {
  const { calls, req } = scriptedReq([approvedCreateResponse(), approvedReplayResponse()])
  const { checks, must } = collectMust()
  const summary = {}
  const registered = []
  const prelude = await runApprovedSourcePrelude({ salt: 't123', args: PRELUDE_ARGS, req, must, summary, registerSentinels: (list) => registered.push(...list) })
  assert.equal(checks.length, 3)
  assert.ok(checks.every((c) => c.ok), JSON.stringify(checks))
  assert.equal(summary.approvedSourceHttp, 201)
  assert.equal(summary.approvedSourceMode, 'internal_persist')
  assert.equal(summary.approvedSourceReplayHttp, 200)
  assert.equal(summary.approvedSourceReplayMode, 'internal_noop')
  assert.equal(calls.length, 2)
  for (const call of calls) {
    // OD-2: the ON-path route fail-closes on query tenantId/projectId carriers — the prelude must
    // never send a query string; the tenant rides the authenticated token only.
    assert.ok(!call.pathname.includes('?'), `steering-free path: ${call.pathname}`)
    assert.ok(call.pathname.endsWith('/mvp/source-runs/plm-bom'))
    // Every prelude response is leak-scanned — never exempt.
    assert.notEqual(call.options.leakExempt, true)
  }
  assert.deepEqual(prelude.sentinels, ['cfg_approved_ref_1', prelude.body.sourceProjectNo, prelude.body.projectName])
  // P3-1 hardening pin: the prelude ITSELF registers its exact sentinel list into the run-level
  // leak scan — the caller cannot forget it.
  assert.deepEqual(registered, prelude.sentinels)
})

test('prelude run: the sentinel-registration callback is REQUIRED — omitting it throws before any request', async () => {
  const { calls, req } = scriptedReq([approvedCreateResponse(), approvedReplayResponse()])
  const { must } = collectMust()
  await assert.rejects(
    () => runApprovedSourcePrelude({ salt: 't123', args: PRELUDE_ARGS, req, must, summary: {} }),
    /registerSentinels/,
  )
  assert.equal(calls.length, 0, 'no request may run without the leak-scan registration contract')
})

test('prelude run: a 200 dry_run (T3b flag OFF) FAILS the prelude and STOPS — no replay after a failed first call', async () => {
  const dryRun = { status: 200, body: { ok: true, data: { mode: 'dry_run', evidence: { internalWriteExecuted: false, externalWriteExecuted: false, productionWrite: false, k3SaveSubmitAudit: false, plmExternalWrite: false } } } }
  const { calls, req } = scriptedReq([dryRun, dryRun])
  const { checks, must } = collectMust()
  await runApprovedSourcePrelude({ salt: 't123', args: PRELUDE_ARGS, req, must, summary: {}, registerSentinels: () => {} })
  assert.equal(checks[0].ok, false, 'the internal_persist check must fail on a dry_run response')
  assert.equal(checks.length, 1, 'a failed first call records no further checks')
  assert.equal(calls.length, 1, 'a failed acceptance never re-reads the source (owner review P3)')
})

test('prelude run: a replay that hard-claims an internal write FAILS the replay check', async () => {
  const lyingReplay = approvedReplayResponse()
  lyingReplay.body.data.mode = 'internal_persist'
  lyingReplay.body.data.evidence.internalWriteExecuted = true
  const { req } = scriptedReq([approvedCreateResponse(), lyingReplay])
  const { checks, must } = collectMust()
  await runApprovedSourcePrelude({ salt: 't123', args: PRELUDE_ARGS, req, must, summary: {}, registerSentinels: () => {} })
  assert.equal(checks[2].ok, false, 'the internal_noop replay check must fail')
})

test('prelude run: any external-write evidence flips the invariant check to FAIL and STOPS the replay', async () => {
  const tainted = approvedCreateResponse()
  tainted.body.data.evidence.externalWriteExecuted = true
  const { calls, req } = scriptedReq([tainted, approvedReplayResponse()])
  const { checks, must } = collectMust()
  await runApprovedSourcePrelude({ salt: 't123', args: PRELUDE_ARGS, req, must, summary: {}, registerSentinels: () => {} })
  assert.equal(checks[1].ok, false, 'the externalWrite invariant check must fail')
  assert.equal(checks.length, 2, 'a tainted acceptance records no replay check')
  assert.equal(calls.length, 1, 'a tainted acceptance never replays (owner re-review)')
})


test('requestJson (REAL header assembly): x-tenant-id rides when tenantId is given — the corrective-5 N/8 class stays fixed', async () => {
  const seen = []
  const fetchImpl = async (url, init) => {
    seen.push({ url, init })
    return { status: 200, text: async () => JSON.stringify({ ok: true, data: {} }) }
  }
  const withTenant = await requestJson('http://smoke.test', '/api/x', {
    token: 'tok_1', tenantId: 'tenant_probe', timeoutMs: 1000, method: 'POST', body: { a: 1 }, accept: [200], label: 't', fetchImpl,
  })
  assert.equal(withTenant.status, 200)
  assert.equal(seen[0].init.headers['x-tenant-id'], 'tenant_probe', 'the tenant header MUST ride on the wire')
  assert.equal(seen[0].init.headers.Authorization, 'Bearer tok_1')
  assert.equal(seen[0].init.headers['Content-Type'], 'application/json')
  await requestJson('http://smoke.test', '/api/y', { token: 'tok_1', timeoutMs: 1000, fetchImpl })
  assert.equal(Object.prototype.hasOwnProperty.call(seen[1].init.headers, 'x-tenant-id'), false, 'no tenantId -> no header')
  assert.equal(Object.prototype.hasOwnProperty.call(seen[1].init.headers, 'Content-Type'), false, 'no body -> no Content-Type')
})


test('request defaults: main()\'s per-request wiring carries --tenant-id into EVERY call (P3-1 pin)', () => {
  const defaults = buildRequestDefaults({ tenantId: 'tenant_probe', timeoutMs: 1234 }, 'tok_9')
  assert.deepEqual(defaults, { token: 'tok_9', timeoutMs: 1234, tenantId: 'tenant_probe' })
  const noTenant = buildRequestDefaults({ tenantId: '', timeoutMs: 1234 }, 'tok_9')
  assert.equal(noTenant.tenantId, '', 'empty stays empty — requestJson/buildRequestHeaders omit the header')
})

// ── R5 (route-coverage 22/33 -> 33/33): 11 previously-untouched prep-line routes ─────────────────

test('R5 fixture: sandboxObjectId carries the required namespace prefix and salts per run; both new fields are sentinels', () => {
  const fixture = buildExtendedSmokeFixture('t123')
  assert.match(fixture.sandboxObjectId, /^plm_stock_preparation_sandbox_smoke_t123$/)
  assert.ok(fixture.sandboxLabel.length > 0)
  assert.ok(fixture.sentinels.includes(fixture.sandboxObjectId))
  assert.ok(fixture.sentinels.includes(fixture.sandboxLabel))
  const other = buildExtendedSmokeFixture('t124')
  assert.notEqual(other.sandboxObjectId, fixture.sandboxObjectId)
})

test('R5 target option-set fixture covers exactly the 4 declared source keys of the canonical/sandbox template', () => {
  const sets = buildTargetOptionSetsFixture()
  assert.deepEqual(Object.keys(sets).sort(), [
    'blank_type', 'material_type', 'plm_stock_preparation_decision_v1', 'stock_preparation_status',
  ])
  for (const [key, options] of Object.entries(sets)) {
    assert.ok(Array.isArray(options) && options.length > 0, `${key} must be a non-empty option array`)
    for (const option of options) assert.ok(typeof option.value === 'string' && option.value.length > 0)
  }
})

test('R5 normalizePrepLineRouteTemplate: strips the query string and normalizes the two dynamic snapshot-batch segments', () => {
  assert.equal(normalizePrepLineRouteTemplate('/api/integration/status?tenantId=t1'), '/api/integration/status')
  assert.equal(
    normalizePrepLineRouteTemplate('/api/integration/stock-preparation/mvp/readiness?tenantId=t1&workspaceId=w1'),
    '/api/integration/stock-preparation/mvp/readiness',
  )
  assert.equal(
    normalizePrepLineRouteTemplate('/api/integration/stock-preparation/snapshot-batches/smoke_t4_batch_t123/diff?tenantId=t1'),
    '/api/integration/stock-preparation/snapshot-batches/:id/diff',
  )
  assert.equal(
    normalizePrepLineRouteTemplate('/api/integration/stock-preparation/snapshot-batches/smoke_t4_batch_t123/diff/rows?tenantId=t1'),
    '/api/integration/stock-preparation/snapshot-batches/:id/diff/rows',
  )
  // A plain (non-dynamic) route with no query string is left untouched.
  assert.equal(
    normalizePrepLineRouteTemplate('/api/integration/stock-preparation/snapshot-batches'),
    '/api/integration/stock-preparation/snapshot-batches',
  )
})

// ── The registered stock-preparation route surface, PINNED BY NAME ───────────────────────────────
//
// This roster is a security-adjacent TRIPWIRE: it exists to notice when the stock-preparation route
// surface changes. It used to cross-check a bare COUNT (`registeredStockPrepPaths.size === 32`), and
// it sat red on main as `42 !== 32` — a message that names no route. A count-only tripwire cannot
// distinguish a deliberate feature landing from an accidental exposure or a copy-pasted double
// registration, so the cheapest way to make it green is to bump the number without reading anything,
// and a tripwire that gets blind-bumped has stopped being a tripwire. Pinned by NAME (method + path),
// an added or removed route reds with that route spelled out in the failure.
//
// The first 42 pins were reviewed together. The 10 added after the original 32 are the `preflight`
// readiness probe (stock-prep:read), the five `confirmation-decisions/*` routes (O2/R-11 — read/operate/
// admin, enforced by stock-preparation-permission-matrix.test.cjs) and the four `customer-packs/*`
// pack routes (platform 'admin', enforced by stock-preparation-customer-pack-routes.test.cjs).
//
// Adding a route here is meant to be a deliberate act: confirm it is gated, tenant-scoped and not a
// debug leftover BEFORE you paste it in.
const SP = '/api/integration/stock-preparation'
const REGISTERED_STOCK_PREP_ROUTES = Object.freeze([
  `GET ${SP}/preflight`,
  `GET ${SP}/target/readiness`,
  `POST ${SP}/target/ensure`,
  `GET ${SP}/sandbox-target/readiness`,
  `POST ${SP}/sandbox-target/ensure`,
  `POST ${SP}/options/sync`,
  `GET ${SP}/mvp/readiness`,
  `POST ${SP}/mvp/ensure`,
  `POST ${SP}/mvp/options/sync`,
  `POST ${SP}/mvp/sync/plan`,
  `POST ${SP}/mvp/sync/persist`,
  `POST ${SP}/mvp/source-runs/plm-bom`,
  `POST ${SP}/mvp/source-runs/erp-materials`,
  `POST ${SP}/mvp/erp-materials/sync`,
  `GET ${SP}/projects`,
  `GET ${SP}/snapshot-batches`,
  `GET ${SP}/snapshot-batches/:snapshotBatchId/diff`,
  `GET ${SP}/snapshot-batches/:snapshotBatchId/diff/rows`,
  `GET ${SP}/material-mappings/summary`,
  `GET ${SP}/material-mappings/candidates`,
  `GET ${SP}/unit-conversions/summary`,
  `GET ${SP}/unit-conversions/candidates`,
  `POST ${SP}/material-mappings/candidates/sync`,
  `POST ${SP}/material-mappings/confirm`,
  `POST ${SP}/material-mappings/retire`,
  `POST ${SP}/unit-conversions/confirm`,
  `POST ${SP}/unit-conversions/retire`,
  `POST ${SP}/generation/run`,
  `POST ${SP}/exceptions/resolve`,
  `POST ${SP}/exceptions/bulk-resolve`,
  `GET ${SP}/exceptions`,
  `GET ${SP}/prep-lines`,
  `GET ${SP}/audit`,
  `GET ${SP}/confirmation-decisions/readiness`,
  `POST ${SP}/confirmation-decisions/ensure`,
  `POST ${SP}/confirmation-decisions/confirm`,
  `GET ${SP}/confirmation-decisions/value-entry`,
  `GET ${SP}/confirmation-decisions`,
  `GET ${SP}/customer-packs`,
  `GET ${SP}/customer-packs/installs`,
  `POST ${SP}/customer-packs/:packId/dry-run`,
  `POST ${SP}/customer-packs/:packId/install`,
  // Additional reviewed routes, in ROUTES order. Keep the coverage references below in sync.
  `GET ${SP}/source-preflight`,
  `POST ${SP}/managed-tables/relabel-zh`,
  `GET ${SP}/projects/:projectNo/snapshot-batches`,
  `GET ${SP}/snapshot-batches/:snapshotBatchId/dispatch-history`,
  `GET ${SP}/snapshot-batches/:snapshotBatchId/received-lines`,
  `GET ${SP}/snapshot-batches/:snapshotBatchId/changes`,
  `POST ${SP}/carry/confirm`,
  `GET ${SP}/prep-lines/export`,
  `GET ${SP}/operator/projects`,
  `GET ${SP}/handoff`,
  `POST ${SP}/handoff/advance`,
  `GET ${SP}/projects/:projectNo/board`,
  `GET ${SP}/projects/:projectNo/shared-recreation`,
  `POST ${SP}/projects/:projectNo/shared-recreation`,
  `GET ${SP}/project-targets`,
  `GET ${SP}/projects/:projectNo/target`,
  `POST ${SP}/projects/:projectNo/target`,
  `POST ${SP}/projects/:projectNo/target/archive`,
  `POST ${SP}/projects/:projectNo/target/restore`,
  `GET ${SP}/projects/:projectNo/target/pilot`,
  `POST ${SP}/projects/:projectNo/target/pilot`,
  `GET ${SP}/projects/:projectNo/target/manual-rows`,
  `POST ${SP}/projects/:projectNo/target/manual-rows`,
  `GET ${SP}/projects/:projectNo/target/material-change-rules`,
  `POST ${SP}/projects/:projectNo/target/material-change-rules`,
  `GET ${SP}/material-change-rules/usage`,
  `GET ${SP}/material-change-rules/plans`,
  `POST ${SP}/material-change-rules/plans`,
  `POST ${SP}/projects/:projectNo/target/material-change-rules/apply-plan`,
  `GET ${SP}/projects/:projectNo/target/pull-batch`,
  `GET ${SP}/pull-batch/settings`,
  `POST ${SP}/pull-batch/settings`,
  `POST ${SP}/projects/:projectNo/target/pull-batch/settings`,
  `POST ${SP}/projects/:projectNo/target/pull-batch`,
  `GET ${SP}/project-targets/census`,
  `GET ${SP}/projects/:projectNo/target/census`,
  `POST ${SP}/projects/:projectNo/target/remnant-acknowledgements`,
  `POST ${SP}/projects/:projectNo/target/remnant-acknowledgements/:acknowledgementId/revoke`,
  `POST ${SP}/projects/:projectNo/target/sheet-repair`,
  `GET ${SP}/projects/:projectNo/target/sheet-repair/fills-report`,
  `GET ${SP}/projects/:projectNo/target/sheet-repair/runs`,
  `GET ${SP}/projects/:projectNo/target/project-fields`,
  `PATCH ${SP}/projects/:projectNo/target/project-fields`,
  `GET ${SP}/projects/:projectNo/refresh/holds`,
  `GET ${SP}/projects/:projectNo/refresh/deferred-summary`,
  `GET ${SP}/projects/:projectNo/refresh/holds/:holdId/evidence`,
  `POST ${SP}/projects/:projectNo/refresh/holds/:holdId/keep`,
  `POST ${SP}/projects/:projectNo/refresh/continuations/confirm`,
  `GET ${SP}/projects/:projectNo/refresh/continuations/:id`,
  `POST ${SP}/projects/:projectNo/refresh/continuations/:id/end`,
  `GET ${SP}/projects/:projectNo/refresh/change-plans/current`,
  `POST ${SP}/projects/:projectNo/refresh/change-plans/confirm`,
  `GET ${SP}/projects/:projectNo/refresh/reductions`,
  `POST ${SP}/projects/:projectNo/refresh/change-plans/recover-my-reductions`,
  `POST ${SP}/projects/:projectNo/refresh/change-plans/recover-reduction`,
  `POST ${SP}/projects/:projectNo/refresh/change-plans/apply-reduction`,
  `POST ${SP}/projects/:projectNo/refresh/change-plans/preflight-reduction`,
  `POST ${SP}/projects/:projectNo/refresh/change-plans/dispatch-selected`,
  `POST ${SP}/projects/:projectNo/refresh/change-plans/selection-check`,
  `POST ${SP}/projects/:projectNo/refresh/change-reviews/complete`,
  `GET ${SP}/projects/:projectNo/refresh/executions`,
  `GET ${SP}/projects/:projectNo/refresh/executions/:executionId/confirmed-changes`,
  `POST ${SP}/projects/:projectNo/refresh/executions/:executionId/recover`,
  `POST ${SP}/projects/:projectNo/refresh/executions/:executionId/close-unverified`,
  `POST ${SP}/project-overview/refresh`,
  `POST ${SP}/project-overview/ensure`,
  `POST ${SP}/members/custom-roles/:roleId/project-targets`,
  `POST ${SP}/schema-mapping-copilot/confirm`,
  // Not requireAccess(): a verified tenant claim, then platform-admin authority and active membership
  // checked inside a transaction (stock-preparation-project-delete-routes.cjs checkAuthority).
  `GET ${SP}/project-delete/access`,
  `GET ${SP}/projects/:projectNo/delete/receipt/:challengeId`,
  `POST ${SP}/projects/:projectNo/delete/preview`,
  `POST ${SP}/projects/:projectNo/delete/confirm`,
  // requireAccess(), then bounded by the caller's delegated departments and groups, not by tenant.
  `GET ${SP}/members`,
  `POST ${SP}/members/custom-roles`,
  `PATCH ${SP}/members/custom-roles/:roleId`,
  // requireAccess() with the integration module's shared tenant helpers, as in the first 42.
  `POST ${SP}/mvp/repair`,
  `GET ${SP}/source-binding`,
  `POST ${SP}/source-binding`,
  `POST ${SP}/schema-mapping-copilot/propose`,
  `GET ${SP}/default-warehouse`,
  `PUT ${SP}/default-warehouse`,
  `GET ${SP}/inventory/status`,
  `POST ${SP}/inventory/refresh`,
  `GET ${SP}/shortage`,
])

// The registered routes this smoke deliberately does NOT exercise, pinned by name alongside where
// each IS covered. Derived-minus-pinned, so a NEW route cannot quietly land with no coverage anywhere:
// its author must either give it a leg in the smoke roster or consciously record it here.
const SMOKE_UNCOVERED_STOCK_PREP_ROUTES = Object.freeze([
  // Bare test filenames below are relative to plugins/plugin-integration-core/__tests__/.
  // stock-preparation-preflight.test.cjs
  `GET ${SP}/preflight`,
  // stock-preparation-permission-matrix.test.cjs (O2/R-11 actor x route matrix)
  `GET ${SP}/confirmation-decisions/readiness`,
  `POST ${SP}/confirmation-decisions/ensure`,
  `POST ${SP}/confirmation-decisions/confirm`,
  `GET ${SP}/confirmation-decisions/value-entry`,
  `GET ${SP}/confirmation-decisions`,
  // stock-preparation-customer-pack-routes.test.cjs
  `GET ${SP}/customer-packs`,
  `GET ${SP}/customer-packs/installs`,
  `POST ${SP}/customer-packs/:packId/dry-run`,
  `POST ${SP}/customer-packs/:packId/install`,
  // stock-preparation-source-preflight-tenant-scope.test.cjs
  `GET ${SP}/source-preflight`,
  // stock-preparation-managed-table-relabel.test.cjs
  `POST ${SP}/managed-tables/relabel-zh`,
  // packages/core-backend/tests/integration/stock-preparation-selected-append-realdb.test.ts
  `GET ${SP}/projects/:projectNo/snapshot-batches`,
  `GET ${SP}/snapshot-batches/:snapshotBatchId/dispatch-history`,
  `GET ${SP}/snapshot-batches/:snapshotBatchId/received-lines`,
  `GET ${SP}/snapshot-batches/:snapshotBatchId/changes`,
  // stock-preparation-carry-confirm.test.cjs
  `POST ${SP}/carry/confirm`,
  // stock-preparation-prep-line-export-tenant-wall.test.cjs
  `GET ${SP}/prep-lines/export`,
  // stock-preparation-operator-project-directory.test.cjs
  `GET ${SP}/operator/projects`,
  // stock-preparation-handoff.test.cjs
  `GET ${SP}/handoff`,
  // stock-preparation-handoff-advance-tenant-wall.test.cjs
  `POST ${SP}/handoff/advance`,
  // stock-preparation-project-board.test.cjs
  `GET ${SP}/projects/:projectNo/board`,
  // stock-preparation-project-delete-routes.test.cjs
  `GET ${SP}/projects/:projectNo/shared-recreation`,
  `POST ${SP}/projects/:projectNo/shared-recreation`,
  // stock-preparation-project-target-routes.test.cjs
  `GET ${SP}/project-targets`,
  `GET ${SP}/projects/:projectNo/target`,
  `POST ${SP}/projects/:projectNo/target`,
  // stock-preparation-project-target-archive.test.cjs
  `POST ${SP}/projects/:projectNo/target/archive`,
  `POST ${SP}/projects/:projectNo/target/restore`,
  // stock-preparation-pilot-routes.test.cjs
  `GET ${SP}/projects/:projectNo/target/pilot`,
  `POST ${SP}/projects/:projectNo/target/pilot`,
  // stock-preparation-manual-rows-switch-routes.test.cjs
  `GET ${SP}/projects/:projectNo/target/manual-rows`,
  `POST ${SP}/projects/:projectNo/target/manual-rows`,
  // stock-preparation-material-change-rules-routes.test.cjs
  `GET ${SP}/projects/:projectNo/target/material-change-rules`,
  `POST ${SP}/projects/:projectNo/target/material-change-rules`,
  `GET ${SP}/material-change-rules/usage`,
  // stock-preparation-material-rule-plans-routes.test.cjs
  `GET ${SP}/material-change-rules/plans`,
  `POST ${SP}/material-change-rules/plans`,
  `POST ${SP}/projects/:projectNo/target/material-change-rules/apply-plan`,
  // stock-preparation-pull-batch-status.test.cjs
  `GET ${SP}/projects/:projectNo/target/pull-batch`,
  // stock-preparation-pull-batch-settings-routes.test.cjs
  `GET ${SP}/pull-batch/settings`,
  `POST ${SP}/pull-batch/settings`,
  `POST ${SP}/projects/:projectNo/target/pull-batch/settings`,
  // stock-preparation-pull-batch-install-routes.test.cjs
  `POST ${SP}/projects/:projectNo/target/pull-batch`,
  // stock-preparation-sheet-census-routes.test.cjs
  `GET ${SP}/project-targets/census`,
  `GET ${SP}/projects/:projectNo/target/census`,
  `POST ${SP}/projects/:projectNo/target/remnant-acknowledgements`,
  `POST ${SP}/projects/:projectNo/target/remnant-acknowledgements/:acknowledgementId/revoke`,
  // stock-preparation-sheet-repair-routes.test.cjs
  `POST ${SP}/projects/:projectNo/target/sheet-repair`,
  `GET ${SP}/projects/:projectNo/target/sheet-repair/fills-report`,
  `GET ${SP}/projects/:projectNo/target/sheet-repair/runs`,
  // stock-preparation-project-overview.test.cjs
  `GET ${SP}/projects/:projectNo/target/project-fields`,
  `PATCH ${SP}/projects/:projectNo/target/project-fields`,
  // stock-preparation-refresh-decision-routes.test.cjs
  `GET ${SP}/projects/:projectNo/refresh/holds`,
  `GET ${SP}/projects/:projectNo/refresh/deferred-summary`,
  `GET ${SP}/projects/:projectNo/refresh/holds/:holdId/evidence`,
  `POST ${SP}/projects/:projectNo/refresh/holds/:holdId/keep`,
  `POST ${SP}/projects/:projectNo/refresh/continuations/confirm`,
  `GET ${SP}/projects/:projectNo/refresh/continuations/:id`,
  `POST ${SP}/projects/:projectNo/refresh/continuations/:id/end`,
  // stock-preparation-change-plan-routes.test.cjs
  `GET ${SP}/projects/:projectNo/refresh/change-plans/current`,
  `POST ${SP}/projects/:projectNo/refresh/change-plans/confirm`,
  // packages/core-backend/tests/integration/stock-preparation-selected-append-realdb.test.ts
  `GET ${SP}/projects/:projectNo/refresh/reductions`,
  `POST ${SP}/projects/:projectNo/refresh/change-plans/recover-my-reductions`,
  `POST ${SP}/projects/:projectNo/refresh/change-plans/recover-reduction`,
  `POST ${SP}/projects/:projectNo/refresh/change-plans/apply-reduction`,
  `POST ${SP}/projects/:projectNo/refresh/change-plans/preflight-reduction`,
  // stock-preparation-change-plan-routes.test.cjs
  `POST ${SP}/projects/:projectNo/refresh/change-plans/dispatch-selected`,
  `POST ${SP}/projects/:projectNo/refresh/change-plans/selection-check`,
  `POST ${SP}/projects/:projectNo/refresh/change-reviews/complete`,
  // stock-preparation-execution-recovery-routes.test.cjs
  `GET ${SP}/projects/:projectNo/refresh/executions`,
  // stock-preparation-execution-confirmation-routes.test.cjs
  `GET ${SP}/projects/:projectNo/refresh/executions/:executionId/confirmed-changes`,
  // stock-preparation-execution-recovery-routes.test.cjs
  `POST ${SP}/projects/:projectNo/refresh/executions/:executionId/recover`,
  `POST ${SP}/projects/:projectNo/refresh/executions/:executionId/close-unverified`,
  // stock-preparation-project-overview.test.cjs
  `POST ${SP}/project-overview/refresh`,
  `POST ${SP}/project-overview/ensure`,
  // stock-preparation-members-routes.test.cjs
  `POST ${SP}/members/custom-roles/:roleId/project-targets`,
  // schema-mapping-copilot-routes.test.cjs
  `POST ${SP}/schema-mapping-copilot/confirm`,
  `POST ${SP}/schema-mapping-copilot/propose`,
  // stock-preparation-project-delete-routes.test.cjs
  `GET ${SP}/project-delete/access`,
  `POST ${SP}/projects/:projectNo/delete/preview`,
  `POST ${SP}/projects/:projectNo/delete/confirm`,
  // packages/core-backend/tests/integration/stock-preparation-project-delete-delivery-realdb.cases.ts
  `GET ${SP}/projects/:projectNo/delete/receipt/:challengeId`,
  // stock-preparation-members-routes.test.cjs
  `GET ${SP}/members`,
  `POST ${SP}/members/custom-roles`,
  `PATCH ${SP}/members/custom-roles/:roleId`,
  // stock-preparation-mvp-repair-routes.test.cjs
  `POST ${SP}/mvp/repair`,
  // stock-preparation-source-binding-routes.test.cjs
  `GET ${SP}/source-binding`,
  `POST ${SP}/source-binding`,
  // stock-preparation-default-warehouse-routes.test.cjs
  `GET ${SP}/default-warehouse`,
  `PUT ${SP}/default-warehouse`,
  // stock-preparation-inventory-refresh.test.cjs
  `GET ${SP}/inventory/status`,
  `POST ${SP}/inventory/refresh`,
  // stock-preparation-org-shortage.test.cjs
  `GET ${SP}/shortage`,
])

function registeredStockPrepRoutes() {
  const { ROUTES } = require('../../plugins/plugin-integration-core/lib/http-routes.cjs')
  return ROUTES.filter(([, path]) => path.startsWith(`${SP}/`)).map(([method, path]) => `${method} ${path}`)
}

test('R5 route roster: the registered stock-preparation surface matches the by-name pin, and nothing is registered twice', () => {
  const registered = registeredStockPrepRoutes()

  // Count duplicates BEFORE collapsing to a Set — a Set would silently swallow the accidental
  // double-registration this tripwire exists to catch, and name it as nothing at all.
  const occurrences = new Map()
  for (const entry of registered) occurrences.set(entry, (occurrences.get(entry) ?? 0) + 1)
  assert.deepEqual(
    [...occurrences].filter(([, n]) => n > 1).map(([entry]) => entry), [],
    'the same method+path is registered more than once in ROUTES — a double registration, not a new route',
  )

  // The two halves are asserted separately so the failure says which DIRECTION moved and names the route.
  const pinned = new Set(REGISTERED_STOCK_PREP_ROUTES)
  const live = new Set(registered)
  assert.deepEqual(
    registered.filter((route) => !pinned.has(route)), [],
    'stock-preparation route(s) ADDED but not blessed into the roster. Confirm EACH is intended — gated by requireAccess(), tenant-scoped, not a debug/dev leftover, not a duplicate — and only then add it to REGISTERED_STOCK_PREP_ROUTES',
  )
  assert.deepEqual(
    REGISTERED_STOCK_PREP_ROUTES.filter((route) => !live.has(route)), [],
    'roster route(s) no longer registered in ROUTES — remove them from the pin only if the removal is intended',
  )
  assert.deepEqual([...registered].sort(), [...REGISTERED_STOCK_PREP_ROUTES].sort())
})

test('R5 route roster: every registered route is either exercised by this smoke or pinned as covered elsewhere', () => {
  const smokePaths = new Set(
    [...ALWAYS_PREP_LINE_ROUTES, ...OPTIONAL_PREP_LINE_ROUTES]
      .filter((route) => route !== '/api/integration/status')
      // Path-param routes are registered with ':snapshotBatchId', not our ':id' — normalize before compare.
      .map((route) => route.replace('/snapshot-batches/:id/', '/snapshot-batches/:snapshotBatchId/')),
  )
  const uncovered = registeredStockPrepRoutes().filter((route) => !smokePaths.has(route.split(' ')[1]))
  assert.deepEqual(
    [...uncovered].sort(), [...SMOKE_UNCOVERED_STOCK_PREP_ROUTES].sort(),
    'a registered stock-preparation route is neither exercised by this smoke nor recorded as covered elsewhere',
  )
})

test('R5 smoke roster: 30 always + 3 optional = 33, no duplicates, and every entry is a REAL registered route (or the auth status route)', () => {
  assert.equal(ALWAYS_PREP_LINE_ROUTES.length, 30)
  assert.equal(OPTIONAL_PREP_LINE_ROUTES.length, 3)
  assert.equal(PREP_LINE_ROUTE_UNIVERSE.size, 33)
  const all = [...ALWAYS_PREP_LINE_ROUTES, ...OPTIONAL_PREP_LINE_ROUTES]
  assert.equal(new Set(all).size, all.length, 'no duplicate route template in the roster')

  // Cross-check against the ACTUAL registered route table — the roster is not a free-standing guess.
  const registeredStockPrepPaths = new Set(registeredStockPrepRoutes().map((route) => route.split(' ')[1]))
  for (const route of all) {
    if (route === '/api/integration/status') continue
    // Path-param routes are registered with ':snapshotBatchId', not our ':id' — normalize before compare.
    const registeredForm = route.replace('/snapshot-batches/:id/', '/snapshot-batches/:snapshotBatchId/')
    assert.ok(registeredStockPrepPaths.has(registeredForm), `roster entry ${route} is not a registered route`)
  }
})

test('R5 B4 fixture: closed body shape, own sentinel — never reuses the PLM prelude\'s config id', () => {
  const prelude = buildApprovedErpSourcePrelude('t123', { approvedErpSourceConfigId: 'cfg_erp_ref_1' })
  assert.deepEqual(Object.keys(prelude.body).sort(), ['readSourceConfigId', 'syncRunId'])
  assert.equal(prelude.body.readSourceConfigId, 'cfg_erp_ref_1')
  assert.deepEqual(prelude.sentinels, ['cfg_erp_ref_1'])
  assert.throws(() => buildApprovedErpSourcePrelude('t123', {}))
  const scoped = buildApprovedErpSourcePrelude('t123', { approvedErpSourceConfigId: 'cfg_erp_ref_1', workspaceId: 'w9' })
  assert.equal(scoped.body.workspaceId, 'w9')
})

test('R5 B4 run: auto-persist OFF (byte-for-byte read-only projection) -> ok, but the must() detail never claims the write path', async () => {
  const offResponse = {
    status: 200,
    body: { ok: true, data: { sourceRun: 'erp_material', status: 'succeeded', mode: 'dry_run', evidence: { sourceChannel: 'erp:k3-wise-webapi' } } },
  }
  const { calls, req } = scriptedReq([offResponse])
  const { checks, must } = collectMust()
  const summary = {}
  const registered = []
  await runApprovedErpSourcePrelude({
    salt: 't123', args: { approvedErpSourceConfigId: 'cfg_erp_ref_1' }, req, must, summary,
    registerSentinels: (list) => registered.push(...list),
  })
  assert.equal(calls.length, 1)
  assert.ok(calls[0].pathname.endsWith('/mvp/source-runs/erp-materials'))
  assert.equal(checks.length, 1)
  assert.equal(checks[0].ok, true)
  assert.match(checks[0].name, /auto-persist OFF/)
  assert.match(checks[0].name, /NOT claimed as verified/)
  assert.equal(summary.erpSourceRunAutoPersistArm, 'OFF')
  assert.deepEqual(registered, ['cfg_erp_ref_1'])
})

test('R5 B4 run: auto-persist ON (a real internal write is claimed and evidenced) -> ok, must() detail claims the write path', async () => {
  const onResponse = {
    status: 201,
    body: {
      ok: true,
      data: {
        mode: 'internal_persist',
        evidence: { internalWriteExecuted: true },
        autoPersist: { persisted: true, mode: 'created', created: { materials: 2, run: 1 } },
      },
    },
  }
  const { checks, must } = collectMust()
  const summary = {}
  await runApprovedErpSourcePrelude({
    salt: 't123', args: { approvedErpSourceConfigId: 'cfg_erp_ref_1' }, req: scriptedReq([onResponse]).req, must, summary,
    registerSentinels: () => {},
  })
  assert.equal(checks.length, 1)
  assert.equal(checks[0].ok, true)
  assert.match(checks[0].name, /auto-persist ON/)
  assert.equal(summary.erpSourceRunAutoPersistArm, 'ON')
})

test('R5 B4 run: a response that claims internal_persist WITHOUT internalWriteExecuted/autoPersist evidence FAILS (no free pass on the mode string alone)', async () => {
  const lying = { status: 201, body: { ok: true, data: { mode: 'internal_persist', evidence: { internalWriteExecuted: false } } } }
  const { checks, must } = collectMust()
  await runApprovedErpSourcePrelude({
    salt: 't123', args: { approvedErpSourceConfigId: 'cfg_erp_ref_1' }, req: scriptedReq([lying]).req, must, summary: {},
    registerSentinels: () => {},
  })
  assert.equal(checks[0].ok, false, 'a claimed internal_persist without real evidence must fail, not pass on the mode string')
})

test('R5 B4 run: the sentinel-registration callback is REQUIRED — omitting it throws before any request', async () => {
  const { calls, req } = scriptedReq([{ status: 200, body: { ok: true, data: { mode: 'dry_run', evidence: {} } } }])
  const { must } = collectMust()
  await assert.rejects(
    () => runApprovedErpSourcePrelude({ salt: 't123', args: { approvedErpSourceConfigId: 'cfg_erp_ref_1' }, req, must, summary: {} }),
    /registerSentinels/,
  )
  assert.equal(calls.length, 0, 'no request may run without the leak-scan registration contract')
})

// ── R5 P1 fix: options/sync is a DESTRUCTIVE canonical overwrite and must be opt-in ────────────────
// The adversarial gate on #4736 found this route full-replaces operator-curated option sets on the
// canonical table, with no read face to restore from, on a workflow whose default base URL is the
// shared deployed host. These assertions pin the gating so it cannot silently regress to always-arm.
test('R5 P1: options/sync is OPTIONAL, never ALWAYS — it must not be armed by default', () => {
  const route = '/api/integration/stock-preparation/options/sync'
  assert.ok(!ALWAYS_PREP_LINE_ROUTES.includes(route),
    'options/sync must NOT be in the unconditional roster: it destroys curated canonical option sets')
  assert.ok(OPTIONAL_PREP_LINE_ROUTES.includes(route),
    'options/sync must be declared OPTIONAL so the coverage count stays honest when it is skipped')
  // Not merely "somewhere in the universe" — the two lists must be disjoint, or membership proves nothing.
  assert.equal(ALWAYS_PREP_LINE_ROUTES.filter((r) => OPTIONAL_PREP_LINE_ROUTES.includes(r)).length, 0)
})

test('R5 P1: --allow-canonical-option-overwrite is required, defaults off, and a lookalike cannot arm it', () => {
  const base = ['node', 'x', '--base-url', 'http://localhost:1']
  assert.equal(parseArgs(base).allowCanonicalOptionOverwrite, undefined,
    'absent flag must leave the destructive write disarmed')
  assert.equal(parseArgs([...base, '--allow-canonical-option-overwrite']).allowCanonicalOptionOverwrite, true)
  // Negative control. parseArgs is fail-closed on unknown flags, which is STRONGER than silently
  // ignoring them: a misspelling aborts the run rather than producing a quietly-unarmed one that an
  // operator would misread as "I passed the flag, so the overwrite happened / did not happen".
  assert.throws(() => parseArgs([...base, '--allow-canonical-option-overwrites']), /unknown flag/)
  // A different opt-in flag must not arm this one — proves the flags are not aliased.
  assert.equal(parseArgs([...base, '--approved-source-config-id', 'cfg']).allowCanonicalOptionOverwrite, undefined)
})
