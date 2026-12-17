// node scripts/ops/qian-p58-report.mjs <shard.ndjson> [...]
import { isMainModule } from './qian-assistant-model-eval.mjs'
import { createBlindReport, runReport } from './qian-blind-report.mjs'

export const digest = '8b00b153a925d0661e5f74ca20dc8faa82b777cae15a6c79f0f820afdb08922e'
export const { sealedCases, parseShards, scoreBlind, compareRuns, scoreShards } = createBlindReport(58, digest)

if (isMainModule(import.meta.url)) runReport(scoreShards)
