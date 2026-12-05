import { randomUUID } from 'node:crypto'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createOnlinePunchDbFixture } from '../utils/attendance-online-punch-db'

if (!process.env.ATTENDANCE_TEST_DATABASE_URL) throw new Error('ATTENDANCE_REPORT_GROUP_REAL_DATABASE_REQUIRED')
const live = createOnlinePunchDbFixture({ retainHistoryInIsolatedDatabase: true })

describe('records and exports distinguish a saved group from membership at read time', () => {
  let admin: Awaited<ReturnType<typeof live.start>>
  beforeAll(async () => { admin = await live.start() }, 180000)
  afterAll(async () => { await live.stop() }, 60000)

  it('keeps punches and source metadata independent of transfer, no membership and other tenants', async () => {
    const employee = await live.user(false)
    const user = employee.userId
    async function join(org: string, name: string) {
      const id = randomUUID()
      await live.pool.query('INSERT INTO attendance_groups(id,org_id,name) VALUES($1,$2,$3)', [id,org,name])
      await live.pool.query('INSERT INTO attendance_group_members(org_id,group_id,user_id) VALUES($1,$2,$3)', [org,id,user])
      return id
    }
    await join(randomUUID(), 'FOREIGN')
    await join(live.orgId, 'B,班')
    const a = await join(live.orgId, 'A班')

    const first = '2026-04-13', second = '2026-04-14'
    const firstIn = first + 'T09:00:00Z', firstOut = first + 'T18:00:00Z'
    const prepare = await live.request('/api/attendance/import/prepare', admin.token, {})
    expect(prepare.status, prepare.body.error?.code).toBe(200)
    const committed = await live.request('/api/attendance/import/commit', admin.token, {
      userId: user, timezone: 'UTC', mode: 'override', idempotencyKey: randomUUID(),
      commitToken: prepare.body.data.commitToken,
      rows: [{ workDate: first, fields: { firstInAt: firstIn, lastOutAt: firstOut, status: 'normal' } }],
    })
    expect(committed.status, committed.body.error?.code).toBe(200)
    expect(committed.body.data).toMatchObject({ processedRows: 1, failedRows: 0 })

    await live.pool.query(`INSERT INTO attendance_records
      (id,org_id,user_id,work_date,timezone,first_in_at,last_out_at,status,is_workday,work_minutes,meta)
      VALUES($1,$2,$3,$4,'UTC',$5,$6,'normal',true,480,'{"attendanceGroup":"导入时的班组"}')`,
    [randomUUID(),live.orgId,user,second,second+'T09:00:00Z',second+'T17:00:00Z'])

    const params = '?from=' + first + '&to=' + second
    const records = '/api/attendance/records' + params
    const exports = '/api/attendance/export' + params
    const get = (route: string, token=employee.token) => live.request(route,token,undefined,'GET')
    const snapshot = async () => (await live.pool.query(`SELECT id,work_date,first_in_at,last_out_at,work_minutes,meta
      FROM attendance_records WHERE org_id=$1 AND user_id=$2 ORDER BY work_date`, [live.orgId,user])).rows
    const saved = await snapshot()
    expect(saved).toHaveLength(2)
    expect(saved[0].first_in_at.toISOString()).toBe(new Date(firstIn).toISOString())
    expect(saved[0].last_out_at.toISOString()).toBe(new Date(firstOut).toISOString())
    expect(saved[0].work_minutes).toBe(540)

    async function assertViews(current: string) {
      const listed = await get(records)
      expect(listed.status, listed.body.error?.code).toBe(200)
      const json = await get(exports + '&format=json')
      expect(json.status, json.body.error?.code).toBe(200)
      for (const response of [listed, json]) {
        expect(response.body.data.reportFields).toEqual(expect.arrayContaining([
          expect.objectContaining({ code: 'attendance_group', name: '记录考勤组' }),
          expect.objectContaining({ code: 'currentAttendanceGroup', name: '当前考勤组' }),
        ]))
      }
      const expected = [
        { work_date: second, attendance_group: '导入时的班组', currentAttendanceGroup: current, work_duration: 480 },
        { work_date: first, attendance_group: '', currentAttendanceGroup: current, work_duration: 540 },
      ]
      expect(listed.body.data.items.map((row: { report_values: unknown }) => row.report_values)).toMatchObject(expected)
      expect(json.body.data.items).toMatchObject(expected)
      for (const [mode, history, now] of [['code','attendance_group','currentAttendanceGroup'], ['label','记录考勤组','当前考勤组']]) {
        const response = await fetch(live.getBaseUrl() + exports + '&format=csv&header=' + mode, {
          headers: { Authorization: 'Bearer ' + employee.token },
        })
        expect(response.status).toBe(200)
        const csv = await response.text()
        if (current.includes(',')) expect(csv).toContain('"' + current + '"')
        // Decode quoted fields (the membership fixture deliberately contains a comma).
        const [headers,...rows] = csv.replace(/^\uFEFF/, '').trimEnd().split(/\r?\n/).map(line =>
          [...line.matchAll(/(?:^|,)(?:"((?:[^"]|"")*)"|([^",]*))/g)].map(m => m[1] === undefined ? m[2] : m[1].replace(/""/g, '"')))
        expect(headers).toEqual(expect.arrayContaining([history,now]))
        expect(rows.map(cells => [cells[headers.indexOf(history)], cells[headers.indexOf(now)]])).toEqual([['导入时的班组',current],['',current]])
      }
      expect(await snapshot()).toEqual(saved)
    }
    await assertViews('A班、B,班')
    const otherEmployee = await live.user(false)
    for (const route of [records,exports+'&format=json']) {
      const denied = await get(route+'&userId='+user,otherEmployee.token)
      expect(denied.status).toBe(403)
      expect(denied.body.data).toBeUndefined()
    }
    await live.pool.query('DELETE FROM attendance_group_members WHERE org_id=$1 AND group_id=$2 AND user_id=$3', [live.orgId,a,user])
    await assertViews('B,班')
    await live.pool.query('DELETE FROM attendance_group_members WHERE org_id=$1 AND user_id=$2', [live.orgId,user])
    await assertViews('')
  })
})
