/**
 * MO-A2b / appendix X.8 E1 at the server: a process that finds the multi-organization latch down and is not in strict
 * mode takes no traffic, joins no realtime room and consumes no job.
 * - fenced at startup: business API paths answer 503 MULTI_ORG_LATCHED, health and session paths answer, and none of
 *   the background consumers startOnce starts is started (the same consumers are started when the latch is absent —
 *   the control that proves the recording sees them);
 * - fenced while running: the process stops like a SIGTERM and exits with code 75, so its supervisor restarts it fenced.
 * The latch reader and the exit are passed by code (MetaSheetServerOptions.multiOrg); production passes neither.
 */
import http from 'http'
import net from 'net'
import { afterEach, describe, expect, it, vi } from 'vitest'

const started = vi.hoisted(() => ({ calls: [] as string[] }))
function recording<T extends Record<string, unknown>>(module: T, names: string[], label: string): T {
  const wrapped: Record<string, unknown> = { ...module }
  for (const name of names) {
    const original = module[name] as (...args: unknown[]) => unknown
    wrapped[name] = (...args: unknown[]) => { started.calls.push(`${label}.${name}`); return original(...args) }
  }
  return wrapped as T
}
vi.mock('../../src/integration/events/event-bus-service', async (importOriginal) =>
  recording(await importOriginal<Record<string, unknown>>(), ['initializeEventBusService'], 'event-bus'))
vi.mock('../../src/services/task-scheduler', async (importOriginal) =>
  recording(await importOriginal<Record<string, unknown>>(), ['startTaskScheduler'], 'task'))
vi.mock('../../src/admin/user-recycle-scheduler', async (importOriginal) =>
  recording(await importOriginal<Record<string, unknown>>(), ['startUserRecycleSweeper'], 'user-recycle'))
vi.mock('../../src/multitable/stock-preparation-row-handoff', async (importOriginal) =>
  recording(await importOriginal<Record<string, unknown>>(), ['startHandoffNoticeRecovery'], 'handoff-notice'))
vi.mock('../../src/multitable/stock-preparation-handoff-flow', async (importOriginal) =>
  recording(await importOriginal<Record<string, unknown>>(), ['startHandoffFlowRecovery'], 'handoff-flow'))
vi.mock('../../src/directory/directory-sync-scheduler', async (importOriginal) =>
  recording(await importOriginal<Record<string, unknown>>(), ['startDirectorySyncScheduler'], 'directory-sync'))
vi.mock('../../src/services/ApprovalSlaScheduler', async (importOriginal) =>
  recording(await importOriginal<Record<string, unknown>>(), ['startApprovalSlaScheduler'], 'approval-sla'))
vi.mock('../../src/services/AttendanceScheduler', async (importOriginal) =>
  recording(await importOriginal<Record<string, unknown>>(), ['startAttendanceScheduler'], 'attendance'))
vi.mock('../../src/services/WebhookRetryScheduler', async (importOriginal) =>
  recording(await importOriginal<Record<string, unknown>>(), ['startWebhookRetryScheduler'], 'webhook-retry'))
vi.mock('../../src/services/LedgerRetentionScheduler', async (importOriginal) =>
  recording(await importOriginal<Record<string, unknown>>(), ['startLedgerRetentionScheduler'], 'ledger-retention'))
vi.mock('../../src/services/dingtalk-group-delivery-retention-scheduler', async (importOriginal) =>
  recording(await importOriginal<Record<string, unknown>>(), ['startDingTalkGroupDeliveryRetentionScheduler'], 'dingtalk-group-retention'))
vi.mock('../../src/services/ApprovalProjectionSweepScheduler', async (importOriginal) =>
  recording(await importOriginal<Record<string, unknown>>(), ['startApprovalProjectionSweepScheduler'], 'approval-projection'))

import { MetaSheetServer } from '../../src/index'
import type { MultiOrgLatch } from '../../src/org/multi-org-mode'
import * as observability from '../../src/config/observability'
import * as workflow from '../../src/routes/workflow'

const servers: MetaSheetServer[] = []
afterEach(async () => {
  for (const server of servers.splice(0)) await server.stop().catch(() => undefined)
  started.calls.length = 0
})

async function canListen(): Promise<boolean> {
  return new Promise(resolve => {
    const s = net.createServer()
    s.once('error', () => resolve(false))
    s.listen(0, '127.0.0.1', () => s.close(() => resolve(true)))
  })
}

function get(server: MetaSheetServer, path: string): Promise<{ status: number; body: string }> {
  const addr = server.getAddress()
  if (!addr || typeof addr === 'string') throw new Error('no address')
  return new Promise((resolve, reject) => {
    http.get(`http://127.0.0.1:${addr.port}${path}`, res => {
      let body = ''
      res.setEncoding('utf8')
      res.on('data', chunk => { body += chunk })
      res.on('end', () => resolve({ status: res.statusCode ?? 0, body }))
    }).on('error', reject)
  })
}

async function startWith(readLatch: () => Promise<MultiOrgLatch>, extra: { pollMs?: number; exitOnLatch?: (code: number) => void; buildCompleteOverride?: boolean } = {}): Promise<MetaSheetServer> {
  const server = new MetaSheetServer({ port: 0, host: '127.0.0.1', manageProcessSignals: false, multiOrg: { readLatch, ...extra } })
  servers.push(server)
  await server.start()
  return server
}

describe('MO-A2b fenced startup', () => {
  it('requires integration-scoped DingTalk credentials before strict consumers start', async () => {
    // Stops a permitted start right behind the check, in both modes, before any worker or socket runs.
    const first = vi.spyOn(observability, 'loadObservabilityConfig').mockImplementation(() => { throw new Error('first consumer') })
    try {
      vi.stubEnv('MULTI_ORG_ENABLED', 'true')
      vi.stubEnv('EXTERNAL_LOGIN_REALTIME_REVALIDATION_ENABLED', 'true')
      vi.stubEnv('ENABLE_METRICS_STREAM', 'false')
      for (const [strict, scoped] of [[false, ''], [true, 'true'], [true, 'TRUE'], [true, '']] as const) {
        vi.stubEnv('DINGTALK_INTEGRATION_SCOPED_CREDENTIALS_ENABLED', scoped)
        const blocked = strict && scoped !== 'true'
        await expect(startWith(async () => 'absent', { buildCompleteOverride: strict }))
          .rejects.toThrow(blocked ? 'DINGTALK_INTEGRATION_SCOPED_CREDENTIALS_ENABLED' : 'first consumer')
        expect(first).toHaveBeenCalledTimes(blocked ? 0 : 1)
        first.mockClear()
      }
    } finally {
      first.mockRestore()
      vi.unstubAllEnvs()
    }
  }, 60_000)

  it('refuses strict mode before starting consumers when realtime revalidation is off', async () => {
    vi.stubEnv('MULTI_ORG_ENABLED', 'true')
    vi.stubEnv('EXTERNAL_LOGIN_REALTIME_REVALIDATION_ENABLED', 'TRUE')
    try {
      await expect(startWith(async () => 'absent', { buildCompleteOverride: true }))
        .rejects.toThrow('EXTERNAL_LOGIN_REALTIME_REVALIDATION_ENABLED')
      expect(started.calls).toEqual([])
    } finally {
      vi.unstubAllEnvs()
    }
  }, 60_000)

  it('refuses the metrics stream in strict mode before starting any consumer', async () => {
    // Stop the permitted starts right behind the checks, in both modes, before any worker or socket runs.
    const first = vi.spyOn(observability, 'loadObservabilityConfig').mockImplementation(() => { throw new Error('first consumer') })
    try {
      vi.stubEnv('MULTI_ORG_ENABLED', 'true')
      vi.stubEnv('EXTERNAL_LOGIN_REALTIME_REVALIDATION_ENABLED', 'true')
      vi.stubEnv('DINGTALK_INTEGRATION_SCOPED_CREDENTIALS_ENABLED', 'true')
      for (const [strict, stream] of [[false, 'true'], [true, 'TRUE'], [true, 'true']] as const) {
        vi.stubEnv('ENABLE_METRICS_STREAM', stream)
        const server = new MetaSheetServer({
          port: 0, manageProcessSignals: false,
          multiOrg: { buildCompleteOverride: strict, readLatch: async () => 'absent' },
        })
        servers.push(server)
        const blocked = strict && stream === 'true'
        await expect(server.start()).rejects.toThrow(blocked ? 'ENABLE_METRICS_STREAM' : 'first consumer')
        expect(first).toHaveBeenCalledTimes(blocked ? 0 : 1)
        first.mockClear()
      }
    } finally {
      first.mockRestore()
      vi.unstubAllEnvs()
    }
  }, 60_000)

  it('starts the background consumers when the latch is absent (control)', async () => {
    if (!await canListen()) return
    const server = await startWith(async () => 'absent')
    expect((await get(server, '/api/plugins')).status).toBe(200)
    expect(started.calls.length).toBeGreaterThanOrEqual(5)
    expect(started.calls).toEqual(expect.arrayContaining(['event-bus.initializeEventBusService', 'task.startTaskScheduler', 'directory-sync.startDirectorySyncScheduler']))
  }, 60_000)

  it('serves only health and session paths, and starts no consumer, when the latch is down', async () => {
    if (!await canListen()) return
    for (const latch of ['latched', 'unknown'] as const) {
      const server = await startWith(async () => latch)
      const business = await get(server, '/api/plugins')
      expect(business.status, latch).toBe(503)
      expect(JSON.parse(business.body)).toEqual({ ok: false, error: { code: 'MULTI_ORG_LATCHED', message: 'Multi-organization data is latched and this server is not in strict mode' } })
      expect((await get(server, '/health')).status).not.toBe(503)
      expect((await get(server, '/api/admin/orgs')).status).not.toBe(503)
      expect(started.calls, latch).toEqual([])
      await server.stop()
    }
  }, 60_000)

  it('stops and exits with code 75 when the latch falls while it runs', async () => {
    if (!await canListen()) return
    let latch: MultiOrgLatch = 'absent'
    let exitCode: number | undefined
    const exitOnLatch = vi.fn((code: number) => { exitCode = code })
    const server = await startWith(async () => latch, { pollMs: 25, exitOnLatch })
    expect((await get(server, '/api/plugins')).status).toBe(200)
    latch = 'latched'
    for (let i = 0; i < 200 && exitCode === undefined; i++) await new Promise(resolve => setTimeout(resolve, 25))
    expect(exitOnLatch).toHaveBeenCalledTimes(1)
    expect(exitCode).toBe(75)
  }, 60_000)

  it('starts fenced when the latch cannot be read, and restarts (code 75) once it reads not down (round 6 A2B-1b)', async () => {
    if (!await canListen()) return
    let latch: MultiOrgLatch = 'unreachable'
    let reads = 0
    let exitCode: number | undefined
    const exitOnLatch = vi.fn((code: number) => { exitCode = code })
    const server = await startWith(async () => { reads += 1; return latch }, { pollMs: 25, exitOnLatch })
    const business = await get(server, '/api/plugins')
    expect(business.status).toBe(503)
    expect(JSON.parse(business.body).error.code).toBe('MULTI_ORG_LATCHED')
    expect((await get(server, '/health')).status).not.toBe(503)
    expect(started.calls).toEqual([])
    // Still unreadable: it keeps reading and keeps serving nothing.
    for (let i = 0; i < 8; i++) await new Promise(resolve => setTimeout(resolve, 25))
    expect(reads).toBeGreaterThan(1)
    expect(exitOnLatch).not.toHaveBeenCalled()
    latch = 'absent'
    for (let i = 0; i < 200 && exitCode === undefined; i++) await new Promise(resolve => setTimeout(resolve, 25))
    expect(exitOnLatch).toHaveBeenCalledTimes(1)
    expect(exitCode).toBe(75)
    expect(started.calls).toEqual([])
  }, 60_000)

  it('stays fenced without restarting when the unreadable latch then reads down', async () => {
    if (!await canListen()) return
    let latch: MultiOrgLatch = 'unreachable'
    const exitOnLatch = vi.fn()
    const server = await startWith(async () => latch, { pollMs: 25, exitOnLatch })
    latch = 'latched'
    for (let i = 0; i < 12; i++) await new Promise(resolve => setTimeout(resolve, 25))
    expect((await get(server, '/api/plugins')).status).toBe(503)
    expect(exitOnLatch).not.toHaveBeenCalled()
    expect(started.calls).toEqual([])
  }, 60_000)
})
