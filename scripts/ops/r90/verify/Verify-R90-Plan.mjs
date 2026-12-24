import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'

const ledgerDigest = '__R90_MIGRATIONS_SHA256__'
const baselineCommit = '__R90_BASELINE_COMMIT__'
const targetCommit = '__R90_TARGET_COMMIT__'
const baselineCount = 539
const targetCount = 551

function parse(bytes) {
  return JSON.parse(bytes.toString('utf8').replace(/^\uFEFF/, ''))
}

function hash(data) {
  return createHash('sha256').update(data).digest('hex')
}

function checkPlan(plan, before, after, pending) {
  assert.equal(plan.version, 1)
  assert.equal(plan.direction, 'up')
  assert.match(plan.target, /^[0-9a-f]{64}$/)
  assert.deepEqual(plan.migrations, pending)
  const fingerprint = names => hash(JSON.stringify([plan.target, [...names].sort()]))
  assert.equal(plan.before, fingerprint(before))
  assert.equal(plan.after, fingerprint(after))
}

try {
  const [file, mode, previousFile] = process.argv.slice(2)
  assert.ok(mode === 'preflight' || mode === 'recheck')
  assert.equal(process.argv.length, mode === 'preflight' ? 4 : 5)

  const bytes = readFileSync(new URL('./R90-migrations.json', import.meta.url))
  assert.equal(hash(bytes), ledgerDigest)
  const ledger = parse(bytes)
  assert.match(baselineCommit, /^[0-9a-f]{40}$/)
  assert.match(targetCommit, /^[0-9a-f]{40}$/)
  assert.notEqual(baselineCommit, targetCommit)
  assert.equal(ledger.baselineCommit, baselineCommit)
  assert.equal(ledger.gitCommit, targetCommit)
  const all = ledger.freshMigrations
  const delta = ledger.upgradeMigrations
  assert.ok(Array.isArray(all) && all.every(name => typeof name === 'string' && name.length > 0))
  assert.equal(all.length, targetCount)
  assert.equal(new Set(all).size, targetCount)
  const base = all.slice(0, baselineCount)
  assert.deepEqual(delta, all.slice(baselineCount))

  const plan = parse(readFileSync(file))
  if (mode === 'preflight') {
    checkPlan(plan, base, all, delta)
    console.log('R90 PLAN OK   539 -> 551   12 pending')
  } else {
    const original = parse(readFileSync(previousFile))
    checkPlan(original, base, all, delta)
    checkPlan(plan, all, all, [])
    assert.equal(original.target, plan.target)
    assert.equal(original.after, plan.before)
    console.log('R90 RECHECK OK   551 -> 551   0 pending   same target')
  }
} catch {
  console.error('R90 PLAN REJECTED. Check the package, migration order, ledger and database identity.')
  process.exitCode = 1
}
