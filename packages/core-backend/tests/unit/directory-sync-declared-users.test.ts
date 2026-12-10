/**
 * The local users of a directory synchronization.
 *
 * A run reads, before its transaction, every local user it may lock or write. Their number is held
 * against the capacity limit of batch runs before anything is locked. The transaction declares them
 * as its first lock, ahead of the source freeze lock. A transaction that meets a local user it did
 * not declare is rolled back, and the run is planned and applied once more.
 *
 * Driven through the real `syncDirectoryIntegration` with pg and the DingTalk client mocked (the
 * run-lease harness shape).
 */
import fs from 'node:fs'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const pgMocks = vi.hoisted(() => ({
  query: vi.fn(),
  transaction: vi.fn(),
}))

const dingtalkMocks = vi.hoisted(() => ({
  fetchDingTalkAppAccessToken: vi.fn(),
  listDingTalkDepartments: vi.fn(),
  listDingTalkDepartmentUsers: vi.fn(),
  getDingTalkUserDetail: vi.fn(),
  getDingTalkDepartmentDetail: vi.fn(),
}))

vi.mock('../../src/db/pg', () => ({
  query: pgMocks.query,
  transaction: pgMocks.transaction,
}))

vi.mock('../../src/integrations/dingtalk/client', () => ({
  fetchDingTalkAppAccessToken: dingtalkMocks.fetchDingTalkAppAccessToken,
  listDingTalkDepartments: dingtalkMocks.listDingTalkDepartments,
  listDingTalkDepartmentUsers: dingtalkMocks.listDingTalkDepartmentUsers,
  getDingTalkUserDetail: dingtalkMocks.getDingTalkUserDetail,
  getDingTalkDepartmentDetail: dingtalkMocks.getDingTalkDepartmentDetail,
}))

import {
  configureUserAccessBatchCapacity,
  resetUserAccessBatchCapacityForTests,
  USER_ACCESS_BATCH_CAPACITY_EXCEEDED_CODE,
  USER_ACCESS_BATCH_CAPACITY_NOT_CONFIGURED_CODE,
} from '../../src/auth/user-access-capacity'
import { deriveUserAccessLockKey, USER_ACCESS_LOCK_NAMESPACE, USER_BATCH_NAMESPACE } from '../../src/auth/user-access-lock'
import { Logger } from '../../src/core/logger'
import { DirectoryConflictError, syncDirectoryIntegration } from '../../src/directory/directory-sync'
import { TEST_USER_ACCESS_BATCH_CAPACITY } from '../helpers/user-access-capacity'

const RUN_ID = 'run-declared'

const INTEGRATION_ROW = {
  id: 'dir-1',
  org_id: 'default',
  provider: 'dingtalk',
  name: 'DingTalk CN',
  status: 'active',
  corp_id: 'dingcorp',
  config: { appKey: 'k', appSecret: 's' },
  sync_enabled: true,
  schedule_cron: null,
  default_deprovision_policy: 'mark_inactive',
  last_sync_at: null,
  last_success_at: null,
  last_error: null,
  created_at: '2026-07-08T00:00:00.000Z',
  updated_at: '2026-07-08T00:00:00.000Z',
}

function runRow(overrides: Record<string, unknown> = {}) {
  return {
    id: RUN_ID,
    integration_id: 'dir-1',
    status: 'running',
    started_at: '2026-07-09T00:00:00.000Z',
    finished_at: null,
    stats: {},
    error_message: null,
    triggered_by: 'admin-1',
    trigger_source: 'scheduler',
    created_at: '2026-07-09T00:00:00.000Z',
    updated_at: '2026-07-09T00:00:00.000Z',
    ...overrides,
  }
}

type Logged = { text: string; params: unknown[] | undefined }
const INVENTORY = /SELECT DISTINCT candidate\.local_user_id/

/**
 * `planned[n]` is what the n-th read of the inventory on the pool answers (the last one repeats);
 * `found[n]` what the inventory read inside the n-th apply transaction answers.
 */
function install(planned: string[][], found: string[][]) {
  const bareCalls: Logged[] = []
  const transactions: Logged[][] = []
  let plans = 0
  let applies = 0
  pgMocks.query.mockImplementation(async (sql: unknown, params?: unknown[]) => {
    const text = String(sql)
    bareCalls.push({ text, params })
    if (INVENTORY.test(text)) {
      const users = planned[Math.min(plans, planned.length - 1)]
      plans += 1
      return { rows: users.map((id) => ({ local_user_id: id })) }
    }
    if (text.includes('INSERT INTO directory_sync_runs')) return { rows: [runRow()] }
    if (text.includes("config->'connectionDisabled' = 'true'::jsonb AS disabled")) return { rows: [{ disabled: false }] }
    if (text.includes('FROM directory_integrations')) return { rows: [INTEGRATION_ROW] }
    if (text.includes('FROM directory_sync_runs')) return { rows: [runRow({ status: 'completed' })] }
    return { rows: [] }
  })
  pgMocks.transaction.mockImplementation(async (fn: (client: unknown) => Promise<unknown>) => {
    const own: Logged[] = []
    transactions.push(own)
    let apply = -1
    return fn({
      query: async (sql: unknown, params?: unknown[]) => {
        const text = String(sql).replace(/\s+/g, ' ').trim()
        own.push({ text, params })
        if (text === 'SET TRANSACTION ISOLATION LEVEL READ COMMITTED') {
          apply = applies
          applies += 1
        }
        if (/set_config\(/.test(text)) return { rows: [{ previous: '0' }] }
        if (INVENTORY.test(text)) return { rows: found[Math.min(apply, found.length - 1)].map((id) => ({ local_user_id: id })) }
        if (/FROM users WHERE id = \$1::text FOR UPDATE/.test(text)) {
          return { rows: [{ id: params?.[0], name: null, email: null, username: null, mobile: null, activation_status: 'activated', role: 'user', is_active: true, access_generation: '0', deleted_at: null, purged_at: null }] }
        }
        if (text.includes("config->'connectionDisabled' = 'true'::jsonb AS disabled")) return { rows: [{ disabled: false }] }
        if (text.includes("SET status = 'completed'")) return { rows: [{ id: RUN_ID }] }
        return { rows: [] }
      },
    })
  })
  dingtalkMocks.fetchDingTalkAppAccessToken.mockResolvedValue('token')
  dingtalkMocks.listDingTalkDepartments.mockResolvedValue([])
  dingtalkMocks.getDingTalkDepartmentDetail.mockResolvedValue({ deptManagerUserIdList: [] })
  dingtalkMocks.listDingTalkDepartmentUsers.mockResolvedValue({ users: [], hasMore: false, nextCursor: null })
  const applied = () => transactions.filter((own) => own.some((call) => call.text === 'SET TRANSACTION ISOLATION LEVEL READ COMMITTED'))
  return { bareCalls, transactions, applied, plans: () => plans }
}

const isKey = (call: Logged) => /pg_advisory_xact_lock(_shared)?\(\$1::int4, \$2::int4\)/.test(call.text)
const keyOf = (call: Logged) => `${/_shared/.test(call.text) ? 'shared' : 'exclusive'}:${call.params?.[0]}:${call.params?.[1]}`
const gate = `shared:${USER_BATCH_NAMESPACE}:0`
const userKeys = (userIds: string[]) => userIds.map(deriveUserAccessLockKey).sort((a, b) => a - b).map((key) => `exclusive:${USER_ACCESS_LOCK_NAMESPACE}:${key}`)
const rowLocks = (own: Logged[]) => own.filter((call) => /FROM users WHERE id = \$1::text FOR UPDATE/.test(call.text)).map((call) => call.params?.[0])
const indexOf = (own: Logged[], predicate: (call: Logged) => boolean) => own.findIndex(predicate)

function persisted(calls: { bareCalls: Logged[]; transactions: Logged[][] }) {
  const all = calls.transactions.flat()
  return {
    errorMessage: all.find((c) => c.text.includes('UPDATE directory_sync_runs') && c.text.includes('error_message = $2'))?.params?.[1],
    lastError: all.find((c) => c.text.includes('UPDATE directory_integrations') && c.text.includes('last_error = $2'))?.params?.[1],
    alertMessage: calls.bareCalls.find((c) => c.text.includes('INSERT INTO directory_sync_alerts'))?.params?.[2],
  }
}

let errorSpy: ReturnType<typeof vi.spyOn>

beforeEach(() => {
  pgMocks.query.mockReset()
  pgMocks.transaction.mockReset()
  for (const fn of Object.values(dingtalkMocks)) fn.mockReset()
  vi.stubGlobal('fetch', vi.fn(async () => new Response('{}', { status: 200 })))
  vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined)
  errorSpy = vi.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined)
})

afterEach(() => {
  configureUserAccessBatchCapacity(TEST_USER_ACCESS_BATCH_CAPACITY)
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('the transaction of a run declares the local users the run read before it', () => {
  it('the declaration is the first lock: after the isolation level, before the source freeze lock and every row lock', async () => {
    const calls = install([['user-b', 'user-a']], [['user-a', 'user-b']])

    await syncDirectoryIntegration('dir-1', 'admin-1', 'scheduler')

    expect(calls.applied()).toHaveLength(1)
    const [own] = calls.applied()
    expect(own[0].text).toBe('SET TRANSACTION ISOLATION LEVEL READ COMMITTED')
    expect(own.filter(isKey).map(keyOf)).toEqual([gate, ...userKeys(['user-a', 'user-b'])])
    const lastKey = own.length - 1 - [...own].reverse().findIndex(isKey)
    const freeze = indexOf(own, (call) => call.text.includes("hashtext('directory:source-sync-freeze:'") || /pg_advisory_xact_lock\(hashtext/.test(call.text))
    const firstRowLock = indexOf(own, (call) => /FOR UPDATE|FOR SHARE|LOCK TABLE/.test(call.text))
    const firstWrite = indexOf(own, (call) => /^(?:INSERT|UPDATE|DELETE)\b/.test(call.text))
    expect(freeze).toBeGreaterThan(lastKey)
    expect(firstRowLock).toBeGreaterThan(lastKey)
    expect(firstWrite).toBeGreaterThan(lastKey)
    expect(rowLocks(own)).toEqual(['user-a', 'user-b'])
    expect(calls.plans()).toBe(1)
  })

  it('a run with no local user still takes the gate', async () => {
    const calls = install([[]], [[]])
    await syncDirectoryIntegration('dir-1', 'admin-1', 'scheduler')
    const [own] = calls.applied()
    expect(own.filter(isKey).map(keyOf)).toEqual([gate])
  })
})

describe('a transaction that meets a local user it did not declare', () => {
  it('is rolled back before it locks the row of that user; the run reads its users again and applies once more', async () => {
    const calls = install([['user-a'], ['user-a', 'user-late']], [['user-a', 'user-late'], ['user-a', 'user-late']])

    await syncDirectoryIntegration('dir-1', 'admin-1', 'scheduler')

    expect(calls.applied()).toHaveLength(2)
    const [first, second] = calls.applied()
    expect(first.filter(isKey).map(keyOf)).toEqual([gate, ...userKeys(['user-a'])])
    expect(rowLocks(first)).toEqual([])
    expect(first.some((call) => call.text.includes("SET status = 'completed'"))).toBe(false)
    expect(second.filter(isKey).map(keyOf)).toEqual([gate, ...userKeys(['user-a', 'user-late'])])
    expect(rowLocks(second)).toEqual(['user-a', 'user-late'])
    expect(second.some((call) => call.text.includes("SET status = 'completed'"))).toBe(true)
    expect(calls.plans()).toBe(2)
    // The run is not recorded as failed.
    expect(persisted(calls)).toEqual({ errorMessage: undefined, lastError: undefined, alertMessage: undefined })
  })

  it('a second transaction that meets one too ends the run as a conflict that may be made again; there is no third', async () => {
    const calls = install([['user-a']], [['user-a', 'user-late']])

    const failure = await syncDirectoryIntegration('dir-1', 'admin-1', 'scheduler').catch((error: unknown) => error)

    expect(failure).toBeInstanceOf(DirectoryConflictError)
    expect((failure as Error).message).toBe('Directory sync local users changed while the run was applied; retry the run')
    expect(calls.applied()).toHaveLength(2)
    expect(calls.applied().flatMap(rowLocks)).toEqual([])
    expect(calls.plans()).toBe(2)
    const expected = 'Directory sync local users changed while the run was applied; retry the run'
    expect(persisted(calls)).toEqual({ errorMessage: expected, lastError: expected, alertMessage: expected })
  })
})

describe('the capacity limit of batch runs', () => {
  it('a run that covers more local users than the limit is refused before any lock, with its own code, and recorded with a sentence that says so', async () => {
    configureUserAccessBatchCapacity(2)
    const calls = install([['user-a', 'user-b', 'user-c']], [[]])

    const failure = await syncDirectoryIntegration('dir-1', 'admin-1', 'scheduler').catch((error: unknown) => error)

    expect(failure).toMatchObject({ code: USER_ACCESS_BATCH_CAPACITY_EXCEEDED_CODE, requested: 3, limit: 2 })
    expect(calls.applied()).toEqual([])
    expect(calls.transactions.flat().filter(isKey)).toEqual([])
    const expected = 'Directory sync did not run: it covers more accounts than one run may change'
    expect(persisted(calls)).toEqual({ errorMessage: expected, lastError: expected, alertMessage: expected })
    expect(errorSpy.mock.calls.map(([message]) => String(message))).toEqual([
      `batch run refused: over the capacity limit batch=directory-sync requested=3 limit=2 integrationId=dir-1 runId=${RUN_ID}`,
    ])
  })

  it('a run at the limit is applied', async () => {
    configureUserAccessBatchCapacity(2)
    const calls = install([['user-a', 'user-b']], [['user-a', 'user-b']])
    await syncDirectoryIntegration('dir-1', 'admin-1', 'scheduler')
    expect(calls.applied()).toHaveLength(1)
  })

  it('without a configured limit no run is made: nothing is fetched or locked, and the failure says that the limit is missing', async () => {
    resetUserAccessBatchCapacityForTests()
    const calls = install([['user-a']], [['user-a']])

    const failure = await syncDirectoryIntegration('dir-1', 'admin-1', 'scheduler').catch((error: unknown) => error)

    expect(failure).toMatchObject({ code: USER_ACCESS_BATCH_CAPACITY_NOT_CONFIGURED_CODE })
    expect(dingtalkMocks.listDingTalkDepartments).not.toHaveBeenCalled()
    expect(calls.applied()).toEqual([])
    expect(calls.plans()).toBe(0)
    const expected = 'Directory sync did not run: the capacity limit of batch runs is not configured'
    expect(persisted(calls)).toEqual({ errorMessage: expected, lastError: expected, alertMessage: expected })
    expect(errorSpy.mock.calls.map(([message]) => String(message))).toEqual([
      `batch run refused: capacity limit not configured batch=directory-sync integrationId=dir-1 runId=${RUN_ID}`,
    ])
  })
})

describe('every attempt of a run starts from nothing', () => {
  it('the transaction drops, before its first statement, what an earlier attempt collected for the work after commit', () => {
    const source = fs.readFileSync(path.resolve(__dirname, '../../src/directory/directory-sync.ts'), 'utf8')
    const start = source.indexOf("}, (declaredUserIds) => translateRecoveryConflict(() => transaction(async (client) => {")
    expect(start).toBeGreaterThan(-1)
    const firstStatement = source.indexOf("await client.query('SET TRANSACTION ISOLATION LEVEL READ COMMITTED')", start)
    const head = source.slice(start, firstStatement)
    for (const reset of [
      'autoAdmissionInvites.length = 0',
      'autoAdmissionOnboardingPackets.length = 0',
      'governedUserIds.clear()',
      'deprovisionOutcome = null',
      'approvalDepartureManagerContexts = new Map<string, ApprovalDepartureManagerContext>()',
    ]) expect(head, reset).toContain(reset)
    expect(head).not.toMatch(/await /)
    // What the work after commit reads is exactly what is reset: every binding declared outside the
    // transaction and assigned or filled inside it.
    const body = source.slice(firstStatement, source.indexOf('directoryApplyCommitted = true', firstStatement))
    for (const name of ['autoAdmissionInvites', 'autoAdmissionOnboardingPackets', 'governedUserIds', 'deprovisionOutcome', 'approvalDepartureManagerContexts']) {
      expect(body, name).toContain(name)
    }
  })
})

describe('the users read before the transaction and the users read again under its locks are one inventory', () => {
  it('both reads name the member groups the run can project, built by the same expression, so a current member of such a group is declared', () => {
    const source = fs.readFileSync(path.join(__dirname, '../../src/directory/directory-sync.ts'), 'utf8')
    const expression = /buildDirectoryProjectedMemberGroupMarkers\(\{\s*integrationId,\s*memberGroupSyncMode: config\.memberGroupSyncMode,\s*memberGroupDepartmentIds: config\.memberGroupDepartmentIds\.filter\(\(id\) => departments\.has\(normalizeText\(id\)\)\),\s*\}\)/g
    // Twice and no more: the one the read before the transaction uses, and the one inside it.
    expect(source.match(expression)).toHaveLength(2)
    expect(source).toMatch(/const projectedGroupMarkersOfRun = \(\): string\[\] => buildDirectoryProjectedMemberGroupMarkers\(\{/)
    expect(source).toMatch(/plan: \(\) => readDirectorySyncUserInventory\(\{ query \}, \{ integrationId, provider: integration\.provider, users: Array\.from\(users\.values\(\)\), projectedGroupMarkers: projectedGroupMarkersOfRun\(\) \}\),/)
    // The inventory has one reader of the users, used by both.
    expect(source.match(/await readDirectorySyncUserInventory\(|=> readDirectorySyncUserInventory\(/g)).toHaveLength(2)
  })
})
