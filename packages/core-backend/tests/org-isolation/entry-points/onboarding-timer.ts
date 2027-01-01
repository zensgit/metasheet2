import { createRequire } from 'node:module'
import { expect, vi } from 'vitest'
import { changeOrganizationStatus } from '../../../src/org/org-registry'
import type { ElearningBatchAssignmentDb } from '../../../src/services/elearning-batch-assignment'
import type { MultiOrgFixture, OrgKey } from '../../helpers/multi-org-fixture'
import { publishTrainingCourse } from './onboarding-course'

// The server loads this same CommonJS singleton. Keep its 5-minute interval from racing a slow matrix.
function runtime() {
  return createRequire(__filename)('../../../../../plugins/plugin-elearning/lib/onboarding-runtime.cjs')
}

export function pauseOnboardingTimer() {
  runtime().stopOnboardingRuntime()
}

/** People have random ids, so their order says nothing. */
const listed = <T extends { members: string[]; inbox: string[] }>(row: T): T =>
  ({ ...row, members: [...row.members].sort(), inbox: [...row.inbox].sort() })

/** ⑨ The timer has no caller. Each rule must choose its own roster and recheck membership before reminding it. */
export async function checkOnboardingTimer(fx: MultiOrgFixture): Promise<void> {
  const { runDueElearningOnboarding } = await import('../../../src/services/elearning-onboarding')
  const { startOnboardingRuntime, stopOnboardingRuntime } = runtime()
  const { aMember, bMember, moved, aAdmin, bAdmin } = fx.users
  const client = await fx.db.connect()
  // Keep the scheduler's independent transactions as savepoints. Nothing reaches an external delivery worker.
  const db: ElearningBatchAssignmentDb = {
    query: (sql, params) => client.query(sql, params),
    transaction: async handler => {
      await client.query('SAVEPOINT onboarding_tick')
      try {
        return await handler(client)
      } catch (error) {
        await client.query('ROLLBACK TO SAVEPOINT onboarding_tick')
        throw error
      } finally {
        await client.query('RELEASE SAVEPOINT onboarding_tick')
      }
    },
  }
  async function prepare(key: OrgKey, owner: string) {
    const org = fx.orgs[key]
    await client.query(`INSERT INTO platform_app_instances
      (tenant_id, workspace_id, app_id, plugin_id, project_id, status, config_json)
      VALUES ($1,$1,'elearning','plugin-elearning',$1,'active','{"notificationsEnabled":true}')
      ON CONFLICT (workspace_id, app_id, instance_key) DO UPDATE SET status='active', config_json=excluded.config_json`, [org])
    await client.query(`INSERT INTO elearning_credit_rules (org_id, id, version, behavior, points, time_zone, status)
      VALUES ($1,'timer-pass',1,'pass_exam',10,'Asia/Shanghai','active') ON CONFLICT DO NOTHING`, [org])
    const version = await publishTrainingCourse(client, org, owner, `${fx.objects[key].marker}-orientation`)
    await client.query(`INSERT INTO elearning_onboarding_rules
      (org_id, course_version_id, owner_id, hire_from, due_days, enabled)
      VALUES ($1,$2,$3,(now() AT TIME ZONE 'Asia/Shanghai')::date,5,true)`, [org, version, owner])
    return { org, version, owner }
  }

  try {
    await client.query('BEGIN ISOLATION LEVEL READ COMMITTED')
    const a = await prepare('a', aAdmin)
    const b = await prepare('b', bAdmin)
    const versions = [a.version, b.version]
    await client.query(`UPDATE users SET hire_date=(now() AT TIME ZONE 'Asia/Shanghai')::date
      WHERE id=ANY($1::text[])`, [[aMember, bMember, moved]])

    const runDue = vi.fn(() => runDueElearningOnboarding(db))
    const warn = vi.fn()
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] })
    expect(startOnboardingRuntime({ services: { elearningOnboarding: { runDue } }, logger: { warn } })).toBe(true)

    const scan = async (expectedRuns = 2) => {
      // Force a fresh scan even for the replay, so a skipped tick cannot pass the deduplication check.
      await client.query('UPDATE elearning_onboarding_rules SET last_run_at=NULL WHERE course_version_id=ANY($1::uuid[])', [versions])
      runDue.mockClear()
      await vi.advanceTimersByTimeAsync(5 * 60 * 1000)
      expect(runDue).toHaveBeenCalledTimes(1)
      // Advancing a fake interval does not wait for PostgreSQL I/O.
      await runDue.mock.results[0]!.value
      expect(warn).not.toHaveBeenCalled()
      const done = await client.query(`SELECT 1 FROM elearning_onboarding_rules WHERE course_version_id=ANY($1::uuid[])
        AND last_run_at IS NOT NULL AND last_error IS NULL AND followup_failure_id IS NULL`, [versions])
      expect(done.rowCount).toBe(expectedRuns)
      // The inbox is global. Inspect every recipient of each assignment, including any outside its organization.
      return (await client.query(`SELECT a.org_id AS org, b.course_version_id AS version, a.assigned_by AS owner,
          ARRAY(SELECT user_id FROM elearning_assignment_members WHERE assignment_id=a.id ORDER BY user_id) AS members,
          ARRAY(SELECT user_id FROM meta_record_subscription_notifications WHERE record_id=a.id::text ORDER BY user_id) AS inbox,
          ARRAY(SELECT kind FROM elearning_onboarding_followups WHERE assignment_id=a.id ORDER BY kind) AS receipts
        FROM elearning_assignments a LEFT JOIN elearning_onboarding_batches b ON b.assignment_id=a.id
        WHERE a.course_version_id=ANY($1::uuid[]) ORDER BY a.org_id, a.deadline`, [versions])).rows.map(listed)
    }
    const firstA = listed({ ...a, members: [aMember], inbox: [aMember], receipts: [] as string[] })
    const firstB = listed({ ...b, members: [bMember, moved], inbox: [bMember, moved], receipts: [] as string[] })
    // Organization lifecycle is independent of app installation and membership.
    await changeOrganizationStatus(client, b.org, 'suspend')
    expect(await scan(1)).toEqual([firstA])
    await changeOrganizationStatus(client, b.org, 'resume')
    expect(await scan()).toEqual([firstA, firstB])

    // The mover returns to A. B keeps its frozen roster but loses the right to remind that person.
    await client.query('UPDATE user_orgs SET is_active=false WHERE user_id=$1 AND org_id=$2', [moved, b.org])
    await client.query('UPDATE user_orgs SET is_active=true WHERE user_id=$1 AND org_id=$2', [moved, a.org])
    await client.query(`UPDATE elearning_assignments SET deadline=now() - interval '1 hour'
      WHERE course_version_id=ANY($1::uuid[])`, [versions])
    const expected = [
      { ...firstA, inbox: [aAdmin, aMember, aMember], receipts: ['late', 'overdue'] },
      { ...a, members: [moved], inbox: [moved], receipts: [] },
      { ...firstB, inbox: [bAdmin, bMember, bMember, moved], receipts: ['late', 'overdue'] },
    ].map(listed)
    expect(await scan()).toEqual(expected)
    expect(await scan()).toEqual(expected)
  } finally {
    stopOnboardingRuntime()
    vi.useRealTimers()
    try { await client.query('ROLLBACK') } finally { client.release() }
  }
}
