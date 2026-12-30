/**
 * Whom and what an approval may name: people, roles, member groups, departments and sheets of its own organization.
 *
 * A template is checked where it takes effect, and where an older version or a copy of it is made. What one of its
 * published versions named before may stay there when the person has left or the thing is gone. A seat is given when a
 * step is reached. It goes to active members of the approval's organization only, and to a role one of them holds; when
 * that leaves nobody, the step is one nobody was found for, and the template says what happens.
 *
 * In compatibility mode nothing here issues a statement and nothing is refused.
 */
import { isMultiOrgStrict } from '../org/multi-org-mode'
import { fenceOrgOf, type ObjectOrgQuery, type OrgBoundAccess } from '../org/object-org'
import { ACTIVE_ORG_MEMBERS, filterActiveMembers } from '../org/org-membership'
import { assertPrincipals, assertRolePrincipals, keepPrincipals, PrincipalNotInOrgError } from '../org/principal-wall'
import { assertSheetReferences, CrossOrgReferenceError } from '../org/reference-wall'
import { MADE_ROLE_ID } from '../org/role-home-org'
import type { ApprovalGraph, ApprovalNode, ApprovalTemplateVisibilityScope, FormField, FormSchema } from '../types/approval-product'
import { resolveFormUserValues as idsIn } from './ApprovalAssigneeResolver'
import { ServiceError } from './ApprovalBridgeService'

interface Names { userIds: string[]; roleIds: string[]; groupIds: string[]; departmentIds: string[]; sheetIds: string[] }

const noNames = (): Names => ({ userIds: [], roleIds: [], groupIds: [], departmentIds: [], sheetIds: [] })
const objectOf = (value: unknown): Record<string, unknown> => (value && typeof value === 'object' ? value as Record<string, unknown> : {})
const sourcesOf = (node: ApprovalNode): Array<Record<string, unknown>> => {
  const { assigneeSources } = objectOf(node.config)
  return Array.isArray(assigneeSources) ? assigneeSources.map(objectOf) : []
}

function namesInNode(node: ApprovalNode): Names {
  const names = noNames()
  const config = objectOf(node.config)
  if (node.type === 'cc') {
    names[config.targetType === 'group' ? 'groupIds' : config.targetType === 'role' ? 'roleIds' : 'userIds'].push(...idsIn(config.targetIds))
    return names
  }
  names[config.assigneeType === 'role' ? 'roleIds' : 'userIds'].push(...idsIn(config.assigneeIds))
  names.userIds.push(...idsIn(objectOf(config.timeout).transferToUserId))
  const sources = sourcesOf(node)
  for (const naming of [...sources, ...sources.map(source => objectOf(source.scope)), objectOf(config.emptyAssigneeFallback)]) {
    for (const kind of ['userIds', 'roleIds', 'groupIds'] as const) names[kind].push(...idsIn(naming[kind]))
  }
  return names
}

function namesInField(field: FormField): Names {
  const names = noNames()
  const props = objectOf(field.props)
  if (field.type === 'user') names.userIds.push(...idsIn(props.defaultUserIds), ...idsIn(field.defaultValue))
  if (field.type === 'department') names.departmentIds.push(...idsIn(props.defaultDepartmentIds), ...idsIn(field.defaultValue))
  if (field.type === 'record-link') names.sheetIds.push(...idsIn(props.sheetId))
  return names
}

export interface ApprovalTemplateParts {
  readonly graph?: ApprovalGraph
  readonly form?: FormSchema
  readonly visibility?: ApprovalTemplateVisibilityScope
}

interface Place { readonly says: string; readonly at: Record<string, string>; readonly names: Names }

function placesIn({ graph, form, visibility }: ApprovalTemplateParts): Place[] {
  const places: Place[] = (graph?.nodes ?? []).map(node => ({ says: `Approval node ${node.key}`, at: { nodeKey: node.key }, names: namesInNode(node) }))
  for (const field of form?.fields ?? []) {
    places.push({ says: `Form field ${field.id}`, at: { fieldId: field.id }, names: namesInField(field) })
    for (const column of field.columns ?? []) {
      const fieldId = `${field.id}.${column.id}`
      places.push({ says: `Form field ${fieldId}`, at: { fieldId }, names: namesInField(column) })
    }
  }
  if (visibility && visibility.type !== 'all') {
    const kind = ({ user: 'userIds', role: 'roleIds', dept: 'departmentIds' } as const)[visibility.type]
    places.push({ says: 'Visibility', at: { visibilityScope: visibility.type }, names: { ...noNames(), [kind]: visibility.ids } })
  }
  return places
}

/** Refuses a department of another organization, and one that does not exist unless it is in `stored`. */
async function assertDepartments(query: ObjectOrgQuery, orgId: string, ids: readonly string[], stored: readonly string[]): Promise<void> {
  if (ids.length === 0) return
  const { rows } = await query(`SELECT d.id::text AS id, i.org_id IS NOT DISTINCT FROM $2::text AS own FROM directory_departments d
    JOIN directory_integrations i ON i.id = d.integration_id WHERE d.id::text = ANY($1::text[])`, [ids, orgId])
  const found = new Map((rows as Array<{ id: string; own: boolean }>).map(row => [row.id, row.own]))
  if (ids.some(id => !(found.get(id) ?? stored.includes(id)))) throw new CrossOrgReferenceError()
}

async function assertPlace(query: ObjectOrgQuery, orgId: string, { says, at, names }: Place, stored: Names): Promise<void> {
  const owner = { orgId }
  // The roles somebody makes belong to an organization; all others are the deployment's.
  const roleIds = names.roleIds.filter(id => MADE_ROLE_ID.test(id))
  // The scope of departments also holds their names. One that is no department's id is a name.
  const departments = at.visibilityScope ? names.departmentIds : stored.departmentIds
  const checks: Record<string, () => Promise<unknown>> = {
    person: () => assertPrincipals(query, owner, { userIds: names.userIds }, { userIds: stored.userIds }),
    'member group': () => assertPrincipals(query, owner, { groupIds: names.groupIds }, { groupIds: stored.groupIds }),
    role: async () => {
      await assertRolePrincipals(query, owner, roleIds.filter(id => !stored.roleIds.includes(id)), false)
      await assertRolePrincipals(query, owner, roleIds.filter(id => stored.roleIds.includes(id)), false, true)
    },
    department: () => assertDepartments(query, orgId, names.departmentIds, departments),
    sheet: () => assertSheetReferences(query, owner, names.sheetIds, stored.sheetIds),
  }
  for (const [kind, check] of Object.entries(checks)) {
    try {
      await check()
    } catch (error) {
      if (!(error instanceof PrincipalNotInOrgError || error instanceof CrossOrgReferenceError)) throw error
      throw new ServiceError(`${says} names a ${kind} that does not belong to this organization`, error.statusCode, error.code, { ...at, kind })
    }
  }
}

/**
 * Refuses unless everybody and everything these parts of a template name belongs to the organization. Who has left and what
 * is gone may stay when `kept` named it before: a published version of that template, or a scope.
 */
export async function assertApprovalTemplateNames(
  query: ObjectOrgQuery, orgId: string | null | undefined, parts: ApprovalTemplateParts,
  kept: { templateId?: string; visibility?: ApprovalTemplateVisibilityScope } = {},
): Promise<void> {
  if (!isMultiOrgStrict()) return
  const before: ApprovalTemplateParts[] = [{ visibility: kept.visibility }]
  if (kept.templateId) {
    const { rows } = await query(`SELECT v.approval_graph AS graph, v.form_schema AS form FROM approval_template_versions v
      WHERE v.template_id = $1 AND EXISTS (SELECT 1 FROM approval_published_definitions d WHERE d.template_version_id = v.id)`, [kept.templateId])
    before.push(...rows as ApprovalTemplateParts[])
  }
  const stored = noNames()
  for (const { names } of before.flatMap(placesIn)) {
    for (const kind of Object.keys(stored) as Array<keyof Names>) stored[kind].push(...names[kind])
  }
  for (const place of placesIn(parts)) await assertPlace(query, orgId ?? '', place, stored)
}

/** Of those the steps of an approval may go to, who can take a seat: active members, and the roles one of them holds. */
export interface ApprovalSeatHolders { readonly userIds: ReadonlySet<string>; readonly roleIds: ReadonlySet<string> }

const stringsIn = (value: unknown): string[] =>
  typeof value === 'string' ? [value.trim()] : value && typeof value === 'object' ? Object.values(value).flatMap(stringsIn) : []

/** Undefined in compatibility mode: a seat goes to whomever the step names. */
export async function loadApprovalSeatHolders(
  query: ObjectOrgQuery, access: OrgBoundAccess, graph: ApprovalGraph,
  named: { formSnapshot: Record<string, unknown>; requesterSnapshot: object | null; priorNodeApprovers?: Record<string, string[]> },
): Promise<ApprovalSeatHolders | undefined> {
  const orgId = fenceOrgOf(access)
  if (orgId === undefined) return undefined
  // Never read as "nobody is here": a step nobody is found for may approve itself.
  if (orgId === null) throw new ServiceError('Approval instance org could not be resolved', 422, 'APPROVAL_ORG_UNRESOLVED')
  const requester = objectOf(named.requesterSnapshot)
  const userIds = stringsIn([
    requester.id, requester.managerId, requester.deptHeadId, requester.managerChainIds, requester.deptHeadChainIds, requester.delegations,
    requester.requesterChoices, requester.groupMemberIds, requester.fieldDerivedAssigneeIds, named.priorNodeApprovers,
  ])
  const roleIds: string[] = []
  for (const node of graph.nodes) {
    const names = namesInNode(node)
    userIds.push(...names.userIds)
    roleIds.push(...names.roleIds)
    for (const source of sourcesOf(node)) {
      if (source.kind === 'form_field_user') userIds.push(...idsIn(named.formSnapshot[String(source.fieldId)]))
    }
  }
  const held = roleIds.length === 0 ? [] : (await query(`SELECT r.id FROM unnest($1::text[]) AS r(id) WHERE EXISTS (SELECT 1 ${ACTIVE_ORG_MEMBERS}
    AND uo.org_id = $2 AND (u.role = r.id OR EXISTS (SELECT 1 FROM user_roles held WHERE held.user_id = u.id AND held.role_id = r.id)))`,
  [[...new Set(roleIds)], orgId])).rows as Array<{ id: string }>
  return { userIds: new Set(await filterActiveMembers(query, orgId, userIds)), roleIds: new Set(held.map(role => role.id)) }
}

/** The copies an approval sends, without those to people who are no active members of its organization. */
export async function keepApprovalCopies<Copy extends { targetType: string; targetId: string }>(
  query: ObjectOrgQuery, instanceId: string, copies: readonly Copy[],
): Promise<readonly Copy[]> {
  const userIds = copies.filter(copy => copy.targetType === 'user').map(copy => copy.targetId)
  if (!isMultiOrgStrict() || userIds.length === 0) return copies
  const { rows } = await query('SELECT org_id FROM approval_instances WHERE id = $1', [instanceId])
  const members = await keepPrincipals(query, { orgId: (rows[0] as { org_id: string }).org_id }, { userIds })
  return copies.filter(copy => copy.targetType !== 'user' || members.userIds.includes(copy.targetId))
}
