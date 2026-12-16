// node scripts/ops/qian-p53-report.mjs <shard.ndjson> [...]
import { createHash } from 'node:crypto'
import { isMainModule } from './qian-assistant-model-eval.mjs'
import { createBlindReport, runReport } from './qian-blind-report.mjs'

export const digest = 'f21a53c96a3e4793301292396126b7181d48588e738a4785a3c2feb5c777965e'
export const { sealedCases, parseShards, scoreBlind, compareRuns, scoreShards } = createBlindReport(53, digest)

// Match prepare() in qian-p50-direct.py for one question per request.
// Only the question enters the prompt. A different menu invalidates the comparison.
const prefix = '备料看板，每题独立分类，按顺序只输出1个字母。当前项目只读：'
  + 'A采购未回复 B采购未完成 C有效备料行数 D待确认数 E归档批数 F改版复核 '
  + 'G现场刷新差异 H归档快照差异 I缺档零件 J交接部门 K仓库完成 '
  + 'Z歧义/多问/操作/决策/筛选/跨项目/其他。问题：'
const intents = new Set([
  'unanswered_purchases', 'unfinished_purchases', 'active_rows', 'pending_decisions',
  'archive_batches', 'bom_review_candidates', 'live_changes', 'archive_changes',
  'missing_components', 'handoff_status', 'warehouse_status', 'clarify',
])

function capture(line) {
  try {
    return JSON.parse(line)
  } catch {
    throw new TypeError('INVALID_JSON')
  }
}

export function parseSingle495(cases, text) {
  if (!Array.isArray(cases) || cases.length !== 500) throw new TypeError('INVALID_CASES')
  if (typeof text !== 'string') throw new TypeError('MISSING_RUN')
  const lines = text.replace(/\r?\n$/, '').split(/\r?\n/)
  if (lines.length !== cases.length) throw new TypeError('INCOMPLETE_RUN')

  return lines.map((line, i) => {
    const { id, question } = cases[i] ?? {}
    if (id !== 'q53-' + String(i + 1).padStart(3, '0') || typeof question !== 'string' || !question.trim()) {
      throw new TypeError('INVALID_CASES')
    }
    const row = capture(line)
    const hash = createHash('sha256').update(prefix + JSON.stringify([question])).digest('hex')
    if (row?.model !== '495' || row.packet !== digest || row.promptSha256 !== hash
      || !Array.isArray(row.ids) || row.ids.length !== 1 || row.ids[0] !== id) {
      throw new TypeError('BATCH_IDENTITY_MISMATCH')
    }
    const { available, batchMs, usage, error } = row
    if (Object.keys(row).length !== 8 || !Array.isArray(row.intents) || row.intents.length !== 1
      || !intents.has(row.intents[0]) || typeof available !== 'boolean'
      || !Number.isFinite(batchMs) || batchMs < 0) {
      throw new TypeError('INVALID_BATCH')
    }
    const [intent] = row.intents
    if (available) {
      if (!usage || Object.keys(usage).length !== 2 || usage.completion_tokens !== 1
        || !Number.isSafeInteger(usage.prompt_tokens) || usage.prompt_tokens < 1) {
        throw new TypeError('INVALID_USAGE')
      }
    } else if (intent !== 'clarify' || typeof error !== 'string' || !/^[A-Za-z_]\w*$/.test(error)) {
      throw new TypeError('INVALID_FAILURE')
    }
    // A direct call has one elapsed clock. Preserve its fractional milliseconds
    // in both fields required by the shared scorer, including failed attempts.
    return { id, intent, available, source: 'model', latencyMs: batchMs, clientMs: batchMs }
  })
}

if (isMainModule(import.meta.url)) runReport(scoreShards)
