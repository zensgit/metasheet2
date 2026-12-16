// node scripts/ops/qian-p51-report.mjs <shard.ndjson> [...]
import { isMainModule } from './qian-assistant-model-eval.mjs'
import { createBlindReport, runReport } from './qian-blind-report.mjs'

export const digest = '8cd894534513b644e939cf3d878d95aa2f48f65d1017c52c7a8381041371ca3c'
export const { sealedCases, parseShards, scoreBlind, compareRuns, scoreShards } = createBlindReport(51, digest)

if (isMainModule(import.meta.url)) runReport(scoreShards)
