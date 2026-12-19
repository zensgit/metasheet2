import { computed, ref, shallowRef, onUnmounted, watch } from 'vue'
import type { Ref } from 'vue'
import * as Y from 'yjs'
import * as syncProtocol from 'y-protocols/sync'
import * as encoding from 'lib0/encoding'
import * as decoding from 'lib0/decoding'
import { io as socketIO, type Socket } from 'socket.io-client'
import { useAuth } from '../../composables/useAuth'
import { onAuthPrincipalChange } from '../../composables/authPrincipal'
import { readGridWriteIdentity, sameGridWriteIdentity } from './useMultitableGrid'
import { useLocale } from '../../composables/useLocale'
import { metaCoreLabel } from '../utils/meta-core-labels'
import { reportYjsClientOutdated } from '../utils/yjsClientOutdatedNotice'
import { reportYjsInvalidChange } from '../utils/yjsInvalidChangeNotice'
import { reportYjsRecordLocked } from '../utils/yjsRecordLockedNotice'
import {
  SESSION_ENDED_EVENT,
  classifyConnectError,
  classifyDisconnect,
  createReconnectBackoff,
  readRefusalNotice,
  type RealtimeRefusalNotice,
} from '../../utils/realtimeReconnect'
import type { YjsRecordPresence, YjsPresenceUser } from '../types'

const MSG_SYNC = 0

/**
 * The version of the record document protocol this page speaks. Every subscription names it; the
 * server refuses one that names another, or none, with `CLIENT_OUTDATED`.
 */
export const YJS_PROTOCOL_VERSION = 1

/** How many times in a row a record is reopened after a transient refusal before giving up. */
const MAX_REOPEN_ATTEMPTS = 6
/** How many times the server is asked again for a change that did not arrive before giving up. */
const MAX_RESYNC_ATTEMPTS = 6

function onOwnerSignal(observe: () => void) {
  // setToken signals before writing. The synchronous read catches an intervening
  // owner even when two switches coalesce before the next microtask.
  const stop = onAuthPrincipalChange(() => {
    observe()
    queueMicrotask(observe)
  })
  window.addEventListener('storage', observe)
  window.addEventListener('popstate', observe)
  return () => {
    stop()
    window.removeEventListener('storage', observe)
    window.removeEventListener('popstate', observe)
  }
}

// A quick Enter or blur can destroy the editor before its own rejection arrives.
// Observe only that socket, without keeping the editor or its cancellation callback.
function watchRefusal(socket: Socket, recordId: string, stillOwner: () => boolean) {
  let revoked = false
  let detached = false
  let expiry: ReturnType<typeof setTimeout>
  const current = () => !revoked && stillOwner()
  const stop = onOwnerSignal(() => {
    if (current()) return
    revoked = true
    finish()
  })
  function finish(notify = false) {
    if (!detached) return
    detached = false
    stop()
    clearTimeout(expiry)
    socket.off()
    socket.disconnect()
    if (notify && current()) reportYjsInvalidChange()
  }
  function detach() {
    detached = true
    socket.off()
    if (!current()) return finish()
    socket.on('yjs:error', payload => {
      if (payload?.recordId === recordId) finish(payload.code === 'VALIDATION_ERROR')
    })
    socket.on('yjs:invalidated', payload => {
      if (payload?.recordId === recordId) finish()
    })
    socket.on('disconnect', () => finish())
    // The server may hold a change for 30s. Expiry only frees resources and never signals a result.
    expiry = setTimeout(() => finish(), 60_000)
  }
  return { current, stop, detach }
}

/** Applies a sync message and answers it; returns the kind of sync message it was, if it was one. */
function handleSyncMessage(
  doc: Y.Doc,
  socket: Socket,
  recordId: string,
  message: Uint8Array,
): number | null {
  const decoder = decoding.createDecoder(message)
  const messageType = decoding.readVarUint(decoder)

  if (messageType === MSG_SYNC) {
    const encoder = encoding.createEncoder()
    encoding.writeVarUint(encoder, MSG_SYNC)
    const syncType = syncProtocol.readSyncMessage(decoder, encoder, doc, 'remote')

    const reply = encoding.toUint8Array(encoder)
    if (reply.length > 1) {
      socket.emit('yjs:message', { recordId, data: Array.from(reply) })
    }
    return syncType
  }
  return null
}

function sendSyncStep1(doc: Y.Doc, socket: Socket, recordId: string): void {
  const encoder = encoding.createEncoder()
  encoding.writeVarUint(encoder, MSG_SYNC)
  syncProtocol.writeSyncStep1(encoder, doc)
  socket.emit('yjs:message', {
    recordId,
    data: Array.from(encoding.toUint8Array(encoder)),
  })
}

/**
 * Composable that manages a Yjs document bound to a specific record,
 * connected via Socket.IO /yjs namespace.
 *
 * Scope: single record, text fields with minimal-diff edits (see
 * `useYjsTextField` for the diff semantics), disconnect/reconnect
 * recovery. Concurrent edits to different ranges of the same field
 * merge per-range via Yjs CRDT; overlapping edits interleave at the
 * nearest common anchor.
 */
export interface UseYjsDocumentOptions {
  /** A grid editor stays bound to the row owner through lazy loading and retries. */
  canConnect?: () => boolean
  /**
   * Register Vue's onUnmounted cleanup automatically. Dynamic/lazy callers
   * may instantiate this composable after setup(), where onUnmounted is not
   * available; those callers must pass false and call dispose() themselves.
   */
  registerUnmount?: boolean
  onInvalidChange?: () => void
  /** True only for a local candidate that the server is expected to refuse. */
  hasInvalidInput?: () => boolean
}

export function useYjsDocument(recordId: Ref<string | null>, options: UseYjsDocumentOptions = {}) {
  const doc = shallowRef<Y.Doc | null>(null)
  const connected = ref(false)
  const synced = ref(false)
  const error = ref<string | null>(null)
  /** The server no longer speaks the protocol of this page: it has to be loaded again. */
  const refreshNeeded = ref(false)
  /**
   * True when the record is locked for this user: the server says so when it takes a subscription,
   * and when it refuses a change because of the lock. Nothing this page changes is sent while it
   * is true, and whoever shows the record does not let it be edited.
   */
  const readOnly = ref(false)
  /**
   * Whether the record was already opened again after a refusal because of the lock. It is opened
   * again exactly once: the new copy is read-only, so no change is sent from it and no further
   * refusal can follow. Reset when the caller opens a record.
   */
  let reopenedAfterLock = false
  const presence = ref<YjsRecordPresence | null>(null)
  const currentUserId = ref<string | null>(null)

  const auth = useAuth()
  const { isZh } = useLocale()
  let socket: Socket | null = null
  let currentRecordId: string | null = null
  let pendingRefusal: ReturnType<typeof watchRefusal> | null = null
  /**
   * Monotonically-increasing generation counter for connect()/disconnect()
   * cycles. Every connect() bumps it; every await path checks `connectGen`
   * against a captured copy and aborts if they differ. This closes the
   * race where `disconnect()` fires while `getCurrentUserId()` is in
   * flight — without the guard, the resolved promise would proceed to
   * create a socket that the caller has already marked stale.
   */
  let connectGen = 0
  /**
   * After a refusal the server marked as transient the record is reopened from scratch (new
   * connection, new document) with capped backoff. A caller that falls back on a disconnect
   * cancels this by calling disconnect(), exactly as before.
   */
  const reopenBackoff = createReconnectBackoff()
  let reopenTimer: ReturnType<typeof setTimeout> | null = null
  /**
   * The server can say that a change did not reach this subscriber (`resync`). The document is
   * still the shared one and the subscription is still there, so nothing is dropped: the server
   * is asked for what is missing, again and again with backoff, until it answers.
   */
  const resyncBackoff = createReconnectBackoff({ minDelayMs: 500, maxDelayMs: 8_000 })
  let resyncTimer: ReturnType<typeof setTimeout> | null = null

  function normalizePresenceSnapshot(payload: unknown, expectedRecordId: string): YjsRecordPresence | null {
    if (!payload || typeof payload !== 'object') return null
    const record = payload as Record<string, unknown>
    const nextRecordId = typeof record.recordId === 'string' ? record.recordId : ''
    if (!nextRecordId || nextRecordId !== expectedRecordId) return null

    const rawUsers = Array.isArray(record.users) ? record.users : []
    const users: YjsPresenceUser[] = rawUsers.flatMap((entry) => {
      if (!entry || typeof entry !== 'object') return []
      const user = entry as Record<string, unknown>
      const id = typeof user.id === 'string' ? user.id.trim() : ''
      if (!id) return []
      const fieldIds = Array.isArray(user.fieldIds)
        ? user.fieldIds
          .map((fieldId) => (typeof fieldId === 'string' ? fieldId.trim() : ''))
          .filter((fieldId): fieldId is string => fieldId.length > 0)
        : []
      return [{ id, fieldIds: [...new Set(fieldIds)] }]
    })

    return {
      recordId: nextRecordId,
      activeCount: typeof record.activeCount === 'number' && Number.isFinite(record.activeCount)
        ? record.activeCount
        : users.length,
      users,
    }
  }

  function cancelReopen(): void {
    if (reopenTimer) clearTimeout(reopenTimer)
    reopenTimer = null
    reopenBackoff.reset()
  }

  function cancelResync(): void {
    if (resyncTimer) clearTimeout(resyncTimer)
    resyncTimer = null
    resyncBackoff.reset()
  }

  function requestMissing(yDoc: Y.Doc, rid: string): void {
    if (!socket || currentRecordId !== rid || doc.value !== yDoc) return
    if (resyncBackoff.attempts >= MAX_RESYNC_ATTEMPTS) {
      // No answer: the document cannot be trusted to be complete. Same outcome as a voided document.
      error.value = 'INVALIDATED: document invalidated by REST write'
      disconnect()
      return
    }
    sendSyncStep1(yDoc, socket, rid)
    resyncTimer = setTimeout(() => {
      resyncTimer = null
      requestMissing(yDoc, rid)
    }, resyncBackoff.next())
  }

  /**
   * A handshake the server refused for now. The connection is tried again on the same connection
   * object after the backoff, and the document stays as it is with the generation it was made
   * under: what was typed into it and not sent yet is still there to be merged. Whether the copy is
   * still the shared document is decided by the server when the subscription names its generation.
   */
  function scheduleReconnect(rid: string, refused: Socket): void {
    if (reopenTimer || currentRecordId !== rid || socket !== refused) return
    if (reopenBackoff.attempts >= MAX_REOPEN_ATTEMPTS) {
      teardown()
      reopenBackoff.reset()
      error.value = 'UNAVAILABLE: realtime unavailable'
      return
    }
    reopenTimer = setTimeout(() => {
      reopenTimer = null
      if (currentRecordId !== rid || socket !== refused || !mayConnect()) return
      refused.connect()
    }, reopenBackoff.next())
  }

  function scheduleReopen(rid: string): void {
    if (reopenTimer || currentRecordId !== rid) return
    teardown()
    if (reopenBackoff.attempts >= MAX_REOPEN_ATTEMPTS) {
      reopenBackoff.reset()
      error.value = 'UNAVAILABLE: realtime unavailable'
      return
    }
    reopenTimer = setTimeout(() => {
      reopenTimer = null
      if (currentRecordId !== rid) return
      void open(rid)
    }, reopenBackoff.next())
  }

  async function connect(rid: string) {
    cancelReopen()
    reopenedAfterLock = false
    readOnly.value = false
    await open(rid)
  }

  function mayConnect(): boolean {
    if (options.canConnect?.() === false) {
      disconnect()
      return false
    }
    return true
  }

  async function open(rid: string) {
    teardown()
    // Bump generation AFTER teardown() so any await in a prior
    // connect() sees a different value and bails. Capture locally so
    // we can compare after every await.
    connectGen += 1
    const myGen = connectGen
    currentRecordId = rid
    error.value = null

    // Pass JWT token for server-side verification — not raw userId
    if (!mayConnect()) return
    const token = auth.getToken()
    const owner = readGridWriteIdentity()
    const stillOwner = () => sameGridWriteIdentity(owner, readGridWriteIdentity())
    if (!token) {
      error.value = metaCoreLabel('auth.notAuthenticated', isZh.value)
      return
    }
    const resolvedUserId = await auth.getCurrentUserId().catch(() => null)
    // Stale-guard: if disconnect() or another connect() ran during the
    // getCurrentUserId() await, do NOT proceed to open a socket. The
    // newer call is already in charge of wiring up the next doc.
    if (myGen !== connectGen || !mayConnect()) return
    currentUserId.value = resolvedUserId

    const yDoc = new Y.Doc()
    doc.value = yDoc
    let requestedServerState = false
    /**
     * The generation this document was made under, as the server said when it took a subscription.
     * `null` until then: this client holds nothing of the document yet. It belongs to this document
     * and goes with it; a new document starts without one.
     */
    let generation: string | null = null

    const opened = socketIO('/yjs', {
      transports: ['websocket'],
      auth: { token },
    })
    socket = opened

    let lastNotice: RealtimeRefusalNotice | null = null
    socket.on(SESSION_ENDED_EVENT, (payload: unknown) => {
      lastNotice = readRefusalNotice(payload)
    })
    socket.on('connect_error', (connectError: unknown) => {
      if (classifyConnectError(connectError, opened.active) === 'transient') scheduleReconnect(rid, opened)
    })

    socket.on('connect', () => {
      if (socket !== opened || !mayConnect()) return
      connected.value = true
      opened.emit('yjs:subscribe', { recordId: rid, protocol: YJS_PROTOCOL_VERSION, generation })
    })

    socket.on('yjs:subscribed', (payload: unknown) => {
      if (!payload || typeof payload !== 'object') return
      const taken = payload as { recordId?: unknown; generation?: unknown; readOnly?: unknown }
      if (taken.recordId !== rid || rid !== currentRecordId) return
      if (typeof taken.generation === 'string' && taken.generation.length > 0) generation = taken.generation
      // The server says for this subscription whether the record is read-only for this user. A
      // server that does not say it leaves what this page already knows.
      if (typeof taken.readOnly === 'boolean') readOnly.value = taken.readOnly
    })

    socket.on(
      'yjs:message',
      ({ recordId: rid2, data }: { recordId: string; data: number[] }) => {
        if (rid2 !== currentRecordId) return
        const message = new Uint8Array(data)
        const syncType = handleSyncMessage(yDoc, socket!, rid2, message)
        // The second sync step is the answer of the server to a question of this client.
        if (syncType === syncProtocol.messageYjsSyncStep2) cancelResync()
        if (!requestedServerState) {
          requestedServerState = true
          sendSyncStep1(yDoc, socket!, rid2)
        }
        synced.value = true
        reopenBackoff.reset()
      },
    )

    socket.on(
      'yjs:update',
      ({ recordId: rid2, data }: { recordId: string; data: number[] }) => {
        if (rid2 !== currentRecordId) return
        Y.applyUpdate(yDoc, new Uint8Array(data), 'remote')
      },
    )

    socket.on('yjs:presence', (payload: unknown) => {
      const nextPresence = normalizePresenceSnapshot(payload, rid)
      if (nextPresence) {
        presence.value = nextPresence
      }
    })

    // Send local updates to server
    yDoc.on('update', (update: Uint8Array, origin: unknown) => {
      // A record that is read-only for this user sends nothing: the change would be refused.
      if (origin !== 'remote' && opened === socket && opened.connected && !readOnly.value) {
        if (options.hasInvalidInput?.()) pendingRefusal ??= watchRefusal(opened, rid, stillOwner)
        socket.emit('yjs:update', {
          recordId: rid,
          data: Array.from(update),
        })
      }
    })

    socket.on('yjs:error', ({ recordId: rid2, code, message: msg }: { recordId: string; code: string; message: string }) => {
      if (code === 'VALIDATION_ERROR') {
        if (opened !== socket || rid2 !== currentRecordId) return
        const notify = pendingRefusal?.current() ?? stillOwner()
        error.value = metaCoreLabel('yjs.invalidChange', isZh.value)
        disconnect()
        options.onInvalidChange?.()
        if (notify) reportYjsInvalidChange()
        return
      }
      if (code === 'HELD_ELSEWHERE') {
        // Another instance of the server holds the document for now. Nothing is shown: the record
        // is opened again after the backoff, as after any refusal that will pass.
        if (rid2 === currentRecordId) scheduleReopen(rid2)
        return
      }
      if (code === 'CLIENT_OUTDATED') {
        // The server was updated after this page was loaded. Opening the record again would be
        // refused the same way, so nothing is tried: the page has to be loaded again.
        refreshNeeded.value = true
        error.value = `${code}: ${metaCoreLabel('yjs.clientOutdated', isZh.value)}`
        // Said to the user once per page load, wherever notices are shown.
        reportYjsClientOutdated()
        disconnect()
        return
      }
      error.value = `${code}: ${msg}`
    })

    socket.on('yjs:invalidated', (payload: unknown) => {
      if (!payload || typeof payload !== 'object') return
      const rid2 = (payload as { recordId?: unknown }).recordId
      if (typeof rid2 !== 'string') return
      if (rid2 !== currentRecordId) return
      const reason = (payload as { reason?: unknown }).reason
      if (reason === 'resync') {
        if (!resyncTimer) requestMissing(yDoc, rid2)
        return
      }
      if (reason === 'reopen') {
        // This copy is not the shared document any more. It is dropped, and the record is opened
        // again with a new document after the backoff.
        scheduleReopen(rid2)
        return
      }
      if (reason === 'locked') {
        // A change of this page was not taken because the record is locked and this user is
        // neither its locker nor its creator. The record is shown without letting it be edited,
        // the user is told why, and the copy, which holds the refused change, is dropped. The
        // record is opened again once: the new copy is read-only, so nothing is sent from it and
        // no further refusal follows. Should one come all the same, nothing is opened again.
        readOnly.value = true
        reportYjsRecordLocked()
        if (!reopenedAfterLock) {
          reopenedAfterLock = true
          scheduleReopen(rid2)
          return
        }
        error.value = `LOCKED: ${metaCoreLabel('yjs.recordLocked', isZh.value)}`
        disconnect()
        return
      }
      // `refused`, and any reason this page does not know: a change of this client was not taken.
      // The copy is dropped and the record is not opened again by itself.
      error.value = 'INVALIDATED: document invalidated by REST write'
      disconnect()
    })

    socket.on('disconnect', (reason: unknown) => {
      connected.value = false
      synced.value = false
      presence.value = null
      const notice = lastNotice
      lastNotice = null
      if (classifyDisconnect(reason, notice) === 'transient') scheduleReopen(rid)
    })
  }

  function setActiveField(fieldId: string | null): void {
    if (!socket || !currentRecordId) return
    socket.emit('yjs:presence', {
      recordId: currentRecordId,
      fieldId: fieldId?.trim() ? fieldId.trim() : null,
    })
  }

  const activeUsers = computed(() => presence.value?.users ?? [])

  const activeCollaborators = computed(() => {
    const selfId = currentUserId.value
    return activeUsers.value.filter((user) => user.id !== selfId)
  })

  const activeCollaboratorCount = computed(() => activeCollaborators.value.length)

  function getFieldCollaborators(fieldId: string): YjsPresenceUser[] {
    const normalizedFieldId = fieldId.trim()
    if (!normalizedFieldId) return []
    const selfId = currentUserId.value
    return activeUsers.value.filter((user) => (
      user.id !== selfId
      && user.fieldIds.includes(normalizedFieldId)
    ))
  }

  /** Closes the connection and drops the document; the record that is open stays the same. */
  function teardown() {
    // Bump generation so any in-flight connect() await aborts before it
    // creates a socket/doc that nobody is going to watch.
    connectGen += 1
    cancelResync()
    pendingRefusal?.stop()
    pendingRefusal = null
    if (socket) {
      if (currentRecordId) {
        socket.emit('yjs:unsubscribe', { recordId: currentRecordId })
      }
      socket.disconnect()
      socket = null
    }
    if (doc.value) {
      doc.value.destroy()
      doc.value = null
    }
    connected.value = false
    synced.value = false
    presence.value = null
  }

  function disconnect() {
    cancelReopen()
    teardown()
    currentRecordId = null
  }

  // Auto-connect when recordId changes
  const stopRecordWatch = watch(
    recordId,
    (newId) => {
      if (newId) connect(newId)
      else disconnect()
    },
    { immediate: true },
  )

  function dispose(): void {
    try { stopRecordWatch() } catch { /* ignore */ }
    if (pendingRefusal && socket?.connected) {
      // Unsubscribing now would discard the queued change before validation.
      pendingRefusal.detach()
      pendingRefusal = null
      socket = null
    }
    disconnect()
  }

  if (options.registerUnmount !== false) {
    onUnmounted(dispose)
  }

  return {
    doc,
    connected,
    synced,
    error,
    refreshNeeded,
    readOnly,
    presence,
    activeUsers,
    activeCollaborators,
    activeCollaboratorCount,
    connect,
    disconnect,
    dispose,
    setActiveField,
    getFieldCollaborators,
  }
}
