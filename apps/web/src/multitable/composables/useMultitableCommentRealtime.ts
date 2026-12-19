import { onBeforeUnmount, watch } from 'vue'
import { io, type Socket } from 'socket.io-client'
import { installRealtimeReconnect, type RealtimeReconnectHandle } from '../../utils/realtimeReconnect'
import { useAuth } from '../../composables/useAuth'
import { getApiBase } from '../../utils/api'
import type { MultitableComment } from '../types'
import { normalizeMultitableComment } from '../api/client'

type CommentRecordRoom = { spreadsheetId: string; rowId: string }

type CommentEventPayload = {
  spreadsheetId?: string
  containerId?: string
  comment?: Partial<MultitableComment> & {
    containerId?: string
    spreadsheetId?: string
    targetId?: string
    rowId?: string
    targetFieldId?: string | null
  }
  commentId?: string
  targetId?: string
  rowId?: string
  targetFieldId?: string | null
  fieldId?: string | null
  authorId?: string
}

type MaybeReactive<T> = T | { value: T } | (() => T)

type UseMultitableCommentRealtimeOptions = {
  sheetId: MaybeReactive<string | null | undefined>
  selectedRecordId: MaybeReactive<string | null | undefined>
  commentsVisible: MaybeReactive<boolean>
  reloadSelectedRecordComments: () => Promise<void>
  refreshUnreadCount?: () => Promise<void>
}

function readValue<T>(source: MaybeReactive<T>): T {
  if (typeof source === 'function') {
    return (source as () => T)()
  }
  if (source && typeof source === 'object' && 'value' in source) {
    return source.value as T
  }
  return source as T
}

function normalizeRealtimeComment(payload: CommentEventPayload['comment']): MultitableComment | null {
  if (!payload) return null
  const comment = normalizeMultitableComment(payload)
  if (!comment.id || !comment.containerId || !comment.targetId) return null
  return comment
}

function resolveRealtimeTargetId(payload: CommentEventPayload): string | null {
  if (typeof payload.targetId === 'string' && payload.targetId.trim().length > 0) return payload.targetId
  if (typeof payload.rowId === 'string' && payload.rowId.trim().length > 0) return payload.rowId
  const comment = normalizeRealtimeComment(payload.comment)
  if (comment?.targetId) return comment.targetId
  return null
}

export function useMultitableCommentRealtime(options: UseMultitableCommentRealtimeOptions) {
  const auth = useAuth()
  let socket: Socket | null = null
  let reconnectHandle: RealtimeReconnectHandle | null = null
  let activeSheetId: string | null = null
  let currentUserId: string | null = null
  let activeCommentRoom: CommentRecordRoom | null = null
  let commentJoinPending = false
  let connectionVersion = 0
  let connectionPromise: Promise<Socket | null> | null = null

  function selectedRecordMatches(rowId: string | null | undefined, sheetId?: string): boolean {
    const selectedSheetId = readValue(options.sheetId)?.trim()
    if (!selectedSheetId || (sheetId && sheetId !== selectedSheetId)) return false
    const selectedRecordId = readValue(options.selectedRecordId)?.trim()
    const commentsVisible = readValue(options.commentsVisible)
    return Boolean(commentsVisible && selectedRecordId && rowId && selectedRecordId === rowId)
  }

  function shouldReloadForComment(comment: MultitableComment): boolean {
    return selectedRecordMatches(comment.targetId, comment.containerId)
  }

  function joinCommentRoom(currentSocket: Socket) {
    if (!activeCommentRoom) return
    commentJoinPending = true
    currentSocket.emit('join-comment-record', activeCommentRoom)
  }

  function leaveCommentRoom() {
    commentJoinPending = false
    if (activeCommentRoom) socket?.emit('leave-comment-record', activeCommentRoom)
    activeCommentRoom = null
  }

  async function refreshUnreadIfNeeded(actorId?: string | null) {
    if (actorId && currentUserId && actorId === currentUserId) return
    await options.refreshUnreadCount?.()
  }

  function cleanupSocket() {
    connectionVersion++
    leaveCommentRoom()
    reconnectHandle?.stop()
    reconnectHandle = null
    if (socket) {
      if (activeSheetId) {
        socket.emit('leave-sheet', activeSheetId)
      }
      socket.disconnect()
    }
    socket = null
    activeSheetId = null
    currentUserId = null
    connectionPromise = null
  }

  async function ensureSocket(): Promise<Socket | null> {
    if (socket) return socket
    if (connectionPromise) return connectionPromise

    const version = connectionVersion
    connectionPromise = (async () => {
      try {
        const userId = await auth.getCurrentUserId().catch(() => null)
        if (version !== connectionVersion) return null
        currentUserId = userId
        const token = auth.getToken()

        const nextSocket = io(getApiBase() || window.location.origin, {
          autoConnect: true,
          transports: ['websocket'],
          auth: token ? { token } : undefined,
        })
        // After a reconnect the server knows nothing of the rooms of the old connection.
        reconnectHandle = installRealtimeReconnect(nextSocket, {
          onReconnected: () => {
            if (activeSheetId) nextSocket.emit('join-sheet', activeSheetId)
            joinCommentRoom(nextSocket)
          },
        })

        nextSocket.on('joined-comment-record', (room: CommentRecordRoom) => {
          if (nextSocket !== socket || !room?.spreadsheetId || !room.rowId) return
          if (room.spreadsheetId !== activeCommentRoom?.spreadsheetId || room.rowId !== activeCommentRoom.rowId
            || !selectedRecordMatches(room.rowId, room.spreadsheetId)) {
            // A leave can reach the server while it is still checking read access for the join.
            nextSocket.emit('leave-comment-record', room)
            return
          }
          if (!commentJoinPending) return
          commentJoinPending = false
          // Cover changes between the initial read (or disconnect) and successful authorization.
          void options.reloadSelectedRecordComments()
        })
        nextSocket.on('comment:created', (payload: CommentEventPayload) => {
          const comment = normalizeRealtimeComment(payload.comment)
          if (comment && shouldReloadForComment(comment)) {
            void options.reloadSelectedRecordComments()
          }
          void refreshUnreadIfNeeded(comment?.authorId)
        })
        nextSocket.on('comment:updated', (payload: CommentEventPayload) => {
          const comment = normalizeRealtimeComment(payload.comment)
          if (comment && shouldReloadForComment(comment)) {
            void options.reloadSelectedRecordComments()
          }
          void refreshUnreadIfNeeded(comment?.authorId ?? payload.authorId)
        })
        nextSocket.on('comment:resolved', (payload: CommentEventPayload) => {
          const targetId = resolveRealtimeTargetId(payload)
          if (
            typeof payload.commentId === 'string' &&
            payload.commentId.trim().length > 0 &&
            selectedRecordMatches(targetId, payload.containerId ?? payload.spreadsheetId)
          ) {
            void options.reloadSelectedRecordComments()
          }
          void refreshUnreadIfNeeded(payload.authorId)
        })
        nextSocket.on('comment:deleted', (payload: CommentEventPayload) => {
          const targetId = resolveRealtimeTargetId(payload)
          if (
            typeof payload.commentId === 'string' &&
            payload.commentId.trim().length > 0 &&
            selectedRecordMatches(targetId, payload.containerId ?? payload.spreadsheetId)
          ) {
            void options.reloadSelectedRecordComments()
          }
          void refreshUnreadIfNeeded(payload.authorId)
        })
        nextSocket.on('comment:mention', (payload: CommentEventPayload) => {
          const comment = normalizeRealtimeComment(payload.comment)
          if (comment && shouldReloadForComment(comment)) {
            void options.reloadSelectedRecordComments()
          }
          void refreshUnreadIfNeeded(comment?.authorId)
        })

        socket = nextSocket
        return nextSocket
      } finally {
        if (version === connectionVersion) connectionPromise = null
      }
    })()

    return connectionPromise
  }

  async function syncSheetRoom() {
    const nextSheetId = readValue(options.sheetId)?.trim() || null

    if (!nextSheetId) {
      cleanupSocket()
      return
    }

    const currentSocket = await ensureSocket()
    if (!currentSocket || currentSocket !== socket || nextSheetId !== readValue(options.sheetId)?.trim()) return

    // The presence room does not receive comments. The server checks row access on each record join.
    const rowId = readValue(options.commentsVisible) && readValue(options.selectedRecordId)?.trim()
    if (activeCommentRoom && (activeCommentRoom.spreadsheetId !== nextSheetId || activeCommentRoom.rowId !== rowId)) {
      leaveCommentRoom()
    }

    if (activeSheetId && activeSheetId !== nextSheetId) {
      currentSocket.emit('leave-sheet', activeSheetId)
    }
    if (activeSheetId !== nextSheetId) {
      currentSocket.emit('join-sheet', nextSheetId)
      activeSheetId = nextSheetId
    }
    if (rowId && !activeCommentRoom) {
      activeCommentRoom = { spreadsheetId: nextSheetId, rowId }
      joinCommentRoom(currentSocket)
    }
  }

  watch(
    () => [
      readValue(options.sheetId) ?? '',
      readValue(options.selectedRecordId) ?? '',
      readValue(options.commentsVisible),
    ] as const,
    () => {
      void syncSheetRoom()
    },
    { immediate: true },
  )

  onBeforeUnmount(cleanupSocket)

  return {
    reconnect: syncSheetRoom,
    disconnect: cleanupSocket,
  }
}
