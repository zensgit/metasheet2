// stock-preparation-scheduled-pull.mjs — the OPS-SIDE half of scheduled 「从 PLM 拉取」.
//
// WHY THIS LIVES OUTSIDE THE PRODUCT, NOT AS A NEW SCHEDULER OR ACTION TYPE.
//
// There is no in-process way to drive this pull on a timer without opening a new authorization
// surface. Three facts, checked against this repo rather than assumed:
//   (1) plugin-integration-core has no scheduler at all — the string 'cron' appears exactly once in
//       the whole plugin, as a vocabulary entry in pipelines.cjs, and no code anywhere produces
//       `triggeredBy: 'cron'` (pipeline-runner.cjs defaults to 'manual'; every http-routes.cjs caller
//       passes 'api').
//   (2) the platform DOES have a scheduler (packages/core-backend/src/multitable/automation-scheduler.ts,
//       cron + leader lock), but its action-type table has no "call a plugin route" entry
//       (automation-actions.ts only knows send_webhook and friends) — adding one is a core change,
//       not an ops script.
//   (3) the pull-bom dry-run/apply routes are shaped around an HTTP request end to end —
//       requireTableActionAccess, assertB2aStockPreparationReadAuthorized and scopedInput all take the
//       request object as their input. An in-process caller with no `req` could only fabricate one,
//       which is a new authorization-bypass surface, not a scheduling feature.
//
// So this script does the only thing that adds NO new authorization surface: it is an ordinary HTTP
// client, invoked by whatever the deployment's OS already runs on a timer (Windows Task Scheduler,
// cron, systemd timer — see the runbook section this script is documented alongside). It carries no
// capability the two existing routes do not already grant a human clicking the same buttons.
//
// DEFAULT IS DRY-RUN ONLY. `apply` writes to the sandbox table (or, on a deployment with a time-boxed
// production policy, further than that) with nobody watching. The design record for this script
// (docs/development/takeover-beiliao-20260821/project-subtree-bridge-design-20260905.md §2.2) says
// this in as many words: "无人值守 apply 会写沙箱表 ... 强烈建议第一波只定时 dry-run,把「有变化」当提
// 醒,apply 仍由人按。" So `--apply` must be typed explicitly; every other invocation only ever POSTs
// dry-run and reports what it found.
//
// THE TOKEN MUST BE A TENANT-BOUND SERVICE ACCOUNT'S, NOT A TENANTLESS PLATFORM ADMIN'S. This is a
// SECURITY-LOAD-BEARING requirement, not a style note. `requireTableActionAccess`
// (plugins/plugin-integration-core/lib/http-routes.cjs) returns immediately when the caller holds the
// action's legacy read/write/admin permission, WITHOUT going through `resolveOperatorValueScope`'s
// tenant checks — and `resolveTenantId` then trusts `req.query.tenantId` / `x-tenant-id` outright for
// any principal without its own `tenantId` claim (the "tenantless platform admin" branch). A token
// with no `tenantId` claim, pointed at a `tenantId=` query param or `x-tenant-id` header this script
// controls, would let a compromised or merely misconfigured cron job read and write ANY tenant's data
// — the same cross-tenant hole the operator-scope work exists to close, reopened by a scheduled job
// nobody is watching in real time.
//
// This script therefore decodes (never verifies — it has no key to verify with, and does not need
// one: it only needs to refuse to RUN, not to re-implement authentication) the JWT payload and refuses
// to proceed unless it carries a non-empty `tenantId` claim, UNLESS the operator explicitly passes
// `--allow-tenantless` (default off). The decode reads the EXISTENCE of that one claim only — never
// its value, and never any other claim — and nothing decoded is ever printed, logged, or included in
// any output line this script produces.
//
// OUTPUT IS VALUES-FREE, ON THE ASSUMPTION THE SERVER RESPONSE IS TRUSTED. One JSON line per project
// (project number — a config identifier the operator already typed into MS_PROJECT_NOS, not a row
// value — status, counts, what happened, how long it took), one summary line at the end. Never a
// response's ROW data. That guarantee is over THIS SCRIPT'S OWN paths — thrown JS errors, argv — not
// over the server: on a non-2xx or a dry-run/apply response, `error.code` / `httpStatus` / `counts`
// are relayed VERBATIM from whatever the server sent, with no length cap or re-sanitization of this
// script's own. If a server response ever violated ITS OWN values-free contract (table-actions.cjs's
// own discipline), this script would not catch that — it is not re-auditing the server, only
// refusing to be a second leak of its own.
//
// THE TOKEN: BOUNDED, NOT ABSOLUTE. `redact()` (below) is the ACTUAL MS_TOKEN this run configured —
// caught EXACTLY, any length, via a plain substring match (and its `JSON.stringify`-escaped form) —
// PLUS a generic `Bearer <...>`-shaped pattern net for anything ELSE that merely looks like a token.
// That second net has real limits, named here rather than implied: it only matches the base64url/JWT
// alphabet (no quotes, no spaces) and only at 16-plus characters (see
// `MIN_REDACTED_BEARER_VALUE_LENGTH` for why — the floor exists so this script's OWN --help text does
// not get mangled). A credential that is NOT this run's actual MS_TOKEN, is under 16 characters, or
// is quoted/spaced in a way the pattern does not cover, is outside what the generic net catches — the
// exact-match layer is what carries the guarantee for the one secret this script actually holds.
//
// INPUTS ARE ENVIRONMENT VARIABLES ONLY — nothing is read from a file, so there is no token-bearing
// file for this script to leak or for a stray `git add` to catch:
//   MS_API              base URL, e.g. http://127.0.0.1:8900           (required)
//   MS_TOKEN            admin Bearer token, tenant-bound (see above)    (required)
//   MS_TENANT_ID        tenant id to operate on                        (optional, default 'default')
//   MS_PROJECT_NOS      comma-separated project numbers                (required)
//   MS_TIMEOUT_MS       per-HTTP-call timeout, ms                      (optional, default 120000)
//   MS_TOTAL_TIMEOUT_MS stop STARTING new projects past this budget, ms (optional, default 1800000)
//
// NEVER PUT THE TOKEN WHERE OUTPUT CAN QUOTE IT BACK. Three complementary layers enforce that:
//   (1) `readConfig` TRIMS `MS_TOKEN` and then REJECTS a value containing a control character
//       (\x00-\x1f — a stray newline is the common real-world cause: a token file that got
//       word-wrapped or pasted across lines) before a single HTTP call is attempted. The trim matters
//       for redaction, not just validation: it is what makes the token THIS SCRIPT REDACTS AGAINST
//       byte-identical to the token it actually SENDS in the `Authorization` header — an untrimmed
//       secret would let a server that echoes the clean (trimmed) token back in an error body walk
//       straight past a naive substring check. The control-character refusal closes the one path
//       this repo could find that would otherwise put the token in a THROWN error: a control
//       character in a header VALUE is exactly what makes `fetch`'s own `Headers.append` throw a
//       `TypeError` whose `.message` EMBEDS THE FULL, INVALID VALUE — `Bearer <token...>` and all.
//   (2) every network-layer failure below is reported by a FIXED string plus the error's `.name` /
//       `.code` ONLY — never `.message`, which is not on any whitelist here precisely because the
//       failure above proves a JS runtime's own error message is not a safe surface to relay.
//   (3) OUTPUT REDACTION RUNS ON THE OBJECT, BEFORE `JSON.stringify` — not only on the final text.
//       `redactDeep` walks a per-project result field by field and strips the token from each STRING
//       value while it is still a plain string, before `JSON.stringify` can turn a `"` or `\` inside
//       the token into `\"` / `\\` — which would make a raw substring match against the UNESCAPED
//       token silently fail against the ESCAPED text. The rendered line then ALSO passes through the
//       text-level `redact()`, matching the raw token, ITS OWN `JSON.stringify(...).slice(1, -1)`
//       (escaped) form, and any `Bearer <token>`-shaped substring — a last-resort net for whatever
//       the structured pass does not cover (plain text like --help output or a usage error).
//
// WINDOWS: NEVER `process.exit()`, AND NEVER `AbortSignal.timeout()`. A 222 run on real Windows
// (Node 24, launched by a scheduled task's wrapper .cmd) completed EVERY line of its own output
// successfully — every project's JSON line, values-free, no token — and then crashed on the way out:
//   Assertion failed: !(handle->flags & UV_HANDLE_CLOSING), file src\win\async.c, line 76
// exit code -1073740791 (0xC0000409), which reported the run as FAILED to the scheduler even though
// it had already succeeded. That assertion is libuv refusing to let the process die while a handle it
// owns is still in the middle of closing. Two choices in the earlier version of this script fed it
// directly: `process.exit(code)` tears the process down immediately, without waiting for libuv to
// finish whatever close was already in flight; and `AbortSignal.timeout(timeoutMs)` creates a timer
// with NO EXPOSED HANDLE — nothing this script could ever `clearTimeout` — so even a fast, fully
// successful request could leave that timer's own close mid-flight when `process.exit()` then fired
// on top of it. Fixed on both sides: `postJson` now uses a manual `AbortController` + `setTimeout`
// that IS `clearTimeout`'d in a `finally` on every exit path (see `postJson`), and the bottom of this
// file never calls `process.exit()` — it sets `process.exitCode` and returns, letting the event loop
// drain on its own (confirmed directly against this repo's Node runtime: a script that does one
// `fetch()` and returns, with no other ref'd handle, exits in well under a second on its own, keep-alive
// socket or not — there was nothing for `process.exit()` to have been rescuing this script from).

import { pathToFileURL } from 'node:url'

const PULL_ACTION_ID = 'plm.stock-preparation.pull-bom.v1'
const REQUIRED_ENV_VARS = ['MS_API', 'MS_TOKEN', 'MS_PROJECT_NOS']

const HELP_TEXT = `stock-preparation-scheduled-pull.mjs — ops-side scheduled PLM pull for stock-prep.

Usage:
  MS_API=http://127.0.0.1:8900 MS_TOKEN=*** MS_TENANT_ID=tenant-a MS_PROJECT_NOS=P-1,P-2 \\
    node scripts/ops/stock-preparation-scheduled-pull.mjs [--apply] [--dry-run-only] [--allow-tenantless]

Required environment variables:
  MS_API          base URL of the MetaSheet API, e.g. http://127.0.0.1:8900
  MS_TOKEN        a Bearer token for an admin service account, BOUND TO THE TARGET TENANT
                   (a tenantless platform-admin token is refused by default — see --allow-tenantless)
  MS_PROJECT_NOS  comma-separated project numbers to pull, e.g. "2-20000001,200000006"

Optional environment variables:
  MS_TENANT_ID         tenant id to operate on (default: "default")
  MS_TIMEOUT_MS        per-HTTP-call timeout in ms, positive integer (default: 120000)
  MS_TOTAL_TIMEOUT_MS  positive integer, ms (default: 1800000) — once elapsed, NO NEW project is
                       started (each is recorded as failed, "total run timeout exceeded", without an
                       HTTP call); a project already in flight still finishes, so worst-case total
                       run time is this budget PLUS up to 2 x MS_TIMEOUT_MS (its dry-run and, if
                       applicable, its apply)

Flags:
  --dry-run-only      only POST dry-run for every project (this is the default even with no flags)
  --apply             when a project's dry-run reports status "ready" and canApply=true, immediately
                       POST apply in the SAME run using the dry-run token it just received (the token
                       is one-shot and expires in ~30 minutes, so this can never be split across runs)
  --allow-tenantless  proceed even when MS_TOKEN does not carry a tenantId claim — DANGEROUS, see the
                       header comment; only for a deployment that has deliberately chosen to run this
                       under a tenantless platform admin and has accepted the cross-tenant exposure
  --help, -h          print this text and exit 0

Exit code is non-zero if any project's dry-run (or apply) failed outright — never for a project that
was simply skipped as manual_confirm_required, suspended (a governed project's pull waits for a
拉取人员 to decide its holds on the 物料变更确认 page — at the preview or, if a hold opened in between,
at the apply), pull_batch_installing (批次标识: the project sheet's batch columns are being installed in an
owner-approved window — at the preview or at the apply), review_pending (a written content change awaits its review by a 拉取人员 on the
物料变更确认 page — at the preview or at the apply), large_bom_bounded, not_found, (without --apply)
ready-but-not-applied, or — with
per-project sheets enabled on the server — project_sheet_absent (no 拉取人员 has created that
project's sheet yet; this script NEVER creates one) or project_sheet_archived. A governed project
whose earlier write did not finish (recovery_pending) IS a failure: a 拉取人员 recovers it on the 物料变更确认 page's
recovery card (核对上次写入 / 结束这次执行) — this script never recovers.

The account behind MS_TOKEN must be allowed to PULL: since S0 (stock-prep:pull) the floor tier
(read+operate) is refused dry-run and apply, so use a 拉取人员 account (pull+operate+read), a
stock-prep:admin, or a legacy integration:* holder.

Prints exactly one JSON line per project, then one summary JSON line. Never prints any decoded token
claim or any row value from a response. MS_TOKEN itself is redacted from all output by an exact match
(any length) plus a generic Bearer-token pattern net (16+ base64url/JWT characters) — see the module
header for what that pattern net does not cover.
`

export class UsageError extends Error {}
export class ConfigError extends Error {}

export function parseArgs(argv) {
  const flags = { apply: false, dryRunOnly: false, allowTenantless: false, help: false }
  for (const [index, arg] of argv.entries()) {
    if (arg === '--help' || arg === '-h') flags.help = true
    else if (arg === '--apply') flags.apply = true
    else if (arg === '--dry-run-only') flags.dryRunOnly = true
    else if (arg === '--allow-tenantless') flags.allowTenantless = true
    // Deliberately does NOT echo `arg` itself: this script takes flags only, never a positional
    // value, so there is no legitimate argument whose content is worth quoting back — and a
    // credential that lands in argv by mistake (a token pasted where a flag was meant) must not be
    // echoed into stderr before `readConfig`/`redact` are even in the picture. The POSITION is enough
    // to find the offending argument in whatever invoked this script.
    else throw new UsageError(`unrecognized argument at position ${index} (see --help); its value is not echoed here in case a credential landed in argv by mistake`)
  }
  return flags
}

// \x00-\x1f: every ASCII control character, newline and carriage return included. A `Bearer <token>`
// header value containing one of these is exactly what makes `fetch`'s own `Headers.append` throw a
// `TypeError` whose `.message` embeds the full (invalid) header value — see the module header. This
// check exists to make that scenario unreachable, not merely to produce a nicer error.
const CONTROL_CHAR_PATTERN = /[\x00-\x1f]/

/**
 * Parses a positive-integer environment variable, or returns `defaultValue` when unset/blank.
 * Throws `ConfigError` naming ONLY the env var — NEVER the value it received. `MS_TIMEOUT_MS` and
 * `MS_TOTAL_TIMEOUT_MS` are meant to be plain numbers, but this runs INSIDE `readConfig`, before
 * `activeSecret` is set (see `main`) — so if an operator's automation ever mismapped a variable (a
 * secret manager template that put MS_TOKEN's value in the wrong slot, a copy-paste swap in a
 * wrapper script) and this function received that string instead, echoing it back via
 * `JSON.stringify(raw)` would put it in stderr with NEITHER of `redact()`'s two nets available yet.
 * Naming only the env var is enough to fix a real misconfiguration (an operator knows what they put
 * in MS_TIMEOUT_MS) without ever risking a value this function was never meant to see.
 */
function positiveIntEnv(env, name, defaultValue) {
  const raw = env[name]
  if (raw === undefined || raw === null || String(raw).trim() === '') return defaultValue
  const parsed = Number(String(raw).trim())
  if (!Number.isFinite(parsed) || !Number.isInteger(parsed) || parsed <= 0) {
    throw new ConfigError(`${name} must be a positive integer in milliseconds (its value is not echoed here)`)
  }
  return parsed
}

export function readConfig(env) {
  const missing = REQUIRED_ENV_VARS.filter((name) => !(env[name] && String(env[name]).trim()))
  if (missing.length > 0) {
    throw new ConfigError(`missing required environment variable(s): ${missing.join(', ')}`)
  }
  const apiBase = String(env.MS_API).trim().replace(/\/+$/, '')
  // TRIMMED — not just for hygiene. This is the exact string sent as `Bearer ${token}` (see
  // `postJson`) AND the exact string `redact()` matches against (see `activeSecret`, set from
  // `config.token` in `main`); an untrimmed secret would make those two diverge from whatever a
  // server actually echoes back (typically the clean, trimmed value), defeating the redaction match.
  const token = String(env.MS_TOKEN).trim()
  // Refuse BEFORE the token is used for anything — not even placed in a header — so a token with an
  // EMBEDDED (not merely leading/trailing, which `.trim()` above already removed) control character
  // can never reach `fetch`'s own header validation. The refusal message names no part of the token,
  // only the fact that it was rejected.
  if (CONTROL_CHAR_PATTERN.test(token)) {
    throw new ConfigError(
      'MS_TOKEN contains a control character (e.g. a newline) and was refused. This usually means the '
      + 'token file was word-wrapped or the token was pasted with an embedded line break — check the '
      + 'source and make sure MS_TOKEN carries the token as a single line with no embedded control '
      + 'characters.',
    )
  }
  const tenantId = (env.MS_TENANT_ID && String(env.MS_TENANT_ID).trim()) || 'default'
  const projectNos = String(env.MS_PROJECT_NOS)
    .split(',')
    .map((value) => value.trim())
    .filter(Boolean)
  if (projectNos.length === 0) {
    throw new ConfigError('MS_PROJECT_NOS must list at least one project number')
  }
  const timeoutMs = positiveIntEnv(env, 'MS_TIMEOUT_MS', 120000)
  const totalTimeoutMs = positiveIntEnv(env, 'MS_TOTAL_TIMEOUT_MS', 1800000)
  return { apiBase, token, tenantId, projectNos, timeoutMs, totalTimeoutMs }
}

// ---------------------------------------------------------------------------
// THE TENANT-BINDING CHECK — reads ONE claim's presence, never a value.
// ---------------------------------------------------------------------------

function base64UrlDecode(segment) {
  const padded = segment.replace(/-/g, '+').replace(/_/g, '/')
  const padLength = padded.length % 4 === 0 ? 0 : 4 - (padded.length % 4)
  return Buffer.from(padded + '='.repeat(padLength), 'base64').toString('utf8')
}

/**
 * Tri-state, never a value: `true` means the JWT payload carries a non-empty string `tenantId` claim
 * (tenant-bound); `false` means it decodes but carries no such claim; `null` means MS_TOKEN is not a
 * decodable 3-part JWT at all (opaque token, or malformed). The caller treats `false` and `null` the
 * same way (refuse unless overridden) — the distinction exists only for the operator-facing message.
 *
 * NEVER returns, logs, or prints any claim VALUE — including the tenantId itself. Only this
 * true/false/null existence fact leaves this function.
 */
export function jwtHasTenantClaim(token) {
  if (typeof token !== 'string') return null
  const parts = token.split('.')
  if (parts.length !== 3) return null
  try {
    const payload = JSON.parse(base64UrlDecode(parts[1]))
    if (!payload || typeof payload !== 'object') return false
    return typeof payload.tenantId === 'string' && payload.tenantId.trim().length > 0
  } catch {
    return null
  }
}

// ---------------------------------------------------------------------------
// OUTPUT — every write goes through here, and every write is redacted first.
// ---------------------------------------------------------------------------
//
// `activeSecret` is set to `config.token` (already trimmed by `readConfig`) the moment `readConfig`
// returns successfully (see `main`). It is the text-level LAST-RESORT layer — see the module header's
// layer (3) — under the structured, pre-serialization `redactDeep` pass that runs on every JSON line.
let activeSecret = null

// A REAL bearer token (opaque or JWT) runs to dozens of characters at an absolute minimum; this repo's
// own JWTs are 100+. 16 is deliberately far below that floor — comfortably catching any real token —
// while staying safely above ordinary English: this script's own --help text contains the literal
// phrase "a Bearer token for an admin service account", and an unbounded `[...]+` here would redact
// the WORD "token" (5 characters) right out of its own usage text. The floor is what tells a leaked
// secret apart from a sentence that happens to use the word "Bearer".
const MIN_REDACTED_BEARER_VALUE_LENGTH = 16

/**
 * Strips the current run's token from a plain string — both its RAW form and its JSON-STRING-ESCAPED
 * form (`"` -> `\"`, `\` -> `\\`, control characters -> `\n`/`\t`/etc, per `JSON.stringify`), since a
 * token containing any of those characters looks different once it has passed through
 * `JSON.stringify` than it does raw, and a naive substring check against only the raw form would miss
 * it in already-serialized text. Also strips any `Bearer <token>`-shaped substring at least
 * `MIN_REDACTED_BEARER_VALUE_LENGTH` characters long, using a CLOSED charset for the token half
 * (`[A-Za-z0-9._~+/=-]`, the base64url/JWT alphabet) — deliberately NOT `\S+`, which would consume
 * everything up to the next whitespace, including the rest of a COMPACT (single-line) JSON payload
 * past the token — closing braces and all — and leave behind a line this script's own "one JSON line
 * per project" contract can no longer parse.
 */
function redact(text) {
  let out = String(text)
  if (activeSecret) {
    out = out.split(activeSecret).join('<redacted>')
    const escaped = JSON.stringify(activeSecret).slice(1, -1)
    if (escaped && escaped !== activeSecret) out = out.split(escaped).join('<redacted>')
  }
  const bearerPattern = new RegExp(`Bearer\\s+[A-Za-z0-9._~+/=-]{${MIN_REDACTED_BEARER_VALUE_LENGTH},}`, 'g')
  return out.replace(bearerPattern, 'Bearer <redacted>')
}

/**
 * Redacts every STRING leaf of a plain object/array BEFORE it is handed to `JSON.stringify` — see the
 * module header's layer (3) for why this runs AHEAD of serialization rather than only after it.
 * Returns a redacted deep copy; `value` itself is never mutated. Numbers/booleans/null pass through.
 */
function redactDeep(value) {
  if (typeof value === 'string') return redact(value)
  if (Array.isArray(value)) return value.map(redactDeep)
  if (value && typeof value === 'object') {
    const out = {}
    for (const [key, entry] of Object.entries(value)) out[key] = redactDeep(entry)
    return out
  }
  return value
}

// Indirection, not a direct `process.stdout.write` call — so a test can redirect output WITHOUT
// globally monkey-patching `process.stdout.write`/`process.stderr.write`. That patching was tried
// first and had a real race: when a test's run spans a REAL timer wait (this script's own
// `AbortSignal.timeout`, or a mock simulating one), Node's own `node:test` runner can flush a
// PREVIOUS test's reporter line (also through `process.stdout.write`, since it is the same
// process-wide stream) during that window, and a global patch captures the runner's own output right
// alongside this script's, corrupting the captured text. Swapping these sinks instead never touches
// the real stream, so there is nothing for the runner's own output to collide with.
let stdoutSink = (text) => { process.stdout.write(text) }
let stderrSink = (text) => { process.stderr.write(text) }

/** TEST-ONLY. Redirects output to `sinks.stdout`/`sinks.stderr` and returns a function to undo it. */
export function __setOutputSinksForTesting(sinks = {}) {
  const previous = { stdoutSink, stderrSink }
  if (typeof sinks.stdout === 'function') stdoutSink = sinks.stdout
  if (typeof sinks.stderr === 'function') stderrSink = sinks.stderr
  return () => { stdoutSink = previous.stdoutSink; stderrSink = previous.stderrSink }
}

function writeOut(text) {
  stdoutSink(redact(text))
}

function writeErr(text) {
  stderrSink(redact(text))
}

// ---------------------------------------------------------------------------
// HTTP
// ---------------------------------------------------------------------------

function dryRunUrl(apiBase, tenantId) {
  return `${apiBase}/api/integration/table-actions/${PULL_ACTION_ID}/dry-run?tenantId=${encodeURIComponent(tenantId)}`
}

function applyUrl(apiBase, tenantId) {
  return `${apiBase}/api/integration/table-actions/${PULL_ACTION_ID}/apply?tenantId=${encodeURIComponent(tenantId)}`
}

/** True for the two names Node/undici (and `makeTimeoutAbortReason` below) use for an abort. */
function isAbortLikeError(error) {
  return Boolean(error && (error.name === 'AbortError' || error.name === 'TimeoutError'))
}

function networkErrorResult(error, startedAt) {
  return {
    ok: false,
    networkError: true,
    timedOut: Boolean(error && error.name === 'TimeoutError'),
    errorName: error && error.name ? String(error.name) : null,
    errorCode: error && error.code !== undefined && error.code !== null ? String(error.code) : null,
    durationMs: Date.now() - startedAt,
  }
}

/**
 * A named error indistinguishable, on the receiving end, from what `AbortSignal.timeout()` itself
 * would have produced — `fetch` rejects (or `response.json()` rejects) with EXACTLY the `reason`
 * passed to `AbortController#abort()`, verified directly against this repo's own Node runtime rather
 * than assumed. Keeping the SAME `.name` here is what lets `isAbortLikeError` / `networkErrorMessage`
 * stay unchanged below — this function is a drop-in replacement for the timer, not a new error shape.
 */
function makeTimeoutAbortReason() {
  const error = new Error('AbortSignal.timeout')
  error.name = 'TimeoutError'
  return error
}

/**
 * POSTs one request. `timeoutMs` bounds the WHOLE request (connect + send + await response) —
 * undici's own body/idle timeouts reset on every byte received, so a backend that dribbles bytes (or
 * never closes the connection) would otherwise hang this forever without one.
 *
 * NOT `AbortSignal.timeout(timeoutMs)`, on purpose — see the module header's Windows note. This is a
 * manual `AbortController` + `setTimeout`, UNREF'd AND explicitly `clearTimeout`'d in `finally` below,
 * so no timer this function creates outlives the call that created it — `AbortSignal.timeout()`
 * exposes no handle a caller can ever cancel, which is exactly the gap that let a successful run's
 * own internal timer still be mid-close when the process later exited.
 *
 * ERROR REPORTING IS A CLOSED VOCABULARY, ON PURPOSE. Neither catch branch below ever puts
 * `error.message` into the result. That is the direct fix for the scenario the module header
 * documents: `fetch`'s own `Headers.append` throws a `TypeError` whose `.message` embeds the FULL
 * (invalid) header value — `Bearer <token...>` and all — when a header value contains a disallowed
 * character. `readConfig` refuses a control-character `MS_TOKEN` before this function is ever called,
 * which should make that specific error unreachable; this is the second, independent layer for
 * whatever this repo has not thought of — `error.name` / `error.code` are the ONLY fields relayed,
 * both closed, short, machine-generated vocabularies (`TypeError`, `ECONNREFUSED`, …) that cannot
 * embed arbitrary request data.
 */
async function postJson(url, { token, tenantId, body, timeoutMs }) {
  const startedAt = Date.now()
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(makeTimeoutAbortReason()), timeoutMs)
  if (typeof timer.unref === 'function') timer.unref()
  try {
    let response
    try {
      response = await fetch(url, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${token}`,
          'x-tenant-id': tenantId,
        },
        body: JSON.stringify(body),
        signal: controller.signal,
      })
    } catch (error) {
      return networkErrorResult(error, startedAt)
    }
    let json = null
    let parseError = false
    try {
      json = await response.json()
    } catch (error) {
      // The abort can fire AFTER `fetch` has already resolved with a `response` (headers arrived,
      // then the body trickled in too slowly) — `response.json()` is what actually rejects in that
      // case, not the `fetch(...)` call above. Reported the SAME way as a connect-phase timeout
      // (`networkError: true, timedOut: true` -> `networkErrorMessage` -> the fixed string
      // `'timeout'`) rather than falling into the generic `parseError` branch below, which would
      // otherwise mislabel a real timeout as e.g. `"dry-run failed with HTTP 200"` — technically the
      // status line DID arrive, but the body never did, and "failed with HTTP 200" reads as a
      // server-side failure that this was not.
      if (isAbortLikeError(error)) return networkErrorResult(error, startedAt)
      parseError = true
    }
    return { ok: response.ok, httpStatus: response.status, json, parseError, durationMs: Date.now() - startedAt }
  } finally {
    // Runs on EVERY exit path — success, connect-phase error, body-phase error/timeout — so the timer
    // this call created is always cancelled before the call returns. This is the fix, not a nicety:
    // `clearTimeout` actually releases the underlying handle, where `AbortSignal.timeout()`'s
    // internal timer has no equivalent release short of waiting for it to fire on its own schedule.
    clearTimeout(timer)
  }
}

function errorCodeOf(envelope) {
  return envelope && envelope.json && envelope.json.error && envelope.json.error.code
    ? String(envelope.json.error.code)
    : null
}

// 批次标识 BI-2 (P2-8): the closed facts the install skip reads — the lock holder's purpose, nothing else.
const PULL_BATCH_INSTALLING_NOTE = 'the batch columns of this project sheet are being installed (an owner-approved window); nothing was applied'
function isPullBatchInstallHolder(details) {
  return Boolean(details) && typeof details === 'object' && details.holderPurpose === 'pull_batch_install'
}

/** An error envelope's `details` object, or null. Read only by `holdCountOf`, `applyStopFactsOf` and the install skip. */
function errorDetailsOf(envelope) {
  const details = envelope && envelope.json && envelope.json.error ? envelope.json.error.details : null
  return details && typeof details === 'object' && !Array.isArray(details) ? details : null
}

/**
 * PR-7: the ONE field a suspended project's record copies — a non-negative integer `holdCount` from the
 * preview's `refreshHold` stanza or the apply refusal's `details`; anything else is null. Never `kinds`,
 * never a digest (the values-free rule above).
 */
function holdCountOf(source) {
  const value = source && typeof source === 'object' ? source.holdCount : null
  return Number.isInteger(value) && value >= 0 ? value : null
}

/**
 * Batch-refresh step 5 PR-9 (register R-77 ⑧): the ONE field a review-pending project's record copies — a
 * non-negative integer `pendingReviews` from the preview's `refreshReview` stanza or the apply refusal's `details`;
 * anything else is null. Never `blocksMint` or any other key (the values-free rule above).
 */
function pendingReviewsOf(source) {
  const value = source && typeof source === 'object' ? source.pendingReviews : null
  return Number.isInteger(value) && value >= 0 ? value : null
}

/**
 * Batch-refresh step 5 PR-8 review fix B1: what an apply REFUSAL says about rows already written — the server's
 * TRI-STATE `details.partial` (only the literal booleans: `true` = a host write was attempted, rows may have landed;
 * `false` = none was) and `details.written` (a non-negative integer: rows confirmed written before the stop). A version
 * fence stop (409 STOCK_PREP_CHANGE_PLAN_STALE, register R-63 ①) can land after rows were written, so the error record
 * must not read as "nothing happened". Values-free: a boolean and an integer, each copied only when well-formed.
 */
function applyStopFactsOf(details) {
  const out = {}
  if (details && (details.partial === true || details.partial === false)) out.partial = details.partial
  if (details && Number.isInteger(details.written) && details.written >= 0) out.written = details.written
  return out
}

/**
 * Turns a `postJson` network-layer failure into the ONE string this script will ever report for it.
 * `'timeout'` is a literal fixed string (never composed with anything request-specific) for the
 * timeout case; every other network failure reports only `error.name`/`error.code` — see `postJson`'s
 * own header for why `.message` never reaches here.
 */
function networkErrorMessage(envelope) {
  if (envelope.timedOut) return 'timeout'
  const parts = [envelope.errorName || 'network_error']
  if (envelope.errorCode) parts.push(envelope.errorCode)
  return parts.join('/')
}

/**
 * Pull ONE project: dry-run, and — only when `applyFlag` and the dry-run says it may — apply, in the
 * SAME call, using the dry-run token this same response just returned. See the module header for why
 * the two must never be split across separate invocations (the token is one-shot, ~30 min TTL).
 *
 * Returns a VALUES-FREE record: project number (a config identifier the caller supplied, not a row
 * value), status, counts (tallies, never row data), what action this script took or why it did not,
 * and elapsed time. `failed: true` marks the outcomes that should make the whole run exit non-zero —
 * a genuine dry-run/apply failure, never a legitimate "needs a human" outcome.
 */
export async function pullOneProject({ apiBase, token, tenantId, projectNo, applyFlag, timeoutMs }) {
  const startedAt = Date.now()
  const record = { projectNo }

  const dryRun = await postJson(dryRunUrl(apiBase, tenantId), {
    token,
    tenantId,
    body: { parameters: { projectNo } },
    timeoutMs,
  })
  record.dryRunHttpStatus = dryRun.httpStatus ?? null

  if (dryRun.networkError) {
    return { ...record, action: 'error', error: networkErrorMessage(dryRun), failed: true, durationMs: Date.now() - startedAt }
  }
  // 一个项目一张备料表 (ADR adr-stock-prep-project-sheets-20261008 §3 定时试拉 row): with the
  // project-sheets switch on, a project nobody has created a sheet for answers 409
  // STOCK_PREPARATION_PROJECT_ABSENT and an archived one 409 STOCK_PREPARATION_PROJECT_ARCHIVED.
  // Both are SKIPS, not failures: the first is a 拉取人员's pending job (this script NEVER creates a
  // sheet — creation is a deliberate human act behind its own gate), the second is a lifecycle
  // decision somebody made on purpose. Neither flips the exit code; both are counted in the summary.
  if (!dryRun.ok) {
    const refusal = errorCodeOf(dryRun)
    if (refusal === 'STOCK_PREPARATION_PROJECT_ABSENT') {
      return { ...record, action: 'skipped_project_sheet_absent', note: 'no project sheet registered yet; a puller must create it (this script never creates one)', durationMs: Date.now() - startedAt }
    }
    if (refusal === 'STOCK_PREPARATION_PROJECT_ARCHIVED') {
      return { ...record, action: 'skipped_project_sheet_archived', note: 'the project sheet is archived; restore it before pulling', durationMs: Date.now() - startedAt }
    }
    // 备料分批拉取第一期 step 3 PR B (plan §5.1 / §9.4 L03): a PILOT project whose BOM exceeded a small-lane cap.
    // The server refused instead of handing the pull to the large lane, and this script must not either: it is a
    // FAILURE (exit non-zero), named, so the owner decides — never a skip that looks like a quiet success, and
    // never a retry of the background channel.
    if (refusal === 'STOCK_PREP_PILOT_SMALL_LANE_LIMIT_EXCEEDED') {
      return { ...record, action: 'error', error: refusal, note: 'the pilot project exceeds the small-lane cap and the large lane is refused for pilot projects; the owner must decide — nothing was written', failed: true, durationMs: Date.now() - startedAt }
    }
    // 批次标识 BI-2 (register R-65; P2-8): the sheet's batch columns are being installed — the install holds the sheet
    // write lease, so the dry-run precheck answers WRITE_LOCKED naming the holder's purpose. An owner-approved window,
    // not a fault: skipped, never applied, exit code unaffected. Any OTHER WRITE_LOCKED stays an error.
    if (refusal === 'STOCK_PREP_PROJECT_WRITE_LOCKED' && isPullBatchInstallHolder(errorDetailsOf(dryRun))) {
      return { ...record, action: 'skipped_pull_batch_installing', phase: 'preview', note: PULL_BATCH_INSTALLING_NOTE, durationMs: Date.now() - startedAt }
    }
    // Its sibling: the pilot marker could not be read (503) — fail closed, by name.
    if (refusal === 'STOCK_PREP_PILOT_STATE_UNREADABLE') {
      return { ...record, action: 'error', error: refusal, note: 'the pilot state of this project could not be read; the pull did not continue', failed: true, durationMs: Date.now() - startedAt }
    }
  }
  if (!dryRun.ok || dryRun.parseError || !dryRun.json || dryRun.json.ok !== true || !dryRun.json.data) {
    const code = errorCodeOf(dryRun)
    return {
      ...record,
      action: 'error',
      error: code || `dry-run failed with HTTP ${dryRun.httpStatus ?? 'unknown'}`,
      failed: true,
      durationMs: Date.now() - startedAt,
    }
  }

  const data = dryRun.json.data
  record.status = data.status
  record.canApply = data.canApply === true
  record.largeBom = data.largeBom === true
  record.counts = data.counts && typeof data.counts === 'object' ? data.counts : null

  if (data.status === 'not_found') {
    return { ...record, action: 'skipped_not_found', durationMs: Date.now() - startedAt }
  }
  if (data.status === 'large_bom_bounded') {
    return {
      ...record,
      action: 'skipped_large_bom_bounded',
      note: 'requires the background large-BOM job flow (human-driven, one POST at a time) — not retried here',
      durationMs: Date.now() - startedAt,
    }
  }
  if (data.status === 'manual_confirm_required') {
    return { ...record, action: 'skipped_manual_confirm_required', durationMs: Date.now() - startedAt }
  }
  // Batch-refresh step 4 PR-7 (register R-62 ②): a GOVERNED project whose pull is SUSPENDED — the preview found holds a
  // 拉取人员 has to decide on the 「物料变更确认」 page first (no token, canApply false). Human work, not a fault: the
  // same class as manual_confirm_required (recorded, exit code unaffected), never applied. Only the integer hold count
  // is copied off the values-free `refreshHold` stanza — never its `kinds` map or its digest.
  if (data.status === 'suspended') {
    return { ...record, action: 'skipped_suspended', holdCount: holdCountOf(data.refreshHold), note: 'the pull is suspended until a puller decides its holds on the 物料变更确认 page; nothing was applied', durationMs: Date.now() - startedAt }
  }
  // Batch-refresh step 4 PR-3a follow-up: a GOVERNED project with an earlier execution that did not finish cleanly
  // previews `recovery_pending` (no token). A FAILURE by name (exit non-zero), never a quiet skip — nothing applies to
  // this project until that execution is recovered — with the code a reader can look up instead of "unexpected".
  // Batch-refresh step 6a-3 (S6-3, register R-91; F-14): the note names WHERE it is recovered — the recovery card of the
  // 物料变更确认 page, by a 拉取人员 with their own account (G1: the scheduled pull never recovers); the runbook only when the
  // check cannot prove what landed. Only the note moved: the action, the code and `failed` are unchanged.
  if (data.status === 'recovery_pending') {
    return { ...record, action: 'error', error: 'STOCK_PREP_REFRESH_RECOVERY_PENDING', note: 'an earlier execution of this project did not finish cleanly; it must be recovered before any pull applies — a puller checks the last write and closes the execution on the recovery card of the 物料变更确认 page (核对上次写入 / 结束这次执行), or the platform admin follows the runbook when the check cannot prove what landed; this script never recovers — nothing was applied', failed: true, durationMs: Date.now() - startedAt }
  }
  // Batch-refresh step 5 PR-9 (register R-77 ⑧): a GOVERNED project with a WRITTEN content change awaiting its review
  // (变更复核, by a 拉取人员 on the 「物料变更确认」 page) previews `review_pending` (no token). Human work, not a fault: the
  // same class as R-62 ②'s skipped_suspended (recorded, exit code unaffected), never applied. Only the integer count
  // is copied off the values-free `refreshReview` stanza — never `blocksMint` or anything else in it.
  if (data.status === 'review_pending') {
    return { ...record, action: 'skipped_review_pending', pendingReviews: pendingReviewsOf(data.refreshReview), note: 'a written content change awaits its review by a puller on the 物料变更确认 page; nothing was applied', durationMs: Date.now() - startedAt }
  }
  // PR-9 (the status tripwire): the server's own `failed` (a computation that produced no applicable plan) is named
  // too, so the generic branch below is reached ONLY by a status this script does not know — a newer server.
  if (data.status === 'failed') {
    return { ...record, action: 'error', error: 'dry-run status: failed', note: 'the preview produced no applicable plan; nothing was applied', failed: true, durationMs: Date.now() - startedAt }
  }
  if (data.status !== 'ready') {
    return { ...record, action: 'error', error: `unexpected dry-run status: ${data.status}`, failed: true, durationMs: Date.now() - startedAt }
  }

  // status === 'ready'
  // 批次标识 BI-2 (P2-8): the preview's pull-batch stanza says the sheet is being installed (a crashed install past its
  // lease, or a host without a lease) — the apply would be refused 409; skipped here, never applied. Only the closed
  // reason is read off the stanza.
  if (data.pullBatch && typeof data.pullBatch === 'object' && data.pullBatch.reason === 'installing') {
    return { ...record, action: 'skipped_pull_batch_installing', phase: 'preview', note: PULL_BATCH_INSTALLING_NOTE, durationMs: Date.now() - startedAt }
  }
  if (!applyFlag) {
    return { ...record, action: 'skipped_dry_run_only', durationMs: Date.now() - startedAt }
  }
  if (data.canApply !== true) {
    return { ...record, action: 'skipped_ready_not_applicable', durationMs: Date.now() - startedAt }
  }
  if (!data.dryRunToken) {
    return { ...record, action: 'error', error: 'dry-run reported ready+canApply but returned no dryRunToken', failed: true, durationMs: Date.now() - startedAt }
  }

  const apply = await postJson(applyUrl(apiBase, tenantId), {
    token,
    tenantId,
    body: {
      parameters: { projectNo },
      confirm: { dryRunToken: data.dryRunToken, dryRunRevision: data.revision },
    },
    timeoutMs,
  })
  record.applyHttpStatus = apply.httpStatus ?? null

  if (apply.networkError) {
    return { ...record, action: 'error', error: networkErrorMessage(apply), failed: true, durationMs: Date.now() - startedAt }
  }
  if (!apply.ok || apply.parseError || !apply.json || apply.json.ok !== true) {
    const code = errorCodeOf(apply)
    if (apply.httpStatus === 409 && code === 'STOCK_PREPARATION_PROJECT_ARCHIVED') {
      return { ...record, action: 'skipped_project_sheet_archived', phase: 'apply', note: 'the project sheet was archived before the apply; nothing was written', durationMs: Date.now() - startedAt }
    }
    // PR-7 (R-62 ②): the project became suspended between the preview and the apply (a computation in between
    // opened a hold). The server refuses before any write (`details.partial: false` by construction), so this is
    // the same skip as a suspended preview — exit code unaffected. Only the integer hold count is copied.
    if (code === 'STOCK_PREP_PULL_SUSPENDED') {
      return { ...record, action: 'skipped_suspended', phase: 'apply', holdCount: holdCountOf(errorDetailsOf(apply)), note: 'the project became suspended between the preview and the apply; nothing was written', durationMs: Date.now() - startedAt }
    }
    // PR-9 (R-77 ⑧): a written change began awaiting its review between the preview and the apply — the server refuses
    // 409 STOCK_PREP_REFRESH_REVIEW_PENDING before any write (`partial: false` by construction): the same skip.
    // 批次标识 BI-2 (P2-8): the install began between the preview and the apply — refused before any write (409
    // INSTALL_IN_PROGRESS, or WRITE_LOCKED held by the install): the same skip.
    if (code === 'STOCK_PREP_PULL_BATCH_INSTALL_IN_PROGRESS' || (code === 'STOCK_PREP_PROJECT_WRITE_LOCKED' && isPullBatchInstallHolder(errorDetailsOf(apply)))) {
      return { ...record, action: 'skipped_pull_batch_installing', phase: 'apply', note: PULL_BATCH_INSTALLING_NOTE, durationMs: Date.now() - startedAt }
    }
    if (code === 'STOCK_PREP_REFRESH_REVIEW_PENDING') {
      return { ...record, action: 'skipped_review_pending', phase: 'apply', pendingReviews: pendingReviewsOf(errorDetailsOf(apply)), note: 'a written content change began awaiting its review between the preview and the apply; nothing was written', durationMs: Date.now() - startedAt }
    }
    return {
      ...record,
      action: 'error',
      error: code || `apply failed with HTTP ${apply.httpStatus ?? 'unknown'}`,
      // PR-8 review fix B1: `partial` / `written` of the refusal, when the server reported them (see applyStopFactsOf).
      ...applyStopFactsOf(errorDetailsOf(apply)),
      failed: true,
      durationMs: Date.now() - startedAt,
    }
  }
  const applyData = apply.json.data
  record.applyCounts = applyData && applyData.counts && typeof applyData.counts === 'object' ? applyData.counts : null
  return { ...record, action: 'applied', durationMs: Date.now() - startedAt }
}

export function summarize(results, applyFlag) {
  const count = (action) => results.filter((r) => r.action === action).length
  return {
    projectCount: results.length,
    mode: applyFlag ? 'apply' : 'dry-run-only',
    applied: count('applied'),
    skippedManualConfirmRequired: count('skipped_manual_confirm_required'),
    skippedSuspended: count('skipped_suspended'),
    skippedReviewPending: count('skipped_review_pending'),
    skippedPullBatchInstalling: count('skipped_pull_batch_installing'),
    skippedLargeBomBounded: count('skipped_large_bom_bounded'),
    skippedNotFound: count('skipped_not_found'),
    skippedDryRunOnly: count('skipped_dry_run_only'),
    skippedReadyNotApplicable: count('skipped_ready_not_applicable'),
    skippedProjectSheetAbsent: count('skipped_project_sheet_absent'),
    skippedProjectSheetArchived: count('skipped_project_sheet_archived'),
    failed: results.filter((r) => r.failed === true).length,
  }
}

// ---------------------------------------------------------------------------
// main
// ---------------------------------------------------------------------------

export async function main(argv, env) {
  // Reset for THIS run — a fresh process always starts null anyway; explicit for the in-process test
  // suite, which calls `main` repeatedly in one process and must never carry a previous run's secret
  // (harmless either way, since `redact` only ever removes text, but explicit beats implicit here).
  activeSecret = null

  let flags
  try {
    flags = parseArgs(argv)
  } catch (error) {
    writeErr(`${error.message}\n`)
    return 1
  }
  if (flags.help) {
    writeOut(HELP_TEXT)
    return 0
  }

  let config
  try {
    config = readConfig(env)
  } catch (error) {
    writeErr(`${error.message}\n`)
    return 1
  }
  // From here on, ANY occurrence of the token in a string this script writes gets redacted — see
  // `redact` for why this is a belt-and-braces second layer, not the only one.
  activeSecret = config.token

  const tenantClaimPresent = jwtHasTenantClaim(config.token)
  if (tenantClaimPresent !== true) {
    if (!flags.allowTenantless) {
      writeErr(
        'MS_TOKEN does not carry a tenantId claim. Refusing to run: a token without one may be a '
        + 'tenantless platform-admin token, and this pull authorizes through a path that lets an '
        + 'untenanted caller pick its target tenant via tenantId/x-tenant-id — the exact cross-tenant '
        + 'hole operator-scope exists to close. Mint MS_TOKEN from an admin service account BOUND TO '
        + 'the target tenant, or pass --allow-tenantless to proceed anyway (not recommended).\n',
      )
      return 1
    }
    writeErr(
      'warning: MS_TOKEN does not declare a tenantId claim; proceeding only because --allow-tenantless '
      + 'was passed. This run has the same authority as a tenantless platform admin scoped by '
      + `MS_TENANT_ID=${config.tenantId} — verify that scoping is enforced server-side for this token.\n`,
    )
  }

  const applyFlag = flags.apply === true && flags.dryRunOnly !== true
  const results = []
  // Redaction runs on the OBJECT, before it becomes a JSON string — see the module header's layer
  // (3) for why a text-only pass over the already-serialized line is not enough on its own.
  function writeResultLine(result) {
    writeOut(`${JSON.stringify(redactDeep(result))}\n`)
  }
  // A per-request timeout (`MS_TIMEOUT_MS`, see `postJson`) bounds each individual HTTP call, but a
  // long enough project list — or enough of them each running right up to that bound — could still
  // keep this process alive far longer than anyone scheduled it for. This is the backstop across the
  // WHOLE run: once the deadline passes, this loop stops STARTING new projects — every remaining one
  // is recorded as failed WITHOUT another HTTP call. A project already in flight when the deadline
  // passes still runs to completion (its own `MS_TIMEOUT_MS` bounds it), so the worst-case total run
  // time is this budget PLUS up to 2 x MS_TIMEOUT_MS — the in-flight project's dry-run and, if it
  // gets that far, its apply — not a hard ceiling on the process's own lifetime.
  const runDeadlineAt = Date.now() + config.totalTimeoutMs
  for (const projectNo of config.projectNos) {
    if (Date.now() > runDeadlineAt) {
      const result = { projectNo, action: 'error', error: 'total run timeout exceeded', failed: true, durationMs: 0 }
      results.push(result)
      writeResultLine(result)
      continue
    }
    const result = await pullOneProject({
      apiBase: config.apiBase,
      token: config.token,
      tenantId: config.tenantId,
      projectNo,
      applyFlag,
      timeoutMs: config.timeoutMs,
    })
    results.push(result)
    writeResultLine(result)
  }

  const summary = summarize(results, applyFlag)
  writeOut(`${JSON.stringify(redactDeep({ summary }))}\n`)
  return summary.failed > 0 ? 1 : 0
}

// ONLY run when this file is the process entry point — never on `import` (the test suite imports
// `main`/`pullOneProject`/etc. directly and drives them with a mocked `fetch`, and an unconditional
// auto-run here would call `process.exit` out from under that import).
const isEntryPoint = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href

if (isEntryPoint) {
  // NEVER `process.exit(code)` here — see the module header's Windows note. `process.exitCode = code`
  // plus a plain `return` lets the event loop drain NATURALLY: every timer this script starts is
  // UNREF'd and `clearTimeout`'d the moment it is done with (`postJson`'s `finally`), and a bare
  // client-side `fetch` was checked directly against this repo's own Node runtime to confirm it does
  // NOT keep the process alive waiting for a keep-alive socket to be reused (a script that fetches
  // once and returns exits in well under a second, live server or not) — so there is nothing left for
  // `process.exit()` to have been rescuing this script FROM. What it was actually doing is forcing an
  // IMMEDIATE, uncooperative shutdown that does not wait for libuv to finish closing whatever handles
  // (undici's internal timers included) were still mid-close at that exact instant — which is
  // precisely what 222's real run hit: `Assertion failed: !(handle->flags & UV_HANDLE_CLOSING) …
  // src\win\async.c, line 76`, crashing with exit code -1073740791 even though every line of this
  // script's own output had already been written successfully. The extra `setImmediate` tick below
  // costs nothing (this script exits either way, usually within milliseconds of `main` resolving) and
  // gives libuv one more turn of the loop to finish any close that was already in flight, as a second,
  // cheap margin under the real fix (removing `process.exit()` itself).
  main(process.argv.slice(2), process.env)
    .then(async (code) => {
      process.exitCode = code
      await new Promise((resolve) => { setImmediate(resolve) })
    })
    .catch((error) => {
      writeErr(`${error && error.stack ? error.stack : String(error)}\n`)
      process.exitCode = 1
    })
}
