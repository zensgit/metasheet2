import { randomUUID } from 'node:crypto'
import { createRequire } from 'node:module'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { restoreAttendanceSettingsRow, snapshotAttendanceSettingsRow, type AttendanceSettingsRowSnapshot } from '../utils/attendance-settings-row'
import { PASSWORD, type MultiOrgFixture, type Reply } from './multi-org-fixture'

const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64')

/**
 * One person who uploads photos in two organizations and punches outdoors in the first. The request of somebody who is
 * active in both has no organization, so the membership of the second lasts for the upload only.
 */
export function outdoorPhotoOrgCases(fixture: () => MultiOrgFixture, setStrict: (strict: boolean) => void): void {
  describe('the photo of an outdoor punch', () => {
    const plugin = createRequire(import.meta.url)('../../../../plugins/plugin-attendance/index.cjs') as { resetAttendanceSettingsCacheForTests?: () => void }
    let settings: AttendanceSettingsRowSnapshot | undefined
    const session: Record<'a' | 'b', string> = { a: '', b: '' }

    beforeAll(async () => {
      const { db, orgs, users, call } = fixture()
      settings = await snapshotAttendanceSettingsRow(db)
      await db.query(`INSERT INTO attendance_rules (id, org_id, name, timezone, timezone_version, work_start_time, work_end_time, working_days, is_default)
        SELECT $1, $2, 'photo', 'UTC', 1, '09:00', '18:00', '[1,2,3,4,5]'::jsonb, true
         WHERE NOT EXISTS (SELECT 1 FROM attendance_rules WHERE org_id = $2 AND is_default)`, [randomUUID(), orgs.a])
      await db.query('INSERT INTO user_orgs (user_id, org_id, is_active) VALUES ($1, $2, true)', [users.aMember, orgs.b])
      setStrict(false)
      const ready = [
        await call('aAdmin', 'POST', '/api/attendance/approval-flows', { body: { name: 'photo', requestType: 'outdoor_punch', isActive: true, steps: [] } }),
        await call('aAdmin', 'PUT', '/api/attendance/settings', { body: {
          geoFence: { lat: 31.2304, lng: 121.4737, radiusMeters: 100 },
          punchPolicy: { outdoor: { requireApproval: true, requireNote: false, requirePhoto: true, approvalFlowId: '' } },
        } }),
      ]
      for (const { status, text } of ready) expect(status, text).toBeLessThan(300)
      setStrict(true)
      for (const org of ['a', 'b'] as const) {
        const reply = await call(null, 'POST', '/api/auth/login',
          { body: { email: `${users.aMember}@s2a.test`, password: PASSWORD, tenantId: orgs[org] } })
        expect(reply.status, reply.text).toBe(200)
        session[org] = `Bearer ${reply.data.data.token}`
      }
    })
    afterAll(async () => {
      const { db, orgs, users } = fixture()
      await restoreAttendanceSettingsRow(db, settings)
      plugin.resetAttendanceSettingsCacheForTests?.()
      await db.query('DELETE FROM user_orgs WHERE user_id = $1 AND org_id = $2', [users.aMember, orgs.b])
    })
    beforeEach(async () => {
      const { db, users } = fixture()
      await db.query(`DELETE FROM approval_instances WHERE business_key IN (SELECT 'attendance-request:' || id FROM attendance_requests WHERE user_id = $1)`, [users.aMember])
      await db.query('DELETE FROM attendance_requests WHERE user_id = $1', [users.aMember])
    })

    const memberOfB = async (active: boolean) => {
      const { db, orgs, users } = fixture()
      await db.query('UPDATE user_orgs SET is_active = $3 WHERE user_id = $1 AND org_id = $2', [users.aMember, orgs.b, active])
    }
    const photo = async (org: 'a' | 'b'): Promise<string> => {
      await memberOfB(org === 'b')
      const body = new FormData()
      body.append('file', new Blob([PNG], { type: 'image/png' }), 'evidence.png')
      const reply = await fixture().call(null, 'POST', '/api/files/upload', { body, headers: { authorization: session[org] } })
      await memberOfB(false)
      expect(reply.status, reply.text).toBe(200)
      return reply.data.file.id
    }
    const punch = (photoFileId: string): Promise<Reply> => fixture().call(null, 'POST', '/api/attendance/punch',
      { body: { eventType: 'check_in', location: { lat: 0, lng: 0 }, photoFileId }, headers: { authorization: session.a } })
    const requests = async () => (await fixture().db.query(
      `SELECT metadata -> 'outdoorPunch' ->> 'photoFileId' AS photo FROM attendance_requests WHERE user_id = $1`, [fixture().users.aMember])).rows

    it('has to be of the organization of the punch; any other is answered like one that does not exist', async () => {
      const [own, elsewhere, unowned] = [await photo('a'), await photo('b'), await photo('a')]
      await fixture().db.query('UPDATE files SET org_id = NULL WHERE id = $1', [unowned])
      const unknown = await punch(randomUUID())
      expect([unknown.status, unknown.code], unknown.text).toEqual([422, 'OUTDOOR_PHOTO_INVALID'])
      for (const id of [elsewhere, unowned]) {
        const { status, text } = await punch(id)
        expect.soft({ status, text }).toEqual({ status: unknown.status, text: unknown.text })
      }
      expect(await requests()).toEqual([])
      const reply = await punch(own)
      expect(reply.status, reply.text).toBe(202)
      expect(await requests()).toEqual([{ photo: own }])
    })

    it('is taken from the other organization in compatibility mode, as before', async () => {
      const elsewhere = await photo('b')
      setStrict(false)
      const reply = await punch(elsewhere)
      expect(reply.status, reply.text).toBe(202)
      expect(await requests()).toEqual([{ photo: elsewhere }])
    })

    it('is asked about again when the request is written', async () => {
      const { db, orgs, users } = fixture()
      const own = await photo('a')
      const other = await db.connect()
      try {
        // The request waits for its own lock, after the photo was looked at for the first time.
        await other.query('BEGIN')
        await other.query('SET LOCAL session_replication_role = replica')
        await other.query(`SELECT pg_advisory_xact_lock(hashtext($1), hashtext(((now() AT TIME ZONE 'UTC')::date + day)::text || ':outdoor_punch'))
          FROM generate_series(-1, 1) AS day`, [`${orgs.a}:${users.aMember}`])
        const waiting = punch(own)
        await vi.waitFor(async () => {
          const { rows } = await db.query(`SELECT count(*)::int AS n FROM pg_stat_activity
            WHERE datname = current_database() AND wait_event_type = 'Lock' AND wait_event = 'advisory'`)
          expect(rows[0].n).toBeGreaterThan(0)
        }, { timeout: 10_000, interval: 100 })
        await other.query('UPDATE files SET org_id = $2 WHERE id = $1', [own, orgs.b])
        await other.query('COMMIT')
        const reply = await waiting
        expect([reply.status, reply.code], reply.text).toEqual([409, 'OUTDOOR_SOURCE_CHANGED'])
        expect(await requests()).toEqual([])
      } finally {
        await other.query('ROLLBACK')
        other.release()
      }
    })
  })
}
