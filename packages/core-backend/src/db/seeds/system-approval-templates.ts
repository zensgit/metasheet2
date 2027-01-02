/**
 * The approval templates the platform itself ships. They belong to no organization and serve every one: an
 * organization reads and uses them and does not change them. Only what a migration writes for everybody is listed.
 */
import { CANCEL_ROUND_TEMPLATE_ID, CANCEL_ROUND_TEMPLATE_KEY } from './approval-cancel-round-published-definition'

export const SYSTEM_APPROVAL_TEMPLATES = [
  { id: CANCEL_ROUND_TEMPLATE_ID, key: CANCEL_ROUND_TEMPLATE_KEY },
] as const

/** SQL: the row `alias` of approval_templates is one of them, by its identity and not by a label on the row. */
export function systemApprovalTemplateSql(alias: string): string {
  const listed = SYSTEM_APPROVAL_TEMPLATES.map(({ id, key }) => `${alias}.id::text = '${id}' AND ${alias}.key = '${key}'`)
  return `COALESCE(${listed.join(' OR ')}, false)`
}
