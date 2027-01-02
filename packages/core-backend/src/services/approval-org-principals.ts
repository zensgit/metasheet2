/**
 * Whom and what an approval may name: people, roles, member groups, departments and sheets of its own organization.
 *
 * A template is checked when a version of it is stored, be it a draft, a copy or an older one again, and when it is
 * published. Who has left and what is gone may stay when the template named it before: for a draft in any version of it,
 * otherwise in a published one. A seat is given when a step is reached. It goes to active members of the approval's
 * organization only, and to a role one of them holds; when that leaves nobody, the step is one nobody was found for, and
 * the template says what happens.
 *
 * In compatibility mode nothing here issues a statement and nothing is refused.
 */
import { isMultiOrgStrict } from '../org/multi-org-mode'
import { fenceOrgOf, type ObjectOrgQuery, type OrgBoundAccess } from '../org/object-org'
import { ACTIVE_ORG_MEMBERS, activeMemberInOrgSql, filterActiveMembers } from '../org/org-membership'
import { membershipAtHomeSql } from '../org/org-membership-at-home'
import { judgePrincipals, keepPrincipals, PRINCIPAL_NOT_IN_ORG, PrincipalNotInOrgError, refusedRoles } from '../org/principal-wall'
import { CROSS_ORG_REFERENCE, refusedBases, refusedSheets } from '../org/reference-wall'
import { MADE_ROLE_ID, roleOfOrgSql } from '../org/role-home-org'
import type { ApprovalGraph, ApprovalNode, ApprovalTemplateVisibilityScope, FormField, FormSchema } from '../types/approval-product'
import { resolveFormUserValues as idsIn } from './ApprovalAssigneeResolver'
import { ServiceError } from './ApprovalBridgeService'

interface Names { userIds: string[]; roleIds: string[]; groupIds: string[]; departmentIds: string[]; sheetIds: string[]; baseIds: string[] }

const noNames = (): Names => ({ userIds: [], roleIds: [], groupIds: [], departmentIds: [], sheetIds: [], baseIds: [] })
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
  if (field.type === 'record-link') {
    names.sheetIds.push(...idsIn(props.sheetId))
    names.baseIds.push(...idsIn(props.baseId))
  }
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

/** The departments of another organization, and those that do not exist unless they are in `stored`. */
async function refusedDepartments(query: ObjectOrgQuery, orgId: string, ids: readonly string[], stored: readonly string[]): Promise<string[]> {
  if (ids.length === 0) return []
  const { rows } = await query(`SELECT d.id::text AS id, i.org_id IS NOT DISTINCT FROM $2::text AS own FROM directory_departments d
    JOIN directory_integrations i ON i.id = d.integration_id WHERE d.id::text = ANY($1::text[])`, [ids, orgId])
  const found = new Map((rows as Array<{ id: string; own: boolean }>).map(row => [row.id, row.own]))
  return ids.filter(id => !(found.get(id) ?? stored.includes(id)))
}

/** Refuses the first place that names what it may not. Each kind of name is asked about once, however many places there are. */
async function assertPlaces(query: ObjectOrgQuery, orgId: string, places: readonly Place[], stored: Names): Promise<void> {
  const owner = { orgId }
  const every = (kind: keyof Names, of = places): string[] => [...new Set(of.flatMap(({ names }) => names[kind]))]
  const people = await judgePrincipals(query, owner, { userIds: every('userIds'), groupIds: every('groupIds') }, stored)
  // The roles somebody makes belong to an organization; all others are the deployment's.
  const roleIds = every('roleIds').filter(id => MADE_ROLE_ID.test(id))
  // The scope of departments also holds their names. One that is no department's id is a name.
  const [scopes, others] = [places.filter(({ at }) => at.visibilityScope), places.filter(({ at }) => !at.visibilityScope)]
  const scoped = every('departmentIds', scopes)
  const refused: ReadonlyArray<readonly [kind: string, of: keyof Names, ids: Iterable<string>, code: string]> = [
    ['person', 'userIds', people.refused.userIds, PRINCIPAL_NOT_IN_ORG],
    ['member group', 'groupIds', people.refused.groupIds, PRINCIPAL_NOT_IN_ORG],
    ['role', 'roleIds', [
      ...await refusedRoles(query, owner, roleIds.filter(id => !stored.roleIds.includes(id)), false),
      ...await refusedRoles(query, owner, roleIds.filter(id => stored.roleIds.includes(id)), false, true),
    ], PRINCIPAL_NOT_IN_ORG],
    ['department', 'departmentIds', [
      ...await refusedDepartments(query, orgId, scoped, scoped),
      ...await refusedDepartments(query, orgId, every('departmentIds', others), stored.departmentIds),
    ], CROSS_ORG_REFERENCE],
    ['sheet', 'sheetIds', await refusedSheets(query, owner, every('sheetIds'), stored.sheetIds), CROSS_ORG_REFERENCE],
    ['base', 'baseIds', await refusedBases(query, owner, every('baseIds'), stored.baseIds), CROSS_ORG_REFERENCE],
  ]
  const sets = refused.map(([kind, of, ids, code]) => ({ kind, of, code, ids: new Set(ids) }))
  for (const { says, at, names } of places) {
    const wrong = sets.find(({ of, ids }) => names[of].some(id => ids.has(id)))
    if (wrong) throw new ServiceError(`${says} names a ${wrong.kind} that does not belong to this organization`, 422, wrong.code, { ...at, kind: wrong.kind })
  }
}

/**
 * Refuses unless everybody and everything these parts of a template name belongs to the organization. Who has left and what
 * is gone may stay when `kept` named it before: a published version of that template, with `drafts` any version, or a scope.
 */
export async function assertApprovalTemplateNames(
  query: ObjectOrgQuery, orgId: string | null | undefined, parts: ApprovalTemplateParts,
  kept: { templateId?: string; drafts?: boolean; visibility?: ApprovalTemplateVisibilityScope } = {},
): Promise<void> {
  if (!isMultiOrgStrict()) return
  const before: ApprovalTemplateParts[] = [{ visibility: kept.visibility }]
  if (kept.templateId) {
    const { rows } = await query(`SELECT v.approval_graph AS graph, v.form_schema AS form FROM approval_template_versions v
      WHERE v.template_id = $1${kept.drafts ? '' : ' AND EXISTS (SELECT 1 FROM approval_published_definitions d WHERE d.template_version_id = v.id)'}`, [kept.templateId])
    before.push(...rows as ApprovalTemplateParts[])
  }
  const stored = noNames()
  for (const { names } of before.flatMap(placesIn)) {
    for (const kind of Object.keys(stored) as Array<keyof Names>) stored[kind].push(...names[kind])
  }
  await assertPlaces(query, orgId ?? '', placesIn(parts), stored)
}

/** Whom the value of a contact field names, or each contact column of its rows. */
function contactsIn(field: FormField, value: unknown): Array<{ fieldId: string; userIds: string[] }> {
  if (field.type === 'user') return [{ fieldId: field.id, userIds: idsIn(value) }]
  const rows = Array.isArray(value) ? value.map(objectOf) : []
  return (field.columns ?? []).filter(column => column.type === 'user')
    .map(column => ({ fieldId: `${field.id}.${column.id}`, userIds: rows.flatMap(row => idsIn(row[column.id])) }))
}

/** Refuses the values a step writes into the form when one names somebody who is no active member. Who was there before may stay. */
export async function assertWrittenContacts(
  query: ObjectOrgQuery, orgId: string, written: ReadonlyArray<{ field: FormField; value: unknown; before: unknown }>,
): Promise<void> {
  if (!isMultiOrgStrict()) return
  const contacts = written.flatMap(({ field, value, before }) => {
    const stored = contactsIn(field, before)
    return contactsIn(field, value).map((contact, at) => ({ ...contact, stored: stored[at]?.userIds ?? [] }))
  })
  const userIds = contacts.flatMap(contact => contact.userIds)
  if (userIds.length === 0) return
  // As if all of them had been there before: that leaves those who never were members.
  const { here, refused } = await judgePrincipals(query, { orgId }, { userIds }, { userIds })
  const members = new Set(here.userIds)
  const wrong = contacts.find(({ userIds: named, stored }) => named.some(id => refused.userIds.has(id) || !(members.has(id) || stored.includes(id))))
  if (wrong) throw notInOrg({ fieldId: wrong.fieldId })
}

/** Somebody a request names who is not of the organization, or nobody: the same words wherever an approval names people. */
export function notInOrg(details?: Record<string, unknown>): ServiceError {
  const { message, statusCode, code } = new PrincipalNotInOrgError('person')
  return new ServiceError(message, statusCode, code, details)
}

/** Of those the steps of an approval may go to, who can take a seat: active members, and the roles one of them holds. */
export interface ApprovalSeatHolders { readonly userIds: ReadonlySet<string>; readonly roleIds: ReadonlySet<string> }

const stringsIn = (value: unknown): string[] =>
  typeof value === 'string' ? [value.trim()] : value && typeof value === 'object' ? Object.values(value).flatMap(stringsIn) : []

// A stored grant can predate the role's organization. It cannot put a foreign role back into the queue.
function heldRoleInOrgSql(role: string, org: string): string {
  return `${roleOfOrgSql(role, org)} AND EXISTS (SELECT 1 ${ACTIVE_ORG_MEMBERS}
    AND uo.org_id = ${org} AND ${membershipAtHomeSql('uo.user_id', 'uo.org_id')}
    AND (u.role = ${role} OR EXISTS (SELECT 1 FROM user_roles held WHERE held.user_id = u.id AND held.role_id = ${role})))`
}

/**
 * A queued seat can outlive a membership. Repeat the resolver's eligibility checks on the row being activated,
 * including the people whose authority the delegate or manager would exercise. Refuse the whole decision if a
 * required seat is lost. Skipping it could turn a required approval into an automatic approval.
 */
export function queuedApprovalSeatCondition(
  type: 'user' | 'role', orgId: string | null | undefined, params: unknown[],
): string {
  if (!isMultiOrgStrict()) return ''
  if (!orgId) throw new ServiceError('Approval instance org could not be resolved', 422, 'APPROVAL_ORG_UNRESOLVED')
  params.push(orgId)
  const org = `$${params.length}::text`
  const id = 'approval_assignments.assignee_id'
  if (type === 'role') return ` AND ${heldRoleInOrgSql(id, org)}`
  const metadata = 'approval_assignments.metadata'
  return ` AND ${activeMemberInOrgSql(id, org)}
    AND (NOT (${metadata} ? 'delegatedFrom') OR ${activeMemberInOrgSql(`(${metadata}->>'delegatedFrom')`, org)})
    AND (NOT (${metadata} ? 'samePersonTransfer') OR ${activeMemberInOrgSql(`(${metadata}->'samePersonTransfer'->>'from')`, org)})`
}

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
  const held = roleIds.length === 0 ? [] : (await query(`SELECT r.id FROM unnest($1::text[]) AS r(id)
    WHERE ${heldRoleInOrgSql('r.id', '$2::text')}`,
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
