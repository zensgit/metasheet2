import type { Request, Response } from 'express'
import { beforeEach, describe, expect, it, vi } from 'vitest'
// Resolves through the vi.mock factory below, which re-exports the REAL class —
// so `new DirectorySyncInProgressError(...)` here is the same constructor the
// route's `instanceof` discriminates against in production.
import {
  DirectoryConflictError,
  DirectoryNotFoundError,
  DirectorySyncInProgressError,
  DirectorySyncRunReplayError,
  DirectoryValidationError,
} from '../../src/directory/directory-sync'
// NOT mocked below — this is the REAL class the admin-directory routes reuse for schedule_cron save-time
// validation (roadmap §7.8), and the SAME class `directory-sync-scheduler.ts` uses to actually run the
// job. Importing it directly here pins its actual acceptance semantics, independent of any route-level mock.
import { SimpleCronExpression } from '../../src/services/SchedulerService'
// NOT mocked below — the admit-user route discriminates these REAL classes with `instanceof` (#6259).
import { LOGIN_NAME_RULE_MESSAGE, LoginNameRuleError } from '../../src/auth/login-name-rule'
import { DirectoryWebLoginError } from '../../src/auth/directory-web-login'
import { PasswordPolicyError } from '../../src/auth/password-policy-error'
// NOT mocked below — the admission routes discriminate this REAL class with `instanceof`.
import { LoginAliasClaimError } from '../../src/auth/login-alias-service'
// NOT mocked below — R-41: the DingTalk config routes show this REAL class's sentence (its own module, so the
// work-notification-settings / approval-card-config factories below cannot hide it).
import { DingTalkConfigValidationError } from '../../src/integrations/dingtalk/config-validation-error'
import { DingTalkBusinessError } from '../../src/integrations/dingtalk/transport'
import { StrictLoginGrantError } from '../../src/auth/strict-login-grant-store'
import { UserAccessBatchCapacityExceededError, UserAccessBatchCapacityNotConfiguredError } from '../../src/auth/user-access-capacity'
import { UserAccessDeadlineError } from '../../src/auth/user-access-lock'

const COMPENSATION_EVENT_ID = '11111111-1111-4111-8111-111111111111'
const DEPROVISION_EVENT_ID = '22222222-2222-4222-8222-222222222222'
const SECOND_DEPROVISION_EVENT_ID = '33333333-3333-4333-8333-333333333333'
const DEPROVISION_INTEGRATION_ID = '44444444-4444-4444-8444-444444444444'

const rbacMocks = vi.hoisted(() => ({
  isRbacAdmin: vi.fn(),
}))

const ownerReview = vi.hoisted(() => ({
  listDirectoryAccountOwnerConflicts: vi.fn(), retainDirectoryAccountOwner: vi.fn(),
}))
vi.mock('../../src/directory/account-owner-review', () => ownerReview)

const webSelection = vi.hoisted(() => ({ saveWebLoginSelection: vi.fn(), webLoginSelection: vi.fn() }))
vi.mock('../../src/auth/directory-web-login', async (original) => ({
  ...await original<typeof import('../../src/auth/directory-web-login')>(), ...webSelection,
}))

const memberComparison = vi.hoisted(() => ({ readDirectoryMemberComparison: vi.fn(), applyDirectoryMemberBatch: vi.fn() }))
vi.mock('../../src/directory/member-comparison', () => memberComparison)

const intake = vi.hoisted(() => vi.fn())
vi.mock('../../src/directory/single-member-intake', () => ({ claimDingTalkDirectoryMember: intake }))

const auditMocks = vi.hoisted(() => ({
  auditLog: vi.fn(),
}))

const directoryMocks = vi.hoisted(() => ({
  acknowledgeDirectorySyncAlert: vi.fn(),
  admitDirectoryAccountUser: vi.fn(),
  batchAdmitDirectoryAccountUsers: vi.fn(),
  batchBindDirectoryAccounts: vi.fn(),
  batchUnbindDirectoryAccounts: vi.fn(),
  bindDirectoryAccount: vi.fn(),
  createDirectoryIntegration: vi.fn(),
  getDirectorySyncRun: vi.fn(),
  getDirectorySyncScheduleSnapshot: vi.fn(),
  getDirectoryAccountSummary: vi.fn(),
  getDirectoryReviewItem: vi.fn(),
  listDirectoryIntegrationAccounts: vi.fn(),
  listDirectoryIntegrationDepartments: vi.fn(),
  listDirectoryIntegrations: vi.fn(),
  listDirectoryReviewItems: vi.fn(),
  listDirectorySyncAlerts: vi.fn(),
  listDirectorySyncRuns: vi.fn(),
  syncDirectoryIntegration: vi.fn(),
  previewDirectorySyncIntegration: vi.fn(),
  testDirectoryIntegration: vi.fn(),
  unbindDirectoryAccount: vi.fn(),
  updateDirectoryIntegration: vi.fn(),
  updateDirectoryIntegrationIdentity: vi.fn(),
}))

const schedulerMocks = vi.hoisted(() => ({
  refreshDirectoryIntegrationSchedule: vi.fn(),
}))

const workNotificationMocks = vi.hoisted(() => ({
  getDingTalkWorkNotificationRuntimeStatusFromStore: vi.fn(),
  saveDingTalkWorkNotificationAgentId: vi.fn(),
  testDingTalkWorkNotificationAgentId: vi.fn(),
}))

const deprovisionMocks = vi.hoisted(() => ({
  compensateSupersededDenyGrant: vi.fn(),
  listDeprovisionEffects: vi.fn(),
  listDeprovisionEvents: vi.fn(),
  previewDeprovisionForUser: vi.fn(),
  readDeprovisionRuntimeFlags: vi.fn(),
  restoreDeprovisionEvent: vi.fn(),
}))

vi.mock('../../src/rbac/service', () => ({
  isAdmin: rbacMocks.isRbacAdmin,
}))

vi.mock('../../src/audit/audit', () => ({
  auditLog: auditMocks.auditLog,
}))

vi.mock('../../src/directory/directory-sync', async (importOriginal) => ({
  // DT-HARDEN-05: the sync route discriminates lease conflicts with
  // `error instanceof DirectorySyncInProgressError`. That check only works if this
  // factory re-exports the REAL class — a factory that omits it leaves the route
  // holding `undefined` (instanceof then THROWS a TypeError), and a factory-local
  // stand-in class would make `instanceof` silently false for real errors. Both
  // failure modes neuter exactly the mapping the 409 tests below pin.
  DirectorySyncInProgressError: (await importOriginal<typeof import('../../src/directory/directory-sync')>())
    .DirectorySyncInProgressError,
  // T2 (§12.2): the same route catch also discriminates
  // `error instanceof DirectorySyncFrozenByTransferError`. Re-export the REAL class
  // (constructor identity) for the same factory-trap reason — a local stand-in would
  // make production freeze errors fall through to 500, and omitting it throws on
  // every error path that reaches the catch (including the async pre-run-row failure).
  DirectorySyncFrozenByTransferError: (await importOriginal<typeof import('../../src/directory/directory-sync')>())
    .DirectorySyncFrozenByTransferError,
  DirectorySyncRunReplayError: (await importOriginal<typeof import('../../src/directory/directory-sync')>())
    .DirectorySyncRunReplayError,
  // #6163 S6: every directory-sync-backed catch now answers through sendDirectoryFailure, which
  // discriminates the three typed directory-sync errors with `instanceof` — the same factory trap as
  // above: leave one out and every error path that reaches the helper throws instead of answering. The
  // update route's catch checks DirectoryTenantChangeBlockedError first, so it is re-exported too.
  DirectoryValidationError: (await importOriginal<typeof import('../../src/directory/directory-sync')>())
    .DirectoryValidationError,
  DirectoryNotFoundError: (await importOriginal<typeof import('../../src/directory/directory-sync')>())
    .DirectoryNotFoundError,
  DirectoryConflictError: (await importOriginal<typeof import('../../src/directory/directory-sync')>())
    .DirectoryConflictError,
  DirectoryTenantChangeBlockedError: (await importOriginal<typeof import('../../src/directory/directory-sync')>())
    .DirectoryTenantChangeBlockedError,
  acknowledgeDirectorySyncAlert: directoryMocks.acknowledgeDirectorySyncAlert,
  admitDirectoryAccountUser: directoryMocks.admitDirectoryAccountUser,
  batchAdmitDirectoryAccountUsers: directoryMocks.batchAdmitDirectoryAccountUsers,
  batchBindDirectoryAccounts: directoryMocks.batchBindDirectoryAccounts,
  batchUnbindDirectoryAccounts: directoryMocks.batchUnbindDirectoryAccounts,
  bindDirectoryAccount: directoryMocks.bindDirectoryAccount,
  createDirectoryIntegration: directoryMocks.createDirectoryIntegration,
  getDirectorySyncRun: directoryMocks.getDirectorySyncRun,
  getDirectorySyncScheduleSnapshot: directoryMocks.getDirectorySyncScheduleSnapshot,
  getDirectoryAccountSummary: directoryMocks.getDirectoryAccountSummary,
  getDirectoryReviewItem: directoryMocks.getDirectoryReviewItem,
  listDirectoryIntegrationAccounts: directoryMocks.listDirectoryIntegrationAccounts,
  listDirectoryIntegrationDepartments: directoryMocks.listDirectoryIntegrationDepartments,
  listDirectoryIntegrations: directoryMocks.listDirectoryIntegrations,
  listDirectoryReviewItems: directoryMocks.listDirectoryReviewItems,
  listDirectorySyncAlerts: directoryMocks.listDirectorySyncAlerts,
  listDirectorySyncRuns: directoryMocks.listDirectorySyncRuns,
  syncDirectoryIntegration: directoryMocks.syncDirectoryIntegration,
  previewDirectorySyncIntegration: directoryMocks.previewDirectorySyncIntegration,
  testDirectoryIntegration: directoryMocks.testDirectoryIntegration,
  unbindDirectoryAccount: directoryMocks.unbindDirectoryAccount,
  updateDirectoryIntegration: directoryMocks.updateDirectoryIntegration,
  updateDirectoryIntegrationIdentity: directoryMocks.updateDirectoryIntegrationIdentity,
}))

vi.mock('../../src/directory/directory-sync-scheduler', () => ({
  refreshDirectoryIntegrationSchedule: schedulerMocks.refreshDirectoryIntegrationSchedule,
}))

const alertDeliveryMocks = vi.hoisted(() => ({
  getDirectoryManagerBindingCoverage: vi.fn(),
  getDirectoryInactiveLinkedMetric: vi.fn(),
}))

vi.mock('../../src/directory/directory-sync-alert-delivery', () => ({
  getDirectoryManagerBindingCoverage: alertDeliveryMocks.getDirectoryManagerBindingCoverage,
  getDirectoryInactiveLinkedMetric: alertDeliveryMocks.getDirectoryInactiveLinkedMetric,
}))

const workNotificationVerifyMocks = vi.hoisted(() => ({
  verifyDingTalkWorkNotificationIntegration: vi.fn(),
}))

const approvalCardConfigMocks = vi.hoisted(() => ({
  generateApprovalCardLinkSecret: vi.fn(),
  getApprovalCardConfigStatus: vi.fn(),
  saveApprovalCardPublicAppUrl: vi.fn(),
}))

vi.mock('../../src/integrations/dingtalk/work-notification-settings', () => ({
  getDingTalkWorkNotificationRuntimeStatusFromStore: workNotificationMocks.getDingTalkWorkNotificationRuntimeStatusFromStore,
  saveDingTalkWorkNotificationAgentId: workNotificationMocks.saveDingTalkWorkNotificationAgentId,
  testDingTalkWorkNotificationAgentId: workNotificationMocks.testDingTalkWorkNotificationAgentId,
}))

// The verification function is mocked (its own tests are dingtalk-work-notification-verify.test.ts); the audit
// meta builder is the REAL one, so the audit assertions below measure what the route records.
vi.mock('../../src/integrations/dingtalk/work-notification-verify', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/integrations/dingtalk/work-notification-verify')>()),
  verifyDingTalkWorkNotificationIntegration: workNotificationVerifyMocks.verifyDingTalkWorkNotificationIntegration,
}))

vi.mock('../../src/integrations/dingtalk/approval-card-config', () => ({
  generateApprovalCardLinkSecret: approvalCardConfigMocks.generateApprovalCardLinkSecret,
  getApprovalCardConfigStatus: approvalCardConfigMocks.getApprovalCardConfigStatus,
  saveApprovalCardPublicAppUrl: approvalCardConfigMocks.saveApprovalCardPublicAppUrl,
}))

vi.mock('../../src/directory/deprovision-evidence-api', () => ({
  compensateSupersededDenyGrant: deprovisionMocks.compensateSupersededDenyGrant,
  listDeprovisionEffects: deprovisionMocks.listDeprovisionEffects,
  listDeprovisionEvents: deprovisionMocks.listDeprovisionEvents,
  previewDeprovisionForUser: deprovisionMocks.previewDeprovisionForUser,
  readDeprovisionRuntimeFlags: deprovisionMocks.readDeprovisionRuntimeFlags,
  restoreDeprovisionEvent: deprovisionMocks.restoreDeprovisionEvent,
}))

import { adminDirectoryRouter } from '../../src/routes/admin-directory'

function createMockResponse() {
  return {
    statusCode: 200,
    body: undefined as unknown,
    headersSent: false,
    status(code: number) {
      this.statusCode = code
      return this
    },
    json(payload: unknown) {
      this.body = payload
      this.headersSent = true
      return this
    },
  } as Response & {
    statusCode: number
    body: unknown
    headersSent: boolean
  }
}

async function invokeRoute(
  method: 'get' | 'post' | 'put',
  path: string,
  options: {
    params?: Record<string, string>
    query?: Record<string, unknown>
    body?: Record<string, unknown>
    user?: Record<string, unknown>
    authenticatedTenantId?: string
  } = {},
) {
  const router = adminDirectoryRouter()
  const layer = router.stack.find((entry) => entry.route?.path === path && entry.route?.methods?.[method])
  if (!layer?.route?.stack) throw new Error(`Route ${method.toUpperCase()} ${path} not found`)

  const req = {
    method: method.toUpperCase(),
    url: path,
    params: options.params ?? {},
    query: options.query ?? {},
    body: options.body ?? {},
    user: options.user,
    authenticatedTenantId: options.authenticatedTenantId,
  } as unknown as Request

  const res = createMockResponse()

  for (const routeLayer of layer.route.stack) {
    await new Promise<void>((resolve, reject) => {
      try {
        const maybePromise = routeLayer.handle(req, res, (error?: unknown) => {
          if (error) reject(error)
          else resolve()
        })
        if (maybePromise && typeof maybePromise.then === 'function') {
          Promise.resolve(maybePromise).then(() => resolve()).catch(reject)
        } else if (routeLayer.handle.length < 3) {
          resolve()
        }
      } catch (error) {
        reject(error)
      }
    })
  }

  return res
}

describe('adminDirectoryRouter', () => {
  beforeEach(() => {
    directoryMocks.updateDirectoryIntegrationIdentity.mockReset()
    rbacMocks.isRbacAdmin.mockReset()
    auditMocks.auditLog.mockReset()
    directoryMocks.acknowledgeDirectorySyncAlert.mockReset()
    directoryMocks.admitDirectoryAccountUser.mockReset()
    directoryMocks.previewDirectorySyncIntegration.mockReset()
    directoryMocks.syncDirectoryIntegration.mockReset()
    directoryMocks.batchBindDirectoryAccounts.mockReset()
    directoryMocks.batchUnbindDirectoryAccounts.mockReset()
    directoryMocks.bindDirectoryAccount.mockReset()
    directoryMocks.createDirectoryIntegration.mockReset()
    directoryMocks.getDirectorySyncRun.mockReset()
    directoryMocks.getDirectorySyncScheduleSnapshot.mockReset()
    directoryMocks.getDirectoryAccountSummary.mockReset()
    directoryMocks.getDirectoryReviewItem.mockReset()
    directoryMocks.listDirectoryIntegrationAccounts.mockReset()
    directoryMocks.listDirectoryIntegrationDepartments.mockReset()
    directoryMocks.listDirectoryIntegrations.mockReset()
    directoryMocks.listDirectoryReviewItems.mockReset()
    directoryMocks.listDirectorySyncAlerts.mockReset()
    directoryMocks.listDirectorySyncRuns.mockReset()
    directoryMocks.syncDirectoryIntegration.mockReset()
    directoryMocks.testDirectoryIntegration.mockReset()
    directoryMocks.unbindDirectoryAccount.mockReset()
    directoryMocks.updateDirectoryIntegration.mockReset()
    schedulerMocks.refreshDirectoryIntegrationSchedule.mockReset()
    alertDeliveryMocks.getDirectoryManagerBindingCoverage.mockReset()
    alertDeliveryMocks.getDirectoryInactiveLinkedMetric.mockReset()
    workNotificationMocks.getDingTalkWorkNotificationRuntimeStatusFromStore.mockReset()
    workNotificationMocks.saveDingTalkWorkNotificationAgentId.mockReset()
    workNotificationMocks.testDingTalkWorkNotificationAgentId.mockReset()
    workNotificationVerifyMocks.verifyDingTalkWorkNotificationIntegration.mockReset()
    approvalCardConfigMocks.generateApprovalCardLinkSecret.mockReset()
    approvalCardConfigMocks.getApprovalCardConfigStatus.mockReset()
    approvalCardConfigMocks.saveApprovalCardPublicAppUrl.mockReset()
    deprovisionMocks.compensateSupersededDenyGrant.mockReset()
    deprovisionMocks.listDeprovisionEffects.mockReset()
    deprovisionMocks.listDeprovisionEvents.mockReset()
    deprovisionMocks.previewDeprovisionForUser.mockReset()
    deprovisionMocks.readDeprovisionRuntimeFlags.mockReset()
    deprovisionMocks.restoreDeprovisionEvent.mockReset()
  })

  const ownershipPath = '/integrations/:integrationId/runs/:runId/ownership-conflicts'
  const retainPath = ownershipPath + '/:accountId/retain'
  const ownerParams = { integrationId: DEPROVISION_INTEGRATION_ID, runId: DEPROVISION_EVENT_ID, accountId: SECOND_DEPROVISION_EVENT_ID }
  it.each([['get', ownershipPath], ['post', retainPath]] as const)('gates directory ownership review before reading or writing (%s)', async (method, path) => {
    for (const [user, status] of [[undefined, 401], [{ id: 'member-1', role: 'user' }, 403]] as const) {
      const result = await invokeRoute(method, path, { params: ownerParams, user })
      expect(result.statusCode).toBe(status)
    }
    expect(ownerReview.listDirectoryAccountOwnerConflicts).not.toHaveBeenCalled()
    expect(ownerReview.retainDirectoryAccountOwner).not.toHaveBeenCalled()
  })

  it('scopes the review to the authenticated organization even with a different org in the request', async () => {
    ownerReview.listDirectoryAccountOwnerConflicts.mockResolvedValueOnce([])
    const response = await invokeRoute('get', ownershipPath, {
      params: ownerParams, user: { id: 'admin-1', role: 'admin' },
      query: { orgId: 'another-org' }, authenticatedTenantId: 'session-org',
    })
    expect(response.body).toEqual({ ok: true, data: { items: [] } })
    expect(ownerReview.listDirectoryAccountOwnerConflicts).toHaveBeenLastCalledWith(
      ownerParams.integrationId, ownerParams.runId, 'session-org',
    )
  })

  it('rejects a malformed or stale retain request before reporting success', async () => {
    const user = { id: 'admin-1', role: 'admin' }
    const invalid = await invokeRoute('post', retainPath, { params: { ...ownerParams, accountId: 'invalid' }, user })
    expect(invalid.statusCode).toBe(400)
    expect(ownerReview.retainDirectoryAccountOwner).not.toHaveBeenCalled()
    ownerReview.retainDirectoryAccountOwner.mockResolvedValueOnce(false)
    const stale = await invokeRoute('post', retainPath, { params: ownerParams, user })
    expect(stale.statusCode).toBe(409)
    expect(stale.body).toEqual({ ok: false, error: { code: 'DIRECTORY_OWNER_REVIEW_STALE', message: 'Review the latest completed sync before confirming ownership' } })
  })

  it.each(['get', 'put'] as const)('limits web login settings to platform admins (%s)', async method => {
    const result = await invokeRoute(method, '/integrations/:integrationId/web-login', {
      params: { integrationId: DEPROVISION_INTEGRATION_ID }, user: { id: 'member-1', role: 'user' },
    })
    expect(result.statusCode).toBe(403)
    expect(webSelection.saveWebLoginSelection).not.toHaveBeenCalled()
    expect(webSelection.webLoginSelection).not.toHaveBeenCalled()
  })

  it('lets the admin enable a saved directory app without returning its credentials', async () => {
    const redirectUri = 'https://staff.example.org/login/dingtalk/callback'
    webSelection.webLoginSelection.mockResolvedValue({ enabled: true, otherSelected: false, redirectUri })
    const result = await invokeRoute('put', '/integrations/:integrationId/web-login', {
      params: { integrationId: DEPROVISION_INTEGRATION_ID }, user: { id: 'admin-1', role: 'admin' }, body: { redirectUri },
    })
    expect(result.statusCode).toBe(200)
    expect(webSelection.saveWebLoginSelection).toHaveBeenCalledWith(DEPROVISION_INTEGRATION_ID, redirectUri, 'admin-1')
    expect(result.body).toMatchObject({ ok: true, data: { enabled: true, redirectUri } })
  })

  it.each([
    [400, 'validation message'],
    [409, 'validation message'],
    [503, '无法读取或保存网页登录配置。'],
  ] as const)('returns the expected public response for web login error %d', async (status, message) => {
    webSelection.webLoginSelection.mockRejectedValueOnce(new DirectoryWebLoginError(status, 'validation message'))
    const result = await invokeRoute('get', '/integrations/:integrationId/web-login', {
      params: { integrationId: DEPROVISION_INTEGRATION_ID }, user: { id: 'admin-1', role: 'admin' },
    })
    expect(result.statusCode).toBe(status)
    expect(result.body).toEqual({ ok: false, error: { code: 'DIRECTORY_WEB_LOGIN', message } })
  })

  it('maps a superseded or already-restored deprovision event to 409 without auditing success', async () => {
    deprovisionMocks.restoreDeprovisionEvent.mockRejectedValue(
      Object.assign(new Error('Deprovision event is no longer applied'), {
        code: 'EVENT_NOT_APPLIED',
      }),
    )

    const response = await invokeRoute(
      'post',
      '/deprovision/events/:eventId/restore',
      {
        params: { eventId: DEPROVISION_EVENT_ID },
        body: { mode: 'rehire' },
        user: { id: 'admin-1', role: 'admin' },
      },
    )

    expect(response.statusCode).toBe(409)
    expect(response.body).toMatchObject({
      ok: false,
      error: {
        code: 'EVENT_NOT_APPLIED',
        message: 'Deprovision event is no longer applied',
      },
    })
    expect(auditMocks.auditLog).not.toHaveBeenCalled()
  })

  it('rejects an invalid compatibility restore mode instead of silently treating it as rehire', async () => {
    const response = await invokeRoute(
      'post',
      '/deprovision/events/:eventId/restore',
      {
        params: { eventId: DEPROVISION_EVENT_ID },
        body: { mode: 'force' },
        user: { id: 'admin-1', role: 'admin' },
      },
    )

    expect(response.statusCode).toBe(400)
    expect(response.body).toMatchObject({
      ok: false,
      error: { code: 'RESTORE_MODE_INVALID' },
    })
    expect(deprovisionMocks.restoreDeprovisionEvent).not.toHaveBeenCalled()
  })

  it('rejects a non-string compatibility restore mode before restore', async () => {
    const response = await invokeRoute(
      'post',
      '/deprovision/events/:eventId/restore',
      {
        params: { eventId: DEPROVISION_EVENT_ID },
        body: { mode: ['admin_force'] },
        user: { id: 'admin-1', role: 'admin' },
      },
    )

    expect(response.statusCode).toBe(400)
    expect(response.body).toMatchObject({
      ok: false,
      error: { code: 'RESTORE_MODE_INVALID' },
    })
    expect(deprovisionMocks.restoreDeprovisionEvent).not.toHaveBeenCalled()
  })

  it('exposes the locked rehire and force-reactivate routes with fixed modes', async () => {
    deprovisionMocks.restoreDeprovisionEvent.mockResolvedValue({
      eventId: DEPROVISION_EVENT_ID,
      restoreMode: 'rehire',
      restoredEffectCount: 1,
      localUserId: 'user-1',
      note: null,
    })

    const rehire = await invokeRoute(
      'post',
      '/deprovision-events/:eventId/reactivate',
      {
        params: { eventId: DEPROVISION_EVENT_ID },
        user: { id: 'admin-1', role: 'admin' },
      },
    )
    expect(rehire.statusCode).toBe(200)
    expect(deprovisionMocks.restoreDeprovisionEvent).toHaveBeenLastCalledWith({
      eventId: DEPROVISION_EVENT_ID,
      mode: 'rehire',
      adminUserId: 'admin-1',
      confirm: false,
      note: undefined,
    })

    deprovisionMocks.restoreDeprovisionEvent.mockResolvedValue({
      eventId: SECOND_DEPROVISION_EVENT_ID,
      restoreMode: 'admin_force',
      restoredEffectCount: 1,
      localUserId: 'user-2',
      note: 'confirmed by owner',
    })
    const forced = await invokeRoute(
      'post',
      '/deprovision-events/:eventId/force-reactivate',
      {
        params: { eventId: SECOND_DEPROVISION_EVENT_ID },
        body: { confirm: true, note: 'confirmed by owner' },
        user: { id: 'admin-1', role: 'admin' },
      },
    )
    expect(forced.statusCode).toBe(200)
    expect(deprovisionMocks.restoreDeprovisionEvent).toHaveBeenLastCalledWith({
      eventId: SECOND_DEPROVISION_EVENT_ID,
      mode: 'admin_force',
      adminUserId: 'admin-1',
      confirm: true,
      note: 'confirmed by owner',
    })
    expect(auditMocks.auditLog).toHaveBeenCalledTimes(2)
  })

  it('rejects a body mode that contradicts a fixed restore route', async () => {
    const response = await invokeRoute(
      'post',
      '/deprovision-events/:eventId/reactivate',
      {
        params: { eventId: DEPROVISION_EVENT_ID },
        body: { mode: 'admin_force' },
        user: { id: 'admin-1', role: 'admin' },
      },
    )

    expect(response.statusCode).toBe(400)
    expect(response.body).toMatchObject({
      ok: false,
      error: { code: 'RESTORE_MODE_INVALID' },
    })
    expect(deprovisionMocks.restoreDeprovisionEvent).not.toHaveBeenCalled()
  })

  it('maps orphan deny compensation drift to 409 without auditing success', async () => {
    deprovisionMocks.compensateSupersededDenyGrant.mockRejectedValue(
      Object.assign(new Error('grant provenance changed'), {
        code: 'DRIFT_CONFLICT',
      }),
    )

    const response = await invokeRoute(
      'post',
      '/deprovision-events/:eventId/compensate-orphan-deny',
      {
        params: { eventId: COMPENSATION_EVENT_ID },
        body: { confirm: true, note: 'owner verified drift' },
        user: { id: 'admin-1', role: 'admin' },
      },
    )

    expect(response.statusCode).toBe(409)
    expect(response.body).toMatchObject({
      ok: false,
      error: { code: 'DRIFT_CONFLICT' },
    })
    expect(auditMocks.auditLog).not.toHaveBeenCalled()
  })

  it('maps a busy directory source to a retryable 409 without database details', async () => {
    deprovisionMocks.compensateSupersededDenyGrant.mockRejectedValue(
      Object.assign(new Error('the evidenced DingTalk source is being updated; retry compensation'), {
        code: 'COMPENSATION_SOURCE_BUSY',
      }),
    )

    const response = await invokeRoute(
      'post',
      '/deprovision-events/:eventId/compensate-orphan-deny',
      {
        params: { eventId: COMPENSATION_EVENT_ID },
        body: { confirm: true, note: 'owner verified busy source' },
        user: { id: 'admin-1', role: 'admin' },
      },
    )

    expect(response.statusCode).toBe(409)
    expect(response.body).toMatchObject({
      ok: false,
      error: {
        code: 'COMPENSATION_SOURCE_BUSY',
        message: 'the evidenced DingTalk source is being updated; retry compensation',
      },
    })
    expect(JSON.stringify(response.body)).not.toMatch(/55P03|lock_not_available/i)
    expect(auditMocks.auditLog).not.toHaveBeenCalled()
  })

  it('does not expose database details from an unexpected compensation failure', async () => {
    deprovisionMocks.compensateSupersededDenyGrant.mockRejectedValue(
      Object.assign(
        new Error(
          'duplicate key value violates unique constraint user_external_auth_grants_pkey DETAIL: connection localhost:5432',
        ),
        { code: '23505' },
      ),
    )

    const response = await invokeRoute(
      'post',
      '/deprovision-events/:eventId/compensate-orphan-deny',
      {
        params: { eventId: COMPENSATION_EVENT_ID },
        body: { confirm: true, note: 'owner verified failure' },
        user: { id: 'admin-1', role: 'admin' },
      },
    )

    expect(response.statusCode).toBe(500)
    expect(response.body).toMatchObject({
      ok: false,
      error: {
        code: 'DEPROVISION_COMPENSATION_FAILED',
        message: 'Deny-row compensation failed',
      },
    })
    expect(JSON.stringify(response.body)).not.toMatch(
      /23505|duplicate key|DETAIL|localhost|5432|user_external_auth_grants/i,
    )
    expect(auditMocks.auditLog).not.toHaveBeenCalled()
  })

  it('rejects a malformed compensation event id before the service or audit', async () => {
    const response = await invokeRoute(
      'post',
      '/deprovision-events/:eventId/compensate-orphan-deny',
      {
        params: { eventId: 'not-a-uuid' },
        body: { confirm: true, note: 'owner verified cleanup' },
        user: { id: 'admin-1', role: 'admin' },
      },
    )

    expect(response.statusCode).toBe(400)
    expect(response.body).toMatchObject({
      ok: false,
      error: {
        code: 'COMPENSATION_EVENT_ID_INVALID',
        message: 'eventId must be a UUID',
      },
    })
    expect(deprovisionMocks.compensateSupersededDenyGrant).not.toHaveBeenCalled()
    expect(auditMocks.auditLog).not.toHaveBeenCalled()
  })

  it('runs confirmed orphan deny compensation and audits only values-free metadata', async () => {
    deprovisionMocks.compensateSupersededDenyGrant.mockResolvedValue({
      eventId: COMPENSATION_EVENT_ID,
      effectId: 'effect-1',
      localUserId: 'user-1',
      compensationMode: 'orphan_deny_creation',
      grantRow: 'deleted',
      effectStatus: 'compensated',
      accessGeneration: 8,
      alreadyCompensated: false,
      adminUserId: 'admin-1',
      note: 'owner verified cleanup',
    })

    const response = await invokeRoute(
      'post',
      '/deprovision-events/:eventId/compensate-orphan-deny',
      {
        params: { eventId: COMPENSATION_EVENT_ID },
        body: { confirm: true, note: 'owner verified cleanup' },
        user: { id: 'admin-1', role: 'admin' },
      },
    )

    expect(response.statusCode).toBe(200)
    expect(deprovisionMocks.compensateSupersededDenyGrant).toHaveBeenCalledWith({
      eventId: COMPENSATION_EVENT_ID,
      adminUserId: 'admin-1',
      confirm: true,
      note: 'owner verified cleanup',
    })
    expect(auditMocks.auditLog).toHaveBeenCalledWith({
      actorId: 'admin-1',
      actorType: 'user',
      action: 'update',
      resourceType: 'directory-deprovision-event',
      resourceId: COMPENSATION_EVENT_ID,
      meta: {
        compensationMode: 'orphan_deny_creation',
        effectId: 'effect-1',
        localUserId: 'user-1',
        grantRow: 'deleted',
        alreadyCompensated: false,
        noteLength: 22,
      },
    })
    expect(JSON.stringify(auditMocks.auditLog.mock.calls[0])).not.toContain(
      'owner verified cleanup',
    )
  })

  it('lists integration-scoped events and rejects an unknown status before querying', async () => {
    deprovisionMocks.listDeprovisionEvents.mockResolvedValue([
      { id: 'event-1', status: 'applied' },
    ])
    deprovisionMocks.readDeprovisionRuntimeFlags.mockReturnValue({
      enabled: false,
      maxBatch: 25,
    })

    const listed = await invokeRoute(
      'get',
      '/integrations/:integrationId/deprovision-events',
      {
        params: { integrationId: DEPROVISION_INTEGRATION_ID },
        query: { status: 'applied', userId: 'user-1', limit: '10' },
        user: { id: 'admin-1', role: 'admin' },
      },
    )
    expect(listed.statusCode).toBe(200)
    expect(deprovisionMocks.listDeprovisionEvents).toHaveBeenCalledWith({
      integrationId: DEPROVISION_INTEGRATION_ID,
      localUserId: 'user-1',
      limit: 10,
      status: 'applied',
    })

    deprovisionMocks.listDeprovisionEvents.mockClear()
    const invalid = await invokeRoute(
      'get',
      '/integrations/:integrationId/deprovision-events',
      {
        params: { integrationId: DEPROVISION_INTEGRATION_ID },
        query: { status: 'open' },
        user: { id: 'admin-1', role: 'admin' },
      },
    )
    expect(invalid.statusCode).toBe(400)
    expect(invalid.body).toMatchObject({
      ok: false,
      error: { code: 'DEPROVISION_EVENT_STATUS_INVALID' },
    })
    expect(deprovisionMocks.listDeprovisionEvents).not.toHaveBeenCalled()
  })

  it('rejects malformed integration and event ids before calling deprovision services', async () => {
    const invalidIntegration = await invokeRoute(
      'get',
      '/integrations/:integrationId/deprovision-events',
      {
        params: { integrationId: 'not-a-uuid' },
        user: { id: 'admin-1', role: 'admin' },
      },
    )
    expect(invalidIntegration.statusCode).toBe(400)
    expect(invalidIntegration.body).toMatchObject({
      ok: false,
      error: { code: 'DEPROVISION_INTEGRATION_ID_INVALID' },
    })
    expect(deprovisionMocks.listDeprovisionEvents).not.toHaveBeenCalled()

    const invalidIntegrationQuery = await invokeRoute(
      'get',
      '/deprovision/events',
      {
        query: { integrationId: 'not-a-uuid' },
        user: { id: 'admin-1', role: 'admin' },
      },
    )
    expect(invalidIntegrationQuery.statusCode).toBe(400)
    expect(invalidIntegrationQuery.body).toMatchObject({
      ok: false,
      error: { code: 'DEPROVISION_INTEGRATION_ID_INVALID' },
    })
    expect(deprovisionMocks.listDeprovisionEvents).not.toHaveBeenCalled()

    for (const path of [
      '/deprovision-events/:eventId/effects',
      '/deprovision/events/:eventId/effects',
    ]) {
      const invalidEffects = await invokeRoute('get', path, {
        params: { eventId: 'not-a-uuid' },
        user: { id: 'admin-1', role: 'admin' },
      })
      expect(invalidEffects.statusCode).toBe(400)
      expect(invalidEffects.body).toMatchObject({
        ok: false,
        error: { code: 'DEPROVISION_EVENT_ID_INVALID' },
      })
    }
    expect(deprovisionMocks.listDeprovisionEffects).not.toHaveBeenCalled()

    const invalidRestore = await invokeRoute(
      'post',
      '/deprovision-events/:eventId/reactivate',
      {
        params: { eventId: 'not-a-uuid' },
        user: { id: 'admin-1', role: 'admin' },
      },
    )
    expect(invalidRestore.statusCode).toBe(400)
    expect(invalidRestore.body).toMatchObject({
      ok: false,
      error: { code: 'DEPROVISION_EVENT_ID_INVALID' },
    })
    expect(deprovisionMocks.restoreDeprovisionEvent).not.toHaveBeenCalled()
  })

  it('rejects a query integration id that contradicts the resource-scoped route', async () => {
    const response = await invokeRoute(
      'get',
      '/integrations/:integrationId/deprovision-events',
      {
        params: { integrationId: DEPROVISION_INTEGRATION_ID },
        query: { integrationId: '55555555-5555-4555-8555-555555555555' },
        user: { id: 'admin-1', role: 'admin' },
      },
    )

    expect(response.statusCode).toBe(400)
    expect(response.body).toMatchObject({
      ok: false,
      error: { code: 'DEPROVISION_INTEGRATION_ID_MISMATCH' },
    })
    expect(deprovisionMocks.listDeprovisionEvents).not.toHaveBeenCalled()
  })

  it.each(['', 'abc', '10.5', '0', '201'])(
    'rejects invalid deprovision event limit %j before querying',
    async (limit) => {
      const response = await invokeRoute(
        'get',
        '/integrations/:integrationId/deprovision-events',
        {
          params: { integrationId: DEPROVISION_INTEGRATION_ID },
          query: { limit },
          user: { id: 'admin-1', role: 'admin' },
        },
      )

      expect(response.statusCode).toBe(400)
      expect(response.body).toMatchObject({
        ok: false,
        error: { code: 'DEPROVISION_EVENT_LIMIT_INVALID' },
      })
      expect(deprovisionMocks.listDeprovisionEvents).not.toHaveBeenCalled()
    },
  )

  it('rejects a malformed deprovision preview integration id before querying', async () => {
    const response = await invokeRoute(
      'get',
      '/deprovision/preview/:userId',
      {
        params: { userId: 'user-1' },
        query: { integrationId: 'not-a-uuid' },
        user: { id: 'admin-1', role: 'admin' },
      },
    )

    expect(response.statusCode).toBe(400)
    expect(response.body).toMatchObject({
      ok: false,
      error: { code: 'DEPROVISION_INTEGRATION_ID_INVALID' },
    })
    expect(deprovisionMocks.previewDeprovisionForUser).not.toHaveBeenCalled()
  })

  it('does not expose database details from an unexpected preview failure', async () => {
    deprovisionMocks.previewDeprovisionForUser.mockRejectedValueOnce(
      Object.assign(
        new Error('invalid input syntax at localhost:5432 for private_table'),
        { code: '22P02' },
      ),
    )
    const response = await invokeRoute(
      'get',
      '/deprovision/preview/:userId',
      {
        params: { userId: 'user-1' },
        query: { integrationId: DEPROVISION_INTEGRATION_ID },
        user: { id: 'admin-1', role: 'admin' },
      },
    )

    expect(response.statusCode).toBe(500)
    expect(response.body).toMatchObject({
      error: { code: 'DEPROVISION_PREVIEW_FAILED', message: 'Preview failed' },
    })
    expect(JSON.stringify(response.body)).not.toMatch(
      /22P02|invalid input syntax|localhost|5432|private_table/i,
    )
  })

  it('does not expose database details from unexpected event, effect, or restore failures', async () => {
    const databaseError = Object.assign(
      new Error('duplicate key at localhost:5432 for private_table'),
      { code: '23505' },
    )
    deprovisionMocks.listDeprovisionEvents.mockRejectedValueOnce(databaseError)
    const eventsResponse = await invokeRoute(
      'get',
      '/integrations/:integrationId/deprovision-events',
      {
        params: { integrationId: DEPROVISION_INTEGRATION_ID },
        user: { id: 'admin-1', role: 'admin' },
      },
    )
    expect(eventsResponse.statusCode).toBe(500)
    expect(eventsResponse.body).toMatchObject({
      error: { code: 'DEPROVISION_EVENTS_FAILED', message: 'List events failed' },
    })

    deprovisionMocks.listDeprovisionEffects.mockRejectedValueOnce(databaseError)
    const effectsResponse = await invokeRoute(
      'get',
      '/deprovision-events/:eventId/effects',
      {
        params: { eventId: DEPROVISION_EVENT_ID },
        user: { id: 'admin-1', role: 'admin' },
      },
    )
    expect(effectsResponse.statusCode).toBe(500)
    expect(effectsResponse.body).toMatchObject({
      error: { code: 'DEPROVISION_EFFECTS_FAILED', message: 'List effects failed' },
    })

    deprovisionMocks.restoreDeprovisionEvent.mockRejectedValueOnce(databaseError)
    const restoreResponse = await invokeRoute(
      'post',
      '/deprovision-events/:eventId/reactivate',
      {
        params: { eventId: DEPROVISION_EVENT_ID },
        user: { id: 'admin-1', role: 'admin' },
      },
    )
    expect(restoreResponse.statusCode).toBe(500)
    expect(restoreResponse.body).toMatchObject({
      error: { code: 'DEPROVISION_RESTORE_FAILED', message: 'Restore failed' },
    })
    expect(JSON.stringify([
      eventsResponse.body,
      effectsResponse.body,
      restoreResponse.body,
    ])).not.toMatch(/23505|duplicate key|localhost|5432|private_table/i)
  })

  describe('an account that is busy', () => {
    const ACCOUNT = 'ac000000-0000-4000-8000-000000000001'
    const admin = { id: 'admin-1', role: 'admin' }
    const BUSY = {
      ok: false,
      error: { code: 'USER_ACCESS_BUSY', message: 'The account is busy; retry this change.', details: { retryable: true } },
    }
    // A batch that committed nothing is answered like the single route: by what its first item was refused with.
    const nothingDone = () => ({ succeeded: [], failed: [{ accountId: ACCOUNT, error: 'x' }], failedErrors: [new UserAccessDeadlineError()] })

    it.each([
      ['bind', () => directoryMocks.bindDirectoryAccount.mockRejectedValue(new UserAccessDeadlineError()),
        '/accounts/:accountId/bind', { params: { accountId: ACCOUNT }, body: { localUserRef: 'alpha@example.com' } }],
      ['admission', () => directoryMocks.admitDirectoryAccountUser.mockRejectedValue(new UserAccessDeadlineError()),
        '/accounts/:accountId/admit-user', { params: { accountId: ACCOUNT }, body: { name: '李青', email: 'liqing@example.com', mobile: '13900001234' } }],
      ['unbind', () => directoryMocks.unbindDirectoryAccount.mockRejectedValue(new UserAccessDeadlineError()),
        '/accounts/:accountId/unbind', { params: { accountId: ACCOUNT }, body: {} }],
      ['batch bind with nothing done', () => directoryMocks.batchBindDirectoryAccounts.mockResolvedValue(nothingDone()),
        '/accounts/batch-bind', { body: { bindings: [{ accountId: ACCOUNT, localUserRef: 'alpha@example.com' }] } }],
      ['batch admission with nothing done', () => directoryMocks.batchAdmitDirectoryAccountUsers.mockResolvedValue(nothingDone()),
        '/accounts/batch-admit-users', { body: { accountIds: [ACCOUNT] } }],
      ['batch unbind with nothing done', () => directoryMocks.batchUnbindDirectoryAccounts.mockResolvedValue(nothingDone()),
        '/accounts/batch-unbind', { body: { accountIds: [ACCOUNT] } }],
      ['restore of a deprovision event', () => deprovisionMocks.restoreDeprovisionEvent.mockRejectedValue(new UserAccessDeadlineError()),
        '/deprovision-events/:eventId/reactivate', { params: { eventId: DEPROVISION_EVENT_ID } }],
      ['compensation of a deprovision event', () => deprovisionMocks.compensateSupersededDenyGrant.mockRejectedValue(new UserAccessDeadlineError()),
        '/deprovision-events/:eventId/compensate-orphan-deny', { params: { eventId: COMPENSATION_EVENT_ID }, body: { confirm: true, note: 'owner verified cleanup' } }],
    ] as const)('%s is answered 409, busy and retryable, and is not audited', async (_what, arrange, path, request) => {
      arrange()

      const response = await invokeRoute('post', path, { ...request, user: admin })

      expect(response.statusCode).toBe(409)
      expect(response.body).toEqual(BUSY)
      expect(auditMocks.auditLog).not.toHaveBeenCalled()
    })

    it('a batch that did part of its items answers 200 and passes the busy item on with its code and its retry mark', async () => {
      directoryMocks.batchUnbindDirectoryAccounts.mockResolvedValue({
        succeeded: [{ account: { id: ACCOUNT, integrationId: 'd1000000-0000-4000-8000-000000000001', localUser: null }, previousLocalUser: null }],
        failed: [{ accountId: 'ac000000-0000-4000-8000-000000000002', error: 'The account is busy; retry this change.', code: 'USER_ACCESS_BUSY', retryable: true }],
        failedErrors: [new UserAccessDeadlineError()],
      })

      const response = await invokeRoute('post', '/accounts/batch-unbind', {
        body: { accountIds: [ACCOUNT, 'ac000000-0000-4000-8000-000000000002'] },
        user: admin,
      })

      expect(response.statusCode).toBe(200)
      expect((response.body as { data: { failed: unknown[] } }).data.failed).toEqual([
        { accountId: 'ac000000-0000-4000-8000-000000000002', error: 'The account is busy; retry this change.', code: 'USER_ACCESS_BUSY', retryable: true },
      ])
    })
  })

  describe('approval-card config (CFG-2)', () => {
    const CARD_STATUS = {
      integration: { id: 'd1000000-0000-4000-8000-000000000001', name: 'DingTalk CN', status: 'active' },
      linkSecret: { configured: true, source: 'stored', envOverrideActive: false, valuePrinted: false },
      publicAppUrl: { storedValue: 'https://app.example.com', source: 'stored', envOverrideActive: false },
    }

    it('admin-gates all three routes (403 for non-admin)', async () => {
      rbacMocks.isRbacAdmin.mockResolvedValue(false)
      for (const [method, path] of [
        ['get', '/integrations/:integrationId/approval-card-config'],
        ['post', '/integrations/:integrationId/approval-card-config/secret/generate'],
        ['put', '/integrations/:integrationId/approval-card-config'],
      ] as const) {
        const response = await invokeRoute(method, path, {
          params: { integrationId: 'd1000000-0000-4000-8000-000000000001' },
          user: { id: 'user-1' },
        })
        expect(response.statusCode).toBe(403)
      }
      expect(approvalCardConfigMocks.generateApprovalCardLinkSecret).not.toHaveBeenCalled()
      expect(approvalCardConfigMocks.getApprovalCardConfigStatus).not.toHaveBeenCalled()
      expect(approvalCardConfigMocks.saveApprovalCardPublicAppUrl).not.toHaveBeenCalled()
    })

    it('generates the secret with a redacted audit entry and never echoes a value', async () => {
      approvalCardConfigMocks.generateApprovalCardLinkSecret.mockResolvedValue(CARD_STATUS)

      const response = await invokeRoute('post', '/integrations/:integrationId/approval-card-config/secret/generate', {
        params: { integrationId: 'd1000000-0000-4000-8000-000000000001' },
        user: { id: 'admin-1', role: 'admin' },
      })

      expect(response.statusCode).toBe(200)
      expect(response.body).toMatchObject({ ok: true, data: { status: { linkSecret: { configured: true, valuePrinted: false } } } })
      // No 64-hex plaintext anywhere in the wire response.
      expect(JSON.stringify(response.body)).not.toMatch(/[0-9a-f]{64}/)
      expect(auditMocks.auditLog).toHaveBeenCalledWith(expect.objectContaining({
        resourceType: 'approval-card-config',
        meta: expect.objectContaining({ operation: 'generate_link_secret', valuePrinted: false }),
      }))
    })

    it('returns 404 for an unknown integration', async () => {
      approvalCardConfigMocks.generateApprovalCardLinkSecret.mockResolvedValue(null)
      const response = await invokeRoute('post', '/integrations/:integrationId/approval-card-config/secret/generate', {
        params: { integrationId: 'd1000000-0000-4000-8000-0000000000aa' },
        user: { id: 'admin-1', role: 'admin' },
      })
      expect(response.statusCode).toBe(404)
    })

    it('saves the public app URL and surfaces validation failures as 400', async () => {
      approvalCardConfigMocks.saveApprovalCardPublicAppUrl.mockResolvedValue(CARD_STATUS)
      const ok = await invokeRoute('put', '/integrations/:integrationId/approval-card-config', {
        params: { integrationId: 'd1000000-0000-4000-8000-000000000001' },
        body: { publicAppUrl: 'https://app.example.com' },
        user: { id: 'admin-1', role: 'admin' },
      })
      expect(ok.statusCode).toBe(200)
      expect(approvalCardConfigMocks.saveApprovalCardPublicAppUrl).toHaveBeenCalledWith('d1000000-0000-4000-8000-000000000001', 'https://app.example.com')

      approvalCardConfigMocks.saveApprovalCardPublicAppUrl.mockRejectedValue(new DingTalkConfigValidationError('publicAppUrl must use http or https'))
      const bad = await invokeRoute('put', '/integrations/:integrationId/approval-card-config', {
        params: { integrationId: 'd1000000-0000-4000-8000-000000000001' },
        body: { publicAppUrl: 'javascript:alert(1)' },
        user: { id: 'admin-1', role: 'admin' },
      })
      expect(bad.statusCode).toBe(400)
      // R-41: the typed validation sentence is the admin's feedback, shown as it is.
      expect(bad.body).toMatchObject({ ok: false, error: { code: 'APPROVAL_CARD_CONFIG_SAVE_FAILED', message: 'publicAppUrl must use http or https' } })
    })

    it('rejects a PUT missing publicAppUrl instead of silently clearing', async () => {
      const response = await invokeRoute('put', '/integrations/:integrationId/approval-card-config', {
        params: { integrationId: 'd1000000-0000-4000-8000-000000000001' },
        body: {},
        user: { id: 'admin-1', role: 'admin' },
      })
      expect(response.statusCode).toBe(400)
      expect(approvalCardConfigMocks.saveApprovalCardPublicAppUrl).not.toHaveBeenCalled()
    })
  })

  it('rejects unauthenticated requests', async () => {
    const response = await invokeRoute('get', '/integrations')
    expect(response.statusCode).toBe(401)
    expect(response.body).toMatchObject({
      ok: false,
      error: {
        code: 'UNAUTHENTICATED',
      },
    })
  })

  it('lists integrations for admin users', async () => {
    directoryMocks.listDirectoryIntegrations.mockResolvedValue([{ id: 'd1000000-0000-4000-8000-000000000001', name: 'DingTalk CN' }])

    const response = await invokeRoute('get', '/integrations', {
      user: { id: 'admin-1', role: 'admin' },
    })

    expect(response.statusCode).toBe(200)
    expect(directoryMocks.listDirectoryIntegrations).toHaveBeenCalledTimes(1)
    expect(response.body).toMatchObject({
      ok: true,
      data: { items: [{ id: 'd1000000-0000-4000-8000-000000000001', name: 'DingTalk CN' }] },
    })
  })

  it('returns DingTalk work notification runtime status without exposing values', async () => {
    workNotificationMocks.getDingTalkWorkNotificationRuntimeStatusFromStore.mockResolvedValue({
      configured: false,
      available: false,
      unavailableReason: 'missing_agent_id',
      source: 'directory_integration',
      integration: { id: 'd1000000-0000-4000-8000-000000000001', name: 'DingTalk CN', status: 'active', updatedAt: '2026-05-08T00:00:00.000Z' },
      requirements: {
        appKey: { configured: true, selectedKey: 'directory_integrations.config.appKey' },
        appSecret: { configured: true, selectedKey: 'directory_integrations.config.appSecret' },
        agentId: { configured: false, selectedKey: null },
        baseUrl: { configured: false, selectedKey: null },
      },
    })

    const response = await invokeRoute('get', '/dingtalk/work-notification', {
      query: { integrationId: 'd1000000-0000-4000-8000-000000000001' },
      user: { id: 'admin-1', role: 'admin' },
    })

    expect(response.statusCode).toBe(200)
    expect(workNotificationMocks.getDingTalkWorkNotificationRuntimeStatusFromStore).toHaveBeenCalledWith('d1000000-0000-4000-8000-000000000001')
    expect(JSON.stringify(response.body)).not.toContain('secret')
    expect(response.body).toMatchObject({
      ok: true,
      data: {
        status: {
          unavailableReason: 'missing_agent_id',
          integration: { id: 'd1000000-0000-4000-8000-000000000001' },
        },
      },
    })
  })

  it('tests DingTalk work notification Agent ID without persisting it', async () => {
    workNotificationMocks.testDingTalkWorkNotificationAgentId.mockResolvedValue({
      integration: { id: 'd1000000-0000-4000-8000-000000000001', name: 'DingTalk CN', status: 'active' },
      agentId: { configured: true, length: 9, valuePrinted: false, persisted: false },
      accessTokenVerified: true,
      notificationSent: false,
    })

    const payload = { integrationId: 'd1000000-0000-4000-8000-000000000001', agentId: '123456789' }
    const response = await invokeRoute('post', '/dingtalk/work-notification/test', {
      body: payload,
      user: { id: 'admin-1', role: 'admin' },
    })

    expect(response.statusCode).toBe(200)
    expect(workNotificationMocks.testDingTalkWorkNotificationAgentId).toHaveBeenCalledWith(payload)
    expect(response.body).toMatchObject({
      ok: true,
      data: {
        result: {
          agentId: { length: 9, valuePrinted: false },
          accessTokenVerified: true,
        },
      },
    })
  })

  // #4046 P3-2: send-tier failures (network error/timeout/5xx/malformed-2xx) on the actual test
  // send carry the transport's REAL isDingTalkOutcomeUnknown marker (imported unmocked from
  // dingtalk/client — this is the same discriminator production code runs, not a stand-in). Before
  // this fix both branches below folded into the same 400 DINGTALK_WORK_NOTIFICATION_TEST_FAILED
  // code, telling an admin their Agent ID is broken for a message that may have actually arrived.
  it('reports a distinct outcome-unknown code and a fixed message (no transport text) when the test send outcome is ambiguous', async () => {
    const sendError = Object.assign(new Error('DingTalk request timed out after 10000ms'), {
      outcomeUnknown: true,
    })
    workNotificationMocks.testDingTalkWorkNotificationAgentId.mockRejectedValue(sendError)

    const payload = { integrationId: 'd1000000-0000-4000-8000-000000000001', agentId: '123456789', recipientUserId: 'user-1' }
    const response = await invokeRoute('post', '/dingtalk/work-notification/test', {
      body: payload,
      user: { id: 'admin-1', role: 'admin' },
    })

    expect(response.statusCode).toBe(502)
    expect(response.body).toMatchObject({
      ok: false,
      error: {
        code: 'DINGTALK_TEST_SEND_OUTCOME_UNKNOWN',
      },
    })
    const message = (response.body as { error: { message: string } }).error.message
    // #6163 S6: the 502 body is a fixed sentence. The transport's own text (a timeout here; a socket
    // error would name the peer) goes to the log, never into a 5xx body.
    expect(message).toBe('DingTalk did not confirm the outcome. The test message may still have been delivered — check the test message on the device before retrying.')
    expect(message).not.toContain('timed out after 10000ms')
    expect(message.toLowerCase()).toContain('may still have been delivered')
    expect(message.toLowerCase()).toContain('check the test message on the device')
  })

  it('keeps the generic failure shape for a typed validation sentence (non-outcome-unknown) on the test send', async () => {
    workNotificationMocks.testDingTalkWorkNotificationAgentId.mockRejectedValue(
      new DingTalkConfigValidationError('DingTalk appSecret is required'),
    )

    const payload = { integrationId: 'd1000000-0000-4000-8000-000000000001', agentId: '123456789' }
    const response = await invokeRoute('post', '/dingtalk/work-notification/test', {
      body: payload,
      user: { id: 'admin-1', role: 'admin' },
    })

    expect(response.statusCode).toBe(400)
    expect(response.body).toMatchObject({
      ok: false,
      error: {
        code: 'DINGTALK_WORK_NOTIFICATION_TEST_FAILED',
        message: 'DingTalk appSecret is required',
      },
    })
  })

  // R-41: an untyped failure no longer reaches the body (it used to be echoed at 400), and a DingTalk rejection
  // shows only its errcode next to the route's fixed sentence — never DingTalk's errmsg.
  it('answers the fixed sentence for an untyped test-send failure and only the errcode for a DingTalk rejection', async () => {
    const payload = { integrationId: 'd1000000-0000-4000-8000-000000000001', agentId: '123456789' }

    workNotificationMocks.testDingTalkWorkNotificationAgentId.mockRejectedValue(
      new Error('MARKER_r41_routes connect ECONNREFUSED 192.0.2.10:443'),
    )
    const untyped = await invokeRoute('post', '/dingtalk/work-notification/test', { body: payload, user: { id: 'admin-1', role: 'admin' } })
    expect(untyped.statusCode).toBe(400)
    expect(untyped.body).toMatchObject({
      ok: false,
      error: { code: 'DINGTALK_WORK_NOTIFICATION_TEST_FAILED', message: 'Failed to test DingTalk work notification Agent ID' },
    })
    expect(JSON.stringify(untyped.body)).not.toContain('MARKER_r41')

    workNotificationMocks.testDingTalkWorkNotificationAgentId.mockRejectedValue(
      new DingTalkBusinessError('MARKER_r41_routes invalid agentid from 192.0.2.11', { errcode: 40056, errmsg: 'MARKER_r41_routes invalid agentid from 192.0.2.11' }),
    )
    const rejected = await invokeRoute('post', '/dingtalk/work-notification/test', { body: payload, user: { id: 'admin-1', role: 'admin' } })
    expect(rejected.statusCode).toBe(400)
    expect(rejected.body).toMatchObject({
      ok: false,
      error: {
        code: 'DINGTALK_WORK_NOTIFICATION_TEST_FAILED',
        message: 'Failed to test DingTalk work notification Agent ID: DingTalk rejected the request (errcode 40056)',
      },
    })
    expect(JSON.stringify(rejected.body)).not.toContain('MARKER_r41')
    expect(JSON.stringify(rejected.body)).not.toContain('192.0.2')
  })

  it('saves DingTalk work notification Agent ID and writes a redacted audit entry', async () => {
    workNotificationMocks.saveDingTalkWorkNotificationAgentId.mockResolvedValue({
      integration: { id: 'd1000000-0000-4000-8000-000000000001', name: 'DingTalk CN', status: 'active' },
      agentId: { configured: true, length: 9, valuePrinted: false, persisted: false },
      accessTokenVerified: true,
      notificationSent: false,
      saved: true,
      status: {
        configured: true,
        available: true,
        unavailableReason: null,
      },
    })

    const payload = { integrationId: 'd1000000-0000-4000-8000-000000000001', agentId: '123456789' }
    const response = await invokeRoute('put', '/dingtalk/work-notification', {
      body: payload,
      user: { id: 'admin-1', role: 'admin' },
    })

    expect(response.statusCode).toBe(200)
    expect(workNotificationMocks.saveDingTalkWorkNotificationAgentId).toHaveBeenCalledWith(payload)
    expect(auditMocks.auditLog).toHaveBeenCalledWith(expect.objectContaining({
      action: 'update',
      resourceType: 'dingtalk-work-notification-config',
      resourceId: 'd1000000-0000-4000-8000-000000000001',
      meta: expect.objectContaining({
        agentIdLength: 9,
        agentIdValuePrinted: false,
      }),
    }))
    expect(JSON.stringify(auditMocks.auditLog.mock.calls)).not.toContain('123456789')
  })

  describe('POST /dingtalk/work-notification/verify (explicit integration verification)', () => {
    const VERIFY_PATH = '/dingtalk/work-notification/verify'
    const INTEGRATION_ID = 'd1000000-0000-4000-8000-000000000001'
    const ADMIN = { id: 'admin-1', role: 'admin' }
    const SECRET_LABEL = 'row-app-secret-label'
    const verifyReport = () => ({
      integrationId: INTEGRATION_ID,
      integration: { id: INTEGRATION_ID, name: 'DingTalk CN', status: 'active', updatedAt: '2026-05-08T00:00:00.000Z' },
      requestedLevel: 'token',
      reachedLevel: 'config',
      passed: false,
      scope: { proves: 'p', doesNotProve: 'd' },
      resolution: {
        source: 'integration',
        appKey: { configured: true, length: 12, valuePrinted: false },
        appSecret: { configured: true, valuePrinted: false },
        agentId: { configured: true, length: 6, valuePrinted: false },
        baseUrl: { configured: false, parseable: null },
        environment: { appKey: false, appSecret: false, agentId: false, baseUrl: false },
      },
      accessToken: { verified: false, cacheBypassed: true, valuePrinted: false },
      notification: { attempted: false, accepted: false, recipientUserIdLength: null, verificationRunId: null },
      // A token-level failure: a gettoken was requested (cacheBypassed true) and refused.
      failure: { level: 'token', code: 'token_rejected', message: 'Access token was not obtained: DingTalk rejected the request (errcode 40001)', providerCode: 40001, providerCodeKind: 'errcode' },
    })

    it('refuses a non-admin before anything runs (401 without a user, 403 for a non-admin)', async () => {
      rbacMocks.isRbacAdmin.mockResolvedValue(false)
      const anonymous = await invokeRoute('post', VERIFY_PATH, { body: { integrationId: INTEGRATION_ID, level: 'config' } })
      expect(anonymous.statusCode).toBe(401)
      const nonAdmin = await invokeRoute('post', VERIFY_PATH, { body: { integrationId: INTEGRATION_ID, level: 'config' }, user: { id: 'u-1', role: 'user' } })
      expect(nonAdmin.statusCode).toBe(403)
      expect(workNotificationVerifyMocks.verifyDingTalkWorkNotificationIntegration).not.toHaveBeenCalled()
      expect(auditMocks.auditLog).not.toHaveBeenCalled()
    })

    it.each([
      ['missing', {}],
      ['blank', { integrationId: '   ' }],
      ['not a uuid', { integrationId: 'dir-1' }],
      ['not a string', { integrationId: 42 }],
    ])('answers 400 DIRECTORY_INTEGRATION_ID_INVALID for an integrationId that is %s — no "preferred integration" fallback', async (_label, body) => {
      const response = await invokeRoute('post', VERIFY_PATH, { body: { ...body, level: 'config' }, user: ADMIN })
      expect(response.statusCode).toBe(400)
      expect(response.body).toMatchObject({ ok: false, error: { code: 'DIRECTORY_INTEGRATION_ID_INVALID', message: 'integrationId must be a UUID' } })
      expect(workNotificationVerifyMocks.verifyDingTalkWorkNotificationIntegration).not.toHaveBeenCalled()
    })

    it('passes the level through exactly as given: the route does not normalise it (the module decides)', async () => {
      workNotificationVerifyMocks.verifyDingTalkWorkNotificationIntegration.mockResolvedValue(verifyReport())
      await invokeRoute('post', VERIFY_PATH, { body: { integrationId: INTEGRATION_ID, level: ' SEND ' }, user: ADMIN })
      expect(workNotificationVerifyMocks.verifyDingTalkWorkNotificationIntegration).toHaveBeenCalledWith(
        expect.objectContaining({ level: ' SEND ' }),
      )
    })

    it('answers the report at 200 (failure included) and records a values-free audit entry', async () => {
      workNotificationVerifyMocks.verifyDingTalkWorkNotificationIntegration.mockResolvedValue(verifyReport())

      const response = await invokeRoute('post', VERIFY_PATH, {
        body: { integrationId: ` ${INTEGRATION_ID} `, level: 'token', recipientUserId: 'user-1', appSecret: SECRET_LABEL },
        user: ADMIN,
      })

      expect(response.statusCode).toBe(200)
      expect(workNotificationVerifyMocks.verifyDingTalkWorkNotificationIntegration).toHaveBeenCalledTimes(1)
      // Trimmed id, the level and the recipient as given — and nothing else from the body.
      expect(workNotificationVerifyMocks.verifyDingTalkWorkNotificationIntegration).toHaveBeenCalledWith({
        integrationId: INTEGRATION_ID,
        level: 'token',
        recipientUserId: 'user-1',
      })
      expect(response.body).toEqual({ ok: true, data: { result: verifyReport() } })
      expect(auditMocks.auditLog).toHaveBeenCalledTimes(1)
      expect(auditMocks.auditLog).toHaveBeenCalledWith({
        actorId: 'admin-1',
        actorType: 'user',
        action: 'verify',
        resourceType: 'dingtalk-work-notification-verification',
        resourceId: INTEGRATION_ID,
        meta: {
          integrationId: INTEGRATION_ID,
          integrationName: 'DingTalk CN',
          requestedLevel: 'token',
          reachedLevel: 'config',
          passed: false,
          failureLevel: 'token',
          failureCode: 'token_rejected',
          source: 'integration',
          agentIdLength: 6,
          agentIdValuePrinted: false,
          accessTokenVerified: false,
          notificationAttempted: false,
          notificationAccepted: false,
          verificationRunId: null,
          recipientUserId: null,
        },
      })
      expect(JSON.stringify(auditMocks.auditLog.mock.calls)).not.toContain(SECRET_LABEL)
    })

    it('a typed input sentence from the verifier answers 400 with that sentence; an untyped failure answers the fixed sentence with the text logged only', async () => {
      workNotificationVerifyMocks.verifyDingTalkWorkNotificationIntegration.mockRejectedValue(
        new DingTalkConfigValidationError('level must be one of config, token, send'),
      )
      const typed = await invokeRoute('post', VERIFY_PATH, { body: { integrationId: INTEGRATION_ID, level: 'all' }, user: ADMIN })
      expect(typed.statusCode).toBe(400)
      expect(typed.body).toMatchObject({
        ok: false,
        error: { code: 'DINGTALK_WORK_NOTIFICATION_VERIFY_FAILED', message: 'level must be one of config, token, send' },
      })

      workNotificationVerifyMocks.verifyDingTalkWorkNotificationIntegration.mockRejectedValue(
        new Error('MARKER_verify relation "directory_integrations" does not exist at 192.0.2.12:5432'),
      )
      const untyped = await invokeRoute('post', VERIFY_PATH, { body: { integrationId: INTEGRATION_ID, level: 'config' }, user: ADMIN })
      expect(untyped.statusCode).toBe(400)
      expect(untyped.body).toEqual({
        ok: false,
        error: { code: 'DINGTALK_WORK_NOTIFICATION_VERIFY_FAILED', message: 'Failed to verify DingTalk work notification integration', details: undefined },
      })
      expect(JSON.stringify(untyped.body)).not.toContain('MARKER_verify')
      expect(JSON.stringify(untyped.body)).not.toContain('192.0.2')
      expect(auditMocks.auditLog).not.toHaveBeenCalled()
    })
  })

  it('refreshes scheduler state after creating an integration', async () => {
    directoryMocks.createDirectoryIntegration.mockResolvedValue({ id: 'd1000000-0000-4000-8000-000000000001', name: 'DingTalk CN' })

    const payload = {
      name: 'DingTalk CN',
      corpId: 'dingcorp',
      appKey: 'ding-app-key',
      appSecret: 'secret',
      syncEnabled: true,
      scheduleCron: '*/15 * * * *',
      memberGroupDefaultRoleIds: ['crm_user'],
      memberGroupDefaultNamespaces: ['crm'],
    }

    const response = await invokeRoute('post', '/integrations', {
      body: payload,
      user: { id: 'admin-1', role: 'admin' },
    })

    expect(response.statusCode).toBe(200)
    expect(directoryMocks.createDirectoryIntegration).toHaveBeenCalledWith(payload, { actorId: 'admin-1' })
    expect(schedulerMocks.refreshDirectoryIntegrationSchedule).toHaveBeenCalledWith('d1000000-0000-4000-8000-000000000001')
  })

  it('refreshes scheduler state after updating an integration', async () => {
    directoryMocks.updateDirectoryIntegration.mockResolvedValue({ id: 'd1000000-0000-4000-8000-000000000001', name: 'DingTalk CN' })
    // Owner P2: a cron-only PUT omits `scheduleTimezone`, which means "keep the saved zone" — so the
    // route must READ that zone to validate the cron in the zone it will actually run in. It no longer
    // guesses UTC, so the saved config has to be readable.
    directoryMocks.getDirectorySyncScheduleSnapshot.mockResolvedValue({ integrationId: 'd1000000-0000-4000-8000-000000000001', scheduleTimezone: null })

    const payload = {
      name: 'DingTalk CN',
      scheduleCron: '*/10 * * * *',
      syncEnabled: true,
      memberGroupDefaultRoleIds: ['crm_user'],
      memberGroupDefaultNamespaces: ['crm'],
    }

    const response = await invokeRoute('put', '/integrations/:integrationId', {
      params: { integrationId: 'd1000000-0000-4000-8000-000000000001' },
      body: payload,
      user: { id: 'admin-1', role: 'admin' },
    })

    expect(response.statusCode).toBe(200)
    expect(directoryMocks.updateDirectoryIntegration).toHaveBeenCalledWith('d1000000-0000-4000-8000-000000000001', payload, { actorId: 'admin-1' })
    expect(schedulerMocks.refreshDirectoryIntegrationSchedule).toHaveBeenCalledWith('d1000000-0000-4000-8000-000000000001')
  })

  // Roadmap §7.8 "Validate cron at save time". Before this, `scheduleCron` flowed straight into the DB with
  // no validator anywhere on the create/update path; an invalid expression was only ever discovered later,
  // silently, inside `directory-sync-scheduler.ts`'s catch-and-`logger.warn` around `scheduler.schedule()`.
  describe('schedule_cron save-time validation (roadmap §7.8)', () => {
    const basePayload = {
      name: 'DingTalk CN',
      corpId: 'dingcorp',
      appKey: 'ding-app-key',
      appSecret: 'secret',
      syncEnabled: true,
      memberGroupDefaultRoleIds: ['crm_user'],
      memberGroupDefaultNamespaces: ['crm'],
    }

    it('rejects an invalid schedule_cron on create with 400 and never calls createDirectoryIntegration', async () => {
      const response = await invokeRoute('post', '/integrations', {
        body: { ...basePayload, scheduleCron: 'not a cron' },
        user: { id: 'admin-1', role: 'admin' },
      })

      expect(response.statusCode).toBe(400)
      expect(response.body).toMatchObject({
        ok: false,
        error: { code: 'DIRECTORY_SCHEDULE_CRON_INVALID' },
      })
      expect(directoryMocks.createDirectoryIntegration).not.toHaveBeenCalled()
      expect(schedulerMocks.refreshDirectoryIntegrationSchedule).not.toHaveBeenCalled()
    })

    it('rejects a day-impossible schedule_cron on create (Feb 30th parses per-field but can never occur)', async () => {
      const response = await invokeRoute('post', '/integrations', {
        body: { ...basePayload, scheduleCron: '0 0 30 2 *' },
        user: { id: 'admin-1', role: 'admin' },
      })

      expect(response.statusCode).toBe(400)
      expect(response.body).toMatchObject({ error: { code: 'DIRECTORY_SCHEDULE_CRON_INVALID' } })
      expect(directoryMocks.createDirectoryIntegration).not.toHaveBeenCalled()
    })

    it('rejects a day-of-month + day-of-week combo that can never occur under AND-semantics (0 0 30 2 1)', async () => {
      // This is the exact case that ruled out reusing the multitable automation scheduler's cron parser:
      // that parser's OR-semantics treats "any Monday in February" as reachable and would have accepted
      // this, while the directory sync scheduler's actual runtime parser (SimpleCronExpression) ANDs every
      // field — day-of-month 30 AND day-of-week Monday can never both hold in February, so it never fires.
      const response = await invokeRoute('post', '/integrations', {
        body: { ...basePayload, scheduleCron: '0 0 30 2 1' },
        user: { id: 'admin-1', role: 'admin' },
      })

      expect(response.statusCode).toBe(400)
      expect(response.body).toMatchObject({ error: { code: 'DIRECTORY_SCHEDULE_CRON_INVALID' } })
      expect(directoryMocks.createDirectoryIntegration).not.toHaveBeenCalled()
    })

    it('rejects an invalid schedule_cron on update with 400 and never calls updateDirectoryIntegration', async () => {
      const response = await invokeRoute('put', '/integrations/:integrationId', {
        params: { integrationId: 'd1000000-0000-4000-8000-000000000001' },
        body: { name: 'DingTalk CN', scheduleCron: '60 25 * * *' },
        user: { id: 'admin-1', role: 'admin' },
      })

      expect(response.statusCode).toBe(400)
      expect(response.body).toMatchObject({
        ok: false,
        error: { code: 'DIRECTORY_SCHEDULE_CRON_INVALID' },
      })
      expect(directoryMocks.updateDirectoryIntegration).not.toHaveBeenCalled()
      expect(schedulerMocks.refreshDirectoryIntegrationSchedule).not.toHaveBeenCalled()
    })

    // Review P3-3: cron reachability is NOT timezone-invariant, so the save gate must validate the cron
    // in the zone it will actually RUN in. `30 2 8 3 *` = 02:30 on Mar 8. In America/New_York, 2026-03-08
    // is the DST spring-forward Sunday — 02:00–03:00 local does not exist that day — so the expression can
    // never fire; in Asia/Shanghai (no DST) the same expression is perfectly reachable. Same cron, opposite
    // verdicts: reachability depends on the zone.
    //
    // The clock MUST be pinned: `hasNext()` scans forward from "now" for ~a year, and this cron has exactly
    // ONE candidate in that window. Which March 8 that is decides the answer (DST moves each year — it is
    // the 2nd Sunday of March), so an unpinned clock makes this pass or fail depending on the wall date.
    // That is not a hypothetical: the first draft of this test failed for exactly that reason.
    const DST_GAP_CLOCK = new Date('2026-01-15T00:00:00.000Z') // next Mar 8 = 2026-03-08 = the DST gap day

    it('P3-3: a cron UNREACHABLE in the configured zone is REJECTED at save time (not silently accepted and never run)', async () => {
      // RED-before (validate the cron with a hardcoded 'UTC' as the gate used to): this saves with 200 and
      // the scheduler then silently drops it forever — the exact failure this gate exists to prevent,
      // arriving via the timezone instead of via a mismatched parser.
      vi.useFakeTimers()
      vi.setSystemTime(DST_GAP_CLOCK)
      try {
        const response = await invokeRoute('post', '/integrations', {
          body: { name: 'DingTalk US', scheduleCron: '30 2 8 3 *', scheduleTimezone: 'America/New_York' },
          user: { id: 'admin-1', role: 'admin' },
        })

        expect(response.statusCode).toBe(400)
        expect(response.body).toMatchObject({
          ok: false,
          error: { code: 'DIRECTORY_SCHEDULE_CRON_INVALID' },
        })
        expect(directoryMocks.createDirectoryIntegration).not.toHaveBeenCalled()
      } finally {
        vi.useRealTimers()
      }
    })

    it('P3-3 CONTROL: the SAME cron is ACCEPTED for a zone where it IS reachable — the gate rejects the unreachable expression, not every expression', async () => {
      // Load-bearing positive control. Without it, the rejection above could equally mean "the gate rejects
      // everything", and the suite would stay green even if the save gate were broken shut.
      vi.useFakeTimers()
      vi.setSystemTime(DST_GAP_CLOCK)
      try {
        directoryMocks.createDirectoryIntegration.mockResolvedValue({ id: 'dir-tz-ok', name: 'DingTalk CN' })
        const response = await invokeRoute('post', '/integrations', {
          body: { name: 'DingTalk CN', scheduleCron: '30 2 8 3 *', scheduleTimezone: 'Asia/Shanghai' },
          user: { id: 'admin-1', role: 'admin' },
        })

        expect(response.statusCode).toBe(200)
        expect(directoryMocks.createDirectoryIntegration).toHaveBeenCalled()
      } finally {
        vi.useRealTimers()
      }
    })

    // ─── owner review P2 (2026-07-12): PUT must decide by FIELD PRESENCE, and must never GUESS ──────
    //
    // An earlier revision collapsed "key absent" and "key present but empty" into one `''`, so:
    //   * `scheduleTimezone: ''` (an explicit CLEAR) was read as absent → the cron was validated against
    //     the OLD saved zone while the write cleared the zone to UTC. Validated in one zone, saved in another.
    //   * when the saved zone could not be read it silently GUESSED UTC → a cron that can never fire in the
    //     zone actually being PRESERVED could sail through the gate.

    it('P2: an explicit CLEAR (scheduleTimezone: "") validates the cron against UTC — the zone that will actually be SAVED, not the old one', async () => {
      // The saved zone is Asia/Shanghai; the body clears it. `30 2 8 3 *` is reachable in Shanghai but,
      // at this clock, is a normal reachable time in UTC too — so use the DST-gap clock and a zone pair
      // where the verdicts differ: cleared ⇒ UTC ⇒ must NOT be validated against the stale Shanghai value.
      directoryMocks.getDirectorySyncScheduleSnapshot.mockResolvedValue({ integrationId: 'd1000000-0000-4000-8000-000000000001', scheduleTimezone: 'Asia/Shanghai' })
      directoryMocks.updateDirectoryIntegration.mockResolvedValue({ id: 'd1000000-0000-4000-8000-000000000001', name: 'DingTalk CN' })

      const response = await invokeRoute('put', '/integrations/:integrationId', {
        params: { integrationId: 'd1000000-0000-4000-8000-000000000001' },
        body: { name: 'DingTalk CN', scheduleCron: '*/10 * * * *', scheduleTimezone: '' },
        user: { id: 'admin-1', role: 'admin' },
      })

      // RED-before: the empty string was treated as "absent", so the saved Asia/Shanghai zone was read
      // back and used to validate a cron that would actually be persisted as UTC.
      expect(response.statusCode).toBe(200)
      expect(directoryMocks.getDirectorySyncScheduleSnapshot).not.toHaveBeenCalled()
    })

    it('P2: when the saved timezone CANNOT be read, a cron-only PUT is REFUSED (503) — never validated against a guessed UTC', async () => {
      // Absent key ⇒ the saved zone is preserved ⇒ we must know it to validate the cron honestly.
      // RED-before: this fell back to '' (UTC) and could pass a cron that never fires in the kept zone.
      directoryMocks.getDirectorySyncScheduleSnapshot.mockRejectedValue(new Error('db down'))

      const response = await invokeRoute('put', '/integrations/:integrationId', {
        params: { integrationId: 'd1000000-0000-4000-8000-000000000001' },
        body: { name: 'DingTalk CN', scheduleCron: '*/10 * * * *' },
        user: { id: 'admin-1', role: 'admin' },
      })

      expect(response.statusCode).toBe(503)
      expect(response.body).toMatchObject({ ok: false, error: { code: 'DIRECTORY_SCHEDULE_CONFIG_UNREADABLE' } })
      expect(directoryMocks.updateDirectoryIntegration).not.toHaveBeenCalled()
    })

    it('P2: a STRUCTURALLY invalid cron is 400 without any timezone lookup — broken in every zone, so a DB hiccup must not turn it into a 503', async () => {
      directoryMocks.getDirectorySyncScheduleSnapshot.mockRejectedValue(new Error('db down'))

      const response = await invokeRoute('put', '/integrations/:integrationId', {
        params: { integrationId: 'd1000000-0000-4000-8000-000000000001' },
        body: { name: 'DingTalk CN', scheduleCron: '60 25 * * *' },
        user: { id: 'admin-1', role: 'admin' },
      })

      expect(response.statusCode).toBe(400)
      expect(response.body).toMatchObject({ ok: false, error: { code: 'DIRECTORY_SCHEDULE_CRON_INVALID' } })
      expect(directoryMocks.getDirectorySyncScheduleSnapshot).not.toHaveBeenCalled()
      expect(directoryMocks.updateDirectoryIntegration).not.toHaveBeenCalled()
    })

    it('accepts a valid schedule_cron on create and passes it through unmodified', async () => {
      directoryMocks.createDirectoryIntegration.mockResolvedValue({ id: 'd1000000-0000-4000-8000-000000000001', name: 'DingTalk CN' })

      const payload = { ...basePayload, scheduleCron: '0 2 * * *' }
      const response = await invokeRoute('post', '/integrations', {
        body: payload,
        user: { id: 'admin-1', role: 'admin' },
      })

      expect(response.statusCode).toBe(200)
      expect(directoryMocks.createDirectoryIntegration).toHaveBeenCalledWith(payload, { actorId: 'admin-1' })
    })

    it.each([
      ['undefined (key omitted)', undefined],
      ['null', null],
      ['empty string', ''],
      ['whitespace only', '   '],
    ])('allows %s schedule_cron on create (= no schedule) without invoking the validator gate', async (_label, scheduleCron) => {
      directoryMocks.createDirectoryIntegration.mockResolvedValue({ id: 'd1000000-0000-4000-8000-000000000001', name: 'DingTalk CN' })

      const payload: Record<string, unknown> = { ...basePayload }
      if (scheduleCron !== undefined) payload.scheduleCron = scheduleCron

      const response = await invokeRoute('post', '/integrations', {
        body: payload,
        user: { id: 'admin-1', role: 'admin' },
      })

      expect(response.statusCode).toBe(200)
      expect(directoryMocks.createDirectoryIntegration).toHaveBeenCalledWith(payload, { actorId: 'admin-1' })
    })

    it('allows an empty schedule_cron on update (= clears the schedule)', async () => {
      directoryMocks.updateDirectoryIntegration.mockResolvedValue({ id: 'd1000000-0000-4000-8000-000000000001', name: 'DingTalk CN' })

      const payload = { name: 'DingTalk CN', scheduleCron: '' }
      const response = await invokeRoute('put', '/integrations/:integrationId', {
        params: { integrationId: 'd1000000-0000-4000-8000-000000000001' },
        body: payload,
        user: { id: 'admin-1', role: 'admin' },
      })

      expect(response.statusCode).toBe(200)
      expect(directoryMocks.updateDirectoryIntegration).toHaveBeenCalledWith('d1000000-0000-4000-8000-000000000001', payload, { actorId: 'admin-1' })
    })
  })

  // Roadmap §7.8 "Add timezone support". Mirrors the schedule_cron save-time gate above: an invalid IANA
  // zone must be REJECTED at the write boundary rather than silently degrading to UTC at runtime.
  describe('schedule_timezone save-time validation (roadmap §7.8)', () => {
    const basePayload = {
      name: 'DingTalk CN',
      corpId: 'dingcorp',
      appKey: 'ding-app-key',
      appSecret: 'secret',
      syncEnabled: true,
      memberGroupDefaultRoleIds: ['crm_user'],
      memberGroupDefaultNamespaces: ['crm'],
    }

    it('rejects an invalid scheduleTimezone on create with 400 and never calls createDirectoryIntegration', async () => {
      const response = await invokeRoute('post', '/integrations', {
        body: { ...basePayload, scheduleTimezone: 'Not/AZone' },
        user: { id: 'admin-1', role: 'admin' },
      })

      expect(response.statusCode).toBe(400)
      expect(response.body).toMatchObject({
        ok: false,
        error: { code: 'DIRECTORY_SCHEDULE_TIMEZONE_INVALID' },
      })
      expect(directoryMocks.createDirectoryIntegration).not.toHaveBeenCalled()
      expect(schedulerMocks.refreshDirectoryIntegrationSchedule).not.toHaveBeenCalled()
    })

    it('rejects a made-up but plausible-looking zone (not a real IANA identifier) on create', async () => {
      const response = await invokeRoute('post', '/integrations', {
        body: { ...basePayload, scheduleTimezone: 'Mars/OlympusMons' },
        user: { id: 'admin-1', role: 'admin' },
      })

      expect(response.statusCode).toBe(400)
      expect(response.body).toMatchObject({ error: { code: 'DIRECTORY_SCHEDULE_TIMEZONE_INVALID' } })
      expect(directoryMocks.createDirectoryIntegration).not.toHaveBeenCalled()
    })

    it('rejects an invalid scheduleTimezone on update with 400 and never calls updateDirectoryIntegration', async () => {
      const response = await invokeRoute('put', '/integrations/:integrationId', {
        params: { integrationId: 'd1000000-0000-4000-8000-000000000001' },
        body: { name: 'DingTalk CN', scheduleTimezone: 'Mars/OlympusMons' },
        user: { id: 'admin-1', role: 'admin' },
      })

      expect(response.statusCode).toBe(400)
      expect(response.body).toMatchObject({
        ok: false,
        error: { code: 'DIRECTORY_SCHEDULE_TIMEZONE_INVALID' },
      })
      expect(directoryMocks.updateDirectoryIntegration).not.toHaveBeenCalled()
      expect(schedulerMocks.refreshDirectoryIntegrationSchedule).not.toHaveBeenCalled()
    })

    it('accepts a valid IANA zone on create and passes it through unmodified', async () => {
      directoryMocks.createDirectoryIntegration.mockResolvedValue({ id: 'd1000000-0000-4000-8000-000000000001', name: 'DingTalk CN' })

      const payload = { ...basePayload, scheduleCron: '0 2 * * *', scheduleTimezone: 'Asia/Shanghai' }
      const response = await invokeRoute('post', '/integrations', {
        body: payload,
        user: { id: 'admin-1', role: 'admin' },
      })

      expect(response.statusCode).toBe(200)
      expect(directoryMocks.createDirectoryIntegration).toHaveBeenCalledWith(payload, { actorId: 'admin-1' })
    })

    it.each([
      ['undefined (key omitted)', undefined],
      ['null', null],
      ['empty string', ''],
      ['whitespace only', '   '],
      ["'UTC'", 'UTC'],
      ["'Etc/UTC'", 'Etc/UTC'],
    ])('allows %s scheduleTimezone on create (= default UTC) without invoking the validator rejection', async (_label, scheduleTimezone) => {
      directoryMocks.createDirectoryIntegration.mockResolvedValue({ id: 'd1000000-0000-4000-8000-000000000001', name: 'DingTalk CN' })

      const payload: Record<string, unknown> = { ...basePayload }
      if (scheduleTimezone !== undefined) payload.scheduleTimezone = scheduleTimezone

      const response = await invokeRoute('post', '/integrations', {
        body: payload,
        user: { id: 'admin-1', role: 'admin' },
      })

      expect(response.statusCode).toBe(200)
      expect(directoryMocks.createDirectoryIntegration).toHaveBeenCalledWith(payload, { actorId: 'admin-1' })
    })

    it('allows an empty scheduleTimezone on update (= clears to the default)', async () => {
      directoryMocks.updateDirectoryIntegration.mockResolvedValue({ id: 'd1000000-0000-4000-8000-000000000001', name: 'DingTalk CN' })

      const payload = { name: 'DingTalk CN', scheduleTimezone: '' }
      const response = await invokeRoute('put', '/integrations/:integrationId', {
        params: { integrationId: 'd1000000-0000-4000-8000-000000000001' },
        body: payload,
        user: { id: 'admin-1', role: 'admin' },
      })

      expect(response.statusCode).toBe(200)
      expect(directoryMocks.updateDirectoryIntegration).toHaveBeenCalledWith('d1000000-0000-4000-8000-000000000001', payload, { actorId: 'admin-1' })
    })
  })

  it('delegates sync to the directory service and returns its payload', async () => {
    directoryMocks.syncDirectoryIntegration.mockResolvedValue({
      integration: { id: 'd1000000-0000-4000-8000-000000000001', name: 'DingTalk CN' },
      run: { id: 'run-1', status: 'completed' },
      autoAdmissionOnboardingPackets: [
        {
          userId: 'user-1',
          name: '林岚',
          email: null,
          username: 'dt_linlan_12345678',
          mobile: '13900001234',
          temporaryPassword: 'Tmp-123',
          onboarding: {
            accountLabel: 'dt_linlan_12345678',
            acceptInviteUrl: '',
            inviteMessage: '账号：dt_linlan_12345678',
          },
        },
      ],
    })

    const response = await invokeRoute('post', '/integrations/:integrationId/sync', {
      params: { integrationId: 'd1000000-0000-4000-8000-000000000001' },
      user: { id: 'admin-1', role: 'admin' },
    })

    expect(response.statusCode).toBe(200)
    expect(directoryMocks.syncDirectoryIntegration).toHaveBeenCalledWith('d1000000-0000-4000-8000-000000000001', 'admin-1')
    expect(response.body).toMatchObject({
      ok: true,
      data: {
        integration: { id: 'd1000000-0000-4000-8000-000000000001' },
        run: { id: 'run-1', status: 'completed' },
        autoAdmissionOnboardingPackets: [
          {
            userId: 'user-1',
            username: 'dt_linlan_12345678',
            temporaryPassword: 'Tmp-123',
          },
        ],
      },
    })
  })

  // DT-OPS-02: async is opt-in precisely because the synchronous response carries the
  // auto-admission onboarding packets (one-time temporary passwords, never persisted).
  // A default 202 would silently throw them away — the test above pins that.
  it('answers 202 with the runId when async is requested, without waiting for the pull', async () => {
    let resolveSync: (value: unknown) => void = () => {}
    directoryMocks.syncDirectoryIntegration.mockImplementation(
      (_id: string, _actor: string, _source: string, hooks: { onRunStarted?: (runId: string) => void }) => {
        // The run row exists; the DingTalk walk has not finished (and never does here).
        hooks?.onRunStarted?.('run-async-1')
        return new Promise((resolve) => { resolveSync = resolve })
      },
    )

    const response = await invokeRoute('post', '/integrations/:integrationId/sync', {
      params: { integrationId: 'd1000000-0000-4000-8000-000000000001' },
      body: { async: true },
      user: { id: 'admin-1', role: 'admin' },
    })

    expect(response.statusCode).toBe(202)
    expect(response.body).toMatchObject({ ok: true, data: { accepted: true, runId: 'run-async-1', integrationId: 'd1000000-0000-4000-8000-000000000001' } })
    // The request returned while the sync is still in flight.
    resolveSync({ run: { id: 'run-async-1' } })
  })

  it('passes a caller-reserved UUID to the async claim and returns that exact run id', async () => {
    const requestedRunId = '11111111-1111-4111-8111-111111111111'
    let resolveSync: (value: unknown) => void = () => {}
    directoryMocks.syncDirectoryIntegration.mockImplementation(
      (_id: string, _actor: string, _source: string, hooks: {
        onRunStarted?: (runId: string) => void
        requestedRunId?: string
      }) => {
        expect(hooks.requestedRunId).toBe(requestedRunId)
        hooks.onRunStarted?.(requestedRunId)
        return new Promise((resolve) => { resolveSync = resolve })
      },
    )

    const response = await invokeRoute('post', '/integrations/:integrationId/sync', {
      params: { integrationId: 'd1000000-0000-4000-8000-000000000001' },
      body: { async: true, runId: requestedRunId },
      user: { id: 'admin-1', role: 'admin' },
    })

    expect(response.statusCode).toBe(202)
    expect(response.body).toMatchObject({
      ok: true,
      data: { accepted: true, runId: requestedRunId, integrationId: 'd1000000-0000-4000-8000-000000000001' },
    })
    resolveSync({ run: { id: requestedRunId } })
  })

  it('rejects a malformed reserved run id before starting a sync', async () => {
    const response = await invokeRoute('post', '/integrations/:integrationId/sync', {
      params: { integrationId: 'd1000000-0000-4000-8000-000000000001' },
      body: { async: true, runId: 'not-a-uuid' },
      user: { id: 'admin-1', role: 'admin' },
    })

    expect(response.statusCode).toBe(400)
    expect(response.body).toMatchObject({
      ok: false,
      error: { code: 'DIRECTORY_SYNC_RUN_ID_INVALID' },
    })
    expect(directoryMocks.syncDirectoryIntegration).not.toHaveBeenCalled()
  })

  it('returns the reserved run id on idempotent replay without starting another pull', async () => {
    const requestedRunId = '22222222-2222-4222-8222-222222222222'
    directoryMocks.syncDirectoryIntegration.mockRejectedValue(new DirectorySyncRunReplayError(requestedRunId))

    const response = await invokeRoute('post', '/integrations/:integrationId/sync', {
      params: { integrationId: 'd1000000-0000-4000-8000-000000000001' },
      body: { async: true, runId: requestedRunId },
      user: { id: 'admin-1', role: 'admin' },
    })

    expect(response.statusCode).toBe(202)
    expect(response.body).toMatchObject({
      ok: true,
      data: {
        accepted: true,
        runId: requestedRunId,
        integrationId: 'd1000000-0000-4000-8000-000000000001',
        replayed: true,
      },
    })
  })

  it('a manual sync refused for the capacity limit of batch runs answers the refusal with its own code: over the limit 409, limit not configured 503', async () => {
    const sync = () => invokeRoute('post', '/integrations/:integrationId/sync', {
      params: { integrationId: 'd1000000-0000-4000-8000-000000000001' },
      body: {},
      user: { id: 'admin-1', role: 'admin' },
    })

    directoryMocks.syncDirectoryIntegration.mockRejectedValue(new UserAccessBatchCapacityExceededError('directory-sync', 1201, 1000))
    const over = await sync()
    expect(over.statusCode).toBe(409)
    expect(over.body).toEqual({
      ok: false,
      error: { code: 'USER_ACCESS_BATCH_CAPACITY_EXCEEDED', message: 'The batch covers more accounts than one run may change.', details: { retryable: false } },
    })

    directoryMocks.syncDirectoryIntegration.mockRejectedValue(new UserAccessBatchCapacityNotConfiguredError('directory-sync'))
    const missing = await sync()
    expect(missing.statusCode).toBe(503)
    expect(missing.body).toEqual({
      ok: false,
      error: { code: 'USER_ACCESS_BATCH_CAPACITY_NOT_CONFIGURED', message: 'The capacity limit of batch runs is not configured.' },
    })
    // Neither answer carries a count.
    expect(JSON.stringify([over.body, missing.body])).not.toMatch(/1201|1000/)
  })

  it('surfaces an error when an async sync fails before the run row exists', async () => {
    // #6163 S6: directory-sync throws the TYPED not-found, and the type (not the text) picks the 404.
    directoryMocks.syncDirectoryIntegration.mockRejectedValue(new DirectoryNotFoundError('Directory integration not found'))

    const response = await invokeRoute('post', '/integrations/:integrationId/sync', {
      params: { integrationId: 'd1000000-0000-4000-8000-0000000000bb' },
      body: { async: true },
      user: { id: 'admin-1', role: 'admin' },
    })

    expect(response.statusCode).toBe(404)
    expect(response.body).toEqual({
      ok: false,
      error: { code: 'DIRECTORY_SYNC_FAILED', message: 'Directory integration not found', details: undefined },
    })
  })

  // DT-HARDEN-05 gate P2-1: a lease conflict is a benign "already running" state and must
  // map to 409 + the active runId on BOTH trigger paths — never a 500 that monitoring
  // pages on. The async branch regressed exactly this way once (its catch knew only
  // /not found/→404, else 500), so each branch gets its own pin.
  it('maps a lease conflict to 409 with the active runId on the synchronous path', async () => {
    directoryMocks.syncDirectoryIntegration.mockRejectedValue(new DirectorySyncInProgressError('run-live-1'))

    const response = await invokeRoute('post', '/integrations/:integrationId/sync', {
      params: { integrationId: 'd1000000-0000-4000-8000-000000000001' },
      user: { id: 'admin-1', role: 'admin' },
    })

    expect(response.statusCode).toBe(409)
    expect(response.body).toMatchObject({
      ok: false,
      error: { code: 'DIRECTORY_SYNC_IN_PROGRESS', details: { activeRunId: 'run-live-1' } },
    })
  })

  it('maps a lease conflict to 409 with the active runId on the async path too', async () => {
    directoryMocks.syncDirectoryIntegration.mockRejectedValue(new DirectorySyncInProgressError('run-live-2'))

    const response = await invokeRoute('post', '/integrations/:integrationId/sync', {
      params: { integrationId: 'd1000000-0000-4000-8000-000000000001' },
      body: { async: true },
      user: { id: 'admin-1', role: 'admin' },
    })

    expect(response.statusCode).toBe(409)
    expect(response.body).toMatchObject({
      ok: false,
      error: { code: 'DIRECTORY_SYNC_IN_PROGRESS', details: { activeRunId: 'run-live-2' } },
    })
  })

  it('loads one exact sync run without paginated-list inference', async () => {
    const runId = '11111111-1111-4111-8111-111111111111'
    directoryMocks.getDirectorySyncRun.mockResolvedValue({ id: runId, status: 'completed' })

    const response = await invokeRoute('get', '/integrations/:integrationId/runs/:runId', {
      params: { integrationId: 'd1000000-0000-4000-8000-000000000001', runId },
      user: { id: 'admin-1', role: 'admin' },
    })

    expect(response.statusCode).toBe(200)
    expect(directoryMocks.getDirectorySyncRun).toHaveBeenCalledWith('d1000000-0000-4000-8000-000000000001', runId)
    expect(response.body).toMatchObject({ ok: true, data: { run: { id: runId, status: 'completed' } } })
  })

  it('rejects malformed exact sync run ids before querying', async () => {
    const response = await invokeRoute('get', '/integrations/:integrationId/runs/:runId', {
      params: { integrationId: 'd1000000-0000-4000-8000-000000000001', runId: 'not-a-uuid' },
      user: { id: 'admin-1', role: 'admin' },
    })

    expect(response.statusCode).toBe(400)
    expect(response.body).toMatchObject({ ok: false, error: { code: 'DIRECTORY_SYNC_RUN_ID_INVALID' } })
    expect(directoryMocks.getDirectorySyncRun).not.toHaveBeenCalled()
  })

  it('requires platform admin for an exact sync run lookup', async () => {
    const runId = '22222222-2222-4222-8222-222222222222'
    const response = await invokeRoute('get', '/integrations/:integrationId/runs/:runId', {
      params: { integrationId: 'd1000000-0000-4000-8000-000000000001', runId },
      user: { id: 'not-admin' },
    })

    expect(response.statusCode).toBe(403)
    expect(directoryMocks.getDirectorySyncRun).not.toHaveBeenCalled()
  })

  it('returns 404 when the exact sync run does not belong to the integration', async () => {
    const runId = '22222222-2222-4222-8222-222222222222'
    directoryMocks.getDirectorySyncRun.mockResolvedValue(null)

    const response = await invokeRoute('get', '/integrations/:integrationId/runs/:runId', {
      params: { integrationId: 'd1000000-0000-4000-8000-000000000001', runId },
      user: { id: 'admin-1', role: 'admin' },
    })

    expect(response.statusCode).toBe(404)
    expect(response.body).toMatchObject({ ok: false, error: { code: 'DIRECTORY_RUN_NOT_FOUND' } })
  })

  it('previews a sync without applying it', async () => {
    directoryMocks.previewDirectorySyncIntegration.mockResolvedValue({
      integrationId: 'd1000000-0000-4000-8000-000000000001',
      integrationName: 'CN',
      departmentsSeen: 3,
      accountsSeen: 12,
      wouldCreateAccounts: 2,
      wouldDeactivateAccounts: 1,
      wouldDeactivateLinkedAccounts: 1,
      autoAdmissionMode: 'auto_for_scoped_departments',
      autoAdmissionCandidateCount: 2,
      autoAdmissionSkippedMissingEmailCount: 0,
      autoAdmissionExcludedCount: 0,
      sampledNewAccounts: [],
      sampledDeactivations: [],
    })

    const response = await invokeRoute('post', '/integrations/:integrationId/sync/preview', {
      params: { integrationId: 'd1000000-0000-4000-8000-000000000001' },
      user: { id: 'admin-1', role: 'admin' },
    })

    expect(response.statusCode).toBe(200)
    expect(directoryMocks.previewDirectorySyncIntegration).toHaveBeenCalledWith('d1000000-0000-4000-8000-000000000001')
    // The load-bearing property: previewing must never apply.
    expect(directoryMocks.syncDirectoryIntegration).not.toHaveBeenCalled()
    expect(response.body).toMatchObject({
      ok: true,
      data: { preview: { wouldCreateAccounts: 2, wouldDeactivateLinkedAccounts: 1 } },
    })
  })

  it('requires platform admin for the preview endpoint', async () => {
    const response = await invokeRoute('post', '/integrations/:integrationId/sync/preview', {
      params: { integrationId: 'd1000000-0000-4000-8000-000000000001' },
      user: { id: 'not-admin' },
    })
    expect(response.statusCode).toBe(403)
    expect(directoryMocks.previewDirectorySyncIntegration).not.toHaveBeenCalled()
  })

  // R3: previewing while a real sync holds the lease doubles the shared DingTalk API quota
  // the lease exists to bound. Same benign "already running" state as the sync-trigger
  // branches above — mapped identically (409 + activeRunId, never a 500 that pages on-call).
  it('maps a lease conflict to 409 with the active runId on the preview path', async () => {
    directoryMocks.previewDirectorySyncIntegration.mockRejectedValue(new DirectorySyncInProgressError('run-live-3'))

    const response = await invokeRoute('post', '/integrations/:integrationId/sync/preview', {
      params: { integrationId: 'd1000000-0000-4000-8000-000000000001' },
      user: { id: 'admin-1', role: 'admin' },
    })

    expect(response.statusCode).toBe(409)
    expect(response.body).toMatchObject({
      ok: false,
      error: { code: 'DIRECTORY_SYNC_IN_PROGRESS', details: { activeRunId: 'run-live-3' } },
    })
    // The load-bearing property: a refused preview never falls through to the sync path.
    expect(directoryMocks.syncDirectoryIntegration).not.toHaveBeenCalled()
  })

  it('tests a saved integration by forwarding the integrationId and payload to the directory service', async () => {
    directoryMocks.testDirectoryIntegration.mockResolvedValue({
      corpId: 'dingcorp',
      rootDepartmentId: '1',
      appKey: 'ding-app-key',
      departmentSampleCount: 0,
      sampledDepartments: [],
      userSampleCount: 1,
      sampledUsers: [{ userId: '0447654442691174', name: '林岚' }],
      diagnostics: {
        rootDepartmentChildCount: 0,
        rootDepartmentDirectUserCount: 1,
        rootDepartmentDirectUserHasMore: false,
        rootDepartmentDirectUserCountWithAccessLimit: 1,
        rootDepartmentDirectUserHasMoreWithAccessLimit: false,
        sampledRootDepartmentUsers: [{ userId: '0447654442691174', name: '林岚' }],
        sampledRootDepartmentUsersWithAccessLimit: [{ userId: '0447654442691174', name: '林岚' }],
      },
      summary: {
        code: 'scope_or_root_misconfigured',
        title: '通讯录范围或根部门疑似配置不当',
        nextAction: '请按预期的同步范围核对应用通讯录权限范围与根部门 ID；正常的叶子部门或小范围目录也可能出现此结果。本次只验证了已抽样的接口，未验证全员可见范围、所有成员详情或扫码登录。',
      },
      warnings: ['根部门 1 未返回任何子部门。'],
    })

    const payload = {
      integrationId: 'd1000000-0000-4000-8000-000000000001',
      name: 'DingTalk CN',
      corpId: 'dingcorp',
      appKey: 'ding-app-key',
      appSecret: '',
      rootDepartmentId: '1',
      pageSize: 50,
      status: 'active',
      defaultDeprovisionPolicy: 'mark_inactive',
      syncEnabled: true,
    }

    const response = await invokeRoute('post', '/integrations/test', {
      body: payload,
      user: { id: 'admin-1', role: 'admin' },
    })

    expect(response.statusCode).toBe(200)
    expect(directoryMocks.testDirectoryIntegration).toHaveBeenCalledWith(payload)
    expect(response.body).toMatchObject({
      ok: true,
      data: {
        diagnostics: {
          rootDepartmentDirectUserCount: 1,
        },
        summary: {
          code: 'scope_or_root_misconfigured',
          title: '通讯录范围或根部门疑似配置不当',
          nextAction: '请按预期的同步范围核对应用通讯录权限范围与根部门 ID；正常的叶子部门或小范围目录也可能出现此结果。本次只验证了已抽样的接口，未验证全员可见范围、所有成员详情或扫码登录。',
        },
        warnings: ['根部门 1 未返回任何子部门。'],
      },
    })
  })

  // The connection probe's member-detail read rejects through the same route catch as any other read:
  // a DingTalk business rejection keeps only its errcode, any other failure gets the fixed sentence,
  // and neither is ever reported as a healthy result.
  it.each([
    [
      'a DingTalk business rejection',
      // errcode 60011 is synthetic (not from the code); the errmsg carries a marker that must not surface.
      () => new DingTalkBusinessError('Failed to read DingTalk user detail', { errcode: 60011, errmsg: 'MARKER_detail_denied' }),
      'Failed to test directory integration: DingTalk rejected the request (errcode 60011)',
    ],
    [
      'a plain error',
      () => new Error('MARKER_detail_denied synthetic failure'),
      'Failed to test directory integration',
    ],
  ])('answers 400 DIRECTORY_TEST_FAILED when the probe rejects with %s', async (_label, makeError, message) => {
    directoryMocks.testDirectoryIntegration.mockRejectedValue(makeError())
    const response = await invokeRoute('post', '/integrations/test', {
      body: { name: 'DingTalk CN', corpId: 'dingcorp', appKey: 'ding-app-key', appSecret: 'synthetic-secret' },
      user: { id: 'admin-1', role: 'admin' },
    })
    expect(response.statusCode).toBe(400)
    expect(response.body).toEqual({ ok: false, error: { code: 'DIRECTORY_TEST_FAILED', message, details: undefined } })
    expect(JSON.stringify(response.body)).not.toContain('MARKER_detail_denied')
  })

  it('attributes identity metadata to the authenticated admin without scheduling or synchronizing', async () => {
    const integrationId = 'd1000000-0000-4000-8000-000000000001'
    const body = { corpId: 'synthetic-corp', appKey: 'synthetic-app', corpName: '合成企业', appName: '合成应用', confirm: false }
    directoryMocks.updateDirectoryIntegrationIdentity.mockResolvedValue({ id: integrationId, config: { identityStatus: 'unverified' } })
    const response = await invokeRoute('put', '/integrations/:integrationId/identity', {
      params: { integrationId }, body, user: { id: 'actual-admin', role: 'admin' },
    })
    expect(response.statusCode).toBe(200)
    expect(directoryMocks.updateDirectoryIntegrationIdentity).toHaveBeenCalledWith(integrationId, body, 'actual-admin')
    expect(directoryMocks.syncDirectoryIntegration).not.toHaveBeenCalled()
    expect(schedulerMocks.refreshDirectoryIntegrationSchedule).not.toHaveBeenCalled()
    expect(auditMocks.auditLog).toHaveBeenCalledWith(expect.objectContaining({ actorId: 'actual-admin', meta: { identityStatus: 'unverified' } }))
  })

  it.each([undefined, { id: 'ordinary-user', role: 'user' }])('protects identity confirmation with the platform admin gate (%j)', async (user) => {
    rbacMocks.isRbacAdmin.mockResolvedValue(false)
    const response = await invokeRoute('put', '/integrations/:integrationId/identity', {
      params: { integrationId: 'd1000000-0000-4000-8000-000000000001' }, user,
    })
    expect(response.statusCode).toBe(user ? 403 : 401)
    expect(directoryMocks.updateDirectoryIntegrationIdentity).not.toHaveBeenCalled()
  })

  it.each([
    [new DirectoryConflictError('changed'), 409],
    [new DirectoryValidationError('invalid'), 400],
  ])('maps identity confirmation failures without starting jobs (%s)', async (error, status) => {
    directoryMocks.updateDirectoryIntegrationIdentity.mockRejectedValue(error)
    const response = await invokeRoute('put', '/integrations/:integrationId/identity', {
      params: { integrationId: 'd1000000-0000-4000-8000-000000000001' }, user: { id: 'actual-admin', role: 'admin' },
    })
    expect(response.statusCode).toBe(status)
    expect(directoryMocks.syncDirectoryIntegration).not.toHaveBeenCalled()
  })

  it('supports admin checks via RBAC fallback', async () => {
    rbacMocks.isRbacAdmin.mockResolvedValue(true)
    directoryMocks.listDirectorySyncRuns.mockResolvedValue({
      items: [{ id: 'run-1', status: 'completed' }],
      total: 1,
    })

    const response = await invokeRoute('get', '/integrations/:integrationId/runs', {
      params: { integrationId: 'd1000000-0000-4000-8000-000000000001' },
      query: { page: '1', pageSize: '10' },
      user: { id: 'user-2', role: 'user' },
    })

    expect(response.statusCode).toBe(200)
    expect(rbacMocks.isRbacAdmin).toHaveBeenCalledWith('user-2')
    expect(directoryMocks.listDirectorySyncRuns).toHaveBeenCalledWith('d1000000-0000-4000-8000-000000000001', { limit: 10, offset: 0 })
  })

  it('returns the directory sync schedule snapshot', async () => {
    directoryMocks.getDirectorySyncScheduleSnapshot.mockResolvedValue({
      integrationId: 'd1000000-0000-4000-8000-000000000001',
      syncEnabled: true,
      scheduleCron: '*/15 * * * *',
      cronValid: true,
      nextExpectedRunAt: '2026-04-14T01:15:00.000Z',
      lastRun: null,
      lastManualRun: null,
      lastAutomaticRun: null,
      observationStatus: 'awaiting_first_run',
      observationMessage: '已配置 cron，等待首次自动触发或尚未观察到调度执行。',
    })

    const response = await invokeRoute('get', '/integrations/:integrationId/schedule', {
      params: { integrationId: 'd1000000-0000-4000-8000-000000000001' },
      user: { id: 'admin-1', role: 'admin' },
    })

    expect(response.statusCode).toBe(200)
    expect(directoryMocks.getDirectorySyncScheduleSnapshot).toHaveBeenCalledWith('d1000000-0000-4000-8000-000000000001')
    expect(response.body).toMatchObject({
      ok: true,
      data: {
        snapshot: {
          integrationId: 'd1000000-0000-4000-8000-000000000001',
          observationStatus: 'awaiting_first_run',
        },
      },
    })
  })

  it('lists directory sync alerts for an integration', async () => {
    directoryMocks.listDirectorySyncAlerts.mockResolvedValue({
      items: [
        {
          id: 'a1000000-0000-4000-8000-000000000001',
          integrationId: 'd1000000-0000-4000-8000-000000000001',
          runId: 'run-1',
          level: 'warning',
          code: 'root_department_sparse',
          message: '根部门直属成员过少',
          details: {},
          sentToWebhook: false,
          acknowledgedAt: null,
          acknowledgedBy: null,
          createdAt: '2026-04-14T01:00:00.000Z',
          updatedAt: '2026-04-14T01:00:00.000Z',
        },
      ],
      total: 1,
    })

    const response = await invokeRoute('get', '/integrations/:integrationId/alerts', {
      params: { integrationId: 'd1000000-0000-4000-8000-000000000001' },
      query: { page: '1', pageSize: '20', filter: 'pending' },
      user: { id: 'admin-1', role: 'admin' },
    })

    expect(response.statusCode).toBe(200)
    expect(directoryMocks.listDirectorySyncAlerts).toHaveBeenCalledWith('d1000000-0000-4000-8000-000000000001', { limit: 20, offset: 0 }, 'pending')
    expect(response.body).toMatchObject({
      ok: true,
      data: {
        filter: 'pending',
        total: 1,
      },
    })
  })

  it('lists directory review items for an integration', async () => {
    directoryMocks.listDirectoryReviewItems.mockResolvedValue({
      items: [
        {
          kind: 'inactive_linked',
          reason: '目录成员已停用，但仍绑定本地用户，需要停权处理。',
          account: {
            id: 'ac000000-0000-4000-8000-000000000001',
            integrationId: 'd1000000-0000-4000-8000-000000000001',
            externalUserId: '0447654442691174',
            name: '林岚',
            localUser: {
              id: 'user-1',
              email: 'alpha@example.com',
            },
          },
          flags: {
            missingUnionId: false,
            missingOpenId: false,
          },
          actionable: {
            canBatchUnbind: true,
          },
        },
      ],
      total: 1,
    })

    const response = await invokeRoute('get', '/integrations/:integrationId/review-items', {
      params: { integrationId: 'd1000000-0000-4000-8000-000000000001' },
      query: { page: '1', pageSize: '100', filter: 'inactive_linked' },
      user: { id: 'admin-1', role: 'admin' },
    })

    expect(response.statusCode).toBe(200)
    expect(directoryMocks.listDirectoryReviewItems).toHaveBeenCalledWith(
      'd1000000-0000-4000-8000-000000000001',
      { limit: 100, offset: 0 },
      'inactive_linked',
    )
    expect(response.body).toMatchObject({
      ok: true,
      data: {
        filter: 'inactive_linked',
        total: 1,
      },
    })
  })

  it('lists directory accounts for an integration', async () => {
    directoryMocks.listDirectoryIntegrationAccounts.mockResolvedValue({
      items: [{ id: 'ac000000-0000-4000-8000-000000000001', externalUserId: '0447654442691174' }],
      total: 1,
    })

    const response = await invokeRoute('get', '/integrations/:integrationId/accounts', {
      params: { integrationId: 'd1000000-0000-4000-8000-000000000001' },
      query: { page: '1', pageSize: '50', q: '0447' },
      user: { id: 'admin-1', role: 'admin' },
    })

    expect(response.statusCode).toBe(200)
    expect(directoryMocks.listDirectoryIntegrationAccounts).toHaveBeenCalledWith('d1000000-0000-4000-8000-000000000001', { limit: 50, offset: 0 }, '0447')
    expect(response.body).toMatchObject({
      ok: true,
      data: {
        total: 1,
        query: '0447',
      },
    })
  })

  it('lists directory departments for an integration', async () => {
    directoryMocks.listDirectoryIntegrationDepartments.mockResolvedValue({
      items: [
        {
          id: 'dept-row-1',
          integrationId: 'd1000000-0000-4000-8000-000000000001',
          externalDepartmentId: '1',
          parentExternalDepartmentId: null,
          name: '总部',
          fullPath: '总部',
          accountCount: 3,
          linkedAccountCount: 2,
          childCount: 1,
        },
      ],
      total: 1,
    })

    const response = await invokeRoute('get', '/integrations/:integrationId/departments', {
      params: { integrationId: 'd1000000-0000-4000-8000-000000000001' },
      user: { id: 'admin-1', role: 'admin' },
    })

    expect(response.statusCode).toBe(200)
    expect(directoryMocks.listDirectoryIntegrationDepartments).toHaveBeenCalledWith('d1000000-0000-4000-8000-000000000001')
    expect(response.body).toMatchObject({
      ok: true,
      data: {
        total: 1,
        items: [
          {
            externalDepartmentId: '1',
            name: '总部',
            accountCount: 3,
            linkedAccountCount: 2,
          },
        ],
      },
    })
  })

  it('returns directory manager binding coverage for an integration (DT-OPS-03)', async () => {
    alertDeliveryMocks.getDirectoryManagerBindingCoverage.mockResolvedValue({
      managerCount: 4,
      linkedManagerCount: 3,
      coverage: 0.75,
    })

    const response = await invokeRoute('get', '/integrations/:integrationId/manager-coverage', {
      params: { integrationId: 'd1000000-0000-4000-8000-000000000001' },
      user: { id: 'admin-1', role: 'admin' },
    })

    expect(response.statusCode).toBe(200)
    expect(alertDeliveryMocks.getDirectoryManagerBindingCoverage).toHaveBeenCalledWith('d1000000-0000-4000-8000-000000000001')
    expect(response.body).toMatchObject({
      ok: true,
      data: {
        coverage: { managerCount: 4, linkedManagerCount: 3, coverage: 0.75 },
      },
    })
  })

  it('admin-gates the manager binding coverage route (403 for non-admin)', async () => {
    rbacMocks.isRbacAdmin.mockResolvedValue(false)

    const response = await invokeRoute('get', '/integrations/:integrationId/manager-coverage', {
      params: { integrationId: 'd1000000-0000-4000-8000-000000000001' },
      user: { id: 'user-1', role: 'user' },
    })

    expect(response.statusCode).toBe(403)
    expect(alertDeliveryMocks.getDirectoryManagerBindingCoverage).not.toHaveBeenCalled()
  })

  it('surfaces manager binding coverage failures as 500', async () => {
    alertDeliveryMocks.getDirectoryManagerBindingCoverage.mockRejectedValue(new Error('db unreachable'))

    const response = await invokeRoute('get', '/integrations/:integrationId/manager-coverage', {
      params: { integrationId: 'd1000000-0000-4000-8000-000000000001' },
      user: { id: 'admin-1', role: 'admin' },
    })

    expect(response.statusCode).toBe(500)
    // #6163 S6: the route's fixed sentence, never the caught text.
    expect(response.body).toEqual({
      ok: false,
      error: { code: 'DIRECTORY_MANAGER_COVERAGE_FAILED', message: 'Failed to load directory manager binding coverage', details: undefined },
    })
    expect(JSON.stringify(response.body)).not.toContain('db unreachable')
  })

  it('returns the directory inactive-linked backlog metric for an integration (§7.1)', async () => {
    alertDeliveryMocks.getDirectoryInactiveLinkedMetric.mockResolvedValue({
      thresholdDays: 30,
      count: 2,
      sample: [{ directoryAccountId: 'acc-1', externalUserId: 'ext-1', accountName: 'Alice', localUserId: 'u-1', localUserEmail: 'a@example.com', localUserName: 'Alice', inactiveSinceAt: '2026-06-01T00:00:00.000Z', inactiveDays: 40 }],
    })

    const response = await invokeRoute('get', '/integrations/:integrationId/inactive-linked', {
      params: { integrationId: 'd1000000-0000-4000-8000-000000000001' },
      query: { days: '30' },
      user: { id: 'admin-1', role: 'admin' },
    })

    expect(response.statusCode).toBe(200)
    expect(alertDeliveryMocks.getDirectoryInactiveLinkedMetric).toHaveBeenCalledWith('d1000000-0000-4000-8000-000000000001', 30)
    expect(response.body).toMatchObject({
      ok: true,
      data: { metric: { thresholdDays: 30, count: 2 } },
    })
  })

  it('defaults the inactive-linked threshold to 30 days when the query param is missing or invalid', async () => {
    alertDeliveryMocks.getDirectoryInactiveLinkedMetric.mockResolvedValue({ thresholdDays: 30, count: 0, sample: [] })

    await invokeRoute('get', '/integrations/:integrationId/inactive-linked', {
      params: { integrationId: 'd1000000-0000-4000-8000-000000000001' },
      query: { days: 'not-a-number' },
      user: { id: 'admin-1', role: 'admin' },
    })

    expect(alertDeliveryMocks.getDirectoryInactiveLinkedMetric).toHaveBeenCalledWith('d1000000-0000-4000-8000-000000000001', 30)
  })

  it('rejects an unauthenticated inactive-linked request (401)', async () => {
    const response = await invokeRoute('get', '/integrations/:integrationId/inactive-linked', {
      params: { integrationId: 'd1000000-0000-4000-8000-000000000001' },
    })

    expect(response.statusCode).toBe(401)
    expect(response.body).toMatchObject({ ok: false, error: { code: 'UNAUTHENTICATED' } })
    expect(alertDeliveryMocks.getDirectoryInactiveLinkedMetric).not.toHaveBeenCalled()
  })

  it('admin-gates the inactive-linked route (403 for non-admin)', async () => {
    rbacMocks.isRbacAdmin.mockResolvedValue(false)

    const response = await invokeRoute('get', '/integrations/:integrationId/inactive-linked', {
      params: { integrationId: 'd1000000-0000-4000-8000-000000000001' },
      user: { id: 'user-1', role: 'user' },
    })

    expect(response.statusCode).toBe(403)
    expect(alertDeliveryMocks.getDirectoryInactiveLinkedMetric).not.toHaveBeenCalled()
  })

  it('surfaces inactive-linked metric failures as 500', async () => {
    alertDeliveryMocks.getDirectoryInactiveLinkedMetric.mockRejectedValue(new Error('db unreachable'))

    const response = await invokeRoute('get', '/integrations/:integrationId/inactive-linked', {
      params: { integrationId: 'd1000000-0000-4000-8000-000000000001' },
      user: { id: 'admin-1', role: 'admin' },
    })

    expect(response.statusCode).toBe(500)
    // #6163 S6: the route's fixed sentence, never the caught text.
    expect(response.body).toEqual({
      ok: false,
      error: { code: 'DIRECTORY_INACTIVE_LINKED_FAILED', message: 'Failed to load directory inactive-linked metric', details: undefined },
    })
    expect(JSON.stringify(response.body)).not.toContain('db unreachable')
  })

  it('returns a single directory account summary', async () => {
    directoryMocks.getDirectoryAccountSummary.mockResolvedValue({
      id: 'ac000000-0000-4000-8000-000000000001',
      integrationId: 'd1000000-0000-4000-8000-000000000001',
      name: '林岚',
    })

    const response = await invokeRoute('get', '/accounts/:accountId', {
      params: { accountId: 'ac000000-0000-4000-8000-000000000001' },
      user: { id: 'admin-1', role: 'admin' },
    })

    expect(response.statusCode).toBe(200)
    expect(directoryMocks.getDirectoryAccountSummary).toHaveBeenCalledWith('ac000000-0000-4000-8000-000000000001')
    expect(response.body).toMatchObject({
      ok: true,
      data: {
        account: {
          id: 'ac000000-0000-4000-8000-000000000001',
          integrationId: 'd1000000-0000-4000-8000-000000000001',
          name: '林岚',
        },
      },
    })
  })

  it('returns 400 when a single directory account lookup has a blank accountId, before calling the service', async () => {
    const response = await invokeRoute('get', '/accounts/:accountId', {
      params: { accountId: '   ' },
      user: { id: 'admin-1', role: 'admin' },
    })

    expect(response.statusCode).toBe(400)
    expect(response.body).toEqual({
      ok: false,
      error: {
        code: 'DIRECTORY_ACCOUNT_ID_INVALID',
        message: 'accountId must be a UUID',
        details: undefined,
      },
    })
    expect(directoryMocks.getDirectoryAccountSummary).not.toHaveBeenCalled()
  })

  it('returns a single directory review item', async () => {
    directoryMocks.getDirectoryReviewItem.mockResolvedValue({
      kind: 'pending_binding',
      reason: '目录成员当前不是已确认绑定状态，建议复核。',
      account: {
        id: 'ac000000-0000-4000-8000-000000000001',
        integrationId: 'd1000000-0000-4000-8000-000000000001',
        name: '林岚',
      },
      recommendations: [],
      recommendationStatus: {
        code: 'no_exact_match',
        message: '未命中唯一的邮箱或手机号精确匹配，请人工搜索本地用户。',
      },
      flags: {
        missingUnionId: false,
        missingOpenId: false,
      },
      actionable: {
        canBatchUnbind: false,
        canConfirmRecommendation: false,
      },
    })

    const response = await invokeRoute('get', '/accounts/:accountId/review-item', {
      params: { accountId: 'ac000000-0000-4000-8000-000000000001' },
      user: { id: 'admin-1', role: 'admin' },
    })

    expect(response.statusCode).toBe(200)
    expect(directoryMocks.getDirectoryReviewItem).toHaveBeenCalledWith('ac000000-0000-4000-8000-000000000001')
    expect(response.body).toMatchObject({
      ok: true,
      data: {
        item: {
          kind: 'pending_binding',
          account: {
            id: 'ac000000-0000-4000-8000-000000000001',
          },
        },
      },
    })
  })

  it('binds a directory account to a local user reference', async () => {
    directoryMocks.bindDirectoryAccount.mockResolvedValue({
      account: {
        id: 'ac000000-0000-4000-8000-000000000001',
        integrationId: 'd1000000-0000-4000-8000-000000000001',
        corpId: 'dingcorp',
        externalUserId: '0447654442691174',
        localUser: {
          id: 'user-1',
          email: 'alpha@example.com',
        },
      },
      previousLocalUser: null,
    })

    const response = await invokeRoute('post', '/accounts/:accountId/bind', {
      params: { accountId: 'ac000000-0000-4000-8000-000000000001' },
      body: {
        localUserRef: 'alpha@example.com',
        enableDingTalkGrant: true,
      },
      user: { id: 'admin-1', role: 'admin' },
    })

    expect(response.statusCode).toBe(200)
    expect(directoryMocks.bindDirectoryAccount).toHaveBeenCalledWith('ac000000-0000-4000-8000-000000000001', {
      localUserRef: 'alpha@example.com',
      adminUserId: 'admin-1',
      enableDingTalkGrant: true,
    })
    expect(response.body).toMatchObject({
      ok: true,
      data: {
        account: {
          id: 'ac000000-0000-4000-8000-000000000001',
          externalUserId: '0447654442691174',
        },
      },
    })
    expect(auditMocks.auditLog).toHaveBeenCalledWith(expect.objectContaining({
      action: 'bind',
      resourceType: 'directory-account-link',
      resourceId: 'ac000000-0000-4000-8000-000000000001',
    }))
  })

  it('returns 400 when a directory bind would enable DingTalk grant without openId', async () => {
    directoryMocks.bindDirectoryAccount.mockRejectedValue(
      new DirectoryValidationError('Directory account is missing DingTalk openId and cannot enable DingTalk login grant; resync DingTalk directory or complete DingTalk OAuth binding first'),
    )

    const response = await invokeRoute('post', '/accounts/:accountId/bind', {
      params: { accountId: 'ac000000-0000-4000-8000-000000000001' },
      body: {
        localUserRef: 'alpha@example.com',
        enableDingTalkGrant: true,
      },
      user: { id: 'admin-1', role: 'admin' },
    })

    expect(response.statusCode).toBe(400)
    expect(response.body).toMatchObject({
      ok: false,
      error: {
        code: 'DIRECTORY_BIND_FAILED',
      },
    })
  })

  it('creates a local user and binds the directory account through manual admission', async () => {
    directoryMocks.admitDirectoryAccountUser.mockResolvedValue({
      account: {
        id: 'ac000000-0000-4000-8000-000000000001',
        integrationId: 'd1000000-0000-4000-8000-000000000001',
        corpId: 'dingcorp',
        externalUserId: '0447654442691174',
        localUser: {
          id: 'user-created',
          email: 'liqing@example.com',
          name: '李青',
        },
      },
      previousLocalUser: null,
      user: {
        id: 'user-created',
        email: 'liqing@example.com',
        name: '李青',
        mobile: '13900001234',
        role: 'user',
        is_active: true,
      },
      temporaryPassword: 'Temp#123456',
      inviteToken: 'invite-token-fixed',
      onboarding: {
        acceptInviteUrl: 'https://example.com/invite/abc',
        inviteMessage: '请使用邀请链接加入平台',
      },
      activationStatus: 'activated',
      enableDingTalkGrantApplied: true,
    })

    const response = await invokeRoute('post', '/accounts/:accountId/admit-user', {
      params: { accountId: 'ac000000-0000-4000-8000-000000000001' },
      body: {
        name: '李青',
        email: 'liqing@example.com',
        mobile: '13900001234',
        enableDingTalkGrant: true,
      },
      user: { id: 'admin-1', role: 'admin' },
    })

    expect(response.statusCode).toBe(200)
    expect(directoryMocks.admitDirectoryAccountUser).toHaveBeenCalledWith('ac000000-0000-4000-8000-000000000001', {
      adminUserId: 'admin-1',
      name: '李青',
      email: 'liqing@example.com',
      mobile: '13900001234',
      password: '',
      enableDingTalkGrant: true,
    })
    expect(auditMocks.auditLog).toHaveBeenCalledTimes(2)
    expect(response.body).toMatchObject({
      ok: true,
      data: {
        account: {
          id: 'ac000000-0000-4000-8000-000000000001',
        },
        user: {
          id: 'user-created',
          email: 'liqing@example.com',
        },
        temporaryPassword: 'Temp#123456',
        inviteToken: 'invite-token-fixed',
        activationStatus: 'activated',
        enableDingTalkGrantApplied: true,
      },
    })
  })

  it('returns 400 when manual admission would enable DingTalk grant without openId', async () => {
    directoryMocks.admitDirectoryAccountUser.mockRejectedValue(
      new DirectoryValidationError('Directory account is missing DingTalk openId and cannot enable DingTalk login grant; resync DingTalk directory or complete DingTalk OAuth binding first'),
    )

    const response = await invokeRoute('post', '/accounts/:accountId/admit-user', {
      params: { accountId: 'ac000000-0000-4000-8000-000000000001' },
      body: {
        name: '李青',
        username: 'liqing',
        enableDingTalkGrant: true,
      },
      user: { id: 'admin-1', role: 'admin' },
    })

    expect(response.statusCode).toBe(400)
    expect(response.body).toMatchObject({
      ok: false,
      error: {
        code: 'DIRECTORY_ADMISSION_FAILED',
      },
    })
  })

  // #6259: a login-name rule failure used to match none of the message patterns and fell through to
  // 500 DIRECTORY_ADMISSION_FAILED. The route now recognises the TYPED errors and answers 400 with the
  // same stable codes POST /api/admin/users uses; the English message is unchanged.
  it('answers a login-name rule failure with 400 INVALID_USERNAME and details.rule', async () => {
    directoryMocks.admitDirectoryAccountUser.mockRejectedValue(new LoginNameRuleError())

    const response = await invokeRoute('post', '/accounts/:accountId/admit-user', {
      params: { accountId: 'ac000000-0000-4000-8000-000000000001' },
      body: { name: '测试员', username: '测试员', enableDingTalkGrant: true },
      user: { id: 'admin-1', role: 'admin' },
    })

    expect(response.statusCode).toBe(400)
    expect(response.body).toEqual({
      ok: false,
      error: {
        code: 'INVALID_USERNAME',
        message: LOGIN_NAME_RULE_MESSAGE,
        details: { rule: 'login_name_ascii' },
      },
    })
    expect(auditMocks.auditLog).not.toHaveBeenCalled()
  })

  it('answers a password-policy failure with 400 PASSWORD_POLICY_FAILED, policy strings and reason codes', async () => {
    directoryMocks.admitDirectoryAccountUser.mockRejectedValue(new PasswordPolicyError([
      'Password contains a common weak pattern',
    ], ['weak_pattern']))

    const response = await invokeRoute('post', '/accounts/:accountId/admit-user', {
      params: { accountId: 'ac000000-0000-4000-8000-000000000001' },
      body: { name: '李青', username: 'liqing', password: '123456Asd', enableDingTalkGrant: true },
      user: { id: 'admin-1', role: 'admin' },
    })

    expect(response.statusCode).toBe(400)
    expect(response.body).toEqual({
      ok: false,
      error: {
        code: 'PASSWORD_POLICY_FAILED',
        message: 'Password contains a common weak pattern',
        details: { details: ['Password contains a common weak pattern'], reasons: ['weak_pattern'] },
      },
    })
  })

  it('maps by error type, not by prose: an untyped error carrying the same sentence is still 500', async () => {
    // Pins that the 400 above comes from recognising LoginNameRuleError: an unclassified failure is a
    // 500 DIRECTORY_ADMISSION_FAILED with the route's fixed sentence (#6163 S6), whatever its text says.
    directoryMocks.admitDirectoryAccountUser.mockRejectedValue(new Error(LOGIN_NAME_RULE_MESSAGE))

    const response = await invokeRoute('post', '/accounts/:accountId/admit-user', {
      params: { accountId: 'ac000000-0000-4000-8000-000000000001' },
      body: { name: '测试员', username: '测试员', enableDingTalkGrant: true },
      user: { id: 'admin-1', role: 'admin' },
    })

    expect(response.statusCode).toBe(500)
    expect(response.body).toMatchObject({
      ok: false,
      error: { code: 'DIRECTORY_ADMISSION_FAILED', message: 'Failed to create and bind local user for directory account' },
    })
  })

  it('supports manual admission without email when username or mobile is provided', async () => {
    directoryMocks.admitDirectoryAccountUser.mockResolvedValue({
      account: {
        id: 'ac000000-0000-4000-8000-000000000001',
        integrationId: 'd1000000-0000-4000-8000-000000000001',
        corpId: 'dingcorp',
        externalUserId: '0447654442691174',
        localUser: {
          id: 'user-created',
          email: null,
          username: 'liqing',
          name: '李青',
        },
      },
      previousLocalUser: null,
      user: {
        id: 'user-created',
        email: null,
        username: 'liqing',
        name: '李青',
        mobile: '13900001234',
        role: 'user',
        is_active: true,
      },
      temporaryPassword: 'Temp#123456',
      inviteToken: null,
      onboarding: {
        accountLabel: 'liqing',
        acceptInviteUrl: '',
        inviteMessage: '账号：liqing',
      },
      activationStatus: 'activated',
      enableDingTalkGrantApplied: true,
    })

    const response = await invokeRoute('post', '/accounts/:accountId/admit-user', {
      params: { accountId: 'ac000000-0000-4000-8000-000000000001' },
      body: {
        name: '李青',
        username: 'liqing',
        mobile: '13900001234',
        enableDingTalkGrant: true,
      },
      user: { id: 'admin-1', role: 'admin' },
    })

    expect(response.statusCode).toBe(200)
    expect(directoryMocks.admitDirectoryAccountUser).toHaveBeenCalledWith('ac000000-0000-4000-8000-000000000001', {
      adminUserId: 'admin-1',
      name: '李青',
      email: '',
      username: 'liqing',
      mobile: '13900001234',
      password: '',
      enableDingTalkGrant: true,
    })
    expect(response.body).toMatchObject({
      ok: true,
      data: {
        user: {
          id: 'user-created',
          email: null,
          username: 'liqing',
        },
        inviteToken: null,
      },
    })
  })

  it('batch binds directory accounts', async () => {
    directoryMocks.batchBindDirectoryAccounts.mockResolvedValue({ failed: [], succeeded: [
      {
        account: {
          id: 'ac000000-0000-4000-8000-000000000001',
          integrationId: 'd1000000-0000-4000-8000-000000000001',
          corpId: 'dingcorp',
          externalUserId: '0447654442691174',
          localUser: {
            id: 'user-1',
            email: 'alpha@example.com',
          },
        },
        previousLocalUser: null,
      },
      {
        account: {
          id: 'ac000000-0000-4000-8000-000000000002',
          integrationId: 'd1000000-0000-4000-8000-000000000001',
          corpId: 'dingcorp',
          externalUserId: '0447654442691175',
          localUser: {
            id: 'user-2',
            email: 'beta@example.com',
          },
        },
        previousLocalUser: null,
      },
    ] })

    const response = await invokeRoute('post', '/accounts/batch-bind', {
      body: {
        bindings: [
          {
            accountId: 'ac000000-0000-4000-8000-000000000001',
            localUserRef: 'alpha@example.com',
            enableDingTalkGrant: true,
          },
          {
            accountId: 'ac000000-0000-4000-8000-000000000002',
            localUserRef: 'beta@example.com',
            enableDingTalkGrant: false,
          },
        ],
      },
      user: { id: 'admin-1', role: 'admin' },
    })

    expect(response.statusCode).toBe(200)
    expect(directoryMocks.batchBindDirectoryAccounts).toHaveBeenCalledWith([
      {
        accountId: 'ac000000-0000-4000-8000-000000000001',
        localUserRef: 'alpha@example.com',
        enableDingTalkGrant: true,
      },
      {
        accountId: 'ac000000-0000-4000-8000-000000000002',
        localUserRef: 'beta@example.com',
        enableDingTalkGrant: false,
      },
    ], {
      adminUserId: 'admin-1',
    })
    expect(auditMocks.auditLog).toHaveBeenCalledTimes(2)
    expect(response.body).toMatchObject({
      ok: true,
      data: {
        items: [
          { id: 'ac000000-0000-4000-8000-000000000001' },
          { id: 'ac000000-0000-4000-8000-000000000002' },
        ],
      },
    })
  })

  // DT-HARDEN-04: the batch used to fail fast. Items already COMMITTED never got their
  // audit entry (the route audited only after the whole batch returned) and the caller
  // got one error instead of per-item results.
  it('audits committed items and reports per-item failures when part of a batch-bind fails', async () => {
    directoryMocks.batchBindDirectoryAccounts.mockResolvedValue({
      succeeded: [
        {
          account: { id: 'ac000000-0000-4000-8000-000000000001', integrationId: 'd1000000-0000-4000-8000-000000000001', corpId: 'dingcorp', externalUserId: 'ext-1', localUser: { id: 'u1', email: 'alpha@example.com' } },
          previousLocalUser: null,
        },
      ],
      failed: [{ accountId: 'ac000000-0000-4000-8000-000000000002', error: 'DingTalk account is already bound to another local user' }],
    })

    const response = await invokeRoute('post', '/accounts/batch-bind', {
      body: {
        bindings: [
          { accountId: 'ac000000-0000-4000-8000-000000000001', localUserRef: 'alpha@example.com' },
          { accountId: 'ac000000-0000-4000-8000-000000000002', localUserRef: 'beta@example.com' },
        ],
      },
      user: { id: 'admin-1', role: 'admin' },
    })

    // Partial failure is a normal batch result, not a total HTTP failure.
    expect(response.statusCode).toBe(200)
    // The load-bearing assertion: the committed item still produced an audit entry.
    expect(auditMocks.auditLog).toHaveBeenCalledTimes(1)
    expect(auditMocks.auditLog).toHaveBeenCalledWith(expect.objectContaining({
      action: 'bind',
      resourceId: 'ac000000-0000-4000-8000-000000000001',
    }))
    expect(response.body).toMatchObject({
      ok: true,
      data: {
        items: [{ id: 'ac000000-0000-4000-8000-000000000001' }],
        updatedCount: 1,
        failedCount: 1,
        failed: [{ accountId: 'ac000000-0000-4000-8000-000000000002', error: expect.stringContaining('already bound') }],
      },
    })
  })

  // #6163 S6: a batch that commits nothing answers like the single-item route: the route rethrows the
  // first item's error AS THROWN (outcome.failedErrors[0], which directory-sync records beside `failed`)
  // and its TYPE picks the status — no regex over `failed[0].error`.
  it('answers a batch-bind that commits nothing with the status of its first failure type', async () => {
    directoryMocks.batchBindDirectoryAccounts.mockResolvedValue({
      succeeded: [],
      failed: [{ accountId: 'ac000000-0000-4000-8000-000000000001', error: 'DingTalk account is already bound to another local user' }],
      failedErrors: [new DirectoryConflictError('DingTalk account is already bound to another local user')],
    })

    const response = await invokeRoute('post', '/accounts/batch-bind', {
      body: { bindings: [{ accountId: 'ac000000-0000-4000-8000-000000000001', localUserRef: 'alpha@example.com' }] },
      user: { id: 'admin-1', role: 'admin' },
    })

    expect(response.statusCode).toBe(409)
    expect(response.body).toEqual({
      ok: false,
      error: {
        code: 'DIRECTORY_BATCH_BIND_FAILED',
        message: 'DingTalk account is already bound to another local user',
        details: undefined,
      },
    })
    expect(auditMocks.auditLog).not.toHaveBeenCalled()
  })

  it('batch-creates and binds directory accounts with grant disabled by default', async () => {
    directoryMocks.batchAdmitDirectoryAccountUsers.mockResolvedValue({
      succeeded: [
        {
          account: {
            id: 'ac000000-0000-4000-8000-000000000001',
            integrationId: 'd1000000-0000-4000-8000-000000000001',
            corpId: 'dingcorp',
            externalUserId: '0447654442691174',
            localUser: {
              id: 'user-1',
              email: null,
              username: 'dt_0447654442691174_account1',
            },
          },
          previousLocalUser: null,
          user: {
            id: 'user-1',
            email: null,
            username: 'dt_0447654442691174_account1',
            name: '林岚',
            mobile: '13900001234',
            role: 'user',
            is_active: true,
          },
          temporaryPassword: 'Temp#123456',
          inviteToken: null,
          onboarding: {
            accountLabel: 'dt_0447654442691174_account1',
            acceptInviteUrl: '',
            inviteMessage: '账号：dt_0447654442691174_account1',
          },
          activationStatus: 'activated',
          enableDingTalkGrantApplied: false,
        },
      ],
      failed: [{ accountId: 'ac000000-0000-4000-8000-000000000002', error: 'User with this username already exists' }],
    })

    const response = await invokeRoute('post', '/accounts/batch-admit-users', {
      body: {
        accountIds: ['ac000000-0000-4000-8000-000000000001', 'ac000000-0000-4000-8000-000000000002'],
      },
      user: { id: 'admin-1', role: 'admin' },
    })

    expect(response.statusCode).toBe(200)
    expect(directoryMocks.batchAdmitDirectoryAccountUsers).toHaveBeenCalledWith(['ac000000-0000-4000-8000-000000000001', 'ac000000-0000-4000-8000-000000000002'], {
      adminUserId: 'admin-1',
      enableDingTalkGrant: false,
    })
    expect(auditMocks.auditLog).toHaveBeenCalledTimes(2)
    expect(auditMocks.auditLog).toHaveBeenCalledWith(expect.objectContaining({
      action: 'create',
      resourceType: 'user',
      resourceId: 'user-1',
      meta: expect.objectContaining({
        source: 'directory_bulk_manual_admission',
        mode: 'bulk_manual_admission',
        selectionSize: 2,
        activationStatus: 'activated',
        enableDingTalkGrantApplied: false,
      }),
    }))
    expect(auditMocks.auditLog).toHaveBeenCalledWith(expect.objectContaining({
      action: 'bind',
      resourceType: 'directory-account-link',
      resourceId: 'ac000000-0000-4000-8000-000000000001',
      meta: expect.objectContaining({
        enableDingTalkGrant: false,
        enableDingTalkGrantApplied: false,
        activationStatus: 'activated',
        mode: 'bulk_manual_admission',
        selectionSize: 2,
      }),
    }))
    expect(response.body).toMatchObject({
      ok: true,
      data: {
        items: [{ id: 'ac000000-0000-4000-8000-000000000001' }],
        users: [{ id: 'user-1', username: 'dt_0447654442691174_account1' }],
        onboardingPackets: [{
          userId: 'user-1',
          username: 'dt_0447654442691174_account1',
          temporaryPassword: 'Temp#123456',
          activationStatus: 'activated',
          enableDingTalkGrantApplied: false,
        }],
        updatedCount: 1,
        failedCount: 1,
        failed: [{ accountId: 'ac000000-0000-4000-8000-000000000002', error: expect.stringContaining('username') }],
        enableDingTalkGrant: false,
        enableDingTalkGrantApplied: false,
        enableDingTalkGrantRequested: false,
      },
    })
  })

  it('answers a batch admission that commits nothing with the status of its first failure type', async () => {
    directoryMocks.batchAdmitDirectoryAccountUsers.mockResolvedValue({
      succeeded: [],
      failed: [{ accountId: 'ac000000-0000-4000-8000-000000000001', error: 'User with this username already exists' }],
      failedErrors: [new DirectoryConflictError('User with this username already exists')],
    })

    const response = await invokeRoute('post', '/accounts/batch-admit-users', {
      body: { accountIds: ['ac000000-0000-4000-8000-000000000001'] },
      user: { id: 'admin-1', role: 'admin' },
    })

    expect(response.statusCode).toBe(409)
    expect(response.body).toMatchObject({
      ok: false,
      error: { code: 'DIRECTORY_BATCH_ADMISSION_FAILED', message: 'User with this username already exists' },
    })
    expect(auditMocks.auditLog).not.toHaveBeenCalled()
  })

  it('audits committed items when part of a batch-unbind fails', async () => {
    directoryMocks.batchUnbindDirectoryAccounts.mockResolvedValue({
      succeeded: [
        {
          account: { id: 'ac000000-0000-4000-8000-000000000001', integrationId: 'd1000000-0000-4000-8000-000000000001', corpId: 'dingcorp', externalUserId: 'ext-1', localUser: null },
          previousLocalUser: { id: 'u1', email: 'alpha@example.com', name: 'Alpha' },
        },
      ],
      failed: [{ accountId: 'ac000000-0000-4000-8000-000000000002', error: 'Directory account not found' }],
    })

    const response = await invokeRoute('post', '/accounts/batch-unbind', {
      body: { accountIds: ['ac000000-0000-4000-8000-000000000001', 'ac000000-0000-4000-8000-000000000002'] },
      user: { id: 'admin-1', role: 'admin' },
    })

    expect(response.statusCode).toBe(200)
    expect(auditMocks.auditLog).toHaveBeenCalledTimes(1)
    expect(auditMocks.auditLog).toHaveBeenCalledWith(expect.objectContaining({ action: 'unbind', resourceId: 'ac000000-0000-4000-8000-000000000001' }))
    expect(response.body).toMatchObject({
      ok: true,
      data: { updatedCount: 1, failedCount: 1, failed: [{ accountId: 'ac000000-0000-4000-8000-000000000002' }] },
    })
  })

  it.each(['single', 'batch'] as const)('maps only the %s unbind installation refusal to a fixed 503', async (mode) => {
    const error = Object.assign(new StrictLoginGrantError('STRICT_LOGIN_GRANT_INSTALLATION_REFUSED'), {
      message: 'synthetic private database details', statusCode: 200,
    })
    if (mode === 'single') directoryMocks.unbindDirectoryAccount.mockRejectedValue(error)
    else directoryMocks.batchUnbindDirectoryAccounts.mockResolvedValue({ succeeded: [], failed: [{}], failedErrors: [error] })
    const response = await invokeRoute('post', mode === 'single' ? '/accounts/:accountId/unbind' : '/accounts/batch-unbind', {
      params: { accountId: 'ac000000-0000-4000-8000-000000000001' },
      body: { accountIds: ['ac000000-0000-4000-8000-000000000001'] },
      user: { id: 'admin-1', role: 'admin' },
    })
    expect(response.statusCode).toBe(503)
    expect(response.body).toEqual({
      ok: false,
      error: { code: mode === 'single' ? 'DIRECTORY_UNBIND_FAILED' : 'DIRECTORY_BATCH_UNBIND_FAILED', message: 'Directory authorization is unavailable' },
    })
    expect(auditMocks.auditLog).not.toHaveBeenCalled()
  })

  it.each([
    Object.assign(new Error('synthetic private database details'), { code: 'STRICT_LOGIN_GRANT_INSTALLATION_REFUSED', statusCode: 409 }),
    new StrictLoginGrantError('STRICT_LOGIN_GRANT_SESSION_LOCK_REFUSED'),
  ])('does not turn an unbind internal failure or same-code lookalike into a 409/503', async (error) => {
    directoryMocks.unbindDirectoryAccount.mockRejectedValue(error)
    const response = await invokeRoute('post', '/accounts/:accountId/unbind', {
      params: { accountId: 'ac000000-0000-4000-8000-000000000001' },
      user: { id: 'admin-1', role: 'admin' },
    })
    expect(response.statusCode).toBe(500)
    expect(response.body).toEqual({ ok: false, error: { code: 'DIRECTORY_UNBIND_FAILED', message: 'Failed to unbind directory account' } })
    expect(auditMocks.auditLog).not.toHaveBeenCalled()
  })

  it('unbinds a directory account', async () => {
    directoryMocks.unbindDirectoryAccount.mockResolvedValue({
      account: {
        id: 'ac000000-0000-4000-8000-000000000001',
        externalUserId: '0447654442691174',
        integrationId: 'd1000000-0000-4000-8000-000000000001',
        corpId: 'dingcorp',
        localUser: null,
      },
      previousLocalUser: {
        id: 'user-1',
        email: 'alpha@example.com',
        name: 'Alpha',
      },
    })

    const response = await invokeRoute('post', '/accounts/:accountId/unbind', {
      params: { accountId: 'ac000000-0000-4000-8000-000000000001' },
      body: { disableDingTalkGrant: true },
      user: { id: 'admin-1', role: 'admin' },
    })

    expect(response.statusCode).toBe(200)
    expect(directoryMocks.unbindDirectoryAccount).toHaveBeenCalledWith('ac000000-0000-4000-8000-000000000001', {
      adminUserId: 'admin-1',
      disableDingTalkGrant: true,
    })
    expect(auditMocks.auditLog).toHaveBeenCalledWith(expect.objectContaining({
      action: 'unbind',
      resourceType: 'directory-account-link',
      resourceId: 'ac000000-0000-4000-8000-000000000001',
      meta: expect.objectContaining({
        disableDingTalkGrant: true,
      }),
    }))
  })

  it('batch unbinds directory accounts', async () => {
    directoryMocks.batchUnbindDirectoryAccounts.mockResolvedValue({ failed: [], succeeded: [
      {
        account: {
          id: 'ac000000-0000-4000-8000-000000000001',
          externalUserId: '0447654442691174',
          integrationId: 'd1000000-0000-4000-8000-000000000001',
          corpId: 'dingcorp',
          localUser: null,
        },
        previousLocalUser: {
          id: 'user-1',
          email: 'alpha@example.com',
          name: 'Alpha',
        },
      },
      {
        account: {
          id: 'ac000000-0000-4000-8000-000000000002',
          externalUserId: '0447654442691175',
          integrationId: 'd1000000-0000-4000-8000-000000000001',
          corpId: 'dingcorp',
          localUser: null,
        },
        previousLocalUser: {
          id: 'user-2',
          email: 'beta@example.com',
          name: 'Beta',
        },
      },
    ] })

    const response = await invokeRoute('post', '/accounts/batch-unbind', {
      body: {
        accountIds: ['ac000000-0000-4000-8000-000000000001', 'ac000000-0000-4000-8000-000000000002'],
        disableDingTalkGrant: true,
      },
      user: { id: 'admin-1', role: 'admin' },
    })

    expect(response.statusCode).toBe(200)
    expect(directoryMocks.batchUnbindDirectoryAccounts).toHaveBeenCalledWith(
      ['ac000000-0000-4000-8000-000000000001', 'ac000000-0000-4000-8000-000000000002'],
      {
        adminUserId: 'admin-1',
        disableDingTalkGrant: true,
      },
    )
    expect(auditMocks.auditLog).toHaveBeenCalledTimes(2)
    expect(response.body).toMatchObject({
      ok: true,
      data: {
        items: [
          { id: 'ac000000-0000-4000-8000-000000000001' },
          { id: 'ac000000-0000-4000-8000-000000000002' },
        ],
      },
    })
  })

  it('acknowledges a directory sync alert', async () => {
    directoryMocks.acknowledgeDirectorySyncAlert.mockResolvedValue({
      id: 'a1000000-0000-4000-8000-000000000001',
      integrationId: 'd1000000-0000-4000-8000-000000000001',
      runId: 'run-1',
      level: 'warning',
      code: 'root_department_sparse',
      message: '根部门直属成员过少',
      details: {},
      sentToWebhook: false,
      acknowledgedAt: '2026-04-14T01:10:00.000Z',
      acknowledgedBy: 'admin-1',
      createdAt: '2026-04-14T01:00:00.000Z',
      updatedAt: '2026-04-14T01:10:00.000Z',
    })

    const response = await invokeRoute('post', '/alerts/:alertId/ack', {
      params: { alertId: 'a1000000-0000-4000-8000-000000000001' },
      user: { id: 'admin-1', role: 'admin' },
    })

    expect(response.statusCode).toBe(200)
    expect(directoryMocks.acknowledgeDirectorySyncAlert).toHaveBeenCalledWith('a1000000-0000-4000-8000-000000000001', 'admin-1')
    expect(auditMocks.auditLog).toHaveBeenCalledWith(expect.objectContaining({
      action: 'acknowledge',
      resourceType: 'directory-sync-alert',
      resourceId: 'a1000000-0000-4000-8000-000000000001',
    }))
  })

  // Every :integrationId / :accountId / :alertId is a uuid column. A malformed one used to reach Postgres as
  // `$1::uuid` (22P02) and answer the route's generic 500; now it is refused with 400 after the admin gate.
  describe('malformed path ids answer 400 after the admin gate, before any service call', () => {
    const ADMIN = { id: 'admin-1', role: 'admin' }
    const VALID_PARAMS: Record<string, string> = {
      integrationId: 'd1000000-0000-4000-8000-000000000001',
      accountId: 'ac000000-0000-4000-8000-000000000001',
      alertId: 'a1000000-0000-4000-8000-000000000001',
      runId: '7e000000-0000-4000-8000-000000000001',
      eventId: DEPROVISION_EVENT_ID,
    }
    const EXPECTED: Record<string, { code: string; message: string }> = {
      integrationId: { code: 'DIRECTORY_INTEGRATION_ID_INVALID', message: 'integrationId must be a UUID' },
      runId: { code: 'DIRECTORY_SYNC_RUN_ID_INVALID', message: 'runId must be a UUID' },
      accountId: { code: 'DIRECTORY_ACCOUNT_ID_INVALID', message: 'accountId must be a UUID' },
      alertId: { code: 'DIRECTORY_ALERT_ID_INVALID', message: 'alertId must be a UUID' },
    }
    // The deprovision-events route had its own check before this one; it keeps its code.
    const OWN_CODE: Record<string, string> = {
      'GET /integrations/:integrationId/deprovision-events': 'DEPROVISION_INTEGRATION_ID_INVALID',
    }
    const MALFORMED = [
      'not-a-uuid',
      'dir-1',
      "1' OR '1'='1",
      'd1000000-0000-4000-8000-00000000000',
      'd1000000-0000-4000-8000-0000000000011',
      ' d1000000-0000-4000-8000-000000000001',
      'd1000000000040008000000000000001',
      '{d1000000-0000-4000-8000-000000000001}',
      '',
    ]
    const ALL_MOCK_GROUPS = [
      ownerReview,
      directoryMocks,
      { intake },
      schedulerMocks,
      workNotificationMocks,
      deprovisionMocks,
      alertDeliveryMocks,
      approvalCardConfigMocks,
      auditMocks,
    ]

    function paramRoutes(): Array<{ method: 'get' | 'post' | 'put'; path: string; params: string[] }> {
      const router = adminDirectoryRouter()
      const out: Array<{ method: 'get' | 'post' | 'put'; path: string; params: string[] }> = []
      for (const layer of router.stack) {
        const route = layer.route as { path?: unknown; methods?: Record<string, boolean> } | undefined
        // Fail closed: a middleware, a nested router or a regex / array path could carry one of the ids without
        // this enumeration seeing it. Today the router has none; adding one must revisit this test.
        if (!route) throw new Error(`unexpected non-route layer "${String((layer as { name?: unknown }).name)}" in the directory router`)
        if (typeof route.path !== 'string') throw new Error('unexpected non-string route path in the directory router')
        const params = Object.keys(EXPECTED).filter((name) => route.path!.toString().includes(`:${name}`))
        if (params.length === 0) continue
        for (const [method, on] of Object.entries(route.methods ?? {})) {
          if (!on) continue
          if (method !== 'get' && method !== 'post' && method !== 'put') throw new Error(`unexpected method ${method} on ${route.path}`)
          out.push({ method, path: route.path, params })
        }
      }
      return out
    }

    function clearAllServiceMocks() {
      for (const group of ALL_MOCK_GROUPS) {
        for (const fn of Object.values(group)) (fn as { mockClear?: () => void }).mockClear?.()
      }
    }

    function calledServiceMocks(): string[] {
      const called: string[] = []
      for (const group of ALL_MOCK_GROUPS) {
        for (const [name, fn] of Object.entries(group)) {
          if (((fn as { mock?: { calls: unknown[] } }).mock?.calls.length ?? 0) > 0) called.push(name)
        }
      }
      return called
    }

    it('is not vacuous: 32 routes carry scoped ids, including 26 integration paths', () => {
      const routes = paramRoutes()
      expect(routes).toHaveLength(32)
      expect(routes.filter((r) => r.params.includes('integrationId'))).toHaveLength(26)
      expect(routes.filter((r) => r.params.includes('accountId'))).toHaveLength(6)
      expect(routes.filter((r) => r.params.includes('runId'))).toHaveLength(3)
      expect(routes.filter((r) => r.params.includes('alertId'))).toHaveLength(1)
    })

    it('every such route answers 400 with its code and fixed sentence for each malformed id, and calls nothing', async () => {
      rbacMocks.isRbacAdmin.mockResolvedValue(true)
      clearAllServiceMocks()
      const wrong: string[] = []
      for (const { method, path, params } of paramRoutes()) {
        for (const name of params) {
          for (const bad of MALFORMED) {
            const response = await invokeRoute(method, path, { params: { ...VALID_PARAMS, [name]: bad }, user: ADMIN })
            const label = `${method.toUpperCase()} ${path}`
            const expected = {
              ok: false,
              error: {
                code: OWN_CODE[label] ?? EXPECTED[name].code,
                message: EXPECTED[name].message,
                details: undefined,
              },
            }
            if (response.statusCode !== 400 || JSON.stringify(response.body) !== JSON.stringify(expected)) {
              wrong.push(`${label} ${name}=${JSON.stringify(bad)} → ${response.statusCode} ${JSON.stringify(response.body)}`)
            }
          }
        }
      }
      expect(wrong).toEqual([])
      expect(calledServiceMocks()).toEqual([])
    })

    it('the admin gate still answers first: 401 without a user, 403 for a non-admin, whatever the id', async () => {
      rbacMocks.isRbacAdmin.mockResolvedValue(false)
      for (const { method, path, params } of paramRoutes()) {
        const malformed = Object.fromEntries(params.map((name) => [name, 'not-a-uuid']))
        const anonymous = await invokeRoute(method, path, { params: { ...VALID_PARAMS, ...malformed } })
        expect({ path, status: anonymous.statusCode }).toEqual({ path, status: 401 })
        const nonAdmin = await invokeRoute(method, path, { params: { ...VALID_PARAMS, ...malformed }, user: { id: 'user-1', role: 'user' } })
        expect({ path, status: nonAdmin.statusCode }).toEqual({ path, status: 403 })
      }
    })

    it('GET /dingtalk/work-notification: a malformed integrationId filter answers 400; blank still means "no filter"', async () => {
      workNotificationMocks.getDingTalkWorkNotificationRuntimeStatusFromStore.mockReset()
      workNotificationMocks.getDingTalkWorkNotificationRuntimeStatusFromStore.mockResolvedValue({ configured: false })

      for (const bad of ['not-a-uuid', 'dir-1', "1' OR '1'='1", '{d1000000-0000-4000-8000-000000000001}']) {
        const response = await invokeRoute('get', '/dingtalk/work-notification', { query: { integrationId: bad }, user: ADMIN })
        expect({ bad, status: response.statusCode, body: response.body }).toEqual({
          bad,
          status: 400,
          body: { ok: false, error: { code: 'DIRECTORY_INTEGRATION_ID_INVALID', message: 'integrationId must be a UUID', details: undefined } },
        })
      }
      expect(workNotificationMocks.getDingTalkWorkNotificationRuntimeStatusFromStore).not.toHaveBeenCalled()

      for (const ok of [undefined, '', '   ', VALID_PARAMS.integrationId]) {
        const response = await invokeRoute('get', '/dingtalk/work-notification', {
          query: ok === undefined ? {} : { integrationId: ok },
          user: ADMIN,
        })
        expect({ ok, status: response.statusCode }).toEqual({ ok, status: 200 })
      }
      expect(workNotificationMocks.getDingTalkWorkNotificationRuntimeStatusFromStore).toHaveBeenCalledTimes(4)
    })

    it('an uppercase uuid passes the shape check and reaches the service as sent', async () => {
      const upper = 'AC000000-0000-4000-8000-00000000000F'
      directoryMocks.getDirectoryAccountSummary.mockResolvedValue({ id: upper, integrationId: VALID_PARAMS.integrationId, name: '林岚' })

      const response = await invokeRoute('get', '/accounts/:accountId', {
        params: { accountId: upper },
        user: ADMIN,
      })

      expect(response.statusCode).toBe(200)
      expect(directoryMocks.getDirectoryAccountSummary).toHaveBeenCalledWith(upper)
    })
  })

  describe('member comparison and batch', () => {
    const params = { integrationId: '11111111-1111-4111-8111-111111111111' }
    const admin = { id: 'operator', role: 'admin' }
    beforeEach(() => { memberComparison.readDirectoryMemberComparison.mockReset(); memberComparison.applyDirectoryMemberBatch.mockReset() })
    it('reads only the server-selected tenant and applies the exact confirmed body', async () => {
      memberComparison.readDirectoryMemberComparison.mockResolvedValue({ members: [] })
      const listed = await invokeRoute('get', '/integrations/:integrationId/member-comparison', { params, user: admin, authenticatedTenantId: 'session-org', query: { orgId: 'elsewhere' } })
      expect(listed.statusCode).toBe(200)
      expect(memberComparison.readDirectoryMemberComparison).toHaveBeenCalledWith(params.integrationId, 'session-org')
      const body = { action: 'create', members: [{ externalUserId: 'member', selectionKey: '0'.repeat(64) }] }
      memberComparison.applyDirectoryMemberBatch.mockResolvedValue({ items: [] })
      const applied = await invokeRoute('post', '/integrations/:integrationId/member-batch', { params, user: admin, authenticatedTenantId: 'session-org', body })
      expect(applied.statusCode).toBe(200)
      expect(memberComparison.applyDirectoryMemberBatch).toHaveBeenCalledWith(params.integrationId, 'session-org', 'operator', body)
    })
    it('rejects an ordinary user before reading the provider or changing any member', async () => {
      const ordinary = { id: 'reader', role: 'user' }
      const options = { params, user: ordinary }
      expect((await invokeRoute('get', '/integrations/:integrationId/member-comparison', options)).statusCode).toBe(403)
      expect((await invokeRoute('post', '/integrations/:integrationId/member-batch', options)).statusCode).toBe(403)
      expect(memberComparison.readDirectoryMemberComparison).not.toHaveBeenCalled()
      expect(memberComparison.applyDirectoryMemberBatch).not.toHaveBeenCalled()
    })
  })

  describe('single member intake', () => {
    const path = '/integrations/:integrationId/single-member-intake'
    const integrationId = '11111111-1111-4111-8111-111111111111'
    const params = { integrationId }
    const user = { id: 'operator', role: 'admin' }
    const body = { externalUserId: 'member-1' }

    beforeEach(() => { intake.mockReset() })

    it('passes only the selected member and server-side directory scope', async () => {
      const receipt = { accountId: '22222222-2222-4222-8222-222222222222', status: 'claimed' }
      intake.mockResolvedValue(receipt)
      const response = await invokeRoute('post', path, { params, user, body })
      expect(response.body).toEqual({ ok: true, data: receipt })
      expect(intake).toHaveBeenCalledWith({ integrationId, externalUserId: 'member-1', actorId: 'operator', orgId: 'default' })
    })

    it('matches the ownership review to the authenticated organization', async () => {
      intake.mockResolvedValue({ accountId: integrationId, status: 'already_present' })
      await invokeRoute('post', path, { params, user, body, authenticatedTenantId: 'session-org', query: { orgId: 'foreign-org' } })
      expect(intake).toHaveBeenCalledWith({ integrationId, externalUserId: 'member-1', actorId: 'operator', orgId: 'session-org' })
    })

    it.each([
      [undefined, 401], [{ id: 'learner', role: 'user' }, 403],
    ] as const)('requires an authenticated platform administrator', async (actor, status) => {
      rbacMocks.isRbacAdmin.mockResolvedValue(false)
      expect((await invokeRoute('post', path, { params, body, user: actor })).statusCode).toBe(status)
      expect(intake).not.toHaveBeenCalled()
    })

    it.each([{}, { externalUserId: ' ' }, { ...body, orgId: 'other' }, { ...body, role: 'admin' }])(
      'rejects incomplete or expanded commands', async (invalid) => {
        expect((await invokeRoute('post', path, { params, user, body: invalid })).statusCode).toBe(400)
        expect(intake).not.toHaveBeenCalled()
      },
    )

    it('reports an ownership conflict', async () => {
      intake.mockRejectedValue(new DirectoryConflictError('Directory member is unavailable'))
      const response = await invokeRoute('post', path, { params, body, user })
      expect(response.statusCode).toBe(409)
      expect(response.body).toEqual({ ok: false, error: { code: 'DIRECTORY_SINGLE_MEMBER_INTAKE_FAILED', message: 'Directory member is unavailable' } })
    })
  })

  // Admission claims the new user's email / username / mobile as login aliases. One already claimed by another
  // account used to answer the generic 500; it is a conflict the admin can resolve.
  describe('admission: a login alias already claimed by another account answers 409', () => {
    const ADMIN = { id: 'admin-1', role: 'admin' }
    const ACCOUNT_ID = 'ac000000-0000-4000-8000-000000000001'
    const CONFLICT = {
      ok: false,
      error: {
        code: 'LOGIN_ALIAS_CONFLICT',
        message: 'A login identifier is already claimed by another account',
        details: undefined,
      },
    }

    it('single admission: ALIAS_CONFLICT → 409 LOGIN_ALIAS_CONFLICT with the alias service sentence, no audit', async () => {
      directoryMocks.admitDirectoryAccountUser.mockRejectedValue(new LoginAliasClaimError('ALIAS_CONFLICT', 'email'))

      const response = await invokeRoute('post', '/accounts/:accountId/admit-user', {
        params: { accountId: ACCOUNT_ID },
        body: { name: '林岚', email: 'lin@example.com' },
        user: ADMIN,
      })

      expect(response.statusCode).toBe(409)
      expect(response.body).toEqual(CONFLICT)
      expect(auditMocks.auditLog).not.toHaveBeenCalled()
    })

    it('single admission: a failed alias WRITE stays the route fixed 500', async () => {
      directoryMocks.admitDirectoryAccountUser.mockRejectedValue(new LoginAliasClaimError('ALIAS_WRITE_FAILED', 'email'))

      const response = await invokeRoute('post', '/accounts/:accountId/admit-user', {
        params: { accountId: ACCOUNT_ID },
        body: { name: '林岚', email: 'lin@example.com' },
        user: ADMIN,
      })

      expect(response.statusCode).toBe(500)
      expect(response.body).toEqual({
        ok: false,
        error: {
          code: 'DIRECTORY_ADMISSION_FAILED',
          message: 'Failed to create and bind local user for directory account',
          details: undefined,
        },
      })
    })

    it('batch admission that committed nothing: the first item\'s ALIAS_CONFLICT → 409 LOGIN_ALIAS_CONFLICT', async () => {
      directoryMocks.batchAdmitDirectoryAccountUsers.mockResolvedValue({
        succeeded: [],
        failed: [{ accountId: ACCOUNT_ID, error: 'A login identifier is already claimed by another account' }],
        failedErrors: [new LoginAliasClaimError('ALIAS_CONFLICT', 'mobile')],
      })

      const response = await invokeRoute('post', '/accounts/batch-admit-users', {
        body: { accountIds: [ACCOUNT_ID] },
        user: ADMIN,
      })

      expect(response.statusCode).toBe(409)
      expect(response.body).toEqual(CONFLICT)
    })

    it('batch admission that committed nothing: the first item\'s failed alias WRITE stays the route fixed 500', async () => {
      directoryMocks.batchAdmitDirectoryAccountUsers.mockResolvedValue({
        succeeded: [],
        failed: [{ accountId: ACCOUNT_ID, error: 'Failed to claim login alias' }],
        failedErrors: [new LoginAliasClaimError('ALIAS_WRITE_FAILED', 'email')],
      })

      const response = await invokeRoute('post', '/accounts/batch-admit-users', {
        body: { accountIds: [ACCOUNT_ID] },
        user: ADMIN,
      })

      expect(response.statusCode).toBe(500)
      expect(response.body).toEqual({
        ok: false,
        error: {
          code: 'DIRECTORY_BATCH_ADMISSION_FAILED',
          message: 'Failed to batch create and bind local users for directory accounts',
          details: undefined,
        },
      })
    })
  })
})

// Direct boundary-case pin for `SimpleCronExpression` (`packages/core-backend/src/services/SchedulerService.ts`),
// which the admin-directory create/update routes reuse for schedule_cron save-time validation (roadmap
// §7.8; see `isDirectoryScheduleCronValid` in `../../src/routes/admin-directory`) — deliberately NOT the
// multitable automation scheduler's own cron parser (`multitable/automation-scheduler.ts`), because that
// parser disagrees with `SimpleCronExpression` on day-of-month + day-of-week combination semantics (OR vs
// AND — see the second test below) and `SimpleCronExpression` is the class `directory-sync-scheduler.ts`
// actually uses to run the job, so it's the one whose "would this ever fire" verdict must be pinned.
// `isValidPerRoute` mirrors the route's own combining logic exactly.
describe('reused cron validator boundary semantics (SimpleCronExpression / SchedulerService)', () => {
  function isValidPerRoute(cron: string): boolean {
    try {
      return new SimpleCronExpression(cron, 'UTC').hasNext()
    } catch {
      return false
    }
  }

  it.each([
    ['standard 5-field wildcard', '* * * * *', true],
    ['every 5 minutes (step syntax)', '*/5 * * * *', true],
    ['fixed daily time', '0 2 * * *', true],
    ['comma list of minutes', '0,15,30,45 * * * *', true],
    ['range with step', '0 9-17/2 * * *', true],
    ['Sunday as 7 (cron convention)', '0 0 * * 7', true],
    ['every Monday (day-of-month wildcard + weekday restricted)', '0 0 * * 1', true],
    ['6-field with seconds is NOT accepted', '0 0 2 * * *', false],
    ['4-field is NOT accepted', '0 2 * *', false],
    ['nonsense text', 'not a cron', false],
    ['out-of-range minute (60)', '60 2 * * *', false],
    ['out-of-range hour (25)', '0 25 * * *', false],
    ['out-of-range day-of-month (32)', '0 0 32 * *', false],
    ['out-of-range month (13)', '0 0 1 13 *', false],
    ['negative value', '-1 * * * *', false],
    ['zero step', '*/0 * * * *', false],
    ['Feb 30th (impossible calendar day, day-of-week wildcard)', '0 0 30 2 *', false],
    ['day-of-month 30 AND weekday Monday in February — impossible under AND-semantics', '0 0 30 2 1', false],
    ['empty string', '', false],
    ['whitespace only', '   ', false],
  ])('%s -> %s (%s)', (_label, cron, expected) => {
    expect(isValidPerRoute(cron)).toBe(expected)
  })

  it('documents WHY this reuses SimpleCronExpression instead of the multitable automation cron parser', async () => {
    // The multitable parser (`multitable/automation-scheduler.ts`) uses standard cron OR-semantics for
    // day-of-month + day-of-week: it would accept `0 0 30 2 1` as schedulable ("any Monday in February").
    // `SimpleCronExpression` (what `directory-sync-scheduler.ts` actually runs on) ANDs every field
    // instead, so it can NEVER match (no February 30th exists) and rejects it. Validating against the
    // multitable parser would have let this save as "valid" while the real scheduler silently dropped it
    // forever — exactly the bug roadmap §7.8 exists to close. This test fails loudly if the multitable
    // parser's semantics ever change to match `SimpleCronExpression`'s (at which point this comment, and
    // the design tradeoff it documents, should be revisited).
    const { parseCronExpression, cronHasNoMatchingDay } = await import('../../src/multitable/automation-scheduler')
    const cron = '0 0 30 2 1'
    expect(parseCronExpression(cron)).not.toBeNull()
    expect(cronHasNoMatchingDay(cron)).toBe(false) // multitable parser: OR-semantics -> "reachable"
    expect(isValidPerRoute(cron)).toBe(false) // SimpleCronExpression: AND-semantics -> never fires
  })
})
