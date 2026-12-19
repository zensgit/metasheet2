// Policy for the standalone R88 v15 acceptance kit. Never infer expectations from show.
import { createHash } from 'node:crypto'
import { closeSync, fstatSync, openSync, readFileSync } from 'node:fs'

export const keys = Object.freeze([
  'OWNER_SEND', 'MULTI_TARGET', 'SHEET_SOURCE', 'CONNECTION_TEST',
  'FORM_FIELDS_READ', 'SAVED_CONNECTIONS', 'SETUP_DRAFTS',
].map(name => 'INTEGRATION_YIDA_' + name + '_ENABLED'))

const object = value => value !== null && typeof value === 'object' && !Array.isArray(value)
const exactKeys = value => object(value) && Object.keys(value).length === keys.length
  && keys.every(key => Object.hasOwn(value, key))

// PM2 also stores environment entries at the top level. The v15 show helper only
// sees strings in env.env, so refuse ambiguous snapshots before using its output.
function pm2Conflicts(pm2Env, switches) {
  if (!object(pm2Env) || !object(pm2Env.env)) return null
  const cases = new Set()
  const values = new Set()
  for (const source of [pm2Env, pm2Env.env]) {
    for (const [name, value] of Object.entries(source)) {
      const key = name.toUpperCase()
      if (!keys.includes(key)) continue
      if (key !== name) cases.add(key)
      else if (typeof value !== 'string' || !Object.hasOwn(pm2Env.env, key)
          || pm2Env.env[key] !== value) values.add(key)
    }
  }
  if (switches) {
    for (const key of keys) {
      const nested = Object.hasOwn(pm2Env.env, key) ? pm2Env.env[key] : null
      if (nested !== switches[key]) values.add(key)
    }
  }
  return { cases, values }
}

export function consistentPm2Switches(pm2Env) {
  const conflicts = pm2Conflicts(pm2Env)
  return conflicts !== null && !conflicts.cases.size && !conflicts.values.size
}

// Compare the open files, including hard links and symlinks. No paths, file
// identifiers or raw contents belong in the receipt.
function readText(file, effective) {
  const fd = openSync(file, 'r')
  try {
    const info = fstatSync(fd, { bigint: true })
    if (!info.isFile()) throw new Error('INVALID_FILE')
    if (effective && info.dev === effective.dev && info.ino === effective.ino) return { same: true }
    const bytes = readFileSync(fd)
    // v15 show splits UTF-8 on LF. A UTF-16 file can otherwise look entirely unset.
    const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes)
    if (text.includes('\0') || /\r(?!\n)/u.test(text)) throw new Error('INVALID_TEXT')
    return { info, bytes, text }
  } finally {
    closeSync(fd)
  }
}

// One assignment per line, so a repeated key cannot be silently overwritten by JSON.parse.
export function policyFor(args, effective) {
  if (!args.length) return { mode: 'all-off' }
  if (args[0] !== '--upgrade') return { mode: 'invalid', error: 'USAGE' }
  if (args.length !== 2 || !args[1]) return { mode: 'upgrade', error: 'USAGE' }
  let contents
  try {
    contents = readText(args[1], effective)
  } catch {
    return { mode: 'upgrade', error: 'BASELINE_UNREADABLE' }
  }
  if (contents.same) return { mode: 'upgrade', error: 'BASELINE_IS_EFFECTIVE_FILE' }
  const invalid = { mode: 'upgrade', error: 'BASELINE_INVALID' }
  const expected = {}
  for (const line of contents.text.split(/\r?\n/u)) {
    if (!line.trim()) continue
    const match = /^([A-Z_]+)=(true|false|unset)$/u.exec(line)
    if (!match || !keys.includes(match[1]) || Object.hasOwn(expected, match[1])) return invalid
    expected[match[1]] = match[2]
  }
  if (!exactKeys(expected)) return invalid
  const digest = createHash('sha256').update(contents.bytes).digest('hex')
  return { mode: 'upgrade', digest, expected }
}

function state(value) {
  if (value === null) return 'unset'
  return value === 'true' || value === 'false' ? value : 'invalid'
}

function fileState(values) {
  if (!Array.isArray(values)) return 'invalid'
  if (!values.length) return 'unset'
  if (values.length > 1) return 'duplicate'
  return values[0] === null ? 'invalid' : state(values[0])
}

export async function checkSwitches(args, loadShow) {
  const errors = []
  let show
  try {
    show = await loadShow()
  } catch {
    errors.push('SHOW_FAILED')
  }
  let effective
  if (!errors.length) {
    try {
      if (typeof show?.effectiveFile !== 'string') throw new Error('MISSING_FILE')
      effective = readText(show.effectiveFile).info
    } catch {
      errors.push('EFFECTIVE_FILE_UNREADABLE')
    }
  }
  const policy = policyFor(args, effective)
  const result = { mode: policy.mode, digest: policy.digest, errors, rows: [] }
  if (policy.error) errors.push(policy.error)
  if (!effective) return result
  if (!exactKeys(show?.switches) || !exactKeys(show.fileSwitches)
      || !object(show.switchCaseVariants) || !Array.isArray(show.fileCaseConflicts)) {
    errors.push('SHOW_INVALID')
    return result
  }
  const pm2 = pm2Conflicts(show.pm2Env, show.switches)
  if (!pm2) {
    errors.push('PM2_INVALID')
    return result
  }
  const fileCases = new Set()
  function markCase(names, target) {
    for (const name of names) {
      const key = typeof name === 'string' ? name.toUpperCase() : ''
      if (!keys.includes(key) || key === name) return false
      target.add(key)
    }
    return true
  }
  if (!markCase(Object.keys(show.switchCaseVariants), pm2.cases) || !markCase(show.fileCaseConflicts, fileCases)) {
    errors.push('SHOW_INVALID')
    return result
  }
  if (pm2.cases.size || fileCases.size) errors.push('CASE_CONFLICT')
  if (pm2.values.size) errors.push('PM2_CONFLICT')
  for (const key of keys) {
    const runtime = state(show.switches[key])
    const file = fileState(show.fileSwitches[key])
    const expected = policy.mode === 'all-off' ? 'false|unset' : policy.expected?.[key] ?? 'invalid'
    const matches = policy.mode === 'all-off'
      ? runtime === 'false' || runtime === 'unset'
      : !policy.error && runtime === expected
    const issues = []
    if (pm2.cases.has(key)) issues.push('RUNTIME_CASE_CONFLICT')
    if (pm2.values.has(key)) issues.push('PM2_CONFLICT')
    if (fileCases.has(key)) issues.push('FILE_CASE_CONFLICT')
    const ok = !issues.length && runtime === file && matches
    result.rows.push({ key, expected, runtime, file, ok, issues })
  }
  if (result.rows.some(row => !row.ok)) errors.push('SWITCH_MISMATCH')
  return result
}

export function switchVerdict(result) {
  const rows = result.rows.map(row => [
    row.key, row.expected, row.runtime, row.file, row.ok ? 'OK' : 'DIFF', ...row.issues,
  ].join('  '))
  const header = '宜搭开关 ' + result.mode + (result.digest ? ' SHA-256=' + result.digest : '')
  return {
    level: result.errors.length ? 'FAIL' : 'PASS',
    text: [header, ...result.errors, '开关  预期  进程  文件  比对', ...rows].join('\n'),
  }
}
