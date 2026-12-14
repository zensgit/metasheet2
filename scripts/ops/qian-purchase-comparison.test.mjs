import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { chmodSync, linkSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { comparePurchase } from './qian-purchase-comparison.mjs'

const script = fileURLToPath(new URL('./qian-purchase-comparison.mjs', import.meta.url))
const sample = JSON.parse(readFileSync(new URL('./fixtures/qian-purchase-comparison.json', import.meta.url), 'utf8'))
const comparison = {
  ok: true,
  counts: { candidates: 5, manual: 3, qian: 3, both: 2, manualOnly: 1, qianOnly: 1 },
  elapsedMs: { manual: 42000, qian: 16000, manualMinusQian: 26000 },
}

function run(args, expected) {
  const child = spawnSync(process.execPath, [script, ...args], { encoding: 'utf8', env: {}, timeout: 5000 })
  assert.ifError(child.error)
  assert.equal(child.status, expected.ok ? 0 : 1)
  assert.equal(child.stderr, '')
  assert.deepEqual(JSON.parse(child.stdout), expected)
}

test('equal totals with different positions are comparable, with no identifiers in the result', () => {
  const input = structuredClone(sample)
  assert.deepEqual(comparePurchase(input), comparison)
  assert.deepEqual(input, sample)
  run(['--example'], comparison)
})

test('position aliases are case-sensitive, ordering is irrelevant and differences are directional', () => {
  const { manual, qian } = structuredClone(sample)
  manual.candidateKeys = ['row-A', 'row-a', 'row-B']
  qian.candidateKeys = [...manual.candidateKeys].reverse()
  manual.resultKeys = ['row-A', 'row-B']
  qian.resultKeys = ['row-a']
  const input = { version: 1, manual, qian }
  assert.deepEqual(comparePurchase(input).counts,
    { candidates: 3, manual: 2, qian: 1, both: 0, manualOnly: 2, qianOnly: 1 })
  const reverse = comparePurchase({ version: 1, manual: qian, qian: manual })
  assert.deepEqual(reverse.counts, { candidates: 3, manual: 1, qian: 2, both: 0, manualOnly: 1, qianOnly: 2 })
  assert.equal(reverse.elapsedMs.manualMinusQian, -26000)
  qian.resultKeys = [...manual.resultKeys].reverse()
  qian.elapsedMs = manual.elapsedMs
  assert.equal(comparePurchase(input).counts.both, 2)
  assert.equal(comparePurchase(input).elapsedMs.manualMinusQian, 0)
})

test('an empty result or an empty candidate window is valid on matching declarations', () => {
  const input = structuredClone(sample)
  for (const side of [input.manual, input.qian]) {
    side.scope.intent = 'unfinished_purchases'
    side.resultKeys = []
  }
  assert.deepEqual(comparePurchase(input).counts,
    { candidates: 5, manual: 0, qian: 0, both: 0, manualOnly: 0, qianOnly: 0 })
  input.manual.candidateKeys = []
  input.qian.candidateKeys = []
  assert.deepEqual(comparePurchase(input).counts,
    { candidates: 0, manual: 0, qian: 0, both: 0, manualOnly: 0, qianOnly: 0 })
})

test('every scope field and the full set of visible candidates must independently match', () => {
  for (const [key, value] of Object.entries(sample.manual.scope)) {
    const input = structuredClone(sample)
    input.manual.scope[key] = key === 'intent' ? 'unfinished_purchases'
      : key === 'windowLimit' ? 199 : key === 'windowOffset' ? 1 : value + '-different'
    assert.deepEqual(comparePurchase(input), { ok: false, code: 'SCOPE_MISMATCH' }, key)
    delete input.manual.scope[key]
    assert.deepEqual(comparePurchase(input), { ok: false, code: 'INVALID_SCOPE' }, key)
  }
  for (const replacement of [[], ['different-unselected']]) {
    const input = structuredClone(sample)
    input.qian.candidateKeys.splice(-1, 1, ...replacement)
    assert.deepEqual(comparePurchase(input), { ok: false, code: 'CANDIDATE_SET_MISMATCH' })
  }
})

test('both sides reject duplicates, out-of-window results, malformed keys, windows and durations', () => {
  for (const side of ['manual', 'qian']) {
    const check = (change, code) => {
      const input = structuredClone(sample)
      change(input[side])
      assert.deepEqual(comparePurchase(input), { ok: false, code })
    }
    check(row => row.candidateKeys.push(row.candidateKeys[0]), 'DUPLICATE_CANDIDATE_KEY')
    check(row => row.resultKeys.push(row.resultKeys[0]), 'DUPLICATE_RESULT_KEY')
    check(row => row.resultKeys.push('other-position'), 'RESULT_OUTSIDE_CANDIDATES')
    check(row => { row.scope.windowLimit = 4 }, 'INVALID_RECORD_LIST')
    check(row => { row.scope.windowLimit = 201 }, 'INVALID_WINDOW')
    check(row => { row.scope.windowOffset = -1 }, 'INVALID_WINDOW')
    check(row => { row.scope.windowOffset = Number.MAX_SAFE_INTEGER }, 'INVALID_WINDOW')
    check(row => { row.scope.intent = 'other' }, 'INVALID_SCOPE')
    check(row => { row.candidateKeys = {} }, 'INVALID_RECORD_LIST')
    for (const value of [null, 0, false, '', ' x', 'x\n', '../record', 'a'.repeat(129), { id: 'x' }]) {
      check(row => { row.scope.userKey = value }, 'INVALID_SCOPE')
      check(row => row.candidateKeys.push(value), 'INVALID_RECORD_KEY')
      check(row => row.resultKeys.push(value), 'INVALID_RECORD_KEY')
    }
    for (const value of [0, -1, 1.5, '100', false, null, undefined, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1]) {
      check(row => { row.elapsedMs = value }, 'INVALID_ELAPSED_MS')
    }
  }
})

test('closed input schema excludes free text and unknown data even when identical on both sides', () => {
  for (const value of [null, [], {}, { ...sample, version: 2 }, { ...sample, extra: 'sentinel' }]) {
    assert.deepEqual(comparePurchase(value), { ok: false, code: 'INVALID_COMPARISON' })
  }
  const input = structuredClone(sample)
  for (const side of [input.manual, input.qian]) side.note = 'sentinel'
  assert.deepEqual(comparePurchase(input), { ok: false, code: 'INVALID_OBSERVATION' })
})

test('CLI reads a private file without modifying it and refuses public, linked or oversized inputs', t => {
  const directory = mkdtempSync(join(tmpdir(), 'qian-synthetic-'))
  t.after(() => rmSync(directory, { recursive: true, force: true }))
  const path = join(directory, 'sentinel-private.json')
  const json = JSON.stringify(sample).replaceAll('demo-', 'sentinel-')
  writeFileSync(path, json, { mode: 0o600 })
  run(['--input', path], comparison)
  chmodSync(path, 0o400)
  run(['--input', path], comparison)
  assert.equal(readFileSync(path, 'utf8'), json)
  const symbolic = join(directory, 'sentinel-link')
  symlinkSync(path, symbolic)
  run(['--input', symbolic], { ok: false, code: 'INPUT_READ_FAILED' })
  const unsafe = { ok: false, code: 'UNSAFE_INPUT_FILE' }
  chmodSync(path, 0o644)
  run(['--input', path], unsafe)
  chmodSync(path, 0o600)
  writeFileSync(path, Buffer.alloc(1024 * 1024 + 1))
  run(['--input', path], unsafe)
  writeFileSync(path, json)
  linkSync(path, join(directory, 'sentinel-hardlink'))
  run(['--input', path], unsafe)
  run(['--input', directory], unsafe)
})

test('CLI rejects malformed JSON, invalid observations and argument errors with fixed codes only', t => {
  const directory = mkdtempSync(join(tmpdir(), 'qian-synthetic-'))
  t.after(() => rmSync(directory, { recursive: true, force: true }))
  const path = join(directory, 'sentinel-private.json')
  for (const args of [[], ['--input'], ['--example', path], ['--input', path, '--example']]) {
    run(args, { ok: false, code: 'INVALID_ARGUMENTS' })
  }
  run(['--input', path], { ok: false, code: 'INPUT_READ_FAILED' })
  writeFileSync(path, '{"sentinel-sensitive-value":', { mode: 0o600 })
  run(['--input', path], { ok: false, code: 'INVALID_INPUT_JSON' })
  const input = structuredClone(sample)
  input.manual.resultKeys.push('sentinel-outside')
  writeFileSync(path, JSON.stringify(input))
  run(['--input', path], { ok: false, code: 'RESULT_OUTSIDE_CANDIDATES' })
})

test('worksheet bundles the same comparison function and example without loading external assets', () => {
  const render = fileURLToPath(new URL('./render-qian-purchase-worksheet.mjs', import.meta.url))
  const child = spawnSync(process.execPath, [render], { encoding: 'utf8', env: {}, timeout: 5000 })
  assert.ifError(child.error)
  assert.equal(child.status, 0)
  assert.equal(child.stderr, '')
  assert.match(child.stdout, /connect-src 'none'/)
  assert.doesNotMatch(child.stdout, /__CORE__|__SAMPLE__|<script[^>]+src=|<link\b/i)
  const module = child.stdout.match(/<script type="module">([\s\S]*?)<\/script>/)?.[1]
  assert.ok(module?.includes(comparePurchase.toString()))
  assert.ok(module.includes(JSON.stringify(sample)))
  const syntax = spawnSync(process.execPath, ['--input-type=module', '--check'], { input: module, env: {}, timeout: 5000 })
  assert.ifError(syntax.error)
  assert.equal(syntax.status, 0)
})
