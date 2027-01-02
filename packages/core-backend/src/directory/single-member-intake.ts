import { randomUUID } from 'node:crypto'
import { query, transaction } from '../db/pg'
import {
  fetchDingTalkAppAccessToken,
  getDingTalkUserDetail,
  listDingTalkDepartmentUsers,
} from '../integrations/dingtalk/client'
import { fetchAllDepartments } from './adapters/dingtalk-directory-adapter'
import { getNextDirectoryUserCursor } from './directory-user-pagination'
import type { DirectoryMemberRecord, DirectoryDepartmentRecord } from './directory-adapter'
import { readDirectoryIdentityStatus } from './integration-identity'
import {
  buildDepartmentPathMap,
  DirectoryConflictError,
  DirectoryNotFoundError,
  parseIntegrationConfig,
  upsertDirectoryAccountDepartments,
} from './directory-sync'
import { directoryAccountHasOwnerReview } from './account-owner-review'
import { lockDirectoryIdentitySources } from './identity-source-lock'

interface ClaimInput {
  integrationId: string
  externalUserId: string
  actorId: string
  orgId: string
  // Only the server-side comparison service supplies this just-read full directory census.
  batchSelection?: {
    revision: string
    departments: Map<string, DirectoryDepartmentRecord>
    member: DirectoryMemberRecord & { unionId: string }
  }
}
interface Connection {
  id: string
  org_id: string
  corp_id: string
  name: string
  status: string
  provider: string
  config: Record<string, unknown>
  revision: string
}
interface Account {
  id: string
  corp_id: string
  integration_id: string
  external_user_id: string
  union_id: string
  open_id: string | null
  is_active: boolean
  external_key: string
  deprovision_policy_override: string | null
}
type Client = Parameters<Parameters<typeof transaction>[0]>[0]

function requireEligible(condition: unknown, message: string): asserts condition {
  if (!condition) throw new DirectoryConflictError(message)
}

const CONNECTION =
  'SELECT id, org_id, corp_id, name, status, provider, config, xmin::text AS revision FROM directory_integrations'
const OWNER = `SELECT id, corp_id, integration_id, external_user_id, union_id, open_id, external_key, is_active, deprovision_policy_override
  FROM directory_accounts WHERE provider='dingtalk' AND (corp_id=$1 OR NULLIF(corp_id,'') IS NULL) AND (external_user_id=$2 OR union_id=$3 OR external_key=$3 OR ($4::text IS NOT NULL AND (open_id=$4 OR external_key=$4)))`

/** Read the selected person's detail, then verify they occur on a member page of a visible department. */
async function readVisibleMember(target: Connection, externalUserId: string) {
  const config = parseIntegrationConfig(target)
  const departments = await fetchAllDepartments(config, target.name)
  const token = await fetchDingTalkAppAccessToken(config)
  const options = { baseUrl: config.baseUrl }
  const member = await getDingTalkUserDetail(token, externalUserId, options)
  const unionId = member.unionId?.trim()
  const departmentIds = [...new Set(member.departmentIds.filter((id) => departments.has(id)))]
  requireEligible(
    member.userId === externalUserId &&
      unionId &&
      departmentIds.length &&
      ![false, 'false', 0, '0'].some((value) => member.source.active === value),
    'Member has no eligible identity in the current directory scope',
  )
  for (const departmentId of departmentIds) {
    let cursor: number | null = 0
    const seen = new Set<number>([0])
    while (cursor !== null) {
      const page = await listDingTalkDepartmentUsers(token, departmentId, cursor, config.pageSize ?? 50, options)
      const listed = page.users.find((person) => person.userId === externalUserId)
      if (listed) {
        requireEligible(
          !listed.unionId || listed.unionId === unionId,
          'Member identity changed during the directory read',
        )
        return { member: { ...member, unionId, departmentIds }, departments }
      }
      cursor = getNextDirectoryUserCursor(page, seen)
      if (cursor !== null) seen.add(cursor)
    }
  }
  throw new DirectoryConflictError('Member is no longer listed in the current directory scope')
}

async function ensureDepartmentPaths(
  client: Client,
  integrationId: string,
  { member, departments }: { member: DirectoryMemberRecord; departments: Map<string, DirectoryDepartmentRecord> },
) {
  const required = new Set<string>()
  for (const id of member.departmentIds) {
    let current: string | null = id
    while (current && !required.has(current)) {
      required.add(current)
      current = departments.get(current)?.parentId ?? null
      if (current && !departments.has(current)) break // A configured subtree can start below the enterprise root.
    }
  }
  const paths = buildDepartmentPathMap(departments)
  const deptIds = new Map<string, string>()
  for (const externalId of required) {
    const dept = departments.get(externalId)!
    // Never overwrite a shared department. Its name, manager data and routing belong to normal sync.
    await client.query(
      `INSERT INTO directory_departments(integration_id,provider,external_department_id,external_parent_department_id,name,full_path,order_index,is_active,raw)
      VALUES ($1,'dingtalk',$2,$3,$4,$5,$6,true,'{}'::jsonb) ON CONFLICT(integration_id,external_department_id) DO NOTHING`,
      [integrationId, externalId, dept.parentId, dept.name, paths.get(externalId), dept.order],
    )
    const { rows } = await client.query(
      `SELECT id FROM directory_departments WHERE integration_id=$1 AND provider='dingtalk'
      AND external_department_id=$2 AND is_active AND external_parent_department_id IS NOT DISTINCT FROM $3 FOR SHARE`,
      [integrationId, externalId, dept.parentId],
    )
    requireEligible(rows.length === 1, 'Target department changed; refresh the directory before claiming the member')
    deptIds.set(externalId, rows[0].id)
  }
  return deptIds
}

/** Intake moves a directory row only. Admission, personal identity binding and login grants remain explicit operations. */
export async function claimDingTalkDirectoryMember({
  integrationId: requestedIntegrationId,
  externalUserId,
  orgId,
  actorId,
  batchSelection,
}: ClaimInput): Promise<{ accountId: string; status: 'claimed' | 'already_present' }> {
  const initial = await query<Connection>(
    `${CONNECTION} WHERE id=$1 AND org_id=$2 AND provider='dingtalk' AND status='active'`,
    [requestedIntegrationId, orgId],
  )
  const target = initial.rows[0]
  if (!target) throw new DirectoryNotFoundError('Active DingTalk directory not found')
  const integrationId = target.id
  requireEligible(target.config?.connectionDisabled !== true, 'Connection disabled')
  requireEligible(
    target.corp_id && readDirectoryIdentityStatus({ corpId: target.corp_id, config: target.config }) === 'verified',
    'Confirm the target application and enterprise before member intake',
  )
  if (batchSelection) {
    requireEligible(batchSelection.revision === target.revision && batchSelection.member.userId === externalUserId,
      'Connection or member changed since the batch selection')
  }
  const visible = batchSelection ?? await readVisibleMember(target, externalUserId)
  const { member } = visible
  const ids = [target.corp_id, externalUserId, member.unionId, member.openId?.trim() || null]
  const discovery = await query<Account>(OWNER, ids)
  requireEligible(discovery.rows.length <= 1, 'Member has conflicting directory owners')
  const sourceId = discovery.rows[0]?.integration_id ?? null
  const pair = [...new Set(sourceId ? [sourceId, integrationId] : [integrationId])].sort()
  return transaction(async (client) => {
    await client.query('SET TRANSACTION ISOLATION LEVEL READ COMMITTED')
    await client.query("SET LOCAL lock_timeout='3s'")
    await lockDirectoryIdentitySources(client, pair)
    // A concurrent alias insertion otherwise has no row to lock. Keep this fence local to the short commit, after the provider read.
    await client.query('LOCK TABLE directory_accounts IN SHARE ROW EXCLUSIVE MODE NOWAIT')
    const connections = await client.query(
      `${CONNECTION} WHERE id=ANY($1::uuid[]) AND org_id=$2 AND provider='dingtalk' AND corp_id=$3 ORDER BY id FOR UPDATE`,
      [pair, orgId, target.corp_id],
    )
    requireEligible(connections.rows.every((row) => row.config?.connectionDisabled !== true), 'Connection disabled')
    const current = connections.rows.find((r) => r.id === integrationId)
    requireEligible(
      connections.rows.length === pair.length && current?.status === 'active' && current.revision === target.revision,
      'Connection organization, enterprise or configuration changed',
    )
    const { rows } = await client.query(`${OWNER} FOR UPDATE`, ids)
    const account = rows[0] as Account | undefined
    requireEligible(
      rows.length <= 1 &&
        (!account ||
          (account.corp_id === target.corp_id &&
            account.external_user_id === externalUserId &&
            account.union_id === member.unionId)),
      'Directory owner or stable identity changed',
    )
    if (account?.integration_id === integrationId && account.is_active)
      return { accountId: account.id, status: 'already_present' } as const
    requireEligible(account?.id === discovery.rows[0]?.id, 'Directory owner changed during intake')
    if (account) {
      requireEligible(!batchSelection, 'Historical directory owners require individual review')
      requireEligible(
        sourceId !== integrationId &&
          account.integration_id === sourceId &&
          connections.rows.find((r) => r.id === sourceId)?.status === 'paused' &&
          !account.is_active &&
          !account.deprovision_policy_override,
        'Historical directory owner must be paused and member inactive',
      )
    }
    const accountId = account?.id ?? randomUUID()
    await client.query('LOCK TABLE user_external_identities, directory_account_links IN SHARE MODE NOWAIT')
    const held = await client.query(
      `SELECT 1 FROM directory_account_links WHERE directory_account_id=$1 AND
        (local_user_id IS NOT NULL OR link_status <> 'unmatched' OR COALESCE(match_strategy,'none') <> 'none' OR reviewed_by IS NOT NULL)
      UNION ALL SELECT 1 FROM user_external_identities WHERE provider='dingtalk' AND (corp_id=$2 OR NULLIF(corp_id,'') IS NULL) AND
        (provider_union_id=$3 OR provider_open_id=ANY($4::text[]) OR external_key=ANY($5::text[]))
      UNION ALL SELECT 1 FROM directory_accounts a JOIN directory_integrations i ON i.id=a.integration_id
        WHERE a.id=$1 AND ${directoryAccountHasOwnerReview}
      UNION ALL SELECT 1 FROM directory_deprovision_events WHERE directory_account_id=$1
      UNION ALL SELECT 1 FROM dingtalk_login_repairs WHERE $1::uuid=ANY(source_account_ids)
      UNION ALL SELECT 1 FROM directory_sync_runs WHERE integration_id=ANY($6::uuid[]) AND status='running'
      UNION ALL SELECT 1 FROM provider_org_transfers WHERE (source_integration_id=ANY($6::uuid[]) OR target_integration_id=ANY($6::uuid[])) AND status NOT IN ('applied','cancelled')
      UNION ALL SELECT 1 FROM directory_handovers WHERE (source_integration_id=ANY($6::uuid[]) OR target_integration_id=ANY($6::uuid[])) AND state<>'rolled_back'
      UNION ALL SELECT 1 FROM dingtalk_approval_card_deliveries d JOIN approval_instances i ON i.id=d.instance_id WHERE d.integration_id=ANY($6::uuid[]) AND d.recipient_dingtalk_user_id=$7 AND i.status='pending' AND d.card_state='sent'
      UNION ALL SELECT 1 FROM directory_account_departments WHERE directory_account_id=$1 AND is_manager LIMIT 1`,
      [
        accountId,
        target.corp_id,
        member.unionId,
        [member.openId, account?.open_id].filter(Boolean),
        [member.unionId, account?.external_key, member.openId, account?.open_id]
          .filter(Boolean)
          .flatMap((k) => [k, `${target.corp_id}:${k}`]),
        pair,
        externalUserId,
      ],
    )
    requireEligible(
      !held.rows.length,
      'Historical member has binding, governance or approval dependencies requiring review',
    )
    const departmentIdMap = await ensureDepartmentPaths(client, integrationId, visible)
    if (account)
      await client.query('DELETE FROM directory_account_departments WHERE directory_account_id=$1', [accountId])
    await client.query(
      `INSERT INTO directory_accounts(id,integration_id,provider,corp_id,external_user_id,union_id,external_key,open_id,name,nick,email,mobile,job_number,title,avatar_url,raw,is_active)
      VALUES($1,$2,'dingtalk',$3,$4,$5,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14::jsonb,true)
      ON CONFLICT(id) DO UPDATE SET integration_id=EXCLUDED.integration_id, is_active=true, external_key=EXCLUDED.external_key, open_id=EXCLUDED.open_id,
        name=EXCLUDED.name, nick=EXCLUDED.nick, email=EXCLUDED.email, mobile=EXCLUDED.mobile, job_number=EXCLUDED.job_number, title=EXCLUDED.title,
        avatar_url=EXCLUDED.avatar_url, raw=EXCLUDED.raw, last_seen_at=now(), updated_at=now()`,
      [
        accountId,
        integrationId,
        target.corp_id,
        externalUserId,
        member.unionId,
        member.openId?.trim() || null,
        member.name,
        member.nick,
        member.email,
        member.mobile,
        member.jobNumber,
        member.title,
        member.avatarUrl,
        JSON.stringify(member.source),
      ],
    )
    await upsertDirectoryAccountDepartments(client, {
      users: [member],
      accountIdMap: new Map([[externalUserId, { id: accountId }]]),
      departmentIdMap,
    })
    await client.query(
      `INSERT INTO audit_logs(event_type,event_category,resource_type,resource_id,action,action_details,user_name,org_id,org_attribution)
      VALUES('DIRECTORY_SINGLE_MEMBER_INTAKE','SECURITY','directory_account',$1,'claim',jsonb_build_object('sourceIntegrationId',$2::text,'targetIntegrationId',$3::text),$4,$5,'org')`,
      [accountId, sourceId, integrationId, actorId, orgId],
    )
    return { accountId, status: 'claimed' } as const
  }).catch((error) => {
    if (['40P01', '40001', '55P03', '23505'].includes(error?.code)) {
      throw new DirectoryConflictError('Directory is busy or the member changed; refresh and retry')
    }
    throw error
  })
}
