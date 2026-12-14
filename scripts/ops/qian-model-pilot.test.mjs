import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { once } from 'node:events'
import { chmodSync, existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { evaluate, questionSetSha256 } from './qian-assistant-model-eval.mjs'
import { runPilot } from './qian-model-pilot.mjs'

const entry = fileURLToPath(new URL('./qian-model-pilot.mjs', import.meta.url))
const cases = JSON.parse(readFileSync(new URL('./fixtures/qian-assistant-model-cases.json', import.meta.url)))
const holdout = JSON.parse(readFileSync(new URL('./fixtures/qian-nlu-purchase-holdout.json', import.meta.url)))
const holdoutDigest = questionSetSha256(holdout)
const holdoutArgs = ['--set', 'holdout']
const validation = JSON.parse(readFileSync(new URL('./fixtures/qian-nlu-purchase-validation.json', import.meta.url)))
const validationDigest = questionSetSha256(validation)
const validationArgs = ['--set', 'validation']
const identity = { identifier: 'synthetic-user', password: 'private-fixture-value' }
const plan = {
  scope: 'qian-synthetic-only', maxQuestions: 1, testUserId: 'synthetic-member',
  origin: 'https://synthetic.invalid', sheetId: 'synthetic-test', questionSetSha256: questionSetSha256(cases),
  expiresAt: new Date(Date.now() + 600000).toISOString(),
}

function setup(t, changes = {}) {
  const root = mkdtempSync(join(tmpdir(), 'qian-pilot-test-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const approval = join(root, 'approval.json')
  const output = join(root, 'capture')
  const args = ['--approval', approval, '--output-dir', output, '--execute', 'true']
  writeFileSync(approval, JSON.stringify({ ...plan, ...changes }), { mode: 0o600 })
  return { approval, output, args }
}

function safeOnly(t) {
  const readIdentity = t.mock.fn(() => { throw new Error('Unexpected identity read') })
  const fetchImpl = t.mock.fn(() => { throw new Error('Unexpected HTTP request') })
  t.after(() => {
    assert.equal(readIdentity.mock.callCount(), 0)
    assert.equal(fetchImpl.mock.callCount(), 0)
  })
  return { readIdentity, fetchImpl }
}

test('piped scripts can import the pilot and scorer without starting either CLI', () => {
  const input = ['./qian-model-pilot.mjs', './qian-nlu-eval.mjs']
    .map(name => 'import ' + JSON.stringify(new URL(name, import.meta.url).href)).join('\n')
  const child = spawnSync(process.execPath, ['--input-type=module', '-'], { input, encoding: 'utf8', timeout: 15000 })
  assert.equal(child.status, 0, child.stderr)
  assert.equal(child.stdout, '')
})

test('offline plan is the default and shows just the pinned question digest and limits', async t => {
  const io = safeOnly(t)
  const { approval } = setup(t)
  const basic = await runPilot([], io)
  assert.equal(basic.attempted, 0)
  assert.equal(basic.mode, 'OFFLINE_PLAN')
  assert.equal(basic.questionSetSha256, plan.questionSetSha256)
  assert.equal(basic.maxQuestions, 200)
  const selected = await runPilot(['--approval', approval], io)
  assert.deepEqual(selected, { ...basic, maxQuestions: 1 })
  assert(!existsSync(approval + '.used'))
})

test('only named purchase sets select their respective pinned 60-question offline plans', async t => {
  const io = safeOnly(t)
  const basic = await runPilot([], io)
  const selected = await runPilot(holdoutArgs, io)
  assert.notEqual(holdoutDigest, plan.questionSetSha256)
  assert.deepEqual(selected, { ...basic, questionSetSha256: holdoutDigest, maxQuestions: 60 })
  assert.notEqual(validationDigest, holdoutDigest)
  assert.deepEqual(await runPilot(validationArgs, io), { ...basic, questionSetSha256: validationDigest, maxQuestions: 60 })
  const { approval } = setup(t, { questionSetSha256: holdoutDigest, maxQuestions: 60 })
  assert.deepEqual(await runPilot([...holdoutArgs, '--approval', approval], io), selected)
  assert(!existsSync(approval + '.used'))
  for (const args of [
    ['--set'], ['--set', 'HOLDOUT'], ['--set', 'holdout '], ['--set', 'benchmark'], ['--set', 'both'],
    ['--set', 'blind'], ['--set', 'VALIDATION'], [...holdoutArgs, ...validationArgs], [...validationArgs, ...validationArgs],
    ['--set', './fixtures/qian-nlu-purchase-holdout.json'], [...holdoutArgs, ...holdoutArgs],
  ]) assert.deepEqual((await runPilot(args, io)).codes, ['INVALID_ARGUMENTS'])
})

test('approval is specific to one set and cannot exceed the chosen question budget', async t => {
  const io = safeOnly(t)
  for (const [selection, changes] of [
    [holdoutArgs, {}],
    [[], { questionSetSha256: holdoutDigest }],
    [holdoutArgs, { questionSetSha256: holdoutDigest, maxQuestions: 61 }],
    [holdoutArgs, { questionSetSha256: holdoutDigest, scope: 'production' }],
    [validationArgs, { questionSetSha256: holdoutDigest }],
    [holdoutArgs, { questionSetSha256: validationDigest }],
    [validationArgs, { questionSetSha256: validationDigest, maxQuestions: 61 }],
    [validationArgs, {}],
  ]) {
    const { approval, output, args } = setup(t, changes)
    assert.deepEqual((await runPilot([...selection, ...args], io)).codes, ['INVALID_APPROVAL'])
    assert(!existsSync(approval + '.used'))
    assert(!existsSync(output))
  }
  const { args, approval } = setup(t, { questionSetSha256: holdoutDigest })
  chmodSync(approval, 0o644)
  assert.deepEqual((await runPilot([...holdoutArgs, ...args], io)).codes, ['INVALID_APPROVAL'])
  assert(!existsSync(approval + '.used'))
})

for (const [selection, rows, digest] of [[holdoutArgs, holdout, holdoutDigest], [validationArgs, validation, validationDigest]]) {
  test(`a partial ${selection[1]} capture records only its own IDs and consumes one approval`, async t => {
    const { args, output, approval } = setup(t, { questionSetSha256: digest })
    const replies = [
      { success: true, data: { user: { id: plan.testUserId }, passwordChangeRequired: false, token: 'synthetic-session' } },
      { ok: true, data: { enabled: true, mode: 'inherit' } },
      { ok: true, data: { available: true, intent: 'clarify' } },
    ]
    const fetchImpl = t.mock.fn(() => Response.json(replies.shift()))
    const io = { fetchImpl, readIdentity: () => identity }
    const result = await runPilot([...selection, ...args], io)
    assert.equal(result.ok, true)
    assert.equal(result.complete, false)
    assert.equal(result.maxQuestions, 1)
    assert.equal(result.attempted, 1)
    assert.equal(result.observed, 1)
    assert.equal(result.questionSetSha256, digest)
    assert.equal(fetchImpl.mock.callCount(), 3)
    assert.deepEqual(JSON.parse(fetchImpl.mock.calls[2].arguments[1].body), { question: rows[0].question })
    const receipt = JSON.parse(readFileSync(approval + '.used', 'utf8'))
    assert.equal(receipt.questionSetSha256, digest)
    const file = join(output, 'responses.json')
    const capture = JSON.parse(readFileSync(file, 'utf8'))
    assert.equal(statSync(file).mode & 0o777, 0o600)
    assert.equal(capture.questionSetSha256, digest)
    assert.deepEqual(capture.responses.map(row => row.id), [rows[0].id])
    const partial = evaluate(rows, capture)
    assert.equal(partial.ok, false)
    assert.equal(partial.counts.responses.missing, 59)
    assert.deepEqual(evaluate(cases, capture).codes, ['QUESTION_SET_MISMATCH'])
    assert.deepEqual((await runPilot([...selection, ...args], io)).codes, ['APPROVAL_ALREADY_USED'])
    assert.deepEqual((await runPilot(args, io)).codes, ['INVALID_APPROVAL'])
    assert.equal(fetchImpl.mock.callCount(), 3)
  })
}

test('only an explicit, single, exact execution request reaches login', async t => {
  const io = safeOnly(t)
  const { args, approval } = setup(t)
  for (const argv of [
    args.slice(0, -2), [...args.slice(0, -1), 'TRUE'], [...args.slice(0, -1), '1'], ['--execute', 'true'],
    [...args, '--approval', approval], [...args, '--cases', 'anything'], [...args, '--execute', 'true'],
  ]) assert.equal((await runPilot(argv, io)).ok, false)
  assert(!existsSync(approval + '.used'))
})

test('invalid scope, target, question set, budget and expiry fail before login', async t => {
  const io = safeOnly(t)
  for (const changes of [
    { scope: 'production' }, { maxQuestions: 0 }, { maxQuestions: 201 }, { maxQuestions: 1.1 },
    { intervalMs: 10 }, { intervalMs: null }, { intervalMs: 60001 },
    { testUserId: '' }, { sheetId: '../other' }, { origin: 'http://synthetic.invalid' },
    { origin: 'https://synthetic.invalid/path' }, { origin: 'https://synthetic.invalid/?query' },
    { questionSetSha256: 'not-approved' }, { expiresAt: 'invalid' }, { expiresAt: '2001-01-01T00:00:00Z' },
    { expiresAt: '2099-02-31T01:00:00Z' },
    { password: 'not allowed in the approval' },
  ]) {
    const { args, approval } = setup(t, changes)
    assert.deepEqual((await runPilot(args, io)).codes, ['INVALID_APPROVAL'])
    assert(!existsSync(approval + '.used'))
  }
  const { args, approval } = setup(t)
  chmodSync(approval, 0o644)
  assert.deepEqual((await runPilot(args, io)).codes, ['INVALID_APPROVAL'])
})

test('unsupported cancellation API does not consume a one-time approval or request identity', async t => {
  const { args, approval, output } = setup(t)
  const previous = Object.getOwnPropertyDescriptor(AbortSignal, 'any')
  if (previous) {
    Object.defineProperty(AbortSignal, 'any', { value: undefined })
    t.after(() => Object.defineProperty(AbortSignal, 'any', previous))
  }
  const result = await runPilot(args, { ...safeOnly(t), signal: new AbortController().signal })
  assert.deepEqual(result.codes, ['UNSUPPORTED_RUNTIME'])
  assert(!existsSync(approval + '.used'))
  assert(!existsSync(output))
})

test('missing identity and existing output do not spend the one-time approval', async t => {
  const { args, output, approval } = setup(t)
  const fetchImpl = t.mock.fn()
  const io = { fetchImpl, readIdentity: () => null }
  assert.deepEqual((await runPilot(args, io)).codes, ['TEST_IDENTITY_REQUIRED'])
  writeFileSync(output, 'protected')
  const result = await runPilot(args, { fetchImpl, readIdentity: () => identity })
  assert.deepEqual(result.codes, ['FRESH_OUTPUT_DIRECTORY_REQUIRED'])
  assert.equal(readFileSync(output, 'utf8'), 'protected')
  assert(!existsSync(approval + '.used'))
  assert.equal(fetchImpl.mock.callCount(), 0)
})

test('a failed login, different test identity, or mandatory password change stops before policy and cannot retry', async t => {
  for (const reply of [
    { success: false, message: 'private-value' },
    { success: true, data: { user: { id: 'other' }, passwordChangeRequired: false, token: 'private-value' } },
    { success: true, data: { user: { id: plan.testUserId }, passwordChangeRequired: true, token: 'private-value' } },
  ]) {
    const { args, approval, output } = setup(t)
    const fetchImpl = t.mock.fn(() => Response.json(reply))
    const io = { readIdentity: () => identity, fetchImpl }
    const result = await runPilot(args, io)
    assert.deepEqual(result, { ok: false, codes: ['TEST_LOGIN_FAILED'], attempted: 0 })
    assert(!readFileSync(approval + '.used', 'utf8').includes('private-value'))
    assert.deepEqual(readdirSync(output), [])
    const again = await runPilot(args.map(arg => arg === output ? output + '-new' : arg), io)
    assert.deepEqual(again.codes, ['APPROVAL_ALREADY_USED'])
    assert(!existsSync(output + '-new'))
    assert.equal(fetchImpl.mock.callCount(), 1)
    const [url, init] = fetchImpl.mock.calls[0].arguments
    assert.equal(url, plan.origin + '/api/auth/login')
    assert.equal(init.redirect, 'error')
    assert.deepEqual(JSON.parse(init.body), identity)
  }
})

test('CLI round-trip with a synthetic loopback service saves only a bounded observation, never a passing 200-case score', async t => {
  const calls = []
  const app = createServer(async (req, res) => {
    let body = ''
    for await (const chunk of req) body += chunk
    calls.push([req.method, req.url, body && JSON.parse(body), req.headers.authorization])
    const replies = [
      { success: true, data: { user: { id: plan.testUserId }, passwordChangeRequired: false, token: 'synthetic-session' } },
      { ok: true, data: { enabled: true, mode: 'inherit' } },
      { ok: true, data: { available: true, intent: 'clarify', raw: 'private-message' } },
    ]
    res.setHeader('Content-Type', 'application/json')
    res.end(JSON.stringify(replies[calls.length - 1] ?? { ok: false }))
  })
  app.listen(0, '127.0.0.1')
  await once(app, 'listening')
  t.after(() => { app.closeAllConnections(); app.close() })
  const origin = 'http://127.0.0.1:' + app.address().port
  const { args, output, approval } = setup(t, { origin })
  const child = spawn(process.execPath, [entry, ...args], { env: {}, timeout: 15000 })
  let stdout = ''
  let stderr = ''
  child.stdout.on('data', chunk => { stdout += chunk })
  child.stderr.on('data', chunk => { stderr += chunk })
  child.stdin.end(JSON.stringify(identity))
  const [exit] = await once(child, 'close')
  assert.equal(exit, 0)
  assert.equal(stderr, '')
  assert.equal(JSON.parse(stdout).complete, false)
  assert.equal(JSON.parse(stdout).observed, 1)
  const policy = '/api/multitable/sheets/synthetic-test/business-assistant'
  assert.deepEqual(calls, [
    ['POST', '/api/auth/login', identity, undefined],
    ['GET', policy, '', 'Bearer synthetic-session'],
    ['POST', policy + '/stock-preparation-interpret', { question: cases[0].question }, 'Bearer synthetic-session'],
  ])
  assert.deepEqual(readdirSync(output), ['responses.json'])
  const file = join(output, 'responses.json')
  const text = readFileSync(file, 'utf8')
  const capture = JSON.parse(text)
  assert.equal(statSync(file).mode & 0o777, 0o600)
  assert.equal(capture.questionSetSha256, plan.questionSetSha256)
  assert.equal(capture.responses.length, 1)
  assert.equal(capture.responses[0].intent, 'clarify')
  const report = evaluate(cases, capture)
  assert.equal(report.ok, false)
  assert.equal(report.counts.responses.missing, 199)
  assert.equal(report.execution.verification, 'UNVERIFIED_CAPTURE')
  const evidence = stdout + text + readFileSync(approval + '.used', 'utf8')
  for (const hidden of [identity.identifier, identity.password, plan.testUserId, plan.sheetId, origin,
    approval, output, cases[0].question, 'synthetic-session', 'private-message']) assert(!evidence.includes(hidden))
})

test('capture digest binds question order and wording while preserving legacy offline captures', () => {
  const responses = []
  const capture = { execution: 'synthetic', responses, questionSetSha256: plan.questionSetSha256 }
  assert.deepEqual(evaluate([...cases].reverse(), capture).codes, ['QUESTION_SET_MISMATCH'])
  assert.deepEqual(evaluate([{ ...cases[0], question: 'changed' }, ...cases.slice(1)], capture).codes, ['QUESTION_SET_MISMATCH'])
  assert.equal(evaluate(cases, { responses }).counts.responses.missing, 200)
  assert.equal(evaluate(cases, capture).counts.responses.missing, 200)
})

test('transfer binds a separate 100-question synthetic set with unique IDs and questions', async t => {
  const rows = JSON.parse(readFileSync(new URL('./fixtures/qian-p33-transfer.json', import.meta.url)))
  const digest = questionSetSha256(rows)
  const offline = await runPilot(['--set', 'transfer'], safeOnly(t))
  assert.equal(offline.questionSetSha256, digest)
  assert.equal(offline.maxQuestions, 100)
  assert.equal(offline.attempted, 0)
  const normalize = q => q.toLowerCase().normalize('NFKC').replace(/[\s\p{P}]/gu, '')
  const previous = new Set([...cases, ...holdout, ...validation].map(r => normalize(r.question)))
  const responses = rows.map(({ id, question, expectedIntent }, i) => {
    assert.equal(id, 'trial-' + String(i + 1).padStart(3, '0'))
    assert(!previous.has(normalize(question)))
    previous.add(normalize(question))
    return { id, intent: expectedIntent, latencyMs: 1, available: true }
  })
  const capture = { execution: 'synthetic', questionSetSha256: digest, responses }
  assert.equal(evaluate(rows, capture).ok, true)
  assert.equal(evaluate(rows, { ...capture, questionSetSha256: validationDigest }).ok, false)
  assert.equal(evaluate(rows, { ...capture, responses: responses.slice(1) }).ok, false)
})

test('an approved segment pins its first question, keeps the full digest and cannot be replayed', async t => {
  const rows = JSON.parse(readFileSync(new URL('./fixtures/qian-p33-transfer.json', import.meta.url)))
  const digest = questionSetSha256(rows)
  const { args, approval, output } = setup(t, { questionSetSha256: digest, startQuestion: 46 })
  const replies = [
    { success: true, data: { user: { id: plan.testUserId }, passwordChangeRequired: false, token: 'synthetic-session' } },
    { ok: true, data: { enabled: true, mode: 'inherit' } },
    { ok: true, data: { available: true, intent: 'clarify' } },
  ]
  const fetchImpl = t.mock.fn(() => Response.json(replies.shift()))
  const io = { fetchImpl, readIdentity: () => identity }
  const command = ['--set', 'transfer', ...args]
  const result = await runPilot(command, io)
  assert(result.ok && !result.complete)
  assert.equal(result.startQuestion, 46)
  assert.equal(JSON.parse(readFileSync(approval + '.used', 'utf8')).startQuestion, 46)
  assert.deepEqual(JSON.parse(fetchImpl.mock.calls[2].arguments[1].body), { question: rows[45].question })
  const capture = JSON.parse(readFileSync(join(output, 'responses.json'), 'utf8'))
  assert.equal(capture.questionSetSha256, digest)
  assert.deepEqual(capture.responses.map(row => row.id), ['trial-046'])
  assert.deepEqual((await runPilot(command, io)).codes, ['APPROVAL_ALREADY_USED'])
  assert.equal(fetchImpl.mock.callCount(), 3)
})

test('segment outside the selected set fails before sign-in or claiming approval', async t => {
  const fetchImpl = t.mock.fn()
  for (const startQuestion of [null, 0, -1, '2', 1.1, 200, 201]) {
    const { args, approval } = setup(t, { startQuestion, maxQuestions: 2 })
    const result = await runPilot(args, { fetchImpl, readIdentity: () => identity })
    assert.deepEqual(result.codes, ['INVALID_APPROVAL'])
    assert(!existsSync(approval + '.used'))
  }
  assert.equal(fetchImpl.mock.callCount(), 0)
})

test('fresh36 pins new questions including context and filter expectations', async t => {
  const load = name => JSON.parse(readFileSync(new URL('./fixtures/' + name + '.json', import.meta.url)))
  const rows = load('qian-p36-fresh')
  const offline = await runPilot(['--set', 'fresh36'], safeOnly(t))
  assert.equal(offline.questionSetSha256, questionSetSha256(rows))
  assert.equal(offline.maxQuestions, 100)
  const normalize = text => text.normalize('NFKC').toLowerCase().replace(/[\s\p{P}]/gu, '')
  const previous = new Set([...cases, ...holdout, ...validation, ...load('qian-p33-transfer')].map(row => normalize(row.question)))
  assert.equal(rows.filter(row => row.board).length, 30)
  assert.equal(rows.filter(row => row.turn).length, 10)
  assert.equal(rows.filter(row => row.expectedIntent !== 'clarify').length, 60)
  for (const [i, row] of rows.entries()) {
    assert.equal(row.id, 'trial-' + String(i + 1).padStart(3, '0'))
    assert(!previous.has(normalize(row.question)))
    previous.add(normalize(row.question))
    if (row.board) assert.equal(row.expectedIntent, 'clarify')
  }
})
