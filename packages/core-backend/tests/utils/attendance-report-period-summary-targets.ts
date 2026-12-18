import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { vi } from 'vitest'

const require = createRequire(import.meta.url)
export const pluginDir = resolve(__dirname, '../../../../plugins/plugin-attendance')
const route = '/api/attendance/report-period-summaries/sync'
export const org = 'aBcdefab-0000-4000-8000-000000000001'
export const day = '2026-12-02'
export const missing = 'unknown-target'
export const foreign = 'other-org-member'
export const nextDay = '2026-12-03'
const otherOrg = 'org-b'
const members = [
  { id: 'member-a', name: 'Org A Member', org, active: true, membershipActive: true },
  { id: 'member-a2', name: 'Second Org A Member', org, active: true, membershipActive: true },
  { id: 'member-a', name: 'Org A Member', org: otherOrg, active: true, membershipActive: true },
  { id: foreign, name: 'Org B Member', org: otherOrg, active: true, membershipActive: true },
  { id: 'inactive-membership', name: 'Former Org A Member', org, active: true, membershipActive: false },
  { id: 'inactive-user', name: 'Inactive Org A Member', org, active: false, membershipActive: true },
  { id: 'lowercase-member', name: 'Lowercase Org Member', org: org.toLowerCase(), active: true, membershipActive: true },
]

const facts = [
  { userId: 'member-a', org: otherOrg, workDate: nextDay, department: 'Org B Department' },
  { userId: 'member-a', org, workDate: day, department: 'Org A Department' },
  { userId: foreign, org: otherOrg, workDate: day, department: foreign + '-department' },
]

function employeeMeta(userId: string, scopedOrg: unknown, from: unknown, to: unknown) {
  const latest = facts.filter(fact =>
    fact.userId === userId && (scopedOrg === undefined || fact.org === scopedOrg)
    && fact.workDate >= String(from) && fact.workDate <= String(to),
  ).sort((left, right) => right.workDate.localeCompare(left.workDate))[0]
  return latest ? { department: latest.department } : null
}

type Data = Record<string, unknown>
type Handler = (req: unknown, res: unknown) => Promise<void>
export type Target = { from?: string; to?: string; userId?: string; userIds?: string[]; allUsers?: boolean; page?: number; pageSize?: number }
type Mode = 'off' | 'shadow' | 'enforce'

export async function activatePeriodSummaryTargets(mode: Mode, source = pluginDir) {
  vi.stubEnv('RBAC_BYPASS', 'true')
  vi.stubEnv('ATTENDANCE_SELF_SERVICE_ORG_RESOLUTION_V1', mode === 'shadow' ? 'shadow' : '')
  vi.stubEnv('ATTENDANCE_SESSION_ORG_ENFORCE_V1', mode === 'enforce' ? 'true' : '')
  const sessionOrg = require(resolve(source, 'lib/attendance-session-org.cjs'))
  const buildComplete = sessionOrg.ATTENDANCE_SESSION_ORG_ENFORCEMENT_BUILD_COMPLETE
  if (mode === 'enforce') sessionOrg.ATTENDANCE_SESSION_ORG_ENFORCEMENT_BUILD_COMPLETE = true
  const plugin = require(resolve(source, 'index.cjs'))
  let handler: Handler
  let schemaMissing = false
  let caseInsensitiveCollation = false
  let calls: unknown[][] = []
  const capture = (port: string, ...args: unknown[]) => {
    // Preserve an explicit undefined property or argument in the generated JSON.
    calls.push([port, ...JSON.parse(JSON.stringify(args, (_key, value) =>
      value === undefined ? { $undefined: true } : value))])
  }
  const query = vi.fn(async (sql: string, binds: unknown[] = []) => {
    capture('query', sql, binds)
    if (sql.includes('FROM user_orgs uo')) {
      if (schemaMissing) throw Object.assign(new Error('missing relation'), { code: '42P01' })
      const checksMembership = /\buo\.is_active = true\b/i.test(sql)
      const checksUser = /\bu\.is_active = true\b/i.test(sql)
      const checksOrg = /\buo\.org_id = \$1(?!\d)/i.test(sql)
      const active = members.filter(row => {
        const orgMatches = caseInsensitiveCollation
          ? row.org.toLowerCase() === String(binds[0]).toLowerCase()
          : row.org === binds[0]
        return (!checksOrg || orgMatches) && (!checksMembership || row.membershipActive) && (!checksUser || row.active)
      })
      if (sql.includes('COUNT(*)')) return [{ total: active.length }]
      if (sql.includes('LIMIT $2 OFFSET $3')) {
        return active.slice(Number(binds[2]), Number(binds[2]) + Number(binds[1])).map(row => ({ user_id: row.id }))
      }
      return active.filter(row => Array.isArray(binds[1]) && binds[1].includes(row.id)).map(row => ({
        org_id: row.org, user_id: row.id, user_name: row.name, username: row.id + '-username',
        meta: employeeMeta(
          row.id,
          /\bar\.org_id = uo\.org_id\b/i.test(sql) ? row.org : undefined,
          binds[2], binds[3],
        ),
      }))
    }
    if (/FROM users\b/.test(sql)) {
      const user = members.find(row => row.id === binds[0])
      if (user) return [{
        user_name: user.name, username: user.id + '-username',
        meta: employeeMeta(user.id, binds[1], binds[2], binds[3]),
      }]
    }
    return []
  })
  const records = {
    queryRecords: vi.fn(async (input: unknown) => {
      capture('queryRecords', input)
      return []
    }),
    createRecord: vi.fn(async (input: { sheetId: string; data: Data }) => {
      capture('createRecord', input)
      return {}
    }),
    patchRecord: vi.fn(async (input: { sheetId: string; changes: Data }) => {
      capture('patchRecord', input)
      return {}
    }),
  }
  const emit = vi.fn((name: string, data: Data) => capture('event', name, data))
  await plugin.activate({
    api: {
      database: { query },
      events: { emit },
      http: { addRoute(method: string, path: string, registered: Handler) {
        if (method === 'POST' && path === route) handler = registered
      } },
      multitable: {
        provisioning: {
          ensureObject(input: { projectId: string }) {
            capture('ensureObject', input)
            return { baseId: input.projectId, sheet: { id: input.projectId + '/period' } }
          },
        },
        records,
      },
    },
    logger: { info() {}, warn() {}, error() {}, debug() {} },
  })
  return {
    query, records, emit,
    async sync(target: Target, options: { schemaMissing?: boolean; caseInsensitiveCollation?: boolean } = {}) {
      schemaMissing = options.schemaMissing === true
      caseInsensitiveCollation = options.caseInsensitiveCollation === true
      calls = []
      query.mockClear()
      records.queryRecords.mockClear()
      emit.mockClear()
      records.createRecord.mockClear()
      records.patchRecord.mockClear()
      const headers: Record<string, unknown> = {}
      const res = {
        statusCode: 200, bytes: '',
        status(code: number) { this.statusCode = code; return this },
        setHeader(name: string, value: unknown) { headers[name] = value },
        json(body: unknown) { this.bytes = JSON.stringify(body); return this },
      }
      await handler({
        user: { id: 'admin-a', orgId: org }, authenticatedTenantId: org, headers: {}, query: {},
        body: { from: day, to: day, ...target },
      }, res)
      return { status: res.statusCode, bytes: res.bytes, headers, calls, body: JSON.parse(res.bytes) }
    },
    async deactivate() {
      await plugin.deactivate()
      sessionOrg.ATTENDANCE_SESSION_ORG_ENFORCEMENT_BUILD_COMPLETE = buildComplete
      vi.unstubAllEnvs()
    },
  }
}

export const explicitTargets = {
  scalarMember: { userId: 'member-a' },
  scalarForeign: { userId: foreign },
  scalarMissing: { userId: missing },
  singletonArray: { userIds: ['member-a'] },
  mixedList: { userIds: ['member-a2', '   ', ' member-a ', 'member-a2'] },
  inactiveMembership: { userId: 'inactive-membership' },
  inactiveUser: { userId: 'inactive-user' },
} satisfies Record<string, Target>
