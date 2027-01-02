/**
 * MO-H14: what a table is connected to outside the platform: the DingTalk groups its rules write to and the databases it
 * is filled from. Asked as sealed-writes.ts says; as in multitable-writes.ts, no refusal of a group is named. And the directory, whose
 * members are asked to confirm a link.
 */
import { randomUUID } from 'node:crypto'
import { ROBOT } from './fake-dingtalk'
import { once, orgOf, type MultitableRead } from './multitable-objects'
import { M, fresh, withAliases, write, type Own } from './multitable-writes'
import { creatorOf, deleted, idOf, made, type Row, type SealedWrite } from './sealed-writes'
import { rowsOf } from './state'
import { inPlaceOf, type Seat } from './table-tool-writes'

// ── DingTalk groups ──────────────────────────────────────────────────────────────────────────────────

/** A group that is its creator's alone. */
const ownGroup: Own = async (fx, set) => {
  const { data } = await made(fx, creatorOf(set), `${M}/dingtalk-groups`, { name: fresh(`${fx.objects[set].marker}-group`), webhookUrl: ROBOT })
  return { dingtalkGroup: data.id }
}
const named = (rows: Row[], sent: any): boolean => rows.some(row => row.name === sent.name)

const group = (one: Partial<SealedWrite>): SealedWrite => write({
  objects: ownGroup, state: rowsOf('dingtalk_group_destinations', 'id', 'dingtalkGroup'),
  seat: inPlaceOf('dingtalk_group_destinations', 'created_by', 'dingtalkGroup'),
  ...one,
})

const GROUP_WRITES: Readonly<Record<string, SealedWrite>> = {
  [`POST ${M}/dingtalk-groups`]: write({
    state: rowsOf('dingtalk_group_destinations', 'sheet_id', 'sheet'),
    body: (_fx, _set, { ids }) => ({ name: fresh('added-by-owner'), webhookUrl: ROBOT, scope: 'sheet', sheetId: ids.sheet }),
    shows: named,
  }),
  [`PATCH ${M}/dingtalk-groups/:id`]: group({ body: () => ({ name: fresh('renamed-by-owner') }), shows: named }),
  [`DELETE ${M}/dingtalk-groups/:id`]: group({ shows: rows => rows.length === 0 }),
  [`POST ${M}/dingtalk-groups/:id/test-send`]: group({
    state: rowsOf('dingtalk_group_deliveries', 'destination_id', 'dingtalkGroup'),
    body: () => ({ subject: fresh('tried-by-owner') }),
    shows: (rows, sent) => rows.some(row => row.subject === sent.subject && row.success),
  }),
}

// ── Databases ────────────────────────────────────────────────────────────────────────────────────────

const SOURCES = '/api/data-sources'
/** The database this suite runs on: the one a source can reach without leaving the machine. */
const database = () => {
  const { hostname, port, pathname, username, password } = new URL(process.env.DATABASE_URL!)
  return {
    connection: { host: hostname, port: Number(port || 5432), database: pathname.slice(1) },
    credentials: { username: decodeURIComponent(username), password: decodeURIComponent(password) },
  }
}
const ownSource: Own = async (fx, set) => {
  const { data } = await made(fx, creatorOf(set), SOURCES, { id: `ds-${randomUUID()}`, name: fresh('spare'), type: 'postgres', ...database() })
  return { dataSource: data.id, table: 'orgs' }
}

/** The sources of the running server. Loaded when asked for, because the fixture starts it from modules of its own. */
const running = async () => (await import('../../../src/routes/data-sources')).getDataSourceManager()

/** A server that stops leaves its sources connected, and the database of the suite cannot go while they are. */
export const disconnectSources = async (): Promise<void> => (await running()).disconnectAll()

/** What lies in a source is its owner's alone to read, and who that is the running server keeps in memory. */
const owner: Seat = async (fx, actor, set, _body, { ids }) => {
  const scope = (await running()).getScope(ids.dataSource!, orgOf(fx, set))!
  const before = scope.ownerId
  scope.ownerId = fx.users[actor]
  return async () => { scope.ownerId = before }
}

const source = (one: Partial<SealedWrite>): SealedWrite =>
  write({ objects: ownSource, state: rowsOf('data_sources', 'id', 'dataSource'), seat: owner, refusal: 'NOT_FOUND', ...one })

const SOURCE_WRITES: Readonly<Record<string, SealedWrite>> = {
  [`PUT ${SOURCES}/:id/credentials`]: source({
    body: () => ({ credentials: { password: fresh('changed-by-owner') } }), answers: () => '"hasCredentials":true',
  }),
  [`POST ${SOURCES}/:id/connect`]: source({ answers: () => '"connected":true' }),
  [`POST ${SOURCES}/:id/disconnect`]: source({ answers: () => '"connected":false' }),
  [`POST ${SOURCES}/:id/query`]: source({ body: () => ({ sql: 'SELECT 6 * 7 AS product' }), answers: () => '"product":42' }),
  [`POST ${SOURCES}/:id/select`]: source({ body: (_fx, _set, { ids }) => ({ table: ids.table }), answers: () => '"org_id":"' }),
  [`DELETE ${SOURCES}/:id`]: source({ shows: deleted }),
}

// ── The directory ────────────────────────────────────────────────────────────────────────────────────

/** Somebody in the directory of the organization who is linked to nobody: every member may be asked to confirm that link. */
const unlinkedMember = once('unlinkedMember', async (fx, set) => {
  const integration = idOf(fx, set === 'b' ? 'b' : 'a', 'integration')
  const [name, id] = [fresh(`${fx.objects[set].marker}-member`), randomUUID()]
  await fx.db.query(`INSERT INTO directory_accounts (id, integration_id, corp_id, external_user_id, external_key, name, open_id, union_id)
    SELECT $2, id, corp_id, $3, $3, $3, $3, $3 FROM directory_integrations WHERE id = $1`, [integration, id, name])
  return { integration, directoryAccount: id }
})

export const CONNECTION_READS: Readonly<Record<string, MultitableRead>> = {
  'GET /api/auth/security-actions/target': { objects: unlinkedMember },
  [`GET ${M}/dingtalk-groups`]: { objects: once('group', ownGroup) },
  [`GET ${M}/dingtalk-groups/:id/deliveries`]: { objects: once('group', ownGroup) },
  // The health list shows ids only, and the server gave this one: it carries no marker.
  [`GET ${SOURCES}/health`]: { shows: (reply, { ids }) => reply.text.includes(ids.dataSource!) },
  [`GET ${SOURCES}/:id/schema`]: { objects: once('source', ownSource) },
  [`GET ${SOURCES}/:id/tables/:table`]: { objects: once('source', ownSource) },
}

export const CONNECTION_WRITES: Readonly<Record<string, SealedWrite>> = withAliases({ ...GROUP_WRITES, ...SOURCE_WRITES })
