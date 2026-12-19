/**
 * Fail closed after the latch (ADR v5 B.1 "闩" item 3, A.2; appendix X.8 E1; MO-A2b).
 *
 * Once multi-organization data is latched, a process that is not in strict mode must not take traffic, join realtime
 * rooms or consume jobs: it reads and writes without an organization predicate. This module holds what the process
 * knows about the latch and decides:
 *
 * - AT STARTUP the server reads the latch before it starts anything that consumes work. A fenced process answers 503
 *   `MULTI_ORG_LATCHED` on every business endpoint (session and platform-administration endpoints excepted, so an
 *   operator can still sign in, read the readiness report and run the organization commands) and starts no realtime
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
 * database at startup starts unfenced (it can read and write nothing) and re-reads from the start; its first successful
 * read decides, and finding the latch down stops it as above.
 */
import type { NextFunction, Request, RequestHandler, Response } from 'express'
import { isFencedByLatch, type MultiOrgLatch } from './multi-org-mode'

/** Paths a fenced process still serves: health, session endpoints, and the platform commands that recover the service. */
export const MULTI_ORG_FENCE_EXEMPT_PREFIXES: readonly string[] = Object.freeze([
  '/health',
  '/api/health',
  '/api/auth',
  '/api/admin/orgs',
  '/api/admin/directory/sources',
])

export const MULTI_ORG_LATCHED_CODE = 'MULTI_ORG_LATCHED'
export const MULTI_ORG_LATCHED_MESSAGE = 'Multi-organization data is latched and this server is not in strict mode'
/** The exit code of a process that stopped because it found the latch down; its supervisor restarts it fenced. */
export const MULTI_ORG_LATCHED_EXIT_CODE = 75

export interface MultiOrgFenceOptions {
  /** Reads the persisted latch (fail-closed). */
  readonly readLatch: () => Promise<MultiOrgLatch>
  /** Whether this process is in strict mode, evaluated at each check. */
  readonly strict: () => boolean
  /** Called once, the first time a running check finds the process fenced. */
  readonly onFenced?: (latch: MultiOrgLatch) => void
  readonly pollMs?: number
}

export class MultiOrgFence {
  private latch: MultiOrgLatch = 'unknown'
  private checked = false
  private fenced = false
  private timer: NodeJS.Timeout | null = null
  private notified = false

  constructor(private readonly options: MultiOrgFenceOptions) {}

  /** Reads the latch and returns whether the process is fenced. Fencing is sticky: a fenced process never unfences. */
  async check(): Promise<boolean> {
    this.latch = await this.options.readLatch()
    this.checked = true
    if (isFencedByLatch(this.latch, this.options.strict())) this.fenced = true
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

  /** One running check (exported for tests): fences and notifies once. */
  async tick(): Promise<void> {
    const fenced = await this.check()
    if (fenced && !this.notified) {
      this.notified = true
      this.stop()
      this.options.onFenced?.(this.latch)
    }
  }

  /** Fenced by a check. The server reads the latch before it listens, so nothing is served before the first check. */
  isFenced(): boolean {
    return this.fenced
  }

  /** Whether the latch has been read at least once. */
  hasChecked(): boolean {
    return this.checked
  }

  latchState(): MultiOrgLatch {
    return this.latch
  }
}

function exempt(path: string): boolean {
  const lower = path.toLowerCase()
  return MULTI_ORG_FENCE_EXEMPT_PREFIXES.some(prefix => lower === prefix || lower.startsWith(`${prefix}/`))
}

/** Answers 503 MULTI_ORG_LATCHED for every API path but the exempt ones while the process is fenced. */
export function multiOrgFenceMiddleware(fence: MultiOrgFence): RequestHandler {
  return (req: Request, res: Response, next: NextFunction) => {
    if (!fence.isFenced() || exempt(req.path)) return next()
    if (!req.path.toLowerCase().startsWith('/api/') && req.path.toLowerCase() !== '/api') return next()
    res.setHeader('Cache-Control', 'no-store')
    res.status(503).json({ ok: false, error: { code: MULTI_ORG_LATCHED_CODE, message: MULTI_ORG_LATCHED_MESSAGE } })
  }
}
