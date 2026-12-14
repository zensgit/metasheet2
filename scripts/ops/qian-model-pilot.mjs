import { closeSync, constants, existsSync, fstatSync, mkdirSync, openSync, readFileSync, realpathSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { parseArgs } from 'node:util'
import { isMainModule, questionSetSha256, validationQuestionDigest } from './qian-assistant-model-eval.mjs'
import { captureCases, validTarget } from './qian-model-capture.mjs'

// Only the reviewed synthetic inputs may leave this tool. No input path for
// alternative questions, no expected labels in requests, no provider settings.
const benchmark = {
  fixture: './fixtures/qian-assistant-model-cases.json', size: 200,
  digest: '5cdabbfd2205ba52cda9832f659e98d5446bdcef0900aee49a557da3950b44da',
}
const holdout = {
  fixture: './fixtures/qian-nlu-purchase-holdout.json', size: 60,
  digest: '09cf65e2726796faa1077b844b5e6080399f54197ab499513c1b689384dabbd5',
}
const validation = {
  fixture: './fixtures/qian-nlu-purchase-validation.json', size: 60,
  digest: validationQuestionDigest,
}
const fresh = {
  fixture: './fixtures/qian-p36-fresh.json', size: 100,
  digest: '9ced6242e5dc08ba0b68124f1204e6df61ca0daa23eb0c1a6dc0669f9ce7695a',
}
const transfer = {
  fixture: './fixtures/qian-p33-transfer.json', size: 100,
  digest: 'e505b4dc3992d7ed8dc6f0133ec4cd035eae020c524a5693a789b7caf03bb75b',
}
const scope = 'qian-synthetic-only'
const defaultIntervalMs = 2100 // Below the default 30 requests per minute.
const error = code => ({ ok: false, codes: [code], attempted: 0 })

function readApproval(path, selected) {
  const canonical = realpathSync(path)
  const file = openSync(canonical, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const stat = fstatSync(file)
    if (!stat.isFile() || stat.size > 8192 || stat.nlink !== 1 || (stat.mode & 0o077)
      || stat.uid !== process.getuid()) throw new Error('PRIVATE_APPROVAL_REQUIRED')
    const plan = JSON.parse(readFileSync(file, 'utf8'))
    const keys = ['scope', 'origin', 'sheetId', 'testUserId', 'maxQuestions', 'questionSetSha256', 'expiresAt', 'intervalMs', 'startQuestion']
    if (!plan || Object.keys(plan).some(key => !keys.includes(key))
      || plan.scope !== scope || plan.questionSetSha256 !== selected.digest
      || !validTarget(plan.origin, plan.sheetId)
      || typeof plan.testUserId !== 'string' || !plan.testUserId.trim()
      || !Number.isInteger(plan.maxQuestions) || plan.maxQuestions < 1 || plan.maxQuestions > selected.size
      || typeof plan.expiresAt !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/.test(plan.expiresAt)
      || new Date(plan.expiresAt).toISOString() !== plan.expiresAt.replace(/(T\d\d:\d\d:\d\d)Z$/, '$1.000Z')
      || !(Date.parse(plan.expiresAt) > Date.now())) throw new Error('INVALID_APPROVAL')
    // A disjoint segment requires its own one-use approval and destination.
    const startQuestion = plan.startQuestion === undefined ? 1 : plan.startQuestion
    if (!Number.isSafeInteger(startQuestion) || startQuestion < 1
      || startQuestion - 1 + plan.maxQuestions > selected.size) throw new Error('INVALID_RANGE')
    const intervalMs = plan.intervalMs === undefined ? defaultIntervalMs : plan.intervalMs
    if (!Number.isInteger(intervalMs) || intervalMs < defaultIntervalMs || intervalMs > 60000) throw new Error('INVALID_INTERVAL')
    return { ...plan, startQuestion, intervalMs, expiresAt: Date.parse(plan.expiresAt), receipt: canonical + '.used' }
  } finally {
    closeSync(file)
  }
}

// Sign in through the normal MetaSheet test-account flow once. Never import an
// existing browser session or persist authentication material in pilot outputs.
async function signIn(plan, identity, fetchImpl, signal) {
  const timeout = AbortSignal.timeout(30000)
  const response = await fetchImpl(plan.origin + '/api/auth/login', {
    method: 'POST', redirect: 'error', cache: 'no-store', signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ identifier: identity.identifier, password: identity.password }),
  })
  if (response.status !== 200) return
  const reply = await response.json()
  const data = reply?.data
  if (reply?.success === true && data?.passwordChangeRequired === false
    && data.user?.id != null && String(data.user.id) === plan.testUserId
    && typeof data.token === 'string' && data.token.trim()) return data.token
}

function checkpoint(dir, responses, digest) {
  const partial = join(dir, '.observations.tmp')
  const capture = { execution: 'governed_http', questionSetSha256: digest, responses }
  writeFileSync(partial, JSON.stringify(capture) + '\n', { mode: 0o600, flag: 'wx' })
  renameSync(partial, join(dir, 'responses.json'))
}

function readTestIdentity() {
  if (process.stdin.isTTY) throw new Error('TEST_IDENTITY_REQUIRED')
  return JSON.parse(readFileSync(0, 'utf8'))
}

export async function runPilot(args, { fetchImpl = fetch, readIdentity = readTestIdentity, signal } = {}) {
  let input
  let selected = benchmark
  try {
    const option = { type: 'string', multiple: true }
    const { values } = parseArgs({ args, options: { set: option, approval: option, execute: option, 'output-dir': option } })
    if (Object.values(values).some(entries => entries.length !== 1 || !entries[0].trim())) return error('INVALID_ARGUMENTS')
    if (values.set) {
      if (values.set[0] === 'holdout') selected = holdout
      else if (values.set[0] === 'fresh36') selected = fresh
      else if (values.set[0] === 'transfer') selected = transfer
      else if (values.set[0] === 'validation') selected = validation
      else return error('INVALID_ARGUMENTS')
    }
    input = { execute: values.execute?.[0], approval: values.approval?.[0], output: values['output-dir']?.[0] }
    if (input.execute !== undefined && input.execute !== 'true') return error('INVALID_ARGUMENTS')
    if (input.execute && (!input.approval || !input.output)) return error('APPROVAL_AND_OUTPUT_REQUIRED')
    if (!input.execute && input.output) return error('EXECUTION_REQUIRED')
  } catch {
    return error('INVALID_ARGUMENTS')
  }

  let cases
  try {
    const fixture = new URL(selected.fixture, import.meta.url)
    const rows = JSON.parse(readFileSync(fixture, 'utf8'))
    if (rows.length !== selected.size || questionSetSha256(rows) !== selected.digest) return error('QUESTION_SET_MISMATCH')
    cases = rows.map(({ id, question }) => ({ id, question }))
  } catch {
    return error('INVALID_FIXTURE')
  }
  let plan
  try {
    if (input.approval) plan = readApproval(input.approval, selected)
  } catch {
    return error('INVALID_APPROVAL')
  }
  const summary = {
    ...(plan?.startQuestion > 1 ? { startQuestion: plan.startQuestion } : {}),
    scope, questionSetSha256: selected.digest, maxQuestions: plan?.maxQuestions ?? cases.length,
    intervalMs: plan?.intervalMs ?? defaultIntervalMs, enterpriseAcceptance: 'OWNER_CONFIRMATION_REQUIRED',
  }
  if (plan && existsSync(plan.receipt)) return error('APPROVAL_ALREADY_USED')
  if (!input.execute) return { ok: true, mode: 'OFFLINE_PLAN', attempted: 0, complete: false, ...summary }
  if (signal && typeof AbortSignal.any !== 'function') return error('UNSUPPORTED_RUNTIME')

  let identity
  try {
    identity = readIdentity()
    if (typeof identity?.identifier !== 'string' || !identity.identifier.trim()
      || typeof identity.password !== 'string' || !identity.password) return error('TEST_IDENTITY_REQUIRED')
  } catch {
    return error('TEST_IDENTITY_REQUIRED')
  }
  if (signal?.aborted || plan.expiresAt <= Date.now()) return error('APPROVAL_INACTIVE')
  try {
    // Reserve a new destination first. A bad destination cannot consume the approval.
    mkdirSync(input.output, { mode: 0o700 })
  } catch {
    return error('FRESH_OUTPUT_DIRECTORY_REQUIRED')
  }
  try {
    // Claim exactly once, before any HTTP request. A timeout or interrupted
    // invocation cannot safely be retried on the same approval.
    writeFileSync(plan.receipt, JSON.stringify(summary) + '\n', { mode: 0o600, flag: 'wx' })
  } catch {
    return error('APPROVAL_CLAIM_FAILED')
  }
  let accessToken
  try {
    accessToken = await signIn(plan, identity, fetchImpl, signal)
  } catch {
    return error(signal?.aborted ? 'CANCELLED' : 'TEST_LOGIN_FAILED')
  }
  if (!accessToken) return error('TEST_LOGIN_FAILED')
  const result = await captureCases({
    cases: cases.slice(plan.startQuestion - 1, plan.startQuestion - 1 + plan.maxQuestions), origin: plan.origin, sheetId: plan.sheetId, accessToken,
    expiresAt: plan.expiresAt, intervalMs: plan.intervalMs, fetchImpl, signal,
    onObservation: rows => checkpoint(input.output, rows, selected.digest),
  })
  return {
    ...summary, mode: 'CAPTURE_ONLY', ok: result.ok, codes: result.codes,
    attempted: result.attempted, observed: result.responses.length,
    complete: result.ok && result.responses.length === cases.length,
  }
}

if (isMainModule(import.meta.url)) {
  const controller = new AbortController()
  process.once('SIGINT', () => controller.abort())
  process.once('SIGTERM', () => controller.abort())
  const summary = await runPilot(process.argv.slice(2), { signal: controller.signal })
    .catch(() => ({ ok: false, codes: ['PILOT_FAILED'] }))
  process.stdout.write(JSON.stringify(summary, null, 2) + '\n')
  process.exitCode = summary.ok ? 0 : 1
}
