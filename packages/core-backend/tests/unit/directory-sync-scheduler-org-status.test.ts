import { beforeEach, describe, expect, it, vi } from 'vitest'
import { Logger } from '../../src/core/logger'

const pgMocks = vi.hoisted(() => ({
  query: vi.fn(),
}))

const directoryMocks = vi.hoisted(() => ({
  syncDirectoryIntegration: vi.fn(),
  reclaimStaleDirectorySyncRuns: vi.fn(),
}))

const alertDeliveryMocks = vi.hoisted(() => ({
  deliverDirectoryInactiveLinkedAlert: vi.fn(),
}))

vi.mock('../../src/db/pg', () => ({
  query: pgMocks.query,
  // The real directory-sync (loaded below via importOriginal for its error class)
  // imports { query, transaction }; a factory missing either export fails at load.
  transaction: vi.fn(),
}))

vi.mock('../../src/directory/directory-sync-alert-delivery', () => ({
  deliverDirectoryInactiveLinkedAlert: alertDeliveryMocks.deliverDirectoryInactiveLinkedAlert,
}))

vi.mock('../../src/directory/directory-sync', async (importOriginal) => ({
  // DT-HARDEN-05: runScheduledSync discriminates lease conflicts with
  // `error instanceof DirectorySyncInProgressError`. Re-export the REAL class so the
  // skip test below exercises the same discrimination production performs. The old
  // factory omitted it (and reclaimStaleDirectorySyncRuns), leaving the module under
  // test holding `undefined` — the boot sweep threw into its own catch and every
  // DT-HARDEN-05 guard in this file was unfalsifiable.
  DirectorySyncInProgressError: (await importOriginal<typeof import('../../src/directory/directory-sync')>())
    .DirectorySyncInProgressError,
  // T2 (§12.2): runScheduledSync discriminates the frozen-source skip the same way — the REAL
  // class again, for the same factory-trap reason.
  DirectorySyncFrozenByTransferError: (await importOriginal<typeof import('../../src/directory/directory-sync')>())
    .DirectorySyncFrozenByTransferError,
  syncDirectoryIntegration: directoryMocks.syncDirectoryIntegration,
  reclaimStaleDirectorySyncRuns: directoryMocks.reclaimStaleDirectorySyncRuns,
}))

import { DirectorySyncFrozenByTransferError, DirectorySyncInProgressError } from '../../src/directory/directory-sync'
import {
  refreshDirectoryIntegrationSchedule,
  resetDirectorySyncSchedulerForTests,
  startDirectorySyncScheduler,
} from '../../src/directory/directory-sync-scheduler'

function createSchedulerMock() {
  return { schedule: vi.fn(), reschedule: vi.fn(), unschedule: vi.fn(), getJob: vi.fn(), destroy: vi.fn() }
}

const row = (id: string, extra: Record<string, unknown> = {}) => ({ id, name: id, status: 'active', sync_enabled: true, schedule_cron: '*/5 * * * *', ...extra })

/**
 * MO-A2b: the directory sync scheduler does not schedule an integration whose organization is suspended or closed, and
 * keeps today's behavior on a database without the registry (an image ahead of its migration: 42P01).
 */
describe('MO-A2b directory sync scheduler and organization status', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    resetDirectorySyncSchedulerForTests()
    directoryMocks.reclaimStaleDirectorySyncRuns.mockResolvedValue(0)
  })

  it('skips the integrations of an organization that is not active, reading the status from the registry', async () => {
    const scheduler = createSchedulerMock()
    pgMocks.query.mockResolvedValueOnce({ rows: [row('dir-active', { org_inactive: false }), row('dir-suspended', { org_inactive: true })] })
    await startDirectorySyncScheduler({ scheduler: scheduler as never })
    expect(pgMocks.query.mock.calls[0][0]).toMatch(/EXISTS \(SELECT 1 FROM orgs o WHERE o\.org_id = directory_integrations\.org_id AND o\.status <> 'active'\) AS org_inactive/)
    expect(scheduler.schedule).toHaveBeenCalledTimes(1)
    expect(scheduler.schedule.mock.calls[0][0]).toBe('directory-sync:dir-active')
  })

  it('unschedules an integration on refresh once its organization is suspended', async () => {
    const scheduler = createSchedulerMock()
    pgMocks.query.mockResolvedValueOnce({ rows: [row('dir-1', { org_inactive: false })] })
    await startDirectorySyncScheduler({ scheduler: scheduler as never })
    expect(scheduler.schedule).toHaveBeenCalledTimes(1)
    scheduler.getJob.mockReturnValue({ id: 'directory-sync:dir-1' })
    pgMocks.query.mockResolvedValueOnce({ rows: [row('dir-1', { org_inactive: true })] })
    await refreshDirectoryIntegrationSchedule('dir-1')
    expect(scheduler.unschedule).toHaveBeenCalledWith('directory-sync:dir-1')
  })

  it('another replica suspends the organization: this replica\'s job reads the status when it fires, skips and drops itself (review round 6)', async () => {
    // Two replicas hold the same job. Replica B ran the suspension and refreshed its own schedule; replica A did not.
    const replicaA = createSchedulerMock()
    pgMocks.query.mockResolvedValueOnce({ rows: [row('dir-1', { org_inactive: false })] })
    await startDirectorySyncScheduler({ scheduler: replicaA as never })
    const fire = replicaA.schedule.mock.calls[0][2] as () => Promise<void>
    replicaA.getJob.mockReturnValue({ id: 'directory-sync:dir-1', options: { timezone: 'UTC' } })
    // Control: while the organization is active, a firing job syncs.
    pgMocks.query.mockResolvedValueOnce({ rows: [row('dir-1', { org_inactive: false })] })
    directoryMocks.syncDirectoryIntegration.mockResolvedValueOnce(undefined)
    await fire()
    expect(directoryMocks.syncDirectoryIntegration).toHaveBeenCalledTimes(1)
    // The suspension committed on replica B: replica A's job fires, reads the row, and does not sync.
    pgMocks.query.mockResolvedValueOnce({ rows: [row('dir-1', { org_inactive: true })] })
    await fire()
    expect(directoryMocks.syncDirectoryIntegration).toHaveBeenCalledTimes(1)
    expect(replicaA.unschedule).toHaveBeenCalledWith('directory-sync:dir-1')
    expect(pgMocks.query.mock.calls.at(-1)![0]).toMatch(/AS org_inactive/)
  })

  it('a read that fails at fire time skips the tick without syncing, and the next tick reads again (review round 7)', async () => {
    const scheduler = createSchedulerMock()
    pgMocks.query.mockResolvedValueOnce({ rows: [row('dir-1', { org_inactive: false })] })
    await startDirectorySyncScheduler({ scheduler: scheduler as never })
    const fire = scheduler.schedule.mock.calls[0][2] as () => Promise<void>
    // Another replica suspended the organization; this replica cannot read the status once.
    pgMocks.query.mockRejectedValueOnce(new Error('connection reset'))
    await fire()
    expect(directoryMocks.syncDirectoryIntegration).not.toHaveBeenCalled()
    expect(scheduler.unschedule).not.toHaveBeenCalled()
    // The next tick reads the suspension and drops the job; a tick that reads an active organization syncs.
    scheduler.getJob.mockReturnValue({ id: 'directory-sync:dir-1', options: { timezone: 'UTC' } })
    pgMocks.query.mockResolvedValueOnce({ rows: [row('dir-1', { org_inactive: true })] })
    await fire()
    expect(directoryMocks.syncDirectoryIntegration).not.toHaveBeenCalled()
    expect(scheduler.unschedule).toHaveBeenCalledWith('directory-sync:dir-1')
    pgMocks.query.mockResolvedValueOnce({ rows: [row('dir-1', { org_inactive: false })] })
    directoryMocks.syncDirectoryIntegration.mockResolvedValueOnce(undefined)
    await fire()
    expect(directoryMocks.syncDirectoryIntegration).toHaveBeenCalledWith('dir-1', 'system:directory-sync-scheduler', 'scheduler')
  })

  it('falls back to today\'s statement where the registry is not installed', async () => {
    const scheduler = createSchedulerMock()
    pgMocks.query
      .mockRejectedValueOnce(Object.assign(new Error('relation "orgs" does not exist'), { code: '42P01' }))
      .mockResolvedValueOnce({ rows: [row('dir-1')] })
    await startDirectorySyncScheduler({ scheduler: scheduler as never })
    expect(pgMocks.query.mock.calls[1][0]).toMatch(/false AS org_inactive/)
    expect(pgMocks.query.mock.calls[1][0]).not.toMatch(/FROM orgs/)
    expect(scheduler.schedule).toHaveBeenCalledTimes(1)
  })
})
