/**
 * MO-S2a: the writes against sealed rows (ADR v5 C.1, assertions ③ ⑥ ⑦). A refusal counts only when the organization
 * made it: the caller's request is one the owner gets done, the caller holds every right on the object short of
 * belonging to its organization, the answer is the one for an object nobody has, and nothing in the database moved. The
 * same request from the owner then has to put the value it asked for into the rows; a status, or a row that merely moved
 * (a version, a timestamp), is not that.
 */
import type { ActorKey, MultiOrgFixture, ObjectSet, OrgObjects, Reply } from '../../helpers/multi-org-fixture'
import { directoryAppBinding, directoryMemberIds } from './directory-names'
import { OWNERS, type Leak } from './probes'
import { rowsOf, together, type StateQuery } from './state'

/** A database row as JSON. */
export type Row = Record<string, any>

export interface SealedWrite {
  /** The rows the write changes. */
  state: StateQuery
  /** The code the organization check answers its 404 with; absent where the route has more than one word for "not there". */
  refusal?: 'NOT_FOUND' | 'GROUP_NOT_FOUND' | 'DIRECTORY_INTEGRATION_NOT_FOUND' | 'APPROVAL_TEMPLATE_NOT_FOUND'
  /** How the route says "there is no such object" where that is neither a 403 nor a 404. */
  refusedAs?: (reply: Reply) => boolean
  /** The route takes no `orgId` from anyone: named in the query or the body it answers 400 `ORG_ID_NOT_ACCEPTED`. */
  rejectsNamedOrgId?: true
  /** Who performs the control, in the organization of set `a`. */
  owner: ActorKey
  /** Who reaches across, where the usual person would be turned away before the organization is looked at. */
  actors?: Partial<Record<Leak, ActorKey>>
  /** Who is asked at all, where a set has nothing for this route although its path names no object. */
  leaks?: readonly Leak[]
  /**
   * Objects of this case alone, by the names a path is filled with, over the set's own: for a write that destroys, or
   * that would disturb another case. The set's creator makes them; those of `mover` are made before the move.
   */
  objects?: (fx: MultiOrgFixture, set: ObjectSet) => Promise<Record<string, string>>
  /** Run once per set, before the first request: what the write needs in order to have something to change. */
  prepare?: (fx: MultiOrgFixture, set: ObjectSet) => Promise<void>
  /** A body the route accepts for this set's object from this caller. */
  body?: (fx: MultiOrgFixture, set: ObjectSet, objects: OrgObjects, actor: ActorKey) => unknown
  /** Names in the body whose ids are the caller's own: they stay when the request is made about an object nobody has. */
  keeps?: readonly string[]
  /** Gives the caller every right on the object but the organization, for one refused request; returns the undo. */
  seat?: (fx: MultiOrgFixture, actor: ActorKey, set: ObjectSet, body: unknown, objects: OrgObjects) => Promise<() => Promise<void>>
  /**
   * Whether the rows carry what this request (`sent`, its body) asked for. The control holds only if they do not before
   * the owner's request and do after it. Every write has this or `answers`.
   */
  shows?: (rows: Row[], sent: any, fx: MultiOrgFixture, objects: OrgObjects) => boolean
  /** For a write that stores nothing (a preview): text the owner's answer carries and no refusal may. */
  answers?: (marker: string, objects: OrgObjects) => string
  /** What a 2xx must also say for the control to count. */
  accepted?: (reply: Reply) => boolean
  /** Puts back, after the control, what the rows still to be asked need. */
  restore?: (fx: MultiOrgFixture) => Promise<void>
  /** Lower runs first. */
  rank?: number
}

/** Who made a set's objects. The moved person's were made while they were in `a`. */
export const creatorOf = (set: ObjectSet): ActorKey => (set === 'mover' ? 'moved' : OWNERS[set][0]!)
/** Someone of the set's own organization to be added to an object: its administrator. */
export const colleagueOf = (fx: MultiOrgFixture, set: ObjectSet): string => fx.users[set === 'b' ? 'bAdmin' : 'aAdmin']
export const idOf = (fx: MultiOrgFixture, set: ObjectSet, kind: string): string => {
  const id = fx.objects[set].ids[kind]
  if (!id) throw new Error(`no ${kind} in set ${set}`)
  return id
}

export async function column(fx: MultiOrgFixture, sql: string, params: unknown[]): Promise<unknown> {
  const found = (await fx.db.query(sql, params)).rows[0] as Record<string, unknown> | undefined
  return found ? Object.values(found)[0] : undefined
}

export async function made(fx: MultiOrgFixture, actor: ActorKey, route: string, body: unknown): Promise<any> {
  const reply = await fx.call(actor, 'POST', route, { body })
  if (reply.status < 200 || reply.status >= 300) throw new Error(`preparing: POST ${route} -> ${reply.status} ${reply.text.slice(0, 300)}`)
  return reply.data
}

// ── Tasks ────────────────────────────────────────────────────────────────────────────────────────────

/** A second task per set, to be somebody's parent or a list's new item; one of each per fixture. */
const spares = new WeakMap<MultiOrgFixture, Map<string, string>>()
async function spareTask(fx: MultiOrgFixture, use: 'parent' | 'item', set: ObjectSet): Promise<void> {
  const byName = spares.get(fx) ?? new Map<string, string>()
  spares.set(fx, byName)
  // The moved person can no longer create anything in `a`; their set borrows `a`'s spare.
  const creator: ActorKey = set === 'b' ? 'bMember' : 'aMember'
  const data = await made(fx, creator, '/api/tasks', { title: `spare-${use}-${set}` })
  byName.set(`${use} ${set}`, data.id as string)
}
const spare = (fx: MultiOrgFixture, use: 'parent' | 'item', set: ObjectSet): string => spares.get(fx)!.get(`${use} ${set}`)!

/** The creator holds every ability on a task, so only the organization is left to refuse. */
async function creatorOfTasks(fx: MultiOrgFixture, actor: ActorKey, ids: string[]): Promise<() => Promise<void>> {
  const before = (await fx.db.query('SELECT id, created_by FROM tasks WHERE id::text = ANY($1::text[])', [ids])).rows as Array<{ id: string; created_by: string }>
  await fx.db.query('UPDATE tasks SET created_by = $1 WHERE id::text = ANY($2::text[])', [fx.users[actor], ids])
  return async () => {
    for (const task of before) await fx.db.query('UPDATE tasks SET created_by = $2 WHERE id = $1', [task.id, task.created_by])
  }
}

/** The set's creator is an assignee whose completion is as `done` says, and the task agrees. */
async function assignment(fx: MultiOrgFixture, set: ObjectSet, done: boolean): Promise<void> {
  const task = idOf(fx, set, 'task')
  await fx.db.query(`INSERT INTO task_assignees (task_id, user_id, completed_at) VALUES ($1, $2, ${done ? 'now()' : 'NULL'})
    ON CONFLICT (task_id, user_id) DO UPDATE SET completed_at = EXCLUDED.completed_at`, [task, fx.users[creatorOf(set)]])
  await fx.db.query(`UPDATE tasks SET status = $2, completed_at = ${done ? 'now()' : 'NULL'} WHERE id = $1`, [task, done ? 'done' : 'open'])
}

const task = (write: Pick<SealedWrite, 'state'> & Partial<SealedWrite>): SealedWrite => ({
  refusal: 'NOT_FOUND',
  owner: 'aMember',
  seat: (fx, actor, set, body) => {
    const parent = (body as { parentId?: string } | undefined)?.parentId
    return creatorOfTasks(fx, actor, [idOf(fx, set, 'task'), ...(parent ? [parent] : [])])
  },
  ...write,
})

const taskRow = rowsOf('tasks', 'id', 'task')
const assignees = rowsOf('task_assignees', 'task_id', 'task')
const assigneeIs = (rows: Row[], fx: MultiOrgFixture, done: boolean): boolean =>
  rows.some(row => row.user_id === fx.users.aMember && (row.completed_at !== null) === done)
export const deleted = (rows: Row[]): boolean => rows.length === 1 && rows[0]!.deleted_at !== null

const TASK_WRITES: Readonly<Record<string, SealedWrite>> = {
  'PATCH /api/tasks/:id': task({
    state: taskRow,
    shows: (rows, sent) => rows.some(row => row.title === sent.title),
    body: async (fx, set) => ({
      expectedVersion: Number(await column(fx, 'SELECT version FROM tasks WHERE id = $1', [idOf(fx, set, 'task')])),
      title: 'retitled-by-owner',
    }),
  }),
  'POST /api/tasks/:id/assignees': task({
    state: assignees,
    body: (fx, set) => ({ userId: colleagueOf(fx, set) }),
    shows: (rows, sent) => rows.some(row => row.user_id === sent.userId),
  }),
  'POST /api/tasks/:id/comments': task({
    state: rowsOf('task_comments', 'task_id', 'task'),
    body: () => ({ body: 'said-by-owner' }),
    shows: (rows, sent) => rows.some(row => row.body === sent.body),
  }),
  'POST /api/tasks/:id/complete': task({
    state: together(taskRow, assignees),
    prepare: (fx, set) => assignment(fx, set, false),
    // The owner is one of several assignees, so it is their own completion that the request asks for.
    shows: (rows, _sent, fx) => assigneeIs(rows, fx, true),
  }),
  'PATCH /api/tasks/:id/completion-mode': task({
    state: taskRow,
    body: async (fx, set) => ({
      completionMode: await column(fx, 'SELECT completion_mode FROM tasks WHERE id = $1', [idOf(fx, set, 'task')]) === 'all' ? 'any' : 'all',
    }),
    shows: (rows, sent) => rows.some(row => row.completion_mode === sent.completionMode),
  }),
  'POST /api/tasks/:id/followers': task({
    state: rowsOf('task_followers', 'task_id', 'task'),
    body: (fx, set) => ({ userId: colleagueOf(fx, set) }),
    shows: (rows, sent) => rows.some(row => row.user_id === sent.userId),
  }),
  'PATCH /api/tasks/:id/parent': task({
    state: taskRow,
    prepare: (fx, set) => spareTask(fx, 'parent', set),
    body: (fx, set) => ({ parentId: spare(fx, 'parent', set) }),
    shows: (rows, sent) => rows.some(row => row.parent_id === sent.parentId),
  }),
  'POST /api/tasks/:id/reopen': task({
    state: together(taskRow, assignees),
    prepare: (fx, set) => assignment(fx, set, true),
    shows: (rows, _sent, fx) => assigneeIs(rows, fx, false) && rows.some(row => row.status === 'open'),
  }),
  // The twin deletes first and the task is put back, so the route has something left to delete as its own control.
  'OVERRIDE DELETE /api/tasks/:id': task({
    state: taskRow,
    shows: deleted,
    rank: 1,
    restore: async fx => { await fx.db.query('UPDATE tasks SET deleted_at = NULL WHERE id = $1', [idOf(fx, 'a', 'task')]) },
  }),
  'DELETE /api/tasks/:id': task({ state: taskRow, shows: deleted, rank: 2 }),
}

// ── Task lists ───────────────────────────────────────────────────────────────────────────────────────

/** The owner holds every action on a list. One per list, so the real owner steps down for the length of the request. */
async function ownerOfList(fx: MultiOrgFixture, actor: ActorKey, set: ObjectSet): Promise<() => Promise<void>> {
  const list = idOf(fx, set, 'taskList')
  const user = fx.users[actor]
  const owner = await column(fx, `SELECT user_id FROM task_list_members WHERE list_id = $1 AND role = 'owner'`, [list])
  if (owner === user) return async () => {}
  const held = await column(fx, 'SELECT role FROM task_list_members WHERE list_id = $1 AND user_id = $2', [list, user])
  await fx.db.query(`UPDATE task_list_members SET role = 'edit' WHERE list_id = $1 AND role = 'owner'`, [list])
  await fx.db.query(`INSERT INTO task_list_members (list_id, user_id, role) VALUES ($1, $2, 'owner')
    ON CONFLICT (list_id, user_id) DO UPDATE SET role = 'owner'`, [list, user])
  return async () => {
    if (held === undefined) await fx.db.query('DELETE FROM task_list_members WHERE list_id = $1 AND user_id = $2', [list, user])
    else await fx.db.query('UPDATE task_list_members SET role = $3 WHERE list_id = $1 AND user_id = $2', [list, user, held])
    await fx.db.query(`UPDATE task_list_members SET role = 'owner' WHERE list_id = $1 AND user_id = $2`, [list, owner])
  }
}

const list = (write: Pick<SealedWrite, 'state'> & Partial<SealedWrite>): SealedWrite => ({
  refusal: 'NOT_FOUND',
  owner: 'aMember',
  seat: (fx, actor, set) => ownerOfList(fx, actor, set),
  ...write,
})

const listRow = rowsOf('task_lists', 'id', 'taskList')
const listMembers = rowsOf('task_list_members', 'list_id', 'taskList')
const listGroups = rowsOf('task_groups', 'list_id', 'taskList')
const archived = async (fx: MultiOrgFixture, set: ObjectSet, value: 'now()' | 'NULL'): Promise<void> => {
  await fx.db.query(`UPDATE task_lists SET archived_at = ${value} WHERE id = $1`, [idOf(fx, set, 'taskList')])
}

const LIST_WRITES: Readonly<Record<string, SealedWrite>> = {
  'PATCH /api/task-lists/:id': list({
    state: listRow,
    body: () => ({ name: 'renamed-by-owner' }),
    shows: (rows, sent) => rows.some(row => row.name === sent.name),
  }),
  'POST /api/task-lists/:id/archive': list({
    state: listRow,
    shows: rows => rows.some(row => row.archived_at !== null),
    restore: fx => archived(fx, 'a', 'NULL'),
  }),
  'POST /api/task-lists/:id/unarchive': list({
    state: listRow,
    prepare: (fx, set) => archived(fx, set, 'now()'),
    shows: rows => rows.some(row => row.archived_at === null),
  }),
  'POST /api/task-lists/:id/groups': list({
    state: listGroups,
    body: () => ({ name: 'group-by-owner' }),
    shows: (rows, sent) => rows.some(row => row.name === sent.name),
  }),
  'PUT /api/task-lists/:id/groups/order': list({
    state: listGroups,
    // Only the control needs two groups to swap: a refusal comes before the order is read.
    prepare: async (fx, set) => {
      if (set === 'a') await made(fx, 'aMember', `/api/task-lists/${idOf(fx, set, 'taskList')}/groups`, { name: 'second-group' })
    },
    body: async (fx, set) => {
      const found = await fx.db.query('SELECT id FROM task_groups WHERE list_id = $1 ORDER BY position, id', [idOf(fx, set, 'taskList')])
      const ids = (found.rows as Array<{ id: string }>).map(row => row.id)
      return { expectedOrder: ids, order: [...ids].reverse() }
    },
    shows: (rows, sent) => [...rows].sort((x, y) => x.position - y.position).map(row => row.id).join() === sent.order.join(),
  }),
  'POST /api/task-lists/:id/items': list({
    state: rowsOf('task_list_items', 'list_id', 'taskList'),
    prepare: (fx, set) => spareTask(fx, 'item', set),
    body: (fx, set) => ({ taskId: spare(fx, 'item', set) }),
    shows: (rows, sent) => rows.some(row => row.task_id === sent.taskId),
  }),
  'POST /api/task-lists/:id/members': list({
    state: listMembers,
    body: (fx, set) => ({ userId: colleagueOf(fx, set), role: 'read' }),
    shows: (rows, sent) => rows.some(row => row.user_id === sent.userId && row.role === sent.role),
  }),
  'POST /api/task-lists/:id/transfer-owner': list({
    state: listMembers,
    prepare: async (fx, set) => {
      await fx.db.query(`INSERT INTO task_list_members (list_id, user_id, role) VALUES ($1, $2, 'read') ON CONFLICT DO NOTHING`,
        [idOf(fx, set, 'taskList'), colleagueOf(fx, set)])
    },
    body: (fx, set) => ({ userId: colleagueOf(fx, set) }),
    shows: (rows, sent, fx) => rows.some(row => row.user_id === sent.userId && row.role === 'owner')
      && rows.some(row => row.user_id === fx.users.aMember && row.role === 'edit'),
    restore: async (fx) => {
      const id = idOf(fx, 'a', 'taskList')
      await fx.db.query(`UPDATE task_list_members SET role = 'edit' WHERE list_id = $1 AND user_id = $2`, [id, fx.users.aAdmin])
      await fx.db.query(`UPDATE task_list_members SET role = 'owner' WHERE list_id = $1 AND user_id = $2`, [id, fx.users.aMember])
    },
  }),
}

// ── Directory connections ────────────────────────────────────────────────────────────────────────────

const connectionRow = rowsOf('directory_integrations', 'id', 'integration')
const directoryAccounts = rowsOf('directory_accounts', 'integration_id', 'integration')
const bindingOf = (fx: MultiOrgFixture, set: ObjectSet) => directoryAppBinding(fx.objects[set].marker)

const directory = (write: Pick<SealedWrite, 'state'> & Partial<SealedWrite>): SealedWrite => ({
  refusal: 'DIRECTORY_INTEGRATION_NOT_FOUND',
  owner: 'aAdmin',
  // Only platform administrators get this far, so `b` reaches across as `b`'s administrator.
  actors: { b: 'bAdmin' },
  ...write,
})

const DIRECTORY = '/api/admin/directory/integrations/:integrationId'

/** The batch intake names a member by the key the comparison gave for it: the set's own administrator reads it. */
async function batchSelection(fx: MultiOrgFixture, set: ObjectSet): Promise<unknown> {
  const admin: ActorKey = set === 'b' ? 'bAdmin' : 'aAdmin'
  const reply = await fx.call(admin, 'GET', `/api/admin/directory/integrations/${idOf(fx, set, 'integration')}/member-comparison`)
  const wanted = directoryMemberIds(fx.objects[set].marker).batch
  const members = (reply.data?.data?.members ?? []) as Array<{ externalUserId: string; selectionKey: string; action: string | null }>
  const found = members.find(candidate => candidate.externalUserId === wanted)
  if (found?.action !== 'create') throw new Error(`no member to take in: ${reply.status} ${reply.text.slice(0, 400)}`)
  return { action: 'create', members: [{ externalUserId: wanted, selectionKey: found.selectionKey }] }
}

const DIRECTORY_WRITES: Readonly<Record<string, SealedWrite>> = {
  [`POST ${DIRECTORY}/sync/preview`]: directory({
    state: directoryAccounts,
    answers: marker => directoryMemberIds(marker).extra,
    rank: -1,
  }),
  'PATCH /api/admin/directory/integration-capabilities/:integrationId': directory({
    state: rowsOf('directory_integration_capabilities', 'integration_id', 'integration'),
    // Something has to be on for turning it off to be a change.
    prepare: async (fx, set) => {
      await fx.db.query(`INSERT INTO directory_integration_capabilities
          (integration_id, bound_provider, bound_org_id, notification_enabled, notification_bound_tenant,
           notification_bound_app_scope, revision, created_by, updated_by)
        SELECT id, provider, org_id, true, corp_id, config->>'appKey', 1, 'test:mo-s2a', 'test:mo-s2a'
          FROM directory_integrations WHERE id = $1`, [idOf(fx, set, 'integration')])
    },
    body: () => ({ expectedRevision: 1, capabilities: { notification: false } }),
    shows: (rows, sent) => rows.some(row => row.notification_enabled === false && Number(row.revision) === sent.expectedRevision + 1),
  }),
  [`PUT ${DIRECTORY}`]: directory({
    state: connectionRow,
    body: (fx, set) => {
      const { corpId, appKey } = bindingOf(fx, set)
      return { name: `${fx.objects[set].marker}-renamed-by-owner`, corpId, appKey }
    },
    shows: (rows, sent) => rows.some(row => row.name === sent.name),
  }),
  [`PUT ${DIRECTORY}/approval-card-config`]: directory({
    state: connectionRow,
    body: () => ({ publicAppUrl: 'https://s2a.example.test' }),
    shows: (rows, sent) => rows.some(row => row.config?.approvalCardPublicAppUrl === sent.publicAppUrl),
  }),
  [`POST ${DIRECTORY}/approval-card-config/secret/generate`]: directory({
    state: connectionRow,
    shows: rows => rows.some(row => Boolean(row.config?.approvalCardLinkSecret)),
  }),
  [`PUT ${DIRECTORY}/identity`]: directory({
    state: connectionRow,
    body: (fx, set) => {
      const { corpId, appKey, corpName, appName } = bindingOf(fx, set)
      return { corpId, appKey, corpName, appName: `${appName}-confirmed-again`, confirm: true, appCorpId: corpId, appCorpName: corpName }
    },
    shows: (rows, sent) => rows.some(row => row.config?.appName === sent.appName && row.config?.identityVerification?.appName === sent.appName),
  }),
  [`POST ${DIRECTORY}/member-batch`]: directory({
    state: directoryAccounts,
    body: batchSelection,
    shows: (rows, sent) => rows.some(row => row.external_user_id === sent.members[0].externalUserId),
    accepted: reply => reply.data?.data?.items?.[0]?.status === 'changed',
  }),
  [`POST ${DIRECTORY}/single-member-intake`]: directory({
    state: directoryAccounts,
    body: (fx, set) => ({ externalUserId: directoryMemberIds(fx.objects[set].marker).intake }),
    shows: (rows, sent) => rows.some(row => row.external_user_id === sent.externalUserId),
    accepted: reply => reply.data?.data?.status === 'claimed',
  }),
  [`POST ${DIRECTORY}/sync`]: directory({
    state: together(directoryAccounts, rowsOf('directory_sync_runs', 'integration_id', 'integration')),
    // Nothing else takes this member in, so only a run that pulled the directory puts them there.
    shows: (rows, _sent, fx) => rows.some(row => row.external_user_id === directoryMemberIds(fx.objects.a.marker).extra),
  }),
  [`PUT ${DIRECTORY}/web-login`]: directory({
    state: rowsOf('directory_web_login', 'integration_id', 'integration'),
    body: () => ({ redirectUri: 'https://s2a.example.test/login/dingtalk/callback' }),
    shows: (rows, sent) => rows.some(row => row.redirect_uri === sent.redirectUri),
  }),
  // Disabling the connection ends every other write on it.
  [`POST ${DIRECTORY}/disable`]: directory({
    state: connectionRow,
    body: () => ({ scope: 'integration' }),
    shows: rows => rows.some(row => row.config?.connectionDisabled === true),
    rank: 3,
  }),
}

// ── API tokens ────────────────────────────────────────────────────────────────────────────────────────

const scopedToken = (kind: 'base' | 'sheet'): SealedWrite => ({
  owner: 'aMember',
  refusal: 'NOT_FOUND',
  prepare: async (fx, set) => {
    await fx.db.query('UPDATE meta_bases SET org_id = $1 WHERE id = $2 AND org_id IS NULL',
      [fx.orgs[set === 'b' ? 'b' : 'a'], idOf(fx, set, 'base')])
  },
  body: (fx, set) => ({
    name: `${fx.objects[set].marker}-token-${kind}`, scopes: ['records:read'], [`${kind}Ids`]: [idOf(fx, set, kind)],
  }),
  state: objects => [[
    'SELECT to_jsonb(t) AS row FROM (SELECT id, org_id, base_ids, sheet_ids FROM multitable_api_tokens WHERE name = $1) t',
    `${objects.marker}-token-${kind}`,
  ]],
  shows: (rows, sent, fx) => rows.some(row => row.org_id === fx.orgs.a && row[`${kind}_ids`]?.[0] === sent[`${kind}Ids`][0]),
})

const tokenChange = (rotate: boolean): SealedWrite => ({
  owner: 'aMember',
  refusal: 'NOT_FOUND',
  state: objects => [[
    `SELECT to_jsonb(t) AS row FROM (SELECT id, org_id, revoked, created_by FROM multitable_api_tokens
      WHERE name = (SELECT name FROM multitable_api_tokens WHERE id = $1)) t`, objects.ids.apiToken,
  ]],
  seat: async (fx, actor, set) => {
    const id = idOf(fx, set, 'apiToken')
    const creator = await column(fx, 'SELECT created_by FROM multitable_api_tokens WHERE id = $1', [id])
    await fx.db.query('UPDATE multitable_api_tokens SET created_by = $1 WHERE id = $2', [fx.users[actor], id])
    return async () => {
      await fx.db.query('UPDATE multitable_api_tokens SET created_by = $1 WHERE id = $2', [creator, id])
    }
  },
  shows: (rows, _sent, fx) => rows.some(row => row.id === fx.objects.a.ids.apiToken && row.revoked)
    && (!rotate || rows.some(row => !row.revoked && row.org_id === fx.orgs.a && row.created_by === fx.users.aMember)),
  restore: async fx => {
    const id = idOf(fx, 'a', 'apiToken')
    if (rotate) await fx.db.query(`DELETE FROM multitable_api_tokens
      WHERE id <> $1 AND name = (SELECT name FROM multitable_api_tokens WHERE id = $1)`, [id])
    await fx.db.query('UPDATE multitable_api_tokens SET revoked = false, revoked_at = NULL WHERE id = $1', [id])
  },
})

const webhookBody = (fx: MultiOrgFixture, set: ObjectSet) => ({
  name: `${fx.objects[set].marker}-hook`, url: 'https://example.invalid/hook',
  sheetId: idOf(fx, set, 'sheet'), events: ['record.created'],
})

const deleteWebhook: SealedWrite = {
  owner: 'aMember',
  state: rowsOf('multitable_webhooks', 'id', 'webhook'),
  shows: rows => rows.length === 0,
  restore: async fx => {
    const created = await made(fx, 'aMember', '/api/multitable/webhooks', webhookBody(fx, 'a'))
    fx.objects.a.ids = { ...fx.objects.a.ids, webhook: created.data.id }
  },
}

const subscription = (subscribe: boolean): SealedWrite => ({
  owner: 'aMember',
  state: rowsOf('meta_record_subscriptions', 'record_id', 'record'),
  prepare: async (fx, set) => {
    const params = [idOf(fx, set, 'sheet'), idOf(fx, set, 'record'), fx.users[creatorOf(set)]]
    if (subscribe) {
      await fx.db.query('DELETE FROM meta_record_subscriptions WHERE sheet_id = $1 AND record_id = $2 AND user_id = $3', params)
    } else {
      await fx.db.query(`INSERT INTO meta_record_subscriptions (sheet_id, record_id, user_id)
        VALUES ($1, $2, $3) ON CONFLICT DO NOTHING`, params)
    }
  },
  shows: (rows, _sent, fx) => rows.some(row => row.user_id === fx.users.aMember) === subscribe,
})

// ── Automation rules ──────────────────────────────────────────────────────────────────────────────────

const ruleBody = (name: string) => (fx: MultiOrgFixture, set: ObjectSet) => ({
  name, triggerType: 'record.created', triggerConfig: {}, enabled: false,
  actionType: 'update_record', actionConfig: { fields: { [idOf(fx, set, 'field')]: 'value' } },
})

const ruleWrites = (sheets: string): Record<string, SealedWrite> => {
  const deleteRule: SealedWrite = {
    owner: 'aMember',
    state: rowsOf('automation_rules', 'id', 'rule'),
    shows: rows => rows.length === 0,
    restore: async fx => {
      const created = await made(fx, 'aMember', `/api/multitable/sheets/${idOf(fx, 'a', 'sheet')}/automations`, ruleBody(`${fx.objects.a.marker}-rule`)(fx, 'a'))
      fx.objects.a.ids = { ...fx.objects.a.ids, rule: created.data.rule.id }
    },
  }
  return {
    [`POST ${sheets}/:sheetId/automations`]: {
      owner: 'aMember', body: ruleBody(`added through ${sheets}`),
      state: rowsOf('automation_rules', 'sheet_id', 'sheet'),
      shows: (rows, sent) => rows.some(row => row.name === sent.name),
    },
    [`PATCH ${sheets}/:sheetId/automations/:ruleId`]: {
      owner: 'aMember', body: () => ({ name: `renamed through ${sheets}` }),
      state: rowsOf('automation_rules', 'id', 'rule'),
      shows: (rows, sent) => rows.some(row => row.name === sent.name),
    },
    [`DELETE ${sheets}/:sheetId/automations/:ruleId`]: deleteRule,
    [`OVERRIDE DELETE ${sheets}/:sheetId/automations/:ruleId`]: deleteRule,
  }
}

export const SEALED_WRITES: Readonly<Record<string, SealedWrite>> = {
  ...ruleWrites('/api/multitable/sheets'),
  ...ruleWrites('/api/univer-meta/sheets'),
  'POST /api/multitable/webhooks': {
    owner: 'aMember', body: webhookBody,
    refusedAs: reply => reply.status === 422 && reply.code === 'CROSS_ORG_REFERENCE',
    state: rowsOf('multitable_webhooks', 'sheet_id', 'sheet'),
    shows: (rows, sent, fx) => rows.some(row => row.org_id === fx.orgs.a && row.name === sent.name),
  },
  'PATCH /api/multitable/webhooks/:id': {
    owner: 'aMember', body: () => ({ name: 'updated webhook' }),
    state: rowsOf('multitable_webhooks', 'id', 'webhook'),
    shows: (rows, sent) => rows.some(row => row.name === sent.name),
  },
  'DELETE /api/multitable/webhooks/:id': deleteWebhook,
  'OVERRIDE DELETE /api/multitable/webhooks/:id': deleteWebhook,
  'PUT /api/multitable/sheets/:sheetId/records/:recordId/subscriptions/me': subscription(true),
  'DELETE /api/multitable/sheets/:sheetId/records/:recordId/subscriptions/me': subscription(false),
  'OVERRIDE DELETE /api/multitable/sheets/:sheetId/records/:recordId/subscriptions/me': subscription(false),
  'PUT /api/univer-meta/sheets/:sheetId/records/:recordId/subscriptions/me': subscription(true),
  'DELETE /api/univer-meta/sheets/:sheetId/records/:recordId/subscriptions/me': subscription(false),
  'OVERRIDE DELETE /api/univer-meta/sheets/:sheetId/records/:recordId/subscriptions/me': subscription(false),
  'POST /api/multitable/api-tokens': scopedToken('base'),
  'DELETE /api/multitable/api-tokens/:id': tokenChange(false),
  'OVERRIDE DELETE /api/multitable/api-tokens/:id': tokenChange(false),
  'POST /api/multitable/api-tokens/:id/rotate': tokenChange(true),
  'POST /api/multitable/tokens': scopedToken('sheet'),
  'DELETE /api/multitable/tokens/:id': tokenChange(false),
  'OVERRIDE DELETE /api/multitable/tokens/:id': tokenChange(false),
  'POST /api/multitable/tokens/:id/rotate': tokenChange(true),
  ...DIRECTORY_WRITES,
  'PATCH /api/approval-template-groups/:id': {
    state: rowsOf('approval_template_groups', 'id', 'templateGroup'),
    refusal: 'GROUP_NOT_FOUND',
    rejectsNamedOrgId: true,
    owner: 'aMember',
    body: () => ({ name: 'renamed-by-owner' }),
    shows: (rows, sent) => rows.some(row => row.name === sent.name),
  },
  'PATCH /api/approval-templates/:id': {
    state: rowsOf('approval_templates', 'id', 'approvalTemplate'),
    refusal: 'APPROVAL_TEMPLATE_NOT_FOUND',
    owner: 'aMember',
    body: () => ({ name: 'renamed-by-owner' }),
    shows: (rows, sent) => rows.some(row => row.name === sent.name),
  },
  'POST /api/approvals': {
    state: rowsOf('approval_instances', 'template_id', 'approvalTemplate'),
    refusedAs: reply => reply.status === 422 && reply.code === 'CROSS_ORG_REFERENCE',
    owner: 'aMember',
    body: (fx, set) => ({ templateId: idOf(fx, set, 'approvalTemplate'), formData: { reason: 'filed-by-owner' } }),
    shows: (rows, sent, fx) => rows.some(row => row.form_snapshot?.reason === sent.formData.reason && row.org_id === fx.orgs.a),
  },
  'PUT /api/data-sources/:id': {
    state: rowsOf('data_sources', 'id', 'dataSource'),
    refusal: 'NOT_FOUND',
    owner: 'aMember',
    body: () => ({ name: 'renamed-by-owner' }),
    shows: (rows, sent) => rows.some(row => row.name === sent.name),
  },
  ...TASK_WRITES,
  ...LIST_WRITES,
}
