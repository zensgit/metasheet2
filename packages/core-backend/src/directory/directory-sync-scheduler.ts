import { Logger } from '../core/logger'
import { query } from '../db/pg'
import { SchedulerServiceImpl } from '../services/SchedulerService'
import { isDatabaseConnectionLossError } from '../utils/database-errors'
import { DirectoryNotFoundError, DirectorySyncFrozenByTransferError, DirectorySyncInProgressError, reclaimStaleDirectorySyncRuns, syncDirectoryIntegration } from './directory-sync'
import { deliverDirectoryInactiveLinkedAlert } from './directory-sync-alert-delivery'
import { resolveDirectoryScheduleTimezone } from './directory-sync-timezone'
import { DirectorySourceRefusedError } from './org-directory-sources'

type DirectoryScheduleRow = {
  id: string
  name: string
  status: string
  connection_disabled?: boolean
  /** MO-A2b: the integration's organization is suspended or closed (false where the registry is not installed). */
  org_inactive?: boolean
  sync_enabled: boolean
  schedule_cron: string | null
  // Roadmap §7.8: NULL for every integration created before this landed (and for any
  // integration that has never set one) — resolves to 'UTC' via `resolveDirectoryScheduleTimezone`.
  schedule_timezone: string | null
}

type DirectorySyncSchedulerLike = Pick<SchedulerServiceImpl, 'schedule' | 'reschedule' | 'unschedule' | 'getJob' | 'destroy'>

const logger = new Logger('DirectorySyncScheduler')
const SYSTEM_TRIGGERED_BY = 'system:directory-sync-scheduler'
const JOB_PREFIX = 'directory-sync'

let scheduler: DirectorySyncSchedulerLike | null = null
let started = false

function buildJobName(integrationId: string): string {
  return `${JOB_PREFIX}:${integrationId}`
}

function normalizeText(value: unknown): string {
  return typeof value === 'string' ? value.trim() : String(value ?? '').trim()
}

function shouldSchedule(row: DirectoryScheduleRow | null): row is DirectoryScheduleRow {
  if (!row) return false
  return row.connection_disabled !== true && row.org_inactive !== true && row.status === 'active' && row.sync_enabled === true && normalizeText(row.schedule_cron).length > 0
}

// MO-A2b: an integration of an organization that is suspended or closed is not scheduled (the organization commands
// refresh the schedules of its integrations). The registry (MO-A2a) may not exist yet on a database an older migration
// left (an image ahead of its migration, 42P01); there nothing is inactive, as before.
function scheduleColumns(withRegistry: boolean): string {
  const orgInactive = withRegistry
    ? `EXISTS (SELECT 1 FROM orgs o WHERE o.org_id = directory_integrations.org_id AND o.status <> 'active')`
    : 'false'
  return `id, name, status, sync_enabled, schedule_cron, schedule_timezone,
            config->'connectionDisabled' = 'true'::jsonb AS connection_disabled,
            ${orgInactive} AS org_inactive`
}

async function scheduleQuery(where: string, params?: unknown[]): Promise<DirectoryScheduleRow[]> {
  const run = (withRegistry: boolean) => {
    const sql = `SELECT ${scheduleColumns(withRegistry)}
     FROM directory_integrations
     WHERE ${where}`
    return params === undefined ? query<DirectoryScheduleRow>(sql) : query<DirectoryScheduleRow>(sql, params)
  }
  try {
    return (await run(true)).rows
  } catch (error) {
    if ((error as { code?: unknown } | null)?.code !== '42P01') throw error
    return (await run(false)).rows
  }
}

async function listScheduleRows(): Promise<DirectoryScheduleRow[]> {
  return scheduleQuery(`provider = 'dingtalk'`)
}

async function getScheduleRow(integrationId: string): Promise<DirectoryScheduleRow | null> {
  return (await scheduleQuery(`id = $1 AND provider = 'dingtalk'`, [integrationId]))[0] ?? null
}

// P3-2 (#4057's gate): the schedule callback used to close over the mutable `row.name`
// captured at job-CREATION time. reschedule() (the `existingJob` branch of applySchedule)
// keeps the same job/handler and only swaps the cron expression, so a renamed integration
// kept alerting/logging under its old display name until the job was unscheduled and
// recreated (or the process restarted). Resolving the name at fire time — carrying only
// the immutable `row.id` in the closure — fixes that without changing reschedule-in-place
// semantics (job stats/runCount survive a rename, matching every other cron-only edit).
// Mirrors the existing `readIntegrationNameForAlert` fallback convention in directory-sync.ts.
// MO-A2b (review round 6): the same fire-time read also carries the organization's status. Every replica holds its own
// job, and the organization commands refresh only the schedules of the replica that ran them, so a job that fires on
// another replica reads the row and skips — dropping its own job — once the integration's organization is suspended or
// closed. A read that fails decides nothing: the tick is skipped (fail closed; the next tick reads again), since the
// status it could not read may be a suspension (review round 7).
async function readScheduledRow(integrationId: string): Promise<{ ok: true; row: DirectoryScheduleRow | null } | { ok: false }> {
  try {
    return { ok: true, row: await getScheduleRow(integrationId) }
  } catch {
    return { ok: false }
  }
}

async function runScheduledSync(integrationId: string, integrationName: string): Promise<void> {
  try {
    await syncDirectoryIntegration(integrationId, SYSTEM_TRIGGERED_BY, 'scheduler')
  } catch (error) {
    // DT-HARDEN-05: a manual sync (or another replica's scheduler) already holds the
    // lease. Skipping is the correct outcome — the directory is being refreshed. Any
    // other failure stays an error so the job reports it.
    if (error instanceof DirectorySyncInProgressError) {
      logger.info(`Skipped scheduled directory sync for ${integrationId}: ${error.message}`)
      return
    }
    // T2 (§12.2): a frozen source is a deliberate transfer state, not a sync failure — skip
    // quietly each tick until the transfer reaches a terminal status (or its freeze flag is
    // cleared), exactly like the lease skip above.
    if (error instanceof DirectorySyncFrozenByTransferError) {
      logger.info(`Skipped scheduled directory sync for ${integrationId}: ${error.message}`)
      return
    }
    // MO-A1b: the database refused to start the run under the source rules (an unbound source, or another
    // connection of the enterprise owns its accounts). A standing state an administrator resolves, not a failure of
    // this tick: skip with the stable code, never the driver text.
    if (error instanceof DirectorySourceRefusedError) {
      logger.warn(`Skipped scheduled directory sync for ${integrationId}: ${error.code}`)
      return
    }
    // MO-A1b: the connection is gone (discarded on this or another replica). Stop its job here instead of failing every
    // tick against a deleted row.
    if (error instanceof DirectoryNotFoundError && (await getScheduleRow(integrationId)) === null) {
      if (scheduler) await scheduler.unschedule(buildJobName(integrationId))
      logger.info(`Unscheduled directory sync job of a deleted connection: ${buildJobName(integrationId)}`)
      return
    }
    throw error
  }

  // §7.1 offboarding blind-spot digest. Deliberately scoped to scheduler-triggered (nightly)
  // syncs only, not manual ones: the manual-sync route lives in directory-sync.ts's apply
  // region, which is being touched by an unlanded PR in the same lane batch — this hook
  // stays entirely in this file to avoid any collision there. `deliverDirectoryInactiveLinkedAlert`
  // is best-effort and never throws, so no try/catch is needed here.
  await deliverDirectoryInactiveLinkedAlert({ integrationId, integrationName })
}

type InvalidCronReport = { id: string; name: string; cron: string; error: string }

type ApplyScheduleOptions = {
  // §7.8 follow-up (P3-1 from #4053's gate): rows saved before save-time cron validation
  // landed may hold a schedule_cron the runtime can never fire. applySchedule already
  // unschedules/skips them safely; this hook lets the boot sweep additionally collect
  // them for one aggregate telemetry line so ops can find and fix the rows. Never used
  // to mutate/auto-clear anything.
  onInvalidCron?: (report: InvalidCronReport) => void
}

async function applySchedule(row: DirectoryScheduleRow | null, options: ApplyScheduleOptions = {}, integrationId?: string): Promise<void> {
  if (!scheduler) return

  // MO-A1b: a connection that no longer exists has no row; its job is still found by the id the caller asked for.
  const jobName = buildJobName(normalizeText(row?.id ?? integrationId))
  const existingJob = jobName ? await scheduler.getJob(jobName) : null

  if (!shouldSchedule(row)) {
    if (existingJob && jobName) {
      await scheduler.unschedule(jobName)
      logger.info(`Unscheduled directory sync job: ${jobName}`)
    }
    return
  }

  const cronExpression = normalizeText(row.schedule_cron)
  // Roadmap §7.8: 'UTC' when `schedule_timezone` is unset — byte-identical to the
  // pre-§7.8 hardcoded literal every existing integration schedules under today.
  const timezone = resolveDirectoryScheduleTimezone(row.schedule_timezone)
  const scheduleHandler = async () => {
    const read = await readScheduledRow(row.id)
    if (!read.ok) {
      logger.warn(`Skipped scheduled directory sync for ${row.id}: its organization status could not be read`)
      return
    }
    const currentRow = read.row
    if (currentRow?.org_inactive === true) {
      logger.info(`Skipped scheduled directory sync for ${row.id}: its organization is not active`)
      await applySchedule(currentRow)
      return
    }
    await runScheduledSync(row.id, currentRow?.name || row.id)
  }
  try {
    // `SchedulerServiceImpl.reschedule()` only swaps the cron expression — it keeps the
    // job's ORIGINAL `options.timezone` (see SchedulerService.ts) and has no parameter to
    // change it. A timezone edit (with or without a cron edit) on an already-scheduled
    // integration would therefore silently keep firing under the stale zone until the
    // process restarts. Detect that and fall through to unschedule+schedule (a fresh job,
    // fresh options) instead of reschedule-in-place; an unchanged timezone keeps the
    // existing reschedule-in-place path (job stats/runCount survive, matching every other
    // cron-only edit — see the P3-2 comment on `readScheduledRow`).
    const existingTimezone = resolveDirectoryScheduleTimezone(existingJob?.options?.timezone)
    if (existingJob && existingTimezone === timezone) {
      await scheduler.reschedule(jobName, cronExpression)
      logger.info(`Rescheduled directory sync job: ${jobName} (${cronExpression})`)
    } else {
      if (existingJob) {
        await scheduler.unschedule(jobName)
      }
      await scheduler.schedule(jobName, cronExpression, scheduleHandler, {
        timezone,
      })
      logger.info(
        existingJob
          ? `Rescheduled directory sync job (timezone changed): ${jobName} (${cronExpression}, ${timezone})`
          : `Scheduled directory sync job: ${jobName} (${cronExpression}, ${timezone})`,
      )
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    logger.warn(`Failed to apply directory sync schedule for ${row.id}: ${message}`, {
      integrationId: row.id,
      integrationName: row.name,
      scheduleCron: cronExpression,
    })
    options.onInvalidCron?.({ id: row.id, name: row.name, cron: cronExpression, error: message })
    if (existingJob) {
      await scheduler.unschedule(jobName)
    }
  }
}

export async function startDirectorySyncScheduler(
  options: { scheduler?: DirectorySyncSchedulerLike } = {},
): Promise<void> {
  if (started) return

  scheduler = options.scheduler ?? new SchedulerServiceImpl()
  started = true

  try {
    // DT-HARDEN-05: a crash or redeploy leaves `running` run rows nobody owns, which
    // would hold the lease until it expires. Sweep them once at boot so an integration
    // is never wedged waiting for a process that no longer exists.
    await reclaimStaleDirectorySyncRuns()
  } catch (error) {
    logger.warn(`Failed to reclaim stale directory sync runs: ${error instanceof Error ? error.message : String(error)}`)
  }

  try {
    const rows = await listScheduleRows()
    const invalidCronRows: InvalidCronReport[] = []
    await Promise.all(rows.map((row) => applySchedule(row, {
      onInvalidCron: (report) => invalidCronRows.push(report),
    })))
    logger.info(`Directory sync scheduler started with ${rows.length} integration(s) loaded`)

    // §7.8 follow-up (P3-1): one structured summary per boot so ops can find legacy rows
    // with a schedule_cron the runtime can never fire, without scanning per-row warnings.
    // Read-only — this never clears or otherwise mutates the offending rows.
    if (invalidCronRows.length > 0) {
      logger.warn(
        `Directory sync scheduler boot found ${invalidCronRows.length} integration(s) with a schedule_cron the runtime can never fire`,
        { invalidCronIntegrations: invalidCronRows },
      )
    }
  } catch (error) {
    if (isDatabaseConnectionLossError(error)) throw error
    logger.warn(`Directory sync scheduler bootstrap failed: ${error instanceof Error ? error.message : String(error)}`)
  }
}

export async function refreshDirectoryIntegrationSchedule(integrationId: string): Promise<void> {
  if (!started || !scheduler) return

  const normalizedIntegrationId = normalizeText(integrationId)
  if (!normalizedIntegrationId) return

  try {
    const row = await getScheduleRow(normalizedIntegrationId)
    await applySchedule(row, {}, normalizedIntegrationId)
  } catch (error) {
    logger.warn(`Failed to refresh directory sync schedule for ${normalizedIntegrationId}: ${error instanceof Error ? error.message : String(error)}`)
  }
}

export async function stopDirectorySyncScheduler(): Promise<void> {
  if (!scheduler) return

  try {
    scheduler.destroy()
  } finally {
    scheduler = null
    started = false
  }
}

export function resetDirectorySyncSchedulerForTests(): void {
  scheduler = null
  started = false
}
