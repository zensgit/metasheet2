// Policy for the standalone R88 v15 acceptance kit. Never infer expectations from show.
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'

export const keys = Object.freeze([
  'OWNER_SEND', 'MULTI_TARGET', 'SHEET_SOURCE', 'CONNECTION_TEST',
  'FORM_FIELDS_READ', 'SAVED_CONNECTIONS', 'SETUP_DRAFTS',
].map(name => 'INTEGRATION_YIDA_' + name + '_ENABLED'))

const object = value => value !== null && typeof value === 'object' && !Array.isArray(value)
const exactKeys = value => object(value) && Object.keys(value).length === keys.length
  && keys.every(key => Object.hasOwn(value, key))

// PM2 also stores environment entries at the top level. The v15 show helper only
// sees strings in env.env, so refuse ambiguous snapshots before using its output.
export function consistentPm2Switches(pm2Env) {
  if (!object(pm2Env) || !object(pm2Env.env)) return false
  for (const source of [pm2Env, pm2Env.env]) {
    for (const [name, value] of Object.entries(source)) {
      if (!keys.includes(name.toUpperCase())) continue
      if (!keys.includes(name) || typeof value !== 'string'
          || !Object.hasOwn(pm2Env.env, name) || pm2Env.env[name] !== value) return false
    }
  }
  return true
}

// One assignment per line, so a repeated key cannot be silently overwritten by JSON.parse.
export function policyFor(args) {
  if (!args.length) return { mode: 'all-off' }
  if (args.length !== 2 || args[0] !== '--upgrade' || !args[1]) {
    return { mode: 'invalid', error: 'USAGE' }
  }
  let contents
  try {
    contents = readFileSync(args[1], 'utf8')
  } catch {
    return { mode: 'upgrade', error: 'BASELINE_UNREADABLE' }
  }
  const digest = createHash('sha256').update(contents).digest('hex')
  const invalid = { mode: 'upgrade', digest, error: 'BASELINE_INVALID' }
  const expected = {}
  for (const line of contents.replace(/^\uFEFF/u, '').split(/\r?\n/u)) {
    if (!line.trim()) continue
    const match = /^([A-Z_]+)=(true|false|unset)$/u.exec(line)
    if (!match || !keys.includes(match[1]) || Object.hasOwn(expected, match[1])) return invalid
    expected[match[1]] = match[2]
  }
  return exactKeys(expected) ? { mode: 'upgrade', digest, expected } : invalid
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
  const policy = policyFor(args)
  const result = { mode: policy.mode, digest: policy.digest, errors: [], rows: [] }
  if (policy.error) result.errors.push(policy.error)
  let show
  try {
    show = await loadShow()
  } catch {
    result.errors.push('SHOW_FAILED')
    return result
  }
  if (!exactKeys(show?.switches) || !exactKeys(show.fileSwitches)
      || !object(show.switchCaseVariants) || !Array.isArray(show.fileCaseConflicts)) {
    result.errors.push('SHOW_INVALID')
    return result
  }
  if (Object.keys(show.switchCaseVariants).length || show.fileCaseConflicts.length) {
    result.errors.push('CASE_CONFLICT')
  }
  for (const key of keys) {
    const runtime = state(show.switches[key])
    const file = fileState(show.fileSwitches[key])
    const expected = policy.mode === 'all-off' ? 'false|unset' : policy.expected?.[key] ?? 'invalid'
    const matches = policy.mode === 'all-off'
      ? runtime === 'false' || runtime === 'unset'
      : !policy.error && runtime === expected
    const ok = runtime === file && matches
    result.rows.push({ key, expected, runtime, file, ok })
  }
  if (result.rows.some(row => !row.ok)) result.errors.push('SWITCH_MISMATCH')
  return result
}

export function switchVerdict(result) {
  const rows = result.rows.map(row => [
    row.key, row.expected, row.runtime, row.file, row.ok ? 'OK' : 'DIFF',
  ].join('  '))
  const header = '宜搭开关 ' + result.mode + (result.digest ? ' SHA-256=' + result.digest : '')
  return {
    level: result.errors.length ? 'FAIL' : 'PASS',
    text: [header, ...result.errors, '开关  预期  进程  文件  比对', ...rows].join('\n'),
  }
}
