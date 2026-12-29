import { getYjsRecordOwner, matchesYjsNotice, type YjsRecordIncarnation } from './yjs-record-incarnation'
import * as Y from 'yjs'
import * as syncProtocol from 'y-protocols/sync'
import * as encoding from 'lib0/encoding'
import * as decoding from 'lib0/decoding'
import type { Server as SocketServer, Socket, Namespace } from 'socket.io'
import { YjsDocHeldElsewhereError, type YjsSyncService } from './yjs-sync-service'
import type { YjsContribution, YjsRecordBridge } from './yjs-record-bridge'
import { baselineRealtimeProtection, type RealtimeProtection } from '../realtime-authz/protection'
import { realtimeHandshakeError, type CurrentAnswer, type ProtectedConnections } from '../realtime-authz/protected-connections'
import { bindingKey, type RealtimeSessionBinding } from '../realtime-authz/session-binding'
import { isMultiOrgStrict } from '../org/multi-org-mode'
import { cellInputError } from '../multitable/cell-input'
import { canEditWhileLocked } from '../multitable/record-lock'
import { mergeVisibilityOf, type YjsMergeVisibility } from './yjs-merge-visibility'

// Message types
const MSG_SYNC = 0
// REST invalidations can arrive after an ID was reused. Keep the notification room tied to
// the actual document; the ordinary record room still carries sync and presence messages.
function incarnationRoom(owner: YjsRecordIncarnation): string {
  return `yjs-owner:${JSON.stringify([owner.recordId, owner.incarnation])}`
}
function generationRoom(owner: YjsRecordIncarnation, epoch: string, version: number): string {
  return `yjs-epoch:${JSON.stringify([owner.recordId, owner.incarnation, epoch, version])}`
}
// const MSG_AWARENESS = 1  // Not used in POC

export type YjsRecordAccess = { canRead: boolean; canWrite: boolean; canReadAllFields?: boolean; recordIncarnation?: string | null }

/**
 * Callback to check if a user has access to a record.
 * Returns { canRead, canWrite }, or null if record doesn't exist, or 'unknown' when the facts could
 * not be read. 'unknown' (and a checker that rejects) is neither a yes nor a no: nothing is served on
 * it, and nothing is concluded from it.
 */
export type YjsAuthChecker = (
  userId: string,
  recordId: string,
  authenticatedTenantId?: string,
) => Promise<YjsRecordAccess | null | 'unknown'>

/**
 * Callback that says whether realtime editing is offered for a record at all, whoever asks. Asked
 * when a subscription is made, after the subscriber was found to have read access. A checker that
 * rejects is taken as "not offered".
 */
export type YjsOfferChecker = (recordId: string) => Promise<boolean>

/**
 * Callback to verify a JWT token and return the trusted userId.
 * Returns null if token is invalid/expired.
 */
export type YjsTokenVerifier = (token: string) => Promise<string | null>

export type YjsPresenceUser = {
  id: string
  fieldIds: string[]
}

export type YjsPresenceSnapshot = {
  recordId: string
  activeCount: number
  users: YjsPresenceUser[]
}

/**
 * The version of the record document protocol. A subscription names it, and one that names
 * another, or none, is refused with `CLIENT_OUTDATED`: the page was loaded before this version.
 */
export const YJS_PROTOCOL_VERSION = 1

/**
 * What a subscription carries next to the record: the protocol version, and the generation the
 * copy of the document on the client was made under. `null` says the client holds nothing of the
 * document yet.
 */
export type YjsSubscribePayload = { recordId: string; protocol: number; generation: string | null }

/** Sent when a subscription is taken, before the first sync step: the generation of the shared document. */
/**
 * `readOnly` is true when the record is locked and this subscriber is neither its locker nor its
 * creator: what it sends is not taken, so the page shows the record without letting it be edited.
 */
export type YjsSubscribedPayload = { recordId: string; generation: string; readOnly: boolean }

export type YjsInvalidatedPayload = {
  recordId: string
  /**
   * `reopen`: the copy this connection holds is not the shared document: the document was ended,
   * or the copy was made under another generation. The client drops it and opens the record
   * again with a new document.
   * `resync`: the document is still the shared one, but a change did not reach this subscriber;
   * it stays subscribed and asks for what it is missing with a first sync step.
   * `refused`: a change of this connection was not taken. The client drops its copy and does not
   * open the record again by itself.
   * `locked`: a change of this connection was not taken because the record is locked and the sender
   * is neither its locker nor its creator. The client drops its copy, shows the record without
   * letting it be edited, and opens it again once.
   */
  reason: 'reopen' | 'resync' | 'refused' | 'locked'
}

/**
 * Fresh write check for one user on one record: may this user write the record and every one of
 * these fields right now? Called for every write, never answered from a value cached at subscribe.
 */
export type YjsFieldWriteChecker = (
  userId: string, recordId: string, fieldIds: string[], fieldTypes?: Map<string, string>, authenticatedTenantId?: string,
) => Promise<boolean | 'unknown'>

/** allowed / denied by an authoritative fact / unknown: the facts could not be read or nothing is served. */
export type YjsWriteVerdict = 'allowed' | 'denied' | 'unknown'

export interface YjsWebSocketAdapterOptions {
  /** Delay between two attempts to process an incoming change whose check could not be answered. */
  heldUpdateRetryMs?: number
  /** How long an incoming change is held for an answer before it is refused visibly. */
  heldUpdateMaxMs?: number
  /**
   * How many incoming changes of one user to one record may wait, over all connections of that
   * user; further ones are refused visibly. There is no bound shared between users: whatever one
   * user has waiting never makes a change of another user be refused.
   */
  heldUpdateMaxQueued?: number
  /** How long the attribution of a closed connection is kept when no write of it is waiting. */
  contributorRetentionMs?: number
  /** How long a namespace handshake may wait while handshakes are held; then it is refused as transient. */
  heldHandshakeMaxMs?: number
  /** How many namespace handshakes may wait at once; further ones are refused as transient. */
  heldHandshakeMaxWaiting?: number
}

/** Below the time after which the transport closes a client that has joined no namespace. */
export const DEFAULT_HELD_HANDSHAKE_MAX_MS = 20_000
export const DEFAULT_HELD_HANDSHAKE_MAX_WAITING = 1_000
export const DEFAULT_HELD_UPDATE_RETRY_MS = 250
export const DEFAULT_HELD_UPDATE_MAX_MS = 30_000
export const DEFAULT_HELD_UPDATE_MAX_QUEUED = 512
export const DEFAULT_CONTRIBUTOR_RETENTION_MS = 60_000

/** What is known about the sender of an incoming change at the moment the change arrives. */
interface ArrivalContext {
  userId: string | undefined
  binding: RealtimeSessionBinding | null
  subscribed: boolean
  arrivedAt: number
  /** The shared document at arrival: the generation this change was made against. */
  doc: Y.Doc | undefined
  /** The generation the subscription of the sender was answered with, as it was at arrival. */
  subscribedGeneration: string | undefined
}

/**
 * What an incoming update would change, found by applying it to an isolated copy of the shared
 * document. `fields` lists the record fields it touches; `undeterminable` is an update whose
 * effect cannot be attributed to record fields (it depends on state the document does not have, or
 * it changes something other than the fields of the record).
 */
export type StagedYjsUpdate =
  | { kind: 'noop' }
  | { kind: 'fields'; fieldIds: string[] }
  | { kind: 'undeterminable' }
  | { kind: 'invalid' }

/** Whether an update carries nothing: no structure and no deletion. One that cannot be read does not count as empty. */
export function isEmptyYjsUpdate(update: Uint8Array): boolean {
  try {
    const decoded = Y.decodeUpdate(update)
    return decoded.structs.length === 0 && decoded.ds.clients.size === 0
  } catch {
    return false
  }
}

/** Whether the state vector the decoder stands at names no client. One that cannot be read does not count as empty. */
export function isEmptyYjsStateVector(decoder: decoding.Decoder): boolean {
  try {
    return Y.decodeStateVector(decoding.readVarUint8Array(decoder)).size === 0
  } catch {
    return false
  }
}

export function stageYjsUpdate(doc: Y.Doc, update: Uint8Array, fieldTypes?: ReadonlyMap<string, string>): StagedYjsUpdate {
  const staging = new Y.Doc()
  try {
    Y.applyUpdate(staging, Y.encodeStateAsUpdate(doc), 'staging-base')
    const fields = staging.getMap('fields')
    const fieldIds = new Set<string>()
    let changed = false
    let determinable = true
    staging.on('afterTransaction', (transaction: Y.Transaction) => {
      if (transaction.origin !== 'staged-update') return
      for (const [type, keys] of transaction.changed) {
        changed = true
        if ((type as unknown) === fields) {
          for (const key of keys) {
            if (typeof key === 'string') fieldIds.add(key)
            else determinable = false
          }
          continue
        }
        // A text value stored directly under a field key; anything nested deeper is not a field.
        const item = (type as unknown as { _item?: { parentSub?: string | null } | null })._item
        if (type instanceof Y.Text && (type.parent as unknown) === fields && typeof item?.parentSub === 'string') {
          fieldIds.add(item.parentSub)
          continue
        }
        determinable = false
      }
    })
    Y.applyUpdate(staging, update, 'staged-update')
    const store = staging.store as unknown as { pendingStructs?: unknown; pendingDs?: unknown }
    if (store.pendingStructs || store.pendingDs) return { kind: 'undeterminable' }
    if (!determinable) return { kind: 'undeterminable' }
    if (!changed) return { kind: 'noop' }
    if (fieldTypes) {
      for (const id of fieldIds) {
        const value = fields.get(id)
        const input = value instanceof Y.AbstractType ? value.toJSON() : value
        if (cellInputError(fieldTypes.get(id) ?? '', input)) return { kind: 'invalid' }
      }
    }
    return { kind: 'fields', fieldIds: [...fieldIds].sort() }
  } catch {
    return { kind: 'undeterminable' }
  } finally {
    staging.destroy()
  }
}

type SocketPresenceState = {
  userId: string
  fieldId: string | null
}

export class YjsWebSocketAdapter {
  private bridge: YjsRecordBridge | null = null
  private authChecker: YjsAuthChecker | null = null
  private offerChecker: YjsOfferChecker | null = null
  private conflictHandler: ((recordId: string) => void) | null = null
  private tokenVerifier: YjsTokenVerifier | null = null
  private namespace: Namespace | null = null
  private fieldWriteChecker: YjsFieldWriteChecker | null = null
  // Realtime protection. With the baseline protection (the default) the handshake and the read
  // paths are the pre-existing ones.
  private protection: RealtimeProtection = baselineRealtimeProtection
  private connections: ProtectedConnections | null = null
  /** One change at a time per sender and record, in the order the sender sent them. */
  private recordWriteQueues = new Map<string, Promise<void>>()
  /**
   * Who each contributing connection was bound to, kept after the connection closed so a pending
   * write can still be attributed and re-checked when it is persisted.
   */
  private contributors = new Map<string, { userId: string; binding: RealtimeSessionBinding | null; closedAt: number | null }>()
  private readonly heldUpdateRetryMs: number
  private readonly heldUpdateMaxMs: number
  private readonly heldUpdateMaxQueued: number
  /** Changes of one connection to one record that are waiting or being processed, by queue key. */
  private queuedBySender = new Map<string, number>()
  /** Changes of one user to one record that are waiting or being processed, over all its connections. */
  private queuedByUser = new Map<string, number>()
  /** The number of the last change put into each sender queue. */
  private lastQueuedNumber = new Map<string, number>()
  /**
   * A sender that was told its copy of a record is void: its changes up to this number are not
   * processed any more. Changes it sends after it has reopened the record have higher numbers.
   */
  private endedUpTo = new Map<string, number>()
  private readonly contributorRetentionMs: number
  private readonly heldHandshakeMaxMs: number
  private readonly heldHandshakeMaxWaiting: number
  /** Namespace handshakes waiting for the next decision; each is settled exactly once. */
  private readonly heldHandshakes = new Set<(outcome: 'decided' | 'expired' | 'gone') => void>()

  /** Per-socket verified userId (from JWT, not from client query) */
  private socketUserId = new Map<string, string>()

  /** Per-socket permission cache: socket.id → recordId → canWrite */
  private socketPermissions = new Map<string, Map<string, boolean>>()
  /**
   * Set at the first step of an orderly stop of the process. From then on no subscription is
   * taken: it is not answered, and the page that asked edits the ordinary way. A connection that
   * is subscribed goes on as before: its changes are checked, applied, stored and written.
   */
  private closing = false
  /**
   * Set at the cut of an orderly stop, after every subscriber was told that its copy is no longer
   * taken. From then on no change is applied, and one that still arrives is answered as the change
   * of a connection that is not subscribed. Nothing is dropped without a word.
   */
  private stopping = false
  /**
   * Subscriptions that said the client holds nothing of the document, by connection, until the
   * state of the shared document has been handed to that connection. Until then nothing with
   * content is taken from it: such a client has nothing of its own to bring.
   */
  private emptyClaims = new Map<string, Set<string>>()
  /**
   * The generation each subscription was answered with, by connection and record. The copy a
   * client holds belongs to that generation. A change, or a request for the document, that comes
   * from a subscription of another generation than the record document has now is not taken: the
   * connection is told to open the record again. This holds however the generation changed, also
   * where the connection has not yet acted on the notice it was sent.
   */
  private subscribedGenerations = new Map<string, Map<string, string>>()
  /** How often a subscription that claimed to hold nothing sent something with content. A count only. */
  private emptyClaimViolations = 0

  /** Per-record presence state: recordId → socketId → { userId, fieldId } */
  private recordPresence = new Map<string, Map<string, SocketPresenceState>>()

  constructor(private syncService: YjsSyncService, options: YjsWebSocketAdapterOptions = {}) {
    this.heldUpdateRetryMs = options.heldUpdateRetryMs ?? DEFAULT_HELD_UPDATE_RETRY_MS
    this.heldUpdateMaxMs = options.heldUpdateMaxMs ?? DEFAULT_HELD_UPDATE_MAX_MS
    this.heldUpdateMaxQueued = options.heldUpdateMaxQueued ?? DEFAULT_HELD_UPDATE_MAX_QUEUED
    this.contributorRetentionMs = options.contributorRetentionMs ?? DEFAULT_CONTRIBUTOR_RETENTION_MS
    this.heldHandshakeMaxMs = options.heldHandshakeMaxMs ?? DEFAULT_HELD_HANDSHAKE_MAX_MS
    this.heldHandshakeMaxWaiting = options.heldHandshakeMaxWaiting ?? DEFAULT_HELD_HANDSHAKE_MAX_WAITING
  }

  /** Attach bridge for Y.Text → RecordWriteService patching. */
  setBridge(bridge: YjsRecordBridge): void {
    this.bridge = bridge
  }

  /** Attach auth checker for record-level access control. */
  setAuthChecker(checker: YjsAuthChecker): void {
    this.authChecker = checker
  }

  /**
   * Attach what ends a record document for everybody when a change conflicts with a value the
   * server took in from the record: the invalidation every authoritative write runs.
   */
  setConflictHandler(handler: (recordId: string) => void): void {
    this.conflictHandler = handler
  }

  /** Attach the check of whether realtime editing is offered for a record. */
  setOfferChecker(checker: YjsOfferChecker): void {
    this.offerChecker = checker
  }

  /** Attach the fresh per-write check of record and field write access. */
  setFieldWriteChecker(checker: YjsFieldWriteChecker): void {
    this.fieldWriteChecker = checker
  }

  /**
   * Attaches realtime protection. In protected mode the namespace handshake binds the connection to
   * its session, every message re-reads that session, and every send to a record room passes the
   * delivery boundary of `connections`.
   */
  setRealtimeProtection(protection: RealtimeProtection, connections: ProtectedConnections): void {
    this.protection = protection
    this.connections = connections
    connections.onSweep(() => this.sweepSubscriptions())
    protection.subscribe((event) => {
      if (event.type === 'decision' && event.decision.ordinaryHandshake !== 'hold') {
        // Handshakes are no longer held: every waiting one goes on and is judged by the new decision.
        for (const settle of [...this.heldHandshakes]) settle('decided')
      }
      if (event.type !== 'decision' || !this.namespace || !this.connections || !this.isProtected()) return
      for (const socket of this.namespace.sockets.values()) this.adoptSocket(socket, true)
      if (event.decision.established === 'terminate') {
        this.connections.endAll({ code: 'REALTIME_UNAVAILABLE', retry: true })
        return
      }
      void this.connections.sweep()
    })
  }

  private isProtected(): boolean {
    return this.connections !== null && (this.protection.mode() !== 'baseline' || isMultiOrgStrict())
  }

  private handshakesHeld(): boolean {
    return this.isProtected() && this.protection.decision().ordinaryHandshake === 'hold'
  }

  /** How many namespace handshakes are waiting right now. */
  heldHandshakeCount(): number {
    return this.heldHandshakes.size
  }

  /**
   * Keeps a namespace handshake waiting while handshakes are held. The connection is not a member
   * of the namespace meanwhile, so nothing can be served to it. Resolves `decided` when a decision
   * that no longer holds handshakes is there, `expired` after the bound or when too many are
   * waiting, and `gone` when the client went away first.
   */
  private waitWhileHandshakesHeld(socket: Socket, remainingMs: number): Promise<'decided' | 'expired' | 'gone'> {
    if (remainingMs <= 0 || this.heldHandshakes.size >= this.heldHandshakeMaxWaiting) return Promise.resolve('expired')
    return new Promise((resolve) => {
      const conn = (socket as unknown as { conn?: { once?: (event: string, handler: () => void) => void; off?: (event: string, handler: () => void) => void } }).conn
      const onClose = (): void => settle('gone')
      const timer = setTimeout(() => settle('expired'), remainingMs)
      timer.unref?.()
      const settle = (outcome: 'decided' | 'expired' | 'gone'): void => {
        if (!this.heldHandshakes.delete(settle)) return
        clearTimeout(timer)
        conn?.off?.('close', onClose)
        resolve(outcome)
      }
      this.heldHandshakes.add(settle)
      conn?.once?.('close', onClose)
    })
  }

  /**
   * Idle pass over record subscriptions: a connection that stays subscribed without any traffic is
   * still taken out of the record once its user may no longer read it.
   */
  private async sweepSubscriptions(): Promise<void> {
    if (!this.namespace || !this.connections || !this.isProtected() || !this.authChecker) return
    for (const room of [...this.namespace.adapter.rooms.keys()]) {
      if (!room.startsWith('yjs:')) continue
      const recordId = room.slice('yjs:'.length)
      const members = this.localRoomSockets(room)
      if (members.length === 0) continue
      await this.connections.sweepResources(members, {
        resourceCheck: this.recordReadCheck(recordId),
        onResourceDenied: (socket) => this.dropSubscription(socket as Socket, recordId),
      })
    }
  }

  private adoptSocket(socket: Socket, established = false): void {
    this.connections?.register(socket, {
      onAdmitted: (admitted, binding) => {
        this.socketUserId.set(admitted.id, binding.userId)
      },
    }, { established })
  }

  /** The verified user of a connection for this message; in protected mode its session is read again. */
  private async currentUser(socket: Socket): Promise<{ userId: string; binding: RealtimeSessionBinding | null } | null> {
    if (this.isProtected() && this.connections) {
      this.adoptSocket(socket)
      const binding = await this.connections.ensureCurrent(socket)
      return binding ? { userId: binding.userId, binding } : null
    }
    const userId = this.socketUserId.get(socket.id)
    return userId ? { userId, binding: null } : null
  }

  /**
   * Read access of one user to one record, read now. 'unknown' when the facts could not be read.
   */
  private async readAccess(userId: string, recordId: string, binding: RealtimeSessionBinding | null): Promise<YjsRecordAccess | null | 'unknown'> {
    const strict = isMultiOrgStrict()
    if (strict && (!this.authChecker || !binding?.organizationId)) return null
    if (!this.authChecker) return { canRead: true, canWrite: true }
    try {
      return strict ? await this.authChecker(userId, recordId, binding?.organizationId ?? undefined) : await this.authChecker(userId, recordId)
    } catch {
      return 'unknown'
    }
  }

  /** Whether realtime editing is offered for a record. What cannot be told is not offered. */
  private async isOffered(recordId: string): Promise<boolean> {
    if (!this.offerChecker) return true
    try {
      return (await this.offerChecker(recordId)) === true
    } catch {
      return false
    }
  }

  private localRoomSockets(room: string): Socket[] {
    if (!this.namespace) return []
    const ids = this.namespace.adapter.rooms.get(room)
    if (!ids) return []
    const sockets: Socket[] = []
    for (const id of ids) {
      const socket = this.namespace.sockets.get(id)
      if (socket) sockets.push(socket)
    }
    return sockets
  }

  private dropSubscription(socket: Socket, recordId: string): void {
    this.endQueuedChanges(recordId, socket.id)
    this.leaveRecordRooms(socket, recordId)
    this.socketPermissions.get(socket.id)?.delete(recordId)
    this.emptyClaims.get(socket.id)?.delete(recordId)
    this.subscribedGenerations.get(socket.id)?.delete(recordId)
    socket.emit('yjs:error', { recordId, code: 'FORBIDDEN', message: 'No read access' })
    if (this.removePresence(recordId, socket.id)) this.emitPresence(recordId)
  }

  /**
   * The read check the delivery boundary runs for one recipient of content of a record: whether the
   * user the connection is bound to may read the record, every field of it, right now.
   */
  private recordReadCheck(recordId: string): (binding: RealtimeSessionBinding) => Promise<boolean> {
    return async (binding) => {
      const access = await this.readAccess(binding.userId, recordId, binding)
      // Not answered: withheld from this recipient; it is not a refusal.
      if (access === 'unknown') throw new Error('read access not answered')
      return Boolean(access && access.canRead && access.canReadAllFields !== false)
    }
  }

  /**
   * Sends one sync message built from the shared document to the connection that asked for it.
   * Baseline: the message is built and sent at once. Protected: it leaves through the delivery
   * boundary like every other content of the record, so the same checks run in the same order as
   * for a send to the room, and `build` runs only when all of them held, right before the send.
   * `build` returns the bytes of the message, or null when there is nothing to send.
   */
  private async sendToRequester(socket: Socket, recordId: string, build: () => number[] | null): Promise<void> {
    const send = (): void => {
      const data = build()
      if (data) socket.emit('yjs:message', { recordId, data })
    }
    if (!this.isProtected() || !this.connections) {
      send()
      return
    }
    const room = `yjs:${recordId}`
    await this.connections.deliver([socket], send, {
      resourceCheck: this.recordReadCheck(recordId),
      onResourceDenied: (denied) => this.dropSubscription(denied as Socket, recordId),
      stillSubscribed: (member) => (member as Socket).rooms.has(room),
    }).catch(() => undefined)
  }

  /**
   * Sends to the room of a record. Baseline: the pre-existing room emit. Protected: every recipient
   * is checked again for the session it is bound to and for read access to the record.
   */
  private emitToRecordRoom(recordId: string, event: string, payload: unknown, except?: Socket): void {
    if (!this.namespace) return
    const room = `yjs:${recordId}`
    if (!this.isProtected() || !this.connections) {
      if (except) except.to(room).emit(event, payload)
      else this.namespace.to(room).emit(event, payload)
      return
    }
    const members = this.localRoomSockets(room).filter((socket) => socket !== except)
    const served = new Set<Socket>()
    const presence = event === 'yjs:presence' && isMultiOrgStrict() ? new Map<string, YjsPresenceSnapshot>() : null
    void this.connections.deliver(members, (socket, binding) => {
      served.add(socket as Socket)
      let message = payload
      if (presence && binding.organizationId) {
        // A previous subscriber may still be awaiting its sweep when a new organization opens the record.
        const snapshot = presence.get(binding.organizationId) ?? this.getPresenceSnapshot(recordId, binding.organizationId)
        presence.set(binding.organizationId, snapshot)
        message = snapshot
      }
      socket.emit(event, message)
    }, {
      resourceCheck: this.recordReadCheck(recordId),
      onResourceDenied: (socket) => this.dropSubscription(socket as Socket, recordId),
      stillSubscribed: (socket) => (socket as Socket).rooms.has(room),
    }).catch(() => undefined).then(() => {
      // A subscriber that did not get a change of the document is behind the shared document. It
      // is told so instead of being left behind in silence. It stays subscribed: whether it may
      // still read is not known, and what it asks for next is checked like every other request.
      if (event !== 'yjs:update') return
      if (isMultiOrgStrict()) {
        this.notifyCurrent(recordId, members.filter(member => !served.has(member) && member.rooms.has(room)), 'resync')
        return
      }
      for (const member of members) {
        if (served.has(member) || !member.connected || !member.rooms.has(room)) continue
        member.emit('yjs:invalidated', { recordId, reason: 'resync' } satisfies YjsInvalidatedPayload)
      }
    })
  }

  private retireContributor(socketId: string): void {
    const now = Date.now()
    const entry = this.contributors.get(socketId)
    if (entry) entry.closedAt = now
    for (const [id, contributor] of this.contributors) {
      if (contributor.closedAt === null || now - contributor.closedAt <= this.contributorRetentionMs) continue
      // A write this connection contributed to may still be waiting for its re-check: the
      // attribution is kept until that write has been written or refused.
      if (this.bridge?.hasPendingOrigin(id)) continue
      this.contributors.delete(id)
    }
  }

  /** A merged write belongs to the original bindings, even after the sending sockets close. */
  contributionOrganization(contributions?: readonly YjsContribution[]): string | undefined {
    let organizationId: string | undefined
    for (const { originId, actorId } of contributions ?? []) {
      if (!originId) return undefined
      const binding = this.contributors.get(originId)?.binding
      if (!binding?.organizationId || binding.userId !== actorId) return undefined
      if (organizationId && organizationId !== binding.organizationId) return undefined
      organizationId = binding.organizationId
    }
    return organizationId
  }

  /**
   * Re-check of one contribution right before a merged write is persisted (attach it to the bridge
   * with `setContributionChecker`). The contributor must still be attributable to the connection the
   * changes arrived on, must still be allowed to write the record and each field it changed, and in
   * protected mode the session it was bound to must still be current.
   *
   * The answer is three-valued. `denied` is returned only for an authoritative fact; a read that
   * failed, an instance that is not serving and a session that could not be read are `unknown`.
   */
  async checkContribution(recordId: string, contribution: YjsContribution): Promise<YjsWriteVerdict> {
    if (contribution.originId === null) return 'denied'
    const contributor = this.contributors.get(contribution.originId)
    if (!contributor || contributor.userId !== contribution.actorId) return 'denied'
    const write = await this.mayWrite(contributor.userId, recordId, contribution.fieldIds, contributor.binding)
    if (write !== 'allowed') return write
    if (!this.isProtected()) return 'allowed'
    return this.sessionVerdict(contributor.binding ?? this.liveBinding(contribution.originId))
  }

  private liveBinding(socketId: string): RealtimeSessionBinding | null {
    const socket = this.namespace?.sockets.get(socketId)
    return socket && this.connections ? this.connections.bindingOf(socket) : null
  }

  /** Session facts of a binding, read now, without touching any connection. */
  private async sessionVerdict(binding: RealtimeSessionBinding | null): Promise<YjsWriteVerdict> {
    // Not serving, or no session to read yet: nothing can be told either way.
    if (this.protection.decision().established !== 'revalidate' || !binding) return 'unknown'
    let result
    try {
      result = await this.protection.authorize([binding])
    } catch {
      return 'unknown'
    }
    const verdict = result.verdicts.get(bindingKey(binding))
    if (verdict?.state === 'denied') return 'denied'
    return result.serving && verdict?.state === 'allowed' ? 'allowed' : 'unknown'
  }

  /** Check the record and fields for the original sender on arrival and before saving. */
  private async mayWrite(
    userId: string, recordId: string, fieldIds: string[], binding: RealtimeSessionBinding | null, fieldTypes?: Map<string, string>,
  ): Promise<YjsWriteVerdict> {
    const strict = isMultiOrgStrict()
    if (strict && (!binding?.organizationId || !this.protection.decision().listenerRequired || !this.authChecker || !this.fieldWriteChecker)) return 'denied'
    if (!this.authChecker) return 'allowed'
    try {
      const access = await this.readAccess(userId, recordId, binding)
      if (access === 'unknown') return 'unknown'
      if (!access || !access.canWrite) return 'denied'
      if (this.fieldWriteChecker) {
        const fields = strict
          ? await this.fieldWriteChecker(userId, recordId, fieldIds, fieldTypes, binding?.organizationId ?? undefined)
          : await this.fieldWriteChecker(userId, recordId, fieldIds, fieldTypes)
        if (fields === 'unknown') return 'unknown'
        if (fields !== true) return 'denied'
      }
      return 'allowed'
    } catch {
      return 'unknown'
    }
  }

  private queueKeyOf(recordId: string, socketId: string): string {
    return `${recordId}\u0000${socketId}`
  }

  /**
   * One change at a time per connection and record, in the order that connection sent them. The
   * changes of different connections do not wait for each other: a change that is held was never
   * relayed, so no change of anybody else can depend on it. How many may wait is counted per user
   * and record, over all connections of the user, and for nobody else. Returns the number of the
   * queued change, or null when this user already has as many waiting as it may.
   */
  private enqueueWrite(recordId: string, socketId: string, userKey: string, work: (number: number) => Promise<void>): number | null {
    const key = this.queueKeyOf(recordId, socketId)
    const ownerKey = `${recordId}\u0000${userKey}`
    const ofUser = this.queuedByUser.get(ownerKey) ?? 0
    if (ofUser >= this.heldUpdateMaxQueued) return null
    this.queuedByUser.set(ownerKey, ofUser + 1)
    this.queuedBySender.set(key, (this.queuedBySender.get(key) ?? 0) + 1)
    const number = (this.lastQueuedNumber.get(key) ?? 0) + 1
    this.lastQueuedNumber.set(key, number)
    const previous = this.recordWriteQueues.get(key) ?? Promise.resolve()
    const next = previous.then(() => work(number)).catch(() => undefined).finally(() => {
      const leftOfUser = (this.queuedByUser.get(ownerKey) ?? 1) - 1
      if (leftOfUser > 0) this.queuedByUser.set(ownerKey, leftOfUser)
      else this.queuedByUser.delete(ownerKey)
      const leftOfSender = (this.queuedBySender.get(key) ?? 1) - 1
      if (leftOfSender > 0) {
        this.queuedBySender.set(key, leftOfSender)
      } else {
        // The queue is empty: nothing of it is left to end, and its numbering can start over.
        this.queuedBySender.delete(key)
        this.lastQueuedNumber.delete(key)
        this.endedUpTo.delete(key)
      }
      if (this.recordWriteQueues.get(key) === next) this.recordWriteQueues.delete(key)
    })
    this.recordWriteQueues.set(key, next)
    return number
  }

  /** Ends everything this sender has waiting for this record: it was told its copy is void. */
  private endQueuedChanges(recordId: string, socketId: string): void {
    const key = this.queueKeyOf(recordId, socketId)
    const last = this.lastQueuedNumber.get(key)
    if (last !== undefined) this.endedUpTo.set(key, last)
  }

  /** A check of a held change with the time the change has left: past it, the check counts as not answered. */
  private withinHold<T>(arrival: ArrivalContext, check: Promise<T>, notAnswered: T): Promise<T> {
    const remaining = arrival.arrivedAt + this.heldUpdateMaxMs - Date.now()
    if (remaining <= 0) {
      check.catch(() => undefined)
      return Promise.resolve(notAnswered)
    }
    return new Promise<T>((resolve) => {
      let settled = false
      const timer = setTimeout(() => {
        if (settled) return
        settled = true
        resolve(notAnswered)
      }, remaining)
      timer.unref?.()
      check.then(
        (answer) => {
          if (settled) return
          settled = true
          clearTimeout(timer)
          resolve(answer)
        },
        () => {
          if (settled) return
          settled = true
          clearTimeout(timer)
          resolve(notAnswered)
        },
      )
    })
  }

  private readonly subscriptionOwners = new WeakMap<Socket, Map<string, YjsRecordIncarnation>>()

  private leaveRecordRooms(socket: Socket, recordId: string): void {
    const owners = this.subscriptionOwners.get(socket)
    const owner = owners?.get(recordId)
    if (owner) socket.leave(incarnationRoom(owner))
    if (owner?.epoch && owner.openedVersion !== undefined) socket.leave(generationRoom(owner, owner.epoch, owner.openedVersion))
    owners?.delete(recordId)
    socket.leave(`yjs:${recordId}`)
  }

  private subscribedToDoc(socket: Socket, recordId: string, doc?: Y.Doc): boolean {
    if (!doc) return false
    const owner = getYjsRecordOwner(doc)
    const subscribed = this.subscriptionOwners.get(socket)?.get(recordId)
    return !owner || (subscribed !== undefined && subscribed.incarnation === owner.incarnation)
  }

  retireSubscriptions(recordId: string): void {
    if (isMultiOrgStrict()) {
      this.notifyCurrent(recordId, this.localRoomSockets(`yjs:${recordId}`), 'reopen')
      return
    }
    for (const socket of this.localRoomSockets(`yjs:${recordId}`)) this.tellInvalidated(socket, recordId)
  }

  private arrivalOf(socket: Socket, recordId: string): ArrivalContext {
    const doc = this.syncService.getDoc(recordId)
    return {
      userId: this.socketUserId.get(socket.id),
      binding: this.connections ? this.connections.bindingOf(socket) : null,
      subscribed: !this.authChecker || this.socketPermissions.get(socket.id)?.has(recordId) === true,
      arrivedAt: Date.now(),
      doc: this.subscribedToDoc(socket, recordId, doc) ? doc : undefined,
      subscribedGeneration: this.subscribedGenerations.get(socket.id)?.get(recordId),
    }
  }

  /**
   * Whether a change must not be applied because of a value the server took into the document
   * from the record. A change that writes such a field without its writer having seen the value
   * is not applied. Whom that ends the document for is the caller's to say: `sender` before the
   * sender was checked for anything, so that nobody who may not write can end the document for
   * the others; `everybody` once it was, as after any write somebody else made. A change that
   * cannot be attributed is refused. Returns true when the change was dealt with here. With
   * nothing taken in, nothing is looked at.
   */
  private endsOnUnseenMerge(socket: Socket, recordId: string, doc: Y.Doc, update: Uint8Array, ends: 'sender' | 'everybody'): boolean {
    const sync = this.syncService
    if (typeof sync.hasMergeEntries !== 'function' || !sync.hasMergeEntries(recordId)) return false
    const visibility: YjsMergeVisibility = mergeVisibilityOf(doc, update, (fieldId) => sync.mergeEntryOf(recordId, fieldId))
    if (visibility === 'seen') return false
    if (visibility === 'unattributable') {
      this.refuseVisibly(socket, recordId, 'FORBIDDEN', 'Update cannot be attributed to record fields')
      return true
    }
    if (ends === 'everybody' && this.conflictHandler) this.conflictHandler(recordId)
    else this.tellInvalidated(socket, recordId)
    return true
  }

  /**
   * Whether the record is locked for this user: locked, and the user neither its locker nor its
   * creator. The lock is the one the held document knows; the rule is the one the record write uses.
   */
  private lockedFor(recordId: string, userId: string | null): boolean {
    const lock = typeof this.syncService.lockOf === 'function' ? this.syncService.lockOf(recordId) : null
    return lock !== null && lock.locked && !canEditWhileLocked(userId, { lockedBy: lock.lockedBy, createdBy: lock.createdBy })
  }

  /** Whether a subscription that was answered with `generation` is one of the document the record has now. */
  private isCurrentGeneration(recordId: string, generation: string | undefined): boolean {
    return generation !== undefined && generation === this.syncService.generationOf(recordId)
  }

  /**
   * Tells one connection that its copy of a record document is no longer the shared one, and takes
   * it out of the record. The client leaves the document and reopens it from the shared state.
   */
  /**
   * The first step of an orderly stop of the process. Synchronous: from the statement after the
   * call no new subscription is taken. The connections that are subscribed are not touched: what
   * they send is still checked, applied, stored and written, until the cut.
   */
  beginShutdown(): void {
    this.closing = true
  }

  /**
   * The cut of an orderly stop. Synchronous. Every subscriber of every record is told, now and
   * without having sent anything, that its copy is no longer taken: the page drops the copy, does
   * not open the record again, and its cells edit the ordinary way with what they hold. Then no
   * change is applied any more. A change that is being held for an answer, or whose check runs,
   * ends where it is: its sender has just been told. A change that arrives afterwards is answered
   * as not subscribed. Connections are not closed. A second call does nothing.
   */
  endInbound(): void {
    if (this.stopping) return
    this.closing = true
    if (this.namespace) {
      for (const room of [...this.namespace.adapter.rooms.keys()]) {
        if (!room.startsWith('yjs:')) continue
        const recordId = room.slice('yjs:'.length)
        for (const socket of this.localRoomSockets(room)) this.tellInvalidated(socket, recordId, 'refused')
      }
    }
    this.stopping = true
  }

  /** After the cut of an orderly stop nobody is subscribed: what still arrives is answered so. */
  private answerAfterTheCut(socket: Socket, recordId: string): void {
    socket.emit('yjs:error', { recordId, code: 'FORBIDDEN', message: 'Not subscribed' })
  }

  private tellInvalidated(socket: Socket, recordId: string, reason: 'reopen' | 'refused' | 'locked' = 'reopen'): void {
    if (this.stopping) return
    // Nothing further is taken from the copy this connection holds now.
    this.endQueuedChanges(recordId, socket.id)
    this.leaveRecordRooms(socket, recordId)
    this.socketPermissions.get(socket.id)?.delete(recordId)
    this.emptyClaims.get(socket.id)?.delete(recordId)
    this.subscribedGenerations.get(socket.id)?.delete(recordId)
    socket.emit('yjs:invalidated', { recordId, reason } satisfies YjsInvalidatedPayload)
    if (this.removePresence(recordId, socket.id)) this.emitPresence(recordId)
  }

  private refuseVisibly(socket: Socket, recordId: string, code: 'FORBIDDEN' | 'UNAVAILABLE' | 'VALIDATION_ERROR', message: string): void {
    if (this.stopping) return
    socket.emit('yjs:error', { recordId, code, message })
    // The local document of this client now holds a change the server did not take. It is told to
    // drop it, and not to open the record again by itself: the same change would be refused again.
    this.tellInvalidated(socket, recordId, 'refused')
  }

  /** Whether this subscription said it holds nothing and has not been handed the shared state yet. */
  private claimsEmpty(socketId: string, recordId: string): boolean {
    return this.emptyClaims.get(socketId)?.has(recordId) === true
  }

  /**
   * A subscription that said it holds nothing sent something with content before it was handed the
   * shared state. Nothing of it is applied; it is told to drop its copy and open the record again.
   */
  private refuseEmptyClaim(socket: Socket, recordId: string): void {
    this.emptyClaimViolations += 1
    this.tellInvalidated(socket, recordId, 'reopen')
  }

  /** Counts of the record document protocol. No content and no record id. */
  getProtocolCounters(): { emptyClaimViolations: number } {
    return { emptyClaimViolations: this.emptyClaimViolations }
  }

  /**
   * Every incoming change — the update event and the two write forms of the sync message — is queued
   * here, per connection, in the order that connection sent it. A change whose check cannot be
   * answered is HELD: it is not applied, not persisted and not relayed, the later changes of the
   * same connection wait behind it, and it is tried again until an answer is there. A change held longer than the
   * bound is refused visibly, also when a check of it never returns. A sender that is refused is
   * told once that its copy is void; what it had waiting is then ended without being read for.
   */
  private acceptIncomingUpdate(socket: Socket, recordId: string, update: Uint8Array, relayData: number[]): void {
    if (this.stopping) {
      this.answerAfterTheCut(socket, recordId)
      return
    }
    const arrival = this.arrivalOf(socket, recordId)
    if (!arrival.subscribed) {
      socket.emit('yjs:error', { recordId, code: 'FORBIDDEN', message: 'Not subscribed' })
      return
    }
    // The subscription this change comes from was answered under another generation than the
    // record document has now (or the record has no document here any more): the change was made
    // against a copy that is not this document. It is not taken, whatever it would touch.
    if (!this.isCurrentGeneration(recordId, arrival.subscribedGeneration)) {
      this.tellInvalidated(socket, recordId)
      return
    }
    // Whichever form it came in: before the shared state has been handed to a subscription that
    // said it holds nothing, a write of it carries nothing or is not taken.
    if (this.claimsEmpty(socket.id, recordId)) {
      if (!isEmptyYjsUpdate(update)) this.refuseEmptyClaim(socket, recordId)
      return
    }
    const key = this.queueKeyOf(recordId, socket.id)
    // A connection without a verified user (no checker attached) is its own owner.
    const owner = arrival.userId ? `user:${arrival.userId}` : `connection:${socket.id}`
    const queued = this.enqueueWrite(recordId, socket.id, owner, async (number) => {
      for (;;) {
        // The process is stopping and the cut was made: what waits here ends here, without a check.
        // Its sender was told at the cut that its copy is no longer taken.
        if (this.stopping) return
        // An earlier change of this sender was refused and the sender told to reopen the record:
        // what it sent before that is not processed, and nothing is read for it.
        if ((this.endedUpTo.get(key) ?? 0) >= number) return
        // A sender that is still connected and has left the record since: ended without a read.
        if (socket.connected && this.authChecker && this.socketPermissions.get(socket.id)?.has(recordId) !== true) {
          socket.emit('yjs:error', { recordId, code: 'FORBIDDEN', message: 'Not subscribed' })
          return
        }
        const outcome = await this.applyGuardedUpdate(socket, recordId, update, relayData, arrival)
        if (outcome !== 'hold' || this.stopping) return
        if ((this.endedUpTo.get(key) ?? 0) >= number) return
        const remaining = arrival.arrivedAt + this.heldUpdateMaxMs - Date.now()
        if (remaining <= 0) {
          this.refuseVisibly(socket, recordId, 'UNAVAILABLE', 'Change could not be checked in time; reopen the record')
          return
        }
        await new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, Math.min(this.heldUpdateRetryMs, remaining))
          timer.unref?.()
        })
      }
    })
    if (this.stopping) return
    if (queued === null) this.refuseVisibly(socket, recordId, 'UNAVAILABLE', 'Too many changes are waiting for this record; reopen it')
  }

  /**
   * One attempt to process an incoming change. The update is first applied to an isolated copy to
   * find the fields it touches; the sender is then checked for the record and for each of those
   * fields, and in protected mode its session is read again last. Only then is the update applied to
   * the shared document, which is what persists it and what the record write is derived from, and
   * relayed. Until that point neither the shared document, its persisted state nor any other client
   * has seen it.
   *
   * Returns 'hold' when a check could not be answered: nothing was applied and nothing was refused.
   */
  private async applyGuardedUpdate(
    socket: Socket,
    recordId: string,
    update: Uint8Array,
    relayData: number[],
    arrival: ArrivalContext,
  ): Promise<'done' | 'hold'> {
    const doc = this.syncService.getDoc(recordId)
    if (!doc || doc !== arrival.doc) {
      // The document this change was made against is gone, or is not the shared one any more
      // (invalidated or released since the change arrived, whether or not the record was reopened
      // meanwhile): a change is never carried over to another generation of the document. Say so.
      // That the sender subscribed under the generation of this document was settled when the
      // change arrived; a generation never changes under a document that stays.
      this.tellInvalidated(socket, recordId)
      return 'done'
    }
    const staged = stageYjsUpdate(doc, update)
    if (staged.kind === 'noop') return 'done'
    if (staged.kind !== 'fields') {
      this.refuseVisibly(socket, recordId, 'FORBIDDEN', 'Update cannot be attributed to record fields')
      return 'done'
    }
    // A change of a field whose value the server took in from the record, by a writer that had
    // not seen that value: refused here, early, before anything is read for it. Nobody has
    // checked the sender yet, so this refusal is the sender's alone: its copy is void and it opens
    // the record again; the document and the other editors are not touched. It is judged again
    // right before it would be applied, because a value can be taken in while it waits.
    if (this.endsOnUnseenMerge(socket, recordId, doc, update, 'sender')) return 'done'
    const baselineUserId = arrival.userId
    if (this.authChecker && !baselineUserId) {
      socket.emit('yjs:error', { recordId, code: 'UNAUTHENTICATED', message: 'Not authenticated' })
      return 'done'
    }
    const fieldTypes = new Map<string, string>()
    if (baselineUserId) {
      const write = await this.withinHold<YjsWriteVerdict>(arrival, this.mayWrite(baselineUserId, recordId, staged.fieldIds, arrival.binding, fieldTypes), 'unknown')
      if (write === 'unknown') return 'hold'
      if (write === 'denied') {
        this.refuseVisibly(socket, recordId, 'FORBIDDEN', 'No write access')
        return 'done'
      }
    }
    let binding: RealtimeSessionBinding | null = null
    let userId = baselineUserId
    if (this.isProtected() && this.connections) {
      if (socket.connected) {
        this.adoptSocket(socket)
        const current = await this.withinHold<CurrentAnswer>(arrival, this.connections.checkCurrent(socket), { state: 'unavailable', hold: false })
        if (current.state === 'unavailable') return 'hold'
        // Ended: the connection is not served any more; where it was ended it has been told.
        if (current.state === 'ended') return 'done'
        if (baselineUserId && current.binding.userId !== baselineUserId) return 'done'
        binding = current.binding
        userId = current.binding.userId
      } else {
        // The sender left after sending: its session is read from the binding it had on arrival.
        const session = await this.withinHold<YjsWriteVerdict>(arrival, this.sessionVerdict(arrival.binding), 'unknown')
        if (session === 'unknown') return 'hold'
        if (session === 'denied') return 'done'
        binding = arrival.binding
      }
    }
    // The document may have been invalidated while the checks ran: nothing is applied to the old
    // generation, and the sender is told.
    if (getYjsRecordOwner(doc)) {
      const current = await this.withinHold<boolean | null>(arrival, this.syncService.isCurrentDocument(recordId, doc), null)
      if (current === null) return 'hold'
      if (!current) {
        this.tellInvalidated(socket, recordId)
        return 'done'
      }
    }
    if (this.syncService.getDoc(recordId) !== doc) {
      this.tellInvalidated(socket, recordId)
      return 'done'
    }
    // A locked record takes changes from its locker and its creator only, by the rule the record
    // write uses. A change of anybody else is not applied and not relayed: its sender is told that
    // the record is locked, which is a notice of its own. Without this the change would sit in the
    // shared document, be shown to the other editors, and be refused only when it is written.
    if (this.lockedFor(recordId, userId ?? null)) {
      this.tellInvalidated(socket, recordId, 'locked')
      return 'done'
    }
    // Another editor may have changed a Y.Text while the checks awaited. Validate the final
    // merge now, with no await before applyUpdate. Only this packet's fields participate.
    const final = stageYjsUpdate(doc, update, fieldTypes)
    if (final.kind === 'noop') return 'done'
    if (final.kind === 'invalid') {
      this.refuseVisibly(socket, recordId, 'VALIDATION_ERROR', 'Invalid change. Reopen the record.')
      return 'done'
    }
    const checked = new Set(staged.fieldIds)
    if (final.kind !== 'fields' || final.fieldIds.some(id => !checked.has(id))) {
      this.refuseVisibly(socket, recordId, 'FORBIDDEN', 'Update cannot be attributed to record fields')
      return 'done'
    }
    // Judged again, against what the server has taken in by now, in the stretch in which the
    // change is applied: no wait lies between this and the application below. The sender has
    // passed every check by now (it may write these fields, its session is current, the record is
    // not locked for it), and the value was taken in while its change waited: a conflict between
    // two writers that were both entitled, which ends the document for everybody.
    if (this.endsOnUnseenMerge(socket, recordId, doc, update, 'everybody')) return 'done'
    if (userId) {
      const known = this.contributors.get(socket.id)
      this.contributors.set(socket.id, { userId, binding, closedAt: socket.connected ? null : (known?.closedAt ?? Date.now()) })
    }
    // The cut of an orderly stop was made while the checks ran: the change is not applied. It would
    // become a record write that nobody waits for any more. Its sender was told at the cut.
    if (this.stopping) return 'done'
    Y.applyUpdate(doc, update, socket.id)
    this.emitToRecordRoom(recordId, 'yjs:update', { recordId, data: relayData }, socket)
    return 'done'
  }

  /**
   * Sends a change the server itself made to a record document to the subscribers of the record:
   * a value taken from the record so that the document catches up. It goes through the same
   * delivery boundary as a change of a client: in protected mode every subscriber is checked again
   * for its session and for read access to the record before it is sent anything.
   */
  relayServerUpdate(recordId: string, update: Uint8Array): void {
    if (this.stopping) return
    this.emitToRecordRoom(recordId, 'yjs:update', { recordId, data: Array.from(update) })
  }

  /** Attach JWT token verifier. */
  setTokenVerifier(verifier: YjsTokenVerifier): void {
    this.tokenVerifier = verifier
  }

  /** Get verified userId for a socket (set at connection time via JWT). */
  getSocketUserId(socketId: string): string | undefined {
    // A change of a connection that has closed since it sent it is still attributed to its user.
    return this.socketUserId.get(socketId) ?? this.contributors.get(socketId)?.userId
  }

  getPresenceSnapshot(recordId: string, organizationId?: string): YjsPresenceSnapshot {
    const bySocket = this.recordPresence.get(recordId)
    const byUser = new Map<string, Set<string>>()

    for (const [socketId, state] of bySocket ?? []) {
      if (organizationId && this.liveBinding(socketId)?.organizationId !== organizationId) continue
      const fieldIds = byUser.get(state.userId) ?? new Set<string>()
      if (state.fieldId) fieldIds.add(state.fieldId)
      byUser.set(state.userId, fieldIds)
    }

    const users = [...byUser.entries()]
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([id, fieldIds]) => ({
        id,
        fieldIds: [...fieldIds].sort((left, right) => left.localeCompare(right)),
      }))

    return {
      recordId,
      activeCount: users.length,
      users,
    }
  }

  getMetrics(): { activeRecordCount: number; activeSocketCount: number } {
    return {
      activeRecordCount: this.recordPresence.size,
      activeSocketCount: [...this.recordPresence.values()].reduce((total, perRecord) => total + perRecord.size, 0),
    }
  }

  /** Even a notice of a change must still be for this binding and this subscription. */
  private notifyCurrent(recordId: string, members: Socket[], reason: 'reopen' | 'resync'): void {
    if (!this.connections || members.length === 0) return
    const generations = new Map(members.map(member => [member.id, this.subscribedGenerations.get(member.id)?.get(recordId)]))
    void this.connections.deliver(members, (socket) => {
      if (reason === 'reopen') this.tellInvalidated(socket as Socket, recordId)
      else socket.emit('yjs:invalidated', { recordId, reason } satisfies YjsInvalidatedPayload)
    }, {
      resourceCheck: this.recordReadCheck(recordId),
      onResourceDenied: (socket) => this.dropSubscription(socket as Socket, recordId),
      stillSubscribed: (socket) => (socket as Socket).rooms.has(`yjs:${recordId}`)
        && generations.get(socket.id) === this.subscribedGenerations.get(socket.id)?.get(recordId),
    }).catch(() => undefined)
  }

  /**
   * Notify live editors that their in-memory Y.Doc was invalidated by an
   * authoritative REST write. Clients should disconnect and fall back to REST
   * until they explicitly reopen/reconnect, at which point the server will
   * seed from the committed meta_records.data row.
   */
  notifyInvalidated(recordIds: string[], committedOwners?: YjsRecordIncarnation[]): void {
    if (!this.namespace || this.stopping) return
    const byRecord = new Map<string, YjsRecordIncarnation[]>()
    for (const target of committedOwners ?? []) {
      const list = byRecord.get(target.recordId)
      if (list) list.push(target)
      else byRecord.set(target.recordId, [target])
    }
    for (const recordId of new Set(recordIds.filter(id => typeof id === 'string' && id.length > 0))) {
      const payload = { recordId, reason: 'reopen' } satisfies YjsInvalidatedPayload
      const targets = byRecord.get(recordId) ?? []
      if (isMultiOrgStrict()) {
        const members = this.localRoomSockets(`yjs:${recordId}`).filter(socket =>
          !committedOwners || targets.some(target => matchesYjsNotice(target, this.subscriptionOwners.get(socket)?.get(recordId))))
        this.notifyCurrent(recordId, members, 'reopen')
        continue
      }
      const rooms = committedOwners
        ? new Set(targets.flatMap(target => target.retired ? [incarnationRoom(target)]
          : target.documentEpoch && target.committedVersion !== undefined ? [generationRoom(target, target.documentEpoch, target.committedVersion)] : []))
        : [`yjs:${recordId}`]
      for (const room of rooms) this.namespace.to(room).emit('yjs:invalidated', payload)
      const scoped = targets.filter(target => !target.retired)
      if (!scoped.length) continue
      for (const socket of this.localRoomSockets(`yjs:${recordId}`)) {
        const subscribed = this.subscriptionOwners.get(socket)?.get(recordId)
        if (subscribed && scoped.some(target => matchesYjsNotice(target, subscribed) &&
          !(target.documentEpoch && target.documentEpoch === subscribed.epoch && target.committedVersion === subscribed.openedVersion))) {
          this.tellInvalidated(socket, recordId, 'reopen')
        }
      }
    }
  }

  private normalizeFieldId(value: unknown): string | null {
    if (typeof value !== 'string') return null
    const next = value.trim()
    return next.length > 0 ? next : null
  }

  private upsertPresence(recordId: string, socketId: string, userId: string, fieldId: string | null) {
    const bySocket = this.recordPresence.get(recordId) ?? new Map<string, SocketPresenceState>()
    bySocket.set(socketId, { userId, fieldId })
    this.recordPresence.set(recordId, bySocket)
  }

  private removePresence(recordId: string, socketId: string): boolean {
    const bySocket = this.recordPresence.get(recordId)
    if (!bySocket) return false
    const existed = bySocket.delete(socketId)
    if (bySocket.size === 0) {
      this.recordPresence.delete(recordId)
    } else {
      this.recordPresence.set(recordId, bySocket)
    }
    return existed
  }

  private emitPresence(recordId: string) {
    if (!this.namespace) return
    this.emitToRecordRoom(recordId, 'yjs:presence', isMultiOrgStrict() ? undefined : this.getPresenceSnapshot(recordId))
  }

  register(io: SocketServer): void {
    const nsp = io.of('/yjs')
    this.namespace = nsp

    // Verify JWT at connection time — reject unauthenticated sockets immediately
    nsp.use(async (socket, next) => {
      if (isMultiOrgStrict() && (!this.connections || this.protection.decision().established !== 'revalidate')) {
        return next(realtimeHandshakeError(false))
      }
      if (this.handshakesHeld()) {
        // Held: the handshake waits, unserved, and is judged by whatever is decided next.
        this.connections?.noteHeldHandshake()
        const deadline = Date.now() + this.heldHandshakeMaxMs
        while (this.handshakesHeld()) {
          const outcome = await this.waitWhileHandshakesHeld(socket as Socket, deadline - Date.now())
          if (outcome === 'gone') return
          if (outcome === 'expired') return next(realtimeHandshakeError(false))
        }
      }
      if (this.isProtected() && this.connections) {
        // Protected: the handshake binds the connection to its session and reads it as current.
        const token = (socket.handshake.auth as { token?: unknown })?.token
        const result = await this.protection.admit(typeof token === 'string' ? token.trim() : undefined)
        if ('refusal' in result) return next(realtimeHandshakeError(result.refusal.kind !== 'unavailable'))
        if (isMultiOrgStrict() && !result.binding.organizationId) return next(realtimeHandshakeError(true))
        this.adoptSocket(socket)
        this.connections.adoptAdmitted(socket, result.binding, result.generation)
        this.socketUserId.set(socket.id, result.binding.userId)
        return next()
      }
      if (!this.tokenVerifier) return next()

      const token = (socket.handshake.auth as { token?: string })?.token
      if (!token || typeof token !== 'string') {
        return next(new Error('UNAUTHENTICATED: token required'))
      }

      const userId = await this.tokenVerifier(token)
      if (!userId) {
        return next(new Error('UNAUTHENTICATED: invalid token'))
      }

      this.socketUserId.set(socket.id, userId)
      next()
    })

    nsp.on('connection', (socket) => {
      socket.on('yjs:subscribe', async (payload: Partial<YjsSubscribePayload> | null | undefined) => {
        // The process is stopping: no new subscription is taken, and none is answered.
        if (this.closing || this.stopping) return
        const recordId = payload?.recordId
        if (!recordId || typeof recordId !== 'string') return
        // A subscription that does not name this protocol version comes from a page loaded before
        // it, whether it is a first subscription or a later one. Nothing is opened for it.
        if (payload?.protocol !== YJS_PROTOCOL_VERSION) {
          socket.emit('yjs:error', { recordId, code: 'CLIENT_OUTDATED', message: 'This page was loaded before an update; refresh it' })
          return
        }
        const claimed = payload.generation
        if (claimed !== null && (typeof claimed !== 'string' || claimed.length === 0)) {
          socket.emit('yjs:error', { recordId, code: 'FORBIDDEN', message: 'Message not understood' })
          return
        }

        // ── Auth gate: userId is already verified by JWT middleware ──
        const current = await this.currentUser(socket)
        if (!current) {
          socket.emit('yjs:error', { recordId, code: 'UNAUTHENTICATED', message: 'Not authenticated' })
          return
        }
        const { userId, binding } = current

        const checkAccess = async (): Promise<YjsRecordAccess | undefined> => {
          // A read that could not be answered is answered to the subscriber the way it always was.
          const access = await this.readAccess(userId, recordId, binding)
          if (!access || access === 'unknown') {
            socket.emit('yjs:error', { recordId, code: 'NOT_FOUND', message: 'Record not found' })
            return
          }
          // Yjs sync is record-wide. A field-masked actor cannot safely receive
          // a partial doc here, so the realtime path fails closed and the client
          // falls back to REST reads where field masking is response-scoped.
          if (!access.canRead || access.canReadAllFields === false) {
            socket.emit('yjs:error', { recordId, code: 'FORBIDDEN', message: 'No read access' })
            return
          }
          return access
        }
        let checkedAccess: YjsRecordAccess | undefined
        if (this.authChecker || isMultiOrgStrict()) {
          checkedAccess = await checkAccess()
          if (!checkedAccess) return
        }
        if (!(await this.isOffered(recordId))) {
          socket.emit('yjs:error', { recordId, code: 'NOT_OFFERED', message: 'Realtime editing is not offered for this record' })
          return
        }

        let doc: Y.Doc
        try {
          doc = await this.syncService.getOrCreateDoc(recordId)
        } catch (error) {
          // The document of this record cannot be served right now. Held by another instance: the
          // client is told so, and tries again later.
          socket.emit('yjs:error', error instanceof YjsDocHeldElsewhereError
            ? { recordId, code: 'HELD_ELSEWHERE', message: 'Record document is being edited on another instance' }
            : { recordId, code: 'UNAVAILABLE', message: 'Record document unavailable' })
          return
        }
        if (!socket.connected) return
        // Opening the document can wait for another holder. Check again before publishing presence
        // or handing out the generation, just as for the subsequent sync messages.
        if (isMultiOrgStrict()) {
          checkedAccess = await checkAccess()
          if (!checkedAccess || !(await this.currentUser(socket))) return
        }
        // The cut of an orderly stop was made while this subscription was on its way: it is not
        // made and not answered, like one that arrives after the cut. Nobody is subscribed then.
        if (this.stopping) {
          this.socketPermissions.get(socket.id)?.delete(recordId)
          return
        }
        const generation = this.syncService.generationOf(recordId)
        if (generation === undefined || this.syncService.getDoc(recordId) !== doc) {
          // Ended between the open and here: this attempt acquired no subscription.
          socket.emit('yjs:error', { recordId, code: 'UNAVAILABLE', message: 'Record document unavailable' })
          return
        }
        if (claimed !== null && claimed !== generation) {
          // The copy on the client was made under another generation: it is not this document, and
          // nothing of it is taken. The subscription is not made.
          this.tellInvalidated(socket, recordId, 'reopen')
          return
        }
        const room = `yjs:${recordId}`
        const owner = getYjsRecordOwner(doc)
        if (checkedAccess) {
          if (checkedAccess.recordIncarnation !== undefined && checkedAccess.recordIncarnation !== owner?.incarnation) {
            this.tellInvalidated(socket, recordId)
            return
          }
          const perms = this.socketPermissions.get(socket.id) ?? new Map<string, boolean>()
          perms.set(recordId, checkedAccess.canWrite)
          this.socketPermissions.set(socket.id, perms)
        }
        if (owner) {
          for (const member of this.localRoomSockets(room)) {
            if (member !== socket && !this.subscribedToDoc(member, recordId, doc)) this.tellInvalidated(member, recordId)
          }
          const owners = this.subscriptionOwners.get(socket) ?? new Map<string, YjsRecordIncarnation>()
          const previous = owners.get(recordId)
          if (previous && previous.incarnation !== owner.incarnation) socket.leave(incarnationRoom(previous))
          if (previous?.epoch && previous.openedVersion !== undefined && (previous.epoch !== owner.epoch ||
              previous.incarnation !== owner.incarnation || previous.openedVersion !== owner.openedVersion)) {
            socket.leave(generationRoom(previous, previous.epoch, previous.openedVersion))
          }
          owners.set(recordId, owner)
          this.subscriptionOwners.set(socket, owners)
          socket.join(incarnationRoom(owner))
          if (owner.epoch && owner.openedVersion !== undefined) socket.join(generationRoom(owner, owner.epoch, owner.openedVersion))
        }
        socket.join(room)
        this.upsertPresence(recordId, socket.id, userId, null)
        if (claimed === null) {
          let claims = this.emptyClaims.get(socket.id)
          if (!claims) this.emptyClaims.set(socket.id, claims = new Set())
          claims.add(recordId)
        } else {
          this.emptyClaims.get(socket.id)?.delete(recordId)
        }
        // The copy this connection holds from here on belongs to this generation.
        let generations = this.subscribedGenerations.get(socket.id)
        if (!generations) this.subscribedGenerations.set(socket.id, generations = new Map())
        generations.set(recordId, generation)
        socket.emit('yjs:subscribed', { recordId, generation, readOnly: this.lockedFor(recordId, userId) } satisfies YjsSubscribedPayload)

        // Start bridge observation if bridge is attached
        if (this.bridge) {
          this.bridge.observe(recordId, doc)
        }

        // Send sync step 1
        await this.sendToRequester(socket, recordId, () => {
          if (this.syncService.getDoc(recordId) !== doc) return null
          const encoder = encoding.createEncoder()
          encoding.writeVarUint(encoder, MSG_SYNC)
          syncProtocol.writeSyncStep1(encoder, doc)
          return Array.from(encoding.toUint8Array(encoder))
        })
        this.emitPresence(recordId)
      })

      socket.on(
        'yjs:message',
        async ({ recordId, data }: { recordId: string; data: number[] }) => {
          if (!recordId || !data) return
          if (this.stopping) {
            this.answerAfterTheCut(socket, recordId)
            return
          }

          // ── Auth gate: must be subscribed to this record ──
          const perms = this.socketPermissions.get(socket.id)
          if (this.authChecker && !perms?.has(recordId)) {
            socket.emit('yjs:error', { recordId, code: 'FORBIDDEN', message: 'Not subscribed' })
            return
          }

          // The message is classified before anything is applied: the first sync step is a read,
          // the second sync step and the update form are writes. Anything else is refused.
          let syncType: number
          let body: Uint8Array | null = null
          let decoder: decoding.Decoder
          try {
            decoder = decoding.createDecoder(new Uint8Array(data))
            if (decoding.readVarUint(decoder) !== MSG_SYNC) return
            syncType = decoding.readVarUint(decoder)
            if (syncType === syncProtocol.messageYjsSyncStep2 || syncType === syncProtocol.messageYjsUpdate) {
              body = decoding.readVarUint8Array(decoder)
            }
          } catch {
            socket.emit('yjs:error', { recordId, code: 'FORBIDDEN', message: 'Message not understood' })
            return
          }

          if (body) {
            // A write form. A change for a document that is gone is answered there, not dropped.
            this.acceptIncomingUpdate(socket, recordId, body, Array.from(body))
            return
          }

          const doc = this.syncService.getDoc(recordId)
          if (!doc) return
          // A request for the document from a subscription of another generation: the copy it
          // would be merged into is not this document.
          if (!this.isCurrentGeneration(recordId, this.subscribedGenerations.get(socket.id)?.get(recordId))) {
            this.tellInvalidated(socket, recordId)
            return
          }

          if (syncType === syncProtocol.messageYjsSyncStep1) {
            if (!this.subscribedToDoc(socket, recordId, doc)) {
              this.tellInvalidated(socket, recordId)
              return
            }
            if (getYjsRecordOwner(doc)) {
              try {
                if (!await this.syncService.isCurrentDocument(recordId, doc)) return
              } catch {
                socket.emit('yjs:error', { recordId, code: 'UNAVAILABLE', message: 'Record document unavailable' })
                return
              }
            }
            // A subscription that said it holds nothing asks with an empty state vector, or is not answered.
            const emptyClaim = this.claimsEmpty(socket.id, recordId)
            if (emptyClaim && !isEmptyYjsStateVector(decoding.clone(decoder))) {
              this.refuseEmptyClaim(socket, recordId)
              return
            }
            // Protected: a request brings its connection up to date first; a connection that is not
            // current is not answered. The document state then leaves through the delivery boundary.
            if (this.isProtected() && !(await this.currentUser(socket))) return
            let handed = false
            await this.sendToRequester(socket, recordId, () => {
              if (this.syncService.getDoc(recordId) !== doc || !socket.connected) return null
              const encoder = encoding.createEncoder()
              encoding.writeVarUint(encoder, MSG_SYNC)
              try {
                syncProtocol.readSyncStep1(decoder, encoder, doc)
              } catch {
                socket.emit('yjs:error', { recordId, code: 'FORBIDDEN', message: 'Message not understood' })
                return null
              }
              const reply = encoding.toUint8Array(encoder)
              handed = reply.length > 1
              return handed ? Array.from(reply) : null
            })
            // The shared state is with this connection now: from here on its writes are its own edits.
            if (emptyClaim && handed) this.emptyClaims.get(socket.id)?.delete(recordId)
            return
          }

          socket.emit('yjs:error', { recordId, code: 'FORBIDDEN', message: 'Message not understood' })
        },
      )

      socket.on(
        'yjs:update',
        async ({ recordId, data }: { recordId: string; data: number[] }) => {
          if (!recordId || !data) return
          if (this.stopping) {
            this.answerAfterTheCut(socket, recordId)
            return
          }

          // ── Auth gate: must be subscribed; write access is checked afresh for every update ──
          if (this.authChecker && !this.socketPermissions.get(socket.id)?.has(recordId)) {
            socket.emit('yjs:error', { recordId, code: 'FORBIDDEN', message: 'Not subscribed' })
            return
          }
          let update: Uint8Array
          try {
            update = new Uint8Array(data)
          } catch {
            return
          }
          // Applied to the shared document, and relayed to the other clients of the room, only
          // after the sender was checked for the fields this update touches.
          this.acceptIncomingUpdate(socket, recordId, update, data)
        },
      )

      socket.on(
        'yjs:presence',
        async ({ recordId, fieldId }: { recordId: string; fieldId?: string | null }) => {
          if (!recordId || typeof recordId !== 'string') return

          const userId = (await this.currentUser(socket))?.userId
          if (!userId) {
            socket.emit('yjs:error', { recordId, code: 'UNAUTHENTICATED', message: 'Not authenticated' })
            return
          }

          const perms = this.socketPermissions.get(socket.id)
          if (this.authChecker && !perms?.has(recordId)) {
            socket.emit('yjs:error', { recordId, code: 'FORBIDDEN', message: 'Not subscribed' })
            return
          }

          const publish = (): void => {
            this.upsertPresence(recordId, socket.id, userId, this.normalizeFieldId(fieldId))
            this.emitPresence(recordId)
          }
          if (isMultiOrgStrict()) {
            await this.connections?.deliver([socket], publish, {
              resourceCheck: this.recordReadCheck(recordId),
              onResourceDenied: () => this.dropSubscription(socket, recordId),
              stillSubscribed: () => socket.rooms.has(`yjs:${recordId}`),
            }).catch(() => undefined)
          } else publish()
        },
      )

      socket.on('yjs:unsubscribe', ({ recordId }: { recordId: string }) => {
        if (!recordId) return
        this.leaveRecordRooms(socket, recordId)
        // Clean up cached permission for this record
        const perms = this.socketPermissions.get(socket.id)
        if (perms) perms.delete(recordId)
        this.emptyClaims.get(socket.id)?.delete(recordId)
        this.subscribedGenerations.get(socket.id)?.delete(recordId)
        if (this.removePresence(recordId, socket.id)) {
          this.emitPresence(recordId)
        }
      })

      socket.on('disconnect', () => {
        this.connections?.unregister(socket)
        this.retireContributor(socket.id)
        this.socketPermissions.delete(socket.id)
        this.emptyClaims.delete(socket.id)
        this.subscribedGenerations.delete(socket.id)
        this.socketUserId.delete(socket.id)
        for (const [recordId] of this.recordPresence) {
          if (this.removePresence(recordId, socket.id)) {
            this.emitPresence(recordId)
          }
        }
      })
    })
  }
}
