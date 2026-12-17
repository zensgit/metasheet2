// node scripts/ops/qian-p56-report.mjs <shard.ndjson> [...]
import { isMainModule } from './qian-assistant-model-eval.mjs'
import { createBlindReport, runReport } from './qian-blind-report.mjs'

export const digest = '99213bc1bf430319c8de58bcf6f66cc806996644145d29d9113c5b0794f175f7'
export const { sealedCases, parseShards, scoreBlind, compareRuns, scoreShards } = createBlindReport(56, digest)

if (isMainModule(import.meta.url)) runReport(scoreShards)
