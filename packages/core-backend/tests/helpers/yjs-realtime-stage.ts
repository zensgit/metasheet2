/**
 * Stage for realtime record editing tests: real Socket.IO transport, the real sync protocol library,
 * the real sync service, bridge, adapter and invalidator. The record store and the persisted document
 * state are in memory, so a test can read back exactly what was kept, and the permission facts are
 * plain sets a test changes between two messages.
 */
import type { Server as HttpServer } from 'node:http'
import * as decoding from 'lib0/decoding'
import * as encoding from 'lib0/encoding'
import { Server } from 'socket.io'
import type { Socket as ClientSocket } from 'socket.io-client'
import * as syncProtocol from 'y-protocols/sync'
import * as Y from 'yjs'
import { YJS_CATCH_UP_ENABLED, createYjsCatchUp } from '../../src/collab/yjs-catch-up'
import { createUnsuccessfulWriteHandler, createYjsInvalidator, type YjsInvalidate } from '../../src/collab/yjs-invalidation'
import { YjsRecordBridge, type YjsContribution } from '../../src/collab/yjs-record-bridge'
import type { YjsRecordIncarnation } from '../../src/collab/yjs-record-incarnation'
import { YjsSyncService } from '../../src/collab/yjs-sync-service'
import { YjsWebSocketAdapter } from '../../src/collab/yjs-websocket-adapter'
import { FieldWritePermissionDeniedError } from '../../src/multitable/permission-derivation'
import { VersionConflictError } from '../../src/multitable/record-write-service'
import { SHEETS_OF_ORG_SQL } from '../../src/org/object-org'
import { createMemoryDocumentWorld, MemoryYjsDocumentStore, type MemoryDocumentWorld } from './yjs-memory-document-store'
import {
  REVALIDATION,
  connectClient,
  createProtectionHarness,
  listen,
  once,
  settle,
  until,
  type ProtectionHarness,
} from './realtime-protection-harness'

export const RECORD = 'rec-1'

export interface World {
  incarnation?: string | null
  /** The committed record data: what a reopened document is built from. */
  records: Map<string, Record<string, unknown>>
  /** The version of each committed record; a record without an entry is at version 1. */
  versions: Map<string, number>
  /** The stored document state: control rows, snapshots and updates, as the document store keeps them. */
  documents: MemoryDocumentWorld
  /** The stored updates of a record that an open would load: those of its current generation. */
  updates: { get(recordId: string): Uint8Array[] | undefined }
  readOnlyUsers: Set<string>
  noReadUsers: Set<string>
  /** Users that may read the record but not every field of it. */
  maskedUsers: Set<string>
  /** userId -> fields that user may not write. */
  forbiddenFields: Map<string, Set<string>>
  /** When true the store cannot write a control row: no generation is retired and no document is opened. */
  purgeFails: boolean
  /** When true every permission read fails: the answer is neither yes nor no. */
  readFails: boolean
  /** Permission reads of these users fail; the others answer. */
  readFailsFor: Set<string>
  /** When set, the next permission read waits for it before answering. */
  readGate: Promise<void> | null
  /** When set, every permission read of these users waits for it; the reads of the others answer. */
  readGateFor: Map<string, Promise<void>>
  /** Every permission read of these users takes this long (ms). */
  readDelayFor: Map<string, number>
  /**
   * The field-write check of these users answers 'unknown' the way the start-up closure does when
   * its own read fails: it returns the value, it does not throw. Their record access check answers.
   */
  fieldCheckUnknownFor: Set<string>
  /** Every permission read, by user, in order: what a check costs in reads. */
  permissionReads: string[]
  /** When true the record write fails. */
  patchFails: boolean
  /** When true the write-input builder answers that there is nothing to write. */
  builderReturnsNothing: boolean
  storeDelay: Promise<void> | null
  loadDelay: Promise<void> | null
  patches: Array<{ actorId: string; fields: Record<string, unknown> }>
  /** For every record write that reached the writer: whether the bridge supplied what such a write does inside the transaction. */
  documentWriteHooks: Array<'supplied' | 'missing'>
  /** For every record write that reached the writer: the version it expected the record to have, or null. */
  expectedVersions: Array<number | null>
  /** What advanced the version of the record outside the bridge, for a write that finds another version. */
  revisions: Array<{ version: number; action: string; source: string; changedFieldIds: string[] }>
  markers: Array<{ version: number; kind: string }>
  lock: { locked: boolean; lockedBy: string | null; createdBy: string | null }
  /** Called after every record write of the bridge has been applied to the record, before it returns. */
  afterPatch: ((recordId: string) => void) | null
  /** When set: the record the writer names when it asks whether a write may go on over another version. */
  mismatchAskedAbout: string | null
  persistenceLog: string[]
}

export interface Stage {
  world: World
  sync: YjsSyncService
  bridge: YjsRecordBridge
  adapter: YjsWebSocketAdapter
  io: Server
  httpServer: HttpServer
  url: string
  harness: ProtectionHarness | null
  clients: ClientSocket[]
  invalidate: YjsInvalidate
}

export function createWorld(): World {
  const documents = createMemoryDocumentWorld()
  const world: World = {
    records: new Map([[RECORD, { f1: 'one', f2: 'two' }]]),
    versions: new Map(),
    documents,
    incarnation: null,
    updates: {
      get(recordId: string): Uint8Array[] | undefined {
        const epoch = documents.control.get(recordId)?.epoch
        const rows = documents.updates.filter((row) => row.recordId === recordId && row.epoch === epoch)
        return rows.length > 0 ? rows.map((row) => row.update) : undefined
      },
    },
    readOnlyUsers: new Set(),
    noReadUsers: new Set(),
    maskedUsers: new Set(),
    forbiddenFields: new Map(),
    purgeFails: false,
    readFails: false,
    readFailsFor: new Set(),
    readGate: null,
    readGateFor: new Map(),
    readDelayFor: new Map(),
    fieldCheckUnknownFor: new Set(),
    permissionReads: [],
    patchFails: false,
    builderReturnsNothing: false,
    storeDelay: null,
    loadDelay: null,
    patches: [],
    documentWriteHooks: [],
    expectedVersions: [],
    revisions: [],
    markers: [],
    lock: { locked: false, lockedBy: null, createdBy: null },
    afterPatch: null,
    mismatchAskedAbout: null,
    persistenceLog: [],
  }
  // The committed records of the stage are the records the document store reads.
  // What advanced the version of the record outside the bridge is read from the stage world.
  documents.movements.set(RECORD, { revisions: world.revisions, markers: world.markers })
  documents.readRecord = (recordId) => {
    const data = world.records.get(recordId)
    return data ? { data, version: world.versions.get(recordId) ?? 1, lock: { ...world.lock }, incarnation: world.incarnation } : null
  }
  // The switches of the stage, applied where the store is reached. The log names an operation once
  // it has taken effect: `store` for a stored update, `purge` for a retired generation.
  documents.before = async (operation) => {
    if (operation === 'open' && world.loadDelay) await world.loadDelay
    if (operation === 'appendUpdate' && world.storeDelay) await world.storeDelay
    if ((operation === 'invalidate' || operation === 'open') && world.purgeFails) throw new Error('purge failed')
  }
  documents.after = (operation, recordId, result) => {
    if (operation === 'appendUpdate' && result !== null) world.persistenceLog.push(`store:${recordId}`)
    if (operation === 'invalidate' && result === true) world.persistenceLog.push(`purge:${recordId}`)
  }
  return world
}

/** The document store of a stage world. */
export function persistenceOf(world: World): MemoryYjsDocumentStore {
  return new MemoryYjsDocumentStore(world.documents)
}

export interface StageOptions {
  protectedMode?: boolean
  owner?: YjsRecordIncarnation
  /** Passed to the protection harness of this stage: its authority reader and its credential binding. */
  harness?: Pick<NonNullable<Parameters<typeof createProtectionHarness>[0]>, 'authority' | 'bindCredential'>
  mergeWindowMs?: number
  /** Passed to the adapter as its second constructor argument. */
  adapterOptions?: Record<string, number>
  /** Passed to the bridge configuration next to the merge window. */
  bridgeOptions?: Record<string, number>
  /**
   * Replaces the in-memory permission stand-ins of this stage: the two adapter checkers and the
   * write-input builder of the bridge. Used to run closures taken from the production start-up code.
   */
  wiring?: {
    authChecker: (userId: string, recordId: string) => Promise<unknown>
    fieldWriteChecker: (userId: string, recordId: string, fieldIds: string[]) => Promise<unknown>
    getWriteInput: (recordId: string, patch: Record<string, unknown>, actorId: string, allActorIds: string[], contributions?: YjsContribution[]) => Promise<unknown>
  }
}

async function permissionRead(world: World, userId: string): Promise<void> {
  world.permissionReads.push(userId)
  const own = world.readGateFor.get(userId)
  if (own) await own
  const delay = world.readDelayFor.get(userId)
  if (delay) await new Promise((resolve) => setTimeout(resolve, delay))
  const gate = world.readGate
  if (gate) {
    world.readGate = null
    await gate
  }
  if (world.readFails || world.readFailsFor.has(userId)) throw new Error('permission read failed')
}

export async function stage(options: StageOptions = {}): Promise<Stage> {
  const world = createWorld()
  world.incarnation = options.owner?.incarnation ?? null
  const sync = new YjsSyncService(persistenceOf(world))
  const adapter = new (YjsWebSocketAdapter as unknown as new (sync: YjsSyncService, options?: Record<string, number>) => YjsWebSocketAdapter)(sync, options.adapterOptions)
  const recordWriter = {
    async patchRecords(input: {
      actorId: string
      changesByRecord: Map<string, Array<{ fieldId: string; value: unknown; expectedVersion?: number }>>
      documentWrite?: { beforeRecordLocks(query: unknown): Promise<void>; onVersionMismatch?(facts: unknown): 'merge' | 'refuse' }
    }) {
      if (world.patchFails) throw new Error('record write failed')
      // As the write service does: what a write made from a record document does inside the write
      // transaction comes before anything of the record is touched, and a throw gives the write up.
      world.documentWriteHooks.push(input.documentWrite ? 'supplied' : 'missing')
      if (input.documentWrite) await input.documentWrite.beforeRecordLocks(async (statement: string, args: unknown[]) => {
        if (statement === SHEETS_OF_ORG_SQL) return { rows: args[1] === 'a' ? [{ id: 'sheet-1' }] : [] }
        if (statement.includes('SELECT o.status FROM user_orgs')) {
          const active = args[1] === 'a' && !harness?.facts.revokedUsers.has(String(args[0]))
          return { rows: active ? [{ status: 'active' }] : [] }
        }
        return { rows: statement.includes('yjs_incarnation') && typeof args[0] === 'string' && input.changesByRecord.has(args[0]) && args[1] === world.incarnation ? [{}] : [] }
      })
      const updated: Array<{ recordId: string; version: number }> = []
      for (const [recordId, changes] of input.changesByRecord) {
        // As the write service does under the row lock of the record: a write that expects another
        // version than the record has is given up, unless whoever supplied the write says, on what
        // advanced the version in between, that it may go on.
        const current = world.versions.get(recordId) ?? 1
        const expected = changes.map((change) => change.expectedVersion).find((version) => typeof version === 'number')
        world.expectedVersions.push(expected ?? null)
        if (expected !== undefined && expected !== current) {
          const verdict = input.documentWrite?.onVersionMismatch?.({
            recordId: world.mismatchAskedAbout ?? recordId,
            expectedVersion: expected,
            currentVersion: current,
            currentData: { ...(world.records.get(recordId) ?? {}) },
            locked: world.lock.locked,
            lockedBy: world.lock.lockedBy,
            createdBy: world.lock.createdBy,
            revisions: world.revisions.filter((revision) => revision.version > expected && revision.version <= current),
            markers: world.markers.filter((marker) => marker.version > expected && marker.version <= current),
          })
          if (verdict !== 'merge') throw new VersionConflictError(recordId, current)
        }
        const fields = Object.fromEntries(changes.map((change) => [change.fieldId, change.value]))
        world.patches.push({ actorId: input.actorId, fields })
        world.records.set(recordId, { ...(world.records.get(recordId) ?? {}), ...fields })
        const version = (world.versions.get(recordId) ?? 1) + 1
        world.versions.set(recordId, version)
        updated.push({ recordId, version })
        // What a record write sets off in the same stretch: an automation that fires on it.
        world.afterPatch?.(recordId)
      }
      return { updated }
    },
  }
  const bridge = new YjsRecordBridge(
    sync,
    recordWriter as never,
    options.wiring ? (options.wiring.getWriteInput as never) : ((async (recordId: string, patch: Record<string, unknown>, actorId: string, _allActorIds: string[], contributions?: YjsContribution[]) => {
      if (world.builderReturnsNothing) return null as never
      // The gate of the write-input builder: every field is checked against each actor that changed
      // it; without contribution records, against the primary actor of the merged write.
      const writers = new Map<string, Set<string>>()
      for (const contribution of contributions ?? []) {
        for (const fieldId of contribution.fieldIds) writers.set(fieldId, (writers.get(fieldId) ?? new Set<string>()).add(contribution.actorId))
      }
      for (const fieldId of Object.keys(patch)) {
        for (const writer of writers.get(fieldId) ?? [actorId]) {
          if (world.forbiddenFields.get(writer)?.has(fieldId)) throw new FieldWritePermissionDeniedError()
        }
      }
      return {
        actorId, sheetId: 'sheet-1', access: { authenticatedTenantId: adapter.contributionOrganization(contributions) },
        changesByRecord: new Map([[recordId, Object.entries(patch).map(([fieldId, value]) => ({ fieldId, value }))]]),
      } as never
    }) as never),
    { mergeWindowMs: options.mergeWindowMs ?? 60, maxDelayMs: 400, ...(options.bridgeOptions ?? {}) },
    (socketId) => adapter.getSocketUserId(socketId),
  )
  adapter.setTokenVerifier(async (token) => (token.startsWith('token:') ? token.slice('token:'.length) : null))
  adapter.setAuthChecker(async (userId) => {
    await permissionRead(world, userId)
    return {
      canRead: !world.noReadUsers.has(userId),
      canWrite: !world.readOnlyUsers.has(userId) && !world.noReadUsers.has(userId),
      canReadAllFields: !world.maskedUsers.has(userId),
    }
  })
  adapter.setFieldWriteChecker(async (userId, _recordId, fieldIds) => {
    if (world.fieldCheckUnknownFor.has(userId)) return 'unknown'
    await permissionRead(world, userId)
    return !fieldIds.some((fieldId) => world.forbiddenFields.get(userId)?.has(fieldId))
  })
  if (options.wiring) {
    adapter.setAuthChecker(options.wiring.authChecker as never)
    adapter.setFieldWriteChecker(options.wiring.fieldWriteChecker as never)
  }
  bridge.setContributionChecker((recordId, contribution) => adapter.checkContribution(recordId, contribution))
  const invalidate = createYjsInvalidator({ bridge, syncService: sync, adapter })
  sync.setSelfInvalidator(invalidate)
  adapter.setConflictHandler((recordId) => { void invalidate([recordId]).catch(() => undefined) })
  // As the start-up code does: the catch-up is built, and attached to both of its entries only
  // when the switch is on.
  const catchUp = createYjsCatchUp({ sync, bridge, adapter })
  if (YJS_CATCH_UP_ENABLED) sync.setCatchUp(catchUp)
  if (YJS_CATCH_UP_ENABLED) bridge.setCatchUp(catchUp)
  sync.setActivityProbe((recordId) => bridge.hasPendingRecord(recordId))
  sync.setWriteProbe((recordId) => bridge.hasRunningWrite(recordId))
  bridge.setRefusalHandler(createUnsuccessfulWriteHandler(invalidate))
  adapter.setBridge(bridge)

  let harness: ProtectionHarness | null = null
  if (options.protectedMode !== undefined) {
    harness = createProtectionHarness({ env: options.protectedMode ? { [REVALIDATION]: 'true' } : {}, ...(options.harness ?? {}) })
    adapter.setRealtimeProtection(harness.protection, harness.connections)
    await harness.protection.start()
  }
  const { httpServer, url } = await listen()
  const io = new Server(httpServer)
  adapter.register(io)
  return { world, sync, bridge, adapter, io, httpServer, url, harness, clients: [], invalidate }
}

export async function teardown(s: Stage): Promise<void> {
  for (const client of s.clients) client.close()
  s.harness?.connections.dispose()
  await s.harness?.protection.stop()
  s.bridge.destroy()
  await s.sync.destroy()
  s.io.close()
  await new Promise<void>((resolve) => s.httpServer.close(() => resolve()))
}


export interface Editor {
  socket: ClientSocket
  doc: Y.Doc
  errors: Array<{ code: string; message: string }>
  invalidated: unknown[]
  /** Every answer to a subscription that was taken, in the order it arrived. */
  subscribed: Array<{ recordId: string; generation: string; readOnly?: boolean }>
  /** The names of the events that arrived, in order: the answer to a subscription, sync messages, errors, notices. */
  order: string[]
  received: number[][]
  fields(): Record<string, unknown>
}

export function fieldsOf(doc: Y.Doc): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  for (const [key, value] of doc.getMap('fields')) out[key] = value instanceof Y.Text ? value.toString() : value
  return out
}

/** Connects, subscribes and completes the initial sync; local changes are NOT sent automatically. */
export interface EditorOptions {
  expectSubscribed?: boolean
  /** The copy this client already holds; a new, empty one when left out. */
  doc?: Y.Doc
  /** What the subscription carries next to the record. Left out: this protocol version, and a client that holds nothing. */
  subscribe?: Record<string, unknown>
  /** Subscribe only: the sync steps of this client are left to the test. */
  subscribeOnly?: boolean
}

export async function editor(s: Stage, userId: string, options: EditorOptions = {}): Promise<Editor> {
  const socket = connectClient(`${s.url}/yjs`, `token:${userId}`)
  s.clients.push(socket)
  await once(socket, 'connect')
  const doc = options.doc ?? new Y.Doc()
  const self: Editor = { socket, doc, errors: [], invalidated: [], subscribed: [], order: [], received: [], fields: () => fieldsOf(doc) }
  socket.on('yjs:error', (error: { code: string; message: string }) => { self.order.push('yjs:error'); self.errors.push(error) })
  socket.on('yjs:invalidated', (payload: unknown) => { self.order.push('yjs:invalidated'); self.invalidated.push(payload) })
  socket.on('yjs:subscribed', (payload: { recordId: string; generation: string }) => { self.order.push('yjs:subscribed'); self.subscribed.push(payload) })
  socket.on('yjs:update', ({ data }: { data: number[] }) => {
    self.received.push(data)
    Y.applyUpdate(doc, new Uint8Array(data), 'remote')
  })
  let synced = false
  socket.on('yjs:message', ({ data }: { data: number[] }) => {
    self.order.push('yjs:message')
    if (options.subscribeOnly) return
    const decoder = decoding.createDecoder(new Uint8Array(data))
    decoding.readVarUint(decoder)
    const reply = encoding.createEncoder()
    encoding.writeVarUint(reply, 0)
    const type = syncProtocol.readSyncMessage(decoder, reply, doc, 'remote')
    if (type === syncProtocol.messageYjsSyncStep2) synced = true
    // The reply to the first sync step of the server is the second step of this client: empty for a
    // client that holds nothing, and what the server does not have for one that holds a copy.
    if (encoding.length(reply) > 1) socket.emit('yjs:message', { recordId: RECORD, data: Array.from(encoding.toUint8Array(reply)) })
  })
  socket.emit('yjs:subscribe', { recordId: RECORD, ...(options.subscribe ?? { protocol: 1, generation: null }) })
  if (options.expectSubscribed === false) {
    await until(() => self.errors.length > 0 || self.invalidated.length > 0)
    return self
  }
  if (options.subscribeOnly) {
    await until(() => self.subscribed.length > 0 && self.order.includes('yjs:message'))
    return self
  }
  // Ask for the document state with the first sync step of this client.
  await until(() => s.sync.getDoc(RECORD) !== undefined)
  await settle(20)
  const step1 = encoding.createEncoder()
  encoding.writeVarUint(step1, 0)
  syncProtocol.writeSyncStep1(step1, doc)
  socket.emit('yjs:message', { recordId: RECORD, data: Array.from(encoding.toUint8Array(step1)) })
  await until(() => synced, 2000, `initial sync of ${userId}`)
  return self
}

/** Makes a local change and returns the update that carries it. */
export function change(target: Editor, fieldId: string, value: string): Uint8Array {
  const before = Y.encodeStateVector(target.doc)
  const fields = target.doc.getMap('fields')
  target.doc.transact(() => {
    const text = new Y.Text()
    text.insert(0, value)
    fields.set(fieldId, text)
  }, 'local')
  return Y.encodeStateAsUpdate(target.doc, before)
}

export function sendUpdate(target: Editor, update: Uint8Array): void {
  target.socket.emit('yjs:update', { recordId: RECORD, data: Array.from(update) })
}

export function sendAsSyncMessage(target: Editor, update: Uint8Array, form: 'step2' | 'update'): void {
  const encoder = encoding.createEncoder()
  encoding.writeVarUint(encoder, 0)
  encoding.writeVarUint(encoder, form === 'step2' ? syncProtocol.messageYjsSyncStep2 : syncProtocol.messageYjsUpdate)
  encoding.writeVarUint8Array(encoder, update)
  target.socket.emit('yjs:message', { recordId: RECORD, data: Array.from(encoding.toUint8Array(encoder)) })
}

/** Asks the server for everything this editor is missing: the first sync step, with its own state. */
export function requestMissing(target: Editor): void {
  const encoder = encoding.createEncoder()
  encoding.writeVarUint(encoder, 0)
  syncProtocol.writeSyncStep1(encoder, target.doc)
  target.socket.emit('yjs:message', { recordId: RECORD, data: Array.from(encoding.toUint8Array(encoder)) })
}

export function shared(s: Stage): Record<string, unknown> {
  const doc = s.sync.getDoc(RECORD)
  return doc ? fieldsOf(doc) : {}
}


/** Appends to the text of a field and returns the update that carries the change. */
export function append(target: Editor, fieldId: string, suffix: string): Uint8Array {
  const before = Y.encodeStateVector(target.doc)
  const text = target.doc.getMap('fields').get(fieldId) as Y.Text
  target.doc.transact(() => { text.insert(text.length, suffix) }, 'local')
  return Y.encodeStateAsUpdate(target.doc, before)
}

/** Makes every installation read undecidable: the instance leaves the row it was in until `resume`. */
export async function pause(s: Stage): Promise<void> {
  if (!s.harness) throw new Error('stage has no protection harness')
  s.harness.facts.installation = { strictScope: { state: 'unknown' }, enablement: { state: 'unknown' } }
  await s.harness.protection.refresh()
}

export async function resume(s: Stage): Promise<void> {
  if (!s.harness) throw new Error('stage has no protection harness')
  s.harness.facts.installation = {
    strictScope: { state: 'never-installed' },
    enablement: { state: 'never-installed', definedInThisBuild: false },
  }
  await s.harness.protection.refresh()
}
