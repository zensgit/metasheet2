/**
 * Automation Scheduler — V1
 * Manages cron and interval triggers.
 * Cron triggers use UTC minute-resolution next-occurrence scheduling; interval
 * triggers use a fixed setInterval cadence (chained bounded timeouts when the
 * interval exceeds the platform timer limit); date-field scans use a daily
 * self-re-arming setTimeout aligned to the rule's timeOfDay.
 */

import { Logger } from '../core/logger'
import {
  nextDateReminderTimerDelayMs,
  dateReminderTimeOfDayPassed,
  type ScheduleDateFieldConfig,
} from './automation-date-reminder'
import {
  getZonedParts,
  isValidIanaTimeZone,
  zonedMinuteKey,
  type ZonedParts,
  isZonedFallbackRepeat,
} from './automation-timezone'
import type { AutomationRule } from './automation-executor'
import type { RedisLeaderLock } from './redis-leader-lock'

const logger = new Logger('AutomationScheduler')

/** 'retry': the database could not be read, and running the rule again does nothing twice. */
export type ScheduleCallback = (rule: AutomationRule) => void | 'retry' | Promise<void | 'retry'>

/** Waits after a run that could not start: seven tries, about two hours. */
const RETRY_MINUTES = [1, 2, 4, 8, 16, 32, 60] as const

/**
 * Largest delay Node's setTimeout / setInterval honour (2^31-1 ms, about 24.8 days). A larger delay is
 * silently treated as 1 ms (plus a TimeoutOverflowWarning), so a yearly cron or a 30-day interval armed
 * directly would fire in a tight loop. Waits longer than this are split into intermediate timeouts that only
 * re-arm toward the same target instant (see `armRuleTimer`). Using the platform limit itself (not a smaller
 * chunk) keeps every wait that is legal today on exactly its previous single-timer path.
 */
export const MAX_TIMER_DELAY_MS = 2_147_483_647
/** How far before its target a timer may wake and still be waiting for it (see armRuleTimer). */
const EARLY_WAKE_TOLERANCE_MS = 1_000

/** The smallest `schedule.interval` period `register` arms; below it the rule is logged and skipped. */
export const MIN_SCHEDULE_INTERVAL_MS = 1000

/**
 * The ONE minutes-to-milliseconds conversion for `schedule.interval`. The rule editor's field is
 * `intervalMinutes`; the stored, scheduler-facing field is `intervalMs`. Used by the save path
 * (`normalizeIntervalTriggerConfigAtSave` in automation-service.ts) and by `register`'s read-time
 * fallback for rows saved before the save path converted. Returns `null` for anything that is not a
 * finite positive number of minutes, or that rounds below MIN_SCHEDULE_INTERVAL_MS. Rounded to whole
 * milliseconds, so a value derived from a stored `intervalMs` (intervalMs / 60000) converts back exactly.
 */
export function intervalMinutesToMs(minutes: unknown): number | null {
  if (typeof minutes !== 'number' || !Number.isFinite(minutes) || minutes <= 0) return null
  const ms = Math.round(minutes * 60_000)
  if (!Number.isFinite(ms) || ms < MIN_SCHEDULE_INTERVAL_MS) return null
  return ms
}

/**
 * Minimal Prometheus gauge shape used via dependency injection so the
 * scheduler module stays import-light and unit tests don't need a real
 * prom-client registry. Mirrors the subset of the gauge API we touch.
 */
export interface AutomationSchedulerLeaderGauge {
  labels(labels: {
    state: 'leader' | 'follower' | 'relinquished'
  }): { set(value: number): void }
}

/**
 * Optional leader-election configuration for the scheduler.
 * When provided the scheduler will attempt to acquire the lock at startup
 * and only run timers on the replica that currently holds it.
 */
export interface AutomationSchedulerLeaderOptions {
  leaderLock: RedisLeaderLock
  /** Redis key to claim. Default: 'automation-scheduler:leader'. */
  lockKey?: string
  /** Unique id for this process instance. */
  ownerId: string
  /** Lock TTL in ms. Default: 30_000. */
  ttlMs?: number
  /**
   * Renewal cadence in ms. Defaults to `ttlMs / 3` which gives two
   * renewal attempts before the TTL expires (handles one transient failure
   * without losing the lock).
   */
  renewIntervalMs?: number
}

/**
 * Optional second constructor argument for the scheduler — purely for
 * dependency injection of observability hooks.  Keeps the `leaderOptions`
 * API signature stable (Sprint 6 contract) while letting callers pass a
 * Prometheus gauge without threading it through leader-lock options.
 */
export interface AutomationSchedulerRuntimeOptions {
  /**
   * Prometheus gauge reporting the current leader state. Each transition
   * sets exactly one of the labels to `1` and the other two to `0`.
   */
  leaderStateGauge?: AutomationSchedulerLeaderGauge
}

type CronField = ReadonlySet<number>

interface ParsedCronExpression {
  minute: CronField
  hour: CronField
  dayOfMonth: CronField
  month: CronField
  dayOfWeek: CronField
  dayOfMonthWildcard: boolean
  dayOfWeekWildcard: boolean
}

function parseCronField(
  raw: string,
  min: number,
  max: number,
  options: { sundaySeven?: boolean } = {},
): { values: Set<number>; wildcard: boolean } | null {
  if (!raw) return null
  const values = new Set<number>()
  const wildcard = raw === '*'

  for (const piece of raw.split(',')) {
    if (!piece) return null
    const [rangePart, stepPart] = piece.split('/')
    if (piece.split('/').length > 2) return null
    const step = stepPart === undefined ? 1 : Number(stepPart)
    if (!Number.isInteger(step) || step < 1) return null

    let start: number
    let end: number
    if (rangePart === '*') {
      start = min
      end = max
    } else if (rangePart.includes('-')) {
      const [a, b] = rangePart.split('-')
      if (!a || !b || rangePart.split('-').length !== 2) return null
      start = Number(a)
      end = Number(b)
    } else {
      start = Number(rangePart)
      end = start
    }

    if (!Number.isInteger(start) || !Number.isInteger(end)) return null
    if (start < min || start > max || end < min || end > max) return null
    if (start > end) return null
    for (let v = start; v <= end; v += step) {
      values.add(options.sundaySeven && v === 7 ? 0 : v)
    }
  }

  if (values.size === 0) return null
  return { values, wildcard }
}

export function parseCronExpression(expression: string): ParsedCronExpression | null {
  const parts = expression.trim().split(/\s+/)
  if (parts.length !== 5) return null
  const [minuteRaw, hourRaw, domRaw, monthRaw, dowRaw] = parts
  const minute = parseCronField(minuteRaw, 0, 59)
  const hour = parseCronField(hourRaw, 0, 23)
  const dayOfMonth = parseCronField(domRaw, 1, 31)
  const month = parseCronField(monthRaw, 1, 12)
  const dayOfWeek = parseCronField(dowRaw, 0, 7, { sundaySeven: true })
  if (!minute || !hour || !dayOfMonth || !month || !dayOfWeek) return null
  return {
    minute: minute.values,
    hour: hour.values,
    dayOfMonth: dayOfMonth.values,
    month: month.values,
    dayOfWeek: dayOfWeek.values,
    dayOfMonthWildcard: dayOfMonth.wildcard,
    dayOfWeekWildcard: dayOfWeek.wildcard,
  }
}

function cronMatches(parsed: ParsedCronExpression, date: Date): boolean {
  if (!parsed.minute.has(date.getUTCMinutes())) return false
  if (!parsed.hour.has(date.getUTCHours())) return false
  if (!parsed.month.has(date.getUTCMonth() + 1)) return false

  const domMatches = parsed.dayOfMonth.has(date.getUTCDate())
  const dowMatches = parsed.dayOfWeek.has(date.getUTCDay())
  if (parsed.dayOfMonthWildcard && parsed.dayOfWeekWildcard) return true
  if (parsed.dayOfMonthWildcard) return dowMatches
  if (parsed.dayOfWeekWildcard) return domMatches
  // Standard cron semantics: when both DOM and DOW are restricted, either can match.
  return domMatches || dowMatches
}

/**
 * T2-5: cron-field match against a candidate UTC instant's LOCAL wall-clock in a timezone. Identical
 * OR-semantics to {@link cronMatches}, only the field source differs — `parts` are the zoned year/month/day/
 * hour/minute (day-of-week is derived from the civil date so it is locale-independent and never reads a
 * formatter weekday string).
 */
function cronMatchesZoned(parsed: ParsedCronExpression, parts: ZonedParts): boolean {
  if (!parsed.minute.has(parts.minute)) return false
  if (!parsed.hour.has(parts.hour)) return false
  if (!parsed.month.has(parts.month)) return false

  const dow = new Date(Date.UTC(parts.year, parts.month - 1, parts.day)).getUTCDay()
  const domMatches = parsed.dayOfMonth.has(parts.day)
  const dowMatches = parsed.dayOfWeek.has(dow)
  if (parsed.dayOfMonthWildcard && parsed.dayOfWeekWildcard) return true
  if (parsed.dayOfMonthWildcard) return dowMatches
  if (parsed.dayOfWeekWildcard) return domMatches
  return domMatches || dowMatches
}

/**
 * Look-back bound for DST fall-back dedup. A wall-clock minute repeats across at most the DST shift, which is
 * ≤ 1h for every modern IANA zone; 3h gives comfortable margin. The cost (≤180 cheap zoned-minute lookups) is
 * paid ONLY when a candidate already matched the cron — i.e. once per fired occurrence, not per scanned minute.
 */

/**
 * Resolve a cron schedule's timezone. Absent / 'UTC' / 'Etc/UTC' → `null` = the UTC fast path (behaviour
 * UNCHANGED from pre-T2-5). A persisted-junk tz must NOT throw in the scan loop (Q6 runtime defense): warn and
 * fall back to UTC.
 */
function resolveCronTimeZone(raw: string | undefined): string | null {
  if (typeof raw !== 'string') return null
  const tz = raw.trim()
  if (!tz || tz === 'UTC' || tz === 'Etc/UTC') return null
  if (!isValidIanaTimeZone(tz)) {
    logger.warn(`Invalid IANA timezone '${tz}' on a cron schedule — falling back to UTC`)
    return null
  }
  return tz
}


/** Leap-safe maximum day each month (1..12) can host (February = 29). */
const MONTH_MAX_DAYS: Readonly<Record<number, number>> = {
  1: 31, 2: 29, 3: 31, 4: 30, 5: 31, 6: 30,
  7: 31, 8: 31, 9: 30, 10: 31, 11: 30, 12: 31,
}

/**
 * True when a PARSED cron's day fields can never select a real calendar day.
 * Provably safe — only reports "impossible" when day-of-week is a wildcard
 * (otherwise the DOM/DOW OR-semantics could still match via a weekday, so the
 * day is reachable), day-of-month is restricted, and the smallest requested
 * day-of-month exceeds the largest day ANY restricted month can host.
 */
function dayUnreachable(parsed: ParsedCronExpression): boolean {
  // DOW restricted → a matching weekday can occur regardless of DOM (OR-semantics).
  if (!parsed.dayOfWeekWildcard) return false
  // DOM wildcard → every day is allowed.
  if (parsed.dayOfMonthWildcard) return false

  let maxHostableDay = 0
  for (const m of parsed.month) {
    const d = MONTH_MAX_DAYS[m] ?? 31
    if (d > maxHostableDay) maxHostableDay = d
  }
  let minRequestedDay = Infinity
  for (const d of parsed.dayOfMonth) {
    if (d < minRequestedDay) minRequestedDay = d
  }
  return minRequestedDay > maxHostableDay
}

/**
 * Cheap pre-check exposing {@link dayUnreachable} for a raw cron string so
 * `nextCronOccurrenceMs` (and tests) can prune day-impossible expressions —
 * e.g. `0 0 30 2 *` (February 30th) — instead of scanning ~5 years of minutes.
 * Returns `false` for unparseable input (that null path is handled by the
 * caller's own parse). February uses 29 so `0 0 29 2 *` is NOT pruned.
 */
export function cronHasNoMatchingDay(expression: string): boolean {
  const parsed = parseCronExpression(expression)
  if (!parsed) return false
  return dayUnreachable(parsed)
}

export function nextCronOccurrenceMs(
  expression: string,
  fromMs: number = Date.now(),
  timeZone?: string,
): number | null {
  const parsed = parseCronExpression(expression)
  if (!parsed) return null
  // Fast path: a day-impossible cron (e.g. Feb 30) would otherwise scan the full
  // ~5-year window before returning null. Short-circuit it up front.
  if (dayUnreachable(parsed)) return null
  // T2-5: resolve the schedule timezone. `null` = UTC fast path (UNCHANGED from pre-T2-5); a non-UTC IANA zone
  // interprets each candidate minute's LOCAL wall-clock. Invalid/junk tz already fell back to UTC via the
  // resolver. Spring-forward (Q2) is emergent: a non-existent local minute maps to NO UTC instant, so the
  // minute-scan simply never matches it and that day is skipped — no special case needed.
  const tz = resolveCronTimeZone(timeZone)
  const minuteMs = 60 * 1000
  let candidate = Math.floor(fromMs / minuteMs) * minuteMs + minuteMs
  const max = candidate + 5 * 366 * 24 * 60 * minuteMs
  while (candidate <= max) {
    if (tz) {
      let matched = false
      try {
        matched = cronMatchesZoned(parsed, getZonedParts(candidate, tz))
      } catch {
        // Defensive: a zoned-formatter failure mid-scan must never throw out of the loop (Q6).
        matched = false
      }
      // Q1: emit the FIRST instant of a wall-clock minute; suppress the DST fall-back repeat.
      if (matched && !isZonedFallbackRepeat(candidate, tz)) return candidate
    } else if (cronMatches(parsed, new Date(candidate))) {
      return candidate
    }
    candidate += minuteMs
  }
  return null
}

/**
 * Legacy helper kept for callers/tests that need the old fixed-interval
 * approximation. The scheduler itself uses `nextCronOccurrenceMs` so custom
 * wall-clock expressions such as `15 9 * * *` fire at the requested time.
 */
export function parseCronToIntervalMs(expression: string): number | null {
  const parts = expression.trim().split(/\s+/)
  if (parts.length !== 5) return null

  const [minute, hour, dayOfMonth, month, dayOfWeek] = parts

  // */N * * * * — every N minutes
  if (/^\*\/(\d+)$/.test(minute) && hour === '*' && dayOfMonth === '*' && month === '*' && dayOfWeek === '*') {
    const n = parseInt(minute.slice(2), 10)
    if (n > 0 && n <= 1440) return n * 60 * 1000
    return null
  }

  // 0 * * * * — hourly
  if (minute === '0' && hour === '*' && dayOfMonth === '*' && month === '*' && dayOfWeek === '*') {
    return 60 * 60 * 1000
  }

  // 0 */N * * * — every N hours
  if (minute === '0' && /^\*\/(\d+)$/.test(hour) && dayOfMonth === '*' && month === '*' && dayOfWeek === '*') {
    const n = parseInt(hour.slice(2), 10)
    if (n > 0 && n <= 24) return n * 60 * 60 * 1000
    return null
  }

  // 0 0 * * * — daily at midnight
  if (minute === '0' && hour === '0' && dayOfMonth === '*' && month === '*' && dayOfWeek === '*') {
    return 24 * 60 * 60 * 1000
  }

  // 0 0 * * N — weekly (N=0..6 or specific day)
  if (minute === '0' && hour === '0' && dayOfMonth === '*' && month === '*' && /^[0-6]$/.test(dayOfWeek)) {
    return 7 * 24 * 60 * 60 * 1000
  }

  return null
}

export class AutomationScheduler {
  private timers: Map<string, NodeJS.Timeout> = new Map()
  private callback: ScheduleCallback
  private readonly leaderOptions: AutomationSchedulerLeaderOptions | null
  private readonly lockKey: string
  private readonly ttlMs: number
  private readonly renewIntervalMs: number
  private renewalTimer: NodeJS.Timeout | null = null
  private batchTimer: NodeJS.Timeout | null = null
  private isLeader: boolean = false
  private destroyed = false
  private readonly inFlight = new Set<Promise<void>>()
  private destroyPromise: Promise<void> | null = null
  private readonly leaderStateGauge: AutomationSchedulerLeaderGauge | null
  /**
   * Resolves once the initial leader-election attempt has completed. When
   * no leader options are configured this is an already-resolved promise.
   * Callers (e.g. `AutomationService`) can `await` it before bulk-loading
   * rules to ensure the scheduler has an accurate `isLeader` verdict.
   */
  public readonly ready: Promise<void>

  constructor(
    callback: ScheduleCallback,
    leaderOptions: AutomationSchedulerLeaderOptions | null = null,
    runtime: AutomationSchedulerRuntimeOptions = {},
  ) {
    this.callback = callback
    this.leaderOptions = leaderOptions
    this.lockKey = leaderOptions?.lockKey ?? 'automation-scheduler:leader'
    this.ttlMs = leaderOptions?.ttlMs ?? 30_000
    // Renew at ttl/3 by default so two consecutive missed renewals are
    // required before the lock times out.
    this.renewIntervalMs =
      leaderOptions?.renewIntervalMs ?? Math.max(1_000, Math.floor(this.ttlMs / 3))
    this.leaderStateGauge = runtime.leaderStateGauge ?? null

    if (leaderOptions) {
      // Default to "follower" until the initial acquisition attempt
      // concludes.  This guarantees the gauge always reports a value once
      // the scheduler is constructed, even before `ready` resolves.
      this.setLeaderGauge('follower')
      // Kick off acquisition asynchronously but expose a promise so callers
      // can wait for the verdict before registering rules in bulk.
      this.ready = this.attemptLeadership().catch((err) => {
        logger.error(
          'Leader-lock acquisition failed; scheduler will behave as non-leader',
          err instanceof Error ? err : undefined,
        )
        this.isLeader = false
        this.setLeaderGauge('follower')
      })
    } else {
      // No leader config → always act as leader (legacy behaviour).
      this.isLeader = true
      this.setLeaderGauge('leader')
      this.ready = Promise.resolve()
    }
  }

  /**
   * Report the current leader state to the injected Prometheus gauge.
   * Sets exactly one of {leader, follower, relinquished} to 1 and the
   * other two to 0 so Prometheus queries like
   * `automation_scheduler_leader{state="leader"} == 1` unambiguously
   * identify the current node. No-op when no gauge was injected.
   */
  private setLeaderGauge(
    state: 'leader' | 'follower' | 'relinquished',
  ): void {
    if (!this.leaderStateGauge) return
    const all: Array<'leader' | 'follower' | 'relinquished'> = [
      'leader',
      'follower',
      'relinquished',
    ]
    try {
      for (const s of all) {
        this.leaderStateGauge.labels({ state: s }).set(s === state ? 1 : 0)
      }
    } catch {
      // Metrics failures must not break the scheduler.
    }
  }

  private async attemptLeadership(): Promise<void> {
    if (!this.leaderOptions) return
    const { leaderLock, ownerId } = this.leaderOptions
    const won = await leaderLock.acquire(this.lockKey, ownerId, this.ttlMs)
    this.isLeader = won
    if (won) {
      if (this.destroyed) {
        await leaderLock.release(this.lockKey, ownerId).catch(() => false)
        this.isLeader = false
        return
      }
      logger.info(
        `Acquired scheduler leader lock ${this.lockKey} (owner=${ownerId}, ttl=${this.ttlMs}ms)`,
      )
      this.setLeaderGauge('leader')
      this.startRenewalLoop()
    } else {
      logger.info(
        `Did not acquire scheduler leader lock ${this.lockKey}; operating as non-leader (owner=${ownerId})`,
      )
      this.setLeaderGauge('follower')
    }
  }

  private startRenewalLoop(): void {
    if (!this.leaderOptions) return
    if (this.renewalTimer) clearInterval(this.renewalTimer)
    const { leaderLock, ownerId } = this.leaderOptions
    this.renewalTimer = setInterval(() => {
      // Fire and forget — errors inside the renew path flip the flag so
      // the scheduler relinquishes gracefully on the next tick.
      leaderLock.renew(this.lockKey, ownerId, this.ttlMs).then(
        (ok) => {
          if (!ok) this.relinquishLeadership('renewal rejected')
        },
        (err) => {
          logger.warn(
            `Leader renewal error for ${this.lockKey}: ${err instanceof Error ? err.message : String(err)}`,
          )
          this.relinquishLeadership('renewal error')
        },
      )
    }, this.renewIntervalMs)
    if (typeof this.renewalTimer.unref === 'function') {
      this.renewalTimer.unref()
    }
  }

  /**
   * Tear down all active timers when the leadership lease is lost. A future
   * process can reclaim the lock via normal TTL expiry — no forced retry
   * here, which keeps the behaviour deterministic under network partition.
   */
  private relinquishLeadership(reason: string): void {
    if (!this.isLeader) return
    logger.warn(`Relinquishing scheduler leadership (${reason}); clearing ${this.timers.size} timer(s)`)
    this.isLeader = false
    this.setLeaderGauge('relinquished')
    for (const [ruleId, timer] of this.timers.entries()) {
      this.clearTimer(timer)
      logger.info(`Cleared schedule for rule ${ruleId} after leader loss`)
    }
    this.timers.clear()
    if (this.renewalTimer) {
      clearInterval(this.renewalTimer)
      this.renewalTimer = null
    }
  }

  /** Test / diagnostics hook. */
  get leader(): boolean {
    return this.isLeader
  }

  /** PostgreSQL leases arbitrate individual batches across replicas, independently of cron leadership. */
  startBatchWorker(scan: () => Promise<void>): void {
    if (this.destroyed || this.batchTimer) return
    let running = false
    const tick = () => {
      if (running || this.destroyed) return
      running = true
      const task = scan().catch(() => {
        logger.warn('合并消息扫描失败，将在下次扫描时继续')
      }).finally(() => {
        this.inFlight.delete(task)
        running = false
      })
      this.inFlight.add(task)
    }
    this.batchTimer = setInterval(tick, 2000)
    this.batchTimer.unref?.()
    tick()
  }

  private runScheduledRule(rule: AutomationRule, onRetry?: () => void): void {
    if (this.destroyed) return
    try {
      const task = Promise.resolve(this.callback(rule)).then(
        (answer) => { if (answer === 'retry') onRetry?.() },
        (err) => logger.error(`Scheduled rule ${rule.id} execution failed`, err instanceof Error ? err : undefined),
      )
      this.inFlight.add(task)
      void task.then(
        () => this.inFlight.delete(task),
        () => this.inFlight.delete(task),
      )
    } catch (err) {
      logger.error(`Scheduled rule ${rule.id} execution failed`, err instanceof Error ? err : undefined)
    }
  }

  /**
   * Runs a cron or date rule and arms its next regular time. When the callback answers 'retry', an earlier timer takes
   * the place of the regular one, never a later one. The regular time is armed first, so that an answer that comes after
   * the rule was edited, removed or given away finds another timer, or none, and does nothing.
   */
  private runWithRetry(rule: AutomationRule, armNext: () => number | undefined, attempt = 0): void {
    const nextMs = armNext()
    const regular = this.timers.get(rule.id)
    this.runScheduledRule(rule, () => {
      const minutes = RETRY_MINUTES[attempt]
      if (!minutes || !regular || this.timers.get(rule.id) !== regular) return
      const retryMs = Date.now() + minutes * 60_000
      if (nextMs === undefined || retryMs >= nextMs) return
      this.clearTimer(regular)
      this.armRuleTimer(rule.id, retryMs, (clockSetBack) => {
        if (clockSetBack) {
          armNext()
          return
        }
        // If we slept past the regular time, that run wins and starts fresh.
        this.runWithRetry(rule, armNext, Date.now() >= nextMs ? 0 : attempt + 1)
      })
      logger.warn(`Rule ${rule.id}: retry ${attempt + 1} in ${minutes} min`)
    })
  }

  /**
   * Cancel a rule timer. The `timers` map mixes setTimeout handles (cron,
   * long intervals and date_field scans, which re-arm — including the
   * intermediate hops of a wait longer than MAX_TIMER_DELAY_MS) and
   * setInterval handles (intervals up to MAX_TIMER_DELAY_MS).
   * Node's `clearTimeout` cancels both kinds — they share one `Timeout`
   * object — so routing every rule-timer teardown through this one helper
   * keeps the call sites consistent without tracking each handle's kind. The
   * renewal loop is cleared separately with `clearInterval`; it is not a rule
   * timer and never enters this map.
   */
  private clearTimer(timer: NodeJS.Timeout): void {
    clearTimeout(timer)
  }

  /**
   * Arm a one-shot rule timer for the absolute instant `targetMs`, never handing Node a delay above
   * MAX_TIMER_DELAY_MS. When the remaining wait fits, this is a single setTimeout whose fire calls `onDue`
   * (the same timer the callers armed before). When it does not, an intermediate timeout of
   * MAX_TIMER_DELAY_MS is armed whose wake ONLY re-arms toward the same `targetMs` — it never runs `onDue`.
   * Every leg is stored in `this.timers` under the rule id (so unregister / replace / destroy / leader loss
   * cancel whichever leg is pending) and unref'd; a stale leg is ignored by the identity guard. A NaN or
   * infinite target never becomes a 1 ms timer: it keeps hopping at the bound and never fires.
   */
  private armRuleTimer(ruleId: string, targetMs: number, onDue: (clockSetBack: boolean) => void): void {
    if (this.destroyed) return
    const remainingMs = targetMs - Date.now()
    const finalLeg = remainingMs <= MAX_TIMER_DELAY_MS
    const delayMs = finalLeg ? Math.max(0, remainingMs) : MAX_TIMER_DELAY_MS
    const timer = setTimeout(() => {
      if (this.destroyed || this.timers.get(ruleId) !== timer) return
      const earlyMs = targetMs - Date.now()
      // Node can fire a timer about 1 ms before the wall clock gets there. Running then would make the caller's next
      // occurrence, computed from now, this very instant again: the rule would run twice for it. More than a second is
      // no early timer but a clock that was set back; the target is stale then, and `onDue` is told.
      if (finalLeg && (earlyMs <= 0 || earlyMs > EARLY_WAKE_TOLERANCE_MS)) {
        onDue(earlyMs > 0)
        return
      }
      // Intermediate or early wake: re-arm toward the SAME target; the rule does not run here.
      this.armRuleTimer(ruleId, targetMs, onDue)
    }, delayMs)
    if (typeof timer.unref === 'function') {
      timer.unref()
    }
    this.timers.set(ruleId, timer)
  }

  /**
   * schedule.interval longer than MAX_TIMER_DELAY_MS: emulate setInterval with chained bounded timeouts. One
   * run per interval on the grid anchored at registration (registeredAt + k·intervalMs); a late wake (e.g.
   * after the host slept) skips the missed periods instead of bursting them — no catch-up, at most one run.
   */
  private armLongInterval(rule: AutomationRule, intervalMs: number, targetMs: number): void {
    this.armRuleTimer(rule.id, targetMs, () => {
      const leg = this.timers.get(rule.id)
      this.runScheduledRule(rule)
      // A callback that synchronously unregistered / replaced this rule wins: do not re-arm over it.
      if (this.timers.get(rule.id) !== leg) return
      let nextMs = targetMs + intervalMs
      const nowMs = Date.now()
      if (nextMs <= nowMs) nextMs = targetMs + (Math.floor((nowMs - targetMs) / intervalMs) + 1) * intervalMs
      this.armLongInterval(rule, intervalMs, nextMs)
    })
  }

  private registerCron(rule: AutomationRule, expression: string, timeZone?: string, afterMs = Date.now()): number | undefined {
    if (this.destroyed) return
    const nextMs = nextCronOccurrenceMs(expression, afterMs, timeZone)
    if (!nextMs) {
      this.timers.delete(rule.id)
      logger.warn(`Rule ${rule.id}: unsupported cron expression: ${expression}`)
      return
    }
    // The target instant is computed ONCE here (1 s floor kept). It is an absolute UTC instant whose DST
    // fall-back repeat has already been suppressed by the scan, so intermediate hops of a long wait recompute
    // nothing that could move it.
    const nowMs = Date.now()
    const targetMs = nowMs + Math.max(1_000, nextMs - nowMs)
    this.armRuleTimer(rule.id, targetMs, (clockSetBack) => {
      if (clockSetBack) {
        // Not the minute it waited for: nothing runs here, and the next one is looked for from now on, the minute the
        // new time is in included (the scan starts after the instant it is given).
        if (this.isLeader && !this.destroyed) this.registerCron(rule, expression, timeZone, Date.now() - 60_000)
        return
      }
      // Re-arm from NOW (no catch-up of a missed occurrence — Q3 at-most-once; only a run that could not start is tried
      // again). On a DST fall-back day the next-occurrence scan suppresses the repeated wall-clock minute, so the timer
      // advances past the overlap (fire-once).
      this.runWithRetry(rule, () => this.registerCron(rule, expression, timeZone))
    })
    logger.info(
      `Registered cron schedule for rule ${rule.id} (next: ${new Date(nextMs).toISOString()}${timeZone ? `, tz=${timeZone}` : ''})`,
    )
    return nextMs
  }

  /**
   * Register a scheduled rule (cron or interval trigger).
   * If the rule is already registered, it will be replaced.
   *
   * When the scheduler is configured with a leader lock and this process
   * is NOT the current leader, timer creation is silently skipped — the
   * non-leader keeps tracking which rules *would* have been registered
   * only via its in-memory state and relies on the leader to execute them.
   */
  register(rule: AutomationRule): void {
    if (this.destroyed) return
    // Unregister first if already exists
    this.unregister(rule.id)

    const trigger = rule.trigger

    // schedule.date_field — DR-A/DR-B: NOT a boot-anchored fixed interval. The scan is aligned to the rule's
    // UTC `timeOfDay` via a self-re-arming setTimeout, plus ONE bounded catch-up if today's time already passed
    // at register/restart. Correctness still lives in the firing-window predicate (it bounds the catch-up so it
    // can never backfill-blast). The DEDUP/backfill window is the fixed DATE_REMINDER_GRACE_WINDOW_MS constant
    // (DR-D) — not a per-rule cadence.
    if (trigger.type === 'schedule.date_field') {
      if (!this.isLeader) {
        logger.debug(`Rule ${rule.id}: non-leader instance — skipping timer`)
        return
      }
      const config = trigger.config as Partial<ScheduleDateFieldConfig>
      if (dateReminderTimeOfDayPassed(config.timeOfDay, Date.now(), config.timezone)) {
        this.runWithRetry(rule, () => this.armDateFieldTimer(rule, config))
      } else {
        this.armDateFieldTimer(rule, config)
      }
      return
    }

    let intervalMs: number | null = null
    let cronExpression: string | null = null
    let cronTimezone: string | undefined
    if (trigger.type === 'schedule.interval') {
      // A numeric `intervalMs` (the stored field) wins, exactly as before. A row that has only
      // `intervalMinutes` (saved from the rule editor before the save path converted it) is armed from
      // the minutes instead of being skipped as "interval too small (nullms)".
      intervalMs = typeof trigger.config.intervalMs === 'number'
        ? trigger.config.intervalMs
        : intervalMinutesToMs(trigger.config.intervalMinutes)
      if (!intervalMs || intervalMs < 1000) {
        logger.warn(`Rule ${rule.id}: interval too small (${intervalMs}ms), minimum 1000ms`)
        return
      }
      if (!Number.isFinite(intervalMs)) {
        // e.g. a persisted 1e400 parses to Infinity; setInterval(Infinity) would fire every 1 ms.
        logger.warn(`Rule ${rule.id}: interval is not a finite number (${intervalMs}) — not scheduled`)
        return
      }
    } else if (trigger.type === 'schedule.cron') {
      cronExpression = typeof trigger.config.expression === 'string'
        ? trigger.config.expression
        : typeof trigger.config.cron === 'string'
          ? trigger.config.cron
          : ''
      cronTimezone = typeof trigger.config.timezone === 'string' ? trigger.config.timezone : undefined
      if (!nextCronOccurrenceMs(cronExpression, Date.now(), cronTimezone)) {
        logger.warn(`Rule ${rule.id}: unsupported cron expression: ${cronExpression}`)
        return
      }
    } else {
      // Not a schedule trigger — skip
      return
    }

    if (!this.isLeader) {
      // Non-leaders silently skip timer creation; the leader owns execution.
      logger.debug(`Rule ${rule.id}: non-leader instance — skipping timer`)
      return
    }

    if (cronExpression) {
      this.registerCron(rule, cronExpression, cronTimezone)
      return
    }

    if (intervalMs > MAX_TIMER_DELAY_MS) {
      // setInterval would clamp this to 1 ms and fire forever; chain bounded timeouts instead.
      this.armLongInterval(rule, intervalMs, Date.now() + intervalMs)
      logger.info(
        `Registered schedule for rule ${rule.id} (interval: ${intervalMs}ms, above the ${MAX_TIMER_DELAY_MS}ms timer limit — chained bounded timeouts)`,
      )
      return
    }

    const timer = setInterval(() => this.runScheduledRule(rule), intervalMs)

    // Prevent timer from keeping the process alive in tests
    if (typeof timer.unref === 'function') {
      timer.unref()
    }

    this.timers.set(rule.id, timer)
    logger.info(`Registered schedule for rule ${rule.id} (interval: ${intervalMs}ms)`)
  }

  /**
   * DR-A: arm a setTimeout to the rule's NEXT UTC `timeOfDay` boundary; on fire, re-arm for the next day and run the
   * scan — UNLESS the rule was unregistered/replaced meanwhile (the stored timer is no longer this one, so the
   * `=== timer` guard stops both). No boot-time anchoring. Leader-only (caller guards). The handle
   * lives in `this.timers`, so `unregister`'s clear cancels a pending fire. The delay is at most one civil day
   * plus a DST shift (never NaN: a junk timeOfDay falls back to 09:00), far below MAX_TIMER_DELAY_MS, so this
   * timer needs no bounded-arm hops.
   */
  private armDateFieldTimer(rule: AutomationRule, config: Partial<ScheduleDateFieldConfig>): number | undefined {
    if (this.destroyed) return
    const nowMs = Date.now()
    const delay = nextDateReminderTimerDelayMs(config.timeOfDay, nowMs, config.timezone)
    const timer = setTimeout(() => {
      if (!this.destroyed && this.timers.get(rule.id) === timer) {
        this.runWithRetry(rule, () => this.armDateFieldTimer(rule, config))
      }
    }, delay)
    if (typeof timer.unref === 'function') {
      timer.unref()
    }
    this.timers.set(rule.id, timer)
    const tzLabel = config.timezone && config.timezone !== 'UTC' ? config.timezone : 'UTC'
    logger.info(`Registered date-reminder schedule for rule ${rule.id} (next scan in ${delay}ms, timeOfDay=${config.timeOfDay ?? '09:00'} ${tzLabel})`)
    return nowMs + delay
  }

  /**
   * Unregister a scheduled rule.
   */
  unregister(ruleId: string): void {
    const timer = this.timers.get(ruleId)
    if (timer) {
      this.clearTimer(timer)
      this.timers.delete(ruleId)
      logger.info(`Unregistered schedule for rule ${ruleId}`)
    }
  }

  /**
   * Check if a rule is currently scheduled.
   */
  isRegistered(ruleId: string): boolean {
    return this.timers.has(ruleId)
  }

  /**
   * Get count of active scheduled rules.
   */
  get activeCount(): number {
    return this.timers.size
  }

  /**
   * Cleanup all timers.
   */
  destroy(): Promise<void> {
    this.destroyPromise ??= this.destroyOnce()
    return this.destroyPromise
  }

  private async destroyOnce(): Promise<void> {
    this.destroyed = true
    if (this.batchTimer) clearInterval(this.batchTimer)
    this.batchTimer = null
    for (const [ruleId, timer] of this.timers.entries()) {
      this.clearTimer(timer)
      logger.info(`Destroyed schedule for rule ${ruleId}`)
    }
    this.timers.clear()
    if (this.renewalTimer) {
      clearInterval(this.renewalTimer)
      this.renewalTimer = null
    }
    await this.ready
    if (this.renewalTimer) {
      clearInterval(this.renewalTimer)
      this.renewalTimer = null
    }
    while (this.inFlight.size > 0) {
      await Promise.allSettled([...this.inFlight])
    }
    if (this.leaderOptions && this.isLeader) {
      // Best-effort lock release so a replacement replica can take over
      // without waiting for the full TTL. Failures are intentionally
      // swallowed — Redis will eventually expire the key regardless.
      const { leaderLock, ownerId } = this.leaderOptions
      await leaderLock.release(this.lockKey, ownerId).catch(() => false)
      this.isLeader = false
    }
  }
}
