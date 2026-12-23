/**
 * What is sent to the connection that asked for it: the first sync step of the server to a new
 * subscriber, and the document state in answer to the first sync step of a client.
 *
 * With realtime revalidation on, both leave through the delivery boundary: a connection whose
 * session, account or credential stopped being current while its read access was being read gets
 * nothing, and the connection is ended.
 *
 * Real Socket.IO, sync service, bridge, adapter, protection runtime and connection registry. The
 * session facts are in memory. One group of cases runs the production authority reader over them.
 */
import fs from 'node:fs'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  createRealtimeAuthorityReader,
  ORDINARY_SESSION_AUTHORITY_SQL,
  ORDINARY_SUBJECT_AUTHORITY_SQL,
} from '../../src/realtime-authz/authority-read'
import { bindVerifiedSessionClaims } from '../../src/realtime-authz/session-binding'
import { collect, connectClient, once, settle, until } from '../helpers/realtime-protection-harness'
import {
  RECORD,
  append,
  editor,
  requestMissing,
  sendUpdate,
  shared,
  stage,
  teardown,
  type Editor,
  type Stage,
  type StageOptions,
} from '../helpers/yjs-realtime-stage'

let current: Stage | null = null

async function open(options: StageOptions = {}): Promise<Stage> {
  current = await stage({
    mergeWindowMs: 60,
    ...options,
    bridgeOptions: { deferRetryMinMs: 20, deferRetryMaxMs: 40, ...(options.bridgeOptions ?? {}) },
    adapterOptions: { heldUpdateRetryMs: 20, ...(options.adapterOptions ?? {}) },
  })
  return current
}

afterEach(async () => {
  if (current) await teardown(current)
  current = null
})

const readsOf = (s: Stage, userId: string): number => s.world.permissionReads.filter((reader) => reader === userId).length

/** A promise and the function that settles it. */
function gate(): { wait: Promise<void>; open: () => void } {
  let open: () => void = () => undefined
  const wait = new Promise<void>((resolve) => { open = resolve })
  return { wait, open }
}

/**
 * Leaves `asker` one change behind the shared document, then lets it ask for what it misses while
 * every read of its access waits for the returned gate.
 */
async function askWhileAccessIsRead(s: Stage, writer: Editor, asker: Editor): Promise<{ open: () => void }> {
  s.world.readFailsFor.add('asker')
  sendUpdate(writer, append(writer, 'f1', '-missed'))
  await until(() => shared(s).f1 === 'one-missed')
  await settle(100)
  s.world.readFailsFor.delete('asker')
  expect(asker.fields().f1).toBe('one')
  const held = gate()
  s.world.readGateFor.set('asker', held.wait)
  const readsBefore = readsOf(s, 'asker')
  requestMissing(asker)
  await until(() => readsOf(s, 'asker') > readsBefore, 2000, 'the read of the access of the asker')
  return {
    open: () => {
      s.world.readGateFor.delete('asker')
      held.open()
    },
  }
}

describe('switch on: the document state is sent to a connection that asked for it only while its session is current', () => {
  it('POSITIVE CONTROL: nothing changes while the access is read, and the state is sent', async () => {
    const s = await open({ protectedMode: true })
    const writer = await editor(s, 'writer')
    const asker = await editor(s, 'asker')
    const held = await askWhileAccessIsRead(s, writer, asker)
    held.open()
    await until(() => asker.fields().f1 === 'one-missed', 2000, 'the state')
    expect(asker.socket.connected).toBe(true)
  })

  it('a session that stops being current while the access is read gets no state, and the connection is ended', async () => {
    const s = await open({ protectedMode: true })
    const writer = await editor(s, 'writer')
    const asker = await editor(s, 'asker')
    const held = await askWhileAccessIsRead(s, writer, asker)
    s.harness!.facts.revokedUsers.add('asker')
    held.open()
    await until(() => !asker.socket.connected, 2000, 'the end of the connection')
    await settle(100)
    expect(asker.fields().f1).toBe('one')
    // The other editor is served as before.
    expect(writer.socket.connected).toBe(true)
  })

  it('the readiness of this instance changing while the access is read withholds the state without ending anybody', async () => {
    const s = await open({ protectedMode: true })
    const writer = await editor(s, 'writer')
    const asker = await editor(s, 'asker')
    const held = await askWhileAccessIsRead(s, writer, asker)
    // The listener goes away and comes back: the protection generation moved.
    s.harness!.listener.set('not-ready')
    s.harness!.listener.set('ready')
    held.open()
    await settle(200)
    expect(asker.fields().f1).toBe('one')
    // Asked again once the connection is current, the state is sent.
    await until(() => {
      requestMissing(asker)
      return asker.fields().f1 === 'one-missed'
    }, 3000, 'the state once the connection is current again')
  })

  it('a new subscriber whose session stops being current while its access is read gets no first sync step, and the connection is ended', async () => {
    const s = await open({ protectedMode: true })
    const writer = await editor(s, 'writer')
    const held = gate()
    s.world.readGateFor.set('late', held.wait)
    const socket = connectClient(`${s.url}/yjs`, 'token:late')
    s.clients.push(socket)
    await once(socket, 'connect')
    const messages = collect(socket, 'yjs:message')
    socket.emit('yjs:subscribe', { recordId: RECORD, protocol: 1, generation: null })
    await until(() => readsOf(s, 'late') > 0, 2000, 'the read of the access of the subscriber')
    s.harness!.facts.revokedUsers.add('late')
    s.world.readGateFor.delete('late')
    held.open()
    await until(() => !socket.connected, 2000, 'the end of the connection')
    await settle(100)
    expect(messages).toEqual([])
    expect(writer.socket.connected).toBe(true)
  })

  it('POSITIVE CONTROL: a new subscriber whose access read is slow gets the first sync step when nothing changed', async () => {
    const s = await open({ protectedMode: true })
    await editor(s, 'writer')
    const held = gate()
    s.world.readGateFor.set('late', held.wait)
    const socket = connectClient(`${s.url}/yjs`, 'token:late')
    s.clients.push(socket)
    await once(socket, 'connect')
    const messages = collect(socket, 'yjs:message')
    socket.emit('yjs:subscribe', { recordId: RECORD, protocol: 1, generation: null })
    await until(() => readsOf(s, 'late') > 0, 2000, 'the read of the access of the subscriber')
    s.world.readGateFor.delete('late')
    held.open()
    await until(() => messages.length === 1, 2000, 'the first sync step')
    expect(socket.connected).toBe(true)
  })
})

/**
 * The same request, with the production reader of session facts. The three kinds of facts it
 * reads are changed one at a time: the session row, the account, the watermark of the user.
 */
describe('switch on, production reader of session facts: each kind of revocation made while the access is read', () => {
  type Facts = {
    users: Map<string, { is_active: boolean; role: string; activation_status: string }>
    watermarks: Map<string, number>
    sessions: Map<string, { user_id: string; open: boolean }>
  }

  function facts(): Facts {
    const users = new Map<string, { is_active: boolean; role: string; activation_status: string }>()
    const sessions = new Map<string, { user_id: string; open: boolean }>()
    for (const id of ['writer', 'asker']) {
      users.set(id, { is_active: true, role: 'user', activation_status: 'activated' })
      sessions.set(`s-${id}`, { user_id: id, open: true })
    }
    return { users, watermarks: new Map(), sessions }
  }

  function productionReader(world: Facts) {
    return createRealtimeAuthorityReader({
      verifyStrict: async () => false,
      query: async (sql, params) => {
        if (sql === ORDINARY_SUBJECT_AUTHORITY_SQL) {
          const ids = params[0] as string[]
          return {
            rows: ids.map((id, index) => {
              const user = world.users.get(id)
              const revokedAfter = world.watermarks.get(id)
              return {
                ord: index + 1,
                user_found: user !== undefined,
                is_active: user?.is_active ?? null,
                role: user?.role ?? null,
                activation_status: user?.activation_status ?? null,
                deleted_at: null,
                purged_at: null,
                watermark_found: revokedAfter !== undefined,
                revoked_after_ms: revokedAfter ?? null,
                membership_ok: true,
              }
            }),
          }
        }
        if (sql === ORDINARY_SESSION_AUTHORITY_SQL) {
          const ids = params[0] as string[]
          return { rows: ids.flatMap((id) => { const row = world.sessions.get(id); return row ? [{ id, user_id: row.user_id, open: row.open }] : [] }) }
        }
        throw new Error('unexpected statement of the reader')
      },
    })
  }

  // Sessions issued at second 1000, each with a session row of its own.
  const bindCredential = (token: string) => {
    if (!token.startsWith('token:')) return null
    const userId = token.slice('token:'.length)
    return bindVerifiedSessionClaims({ userId, iat: 1000, exp: 9_999_999_999, sid: `s-${userId}` }, () => 'standard')
  }

  it.each([
    ['the session is closed', (world: Facts) => { world.sessions.get('s-asker')!.open = false }],
    ['the account is deactivated', (world: Facts) => { world.users.get('asker')!.is_active = false }],
    ['a watermark that covers the credential is written', (world: Facts) => { world.watermarks.set('asker', 1000 * 1000) }],
  ] as const)('%s: no state is sent and the connection is ended', async (_what, revoke) => {
    const world = facts()
    const s = await open({ protectedMode: true, harness: { authority: productionReader(world), bindCredential } })
    const writer = await editor(s, 'writer')
    const asker = await editor(s, 'asker')
    const held = await askWhileAccessIsRead(s, writer, asker)
    revoke(world)
    held.open()
    await until(() => !asker.socket.connected, 2000, 'the end of the connection')
    await settle(100)
    expect(asker.fields().f1).toBe('one')
    expect(writer.socket.connected).toBe(true)
  })

  it('POSITIVE CONTROL: with the production reader and nothing revoked the state is sent; a watermark older than the credential does not apply', async () => {
    const world = facts()
    world.watermarks.set('asker', 999 * 1000)
    const s = await open({ protectedMode: true, harness: { authority: productionReader(world), bindCredential } })
    const writer = await editor(s, 'writer')
    const asker = await editor(s, 'asker')
    const held = await askWhileAccessIsRead(s, writer, asker)
    held.open()
    await until(() => asker.fields().f1 === 'one-missed', 2000, 'the state')
  })
})

describe('where sync messages are sent from', () => {
  it('the adapter sends a sync message from one place only, the one that goes through the delivery boundary', () => {
    const source = fs.readFileSync(path.resolve(__dirname, '../../src/collab/yjs-websocket-adapter.ts'), 'utf8')
    const code = source.split('\n').filter((line) => !/^\s*(?:\/\/|\*|\/\*\*)/.test(line)).join('\n')
    const sends = [...code.matchAll(/\.emit\(\s*'yjs:message'/g)]
    expect(sends).toHaveLength(1)
    const start = code.indexOf('private async sendToRequester(')
    const end = code.indexOf('private emitToRecordRoom(')
    expect(start).toBeGreaterThan(-1)
    expect(end).toBeGreaterThan(start)
    expect(sends[0].index).toBeGreaterThan(start)
    expect(sends[0].index).toBeLessThan(end)
    const body = code.slice(start, end)
    // Protected: the send is handed to the delivery boundary together with the read check.
    expect(body).toContain('await this.connections.deliver([socket], send, {')
    expect(body).toContain('resourceCheck: this.recordReadCheck(recordId),')
    // A message built from the shared document reaches the boundary only as the `build` argument.
    expect([...code.matchAll(/this\.sendToRequester\(/g)]).toHaveLength(2)
    expect(code).not.toMatch(/writeSyncStep1\([^)]*\)[\s\S]{0,200}socket\.emit\(/)
  })
})
