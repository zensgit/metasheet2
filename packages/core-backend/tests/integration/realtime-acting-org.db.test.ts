import * as decoding from 'lib0/decoding'
import * as encoding from 'lib0/encoding'
import { Pool } from 'pg'
import type { Socket } from 'socket.io-client'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import * as sync from 'y-protocols/sync'
import * as Y from 'yjs'
import type { ICollabService } from '../../src/di/identifiers'
import type { MetaSheetServer } from '../../src/index'
import type { CollabService } from '../../src/services/CollabService'
import { buildCommentRecordRoom, buildCommentSheetRoom } from '../../src/services/commentRooms'
import { createMigratedScratchDatabase, type MigratedScratchDatabase } from '../helpers/migrated-scratch-database'
import { allow, collect, connectClient, once, settle, until } from '../helpers/realtime-protection-harness'
import { realtimeCase } from '../org-isolation/entry-points/probes'

const mode = vi.hoisted(() => ({ strict: true }))
vi.mock('../../src/org/multi-org-mode', async (load) => ({
  ...await load<typeof import('../../src/org/multi-org-mode')>(),
  isMultiOrgStrict: () => mode.strict,
}))

const databaseUrl = process.env.DATABASE_URL
if (!databaseUrl && process.env.EXPECT_DB === '1') throw new Error('Realtime organization tests require DATABASE_URL')
const suite = process.env.EXPECT_DB === '1' ? describe : describe.skip
const actors = { memberA: 'default', adminA: 'default', memberB: 'other', peerB: 'other', 'gantt:viewer': 'default' }
type Actor = keyof typeof actors
type Session = Actor | 'adminOther'

suite('realtime acting organization', () => {
  let scratch: MigratedScratchDatabase
  let db: Pool
  let server: MetaSheetServer
  let url: string
  let collab: ICollabService
  let bus: typeof import('../../src/integration/events/event-bus').eventBus
  const tokens = new Map<Session | 'unbound', string>()
  const clients: Socket[] = []
  const pluginUsers: string[] = []

  beforeAll(async () => {
    scratch = await createMigratedScratchDatabase(databaseUrl!, 'realtime')
    for (const [key, value] of Object.entries({
      DATABASE_URL: scratch.url, RBAC_BYPASS: 'false', RBAC_TOKEN_TRUST: 'false', MULTI_ORG_ENABLED: 'true',
      SKIP_PLUGINS: 'true', DISABLE_EVENT_BUS: 'true', EXTERNAL_LOGIN_REALTIME_REVALIDATION_ENABLED: 'true',
      DINGTALK_INTEGRATION_SCOPED_CREDENTIALS_ENABLED: 'true',
      ENABLE_YJS_COLLAB: 'true', YJS_STORE_POOL_MAX: '4', YJS_STORE_STATEMENT_TIMEOUT_MS: '20000',
      YJS_STORE_LOCK_TIMEOUT_MS: '10000', YJS_HEARTBEAT_INTERVAL_MS: '3000', YJS_HOLDER_EXPIRY_MS: '600000',
      YJS_HEARTBEAT_STATEMENT_TIMEOUT_MS: '2000',
    })) vi.stubEnv(key, value)
    vi.resetModules()
    const { MetaSheetServer } = await import('../../src/index')
    const { ICollabService } = await import('../../src/di/identifiers')
    const { authService } = await import('../../src/auth/AuthService')
    bus = (await import('../../src/integration/events/event-bus')).eventBus
    db = new Pool({ connectionString: scratch.url })
    await db.query(`INSERT INTO orgs (org_id, origin, created_by) VALUES ('other', 'backfill', 'test');
      INSERT INTO meta_bases (id, name, org_id) VALUES ('ba', 'A', 'default'), ('bb', 'B', 'other');
      INSERT INTO meta_sheets (id, name, base_id) VALUES ('sa', 'A', 'ba'), ('sb', 'B', 'bb');
      INSERT INTO meta_fields (id, sheet_id, name, type) VALUES ('fa', 'sa', 'A', 'string'), ('fb', 'sb', 'B', 'string');
      INSERT INTO meta_records (id, sheet_id, data, version) VALUES ('ra', 'sa', '{"fa":"first"}', 1), ('rb', 'sb', '{"fb":"second"}', 1);
      INSERT INTO roles (id, name) VALUES ('admin', 'Admin') ON CONFLICT DO NOTHING`)
    for (const id of Object.keys(actors) as Actor[]) {
      const role = id === 'adminA' ? 'admin' : 'user'
      const permissions = ['multitable:read', 'multitable:write']
      const email = `${id}@synthetic.invalid`
      await db.query(`INSERT INTO users (id, username, email, name, password_hash, role, permissions, is_active, activation_status)
        VALUES ($1, $1, $2, $1, 'x', $3, $4::jsonb, true, 'activated')`, [id, email, role, JSON.stringify(permissions)])
      await db.query('INSERT INTO user_orgs (user_id, org_id, is_active) VALUES ($1, $2, true)', [id, actors[id]])
      if (role === 'admin') await db.query("INSERT INTO user_roles (user_id, role_id) VALUES ($1, 'admin')", [id])
      const user = { id, name: id, role, email, permissions, created_at: new Date(), updated_at: new Date() }
      tokens.set(id, authService.createToken({ ...user, tenantId: actors[id] }))
      if (id === 'adminA') tokens.set('adminOther', authService.createToken({ ...user, tenantId: 'other' }))
      if (id === 'memberB') tokens.set('unbound', authService.createToken(user))
    }
    await db.query(`INSERT INTO approval_instances (id, status, org_id) VALUES ('ia', 'pending', 'default'), ('ib', 'pending', 'other');
      INSERT INTO approval_assignments (instance_id, assignment_type, assignee_id, is_active)
      VALUES ('ia', 'user', 'adminA', true), ('ib', 'user', 'adminA', true)`)
    server = new MetaSheetServer({ port: 0, host: '127.0.0.1', manageProcessSignals: false })
    await server.start()
    const address = server.getAddress()
    if (!address || typeof address === 'string') throw new Error('Server did not listen on a port')
    url = `http://127.0.0.1:${address.port}`
    collab = server['injector'].get(ICollabService)
    collab.onConnection(socket => pluginUsers.push(socket.data.trustedUserId))
  }, 300_000)

  afterEach(async () => {
    for (const socket of clients.splice(0)) socket.close()
    mode.strict = true
    await db.query("DELETE FROM user_orgs WHERE user_id = 'adminA' AND org_id = 'other'")
    await db.query('DELETE FROM approval_reads')
    await db.query("UPDATE user_orgs SET is_active = true WHERE user_id = 'adminA' AND NOT is_active")
    await db.query("UPDATE user_orgs SET is_active = true WHERE user_id = 'memberB' AND NOT is_active")
    await db.query("UPDATE orgs SET status = 'active' WHERE org_id = 'other' AND status = 'suspended'")
    await db.query("UPDATE meta_sheets SET base_id = 'bb' WHERE id = 'sb' AND base_id IS DISTINCT FROM 'bb'")
  })

  afterAll(async () => {
    try {
      await server?.stop()
      const { poolManager } = await import('../../src/integration/db/connection-pool')
      // Server shutdown closes the main pool. The two dedicated document pools also use the scratch database.
      for (const name of ['yjs-store', 'yjs-heartbeat']) {
        const dedicated = poolManager.get(name)
        if (dedicated === poolManager.get()) continue
        dedicated.stopMetricsCollection()
        await dedicated.getInternalPool().end()
      }
    } finally {
      await db?.end()
      await scratch?.drop()
      vi.unstubAllEnvs()
    }
  }, 60_000)

  function open(actor: Session | 'unbound', namespace = '') {
    const socket = connectClient(url + namespace, tokens.get(actor), { query: { tenantId: 'default' } })
    clients.push(socket)
    return socket
  }

  async function connect(actor: Session, namespace = '') {
    const socket = open(actor, namespace)
    await once(socket, 'connect', 5000)
    return socket
  }

  async function inbox(actor: Session) {
    const socket = await connect(actor)
    socket.emit('join-comment-inbox')
    await once(socket, 'joined-comment-inbox')
    return socket
  }

  async function join(socket: Socket, sheetId: string) {
    const answer = collect(socket, 'joined')
    const denied = collect(socket, 'join-denied')
    socket.emit('join-sheet', sheetId)
    await until(() => answer.length + denied.length > 0)
    expect(answer).toEqual([{ sheetId }])
  }

  async function subscribe(actor: Actor, recordId: string) {
    const socket = await connect(actor, '/yjs')
    const errors = collect(socket, 'yjs:error')
    const messages = collect<{ data: number[] }>(socket, 'yjs:message')
    socket.emit('yjs:subscribe', { recordId, protocol: 1, generation: null })
    await until(() => messages.length + errors.length > 0)
    expect(errors).toEqual([])
    const doc = new Y.Doc()
    const encoder = encoding.createEncoder()
    encoding.writeVarUint(encoder, 0)
    sync.writeSyncStep1(encoder, doc)
    socket.emit('yjs:message', { recordId, data: Array.from(encoding.toUint8Array(encoder)) })
    await until(() => messages.length === 2)
    const decoder = decoding.createDecoder(new Uint8Array(messages[1].data))
    decoding.readVarUint(decoder)
    expect(sync.readSyncMessage(decoder, encoding.createEncoder(), doc, 'remote')).toBe(sync.messageYjsSyncStep2)
    return { socket, doc }
  }

  function edit({ socket, doc }: { socket: Socket; doc: Y.Doc }, recordId: string, fieldId: string, value: string) {
    const before = Y.encodeStateVector(doc)
    const field = doc.getMap('fields').get(fieldId) as Y.Text
    field.insert(field.length, value)
    socket.emit('yjs:update', { recordId, data: Array.from(Y.encodeStateAsUpdate(doc, before)) })
  }

  describe(realtimeCase('connections'), () => {
    it.each(['', '/yjs'])('refuses a verified token without an organization on "%s"', async namespace => {
      const socket = open('unbound', namespace)
      const connected = collect(socket, 'connect')
      const refused = collect(socket, 'connect_error')
      await until(() => connected.length + refused.length > 0)
      expect(connected).toEqual([])
      expect(refused).toMatchObject([{ data: { code: 'SESSION_NOT_CURRENT' } }])
    })

    it('admits a plugin connection and keeps user and inbox rooms personal', async () => {
      pluginUsers.length = 0
      const b = await connect('memberB')
      const a = await connect('memberA')
      b.emit('join-comment-inbox')
      await once(b, 'joined-comment-inbox')
      await until(() => pluginUsers.includes('memberB'))
      const received = collect(b, 'personal')
      const others = collect(a, 'personal')
      for (const room of ['memberB', 'auth-user:memberB', 'comments-inbox:memberB']) collab.broadcastTo(room, 'personal', room, 'other')
      await until(() => received.length === 3)
      expect(others).toEqual([])
      b.emit('leave-comment-inbox')
      await until(() => !collab.getCommentInboxSubscriberIds().includes('memberB'))
    })

    it.each(['suspension', 'departure'])('closes both channels on %s before the next delivery', async reason => {
      const b = await connect('memberB')
      await join(b, 'sb')
      const { socket } = await subscribe('memberB', 'rb')
      const pushes = collect(b, 'private')
      const messages = collect(socket, 'yjs:message')
      const ends = [b, socket].map(client => once(client, 'disconnect', 5000))
      if (reason === 'suspension') await db.query("UPDATE orgs SET status = 'suspended' WHERE org_id = 'other'")
      else await db.query("UPDATE user_orgs SET is_active = false WHERE user_id = 'memberB'")
      collab.broadcastTo('sheet:sb', 'private', {})
      collab.sendTo('memberB', 'private', {}, 'other')
      socket.emit('yjs:message', { recordId: 'rb', data: [0, 0, 1, 0] })
      await Promise.all(ends)
      expect(pushes).toEqual([])
      expect(messages).toEqual([])
    })
  })

  describe('personal room delivery', () => {
    it.each([true, false])('keeps queued mentions and inbox activity in their original organization (strict=%s)', async strict => {
      mode.strict = strict
      const { ICommentService } = await import('../../src/di/identifiers')
      const comments = server['injector'].get(ICommentService)
      const previous = await inbox('adminA')
      const queues = (collab as CollabService)['roomDeliveryQueues']
      const rooms = ['adminA', 'comments-inbox:adminA']
      let release!: () => void
      const blocked = new Promise<void>(resolve => { release = resolve })
      for (const room of rooms) queues.set(room, blocked)
      try {
        await comments.createComment({
          spreadsheetId: 'sa', rowId: 'ra', authorId: 'memberA', content: 'first', mentions: ['adminA'],
        })
        for (const room of rooms) {
          expect(queues.has(room)).toBe(true)
          expect(queues.get(room)).not.toBe(blocked)
        }
        previous.close()
        await db.query(`UPDATE user_orgs SET is_active = false WHERE user_id = 'adminA';
          INSERT INTO user_orgs (user_id, org_id, is_active) VALUES ('adminA', 'other', true)`)
        const current = await inbox('adminOther')
        const mentions = collect<{ comment: { content: string } }>(current, 'comment:mention')
        const activity = collect<{ spreadsheetId: string }>(current, 'comment:activity')
        await comments.createComment({
          spreadsheetId: 'sb', rowId: 'rb', authorId: 'peerB', content: 'second', mentions: ['adminA'],
        })
        release()
        await until(() => mentions.some(m => m.comment.content === 'second') && activity.some(m => m.spreadsheetId === 'sb'))
        expect.soft(mentions.map(m => m.comment.content)).toEqual(strict ? ['second'] : ['first', 'second'])
        expect(activity.map(m => m.spreadsheetId)).toEqual(strict ? ['sb'] : ['sa', 'sb'])
      } finally {
        release()
      }
    })

    it.each([true, false])('checks each live session and preserves each subscription and its order (strict=%s)', async strict => {
      mode.strict = strict
      await db.query("INSERT INTO user_orgs (user_id, org_id, is_active) VALUES ('adminA', 'other', true)")
      const a = await inbox('adminA')
      const b = await inbox('adminOther')
      for (const room of ['adminA', 'auth-user:adminA', 'comments-inbox:adminA']) {
        const left = collect(a, room)
        const right = collect(b, room)
        collab.broadcastTo(room, room, 'missing')
        collab.broadcastTo(room, room, 'foreign', 'unknown')
        collab.broadcastTo(room, room, 'B1', 'other')
        collab.broadcastTo(room, room, 'A1', 'default')
        collab.broadcastTo(room, room, 'B2', 'other')
        collab.broadcastTo(room, room, 'A2', 'default')
        await until(() => left.includes('A2') && right.includes('B2'))
        const all = ['missing', 'foreign', 'B1', 'A1', 'B2', 'A2']
        expect.soft(left).toEqual(strict ? ['A1', 'A2'] : all)
        expect.soft(right).toEqual(strict ? ['B1', 'B2'] : all)
      }
    })

    it.each([true, false])('checks plugin pushes to a registered room that is also a user id (strict=%s)', async strict => {
      mode.strict = strict
      const room = 'gantt:viewer'
      const viewer = await connect(room)
      const plugin = server['createCoreAPI']().websocket
      const received = collect(viewer, 'plugin:update')
      plugin.sendTo(room, 'plugin:update', { organizationId: 'default' })
      plugin.broadcastTo(room, 'plugin:update', 'foreign', 'other')
      plugin.sendTo(room, 'plugin:update', 'own', 'default')
      plugin.broadcastTo(room, 'plugin:update', 'last', 'default')
      await until(() => received.includes('last'))
      expect(received).toEqual(strict ? ['own', 'last'] : [{ organizationId: 'default' }, 'foreign', 'own', 'last'])
    })

    it('keeps approval mentions, both count snapshots and task refreshes in the event organization', async () => {
      const { notifyApprovalCommentMentions } = await import('../../src/services/approval-comment-service')
      const { publishApprovalCountsForUsers } = await import('../../src/routes/approvals')
      const { taskCountsSignal } = await import('../../src/services/task-counts-realtime')
      await db.query("INSERT INTO user_orgs (user_id, org_id, is_active) VALUES ('adminA', 'other', true)")
      const events = ['approval-comment:mention', 'approval:counts-updated', 'todo:counts-updated', 'tasks:counts-updated']
      const a = await connect('adminA')
      const b = await connect('adminOther')
      const refused = events.map(event => collect(a, event))
      const received = events.map(event => collect(b, event))
      await notifyApprovalCommentMentions({ instanceId: 'ib', commentId: 'cb', authorId: 'peerB', mentions: ['adminA'] })
      await publishApprovalCountsForUsers({ injector: server['injector'] }, [{ userId: 'adminA', roles: [] }], 'remind', { instanceId: 'ib' })
      const signal = taskCountsSignal().forOrganization('other')
      signal.note({ before: ['adminA'], after: [] })
      signal.publish()
      await until(() => received.every(list => list.length > 0))
      await settle()
      expect.soft(refused).toEqual([[], [], [], []])
      expect(received).toMatchObject([
        [{ instanceId: 'ib', commentId: 'cb', authorId: 'peerB' }],
        [{ count: 1, unreadCount: 1, countsBySourceSystem: { all: { count: 1 } } }],
        [{ count: 1, sources: { approval: 'ok' } }],
        [{}],
      ])
    })

    it('reads all recipients of a count push together and tells each what their own read counts', async () => {
      const { publishApprovalCountsForUsers } = await import('../../src/routes/approvals')
      const { countApprovalPendingForViewer } = await import('../../src/services/approval-pending-query')
      const { loadApprovalUserRoleIds } = await import('../../src/services/approval-actor-roles')
      const pool = (await import('../../src/db/pg')).pool!
      const people = Array.from({ length: 12 }, (_, index) => `counted-${index}`)
      await db.query(`INSERT INTO users (id, username, email, name, password_hash, role, permissions, is_active, activation_status)
        SELECT id, id, id || '@synthetic.invalid', id, 'x', 'user', '[]', true, 'activated' FROM unnest($1::text[]) AS id`, [people])
      await db.query("INSERT INTO user_orgs (user_id, org_id, is_active) SELECT id, 'other', true FROM unnest($1::text[]) AS id", [people])
      await db.query(`INSERT INTO roles (id, name) VALUES ('counter', 'Counter');
        INSERT INTO user_roles (user_id, role_id) VALUES ('counted-0', 'counter'), ('counted-3', 'counter');
        INSERT INTO approval_instances (id, status, org_id, source_system) VALUES ('c-own', 'pending', 'other', 'platform'),
          ('c-plm', 'pending', 'other', 'plm'), ('c-role', 'pending', 'other', 'platform'), ('c-queue', 'pending', 'other', 'plm'),
          ('c-done', 'approved', 'other', 'platform'), ('c-foreign', 'pending', 'default', 'platform');
        INSERT INTO approval_assignments (instance_id, assignment_type, assignee_id) VALUES ('c-own', 'user', 'counted-0'),
          ('c-own', 'user', 'counted-1'), ('c-plm', 'user', 'counted-0'), ('c-role', 'role', 'counter'),
          ('c-queue', 'source_queue', 'counts:approve'), ('c-done', 'user', 'counted-0'), ('c-foreign', 'user', 'counted-0');
        INSERT INTO approval_reads (user_id, instance_id) VALUES ('counted-0', 'c-own')`)
      const broadcastTo = vi.fn()
      const permissionsOf = (userId: string) => (userId === 'counted-2' ? ['counts:approve'] : [])
      const push = async (userIds: string[]) => {
        const run = vi.spyOn(pool, 'query')
        try {
          await publishApprovalCountsForUsers({ injector: { get: () => ({ broadcastTo }) } as never },
            userIds.map(userId => ({ userId, permissions: permissionsOf(userId) })), 'remind', { instanceId: 'c-own' })
          return run.mock.calls.filter(call => JSON.stringify(call).includes('counted-')).length
        } finally {
          run.mockRestore()
        }
      }
      // The members among them, their roles, their counts.
      expect.soft(await push(people.slice(0, 1))).toBe(3)
      broadcastTo.mockClear()
      expect.soft(await push(people)).toBe(3)
      expect(broadcastTo).toHaveBeenCalledTimes(2 * people.length)
      const counts = new Map(broadcastTo.mock.calls.filter(call => call[1] === 'approval:counts-updated')
        .map(call => [call[0], call[2].countsBySourceSystem]))
      expect(counts.get('auth-user:counted-0')).toEqual({
        all: { count: 3, unreadCount: 2 }, platform: { count: 2, unreadCount: 1 }, plm: { count: 1, unreadCount: 1 },
      })
      for (const userId of people) {
        const viewer = {
          actorId: userId, roles: await loadApprovalUserRoleIds(userId), permissions: permissionsOf(userId), organizationId: 'other',
        }
        const [all, platform, plm] = await Promise.all(
          ([null, 'platform', 'plm'] as const).map(system => countApprovalPendingForViewer(pool, viewer, system)))
        expect(counts.get(`auth-user:${userId}`)).toEqual({ all, platform, plm })
        expect(broadcastTo).toHaveBeenCalledWith(`auth-user:${userId}`, 'todo:counts-updated',
          expect.objectContaining({ count: all.count, sources: { approval: 'ok' } }), 'other')
      }
    })

    it.each([true, false])('sends the counts after a request to the sessions of its organization (strict=%s)', async strict => {
      mode.strict = strict
      await db.query("INSERT INTO user_orgs (user_id, org_id, is_active) VALUES ('adminA', 'other', true)")
      const events = ['approval:counts-updated', 'todo:counts-updated']
      const [a, b] = (await Promise.all([connect('adminA'), connect('adminOther')]))
        .map(client => events.map(event => collect<{ reason: string; count: number }>(client, event)))
      for (const path of ['ib/mark-read', 'mark-all-read']) {
        const answer = await fetch(`${url}/api/approvals/${path}`, {
          method: 'POST', headers: { authorization: `Bearer ${tokens.get('adminOther')}` },
        })
        expect(answer.status).toBe(200)
      }
      await until(() => b.every(list => list.length === 2))
      await settle()
      const told = Array(2).fill(['mark-read', 'mark-all-read'].map(reason => ({ reason, count: strict ? 1 : 2 })))
      expect.soft(a).toMatchObject(strict ? [[], []] : told)
      expect(b).toMatchObject(told)
    })
  })

  describe(realtimeCase('rooms'), () => {
    it.each([
      ['memberB', 'memberA', 'sa', 'ra'],
      ['adminA', 'memberB', 'sb', 'rb'],
    ] as const)('refuses %s on foreign sheet and comment rooms and delivers only to %s', async (outsider, owner, spreadsheetId, rowId) => {
      const other = await connect(outsider)
      const own = await connect(owner)
      const events = ['sheet:op', 'sheet:presence', 'comment:record', 'comment:sheet']
      const refused = events.map(event => collect(other, event))
      const received = events.map(event => collect(own, event))
      const recordRoom = buildCommentRecordRoom({ spreadsheetId, rowId })
      const sheetRoom = buildCommentSheetRoom({ spreadsheetId })
      const joins = collect(other, 'join-denied')
      const comments = collect(other, 'comment-join-denied')
      for (const client of [other, own]) {
        client.emit('join-sheet', spreadsheetId)
        client.emit('join-comment-record', { spreadsheetId, rowId, tenantId: actors[owner] })
        client.emit('join-comment-sheet', { spreadsheetId, tenantId: actors[owner] })
      }
      await until(() => joins.length === 1 && comments.length === 2)
      expect(joins).toEqual([{ sheetId: spreadsheetId, reason: 'forbidden' }])
      expect(comments).toEqual(Array(2).fill({ scope: spreadsheetId, reason: 'forbidden' }))
      await until(async () => received[1].length > 0 && (await collab.getRoomMembers(recordRoom)).includes(owner) && (await collab.getRoomMembers(sheetRoom)).includes(owner))
      bus.emit('spreadsheet.cell.updated', { spreadsheetId })
      for (const [room, event] of [[recordRoom, 'comment:record'], [sheetRoom, 'comment:sheet']] as const) {
        // An event that does not say whose it is reaches nobody, not even those it is meant for.
        collab.broadcastTo(room, event, 'whose')
        collab.broadcastTo(room, event, 'named', actors[owner])
      }
      await until(() => received.every(list => list.length > 0))
      expect(received.slice(2)).toEqual([['named'], ['named']])
      expect(refused).toEqual([[], [], [], []])
      own.emit('leave-sheet', spreadsheetId)
      own.emit('leave-comment-sheet', { spreadsheetId })
      own.emit('leave-comment-record', { spreadsheetId, rowId })
      await until(async () => (await Promise.all([recordRoom, sheetRoom, `sheet:${spreadsheetId}`].map(room => collab.getRoomMembers(room)))).flat().length === 0)
    })

    it('checks mentions and comment activity against the personal room recipient’s organization', async () => {
      const { ICommentService } = await import('../../src/di/identifiers')
      const own = await connect('memberB')
      const other = await connect('adminA')
      for (const client of [own, other]) {
        client.emit('join-comment-inbox')
        await once(client, 'joined-comment-inbox')
      }
      const events = ['comment:activity', 'comment:mention']
      const received = events.map(event => collect(own, event))
      const refused = events.map(event => collect(other, event))
      await server['injector'].get(ICommentService).createComment({
        spreadsheetId: 'sb', rowId: 'rb', authorId: 'peerB', content: 'review', mentions: ['memberB', 'adminA'],
      })
      await allow(() => received.every(list => list.length === 1))
      await settle()
      expect([received.map(list => list.length), refused]).toEqual([[1, 1], [[], []]])
    })

    it('a comment that waits while the person moves to another organization is not told there', async () => {
      const { ICommentService } = await import('../../src/di/identifiers')
      const { buildCommentInboxRoom } = await import('../../src/services/commentRooms')
      const { authService } = await import('../../src/auth/AuthService')
      const comments = server['injector'].get(ICommentService)
      const inbox = async (client: Socket) => {
        client.emit('join-comment-inbox')
        await once(client, 'joined-comment-inbox')
        return ['comment:activity', 'comment:mention'].map(event => collect(client, event))
      }
      const before = await connect('memberB')
      const staying = await inbox(await connect('peerB'))
      const gone = await inbox(before)

      // Holds what is sent to a room, as an earlier delivery that has not ended would.
      const setSingleHome = (rule: string) => db.query("UPDATE org_isolation_rules SET mode = $1, changed_by = 'test' WHERE rule = 'single_home'", [rule])
      /** The way the enforced rule leaves open: rights taken, membership ended, home moved, member there, rights given anew. */
      const move = async (to: string) => {
        const { rows: [{ permissions }] } = await db.query("SELECT permissions FROM users WHERE id = 'memberB'")
        await db.query("UPDATE users SET permissions = '[]' WHERE id = 'memberB'")
        await db.query("UPDATE user_orgs SET is_active = false WHERE user_id = 'memberB' AND org_id <> $1", [to])
        await db.query("UPDATE user_home_org SET org_id = $1, set_by = 'test' WHERE user_id = 'memberB'", [to])
        await db.query(`INSERT INTO user_orgs (user_id, org_id, is_active) VALUES ('memberB', $1, true)
          ON CONFLICT (user_id, org_id) DO UPDATE SET is_active = true`, [to])
        await db.query("UPDATE users SET permissions = $1::jsonb WHERE id = 'memberB'", [JSON.stringify(permissions)])
      }
      const queues = (collab as unknown as { roomDeliveryQueues: Map<string, Promise<void>> }).roomDeliveryQueues
      let release = () => {}
      const held = new Promise<void>(done => { release = done })
      for (const user of ['memberB', 'peerB']) for (const room of [user, buildCommentInboxRoom({ userId: user })]) queues.set(room, held)
      const token = tokens.get('memberB')!
      try {
        await setSingleHome('enforcing')
        await comments.createComment({ spreadsheetId: 'sb', rowId: 'rb', authorId: 'adminA', content: 'waits', mentions: ['memberB', 'peerB'] })
        before.close()
        // A membership alone does not move anybody.
        await expect(db.query("UPDATE user_orgs SET org_id = 'default' WHERE user_id = 'memberB'")).rejects.toMatchObject({ constraint: 'uo_home_elsewhere' })
        await move('default')
        expect((await db.query(`SELECT h.org_id AS home, array_agg(m.org_id) AS member FROM user_home_org h
          JOIN user_orgs m ON m.user_id = h.user_id AND m.is_active WHERE h.user_id = 'memberB' GROUP BY 1`)).rows)
          .toEqual([{ home: 'default', member: ['default'] }])
        const { rows: [user] } = await db.query("SELECT id, name, role, email, permissions, created_at, updated_at FROM users WHERE id = 'memberB'")
        tokens.set('memberB', authService.createToken({ ...user, tenantId: 'default' }))
        const received = await inbox(await connect('memberB'))
        release()
        await until(() => staying.every(list => list.length === 1))
        await settle()
        expect(received).toEqual([[], []])
        expect(gone).toEqual([[], []])
        // What happens in the organization the person belongs to by now arrives on the same connection.
        await comments.createComment({ spreadsheetId: 'sa', rowId: 'ra', authorId: 'adminA', content: 'here', mentions: ['memberB'] })
        await until(() => received.every(list => list.length === 1))
      } finally {
        release()
        tokens.set('memberB', token)
        await move('other')
        await setSingleHome('shadow')
        await db.query("DELETE FROM user_orgs WHERE user_id = 'memberB' AND org_id = 'default'")
      }
    })

    it('tells nobody of a comment on a sheet that belongs to nobody, and keeps the comment', async () => {
      const { ICommentService } = await import('../../src/di/identifiers')
      const client = await connect('memberB')
      client.emit('join-comment-inbox')
      await once(client, 'joined-comment-inbox')
      const received = ['comment:activity', 'comment:mention'].map(event => collect(client, event))
      await db.query("UPDATE meta_sheets SET base_id = NULL WHERE id = 'sb'")
      const comment = await server['injector'].get(ICommentService).createComment({
        spreadsheetId: 'sb', rowId: 'rb', authorId: 'peerB', content: 'nobody', mentions: ['memberB'],
      })
      await settle()
      expect(comment.id).toBeTruthy()
      expect(received).toEqual([[], []])
    })

    it('keeps presence and cursor clears within the organization after a sheet moves', async () => {
      const b = await connect('memberB')
      await join(b, 'sb')
      const a = await connect('memberA')
      const snapshots = collect<{ users: { id: string }[] }>(a, 'sheet:presence')
      const cursors = collect(a, 'sheet:cursor')
      await db.query("UPDATE meta_sheets SET base_id = 'ba' WHERE id = 'sb'")
      await join(a, 'sb')
      await until(() => snapshots.length > 0)
      b.emit('leave-sheet', 'sb')
      await settle()
      expect(snapshots.flatMap(snapshot => snapshot.users.map(user => user.id))).not.toContain('memberB')
      expect(cursors).toEqual([])
    })

    it('withdraws subscriptions and cursor relay when the sheet moves to a different organization', async () => {
      const b = await connect('memberB')
      const peer = await connect('peerB')
      await join(b, 'sb')
      await join(peer, 'sb')
      const cursors = collect(peer, 'sheet:cursor')
      b.emit('sheet:cursor', { sheetId: 'sb', recordId: 'rb' })
      await until(() => cursors.length === 1)
      const dropped = collect(b, 'join-denied')
      const events = collect(b, 'sheet:op')
      await db.query("UPDATE meta_sheets SET base_id = 'ba' WHERE id = 'sb'")
      b.emit('sheet:cursor', { sheetId: 'sb', recordId: 'rb' })
      bus.emit('spreadsheet.cell.updated', { spreadsheetId: 'sb' })
      await until(() => dropped.length === 1)
      expect(events).toEqual([])
      expect(cursors).toHaveLength(1)
    })
  })

  describe(realtimeCase('documents'), () => {
    it.each(['sheet move', 'membership loss'])('refuses a save after %s while the write waits for its document lock', async change => {
      const recordId = change === 'sheet move' ? 'moving' : 'leaving'
      await db.query(`INSERT INTO meta_records (id, sheet_id, data, version) VALUES ($1, 'sb', '{"fb":"original"}', 1)`, [recordId])
      const editor = await subscribe('memberB', recordId)
      const bridge = server['yjsBridgeMetricsSource']!
      const before = bridge.getMetrics()
      const blocker = await db.connect()
      try {
        await blocker.query('BEGIN')
        await blocker.query('SELECT 1 FROM meta_record_yjs_control WHERE record_id = $1 FOR UPDATE', [recordId])
        edit(editor, recordId, 'fb', '-pending')
        await until(async () => (await db.query(`SELECT 1 FROM pg_stat_activity
          WHERE datname = current_database() AND wait_event_type = 'Lock'
            AND query LIKE 'SELECT epoch, owner_instance, claim_token FROM meta_record_yjs_control%FOR SHARE%'`)).rows.length > 0, 5000, 'document lock')
        if (change === 'sheet move') await db.query("UPDATE meta_sheets SET base_id = 'ba' WHERE id = 'sb'")
        else await db.query("UPDATE user_orgs SET is_active = false WHERE user_id = 'memberB'")
      } finally {
        await blocker.query('ROLLBACK')
        blocker.release()
      }
      await until(() => {
        const metrics = bridge.getMetrics()
        return metrics.flushFailureCount > before.flushFailureCount || metrics.flushSuccessCount > before.flushSuccessCount
      }, 5000, 'save outcome')
      expect((await db.query('SELECT data FROM meta_records WHERE id = $1', [recordId])).rows[0].data).toEqual({ fb: 'original' })
      expect(bridge.getMetrics().flushFailureCount).toBe(before.flushFailureCount + 1)
    })

    it.each([
      ['memberB', 'memberA', 'ra', 'fa'],
      ['adminA', 'memberB', 'rb', 'fb'],
    ] as const)('answers %s as for an absent record while %s can sync, edit and save', async (outsider, owner, recordId, fieldId) => {
      const other = await connect(outsider, '/yjs')
      const content = ['yjs:subscribed', 'yjs:message', 'yjs:presence', 'yjs:update'].map(event => collect(other, event))
      const errors = collect<{ code: string }>(other, 'yjs:error')
      for (const id of ['missing', recordId]) other.emit('yjs:subscribe', { recordId: id, protocol: 1, generation: null })
      await until(() => errors.length === 2)
      expect(errors.map(error => error.code)).toEqual(['NOT_FOUND', 'NOT_FOUND'])
      const editor = await subscribe(owner, recordId)
      editor.socket.emit('yjs:presence', { recordId, fieldId })
      edit(editor, recordId, fieldId, '-saved')
      await until(async () => (await db.query('SELECT data FROM meta_records WHERE id = $1', [recordId])).rows[0].data[fieldId].endsWith('-saved'), 5000)
      expect(content).toEqual([[], [], [], []])
      editor.socket.emit('yjs:unsubscribe', { recordId })
    })
  })

  describe(realtimeCase('broadcast'), () => {
    it('withholds global events while still serving the personal room', async () => {
      const b = await connect('memberB')
      const all = collect(b, 'global')
      const personal = collect(b, 'direct')
      await until(async () => (await collab.getRoomMembers('memberB')).includes('memberB'))
      server['createCoreAPI']().websocket.broadcast('global', {})
      collab.sendTo('memberB', 'direct', {}, 'other')
      await until(() => personal.length === 1)
      await settle()
      expect(all).toEqual([])
    })

    it('keeps cross-organization joins and global events in compatibility mode', async () => {
      mode.strict = false
      const b = await connect('memberB')
      await join(b, 'sa')
      const received = collect(b, 'global')
      server['createCoreAPI']().websocket.broadcast('global', {})
      await until(() => received.length === 1)
      await subscribe('memberB', 'ra')
    })
  })
})
