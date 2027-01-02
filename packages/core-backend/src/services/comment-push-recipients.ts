import { query } from '../db/pg'
import type { MessageOrganization } from '../di/identifiers'
import { isMultiOrgStrict } from '../org/multi-org-mode'
import { activeMemberInOrgSql } from '../org/org-membership'
import { ORG_OF_SHEET } from '../org/reference-wall'

type Recipient = { userId: string; actingOrgId?: string }

/** The last argument of a push to one person: nothing when no organization was resolved, as outside strict mode. */
export function fromOrganization(actingOrgId?: string): MessageOrganization {
  return actingOrgId ? [actingOrgId] : []
}

/** One membership snapshot per event. The sheet read check also needs the recipient's verified organization. */
export async function commentPushRecipients(
  owner: { sheetId: string } | { instanceId: string } | { organizationId: string | undefined },
  userIds: string[],
): Promise<Recipient[]> {
  if (!isMultiOrgStrict() || !userIds.length) return userIds.map(userId => ({ userId }))
  const [org, id] = 'sheetId' in owner ? [ORG_OF_SHEET, owner.sheetId]
    : 'instanceId' in owner ? ['(SELECT org_id FROM approval_instances WHERE id = $2)', owner.instanceId]
      : ['$2', owner.organizationId]
  try {
    const { rows } = await query<Recipient>(
      `SELECT recipient.user_id AS "userId", o.org_id AS "actingOrgId"
         FROM unnest($1::text[]) WITH ORDINALITY AS recipient(user_id, position)
         JOIN orgs o ON o.org_id = ${org} AND o.status = 'active'
        WHERE ${activeMemberInOrgSql('recipient.user_id', 'o.org_id')}
        ORDER BY recipient.position`,
      [userIds, id],
    )
    return rows
  } catch {
    // A failed audience lookup suppresses the push without failing what is already committed.
    return []
  }
}
