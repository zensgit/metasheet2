import type { Request, Response } from 'express'
import { requireActingOrg } from '../org/acting-org'
import { isMultiOrgStrict } from '../org/multi-org-mode'

export type AuditReadScope = { attribution: 'org'; orgId: string } | { attribution: 'platform' | 'legacy' }

/** The route checks platform authority for either explicit non-organization selection. */
export function auditReadScope(req: Request, res: Response): AuditReadScope | null | undefined {
  if (!isMultiOrgStrict()) return undefined
  const orgId = requireActingOrg(req, res)
  if (!orgId) return null
  const attribution = req.query.orgAttribution
  return attribution === 'platform' || attribution === 'legacy' ? { attribution } : { attribution: 'org', orgId }
}

export function auditScopeCondition(scope: AuditReadScope, params: unknown[]): string {
  params.push(scope.attribution)
  const attribution = `org_attribution = $${params.length}`
  if (scope.attribution !== 'org') return attribution
  params.push(scope.orgId)
  return `${attribution} AND org_id = $${params.length}`
}
