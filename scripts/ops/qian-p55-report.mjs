// node scripts/ops/qian-p55-report.mjs <shard.ndjson> [...]
import { isMainModule } from './qian-assistant-model-eval.mjs'
import { createBlindReport, runReport } from './qian-blind-report.mjs'

export const digest = '1774795e818e89523b9fd45810c4e362988d137ea5f5046d03156ca8608283ef'
export const { sealedCases, parseShards, scoreBlind, compareRuns, scoreShards } = createBlindReport(55, digest)

if (isMainModule(import.meta.url)) runReport(scoreShards)
