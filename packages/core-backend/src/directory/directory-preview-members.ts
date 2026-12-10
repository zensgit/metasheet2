import { directoryAccountHasOwnerReview } from './account-owner-review'
import { query } from '../db/pg'
import type { DirectoryDepartmentRecord, DirectoryMemberRecord } from './directory-adapter'
import { isAdminUnboundDirectoryLink, type DirectoryLinkIntentRow } from './directory-link-intent'
import { readDirectoryIdentityStatus } from './integration-identity'

type BindingState = 'unbound' | 'linked' | 'manual_unbound' | 'needs_review'
export interface DirectoryPreviewMember {
  externalUserId: string
  name: string
  departmentNames: string[]
  bindingState: BindingState
  localAccountLabel: string | null
}

interface Evidence extends DirectoryLinkIntentRow {
  member: string
  kind: 'owner' | 'identity'
  trusted: boolean
  inactive_source: boolean
  reviewed: boolean
  label: string | null
}

function classify(rows: Evidence[]): Pick<DirectoryPreviewMember, 'bindingState' | 'localAccountLabel'> {
  const review = { bindingState: 'needs_review', localAccountLabel: null } as const
  const owners = rows.filter(row => row.kind === 'owner')
  if (owners.length > 1 || owners.some(owner => !owner.trusted)) return review
  const owner = owners[0]
  if (isAdminUnboundDirectoryLink(owner)) return { bindingState: 'manual_unbound', localAccountLabel: null }
  if (rows.some(row => !row.trusted)) return review
  if (owner && !(owner.link_status === 'linked' && owner.local_user_id)
    && (owner.local_user_id || owner.reviewed || (owner.link_status && owner.link_status !== 'unmatched')
      || (owner.match_strategy && owner.match_strategy !== 'none'))) return review
  const bound = rows.filter(row => row.local_user_id)
  if (bound.length) {
    const [first] = bound
    if (!first.label || !bound.every(row => row.local_user_id === first.local_user_id && row.label === first.label)) return review
    return { bindingState: 'linked', localAccountLabel: first.label }
  }
  if (owner && !owner.inactive_source) return review
  return { bindingState: 'unbound', localAccountLabel: null }
}

/** Enrich only the already bounded sample. Never use profile fields or predicted email/mobile matches as proof of binding. */
export async function previewAddedMembers(
  integration: { id: string; provider: string; org_id: string; corp_id: string; status: string; config: unknown; revision?: string },
  sampled: DirectoryMemberRecord[],
  departments: Map<string, DirectoryDepartmentRecord>,
  members: Map<string, DirectoryMemberRecord>,
): Promise<DirectoryPreviewMember[]> {
  const result = sampled.map<DirectoryPreviewMember>(member => ({
    externalUserId: member.userId,
    name: member.name,
    departmentNames: [...new Set(member.departmentIds.map(id => departments.get(id)?.name).filter((name): name is string => Boolean(name)))],
    bindingState: 'needs_review',
    localAccountLabel: null,
  }))
  if (!sampled.length || integration.provider !== 'dingtalk' || integration.status !== 'active' || !integration.org_id || !integration.corp_id
    || readDirectoryIdentityStatus({ corpId: integration.corp_id, config: integration.config }) !== 'verified') return result

  // A duplicate elsewhere in the pulled tree also invalidates the identity of a sampled employee.
  const uses = new Map<string, number>()
  for (const member of members.values()) {
    for (const key of new Set([member.unionId?.trim(), member.openId?.trim()])) {
      if (key) uses.set(key, (uses.get(key) ?? 0) + 1)
    }
  }
  const candidates = sampled.flatMap((member, index) => {
    const uid = member.unionId?.trim()
    const oid = member.openId?.trim() || null
    if (!uid || uses.get(uid) !== 1 || (oid && uses.get(oid) !== 1) || !result[index].departmentNames.length
      || [false, 'false', 0, '0'].some(value => member.source?.active === value)) return []
    return [{ member: member.userId, uid, oid }]
  })
  if (!candidates.length) return result

  const rows = await query<Evidence>(
    `WITH sample AS (SELECT * FROM jsonb_to_recordset($1::jsonb) AS s(member text, uid text, oid text)),
     current_target AS (
       SELECT 1 FROM directory_integrations i WHERE i.id = $4 AND i.provider = 'dingtalk'
         AND i.org_id = $3 AND i.corp_id = $2 AND i.status = 'active'
         AND i.xmin::text = $5 AND i.config->'connectionDisabled' IS DISTINCT FROM 'true'::jsonb
     ), evidence AS (
       SELECT s.member, 'owner' AS kind, a.corp_id = $2 AND i.corp_id = $2 AND i.org_id = $3
                AND i.provider = 'dingtalk' AND a.external_user_id = s.member AND a.union_id = s.uid
                AND (s.oid IS NULL OR NULLIF(a.open_id, '') IS NULL OR a.open_id = s.oid) AS trusted,
              i.status = 'paused' AND NOT a.is_active AND a.deprovision_policy_override IS NULL
                AND NOT ${directoryAccountHasOwnerReview}
                AND i.config->'connectionDisabled' IS DISTINCT FROM 'true'::jsonb AS inactive_source,
              l.link_status, l.match_strategy, l.local_user_id, l.reviewed_by IS NOT NULL AS reviewed
       FROM sample s JOIN directory_accounts a ON a.provider = 'dingtalk'
         AND (a.corp_id = $2 OR NULLIF(a.corp_id, '') IS NULL)
         AND (a.external_user_id = s.member OR a.union_id = s.uid OR a.open_id = s.oid OR a.external_key IN (s.uid, s.oid))
       JOIN directory_integrations i ON i.id = a.integration_id
       LEFT JOIN directory_account_links l ON l.directory_account_id = a.id
       UNION ALL
       SELECT s.member, 'identity', e.corp_id = $2 AND e.provider_union_id = s.uid
                AND (NULLIF(e.provider_user_id, '') IS NULL OR e.provider_user_id = s.member)
                AND (s.oid IS NULL OR NULLIF(e.provider_open_id, '') IS NULL OR e.provider_open_id = s.oid)
                AND NOT EXISTS (SELECT 1 FROM directory_integrations i WHERE i.provider = 'dingtalk' AND i.corp_id = $2 AND i.org_id <> $3),
              false, NULL, NULL, e.local_user_id, false
       FROM sample s JOIN user_external_identities e ON e.provider = 'dingtalk'
         AND (e.corp_id = $2 OR NULLIF(e.corp_id, '') IS NULL)
         AND (e.provider_union_id = s.uid OR e.provider_open_id = s.oid OR e.external_key IN (s.uid, s.oid, $2 || ':' || s.uid, $2 || ':' || s.oid))
     )
     SELECT ev.*, coalesce(nullif(trim(u.username), ''), nullif(trim(u.name), '')) AS label
     FROM evidence ev CROSS JOIN current_target
     LEFT JOIN user_orgs m ON ev.trusted AND m.user_id = ev.local_user_id AND m.org_id = $3 AND m.is_active
     LEFT JOIN users u ON u.id = m.user_id AND u.deleted_at IS NULL AND u.purged_at IS NULL
     UNION ALL
     SELECT s.member, 'owner', false, false, NULL, NULL, NULL, false, NULL FROM sample s
       WHERE NOT EXISTS (SELECT 1 FROM current_target)`,
    [JSON.stringify(candidates), integration.corp_id, integration.org_id, integration.id, integration.revision],
  )
  const evidenceByMember = new Map(candidates.map(c => [c.member, [] as Evidence[]]))
  for (const row of rows.rows) evidenceByMember.get(row.member)?.push(row)
  for (const item of result) {
    const evidence = evidenceByMember.get(item.externalUserId)
    if (evidence) Object.assign(item, classify(evidence))
  }
  return result
}
