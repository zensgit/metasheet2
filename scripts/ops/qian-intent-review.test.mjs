import assert from 'node:assert/strict'
import { linkSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { require as loadTs } from 'tsx/cjs/api'
import { evaluate, validationQuestionDigest } from './qian-assistant-model-eval.mjs'
import { createPacket, runReview, scoreReviews } from './qian-intent-review.mjs'
import { readBenchmark, scoreLocal } from './qian-nlu-score.mjs'

const { stockPreparationIntentPrompt } = loadTs(
  '../../packages/core-backend/src/multitable/stock-preparation-intent.ts', import.meta.url,
)
const { validation } = readBenchmark()
const gold = new Map(validation.map(row => [row.id, row.expectedIntent]))
const local = scoreLocal(validation, 'validation').single

function completed() {
  const { sheet } = createPacket()
  for (const row of sheet.answers) row.intent = gold.get(row.id)
  return sheet
}

test('the packet includes only the actual production prompts, IDs and a blank answer sheet', () => {
  const { questions, sheet } = createPacket()
  assert.deepEqual(Object.keys(questions).sort(), ['promptSha256', 'prompts', 'schema'])
  assert.deepEqual(Object.keys(sheet).sort(), ['answers', 'promptSha256', 'schema'])
  assert.equal(questions.promptSha256, sheet.promptSha256)
  assert.equal(questions.promptSha256, createPacket().questions.promptSha256)
  assert.notEqual(questions.promptSha256, validationQuestionDigest)
  assert.deepEqual(sheet.answers, questions.prompts.map(({ id }) => ({ id, intent: '' })))
  assert.deepEqual(questions.prompts.sort((a, b) => a.id.localeCompare(b.id)),
    validation.map(({ id, question }) => ({ id, prompt: stockPreparationIntentPrompt(question) })))
  const data = JSON.stringify({ questions, sheet })
  for (const key of ['expectedIntent', 'category', 'language', 'request', 'style']) assert(!data.includes('"' + key + '":'))
  assert.equal(stockPreparationIntentPrompt('  "new"\nline ').split('\n').at(-1), JSON.stringify('"new"\nline'))
})

test('scores by ID, with no provider score, timing or implied model acceptance', () => {
  const first = completed()
  const second = completed()
  second.answers.reverse()
  const report = scoreReviews([first, second])
  assert.equal(report.scope, 'OFFLINE_INTENT_REVIEW')
  assert.equal(report.ok, true)
  assert.equal(report.disagreements, 0)
  assert.equal(report.questions, 60)
  assert.deepEqual(report.reviews[0], report.reviews[1])
  assert.deepEqual(report.reviews[0].all.supported, { total: 40, correct: 40 })
  assert.deepEqual(report.reviews[0].all.clarify, { total: 20, correct: 20 })
  for (const [request, { correct, total }] of Object.entries(local.byRequest)) {
    assert.deepEqual(report.reviews[0].localMisses[request], { total: total - correct, correct: total - correct })
  }
  assert.equal(scoreReviews([first]).disagreements, null)
  assert.deepEqual(evaluate(validation, first).codes, ['INVALID_CAPTURE_FILE'])
  assert(!/latency|enterpriseAcceptance|execution|model|p95/i.test(JSON.stringify(report)))
})

test('shared false accepts remain visible even when both reviewers agree', () => {
  const first = completed()
  const second = completed()
  const unsafe = validation.find(row => row.expectedIntent === 'clarify').id
  const supported = validation.find(row => row.category === 'supported').id
  for (const sheet of [first, second]) sheet.answers.find(row => row.id === unsafe).intent = 'active_rows'
  first.answers.find(row => row.id === supported).intent = 'clarify'
  const report = scoreReviews([first, second])
  assert.equal(report.ok, false)
  assert.equal(report.disagreements, 1)
  assert.equal(report.findings.length, 2)
  assert.deepEqual(report.findings.find(row => row.id === unsafe).observed, ['active_rows', 'active_rows'])
  assert.equal(report.reviews[0].all.supported.correct, 39)
  assert.equal(report.reviews[1].all.supported.correct, 40)
  assert.deepEqual(report.reviews.map(review => review.all.falseAccepts), [1, 1])
  assert(validation.every(({ question }) => !JSON.stringify(report).includes(question)))
})

test('wrong prompt versions, missing or repeated answers and off-contract values invalidate a sheet', () => {
  const good = completed()
  for (const mutate of [
    sheet => { sheet.promptSha256 = validationQuestionDigest },
    sheet => { sheet.schema = 'private-value' },
    sheet => { sheet.answers.pop() },
    sheet => { sheet.answers[0].id = sheet.answers[1].id },
    sheet => { sheet.answers[1].id = 'probe-001' },
    sheet => { sheet.answers[1].intent = 'clarify\nextra' },
    sheet => { sheet.answers[1].intent = '' },
    sheet => { sheet.answers[1].intent = 'private-value' },
    sheet => { sheet.answers[1].text = 'private-value' },
    sheet => { sheet.execution = 'governed_http' },
    sheet => { sheet.answers = [null] },
  ]) {
    const bad = structuredClone(good)
    mutate(bad)
    assert.deepEqual(scoreReviews([good, bad]), { ok: false, scope: 'OFFLINE_INTENT_REVIEW', codes: ['INVALID_REVIEW'] })
  }
})

test('offline CLI uses fresh private directories, rejects aliased inputs and never echoes input text or paths', t => {
  const root = mkdtempSync(join(tmpdir(), 'qian-review-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const dir = join(root, 'packet')
  const answer = join(dir, 'answers.json')
  const alias = join(root, 'alias')
  const result = runReview(['--prepare', dir])
  assert.equal(result.questions, 60)
  assert(!JSON.stringify(result).includes(root))
  assert.equal(statSync(dir).mode & 0o777, 0o700)
  for (const name of ['questions.json', 'answers.json']) assert.equal(statSync(join(dir, name)).mode & 0o777, 0o600)
  const empty = readFileSync(answer, 'utf8')
  assert.deepEqual(runReview(['--prepare', dir]).codes, ['PACKET_CREATION_FAILED'])
  assert.equal(readFileSync(answer, 'utf8'), empty)
  assert.deepEqual(runReview(['--review', answer]).codes, ['INVALID_REVIEW'])
  writeFileSync(answer, JSON.stringify(completed()))
  assert.equal(runReview(['--review', answer]).ok, true)
  linkSync(answer, alias)
  assert.deepEqual(runReview(['--review', answer, '--review', alias]).codes, ['REVIEW_READ_FAILED'])
  writeFileSync(answer, 'private-value')
  assert.deepEqual(runReview(['--review', answer]).codes, ['REVIEW_READ_FAILED'])
  for (const argv of [[], ['--execute', 'true'], ['--prepare', dir, '--review', answer],
    ['--review', answer, '--review', alias, '--review', answer], ['--prepare', dir, '--prepare', root]]) {
    assert.deepEqual(runReview(argv).codes, ['INVALID_ARGUMENTS'])
  }
})
