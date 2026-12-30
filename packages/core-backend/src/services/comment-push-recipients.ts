import { query } from '../db/pg'
import { isMultiOrgStrict } from '../org/multi-org-mode'
import { activeMemberInOrgSql } from '../org/org-membership'
import { ORG_OF_SHEET } from '../org/reference-wall'

type Recipient = { userId: string; actingOrgId?: string }

/** One membership snapshot per event. The sheet read check also needs the recipient's verified organization. */
export async function commentPushRecipients(
  owner: { sheetId: string } | { instanceId: string },
  userIds: string[],
): Promise<Recipient[]> {
  if (!isMultiOrgStrict() || !userIds.length) return userIds.map(userId => ({ userId }))
  const org = 'sheetId' in owner ? ORG_OF_SHEET : '(SELECT org_id FROM approval_instances WHERE id = $2)'
  const id = 'sheetId' in owner ? owner.sheetId : owner.instanceId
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
    // A failed audience lookup suppresses the push without failing a committed comment.
    return []
  }
}
