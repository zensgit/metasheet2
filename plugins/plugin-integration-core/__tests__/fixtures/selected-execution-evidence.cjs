'use strict'

const assert = require('node:assert/strict')
const { recordRefOf } = require('../../lib/stock-preparation-continuation-pairing.cjs')
const { indexSelectedExecutionEvidence } = require('../../lib/stock-preparation-selected-execution-evidence.cjs')

function determination(binding, source, unexecutedQuantity = binding.row.totalQuantity) {
  const { tenantId, projectNo, sheetId, registrationId, demandId, recordId, designUnit, row } = binding
  const { snapshotBatchId, snapshotLineId, snapshotVersion } = source
  return {
    tenantId, projectNo, sheetId, registrationId, demandId, recordId, designUnit,
    snapshotBatchId, snapshotLineId, snapshotVersion, recordVersion: recordRefOf(row).version,
    determinationId: 'synthetic-' + recordId, determinationVersion: 1,
    state: unexecutedQuantity === 0 ? 'completed' : 'open', unexecutedQuantity,
    componentSpec: row.componentSpec, totalQuantity: row.totalQuantity,
  }
}

function attest(binding, source, unexecutedQuantity) {
  const fact = determination(binding, source, unexecutedQuantity)
  const proofs = indexSelectedExecutionEvidence(binding, source, [binding], [fact])
  assert.equal(proofs.size, 1)
  binding.completion = proofs.get(binding.recordId)
}

module.exports = { attest, determination }
