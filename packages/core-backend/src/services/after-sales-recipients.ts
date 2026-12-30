import { getObjectSheetId } from '../multitable/provisioning'
import { isMultiOrgStrict } from '../org/multi-org-mode'
import { actingForSheet, type ObjectOrgQuery } from '../org/object-org'
import { filterActiveMembers } from '../org/org-membership'

/**
 * Of the given people, those a message about an after-sales project may go to: the active members of the organization its
 * ticket sheet belongs to. Null when the project has no such sheet, or the message names another organization: nothing is
 * sent then. In compatibility mode everybody, without a statement.
 */
export async function keepMembersOfAfterSalesProject(
  query: ObjectOrgQuery, projectId: string, tenantId: string, userIds: readonly string[],
): Promise<string[] | null> {
  if (!isMultiOrgStrict()) return [...userIds]
  const { actingOrgId } = await actingForSheet(query, getObjectSheetId(projectId, 'serviceTicket'))
  if (!actingOrgId || actingOrgId !== tenantId) return null
  return filterActiveMembers(query, actingOrgId, userIds)
}
