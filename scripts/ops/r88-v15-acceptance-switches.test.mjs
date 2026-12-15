import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { linkSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { keys, checkSwitches, consistentPm2Switches, switchVerdict } from './r88-v15-acceptance-switches.mjs'

const enabled = [keys[0], keys[3], keys[4], keys[5]]
const assignment = keys.map(key => key + '=' + (enabled.includes(key) ? 'true' : 'unset'))

function tempFile(t, name, bytes) {
  const dir = mkdtempSync(join(tmpdir(), 'r88-acceptance-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const path = join(dir, name)
  writeFileSync(path, bytes)
  return path
}

function fixture(t, on = enabled, off = []) {
  const env = Object.fromEntries([...on.map(key => [key, 'true']), ...off.map(key => [key, 'false'])])
  return {
    effectiveFile: tempFile(t, 'app.env', Object.entries(env).map(([k, v]) => k + '=' + v).join('\n')),
    pm2Env: { env },
    switches: Object.fromEntries(keys.map(key => [key, env[key] ?? null])),
    fileSwitches: Object.fromEntries(keys.map(key => [key, env[key] ? [env[key]] : []])),
    switchCaseVariants: {},
    fileCaseConflicts: [],
  }
}

function approved(t, lines = assignment) {
  const path = tempFile(t, 'approved switches.txt', '\uFEFF' + lines.join('\r\n') + '\r\n')
  return ['--upgrade', path]
}

test('default requires all off and consistent, including explicit false', async t => {
  const off = fixture(t, [], [keys[0]])
  assert.equal(switchVerdict(await checkSwitches([], () => off)).level, 'PASS')
  assert.equal(switchVerdict(await checkSwitches([], () => fixture(t))).level, 'FAIL')
  off.fileSwitches[keys[0]] = []
  assert.equal(switchVerdict(await checkSwitches([], () => off)).level, 'FAIL')
})

test('upgrade uses the independent checklist, prints each switch once, and never mutates show', async t => {
  const input = fixture(t)
  const before = structuredClone(input)
  const args = approved(t)
  const result = await checkSwitches(args, () => input)
  assert.equal(result.mode, 'upgrade')
  assert.equal(result.digest, createHash('sha256').update(readFileSync(args[1])).digest('hex'))
  const verdict = switchVerdict(result)
  assert.equal(verdict.level, 'PASS')
  for (const key of keys) assert.equal(verdict.text.split(key).length, 2)
  assert.deepEqual(input, before)
})

test('same number of enabled switches, different identities', async t => {
  const result = await checkSwitches(approved(t), () => fixture(t, [keys[1], ...enabled.slice(1)]))
  assert.equal(switchVerdict(result).level, 'FAIL')
  assert.deepEqual(result.rows.filter(row => !row.ok).map(row => row.key), keys.slice(0, 2))
})

test('unset differs from explicit false even if both sources agree', async t => {
  const value = fixture(t, enabled, [keys[1]])
  const explicit = assignment.map(line => line.replace(keys[1] + '=unset', keys[1] + '=false'))
  assert.equal(switchVerdict(await checkSwitches(approved(t), () => value)).level, 'FAIL')
  assert.equal(switchVerdict(await checkSwitches(approved(t, explicit), () => value)).level, 'PASS')
})

test('a valid seven-line effective file cannot be its own baseline, including aliases', async t => {
  const input = fixture(t, keys)
  const file = input.effectiveFile
  const bytes = readFileSync(file)
  const hardLink = file + '.hard-link'
  linkSync(file, hardLink)
  let alias = file + '.symbolic-link'
  if (process.platform === 'win32') {
    const directory = dirname(tempFile(t, 'marker', ''))
    symlinkSync(dirname(file), join(directory, 'alias'), 'junction')
    alias = join(directory, 'alias', 'app.env')
  } else {
    symlinkSync(file, alias)
  }
  for (const path of [file, hardLink, alias]) {
    const result = await checkSwitches(['--upgrade', path], () => input)
    assert.ok(result.errors.includes('BASELINE_IS_EFFECTIVE_FILE'))
    assert.equal(result.digest, undefined)
    assert.equal(switchVerdict(result).level, 'FAIL')
    assert.doesNotMatch(JSON.stringify(result), /r88-acceptance-|app\.env/u)
  }
  const independent = tempFile(t, 'approved.txt', bytes)
  assert.equal(switchVerdict(await checkSwitches(['--upgrade', independent], () => input)).level, 'PASS')
  assert.deepEqual(readFileSync(file), bytes)
})

test('an unreadable or ambiguously encoded file never looks like seven unset switches', async t => {
  const input = fixture(t, [])
  const args = approved(t, keys.map(k => k + '=unset'))
  const malformed = [
    Buffer.from('\uFEFF' + key + '=true', 'utf16le'),
    Buffer.from([0xff]),
    '# hidden-sample\r' + key + '=true',
    '# hidden-sample\u0000',
  ]
  for (const values of [[], args]) {
    for (const bytes of malformed) {
      writeFileSync(input.effectiveFile, bytes)
      const result = await checkSwitches(values, () => input)
      assert.ok(result.errors.includes('EFFECTIVE_FILE_UNREADABLE'))
      assert.equal(switchVerdict(result).level, 'FAIL')
      assert.doesNotMatch(JSON.stringify(result), /hidden-sample/u)
    }
  }
  rmSync(input.effectiveFile)
  assert.equal(switchVerdict(await checkSwitches(args, () => input)).level, 'FAIL')
})

test('invalid text in the approved file fails even in a blank or ignored line', async t => {
  const input = fixture(t)
  for (const suffix of [Buffer.from([0xff]), '\u0000', '\r']) {
    const bytes = Buffer.concat([Buffer.from(assignment.join('\n') + '\n'), Buffer.from(suffix)])
    const result = await checkSwitches(['--upgrade', tempFile(t, 'list.txt', bytes)], () => input)
    assert.ok(result.errors.includes('BASELINE_UNREADABLE'))
    assert.equal(switchVerdict(result).level, 'FAIL')
  }
})

test('missing path, unknown flag, unreadable file or extra argument cannot select a fallback', async t => {
  const [, path] = approved(t)
  for (const args of [['--upgrade'], ['--other', path], ['--upgrade', path + '.missing'], ['--upgrade', path, path]]) {
    assert.equal(switchVerdict(await checkSwitches(args, () => fixture(t, []))).level, 'FAIL')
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
    const result = await checkSwitches(approved(t, lines), () => fixture(t))
    assert.ok(result.errors.includes('BASELINE_INVALID'))
    assert.equal(switchVerdict(result).level, 'FAIL')
  })
}

const key = keys[0]
for (const [name, change] of Object.entries({
  runtimeOnly: s => {
    s.switches[key] = 'false'
    s.pm2Env.env[key] = 'false'
  },
  fileOnly: s => { s.fileSwitches[key] = [] },
  duplicate: s => { s.fileSwitches[key].push('true') },
  runtimeCase: s => { s.switchCaseVariants[key.toLowerCase()] = 'false' },
  fileCase: s => { s.fileCaseConflicts.push(key.toLowerCase()) },
  missingKey: s => { delete s.switches[key] },
  missingFile: s => { delete s.fileSwitches },
  missingVariants: s => { delete s.switchCaseVariants },
  missingEffectiveFile: s => { delete s.effectiveFile },
  missingPm2: s => { delete s.pm2Env },
  malformedPm2: s => { s.pm2Env = { env: [] } },
  invalidCase: s => { s.fileCaseConflicts.push('hidden-sample') },
  unknownVariant: s => { s.switchCaseVariants['hidden-sample'] = 'true' },
  extraKey: s => { s.switches.extra = 'hidden-sample' },
  badRuntime: s => { s.switches[key] = true },
  badFile: s => { s.fileSwitches[key] = [null] },
  unknownValue: s => { s.fileSwitches[key] = ['hidden-sample'] },
})) {
  test('reject malformed or changed show: ' + name, async t => {
    const value = fixture(t)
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

test('case differences in PM2 and the effective file identify the affected rows in both modes', async t => {
  const input = fixture(t, [])
  input.pm2Env[keys[0].toLowerCase()] = 'hidden-sample'
  input.switchCaseVariants[keys[1].toLowerCase()] = 'hidden-sample'
  input.fileCaseConflicts.push(keys[1].toLowerCase(), keys[2].toLowerCase())
  for (const args of [[], approved(t, keys.map(k => k + '=unset'))]) {
    const result = await checkSwitches(args, () => input)
    const verdict = switchVerdict(result)
    assert.equal(verdict.level, 'FAIL')
    assert.deepEqual(result.rows.filter(row => !row.ok).map(row => row.key), keys.slice(0, 3))
    assert.deepEqual(result.rows[0].issues, ['RUNTIME_CASE_CONFLICT'])
    assert.deepEqual(result.rows[1].issues, ['RUNTIME_CASE_CONFLICT', 'FILE_CASE_CONFLICT'])
    assert.deepEqual(result.rows[2].issues, ['FILE_CASE_CONFLICT'])
    assert.match(verdict.text, /DIFF  RUNTIME_CASE_CONFLICT  FILE_CASE_CONFLICT/u)
    for (const k of keys) assert.equal(verdict.text.split(k).length, 2)
    assert.doesNotMatch(JSON.stringify({ result, verdict }), /hidden-sample|r88-acceptance-/u)
  }
})

test('PM2 top-level, nested and show disagreements stay on the affected row and redact values', async t => {
  for (const pm2Env of [
    { env: {}, [key]: 'hidden-sample' },
    { env: { [key]: 'false' }, [key]: 'hidden-sample' },
    { env: { [key]: true } },
    { env: { [key]: 'true' } },
  ]) {
    const input = fixture(t, [])
    input.pm2Env = pm2Env
    const result = await checkSwitches([], () => input)
    const verdict = switchVerdict(result)
    assert.equal(verdict.level, 'FAIL')
    assert.deepEqual(result.rows.filter(row => !row.ok).map(row => row.key), [key])
    assert.deepEqual(result.rows[0].issues, ['PM2_CONFLICT'])
    assert.match(verdict.text, /DIFF  PM2_CONFLICT/u)
    assert.doesNotMatch(JSON.stringify({ result, verdict }), /hidden-sample|r88-acceptance-/u)
  }
})
