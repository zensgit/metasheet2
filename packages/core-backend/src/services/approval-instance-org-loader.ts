/**
 * The row lock that comes before every change of an approval, for one organization.
 *
 * In strict mode it finds an instance of the organization the access names, and only while that organization is active.
 * That is read after the wait for the row and held until the transaction ends: a suspension that was committed
 * meanwhile is seen, and one that comes later waits for the decision. An instance of another organization or of none, an
 * access that names no organization and a suspended organization all find nothing, so a caller answers them as it
 * answers an unknown id.
 *
 * In compatibility mode it sends the one statement the caller has always sent.
 *
 * tests/unit/approval-instance-lock-sites.guard.test.ts lists every statement that locks an approval elsewhere.
 */
import { approvalInstanceOrgCondition, fenceOrgOf, type ObjectOrgQuery, type OrgBoundAccess } from '../org/object-org'

interface Client {
  readonly query: ObjectOrgQuery
}

/** Each statement as its callers have always sent it, cut where the organization is asked for. */
const STATEMENTS = {
  platform: [`SELECT * FROM approval_instances WHERE id = $1 AND COALESCE(source_system, 'platform') = 'platform'`, ' FOR UPDATE'],
  any: ['SELECT * FROM approval_instances WHERE id = $1', ' FOR UPDATE'],
  batchHandler: [`SELECT * FROM approval_instances WHERE id=$1 AND COALESCE(source_system,'platform')='platform'`, ' FOR UPDATE'],
  bridge: [`SELECT * FROM approval_instances
         WHERE id = $1`, `
         FOR UPDATE`],
  route: [`SELECT * FROM approval_instances
           WHERE id = $1 AND COALESCE(source_system, 'platform') = 'platform'`, `
           FOR UPDATE`],
  remind: [`SELECT id, status, source_system, requester_snapshot, title, request_no
           FROM approval_instances
           WHERE id = $1`, `
           FOR UPDATE`],
} as const

/** The instance, locked until the transaction of `client` ends; undefined when there is none for this access. */
export async function lockApprovalInstance<Row>(
  client: Client, statement: keyof typeof STATEMENTS, id: string, access: OrgBoundAccess,
): Promise<Row | undefined> {
  const org = fenceOrgOf(access)
  if (org === null) return undefined
  const [select, lock] = STATEMENTS[statement]
  const params: unknown[] = [id]
  const { rows } = await client.query(`${select}${approvalInstanceOrgCondition(org, 'approval_instances', params)}${lock}`, params)
  const instance = rows[0] as Row | undefined
  if (!instance || org === undefined) return instance
  const active = await client.query(`SELECT 1 FROM orgs WHERE org_id = $1 AND status = 'active' FOR SHARE`, [org])
  return active.rows.length === 1 ? instance : undefined
}

/** Whether there is such an instance for this access, for work that goes by the id before the lock can be taken. */
export async function hasApprovalInstance(client: Client, id: string, access: OrgBoundAccess): Promise<boolean> {
  const org = fenceOrgOf(access)
  if (org === undefined) return true
  const params: unknown[] = [id]
  const { rows } = await client.query(
    `SELECT 1 FROM approval_instances WHERE id = $1${approvalInstanceOrgCondition(org, 'approval_instances', params)}`, params,
  )
  return rows.length === 1
}
