/**
 * MO-H3 attack probes (independent of the developer's realtime-acting-org.db.test.ts):
 * cross-organization attempts against live connections and Yjs documents that the
 * development suite does not already pin — writes and presence without a subscription,
 * plugin-constrained room joins and relays, server pushes under a forged or absent
 * organization, the idle sweep after an organization is suspended, and comment events
 * that wait in a room's delivery queue while the sheet changes organization.
 */
import * as decoding from 'lib0/decoding'
import * as encoding from 'lib0/encoding'
import { Pool } from 'pg'
import type { Socket } from 'socket.io-client'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import * as sync from 'y-protocols/sync'
import * as Y from 'yjs'
import type { ICollabService } from '../../src/di/identifiers'
import type { MetaSheetServer } from '../../src/index'
import type { ConstrainedPluginSocket } from '../../src/services/CollabService'
import { buildCommentInboxRoom, buildCommentRecordRoom, buildCommentSheetRoom } from '../../src/services/commentRooms'
import { createMigratedScratchDatabase, type MigratedScratchDatabase } from '../helpers/migrated-scratch-database'
import { collect, connectClient, once, settle, until } from '../helpers/realtime-protection-harness'

const mode = vi.hoisted(() => ({ strict: true }))
vi.mock('../../src/org/multi-org-mode', async (load) => ({
  ...await load<typeof import('../../src/org/multi-org-mode')>(),
  isMultiOrgStrict: () => mode.strict,
}))

const databaseUrl = process.env.DATABASE_URL
if (!databaseUrl && process.env.EXPECT_DB === '1') throw new Error('MO-H3 realtime attack probes require DATABASE_URL')
const suite = process.env.EXPECT_DB === '1' ? describe : describe.skip
const actors = { memberA: 'default', adminA: 'default', memberB: 'other', peerB: 'other' }
type Actor = keyof typeof actors

suite('MO-H3 realtime cross-organization attack', () => {
  let scratch: MigratedScratchDatabase
  let db: Pool
  let server: MetaSheetServer
  let url: string
  let collab: ICollabService
  let bus: typeof import('../../src/integration/events/event-bus').eventBus
  const tokens = new Map<Actor | 'unbound', string>()
  const clients: Socket[] = []
  const pluginSockets: ConstrainedPluginSocket[] = []

  beforeAll(async () => {
    scratch = await createMigratedScratchDatabase(databaseUrl!, 'realtime')
    for (const [key, value] of Object.entries({
      DATABASE_URL: scratch.url, RBAC_BYPASS: 'false', RBAC_TOKEN_TRUST: 'false', MULTI_ORG_ENABLED: 'true',
      SKIP_PLUGINS: 'true', DISABLE_EVENT_BUS: 'true', EXTERNAL_LOGIN_REALTIME_REVALIDATION_ENABLED: 'true',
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
      if (id === 'memberB') tokens.set('unbound', authService.createToken(user))
    }
    server = new MetaSheetServer({ port: 0, host: '127.0.0.1', manageProcessSignals: false })
    await server.start()
    const address = server.getAddress()
    if (!address || typeof address === 'string') throw new Error('Server did not listen on a port')
    url = `http://127.0.0.1:${address.port}`
    collab = server['injector'].get(ICollabService)
    collab.onConnection(socket => pluginSockets.push(socket))
  }, 300_000)

  afterEach(async () => {
    for (const socket of clients.splice(0)) socket.close()
    mode.strict = true
    await db.query("UPDATE user_orgs SET is_active = true WHERE user_id = 'memberB' AND NOT is_active")
    await db.query("UPDATE orgs SET status = 'active' WHERE org_id = 'other' AND status <> 'active'")
    await db.query("UPDATE meta_sheets SET base_id = 'bb' WHERE id = 'sb' AND base_id IS DISTINCT FROM 'bb'")
    const queues = (collab as unknown as { roomDeliveryQueues: Map<string, Promise<void>> }).roomDeliveryQueues
    queues.clear()
    pluginSockets.length = 0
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

  function open(actor: Actor | 'unbound', namespace = '') {
    const socket = connectClient(url + namespace, tokens.get(actor), { query: { tenantId: 'default' } })
    clients.push(socket)
    return socket
  }

  async function connect(actor: Actor, namespace = '') {
    const socket = open(actor, namespace)
    await once(socket, 'connect', 5000)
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

  async function joinCommentRooms(socket: Socket, userId: string, spreadsheetId: string, rowId: string, tenantId: string) {
    socket.emit('join-comment-record', { spreadsheetId, rowId, tenantId })
    socket.emit('join-comment-sheet', { spreadsheetId, tenantId })
    const recordRoom = buildCommentRecordRoom({ spreadsheetId, rowId })
    const sheetRoom = buildCommentSheetRoom({ spreadsheetId })
    await until(async () => (await Promise.all([collab.getRoomMembers(recordRoom), collab.getRoomMembers(sheetRoom)]))
      .every(members => members.includes(userId)))
    return { recordRoom, sheetRoom }
  }

  async function recordData(recordId: string) {
    return (await db.query('SELECT data FROM meta_records WHERE id = $1', [recordId])).rows[0].data
  }

  it('refuses a verified token without an organization on both channels (control of the attack setup)', async () => {
    const socket = open('unbound')
    const connected = collect(socket, 'connect')
    const refused = collect(socket, 'connect_error')
    await until(() => connected.length + refused.length > 0)
    expect(connected).toEqual([])
    expect(refused).toMatchObject([{ data: { code: 'SESSION_NOT_CURRENT' } }])
  })

  it('refuses every write and presence form on a foreign record that was never subscribed', async () => {
    const owner = await subscribe('memberA', 'ra')
    const relayed = collect(owner.socket, 'yjs:message')
    const outsider = await connect('memberB', '/yjs')
    const errors = collect<{ recordId: string; code: string; message: string }>(outsider, 'yjs:error')

    const step2 = encoding.createEncoder()
    encoding.writeVarUint(step2, 0)
    sync.writeSyncStep2(step2, owner.doc)
    const updateForm = encoding.createEncoder()
    encoding.writeVarUint(updateForm, 0)
    sync.writeUpdate(updateForm, Y.encodeStateAsUpdate(owner.doc))
    const foreignDoc = new Y.Doc()
    foreignDoc.getMap('fields').set('fa', new Y.Text('smuggled'))

    outsider.emit('yjs:message', { recordId: 'ra', data: Array.from(encoding.toUint8Array(step2)) })
    outsider.emit('yjs:message', { recordId: 'ra', data: Array.from(encoding.toUint8Array(updateForm)) })
    outsider.emit('yjs:update', { recordId: 'ra', data: Array.from(Y.encodeStateAsUpdate(foreignDoc)) })
    outsider.emit('yjs:presence', { recordId: 'ra', fieldId: 'fa' })

    await until(() => errors.length === 4)
    expect(errors.map(error => [error.code, error.message])).toEqual(Array(4).fill(['FORBIDDEN', 'Not subscribed']))
    await settle(600)
    expect(await recordData('ra')).toEqual({ fa: 'first' })
    expect(relayed).toEqual([])
    owner.socket.emit('yjs:unsubscribe', { recordId: 'ra' })
  })

  it('refuses a save of the own record after the subscription ended', async () => {
    const editor = await subscribe('memberB', 'rb')
    editor.socket.emit('yjs:unsubscribe', { recordId: 'rb' })
    await settle(150)
    const errors = collect(editor.socket, 'yjs:error')
    const before = Y.encodeStateVector(editor.doc)
    const field = editor.doc.getMap('fields').get('fb') as Y.Text
    field.insert(field.length, '-left')
    editor.socket.emit('yjs:update', { recordId: 'rb', data: Array.from(Y.encodeStateAsUpdate(editor.doc, before)) })
    await until(() => errors.length === 1)
    expect(errors[0]).toMatchObject({ code: 'FORBIDDEN', message: 'Not subscribed' })
    await settle(600)
    expect(await recordData('rb')).toEqual({ fb: 'second' })
  })

  it('keeps a plugin connection out of foreign rooms and its relays inside its own organization', async () => {
    const pluginUser = await connect('memberB')
    await until(() => pluginSockets.some(plugin => plugin.data.trustedUserId === 'memberB'))
    const plugin = pluginSockets.find(candidate => candidate.data.trustedUserId === 'memberB')!
    const a = await connect('memberA')
    const denied = collect(a, 'join-denied')
    await join(a, 'sa')
    expect(denied).toEqual([])
    const foreignRecordRoom = buildCommentRecordRoom({ spreadsheetId: 'sa', rowId: 'ra' })
    const foreignSheetRoom = buildCommentSheetRoom({ spreadsheetId: 'sa' })

    plugin.join('sheet:sa')
    plugin.join(foreignRecordRoom)
    plugin.join(foreignSheetRoom)
    await settle(300)
    expect(await collab.getRoomMembers('sheet:sa')).not.toContain('memberB')
    expect(await collab.getRoomMembers(foreignRecordRoom)).not.toContain('memberB')
    expect(await collab.getRoomMembers(foreignSheetRoom)).not.toContain('memberB')

    plugin.join('sheet:sb')
    await until(async () => (await collab.getRoomMembers('sheet:sb')).includes('memberB'), 5000, 'plugin own room join')

    const relayed = collect(a, 'sheet:op')
    plugin.to('sheet:sa').emit('sheet:op', { from: 'plugin-of-b' })
    await settle(300)
    expect(relayed).toEqual([])
    collab.broadcastTo('sheet:sa', 'sheet:op', { from: 'server-of-a' }, { organizationId: 'default' })
    await until(() => relayed.length === 1)
    expect(relayed).toEqual([{ from: 'server-of-a' }])
    pluginUser.close()
  })

  it('delivers a server push only to the organization it names, and to nobody under a foreign name', async () => {
    const b = await connect('memberB')
    const { recordRoom, sheetRoom } = await joinCommentRooms(b, 'memberB', 'sb', 'rb', 'other')
    const record = collect(b, 'comment:record')
    const sheet = collect(b, 'comment:sheet')

    collab.broadcastTo(recordRoom, 'comment:record', 'forged', { organizationId: 'default' })
    collab.broadcastTo(sheetRoom, 'comment:sheet', 'forged', { organizationId: 'default' })
    await settle(300)
    expect(record).toEqual([])
    expect(sheet).toEqual([])

    collab.broadcastTo(recordRoom, 'comment:record', 'own', { organizationId: 'other' })
    collab.broadcastTo(sheetRoom, 'comment:sheet', 'own', { organizationId: 'other' })
    await until(() => record.length === 1 && sheet.length === 1)
    expect([record, sheet]).toEqual([['own'], ['own']])
  })

  it('closes an idle connection of a suspended organization at the next sweep, without any delivery', async () => {
    const main = await connect('memberB')
    await join(main, 'sb')
    const document = await subscribe('memberB', 'rb')
    await db.query("UPDATE orgs SET status = 'suspended' WHERE org_id = 'other'")
    await Promise.all([once(main, 'disconnect', 20_000), once(document.socket, 'disconnect', 20_000)])
    expect(main.connected).toBe(false)
    expect(document.socket.connected).toBe(false)

    const retry = open('memberB')
    const connected = collect(retry, 'connect')
    const refused = collect(retry, 'connect_error')
    await until(() => connected.length + refused.length > 0, 10_000)
    expect(connected).toEqual([])
    expect(refused).toMatchObject([{ data: { code: 'SESSION_NOT_CURRENT' } }])
  })

  it('a queued comment tells the organization it was made in, not the one the sheet moved to', async () => {
    const { ICommentService } = await import('../../src/di/identifiers')
    const comments = server['injector'].get(ICommentService)
    const b = await connect('memberB')
    const { recordRoom, sheetRoom } = await joinCommentRooms(b, 'memberB', 'sb', 'rb', 'other')
    const bRecord = collect(b, 'comment:record')
    const bSheet = collect(b, 'comment:sheet')
    const bMention = collect(b, 'comment:mention')

    const queues = (collab as unknown as { roomDeliveryQueues: Map<string, Promise<void>> }).roomDeliveryQueues
    let release = () => {}
    const held = new Promise<void>(done => { release = done })
    const heldRooms = [recordRoom, sheetRoom, 'memberB', buildCommentInboxRoom({ userId: 'memberB' })]
    for (const room of heldRooms) queues.set(room, held)
    try {
      await comments.createComment({ spreadsheetId: 'sb', rowId: 'rb', authorId: 'peerB', content: 'queued', mentions: ['memberB'] })
      await db.query("UPDATE meta_sheets SET base_id = 'ba' WHERE id = 'sb'")
      const a = await connect('adminA')
      const aRecord = collect(a, 'comment:record')
      const aSheet = collect(a, 'comment:sheet')
      const aDenied = collect(a, 'comment-join-denied')
      await joinCommentRooms(a, 'adminA', 'sb', 'rb', 'default')
      expect(aDenied).toEqual([])

      release()
      await until(() => bMention.length === 1, 5000, 'queued mention')
      await settle(400)
      expect(bRecord).toEqual([])
      expect(bSheet).toEqual([])
      expect(aRecord).toEqual([])
      expect(aSheet).toEqual([])

      await comments.createComment({ spreadsheetId: 'sb', rowId: 'rb', authorId: 'adminA', content: 'after the move' })
      await until(() => aRecord.length === 1 && aSheet.length === 1, 5000, 'post-move delivery to A')
      await settle(300)
      expect(bMention).toHaveLength(1)
      expect(bRecord).toEqual([])
    } finally {
      release()
      for (const room of heldRooms) queues.delete(room)
    }
  })

  it('a queued comment whose sheet loses its organization leaves the rooms silent, and the comment is kept', async () => {
    const { ICommentService } = await import('../../src/di/identifiers')
    const comments = server['injector'].get(ICommentService)
    const b = await connect('memberB')
    const { recordRoom, sheetRoom } = await joinCommentRooms(b, 'memberB', 'sb', 'rb', 'other')
    const bRecord = collect(b, 'comment:record')
    const bSheet = collect(b, 'comment:sheet')
    const bMention = collect(b, 'comment:mention')

    const queues = (collab as unknown as { roomDeliveryQueues: Map<string, Promise<void>> }).roomDeliveryQueues
    let release = () => {}
    const held = new Promise<void>(done => { release = done })
    const heldRooms = [recordRoom, sheetRoom, 'memberB', buildCommentInboxRoom({ userId: 'memberB' })]
    for (const room of heldRooms) queues.set(room, held)
    try {
      await comments.createComment({ spreadsheetId: 'sb', rowId: 'rb', authorId: 'peerB', content: 'orphan', mentions: ['memberB'] })
      await db.query("UPDATE meta_sheets SET base_id = NULL WHERE id = 'sb'")
      release()
      await until(() => bMention.length === 1, 5000, 'mention made while the sheet still had its organization')
      await settle(400)
      expect(bRecord).toEqual([])
      expect(bSheet).toEqual([])
      const stored = await db.query("SELECT id FROM meta_comments WHERE content = 'orphan'")
      expect(stored.rows).toHaveLength(1)
    } finally {
      release()
      for (const room of heldRooms) queues.delete(room)
    }
  })
})
