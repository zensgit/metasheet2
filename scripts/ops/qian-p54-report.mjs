// node scripts/ops/qian-p54-report.mjs <shard.ndjson> [...]
import { isMainModule } from './qian-assistant-model-eval.mjs'
import { createBlindReport, runReport } from './qian-blind-report.mjs'

export const digest = 'a6ad811ce3d4b6e065fb1fc6e29d4d9568836ce93b58e35fb733de3722c4cff9'
export const { sealedCases, parseShards, scoreBlind, compareRuns, scoreShards } = createBlindReport(54, digest)

if (isMainModule(import.meta.url)) runReport(scoreShards)
