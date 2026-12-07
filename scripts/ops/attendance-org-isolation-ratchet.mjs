#!/usr/bin/env node
// Attendance org isolation (AOI) ratchet and discovery guard — ADR census-and-adr v3.1 §1.2, slice AOI-0
// (pin schema 3, AOI-0 round 2).
//
// Every scanned file is lexed (lexText below) into a code part and a comment part per line. Token
// cells count lines, split by where the token sits on the line:
//   - code cells: lines whose code part carries the token. Strings, templates and regex literals are
//     code. These cells ratchet.
//   - comment cells: lines whose comment part carries the token. A comment is `//` up to a line
//     terminator (LF, CR, U+2028, U+2029), or `/* ... */`, including one that opens after code on the
//     same line and spans lines. These cells are informational: the unit test pins them exactly, but
//     compare never reads them.
//   A line counts once per token in each part, so it can count in both. Before matching, the
//   optional chaining is also read normalized (`?.` -> `.`, `?.[` -> `[`, `?.(` -> `(`). The raw
//   spelling still counts, so `data?.orgId` counts for `.data.orgId` and `body?.orgId` for both
//   `body?.orgId` and `body.orgId`.
//   plugin.ix / pluginComments.ix      29 tokens (23 ADR + 6 request-org helpers named in seal.stays)
//                                      over plugins/plugin-attendance/index.cjs
//   plugin.lib / pluginComments.lib    the same tokens over every file under plugins/plugin-attendance/lib/, recursively
//   plugin.rest / pluginComments.rest  the same tokens over every other file under plugins/plugin-attendance/
//   core / coreComments                15 tokens over the classified core files (the discovery set)
//   coreExtra / coreExtraComments      `getOrgId(` over the same files (an AOI-0 addition: the ADR's mutation 1
//                                      names core as one of the three groups, but its core token list has no `getOrgId(`)
//   forms.<grp>, coreForms             the FORMS detectors below, over code parts only
//   lexer|<grp>, lexer|core            lexer uncertainty points (see lexText), a code cell
// Lexer. It tracks '...' and "..." strings (a backslash line continuation included), templates with
// nested `${...}`, `//` and `/* */` comments, and regex literals with classes. Whether a `/` starts a
// regex is decided by the previous significant token:
//   - division after:
//       - an identifier, a number, a string, a template or a regex;
//       - a `)` that closes an ordinary paren, or a `]`;
//       - `++`/`--`;
//       - a `!` that follows a value (a TypeScript non-null assertion).
//   - regex after:
//       - a `)` that closes `if (`, `while (`, `for (`, `for await (` or `with (`;
//       - a reserved word that starts an expression (return, typeof, instanceof, in, new, delete,
//         void, throw, case, do, else, default, extends);
//       - any other punctuator.
// Three cases cannot be decided:
//   - a `/` after a `}` that does not close a `${`;
//   - a `/` after `of`, `await` or `yield` (plain identifiers in CommonJS);
//   - an unterminated string or regex on a line.
// These are uncertainty points: they are counted in the `lexer` cell, and from the first one to the
// end of that file every comment counts as code (unsure means code). A file that ends inside a block
// comment, string, template or `${`, or with unbalanced brackets, fails the ratchet. Every scanned
// file is lexed as JavaScript, whatever its extension. A core file that cannot be lexed has no
// exclusion path. A plugin file can only be excluded through `exclusions` with a waiver; that
// includes a future markdown or binary file that does not lex.
// Not handled by the lexer:
//   - HTML-like comments (`<!--`, `-->`): counted as code;
//   - a hashbang line: code;
//   - JSX text and TypeScript-only syntax (both read as JavaScript).
// Each of these errs toward code or toward a fail-closed throw.
// Plugin file set: every file under plugins/plugin-attendance/, any extension. Node 20 requires an
// unknown extension (`.inc`, `.txt`) as CommonJS, and the plugin package.json has no `type`. The walk
// skips any `node_modules` directory (third-party code installed by pnpm, absent in CI) and refuses
// symbolic links (fail closed). Nothing else is excluded by name: a test, fixture, manifest or text
// file placed inside the plugin is scanned. The only way out is the pinned `exclusions` list (empty
// at introduction), and growing it is red at compare unless waived. The unit test checks that the
// walk equals `git ls-files` for the plugin.
// FORMS (named line detectors over the normalized code part, case-insensitive):
//   bracket-orgId                req.body['orgId'], req.query["orgId"], body?.[`orgId`]
//   destructured-orgId           `{ ... orgId ... } = <request-shaped>` on one line (nested braces included:
//                                `const { body: { orgId } } = req`), or a multi-line destructuring whose closing
//                                `} = <request-shaped>` line follows a line naming orgId. request-shaped = an
//                                optional `await`, optional opening parens, then an expression ending in req,
//                                request, body, query, params, headers or data (`parsed.data`, `(req.body)`).
//                                A line ending in `=`, `await` or `(` is joined with the next code lines (up to
//                                8), so `const { orgId } =` followed by `req.body` counts. Counted on the `=` line.
//   x-org-id-any-case            x-org-id in any letter case (`X-Org-Id`, 'X-ORG-ID')
//   x-tenant-id-any-case         x-tenant-id in any letter case
//   attendanceOrgId              the attendanceOrgId spelling (cells only; see discovery)
//   parenthesized-request-orgId  `( ... ).orgId` where the balanced parens on the same line contain
//                                req/request .body/.query/.params/.headers: `(req.query || {}).orgId`,
//                                `(req.body ?? fallback()).orgId`, `(req.body).orgId`
//   destructured-orgId and parenthesized-request-orgId ignore `;`, braces and parens inside one-line
//   string or template literals.
//   Not caught, accepted AOI-0 residuals (ADR §1.2, round-2 ruling e):
//     - aliasing first (`const b = req.body; const { orgId } = b`);
//     - destructuring in parameters;
//     - spreads;
//     - helper returns.
//   Not caught, and not covered by ruling e (known gaps of these detectors, reported with round 2):
//     - a parenthesized read whose parens span lines (`(req.query` then `|| {}).orgId` on the next line);
//     - a line break before `=` (`const { orgId }` then `= req.body` on the next line).
// Discovery: core source files (no tests, migrations or src/db/types.ts) that mention `attendance_`
// and also either name one of the 13 discovery tokens in the raw or normalized whole text, or match
// one of `tokens.discoveryForms` in code. discoveryForms is every form except attendanceOrgId, which
// ADR §1.2 defers because it would bring a 16th file. The set must equal the pins.
// Seal targets (ADR §1.2 / §3.4): for the six v3.1 plugin tokens, the code lines that remain when
// AOI-10 seals; every other line whose code part carries one of those tokens (raw spelling: the list
// names both `?.` and `.`) is a route-level read that must go (`seal.goes`). A seal line's `text` is
// the whole trimmed source line, and its enclosing function is looked up on code parts.
//
// The unit test (packages/core-backend/tests/unit/attendance-org-isolation-ratchet.test.ts) asserts
// the pins equal the source exactly, comment tables included. The `compare` command (CI, workflow
// attendance-org-isolation-ratchet.yml) measures HEAD against the pins at the merge base:
//   - any code cell rising (plugin, forms, lexer, core, coreExtra, coreForms), any token or form leaving
//     a list, any file joining the discovery set and any path joining `exclusions` is red unless the HEAD
//     pin file carries a `waivers` entry {cell, from, to, lines, reason} for exactly that change;
//   - comment cells are never compared, and a stale comment table does not fail compare (the unit test catches it);
//   - any `seal.goes` count rising is red, with no waiver;
//   - a `seal.stays` entry that is new against the base (same group, file, text, function and tokens,
//     with a count no larger) is red unless `sealWaivers` holds {file, text, reason} for it, where text
//     is the exact trimmed source line, it anchors to a seal line of that file, and reason has at
//     least SEAL_WAIVER_MIN_REASON characters.
// Base pin file: absent at the merge base (and the ratchet script absent too) bootstraps, checking
// the HEAD pins only; any git failure, a shallow clone or an unparsable base pin file fails closed.
// A base pin file whose `schema` differs from PIN_SCHEMA fails closed too (counts are not comparable
// across schemas), so a future schema change needs a reviewed bootstrap of its own.
// `pin` rewrites the measured parts of the pin file and keeps the rest:
//   - rewritten: the code and comment cells, forms, lexer, discovery and seal.goes;
//   - kept: schema, rules, tokens, stays, waivers and exclusions.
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

export const PIN_SCHEMA = 3

// Detectors see the normalized code part of a line (`?.` already rewritten, see normalizeOptionalChaining).
const REQUEST_SHAPED = String.raw`=\s*(?:await\s+)?(?:\(\s*)*(?:[\w$]+\s*\.\s*)*(?:req|request|body|query|params|headers|data)\b`
const DESTRUCTURE_ONE_LINE = new RegExp(String.raw`\{[^;]*\borgid\b[^;]*\}\s*${REQUEST_SHAPED}`, 'i')
const DESTRUCTURE_CLOSE = new RegExp(String.raw`^\s*\}\s*${REQUEST_SHAPED}`, 'i')
const DESTRUCTURE_LOOKBACK = 40
const CONTINUES = /(?:^|[^=!<>])=\s*$|\bawait\s*$|\(\s*$/
const CONTINUATION_LINES = 8

// `;`, braces and parens inside a one-line string or template replaced by spaces, so a literal cannot
// steer the structural detectors below (the rest of the literal, a quoted 'orgId' key included, stays).
const blankStrings = (line) => line.replace(/(['"`])((?:\\.|(?!\1)[^\\])*)\1/g, (_, quote, body) => `${quote}${body.replace(/[;{}()]/g, ' ')}${quote}`)

// The line, joined with the following code lines while it ends in `=`, `await` or `(`.
function withContinuation(line, index, lines) {
  let joined = line
  for (let k = index + 1; k < lines.length && k <= index + CONTINUATION_LINES && CONTINUES.test(joined); k += 1) {
    if (lines[k].trim() !== '') joined = `${joined} ${blankStrings(lines[k])}`
  }
  return joined
}

function destructuredOrgId(rawLine, index, lines) {
  const joined = withContinuation(blankStrings(rawLine), index, lines)
  if (DESTRUCTURE_ONE_LINE.test(joined)) return true
  if (!DESTRUCTURE_CLOSE.test(joined)) return false
  for (let j = index - 1; j >= 0 && j >= index - DESTRUCTURE_LOOKBACK; j -= 1) {
    const before = blankStrings(lines[j])
    if (/\borgid\b/i.test(before)) return true
    if (before.includes('{') && !before.includes('}')) return false
  }
  return false
}

const REQUEST_MEMBER = /\b(?:req|request)\s*\.\s*(?:body|query|params|headers)\b/i

function parenthesizedRequestOrgId(rawLine) {
  const line = blankStrings(rawLine)
  const reads = /\)\s*\.\s*orgid\b/gi
  for (let match = reads.exec(line); match; match = reads.exec(line)) {
    let depth = 0
    for (let k = match.index; k >= 0; k -= 1) {
      if (line[k] === ')') depth += 1
      else if (line[k] === '(' && --depth === 0) {
        if (REQUEST_MEMBER.test(line.slice(k + 1, match.index))) return true
        break
      }
    }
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
  'parenthesized-request-orgId': parenthesizedRequestOrgId,
}
export const DISCOVERY_FORMS = ['bracket-orgId', 'destructured-orgId', 'x-org-id-any-case', 'x-tenant-id-any-case', 'parenthesized-request-orgId']

// `a?.b` -> `a.b`, `a?.[k]` -> `a[k]`, `f?.(x)` -> `f(x)`; `?.5` (a conditional before a number) is kept.
export function normalizeOptionalChaining(text) {
  return text.replace(/\?\.(?=\s*[[(])/g, '').replace(/\?\.(?!\d)/g, '.')
}

// ---- the lexer: splits every line into its code part and its comment part ----

// Reserved words after which an expression (so a regex) starts.
const EXPRESSION_KEYWORDS = new Set(['return', 'typeof', 'instanceof', 'in', 'new', 'delete', 'void', 'throw', 'case', 'do', 'else', 'default', 'extends'])
// Contextual words that are keywords or plain identifiers (CommonJS allows `await`, `yield`, `of` as names):
// a `/` after them is undecidable.
const CONTEXTUAL_KEYWORDS = new Set(['of', 'await', 'yield'])
const CONTROL_KEYWORDS = new Set(['if', 'while', 'for', 'with'])
const LINE_TERMINATORS = new Set(['\n', '\r', '\u2028', '\u2029'])
const isIdentifierChar = (ch) => /[\w$#]/.test(ch) || (ch.charCodeAt(0) > 127 && !/\s/.test(ch) && ch !== '\ufeff')

/**
 * Lexes JavaScript/TypeScript text. Returns {lines: [{code, comment}], uncertain}: one entry per
 * `\n`-separated line, where `code` is the line without its comments (each comment replaced by one
 * space) and `comment` the comment text (pieces joined by `\n`). Strings, templates (with `${}`
 * nesting) and regex literals are code. A `/` after a `}` that does not close a `${` is ambiguous
 * (regex or division): it is counted in `uncertain`, read as a regex, and from there to the end of
 * the text every comment counts as code. An unterminated string or regex on a line counts as uncertain
 * the same way. Throws when the text ends inside a block comment, a string, a template or `${`, or with
 * unbalanced brackets.
 */
export function lexText(text) {
  const lines = []
  let code = ''
  let comment = ''
  let uncertain = 0
  let mode = 'code' // code | block | template | string
  let quote = ''
  let stringContinues = false
  let regexAllowed = true // true | false | 'ambiguous'
  let previousWord = null // the last significant token when it was a non-property identifier
  let afterDot = false
  let broken = false
  const braces = [] // 'brace' | 'template'
  const parens = [] // true when the paren follows if/while/for/with
  const addComment = (piece) => {
    if (uncertain > 0) {
      code += piece
      return
    }
    comment = comment === '' ? piece : `${comment}\n${piece}`
    code += ' '
  }
  const significant = (allowsRegex, word = null) => {
    regexAllowed = allowsRegex
    previousWord = word
    afterDot = false
  }
  let i = 0
  const n = text.length
  while (i < n) {
    const ch = text[i]
    if (ch === '\n') {
      if (mode === 'string' && !stringContinues) {
        uncertain += 1
        mode = 'code'
        significant(false)
      }
      stringContinues = false
      lines.push({ code, comment })
      code = ''
      comment = ''
      i += 1
      continue
    }
    if (mode === 'block') {
      const end = text.indexOf('*/', i)
      const lineEnd = text.indexOf('\n', i)
      const stop = lineEnd < 0 ? n : lineEnd
      if (end >= 0 && end < stop) {
        addComment(text.slice(i, end + 2))
        i = end + 2
        mode = 'code'
      } else {
        addComment(text.slice(i, stop))
        i = stop
      }
      continue
    }
    if (mode === 'string') {
      if (ch === '\\') {
        if (text[i + 1] === '\n') {
          code += ch
          i += 1
          stringContinues = true
        } else {
          code += text.slice(i, i + 2)
          i += 2
        }
        continue
      }
      if (ch === '\r') {
        uncertain += 1
        mode = 'code'
        significant(false)
        code += ch
        i += 1
        continue
      }
      code += ch
      i += 1
      if (ch === quote) {
        mode = 'code'
        significant(false)
      }
      continue
    }
    if (mode === 'template') {
      if (ch === '\\') {
        const width = text[i + 1] === '\n' ? 1 : 2
        code += text.slice(i, i + width)
        i += width
        continue
      }
      if (ch === '`') {
        code += ch
        i += 1
        mode = 'code'
        significant(false)
        continue
      }
      if (ch === '$' && text[i + 1] === '{') {
        code += '${'
        i += 2
        braces.push('template')
        mode = 'code'
        significant(true)
        continue
      }
      code += ch
      i += 1
      continue
    }
    // mode === 'code'
    if (/\s/.test(ch) || ch === '\ufeff') {
      code += ch
      i += 1
      continue
    }
    if (ch === '/' && text[i + 1] === '/') {
      let end = i + 2
      while (end < n && !LINE_TERMINATORS.has(text[end])) end += 1
      addComment(text.slice(i, end))
      i = end
      continue
    }
    if (ch === '/' && text[i + 1] === '*') {
      const end = text.indexOf('*/', i + 2)
      const lineEnd = text.indexOf('\n', i)
      const stop = lineEnd < 0 ? n : lineEnd
      if (end >= 0 && end < stop) {
        addComment(text.slice(i, end + 2))
        i = end + 2
      } else {
        addComment(text.slice(i, stop))
        i = stop
        mode = 'block'
      }
      continue
    }
    if (ch === '/') {
      if (regexAllowed === 'ambiguous') uncertain += 1
      if (regexAllowed) {
        let j = i + 1
        let inClass = false
        let closed = false
        while (j < n && !LINE_TERMINATORS.has(text[j])) {
          const c = text[j]
          if (c === '\\') {
            j += LINE_TERMINATORS.has(text[j + 1]) ? 1 : 2
            continue
          }
          if (inClass) {
            if (c === ']') inClass = false
          } else if (c === '[') {
            inClass = true
          } else if (c === '/') {
            closed = true
            j += 1
            while (j < n && /[A-Za-z]/.test(text[j])) j += 1
            break
          }
          j += 1
        }
        if (!closed && regexAllowed !== 'ambiguous') uncertain += 1
        code += text.slice(i, j)
        i = j
        significant(false)
        continue
      }
      code += ch
      i += 1
      significant(true)
      continue
    }
    if (ch === '\'' || ch === '"') {
      mode = 'string'
      quote = ch
      code += ch
      i += 1
      continue
    }
    if (ch === '`') {
      mode = 'template'
      code += ch
      i += 1
      continue
    }
    if (/[0-9]/.test(ch) || (ch === '.' && /[0-9]/.test(text[i + 1] ?? ''))) {
      let j = i + 1
      while (j < n && /[\w.]/.test(text[j])) j += 1
      code += text.slice(i, j)
      i = j
      significant(false)
      continue
    }
    if (isIdentifierChar(ch)) {
      let j = i + 1
      while (j < n && isIdentifierChar(text[j])) j += 1
      const word = text.slice(i, j)
      code += word
      i = j
      const property = afterDot
      if (property) significant(false)
      else if (word === 'await' && previousWord === 'for') significant('ambiguous', 'for') // `for await (`: still a control paren
      else if (CONTEXTUAL_KEYWORDS.has(word)) significant('ambiguous', word)
      else significant(EXPRESSION_KEYWORDS.has(word), word)
      continue
    }
    // punctuators
    const valueBefore = regexAllowed === false
    code += ch
    i += 1
    if (ch === '!' && valueBefore && text[i] !== '=') {
      // `value!` is a TypeScript non-null assertion (in JavaScript `!` after a value is only `!=`/`!==`):
      // what follows is an operator, so a `/` is a division.
      significant(false)
      continue
    }
    if (ch === '.' || (ch === '?' && text[i] === '.' && !/[0-9]/.test(text[i + 1] ?? ''))) {
      if (ch === '?') {
        code += '.'
        i += 1
      }
      regexAllowed = false
      previousWord = null
      afterDot = true
      continue
    }
    if (ch === '(') {
      parens.push(previousWord !== null && CONTROL_KEYWORDS.has(previousWord))
      significant(true)
    } else if (ch === ')') {
      if (parens.length === 0) broken = true
      significant(parens.pop() === true)
    } else if (ch === '[') {
      significant(true)
    } else if (ch === ']') {
      significant(false)
    } else if (ch === '{') {
      braces.push('brace')
      significant(true)
    } else if (ch === '}') {
      if (braces.length === 0) broken = true
      if (braces.pop() === 'template') {
        mode = 'template'
      } else {
        significant('ambiguous')
      }
    } else if ((ch === '+' || ch === '-') && text[i] === ch) {
      code += ch
      i += 1
      significant(false)
    } else {
      significant(true)
    }
  }
  lines.push({ code, comment })
  if (mode !== 'code' || braces.length > 0 || parens.length > 0 || broken) {
    throw new Error('does not end in plain code (an unterminated block comment, string, template or `${`, or unbalanced brackets)')
  }
  return { lines, uncertain }
}

const LEX_CACHE = new Map()
const LEX_CACHE_SIZE = 16

// The lexed file, each line with its normalized code and comment parts; throws (fail closed) naming the file.
export function lexFile(source, rel) {
  const text = source.readText(rel)
  const cached = LEX_CACHE.get(text)
  if (cached) return cached
  let lexed
  try {
    lexed = lexText(text)
  } catch (error) {
    throw new Error(`AOI ratchet: ${rel} ${error.message}; failing closed`)
  }
  const result = {
    uncertain: lexed.uncertain,
    lines: lexed.lines.map(({ code, comment }) => ({
      code,
      comment,
      codeNorm: normalizeOptionalChaining(code),
      commentNorm: normalizeOptionalChaining(comment),
    })),
  }
  LEX_CACHE.set(text, result)
  if (LEX_CACHE.size > LEX_CACHE_SIZE) LEX_CACHE.delete(LEX_CACHE.keys().next().value)
  return result
}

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

// Raw lines containing the token, comments included and no lexing (the unit test uses it to show the
// literal tokens alone miss the form spellings); the cells use countTokenLines.
export function countLines(text, token) {
  let count = 0
  for (const line of text.split('\n')) if (line.includes(token)) count += 1
  return count
}

// Lines whose code part carries the token (raw, or after the `?.` normalization), and lines whose
// comment part does; a line can count in both.
function countTokenLines(lexed, token) {
  let code = 0
  let comment = 0
  for (const line of lexed.lines) {
    if (line.code.includes(token) || line.codeNorm.includes(token)) code += 1
    if (line.comment.includes(token) || line.commentNorm.includes(token)) comment += 1
  }
  return { code, comment }
}

function countFormLexed(lexed, form) {
  const detector = FORMS[form]
  if (!detector) throw new Error(`unknown form ${form}`)
  const lines = lexed.lines.map((line) => line.codeNorm)
  let count = 0
  lines.forEach((line, index) => { if (line.trim() !== '' && detector(line, index, lines)) count += 1 })
  return count
}

export function countForm(text, form) {
  return countFormLexed(lexFile(createSource(null, { text }), 'text'), form)
}

// For each line, true when its code part is not blank (the lexer decides what is a comment).
export function codeMask(lines) {
  return lexText(lines.join('\n')).lines.map((line) => line.code.trim() !== '')
}

// Every file under the plugin (any extension: Node requires an unknown extension as CommonJS).
export function listPluginFiles(rootOrSource, exclusions = []) {
  const source = createSource(rootOrSource)
  return source.files(PLUGIN_DIR).filter((rel) => !exclusions.includes(rel))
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
      const normalized = normalizeOptionalChaining(text)
      return discoveryTokens.some((token) => text.includes(token) || normalized.includes(token))
        || discoveryForms.some((form) => countFormLexed(lexFile(source, rel), form) > 0)
    })
    .map(coreKey)
    .sort()
}

// [codeRow, commentRow] over lexed files.
function countRows(lexedFiles, tokens, { keepZero }) {
  const code = {}
  const comment = {}
  for (const token of tokens) {
    let codeCount = 0
    let commentCount = 0
    for (const lexed of lexedFiles) {
      const counts = countTokenLines(lexed, token)
      codeCount += counts.code
      commentCount += counts.comment
    }
    if (keepZero || codeCount > 0) code[token] = codeCount
    if (keepZero || commentCount > 0) comment[token] = commentCount
  }
  return [code, comment]
}

function countFormRow(lexedFiles, forms, { keepZero }) {
  const row = {}
  for (const form of forms) {
    const count = lexedFiles.reduce((sum, lexed) => sum + countFormLexed(lexed, form), 0)
    if (keepZero || count > 0) row[form] = count
  }
  return row
}

// Lines whose code part carries any of the six seal tokens (raw spelling: the list names both `?.` and `.`).
export function sealLines(rootOrSource, group, exclusions = []) {
  const source = createSource(rootOrSource)
  const out = []
  for (const file of pluginGroupFiles(source, group, exclusions)) {
    const raw = source.readText(file).split('\n')
    const lexed = lexFile(source, file)
    const codeLines = lexed.lines.map((line) => line.code)
    lexed.lines.forEach((line, index) => {
      const tokens = SEAL_TOKENS.filter((token) => line.code.includes(token))
      if (tokens.length > 0) out.push({ file, line: index + 1, text: raw[index].trim(), tokens, lines: codeLines })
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

export const LEXER_ROWS = [...PLUGIN_GROUPS, 'core']

export function measure(rootOrSource, tokens, exclusions = []) {
  const source = createSource(rootOrSource)
  const discovery = discoverCoreFiles(source, tokens.discovery, tokens.discoveryForms ?? [])
  const plugin = {}
  const pluginComments = {}
  const forms = {}
  const lexer = {}
  for (const group of PLUGIN_GROUPS) {
    const lexedFiles = pluginGroupFiles(source, group, exclusions).map((rel) => lexFile(source, rel))
    ;[plugin[group], pluginComments[group]] = countRows(lexedFiles, tokens.plugin, { keepZero: true })
    forms[group] = countFormRow(lexedFiles, tokens.forms ?? [], { keepZero: true })
    lexer[group] = lexedFiles.reduce((sum, lexed) => sum + lexed.uncertain, 0)
  }
  const core = {}
  const coreComments = {}
  const coreExtra = {}
  const coreExtraComments = {}
  const coreForms = {}
  lexer.core = 0
  for (const key of discovery) {
    const lexed = lexFile(source, `${CORE_SRC_DIR}/${key}`)
    ;[core[key], coreComments[key]] = countRows([lexed], tokens.core, { keepZero: false })
    ;[coreExtra[key], coreExtraComments[key]] = countRows([lexed], tokens.coreExtra, { keepZero: false })
    coreForms[key] = countFormRow([lexed], tokens.forms ?? [], { keepZero: false })
    lexer.core += lexed.uncertain
  }
  return { plugin, pluginComments, forms, lexer, core, coreComments, coreExtra, coreExtraComments, coreForms, discovery }
}

// Code cells as a flat map "<table>|<row>|<token>" -> count (absent rows/tokens read as 0 when listed).
// The comment tables (pluginComments, coreComments, coreExtraComments) are not cells: never compared.
function flatten(measured, tokens) {
  const cells = new Map()
  for (const group of PLUGIN_GROUPS) {
    for (const token of tokens.plugin ?? []) cells.set(`plugin.${group}|${token}`, measured.plugin?.[group]?.[token] ?? 0)
    for (const form of tokens.forms ?? []) cells.set(`forms.${group}|${form}`, measured.forms?.[group]?.[form] ?? 0)
  }
  for (const row of LEXER_ROWS) cells.set(`lexer|${row}`, measured.lexer?.[row] ?? 0)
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
// `comments: false` (what compare uses) skips the informational comment tables.
export function diffPins(pins, measured, sealGoes, { comments = true } = {}) {
  const differences = []
  const expect = (label, pinned, actual) => {
    if (JSON.stringify(pinned) !== JSON.stringify(actual)) differences.push(`${label}: pinned ${JSON.stringify(pinned)}, measured ${JSON.stringify(actual)}`)
  }
  for (const group of PLUGIN_GROUPS) {
    expect(`plugin.${group}`, pins.plugin?.[group] ?? null, measured.plugin[group])
    if (comments) expect(`pluginComments.${group}`, pins.pluginComments?.[group] ?? null, measured.pluginComments[group])
    expect(`forms.${group}`, pins.forms?.[group] ?? null, measured.forms[group])
  }
  expect('lexer', pins.lexer ?? null, measured.lexer)
  expect('discovery', pins.discovery, measured.discovery)
  const files = new Set([...Object.keys(pins.core ?? {}), ...Object.keys(measured.core)])
  for (const file of [...files].sort()) {
    expect(`core|${file}`, pins.core?.[file] ?? null, measured.core[file] ?? null)
    expect(`coreExtra|${file}`, pins.coreExtra?.[file] ?? null, measured.coreExtra[file] ?? null)
    expect(`coreForms|${file}`, pins.coreForms?.[file] ?? null, measured.coreForms[file] ?? null)
    if (comments) {
      expect(`coreComments|${file}`, pins.coreComments?.[file] ?? null, measured.coreComments[file] ?? null)
      expect(`coreExtraComments|${file}`, pins.coreExtraComments?.[file] ?? null, measured.coreExtraComments[file] ?? null)
    }
  }
  if (sealGoes) expect('seal.goes', pins.seal?.goes ?? null, sealGoes)
  return differences
}

const PIN_KEY_ORDER = [
  'schema', 'source', 'rules', 'tokens', 'exclusions', 'plugin', 'pluginComments', 'forms', 'lexer',
  'core', 'coreComments', 'coreExtra', 'coreExtraComments', 'coreForms', 'discovery', 'seal', 'waivers', 'sealWaivers',
]

// The pin file with its measured parts replaced; schema, tokens, rules, stays, waivers and exclusions kept.
export function buildPins(rootOrSource, pins) {
  const source = createSource(rootOrSource)
  const exclusions = pins.exclusions ?? []
  const measured = measure(source, pins.tokens, exclusions)
  const seal = measureSeal(source, pins.seal, exclusions)
  const next = {
    ...pins,
    plugin: measured.plugin,
    pluginComments: measured.pluginComments,
    forms: measured.forms,
    lexer: measured.lexer,
    core: measured.core,
    coreComments: measured.coreComments,
    coreExtra: measured.coreExtra,
    coreExtraComments: measured.coreExtraComments,
    coreForms: measured.coreForms,
    discovery: measured.discovery,
    seal: { ...pins.seal, goes: seal.goes },
  }
  const ordered = {}
  for (const key of PIN_KEY_ORDER) if (key in next) ordered[key] = next[key]
  for (const key of Object.keys(next)) if (!(key in ordered)) ordered[key] = next[key]
  return { pins: ordered, problems: seal.problems }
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
  const schemaLabel = (value) => (Number.isInteger(value) ? String(value) : 'missing')
  if (base.status === 'present' && base.pins?.schema !== PIN_SCHEMA) {
    return {
      problems: [`the base pin file has schema ${schemaLabel(base.pins?.schema)} and this ratchet reads schema ${PIN_SCHEMA}; counts are not comparable across schemas, failing closed`],
      bootstrap: false,
    }
  }
  const problems = []
  if (headPins.schema !== PIN_SCHEMA) problems.push(`the HEAD pin file has schema ${schemaLabel(headPins.schema)}; this ratchet reads schema ${PIN_SCHEMA}`)
  const exclusions = headPins.exclusions ?? []
  const measured = measure(source, headPins.tokens, exclusions)
  const seal = measureSeal(source, headPins.seal, exclusions)
  const stale = diffPins(headPins, measured, seal.goes, { comments: false })
  problems.push(...seal.problems, ...stale.map((line) => `pin file out of date: ${line}`))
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
  let outcome
  try {
    outcome = evaluate({ source: createSource(root), headPins, base })
  } catch (error) {
    process.stderr.write(`${error.message}\n`)
    return 1
  }
  const { problems, bootstrap } = outcome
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
