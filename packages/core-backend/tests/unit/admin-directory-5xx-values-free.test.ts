import { DirectoryConnectionError } from '../../src/directory/connection-disable'
/**
 * #6163 S6 — routes/admin-directory.ts (mounted at /api/admin/directory): no 5xx body carries caught error
 * text, and the status of a directory-sync failure comes from the error's TYPE, not from a regex over its text.
 *
 * WHAT IS PINNED
 *   - Every catch clause in the route file is listed below (CATCH_SITES: `catch (x)`; BARE_CATCH_SITES:
 *     `catch {`), in source order, and the lists are compared with the file's AST — each clause named by the
 *     router registration or request helper that encloses it — and with the plain `catch (` count. A new catch
 *     without a case reds this file; so does a sendDirectoryFailure call the table does not know.
 *   - Untyped failure at every clause: the awaited service rejects with `Error('MARKER_x7q_<n>')`. A 5xx answer
 *     carries the route's own code and its FIXED sentence; neither the body nor any header contains the marker;
 *     where the route logs, the marker reached logger.warn (the text moved to the log, it did not vanish).
 *   - R-41: the five literal-400 sites that used to echo the caught text (provider, transport or database-driver
 *     text) no longer do, although they are 4xx: an untyped failure answers 400, the route's code and its FIXED
 *     sentence; a typed DingTalk failure answers the fixed sentence plus DingTalk's numeric errcode / HTTP status
 *     and never its errmsg; a developer-authored sentence thrown TYPED (DingTalkConfigValidationError, the
 *     directory errors on the test route) still shows as it is; the same sentence thrown untyped does not.
 *   - The three typed directory-sync errors through every sendDirectoryFailure site: 400 / 404 / 409 with the
 *     typed sentence and the route's code; the specific branches in front of the helper still win; a batch
 *     that commits nothing answers by the TYPE of its first failure.
 *   - The deprovision coded refusals keep their exact mapping after the move to literal statuses.
 *
 * HOW: handlers are invoked straight off the router stack with a response stub (never request(app), the CI
 * tripwire); the services are mocked at their module seams while the REAL error classes are kept.
 */
import type { Request, Response } from 'express'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import ts from 'typescript'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const intake = vi.hoisted(() => vi.fn())
vi.mock('../../src/directory/single-member-intake', () => ({ claimDingTalkDirectoryMember: intake }))

const memberComparisonMocks = vi.hoisted(() => ({
  readDirectoryMemberComparison: vi.fn(),
  applyDirectoryMemberBatch: vi.fn(),
}))
vi.mock('../../src/directory/member-comparison', () => memberComparisonMocks)

const syncMocks = vi.hoisted(() => ({
  acknowledgeDirectorySyncAlert: vi.fn(),
  admitDirectoryAccountUser: vi.fn(),
  batchAdmitDirectoryAccountUsers: vi.fn(),
  batchBindDirectoryAccounts: vi.fn(),
  batchUnbindDirectoryAccounts: vi.fn(),
  bindDirectoryAccount: vi.fn(),
  createDirectoryIntegration: vi.fn(),
  getDirectoryAccountSummary: vi.fn(),
  getDirectoryReviewItem: vi.fn(),
  getDirectorySyncRun: vi.fn(),
  getDirectorySyncScheduleSnapshot: vi.fn(),
  listDirectoryIntegrationAccounts: vi.fn(),
  listDirectoryIntegrationDepartments: vi.fn(),
  listDirectoryIntegrations: vi.fn(),
  listDirectoryReviewItems: vi.fn(),
  listDirectorySyncAlerts: vi.fn(),
  listDirectorySyncRuns: vi.fn(),
  previewDirectorySyncIntegration: vi.fn(),
  syncDirectoryIntegration: vi.fn(),
  testDirectoryIntegration: vi.fn(),
  unbindDirectoryAccount: vi.fn(),
  updateDirectoryIntegration: vi.fn(),
  updateDirectoryIntegrationIdentity: vi.fn(),
}))

const webLoginMocks = vi.hoisted(() => ({
  saveWebLoginSelection: vi.fn(),
  webLoginSelection: vi.fn(),
}))

const alertDeliveryMocks = vi.hoisted(() => ({
  getDirectoryInactiveLinkedMetric: vi.fn(),
  getDirectoryManagerBindingCoverage: vi.fn(),
}))

const workNotificationMocks = vi.hoisted(() => ({
  getDingTalkWorkNotificationRuntimeStatusFromStore: vi.fn(),
  saveDingTalkWorkNotificationAgentId: vi.fn(),
  testDingTalkWorkNotificationAgentId: vi.fn(),
}))

const workNotificationVerifyMocks = vi.hoisted(() => ({
  buildDingTalkWorkNotificationVerifyAuditMeta: vi.fn(() => ({})),
  verifyDingTalkWorkNotificationIntegration: vi.fn(),
}))

const approvalCardMocks = vi.hoisted(() => ({
  generateApprovalCardLinkSecret: vi.fn(),
  getApprovalCardConfigStatus: vi.fn(),
  saveApprovalCardPublicAppUrl: vi.fn(),
}))

const evidenceMocks = vi.hoisted(() => ({
  compensateSupersededDenyGrant: vi.fn(),
  listDeprovisionEffects: vi.fn(),
  listDeprovisionEvents: vi.fn(),
  previewDeprovisionForUser: vi.fn(),
  readDeprovisionRuntimeFlags: vi.fn(),
  restoreDeprovisionEvent: vi.fn(),
}))

const schedulerMocks = vi.hoisted(() => ({
  refreshDirectoryIntegrationSchedule: vi.fn(),
}))

const auditMocks = vi.hoisted(() => ({
  auditLog: vi.fn(),
}))

const pgMocks = vi.hoisted(() => ({
  query: vi.fn(),
  transaction: vi.fn(),
}))

const sourcesMocks = vi.hoisted(() => ({
  listDirectorySourcesSnapshot: vi.fn(),
  // MO-A2a: the readiness route serves the whole report (directory sources, registry, isolation) in one snapshot.
  readReadinessSnapshot: vi.fn(),
}))
vi.mock('../../src/org/readiness', () => sourcesMocks)

// MO-A1b source commands: the four services rejected; the switch variable on so each request reaches its catch.
vi.hoisted(() => { process.env.MULTI_ORG_DIRECTORY_SOURCES_ENABLED = 'true' })
const sourceCommandMocks = vi.hoisted(() => ({
  setDirectorySourcesEnforcement: vi.fn(),
  unbindDirectorySource: vi.fn(),
  rebindDirectorySource: vi.fn(),
  discardDirectorySource: vi.fn(),
}))
vi.mock('../../src/directory/org-directory-sources', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  ...sourceCommandMocks,
}))

const ownerReviewMocks = vi.hoisted(() => ({
  listDirectoryAccountOwnerConflicts: vi.fn(),
  retainDirectoryAccountOwner: vi.fn(),
}))
vi.mock('../../src/directory/account-owner-review', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../src/directory/account-owner-review')>(), ...ownerReviewMocks,
}))
const connectionMocks = vi.hoisted(() => ({ previewDirectoryConnectionDisable: vi.fn(), disableDirectoryConnection: vi.fn() }))
vi.mock('../../src/directory/connection-disable', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../src/directory/connection-disable')>(), ...connectionMocks,
}))

vi.mock('../../src/directory/directory-sync', async (importOriginal) => {
  // The REAL module, so the error classes the route checks with `instanceof` are the production ones;
  // only the service functions the router awaits are replaced.
  const actual = await importOriginal<typeof import('../../src/directory/directory-sync')>()
  return { ...actual, ...syncMocks }
})
vi.mock('../../src/auth/directory-web-login', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../src/auth/directory-web-login')>(), ...webLoginMocks,
}))
vi.mock('../../src/directory/directory-sync-alert-delivery', () => alertDeliveryMocks)
vi.mock('../../src/integrations/dingtalk/work-notification-settings', () => workNotificationMocks)
vi.mock('../../src/integrations/dingtalk/work-notification-verify', () => workNotificationVerifyMocks)
vi.mock('../../src/integrations/dingtalk/approval-card-config', () => approvalCardMocks)
vi.mock('../../src/directory/deprovision-evidence-api', () => evidenceMocks)
vi.mock('../../src/directory/directory-sync-scheduler', () => schedulerMocks)
vi.mock('../../src/audit/audit', () => ({ auditLog: auditMocks.auditLog }))
vi.mock('../../src/db/pg', () => ({
  query: pgMocks.query,
  transaction: pgMocks.transaction,
  pool: { query: pgMocks.query },
}))

import { Logger } from '../../src/core/logger'
import {
  DirectoryConflictError,
  DirectoryNotFoundError,
  DirectorySyncFrozenByTransferError,
  DirectorySyncInProgressError,
  DirectoryTenantChangeBlockedError,
  DirectoryValidationError,
} from '../../src/directory/directory-sync'
import {
  RECOVERY_CONFLICT_HTTP_CODE,
  RECOVERY_CONFLICT_HTTP_MESSAGE,
  RecoveryConflictError,
} from '../../src/db/recovery-conflict'
import { RECOVERY_AUTHORITY_BUSY_MARKER } from '../../src/multitable/recovery-authorization-stability'
import { DingTalkCorpNotAllowedError } from '../../src/integrations/dingtalk/runtime-policy'
import { DirectoryRoutingPolicyRequiredError, PullSourceCountUnavailableError } from '../../src/directory/pull-source-rule'
import { DirectoryRoutingGateBusyError, DirectoryRoutingGateUnavailableError } from '../../src/directory/pull-source-write-gate'
// NOT mocked: the R-41 typed validation sentence lives in its own module, so the route's `instanceof` sees the
// real class even though work-notification-settings / approval-card-config are replaced by factories above.
import { DingTalkConfigValidationError } from '../../src/integrations/dingtalk/config-validation-error'
import {
  DingTalkBusinessError,
  DingTalkIncompleteResponseError,
  DingTalkMalformedResponseError,
  DingTalkRequestError,
  DingTalkTimeoutError,
} from '../../src/integrations/dingtalk/transport'
import { adminDirectoryRouter } from '../../src/routes/admin-directory'
import { EncryptionMaterialError } from '../../src/security/encrypted-secrets'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const ROUTE_SOURCE = fs.readFileSync(path.resolve(HERE, '../../src/routes/admin-directory.ts'), 'utf8')

const MARKER = 'MARKER_x7q'
const EVENT_ID = '11111111-1111-4111-8111-111111111111'
const INTEGRATION_UUID = '22222222-2222-4222-8222-222222222222'
const RUN_ID = '33333333-3333-4333-8333-333333333333'

type Method = 'get' | 'post' | 'put'
interface Call {
  method: Method
  path: string
  params?: Record<string, string>
  query?: Record<string, unknown>
  body?: Record<string, unknown>
}
type Outcome =
  /** sendDirectoryFailure: the typed errors answer 400 / 404 / 409, anything else 500 with `fallback`. */
  | { kind: 'helper'; code: string; fallback: string }
  /** A fixed 5xx sentence written in the handler itself. */
  | { kind: 'fixed'; status: number; code: string; message: string; logged: boolean }
  /**
   * R-41: a literal-400 site that used to echo the caught text. It answers 400 with `fallback` (untyped), the
   * fallback plus DingTalk's numeric code (typed DingTalk failure), or a typed sentence as it is (`typed`).
   */
  | { kind: 'config400'; code: string; fallback: string; typed: Array<{ make: () => Error; message: string }> }
interface Site {
  /** `VERB /path` of the router registration, or `fn:<name>` of the request helper, enclosing the clause. */
  owner: string
  /** Which clause, when a handler has two. */
  clause?: string
  calls: Call[]
  /** Make the service this clause awaits fail with `error`. */
  fail: (error: unknown) => void
  outcome: Outcome
}
interface NoResponseCatch {
  owner: string
  /** Why this clause is not a response sink. */
  noResponse: string
}

const rejectWith = (fn: ReturnType<typeof vi.fn>) => (error: unknown) => {
  fn.mockRejectedValue(error)
}
const helper = (code: string, fallback: string): Outcome => ({ kind: 'helper', code, fallback })
const configTyped = (message: string) => ({ make: () => new DingTalkConfigValidationError(message), message })
/** R-41 follow-up: production refusing to encrypt / decrypt for want of material — values-free, shown as it is. */
const ENCRYPTION_MATERIAL_ISSUES = ['ENCRYPTION_KEY not configured / not set', 'ENCRYPTION_SALT uses the built-in default placeholder value']
const encryptionMaterialTyped = {
  make: () => new EncryptionMaterialError([...ENCRYPTION_MATERIAL_ISSUES]),
  message: `Invalid encryption material for production: ${ENCRYPTION_MATERIAL_ISSUES.join('; ')}`,
}
const fixed500 = (code: string, message: string): Outcome => ({ kind: 'fixed', status: 500, code, message, logged: false })

const INTEGRATION = { integrationId: 'd1000000-0000-4000-8000-000000000001' }
const SOURCE = { sourceId: 'd6000000-0000-4000-8000-000000000006' }
const ACCOUNT = { accountId: 'ac000000-0000-4000-8000-000000000001' }

/** Every `catch (x)` clause of routes/admin-directory.ts, in source order. */
const CATCH_SITES: Site[] = [
  {
    owner: 'fn:handleDirectoryWebLogin',
    calls: [
      { method: 'get', path: '/integrations/:integrationId/web-login', params: INTEGRATION },
      { method: 'put', path: '/integrations/:integrationId/web-login', params: INTEGRATION, body: { redirectUri: null } },
    ],
    fail: (error) => {
      webLoginMocks.webLoginSelection.mockRejectedValue(error)
      webLoginMocks.saveWebLoginSelection.mockRejectedValue(error)
    },
    outcome: { kind: 'fixed', status: 503, code: 'DIRECTORY_WEB_LOGIN', message: '无法读取或保存网页登录配置。', logged: false },
  },
  {
    owner: 'GET /dingtalk/work-notification',
    calls: [{ method: 'get', path: '/dingtalk/work-notification' }],
    fail: rejectWith(workNotificationMocks.getDingTalkWorkNotificationRuntimeStatusFromStore),
    outcome: helper('DINGTALK_WORK_NOTIFICATION_STATUS_FAILED', 'Failed to load DingTalk work notification status'),
  },
  {
    owner: 'POST /dingtalk/work-notification/test',
    calls: [{ method: 'post', path: '/dingtalk/work-notification/test', body: {} }],
    fail: rejectWith(workNotificationMocks.testDingTalkWorkNotificationAgentId),
    outcome: {
      kind: 'config400',
      code: 'DINGTALK_WORK_NOTIFICATION_TEST_FAILED',
      fallback: 'Failed to test DingTalk work notification Agent ID',
      typed: [configTyped('DingTalk Agent ID must be 1-32 numeric characters'), configTyped('DingTalk directory integration not found'), encryptionMaterialTyped],
    },
  },
  {
    owner: 'PUT /dingtalk/work-notification',
    calls: [{ method: 'put', path: '/dingtalk/work-notification', body: {} }],
    fail: rejectWith(workNotificationMocks.saveDingTalkWorkNotificationAgentId),
    outcome: {
      kind: 'config400',
      code: 'DINGTALK_WORK_NOTIFICATION_SAVE_FAILED',
      fallback: 'Failed to save DingTalk work notification Agent ID',
      typed: [configTyped('integrationId is required'), configTyped('DingTalk appSecret is required'), encryptionMaterialTyped],
    },
  },
  {
    owner: 'GET /integrations/:integrationId/disable-preview',
    calls: [{ method: 'get', path: '/integrations/:integrationId/disable-preview', params: INTEGRATION, query: { scope: 'integration' } }],
    fail: rejectWith(connectionMocks.previewDirectoryConnectionDisable),
    outcome: helper('DIRECTORY_DISABLE_PREVIEW_FAILED', 'Failed to preview connection disable'),
  },
  {
    owner: 'POST /integrations/:integrationId/disable',
    calls: [{ method: 'post', path: '/integrations/:integrationId/disable', params: INTEGRATION, body: { scope: 'integration' } }],
    fail: rejectWith(connectionMocks.disableDirectoryConnection),
    outcome: helper('DIRECTORY_DISABLE_FAILED', 'Failed to disable connection'),
  },
  {
    owner: 'POST /dingtalk/work-notification/verify',
    // The uuid check runs before the try: the body must carry a uuid-shaped integrationId for a probe to
    // reach the clause at all.
    calls: [{ method: 'post', path: '/dingtalk/work-notification/verify', body: { integrationId: INTEGRATION_UUID, level: 'config' } }],
    fail: rejectWith(workNotificationVerifyMocks.verifyDingTalkWorkNotificationIntegration),
    outcome: {
      kind: 'config400',
      code: 'DINGTALK_WORK_NOTIFICATION_VERIFY_FAILED',
      fallback: 'Failed to verify DingTalk work notification integration',
      typed: [configTyped('level must be one of config, token, send'), configTyped('recipientUserId is required for level send'), encryptionMaterialTyped],
    },
  },
  {
    owner: 'GET /integrations',
    calls: [{ method: 'get', path: '/integrations' }],
    fail: rejectWith(syncMocks.listDirectoryIntegrations),
    outcome: helper('DIRECTORY_LIST_FAILED', 'Failed to load directory integrations'),
  },
  {
    owner: 'GET /sources',
    calls: [{ method: 'get', path: '/sources' }],
    fail: rejectWith(sourcesMocks.listDirectorySourcesSnapshot),
    outcome: helper('DIRECTORY_SOURCES_FAILED', 'Failed to load directory sources'),
  },
  {
    owner: 'GET /sources/readiness',
    calls: [{ method: 'get', path: '/sources/readiness' }],
    fail: rejectWith(sourcesMocks.readReadinessSnapshot),
    outcome: helper('DIRECTORY_SOURCES_READINESS_FAILED', 'Failed to load directory source readiness'),
  },
  {
    owner: 'POST /sources/enforcement',
    calls: [{ method: 'post', path: '/sources/enforcement', body: { mode: 'enforcing' } }],
    fail: rejectWith(sourceCommandMocks.setDirectorySourcesEnforcement),
    outcome: helper('DIRECTORY_SOURCES_ENFORCEMENT_FAILED', 'Failed to switch directory sources'),
  },
  {
    owner: 'POST /sources/:sourceId/unbind',
    calls: [{ method: 'post', path: '/sources/:sourceId/unbind', params: SOURCE, body: { expectedRevision: 1 } }],
    fail: rejectWith(sourceCommandMocks.unbindDirectorySource),
    outcome: helper('DIRECTORY_SOURCE_UNBIND_FAILED', 'Failed to unbind directory source'),
  },
  {
    owner: 'POST /sources/:sourceId/rebind',
    calls: [{ method: 'post', path: '/sources/:sourceId/rebind', params: SOURCE, body: { expectedRevision: 1 } }],
    fail: rejectWith(sourceCommandMocks.rebindDirectorySource),
    outcome: helper('DIRECTORY_SOURCE_REBIND_FAILED', 'Failed to rebind directory source'),
  },
  {
    owner: 'DELETE /sources/:sourceId',
    calls: [{ method: 'delete', path: '/sources/:sourceId', params: SOURCE, body: { expectedRevision: 1 } }],
    fail: rejectWith(sourceCommandMocks.discardDirectorySource),
    outcome: helper('DIRECTORY_SOURCE_DISCARD_FAILED', 'Failed to discard directory source'),
  },
  {
    owner: 'POST /integrations',
    calls: [{ method: 'post', path: '/integrations', body: {} }],
    fail: rejectWith(syncMocks.createDirectoryIntegration),
    outcome: helper('DIRECTORY_CREATE_FAILED', 'Failed to create directory integration'),
  },
  {
    owner: 'PUT /integrations/:integrationId',
    clause: 'saved-timezone read',
    // A cron with no scheduleTimezone key makes the route read the saved zone before validating.
    calls: [{ method: 'put', path: '/integrations/:integrationId', params: INTEGRATION, body: { scheduleCron: '0 2 * * *' } }],
    fail: rejectWith(syncMocks.getDirectorySyncScheduleSnapshot),
    outcome: {
      kind: 'fixed',
      status: 503,
      code: 'DIRECTORY_SCHEDULE_CONFIG_UNREADABLE',
      message: 'Could not read the integration\'s saved schedule timezone, so scheduleCron cannot be validated against the zone it will run in. No change was made; retry.',
      logged: true,
    },
  },
  {
    owner: 'PUT /integrations/:integrationId',
    clause: 'update',
    calls: [{ method: 'put', path: '/integrations/:integrationId', params: INTEGRATION, body: {} }],
    fail: rejectWith(syncMocks.updateDirectoryIntegration),
    outcome: helper('DIRECTORY_UPDATE_FAILED', 'Failed to update directory integration'),
  },
  {
    owner: 'PUT /integrations/:integrationId/identity',
    calls: [{ method: 'put', path: '/integrations/:integrationId/identity', params: INTEGRATION, body: {} }],
    fail: rejectWith(syncMocks.updateDirectoryIntegrationIdentity),
    outcome: helper('DIRECTORY_IDENTITY_UPDATE_FAILED', 'Failed to save directory identity metadata'),
  },
  {
    owner: 'GET /integrations/:integrationId/approval-card-config',
    calls: [{ method: 'get', path: '/integrations/:integrationId/approval-card-config', params: INTEGRATION }],
    fail: rejectWith(approvalCardMocks.getApprovalCardConfigStatus),
    outcome: helper('APPROVAL_CARD_CONFIG_STATUS_FAILED', 'Failed to load approval card config status'),
  },
  {
    owner: 'POST /integrations/:integrationId/approval-card-config/secret/generate',
    calls: [{ method: 'post', path: '/integrations/:integrationId/approval-card-config/secret/generate', params: INTEGRATION }],
    fail: rejectWith(approvalCardMocks.generateApprovalCardLinkSecret),
    outcome: {
      kind: 'config400',
      code: 'APPROVAL_CARD_SECRET_GENERATE_FAILED',
      fallback: 'Failed to generate approval card link secret',
      typed: [configTyped('DingTalk directory integration not found'), encryptionMaterialTyped],
    },
  },
  {
    owner: 'PUT /integrations/:integrationId/approval-card-config',
    calls: [{ method: 'put', path: '/integrations/:integrationId/approval-card-config', params: INTEGRATION, body: { publicAppUrl: '' } }],
    fail: rejectWith(approvalCardMocks.saveApprovalCardPublicAppUrl),
    outcome: {
      kind: 'config400',
      code: 'APPROVAL_CARD_CONFIG_SAVE_FAILED',
      fallback: 'Failed to save approval card config',
      typed: [configTyped('publicAppUrl must be an absolute http(s) URL'), configTyped('publicAppUrl must use http or https'), encryptionMaterialTyped],
    },
  },
  {
    owner: 'POST /integrations/test',
    calls: [{ method: 'post', path: '/integrations/test', body: {} }],
    fail: rejectWith(syncMocks.testDirectoryIntegration),
    outcome: {
      kind: 'config400',
      code: 'DIRECTORY_TEST_FAILED',
      fallback: 'Failed to test directory integration',
      typed: [
        { make: () => new DirectoryValidationError('appSecret is required'), message: 'appSecret is required' },
        { make: () => new DirectoryNotFoundError('Directory integration not found'), message: 'Directory integration not found' },
        { make: () => new DirectoryConflictError('Directory account binding changed; retry the operation'), message: 'Directory account binding changed; retry the operation' },
        {
          make: () => new DingTalkCorpNotAllowedError('Directory integration corpId is required when DINGTALK_ALLOWED_CORP_IDS is configured', null),
          message: 'Directory integration corpId is required when DINGTALK_ALLOWED_CORP_IDS is configured',
        },
        encryptionMaterialTyped,
      ],
    },
  },
  {
    owner: 'POST /integrations/:integrationId/sync',
    clause: 'async start, before the run row exists',
    calls: [{ method: 'post', path: '/integrations/:integrationId/sync', params: INTEGRATION, body: { async: true } }],
    fail: rejectWith(syncMocks.syncDirectoryIntegration),
    outcome: helper('DIRECTORY_SYNC_FAILED', 'Failed to start directory sync'),
  },
  {
    owner: 'POST /integrations/:integrationId/sync',
    clause: 'synchronous run',
    calls: [{ method: 'post', path: '/integrations/:integrationId/sync', params: INTEGRATION, body: {} }],
    fail: rejectWith(syncMocks.syncDirectoryIntegration),
    outcome: helper('DIRECTORY_SYNC_FAILED', 'Failed to sync directory integration'),
  },
  {
    owner: 'POST /integrations/:integrationId/sync/preview',
    calls: [{ method: 'post', path: '/integrations/:integrationId/sync/preview', params: INTEGRATION }],
    fail: rejectWith(syncMocks.previewDirectorySyncIntegration),
    outcome: helper('DIRECTORY_SYNC_PREVIEW_FAILED', 'Failed to preview directory sync'),
  },
  {
    owner: 'GET /integrations/:integrationId/member-comparison',
    calls: [{ method: 'get', path: '/integrations/:integrationId/member-comparison', params: INTEGRATION }],
    fail: rejectWith(memberComparisonMocks.readDirectoryMemberComparison),
    outcome: helper('DIRECTORY_MEMBER_COMPARISON_FAILED', 'Failed to compare directory members'),
  },
  {
    owner: 'POST /integrations/:integrationId/member-batch',
    calls: [{
      method: 'post',
      path: '/integrations/:integrationId/member-batch',
      params: INTEGRATION,
      body: { action: 'create', members: [{ externalUserId: 'member-1', selectionKey: '0'.repeat(64) }] },
    }],
    fail: rejectWith(memberComparisonMocks.applyDirectoryMemberBatch),
    outcome: helper('DIRECTORY_MEMBER_BATCH_FAILED', 'Failed to process directory member selection'),
  },
  {
    owner: 'POST /integrations/:integrationId/single-member-intake',
    calls: [{ method: 'post', path: '/integrations/:integrationId/single-member-intake', params: INTEGRATION, body: { externalUserId: 'member-1' } }],
    fail: rejectWith(intake),
    outcome: helper('DIRECTORY_SINGLE_MEMBER_INTAKE_FAILED', 'Failed to take in directory member'),
  },
  {
    owner: 'GET /integrations/:integrationId/runs',
    calls: [{ method: 'get', path: '/integrations/:integrationId/runs', params: INTEGRATION }],
    fail: rejectWith(syncMocks.listDirectorySyncRuns),
    outcome: helper('DIRECTORY_RUNS_FAILED', 'Failed to load sync runs'),
  },
  {
    owner: 'GET /integrations/:integrationId/runs/:runId',
    calls: [{ method: 'get', path: '/integrations/:integrationId/runs/:runId', params: { ...INTEGRATION, runId: RUN_ID } }],
    fail: rejectWith(syncMocks.getDirectorySyncRun),
    outcome: helper('DIRECTORY_RUN_FAILED', 'Failed to load sync run'),
  },
  {
    owner: 'GET /integrations/:integrationId/runs/:runId/ownership-conflicts',
    calls: [{ method: 'get', path: '/integrations/:integrationId/runs/:runId/ownership-conflicts', params: { ...INTEGRATION, runId: RUN_ID } }],
    fail: rejectWith(ownerReviewMocks.listDirectoryAccountOwnerConflicts),
    outcome: helper('DIRECTORY_OWNER_REVIEW_FAILED', 'Failed to load directory ownership conflicts'),
  },
  {
    owner: 'POST /integrations/:integrationId/runs/:runId/ownership-conflicts/:accountId/retain',
    calls: [{ method: 'post', path: '/integrations/:integrationId/runs/:runId/ownership-conflicts/:accountId/retain', params: { ...INTEGRATION, ...ACCOUNT, runId: RUN_ID } }],
    fail: rejectWith(ownerReviewMocks.retainDirectoryAccountOwner),
    outcome: helper('DIRECTORY_OWNER_REVIEW_FAILED', 'Failed to retain directory account ownership'),
  },
  {
    owner: 'GET /integrations/:integrationId/schedule',
    calls: [{ method: 'get', path: '/integrations/:integrationId/schedule', params: INTEGRATION }],
    fail: rejectWith(syncMocks.getDirectorySyncScheduleSnapshot),
    outcome: helper('DIRECTORY_SCHEDULE_FAILED', 'Failed to load directory schedule'),
  },
  {
    owner: 'GET /integrations/:integrationId/alerts',
    calls: [{ method: 'get', path: '/integrations/:integrationId/alerts', params: INTEGRATION }],
    fail: rejectWith(syncMocks.listDirectorySyncAlerts),
    outcome: helper('DIRECTORY_ALERTS_FAILED', 'Failed to load directory alerts'),
  },
  {
    owner: 'GET /integrations/:integrationId/review-items',
    calls: [{ method: 'get', path: '/integrations/:integrationId/review-items', params: INTEGRATION }],
    fail: rejectWith(syncMocks.listDirectoryReviewItems),
    outcome: helper('DIRECTORY_REVIEW_ITEMS_FAILED', 'Failed to load directory review items'),
  },
  {
    owner: 'GET /integrations/:integrationId/accounts',
    calls: [{ method: 'get', path: '/integrations/:integrationId/accounts', params: INTEGRATION }],
    fail: rejectWith(syncMocks.listDirectoryIntegrationAccounts),
    outcome: helper('DIRECTORY_ACCOUNTS_FAILED', 'Failed to load directory accounts'),
  },
  {
    owner: 'GET /integrations/:integrationId/departments',
    calls: [{ method: 'get', path: '/integrations/:integrationId/departments', params: INTEGRATION }],
    fail: rejectWith(syncMocks.listDirectoryIntegrationDepartments),
    outcome: helper('DIRECTORY_DEPARTMENTS_FAILED', 'Failed to load directory departments'),
  },
  {
    owner: 'GET /integrations/:integrationId/manager-coverage',
    calls: [{ method: 'get', path: '/integrations/:integrationId/manager-coverage', params: INTEGRATION }],
    fail: rejectWith(alertDeliveryMocks.getDirectoryManagerBindingCoverage),
    outcome: helper('DIRECTORY_MANAGER_COVERAGE_FAILED', 'Failed to load directory manager binding coverage'),
  },
  {
    owner: 'GET /integrations/:integrationId/inactive-linked',
    calls: [{ method: 'get', path: '/integrations/:integrationId/inactive-linked', params: INTEGRATION }],
    fail: rejectWith(alertDeliveryMocks.getDirectoryInactiveLinkedMetric),
    outcome: helper('DIRECTORY_INACTIVE_LINKED_FAILED', 'Failed to load directory inactive-linked metric'),
  },
  {
    owner: 'GET /accounts/:accountId',
    calls: [{ method: 'get', path: '/accounts/:accountId', params: ACCOUNT }],
    fail: rejectWith(syncMocks.getDirectoryAccountSummary),
    outcome: helper('DIRECTORY_ACCOUNT_FAILED', 'Failed to load directory account'),
  },
  {
    owner: 'GET /accounts/:accountId/review-item',
    calls: [{ method: 'get', path: '/accounts/:accountId/review-item', params: ACCOUNT }],
    fail: rejectWith(syncMocks.getDirectoryReviewItem),
    outcome: helper('DIRECTORY_REVIEW_ITEM_FAILED', 'Failed to load directory review item'),
  },
  {
    owner: 'POST /accounts/:accountId/bind',
    calls: [{ method: 'post', path: '/accounts/:accountId/bind', params: ACCOUNT, body: { localUserRef: 'user-1' } }],
    fail: rejectWith(syncMocks.bindDirectoryAccount),
    outcome: helper('DIRECTORY_BIND_FAILED', 'Failed to bind directory account'),
  },
  {
    owner: 'POST /accounts/:accountId/admit-user',
    calls: [{ method: 'post', path: '/accounts/:accountId/admit-user', params: ACCOUNT, body: { name: 'New User', email: 'new@example.com' } }],
    fail: rejectWith(syncMocks.admitDirectoryAccountUser),
    outcome: helper('DIRECTORY_ADMISSION_FAILED', 'Failed to create and bind local user for directory account'),
  },
  {
    owner: 'POST /accounts/batch-bind',
    calls: [{ method: 'post', path: '/accounts/batch-bind', body: { bindings: [{ accountId: 'ac000000-0000-4000-8000-000000000001', localUserRef: 'user-1' }] } }],
    fail: rejectWith(syncMocks.batchBindDirectoryAccounts),
    outcome: helper('DIRECTORY_BATCH_BIND_FAILED', 'Failed to batch bind directory accounts'),
  },
  {
    owner: 'POST /accounts/batch-admit-users',
    calls: [{ method: 'post', path: '/accounts/batch-admit-users', body: { accountIds: ['ac000000-0000-4000-8000-000000000001'] } }],
    fail: rejectWith(syncMocks.batchAdmitDirectoryAccountUsers),
    outcome: helper('DIRECTORY_BATCH_ADMISSION_FAILED', 'Failed to batch create and bind local users for directory accounts'),
  },
  {
    owner: 'POST /accounts/:accountId/unbind',
    calls: [{ method: 'post', path: '/accounts/:accountId/unbind', params: ACCOUNT, body: {} }],
    fail: rejectWith(syncMocks.unbindDirectoryAccount),
    outcome: helper('DIRECTORY_UNBIND_FAILED', 'Failed to unbind directory account'),
  },
  {
    owner: 'POST /accounts/batch-unbind',
    calls: [{ method: 'post', path: '/accounts/batch-unbind', body: { accountIds: ['ac000000-0000-4000-8000-000000000001'] } }],
    fail: rejectWith(syncMocks.batchUnbindDirectoryAccounts),
    outcome: helper('DIRECTORY_BATCH_UNBIND_FAILED', 'Failed to batch unbind directory accounts'),
  },
  {
    owner: 'POST /alerts/:alertId/ack',
    calls: [{ method: 'post', path: '/alerts/:alertId/ack', params: { alertId: 'a1000000-0000-4000-8000-000000000001' } }],
    fail: rejectWith(syncMocks.acknowledgeDirectorySyncAlert),
    outcome: helper('DIRECTORY_ALERT_ACK_FAILED', 'Failed to acknowledge directory alert'),
  },
  {
    owner: 'fn:restoreDeprovisionEventForRequest',
    calls: [
      { method: 'post', path: '/deprovision/events/:eventId/restore', params: { eventId: EVENT_ID }, body: { mode: 'rehire' } },
      { method: 'post', path: '/deprovision-events/:eventId/reactivate', params: { eventId: EVENT_ID }, body: {} },
      { method: 'post', path: '/deprovision-events/:eventId/force-reactivate', params: { eventId: EVENT_ID }, body: {} },
    ],
    fail: rejectWith(evidenceMocks.restoreDeprovisionEvent),
    outcome: fixed500('DEPROVISION_RESTORE_FAILED', 'Restore failed'),
  },
  {
    owner: 'fn:compensateSupersededDenyGrantForRequest',
    calls: [{ method: 'post', path: '/deprovision-events/:eventId/compensate-orphan-deny', params: { eventId: EVENT_ID }, body: { confirm: true, note: 'orphan deny row' } }],
    fail: rejectWith(evidenceMocks.compensateSupersededDenyGrant),
    outcome: fixed500('DEPROVISION_COMPENSATION_FAILED', 'Deny-row compensation failed'),
  },
  {
    owner: 'GET /deprovision/preview/:userId',
    calls: [{ method: 'get', path: '/deprovision/preview/:userId', params: { userId: 'user-1' }, query: { integrationId: INTEGRATION_UUID } }],
    fail: rejectWith(evidenceMocks.previewDeprovisionForUser),
    outcome: fixed500('DEPROVISION_PREVIEW_FAILED', 'Preview failed'),
  },
]

/** Every `catch {` clause (no binding: nothing caught can be echoed), in source order. */
const BARE_CATCH_SITES: Array<Site | NoResponseCatch> = [
  { owner: 'fn:isDirectoryScheduleCronValid', noResponse: 'returns false; the handler answers 400 DIRECTORY_SCHEDULE_CRON_INVALID itself' },
  { owner: 'fn:isDirectoryScheduleCronParseable', noResponse: 'returns false; the handler answers 400 DIRECTORY_SCHEDULE_CRON_INVALID itself' },
  {
    owner: 'fn:listDeprovisionEventsForRequest',
    calls: [
      { method: 'get', path: '/deprovision/events' },
      { method: 'get', path: '/integrations/:integrationId/deprovision-events', params: { integrationId: INTEGRATION_UUID } },
    ],
    fail: rejectWith(evidenceMocks.listDeprovisionEvents),
    outcome: fixed500('DEPROVISION_EVENTS_FAILED', 'List events failed'),
  },
  {
    owner: 'fn:listDeprovisionEffectsForRequest',
    calls: [
      { method: 'get', path: '/deprovision-events/:eventId/effects', params: { eventId: EVENT_ID } },
      { method: 'get', path: '/deprovision/events/:eventId/effects', params: { eventId: EVENT_ID } },
    ],
    fail: rejectWith(evidenceMocks.listDeprovisionEffects),
    outcome: fixed500('DEPROVISION_EFFECTS_FAILED', 'List effects failed'),
  },
]

const isSite = (entry: Site | NoResponseCatch): entry is Site => 'calls' in entry
const RESPONDING_SITES: Site[] = [...CATCH_SITES, ...BARE_CATCH_SITES.filter(isSite)]
const HELPER_SITES = CATCH_SITES.filter((site) => site.outcome.kind === 'helper')
const CONFIG_400_SITES = CATCH_SITES.filter((site) => site.outcome.kind === 'config400')
const siteName = (site: Site): string => (site.clause ? `${site.owner} (${site.clause})` : site.owner)

/** A batch route whose service resolved with every item failed (nothing committed). */
interface NothingCommitted {
  call: Call
  resolve: (failure: unknown, failureText: string) => void
  code: string
  fallback: string
}
const NOTHING_COMMITTED: NothingCommitted[] = [
  {
    call: CATCH_SITES.find((s) => s.owner === 'POST /accounts/batch-bind')!.calls[0],
    resolve: (failure, failureText) => {
      syncMocks.batchBindDirectoryAccounts.mockResolvedValue({
        succeeded: [],
        failed: [{ accountId: 'ac000000-0000-4000-8000-000000000001', error: failureText }],
        failedErrors: [failure],
      })
    },
    code: 'DIRECTORY_BATCH_BIND_FAILED',
    fallback: 'Failed to batch bind directory accounts',
  },
  {
    call: CATCH_SITES.find((s) => s.owner === 'POST /accounts/batch-admit-users')!.calls[0],
    resolve: (failure, failureText) => {
      syncMocks.batchAdmitDirectoryAccountUsers.mockResolvedValue({
        succeeded: [],
        failed: [{ accountId: 'ac000000-0000-4000-8000-000000000001', error: failureText }],
        failedErrors: [failure],
      })
    },
    code: 'DIRECTORY_BATCH_ADMISSION_FAILED',
    fallback: 'Failed to batch create and bind local users for directory accounts',
  },
  {
    call: CATCH_SITES.find((s) => s.owner === 'POST /accounts/batch-unbind')!.calls[0],
    resolve: (failure, failureText) => {
      syncMocks.batchUnbindDirectoryAccounts.mockResolvedValue({
        succeeded: [],
        failed: [{ accountId: 'ac000000-0000-4000-8000-000000000001', error: failureText }],
        failedErrors: [failure],
      })
    },
    code: 'DIRECTORY_BATCH_UNBIND_FAILED',
    fallback: 'Failed to batch unbind directory accounts',
  },
]

const TYPED = [
  { name: 'DirectoryValidationError', make: (m: string) => new DirectoryValidationError(m), status: 400, message: 'integrationId is required' },
  { name: 'DirectoryNotFoundError', make: (m: string) => new DirectoryNotFoundError(m), status: 404, message: 'Directory account not found' },
  { name: 'DirectoryConflictError', make: (m: string) => new DirectoryConflictError(m), status: 409, message: 'Directory account binding changed; retry the operation' },
] as const

// ── harness ──────────────────────────────────────────────────────────────────────────────────────────

interface StubResponse {
  statusCode: number
  body: unknown
  headers: Record<string, string>
}

function stubResponse(): StubResponse & Record<string, unknown> {
  const headers: Record<string, string> = {}
  const record = (name: unknown, value: unknown) => {
    headers[String(name).toLowerCase()] = String(value)
  }
  return {
    statusCode: 200,
    body: undefined,
    headers,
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
    send(payload: unknown) {
      this.body = payload
      this.headersSent = true
      return this
    },
    setHeader(name: string, value: unknown) {
      record(name, value)
      return this
    },
    set(field: string | Record<string, unknown>, value?: unknown) {
      if (typeof field === 'string') record(field, value)
      else for (const [name, v] of Object.entries(field)) record(name, v)
      return this
    },
    header(field: string, value: unknown) {
      record(field, value)
      return this
    },
    getHeader(name: string) {
      return headers[String(name).toLowerCase()]
    },
  }
}

type RouteLayer = {
  route?: {
    path: string
    methods: Record<string, boolean>
    stack: Array<{ handle: (req: Request, res: Response, next: (err?: unknown) => void) => unknown }>
  }
}

async function invoke(call: Call): Promise<StubResponse> {
  const router = adminDirectoryRouter() as unknown as { stack: RouteLayer[] }
  const layer = router.stack.find((entry) => entry.route?.path === call.path && entry.route?.methods?.[call.method])
  if (!layer?.route) throw new Error(`Route ${call.method.toUpperCase()} ${call.path} not found`)
  const res = stubResponse()
  const req = {
    method: call.method.toUpperCase(),
    url: call.path,
    headers: {},
    params: call.params ?? {},
    query: call.query ?? {},
    body: call.body ?? {},
    // The legacy admin claim short-circuits the module-local ensurePlatformAdmin's RBAC read.
    user: { id: 'admin-1', role: 'admin' },
  } as unknown as Request
  let forwarded: unknown
  await layer.route.stack[layer.route.stack.length - 1].handle(req, res as unknown as Response, (err?: unknown) => {
    forwarded = err
  })
  if (forwarded) throw forwarded
  return res
}

const describeCall = (call: Call): string => `${call.method.toUpperCase()} ${call.path}`
const bodyAndHeaders = (res: StubResponse): string => JSON.stringify(res.body) + JSON.stringify(res.headers)
const markerError = (): Error & { code: string } =>
  Object.assign(new Error(RECOVERY_AUTHORITY_BUSY_MARKER), { code: '40001' })

let warnSpy: ReturnType<typeof vi.spyOn>
/** Every string handed to logger.warn (message and meta values), unescaped. */
function collectStrings(value: unknown, out: string[] = []): string[] {
  if (typeof value === 'string') out.push(value)
  else if (value && typeof value === 'object') for (const v of Object.values(value)) collectStrings(v, out)
  return out
}
const loggedTexts = (): string => collectStrings(warnSpy.mock.calls).join('\n')

beforeEach(() => {
  for (const group of [ownerReviewMocks, memberComparisonMocks, connectionMocks, syncMocks, webLoginMocks, alertDeliveryMocks, workNotificationMocks, workNotificationVerifyMocks, approvalCardMocks, evidenceMocks, schedulerMocks, auditMocks]) {
    for (const fn of Object.values(group)) fn.mockReset()
  }
  workNotificationVerifyMocks.buildDingTalkWorkNotificationVerifyAuditMeta.mockReturnValue({})
  evidenceMocks.readDeprovisionRuntimeFlags.mockReturnValue({})
  auditMocks.auditLog.mockResolvedValue(undefined)
  // Silences the route's warn logs and lets a probe check that the caught text reached the log.
  warnSpy = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined)
})

afterEach(() => {
  warnSpy.mockRestore()
})

// ── enumeration ──────────────────────────────────────────────────────────────────────────────────────

/** Each catch clause in `text`, named by the `router.<verb>('<path>', …)` call or function declaration enclosing it. */
function catchClausesIn(text: string): Array<{ owner: string; binding: boolean }> {
  const sf = ts.createSourceFile('admin-directory.ts', text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS)
  const ownerOf = (node: ts.Node): string => {
    for (let cur: ts.Node | undefined = node.parent; cur; cur = cur.parent) {
      if (
        ts.isCallExpression(cur)
        && ts.isPropertyAccessExpression(cur.expression)
        && ts.isIdentifier(cur.expression.expression)
        && cur.expression.expression.text === 'router'
        && cur.arguments.length > 0
        && ts.isStringLiteralLike(cur.arguments[0])
      ) {
        return `${cur.expression.name.text.toUpperCase()} ${cur.arguments[0].text}`
      }
      if (ts.isFunctionDeclaration(cur) && cur.name) return `fn:${cur.name.text}`
    }
    return '<module>'
  }
  const out: Array<{ owner: string; binding: boolean }> = []
  const visit = (node: ts.Node): void => {
    if (ts.isCatchClause(node)) out.push({ owner: ownerOf(node), binding: node.variableDeclaration !== undefined })
    ts.forEachChild(node, visit)
  }
  visit(sf)
  return out
}

describe('routes/admin-directory.ts — every catch clause is enumerated (#6163 S6)', () => {
  it('CATCH_SITES lists every `catch (x)` clause and BARE_CATCH_SITES every `catch {`, in source order', () => {
    const clauses = catchClausesIn(ROUTE_SOURCE)
    expect(clauses.filter((c) => c.binding).map((c) => c.owner)).toEqual(CATCH_SITES.map((s) => s.owner))
    expect(clauses.filter((c) => !c.binding).map((c) => c.owner)).toEqual(BARE_CATCH_SITES.map((s) => s.owner))
    // The plain-text count, so a clause the AST walk could misread still has to be listed.
    expect(ROUTE_SOURCE.split('catch (').length - 1).toBe(CATCH_SITES.length)
    expect(CATCH_SITES.length).toBe(51)
  })

  it('every sendDirectoryFailure call in the route is a helper site of the table, with its code and literal fallback', () => {
    const calls = [...ROUTE_SOURCE.matchAll(/sendDirectoryFailure\(res, error, '([A-Z_]+)', '([^']+)'\)/g)]
      .map((m) => `${m[1]} | ${m[2]}`)
    const listed = HELPER_SITES.map((s) => (s.outcome.kind === 'helper' ? `${s.outcome.code} | ${s.outcome.fallback}` : ''))
    // Every call passes literals (the regex would not match anything else), and the two lists agree.
    expect(ROUTE_SOURCE.split('sendDirectoryFailure(').length - 1).toBe(calls.length + 1) // + the declaration
    expect(calls).toEqual(listed)
  })

  it('R-41: the five literal-400 sites that used to echo, plus the verification route, are the config sites, and no body reads a caught text any more', () => {
    expect(CONFIG_400_SITES.map((s) => s.outcome.kind === 'config400' && s.outcome.code)).toEqual([
      'DINGTALK_WORK_NOTIFICATION_TEST_FAILED',
      'DINGTALK_WORK_NOTIFICATION_SAVE_FAILED',
      'DINGTALK_WORK_NOTIFICATION_VERIFY_FAILED',
      'APPROVAL_CARD_SECRET_GENERATE_FAILED',
      'APPROVAL_CARD_CONFIG_SAVE_FAILED',
      'DIRECTORY_TEST_FAILED',
    ])
    // Every one answers through the R-41 responder with its literal code and fallback.
    const calls = [...ROUTE_SOURCE.matchAll(/sendDirectoryConfigFailure\(res, error, '([A-Z_]+)', '([^']+)', [A-Z_]+\)/g)]
      .map((m) => `${m[1]} | ${m[2]}`)
    expect(ROUTE_SOURCE.split('sendDirectoryConfigFailure(').length - 1).toBe(calls.length + 1) // + the declaration
    expect(calls).toEqual(CONFIG_400_SITES.map((s) => (s.outcome.kind === 'config400' ? `${s.outcome.code} | ${s.outcome.fallback}` : '')))
    // readErrorMessage (the generic "caught text, else fallback" reader) is only ever a LOG argument now.
    const readers = ROUTE_SOURCE.split(/\r?\n/).filter((line) => /readErrorMessage\(/.test(line) && !/^function readErrorMessage\(/.test(line))
    expect(readers.length).toBeGreaterThan(0)
    for (const line of readers) expect(line).toMatch(/logger\.warn\(|^\s*error: readErrorMessage\(error, 'unknown error'\),$/)
  })
})

// ── untyped failures: fixed 5xx sentence, no caught text ────────────────────────────────────────────

let markerProbesRun = 0
const EXPECTED_MARKER_PROBES =
  RESPONDING_SITES.filter((s) => s.outcome.kind !== 'config400').reduce((n, s) => n + s.calls.length, 0)
  + NOTHING_COMMITTED.length
  + 1 // the test-send outcome-unknown 502
  + CONFIG_400_SITES.length * 7 // R-41: untyped, five typed DingTalk shapes and a raw network error at every config site (the verification route included)

describe('an untyped failure at every catch clause answers a fixed 5xx sentence — never the caught text', () => {
  RESPONDING_SITES.forEach((site, index) => {
    const outcome = site.outcome
    if (outcome.kind === 'config400') return
    const status = outcome.kind === 'helper' ? 500 : outcome.status
    const message = outcome.kind === 'helper' ? outcome.fallback : outcome.message
    const logged = outcome.kind === 'helper' ? true : outcome.logged
    for (const call of site.calls) {
      it(`${siteName(site)} via ${describeCall(call)} → ${status} ${outcome.code}`, async () => {
        const marker = `${MARKER}_${index} connect ECONNREFUSED`
        site.fail(new Error(marker))
        const res = await invoke(call)
        expect(res.statusCode).toBe(status)
        expect(res.body).toEqual({ ok: false, error: { code: outcome.code, message, details: undefined } })
        expect(bodyAndHeaders(res)).not.toContain(MARKER)
        if (logged) expect(loggedTexts()).toContain(marker)
        markerProbesRun += 1
      })
    }
  })

  it('POST /dingtalk/work-notification/test: an outcome-unknown send answers 502 with a fixed sentence, the transport text logged', async () => {
    const marker = `${MARKER}_502 DingTalk request timed out after 10000ms`
    workNotificationMocks.testDingTalkWorkNotificationAgentId.mockRejectedValue(
      Object.assign(new Error(marker), { outcomeUnknown: true }),
    )
    const res = await invoke({ method: 'post', path: '/dingtalk/work-notification/test', body: {} })
    expect(res.statusCode).toBe(502)
    expect(res.body).toEqual({
      ok: false,
      error: {
        code: 'DINGTALK_TEST_SEND_OUTCOME_UNKNOWN',
        message: 'DingTalk did not confirm the outcome. The test message may still have been delivered — check the test message on the device before retrying.',
        details: undefined,
      },
    })
    expect(bodyAndHeaders(res)).not.toContain(MARKER)
    expect(loggedTexts()).toContain(marker)
    markerProbesRun += 1
  })

  for (const batch of NOTHING_COMMITTED) {
    it(`${describeCall(batch.call)}: a batch that commits nothing on an untyped failure → 500 ${batch.code}, fixed sentence`, async () => {
      const marker = `${MARKER}_batch relation "users" does not exist`
      batch.resolve(new Error(marker), marker)
      const res = await invoke(batch.call)
      expect(res.statusCode).toBe(500)
      expect(res.body).toEqual({ ok: false, error: { code: batch.code, message: batch.fallback, details: undefined } })
      expect(bodyAndHeaders(res)).not.toContain(MARKER)
      expect(loggedTexts()).toContain(marker)
      markerProbesRun += 1
    })
  }
})

describe('R-41: the five literal-400 sites that used to echo answer a fixed sentence (plus DingTalk\'s code) — never the caught text', () => {
  // Documentation-range address + port + request id: the shape of text a provider or a socket error carries.
  const PROVIDER_TEXT = `${MARKER}_r41 egress 203.0.113.7:443 request-id 0f0f-marker`
  /** Every typed DingTalk failure shape, each carrying the marker wherever that shape can carry provider text. */
  const DINGTALK_FAILURES: Array<{ label: string; make: () => Error; suffix: string }> = [
    {
      label: 'DingTalkBusinessError (errcode + errmsg)',
      make: () => new DingTalkBusinessError(PROVIDER_TEXT, { errcode: 40089, errmsg: PROVIDER_TEXT, request_id: PROVIDER_TEXT }),
      suffix: ': DingTalk rejected the request (errcode 40089)',
    },
    {
      label: 'DingTalkRequestError (HTTP status + body)',
      make: () => new DingTalkRequestError(PROVIDER_TEXT, 403, { message: PROVIDER_TEXT, code: PROVIDER_TEXT }),
      suffix: ': DingTalk answered with an error status (HTTP 403)',
    },
    {
      label: 'DingTalkIncompleteResponseError (2xx without the expected field)',
      make: () => new DingTalkIncompleteResponseError(PROVIDER_TEXT, { errcode: 0, errmsg: PROVIDER_TEXT, message: PROVIDER_TEXT }),
      suffix: ': DingTalk returned a response without the expected data (errcode 0)',
    },
    {
      label: 'DingTalkMalformedResponseError',
      make: () => new DingTalkMalformedResponseError('unparseable_body', 200, PROVIDER_TEXT),
      suffix: ': DingTalk returned an unusable response (HTTP 200)',
    },
    {
      label: 'DingTalkTimeoutError',
      make: () => Object.assign(new DingTalkTimeoutError(10_000), { detail: PROVIDER_TEXT }),
      suffix: ': DingTalk did not answer in time',
    },
  ]

  for (const site of CONFIG_400_SITES) {
    const outcome = site.outcome
    if (outcome.kind !== 'config400') continue
    const call = site.calls[0]

    it(`${siteName(site)}: an untyped failure → 400 ${outcome.code} with the fixed sentence, the caught text logged`, async () => {
      const marker = `${MARKER}_config relation "directory_integrations" does not exist at 203.0.113.9:5432`
      site.fail(Object.assign(new Error(marker), { detail: marker, hint: marker }))
      const res = await invoke(call)
      expect(res.statusCode).toBe(400)
      expect(res.body).toEqual({ ok: false, error: { code: outcome.code, message: outcome.fallback, details: undefined } })
      expect(bodyAndHeaders(res)).not.toContain(MARKER)
      expect(bodyAndHeaders(res)).not.toContain('203.0.113')
      expect(loggedTexts()).toContain(marker)
      markerProbesRun += 1
    })

    it(`${siteName(site)}: a raw network error (no DingTalk type) → 400 ${outcome.code} with the fixed sentence`, async () => {
      const marker = `${MARKER}_config fetch failed`
      site.fail(Object.assign(new TypeError(marker), { cause: Object.assign(new Error('connect ECONNREFUSED 203.0.113.5:443'), { code: 'ECONNREFUSED' }) }))
      const res = await invoke(call)
      expect(res.statusCode).toBe(400)
      expect(res.body).toEqual({ ok: false, error: { code: outcome.code, message: outcome.fallback, details: undefined } })
      expect(bodyAndHeaders(res)).not.toContain(MARKER)
      expect(bodyAndHeaders(res)).not.toContain('203.0.113')
      markerProbesRun += 1
    })

    for (const failure of DINGTALK_FAILURES) {
      it(`${siteName(site)}: ${failure.label} → 400 ${outcome.code}, fixed sentence + DingTalk's code only`, async () => {
        site.fail(failure.make())
        const res = await invoke(call)
        expect(res.statusCode).toBe(400)
        expect(res.body).toEqual({
          ok: false,
          error: { code: outcome.code, message: `${outcome.fallback}${failure.suffix}`, details: undefined },
        })
        expect(bodyAndHeaders(res)).not.toContain(MARKER)
        expect(bodyAndHeaders(res)).not.toContain('203.0.113')
        // The provider text went to the log, not into the body.
        expect(loggedTexts()).toContain(outcome.fallback)
        markerProbesRun += 1
      })
    }

    for (const typed of outcome.typed) {
      it(`${siteName(site)}: a typed sentence (${typed.make().name}) still shows as it is — 400 ${outcome.code}`, async () => {
        site.fail(typed.make())
        const res = await invoke(call)
        expect(res.statusCode).toBe(400)
        expect(res.body).toEqual({ ok: false, error: { code: outcome.code, message: typed.message, details: undefined } })
        // An answer, not an incident: the fallback log line is not written.
        expect(warnSpy).not.toHaveBeenCalledWith(outcome.fallback, expect.anything())
      })
    }

    it(`${siteName(site)}: the type decides, not the prose — the same sentence thrown untyped is the fixed sentence`, async () => {
      site.fail(new Error(outcome.typed[0].message))
      const res = await invoke(call)
      expect(res.statusCode).toBe(400)
      expect(res.body).toEqual({ ok: false, error: { code: outcome.code, message: outcome.fallback, details: undefined } })
    })
  }

  it('PUT /integrations/:integrationId: the tenant-change 409 shows the typed sentence, and an untyped failure on the same call is the fixed 500', async () => {
    syncMocks.updateDirectoryIntegration.mockRejectedValue(new DirectoryTenantChangeBlockedError('corp_id is immutable on directory integration d1000000-0000-4000-8000-000000000001'))
    const blocked = await invoke({ method: 'put', path: '/integrations/:integrationId', params: INTEGRATION, body: {} })
    expect(blocked.statusCode).toBe(409)
    expect(blocked.body).toEqual({
      ok: false,
      error: { code: 'DIRECTORY_TENANT_CHANGE_BLOCKED', message: 'corp_id is immutable on directory integration d1000000-0000-4000-8000-000000000001', details: undefined },
    })

    syncMocks.updateDirectoryIntegration.mockRejectedValue(new Error(`${MARKER}_tenant 203.0.113.11`))
    const untyped = await invoke({ method: 'put', path: '/integrations/:integrationId', params: INTEGRATION, body: {} })
    expect(untyped.statusCode).toBe(500)
    expect(bodyAndHeaders(untyped)).not.toContain(MARKER)
  })
})

// ── typed failures: the status comes from the type ──────────────────────────────────────────────────

describe('the typed directory-sync errors answer by TYPE at every sendDirectoryFailure site', () => {
  for (const site of HELPER_SITES) {
    const outcome = site.outcome
    if (outcome.kind !== 'helper') continue
    for (const typed of TYPED) {
      it(`${siteName(site)}: ${typed.name} → ${typed.status} ${outcome.code} with the typed sentence`, async () => {
        site.fail(typed.make(typed.message))
        const res = await invoke(site.calls[0])
        expect(res.statusCode).toBe(typed.status)
        expect(res.body).toEqual({ ok: false, error: { code: outcome.code, message: typed.message, details: undefined } })
        // A typed failure is an answer, not an incident: the helper's 500 log line is not written.
        expect(warnSpy).not.toHaveBeenCalledWith(outcome.fallback, expect.anything())
      })
    }
  }

  for (const batch of NOTHING_COMMITTED) {
    for (const typed of TYPED) {
      it(`${describeCall(batch.call)}: a batch that commits nothing on a ${typed.name} → ${typed.status} with the typed sentence`, async () => {
        batch.resolve(typed.make(typed.message), typed.message)
        const res = await invoke(batch.call)
        expect(res.statusCode).toBe(typed.status)
        expect(res.body).toEqual({ ok: false, error: { code: batch.code, message: typed.message, details: undefined } })
      })
    }
    it(`${describeCall(batch.call)}: a batch that commits nothing on a recovery conflict → the uniform retryable 409 (the first error is rethrown as thrown)`, async () => {
      const conflict = new RecoveryConflictError(markerError())
      batch.resolve(conflict, conflict.message)
      const res = await invoke(batch.call)
      expect(res.statusCode).toBe(409)
      expect(res.body).toEqual({
        ok: false,
        error: { code: RECOVERY_CONFLICT_HTTP_CODE, message: RECOVERY_CONFLICT_HTTP_MESSAGE, details: { retryable: true } },
      })
    })
  }

  it('the type decides, not the prose: the same not-found sentence untyped is the fixed 500', async () => {
    syncMocks.bindDirectoryAccount.mockRejectedValue(new Error('Directory account not found'))
    const res = await invoke({ method: 'post', path: '/accounts/:accountId/bind', params: ACCOUNT, body: { localUserRef: 'user-1' } })
    expect(res.statusCode).toBe(500)
    expect(res.body).toEqual({ ok: false, error: { code: 'DIRECTORY_BIND_FAILED', message: 'Failed to bind directory account', details: undefined } })
  })
})

describe('the specific branches in front of sendDirectoryFailure still win', () => {
  const syncCalls: Call[] = [
    { method: 'post', path: '/integrations/:integrationId/sync', params: INTEGRATION, body: { async: true } },
    { method: 'post', path: '/integrations/:integrationId/sync', params: INTEGRATION, body: {} },
  ]
  for (const call of syncCalls) {
    const label = call.body?.async ? 'async start' : 'synchronous run'
    it(`sync (${label}): a held lease → 409 DIRECTORY_SYNC_IN_PROGRESS with the active run`, async () => {
      syncMocks.syncDirectoryIntegration.mockRejectedValue(new DirectorySyncInProgressError('run-live-1'))
      const res = await invoke(call)
      expect(res.statusCode).toBe(409)
      expect(res.body).toMatchObject({ ok: false, error: { code: 'DIRECTORY_SYNC_IN_PROGRESS', details: { activeRunId: 'run-live-1' } } })
    })
    it(`sync (${label}): an active org transfer → 409 DIRECTORY_SYNC_FROZEN_BY_TRANSFER with the transfer`, async () => {
      syncMocks.syncDirectoryIntegration.mockRejectedValue(new DirectorySyncFrozenByTransferError('transfer-1'))
      const res = await invoke(call)
      expect(res.statusCode).toBe(409)
      expect(res.body).toMatchObject({ ok: false, error: { code: 'DIRECTORY_SYNC_FROZEN_BY_TRANSFER', details: { transferId: 'transfer-1' } } })
    })
  }

  it('preview: a held lease → 409 DIRECTORY_SYNC_IN_PROGRESS', async () => {
    syncMocks.previewDirectorySyncIntegration.mockRejectedValue(new DirectorySyncInProgressError('run-live-2'))
    const res = await invoke({ method: 'post', path: '/integrations/:integrationId/sync/preview', params: INTEGRATION })
    expect(res.statusCode).toBe(409)
    expect(res.body).toMatchObject({ ok: false, error: { code: 'DIRECTORY_SYNC_IN_PROGRESS', details: { activeRunId: 'run-live-2' } } })
  })

  it('update: a blocked tenant change → 409 DIRECTORY_TENANT_CHANGE_BLOCKED', async () => {
    syncMocks.updateDirectoryIntegration.mockRejectedValue(new DirectoryTenantChangeBlockedError('corp_id is immutable'))
    const res = await invoke({ method: 'put', path: '/integrations/:integrationId', params: INTEGRATION, body: {} })
    expect(res.statusCode).toBe(409)
    expect(res.body).toEqual({ ok: false, error: { code: 'DIRECTORY_TENANT_CHANGE_BLOCKED', message: 'corp_id is immutable', details: undefined } })
  })

  const corpCalls: Array<{ call: Call; fn: ReturnType<typeof vi.fn>; code: string }> = [
    { call: { method: 'post', path: '/integrations', body: {} }, fn: syncMocks.createDirectoryIntegration, code: 'DIRECTORY_CREATE_FAILED' },
    { call: { method: 'put', path: '/integrations/:integrationId', params: INTEGRATION, body: {} }, fn: syncMocks.updateDirectoryIntegration, code: 'DIRECTORY_UPDATE_FAILED' },
  ]
  for (const { call, fn, code } of corpCalls) {
    it(`${describeCall(call)}: the corp allowlist refusing the submitted corpId keeps its 400 ${code}`, async () => {
      const sentence = 'Directory integration corpId is required when DINGTALK_ALLOWED_CORP_IDS is configured'
      fn.mockRejectedValue(new DingTalkCorpNotAllowedError(sentence, null))
      const res = await invoke(call)
      expect(res.statusCode).toBe(400)
      expect(res.body).toEqual({ ok: false, error: { code, message: sentence, details: undefined } })
    })
  }

  // The pull-source write gate's refusals, typed by their own classes, on the two routes that write an
  // integration row: a fixed status, code and sentence each, one values-free log line, and no audit row.
  const gateRefusals: Array<{ label: string; make: () => Error; status: number; code: string; message: string; log: Record<string, unknown> }> = [
    {
      label: 'a routing policy is required',
      make: () => new DirectoryRoutingPolicyRequiredError(),
      status: 409,
      code: 'DIRECTORY_ROUTING_POLICY_REQUIRED',
      message: 'A routing policy is required before another directory source can be added',
      log: { code: 'DIRECTORY_ROUTING_POLICY_REQUIRED' },
    },
    ...['40P01', '55P03', '57014'].map((sqlState) => ({
      label: `the gate transaction ended with ${sqlState}`,
      make: () => new DirectoryRoutingGateBusyError(sqlState),
      status: 503,
      code: 'DIRECTORY_ROUTING_GATE_BUSY',
      message: 'The directory source check is busy with a concurrent change; nothing was changed. Retry.',
      log: { code: 'DIRECTORY_ROUTING_GATE_BUSY', sqlState },
    })),
    {
      label: 'the source count could not be read',
      make: () => new DirectoryRoutingGateUnavailableError(),
      status: 503,
      code: 'DIRECTORY_ROUTING_GATE_UNAVAILABLE',
      message: 'The directory source check could not be completed; nothing was changed. Retry.',
      log: { code: 'DIRECTORY_ROUTING_GATE_UNAVAILABLE' },
    },
  ]
  for (const { call, fn } of corpCalls) {
    const context = call.params ? { actorId: 'admin-1', integrationId: call.params.integrationId } : { actorId: 'admin-1' }
    for (const refusal of gateRefusals) {
      it(`${describeCall(call)}: ${refusal.label} → ${refusal.status} ${refusal.code} with the fixed sentence, logged values-free, not audited`, async () => {
        fn.mockRejectedValue(refusal.make())
        const res = await invoke(call)
        expect(res.statusCode).toBe(refusal.status)
        expect(res.body).toEqual({ ok: false, error: { code: refusal.code, message: refusal.message, details: undefined } })
        expect(warnSpy.mock.calls.map((args) => args[1])).toEqual([{ ...refusal.log, ...context }])
        expect(auditMocks.auditLog).not.toHaveBeenCalled()
        expect(schedulerMocks.refreshDirectoryIntegrationSchedule).not.toHaveBeenCalled()
      })
    }
    it(`${describeCall(call)}: the operator is handed to the service for its audit row`, async () => {
      fn.mockResolvedValue({ id: INTEGRATION.integrationId })
      const res = await invoke(call)
      expect(res.statusCode).toBe(200)
      expect(fn.mock.calls[0].at(-1)).toEqual({ actorId: 'admin-1' })
    })
    it(`${describeCall(call)}: an unreadable count that is not the gate's own error stays the fixed 500, and the same sentence untyped does too`, async () => {
      for (const error of [new PullSourceCountUnavailableError('org-secret-1'), new Error('A routing policy is required before another directory source can be added')]) {
        fn.mockRejectedValue(error)
        const res = await invoke(call)
        expect(res.statusCode).toBe(500)
        expect(bodyAndHeaders(res)).not.toContain('org-secret-1')
      }
    })
  }
})

// ── deprovision coded refusals: same mapping, literal statuses ──────────────────────────────────────

describe('deprovision coded refusals keep their exact mapping (one literal status per branch)', () => {
  const RESTORE: Array<[string, number]> = [
    ['EVENT_NOT_FOUND', 404], ['USER_NOT_FOUND', 404],
    ['DRIFT_CONFLICT', 409], ['SOURCE_INACTIVE', 409], ['NO_EFFECTS', 409], ['NOT_APPLIED', 409], ['EVENT_NOT_APPLIED', 409],
    ['FORCE_CONFIRM_REQUIRED', 400], ['FORCE_NOTE_REQUIRED', 400],
    // A code from the compensation lists is not a restore refusal.
    ['COMPENSATION_SOURCE_BUSY', 500],
  ]
  const COMPENSATION: Array<[string, number]> = [
    ['EVENT_NOT_FOUND', 404], ['USER_NOT_FOUND', 404],
    ['COMPENSATION_CONFIRM_REQUIRED', 400], ['COMPENSATION_NOTE_REQUIRED', 400], ['COMPENSATION_ACTOR_REQUIRED', 400],
    ['DRIFT_CONFLICT', 409], ['COMPENSATION_EVENT_NOT_SUPERSEDED', 409], ['COMPENSATION_NOT_APPLICABLE', 409],
    ['COMPENSATION_USER_INACTIVE', 409], ['COMPENSATION_SOURCE_INACTIVE', 409], ['COMPENSATION_SOURCE_BUSY', 409],
    ['COMPENSATION_MEMBERSHIP_INACTIVE', 409], ['COMPENSATION_LIVE_EVIDENCE', 409],
    // A code from the restore lists is not a compensation refusal.
    ['NO_EFFECTS', 500],
  ]
  const restoreCall: Call = { method: 'post', path: '/deprovision/events/:eventId/restore', params: { eventId: EVENT_ID }, body: { mode: 'rehire' } }
  const compensateCall: Call = { method: 'post', path: '/deprovision-events/:eventId/compensate-orphan-deny', params: { eventId: EVENT_ID }, body: { confirm: true, note: 'orphan deny row' } }

  const cases = [
    { label: 'restore', call: restoreCall, fn: evidenceMocks.restoreDeprovisionEvent, table: RESTORE, code500: 'DEPROVISION_RESTORE_FAILED', fallback: 'Restore failed' },
    { label: 'compensate', call: compensateCall, fn: evidenceMocks.compensateSupersededDenyGrant, table: COMPENSATION, code500: 'DEPROVISION_COMPENSATION_FAILED', fallback: 'Deny-row compensation failed' },
  ]
  for (const { label, call, fn, table, code500, fallback } of cases) {
    for (const [code, status] of table) {
      it(`${label}: code ${code} → ${status}`, async () => {
        const sentence = `${MARKER}_coded refusal sentence`
        fn.mockRejectedValue(Object.assign(new Error(sentence), { code }))
        const res = await invoke(call)
        expect(res.statusCode).toBe(status)
        expect(res.body).toEqual(
          status === 500
            ? { ok: false, error: { code: code500, message: fallback, details: undefined } }
            : { ok: false, error: { code, message: sentence, details: undefined } },
        )
      })
    }
    it(`${label}: a coded refusal with an empty message falls back to the fixed sentence`, async () => {
      const [code, status] = table[0]
      fn.mockRejectedValue(Object.assign(new Error(''), { code }))
      const res = await invoke(call)
      expect(res.statusCode).toBe(status)
      expect(res.body).toEqual({ ok: false, error: { code, message: fallback, details: undefined } })
    })
  }
})

describe('non-vacuity', () => {
  it('the marker probes ran, one per responding call plus the 502 and the nothing-committed batches', () => {
    expect(markerProbesRun).toBeGreaterThan(0)
    expect(markerProbesRun).toBe(EXPECTED_MARKER_PROBES)
  })
})


describe('connection disable API results', () => {
  it('returns exact counts on a read-only preview', async () => {
    connectionMocks.previewDirectoryConnectionDisable.mockResolvedValue({ integrationCount: 2, disabledCount: 0 })
    const res = await invoke({ method: 'get', path: '/integrations/:integrationId/disable-preview', params: INTEGRATION, query: { scope: 'enterprise' } })
    expect(res.body).toEqual({ ok: true, data: { integrationCount: 2, disabledCount: 0 } })
    expect(connectionMocks.disableDirectoryConnection).not.toHaveBeenCalled()
    expect(auditMocks.auditLog).not.toHaveBeenCalled()
  })
  it('refreshes only committed target schedules and emits a counts-only audit', async () => {
    connectionMocks.disableDirectoryConnection.mockResolvedValue({ integrationIds: [INTEGRATION.integrationId], disabled: true })
    const res = await invoke({ method: 'post', path: '/integrations/:integrationId/disable', params: INTEGRATION, body: { scope: 'enterprise' } })
    expect(res.body).toEqual({ ok: true, data: { integrationIds: [INTEGRATION.integrationId], disabled: true } })
    expect(schedulerMocks.refreshDirectoryIntegrationSchedule).toHaveBeenCalledWith(INTEGRATION.integrationId)
    expect(auditMocks.auditLog.mock.calls[0][0].meta).toEqual({ scope: 'enterprise', integrationCount: 1 })
  })
  it.each([400, 404, 409])('maps a connection refusal to %s with a fixed code', async (status) => {
    const code = status === 400 ? 'DIRECTORY_DISABLE_SCOPE_INVALID' : status === 404 ? 'DIRECTORY_CONNECTION_NOT_FOUND' : 'DIRECTORY_CONNECTION_BUSY'
    connectionMocks.disableDirectoryConnection.mockRejectedValue(new DirectoryConnectionError(code, status))
    const res = await invoke({ method: 'post', path: '/integrations/:integrationId/disable', params: INTEGRATION, body: { scope: 'integration' } })
    expect(res.statusCode).toBe(status)
    expect(res.body.error.code).toBe(code)
    expect(schedulerMocks.refreshDirectoryIntegrationSchedule).not.toHaveBeenCalled()
    expect(auditMocks.auditLog).not.toHaveBeenCalled()
  })
})
