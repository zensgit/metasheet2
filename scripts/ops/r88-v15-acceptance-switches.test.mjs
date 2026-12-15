import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { keys, checkSwitches, consistentPm2Switches, switchVerdict } from './r88-v15-acceptance-switches.mjs'

const enabled = [keys[0], keys[3], keys[4], keys[5]]
const assignment = keys.map(key => key + '=' + (enabled.includes(key) ? 'true' : 'unset'))
function fixture(on = enabled) {
  return {
    switches: Object.fromEntries(keys.map(key => [key, on.includes(key) ? 'true' : null])),
    fileSwitches: Object.fromEntries(keys.map(key => [key, on.includes(key) ? ['true'] : []])),
    switchCaseVariants: {},
    fileCaseConflicts: [],
  }
}

function approved(t, lines = assignment) {
  const dir = mkdtempSync(join(tmpdir(), 'r88-acceptance-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const path = join(dir, 'approved switches.txt')
  writeFileSync(path, '\uFEFF' + lines.join('\r\n') + '\r\n')
  return ['--upgrade', path]
}

test('default requires all off and consistent, including explicit false', async () => {
  const off = fixture([])
  off.switches[keys[0]] = 'false'
  off.fileSwitches[keys[0]] = ['false']
  assert.equal(switchVerdict(await checkSwitches([], () => off)).level, 'PASS')
  assert.equal(switchVerdict(await checkSwitches([], () => fixture())).level, 'FAIL')
  off.fileSwitches[keys[0]] = []
  assert.equal(switchVerdict(await checkSwitches([], () => off)).level, 'FAIL')
})

test('upgrade uses the independent checklist, prints each switch once, and never mutates show', async t => {
  const input = fixture()
  const before = structuredClone(input)
  const result = await checkSwitches(approved(t), () => input)
  assert.equal(result.mode, 'upgrade')
  assert.match(result.digest, /^[a-f0-9]{64}$/u)
  const verdict = switchVerdict(result)
  assert.equal(verdict.level, 'PASS')
  for (const key of keys) assert.equal(verdict.text.split(key).length, 2)
  assert.deepEqual(input, before)
})

test('same number of enabled switches, different identities', async t => {
  const result = await checkSwitches(approved(t), () => fixture([keys[1], ...enabled.slice(1)]))
  assert.equal(switchVerdict(result).level, 'FAIL')
  assert.deepEqual(result.rows.filter(row => !row.ok).map(row => row.key), keys.slice(0, 2))
})

test('unset differs from explicit false even if both sources agree', async t => {
  const value = fixture()
  value.switches[keys[1]] = 'false'
  value.fileSwitches[keys[1]] = ['false']
  const explicit = assignment.map(line => line.replace(keys[1] + '=unset', keys[1] + '=false'))
  assert.equal(switchVerdict(await checkSwitches(approved(t), () => value)).level, 'FAIL')
  assert.equal(switchVerdict(await checkSwitches(approved(t, explicit), () => value)).level, 'PASS')
})

test('missing path, unknown flag, unreadable file or extra argument cannot select a fallback', async t => {
  const [, path] = approved(t)
  for (const args of [['--upgrade'], ['--other', path], ['--upgrade', path + '.missing'], ['--upgrade', path, path]]) {
    assert.equal(switchVerdict(await checkSwitches(args, () => fixture([]))).level, 'FAIL')
  }
})

for (const [name, lines] of Object.entries({
  incomplete: assignment.slice(1),
  duplicate: [...assignment, assignment[0]],
  unknown: [...assignment, 'EXTRA=false'],
  invalid: [...assignment.slice(1), keys[0] + '=TRUE'],
  casing: [...assignment.slice(1), assignment[0].toLowerCase()],
})) {
  test('invalid baseline: ' + name, async t => {
    const result = await checkSwitches(approved(t, lines), () => fixture())
    assert.ok(result.errors.includes('BASELINE_INVALID'))
    assert.equal(switchVerdict(result).level, 'FAIL')
  })
}

const key = keys[0]
for (const [name, change] of Object.entries({
  runtimeOnly: s => { s.switches[key] = 'false' },
  fileOnly: s => { s.fileSwitches[key] = [] },
  duplicate: s => { s.fileSwitches[key].push('true') },
  runtimeCase: s => { s.switchCaseVariants[key.toLowerCase()] = 'false' },
  fileCase: s => { s.fileCaseConflicts.push(key.toLowerCase()) },
  missingKey: s => { delete s.switches[key] },
  missingFile: s => { delete s.fileSwitches },
  missingVariants: s => { delete s.switchCaseVariants },
  extraKey: s => { s.switches.extra = 'hidden-sample' },
  badRuntime: s => { s.switches[key] = true },
  badFile: s => { s.fileSwitches[key] = [null] },
  unknownValue: s => { s.fileSwitches[key] = ['hidden-sample'] },
})) {
  test('reject malformed or changed show: ' + name, async t => {
    const value = fixture()
    change(value)
    const result = await checkSwitches(approved(t), () => value)
    assert.equal(switchVerdict(result).level, 'FAIL')
    assert.doesNotMatch(JSON.stringify(result), /hidden-sample/u)
  })
}

test('failed show produces an explicit redacted failure in both modes', async t => {
  for (const args of [[], approved(t)]) {
    const result = await checkSwitches(args, async () => { throw new Error('hidden-sample') })
    assert.deepEqual(result.errors, ['SHOW_FAILED'])
    assert.equal(switchVerdict(result).level, 'FAIL')
    assert.doesNotMatch(JSON.stringify(result), /hidden-sample/u)
  }
})

test('PM2 top-level overrides and values hidden by the string-only show tool fail closed', () => {
  assert.ok(consistentPm2Switches({ env: {} }))
  assert.ok(consistentPm2Switches({ env: { [key]: 'true' }, [key]: 'true' }))
  assert.ok(consistentPm2Switches({ env: { [key]: 'true' } }))
  for (const app of [
    { env: {}, [key]: 'true' },
    { env: { [key]: 'false' }, [key]: 'true' },
    { env: {}, [key.toLowerCase()]: 'false' },
    { env: { [key]: true } },
    { env: [] },
    {},
  ]) assert.equal(consistentPm2Switches(app), false)
})
