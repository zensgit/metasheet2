/**
 * MO-A2b / appendix X.8 E1: the closed list of what consumes work in this process, and where a fenced process stops it.
 *
 * 1. startOnce (src/index.ts) reads the multi-organization latch before anything that takes work starts, and a fenced
 *    process returns from that branch: every consumer start below must come after it. The starts are pinned in order
 *    (CONSUMER_STARTS): a new consumer changes the list and must be added here deliberately; one placed before the
 *    branch is refused outright.
 * 2. Every source file that runs a recurring timer (setInterval, a cron schedule) is classified (TIMER_FILES): started by
 *    startOnce after the branch, stopped by the fenced branch, housekeeping that touches no business data, or scoped to a
 *    request or run a fenced process never accepts. A new file with a timer is unclassified until added here.
 * tests/unit/multi-org-fenced-startup.test.ts proves the branch at runtime (no consumer starts when fenced).
 */
import { readdirSync, readFileSync, statSync } from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'

const SRC = path.resolve(__dirname, '../../src')
const INDEX = path.join(SRC, 'index.ts')

/** The consumer starts in startOnce, in source order, all after the latch check. */
const CONSUMER_STARTS: readonly string[] = [
  'this.listenHttp(', // the fenced branch's own listen (serves health, session and platform-organization paths only)
  'initializeEventBusService(', 'pendingAutomationService.init(', 'projectionService.subscribe(',
  'startApprovalProjectionSweepScheduler(', 'setInterval(', 'initializeDataSourceManager(', 'startHandoffNoticeRecovery(',
  'startHandoffFlowRecovery(', 'startDirectorySyncScheduler(', 'startApprovalSlaScheduler(', 'startAttendanceScheduler(',
  'startTaskScheduler(', 'startWebhookRetryScheduler(', 'attachmentRuntime.startWorkers(',
  'startLedgerRetentionScheduler(', 'startDingTalkGroupDeliveryRetentionScheduler(',
  'startDingTalkCardPersonDeliveryRetentionScheduler(', 'startUserRecycleSweeper(', 'this.activateLoadedPlugins(',
  'collabService.initialize(', 'setInterval(', 'this.metricsStreamService.initialize(',
  'this.dingtalkInteractiveCardStreamWorker.initialize(', 'this.recoveryArchiveApplication.startWorker(',
  'startOperationAuditRetention(', 'startAuditLogPartitionEnsure(', 'startMultitableAttachmentCleanup(',
  'startMetaRevisionRetention(', 'startFilesOrphanBlobRetention(', 'startMultitableAttachmentBlobPurge(',
  'startNotificationRetention(', 'startElearningMediaWorkers(',
]

type TimerClass =
  | { kind: 'startOnce'; via: string }
  | { kind: 'stopped-when-fenced'; via: string }
  | { kind: 'housekeeping'; why: string }
  | { kind: 'scoped'; why: string }
  | { kind: 'not-loaded'; why: string }

const H = (why: string): TimerClass => ({ kind: 'housekeeping', why })
const S = (via: string): TimerClass => ({ kind: 'startOnce', via })

/** Every src file (index.ts aside) with a recurring timer. */
const TIMER_FILES: Readonly<Record<string, TimerClass>> = {
  'admin/user-recycle-scheduler.ts': S('startUserRecycleSweeper'),
  'audit/AuditLogSubscriber.ts': H('flushes audit records this process buffered from its own requests'),
  'audit/audit-partition-schedule.ts': S('startAuditLogPartitionEnsure'),
  'audit/operation-audit-retention.ts': S('startOperationAuditRetention'),
  'collab/yjs-sync-service.ts': S('collabService.initialize (Yjs service)'),
  'core/EventBusService.ts': S('initializeEventBusService'),
  'core/plugin-state-manager.ts': H('expires in-memory plugin state'),
  'db/sharding/sharded-pool-manager.ts': H('pool health checks'),
  'directory/directory-sync.ts': { kind: 'scoped', why: 'heartbeat of a sync run, which only the scheduler or a request starts' },
  'gateway/APIGateway.ts': H('rate-limit window cleanup'),
  'gateway/CircuitBreaker.ts': H('circuit window cleanup'),
  'guards/SafetyGuard.ts': H('expires confirmation tokens'),
  'guards/idempotency.ts': H('expires idempotency keys'),
  'integration/db/connection-pool.ts': H('pool metrics'),
  'integration/rate-limiting/token-bucket.ts': H('token bucket cleanup'),
  'messaging/pattern-manager.ts': H('message pattern cache cleanup and metrics'),
  'middleware/rate-limiter.ts': H('rate-limit window cleanup'),
  'multitable/attachment-orphan-retention.ts': S('startMultitableAttachmentCleanup / startMultitableAttachmentBlobPurge'),
  'multitable/automation-durable-dispatch-loop.ts': S('pendingAutomationService.init (durable automation dispatch)'),
  'multitable/automation-scheduler.ts': S('pendingAutomationService.init (scheduled automations)'),
  'multitable/meta-revision-retention.ts': S('startMetaRevisionRetention'),
  'multitable/notification-retention.ts': S('startNotificationRetention'),
  'multitable/recovery-archive-restore-worker.ts': S('this.recoveryArchiveApplication.startWorker'),
  'multitable/stock-preparation-handoff-flow.ts': S('startHandoffFlowRecovery'),
  'multitable/stock-preparation-row-handoff.ts': S('startHandoffNoticeRecovery'),
  'observability/MetricsCollector.ts': H('metric aggregation'),
  'observability/ObservabilityManager.ts': H('profiling samples'),
  'org/multi-org-fence.ts': H('the latch re-read itself'),
  'plugins/event-example-plugin.example.ts': { kind: 'not-loaded', why: 'example source, not a plugin the server loads' },
  'plugins/event-example-plugin.ts': { kind: 'not-loaded', why: 'example source, not a plugin the server loads' },
  'sandbox/SandboxManager.ts': { kind: 'scoped', why: 'times one sandboxed execution a request started' },
  'services/ApprovalProjectionSweepScheduler.ts': S('startApprovalProjectionSweepScheduler'),
  'services/ApprovalSlaScheduler.ts': S('startApprovalSlaScheduler (approval timeouts)'),
  'services/AttendanceScheduler.ts': S('startAttendanceScheduler'),
  'services/CacheService.ts': H('cache expiry'),
  'services/HealthAggregatorService.ts': H('health checks'),
  'services/LedgerRetentionScheduler.ts': S('startLedgerRetentionScheduler'),
  'services/MetricsStreamService.ts': S('this.metricsStreamService.initialize'),
  'services/QueueService.ts': S('this.activateLoadedPlugins (plugin queue service)'),
  'services/SecurityService.ts': H('expires security throttling state'),
  'services/WebhookRetryScheduler.ts': S('startWebhookRetryScheduler'),
  'services/approval-attachment-runtime.ts': S('attachmentRuntime.startWorkers'),
  'services/elearning-media-runtime.ts': S('startElearningMediaWorkers'),
  'services/files-orphan-blob-retention.ts': S('startFilesOrphanBlobRetention'),
  'services/task-scheduler.ts': S('startTaskScheduler'),
  'workflow/BPMNWorkflowEngine.ts': { kind: 'stopped-when-fenced', via: 'routes/workflow.ts initializes it on load; the fenced branch calls shutdownWorkflowEngine()' },
}

function startOnceBody(): { body: string; branch: number } {
  const source = readFileSync(INDEX, 'utf8')
  const start = source.indexOf('  private async startOnce(): Promise<void> {')
  const end = source.lastIndexOf('  /**', source.indexOf('Binds the HTTP server for the fenced start', start))
  expect(start).toBeGreaterThan(0)
  expect(end).toBeGreaterThan(start)
  const body = source.slice(start, end)
  return { body, branch: body.indexOf('if (await this.multiOrgFence.checkAtStartup()) {') }
}

const START_CALL = /(?<![\w.])((?:this\.)?[\w.]*?(?:start[A-Z]\w*|startWorkers?|initialize\w*|activateLoadedPlugins|setInterval|subscribe|listenHttp|init)\s*\()/g

/** Calls only: line comments and string literal contents are blanked first; stops (unsubscribe) are not starts. */
function startCalls(code: string): string[] {
  const stripped = code
    .replace(/\/\/[^\n]*/g, '')
    .replace(/'(?:[^'\\\n]|\\.)*'|"(?:[^"\\\n]|\\.)*"|`(?:[^`\\]|\\.)*`/g, '""')
  return [...stripped.matchAll(START_CALL)].map(m => m[1].replace(/\s+/g, '')).filter(name => !/unsubscribe\($/.test(name))
}

function filesBelow(dir: string): string[] {
  return readdirSync(dir).flatMap(name => {
    const full = path.join(dir, name)
    if (statSync(full).isDirectory()) return name === '__tests__' || name === 'tests' ? [] : filesBelow(full)
    return /\.(ts|js|cjs|mjs)$/.test(name) && !/\.test\.ts$/.test(name) ? [full] : []
  })
}

describe('MO-A2b fenced consumers (X.8 E1 closed list)', () => {
  it('reads the latch in startOnce before any consumer starts, and the fenced branch returns', () => {
    const { body, branch } = startOnceBody()
    expect(branch).toBeGreaterThan(0)
    const before = startCalls(body.slice(0, branch)).filter(name => name !== 'startOnce(')
    expect(before, 'a consumer starts before the latch check').toEqual([])
    const fenced = body.slice(branch, body.indexOf('\n    }\n', branch))
    expect(fenced).toContain('await shutdownWorkflowEngine()')
    expect(fenced).toContain('await this.listenHttp()')
    expect(fenced.trimEnd().endsWith('return')).toBe(true)
    // Inside the fenced branch the latch is re-read only by a provisional fence (round 6 A2B-1b); the unfenced path
    // starts re-reading right after the branch.
    expect(fenced.match(/this\.multiOrgFence\.start\(\)/g)).toHaveLength(1)
    expect(fenced).toContain('if (this.multiOrgFence.isProvisional()) this.multiOrgFence.start()')
    expect(body.slice(branch + fenced.length).indexOf('this.multiOrgFence.start()')).toBeGreaterThan(0)
  })

  it('pins every consumer start after the check (a new one must be added here)', () => {
    const { body, branch } = startOnceBody()
    const after = startCalls(body.slice(branch))
    expect(after).toEqual([...CONSUMER_STARTS])
  })

  it('classifies every source file with a recurring timer', () => {
    const files = filesBelow(SRC)
      .filter(file => file !== INDEX && /setInterval\(|cron\.schedule\(|new CronJob\(/.test(readFileSync(file, 'utf8')))
      .map(file => path.relative(SRC, file).split(path.sep).join('/'))
      .sort()
    expect(files).toEqual(Object.keys(TIMER_FILES).sort())
    // A startOnce consumer names a start that is on the pinned list.
    for (const [file, entry] of Object.entries(TIMER_FILES)) {
      if (entry.kind !== 'startOnce') continue
      const names = entry.via.split(/ \/ | \(/)[0].split(' / ').map(name => name.trim())
      expect(CONSUMER_STARTS.some(start => names.some(name => start.startsWith(name.replace(/\(.*$/, '')))), file).toBe(true)
    }
  })
})
