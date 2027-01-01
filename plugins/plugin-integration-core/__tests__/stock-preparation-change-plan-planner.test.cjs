'use strict'

// Batch-refresh step 5, PR-8 — THE CHANGE PLAN IN THE PLANNER (pure; design §10.3 (2), §6.4; plan §3.4 实施细则;
// refutation M2 / M3 / M4 / note 1 / note 5). Real expansions over the canonical synthetic S/P fixtures, the REAL
// planner, the REAL pairing core.
//
//   CP-P01 the record set from the holds (content_change and relationship pairs), the S-ROOT RULE (raw := the derived
//          root total, never the parent edge), refusals (unbound record, a record described twice differently).
//   CP-P02 the plan fingerprint: write fields only, raw values, no version / continuation id / review-only field; moves
//          on any before / after / key / source digest; stable through a JSON round trip (JSONB) of the holds.
//   CP-P03 the POST-CHANGE pair equals what the verification computes after the after-values are written (a
//          relationship) — and the candidate's equals the relationship's after the combined confirm (note 5).
//   CP-P04 two passes: a matching plan => no content hold, the plan's UPDATEs (identity, quantity, continued old rows),
//          `matches`; an extra / missing / different change, a moved source, an unstamped relationship => `stale` with
//          the first pass's holds; the pilot-exit leg (M4: detection kept on for the plan's records).
//   CP-P05 the post-condition: the ONE exemption (an authorized change-plan UPDATE on a continued OLD key, patch within
//          the plan's fields + RUN); ADD / INACTIVE / new-key UPDATE / an extra field / another plan id / a
//          non-authorized key all throw.
//   CP-P06 A12 / E-4: a person's cell (and the record versions) moved after the confirm => still `matches`; a machine
//          cell moved on the sheet => `stale`.
//   CP-P07 `changePlan: null` is exactly today's governed plan (deep-equal); not governed stays byte-identical.
//   CP-P08 the change-plan UPDATE patches ONLY the plan's fields + RUN (never `active`: an inactive row's identity change
//          is not revived by it — note 1).
//   CP-NORM the review digest of the plan's after values equals the digest of what the REAL writer stores (numeric
//          strings, booleans, unicode, null), read back through the project-scoped reader.
//   CP-P09 review fix N3 (C06): a cell the latest review left on a row, moved on the sheet together with the source
//          (sheet = source, V8PG-15), is held `reviewed_content_moved` (before = the reviewed value, after = the source),
//          pilot or not; the plan confirmed from it matches and authorizes one UPDATE; no false positive, no duplicate.
// Synthetic values only.

const assert = require('node:assert/strict')
const path = require('node:path')

const F = require('./support/stock-preparation-continuation-fixtures.cjs')
const LIB = path.join(__dirname, '..', 'lib')
const plannerModule = require(path.join(LIB, 'stock-preparation-conflict-planner.cjs'))
const pairing = require(path.join(LIB, 'stock-preparation-continuation-pairing.cjs'))
const writer = require(path.join(LIB, 'stock-preparation-apply-writer.cjs'))
const tableActions = require(path.join(LIB, 'stock-preparation-table-actions.cjs'))
const { normalizeStockPreparationTemplate, STOCK_PREPARATION_MAIN_TABLE_TEMPLATE } = require(path.join(LIB, 'stock-preparation-templates.cjs'))

const { DECISIONS, EXISTING_ROW_RECORD_REF, CHANGE_PLAN_UPDATE_TYPE, RUN_FIELD_IDS } = plannerModule
const TEMPLATE_FIELDS = plannerModule.__internals.fieldMapForTemplate(normalizeStockPreparationTemplate(STOCK_PREPARATION_MAIN_TABLE_TEMPLATE))

const tests = []
const test = (name, fn) => tests.push([name, fn])

const SRC_1 = 'src_cpp_1'
const SRC_2 = 'src_cpp_2'

function clone(value) {
  return value === undefined ? undefined : JSON.parse(JSON.stringify(value))
}

function changePlanUpdates(planned) {
  return planned.decisions.filter((decision) => decision.conflictSummary && decision.conflictSummary.type === CHANGE_PLAN_UPDATE_TYPE)
}

function contentHolds(planned) {
  return (planned.holds || []).filter(pairing.isContentClassHold)
}

// The plan input a confirm of `holds` would hand the planner (the lane's `changePlanInputFor`).
function planInputFor(holds, { projectNo = F.PROJECT_NO, sourceContentDigest = SRC_1, currentSourceContentDigest = sourceContentDigest, id = 'chp_cpp_1' } = {}) {
  const records = pairing.changePlanRecordsFromHolds(holds.filter(pairing.isContentClassHold))
  return {
    id,
    planFingerprint: pairing.changePlanFingerprintOf({ projectNo, records, sourceContentDigest }),
    currentSourceContentDigest,
    recordIds: records.map((record) => record.recordId),
  }
}

async function contentRead({ material = 'M-ALU', partCUsage = 5 } = {}) {
  const parts = F.PARTS.map((part) => (part.OBJ_ID === 'PART-A' ? { ...part, Material: material } : part))
  return F.expand(F.project({ orders: [{ part: 'S-001', qty: 10 }], parts, boms: { 'S-001': [{ part: 'PART-A', usage: 2 }, { part: 'PART-B', usage: 3 }], 'PART-A': [{ part: 'PART-C', usage: partCUsage }] } }))
}

function plan(expansion, sheet, continuation) {
  return F.plan(expansion, sheet, { continuation: F.continuationInput({ demandEvidence: expansion.demandEvidence, ...continuation }) })
}

// A CONFIRMED relationship (the canonical candidate) and a read in which PART-B's material changed inside the subtree.
async function relationshipStory({ material = 'M-ALU', edge = 2 } = {}) {
  const sheet = await F.firstPullSheet()
  const expansion = await F.expand(F.secondPullSource({ edge }))
  const a01 = plan(expansion, sheet, {})
  const candidate = a01.holds.find((hold) => hold.kind === 'continuation_candidate' || hold.kind === 'candidate_content_differs')
  const { header, members } = F.continuationFromHold(candidate)
  const parts = F.PARTS.map((part) => (part.OBJ_ID === 'PART-B' ? { ...part, Material: material } : part))
  const changed = await F.expand(F.secondPullSource({ edge, parts }))
  return { sheet, expansion, candidate, header, members, changed }
}

// ── CP-P01 ───────────────────────────────────────────────────────────────────────────────────────

test('CP-P01 the record set: content_change rows, relationship pairs, the S-root rule (raw := the derived root total, never the edge), refusals', async () => {
  const sheet = await F.firstPullSheet()
  const planned = plan(await contentRead(), sheet, {})
  const content = contentHolds(planned)
  assert.deepEqual(content.map((hold) => hold.kind).sort(), ['content_change', 'content_change'])
  const records = pairing.changePlanRecordsFromHolds(content)
  assert.equal(records.length, 2)
  const byField = Object.fromEntries(records.map((record) => [Object.keys(record.fields).sort().join('+'), record]))
  assert.deepEqual(byField.material.fields.material, { before: 'M-STEEL', after: 'M-ALU' })
  assert.deepEqual(byField['rawQuantity+totalQuantity'].fields.rawQuantity, { before: 4, after: 5 })
  for (const record of records) {
    assert.equal(record.inContinuation, null)
    assert.ok(/^rec_s_/.test(record.recordId))
    assert.equal(Object.prototype.hasOwnProperty.call(record, 'humanColumnsPresent'), false, 'the record set carries no human observation')
  }
  // The S-root rule on the candidate content hold (edge 3: the new root total 5 x 3 = 15; the old order quantity 10).
  const story = await relationshipStory({ edge: 3 })
  assert.equal(story.candidate.kind, 'candidate_content_differs')
  const candidateRecords = pairing.changePlanRecordsFromHolds([story.candidate])
  const root = candidateRecords.find((record) => record.root)
  assert.deepEqual(root.fields.totalQuantity, { before: 10, after: 15 })
  assert.deepEqual(root.fields.rawQuantity, { before: 10, after: 15 }, 'raw := the derived root total (never the parent edge 3)')
  assert.ok(candidateRecords.every((record) => record.inContinuation === null))
  // Refusals.
  const unbound = clone(content[0])
  unbound.detail.recordId = null
  assert.throws(() => pairing.changePlanRecordsFromHolds([unbound]), (error) => error.details.reason === 'record_unbound')
  const twice = clone(content[0])
  twice.fingerprint = 'x'.repeat(64)
  twice.detail.fields = { material: { before: 'M-STEEL', after: 'M-OTHER' } }
  assert.throws(() => pairing.changePlanRecordsFromHolds([content[0], twice]), (error) => error.details.reason === 'record_conflict')
  assert.throws(() => pairing.changePlanRecordsFromHolds([{ kind: 'structure_change', detail: {} }]), (error) => error.details.reason === 'not_content_class')
})

// ── CP-P02 ───────────────────────────────────────────────────────────────────────────────────────

test('CP-P02 the plan fingerprint: write fields only, no version / continuation id / review-only field; moves on before / after / key / source; JSON-round-trip stable (unicode, numeric strings, null, 0, false)', () => {
  const record = (fields, extra = {}) => ({ recordId: 'rec_1', key: 'k_1', root: false, inContinuation: null, fields, ...extra })
  const base = [record({ material: { before: 'M-1', after: 'M-2' } })]
  const fp = (records, digest = SRC_1) => pairing.changePlanFingerprintOf({ projectNo: 'P', records, sourceContentDigest: digest })
  const reference = fp(base)
  assert.equal(fp([record({ material: { before: 'M-1', after: 'M-2' } }, { inContinuation: 'cont_x', version: 9 })]), reference, 'continuation id / version do not move it')
  assert.equal(fp([record({ material: { before: 'M-1', after: 'M-2' }, notes: { before: 'a', after: 'a', reviewOnly: true, baseline: 'z' } })]), reference, 'a review-only field is not in the fingerprint')
  assert.notEqual(fp([record({ material: { before: 'M-0', after: 'M-2' } })]), reference)
  assert.notEqual(fp([record({ material: { before: 'M-1', after: 'M-3' } })]), reference)
  assert.notEqual(fp([{ ...base[0], key: 'k_2' }]), reference)
  assert.notEqual(fp(base, SRC_2), reference, 'another source revision')
  assert.notEqual(pairing.changePlanFingerprintOf({ projectNo: 'Q', records: base, sourceContentDigest: SRC_1 }), reference)
  // JSONB round trip of the cells the store reads back.
  const awkward = [record({ componentName: { before: '支架', after: '支架（新）' }, rawQuantity: { before: '2', after: 3 }, componentSpec: { before: null, after: '' }, totalQuantity: { before: 0, after: 0.5 }, active: { before: false, after: true } })]
  assert.equal(fp(JSON.parse(JSON.stringify(awkward))), fp(awkward))
  // Key order inside the cells does not matter (canonical JSON).
  assert.equal(fp([record({ material: { after: 'M-2', before: 'M-1' } })]), reference)
})

// ── CP-P03 ───────────────────────────────────────────────────────────────────────────────────────

test('CP-P03 the post-change pair equals the verification AFTER the write; the candidate\'s equals the relationship\'s after the combined confirm (note 5)', async () => {
  const story = await relationshipStory()
  const pass = plan(story.changed, story.sheet, { continuations: [story.header], members: story.members })
  const hold = pass.holds.find((entry) => entry.kind === 'relationship_content_change')
  assert.ok(hold, `holds: ${pass.holds.map((entry) => entry.kind)}`)
  const post = hold.detail.postChange
  // Write the after values onto the old rows (what the controlled update does), re-stamp, verify again.
  const records = pairing.changePlanRecordsFromHolds([hold])
  const written = story.sheet.map((row) => {
    const ref = pairing.recordRefOf(row)
    const entry = records.find((candidate) => candidate.recordId === ref.id)
    if (!entry) return row
    const after = Object.fromEntries(Object.entries(entry.fields).map(([field, cell]) => [field, cell.after]))
    return F.withRecordRef({ ...row, ...after }, ref.id, ref.version + 1)
  })
  const stamped = { ...story.header, comparisonFingerprint: post.comparisonFingerprint, evidenceFingerprint: post.evidenceFingerprint, revision: 2 }
  const afterWrite = plan(story.changed, written, { continuations: [stamped], members: story.members })
  assert.equal(afterWrite.continuation.verdicts[stamped.id], 'valid', 'the post-change stamp verifies valid once the values are written')
  assert.equal((afterWrite.holds || []).length, 0)
  // Without the stamp (the CURRENT fingerprints, M-CP10's shape) the written state would verify evidence_changed.
  const unstamped = plan(story.changed, written, { continuations: [story.header], members: story.members })
  assert.notEqual(unstamped.continuation.verdicts[story.header.id], 'valid')
  // Note 5: a candidate content hold's post-change pair == the relationship's post-change pair after the combined
  // confirm (the next computation's relationship_content_change for the same change).
  const edge3 = await relationshipStory({ edge: 3 })
  assert.equal(edge3.candidate.kind, 'candidate_content_differs')
  const combined = { ...F.continuationFromHold(edge3.candidate).header, comparisonFingerprint: edge3.candidate.detail.postChange.comparisonFingerprint, evidenceFingerprint: edge3.candidate.detail.postChange.evidenceFingerprint }
  const next = plan(edge3.expansion, edge3.sheet, { continuations: [combined], members: F.continuationFromHold(edge3.candidate).members })
  const relationshipHold = next.holds.find((entry) => entry.kind === 'relationship_content_change')
  assert.ok(relationshipHold, `holds: ${next.holds.map((entry) => entry.kind)}`)
  assert.deepEqual(relationshipHold.detail.postChange, edge3.candidate.detail.postChange)
})

test('protected changes are exactly a model or an identity name and model pair', () => {
  const allowed = pairing.isOrdinaryProtectedSpecificationChange
  const spec = { before: 'M1', after: 'M2' }
  const name = { before: 'Original', after: 'Updated' }
  const refresh = { reason: 'plm_system_refresh', fields: { componentSpec: spec } }
  const paired = { reason: 'component_identity_conflict', fields: { componentSpec: spec, componentName: name } }
  assert.equal(allowed(refresh), true)
  const member = { ...refresh, inContinuation: null }
  assert.equal(pairing.isOrdinarySpecificationOnlyChange(member), true)
  for (const detail of [
    { ...paired, inContinuation: null }, { ...member, inContinuation: 'linked' }, { ...member, root: true },
    { ...member, fields: { componentSpec: { ...spec, reviewOnly: true } } },
    ...[null, '', ' ', ' M2', {}, 2].map(after => ({ ...member, fields: { componentSpec: { ...spec, after } } })),
  ]) assert.equal(pairing.isOrdinarySpecificationOnlyChange(detail), false)
  for (const after of [null, '']) {
    assert.equal(allowed({ ...refresh, fields: { componentSpec: { before: 'M1', after } } }), true)
    assert.equal(allowed({ ...paired, fields: { ...paired.fields, componentName: { before: 'Original', after } } }), false)
  }
  assert.equal(allowed(paired), true)
  for (const detail of [
    null, {}, { ...paired, reason: refresh.reason }, { ...refresh, reason: paired.reason },
    { ...paired, fields: { componentName: name } },
    { ...paired, fields: { ...paired.fields, totalQuantity: { before: 1, after: 2 } } },
    { ...paired, fields: { ...paired.fields, sourceVersion: { before: 'V1', after: 'V2' } } },
    { ...paired, fields: { ...paired.fields, componentSpec: { before: 'M1', after: 'M1' } } },
    { ...paired, fields: { ...paired.fields, componentName: { before: 'Updated', after: 'Updated' } } },
    { ...paired, fields: { ...paired.fields, componentName: { after: 'Updated' } } },
    { ...paired, fields: { ...paired.fields, componentName: { ...name, reviewOnly: true } } },
    { ...paired, fields: { ...paired.fields, componentSpec: { before: 'M1', after: {} } } },
  ]) assert.equal(allowed(detail), false, JSON.stringify(detail))
})

async function checkOrdinarySpec(withName) {
  const previous = await F.firstPullSheet()
  const original = await F.expand(F.firstPullSource())
  const refOf = pairing.recordRefOf
  const sheet = previous.map(row => row.componentSourceId === 'PART-A'
    ? F.withRecordRef({ ...row, componentSpec: 'M1' }, refOf(row).id, refOf(row).version) : row)
  const expansion = { ...original, rows: original.rows.map(row => row.componentSourceId === 'PART-A'
    ? { ...row, componentSpec: 'M2', ...(withName ? { componentName: 'Updated part' } : {}) } : row) }
  const inputOf = changePlan => F.continuationInput({
    specSlotDeclared: true, demandEvidence: expansion.demandEvidence, ...(changePlan ? { changePlan } : {}),
  })
  const first = F.plan(expansion, sheet, { continuation: inputOf() })
  assert.equal(first.holds.length, 1)
  assert.equal(first.holds[0].detail.reason, withName ? 'component_identity_conflict' : 'plm_system_refresh')
  assert.deepEqual(first.holds[0].detail.fields, { componentSpec: { before: 'M1', after: 'M2' },
    ...(withName ? { componentName: { before: sheet.find(row => row.componentSourceId === 'PART-A').componentName, after: 'Updated part' } } : {}) })
  const changePlan = planInputFor(first.holds)
  const newSheet = finished => sheet.map(row => row.componentSourceId === 'PART-A'
    ? F.withRecordRef({ ...row, procurementDone: finished, notes: 'synthetic note' }, refOf(row).id, refOf(row).version + 1) : row)
  const replan = (finished, enabled, candidate = changePlan) => F.plan(expansion, newSheet(finished), {
    continuation: inputOf(candidate), reopenProtectedSpecification: enabled,
  })

  const reopened = replan(true, true)
  assert.deepEqual(reopened.continuation.changePlan, {
    id: changePlan.id, verdict: 'stale', reason: 'protected_spec_change', recordCount: 1, authorizedUpdates: 0,
  })
  assert.equal(reopened.suspended, true)
  assert.deepEqual(reopened.holds[0].detail.fields, first.holds[0].detail.fields)
  assert.equal(reopened.holds[0].detail.recordVersion, first.holds[0].detail.recordVersion + 1)
  assert.equal(reopened.holds[0].fingerprint, first.holds[0].fingerprint)
  assert.equal(changePlanUpdates(reopened).length, 0)
  for (const [finished, enabled] of [[true, false], ['true', true], [false, true]]) {
    const allowed = replan(finished, enabled)
    assert.equal(allowed.continuation.changePlan.verdict, 'matches')
    assert.equal(changePlanUpdates(allowed).length, 1)
  }
  const changedSource = replan(true, true, { ...changePlan, currentSourceContentDigest: SRC_2 })
  assert.equal(changedSource.continuation.changePlan.reason, 'change_set_moved')
}
for (const withName of [false, true]) test(`a department-completed ordinary specification reopens only its matching confirmation (with name=${withName})`, checkOrdinarySpec.bind(null, withName))

test('two ordinary specification holds return together only after verifying both targets and the exact confirmation', async () => {
  const previous = await F.firstPullSheet()
  const original = await F.expand(F.firstPullSource())
  function scenario(changes = { 'PART-A': { componentSpec: 'A2' }, 'PART-B': { componentSpec: 'B2' } }) {
    const sheet = previous.map(row => Object.hasOwn(changes, row.componentSourceId) ? { ...row, componentSpec: 'M1' } : row)
    const expansion = { ...original, rows: original.rows.map(row => ({ ...row, ...changes[row.componentSourceId] })) }
    const inputOf = changePlan => F.continuationInput({ specSlotDeclared: true, demandEvidence: expansion.demandEvidence, changePlan })
    const first = F.plan(expansion, sheet, { continuation: inputOf(null) })
    const confirmed = planInputFor(first.holds)
    const replan = (edits, candidate = confirmed, enabled = true) => F.plan(expansion, sheet.map(row => {
      const edit = edits[row.componentSourceId]
      if (!edit) return row
      const { version = 2, ...fields } = edit
      return F.withRecordRef({ ...row, ...fields }, pairing.recordRefOf(row).id, version)
    }), { continuation: inputOf(candidate), reopenProtectedSpecification: enabled })
    return { replan, first, confirmed }
  }
  const { first, confirmed, replan } = scenario()
  const a = { procurementDone: true }
  const b = { warehouseDone: true }
  for (const edits of [{ 'PART-A': a }, { 'PART-B': b }, { 'PART-A': a, 'PART-B': b }]) {
    const reopened = replan(edits)
    assert.deepEqual(reopened.continuation.changePlan, {
      id: confirmed.id, verdict: 'stale', reason: 'protected_spec_change', recordCount: 2, authorizedUpdates: 0,
    })
    assert.equal(reopened.suspended, true)
    assert.deepEqual(reopened.holds.map(h => h.fingerprint), first.holds.map(h => h.fingerprint))
    assert.equal(changePlanUpdates(reopened).length, 0)
  }
  const completed = { 'PART-A': a }
  for (const result of [
    replan({ 'PART-C': b }), replan({ 'PART-A': { procurementDone: 'true' } }), replan(completed, confirmed, false),
    replan(completed, { ...confirmed, recordIds: [confirmed.recordIds[0], confirmed.recordIds[0]] }),
    replan(completed, { ...confirmed, recordIds: confirmed.recordIds.slice(1) }),
    ...[0, null, Number.MAX_SAFE_INTEGER + 1].map(version => replan({ ...completed, 'PART-B': { version } })),
    replan({ ...completed, 'PART-B': { [plannerModule.EXISTING_ROW_AMBIGUOUS_FIELDS]: true } }),
    scenario({ 'PART-A': { componentSpec: 'A2' }, 'PART-B': { componentSpec: 'B2', componentName: 'Renamed' } }).replan(completed),
    scenario({ 'PART-A': { componentSpec: 'A2' }, 'PART-B': { componentSpec: 'B2', material: 'New' } }).replan(completed),
    scenario({ 'PART-A': { componentSpec: 'A2' }, 'PART-B': { componentSpec: 'B2' }, 'PART-C': { componentSpec: 'C2' } }).replan(completed),
  ]) assert.equal(result.continuation.changePlan.verdict, 'matches', 'unsupported shapes retain the ordinary execution guard')
  assert.equal(replan(completed, { ...confirmed, currentSourceContentDigest: SRC_2 }).continuation.changePlan.reason, 'change_set_moved')
})

test('a completion on the first page cannot hide an unverified second specification at checkout', async () => {
  const specRecords = ['a', 'b'].map((recordId, i) => ({ recordId, key: 'key-' + recordId, recordVersion: i + 2,
    fields: { componentSpec: { before: 'M1', after: 'M2' } } }))
  const rows = specRecords.map(({ recordId, key, recordVersion }, i) => ({ id: recordId, version: recordVersion,
    data: { projectNo: F.PROJECT_NO, idempotencyKey: key, active: true, parentSourceId: 'S-001', componentSpec: 'M1', warehouseDone: !i } }))
  const scan = async current => (await tableActions.__internals.assertTargetSheetHoldsNoForeignActiveRows({
    async queryRecords({ offset, limit }) { return current.slice(offset, offset + limit) },
  }, { sheetId: 'sheet', fieldIdMap: { componentSpec: 'physical_spec' } }, F.PROJECT_NO, { specRecords, limit: 1 })).specRefusal
  const [a, b] = rows
  assert.equal(await scan(rows), 'protected_spec_change')
  assert.equal(await scan([b, { ...a, data: { ...a.data, warehouseDone: false } }]), null)
  for (const tail of [[], [b, b], [{ ...b, id: a.id }], [{ ...b, version: b.version + 1 }],
    ...[{ active: false }, { parentSourceId: null }, { componentSpec: 'moved' }, { physical_spec: 'M1' },
      { idempotencyKey: a.data.idempotencyKey }].map(edit => [{ ...b, data: { ...b.data, ...edit } }]),
  ]) assert.equal(await scan([a, ...tail]), 'protected_spec_unverified')
})

// ── CP-P04 ───────────────────────────────────────────────────────────────────────────────────────

test('CP-P04 two passes: a matching plan authorizes exactly its changes (identity, quantity, continued old rows); any drift is stale with the first pass\'s holds; pilot exit keeps detection for the plan\'s records (M4)', async () => {
  // Non-continued: material (identity) + PART-C usage (quantity).
  const sheet = await F.firstPullSheet()
  const read = await contentRead()
  const pass1 = plan(read, sheet, {})
  const changePlan = planInputFor(pass1.holds)
  const pass2 = plan(read, sheet, { changePlan })
  assert.equal(pass2.continuation.changePlan.verdict, 'matches')
  assert.equal(pass2.continuation.changePlan.id, 'chp_cpp_1')
  assert.equal(pass2.continuation.changePlan.recordCount, 2)
  assert.equal(pass2.continuation.changePlan.authorizedUpdates, 2)
  assert.equal(contentHolds(pass2).length, 0)
  assert.equal(pass2.suspended, false)
  assert.equal(pass2.counts[DECISIONS.MANUAL_CONFIRM], 0, 'the identity conflict became the plan\'s UPDATE')
  const updates = changePlanUpdates(pass2)
  assert.equal(updates.length, 2)
  for (const update of updates) {
    assert.equal(update.decision, DECISIONS.UPDATE)
    assert.equal(update.conflictSummary.changePlanId, 'chp_cpp_1')
  }
  assert.equal(JSON.stringify(pass2.summary.continuation.changePlan), JSON.stringify(pass2.continuation.changePlan), 'the values-free stanza rides the summary too')
  // Drifts => stale, the first pass's holds stand, no change-plan UPDATE.
  for (const [label, read2, input] of [
    ['a further change', await contentRead({ partCUsage: 6 }), changePlan],
    ['a change reverted', await contentRead({ material: 'M-STEEL' }), changePlan],
    ['another source revision', read, { ...changePlan, currentSourceContentDigest: SRC_2 }],
  ]) {
    const result = plan(read2, sheet, { changePlan: input })
    assert.equal(result.continuation.changePlan.verdict, 'stale', label)
    assert.equal(changePlanUpdates(result).length, 0, label)
    assert.equal(result.suspended, contentHolds(result).length > 0, label)
  }
  // The pilot exit (M4): pilot false, the plan's records keep content detection => pass 1 finds the plan => matches.
  const exited = plan(read, sheet, { pilot: false, changePlan })
  assert.equal(exited.continuation.changePlan.verdict, 'matches')
  assert.equal(changePlanUpdates(exited).length, 2)
  // ... and without the plan the non-pilot plan would NOT detect the quantity change (O-11, the stated asymmetry).
  const exitedNoPlan = plan(read, sheet, { pilot: false })
  assert.equal(exitedNoPlan.holds.filter((hold) => hold.kind === 'content_change' && hold.detail.reason === 'plm_system_refresh').length, 0)
  // Continued: a relationship content change matched => UPDATEs on the OLD rows, zero ADD / INACTIVE on the subtree.
  const story = await relationshipStory()
  const r1 = plan(story.changed, story.sheet, { continuations: [story.header], members: story.members })
  const hold = r1.holds.find((entry) => entry.kind === 'relationship_content_change')
  const stamped = { ...story.header, comparisonFingerprint: hold.detail.postChange.comparisonFingerprint, evidenceFingerprint: hold.detail.postChange.evidenceFingerprint, revision: 2 }
  const relationshipPlan = planInputFor(r1.holds)
  const r2 = plan(story.changed, story.sheet, { continuations: [stamped], members: story.members, changePlan: relationshipPlan })
  assert.equal(r2.continuation.changePlan.verdict, 'matches')
  const oldKeys = new Set(story.members.map((member) => member.oldKey))
  const continuedUpdates = changePlanUpdates(r2)
  assert.ok(continuedUpdates.length >= 1 && continuedUpdates.every((update) => oldKeys.has(update.idempotencyKey)), 'on the OLD keys')
  for (const update of continuedUpdates) {
    for (const field of Object.keys(update.patch)) assert.ok(field === 'material' || RUN_FIELD_IDS.includes(field), `patch field ${field}`)
  }
  const newKeys = new Set(story.members.map((member) => member.newKey))
  assert.equal(r2.decisions.filter((decision) => [DECISIONS.ADD, DECISIONS.INACTIVE].includes(decision.decision) && (oldKeys.has(decision.idempotencyKey) || newKeys.has(decision.idempotencyKey))).length, 0)
  // An UNSTAMPED relationship (the confirm's re-stamp missing — M-CP11's shape) => stale.
  const unstamped = plan(story.changed, story.sheet, { continuations: [story.header], members: story.members, changePlan: relationshipPlan })
  assert.equal(unstamped.continuation.changePlan.verdict, 'stale')
  assert.equal(unstamped.continuation.changePlan.reason, 'relationship_not_stamped')
  // A plan that names the right records but a different change set (any confirmed plan authorizes NOTHING else — M-CP12).
  const wrong = plan(read, sheet, { changePlan: { ...changePlan, planFingerprint: 'f'.repeat(64) } })
  assert.equal(wrong.continuation.changePlan.verdict, 'stale')
  assert.equal(changePlanUpdates(wrong).length, 0)
})

test('a confirmed update takes the unit from its own source without changing the authorization', async () => {
  const sheet = (await F.firstPullSheet()).map(row => ({ ...row, designUnit: '件' }))
  const read = await contentRead()
  const changePlan = planInputFor(plan(read, sheet, {}).holds)
  const continuation = F.continuationInput({ demandEvidence: read.demandEvidence, changePlan })
  const source = { ...read, rows: read.rows.map(row => row.componentSourceId === 'PART-C'
    ? row : { ...row, designUnit: row.componentSourceId === 'PART-A' ? '箱' : '件' }) }
  const legacy = F.plan(read, sheet, { continuation, designUnitWritable: false })
  assert.deepEqual(F.plan(source, sheet, { continuation, designUnitWritable: false }), legacy)
  const template = { ...STOCK_PREPARATION_MAIN_TABLE_TEMPLATE, fields: STOCK_PREPARATION_MAIN_TABLE_TEMPLATE.fields.filter(field => !field.optionalColumn) }
  const unconfigured = F.plan(read, sheet, { continuation, template, designUnitWritable: true })
  assert.deepEqual(changePlanUpdates(unconfigured), changePlanUpdates(legacy))
  assert.deepEqual(unconfigured.continuation, legacy.continuation)
  const { PLM_STOCK_PREPARATION_BOM_READ_PLAN: base } = require('../lib/stock-preparation-bom-expansion.cjs')
  const upgraded = tableActions.normalizeStockPreparationActionConfig({
    template, target: { sheetId: 'sheet' },
    source: { externalSystemId: 'fixture', readPlan: { ...base, part: { ...base.part, designUnitField: 'Unit' } } },
  })
  const current = F.plan(source, sheet, { continuation, template: upgraded.template, designUnitWritable: true })
  assert.deepEqual(current.continuation, legacy.continuation)
  const updates = changePlanUpdates(current)
  assert.equal(updates.length, 2)
  for (const old of changePlanUpdates(legacy)) {
    const update = updates.find(item => item.idempotencyKey === old.idempotencyKey)
    const designUnit = F.componentOf(old.idempotencyKey) === 'PART-A' ? '箱' : null
    assert.deepEqual(update, { ...old, patch: { ...old.patch, designUnit } })
  }
  const empty = sheet.map(row => ({ ...row, designUnit: null }))
  const cleared = F.plan(source, empty, { continuation, designUnitWritable: true })
  const quantity = changePlanUpdates(cleared).find(d => F.componentOf(d.idempotencyKey) === 'PART-C')
  assert.equal(Object.hasOwn(quantity.patch, 'designUnit'), false)
})

test('a continued update follows the paired new position and leaves unit-only members untouched', async () => {
  const { sheet, changed, header, members } = await relationshipStory()
  const first = plan(changed, sheet, { continuations: [header], members })
  const hold = first.holds.find(item => item.kind === 'relationship_content_change')
  const continuation = F.continuationInput({
    demandEvidence: changed.demandEvidence, members, changePlan: planInputFor(first.holds),
    continuations: [{ ...header, ...hold.detail.postChange, revision: 2 }],
  })
  const member = members.find(item => item.componentSourceId === 'PART-B')
  const existing = sheet.map(row => ({ ...row, designUnit: '件' }))
  for (const unit of ['箱', null]) {
    const rows = changed.rows.map(row => row.idempotencyKey === member.newKey
      ? { ...row, designUnit: unit } : { ...row, designUnit: '包' })
    const result = F.plan({ ...changed, rows }, existing, { continuation, designUnitWritable: true })
    assert.equal(result.continuation.changePlan.verdict, 'matches')
    assert.deepEqual(changePlanUpdates(result).map(d => [d.idempotencyKey, d.patch.designUnit]), [[member.oldKey, unit]])
    assert.ok(result.decisions.filter(d => members.some(m => m.oldKey === d.idempotencyKey && m !== member))
      .every(d => d.decision === 'skip'))
  }
})

// ── CP-P05 ───────────────────────────────────────────────────────────────────────────────────────

test('CP-P05 the post-condition: the ONE exemption (an authorized UPDATE on a continued OLD key within the plan\'s fields + RUN); everything else around it throws', async () => {
  const story = await relationshipStory()
  const r1 = plan(story.changed, story.sheet, { continuations: [story.header], members: story.members })
  const hold = r1.holds.find((entry) => entry.kind === 'relationship_content_change')
  const verdict = pairing.changePlanAuthorizationOf({ input: pairing.normalizeContinuationInput(F.continuationInput({ continuations: [{ ...story.header, comparisonFingerprint: hold.detail.postChange.comparisonFingerprint, evidenceFingerprint: hold.detail.postChange.evidenceFingerprint }], members: story.members, changePlan: planInputFor(r1.holds) })), holds: r1.holds })
  assert.equal(verdict.verdict, 'matches')
  const authorization = verdict.authorization
  const projection = pairing.buildContinuationProjection([story.header], story.members)
  const [oldKey, entry] = Array.from(authorization.continuedOldKeys.entries())[0]
  const good = plannerModule.__internals.makeChangePlanUpdateDecision(oldKey, entry, 'run', '2026-10-27T00:00:00.000Z', [], authorization.changePlanId)
  pairing.assertContinuationPostCondition([good], { projection, authorization })
  const violated = (decisions, options = { projection, authorization }) => assert.throws(() => pairing.assertContinuationPostCondition(decisions, options), (error) => error.code === pairing.CONTINUATION_ERROR_CODES.POSTCONDITION_VIOLATED)
  violated([good], { projection, authorization: null })
  violated([{ ...good, decision: DECISIONS.INACTIVE }])
  violated([{ ...good, decision: DECISIONS.ADD, record: good.patch }])
  violated([{ ...good, patch: { ...good.patch, path: '["X"]' } }])
  violated([{ ...good, patch: { ...good.patch, active: true } }])
  violated([{ ...good, patch: { ...good.patch, designUnit: '箱' } }])
  const withUnit = { projection, authorization, changePlanUnitFor: () => '件' }
  violated([good], withUnit)
  violated([{ ...good, patch: { ...good.patch, designUnit: '箱' } }], withUnit)
  violated([{ ...good, conflictSummary: { ...good.conflictSummary, changePlanId: 'chp_other' } }])
  const newKey = story.members.find((member) => member.oldKey === oldKey).newKey
  violated([{ ...good, idempotencyKey: newKey }])
  // A plain UPDATE on the continued old key (not the change-plan type) still throws (no exemption without the plan).
  violated([{ ...good, conflictSummary: { type: 'plm_system_refresh', changedFieldCount: 1 } }])
  // A change-plan UPDATE on a non-authorized (non-continued) key throws too.
  violated([{ ...good, idempotencyKey: 'k_not_authorized' }])
})

// ── CP-P06 ───────────────────────────────────────────────────────────────────────────────────────

test('CP-P06 (A12 / E-4) a person\'s edit after the confirm keeps the plan valid; a machine cell moved on the sheet makes it stale', async () => {
  const sheet = await F.firstPullSheet()
  const read = await contentRead()
  const changePlan = planInputFor(plan(read, sheet, {}).holds)
  const human = sheet.map((row) => {
    const ref = pairing.recordRefOf(row)
    return F.withRecordRef({ ...row, notes: 'synthetic person note' }, ref.id, ref.version + 3)
  })
  const afterHuman = plan(read, human, { changePlan })
  assert.equal(afterHuman.continuation.changePlan.verdict, 'matches', 'record versions and human cells are outside the plan')
  assert.equal(changePlanUpdates(afterHuman).every((update) => !Object.prototype.hasOwnProperty.call(update.patch, 'notes')), true)
  const machine = sheet.map((row) => (row.componentSourceId === 'PART-B' ? F.withRecordRef({ ...row, componentName: 'Plate (host write)' }, pairing.recordRefOf(row).id, 2) : row))
  const afterMachine = plan(read, machine, { changePlan })
  assert.equal(afterMachine.continuation.changePlan.verdict, 'stale', 'a host-side machine write is a change the plan did not confirm')
})

// ── CP-P07 ───────────────────────────────────────────────────────────────────────────────────────

test('CP-P07 `changePlan: null` is exactly today\'s governed plan; an input key outside the closed set refuses', async () => {
  const sheet = await F.firstPullSheet()
  const read = await contentRead()
  const withoutKey = F.plan(read, sheet, { continuation: F.continuationInput({ demandEvidence: read.demandEvidence }) })
  const withNull = F.plan(read, sheet, { continuation: { ...F.continuationInput({ demandEvidence: read.demandEvidence }), changePlan: null } })
  assert.deepEqual(clone(withNull), clone(withoutKey))
  assert.equal(Object.prototype.hasOwnProperty.call(withNull.continuation, 'changePlan'), false)
  assert.throws(() => F.plan(read, sheet, { continuation: F.continuationInput({ demandEvidence: read.demandEvidence, changePlan: { id: 'x', planFingerprint: 'y', currentSourceContentDigest: 'z', recordIds: [], extra: true } }) }), (error) => error.code === pairing.CONTINUATION_ERROR_CODES.INPUT_INVALID)
  assert.throws(() => F.plan(read, sheet, { continuation: F.continuationInput({ demandEvidence: read.demandEvidence, changePlan: { id: 'x', planFingerprint: 'y', currentSourceContentDigest: 'z' } }) }), (error) => error.code === pairing.CONTINUATION_ERROR_CODES.INPUT_INVALID)
  // Not governed: no continuation input at all => no step-4 / step-5 key.
  const notGoverned = F.plan(read, sheet)
  assert.equal(Object.prototype.hasOwnProperty.call(notGoverned, 'continuation'), false)
  assert.equal(changePlanUpdates(notGoverned).length, 0)
})

// ── CP-P08 ───────────────────────────────────────────────────────────────────────────────────────

test('CP-P08 (note 1) the controlled UPDATE patches only the plan\'s fields + RUN: an inactive row\'s identity change is NOT revived by it', async () => {
  const sheet = await F.firstPullSheet()
  // PART-A inactive on the sheet, back in the read with a material change (identity): pilot => a content hold.
  const inactive = sheet.map((row) => (row.componentSourceId === 'PART-A' ? F.withRecordRef({ ...row, active: false }, pairing.recordRefOf(row).id, 2) : row))
  const read = await contentRead({ partCUsage: 4 })
  const pass1 = plan(read, inactive, {})
  const holds = contentHolds(pass1)
  assert.equal(holds.length, 1)
  assert.equal(holds[0].detail.reason, 'component_identity_conflict')
  const pass2 = plan(read, inactive, { changePlan: planInputFor(pass1.holds) })
  const update = changePlanUpdates(pass2)[0]
  assert.deepEqual(Object.keys(update.patch).filter((field) => !RUN_FIELD_IDS.includes(field)), ['material'])
  assert.equal(Object.prototype.hasOwnProperty.call(update.patch, 'active'), false, 'never revived by the plan')
  assert.equal(JSON.parse(update.patch.lastPlmConflictSummary).type, CHANGE_PLAN_UPDATE_TYPE)
})

// ── CP-NORM ──────────────────────────────────────────────────────────────────────────────────────

test('CP-NORM the review digest of the after values equals the digest of what the REAL writer stored, read back by the project-scoped reader', async () => {
  const records = [
    { recordId: 'rec_n1', key: 'k_n1', root: false, inContinuation: null, fields: { rawQuantity: { before: 2, after: '3' }, componentName: { before: 'A', after: '支架（新）' }, componentSpec: { before: 'X', after: null }, totalQuantity: { before: 1, after: 2.5 } } },
    { recordId: 'rec_n2', key: 'k_n2', root: false, inContinuation: null, fields: { material: { before: 'M', after: '' }, sourceVersion: { before: 'V1', after: 2 } } },
  ]
  const stored = records.map((record) => ({ ...record, fields: Object.fromEntries(Object.entries(record.fields).map(([field, cell]) => [field, { ...cell, afterCanonical: pairing.canonicalChangeValue(cell.after, TEMPLATE_FIELDS.get(field)) }])) }))
  const planned = pairing.plannedContentDigestOf(stored)
  // The real writer coercion: the same patch shape the planner emits, through the template normalisation.
  const rows = records.map((record) => ({ id: record.recordId, sheetId: 'sheet_norm', version: 1, data: { idempotencyKey: record.key, projectNo: 'P-NORM' } }))
  const api = {
    async queryRecords(input) { return rows.filter((row) => Object.entries(input.filters || {}).every(([field, value]) => row.data[field] === value)).map(clone) },
    async createRecord() { throw new Error('no create') },
    async patchRecord(input) { const row = rows.find((entry) => entry.id === input.recordId); row.data = { ...row.data, ...input.changes }; row.version += 1; return clone(row) },
  }
  const decisions = records.map((record) => ({ decision: DECISIONS.UPDATE, idempotencyKey: record.key, patch: Object.fromEntries(Object.entries(record.fields).map(([field, cell]) => [field, cell.after])) }))
  const result = await writer.applyStockPreparationPlan({ permission: 'write', plan: { decisions }, target: { sheetId: 'sheet_norm' }, recordsApi: api })
  assert.equal(result.status, 'succeeded')
  const read = await tableActions.__internals.readExistingStockPreparationRows(api, { sheetId: 'sheet_norm', fieldIdMap: {} }, 'P-NORM')
  const byId = new Map(read.map((row) => [row[EXISTING_ROW_RECORD_REF].id, row]))
  assert.equal(pairing.currentContentDigestOf({ records: stored, rowsByRecordId: byId, templateFields: TEMPLATE_FIELDS }), planned, 'a correctly written sheet reviews (never a wedge)')
  // A machine value moved afterwards: the digest moves (the review is STALE until the sheet holds the plan again).
  rows[0].data.rawQuantity = 4
  const moved = new Map((await tableActions.__internals.readExistingStockPreparationRows(api, { sheetId: 'sheet_norm', fieldIdMap: {} }, 'P-NORM')).map((row) => [row[EXISTING_ROW_RECORD_REF].id, row]))
  assert.notEqual(pairing.currentContentDigestOf({ records: stored, rowsByRecordId: moved, templateFields: TEMPLATE_FIELDS }), planned)
  // A record gone digests as missing, never as unchanged.
  const gone = new Map(byId)
  gone.delete('rec_n2')
  assert.notEqual(pairing.currentContentDigestOf({ records: stored, rowsByRecordId: gone, templateFields: TEMPLATE_FIELDS }), planned)
})

// ── CP-P09 (review fix N3) ───────────────────────────────────────────────────────────────────────

// The expected content of PART-A's material as the latest review left it (the store's `expectedContentOf` shape).
function expectedMaterial(row, after) {
  return [{ recordId: pairing.recordRefOf(row).id, key: row.idempotencyKey, fields: { material: { after, afterCanonical: pairing.canonicalChangeValue(after, TEMPLATE_FIELDS.get('material')) } } }]
}

test('CP-P09 (N3, C06) a reviewed cell the sheet no longer carries is HELD even when the source moved to exactly that value (V8PG-15): reason reviewed_content_moved, before = the reviewed value, after = the source; the plan cycle closes; no duplicate, no false positive', async () => {
  const sheet = await F.firstPullSheet()
  const partA = sheet.find((row) => row.componentSourceId === 'PART-A')
  // The source moved PART-A's material AND a host-side write put exactly that value into the sheet (version bumped).
  const hostWritten = sheet.map((row) => (row === partA ? F.withRecordRef({ ...row, material: 'M-N3-NEW' }, pairing.recordRefOf(row).id, 4) : row))
  const read = await contentRead({ material: 'M-N3-NEW', partCUsage: 4 })
  const expected = expectedMaterial(partA, 'M-N3-REVIEWED')
  // Without the expected content the planner sees nothing at all (the hole: sheet = source).
  const blind = plan(read, hostWritten, {})
  assert.equal(contentHolds(blind).length, 0, 'no ordinary detection fires')
  // With it: ONE content hold for PART-A's material, from the reviewed value to the source value.
  const held = plan(read, hostWritten, { expectedContent: expected })
  const holds = contentHolds(held)
  assert.equal(holds.length, 1, JSON.stringify(held.holds.map((hold) => hold.kind)))
  assert.equal(holds[0].kind, 'content_change')
  assert.equal(holds[0].detail.reason, pairing.REVIEWED_CONTENT_MOVED_REASON)
  assert.equal(holds[0].detail.recordId, pairing.recordRefOf(partA).id)
  assert.deepEqual(holds[0].detail.fields, { material: { before: 'M-N3-REVIEWED', after: 'M-N3-NEW' } })
  assert.equal(held.suspended, true)
  // Stable: the same computation again yields the same fingerprint (the hold is KEPT, never churned).
  assert.equal(contentHolds(plan(read, hostWritten, { expectedContent: expected }))[0].fingerprint, holds[0].fingerprint)
  // Pilot or not (the content under review stays under detection after a pilot exit).
  assert.equal(contentHolds(plan(read, hostWritten, { pilot: false, expectedContent: expected }))[0].detail.reason, pairing.REVIEWED_CONTENT_MOVED_REASON)
  // The plan cycle: confirmed from that hold, the next pass MATCHES and authorizes ONE UPDATE (the source value, the
  // sheet already holds it) — no hold left.
  const changePlan = planInputFor(held.holds)
  const bound = plan(read, hostWritten, { expectedContent: expected, changePlan })
  assert.equal(bound.continuation.changePlan.verdict, 'matches')
  assert.equal(contentHolds(bound).length, 0)
  const updates = changePlanUpdates(bound)
  assert.equal(updates.length, 1)
  assert.equal(updates[0].patch.material, 'M-N3-NEW')
  // After that plan is written and reviewed, the expected content IS the sheet's: nothing is held.
  assert.equal(contentHolds(plan(read, hostWritten, { expectedContent: expectedMaterial(partA, 'M-N3-NEW') })).length, 0)
  // No false positive: the sheet still holds the reviewed value and the source agrees => nothing.
  const untouched = await contentRead({ material: 'M-N3-REVIEWED', partCUsage: 4 })
  const reviewedSheet = sheet.map((row) => (row === partA ? F.withRecordRef({ ...row, material: 'M-N3-REVIEWED' }, pairing.recordRefOf(row).id, 3) : row))
  assert.equal(contentHolds(plan(untouched, reviewedSheet, { expectedContent: expected })).length, 0)
  // No duplicate: a source that differs from the sheet is the ORDINARY hold (sheet value -> source value), alone.
  const further = await contentRead({ material: 'M-N3-OTHER', partCUsage: 4 })
  const ordinary = contentHolds(plan(further, hostWritten, { expectedContent: expected }))
  assert.equal(ordinary.length, 1)
  assert.notEqual(ordinary[0].detail.reason, pairing.REVIEWED_CONTENT_MOVED_REASON)
  assert.deepEqual(ordinary[0].detail.fields.material, { before: 'M-N3-NEW', after: 'M-N3-OTHER' })
  // A row the expected content names under ANOTHER key is not the reviewed row: nothing.
  assert.equal(contentHolds(plan(read, hostWritten, { expectedContent: [{ ...expected[0], key: '{"other":true}' }] })).length, 0)
  // A person's cell (not a trigger field) moving is never a reviewed-content move.
  const noted = hostWritten.map((row) => (pairing.recordRefOf(row).id === pairing.recordRefOf(partA).id ? F.withRecordRef({ ...row, notes: 'synthetic person note' }, pairing.recordRefOf(row).id, 5) : row))
  assert.equal(contentHolds(plan(read, noted, { expectedContent: expectedMaterial(partA, 'M-N3-NEW') })).length, 0)
  // The closed shape: an unknown key / a cell without afterCanonical refuses (a lane defect).
  for (const bad of [[{ ...expected[0], extra: 1 }], [{ ...expected[0], fields: { material: { after: 'x' } } }], [expected[0], expected[0]]]) {
    assert.throws(() => pairing.normalizeContinuationInput(F.continuationInput({ expectedContent: bad })), (error) => error.code === pairing.CONTINUATION_ERROR_CODES.INPUT_INVALID)
  }
})

// ── CP-P10 (review fix N3-a, round 2) ────────────────────────────────────────────────────────────

test('CP-P10 (N3-a, C06) the expected content is matched by record KEY: a reviewed row DELETED and RE-CREATED under its key (new record id) carrying the moved source value is HELD (V8D-03); a reviewed row DELETED while the source moved is HELD instead of re-added (V8D-04), unbound; a deleted row whose source still carries the reviewed value is re-ADDed; pilot or not', async () => {
  const sheet = await F.firstPullSheet()
  const partA = sheet.find((row) => row.componentSourceId === 'PART-A')
  const oldId = pairing.recordRefOf(partA).id
  const expected = expectedMaterial(partA, 'M-N3-REVIEWED')
  const read = await contentRead({ material: 'M-N3A-NEW', partCUsage: 4 })
  const reasonOf = (hold) => hold.detail && hold.detail.reason
  const movedHolds = (planned) => contentHolds(planned).filter((hold) => reasonOf(hold) === pairing.REVIEWED_CONTENT_MOVED_REASON)
  // (a) V8D-03: deleted and re-created under the SAME key with a NEW record id, carrying exactly the moved source value.
  const recreatedId = 'rec_n3a_recreated'
  const recreated = sheet.map((row) => (row === partA ? F.withRecordRef({ ...row, material: 'M-N3A-NEW' }, recreatedId, 1) : row))
  for (const pilot of [true, false]) {
    const held = plan(read, recreated, { pilot, expectedContent: expected })
    const holds = movedHolds(held)
    assert.equal(holds.length, 1, `pilot=${pilot}: ${JSON.stringify((held.holds || []).map((hold) => `${hold.kind}:${reasonOf(hold)}`))}`)
    assert.equal(holds[0].kind, 'content_change')
    assert.equal(holds[0].detail.recordId, recreatedId, 'the hold binds the record now under the key')
    assert.equal(holds[0].detail.key, partA.idempotencyKey)
    assert.deepEqual(holds[0].detail.fields, { material: { before: 'M-N3-REVIEWED', after: 'M-N3A-NEW' } })
    assert.equal(held.suspended, true)
    assert.equal(held.valid, false)
  }
  // The plan cycle closes on the re-created record: confirmed from that hold, the next pass MATCHES and authorizes ONE
  // UPDATE of the new record id; after it is reviewed (the register now carries the new value) nothing is held.
  const heldA = plan(read, recreated, { expectedContent: expected })
  const changePlan = planInputFor(heldA.holds)
  assert.deepEqual(changePlan.recordIds, [recreatedId])
  const bound = plan(read, recreated, { expectedContent: expected, changePlan })
  assert.equal(bound.continuation.changePlan.verdict, 'matches')
  assert.equal(contentHolds(bound).length, 0)
  const updates = changePlanUpdates(bound)
  assert.equal(updates.length, 1)
  assert.equal(updates[0].idempotencyKey, partA.idempotencyKey)
  assert.equal(updates[0].patch.material, 'M-N3A-NEW')
  const reviewedAgain = [{ recordId: recreatedId, key: partA.idempotencyKey, fields: { material: { after: 'M-N3A-NEW', afterCanonical: pairing.canonicalChangeValue('M-N3A-NEW', TEMPLATE_FIELDS.get('material')) } } }]
  assert.equal(contentHolds(plan(read, recreated, { expectedContent: reviewedAgain })).length, 0)
  // Re-created carrying the REVIEWED value while the source moved: the ordinary hold (sheet -> source), alone.
  const recreatedReviewed = sheet.map((row) => (row === partA ? F.withRecordRef({ ...row, material: 'M-N3-REVIEWED' }, recreatedId, 1) : row))
  const ordinary = contentHolds(plan(read, recreatedReviewed, { pilot: false, expectedContent: expected }))
  assert.equal(ordinary.length, 1)
  assert.notEqual(reasonOf(ordinary[0]), pairing.REVIEWED_CONTENT_MOVED_REASON)
  assert.deepEqual(ordinary[0].detail.fields.material, { before: 'M-N3-REVIEWED', after: 'M-N3A-NEW' })
  // (b) V8D-04: the reviewed row DELETED while the source moved — held, not re-added with content nobody reviewed.
  const deleted = sheet.filter((row) => row !== partA)
  for (const pilot of [true, false]) {
    const held = plan(read, deleted, { pilot, expectedContent: expected })
    const holds = movedHolds(held)
    assert.equal(holds.length, 1, `pilot=${pilot}: ${JSON.stringify((held.holds || []).map((hold) => `${hold.kind}:${reasonOf(hold)}`))}`)
    assert.equal(holds[0].kind, 'content_change')
    assert.equal(holds[0].detail.recordId, null, 'no record to bind')
    assert.equal(holds[0].detail.key, partA.idempotencyKey)
    assert.deepEqual(holds[0].detail.fields, { material: { before: 'M-N3-REVIEWED', after: 'M-N3A-NEW' } })
    assert.deepEqual(holds[0].subject, { keyDigest: pairing.__internals.subjectDigest(partA.idempotencyKey) })
    assert.equal(held.suspended, true, 'the suspension dominates the ADD')
    assert.equal(held.valid, false)
    // Stable: the same computation yields the same fingerprint (kept, never churned).
    assert.equal(movedHolds(plan(read, deleted, { pilot, expectedContent: expected }))[0].fingerprint, holds[0].fingerprint)
    // A change plan cannot bind it: the derivation refuses record_unbound (the confirm answers it by name).
    assert.throws(() => pairing.changePlanRecordsFromHolds(holds), (error) => error.details && error.details.reason === 'record_unbound')
  }
  // Without the expected content the same read simply re-adds the row (the V8D-04 hole).
  const blind = plan(read, deleted, { pilot: false })
  assert.equal(contentHolds(blind).length, 0)
  assert.equal(blind.suspended, false)
  assert.equal(F.byDecision(blind, DECISIONS.ADD).some((decision) => decision.idempotencyKey === partA.idempotencyKey), true)
  // (c) a deleted reviewed row whose source still carries the REVIEWED value is re-ADDed (nothing unreviewed).
  const unchanged = await contentRead({ material: 'M-N3-REVIEWED', partCUsage: 4 })
  const readd = plan(unchanged, deleted, { pilot: false, expectedContent: expected })
  assert.equal(contentHolds(readd).length, 0)
  assert.equal(readd.suspended, false)
  const added = F.byDecision(readd, DECISIONS.ADD).find((decision) => decision.idempotencyKey === partA.idempotencyKey)
  assert.ok(added, 'the row is re-added')
  assert.equal(added.record.material, 'M-N3-REVIEWED')
  // (d) the closed shape is keyed by KEY: a repeated key refuses; one record id under two keys (reviewed before and after
  // a key move) is accepted.
  assert.throws(() => pairing.normalizeContinuationInput(F.continuationInput({ expectedContent: [expected[0], { ...expected[0], recordId: 'rec_other' }] })), (error) => error.code === pairing.CONTINUATION_ERROR_CODES.INPUT_INVALID)
  assert.equal(pairing.normalizeContinuationInput(F.continuationInput({ expectedContent: [expected[0], { ...expected[0], key: '{"other":true}' }] })).expectedContent.length, 2)
  void oldId
})

// ── CP-P11 (review fix N3-a, round 2: the inactive sibling) ──────────────────────────────────────

test('CP-P11 (N3-a, C06) a reviewed row the source DROPPED (swept INACTIVE) and later RE-ADDS with other content is HELD, not silently revived: the plan\'s UPDATE writes the inactive record without reviving it, and the revive comes on the pass after the review; a key with no reviewed content keeps the step-4 rule (a revive is not a content change)', async () => {
  const readWith = (usage) => F.expand(F.project({ orders: [{ part: 'S-001', qty: 10 }], parts: F.PARTS.slice(), boms: usage === null ? { 'S-001': [{ part: 'PART-A', usage: 2 }, { part: 'PART-B', usage: 3 }] } : { 'S-001': [{ part: 'PART-A', usage: 2 }, { part: 'PART-B', usage: 3 }], 'PART-A': [{ part: 'PART-C', usage }] } }))
  const cellOf = (fieldId, value) => ({ after: value, afterCanonical: pairing.canonicalChangeValue(value, TEMPLATE_FIELDS.get(fieldId)) })
  const quantitiesOf = (row) => ({ rawQuantity: cellOf('rawQuantity', row.rawQuantity), totalQuantity: cellOf('totalQuantity', row.totalQuantity) })
  // PART-C's quantities (usage 5) were written and reviewed.
  const sheet0 = F.applyToSheet(F.plan(await readWith(5), []), [], { idPrefix: 'rec_s' })
  const partC0 = sheet0.find((row) => row.componentSourceId === 'PART-C')
  const expected = [{ recordId: pairing.recordRefOf(partC0).id, key: partC0.idempotencyKey, fields: quantitiesOf(partC0) }]
  // The source drops PART-C: the governed sweep marks the row INACTIVE (no hold — a drop is not a content change).
  const dropped = await readWith(null)
  const sweep = plan(dropped, sheet0, { expectedContent: expected })
  assert.equal(sweep.decisions.find((decision) => decision.idempotencyKey === partC0.idempotencyKey).decision, DECISIONS.INACTIVE)
  assert.equal(contentHolds(sweep).length, 0)
  const sheet1 = F.applyToSheet(sweep, sheet0, { idPrefix: 'rec_s' })
  const partC1 = sheet1.find((row) => row.idempotencyKey === partC0.idempotencyKey)
  assert.equal(partC1.active, false)
  // The source re-adds PART-C with usage 7: HELD (from the reviewed quantities to the source's), pilot or not.
  const readded = await readWith(7)
  for (const pilot of [true, false]) {
    const held = plan(readded, sheet1, { pilot, expectedContent: expected })
    const holds = contentHolds(held)
    assert.equal(holds.length, 1, `pilot=${pilot}: ${JSON.stringify((held.holds || []).map((hold) => hold.kind))}`)
    assert.equal(holds[0].detail.recordId, pairing.recordRefOf(partC1).id, 'bound to the inactive record')
    assert.deepEqual(Object.keys(holds[0].detail.fields).sort(), ['rawQuantity', 'totalQuantity'])
    assert.equal(holds[0].detail.fields.rawQuantity.before, partC0.rawQuantity)
    assert.equal(held.suspended, true)
  }
  // The plan cycle: the confirmed plan MATCHES; its UPDATE writes the quantities WITHOUT reviving the row.
  const heldOnce = plan(readded, sheet1, { expectedContent: expected })
  const changePlan = planInputFor(heldOnce.holds)
  const bound = plan(readded, sheet1, { expectedContent: expected, changePlan })
  assert.equal(bound.continuation.changePlan.verdict, 'matches')
  assert.equal(contentHolds(bound).length, 0)
  const updates = changePlanUpdates(bound)
  assert.equal(updates.length, 1)
  assert.equal(Object.prototype.hasOwnProperty.call(updates[0].patch, 'active'), false, 'a change-plan UPDATE never revives (note 1)')
  // Written and reviewed (the register now carries the new quantities): no hold, and the pass revives the row.
  const sheet2 = F.applyToSheet(bound, sheet1, { idPrefix: 'rec_s' })
  const partC2 = sheet2.find((row) => row.idempotencyKey === partC0.idempotencyKey)
  assert.equal(partC2.active, false)
  const reviewedAfter = [{ ...expected[0], fields: quantitiesOf(partC2) }]
  const revived = plan(readded, sheet2, { expectedContent: reviewedAfter })
  assert.equal(contentHolds(revived).length, 0)
  assert.equal(revived.suspended, false)
  const revive = revived.decisions.find((decision) => decision.idempotencyKey === partC0.idempotencyKey)
  assert.equal(revive.decision, DECISIONS.UPDATE)
  assert.equal(revive.patch.active, true)
  // A key with NO reviewed content keeps the step-4 rule: the same re-add revives with the new content, unheld.
  const unreviewed = plan(readded, sheet1, { pilot: false, expectedContent: [] })
  assert.equal(contentHolds(unreviewed).length, 0)
  assert.equal(unreviewed.decisions.find((decision) => decision.idempotencyKey === partC0.idempotencyKey).patch.active, true)
})

require('./support/fail-closed-suite-runner.cjs').runFailClosedSuite('stock-preparation-change-plan-planner.test.cjs', tests)
