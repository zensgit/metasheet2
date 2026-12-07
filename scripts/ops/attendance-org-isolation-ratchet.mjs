#!/usr/bin/env node
// Attendance org isolation (AOI) ratchet and discovery guard — ADR census-and-adr v3.1 §1.2, slice AOI-0.
//
// Cells are "number of lines containing the token" (a line with two tokens counts once per token):
//   plugin.ix   23 tokens over plugins/plugin-attendance/index.cjs
//   plugin.lib  23 tokens over the non-test plugins/plugin-attendance/lib/*.cjs
//   core        15 tokens over the 15 classified core files (the discovery set)
//   coreExtra   `getOrgId(` over the same 15 files (an AOI-0 addition: the ADR's mutation 1 names core
//               as one of the three groups, but its core token list has no `getOrgId(`)
// Discovery: core source files (no tests, migrations or src/db/types.ts) that mention `attendance_`
// and any of the 13 discovery tokens. The set must equal the pinned 15 files.
// Seal targets (ADR §1.2 / §3.4): for the six v3.1 plugin tokens, the code lines that remain when
// AOI-10 seals; every other non-comment line with those tokens is a route-level read that must go.
//
// The unit test (packages/core-backend/tests/unit/attendance-org-isolation-ratchet.test.ts) asserts
// the pins equal the source exactly. The `compare` command (CI, workflow
// attendance-org-isolation-ratchet.yml) measures HEAD against the pins at the merge base: any cell
// rising, any token or file leaving the lists, or any file joining the discovery set is red unless the
// HEAD pin file carries a waiver for exactly that change, with line numbers and a reason.
// Output is values-free: counts, token literals, repository paths and line numbers only.

import { execFileSync } from 'node:child_process'
import { readFileSync, readdirSync, statSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

export const PINS_PATH = 'packages/core-backend/tests/unit/attendance-org-isolation-ratchet.pins.json'
export const PLUGIN_INDEX = 'plugins/plugin-attendance/index.cjs'
export const PLUGIN_LIB_DIR = 'plugins/plugin-attendance/lib'
export const CORE_SRC_DIR = 'packages/core-backend/src'
export const SEAL_TOKENS = ['body?.orgId', 'query?.orgId', 'body.orgId', 'query.orgId', '.tenantId', 'getOrgId']

const readText = (root, rel) => readFileSync(path.join(root, rel), 'utf8').replace(/\r\n/g, '\n')

export function countLines(text, token) {
  let count = 0
  for (const line of text.split('\n')) if (line.includes(token)) count += 1
  return count
}

export function isCommentLine(line) {
  const trimmed = line.trim()
  return trimmed.startsWith('//') || trimmed.startsWith('*') || trimmed.startsWith('/*')
}

export function listPluginLibFiles(root) {
  return readdirSync(path.join(root, PLUGIN_LIB_DIR))
    .filter((name) => name.endsWith('.cjs') && !name.includes('.test.'))
    .sort()
    .map((name) => `${PLUGIN_LIB_DIR}/${name}`)
}

function walk(root, rel) {
  const out = []
  for (const name of readdirSync(path.join(root, rel)).sort()) {
    const child = `${rel}/${name}`
    if (statSync(path.join(root, child)).isDirectory()) out.push(...walk(root, child))
    else out.push(child)
  }
  return out
}

export function listCoreFiles(root) {
  return walk(root, CORE_SRC_DIR)
    .filter((rel) => /\.(ts|js|cjs|mjs)$/.test(rel))
    .filter((rel) => !/\.test\.|\.spec\.|__tests__/.test(rel))
    .filter((rel) => !rel.startsWith(`${CORE_SRC_DIR}/db/migrations/`))
    .filter((rel) => rel !== `${CORE_SRC_DIR}/db/types.ts`)
}

const coreKey = (rel) => rel.slice(CORE_SRC_DIR.length + 1)

export function discoverCoreFiles(root, discoveryTokens) {
  return listCoreFiles(root)
    .filter((rel) => {
      const text = readText(root, rel)
      return text.includes('attendance_') && discoveryTokens.some((token) => text.includes(token))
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

// Lines with any of the six seal tokens, outside comments.
export function sealLines(root, group) {
  const files = group === 'ix' ? [PLUGIN_INDEX] : listPluginLibFiles(root)
  const out = []
  for (const file of files) {
    const lines = readText(root, file).split('\n')
    lines.forEach((line, index) => {
      if (isCommentLine(line)) return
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
export function measureSeal(root, seal) {
  const problems = []
  const goes = {}
  for (const group of ['ix', 'lib']) {
    const lines = sealLines(root, group)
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
  return { goes, problems }
}

export function measure(root, tokens) {
  const ixText = readText(root, PLUGIN_INDEX)
  const libTexts = listPluginLibFiles(root).map((rel) => readText(root, rel))
  const discovery = discoverCoreFiles(root, tokens.discovery)
  const core = {}
  const coreExtra = {}
  for (const key of discovery) {
    const text = readText(root, `${CORE_SRC_DIR}/${key}`)
    core[key] = countRow([text], tokens.core, { keepZero: false })
    coreExtra[key] = countRow([text], tokens.coreExtra, { keepZero: false })
  }
  return {
    plugin: {
      ix: countRow([ixText], tokens.plugin, { keepZero: true }),
      lib: countRow(libTexts, tokens.plugin, { keepZero: true }),
    },
    core,
    coreExtra,
    discovery,
  }
}

// cells as a flat map "<table>|<row>|<token>" -> count (absent rows/tokens read as 0 when listed)
function flatten(measured, tokens) {
  const cells = new Map()
  for (const group of ['ix', 'lib']) {
    for (const token of tokens.plugin) cells.set(`plugin.${group}|${token}`, measured.plugin[group]?.[token] ?? 0)
  }
  for (const table of ['core', 'coreExtra']) {
    for (const [file, row] of Object.entries(measured[table] ?? {})) {
      for (const token of tokens[table]) cells.set(`${table}|${file}|${token}`, row[token] ?? 0)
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

/**
 * Compares what HEAD measures with the pins at the merge base. Only rises, removals and discovery
 * additions are violations; each needs a waiver in the HEAD pin file naming the cell, the two
 * values, the lines and a reason.
 */
export function compareWithBase({ basePins, headPins, measured }) {
  const violations = []
  const waivers = headPins.waivers ?? []
  for (const table of ['plugin', 'core', 'coreExtra', 'discovery']) {
    for (const token of basePins.tokens[table] ?? []) {
      if (!(headPins.tokens[table] ?? []).includes(token)) {
        const cell = `tokens|${table}|${token}`
        if (!findWaiver(waivers, cell, 'listed', 'removed')) violations.push(`token removed from the ${table} list: ${token}`)
      }
    }
  }
  for (const file of measured.discovery) {
    if (!basePins.discovery.includes(file)) {
      const cell = `discovery|${file}`
      if (!findWaiver(waivers, cell, 'absent', 'present')) violations.push(`core file joined the discovery set: ${file}`)
    }
  }
  const base = flatten(basePins, basePins.tokens)
  const head = flatten(measured, headPins.tokens)
  for (const [cell, headValue] of head) {
    const baseValue = base.get(cell) ?? 0
    if (headValue > baseValue && !findWaiver(waivers, cell, baseValue, headValue)) {
      violations.push(`cell rose ${baseValue} -> ${headValue}: ${cell}`)
    }
  }
  return violations
}

export function readPinsFile(root) {
  return JSON.parse(readText(root, PINS_PATH))
}

// Differences between the pin file and what the source measures (the unit test's exact check).
export function diffPins(pins, measured, sealGoes) {
  const differences = []
  const expect = (label, pinned, actual) => {
    if (JSON.stringify(pinned) !== JSON.stringify(actual)) differences.push(`${label}: pinned ${JSON.stringify(pinned)}, measured ${JSON.stringify(actual)}`)
  }
  expect('plugin.ix', pins.plugin.ix, measured.plugin.ix)
  expect('plugin.lib', pins.plugin.lib, measured.plugin.lib)
  expect('discovery', pins.discovery, measured.discovery)
  const files = new Set([...Object.keys(pins.core), ...Object.keys(measured.core)])
  for (const file of [...files].sort()) {
    expect(`core|${file}`, pins.core[file] ?? null, measured.core[file] ?? null)
    expect(`coreExtra|${file}`, pins.coreExtra[file] ?? null, measured.coreExtra[file] ?? null)
  }
  if (sealGoes) expect('seal.goes', pins.seal.goes, sealGoes)
  return differences
}

function git(root, args) {
  return execFileSync('git', args, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
}

function main(argv) {
  const command = argv[0]
  const root = git(process.cwd(), ['rev-parse', '--show-toplevel'])
  const headPins = readPinsFile(root)
  if (command === 'measure') {
    const measured = measure(root, headPins.tokens)
    const seal = measureSeal(root, headPins.seal)
    process.stdout.write(`${JSON.stringify({ ...measured, seal: { goes: seal.goes, problems: seal.problems } }, null, 2)}\n`)
    return 0
  }
  if (command !== 'compare') {
    process.stderr.write('usage: attendance-org-isolation-ratchet.mjs measure | compare --base <revision>\n')
    return 2
  }
  const baseIndex = argv.indexOf('--base')
  const baseRevision = baseIndex >= 0 ? argv[baseIndex + 1] : ''
  let mergeBase = ''
  try {
    if (!baseRevision) throw new Error('missing')
    git(root, ['rev-parse', '--verify', `${baseRevision}^{commit}`])
    mergeBase = git(root, ['merge-base', baseRevision, 'HEAD'])
  } catch {
    process.stderr.write('AOI ratchet: the base revision or the merge base cannot be resolved; failing closed (fetch full history).\n')
    return 1
  }
  if (!mergeBase) {
    process.stderr.write('AOI ratchet: empty merge base; failing closed.\n')
    return 1
  }
  let basePinsText = null
  try {
    basePinsText = git(root, ['show', `${mergeBase}:${PINS_PATH}`])
  } catch {
    basePinsText = null
  }
  const measured = measure(root, headPins.tokens)
  const seal = measureSeal(root, headPins.seal)
  const stale = diffPins(headPins, measured, seal.goes)
  const problems = [...seal.problems, ...stale.map((line) => `pin file out of date: ${line}`)]
  if (basePinsText === null) {
    process.stdout.write(`AOI ratchet: no pin file at the merge base ${mergeBase.slice(0, 12)} (this change introduces it); checked HEAD pins only.\n`)
  } else {
    problems.push(...compareWithBase({ basePins: JSON.parse(basePinsText), headPins, measured }))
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
