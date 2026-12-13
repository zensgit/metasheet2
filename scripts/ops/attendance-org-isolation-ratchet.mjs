#!/usr/bin/env node
// Attendance org isolation (AOI) ratchet and discovery guard — ADR census-and-adr v3.1 §1.2, slice AOI-0
// (pin schema 4, AOI-0 round 3, ruling I1).
//
// CLAIM. The ratchet counts direct reads whose receiver is syntactically request-shaped, plus the ADR
// token census, on a parsed syntax tree. Comments are never counted. The text inside a string or a
// template is read for the quoted literal tokens only (`'default'`, `'global_default_rule'`: see COUNTS),
// so an SQL `org_id = 'default'` inside a query string counts; no other token and no form is read from
// string or template text. These residuals stay out of scope (accepted under round-2 ruling e):
//   - the request or its body aliased to another identifier first (`const b = req.body; b.orgId`, unless
//     the alias is itself named body, query, params, headers or data);
//   - helper return values (`pick(req).orgId`, `Object.assign({}, req.body).orgId`);
//   - spreads (`const copy = { ...req.body }; copy.orgId`);
//   - computed keys from variables (`req.body[key]`, `const { [key]: v } = req.body`);
//   - parameter destructuring (`function f({ orgId }) {}`, `({ body: { orgId } }) => ...`).
// Also outside the claim: a property name outside the org vocabulary (`req.body.selectedOrganization`),
// a call through an alias of a helper (`const f = getOrgId; f(req)`), a `require` reached through an
// alias (`const r = require; r('./x')`), and code loaded other than by require/import (eval, vm,
// fs + Function). Also outside it: an org-header presence check spelled other than the three of FORMS
// (`Reflect.has(req.headers, 'x-org-id')`, `.hasOwnProperty.apply(...)`, a `hasOwn` other than
// `Object.hasOwn`) or on a receiver that is not request-shaped, and a presence check of an org word
// (`'orgId' in req.body`). Annex B HTML-like comments are not parsed as Node parses them; both spellings
// fail closed instead (see PARSING).
//
// PARSING. Every scanned file is parsed with the TypeScript compiler API (`typescript`, a root
// devDependency, loaded from this script's location): `ts.createSourceFile(..., setParentNodes)`, JS
// ScriptKind for plugin files and require/import targets of any extension, TS ScriptKind for core `.ts`
// files. Each file's syntactic diagnostics (a one-file program, `getSyntacticDiagnostics`, which also
// flags TypeScript-only syntax inside a JS file) must be empty. Fail closed (exit 1, a values-free
// message naming the repository path) when:
//   - `typescript` cannot be loaded;
//   - a file has a parse diagnostic (a line-start `-->` HTML-like comment is one);
//   - a JS-kind file has `<!--` in code (Node reads it as a line comment, TypeScript as `< !--x`);
//   - a plugin script calls `require(...)` or `import(...)` with a non-literal argument;
//   - a require/import target is spelled with a backslash, a drive letter, a URL scheme other than
//     `node:` (a `file:` URL is accepted in an import only), or as a `#` package import (RESOLUTION);
//   - a relative or absolute require/import target does not resolve, by Node's rules (RESOLUTION), to a
//     tracked file inside the repository, or resolves to a file that cannot be parsed (`.node` included);
//   - a scanned file does not compile in the module format Node uses for it, whatever loads it (round-4
//     ruling J4, widened, with the format ruling of the round-4 close; TypeScript's syntactic pass accepts
//     text Node rejects, such as `const draft;`, a redeclared top-level binding, or a top-level `return` in
//     an ES module), checked without running it and after every file's parse diagnostics. The format
//     (moduleFormat): `.cjs` CommonJS, `.mjs` an ES module, `.js` by the type of its package scope (the
//     nearest package.json up from its directory, even one without a type, stopping at a `node_modules`
//     directory and at the repository root: "module" an ES module, anything else CommonJS), any other
//     extension CommonJS (a require target). CommonJS compiles as Node's CommonJS loader compiles it
//     (`vm.compileFunction` with the module wrapper's parameters; `vm.Script` over `Module.wrap` text
//     would reject a hashbang line that Node accepts and accept a `});` escaping the wrapper that Node
//     rejects), an ES module parses under `node --input-type=module --check` (the text on stdin). Node 20
//     loads a `.js` file of a scope without "type": "module", or a required file of another extension, as
//     an ES module when its CommonJS compile fails on module syntax (syntax detection); such a file fails
//     closed here (stricter than Node). The walk sees tracked package.json files, as the rest of the scan
//     does. The message names the path, the format and the line, never Node's own text;
//   - an import target is not a `.js`, `.cjs`, `.mjs` or JSON file: Node's ES module loader refuses an
//     unknown extension (ERR_UNKNOWN_FILE_EXTENSION); an extensionless import target fails closed too,
//     stricter than Node 20, which loads it by its package scope;
//   - the package.json that sets the format of a scanned `.js` file does not parse or holds JSON null
//     (Node fails to load the file either way);
//   - a tracked plugin file is neither a script (`.js`, `.cjs`, `.mjs`), JSON, nor a require/import
//     target (require it, or add it to `exclusions` with a waiver);
//   - a tracked JSON file in the plugin does not parse;
//   - git cannot list the tracked files, or a scanned path is a symbolic link or a submodule.
// Bare specifiers (`zod`, `node:crypto`, `@scope/pkg`) are packages resolved by Node from node_modules:
// they are neither resolved nor scanned. That includes a workspace package named by a bare specifier.
// Targets are followed from plugin scripts only, transitively; a target outside the plugin directory
// is scanned and counted in the `rest` group. Core imports are not followed (every core source file
// is already a discovery candidate). A JSON target or tracked JSON file must parse as JSON and counts
// nothing.
// RESOLUTION (round-4 ruling J5). A require target resolves as Node resolves it. With no overlay (the
// CLI, CI), that is `createRequire(<from file>).resolve(spec)` itself: Node's extensions (.js, .json,
// .node, in that order), then a directory's package.json `main` (the file, with an extension, or its
// index) or, without a string main, its index; nothing is executed. With an in-memory overlay (the unit
// tests), which createRequire cannot see, a port of that algorithm runs over the tracked files and the
// overlay; a unit test holds it equal to createRequire on every real target and on edge cases. One
// narrowing of Node's rules, in both: Node's index fallback for a `main` that does not resolve (DEP0128)
// fails closed, as does a main spelled with a backslash, a drive letter or as an absolute path, since
// the plugin runs on Windows, where such a main (or one spelled in another case) can resolve while the
// scan resolves on a case-sensitive file system. Resolving through createRequire fails closed while the
// process has require extensions beyond Node's own. An import target resolves as Node's ES module
// resolver does: a URL against the importing file's URL naming the exact file (no extension search, no
// directory index, no main; a query or a fragment names the same file).
//
// FILE SETS. Plugin: `git ls-files` of plugins/plugin-attendance (so a force-added file under a nested
// node_modules is scanned), plus the transitive require/import targets. Core: `git ls-files` of
// packages/core-backend/src (no tests, migrations or src/db/types.ts), `.ts`, `.js`, `.cjs`, `.mjs`.
// A tracked file missing from the working tree counts as deleted. An in-memory overlay
// (createSource(root, overlay): path -> text, or null for a deletion) adds or removes tracked files.
//
// COUNTS. Every cell counts occurrences (syntax nodes), not lines, so a second read appended to a line
// that already holds one is counted. Token cells (`plugin.<grp>`, `core`, `coreExtra`) give each ADR
// token a syntax-node meaning by its spelling:
//   word        `DEFAULT_ORG_ID`, `getOrgId`   an identifier whose name contains the word, or a string
//                                             literal in a structural position (see STRINGS) whose
//                                             whole value equals it;
//   call        `getOrgId(`                    a call (or a function declaration) whose callee name ends
//                                             with the word;
//   member      `req.query.orgId`, `.tenantId`  a property access (or an element access with a literal
//                                             key) whose chain ends with these names, looking through
//                                             parentheses, `!`, `as`, `satisfies` and type assertions;
//                                             a leading `.` needs some receiver; `?.` in a token needs an
//                                             optional link there, `.` accepts either;
//   literal     `'default'`,                   a string literal whose whole value equals it, and each
//               `'global_default_rule'`        occurrence of the token, quotes included, inside the text
//                                             of a string literal or of a template literal (each part
//                                             between substitutions): the SQL org default in a query;
//   header      `x-org-id`                     a string literal whose whole value equals it, any case, in
//                                             a structural position (see STRINGS) or as the header of a
//                                             presence check on a request-shaped receiver (see FORMS,
//                                             org-header-read);
//   nullish     `orgId ??`                     a `??` whose left operand's name ends with the word.
// The quoted literal tokens are the literal vocabulary the round-2 substring counts read inside strings
// and templates (round-3 follow-up, Fix 1); `'global_default_rule'` joined them at the round-4 close
// (ruling J3, follow-up), since its uses are string values (a literal type, a trace value) that J3 no
// longer reads for a word. A header name inside a longer string is not counted: it is the spelling of the
// org-header-read form, which is never counted inside a string (ruling I1(f)).
// As the round-2 substring counts did, the first name of a token without a leading `.` matches any name
// ending with it (`req` matches `xreq`) and the last name any name starting with it (`body.orgId`
// matches `body.orgIds`); a word matches any identifier containing it (`targetOrgId` holds `getOrgId`).
// STRINGS (round-4 ruling J3). A string whose whole value names a word token, a header token or the
// attendanceOrgId spelling counts only in a structural position, where code reads by that name: a
// member key (object literal, class or type member), an element-access key (`req.headers['x-org-id']`,
// also through parentheses and type wrappers), the first argument of a header getter (`.get(`,
// `.header(`, `.getHeader(` on a receiver), or a destructuring property name; a computed key with a
// literal counts as the member or destructuring key it is. Anywhere else (`void 'getOrgId'`, a constant,
// an array or Set element, another call's argument, a comparison, a literal type) it counts nothing, so
// an inert string can neither add a count nor pay for a real read; a header's presence check on a
// request-shaped receiver is the one other place a header counts (see FORMS, org-header-read). The quoted
// literal tokens (`'default'`, `'global_default_rule'`) are not affected: they count as a whole value and
// inside text anywhere.
// FORMS (forms.<grp>, coreForms), each a structural detector:
//   request-org-member   a property access, or an element access with a literal key, naming an org word
//                        (case-insensitive) on a request-shaped receiver;
//   request-org-binding  an org-word key at any depth of an object binding pattern whose initializer is
//                        request-shaped (`const`/`let`/`var`, `for (... of ...)`, and `({ orgId } = req.body)`);
//   org-header-read      `.get(...)`, `.header(...)` or `.getHeader(...)` with an org header literal (any
//                        case) as the first argument, an element access with one as the key, one as a
//                        destructuring key, or one as the key of a presence check on a request-shaped
//                        receiver (round-4 ruling J3, follow-up): `'x-org-id' in req.headers`,
//                        `Object.hasOwn(req.headers, 'x-org-id')`, `req.headers.hasOwnProperty('x-org-id')`
//                        (also `<any>.hasOwnProperty.call(req.headers, 'x-org-id')`); a presence check counts
//                        once here and once in its header token cell;
//   helper-call          a call whose callee name is in `tokens.helperCalls` (also through `.call`/`.apply`);
//   attendanceOrgId      an identifier containing `attendanceOrgId`, or a literal equal to it, any case,
//                        in a structural position (see STRINGS).
// Org words: ORG_WORDS below. Request-shaped: after looking through parentheses, `!`, `as`, `satisfies`,
// type assertions (`<T>x` included), `await`, `||`/`??`/`&&` (either side) and `?:` (either branch), the
// expression is the identifier `req` or `request`, or a chain (calls included) with a segment (the root
// identifier or a member name) named body, query, params, headers or data. The traversal has no depth
// cutoff (round-4 rulings J2 and J7): a receiver of any depth is followed to its end.
//
// DISCOVERY: core files that mention `attendance_` (raw text) and either name a discovery token in the
// raw or `?.`-normalized text (comments included: a discovery miss is the unsafe direction), or count
// a discovery token or one of `tokens.discoveryForms` on the syntax tree. The set must equal the pins.
// SEAL (ADR §1.2 / §3.4): for the six v3.1 plugin tokens, the lines that remain when AOI-10 seals. A
// seal line is a line holding a seal token node, matched strictly (`.` needs a plain link, `?.` an
// optional one; the leading link of a token is free). Every other seal line is a route-level read that
// must go (`seal.goes`, counted in lines). A seal line's `text` is the whole trimmed source line. Its
// anchor is the nearest of these around the token node (round-3 follow-up, Fix 2):
//   - a route registration: a call with a route path literal (a string starting with `/`) either as
//     its first argument, the callee being an HTTP method (`router.get('/p', ...)`), or as its second
//     argument after an HTTP method literal (`addRoute` given `'POST', '/p', ...`); keyed `METHOD /path`;
//   - a named function declaration or expression (its `fn`).
// A stays entry names the anchor of its lines: `route` (its lines are those with its text inside that
// route registration, so moving the registration keeps it anchored and renaming its method or path
// does not), else `function` (its lines are the lines with its text that no route entry claimed; each
// must sit in that function, with no route registration nearer), else none (the same lines, each with
// neither around it). Route entries claim their lines first; no line is claimed twice.
//
// The unit test (packages/core-backend/tests/unit/attendance-org-isolation-ratchet.test.ts) asserts the
// pins equal the source exactly. The `compare` command (CI, workflow attendance-org-isolation-ratchet.yml)
// measures HEAD against the pins at the merge base. Its core cells cover the union of the base and HEAD
// discovery sets (round-4 ruling J1): a file the base discovered keeps its cells at HEAD even when HEAD
// no longer discovers it.
//   - any cell rising (plugin, forms, core, coreExtra, coreForms), any token, form or helper leaving a
//     list, any file joining or leaving the discovery set (a deletion leaves it too) and any path
//     joining `exclusions` is red unless the HEAD pin file carries a `waivers` entry
//     {cell, from, to, lines, reason} for exactly that change (`discovery|<file>`, absent -> present to
//     join, present -> absent to leave);
//   - any `seal.goes` count rising is red, with no waiver;
//   - a `seal.stays` entry that is new against the base (same group, file, text, function, route and
//     tokens, with a count no larger) is red unless `sealWaivers` holds {file, text, reason} for it, where text
//     is the exact trimmed source line, it anchors to a seal line of that file, and reason has at
//     least SEAL_WAIVER_MIN_REASON characters.
// Base pin file: absent at the merge base (and the ratchet script absent too) bootstraps, checking
// the HEAD pins only; any git failure, a shallow clone or an unparsable base pin file fails closed.
// A base pin file whose `schema` differs from PIN_SCHEMA fails closed too (counts are not comparable
// across schemas), so a schema change needs a reviewed bootstrap of its own.
// `pin` rewrites the measured parts of the pin file and keeps the rest:
//   - rewritten: plugin, forms, core, coreExtra, coreForms, discovery and seal.goes;
//   - kept: schema, rules, tokens, stays, future, waivers, sealWaivers and exclusions;
//   - dropped: the schema-3 tables pluginComments, coreComments, coreExtraComments and lexer.
// Output is values-free: counts, token literals, repository paths and line numbers only.

import { execFileSync, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { lstatSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import Module, { createRequire } from 'node:module'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import vm from 'node:vm'

export const PINS_PATH = 'packages/core-backend/tests/unit/attendance-org-isolation-ratchet.pins.json'
export const SCRIPT_PATH = 'scripts/ops/attendance-org-isolation-ratchet.mjs'
export const PLUGIN_DIR = 'plugins/plugin-attendance'
export const PLUGIN_INDEX = 'plugins/plugin-attendance/index.cjs'
export const PLUGIN_LIB_DIR = 'plugins/plugin-attendance/lib'
export const CORE_SRC_DIR = 'packages/core-backend/src'
export const PLUGIN_GROUPS = ['ix', 'lib', 'rest']
export const SEAL_TOKENS = ['body?.orgId', 'query?.orgId', 'body.orgId', 'query.orgId', '.tenantId', 'getOrgId']
export const SEAL_WAIVER_MIN_REASON = 30

export const PIN_SCHEMA = 4

export const ORG_WORDS = ['orgId', 'organizationId', 'attendanceOrgId', 'tenantId', 'authenticatedTenantId', 'workspaceId']
export const ORG_HEADERS = ['x-org-id', 'x-tenant-id']
export const REQUEST_ROOTS = ['req', 'request']
export const REQUEST_SEGMENTS = ['body', 'query', 'params', 'headers', 'data']
export const HEADER_METHODS = ['get', 'header', 'getHeader']
// HTTP methods of a route registration (SEAL anchors): `router.get('/p', ...)` or `addRoute` given `'GET', '/p', ...`.
export const ROUTE_METHODS = ['get', 'post', 'put', 'patch', 'delete', 'head', 'options', 'all']
// Method and path pairs in the S2 census. Extend this set when another slice adopts the report resolver.
const REPORT_RESOLVER_ROUTES = new Set([
  'GET /api/attendance/anomalies',
  'GET /api/attendance/manual-missed-punch-reminders/candidates',
  'GET /api/attendance/notification-deliveries',
  'GET /api/attendance/payroll-cycles/:id/export',
  'GET /api/attendance/payroll-cycles/:id/summary',
  'GET /api/attendance/payroll-cycles/:id/summary/export',
  'GET /api/attendance/report-fields',
  'GET /api/attendance/report-sync-jobs',
  'GET /api/attendance/report-sync-jobs/:id',
  'GET /api/attendance/reports/requests',
  'GET /api/attendance/summary',
  'PATCH /api/attendance/report-fields/:code/formula',
  'POST /api/attendance/anomaly-result-edits',
  'POST /api/attendance/manual-missed-punch-reminders/enqueue',
  'POST /api/attendance/records/:id/ops-retirement',
  'POST /api/attendance/records/:id/recompute',
  'POST /api/attendance/report-fields/formula/preview',
  'POST /api/attendance/report-fields/sync',
  'POST /api/attendance/report-period-summaries/sync',
  'POST /api/attendance/report-records/:recordId/cleaning-apply',
  'POST /api/attendance/report-records/sync',
  'POST /api/attendance/report-sync-jobs',
  'POST /api/attendance/report-sync-jobs/:id/cancel',
  'POST /api/attendance/report-sync-jobs/:id/run-next-page',
])
// S3 includes the six compatibility POST mounts that share their PUT handler.
const ADMIN_CONFIG_RESOLVER_ROUTES = new Set([
  'DELETE /api/attendance/approval-flows/:id',
  'DELETE /api/attendance/leave-types/:id',
  'DELETE /api/attendance/overtime-rules/:id',
  'DELETE /api/attendance/payroll-cycles/:id',
  'DELETE /api/attendance/payroll-templates/:id',
  'DELETE /api/attendance/scheduler-scopes/:id',
  'GET /api/attendance/approval-flows/:id',
  'GET /api/attendance/auto-shift-matching/auto-write-runs',
  'GET /api/attendance/holidays/:id',
  'GET /api/attendance/leave-balances',
  'GET /api/attendance/leave-types',
  'GET /api/attendance/leave-types/:id',
  'GET /api/attendance/overtime-rules',
  'GET /api/attendance/overtime-rules/:id',
  'GET /api/attendance/payroll-cycles',
  'GET /api/attendance/payroll-cycles/:id',
  'GET /api/attendance/payroll-templates',
  'GET /api/attendance/payroll-templates/:id',
  'GET /api/attendance/scheduler-scopes',
  'GET /api/attendance/shifts/:id',
  'POST /api/attendance/annual-leave-accrual/run',
  'POST /api/attendance/annual-leave-expiry-backfill',
  'POST /api/attendance/annual-leave-manual-adjustment',
  'POST /api/attendance/approval-flows',
  'POST /api/attendance/approval-flows/:id/update',
  'POST /api/attendance/auto-shift-matching/apply',
  'POST /api/attendance/auto-shift-matching/preview',
  'POST /api/attendance/leave-types',
  'POST /api/attendance/leave-types/:id/update',
  'POST /api/attendance/overtime-rules',
  'POST /api/attendance/overtime-rules/:id/update',
  'POST /api/attendance/payroll-cycles',
  'POST /api/attendance/payroll-cycles/:id/update',
  'POST /api/attendance/payroll-cycles/generate',
  'POST /api/attendance/payroll-templates',
  'POST /api/attendance/payroll-templates/:id/update',
  'POST /api/attendance/scheduler-scopes',
  'POST /api/attendance/scheduler-scopes/:id/update',
  'PUT /api/attendance/approval-flows/:id',
  'PUT /api/attendance/leave-types/:id',
  'PUT /api/attendance/overtime-rules/:id',
  'PUT /api/attendance/payroll-cycles/:id',
  'PUT /api/attendance/payroll-templates/:id',
  'PUT /api/attendance/scheduler-scopes/:id',
])
// Normalize literal mount counts while keeping the resolver census keyed by its declared paths.
const adminConfigMountKey = (route) => route.toLowerCase().replace(/:[\w$]+/g, ':').replace(/\/+$/, '')
const ORG_WORDS_LC = new Set(ORG_WORDS.map((word) => word.toLowerCase()))
const SCRIPT_EXTENSION = /\.(?:c|m)?js$/
const OBSOLETE_PIN_KEYS = ['pluginComments', 'coreComments', 'coreExtraComments', 'lexer']

// ---- typescript ----

const moduleRequire = createRequire(import.meta.url)
const defaultTypeScriptLoader = () => moduleRequire('typescript')
let cachedTypeScript = null

/** The typescript module; throws (fail closed, values-free) when it cannot be loaded or is not usable. */
export function loadTypeScript(load = defaultTypeScriptLoader) {
  if (load === defaultTypeScriptLoader && cachedTypeScript) return cachedTypeScript
  let ts
  try {
    ts = load()
  } catch {
    ts = null
  }
  if (!ts || typeof ts.createSourceFile !== 'function' || typeof ts.createProgram !== 'function' || !ts.SyntaxKind) {
    throw new Error('AOI ratchet: the typescript package cannot be loaded (install the root devDependencies with pnpm install --frozen-lockfile); failing closed')
  }
  if (load === defaultTypeScriptLoader) cachedTypeScript = ts
  return ts
}

// ---- token shapes ----

const DISPLAY_RULE_OPTION = 'allowBuiltinRuleForDisplay'
const DISPLAY_RULE_TOKEN = DISPLAY_RULE_OPTION + ':'
const LENIENT_RULE_TOKEN = "loadDefaultRule(..., 'lenient')"
const RULE_HELPER_OPTIONS = new Map([
  ['resolveWorkContext', 0],
  ['resolveEffectiveCalendar', 1],
  ['buildWorkContextPrefetch', 1],
])

/** The syntax-node meaning of a token (see COUNTS in the header); throws on an unknown spelling. */
export function parseToken(token) {
  let match
  if (token === DISPLAY_RULE_TOKEN) return { kind: 'displayRuleOption' }
  if (token === LENIENT_RULE_TOKEN) return { kind: 'lenientRuleMode' }
  if ((match = /^'([^'\\]*)'$/.exec(token))) return { kind: 'literal', value: match[1] }
  if ((match = /^([\w$]+)\($/.exec(token))) return { kind: 'call', name: match[1] }
  if ((match = /^([\w$]+) \?\?$/.exec(token))) return { kind: 'nullish', name: match[1] }
  if (/^[a-z0-9]+(?:-[a-z0-9]+)+$/i.test(token)) return { kind: 'header', value: token.toLowerCase() }
  if (/^\.?[\w$]+(?:\??\.[\w$]+)*$/.test(token) && token.includes('.')) {
    const leadingDot = token.startsWith('.')
    const names = []
    const optional = []
    const body = leadingDot ? token.slice(1) : token
    for (const [index, part] of body.split('.').entries()) {
      if (index === 0) {
        names.push(part.replace(/\?$/, ''))
        continue
      }
      optional.push(body.split('.')[index - 1].endsWith('?'))
      names.push(part.replace(/\?$/, ''))
    }
    // optional[i] is the link before names[i + 1]
    return { kind: 'member', leadingDot, names, optional }
  }
  if (/^[\w$]+$/.test(token)) return { kind: 'word', name: token }
  throw new Error(`AOI ratchet: token ${JSON.stringify(token)} has no syntax-node meaning; failing closed`)
}

// ---- syntax helpers ----

function skipOuter(ts, node) {
  let current = node
  for (;;) {
    if (!current) return current
    if (ts.isParenthesizedExpression(current) || ts.isNonNullExpression(current) || ts.isAsExpression(current)
      || (ts.isSatisfiesExpression && ts.isSatisfiesExpression(current)) || ts.isTypeAssertionExpression(current)) {
      current = current.expression
      continue
    }
    return current
  }
}

const isLiteralKey = (ts, node) => !!node && (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node) || ts.isNumericLiteral(node))

// The name a member access reads: `a.b` -> b, `a['b']` -> b; null for a computed non-literal key.
function memberName(ts, node) {
  if (ts.isPropertyAccessExpression(node)) return node.name.text
  if (ts.isElementAccessExpression(node)) {
    const key = skipOuter(ts, node.argumentExpression)
    return isLiteralKey(ts, key) ? key.text : null
  }
  return null
}
const memberNameNode = (ts, node) => (ts.isPropertyAccessExpression(node) ? node.name : node.argumentExpression)

// The chain of names ending at a member access: [{name, optional}] from the root identifier (if any).
function chainOf(ts, node) {
  const chain = []
  let current = skipOuter(ts, node)
  while (current && (ts.isPropertyAccessExpression(current) || ts.isElementAccessExpression(current))) {
    chain.unshift({ name: memberName(ts, current), optional: !!current.questionDotToken })
    current = skipOuter(ts, current.expression)
  }
  const root = current && ts.isIdentifier(current) ? current.text : null
  if (root !== null) chain.unshift({ name: root, optional: false, root: true })
  return { chain, hasReceiver: true }
}

function memberTokenMatches(token, chain, strict) {
  const { names, optional, leadingDot } = token
  const k = names.length
  const m = chain.length
  if (m < k || (leadingDot && m === k)) return false
  for (let i = 0; i < k; i += 1) {
    const link = chain[m - k + i]
    if (link.name === null) return false
    // As a substring of the dotted text: the last name may continue (`body.orgIds` holds `body.orgId`),
    // the first name of a token without a leading `.` may start earlier (`xreq.query.orgId`).
    if (i === k - 1) {
      if (!link.name.startsWith(names[i])) return false
      if (i === 0 && !leadingDot && !link.name.endsWith(names[0])) return false
    } else if (i === 0 && !leadingDot) {
      if (!link.name.endsWith(names[0])) return false
    } else if (link.name !== names[i]) {
      return false
    }
    if (i > 0) {
      const wantOptional = optional[i - 1]
      if (wantOptional && !link.optional) return false
      if (strict && !wantOptional && link.optional) return false
    }
  }
  return true
}

// Round-4 rulings J2 and J7: an explicit work list, so a receiver of any depth is traversed to its end
// (no recursion and no cutoff; each node of the expression tree is visited at most once), looking through
// `||`, `??` and `&&` (either side) and `?:` (either branch).
function isRequestShaped(ts, node) {
  const pending = [node]
  while (pending.length > 0) {
    const expr = skipOuter(ts, pending.pop())
    if (!expr) continue
    if (ts.isAwaitExpression(expr)) {
      pending.push(expr.expression)
    } else if (ts.isBinaryExpression(expr)) {
      const op = expr.operatorToken.kind
      if (op === ts.SyntaxKind.BarBarToken || op === ts.SyntaxKind.QuestionQuestionToken || op === ts.SyntaxKind.AmpersandAmpersandToken) {
        pending.push(expr.right, expr.left)
      }
    } else if (ts.isConditionalExpression(expr)) {
      pending.push(expr.whenFalse, expr.whenTrue)
    } else if (ts.isIdentifier(expr)) {
      if (REQUEST_ROOTS.includes(expr.text) || REQUEST_SEGMENTS.includes(expr.text)) return true
    } else if (ts.isPropertyAccessExpression(expr) || ts.isElementAccessExpression(expr)) {
      const name = memberName(ts, expr)
      if (name !== null && REQUEST_SEGMENTS.includes(name)) return true
      pending.push(expr.expression)
    } else if (ts.isCallExpression(expr)) {
      pending.push(expr.expression)
    }
  }
  return false
}

// A property key's text: identifier, string/numeric literal, or a computed literal key; null otherwise.
function keyText(ts, node) {
  if (!node) return null
  if (ts.isIdentifier(node) || ts.isPrivateIdentifier(node)) return node.text
  if (isLiteralKey(ts, node)) return node.text
  if (ts.isComputedPropertyName(node)) {
    const inner = skipOuter(ts, node.expression)
    return isLiteralKey(ts, inner) ? inner.text : null
  }
  return null
}

// ---- parsing and facts ----

const ANALYSIS_CACHE = new Map()
const ANALYSIS_CACHE_SIZE = 256

function syntacticDiagnostics(ts, sourceFile) {
  const host = {
    getSourceFile: (name) => (name === sourceFile.fileName ? sourceFile : undefined),
    getDefaultLibFileName: () => 'lib.d.ts',
    writeFile: () => {},
    getCurrentDirectory: () => '/',
    getCanonicalFileName: (name) => name,
    useCaseSensitiveFileNames: () => true,
    getNewLine: () => '\n',
    fileExists: (name) => name === sourceFile.fileName,
    readFile: () => undefined,
  }
  const program = ts.createProgram({ rootNames: [sourceFile.fileName], options: { allowJs: true, noResolve: true, noLib: true, types: [] }, host })
  const diagnostics = program.getSyntacticDiagnostics(sourceFile)
  if (!Array.isArray(diagnostics)) throw new Error('the typescript diagnostics API returned no list')
  return diagnostics
}

/**
 * Parses text and returns its facts for the given token spec:
 *   tokenHits: token -> [line, ...] (one entry per node, cell matching)
 *   sealHits:  seal token -> [{line, fn}] (strict matching)
 *   forms:     form -> [line, ...]
 *   specifiers: [{line, spec|null, kind}] (require/import targets; null for a non-literal argument;
 *               kind 'require' for require(), module.require() and `import x = require()`, 'import' for
 *               import(), and import or export declarations)
 * Throws `<label> ...; failing closed` on a parse diagnostic.
 */
export function analyzeText(text, { kind = 'js', label = 'text', tokens = [], helperCalls = [] } = {}) {
  const key = createHash('sha256').update(`${kind}\u0000${JSON.stringify(tokens)}\u0000${JSON.stringify(helperCalls)}\u0000${text}`).digest('hex')
  const cached = ANALYSIS_CACHE.get(key)
  if (cached) return cached
  const ts = loadTypeScript()
  const fileName = kind === 'ts' ? '/aoi-scan/file.ts' : '/aoi-scan/file.js'
  const sourceFile = ts.createSourceFile(fileName, text, ts.ScriptTarget.Latest, true, kind === 'ts' ? ts.ScriptKind.TS : ts.ScriptKind.JS)
  let diagnostics
  try {
    diagnostics = syntacticDiagnostics(ts, sourceFile)
  } catch (error) {
    throw new Error(`AOI ratchet: ${label} could not be checked for parse diagnostics (${error.message}); failing closed`)
  }
  if (diagnostics.length > 0) {
    const first = diagnostics[0]
    const line = typeof first.start === 'number' ? sourceFile.getLineAndCharacterOfPosition(first.start).line + 1 : 0
    throw new Error(`AOI ratchet: ${label} has ${diagnostics.length} parse diagnostic(s), the first TS${first.code} at line ${line}; failing closed`)
  }
  if (kind !== 'ts') {
    const htmlComment = htmlLikeCommentOpenLine(ts, sourceFile)
    if (htmlComment !== null) {
      throw new Error(`AOI ratchet: ${label} has an HTML-like comment opener (<!--) in code at line ${htmlComment}; Node reads it as a line comment and this parser does not; failing closed`)
    }
  }
  const result = collectFacts(ts, sourceFile, tokens, helperCalls, label)
  ANALYSIS_CACHE.set(key, result)
  if (ANALYSIS_CACHE.size > ANALYSIS_CACHE_SIZE) ANALYSIS_CACHE.delete(ANALYSIS_CACHE.keys().next().value)
  return result
}

// Annex B: in a script, Node reads `<!--` as the start of a line comment; TypeScript parses it as
// `< !--x`, so the two disagree about what follows on that line (a `/*` there opens a block comment
// only for TypeScript and hides the next lines from the scan). Returns the first line holding a `<`
// operator whose source text continues `!--`, or null.
function htmlLikeCommentOpenLine(ts, sourceFile) {
  const text = sourceFile.text
  let found = null
  const visit = (node) => {
    if (found !== null) return
    if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.LessThanToken) {
      const start = node.operatorToken.getStart(sourceFile)
      if (text.startsWith('<!--', start)) {
        found = sourceFile.getLineAndCharacterOfPosition(start).line + 1
        return
      }
    }
    ts.forEachChild(node, visit)
  }
  visit(sourceFile)
  return found
}

function collectFacts(ts, sourceFile, tokenList, helperCalls, label) {
  const lineOf = (node) => sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile)).line + 1
  const parsed = [...new Set([...tokenList, ...SEAL_TOKENS])].map((token) => ({ token, ...parseToken(token) }))
  const byKind = (kind) => parsed.filter((entry) => entry.kind === kind)
  const checkDisplayOptions = tokenList.includes(DISPLAY_RULE_TOKEN)
  const directDisplayKeys = new Set()
  const words = byKind('word')
  const calls = byKind('call')
  const members = byKind('member')
  const literals = byKind('literal')
  const headers = byKind('header')
  const nullish = byKind('nullish')
  const tokenHits = new Map(parsed.map((entry) => [entry.token, []]))
  const sealHits = new Map(SEAL_TOKENS.map((token) => [token, []]))
  const forms = Object.fromEntries(Object.keys(FORMS).map((form) => [form, []]))
  const specifiers = []
  const reportRoutes = new Set()
  const adminConfigRoutes = new Set()
  const adminConfigMountCounts = new Map()
  const adminConfigUpdatePaths = new Set()
  const helperSet = new Set(helperCalls)
  const functionStack = []
  // The SEAL anchors around the node being visited, innermost last: { fn } for a named function,
  // { route } for a route registration call (round-3 follow-up, Fix 2).
  const anchorStack = []
  const hit = (token, line) => {
    if (tokenList.includes(token)) tokenHits.get(token).push(line)
  }
  const sealHit = (token, line) => {
    if (!sealHits.has(token)) return
    const nearest = anchorStack.length > 0 ? anchorStack[anchorStack.length - 1] : null
    sealHits.get(token).push({
      line,
      fn: functionStack.length > 0 ? functionStack[functionStack.length - 1] : null,
      route: nearest && typeof nearest.route === 'string' ? nearest.route : null,
    })
  }
  // Round-4 ruling J3: a string whose whole value names a word token, a header token or the
  // attendanceOrgId spelling counts only where the code reads by that name (structural positions):
  //   - a member key: the name of an object literal, class or type member (`{ 'x-org-id': v }`);
  //   - an element-access key (`req.headers['x-org-id']`), also through parentheses and type wrappers;
  //   - the first argument of a header getter (`.get(`, `.header(`, `.getHeader(` on a receiver);
  //   - a destructuring property name (`const { 'x-org-id': h } = req.headers`);
  // a computed key (`{ ['x-org-id']: v }`) counts as the member or destructuring key it is. Anywhere
  // else (`void 'getOrgId'`, a constant, an argument, a comparison) it counts nothing, so an inert
  // string can neither add a count nor pay for a real read. The quoted literal tokens (`'default'`)
  // still count anywhere, as a whole value and inside text (round-3 follow-up, Fix 1).
  const isStructuralLiteral = (literal) => {
    const parent = literal.parent
    if (!parent) return false
    if ((ts.isPropertyAssignment(parent) || ts.isMethodDeclaration(parent) || ts.isPropertyDeclaration(parent)
      || ts.isGetAccessorDeclaration(parent) || ts.isSetAccessorDeclaration(parent) || ts.isPropertySignature(parent)
      || ts.isMethodSignature(parent) || ts.isEnumMember(parent)) && parent.name === literal) return true
    if (ts.isBindingElement(parent) && parent.propertyName === literal) return true
    const outer = outermostWrapper(literal)
    const holder = outer.parent
    if (!holder) return false
    if (ts.isElementAccessExpression(holder)) return holder.argumentExpression === outer
    if (ts.isComputedPropertyName(holder)) return holder.expression === outer
    if (ts.isCallExpression(holder) && holder.arguments[0] === outer) {
      const named = calleeName(holder.expression)
      return !!(named && named.object && HEADER_METHODS.includes(named.name))
    }
    return false
  }
  // The literal, or the outermost parentheses, `as`, `!`, `satisfies` or type assertion around it.
  const outermostWrapper = (literal) => {
    let outer = literal
    while (outer.parent && (ts.isParenthesizedExpression(outer.parent) || ts.isAsExpression(outer.parent) || ts.isNonNullExpression(outer.parent)
      || (ts.isSatisfiesExpression && ts.isSatisfiesExpression(outer.parent)) || ts.isTypeAssertionExpression(outer.parent))) outer = outer.parent
    return outer
  }
  // Round-4 ruling J3, follow-up: a presence check on a request-shaped receiver reads by that name. Its
  // positions, the literal (through the wrappers above) being the key checked:
  //   '<key>' in <request-shaped>
  //   Object.hasOwn(<request-shaped>, '<key>')
  //   <request-shaped>.hasOwnProperty('<key>'), and <any>.hasOwnProperty.call(<request-shaped>, '<key>')
  // It counts for an org header only (the header token cell and org-header-read, once each); an org word
  // or the attendanceOrgId spelling in these positions counts nothing.
  const isRequestPresenceCheck = (literal) => {
    const outer = outermostWrapper(literal)
    const holder = outer.parent
    if (!holder) return false
    if (ts.isBinaryExpression(holder)) {
      return holder.operatorToken.kind === ts.SyntaxKind.InKeyword && holder.left === outer && isRequestShaped(ts, holder.right)
    }
    if (!ts.isCallExpression(holder)) return false
    const named = calleeName(holder.expression)
    if (!named || !named.object) return false
    if (named.name === 'hasOwnProperty') return holder.arguments[0] === outer && isRequestShaped(ts, named.object)
    if (holder.arguments[1] !== outer) return false
    if (named.name === 'hasOwn') {
      const owner = skipOuter(ts, named.object)
      return ts.isIdentifier(owner) && owner.text === 'Object' && isRequestShaped(ts, holder.arguments[0])
    }
    if (named.name === 'call') {
      const method = calleeName(named.object)
      return !!method && method.name === 'hasOwnProperty' && isRequestShaped(ts, holder.arguments[0])
    }
    return false
  }
  const onLiteral = (node, value, line) => {
    const structural = isStructuralLiteral(node)
    const lower = value.toLowerCase()
    const presence = (ORG_HEADERS.includes(lower) || headers.some((entry) => entry.value === lower)) && isRequestPresenceCheck(node)
    if (structural) for (const entry of words) if (value === entry.name) { hit(entry.token, line); sealHit(entry.token, line) }
    for (const entry of literals) if (value === entry.value) hit(entry.token, line)
    if (structural || presence) for (const entry of headers) if (lower === entry.value) hit(entry.token, line)
    if (presence && ORG_HEADERS.includes(lower)) forms['org-header-read'].push(line)
    if (structural && lower === 'attendanceorgid') forms.attendanceOrgId.push(line)
  }
  // Fix 1: each occurrence of a quoted literal token (`'default'`, quotes included) inside the text of a
  // string or a template part, on the line it sits on. A whole-value literal holds no quotes in its
  // text, so it is counted once, by onLiteral.
  const onLiteralText = (node, value) => {
    const first = lineOf(node)
    for (const entry of literals) {
      let newlines = 0
      let scanned = 0
      for (let index = value.indexOf(entry.token); index !== -1; index = value.indexOf(entry.token, index + entry.token.length)) {
        for (; scanned < index; scanned += 1) if (value.charCodeAt(scanned) === 10) newlines += 1
        hit(entry.token, first + newlines)
      }
    }
  }
  const stringTextPass = (node, value) => onLiteralText(node, value)
  const templateTextPass = (node, value) => onLiteralText(node, value)
  const isOrgHeader = (node) => {
    const literal = skipOuter(ts, node)
    return isLiteralKey(ts, literal) && ORG_HEADERS.includes(literal.text.toLowerCase())
  }
  const calleeName = (callee) => {
    const target = skipOuter(ts, callee)
    if (ts.isIdentifier(target)) return { name: target.text, node: target }
    if (ts.isPropertyAccessExpression(target) || ts.isElementAccessExpression(target)) {
      const name = memberName(ts, target)
      return name === null ? null : { name, node: memberNameNode(ts, target), object: target.expression }
    }
    return null
  }
  // Fix 2: `METHOD /path` when a call registers a route, else null. The path is a string literal that
  // starts with `/`: the first argument when the callee is an HTTP method (`router.get('/p', h)`), or
  // the second after an HTTP method literal (`context.api.http.addRoute` given `'POST', '/p', h`).
  const stringValue = (node) => {
    const literal = node ? skipOuter(ts, node) : null
    return literal && (ts.isStringLiteral(literal) || ts.isNoSubstitutionTemplateLiteral(literal)) ? literal.text : null
  }
  // Unknown keys, spreads and whole option bags could carry the display permission into a strict read.
  const checkRuleHelperOptions = (call, position) => {
    const options = skipOuter(ts, call.arguments[position])
    if (!options || !ts.isObjectLiteralExpression(options)
      || options.properties.some(property => !property.name || [null, '__proto__'].includes(keyText(ts, property.name)))) {
      throw new Error(`AOI ratchet: ${label}:${lineOf(call)} rule helper requires an object literal with explicit option keys; failing closed`)
    }
    for (const property of options.properties) {
      if (!ts.isPropertyAssignment(property) || keyText(ts, property.name) !== DISPLAY_RULE_OPTION) continue
      const key = ts.isComputedPropertyName(property.name) ? skipOuter(ts, property.name.expression) : property.name
      directDisplayKeys.add(key)
      hit(DISPLAY_RULE_TOKEN, lineOf(key))
    }
  }
  const routeKeyOf = (call) => {
    const first = stringValue(call.arguments[0])
    if (first === null) return null
    if (first.startsWith('/')) {
      const named = calleeName(call.expression)
      return named && ROUTE_METHODS.includes(named.name.toLowerCase()) ? `${named.name.toUpperCase()} ${first}` : null
    }
    if (!ROUTE_METHODS.includes(first.toLowerCase())) return null
    const routePath = stringValue(call.arguments[1])
    return routePath !== null && routePath.startsWith('/') ? `${first.toUpperCase()} ${routePath}` : null
  }
  const attendanceIdUpdatePath = (call) => {
    const path = stringValue(call.arguments[2])
    return stringValue(call.arguments[1]) === 'PUT' && path?.endsWith('/:id') ? path : null
  }
  const countAdminConfigMount = (route) => {
    if (route) {
      const key = adminConfigMountKey(route)
      adminConfigMountCounts.set(key, (adminConfigMountCounts.get(key) ?? 0) + 1)
    }
  }
  const forwardedUpdateMounts = () => {
    const helpers = sourceFile.statements.filter(node => ts.isFunctionDeclaration(node)
      && node.name?.text === 'addAttendanceIdUpdateRoute')
    if (helpers.length !== 1) return new Set()
    const statements = helpers[0].body?.statements ?? []
    const argsOfRegistration = (statement) => {
      const call = statement && ts.isExpressionStatement(statement) ? statement.expression : null
      return call && ts.isCallExpression(call) && !call.questionDotToken
        && chainOf(ts, call.expression).chain.map(link => link.optional ? null : link.name).join('.') === 'context.api.http.addRoute'
        ? call.arguments : []
    }
    const isName = (node, name) => node && ts.isIdentifier(node) && node.text === name
    const forwarded = new Set()
    const [put, guard] = statements
    const putArgs = argsOfRegistration(put)
    if (putArgs.length !== 3 || !['method', 'path', 'handler'].every((name, i) => isName(putArgs[i], name))) return forwarded
    forwarded.add('PUT')
    // This direct forwarding shape leaves no room for an early exit or replacement handler.
    if (statements.length !== 2 || !ts.isIfStatement(guard) || guard.elseStatement
      || !ts.isBlock(guard.thenStatement) || guard.thenStatement.statements.length !== 1) return forwarded
    const scanner = ts.createScanner(ts.ScriptTarget.Latest, true, ts.LanguageVariant.Standard, guard.expression.getText(sourceFile))
    const tokens = []
    for (let token = scanner.scan(); token !== ts.SyntaxKind.EndOfFileToken; token = scanner.scan()) {
      tokens.push(token === ts.SyntaxKind.StringLiteral ? JSON.stringify(scanner.getTokenValue()) : scanner.getTokenText())
    }
    if (tokens.join(' ') !== 'method === "PUT" && typeof path === "string" && path . endsWith ( "/:id" )') return forwarded
    const postArgs = argsOfRegistration(guard.thenStatement.statements[0])
    const [method, path, handler] = postArgs
    if (postArgs.length === 3 && stringValue(method) === 'POST' && path && ts.isBinaryExpression(path)
      && isName(path.left, 'path') && path.operatorToken.kind === ts.SyntaxKind.PlusToken
      && stringValue(path.right) === '/update' && isName(handler, 'handler')) forwarded.add('POST')
    return forwarded
  }
  // Destructuring keys: org words count as request-org-binding when the source is request-shaped;
  // org header literals count as org-header-read whatever the source.
  const walkBindingPattern = (pattern, requestShaped) => {
    for (const element of pattern.elements) {
      if (ts.isOmittedExpression(element)) continue
      if (ts.isObjectBindingPattern(pattern)) {
        const keyNode = element.propertyName ?? element.name
        const keyValue = ts.isIdentifier(keyNode) || ts.isComputedPropertyName(keyNode) || isLiteralKey(ts, keyNode) ? keyText(ts, keyNode) : null
        if (keyValue !== null) {
          if (requestShaped && ORG_WORDS_LC.has(keyValue.toLowerCase())) forms['request-org-binding'].push(lineOf(keyNode))
          if (ORG_HEADERS.includes(keyValue.toLowerCase())) forms['org-header-read'].push(lineOf(keyNode))
        }
      }
      if (element.name && (ts.isObjectBindingPattern(element.name) || ts.isArrayBindingPattern(element.name))) walkBindingPattern(element.name, requestShaped)
    }
  }
  const walkAssignmentPattern = (literal, requestShaped) => {
    const target = skipOuter(ts, literal)
    if (ts.isObjectLiteralExpression(target)) {
      for (const property of target.properties) {
        let keyNode = null
        let value = null
        if (ts.isShorthandPropertyAssignment(property)) keyNode = property.name
        else if (ts.isPropertyAssignment(property)) {
          keyNode = property.name
          value = property.initializer
        }
        const keyValue = keyNode ? keyText(ts, keyNode) : null
        if (keyValue !== null) {
          if (requestShaped && ORG_WORDS_LC.has(keyValue.toLowerCase())) forms['request-org-binding'].push(lineOf(keyNode))
          if (ORG_HEADERS.includes(keyValue.toLowerCase())) forms['org-header-read'].push(lineOf(keyNode))
        }
        if (value) {
          const inner = skipOuter(ts, ts.isBinaryExpression(value) && value.operatorToken.kind === ts.SyntaxKind.EqualsToken ? value.left : value)
          if (ts.isObjectLiteralExpression(inner) || ts.isArrayLiteralExpression(inner)) walkAssignmentPattern(inner, requestShaped)
        }
      }
    } else if (ts.isArrayLiteralExpression(target)) {
      for (const element of target.elements) {
        const inner = skipOuter(ts, ts.isBinaryExpression(element) && element.operatorToken.kind === ts.SyntaxKind.EqualsToken ? element.left : element)
        if (ts.isObjectLiteralExpression(inner) || ts.isArrayLiteralExpression(inner)) walkAssignmentPattern(inner, requestShaped)
      }
    }
  }

  const visit = (node) => {
    let pushedFunction = false
    let pushedAnchor = false
    if ((ts.isFunctionDeclaration(node) || ts.isFunctionExpression(node)) && node.name) {
      functionStack.push(node.name.text)
      anchorStack.push({ fn: node.name.text })
      pushedFunction = true
      pushedAnchor = true
    } else if (ts.isCallExpression(node)) {
      const route = routeKeyOf(node)
      if (route !== null) {
        anchorStack.push({ route })
        pushedAnchor = true
      }
    }
    if (checkDisplayOptions && node.text === DISPLAY_RULE_OPTION && (ts.isIdentifier(node) || isLiteralKey(ts, node))
      && !directDisplayKeys.has(node)) {
      const access = node.parent
      const comparison = access.parent
      const modeReader = functionStack.at(-1) === 'contextRuleReadMode' && ts.isPropertyAccessExpression(access)
        && access.name === node && ts.isIdentifier(access.expression) && access.expression.text === 'options'
        && ts.isBinaryExpression(comparison) && comparison.left === access
        && comparison.operatorToken.kind === ts.SyntaxKind.EqualsEqualsEqualsToken && comparison.right.kind === ts.SyntaxKind.TrueKeyword
      if (!modeReader) throw new Error(`AOI ratchet: ${label}:${lineOf(node)} ${DISPLAY_RULE_OPTION} must be a direct rule helper option; failing closed`)
    }
    if (ts.isIdentifier(node) || ts.isPrivateIdentifier(node)) {
      const name = node.text
      const line = lineOf(node)
      for (const entry of words) if (name.includes(entry.name)) { hit(entry.token, line); sealHit(entry.token, line) }
      if (name.toLowerCase().includes('attendanceorgid')) forms.attendanceOrgId.push(line)
    } else if (ts.isStringLiteral(node)) {
      onLiteral(node, node.text, lineOf(node))
      stringTextPass(node, node.text)
    } else if (ts.isNoSubstitutionTemplateLiteral(node)) {
      onLiteral(node, node.text, lineOf(node))
      templateTextPass(node, node.text)
    } else if (ts.isTemplateHead(node) || ts.isTemplateMiddle(node) || ts.isTemplateTail(node)) {
      templateTextPass(node, typeof node.text === 'string' ? node.text : (node.rawText ?? ''))
    } else if (ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node)) {
      const name = memberName(ts, node)
      if (name !== null) {
        const nameLine = lineOf(memberNameNode(ts, node))
        const { chain } = chainOf(ts, node)
        for (const entry of members) {
          if (memberTokenMatches(entry, chain, false)) hit(entry.token, nameLine)
          if (memberTokenMatches(entry, chain, true)) sealHit(entry.token, nameLine)
        }
        if (ORG_WORDS_LC.has(name.toLowerCase()) && isRequestShaped(ts, node.expression)) forms['request-org-member'].push(nameLine)
      }
      if (ts.isElementAccessExpression(node) && isOrgHeader(node.argumentExpression)) forms['org-header-read'].push(lineOf(node.argumentExpression))
    }
    if (ts.isCallExpression(node)) {
      const callee = skipOuter(ts, node.expression)
      if (callee.kind === ts.SyntaxKind.ImportKeyword) {
        const arg = node.arguments[0] && skipOuter(ts, node.arguments[0])
        specifiers.push({ line: lineOf(node), spec: arg && isLiteralKey(ts, arg) && !ts.isNumericLiteral(arg) ? arg.text : null, kind: 'import' })
      }
      const named = calleeName(node.expression)
      if (named) {
        if (checkDisplayOptions && ts.isIdentifier(callee) && RULE_HELPER_OPTIONS.has(named.name)) {
          checkRuleHelperOptions(node, RULE_HELPER_OPTIONS.get(named.name))
        }
        if (named.name === 'loadDefaultRule' && stringValue(node.arguments[3]) === 'lenient') {
          hit(LENIENT_RULE_TOKEN, lineOf(node.arguments[3]))
        }
        if (named.name === 'resolveAttendanceReportOrgV1') {
          const route = anchorStack.at(-1)?.route
          if (route) reportRoutes.add(route)
        }
        if (named.name === 'resolveAttendanceAdminConfigOrgV1') {
          // The ordinary anchor excludes the dual-registration helper (context is its first argument).
          for (let parent = node.parent; parent; parent = parent.parent) {
            if (!ts.isCallExpression(parent)) continue
            const registration = calleeName(parent.expression)?.name
            if (registration === 'addRoute') {
              const route = routeKeyOf(parent)
              if (route) adminConfigRoutes.add(route)
              break
            }
            if (registration === 'addAttendanceIdUpdateRoute') {
              const path = attendanceIdUpdatePath(parent)
              if (path) adminConfigUpdatePaths.add(path)
              break
            }
          }
        }
        if (named.name === 'addRoute') countAdminConfigMount(routeKeyOf(node))
        if (named.name === 'addAttendanceIdUpdateRoute') {
          const path = attendanceIdUpdatePath(node)
          if (path) {
            countAdminConfigMount(`PUT ${path}`)
            countAdminConfigMount(`POST ${path}/update`)
          }
        }
        const line = lineOf(named.node)
        for (const entry of calls) if (named.name.endsWith(entry.name)) hit(entry.token, line)
        let helper = helperSet.has(named.name) ? named.name : null
        if (!helper && (named.name === 'call' || named.name === 'apply') && named.object) {
          const inner = calleeName(named.object)
          if (inner && helperSet.has(inner.name)) helper = inner.name
        }
        if (helper) forms['helper-call'].push(line)
        if (named.object && HEADER_METHODS.includes(named.name) && node.arguments.length > 0 && isOrgHeader(node.arguments[0])) {
          forms['org-header-read'].push(lineOf(node.arguments[0]))
        }
        const isRequire = (ts.isIdentifier(skipOuter(ts, node.expression)) && named.name === 'require')
          || (named.name === 'require' && named.object && ts.isIdentifier(skipOuter(ts, named.object)) && skipOuter(ts, named.object).text === 'module')
        if (isRequire) {
          const arg = node.arguments[0] && skipOuter(ts, node.arguments[0])
          specifiers.push({ line: lineOf(node), spec: node.arguments.length === 1 && arg && isLiteralKey(ts, arg) && !ts.isNumericLiteral(arg) ? arg.text : null, kind: 'require' })
        }
      }
    }
    if ((ts.isFunctionDeclaration(node) || ts.isFunctionExpression(node) || ts.isMethodDeclaration(node)) && node.name) {
      const name = keyText(ts, node.name)
      if (name !== null) for (const entry of calls) if (name.endsWith(entry.name)) hit(entry.token, lineOf(node.name))
    }
    if (ts.isBinaryExpression(node)) {
      const op = node.operatorToken.kind
      if (op === ts.SyntaxKind.QuestionQuestionToken && nullish.length > 0) {
        const left = skipOuter(ts, node.left)
        const name = ts.isIdentifier(left) ? left.text : (ts.isPropertyAccessExpression(left) || ts.isElementAccessExpression(left)) ? memberName(ts, left) : null
        const nameNode = ts.isIdentifier(left) ? left : (name !== null ? memberNameNode(ts, left) : null)
        if (name !== null) for (const entry of nullish) if (name.endsWith(entry.name)) hit(entry.token, lineOf(nameNode))
      }
      if (op === ts.SyntaxKind.EqualsToken) {
        const left = skipOuter(ts, node.left)
        if (ts.isObjectLiteralExpression(left) || ts.isArrayLiteralExpression(left)) walkAssignmentPattern(left, isRequestShaped(ts, node.right))
      }
    }
    if (ts.isVariableDeclaration(node) && (ts.isObjectBindingPattern(node.name) || ts.isArrayBindingPattern(node.name))) {
      let source = node.initializer
      const list = node.parent
      const statement = list && list.parent
      if (!source && statement && (ts.isForOfStatement(statement) || ts.isForInStatement(statement)) && statement.initializer === list) {
        source = ts.isForOfStatement(statement) ? statement.expression : null
      }
      walkBindingPattern(node.name, !!source && isRequestShaped(ts, source))
    }
    if (ts.isForOfStatement(node)) {
      const init = skipOuter(ts, node.initializer)
      if (init && (ts.isObjectLiteralExpression(init) || ts.isArrayLiteralExpression(init))) walkAssignmentPattern(init, isRequestShaped(ts, node.expression))
    }
    if ((ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) && node.moduleSpecifier) {
      const spec = skipOuter(ts, node.moduleSpecifier)
      specifiers.push({ line: lineOf(node), spec: ts.isStringLiteral(spec) ? spec.text : null, kind: 'import' })
    }
    if (ts.isImportEqualsDeclaration(node) && ts.isExternalModuleReference(node.moduleReference)) {
      const spec = node.moduleReference.expression
      specifiers.push({ line: lineOf(node), spec: spec && ts.isStringLiteral(spec) ? spec.text : null, kind: 'require' })
    }
    ts.forEachChild(node, visit)
    if (pushedFunction) functionStack.pop()
    if (pushedAnchor) anchorStack.pop()
  }
  visit(sourceFile)
  if (adminConfigUpdatePaths.size) {
    const forwarded = forwardedUpdateMounts()
    for (const path of adminConfigUpdatePaths) {
      if (forwarded.has('PUT')) adminConfigRoutes.add(`PUT ${path}`)
      if (forwarded.has('POST')) adminConfigRoutes.add(`POST ${path}/update`)
    }
  }
  return { tokenHits, sealHits, forms, specifiers, reportRoutes, adminConfigRoutes, adminConfigMountCounts }
}

// name -> (facts) => occurrences. Order is the pin order.
export const FORMS = {
  'request-org-member': (facts) => facts.forms['request-org-member'].length,
  'request-org-binding': (facts) => facts.forms['request-org-binding'].length,
  'org-header-read': (facts) => facts.forms['org-header-read'].length,
  'helper-call': (facts) => facts.forms['helper-call'].length,
  attendanceOrgId: (facts) => facts.forms.attendanceOrgId.length,
}
export const DISCOVERY_FORMS = ['request-org-member', 'request-org-binding', 'org-header-read', 'helper-call']

/** Occurrences of one form in a JavaScript text (fixtures). `tokens` supplies helperCalls. */
export function countForm(text, form, tokens = {}) {
  const detector = FORMS[form]
  if (!detector) throw new Error(`unknown form ${form}`)
  return detector(analyzeText(text.replace(/\r\n/g, '\n'), { kind: 'js', label: 'text', helperCalls: tokens.helperCalls ?? [] }))
}

/** Occurrences of one token in a JavaScript text, by its syntax-node meaning. */
export function countToken(text, token) {
  return analyzeText(text.replace(/\r\n/g, '\n'), { kind: 'js', label: 'text', tokens: [token] }).tokenHits.get(token).length
}

// Raw lines containing the token, comments and strings included, no parsing (the unit test uses it to
// show the literal tokens alone miss the form spellings).
export function countLines(text, token) {
  let count = 0
  for (const line of text.split('\n')) if (line.includes(token)) count += 1
  return count
}

// `a?.b` -> `a.b`, `a?.[k]` -> `a[k]`, `f?.(x)` -> `f(x)`; `?.5` (a conditional before a number) is kept.
export function normalizeOptionalChaining(text) {
  return text.replace(/\?\.(?=\s*[[(])/g, '').replace(/\?\.(?!\d)/g, '.')
}

// ---- the source: tracked files, optionally overlaid in memory ----

function gitListing(root) {
  let out
  try {
    out = execFileSync('git', ['ls-files', '-s', '-z'], { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 1 << 28 })
  } catch {
    throw new Error('AOI ratchet: git ls-files failed; failing closed')
  }
  const listing = new Map()
  for (const entry of out.split('\0')) {
    if (entry === '') continue
    const tab = entry.indexOf('\t')
    const [mode] = entry.slice(0, tab).split(' ')
    listing.set(entry.slice(tab + 1), mode)
  }
  return listing
}

// A source: the tracked files of the working tree (git ls-files), optionally overlaid in memory (path ->
// text, or null for a deletion). Tests use the overlay to measure a mutated tree without touching any file.
export function createSource(root, overlay = {}) {
  if (root && typeof root === 'object' && typeof root.readText === 'function') return root
  let listing = null
  const tracked = () => {
    if (listing === null) listing = gitListing(root)
    return listing
  }
  const inOverlay = (rel) => Object.prototype.hasOwnProperty.call(overlay, rel)
  const onDisk = (rel) => {
    try {
      const stat = lstatSync(path.join(root, rel))
      if (stat.isSymbolicLink()) throw new Error(`AOI ratchet refuses a symbolic link inside a scan root: ${rel}`)
      return stat.isFile()
    } catch (error) {
      if (String(error.message).startsWith('AOI ratchet')) throw error
      return false
    }
  }
  const checkMode = (rel) => {
    const mode = tracked().get(rel)
    if (mode === '120000') throw new Error(`AOI ratchet refuses a symbolic link inside a scan root: ${rel}`)
    if (mode === '160000') throw new Error(`AOI ratchet refuses a submodule inside a scan root: ${rel}`)
  }
  const exists = (rel) => {
    if (inOverlay(rel)) return overlay[rel] !== null
    if (!tracked().has(rel)) return false
    checkMode(rel)
    return onDisk(rel)
  }
  const readText = (rel) => {
    if (inOverlay(rel)) {
      if (overlay[rel] === null) throw new Error(`overlay deleted ${rel}`)
      return overlay[rel].replace(/\r\n/g, '\n')
    }
    return readFileSync(path.join(root, rel), 'utf8').replace(/\r\n/g, '\n')
  }
  const files = (dir) => {
    const prefix = `${dir}/`
    const set = new Set()
    for (const rel of tracked().keys()) {
      if (!rel.startsWith(prefix)) continue
      checkMode(rel)
      if (onDisk(rel)) set.add(rel)
    }
    for (const [rel, text] of Object.entries(overlay)) {
      if (!rel.startsWith(prefix)) continue
      if (text === null) set.delete(rel)
      else set.add(rel)
    }
    return [...set].sort()
  }
  // A directory: some existing file lies under it ('' is the repository root).
  const isDirectory = (dir) => {
    const prefix = dir === '' ? '' : `${dir}/`
    for (const [rel, text] of Object.entries(overlay)) if (text !== null && rel.startsWith(prefix)) return true
    for (const rel of tracked().keys()) {
      if (!rel.startsWith(prefix) || inOverlay(rel)) continue
      checkMode(rel)
      if (onDisk(rel)) return true
    }
    return false
  }
  // overlaid: the source holds in-memory changes, which only the CommonJS emulation can resolve (J5).
  return { root, readText, files, exists, isDirectory, overlaid: Object.keys(overlay).length > 0 }
}

// ---- file sets ----

// Every tracked file under the plugin (any extension), minus the waived exclusions.
export function listPluginFiles(rootOrSource, exclusions = []) {
  const source = createSource(rootOrSource)
  return source.files(PLUGIN_DIR).filter((rel) => !exclusions.includes(rel))
}

const groupOf = (rel) => {
  if (rel === PLUGIN_INDEX) return 'ix'
  if (rel.startsWith(`${PLUGIN_LIB_DIR}/`)) return 'lib'
  return 'rest'
}

// ---- require/import targets (round-4 rulings J4 and J5) ----

// Node's own require extensions, in its order (Module._extensions of a plain Node process).
export const NODE_REQUIRE_EXTENSIONS = ['.js', '.json', '.node']
// The parameters of Node's CommonJS module wrapper.
const COMMONJS_WRAPPER_PARAMETERS = ['exports', 'require', 'module', '__filename', '__dirname']

const isRelativeSpec = (spec) => spec === '.' || spec === '..' || spec.startsWith('./') || spec.startsWith('../')
// Node's trailing-slash rule (Module._findPath): a request ending in `/`, or whose last segment is `.` or
// `..`, resolves as a directory only.
const endsAsDirectory = (spec) => spec.endsWith('/') || spec === '.' || spec === '..' || spec.endsWith('/.') || spec.endsWith('/..')
// A repository path of a file: not the root, not above it, not absolute.
const isInsideRoot = (rel) => rel !== '' && rel !== '.' && rel !== '..' && !rel.startsWith('../') && !path.posix.isAbsolute(rel) && !/^[A-Za-z]:/.test(rel)
// A package.json `main` the scan does not follow on every platform: a backslash, a drive letter, absolute.
const isPlatformMain = (main) => main.includes('\\') || /^[A-Za-z]:/.test(main) || main.startsWith('/')

/**
 * How the scan treats a require/import target spelling (round-4 ruling J5):
 *   'bare'    a package name or a `node:` builtin, which Node resolves from node_modules: not scanned;
 *   'path'    a relative (`./`, `../`, `.`, `..`) or absolute (`/`) path, or a `file:` URL in an import:
 *             resolved by Node's rules and scanned;
 *   'refused' fails closed: a backslash or a drive letter (a path for Node on Windows, a package name
 *             elsewhere), another URL scheme (`data:` is inline code; in a require `file:` is no path for
 *             Node), or a `#` package import (mapped by a package.json `imports` field the scan does not
 *             read).
 */
export function targetForm(spec, kind) {
  if (spec.includes('\\') || spec.startsWith('#')) return 'refused'
  const scheme = /^([A-Za-z][A-Za-z0-9+.-]*):/.exec(spec)
  if (scheme) {
    const name = scheme[1].toLowerCase()
    if (name === 'node') return 'bare'
    if (name === 'file' && kind === 'import') return 'path'
    return 'refused'
  }
  if (isRelativeSpec(spec) || spec.startsWith('/')) return 'path'
  return 'bare'
}

// Whether the package.json of directory `base` (an absolute path) names a `main` that the resolution of
// filename did not use: Node's index fallback for a main that does not resolve (DEP0128). Also true for a
// main spelled with a backslash, a drive letter or as an absolute path.
function directoryMainRefused(base, filename, directoryOnly) {
  if (!directoryOnly && (filename === base || NODE_REQUIRE_EXTENSIONS.some((ext) => filename === `${base}${ext}`))) return false
  let main
  try {
    const parsed = JSON.parse(readFileSync(path.join(base, 'package.json'), 'utf8'))
    main = parsed && typeof parsed === 'object' ? parsed.main : undefined
  } catch {
    return false // no package.json there (Node read none, or it would have thrown already)
  }
  if (typeof main !== 'string' || main === '') return false
  if (isPlatformMain(main)) return true
  const target = path.resolve(base, main)
  const candidates = [target, ...NODE_REQUIRE_EXTENSIONS.map((ext) => `${target}${ext}`), ...NODE_REQUIRE_EXTENSIONS.map((ext) => path.join(target, `index${ext}`))]
  return !candidates.includes(filename)
}

/**
 * A require target resolved by Node itself (round-4 ruling J5): createRequire(<from file>).resolve(spec)
 * reads the file system as the plugin's runtime does (Node's extensions, a directory's package.json
 * `main`, its index) and executes nothing. Returns the repository path, or null (the caller fails closed)
 * when Node cannot resolve the target, when the result is not a tracked file inside the repository, or
 * when Node took the index fallback of a `main` that does not resolve (DEP0128): the plugin's runtime is
 * Windows, where a main spelled in another case or with backslashes resolves, while the scan may run on
 * a case-sensitive file system. Throws while this process has require extensions other than Node's own.
 */
export function resolveWithNode(source, fromRel, spec) {
  if (Object.keys(Module._extensions).join('\u0000') !== NODE_REQUIRE_EXTENSIONS.join('\u0000')) {
    throw new Error("AOI ratchet: this process has require extensions beyond Node's defaults (.js, .json, .node), so createRequire would not resolve as the plugin runtime does; failing closed")
  }
  const realRoot = realpathSync(source.root)
  const fromPath = path.join(realRoot, fromRel)
  let filename
  try {
    filename = createRequire(fromPath).resolve(spec)
  } catch {
    return null
  }
  if (directoryMainRefused(path.resolve(path.dirname(fromPath), spec), filename, endsAsDirectory(spec))) return null
  const rel = path.relative(realRoot, filename).split(path.sep).join('/')
  return isInsideRoot(rel) && source.exists(rel) ? rel : null
}

/**
 * Node's CommonJS resolution of a relative or absolute request (Module._findPath and tryPackage of Node
 * 20), ported over a source's tracked files and in-memory overlay, which createRequire cannot see: the
 * path itself, then with each of NODE_REQUIRE_EXTENSIONS; then, for a directory, its package.json `main`
 * (the file, with an extension, or its index) or, without a string main, its index. As resolveWithNode,
 * it fails closed (null) on Node's index fallback for a main that does not resolve, and on a main spelled
 * with a backslash, a drive letter or as an absolute path. It serves only sources with an overlay (the
 * unit tests); a unit test holds it equal to resolveWithNode on every real target and on edge cases.
 */
export function resolveByEmulation(source, fromRel, spec) {
  let base
  if (spec.startsWith('/')) {
    if (!source.root) return null
    base = path.relative(source.root, path.resolve(source.root, spec)).split(path.sep).join('/')
  } else {
    base = path.posix.join(path.posix.dirname(fromRel), spec)
  }
  base = path.posix.normalize(base).replace(/\/+$/, '')
  if (base === '.') base = ''
  if (base !== '' && !isInsideRoot(base)) return null
  const at = (dir, name) => (dir === '' ? name : `${dir}/${name}`)
  const isFile = (rel) => isInsideRoot(rel) && source.exists(rel)
  const withExtension = (rel) => NODE_REQUIRE_EXTENSIONS.map((ext) => `${rel}${ext}`).find(isFile) ?? null
  if (!endsAsDirectory(spec) && base !== '') {
    if (isFile(base)) return base
    const found = withExtension(base)
    if (found) return found
  }
  if (!source.isDirectory(base)) return null
  const manifest = at(base, 'package.json')
  let main
  if (isFile(manifest)) {
    try {
      const parsed = JSON.parse(source.readText(manifest))
      main = parsed && typeof parsed === 'object' ? parsed.main : undefined
    } catch {
      return null // Node throws on a package.json that does not parse
    }
  }
  if (typeof main !== 'string' || main === '') return withExtension(at(base, 'index'))
  if (isPlatformMain(main)) return null
  let target = path.posix.normalize(path.posix.join(base === '' ? '.' : base, main)).replace(/\/+$/, '')
  if (target === '.') target = ''
  if (target !== '' && !isInsideRoot(target)) return null
  if (target !== '') {
    if (isFile(target)) return target
    const found = withExtension(target)
    if (found) return found
  }
  return withExtension(at(target, 'index')) // no index fallback of the directory (DEP0128): fails closed
}

/**
 * An import target as Node's ES module resolver reads a relative, absolute or `file:` specifier: a URL
 * resolved against the importing file's URL, naming the exact file (no extension search, no directory
 * index, no package.json main; a query or a fragment does not change the file; percent-encoding is
 * decoded, and an encoded `/` or `\` is invalid). Returns the repository path of a tracked file, or null.
 */
export function resolveImport(source, fromRel, spec) {
  if (!source.root) return null
  let url
  try {
    url = new URL(spec, pathToFileURL(path.join(source.root, fromRel)))
  } catch {
    return null
  }
  if (url.protocol !== 'file:' || /%2f|%5c/i.test(url.pathname)) return null
  let filePath
  try {
    filePath = fileURLToPath(url)
  } catch {
    return null
  }
  const rel = path.relative(source.root, filePath).split(path.sep).join('/')
  return isInsideRoot(rel) && source.exists(rel) ? rel : null
}

// A 'path' target (see targetForm) of the given kind: a repository path, or null (fail closed).
function resolveTarget(source, fromRel, spec, kind) {
  if (kind === 'import') return resolveImport(source, fromRel, spec)
  return source.overlaid === false && source.root ? resolveWithNode(source, fromRel, spec) : resolveByEmulation(source, fromRel, spec)
}

/**
 * The module format Node uses for a scanned file, whatever loads it (the format ruling of the round-4
 * close): `.cjs` CommonJS, `.mjs` an ES module, `.js` by the type of its package scope (packageScopeType),
 * any other extension or none CommonJS (a require target: an import of one fails closed in scanPlugin).
 * Node 20 loads a `.js` file of a scope without "type": "module", or a required file of another
 * extension, as an ES module when its CommonJS compile fails on module syntax (syntax detection); such a
 * file fails closed here instead (stricter than Node).
 */
export function moduleFormat(source, rel) {
  if (rel.endsWith('.cjs')) return 'commonjs'
  if (rel.endsWith('.mjs')) return 'module'
  if (rel.endsWith('.js')) return packageScopeType(source, rel)
  return 'commonjs'
}

/**
 * The type of a file's package scope as Node finds it (getPackageScopeConfig for an import,
 * readPackageScope for a require): the nearest tracked package.json up from the file's directory, even one
 * without a type, stopping at a node_modules directory and at the repository root. 'module' when its
 * `type` is "module", else 'commonjs' (any other JSON value too: an array, a string). The nearest one
 * fails closed when it does not parse or holds JSON null, as Node fails to load the file then (an import
 * throws ERR_INVALID_PACKAGE_CONFIG or a TypeError, a require a SyntaxError or a TypeError).
 */
export function packageScopeType(source, rel) {
  let dir = path.posix.dirname(rel)
  for (;;) {
    if (dir === 'node_modules' || dir.endsWith('/node_modules')) return 'commonjs'
    const manifest = dir === '.' ? 'package.json' : `${dir}/package.json`
    if (source.exists(manifest)) {
      let parsed
      try {
        parsed = JSON.parse(source.readText(manifest))
      } catch {
        throw new Error(`AOI ratchet: ${manifest} sets the module format of ${rel} and does not parse; failing closed`)
      }
      if (parsed === null) throw new Error(`AOI ratchet: ${manifest} sets the module format of ${rel} and holds JSON null, on which Node's loaders throw a TypeError; failing closed`)
      return parsed.type === 'module' ? 'module' : 'commonjs'
    }
    if (dir === '.') return 'commonjs'
    dir = path.posix.dirname(dir)
  }
}

const SYNTAX_CHECKED = new Set()

/**
 * Round-4 ruling J4 (widened at the round-4 close): a scanned file must compile in its module format
 * (moduleFormat), without running it. As CommonJS ('commonjs'), it compiles as Node's CommonJS loader
 * compiles it: vm.compileFunction with the module wrapper's parameters, which is what the loader calls
 * (vm.Script over Module.wrap text differs from Node both ways: it rejects a hashbang line that Node
 * accepts and accepts a `});` escaping the wrapper that Node rejects). As an ES module ('module'), it parses
 * under `node --input-type=module --check`, the text on stdin. Fails closed naming the path, the format and
 * the line only (Node's own message can echo source text).
 */
function checkNodeSyntax(rel, text, format) {
  const key = `${format}\u0000${createHash('sha256').update(text).digest('hex')}`
  if (SYNTAX_CHECKED.has(key)) return
  if (format === 'commonjs') {
    try {
      vm.compileFunction(text, COMMONJS_WRAPPER_PARAMETERS, { filename: rel })
    } catch (error) {
      const line = /:(\d+)\s*$/.exec(String(error?.stack ?? '').split('\n')[0])?.[1] ?? '?'
      throw new Error(`AOI ratchet: ${rel} does not compile as a CommonJS module under Node (line ${line}); failing closed`)
    }
  } else {
    const result = spawnSync(process.execPath, ['--input-type=module', '--check', '-'], {
      input: text,
      encoding: 'utf8',
      env: { ...process.env, NODE_OPTIONS: '' },
      timeout: 60_000,
      maxBuffer: 1 << 24,
      windowsHide: true,
    })
    if (result.error || result.status === null) throw new Error(`AOI ratchet: ${rel} could not be checked as an ES module by node --check; failing closed`)
    if (result.status !== 0) {
      const line = /^\[stdin\]:(\d+)/m.exec(result.stderr ?? '')?.[1] ?? '?'
      throw new Error(`AOI ratchet: ${rel} does not parse as an ES module under Node (node --check, line ${line}); failing closed`)
    }
  }
  SYNTAX_CHECKED.add(key)
}

const SCAN_CACHE = new WeakMap()

/**
 * The plugin scan: every tracked plugin script plus the transitive require/import targets, each with
 * its group ({rel -> group}). Throws (fail closed) on a non-literal or unresolvable target, a file that
 * does not parse, a tracked file of an unknown kind, a JSON file that does not parse, an import of a file
 * that is not `.js`, `.cjs`, `.mjs` or JSON, or a scanned file that does not compile in the module format
 * Node uses for it (J4, widened; moduleFormat).
 */
export function scanPlugin(rootOrSource, exclusions = [], tokens = {}) {
  const source = createSource(rootOrSource)
  const spec = { tokens: allTokens(tokens), helperCalls: tokens.helperCalls ?? [] }
  const key = JSON.stringify([exclusions, spec])
  let perSource = SCAN_CACHE.get(source)
  if (!perSource) {
    perSource = new Map()
    SCAN_CACHE.set(source, perSource)
  }
  if (perSource.has(key)) return perSource.get(key)
  const listed = listPluginFiles(source, exclusions)
  const scripts = new Map()
  const json = new Set()
  const queue = listed.filter((rel) => SCRIPT_EXTENSION.test(rel))
  for (const rel of queue) scripts.set(rel, groupOf(rel))
  const checkJson = (rel) => {
    if (json.has(rel)) return
    try {
      JSON.parse(source.readText(rel))
    } catch {
      throw new Error(`AOI ratchet: ${rel} is JSON inside the plugin scan and does not parse; failing closed`)
    }
    json.add(rel)
  }
  for (let index = 0; index < queue.length; index += 1) {
    const rel = queue[index]
    const facts = analyzeFile(source, rel, 'js', spec)
    for (const { line, spec: target, kind } of facts.specifiers) {
      if (target === null) throw new Error(`AOI ratchet: ${rel}:${line} requires or imports a non-literal target; failing closed`)
      const form = targetForm(target, kind)
      if (form === 'bare') continue
      if (form === 'refused') {
        throw new Error(`AOI ratchet: ${rel}:${line} requires or imports a target the scan does not resolve (a backslash, a drive letter, a URL scheme other than node: or a file: URL in a require, or a # package import); failing closed`)
      }
      const resolved = resolveTarget(source, rel, target, kind)
      if (resolved === null) throw new Error(`AOI ratchet: ${rel}:${line} requires a relative or absolute target that is not a tracked file; failing closed`)
      if (exclusions.includes(resolved)) continue
      if (resolved.endsWith('.json')) {
        checkJson(resolved)
        continue
      }
      if (resolved.endsWith('.node')) throw new Error(`AOI ratchet: ${rel}:${line} requires a binary addon, which cannot be parsed; failing closed`)
      // Node's ES module loader refuses an unknown extension (ERR_UNKNOWN_FILE_EXTENSION); an extensionless
      // import, which Node 20 loads by its package scope, fails closed too.
      if (kind === 'import' && !SCRIPT_EXTENSION.test(resolved)) {
        throw new Error(`AOI ratchet: ${rel}:${line} imports ${resolved}, which is not a .js, .cjs, .mjs or JSON file (Node's ES module loader refuses an unknown extension: ERR_UNKNOWN_FILE_EXTENSION); failing closed`)
      }
      if (!scripts.has(resolved)) {
        scripts.set(resolved, resolved.startsWith(`${PLUGIN_DIR}/`) ? groupOf(resolved) : 'rest')
        queue.push(resolved)
      }
    }
  }
  for (const rel of listed) {
    if (scripts.has(rel) || json.has(rel)) continue
    if (rel.endsWith('.json')) {
      checkJson(rel)
      continue
    }
    throw new Error(`AOI ratchet: ${rel} is tracked inside the plugin but is neither a script (.js, .cjs, .mjs), JSON, nor a require/import target; require it, or add it to exclusions with a waiver; failing closed`)
  }
  // Round-4 ruling J4, widened, and the format ruling of the round-4 close: every scanned file compiles in
  // the one format Node uses for it (moduleFormat), however the scan reached it; checked once every file
  // has parsed, so a parse diagnostic is reported first.
  for (const rel of [...scripts.keys()].sort()) checkNodeSyntax(rel, source.readText(rel), moduleFormat(source, rel))
  const result = new Map([...scripts.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))
  perSource.set(key, result)
  return result
}

export function pluginGroupFiles(rootOrSource, group, exclusions = [], tokens = {}) {
  if (!PLUGIN_GROUPS.includes(group)) throw new Error(`unknown plugin group ${group}`)
  return [...scanPlugin(rootOrSource, exclusions, tokens).entries()].filter(([, g]) => g === group).map(([rel]) => rel)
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
const coreKind = (rel) => (rel.endsWith('.ts') ? 'ts' : 'js')

function allTokens(tokens) {
  return [...new Set([...(tokens.plugin ?? []), ...(tokens.core ?? []), ...(tokens.coreExtra ?? []), ...(tokens.discovery ?? [])])]
}

function analyzeFile(source, rel, kind, spec) {
  return analyzeText(source.readText(rel), { kind, label: rel, tokens: spec.tokens, helperCalls: spec.helperCalls })
}

export function discoverCoreFiles(rootOrSource, discoveryTokens, discoveryForms = [], tokens = {}) {
  const source = createSource(rootOrSource)
  const spec = { tokens: allTokens({ ...tokens, discovery: discoveryTokens }), helperCalls: tokens.helperCalls ?? [] }
  return listCoreFiles(source)
    .filter((rel) => {
      const text = source.readText(rel)
      if (!text.includes('attendance_')) return false
      const normalized = normalizeOptionalChaining(text)
      if (discoveryTokens.some((token) => text.includes(token) || normalized.includes(token))) return true
      const facts = analyzeFile(source, rel, coreKind(rel), spec)
      return discoveryTokens.some((token) => facts.tokenHits.get(token).length > 0)
        || discoveryForms.some((form) => FORMS[form](facts) > 0)
    })
    .map(coreKey)
    .sort()
}

function countRow(factsList, tokens, { keepZero }) {
  const row = {}
  for (const token of tokens) {
    const count = factsList.reduce((sum, facts) => sum + facts.tokenHits.get(token).length, 0)
    if (keepZero || count > 0) row[token] = count
  }
  return row
}

function countFormRow(factsList, forms, { keepZero }) {
  const row = {}
  for (const form of forms) {
    const detector = FORMS[form]
    if (!detector) throw new Error(`AOI ratchet: unknown form ${form}; failing closed`)
    const count = factsList.reduce((sum, facts) => sum + detector(facts), 0)
    if (keepZero || count > 0) row[form] = count
  }
  return row
}

// The seal lines of a group: lines holding a seal token node (strict matching), with the tokens and
// the innermost named function around them.
export function sealLines(rootOrSource, group, exclusions = [], tokens = {}) {
  const source = createSource(rootOrSource)
  const spec = { tokens: allTokens(tokens), helperCalls: tokens.helperCalls ?? [] }
  const out = []
  for (const file of pluginGroupFiles(source, group, exclusions, tokens)) {
    const raw = source.readText(file).split('\n')
    const facts = analyzeFile(source, file, 'js', spec)
    const byLine = new Map()
    for (const token of SEAL_TOKENS) {
      for (const { line, fn, route } of facts.sealHits.get(token)) {
        const entry = byLine.get(line) ?? { tokens: new Set(), fn, route }
        entry.tokens.add(token)
        byLine.set(line, entry)
      }
    }
    for (const line of [...byLine.keys()].sort((a, b) => a - b)) {
      const entry = byLine.get(line)
      out.push({ file, line, text: raw[line - 1].trim(), tokens: SEAL_TOKENS.filter((token) => entry.tokens.has(token)), fn: entry.fn, route: entry.route })
    }
  }
  return out
}

// Anchors each `stays` entry to the source and counts, per token and group, the lines that must go.
// `tokens` (the pin tokens) only shapes the plugin scan cache; the seal tokens are fixed.
export function measureSeal(rootOrSource, seal, exclusions = [], tokens = {}) {
  const source = createSource(rootOrSource)
  const problems = []
  const goes = {}
  for (const group of PLUGIN_GROUPS) {
    const lines = sealLines(source, group, exclusions, tokens)
    const claimed = new Set()
    const lineKey = (line) => `${line.file}:${line.line}`
    const entries = seal.stays.filter((stay) => stay.group === group)
    // Route entries first (Fix 2): a route entry's lines are the lines with its text inside that route
    // registration; a function entry's, or an unanchored entry's, are the lines of the file with its
    // text that no earlier entry claimed. No line is claimed twice.
    for (const entry of [...entries.filter((stay) => stay.route), ...entries.filter((stay) => !stay.route)]) {
      if (entry.route && entry.function) {
        problems.push(`seal stays entry ${entry.file} "${entry.text}" names both a route and a function`)
        continue
      }
      const matches = lines.filter((line) => line.file === entry.file && line.text === entry.text && !claimed.has(lineKey(line))
        && (!entry.route || line.route === entry.route))
      const expected = entry.count ?? 1
      if (matches.length !== expected) {
        const where = entry.route ? ` inside route ${entry.route}` : ''
        problems.push(`seal stays entry not anchored: ${entry.file} "${entry.text}"${where} matches ${matches.length}, expected ${expected}`)
        continue
      }
      for (const match of matches) {
        // Each line's anchor is the nearest route registration, else its named function, else none;
        // the entry must name exactly that anchor (a route entry only matched lines inside its route).
        if (!entry.route && match.route) {
          problems.push(entry.function
            ? `seal stays entry ${entry.file}:${match.line} is anchored to route ${match.route}, pinned function ${entry.function}`
            : `seal stays entry ${entry.file}:${match.line} names no anchor but sits inside route ${match.route}`)
        } else if (!entry.route && entry.function && match.fn !== entry.function) {
          problems.push(`seal stays entry ${entry.file}:${match.line} is not inside function ${entry.function}`)
        } else if (!entry.route && !entry.function && match.fn) {
          problems.push(`seal stays entry ${entry.file}:${match.line} names no anchor but sits inside function ${match.fn}`)
        }
        const found = [...match.tokens].sort()
        if (JSON.stringify(found) !== JSON.stringify([...entry.tokens].sort())) {
          problems.push(`seal stays entry ${entry.file}:${match.line} carries tokens ${found.join(', ')}, pinned ${entry.tokens.join(', ')}`)
        }
        claimed.add(lineKey(match))
      }
    }
    goes[group] = {}
    for (const token of SEAL_TOKENS) {
      goes[group][token] = lines.filter((line) => line.tokens.includes(token) && !claimed.has(lineKey(line))).length
    }
  }
  for (const entry of seal.stays) {
    if (!PLUGIN_GROUPS.includes(entry.group)) problems.push(`seal stays entry has an unknown group: ${entry.group}`)
  }
  return { goes, problems }
}

export function measure(rootOrSource, tokens, exclusions = []) {
  const source = createSource(rootOrSource)
  const spec = { tokens: allTokens(tokens), helperCalls: tokens.helperCalls ?? [] }
  const discovery = discoverCoreFiles(source, tokens.discovery, tokens.discoveryForms ?? [], tokens)
  const plugin = {}
  const forms = {}
  for (const group of PLUGIN_GROUPS) {
    const factsList = pluginGroupFiles(source, group, exclusions, tokens).map((rel) => analyzeFile(source, rel, 'js', spec))
    plugin[group] = countRow(factsList, tokens.plugin, { keepZero: true })
    forms[group] = countFormRow(factsList, tokens.forms ?? [], { keepZero: true })
  }
  return { plugin, forms, ...measureCoreRows(source, tokens, discovery), discovery }
}

// The core, coreExtra and coreForms rows of the given core files (discovery keys); a file that does not
// exist in the source has no row.
export function measureCoreRows(rootOrSource, tokens, keys) {
  const source = createSource(rootOrSource)
  const spec = { tokens: allTokens(tokens), helperCalls: tokens.helperCalls ?? [] }
  const core = {}
  const coreExtra = {}
  const coreForms = {}
  for (const key of keys) {
    const rel = `${CORE_SRC_DIR}/${key}`
    if (!source.exists(rel)) continue
    const facts = [analyzeFile(source, rel, coreKind(rel), spec)]
    core[key] = countRow(facts, tokens.core, { keepZero: false })
    coreExtra[key] = countRow(facts, tokens.coreExtra, { keepZero: false })
    coreForms[key] = countFormRow(facts, tokens.forms ?? [], { keepZero: false })
  }
  return { core, coreExtra, coreForms }
}

// Cells as a flat map "<table>|<row>|<token>" -> count (absent rows/tokens read as 0 when listed).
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

const stayKey = (stay) => JSON.stringify([stay.group, stay.file, stay.text, stay.function ?? null, stay.route ?? null, [...(stay.tokens ?? [])].sort()])

export const TOKEN_TABLES = ['plugin', 'core', 'coreExtra', 'discovery', 'forms', 'discoveryForms', 'helperCalls']

/**
 * Compares what HEAD measures with the pins at the merge base. Rises, removals, discovery and
 * exclusion additions need a waiver; seal distances never rise; new seal targets need a seal waiver.
 * `sealSource` (the HEAD source) anchors seal waivers; without it a seal waiver cannot be honoured.
 */
export function compareWithBase({ basePins, headPins, measured, sealGoes, sealSource }) {
  const violations = []
  const waivers = headPins.waivers ?? []
  for (const table of TOKEN_TABLES) {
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
  // Round-4 ruling J1: a file leaving the discovery set (edited out of it, or deleted) is a problem of
  // its own; its cells still compare (evaluate measures the union of both sets).
  for (const file of basePins.discovery ?? []) {
    if (!measured.discovery.includes(file)) {
      const cell = `discovery|${file}`
      if (!findWaiver(waivers, cell, 'present', 'absent')) violations.push(`core file left the discovery set: ${file}`)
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
      && PLUGIN_GROUPS.some((group) => sealLines(sealSource, group, headPins.exclusions ?? [], headPins.tokens ?? {})
        .some((line) => line.file === waiver.file && line.text === waiver.text))
    if (!anchored) violations.push(`seal waiver not anchored to a code line: ${label}`)
  }
  return violations
}

export function readPinsFile(root) {
  return JSON.parse(readFileSync(path.join(root, PINS_PATH), 'utf8').replace(/\r\n/g, '\n'))
}

// Differences between the pin file and what the source measures (the unit test's exact check and
// compare's staleness check). The fourth argument of schema 3 ({comments}) is accepted and ignored.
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

const PIN_KEY_ORDER = [
  'schema', 'source', 'rules', 'tokens', 'exclusions', 'plugin', 'forms',
  'core', 'coreExtra', 'coreForms', 'discovery', 'seal', 'waivers', 'sealWaivers',
]

// The pin file with its measured parts replaced; schema, tokens, rules, stays, waivers and exclusions kept.
export function buildPins(rootOrSource, pins) {
  const source = createSource(rootOrSource)
  const exclusions = pins.exclusions ?? []
  const measured = measure(source, pins.tokens, exclusions)
  const seal = measureSeal(source, pins.seal, exclusions, pins.tokens)
  const next = {
    ...pins,
    plugin: measured.plugin,
    forms: measured.forms,
    core: measured.core,
    coreExtra: measured.coreExtra,
    coreForms: measured.coreForms,
    discovery: measured.discovery,
    seal: { ...pins.seal, goes: seal.goes },
  }
  for (const key of OBSOLETE_PIN_KEYS) delete next[key]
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
 * Throws (the CLI turns it into exit 1) when typescript is missing or a scanned file fails closed.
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
  // Read counts cannot catch a resolver replaced by a constant or moved to a different route.
  const spec = { tokens: allTokens(headPins.tokens), helperCalls: headPins.tokens.helperCalls }
  const { reportRoutes, adminConfigRoutes, adminConfigMountCounts } = analyzeFile(createSource(source), PLUGIN_INDEX, 'js', spec)
  const missingRoutes = [...REPORT_RESOLVER_ROUTES].filter((route) => !reportRoutes.has(route))
  const extraRoutes = [...reportRoutes].filter((route) => !REPORT_RESOLVER_ROUTES.has(route)).sort()
  if (missingRoutes.length || extraRoutes.length) {
    problems.push(`AOI-2 report resolver route set changed. Missing pairs [${missingRoutes.join(', ')}]. Extra pairs [${extraRoutes.join(', ')}]. A later slice reusing resolveAttendanceReportOrgV1 must extend REPORT_RESOLVER_ROUTES in the same commit.`)
  }
  const missingAdmin = [...ADMIN_CONFIG_RESOLVER_ROUTES].filter(route => !adminConfigRoutes.has(route))
  const extraAdmin = [...adminConfigRoutes].filter(route => !ADMIN_CONFIG_RESOLVER_ROUTES.has(route)).sort()
  if (missingAdmin.length || extraAdmin.length) {
    problems.push(`AOI-3 admin config resolver route set changed. Missing pairs [${missingAdmin.join(', ')}]. Extra pairs [${extraAdmin.join(', ')}].`)
  }
  for (const route of ADMIN_CONFIG_RESOLVER_ROUTES) {
    const count = adminConfigMountCounts.get(adminConfigMountKey(route)) ?? 0
    if (count !== 1) problems.push(`AOI-3 admin config mount registered ${count} times: ${route}.`)
  }
  const seal = measureSeal(source, headPins.seal, exclusions, headPins.tokens)
  const stale = diffPins(headPins, measured, seal.goes)
  problems.push(...seal.problems, ...stale.map((line) => `pin file out of date: ${line}`))
  if (base.status === 'absent') return { problems, bootstrap: true }
  // Round-4 ruling J1: the base and HEAD discovery sets, unioned. A file the base discovered keeps its
  // cells at HEAD even where HEAD no longer discovers it (a one-character edit to the raw-text prefilter
  // must not take its new reads out of the comparison).
  const left = (base.pins.discovery ?? []).filter((key) => !measured.discovery.includes(key))
  const leftRows = measureCoreRows(source, headPins.tokens, left)
  const union = {
    ...measured,
    core: { ...measured.core, ...leftRows.core },
    coreExtra: { ...measured.coreExtra, ...leftRows.coreExtra },
    coreForms: { ...measured.coreForms, ...leftRows.coreForms },
  }
  problems.push(...compareWithBase({ basePins: base.pins, headPins, measured: union, sealGoes: seal.goes, sealSource: source }))
  return { problems, bootstrap: false }
}

function run(argv) {
  const command = argv[0]
  const root = defaultGit(process.cwd())(['rev-parse', '--show-toplevel'])
  const git = defaultGit(root)
  const headPins = readPinsFile(root)
  const exclusions = headPins.exclusions ?? []
  if (command === 'measure') {
    const measured = measure(root, headPins.tokens, exclusions)
    const seal = measureSeal(root, headPins.seal, exclusions, headPins.tokens)
    process.stdout.write(`${JSON.stringify({ ...measured, seal: { goes: seal.goes, problems: seal.problems } }, null, 2)}\n`)
    return 0
  }
  if (command === 'pin') {
    const text = renderPins(root, headPins)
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

// Every failure (typescript missing, a parse diagnostic, an unresolvable target, git) exits 1.
export function main(argv) {
  try {
    return run(argv)
  } catch (error) {
    const message = String(error?.message ?? error)
    process.stderr.write(`${message.startsWith('AOI ratchet') ? message : `AOI ratchet: ${message}`}${/failing closed/.test(message) ? '' : '; failing closed'}\n`)
    return 1
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = main(process.argv.slice(2))
}
