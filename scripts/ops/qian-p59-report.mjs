// node scripts/ops/qian-p59-report.mjs <shard.ndjson> [...]
import { isMainModule } from './qian-assistant-model-eval.mjs'
import { createBlindReport, runReport } from './qian-blind-report.mjs'

export const digest = '13a90b76508446704982c578da6ebc5b8765a460730deb108aaf58bd210ccd85'
export const { sealedCases, parseShards, scoreBlind, compareRuns, scoreShards } = createBlindReport(59, digest)

if (isMainModule(import.meta.url)) runReport(scoreShards)
