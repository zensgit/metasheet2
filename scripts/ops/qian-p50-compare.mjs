// node scripts/ops/qian-p50-compare.mjs baseline.ndjson candidate-a.ndjson candidate-b.ndjson
// Only whole, identically batched runs are comparable. Exit status indicates
// input integrity, not model quality. No prompts or row-level answers are printed.
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { isMainModule } from './qian-assistant-model-eval.mjs'
import { pairedScores } from './qian-p43-paired.mjs'
import { scoreBlind, timing } from './qian-p50-report.mjs'

const packetSha256 = 'b40562dc23c39cd1a7a3b6fc13ea739b2d6d2705eafc740bf43ff91c4dd29048'
const models = ['baseline', 'candidate-a', 'candidate-b']
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex')

function promptDigest(block) {
  // Match prepare() in qian-p50-direct.py, including Python's JSON separators.
  const prompt = `备料看板，每题独立分类，按顺序只输出${block.length}个字母。当前项目只读：`
    + 'A采购未回复 B采购未完成 C有效备料行数 D待确认数 E归档批数 F改版复核 '
    + 'G现场刷新差异 H归档快照差异 I缺档零件 J交接部门 K仓库完成 '
    + 'Z歧义/多问/操作/决策/筛选/跨项目/其他。问题：'
  return sha256(prompt + '[' + block.map(row => JSON.stringify(row.question)).join(', ') + ']')
}

function parseJson(text) {
  try {
    return JSON.parse(text)
  } catch {
    throw new TypeError('INVALID_JSON')
  }
}

function validUsage(usage) {
  return usage && Object.keys(usage).length === 2
    && [usage.prompt_tokens, usage.completion_tokens].every(n => Number.isSafeInteger(n) && n > 0)
}

function scoreDirect(cases, packet, model, text, batchSize) {
  if (typeof text !== 'string') throw new TypeError('MISSING_RUN')
  const lines = text.replace(/\r?\n$/, '').split(/\r?\n/)
  if (lines.length * batchSize !== cases.length) throw new TypeError('INCOMPLETE_RUN')
  const observations = []
  const samples = []
  let binding
  let failedBatches = 0
  for (const [index, line] of lines.entries()) {
    const row = parseJson(line)
    const block = cases.slice(index * batchSize, (index + 1) * batchSize)
    if (row?.model !== model || row.packet !== packet || row.promptSha256 !== promptDigest(block)
      || !Array.isArray(row.ids) || row.ids.length !== batchSize
      || block.some(({ id }, i) => id !== row.ids[i])) {
      throw new TypeError('BATCH_IDENTITY_MISMATCH')
    }
    // A capture can span several sessions, but its opaque provider binding cannot change.
    if (typeof row.binding !== 'string' || !/^[0-9a-f]{96}$/.test(row.binding)
      || (index > 0 && row.binding !== binding)) throw new TypeError('RUN_BINDING_MISMATCH')
    binding = row.binding
    const { intents, available, batchMs } = row
    if (Object.keys(row).length !== 9 || !Array.isArray(intents) || intents.length !== batchSize
      || typeof available !== 'boolean' || !Number.isFinite(batchMs) || batchMs < 0) {
      throw new TypeError('INVALID_BATCH')
    }
    if (available) {
      if (!validUsage(row.usage) || row.usage.completion_tokens > batchSize) throw new TypeError('INVALID_USAGE')
    } else {
      if (typeof row.error !== 'string' || !/^[A-Za-z_]\w*$/.test(row.error)
        || intents.some(value => value !== 'clarify')) throw new TypeError('INVALID_FAILURE')
      failedBatches++
    }
    samples.push(batchMs)
    // The blind scorer requires both clocks. All answers arrive together.
    // Keep only classification counts from it, and time each batch once below.
    block.forEach(({ id }, i) => observations.push({
      id, intent: intents[i], available, source: 'model', latencyMs: batchMs, clientMs: batchMs,
    }))
  }
  const {
    total, correct, supportedCorrect, clarifyCorrect, unavailable, falseAccepts, falseRejects, wrongIntents,
  } = scoreBlind(cases, observations)
  const batchMs = timing(samples)
  const totalBatchMs = Number(samples.reduce((sum, n) => sum + n, 0).toFixed(3))
  const summary = {
    total, correct, accuracy: correct / total, supportedCorrect, clarifyCorrect,
    unavailable, falseAccepts, falseRejects, wrongIntents,
    batches: samples.length, failedBatches, totalBatchMs, amortizedMs: totalBatchMs / total, batchMs,
  }
  return { model, observations, samples, summary }
}

// Positive deltas mean a larger value on the right, including for latency.
function pair(cases, left, right) {
  const scores = pairedScores(cases, left.observations, right.observations)
  const deltas = right.samples.map((ms, i) => ms - left.samples[i]).sort((a, b) => a - b)
  const mid = deltas.length / 2
  return {
    left: left.model, right: right.model, total: scores.total,
    bothCorrect: scores.bothCorrect, bothWrong: scores.bothWrong, agreed: scores.agreed,
    leftOnlyCorrect: scores.regressed, rightOnlyCorrect: scores.improved,
    accuracyDelta: (scores.candidateCorrect - scores.baselineCorrect) / scores.total,
    falseAcceptsDelta: scores.candidateFalseAccept - scores.baselineFalseAccept,
    medianBatchDeltaMs: Number(((deltas[mid - 1] + deltas[mid]) / 2).toFixed(4)),
  }
}

export function compareDirect(caseBytes, captures, expectedSha256 = packetSha256, batchSize = 10) {
  if (![1, 10].includes(batchSize)) throw new TypeError('INVALID_BATCH_SIZE')
  const packet = sha256(caseBytes)
  if (packet !== expectedSha256) throw new TypeError('PACKET_MISMATCH')
  const cases = parseJson(caseBytes)
  if (!Array.isArray(cases) || cases.length !== 500) throw new TypeError('INVALID_CASES')
  const runs = models.map(model => scoreDirect(cases, packet, model, captures[model], batchSize))
  return {
    packet, batchSize,
    runs: Object.fromEntries(runs.map(run => [run.model, run.summary])),
    pairs: runs.flatMap((left, index) => runs.slice(index + 1).map(right => pair(cases, left, right))),
  }
}

if (isMainModule(import.meta.url)) {
  const paths = process.argv.slice(2)
  const single = paths[0] === '--single'
  if (single) paths.shift()
  if (paths.length !== models.length) {
    console.error('Usage: node qian-p50-compare.mjs [--single] baseline.ndjson candidate-a.ndjson candidate-b.ndjson')
    process.exitCode = 1
  } else {
    try {
      const cases = readFileSync(new URL('./fixtures/qian-p50-blind.json', import.meta.url))
      const captures = Object.fromEntries(models.map((model, i) => [model, readFileSync(paths[i], 'utf8')]))
      console.log(JSON.stringify(compareDirect(cases, captures, packetSha256, single ? 1 : 10), null, 2))
    } catch (error) {
      // Never echo a filesystem path, packet content or capture line.
      const code = error instanceof TypeError && /^[A-Z_]+$/.test(error.message)
        ? error.message : 'INPUT_ERROR'
      console.error('P50_COMPARISON_' + code)
      process.exitCode = 1
    }
  }
}
