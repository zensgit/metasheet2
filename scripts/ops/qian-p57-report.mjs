// node scripts/ops/qian-p57-report.mjs <shard.ndjson> [...]
import { isMainModule } from './qian-assistant-model-eval.mjs'
import { createBlindReport, runReport } from './qian-blind-report.mjs'

export const digest = 'dc8742ada6bf68033613b1dc0b9994fa2e600f9c423e02041b3f9a2b583fa8b4'
export const { sealedCases, parseShards, scoreBlind, compareRuns, scoreShards } = createBlindReport(57, digest)

if (isMainModule(import.meta.url)) runReport(scoreShards)
