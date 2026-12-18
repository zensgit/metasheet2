import { onBeforeUnmount, onMounted } from 'vue'
import { io, type Socket } from 'socket.io-client'
import { installRealtimeReconnect, type RealtimeReconnectHandle } from '../utils/realtimeReconnect'
import { useAuth } from '../composables/useAuth'
import { onTodoSessionChange } from '../todo/session'
import { getApiBase } from '../utils/api'

export type ApprovalCountSourceSystem = 'all' | 'platform' | 'plm'

export interface ApprovalCounts {
  count: number
  unreadCount: number
}

export interface ApprovalCountsUpdatedPayload extends ApprovalCounts {
  sourceSystem?: ApprovalCountSourceSystem
  countsBySourceSystem?: Partial<Record<ApprovalCountSourceSystem, ApprovalCounts>>
  reason?: string
  updatedAt?: string
}

interface UseApprovalCountsRealtimeOptions {
  onCountsUpdated: (payload: ApprovalCountsUpdatedPayload) => void
}

function stripApiSuffix(pathname: string): string {
  if (pathname === '/api') return '/'
  if (pathname.endsWith('/api')) return pathname.slice(0, -4) || '/'
  return pathname
}

export function resolveApprovalCountsRealtimeBaseUrl(apiBase = getApiBase()): string {
  const fallbackOrigin = typeof window !== 'undefined' ? window.location.origin : 'http://localhost:8900'
  const url = new URL(apiBase, fallbackOrigin)
  url.pathname = stripApiSuffix(url.pathname)
  return url.toString().replace(/\/$/, '')
}

function normalizeCount(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null
}

function normalizeCounts(value: unknown): ApprovalCounts | null {
  if (!value || typeof value !== 'object') return null
  const record = value as Record<string, unknown>
  const count = normalizeCount(record.count)
  const unreadCount = normalizeCount(record.unreadCount)
  if (count === null || unreadCount === null) return null
  return { count, unreadCount }
}

function normalizePayload(payload: unknown): ApprovalCountsUpdatedPayload | null {
  const root = normalizeCounts(payload)
  if (!root || !payload || typeof payload !== 'object') return null
  const record = payload as Record<string, unknown>
  const rawBySource = record.countsBySourceSystem && typeof record.countsBySourceSystem === 'object'
    ? record.countsBySourceSystem as Record<string, unknown>
    : {}
  const countsBySourceSystem: Partial<Record<ApprovalCountSourceSystem, ApprovalCounts>> = {}
  for (const source of ['all', 'platform', 'plm'] as const) {
    const counts = normalizeCounts(rawBySource[source])
    if (counts) countsBySourceSystem[source] = counts
  }
  return {
    ...root,
    sourceSystem: record.sourceSystem === 'platform' || record.sourceSystem === 'plm' ? record.sourceSystem : 'all',
    countsBySourceSystem,
    reason: typeof record.reason === 'string' ? record.reason : undefined,
    updatedAt: typeof record.updatedAt === 'string' ? record.updatedAt : undefined,
  }
}

export function useApprovalCountsRealtime(options: UseApprovalCountsRealtimeOptions) {
  const auth = useAuth()
  let socket: Socket | null = null
  let reconnectHandle: RealtimeReconnectHandle | null = null
  let disconnected = false
  let subscribed = false
  let connectionPromise: Promise<Socket | null> | null = null

  function cleanupSocket() {
    reconnectHandle?.stop()
    reconnectHandle = null
    socket?.disconnect()
    socket = null
    connectionPromise = null
  }

  async function ensureSocket(): Promise<Socket | null> {
    if (disconnected) return null
    subscribed = true
    if (socket) return socket
    if (connectionPromise) return connectionPromise

    connectionPromise = (async () => {
      try {
        const token = auth.getToken()
        if (disconnected || !token) return null

        const nextSocket = io(resolveApprovalCountsRealtimeBaseUrl(), {
          path: '/socket.io',
          transports: ['websocket', 'polling'],
          auth: { token },
        })
        // The per-user room is entered by the server at connect, so a reconnect needs nothing more.
        reconnectHandle = installRealtimeReconnect(nextSocket)

        nextSocket.on('approval:counts-updated', (payload: unknown) => {
          if (socket !== nextSocket) return
          const normalized = normalizePayload(payload)
          if (normalized) options.onCountsUpdated(normalized)
        })

        socket = nextSocket
        return nextSocket
      } finally {
        connectionPromise = null
      }
    })()

    return connectionPromise
  }

  onMounted(() => {
    if (import.meta.env.MODE !== 'test') void ensureSocket()
  })

  const stopSession = onTodoSessionChange(() => {
    if (!subscribed) return
    cleanupSocket()
    // Let useAuth finish writing the new token and the shell unmount any old badge.
    queueMicrotask(() => {
      if (subscribed && !disconnected && auth.getToken()) void ensureSocket()
    })
  })

  onBeforeUnmount(() => {
    stopSession()
    disconnected = true
    cleanupSocket()
  })

  return {
    reconnect: ensureSocket,
    disconnect: () => {
      subscribed = false
      cleanupSocket()
    },
  }
}
