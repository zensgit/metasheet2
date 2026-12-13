import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { beforeEach, test } from 'node:test'
import { setImmediate } from 'node:timers/promises'
import { captureCases } from './qian-model-capture.mjs'

const cases = JSON.parse(readFileSync(new URL('./fixtures/qian-assistant-model-cases.json', import.meta.url), 'utf8'))
const holdout = JSON.parse(readFileSync(new URL('./fixtures/qian-nlu-purchase-holdout.json', import.meta.url), 'utf8'))
const validation = JSON.parse(readFileSync(new URL('./fixtures/qian-nlu-purchase-validation.json', import.meta.url), 'utf8'))
const origin = 'https://pilot.invalid'
const sheetId = 'sheet_test'
const accessToken = 'synthetic-test-only'
const policyUrl = origin + '/api/multitable/sheets/sheet_test/business-assistant'
const interpretUrl = policyUrl + '/stock-preparation-interpret'
const privateText = 'private upstream message ' + accessToken
const enabled = { enabled: true, mode: 'inherit', canManage: false }
// Fixed replies exercise capture, independently of the expected labels in the benchmark.
const answer = { available: true, intent: 'warehouse_status' }
const json = data => Response.json({ ok: true, data })
const failure = status => Response.json({ ok: false, error: { message: privateText } }, { status })

beforeEach(t => {
  const network = t.mock.method(globalThis, 'fetch', () => { throw new Error('Unexpected network request') })
  t.after(() => assert.equal(network.mock.callCount(), 0))
})

async function simulate(reply, options = {}) {
  const calls = []
  let active = 0
  let peak = 0
  async function fetchImpl(input, init) {
    const request = new Request(input, init)
    const index = calls.push(request) - 1
    peak = Math.max(peak, ++active)
    try {
      await setImmediate()
      return reply(index)
    } finally {
      active--
    }
  }
  const result = await captureCases({ cases, origin, sheetId, accessToken, intervalMs: 0, ...options, fetchImpl })
  assert.equal(peak, 1)
  assert.equal(active, 0)
  assert.equal(calls.length, result.attempted + 1)
  for (const [index, request] of calls.entries()) {
    assert.equal(request.method, index ? 'POST' : 'GET')
    assert.equal(request.url, index ? interpretUrl : policyUrl)
    assert.equal(request.redirect, 'error')
    assert.equal(request.cache, 'no-store')
    assert.equal(request.headers.get('authorization'), 'Bearer ' + accessToken)
    if (index === 0) {
      assert.equal(request.body, null)
    } else {
      assert.match(request.headers.get('content-type'), /^application\/json\b/)
      assert.deepEqual(await request.json(), { question: (options.cases ?? cases)[index - 1].question })
    }
  }
  assert.deepEqual(Object.keys(result).sort(), ['attempted', 'codes', 'ok', 'responses'])
  assert.doesNotMatch(JSON.stringify(result), /synthetic-test-only|pilot\.invalid|sheet_test|private upstream/)
  return result
}

function checkResponse(row, index, expected = answer) {
  const { latencyMs, ...data } = row
  assert(Number.isFinite(latencyMs) && latencyMs >= 0)
  assert.deepEqual(data, { id: cases[index].id, ...expected })
}

test('checks capabilities once then posts exactly the 200 benchmark questions in order', async () => {
  const result = await simulate(index => json(index === 0 ? enabled : {
    ...answer, id: 'qian-999', raw: privateText, latencyMs: -5,
  }))
  assert.equal(result.ok, true)
  assert.deepEqual(result.codes, [])
  assert.equal(result.attempted, 200)
  assert.equal(result.responses.length, 200)
  result.responses.forEach((row, index) => checkResponse(row, index))
})

for (const [prefix, rows] of [['probe', holdout], ['check', validation]]) {
  test(`captures the 60 ${prefix} questions in order under their own IDs`, async () => {
    const result = await simulate(index => json(index ? answer : enabled), { cases: rows })
    assert.equal(result.ok, true)
    assert.equal(result.attempted, 60)
    assert.deepEqual(result.responses.map(row => row.id), rows.map((_, i) => prefix + '-' + String(i + 1).padStart(3, '0')))
  })
}

for (const [name, reply, code] of [
  ['unauthorized', () => failure(401), 'SESSION_REQUIRED'],
  ['forbidden', () => failure(403), 'ACCESS_DENIED'],
  ['assistant disabled', () => json({ ...enabled, enabled: false }), 'POLICY_DISABLED'],
  ['sheet disabled', () => json({ ...enabled, mode: 'disabled' }), 'POLICY_DISABLED'],
  ['missing capabilities', () => json({}), 'POLICY_DISABLED'],
]) {
  test(`sends no questions when the capability check fails with ${name}`, async () => {
    const result = await simulate(reply)
    assert.deepEqual(result, { ok: false, codes: [code], attempted: 0, responses: [] })
  })
}

for (const [name, fail, code] of [
  ['401', () => failure(401), 'SESSION_REQUIRED'],
  ['403', () => failure(403), 'ACCESS_DENIED'],
  ['429', () => failure(429), 'LIMIT_REACHED'],
  ['503', () => failure(503), 'HTTP_ERROR'],
  ['network failure', () => { throw new Error(privateText) }, 'REQUEST_FAILED'],
  ['timeout', () => { throw new DOMException(privateText, 'TimeoutError') }, 'TIMEOUT'],
  ['invalid JSON', () => new Response(privateText), 'INVALID_RESPONSE'],
  ['failed envelope', () => Response.json({ ok: false, data: answer }), 'INVALID_RESPONSE'],
  ['unknown intent', () => json({ available: true, intent: privateText }), 'INVALID_RESPONSE'],
  ['non-boolean availability', () => json({ ...answer, available: 'true' }), 'INVALID_RESPONSE'],
  ['unavailable with a non-clarification intent', () => json({ ...answer, available: false }), 'INVALID_RESPONSE'],
]) {
  test(`stops on ${name} without retrying or discarding the previous observation`, async () => {
    const result = await simulate(index => index === 0 ? json(enabled) : index === 1 ? json(answer) : fail())
    assert.equal(result.ok, false)
    assert.equal(result.attempted, 2)
    assert.equal(result.responses.length, 1)
    checkResponse(result.responses[0], 0)
    assert.deepEqual(result.codes, [code])
  })
}

test('records the unavailable observation then stops, distinguishing it from an explicit clarification', async () => {
  const clarification = { available: true, intent: 'clarify' }
  const unavailable = { available: false, intent: 'clarify' }
  const saved = []
  const result = await simulate(index => json([enabled, clarification, unavailable][index]), {
    onObservation: rows => saved.push(structuredClone(rows)),
  })
  assert.equal(result.ok, false)
  assert.equal(result.attempted, 2)
  assert.equal(result.responses.length, 2)
  checkResponse(result.responses[0], 0, clarification)
  checkResponse(result.responses[1], 1, unavailable)
  assert.deepEqual(saved, [result.responses.slice(0, 1), result.responses])
  assert.deepEqual(result.codes, ['MODEL_UNAVAILABLE'])
})

test('does not send another question when saving a completed observation fails', async () => {
  const result = await simulate(index => json(index ? answer : enabled), {
    onObservation: async () => { throw new Error(privateText) },
  })
  assert.equal(result.ok, false)
  assert.deepEqual(result.codes, ['CAPTURE_WRITE_FAILED'])
  assert.equal(result.attempted, 1)
  assert.equal(result.responses.length, 1)
  checkResponse(result.responses[0], 0)
})

test('stops before the next question if cancelled during capture', async () => {
  const controller = new AbortController()
  const result = await simulate(index => json(index ? answer : enabled), {
    signal: controller.signal,
    onObservation: () => controller.abort(privateText),
  })
  assert.equal(result.ok, false)
  assert.deepEqual(result.codes, ['CANCELLED'])
  assert.equal(result.attempted, 1)
  assert.equal(result.responses.length, 1)
  checkResponse(result.responses[0], 0)
})

test('rechecks the deadline after checking capabilities and before sending the question', async t => {
  let now = 1
  t.mock.method(Date, 'now', () => now)
  const result = await simulate(() => {
    now = 2
    return json(enabled)
  }, { expiresAt: 2 })
  assert.deepEqual(result, { ok: false, codes: ['APPROVAL_EXPIRED'], attempted: 0, responses: [] })
})

test('rejects duplicate IDs and malformed or oversized batches before any requests', async t => {
  const fetchImpl = t.mock.fn(() => { throw new Error('Unexpected request') })
  for (const batch of [
    [], [cases[0], cases[0]], [...cases, { ...cases[0], id: 'qian-201' }],
    [cases[0], holdout[0]], [holdout[0], cases[0]], [...holdout, { ...holdout[0], id: 'probe-061' }],
    [validation[0], cases[0]], [cases[0], validation[0]], [validation[0], holdout[0]], [holdout[0], validation[0]],
    [...validation, { ...validation[0], id: 'check-061' }], [{ ...validation[0], id: 'check-000' }],
    [cases[0], { ...cases[1], id: privateText }],
    [cases[0], { ...cases[1], question: ' ' }],
    [cases[0], { ...cases[1], question: 'a'.repeat(241) }],
  ]) {
    const result = await captureCases({ cases: batch, origin, sheetId, accessToken, intervalMs: 0, fetchImpl })
    assert.deepEqual(result, { ok: false, codes: ['INVALID_QUESTIONS'], attempted: 0, responses: [] })
  }
  assert.equal(fetchImpl.mock.callCount(), 0)
})
