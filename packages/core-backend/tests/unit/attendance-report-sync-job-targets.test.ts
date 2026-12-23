import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  createReportSyncJobWorld, foreign, foreignName, jobDates, jobOrg, jobTime, member, missing, replayReportSyncJobs,
} from '../utils/attendance-report-sync-job-replay'

const pluginDir = resolve(__dirname, '../../../../plugins/plugin-attendance')
const policyError = 'Period summary sync requires an explicit target membership policy'
type World = ReturnType<typeof createReportSyncJobWorld>
type Stage = Awaited<ReturnType<World['capture']>>
let world: World

function writes(stage: Stage) {
  return stage.calls.filter(([name]) => name === 'createRecord' || name === 'patchRecord')
}

function expectOnlyMemberWrite(stage: Stage) {
  expect(writes(stage)).toEqual([[
    'createRecord',
    expect.objectContaining({ data: expect.objectContaining({ user_id: member, employee_name: 'Org A Member' }) }),
  ]])
  expect(stage.calls.filter(([sql]) => sql.includes('FROM users u'))).toEqual([])
  expect(JSON.stringify(stage)).not.toContain(foreignName)
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(new Date(jobTime))
  world = createReportSyncJobWorld(pluginDir)
})
afterEach(async () => {
  await world.deactivate()
  vi.useRealTimers()
})

describe('AOI-2T period job page runner', () => {
  it('reads scoped employees once and writes only the member', async () => {
    await world.activate('enforce')
    await world.create({ userIds: [foreign, member, missing] })
    const stage = await world.capture(() => world.runSeam({ requireActiveMembers: true }))
    expect(stage.result).toMatchObject({
      ok: true, job: { status: 'completed' }, pageResult: { created: 1, usersScanned: 1 },
    })
    expect(stage.calls.filter(([sql]) => sql.includes('FROM user_orgs uo'))).toEqual([[
      expect.stringContaining('JOIN users u'), [jobOrg, [foreign, member, missing], jobDates.from, jobDates.to],
    ]])
    expectOnlyMemberWrite(stage)
  })

  it('persists identical execution state and page bytes for foreign and missing targets', async () => {
    const run = async (id: string) => {
      await world.activate('enforce')
      await world.create({ userIds: [id] })
      const stage = await world.capture(() => world.runSeam({ requireActiveMembers: true }))
      await world.deactivate()
      world = createReportSyncJobWorld(pluginDir)
      return stage
    }
    const other = await run(foreign)
    const absent = await run(missing)
    for (const stage of [other, absent]) {
      expect(stage.result).toMatchObject({
        ok: true, job: { status: 'completed' },
        pageResult: { totalUsers: 0, usersScanned: 0, synced: 0, created: 0, skipped: 0, failedUsers: [] },
      })
      expect(writes(stage)).toEqual([])
    }
    expect(JSON.stringify(other.result.pageResult)).toBe(JSON.stringify(absent.result.pageResult))
    expect(other.row?.user_selection).toEqual({ userIds: [foreign] })
    expect(absent.row?.user_selection).toEqual({ userIds: [missing] })
    // Input remains auditable. Every stored field derived from executing it is equal.
    expect({ ...other.row, user_selection: absent.row?.user_selection }).toStrictEqual(absent.row)
    const update = (stage: Stage) => stage.calls.filter(([sql]) => sql.includes('SET status = $3'))
    expect(update(other)).toHaveLength(1)
    expect(update(other)).toStrictEqual(update(absent))
  })

  it.each([undefined, 'true'])('refuses a period job with invalid membership policy %s', async option => {
    await world.activate('off')
    await world.create({ userIds: [member] })
    const stage = await world.capture(() => world.runSeam(
      option === undefined ? undefined : { requireActiveMembers: option },
    ))
    expect(stage.result).toMatchObject({
      ok: true,
      job: { status: 'failed', error: policyError, lastResult: { error: policyError } },
      pageResult: { error: policyError },
    })
    expect(stage.row).toMatchObject({
      status: 'failed', error: policyError, last_result: { error: policyError }, locked_at: null, finished_at: null,
    })
    expect(writes(stage)).toEqual([])
    expect(stage.calls.filter(([sql]) => /FROM (users|user_orgs)\b/.test(sql))).toEqual([])
  })

  it('keeps the legacy writer options without the flag when explicitly off', async () => {
    await world.activate('off')
    await world.create({ userIds: [foreign] })
    const writer = vi.fn(async () => ({}))
    const stage = await world.capture(() => world.runSeam({ requireActiveMembers: false, periodWriter: writer }))
    expect(stage.result).toMatchObject({ ok: true, job: { status: 'completed' } })
    expect(writer.mock.calls).toEqual([[
      expect.anything(), expect.anything(), jobOrg, expect.anything(),
      { period: expect.objectContaining(jobDates), userIds: [foreign] },
    ]])
  })
})

describe('AOI-2T period jobs through registered entry points', () => {
  it('filters the enforced HTTP run and keeps attributes out of the response and event', async () => {
    await world.activate('enforce')
    const queued = await world.capture(() => world.create({ userIds: [foreign, member, missing] }, { requireActiveMembers: false }))
    expect(queued.result.status).toBe(201)
    const stage = await world.capture(() => world.run({ requireActiveMembers: false }))
    expect(stage.result.status).toBe(200)
    expect(JSON.parse(stage.result.bytes)).toMatchObject({ ok: true, data: {
      job: { status: 'completed' }, pageResult: { usersScanned: 1, created: 1, failedUsers: [] },
    } })
    expectOnlyMemberWrite(stage)
    expect(stage.calls.filter(([port]) => port === 'event')).toEqual([[
      'event', 'attendance.report_sync_job.page_ran',
      expect.objectContaining({ status: 'completed', totals: expect.objectContaining({ created: 1 }) }),
    ]])
    expect(JSON.stringify(queued)).not.toContain(foreignName)
  })

  it('filters a period job created off when it runs under an enforce activation', async () => {
    await world.activate('off')
    const queued = await world.capture(() => world.create({ userIds: [foreign, member] }))
    expect(queued.result.status).toBe(201)
    expect(queued.row).toMatchObject({ status: 'queued', user_selection: { userIds: [foreign, member] } })
    await world.activate('enforce')
    const stage = await world.capture(world.run)
    expect(stage.result.status).toBe(200)
    expect(stage.row).toMatchObject({ status: 'completed', totals: { usersScanned: 1, created: 1 } })
    expectOnlyMemberWrite(stage)
  })

  it('filters the queued period job claimed by the registered scheduler under enforce', async () => {
    await world.activate('enforce')
    expect((await world.plantPeriodJobUnderSchedulerKey([foreign, member])).status).toBe(201)
    // Registration captures the activation setting, even if the process env later changes.
    vi.stubEnv('ATTENDANCE_SESSION_ORG_ENFORCE_V1', 'false')
    const stage = await world.capture(world.runScheduler)
    expect(stage.result).toMatchObject({ ran: true, orgs: [{
      claimed: true, freshlyCreated: false, status: 'completed', totals: { created: 1 }, error: null,
    }] })
    expect(stage.row).toMatchObject({ status: 'completed', totals: { usersScanned: 1, created: 1 } })
    expectOnlyMemberWrite(stage)
  })

  it.each([{ userIds: [foreign, member] }, { allUsers: true }])('fails closed when membership cannot be read for %j', async selection => {
    await world.activate('enforce')
    world.disableMembershipRead()
    expect((await world.create(selection)).status).toBe(201)
    const stage = await world.capture(world.run)
    const error = 'Fixture membership relation unavailable'
    expect(stage.result.status).toBe(200)
    expect(JSON.parse(stage.result.bytes)).toMatchObject({ ok: true, data: {
      job: { status: 'failed', error, lastResult: { error } }, pageResult: { error },
    } })
    expect(stage.row).toMatchObject({
      status: 'failed', error, last_result: { error }, locked_at: null, finished_at: null,
      totals: { usersScanned: 0, created: 0 },
    })
    expect(writes(stage)).toEqual([])
    expect(stage.calls.filter(([sql]) => sql.includes('SELECT DISTINCT user_id'))).toEqual([])
  })
})

type Captures = Awaited<ReturnType<typeof replayReportSyncJobs>>
type Oracle = {
  base: string
  calls: Stage['calls']
  scenarios: Record<string, Record<string, Omit<Stage, 'calls'> & { calls: number[] }>>
}
const oracle = JSON.parse(readFileSync(resolve(__dirname, '../fixtures/attendance/report-sync-jobs-aoi2.json'), 'utf8')) as Oracle

describe('AOI-2 frozen report-sync job oracle', () => {
  it.each(['off', 'shadow'] as const)('matches the base bytes, SQL, binds, ports and stored job rows in %s', async mode => {
    expect(oracle.base).toBe('cf08f704945c392f808fe41e1b308c1c2128a2bd')
    const expected: Captures = {}
    for (const [scenario, stages] of Object.entries(oracle.scenarios)) {
      expected[scenario] = Object.fromEntries(Object.entries(stages).map(([name, stage]) =>
        [name, { ...stage, calls: stage.calls.map(index => oracle.calls[index]) }],
      ))
    }
    const actual = await replayReportSyncJobs(mode, pluginDir)
    expect(actual).toStrictEqual(expected)
    expect(JSON.stringify(actual)).toBe(JSON.stringify(expected))
  })
})
