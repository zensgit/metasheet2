import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)

export function sampleRows(spec) {
  const { duplicateResolvedKey, stableFingerprint } = require('../../plugins/plugin-integration-core/lib/stock-preparation-conflict-planner.cjs').__internals
  return [
    ['ROOT-A', 2], ['ROOT-A/SUB-B', 6], ['ROOT-A/SUB-C', 2],
    ['ROOT-A/SUB-B/LEAF-D', 24], ['ROOT-A/SUB-C/LEAF-D', 4], ['ROOT-A/SUB-B/LEAF-F', 30],
    ['ROOT-A/SUB-C/LEAF-E', 12], ['ROOT-A/SUB-B/LEAF-E', 6, 30], ['ROOT-A/SUB-B/LEAF-E', 12, 40],
  ].map(([line, totalQuantity, sortLine]) => {
    const path = line.split('/').map(part => 'SYN-PART-' + part)
    const base = JSON.stringify({ projectNo: spec.projectNo, componentSourceId: path.at(-1), parentSourceId: path.at(-2) ?? null, path })
    const idempotencyKey = sortLine ? duplicateResolvedKey(base, stableFingerprint(base), 'sortLine', sortLine) : base
    return { componentSourceId: path.at(-1), totalQuantity, projectNo: spec.projectNo, idempotencyKey, componentCode: 'a', material: 'b',
      ext_offlineCode: 'a', ext_offlineMaterial: 'b', active: true }
  })
}
