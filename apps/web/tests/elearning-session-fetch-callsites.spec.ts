/**
 * Classroom session-binding guard (review of #7155, finding 5).
 *
 * Every e-learning service function that takes `send: typeof apiFetch` defaults it to the plain
 * `apiFetch`. A view that drops the argument therefore still compiles and still works, but its request
 * goes out under whatever session is current when it is sent, not the one the page loaded under: after
 * an organization switch in another tab, a write meant for the old organization lands in the new one.
 * Behavioural specs cover only some of these calls (removing the bound fetch from the admin view's
 * direct assignment left 109 tests green), so this guard reads the source instead:
 *
 *   1. it finds every exported service function in `src/services/elearning*.ts` with a
 *      `send: typeof apiFetch` parameter, and where that parameter sits;
 *   2. every other mention of such a function in `src/` outside import declarations must be a direct
 *      call (no passing it around by value), and the argument in the `send` position must be a
 *      session-bound fetch: `<draft>.fetch`, the fetch of a `useElearningDraft()` session.
 *
 * The exact counts are pinned so the scan cannot quietly go blind. A new service function or call
 * site changes them: check it passes the draft's fetch, then update the numbers.
 */
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join, relative, resolve, sep } from 'node:path'
import { describe, expect, it } from 'vitest'

const SRC_ROOT = resolve(__dirname, '../src')
const SERVICE_FILE = /^services\/elearning[A-Za-z]*\.ts$/
const BOUND_FETCH = /^[A-Za-z_$][\w$]*\.fetch$/
const SEND_PARAM = /^send\s*:\s*typeof\s+apiFetch\b/
const EXPECTED_FUNCTIONS = 54
const EXPECTED_CALL_SITES = 60

function listSourceFiles(dir: string): string[] {
  const out: string[] = []
  for (const name of readdirSync(dir)) {
    const full = join(dir, name)
    if (statSync(full).isDirectory()) out.push(...listSourceFiles(full))
    else if (name.endsWith('.ts') || name.endsWith('.vue')) out.push(full)
  }
  return out
}

/** Index of the parenthesis that closes the one at `open`, skipping string and template literals. */
function closeParen(text: string, open: number): number {
  let depth = 0
  let quote: string | null = null
  for (let i = open; i < text.length; i++) {
    const ch = text[i]
    if (quote) {
      if (ch === '\\') i++
      else if (ch === quote) quote = null
      continue
    }
    if (ch === '"' || ch === "'" || ch === '`') quote = ch
    else if (ch === '(') depth++
    else if (ch === ')' && --depth === 0) return i
  }
  return -1
}

/** Split an argument or parameter list at its top-level commas. */
function splitTopLevel(text: string): string[] {
  const parts: string[] = []
  let depth = 0
  let start = 0
  let quote: string | null = null
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]
    if (quote) {
      if (ch === '\\') i++
      else if (ch === quote) quote = null
      continue
    }
    if (ch === '"' || ch === "'" || ch === '`') quote = ch
    else if ('([{'.includes(ch)) depth++
    else if (')]}'.includes(ch)) depth--
    else if (ch === ',' && depth === 0) {
      parts.push(text.slice(start, i).trim())
      start = i + 1
    }
  }
  const last = text.slice(start).trim()
  if (last) parts.push(last)
  return parts
}

/** Session-aware functions declared in one service file: name -> index of the `send` parameter. */
function sessionAwareFunctions(text: string): Map<string, number> {
  const found = new Map<string, number>()
  const declaration = /export\s+(?:async\s+)?function\s+([A-Za-z_$][\w$]*)\s*\(|export\s+const\s+([A-Za-z_$][\w$]*)\s*=\s*(?:async\s*)?\(/g
  for (const match of text.matchAll(declaration)) {
    const open = match.index! + match[0].length - 1
    const params = splitTopLevel(text.slice(open + 1, closeParen(text, open)))
    const index = params.findIndex((param) => SEND_PARAM.test(param))
    if (index >= 0) found.set(match[1] ?? match[2], index)
  }
  return found
}

/** Blank out import declarations, keeping line numbers. */
function withoutImports(text: string): string {
  return text.replace(/^[ \t]*import\s[^'"]*?\sfrom\s*['"][^'"\n]*['"]/gm, (block) => block.replace(/[^\n]/g, ' '))
}

interface Finding { file: string; line: number; text: string }

/** Every mention of a session-aware function in `text`: direct calls with their send argument, or not. */
function scanUses(file: string, text: string, functions: ReadonlyMap<string, number>) {
  const calls: Array<Finding & { send: string | undefined }> = []
  const notCalls: Finding[] = []
  const body = withoutImports(text)
  for (const [name, index] of functions) {
    for (const match of body.matchAll(new RegExp(`(?<![\\w$.])${name.replace(/\$/g, '\\$')}\\b`, 'g'))) {
      const at = match.index!
      const line = body.slice(0, at).split('\n').length
      const open = at + name.length
      if (body[open] !== '(') {
        notCalls.push({ file, line, text: body.split('\n')[line - 1].trim() })
        continue
      }
      const args = splitTopLevel(body.slice(open + 1, closeParen(body, open)))
      calls.push({ file, line, text: `${name}(${args.join(', ')})`.slice(0, 160), send: args[index] })
    }
  }
  return { calls, notCalls }
}

function scanSource() {
  const files = listSourceFiles(SRC_ROOT).map((full) => ({
    rel: relative(SRC_ROOT, full).split(sep).join('/'),
    text: readFileSync(full, 'utf8'),
  }))
  const functions = new Map<string, number>()
  for (const file of files.filter((entry) => SERVICE_FILE.test(entry.rel))) {
    for (const [name, index] of sessionAwareFunctions(file.text)) functions.set(name, index)
  }
  const calls: Array<Finding & { send: string | undefined }> = []
  const notCalls: Finding[] = []
  for (const file of files.filter((entry) => !SERVICE_FILE.test(entry.rel))) {
    const uses = scanUses(file.rel, file.text, functions)
    calls.push(...uses.calls)
    notCalls.push(...uses.notCalls)
  }
  return { functions, calls, notCalls }
}

describe('e-learning service calls carry the session-bound fetch', () => {
  it('the scanner is not blind: it finds the send position and flags a missing or unbound fetch', () => {
    const functions = sessionAwareFunctions([
      'export async function writeThing(id: string, body: Body, send: typeof apiFetch = apiFetch) {}',
      'export const readThing = (send: typeof apiFetch = apiFetch) => request(send)',
      'export function plain(id: string) {}',
    ].join('\n'))
    expect([...functions]).toEqual([['writeThing', 2], ['readThing', 0]])
    const source = [
      "import { writeThing, readThing } from '../services/elearningThing'",
      'await writeThing(id, { a: [1, 2], b: f(x, y) }, draftSession.fetch)',
      'await writeThing(id, body)',
      'await writeThing(id, body, apiFetch)',
      'const loader = readThing',
    ].join('\n')
    const { calls, notCalls } = scanUses('Thing.vue', source, functions)
    expect(calls.map((call) => [call.line, call.send])).toEqual([[2, 'draftSession.fetch'], [3, undefined], [4, 'apiFetch']])
    expect(calls.filter((call) => !BOUND_FETCH.test(call.send ?? '')).map((call) => call.line)).toEqual([3, 4])
    expect(notCalls.map((use) => use.line)).toEqual([5])
  })

  const { functions, calls, notCalls } = scanSource()

  it(`finds the ${EXPECTED_FUNCTIONS} session-aware service functions and their ${EXPECTED_CALL_SITES} call sites`, () => {
    expect(functions.size).toBe(EXPECTED_FUNCTIONS)
    expect(calls).toHaveLength(EXPECTED_CALL_SITES)
  })

  it('every call passes a session-bound fetch in the send position', () => {
    const unbound = calls
      .filter((call) => !BOUND_FETCH.test(call.send ?? ''))
      .map((call) => `${call.file}:${call.line} ${call.text}`)
    expect(unbound).toEqual([])
  })

  it('no session-aware function is used other than by a direct call', () => {
    expect(notCalls.map((use) => `${use.file}:${use.line} ${use.text}`)).toEqual([])
  })
})
