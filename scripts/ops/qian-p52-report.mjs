// node scripts/ops/qian-p52-report.mjs <shard.ndjson> [...]
import { isMainModule } from './qian-assistant-model-eval.mjs'
import { createBlindReport, runReport } from './qian-blind-report.mjs'

export const digest = '158e4f7ed47fe6de1c724200371f71b269096e6601fc395d0713a054eed6539f'
export const { sealedCases, parseShards, scoreBlind, compareRuns, scoreShards } = createBlindReport(52, digest)

if (isMainModule(import.meta.url)) runReport(scoreShards)
