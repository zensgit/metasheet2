import { randomUUID } from 'node:crypto'
import { createRequire } from 'node:module'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { restoreAttendanceSettingsRow, snapshotAttendanceSettingsRow, type AttendanceSettingsRowSnapshot } from '../utils/attendance-settings-row'
import { PASSWORD, type MultiOrgFixture, type Reply } from './multi-org-fixture'

const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64')

/** Attendance takes an operation only in `default` and in an organization whose id is a uuid. */
const OPERATIONS = randomUUID()
type Place = 'a' | 'b' | 'operations'

/**
 * One person who uploads photos in two organizations and punches outdoors in the first. The request of somebody who is
 * active in both has no organization, so the membership of the second lasts for the upload only.
 */
export function outdoorPhotoOrgCases(fixture: () => MultiOrgFixture, setStrict: (strict: boolean) => void): void {
  describe('the photo of an outdoor punch', () => {
    const plugin = createRequire(import.meta.url)('../../../../plugins/plugin-attendance/index.cjs') as { resetAttendanceSettingsCacheForTests?: () => void }
    let settings: AttendanceSettingsRowSnapshot | undefined
    const session: Record<Place, string> = { a: '', b: '', operations: '' }
    const idOf = (place: Place): string => place === 'operations' ? OPERATIONS : fixture().orgs[place]

    beforeAll(async () => {
      const { db, orgs, users, call } = fixture()
      settings = await snapshotAttendanceSettingsRow(db)
      await db.query("INSERT INTO orgs (org_id, origin, created_by) VALUES ($1, 'auto', 'test')", [OPERATIONS])
      for (const org of [orgs.a, orgs.b, OPERATIONS]) {
        await db.query(`INSERT INTO attendance_rules (id, org_id, name, timezone, timezone_version, work_start_time, work_end_time, working_days, is_default)
          SELECT $1, $2, 'photo', 'UTC', 1, '09:00', '18:00', '[1,2,3,4,5]'::jsonb, true
           WHERE NOT EXISTS (SELECT 1 FROM attendance_rules WHERE org_id = $2 AND is_default)`, [randomUUID(), org])
      }
      await db.query('INSERT INTO user_orgs (user_id, org_id, is_active) VALUES ($1, $2, true), ($1, $3, true)', [users.aMember, orgs.b, OPERATIONS])
      setStrict(false)
      const ready = [
        await call('aAdmin', 'POST', '/api/attendance/approval-flows', { body: { name: 'photo', requestType: 'outdoor_punch', isActive: true, steps: [] } }),
        await call('aAdmin', 'PUT', '/api/attendance/settings', { body: {
          geoFence: { lat: 31.2304, lng: 121.4737, radiusMeters: 100 },
          punchPolicy: { outdoor: { requireApproval: true, requireNote: false, requirePhoto: true, approvalFlowId: '' } },
        } }),
      ]
      for (const { status, text } of ready) expect(status, text).toBeLessThan(300)
      // The same flow there, for a punch that names it.
      await db.query(`INSERT INTO attendance_approval_flows (id, org_id, name, request_type, steps, is_active)
        VALUES ($1, $2, 'photo', 'outdoor_punch', '[]'::jsonb, true)`, [randomUUID(), OPERATIONS])
      setStrict(true)
      for (const org of ['a', 'b', 'operations'] as const) {
        const reply = await call(null, 'POST', '/api/auth/login',
          { body: { email: `${users.aMember}@s2a.test`, password: PASSWORD, tenantId: idOf(org) } })
        expect(reply.status, reply.text).toBe(200)
        session[org] = `Bearer ${reply.data.data.token}`
      }
    })
    afterAll(async () => {
      const { db, orgs, users } = fixture()
      await restoreAttendanceSettingsRow(db, settings)
      plugin.resetAttendanceSettingsCacheForTests?.()
      await db.query('DELETE FROM user_orgs WHERE user_id = $1 AND org_id = ANY($2)', [users.aMember, [orgs.b, OPERATIONS]])
    })
    beforeEach(async () => {
      const { db, users } = fixture()
      const { rows } = await db.query("DELETE FROM attendance_requests WHERE user_id = $1 RETURNING 'attendance-request:' || id AS key", [users.aMember])
      await db.query('DELETE FROM approval_instances WHERE business_key = ANY($1)', [rows.map(row => row.key)])
    })

    const alsoMemberOf = async (place?: Place) => {
      const { db, orgs, users } = fixture()
      await db.query('UPDATE user_orgs SET is_active = (org_id = $3) WHERE user_id = $1 AND org_id = ANY($2)',
        [users.aMember, [orgs.b, OPERATIONS], place ? idOf(place) : ''])
    }
    const photo = async (org: Place): Promise<string> => {
      await alsoMemberOf(org)
      const body = new FormData()
      body.append('file', new Blob([PNG], { type: 'image/png' }), 'evidence.png')
      const reply = await fixture().call(null, 'POST', '/api/files/upload', { body, headers: { authorization: session[org] } })
      await alsoMemberOf()
      expect(reply.status, reply.text).toBe(200)
      return reply.data.file.id
    }
    const punch = (photoFileId: string, org: Place = 'a', more: { body?: object; headers?: Record<string, string> } = {}): Promise<Reply> =>
      fixture().call(null, 'POST', '/api/attendance/punch', {
        body: { eventType: 'check_in', location: { lat: 0, lng: 0 }, photoFileId, ...more.body }, headers: { authorization: session[org], ...more.headers },
      })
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

    // The punch is of the organization the person is in now, whatever the request names.
    it.each([
      ['plainly', {}], ['with the old organization in x-tenant-id', { tenant: true }], ['where no photo is needed', { optional: true }],
      ['as an operation that names no organization', { operation: true }], ['as an operation of the new organization', { operation: true, into: true }],
    ] as const)('is not taken along by somebody who moved to another organization: %s', async (_, how: { tenant?: boolean; operation?: boolean; into?: boolean; optional?: boolean }) => {
      const { db, orgs, users, call } = fixture()
      const requirePhoto = async (required: boolean) => {
        setStrict(false)
        const reply = await call('aAdmin', 'PUT', '/api/attendance/settings', { body: { punchPolicy: { outdoor: { requirePhoto: required } } } })
        setStrict(true)
        expect(reply.status, reply.text).toBe(200)
        plugin.resetAttendanceSettingsCacheForTests?.()
      }
      const member = (org: string, active: boolean) =>
        db.query('UPDATE user_orgs SET is_active = $3 WHERE user_id = $1 AND org_id = $2', [users.aMember, org, active])
      const into = how.into ? 'operations' : 'b'
      const send = (photoFileId: string) => punch(photoFileId, into, {
        body: { ...(how.operation ? { operationId: randomUUID() } : {}), ...(how.into ? { orgId: idOf(into) } : {}) },
        headers: how.tenant ? { 'x-tenant-id': orgs.a } : {},
      })
      // Such an operation is of the organization of the route, where the person is no member any more. It is refused as a
      // whole, whatever photo it names, until attendance enforces the organization of the session.
      const noPunch = how.operation && !how.into
      const [old, current] = [await photo('a'), await photo(into)]
      if (how.optional) await requirePhoto(false)
      await member(orgs.a, false)
      await member(idOf(into), true)
      try {
        const unknown = await send(randomUUID())
        const refused = await send(old)
        expect.soft({ status: refused.status, text: refused.text }).toEqual({ status: unknown.status, text: unknown.text })
        expect.soft([unknown.status, unknown.code]).toEqual(noPunch ? [403, 'ATTENDANCE_WRITE_NOT_AUTHORIZED'] : [422, 'OUTDOOR_PHOTO_INVALID'])
        expect.soft(await requests()).toEqual([])
        if (noPunch) return
        const reply = await send(current)
        expect(reply.status, reply.text).toBe(202)
        expect(reply.data.data.request.org_id).toBe(idOf(into))
        expect(await requests()).toEqual([{ photo: current }])
      } finally {
        await member(idOf(into), false)
        await member(orgs.a, true)
        if (how.optional) await requirePhoto(true)
      }
    })

    it('is taken from the other organization in compatibility mode, as before', async () => {
      const elsewhere = await photo('b')
      setStrict(false)
      const reply = await punch(elsewhere)
      expect(reply.status, reply.text).toBe(202)
      expect(await requests()).toEqual([{ photo: elsewhere }])
    })

    // Both looks at the photo are in one serializable transaction, so nobody else can change it in between.
    it('is asked about again when the request is written', async () => {
      const { isFileOfOrg } = await import('../../src/org/file-org')
      const check = vi.mocked(isFileOfOrg)
      const own = await photo('a')
      check.mockClear()
      check.mockImplementationOnce(async () => true).mockImplementationOnce(async () => false)
      const reply = await punch(own)
      expect([reply.status, reply.code], reply.text).toEqual([409, 'OUTDOOR_SOURCE_CHANGED'])
      expect(check.mock.calls.map(([, ...asked]) => asked)).toEqual(Array(2).fill([own, fixture().orgs.a]))
      expect(await requests()).toEqual([])
    })
  })
}
