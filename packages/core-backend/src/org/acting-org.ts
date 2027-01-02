/**
 * The organization a session request acts in (ADR v5 C.0 / C.1 MO-S1, I-06).
 *
 * One resolver: the claim is read by the session-org resolver AOI-0 shipped for attendance
 * (plugins/plugin-attendance/lib/attendance-session-org.cjs), and this module is the core's door to it, so both sides
 * answer the same for the same request. The answer is the verified claim of the session token
 * (`req.authenticatedTenantId`, src/auth/jwt-middleware.ts) and nothing else: no header, body or query field and not
 * `req.user.tenantId`, which a header can fill in compatibility mode.
 *
 * Callers decide the mode: compatibility mode keeps reading what it reads today and does not come here.
 */
import { createRequire } from 'node:module'
import { basename, resolve } from 'node:path'
import type { Request, Response } from 'express'
import { jsonError } from '../util/response'
import { isOrgActive, type OrgQuery } from './org-membership'

interface SharedSessionOrgResolver {
  readonly SESSION_ORG_REQUIRED_CODE: string
  readonly SESSION_ORG_REQUIRED_MESSAGE: string
  readAttendanceSessionOrgClaimV1(req: unknown): string | null
}

let shared: SharedSessionOrgResolver | undefined

// The bundled plugin file, from either src/ or dist/src/ (both on-prem packages and the image ship plugins/). Loaded
// on first use, so a process that never reaches strict mode never loads it.
function sharedResolver(): SharedSessionOrgResolver {
  if (!shared) {
    const root = resolve(__dirname, '../..')
    const workspace = resolve(root, basename(root) === 'dist' ? '../../..' : '../..')
    shared = createRequire(__filename)(resolve(workspace, 'plugins/plugin-attendance/lib/attendance-session-org.cjs')) as SharedSessionOrgResolver
  }
  return shared
}

/** The verified session organization, trimmed; null when the session carries none. */
export function actingOrgOf(req: Request): string | null {
  return sharedResolver().readAttendanceSessionOrgClaimV1(req)
}

/** 403 SESSION_ORG_REQUIRED, in the words the attendance routes already use. */
export function refuseWithoutSessionOrg(res: Response): void {
  const resolver = sharedResolver()
  jsonError(res, 403, resolver.SESSION_ORG_REQUIRED_CODE, resolver.SESSION_ORG_REQUIRED_MESSAGE)
}

/** Strict mode: the acting organization, or null after answering 403 SESSION_ORG_REQUIRED. */
export function requireActingOrg(req: Request, res: Response): string | null {
  const orgId = actingOrgOf(req)
  if (orgId) return orgId
  refuseWithoutSessionOrg(res)
  return null
}

/** An organization id an entry without a session may act for: as stored, with no white space around it. */
export function isEntryOrgId(orgId: string | null | undefined): orgId is string {
  return !!orgId && orgId.trim() === orgId
}

/** Strict entries without a session act only for the active organization of the verified object. */
export async function deriveEntryOrg(
  query: OrgQuery, orgId: string | null | undefined,
): Promise<{ actingOrgId: string } | null> {
  if (!isEntryOrgId(orgId) || !await isOrgActive(query, orgId)) return null
  return { actingOrgId: orgId }
}
