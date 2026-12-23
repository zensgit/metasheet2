import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { Pool } from 'pg'
import { randomUUID } from 'crypto'
import { createRequire } from 'module'

import {
  UnscheduledReminderService,
  type UnscheduledReminderQuery,
} from '../../src/services/UnscheduledReminderService'

// The shared predicate the punch path uses (plugins/plugin-attendance/index.cjs, exported). The §f parity
// assertion compares our set-based scan to it so a future change to either side that diverges fails CI.
const requireCjs = createRequire(import.meta.url)
// The predicate is exported on the plugin's test-surface object, not the top level.
const attendancePlugin = requireCjs('../../../../plugins/plugin-attendance/index.cjs') as {
  __attendanceReportFieldCatalogForTests: {
    isUserScheduledForDate: (
      db: { query: (sql: string, params?: unknown[]) => Promise<unknown[]> },
      orgId: string,
      userId: string,
      date: string,
    ) => Promise<boolean>
  }
}
const isUserScheduledForDate = attendancePlugin.__attendanceReportFieldCatalogForTests.isUserScheduledForDate

// Mirror the exact CI db-gating idiom of attendance-plugin.test.ts so this runs (not skips) under the
// "Run attendance integration tests" step's DATABASE_URL, and is skipped (not failed) without a DB.
const dbUrl = process.env.ATTENDANCE_TEST_DATABASE_URL || process.env.DATABASE_URL
const describeDb = dbUrl ? describe : describe.skip

describeDb('⑤ unscheduled-shift reminder (real DB)', () => {
  let pool: Pool
  // service-shaped query ({rows,rowCount}); predicate-shaped query (rows array).
  let serviceQuery: UnscheduledReminderQuery
  let pluginDb: { query: (sql: string, params?: unknown[]) => Promise<unknown[]> }

  beforeAll(() => {
    pool = new Pool({ connectionString: dbUrl })
    serviceQuery = async (sql, params) => {
      const r = await pool.query(sql, params as unknown[])
      return { rows: r.rows, rowCount: r.rowCount }
    }
    pluginDb = { query: async (sql, params) => (await pool.query(sql, params as unknown[])).rows }
  })

  afterAll(async () => {
    await pool?.end().catch(() => undefined)
  })

  it('scan parity with isUserScheduledForDate; claims only unscheduled scheduled_shift members; produces C5 outbox fan-out; reconciles pre-existing dispatches', async () => {
    const suffix = `ur${Date.now().toString(36)}`
    const org = `org-${suffix}`
    const at0701 = () => new Date('2026-07-01T00:00:00.000Z')
    const target = '2026-07-02' // = 0701 + lookahead 1
    const targetE = '2026-07-03' // pre-existing dispatch reconcile target

    const gSched = randomUUID(), gFixed = randomUUID(), gFree = randomUUID()
    const shiftId = randomUUID(), schedGroupId = randomUUID()
    const uNoAssign = `u-noassign-${suffix}`
    const uShift = `u-shift-${suffix}`
    const uDraft = `u-draft-${suffix}`
    const uSchedGrp = `u-schedgrp-${suffix}`
    const uFixed = `u-fixed-${suffix}`
    const uFree = `u-free-${suffix}`
    const uMixed = `u-mixed-${suffix}`
    const ownerActive = `u-owner-${suffix}`
    const subOwnerInactive = `u-subowner-inactive-${suffix}`
    const ownerMissing = `u-owner-missing-${suffix}`
    const allUsers = [uNoAssign, uShift, uDraft, uSchedGrp, uFixed, uFree, uMixed]

    try {
      const seedUser = (uid: string, active = true) =>
        pool.query(
          `INSERT INTO users (id, email, password_hash, name, role, is_active)
           VALUES ($1,$2,'hash',$3,'user',$4)
           ON CONFLICT (id) DO UPDATE SET is_active = EXCLUDED.is_active`,
          [uid, `${uid}@example.test`, uid, active],
        )
      for (const u of [...allUsers, ownerActive]) await seedUser(u)
      await seedUser(subOwnerInactive, false)

      // --- seed groups (one of each type), a shift, a schedule group ---
      await pool.query(
        `INSERT INTO attendance_groups (id, org_id, name, attendance_type) VALUES
           ($1,$4,'sched','scheduled_shift'),($2,$4,'fixed','fixed_shift'),($3,$4,'free','free_time')`,
        [gSched, gFixed, gFree, org],
      )
      await pool.query(
        `INSERT INTO attendance_shifts (id, org_id, name, timezone, work_start_time, work_end_time, working_days)
         VALUES ($1,$2,'s','UTC','09:00','18:00','[1,2,3,4,5,6,7]'::jsonb)`,
        [shiftId, org],
      )
      await pool.query(
        `INSERT INTO attendance_schedule_groups (id, org_id, name) VALUES ($1,$2,'sg')`,
        [schedGroupId, org],
      )
      // --- memberships ---
      const member = (uid: string, gid: string) =>
        pool.query(`INSERT INTO attendance_group_members (id, org_id, group_id, user_id) VALUES ($1,$2,$3,$4)`,
          [randomUUID(), org, gid, uid])
      await member(uNoAssign, gSched)
      await member(uShift, gSched)
      await member(uDraft, gSched)
      await member(uSchedGrp, gSched)
      await member(uFixed, gFixed)
      await member(uFree, gFree)
      await member(uMixed, gSched)
      await member(uMixed, gFixed) // mixed → applicability guard excludes (not ALL scheduled_shift)
      await pool.query(
        `INSERT INTO attendance_group_managers (id, org_id, group_id, user_id, role) VALUES
           ($1,$5,$4,$6,'owner'),
           ($2,$5,$4,$7,'sub_owner'),
           ($3,$5,$4,$8,'owner')`,
        [randomUUID(), randomUUID(), randomUUID(), gSched, org, ownerActive, subOwnerInactive, ownerMissing],
      )
      // --- coverage for the two that SHOULD be covered on the target date ---
      await pool.query(
        `INSERT INTO attendance_shift_assignments (id, org_id, user_id, shift_id, start_date, end_date, is_active)
         VALUES ($1,$2,$3,$4,'2026-07-01','2026-07-31',true)`,
        [randomUUID(), org, uShift, shiftId],
      )
      await pool.query(
        `INSERT INTO attendance_shift_assignments (id, org_id, user_id, shift_id, start_date, end_date, is_active, publish_status)
         VALUES ($1,$2,$3,$4,'2026-07-01','2026-07-31',true,'draft')`,
        [randomUUID(), org, uDraft, shiftId],
      )
      await pool.query(
        `INSERT INTO attendance_schedule_group_members (id, org_id, schedule_group_id, user_id, effective_from, effective_to)
         VALUES ($1,$2,$3,$4,'2026-07-01','2026-07-31')`,
        [randomUUID(), org, schedGroupId, uSchedGrp],
      )

      // === (f) PARITY: our pure scan vs the exported predicate, for every seeded user ===
      const svc = new UnscheduledReminderService({ enforceSessionOrg: false, query: serviceQuery, now: at0701, lookaheadDays: 1 })
      const scanned = await svc.scanCandidates(target)
      const scannedMine = new Set(scanned.filter((c) => c.orgId === org).map((c) => c.userId))
      for (const u of allUsers) {
        const scheduled = await isUserScheduledForDate(pluginDb, org, u, target)
        expect(scannedMine.has(u)).toBe(!scheduled) // candidate ⇔ predicate says "unscheduled"
      }
      // (a/b/c) no-coverage and draft-only all-scheduled_shift members are candidates.
      expect(scannedMine).toEqual(new Set([uNoAssign, uDraft]))

      // === run: claims uNoAssign and produces C5 delivery rows (scope assertions to our org; scan is global) ===
      const svcCap = new UnscheduledReminderService({ enforceSessionOrg: false, query: serviceQuery, now: at0701, lookaheadDays: 1 })
      const firstRun = await svcCap.run()
      expect(firstRun.claimed).toBeGreaterThanOrEqual(1)
      const rowCount = async (uid: string, d: string) =>
        Number((await pool.query(
          `SELECT count(*)::int AS n FROM attendance_unscheduled_reminder_dispatch WHERE org_id=$1 AND user_id=$2 AND target_date=$3`,
          [org, uid, d])).rows[0].n)
      const deliveryRows = async (uid: string, d: string) =>
        (await pool.query(
          `SELECT nd.*, disp.user_id AS subject_user_id, disp.target_date::text AS target_date
           FROM attendance_notification_deliveries nd
           JOIN attendance_unscheduled_reminder_dispatch disp
             ON disp.org_id = nd.org_id
            AND disp.id::text = nd.source_id
           WHERE nd.org_id=$1
             AND nd.source_type='unscheduled_reminder'
             AND disp.user_id=$2
             AND disp.target_date=$3
           ORDER BY nd.recipient_user_id`,
          [org, uid, d],
        )).rows
      expect(await rowCount(uNoAssign, target)).toBe(1)
      expect(await rowCount(uDraft, target)).toBe(1)
      for (const u of [uShift, uSchedGrp, uFixed, uFree, uMixed]) expect(await rowCount(u, target)).toBe(0)
      const rows = await deliveryRows(uNoAssign, target)
      expect(rows).toHaveLength(4)
      const byRecipient = new Map(rows.map((row) => [row.recipient_user_id, row]))
      expect(byRecipient.get(uNoAssign)).toMatchObject({
        recipient_role: 'subject',
        channel: 'dingtalk_work_notification',
        status: 'pending',
        last_error: null,
      })
      expect(byRecipient.get(ownerActive)).toMatchObject({
        recipient_role: 'owner',
        channel: 'dingtalk_work_notification',
        status: 'pending',
        last_error: null,
      })
      expect(byRecipient.get(subOwnerInactive)).toMatchObject({
        recipient_role: 'sub_owner',
        status: 'skipped',
        last_error: 'recipient_inactive_or_missing',
      })
      expect(byRecipient.get(ownerMissing)).toMatchObject({
        recipient_role: 'owner',
        status: 'skipped',
        last_error: 'recipient_inactive_or_missing',
      })
      const ownerPayload = parsePayload(byRecipient.get(ownerActive)?.payload)
      expect(ownerPayload.recipientRoles).toEqual(['owner'])
      expect(ownerPayload.groupIds).toEqual([gSched])
      expect(ownerPayload.subjectUserId).toBe(uNoAssign)
      expect(ownerPayload.targetDate).toBe(target)

      // === (d) repeat tick → no duplicate dispatch or delivery rows ===
      await svcCap.run()
      expect(await rowCount(uNoAssign, target)).toBe(1) // unique-constraint claim held
      expect(await deliveryRows(uNoAssign, target)).toHaveLength(4) // delivery source_key held

      // === (e) pre-existing dispatch row with no deliveries is reconciled into C5 outbox rows ===
      const preExistingDispatchId = randomUUID()
      await pool.query(
        `INSERT INTO attendance_unscheduled_reminder_dispatch (id, org_id, user_id, target_date, reminder_type)
         VALUES ($1,$2,$3,$4,'unscheduled')`,
        [preExistingDispatchId, org, uNoAssign, targetE],
      )
      const reconcile = await svcCap.run()
      expect(reconcile.deliveries).toBeGreaterThanOrEqual(4)
      expect(await rowCount(uNoAssign, targetE)).toBe(1)
      const reconciledRows = await deliveryRows(uNoAssign, targetE)
      expect(reconciledRows).toHaveLength(4)
      expect(new Set(reconciledRows.map((row) => row.source_id))).toEqual(new Set([preExistingDispatchId]))
    } finally {
      await pool.query('DELETE FROM attendance_notification_deliveries WHERE org_id = $1', [org]).catch(() => undefined)
      await pool.query('DELETE FROM attendance_unscheduled_reminder_dispatch WHERE org_id = $1', [org]).catch(() => undefined)
      await pool.query('DELETE FROM attendance_schedule_group_members WHERE org_id = $1', [org]).catch(() => undefined)
      await pool.query('DELETE FROM attendance_shift_assignments WHERE org_id = $1', [org]).catch(() => undefined)
      await pool.query('DELETE FROM attendance_group_managers WHERE org_id = $1', [org]).catch(() => undefined)
      await pool.query('DELETE FROM attendance_group_members WHERE org_id = $1', [org]).catch(() => undefined)
      await pool.query('DELETE FROM attendance_schedule_groups WHERE org_id = $1', [org]).catch(() => undefined)
      await pool.query('DELETE FROM attendance_shifts WHERE org_id = $1', [org]).catch(() => undefined)
      await pool.query('DELETE FROM attendance_groups WHERE org_id = $1', [org]).catch(() => undefined)
      await pool.query('DELETE FROM users WHERE id = ANY($1::text[])', [[...allUsers, ownerActive, subOwnerInactive]]).catch(() => undefined)
    }
  })
  it('isolates subjects, group managers and stale dispatch repair after an org move', async () => {
    const client = await pool.connect()
    const org = 'org-a-' + randomUUID()
    const otherOrg = 'org-b-' + randomUUID()
    const group = randomUUID()
    const users = ['member', 'moved', 'inactive-membership', 'inactive-user', 'case-variant'].map(kind => ({
      kind, subject: randomUUID(), manager: randomUUID(),
    }))
    const target = '2034-06-05'
    const query: UnscheduledReminderQuery = async (sql, params) => client.query(sql, params)
    const options = { query, now: () => new Date('2034-06-04T00:00:00Z') }
    try {
      await client.query('BEGIN')
      await client.query(`INSERT INTO attendance_groups (id, org_id, name, attendance_type)
        VALUES ($1,$2,'reminder group','scheduled_shift')`, [group, org])
      for (const { kind, subject, manager } of users) {
        for (const id of [subject, manager]) {
          await client.query(`INSERT INTO users (id, email, password_hash, name, role, is_active)
            VALUES ($1,$2,'disabled',$1,'user',$3)`, [id, id + '@example.test', kind !== 'inactive-user'])
          await client.query('INSERT INTO user_orgs (org_id, user_id, is_active) VALUES ($1,$2,$3)',
            [kind === 'case-variant' ? org.toUpperCase() : org, id, kind !== 'inactive-membership'])
        }
        await client.query('INSERT INTO attendance_group_members (id, org_id, group_id, user_id) VALUES ($1,$2,$3,$4)',
          [randomUUID(), org, group, subject])
        await client.query('INSERT INTO attendance_group_managers (id, org_id, group_id, user_id, role) VALUES ($1,$2,$3,$4,$5)',
          [randomUUID(), org, group, manager, kind === 'moved' ? 'sub_owner' : 'owner'])
      }
      const [member, moved] = users
      const stale = await client.query(`INSERT INTO attendance_unscheduled_reminder_dispatch (org_id, user_id, target_date)
        VALUES ($1,$2,'2034-06-04') RETURNING id, org_id, user_id, target_date::text, reminder_type`, [org, moved.subject])
      await client.query('DELETE FROM user_orgs WHERE org_id=$1 AND user_id=ANY($2::text[])', [org, [moved.subject, moved.manager]])
      await client.query('INSERT INTO user_orgs (org_id, user_id, is_active) VALUES ($1,$2,true), ($1,$3,true)',
        [otherOrg, moved.subject, moved.manager])

      const readSubjects = async () => (await client.query(
        'SELECT user_id FROM attendance_unscheduled_reminder_dispatch WHERE org_id=$1 AND target_date=$2', [org, target],
      )).rows.map(row => row.user_id as string).sort()
      const readDeliveries = async () => (await client.query(`
        SELECT source_id, recipient_user_id, status, last_error, payload
        FROM attendance_notification_deliveries WHERE org_id=$1 AND source_type='unscheduled_reminder'`, [org])).rows

      await client.query('SAVEPOINT after_move')
      const enforced = new UnscheduledReminderService({ ...options, enforceSessionOrg: true })
      await enforced.run()
      expect(await readSubjects()).toEqual([member.subject])
      expect(await enforced.produceDeliveriesForDispatches(stale.rows)).toBe(0)
      const rows = await readDeliveries()
      expect(rows.map(row => row.recipient_user_id).sort()).toEqual([member.subject, member.manager].sort())
      for (const row of rows) {
        expect(row).toMatchObject({ status: 'pending', last_error: null, payload: { subjectUserId: member.subject } })
      }
      for (const { subject, manager } of users.slice(1)) {
        expect(JSON.stringify(rows)).not.toContain(subject)
        expect(JSON.stringify(rows)).not.toContain(manager)
      }

      await client.query('ROLLBACK TO SAVEPOINT after_move')
      await new UnscheduledReminderService({ ...options, enforceSessionOrg: false }).run()
      expect(await readSubjects()).toEqual(users.map(({ subject }) => subject).sort())
      const legacyRows = await readDeliveries()
      expect(legacyRows).toHaveLength(36) // five new dispatches and one repair, each with six recipients
      expect(legacyRows).toContainEqual(expect.objectContaining({
        recipient_user_id: moved.manager, source_id: stale.rows[0].id, status: 'pending',
        payload: expect.objectContaining({ subjectUserId: moved.subject }),
      }))
      expect(legacyRows).toContainEqual(expect.objectContaining({
        recipient_user_id: users[3].manager, status: 'skipped', last_error: 'recipient_inactive_or_missing',
      }))
    } finally {
      try { await client.query('ROLLBACK') } finally { client.release() }
    }
  }, 60_000)
})

function parsePayload(value: unknown): Record<string, unknown> {
  return typeof value === 'string' ? JSON.parse(value) as Record<string, unknown> : value as Record<string, unknown>
}
