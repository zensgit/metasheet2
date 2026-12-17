// node scripts/ops/qian-p60-report.mjs <shard.ndjson> [...]
import { isMainModule } from './qian-assistant-model-eval.mjs'
import { createBlindReport, runReport } from './qian-blind-report.mjs'

export const digest = '28cb366f8a97a3ad16224b974f6bd20424e2553855ed99d65e260fe13566db32'
export const { sealedCases, parseShards, scoreBlind, compareRuns, scoreShards } = createBlindReport(60, digest)

if (isMainModule(import.meta.url)) runReport(scoreShards)
