/**
 * MX-16: tasks, task lists, the two kinds of task groups, task settings and the people pickers.
 *
 * Most of these rows are refused for more than one reason (no row role, no list membership, somebody else's personal
 * group). Before each refused request the case gives the caller every one of those, so that only the organization is
 * left to refuse. Rows that are the caller's own (personal groups, settings, the badge count) are reached across by a
 * person who has data of theirs in the other organization: the moved person for real, the others with rows planted as
 * such a move would leave them.
 */
import { randomUUID } from 'node:crypto'
import type { ActorKey, MultiOrgFixture, ObjectSet, OrgObjects } from '../../helpers/multi-org-fixture'
import { colleagueOf, creatorOf, made } from '../entry-points/sealed-writes'
import { rowsOf, together, type StateQuery } from '../entry-points/state'
import type { ObjectCases, ObjectRead, ObjectWrite } from './runner'

export const orgOf = (fx: MultiOrgFixture, set: ObjectSet): string => (set === 'b' ? fx.orgs.b : fx.orgs.a)
export const markerOf = (fx: MultiOrgFixture, set: ObjectSet): string => fx.objects[set].marker
/** Somebody of another organization than the set's, who is given data of their own in the set's one. */
export const strangerOf = (set: ObjectSet): ActorKey | undefined => (set === 'a' ? 'bMember' : set === 'b' ? 'aAdmin' : undefined)
const hex = (): string => randomUUID().replace(/-/g, '')

export async function send(fx: MultiOrgFixture, actor: ActorKey, method: string, route: string, body?: unknown): Promise<any> {
  const reply = await fx.call(actor, method, route, { body })
  if (reply.status < 200 || reply.status >= 300) throw new Error(`preparing: ${method} ${route} -> ${reply.status} ${reply.text.slice(0, 300)}`)
  return reply.data
}

// ── Objects, made by the set's creator through the server ───────────────────────────────────────────────

export const newTask = async (fx: MultiOrgFixture, set: ObjectSet, extra: Record<string, unknown> = {}): Promise<string> =>
  (await made(fx, creatorOf(set), '/api/tasks', { title: `${markerOf(fx, set)}-case-task`, ...extra })).id as string

export const newList = async (fx: MultiOrgFixture, set: ObjectSet): Promise<string> =>
  (await made(fx, creatorOf(set), '/api/task-lists', { name: `${markerOf(fx, set)}-case-list` })).id as string

export const newListGroup = async (fx: MultiOrgFixture, set: ObjectSet, list: string): Promise<string> =>
  (await made(fx, creatorOf(set), `/api/task-lists/${list}/groups`, { name: `${markerOf(fx, set)}-list-group` })).id as string

export const newGroup = async (fx: MultiOrgFixture, set: ObjectSet): Promise<string> =>
  (await made(fx, creatorOf(set), '/api/task-groups', { name: `${markerOf(fx, set)}-own-group` })).id as string

export const newComment = async (fx: MultiOrgFixture, set: ObjectSet, task: string): Promise<string> =>
  (await made(fx, creatorOf(set), `/api/tasks/${task}/comments`, { body: `${markerOf(fx, set)}-comment` })).id as string

export async function addItem(fx: MultiOrgFixture, set: ObjectSet, list: string): Promise<string> {
  const task = await newTask(fx, set)
  await made(fx, creatorOf(set), `/api/task-lists/${list}/items`, { taskId: task })
  return task
}

// ── What gives a caller everything but the organization ─────────────────────────────────────────────────

/** The creator of a task holds every ability on it. */
export async function asCreator(fx: MultiOrgFixture, actor: ActorKey, task: string): Promise<() => Promise<void>> {
  const before = (await fx.db.query('SELECT created_by FROM tasks WHERE id = $1', [task])).rows[0] as { created_by: string }
  await fx.db.query('UPDATE tasks SET created_by = $2 WHERE id = $1', [task, fx.users[actor]])
  return async () => { await fx.db.query('UPDATE tasks SET created_by = $2 WHERE id = $1', [task, before.created_by]) }
}

/** The owner of a list holds every action on it. One per list, so the real owner steps down for the request. */
export async function asListOwner(fx: MultiOrgFixture, actor: ActorKey, list: string): Promise<() => Promise<void>> {
  const user = fx.users[actor]
  const one = async (sql: string, params: unknown[]): Promise<string | undefined> =>
    Object.values((await fx.db.query(sql, params)).rows[0] ?? {})[0] as string | undefined
  const owner = await one(`SELECT user_id FROM task_list_members WHERE list_id = $1 AND role = 'owner'`, [list])
  if (owner === user) return async () => {}
  const held = await one('SELECT role FROM task_list_members WHERE list_id = $1 AND user_id = $2', [list, user])
  await fx.db.query(`UPDATE task_list_members SET role = 'edit' WHERE list_id = $1 AND role = 'owner'`, [list])
  await fx.db.query(`INSERT INTO task_list_members (list_id, user_id, role) VALUES ($1, $2, 'owner')
    ON CONFLICT (list_id, user_id) DO UPDATE SET role = 'owner'`, [list, user])
  return async () => {
    if (held === undefined) await fx.db.query('DELETE FROM task_list_members WHERE list_id = $1 AND user_id = $2', [list, user])
    else await fx.db.query('UPDATE task_list_members SET role = $3 WHERE list_id = $1 AND user_id = $2', [list, user, held])
    await fx.db.query(`UPDATE task_list_members SET role = 'owner' WHERE list_id = $1 AND user_id = $2`, [list, owner])
  }
}

/**
 * A personal group has one right: being its user. The caller becomes the user of the set creator's groups in the set's
 * organization, and their own groups elsewhere are put aside, so that the groups read across organizations would be
 * exactly these.
 */
export async function asGroupUser(fx: MultiOrgFixture, actor: ActorKey, set: ObjectSet): Promise<() => Promise<void>> {
  const org = orgOf(fx, set)
  const me = fx.users[actor]
  const owner = fx.users[creatorOf(set)]
  const parked = `parked-${hex()}`
  const ids = async (sql: string, params: unknown[]): Promise<string[]> =>
    ((await fx.db.query(sql, params)).rows as Array<{ id: string }>).map(row => row.id)
  const mine = await ids(`SELECT id FROM task_groups WHERE scope = 'user' AND user_id = $1 AND NOT (org_id = $2 AND $1 = $3)`,
    [me, org, owner])
  const theirs = await ids(`SELECT id FROM task_groups WHERE scope = 'user' AND org_id = $1 AND user_id = $2`, [org, owner])
  const give = async (groups: string[], user: string): Promise<void> => {
    await fx.db.query('UPDATE task_groups SET user_id = $2 WHERE id = ANY($1::text[])', [groups, user])
  }
  await give(mine, parked)
  await give(theirs, me)
  return async () => {
    await give(theirs, owner)
    await give(mine, me)
  }
}

async function asAssignee(fx: MultiOrgFixture, actor: ActorKey, task: string): Promise<() => Promise<void>> {
  const added = (await fx.db.query(`INSERT INTO task_assignees (task_id, user_id) VALUES ($1, $2)
    ON CONFLICT DO NOTHING RETURNING user_id`, [task, fx.users[actor]])).rows.length > 0
  return async () => {
    if (added) await fx.db.query('DELETE FROM task_assignees WHERE task_id = $1 AND user_id = $2', [task, fx.users[actor]])
  }
}

async function asFollower(fx: MultiOrgFixture, actor: ActorKey, task: string): Promise<() => Promise<void>> {
  const added = (await fx.db.query(`INSERT INTO task_followers (task_id, user_id) VALUES ($1, $2)
    ON CONFLICT DO NOTHING RETURNING user_id`, [task, fx.users[actor]])).rows.length > 0
  return async () => {
    if (added) await fx.db.query('DELETE FROM task_followers WHERE task_id = $1 AND user_id = $2', [task, fx.users[actor]])
  }
}

// ── Reads ───────────────────────────────────────────────────────────────────────────────────────────────

const fixed = (url: string): ObjectRead['url'] => () => ({ url, byId: false })
const showsText: ObjectRead['shows'] = (reply, objects) => reply.text.includes(objects.ids.shown!)

/** One IANA zone per organization: the answer that carries it was read from that organization's row. */
const zoneOf = (set: ObjectSet): string => (set === 'b' ? 'Asia/Tokyo' : 'Pacific/Auckland')

async function plantGroup(fx: MultiOrgFixture, set: ObjectSet, actor: ActorKey, name: string): Promise<string> {
  const id = `tgrp_${hex()}`
  await fx.db.query(`INSERT INTO task_groups (id, org_id, scope, user_id, name, position, is_default)
    VALUES ($1, $2, 'user', $3, $4, 0, false)`, [id, orgOf(fx, set), fx.users[actor], name])
  return id
}

const TASK_READS: Record<string, ObjectRead> = {
  'GET /api/task-groups': {
    objects: async (fx, set) => {
      const group = await newGroup(fx, set)
      const stranger = strangerOf(set)
      if (stranger) await plantGroup(fx, set, stranger, `${markerOf(fx, set)}-left-behind`)
      return { group }
    },
  },
  'GET /api/task-groups/items': {
    objects: async (fx, set) => {
      const creator = creatorOf(set)
      const task = await newTask(fx, set, { assignees: [fx.users[creator]] })
      await send(fx, creator, 'PUT', `/api/task-groups/items/${task}`, { groupId: await newGroup(fx, set), position: 0 })
      const stranger = strangerOf(set)
      if (stranger) {
        await asAssignee(fx, stranger, task)
        const group = await plantGroup(fx, set, stranger, 'planted-placements')
        await fx.db.query('INSERT INTO task_group_items (group_id, task_id, org_id, position) VALUES ($1, $2, $3, 0)',
          [group, task, orgOf(fx, set)])
      }
      return { shown: task }
    },
    shows: showsText,
  },
  'GET /api/task-settings': {
    objects: async (fx, set) => {
      await send(fx, creatorOf(set), 'PATCH', '/api/task-settings', { timeZone: zoneOf(set) })
      const stranger = strangerOf(set)
      if (stranger) {
        await fx.db.query(`INSERT INTO task_user_settings (user_id, org_id, time_zone) VALUES ($1, $2, $3)
          ON CONFLICT (user_id, org_id) DO UPDATE SET time_zone = $3`, [fx.users[stranger], orgOf(fx, set), zoneOf(set)])
      }
      return { shown: `"timeZone":"${zoneOf(set)}"` }
    },
    shows: showsText,
  },
  // The one object of this route is the organization the session is in.
  'GET /api/tasks/context': {
    url: fixed('/api/tasks/context'),
    objects: async (fx, set) => ({ shown: `"orgId":"${orgOf(fx, set)}"` }),
    shows: showsText,
  },
  'GET /api/tasks/pending-count': {
    url: fixed('/api/tasks/pending-count'),
    objects: async (fx, set) => {
      const task = await newTask(fx, set, { dueDate: '2020-01-02', timeZone: zoneOf(set), assignees: [fx.users[creatorOf(set)]] })
      const stranger = strangerOf(set)
      // Runs before the stranger's own set is prepared: whatever they count here is the other organization's.
      if (stranger) await asAssignee(fx, stranger, task)
      return { task }
    },
    shows: reply => Number(reply.data?.count) > 0,
  },
  'GET /api/tasks/people': {
    url: (_fx, _set, objects) => ({ url: `/api/tasks/people?ids=${objects.ids.person}`, byId: false }),
    objects: async (fx, set) => ({ person: colleagueOf(fx, set) }),
    shows: (reply, objects) => (reply.data?.items ?? []).some((item: { id: string }) => item.id === objects.ids.person),
  },
}

// ── Writes on the caller's own rows, and creations that name no object ──────────────────────────────────

const orgOnly = async (fx: MultiOrgFixture, set: ObjectSet): Promise<Record<string, string>> => ({ orgRow: orgOf(fx, set) })
const userGroups: StateQuery = objects =>
  [[`SELECT to_jsonb(t) AS row FROM task_groups t WHERE t.org_id = $1 AND t.scope = 'user'`, objects.ids.orgRow]]
const settingsRows: StateQuery = objects =>
  [['SELECT to_jsonb(t) AS row FROM task_user_settings t WHERE t.org_id = $1', objects.ids.orgRow]]
const listsOfOrg: StateQuery = objects => [['SELECT to_jsonb(t) AS row FROM task_lists t WHERE t.org_id = $1', objects.ids.orgRow]]

const OWN_WRITES: Record<string, ObjectWrite> = {
  'PATCH /api/task-settings': {
    names: 'nothing',
    owner: 'aMember',
    objects: async (fx, set) => {
      await send(fx, creatorOf(set), 'PATCH', '/api/task-settings', { badgeScope: 'overdue_or_today' })
      const stranger = strangerOf(set)
      if (stranger) {
        await fx.db.query(`INSERT INTO task_user_settings (user_id, org_id, badge_scope) VALUES ($1, $2, 'overdue_or_today')
          ON CONFLICT (user_id, org_id) DO UPDATE SET badge_scope = 'overdue_or_today'`, [fx.users[stranger], orgOf(fx, set)])
      }
      return orgOnly(fx, set)
    },
    state: settingsRows,
    body: () => ({ badgeScope: 'off' }),
    shows: (rows, sent, fx) => rows.some(row => row.user_id === fx.users.aMember && row.badge_scope === sent.badgeScope),
  },
  'POST /api/task-lists': {
    names: 'nothing',
    owner: 'aMember',
    objects: orgOnly,
    state: listsOfOrg,
    body: (fx, set, _objects, actor) => ({ name: `${markerOf(fx, set)}-made-by-${actor}` }),
    shows: (rows, sent) => rows.some(row => row.name === sent.name),
  },
  'POST /api/task-groups': {
    names: 'nothing',
    owner: 'aMember',
    objects: orgOnly,
    state: userGroups,
    body: (fx, set, _objects, actor) => ({ name: `${markerOf(fx, set)}-made-by-${actor}` }),
    shows: (rows, sent) => rows.some(row => row.name === sent.name),
  },
}

// ── Writes on personal groups ───────────────────────────────────────────────────────────────────────────

const ownGroup = async (fx: MultiOrgFixture, set: ObjectSet): Promise<Record<string, string>> =>
  ({ group: await newGroup(fx, set), orgRow: orgOf(fx, set) })

const onGroup = (write: Pick<ObjectWrite, 'shows'> & Partial<ObjectWrite>): ObjectWrite => ({
  refusal: 'NOT_FOUND',
  owner: 'aMember',
  objects: ownGroup,
  url: (_fx, _set, objects) => ({ url: `/api/task-groups/${objects.ids.group}`, byId: true }),
  state: userGroups,
  seat: (fx, actor, set) => asGroupUser(fx, actor, set),
  ...write,
})

const groupGone = onGroup({ shows: (rows, _sent, _fx, objects) => !rows.some(row => row.id === objects.ids.group) })

const groupsInOrder = async (fx: MultiOrgFixture, set: ObjectSet): Promise<string[]> =>
  ((await fx.db.query(`SELECT id FROM task_groups WHERE scope = 'user' AND org_id = $1 AND user_id = $2
    ORDER BY position, id COLLATE "C"`, [orgOf(fx, set), fx.users[creatorOf(set)]])).rows as Array<{ id: string }>).map(row => row.id)

const GROUP_WRITES: Record<string, ObjectWrite> = {
  'PATCH /api/task-groups/:groupId': onGroup({
    body: () => ({ name: 'renamed-by-owner' }),
    shows: (rows, sent, _fx, objects) => rows.some(row => row.id === objects.ids.group && row.name === sent.name),
  }),
  'DELETE /api/task-groups/:groupId': { ...groupGone, rank: 2 },
  'OVERRIDE DELETE /api/task-groups/:groupId': { ...groupGone, rank: 2 },
  'PUT /api/task-groups/order': {
    owner: 'aMember',
    objects: ownGroup,
    url: () => ({ url: '/api/task-groups/order', byId: false }),
    state: userGroups,
    seat: (fx, actor, set) => asGroupUser(fx, actor, set),
    // The order as it stands when asked: other cases add and remove groups of the same person.
    body: async (fx, set) => {
      const ids = await groupsInOrder(fx, set)
      return { expectedOrder: ids, order: [...ids].reverse() }
    },
    // Somebody else's ids and nobody's are both "not the groups you have". The body is a closed list of two keys, so an
    // organization named in it is refused as a bad body instead (and the naming in headers and query is still judged).
    refusedAs: reply => (reply.status === 409 && reply.data?.error?.code === 'GROUP_ORDER_CONFLICT')
      || (reply.status === 422 && reply.data?.error?.code === 'INVALID_GROUP_ORDER'),
    shows: (rows, sent, fx) => rows.filter(row => row.user_id === fx.users.aMember)
      .sort((x, y) => x.position - y.position).map(row => row.id).join() === sent.order.join(),
    rank: 1,
  },
  'PUT /api/task-groups/items/:taskId': {
    refusal: 'NOT_FOUND',
    owner: 'aMember',
    objects: async (fx, set) => ({
      task: await newTask(fx, set, { assignees: [fx.users[creatorOf(set)]] }),
      group: await newGroup(fx, set),
    }),
    url: (_fx, _set, objects) => ({ url: `/api/task-groups/items/${objects.ids.task}`, byId: true }),
    state: rowsOf('task_group_items', 'task_id', 'task'),
    seat: async (fx, actor, set, _body, objects) => {
      const groups = await asGroupUser(fx, actor, set)
      const assignment = await asAssignee(fx, actor, objects.ids.task!)
      return async () => {
        await assignment()
        await groups()
      }
    },
    body: (_fx, _set, objects) => ({ groupId: objects.ids.group, position: 0 }),
    shows: (rows, sent) => rows.some(row => row.group_id === sent.groupId),
  },
}

// ── Writes on a task list ───────────────────────────────────────────────────────────────────────────────

const onList = (write: Pick<ObjectWrite, 'state' | 'shows' | 'objects' | 'url'> & Partial<ObjectWrite>): ObjectWrite => ({
  refusal: 'NOT_FOUND',
  owner: 'aMember',
  seat: (fx, actor, _set, _body, objects) => asListOwner(fx, actor, objects.ids.taskList!),
  ...write,
})

const groupUrl: ObjectWrite['url'] = (_fx, _set, objects) =>
  ({ url: `/api/task-lists/${objects.ids.taskList}/groups/${objects.ids.group}`, byId: true })
const listWithGroup = async (fx: MultiOrgFixture, set: ObjectSet): Promise<Record<string, string>> => {
  const taskList = await newList(fx, set)
  return { taskList, group: await newListGroup(fx, set, taskList) }
}
const listGroups = rowsOf('task_groups', 'list_id', 'taskList')

const memberUrl: ObjectWrite['url'] = (_fx, _set, objects) =>
  ({ url: `/api/task-lists/${objects.ids.taskList}/members/${objects.ids.member}`, byId: true })
const listWithMember = async (fx: MultiOrgFixture, set: ObjectSet): Promise<Record<string, string>> => {
  const taskList = await newList(fx, set)
  const member = colleagueOf(fx, set)
  await made(fx, creatorOf(set), `/api/task-lists/${taskList}/members`, { userId: member, role: 'read' })
  return { taskList, member }
}
const listMembers = rowsOf('task_list_members', 'list_id', 'taskList')

const listWithItem = async (fx: MultiOrgFixture, set: ObjectSet): Promise<Record<string, string>> => {
  const taskList = await newList(fx, set)
  return { taskList, item: await addItem(fx, set, taskList) }
}

const listGroupGone = onList({
  objects: listWithGroup, url: groupUrl, state: listGroups,
  shows: (rows, _sent, _fx, objects) => !rows.some(row => row.id === objects.ids.group),
})
const memberGone = onList({
  objects: listWithMember, url: memberUrl, state: listMembers,
  shows: (rows, _sent, _fx, objects) => !rows.some(row => row.user_id === objects.ids.member),
})
const itemGone = onList({
  objects: listWithItem,
  url: (_fx, _set, objects) => ({ url: `/api/task-lists/${objects.ids.taskList}/items/${objects.ids.item}`, byId: true }),
  state: rowsOf('task_list_items', 'list_id', 'taskList'),
  shows: (rows, _sent, _fx, objects) => !rows.some(row => row.task_id === objects.ids.item),
})

const LIST_WRITES: Record<string, ObjectWrite> = {
  'PATCH /api/task-lists/:id/groups/:groupId': onList({
    objects: listWithGroup, url: groupUrl, state: listGroups,
    body: () => ({ name: 'renamed-by-owner' }),
    shows: (rows, sent, _fx, objects) => rows.some(row => row.id === objects.ids.group && row.name === sent.name),
  }),
  'DELETE /api/task-lists/:id/groups/:groupId': listGroupGone,
  'OVERRIDE DELETE /api/task-lists/:id/groups/:groupId': listGroupGone,
  'PATCH /api/task-lists/:id/members/:userId': onList({
    objects: listWithMember, url: memberUrl, state: listMembers,
    body: () => ({ role: 'edit' }),
    shows: (rows, sent, _fx, objects) => rows.some(row => row.user_id === objects.ids.member && row.role === sent.role),
  }),
  'DELETE /api/task-lists/:id/members/:userId': memberGone,
  'OVERRIDE DELETE /api/task-lists/:id/members/:userId': memberGone,
  'DELETE /api/task-lists/:id/items/:taskId': itemGone,
  'OVERRIDE DELETE /api/task-lists/:id/items/:taskId': itemGone,
  'PUT /api/task-lists/:id/group-items/:taskId': onList({
    objects: async (fx, set) => {
      const own = await listWithItem(fx, set)
      return { ...own, group: await newListGroup(fx, set, own.taskList!) }
    },
    url: (_fx, _set, objects) => ({ url: `/api/task-lists/${objects.ids.taskList}/group-items/${objects.ids.item}`, byId: true }),
    state: objects => [[`SELECT to_jsonb(t) AS row FROM task_group_items t JOIN task_groups g ON g.id = t.group_id
      WHERE g.list_id = $1`, objects.ids.taskList]],
    body: (_fx, _set, objects) => ({ groupId: objects.ids.group, position: 0 }),
    shows: (rows, sent) => rows.some(row => row.group_id === sent.groupId),
  }),
}

// ── Writes on a task ────────────────────────────────────────────────────────────────────────────────────

const onTask = (write: Pick<ObjectWrite, 'state' | 'shows' | 'objects' | 'url'> & Partial<ObjectWrite>): ObjectWrite => ({
  refusal: 'NOT_FOUND',
  owner: 'aMember',
  seat: (fx, actor, _set, _body, objects) => asCreator(fx, actor, objects.ids.task!),
  ...write,
})

const assignees = rowsOf('task_assignees', 'task_id', 'task')
const followers = rowsOf('task_followers', 'task_id', 'task')
const comments = rowsOf('task_comments', 'task_id', 'task')
const taskUrl = (objects: OrgObjects, rest: string): { url: string; byId: boolean } =>
  ({ url: `/api/tasks/${objects.ids.task}${rest}`, byId: true })

const withAssignee = async (fx: MultiOrgFixture, set: ObjectSet): Promise<Record<string, string>> => {
  const person = colleagueOf(fx, set)
  return { task: await newTask(fx, set, { assignees: [person] }), person }
}
const withFollower = async (fx: MultiOrgFixture, set: ObjectSet): Promise<Record<string, string>> => {
  const person = colleagueOf(fx, set)
  const task = await newTask(fx, set)
  await made(fx, creatorOf(set), `/api/tasks/${task}/followers`, { userId: person })
  return { task, person }
}
const withComment = async (fx: MultiOrgFixture, set: ObjectSet): Promise<Record<string, string>> => {
  const task = await newTask(fx, set)
  return { task, comment: await newComment(fx, set, task) }
}

/** A comment is changed by its author only: the caller is made that, and the task's creator. */
const asAuthor: ObjectWrite['seat'] = async (fx, actor, _set, _body, objects) => {
  const creator = await asCreator(fx, actor, objects.ids.task!)
  const before = (await fx.db.query('SELECT author_id FROM task_comments WHERE id = $1', [objects.ids.comment]))
    .rows[0] as { author_id: string }
  const author = async (user: string): Promise<void> => {
    await fx.db.query('UPDATE task_comments SET author_id = $2 WHERE id = $1', [objects.ids.comment, user])
  }
  await author(fx.users[actor])
  return async () => {
    await author(before.author_id)
    await creator()
  }
}

const assigneeGone = onTask({
  objects: withAssignee,
  url: (_fx, _set, objects) => taskUrl(objects, `/assignees/${objects.ids.person}`),
  state: assignees,
  shows: (rows, _sent, _fx, objects) => !rows.some(row => row.user_id === objects.ids.person),
})
const followerGone = onTask({
  objects: withFollower,
  url: (_fx, _set, objects) => taskUrl(objects, `/followers/${objects.ids.person}`),
  state: followers,
  shows: (rows, _sent, _fx, objects) => !rows.some(row => row.user_id === objects.ids.person),
})
const commentGone = onTask({
  objects: withComment,
  url: (_fx, _set, objects) => taskUrl(objects, `/comments/${objects.ids.comment}`),
  state: comments,
  seat: asAuthor,
  shows: rows => rows.length === 1 && rows[0]!.deleted_at !== null,
})

/** The three switches under which a nudge writes anything. Read on each request; the worker stays unstarted. */
const NUDGE_SWITCHES = [
  'TASKS_SCHEDULER_ENABLED', 'TASKS_NOTIFICATION_DELIVERY_WORKER_ENABLED', 'TASKS_NOTIFICATION_DINGTALK_WORK_NOTIFICATION_ENABLED',
] as const

const TASK_WRITES: Record<string, ObjectWrite> = {
  'DELETE /api/tasks/:id/assignees/:userId': assigneeGone,
  'OVERRIDE DELETE /api/tasks/:id/assignees/:userId': assigneeGone,
  'POST /api/tasks/:id/assignees/:userId/replacement': onTask({
    objects: withAssignee,
    url: (_fx, _set, objects) => taskUrl(objects, `/assignees/${objects.ids.person}/replacement`),
    state: assignees,
    // The caller takes the part over themselves, which asks nothing about their membership: only the task is judged.
    body: (fx, _set, _objects, actor) => ({ userId: fx.users[actor] }),
    shows: (rows, sent, _fx, objects) => rows.some(row => row.user_id === sent.userId)
      && !rows.some(row => row.user_id === objects.ids.person),
  }),
  'DELETE /api/tasks/:id/followers/:userId': followerGone,
  'OVERRIDE DELETE /api/tasks/:id/followers/:userId': followerGone,
  'POST /api/tasks/:id/leave': onTask({
    objects: async (fx, set) => {
      const task = await newTask(fx, set)
      await made(fx, creatorOf(set), `/api/tasks/${task}/followers`, { userId: fx.users[creatorOf(set)] })
      return { task }
    },
    url: (_fx, _set, objects) => taskUrl(objects, '/leave'),
    state: followers,
    // Leaving is a follower's action.
    seat: (fx, actor, _set, _body, objects) => asFollower(fx, actor, objects.ids.task!),
    shows: (rows, _sent, fx) => !rows.some(row => row.user_id === fx.users.aMember),
  }),
  'PATCH /api/tasks/:id/comments/:commentId': onTask({
    objects: withComment,
    url: (_fx, _set, objects) => taskUrl(objects, `/comments/${objects.ids.comment}`),
    state: comments,
    seat: asAuthor,
    body: () => ({ body: 'edited-by-owner' }),
    shows: (rows, sent) => rows.some(row => row.body === sent.body),
  }),
  'DELETE /api/tasks/:id/comments/:commentId': commentGone,
  'OVERRIDE DELETE /api/tasks/:id/comments/:commentId': commentGone,
  'POST /api/tasks/:id/nudge': onTask({
    objects: withAssignee,
    url: (_fx, _set, objects) => taskUrl(objects, '/nudge'),
    state: rowsOf('task_notification_deliveries', 'source_id', 'task'),
    body: () => {
      for (const name of NUDGE_SWITCHES) process.env[name] = 'true'
      return {}
    },
    restore: async () => { for (const name of NUDGE_SWITCHES) delete process.env[name] },
    shows: rows => rows.length > 0,
    accepted: reply => reply.data?.notified === 1,
  }),
  // The one object a creation can name is the list to put the task in.
  'POST /api/tasks': {
    refusal: 'NOT_FOUND',
    owner: 'aMember',
    objects: async (fx, set) => ({ taskList: await newList(fx, set), title: `${markerOf(fx, set)}-made-by-post` }),
    url: () => ({ url: '/api/tasks', byId: false }),
    // No task of this title anywhere, and nothing added to the list.
    state: together(rowsOf('task_list_items', 'list_id', 'taskList'),
      objects => [['SELECT to_jsonb(t) AS row FROM tasks t WHERE t.title = $1', objects.ids.title]]),
    seat: (fx, actor, _set, _body, objects) => asListOwner(fx, actor, objects.ids.taskList!),
    body: (_fx, _set, objects) => ({ title: objects.ids.title, listId: objects.ids.taskList }),
    shows: (rows, sent) => rows.some(row => row.title === sent.title),
  },
}

export const TASK_CASES: ObjectCases = {
  reads: TASK_READS,
  writes: { ...OWN_WRITES, ...GROUP_WRITES, ...LIST_WRITES, ...TASK_WRITES },
}
