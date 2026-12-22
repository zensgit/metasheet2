// Node build step only. Pass the JSON result to the offline view, never this module or the plugin.
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { createRequire } from 'node:module'

async function loadFixture() {
  const url = new URL('../stockPrepPrivatePlan.ts', import.meta.url)
  const ts = createRequire(url)('typescript')
  const { outputText, diagnostics } = ts.transpileModule(await readFile(url, 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
    reportDiagnostics: true,
  })
  assert.deepEqual(diagnostics, [])
  // The in-memory module has a data URL. Resolve its own relative plugin requires from the fixture file.
  const source = outputText.replace('createRequire(import.meta.url)', () => 'createRequire(' + JSON.stringify(url.href) + ')')
  return import('data:text/javascript;base64,' + Buffer.from(source).toString('base64'))
}

const completedStatus = 'SYN-PRIVATE-STATUS'

function part(componentCode, componentName, componentSpec, totalQuantity, prior = {}, incoming = {}) {
  // A synthetic source ID stays fixed across a rename. Real keys are built by the expansion module.
  const componentSourceId = componentCode + ' · ' + componentName
  const common = { componentSourceId, componentCode, componentName, componentSpec, totalQuantity, sourceVersion: 'A', rawQuantity: 1 }
  return [{ ...common, ...prior }, { ...common, ...incoming }]
}

// The planner and handoff use the same parts. Two completed lines receive larger PLM totals.
const changes = [
  part('WL-01', '定位板', '120×80', 1, {}, { sourceVersion: 'B' }),
  part('WL-02', '导柱', 'Ø16', 2, {}, { componentName: '精密导柱' }),
  part('WL-03', '导向滑块', 'M8', 5,
    { componentName: '导向块', componentSpec: 'M6', totalQuantity: 2, rawQuantity: 2, material: '45钢' },
    { sourceVersion: 'B', rawQuantity: 5, material: '40Cr' }),
  part('WL-04', '限位销', 'Ø8', 2, { stockPreparationStatus: completedStatus, ext_nameAndSpec: '定位销' }, { sourceVersion: 'B' }),
  part('WL-05', '支撑块', '40×25', 5,
    { componentName: '支承块', componentSpec: '40×20', totalQuantity: 6, rawQuantity: 6, material: 'Q235' },
    { sourceVersion: 'B', rawQuantity: 5, material: 'Q355' }),
  // Keep one verified example with a model and total only. The material substitutions above need manual review.
  part('WL-06', '防护罩', '200×100', 5, { componentSpec: '180×100', totalQuantity: 2 }),
  part('WL-07', '传动轴', 'Ø25', 5, { totalQuantity: 2, stockPreparationStatus: completedStatus }),
  part('WL-08', '直线滑块', 'H25', 6, { componentSpec: 'H20', totalQuantity: 4, stockPreparationStatus: completedStatus }),
]

export async function captureOrder() {
  const { createStockPrepPrivatePlan } = await loadFixture()
  const projectNo = 'XM-26128'
  let receiptIndex = 0
  const fixture = createStockPrepPrivatePlan({
    projectNo, sheetId: 'sheet-syn', changes,
    receiptOptions: {
      now: () => new Date('2026-12-18T00:00:00.000Z'),
      idGenerator: () => (++receiptIndex).toString(16).padStart(32, '0'),
    },
  })
  const { binding } = fixture
  const beforeHolds = await fixture.listHolds(projectNo)
  const readReceipt = beforeHolds.readReceipt.id
  const beforePage = await fixture.readChangePlan(projectNo, { receipt: readReceipt })
  const { holdIds, holdSetFingerprint, planFingerprint, sourceContentDigest, records } = beforePage.proposal
  assert.deepEqual(beforePage.materialRulesBinding, binding)
  assert.deepEqual(holdIds, beforeHolds.page.holds.map(hold => hold.id).sort())
  assert.equal(beforePage.proposal.blocked, null)
  for (const index of [2, 4]) {
    assert.equal(records[index].dispositionCheck, 'verified')
    assert.deepEqual(Object.keys(records[index].fields).sort(),
      ['componentName', 'componentSpec', 'material', 'rawQuantity', 'sourceVersion', 'totalQuantity'])
  }
  assert.equal(records[3].dispositionCheck, 'manual')
  assert.deepEqual(Object.keys(records[3].fields).sort(), ['ext_nameAndSpec', 'sourceVersion'])
  assert.equal(records[5].dispositionCheck, 'verified')
  assert.deepEqual(Object.keys(records[5].fields).sort(), ['componentSpec', 'totalQuantity'])
  // Exercise each real audit-only decision. Reuse the queue's receipt and ensure no other
  // hold, fingerprint, receipt coverage or proposal changes as the deferred list grows.
  const keepReceipts = []
  const originals = beforeHolds.page.holds
  assert.equal(originals.length, changes.length)
  for (const hold of originals) {
    assert.equal(hold.previouslyKept, false)
    const receipt = await fixture.keepHold(projectNo, hold.id, { confirmProjectNo: projectNo, holdFingerprint: hold.fingerprint })
    assert.deepEqual(receipt, { kept: true, holdId: hold.id })
    keepReceipts.push(receipt)
    const reread = await fixture.listHolds(projectNo, { receipt: readReceipt })
    const holds = originals.map((item, index) => ({ ...item, previouslyKept: index < keepReceipts.length }))
    assert.deepEqual(reread, { ...beforeHolds, page: { ...beforeHolds.page, holds } })
  }
  assert.deepEqual(await fixture.readChangePlan(projectNo, { receipt: readReceipt }), beforePage)
  const confirmBody = { confirmProjectNo: projectNo, holdIds, holdSetFingerprint, planFingerprint, sourceContentDigest, readReceipt }
  const confirmResult = await fixture.confirmChangePlan(projectNo, confirmBody)
  const afterHolds = await fixture.listHolds(projectNo)
  const afterPage = await fixture.readChangePlan(projectNo, { receipt: afterHolds.readReceipt.id })
  assert.equal(confirmResult.state, 'confirmed_pending_execution')
  assert.equal(afterPage.current.confirmed.id, confirmResult.changePlanId)
  assert.equal(afterPage.current.confirmed.confirmedAt, '2026-12-18T00:00:00.000Z')
  assert.equal(afterPage.current.confirmed.writtenAt, null)
  assert.equal(afterPage.current.confirmed.planFingerprint, planFingerprint)
  assert.equal(afterPage.current.written, null)
  assert.deepEqual(afterHolds.page.holds, [])

  const materials = changes.map(([previous, next], index) => ({
    id: 'rec_syn_' + (index + 1), name: next.componentName, code: next.componentCode,
    quantity: next.totalQuantity, spec: next.componentSpec, completed: previous.stockPreparationStatus === completedStatus,
    rawQuantity: next.rawQuantity, priorRawQuantity: previous.rawQuantity,
    material: next.material ?? 'SYN-MATERIAL', priorMaterial: previous.material ?? 'SYN-MATERIAL',
    priorName: previous.componentName, priorQuantity: previous.totalQuantity, priorSpec: previous.componentSpec,
    priorVersion: previous.sourceVersion, version: next.sourceVersion,
    // Explicit synthetic facts for the separate rehearsal. They are not inferred from a plan's presence flags.
    unit: '件', priorUnit: '件',
  }))
  const ids = materials.map(material => material.id)
  assert.deepEqual(records.map(record => record.recordId), ids)
  assert.deepEqual(afterPage.current.confirmed.records.map(record => record.recordId), ids)
  assert.deepEqual(afterPage.current.confirmed.records.map(record => record.key), records.map(record => record.key))
  assert.deepEqual(records.map(record => JSON.parse(record.key).componentSourceId), changes.map(([before]) => before.componentSourceId))
  assert.deepEqual(beforeHolds.page.holds.flatMap(hold => hold.contentChanges.map(change => change.recordId)), ids)
  // Serialize exactly the public fixture surfaces. Neither the private cell nor the in-memory audit is a demo input.
  const json = JSON.stringify({ binding, beforeHolds, beforePage, afterHolds, afterPage, confirmBody, confirmResult, materials, keepReceipts })
  assert.ok(!json.includes(completedStatus) && !json.includes('"audits"'), 'Unexpected private fixture data')
  return JSON.parse(json)
}
