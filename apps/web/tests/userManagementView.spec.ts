/* eslint-disable vue/one-component-per-file -- Tests mount isolated apps with local component stubs. */
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest'
import { createApp, h, nextTick, ref, type App, type Ref } from 'vue'
import { createMemoryHistory, createRouter } from 'vue-router'
import AcceptInviteView from '../src/views/AcceptInviteView.vue'
import UserManagementView from '../src/views/UserManagementView.vue'
import { orgOptionLabelsKey } from '../src/composables/useOrgOptionLabel'
import { useLocale } from '../src/composables/useLocale'
import { notifyAuthPrincipalChange, readAuthSessionSignature } from '../src/composables/authPrincipal'
import { authHeaders, type ApiFetchOptions } from '../src/utils/api'
import { EXPLICIT_SESSION_ORG_KEY } from '../src/utils/explicitSessionOrg'
import * as clipboard from '../src/utils/clipboard'
import { describeCreateUserError } from '../src/utils/createUserValidationCopy'

const userBatchUpdatePath = ['/api/admin', 'users/batch/update'].join('/')
const apiFetchMock = vi.fn()
const readAdminIdentity = vi.hoisted(() => vi.fn())
const authState = vi.hoisted(() => ({ adminId: 'admin-actor' }))
const AUTHORIZATION_PENDING_KEY = 'metasheet.adminAuthorizationOperation.pending.v1'

vi.mock('../src/composables/useAuth', () => ({
  useAuth: () => ({
    hasAdminAccess: () => true,
    getCurrentUser: () => (authState.adminId ? { id: authState.adminId } : null),
    getCurrentUserId: readAdminIdentity,
  }),
}))

const strictMultiOrg = vi.hoisted(() => ({ on: false }))
vi.mock('../src/stores/featureFlags', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/stores/featureFlags')>()
  const useFeatureFlags = () => {
    const flags = actual.useFeatureFlags()
    return { ...flags, hasFeature: (key: Parameters<typeof flags.hasFeature>[0]) => (key === 'multiOrgStrict' ? strictMultiOrg.on : flags.hasFeature(key)) }
  }
  return { ...actual, useFeatureFlags }
})

vi.mock('../src/utils/api', async (importOriginal) => ({
  ...await importOriginal<typeof import('../src/utils/api')>(),
  apiFetch: (...args: unknown[]) => apiFetchMock(...args),
}))

beforeEach(() => {
  // The view binds invitation reads and confirmations to the signed-in test administrator.
  localStorage.setItem('auth_token', 'test-admin-session')
})

async function flushUi(cycles = 8): Promise<void> {
  for (let index = 0; index < cycles; index += 1) {
    await Promise.resolve()
    await nextTick()
  }
}

async function waitForCondition(predicate: () => boolean, attempts = 40): Promise<void> {
  for (let index = 0; index < attempts; index += 1) {
    await flushUi(2)
    if (predicate()) return
    await new Promise((resolve) => setTimeout(resolve, 0))
  }
  throw new Error('Condition not reached in time')
}

async function settleRendered(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 0))
  await nextTick()
}

function clearAuthorizationRecovery(): void {
  sessionStorage.removeItem(AUTHORIZATION_PENDING_KEY)
}

function authorizationImpact(admissionChanges: unknown[] = []) {
  const impactAdmissions = admissionChanges.flatMap((change) => {
    if (!change || typeof change !== 'object') return []
    const row = change as Record<string, unknown>
    if (typeof row.namespace !== 'string' || row.namespace.trim().length === 0) return []
    if (typeof row.after === 'boolean' && (row.cause === 'explicit' || row.cause === 'role_revoke')) {
      return [{
        namespace: row.namespace,
        before: row.before === null || typeof row.before === 'boolean' ? row.before : null,
        after: row.after,
        cause: row.cause,
      }]
    }
    if (typeof row.enabled !== 'boolean') return []
    return [{
      namespace: row.namespace,
      before: null,
      after: row.enabled,
      cause: 'explicit' as const,
    }]
  })
  return {
    sourceChanges: [],
    admissionChanges: impactAdmissions,
    scopeCleanup: [],
    effectiveBefore: [],
    effectiveAfter: [],
    retainedOtherGrants: [],
    warnings: [],
  }
}

function readAuthorizationBody(init?: RequestInit): Record<string, unknown> {
  if (typeof init?.body !== 'string' || init.body.length === 0) return {}
  return JSON.parse(init.body) as Record<string, unknown>
}

function authorizationPreviewResponse(init?: RequestInit) {
  const parsed = readAuthorizationBody(init)
  const admissionChanges = Array.isArray(parsed.admissionChanges) ? parsed.admissionChanges : []
  return createJsonResponse({
    expectedVersion: 'member-version-1',
    impact: authorizationImpact(admissionChanges),
  })
}

function applyCommittedAdmission(state: UserFixture[], parsed: Record<string, unknown>): void {
  const action = parsed.action
  if (!action || typeof action !== 'object' || (action as { kind?: unknown }).kind !== 'admission.set') return
  const targetUserId = typeof parsed.targetUserId === 'string' ? parsed.targetUserId : ''
  const user = state.find((item) => item.id === targetUserId)
  if (!user || !Array.isArray(parsed.admissionChanges)) return
  for (const change of parsed.admissionChanges) {
    if (!change || typeof change !== 'object') continue
    const namespace = typeof (change as { namespace?: unknown }).namespace === 'string'
      ? (change as { namespace: string }).namespace
      : ''
    if (!namespace) continue
    const enabled = (change as { enabled?: unknown }).enabled === true
    const existing = user.namespaceAdmissions.find((item) => item.namespace === namespace)
    if (existing) {
      existing.enabled = enabled
      existing.effective = enabled && existing.hasRole
      existing.updatedAt = '2026-04-10T00:00:00.000Z'
    } else {
      user.namespaceAdmissions = [
        ...user.namespaceAdmissions,
        { namespace, enabled, effective: enabled, hasRole: true, updatedAt: '2026-04-10T00:00:00.000Z' },
      ]
    }
  }
}

function authorizationCommitResponse(init?: RequestInit, state?: UserFixture[]) {
  const parsed = readAuthorizationBody(init)
  if (state) applyCommittedAdmission(state, parsed)
  const clientOperationId = typeof parsed.clientOperationId === 'string'
    ? parsed.clientOperationId
    : '11111111-1111-4111-8111-111111111111'
  return createJsonResponse({
    status: 'committed',
    clientOperationId,
    receipt: {
      targetUserId: parsed.targetUserId,
      action: parsed.action,
      impact: authorizationImpact(Array.isArray(parsed.admissionChanges) ? parsed.admissionChanges : []),
      resultVersion: 'member-version-2',
    },
  })
}

function createJsonResponse(payload: unknown, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => payload,
  }
}

function oneShotJsonResponse(payload: unknown, status = 200) {
  let used = false
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => {
      if (used) throw new Error('body already read')
      used = true
      return payload
    },
  }
}

function realJsonResponse(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { 'Content-Type': 'application/json' },
  })
}

function findButtonByText(container: HTMLElement, text: string): HTMLButtonElement {
  const button = Array.from(container.querySelectorAll('button')).find((candidate) => candidate.textContent?.includes(text))
  if (!(button instanceof HTMLButtonElement)) {
    throw new Error(`Button not found: ${text}`)
  }
  return button
}

function findUserRow(container: HTMLElement, keyword: string): HTMLElement {
  const row = Array.from(container.querySelectorAll('.user-admin__user')).find((candidate) => candidate.textContent?.includes(keyword))
  if (!(row instanceof HTMLElement)) {
    throw new Error(`User row not found: ${keyword}`)
  }
  return row
}

async function openListedUser(container: HTMLElement, name: string): Promise<void> {
  const button = findUserRow(container, name).querySelector('button.user-admin__user-body')
  if (!(button instanceof HTMLButtonElement)) throw new Error(`User button missing: ${name}`)
  button.click()
  await waitForCondition(() => container.querySelector('[data-testid="selected-user-heading"]')?.textContent?.includes(name) ?? false)
}

async function confirmAdminAuthorization(container: HTMLElement, phrase?: string): Promise<void> {
  await waitForCondition(() => Boolean(container.querySelector('[data-testid="admin-authorization-confirm"]')))
  if (phrase) {
    const input = container.querySelector('[data-testid="admin-authorization-phrase"]')
    if (!(input instanceof HTMLInputElement)) throw new Error('authorization phrase input missing')
    input.value = phrase
    input.dispatchEvent(new Event('input', { bubbles: true }))
    await flushUi()
  }
  await waitForCondition(() => {
    const button = container.querySelector('[data-testid="admin-authorization-confirm"]')
    return button instanceof HTMLButtonElement && !button.disabled
  })
  const confirm = container.querySelector('[data-testid="admin-authorization-confirm"]')
  if (!(confirm instanceof HTMLButtonElement)) throw new Error('authorization confirm missing')
  confirm.click()
}

function findNamespaceSelect(container: HTMLElement): HTMLSelectElement {
  const select = container.querySelector('select[aria-label="插件命名空间"]')
  if (!(select instanceof HTMLSelectElement)) {
    throw new Error('Namespace select not found')
  }
  return select
}

async function setSearchValue(container: HTMLElement, value: string): Promise<void> {
  const input = container.querySelector('input[type="search"]')
  if (!(input instanceof HTMLInputElement)) {
    throw new Error('Search input not found')
  }
  input.value = value
  input.dispatchEvent(new Event('input', { bubbles: true }))
  await flushUi()
}

async function setSelectValue(select: HTMLSelectElement, value: string): Promise<void> {
  select.value = value
  select.dispatchEvent(new Event('change', { bubbles: true }))
  await flushUi()
}

function registerRouterLink(app: App<Element>, withHref = false): void {
  app.component('RouterLink', {
    props: { to: { type: [String, Object], default: '' } },
    computed: {
      resolvedHref(): string {
        return typeof this.to === 'string' ? this.to : String(this.to || '')
      },
    },
    template: withHref ? '<a :href="resolvedHref"><slot /></a>' : '<a><slot /></a>',
  })
}

type UserFixture = {
  id: string
  email: string | null
  username?: string | null
  name: string
  mobile: string | null
  employeeNo?: string | null
  department?: string | null
  position?: string | null
  hireDate?: string | null
  role: string
  roleIds?: string[]
  is_active: boolean
  grantEnabled: boolean
  dingtalkGrantUpdatedAt?: string | null
  dingtalkGrantUpdatedBy?: string | null
  directoryLinked: boolean
  dingtalkIdentityExists?: boolean
  hasOpenId: boolean
  hasUnionId: boolean
  dingtalkCorpId?: string | null
  lastDirectorySyncAt?: string | null
  namespaceAdmissions: Array<{
    namespace: string
    enabled: boolean
    effective: boolean
    hasRole: boolean
    updatedAt: string
  }>
}

function createApiState(): UserFixture[] {
  return [
    {
      id: 'user-1',
      email: 'alpha@example.com',
      username: 'alpha',
      name: 'Alpha',
      mobile: null,
      role: 'user',
      is_active: true,
      grantEnabled: true,
      dingtalkGrantUpdatedAt: '2026-04-09T00:00:00.000Z',
      dingtalkGrantUpdatedBy: 'Admin One',
      directoryLinked: true,
      dingtalkIdentityExists: true,
      hasOpenId: true,
      hasUnionId: true,
      dingtalkCorpId: 'dingcorp',
      lastDirectorySyncAt: '2026-04-09T00:00:00.000Z',
      namespaceAdmissions: [
        {
          namespace: 'crm',
          enabled: false,
          effective: false,
          hasRole: true,
          updatedAt: '2026-04-09T00:00:00.000Z',
        },
      ],
    },
    {
      id: 'user-2',
      email: 'bravo@example.com',
      username: 'bravo',
      name: 'Bravo',
      mobile: null,
      employeeNo: 'E-2002',
      department: 'Production',
      position: 'Assembler',
      hireDate: '2026-05-01',
      role: 'user',
      is_active: true,
      grantEnabled: false,
      dingtalkGrantUpdatedAt: '2026-04-09T00:00:00.000Z',
      dingtalkGrantUpdatedBy: 'Admin One',
      directoryLinked: false,
      dingtalkIdentityExists: true,
      hasOpenId: true,
      hasUnionId: true,
      dingtalkCorpId: 'dingcorp',
      lastDirectorySyncAt: null,
      namespaceAdmissions: [
        {
          namespace: 'crm',
          enabled: false,
          effective: false,
          hasRole: true,
          updatedAt: '2026-04-09T00:00:00.000Z',
        },
      ],
    },
    {
      id: 'user-3',
      email: 'charlie@example.com',
      username: 'charlie',
      name: 'Charlie',
      mobile: null,
      role: 'user',
      is_active: false,
      grantEnabled: true,
      dingtalkGrantUpdatedAt: '2026-04-09T00:00:00.000Z',
      dingtalkGrantUpdatedBy: 'Admin One',
      directoryLinked: false,
      dingtalkIdentityExists: true,
      hasOpenId: true,
      hasUnionId: true,
      dingtalkCorpId: 'dingcorp',
      lastDirectorySyncAt: null,
      namespaceAdmissions: [
        {
          namespace: 'crm',
          enabled: false,
          effective: false,
          hasRole: true,
          updatedAt: '2026-04-09T00:00:00.000Z',
        },
      ],
    },
    {
      id: 'user-4',
      email: 'delta@example.com',
      username: 'delta',
      name: 'Delta',
      mobile: '13800000004',
      role: 'admin',
      is_active: true,
      grantEnabled: false,
      dingtalkGrantUpdatedAt: '2026-04-09T00:00:00.000Z',
      dingtalkGrantUpdatedBy: 'Admin One',
      directoryLinked: false,
      dingtalkIdentityExists: true,
      hasOpenId: true,
      hasUnionId: true,
      dingtalkCorpId: 'dingcorp',
      lastDirectorySyncAt: null,
      namespaceAdmissions: [
        {
          namespace: 'crm',
          enabled: false,
          effective: false,
          hasRole: true,
          updatedAt: '2026-04-09T00:00:00.000Z',
        },
      ],
    },
  ]
}

interface ApiImplementationOptions {
  /** Limit the default user list to the first N rows so deep-link pinning can be exercised. */
  paginatedPageSize?: number
  /** W1-6: org ids GET /api/auth/session-orgs returns, or 'fail' for a 503. Default: one org. */
  sessionOrgs?: string[] | 'fail'
  /** W1-6: the currentOrgId GET /api/auth/session-orgs reports (the token's org). Default: null. */
  sessionCurrentOrgId?: string | null
  /** W1-6 ⑥: the `orgId` the attendance group list reports for its group. Default: no `orgId` field. */
  attendanceGroupOrgId?: string
  /** W1-6 ⑥: the `orgId` the shift list reports for its shift. Default: no `orgId` field. */
  attendanceShiftOrgId?: string
}

function createApiImplementation(
  callLog: string[],
  state = createApiState(),
  options: ApiImplementationOptions = {},
) {
  return async (input: unknown, init?: RequestInit) => {
    const rawUrl = String(input)
    callLog.push(rawUrl)
    const url = new URL(rawUrl, 'http://localhost')
    const pathname = url.pathname
    const query = url.searchParams.get('q')?.trim().toLowerCase() || ''
    const filteredUsers = query
      ? state.filter((user) => [
        user.name,
        user.email || '',
        user.username || '',
        user.id,
        user.role,
        user.mobile || '',
        user.employeeNo || '',
        user.department || '',
      ].some((field) => field.toLowerCase().includes(query)))
      : state

    const findUserById = (userId: string) => state.find((user) => user.id === userId) || state[0]

    const buildUserPayload = (user: UserFixture) => ({
      id: user.id,
      email: user.email,
      username: user.username ?? null,
      name: user.name,
      mobile: user.mobile,
      employeeNo: user.employeeNo ?? null,
      department: user.department ?? null,
      position: user.position ?? null,
      hireDate: user.hireDate ?? null,
      role: user.role,
      roleIds: user.roleIds ?? [],
      is_active: user.is_active,
      is_admin: user.role === 'admin',
      last_login_at: '2026-04-09T00:00:00.000Z',
      created_at: '2026-04-09T00:00:00.000Z',
      platformAdminEnabled: user.role === 'admin',
      attendanceAdminEnabled: false,
      dingtalkLoginEnabled: user.grantEnabled,
      dingtalkGrantUpdatedAt: user.dingtalkGrantUpdatedAt ?? '2026-04-09T00:00:00.000Z',
      dingtalkGrantUpdatedBy: user.dingtalkGrantUpdatedBy ?? 'Admin One',
      directoryLinked: user.directoryLinked,
      dingtalkIdentityExists: user.dingtalkIdentityExists !== false,
      dingtalkHasUnionId: user.hasUnionId,
      dingtalkHasOpenId: user.hasOpenId,
      dingtalkOpenIdMissing: (user.dingtalkIdentityExists !== false) && Boolean((user.dingtalkCorpId ?? 'dingcorp')) && !user.hasOpenId,
      dingtalkCorpId: user.dingtalkCorpId ?? 'dingcorp',
      lastDirectorySyncAt: user.lastDirectorySyncAt ?? null,
      businessRoleCount: 1,
    })

    const buildDingTalkAccessPayload = (user: UserFixture) => ({
      provider: 'dingtalk',
      userId: user.id,
      requireGrant: true,
      autoLinkEmail: false,
      autoProvision: false,
      server: {
        configured: true,
        available: true,
        corpId: 'dingcorp',
        allowedCorpIds: ['dingcorp', 'dingcorp-2'],
        requireGrant: true,
        autoLinkEmail: false,
        autoProvision: false,
        unavailableReason: null,
      },
      workNotification: {
        configured: true,
        available: true,
        unavailableReason: null,
        requirements: {
          appKey: {
            configured: true,
            selectedKey: 'DINGTALK_APP_KEY',
          },
          appSecret: {
            configured: true,
            selectedKey: 'DINGTALK_APP_SECRET',
          },
          agentId: {
            configured: true,
            selectedKey: 'DINGTALK_AGENT_ID',
          },
          baseUrl: {
            configured: false,
            selectedKey: null,
          },
        },
      },
      directory: {
        linked: user.directoryLinked,
        linkedCount: user.directoryLinked ? 1 : 0,
      },
      grant: {
        exists: true,
        enabled: user.grantEnabled,
        grantedBy: 'admin-1',
        createdAt: '2026-04-09T00:00:00.000Z',
        updatedAt: '2026-04-09T00:00:00.000Z',
      },
      identity: {
        exists: true,
        corpId: 'dingcorp',
        unionId: user.hasUnionId ? `${user.id}-union` : null,
        openId: user.hasOpenId ? `${user.id}-open` : null,
        hasUnionId: user.hasUnionId,
        hasOpenId: user.hasOpenId,
        lastLoginAt: '2026-04-09T00:00:00.000Z',
        createdAt: '2026-04-09T00:00:00.000Z',
        updatedAt: '2026-04-09T00:00:00.000Z',
      },
    })

    const buildMemberAdmissionPayload = (user: UserFixture) => ({
      userId: user.id,
      accountEnabled: user.is_active,
      platformAdminEnabled: user.role === 'admin',
      attendanceAdminEnabled: false,
      businessRoleIds: ['crm_admin'],
      directoryMemberships: user.directoryLinked
        ? [
            {
              integrationId: 'ding-1',
              integrationName: '钉钉组织',
              provider: 'dingtalk',
              corpId: 'dingcorp',
              directoryAccountId: `${user.id}-directory`,
              externalUserId: `${user.id}-external`,
              name: user.name,
              email: user.email,
              mobile: null,
              accountEnabled: true,
              accountUpdatedAt: '2026-04-09T00:00:00.000Z',
              linkStatus: 'linked',
              matchStrategy: 'manual',
              reviewedBy: 'admin-1',
              reviewNote: null,
              linkUpdatedAt: '2026-04-09T00:00:00.000Z',
              departmentPaths: ['总部', '产品'],
            },
          ]
        : [],
      dingtalk: buildDingTalkAccessPayload(user),
      namespaceAdmissions: user.namespaceAdmissions,
    })

    if (pathname === '/api/admin/roles') {
      return createJsonResponse({
        ok: true,
        data: {
          items: [
            {
              id: 'crm_admin',
              name: 'CRM 管理员',
              memberCount: 1,
              permissions: ['crm:admin'],
            },
            {
              id: 'finance_admin',
              name: '财务管理员',
              memberCount: 1,
              permissions: ['finance:admin'],
            },
          ],
        },
      })
    }

    if (pathname === '/api/admin/access-presets') {
      return createJsonResponse({
        ok: true,
        data: { items: [] },
        capabilities: { explicitNamespaceAdmission: true },
      })
    }

    if (pathname === '/api/auth/session-orgs') {
      if (options.sessionOrgs === 'fail') {
        return createJsonResponse({ success: false, error: 'Organization list unavailable', code: 'SESSION_ORGS_UNAVAILABLE' }, 503)
      }
      return createJsonResponse({
        success: true,
        data: { orgs: options.sessionOrgs ?? ['org-alpha'], currentOrgId: options.sessionCurrentOrgId ?? null },
      })
    }

    if (pathname === '/api/attendance/groups') {
      return createJsonResponse({
        ok: true,
        data: {
          items: [
            {
              id: '11111111-1111-4111-8111-111111111111',
              name: '总装一组',
              code: 'ASM-1',
              ...(options.attendanceGroupOrgId !== undefined ? { orgId: options.attendanceGroupOrgId } : {}),
            },
          ],
        },
      })
    }

    if (pathname === '/api/attendance/shifts') {
      return createJsonResponse({
        ok: true,
        data: {
          items: [
            {
              id: '22222222-2222-4222-8222-222222222222',
              name: '早班',
              workStartTime: '09:00',
              workEndTime: '18:00',
              ...(options.attendanceShiftOrgId !== undefined ? { orgId: options.attendanceShiftOrgId } : {}),
            },
          ],
        },
      })
    }

    if (pathname === '/api/admin/users' && (init?.method || 'GET').toUpperCase() === 'POST') {
      const rawBody = typeof init?.body === 'string' ? init.body : ''
      const parsed = rawBody ? JSON.parse(rawBody) as {
        name?: unknown
        email?: unknown
        username?: unknown
        mobile?: unknown
        employeeNo?: unknown
        department?: unknown
        position?: unknown
        hireDate?: unknown
      } : {}
      const newUser: UserFixture = {
        id: 'user-created',
        email: typeof parsed.email === 'string' && parsed.email.trim().length > 0 ? parsed.email.trim() : null,
        username: typeof parsed.username === 'string' && parsed.username.trim().length > 0 ? parsed.username.trim() : null,
        name: typeof parsed.name === 'string' && parsed.name.trim().length > 0 ? parsed.name.trim() : '新用户',
        mobile: typeof parsed.mobile === 'string' && parsed.mobile.trim().length > 0 ? parsed.mobile.trim() : null,
        employeeNo: typeof parsed.employeeNo === 'string' && parsed.employeeNo.trim().length > 0 ? parsed.employeeNo.trim() : null,
        department: typeof parsed.department === 'string' && parsed.department.trim().length > 0 ? parsed.department.trim() : null,
        position: typeof parsed.position === 'string' && parsed.position.trim().length > 0 ? parsed.position.trim() : null,
        hireDate: typeof parsed.hireDate === 'string' && parsed.hireDate.trim().length > 0 ? parsed.hireDate.trim() : null,
        role: 'user',
        is_active: true,
        grantEnabled: false,
        directoryLinked: false,
        namespaceAdmissions: [],
      }
      state.unshift(newUser)
      return createJsonResponse({
        ok: true,
        data: {
          user: buildUserPayload(newUser),
          roles: [],
          permissions: [],
          isAdmin: false,
          temporaryPassword: 'Temp#123456',
          onboarding: {
            accountLabel: newUser.username || newUser.mobile || newUser.id,
            acceptInviteUrl: '',
            inviteMessage: `账号：${newUser.username || newUser.mobile || newUser.id}`,
          },
        },
      })
    }

    if (pathname === '/api/admin/users') {
      const pinUserId = url.searchParams.get('userId')?.trim() || ''
      const role = url.searchParams.get('role')?.trim() || ''
      const accountStatus = url.searchParams.get('accountStatus')?.trim() || ''
      const listFilter = url.searchParams.get('listFilter')?.trim() || ''
      const sort = url.searchParams.get('sort')?.trim() || ''
      const direction = url.searchParams.get('dir') === 'desc' ? -1 : 1
      const requestedPage = Math.max(1, Number(url.searchParams.get('page') || '1') || 1)
      const requestedPageSize = Number(url.searchParams.get('pageSize') || '')
      const openIdMissing = (user: UserFixture) => (
        user.dingtalkIdentityExists !== false
        && Boolean(user.dingtalkCorpId ?? 'dingcorp')
        && !user.hasOpenId
      )
      let listed = filteredUsers.filter((user) => {
        if (role && user.role !== role) return false
        if (accountStatus === 'active' && !user.is_active) return false
        if (accountStatus === 'inactive' && user.is_active) return false
        if (listFilter === 'account-disabled' && user.is_active) return false
        if (listFilter === 'dingtalk-disabled' && user.grantEnabled !== false) return false
        if (listFilter === 'directory-unlinked' && user.directoryLinked === true) return false
        if (listFilter === 'dingtalk-openid-missing' && !openIdMissing(user)) return false
        if (listFilter === 'platform-admin' && user.role !== 'admin') return false
        return true
      })
      if (sort === 'name' || sort === 'role' || sort === 'status') {
        const valueOf = (user: UserFixture) => {
          if (sort === 'name') return user.name
          if (sort === 'role') return user.role
          return user.is_active ? '0' : '1'
        }
        listed = [...listed].sort((left, right) => valueOf(left).localeCompare(valueOf(right), 'zh') * direction)
      }
      const pageSize = typeof options.paginatedPageSize === 'number'
        ? Math.max(options.paginatedPageSize, 0)
        : (Number.isFinite(requestedPageSize) && requestedPageSize > 0 ? requestedPageSize : listed.length)
      const start = (requestedPage - 1) * pageSize
      const visible = listed.slice(start, start + pageSize)
      const items = visible.map((user) => buildUserPayload(user))
      if (pinUserId && !items.some((item) => item.id === pinUserId)) {
        const pinned = state.find((user) => user.id === pinUserId)
        if (pinned) {
          items.unshift(buildUserPayload(pinned))
          if (items.length > pageSize) items.length = pageSize
        }
      }
      const roleOptions = [...new Set(filteredUsers.map((user) => user.role).filter(Boolean))]
        .sort((left, right) => left.localeCompare(right, 'zh'))
      return createJsonResponse({
        ok: true,
        data: {
          items,
          page: requestedPage,
          pageSize,
          total: listed.length,
          roleOptions,
          pinUserId,
          pinUserIncluded: pinUserId ? items.some((item) => item.id === pinUserId) : null,
        },
      })
    }

    if (pathname === '/api/admin/users/batch/disable') {
      const rawBody = typeof init?.body === 'string' ? init.body : ''
      const parsed = rawBody ? JSON.parse(rawBody) as { userIds?: unknown[] } : {}
      const count = Array.isArray(parsed.userIds) ? parsed.userIds.length : 0
      return createJsonResponse({
        ok: true,
        data: { successCount: count, failureCount: 0, results: [] },
      })
    }

    if (pathname === '/api/admin/users/batch/create' || pathname === '/api/admin/users/batch/update') {
      const rawBody = typeof init?.body === 'string' ? init.body : ''
      const parsed = rawBody ? JSON.parse(rawBody) as { items?: unknown[]; dryRun?: boolean } : {}
      const count = Array.isArray(parsed.items) ? parsed.items.length : 0
      return oneShotJsonResponse({
        ok: true,
        data: {
          successCount: count,
          failureCount: 0,
          dryRun: parsed.dryRun === true,
          results: Array.from({ length: count }, (_item, index) => ({ index, ok: true, code: null, message: 'ok' })),
        },
      })
    }

    if (pathname === '/api/admin/users/dingtalk-grants/bulk') {
      const rawBody = typeof init?.body === 'string' ? init.body : ''
      const parsed = rawBody ? JSON.parse(rawBody) as { userIds?: unknown; enabled?: unknown } : {}
      const userIds = Array.isArray(parsed.userIds) ? parsed.userIds.map((value) => String(value)) : []
      const enabled = parsed.enabled === true
      for (const user of state) {
        if (userIds.includes(user.id)) {
          user.grantEnabled = enabled
          user.dingtalkGrantUpdatedAt = '2026-04-10T00:00:00.000Z'
          user.dingtalkGrantUpdatedBy = 'Admin One'
        }
      }
      return createJsonResponse({
        ok: true,
        data: {
          userIds,
          enabled,
        },
      })
    }

    const dingtalkGrantMatch = pathname.match(/^\/api\/admin\/users\/([^/]+)\/dingtalk-grant$/)
    if (dingtalkGrantMatch) {
      const user = findUserById(decodeURIComponent(dingtalkGrantMatch[1]))
      const rawBody = typeof init?.body === 'string' ? init.body : ''
      const parsed = rawBody ? JSON.parse(rawBody) as { enabled?: unknown } : {}
      user.grantEnabled = parsed.enabled === true
      return createJsonResponse({
        ok: true,
        data: buildDingTalkAccessPayload(user),
      })
    }

    const namespaceBulkMatch = pathname.match(/^\/api\/admin\/users\/namespaces\/([^/]+)\/admission\/bulk$/)
    if (namespaceBulkMatch) {
      const namespace = decodeURIComponent(namespaceBulkMatch[1])
      const rawBody = typeof init?.body === 'string' ? init.body : ''
      const parsed = rawBody ? JSON.parse(rawBody) as { userIds?: unknown; enabled?: unknown } : {}
      const userIds = Array.isArray(parsed.userIds) ? parsed.userIds.map((value) => String(value)) : []
      const enabled = parsed.enabled === true
      for (const user of state) {
        if (!userIds.includes(user.id)) continue
        const existing = user.namespaceAdmissions.find((item) => item.namespace === namespace)
        if (existing) {
          existing.enabled = enabled
          existing.effective = enabled && existing.hasRole
          existing.updatedAt = '2026-04-10T00:00:00.000Z'
        } else {
          user.namespaceAdmissions = [
            ...user.namespaceAdmissions,
            {
              namespace,
              enabled,
              effective: enabled,
              hasRole: true,
              updatedAt: '2026-04-10T00:00:00.000Z',
            },
          ]
        }
      }
      return createJsonResponse({
        ok: true,
        data: {
          namespace,
          userIds,
          enabled,
        },
      })
    }

    const accessMatch = pathname.match(/^\/api\/admin\/users\/([^/]+)\/access$/)
    if (accessMatch) {
      const user = findUserById(decodeURIComponent(accessMatch[1]))
      return createJsonResponse({
        ok: true,
        data: {
          user: buildUserPayload(user),
          roles: ['crm_admin'],
          permissions: ['crm:admin'],
          isAdmin: user.role === 'admin',
        },
      })
    }

    const profileMatch = pathname.match(/^\/api\/admin\/users\/([^/]+)\/profile$/)
    if (profileMatch) {
      const user = findUserById(decodeURIComponent(profileMatch[1]))
      const rawBody = typeof init?.body === 'string' ? init.body : ''
      const parsed = rawBody ? JSON.parse(rawBody) as {
        name?: unknown
        mobile?: unknown
        employeeNo?: unknown
        department?: unknown
        position?: unknown
        hireDate?: unknown
      } : {}
      if (typeof parsed.name === 'string') user.name = parsed.name
      if (typeof parsed.mobile === 'string') user.mobile = parsed.mobile.trim() || null
      if (typeof parsed.employeeNo === 'string') user.employeeNo = parsed.employeeNo.trim() || null
      if (typeof parsed.department === 'string') user.department = parsed.department.trim() || null
      if (typeof parsed.position === 'string') user.position = parsed.position.trim() || null
      if (typeof parsed.hireDate === 'string') user.hireDate = parsed.hireDate.trim() || null
      return createJsonResponse({
        ok: true,
        data: {
          user: buildUserPayload(user),
          roles: ['crm_admin'],
          permissions: ['crm:admin'],
          isAdmin: user.role === 'admin',
        },
      })
    }

    if (pathname === '/api/admin/invites') {
      return createJsonResponse({
        ok: true,
        data: { items: [] },
      })
    }

    const sessionsMatch = pathname.match(/^\/api\/admin\/users\/([^/]+)\/sessions$/)
    if (sessionsMatch) {
      return createJsonResponse({
        ok: true,
        data: { items: [] },
      })
    }

    const dingtalkAccessMatch = pathname.match(/^\/api\/admin\/users\/([^/]+)\/dingtalk-access$/)
    if (dingtalkAccessMatch) {
      const user = findUserById(decodeURIComponent(dingtalkAccessMatch[1]))
      return createJsonResponse({
        ok: true,
        data: buildDingTalkAccessPayload(user),
      })
    }

    const memberAdmissionMatch = pathname.match(/^\/api\/admin\/users\/([^/]+)\/member-admission$/)
    if (memberAdmissionMatch) {
      const user = findUserById(decodeURIComponent(memberAdmissionMatch[1]))
      return createJsonResponse({
        ok: true,
        data: buildMemberAdmissionPayload(user),
      })
    }

    const namespaceAdmissionMatch = pathname.match(/^\/api\/admin\/users\/([^/]+)\/namespaces\/([^/]+)\/admission$/)
    if (namespaceAdmissionMatch && (init?.method || 'GET').toUpperCase() === 'PATCH') {
      const user = findUserById(decodeURIComponent(namespaceAdmissionMatch[1]))
      const namespace = decodeURIComponent(namespaceAdmissionMatch[2])
      const rawBody = typeof init?.body === 'string' ? init.body : ''
      const parsed = rawBody ? JSON.parse(rawBody) as { enabled?: unknown } : {}
      const enabled = parsed.enabled === true
      const existing = user.namespaceAdmissions.find((item) => item.namespace === namespace)
      if (existing) {
        existing.enabled = enabled
        existing.effective = enabled && existing.hasRole
        existing.updatedAt = '2026-04-10T00:00:00.000Z'
      } else {
        user.namespaceAdmissions = [
          ...user.namespaceAdmissions,
          {
            namespace,
            enabled,
            effective: enabled,
            hasRole: true,
            updatedAt: '2026-04-10T00:00:00.000Z',
          },
        ]
      }
      return createJsonResponse({
        ok: true,
        data: {
          namespaceAdmissions: user.namespaceAdmissions.map((item) => ({ ...item })),
        },
      })
    }

    if (pathname === '/api/admin/users/recycle' && (init?.method || 'GET').toUpperCase() !== 'POST') {
      return createJsonResponse({
        ok: true,
        data: {
          total: 1,
          retentionDays: 30,
          items: [{
            id: 'user-gone',
            email: 'gone@example.com',
            name: '已删除同事',
            department: '装配',
            deletedAt: '2026-10-01T00:00:00.000Z',
            deletedBy: 'admin-1',
            purgeAfter: '2026-10-31T00:00:00.000Z',
          }],
        },
      })
    }

    if (pathname === '/api/admin/users/recycle/restore') {
      return createJsonResponse({
        ok: true,
        data: { successCount: 1, failureCount: 0, results: [{ ok: true, userId: 'user-gone', message: '已恢复' }] },
      })
    }

    const authorizationMethod = (init?.method || 'GET').toUpperCase()
    if (pathname === '/api/admin/authorization-operations/preview' && authorizationMethod === 'POST') {
      return authorizationPreviewResponse(init)
    }
    if (pathname === '/api/admin/authorization-operations' && authorizationMethod === 'POST') {
      return authorizationCommitResponse(init, state)
    }

    throw new Error(`Unhandled apiFetch call: ${rawUrl}`)
  }
}

describe('AcceptInviteView', () => {
  it('replaces the form with the sign-in link only when the password was set', async () => {
    const loginUrl = '/login?redirect=%2Fattendance'
    const error = 'Invite accepted but automatic login failed'
    const fetch = vi.fn()
      .mockResolvedValueOnce(Response.json({
        success: true,
        data: { user: { email: 'invitee@example.test' }, onboarding: { loginUrl, checklist: [] } },
      }))
      .mockResolvedValueOnce(Response.json({ success: false, error: 'Internal server error' }, { status: 500 }))
      .mockResolvedValueOnce(Response.json({ success: false, error, code: 'INVITE_ACCEPTED_LOGIN_REQUIRED' }, { status: 500 }))
    vi.stubGlobal('fetch', fetch)
    onTestFinished(() => vi.unstubAllGlobals())
    const router = createRouter({
      history: createMemoryHistory(),
      routes: [{ path: '/accept-invite', component: AcceptInviteView }],
    })
    await router.push('/accept-invite?token=invite-token')
    const page = document.createElement('div')
    const app = createApp(AcceptInviteView).use(router)
    app.mount(page)
    onTestFinished(() => app.unmount())
    await flushUi()

    for (const field of page.querySelectorAll<HTMLInputElement>('input[type="password"]')) {
      field.value = 'WelcomePass9A'
      field.dispatchEvent(new Event('input', { bubbles: true }))
    }
    const submit = () => page.querySelector('form')!.dispatchEvent(new Event('submit', { cancelable: true }))
    submit()
    await flushUi()
    expect(page.textContent, 'it may have failed after the password was stored').toContain('请先用新密码登录试试')
    expect(page.textContent).not.toContain('Internal server error')
    submit()
    await flushUi()

    expect(fetch).toHaveBeenLastCalledWith(expect.stringContaining('/api/auth/invite/accept'), expect.objectContaining({ method: 'POST' }))
    expect(page.textContent).toContain('密码已设置')
    expect(page.textContent).toContain('新密码登录')
    expect(page.textContent).not.toContain(error)
    expect(page.querySelector('form')).toBeNull()
    expect(page.querySelector('a')?.getAttribute('href')).toBe(loginUrl)
  })
})

describe('UserManagementView', () => {
  let app: App<Element> | null = null
  let container: HTMLDivElement | null = null
  let callLog: string[] = []
  const OriginalBlob = Blob
  const originalCreateObjectURL = URL.createObjectURL
  const originalRevokeObjectURL = URL.revokeObjectURL
  let createObjectURLMock: ReturnType<typeof vi.fn>
  let revokeObjectURLMock: ReturnType<typeof vi.fn>
  let clickedAnchors: Array<{ href: string; download: string }> = []
  let createdBlobParts: string[] = []

  beforeEach(() => {
    clearAuthorizationRecovery()
    authState.adminId = 'admin-actor'
    readAdminIdentity.mockReset().mockImplementation(async () => authState.adminId || null)
    apiFetchMock.mockReset()
    callLog = []
    apiFetchMock.mockImplementation(createApiImplementation(callLog))
    createObjectURLMock = vi.fn(() => 'blob:user-management-export')
    revokeObjectURLMock = vi.fn()
    clickedAnchors = []
    createdBlobParts = []
    globalThis.Blob = class TestBlob extends OriginalBlob {
      constructor(parts?: BlobPart[], options?: BlobPropertyBag) {
        createdBlobParts = Array.isArray(parts) ? parts.map((part) => String(part)) : []
        super(parts, options)
      }
    } as typeof Blob
    Object.defineProperty(URL, 'createObjectURL', { configurable: true, value: createObjectURLMock })
    Object.defineProperty(URL, 'revokeObjectURL', { configurable: true, value: revokeObjectURLMock })
    const originalClick = HTMLAnchorElement.prototype.click
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function click(this: HTMLAnchorElement) {
      clickedAnchors.push({ href: this.href, download: this.download })
      return originalClick.call(this)
    })
    container = document.createElement('div')
    document.body.appendChild(container)
  })

  afterEach(() => {
    clearAuthorizationRecovery()
    useLocale().setLocale('en')
    if (app) app.unmount()
    if (container) container.remove()
    window.history.replaceState({}, '', '/')
    app = null
    container = null
    vi.restoreAllMocks()
    globalThis.Blob = OriginalBlob
    Object.defineProperty(URL, 'createObjectURL', { configurable: true, value: originalCreateObjectURL })
    Object.defineProperty(URL, 'revokeObjectURL', { configurable: true, value: originalRevokeObjectURL })
  })

  it('distinguishes DingTalk login from plugin usage and can open namespace admission', async () => {
    app = createApp(UserManagementView)
    app.component('RouterLink', {
      props: { to: { type: [String, Object], default: '' } },
      template: '<a><slot /></a>',
    })
    app.mount(container!)
    await flushUi(20)
    await openListedUser(container!, 'Alpha')

    expect(container?.textContent).toContain('钉钉扫码登录')
    expect(container?.textContent).toContain('插件使用')
    expect(container?.textContent).toContain('服务端已启用钉钉登录')
    expect(container?.textContent).toContain('服务端钉钉登录可用')
    expect(container?.textContent).toContain('工作通知已配置')
    expect(container?.textContent).toContain('钉钉工作通知可用')
    expect(container?.textContent).toContain('允许企业：dingcorp、dingcorp-2')
    expect(container?.textContent).toContain('身份 corpId：dingcorp')
    expect(container?.textContent).toContain('Union ID：user-1-union')
    expect(container?.textContent).toContain('Open ID：user-1-open')
    expect(container?.textContent).toContain('最近目录同步：')
    expect(container?.textContent).toContain('已开通钉钉扫码')
    expect(container?.textContent).toContain('插件使用未开通')
    expect(container?.textContent).toContain('当前不可用')

    const namespaceCard = container!.querySelector('.user-admin__role-card--namespace')
    if (!(namespaceCard instanceof HTMLElement)) {
      throw new Error('Namespace card not found')
    }
    const namespaceOpenButton = Array.from(namespaceCard.querySelectorAll('button')).find((candidate) => candidate.textContent?.trim() === '开通插件使用')
    if (!(namespaceOpenButton instanceof HTMLButtonElement)) {
      throw new Error('Namespace open button not found')
    }
    namespaceOpenButton.click()
    await confirmAdminAuthorization(container!)
    await waitForCondition(() => container?.textContent?.includes('已开通 crm 插件使用') ?? false)

    expect(container?.textContent).toContain('已开通 crm 插件使用')
    expect(container?.textContent).toContain('当前实际可用')
  })

  it('can select filtered users and batch update DingTalk grants', async () => {
    app = createApp(UserManagementView)
    app.component('RouterLink', {
      props: { to: { type: [String, Object], default: '' } },
      template: '<a><slot /></a>',
    })
    app.mount(container!)
    await flushUi(20)

    await setSearchValue(container!, 'bravo')
    findButtonByText(container!, '查询').click()
    await waitForCondition(() => callLog.some((url) => url.includes('/api/admin/users?q=bravo')))

    expect(container?.textContent).toContain('已选择 0 / 1 个当前筛选结果')

    findButtonByText(container!, '选择当前筛选结果').click()
    await flushUi()
    expect(container?.textContent).toContain('已选择 1 / 1 个当前筛选结果')

    const bravoRow = findUserRow(container!, 'Bravo')
    const bravoDetailButton = Array.from(bravoRow.querySelectorAll('button')).find((candidate) => candidate.textContent?.includes('Bravo'))
    if (!(bravoDetailButton instanceof HTMLButtonElement)) {
      throw new Error('Bravo detail button not found')
    }
    bravoDetailButton.click()
    await waitForCondition(() => callLog.includes('/api/admin/users/user-2/member-admission'))

    const bravoAccessBefore = callLog.filter((url) => url.includes('/api/admin/users/user-2/dingtalk-access')).length
    const bravoAdmissionBefore = callLog.filter((url) => url.includes('/api/admin/users/user-2/member-admission')).length

    findButtonByText(container!, '批量开通钉钉扫码').click()
    await waitForCondition(() => apiFetchMock.mock.calls.some((args) => String(args[0]) === '/api/admin/users/dingtalk-grants/bulk'))

    const bulkEnableCall = apiFetchMock.mock.calls.find((args) => String(args[0]) === '/api/admin/users/dingtalk-grants/bulk')
    if (!bulkEnableCall) throw new Error('Bulk enable request not found')
    expect(JSON.parse(String((bulkEnableCall[1] as RequestInit | undefined)?.body)) ).toEqual({
      userIds: ['user-2'],
      enabled: true,
    })
    await waitForCondition(() => callLog.filter((url) => url.includes('/api/admin/users/user-2/dingtalk-access')).length > bravoAccessBefore)
    await waitForCondition(() => callLog.filter((url) => url.includes('/api/admin/users/user-2/member-admission')).length > bravoAdmissionBefore)
    await flushUi()
    expect(container?.textContent).toContain('已批量开通 1 个用户的钉钉扫码')
    expect(container?.textContent).toContain('已开通钉钉登录')

    findButtonByText(container!, '清空选择').click()
    await waitForCondition(() => container?.textContent?.includes('已选择 0 / 1 个当前筛选结果') ?? false)
    expect(findButtonByText(container!, '批量关闭钉钉扫码').disabled).toBe(true)

    await setSearchValue(container!, '')
    findButtonByText(container!, '查询').click()
    await waitForCondition(() => callLog.some((url) => {
      if (!url.startsWith('/api/admin/users?')) return false
      const params = new URL(url, 'http://localhost').searchParams
      return params.get('q') === '' && params.get('page') === '1'
    }))

    findButtonByText(container!, '选择当前筛选结果').click()
    await flushUi()
    expect(container?.textContent).toContain('已选择 4 / 4 个当前筛选结果')

    findButtonByText(container!, '批量关闭钉钉扫码').click()
    await waitForCondition(() => apiFetchMock.mock.calls.filter((args) => String(args[0]) === '/api/admin/users/dingtalk-grants/bulk').length >= 2)

    const bulkDisableCalls = apiFetchMock.mock.calls.filter((args) => String(args[0]) === '/api/admin/users/dingtalk-grants/bulk')
    const bulkDisableCall = bulkDisableCalls[bulkDisableCalls.length - 1]
    expect(JSON.parse(String((bulkDisableCall[1] as RequestInit | undefined)?.body)) ).toEqual({
      userIds: ['user-1', 'user-2', 'user-3', 'user-4'],
      enabled: false,
    })
    const bravoAccessBeforeDisable = callLog.filter((url) => url.includes('/api/admin/users/user-2/dingtalk-access')).length
    const bravoAdmissionBeforeDisable = callLog.filter((url) => url.includes('/api/admin/users/user-2/member-admission')).length
    await waitForCondition(() => callLog.filter((url) => url.includes('/api/admin/users/user-2/dingtalk-access')).length > bravoAccessBeforeDisable)
    await waitForCondition(() => callLog.filter((url) => url.includes('/api/admin/users/user-2/member-admission')).length > bravoAdmissionBeforeDisable)
    await flushUi()
    expect(container?.textContent).toContain('已批量关闭 4 个用户的钉钉扫码')
    expect(container?.textContent).toContain('未开通钉钉登录')
  })

  it('warns and disables enabling DingTalk grant when the identity is missing openId', async () => {
    const state = createApiState()
    state[1].hasOpenId = false
    state[1].directoryLinked = true
    state[1].lastDirectorySyncAt = '2026-04-10T00:00:00.000Z'
    app = createApp(UserManagementView)
    registerRouterLink(app, true)
    apiFetchMock.mockImplementation(createApiImplementation(callLog, state))
    app.mount(container!)
    await flushUi(20)

    const bravoRow = findUserRow(container!, 'Bravo')
    const bravoDetailButton = Array.from(bravoRow.querySelectorAll('button')).find((candidate) => candidate.textContent?.includes('Bravo'))
    if (!(bravoDetailButton instanceof HTMLButtonElement)) {
      throw new Error('Bravo detail button not found')
    }
    bravoDetailButton.click()
    await waitForCondition(() => callLog.includes('/api/admin/users/user-2/dingtalk-access'))

    expect(container?.textContent).toContain('当前钉钉身份缺少 openId')
    expect(container?.textContent).toContain('Union ID：user-2-union')
    expect(container?.textContent).toContain('Open ID：未记录')
    expect(container?.textContent).toContain('最近目录同步：')
    expect(container?.textContent).toContain('修复建议：确认账号已激活并已绑定钉钉身份 → 让成员用钉钉扫码登录一次（登录会补齐 openId）→ 刷新本页后再开通钉钉扫码。')
    expect(container?.textContent).not.toContain('重新同步目录')
    const enableButton = findButtonByText(container!, '开通钉钉扫码')
    expect(enableButton.disabled).toBe(true)
    const directoryLink = Array.from(container!.querySelectorAll('a')).find((candidate) => candidate.textContent?.includes('前往目录成员'))
    expect(directoryLink?.getAttribute('href')).toBe('/admin/directory?integrationId=ding-1&accountId=user-2-directory&source=user-management&userId=user-2')
    expect(apiFetchMock.mock.calls.some((args) => String(args[0]) === '/api/admin/users/user-2/dingtalk-grant')).toBe(false)
  })

  it('filters the list to users missing DingTalk openId', async () => {
    const state = createApiState()
    state[1].hasOpenId = false
    state[1].directoryLinked = true
    state[1].lastDirectorySyncAt = '2026-04-10T00:00:00.000Z'
    app = createApp(UserManagementView)
    registerRouterLink(app)
    apiFetchMock.mockImplementation(createApiImplementation(callLog, state))
    app.mount(container!)
    await flushUi(20)

    expect(container?.textContent).toContain('缺 OpenID')
    const filterButton = findButtonByText(container!, '缺 OpenID')
    filterButton.click()
    await flushUi()

    const userRows = Array.from(container!.querySelectorAll('.user-admin__user')).map((row) => row.textContent || '')
    expect(userRows.some((text) => text.includes('Bravo'))).toBe(true)
    expect(userRows.some((text) => text.includes('Alpha'))).toBe(false)
    expect(container?.textContent).toContain('corpId dingcorp')
    expect(container?.textContent).toContain('最近目录同步')
  })

  it('exports the current missing-openid screening list as CSV', async () => {
    const state = createApiState()
    state[1].hasOpenId = false
    state[1].directoryLinked = true
    state[1].lastDirectorySyncAt = '2026-04-10T00:00:00.000Z'
    app = createApp(UserManagementView)
    registerRouterLink(app)
    apiFetchMock.mockImplementation(createApiImplementation(callLog, state))
    app.mount(container!)
    await flushUi(20)

    const exportButton = findButtonByText(container!, '导出缺 OpenID 清单')
    expect(exportButton.disabled).toBe(false)
    exportButton.click()
    await flushUi()

    expect(createObjectURLMock).toHaveBeenCalledTimes(1)
    const exportedBlob = createObjectURLMock.mock.calls[0]?.[0] as Blob
    expect(exportedBlob).toBeInstanceOf(Blob)
    const exportedText = createdBlobParts.join('')
    expect(exportedText).toContain('userId,name,account,role,dingtalkCorpId,directoryLinked,lastDirectorySyncAt')
    expect(exportedText).toContain('user-2,Bravo,bravo@example.com,user,dingcorp,linked,2026-04-10T00:00:00.000Z')
    expect(clickedAnchors[0]?.download).toContain('dingtalk-missing-openid-users-')
    expect(container?.textContent).toContain('已导出 1 个缺 OpenID 用户的治理清单')
    expect(revokeObjectURLMock).toHaveBeenCalledWith('blob:user-management-export')
  })

  it('exports the governance daily summary with counts, suggestions, and workbench links', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-05-05T08:00:00.000Z'))
    try {
      const state = createApiState()
      state[1].hasOpenId = false
      state[1].directoryLinked = true
      state[1].grantEnabled = false
      state[1].dingtalkGrantUpdatedAt = '2026-05-04T08:00:00.000Z'
      app = createApp(UserManagementView)
      registerRouterLink(app, true)
      apiFetchMock.mockImplementation(createApiImplementation(callLog, state))
      app.mount(container!)
      await flushUi(20)

      const exportButton = findButtonByText(container!, '导出治理日报摘要')
      exportButton.click()
      await flushUi()

      expect(createObjectURLMock).toHaveBeenCalledTimes(1)
      const exportedText = createdBlobParts.join('')
      expect(exportedText).toContain('# DingTalk 治理日报摘要')
      expect(exportedText).toContain('日期：2026-05-05')
      expect(exportedText).toContain('- 缺 OpenID：1')
      expect(exportedText).toContain('- 待收口：0')
      expect(exportedText).toContain('- 已收口：1')
      expect(exportedText).toContain('缺 OpenID 成员：当前没有待收口成员需要优先处理')
      expect(exportedText).toContain('目录同步修复入口：1 个成员可先回目录同步继续补齐 openId')
      expect(exportedText).toContain('最近 7 天收口审计：最近 7 天已收口 1 个成员，可直接复盘处理动作')
      expect(exportedText).toContain('/admin/users?filter=dingtalk-openid-missing&source=dingtalk-governance')
      expect(exportedText).toContain('/admin/directory?source=dingtalk-governance')
      expect(exportedText).toContain('/admin/audit?resourceType=user-auth-grant&action=revoke&from=2026-04-29T00%3A00%3A00.000Z&to=2026-05-05T23%3A59%3A59.999Z')
      expect(clickedAnchors[0]?.download).toBe('dingtalk-governance-daily-summary-2026-05-05.md')
      expect(container?.textContent).toContain('已导出 DingTalk 治理日报摘要')
    } finally {
      vi.useRealTimers()
    }
  })

  it('exports the live validation checklist with baseline, steps, and workbench links', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-05-05T08:00:00.000Z'))
    try {
      const state = createApiState()
      state[1].hasOpenId = false
      state[1].directoryLinked = true
      state[1].grantEnabled = false
      state[1].dingtalkGrantUpdatedAt = '2026-05-04T08:00:00.000Z'
      app = createApp(UserManagementView)
      registerRouterLink(app, true)
      apiFetchMock.mockImplementation(createApiImplementation(callLog, state))
      app.mount(container!)
      await flushUi(20)

      const exportButton = findButtonByText(container!, '导出联调检查单')
      exportButton.click()
      await flushUi()

      expect(createObjectURLMock).toHaveBeenCalledTimes(1)
      const exportedText = createdBlobParts.join('')
      expect(exportedText).toContain('# DingTalk 治理联调检查单')
      expect(exportedText).toContain('日期：2026-05-05')
      expect(exportedText).toContain('- 缺 OpenID：1')
      expect(exportedText).toContain('- 待收口：0')
      expect(exportedText).toContain('- 已收口：1')
      expect(exportedText).toContain('## 联调步骤')
      expect(exportedText).toContain('打开缺 OpenID 成员清单')
      expect(exportedText).toContain('跳到目录同步页，刷新目录成员并确认是否补齐 openId')
      expect(exportedText).toContain('打开最近 7 天收口审计')
      expect(exportedText).toContain('/admin/users?filter=dingtalk-openid-missing&source=dingtalk-governance')
      expect(exportedText).toContain('/admin/directory?source=dingtalk-governance')
      expect(exportedText).toContain('/admin/audit?resourceType=user-auth-grant&action=revoke&from=2026-04-29T00%3A00%3A00.000Z&to=2026-05-05T23%3A59%3A59.999Z')
      expect(clickedAnchors[0]?.download).toBe('dingtalk-governance-live-validation-checklist-2026-05-05.md')
      expect(container?.textContent).toContain('已导出 DingTalk 联调检查单')
    } finally {
      vi.useRealTimers()
    }
  })

  it('exports the validation result template with baseline, fill-in sections, and workbench links', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-05-05T08:00:00.000Z'))
    try {
      const state = createApiState()
      state[1].hasOpenId = false
      state[1].directoryLinked = true
      state[1].grantEnabled = false
      state[1].dingtalkGrantUpdatedAt = '2026-05-04T08:00:00.000Z'
      app = createApp(UserManagementView)
      registerRouterLink(app, true)
      apiFetchMock.mockImplementation(createApiImplementation(callLog, state))
      app.mount(container!)
      await flushUi(20)

      const exportButton = findButtonByText(container!, '导出联调结果模板')
      exportButton.click()
      await flushUi()

      expect(createObjectURLMock).toHaveBeenCalledTimes(1)
      const exportedText = createdBlobParts.join('')
      expect(exportedText).toContain('# DingTalk 治理联调结果回填模板')
      expect(exportedText).toContain('日期：2026-05-05')
      expect(exportedText).toContain('## 联调环境')
      expect(exportedText).toContain('- 缺 OpenID：1')
      expect(exportedText).toContain('- 待收口：0')
      expect(exportedText).toContain('- 已收口：1')
      expect(exportedText).toContain('## 结果回填')
      expect(exportedText).toContain('缺 OpenID 成员清单与预期一致')
      expect(exportedText).toContain('成员用钉钉扫码登录一次后已补齐 openId（目录同步本身不返回 openId）/ 或确认仍缺失原因')
      expect(exportedText).toContain('最近 7 天收口审计可看到时间、处理人和动作')
      expect(exportedText).toContain('## 执行后结论')
      expect(exportedText).toContain('/admin/users?filter=dingtalk-openid-missing&source=dingtalk-governance')
      expect(exportedText).toContain('/admin/directory?source=dingtalk-governance')
      expect(exportedText).toContain('/admin/audit?resourceType=user-auth-grant&action=revoke&from=2026-04-29T00%3A00%3A00.000Z&to=2026-05-05T23%3A59%3A59.999Z')
      expect(clickedAnchors[0]?.download).toBe('dingtalk-governance-validation-result-template-2026-05-05.md')
      expect(container?.textContent).toContain('已导出 DingTalk 联调结果模板')
    } finally {
      vi.useRealTimers()
    }
  })

  it('exports the governance execution package index with ordered artifacts and workbench links', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-05-05T08:00:00.000Z'))
    try {
      const state = createApiState()
      state[1].hasOpenId = false
      state[1].directoryLinked = true
      state[1].grantEnabled = false
      state[1].dingtalkGrantUpdatedAt = '2026-05-04T08:00:00.000Z'
      app = createApp(UserManagementView)
      registerRouterLink(app, true)
      apiFetchMock.mockImplementation(createApiImplementation(callLog, state))
      app.mount(container!)
      await flushUi(20)

      const exportButton = findButtonByText(container!, '导出联调执行包索引')
      exportButton.click()
      await flushUi()

      expect(createObjectURLMock).toHaveBeenCalledTimes(1)
      const exportedText = createdBlobParts.join('')
      expect(exportedText).toContain('# DingTalk 治理联调执行包索引')
      expect(exportedText).toContain('日期：2026-05-05')
      expect(exportedText).toContain('## 推荐执行顺序')
      expect(exportedText).toContain('1. 导出治理日报摘要')
      expect(exportedText).toContain('2. 导出联调检查单')
      expect(exportedText).toContain('3. 执行真实联调')
      expect(exportedText).toContain('4. 导出联调结果模板')
      expect(exportedText).toContain('5. 回填并归档结果')
      expect(exportedText).toContain('dingtalk-governance-daily-summary-2026-05-05.md')
      expect(exportedText).toContain('dingtalk-governance-live-validation-checklist-2026-05-05.md')
      expect(exportedText).toContain('dingtalk-governance-validation-result-template-2026-05-05.md')
      expect(exportedText).toContain('/admin/users?filter=dingtalk-openid-missing&source=dingtalk-governance')
      expect(exportedText).toContain('/admin/directory?source=dingtalk-governance')
      expect(exportedText).toContain('/admin/audit?resourceType=user-auth-grant&action=revoke&from=2026-04-29T00%3A00%3A00.000Z&to=2026-05-05T23%3A59%3A59.999Z')
      expect(clickedAnchors[0]?.download).toBe('dingtalk-governance-execution-package-index-2026-05-05.md')
      expect(container?.textContent).toContain('已导出 DingTalk 联调执行包索引')
    } finally {
      vi.useRealTimers()
    }
  })

  it('exports the full governance validation package as one markdown handoff file', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-05-05T08:00:00.000Z'))
    try {
      const state = createApiState()
      state[1].hasOpenId = false
      state[1].directoryLinked = true
      state[1].grantEnabled = false
      state[1].dingtalkGrantUpdatedAt = '2026-05-04T08:00:00.000Z'
      app = createApp(UserManagementView)
      registerRouterLink(app, true)
      apiFetchMock.mockImplementation(createApiImplementation(callLog, state))
      app.mount(container!)
      await flushUi(20)

      const exportButton = findButtonByText(container!, '导出完整联调包')
      exportButton.click()
      await flushUi()

      expect(createObjectURLMock).toHaveBeenCalledTimes(1)
      const exportedText = createdBlobParts.join('')
      expect(exportedText).toContain('# DingTalk 治理完整联调包')
      expect(exportedText).toContain('日期：2026-05-05')
      expect(exportedText).toContain('## 包内目录')
      expect(exportedText).toContain('## 当前基线')
      expect(exportedText).toContain('- 缺 OpenID：1')
      expect(exportedText).toContain('- 待收口：0')
      expect(exportedText).toContain('- 已收口：1')
      expect(exportedText).toContain('## 推荐执行顺序')
      expect(exportedText).toContain('## 治理日报摘要')
      expect(exportedText).toContain('## 联调检查单')
      expect(exportedText).toContain('## 联调结果回填模板')
      expect(exportedText).toContain('/admin/users?filter=dingtalk-openid-missing&source=dingtalk-governance')
      expect(exportedText).toContain('/admin/directory?source=dingtalk-governance')
      expect(exportedText).toContain('/admin/audit?resourceType=user-auth-grant&action=revoke&from=2026-04-29T00%3A00%3A00.000Z&to=2026-05-05T23%3A59%3A59.999Z')
      expect(clickedAnchors[0]?.download).toBe('dingtalk-governance-full-validation-package-2026-05-05.md')
      expect(container?.textContent).toContain('已导出 DingTalk 完整联调包')
    } finally {
      vi.useRealTimers()
    }
  })

  it('links the screening view to the DingTalk governance audit shortcut', async () => {
    const state = createApiState()
    state[1].hasOpenId = false
    app = createApp(UserManagementView)
    registerRouterLink(app, true)
    apiFetchMock.mockImplementation(createApiImplementation(callLog, state))
    app.mount(container!)
    await flushUi(20)

    const auditLink = Array.from(container!.querySelectorAll('a')).find((candidate) => candidate.textContent?.includes('查看钉钉治理审计'))
    expect(auditLink?.getAttribute('href')).toBe('/admin/audit?resourceType=user-auth-grant&action=revoke')
  })

  it('shows a governance workbench with fixed quick links', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-05-05T08:00:00.000Z'))
    try {
      const state = createApiState()
      state[1].hasOpenId = false
      state[1].directoryLinked = true
      state[1].grantEnabled = false
      state[1].dingtalkGrantUpdatedAt = '2026-05-04T08:00:00.000Z'
      app = createApp(UserManagementView)
      registerRouterLink(app, true)
      apiFetchMock.mockImplementation(createApiImplementation(callLog, state))
      app.mount(container!)
      await flushUi(20)

      const missingUsersLink = Array.from(container!.querySelectorAll('a')).find((candidate) => candidate.textContent?.includes('缺 OpenID 成员'))
      const directoryLink = Array.from(container!.querySelectorAll('a')).find((candidate) => candidate.textContent?.includes('目录同步修复入口'))
      const recentAuditLink = Array.from(container!.querySelectorAll('a')).find((candidate) => candidate.textContent?.includes('最近 7 天收口审计'))

      expect(missingUsersLink?.getAttribute('href')).toBe('/admin/users?filter=dingtalk-openid-missing&source=dingtalk-governance')
      expect(directoryLink?.getAttribute('href')).toBe('/admin/directory?source=dingtalk-governance')
      expect(recentAuditLink?.getAttribute('href')).toBe('/admin/audit?resourceType=user-auth-grant&action=revoke&from=2026-04-29T00%3A00%3A00.000Z&to=2026-05-05T23%3A59%3A59.999Z')
      expect(container?.textContent).toContain('当前没有待收口成员需要优先处理')
      expect(container?.textContent).toContain('1 个成员可先回目录同步继续补齐 openId')
      expect(container?.textContent).toContain('最近 7 天已收口 1 个成员，可直接复盘处理动作')
    } finally {
      vi.useRealTimers()
    }
  })

  it('links the pending governance summary metric to the DingTalk governance audit shortcut', async () => {
    const state = createApiState()
    state[1].hasOpenId = false
    app = createApp(UserManagementView)
    registerRouterLink(app, true)
    apiFetchMock.mockImplementation(createApiImplementation(callLog, state))
    app.mount(container!)
    await flushUi(20)

    const pendingLink = Array.from(container!.querySelectorAll('a')).find((candidate) => candidate.textContent?.includes('待收口'))
    expect(pendingLink?.getAttribute('href')).toBe('/admin/audit?resourceType=user-auth-grant&action=revoke')
  })

  it('links the missing-openid summary metric to a shareable filtered user-management view', async () => {
    const state = createApiState()
    state[1].hasOpenId = false
    app = createApp(UserManagementView)
    registerRouterLink(app, true)
    apiFetchMock.mockImplementation(createApiImplementation(callLog, state))
    app.mount(container!)
    await flushUi(20)

    const missingLink = Array.from(container!.querySelectorAll('a')).find((candidate) => candidate.textContent?.includes('缺 OpenID'))
    expect(missingLink?.getAttribute('href')).toBe('/admin/users?filter=dingtalk-openid-missing&source=dingtalk-governance')
  })

  it('links the governed summary metric to the recent 7 day DingTalk governance audit shortcut', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-05-05T08:00:00.000Z'))
    try {
      const state = createApiState()
      state[1].hasOpenId = false
      state[1].grantEnabled = false
      app = createApp(UserManagementView)
      registerRouterLink(app, true)
      apiFetchMock.mockImplementation(createApiImplementation(callLog, state))
      app.mount(container!)
      await flushUi(20)

      const governedLink = Array.from(container!.querySelectorAll('a')).find((candidate) => candidate.textContent?.includes('已收口'))
      expect(governedLink?.getAttribute('href')).toBe('/admin/audit?resourceType=user-auth-grant&action=revoke&from=2026-04-29T00%3A00%3A00.000Z&to=2026-05-05T23%3A59%3A59.999Z')
    } finally {
      vi.useRealTimers()
    }
  })

  it('applies the missing-openid filter from a deep link on first load', async () => {
    window.history.replaceState({}, '', '/admin/users?filter=dingtalk-openid-missing&source=dingtalk-governance')
    const state = createApiState()
    state[1].hasOpenId = false
    app = createApp(UserManagementView)
    registerRouterLink(app, true)
    apiFetchMock.mockImplementation(createApiImplementation(callLog, state))
    app.mount(container!)
    await flushUi(20)

    const rows = Array.from(container!.querySelectorAll('.user-admin__user'))
    expect(rows).toHaveLength(1)
    expect(rows[0]?.textContent).toContain('Bravo')
  })

  it('syncs the missing-openid filter back to the URL when selected in-page', async () => {
    const state = createApiState()
    state[1].hasOpenId = false
    app = createApp(UserManagementView)
    registerRouterLink(app, true)
    apiFetchMock.mockImplementation(createApiImplementation(callLog, state))
    app.mount(container!)
    await flushUi(20)

    findButtonByText(container!, '缺 OpenID').click()
    await flushUi()

    expect(window.location.search).toBe('?filter=dingtalk-openid-missing')
    const rows = Array.from(container!.querySelectorAll('.user-admin__user'))
    expect(rows).toHaveLength(1)
    expect(rows[0]?.textContent).toContain('Bravo')
  })

  it('preserves directory return context when the user changes governance filters', async () => {
    window.history.replaceState({}, '', '/admin/users?userId=user-2&source=directory-sync&directoryFailure=missing_account&integrationId=ding-1&accountId=user-2-directory')
    const state = createApiState()
    state[1].hasOpenId = false
    app = createApp(UserManagementView)
    registerRouterLink(app, true)
    apiFetchMock.mockImplementation(createApiImplementation(callLog, state))
    app.mount(container!)
    await flushUi(20)

    findButtonByText(container!, '缺 OpenID').click()
    await flushUi()

    expect(window.location.search).toBe('?userId=user-2&source=directory-sync&directoryFailure=missing_account&integrationId=ding-1&accountId=user-2-directory&filter=dingtalk-openid-missing')
    expect(container?.textContent).toContain('目录定位未完成')
    expect(container?.textContent).toContain('目标集成：ding-1 · 目标成员：user-2-directory')
  })

  it('can clear directory return context while keeping the focused user and filter', async () => {
    window.history.replaceState({}, '', '/admin/users?userId=user-2&source=directory-sync&directoryFailure=missing_account&integrationId=ding-1&accountId=user-2-directory')
    const state = createApiState()
    state[1].hasOpenId = false
    app = createApp(UserManagementView)
    registerRouterLink(app, true)
    apiFetchMock.mockImplementation(createApiImplementation(callLog, state))
    app.mount(container!)
    await flushUi(20)

    findButtonByText(container!, '缺 OpenID').click()
    await flushUi()
    findButtonByText(container!, '清除目录回跳').click()
    await flushUi()

    expect(window.location.search).toBe('?userId=user-2&filter=dingtalk-openid-missing')
    expect(container?.textContent).toContain('已清除目录回跳上下文')
    expect(container?.textContent).not.toContain('目录定位未完成')
    expect(container?.textContent).not.toContain('目标集成：ding-1 · 目标成员：user-2-directory')
    expect(container?.textContent).toContain('Bravo')
  })

  it('keeps unrelated query fields and the hash when a member filter changes', async () => {
    window.history.replaceState({}, '', '/admin/users?userId=user-2&source=directory-sync&integrationId=ding-1&accountId=user-2-directory&directoryFailure=missing_account&handoff=keep#member-detail')
    const state = createApiState()
    state[1].hasOpenId = false
    app = createApp(UserManagementView)
    registerRouterLink(app, true)
    apiFetchMock.mockImplementation(createApiImplementation(callLog, state))
    app.mount(container!)
    await flushUi(20)

    findButtonByText(container!, '缺 OpenID').click()
    await flushUi()

    const url = new URL(window.location.href)
    expect(url.searchParams.get('userId')).toBe('user-2')
    expect(url.searchParams.get('source')).toBe('directory-sync')
    expect(url.searchParams.get('integrationId')).toBe('ding-1')
    expect(url.searchParams.get('accountId')).toBe('user-2-directory')
    expect(url.searchParams.get('directoryFailure')).toBe('missing_account')
    expect(url.searchParams.get('filter')).toBe('dingtalk-openid-missing')
    expect(url.searchParams.get('handoff')).toBe('keep')
    expect(url.hash).toBe('#member-detail')
    expect(container?.textContent).toContain('目录定位未完成')
  })

  it('links the selected member to permission sources and management scope', async () => {
    app = createApp(UserManagementView)
    registerRouterLink(app, true)
    app.mount(container!)
    await flushUi(20)
    await openListedUser(container!, 'Alpha')

    const permissionLink = container!.querySelector('[data-testid="member-permission-source-link"]')
    const scopeLink = container!.querySelector('[data-testid="management-scope-link"]')
    expect(permissionLink?.getAttribute('href')).toBe('/admin/permissions?userId=user-1')
    expect(scopeLink?.getAttribute('href')).toBe('/admin/role-delegation?userId=user-1')
    expect(container?.textContent).toContain('不是最终业务访问结论')
    expect(container?.textContent).toContain('每条部门范围单独设置是否包含下级部门')
    expect(container?.textContent).not.toContain('部门范围包含该部门及其下级')
    expect(container?.textContent).toContain('共享成员组')
    expect(container?.textContent).toContain('取并集')
    expect(container?.textContent).toContain('委派管理员只能给允许的成员分配允许的角色')
    expect(container?.textContent).toContain('平台管理员配置管理范围')
    expect(container?.textContent).not.toContain('必须开通插件')
    expect(container?.textContent).toContain('管理委派不要求先开通插件使用')
    expect(container?.textContent).not.toContain('私有圈定')
    expect(container?.textContent).not.toContain('不新增范围类型')
    expect(container?.textContent).not.toContain('中文名只用于阅读')
    expect(container?.textContent).not.toContain('保存仍使用角色 ID')

    const bravo = Array.from(container!.querySelectorAll('button')).find((button) => button.textContent?.includes('Bravo'))
    bravo?.click()
    await waitForCondition(() => container!.querySelector('[data-testid="member-permission-source-link"]')?.getAttribute('href') === '/admin/permissions?userId=user-2')
    expect(container!.querySelector('[data-testid="member-permission-source-link"]')?.getAttribute('href')).toBe('/admin/permissions?userId=user-2')
    expect(container!.querySelector('[data-testid="management-scope-link"]')?.getAttribute('href')).toBe('/admin/role-delegation?userId=user-2')
  })

  it('bulk disables dingtalk grant for the current missing-openid screening list', async () => {
    const state = createApiState()
    state[1].hasOpenId = false
    state[1].directoryLinked = true
    state[1].grantEnabled = true
    state[1].lastDirectorySyncAt = '2026-04-10T00:00:00.000Z'
    app = createApp(UserManagementView)
    registerRouterLink(app)
    apiFetchMock.mockImplementation(createApiImplementation(callLog, state))
    app.mount(container!)
    await flushUi(20)

    expect(container?.textContent).toContain('1缺 OpenID')
    expect(container?.textContent).toContain('0已收口')
    expect(container?.textContent).toContain('1待收口')

    findButtonByText(container!, '缺 OpenID').click()
    await flushUi()

    const actionButton = findButtonByText(container!, '批量关闭缺 OpenID 钉钉扫码')
    expect(actionButton.disabled).toBe(false)
    actionButton.click()
    await waitForCondition(() => apiFetchMock.mock.calls.filter((args) => String(args[0]) === '/api/admin/users/dingtalk-grants/bulk').length >= 1)

    const bulkCall = apiFetchMock.mock.calls.find((args) => String(args[0]) === '/api/admin/users/dingtalk-grants/bulk')
    expect(JSON.parse(String((bulkCall?.[1] as RequestInit | undefined)?.body))).toEqual({
      userIds: ['user-2'],
      enabled: false,
    })
    await flushUi()
    expect(container?.textContent).toContain('已批量关闭 1 个缺 OpenID 用户的钉钉扫码')
    expect(container?.textContent).toContain('最近关闭钉钉扫码')
    expect(container?.textContent).toContain('处理人 Admin One')
    expect(container?.textContent).toContain('1已收口')
    expect(container?.textContent).toContain('0待收口')
  })

  it('can batch update plugin usage with namespace selection and refresh the current detail user', async () => {
    app = createApp(UserManagementView)
    app.component('RouterLink', {
      props: { to: { type: [String, Object], default: '' } },
      template: '<a><slot /></a>',
    })
    app.mount(container!)
    await flushUi(20)

    const namespaceSelect = findNamespaceSelect(container!)
    expect(Array.from(namespaceSelect.options).map((option) => option.value)).toEqual(['', 'crm', 'finance'])
    await setSelectValue(namespaceSelect, 'finance')
    expect(namespaceSelect.value).toBe('finance')

    await setSearchValue(container!, 'bravo')
    findButtonByText(container!, '查询').click()
    await waitForCondition(() => callLog.some((url) => url.includes('/api/admin/users?q=bravo')))

    findButtonByText(container!, '选择当前筛选结果').click()
    await flushUi()
    expect(container?.textContent).toContain('已选择 1 / 1 个当前筛选结果')

    const bravoRow = findUserRow(container!, 'Bravo')
    const bravoDetailButton = Array.from(bravoRow.querySelectorAll('button')).find((candidate) => candidate.textContent?.includes('Bravo'))
    if (!(bravoDetailButton instanceof HTMLButtonElement)) {
      throw new Error('Bravo detail button not found')
    }
    bravoDetailButton.click()
    await waitForCondition(() => callLog.includes('/api/admin/users/user-2/member-admission'))

    const admissionBefore = callLog.filter((url) => url.includes('/api/admin/users/user-2/member-admission')).length

    findButtonByText(container!, '批量开通插件使用').click()
    await waitForCondition(() => container!.querySelector('[data-testid="bulk-admission-target"]') !== null)
    expect(apiFetchMock.mock.calls.some((args) => String(args[0]).includes('/admission/bulk'))).toBe(false)
    const frozenTarget = container!.querySelector('[data-testid="bulk-admission-target"]')?.textContent || ''
    expect(frozenTarget).toContain('Bravo')
    expect(frozenTarget).toContain('user-2')
    expect(container!.textContent).toContain('将开通插件使用「finance」。不改变这些用户的角色，也不写入直接权限。')
    const confirm = container!.querySelector('[data-testid="bulk-confirm-submit"]')
    if (!(confirm instanceof HTMLButtonElement)) throw new Error('bulk admission confirm missing')
    expect(confirm.disabled).toBe(false)
    confirm.click()
    await waitForCondition(() => apiFetchMock.mock.calls.some((args) => String(args[0]) === '/api/admin/users/namespaces/finance/admission/bulk'))

    const bulkCall = apiFetchMock.mock.calls.find((args) => String(args[0]) === '/api/admin/users/namespaces/finance/admission/bulk')
    if (!bulkCall) throw new Error('Bulk namespace request not found')
    expect(JSON.parse(String((bulkCall[1] as RequestInit | undefined)?.body))).toEqual({
      userIds: ['user-2'],
      enabled: true,
    })
    await waitForCondition(() => callLog.filter((url) => url.includes('/api/admin/users/user-2/member-admission')).length > admissionBefore)
    await waitForCondition(() => container?.textContent?.includes('已批量开通 finance 插件使用') === true)
    expect(container?.textContent).toContain('已批量开通 finance 插件使用')
    expect(container?.textContent).toContain('finance')
    expect(container?.textContent).toContain('插件使用已开通')
  })

  describe('pending member profile saves', () => {
    const job = () => container!.querySelector<HTMLInputElement>('input[placeholder="岗位，可留空"]')!
    const feedback = () => container!.querySelector('.user-admin__panel--detail-open [data-testid="profile-save-feedback"]')
    const disabledCount = () => job().closest('.user-admin__create-grid')!.querySelectorAll('input:disabled').length

    async function edit(name: string, value: string) {
      await openListedUser(container!, name)
      expect(disabledCount()).toBe(0)
      job().value = value
      job().dispatchEvent(new Event('input', { bubbles: true }))
      await flushUi()
      return findButtonByText(container!, '保存资料')
    }

    beforeEach(async () => {
      app = createApp(UserManagementView)
      registerRouterLink(app)
      app.mount(container!)
      await flushUi(20)
    })

    it.each(['success', 'failure'])('closes unread member details while loading without replacing the next member (%s)', async outcome => {
      const base = createApiImplementation(callLog)
      let finish!: () => void
      apiFetchMock.mockImplementation(async (input: unknown, init?: RequestInit) => {
        if (String(input) === '/api/admin/users/user-1/access') {
          await new Promise<void>(resolve => { finish = resolve })
          if (outcome === 'failure') return createJsonResponse({ ok: false }, 503)
        }
        return base(input, init)
      })
      onTestFinished(() => finish?.())
      findUserRow(container!, 'Alpha').querySelector<HTMLButtonElement>('button.user-admin__user-body')!.click()
      await waitForCondition(() => !!finish)
      const panel = container!.querySelector<HTMLElement>('.user-admin__panel--detail-open')!
      expect(panel.querySelector('[data-testid="user-access-unread"]')).not.toBeNull()
      expect(panel.querySelector('[role="status"]')?.textContent).toContain('正在加载成员详情')
      expect(panel.querySelector('[role="alert"]')).toBeNull()
      expect(job()).toBeNull()
      findButtonByText(panel, '关闭').click()
      await nextTick()
      expect(panel.classList.contains('user-admin__panel--detail-open')).toBe(false)
      await edit('Bravo', 'Keep')
      finish()
      await flushUi(20)
      expect(panel.querySelector('[data-testid="selected-user-heading"]')?.textContent).toContain('Bravo')
      expect(job().value).toBe('Keep')
      expect(container!.textContent).not.toContain('加载用户权限失败')
      expect(panel.querySelector('[data-testid="user-access-unread"]')).toBeNull()
    })

    it.each(['retry', 'later list error', 'wrong member', 'inline retry'])('closes unread member details and retries only the read (%s)', async scenario => {
      const base = createApiImplementation(callLog)
      let finish!: () => void
      let reads = 0
      let saves = 0
      apiFetchMock.mockImplementation(async (input: unknown, init?: RequestInit) => {
        if (String(input).endsWith('/profile')) {
          saves++
          await new Promise<void>(resolve => { finish = resolve })
        }
        if (scenario === 'later list error' && reads === 2 && String(input).startsWith('/api/admin/users?')) {
          return createJsonResponse({ ok: false }, 503)
        }
        if (String(input) === '/api/admin/users/user-1/access') {
          reads++
          if (reads === 2) {
            if (scenario === 'wrong member') return base('/api/admin/users/user-2/access', init)
            return createJsonResponse({ ok: false }, 503)
          }
          if (reads === 3 && scenario === 'inline retry') await new Promise<void>(resolve => { finish = resolve })
        }
        return base(input, init)
      })
      onTestFinished(() => finish?.())
      const button = await edit('Alpha', 'First')
      button.click()
      await waitForCondition(() => !!finish)
      const panel = container!.querySelector<HTMLElement>('.user-admin__panel--detail')!
      const close = () => panel.querySelector<HTMLButtonElement>('.user-admin__detail-close')!.click()
      close()
      await openListedUser(container!, 'Bravo')
      close()
      findUserRow(container!, 'Alpha').querySelector<HTMLButtonElement>('button.user-admin__user-body')!.click()
      await waitForCondition(() => panel.textContent!.includes('正在等待资料保存完成'))
      finish()
      await waitForCondition(() => !!panel.querySelector('[data-testid="user-access-unread"]'))
      const error = () => container!.querySelector('.user-admin__status--error')?.textContent
      expect(error()).toContain(scenario === 'wrong member' ? '用户访问快照与当前选择不一致' : '加载用户权限失败')
      expect(reads).toBe(2)
      expect(job()).toBeNull()
      expect(panel.querySelector('[role="alert"]')?.textContent).toContain('成员详情加载失败')
      expect(panel.querySelector('[role="status"]')).toBeNull()
      if (scenario === 'inline retry') {
        findButtonByText(panel, '重新加载').click()
        await waitForCondition(() => reads === 3)
        expect(panel.querySelector('[role="alert"]')).toBeNull()
        expect(panel.querySelector('[role="status"]')?.textContent).toContain('正在加载成员详情')
        expect(panel.textContent).not.toContain('重新加载')
        finish()
        await waitForCondition(() => !!job())
      } else {
        findButtonByText(panel, '关闭').click()
        await nextTick()
        expect(panel.classList.contains('user-admin__panel--detail-open')).toBe(false)
        if (scenario === 'later list error') {
          findButtonByText(container!, '查询').click()
          await waitForCondition(() => !!error()?.includes('加载用户失败'))
        }
        await openListedUser(container!, 'Alpha')
      }
      expect(panel.querySelector('[data-testid="user-access-unread"]')).toBeNull()
      expect(job().value).toBe('First')
      if (scenario === 'later list error') expect(error()).toContain('加载用户失败')
      else expect(error()).toBeUndefined()
      expect({ reads, saves }).toEqual({ reads: 3, saves: 1 })
    })

    it.each(['success', 'rejected', 'offline', 'lost receipt', 'delayed receipt', 'remount', 'leave', 'different session'])('waits for the original profile write before returning to that member (%s)', async scenario => {
      const mounted = ref(true)
      const original = localStorage.getItem('auth_token')!
      onTestFinished(() => localStorage.setItem('auth_token', original))
      if (scenario === 'remount') {
        app!.unmount()
        app = createApp({ render: () => mounted.value ? h(UserManagementView) : null })
        registerRouterLink(app)
        app.mount(container!)
        await flushUi(20)
      }
      const base = createApiImplementation(callLog)
      let finish!: () => void
      let attempts = 0
      apiFetchMock.mockImplementation(async (input: unknown, init?: RequestInit) => {
        if (String(input).endsWith('/profile') && ++attempts === 1) {
          const committed = scenario.endsWith('receipt') ? await base(input, init) : null
          await new Promise<void>(resolve => { finish = resolve })
          if (scenario === 'offline' || scenario === 'lost receipt') throw new Error('offline')
          if (committed) return committed
          if (scenario === 'rejected') return createJsonResponse({ ok: false }, 503)
        }
        return base(input, init)
      })
      const button = await edit('Alpha', 'First')
      button.click()
      await flushUi()
      onTestFinished(() => finish?.())
      expect(attempts).toBe(1)
      const close = () => container!.querySelector<HTMLButtonElement>('.user-admin__detail-close')!.click()
      if (scenario === 'remount') {
        mounted.value = false
        await nextTick()
        expect(container!.querySelector('.user-admin__panel--detail')).toBeNull()
        mounted.value = true
        await flushUi(20)
      } else {
        close()
        expect((await edit('Bravo', 'Other')).disabled).toBe(false)
        close()
      }
      const reads = () => callLog.filter(url => url === '/api/admin/users/user-1/access').length
      const before = reads()
      if (scenario === 'different session') localStorage.setItem('auth_token', 'another-test-admin')
      findUserRow(container!, 'Alpha').querySelector<HTMLButtonElement>('button.user-admin__user-body')!.click()
      await flushUi(20)
      try {
        if (scenario === 'different session') {
          expect(reads()).toBe(before + 1)
          expect(disabledCount()).toBe(0)
        } else {
          expect(reads()).toBe(before)
          expect(job()).toBeNull()
          expect(container!.textContent).toContain('正在等待资料保存完成')
          if (scenario === 'leave') {
            close()
            await edit('Bravo', 'New draft')
          }
        }
      } finally {
        finish()
        await flushUi(30)
      }
      expect(attempts).toBe(1)
      if (scenario === 'leave') {
        expect(reads()).toBe(before)
        expect(job().value).toBe('New draft')
        return
      }
      expect(reads()).toBe(before + 1)
      expect(job().value).toBe(['success', 'remount', 'delayed receipt', 'lost receipt'].includes(scenario) ? 'First' : '')
      expect(disabledCount()).toBe(0)
      expect(container!.textContent).not.toContain('正在等待资料保存完成')
      if (['offline', 'lost receipt', 'rejected'].includes(scenario)) {
        job().value = 'Retry'
        job().dispatchEvent(new Event('input', { bubbles: true }))
        await flushUi()
        findButtonByText(container!, '保存资料').click()
        await waitForCondition(() => container!.textContent!.includes('用户资料已更新'))
        expect(attempts).toBe(2)
        expect(job().value).toBe('Retry')
      }
    })

    it.each(['filtered', 'switched', 'late error'])('checks the list before reopening the saved member (%s)', async scenario => {
      const base = createApiImplementation(callLog)
      let finish!: () => void
      let refresh!: () => void
      apiFetchMock.mockImplementation(async (input: unknown, init?: RequestInit) => {
        if (String(input).endsWith('/profile')) await new Promise<void>(resolve => { finish = resolve })
        if (String(input).startsWith('/api/admin/users?')) {
          await new Promise<void>(resolve => { refresh = resolve })
          if (scenario === 'late error') throw new Error('Old profile list')
          return createJsonResponse({ ok: true, data: { items: [], total: 0 } })
        }
        return base(input, init)
      })
      const original = localStorage.getItem('auth_token')!
      onTestFinished(() => {
        finish?.()
        refresh?.()
        localStorage.setItem('auth_token', original)
      })
      const button = await edit('Alpha', 'First')
      button.click()
      await flushUi()
      const close = () => container!.querySelector<HTMLButtonElement>('.user-admin__detail-close')!.click()
      close()
      await openListedUser(container!, 'Bravo')
      close()
      findUserRow(container!, 'Alpha').querySelector<HTMLButtonElement>('button.user-admin__user-body')!.click()
      finish()
      await waitForCondition(() => !!refresh)
      const exposed = !!job()
      const rows = () => container!.querySelectorAll('button.user-admin__user-body').length
      const originalCount = rows()
      if (scenario !== 'filtered') localStorage.setItem('auth_token', 'new-test-admin')
      refresh()
      await flushUi(30)
      expect(container!.textContent).not.toContain('Old profile list')
      expect(rows()).toBe(scenario === 'filtered' ? 0 : originalCount)
      expect(exposed).toBe(false)
      expect(job()).toBeNull()
    })

    it.each([200, 503])('keeps the next member locked when a previous receipt arrives (%s)', async status => {
      const base = createApiImplementation(callLog)
      const release: Array<() => void> = []
      apiFetchMock.mockImplementation(async (input: unknown, init?: RequestInit) => {
        if (String(input).endsWith('/profile')) {
          const first = release.length === 0
          await new Promise<void>(resolve => release.push(resolve))
          if (first && status === 503) return createJsonResponse({ ok: false }, status)
        }
        return base(input, init)
      })
      const first = await edit('Alpha', 'First')
      first.click()
      first.click()
      await flushUi()
      expect(release).toHaveLength(1)
      expect(disabledCount()).toBe(6)
      container!.querySelector<HTMLButtonElement>('.user-admin__detail-close')!.click()
      await openListedUser(container!, 'Alpha')
      expect(disabledCount()).toBe(6)
      container!.querySelector<HTMLButtonElement>('.user-admin__detail-close')!.click()
      const second = await edit('Bravo', 'Second')
      second.click()
      await flushUi()
      expect(release).toHaveLength(2)
      release[0]()
      await flushUi(20)
      expect(disabledCount()).toBe(6)
      expect(second.disabled).toBe(true)
      expect(feedback()).toBeNull()
      expect(job().value).toBe('Second')
      release[1]()
      await waitForCondition(() => container?.textContent?.includes('用户资料已更新') ?? false)
      expect(disabledCount()).toBe(0)
      expect(job().value).toBe('Second')
    })

    it('clears the profile receipt on editing or closing the same member', async () => {
      const save = await edit('Bravo', 'First')
      save.click()
      await waitForCondition(() => container!.textContent!.includes('用户资料已更新'))
      expect(feedback()?.getAttribute('role')).toBe('status')
      expect(feedback()?.textContent?.trim()).toBe('资料已保存')
      job().value = 'Second'
      job().dispatchEvent(new Event('input', { bubbles: true }))
      await flushUi()
      expect(feedback()).toBeNull()
      save.click()
      await waitForCondition(() => !!feedback())
      expect(feedback()?.textContent?.trim()).toBe('资料已保存')
      container!.querySelector<HTMLButtonElement>('.user-admin__detail-close')!.click()
      await nextTick()
      await openListedUser(container!, 'Bravo')
      expect(job().value).toBe('Second')
      expect(feedback()).toBeNull()
    })

    it('does not carry a delayed profile receipt into a reopened drawer', async () => {
      const base = createApiImplementation(callLog)
      let release!: () => void
      apiFetchMock.mockImplementation(async (input: unknown, init?: RequestInit) => {
        if (String(input).endsWith('/profile')) await new Promise<void>(resolve => { release = resolve })
        return base(input, init)
      })
      onTestFinished(() => release?.())
      const save = await edit('Bravo', 'Delayed')
      save.click()
      await waitForCondition(() => !!release)
      container!.querySelector<HTMLButtonElement>('.user-admin__detail-close')!.click()
      await nextTick()
      await openListedUser(container!, 'Bravo')
      expect(disabledCount()).toBe(6)
      release()
      await waitForCondition(() => disabledCount() === 0)
      expect(job().value).toBe('Delayed')
      expect(feedback()).toBeNull()
      expect(callLog.filter(url => url.endsWith('/profile'))).toHaveLength(1)
    })

    it('restores the draft after failure and keeps it locked through the retry readback', async () => {
      const save = await edit('Bravo', 'Retry')
      apiFetchMock.mockResolvedValueOnce(createJsonResponse({ ok: false }, 503))
      save.click()
      await flushUi(20)
      expect(disabledCount()).toBe(0)
      expect(job().value).toBe('Retry')
      expect(save.disabled).toBe(false)
      expect(feedback()?.getAttribute('role')).toBe('alert')
      expect(feedback()?.textContent?.trim()).toBe('请刷新确认保存结果')

      const base = createApiImplementation(callLog)
      let release: (() => void) | undefined
      apiFetchMock.mockImplementation(async (input: unknown, init?: RequestInit) => {
        if (new URL(String(input), 'http://localhost').pathname === '/api/admin/users') {
          await new Promise<void>(resolve => { release = resolve })
        }
        return base(input, init)
      })
      save.click()
      await waitForCondition(() => !!release)
      expect(disabledCount()).toBe(6)
      expect(feedback()).toBeNull()
      release!()
      await waitForCondition(() => container?.textContent?.includes('用户资料已更新') ?? false)
      expect(disabledCount()).toBe(0)
      expect(job().value).toBe('Retry')
      expect(feedback()?.textContent?.trim()).toBe('资料已保存')
    })
  })

  it.each([
    { query: '', result: 'ok' },
    { query: '?userId=user-1', result: 'ok' },
    { query: '?userId=user-1&source=directory-sync', result: 'ok' },
    { query: '?userId=user-1', result: 'empty' },
    { query: '?userId=user-1', result: 'error' },
  ])('keeps a new selection through a late profile list refresh ($query, $result)', async ({ query, result }) => {
    window.history.replaceState({}, '', '/admin/users' + query)
    app = createApp(UserManagementView)
    registerRouterLink(app, true)
    app.mount(container!)
    await flushUi(20)
    if (!query) await openListedUser(container!, 'Alpha')
    const heading = () => container!.querySelector('[data-testid="selected-user-heading"]')!.textContent
    const job = () => container!.querySelector<HTMLInputElement>('input[placeholder="岗位，可留空"]')!
    const fill = async (value: string) => {
      job().value = value
      job().dispatchEvent(new Event('input', { bubbles: true }))
      await flushUi()
    }
    expect(heading()).toContain('Alpha')
    await fill('First')
    const base = createApiImplementation(callLog)
    let release: (() => void) | undefined
    apiFetchMock.mockImplementation(async (input: unknown, init?: RequestInit) => {
      if (!release && new URL(String(input), 'http://localhost').pathname === '/api/admin/users') {
        await new Promise<void>(resolve => { release = resolve })
        if (result === 'error') return createJsonResponse({ ok: false }, 503)
        if (result === 'empty') return createJsonResponse({ ok: true, data: { items: [], total: 0 } })
      }
      return base(input, init)
    })
    findButtonByText(container!, '保存资料').click()
    await waitForCondition(() => !!release)
    container!.querySelector<HTMLButtonElement>('.user-admin__detail-close')!.click()
    await openListedUser(container!, 'Bravo')
    await fill('Second')
    expect(heading()).toContain('Bravo')
    release!()
    await flushUi(20)
    expect(heading()).toContain('Bravo')
    expect(job().value).toBe('Second')
    expect(findButtonByText(container!, '保存资料').disabled).toBe(false)
    expect(container!.querySelector('.user-admin__status--error')).toBeNull()

    findButtonByText(container!, '保存资料').click()
    await waitForCondition(() => container?.textContent?.includes('用户资料已更新') ?? false)
    expect(heading()).toContain('Bravo')
    expect(job().value).toBe('Second')
  })

  it('still clears the saved member when missing from the refreshed list', async () => {
    window.history.replaceState({}, '', '/admin/users?userId=user-1')
    app = createApp(UserManagementView)
    registerRouterLink(app, true)
    app.mount(container!)
    await flushUi(20)
    const job = container!.querySelector<HTMLInputElement>('input[placeholder="岗位，可留空"]')!
    job.value = 'First'
    job.dispatchEvent(new Event('input', { bubbles: true }))
    await flushUi()
    const base = createApiImplementation(callLog)
    apiFetchMock.mockImplementation((input: unknown, init?: RequestInit) => {
      if (new URL(String(input), 'http://localhost').pathname === '/api/admin/users') {
        return Promise.resolve(createJsonResponse({ ok: true, data: { items: [], total: 0 } }))
      }
      return base(input, init)
    })
    findButtonByText(container!, '保存资料').click()
    await waitForCondition(() => !container!.querySelector('[data-testid="selected-user-heading"]'))
    expect(container!.querySelector('.user-admin__user-body')).toBeNull()
  })

  it('can update user mobile profile and persist the refreshed detail snapshot', async () => {
    app = createApp(UserManagementView)
    registerRouterLink(app)
    app.mount(container!)
    await flushUi(20)

    const bravoRow = findUserRow(container!, 'Bravo')
    const bravoDetailButton = Array.from(bravoRow.querySelectorAll('button')).find((candidate) => candidate.textContent?.includes('Bravo'))
    if (!(bravoDetailButton instanceof HTMLButtonElement)) {
      throw new Error('Bravo detail button not found')
    }
    bravoDetailButton.click()
    await waitForCondition(() => container!.querySelector('input[placeholder="手机号，可留空"]') !== null)

    const inputs = Array.from(container!.querySelectorAll('input[type="text"]'))
    const mobileInput = inputs.find((candidate) => (candidate as HTMLInputElement).placeholder === '手机号，可留空')
    if (!(mobileInput instanceof HTMLInputElement)) {
      throw new Error('Profile mobile input not found')
    }

    mobileInput.value = '13800138000'
    mobileInput.dispatchEvent(new Event('input', { bubbles: true }))
    await flushUi()

    findButtonByText(container!, '保存资料').click()
    await waitForCondition(() => apiFetchMock.mock.calls.some((args) => String(args[0]) === '/api/admin/users/user-2/profile'))

    const profileCall = apiFetchMock.mock.calls.find((args) => String(args[0]) === '/api/admin/users/user-2/profile')
    if (!profileCall) throw new Error('Profile update request not found')
    expect(JSON.parse(String((profileCall[1] as RequestInit | undefined)?.body))).toEqual({
      mobile: '13800138000',
      expectedMobile: null,
    })

    await waitForCondition(() => container?.textContent?.includes('用户资料已更新') ?? false)
    expect(container?.textContent).toContain('手机号：13800138000')
  })

  it.each(['keep', 'clear'])('respects the department edit when saving a position from an older member form (%s)', async action => {
    const state = createApiState()
    const bravo = state.find(user => user.id === 'user-2')!
    apiFetchMock.mockImplementation(createApiImplementation(callLog, state))
    app = createApp(UserManagementView)
    registerRouterLink(app)
    app.mount(container!)
    await flushUi(20)
    await openListedUser(container!, 'Bravo')
    const department = container!.querySelector<HTMLInputElement>('input[placeholder="部门，可留空"]')!
    const position = container!.querySelector<HTMLInputElement>('input[placeholder="岗位，可留空"]')!
    expect(department.value).toBe('Production')
    if (action === 'keep') {
      bravo.department = 'Assembly' // The roster changed after the detail panel opened.
    } else {
      department.value = ''
      department.dispatchEvent(new Event('input', { bubbles: true }))
    }
    position.value = 'Line Lead'
    position.dispatchEvent(new Event('input', { bubbles: true }))
    await flushUi()
    findButtonByText(container!, '保存资料').click()
    await waitForCondition(() => container?.textContent?.includes('用户资料已更新') ?? false)
    const writes = apiFetchMock.mock.calls.filter(([url]) => url === '/api/admin/users/user-2/profile')
    expect(writes.map(([, init]) => readAuthorizationBody(init))).toEqual([{
      mobile: '', position: 'Line Lead',
      expectedMobile: null, ...(action === 'clear' ? { department: '' } : {}),
    }])
    expect(bravo.department).toBe(action === 'clear' ? null : 'Assembly')
    expect(department.value).toBe(bravo.department ?? '')
  })

  it.each(['dated', 'empty', 'clear'])('preserves concurrent hire dates unless intentionally cleared (%s)', async action => {
    const state = createApiState()
    const bravo = state.find(user => user.id === 'user-2')!
    if (action === 'empty') bravo.hireDate = null
    apiFetchMock.mockImplementation(createApiImplementation(callLog, state))
    app = createApp(UserManagementView)
    registerRouterLink(app)
    app.mount(container!)
    await flushUi(20)
    await openListedUser(container!, 'Bravo')
    const hire = container!.querySelector<HTMLInputElement>('input[aria-label="入职日期，可留空"]')!
    const position = container!.querySelector<HTMLInputElement>('input[placeholder="岗位，可留空"]')!
    expect(hire.value).toBe(bravo.hireDate ?? '')
    bravo.hireDate = '2028-02-29'
    if (action === 'clear') {
      hire.value = ''
      hire.dispatchEvent(new Event('input', { bubbles: true }))
    }
    position.value = 'Line Lead'
    position.dispatchEvent(new Event('input', { bubbles: true }))
    await flushUi()
    const writes = () => apiFetchMock.mock.calls.filter(([url]) => url === '/api/admin/users/user-2/profile')
    hire.setCustomValidity('Incomplete date')
    const report = vi.spyOn(hire, 'reportValidity')
    findButtonByText(container!, '保存资料').click()
    await flushUi()
    expect(writes()).toHaveLength(0)
    expect(report).toHaveBeenCalledOnce()
    expect(document.activeElement).toBe(hire)
    hire.setCustomValidity('')
    findButtonByText(container!, '保存资料').click()
    await waitForCondition(() => container?.textContent?.includes('用户资料已更新') ?? false)
    expect(writes().map(([, init]) => readAuthorizationBody(init))).toEqual([{
      mobile: '', position: 'Line Lead',
      expectedMobile: null, ...(action === 'clear' ? { hireDate: '' } : {}),
    }])
    expect(bravo.hireDate).toBe(action === 'clear' ? null : '2028-02-29')
    expect(hire.value).toBe(bravo.hireDate ?? '')
  })

  it.each(['keep', 'empty', 'edit'])('saves only edited name, employee number and position fields (%s)', async action => {
    const state = createApiState()
    const bravo = state.find(user => user.id === 'user-2')!
    if (action === 'empty') Object.assign(bravo, { name: '甲', employeeNo: null, position: null })
    if (action === 'edit') bravo.name = 'Bravo Lin  '
    apiFetchMock.mockImplementation(createApiImplementation(callLog, state))
    app = createApp(UserManagementView)
    registerRouterLink(app)
    app.mount(container!)
    await flushUi(20)
    await openListedUser(container!, bravo.name.trim())
    const field = (label: string) => container!.querySelector<HTMLInputElement>(`.user-admin__panel--detail input[placeholder="${label}"]`)!
    const name = field('姓名')
    const employeeNo = field('员工号，可留空')
    const position = field('岗位，可留空')
    const set = (input: HTMLInputElement, value: string) => {
      input.value = value
      input.dispatchEvent(new Event('input', { bubbles: true }))
    }
    expect([name.value, employeeNo.value, position.value]).toEqual([bravo.name, bravo.employeeNo ?? '', bravo.position ?? ''])
    if (action === 'edit') {
      set(name, '  Bravo Lin  ')
      set(employeeNo, '')
      set(position, '')
    } else {
      Object.assign(bravo, { name: 'Bravo Liu', employeeNo: 'E-301', position: 'Supervisor' })
      set(name, 'Temporary')
      set(name, action === 'empty' ? '甲' : 'Bravo')
    }
    set(field('部门，可留空'), '')
    await flushUi()
    findButtonByText(container!, '保存资料').click()
    await waitForCondition(() => container?.textContent?.includes('用户资料已更新') ?? false)
    const writes = apiFetchMock.mock.calls.filter(([url]) => url === '/api/admin/users/user-2/profile')
    expect(writes.map(([, init]) => readAuthorizationBody(init))).toEqual([{
      mobile: '', expectedMobile: null, department: '',
      ...(action === 'edit' ? { name: 'Bravo Lin', employeeNo: '', position: '' } : {}),
    }])
    expect([name.value, employeeNo.value, position.value]).toEqual(
      action === 'edit' ? ['Bravo Lin', '', ''] : ['Bravo Liu', 'E-301', 'Supervisor'],
    )
  })

  it('can update attendance HR profile fields from the user detail panel', async () => {
    app = createApp(UserManagementView)
    registerRouterLink(app)
    app.mount(container!)
    await flushUi(20)

    const bravoRow = findUserRow(container!, 'Bravo')
    const bravoDetailButton = Array.from(bravoRow.querySelectorAll('button')).find((candidate) => candidate.textContent?.includes('Bravo'))
    if (!(bravoDetailButton instanceof HTMLButtonElement)) {
      throw new Error('Bravo detail button not found')
    }
    bravoDetailButton.click()
    await waitForCondition(() => callLog.includes('/api/admin/users/user-2/access'))
    const detailPanel = () => container!.querySelector('.user-admin__panel--detail') as HTMLElement | null
    await waitForCondition(() => detailPanel()?.textContent?.includes('员工号：E-2002') ?? false)
    expect(detailPanel()?.textContent).toContain('部门：Production')

    const inputs = Array.from(container!.querySelectorAll('input'))
    const employeeNoInput = inputs.find((candidate) => (candidate as HTMLInputElement).placeholder === '员工号，可留空')
    const departmentInput = inputs.find((candidate) => (candidate as HTMLInputElement).placeholder === '部门，可留空')
    const positionInput = inputs.find((candidate) => (candidate as HTMLInputElement).placeholder === '岗位，可留空')
    const hireDateInput = inputs.find((candidate) => (candidate as HTMLInputElement).getAttribute('aria-label') === '入职日期，可留空')
    if (!(employeeNoInput instanceof HTMLInputElement) || !(departmentInput instanceof HTMLInputElement) || !(positionInput instanceof HTMLInputElement) || !(hireDateInput instanceof HTMLInputElement)) {
      throw new Error('HR profile inputs not found')
    }

    employeeNoInput.value = 'E-2026-009'
    employeeNoInput.dispatchEvent(new Event('input', { bubbles: true }))
    departmentInput.value = 'Assembly'
    departmentInput.dispatchEvent(new Event('input', { bubbles: true }))
    positionInput.value = 'Line Lead'
    positionInput.dispatchEvent(new Event('input', { bubbles: true }))
    hireDateInput.value = '2026-05-29'
    hireDateInput.dispatchEvent(new Event('input', { bubbles: true }))
    await flushUi()

    findButtonByText(container!, '保存资料').click()
    await waitForCondition(() => apiFetchMock.mock.calls.some((args) => String(args[0]) === '/api/admin/users/user-2/profile'))

    const profileCall = apiFetchMock.mock.calls.find((args) => String(args[0]) === '/api/admin/users/user-2/profile')
    if (!profileCall) throw new Error('Profile update request not found')
    expect(JSON.parse(String((profileCall[1] as RequestInit | undefined)?.body))).toEqual({
      mobile: '',
      employeeNo: 'E-2026-009',
      department: 'Assembly',
      position: 'Line Lead',
      hireDate: '2026-05-29',
      expectedMobile: null,
    })

    await waitForCondition(() => container?.textContent?.includes('员工号：E-2026-009') ?? false)
    expect(container?.textContent).toContain('部门：Assembly')
    expect(container?.textContent).toContain('岗位：Line Lead')
    expect(container?.textContent).toContain('入职：2026-05-29')
    const fields = detailPanel()!.querySelectorAll('.user-admin__profile-summary > span')
    expect(Array.from(fields, (field) => field.textContent)).toEqual([
      '员工号：E-2026-009', '部门：Assembly', '岗位：Line Lead', '入职：2026-05-29',
    ])
  })

  it('refreshes and surfaces the latest mobile when a PROFILE_MOBILE_CONFLICT happens', async () => {
    const state = createApiState()
    const bravo = state.find((user) => user.id === 'user-2')
    if (!bravo) throw new Error('Bravo fixture not found')
    apiFetchMock.mockImplementation(createApiImplementation(callLog, state))

    app = createApp(UserManagementView)
    registerRouterLink(app)
    app.mount(container!)
    await flushUi(20)

    const bravoRow = findUserRow(container!, 'Bravo')
    const bravoDetailButton = Array.from(bravoRow.querySelectorAll('button')).find((candidate) => candidate.textContent?.includes('Bravo'))
    if (!(bravoDetailButton instanceof HTMLButtonElement)) {
      throw new Error('Bravo detail button not found')
    }
    bravoDetailButton.click()
    await waitForCondition(() => container!.querySelector('input[placeholder="手机号，可留空"]') !== null)

    const inputs = Array.from(container!.querySelectorAll('input[type="text"]'))
    const mobileInput = inputs.find((candidate) => (candidate as HTMLInputElement).placeholder === '手机号，可留空')
    if (!(mobileInput instanceof HTMLInputElement)) {
      throw new Error('Profile mobile input not found')
    }
    mobileInput.value = '13800000000'
    mobileInput.dispatchEvent(new Event('input', { bubbles: true }))
    await flushUi()

    // Simulate a concurrent backend edit landing right before our PATCH lands.
    bravo.mobile = '13999999999'
    apiFetchMock.mockImplementationOnce(async (input) => {
      callLog.push(String(input))
      return createJsonResponse({
        ok: false,
        error: {
          code: 'PROFILE_MOBILE_CONFLICT',
          message: 'User mobile changed before update was applied',
        },
      }, 409)
    })

    const accessCallsBefore = callLog.filter((url) => url === '/api/admin/users/user-2/access').length
    findButtonByText(container!, '保存资料').click()

    await waitForCondition(() => container?.textContent?.includes('用户手机号已被其他操作更新为 13999999999') ?? false)

    expect(container?.textContent).not.toContain('用户资料已更新')
    expect(container?.textContent).toContain('手机号：13999999999')
    expect(container!.querySelector('[data-testid="profile-save-feedback"]')?.textContent?.trim()).toBe('手机号已变更，请核对')
    const accessCallsAfter = callLog.filter((url) => url === '/api/admin/users/user-2/access').length
    expect(accessCallsAfter).toBeGreaterThan(accessCallsBefore)
  })

  it('falls back to a generic message when the post-conflict access refresh fails', async () => {
    const state = createApiState()
    const bravo = state.find((user) => user.id === 'user-2')
    if (!bravo) throw new Error('Bravo fixture not found')
    apiFetchMock.mockImplementation(createApiImplementation(callLog, state))

    app = createApp(UserManagementView)
    registerRouterLink(app)
    app.mount(container!)
    await flushUi(20)

    const bravoRow = findUserRow(container!, 'Bravo')
    const bravoDetailButton = Array.from(bravoRow.querySelectorAll('button')).find((candidate) => candidate.textContent?.includes('Bravo'))
    if (!(bravoDetailButton instanceof HTMLButtonElement)) {
      throw new Error('Bravo detail button not found')
    }
    bravoDetailButton.click()
    await waitForCondition(() => container!.querySelector('input[placeholder="手机号，可留空"]') !== null)

    const inputs = Array.from(container!.querySelectorAll('input[type="text"]'))
    const mobileInput = inputs.find((candidate) => (candidate as HTMLInputElement).placeholder === '手机号，可留空')
    if (!(mobileInput instanceof HTMLInputElement)) {
      throw new Error('Profile mobile input not found')
    }
    mobileInput.value = '13800000000'
    mobileInput.dispatchEvent(new Event('input', { bubbles: true }))
    await flushUi()

    // Backend reports a CAS conflict…
    apiFetchMock.mockImplementationOnce(async (input) => {
      callLog.push(String(input))
      return createJsonResponse({
        ok: false,
        error: {
          code: 'PROFILE_MOBILE_CONFLICT',
          message: 'User mobile changed before update was applied',
        },
      }, 409)
    })
    // …and the follow-up access GET also fails, so the view can't confirm the
    // true latest value. The UI must NOT advertise a stale mobile as "latest".
    apiFetchMock.mockImplementationOnce(async (input) => {
      callLog.push(String(input))
      return createJsonResponse({
        ok: false,
        error: { code: 'USER_ACCESS_FAILED', message: 'downstream unavailable' },
      }, 500)
    })

    findButtonByText(container!, '保存资料').click()
    await waitForCondition(() => container?.textContent?.includes('用户手机号已被其他操作更新，请刷新后重试') ?? false)

    expect(container?.textContent).not.toContain('用户手机号已被其他操作更新为')
    expect(container!.querySelector('[data-testid="profile-save-feedback"]')?.textContent?.trim()).toBe('手机号已变更，请刷新')
    expect(container?.textContent).not.toContain('用户资料已更新')
  })

  it('keeps field labels, account rules and actions available in both single-user forms', async () => {
    await mountMembers()
    for (const mode of ['创建用户', '邀请用户']) {
      findButtonByText(container!, mode).click()
      await flushUi()
      const panel = container!.querySelector<HTMLElement>('.user-admin__panel--create')!
      expect(Array.from(panel.querySelectorAll('h3'), heading => heading.textContent?.trim()))
        .toEqual(['基本信息', '组织与考勤', '账号与权限'])
      const fields = panel.querySelectorAll<HTMLInputElement | HTMLSelectElement>('.onboarding-fields input, .onboarding-fields select')
      expect(fields).toHaveLength(14)
      for (const field of fields) {
        expect(field.labels?.[0]?.textContent?.trim()).toBeTruthy()
      }
      expect(panel.querySelector('input[type="email"]')?.hasAttribute('required')).toBe(mode === '邀请用户')
      for (const rule of ['login-name', 'password']) {
        const hint = panel.querySelector<HTMLElement>(`[data-create-user-rule="${rule}"]`)!
        expect(hint.id).toBeTruthy()
        expect(panel.querySelector(`input[aria-describedby~="${hint.id}"]`)).toBeTruthy()
      }
      const footer = panel.querySelector<HTMLElement>('footer')!
      expect(footer.textContent).toContain(mode === '邀请用户' ? '生成邀请' : '确认创建')
      const scroll = panel.querySelector<HTMLElement>('.onboarding-scroll')!
      expect(scroll.scrollTop).toBe(0)
      scroll.scrollTop = 320
      findButtonByText(footer, '取消').click()
      await flushUi()
      expect(container!.querySelector('.user-admin__modal--open')).toBeNull()
    }
  })

  it('keeps role setup simple and saves only reusable template fields', async () => {
    await mountMembers()
    findButtonByText(container!, '创建用户').click()
    await flushUi()
    const panel = container!.querySelector<HTMLElement>('.user-admin__panel--create')!
    expect(panel.querySelector<HTMLDetailsElement>('.user-admin__advanced')?.open).toBe(false)
    expect(panel.textContent).not.toContain('预设模式')
    const set = (input: HTMLInputElement, value: string) => {
      input.value = value
      input.dispatchEvent(new Event('input', { bubbles: true }))
    }
    const details = panel.querySelector<HTMLDetailsElement>('details.templates')!
    details.open = true
    details.dispatchEvent(new Event('toggle'))
    await flushUi()
    set(panel.querySelector<HTMLInputElement>('[placeholder="请输入姓名"]')!, 'Private Name')
    set(panel.querySelector<HTMLInputElement>('[autocomplete="new-password"]')!, 'Private-Password')
    const position = panel.querySelector<HTMLInputElement>('[list="create-position-options"]')!
    set(position, '质检')
    set(details.querySelector('input')!, '新员工')
    await flushUi()
    findButtonByText(details, '保存新模板').click()
    await flushUi()
    const key = 'metasheet:user-onboarding:' + JSON.stringify(['admin-actor', ''])
    try {
      const saved = localStorage.getItem(key)!
      expect(saved).toContain('质检')
      expect(saved).not.toMatch(/Private|password|hireDate|email/i)
      set(position, '')
      findButtonByText(details, '套用模板').click()
      await flushUi()
      expect(position.value).toBe('质检')
      findButtonByText(details, '删除模板').click()
      await flushUi()
      expect(JSON.parse(localStorage.getItem(key)!)).toEqual([])
    } finally { localStorage.removeItem(key) }
  })

  it('keeps uncertain account creation receipts out of the failed-row download', async () => {
    const fallback = createApiImplementation(callLog)
    let writes = 0
    apiFetchMock.mockImplementation(async (input: unknown, init?: RequestInit) => {
      if (String(input) === '/api/admin/users' && init?.method === 'POST') {
        writes++
        if (writes === 1) return createJsonResponse({ ok: false, error: { code: 'USER_CREATE_FAILED', message: 'snapshot read failed' } }, 500)
        if (writes === 2) throw new Error('connection lost')
        return createJsonResponse({ ok: false, error: { code: 'LOGIN_ALIAS_CONFLICT' } }, 409)
      }
      return fallback(input, init)
    })
    await mountMembers()
    findButtonByText(container!, '邀请用户').click()
    await flushUi()
    findButtonByText(container!, '批量导入').click()
    await uploadCsv('batch-import-file', '邮箱,岗位\nreview@example.test,质检\nlost@example.test,质检\nconflict@example.test,质检', 'users.csv')
    findButtonByText(container!, '确认导入').click()
    await flushUi()
    container!.querySelector<HTMLButtonElement>('[data-testid="batch-create-confirm"]')!.click()
    await waitForCondition(() => !!container!.querySelector('[data-testid="batch-import-report"]'))
    const report = container!.querySelector('[data-testid="batch-import-report"]')!
    expect(writes).toBe(3)
    expect(report.textContent).toContain('成功 0，失败 1，待核对 2')
    expect(report.textContent?.match(/请先核对成员列表/g)).toHaveLength(2)
    expect(report.textContent).not.toContain('snapshot read failed')
    findButtonByText(container!, '下载失败行').click()
    expect(createdBlobParts.join('')).toContain('conflict@example.test')
    expect(createdBlobParts.join('')).not.toMatch(/review@example|lost@example/)
  })

  it.each([
    ['下载 CSV 模板', 'enabled'],
    ['导出以便修改', 'enabled'],
    ['下载 CSV 模板', 'disabled'],
    ['下载 CSV 模板', 'retry'],
    ['下载 CSV 模板', 'switched'],
    ['导出以便修改', 'switched'],
  ])('waits for the OpenID capability before %s (%s)', async (label, scenario) => {
    const base = createApiImplementation(callLog)
    let release!: () => void
    const pending = new Promise<void>(resolve => { release = resolve })
    onTestFinished(release)
    let reads = 0
    apiFetchMock.mockImplementation(async (input: unknown, init?: RequestInit) => {
      if (String(input) !== '/api/admin/access-presets') return base(input, init)
      reads++
      await pending
      if (reads === 1 && scenario === 'retry') return createJsonResponse({ ok: false }, 503)
      return createJsonResponse({ ok: true, data: {
        items: [], capabilities: { explicitNamespaceAdmission: true, dingTalkOpenIdReview: scenario !== 'disabled' },
      } })
    })
    await mountMembers()
    if (label === '下载 CSV 模板') {
      findButtonByText(container!, '邀请用户').click()
      await flushUi()
      findButtonByText(container!, '批量导入').click()
      await flushUi()
    }
    findButtonByText(container!, label).click()
    await flushUi(20)
    expect(reads).toBe(1)
    expect(clickedAnchors).toEqual([])
    if (scenario === 'switched') {
      localStorage.setItem('auth_token', 'different-test-admin')
      notifyAuthPrincipalChange()
    }
    release()
    await flushUi(20)
    if (scenario === 'switched' || scenario === 'retry') {
      expect(clickedAnchors).toEqual([])
      if (scenario === 'switched') return
      findButtonByText(container!, label).click()
    }
    await waitForCondition(() => clickedAnchors.length === 1)
    const headers = createdBlobParts.join('').split('\n')[0].split(',')
    expect(headers.includes('钉钉 OpenID')).toBe(scenario !== 'disabled')
    expect(reads).toBe(scenario === 'retry' ? 2 : 1)
  })

  it('shares a pending access preset retry with subsequent retries and the template', async () => {
    const base = createApiImplementation(callLog)
    let release!: () => void
    const pending = new Promise<void>(resolve => { release = resolve })
    onTestFinished(release)
    let reads = 0
    apiFetchMock.mockImplementation(async (input: unknown, init?: RequestInit) => {
      if (String(input) !== '/api/admin/access-presets') return base(input, init)
      if (++reads === 1) return createJsonResponse({ ok: false }, 503)
      await pending
      return createJsonResponse({ ok: true, data: {
        items: [], capabilities: { explicitNamespaceAdmission: true, dingTalkOpenIdReview: true },
      } })
    })
    await mountMembers()
    findButtonByText(container!, '邀请用户').click()
    await flushUi()
    const retry = findButtonByText(container!, '重试加载')
    retry.click()
    retry.click()
    findButtonByText(container!, '批量导入').click()
    await flushUi()
    findButtonByText(container!, '下载 CSV 模板').click()
    await flushUi(20)
    expect(reads).toBe(2)
    expect(clickedAnchors).toEqual([])
    release()
    await waitForCondition(() => clickedAnchors.length === 1)
    expect(createdBlobParts.join('').split('\n')[0].split(',')[13]).toBe('钉钉 OpenID')
  })

  it.each([
    ['下载 CSV 模板', 'fail'],
    ['导出以便修改', 'fail'],
    ['下载 CSV 模板', 'success'],
    ['导出以便修改', 'success'],
  ])('checks the newest access preset retry for %s (%s)', async (label, result) => {
    const base = createApiImplementation(callLog)
    let release!: () => void
    const pending = new Promise<void>(resolve => { release = resolve })
    onTestFinished(release)
    let reads = 0
    let finishRetry!: () => void
    const retry = new Promise<void>(resolve => { finishRetry = resolve })
    onTestFinished(finishRetry)
    let hold = false
    let waiting = false
    const template = label === '下载 CSV 模板'
    apiFetchMock.mockImplementation(async (input: unknown, init?: RequestInit) => {
      const url = new URL(String(input), 'http://localhost')
      if (url.pathname === '/api/admin/access-presets') {
        if (++reads === 1) return createJsonResponse({ ok: true, data: { items: [] } })
        if (result === 'fail') return createJsonResponse({ ok: false }, 503)
        await retry
        return createJsonResponse({ ok: true, data: {
          items: [], capabilities: { explicitNamespaceAdmission: true, dingTalkOpenIdReview: true },
        } })
      }
      if (hold && url.pathname === (template ? '/api/admin/roles' : '/api/admin/users')) {
        waiting = true
        await pending
      }
      return base(input, init)
    })
    await mountMembers()
    if (template) {
      findButtonByText(container!, '邀请用户').click()
      await flushUi()
      findButtonByText(container!, '批量导入').click()
      await flushUi()
    }
    hold = true
    findButtonByText(container!, label).click()
    await waitForCondition(() => waiting)
    findButtonByText(container!, template ? '单个邀请' : '邀请用户').click()
    await flushUi()
    findButtonByText(container!, '重试加载').click()
    await flushUi(20)
    expect(reads).toBe(2)
    expect(clickedAnchors).toEqual([])
    release()
    await flushUi(20)
    expect(clickedAnchors).toEqual([])
    finishRetry()
    if (result === 'success') {
      await waitForCondition(() => clickedAnchors.length === 1)
      expect(createdBlobParts.join('').split('\n')[0].split(',')[template ? 13 : 7]).toBe('钉钉 OpenID')
    }
  })

  it('fails closed for a populated OpenID column when the review capability is absent', async () => {
    await mountMembers()
    findButtonByText(container!, '邀请用户').click()
    await flushUi()
    findButtonByText(container!, '批量导入').click()
    await flushUi()
    await uploadCsv('batch-import-file', '姓名,邮箱,钉钉 OpenID\n示例,only@example.test,Imported-next', 'old.csv')
    expect(container!.textContent).toContain('钉钉身份复核未开启')
    expect(container!.querySelector('[data-testid="openid-reviews"]')).toBeNull()
    expect(findButtonByText(container!, '确认导入').disabled).toBe(true)
    expect(apiFetchMock.mock.calls.some(([, init]) => String(init?.body).includes('Imported-next'))).toBe(false)
  })

  it.each(['batch-import-file', 'reimport-file'])('isolates OpenID rows from ordinary writes via %s', async testId => {
    const base = createApiImplementation(callLog)
    apiFetchMock.mockImplementation((input: unknown, init?: RequestInit) => {
      if (String(input) === '/api/admin/access-presets') {
        return Promise.resolve(createJsonResponse({ ok: true, data: {
          items: [], capabilities: { explicitNamespaceAdmission: true, dingTalkOpenIdReview: true },
        } }))
      }
      return base(input, init)
    })
    await mountMembers()
    if (testId === 'batch-import-file') {
      findButtonByText(container!, '邀请用户').click()
      await flushUi()
      findButtonByText(container!, '批量导入').click()
      await flushUi()
      findButtonByText(container!, '下载 CSV 模板').click()
      await flushUi(20)
      expect(createdBlobParts.join('')).toContain('钉钉 OpenID')
    } else {
      findButtonByText(container!, '导入更新').click()
      await flushUi()
    }
    await uploadCsv(testId, 'email,openId,钉钉 OpenID\nonly@example.test,Duplicate-next,Imported-next', 'duplicate.csv')
    expect(container!.textContent).toContain('用户 ID 列重复')
    await uploadCsv(testId, 'email,roleId,钉钉 OpenID\nonly@example.test,admin,Imported-next', 'review.csv')
    expect(container!.textContent).not.toContain('用户 ID 列重复')
    expect(container!.querySelector('[data-testid="openid-reviews"]')?.textContent).toContain('only@example.test')
    expect(container!.textContent).not.toContain('Imported-next')
    expect(findButtonByText(container!, testId === 'batch-import-file' ? '确认导入' : '预览差异').disabled).toBe(true)
    await uploadCsv(testId, 'userId,email,department,钉钉 OpenID\nuser-1,,,Imported-next\n,ALPHA@example.com,更新部门,', 'mixed.csv')
    const reviews = container!.querySelector('[data-testid="openid-reviews"]')
    expect(reviews?.textContent?.match(/同一成员或 OpenID 在表内重复/g)).toHaveLength(2)
    expect(reviews?.querySelector('button')).toBeNull()
    expect(findButtonByText(container!, testId === 'batch-import-file' ? '确认导入' : '预览差异').disabled).toBe(true)
    const before = apiFetchMock.mock.calls.length
    await uploadCsv(testId, 'userId,email,钉钉 OpenID\n,offpage@example.test,Imported-next\noffpage-id,,', 'unknown.csv')
    const unresolved = container!.querySelector('[data-testid="openid-reviews"]')
    expect(unresolved?.textContent?.match(/请补齐邮箱或用户 ID/g)).toHaveLength(2)
    expect(unresolved?.querySelector('button')).toBeNull()
    expect(findButtonByText(container!, testId === 'batch-import-file' ? '确认导入' : '预览差异').disabled).toBe(true)
    expect(apiFetchMock.mock.calls).toHaveLength(before)
    await uploadCsv(testId, 'email,钉钉 OpenID\nnormal@example.test,', 'regular.csv')
    expect(container!.querySelector('[data-testid="openid-reviews"]')).toBeNull()
    expect(apiFetchMock.mock.calls.some(([, init]) => String(init?.body).includes('Imported-next'))).toBe(false)
  })

  it('submits extended workbook fields through the confirmed account creation flow', async () => {
    await mountMembers()
    findButtonByText(container!, '邀请用户').click()
    await flushUi()
    findButtonByText(container!, '批量导入').click()
    await uploadCsv('batch-import-file', '姓名,邮箱,岗位,员工号,入职日期,所属组织,分配角色\n林岚,lin@example.test,质检,007,2026-12-08,org-alpha,CRM 管理员', '用户.csv')
    findButtonByText(container!, '确认导入').click()
    await flushUi()
    const writes = () => apiFetchMock.mock.calls.filter(([url, init]) => String(url) === '/api/admin/users' && (init as RequestInit)?.method === 'POST')
    expect(container!.querySelector('[data-testid="batch-create-target"]')?.textContent).toContain('所属组织')
    expect(writes()).toHaveLength(0)
    container!.querySelector<HTMLButtonElement>('[data-testid="batch-create-confirm"]')!.click()
    await waitForCondition(() => writes().length === 1)
    expect(JSON.parse(String((writes()[0][1] as RequestInit).body))).toEqual({
      email: 'lin@example.test', name: '林岚', position: '质检', employeeNo: '007', hireDate: '2026-12-08', attendanceOrgId: 'org-alpha',
      onboardingMode: 'create', role: 'user', roleId: 'crm_admin', admissionNamespaces: [],
    })
  })

  it('creates a no-email user with username/mobile and surfaces temporary-password onboarding', async () => {
    app = createApp(UserManagementView)
    registerRouterLink(app, true)
    app.mount(container!)
    await flushUi(20)

    const inputs = Array.from(container!.querySelectorAll('.user-admin__panel--create input'))
    const nameInput = inputs.find((candidate) => candidate.getAttribute('placeholder') === '请输入姓名') as HTMLInputElement | undefined
    const usernameInput = inputs.find((candidate) => candidate.getAttribute('aria-label') === '登录名（可选）') as HTMLInputElement | undefined
    const mobileInput = inputs.find((candidate) => candidate.getAttribute('placeholder') === '请输入手机号') as HTMLInputElement | undefined
    const employeeNoInput = inputs.find((candidate) => candidate.getAttribute('placeholder') === '例如 00128') as HTMLInputElement | undefined
    const departmentInput = inputs.find((candidate) => candidate.getAttribute('placeholder') === '选择或输入部门') as HTMLInputElement | undefined
    const positionInput = inputs.find((candidate) => candidate.getAttribute('placeholder') === '选择或输入岗位') as HTMLInputElement | undefined
    const hireDateInput = inputs.find((candidate) => candidate.getAttribute('aria-label') === '入职日期（可选）') as HTMLInputElement | undefined
    const groupSelect = container!.querySelector<HTMLSelectElement>('select[aria-label="考勤组（可选）"]')
    const shiftSelect = container!.querySelector<HTMLSelectElement>('select[aria-label="默认班次（可选）"]')
    const shiftStartDateInput = inputs.find((candidate) => candidate.getAttribute('aria-label') === '默认班次生效日期（可选）') as HTMLInputElement | undefined
    if (
      !nameInput
      || !usernameInput
      || !mobileInput
      || !employeeNoInput
      || !departmentInput
      || !positionInput
      || !hireDateInput
      || !groupSelect
      || !shiftSelect
      || !shiftStartDateInput
    ) {
      throw new Error('Create-user form inputs not found')
    }

    nameInput.value = '林岚'
    nameInput.dispatchEvent(new Event('input', { bubbles: true }))
    usernameInput.value = 'linlan'
    usernameInput.dispatchEvent(new Event('input', { bubbles: true }))
    mobileInput.value = '13900001234'
    mobileInput.dispatchEvent(new Event('input', { bubbles: true }))
    employeeNoInput.value = 'E-2026-010'
    employeeNoInput.dispatchEvent(new Event('input', { bubbles: true }))
    departmentInput.value = 'Assembly'
    departmentInput.dispatchEvent(new Event('input', { bubbles: true }))
    positionInput.value = 'Operator'
    positionInput.dispatchEvent(new Event('input', { bubbles: true }))
    hireDateInput.value = '2026-05-29'
    hireDateInput.dispatchEvent(new Event('input', { bubbles: true }))
    await setSelectValue(groupSelect, '11111111-1111-4111-8111-111111111111')
    await setSelectValue(shiftSelect, '22222222-2222-4222-8222-222222222222')
    expect(shiftStartDateInput.value).toBe('2026-05-29')
    shiftStartDateInput.value = '2026-06-01'
    shiftStartDateInput.dispatchEvent(new Event('input', { bubbles: true }))
    await flushUi(2)

    await waitForCondition(() => !findButtonByText(container!, '确认创建').disabled)
    findButtonByText(container!, '确认创建').click()
    await confirmAdminAuthorization(container!)
    await waitForCondition(() => apiFetchMock.mock.calls.some((args) => String(args[0]) === '/api/admin/users' && (args[1] as RequestInit | undefined)?.method === 'POST'))
    await flushUi(8)

    const createCall = apiFetchMock.mock.calls.find((args) => String(args[0]) === '/api/admin/users' && (args[1] as RequestInit | undefined)?.method === 'POST')
    if (!createCall) throw new Error('Create-user request not found')
    expect(JSON.parse(String((createCall[1] as RequestInit | undefined)?.body))).toEqual({
      onboardingMode: 'create',
      name: '林岚',
      email: '',
      username: 'linlan',
      mobile: '13900001234',
      employeeNo: 'E-2026-010',
      department: 'Assembly',
      position: 'Operator',
      hireDate: '2026-05-29',
      attendanceGroupId: '11111111-1111-4111-8111-111111111111',
      defaultShiftId: '22222222-2222-4222-8222-222222222222',
      defaultShiftStartDate: '2026-06-01',
      role: 'user',
      isActive: true,
      admissionNamespaces: [],
    })
    expect(container?.textContent).toContain('用户已创建')
    expect(container?.textContent).toContain('新用户临时密码：Temp#123456')
    expect(container?.textContent).toContain('账号：linlan')
    const nextStep = container!.querySelector<HTMLElement>('[data-attendance-onboarding-next-step]')
    expect(nextStep).toBeTruthy()
    expect(nextStep?.textContent).toContain('下一步：补齐考勤配置')
    expect(nextStep?.textContent).toContain('林岚 · 员工号 E-2026-010 · Assembly · Operator · 入职 2026-05-29')
    const nextStepLinks = Array.from(nextStep!.querySelectorAll<HTMLAnchorElement>('a')).map(link => ({
      text: link.textContent?.trim(),
      href: link.getAttribute('href'),
    }))
    expect(nextStepLinks).toEqual([
      {
        text: '考勤组成员',
        href: '/attendance?tab=admin&section=attendance-admin-groups&userId=user-created&q=E-2026-010',
      },
      {
        text: '班次分配',
        href: '/attendance?tab=admin&section=attendance-admin-assignments&userId=user-created&q=E-2026-010',
      },
      {
        text: '审批流',
        href: '/attendance?tab=admin&section=attendance-admin-approval-flows&userId=user-created&q=E-2026-010',
      },
    ])
    expect(container?.textContent).not.toContain('首次设置密码链接：')
  })

  describe('create-user validation copy (customer feedback 20261008 #1)', () => {
    async function submitCreateUserAgainst(error: Record<string, unknown>, fields: { name: string; username: string; password: string }): Promise<void> {
      const fallback = createApiImplementation(callLog)
      apiFetchMock.mockImplementation(async (input: unknown, init?: RequestInit) => {
        const url = new URL(String(input), 'http://localhost')
        if (url.pathname === '/api/admin/users' && (init?.method || 'GET').toUpperCase() === 'POST') {
          callLog.push(String(input))
          return createJsonResponse({ ok: false, error }, 400)
        }
        return fallback(input, init)
      })
      app = createApp(UserManagementView)
      registerRouterLink(app, true)
      app.mount(container!)
      await flushUi(20)

      const inputs = Array.from(container!.querySelectorAll<HTMLInputElement>('.user-admin__panel--create input'))
      const nameInput = inputs.find((candidate) => candidate.getAttribute('placeholder') === '请输入姓名')
      const usernameInput = inputs.find((candidate) => candidate.getAttribute('aria-label') === '登录名（可选）')
      const passwordInput = inputs.find((candidate) => candidate.getAttribute('placeholder') === '留空自动生成临时密码')
      if (!nameInput || !usernameInput || !passwordInput) throw new Error('Create-user form inputs not found')
      for (const [input, value] of [[nameInput, fields.name], [usernameInput, fields.username], [passwordInput, fields.password]] as const) {
        input.value = value
        input.dispatchEvent(new Event('input', { bubbles: true }))
      }
      await flushUi(2)
      await waitForCondition(() => !findButtonByText(container!, '确认创建').disabled)
      findButtonByText(container!, '确认创建').click()
      await confirmAdminAuthorization(container!)
      await waitForCondition(() => Boolean(container!.querySelector('.user-admin__status--error')))
    }

    function errorBannerText(): string {
      return container!.querySelector('.user-admin__status--error')?.textContent?.trim() || ''
    }

    it('states both rules in the create form and labels the login-name field', async () => {
      app = createApp(UserManagementView)
      registerRouterLink(app, true)
      app.mount(container!)
      await flushUi(20)

      const loginNameRule = container!.querySelector('[data-create-user-rule="login-name"]')?.textContent || ''
      const passwordRule = container!.querySelector('[data-create-user-rule="password"]')?.textContent || ''
      expect(loginNameRule).toContain('小写字母、数字和 . _ -')
      expect(loginNameRule).toContain('中文姓名请填「姓名」栏')
      expect(passwordRule).toContain('8–128 位')
      expect(passwordRule).toContain('大写字母、小写字母和数字')
      expect(passwordRule).toContain('不能包含 123456、password')
      const usernameInput = container!.querySelector<HTMLInputElement>('.user-admin__panel--create input[aria-label="登录名（可选）"]')
      expect(usernameInput?.getAttribute('placeholder')).toBe('例如 zhang.san')
    })

    it('renders the weak-pattern password failure as a Chinese sentence instead of the English server message', async () => {
      await submitCreateUserAgainst({
        code: 'PASSWORD_POLICY_FAILED',
        message: 'Password does not meet requirements',
        details: {
          details: ['Password contains a common weak pattern'],
          reasons: ['weak_pattern'],
        },
      }, { name: '测试员', username: 'operator.a', password: '123456Asd' })

      expect(errorBannerText()).toBe('密码不符合要求：不能包含 123456、password、qwerty、abc123、letmein、admin 这类常见片段（不区分大小写）')
      expect(errorBannerText()).not.toContain('Password')
    })

    it('renders the non-ASCII login-name failure as a Chinese sentence that points at the 姓名 field', async () => {
      await submitCreateUserAgainst({
        code: 'INVALID_USERNAME',
        message: 'Username must be 3-64 characters and include at least one letter. Only lowercase letters, numbers, dot, underscore, and dash are allowed',
        details: { rule: 'login_name_ascii' },
      }, { name: '测试员', username: '测试员', password: '12345Asd' })

      expect(errorBannerText()).toBe('登录名只能用小写字母、数字和 . _ -，3–64 位且至少一个字母；中文姓名请填「姓名」栏')
      expect(errorBannerText()).not.toContain('Username')
    })

    it('falls back to the server message for an unmapped code', async () => {
      await submitCreateUserAgainst({
        code: 'USERNAME_ALREADY_EXISTS',
        message: 'User with this username already exists',
      }, { name: '测试员', username: 'operator.a', password: '12345Asd' })

      expect(errorBannerText()).toBe('User with this username already exists')
    })

    it('maps every password reason in order, keeps an en variant, and falls back when it cannot map', () => {
      expect(describeCreateUserError({
        code: 'PASSWORD_POLICY_FAILED',
        details: { reasons: ['too_short', 'too_long', 'no_lowercase', 'no_uppercase', 'no_digit', 'weak_pattern'] },
      }, 'zh')).toBe('密码不符合要求：至少 8 位；不超过 128 位；要有小写字母；要有大写字母；要有数字；不能包含 123456、password、qwerty、abc123、letmein、admin 这类常见片段（不区分大小写）')
      expect(describeCreateUserError({
        code: 'PASSWORD_POLICY_FAILED',
        details: { reasons: ['too_short', 'no_digit'] },
      }, 'en')).toBe('Password does not meet requirements: at least 8 characters; at least one number')
      expect(describeCreateUserError({
        code: 'INVALID_USERNAME',
        details: { rule: 'login_name_ascii' },
      }, 'en')).toContain('put a Chinese name in the Name field')
      // An unknown reason next to a known one keeps the server's index-aligned English string.
      expect(describeCreateUserError({
        code: 'PASSWORD_POLICY_FAILED',
        details: { details: ['Password must be at least 8 characters long', 'Some future rule'], reasons: ['too_short', 'future_rule'] },
      }, 'zh')).toBe('密码不符合要求：至少 8 位；Some future rule')
      // No mapping at all -> null, so the view keeps the server message.
      expect(describeCreateUserError({ code: 'PASSWORD_POLICY_FAILED', details: { details: ['x'] } }, 'zh')).toBeNull()
      expect(describeCreateUserError({ code: 'PASSWORD_POLICY_FAILED', details: { reasons: ['future_rule'] } }, 'zh')).toBeNull()
      expect(describeCreateUserError({ code: 'INVALID_USERNAME', details: { rule: 'something_else' } }, 'zh')).toBeNull()
      expect(describeCreateUserError({ code: 'INVALID_USERNAME' }, 'zh')).toBeNull()
      expect(describeCreateUserError({ code: 'USER_ALREADY_EXISTS', message: 'x' }, 'zh')).toBeNull()
      expect(describeCreateUserError(undefined, 'zh')).toBeNull()
    })
  })

  describe('W1-6: create-form org selector (owner ruling 2026-10-10)', () => {
    function mountWith(options: ApiImplementationOptions, labels?: Ref<ReadonlyMap<string, string>>): void {
      apiFetchMock.mockImplementation(createApiImplementation(callLog, createApiState(), options))
      app = createApp(UserManagementView)
      if (labels) app.provide(orgOptionLabelsKey, labels)
      registerRouterLink(app, true)
      app.mount(container!)
    }

    function orgSelect(): HTMLSelectElement {
      const select = container!.querySelector<HTMLSelectElement>('select[aria-label="所属组织（可选）"]')
      if (!select) throw new Error('Org select not found')
      return select
    }

    async function fillRequiredAndSubmit(): Promise<Record<string, unknown>> {
      const inputs = Array.from(container!.querySelectorAll<HTMLInputElement>('.user-admin__panel--create input'))
      const nameInput = inputs.find((candidate) => candidate.getAttribute('placeholder') === '请输入姓名')
      const usernameInput = inputs.find((candidate) => candidate.getAttribute('aria-label') === '登录名（可选）')
      if (!nameInput || !usernameInput) throw new Error('Create-user form inputs not found')
      nameInput.value = '组织测试'
      nameInput.dispatchEvent(new Event('input', { bubbles: true }))
      usernameInput.value = 'org.tester'
      usernameInput.dispatchEvent(new Event('input', { bubbles: true }))
      await flushUi(2)
      await waitForCondition(() => !findButtonByText(container!, '确认创建').disabled)
      findButtonByText(container!, '确认创建').click()
      await confirmAdminAuthorization(container!)
      await waitForCondition(() => apiFetchMock.mock.calls.some((args) => String(args[0]) === '/api/admin/users' && (args[1] as RequestInit | undefined)?.method === 'POST'))
      await flushUi(8)
      const createCall = apiFetchMock.mock.calls.find((args) => String(args[0]) === '/api/admin/users' && (args[1] as RequestInit | undefined)?.method === 'POST')
      if (!createCall) throw new Error('Create-user request not found')
      return JSON.parse(String((createCall[1] as RequestInit | undefined)?.body)) as Record<string, unknown>
    }

    it.each([{ sessionOrgs: ['org-alpha'] }, { sessionOrgs: 'fail' as const }])('excludes unverifiable explicit organizations from an import with $sessionOrgs', async options => {
      mountWith(options)
      await flushUi(20)
      findButtonByText(container!, '邀请用户').click()
      await flushUi()
      findButtonByText(container!, '批量导入').click()
      await uploadCsv('batch-import-file', '邮箱,所属组织,岗位\nstale@example.test,org-beta,装配\nvalid@example.test,,质检', 'members.csv')
      expect(container!.querySelector('[data-testid="batch-import-panel"]')?.textContent).toContain('可导入 1 行，有问题 1 行')
      findButtonByText(container!, '确认导入').click()
      await flushUi()
      const targets = container!.querySelectorAll('[data-testid="batch-create-target"]')
      expect(targets).toHaveLength(1)
      expect(targets[0].textContent).toContain('valid@example.test')
      container!.querySelector<HTMLButtonElement>('[data-testid="batch-create-confirm"]')!.click()
      await flushUi(20)
      const writes = apiFetchMock.mock.calls.filter(([url, init]) => String(url) === '/api/admin/users' && (init as RequestInit)?.method === 'POST')
      expect(writes.map(([, init]) => JSON.parse(String((init as RequestInit).body)))).toEqual([{
        email: 'valid@example.test', name: 'valid', position: '质检', onboardingMode: 'create', role: 'user', admissionNamespaces: [],
      }])
    })

    it('discards the import confirmation when refreshing the template removes an explicit organization', async () => {
      const options = { sessionOrgs: ['org-alpha'] }
      mountWith(options)
      await flushUi(20)
      findButtonByText(container!, '邀请用户').click()
      await flushUi()
      findButtonByText(container!, '批量导入').click()
      await uploadCsv('batch-import-file', '邮箱,所属组织\nmember@example.test,org-alpha', 'members.csv')
      findButtonByText(container!, '确认导入').click()
      await flushUi()
      expect(container!.querySelector('[data-testid="batch-create-confirm"]')).toBeTruthy()
      options.sessionOrgs = ['org-beta']
      findButtonByText(container!, '下载 CSV 模板').click()
      await flushUi(20)
      expect(container!.querySelector('[data-testid="batch-create-confirm"]')).toBeNull()
      expect(findButtonByText(container!, '确认导入').disabled).toBe(true)
    })

    it.each(['removed', 'unavailable'])('blocks a stale single invite during a template organization refresh (%s)', async outcome => {
      mountWith({ sessionOrgs: ['org-alpha'] })
      await flushUi(20)
      findButtonByText(container!, '邀请用户').click()
      await flushUi(20)
      const panel = container!.querySelector<HTMLElement>('.user-admin__panel--create')!
      const email = panel.querySelector<HTMLInputElement>('input[type="email"]')!
      email.value = 'invite@example.test'
      email.dispatchEvent(new Event('input', { bubbles: true }))
      const name = panel.querySelector<HTMLInputElement>('input[placeholder="请输入姓名"]')!
      name.value = '组织测试'
      name.dispatchEvent(new Event('input', { bubbles: true }))
      await setSelectValue(orgSelect(), 'org-alpha')
      const submit = findButtonByText(panel, '生成邀请')
      expect(submit.disabled).toBe(false)

      const base = apiFetchMock.getMockImplementation()!
      let release!: () => void
      const pending = new Promise<void>(resolve => { release = resolve })
      onTestFinished(release)
      apiFetchMock.mockImplementation(async (input: string, init?: RequestInit) => {
        if (input !== '/api/auth/session-orgs') return base(input, init)
        await pending
        return outcome === 'unavailable' ? createJsonResponse({}, 503)
          : createJsonResponse({ success: true, data: { orgs: ['org-beta'] } })
      })
      findButtonByText(panel, '批量导入').click()
      await flushUi()
      findButtonByText(panel, '下载 CSV 模板').click()
      await flushUi(20)
      findButtonByText(panel, '单个邀请').click()
      await flushUi()
      expect(orgSelect().disabled).toBe(true)
      const blocked = submit.disabled
      submit.click()
      await flushUi()
      const staleConfirm = container!.querySelector<HTMLButtonElement>('[data-testid="admin-authorization-confirm"]')
      release()
      await flushUi(20)
      staleConfirm?.click()
      await flushUi(20)
      expect(apiFetchMock.mock.calls.filter(([url, init]) => url === '/api/admin/users' && init?.method === 'POST')).toEqual([])
      expect(blocked).toBe(true)
      expect(staleConfirm).toBeNull()
      expect(orgSelect().value).toBe('org-alpha')
      expect(submit.disabled).toBe(true)
      findButtonByText(panel, '清除组织').click()
      await flushUi()
      expect(submit.disabled).toBe(false)
    })

    it('keeps the latest template organization refresh after an older response arrives', async () => {
      mountWith({ sessionOrgs: ['org-alpha'] })
      await flushUi(20)
      findButtonByText(container!, '邀请用户').click()
      await flushUi(20)
      findButtonByText(container!, '批量导入').click()
      await flushUi()
      const base = apiFetchMock.getMockImplementation()!
      let release!: () => void
      const pending = new Promise<void>(resolve => { release = resolve })
      onTestFinished(release)
      let reads = 0
      apiFetchMock.mockImplementation(async (input: string, init?: RequestInit) => {
        if (input !== '/api/auth/session-orgs') return base(input, init)
        if (++reads === 2) return createJsonResponse({ success: true, data: { orgs: ['org-beta'] } })
        await pending
        return base(input, init)
      })
      const download = findButtonByText(container!, '下载 CSV 模板')
      download.click()
      download.click()
      await flushUi(20)
      expect(reads).toBe(2)
      expect(Array.from(orgSelect().options, option => option.value)).toEqual(['', 'org-beta'])
      release()
      await flushUi(20)
      expect(Array.from(orgSelect().options, option => option.value)).toEqual(['', 'org-beta'])
    })

    it('lists the session orgs but never pre-selects one, even when it is the only option', async () => {
      mountWith({ sessionOrgs: ['org-alpha'] })
      await flushUi(20)

      expect(callLog).toContain('/api/auth/session-orgs')
      const select = orgSelect()
      expect(Array.from(select.options).map((option) => option.value)).toEqual(['', 'org-alpha'])
      expect(select.options[0].textContent?.trim()).toBe('不单独指定组织')
      expect(select.value).toBe('')
      expect(container!.querySelector('[data-create-user-org-clear]')).toBeNull()

      const body = await fillRequiredAndSubmit()
      expect(body).not.toHaveProperty('attendanceOrgId')
    })

    // Gate r1 P2-2: "never silently default" must hold for every option count, and also when the
    // session reports a current org (a single-org install's admin token carries one).
    for (const [label, sessionOrgs, sessionCurrentOrgId] of [
      ['two options, no current org', ['org-alpha', 'org-beta'], null],
      ['one option that is also the current org', ['org-alpha'], 'org-alpha'],
      ['several options, the current org listed second', ['org-alpha', 'org-beta', 'org-gamma'], 'org-beta'],
    ] as const) {
      it(`does not pre-select or send an org without a choice (${label})`, async () => {
        mountWith({ sessionOrgs: [...sessionOrgs], sessionCurrentOrgId })
        await flushUi(20)

        const select = orgSelect()
        expect(Array.from(select.options).map((option) => option.value)).toEqual(['', ...sessionOrgs])
        expect(select.value).toBe('')
        expect(select.selectedIndex).toBe(0)
        expect(container!.querySelector('[data-create-user-org-clear]')).toBeNull()

        const body = await fillRequiredAndSubmit()
        expect(body).not.toHaveProperty('attendanceOrgId')
      })
    }

    // Reconcile §5.3 acceptance: picking only an attendance group must not drag an org along (on an
    // anchorless upgrade install an added attendanceOrgId would turn today's 200 into a 404).
    it('does not add attendanceOrgId when only an attendance group is picked', async () => {
      mountWith({ sessionOrgs: ['org-alpha'], sessionCurrentOrgId: 'org-alpha' })
      await flushUi(20)

      const groupSelect = container!.querySelector<HTMLSelectElement>('select[aria-label="考勤组（可选）"]')
      if (!groupSelect) throw new Error('Attendance group select not found')
      await setSelectValue(groupSelect, '11111111-1111-4111-8111-111111111111')
      expect(orgSelect().value).toBe('')

      const body = await fillRequiredAndSubmit()
      expect(body.attendanceGroupId).toBe('11111111-1111-4111-8111-111111111111')
      expect(body).not.toHaveProperty('attendanceOrgId')
    })

    it('sends attendanceOrgId only when an org is chosen, and the clear button drops it again', async () => {
      mountWith({ sessionOrgs: ['org-alpha', 'org-beta'], sessionCurrentOrgId: 'org-beta' })
      await flushUi(20)
      expect(orgSelect().value).toBe('')

      await setSelectValue(orgSelect(), 'org-beta')
      const clear = container!.querySelector<HTMLButtonElement>('[data-create-user-org-clear]')
      expect(clear?.textContent?.trim()).toBe('清除组织')
      clear!.focus()
      clear!.click()
      await flushUi(2)
      expect(document.activeElement).toBe(orgSelect())
      expect(orgSelect().value).toBe('')
      expect(container!.querySelector('[data-create-user-org-clear]')).toBeNull()

      await setSelectValue(orgSelect(), 'org-alpha')
      const body = await fillRequiredAndSubmit()
      expect(body.attendanceOrgId).toBe('org-alpha')
      expect(body).not.toHaveProperty('orgId')
      // The form resets after a successful create: the org choice does not leak into the next user.
      expect(orgSelect().value).toBe('')
    })

    it('keeps the form usable with no org when the org list cannot be loaded', async () => {
      mountWith({ sessionOrgs: 'fail' })
      await flushUi(20)

      expect(Array.from(orgSelect().options).map((option) => option.value)).toEqual([''])
      expect(container!.querySelector('[data-create-user-org-hint]')?.textContent?.trim())
        .toBe('组织列表暂不可用；不指定组织时不会写入组织归属。')
      const body = await fillRequiredAndSubmit()
      expect(body).not.toHaveProperty('attendanceOrgId')
    })

    it('says so when the signed-in admin has no org to offer', async () => {
      mountWith({ sessionOrgs: [] })
      await flushUi(20)

      expect(Array.from(orgSelect().options).map((option) => option.value)).toEqual([''])
      expect(container!.querySelector('[data-create-user-org-hint]')?.textContent?.trim())
        .toBe('当前账号没有可选的组织；不指定组织时不会写入组织归属。')
    })

    it.each<[string, NonNullable<ApiImplementationOptions['sessionOrgs']>, string]>([
      ['with orgs to offer', ['org-alpha'], '所属组织：选择后新用户会加入该组织；不指定则加入当前组织。'],
      ['with none', [], '当前账号没有可选的组织；不指定组织时加入当前组织。'],
      ['when the list cannot be loaded', 'fail', '组织列表暂不可用；不指定组织时加入当前组织。'],
    ])('says in strict multi-organization mode that a user without a chosen org joins the current one: %s', async (_case, sessionOrgs, text) => {
      strictMultiOrg.on = true
      onTestFinished(() => { strictMultiOrg.on = false })
      mountWith({ sessionOrgs })
      await flushUi(20)
      expect(container!.querySelector('[data-create-user-org-hint]')?.textContent?.trim()).toBe(text)
    })

    describe('attendance options across session switches', () => {
      const exp = Math.floor(Date.now() / 1000) + 3600
      function publishOrg(tenantId: string, actor = authState.adminId): void {
        const token = 'e30.' + btoa(JSON.stringify({ sub: actor, tenantId, exp })) + '.test'
        localStorage.setItem('auth_token', token)
        localStorage.setItem('jwt', token)
        localStorage.setItem(EXPLICIT_SESSION_ORG_KEY, JSON.stringify({
          state: 'ready', actor, token, tenantId, exp, epoch: crypto.randomUUID(),
        }))
      }

      function signalSwitch(): void {
        notifyAuthPrincipalChange()
        window.dispatchEvent(new StorageEvent('storage', { key: EXPLICIT_SESSION_ORG_KEY }))
      }

      it.each(['subscriber-first', 'storage-first', 'subscriber-only'] as const)(
        'refreshes an authorization identity warning once after an organization switch (%s)',
        async (order) => {
          mountCatalogues()
          await flushUi(20)
          const actor = authState.adminId
          authState.adminId = ''
          localStorage.setItem(EXPLICIT_SESSION_ORG_KEY, JSON.stringify({ state: 'changing', epoch: crypto.randomUUID() }))
          signalSwitch()
          await settleRendered()
          expect(readAdminIdentity).not.toHaveBeenCalled()
          expect(pageStatus()).toBe('当前登录身份还没读到，授权操作已暂停。')

          let release!: (id: string) => void
          readAdminIdentity.mockReturnValueOnce(new Promise<string>((resolve) => { release = resolve }))
          publishOrg('beta', actor)
          notifyAuthPrincipalChange()
          if (order !== 'storage-first') await settleRendered()
          if (order !== 'subscriber-only') {
            window.dispatchEvent(new StorageEvent('storage', { key: EXPLICIT_SESSION_ORG_KEY }))
            window.dispatchEvent(new Event('focus'))
            window.dispatchEvent(new Event('focus'))
          }
          await settleRendered()
          expect(readAdminIdentity.mock.calls).toEqual([[false, { revalidate: true }]])
          expect(pageStatus()).toBe('当前登录身份还没读到，授权操作已暂停。')
          authState.adminId = actor
          release(actor)
          await settleRendered()
          expect(pageStatus()).toBe('')
          expect(apiFetchMock.mock.calls.filter(([, init]) => init?.method === 'POST')).toEqual([])
        },
      )

      function mountCatalogues(holdAlpha?: Promise<void>, ordinarySession = false): string[] {
        publishOrg('alpha')
        if (ordinarySession) {
          localStorage.removeItem(EXPLICIT_SESSION_ORG_KEY)
          localStorage.setItem('tenantId', 'alpha')
        }
        const base = createApiImplementation(callLog, createApiState(), { sessionOrgs: ['alpha', 'beta'] })
        const reads: string[] = []
        apiFetchMock.mockImplementation(async (input: unknown, init?: RequestInit) => {
          const path = String(input).split('?')[0]
          if (path !== '/api/attendance/groups' && path !== '/api/attendance/shifts') return base(input, init)
          const org = authHeaders()['x-tenant-id']
          const item = org + '-' + path.split('/').pop()
          reads.push(item)
          if (org === 'alpha' && holdAlpha) await holdAlpha
          return createJsonResponse({ ok: true, data: { items: [{ id: item, name: item, orgId: org }] } })
        })
        app = createApp(UserManagementView)
        registerRouterLink(app)
        app.mount(container!)
        return reads
      }

      function field<T extends HTMLElement>(selector: string): T {
        const element = container!.querySelector<T>(selector)
        if (!element) throw new Error('Invitation field missing: ' + selector)
        return element
      }
      const group = () => field<HTMLSelectElement>('select[aria-label="考勤组（可选）"]')
      const shift = () => field<HTMLSelectElement>('select[aria-label="默认班次（可选）"]')
      const start = () => field<HTMLInputElement>('input[aria-label="默认班次生效日期（可选）"]')
      const name = () => field<HTMLInputElement>('input[placeholder="请输入姓名"]')
      const creates = () => apiFetchMock.mock.calls.filter(([url, opts]) => url === '/api/admin/users' && opts?.method === 'POST')

      async function reopenCreate() {
        field<HTMLButtonElement>('.onboarding-close').click()
        await flushUi()
        findButtonByText(container!, '创建用户').click()
        await flushUi(20)
      }

      it.each([
        { hire: '2027-01-13', manual: null, expected: '2027-01-13' },
        { hire: '', manual: null, expected: '' },
        { hire: '2027-01-13', manual: '2027-02-06', expected: '2027-02-06' },
        { hire: '2027-01-13', manual: '', expected: '' },
      ])('updates the copied shift start for hire "$hire" but respects a manual start of $manual', async ({ hire, manual, expected }) => {
        mountCatalogues()
        await flushUi(20)
        findButtonByText(container!, '创建用户').click()
        await flushUi(20)
        const date = field<HTMLInputElement>('input[aria-label="入职日期（可选）"]')
        const edit = async (input: HTMLInputElement, value: string) => {
          input.value = value
          input.dispatchEvent(new Event('input', { bubbles: true }))
          await flushUi(2)
        }
        await edit(date, '2027-01-08')
        await setSelectValue(shift(), 'alpha-shifts')
        expect(start().value).toBe('2027-01-08')
        if (manual !== null) await edit(start(), manual)
        await edit(date, hire)
        expect(start().value).toBe(expected)
        const body = await fillRequiredAndSubmit()
        expect(body.hireDate).toBe(hire || undefined)
        expect(body.defaultShiftId).toBe('alpha-shifts')
        expect(body.defaultShiftStartDate).toBe(expected || undefined)
      })

      it.each([
        { key: 'hire', stage: 'preview' },
        { key: 'shift', stage: 'preview' },
        { key: 'hire', stage: 'confirm' },
        { key: 'shift', stage: 'confirm' },
      ])('blocks an incomplete $key date at $stage but accepts an empty date', async ({ key, stage }) => {
        mountCatalogues()
        await flushUi(20)
        findButtonByText(container!, '创建用户').click()
        await flushUi(20)
        await setSelectValue(shift(), 'alpha-shifts')
        const input = key === 'shift' ? start() : field<HTMLInputElement>('input[aria-label="入职日期（可选）"]')
        input.value = ''
        input.dispatchEvent(new Event('input', { bubbles: true }))
        await flushUi(2)
        const submit = findButtonByText(container!, '确认创建')
        if (stage === 'confirm') {
          submit.click()
          await flushUi()
        }
        // A partial native date can still read as '' without a further input event.
        input.setCustomValidity('Incomplete date')
        const report = vi.spyOn(input, 'reportValidity')
        if (stage === 'confirm') await confirmAdminAuthorization(container!)
        else submit.click()
        await flushUi(8)
        expect(creates()).toHaveLength(0)
        expect(container!.querySelector('[data-testid="admin-authorization-confirm"]')).toBeNull()
        expect(report).toHaveBeenCalledTimes(1)
        input.setCustomValidity('')
        const body = await fillRequiredAndSubmit()
        expect(body).not.toHaveProperty(key === 'shift' ? 'defaultShiftStartDate' : 'hireDate')
      })


      it('discards an incomplete shift date when removing and reselecting the shift', async () => {
        mountCatalogues()
        await flushUi(20)
        findButtonByText(container!, '创建用户').click()
        await flushUi(20)
        await setSelectValue(shift(), 'alpha-shifts')
        start().setCustomValidity('Incomplete date')
        await setSelectValue(shift(), '')
        expect(start().disabled).toBe(true)
        await setSelectValue(shift(), 'alpha-shifts')
        expect(start().value).toBe('')
        expect(start().validity.valid).toBe(true)
        expect(await fillRequiredAndSubmit()).not.toHaveProperty('defaultShiftStartDate')
      })


      it('does not pin the automatic hire date as an explicit shift start', async () => {
        mountCatalogues()
        await flushUi(20)
        findButtonByText(container!, '创建用户').click()
        await flushUi(20)
        expect(field<HTMLInputElement>('input[aria-label="入职日期（可选）"]').value).not.toBe('')
        await setSelectValue(shift(), 'alpha-shifts')
        expect(start().value).toBe('')
      })

      it.each(['groups', 'shifts', 'unavailable'])('rechecks a retained choice on reopen after losing %s', async lost => {
        mountCatalogues()
        await flushUi(20)
        findButtonByText(container!, '创建用户').click()
        await flushUi(20)
        await setSelectValue(group(), 'alpha-groups')
        await setSelectValue(shift(), 'alpha-shifts')
        const base = apiFetchMock.getMockImplementation()!
        apiFetchMock.mockImplementation((input: string, init?: RequestInit) => {
          if (lost === 'unavailable' && input.startsWith('/api/attendance/shifts?')) return createJsonResponse({}, 503)
          if (input.startsWith('/api/attendance/' + lost + '?')) return createJsonResponse({ ok: true, data: { items: [] } })
          return base(input, init)
        })
        await reopenCreate()
        const submit = findButtonByText(container!, '确认创建')
        expect(submit.disabled).toBe(true)
        for (const [select, missing, label] of [
          [group(), lost !== 'shifts', '原考勤组不可用'],
          [shift(), lost !== 'groups', '原班次不可用'],
        ] as const) {
          expect(select.getAttribute('aria-invalid')).toBe(missing ? 'true' : null)
          if (missing) {
            expect(select.selectedOptions[0].textContent).toBe(label)
            expect(select.selectedOptions[0].disabled).toBe(true)
          }
        }
        expect(start().disabled).toBe(lost !== 'groups')
        submit.click()
        await flushUi()
        expect(container!.querySelector('[data-testid="admin-authorization-confirm"]')).toBeNull()
        expect(creates()).toHaveLength(0)
        findButtonByText(container!, '清除失效选项').click()
        await flushUi()
        expect(group().value).toBe(lost === 'shifts' ? 'alpha-groups' : '')
        expect(shift().value).toBe(lost === 'groups' ? 'alpha-shifts' : '')
        expect(submit.disabled).toBe(false)
      })

      it.each(['success', 'failure'])('keeps the latest shift list after an older reopen ends in %s', async outcome => {
        mountCatalogues()
        await flushUi(20)
        findButtonByText(container!, '创建用户').click()
        await flushUi(20)
        await setSelectValue(shift(), 'alpha-shifts')
        const base = apiFetchMock.getMockImplementation()!
        let release!: () => void
        const pending = new Promise<void>(resolve => { release = resolve })
        onTestFinished(release)
        let reads = 0
        apiFetchMock.mockImplementation(async (input: string, init?: RequestInit) => {
          if (!input.startsWith('/api/attendance/shifts?')) return base(input, init)
          if (++reads === 1) {
            await pending
            return outcome === 'failure' ? createJsonResponse({}, 503) : base(input, init)
          }
          return createJsonResponse({ ok: true, data: { items: [{ id: 'current', name: '新班次', orgId: 'alpha' }] } })
        })
        await reopenCreate()
        expect(shift().disabled).toBe(true)
        expect(findButtonByText(container!, '确认创建').disabled).toBe(true)
        await reopenCreate()
        expect(reads).toBe(2)
        await setSelectValue(shift(), 'current')
        release()
        await flushUi(20)
        expect(Array.from(shift().options, option => option.value)).toEqual(['', 'current'])
        expect(shift().value).toBe('current')
        expect(shift().disabled).toBe(false)
        expect(findButtonByText(container!, '确认创建').disabled).toBe(false)
        expect(creates()).toHaveLength(0)
      })

      it('does not partially apply a saved template on reopen while its shift is being checked or removed', async () => {
        mountCatalogues(undefined, true)
        await flushUi(20)
        findButtonByText(container!, '创建用户').click()
        await flushUi(20)
        const details = field<HTMLDetailsElement>('details.templates')
        const position = field<HTMLInputElement>('[list="create-position-options"]')
        const set = (input: HTMLInputElement, value: string) => {
          input.value = value
          input.dispatchEvent(new Event('input', { bubbles: true }))
        }
        details.open = true
        details.dispatchEvent(new Event('toggle'))
        onTestFinished(() => localStorage.removeItem('metasheet:user-onboarding:' + JSON.stringify(['admin-actor', 'alpha'])))
        set(position, '旧岗位')
        await setSelectValue(shift(), 'alpha-shifts')
        set(details.querySelector('input')!, '班次模板')
        await flushUi()
        findButtonByText(details, '保存新模板').click()
        await flushUi()
        expect(details.querySelector('select')?.value).toBe('班次模板')
        set(position, '当前岗位')
        await setSelectValue(shift(), '')
        const base = apiFetchMock.getMockImplementation()!
        let release!: () => void
        const pending = new Promise<void>(resolve => { release = resolve })
        onTestFinished(release)
        apiFetchMock.mockImplementation(async (input: string, init?: RequestInit) => {
          if (!input.startsWith('/api/attendance/shifts?')) return base(input, init)
          await pending
          return createJsonResponse({ ok: true, data: { items: [] } })
        })
        await reopenCreate()
        const reopened = field<HTMLDetailsElement>('details.templates')
        reopened.open = true
        await setSelectValue(reopened.querySelector('select')!, '班次模板')
        for (const loading of [true, false]) {
          if (!loading) {
            release()
            await flushUi(20)
          }
          findButtonByText(reopened, '套用模板').click()
          await flushUi()
          expect(reopened.querySelector('[role="status"]')?.textContent).toContain('尚未加载或已失效')
          expect(position.value).toBe('当前岗位')
          expect(shift().value).toBe('')
          expect(creates()).toHaveLength(0)
        }
      })

      it.each(['account', 'tenant hint'])('isolates saved template options across a change of %s', async change => {
        mountCatalogues(undefined, true)
        await flushUi(20)
        findButtonByText(container!, '创建用户').click()
        await flushUi()
        const templates = field<HTMLDetailsElement>('details.templates')
        templates.open = true
        templates.dispatchEvent(new Event('toggle'))
        const input = templates.querySelector('input')!
        input.value = '原组织配置'
        input.dispatchEvent(new Event('input', { bubbles: true }))
        await flushUi()
        findButtonByText(templates, '保存新模板').click()
        await flushUi()
        expect(templates.querySelector('select')?.value).toBe('原组织配置')
        const stored = localStorage.getItem('metasheet:user-onboarding:' + JSON.stringify(['admin-actor', 'alpha']))
        expect(stored).toContain('原组织配置')
        if (change === 'account') {
          authState.adminId = 'other-admin'
          publishOrg('alpha')
          signalSwitch()
        } else {
          localStorage.setItem('tenantId', 'beta')
          window.dispatchEvent(new StorageEvent('storage', { key: 'tenantId' }))
        }
        await flushUi(20)
        expect(container!.textContent).not.toContain('原组织配置')
        expect(field<HTMLInputElement>('details.templates input').value).toBe('')
        expect(creates()).toHaveLength(0)
      })

      async function prepareExtendedImport(): Promise<HTMLButtonElement> {
        findButtonByText(container!, '邀请用户').click()
        await flushUi()
        findButtonByText(container!, '批量导入').click()
        await uploadCsv('batch-import-file', '邮箱,岗位\nfirst@example.test,装配\nsecond@example.test,质检', 'extended.csv')
        findButtonByText(container!, '确认导入').click()
        await flushUi()
        expect(container!.querySelectorAll('[data-testid="batch-create-target"]')).toHaveLength(2)
        return field<HTMLButtonElement>('[data-testid="batch-create-confirm"]')
      }

      it('enters the import review before the first Escape and restores the import button without creating accounts', async () => {
        mountCatalogues()
        await flushUi(20)
        await prepareExtendedImport()
        const preview = field<HTMLElement>('[data-testid="batch-create-preview"]')
        expect(document.activeElement).toBe(preview)
        expect(preview.tabIndex).toBe(0)
        document.activeElement!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
        await flushUi()
        expect(container!.querySelector('[data-testid="batch-create-preview"]')).toBeNull()
        expect(field('.user-admin__modal').getAttribute('aria-hidden')).toBe('false')
        expect(document.activeElement).toBe(findButtonByText(container!, '确认导入'))
        expect(apiFetchMock.mock.calls.some(([url]) => url === '/api/admin/users/batch/create')).toBe(false)
      })

      it.each(['account', 'organization'])('discards the previous import preview when changing %s', async change => {
        mountCatalogues()
        await flushUi(20)
        const confirm = await prepareExtendedImport()
        if (change === 'account') authState.adminId = 'second-admin'
        publishOrg(change === 'account' ? 'alpha' : 'beta')
        signalSwitch()
        await flushUi(20)
        expect(container!.querySelector('[data-testid="batch-create-preview"]')).toBeNull()
        expect(container!.textContent).not.toContain('first@example.test')
        confirm.click()
        await flushUi()
        expect(creates()).toHaveLength(0)
      })

      it('invalidates a pending import confirmation even before the organization switch event', async () => {
        mountCatalogues()
        await flushUi(20)
        const confirm = await prepareExtendedImport()
        publishOrg('beta')
        publishOrg('alpha')
        confirm.click()
        await flushUi(20)
        expect(container!.querySelector('[data-testid="batch-create-preview"]')).toBeNull()
        expect(creates()).toHaveLength(0)
      })

      it.each([
        ['[data-testid="open-create-user"]', 'escape'],
        ['[data-testid="open-invite-user"]', 'click'],
      ] as const)('restores focus to %s after %s', async (open, release) => {
        mountCatalogues()
        await flushUi(20)
        const opener = field<HTMLButtonElement>(open)
        opener.click()
        await flushUi(20)
        expect(document.activeElement).toBe(field<HTMLHeadingElement>('.onboarding-header h2'))
        name().focus()
        if (release === 'escape') {
          window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
        } else {
          field<HTMLButtonElement>('.onboarding-close').click()
        }
        await flushUi(20)
        expect(document.activeElement).toBe(opener)
        expect(creates()).toEqual([])
      })

      it.each(['redirect', 'reopen', 'org'])('drops a stale opener restore on %s', async (kind) => {
        mountCatalogues()
        await flushUi(20)
        const opener = field<HTMLButtonElement>('[data-testid="open-create-user"]')
        const other = field<HTMLButtonElement>('[data-testid="open-invite-user"]')
        opener.click()
        await flushUi()
        name().focus()
        field<HTMLButtonElement>('.onboarding-close').click()
        if (kind === 'redirect') {
          other.focus()
        } else if (kind === 'reopen') {
          other.click()
        } else {
          publishOrg('beta')
        }
        await flushUi(20)
        expect(document.activeElement).not.toBe(opener)
        if (kind === 'redirect') {
          expect(document.activeElement).toBe(other)
        } else if (kind === 'reopen') {
          expect(document.activeElement).toBe(field<HTMLHeadingElement>('.onboarding-header h2'))
        }
      })

      it('leaves composing keys and child events alone before returning from the backdrop', async () => {
        mountCatalogues()
        await flushUi(20)
        const trigger = field<HTMLButtonElement>('[data-testid="open-invite-user"]')
        trigger.click()
        await flushUi()
        name().focus()
        const composing = new KeyboardEvent('keydown', {
          key: 'Tab', keyCode: 9, isComposing: true, bubbles: true, cancelable: true,
        })
        expect(name().dispatchEvent(composing)).toBe(true)
        expect(document.activeElement).toBe(name())
        for (const init of [{ isComposing: true }, { keyCode: 229 }, { cancelable: true }]) {
          const event = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, ...init })
          if (event.cancelable) event.preventDefault()
          name().dispatchEvent(event)
          await flushUi()
          expect(document.activeElement).toBe(name())
          expect(field('.user-admin__modal').getAttribute('aria-hidden')).toBe('false')
        }
        const backdrop = field<HTMLButtonElement>('.user-admin__modal-backdrop')
        backdrop.focus()
        backdrop.click()
        await flushUi()
        expect(document.activeElement).toBe(trigger)
        expect(creates()).toEqual([])
      })

      it('focuses the heading when clearing an organization while choices reload', async () => {
        mountCatalogues()
        await flushUi(20)
        field<HTMLButtonElement>('[data-testid="open-create-user"]').click()
        await flushUi()
        await setSelectValue(orgSelect(), 'alpha')
        const previous = apiFetchMock.getMockImplementation()!
        let release!: () => void
        const loading = new Promise<void>(resolve => { release = resolve })
        apiFetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
          if (url === '/api/auth/session-orgs') await loading
          return previous(url, init)
        })
        publishOrg('beta')
        signalSwitch()
        await flushUi()
        expect(orgSelect().disabled).toBe(true)
        const clear = field<HTMLButtonElement>('[data-create-user-org-clear]')
        clear.focus()
        clear.click()
        await flushUi()
        release()
        await flushUi(20)
        expect(document.activeElement).toBe(field<HTMLHeadingElement>('.onboarding-header h2'))
        expect(orgSelect().disabled).toBe(false)
        expect(orgSelect().value).toBe('')
        expect(creates()).toEqual([])
      })

      it.each(['refocus', 'tab', 'session'])('does not move review focus after a %s change before rendering', async change => {
        mountCatalogues()
        await flushUi(20)
        field<HTMLButtonElement>('[data-testid="open-invite-user"]').click()
        await flushUi()
        field<HTMLButtonElement>('[data-testid="paste-emails-tab"]').click()
        await flushUi()
        const input = field<HTMLTextAreaElement>('[data-testid="paste-emails-panel"] textarea')
        input.value = 'preview@example.invalid'
        input.dispatchEvent(new Event('input', { bubbles: true }))
        await flushUi()
        const submit = field<HTMLButtonElement>('[data-testid="paste-emails-panel"] button')
        submit.focus()
        submit.click()
        if (change === 'refocus') input.focus()
        if (change === 'tab') findButtonByText(container!, '单个邀请').click()
        if (change === 'session') publishOrg('beta')
        await flushUi()
        expect(document.activeElement).toBe(change === 'refocus' ? input : submit)
        expect(apiFetchMock.mock.calls.some(([url]) => url === '/api/admin/users/batch/create')).toBe(false)
      })

      it.each(['click', 'escape', 'hidden', 'outside'])('leaves the paste preview without submitting on %s', async (how) => {
        mountCatalogues()
        await flushUi(20)
        field<HTMLButtonElement>('[data-testid="open-invite-user"]').click()
        await flushUi()
        field<HTMLButtonElement>('[data-testid="paste-emails-tab"]').click()
        await flushUi()
        const input = field<HTMLTextAreaElement>('[data-testid="paste-emails-panel"] textarea')
        input.value = 'preview@example.invalid'
        input.dispatchEvent(new Event('input', { bubbles: true }))
        await flushUi()
        const submit = field<HTMLButtonElement>('[data-testid="paste-emails-panel"] button')
        submit.click()
        await flushUi()
        expect(document.activeElement).toBe(field('[data-testid="batch-create-preview"]'))
        const cancel = field<HTMLButtonElement>('[data-testid="batch-create-cancel"]')
        cancel.focus()
        const escape = (el: HTMLElement) => el.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
        if (how === 'hidden') {
          findButtonByText(container!, '单个邀请').click()
          await flushUi()
        }
        if (how === 'click') cancel.click()
        else escape(how === 'outside' ? input : cancel)
        await flushUi()
        const exited = how === 'hidden' || how === 'outside'
        expect(field('.user-admin__modal').getAttribute('aria-hidden')).toBe(String(exited))
        expect(container!.querySelector('[data-testid="batch-create-preview"]')).toBeNull()
        if (!exited) expect(document.activeElement).toBe(submit)
        expect(input.value).toBe('preview@example.invalid')
        expect(creates()).toEqual([])
      })

      it('lets the browser enter the date backwards without skipping its last segment', async () => {
        mountCatalogues()
        await flushUi(20)
        field<HTMLButtonElement>('[data-testid="open-create-user"]').click()
        await flushUi()
        const date = field<HTMLInputElement>('input[aria-label="入职日期（可选）"]')
        const org = orgSelect()
        for (const control of [name(), date, org]) {
          Object.defineProperty(control, 'getClientRects', { value: () => [control.getBoundingClientRect()] })
        }
        const back = () => org.dispatchEvent(new KeyboardEvent('keydown', {
          key: 'Tab', shiftKey: true, bubbles: true, cancelable: true,
        }))
        org.focus()
        expect(back()).toBe(true)
        expect(document.activeElement).toBe(org)
        date.disabled = true
        expect(back()).toBe(false)
        expect(document.activeElement).toBe(name())
        expect(creates()).toEqual([])
      })

      it('includes both disclosure controls when tabbing through the onboarding panel', async () => {
        mountCatalogues()
        await flushUi(20)
        field<HTMLButtonElement>('[data-testid="open-invite-user"]').click()
        await flushUi()
        const template = field<HTMLElement>('.onboarding-layout .templates > summary')
        const advanced = field<HTMLElement>('.onboarding-layout .user-admin__advanced > summary')
        // jsdom has no layout. Only these controls are visible in this walk.
        for (const control of [template, name(), advanced]) {
          Object.defineProperty(control, 'getClientRects', { value: () => [control.getBoundingClientRect()] })
        }
        const tab = (shiftKey: boolean) => name().dispatchEvent(new KeyboardEvent('keydown', {
          key: 'Tab', shiftKey, bubbles: true, cancelable: true,
        }))
        name().focus()
        expect(tab(true)).toBe(false)
        expect(document.activeElement).toBe(template)
        name().focus()
        expect(tab(false)).toBe(false)
        expect(document.activeElement).toBe(advanced)
        expect(creates()).toEqual([])
      })

      it('keeps the receipt ahead of member details and restores the create button after both close', async () => {
        mountCatalogues()
        await flushUi(20)
        const opener = field<HTMLButtonElement>('[data-testid="open-create-user"]')
        opener.click()
        await flushUi()
        const panel = field<HTMLElement>('.user-admin__panel--create')
        await fillRequiredAndSubmit()
        await flushUi(30)
        const detail = field<HTMLElement>('.user-admin__panel--detail-open')
        expect(creates()).toHaveLength(1)
        expect(detail.closest('[inert]')).not.toBeNull()
        expect(panel.contains(document.activeElement)).toBe(true)
        field<HTMLButtonElement>('.onboarding-close').click()
        await flushUi()
        expect(detail.closest('[inert]')).toBeNull()
        expect(detail.contains(document.activeElement)).toBe(true)
        window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }))
        await flushUi()
        expect(document.activeElement).toBe(opener)
        expect(creates()).toHaveLength(1)
      })

      it.each(['create', 'import'])('keeps the original %s panel open until the delayed receipt arrives', async mode => {
        mountCatalogues()
        await flushUi(20)
        const previous = apiFetchMock.getMockImplementation()!
        let release!: () => void
        const held = new Promise<void>(resolve => { release = resolve })
        apiFetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
          if (url === '/api/admin/users' && init?.method === 'POST') await held
          return previous(url, init)
        })
        if (mode === 'create') {
          findButtonByText(container!, '创建用户').click()
          await fillRequiredAndSubmit()
        } else {
          const confirm = await prepareExtendedImport()
          field<HTMLElement>('.user-admin__panel--create').scrollTop = 360
          confirm.click()
          await flushUi()
        }
        const modal = field<HTMLElement>('.user-admin__modal--open')
        try {
          expect(creates()).toHaveLength(1)
          if (mode === 'create') {
            expect(modal.contains(document.activeElement)).toBe(true)
            expect(name().closest('[inert]')).toBe(field('.onboarding-layout'))
            expect(field<HTMLInputElement>('.onboarding-footer input').disabled).toBe(true)
          } else {
            const dialog = field<HTMLElement>('.user-admin__panel--create')
            expect(dialog.scrollTop).toBe(0)
            dialog.scrollTop = 120
          }
          window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }))
          field<HTMLButtonElement>('.onboarding-close').click()
          field<HTMLButtonElement>('.user-admin__modal-backdrop').click()
          findButtonByText(modal, '取消').click()
          await flushUi()
          expect(modal.getAttribute('aria-hidden')).toBe('false')
          findButtonByText(container!, mode === 'create' ? '邀请用户' : '创建用户').click()
          findButtonByText(modal, '粘贴邮箱').click()
          await flushUi()
          expect(modal.querySelector('h2')?.textContent).toBe(mode === 'create' ? '创建用户' : '邀请用户')
        } finally {
          release()
        }
        await flushUi(30)
        expect(creates()).toHaveLength(mode === 'create' ? 1 : 2)
        if (mode === 'import') expect(field<HTMLElement>('.user-admin__panel--create').scrollTop).toBe(120)
        const panel = field<HTMLElement>(mode === 'create' ? '.onboarding-single' : '[data-testid="batch-import-panel"]')
        expect(panel.style.display).not.toBe('none')
        if (mode === 'create') {
          expect(name().closest('[inert]')).toBeNull()
          expect(field<HTMLInputElement>('.onboarding-footer input').disabled).toBe(false)
        }
        expect(modal.textContent).toContain('Temp#123456')
        field<HTMLButtonElement>('.onboarding-close').click()
        await flushUi()
        expect(modal.getAttribute('aria-hidden')).toBe('true')
      })

      it('does not let a late import release the next organization’s pending import', async () => {
        mountCatalogues()
        await flushUi(20)
        const previous = apiFetchMock.getMockImplementation()!
        const release: Array<() => void> = []
        apiFetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
          if (url === '/api/admin/users' && init?.method === 'POST' && release.length < 2) {
            await new Promise<void>(resolve => { release.push(resolve) })
          }
          return previous(url, init)
        })
        const first = await prepareExtendedImport()
        first.click()
        await flushUi()
        publishOrg('beta')
        signalSwitch()
        await flushUi(20)
        const second = await prepareExtendedImport()
        second.click()
        await flushUi()
        expect(release).toHaveLength(2)
        release[0]()
        await flushUi(20)
        expect(creates()).toHaveLength(2)
        expect(field<HTMLButtonElement>('.onboarding-close').disabled).toBe(true)
        expect(findButtonByText(container!, '确认导入').disabled).toBe(true)
        release[1]()
        await flushUi(30)
        expect(creates()).toHaveLength(3)
        expect(field<HTMLButtonElement>('.onboarding-close').disabled).toBe(false)
        expect(findButtonByText(container!, '确认导入').disabled).toBe(false)
      })

      it('stops an expanded import and ignores the late receipt when only the ordinary tenant hint changes', async () => {
        mountCatalogues(undefined, true)
        await flushUi(20)
        const confirm = await prepareExtendedImport()
        const previous = apiFetchMock.getMockImplementation()!
        let release!: () => void
        const held = new Promise<void>(resolve => { release = resolve })
        apiFetchMock.mockImplementation(async (url: string, init?: ApiFetchOptions) => {
          if (url === '/api/admin/users' && init?.method === 'POST') {
            await held
            return createJsonResponse({ ok: true, data: { user: { id: 'first' }, temporaryPassword: 'former-receipt' } })
          }
          return previous(url, init)
        })
        const original = new Headers(authHeaders())
        const signature = readAuthSessionSignature()
        confirm.click()
        await flushUi()
        expect(creates()).toHaveLength(1)
        const check = (creates()[0][1] as ApiFetchOptions).assertSession
        expect(check).toBeTypeOf('function')
        check!(original)
        localStorage.setItem('tenantId', 'beta')
        localStorage.setItem('workspaceId', 'beta')
        window.dispatchEvent(new StorageEvent('storage', { key: 'tenantId' }))
        await flushUi()
        expect(readAuthSessionSignature()).toBe(signature)
        expect(() => check!(original)).toThrow()
        field<HTMLButtonElement>('.onboarding-close').click()
        await flushUi()
        expect(container!.querySelector('.user-admin__modal--open')).toBeNull()
        release()
        await flushUi(20)
        expect(creates()).toHaveLength(1)
        expect(container!.textContent).not.toContain('former-receipt')
        expect(container!.textContent).not.toContain('批量邀请完成')
        expect(container!.querySelector('[data-testid="copy-batch-passwords"]')).toBeNull()
      })

      it('reloads once and clears the old attendance arrangement while preserving unrelated input and explicit membership', async () => {
        const reads = mountCatalogues()
        await flushUi(20)
        name().value = '测试成员'
        name().dispatchEvent(new Event('input', { bubbles: true }))
        await setSelectValue(group(), 'alpha-groups')
        await setSelectValue(shift(), 'alpha-shifts')
        start().value = '2026-12-10'
        start().dispatchEvent(new Event('input', { bubbles: true }))
        await setSelectValue(orgSelect(), 'alpha')
        findButtonByText(container!, '确认创建').click()
        await flushUi()
        expect(container!.querySelector('[data-testid="admin-authorization-confirm"]')).not.toBeNull()
        publishOrg('beta')
        signalSwitch()
        window.dispatchEvent(new Event('focus'))
        await flushUi(20)
        expect(reads).toEqual(['alpha-groups', 'alpha-shifts', 'beta-groups', 'beta-shifts'])
        expect(Array.from(group().options, (option) => option.value)).toEqual(['', 'beta-groups'])
        expect(Array.from(shift().options, (option) => option.value)).toEqual(['', 'beta-shifts'])
        expect([group().value, shift().value, start().value]).toEqual(['', '', ''])
        expect(name().value).toBe('测试成员')
        expect(orgSelect().value).toBe('alpha')
        expect(container!.querySelector('[data-testid="admin-authorization-confirm"]')).toBeNull()
        expect(creates()).toHaveLength(0)
      })

      it.each(['success', 'failure'])('ignores a late %s from the previous catalogue', async (result) => {
        let release!: () => void
        const held = new Promise<void>((resolve, reject) => {
          release = result === 'success' ? resolve : () => reject(new Error('Old catalogue unavailable'))
        })
        mountCatalogues(held)
        await flushUi()
        publishOrg('beta')
        signalSwitch()
        await flushUi(20)
        release()
        await flushUi(20)
        expect(Array.from(group().options, (option) => option.value)).toEqual(['', 'beta-groups'])
        expect(Array.from(shift().options, (option) => option.value)).toEqual(['', 'beta-shifts'])
        expect(orgSelect().value).toBe('')
        expect(container!.textContent).not.toContain('考勤配置选项暂不可用')
      })

      it('reloads for a changed ordinary tenant hint under the same token and ignores the earlier read', async () => {
        let release!: () => void
        const held = new Promise<void>((resolve) => { release = resolve })
        const reads = mountCatalogues(held, true)
        await flushUi()
        const signature = readAuthSessionSignature()
        localStorage.setItem('tenantId', 'beta')
        localStorage.setItem('workspaceId', 'beta')
        window.dispatchEvent(new StorageEvent('storage', { key: 'tenantId' }))
        await flushUi(20)
        expect(readAuthSessionSignature()).toBe(signature)
        release()
        await flushUi(20)
        expect(reads).toEqual(['alpha-groups', 'alpha-shifts', 'beta-groups', 'beta-shifts'])
        expect(Array.from(group().options, (option) => option.value)).toEqual(['', 'beta-groups'])
        const previous = apiFetchMock.getMockImplementation()!
        apiFetchMock.mockImplementation((url: string, init?: ApiFetchOptions) => {
          init?.assertSession?.(new Headers(authHeaders()))
          return previous(url, init)
        })
        await setSelectValue(group(), 'beta-groups')
        findButtonByText(container!, '确认创建').click()
        await confirmAdminAuthorization(container!)
        await flushUi(20)
        expect(creates()).toHaveLength(1)
        expect(container!.textContent).toContain('用户已创建')
      })

      it('rejects an open creation confirmation even before switch notification, then accepts a fresh choice', async () => {
        mountCatalogues()
        await flushUi(20)
        await setSelectValue(group(), 'alpha-groups')
        findButtonByText(container!, '确认创建').click()
        await flushUi()
        const oldConfirm = field<HTMLButtonElement>('[data-testid="admin-authorization-confirm"]')
        publishOrg('beta')
        oldConfirm.click()
        await flushUi(20)
        expect(creates()).toHaveLength(0)
        expect(group().value).toBe('')
        expect(container!.querySelector('[data-testid="admin-authorization-confirm"]')).toBeNull()
        await setSelectValue(group(), 'beta-groups')
        findButtonByText(container!, '确认创建').click()
        await confirmAdminAuthorization(container!)
        const body = JSON.parse(creates()[0][1].body)
        expect(body.attendanceGroupId).toBe('beta-groups')
        expect(body).not.toHaveProperty('attendanceOrgId')
      })

      it('requires an explicit choice when the former membership cannot be verified again', async () => {
        mountCatalogues()
        await flushUi(20)
        await setSelectValue(orgSelect(), 'alpha')
        const previous = apiFetchMock.getMockImplementation()!
        apiFetchMock.mockImplementation((url: string, init?: RequestInit) =>
          url === '/api/auth/session-orgs' ? createJsonResponse({}, 503) : previous(url, init))
        publishOrg('beta')
        // Discover the switch on the first Create click, before a storage event.
        findButtonByText(container!, '确认创建').click()
        await flushUi(20)
        expect(container!.querySelector('[data-testid="admin-authorization-confirm"]')).toBeNull()
        expect(orgSelect().value).toBe('alpha')
        expect(findButtonByText(container!, '确认创建').disabled).toBe(true)
        field<HTMLButtonElement>('[data-create-user-org-clear]').click()
        await flushUi()
        expect(orgSelect().value).toBe('')
        expect(findButtonByText(container!, '确认创建').disabled).toBe(false)
        expect(creates()).toHaveLength(0)
      })

      it('requires a fresh confirmation after leaving and returning to the same explicit organization', async () => {
        mountCatalogues()
        await flushUi(20)
        await setSelectValue(shift(), 'alpha-shifts')
        findButtonByText(container!, '确认创建').click()
        await flushUi()
        const confirm = field<HTMLButtonElement>('[data-testid="admin-authorization-confirm"]')
        const original = authHeaders()
        publishOrg('beta')
        publishOrg('alpha')
        expect(authHeaders()).toEqual(original)
        confirm.click()
        await flushUi(20)
        expect(shift().value).toBe('')
        expect(creates()).toHaveLength(0)
      })

      it.each(['subscriber-first', 'storage-first', 'other-account'])(
        'keeps the interrupted creation notice in the form only for its administrator (%s)',
        async order => {
          mountCatalogues()
          await flushUi(20)
          field<HTMLButtonElement>('[data-testid="open-create-user"]').click()
          await flushUi(20)
          const panel = field<HTMLElement>('.user-admin__modal--open[aria-hidden="false"]')
          const actor = authState.adminId
          let release!: () => void
          const held = new Promise<void>(resolve => { release = resolve })
          const base = apiFetchMock.getMockImplementation()!
          apiFetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
            if (url === '/api/admin/users' && init?.method === 'POST') await held
            return base(url, init)
          })
          try {
            findButtonByText(container!, '确认创建').click()
            await confirmAdminAuthorization(container!)
            expect(creates()).toHaveLength(1)
            authState.adminId = ''
            localStorage.setItem(EXPLICIT_SESSION_ORG_KEY, JSON.stringify({ state: 'changing', epoch: crypto.randomUUID() }))
            if (order === 'storage-first') signalSwitch()
            else {
              notifyAuthPrincipalChange()
              await flushUi()
              window.dispatchEvent(new StorageEvent('storage', { key: EXPLICIT_SESSION_ORG_KEY }))
            }
            await settleRendered()
            expect(container!.textContent).toContain('当前登录身份还没读到，授权操作已暂停')
            authState.adminId = order === 'other-account' ? 'next-admin' : actor
            publishOrg('beta')
            signalSwitch()
            await settleRendered()
          } finally {
            release()
            await flushUi(20)
          }
          expect(creates()).toHaveLength(1)
          expect(container!.textContent).not.toContain('用户已创建')
          const notice = '请在原企业核对邀请结果'
          if (order === 'other-account') expect(container!.textContent).not.toContain(notice)
          else {
            expect(panel.textContent).toContain(notice)
            panel.querySelector<HTMLButtonElement>('.user-admin__modal-backdrop')!.click()
            await flushUi()
            expect(container!.textContent).not.toContain(notice)
          }
        },
      )

      it.each(['resend', 'revoke', 'late list', 'late resend', 'late revoke', 'stale click'])(
        'drops previous invitation details on a direct switch (%s)',
        async phase => {
          mountCatalogues()
          await flushUi(20)
          const record = { id: 'prior', email: 'prior@example.test', status: 'pending', inviteToken: 'sample' }
          const base = apiFetchMock.getMockImplementation()!
          let release!: () => void
          const held = new Promise<void>(resolve => { release = resolve })
          let reads = 0
          const writes: string[] = []
          const checks: Array<((headers: Headers) => void) | undefined> = []
          apiFetchMock.mockImplementation(async (input: unknown, init?: RequestInit & { assertSession?: (headers: Headers) => void }) => {
            const path = String(input).split('?')[0]
            if (path === '/api/admin/invites') {
              if (++reads === 2 && phase === 'late list') await held
              return createJsonResponse({ ok: true, data: { items: [record] } })
            }
            if (!path.startsWith('/api/admin/invites/prior/')) return base(input, init)
            writes.push(path)
            checks.push(init?.assertSession)
            if (phase.startsWith('late ')) await held
            return createJsonResponse({ ok: true, data: { onboarding: { inviteMessage: 'prior note' } } })
          })
          const tab = field<HTMLButtonElement>('[data-testid="pending-invites-tab"]')
          tab.click()
          await flushUi()
          const refresh = findButtonByText(container!, '刷新邀请记录')
          refresh.click()
          await flushUi(20)
          expect(tab.querySelector('.user-admin__tab-count')?.textContent).toBe('1')
          const revoke = phase.endsWith('revoke')
          const action = findButtonByText(container!, revoke ? '撤销邀请' : '重发邀请')
          const headers = new Headers(authHeaders())
          if (phase === 'late list') refresh.click()
          else if (phase !== 'stale click') action.click()
          await flushUi(20)
          if (phase === 'resend' || phase === 'revoke') expect(pageStatus()).toContain(record.email)
          if (phase !== 'revoke') authState.adminId = 'next-admin'
          publishOrg('beta')
          notifyAuthPrincipalChange()
          if (phase === 'stale click') action.click()
          await settleRendered()
          release()
          await flushUi(20)
          expect(writes).toEqual(phase === 'stale click' || phase === 'late list'
            ? [] : ['/api/admin/invites/prior/' + (revoke ? 'revoke' : 'resend')])
          expect(reads).toBe(['resend', 'revoke', 'late list'].includes(phase) ? 2 : 1)
          expect(pageStatus()).not.toContain(record.email)
          expect(container!.querySelector('.user-admin__invite-list')).toBeNull()
          expect(tab.querySelector('.user-admin__tab-count')).toBeNull()
          expect(refresh.disabled).toBe(false)
          for (const check of checks) {
            expect(check).toBeTypeOf('function')
            expect(() => check!(headers)).toThrow()
          }
        },
      )

      it('drops previous invitation details on a direct switch before storage notification', async () => {
        mountCatalogues()
        await flushUi(20)
        const base = apiFetchMock.getMockImplementation()!
        let release!: () => void
        const held = new Promise<void>(resolve => { release = resolve })
        apiFetchMock.mockImplementation(async (input: unknown, init?: RequestInit) => {
          if (String(input).split('?')[0] !== '/api/admin/invites') return base(input, init)
          await held
          return createJsonResponse({ ok: true, data: { items: [{ id: 'prior', email: 'prior@example.test', status: 'pending' }] } })
        })
        field<HTMLButtonElement>('[data-testid="pending-invites-tab"]').click()
        await flushUi()
        const refresh = findButtonByText(container!, '刷新邀请记录')
        refresh.click()
        await flushUi()
        expect(refresh.disabled).toBe(true)
        publishOrg('beta')
        release()
        await flushUi(20)
        expect(refresh.disabled).toBe(false)
        expect(container!.querySelector('.user-admin__invite-list')).toBeNull()
      })

      it('ignores an already sent create response after the invite moves to a new organization', async () => {
        mountCatalogues()
        await flushUi(20)
        await setSelectValue(group(), 'alpha-groups')
        let release!: () => void
        const held = new Promise<void>((resolve) => { release = resolve })
        const previous = apiFetchMock.getMockImplementation()!
        apiFetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
          if (url === '/api/admin/users' && init?.method === 'POST') await held
          return previous(url, init)
        })
        findButtonByText(container!, '确认创建').click()
        await confirmAdminAuthorization(container!)
        expect(creates()).toHaveLength(1)
        publishOrg('beta')
        signalSwitch()
        await flushUi(20)
        name().value = '新邀请'
        name().dispatchEvent(new Event('input', { bubbles: true }))
        release()
        await flushUi(20)
        expect(name().value).toBe('新邀请')
        expect(container!.textContent).not.toContain('用户已创建')
        expect(creates()).toHaveLength(1)
      })

      it.each(['create', 'account update'])('releases the previous create without unlocking a pending %s in the new org', async (action) => {
        mountCatalogues()
        await flushUi(20)
        const release: Array<() => void> = []
        const base = apiFetchMock.getMockImplementation()!
        apiFetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
          if ((url === '/api/admin/users' && init?.method === 'POST') || (url.endsWith('/status') && init?.method === 'PATCH')) {
            await new Promise<void>((resolve) => { release.push(resolve) })
          }
          return base(url, init)
        })
        const createButton = () => findButtonByText(container!, '确认创建')
        createButton().click()
        await confirmAdminAuthorization(container!)
        expect(release).toHaveLength(1)
        publishOrg('beta')
        signalSwitch()
        await flushUi(20)
        expect(createButton().disabled).toBe(false)
        expect(container!.textContent).toContain('请在原企业核对邀请结果')
        if (action === 'create') {
          createButton().click()
          await confirmAdminAuthorization(container!)
        } else {
          await openListedUser(container!, 'Alpha')
          findButtonByText(container!, '停用账号').click()
        }
        await flushUi()
        expect(release).toHaveLength(2)
        release[0]()
        await flushUi(20)
        expect(createButton().disabled).toBe(true)
        createButton().click()
        expect(container!.querySelector('[data-testid="admin-authorization-confirm"]')).toBeNull()
        if (action === 'account update') {
          publishOrg('alpha')
          signalSwitch()
          await flushUi()
          expect(createButton().disabled).toBe(true)
        }
        release[1]()
        await flushUi(20)
        expect(createButton().disabled).toBe(false)
      })

      it('discards a late parsed error from each invite readback after a confirmed create', async () => {
        mountCatalogues()
        await flushUi(20)
        const base = apiFetchMock.getMockImplementation()!
        const reads: string[] = []
        let release!: () => void
        const held = new Promise<void>((resolve) => { release = resolve })
        apiFetchMock.mockImplementation(async (url: string, init?: ApiFetchOptions) => {
          const path = url.split('?')[0]
          if ((init?.method ?? 'GET') === 'GET' && (
            path === '/api/admin/users' || path === '/api/admin/invites' || path.endsWith('/member-admission')
          )) {
            reads.push(path)
            return { ok: false, status: 401, json: async () => {
              await held
              return { ok: false, error: { message: 'former invitation read failed' } }
            } }
          }
          return base(url, init)
        })
        findButtonByText(container!, '确认创建').click()
        await confirmAdminAuthorization(container!)
        await flushUi(20)
        expect(reads).toEqual(['/api/admin/users', '/api/admin/invites', '/api/admin/users/user-created/member-admission'])
        publishOrg('beta')
        signalSwitch()
        await flushUi(20)
        release()
        await flushUi(20)
        expect(container!.textContent).not.toContain('former invitation read failed')
        expect(container!.textContent).not.toContain('成员准入信息暂时无法加载')
      })

      it('keeps the current session when a created member’s three former GETs return 401 before the switch event', async () => {
        mountCatalogues()
        await flushUi(20)
        const actual = await vi.importActual<typeof import('../src/utils/api')>('../src/utils/api')
        const base = apiFetchMock.getMockImplementation()!
        const reads: Array<Promise<Response>> = []
        let release!: () => void
        const held = new Promise<void>((resolve) => { release = resolve })
        vi.stubGlobal('fetch', async () => {
          await held
          return new Response(JSON.stringify({ error: { message: 'Previous session expired' } }), {
            status: 401, headers: { 'Content-Type': 'application/json' },
          })
        })
        onTestFinished(() => vi.unstubAllGlobals())
        apiFetchMock.mockImplementation((url: string, init?: ApiFetchOptions) => {
          const path = url.split('?')[0]
          if ((init?.method ?? 'GET') === 'GET' && (
            path === '/api/admin/users' || path === '/api/admin/invites' || path.endsWith('/member-admission')
          )) {
            const read = actual.apiFetch(url, init)
            reads.push(read)
            return read
          }
          return base(url, init)
        })
        findButtonByText(container!, '确认创建').click()
        await confirmAdminAuthorization(container!)
        await flushUi(20)
        expect(reads).toHaveLength(3)
        publishOrg('beta')
        publishOrg('alpha')
        const current = readAuthSessionSignature()
        release()
        const results = await Promise.allSettled(reads)
        expect(results.every((result) => result.status === 'rejected')).toBe(true)
        expect(readAuthSessionSignature()).toBe(current)
      })

      it('keeps the newly created member selected during the create readback on an existing member deep link', async () => {
        window.history.replaceState({}, '', '/admin/users?userId=user-1')
        mountCatalogues()
        await flushUi(25)
        expect(container!.querySelector('[data-testid="selected-user-heading"]')?.textContent).toContain('Alpha')
        name().value = '新建成员'
        name().dispatchEvent(new Event('input', { bubbles: true }))
        findButtonByText(container!, '确认创建').click()
        await confirmAdminAuthorization(container!)
        await flushUi(25)
        expect(container!.querySelector('[data-testid="selected-user-heading"]')?.textContent).toContain('新建成员')
      })

      it('keeps the previous administrator’s note and member suggestions out of the next invitation', async () => {
        mountCatalogues()
        await flushUi(20)
        const base = apiFetchMock.getMockImplementation()!
        apiFetchMock.mockImplementation(async (input: unknown, init?: RequestInit) => {
          if (input !== '/api/admin/users/profile-options') return base(input, init)
          if (authState.adminId === 'second-admin') return createJsonResponse({ ok: false }, 403)
          return createJsonResponse({ ok: true, data: { departments: ['Production'], positions: ['Assembler'] } })
        })
        const options = () => Array.from(container!.querySelectorAll<HTMLOptionElement>(
          '#create-department-options option, #create-position-options option',
        ), option => option.value)
        const note = () => field<HTMLTextAreaElement>('textarea[aria-label="邀请附言（可选）"]')
        findButtonByText(container!, '邀请用户').click()
        await flushUi()
        expect(options()).toEqual(['Production', 'Assembler'])
        note().value = '原账号的附言'
        note().dispatchEvent(new Event('input', { bubbles: true }))
        await flushUi()
        authState.adminId = 'second-admin'
        publishOrg('beta')
        signalSwitch()
        await flushUi(20)
        findButtonByText(container!, '邀请用户').click()
        await flushUi()
        expect({ note: note().value, options: options() }).toEqual({ note: '', options: [] })
      })

      it('drops the former account’s invite choices at sign-out and reloads for the next administrator', async () => {
        const reads = mountCatalogues()
        await flushUi(20)
        await setSelectValue(orgSelect(), 'alpha')
        await setSelectValue(group(), 'alpha-groups')
        localStorage.clear()
        authState.adminId = ''
        signalSwitch()
        await flushUi(20)
        expect(reads).toEqual(['alpha-groups', 'alpha-shifts'])
        expect(group().options).toHaveLength(1)
        expect(orgSelect().value).toBe('')
        authState.adminId = 'second-admin'
        publishOrg('beta')
        signalSwitch()
        await flushUi(20)
        expect(Array.from(group().options, (option) => option.value)).toEqual(['', 'beta-groups'])
        expect(orgSelect().value).toBe('')
        expect(creates()).toHaveLength(0)
      })
    })

    // W1-6 ⑥ (owner ruling 2026-10-10): show which org a picked attendance group / default shift puts
    // the new user in -- display only, never an implicit attendanceOrgId.
    describe('⑥ the org an attendance group / default shift puts the new user in', () => {
      const GROUP_ID = '11111111-1111-4111-8111-111111111111'
      const SHIFT_ID = '22222222-2222-4222-8222-222222222222'

      function groupSelect(): HTMLSelectElement {
        const select = container!.querySelector<HTMLSelectElement>('select[aria-label="考勤组（可选）"]')
        if (!select) throw new Error('Attendance group select not found')
        return select
      }

      function shiftSelect(): HTMLSelectElement {
        const select = container!.querySelector<HTMLSelectElement>('select[aria-label="默认班次（可选）"]')
        if (!select) throw new Error('Default shift select not found')
        return select
      }

      function note(): string | null {
        return container!.querySelector('[data-create-user-attendance-org-note]')?.textContent?.trim() ?? null
      }

      it.each(['removed', 'moved'])('invalidates a %s shift in a pending reopen of the import confirmation', async change => {
        const options = { attendanceShiftOrgId: 'org-alpha' }
        mountWith(options)
        await flushUi(20)
        findButtonByText(container!, '邀请用户').click()
        await flushUi(20)
        findButtonByText(container!, '批量导入').click()
        await uploadCsv('batch-import-file', '邮箱,默认班次\nmember@example.test,早班', 'members.csv')
        findButtonByText(container!, '确认导入').click()
        await flushUi()
        const oldConfirm = container!.querySelector<HTMLButtonElement>('[data-testid="batch-create-confirm"]')!
        expect(oldConfirm).toBeTruthy()
        container!.querySelector<HTMLButtonElement>('.onboarding-close')!.click()
        await flushUi()
        const base = apiFetchMock.getMockImplementation()!
        apiFetchMock.mockImplementation((input: string, init?: RequestInit) => {
          if (!input.startsWith('/api/attendance/shifts?')) return base(input, init)
          const items = change === 'removed' ? [] : [{ id: SHIFT_ID, name: '早班', orgId: 'org-beta' }]
          return createJsonResponse({ ok: true, data: { items } })
        })
        findButtonByText(container!, '邀请用户').click()
        await flushUi(20)
        findButtonByText(container!, '批量导入').click()
        await flushUi()
        expect(container!.querySelector('[data-testid="batch-create-confirm"]')).toBeNull()
        expect(findButtonByText(container!, '确认导入').disabled).toBe(true)
        oldConfirm.click()
        await flushUi()
        expect(apiFetchMock.mock.calls.filter(([url, init]) => url === '/api/admin/users' && init?.method === 'POST')).toHaveLength(0)
      })

      it('sends both attendance context and separately selected membership for an extended import', async () => {
        mountWith({ sessionOrgs: ['org-alpha'], attendanceGroupOrgId: 'org-alpha', attendanceShiftOrgId: 'org-alpha' })
        await flushUi(20)
        findButtonByText(container!, '邀请用户').click()
        await flushUi()
        findButtonByText(container!, '批量导入').click()
        await uploadCsv('batch-import-file', '姓名,邮箱,考勤组,默认班次,所属组织,orgId\n林岚,lin@example.test,总装一组,早班,org-alpha,forged', 'attendance.csv')
        findButtonByText(container!, '确认导入').click()
        await flushUi()
        container!.querySelector<HTMLButtonElement>('[data-testid="batch-create-confirm"]')!.click()
        const creates = () => apiFetchMock.mock.calls.filter(([url, init]) => url === '/api/admin/users' && init?.method === 'POST')
        await waitForCondition(() => creates().length === 1)
        expect(readAuthorizationBody(creates()[0][1])).toEqual({
          name: '林岚', email: 'lin@example.test', onboardingMode: 'create', role: 'user', admissionNamespaces: [],
          attendanceGroupId: GROUP_ID, defaultShiftId: SHIFT_ID, orgId: 'org-alpha', attendanceOrgId: 'org-alpha',
        })
      })

      it.each(['repeated page', 'changed total', 'overlapping pages'])('loads attendance options safely with %s', async scenario => {
        const previous = apiFetchMock.getMockImplementation()!
        const pages: string[] = []
        const first = { id: GROUP_ID, name: '总装一组', orgId: 'org-alpha' }
        const second = { id: '33333333-3333-4333-8333-333333333333', name: '总装二组', orgId: 'org-alpha' }
        apiFetchMock.mockImplementation((url: string, init?: RequestInit) => {
          if (!url.startsWith('/api/attendance/groups?')) return previous(url, init)
          pages.push(url)
          if (pages.length > 2) throw new Error('Unexpected third page')
          const total = pages.length === 1 && scenario === 'changed total' ? 3 : 2
          const items = pages.length === 1 || scenario === 'repeated page'
            ? [first] : [{ ...first, name: '重复记录', orgId: 'org-beta' }, second]
          return createJsonResponse({ ok: true, data: { items, total } })
        })
        await mountMembers()
        expect(pages).toEqual(['/api/attendance/groups?page=1&pageSize=100', '/api/attendance/groups?page=2&pageSize=100'])
        if (scenario === 'overlapping pages') {
          const options = Array.from(groupSelect().options).slice(1).map(option => [option.value, option.textContent?.trim()])
          expect(options).toEqual([[first.id, first.name], [second.id, second.name]])
          await setSelectValue(groupSelect(), first.id)
          expect((await fillRequiredAndSubmit()).orgId).toBe(first.orgId)
          return
        }
        expect(container!.textContent).toContain('考勤配置选项暂不可用')
        expect(Array.from(groupSelect().options, option => option.value)).toEqual([''])
        expect(Array.from(shiftSelect().options, option => option.value)).toEqual([''])
        expect(groupSelect().disabled).toBe(true)
        expect(shiftSelect().disabled).toBe(true)
      })

      it('shows nothing while no group or shift is picked', async () => {
        mountWith({ sessionOrgs: ['org-alpha'], attendanceGroupOrgId: 'org-alpha', attendanceShiftOrgId: 'org-alpha' })
        await flushUi(20)
        expect(note()).toBeNull()
      })

      it('group picked: names the group\'s org, leaves the org selector empty and sends no attendanceOrgId', async () => {
        mountWith({ sessionOrgs: ['org-alpha', 'org-beta'], sessionCurrentOrgId: 'org-beta', attendanceGroupOrgId: 'org-alpha' })
        await flushUi(20)

        await setSelectValue(groupSelect(), GROUP_ID)
        expect(note()).toBe('新用户将加入组织 org-alpha（所选考勤组所属的组织）。')
        expect(orgSelect().value).toBe('')
        expect(container!.querySelector('[data-create-user-org-clear]')).toBeNull()

        const body = await fillRequiredAndSubmit()
        expect(body.attendanceGroupId).toBe(GROUP_ID)
        expect(body.orgId).toBe('org-alpha')
        expect(body).not.toHaveProperty('attendanceOrgId')
      })

      it('shift only: names the shift\'s org and still sends no attendanceOrgId', async () => {
        mountWith({ sessionOrgs: ['org-alpha'], attendanceShiftOrgId: 'org-alpha' })
        await flushUi(20)

        await setSelectValue(shiftSelect(), SHIFT_ID)
        expect(note()).toBe('新用户将加入组织 org-alpha（所选默认班次所属的组织）。')
        expect(orgSelect().value).toBe('')

        const body = await fillRequiredAndSubmit()
        expect(body.defaultShiftId).toBe(SHIFT_ID)
        expect(body.orgId).toBe('org-alpha')
        expect(body).not.toHaveProperty('attendanceOrgId')
      })

      it('the note disappears again when the group is cleared', async () => {
        mountWith({ sessionOrgs: ['org-alpha'], attendanceGroupOrgId: 'org-alpha' })
        await flushUi(20)
        await setSelectValue(groupSelect(), GROUP_ID)
        expect(note()).not.toBeNull()
        await setSelectValue(groupSelect(), '')
        expect(note()).toBeNull()
      })

      it('says the create will be refused when the chosen org differs from the group\'s org', async () => {
        mountWith({ sessionOrgs: ['org-alpha', 'org-beta'], attendanceGroupOrgId: 'org-alpha' })
        await flushUi(20)
        await setSelectValue(groupSelect(), GROUP_ID)
        await setSelectValue(orgSelect(), 'org-beta')
        expect(note()).toBe('所选考勤组属于组织 org-alpha，与上面选择的组织不一致，创建会被拒绝；请改选组织或清除组织。')
        await setSelectValue(orgSelect(), 'org-alpha')
        expect(note()).toBe('新用户将加入组织 org-alpha（所选考勤组所属的组织）。')
      })

      it('says the create will be refused when the group and the shift belong to different orgs', async () => {
        mountWith({ sessionOrgs: ['org-alpha'], attendanceGroupOrgId: 'org-alpha', attendanceShiftOrgId: 'org-beta' })
        await flushUi(20)
        await setSelectValue(groupSelect(), GROUP_ID)
        await setSelectValue(shiftSelect(), SHIFT_ID)
        expect(note()).toBe('所选考勤组和默认班次属于不同的组织，创建会被拒绝；请改选其中之一。')
      })

      it('shows nothing (never a guessed default) when the group list carries no org', async () => {
        mountWith({ sessionOrgs: ['org-alpha'] })
        await flushUi(20)
        await setSelectValue(groupSelect(), GROUP_ID)
        expect(note()).toBeNull()
        const body = await fillRequiredAndSubmit()
        expect(body).not.toHaveProperty('orgId')
        expect(body).not.toHaveProperty('attendanceOrgId')
      })
    })

    it('renders the org validation failures as values-free Chinese sentences', () => {
      expect(describeCreateUserError({ code: 'ATTENDANCE_ORG_NOT_FOUND', message: 'attendanceOrgId does not match a known org' }, 'zh'))
        .toBe('所选组织尚未在目录中建立，未创建用户；请改选其他组织或不指定组织')
      expect(describeCreateUserError({ code: 'ATTENDANCE_ORG_CONFLICT' }, 'zh'))
        .toBe('所选组织与考勤组/默认班次所属的组织不一致，未创建用户')
      expect(describeCreateUserError({ code: 'ATTENDANCE_ORG_NOT_FOUND' }, 'en')).toContain('not set up in the directory')
    })

    it('uses names for display and submits exactly the chosen membership ID', async () => {
      const labels = ref(new Map([['org-alpha', 'Synthetic North'], ['org-beta', 'Synthetic South']]))
      mountWith({ sessionOrgs: ['org-alpha', 'org-beta'], sessionCurrentOrgId: 'org-alpha' }, labels)
      await flushUi(20)

      const options = () => Array.from(orgSelect().options, option => [option.value, option.text.trim()])
      const blank = ['', '不单独指定组织']
      expect(orgSelect().value).toBe('')
      expect(options()).toEqual([blank, ['org-alpha', 'Synthetic North'], ['org-beta', 'Synthetic South']])
      await setSelectValue(orgSelect(), 'org-beta')
      labels.value = new Map([['org-beta', 'South renamed'], ['unavailable', 'Not an option']])
      await flushUi(2)
      expect(options()).toEqual([blank, ['org-alpha', 'org-alpha'], ['org-beta', 'South renamed']])
      expect(orgSelect().value).toBe('org-beta')
      expect((await fillRequiredAndSubmit()).attendanceOrgId).toBe('org-beta')
      expect(callLog).not.toContain('/api/org-profiles/mine')
    })
  })

  it('can auto-focus a user from directory query params', async () => {
    window.history.replaceState({}, '', '/admin/users?userId=user-2&source=directory-sync&integrationId=ding-1&accountId=user-2-directory')
    const state = createApiState()
    const bravo = state.find((user) => user.id === 'user-2')
    if (!bravo) throw new Error('Bravo fixture not found')
    bravo.directoryLinked = true
    apiFetchMock.mockImplementation(createApiImplementation(callLog, state))

    app = createApp(UserManagementView)
    registerRouterLink(app, true)
    app.mount(container!)
    await flushUi(20)

    expect(container?.textContent).toContain('已从目录同步定位到用户 Bravo')
    expect(container?.textContent).toContain('目录同步回跳')
    expect(container?.textContent).toContain('已从目录同步返回用户管理')
    expect(container?.textContent).toContain('目标集成：ding-1 · 目标成员：user-2-directory')
    const returnDirectoryLink = Array.from(container!.querySelectorAll('a')).find((candidate) => candidate.textContent?.includes('返回目录同步'))
    expect(returnDirectoryLink?.getAttribute('href')).toBe('/admin/directory?integrationId=ding-1&accountId=user-2-directory&source=user-management&userId=user-2')
    expect(container?.textContent).toContain('Bravo')
  })

  it('shows a directory failure banner when returning from a missing directory account', async () => {
    window.history.replaceState({}, '', '/admin/users?userId=user-2&source=directory-sync&directoryFailure=missing_account&integrationId=ding-1&accountId=user-2-directory')
    const state = createApiState()
    const bravo = state.find((user) => user.id === 'user-2')
    if (!bravo) throw new Error('Bravo fixture not found')
    bravo.directoryLinked = true
    apiFetchMock.mockImplementation(createApiImplementation(callLog, state))

    app = createApp(UserManagementView)
    registerRouterLink(app, true)
    app.mount(container!)
    await flushUi(20)

    expect(container?.textContent).toContain('目录定位未完成')
    expect(container?.textContent).toContain('未找到目标目录成员')
    expect(container?.textContent).toContain('目标集成：ding-1 · 目标成员：user-2-directory')
    expect(container?.textContent).toContain('已从目录同步定位到用户 Bravo')
    const returnDirectoryLink = Array.from(container!.querySelectorAll('a')).find((candidate) => candidate.textContent?.includes('返回目录同步'))
    expect(returnDirectoryLink?.getAttribute('href')).toBe('/admin/directory?integrationId=ding-1&accountId=user-2-directory&source=user-management&userId=user-2')
  })

  it('shows a directory failure banner when returning from a missing directory integration', async () => {
    window.history.replaceState({}, '', '/admin/users?userId=user-2&source=directory-sync&directoryFailure=missing_integration&integrationId=ding-missing&accountId=user-2-directory')
    const state = createApiState()
    const bravo = state.find((user) => user.id === 'user-2')
    if (!bravo) throw new Error('Bravo fixture not found')
    bravo.directoryLinked = true
    apiFetchMock.mockImplementation(createApiImplementation(callLog, state))

    app = createApp(UserManagementView)
    registerRouterLink(app, true)
    app.mount(container!)
    await flushUi(20)

    expect(container?.textContent).toContain('目录定位未完成')
    expect(container?.textContent).toContain('未找到目标目录集成')
    expect(container?.textContent).toContain('目标集成：ding-missing · 目标成员：user-2-directory')
    expect(container?.textContent).toContain('已从目录同步定位到用户 Bravo')
    const returnDirectoryLink = Array.from(container!.querySelectorAll('a')).find((candidate) => candidate.textContent?.includes('返回目录同步'))
    expect(returnDirectoryLink?.getAttribute('href')).toBe('/admin/directory?integrationId=ding-missing&accountId=user-2-directory&source=user-management&userId=user-2')
  })

  it('can re-focus a user when query params change on the same mounted instance', async () => {
    const state = createApiState()
    const bravo = state.find((user) => user.id === 'user-2')
    if (!bravo) throw new Error('Bravo fixture not found')
    bravo.directoryLinked = true
    apiFetchMock.mockImplementation(createApiImplementation(callLog, state))

    app = createApp(UserManagementView)
    registerRouterLink(app, true)
    app.mount(container!)
    await flushUi(20)

    await setSearchValue(container!, 'Alpha')
    findButtonByText(container!, '查询').click()
    await waitForCondition(() => callLog.some((url) => url.includes('/api/admin/users?') && url.includes('q=Alpha')))
    expect(container?.textContent).toContain('Alpha')

    window.history.replaceState({}, '', '/admin/users?userId=user-2&source=directory-sync&integrationId=ding-1&accountId=user-2-directory')
    await waitForCondition(() => container?.textContent?.includes('已从目录同步定位到用户 Bravo') ?? false)

    const searchInput = container!.querySelector('input[type="search"]')
    expect(searchInput).toBeInstanceOf(HTMLInputElement)
    expect(searchInput?.getAttribute('placeholder')).toBe('搜索邮箱、登录名、手机号、姓名、员工号、部门或用户 ID')
    expect((searchInput as HTMLInputElement).value).toBe('')
  })

  it('auto-focuses a deep-linked user whose row is outside the paginated first page', async () => {
    window.history.replaceState({}, '', '/admin/users?userId=user-4&source=directory-sync&integrationId=ding-1&accountId=user-4-directory')
    const state = createApiState()
    apiFetchMock.mockImplementation(createApiImplementation(callLog, state, { paginatedPageSize: 2 }))

    app = createApp(UserManagementView)
    registerRouterLink(app, true)
    app.mount(container!)
    await flushUi(20)

    const pinnedCall = callLog.find((url) => url.startsWith('/api/admin/users?') && url.includes('userId=user-4'))
    expect(pinnedCall, 'expected loadUsers to forward the deep-link userId to the backend').toBeTruthy()

    expect(container?.textContent).toContain('Delta')
    expect(container?.textContent).toContain('已从目录同步定位到用户 Delta')
  })

  it('re-loads with the pinned userId when the deep link changes on the same instance', async () => {
    const state = createApiState()
    apiFetchMock.mockImplementation(createApiImplementation(callLog, state, { paginatedPageSize: 2 }))

    app = createApp(UserManagementView)
    registerRouterLink(app, true)
    app.mount(container!)
    await flushUi(20)

    // Initially no deep link — Alpha (first row) should be selected.
    expect(container?.textContent).toContain('Alpha')

    window.history.replaceState({}, '', '/admin/users?userId=user-4&source=directory-sync&integrationId=ding-1&accountId=user-4-directory')
    await waitForCondition(() => callLog.some((url) => url.startsWith('/api/admin/users?') && url.includes('userId=user-4')))
    await waitForCondition(() => container?.textContent?.includes('已从目录同步定位到用户 Delta') ?? false)

    expect(container?.textContent).toContain('Delta')
  })

  describe('slice B: read-only 所属组织 in the member-admission block (owner ruling on #6079)', () => {
    const NONE_NOTICE = '未归属任何组织：该账号无法使用云课堂等按组织隔离的应用；请用目录管理或新建账号时的「所属组织」补齐'
    const MULTIPLE_NOTICE = '属于多个组织：登录后需在页面顶部选择组织'

    // `organizations: undefined` leaves the field out of the payload entirely (an older backend).
    function installOrganizations(organizations: unknown, overrides: { accountEnabled?: boolean } = {}): void {
      const base = createApiImplementation(callLog)
      apiFetchMock.mockImplementation(async (input: unknown, init?: RequestInit) => {
        const response = await base(input, init)
        const pathname = new URL(String(input), 'http://localhost').pathname
        if (!/^\/api\/admin\/users\/[^/]+\/member-admission$/.test(pathname)) return response
        const payload = await response.json() as { ok: boolean; data: Record<string, unknown> }
        const data: Record<string, unknown> = { ...payload.data, ...overrides }
        if (organizations !== undefined) data.organizations = organizations
        return createJsonResponse({ ...payload, data })
      })
    }

    function orgBlock(): HTMLElement | null {
      return container!.querySelector('[data-testid="member-admission-organizations"]')
    }

    function orgChips(): string[] {
      return Array.from(container!.querySelectorAll('[data-testid="member-admission-org-chip"]'))
        .map((chip) => chip.textContent?.trim() ?? '')
    }

    async function mountPage(): Promise<void> {
      app = createApp(UserManagementView)
      registerRouterLink(app)
      app.mount(container!)
      await flushUi(20)
      await openListedUser(container!, 'Alpha')
      await waitForCondition(() => callLog.some((url) => url.endsWith('/member-admission')))
      await flushUi(8)
    }

    it('one active organization: shows that org as a chip under 所属组织 and no warning', async () => {
      installOrganizations({ active: [{ orgId: 'org-alpha' }], hasTenantContext: true })
      await mountPage()
      await waitForCondition(() => orgBlock() !== null)

      expect(orgBlock()!.closest('.user-admin__section')?.querySelector('h3')?.textContent?.trim()).toBe('成员准入')
      expect(orgBlock()!.textContent).toContain('所属组织')
      expect(orgChips()).toEqual(['org-alpha'])
      expect(container!.querySelector('[data-testid="member-admission-org-chip"]')!.classList.contains('user-admin__chip--success')).toBe(true)
      expect(container!.querySelector('[data-testid="member-admission-org-none"]')).toBeNull()
      expect(container!.querySelector('[data-testid="member-admission-org-multiple"]')).toBeNull()
    })

    it('no active organization: no chips and the 未归属任何组织 sentence', async () => {
      installOrganizations({ active: [], hasTenantContext: false })
      await mountPage()
      await waitForCondition(() => orgBlock() !== null)

      expect(orgChips()).toEqual([])
      expect(container!.querySelector('[data-testid="member-admission-org-none"]')!.textContent!.trim()).toBe(NONE_NOTICE)
      expect(container!.querySelector('[data-testid="member-admission-org-multiple"]')).toBeNull()
    })

    it('two active organizations: both chips and the 属于多个组织 sentence', async () => {
      installOrganizations({ active: [{ orgId: 'org-alpha' }, { orgId: 'org-bravo' }], hasTenantContext: false })
      await mountPage()
      await waitForCondition(() => orgBlock() !== null)

      expect(orgChips()).toEqual(['org-alpha', 'org-bravo'])
      expect(container!.querySelector('[data-testid="member-admission-org-chip"]')!.classList.contains('user-admin__chip--success')).toBe(false)
      expect(container!.querySelector('[data-testid="member-admission-org-multiple"]')!.textContent!.trim()).toBe(MULTIPLE_NOTICE)
      expect(container!.querySelector('[data-testid="member-admission-org-none"]')).toBeNull()
    })

    it('older backend without the field: renders nothing for organizations, the rest of the block still renders', async () => {
      installOrganizations(undefined)
      await mountPage()
      await waitForCondition(() => container!.textContent?.includes('平台账号已启用') ?? false)

      expect(orgBlock()).toBeNull()
      expect(orgChips()).toEqual([])
      expect(container!.textContent).not.toContain(NONE_NOTICE)
      expect(container!.textContent).not.toContain(MULTIPLE_NOTICE)
    })

    it('a malformed field (no active list) is treated like an absent one, not as "no organization"', async () => {
      installOrganizations({ hasTenantContext: false })
      await mountPage()
      await waitForCondition(() => container!.textContent?.includes('平台账号已启用') ?? false)

      expect(orgBlock()).toBeNull()
      expect(container!.textContent).not.toContain(NONE_NOTICE)
    })

    it('organizations: null from the server (its read failed, "unknown") renders nothing, not 「未归属任何组织」', async () => {
      installOrganizations(null)
      await mountPage()
      await waitForCondition(() => container!.textContent?.includes('平台账号已启用') ?? false)

      expect(orgBlock()).toBeNull()
      expect(container!.textContent).not.toContain(NONE_NOTICE)
    })

    for (const [label, organizations] of [
      ['an item without a string orgId', { active: [{ orgId: 42 }], hasTenantContext: false }],
      ['an item with a whitespace-only orgId', { active: [{ orgId: '   ' }], hasTenantContext: false }],
      ['a good item next to a bad one', { active: [{ orgId: 'org-alpha' }, {}], hasTenantContext: false }],
      ['a non-boolean hasTenantContext', { active: [{ orgId: 'org-alpha' }], hasTenantContext: 'yes' }],
    ] as const) {
      it(`a malformed payload (${label}) renders nothing instead of a wrong claim`, async () => {
        installOrganizations(organizations)
        await mountPage()
        await waitForCondition(() => container!.textContent?.includes('平台账号已启用') ?? false)

        expect(orgBlock()).toBeNull()
        expect(orgChips()).toEqual([])
        expect(container!.textContent).not.toContain(NONE_NOTICE)
      })
    }

    it('disabled account: renders nothing for organizations (the login predicate reads it as none, which is not the remedy)', async () => {
      installOrganizations({ active: [], hasTenantContext: false }, { accountEnabled: false })
      await mountPage()
      await waitForCondition(() => container!.textContent?.includes('平台账号未启用') ?? false)

      expect(orgBlock()).toBeNull()
      expect(container!.textContent).not.toContain(NONE_NOTICE)
    })
  })

  it('keeps the current member session refresh spinning when an older read finishes', async () => {
    let releaseAlpha: () => void = () => {}
    let releaseBravo: () => void = () => {}
    const alphaGate = new Promise<void>((resolve) => {
      releaseAlpha = resolve
    })
    const bravoGate = new Promise<void>((resolve) => {
      releaseBravo = resolve
    })
    let alphaReads = 0
    let bravoReads = 0
    let alphaSettled = false
    const sessionItem = (id: string) => ({
      id,
      issuedAt: '2026-04-09T00:00:00.000Z',
      expiresAt: '2026-04-10T00:00:00.000Z',
      lastSeenAt: '2026-04-09T01:00:00.000Z',
    })
    const base = createApiImplementation(callLog)
    apiFetchMock.mockImplementation(async (input: unknown, init?: RequestInit) => {
      const pathname = new URL(String(input), 'http://localhost').pathname
      const sessions = pathname.match(/^\/api\/admin\/users\/([^/]+)\/sessions$/)
      if (sessions) {
        const userId = decodeURIComponent(sessions[1] ?? '')
        if (userId === 'user-1') {
          alphaReads += 1
          await alphaGate
          return {
            ok: true,
            status: 200,
            json: async () => {
              setTimeout(() => {
                alphaSettled = true
              }, 0)
              return { ok: true, data: { items: [sessionItem('stale-alpha')] } }
            },
          }
        }
        if (userId === 'user-2') {
          bravoReads += 1
          await bravoGate
          return {
            ok: true,
            status: 200,
            json: async () => ({ ok: true, data: { items: [sessionItem('bravo-live')] } }),
          }
        }
      }
      return base(input, init)
    })

    function sessionRefreshButton(): HTMLButtonElement {
      const section = Array.from(container!.querySelectorAll('.user-admin__section')).find((node) => node.querySelector('h3')?.textContent?.trim() === '会话')
      const button = section?.querySelector('button')
      if (!(button instanceof HTMLButtonElement)) throw new Error('session refresh missing')
      return button
    }

    app = createApp(UserManagementView)
    registerRouterLink(app)
    app.mount(container!)
    await flushUi(20)
    await openListedUser(container!, 'Alpha')
    await waitForCondition(() => alphaReads >= 1)
    await openListedUser(container!, 'Bravo')
    await waitForCondition(() => (
      bravoReads >= 1
      && sessionRefreshButton().textContent?.includes('刷新中...') === true
    ))
    releaseAlpha()
    await waitForCondition(() => alphaSettled)
    await settleRendered()
    expect(container!.querySelector('[data-testid="selected-user-heading"]')?.textContent).toContain('Bravo')
    expect(sessionRefreshButton().textContent).toContain('刷新中...')
    expect(container!.textContent).not.toContain('stale-alpha')

    releaseBravo()
    await waitForCondition(() => (
      container!.textContent?.includes('bravo-live') === true
      && sessionRefreshButton().textContent?.includes('刷新会话') === true
    ))
    await settleRendered()
    expect(container!.textContent).toContain('bravo-live')
    expect(container!.textContent).not.toContain('stale-alpha')
    expect(sessionRefreshButton().textContent).toContain('刷新会话')
  })

  it('drops the previous member sessions when the next member session read fails', async () => {
    let bravoSessionSettled = false
    const sessionItem = (id: string) => ({
      id,
      issuedAt: '2026-04-09T00:00:00.000Z',
      expiresAt: '2026-04-10T00:00:00.000Z',
      lastSeenAt: '2026-04-09T01:00:00.000Z',
    })
    const base = createApiImplementation(callLog)
    apiFetchMock.mockImplementation(async (input: unknown, init?: RequestInit) => {
      const pathname = new URL(String(input), 'http://localhost').pathname
      const sessions = pathname.match(/^\/api\/admin\/users\/([^/]+)\/sessions$/)
      if (sessions) {
        const userId = decodeURIComponent(sessions[1] ?? '')
        if (userId === 'user-1') {
          return { ok: true, status: 200, json: async () => ({ ok: true, data: { items: [sessionItem('alpha-sess-1')] } }) }
        }
        if (userId === 'user-2') {
          return {
            ok: false,
            status: 500,
            json: async () => {
              setTimeout(() => {
                bravoSessionSettled = true
              }, 0)
              return { ok: false, error: { message: 'sessions failed' } }
            },
          }
        }
      }
      return base(input, init)
    })
    app = createApp(UserManagementView)
    registerRouterLink(app)
    app.mount(container!)
    await flushUi(20)
    await openListedUser(container!, 'Alpha')
    await waitForCondition(() => (container!.textContent || '').includes('alpha-sess-1'))
    expect(Array.from(container!.querySelectorAll('button')).some((button) => button.textContent?.trim() === '踢下线')).toBe(true)

    await openListedUser(container!, 'Bravo')
    await waitForCondition(() => (
      bravoSessionSettled
      && container!.querySelector('[data-testid="selected-user-heading"]')?.textContent?.includes('Bravo') === true
    ))
    await settleRendered()
    expect(container!.querySelector('[data-testid="selected-user-heading"]')?.textContent).toContain('Bravo')
    expect(container!.textContent).not.toContain('alpha-sess-1')
    expect(Array.from(container!.querySelectorAll('button')).some((button) => button.textContent?.trim() === '踢下线')).toBe(false)
  })

  function lateDingTalkPayload(openId: string, enabled: boolean) {
    return {
      provider: 'dingtalk',
      userId: 'user-1',
      requireGrant: true,
      server: {
        configured: true,
        available: true,
        corpId: 'dingcorp',
        allowedCorpIds: ['dingcorp'],
        requireGrant: true,
        autoLinkEmail: false,
        autoProvision: false,
        unavailableReason: null,
      },
      grant: { exists: true, enabled, grantedBy: 'admin-1', createdAt: '2026-04-09T00:00:00.000Z', updatedAt: '2026-04-10T00:00:00.000Z' },
      identity: {
        exists: true,
        corpId: 'dingcorp',
        unionId: 'user-1-union',
        openId,
        hasUnionId: true,
        hasOpenId: true,
        lastLoginAt: null,
        createdAt: '2026-04-09T00:00:00.000Z',
        updatedAt: '2026-04-10T00:00:00.000Z',
      },
    }
  }

  it('keeps a late DingTalk grant from the previous member off the member selected now', async () => {
    let releaseGrant: () => void = () => {}
    const grantGate = new Promise<void>((resolve) => {
      releaseGrant = resolve
    })
    let grantSettled = false
    let grantEntered = false
    const base = createApiImplementation(callLog)
    apiFetchMock.mockImplementation(async (input: unknown, init?: RequestInit) => {
      const pathname = new URL(String(input), 'http://localhost').pathname
      if (/^\/api\/admin\/users\/user-1\/dingtalk-grant$/.test(pathname) && (init?.method || 'GET').toUpperCase() === 'PATCH') {
        grantEntered = true
        await grantGate
        return {
          ok: true,
          status: 200,
          json: async () => {
            setTimeout(() => {
              grantSettled = true
            }, 0)
            return { ok: true, data: lateDingTalkPayload('alpha-grant-openid', false) }
          },
        }
      }
      return base(input, init)
    })
    app = createApp(UserManagementView)
    registerRouterLink(app)
    app.mount(container!)
    await flushUi(20)
    await openListedUser(container!, 'Alpha')
    await waitForCondition(() => {
      const button = Array.from(container!.querySelectorAll('button')).find((item) => item.textContent?.trim() === '关闭钉钉扫码')
      return button instanceof HTMLButtonElement && !button.disabled
    })
    const disableGrant = Array.from(container!.querySelectorAll('button')).find((item) => item.textContent?.trim() === '关闭钉钉扫码')
    if (!(disableGrant instanceof HTMLButtonElement)) throw new Error('disable DingTalk grant missing')
    disableGrant.click()
    await waitForCondition(() => grantEntered)
    await openListedUser(container!, 'Bravo')
    await waitForCondition(() => (container!.textContent || '').includes('Open ID：user-2-open'))
    releaseGrant()
    await waitForCondition(() => grantSettled)
    await settleRendered()
    expect(container!.querySelector('[data-testid="selected-user-heading"]')?.textContent).toContain('Bravo')
    expect(container!.textContent).toContain('Open ID：user-2-open')
    expect(container!.textContent).not.toContain('alpha-grant-openid')
    expect(container!.textContent).toContain('未开通钉钉扫码')
  })

  it.each(['close', 'switch', 'unmount', 'stay'])('retries a DingTalk read only in its live detail panel (%s)', async action => {
    const { apiFetch } = await vi.importActual<typeof import('../src/utils/api')>('../src/utils/api')
    const base = createApiImplementation(callLog)
    const route = '/api/admin/users/user-1/dingtalk-access'
    let rejectRead!: (error: Error) => void
    const pending = new Promise<Response>((_, reject) => { rejectRead = reject })
    const read = vi.fn<Parameters<typeof fetch>, ReturnType<typeof fetch>>()
      .mockReturnValueOnce(pending)
      .mockResolvedValueOnce(Response.json({ ok: true, data: lateDingTalkPayload('fresh-openid', true) }))
    vi.stubGlobal('fetch', read)
    onTestFinished(() => vi.unstubAllGlobals())
    apiFetchMock.mockImplementation((path: string, init?: RequestInit) =>
      path === route ? apiFetch(path, init) : base(path, init))
    await mountMembers()
    await openListedUser(container!, 'Alpha')
    await waitForCondition(() => read.mock.calls.length === 1)

    if (action === 'switch') await openListedUser(container!, 'Bravo')
    if (action === 'unmount') {
      app!.unmount()
      app = null
    }
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    try {
      rejectRead(new TypeError('Load failed'))
      await vi.advanceTimersByTimeAsync(0)
      if (action === 'close') container!.querySelector<HTMLButtonElement>('.user-admin__detail-close')!.click()
      await vi.advanceTimersByTimeAsync(1200)
      expect(read).toHaveBeenCalledTimes(action === 'stay' ? 2 : 1)
      if (action !== 'stay') expect(read.mock.calls[0][1]?.signal?.aborted).toBe(true)
    } finally {
      vi.useRealTimers()
    }
    if (action === 'close') {
      await openListedUser(container!, 'Alpha')
      await waitForCondition(() => container!.textContent!.includes('fresh-openid'))
      expect(read).toHaveBeenCalledTimes(2)
      expect(container!.querySelector('[data-testid="dingtalk-access-load-failure"]')).toBeNull()
    }
  })

  it('does not read DingTalk access when the member panel closed before access loaded', async () => {
    const base = createApiImplementation(callLog)
    let finish!: () => void
    apiFetchMock.mockImplementation(async (path: string, init?: RequestInit) => {
      if (path === '/api/admin/users/user-1/access') await new Promise<void>(resolve => { finish = resolve })
      return base(path, init)
    })
    await mountMembers()
    findUserRow(container!, 'Alpha').querySelector<HTMLButtonElement>('button.user-admin__user-body')!.click()
    await waitForCondition(() => !!finish)
    container!.querySelector<HTMLButtonElement>('.user-admin__detail-close')!.click()
    finish()
    await waitForCondition(() => callLog.includes('/api/admin/users/user-1/member-admission'))
    expect(callLog).not.toContain('/api/admin/users/user-1/dingtalk-access')
    await openListedUser(container!, 'Alpha')
    await waitForCondition(() => callLog.includes('/api/admin/users/user-1/dingtalk-access'))
  })

  it('does not let a cancelled DingTalk read overwrite a reopened member', async () => {
    const base = createApiImplementation(callLog)
    let finish!: () => void
    const first = new Promise<void>(resolve => { finish = resolve })
    let reads = 0
    apiFetchMock.mockImplementation(async (path: string, init?: RequestInit) => {
      if (!path.endsWith('/dingtalk-access')) return base(path, init)
      if (++reads === 1) {
        await first
        return createJsonResponse({ ok: true, data: lateDingTalkPayload('old-value', false) })
      }
      return createJsonResponse({ ok: true, data: lateDingTalkPayload('new-value', true) })
    })
    await mountMembers()
    await openListedUser(container!, 'Alpha')
    await waitForCondition(() => reads === 1)
    container!.querySelector<HTMLButtonElement>('.user-admin__detail-close')!.click()
    await openListedUser(container!, 'Alpha')
    finish()
    await settleRendered()
    expect(reads).toBe(2)
    expect(container!.textContent).toContain('Open ID：new-value')
    expect(container!.textContent).not.toContain('old-value')
  })

  it('keeps a late DingTalk read from the previous member off the member selected now', async () => {
    let releaseRead: () => void = () => {}
    const readGate = new Promise<void>((resolve) => {
      releaseRead = resolve
    })
    let readSettled = false
    let alphaReads = 0
    const base = createApiImplementation(callLog)
    apiFetchMock.mockImplementation(async (input: unknown, init?: RequestInit) => {
      const pathname = new URL(String(input), 'http://localhost').pathname
      if (pathname === '/api/admin/users/user-1/dingtalk-access') {
        alphaReads += 1
        await readGate
        return {
          ok: true,
          status: 200,
          json: async () => {
            setTimeout(() => {
              readSettled = true
            }, 0)
            return { ok: true, data: lateDingTalkPayload('alpha-late-openid', true) }
          },
        }
      }
      return base(input, init)
    })
    app = createApp(UserManagementView)
    registerRouterLink(app)
    app.mount(container!)
    await flushUi(20)
    await openListedUser(container!, 'Alpha')
    await waitForCondition(() => alphaReads >= 1)
    await openListedUser(container!, 'Bravo')
    await waitForCondition(() => (container!.textContent || '').includes('Open ID：user-2-open'))
    releaseRead()
    await waitForCondition(() => readSettled)
    await settleRendered()
    expect(container!.querySelector('[data-testid="selected-user-heading"]')?.textContent).toContain('Bravo')
    expect(container!.textContent).toContain('Open ID：user-2-open')
    expect(container!.textContent).not.toContain('alpha-late-openid')
    expect(container!.textContent).toContain('未开通钉钉扫码')
  })

  function switchInviteSession(): void {
    localStorage.setItem('auth_token', 'synthetic-next-admin-token')
    window.dispatchEvent(new StorageEvent('storage', { key: 'auth_token' }))
  }

  it.each(['page', 'invite'])('retires a missing authorization identity warning on live recovery in %s', async (place) => {
    await mountMembers()
    if (place === 'invite') {
      findButtonByText(container!, '邀请用户').click()
      await settleRendered()
      expect(container!.querySelector('.user-admin__modal--open')).not.toBeNull()
    }
    authState.adminId = ''
    switchInviteSession()
    await settleRendered()
    expect(pageStatus()).toBe('当前登录身份还没读到，授权操作已暂停。')
    const before = apiFetchMock.mock.calls.length
    authState.adminId = 'restored-admin'
    window.dispatchEvent(new Event('focus'))
    await settleRendered()
    if (place === 'invite') {
      container!.querySelector<HTMLButtonElement>('.user-admin__modal--open .user-admin__modal-backdrop')!.click()
      await settleRendered()
      expect(container!.querySelector('.user-admin__modal--open')).toBeNull()
    }
    expect(pageStatus()).toBe('')
    expect(readAdminIdentity.mock.calls).toEqual([[false, { revalidate: true }]])
    expect(apiFetchMock.mock.calls).toHaveLength(before)
  })
  it.each(['current', 'late', 'signed-out', 'newer', 'changed', 'different', 'unavailable', 'failed'] as const)(
    'keeps the authorization identity warning tied to its session on %s readback',
    async (result) => {
      await mountMembers()
      let release!: (id: string | null) => void
      const pending = new Promise<string | null>((resolve) => { release = resolve })
      readAdminIdentity.mockImplementationOnce(async () => {
        const id = await pending
        if (result === 'failed') throw new Error('Identity unavailable')
        return id
      })
      authState.adminId = ''
      switchInviteSession()
      window.dispatchEvent(new Event('focus'))
      await settleRendered()
      expect(readAdminIdentity.mock.calls).toEqual([[false, { revalidate: true }]])
      const warning = '当前登录身份还没读到，授权操作已暂停。'
      expect(pageStatus()).toBe(warning)
      if (result === 'signed-out') localStorage.clear()
      if (result === 'late') {
        localStorage.setItem('auth_token', 'test-admin-session')
        window.dispatchEvent(new StorageEvent('storage', { key: 'auth_token' }))
        switchInviteSession()
        await settleRendered()
        expect(readAdminIdentity).toHaveBeenCalledTimes(3)
      }
      if (result === 'newer' || result === 'changed') {
        authState.adminId = 'intermediate-admin'
        window.dispatchEvent(new Event('focus'))
        await settleRendered()
        expect(pageStatus()).toBe('')
        authState.adminId = result === 'newer' ? '' : 'restored-admin'
        window.dispatchEvent(new Event('focus'))
        await settleRendered()
      }
      const before = apiFetchMock.mock.calls.length
      authState.adminId = result === 'different' ? 'another-admin' : 'restored-admin'
      release(result === 'unavailable' ? null : 'restored-admin')
      await settleRendered()
      const expected = result === 'changed' ? '登录身份已变化，这次结果不会写入当前成员。' : warning
      expect(pageStatus()).toBe(result === 'current' ? '' : expected)
      expect(apiFetchMock.mock.calls).toHaveLength(before)
    },
  )

  it('keeps the authorization identity warning on sign-out without a read', async () => {
    await mountMembers()
    authState.adminId = ''
    localStorage.clear()
    window.dispatchEvent(new StorageEvent('storage', { key: 'auth_token' }))
    await settleRendered()
    expect(readAdminIdentity).not.toHaveBeenCalled()
    expect(pageStatus()).toBe('当前登录身份还没读到，授权操作已暂停。')
  })

  it('keeps a newer authorization identity warning from a role click when a switch read completes', async () => {
    await mountMembers()
    let release!: (id: string) => void
    readAdminIdentity.mockReturnValueOnce(new Promise<string>((resolve) => { release = resolve }))
    authState.adminId = ''
    switchInviteSession()
    await settleRendered()
    await openListedUser(container!, 'Alpha')
    await setSelectValue(container!.querySelector<HTMLSelectElement>('[data-testid="user-role-select"]')!, 'finance_admin')
    const assign = container!.querySelector<HTMLButtonElement>('[data-testid="assign-role-button"]')!
    expect(assign.disabled).toBe(false)
    const before = apiFetchMock.mock.calls.length
    assign.click()
    await settleRendered()
    authState.adminId = 'restored-admin'
    release('restored-admin')
    await settleRendered()
    expect(pageStatus()).toBe('当前登录身份还没读到，授权操作已暂停。')
    expect(container!.querySelector('[data-testid="admin-authorization-dialog"]')).toBeNull()
    expect(apiFetchMock.mock.calls).toHaveLength(before)
  })

  it('leaves a held authorization detached without an authorization identity warning read or replay', async () => {
    const base = createApiImplementation(callLog)
    let release!: () => void
    const held = new Promise<void>((resolve) => { release = resolve })
    onTestFinished(release)
    const commitPath = '/api/admin/authorization-operations'
    const commits = () => apiFetchMock.mock.calls.filter(([url]) => url === commitPath)
    apiFetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
      if (url === commitPath) await held
      return base(url, init)
    })
    await mountMembers()
    await openListedUser(container!, 'Alpha')
    await setSelectValue(container!.querySelector<HTMLSelectElement>('[data-testid="user-role-select"]')!, 'finance_admin')
    container!.querySelector<HTMLButtonElement>('[data-testid="assign-role-button"]')!.click()
    await confirmAdminAuthorization(container!)
    await waitForCondition(() => commits().length === 1)
    authState.adminId = ''
    window.dispatchEvent(new Event('focus'))
    window.dispatchEvent(new Event('focus'))
    authState.adminId = 'restored-admin'
    window.dispatchEvent(new Event('focus'))
    release()
    await settleRendered()
    expect(readAdminIdentity).not.toHaveBeenCalled()
    const dialog = container!.querySelector<HTMLElement>('[data-testid="admin-authorization-dialog"]')!
    expect(dialog.textContent).toContain('登录身份已变化，这次结果不会写入当前成员。')
    expect(dialog.querySelector<HTMLButtonElement>('[data-testid="admin-authorization-confirm"]')!.disabled).toBe(true)
    expect(dialog.querySelector('[data-testid="admin-authorization-read-again"]:enabled')).toBeNull()
    expect(commits()).toHaveLength(1)
  })

  it('keeps a late invite list from the previous member off the member selected now', async () => {
    let releaseInvites: () => void = () => {}
    const inviteGate = new Promise<void>((resolve) => {
      releaseInvites = resolve
    })
    let alphaInviteSettled = false
    let alphaInviteReads = 0
    const inviteItem = (id: string, email: string) => ({
      id,
      email,
      user_name: email,
      status: 'pending',
      product_mode: 'platform',
      created_at: '2026-04-09T00:00:00.000Z',
      last_sent_at: '2026-04-09T00:00:00.000Z',
      invite_token: id,
    })
    const base = createApiImplementation(callLog)
    apiFetchMock.mockImplementation(async (input: unknown, init?: RequestInit) => {
      const url = new URL(String(input), 'http://localhost')
      if (url.pathname === '/api/admin/invites' && url.searchParams.get('userId') === 'user-1') {
        alphaInviteReads += 1
        await inviteGate
        return {
          ok: true,
          status: 200,
          json: async () => {
            setTimeout(() => {
              alphaInviteSettled = true
            }, 0)
            return { ok: true, data: { items: [inviteItem('invite-alpha', 'alpha-invite@example.com')] } }
          },
        }
      }
      if (url.pathname === '/api/admin/invites' && url.searchParams.get('userId') === 'user-2') {
        return {
          ok: true,
          status: 200,
          json: async () => ({ ok: true, data: { items: [inviteItem('invite-bravo', 'bravo-invite@example.com')] } }),
        }
      }
      return base(input, init)
    })
    app = createApp(UserManagementView)
    registerRouterLink(app)
    app.mount(container!)
    await flushUi(20)
    await openListedUser(container!, 'Alpha')
    await waitForCondition(() => alphaInviteReads >= 1)
    await openListedUser(container!, 'Bravo')
    await waitForCondition(() => (container!.textContent || '').includes('bravo-invite@example.com'))
    releaseInvites()
    await waitForCondition(() => alphaInviteSettled)
    await settleRendered()
    expect(container!.querySelector('[data-testid="selected-user-heading"]')?.textContent).toContain('Bravo')
    expect(container!.textContent).toContain('bravo-invite@example.com')
    expect(container!.textContent).not.toContain('alpha-invite@example.com')
  })

  describe('slice C: 加入默认组织 for a zero-org user (owner 2026-10-13)', () => {
    const JOIN_PATH = '/api/admin/directory/local/accounts'
    const ADMISSION_PATH = '/api/admin/users/user-1/member-admission'
    // What a server might put in an error body; it must never reach the page.
    const SERVER_TEXT = 'MKSLICEC a local directory account already exists for this user in this org'
    const GENERIC_FAILURE = '加入默认组织失败，请稍后重试'
    const CONFLICT_MESSAGE = '该账号已有本地目录账号或已停用，不能再加入默认组织；请到目录管理查看'
    const HISTORY_MESSAGE = '该账号在默认组织已有归属记录或离职记录，不能从本页加入；活跃归属无需处理，停用归属或离职记录请按目录管理 / 离职证据流程处理。'
    const USER_GONE_MESSAGE = '该账号已不存在，请刷新列表'
    const ZERO_ORG_CLEAR = { active: [], hasTenantContext: false, hasAnyRow: false, deprovisionApplied: false }

    type JoinResponder = () => ReturnType<typeof createJsonResponse> | Promise<ReturnType<typeof createJsonResponse>>
    let joinCalls: Array<{ method: string | undefined; body: unknown }> = []

    // Before any successful POST the member-admission read answers `organizations` (left out when undefined, an
    // older backend); after one it answers the `default` membership the route creates.
    function installJoin(
      organizations: unknown,
      options: {
        accountEnabled?: boolean
        respond?: JoinResponder
        // Per-user `organizations` overriding the shared one.
        organizationsFor?: Record<string, unknown>
        // Overrides the `userId` the admission payload claims (a malformed / mismatched answer).
        admissionUserId?: string
        // Lets a test hold (or fail) a given user's n-th admission read.
        holdAdmission?: (userId: string, callIndex: number) => Promise<void> | undefined
      } = {},
    ): void {
      joinCalls = []
      const joinedUserIds = new Set<string>()
      const admissionCalls = new Map<string, number>()
      const respond: JoinResponder = options.respond
        ?? (() => createJsonResponse({ ok: true, data: { account: { id: 'acct-1', localUserId: 'user-1' } } }))
      const base = createApiImplementation(callLog)
      apiFetchMock.mockImplementation(async (input: unknown, init?: RequestInit) => {
        const pathname = new URL(String(input), 'http://localhost').pathname
        if (pathname === JOIN_PATH) {
          callLog.push(String(input))
          const body = init?.body ? JSON.parse(String(init.body)) as { localUserId?: string } : undefined
          joinCalls.push({ method: init?.method, body })
          const response = await respond()
          if (response.ok && body?.localUserId) joinedUserIds.add(body.localUserId)
          return response
        }
        const isAdmission = pathname.startsWith('/api/admin/users/') && pathname.endsWith('/member-admission')
        const admissionUser = isAdmission ? decodeURIComponent(pathname.split('/')[4]) : ''
        if (isAdmission) {
          const callIndex = admissionCalls.get(admissionUser) ?? 0
          admissionCalls.set(admissionUser, callIndex + 1)
          const hold = options.holdAdmission?.(admissionUser, callIndex)
          if (hold) await hold
        }
        const response = await base(input, init)
        if (!isAdmission) return response
        const payload = await response.json() as { ok: boolean; data: Record<string, unknown> }
        const data: Record<string, unknown> = { ...payload.data }
        if (options.accountEnabled !== undefined) data.accountEnabled = options.accountEnabled
        if (options.admissionUserId !== undefined) data.userId = options.admissionUserId
        const ownOrganizations = options.organizationsFor && admissionUser in options.organizationsFor
          ? options.organizationsFor[admissionUser]
          : organizations
        if (joinedUserIds.has(admissionUser)) {
          data.organizations = { active: [{ orgId: 'default' }], hasTenantContext: true, hasAnyRow: true, deprovisionApplied: false }
        } else if (ownOrganizations !== undefined) {
          data.organizations = ownOrganizations
        }
        return createJsonResponse({ ...payload, data })
      })
    }

    function deferred(): { promise: Promise<void>; resolve: () => void; reject: (error: Error) => void } {
      let resolve!: () => void
      let reject!: (error: Error) => void
      const promise = new Promise<void>((res, rej) => {
        resolve = res
        reject = rej
      })
      return { promise, resolve, reject }
    }

    async function openUser(name: string, userId: string): Promise<void> {
      const row = findUserRow(container!, name)
      const detailButton = Array.from(row.querySelectorAll('button')).find((candidate) => candidate.textContent?.includes(name))
      detailButton!.click()
      await waitForCondition(() => callLog.includes(`/api/admin/users/${userId}/member-admission`))
      await flushUi(12)
    }

    async function mountPage(): Promise<void> {
      app = createApp(UserManagementView)
      registerRouterLink(app)
      app.mount(container!)
      await flushUi(20)
      await openListedUser(container!, 'Alpha')
      await waitForCondition(() => callLog.some((url) => url.endsWith('/member-admission')))
      await flushUi(8)
      await waitForCondition(() => container!.textContent?.includes('平台账号') ?? false)
    }

    function joinButton(): HTMLButtonElement | null {
      return container!.querySelector('[data-testid="join-default-org-button"]')
    }

    function confirmPanel(): HTMLElement | null {
      return container!.querySelector('[data-testid="join-default-org-confirm"]')
    }

    function orgChips(): string[] {
      return Array.from(container!.querySelectorAll('[data-testid="member-admission-org-chip"]'))
        .map((chip) => chip.textContent?.trim() ?? '')
    }

    function admissionLoads(): number {
      return callLog.filter((url) => url.includes(ADMISSION_PATH)).length
    }

    function errorStatus(): string {
      return container!.querySelector('.user-admin__status--error')?.textContent?.trim() ?? ''
    }

    async function confirmJoin(): Promise<void> {
      joinButton()!.click()
      await flushUi()
      container!.querySelector<HTMLButtonElement>('[data-testid="join-default-org-confirm-submit"]')!.click()
      await waitForCondition(() => joinCalls.length === 1)
      await flushUi(12)
    }

    for (const [label, organizations, accountEnabled] of [
      ['an older backend without organizations', undefined, true],
      ['organizations without the two slice-C booleans', { active: [], hasTenantContext: false }, true],
      ['hasAnyRow missing', { active: [], hasTenantContext: false, deprovisionApplied: false }, true],
      ['deprovisionApplied missing', { active: [], hasTenantContext: false, hasAnyRow: false }, true],
      ['hasAnyRow as a non-boolean', { ...ZERO_ORG_CLEAR, hasAnyRow: 'false' }, true],
      ['hasAnyRow: null (its read failed)', { ...ZERO_ORG_CLEAR, hasAnyRow: null }, true],
      ['deprovisionApplied: null (its read failed)', { ...ZERO_ORG_CLEAR, deprovisionApplied: null }, true],
      ['both slice-C booleans null', { ...ZERO_ORG_CLEAR, hasAnyRow: null, deprovisionApplied: null }, true],
      ['one active organization', { ...ZERO_ORG_CLEAR, active: [{ orgId: 'org-alpha' }] }, true],
      ['a prior membership row (hasAnyRow)', { ...ZERO_ORG_CLEAR, hasAnyRow: true }, true],
      ['an applied deprovision', { ...ZERO_ORG_CLEAR, deprovisionApplied: true }, true],
      ['a disabled account', ZERO_ORG_CLEAR, false],
    ] as const) {
      it(`hides 加入默认组织 for ${label}`, async () => {
        installJoin(organizations, { accountEnabled })
        await mountPage()

        expect(joinButton()).toBeNull()
        expect(container!.textContent).not.toContain('加入默认组织')
      })
    }

    it('shows 加入默认组织 only when all conditions are positively clear, and asks before writing', async () => {
      installJoin(ZERO_ORG_CLEAR)
      await mountPage()
      await waitForCondition(() => joinButton() !== null)

      expect(joinButton()!.textContent!.trim()).toBe('加入默认组织')
      expect(confirmPanel()).toBeNull()

      joinButton()!.click()
      await flushUi()
      const panel = confirmPanel()
      expect(panel).not.toBeNull()
      expect(panel!.getAttribute('role')).toBe('dialog')
      const items = Array.from(panel!.querySelectorAll('li')).map((item) => item.textContent?.trim())
      expect(items).toEqual([
        '会为该账号创建一条本地目录账号与链接（目录管理里可见）；',
        '加入组织后该用户进入考勤全员名册（自动缺勤 / 年假累计 / 考勤报表 / 汇总会计入）；',
        '用户需重新登录或刷新后，云课堂等按组织隔离的应用才可用。',
      ])
      expect(panel!.querySelector('[data-testid="join-default-org-confirm-undo"]')!.textContent!.trim())
        .toBe('此操作不能在本页撤销；撤销需运维调用目录接口归档该本地目录账号（界面暂无），归档后也不能再经本按钮加入。')
      expect(joinCalls).toEqual([])

      container!.querySelector<HTMLButtonElement>('[data-testid="join-default-org-confirm-cancel"]')!.click()
      await flushUi()
      expect(confirmPanel()).toBeNull()
      expect(joinCalls).toEqual([])
    })

    for (const [label, account] of [
      ['different user', { id: 'acct-1', localUserId: 'user-2' }],
      ['null user', { id: 'acct-1', localUserId: null }],
      ['missing user', { id: 'acct-1' }],
      ['blank account ID', { id: '  ', localUserId: 'user-1' }],
    ] as const) {
      it(`requires a receipt for the selected local member: ${label}`, async () => {
        installJoin(ZERO_ORG_CLEAR, {
          respond: () => createJsonResponse({ ok: true, data: { account } }),
        })
        await mountPage()
        await waitForCondition(() => joinButton() !== null)
        const loadsBefore = admissionLoads()

        await confirmJoin()

        expect(joinCalls).toEqual([{ method: 'POST', body: { localUserId: 'user-1' } }])
        expect(container!.textContent).not.toContain('已加入默认组织')
        expect(errorStatus()).toBe('本次回执无法确认加入结果；请以「刷新准入状态」后的组织归属为准。')
        expect(admissionLoads()).toBe(loadsBefore)
      })
    }

    it('on confirm posts the user id, reloads the admission and shows the default chip', async () => {
      installJoin(ZERO_ORG_CLEAR)
      await mountPage()
      await waitForCondition(() => joinButton() !== null)
      const loadsBefore = admissionLoads()

      await confirmJoin()

      expect(joinCalls).toEqual([{ method: 'POST', body: { localUserId: 'user-1' } }])
      await waitForCondition(() => orgChips().length > 0)
      expect(admissionLoads()).toBeGreaterThan(loadsBefore)
      expect(orgChips()).toEqual(['default'])
      expect(joinButton()).toBeNull()
      expect(confirmPanel()).toBeNull()
      expect(container!.querySelector('[data-testid="member-admission-org-none"]')).toBeNull()
      expect(container!.textContent).toContain('已加入默认组织')
      expect(errorStatus()).toBe('')
    })

    it('disables the button while the request is in flight', async () => {
      let release: (() => void) | null = null
      installJoin(ZERO_ORG_CLEAR, {
        respond: () => new Promise((resolve) => {
          release = () => resolve(createJsonResponse({ ok: true, data: { account: { id: 'acct-1', localUserId: 'user-1' } } }))
        }),
      })
      await mountPage()
      await waitForCondition(() => joinButton() !== null)

      await confirmJoin()

      expect(joinButton()!.disabled).toBe(true)
      expect(joinButton()!.textContent!.trim()).toBe('加入中...')
      release!()
      await waitForCondition(() => orgChips().length > 0)
      expect(joinButton()).toBeNull()
    })

    it('a confirm panel opened for one user is not shown for another user', async () => {
      installJoin(ZERO_ORG_CLEAR)
      await mountPage()
      await waitForCondition(() => joinButton() !== null)
      joinButton()!.click()
      await flushUi()
      expect(confirmPanel()).not.toBeNull()

      const bravoRow = findUserRow(container!, 'Bravo')
      const bravoDetailButton = Array.from(bravoRow.querySelectorAll('button')).find((candidate) => candidate.textContent?.includes('Bravo'))
      bravoDetailButton!.click()
      await waitForCondition(() => callLog.includes('/api/admin/users/user-2/member-admission'))
      await flushUi(12)

      expect(joinButton()).not.toBeNull()
      expect(confirmPanel()).toBeNull()
      expect(joinCalls).toEqual([])
    })

    async function mountWithHeldFirstAdmission(): Promise<void> {
      app = createApp(UserManagementView)
      registerRouterLink(app)
      app.mount(container!)
      await flushUi(20)
      await waitForCondition(() => container!.querySelector('.user-admin__user') !== null)
      await openListedUser(container!, 'Alpha')
    }

    it("refuter scenario: user-1's slow admission landing while user-2 is shown neither replaces user-2's panel nor offers a join", async () => {
      const heldAlpha = deferred()
      installJoin(ZERO_ORG_CLEAR, {
        organizationsFor: { 'user-2': { active: [{ orgId: 'org-bravo' }], hasTenantContext: true, hasAnyRow: true, deprovisionApplied: false } },
        holdAdmission: (userId, callIndex) => (userId === 'user-1' && callIndex === 0 ? heldAlpha.promise : undefined),
      })
      await mountWithHeldFirstAdmission()
      await openUser('Bravo', 'user-2')
      await waitForCondition(() => orgChips().length > 0)
      expect(orgChips()).toEqual(['org-bravo'])

      heldAlpha.resolve()
      await waitForCondition(() => callLog.includes(ADMISSION_PATH))
      await flushUi(12)

      expect(orgChips()).toEqual(['org-bravo'])
      expect(container!.querySelector('[data-testid="member-admission-org-none"]')).toBeNull()
      expect(joinButton()).toBeNull()
      expect(joinCalls).toEqual([])
    })

    it("user-1's slow admission failing while user-2 is shown does not wipe user-2's panel", async () => {
      const heldAlpha = deferred()
      installJoin(ZERO_ORG_CLEAR, {
        organizationsFor: { 'user-2': { active: [{ orgId: 'org-bravo' }], hasTenantContext: true, hasAnyRow: true, deprovisionApplied: false } },
        holdAdmission: (userId, callIndex) => (userId === 'user-1' && callIndex === 0 ? heldAlpha.promise : undefined),
      })
      await mountWithHeldFirstAdmission()
      await openUser('Bravo', 'user-2')
      await waitForCondition(() => orgChips().length > 0)

      heldAlpha.reject(new Error('MKSLICEC late failure'))
      await flushUi(20)

      expect(orgChips()).toEqual(['org-bravo'])
      expect(container!.querySelector('[data-testid="member-admission-load-failure"]')).toBeNull()
    })

    it('a member-admission success for another user clears the panel and records a load failure', async () => {
      installJoin(ZERO_ORG_CLEAR, { admissionUserId: 'user-other' })
      app = createApp(UserManagementView)
      registerRouterLink(app)
      app.mount(container!)
      await flushUi(20)
      await openListedUser(container!, 'Alpha')
      await waitForCondition(() => container!.querySelector('[data-testid="member-admission-load-failure"]') !== null)
      await settleRendered()

      expect(container!.querySelector('[data-testid="member-admission-org-none"]')).toBeNull()
      expect(container!.querySelector('[data-testid="member-admission-organizations"]')).toBeNull()
      expect(joinButton()).toBeNull()
      expect(container!.textContent).not.toContain('user-other')
      expect(container!.querySelector('[data-testid="member-admission-load-failure"]')!.textContent).toContain('成员准入信息暂时无法加载')
    })

    it('a confirm clicked after the selection moved (before the page re-rendered) posts nothing and says so', async () => {
      installJoin(ZERO_ORG_CLEAR)
      await mountPage()
      await waitForCondition(() => joinButton() !== null)
      joinButton()!.click()
      await flushUi()
      const submit = container!.querySelector<HTMLButtonElement>('[data-testid="join-default-org-confirm-submit"]')!

      const bravoRow = findUserRow(container!, 'Bravo')
      Array.from(bravoRow.querySelectorAll('button')).find((candidate) => candidate.textContent?.includes('Bravo'))!.click()
      submit.click()
      await waitForCondition(() => callLog.includes('/api/admin/users/user-2/member-admission'))
      await flushUi(12)

      expect(joinCalls).toEqual([])
      expect(errorStatus()).toBe(GENERIC_FAILURE)
    })

    it("a join in flight for user-1 does not mark user-2's button, and its success is not announced under user-2", async () => {
      let release: (() => void) | null = null
      installJoin(ZERO_ORG_CLEAR, {
        respond: () => new Promise((resolve) => {
          release = () => resolve(createJsonResponse({ ok: true, data: { account: { id: 'acct-1', localUserId: 'user-1' } } }))
        }),
      })
      await mountPage()
      await waitForCondition(() => joinButton() !== null)
      await confirmJoin()
      expect(joinButton()!.disabled).toBe(true)

      await openUser('Bravo', 'user-2')
      await waitForCondition(() => joinButton() !== null)
      expect(joinButton()!.disabled).toBe(false)
      expect(joinButton()!.textContent!.trim()).toBe('加入默认组织')
      const alphaLoadsBefore = admissionLoads()

      release!()
      await flushUi(20)

      expect(container!.textContent).not.toContain('已加入默认组织')
      expect(admissionLoads()).toBe(alphaLoadsBefore)
      expect(joinButton()).not.toBeNull()
      expect(joinButton()!.disabled).toBe(false)
    })

    for (const [label, respond, expected] of [
      [
        '404 DIRECTORY_LOCAL_NOT_FOUND (the user was deleted meanwhile)',
        () => createJsonResponse({ ok: false, error: { code: 'DIRECTORY_LOCAL_NOT_FOUND', message: SERVER_TEXT } }, 404),
        USER_GONE_MESSAGE,
      ],
      [
        'the not-found code on a non-404 status',
        () => createJsonResponse({ ok: false, error: { code: 'DIRECTORY_LOCAL_NOT_FOUND', message: SERVER_TEXT } }, 400),
        GENERIC_FAILURE,
      ],
      [
        '404 with another code',
        () => createJsonResponse({ ok: false, error: { code: 'NOT_FOUND', message: SERVER_TEXT } }, 404),
        GENERIC_FAILURE,
      ],
      [
        '409 DIRECTORY_LOCAL_CONFLICT (existing account / inactive user)',
        () => createJsonResponse({ ok: false, error: { code: 'DIRECTORY_LOCAL_CONFLICT', message: SERVER_TEXT } }, 409),
        CONFLICT_MESSAGE,
      ],
      [
        '409 DIRECTORY_LOCAL_ORG_MEMBERSHIP_HISTORY (prior membership or deprovision)',
        () => createJsonResponse({ ok: false, error: { code: 'DIRECTORY_LOCAL_ORG_MEMBERSHIP_HISTORY', message: SERVER_TEXT } }, 409),
        HISTORY_MESSAGE,
      ],
      [
        '409 with an unknown code',
        () => createJsonResponse({ ok: false, error: { code: 'SOMETHING_ELSE', message: SERVER_TEXT } }, 409),
        GENERIC_FAILURE,
      ],
      [
        'a known conflict code on a non-409 status',
        () => createJsonResponse({ ok: false, error: { code: 'DIRECTORY_LOCAL_CONFLICT', message: SERVER_TEXT } }, 400),
        GENERIC_FAILURE,
      ],
      [
        '500',
        () => createJsonResponse({ ok: false, error: { code: 'DIRECTORY_LOCAL_INTERNAL_ERROR', message: SERVER_TEXT } }, 500),
        GENERIC_FAILURE,
      ],
      [
        'a 2xx without the created account',
        () => createJsonResponse({ ok: true, data: { message: SERVER_TEXT } }),
        '本次回执无法确认加入结果；请以「刷新准入状态」后的组织归属为准。',
      ],
      [
        'a network failure',
        () => Promise.reject(new Error(SERVER_TEXT)),
        GENERIC_FAILURE,
      ],
    ] as const) {
      it(`maps ${label} to this page's sentence, never the server text, and does not reload`, async () => {
        installJoin(ZERO_ORG_CLEAR, { respond })
        await mountPage()
        await waitForCondition(() => joinButton() !== null)
        const loadsBefore = admissionLoads()

        await confirmJoin()

        expect(errorStatus()).toBe(expected)
        expect(container!.textContent).not.toContain('MKSLICEC')
        expect(container!.textContent).not.toContain('已加入默认组织')
        expect(admissionLoads()).toBe(loadsBefore)
        expect(joinButton()).not.toBeNull()
      })
    }
  })

  describe('local member profile completion for an enabled default-org member', () => {
    const PROFILE_PATH = '/api/admin/directory/local/member-profiles'
    const ADMISSION_PATH = '/api/admin/users/user-1/member-admission'
    const SERVER_TEXT = 'MKLOCALPROFILE private backend failure text'
    const GENERIC_FAILURE = '未能确认补建结果。请先点击「刷新准入状态」核对本地目录档案。'
    const DEFAULT_ORGANIZATIONS = {
      active: [{ orgId: 'default' }],
      hasTenantContext: true,
      hasAnyRow: true,
      deprovisionApplied: false,
    }
    const DEPARTMENTS = [
      { id: 'dept-production-a', name: '生产部' },
      { id: 'dept-production-b', name: '生产部' },
      { id: 'dept-quality', name: '质量部' },
    ]

    type ProfileResponder = () => ReturnType<typeof createJsonResponse> | Promise<ReturnType<typeof createJsonResponse>>
    let profileCalls: Array<{ method: string | undefined; body: unknown }> = []

    function installLocalProfile(options: {
      organizations?: unknown
      departments?: unknown
      accountEnabled?: boolean
      directoryMemberships?: unknown
      admissionUserId?: string
      archivedOnReadback?: boolean
      respond?: ProfileResponder
    } = {}): void {
      profileCalls = []
      let created = false
      const respond: ProfileResponder = options.respond ?? (() => createJsonResponse({
        ok: true,
        data: { localUserId: 'user-1', departmentId: 'dept-production-b', accountId: 'local-account-1' },
      }))
      const base = createApiImplementation(callLog)
      apiFetchMock.mockImplementation(async (input: unknown, init?: RequestInit) => {
        const pathname = new URL(String(input), 'http://localhost').pathname
        if (pathname === PROFILE_PATH) {
          callLog.push(String(input))
          const body = init?.body ? JSON.parse(String(init.body)) as { localUserId?: string } : undefined
          profileCalls.push({ method: init?.method, body })
          const response = await respond()
          if (response.ok && body?.localUserId) created = true
          return response
        }
        const response = await base(input, init)
        if (!/^\/api\/admin\/users\/[^/]+\/member-admission$/.test(pathname)) return response
        const payload = await response.json() as { ok: boolean; data: Record<string, unknown> }
        const data: Record<string, unknown> = {
          ...payload.data,
          organizations: options.organizations ?? DEFAULT_ORGANIZATIONS,
          directoryMemberships: options.directoryMemberships ?? [],
          accountEnabled: options.accountEnabled ?? true,
        }
        if (options.departments !== undefined) data.localProfileDepartments = options.departments
        if (options.admissionUserId !== undefined) data.userId = options.admissionUserId
        if (created) {
          data.directoryMemberships = [{
            integrationId: 'local-1',
            integrationName: '本地目录',
            provider: 'local',
            corpId: null,
            directoryAccountId: 'local-account-1',
            externalUserId: 'user-1',
            name: 'Alpha',
            email: 'alpha@example.com',
            mobile: null,
            accountEnabled: !options.archivedOnReadback,
            accountUpdatedAt: '2026-12-14T00:00:00.000Z',
            linkStatus: 'profile',
            matchStrategy: 'local_member_profile',
            reviewedBy: null,
            reviewNote: null,
            linkUpdatedAt: '2026-12-14T00:00:00.000Z',
            departmentPaths: ['生产部'],
          }]
          delete data.localProfileDepartments
        }
        return createJsonResponse({ ...payload, data })
      })
    }

    function profilePanel(): HTMLElement | null {
      return container!.querySelector('[data-testid="local-member-profile"]')
    }

    function departmentSelect(): HTMLSelectElement | null {
      return container!.querySelector('[data-testid="local-member-profile-department"]')
    }

    function openButton(): HTMLButtonElement | null {
      return container!.querySelector('[data-testid="local-member-profile-open"]')
    }

    function confirmPanel(): HTMLElement | null {
      return container!.querySelector('[data-testid="local-member-profile-confirm"]')
    }

    function confirmButton(): HTMLButtonElement | null {
      return container!.querySelector('[data-testid="local-member-profile-submit"]')
    }

    function errorText(): string {
      return container!.querySelector('[data-testid="local-member-profile-error"]')?.textContent?.trim() ?? ''
    }

    function admissionLoads(): number {
      return callLog.filter((url) => url.includes(ADMISSION_PATH)).length
    }

    async function mountPage(): Promise<void> {
      app = createApp(UserManagementView)
      registerRouterLink(app)
      app.mount(container!)
      await flushUi(20)
      await openListedUser(container!, 'Alpha')
      await waitForCondition(() => callLog.includes(ADMISSION_PATH))
      await flushUi(12)
    }

    async function chooseAndOpen(departmentId = 'dept-production-b'): Promise<void> {
      await waitForCondition(() => departmentSelect() !== null)
      await setSelectValue(departmentSelect()!, departmentId)
      openButton()!.click()
      await flushUi()
    }

    it('keeps the original UI and old zero-org entry when the optional department field is absent', async () => {
      installLocalProfile({
        organizations: { active: [], hasTenantContext: false, hasAnyRow: false, deprovisionApplied: false },
      })
      await mountPage()

      expect(profilePanel()).toBeNull()
      expect(container!.textContent).not.toContain('补建本地目录档案')
      expect(container!.querySelector('[data-testid="join-default-org-button"]')).not.toBeNull()
      expect(container!.querySelector('[data-testid="member-admission-org-none"]')).not.toBeNull()
    })

    for (const [label, options] of [
      ['a disabled account', { accountEnabled: false, departments: DEPARTMENTS }],
      ['no active organization', { organizations: { ...DEFAULT_ORGANIZATIONS, active: [] }, departments: DEPARTMENTS }],
      ['two active organizations', { organizations: { ...DEFAULT_ORGANIZATIONS, active: [{ orgId: 'default' }, { orgId: 'other' }] }, departments: DEPARTMENTS }],
      ['a non-default active organization', { organizations: { ...DEFAULT_ORGANIZATIONS, active: [{ orgId: 'other' }] }, departments: DEPARTMENTS }],
      ['hasAnyRow not positively true', { organizations: { ...DEFAULT_ORGANIZATIONS, hasAnyRow: false }, departments: DEPARTMENTS }],
      ['deprovisionApplied not positively false', { organizations: { ...DEFAULT_ORGANIZATIONS, deprovisionApplied: true }, departments: DEPARTMENTS }],
      ['an existing directory membership', { directoryMemberships: [{ departmentPaths: [] }], departments: DEPARTMENTS }],
      ['an admission for another user', { admissionUserId: 'user-other', departments: DEPARTMENTS }],
      ['null departments', { departments: null }],
      ['empty departments', { departments: [] }],
      ['a non-array department field', { departments: { id: 'dept-1', name: '生产部' } }],
      ['a blank department id', { departments: [{ id: ' ', name: '生产部' }] }],
      ['a blank department name', { departments: [{ id: 'dept-1', name: '' }] }],
      ['a malformed department beside a valid one', { departments: [{ id: 'dept-1', name: '生产部' }, { id: 2, name: '质量部' }] }],
      ['duplicate department ids', { departments: [{ id: 'dept-1', name: '生产部' }, { id: 'dept-1', name: '质量部' }] }],
    ] as const) {
      it(`hides the new action for ${label}`, async () => {
        installLocalProfile(options)
        await mountPage()

        expect(profilePanel()).toBeNull()
        expect(profileCalls).toEqual([])
      })
    }

    it('returns focus to the visible menu trigger when closing a member opened from Edit', async () => {
      installLocalProfile({ departments: DEPARTMENTS })
      await mountPage()
      container!.querySelector<HTMLButtonElement>('.user-admin__detail-close')!.click()
      await flushUi()
      const row = findUserRow(container!, 'Alpha')
      const menu = row.querySelector<HTMLButtonElement>('[aria-haspopup="menu"]')!
      menu.click()
      await flushUi()
      row.querySelector<HTMLButtonElement>('[role="menuitem"]')!.click()
      await flushUi()
      expect(document.activeElement?.textContent?.trim()).toBe('基础资料')
      container!.querySelector<HTMLButtonElement>('.user-admin__detail-close')!.click()
      await flushUi()
      expect(document.activeElement).toBe(menu)
      expect(menu.getAttribute('aria-expanded')).toBe('false')
    })

    it('keeps focus with a different section when a profile write fails later', async () => {
      let finish!: () => void
      const held = new Promise<void>(resolve => { finish = resolve })
      installLocalProfile({ departments: DEPARTMENTS, respond: async () => {
        await held
        return createJsonResponse({ ok: false }, 500)
      } })
      await mountPage()
      await chooseAndOpen()
      confirmButton()!.click()
      await waitForCondition(() => profileCalls.length === 1)
      const section = container!.querySelectorAll<HTMLElement>('[data-member-section]')[3]
      section.focus()
      finish()
      await waitForCondition(() => errorText() === GENERIC_FAILURE)
      await flushUi()
      expect(document.activeElement).toBe(section)
      expect(departmentSelect()!.value).toBe('dept-production-b')
      expect(findButtonByText(container!, '刷新准入状态').disabled).toBe(false)
    })

    it('keeps the last section active when it is too short to reach the sticky header', async () => {
      installLocalProfile({ departments: DEPARTMENTS })
      await mountPage()
      const panel = container!.querySelector<HTMLElement>('.user-admin__panel--detail')!
      const headings = panel.querySelectorAll<HTMLElement>('[data-member-section]')
      expect(headings).toHaveLength(5)
      headings.forEach((heading, i) => {
        heading.getBoundingClientRect = () => new DOMRect(0, (i - 3) * 140, 240, 26)
      })
      Object.defineProperties(panel, { scrollHeight: { value: 1200 }, clientHeight: { value: 600 } })
      panel.scrollTop = 599.5
      panel.dispatchEvent(new Event('scroll'))
      await flushUi()
      expect(panel.querySelector('nav [aria-current]')?.textContent).toBe('管理范围')
      panel.scrollTop = 570
      panel.dispatchEvent(new Event('scroll'))
      await flushUi()
      expect(panel.querySelector('nav [aria-current]')?.textContent).toBe('插件使用')
    })

    it.each(['success', 'failure'])('keeps the profile submission pending when an older refresh finishes first (%s)', async (outcome) => {
      let releaseWrite!: () => void
      const write = new Promise<void>(resolve => { releaseWrite = resolve })
      installLocalProfile({
        departments: DEPARTMENTS,
        respond: async () => {
          await write
          return createJsonResponse({ ok: true, data: { localUserId: 'user-1', departmentId: 'dept-production-b', accountId: 'local-account-1' } })
        },
      })
      await mountPage()
      let releaseRead!: () => void
      const read = new Promise<void>(resolve => { releaseRead = resolve })
      const previous = apiFetchMock.getMockImplementation()!
      let held = false
      apiFetchMock.mockImplementation(async (input: unknown, init?: RequestInit) => {
        const response = await previous(input, init)
        if (!held && String(input).endsWith(ADMISSION_PATH)) {
          held = true
          await read
          if (outcome === 'failure') return createJsonResponse({ ok: false }, 503)
        }
        return response
      })
      findButtonByText(container!, '刷新准入状态').click()
      await waitForCondition(() => held)
      await chooseAndOpen()
      confirmButton()!.click()
      await waitForCondition(() => profileCalls.length === 1)
      releaseRead()
      await flushUi(12)
      const stillPending = confirmButton()?.disabled
      const blocked = findButtonByText(container!, '刷新插件准入').disabled
      releaseWrite()
      await flushUi(20)
      expect(stillPending).toBe(true)
      expect(blocked).toBe(true)
      expect(profileCalls).toHaveLength(1)
      expect(container!.textContent).toContain('已补建本地目录档案')
      expect(container!.querySelector('[data-testid="member-admission-load-failure"]')).toBeNull()
    })

    it('does not show a success receipt for a profile archived before readback', async () => {
      installLocalProfile({ departments: DEPARTMENTS, archivedOnReadback: true })
      await mountPage()
      await chooseAndOpen()
      confirmButton()!.click()
      await waitForCondition(() => container!.textContent?.includes('档案状态：停用') ?? false)
      await flushUi()
      expect(container!.textContent).not.toContain('已补建本地目录档案')
      expect(container!.textContent).not.toContain('本次主部门为')
      expect(profileCalls).toHaveLength(1)
    })

    it('keeps member navigation local and lets Escape return from confirmation to the selected department', async () => {
      installLocalProfile({ departments: DEPARTMENTS })
      await mountPage()
      const drawer = container!.querySelector('.user-admin__panel--detail')!
      const nav = drawer.querySelector('nav[aria-label="成员详情分区"]')!
      const sections = Array.from(nav.querySelectorAll('button'))
      expect(sections.map(item => item.textContent?.trim())).toEqual(['基础资料', '角色权限', '成员准入', '插件使用', '管理范围'])
      const before = window.location.href
      sections[2].click()
      expect(document.activeElement?.textContent?.trim()).toBe('成员准入')
      expect(window.location.href).toBe(before)
      await chooseAndOpen()
      expect(confirmPanel()!.contains(document.activeElement)).toBe(true)
      expect(departmentSelect()!.closest('[hidden]')).not.toBeNull()
      document.activeElement!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
      await flushUi(3)
      expect(drawer.classList.contains('user-admin__panel--detail-open')).toBe(true)
      expect(confirmPanel()).toBeNull()
      expect(departmentSelect()!.value).toBe('dept-production-b')
      expect(departmentSelect()!.closest('[hidden]')).toBeNull()
      expect(document.activeElement).toBe(openButton())
      expect(profileCalls).toEqual([])
    })

    it.each(['success', '503', 'throw'])('ignores a late %s from an earlier refresh after the profile is saved', async (outcome) => {
      installLocalProfile({ departments: DEPARTMENTS })
      await mountPage()
      let release!: () => void
      const gate = new Promise<void>((resolve) => { release = resolve })
      let held = false
      const previous = apiFetchMock.getMockImplementation()!
      apiFetchMock.mockImplementation(async (input: unknown, init?: RequestInit) => {
        const response = await previous(input, init)
        if (!held && String(input).endsWith(ADMISSION_PATH)) {
          held = true
          await gate
          if (outcome === '503') return createJsonResponse({ ok: false }, 503)
          if (outcome === 'throw') throw new Error('stale admission read failed')
        }
        return response
      })
      findButtonByText(container!, '刷新准入状态').click()
      await waitForCondition(() => held)
      await chooseAndOpen()
      confirmButton()!.click()
      await waitForCondition(() => container!.textContent?.includes('本地目录档案 1') ?? false)
      await flushUi(12)
      expect(profileCalls).toHaveLength(1)
      release()
      await flushUi(12)
      expect(container!.textContent).toContain('本地目录档案 1')
      expect(profilePanel()).toBeNull()
      expect(container!.querySelector('[data-testid="member-admission-load-failure"]')).toBeNull()
      expect(profileCalls).toHaveLength(1)
    })

    it.each(['organization', 'administrator', 'before notification'])('drops the old profile confirmation on switch (%s)', async (mode) => {
      onTestFinished(() => localStorage.removeItem('tenantId'))
      installLocalProfile({ departments: DEPARTMENTS })
      await mountPage()
      await chooseAndOpen()
      const submit = confirmButton()!
      if (mode === 'administrator') {
        authState.adminId = 'second-admin'
        localStorage.setItem('auth_token', 'second-admin-session')
        notifyAuthPrincipalChange()
      } else {
        localStorage.setItem('tenantId', 'beta')
        if (mode === 'organization') window.dispatchEvent(new StorageEvent('storage', { key: 'tenantId' }))
      }
      await flushUi()
      if (mode !== 'before notification') expect(confirmPanel()).toBeNull()
      submit.click()
      await flushUi()
      expect(profileCalls).toEqual([])
      expect(confirmPanel()).toBeNull()
      expect(container!.querySelector('.user-admin__panel--detail-open')).toBeNull()
    })

    it.each([true, false])('discards the profile receipt when the administrator changes while saving (notified=%s)', async (notified) => {
      let release!: () => void
      const held = new Promise<void>((resolve) => { release = resolve })
      installLocalProfile({
        departments: DEPARTMENTS,
        respond: async () => {
          await held
          return createJsonResponse({ ok: true, data: { localUserId: 'user-1', departmentId: 'dept-production-b', accountId: 'local-account-1' } })
        },
      })
      await mountPage()
      await chooseAndOpen()
      const loadsBefore = admissionLoads()
      confirmButton()!.click()
      await waitForCondition(() => profileCalls.length === 1)
      const request = apiFetchMock.mock.calls.find(([url]) => url === PROFILE_PATH)?.[1] as ApiFetchOptions
      const original = new Headers(authHeaders())
      expect(() => request.assertSession!(original)).not.toThrow()
      authState.adminId = 'second-admin'
      localStorage.setItem('auth_token', 'second-admin-session')
      if (notified) notifyAuthPrincipalChange()
      expect(() => request.assertSession!(original)).toThrow()
      release()
      await flushUi(20)
      expect(admissionLoads()).toBe(loadsBefore)
      expect(container!.textContent).not.toContain('已补建本地目录档案')
      expect(profilePanel()).toBeNull()
      expect(profileCalls).toHaveLength(1)
    })

    it('requires an explicit department, distinguishes duplicate names, confirms the target, and refreshes after a matched receipt', async () => {
      installLocalProfile({ departments: DEPARTMENTS })
      await mountPage()
      await waitForCondition(() => profilePanel() !== null)
      const loadsBefore = admissionLoads()

      expect(openButton()!.disabled).toBe(true)
      expect(Array.from(departmentSelect()!.options).map((option) => option.textContent?.trim())).toEqual([
        '请选择主部门',
        '生产部（dept-production-a）',
        '生产部（dept-production-b）',
        '质量部',
      ])
      await chooseAndOpen()
      expect(profileCalls).toEqual([])
      expect(openButton()).toBeNull()
      expect(departmentSelect()!.disabled).toBe(true)
      expect(confirmPanel()!.getAttribute('role')).toBe('dialog')
      expect(confirmPanel()!.textContent).toContain('目标用户：Alpha（user-1）')
      expect(confirmPanel()!.textContent).toContain('主部门：生产部（dept-production-b）')
      expect(confirmPanel()!.textContent).toContain('核对完整编号')
      expect(confirmPanel()!.textContent).toContain('用户 ID：user-1')
      expect(confirmPanel()!.textContent).toContain('部门 ID：dept-production-b')
      expect(confirmPanel()!.textContent).toContain('补建档案后，主部门将参与通讯录的号码可见性判断。组织归属和主管设置保持不变。')
      expect(confirmPanel()!.textContent).not.toContain('部门权限')
      expect(confirmPanel()!.textContent).not.toContain('；')

      confirmButton()!.click()
      await waitForCondition(() => admissionLoads() > loadsBefore)
      await flushUi(12)

      expect(profileCalls).toEqual([{
        method: 'POST',
        body: { localUserId: 'user-1', departmentId: 'dept-production-b' },
      }])
      expect(container!.textContent).toContain('已补建本地目录档案')
      const receipt = container!.querySelector('[data-testid="member-admission-organizations"] [role="status"]')!
      expect(receipt.querySelector('strong')?.textContent).toBe('已补建本地目录档案')
      expect(receipt.querySelector('span')?.textContent).toBe('本次主部门为生产部（dept-production-b）')
      expect(container!.textContent?.match(/已补建本地目录档案/g)).toHaveLength(1)
      expect(container!.textContent).toContain('本地目录档案 1')
      expect(container!.textContent).not.toContain('目录已链接 1')
      expect(container!.textContent).not.toContain('local_member_profile')
      expect(errorText()).toBe('')
      expect(profilePanel()).toBeNull()
      container!.querySelector<HTMLButtonElement>('[aria-label="关闭成员详情"]')!.click()
      await flushUi()
      await openListedUser(container!, 'Alpha')
      expect(container!.textContent).not.toContain('已补建本地目录档案')
      expect(container!.textContent).toContain('本地目录档案 1')
    })

    it('checks the saved profile on manual refresh after an incomplete receipt without resubmitting', async () => {
      installLocalProfile({
        departments: DEPARTMENTS,
        respond: () => createJsonResponse({ ok: true, data: {} }),
      })
      await mountPage()
      await chooseAndOpen()
      const loadsBefore = admissionLoads()
      confirmButton()!.click()
      await waitForCondition(() => errorText() !== '')
      expect(errorText()).toBe(GENERIC_FAILURE)
      expect(admissionLoads()).toBe(loadsBefore)
      expect(container!.textContent).not.toContain('已补建本地目录档案')

      findButtonByText(container!, '刷新准入状态').click()
      await waitForCondition(() => profilePanel() === null)
      await flushUi()
      expect(admissionLoads()).toBe(loadsBefore + 1)
      expect(profileCalls).toHaveLength(1)
      expect(container!.textContent).toContain('本地目录档案 · Alpha')
      expect(container!.textContent).not.toContain('已补建本地目录档案')
      expect(errorText()).toBe('')
    })

    it('does not attach a department receipt to a different directory account in the refreshed details', async () => {
      installLocalProfile({
        departments: DEPARTMENTS,
        respond: () => createJsonResponse({
          ok: true, data: { localUserId: 'user-1', departmentId: 'dept-production-b', accountId: 'unmatched-account' },
        }),
      })
      await mountPage()
      await chooseAndOpen()
      const loadsBefore = admissionLoads()
      confirmButton()!.click()
      await waitForCondition(() => admissionLoads() > loadsBefore)
      await flushUi(12)
      expect(container!.textContent).toContain('本地目录档案 1')
      expect(container!.textContent).not.toContain('已补建本地目录档案')
      expect(container!.textContent).not.toContain('本次主部门')
      expect(profileCalls).toHaveLength(1)
    })

    it('uses unique short UUID prefixes, falls back on prefix collisions, and keeps full IDs in expandable details', async () => {
      const collisionA = '123e4567-e89b-42d3-a456-426614174000'
      const collisionB = '123e4567-0000-42d3-a456-426614174001'
      const unique = 'abcdef12-e89b-42d3-a456-426614174002'
      installLocalProfile({
        departments: [
          { id: collisionA, name: '生产部' },
          { id: collisionB, name: '生产部' },
          { id: unique, name: '生产部' },
        ],
      })
      await mountPage()
      await waitForCondition(() => departmentSelect() !== null)

      expect(Array.from(departmentSelect()!.options).map((option) => option.textContent?.trim())).toEqual([
        '请选择主部门',
        `生产部（${collisionA}）`,
        `生产部（${collisionB}）`,
        '生产部（abcdef12）',
      ])
      await chooseAndOpen(unique)
      expect(confirmPanel()!.textContent).toContain('主部门：生产部（abcdef12）')
      expect(confirmPanel()!.textContent).toContain(`部门 ID：${unique}`)
      expect(confirmPanel()!.querySelector('details summary')?.textContent?.trim()).toBe('核对完整编号')

      findButtonByText(confirmPanel()!, '取消').click()
      await flushUi()
      await chooseAndOpen(collisionA)
      expect(confirmPanel()!.textContent).toContain(`主部门：生产部（${collisionA}）`)
      expect(confirmPanel()!.textContent).toContain(`部门 ID：${collisionA}`)
      expect(profileCalls).toEqual([])
    })

    for (const [label, respond] of [
      ['a server failure', () => createJsonResponse({ ok: false, error: { message: SERVER_TEXT } }, 500)],
      ['an unavailable response', () => createJsonResponse({ ok: false, error: { message: SERVER_TEXT } }, 503)],
      ['payload ok false', () => createJsonResponse({ ok: false, data: { localUserId: 'user-1', departmentId: 'dept-production-b', accountId: 'local-account-1' }, error: { message: SERVER_TEXT } })],
      ['a different local user', () => createJsonResponse({ ok: true, data: { localUserId: 'user-2', departmentId: 'dept-production-b', accountId: 'local-account-1' } })],
      ['a different department', () => createJsonResponse({ ok: true, data: { localUserId: 'user-1', departmentId: 'dept-quality', accountId: 'local-account-1' } })],
      ['a blank account id', () => createJsonResponse({ ok: true, data: { localUserId: 'user-1', departmentId: 'dept-production-b', accountId: ' ' } })],
      ['a missing receipt', () => createJsonResponse({ ok: true, data: { message: SERVER_TEXT } })],
      ['a network failure', () => Promise.reject(new Error(SERVER_TEXT))],
    ] as const) {
      it(`uses fixed Chinese feedback and does not refresh for ${label}`, async () => {
        installLocalProfile({ departments: DEPARTMENTS, respond })
        await mountPage()
        await chooseAndOpen()
        const loadsBefore = admissionLoads()

        confirmButton()!.click()
        await waitForCondition(() => errorText() === GENERIC_FAILURE)
        await flushUi(12)

        expect(profileCalls).toHaveLength(1)
        expect(admissionLoads()).toBe(loadsBefore)
        expect(container!.textContent).not.toContain(SERVER_TEXT)
        expect(container!.textContent).not.toContain('已补建本地目录档案')
        expect(profilePanel()).not.toBeNull()
        expect(document.activeElement).toBe(departmentSelect())
      })
    }

    it.each(['关闭成员详情', '关闭用户详情'])('reopens at the first section without reviving the confirmation after %s', async (label) => {
      installLocalProfile({ departments: DEPARTMENTS })
      await mountPage()
      const drawer = container!.querySelector<HTMLElement>('.user-admin__panel--detail')!
      const name = drawer.querySelector<HTMLInputElement>('input[placeholder="姓名"]')!
      name.value = 'Edited name'
      name.dispatchEvent(new Event('input', { bubbles: true }))
      await chooseAndOpen()
      const stale = confirmButton()!
      drawer.scrollTop = 640
      container!.querySelector<HTMLButtonElement>(`[aria-label="${label}"]`)!.click()
      await flushUi()
      expect(document.activeElement).toBe(findUserRow(container!, 'Alpha').querySelector('.user-admin__user-body'))
      await openListedUser(container!, 'Alpha')
      await flushUi()

      expect(confirmPanel()).toBeNull()
      expect(departmentSelect()!.value).toBe('dept-production-b')
      expect(drawer.querySelector<HTMLInputElement>('input[placeholder="姓名"]')!.value).toBe('Edited name')
      expect(drawer.scrollTop).toBe(0)
      expect(drawer.querySelector('nav [aria-current]')?.textContent).toBe('基础资料')
      expect(drawer.contains(document.activeElement)).toBe(true)
      stale.click()
      await flushUi()
      expect(profileCalls).toEqual([])
      openButton()!.click()
      await flushUi()
      expect(confirmPanel()).not.toBeNull()
    })

    it.each(['open', 'reopened', 'closed'])('prevents duplicate submissions while the matched request is in flight (%s)', async (mode) => {
      let release!: () => void
      const held = new Promise<void>((resolve) => { release = resolve })
      installLocalProfile({
        departments: DEPARTMENTS,
        respond: async () => {
          await held
          return createJsonResponse({ ok: true, data: { localUserId: 'user-1', departmentId: 'dept-production-b', accountId: 'local-account-1' } })
        },
      })
      await mountPage()
      await chooseAndOpen()

      confirmButton()!.click()
      confirmButton()!.click()
      await waitForCondition(() => profileCalls.length === 1)
      expect(confirmButton()!.disabled).toBe(true)
      expect(departmentSelect()!.disabled).toBe(true)
      if (mode !== 'open') {
        container!.querySelector<HTMLButtonElement>('[aria-label="关闭成员详情"]')!.click()
        await flushUi()
        if (mode === 'reopened') {
          await openListedUser(container!, 'Alpha')
          await flushUi()
          expect(confirmButton()?.disabled).toBe(true)
          confirmButton()!.click()
          expect(profileCalls).toHaveLength(1)
        }
      }
      release()
      await waitForCondition(() => container!.textContent?.includes('本地目录档案 1') ?? false)
      if (mode === 'closed') {
        await openListedUser(container!, 'Alpha')
        await flushUi()
        expect(container!.textContent).not.toContain('已补建本地目录档案')
      } else {
        await waitForCondition(() => container!.textContent?.includes('已补建本地目录档案') ?? false)
      }
      expect(profilePanel()).toBeNull()
      expect(profileCalls).toHaveLength(1)
    })

    it('does not submit a confirmation opened for another selected user', async () => {
      installLocalProfile({ departments: DEPARTMENTS })
      await mountPage()
      await chooseAndOpen()
      const staleSubmit = confirmButton()!

      await openListedUser(container!, 'Bravo')
      staleSubmit.click()
      await flushUi(12)

      expect(profileCalls).toEqual([])
      expect(departmentSelect()!.value).toBe('')
      expect(openButton()!.disabled).toBe(true)
      expect(confirmPanel()).toBeNull()
    })

    it('ignores a late matched receipt after switching users and does not refresh or announce it under the new user', async () => {
      let release!: () => void
      const held = new Promise<void>((resolve) => { release = resolve })
      installLocalProfile({
        departments: DEPARTMENTS,
        respond: async () => {
          await held
          return createJsonResponse({ ok: true, data: { localUserId: 'user-1', departmentId: 'dept-production-b', accountId: 'local-account-1' } })
        },
      })
      await mountPage()
      await chooseAndOpen()
      confirmButton()!.click()
      await waitForCondition(() => profileCalls.length === 1)

      await openListedUser(container!, 'Bravo')
      const loadsBefore = admissionLoads()
      release()
      await flushUi(20)

      expect(admissionLoads()).toBe(loadsBefore)
      expect(container!.textContent).not.toContain('已补建本地目录档案')
      expect(errorText()).toBe('')
      expect(departmentSelect()!.value).toBe('')
      expect(profileCalls).toHaveLength(1)
    })
  })

  describe('#6163: a failed DingTalk-access or member-admission load is shown inside its block', () => {
    // What the server might put in a 500 body: the text of an underlying error. It must never reach the page.
    const SERVER_TEXT = 'MK6163 Unsupported state or unable to authenticate data at probe.invalid'
    const DINGTALK_NOTICE = '钉钉扫码登录信息暂时无法加载，请刷新页面后重试。'
    const ADMISSION_NOTICE = '成员准入信息暂时无法加载，请刷新页面后重试。'
    const NAMESPACE_NOTICE = '插件使用准入信息暂时无法加载，请刷新页面后重试。'

    type SidePanelFailure = 'none' | 'server-500' | 'server-500-no-id' | 'server-500-bad-id' | 'network'

    function installSidePanelFailures(failures: { dingtalk: SidePanelFailure; admission: SidePanelFailure }) {
      const base = createApiImplementation(callLog)
      const respond = (kind: SidePanelFailure, code: string, correlationId: string) => {
        if (kind === 'network') throw new TypeError('Failed to fetch')
        const error: Record<string, unknown> = { code, message: SERVER_TEXT }
        if (kind === 'server-500') error.correlationId = correlationId
        if (kind === 'server-500-bad-id') error.correlationId = `${SERVER_TEXT} id`
        return createJsonResponse({ ok: false, error }, 500)
      }
      apiFetchMock.mockImplementation(async (input: unknown, init?: RequestInit) => {
        const pathname = new URL(String(input), 'http://localhost').pathname
        if (failures.dingtalk !== 'none' && /^\/api\/admin\/users\/[^/]+\/dingtalk-access$/.test(pathname)) {
          callLog.push(String(input))
          return respond(failures.dingtalk, 'DINGTALK_ACCESS_FAILED', 'probe-corr-6163-dingtalk')
        }
        if (failures.admission !== 'none' && /^\/api\/admin\/users\/[^/]+\/member-admission$/.test(pathname)) {
          callLog.push(String(input))
          return respond(failures.admission, 'MEMBER_ADMISSION_FAILED', 'probe-corr-6163-admission')
        }
        return base(input, init)
      })
      return failures
    }

    function topBanner(): HTMLElement | null {
      return container!.querySelector('section.user-admin > p.user-admin__status')
    }

    function blockNotice(testId: string): HTMLElement | null {
      return container!.querySelector(`[data-testid="${testId}"]`)
    }

    function sectionTitleOf(element: HTMLElement): string {
      return element.closest('.user-admin__section')?.querySelector('h3')?.textContent?.trim() ?? ''
    }

    async function mountPage(): Promise<void> {
      app = createApp(UserManagementView)
      registerRouterLink(app)
      app.mount(container!)
      await flushUi(20)
      await openListedUser(container!, 'Alpha')
      await waitForCondition(() => callLog.some((url) => url.endsWith('/dingtalk-access'))
        && callLog.some((url) => url.endsWith('/member-admission')))
      await flushUi(8)
    }

    it('shows each failure in its own block with the page sentence and the reference number; the top banner is not written and the server text appears nowhere', async () => {
      installSidePanelFailures({ dingtalk: 'server-500', admission: 'server-500' })
      await mountPage()
      await waitForCondition(() => blockNotice('dingtalk-access-load-failure') !== null && blockNotice('member-admission-load-failure') !== null)

      const dingtalkNotice = blockNotice('dingtalk-access-load-failure')!
      expect(sectionTitleOf(dingtalkNotice)).toBe('钉钉扫码登录')
      expect(dingtalkNotice.textContent).toContain(DINGTALK_NOTICE)
      expect(dingtalkNotice.querySelector('small')?.textContent?.trim()).toBe('排查编号：probe-corr-6163-dingtalk')

      const admissionNotice = blockNotice('member-admission-load-failure')!
      expect(sectionTitleOf(admissionNotice)).toBe('成员准入')
      expect(admissionNotice.textContent).toContain(ADMISSION_NOTICE)
      expect(admissionNotice.querySelector('small')?.textContent?.trim()).toBe('排查编号：probe-corr-6163-admission')

      // The plugin-usage block does not claim that there is no data.
      const namespaceNotice = blockNotice('namespace-admission-load-failure')!
      expect(sectionTitleOf(namespaceNotice)).toBe('插件使用')
      expect(namespaceNotice.textContent).toContain(NAMESPACE_NOTICE)
      expect(container!.textContent).not.toContain('暂无插件使用准入信息')

      // A load failure, not a configuration state: no "not configured" wording in the notices.
      for (const notice of [dingtalkNotice, admissionNotice, namespaceNotice]) {
        expect(notice.textContent).not.toMatch(/未配置|未开通|不可用/)
      }

      expect(topBanner()).toBeNull()
      expect(container!.textContent).not.toContain('MK6163')
      expect(container!.textContent).not.toContain('Unsupported state')
      expect(container!.textContent).not.toContain('DINGTALK_ACCESS_FAILED')
      expect(container!.textContent).not.toContain('MEMBER_ADMISSION_FAILED')
    })

    it('leaves the top banner exactly as it was when a refresh of either block fails', async () => {
      const failures = installSidePanelFailures({ dingtalk: 'none', admission: 'none' })
      await mountPage()

      // Put a known message in the banner first (a successful plugin-usage change).
      const namespaceCard = container!.querySelector('.user-admin__role-card--namespace')
      const openButton = Array.from(namespaceCard?.querySelectorAll('button') ?? []).find((candidate) => candidate.textContent?.trim() === '开通插件使用')
      if (!(openButton instanceof HTMLButtonElement)) throw new Error('Namespace open button not found')
      openButton.click()
      await confirmAdminAuthorization(container!)
      await waitForCondition(() => topBanner()?.textContent?.includes('已开通 crm 插件使用') ?? false)
      const bannerBefore = { text: topBanner()!.textContent, className: topBanner()!.className }

      failures.dingtalk = 'server-500'
      findButtonByText(container!, '刷新钉钉状态').click()
      await waitForCondition(() => blockNotice('dingtalk-access-load-failure') !== null)

      failures.admission = 'server-500'
      findButtonByText(container!, '刷新准入状态').click()
      await waitForCondition(() => blockNotice('member-admission-load-failure') !== null)
      await flushUi(8)

      expect({ text: topBanner()!.textContent, className: topBanner()!.className }).toEqual(bannerBefore)
      expect(container!.textContent).not.toContain('MK6163')
    })

    it('a successful reload after a failure clears the block notice and shows the data again', async () => {
      const failures = installSidePanelFailures({ dingtalk: 'server-500', admission: 'server-500' })
      await mountPage()
      await waitForCondition(() => blockNotice('dingtalk-access-load-failure') !== null && blockNotice('member-admission-load-failure') !== null)

      failures.dingtalk = 'none'
      findButtonByText(container!, '刷新钉钉状态').click()
      await waitForCondition(() => blockNotice('dingtalk-access-load-failure') === null)
      expect(container!.textContent).toContain('服务端已启用钉钉登录')
      expect(container!.textContent).not.toContain(DINGTALK_NOTICE)
      // The other block's failure is its own: still shown.
      expect(blockNotice('member-admission-load-failure')).not.toBeNull()

      failures.admission = 'none'
      findButtonByText(container!, '刷新准入状态').click()
      await waitForCondition(() => blockNotice('member-admission-load-failure') === null)
      expect(blockNotice('namespace-admission-load-failure')).toBeNull()
      expect(container!.textContent).toContain('平台账号已启用')
      expect(container!.textContent).toContain('插件使用未开通')
      expect(container!.textContent).not.toContain(ADMISSION_NOTICE)
      expect(container!.textContent).not.toContain(NAMESPACE_NOTICE)
      expect(topBanner()).toBeNull()
    })

    it('shows no reference number when the body has none or a malformed one, and a network failure gets the same sentence', async () => {
      const failures = installSidePanelFailures({ dingtalk: 'server-500-no-id', admission: 'server-500-bad-id' })
      await mountPage()
      await waitForCondition(() => blockNotice('dingtalk-access-load-failure') !== null && blockNotice('member-admission-load-failure') !== null)

      expect(blockNotice('dingtalk-access-load-failure')!.textContent).toContain(DINGTALK_NOTICE)
      expect(blockNotice('dingtalk-access-load-failure')!.querySelector('small')).toBeNull()
      expect(blockNotice('member-admission-load-failure')!.textContent).toContain(ADMISSION_NOTICE)
      expect(blockNotice('member-admission-load-failure')!.querySelector('small')).toBeNull()
      expect(container!.textContent).not.toContain('MK6163')
      expect(container!.textContent).not.toContain('排查编号')

      failures.dingtalk = 'none'
      findButtonByText(container!, '刷新钉钉状态').click()
      await waitForCondition(() => blockNotice('dingtalk-access-load-failure') === null)

      failures.dingtalk = 'network'
      findButtonByText(container!, '刷新钉钉状态').click()
      await waitForCondition(() => blockNotice('dingtalk-access-load-failure') !== null)
      expect(blockNotice('dingtalk-access-load-failure')!.textContent).toContain(DINGTALK_NOTICE)
      expect(blockNotice('dingtalk-access-load-failure')!.querySelector('small')).toBeNull()
      expect(container!.textContent).not.toContain('Failed to fetch')
      expect(topBanner()).toBeNull()
    })
  })

  describe('admin reset-password inline rule', () => {
    const RULE_COPY = '至少 8 位。留空则自动生成临时密码。'
    const SHORT_COPY = '临时密码不足 8 位，未重置。'
    const SERVER_SHORT_ENGLISH = 'Password must be at least 8 characters long'

    type ResetOutcome = 'ok' | 'short' | 'other-400' | 'failed'
    const resets: Array<{ userId: string; passwordLength: number | null }> = []
    const revokes: string[] = []
    let resetOutcome: ResetOutcome = 'ok'
    let resetGate: Promise<void> | null = null

    function marks(length: number): string {
      return 'x'.repeat(length)
    }

    function installResetApi(): void {
      const base = createApiImplementation(callLog)
      apiFetchMock.mockImplementation(async (input: unknown, init?: RequestInit) => {
        const rawUrl = String(input)
        const method = (init?.method || 'GET').toUpperCase()
        const pathname = new URL(rawUrl, 'http://localhost').pathname
        if (method === 'POST' && pathname.endsWith('/reset-password')) {
          const match = pathname.match(/\/users\/([^/]+)\/reset-password$/)
          const rawBody = typeof init?.body === 'string' ? init.body : ''
          let passwordLength: number | null = null
          if (rawBody) {
            const parsed = JSON.parse(rawBody) as { password?: unknown }
            if (typeof parsed.password === 'string') passwordLength = parsed.password.length
          }
          resets.push({
            userId: match ? decodeURIComponent(match[1]) : '',
            passwordLength,
          })
          if (resetGate) await resetGate
          if (resetOutcome === 'short') {
            return createJsonResponse({
              ok: false,
              error: { code: 'PASSWORD_TOO_SHORT', message: SERVER_SHORT_ENGLISH },
            }, 400)
          }
          if (resetOutcome === 'other-400') {
            return createJsonResponse({
              ok: false,
              error: { code: 'USER_ID_REQUIRED', message: 'userId is required' },
            }, 400)
          }
          if (resetOutcome === 'failed') {
            return createJsonResponse({
              ok: false,
              error: { code: 'PASSWORD_RESET_FAILED', message: 'Failed to reset password' },
            }, 500)
          }
          return createJsonResponse({
            ok: true,
            data: { userId: match ? decodeURIComponent(match[1]) : '', temporaryPassword: 'issued' },
          })
        }
        if (method === 'POST' && pathname.endsWith('/revoke-sessions')) {
          const match = pathname.match(/\/users\/([^/]+)\/revoke-sessions$/)
          revokes.push(match ? decodeURIComponent(match[1]) : '')
          return createJsonResponse({ ok: true, data: {} })
        }
        return base(input, init)
      })
    }

    function ruleEl(): HTMLElement | null {
      const node = container?.querySelector('[data-testid="admin-temporary-password-rule"]')
      return node instanceof HTMLElement ? node : null
    }

    function errorEl(): HTMLElement | null {
      const node = container?.querySelector('[data-testid="admin-temporary-password-error"]')
      return node instanceof HTMLElement ? node : null
    }

    function passwordInput(): HTMLInputElement {
      const node = container!.querySelector('[data-testid="admin-temporary-password"]')
      if (!(node instanceof HTMLInputElement)) throw new Error('temporary password input missing')
      return node
    }

    function pageBanner(): HTMLElement | null {
      const node = container!.querySelector('.user-admin > p.user-admin__status')
      return node instanceof HTMLElement ? node : null
    }

    function sessionHint(): HTMLElement | null {
      const node = Array.from(container!.querySelectorAll('p.user-admin__hint')).find((candidate) => candidate.textContent?.includes('现有会话失效'))
      return node instanceof HTMLElement ? node : null
    }

    async function typeManual(value: string): Promise<void> {
      const input = passwordInput()
      input.value = value
      input.dispatchEvent(new Event('input', { bubbles: true }))
      await flushUi()
    }

    async function clickReset(): Promise<void> {
      findButtonByText(container!, '重置密码').click()
      await flushUi()
    }

    async function openNamedUser(name: string): Promise<void> {
      const button = findUserRow(container!, name).querySelector('button.user-admin__user-body')
      if (!(button instanceof HTMLButtonElement)) throw new Error(`User button missing: ${name}`)
      button.click()
      await waitForCondition(() => container!.querySelector('[data-testid="selected-user-heading"]')?.textContent?.includes(name) ?? false)
    }

    async function mountAdmin(): Promise<void> {
      resets.length = 0
      revokes.length = 0
      resetOutcome = 'ok'
      resetGate = null
      installResetApi()
      app = createApp(UserManagementView)
      registerRouterLink(app)
      app.mount(container!)
      await waitForCondition(() => container!.querySelector('.user-admin__user') !== null)
      await openListedUser(container!, 'Alpha')
      await waitForCondition(() => ruleEl() !== null)
    }

    it('shows the length rule beside the input and blocks a trimmed short value before POST', async () => {
      await mountAdmin()
      const input = passwordInput()
      const rule = ruleEl()
      expect(rule?.textContent?.trim()).toBe(RULE_COPY)
      expect(rule?.textContent).not.toMatch(/大写|小写|弱口令/)
      expect(input.compareDocumentPosition(rule!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
      expect(sessionHint()?.textContent).toContain('现有会话失效')
      expect(container!.querySelector('[data-testid="selected-user-heading"]')?.textContent).toContain('Alpha')

      await typeManual(marks(1))
      await clickReset()
      expect(resets).toEqual([])
      expect(errorEl()?.textContent?.trim()).toBe(SHORT_COPY)
      expect(errorEl()?.classList.contains('user-admin__status--error')).toBe(true)
      expect(passwordInput().getAttribute('aria-invalid')).toBe('true')
      expect(findButtonByText(container!, '重置密码').disabled).toBe(false)
      expect(findButtonByText(container!, '停用账号').disabled).toBe(false)
      expect(pageBanner()?.textContent || '').not.toContain(SERVER_SHORT_ENGLISH)
      expect(errorEl()?.textContent || '').not.toContain(SERVER_SHORT_ENGLISH)

      await typeManual(`  ${marks(7)}  `)
      await clickReset()
      expect(resets).toEqual([])
      expect(errorEl()?.textContent?.trim()).toBe(SHORT_COPY)
      expect(ruleEl()?.textContent?.trim()).toBe(RULE_COPY)
    })

    it('posts a trimmed 8-character value that has no other character classes', async () => {
      await mountAdmin()
      await typeManual(`  ${marks(8)}  `)
      await clickReset()
      await waitForCondition(() => resets.length === 1 && pageBanner()?.textContent?.includes('密码已重置') === true)
      expect(resets).toEqual([{ userId: 'user-1', passwordLength: 8 }])
      expect(errorEl()).toBeNull()
      expect(ruleEl()?.textContent?.trim()).toBe(RULE_COPY)
      expect(passwordInput().value).toBe('')
      expect(passwordInput().getAttribute('aria-invalid')).toBe('false')
      expect(pageBanner()?.classList.contains('user-admin__status--error')).toBe(false)
      const issued = container!.querySelector('[data-testid="admin-reset-temporary-password"]')
      expect(issued?.textContent?.trim().startsWith('临时密码：')).toBe(true)
      expect(pageBanner()?.textContent || '').not.toContain(SERVER_SHORT_ENGLISH)
    })

    it('posts a blank or whitespace value with the password field omitted', async () => {
      await mountAdmin()
      await clickReset()
      await waitForCondition(() => resets.length === 1)
      expect(resets[0]).toEqual({ userId: 'user-1', passwordLength: null })

      await typeManual('   ')
      await clickReset()
      await waitForCondition(() => resets.length === 2)
      expect(resets[1]).toEqual({ userId: 'user-1', passwordLength: null })
      expect(errorEl()).toBeNull()
      expect(ruleEl()?.textContent?.trim()).toBe(RULE_COPY)
      expect(pageBanner()?.textContent).toContain('密码已重置')
    })

    it('maps server PASSWORD_TOO_SHORT to the inline sentence and leaves other reset failures on the page error', async () => {
      await mountAdmin()
      resetOutcome = 'short'
      await typeManual(marks(8))
      await clickReset()
      await waitForCondition(() => errorEl() !== null)
      expect(resets).toEqual([{ userId: 'user-1', passwordLength: 8 }])
      expect(errorEl()?.textContent?.trim()).toBe(SHORT_COPY)
      expect(errorEl()?.textContent || '').not.toContain(SERVER_SHORT_ENGLISH)
      expect(pageBanner()?.textContent || '').not.toContain(SERVER_SHORT_ENGLISH)
      expect(pageBanner()?.textContent || '').not.toContain(SHORT_COPY)
      expect(ruleEl()?.textContent?.trim()).toBe(RULE_COPY)
      expect(passwordInput().value).toHaveLength(8)

      resetOutcome = 'other-400'
      await clickReset()
      await waitForCondition(() => pageBanner()?.textContent?.includes('userId is required') === true)
      expect(errorEl()).toBeNull()
      expect(pageBanner()?.classList.contains('user-admin__status--error')).toBe(true)
      expect(pageBanner()?.textContent).not.toContain(SHORT_COPY)
      expect(ruleEl()?.textContent?.trim()).toBe(RULE_COPY)

      resetOutcome = 'failed'
      await clickReset()
      await waitForCondition(() => pageBanner()?.textContent?.includes('Failed to reset password') === true)
      expect(resets).toHaveLength(3)
      expect(errorEl()).toBeNull()
      expect(pageBanner()?.classList.contains('user-admin__status--error')).toBe(true)
      expect(pageBanner()?.textContent).not.toContain('密码已重置')
      expect(ruleEl()?.textContent?.trim()).toBe(RULE_COPY)
    })

    it('clears the inline error on success and keeps the rule', async () => {
      await mountAdmin()
      resetOutcome = 'short'
      await typeManual(marks(8))
      await clickReset()
      await waitForCondition(() => errorEl()?.textContent?.includes(SHORT_COPY) === true)

      resetOutcome = 'ok'
      await clickReset()
      await waitForCondition(() => pageBanner()?.textContent?.includes('密码已重置') === true)
      expect(errorEl()).toBeNull()
      expect(ruleEl()?.textContent?.trim()).toBe(RULE_COPY)
      expect(passwordInput().getAttribute('aria-invalid')).toBe('false')
      expect(pageBanner()?.classList.contains('user-admin__status--error')).toBe(false)
    })

    it('does not carry a short-password error onto the next account', async () => {
      await mountAdmin()
      await typeManual(marks(7))
      await clickReset()
      expect(resets).toEqual([])
      expect(errorEl()?.textContent?.trim()).toBe(SHORT_COPY)

      await openNamedUser('Bravo')
      expect(container!.querySelector('[data-testid="selected-user-heading"]')?.textContent).toContain('Bravo')
      expect(errorEl()).toBeNull()
      expect(passwordInput().value).toBe('')
      expect(passwordInput().getAttribute('aria-invalid')).toBe('false')
      expect(ruleEl()?.textContent?.trim()).toBe(RULE_COPY)

      await clickReset()
      await waitForCondition(() => resets.length === 1)
      expect(resets).toEqual([{ userId: 'user-2', passwordLength: null }])
      expect(pageBanner()?.textContent).toContain('密码已重置')
    })

    it('does not paint a late short-password response onto the account selected afterward', async () => {
      await mountAdmin()
      resetOutcome = 'short'
      let releaseReset = (): void => {}
      resetGate = new Promise<void>((resolve) => {
        releaseReset = resolve
      })
      await typeManual(marks(8))
      findButtonByText(container!, '重置密码').click()
      await waitForCondition(() => resets.length === 1)
      expect(resets[0]).toEqual({ userId: 'user-1', passwordLength: 8 })

      await openNamedUser('Bravo')
      releaseReset()
      await flushUi(8)
      expect(container!.querySelector('[data-testid="selected-user-heading"]')?.textContent).toContain('Bravo')
      expect(errorEl()).toBeNull()
      expect(pageBanner()?.textContent || '').not.toContain(SERVER_SHORT_ENGLISH)
      expect(pageBanner()?.textContent || '').not.toContain(SHORT_COPY)
      expect(pageBanner()?.textContent || '').not.toContain('密码已重置')
      expect(resets).toHaveLength(1)
    })

    it('still logs the current account out after a short password was refused', async () => {
      await mountAdmin()
      await typeManual(marks(4))
      await clickReset()
      expect(resets).toEqual([])
      expect(errorEl()?.textContent?.trim()).toBe(SHORT_COPY)

      findButtonByText(container!, '全部下线').click()
      await waitForCondition(() => revokes.length === 1 && pageBanner()?.textContent?.includes('该用户现有会话已失效') === true)
      expect(revokes).toEqual(['user-1'])
      expect(resets).toEqual([])
      expect(pageBanner()?.textContent).not.toContain('密码已重置')
      expect(ruleEl()?.textContent?.trim()).toBe(RULE_COPY)
      expect(sessionHint()?.textContent).toContain('现有会话失效')
    })
  })

  // Customer field report 2026-10-21 (#4), kept after the member-table redesign: long unbreakable
  // identifiers must not widen the page. The list is one minmax(0, 1fr) track and the editor is a
  // fixed drawer, so it cannot be drawn over the table. jsdom cannot lay out; this pins the DOM
  // structure and the CSS contract in the SFC.
  it('keeps the left-card buttons in wrapping containers and caps the card track at the card width', async () => {
    const originalInnerWidth = window.innerWidth
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1270 })
    onTestFinished(() => {
      Object.defineProperty(window, 'innerWidth', { configurable: true, value: originalInnerWidth })
    })
    // A listed user whose DingTalk identity has a corpId but no openId renders the governance hint (with
    // the whole corpId, one unbreakable token) as a third child of the user row.
    const state = createApiState()
    state[1].hasOpenId = false
    state[1].dingtalkCorpId = 'ding' + '0'.repeat(32)
    apiFetchMock.mockImplementation(createApiImplementation(callLog, state))
    app = createApp(UserManagementView)
    app.component('RouterLink', {
      props: { to: { type: [String, Object], default: '' } },
      template: '<a><slot /></a>',
    })
    app.mount(container!)
    await flushUi(20)

    const layout = container!.querySelector('.user-admin__layout')
    const aside = layout?.querySelector(':scope > aside.user-admin__panel')
    const detail = layout?.querySelector(':scope > section.user-admin__panel')
    expect(aside).toBeInstanceOf(HTMLElement)
    expect(detail).toBeInstanceOf(HTMLElement)
    const exportButtons = Array.from(aside!.querySelectorAll('.user-admin__section-head--workbench > .user-admin__role-actions > button'))
    expect(exportButtons.map((button) => button.textContent?.trim())).toEqual([
      '导出治理日报摘要',
      '导出联调检查单',
      '导出联调结果模板',
      '导出联调执行包索引',
      '导出完整联调包',
    ])
    const bulkButtons = aside!.querySelectorAll('.user-admin__bulkbar > .user-admin__role-actions > .user-admin__button')
    expect(bulkButtons.length).toBeGreaterThanOrEqual(9)
    const rowHints = Array.from(aside!.querySelectorAll('.user-admin__user > p.user-admin__hint'))
    expect(rowHints).toHaveLength(1)
    expect(rowHints[0].textContent).toContain('ding' + '0'.repeat(32))

    const source = readFileSync(resolve(process.cwd(), 'src/views/UserManagementView.vue'), 'utf8').replace(/\r\n/g, '\n')
    const style = source.slice(source.indexOf('<style scoped>'))
    const rule = (selector: string) => {
      const start = style.indexOf(`\n${selector} {`)
      expect(start, selector).toBeGreaterThan(-1)
      return style.slice(start, style.indexOf('}', start)).replace(/\/\*[\s\S]*?\*\//g, '')
    }
    expect(rule('.user-admin__layout')).toContain('grid-template-columns: minmax(0, 1fr);')
    expect(rule('.user-admin__panel--detail')).toContain('position: fixed;')
    expect(rule('.user-admin__panel--detail')).toContain('width: min(640px, 100%);')
    expect(rule('.user-admin__layout > *')).toContain('min-width: 0;')
    expect(rule('.user-admin__panel')).toContain('grid-template-columns: minmax(0, 1fr);')
    expect(rule('.user-admin__panel')).toContain('min-width: 0;')
    expect(rule('.user-admin__section-head--workbench')).toContain('flex-wrap: wrap;')
    expect(rule('.user-admin__role-actions > .user-admin__button')).toContain('max-width: 100%;')
    expect(rule('.user-admin__role-actions > .user-admin__button')).toContain('white-space: normal;')
    expect(rule('.user-admin__user')).toContain('box-sizing: border-box;')
    expect(rule('.user-admin__user')).toContain('flex-wrap: wrap;')
    expect(rule('.user-admin__user > .user-admin__hint')).toContain('flex-basis: 100%;')
    expect(rule('.user-admin__user > .user-admin__hint')).toContain('min-width: 0;')
    expect(rule('.user-admin__user > .user-admin__hint')).toContain('overflow-wrap: anywhere;')
    expect(style).toMatch(/\.user-admin__user-body > span,\n\.user-admin__detail-head h2,\n\.user-admin__detail-head p \{\n {2}overflow-wrap: anywhere;/)
    // The shared flex-wrap rule for every action row is still in place.
    expect(style).toMatch(/\.user-admin__role-actions,\n\.user-admin__role-list \{\n {2}display: flex;\n {2}flex-wrap: wrap;/)
  })

  it.each(['创建用户', '邀请用户'])('only marks %s as modal while open so Escape can reach mobile navigation', async (label) => {
    await mountMembers()
    const dialog = container!.querySelector<HTMLElement>('.user-admin__modal')!
    expect(dialog.hasAttribute('aria-modal')).toBe(false)
    findButtonByText(container!, label).click()
    await settleRendered()
    expect(dialog.getAttribute('aria-modal')).toBe('true')
    dialog.querySelector<HTMLButtonElement>('.onboarding-close')!.click()
    await settleRendered()
    expect(dialog.hasAttribute('aria-modal')).toBe(false)
  })

  it('keeps invite and editing off the member table until the admin opens them', async () => {
    app = createApp(UserManagementView)
    registerRouterLink(app, true)
    app.mount(container!)
    await flushUi(20)

    const modal = container!.querySelector('.user-admin__modal')
    const detail = container!.querySelector('.user-admin__panel--detail')
    expect(modal?.classList.contains('user-admin__modal--open')).toBe(false)
    expect(detail?.classList.contains('user-admin__panel--detail-open')).toBe(false)
    expect(container!.querySelector('.user-admin__panel--create input[aria-label="登录名（可选）"]')).toBeTruthy()
    expect(container!.querySelectorAll('.user-admin__user').length).toBeGreaterThan(0)

    findButtonByText(container!, '邀请用户').click()
    await flushUi()
    expect(container!.querySelector('.user-admin__modal')?.classList.contains('user-admin__modal--open')).toBe(true)
    expect(container!.querySelector('.user-admin__panel--create')?.textContent).toContain('生成邀请链接')

    findButtonByText(container!, '待处理邀请').click()
    await flushUi()
    expect(container!.querySelector('[data-testid="pending-invites-tab"]')?.getAttribute('aria-selected')).toBe('true')
    expect(container!.textContent).toContain('邀请记录')

    const alphaRow = findUserRow(container!, 'Alpha')
    const alphaButton = Array.from(alphaRow.querySelectorAll('button')).find((candidate) => candidate.textContent?.includes('Alpha'))
    if (!(alphaButton instanceof HTMLButtonElement)) throw new Error('Alpha row button not found')
    alphaButton.click()
    await flushUi()
    expect(container!.querySelector('.user-admin__panel--detail')?.classList.contains('user-admin__panel--detail-open')).toBe(true)
    expect(container!.querySelector('[data-testid="selected-user-heading"]')?.textContent).toContain('Alpha')
  })

  it('toggles management links and user counts independently without resetting selection', async () => {
    app = createApp(UserManagementView)
    registerRouterLink(app, true)
    app.mount(container!)
    await flushUi(20)

    const links = container!.querySelector<HTMLButtonElement>('.user-admin__mobile-links')!
    const counts = container!.querySelector<HTMLButtonElement>('.user-admin__mobile-counts')!
    const checkbox = container!.querySelector<HTMLInputElement>('.user-admin__user input[type="checkbox"]')!
    expect(links?.getAttribute('aria-expanded')).toBe('false')
    expect(counts?.getAttribute('aria-expanded')).toBe('false')
    checkbox.click()
    links.click()
    await flushUi()
    expect(links.getAttribute('aria-expanded')).toBe('true')
    expect(counts.getAttribute('aria-expanded')).toBe('false')
    counts.click()
    links.click()
    await flushUi()
    expect(links.getAttribute('aria-expanded')).toBe('false')
    expect(counts.getAttribute('aria-expanded')).toBe('true')
    expect(checkbox.checked).toBe(true)
  })

  it('filters the member table by role and status and sorts by name without dropping rows', async () => {
    app = createApp(UserManagementView)
    registerRouterLink(app, true)
    app.mount(container!)
    await flushUi(20)

    const roleSelect = container!.querySelector<HTMLSelectElement>('select[aria-label="角色筛选"]')
    const statusSelect = container!.querySelector<HTMLSelectElement>('select[aria-label="账号状态"]')
    if (!roleSelect || !statusSelect) throw new Error('Role or status filter not found')

    await setSelectValue(roleSelect, 'admin')
    const adminRows = Array.from(container!.querySelectorAll('.user-admin__user')).map((row) => row.textContent || '')
    expect(adminRows).toHaveLength(1)
    expect(adminRows[0]).toContain('Delta')

    await setSelectValue(roleSelect, '')
    await setSelectValue(statusSelect, 'inactive')
    const inactiveRows = Array.from(container!.querySelectorAll('.user-admin__user')).map((row) => row.textContent || '')
    expect(inactiveRows).toHaveLength(1)
    expect(inactiveRows[0]).toContain('Charlie')

    await setSelectValue(statusSelect, '')
    const nameSort = container!.querySelector<HTMLButtonElement>('.user-admin__table-head button')
    if (!nameSort) throw new Error('Name sort button not found')
    nameSort.click()
    nameSort.click()
    await flushUi()
    const names = Array.from(container!.querySelectorAll('.user-admin__user strong')).map((node) => node.textContent?.trim())
    expect(names).toEqual(['Delta', 'Charlie', 'Bravo', 'Alpha'])
  })

  it('checks the server admission filter for both the visible page and bulk selection', async () => {
    const base = createApiImplementation(callLog)
    let echoVisibleFilter = true
    let filterRequests = 0
    apiFetchMock.mockImplementation(async (input: unknown, init?: RequestInit) => {
      const response = await base(input, init)
      const url = new URL(String(input), 'http://localhost')
      if (url.pathname !== '/api/admin/users' || url.searchParams.get('admissionStatus') !== 'enabled') return response
      expect(url.searchParams.get('admissionNamespace')).toBe('crm')
      filterRequests += 1
      const payload = await response.json()
      if (url.searchParams.get('meta') !== '1' || !echoVisibleFilter) return createJsonResponse(payload)
      expect(url.searchParams.get('includeAdmissionSummary')).toBe('1')
      payload.data = {
        ...payload.data,
        total: 30,
        appliedAdmissionFilter: { namespace: 'crm', status: 'enabled' },
        items: [{ ...payload.data.items[0], enabledAdmissionNamespaces: ['crm'] }],
      }
      return createJsonResponse(payload)
    })
    app = createApp(UserManagementView)
    registerRouterLink(app, true)
    app.mount(container!)
    await flushUi(20)
    const namespace = container!.querySelector<HTMLSelectElement>('[data-testid="member-admission-namespace"]')
    const status = container!.querySelector<HTMLSelectElement>('[data-testid="member-admission-status"]')
    if (!namespace || !status) throw new Error('Admission filters not found')
    await setSelectValue(namespace, 'crm')
    await setSelectValue(status, 'enabled')
    await waitForCondition(() => container!.querySelector('[data-testid="member-list-admission-summary"]') !== null)
    expect(container!.querySelector('[data-testid="member-list-admission-summary"]')?.textContent).toContain('crm')
    expect(container!.querySelectorAll('.user-admin__user')).toHaveLength(1)

    findButtonByText(container!, '选择当前筛选结果').click()
    await waitForCondition(() => (container!.textContent || '').includes('服务器未确认插件准入筛选'))
    expect(filterRequests).toBeGreaterThanOrEqual(2)
    expect(container!.querySelector<HTMLInputElement>('.user-admin__user input[type="checkbox"]')?.checked).toBe(false)
    expect(apiFetchMock.mock.calls.some((args) => ((args[1] as RequestInit | undefined)?.method || 'GET') !== 'GET')).toBe(false)

    echoVisibleFilter = false
    findButtonByText(container!, '查询').click()
    await waitForCondition(() => container!.querySelectorAll('.user-admin__user').length === 0)
    expect(container!.querySelector('.user-admin__bulkbar')).toBeNull()
  })

  it('shows the recycle bin and restores a deleted account', async () => {
    useLocale().setLocale('zh-CN')
    app = createApp(UserManagementView)
    registerRouterLink(app)
    app.mount(container!)
    await flushUi(12)

    findButtonByText(container!, '回收站').click()
    await waitForCondition(() => container!.textContent?.includes('已删除同事') === true)
    expect(container!.textContent).toContain('不能登录')
    expect(container!.textContent).toContain('30')

    const row = findUserRow(container!, '已删除同事')
    findButtonByText(row, '恢复').click()
    await waitForCondition(() => apiFetchMock.mock.calls.some((args) => String(args[0]) === '/api/admin/users/recycle/restore'))
    const restoreCall = apiFetchMock.mock.calls.find((args) => String(args[0]) === '/api/admin/users/recycle/restore')
    expect(JSON.parse(String((restoreCall?.[1] as RequestInit | undefined)?.body))).toEqual({ userIds: ['user-gone'] })
    useLocale().setLocale('en')
  })

  it.each(['move', 'purge'] as const)('explains the YiDa owner refusal on %s in the current locale', async (action) => {
    const move = action === 'move'
    useLocale().setLocale(move ? 'zh-CN' : 'en')
    const endpoint = move ? '/api/admin/users/batch/delete' : '/api/admin/users/recycle/purge'
    const base = createApiImplementation(callLog)
    apiFetchMock.mockImplementation(async (input: unknown, init?: RequestInit) => {
      if (String(input) !== endpoint) return base(input, init)
      const refused = { ok: false, code: 'YIDA_OWNER_PROTECTED', message: 'server text' }
      const results = move ? [{ ok: true }, refused] : [refused]
      return createJsonResponse({ ok: true, data: { successCount: results.length - 1, failureCount: 1, results } })
    })
    await mountMembers()
    if (move) {
      setUserChecked('Alpha', true)
      setUserChecked('Bravo', true)
    } else {
      findButtonByText(container!, 'Recycle bin').click()
      await waitForCondition(() => Boolean(container!.querySelector('[data-testid="recycle-row"]')))
      setUserChecked('已删除同事', true)
    }
    const phrase = container!.querySelector<HTMLInputElement>(`[data-testid="recycle-${action}-phrase"]`)!
    phrase.value = move ? '移入回收站' : 'Purge now'
    phrase.dispatchEvent(new Event('input', { bubbles: true }))
    await flushUi()
    findButtonByText(container!, move ? '确认移入回收站' : 'Purge selected now').click()
    const status = () => container!.querySelector('.user-admin__status--error')?.textContent?.trim()
    await waitForCondition(() => Boolean(status()))
    expect(status()).toBe(move
      ? '已移入回收站：成功 1，失败 1。此账号为宜搭固定登记账号，请保留，不要删除。已在回收站的请先恢复。'
      : 'Purged: 0 succeeded, 1 failed. Keep this account for the fixed YiDa registration. If it is in the recycle bin, restore it first.')
  })

  it.each(['restore', 'purge'] as const)('reloads the previous recycle page after the last %s on the last page', async (action) => {
    useLocale().setLocale('zh-CN')
    let finished = false
    const kept = {
      id: 'user-keep',
      email: 'keep@example.com',
      name: '仍在回收站',
      department: '装配',
      deletedAt: '2026-10-01T00:00:00.000Z',
      deletedBy: 'admin-1',
      purgeAfter: '2026-10-31T00:00:00.000Z',
    }
    const last = {
      id: 'user-last',
      email: 'last@example.com',
      name: '最后一条',
      department: '装配',
      deletedAt: '2026-10-02T00:00:00.000Z',
      deletedBy: 'admin-1',
      purgeAfter: '2026-11-01T00:00:00.000Z',
    }
    const base = apiFetchMock.getMockImplementation()
    apiFetchMock.mockImplementation(async (rawUrl: unknown, init?: RequestInit) => {
      const url = String(rawUrl)
      const path = url.split('?')[0]
      if (path === '/api/admin/users/recycle') {
        const page = new URL(url, 'http://localhost').searchParams.get('page') || '1'
        if (!finished && page === '2') {
          return createJsonResponse({ ok: true, data: { total: 21, retentionDays: 30, items: [last] } })
        }
        if (finished && page === '2') {
          return createJsonResponse({ ok: true, data: { total: 20, retentionDays: 30, items: [] } })
        }
        return createJsonResponse({ ok: true, data: { total: finished ? 20 : 21, retentionDays: 30, items: [kept] } })
      }
      if (path === '/api/admin/users/recycle/restore' || path === '/api/admin/users/recycle/purge') {
        finished = true
        return createJsonResponse({ ok: true, data: { successCount: 1, failureCount: 0, results: [{ ok: true, message: 'ok' }] } })
      }
      if (!base) throw new Error(`Unhandled apiFetch call: ${url}`)
      return base(rawUrl, init)
    })

    app = createApp(UserManagementView)
    registerRouterLink(app)
    app.mount(container!)
    await flushUi(12)
    findButtonByText(container!, '回收站').click()
    await waitForCondition(() => container!.textContent?.includes('仍在回收站') === true)
    findButtonByText(container!, '下一页').click()
    await waitForCondition(() => container!.textContent?.includes('最后一条') === true)
    if (action === 'restore') {
      findButtonByText(findUserRow(container!, '最后一条'), '恢复').click()
    } else {
      const row = findUserRow(container!, '最后一条')
      const checkbox = row.querySelector<HTMLInputElement>('input[type="checkbox"]')
      if (!checkbox) throw new Error('recycle checkbox missing')
      checkbox.click()
      const phrase = container!.querySelector<HTMLInputElement>('[data-testid="recycle-purge-phrase"]')
      if (!phrase) throw new Error('purge phrase missing')
      phrase.value = '立即清除'
      phrase.dispatchEvent(new Event('input', { bubbles: true }))
      await flushUi()
      const purge = findButtonByText(container!, '立即清除所选')
      if (purge.disabled) throw new Error('purge button stayed disabled')
      purge.click()
    }
    await waitForCondition(() => container!.textContent?.includes('仍在回收站') === true && container!.textContent?.includes('回收站是空的') !== true)
    expect(container!.textContent).not.toContain('最后一条')
    expect(container!.querySelector('[data-testid="recycle-pager"]')).toBeNull()
    const pages = apiFetchMock.mock.calls
      .map((args) => String(args[0]))
      .filter((url) => url.split('?')[0] === '/api/admin/users/recycle')
      .map((url) => new URL(url, 'http://localhost').searchParams.get('page'))
    expect(pages).toEqual(['1', '2', '2', '1'])
  })

  it('pages, filters, and bulk-selects every user when the server has 110', async () => {
    const state: UserFixture[] = Array.from({ length: 110 }, (_, index) => {
      const number = index + 1
      return {
        id: `user-${number}`,
        email: `user${number}@example.com`,
        username: `user${number}`,
        name: `Member ${String(number).padStart(3, '0')}`,
        mobile: null,
        role: number % 10 === 0 ? 'auditor' : 'user',
        is_active: true,
        grantEnabled: true,
        directoryLinked: false,
        hasOpenId: true,
        hasUnionId: true,
        namespaceAdmissions: [],
      }
    })
    apiFetchMock.mockImplementation(createApiImplementation(callLog, state))
    app = createApp(UserManagementView)
    registerRouterLink(app)
    app.mount(container!)
    await flushUi(20)

    expect(container!.textContent).toContain('第 1 / 6 页 · 共 110 人')
    expect(container!.querySelectorAll('.user-admin__user')).toHaveLength(20)
    const firstRequest = callLog.find((url) => url.startsWith('/api/admin/users?'))
    const firstParams = new URL(firstRequest || 'http://localhost/missing', 'http://localhost').searchParams
    expect(firstParams.get('page')).toBe('1')
    expect(firstParams.get('pageSize')).toBe('20')
    expect(Number(firstParams.get('pageSize'))).toBeLessThanOrEqual(100)

    const seen = new Set<string>()
    for (let pageNumber = 1; pageNumber <= 6; pageNumber += 1) {
      for (const name of container!.querySelectorAll('.user-admin__user strong')) {
        seen.add(name.textContent?.trim() || '')
      }
      if (pageNumber === 6) break
      const nextFirst = `Member ${String(pageNumber * 20 + 1).padStart(3, '0')}`
      findButtonByText(container!, '下一页').click()
      await waitForCondition(() => container!.textContent?.includes(nextFirst) === true)
    }
    expect(seen.size).toBe(110)
    expect(seen.has('Member 001')).toBe(true)
    expect(seen.has('Member 110')).toBe(true)

    const roleSelect = container!.querySelector<HTMLSelectElement>('select[aria-label="角色筛选"]')
    if (!roleSelect) throw new Error('Role filter not found')
    await setSelectValue(roleSelect, 'auditor')
    await waitForCondition(() => container!.querySelectorAll('.user-admin__user').length === 11)
    const auditorNames = Array.from(container!.querySelectorAll('.user-admin__user strong')).map((node) => node.textContent?.trim())
    expect(auditorNames).toHaveLength(11)
    expect(auditorNames).toContain('Member 010')
    expect(auditorNames).toContain('Member 110')

    findButtonByText(container!, '选择当前筛选结果').click()
    await waitForCondition(() => container!.textContent?.includes('已选择 11 / 11 个当前筛选结果') === true)
    findButtonByText(container!, '批量停用').click()
    await flushUi()
    const confirm = container!.querySelector<HTMLButtonElement>('[data-testid="bulk-confirm-submit"]')
    if (!confirm) throw new Error('Bulk confirm button not found')
    confirm.click()
    await waitForCondition(() => apiFetchMock.mock.calls.some((args) => String(args[0]) === '/api/admin/users/batch/disable'))
    const disableCall = apiFetchMock.mock.calls.find((args) => String(args[0]) === '/api/admin/users/batch/disable')
    const disabledIds = JSON.parse(String((disableCall?.[1] as RequestInit | undefined)?.body)).userIds as string[]
    expect(disabledIds).toHaveLength(11)
    expect(disabledIds).toEqual(Array.from({ length: 11 }, (_, index) => `user-${(index + 1) * 10}`))
  })

  it('drops the previous selection when the search changes so bulk deactivate cannot submit it', async () => {
    app = createApp(UserManagementView)
    registerRouterLink(app)
    app.mount(container!)
    await flushUi(20)

    await setSearchValue(container!, 'Alpha')
    findButtonByText(container!, '查询').click()
    await waitForCondition(() => callLog.some((url) => url.includes('q=Alpha')))
    findButtonByText(container!, '选择当前筛选结果').click()
    await flushUi()
    expect(container!.textContent).toContain('已选择 1 / 1 个当前筛选结果')
    findButtonByText(container!, '批量停用').click()
    await flushUi()
    expect(container!.querySelector('[data-testid="bulk-confirm"]')).toBeTruthy()

    await setSearchValue(container!, 'bravo')
    expect(container!.querySelector('[data-testid="bulk-confirm"]')).toBeNull()
    expect(container!.textContent).toContain('已选择 0 /')
    findButtonByText(container!, '查询').click()
    await waitForCondition(() => callLog.some((url) => url.includes('q=bravo')))
    await waitForCondition(() => container!.textContent?.includes('已选择 0 / 1 个当前筛选结果') === true)
    expect(findUserRow(container!, 'Bravo')).toBeTruthy()

    findButtonByText(container!, '选择当前筛选结果').click()
    await flushUi()
    expect(container!.textContent).toContain('已选择 1 / 1 个当前筛选结果')
    findButtonByText(container!, '批量停用').click()
    await flushUi()
    const confirm = container!.querySelector<HTMLButtonElement>('[data-testid="bulk-confirm-submit"]')
    if (!confirm) throw new Error('Bulk confirm button not found')
    confirm.click()
    await waitForCondition(() => apiFetchMock.mock.calls.some((args) => String(args[0]) === '/api/admin/users/batch/disable'))
    const disableCalls = apiFetchMock.mock.calls.filter((args) => String(args[0]) === '/api/admin/users/batch/disable')
    const submitted = disableCalls.map((args) => JSON.parse(String((args[1] as RequestInit | undefined)?.body)).userIds as string[])
    expect(submitted.some((ids) => ids.includes('user-1'))).toBe(false)
    expect(submitted.at(-1)).toEqual(['user-2'])
  })

  it('does not apply a stale select-all after the search changes', async () => {
    const state: UserFixture[] = [
      ...Array.from({ length: 25 }, (_, index) => {
        const number = index + 1
        return {
          id: `alpha-${number}`,
          email: `alpha${number}@example.com`,
          username: `alpha${number}`,
          name: `Alpha ${String(number).padStart(2, '0')}`,
          mobile: null,
          role: 'user',
          is_active: true,
          grantEnabled: true,
          directoryLinked: false,
          hasOpenId: true,
          hasUnionId: true,
          namespaceAdmissions: [],
        }
      }),
      {
        id: 'bravo-1',
        email: 'bravo-only@example.com',
        username: 'bravo-only',
        name: 'Bravo',
        mobile: null,
        role: 'user',
        is_active: true,
        grantEnabled: true,
        directoryLinked: false,
        hasOpenId: true,
        hasUnionId: true,
        namespaceAdmissions: [],
      },
    ]
    const base = createApiImplementation(callLog, state)
    let releaseSelectAll: (() => void) | null = null
    apiFetchMock.mockImplementation(async (input: unknown, init?: RequestInit) => {
      const url = String(input)
      if (url.includes('pageSize=100') && url.includes('q=Alpha') && !releaseSelectAll) {
        await new Promise<void>((resolve) => {
          releaseSelectAll = resolve
        })
      }
      return base(input, init)
    })
    app = createApp(UserManagementView)
    registerRouterLink(app)
    app.mount(container!)
    await flushUi(20)

    await setSearchValue(container!, 'Alpha')
    findButtonByText(container!, '查询').click()
    await waitForCondition(() => container!.textContent?.includes('共 25 人') === true)
    findButtonByText(container!, '选择当前筛选结果').click()
    await waitForCondition(() => releaseSelectAll !== null)

    await setSearchValue(container!, 'Bravo')
    findButtonByText(container!, '查询').click()
    await waitForCondition(() => container!.textContent?.includes('已选择 0 / 1 个当前筛选结果') === true)
    releaseSelectAll?.()
    await flushUi(12)
    expect(container!.textContent).toContain('已选择 0 / 1 个当前筛选结果')
    expect(apiFetchMock.mock.calls.some((args) => String(args[0]) === '/api/admin/users/batch/disable')).toBe(false)
  })

  async function uploadCsv(testId: string, csv: string, fileName: string): Promise<void> {
    const input = container!.querySelector<HTMLInputElement>(`[data-testid="${testId}"]`)
    if (!input) throw new Error(`File input not found: ${testId}`)
    const file = new File([csv], fileName, { type: 'text/csv' })
    if (typeof file.text !== 'function') {
      Object.defineProperty(file, 'text', { value: async () => csv })
    }
    Object.defineProperty(input, 'files', { configurable: true, value: [file] })
    input.dispatchEvent(new Event('change', { bubbles: true }))
    await flushUi(12)
  }

  function createImportCsv(count: number): string {
    const lines = ['name,email,roleId,department']
    for (let index = 1; index <= count; index += 1) {
      lines.push(`用户${String(index).padStart(3, '0')},batch${index}@example.com,crm_admin,装配`)
    }
    return lines.join('\n')
  }

  function updateImportCsv(count: number): string {
    const lines = ['userId,email,name,roleId,department,isActive,roleIds']
    for (let index = 1; index <= count; index += 1) {
      lines.push(`import-${index},batch${index}@example.com,用户${String(index).padStart(3, '0')},,装配,true,`)
    }
    return lines.join('\n')
  }

  it.each([100, 101, 105])('create import of %i rows rejects the file before any write when it is over 100', async (count) => {
    app = createApp(UserManagementView)
    registerRouterLink(app)
    app.mount(container!)
    await flushUi(20)
    const before = apiFetchMock.mock.calls.filter((args) => String(args[0]) === '/api/admin/users/batch/create').length
    await uploadCsv('batch-import-file', createImportCsv(count), 'create.csv')
    if (count <= 100) {
      expect(container!.textContent).toContain('可导入 100 行')
      findButtonByText(container!, '确认导入').click()
      await waitForCondition(() => Boolean(container!.querySelector('[data-testid="batch-create-confirm"]')))
      expect(apiFetchMock.mock.calls.filter((args) => String(args[0]) === '/api/admin/users/batch/create').length).toBe(before)
      const confirm = container!.querySelector('[data-testid="batch-create-confirm"]')
      if (!(confirm instanceof HTMLButtonElement) || confirm.disabled) throw new Error('batch create confirm is not ready')
      confirm.click()
      await waitForCondition(() => apiFetchMock.mock.calls.some((args) => String(args[0]) === '/api/admin/users/batch/create'))
      const call = apiFetchMock.mock.calls.find((args) => String(args[0]) === '/api/admin/users/batch/create')
      const body = JSON.parse(String((call?.[1] as RequestInit | undefined)?.body)) as { items?: Array<Record<string, unknown>> }
      expect(body.items).toHaveLength(100)
      expect(body.items?.[0]).toEqual({
        name: '用户001',
        email: 'batch1@example.com',
        roleId: 'crm_admin',
        department: '装配',
      })
      expect(Object.prototype.hasOwnProperty.call(body, 'admissionNamespaces')).toBe(false)
      expect(body.items?.some((item) => Object.prototype.hasOwnProperty.call(item, 'admissionNamespaces'))).toBe(false)
    } else {
      expect(container!.textContent).toContain(`共 ${count} 行，超出 ${count - 100} 行`)
      expect(container!.textContent).toContain('未写入任何数据')
      expect(apiFetchMock.mock.calls.filter((args) => String(args[0]) === '/api/admin/users/batch/create').length).toBe(before)
      expect(container!.textContent).not.toContain('可导入 100 行')
    }
  })

  it.each([100, 101, 105])('update import of %i rows rejects the file before any write when it is over 100', async (count) => {
    app = createApp(UserManagementView)
    registerRouterLink(app)
    app.mount(container!)
    await flushUi(20)
    findButtonByText(container!, '导入更新').click()
    await flushUi()
    const before = apiFetchMock.mock.calls.filter((args) => String(args[0]) === '/api/admin/users/batch/update').length
    await uploadCsv('reimport-file', updateImportCsv(count), 'update.csv')
    if (count <= 100) {
      findButtonByText(container!, '预览差异').click()
      await waitForCondition(() => apiFetchMock.mock.calls.some((args) => String(args[0]) === '/api/admin/users/batch/update'))
      const call = apiFetchMock.mock.calls.find((args) => String(args[0]) === '/api/admin/users/batch/update')
      const body = JSON.parse(String((call?.[1] as RequestInit | undefined)?.body)) as { items: unknown[]; dryRun?: boolean }
      expect(body.items).toHaveLength(100)
      expect(body.dryRun).toBe(true)
    } else {
      expect(container!.textContent).toContain(`共 ${count} 行，超出 ${count - 100} 行`)
      expect(container!.textContent).toContain('未写入任何数据')
      expect(apiFetchMock.mock.calls.filter((args) => String(args[0]) === '/api/admin/users/batch/update').length).toBe(before)
    }
  })

  it('round-trips an editable export without writing the legacy profile role or dropping multiple roles', async () => {
    const state = createApiState()
    const alpha = state.find((user) => user.id === 'user-1')
    const bravo = state.find((user) => user.id === 'user-2')
    if (!alpha || !bravo) throw new Error('fixture missing')
    alpha.role = 'user'
    alpha.roleIds = ['crm_admin']
    bravo.role = 'user'
    bravo.roleIds = ['finance_admin', 'crm_admin']
    apiFetchMock.mockImplementation(createApiImplementation(callLog, state))
    app = createApp(UserManagementView)
    registerRouterLink(app)
    app.mount(container!)
    await flushUi(20)

    findButtonByText(container!, '导出以便修改').click()
    await waitForCondition(() => createdBlobParts.some((part) => part.includes('roleIds')))
    const csv = createdBlobParts.join('')
    const { parseCsv, previewUpdateRows } = await import('../src/views/adminUserBatch')
    const parsed = parseCsv(csv)
    const exportedAlpha = parsed.find((row) => row.userId === 'user-1')
    const exportedBravo = parsed.find((row) => row.userId === 'user-2')
    expect(exportedAlpha?.roleId).toBe('')
    expect(exportedAlpha?.roleIds).toBe('crm_admin')
    expect(exportedBravo?.roleId).toBe('')
    expect(exportedBravo?.roleIds).toBe('crm_admin;finance_admin')
    expect(parsed.some((row) => row.roleId === 'user')).toBe(false)
    const preview = previewUpdateRows(parsed, state.map((user) => ({
      id: user.id,
      email: user.email,
      name: user.name,
      role: user.role,
      roleIds: user.roleIds,
      department: user.department,
      is_active: user.is_active,
    })), new Set(['crm_admin', 'finance_admin']))
    expect(preview.filter((row) => row.userId === 'user-1' || row.userId === 'user-2').every((row) => row.ok)).toBe(true)
    expect(preview.filter((row) => row.userId === 'user-1' || row.userId === 'user-2').every((row) => row.changes.every((change) => change.field !== '角色'))).toBe(true)

    const unknown = previewUpdateRows(
      [{ userId: 'user-1', email: alpha.email || '', roleId: 'not-a-real-role', department: alpha.department || '' }],
      [{ id: 'user-1', email: alpha.email, name: alpha.name, role: 'user', roleIds: ['crm_admin'], department: alpha.department, is_active: true }],
      new Set(['crm_admin', 'finance_admin']),
    )
    expect(unknown[0]?.ok).toBe(false)
    expect(unknown[0]?.message).toBe('角色不存在')

    findButtonByText(container!, '导入更新').click()
    await flushUi()
    await uploadCsv('reimport-file', csv, 'user-update.csv')
    expect(container!.textContent).not.toContain('角色不存在')
    findButtonByText(container!, '预览差异').click()
    await waitForCondition(() => apiFetchMock.mock.calls.some((args) => String(args[0]) === '/api/admin/users/batch/update'))
    const call = apiFetchMock.mock.calls.find((args) => String(args[0]) === '/api/admin/users/batch/update')
    const items = JSON.parse(String((call?.[1] as RequestInit | undefined)?.body)).items as Array<{ userId?: string; roleId?: string }>
    expect(items.find((item) => item.userId === 'user-1')?.roleId).toBeUndefined()
    expect(items.find((item) => item.userId === 'user-2')?.roleId).toBeUndefined()
  })

  function userCheckbox(name: string): HTMLInputElement {
    const input = findUserRow(container!, name).querySelector('input[type="checkbox"]')
    if (!(input instanceof HTMLInputElement)) throw new Error(`checkbox missing: ${name}`)
    return input
  }

  function setUserChecked(name: string, checked: boolean): void {
    const input = userCheckbox(name)
    input.checked = checked
    input.dispatchEvent(new Event('change', { bubbles: true }))
  }

  function batchUpdateBodies(): Array<Record<string, unknown>> {
    return apiFetchMock.mock.calls
      .filter((args) => String(args[0]).includes('/api/admin/users/batch/update'))
      .map((args) => JSON.parse(String((args[1] as RequestInit | undefined)?.body || '{}')) as Record<string, unknown>)
  }

  async function mountMembers(): Promise<void> {
    app = createApp(UserManagementView)
    registerRouterLink(app)
    app.mount(container!)
    await flushUi(20)
  }

  async function chooseBulkRole(roleId: string): Promise<void> {
    await waitForCondition(() => container!.querySelector(`select[aria-label="批量角色"] option[value="${roleId}"]`) !== null)
    const select = container!.querySelector('select[aria-label="批量角色"]')
    if (!(select instanceof HTMLSelectElement)) throw new Error('bulk role select missing')
    await setSelectValue(select, roleId)
    findButtonByText(container!, '应用角色').click()
    await waitForCondition(() => container!.querySelector('[data-testid="bulk-role-target"]') !== null)
  }

  it('shows role-catalog codes in the admission dialog and does not relabel the access snapshot as inherited', async () => {
    const base = createApiImplementation(callLog)
    apiFetchMock.mockImplementation(async (input: unknown, init?: RequestInit) => {
      const response = await base(input, init)
      if (new URL(String(input), 'http://localhost').pathname !== '/api/admin/users/user-1/access') return response
      const payload = await response.json() as { data: { permissions: string[] } }
      payload.data.permissions = ['aggregate:only', 'crm:admin']
      return createJsonResponse(payload)
    })
    await mountMembers()
    await openListedUser(container!, 'Alpha')
    const codes = Array.from(container!.querySelectorAll('.user-admin__chip--permission .user-admin__code')).map((node) => node.textContent?.trim())
    expect(codes).toContain('aggregate:only')
    const namespaceCard = container!.querySelector('.user-admin__role-card--namespace')
    const openButton = Array.from(namespaceCard?.querySelectorAll('button') ?? []).find((candidate) => candidate.textContent?.trim() === '开通插件使用')
    if (!(openButton instanceof HTMLButtonElement)) throw new Error('Namespace open button not found')
    openButton.click()
    await waitForCondition(() => Boolean(container!.querySelector('[data-testid="admin-authorization-dialog"]')))
    const dialog = container!.querySelector('[data-testid="admin-authorization-dialog"]')
    const inherited = dialog?.querySelector('[data-testid="admin-authorization-inherited-permissions"]')
    expect(inherited?.textContent).toContain('crm:admin')
    expect(inherited?.textContent).not.toContain('aggregate:only')
    expect(dialog?.textContent).toContain('下列权限码来自这些角色在角色目录中的清单。')
    expect(dialog?.textContent).not.toContain('aggregate:only')
    ;(dialog?.querySelector('[data-testid="admin-authorization-cancel"]') as HTMLButtonElement).click()
    await flushUi()
    expect(apiFetchMock.mock.calls.some((args) => (
      new URL(String(args[0]), 'http://localhost').pathname.includes('/admission')
      && ((args[1] as RequestInit | undefined)?.method || 'GET').toUpperCase() === 'PATCH'
    ))).toBe(false)
  })

  it('does not apply a stale admission write when the same user is selected again', async () => {
    const base = createApiImplementation(callLog)
    let releasePatch: (() => void) | null = null
    apiFetchMock.mockImplementation(async (input: unknown, init?: RequestInit) => {
      const method = (init?.method || 'GET').toUpperCase()
      const pathname = new URL(String(input), 'http://localhost').pathname
      if (method === 'POST' && pathname === '/api/admin/authorization-operations') {
        await new Promise<void>((resolve) => {
          releasePatch = resolve
        })
      }
      return base(input, init)
    })
    await mountMembers()
    await openListedUser(container!, 'Alpha')
    const openButton = Array.from(container!.querySelectorAll('.user-admin__role-card--namespace button')).find((candidate) => candidate.textContent?.trim() === '开通插件使用')
    if (!(openButton instanceof HTMLButtonElement)) throw new Error('Namespace open button not found')
    openButton.click()
    await confirmAdminAuthorization(container!)
    await waitForCondition(() => releasePatch !== null)
    const admissionCount = () => callLog.filter((url) => url.includes('/api/admin/users/user-1/member-admission')).length
    const accessCount = () => callLog.filter((url) => url.includes('/api/admin/users/user-1/access')).length
    const admissionsBeforeReturn = admissionCount()
    await openListedUser(container!, 'Bravo')
    await openListedUser(container!, 'Alpha')
    await waitForCondition(() => admissionCount() > admissionsBeforeReturn)
    await flushUi(8)
    const admissionsBeforeRelease = admissionCount()
    const accessBeforeRelease = accessCount()
    releasePatch?.()
    releasePatch = null
    await flushUi(16)
    const status = container!.querySelector('.user-admin__status')?.textContent || ''
    expect(status).not.toContain('已开通')
    expect(container!.textContent).toContain('插件使用未开通')
    expect(accessCount()).toBe(accessBeforeRelease)
    expect(admissionCount()).toBe(admissionsBeforeRelease)
    expect(container!.querySelector('[data-testid="selected-user-heading"]')?.textContent).toContain('Alpha')
  })

  it('cancels bulk role replacement without a write and drops it when the selection changes', async () => {
    await mountMembers()
    setUserChecked('Delta', true)
    await flushUi()
    expect(userCheckbox('Delta').checked).toBe(true)
    await chooseBulkRole('finance_admin')
    const preview = container!.querySelector('[data-testid="bulk-role-target"]')?.textContent || ''
    expect(preview).toContain('user-4')
    expect(preview).toContain('finance_admin')
    expect(preview).toContain('finance:admin')
    expect(preview).toContain('目前看不出这次会不会关闭插件使用。')
    expect(container!.querySelector('[data-testid="bulk-admin-removal-phrase"]')).toBeTruthy()
    const dialog = container!.querySelector('[data-testid="bulk-confirm"]')
    const cancel = Array.from(dialog?.querySelectorAll('button') ?? []).find((button) => button.textContent?.trim() === '取消')
    if (!(cancel instanceof HTMLButtonElement)) throw new Error('bulk cancel missing')
    cancel.click()
    await flushUi()
    expect(container!.querySelector('[data-testid="bulk-confirm"]')).toBeNull()
    expect(batchUpdateBodies()).toEqual([])
    expect(userCheckbox('Delta').checked).toBe(true)

    setUserChecked('Alpha', true)
    await flushUi()
    await chooseBulkRole('finance_admin')
    setUserChecked('Alpha', false)
    await flushUi()
    expect(container!.querySelector('[data-testid="bulk-confirm"]')).toBeNull()
    expect(batchUpdateBodies()).toEqual([])
    expect(userCheckbox('Delta').checked).toBe(true)
    expect(userCheckbox('Alpha').checked).toBe(false)
  })

  it('requires the platform-admin phrase before bulk role replacement can remove an admin', async () => {
    const base = createApiImplementation(callLog)
    apiFetchMock.mockImplementation(async (input: unknown, init?: RequestInit) => {
      const method = (init?.method || 'GET').toUpperCase()
      if (String(input).includes('/api/admin/users/batch/update') && method === 'POST') {
        const body = JSON.parse(String(init?.body || '{}')) as { dryRun?: boolean }
        if (body.dryRun !== true) {
          return oneShotJsonResponse({
            ok: true,
            data: {
              successCount: 0,
              failureCount: 1,
              results: [{
                index: 0,
                ok: false,
                userId: 'user-4',
                email: 'delta@example.com',
                code: 'LAST_PLATFORM_ADMIN',
                message: '至少保留一名可登录的平台管理员',
              }],
            },
          })
        }
      }
      return base(input, init)
    })
    await mountMembers()
    setUserChecked('Delta', true)
    await flushUi()
    await chooseBulkRole('finance_admin')
    const submit = container!.querySelector('[data-testid="bulk-confirm-submit"]')
    if (!(submit instanceof HTMLButtonElement)) throw new Error('bulk submit missing')
    expect(submit.disabled).toBe(true)
    const phrase = container!.querySelector('[data-testid="bulk-admin-removal-phrase"]')
    if (!(phrase instanceof HTMLInputElement)) throw new Error('bulk phrase missing')
    phrase.value = '取消'
    phrase.dispatchEvent(new Event('input', { bubbles: true }))
    await flushUi()
    expect(submit.disabled).toBe(true)
    expect(batchUpdateBodies()).toEqual([])
    phrase.value = '取消平台管理员'
    phrase.dispatchEvent(new Event('input', { bubbles: true }))
    await flushUi()
    expect(submit.disabled).toBe(false)
    submit.click()
    await waitForCondition(() => container!.querySelector('.user-admin__status')?.textContent?.includes('不能取消最后一名平台管理员') === true)
    expect(batchUpdateBodies()).toEqual([{
      items: [{ userId: 'user-4', email: 'delta@example.com', roleId: 'finance_admin' }],
    }])
    const status = container!.querySelector('.user-admin__status')?.textContent || ''
    expect(status).toContain('不能取消最后一名平台管理员')
    expect(status).not.toContain('已撤销')
    expect(status).not.toContain('至少保留一名可登录的平台管理员')
    expect(userCheckbox('Delta').checked).toBe(true)
  })

  it('keeps a top-level last-admin rejection in Chinese and does not claim the role was removed', async () => {
    apiFetchMock.mockImplementation(async (input: unknown, init?: RequestInit) => {
      const method = (init?.method || 'GET').toUpperCase()
      if (String(input).includes('/api/admin/users/batch/update') && method === 'POST') {
        return oneShotJsonResponse({
          ok: false,
          error: { code: 'LAST_PLATFORM_ADMIN', message: 'Cannot remove the last platform administrator' },
        }, 409)
      }
      return createApiImplementation(callLog)(input, init)
    })
    await mountMembers()
    setUserChecked('Delta', true)
    await flushUi()
    await chooseBulkRole('finance_admin')
    const phrase = container!.querySelector('[data-testid="bulk-admin-removal-phrase"]')
    if (!(phrase instanceof HTMLInputElement)) throw new Error('bulk phrase missing')
    phrase.value = '取消平台管理员'
    phrase.dispatchEvent(new Event('input', { bubbles: true }))
    await flushUi()
    ;(container!.querySelector('[data-testid="bulk-confirm-submit"]') as HTMLButtonElement).click()
    await waitForCondition(() => container!.querySelector('.user-admin__status')?.textContent?.includes('不能取消最后一名平台管理员') === true)
    const status = container!.querySelector('.user-admin__status')?.textContent || ''
    expect(status).not.toContain('已撤销')
    expect(status).not.toContain('Cannot remove the last platform administrator')
    expect(batchUpdateBodies()).toHaveLength(1)
  })

  it('previews a role-bearing reimport before writing and leaves selection unchanged on cancel', async () => {
    await mountMembers()
    setUserChecked('Delta', true)
    await flushUi()
    findButtonByText(container!, '导入更新').click()
    await flushUi()
    const csv = [
      'userId,email,name,roleId,department,isActive,roleIds',
      'user-4,delta@example.com,Delta,finance_admin,装配,true,admin',
    ].join('\n')
    await uploadCsv('reimport-file', csv, 'role-update.csv')
    findButtonByText(container!, '预览差异').click()
    await waitForCondition(() => batchUpdateBodies().length === 1)
    expect(batchUpdateBodies()[0]?.dryRun).toBe(true)
    findButtonByText(container!, '确认更新').click()
    await waitForCondition(() => container!.querySelector('[data-testid="reimport-role-target"]') !== null)
    expect(batchUpdateBodies()).toHaveLength(1)
    const target = container!.querySelector('[data-testid="reimport-role-target"]')?.textContent || ''
    expect(target).toContain('user-4')
    expect(target).toContain('finance_admin')
    expect(target).toContain('finance:admin')
    expect(target).toContain('目前看不出这次会不会关闭插件使用。')
    const write = container!.querySelector('[data-testid="reimport-role-confirm"]')
    if (!(write instanceof HTMLButtonElement)) throw new Error('reimport role confirm missing')
    expect(write.disabled).toBe(true)
    findButtonByText(container!, '取消这次角色更新').click()
    await flushUi()
    expect(container!.querySelector('[data-testid="reimport-role-preview"]')).toBeNull()
    expect(batchUpdateBodies()).toHaveLength(1)
    expect(userCheckbox('Delta').checked).toBe(true)

    findButtonByText(container!, '确认更新').click()
    await waitForCondition(() => container!.querySelector('[data-testid="reimport-role-target"]') !== null)
    const phrase = container!.querySelector('[data-testid="bulk-admin-removal-phrase"]')
    if (!(phrase instanceof HTMLInputElement)) throw new Error('reimport phrase missing')
    phrase.value = '取消平台管理员'
    phrase.dispatchEvent(new Event('input', { bubbles: true }))
    await flushUi()
    ;(container!.querySelector('[data-testid="reimport-role-confirm"]') as HTMLButtonElement).click()
    await waitForCondition(() => batchUpdateBodies().length === 2)
    expect(batchUpdateBodies()[1]).toEqual({
      dryRun: false,
      items: [{
        userId: 'user-4',
        email: 'delta@example.com',
        name: 'Delta',
        roleId: 'finance_admin',
        department: '装配',
        isActive: true,
      }],
    })
    await waitForCondition(() => container!.querySelector('.user-admin__status')?.textContent?.includes('已更新 1 行、无变化 0 行、失败 0 行') === true)
    expect(container!.querySelector('[data-testid="reimport-dialog"]')).toBeNull()
    expect(container!.querySelector('[data-testid="reimport-role-preview"]')).toBeNull()
    const status = container!.querySelector('.user-admin__status')?.textContent || ''
    expect(status).toContain('已更新 1 行、无变化 0 行、失败 0 行')
    expect(status).not.toContain('更新完成')
    expect(status).not.toContain('批量操作完成')
    expect(userCheckbox('Delta').checked).toBe(true)
  })

  it('still writes a department-only reimport without a role confirmation', async () => {
    await mountMembers()
    findButtonByText(container!, '导入更新').click()
    await flushUi()
    const csv = [
      'userId,email,name,roleId,department,isActive,roleIds',
      'user-2,bravo@example.com,Bravo,,新部门,true,',
    ].join('\n')
    await uploadCsv('reimport-file', csv, 'department-update.csv')
    findButtonByText(container!, '预览差异').click()
    await waitForCondition(() => batchUpdateBodies().some((body) => body.dryRun === true))
    findButtonByText(container!, '确认更新').click()
    await waitForCondition(() => batchUpdateBodies().some((body) => body.dryRun === false))
    expect(container!.querySelector('[data-testid="reimport-role-preview"]')).toBeNull()
    const write = batchUpdateBodies().find((body) => body.dryRun === false)
    const items = write?.items as Array<{ userId?: string; roleId?: string; department?: string }>
    expect(items).toEqual([{
      userId: 'user-2',
      email: 'bravo@example.com',
      name: 'Bravo',
      department: '新部门',
      isActive: true,
    }])
    expect(items?.some((item) => item.roleId)).toBe(false)
    await waitForCondition(() => container!.querySelector('.user-admin__status')?.textContent?.includes('已更新 1 行、无变化 0 行、失败 0 行') === true)
    expect(container!.querySelector('[data-testid="reimport-dialog"]')).toBeNull()
    const departmentStatus = container!.querySelector('.user-admin__status')?.textContent || ''
    expect(departmentStatus).toContain('已更新 1 行、无变化 0 行、失败 0 行')
    expect(departmentStatus).not.toContain('更新完成')
    expect(departmentStatus).not.toContain('批量操作完成')
  })

  function pageStatus(): string {
    return container!.querySelector('.user-admin__status')?.textContent || ''
  }

  function namespaceBulkPosts(): Array<Record<string, unknown>> {
    return apiFetchMock.mock.calls
      .filter((args) => String(args[0]).includes('/namespaces/') && String(args[0]).includes('/admission/bulk'))
      .map((args) => JSON.parse(String((args[1] as RequestInit | undefined)?.body || '{}')) as Record<string, unknown>)
  }

  function installRealBatchUpdate(payload: unknown, status = 200): void {
    const base = createApiImplementation(callLog)
    apiFetchMock.mockImplementation(async (input: unknown, init?: RequestInit) => {
      const pathname = new URL(String(input), 'http://localhost').pathname
      if (pathname === '/api/admin/users/batch/update') return realJsonResponse(payload, status)
      return base(input, init)
    })
  }

  async function confirmDepartmentUpdate(): Promise<void> {
    setUserChecked('Alpha', true)
    await flushUi()
    const input = container!.querySelector('input[aria-label="批量部门"]')
    if (!(input instanceof HTMLInputElement)) throw new Error('department input missing')
    input.value = '装配车间'
    input.dispatchEvent(new Event('input', { bubbles: true }))
    await flushUi()
    findButtonByText(container!, '应用部门').click()
    await flushUi()
    const submit = container!.querySelector('[data-testid="bulk-confirm-submit"]')
    if (!(submit instanceof HTMLButtonElement)) throw new Error('department confirm missing')
    submit.click()
  }

  async function openFinanceAdmissionConfirm(name = 'Bravo'): Promise<void> {
    await setSelectValue(findNamespaceSelect(container!), 'finance')
    setUserChecked(name, true)
    await flushUi()
    findButtonByText(container!, '批量开通插件使用').click()
    await waitForCondition(() => container!.querySelector('[data-testid="bulk-admission-target"]') !== null)
  }

  function roleUpdateCsv(roleId: string): string {
    return [
      'userId,email,name,roleId,department,isActive,roleIds',
      `user-4,delta@example.com,Delta,${roleId},装配,true,admin`,
    ].join('\n')
  }

  async function openReimportRolePreview(csv: string, fileName: string): Promise<void> {
    if (!container!.querySelector('[data-testid="reimport-dialog"]')) {
      findButtonByText(container!, '导入更新').click()
      await flushUi()
    }
    await uploadCsv('reimport-file', csv, fileName)
    findButtonByText(container!, '预览差异').click()
    await waitForCondition(() => {
      const button = Array.from(container!.querySelectorAll('button')).find((candidate) => candidate.textContent?.includes('确认更新'))
      return Boolean(button && !button.disabled && batchUpdateBodies().some((body) => body.dryRun === true))
    })
    findButtonByText(container!, '确认更新').click()
    await waitForCondition(() => container!.querySelector('[data-testid="reimport-role-target"]') !== null)
  }

  async function typeBulkAdminPhrase(): Promise<void> {
    const phrase = container!.querySelector('[data-testid="bulk-admin-removal-phrase"]')
    if (!(phrase instanceof HTMLInputElement)) throw new Error('bulk phrase missing')
    phrase.value = '取消平台管理员'
    phrase.dispatchEvent(new Event('input', { bubbles: true }))
    await flushUi()
  }

  it('reads a real batch-update Response once for success, failure, and last-admin', async () => {
    installRealBatchUpdate({
      ok: true,
      data: {
        successCount: 1,
        failureCount: 0,
        results: [{ index: 0, ok: true, userId: 'user-1', code: null, message: 'ok' }],
      },
    })
    await mountMembers()
    await confirmDepartmentUpdate()
    await waitForCondition(() => pageStatus().includes('批量操作完成：成功 1，失败 0'))
    expect(pageStatus()).not.toContain('批量操作失败')
    expect(batchUpdateBodies()).toEqual([{
      items: [{ userId: 'user-1', email: 'alpha@example.com', department: '装配车间' }],
    }])

    app?.unmount()
    installRealBatchUpdate({ ok: false, error: { message: '批量写入失败' } }, 500)
    await mountMembers()
    await confirmDepartmentUpdate()
    await waitForCondition(() => pageStatus().includes('批量写入失败'))
    expect(pageStatus()).not.toContain('批量操作完成')
    expect(pageStatus()).not.toContain('成功 1')

    app?.unmount()
    installRealBatchUpdate({
      ok: true,
      data: {
        successCount: 0,
        failureCount: 1,
        results: [{
          index: 0,
          ok: false,
          userId: 'user-1',
          code: 'LAST_PLATFORM_ADMIN',
          message: '至少保留一名可登录的平台管理员',
        }],
      },
    })
    await mountMembers()
    await confirmDepartmentUpdate()
    await waitForCondition(() => pageStatus().includes('不能取消最后一名平台管理员'))
    const itemStatus = pageStatus()
    expect(itemStatus).toContain('批量操作完成：成功 0，失败 1。不能取消最后一名平台管理员')
    expect(itemStatus).not.toContain('已撤销')
    expect(itemStatus).not.toContain('至少保留一名可登录的平台管理员')

    app?.unmount()
    installRealBatchUpdate({
      ok: false,
      error: { code: 'LAST_PLATFORM_ADMIN', message: 'Cannot remove the last platform administrator' },
    }, 409)
    await mountMembers()
    await confirmDepartmentUpdate()
    await waitForCondition(() => pageStatus().includes('不能取消最后一名平台管理员'))
    const topStatus = pageStatus()
    expect(topStatus).not.toContain('Cannot remove the last platform administrator')
    expect(topStatus).not.toContain('批量操作完成')
    expect(topStatus).not.toContain('已撤销')
  })

  it('requires the platform-admin phrase when the access payload belongs to a different user', async () => {
    const base = createApiImplementation(callLog)
    apiFetchMock.mockImplementation(async (input: unknown, init?: RequestInit) => {
      const url = new URL(String(input), 'http://localhost')
      const match = url.pathname.match(/^\/api\/admin\/users\/([^/]+)\/access$/)
      if (match && decodeURIComponent(match[1]) === 'user-4') {
        return createJsonResponse({
          ok: true,
          data: {
            user: { id: 'user-1', name: 'Alpha', role: 'user', is_active: true, is_admin: false },
            roles: ['crm_admin'],
            permissions: ['crm:admin'],
            isAdmin: false,
          },
        })
      }
      return base(input, init)
    })
    await mountMembers()
    setUserChecked('Delta', true)
    await flushUi()
    await chooseBulkRole('finance_admin')
    const submit = container!.querySelector('[data-testid="bulk-confirm-submit"]')
    if (!(submit instanceof HTMLButtonElement)) throw new Error('bulk submit missing')
    expect(submit.disabled).toBe(true)
    expect(container!.querySelector('[data-testid="bulk-admin-removal-phrase"]')).toBeTruthy()
    expect(batchUpdateBodies()).toEqual([])

    const dialog = container!.querySelector('[data-testid="bulk-confirm"]')
    const cancel = Array.from(dialog?.querySelectorAll('button') ?? []).find((button) => button.textContent?.trim() === '取消')
    if (!(cancel instanceof HTMLButtonElement)) throw new Error('bulk cancel missing')
    cancel.click()
    await flushUi()
    setUserChecked('Delta', false)
    setUserChecked('Alpha', true)
    await flushUi()
    await chooseBulkRole('finance_admin')
    expect(container!.querySelector('[data-testid="bulk-admin-removal-phrase"]')).toBeNull()
    const alphaSubmit = container!.querySelector('[data-testid="bulk-confirm-submit"]')
    if (!(alphaSubmit instanceof HTMLButtonElement)) throw new Error('alpha bulk submit missing')
    expect(alphaSubmit.disabled).toBe(false)
    expect(batchUpdateBodies()).toEqual([])
  })

  it('drops a frozen role reimport when a new file arrives, even with the same rows', async () => {
    await mountMembers()
    const csv = roleUpdateCsv('finance_admin')
    await openReimportRolePreview(csv, 'role-update.csv')
    await typeBulkAdminPhrase()
    const confirm = container!.querySelector('[data-testid="reimport-role-confirm"]')
    if (!(confirm instanceof HTMLButtonElement)) throw new Error('reimport role confirm missing')
    expect(confirm.disabled).toBe(false)
    const writesBefore = batchUpdateBodies().filter((body) => body.dryRun === false).length
    await uploadCsv('reimport-file', csv, 'role-update-again.csv')
    expect(container!.querySelector('[data-testid="reimport-dialog"]')).toBeTruthy()
    expect(container!.querySelector('[data-testid="reimport-role-preview"]')).toBeNull()
    expect(batchUpdateBodies().filter((body) => body.dryRun === false)).toHaveLength(writesBefore)
    expect(findButtonByText(container!, '确认更新').disabled).toBe(true)
  })

  it('drops a frozen role reimport when the uploaded role rows change', async () => {
    await mountMembers()
    await openReimportRolePreview(roleUpdateCsv('finance_admin'), 'role-finance.csv')
    await typeBulkAdminPhrase()
    await uploadCsv('reimport-file', roleUpdateCsv('crm_admin'), 'role-crm.csv')
    expect(container!.querySelector('[data-testid="reimport-dialog"]')).toBeTruthy()
    expect(container!.querySelector('[data-testid="reimport-role-preview"]')).toBeNull()
    expect(batchUpdateBodies().some((body) => body.dryRun === false)).toBe(false)
    findButtonByText(container!, '预览差异').click()
    await waitForCondition(() => {
      const button = Array.from(container!.querySelectorAll('button')).find((candidate) => candidate.textContent?.includes('确认更新'))
      return Boolean(button && !button.disabled && batchUpdateBodies().filter((body) => body.dryRun === true).length >= 2)
    })
    findButtonByText(container!, '确认更新').click()
    await waitForCondition(() => container!.querySelector('[data-testid="reimport-role-target"]') !== null)
    expect(container!.querySelector('[data-testid="reimport-role-target"]')?.textContent).toContain('crm_admin')
    expect(container!.querySelector('[data-testid="reimport-role-target"]')?.textContent).not.toContain('finance_admin')
    expect(batchUpdateBodies().some((body) => body.dryRun === false)).toBe(false)
  })

  it('drops a frozen role reimport when the role catalog changes', async () => {
    let catalogChanged = false
    const base = createApiImplementation(callLog)
    apiFetchMock.mockImplementation(async (input: unknown, init?: RequestInit) => {
      const url = new URL(String(input), 'http://localhost')
      const method = (init?.method || 'GET').toUpperCase()
      if (url.pathname === '/api/admin/roles' && catalogChanged) {
        return createJsonResponse({
          ok: true,
          data: {
            items: [
              { id: 'crm_admin', name: 'CRM 管理员', memberCount: 1, permissions: ['crm:admin'] },
              {
                id: 'finance_admin',
                name: '财务管理员',
                memberCount: 1,
                permissions: ['finance:changed'],
                admissionNamespaces: ['finance'],
              },
            ],
          },
        })
      }
      if (method === 'POST' && url.pathname === '/api/admin/authorization-operations') {
        catalogChanged = true
        return createJsonResponse({ ok: false, error: { code: 'ROLE_MODIFIED', message: 'Role catalog version mismatch' } }, 409)
      }
      return base(input, init)
    })
    await mountMembers()
    await openListedUser(container!, 'Alpha')
    await openReimportRolePreview(roleUpdateCsv('finance_admin'), 'role-catalog.csv')
    await typeBulkAdminPhrase()
    expect((container!.querySelector('[data-testid="reimport-role-confirm"]') as HTMLButtonElement).disabled).toBe(false)
    const roleSelect = container!.querySelector('[data-testid="user-role-select"]')
    if (!(roleSelect instanceof HTMLSelectElement)) throw new Error('role select missing')
    await setSelectValue(roleSelect, 'finance_admin')
    const assign = container!.querySelector('[data-testid="assign-role-button"]')
    if (!(assign instanceof HTMLButtonElement)) throw new Error('assign missing')
    expect(assign.disabled).toBe(false)
    assign.click()
    await confirmAdminAuthorization(container!)
    await waitForCondition(() => container!.querySelector('[data-testid="reimport-role-preview"]') === null)
    expect(container!.querySelector('[data-testid="reimport-dialog"]')).toBeTruthy()
    expect(pageStatus()).toContain('角色目录已变化，本次未写入。请刷新角色后再确认。')
    expect(batchUpdateBodies().some((body) => body.dryRun === false)).toBe(false)
  })

  function departmentReimportCsv(): string {
    return repeatedDepartmentCsv(1)
  }

  function repeatedDepartmentCsv(count: number, department = '新部门'): string {
    const lines = ['userId,email,name,roleId,department,isActive,roleIds']
    for (let index = 0; index < count; index += 1) {
      lines.push(`user-2,bravo@example.com,Bravo,,${department},true,`)
    }
    return lines.join('\n')
  }

  function reimportResult(index: number, ok: boolean, code: string | null, userId = 'user-2'): Record<string, unknown> {
    return { index, ok, code, userId, email: 'bravo@example.com', roleId: 'crm_admin' }
  }

  function reimportPayload(
    phase: 'preview' | 'confirmed',
    results: Array<Record<string, unknown>>,
    counts?: { successCount?: number; failureCount?: number; dryRun?: boolean | null },
  ): unknown {
    const successCount = counts?.successCount ?? results.filter((row) => row.ok === true).length
    const failureCount = counts?.failureCount ?? results.filter((row) => row.ok === false).length
    const data: Record<string, unknown> = { successCount, failureCount, results }
    if (counts?.dryRun !== null) data.dryRun = counts?.dryRun ?? phase === 'preview'
    return { ok: true, data }
  }

  function installQueuedBatchUpdate(payloads: unknown[]): void {
    const base = createApiImplementation(callLog)
    let cursor = 0
    apiFetchMock.mockImplementation(async (input: unknown, init?: RequestInit) => {
      const pathname = new URL(String(input), 'http://localhost').pathname
      if (pathname === userBatchUpdatePath) {
        const payload = payloads[Math.min(cursor, Math.max(payloads.length - 1, 0))]
        cursor += 1
        return realJsonResponse(payload)
      }
      return base(input, init)
    })
  }

  async function openReimportDialog(): Promise<void> {
    if (!container!.querySelector('[data-testid="reimport-dialog"]')) {
      findButtonByText(container!, '导入更新').click()
      await flushUi()
    }
  }

  async function previewDepartmentReimport(csv = departmentReimportCsv()): Promise<void> {
    await openReimportDialog()
    await uploadCsv('reimport-file', csv, 'department-update.csv')
    const priorRequests = batchUpdateBodies().length
    findButtonByText(container!, '预览差异').click()
    await waitForCondition(() => batchUpdateBodies().length === priorRequests + 1)
    expect(batchUpdateBodies().at(-1)?.dryRun).toBe(true)
    await flushUi()
  }

  function reimportReceiptText(): string {
    return container!.querySelector('[data-testid="reimport-receipt"]')?.textContent || ''
  }

  it('does not invent a zero count for incomplete update previews or confirmations', async () => {
    const results = [reimportResult(0, true, 'UNCHANGED')]
    installQueuedBatchUpdate([
      { ok: true, data: { dryRun: true, successCount: 1, results } },
      { ok: true, data: { dryRun: false, failureCount: 0, results } },
    ])
    await mountMembers()
    await previewDepartmentReimport()
    expect(reimportReceiptText()).toBe('服务端未提供完整结果统计')
    expect(reimportAction('确认更新').disabled).toBe(false)
    reimportAction('确认更新').click()
    await waitForCondition(() => container!.querySelector('[data-testid="reimport-dialog"]') === null)
    expect(pageStatus()).toBe('服务端未提供完整结果统计')
    expect(batchUpdateBodies().map((body) => body.dryRun)).toEqual([true, false])
  })

  it('reimport row receipt splits preview rows into pending, unchanged, and failed without counting persons', async () => {
    installQueuedBatchUpdate([
      reimportPayload('preview', [
        reimportResult(0, true, 'DRY_RUN', 'user-2'),
        reimportResult(1, true, 'UNCHANGED', 'user-2'),
        reimportResult(2, false, 'NOT_FOUND', 'user-2'),
      ]),
    ])
    await mountMembers()
    await previewDepartmentReimport(repeatedDepartmentCsv(3))
    const previewBody = batchUpdateBodies().find((body) => body.dryRun === true)
    expect(Object.keys(previewBody || {}).sort()).toEqual(['dryRun', 'items'])
    expect(previewBody?.items).toHaveLength(3)
    expect(reimportReceiptText()).toBe('待更新 1 行、无变化 1 行、失败 1 行')
    expect(reimportReceiptText()).not.toContain('已更新')
    const dialog = container!.querySelector('[data-testid="reimport-dialog"]')
    const receipt = container!.querySelector('[data-testid="reimport-receipt"]')
    expect(dialog?.contains(receipt ?? null)).toBe(true)
    expect(receipt?.parentElement).toBe(dialog)
    expect(container!.querySelectorAll('[data-testid="reimport-receipt"]')).toHaveLength(1)
    expect(dialog?.textContent).not.toContain('成功 2')
    expect(pageStatus()).toContain('已生成差异预览，确认后才会写入')
    expect(pageStatus()).not.toContain('待更新')
    expect(pageStatus()).not.toContain('批量操作完成')
    expect(pageStatus()).not.toContain('批量邀请完成')
    expect(container!.querySelector('[data-testid="batch-import-report"]')).toBeNull()
  })

  it('reimport row receipt counts a confirmed write per returned row and keeps the last-admin warning', async () => {
    installQueuedBatchUpdate([
      reimportPayload('preview', [
        reimportResult(0, true, 'DRY_RUN', 'user-2'),
        reimportResult(1, true, 'UNCHANGED', 'user-2'),
        reimportResult(2, true, 'DRY_RUN', 'user-2'),
      ]),
      reimportPayload('confirmed', [
        reimportResult(0, true, null, 'user-2'),
        reimportResult(1, true, 'UNCHANGED', 'user-2'),
        reimportResult(2, false, 'LAST_PLATFORM_ADMIN', 'user-2'),
      ]),
    ])
    await mountMembers()
    await previewDepartmentReimport(repeatedDepartmentCsv(3))
    findButtonByText(container!, '确认更新').click()
    await waitForCondition(() => pageStatus().includes('已更新 1 行、无变化 1 行、失败 1 行'))
    expect(container!.querySelector('[data-testid="reimport-dialog"]')).toBeNull()
    expect(container!.querySelector('[data-testid="reimport-receipt"]')).toBeNull()
    expect(container!.querySelector('[data-testid="reimport-role-preview"]')).toBeNull()
    expect(pageStatus()).toContain('已更新 1 行、无变化 1 行、失败 1 行')
    expect(pageStatus()).toContain('不能取消最后一名平台管理员')
    expect(pageStatus()).not.toContain('待更新')
    expect(pageStatus()).not.toContain('批量操作完成')
    expect(pageStatus()).not.toContain('成功 2')
    expect(container!.querySelector('.user-admin__status')?.classList.contains('user-admin__status--error')).toBe(true)
    const write = batchUpdateBodies().find((body) => body.dryRun === false)
    expect(write?.items).toEqual([0, 1, 2].map(() => ({
      userId: 'user-2',
      email: 'bravo@example.com',
      name: 'Bravo',
      department: '新部门',
      isActive: true,
    })))
  })

  it('reimport row receipt refuses to classify incomplete or disagreeing details', async () => {
    installQueuedBatchUpdate([
      reimportPayload('preview', [
        reimportResult(0, true, null),
      ]),
      reimportPayload('confirmed', [
        { index: 0, ok: true, userId: 'user-2', email: 'bravo@example.com' },
      ]),
    ])
    await mountMembers()
    await previewDepartmentReimport()
    expect(reimportReceiptText()).toBe('处理成功 1 行、失败 0 行；无完整逐行明细')
    expect(reimportReceiptText()).not.toContain('待更新')
    expect(reimportReceiptText()).not.toContain('无变化')
    expect(reimportReceiptText()).not.toContain('已更新')
    const previewDialog = container!.querySelector('[data-testid="reimport-dialog"]')
    expect(previewDialog?.contains(container!.querySelector('[data-testid="reimport-receipt"]'))).toBe(true)
    expect(pageStatus()).toContain('已生成差异预览，确认后才会写入')
    expect(pageStatus()).not.toContain('处理成功')
    findButtonByText(container!, '确认更新').click()
    await waitForCondition(() => pageStatus().includes('更新完成：成功 1，失败 0'))
    expect(pageStatus()).toContain('更新完成：成功 1，失败 0')
    expect(pageStatus()).not.toContain('批量操作完成')
    expect(pageStatus()).not.toContain('处理成功')
    expect(reimportReceiptText()).toBe('')
    expect(container!.querySelector('[data-testid="reimport-dialog"]')).toBeNull()

    app?.unmount()
    installQueuedBatchUpdate([
      reimportPayload('preview', [
        reimportResult(0, true, 'UNCHANGED'),
        reimportResult(1, true, 'UNCHANGED'),
      ], { successCount: 1, failureCount: 0 }),
    ])
    await mountMembers()
    await previewDepartmentReimport()
    expect(reimportReceiptText()).toBe('处理成功 1 行、失败 0 行；无完整逐行明细')
    expect(reimportReceiptText()).not.toContain('无变化')

    app?.unmount()
    installQueuedBatchUpdate([
      reimportPayload('preview', [
        reimportResult(0, true, 'DRY_RUN'),
      ], { dryRun: false }),
    ])
    await mountMembers()
    await previewDepartmentReimport()
    expect(reimportReceiptText()).toBe('处理成功 1 行、失败 0 行；无完整逐行明细')
    expect(container!.textContent).not.toContain('待更新')
    expect(container!.textContent).not.toContain('已更新')

    app?.unmount()
    installQueuedBatchUpdate([
      reimportPayload('preview', [
        reimportResult(0, true, 'DRY_RUN'),
      ]),
    ])
    await mountMembers()
    await previewDepartmentReimport(repeatedDepartmentCsv(2))
    expect(reimportReceiptText()).toBe('处理成功 1 行、失败 0 行；无完整逐行明细')
    expect(reimportReceiptText()).not.toContain('待更新')
    expect(pageStatus()).toContain('已生成差异预览，确认后才会写入')
    expect(batchUpdateBodies().at(-1)?.items).toHaveLength(2)
  })

  it('reimport row receipt does not keep a stale invite or reimport result as the next operation', async () => {
    await mountMembers()
    findButtonByText(container!, '邀请用户').click()
    await flushUi()
    ;(container!.querySelector('[data-testid="batch-import-tab"]') as HTMLButtonElement).click()
    await flushUi()
    await uploadCsv('batch-import-file', 'name,email,roleId,department\n林岚,lin-import@example.com,crm_admin,装配\n', 'create.csv')
    findButtonByText(container!, '确认导入').click()
    await waitForCondition(() => Boolean(container!.querySelector('[data-testid="batch-create-confirm"]')))
    ;(container!.querySelector('[data-testid="batch-create-confirm"]') as HTMLButtonElement).click()
    await waitForCondition(() => pageStatus().includes('批量邀请完成：成功 1，失败 0'))
    const inviteReport = () => container!.querySelector('[data-testid="batch-import-report"]')?.textContent || ''
    expect(inviteReport()).toContain('导入结果：成功 1，失败 0')
    expect(inviteReport()).not.toContain('待更新')
    expect(inviteReport()).not.toContain('已更新')

    await openReimportDialog()
    const dialog = () => container!.querySelector('[data-testid="reimport-dialog"]')
    expect(dialog()?.textContent).not.toContain('导入结果')
    expect(dialog()?.textContent).not.toContain('成功 1，失败 0')
    expect(container!.querySelector('[data-testid="reimport-receipt"]')).toBeNull()
    expect(inviteReport()).toContain('导入结果：成功 1，失败 0')

    installQueuedBatchUpdate([
      reimportPayload('preview', [
        reimportResult(0, true, 'DRY_RUN', 'user-2'),
        reimportResult(1, true, 'UNCHANGED', 'user-2'),
      ]),
      reimportPayload('confirmed', [
        reimportResult(0, true, null, 'user-2'),
        reimportResult(1, true, 'UNCHANGED', 'user-2'),
      ]),
    ])
    await uploadCsv('reimport-file', repeatedDepartmentCsv(2), 'department-update.csv')
    findButtonByText(container!, '预览差异').click()
    await waitForCondition(() => reimportReceiptText() === '待更新 1 行、无变化 1 行、失败 0 行')
    expect(dialog()?.contains(container!.querySelector('[data-testid="reimport-receipt"]'))).toBe(true)
    expect(pageStatus()).toContain('已生成差异预览，确认后才会写入')
    expect(pageStatus()).not.toContain('待更新')
    expect(inviteReport()).toContain('导入结果：成功 1，失败 0')
    expect(inviteReport()).not.toContain('待更新')
    expect(inviteReport()).not.toContain('无变化')
    findButtonByText(container!, '确认更新').click()
    await waitForCondition(() => pageStatus().includes('已更新 1 行、无变化 1 行、失败 0 行'))
    expect(container!.querySelector('[data-testid="reimport-dialog"]')).toBeNull()
    expect(container!.querySelector('[data-testid="reimport-receipt"]')).toBeNull()
    expect(inviteReport()).toContain('导入结果：成功 1，失败 0')
    expect(inviteReport()).not.toContain('已更新')
    expect(inviteReport()).not.toContain('无变化')
    expect(pageStatus()).not.toContain('批量邀请完成')

    findButtonByText(container!, '邀请用户').click()
    await flushUi()
    ;(container!.querySelector('[data-testid="batch-import-tab"]') as HTMLButtonElement).click()
    await flushUi()
    expect(inviteReport()).toContain('导入结果：成功 1，失败 0')
    expect(inviteReport()).not.toContain('bravo@example.com')
    expect(inviteReport()).not.toContain('将更新')
    expect(pageStatus()).not.toContain('已更新')
    expect(pageStatus()).not.toContain('更新完成')

    findButtonByText(container!, '导入更新').click()
    await flushUi()
    expect(container!.querySelector('[data-testid="reimport-receipt"]')).toBeNull()
    expect(container!.querySelector('[data-testid="reimport-dialog"]')?.textContent).not.toContain('已更新')
    expect(container!.querySelector('[data-testid="reimport-dialog"]')?.textContent).not.toContain('待更新')
    expect(container!.querySelector('[data-testid="reimport-dialog"]')?.textContent).not.toContain('将更新')
    expect(pageStatus()).not.toContain('已更新')
    expect(pageStatus()).not.toContain('更新完成')
    expect(inviteReport()).toContain('导入结果：成功 1，失败 0')
  })

  it('keeps an export status when reopening reimport after a preview', async () => {
    await mountMembers()
    await previewDepartmentReimport()
    reimportAction('取消').click()
    await flushUi()
    findButtonByText(container!, '导出以便修改').click()
    await flushUi()
    const exported = pageStatus()
    expect(exported).toContain('已导出 4 名用户')
    await openReimportDialog()
    expect(pageStatus()).toBe(exported)
  })

  it.each(['cancel', 'replace'] as const)('reports an accepted reimport write after %s before its response', async (action) => {
    let finish!: () => void
    let reloads = 0
    let writing = false
    const base = createApiImplementation(callLog)
    apiFetchMock.mockImplementation(async (input: unknown, init?: RequestInit) => {
      const path = new URL(String(input), 'http://localhost').pathname
      if (path === userBatchUpdatePath) {
        const preview = JSON.parse(String(init?.body)).dryRun === true
        if (!preview) {
          writing = true
          await new Promise<void>((resolve) => { finish = resolve })
        }
        return realJsonResponse(reimportPayload(preview ? 'preview' : 'confirmed', [
          reimportResult(0, true, preview ? 'DRY_RUN' : null, 'user-2'),
        ]))
      }
      if (writing && path === '/api/admin/users') reloads += 1
      return base(input, init)
    })
    await mountMembers()
    await previewDepartmentReimport()
    reimportAction('确认更新').click()
    await flushUi()
    expect(writing).toBe(true)
    expect(pageStatus()).toBe('正在提交确认更新…')
    if (action === 'cancel') {
      reimportAction('取消').click()
      await flushUi()
      await reopenReimportAndChoose('标记B')
    } else {
      await uploadCsv('reimport-file', markedReimportCsv('标记B'), 'next.csv')
    }
    finish()
    await flushUi(20)
    expect(reloads).toBe(1)
    expect(pageStatus()).toContain('上一份文件的确认写入')
    expect(pageStatus()).toContain('已更新 1 行')
    expect(pageStatus()).not.toContain('确认后才会写入')
    expect(reimportDialog().textContent).toContain('标记B')
    expect(reimportAction('确认更新').disabled).toBe(true)
    expect(reimportReceiptText()).not.toContain('已更新')
  })

  it.each(['cancel', 'replace'] as const)('reports a failed earlier confirmed write after %s', async (action) => {
    let fail!: () => void
    let writing = false
    const base = createApiImplementation(callLog)
    apiFetchMock.mockImplementation(async (input: unknown, init?: RequestInit) => {
      const path = new URL(String(input), 'http://localhost').pathname
      if (path === userBatchUpdatePath) {
        const preview = JSON.parse(String(init?.body)).dryRun === true
        if (!preview) {
          writing = true
          await new Promise<void>((resolve) => { fail = resolve })
          throw new Error('synthetic network failure')
        }
        return realJsonResponse(reimportPayload('preview', [reimportResult(0, true, 'DRY_RUN', 'user-2')]))
      }
      return base(input, init)
    })
    await mountMembers()
    await previewDepartmentReimport()
    reimportAction('确认更新').click()
    await flushUi()
    expect(writing).toBe(true)
    expect(pageStatus()).toBe('正在提交确认更新…')
    if (action === 'cancel') {
      reimportAction('取消').click()
      await flushUi()
    } else {
      await uploadCsv('reimport-file', markedReimportCsv('标记B'), 'next.csv')
    }
    fail()
    await flushUi(20)
    expect(pageStatus()).toBe('上一份文件的确认写入失败：synthetic network failure')
    expect(container!.querySelector('.user-admin__status--error')).not.toBeNull()
    if (action === 'cancel') {
      expect(container!.querySelector('[data-testid="reimport-dialog"]')).toBeNull()
      await openReimportDialog()
      expect(pageStatus()).toContain('上一份文件的确认写入失败')
    } else {
      expect(reimportDialog().textContent).toContain('标记B')
      expect(reimportAction('确认更新').disabled).toBe(true)
    }
    expect(reimportReceiptText()).not.toContain('synthetic network failure')
  })

  it('keeps a member status when a later reimport dismissal runs', async () => {
    await mountMembers()
    await previewDepartmentReimport()
    expect(pageStatus()).toContain('已生成差异预览，确认后才会写入')
    const bravoButton = Array.from(findUserRow(container!, 'Bravo').querySelectorAll('button'))
      .find((candidate) => candidate.textContent?.includes('Bravo'))
    if (!(bravoButton instanceof HTMLButtonElement)) throw new Error('Bravo detail button missing')
    bravoButton.click()
    await waitForCondition(() => container!.querySelector('input[placeholder="手机号，可留空"]') !== null)
    const mobileInput = container!.querySelector('input[placeholder="手机号，可留空"]')
    if (!(mobileInput instanceof HTMLInputElement)) throw new Error('Profile mobile input missing')
    mobileInput.value = '13800138000'
    mobileInput.dispatchEvent(new Event('input', { bubbles: true }))
    await flushUi()
    findButtonByText(container!, '保存资料').click()
    await waitForCondition(() => pageStatus().includes('用户资料已更新'))
    findButtonByText(container!, '邀请用户').click()
    await flushUi()
    ;(container!.querySelector('[data-testid="batch-import-tab"]') as HTMLButtonElement).click()
    await flushUi()
    expect(pageStatus()).toContain('用户资料已更新')
    findButtonByText(container!, '导入更新').click()
    await flushUi()
    expect(pageStatus()).toContain('用户资料已更新')
    expect(pageStatus()).not.toContain('已生成差异预览，确认后才会写入')
  })

  it('reimport row receipt leaves a non-reimport batch completion unchanged', async () => {
    installQueuedBatchUpdate([
      reimportPayload('confirmed', [reimportResult(0, true, null, 'user-1')]),
    ])
    await mountMembers()
    await confirmDepartmentUpdate()
    await waitForCondition(() => pageStatus().includes('批量操作完成：成功 1，失败 0'))
    expect(pageStatus()).toContain('批量操作完成：成功 1，失败 0')
    expect(pageStatus()).not.toContain('已更新')
    expect(pageStatus()).not.toContain('导入更新失败')
    expect(container!.querySelector('[data-testid="reimport-receipt"]')).toBeNull()
    expect(container!.textContent).not.toContain('已更新')
    expect(container!.textContent).not.toContain('待更新')
    expect(container!.querySelector('[data-testid="batch-import-report"]')).toBeNull()
  })

  function markedReimportCsv(marker: string): string {
    return [
      'userId,email,name,roleId,department,isActive,roleIds',
      `user-2,bravo@example.com,Bravo,,${marker},true,`,
    ].join('\n')
  }

  function reimportDialog(): HTMLElement {
    const dialog = container!.querySelector('[data-testid="reimport-dialog"]')
    if (!(dialog instanceof HTMLElement)) throw new Error('reimport dialog missing')
    return dialog
  }

  function reimportAction(label: string): HTMLButtonElement {
    const button = Array.from(reimportDialog().querySelectorAll('button')).find((candidate) => candidate.textContent?.trim() === label)
    if (!(button instanceof HTMLButtonElement)) throw new Error(`reimport button missing: ${label}`)
    return button
  }

  function heldReimportFile(csv: string, fileName: string): { file: File; release: () => void } {
    let resolveText: (value: string) => void = () => {}
    const pending = new Promise<string>((resolve) => {
      resolveText = resolve
    })
    const file = new File([csv], fileName, { type: 'text/csv' })
    Object.defineProperty(file, 'text', { configurable: true, value: () => pending })
    return { file, release: () => resolveText(csv) }
  }

  function chooseReimportFile(file: File): void {
    const input = reimportDialog().querySelector<HTMLInputElement>('[data-testid="reimport-file"]')
    if (!input) throw new Error('reimport file missing')
    Object.defineProperty(input, 'files', { configurable: true, value: [file] })
    input.dispatchEvent(new Event('change', { bubbles: true }))
  }

  it('shows a fixed message for an unreadable update file without enabling confirmation', async () => {
    await mountMembers()
    await openReimportDialog()
    const failedFile = new File(['sample'], 'sample.csv', { type: 'text/csv' })
    const marker = 'synthetic-file-reader-detail'
    const read = vi.fn().mockRejectedValue(new Error(marker))
    Object.defineProperty(failedFile, 'text', { value: read })
    chooseReimportFile(failedFile)
    await flushUi()
    expect(read).toHaveBeenCalledTimes(1)
    expect(pageStatus()).not.toContain(marker)
    expect(pageStatus()).toBe('读取文件失败')
    expect(reimportAction('确认更新').disabled).toBe(true)
    expect(batchUpdateBodies()).toHaveLength(0)
  })

  async function reopenReimportAndChoose(marker: string): Promise<void> {
    findButtonByText(container!, '导入更新').click()
    await flushUi()
    await uploadCsv('reimport-file', markedReimportCsv(marker), `${marker}.csv`)
  }

  it('drops a reimport file read that finishes after cancel and another file', async () => {
    await mountMembers()
    await openReimportDialog()
    const slow = heldReimportFile(markedReimportCsv('标记A'), 'a.csv')
    chooseReimportFile(slow.file)
    await flushUi()
    reimportAction('取消').click()
    await flushUi()
    await reopenReimportAndChoose('标记B')
    expect(reimportDialog().textContent).toContain('标记B')
    expect(reimportDialog().textContent).not.toContain('标记A')
    slow.release()
    await flushUi(12)
    expect(container!.querySelector('[data-testid="reimport-dialog"]')).toBeTruthy()
    expect(reimportDialog().textContent).toContain('标记B')
    expect(reimportDialog().textContent).not.toContain('标记A')
    expect(reimportAction('确认更新').disabled).toBe(true)
    expect(reimportReceiptText()).toBe('')
    expect(pageStatus()).not.toContain('待更新')
    expect(pageStatus()).not.toContain('已更新')
    expect(batchUpdateBodies()).toEqual([])
  })

  it('clears an accepted reimport before the next file is read and keeps a newer file when that read returns', async () => {
    installQueuedBatchUpdate([
      reimportPayload('preview', [reimportResult(0, true, 'DRY_RUN', 'user-2')]),
    ])
    await mountMembers()
    await openReimportDialog()
    await uploadCsv('reimport-file', markedReimportCsv('标记A'), 'a.csv')
    findButtonByText(container!, '预览差异').click()
    await waitForCondition(() => reimportReceiptText() === '待更新 1 行、无变化 0 行、失败 0 行')
    expect(reimportAction('确认更新').disabled).toBe(false)

    const slowB = heldReimportFile(markedReimportCsv('标记B'), 'b.csv')
    chooseReimportFile(slowB.file)
    await flushUi()
    expect(reimportDialog().textContent).not.toContain('标记A')
    expect(reimportDialog().textContent).not.toContain('标记B')
    expect(reimportReceiptText()).toBe('')
    expect(reimportAction('确认更新').disabled).toBe(true)
    expect(container!.querySelector('[data-testid="reimport-role-preview"]')).toBeNull()

    chooseReimportFile(new File([markedReimportCsv('标记C')], 'c.csv', { type: 'text/csv' }))
    await waitForCondition(() => reimportDialog().textContent?.includes('标记C') === true)
    const current = reimportDialog().textContent || ''
    expect(current).not.toContain('标记B')
    expect(reimportAction('确认更新').disabled).toBe(true)
    expect(reimportReceiptText()).toBe('')
    slowB.release()
    await flushUi(12)
    const settled = reimportDialog().textContent || ''
    expect(settled).toContain('标记C')
    expect(settled).not.toContain('标记B')
    expect(settled).not.toContain('标记A')
    expect(reimportAction('确认更新').disabled).toBe(true)
    expect(reimportReceiptText()).toBe('')
    expect(batchUpdateBodies().filter((body) => body.dryRun === true)).toHaveLength(1)
    expect(batchUpdateBodies().some((body) => body.dryRun === false)).toBe(false)
  })

  it('drops the reimport role preview when the next file is selected before its bytes return', async () => {
    await mountMembers()
    await openReimportRolePreview(roleUpdateCsv('finance_admin'), 'role-update.csv')
    expect(container!.querySelector('[data-testid="reimport-role-preview"]')).toBeTruthy()
    const slow = heldReimportFile(roleUpdateCsv('crm_admin'), 'role-next.csv')
    chooseReimportFile(slow.file)
    await flushUi()
    expect(container!.querySelector('[data-testid="reimport-role-preview"]')).toBeNull()
    expect(reimportAction('确认更新').disabled).toBe(true)
    expect(reimportDialog().textContent).not.toContain('finance_admin')
    slow.release()
    await flushUi(12)
    expect(container!.querySelector('[data-testid="reimport-role-preview"]')).toBeNull()
    expect(reimportDialog().textContent).toContain('crm_admin')
    expect(reimportAction('确认更新').disabled).toBe(true)
    expect(batchUpdateBodies().some((body) => body.dryRun === false)).toBe(false)
  })

  it('does not let a late reimport preview enable or relabel the next file', async () => {
    const paused: Array<() => void> = []
    const payloads = [
      reimportPayload('preview', [reimportResult(0, true, 'DRY_RUN', 'user-2')]),
      reimportPayload('preview', [reimportResult(0, true, 'UNCHANGED', 'user-2')]),
    ]
    const base = createApiImplementation(callLog)
    let cursor = 0
    apiFetchMock.mockImplementation(async (input: unknown, init?: RequestInit) => {
      const pathname = new URL(String(input), 'http://localhost').pathname
      if (pathname === userBatchUpdatePath) {
        const payload = payloads[Math.min(cursor, payloads.length - 1)]
        cursor += 1
        await new Promise<void>((resolve) => { paused.push(resolve) })
        return realJsonResponse(payload)
      }
      return base(input, init)
    })
    await mountMembers()
    await openReimportDialog()
    await uploadCsv('reimport-file', markedReimportCsv('标记A'), 'a.csv')
    findButtonByText(container!, '预览差异').click()
    await waitForCondition(() => paused.length === 1)
    reimportAction('取消').click()
    await flushUi()
    await reopenReimportAndChoose('标记B')
    const statusBefore = pageStatus()
    expect(reimportAction('确认更新').disabled).toBe(true)
    expect(reimportReceiptText()).toBe('')
    const releaseA = paused.shift()
    if (!releaseA) throw new Error('preview A was not held')
    releaseA()
    await flushUi(12)
    expect(container!.querySelector('[data-testid="reimport-dialog"]')).toBeTruthy()
    expect(reimportAction('确认更新').disabled).toBe(true)
    expect(reimportReceiptText()).toBe('')
    expect(pageStatus()).toBe(statusBefore)
    expect(reimportDialog().textContent).toContain('标记B')
    expect(reimportDialog().textContent).not.toContain('标记A')
    expect(batchUpdateBodies().some((body) => body.dryRun === false)).toBe(false)
    expect(batchUpdateBodies()).toHaveLength(1)

    findButtonByText(container!, '预览差异').click()
    await waitForCondition(() => paused.length === 1)
    const releaseB = paused.shift()
    if (!releaseB) throw new Error('preview B was not held')
    releaseB()
    await waitForCondition(() => reimportReceiptText() === '待更新 0 行、无变化 1 行、失败 0 行')
    expect(reimportAction('确认更新').disabled).toBe(false)
    expect(reimportReceiptText()).not.toContain('待更新 1')
    expect(batchUpdateBodies().filter((body) => body.dryRun === false)).toHaveLength(0)
  })

  it('does not close the next reimport when an earlier write finishes loading users', async () => {
    const listGate: { release: (() => void) | null } = { release: null }
    let holdList = false
    const base = createApiImplementation(callLog)
    apiFetchMock.mockImplementation(async (input: unknown, init?: RequestInit) => {
      const url = new URL(String(input), 'http://localhost')
      if (url.pathname === userBatchUpdatePath) {
        const body = JSON.parse(String(init?.body || '{}')) as { dryRun?: boolean }
        const phase = body.dryRun === true ? 'preview' : 'confirmed'
        const code = body.dryRun === true ? 'DRY_RUN' : null
        return realJsonResponse(reimportPayload(phase, [reimportResult(0, true, code, 'user-2')]))
      }
      if (holdList && url.pathname === '/api/admin/users' && (init?.method || 'GET').toUpperCase() === 'GET') {
        await new Promise<void>((resolve) => { listGate.release = resolve })
      }
      return base(input, init)
    })
    await mountMembers()
    await previewDepartmentReimport()
    expect(reimportAction('确认更新').disabled).toBe(false)
    holdList = true
    findButtonByText(container!, '确认更新').click()
    await waitForCondition(() => listGate.release !== null)
    expect(container!.querySelector('[data-testid="reimport-dialog"]')).toBeTruthy()
    reimportAction('取消').click()
    await flushUi()
    await reopenReimportAndChoose('标记B')
    const release = listGate.release
    if (!release) throw new Error('user reload was not held')
    listGate.release = null
    release()
    await flushUi(12)
    expect(container!.querySelector('[data-testid="reimport-dialog"]')).toBeTruthy()
    expect(reimportDialog().textContent).toContain('标记B')
    expect(reimportAction('确认更新').disabled).toBe(true)
    expect(reimportReceiptText()).not.toContain('已更新')
    expect(pageStatus()).toContain('上一份文件的确认写入')
    expect(pageStatus()).toContain('已更新')
    expect(batchUpdateBodies().filter((body) => body.dryRun === false)).toHaveLength(1)
    expect(batchUpdateBodies().filter((body) => body.dryRun === true)).toHaveLength(1)
  })

  it('cancels bulk plugin admission without posting and drops a stale selection or namespace', async () => {
    await mountMembers()
    await openFinanceAdmissionConfirm()
    expect(container!.querySelector('[data-testid="bulk-admission-preview"]')?.textContent).toContain('不改变这些用户的角色，也不写入直接权限。')
    expect(container!.textContent).toContain('确认开通插件使用：finance？')
    const dialog = container!.querySelector('[data-testid="bulk-confirm"]')
    const cancel = Array.from(dialog?.querySelectorAll('button') ?? []).find((button) => button.textContent?.trim() === '取消')
    if (!(cancel instanceof HTMLButtonElement)) throw new Error('admission cancel missing')
    cancel.click()
    await flushUi()
    expect(container!.querySelector('[data-testid="bulk-confirm"]')).toBeNull()
    expect(namespaceBulkPosts()).toEqual([])
    expect(userCheckbox('Bravo').checked).toBe(true)

    findButtonByText(container!, '批量开通插件使用').click()
    await waitForCondition(() => container!.querySelector('[data-testid="bulk-admission-target"]') !== null)
    setUserChecked('Bravo', false)
    const staleSubmit = container!.querySelector('[data-testid="bulk-confirm-submit"]')
    if (!(staleSubmit instanceof HTMLButtonElement)) throw new Error('stale admission confirm missing')
    staleSubmit.click()
    await flushUi()
    expect(namespaceBulkPosts()).toEqual([])
    expect(container!.querySelector('[data-testid="bulk-confirm"]')).toBeNull()

    setUserChecked('Bravo', true)
    await flushUi()
    findButtonByText(container!, '批量开通插件使用').click()
    await waitForCondition(() => container!.querySelector('[data-testid="bulk-admission-target"]') !== null)
    await setSelectValue(findNamespaceSelect(container!), 'crm')
    const namespaceSubmit = container!.querySelector('[data-testid="bulk-confirm-submit"]')
    if (namespaceSubmit instanceof HTMLButtonElement) namespaceSubmit.click()
    await flushUi()
    expect(namespaceBulkPosts()).toEqual([])
    expect(container!.querySelector('[data-testid="bulk-confirm"]')).toBeNull()
    expect(userCheckbox('Bravo').checked).toBe(true)
  })

  it('does not revive an old detail failure after a bulk read recovers and a role change is refused', async () => {
    const state = createApiState()
    state[0].role = 'admin'
    const base = createApiImplementation(callLog, state)
    let reads = 0
    apiFetchMock.mockImplementation(async (input: unknown, init?: RequestInit) => {
      if (String(input) === '/api/admin/users/user-1/access' && ++reads === 1) return createJsonResponse({ ok: false }, 503)
      if (String(input) === '/api/admin/authorization-operations' && init?.method === 'POST') {
        return createJsonResponse({ ok: false, error: { code: 'LAST_PLATFORM_ADMIN' } }, 409)
      }
      return base(input, init)
    })
    await mountMembers()
    findUserRow(container!, 'Alpha').querySelector<HTMLButtonElement>('button.user-admin__user-body')!.click()
    const panel = container!.querySelector<HTMLElement>('.user-admin__panel--detail')!
    await waitForCondition(() => panel.textContent!.includes('成员详情加载失败'))
    findButtonByText(panel, '关闭').click()
    await openFinanceAdmissionConfirm('Alpha')
    container!.querySelector<HTMLButtonElement>('[data-testid="bulk-confirm-submit"]')!.click()
    await waitForCondition(() => pageStatus().includes('已批量开通 finance 插件使用'))
    await openListedUser(container!, 'Alpha')
    expect(reads).toBe(2)
    panel.querySelector<HTMLButtonElement>('[data-testid="revoke-platform-admin-button"]')!.click()
    await confirmAdminAuthorization(container!, '取消平台管理员')
    await waitForCondition(() => pageStatus().includes('不能取消最后一名平台管理员'))
    expect(panel.querySelector('[data-testid="user-access-unread"]')?.textContent).toContain('访问快照未读')
    expect(panel.textContent).not.toContain('重新加载')
  })

  it('posts bulk plugin admission once when confirm is clicked twice', async () => {
    await mountMembers()
    await openListedUser(container!, 'Bravo')
    await openFinanceAdmissionConfirm()
    const submit = container!.querySelector('[data-testid="bulk-confirm-submit"]')
    if (!(submit instanceof HTMLButtonElement)) throw new Error('admission confirm missing')
    submit.click()
    submit.click()
    await waitForCondition(() => pageStatus().includes('已批量开通 finance 插件使用'))
    expect(namespaceBulkPosts()).toEqual([{ userIds: ['user-2'], enabled: true }])
    expect(pageStatus()).toContain('已批量开通 finance 插件使用')
  })

  it('does not claim bulk plugin admission succeeded before the enabled readback matches', async () => {
    const state = createApiState()
    const base = createApiImplementation(callLog, state)
    apiFetchMock.mockImplementation(async (input: unknown, init?: RequestInit) => {
      const url = new URL(String(input), 'http://localhost')
      const method = (init?.method || 'GET').toUpperCase()
      if (method === 'POST' && url.pathname === '/api/admin/users/namespaces/finance/admission/bulk') {
        return createJsonResponse({
          ok: true,
          data: { namespace: 'finance', userIds: ['user-2'], enabled: true, updatedCount: 1 },
        })
      }
      return base(input, init)
    })
    await mountMembers()
    await openListedUser(container!, 'Bravo')
    await openFinanceAdmissionConfirm()
    ;(container!.querySelector('[data-testid="bulk-confirm-submit"]') as HTMLButtonElement).click()
    await waitForCondition(() => pageStatus().includes('插件使用回读未显示「finance」已对所选用户开通，本次未记为成功。'))
    expect(namespaceBulkPosts()).toEqual([{ userIds: ['user-2'], enabled: true }])
    expect(pageStatus()).not.toContain('已批量开通')
    expect(container!.textContent).not.toContain('插件使用已开通')
  })

  function installDeferredBulkDetailAccess(): { waiting: () => boolean; release: () => void } {
    const state = createApiState()
    const base = createApiImplementation(callLog, state)
    let bulkPosted = false
    let heldBulkAccess = false
    let bulkAccessWaiting = false
    let releaseBulkAccess: () => void = () => {}
    const bulkAccessHold = new Promise<void>((resolve) => {
      releaseBulkAccess = resolve
    })
    apiFetchMock.mockImplementation(async (input: unknown, init?: RequestInit) => {
      const url = new URL(String(input), 'http://localhost')
      const method = (init?.method || 'GET').toUpperCase()
      if (method === 'POST' && url.pathname === '/api/admin/users/namespaces/finance/admission/bulk') {
        bulkPosted = true
      }
      if (method === 'GET' && url.pathname === '/api/admin/users/user-1/access' && bulkPosted && !heldBulkAccess) {
        heldBulkAccess = true
        bulkAccessWaiting = true
        await bulkAccessHold
        const response = await base(input, init)
        const payload = await response.json() as { data: { user: { name: string }; permissions: string[] } }
        payload.data.user.name = 'Stale Alpha'
        payload.data.permissions = ['stale-bulk-access']
        return createJsonResponse(payload)
      }
      if (method === 'GET' && url.pathname === '/api/admin/users/user-1/access' && heldBulkAccess) {
        const response = await base(input, init)
        const payload = await response.json() as { data: { user: { name: string }; permissions: string[] } }
        payload.data.user.name = 'Alpha Again'
        payload.data.permissions = ['alpha-reselected']
        return createJsonResponse(payload)
      }
      if (method === 'GET' && url.pathname === '/api/admin/users/user-2/access') {
        const response = await base(input, init)
        const payload = await response.json() as { data: { permissions: string[] } }
        payload.data.permissions = ['bravo-live-access']
        return createJsonResponse(payload)
      }
      return base(input, init)
    })
    return {
      waiting: () => bulkAccessWaiting,
      release: () => releaseBulkAccess(),
    }
  }

  it('leaves the current detail untouched when bulk access readback returns after A switches to B', async () => {
    const deferred = installDeferredBulkDetailAccess()
    try {
      await mountMembers()
      await openListedUser(container!, 'Alpha')
      await openFinanceAdmissionConfirm('Alpha')
      ;(container!.querySelector('[data-testid="bulk-confirm-submit"]') as HTMLButtonElement).click()
      await waitForCondition(() => deferred.waiting())
      expect(namespaceBulkPosts()).toEqual([{ userIds: ['user-1'], enabled: true }])
      expect(apiFetchMock.mock.calls.some((args) => String(args[0]) === '/api/admin/users/user-1/member-admission')).toBe(true)
      expect(pageStatus()).not.toContain('已批量开通')
      await openListedUser(container!, 'Bravo')
      await waitForCondition(() => container!.textContent?.includes('bravo-live-access') === true)
      deferred.release()
      await waitForCondition(() => pageStatus().includes('已批量开通 finance 插件使用'))
      expect(container!.querySelector('[data-testid="selected-user-heading"]')?.textContent).toContain('Bravo')
      expect(container!.querySelector('[data-testid="user-access-unread"]')).toBeNull()
      expect(container!.textContent).toContain('bravo-live-access')
      expect(container!.textContent).not.toContain('stale-bulk-access')
      expect(container!.textContent).not.toContain('Stale Alpha')
      expect(pageStatus()).not.toContain('生效权限回读与当前用户不一致')
      const namespaceCards = Array.from(container!.querySelectorAll('.user-admin__role-card--namespace')).map((card) => card.textContent || '')
      expect(namespaceCards.some((text) => text.includes('finance'))).toBe(false)
      expect(namespaceCards.some((text) => text.includes('crm') && text.includes('插件使用未开通'))).toBe(true)
    } finally {
      deferred.release()
    }
  })

  it('does not apply a stale bulk access readback when the detail returns from B to A', async () => {
    const deferred = installDeferredBulkDetailAccess()
    try {
      await mountMembers()
      await openListedUser(container!, 'Alpha')
      await openFinanceAdmissionConfirm('Alpha')
      ;(container!.querySelector('[data-testid="bulk-confirm-submit"]') as HTMLButtonElement).click()
      await waitForCondition(() => deferred.waiting())
      expect(pageStatus()).not.toContain('已批量开通')
      await openListedUser(container!, 'Bravo')
      await waitForCondition(() => container!.textContent?.includes('bravo-live-access') === true)
      await openListedUser(container!, 'Alpha')
      await waitForCondition(() => container!.textContent?.includes('alpha-reselected') === true)
      expect(container!.querySelector('[data-testid="selected-user-heading"]')?.textContent).toContain('Alpha Again')
      deferred.release()
      await waitForCondition(() => pageStatus().includes('已批量开通 finance 插件使用'))
      expect(container!.querySelector('[data-testid="selected-user-heading"]')?.textContent).toContain('Alpha Again')
      expect(container!.querySelector('[data-testid="user-access-unread"]')).toBeNull()
      expect(container!.textContent).toContain('alpha-reselected')
      expect(container!.textContent).not.toContain('stale-bulk-access')
      expect(container!.textContent).not.toContain('Stale Alpha')
      expect(pageStatus()).not.toContain('生效权限回读与当前用户不一致')
      expect(namespaceBulkPosts()).toEqual([{ userIds: ['user-1'], enabled: true }])
    } finally {
      deferred.release()
    }
  })

  it('does not claim bulk plugin admission succeeded when the access readback is for another user', async () => {
    const base = createApiImplementation(callLog)
    let bulkPosted = false
    apiFetchMock.mockImplementation(async (input: unknown, init?: RequestInit) => {
      const url = new URL(String(input), 'http://localhost')
      const method = (init?.method || 'GET').toUpperCase()
      if (method === 'POST' && url.pathname === '/api/admin/users/namespaces/finance/admission/bulk') {
        bulkPosted = true
      }
      const response = await base(input, init)
      if (bulkPosted && url.pathname === '/api/admin/users/user-2/access') {
        const payload = await response.json() as { data: { user: { id: string } } }
        payload.data.user.id = 'user-9'
        return createJsonResponse(payload)
      }
      return response
    })
    await mountMembers()
    await openListedUser(container!, 'Bravo')
    await openFinanceAdmissionConfirm()
    ;(container!.querySelector('[data-testid="bulk-confirm-submit"]') as HTMLButtonElement).click()
    await waitForCondition(() => pageStatus().includes('生效权限回读与当前用户不一致，本次插件使用未记为成功。'))
    expect(namespaceBulkPosts()).toEqual([{ userIds: ['user-2'], enabled: true }])
    expect(pageStatus()).not.toContain('已批量开通')
  })
})

describe('UserManagementView authorization handlers', () => {
  let app: App<Element> | null = null
  let container: HTMLDivElement | null = null

  beforeEach(() => {
    clearAuthorizationRecovery()
    authState.adminId = 'admin-actor'
  })

  afterEach(() => {
    clearAuthorizationRecovery()
    app?.unmount()
    container?.remove()
    app = null
    container = null
    window.history.replaceState({}, '', '/')
    apiFetchMock.mockReset()
  })

  function adminSideResponse(pathname: string) {
    if (pathname.endsWith('/sessions')) return createJsonResponse({ ok: true, data: { items: [] } })
    if (pathname.endsWith('/dingtalk-access')) {
      return createJsonResponse({
        ok: true,
        data: {
          provider: 'dingtalk',
          requireGrant: false,
          grant: { exists: false, enabled: false, grantedBy: null, createdAt: null, updatedAt: null },
          identity: { exists: false, corpId: null, unionId: null, openId: null, hasUnionId: false, hasOpenId: false, lastLoginAt: null, createdAt: null, updatedAt: null },
        },
      })
    }
    if (pathname.endsWith('/member-admission')) {
      return createJsonResponse({
        ok: true,
        data: {
          userId: pathname.split('/')[4] || '',
          accountEnabled: true,
          platformAdminEnabled: false,
          attendanceAdminEnabled: false,
          businessRoleIds: [],
          directoryMemberships: [],
          dingtalk: { grant: { enabled: false } },
          namespaceAdmissions: [],
        },
      })
    }
    return null
  }

  function postCalls(): Array<{ url: string; body: Record<string, unknown> }> {
    return apiFetchMock.mock.calls
      .filter((args) => ((args[1] as RequestInit | undefined)?.method || 'GET').toUpperCase() === 'POST')
      .map((args) => ({
        url: String(args[0]),
        body: JSON.parse(String((args[1] as RequestInit).body || '{}')) as Record<string, unknown>,
      }))
  }

  function install(handlers: {
    capability?: boolean
    users?: Array<Record<string, unknown>>
    presets?: Array<Record<string, unknown>>
    roleItems?: Array<Record<string, unknown>>
    roleWrite?: { status: number; error?: Record<string, unknown> }
  } = {}): void {
    const users = handlers.users ?? [
      { id: 'user-1', email: 'alpha@example.com', name: 'Alpha', role: 'user', is_active: true, is_admin: false },
      { id: 'user-2', email: 'bravo@example.com', name: 'Bravo', role: 'user', is_active: true, is_admin: false },
    ]
    apiFetchMock.mockImplementation(async (input: unknown, init?: RequestInit) => {
      const url = new URL(String(input), 'http://localhost')
      const method = (init?.method || 'GET').toUpperCase()
      const body = typeof init?.body === 'string' ? JSON.parse(init.body) as Record<string, unknown> : {}
      if (url.pathname === '/api/admin/roles') {
        return createJsonResponse({
          ok: true,
          data: {
            items: handlers.roleItems ?? [
              {
                id: 'crm_admin',
                name: 'CRM 管理员',
                memberCount: 1,
                permissions: ['crm:read'],
                updatedAt: '2026-11-01T00:00:00.000Z',
                admissionNamespaces: ['stock-prep'],
              },
              {
                id: 'admin',
                name: '平台管理员',
                memberCount: 1,
                permissions: [],
                updatedAt: '2026-11-01T00:00:00.000Z',
                admissionNamespaces: [],
              },
            ],
          },
        })
      }
      if (url.pathname === '/api/admin/access-presets') {
        return createJsonResponse({
          ok: true,
          data: { items: handlers.presets ?? [] },
          capabilities: handlers.capability === false ? { explicitNamespaceAdmission: false } : { explicitNamespaceAdmission: true },
        })
      }
      if (url.pathname === '/api/admin/users' && method === 'GET') {
        const query = url.searchParams.get('q')
        const items = query ? users.filter((user) => String(user.name || '').includes(query)) : users
        return createJsonResponse({ ok: true, data: { items, total: items.length } })
      }
      if (url.pathname === '/api/admin/users' && method === 'POST') {
        return createJsonResponse({
          ok: true,
          data: {
            user: { id: 'user-created', name: String(body.name || '新用户'), role: 'user', is_active: true, is_admin: false },
            roles: [],
            permissions: [],
            isAdmin: false,
          },
        })
      }
      const accessMatch = url.pathname.match(/^\/api\/admin\/users\/([^/]+)\/access$/)
      if (accessMatch) {
        const userId = decodeURIComponent(accessMatch[1])
        const user = users.find((item) => item.id === userId) || { id: userId, name: userId, role: 'user', is_active: true, is_admin: false }
        return createJsonResponse({
          ok: true,
          data: {
            user,
            roles: userId === 'user-1' ? ['crm_admin', 'attendance_employee', 'approval_viewer', 'legacy_role'] : [],
            roleAssignments: [
              { roleId: 'crm_admin', source: 'manual' },
              { roleId: 'attendance_employee', source: 'creation' },
              { roleId: 'approval_viewer', source: 'unknown' },
              { roleId: 'unlisted_role', source: 'manual' },
            ],
            permissions: userId === 'user-1' ? ['crm:read'] : [],
            isAdmin: false,
          },
        })
      }
      if (url.pathname === '/api/admin/authorization-operations/preview' && method === 'POST') {
        return authorizationPreviewResponse(init)
      }
      if (url.pathname === '/api/admin/authorization-operations' && method === 'POST') {
        if (handlers.roleWrite) {
          return createJsonResponse({ ok: false, error: handlers.roleWrite.error || { message: 'conflict' } }, handlers.roleWrite.status)
        }
        return authorizationCommitResponse(init)
      }
      const roleMatch = url.pathname.match(/^\/api\/admin\/users\/([^/]+)\/roles\/(assign|unassign)$/)
      if (roleMatch && method === 'POST') {
        if (handlers.roleWrite) {
          return createJsonResponse({ ok: false, error: handlers.roleWrite.error || { message: 'conflict' } }, handlers.roleWrite.status)
        }
        const userId = decodeURIComponent(roleMatch[1])
        const roleId = String(body.roleId || '')
        return createJsonResponse({
          ok: true,
          data: {
            user: { id: userId, name: userId === 'user-1' ? 'Alpha' : 'Bravo' },
            roles: roleMatch[2] === 'assign' ? ['crm_admin', roleId] : [],
            permissions: [],
            isAdmin: false,
            changedRoleId: roleId,
            roleHeld: roleMatch[2] === 'assign',
            membershipChanged: true,
          },
        })
      }
      const side = adminSideResponse(url.pathname)
      if (side) return side
      if (method === 'GET') return createJsonResponse({ ok: true, data: { items: [] } })
      return createJsonResponse({ ok: false, error: { message: 'unexpected' } }, 500)
    })
  }

  async function mount(): Promise<HTMLDivElement> {
    container = document.createElement('div')
    document.body.appendChild(container)
    app = createApp(UserManagementView)
    registerRouterLink(app, true)
    app.mount(container)
    await flushUi(20)
    return container
  }

  it('does not select the first user, keeps an explicit selection when the deep link is removed, and skips a missing deep link', async () => {
    install()
    const root = await mount()
    await waitForCondition(() => root.textContent?.includes('Alpha') ?? false)
    expect(root.querySelector('[data-testid="selected-user-heading"]')).toBeNull()
    expect(apiFetchMock.mock.calls.some((args) => /\/api\/admin\/users\/[^/]+\/access(?:\?|$)/.test(String(args[0])))).toBe(false)

    await openListedUser(root, 'Alpha')
    expect(root.querySelector('[data-testid="effective-access-title"]')?.textContent).toBe('生效权限')
    expect(root.querySelector('[data-testid="effective-access-note"]')?.textContent).toContain('服务端控制')
    const assigned = Array.from(root.querySelectorAll('[data-testid="assigned-role"]'), node => node.textContent?.trim())
    expect(assigned).toEqual([
      expect.stringContaining('手动分配'),
      expect.stringContaining('创建时联动'),
      expect.stringContaining('来源未记录'),
      expect.stringContaining('来源未记录'),
    ])
    expect(root.querySelector('[data-testid="member-authorization-outline"]')?.textContent).toContain('不是最终业务访问结论')

    window.history.replaceState({}, '', '/admin/users')
    await flushUi(8)
    expect(root.querySelector('[data-testid="selected-user-heading"]')?.textContent).toContain('Alpha')

    app?.unmount()
    container?.remove()
    apiFetchMock.mockReset()
    window.history.replaceState({}, '', '/admin/users?userId=missing-user')
    install()
    const missing = await mount()
    await waitForCondition(() => missing.textContent?.includes('Alpha') ?? false)
    expect(missing.querySelector('[data-testid="selected-user-heading"]')).toBeNull()
    expect(apiFetchMock.mock.calls.some((args) => /\/api\/admin\/users\/[^/]+\/access(?:\?|$)/.test(String(args[0])))).toBe(false)
  })

  it('sends no create request before confirm, defaults admission to an empty list, and opts in only checked namespaces', async () => {
    install({
      presets: [{
        id: 'preset-stock',
        name: '备料预设',
        description: '给备料同事',
        productMode: 'platform',
        role: 'user',
        roleId: 'missing-role',
        permissions: ['crm:read'],
        admissionNamespaces: ['stock-prep'],
        homePath: '/stock',
        welcomeTitle: '欢迎',
        checklist: [],
      }],
    })
    const root = await mount()
    const nameInput = Array.from(root.querySelectorAll<HTMLInputElement>('.user-admin__panel--create input')).find((input) => input.placeholder === '请输入姓名')
    if (!nameInput) throw new Error('name input missing')
    nameInput.value = '林岚'
    nameInput.dispatchEvent(new Event('input', { bubbles: true }))
    const preset = Array.from(root.querySelectorAll('select')).find((select) => select.innerHTML.includes('备料预设'))
    if (!(preset instanceof HTMLSelectElement)) throw new Error('preset select missing')
    preset.value = 'preset-stock'
    preset.dispatchEvent(new Event('change', { bubbles: true }))
    await flushUi()
    expect(root.querySelector('[data-testid="preset-direct-permissions"]')?.textContent).toContain('crm:read')
    expect(root.querySelector('[data-testid="preset-inherited-permissions"]')?.textContent).toContain('不能把预设自带的权限说成角色继承')
    const namespaceBox = Array.from(root.querySelectorAll('[data-testid="create-admission-namespaces"] input')).find((input) => input.parentElement?.textContent?.includes('stock-prep'))
    expect(namespaceBox).toBeTruthy()
    expect(root.querySelector('[data-testid="create-admission-namespaces"]')?.textContent).not.toContain('crm:read')
    expect((namespaceBox as HTMLInputElement).checked).toBe(false)

    findButtonByText(root, '确认创建').click()
    await waitForCondition(() => Boolean(root.querySelector('[data-testid="admin-authorization-dialog"]')))
    expect(postCalls()).toEqual([])
    expect(root.querySelector('[data-testid="admin-authorization-dialog"]')?.textContent).not.toContain('admissionNamespaces')
    expect(root.querySelector('[data-testid="admin-authorization-dialog"]')?.textContent).not.toContain('前缀')
    ;(root.querySelector('[data-testid="admin-authorization-cancel"]') as HTMLButtonElement).click()
    await flushUi()
    expect(postCalls()).toEqual([])

    ;(namespaceBox as HTMLInputElement).checked = true
    namespaceBox?.dispatchEvent(new Event('change', { bubbles: true }))
    await flushUi()
    findButtonByText(root, '确认创建').click()
    await confirmAdminAuthorization(root)
    await waitForCondition(() => postCalls().some((call) => call.url === '/api/admin/users'))
    const created = postCalls().find((call) => call.url === '/api/admin/users')
    expect(created?.body.admissionNamespaces).toEqual(['stock-prep'])
    expect(created?.body.roleId).toBe('missing-role')
  })

  it('says that a stock preparation account needs an organisation, before it is created without one', async () => {
    const preset = (id: string, roleId: string) => ({
      id, name: id, description: '', productMode: 'platform', role: 'user', roleId, permissions: [],
      admissionNamespaces: [], homePath: '/', welcomeTitle: '', checklist: [],
    })
    install({ presets: [preset('预设甲', 'stock-prep_puller'), preset('预设乙', 'approvals_operator')] })
    const answer = apiFetchMock.getMockImplementation()!
    for (const orgs of [['org-alpha'], [], null]) {
      apiFetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
        if (url.startsWith('/api/attendance/groups')) {
          return createJsonResponse({ ok: true, data: { items: [{ id: '11111111-1111-4111-8111-111111111111', name: '总装一组', code: 'A', orgId: 'org-alpha' }, { id: '22222222-2222-4222-8222-222222222222', name: '总装二组', code: 'B' }] } })
        }
        if (url !== '/api/auth/session-orgs') return answer(url, init)
        return orgs ? createJsonResponse({ success: true, data: { orgs, currentOrgId: null } }) : createJsonResponse({}, 503)
      })
      const root = await mount()
      const choose = async (option: string, value = option) => {
        const select = Array.from(root.querySelectorAll('select')).find((entry) => entry.innerHTML.includes(option))!
        select.value = value
        select.dispatchEvent(new Event('change', { bubbles: true }))
        await flushUi()
        return root.querySelector('[data-create-user-org-hint]')?.textContent?.includes('打不开任何备料项目')
      }
      const hint = () => root.querySelector('[data-create-user-org-hint]')?.textContent ?? ''
      expect(await choose('预设乙'), `${orgs}`).toBe(false)
      expect(await choose('预设甲'), `${orgs}`).toBe(true)
      if (orgs?.length) {
        expect(hint()).toContain('不写入组织归属')
        expect(await choose('总装一组', '11111111-1111-4111-8111-111111111111'), 'the group brings its organisation').toBe(false)
        expect(hint(), 'so it does write one').not.toContain('不写入组织归属')
        expect(hint()).toContain('按考勤组或默认班次所属的组织')
        expect(await choose('总装二组', '22222222-2222-4222-8222-222222222222'), 'also when the list does not say which organisation').toBe(false)
        expect(await choose('总装一组', '')).toBe(true)
        expect(await choose('org-alpha')).toBe(false)
      }
      app?.unmount()
      container?.remove()
    }
  })

  function attendanceEmployeePreset(admissionNamespaces: string[], permissions = ['attendance:read', 'attendance:write']) {
    return {
      id: 'attendance-employee',
      name: '考勤员工',
      description: '适用于日常打卡与补卡申请。',
      productMode: 'attendance',
      role: 'user',
      roleId: 'attendance_employee',
      permissions,
      admissionNamespaces,
      homePath: '/attendance',
      welcomeTitle: '欢迎',
      checklist: [],
    }
  }

  async function chooseCreatePreset(root: HTMLElement, label: string, presetId: string): Promise<void> {
    const nameInput = Array.from(root.querySelectorAll<HTMLInputElement>('.user-admin__panel--create input')).find((input) => input.placeholder === '请输入姓名')
    if (!nameInput) throw new Error('name input missing')
    nameInput.value = '林岚'
    nameInput.dispatchEvent(new Event('input', { bubbles: true }))
    const preset = Array.from(root.querySelectorAll('select')).find((select) => select.innerHTML.includes(label))
    if (!(preset instanceof HTMLSelectElement)) throw new Error('preset select missing')
    preset.value = presetId
    preset.dispatchEvent(new Event('change', { bubbles: true }))
    await flushUi()
  }

  it('shows 考勤 as a checkable plugin for the attendance employee preset when the catalog list is empty', async () => {
    install({
      presets: [attendanceEmployeePreset([])],
      roleItems: [{
        id: 'attendance_employee',
        name: 'Attendance Employee',
        memberCount: 0,
        permissions: ['attendance:read', 'attendance:write'],
        updatedAt: '2026-11-01T00:00:00.000Z',
        admissionNamespaces: [],
      }],
    })
    const root = await mount()
    await chooseCreatePreset(root, '考勤员工', 'attendance-employee')
    const offer = root.querySelector('[data-testid="create-admission-namespaces"]')
    expect(offer?.textContent).toContain('考勤')
    expect(offer?.textContent).toContain('可查看本人考勤、上下班打卡和申请补卡。')
    expect(offer?.textContent).not.toContain('当前没有可开通的插件')
    const box = Array.from(offer?.querySelectorAll('input') ?? []).find((input) => input.parentElement?.textContent?.includes('考勤'))
    if (!(box instanceof HTMLInputElement)) throw new Error('attendance checkbox missing')
    expect(box.checked).toBe(true)
    findButtonByText(root, '确认创建').click()
    await confirmAdminAuthorization(root)
    await waitForCondition(() => postCalls().some((call) => call.url === '/api/admin/users'))
    expect(postCalls().find((call) => call.url === '/api/admin/users')?.body.admissionNamespaces).toEqual(['attendance'])
  })

  function installEmployeeAttendance(): void {
    install({
      presets: [attendanceEmployeePreset(['attendance'])],
      roleItems: [{ id: 'attendance_employee', name: '员工', permissions: ['attendance:read', 'attendance:write'], admissionNamespaces: ['attendance'] }],
    })
  }

  it.each([true, false])('applies only the chosen self-service permissions to a plain invite (enabled=%s)', async enabled => {
    installEmployeeAttendance()
    const root = await mount()
    findButtonByText(root, '邀请用户').click()
    await flushUi()
    await chooseCreatePreset(root, '考勤员工', '')
    const selector = '[data-testid="create-admission-namespaces"] input'
    const box = root.querySelector<HTMLInputElement>(selector)!
    expect(box.checked).toBe(true)
    if (!enabled) { box.click(); await flushUi() }
    const submit = findButtonByText(root, '生成邀请')
    submit.click()
    await flushUi()
    expect(root.textContent).toContain('邀请用户需要有效的邮箱地址')
    expect(root.querySelector('[data-testid="admin-authorization-dialog"]')).toBeNull()
    expect(postCalls()).toEqual([])
    const email = root.querySelector<HTMLInputElement>('.user-admin__panel--create input[type="email"][required]')!
    email.value = 'invite@example.test'
    email.dispatchEvent(new Event('input', { bubbles: true }))
    await flushUi()
    submit.click()
    await waitForCondition(() => Boolean(root.querySelector('[data-testid="admin-authorization-dialog"]')))
    expect(root.querySelector('[data-testid="admin-authorization-dialog"]')?.textContent).toContain(
      enabled ? 'attendance' : '不会开通插件使用',
    )
    await confirmAdminAuthorization(root)
    await waitForCondition(() => postCalls().some(call => call.url === '/api/admin/users'))
    const body = postCalls().find(call => call.url === '/api/admin/users')!.body
    expect(body.onboardingMode).toBe('invite')
    expect(body.email).toBe('invite@example.test')
    expect(body.admissionNamespaces).toEqual(enabled ? ['attendance'] : [])
    expect(body.presetId).toBe(enabled ? 'attendance-employee' : undefined)
    expect(body.roleId).toBe(enabled ? 'attendance_employee' : undefined)
    await waitForCondition(() => root.querySelector('[data-testid="created-attendance-result"]')?.textContent?.includes('员工考勤未开通') === true)
    // The common fixture returns a successful account creation and no active namespace.
    expect(root.querySelector('[data-testid="created-attendance-result"]')?.textContent).toContain('员工考勤未开通')
    expect(root.querySelector<HTMLInputElement>(selector)?.checked).toBe(true)
    const panel = root.querySelector<HTMLElement>('.user-admin__panel--create')!
    const warning = '账号已创建，但未取得可用的邀请链接。请保留登录说明并检查邀请记录。'
    await waitForCondition(() => panel.textContent?.includes(warning) === true)
    findButtonByText(panel, '批量导入').click()
    await flushUi()
    expect(panel.textContent).toContain(warning)
    expect(postCalls()).toHaveLength(1)
  })

  it.each([true, false])('restores the saved attendance choice from a template before confirming creation (enabled=%s)', async enabled => {
    installEmployeeAttendance()
    const root = await mount()
    findButtonByText(root, '创建用户').click()
    await flushUi()
    const key = 'metasheet:user-onboarding:' + JSON.stringify(['admin-actor', ''])
    onTestFinished(() => localStorage.removeItem(key))
    const box = root.querySelector<HTMLInputElement>('[data-testid="create-admission-namespaces"] input')!
    expect(box.checked).toBe(true)
    if (!enabled) box.click()
    const template = root.querySelector<HTMLDetailsElement>('details.templates')!
    template.open = true
    template.dispatchEvent(new Event('toggle'))
    const input = template.querySelector('input')!
    input.value = '员工配置'
    input.dispatchEvent(new Event('input', { bubbles: true }))
    await flushUi()
    findButtonByText(template, '保存新模板').click()
    await flushUi()
    expect(JSON.parse(localStorage.getItem(key)!)[0].settings.admissionNamespaces).toEqual(enabled ? ['attendance'] : [])
    box.click()
    await flushUi()
    expect(box.checked).toBe(!enabled)
    findButtonByText(template, '套用模板').click()
    await flushUi()
    expect(template.textContent).toContain('已套用模板')
    expect(box.checked).toBe(enabled)
    findButtonByText(root, '确认创建').click()
    await flushUi()
    expect(postCalls()).toEqual([])
    await confirmAdminAuthorization(root)
    await waitForCondition(() => postCalls().some(call => call.url === '/api/admin/users'))
    const body = postCalls().find(call => call.url === '/api/admin/users')!.body
    expect(body.onboardingMode).toBe('create')
    expect(body.admissionNamespaces).toEqual(enabled ? ['attendance'] : [])
    expect(body.presetId).toBe(enabled ? 'attendance-employee' : undefined)
    expect(body.roleId).toBe(enabled ? 'attendance_employee' : undefined)
  })

  it('keeps employee attendance unavailable when this administrator cannot read the attendance setup', async () => {
    install({
      presets: [attendanceEmployeePreset(['attendance'])],
      roleItems: [{ id: 'attendance_employee', name: '员工', permissions: ['attendance:read', 'attendance:write'], admissionNamespaces: ['attendance'] }],
    })
    const original = apiFetchMock.getMockImplementation()!
    apiFetchMock.mockImplementation(async (input, init) => {
      if (String(input).startsWith('/api/attendance/groups?')) return createJsonResponse({ ok: false }, 403)
      return original(input, init)
    })
    const root = await mount()
    const input = root.querySelector<HTMLInputElement>('[data-testid="create-admission-namespaces"] input')!
    expect(input.disabled).toBe(true)
    expect(input.checked).toBe(false)
    expect(root.textContent).toContain('暂不能在本次邀请中开通员工考勤')
  })

  it('does not preselect a broadened employee role for an ordinary invitation', async () => {
    install({
      presets: [attendanceEmployeePreset(['attendance'])],
      roleItems: [{ id: 'attendance_employee', name: '员工', permissions: ['attendance:read', 'attendance:write', 'attendance:approve'], admissionNamespaces: ['attendance'] }],
    })
    const root = await mount()
    expect(root.querySelector('[data-testid="create-admission-namespaces"] input')).toBeNull()
  })

  it('keeps the reported attendance plugin visible and does not invent extra namespaces', async () => {
    install({
      presets: [attendanceEmployeePreset(['attendance'])],
      roleItems: [{
        id: 'attendance_employee',
        name: 'Attendance Employee',
        memberCount: 0,
        permissions: ['attendance:read', 'attendance:write'],
        updatedAt: '2026-11-01T00:00:00.000Z',
        admissionNamespaces: ['attendance'],
      }],
    })
    const root = await mount()
    await chooseCreatePreset(root, '考勤员工', 'attendance-employee')
    const offer = root.querySelector('[data-testid="create-admission-namespaces"]')
    expect(offer?.textContent).toContain('考勤')
    expect(offer?.textContent).not.toContain('目录没有列出插件范围')
    expect(offer?.querySelectorAll('input')).toHaveLength(1)
  })

  it('explains where to fix attendance when the preset cannot offer the plugin', async () => {
    install({
      presets: [attendanceEmployeePreset([], ['multitable:read'])],
      roleItems: [{
        id: 'attendance_employee',
        name: 'Attendance Employee',
        memberCount: 0,
        permissions: ['multitable:read'],
        updatedAt: '2026-11-01T00:00:00.000Z',
        admissionNamespaces: [],
      }],
    })
    const root = await mount()
    await chooseCreatePreset(root, '考勤员工', 'attendance-employee')
    const blocked = root.querySelector('[data-testid="attendance-plugin-offer-blocked"]')
    expect(blocked?.textContent).toContain('没有可勾选的考勤插件')
    expect(blocked?.textContent).toContain('考勤读取和考勤写入')
    expect(blocked?.querySelector('a')?.getAttribute('href')).toBe('/admin/roles')
    expect(root.querySelector('[data-testid="create-admission-namespaces"]')?.textContent).not.toContain('当前没有可开通的插件')
    expect(root.querySelector('[data-testid="create-admission-namespaces"] input')).toBeNull()
  })

  function attendanceEnableImpact() {
    const permission = (code: string, effective: boolean) => ({
      code,
      sources: [
        { kind: 'direct', id: null },
        { kind: 'legacy', id: null },
        { kind: 'role', id: 'attendance_employee' },
      ],
      effective,
    })
    return {
      sourceChanges: [],
      admissionChanges: [{ namespace: 'attendance', before: false, after: true, cause: 'explicit' }],
      scopeCleanup: [],
      effectiveBefore: [permission('attendance:read', false), permission('attendance:write', false)],
      effectiveAfter: [permission('attendance:read', true), permission('attendance:write', true)],
      retainedOtherGrants: [],
      warnings: [],
    }
  }

  it('previews and confirms attendance for one employee without changing another member', async () => {
    const admissions: Record<string, Array<{ namespace: string; enabled: boolean; effective: boolean; hasRole: boolean; updatedAt: string | null }>> = {
      'user-1': [{ namespace: 'attendance', enabled: false, effective: false, hasRole: true, updatedAt: null }],
      'user-2': [{ namespace: 'attendance', enabled: false, effective: false, hasRole: true, updatedAt: null }],
    }
    apiFetchMock.mockImplementation(async (input: unknown, init?: RequestInit) => {
      const url = new URL(String(input), 'http://localhost')
      const method = (init?.method || 'GET').toUpperCase()
      const body = typeof init?.body === 'string' ? JSON.parse(init.body) as Record<string, unknown> : {}
      if (url.pathname === '/api/admin/roles') {
        return createJsonResponse({
          ok: true,
          data: {
            items: [{
              id: 'attendance_employee',
              name: 'Attendance Employee',
              memberCount: 1,
              permissions: ['attendance:read', 'attendance:write'],
              updatedAt: '2026-11-01T00:00:00.000Z',
              admissionNamespaces: ['attendance'],
            }],
          },
        })
      }
      if (url.pathname === '/api/admin/access-presets') {
        return createJsonResponse({ ok: true, data: { items: [] }, capabilities: { explicitNamespaceAdmission: true } })
      }
      if (url.pathname === '/api/admin/users' && method === 'GET') {
        return createJsonResponse({
          ok: true,
          data: {
            items: [
              { id: 'user-1', email: 'alpha@example.com', name: 'Alpha', role: 'user', is_active: true, is_admin: false },
              { id: 'user-2', email: 'bravo@example.com', name: 'Bravo', role: 'user', is_active: true, is_admin: false },
            ],
            total: 2,
          },
        })
      }
      const accessMatch = url.pathname.match(/^\/api\/admin\/users\/([^/]+)\/access$/)
      if (accessMatch) {
        const userId = decodeURIComponent(accessMatch[1] ?? '')
        return createJsonResponse({
          ok: true,
          data: {
            user: { id: userId, name: userId === 'user-1' ? 'Alpha' : 'Bravo', role: 'user', is_active: true, is_admin: false },
            roles: ['attendance_employee'],
            permissions: ['attendance:read', 'attendance:write'],
            isAdmin: false,
          },
        })
      }
      const admissionMatch = url.pathname.match(/^\/api\/admin\/users\/([^/]+)\/member-admission$/)
      if (admissionMatch) {
        const userId = decodeURIComponent(admissionMatch[1] ?? '')
        return createJsonResponse({
          ok: true,
          data: {
            userId,
            accountEnabled: true,
            platformAdminEnabled: false,
            attendanceAdminEnabled: false,
            businessRoleIds: [],
            directoryMemberships: [],
            dingtalk: { grant: { enabled: false } },
            namespaceAdmissions: admissions[userId] ?? [],
          },
        })
      }
      if (url.pathname === '/api/admin/authorization-operations/preview' && method === 'POST') {
        return createJsonResponse({ expectedVersion: 'opaque-v1:' + 'a'.repeat(64), impact: attendanceEnableImpact() })
      }
      if (url.pathname === '/api/admin/authorization-operations' && method === 'POST') {
        const targetUserId = typeof body.targetUserId === 'string' ? body.targetUserId : ''
        const rows = admissions[targetUserId]
        const change = Array.isArray(body.admissionChanges) ? body.admissionChanges[0] as { namespace?: string; enabled?: boolean } : undefined
        const row = rows?.find((item) => item.namespace === change?.namespace)
        if (row && change) {
          row.enabled = change.enabled === true
          row.effective = row.enabled && row.hasRole
        }
        return createJsonResponse({
          status: 'committed',
          clientOperationId: body.clientOperationId,
          receipt: {
            targetUserId,
            action: body.action,
            impact: attendanceEnableImpact(),
            resultVersion: 'opaque-v1:' + 'b'.repeat(64),
          },
        })
      }
      if (url.pathname.endsWith('/dingtalk-access')) {
        return createJsonResponse({
          ok: true,
          data: {
            provider: 'dingtalk',
            requireGrant: false,
            grant: { exists: false, enabled: false, grantedBy: null, createdAt: null, updatedAt: null },
            identity: { exists: false, corpId: null, unionId: null, openId: null, hasUnionId: false, hasOpenId: false, lastLoginAt: null, createdAt: null, updatedAt: null },
          },
        })
      }
      if (method === 'GET') return createJsonResponse({ ok: true, data: { items: [] } })
      return createJsonResponse({ ok: false, error: { message: 'unexpected' } }, 500)
    })
    const root = await mount()
    await openListedUser(root, 'Alpha')
    const card = root.querySelector('.user-admin__role-card--namespace')
    expect(card?.textContent).toContain('考勤')
    expect(card?.textContent).toContain('已分配角色')
    expect(card?.textContent).toContain('插件使用未开通')
    expect(card?.textContent).toContain('当前不可用')
    findButtonByText(card as HTMLElement, '开通插件使用').click()
    await confirmAdminAuthorization(root)
    await waitForCondition(() => root.textContent?.includes('已开通 attendance 插件使用') ?? false)
    expect(root.textContent).toContain('当前实际可用')
    const commits = postCalls().filter((call) => call.url === '/api/admin/authorization-operations')
    expect(commits).toHaveLength(1)
    expect(commits[0]?.body.targetUserId).toBe('user-1')
    expect(commits[0]?.body.admissionChanges).toEqual([{ namespace: 'attendance', enabled: true }])
    expect(admissions['user-2']?.[0]?.enabled).toBe(false)
    expect(admissions['user-2']?.[0]?.effective).toBe(false)
  })

  it('shows the preview failure code and does not submit attendance enablement', async () => {
    apiFetchMock.mockImplementation(async (input: unknown, init?: RequestInit) => {
      const url = new URL(String(input), 'http://localhost')
      const method = (init?.method || 'GET').toUpperCase()
      if (url.pathname === '/api/admin/roles') {
        return createJsonResponse({
          ok: true,
          data: {
            items: [{
              id: 'attendance_employee',
              name: 'Attendance Employee',
              memberCount: 1,
              permissions: ['attendance:read', 'attendance:write'],
              updatedAt: '2026-11-01T00:00:00.000Z',
              admissionNamespaces: ['attendance'],
            }],
          },
        })
      }
      if (url.pathname === '/api/admin/access-presets') {
        return createJsonResponse({ ok: true, data: { items: [] }, capabilities: { explicitNamespaceAdmission: true } })
      }
      if (url.pathname === '/api/admin/users' && method === 'GET') {
        return createJsonResponse({
          ok: true,
          data: { items: [{ id: 'user-1', email: 'alpha@example.com', name: 'Alpha', role: 'user', is_active: true, is_admin: false }], total: 1 },
        })
      }
      const accessMatch = url.pathname.match(/^\/api\/admin\/users\/([^/]+)\/access$/)
      if (accessMatch) {
        return createJsonResponse({
          ok: true,
          data: {
            user: { id: 'user-1', name: 'Alpha', role: 'user', is_active: true, is_admin: false },
            roles: ['attendance_employee'],
            permissions: ['attendance:read', 'attendance:write'],
            isAdmin: false,
          },
        })
      }
      if (url.pathname.endsWith('/member-admission')) {
        return createJsonResponse({
          ok: true,
          data: {
            userId: 'user-1',
            accountEnabled: true,
            platformAdminEnabled: false,
            attendanceAdminEnabled: false,
            businessRoleIds: [],
            directoryMemberships: [],
            dingtalk: { grant: { enabled: false } },
            namespaceAdmissions: [{ namespace: 'attendance', enabled: false, effective: false, hasRole: true, updatedAt: null }],
          },
        })
      }
      if (url.pathname === '/api/admin/authorization-operations/preview' && method === 'POST') {
        return createJsonResponse({ ok: false, error: { code: 'AUTHORIZATION_OPERATION_FENCE_UNAVAILABLE', message: 'Authorization operation input fence is unavailable' } }, 503)
      }
      if (url.pathname.endsWith('/dingtalk-access')) {
        return createJsonResponse({
          ok: true,
          data: {
            provider: 'dingtalk',
            requireGrant: false,
            grant: { exists: false, enabled: false, grantedBy: null, createdAt: null, updatedAt: null },
            identity: { exists: false, corpId: null, unionId: null, openId: null, hasUnionId: false, hasOpenId: false, lastLoginAt: null, createdAt: null, updatedAt: null },
          },
        })
      }
      if (method === 'GET') return createJsonResponse({ ok: true, data: { items: [] } })
      return createJsonResponse({ ok: false, error: { message: 'unexpected' } }, 500)
    })
    const root = await mount()
    await openListedUser(root, 'Alpha')
    const card = root.querySelector('.user-admin__role-card--namespace')
    if (!(card instanceof HTMLElement)) throw new Error('attendance card missing')
    findButtonByText(card, '开通插件使用').click()
    await waitForCondition(() => root.textContent?.includes('数据库结构没有通过授权操作校验') ?? false)
    const confirm = root.querySelector('[data-testid="admin-authorization-confirm"]')
    expect(confirm instanceof HTMLButtonElement && confirm.disabled).toBe(true)
    expect(postCalls().some((call) => call.url === '/api/admin/authorization-operations')).toBe(false)
    expect(root.textContent).toContain('本次没有提交。')
  })

  it('blocks create until explicit namespace capability is loaded and does not replay a 409 role write', async () => {
    let capability = false
    apiFetchMock.mockImplementation(async (input: unknown, init?: RequestInit) => {
      const url = new URL(String(input), 'http://localhost')
      const method = (init?.method || 'GET').toUpperCase()
      if (url.pathname === '/api/admin/access-presets') {
        return createJsonResponse({
          ok: true,
          data: { items: [] },
          capabilities: { explicitNamespaceAdmission: capability },
        })
      }
      if (url.pathname === '/api/admin/roles') {
        return createJsonResponse({
          ok: true,
          data: {
            items: [{ id: 'crm_admin', name: 'CRM 管理员', memberCount: 1, permissions: ['crm:read'], updatedAt: '2026-11-01T00:00:00.000Z', admissionNamespaces: [] }],
          },
        })
      }
      if (url.pathname === '/api/admin/users' && method === 'GET') {
        return createJsonResponse({
          ok: true,
          data: { items: [{ id: 'user-1', name: 'Alpha', email: 'alpha@example.com', role: 'user', is_active: true, is_admin: false }], total: 1 },
        })
      }
      if (url.pathname === '/api/admin/authorization-operations/preview' && method === 'POST') {
        return authorizationPreviewResponse(init)
      }
      if (url.pathname === '/api/admin/authorization-operations' && method === 'POST') {
        return createJsonResponse({ ok: false, error: { code: 'ROLE_MODIFIED', message: 'Role catalog version mismatch' } }, 409)
      }
      const accessMatch = url.pathname.match(/^\/api\/admin\/users\/([^/]+)\/access$/)
      if (accessMatch) {
        return createJsonResponse({
          ok: true,
          data: {
            user: { id: 'user-1', name: 'Alpha', role: 'user', is_active: true, is_admin: false },
            roles: [],
            permissions: [],
            isAdmin: false,
          },
        })
      }
      const side = adminSideResponse(url.pathname)
      if (side) return side
      if (method === 'GET') return createJsonResponse({ ok: true, data: { items: [] } })
      return createJsonResponse({ ok: false, error: { message: 'unexpected' } }, 500)
    })
    const root = await mount()
    expect(root.querySelector('[data-testid="namespace-admission-capability"]')?.textContent).toContain('已暂停创建')
    expect(findButtonByText(root, '确认创建').disabled).toBe(true)
    findButtonByText(root, '确认创建').click()
    await flushUi()
    expect(postCalls()).toEqual([])

    capability = true
    ;(root.querySelector('[data-testid="retry-access-presets"]') as HTMLButtonElement).click()
    await waitForCondition(() => !findButtonByText(root, '确认创建').disabled)
    const nameInput = Array.from(root.querySelectorAll<HTMLInputElement>('.user-admin__panel--create input')).find((input) => input.placeholder === '请输入姓名')
    if (!nameInput) throw new Error('name input missing')
    nameInput.value = '林岚'
    nameInput.dispatchEvent(new Event('input', { bubbles: true }))
    await flushUi()
    findButtonByText(root, '确认创建').click()
    await confirmAdminAuthorization(root)
    await waitForCondition(() => postCalls().some((call) => call.url === '/api/admin/users'))
    expect(postCalls().find((call) => call.url === '/api/admin/users')?.body.admissionNamespaces).toEqual([])

    await openListedUser(root, 'Alpha')
    const select = root.querySelector('[data-testid="user-role-select"]') as HTMLSelectElement
    select.value = 'crm_admin'
    select.dispatchEvent(new Event('change', { bubbles: true }))
    await flushUi()
    ;(root.querySelector('[data-testid="assign-role-button"]') as HTMLButtonElement).click()
    await confirmAdminAuthorization(root)
    await waitForCondition(() => root.textContent?.includes('角色目录已变化，本次未写入。请刷新角色后再确认。') ?? false)
    expect(root.textContent).not.toContain('已分配角色')
    expect(root.textContent).not.toContain('Role catalog version mismatch')
    const rejectedClose = root.querySelector('[data-testid="admin-authorization-close"]') as HTMLButtonElement | null
    const rejectedConfirm = root.querySelector('[data-testid="admin-authorization-confirm"]') as HTMLButtonElement | null
    expect(rejectedClose && !rejectedClose.disabled).toBe(true)
    expect(rejectedConfirm?.disabled).toBe(true)
    expect(root.querySelector('[data-testid="user-access-unread"]')).toBeNull()
    const commits = postCalls().filter((call) => call.url === '/api/admin/authorization-operations')
    expect(commits).toHaveLength(1)
    expect(commits[0]?.body.action).toEqual({ kind: 'role.assign', roleId: 'crm_admin' })
    expect(commits[0]?.body.admissionChanges).toEqual([])
    expect(commits[0]?.body.expectedVersion).toBe('member-version-1')
    expect(postCalls().some((call) => call.url.includes('/roles/assign'))).toBe(false)
  })

  it('drops a pending role confirmation when the user changes and refuses the last platform admin in Chinese', async () => {
    install({
      users: [
        { id: 'user-1', email: 'alpha@example.com', name: 'Alpha', role: 'admin', is_active: true, is_admin: true },
        { id: 'user-2', email: 'bravo@example.com', name: 'Bravo', role: 'user', is_active: true, is_admin: false },
      ],
    })
    apiFetchMock.mockImplementation(async (input: unknown, init?: RequestInit) => {
      const url = new URL(String(input), 'http://localhost')
      const method = (init?.method || 'GET').toUpperCase()
      if (url.pathname === '/api/admin/access-presets') {
        return createJsonResponse({ ok: true, data: { items: [] }, capabilities: { explicitNamespaceAdmission: true } })
      }
      if (url.pathname === '/api/admin/roles') {
        return createJsonResponse({
          ok: true,
          data: { items: [{ id: 'admin', name: '平台管理员', memberCount: 1, permissions: [], updatedAt: '2026-11-01T00:00:00.000Z', admissionNamespaces: [] }] },
        })
      }
      if (url.pathname === '/api/admin/users' && method === 'GET') {
        return createJsonResponse({
          ok: true,
          data: {
            items: [
              { id: 'user-1', name: 'Alpha', email: 'alpha@example.com', role: 'admin', is_active: true, is_admin: true },
              { id: 'user-2', name: 'Bravo', email: 'bravo@example.com', role: 'user', is_active: true, is_admin: false },
            ],
            total: 2,
          },
        })
      }
      const accessMatch = url.pathname.match(/^\/api\/admin\/users\/([^/]+)\/access$/)
      if (accessMatch) {
        const userId = decodeURIComponent(accessMatch[1])
        return createJsonResponse({
          ok: true,
          data: {
            user: { id: userId, name: userId === 'user-1' ? 'Alpha' : 'Bravo', role: userId === 'user-1' ? 'admin' : 'user', is_active: true, is_admin: userId === 'user-1' },
            roles: userId === 'user-1' ? ['admin'] : [],
            permissions: [],
            isAdmin: userId === 'user-1',
          },
        })
      }
      if (url.pathname === '/api/admin/authorization-operations/preview' && method === 'POST') {
        return authorizationPreviewResponse(init)
      }
      if (url.pathname === '/api/admin/authorization-operations' && method === 'POST') {
        return createJsonResponse({ ok: false, error: { code: 'LAST_PLATFORM_ADMIN', message: 'Cannot remove the last platform administrator' } }, 409)
      }
      const side = adminSideResponse(url.pathname)
      if (side) return side
      if (method === 'GET') return createJsonResponse({ ok: true, data: { items: [] } })
      return createJsonResponse({ ok: false, error: { message: 'unexpected' } }, 500)
    })
    const root = await mount()
    await openListedUser(root, 'Alpha')
    ;(root.querySelector('[data-testid="revoke-platform-admin-button"]') as HTMLButtonElement).click()
    await waitForCondition(() => Boolean(root.querySelector('[data-testid="admin-authorization-dialog"]')))
    expect(root.querySelector('[data-testid="admin-authorization-platform-admin"]')?.textContent).toContain('权限码列表即使为空')
    await openListedUser(root, 'Bravo')
    expect(root.querySelector('[data-testid="admin-authorization-dialog"]')).toBeNull()
    expect(postCalls().some((call) => call.url.includes('/roles/'))).toBe(false)

    await openListedUser(root, 'Alpha')
    ;(root.querySelector('[data-testid="revoke-platform-admin-button"]') as HTMLButtonElement).click()
    await confirmAdminAuthorization(root, '取消平台管理员')
    await waitForCondition(() => root.textContent?.includes('不能取消最后一名平台管理员') ?? false)
    const outcome = `${root.querySelector('.user-admin__status')?.textContent || ''} ${root.querySelector('[data-testid="role-action-feedback"]')?.textContent || ''}`
    expect(outcome).toContain('不能取消最后一名平台管理员')
    expect(outcome).not.toContain('已撤销')
    expect(outcome).not.toContain('Cannot remove the last platform administrator')
    expect(root.querySelector('[data-testid="user-access-unread"]')).toBeTruthy()
    expect(root.querySelector('[data-testid="user-access-unread"]')?.textContent).toContain('访问快照未读')
  })

  it('shows an unknown inherited list when unassigning a role the catalog does not describe', async () => {
    install({
      users: [
        { id: 'user-1', email: 'alpha@example.com', name: 'Alpha', role: 'admin', is_active: true, is_admin: true },
      ],
      roleItems: [
        {
          id: 'crm_admin',
          name: 'CRM 管理员',
          memberCount: 1,
          permissions: ['crm:read'],
          updatedAt: '2026-11-01T00:00:00.000Z',
          admissionNamespaces: ['stock-prep'],
        },
      ],
    })
    const root = await mount()
    await openListedUser(root, 'Alpha')
    const revoke = root.querySelector('[data-testid="revoke-platform-admin-button"]') as HTMLButtonElement
    expect(revoke.disabled).toBe(false)
    revoke.click()
    await waitForCondition(() => Boolean(root.querySelector('[data-testid="admin-authorization-dialog"]')))
    const inherited = root.querySelector('[data-testid="admin-authorization-inherited-permissions"]')
    expect(inherited?.textContent).toContain('角色目录没有这份角色，不能把缺失列表当作没有继承权限。')
    expect(inherited?.textContent).not.toContain('无')
    const confirm = root.querySelector('[data-testid="admin-authorization-confirm"]') as HTMLButtonElement
    expect(confirm.disabled).toBe(true)
    expect(postCalls().some((call) => call.url.includes('/roles/unassign'))).toBe(false)
    expect(postCalls().some((call) => call.url === '/api/admin/authorization-operations')).toBe(false)
    await confirmAdminAuthorization(root, '取消平台管理员')
    await waitForCondition(() => postCalls().some((call) => call.url === '/api/admin/authorization-operations'))
    expect(postCalls().filter((call) => call.url === '/api/admin/authorization-operations')).toHaveLength(1)
    expect(postCalls().find((call) => call.url === '/api/admin/authorization-operations')?.body.action).toEqual({ kind: 'role.revoke', roleId: 'admin' })
    expect(postCalls().some((call) => call.url.includes('/roles/unassign'))).toBe(false)
  })

  it('does not present a malformed catalog permission list as an empty inherited list', async () => {
    install({
      users: [
        { id: 'user-1', email: 'alpha@example.com', name: 'Alpha', role: 'admin', is_active: true, is_admin: true },
      ],
      roleItems: [
        {
          id: 'admin',
          name: '平台管理员',
          memberCount: 1,
          permissions: ['crm:read', 1],
          updatedAt: '2026-11-01T00:00:00.000Z',
          admissionNamespaces: [],
        },
      ],
    })
    const root = await mount()
    await openListedUser(root, 'Alpha')
    ;(root.querySelector('[data-testid="revoke-platform-admin-button"]') as HTMLButtonElement).click()
    await waitForCondition(() => Boolean(root.querySelector('[data-testid="admin-authorization-dialog"]')))
    const inherited = root.querySelector('[data-testid="admin-authorization-inherited-permissions"]')
    expect(inherited?.textContent).toContain('角色目录没有这份角色，不能把缺失列表当作没有继承权限。')
    expect(inherited?.textContent).not.toContain('无')
    expect(inherited?.textContent).not.toContain('crm:read')
    await confirmAdminAuthorization(root, '取消平台管理员')
    await waitForCondition(() => postCalls().some((call) => call.url === '/api/admin/authorization-operations'))
    expect(postCalls().filter((call) => call.url === '/api/admin/authorization-operations')).toHaveLength(1)
    expect(postCalls().find((call) => call.url === '/api/admin/authorization-operations')?.body.action).toEqual({ kind: 'role.revoke', roleId: 'admin' })
    expect(postCalls().some((call) => call.url.includes('/roles/unassign'))).toBe(false)
  })

  function batchCreatePosts(): Array<{ url: string; body: Record<string, unknown> }> {
    return postCalls().filter((call) => call.url === '/api/admin/users/batch/create')
  }

  function allowBatchCreate(): void {
    const base = apiFetchMock.getMockImplementation()
    if (!base) throw new Error('api mock missing')
    apiFetchMock.mockImplementation(async (input: unknown, init?: RequestInit) => {
      const url = new URL(String(input), 'http://localhost')
      const method = (init?.method || 'GET').toUpperCase()
      if (url.pathname === '/api/admin/users/batch/create' && method === 'POST') {
        const parsed = JSON.parse(String(init?.body || '{}')) as { items?: Array<Record<string, unknown>> }
        const items = Array.isArray(parsed.items) ? parsed.items : []
        return createJsonResponse({
          ok: true,
          data: {
            successCount: items.length,
            failureCount: 0,
            results: items.map((item, index) => ({
              index,
              ok: true,
              email: typeof item.email === 'string' ? item.email : '',
              temporaryPassword: 'Temp#123456',
              message: 'ok',
            })),
          },
        })
      }
      return base(input, init)
    })
  }

  async function uploadCsv(root: HTMLElement, testId: string, csv: string, fileName: string): Promise<void> {
    const input = root.querySelector<HTMLInputElement>(`[data-testid="${testId}"]`)
    if (!input) throw new Error(`File input not found: ${testId}`)
    const file = new File([csv], fileName, { type: 'text/csv' })
    if (typeof file.text !== 'function') {
      Object.defineProperty(file, 'text', { value: async () => csv })
    }
    Object.defineProperty(input, 'files', { configurable: true, value: [file] })
    input.dispatchEvent(new Event('change', { bubbles: true }))
    await flushUi(12)
  }

  function deferredCsvFile(csv: string, fileName: string): { file: File; release: () => void; fail: (error?: Error) => void } {
    let resolveText: (value: string) => void = () => {}
    let rejectText: (error: Error) => void = () => {}
    const pending = new Promise<string>((resolve, reject) => {
      resolveText = resolve
      rejectText = reject
    })
    const file = new File([csv], fileName, { type: 'text/csv' })
    Object.defineProperty(file, 'text', { configurable: true, value: () => pending })
    return {
      file,
      release: () => resolveText(csv),
      fail: (error?: Error) => rejectText(error ?? new Error('读取文件失败')),
    }
  }

  async function chooseImportFile(root: HTMLElement, file: File): Promise<void> {
    const input = root.querySelector<HTMLInputElement>('[data-testid="batch-import-file"]')
    if (!input) throw new Error('File input not found: batch-import-file')
    Object.defineProperty(input, 'files', { configurable: true, value: [file] })
    input.dispatchEvent(new Event('change', { bubbles: true }))
    await flushUi()
  }

  async function setPasteEmails(root: HTMLElement, value: string): Promise<void> {
    const input = root.querySelector('textarea[aria-label="粘贴多个邮箱"]')
    if (!(input instanceof HTMLTextAreaElement)) throw new Error('paste box missing')
    input.value = value
    input.dispatchEvent(new Event('input', { bubbles: true }))
    await flushUi()
  }

  async function setPasteRole(root: HTMLElement, roleId: string): Promise<void> {
    const select = root.querySelector('select[aria-label="粘贴邀请角色"]')
    if (!(select instanceof HTMLSelectElement)) throw new Error('paste role missing')
    select.value = roleId
    select.dispatchEvent(new Event('change', { bubbles: true }))
    await flushUi()
  }

  it('defaults hire date on local create open only and preserves edits and clearing on reopen', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    onTestFinished(() => { vi.useRealTimers() })
    vi.setSystemTime(new Date(2026, 11, 30, 23, 55))
    install()
    const root = await mount()
    async function open(label: string) {
      root.querySelector<HTMLButtonElement>('.onboarding-close')?.click()
      await flushUi()
      findButtonByText(root, label).click()
      await flushUi()
      return root.querySelector<HTMLInputElement>('input[aria-label="入职日期（可选）"]')!
    }

    vi.setSystemTime(new Date(2026, 11, 31, 0, 5))
    expect((await open('创建用户')).value).toBe('2026-12-31')
    vi.setSystemTime(new Date(2027, 0, 1, 0, 5))
    expect((await open('创建用户')).value).toBe('2027-01-01')
    expect((await open('邀请用户')).value).toBe('')
    let date = await open('创建用户')
    expect(date.value).toBe('2027-01-01')
    for (const value of ['2027-02-03', '']) {
      date.value = value
      date.dispatchEvent(new Event('input', { bubbles: true }))
      date = await open('创建用户')
      expect(date.value).toBe(value)
    }
  })

  it('does not carry an incomplete hire date into a newly created member', async () => {
    install()
    const root = await mount()
    await openListedUser(root, 'Alpha')
    const profileDate = () => root.querySelector<HTMLInputElement>('input[aria-label="入职日期，可留空"]')!
    expect(profileDate().value).toBe('')
    profileDate().setCustomValidity('Incomplete date')
    root.querySelector<HTMLButtonElement>('.user-admin__detail-close')!.click()
    findButtonByText(root, '创建用户').click()
    await flushUi()
    const panel = root.querySelector<HTMLElement>('.user-admin__panel--create')!
    for (const [selector, value] of [
      ['input[placeholder="请输入姓名"]', '示例甲'],
      ['input[type="email"]', 'hire@example.test'],
      ['input[aria-label="入职日期（可选）"]', ''],
    ]) {
      const input = panel.querySelector<HTMLInputElement>(selector)!
      input.value = value
      input.dispatchEvent(new Event('input', { bubbles: true }))
    }
    await flushUi()
    findButtonByText(panel, '确认创建').click()
    await confirmAdminAuthorization(root)
    await waitForCondition(() => root.querySelector('[data-testid="selected-user-heading"]')?.textContent?.includes('示例甲') ?? false)
    expect(profileDate().value).toBe('')
    expect(profileDate().validity.valid).toBe(true)
  })

  it.each([false, true])('submits the opening day unless cleared and resets the next hire date (clear=%s)', async clear => {
    vi.useFakeTimers({ toFake: ['Date'] })
    onTestFinished(() => { vi.useRealTimers() })
    vi.setSystemTime(new Date(2026, 11, 31, 23, 55))
    install()
    const root = await mount()
    findButtonByText(root, '创建用户').click()
    await flushUi()
    const panel = root.querySelector<HTMLElement>('.user-admin__panel--create')!
    const date = panel.querySelector<HTMLInputElement>('input[aria-label="入职日期（可选）"]')!
    for (const [selector, value] of [['input[placeholder="请输入姓名"]', '示例甲'], ['input[type="email"]', 'hire@example.test']]) {
      const input = panel.querySelector<HTMLInputElement>(selector)!
      input.value = value
      input.dispatchEvent(new Event('input', { bubbles: true }))
    }
    if (clear) {
      date.value = ''
      date.dispatchEvent(new Event('input', { bubbles: true }))
    }
    vi.setSystemTime(new Date(2027, 0, 1, 0, 5))
    await flushUi()
    findButtonByText(panel, '确认创建').click()
    await confirmAdminAuthorization(root)
    await waitForCondition(() => postCalls().some(call => call.url === '/api/admin/users'))
    const body = postCalls().find(call => call.url === '/api/admin/users')!.body
    if (clear) expect(body).not.toHaveProperty('hireDate')
    else expect(body.hireDate).toBe('2026-12-31')
    await waitForCondition(() => date.value === '2027-01-01')
  })

  it('preserves role loading errors on open and clears the previous invitation validation on reopen', async () => {
    install()
    const base = apiFetchMock.getMockImplementation()!
    apiFetchMock.mockImplementation(async (input: unknown, init?: RequestInit) => {
      if (String(input) === '/api/admin/roles') return createJsonResponse({ ok: false }, 503)
      return base(input, init)
    })
    const root = await mount()
    expect(root.textContent).toContain('加载角色失败')
    findButtonByText(root, '邀请用户').click()
    await flushUi()
    const panel = root.querySelector<HTMLElement>('.user-admin__panel--create')!
    expect(panel.textContent).toContain('加载角色失败')
    findButtonByText(panel, '生成邀请').click()
    await flushUi()
    expect(panel.textContent).toContain('邀请用户需要有效的邮箱地址')
    findButtonByText(panel, '取消').click()
    await flushUi()
    findButtonByText(root, '创建用户').click()
    await flushUi()
    expect(panel.textContent).not.toContain('邀请用户需要有效的邮箱地址')
    expect(panel.textContent).toContain('加载角色失败')
  })

  it.each(['批量导入', '粘贴邮箱', '取消'])('clears only the single invitation validation on %s', async action => {
    install()
    const root = await mount()
    findButtonByText(root, '邀请用户').click()
    await flushUi()
    const panel = root.querySelector<HTMLElement>('.user-admin__panel--create')!
    const error = '邀请用户需要有效的邮箱地址'
    findButtonByText(panel, '生成邀请').click()
    await flushUi()
    expect(panel.textContent).toContain(error)
    findButtonByText(panel, action).click()
    await flushUi()
    expect(root.textContent).not.toContain(error)
    if (action !== '取消') {
      findButtonByText(panel, '单个邀请').click()
      await flushUi()
      expect(panel.textContent).not.toContain(error)
    }
    expect(postCalls()).toEqual([])
  })

  it('keeps a pending batch confirmation only on its original tab', async () => {
    install()
    const root = await mount()
    findButtonByText(root, '邀请用户').click()
    await flushUi()
    findButtonByText(root, '粘贴邮箱').click()
    await setPasteEmails(root, 'first@example.test,second@example.test')
    findButtonByText(root, '邀请这些邮箱').click()
    await flushUi()
    const preview = root.querySelector<HTMLElement>('[data-testid="batch-create-preview"]')!
    expect(preview.style.display).not.toBe('none')
    for (const tab of ['单个邀请', '批量导入']) {
      findButtonByText(root, tab).click()
      await flushUi()
      expect(preview.style.display).toBe('none')
    }
    findButtonByText(root, '粘贴邮箱').click()
    await flushUi()
    expect(preview.style.display).not.toBe('none')
    expect(preview.querySelectorAll('[data-testid="batch-create-target"]')).toHaveLength(2)
    expect(batchCreatePosts()).toEqual([])
  })

  it('cancels an import preview and drops it when the file or rows change before any create', async () => {
    install()
    allowBatchCreate()
    const root = await mount()
    const csv = 'name,email,roleId,department\n林岚,lin@example.com,crm_admin,装配\n'
    await uploadCsv(root, 'batch-import-file', csv, 'create.csv')
    findButtonByText(root, '确认导入').click()
    await flushUi()
    const preview = root.querySelector('[data-testid="batch-create-preview"]')
    expect(preview?.textContent).toContain('crm:read')
    expect(preview?.textContent).toContain('不写入直接权限')
    expect(preview?.textContent).toContain('默认都不开通')
    expect(root.querySelector('[data-testid="batch-create-platform-admin"]')).toBeNull()
    ;(root.querySelector('[data-testid="batch-create-cancel"]') as HTMLButtonElement).click()
    await flushUi()
    expect(root.querySelector('[data-testid="batch-create-preview"]')).toBeNull()
    expect(batchCreatePosts()).toEqual([])

    findButtonByText(root, '确认导入').click()
    await flushUi()
    const confirm = root.querySelector('[data-testid="batch-create-confirm"]') as HTMLButtonElement
    await uploadCsv(root, 'batch-import-file', csv, 'create-again.csv')
    expect(root.querySelector('[data-testid="batch-create-preview"]')).toBeNull()
    confirm.click()
    await flushUi()
    expect(batchCreatePosts()).toEqual([])

    findButtonByText(root, '确认导入').click()
    await flushUi()
    expect(root.querySelector('[data-testid="batch-create-target"]')?.textContent).toContain('lin@example.com')
    await uploadCsv(root, 'batch-import-file', 'name,email,roleId,department\n周宁,zhou@example.com,crm_admin,财务\n', 'other.csv')
    expect(root.querySelector('[data-testid="batch-create-preview"]')).toBeNull()
    expect(root.textContent).toContain('zhou@example.com')
    expect(batchCreatePosts()).toEqual([])
  })

  function pendingCopy() {
    let finish!: (copied: boolean) => void
    const copy = vi.spyOn(clipboard, 'copyText').mockResolvedValue(true)
    copy.mockReturnValueOnce(new Promise(resolve => { finish = resolve }))
    onTestFinished(() => { copy.mockRestore() })
    return { copy, finish }
  }

  async function createInvitationReceipt(acceptInviteUrl: string, inviteMessage = 'Synthetic notice') {
    install()
    const base = apiFetchMock.getMockImplementation()!
    apiFetchMock.mockImplementation(async (input: unknown, init?: RequestInit) => {
      const response = await base(input, init)
      if (String(input) !== '/api/admin/users' || init?.method !== 'POST') return response
      const { data } = await response.json()
      return createJsonResponse({ ok: true, data: {
        ...data, onboarding: { inviteMessage, acceptInviteUrl },
      } })
    })
    const { copy, finish } = pendingCopy()
    const root = await mount()
    findButtonByText(root, '邀请用户').click()
    await flushUi()
    const panel = root.querySelector<HTMLElement>('.user-admin__panel--create')!
    const email = panel.querySelector<HTMLInputElement>('input[type="email"]')!
    email.value = 'sample@example.test'
    email.dispatchEvent(new Event('input'))
    const name = panel.querySelector<HTMLInputElement>('input[placeholder="请输入姓名"]')!
    name.value = '示例'
    name.dispatchEvent(new Event('input'))
    findButtonByText(panel, '生成邀请').click()
    await confirmAdminAuthorization(root)
    return { root, panel, copy, finish }
  }

  it.each(['reopen', 'next email', 'next name', 'empty notice'])('keeps a copied note with its own invitation on %s', async next => {
    const { root, panel, copy, finish } = await createInvitationReceipt('https://example.test/welcome', next === 'empty notice' ? '' : 'Synthetic notice')
    await waitForCondition(() => panel.textContent?.includes('邀请已生成') === true)
    const note = () => panel.querySelector<HTMLTextAreaElement>('textarea[aria-label="邀请附言（可选）"]')!
    note().value = '第一位的附言'
    note().dispatchEvent(new Event('input'))
    if (next !== 'empty notice') {
      findButtonByText(panel, '复制邀请文案').click()
      expect(copy.mock.calls).toEqual([['Synthetic notice\n\n第一位的附言']])
      finish(true)
    }
    await flushUi()
    expect(note().value).toBe('第一位的附言')

    if (next === 'reopen' || next === 'empty notice') {
      findButtonByText(panel, '取消').click()
      await flushUi()
      findButtonByText(root, '邀请用户').click()
    } else {
      const input = panel.querySelector<HTMLInputElement>(next === 'next email' ? 'input[type="email"]' : 'input[placeholder="请输入姓名"]')!
      input.value = next === 'next email' ? 'next@example.test' : '下一位'
      input.dispatchEvent(new Event('input'))
    }
    await flushUi()
    expect(note().value).toBe('')
    expect(panel.textContent).not.toContain('复制邀请文案')
    expect(postCalls()).toHaveLength(1)
  })

  it('keeps the unfinished invitation note with its draft when reopening', async () => {
    install()
    const root = await mount()
    findButtonByText(root, '邀请用户').click()
    await flushUi()
    const panel = root.querySelector<HTMLElement>('.user-admin__panel--create')!
    const note = () => panel.querySelector<HTMLTextAreaElement>('textarea[aria-label="邀请附言（可选）"]')!
    note().value = '尚未提交'
    note().dispatchEvent(new Event('input'))
    findButtonByText(panel, '取消').click()
    await flushUi()
    findButtonByText(root, '邀请用户').click()
    await flushUi()
    expect(note().value).toBe('尚未提交')
    expect(postCalls()).toHaveLength(0)
  })

  it('clears the invitation note when creation consumes the shared draft', async () => {
    install()
    const root = await mount()
    findButtonByText(root, '邀请用户').click()
    await flushUi()
    const panel = root.querySelector<HTMLElement>('.user-admin__panel--create')!
    const fill = (selector: string, value: string) => {
      const input = panel.querySelector<HTMLInputElement | HTMLTextAreaElement>(selector)!
      input.value = value
      input.dispatchEvent(new Event('input'))
    }
    fill('input[placeholder="请输入姓名"]', '示例')
    fill('input[type="email"]', 'sample@example.test')
    fill('textarea[aria-label="邀请附言（可选）"]', '已完成的草稿')
    findButtonByText(panel, '取消').click()
    await flushUi()
    findButtonByText(root, '创建用户').click()
    await flushUi()
    findButtonByText(panel, '确认创建').click()
    await confirmAdminAuthorization(root)
    await waitForCondition(() => panel.textContent?.includes('用户已创建') === true)
    findButtonByText(panel, '取消').click()
    await flushUi()
    findButtonByText(root, '邀请用户').click()
    await flushUi()
    expect(panel.querySelector<HTMLTextAreaElement>('textarea[aria-label="邀请附言（可选）"]')!.value).toBe('')
    expect(postCalls()).toHaveLength(1)
  })

  it.each(['resend', 'revoke'].flatMap(action =>
    ['normal', 'error', 'pending send', 'pending error', 'pending list'].map(phase => ({ action, phase })),
  ))('isolates the invitation $action result from a new form ($phase)', async ({ action, phase }) => {
    const success = action === 'resend' ? '邀请已重发' : '邀请已撤销'
    const failed = phase === 'pending error' || phase === 'error'
    const overlap = phase.startsWith('pending')
    install()
    const base = apiFetchMock.getMockImplementation()!
    let finish!: () => void
    const pending = new Promise<void>(resolve => { finish = resolve })
    const record = { id: 'prior', email: 'first@example.test', status: 'pending', inviteToken: 'sample' }
    let sent = 0
    let reads = 0
    apiFetchMock.mockImplementation(async (input: unknown, init?: RequestInit) => {
      const path = String(input).split('?')[0]
      if (path === '/api/admin/invites') {
        reads++
        if (sent && phase === 'pending list') {
          await pending
          return createJsonResponse({ ok: false, error: { message: '先前列表刷新失败' } }, 503)
        }
        return createJsonResponse({ ok: true, data: { items: [record] } })
      }
      if (path !== `/api/admin/invites/prior/${action}`) return base(input, init)
      sent++
      if (phase !== 'pending list') await pending
      if (failed) return createJsonResponse({ ok: false, error: { message: '原邀请操作失败' } }, 503)
      if (action === 'revoke') return createJsonResponse({ ok: true, data: { item: { ...record, status: 'revoked' } } })
      return createJsonResponse({ ok: true, data: { onboarding: {
        inviteMessage: 'Prior recipient', acceptInviteUrl: 'https://example.test/welcome',
      } } })
    })
    const root = await mount()
    root.querySelector<HTMLButtonElement>('[data-testid="pending-invites-tab"]')!.click()
    await flushUi()
    const initial = reads
    const trigger = findButtonByText(root, action === 'resend' ? '重发邀请' : '撤销邀请')
    trigger.click()
    await flushUi()
    expect(sent).toBe(1)
    const panel = root.querySelector<HTMLElement>('.user-admin__panel--create')!
    if (overlap) {
      findButtonByText(root, '邀请用户').click()
      await flushUi()
      const note = panel.querySelector<HTMLTextAreaElement>('textarea[aria-label="邀请附言（可选）"]')!
      note.value = '下一位的附言'
      note.dispatchEvent(new Event('input'))
    }
    if (phase === 'pending list') expect(reads).toBeGreaterThan(initial)
    finish()
    await waitForCondition(() => !trigger.disabled)
    expect(reads - initial).toBe(failed ? 0 : 1)
    await flushUi()
    if (overlap) {
      expect(panel.textContent).not.toContain('Prior recipient')
      expect(panel.textContent).not.toContain(success)
      expect(panel.textContent).not.toContain('原邀请操作失败')
      expect(panel.textContent).not.toContain('先前列表刷新失败')
      expect(panel.querySelector<HTMLTextAreaElement>('textarea[aria-label="邀请附言（可选）"]')!.value).toBe('下一位的附言')
    } else {
      expect(root.textContent).toContain(failed ? '原邀请操作失败' : success)
      if (action === 'resend' && !failed) expect(root.querySelector('.user-admin__invite-list a')?.getAttribute('href')).toBe('https://example.test/welcome?token=sample')
    }
  })

  it.each([true, false])('keeps the missing invitation link warning after copying sign-in instructions (%s)', async copied => {
    const { panel, copy, finish } = await createInvitationReceipt('')
    const warning = '账号已创建，但未取得可用的邀请链接。请保留登录说明并检查邀请记录。'
    await waitForCondition(() => panel.textContent?.includes(warning) === true)
    expect(panel.textContent).not.toContain('复制邀请文案')
    findButtonByText(panel, '复制登录说明').click()
    expect(copy.mock.calls).toEqual([['Synthetic notice']])
    finish(copied)
    await flushUi()
    expect(panel.textContent).toContain(copied ? '登录说明已复制' : '复制登录说明失败')
    expect(panel.textContent).toContain(warning)
    expect(postCalls()).toHaveLength(1)
  })

  it.each(['current', 'closed', 'reopened', 'failed', 'tab', 'validation', 'organization', 'edit'])('keeps the copy result with the original invitation (%s)', async scenario => {
    const { root, panel, copy, finish } = await createInvitationReceipt('https://example.test/welcome')
    await waitForCondition(() => panel.textContent?.includes('邀请已生成') === true)
    findButtonByText(panel, '复制邀请文案').click()
    expect(copy).toHaveBeenCalledTimes(1)
    if (scenario === 'tab') findButtonByText(panel, '批量导入').click()
    else if (scenario === 'edit') {
      const note = panel.querySelector<HTMLTextAreaElement>('textarea[aria-label="邀请附言（可选）"]')!
      note.value = '修改后的附言'
      note.dispatchEvent(new Event('input'))
    } else if (scenario === 'closed' || scenario === 'reopened' || scenario === 'failed') findButtonByText(panel, '取消').click()
    await flushUi()
    if (scenario === 'reopened' || scenario === 'failed') {
      findButtonByText(root, '邀请用户').click()
      await flushUi()
    }
    if (scenario === 'validation' || scenario === 'reopened' || scenario === 'failed') {
      findButtonByText(panel, '生成邀请').click()
      await flushUi()
      expect(panel.textContent).toContain('邀请用户需要有效的邮箱地址')
    }
    const panelStatus = () => panel.querySelector('[role="status"].user-admin__status')?.textContent?.trim()
    const pageStatus = () => root.querySelector('.user-admin > p.user-admin__status:not([data-testid="authorization-foreign-receipt"])')?.textContent?.trim()
    const before = panelStatus()
    const pageBefore = pageStatus()
    if (scenario === 'closed') expect(pageBefore).toBe('邀请已生成，请复制邀请文案发给对方。')
    if (scenario === 'organization') {
      const original = localStorage.getItem('tenantId')
      onTestFinished(() => {
        if (original === null) localStorage.removeItem('tenantId')
        else localStorage.setItem('tenantId', original)
      })
      localStorage.setItem('tenantId', 'org-copy-other')
    }
    finish(scenario !== 'failed')
    await flushUi()
    expect(panelStatus()).toBe(scenario === 'current' ? '邀请文案已复制' : before)
    expect(pageStatus()).toBe(pageBefore)
    expect(postCalls()).toHaveLength(1)
  })

  it.each(['success', 'failure', 'overlap'])('keeps a replacement batch intact after an earlier copy resolves (%s)', async result => {
    install()
    allowBatchCreate()
    const { copy, finish } = pendingCopy()
    const root = await mount()
    findButtonByText(root, '邀请用户').click()
    await flushUi()
    findButtonByText(root, '批量导入').click()
    const copyButton = () => root.querySelector<HTMLButtonElement>('[data-testid="copy-batch-passwords"]')
    const status = () => root.querySelector('.user-admin__panel--create .user-admin__status')?.textContent
    async function createBatch() {
      await uploadCsv(root, 'batch-import-file', 'name,email,roleId,department\n示例,team@example.test,crm_admin,装配\n', 'batch.csv')
      expect(copyButton()).toBeNull()
      findButtonByText(root, '确认导入').click()
      await flushUi()
      root.querySelector<HTMLButtonElement>('[data-testid="batch-create-confirm"]')!.click()
      await waitForCondition(() => Boolean(copyButton()))
      await flushUi()
    }
    await createBatch()
    copyButton()!.click()
    await createBatch()
    const current = copyButton()
    expect(current?.disabled).toBe(false)
    const message = status()
    expect(message).toContain('批量邀请完成')
    let complete!: (copied: boolean) => void
    if (result === 'overlap') {
      copy.mockReturnValueOnce(new Promise(resolve => { complete = resolve }))
      current!.click()
      await flushUi()
      expect(current?.disabled).toBe(true)
    }
    finish(result !== 'failure')
    await flushUi()
    expect(copyButton()).toBe(current)
    expect(status()).toBe(message)
    if (result === 'overlap') {
      expect(current?.disabled).toBe(true)
      complete(true)
    } else {
      expect(copy).toHaveBeenCalledTimes(1)
      current!.click()
    }
    await flushUi()
    expect(copy).toHaveBeenCalledTimes(2)
    expect(copyButton()).toBeNull()
    expect(status()).toBe('临时密码已复制，并从页面上清除')
    expect(batchCreatePosts()).toHaveLength(2)
  })

  it.each(['reopen', 'retry', 'double'])('handles a pending batch copy across %s', async scenario => {
    install()
    allowBatchCreate()
    const { copy, finish } = pendingCopy()
    const root = await mount()
    async function openPaste() {
      findButtonByText(root, '邀请用户').click()
      await flushUi()
      findButtonByText(root, '粘贴邮箱').click()
      await flushUi()
    }
    await openPaste()
    await setPasteEmails(root, 'sample@example.test')
    findButtonByText(root, '邀请这些邮箱').click()
    await flushUi()
    root.querySelector<HTMLButtonElement>('[data-testid="batch-create-confirm"]')!.click()
    const copyButton = () => root.querySelector<HTMLButtonElement>('[data-testid="copy-batch-passwords"]')
    await waitForCondition(() => Boolean(copyButton()))
    await flushUi()
    copyButton()!.click()
    if (scenario === 'double') copyButton()!.click()
    await flushUi()
    expect(copy).toHaveBeenCalledTimes(1)
    expect(copyButton()?.disabled).toBe(true)
    if (scenario === 'reopen') {
      root.querySelector<HTMLButtonElement>('.onboarding-close')!.click()
      await flushUi()
      await openPaste()
      expect(copyButton()?.disabled).toBe(true)
    }
    finish(scenario !== 'retry')
    await flushUi()
    const status = () => root.querySelector('.user-admin__panel--create .user-admin__status')?.textContent?.trim()
    if (scenario === 'retry') {
      expect(status()).toContain('复制失败')
      expect(copyButton()?.disabled).toBe(false)
      copyButton()!.click()
      await flushUi()
      expect(copy).toHaveBeenCalledTimes(2)
    }
    expect(copyButton()).toBeNull()
    expect(status()).toBe(scenario === 'reopen' ? undefined : '临时密码已复制，并从页面上清除')
    expect(batchCreatePosts()).toHaveLength(1)
  })

  it('posts the frozen import rows only after confirmation and then clears temporary passwords', async () => {
    install()
    allowBatchCreate()
    const writeText = vi.fn().mockResolvedValue(undefined)
    const originalClipboard = Object.getOwnPropertyDescriptor(navigator, 'clipboard')
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } })
    try {
      const root = await mount()
      findButtonByText(root, '邀请用户').click()
      await flushUi()
      findButtonByText(root, '批量导入').click()
      await flushUi()
      await uploadCsv(root, 'batch-import-file', 'name,email,roleId,department\n林岚,lin@example.com,crm_admin,装配\n', 'create.csv')
      findButtonByText(root, '确认导入').click()
      await flushUi()
      expect(batchCreatePosts()).toEqual([])
      const confirm = root.querySelector('[data-testid="batch-create-confirm"]') as HTMLButtonElement
      expect(confirm.disabled).toBe(false)
      confirm.click()
      confirm.click()
      await waitForCondition(() => root.textContent?.includes('Temp#123456') === true)
      expect(batchCreatePosts()).toEqual([{
        url: '/api/admin/users/batch/create',
        body: { items: [{ name: '林岚', email: 'lin@example.com', roleId: 'crm_admin', department: '装配' }] },
      }])
      findButtonByText(root, '单个邀请').click()
      await flushUi()
      expect(root.querySelector('[data-testid="batch-temporary-passwords"]')).toBeNull()
      expect(root.textContent).not.toContain('Temp#123456')
      findButtonByText(root, '批量导入').click()
      await flushUi()
      expect(root.textContent).toContain('Temp#123456')
      ;(root.querySelector('[data-testid="copy-batch-passwords"]') as HTMLButtonElement).click()
      await waitForCondition(() => root.textContent?.includes('临时密码已复制，并从页面上清除') === true)
      expect(root.querySelector('[data-testid="batch-temporary-passwords"]')).toBeNull()
      expect(root.textContent).not.toContain('Temp#123456')
      expect(writeText).toHaveBeenCalledWith('lin@example.com\tTemp#123456')
    } finally {
      if (originalClipboard) Object.defineProperty(navigator, 'clipboard', originalClipboard)
      else delete (navigator as { clipboard?: unknown }).clipboard
    }
  })

  it('cancels a paste preview and drops it when the emails or role change before any create', async () => {
    install()
    allowBatchCreate()
    const root = await mount()
    await setPasteEmails(root, 'a@example.com, b@example.com')
    await setPasteRole(root, 'crm_admin')
    findButtonByText(root, '邀请这些邮箱').click()
    await flushUi()
    expect(root.querySelectorAll('[data-testid="batch-create-target"]')).toHaveLength(2)
    expect(root.querySelector('[data-testid="batch-create-effects"]')?.textContent).toContain('直接权限：无')
    ;(root.querySelector('[data-testid="batch-create-cancel"]') as HTMLButtonElement).click()
    await flushUi()
    expect(root.querySelector('[data-testid="batch-create-preview"]')).toBeNull()
    expect(batchCreatePosts()).toEqual([])

    findButtonByText(root, '邀请这些邮箱').click()
    await flushUi()
    await setPasteEmails(root, 'c@example.com')
    expect(root.querySelector('[data-testid="batch-create-preview"]')).toBeNull()
    expect(batchCreatePosts()).toEqual([])

    findButtonByText(root, '邀请这些邮箱').click()
    await flushUi()
    expect(root.querySelector('[data-testid="batch-create-target"]')?.textContent).toContain('c@example.com')
    await setPasteRole(root, 'admin')
    expect(root.querySelector('[data-testid="batch-create-preview"]')).toBeNull()
    expect(batchCreatePosts()).toEqual([])
  })

  it('requires confirmation before a pasted admin invite and posts only the frozen email and role', async () => {
    install()
    allowBatchCreate()
    const root = await mount()
    await setPasteEmails(root, 'Admin-Invite@example.com')
    await setPasteRole(root, 'admin')
    findButtonByText(root, '邀请这些邮箱').click()
    await flushUi()
    expect(batchCreatePosts()).toEqual([])
    const target = root.querySelector('[data-testid="batch-create-target"]')
    expect(target?.textContent).toContain('admin-invite@example.com')
    expect(target?.textContent).toContain('角色继承权限：无')
    expect(target?.textContent).not.toContain('角色目录没有这份角色')
    expect(root.querySelector('[data-testid="batch-create-platform-admin"]')?.textContent).toContain('平台管理员拥有平台管理权限')
    expect(root.querySelector('[data-testid="batch-create-effects"]')?.textContent).toContain('插件使用默认都不开通')
    const dialog = root.querySelector<HTMLElement>('.user-admin__panel--create')!
    dialog.scrollTop = 20
    ;(root.querySelector('[data-testid="batch-create-confirm"]') as HTMLButtonElement).click()
    expect(dialog.scrollTop).toBe(0)
    await waitForCondition(() => batchCreatePosts().length === 1)
    expect(batchCreatePosts()).toEqual([{
      url: '/api/admin/users/batch/create',
      body: { items: [{ email: 'admin-invite@example.com', roleId: 'admin' }] },
    }])
  })

  it('says inherited permissions are unknown when a batch role has no honest catalog list', async () => {
    install({
      roleItems: [
        { id: 'gap', name: '缺口角色', memberCount: 0 },
        { id: 'crm_admin', name: 'CRM 管理员', memberCount: 1, permissions: ['crm:read', 1], admissionNamespaces: [] },
      ],
    })
    allowBatchCreate()
    const root = await mount()
    await uploadCsv(
      root,
      'batch-import-file',
      'name,email,roleId,department\n林岚,lin@example.com,gap,装配\n周宁,zhou@example.com,crm_admin,财务\n',
      'gaps.csv',
    )
    findButtonByText(root, '确认导入').click()
    await flushUi()
    const targets = Array.from(root.querySelectorAll('[data-testid="batch-create-target"]'))
    expect(targets).toHaveLength(2)
    expect(targets[0]?.textContent).toContain('角色目录没有这份角色，不能把缺失列表当作没有继承权限。')
    expect(targets[0]?.textContent).not.toContain('角色继承权限：无')
    expect(targets[1]?.textContent).toContain('角色目录没有这份角色，不能把缺失列表当作没有继承权限。')
    expect(targets[1]?.textContent).not.toContain('crm:read')
    expect(batchCreatePosts()).toEqual([])
  })

  it('drops a frozen paste preview when the role catalog changes and sends no create', async () => {
    install()
    allowBatchCreate()
    const base = apiFetchMock.getMockImplementation()
    if (!base) throw new Error('api mock missing')
    let permissions = ['crm:read']
    apiFetchMock.mockImplementation(async (input: unknown, init?: RequestInit) => {
      const url = new URL(String(input), 'http://localhost')
      if (url.pathname === '/api/admin/roles') {
        return createJsonResponse({
          ok: true,
          data: {
            items: [{
              id: 'crm_admin',
              name: 'CRM 管理员',
              memberCount: 1,
              permissions: [...permissions],
              updatedAt: '2026-11-01T00:00:00.000Z',
              admissionNamespaces: [],
            }],
          },
        })
      }
      return base(input, init)
    })
    const root = await mount()
    await setPasteEmails(root, 'a@example.com')
    await setPasteRole(root, 'crm_admin')
    findButtonByText(root, '邀请这些邮箱').click()
    await flushUi()
    expect(root.querySelector('[data-testid="batch-create-target"]')?.textContent).toContain('crm:read')
    permissions = ['crm:write']
    await openListedUser(root, 'Alpha')
    const select = root.querySelector('[data-testid="user-role-select"]') as HTMLSelectElement
    select.value = 'crm_admin'
    select.dispatchEvent(new Event('change', { bubbles: true }))
    await flushUi()
    ;(root.querySelector('[data-testid="assign-role-button"]') as HTMLButtonElement).click()
    await confirmAdminAuthorization(root)
    await waitForCondition(() => root.querySelector('[data-testid="batch-create-preview"]') === null)
    expect(batchCreatePosts()).toEqual([])
    expect(postCalls().some((call) => call.url === '/api/admin/authorization-operations' && (call.body.action as { kind?: string } | undefined)?.kind === 'role.assign')).toBe(true)
    expect(postCalls().some((call) => call.url.includes('/roles/assign'))).toBe(false)
  })

  it('sends no batch create when the server has no explicit admission capability', async () => {
    let releasePresets: (() => void) | null = null
    let presetsSettled = false
    let explicitCapability: boolean | null = null
    apiFetchMock.mockImplementation(async (input: unknown, init?: RequestInit) => {
      const url = new URL(String(input), 'http://localhost')
      const method = (init?.method || 'GET').toUpperCase()
      if (url.pathname === '/api/admin/access-presets') {
        if (!presetsSettled) {
          await new Promise<void>((resolve) => {
            releasePresets = () => {
              presetsSettled = true
              resolve()
            }
          })
        }
        const payload: Record<string, unknown> = { ok: true, data: { items: [] } }
        if (explicitCapability !== null) payload.capabilities = { explicitNamespaceAdmission: explicitCapability }
        return createJsonResponse(payload)
      }
      if (url.pathname === '/api/admin/roles') {
        return createJsonResponse({
          ok: true,
          data: { items: [{ id: 'crm_admin', name: 'CRM 管理员', memberCount: 1, permissions: ['crm:read'], admissionNamespaces: [] }] },
        })
      }
      if (url.pathname === '/api/admin/users' && method === 'GET') {
        return createJsonResponse({ ok: true, data: { items: [], total: 0 } })
      }
      if (url.pathname === '/api/admin/users/batch/create' && method === 'POST') {
        return createJsonResponse({ ok: true, data: { successCount: 1, failureCount: 0, results: [] } })
      }
      if (method === 'GET') return createJsonResponse({ ok: true, data: { items: [] } })
      return createJsonResponse({ ok: false, error: { message: 'unexpected' } }, 500)
    })
    const root = await mount()
    await uploadCsv(root, 'batch-import-file', 'name,email,roleId,department\n林岚,lin@example.com,crm_admin,装配\n', 'create.csv')
    findButtonByText(root, '确认导入').click()
    await flushUi()
    expect(root.querySelector('[data-testid="namespace-admission-capability"]')).toBeNull()
    expect(root.querySelector('[data-testid="batch-create-preview"]')).toBeNull()
    expect(root.textContent).not.toContain('已暂停创建')
    expect(batchCreatePosts()).toEqual([])

    releasePresets?.()
    await waitForCondition(() => root.querySelector('[data-testid="namespace-admission-capability"]')?.textContent?.includes('已暂停创建') === true)
    findButtonByText(root, '确认导入').click()
    await flushUi()
    await setPasteEmails(root, 'a@example.com')
    findButtonByText(root, '邀请这些邮箱').click()
    await flushUi()
    expect(root.querySelector('[data-testid="batch-create-preview"]')).toBeNull()
    expect(root.querySelector('p.user-admin__status')?.textContent).toContain('已暂停创建')
    expect(root.querySelector('[data-testid="retry-access-presets"]')).toBeTruthy()
    expect(batchCreatePosts()).toEqual([])

    explicitCapability = false
    ;(root.querySelector('[data-testid="retry-access-presets"]') as HTMLButtonElement).click()
    await flushUi(12)
    findButtonByText(root, '确认导入').click()
    await flushUi()
    expect(root.querySelector('[data-testid="batch-create-preview"]')).toBeNull()
    expect(batchCreatePosts()).toEqual([])

    explicitCapability = true
    ;(root.querySelector('[data-testid="retry-access-presets"]') as HTMLButtonElement).click()
    await waitForCondition(() => !findButtonByText(root, '确认创建').disabled)
    findButtonByText(root, '确认导入').click()
    await flushUi()
    expect(root.querySelector('[data-testid="batch-create-preview"]')).toBeTruthy()
    expect(batchCreatePosts()).toEqual([])
    ;(root.querySelector('[data-testid="batch-create-confirm"]') as HTMLButtonElement).click()
    await waitForCondition(() => batchCreatePosts().length === 1)
    expect(batchCreatePosts()[0]?.body).toEqual({
      items: [{ name: '林岚', email: 'lin@example.com', roleId: 'crm_admin', department: '装配' }],
    })
  })

  it('does not preview or write the previous import while the next file is still reading', async () => {
    install()
    allowBatchCreate()
    const root = await mount()
    await uploadCsv(root, 'batch-import-file', 'name,email,roleId,department\n林岚,import-a@example.com,crm_admin,装配\n', 'a.csv')
    expect(root.textContent).toContain('import-a@example.com')
    findButtonByText(root, '确认导入').click()
    await flushUi()
    expect(root.querySelector('[data-testid="batch-create-target"]')?.textContent).toContain('import-a@example.com')

    const pending = deferredCsvFile('name,email,roleId,department\n周宁,import-b@example.com,crm_admin,财务\n', 'b.csv')
    await chooseImportFile(root, pending.file)
    expect(root.textContent).not.toContain('import-a@example.com')
    expect(root.textContent).not.toContain('import-b@example.com')
    expect(root.querySelector('[data-testid="batch-create-preview"]')).toBeNull()
    expect(findButtonByText(root, '确认导入').disabled).toBe(true)
    findButtonByText(root, '确认导入').click()
    await flushUi()
    expect(root.querySelector('[data-testid="batch-create-preview"]')).toBeNull()
    expect(batchCreatePosts()).toEqual([])

    pending.release()
    await waitForCondition(() => root.textContent?.includes('import-b@example.com') === true)
    expect(root.textContent).not.toContain('import-a@example.com')
    expect(findButtonByText(root, '确认导入').disabled).toBe(false)
    expect(batchCreatePosts()).toEqual([])
  })

  it('keeps the faster import when an earlier file read finishes later', async () => {
    install()
    allowBatchCreate()
    const root = await mount()
    findButtonByText(root, '邀请用户').click()
    await flushUi()
    findButtonByText(root, '批量导入').click()
    await flushUi()
    const slowA = deferredCsvFile('name,email,roleId,department\n林岚,import-a@example.com,crm_admin,装配\n', 'a.csv')
    const fastB = deferredCsvFile('name,email,roleId,department\n周宁,import-b@example.com,crm_admin,财务\n', 'b.csv')
    await chooseImportFile(root, slowA.file)
    await chooseImportFile(root, fastB.file)
    fastB.release()
    await waitForCondition(() => root.textContent?.includes('import-b@example.com') === true)
    expect(root.textContent).not.toContain('import-a@example.com')
    findButtonByText(root, '确认导入').click()
    await flushUi()
    ;(root.querySelector('[data-testid="batch-create-confirm"]') as HTMLButtonElement).click()
    await waitForCondition(() => root.textContent?.includes('Temp#123456') === true)
    expect(batchCreatePosts()).toEqual([{
      url: '/api/admin/users/batch/create',
      body: { items: [{ name: '周宁', email: 'import-b@example.com', roleId: 'crm_admin', department: '财务' }] },
    }])

    slowA.release()
    await flushUi(12)
    expect(root.textContent).toContain('import-b@example.com')
    expect(root.textContent).not.toContain('import-a@example.com')
    expect(root.textContent).toContain('Temp#123456')
    expect(batchCreatePosts()).toHaveLength(1)
  })

  it('drops the previous import rows when the current file cannot be read', async () => {
    install()
    allowBatchCreate()
    const root = await mount()
    await uploadCsv(root, 'batch-import-file', 'name,email,roleId,department\n林岚,import-a@example.com,crm_admin,装配\n', 'a.csv')
    expect(root.textContent).toContain('import-a@example.com')
    findButtonByText(root, '确认导入').click()
    await flushUi()
    expect(root.querySelector('[data-testid="batch-create-preview"]')).toBeTruthy()

    const broken = deferredCsvFile('name,email,roleId,department\n周宁,import-b@example.com,crm_admin,财务\n', 'b.csv')
    await chooseImportFile(root, broken.file)
    expect(root.textContent).not.toContain('import-a@example.com')
    expect(root.querySelector('[data-testid="batch-create-preview"]')).toBeNull()
    broken.fail(new Error('读取文件失败'))
    await waitForCondition(() => root.querySelector('p.user-admin__status')?.textContent?.includes('读取文件失败') === true)
    expect(root.textContent).not.toContain('import-a@example.com')
    expect(root.textContent).not.toContain('import-b@example.com')
    expect(root.querySelector('[data-testid="batch-create-preview"]')).toBeNull()
    expect(findButtonByText(root, '确认导入').disabled).toBe(true)
    findButtonByText(root, '确认导入').click()
    await flushUi()
    expect(batchCreatePosts()).toEqual([])
  })
})
