/**
 * MO-A2b / appendix X.8 E1: the closed list of what consumes work in this process, and where a fenced process stops it.
 *
 * 1. startOnce (src/index.ts) reads the multi-organization latch before anything that takes work starts, and a fenced
 *    process returns from that branch: every consumer start below must come after it. The starts are pinned in order
 *    (CONSUMER_STARTS): a new consumer changes the list and must be added here deliberately. What runs before the
 *    branch is pinned statement by statement (BEFORE_LATCH_CHECK), not by a name pattern: the final review of
 *    1d6223dd4 placed a polling loop and a LISTEN there under names the pattern did not know, and both passed.
 * 2. Every source file that runs a recurring timer (setInterval, a cron schedule) is classified (TIMER_FILES): started by
 *    startOnce after the branch, stopped by the fenced branch, housekeeping that touches no business data, or scoped to a
 *    request or run a fenced process never accepts. A new file with a timer is unclassified until added here.
 * tests/unit/multi-org-fenced-startup.test.ts proves the branch at runtime (no consumer starts when fenced), and
 * tests/integration/multi-org-latch-fallback.db.test.ts records every statement a real fenced replica sends to its
 * database (none but the latch read, with the BPMN runtime and its poller on and recurring timers sped up).
 */
import { readdirSync, readFileSync, statSync } from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'

const SRC = path.resolve(__dirname, '../../src')
const INDEX = path.join(SRC, 'index.ts')

/** The consumer starts in startOnce, in source order, all after the latch check. */
const CONSUMER_STARTS: readonly string[] = [
  'this.listenHttp(', // the fenced branch's own listen (serves health, session and platform-organization paths only)
  'startWorkflowEngine(', // the BPMN runtime, initialized here since MO-A2b (it used to start when routes/workflow.ts loaded)
  'initializeEventBusService(', 'pendingAutomationService.init(', 'projectionService.subscribe(',
  'startApprovalProjectionSweepScheduler(', 'setInterval(', 'initializeDataSourceManager(', 'startHandoffNoticeRecovery(',
  'startHandoffFlowRecovery(', 'startDirectorySyncScheduler(',
  'startApprovalSlaScheduler(', 'startAttendanceScheduler(',
  'startTaskScheduler(', 'startWebhookRetryScheduler(', 'attachmentRuntime.startWorkers(',
  'startLedgerRetentionScheduler(', 'startDingTalkGroupDeliveryRetentionScheduler(',
  'startDingTalkCardPersonDeliveryRetentionScheduler(', 'startUserRecycleSweeper(', 'this.activateLoadedPlugins(',
  'collabService.initialize(', 'setInterval(', 'this.metricsStreamService.initialize(',
  'this.dingtalkInteractiveCardStreamWorker.initialize(', 'this.recoveryArchiveApplication.startWorker(',
  'startOperationAuditRetention(', 'startAuditLogPartitionEnsure(', 'startMultitableAttachmentCleanup(',
  'startMetaRevisionRetention(', 'startFilesOrphanBlobRetention(', 'startMultitableAttachmentBlobPurge(',
  'startNotificationRetention(', 'startApprovalPersonalNoticeWorker(', 'startElearningMediaWorkers(',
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
  'services/approval-personal-worker.ts': S('startApprovalPersonalNoticeWorker'),
  'services/elearning-media-runtime.ts': S('startElearningMediaWorkers'),
  'services/files-orphan-blob-retention.ts': S('startFilesOrphanBlobRetention'),
  'services/task-scheduler.ts': S('startTaskScheduler'),
  'workflow/BPMNWorkflowEngine.ts': S('startWorkflowEngine (routes/workflow.ts; the designer engine starts on a designer request a fenced process never serves)'),
}

/**
 * Everything startOnce runs before the latch check — comments and white space aside — in order. Nothing that sends a
 * statement, subscribes or schedules may join it: a new statement here fails this file whatever it is called.
 */
const BEFORE_LATCH_CHECK = [
  'private async startOnce(): Promise<void> {',
  'this.assertStartupNotCancelled()',
  'if (!this.portLocked) {',
  'try {',
  'const configService = this.injector.get(IConfigService)',
  "const configPort = await configService.get<number>('app.port')",
  "if (typeof configPort === 'number') {",
  'this.port = configPort',
  'this.logger.info(`Port configured via ConfigService: ${this.port}`)',
  '}',
  '} catch (e) {',
  'this.logger.warn(`Failed to load config from IoC container, using default/env port: ${this.port}`, e as Error)',
  '}',
  '}',
].join(' ')

/** Line comments dropped, white space collapsed (the region holds no string with `//` in it). */
function normalized(code: string): string {
  return code.replace(/\/\/[^\n]*/g, '').replace(/\s+/g, ' ').trim()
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
    // Positional and closed: exactly these statements run before the check.
    expect(normalized(body.slice(0, branch))).toBe(BEFORE_LATCH_CHECK)
    const fenced = body.slice(branch, body.indexOf('\n    }\n', branch))
    // The fenced branch starts nothing but its own listen (and, when provisional, the latch re-read).
    expect(startCalls(fenced)).toEqual(['this.listenHttp('])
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

  it('arms approval delivery after the listener and its cancellation check, and drains it on shutdown', () => {
    const { body } = startOnceBody()
    const listen = body.lastIndexOf('this.httpServer.listen(')
    const cancel = body.indexOf('this.assertStartupNotCancelled()', listen)
    const start = body.indexOf('this.stopApprovalPersonalNoticeWorker = startApprovalPersonalNoticeWorker(')
    expect(listen).toBeGreaterThan(0)
    expect(cancel).toBeGreaterThan(listen)
    expect(start).toBeGreaterThan(cancel)
    expect(body.slice(cancel, start)).toContain("process.env.NODE_ENV !== 'test' && !process.env.VITEST")
    expect(readFileSync(INDEX, 'utf8')).toContain('approvalProducerDrains.push(this.observeShutdownTask(this.stopApprovalPersonalNoticeWorker()))')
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

  it('initializes the BPMN engine only through startWorkflowEngine, which only startOnce calls, after the check', () => {
    const route = readFileSync(path.join(SRC, 'routes/workflow.ts'), 'utf8')
    const fn = route.indexOf('export function startWorkflowEngine(): void {')
    expect(fn).toBeGreaterThan(0)
    const fnBody = route.slice(fn, route.indexOf('\n}\n', fn))
    expect(route.match(/workflowEngine\.initialize\(/g)).toHaveLength(1)
    expect(fnBody).toContain('workflowEngine.initialize(')
    const callers = filesBelow(SRC).filter(file => /\bstartWorkflowEngine\(/.test(readFileSync(file, 'utf8')))
      .map(file => path.relative(SRC, file).split(path.sep).join('/')).sort()
    expect(callers).toEqual(['index.ts', 'routes/workflow.ts'])
    const index = readFileSync(INDEX, 'utf8')
    expect(index.match(/\bstartWorkflowEngine\(\)/g)).toHaveLength(1)
    const { body, branch } = startOnceBody()
    expect(body).toContain('if (!this.multiOrgFence.isStrict()) startWorkflowEngine()')
    expect(body.indexOf('startWorkflowEngine()')).toBeGreaterThan(body.indexOf('\n    }\n', branch))
  })
})
