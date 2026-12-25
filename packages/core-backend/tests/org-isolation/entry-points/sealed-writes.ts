/**
 * MO-S2a: the writes against sealed rows (ADR v5 C.1, assertions ③ ⑥ ⑦). A refusal counts only when the organization
 * made it: the caller's request is one the owner gets done, the caller holds every right on the object short of
 * belonging to its organization, the answer is the organization check's 404, and nothing in the database moved. The
 * same request from the owner then has to change what it says it changes.
 */
import type { ActorKey, MultiOrgFixture, ObjectSet, Reply } from '../../helpers/multi-org-fixture'
import { directoryAppBinding, directoryMemberIds } from './directory-names'
import { OWNERS, type Leak } from './probes'
import { rowsOf, together, type StateQuery } from './state'

export interface SealedWrite {
  /** The rows the write changes. */
  state: StateQuery
  /** The code the organization check answers its 404 with. */
  refusal: 'NOT_FOUND' | 'GROUP_NOT_FOUND' | 'DIRECTORY_INTEGRATION_NOT_FOUND'
  /** Who performs the control, in the organization of set `a`. */
  owner: ActorKey
  /** Who reaches across, where the usual person would be turned away before the organization is looked at. */
  actors?: Partial<Record<Leak, ActorKey>>
  /** Run once per set, before the first request: what the write needs in order to have something to change. */
  prepare?: (fx: MultiOrgFixture, set: ObjectSet) => Promise<void>
  /** A body the route accepts for this set's object. */
  body?: (fx: MultiOrgFixture, set: ObjectSet) => unknown
  /** Gives the caller every right on the object but the organization, for one refused request; returns the undo. */
  seat?: (fx: MultiOrgFixture, actor: ActorKey, set: ObjectSet, body: unknown) => Promise<() => Promise<void>>
  /** For a write that stores nothing (a preview): text the owner's answer carries and no refusal may. */
  answers?: (marker: string) => string
  /** What a 2xx must also say for the control to count. */
  accepted?: (reply: Reply) => boolean
  /** Puts back, after the control, what the rows still to be asked need. */
  restore?: (fx: MultiOrgFixture) => Promise<void>
  /** Lower runs first. */
  rank?: number
}

/** Who made a set's objects. The moved person's were made while they were in `a`. */
const creatorOf = (set: ObjectSet): ActorKey => (set === 'mover' ? 'moved' : OWNERS[set][0]!)
/** Someone of the set's own organization to be added to an object: its administrator. */
const colleagueOf = (fx: MultiOrgFixture, set: ObjectSet): string => fx.users[set === 'b' ? 'bAdmin' : 'aAdmin']
const idOf = (fx: MultiOrgFixture, set: ObjectSet, kind: string): string => {
  const id = fx.objects[set].ids[kind]
  if (!id) throw new Error(`no ${kind} in set ${set}`)
  return id
}

async function column(fx: MultiOrgFixture, sql: string, params: unknown[]): Promise<unknown> {
  const found = (await fx.db.query(sql, params)).rows[0] as Record<string, unknown> | undefined
  return found ? Object.values(found)[0] : undefined
}

async function made(fx: MultiOrgFixture, actor: ActorKey, route: string, body: unknown): Promise<any> {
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

const TASK_WRITES: Readonly<Record<string, SealedWrite>> = {
  'PATCH /api/tasks/:id': task({
    state: taskRow,
    body: async (fx, set) => ({
      expectedVersion: Number(await column(fx, 'SELECT version FROM tasks WHERE id = $1', [idOf(fx, set, 'task')])),
      title: 'retitled-by-owner',
    }),
  }),
  'POST /api/tasks/:id/assignees': task({ state: assignees, body: (fx, set) => ({ userId: colleagueOf(fx, set) }) }),
  'POST /api/tasks/:id/comments': task({ state: rowsOf('task_comments', 'task_id', 'task'), body: () => ({ body: 'said-by-owner' }) }),
  'POST /api/tasks/:id/complete': task({
    state: together(taskRow, assignees),
    prepare: (fx, set) => assignment(fx, set, false),
  }),
  'PATCH /api/tasks/:id/completion-mode': task({
    state: taskRow,
    body: async (fx, set) => ({
      completionMode: await column(fx, 'SELECT completion_mode FROM tasks WHERE id = $1', [idOf(fx, set, 'task')]) === 'all' ? 'any' : 'all',
    }),
  }),
  'POST /api/tasks/:id/followers': task({ state: rowsOf('task_followers', 'task_id', 'task'), body: (fx, set) => ({ userId: colleagueOf(fx, set) }) }),
  'PATCH /api/tasks/:id/parent': task({
    state: taskRow,
    prepare: (fx, set) => spareTask(fx, 'parent', set),
    body: (fx, set) => ({ parentId: spare(fx, 'parent', set) }),
  }),
  'POST /api/tasks/:id/reopen': task({
    state: together(taskRow, assignees),
    prepare: (fx, set) => assignment(fx, set, true),
  }),
  // The twin deletes first and the task is put back, so the route has something left to delete as its own control.
  'OVERRIDE DELETE /api/tasks/:id': task({
    state: taskRow,
    rank: 1,
    restore: async fx => { await fx.db.query('UPDATE tasks SET deleted_at = NULL WHERE id = $1', [idOf(fx, 'a', 'task')]) },
  }),
  'DELETE /api/tasks/:id': task({ state: taskRow, rank: 2 }),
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
  'PATCH /api/task-lists/:id': list({ state: listRow, body: () => ({ name: 'renamed-by-owner' }) }),
  'POST /api/task-lists/:id/archive': list({ state: listRow, restore: fx => archived(fx, 'a', 'NULL') }),
  'POST /api/task-lists/:id/unarchive': list({ state: listRow, prepare: (fx, set) => archived(fx, set, 'now()') }),
  'POST /api/task-lists/:id/groups': list({ state: listGroups, body: () => ({ name: 'group-by-owner' }) }),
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
  }),
  'POST /api/task-lists/:id/items': list({
    state: rowsOf('task_list_items', 'list_id', 'taskList'),
    prepare: (fx, set) => spareTask(fx, 'item', set),
    body: (fx, set) => ({ taskId: spare(fx, 'item', set) }),
  }),
  'POST /api/task-lists/:id/members': list({ state: listMembers, body: (fx, set) => ({ userId: colleagueOf(fx, set), role: 'read' }) }),
  'POST /api/task-lists/:id/transfer-owner': list({
    state: listMembers,
    prepare: async (fx, set) => {
      await fx.db.query(`INSERT INTO task_list_members (list_id, user_id, role) VALUES ($1, $2, 'read') ON CONFLICT DO NOTHING`,
        [idOf(fx, set, 'taskList'), colleagueOf(fx, set)])
    },
    body: (fx, set) => ({ userId: colleagueOf(fx, set) }),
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
  }),
  [`PUT ${DIRECTORY}`]: directory({
    state: connectionRow,
    body: (fx, set) => {
      const { corpId, appKey } = bindingOf(fx, set)
      return { name: `${fx.objects[set].marker}-renamed-by-owner`, corpId, appKey }
    },
  }),
  [`PUT ${DIRECTORY}/approval-card-config`]: directory({ state: connectionRow, body: () => ({ publicAppUrl: 'https://s2a.example.test' }) }),
  [`POST ${DIRECTORY}/approval-card-config/secret/generate`]: directory({ state: connectionRow }),
  [`PUT ${DIRECTORY}/identity`]: directory({
    state: connectionRow,
    body: (fx, set) => {
      const { corpId, appKey, corpName, appName } = bindingOf(fx, set)
      return { corpId, appKey, corpName, appName: `${appName}-confirmed-again`, confirm: true, appCorpId: corpId, appCorpName: corpName }
    },
  }),
  [`POST ${DIRECTORY}/member-batch`]: directory({
    state: directoryAccounts,
    body: batchSelection,
    accepted: reply => reply.data?.data?.items?.[0]?.status === 'changed',
  }),
  [`POST ${DIRECTORY}/single-member-intake`]: directory({
    state: directoryAccounts,
    body: (fx, set) => ({ externalUserId: directoryMemberIds(fx.objects[set].marker).intake }),
    accepted: reply => reply.data?.data?.status === 'claimed',
  }),
  [`POST ${DIRECTORY}/sync`]: directory({ state: together(directoryAccounts, rowsOf('directory_sync_runs', 'integration_id', 'integration')) }),
  [`PUT ${DIRECTORY}/web-login`]: directory({
    state: rowsOf('directory_web_login', 'integration_id', 'integration'),
    body: () => ({ redirectUri: 'https://s2a.example.test/login/dingtalk/callback' }),
  }),
  // Disabling the connection ends every other write on it.
  [`POST ${DIRECTORY}/disable`]: directory({ state: connectionRow, body: () => ({ scope: 'integration' }), rank: 3 }),
}

export const SEALED_WRITES: Readonly<Record<string, SealedWrite>> = {
  ...DIRECTORY_WRITES,
  'PATCH /api/approval-template-groups/:id': {
    state: rowsOf('approval_template_groups', 'id', 'templateGroup'),
    refusal: 'GROUP_NOT_FOUND',
    owner: 'aMember',
    body: () => ({ name: 'renamed-by-owner' }),
  },
  ...TASK_WRITES,
  ...LIST_WRITES,
}
