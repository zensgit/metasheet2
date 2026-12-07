#!/usr/bin/env node
// Attendance org isolation (AOI) ratchet and discovery guard — ADR census-and-adr v3.1 §1.2, slice AOI-0.
//
// Cells are "number of lines containing the token" (a line with two tokens counts once per token).
// Comment lines count in the cells, as ADR §1.2 says.
//   plugin.ix    23 tokens over plugins/plugin-attendance/index.cjs
//   plugin.lib   23 tokens over every *.cjs/*.js/*.mjs under plugins/plugin-attendance/lib/, recursively
//   plugin.rest  23 tokens over every other *.cjs/*.js/*.mjs under plugins/plugin-attendance/ (today engine/*.cjs)
//   core         15 tokens over the classified core files (the discovery set)
//   coreExtra    `getOrgId(` over the same files (an AOI-0 addition: the ADR's mutation 1 names core
//                as one of the three groups, but its core token list has no `getOrgId(`)
//   forms.<grp>  the FORMS detectors below over the three plugin groups (AOI-0 F3 addition)
//   coreForms    the FORMS detectors over the core discovery files
// Plugin file set: every *.cjs, *.js and *.mjs file under plugins/plugin-attendance/ found by a walk that skips any
// `node_modules` directory (third-party code installed by pnpm, absent in CI) and refuses symbolic
// links (fail closed). Nothing else is excluded by name: a test or fixture file placed inside the
// plugin is scanned. The only way out is the pinned `exclusions` list (empty at introduction), and
// growing it is red at compare unless waived. The unit test checks the walk equals `git ls-files`.
// FORMS (named line detectors, case-insensitive):
//   bracket-orgId          req.body['orgId'], req.query["orgId"], body?.[`orgId`]
//   destructured-orgId     `{ ... orgId ... } = <request-shaped>` on one line, or a multi-line
//                          destructuring whose closing `} = <request-shaped>` line follows a line naming
//                          orgId; request-shaped = an expression ending in req, request, body, query,
//                          params, headers or data (`parsed.data`). Counted on the `=` line.
//                          Not caught: aliasing first (`const b = req.body; const { orgId } = b`),
//                          destructuring in parameters, spreads, helper returns (ADR §1.2 residuals).
//   x-org-id-any-case      x-org-id in any letter case (`X-Org-Id`, 'X-ORG-ID')
//   x-tenant-id-any-case   x-tenant-id in any letter case
//   attendanceOrgId        the attendanceOrgId spelling (cells only; see discovery)
//   Forms count code lines only (genuine comments, as defined for the seal below, are skipped), so
//   trading a comment mention for a real read in one of these spellings moves the forms cell.
// Discovery: core source files (no tests, migrations or src/db/types.ts) that mention `attendance_`
// and any of the 13 discovery tokens or any of `tokens.discoveryForms` (every form except
// attendanceOrgId: ADR §1.2 defers it because it would bring a 16th file). The set must equal the pins.
// Seal targets (ADR §1.2 / §3.4): for the six v3.1 plugin tokens, the code lines that remain when
// AOI-10 seals; every other code line with those tokens is a route-level read that must go
// (`seal.goes`). Only genuine comments leave the seal: a line whose trimmed text starts with `//`,
// a block that opens on a line whose trimmed text starts with `/*`, and the lines inside that block
// up to its `*/`. Code before a trailing comment or after `*/` keeps the line in the seal; a line
// starting with `*` outside an open block is code. Not handled: a multi-line string or template whose
// line starts with `//` or `/*`.
//
// The unit test (packages/core-backend/tests/unit/attendance-org-isolation-ratchet.test.ts) asserts
// the pins equal the source exactly. The `compare` command (CI, workflow
// attendance-org-isolation-ratchet.yml) measures HEAD against the pins at the merge base:
//   - any cell rising, any token or form leaving a list, any file joining the discovery set and any
//     path joining `exclusions` is red unless the HEAD pin file carries a `waivers` entry
//     {cell, from, to, lines, reason} for exactly that change;
//   - any `seal.goes` count rising is red, with no waiver;
//   - a `seal.stays` entry that is new against the base (same group, file, text, function and tokens,
//     with a count no larger) is red unless `sealWaivers` holds {file, text, reason} for it, where text
//     is the exact trimmed source line, it anchors to a code line of that file, and reason has at
//     least SEAL_WAIVER_MIN_REASON characters.
// Base pin file: absent at the merge base (and the ratchet script absent too) bootstraps, checking
// the HEAD pins only; any git failure, a shallow clone or an unparsable base pin file fails closed.
// `pin` rewrites the measured parts of the pin file (cells, discovery, seal.goes) and keeps the rest.
// Output is values-free: counts, token literals, repository paths and line numbers only.

import { execFileSync } from 'node:child_process'
import { lstatSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

export const PINS_PATH = 'packages/core-backend/tests/unit/attendance-org-isolation-ratchet.pins.json'
export const SCRIPT_PATH = 'scripts/ops/attendance-org-isolation-ratchet.mjs'
export const PLUGIN_DIR = 'plugins/plugin-attendance'
export const PLUGIN_INDEX = 'plugins/plugin-attendance/index.cjs'
export const PLUGIN_LIB_DIR = 'plugins/plugin-attendance/lib'
export const CORE_SRC_DIR = 'packages/core-backend/src'
export const PLUGIN_GROUPS = ['ix', 'lib', 'rest']
export const SEAL_TOKENS = ['body?.orgId', 'query?.orgId', 'body.orgId', 'query.orgId', '.tenantId', 'getOrgId']
export const SEAL_WAIVER_MIN_REASON = 30

const REQUEST_SHAPED = String.raw`=\s*(?:await\s+)?(?:[\w$]+\s*\??\.\s*)*(?:req|request|body|query|params|headers|data)\b`
const DESTRUCTURE_ONE_LINE = new RegExp(String.raw`\{[^{}]*\borgid\b[^{}]*\}\s*${REQUEST_SHAPED}`, 'i')
const DESTRUCTURE_CLOSE = new RegExp(String.raw`^\s*\}\s*${REQUEST_SHAPED}`, 'i')
const DESTRUCTURE_LOOKBACK = 40

function destructuredOrgId(line, index, lines) {
  if (DESTRUCTURE_ONE_LINE.test(line)) return true
  if (!DESTRUCTURE_CLOSE.test(line)) return false
  for (let j = index - 1; j >= 0 && j >= index - DESTRUCTURE_LOOKBACK; j -= 1) {
    if (/\borgid\b/i.test(lines[j])) return true
    if (lines[j].includes('{') && !lines[j].includes('}')) return false
  }
  return false
}

// name -> (line, index, lines) => boolean. Order is the pin order.
export const FORMS = {
  'bracket-orgId': (line) => /\[\s*(['"`])orgid\1\s*\]/i.test(line),
  'destructured-orgId': destructuredOrgId,
  'x-org-id-any-case': (line) => /x-org-id/i.test(line),
  'x-tenant-id-any-case': (line) => /x-tenant-id/i.test(line),
  attendanceOrgId: (line) => /attendanceorgid/i.test(line),
}
export const DISCOVERY_FORMS = ['bracket-orgId', 'destructured-orgId', 'x-org-id-any-case', 'x-tenant-id-any-case']

// A source: the working tree, optionally overlaid in memory (path -> text, or null for a deletion).
// Tests use the overlay to measure a mutated tree without touching any file.
export function createSource(root, overlay = {}) {
  if (root && typeof root === 'object' && typeof root.readText === 'function') return root
  const readText = (rel) => {
    if (Object.prototype.hasOwnProperty.call(overlay, rel)) {
      if (overlay[rel] === null) throw new Error(`overlay deleted ${rel}`)
      return overlay[rel].replace(/\r\n/g, '\n')
    }
    return readFileSync(path.join(root, rel), 'utf8').replace(/\r\n/g, '\n')
  }
  const walk = (rel) => {
    const out = []
    for (const name of readdirSync(path.join(root, rel)).sort()) {
      if (name === 'node_modules') continue
      const child = `${rel}/${name}`
      const stat = lstatSync(path.join(root, child))
      if (stat.isSymbolicLink()) throw new Error(`AOI ratchet refuses a symbolic link inside a scan root: ${child}`)
      if (stat.isDirectory()) out.push(...walk(child))
      else out.push(child)
    }
    return out
  }
  const files = (dir) => {
    const set = new Set(walk(dir))
    for (const [rel, text] of Object.entries(overlay)) {
      if (!rel.startsWith(`${dir}/`) || rel.split('/').includes('node_modules')) continue
      if (text === null) set.delete(rel)
      else set.add(rel)
    }
    return [...set].sort()
  }
  return { root, readText, files }
}

export function countLines(text, token) {
  let count = 0
  for (const line of text.split('\n')) if (line.includes(token)) count += 1
  return count
}

export function countForm(text, form) {
  const detector = FORMS[form]
  if (!detector) throw new Error(`unknown form ${form}`)
  const lines = text.split('\n')
  const mask = codeMask(lines)
  let count = 0
  lines.forEach((line, index) => { if (mask[index] && detector(line, index, lines)) count += 1 })
  return count
}

// For each line, true when it carries code (see the header for what a genuine comment is).
export function codeMask(lines) {
  let inBlock = false
  return lines.map((line) => {
    let rest = line
    for (;;) {
      if (inBlock) {
        const end = rest.indexOf('*/')
        if (end < 0) return false
        inBlock = false
        rest = rest.slice(end + 2)
        continue
      }
      const trimmed = rest.trim()
      if (trimmed === '' || trimmed.startsWith('//')) return false
      if (!trimmed.startsWith('/*')) return true
      const end = trimmed.indexOf('*/', 2)
      if (end < 0) {
        inBlock = true
        return false
      }
      rest = trimmed.slice(end + 2)
    }
  })
}

export function isCommentLine(line) {
  return !codeMask([line])[0] && line.trim() !== ''
}

export function listPluginFiles(rootOrSource, exclusions = []) {
  const source = createSource(rootOrSource)
  return source.files(PLUGIN_DIR).filter((rel) => /\.(?:c|m)?js$/.test(rel) && !exclusions.includes(rel))
}

export function pluginGroupFiles(rootOrSource, group, exclusions = []) {
  const all = listPluginFiles(rootOrSource, exclusions)
  if (group === 'ix') return all.filter((rel) => rel === PLUGIN_INDEX)
  if (group === 'lib') return all.filter((rel) => rel.startsWith(`${PLUGIN_LIB_DIR}/`))
  if (group === 'rest') return all.filter((rel) => rel !== PLUGIN_INDEX && !rel.startsWith(`${PLUGIN_LIB_DIR}/`))
  throw new Error(`unknown plugin group ${group}`)
}

export function listCoreFiles(rootOrSource) {
  const source = createSource(rootOrSource)
  return source.files(CORE_SRC_DIR)
    .filter((rel) => /\.(ts|js|cjs|mjs)$/.test(rel))
    .filter((rel) => !/\.test\.|\.spec\.|__tests__/.test(rel))
    .filter((rel) => !rel.startsWith(`${CORE_SRC_DIR}/db/migrations/`))
    .filter((rel) => rel !== `${CORE_SRC_DIR}/db/types.ts`)
}

const coreKey = (rel) => rel.slice(CORE_SRC_DIR.length + 1)

export function discoverCoreFiles(rootOrSource, discoveryTokens, discoveryForms = []) {
  const source = createSource(rootOrSource)
  return listCoreFiles(source)
    .filter((rel) => {
      const text = source.readText(rel)
      if (!text.includes('attendance_')) return false
      return discoveryTokens.some((token) => text.includes(token))
        || discoveryForms.some((form) => countForm(text, form) > 0)
    })
    .map(coreKey)
    .sort()
}

function countRow(texts, tokens, { keepZero }) {
  const row = {}
  for (const token of tokens) {
    const count = texts.reduce((sum, text) => sum + countLines(text, token), 0)
    if (keepZero || count > 0) row[token] = count
  }
  return row
}

function countFormRow(texts, forms, { keepZero }) {
  const row = {}
  for (const form of forms) {
    const count = texts.reduce((sum, text) => sum + countForm(text, form), 0)
    if (keepZero || count > 0) row[form] = count
  }
  return row
}

// Code lines with any of the six seal tokens.
export function sealLines(rootOrSource, group, exclusions = []) {
  const source = createSource(rootOrSource)
  const out = []
  for (const file of pluginGroupFiles(source, group, exclusions)) {
    const lines = source.readText(file).split('\n')
    const mask = codeMask(lines)
    lines.forEach((line, index) => {
      if (!mask[index]) return
      const tokens = SEAL_TOKENS.filter((token) => line.includes(token))
      if (tokens.length > 0) out.push({ file, line: index + 1, text: line.trim(), tokens, lines })
    })
  }
  return out
}

function enclosingFunction(lines, lineNumber) {
  for (let i = lineNumber - 1; i >= 0; i -= 1) {
    const match = /^\s*(?:async\s+)?function\s+([A-Za-z_$][\w$]*)\s*\(/.exec(lines[i])
    if (match) return match[1]
  }
  return null
}

// Anchors each `stays` entry to the source and counts, per token and group, the lines that must go.
export function measureSeal(rootOrSource, seal, exclusions = []) {
  const source = createSource(rootOrSource)
  const problems = []
  const goes = {}
  for (const group of PLUGIN_GROUPS) {
    const lines = sealLines(source, group, exclusions)
    const claimed = new Set()
    for (const entry of seal.stays.filter((stay) => stay.group === group)) {
      const matches = lines.filter((line) => line.file === entry.file && line.text === entry.text)
      const expected = entry.count ?? 1
      if (matches.length !== expected) {
        problems.push(`seal stays entry not anchored: ${entry.file} "${entry.text}" matches ${matches.length}, expected ${expected}`)
        continue
      }
      for (const match of matches) {
        if (entry.function && enclosingFunction(match.lines, match.line) !== entry.function) {
          problems.push(`seal stays entry ${entry.file}:${match.line} is not inside function ${entry.function}`)
        }
        const tokens = [...match.tokens].sort()
        if (JSON.stringify(tokens) !== JSON.stringify([...entry.tokens].sort())) {
          problems.push(`seal stays entry ${entry.file}:${match.line} carries tokens ${tokens.join(', ')}, pinned ${entry.tokens.join(', ')}`)
        }
        claimed.add(`${match.file}:${match.line}`)
      }
    }
    goes[group] = {}
    for (const token of SEAL_TOKENS) {
      goes[group][token] = lines.filter((line) => line.tokens.includes(token) && !claimed.has(`${line.file}:${line.line}`)).length
    }
  }
  for (const entry of seal.stays) {
    if (!PLUGIN_GROUPS.includes(entry.group)) problems.push(`seal stays entry has an unknown group: ${entry.group}`)
  }
  return { goes, problems }
}

export function measure(rootOrSource, tokens, exclusions = []) {
  const source = createSource(rootOrSource)
  const discovery = discoverCoreFiles(source, tokens.discovery, tokens.discoveryForms ?? [])
  const plugin = {}
  const forms = {}
  for (const group of PLUGIN_GROUPS) {
    const texts = pluginGroupFiles(source, group, exclusions).map((rel) => source.readText(rel))
    plugin[group] = countRow(texts, tokens.plugin, { keepZero: true })
    forms[group] = countFormRow(texts, tokens.forms ?? [], { keepZero: true })
  }
  const core = {}
  const coreExtra = {}
  const coreForms = {}
  for (const key of discovery) {
    const text = source.readText(`${CORE_SRC_DIR}/${key}`)
    core[key] = countRow([text], tokens.core, { keepZero: false })
    coreExtra[key] = countRow([text], tokens.coreExtra, { keepZero: false })
    coreForms[key] = countFormRow([text], tokens.forms ?? [], { keepZero: false })
  }
  return { plugin, forms, core, coreExtra, coreForms, discovery }
}

// cells as a flat map "<table>|<row>|<token>" -> count (absent rows/tokens read as 0 when listed)
function flatten(measured, tokens) {
  const cells = new Map()
  for (const group of PLUGIN_GROUPS) {
    for (const token of tokens.plugin ?? []) cells.set(`plugin.${group}|${token}`, measured.plugin?.[group]?.[token] ?? 0)
    for (const form of tokens.forms ?? []) cells.set(`forms.${group}|${form}`, measured.forms?.[group]?.[form] ?? 0)
  }
  for (const [table, list] of [['core', 'core'], ['coreExtra', 'coreExtra'], ['coreForms', 'forms']]) {
    for (const [file, row] of Object.entries(measured[table] ?? {})) {
      for (const token of tokens[list] ?? []) cells.set(`${table}|${file}|${token}`, row[token] ?? 0)
    }
  }
  return cells
}

function findWaiver(waivers, cell, from, to) {
  return (waivers ?? []).find((waiver) =>
    waiver.cell === cell
    && waiver.from === from
    && waiver.to === to
    && Array.isArray(waiver.lines) && waiver.lines.length > 0
    && typeof waiver.reason === 'string' && waiver.reason.trim().length > 0)
}

const stayKey = (stay) => JSON.stringify([stay.group, stay.file, stay.text, stay.function ?? null, [...(stay.tokens ?? [])].sort()])

/**
 * Compares what HEAD measures with the pins at the merge base. Rises, removals, discovery and
 * exclusion additions need a waiver; seal distances never rise; new seal targets need a seal waiver.
 * `sealSource` (the HEAD source) anchors seal waivers; without it a seal waiver cannot be honoured.
 */
export function compareWithBase({ basePins, headPins, measured, sealGoes, sealSource }) {
  const violations = []
  const waivers = headPins.waivers ?? []
  for (const table of ['plugin', 'core', 'coreExtra', 'discovery', 'forms', 'discoveryForms']) {
    for (const token of basePins.tokens?.[table] ?? []) {
      if (!(headPins.tokens?.[table] ?? []).includes(token)) {
        const cell = `tokens|${table}|${token}`
        if (!findWaiver(waivers, cell, 'listed', 'removed')) violations.push(`token removed from the ${table} list: ${token}`)
      }
    }
  }
  for (const file of measured.discovery) {
    if (!(basePins.discovery ?? []).includes(file)) {
      const cell = `discovery|${file}`
      if (!findWaiver(waivers, cell, 'absent', 'present')) violations.push(`core file joined the discovery set: ${file}`)
    }
  }
  for (const rel of headPins.exclusions ?? []) {
    if (!(basePins.exclusions ?? []).includes(rel)) {
      const cell = `exclusions|${rel}`
      if (!findWaiver(waivers, cell, 'absent', 'present')) violations.push(`path joined the scan exclusions: ${rel}`)
    }
  }
  const base = flatten(basePins, basePins.tokens ?? {})
  const head = flatten(measured, headPins.tokens)
  for (const [cell, headValue] of head) {
    const baseValue = base.get(cell) ?? 0
    if (headValue > baseValue && !findWaiver(waivers, cell, baseValue, headValue)) {
      violations.push(`cell rose ${baseValue} -> ${headValue}: ${cell}`)
    }
  }
  if (sealGoes) {
    for (const group of PLUGIN_GROUPS) {
      for (const token of SEAL_TOKENS) {
        const baseValue = basePins.seal?.goes?.[group]?.[token] ?? 0
        const headValue = sealGoes[group]?.[token] ?? 0
        if (headValue > baseValue) violations.push(`seal distance rose ${baseValue} -> ${headValue}: seal.goes.${group}|${token} (no waiver path)`)
      }
    }
  }
  const baseStays = new Map()
  for (const stay of basePins.seal?.stays ?? []) baseStays.set(stayKey(stay), (baseStays.get(stayKey(stay)) ?? 0) + (stay.count ?? 1))
  const sealWaivers = headPins.sealWaivers ?? []
  for (const stay of headPins.seal?.stays ?? []) {
    const covered = baseStays.get(stayKey(stay)) ?? 0
    if ((stay.count ?? 1) <= covered) continue
    const label = `${stay.group} ${stay.file} "${stay.text}"`
    const waiver = sealWaivers.find((entry) => entry.file === stay.file && entry.text === stay.text)
    if (!waiver) {
      violations.push(`seal stays entry added without a seal waiver: ${label}`)
      continue
    }
    if (typeof waiver.reason !== 'string' || waiver.reason.trim().length < SEAL_WAIVER_MIN_REASON) {
      violations.push(`seal waiver reason shorter than ${SEAL_WAIVER_MIN_REASON} characters: ${label}`)
      continue
    }
    const anchored = sealSource
      && PLUGIN_GROUPS.some((group) => sealLines(sealSource, group, headPins.exclusions ?? [])
        .some((line) => line.file === waiver.file && line.text === waiver.text))
    if (!anchored) violations.push(`seal waiver not anchored to a code line: ${label}`)
  }
  return violations
}

export function readPinsFile(root) {
  return JSON.parse(readFileSync(path.join(root, PINS_PATH), 'utf8').replace(/\r\n/g, '\n'))
}

// Differences between the pin file and what the source measures (the unit test's exact check).
export function diffPins(pins, measured, sealGoes) {
  const differences = []
  const expect = (label, pinned, actual) => {
    if (JSON.stringify(pinned) !== JSON.stringify(actual)) differences.push(`${label}: pinned ${JSON.stringify(pinned)}, measured ${JSON.stringify(actual)}`)
  }
  for (const group of PLUGIN_GROUPS) {
    expect(`plugin.${group}`, pins.plugin?.[group] ?? null, measured.plugin[group])
    expect(`forms.${group}`, pins.forms?.[group] ?? null, measured.forms[group])
  }
  expect('discovery', pins.discovery, measured.discovery)
  const files = new Set([...Object.keys(pins.core ?? {}), ...Object.keys(measured.core)])
  for (const file of [...files].sort()) {
    expect(`core|${file}`, pins.core?.[file] ?? null, measured.core[file] ?? null)
    expect(`coreExtra|${file}`, pins.coreExtra?.[file] ?? null, measured.coreExtra[file] ?? null)
    expect(`coreForms|${file}`, pins.coreForms?.[file] ?? null, measured.coreForms[file] ?? null)
  }
  if (sealGoes) expect('seal.goes', pins.seal?.goes ?? null, sealGoes)
  return differences
}

// The pin file with its measured parts replaced; tokens, rules, stays, waivers and exclusions kept.
export function buildPins(rootOrSource, pins) {
  const source = createSource(rootOrSource)
  const exclusions = pins.exclusions ?? []
  const measured = measure(source, pins.tokens, exclusions)
  const seal = measureSeal(source, pins.seal, exclusions)
  return {
    pins: {
      ...pins,
      plugin: measured.plugin,
      forms: measured.forms,
      core: measured.core,
      coreExtra: measured.coreExtra,
      coreForms: measured.coreForms,
      discovery: measured.discovery,
      seal: { ...pins.seal, goes: seal.goes },
    },
    problems: seal.problems,
  }
}

// The text `pin` writes; refuses (throws) while any seal stays entry is not anchored to the source.
export function renderPins(rootOrSource, pins) {
  const { pins: next, problems } = buildPins(rootOrSource, pins)
  if (problems.length > 0) throw new Error(`seal problems, pin file not written:\n${problems.map((p) => `  - ${p}`).join('\n')}`)
  return `${JSON.stringify(next, null, 2)}\n`
}

export function defaultGit(root) {
  return (args) => execFileSync('git', args, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
}

/**
 * Reads the pin file at a tree-ish. Returns {status: 'absent'} only when git lists neither the pin
 * file nor the ratchet script there; {status: 'present', pins} when it parses; otherwise
 * {status: 'error', reason} (fail closed): git failing, a shallow clone, the script present without
 * the pin file, a non-blob entry, an unreadable object or an unparsable file.
 */
export function readBasePins(treeish, git) {
  try {
    if (git(['rev-parse', '--is-shallow-repository']) === 'true') return { status: 'error', reason: 'shallow clone (fetch full history)' }
    const listed = git(['ls-tree', treeish, '--', PINS_PATH, SCRIPT_PATH])
    const entries = listed === '' ? [] : listed.split('\n').map((row) => {
      const [meta, name] = row.split('\t')
      const [, type, oid] = meta.split(' ')
      return { type, oid, name }
    })
    const pinEntry = entries.find((entry) => entry.name === PINS_PATH)
    if (!pinEntry) {
      if (entries.some((entry) => entry.name === SCRIPT_PATH)) {
        return { status: 'error', reason: 'the ratchet script exists at the base but the pin file does not' }
      }
      return { status: 'absent' }
    }
    if (pinEntry.type !== 'blob') return { status: 'error', reason: `the pin path is a ${pinEntry.type}, not a file` }
    const text = git(['cat-file', 'blob', pinEntry.oid])
    try {
      return { status: 'present', pins: JSON.parse(text) }
    } catch {
      return { status: 'error', reason: 'the base pin file does not parse' }
    }
  } catch {
    return { status: 'error', reason: 'git could not read the base tree' }
  }
}

/**
 * What `compare` checks once the base is read: the HEAD pins equal the source, the seal stays are
 * anchored, and (unless the base has no pin file) the base comparison. `base` is readBasePins output.
 */
export function evaluate({ source, headPins, base }) {
  if (base.status === 'error') return { problems: [`cannot read the base pin file: ${base.reason}`], bootstrap: false }
  const exclusions = headPins.exclusions ?? []
  const measured = measure(source, headPins.tokens, exclusions)
  const seal = measureSeal(source, headPins.seal, exclusions)
  const stale = diffPins(headPins, measured, seal.goes)
  const problems = [...seal.problems, ...stale.map((line) => `pin file out of date: ${line}`)]
  if (base.status === 'absent') return { problems, bootstrap: true }
  problems.push(...compareWithBase({ basePins: base.pins, headPins, measured, sealGoes: seal.goes, sealSource: source }))
  return { problems, bootstrap: false }
}

function main(argv) {
  const command = argv[0]
  const root = defaultGit(process.cwd())(['rev-parse', '--show-toplevel'])
  const git = defaultGit(root)
  const headPins = readPinsFile(root)
  const exclusions = headPins.exclusions ?? []
  if (command === 'measure') {
    const measured = measure(root, headPins.tokens, exclusions)
    const seal = measureSeal(root, headPins.seal, exclusions)
    process.stdout.write(`${JSON.stringify({ ...measured, seal: { goes: seal.goes, problems: seal.problems } }, null, 2)}\n`)
    return 0
  }
  if (command === 'pin') {
    let text
    try {
      text = renderPins(root, headPins)
    } catch (error) {
      process.stderr.write(`AOI ratchet: ${error.message}\n`)
      return 1
    }
    writeFileSync(path.join(root, PINS_PATH), text)
    process.stdout.write(`AOI ratchet: wrote ${PINS_PATH}\n`)
    return 0
  }
  if (command !== 'compare') {
    process.stderr.write('usage: attendance-org-isolation-ratchet.mjs measure | pin | compare --base <revision>\n')
    return 2
  }
  const baseIndex = argv.indexOf('--base')
  const baseRevision = baseIndex >= 0 ? argv[baseIndex + 1] : ''
  let mergeBase = ''
  try {
    if (!baseRevision) throw new Error('missing')
    git(['rev-parse', '--verify', `${baseRevision}^{commit}`])
    mergeBase = git(['merge-base', baseRevision, 'HEAD'])
  } catch {
    process.stderr.write('AOI ratchet: the base revision or the merge base cannot be resolved; failing closed (fetch full history).\n')
    return 1
  }
  if (!mergeBase) {
    process.stderr.write('AOI ratchet: empty merge base; failing closed.\n')
    return 1
  }
  const base = readBasePins(mergeBase, git)
  if (base.status === 'error') {
    process.stderr.write(`AOI ratchet: cannot read the pin file at the merge base ${mergeBase.slice(0, 12)}: ${base.reason}; failing closed.\n`)
    return 1
  }
  const { problems, bootstrap } = evaluate({ source: createSource(root), headPins, base })
  if (bootstrap) {
    process.stdout.write(`AOI ratchet: no pin file and no ratchet script at the merge base ${mergeBase.slice(0, 12)} (this change introduces them); checked HEAD pins only.\n`)
  }
  if (problems.length > 0) {
    process.stderr.write(`AOI ratchet: ${problems.length} problem(s) against merge base ${mergeBase.slice(0, 12)}:\n`)
    for (const problem of problems) process.stderr.write(`  - ${problem}\n`)
    return 1
  }
  process.stdout.write(`AOI ratchet: OK against merge base ${mergeBase.slice(0, 12)}.\n`)
  return 0
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = main(process.argv.slice(2))
}
