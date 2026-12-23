import { createHash, randomInt } from 'node:crypto'
import { mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { parseArgs } from 'node:util'
import { require as loadTs } from 'tsx/cjs/api'
import { isMainModule, questionSetSha256, validationQuestionDigest } from './qian-assistant-model-eval.mjs'
import { readBenchmark, scoreLocal } from './qian-nlu-score.mjs'

const { stockPreparationIntentPrompt, stockPreparationIntents } = loadTs(
  '../../packages/core-backend/src/multitable/stock-preparation-intent.ts', import.meta.url,
)
const allowed = new Set([...stockPreparationIntents, 'clarify'])
const schema = 'qian-intent-review/v1'
const scope = 'OFFLINE_INTENT_REVIEW'

// Bind reviews to the exact prompts in canonical order. A different order in
// each packet avoids giving reviewers a shared position cue for the answers.
function prepare() {
  const { validation } = readBenchmark()
  if (questionSetSha256(validation) !== validationQuestionDigest) {
    throw new Error('QUESTION_SET_MISMATCH')
  }
  const prompts = validation.map(({ id, question }) => ({ id, prompt: stockPreparationIntentPrompt(question) }))
  const promptSha256 = createHash('sha256').update(JSON.stringify(prompts)).digest('hex')
  return { validation, prompts, promptSha256 }
}

export function createPacket() {
  const { prompts, promptSha256 } = prepare()
  for (let i = prompts.length - 1; i > 0; i--) {
    const j = randomInt(i + 1)
    const swap = prompts[i]
    prompts[i] = prompts[j]
    prompts[j] = swap
  }
  const answers = prompts.map(({ id }) => ({ id, intent: '' }))
  return { questions: { schema, promptSha256, prompts }, sheet: { schema, promptSha256, answers } }
}

function writePacket(dir) {
  const { questions, sheet } = createPacket()
  mkdirSync(dir, { mode: 0o700 })
  for (const [name, value] of [['questions.json', questions], ['answers.json', sheet]]) {
    writeFileSync(join(dir, name), JSON.stringify(value, null, 2) + '\n', { mode: 0o600, flag: 'wx' })
  }
  return { ok: true, scope, promptSha256: sheet.promptSha256, questions: sheet.answers.length }
}

function hasFields(row, names) {
  return row && typeof row === 'object' && !Array.isArray(row)
    && Object.keys(row).length === names.length && names.every(key => Object.hasOwn(row, key))
}

function indexSheet(sheet, ids, digest) {
  if (!hasFields(sheet, ['schema', 'promptSha256', 'answers']) || sheet.schema !== schema
    || sheet.promptSha256 !== digest || !Array.isArray(sheet.answers) || sheet.answers.length !== ids.size) return null
  const indexed = new Map()
  for (const row of sheet.answers) {
    if (!hasFields(row, ['id', 'intent']) || !ids.has(row.id) || indexed.has(row.id) || !allowed.has(row.intent)) return null
    indexed.set(row.id, row.intent)
  }
  return indexed
}

function counts(rows, answers) {
  const supported = rows.filter(row => row.category === 'supported')
  const clarify = rows.filter(row => row.expectedIntent === 'clarify')
  const tally = group => ({
    total: group.length,
    correct: group.filter(row => answers.get(row.id) === row.expectedIntent).length,
  })
  const boundaries = tally(clarify)
  return {
    supported: tally(supported), clarify: boundaries, falseAccepts: boundaries.total - boundaries.correct,
    count: tally(supported.filter(row => row.request === 'count')),
    list: tally(supported.filter(row => row.request === 'list')),
  }
}

const fail = code => ({ ok: false, scope, codes: [code] })

// No network, latency, or provider status. These are review sheets, never
// model observations. Preserve every disagreement, including shared mistakes.
export function scoreReviews(sheets) {
  if (!Array.isArray(sheets) || ![1, 2].includes(sheets.length)) return fail('INVALID_ARGUMENTS')
  const { validation, promptSha256 } = prepare()
  const ids = new Set(validation.map(row => row.id))
  const responses = sheets.map(sheet => indexSheet(sheet, ids, promptSha256))
  if (responses.includes(null)) return fail('INVALID_REVIEW')
  const gaps = new Set(scoreLocal(validation, 'validation').findings
    .filter(row => row.code === 'REQUIRES_MODEL').map(row => row.id))
  const unresolved = validation.filter(row => gaps.has(row.id))
  const reviews = responses.map(answers => ({
    all: counts(validation, answers), localMisses: counts(unresolved, answers),
  }))
  const findings = []
  let disagreements = 0
  for (const { id, expectedIntent: expected } of validation) {
    const observed = responses.map(review => review.get(id))
    if (new Set(observed).size > 1) disagreements++
    if (observed.some(intent => intent !== expected)) findings.push({ id, expected, observed, localMiss: gaps.has(id) })
  }
  return {
    ok: findings.length === 0, scope, promptSha256, questionSetSha256: validationQuestionDigest,
    questions: ids.size, reviews, disagreements: sheets.length === 2 ? disagreements : null, findings,
  }
}

export function runReview(args) {
  let dir, files
  try {
    const option = { type: 'string', multiple: true }
    const { values } = parseArgs({ args, options: { prepare: option, review: option } })
    if (values.prepare) {
      if (values.review || values.prepare.length !== 1 || !values.prepare[0].trim()) return fail('INVALID_ARGUMENTS')
      dir = values.prepare[0]
    } else {
      files = values.review
      if (!files || files.length > 2 || files.some(file => !file.trim())) return fail('INVALID_ARGUMENTS')
    }
  } catch {
    return fail('INVALID_ARGUMENTS')
  }
  try {
    if (dir) return writePacket(dir)
    const seen = new Set()
    const sheets = files.map(file => {
      const stat = statSync(file, { bigint: true })
      const key = stat.dev + '/' + stat.ino
      if (!stat.isFile() || stat.size > 65536n || seen.has(key)) throw new Error('INVALID_REVIEW')
      seen.add(key)
      return JSON.parse(readFileSync(file, 'utf8'))
    })
    return scoreReviews(sheets)
  } catch {
    return fail(dir ? 'PACKET_CREATION_FAILED' : 'REVIEW_READ_FAILED')
  }
}

if (isMainModule(import.meta.url)) {
  const report = runReview(process.argv.slice(2))
  process.stdout.write(JSON.stringify(report, null, 2) + '\n')
  process.exitCode = report.ok ? 0 : 1
}
