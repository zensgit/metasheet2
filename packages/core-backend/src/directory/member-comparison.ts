import { createHash } from 'node:crypto'
import { query } from '../db/pg'
import { auditLog } from '../audit/audit'
import { AccountLinkRefusedError } from '../auth/account-link-refusal'
import { assertUsersCanEnableDingTalkGrant, upsertDingTalkGrants } from '../auth/admin-dingtalk-grants'
import { guardAdminLegacyGrantSwitch } from '../auth/strict-credential-chain'
import { currentStrictGrantUsable } from '../auth/strict-dingtalk-entry'
import { transaction, type UserAccessTransactionClient } from '../auth/user-access-transaction'
import { declareUsersForAccessGraphWrite, lockUsersForAccessGraphWrite } from './access-graph-mutex'
import { directoryAccountHasOwnerReview } from './account-owner-review'
import type { DirectoryMemberRecord } from './directory-adapter'
import { resolveDirectoryAdapter } from './directory-adapter-registry'
import { isAdminUnboundDirectoryLink } from './directory-link-intent'
import {
  admitDirectoryAccountUser,
  buildDepartmentPathMap,
  buildDirectoryAutoAdmissionUsername,
  DirectoryConflictError,
  DirectoryNotFoundError,
  DirectoryValidationError,
  parseIntegrationConfig,
} from './directory-sync'
import { readDirectoryIdentityStatus } from './integration-identity'
import { claimDingTalkDirectoryMember } from './single-member-intake'

interface Connection {
  id: string
  org_id: string
  corp_id: string
  config: Record<string, unknown>
  name: string
  revision: string
  last_success_at: string | null
}
type Caller = Pick<UserAccessTransactionClient, 'query'>
interface Evidence {
  member: string
  owner_count: number
  synced: boolean
  current_owner: boolean
  old_owner: boolean
  historical_unbound: boolean
  owner_review: boolean
  id: string | null
  link_status: string | null
  match_strategy: string | null
  local_user_id: string | null
  label: string | null
  identity_count: number
  same_identity: boolean
  identity_open: boolean
  contact_conflict: boolean
  other_link: boolean
  strict_scope: boolean
  strict_candidate: boolean
  enabled: boolean
  ordinary_active: boolean
  pending_activation: boolean
  reviewed: boolean
}
export type MemberCategory = 'create' | 'bound_pending' | 'scan_enabled' | 'historical' | 'manual_unbound' | 'conflict'
export type BatchAction = 'create' | 'grant'
export type ComparedMember = {
  externalUserId: string
  name: string
  departmentIds: string[]
  category: MemberCategory
  synced: boolean
  linked: boolean
  localAccount: string | null
  grantEnabled: boolean
  action: BatchAction | null
  reason: string | null
  selectionKey: string
}

const EVIDENCE = `WITH members AS (
    SELECT * FROM jsonb_to_recordset($1::jsonb) AS s(member text, uid text, oid text, email text, mobile text)
  )
  SELECT s.member, owners.owner_count, COALESCE(owners.synced,false) AS synced,
    COALESCE(owners.current_owner,false) AS current_owner, COALESCE(owners.old_owner,false) AS old_owner,
    COALESCE(owners.owner_review,false) AS owner_review,
    COALESCE(historic.match_strategy='manual_unbound' AND historic.link_status IS DISTINCT FROM 'linked'
      AND historic.local_user_id IS NULL,false) AS historical_unbound,
    a.id, l.link_status, l.match_strategy, l.local_user_id,
    l.reviewed_by IS NOT NULL AS reviewed,
    CASE WHEN m.is_active AND u.deleted_at IS NULL AND u.purged_at IS NULL
      THEN COALESCE(NULLIF(btrim(u.username),''),NULLIF(btrim(u.name),''),u.email) END AS label,
    COALESCE(m.is_active AND u.is_active AND u.deleted_at IS NULL AND u.purged_at IS NULL
      AND u.activation_status IS DISTINCT FROM 'pending_activation' AND COALESCE(u.role,'user') = 'user',false) AS ordinary_active,
    COALESCE(u.activation_status='pending_activation' AND NOT u.is_active AND u.deleted_at IS NULL AND u.purged_at IS NULL
      AND NOT EXISTS (SELECT 1 FROM user_orgs other WHERE other.user_id=u.id AND other.org_id<>$3 AND other.is_active),false) AS pending_activation,
    ids.identity_count, COALESCE(ids.same_identity,false) AS same_identity, COALESCE(ids.identity_open,false) AS identity_open,
    EXISTS (SELECT 1 FROM directory_account_links other_link JOIN directory_accounts other_account
      ON other_account.id=other_link.directory_account_id AND other_account.provider='dingtalk'
      WHERE other_link.local_user_id=l.local_user_id AND other_link.link_status='linked' AND other_account.id<>a.id) AS other_link,
    (EXISTS (SELECT 1 FROM users candidate
      WHERE (lower(candidate.email) IN (s.email, lower(a.email)) OR candidate.mobile IN (s.mobile,a.mobile))
        AND candidate.id IS DISTINCT FROM l.local_user_id)) AS contact_conflict,
    EXISTS (SELECT 1 FROM directory_connection_login_scope scope WHERE scope.connection_id=$2) AS strict_scope,
    EXISTS (SELECT 1 FROM user_external_identity_login_grants g WHERE g.connection_id=$2 AND g.local_user_id=l.local_user_id
      AND g.enabled AND g.revoked_at IS NULL AND g.org_id=$3) AS strict_candidate,
    COALESCE(g.enabled,false) AS enabled
  FROM members s
  LEFT JOIN LATERAL (
    SELECT count(*)::int AS owner_count, min(a.id::text)::uuid AS owner_id,
       bool_or(a.integration_id=$2 AND a.external_user_id=s.member AND a.is_active) AS synced,
       bool_or(a.integration_id=$2 AND a.corp_id=$4 AND a.external_user_id=s.member AND a.union_id=s.uid
          AND (s.oid IS NULL OR NULLIF(a.open_id,'') IS NULL OR a.open_id=s.oid) AND a.is_active
          AND a.deprovision_policy_override IS NULL) AS current_owner,
       bool_or(a.integration_id<>$2 AND i.org_id=$3 AND i.corp_id=$4 AND a.corp_id=$4
         AND a.external_user_id=s.member AND a.union_id=s.uid) AS old_owner,
       bool_or(${directoryAccountHasOwnerReview}) AS owner_review
    FROM directory_accounts a JOIN directory_integrations i ON i.id=a.integration_id
    WHERE a.provider='dingtalk' AND (a.corp_id=$4 OR NULLIF(a.corp_id,'') IS NULL)
      AND (a.external_user_id=s.member OR a.union_id IN (s.uid,s.oid) OR a.open_id IN (s.uid,s.oid)
        OR a.external_key IN (s.uid,s.oid,$4||':'||s.uid,$4||':'||s.oid))
  ) owners ON true
  LEFT JOIN directory_account_links historic ON owners.owner_count=1 AND owners.old_owner
    AND historic.directory_account_id=owners.owner_id
  LEFT JOIN directory_accounts a ON owners.owner_count=1 AND owners.current_owner AND a.id=owners.owner_id
  LEFT JOIN directory_account_links l ON l.directory_account_id=a.id
  LEFT JOIN users u ON u.id=l.local_user_id
  LEFT JOIN user_orgs m ON m.user_id=u.id AND m.org_id=$3
  LEFT JOIN user_external_auth_grants g ON g.provider='dingtalk' AND g.local_user_id=l.local_user_id
  LEFT JOIN LATERAL (
    SELECT count(*)::int AS identity_count,
      bool_and(e.local_user_id=l.local_user_id AND e.corp_id=$4 AND e.provider_union_id=s.uid
        AND (NULLIF(e.provider_user_id,'') IS NULL OR e.provider_user_id=s.member)
        AND (s.oid IS NULL OR e.provider_open_id IS NULL OR e.provider_open_id=s.oid)
        AND (NULLIF(a.open_id,'') IS NULL OR NULLIF(e.provider_open_id,'') IS NULL OR a.open_id=e.provider_open_id)
        AND NOT EXISTS (SELECT 1 FROM directory_integrations i WHERE i.provider='dingtalk' AND i.corp_id=$4 AND i.org_id<>$3)
      ) AS same_identity,
      bool_and(NULLIF(btrim(e.provider_open_id),'') IS NOT NULL) AS identity_open
    FROM user_external_identities e WHERE e.provider='dingtalk'
      AND (e.local_user_id=l.local_user_id OR ((e.corp_id=$4 OR NULLIF(e.corp_id,'') IS NULL)
        AND (e.provider_union_id IN (s.uid,s.oid) OR e.provider_open_id IN (s.uid,s.oid)
        OR e.external_key IN (s.uid,s.oid,$4||':'||s.uid,$4||':'||s.oid))))
  ) ids ON true`

function keys(member: DirectoryMemberRecord) {
  return {
    member: member.userId,
    uid: member.unionId?.trim() || null,
    oid: member.openId?.trim() || null,
    email: member.email?.trim().toLowerCase() || null,
    mobile: member.mobile?.trim() || null,
  }
}

function memberSelectionKey(
  c: Connection,
  member: DirectoryMemberRecord,
  departmentIds: string[],
  localUserId?: string | null,
) {
  const { uid, oid, email, mobile } = keys(member)
  const parts = [
    c.id,
    c.revision,
    member.userId,
    uid,
    oid,
    departmentIds,
    email,
    mobile,
    ...(localUserId ? [localUserId] : []),
  ]
  return createHash('sha256').update(JSON.stringify(parts)).digest('hex')
}

async function readEvidence(caller: Caller, connection: Connection, members: DirectoryMemberRecord[]) {
  const result = await caller.query<Evidence>(EVIDENCE, [
    JSON.stringify(members.map(keys)),
    connection.id,
    connection.org_id,
    connection.corp_id,
  ])
  return new Map(result.rows.map((row) => [row.member, row]))
}

async function compareMember(
  caller: Caller,
  c: Connection,
  m: DirectoryMemberRecord,
  e: Evidence,
  duplicates: Set<string>,
): Promise<ComparedMember> {
  const deptIds = [...new Set(m.departmentIds)].sort()
  const linked = e.current_owner && e.link_status === 'linked' && Boolean(e.local_user_id)
  const row: ComparedMember = {
    name: m.name,
    externalUserId: m.userId,
    departmentIds: deptIds,
    synced: e.synced,
    category: 'conflict',
    localAccount: linked ? e.label : null,
    linked,
    grantEnabled: false,
    action: null,
    reason: null,
    selectionKey: '',
  }
  const k = keys(m)
  if (
    !k.uid ||
    !deptIds.length ||
    [false, 'false', 0, '0'].includes(m.source?.active as string) ||
    [k.uid, k.oid].some((id) => id && duplicates.has('id:' + id))
  ) {
    row.reason = '钉钉身份或部门待核验'
  } else if (e.owner_count === 1 && e.old_owner) {
    row.category = 'historical'
    row.reason = e.historical_unbound ? '目录账号归属旧连接，管理员已明确解绑' : '目录账号仍归属旧连接'
  } else if (e.owner_count > 1 || (e.owner_count && !e.current_owner) || e.owner_review) {
    row.reason = '目录账号归属待核验'
  } else if (isAdminUnboundDirectoryLink(e)) {
    row.category = 'manual_unbound'
    row.reason = '管理员已明确解除绑定'
  } else if (
    e.other_link ||
    e.identity_count > 1 ||
    (e.identity_count && !e.same_identity) ||
    e.contact_conflict ||
    [k.email && 'email:' + k.email, k.mobile && 'mobile:' + k.mobile].some((id) => id && duplicates.has(id))
  ) {
    row.reason = '身份或联系方式对应多个账号，需人工核对'
  } else if (linked && e.ordinary_active && e.identity_count === 1 && e.same_identity) {
    row.grantEnabled = e.strict_scope
      ? e.strict_candidate &&
        (await currentStrictGrantUsable(caller, {
          userId: e.local_user_id!,
          connectionId: c.id,
        }))
      : e.enabled && e.identity_open
    row.category = row.grantEnabled ? 'scan_enabled' : 'bound_pending'
    if (!row.grantEnabled) {
      if (e.strict_scope) row.reason = '此连接需要独立的个人授权证明'
      else if (!e.identity_open) row.reason = '请成员先使用钉钉登录一次以核验身份'
      else row.action = 'grant'
    }
  } else if (e.link_status === 'linked' && e.local_user_id) {
    row.category = e.label || (e.pending_activation && e.same_identity) ? 'bound_pending' : 'conflict'
    row.reason =
      e.pending_activation && e.same_identity ? '本地账号待激活' : '请核对本地账号的激活状态、组织成员资格及身份绑定'
  } else if (
    !e.local_user_id &&
    (!e.link_status || e.link_status === 'unmatched') &&
    (!e.match_strategy || e.match_strategy === 'none') &&
    !e.reviewed &&
    !e.identity_count
  ) {
    row.category = 'create'
    row.action = 'create'
  } else {
    row.reason = '账号匹配需要人工核对'
  }
  row.selectionKey = memberSelectionKey(
    c,
    m,
    deptIds,
    row.category === 'bound_pending' || row.category === 'scan_enabled' ? e.local_user_id : null,
  )
  return row
}

async function readSnapshot(integrationId: string, orgId: string, write = false) {
  const result = await query<Connection>(
    `SELECT id,org_id,corp_id,config,name,xmin::text AS revision,last_success_at
    FROM directory_integrations WHERE id=$1 AND org_id=$2 AND provider='dingtalk' AND status='active'`,
    [integrationId, orgId],
  )
  const c = result.rows[0]
  if (!c) throw new DirectoryNotFoundError('Active DingTalk directory not found')
  const verified = readDirectoryIdentityStatus({ corpId: c.corp_id, config: c.config }) === 'verified'
  if (c.config?.connectionDisabled === true || (write && !verified))
    throw new DirectoryConflictError('Confirm the active application and enterprise before changing members')
  if (
    (await query("SELECT 1 FROM directory_sync_runs WHERE integration_id=$1 AND status='running' LIMIT 1", [c.id])).rows
      .length
  )
    throw new DirectoryConflictError('A directory sync is running; refresh after completion')
  const config = parseIntegrationConfig(c)
  const adapter = resolveDirectoryAdapter('dingtalk')
  const departments = await adapter.fetchDepartments(config, c.name)
  const remote = await adapter.fetchMembers(config, departments)
  const members = new Map<string, DirectoryMemberRecord>()
  const used = new Set<string>(),
    duplicates = new Set<string>()
  for (const [id, m] of remote) {
    if (m.userId !== id) throw new DirectoryConflictError('Directory member identity changed during comparison')
    const member = {
      ...m,
      departmentIds: m.departmentIds.filter((id) => departments.has(id)),
    }
    members.set(id, member)
    const k = keys(member)
    for (const key of new Set([
      k.uid && 'id:' + k.uid,
      k.oid && 'id:' + k.oid,
      k.email && 'email:' + k.email,
      k.mobile && 'mobile:' + k.mobile,
    ])) {
      if (!key) continue
      if (used.has(key)) duplicates.add(key)
      used.add(key)
    }
  }
  const evidence = verified ? await readEvidence({ query }, c, [...members.values()]) : new Map<string, Evidence>()
  const rows: ComparedMember[] = []
  for (const m of members.values()) {
    rows.push(
      verified
        ? await compareMember({ query }, c, m, evidence.get(m.userId)!, duplicates)
        : {
            name: m.name,
            externalUserId: m.userId,
            departmentIds: [...new Set(m.departmentIds)].sort(),
            synced: false,
            linked: false,
            localAccount: null,
            grantEnabled: false,
            category: 'conflict',
            action: null,
            reason: '确认钉钉应用及企业后可核对本地账号',
            selectionKey: '',
          },
    )
  }
  if (
    !(await query('SELECT 1 FROM directory_integrations WHERE id=$1 AND xmin::text=$2', [c.id, c.revision])).rows.length
  )
    throw new DirectoryConflictError('Connection changed; refresh the comparison')
  rows.sort((a, b) => a.name.localeCompare(b.name, 'zh-CN') || a.externalUserId.localeCompare(b.externalUserId))
  return { c, verified, config, departments, members, duplicates, evidence, rows }
}

export async function readDirectoryMemberComparison(integrationId: string, orgId: string) {
  const { c, verified, config, departments, rows } = await readSnapshot(integrationId, orgId)
  const bindings = await query<{ remote_id: string; local_name: string }>(
    `SELECT rd.external_department_id AS remote_id,
    COALESCE(ld.full_path,ld.name) AS local_name FROM directory_department_bindings b
    JOIN directory_departments rd ON rd.id=b.remote_department_id AND rd.is_active
    JOIN directory_departments ld ON ld.id=b.local_department_id AND ld.is_active
    JOIN directory_integrations li ON li.id=b.local_integration_id AND li.status='active'
    WHERE b.remote_integration_id=$1 AND b.org_id=$2 AND b.status='active'`,
    [c.id, c.org_id],
  )
  const local = new Map(bindings.rows.map((b) => [b.remote_id, b.local_name]))
  const paths = buildDepartmentPathMap(departments)
  return {
    verified,
    rootDepartmentId: config.rootDepartmentId,
    lastSuccessAt: c.last_success_at,
    departments: [...departments.values()].map((d) => ({
      id: d.id,
      parentId: d.parentId,
      name: d.name,
      path: paths.get(d.id) ?? d.name,
      localDepartment: verified ? (local.get(d.id) ?? null) : null,
    })),
    members: rows,
  }
}

export interface BatchSelection {
  externalUserId: string
  selectionKey: string
}
type BatchResult = {
  externalUserId: string
  status: 'changed' | 'already_done' | 'skipped' | 'failed'
  message: string
}
export function parseMemberBatch(value: unknown): {
  action: BatchAction
  members: BatchSelection[]
} {
  if (!value || typeof value !== 'object') throw new DirectoryValidationError('Invalid batch selection')
  const body = value as { action?: unknown; members?: unknown }
  if (
    Object.keys(body).length !== 2 ||
    (body.action !== 'grant' && body.action !== 'create') ||
    !Array.isArray(body.members) ||
    !body.members.length ||
    body.members.length > 1000
  )
    throw new DirectoryValidationError('Select between 1 and 1000 members and one explicit action')
  const ids = new Set<string>()
  for (const m of body.members) {
    if (
      !m ||
      Object.keys(m).length !== 2 ||
      typeof m.externalUserId !== 'string' ||
      !m.externalUserId.trim() ||
      m.externalUserId.length > 256 ||
      ids.has(m.externalUserId) ||
      typeof m.selectionKey !== 'string' ||
      !/^[a-f0-9]{64}$/.test(m.selectionKey)
    )
      throw new DirectoryValidationError('Invalid or duplicate member selection')
    ids.add(m.externalUserId)
  }
  return { action: body.action, members: body.members }
}

export async function applyDirectoryMemberBatch(integrationId: string, orgId: string, actorId: string, body: unknown) {
  const { action, members } = parseMemberBatch(body)
  const snapshot = await readSnapshot(integrationId, orgId, true)
  const previews = new Map(snapshot.rows.map((row) => [row.externalUserId, row]))
  const items: BatchResult[] = []
  for (const selection of members) {
    const id = selection.externalUserId
    const row = previews.get(id),
      person = snapshot.members.get(id),
      evidence = snapshot.evidence.get(id)
    let mirrorCreated = false
    try {
      if (!row || !person?.unionId || !evidence)
        throw new DirectoryConflictError('Member outside current application scope')
      // An admission that is now bound is complete only for the exact originally selected identity.
      const unboundKey = memberSelectionKey(snapshot.c, person, row.departmentIds)
      if (
        (action === 'create' &&
          row.linked &&
          ['scan_enabled', 'bound_pending'].includes(row.category) &&
          selection.selectionKey === unboundKey) ||
        (action === 'grant' && row.grantEnabled && selection.selectionKey === row.selectionKey)
      ) {
        items.push({
          externalUserId: id,
          status: 'already_done',
          message: '已完成，无需重复操作',
        })
        continue
      }
      if (row.action !== action || row.selectionKey !== selection.selectionKey)
        throw new DirectoryConflictError('Member eligibility changed')
      const assertCurrent = async (client: UserAccessTransactionClient, accountId: string) => {
        // Stabilize the same integration and member used by the normal bind/admission writer.
        const locked = await client.query(
          `SELECT 1 FROM directory_integrations i JOIN directory_accounts a ON a.integration_id=i.id
          WHERE i.id=$1 AND i.org_id=$2 AND i.xmin::text=$3 AND a.id=$4 AND a.is_active FOR UPDATE OF a,i`,
          [integrationId, orgId, snapshot.c.revision, accountId],
        )
        if (!locked.rows.length) throw new DirectoryConflictError('Directory account moved or changed')
        const facts = (await readEvidence(client, snapshot.c, [person])).get(id)!
        const latest = await compareMember(client, snapshot.c, person, facts, snapshot.duplicates)
        if (latest.action !== action || latest.selectionKey !== selection.selectionKey)
          throw new DirectoryConflictError('Member eligibility changed')
      }
      if (action === 'grant') {
        const userId = evidence.local_user_id!
        await transaction(async (client) => {
          await declareUsersForAccessGraphWrite(client, [userId])
          await lockUsersForAccessGraphWrite(client, [userId])
          await assertCurrent(client, evidence.id!)
          await assertUsersCanEnableDingTalkGrant(client, [userId])
          await guardAdminLegacyGrantSwitch(client, {
            userId,
            actorId,
            enabled: true,
          })
          await upsertDingTalkGrants(client, [userId], true, actorId)
        })
        await auditLog({
          actorId,
          actorType: 'user',
          action: 'grant',
          resourceType: 'user-auth-grant',
          resourceId: userId + ':dingtalk',
          meta: { integrationId, mode: 'directory_batch' },
        })
      } else {
        let accountId = evidence.id
        if (!accountId) {
          const claim = await claimDingTalkDirectoryMember({
            integrationId,
            orgId,
            actorId,
            externalUserId: id,
            batchSelection: {
              revision: snapshot.c.revision,
              member: { ...person, unionId: person.unionId.trim() },
              departments: snapshot.departments,
            },
          })
          accountId = claim.accountId
          mirrorCreated = claim.status === 'claimed'
        }
        const result = await admitDirectoryAccountUser(
          accountId,
          {
            adminUserId: actorId,
            name: person.name?.trim().length >= 2 ? person.name : id.length >= 2 ? id : '钉钉成员 ' + id,
            email: person.email || undefined,
            mobile: person.mobile || null,
            username: person.email
              ? undefined
              : buildDirectoryAutoAdmissionUsername({
                  id: accountId,
                  external_user_id: id,
                  union_id: person.unionId,
                  open_id: person.openId,
                }),
            enableDingTalkGrant: false,
          },
          (client) => assertCurrent(client, accountId),
        )
        await auditLog({
          actorId,
          actorType: 'user',
          action: 'create',
          resourceType: 'user',
          resourceId: result.user.id,
          meta: {
            integrationId,
            directoryAccountId: accountId,
            mode: 'directory_batch',
            enableDingTalkGrant: false,
          },
        })
      }
      items.push({
        externalUserId: id,
        status: 'changed',
        message: action === 'grant' ? '已开通个人扫码权限' : '已创建并关联本地账号',
      })
    } catch (error) {
      const unconfirmed = error instanceof AccountLinkRefusedError
      items.push({
        externalUserId: id,
        status: unconfirmed || error instanceof DirectoryConflictError ? 'skipped' : 'failed',
        message: unconfirmed
          ? '开通扫码登录需要本人确认，不能由管理员代为开通'
          : mirrorCreated ? '目录成员已接入，本地账号尚待核对；刷新后可继续' : '请刷新对照并核对成员状态后重试',
      })
    }
  }
  return { action, items }
}
