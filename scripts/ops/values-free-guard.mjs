import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { pathToFileURL } from 'node:url'
import { parseArgs } from 'node:util'

const ids = ['public-ipv4', 'private-ipv4', 'password-literal', 'personnel-id', 'numeric-filename', 'large-data', 'private-key', 'binary-text', 'size-cap']
const address = /(?<![\w.])(?:\d{1,3}\.){3}\d{1,3}(?!\w|\.\d)/g
const password = /\b(?:[a-z0-9_]{0,64}(?:password|passwd|pwd|passphrase|secret|appkey|authoritycode|token))\b["']?\s*[:=]\s*(["'`])((?:\\.|(?!\1)[^\\])*)\1/gi
const personnel = /\b(?:user|personnel|person|employee|staff|worker|operator|owner|creator|member)[_-]?(?:id|no|number)\b["']?\s*[:=]\s*["']?(\d{10,})(?!\w)/gi
const header = /-----BEGIN (?:[A-Z0-9-]+ )?PRIVATE KEY-----/g
const placeholder = /^(?:[A-Z][A-Z0-9_]*$|[xX*.-]+$|<[^>]*>|\$[\w{]|\{\{)/

function ipRule(value, prefix) {
  const [first, second, third, last] = value.split('.').map(Number)
  if (Math.max(first, second, third, last) > 255 || !first || first === 127 || first >= 224) return
  if ((first === 192 && second === 0 && third === 2) ||
      (first === 198 && second === 51 && third === 100) ||
      (first === 203 && second === 0 && third === 113)) return
  if (/\b(?:v|version|release|build)[\s:='"-]{0,12}$/i.test(prefix)) return
  if (first === 10 || (first === 172 && second >= 16 && second <= 31) ||
      (first === 192 && second === 168)) return 'private-ipv4'
  if (first === 169 && second === 254 || first === 100 && second >= 64 && second <= 127) return
  return 'public-ipv4'
}

function matchesPath(glob, path) {
  const segments = glob.split('/')
  let positions = new Set([0])
  for (const part of path.split('/')) {
    const next = new Set()
    for (const index of positions) {
      const segment = segments[index]
      if (segment === '**') {
        positions.add(index + 1)
        next.add(index)
      } else if (segment?.startsWith('*') && segment.endsWith('*') && segment.length > 1) {
        if (part.includes(segment.slice(1, -1))) next.add(index + 1)
      } else if (segment) {
        const [start, end] = segment.split('*')
        if (end === undefined ? part === start :
          part.startsWith(start) && part.endsWith(end) && part.length >= start.length + end.length) next.add(index + 1)
      }
    }
    positions = next
  }
  return [...positions].some(index => segments.slice(index).every(segment => segment === '**'))
}

export function config(rules = JSON.parse(readFileSync(new URL('./values-free-guard.rules.json', import.meta.url))),
  allowlist = JSON.parse(readFileSync(new URL('./values-free-guard.allowlist.json', import.meta.url)))) {
  if (![rules.maxBytes, rules.largeDataBytes].every(size => Number.isSafeInteger(size) && size > 0) ||
      ![rules.dataExtensions, rules.textExtensions].every(list => Array.isArray(list) && list.length &&
        list.every(ext => typeof ext === 'string' && /^[a-z0-9]+$/.test(ext))) ||
      !Array.isArray(allowlist) || !allowlist.every(entry => ids.includes(entry.rule) && entry.rule !== 'size-cap' &&
        typeof entry.reason === 'string' && entry.reason.trim() && typeof entry.path === 'string' &&
        entry.path.split('/').every(part => part && (/^\*[^*]*\*$/.test(part) || part.split('*').length <= 2)))) {
    throw new Error('Invalid guard configuration')
  }
  return { ...rules, allowlist }
}

export function scan(path, bytes, rules, size = bytes.length) {
  const ignored = new Set(rules.allowlist.filter(entry => matchesPath(entry.path, path)).map(entry => entry.rule))
  const hits = new Map()
  function hit(rule, line = 1, inline) {
    if (!rule || ignored.has(rule) || inline === rule) return
    const record = hits.get(rule) ?? { count: 0, line }
    record.count++
    hits.set(rule, record)
  }
  const name = path.split('/').at(-1)
  const ext = name.split('.').at(-1).toLowerCase()
  const filename = /(?:^|\/)migrations?\//i.test(path) ? name.replace(/^\d{14}(?=[_.-])/, '') : name
  if (/\d{12}/.test(filename)) hit('numeric-filename')
  if (size > rules.largeDataBytes && rules.dataExtensions.includes(ext) &&
      (path.startsWith('docs/') || path === name)) hit('large-data')
  if (size > rules.maxBytes) {
    hit('size-cap')
    return hits
  }
  if (bytes.subarray(0, 8000).includes(0)) {
    if (rules.textExtensions.includes(ext)) hit('binary-text')
    return hits
  }
  for (const [index, text] of bytes.toString('utf8').split('\n').entries()) {
    const inline = /\bvalues-free-ignore[ \t]+([a-z-]+[0-9]*)[ \t]+--[ \t]+\S/.exec(text)?.[1]
    for (const match of text.matchAll(address)) {
      hit(ipRule(match[0], text.slice(Math.max(0, match.index - 24), match.index)), index + 1, inline)
    }
    for (const match of text.matchAll(password)) {
      const literal = match[2].trim()
      if (literal && !placeholder.test(literal) && !/^(?:example|dummy|sample|test|fake|mock|placeholder|redacted|change[-_]?me|replace[-_]?me|your[-_]|password$)/i.test(literal)) {
        hit('password-literal', index + 1, inline)
      }
    }
    for (const match of text.matchAll(personnel)) {
      if (!/^(\d)\1+$/.test(match[1])) hit('personnel-id', index + 1, inline)
    }
    for (const _match of text.matchAll(header)) hit('private-key', index + 1, inline)
  }
  return hits
}

function maskPath(path) {
  return path.replace(password, '[literal]').replace(header, '[key]').replace(/(?:\d{1,3}\.){3}\d{1,3}/g, '[address]')
    .replace(/\d{10,}/g, '[digits]')
}

function safePath(path) {
  return maskPath(path).replace(/[%:\x00-\x1f\x7f\x85\u2028\u2029]/g, encodeURIComponent)
    .replaceAll('##[', '%23%23[')
}

function findings(path, before, after) {
  const reports = []
  for (const [rule, { count, line }] of after) {
    if (before.has('size-cap') && !['large-data', 'numeric-filename'].includes(rule)) continue
    const previous = before.get(rule)?.count ?? 0
    if (count > previous) reports.push({ path, line, rule, previous, count })
  }
  return reports
}

function plain({ path, line, rule, previous, count, baseCap }) {
  const change = baseCap ? `base=1 head=${count}` : `${previous} -> ${count}`
  return `${safePath(path)}:${line} ${rule} ${change}`
}

export function increases(path, before, after) {
  return findings(path, before, after).map(plain)
}

function git(args, input) {
  return execFileSync('git', args, { input, maxBuffer: 64 * 1024 * 1024, stdio: ['pipe', 'pipe', 'pipe'] })
}

function readBlobs(files, rules, run) {
  if (!files.length) return
  const input = files.map(file => file.oid + '\n').join('')
  const sizes = run(['cat-file', '--batch-check=%(objectsize)'], input).toString().trim().split('\n')
  let batch = []
  let total = 0
  function flush() {
    if (!batch.length) return
    const output = run(['cat-file', '--batch'], batch.map(file => file.oid + '\n').join(''))
    let offset = 0
    for (const file of batch) {
      const start = output.indexOf(10, offset) + 1
      if (!start || output.toString('ascii', offset, start - 1) !== `${file.oid} blob ${file.size}` ||
          output[start + file.size] !== 10) throw new Error('Invalid Git blob')
      file.hits = scan(file.path, output.subarray(start, start + file.size), rules)
      offset = start + file.size + 1
    }
    total = 0
    batch = []
  }
  for (const [index, file] of files.entries()) {
    if (!/^\d+$/.test(sizes[index])) throw new Error('Missing Git blob')
    file.size = Number(sizes[index])
    if (!Number.isSafeInteger(file.size) || file.size < 0) throw new Error('Missing Git blob')
    if (file.size > rules.maxBytes) {
      file.hits = scan(file.path, null, rules, file.size)
    } else {
      if (total + file.size > 16 * 1024 * 1024 || batch.length >= 512) flush()
      batch.push(file)
      total += file.size
    }
  }
  flush()
}

function compareFindings(base, head = 'HEAD', rules = config(), run = git) {
  if (!base || [base, head].some(ref => !ref || ref.startsWith('-') || /^0+$/.test(ref))) throw new Error('Invalid revision')
  const ancestor = run(['merge-base', base, head]).toString().trim()
  const fields = run(['diff', '--raw', '--no-abbrev', '-z', '-M', '--no-ext-diff', ancestor, head, '--']).toString().split('\0')
  const changes = []
  const files = []
  for (let index = 0; index < fields.length - 1;) {
    const [oldMode, mode, oldOid, oid, status] = fields[index++].split(' ')
    const oldPath = fields[index++]
    const path = status.startsWith('R') ? fields[index++] : oldPath
    if (status === 'D' || mode === '160000') continue
    const before = { path: oldPath, oid: oldOid, hits: new Map() }
    const after = { path, oid }
    if (status !== 'A' && oldMode !== ':160000') files.push(before)
    files.push(after)
    changes.push({ before, after })
  }
  readBlobs(files, rules, run)
  return changes.flatMap(({ before, after }) => {
    const reports = findings(after.path, before.hits, after.hits)
    if (before.hits.has('size-cap')) reports.push({ path: before.path, line: 1, rule: 'size-cap', previous: 1, count: Number(after.hits.has('size-cap')), baseCap: true })
    return reports
  })
}

export function compare(...args) {
  return compareFindings(...args).map(plain)
}

function escapeData(value) {
  return value.replaceAll('%', '%25').replaceAll('\r', '%0D').replaceAll('\n', '%0A')
}

function printReports(reports) {
  if (!reports.length) return console.log('values-free-guard: no findings')
  if (process.env.GITHUB_ACTIONS !== 'true') {
    for (const report of reports) console.log(plain(report))
    return
  }
  const totals = new Map()
  for (const [index, { path, line, rule, previous, count }] of reports.entries()) {
    totals.set(rule, (totals.get(rule) ?? 0) + 1)
    if (index >= 10) continue
    const resolvable = maskPath(path) === path && !/##\[|[\x00-\x09\x0b\x0c\x0e-\x1f\x7f\x85\u2028\u2029]/.test(path)
    const file = resolvable ? `file=${escapeData(path).replaceAll(':', '%3A').replaceAll(',', '%2C')},` : ''
    console.log(`::warning ${file}line=${line},title=values-free-guard::${escapeData(`${rule} ${previous} -> ${count}`)}`)
  }
  console.log(`values-free-guard: ${[...totals].map(([rule, total]) => `${rule}=${total}`).join(' ')}`)
}

export function main(args, check = compareFindings) {
  try {
    const { values } = parseArgs({ args, options: { base: { type: 'string' }, head: { type: 'string' }, mode: { type: 'string', default: 'warn' } } })
    if (!['warn', 'enforce'].includes(values.mode)) throw new Error('Invalid mode')
    const reports = check(values.base, values.head)
    printReports(reports)
    return reports.length && values.mode === 'enforce' ? 1 : 0
  } catch {
    console.error('values-free-guard failed: check revisions, Git and configuration')
    return 2
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = main(process.argv.slice(2))
}
