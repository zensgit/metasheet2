import { z } from 'zod'
import { fenceOrgOf, type OrgBoundAccess } from '../org/object-org'
import { BatchPushError, type BatchField, type BatchQuery } from './batch-push'
import { BATCH_RESULT_TYPES, type BatchPost } from './batch-results'
import { loadBatchWorkflowTemplate } from './batch-workflow-template'
import type { BatchTemplateLink } from './batch-workflow'
import { isFieldReadOnlyForPeople, isFieldWriteForbidden, type FieldLike } from './permission-derivation'
import type { MultitableFieldPermission } from './access'
import { resolveActiveDelegationMap } from '../services/ApprovalDelegations'
import { ApprovalOrgUnresolvedError, deriveApprovalInstanceOrgId } from '../services/approval-instance-org-derivation'

const key = z.string().min(1).max(200)
const uuid = z.string().uuid().transform(value => value.toLowerCase())
const postField = z.object({ id: key, required: z.boolean(), type: key.optional() }).strict()
const post = z.object({
  nodeKey: key, userId: key, label: z.string().trim().min(1).max(60), fields: z.array(postField).min(1).max(20),
}).strict()
const identity = z.object({ templateId: uuid, definitionId: uuid }).strict()
export const batchTemplateLinkSchema = identity.extend({
  version: z.number().int().positive(),
  pullBatch: z.object({ fieldId: key, value: key }).strict().optional(),
})
export const workflowLinksSchema = z.object({
  version: z.number().int().nonnegative(),
  links: z.array(identity.extend({ posts: z.array(post).max(50).default([]) })).max(20),
}).strict().refine(input => new Set(input.links.map(link => link.templateId)).size === input.links.length)

type Post = z.infer<typeof post>
type Access = OrgBoundAccess & { userId: string }
type Template = Awaited<ReturnType<typeof loadBatchWorkflowTemplate>>
type Link = { templateId: string; definitionId: string; posts: BatchPost[] }
type Settings = { version: number; links: Link[] }
type Fields = Pick<BatchField, 'id' | 'type'>[]
type Editor = { readableEchoFields: Fields; fieldPermissions: Record<string, MultitableFieldPermission> }
const invalid = () => new BatchPushError(409, 'BATCH_POST_CHANGED', '请核对独立并行节点、固定经办人和每个岗位的填写列')
export const linkChanged = () => new BatchPushError(409, 'BATCH_LINK_CHANGED', '关联流程或已发布版本已变化，请重新选择流程并确认')

/** A post counted in progress must be reachable on every completion path, even if a
 * different condition matches after republishing. Search for a terminal without that post.
 * Approval timeouts can add a jump edge outside the ordinary graph. */
function assertRequiredPosts(graph: Template['template']['approvalGraph'], nodeKeys: Set<string>) {
  const next = new Map(graph.nodes.map(node => [node.key, [] as string[]]))
  const start = graph.nodes.find(node => node.type === 'start')
  const ends = new Set(graph.nodes.filter(node => node.type === 'end').map(node => node.key))
  if (!start || !graph.edges?.length) throw invalid()
  for (const edge of graph.edges) next.get(edge.source)?.push(edge.target)
  for (const node of graph.nodes) {
    const timeout = node.config?.timeout
    if (node.type === 'approval' && timeout?.effect === 'jump' && timeout.jumpToNodeKey) {
      next.get(node.key)?.push(timeout.jumpToNodeKey)
    }
  }
  for (const required of nodeKeys) {
    const remaining = [start.key]
    const seen = new Set<string>()
    while (remaining.length) {
      const key = remaining.pop()!
      if (seen.has(key) || key === required) continue
      seen.add(key)
      const outgoing = next.get(key)
      if (!outgoing?.length || ends.has(key)) {
        throw new BatchPushError(409, 'BATCH_POST_OPTIONAL_PATH', '岗位填写只能绑定每条流程路径均会经过的办理环节')
      }
      remaining.push(...outgoing)
    }
  }
}

/** The template owns the seats. A mapping names the entire fixed set or none of it.
 * A new publication may keep the mapping only if the node, mode and exact user set still agree. */
export function normalizeWorkflowPosts(
  posts: Post[], graph: Template['template']['approvalGraph'], fields: Fields, editor?: Editor,
): Link['posts'] {
  if (!posts.length) return []
  if (graph.policy?.handlerDedup && graph.policy.handlerDedup !== 'none') throw invalid()
  const used = new Set<string>()
  const nodeKeys = new Set(posts.map(item => item.nodeKey))
  assertRequiredPosts(graph, nodeKeys)
  for (const nodeKey of nodeKeys) {
    const node = graph.nodes.find(item => item.key === nodeKey)
    const config = node?.config
    const sources = config?.assigneeSources
    const users = sources?.[0]?.userIds
    const seats = posts.filter(item => item.nodeKey === nodeKey)
    const assigned = new Set(seats.map(item => item.userId))
    if (node?.type !== 'handler' || config?.handlerMode !== 'all' || config.handlerWorkMode !== 'independent'
      || sources?.length !== 1 || sources[0].kind !== 'static_user' || !Array.isArray(users) || users.length < 2
      || users.length !== assigned.size || assigned.size !== seats.length || new Set(users).size !== users.length
      || users.some(id => !assigned.has(id))) throw invalid()
  }
  return posts.map(item => ({
    nodeKey: item.nodeKey, userId: item.userId, label: item.label,
    fields: item.fields.map(({ id, required, type }) => {
      const field = fields.find(candidate => candidate.id === id)
      if (!field || used.has(id) || !BATCH_RESULT_TYPES.has(field.type) || (type !== undefined && field.type !== type)
        || (editor && (!editor.readableEchoFields.some(candidate => candidate.id === id && candidate.type === field.type)
          || isFieldWriteForbidden(editor.fieldPermissions[id])))) throw invalid()
      used.add(id)
      return { id, type: field.type, required }
    }),
  }))
}

export async function readWorkflowLinks(query: BatchQuery, sheetId: string): Promise<Settings> {
  const row = (await query('SELECT version,links FROM multitable_batch_workflow_links WHERE sheet_id=$1', [sheetId])).rows[0]
  if (!row) return { version: 0, links: [] }
  const result = workflowLinksSchema.safeParse(row)
  if (!result.success || result.data.links.some(link => link.posts.some(post => post.fields.some(field => !field.type)))) throw linkChanged()
  return result.data as Settings
}

export async function saveWorkflowLinks(
  query: BatchQuery, sheetId: string, access: Access, input: z.infer<typeof workflowLinksSchema>, editor: Editor,
) {
  if ((await readWorkflowLinks(query, sheetId)).version !== input.version) throw linkChanged()
  const links: Link[] = []
  for (const link of input.links) {
    const { definitionId, template } = await loadBatchWorkflowTemplate(query, link.templateId, access.userId, access, 'body')
    if (definitionId !== link.definitionId) throw linkChanged()
    links.push({ templateId: link.templateId, definitionId, posts: normalizeWorkflowPosts(link.posts, template.approvalGraph, editor.readableEchoFields, editor) })
  }
  await query(`INSERT INTO multitable_batch_workflow_links(sheet_id,version,links,updated_by)
    VALUES($1,$2,$3::jsonb,$4) ON CONFLICT(sheet_id) DO UPDATE SET version=EXCLUDED.version,
    links=EXCLUDED.links, updated_by=EXCLUDED.updated_by, updated_at=now()`,
  [sheetId, input.version + 1, JSON.stringify(links), access.userId])
  return presentWorkflowLinks(query, sheetId, access, editor.readableEchoFields, true)
}

/** A workflow post cannot confer membership or turn protected PLM columns into hand-entry columns. */
async function assertPostTargets(
  query: BatchQuery, sheetId: string, access: Access, posts: BatchPost[], template: Template['template'], lock: boolean,
) {
  if (!posts.length) return
  const ids = [...new Set(posts.map(item => item.userId))]
  const delegations = await resolveActiveDelegationMap(query as Parameters<typeof resolveActiveDelegationMap>[0], {
    templateId: template.id, now: new Date(), access,
  })
  const policy = template.approvalGraph.policy?.autoApproval?.samePersonPolicy
  if (ids.some(id => Object.hasOwn(delegations, id))
    || (ids.includes(access.userId) && (policy === 'transfer_direct_manager' || policy === 'transfer_dept_head'))) {
    throw new BatchPushError(409, 'BATCH_POST_REDIRECTED', '固定岗位不能委托或自动转交，请核对流程经办人')
  }
  let org: string
  try {
    org = fenceOrgOf(access) ?? await deriveApprovalInstanceOrgId(query, access.userId)
  } catch (error) {
    if (error instanceof ApprovalOrgUnresolvedError) throw invalid()
    throw error
  }
  const members = await query(`SELECT u.id FROM users u JOIN user_orgs o ON o.user_id=u.id
    WHERE o.org_id=$1 AND o.is_active AND u.id=ANY($2::text[]) AND u.is_active AND u.role IS DISTINCT FROM 'disabled'
    ORDER BY u.id ${lock ? 'FOR SHARE OF u,o' : ''}`, [org, ids])
  if (members.rows.length !== ids.length) throw invalid()
  const columns = posts.flatMap(item => item.fields.map(field => field.id))
  const fields = (await query('SELECT id,type,property FROM meta_fields WHERE sheet_id=$1 AND id=ANY($2::text[])',
    [sheetId, columns])).rows as FieldLike[]
  if (fields.length !== columns.length || fields.some(isFieldReadOnlyForPeople)) throw invalid()
}

/** The launcher never receives mappings, unpublished templates or unavailable link identifiers. */
export async function presentWorkflowLinks(query: BatchQuery, sheetId: string, access: Access, fields: Fields, manage: boolean) {
  const stored = await readWorkflowLinks(query, sheetId)
  const links = []
  for (const link of stored.links) {
    try {
      const { definitionId, template } = await loadBatchWorkflowTemplate(query, link.templateId, access.userId, access)
      const posts = normalizeWorkflowPosts(link.posts, template.approvalGraph, fields)
      if (!manage) await assertPostTargets(query, sheetId, access, posts, template, false)
      links.push({ templateId: link.templateId, definitionId, name: template.name, ...(manage ? { posts } : {}) })
    } catch (error) {
      if (!(error instanceof BatchPushError) || ![403, 409].includes(error.status)) throw error
      // Let a manager remove a stale association without disclosing its name, people or field bindings.
      if (manage) links.push({ templateId: link.templateId, definitionId: link.definitionId, name: '', posts: [], unavailable: true })
    }
  }
  return { version: stored.version, links }
}

/** Recheck inside the same transaction as the approval binding, under the shared config lock. */
export async function resolveWorkflowLink(
  query: BatchQuery, sheetId: string, access: Access, fields: Fields, choice?: BatchTemplateLink, lock = false,
) {
  const settings = await readWorkflowLinks(query, sheetId)
  if (!choice) {
    if (settings.links.length) throw new BatchPushError(409, 'BATCH_LINK_REQUIRED', '请使用本表的“发起流程”选择关联流程')
    return null
  }
  const link = settings.links.find(item => item.templateId === choice.templateId)
  if (!link || settings.version !== choice.version) throw linkChanged()
  const { definitionId, template } = await loadBatchWorkflowTemplate(query, link.templateId, access.userId, access)
  if (definitionId !== choice.definitionId) throw linkChanged()
  const posts = normalizeWorkflowPosts(link.posts, template.approvalGraph, fields)
  await assertPostTargets(query, sheetId, access, posts, template, lock)
  return posts.length ? { definitionId, byNode: {}, posts } : null
}

/** A delegation may expire between native route resolution and binding. Check what was actually
 * frozen, including later nodes. Refusal rolls back both the assignments and notification outbox. */
export async function assertFrozenWorkflowPosts(query: BatchQuery, groupId: string, instanceId: string) {
  const changed = await query(`SELECT 1 FROM multitable_batch_push_groups g
    JOIN approval_instances i ON i.id=$2
    CROSS JOIN LATERAL jsonb_array_elements(g.handler_results->'posts') AS post
    WHERE g.id=$1 AND (
      (i.requester_snapshot->'delegations') ? (post->>'userId')
      OR NOT EXISTS (SELECT 1 FROM user_orgs o WHERE o.org_id=i.org_id AND o.user_id=post->>'userId' AND o.is_active)
      OR (i.current_node_key=post->>'nodeKey' AND NOT EXISTS (
        SELECT 1 FROM approval_assignments a WHERE a.instance_id=i.id AND a.node_key=i.current_node_key
          AND a.assignment_type='user' AND a.assignee_id=post->>'userId' AND a.is_active))
    ) LIMIT 1`, [groupId, instanceId])
  if (changed.rows.length) throw invalid()
}
