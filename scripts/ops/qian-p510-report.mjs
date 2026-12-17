// node scripts/ops/qian-p510-report.mjs <shard.ndjson> [...]
import { isMainModule } from './qian-assistant-model-eval.mjs'
import { createBlindReport, runReport } from './qian-blind-report.mjs'

export const digest = '3cd218d3e9a1e639a239c1026d65a4ba9e8817f0e04e224198928b75bdbe7169'
export const { sealedCases, parseShards, scoreBlind, compareRuns, scoreShards } = createBlindReport(510, digest)

if (isMainModule(import.meta.url)) runReport(scoreShards)
