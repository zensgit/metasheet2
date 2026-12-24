/**
 * Fail closed after the latch (ADR v5 B.1 "闩" item 3, A.2; appendix X.8 E1; MO-A2b).
 *
 * Once multi-organization data is latched, a process that is not in strict mode must not take traffic, join realtime
 * rooms or consume jobs: it reads and writes without an organization predicate. This module holds what the process
 * knows about the latch and decides:
 *
 * - AT STARTUP the server reads the latch before it starts anything that consumes work. A fenced process answers 503
 *   `MULTI_ORG_LATCHED` on every business endpoint (session and platform-administration endpoints excepted, so an
 *   operator can still sign in, read the readiness report and run the organization commands; the middleware is
 *   src/routes/multi-org-fence-middleware.ts) and starts no realtime
 *   server, no plugin and no background consumer at all (src/index.ts, `startOnce`; the closed list of consumers is
 *   pinned by tests/unit/multi-org-fence-consumers.guard.test.ts).
 * - WHILE RUNNING the process re-reads the latch every few seconds. When it finds the latch down (and it is not
 *   strict), it fences at once — every further business request is answered 503 — and asks the server to stop: the
 *   stop drains the realtime servers, the schedulers and the workers like a SIGTERM does, and the process exits so its
 *   supervisor restarts it, fenced, through the startup path. A compatibility replica therefore never serves another
 *   organization's data after the latch beyond the poll interval, and the owner step that creates the second
 *   organization drains compatibility replicas first (E1).
 *
 * The latch read is fail-closed (multi-org-mode.ts): a missing latch row fences. A process that cannot reach the
 * database at startup starts fenced as well (round 6 A2B-1b), but provisionally: it keeps re-reading, and its first
 * successful read decides — the latch down keeps it fenced as it is; the latch not down stops it the same way (exit
 * code 75), so its supervisor restarts it through the normal startup path with every consumer. A running process that
 * loses the database keeps its state until a read succeeds.
 */
import { isFencedAtStartup, isFencedByLatch, type MultiOrgLatch } from './multi-org-mode'

/** The exit code of a process that stopped because it found the latch down; its supervisor restarts it fenced. */
export const MULTI_ORG_LATCHED_EXIT_CODE = 75

export interface MultiOrgFenceOptions {
  /** Reads the persisted latch (fail-closed). */
  readonly readLatch: () => Promise<MultiOrgLatch>
  /** Whether this process is in strict mode, evaluated at each check. */
  readonly strict: () => boolean
  /** Called once, the first time a running check finds the process fenced. */
  readonly onFenced?: (latch: MultiOrgLatch) => void
  /** Called once, when a process fenced only because it could not read the latch at startup reads it not down. */
  readonly onRecovered?: (latch: MultiOrgLatch) => void
  readonly pollMs?: number
}

export class MultiOrgFence {
  private latch: MultiOrgLatch = 'unknown'
  private checked = false
  private fenced = false
  private timer: NodeJS.Timeout | null = null
  private notified = false
  private provisional = false

  constructor(private readonly options: MultiOrgFenceOptions) {}

  /**
   * The startup read: fenced when the latch is (or may be) down, and — provisionally — when it cannot be read. Fencing
   * is sticky: a fenced process never unfences; a provisional one is restarted once a read finds the latch not down.
   */
  async checkAtStartup(): Promise<boolean> {
    this.latch = await this.options.readLatch()
    this.checked = true
    const strict = this.options.strict()
    if (isFencedByLatch(this.latch, strict)) this.fenced = true
    else if (isFencedAtStartup(this.latch, strict)) { this.fenced = true; this.provisional = true }
    return this.fenced
  }

  /** A running read: fenced when the latch is (or may be) down. An unreadable latch changes nothing. */
  async check(): Promise<boolean> {
    this.latch = await this.options.readLatch()
    this.checked = true
    if (isFencedByLatch(this.latch, this.options.strict())) { this.fenced = true; this.provisional = false }
    return this.fenced
  }

  /** Re-reads the latch every `pollMs` once the process runs; the first fenced read triggers `onFenced`. */
  start(): void {
    if (this.timer) return
    const pollMs = this.options.pollMs ?? 5_000
    this.timer = setInterval(() => { void this.tick() }, pollMs)
    this.timer.unref?.()
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer)
    this.timer = null
  }

  /**
   * One running check (exported for tests). A process that started serving is fenced and told once. A process fenced
   * provisionally at startup already serves nothing: a latch found down makes its fence final; a latch read as not down
   * tells it once to restart through the normal startup path; an unreadable latch is read again.
   */
  async tick(): Promise<void> {
    const wasProvisional = this.provisional
    const fenced = await this.check()
    if (this.notified) return
    if (wasProvisional) {
      if (this.latch === 'unreachable') return
      // read down: the fence is final, and a fenced start already serves nothing — nothing more to do
      if (!this.provisional) { this.notified = true; this.stop(); return }
      this.notified = true
      this.stop()
      this.options.onRecovered?.(this.latch)
      return
    }
    if (fenced) {
      this.notified = true
      this.stop()
      this.options.onFenced?.(this.latch)
    }
  }

  /** Fenced only because the startup read could not reach the database; no read has succeeded since. */
  isProvisional(): boolean {
    return this.provisional
  }

  /** Fenced by a check. The server reads the latch before it listens, so nothing is served before the first check. */
  isFenced(): boolean {
    return this.fenced
  }

  /** Whether this process is in strict mode. */
  isStrict(): boolean {
    return this.options.strict()
  }

  /** Whether the latch has been read at least once. */
  hasChecked(): boolean {
    return this.checked
  }

  latchState(): MultiOrgLatch {
    return this.latch
  }
}
