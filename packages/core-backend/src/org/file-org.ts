import { isMultiOrgStrict } from './multi-org-mode'
import type { OrgQuery } from './org-membership'

/**
 * Whether an uploaded file belongs to the organization. In strict mode one without an organization belongs to none, like
 * one that does not exist. Compatibility mode answers yes and issues no statement.
 */
export async function isFileOfOrg(query: OrgQuery, fileId: string, orgId: string | null | undefined): Promise<boolean> {
  if (!isMultiOrgStrict()) return true
  return (await query('SELECT 1 FROM files WHERE id = $1 AND org_id = $2', [fileId, orgId ?? null])).rows.length === 1
}
