/**
 * Enterprise profile of an organization: the name the shell shows, and the routes that edit it.
 *
 *   GET /api/org-profiles/mine   any signed-in session: the profiles of the caller's own organizations
 *   GET /api/admin/org-profile   platform administrators: the profile of the session organization
 *   PUT /api/admin/org-profile   platform administrators: create or change that profile
 *
 * WHICH ORGANIZATION. The two administrator routes act on exactly one organization: the one carried
 * by the verified session token, `req.authenticatedTenantId`. Nothing a request brings can name
 * another one. The body, the query string, the path, the `x-tenant-id` and `x-org-id` headers and
 * `req.user.tenantId` (which a header fills when the token carries no organization) are never read
 * for it. A session without an organization is answered 409; there is no fallback to `default`. The
 * caller must also be an active member of that organization when the request runs. The write checks
 * this again inside its transaction: it takes the caller's account row and then the membership row
 * FOR SHARE and holds both until the write is committed, so an account disable or a membership
 * deactivation that is in flight makes the write wait and then refuse, and one that comes later waits
 * for the write.
 *
 * WHAT A REQUEST MAY BRING. No route takes a query parameter: any query key is answered 400. The
 * write takes `name`, `shortName` and `expectedVersion` and nothing else: any other body key is
 * answered 400 instead of being ignored.
 *
 * WHO. The administrator routes use the platform administrator check of the administrator routes
 * (`ensurePlatformAdmin`), as the first statement of the handler. A caller who fails it gets no
 * profile, membership or integration read and no write from these routes, and no audit record. What
 * runs before the check is authentication, which is not part of that promise: the route's own
 * `authenticate` (and, in src/index.ts, the global session gate before it) verifies the token, reading
 * the caller's account, session state and memberships, and `AuthService.verifyToken` may write a role
 * assignment of its own (the attendance self-service back-fill for a caller who is not an
 * administrator). The check itself reads the role of the verified user and, when that does not
 * decide, the caller's RBAC roles.
 * This write does not check the administrator right again inside its transaction, because an
 * enterprise display name grants no access. Some other writes do check it again there, under the
 * access-graph locks (admin/platform-actor-authority.ts). Examples, not a complete list: the role
 * catalog lock in routes/roles.ts (lockRoleCatalogAuthority), several user administration writes in
 * routes/admin-users.ts, the platform role assign and unassign commands
 * (admin/platform-role-assign-command.ts, admin/platform-role-unassign-command.ts) and the stock
 * preparation project delete (services/stock-preparation-project-delete-authority.ts). A demotion that
 * commits while a write is running does not stop this write; the account lock above does stop it for a
 * disabled account.
 *
 * WHAT THE READ SHOWS. `/mine` lists the organizations the caller is an active member of, through
 * the function `/api/auth/session-orgs` uses, and adds their names. There is no route that reads a
 * profile by organization identifier, lists profiles, or searches by name.
 *
 * FAILURES. Whatever fails, the administrator check included, the answer is one fixed 503. The log
 * line carries the error class and the SQLSTATE and nothing else. The audit record of a write names
 * the fields that changed, never their values. It is written after the transaction has committed,
 * through `auditLog`, which logs and counts its own failure and does not raise it (audit/audit.ts): a
 * change whose audit write fails is still answered 200 and stays saved, without its record. Every
 * caller of `auditLog` shares this.
 *
 * CACHING. Every answer these routes produce carries `Cache-Control: private, no-store`, and so do the
 * refusals given in front of them: src/index.ts sets it for ORG_PROFILE_HTTP_PREFIXES before its JSON
 * body parser and before its global session gate, so a body the parser cannot read and a session the
 * gate refuses are answered with it too. Each route here sets it again as its first handler, for a
 * router mounted on its own. An answer given by middleware src/index.ts runs before that mount, such
 * as a CORS preflight (which has no body), does not carry it.
 */
import type { Request, RequestHandler, Response } from 'express'
import { Router } from 'express'
import { auditLog } from '../audit/audit'
import { authService } from '../auth/AuthService'
import { Logger } from '../core/logger'
import { query, transaction } from '../db/pg'
import { authenticate } from '../middleware/auth'
import {
  normalizeOrgProfileName,
  normalizeOrgProfileShortName,
} from '../org-profile/org-profile-text'
import { jsonError, jsonOk } from '../util/response'
import { ensurePlatformAdmin } from './admin-users'

const logger = new Logger('OrgProfileRoutes')

const NO_STORE = 'private, no-store'

/** The only keys the write accepts. */
const WRITE_FIELDS: readonly string[] = ['name', 'shortName', 'expectedVersion']

/** `version` is a PostgreSQL integer. */
const MAX_VERSION = 2147483647

type Handler = (req: Request, res: Response) => Promise<void>

/** Error class and SQLSTATE only: a driver message can repeat stored values. */
function failureToken(error: unknown): string {
  const name = error instanceof Error && /^[A-Za-z0-9_]{1,64}$/.test(error.name) ? error.name : 'Error'
  const code = (error as { code?: unknown } | null)?.code
  return typeof code === 'string' && /^[0-9A-Z]{5}$/.test(code) ? `${name} ${code}` : name
}

/**
 * The path prefixes of the routes below. src/index.ts mounts `orgProfileNoStoreMiddleware` on them
 * before its body parser and its session gate. Express matches a mount path by whole segments and
 * without regard to case, as it matches the routes themselves.
 */
export const ORG_PROFILE_HTTP_PREFIXES: string[] = ['/api/org-profiles', '/api/admin/org-profile']

/** Marks the answer `private, no-store`, whatever it turns out to be. Also the first handler of every route. */
export const orgProfileNoStoreMiddleware: RequestHandler = (_req, res, next) => {
  res.setHeader('Cache-Control', NO_STORE)
  next()
}

/**
 * Every route ends here. A handler that fails at any step, the administrator check included, is answered
 * with the one fixed 503 instead of leaving the request without an answer.
 */
function answering(scope: string, handler: Handler): RequestHandler {
  return async (req, res) => {
    try {
      await handler(req, res)
    } catch (error) {
      logger.error(`org profile ${scope} failed: ${failureToken(error)}`)
      if (res.headersSent) return
      jsonError(res, 503, 'ORG_PROFILE_UNAVAILABLE', 'Organization profile is temporarily unavailable')
    }
  }
}

/** The organization of the verified session token, or '' when the session has none. Nothing else is consulted. */
function sessionOrgIdOf(req: Request): string {
  return typeof req.authenticatedTenantId === 'string' ? req.authenticatedTenantId.trim() : ''
}

/** The signed-in user, from `req.user.id` only. */
function sessionUserIdOf(req: Request): string {
  const id = req.user?.id
  return typeof id === 'string' ? id.trim() : typeof id === 'number' ? String(id) : ''
}

/** No route here takes a query parameter. Any query key is refused, whatever it is called. */
function refusedQuery(req: Request, res: Response): boolean {
  if (Object.keys(req.query ?? {}).length === 0) return false
  jsonError(res, 400, 'ORG_PROFILE_UNKNOWN_PARAMETERS', 'This endpoint accepts no query parameters')
  return true
}

function refuseWithoutSessionOrg(res: Response): void {
  jsonError(res, 409, 'SESSION_ORG_REQUIRED', 'An authenticated session organization is required')
}

function refuseNotMember(res: Response): void {
  jsonError(res, 403, 'SESSION_ORG_NOT_MEMBER', 'Not an active member of the session organization')
}

/** `field` and `reason` are fixed tokens of this file, never text taken from the request. */
function refuseInvalid(res: Response, field: string, reason: string): void {
  jsonError(res, 400, 'ORG_PROFILE_INVALID', 'The organization profile request is not valid', { field, reason })
}

interface StoredProfile {
  name: string
  shortName: string | null
  version: number
}

interface ProfileRow {
  org_id: string
  name: string
  short_name: string | null
  version: number | string
}

const storedProfileOf = (row: ProfileRow): StoredProfile => ({
  name: row.name,
  shortName: row.short_name,
  version: Number(row.version),
})

/** Profiles of exactly the listed organizations. An organization without a row is absent from the map. */
async function readProfilesOf(orgIds: readonly string[]): Promise<Map<string, StoredProfile>> {
  const profiles = new Map<string, StoredProfile>()
  if (orgIds.length === 0) return profiles
  const result = await query<ProfileRow>(
    'SELECT org_id, name, short_name, version FROM org_profiles WHERE org_id = ANY($1::text[])',
    [[...orgIds]],
  )
  for (const row of result.rows) profiles.set(row.org_id, storedProfileOf(row))
  return profiles
}

/**
 * A name to offer in the edit form: the enterprise name an administrator typed into the DingTalk
 * directory integration of this same organization. Only that one text is selected, never the rest of
 * the integration configuration. It is offered only when the organization's active DingTalk
 * integrations agree on one name and that name passes the name rule. It is a convenience: when it
 * cannot be read, the form is answered without it.
 */
async function readSuggestedName(orgId: string): Promise<string | null> {
  try {
    const result = await query<{ corp_name: string | null }>(
      `SELECT DISTINCT btrim(config->>'corpName') AS corp_name
       FROM directory_integrations
       WHERE org_id = $1
         AND provider = 'dingtalk'
         AND status = 'active'
         AND btrim(coalesce(config->>'corpName', '')) <> ''
       LIMIT 2`,
      [orgId],
    )
    if (result.rows.length !== 1) return null
    const name = normalizeOrgProfileName(result.rows[0].corp_name)
    return name.ok === false ? null : name.value
  } catch (error) {
    logger.warn(`org profile name suggestion unavailable: ${failureToken(error)}`)
    return null
  }
}

interface WriteInput {
  name: string
  shortName: string | null
  expectedVersion: number
}

/** The write body, or null after the 400 has been sent. */
function readWriteInput(req: Request, res: Response): WriteInput | null {
  const body: unknown = req.body
  if (body === null || typeof body !== 'object' || Array.isArray(body)) {
    refuseInvalid(res, 'body', 'not_object')
    return null
  }
  const record = body as Record<string, unknown>
  if (Object.keys(record).some((key) => !WRITE_FIELDS.includes(key))) {
    jsonError(res, 400, 'ORG_PROFILE_UNKNOWN_FIELDS', 'Request body contains fields not accepted by this endpoint')
    return null
  }
  for (const field of WRITE_FIELDS) {
    if (!Object.prototype.hasOwnProperty.call(record, field)) {
      refuseInvalid(res, field, 'required')
      return null
    }
  }
  const name = normalizeOrgProfileName(record.name)
  if (name.ok === false) {
    refuseInvalid(res, 'name', name.problem)
    return null
  }
  const shortName = normalizeOrgProfileShortName(record.shortName)
  if (shortName.ok === false) {
    refuseInvalid(res, 'shortName', shortName.problem)
    return null
  }
  const expectedVersion = record.expectedVersion
  if (typeof expectedVersion !== 'number' || !Number.isInteger(expectedVersion) || expectedVersion < 0 || expectedVersion > MAX_VERSION) {
    refuseInvalid(res, 'expectedVersion', 'not_version')
    return null
  }
  return { name: name.value, shortName: shortName.value, expectedVersion }
}

type WriteOutcome =
  | { kind: 'not_member' }
  | { kind: 'version_conflict' }
  | { kind: 'unchanged'; version: number }
  | { kind: 'saved'; created: boolean; version: number; fields: string[] }

/**
 * One transaction: the account and the membership are read again and held, the row is locked, the
 * version is compared, and only then is anything written. `expectedVersion` 0 means "there is no
 * profile yet".
 */
async function writeProfile(adminUserId: string, orgId: string, input: WriteInput): Promise<WriteOutcome> {
  return transaction(async (client): Promise<WriteOutcome> => {
    // The account row first, then the membership row: the order of the access-graph protocol
    // (directory/access-graph-mutex.ts: a writer locks every affected users row before it touches a
    // membership), so such a writer cannot hold the membership row while it waits for the account row
    // held here. This write takes no subject authorization version row, so it cannot close the
    // version-row cycle that protocol describes. FOR SHARE makes the account disable (users FOR UPDATE,
    // routes/admin-users.ts) wait until this write has committed; a disable already in flight makes this
    // statement wait and then read the account as inactive. The membership function below reads
    // `users.is_active` too, but locks only the membership row.
    const account = await client.query('SELECT is_active FROM users WHERE id = $1 FOR SHARE', [adminUserId])
    if ((account.rows[0] as { is_active?: unknown } | undefined)?.is_active !== true) return { kind: 'not_member' }
    const memberOf = await authService.resolveSessionTenantId(adminUserId, orgId, client)
    if (memberOf !== orgId) return { kind: 'not_member' }

    const current = await client.query(
      'SELECT org_id, name, short_name, version FROM org_profiles WHERE org_id = $1 FOR UPDATE',
      [orgId],
    )
    const stored = current.rows.length > 0 ? storedProfileOf(current.rows[0] as ProfileRow) : null
    if ((stored?.version ?? 0) !== input.expectedVersion) return { kind: 'version_conflict' }

    if (!stored) {
      const inserted = await client.query(
        `INSERT INTO org_profiles (org_id, name, short_name, version, updated_by)
         VALUES ($1, $2, $3, 1, $4)
         ON CONFLICT (org_id) DO NOTHING
         RETURNING version`,
        [orgId, input.name, input.shortName, adminUserId],
      )
      // Another administrator created the profile between the read and the insert.
      if (inserted.rows.length !== 1) return { kind: 'version_conflict' }
      return { kind: 'saved', created: true, version: 1, fields: input.shortName === null ? ['name'] : ['name', 'shortName'] }
    }

    const fields: string[] = []
    if (stored.name !== input.name) fields.push('name')
    if (stored.shortName !== input.shortName) fields.push('shortName')
    if (fields.length === 0) return { kind: 'unchanged', version: stored.version }

    const updated = await client.query(
      `UPDATE org_profiles
       SET name = $2, short_name = $3, version = version + 1, updated_at = now(), updated_by = $4
       WHERE org_id = $1 AND version = $5
       RETURNING version`,
      [orgId, input.name, input.shortName, adminUserId, input.expectedVersion],
    )
    if (updated.rows.length !== 1) return { kind: 'version_conflict' }
    return { kind: 'saved', created: false, version: Number((updated.rows[0] as { version: number | string }).version), fields }
  })
}

export function orgProfileRouter(): Router {
  const router = Router()

  router.get(
    '/api/org-profiles/mine',
    orgProfileNoStoreMiddleware,
    authenticate,
    answering('read', async (req, res) => {
      const userId = sessionUserIdOf(req)
      if (!userId) {
        jsonError(res, 401, 'UNAUTHENTICATED', 'Authentication required')
        return
      }
      if (refusedQuery(req, res)) return

      const orgIds = await authService.listActiveMembershipOrgIds(userId)
      const profiles = await readProfilesOf(orgIds)
      const sessionOrgId = sessionOrgIdOf(req)
      // One item per membership, in membership order: a row that is not a membership is never shown.
      jsonOk(res, {
        currentOrgId: sessionOrgId !== '' && orgIds.includes(sessionOrgId) ? sessionOrgId : null,
        items: orgIds.map((orgId) => {
          const profile = profiles.get(orgId)
          return { orgId, name: profile?.name ?? null, shortName: profile?.shortName ?? null }
        }),
      })
    }),
  )

  router.get(
    '/api/admin/org-profile',
    orgProfileNoStoreMiddleware,
    authenticate,
    answering('administrator read', async (req, res) => {
      const adminUserId = await ensurePlatformAdmin(req, res)
      if (!adminUserId) return
      if (refusedQuery(req, res)) return
      const orgId = sessionOrgIdOf(req)
      if (!orgId) {
        refuseWithoutSessionOrg(res)
        return
      }
      const memberships = await authService.listActiveMembershipOrgIds(adminUserId)
      if (!memberships.includes(orgId)) {
        refuseNotMember(res)
        return
      }

      const profile = (await readProfilesOf([orgId])).get(orgId)
      jsonOk(res, {
        orgId,
        name: profile?.name ?? null,
        shortName: profile?.shortName ?? null,
        version: profile?.version ?? 0,
        suggestedName: await readSuggestedName(orgId),
      })
    }),
  )

  router.put(
    '/api/admin/org-profile',
    orgProfileNoStoreMiddleware,
    authenticate,
    answering('administrator write', async (req, res) => {
      const adminUserId = await ensurePlatformAdmin(req, res)
      if (!adminUserId) return
      if (refusedQuery(req, res)) return
      // The body is judged before the session organization: a body naming an organization is a 400
      // whatever the session holds.
      const input = readWriteInput(req, res)
      if (!input) return
      const orgId = sessionOrgIdOf(req)
      if (!orgId) {
        refuseWithoutSessionOrg(res)
        return
      }

      const outcome = await writeProfile(adminUserId, orgId, input)
      if (outcome.kind === 'not_member') {
        refuseNotMember(res)
        return
      }
      if (outcome.kind === 'version_conflict') {
        jsonError(res, 409, 'ORG_PROFILE_VERSION_CONFLICT', 'The organization profile was changed by someone else; reload it and try again')
        return
      }
      // After the commit. `auditLog` swallows its own failure (it logs and counts it), so a change whose
      // audit write fails is still answered 200 below, saved and without its record.
      if (outcome.kind === 'saved') {
        await auditLog({
          actorId: adminUserId,
          actorType: 'user',
          action: outcome.created ? 'create' : 'update',
          resourceType: 'org-profile',
          resourceId: orgId,
          // Field names only, never a name. `adminUserId` is the key the administrator audit feed reads
          // the actor from (`action_details->>'adminUserId'`): the audit writer keeps only a numeric id
          // in its own user column.
          meta: { adminUserId, orgId, fields: outcome.fields, version: outcome.version },
        })
      }
      jsonOk(res, { orgId, name: input.name, shortName: input.shortName, version: outcome.version })
    }),
  )

  return router
}
