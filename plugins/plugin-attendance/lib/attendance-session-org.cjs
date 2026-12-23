'use strict'

// Attendance org isolation, slice AOI-0 (ADR census-and-adr v3.1, §2.1 and §3.4).
//
// The shared session-org resolver, the two switches it depends on, and the build-complete
// constant that keeps the enforcement leg unreachable until the sealing slice (AOI-10).
//
// Two legs:
//   - Legacy leg (enforcement off, the default): calls the value function a route registered under
//     its kind name and returns that function's own result untouched. A route that moves onto the
//     resolver therefore answers and queries exactly as before. Routes pass only the kind name, so
//     the old value functions are referenced at one registration point instead of at every call
//     site, and the ratchet counts fall as routes move (ADR §1.2).
//   - Session leg (enforcement on, reachable only once the build-complete constant is true):
//       1. no authenticated user id -> 401, the same body the session-bound group routes send;
//       2. ORG := the verified session claim, and nothing else (no user.orgId / workspaceId);
//       3. no claim -> 403 SESSION_ORG_REQUIRED; there is no fallback of any kind (owner ruling D2-A);
//       4. selectors (body, query, header) are flattened, trimmed, blank = absent; any non-blank
//          value that differs from ORG -> 404 NOT_FOUND, and the message never carries a value;
//       5. otherwise { userId, orgId: ORG, source: 'claim' }. With D2-A, 'claim' is the only source.
//     The session leg issues no query: the claim was re-verified against membership when the token
//     was verified, on every request.
//
// Switches (both read once, at plugin activation, by the readers below; registered in
// scripts/ops/global-history-flag-manifest.mjs):
//   - ATTENDANCE_SESSION_ORG_ENFORCE_V1: on only for the exact literal 'true' (no trim, no case
//     folding). While the build-complete constant is false, setting it makes activation throw, so the
//     whole attendance plugin stays down rather than half-enforcing.
//   - ATTENDANCE_JOB_ORG_FANOUT_V1: exact literal 'true'. Independently enables per-org ticks
//     for scheduled auto-shift auto-write and report digest. Reported on the activation status line.
//
// Values-free by construction: nothing here logs or returns an org id that the caller did not
// already hold, and no message carries an environment value.

/**
 * False until the sealing slice (AOI-10) has wired every route family. Only that slice may change it.
 * There is no environment, configuration or request path to override it; tests replace the export.
 */
const ATTENDANCE_SESSION_ORG_ENFORCEMENT_BUILD_COMPLETE = false

const SESSION_ORG_REQUIRED_CODE = 'SESSION_ORG_REQUIRED'
const SESSION_ORG_REQUIRED_MESSAGE = 'An authenticated session organization is required'
const SESSION_ORG_MISMATCH_CODE = 'NOT_FOUND'
const SESSION_ORG_MISMATCH_MESSAGE = 'Organization not found'

const ENFORCEMENT_NOT_SEALED_MESSAGE =
  'ATTENDANCE_SESSION_ORG_ENFORCE_V1 is switched on, but this build has not been sealed for session-org '
  + 'enforcement (its build-complete constant is false). The attendance plugin refuses to activate. Switch '
  + 'ATTENDANCE_SESSION_ORG_ENFORCE_V1 back to false and restart before changing packages.'

function readAttendanceSessionOrgEnforceFlagV1() {
  return process.env.ATTENDANCE_SESSION_ORG_ENFORCE_V1 === 'true'
}

function readAttendanceJobOrgFanoutFlagV1() {
  return process.env.ATTENDANCE_JOB_ORG_FANOUT_V1 === 'true'
}

/**
 * Activation guard (ADR §3.4). Throws when the enforcement switch is on and the build is not sealed.
 * The message names the switch, never its value.
 *
 * @param {boolean} enforce - the result of readAttendanceSessionOrgEnforceFlagV1()
 * @param {boolean} buildComplete - the build-complete constant, read through the module export
 */
function assertAttendanceSessionOrgEnforcementActivatableV1(enforce, buildComplete) {
  if (enforce === true && buildComplete !== true) {
    throw new Error(ENFORCEMENT_NOT_SEALED_MESSAGE)
  }
}

/**
 * The values-free status line logged once when activation succeeds (ADR §3.3 steps 7 and 2 of the
 * rollback, §3.4). Every field is a closed word; no environment value is echoed.
 */
function formatAttendanceSessionOrgStatusLineV1({ shadowMode, enforce, buildComplete, fanout }) {
  const shadow = shadowMode === 'shadow' ? 'shadow' : 'off'
  return 'Attendance session-org status: '
    + `shadow=${shadow} enforce=${enforce === true ? 'on' : 'off'} `
    + `build-complete=${buildComplete === true ? 'yes' : 'no'} job-fanout=${fanout === true ? 'on' : 'off'}`
}

/**
 * The authenticated user id, with the semantics of the plugin's session-bound group routes: the
 * verified principal only, never the x-user-id header.
 */
function readAttendanceAuthenticatedUserIdV1(req) {
  const user = req && req.user
  const raw = user?.id ?? user?.sub ?? user?.userId
  if (typeof raw === 'string' && raw.trim().length > 0) return raw
  if (typeof raw === 'number' && Number.isFinite(raw)) return String(raw)
  return null
}

/**
 * SESS: the verified session claim and nothing else. A blank or non-string claim is absent.
 * Returned trimmed, as the approvals precedent does.
 */
function readAttendanceSessionOrgClaimV1(req) {
  const raw = req ? req.authenticatedTenantId : undefined
  if (typeof raw !== 'string') return null
  const trimmed = raw.trim()
  return trimmed.length > 0 ? trimmed : null
}

// A selector value that cannot be turned into text (an object whose toString throws) is kept as a
// non-blank value that equals no claim, so it is refused rather than thrown.
const UNREADABLE_SELECTOR = '[unreadable selector]'

function selectorText(value) {
  if (typeof value === 'string') return value.trim()
  try {
    return String(value).trim()
  } catch {
    return UNREADABLE_SELECTOR
  }
}

/**
 * Every org selector the request carries, flattened, as trimmed strings; blank values are absent
 * (same reading as the import resolver's selector list). Returns { present, values }: `present` is
 * true when any selector field was supplied at all, so the shadow can tell "absent" from "blank".
 */
function readAttendanceSessionOrgSelectorsV1(req) {
  const supplied = [req?.body?.orgId, req?.query?.orgId, req?.headers?.['x-org-id']]
    .flatMap((value) => (Array.isArray(value) ? value : [value]))
    .filter((value) => value !== undefined && value !== null)
  const values = supplied
    .map((value) => selectorText(value))
    .filter((value) => value.length > 0)
  return { present: supplied.length > 0, values }
}

function sendAttendanceSessionOrgError(res, status, code, message) {
  res.status(status).json({ ok: false, error: { code, message } })
}

/**
 * The refusal of a session without an organization, for the helpers that read the organization
 * without the resolver: the session leg's answer while enforcement is on, their own while it is off.
 */
function attendanceSessionOrgMissingRefusalV1(enforce) {
  return enforce === true
    ? { status: 403, code: SESSION_ORG_REQUIRED_CODE, message: SESSION_ORG_REQUIRED_MESSAGE }
    : { status: 403, code: 'FORBIDDEN', message: 'Authenticated organization not found' }
}

/**
 * The session leg on its own (steps 1-5 above). Answers and returns null on every refusal.
 */
function resolveAttendanceSessionOrgSessionLegV1(req, res, claimOnly = false) {
  const userId = readAttendanceAuthenticatedUserIdV1(req)
  if (!userId) {
    sendAttendanceSessionOrgError(res, 401, 'UNAUTHORIZED', 'User ID not found')
    return null
  }
  const orgId = readAttendanceSessionOrgClaimV1(req)
  if (!orgId) {
    sendAttendanceSessionOrgError(res, 403, SESSION_ORG_REQUIRED_CODE, SESSION_ORG_REQUIRED_MESSAGE)
    return null
  }
  if (!claimOnly) {
    const selectors = readAttendanceSessionOrgSelectorsV1(req)
    if (selectors.values.some((value) => value !== orgId)) {
      sendAttendanceSessionOrgError(res, 404, SESSION_ORG_MISMATCH_CODE, SESSION_ORG_MISMATCH_MESSAGE)
      return null
    }
  }
  return { userId, orgId, source: 'claim' }
}

/**
 * Builds the resolver for one activation. `enforce` is read once, at activation; `buildComplete` is
 * the build-complete constant, read through the module export by the caller; `legacyKinds` maps
 * each route kind to today's value function for that kind. Auto-absence also supplies its
 * validated body so only its legacy reader sees the original untrimmed org value. The legacy leg
 * returns that function's result untouched (sync or async), so a migrated route answers and queries
 * exactly as before while enforcement is off. A kind that is not registered is a programming error
 * on either leg.
 *
 * The factory applies the activation guard itself: enforcement on while the build is not sealed
 * throws the same values-free message as the activation, so a resolver with a reachable session leg
 * cannot be built ahead of the sealing slice, whoever calls it.
 *
 * @param {{
 *   enforce: boolean,
 *   buildComplete: boolean,
 *   legacyKinds: Record<string, (req: object, res: object, validatedBody?: object) => unknown>,
 * }} options
 */
function createAttendanceSessionOrgResolverV1({ enforce, buildComplete, legacyKinds }) {
  if (typeof enforce !== 'boolean') {
    throw new TypeError('createAttendanceSessionOrgResolverV1 needs enforce as a boolean')
  }
  if (typeof buildComplete !== 'boolean') {
    throw new TypeError('createAttendanceSessionOrgResolverV1 needs buildComplete as a boolean')
  }
  assertAttendanceSessionOrgEnforcementActivatableV1(enforce, buildComplete)
  const registry = new Map()
  for (const [kind, legacy] of Object.entries(legacyKinds || {})) {
    if (typeof legacy !== 'function') {
      throw new TypeError(`Attendance session-org kind ${kind} has no legacy value function`)
    }
    registry.set(kind, legacy)
  }
  return function resolveAttendanceSessionOrgV1(req, res, kind, validatedBody) {
    const legacy = registry.get(kind)
    if (!legacy) throw new Error('Attendance session-org kind is not registered')
    if (!enforce) return validatedBody === undefined ? legacy(req, res) : legacy(req, res, validatedBody)
    // These two self reads retain their own selector contracts. Only the org source changes.
    return resolveAttendanceSessionOrgSessionLegV1(req, res, kind === 'leaveBalanceSelf' || kind === 'rulesSelf')
  }
}

module.exports = {
  ATTENDANCE_SESSION_ORG_ENFORCEMENT_BUILD_COMPLETE,
  SESSION_ORG_REQUIRED_CODE,
  SESSION_ORG_REQUIRED_MESSAGE,
  SESSION_ORG_MISMATCH_CODE,
  SESSION_ORG_MISMATCH_MESSAGE,
  ENFORCEMENT_NOT_SEALED_MESSAGE,
  readAttendanceSessionOrgEnforceFlagV1,
  readAttendanceJobOrgFanoutFlagV1,
  assertAttendanceSessionOrgEnforcementActivatableV1,
  formatAttendanceSessionOrgStatusLineV1,
  readAttendanceAuthenticatedUserIdV1,
  readAttendanceSessionOrgClaimV1,
  readAttendanceSessionOrgSelectorsV1,
  attendanceSessionOrgMissingRefusalV1,
  resolveAttendanceSessionOrgSessionLegV1,
  createAttendanceSessionOrgResolverV1,
}
