// This suite injects or mocks transport; persistent stop enforcement has its own real-DB gate.
vi.mock('../../src/directory/connection-disable', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../src/directory/connection-disable')>(),
  withDingTalkConnectionOperation: (_key: string, perform: () => Promise<unknown>) => perform(),
}))
/**
 * B-4 terminal card update (Slice B design lock §B-4) — unit matrix for the copy builder and the
 * presentation-follow-up orchestration.
 *
 * Pins, per the ratified §B-4 table:
 *  - success approve → `已由 <display name> 同意 · <time>` — the display name comes from the
 *    CONTEXT (server-side local user data threaded by the callback adapter), never from summary
 *    or payload fields;
 *  - stale/duplicate → the current TRUE terminal state derived ONLY from status-level summary
 *    fields (cardState/actedAction/actedAt/approval.status);
 *  - unmapped operator → the bind-first copy — and (review P3-H) `delivery_not_found` renders the
 *    BYTE-EQUAL same copy so card copy never becomes a delivery-existence oracle;
 *  - non-recipient / permission denied → `当前账号无权处理该审批`;
 *  - engine validation error → reason-coded copy (stable code only, NO values);
 *  - update failure after a committed action → the orchestrator resolves (never throws) and owns
 *    no DB access at all, so a rollback is structurally impossible from here.
 *
 * VALUES-FREE FENCE (mutation-verified): every expected statusText is asserted byte-exact over a
 * summary poisoned with canary values in ALL non-status fields — any leak of title/requestNo/
 * nodeKey/recipient/instance data into the copy turns a test red.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'

import {
  DINGTALK_APPROVAL_CARD_HANDLE_IN_APP_TEXT,
  DINGTALK_APPROVAL_CARD_NEUTRAL_UNPROCESSABLE_TEXT,
  DINGTALK_APPROVAL_CARD_NO_PERMISSION_TEXT,
  DINGTALK_APPROVAL_CARD_SYSTEM_UNAVAILABLE_TEXT,
  applyDingTalkApprovalCardTerminalUpdate,
  applyDingTalkApprovalCardWebTerminalUpdate,
  buildDingTalkApprovalCardTerminalUpdate,
  buildDingTalkApprovalCardWebTerminalUpdate,
  createDingTalkApprovalCardStreamUpdateSender,
} from '../../src/integrations/dingtalk/interactive-card-update'
import type { DingTalkApprovalCardCallbackResult } from '../../src/integrations/dingtalk/interactive-card-callback'
import { CANCEL_ROUND_CENTRAL_DECISION_REFUSED_CODE } from '../../src/approvals/approval-cancel-round-central-decision-gate'
import { __resetDingTalkAppAccessTokenCacheForTests } from '../../src/integrations/dingtalk/client'
import { Logger } from '../../src/core/logger'
import type { ApprovalCardDeliverySummary } from '../../src/services/ApprovalCardDeliveryAction'

const DELIVERY_ID = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee'
// 2026-07-10T06:30Z = 2026/07/10 14:30 in the business timezone, which applies without a company timezone.
const ACTED_AT = '2026-07-10T06:30:00.000Z'
const ACTED_AT_TEXT = '2026/07/10 14:30'

/** Summary poisoned with canaries in every NON-status field (values-free fence probes). */
function canarySummary(overrides: Partial<ApprovalCardDeliverySummary> = {}, approvalOverrides: Partial<ApprovalCardDeliverySummary['approval']> = {}): ApprovalCardDeliverySummary {
  return {
    deliveryId: DELIVERY_ID,
    deliveryKind: 'interactive_card',
    cardState: 'acted',
    sendStatus: 'sent',
    nodeKey: 'NODE_KEY_CANARY',
    recipientUserId: 'RECIPIENT_CANARY',
    viewerIsRecipient: true,
    actionable: false,
    approval: {
      instanceId: 'INSTANCE_CANARY',
      title: 'TITLE_CANARY_机密采购单',
      requestNo: 'REQNO_CANARY',
      status: 'approved',
      currentNodeKey: 'CURRENT_NODE_CANARY',
      rejectCommentRequired: true,
      ...approvalOverrides,
    },
    actedAction: 'approve',
    actedAt: ACTED_AT,
    ...overrides,
  }
}

describe('applyDingTalkApprovalCardWebTerminalUpdate (deep-link terminal convergence)', () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('retires the original interactive card after a committed web reject', async () => {
    const sends: unknown[] = []
    const outcome = await applyDingTalkApprovalCardWebTerminalUpdate(
      {
        status: 'ok',
        summary: canarySummary(
          { actedAction: 'reject' },
          { status: 'rejected' },
        ),
      },
      async (update) => { sends.push(update) },
    )

    expect(outcome).toEqual({ status: 'updated', outTrackId: DELIVERY_ID })
    expect(sends).toEqual([{
      outTrackId: DELIVERY_ID,
      statusText: `已驳回 · ${ACTED_AT_TEXT}`,
      actionsVisible: false,
    }])
  })

  it('retires a revoked card from the authoritative approval status', async () => {
    const sends: unknown[] = []
    const outcome = await applyDingTalkApprovalCardWebTerminalUpdate(
      {
        status: 'stale',
        summary: canarySummary(
          { cardState: 'superseded', actedAction: null, actedAt: null },
          { status: 'revoked' },
        ),
      },
      async (update) => { sends.push(update) },
    )

    expect(outcome).toEqual({ status: 'updated', outTrackId: DELIVERY_ID })
    expect(sends).toEqual([{
      outTrackId: DELIVERY_ID,
      statusText: '审批已撤销',
      actionsVisible: false,
    }])
  })

  it('skips legacy work-notice deliveries and non-terminal outcomes', async () => {
    const sender = vi.fn()
    const workNotice = await applyDingTalkApprovalCardWebTerminalUpdate(
      {
        status: 'ok',
        summary: canarySummary(
          { deliveryKind: 'work_notice_action_card', actedAction: 'reject' },
          { status: 'rejected' },
        ),
      },
      sender,
    )
    const pending = await applyDingTalkApprovalCardWebTerminalUpdate(
      {
        status: 'engine_rejected',
        code: 'VALIDATION_ERROR',
        message: 'COMMENT_CANARY',
        httpStatus: 400,
        summary: canarySummary(
          { cardState: 'sent', actedAction: null, actedAt: null },
          { status: 'pending' },
        ),
      },
      sender,
    )

    expect(workNotice).toEqual({ status: 'skipped', reason: 'no_update_for_outcome' })
    expect(pending).toEqual({ status: 'skipped', reason: 'no_update_for_outcome' })
    expect(sender).not.toHaveBeenCalled()
  })

  it('is idempotent: replaying the same terminal outcome emits byte-equal update-by-key payloads', async () => {
    const sends: unknown[] = []
    const outcome = {
      status: 'ok' as const,
      summary: canarySummary(
        { actedAction: 'reject' },
        { status: 'rejected' },
      ),
    }
    const sender = async (update: unknown) => { sends.push(update) }

    await Promise.all([
      applyDingTalkApprovalCardWebTerminalUpdate(outcome, sender),
      applyDingTalkApprovalCardWebTerminalUpdate(outcome, sender),
    ])

    expect(sends).toHaveLength(2)
    expect(sends[0]).toEqual(sends[1])
  })

  it('isolates sender failure and logs only the error class plus delivery id', async () => {
    const warning = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => {})
    const outcome = await applyDingTalkApprovalCardWebTerminalUpdate(
      {
        status: 'ok',
        summary: canarySummary(
          { actedAction: 'reject' },
          { status: 'rejected' },
        ),
      },
      async () => { throw new Error('SECRET_API_BODY TITLE_CANARY COMMENT_CANARY') },
    )

    expect(outcome).toEqual({ status: 'failed', outTrackId: DELIVERY_ID, reason: 'Error' })
    expect(warning).toHaveBeenCalledTimes(1)
    const serialized = JSON.stringify(warning.mock.calls[0])
    expect(serialized).toContain(`card_update_failed:Error`)
    expect(serialized).toContain(DELIVERY_ID)
    expect(serialized).not.toContain('SECRET_API_BODY')
    expect(serialized).not.toContain('TITLE_CANARY')
    expect(serialized).not.toContain('COMMENT_CANARY')
  })
})

describe('handled time in the company timezone', () => {
  const actedAt = '2026-01-15T02:00:00.000Z' // 21:00 on the 14th in New York, 10:00 on the 15th in Shanghai.
  const texts = (companyTimezone: string | null | undefined, at = actedAt) => [
    buildDingTalkApprovalCardTerminalUpdate(executed(canarySummary({ actedAt: at })), { operatorDisplayName: '张审批', companyTimezone }),
    buildDingTalkApprovalCardTerminalUpdate(executed(canarySummary({ actedAt: null })), { now: new Date(at), companyTimezone }),
    buildDingTalkApprovalCardTerminalUpdate(
      { outcome: 'stale', deliveryId: DELIVERY_ID, summary: canarySummary({ actedAt: at }) }, { companyTimezone }),
    buildDingTalkApprovalCardWebTerminalUpdate(
      { status: 'ok', summary: canarySummary({ actedAction: 'reject', actedAt: at }, { status: 'rejected' }) }, companyTimezone),
  ].map(update => update?.statusText)
  const expected = (time: string) => [`已由 张审批 同意 · ${time}`, `已同意 · ${time}`, `已同意 · ${time}`, `已驳回 · ${time}`]

  afterEach(() => { vi.unstubAllEnvs() })

  it('shows the New York wall time in winter and in summer', () => {
    expect(texts('America/New_York')).toEqual(expected('2026/01/14 21:00'))
    expect(texts('America/New_York', '2026-07-10T14:00:00.000Z')).toEqual(expected('2026/07/10 10:00'))
  })

  it('keeps the text of a Shanghai company', () => {
    expect(texts('Asia/Shanghai')).toEqual(expected('2026/01/15 10:00'))
  })

  it.each([undefined, null, '', 'UTC', 'Etc/GMT+5', 'Not/AZone'])('shows the business timezone for %j', companyTimezone => {
    vi.stubEnv('MULTITABLE_BUSINESS_TIMEZONE', '')
    expect(texts(companyTimezone)).toEqual(expected('2026/01/15 10:00'))
    vi.stubEnv('MULTITABLE_BUSINESS_TIMEZONE', 'Asia/Tokyo')
    expect(texts(companyTimezone)).toEqual(expected('2026/01/15 11:00'))
  })

  it('passes the zone from the web follow-up to the card', async () => {
    const sends: { statusText: string }[] = []
    await applyDingTalkApprovalCardWebTerminalUpdate(
      { status: 'ok', summary: canarySummary({ actedAction: 'reject', actedAt }, { status: 'rejected' }) },
      async (update) => { sends.push(update) },
      'America/New_York',
    )
    expect(sends.map(send => send.statusText)).toEqual(['已驳回 · 2026/01/14 21:00'])
  })
})

const CANARIES = [
  'NODE_KEY_CANARY',
  'RECIPIENT_CANARY',
  'INSTANCE_CANARY',
  'TITLE_CANARY',
  '机密采购单',
  'REQNO_CANARY',
  'CURRENT_NODE_CANARY',
]

function executed(summary = canarySummary()): DingTalkApprovalCardCallbackResult {
  return { outcome: 'executed', deliveryId: DELIVERY_ID, summary }
}

describe('buildDingTalkApprovalCardTerminalUpdate (§B-4 mapping table)', () => {
  it('success approve → 已由 <display name> 同意 · <time> (name from server-side context, time from the ledger acted_at)', () => {
    const update = buildDingTalkApprovalCardTerminalUpdate(executed(), { operatorDisplayName: '张审批' })
    expect(update).toEqual({
      outTrackId: DELIVERY_ID,
      statusText: `已由 张审批 同意 · ${ACTED_AT_TEXT}`,
      actionsVisible: false,
    })
  })

  it('success approve without a resolvable display name still renders a terminal state (name omitted, never guessed)', () => {
    const update = buildDingTalkApprovalCardTerminalUpdate(executed(), {})
    expect(update?.statusText).toBe(`已同意 · ${ACTED_AT_TEXT}`)
  })

  it('success approve with a missing acted_at falls back to the injected now', () => {
    const update = buildDingTalkApprovalCardTerminalUpdate(
      executed(canarySummary({ actedAt: null })),
      { operatorDisplayName: '张审批', now: new Date(ACTED_AT) },
    )
    expect(update?.statusText).toBe(`已由 张审批 同意 · ${ACTED_AT_TEXT}`)
  })

  it('stale on an acted card → the ledger terminal action (approve/reject), status-level only', () => {
    const approved = buildDingTalkApprovalCardTerminalUpdate({
      outcome: 'stale', deliveryId: DELIVERY_ID, summary: canarySummary(),
    })
    expect(approved).toEqual({
      outTrackId: DELIVERY_ID,
      statusText: `已同意 · ${ACTED_AT_TEXT}`,
      actionsVisible: false,
    })

    const rejected = buildDingTalkApprovalCardTerminalUpdate({
      outcome: 'stale',
      deliveryId: DELIVERY_ID,
      summary: canarySummary({ actedAction: 'reject' }, { status: 'rejected' }),
    })
    expect(rejected?.statusText).toBe(`已驳回 · ${ACTED_AT_TEXT}`)
    expect(rejected?.actionsVisible).toBe(false)
  })

  it('stale on a non-acted card falls through to the instance terminal status', () => {
    for (const [status, text] of [
      ['approved', '审批已通过'],
      ['rejected', '审批已拒绝'],
      ['revoked', '审批已撤销'],
    ] as const) {
      const update = buildDingTalkApprovalCardTerminalUpdate({
        outcome: 'stale',
        deliveryId: DELIVERY_ID,
        summary: canarySummary({ cardState: 'superseded', actedAction: null, actedAt: null }, { status }),
      })
      expect(update?.statusText).toBe(text)
      expect(update?.actionsVisible).toBe(false)
    }
  })

  it('stale on a still-pending instance renders card-level convergence copy (expired/superseded/undelivered)', () => {
    const expired = buildDingTalkApprovalCardTerminalUpdate({
      outcome: 'stale',
      deliveryId: DELIVERY_ID,
      summary: canarySummary({ cardState: 'expired', actedAction: null, actedAt: null }, { status: 'pending' }),
    })
    expect(expired?.statusText).toBe('卡片已过期，请在网页端处理')

    const superseded = buildDingTalkApprovalCardTerminalUpdate({
      outcome: 'stale',
      deliveryId: DELIVERY_ID,
      summary: canarySummary({ cardState: 'superseded', actedAction: null, actedAt: null }, { status: 'pending' }),
    })
    expect(superseded?.statusText).toBe('该任务已流转，请在网页端查看')

    const undelivered = buildDingTalkApprovalCardTerminalUpdate({
      outcome: 'stale',
      deliveryId: DELIVERY_ID,
      summary: canarySummary({ cardState: 'sent', sendStatus: 'pending', actedAction: null, actedAt: null }, { status: 'pending' }),
    })
    expect(undelivered?.statusText).toBe('卡片已失效，请在网页端查看')
    expect(expired?.actionsVisible).toBe(false)
    expect(superseded?.actionsVisible).toBe(false)
    expect(undelivered?.actionsVisible).toBe(false)
  })

  it('P3-H: delivery_not_found and EVERY operator_unresolved reason render BYTE-EQUAL neutral copy (no existence oracle)', () => {
    const notFound = buildDingTalkApprovalCardTerminalUpdate({
      outcome: 'delivery_not_found', outTrackId: DELIVERY_ID,
    })
    expect(notFound).toEqual({ outTrackId: DELIVERY_ID, statusText: DINGTALK_APPROVAL_CARD_NEUTRAL_UNPROCESSABLE_TEXT })
    expect(notFound?.actionsVisible).toBeUndefined()

    for (const reason of ['unlinked', 'inactive', 'ambiguous', 'integration_unpinned'] as const) {
      const unresolved = buildDingTalkApprovalCardTerminalUpdate({
        outcome: 'operator_unresolved', deliveryId: DELIVERY_ID, reason,
      })
      // toBe on the exact same string: byte-equal, not merely similar.
      expect(unresolved?.statusText).toBe(notFound?.statusText)
      expect(unresolved?.actionsVisible).toBeUndefined()
    }
    // …and the shared copy is the ratified unmapped-user row (lock §B-4).
    expect(DINGTALK_APPROVAL_CARD_NEUTRAL_UNPROCESSABLE_TEXT).toBe('请先在网页端绑定钉钉后再处理')
  })

  it('link_secret_unavailable / wrapper_not_found → generic values-free system copy', () => {
    const secret = buildDingTalkApprovalCardTerminalUpdate({
      outcome: 'link_secret_unavailable', deliveryId: DELIVERY_ID,
    })
    const wrapper = buildDingTalkApprovalCardTerminalUpdate({
      outcome: 'wrapper_not_found', deliveryId: DELIVERY_ID,
    })
    expect(secret?.statusText).toBe(DINGTALK_APPROVAL_CARD_SYSTEM_UNAVAILABLE_TEXT)
    expect(wrapper?.statusText).toBe(secret?.statusText)
    expect(secret?.actionsVisible).toBeUndefined()
    expect(wrapper?.actionsVisible).toBeUndefined()
  })

  it('non-recipient / permission denied → 当前账号无权处理该审批', () => {
    const forbidden = buildDingTalkApprovalCardTerminalUpdate({
      outcome: 'engine_rejected', deliveryId: DELIVERY_ID, code: 'APPROVAL_ASSIGNMENT_REQUIRED', httpStatus: 403, summary: canarySummary({}, { status: 'pending' }),
    })
    expect(forbidden?.statusText).toBe(DINGTALK_APPROVAL_CARD_NO_PERMISSION_TEXT)
    expect(forbidden?.actionsVisible).toBeUndefined()

    // The engine's assignee gate code maps to the same copy even if the HTTP class drifts.
    const codeOnly = buildDingTalkApprovalCardTerminalUpdate({
      outcome: 'engine_rejected', deliveryId: DELIVERY_ID, code: 'APPROVAL_ASSIGNMENT_REQUIRED', httpStatus: 422, summary: canarySummary({}, { status: 'pending' }),
    })
    expect(codeOnly?.statusText).toBe(DINGTALK_APPROVAL_CARD_NO_PERMISSION_TEXT)
  })

  it('engine validation error → reason-coded copy, stable code only, NO values', () => {
    const update = buildDingTalkApprovalCardTerminalUpdate({
      outcome: 'engine_rejected', deliveryId: DELIVERY_ID, code: 'VALIDATION_ERROR', httpStatus: 400, summary: canarySummary({}, { status: 'pending' }),
    })
    expect(update?.statusText).toBe('无法处理该审批（VALIDATION_ERROR）')
    expect(update?.actionsVisible).toBeUndefined()
  })

  it('AOI-12: the cancel-round central-decision refusal → 请在应用内处理, with the buttons hidden', () => {
    const summary = canarySummary({ cardState: 'sent', actedAction: null, actedAt: null }, { status: 'pending' })
    const update = buildDingTalkApprovalCardTerminalUpdate({
      outcome: 'engine_rejected', deliveryId: DELIVERY_ID, code: CANCEL_ROUND_CENTRAL_DECISION_REFUSED_CODE, httpStatus: 409, summary,
    })
    expect(update).toEqual({ outTrackId: DELIVERY_ID, statusText: '请在应用内处理', actionsVisible: false })
    expect(DINGTALK_APPROVAL_CARD_HANDLE_IN_APP_TEXT).toBe('请在应用内处理')
    expect(CANCEL_ROUND_CENTRAL_DECISION_REFUSED_CODE).toBe('ATTENDANCE_CANCEL_ROUND_CENTRAL_DECISION_UNSUPPORTED')
    // Keyed on the code alone: the same code under another HTTP class maps the same way.
    const drifted = buildDingTalkApprovalCardTerminalUpdate({
      outcome: 'engine_rejected', deliveryId: DELIVERY_ID, code: CANCEL_ROUND_CENTRAL_DECISION_REFUSED_CODE, httpStatus: 400, summary,
    })
    expect(drifted).toEqual(update)
  })

  it('AOI-12 controls: every other 409 keeps the reason-coded copy and its buttons', () => {
    const summary = canarySummary({ cardState: 'sent', actedAction: null, actedAt: null }, { status: 'pending' })
    for (const code of ['ATTENDANCE_CENTRAL_MUTATION_UNSUPPORTED', 'APPROVAL_VERSION_CONFLICT', 'CANCEL_ROUND_OUTLET_FORBIDDEN']) {
      const update = buildDingTalkApprovalCardTerminalUpdate({
        outcome: 'engine_rejected', deliveryId: DELIVERY_ID, code, httpStatus: 409, summary,
      })
      expect(update, code).toEqual({ outTrackId: DELIVERY_ID, statusText: `无法处理该审批（${code}）` })
      expect(update?.actionsVisible, code).toBeUndefined()
    }
  })

  it('AOI-12: the web deep-link builder still builds nothing for an engine refusal, the new code included', async () => {
    const sender = vi.fn()
    const outcome = await applyDingTalkApprovalCardWebTerminalUpdate(
      {
        status: 'engine_rejected',
        code: CANCEL_ROUND_CENTRAL_DECISION_REFUSED_CODE,
        message: 'MESSAGE_CANARY',
        httpStatus: 409,
        summary: canarySummary({ cardState: 'sent', actedAction: null, actedAt: null }, { status: 'pending' }),
      },
      sender,
    )
    expect(outcome).toEqual({ status: 'skipped', reason: 'no_update_for_outcome' })
    expect(sender).not.toHaveBeenCalled()
  })

  it('parse-level rejections and unsupported actions are a NO-OP (no card update built)', () => {
    expect(buildDingTalkApprovalCardTerminalUpdate({ outcome: 'rejected', reason: 'payload_not_object' })).toBeNull()
    expect(buildDingTalkApprovalCardTerminalUpdate({ outcome: 'ignored_unsupported_action', outTrackId: DELIVERY_ID })).toBeNull()
  })

  it('VALUES-FREE fence: no summary identifier/title/request field ever reaches the terminal copy', () => {
    const results: DingTalkApprovalCardCallbackResult[] = [
      executed(),
      { outcome: 'stale', deliveryId: DELIVERY_ID, summary: canarySummary() },
      { outcome: 'stale', deliveryId: DELIVERY_ID, summary: canarySummary({ cardState: 'superseded', actedAction: null, actedAt: null }, { status: 'pending' }) },
      { outcome: 'engine_rejected', deliveryId: DELIVERY_ID, code: 'VALIDATION_ERROR', httpStatus: 400, summary: canarySummary({}, { status: 'pending' }) },
    ]
    for (const result of results) {
      const update = buildDingTalkApprovalCardTerminalUpdate(result, { operatorDisplayName: '张审批' })
      expect(update).not.toBeNull()
      for (const canary of CANARIES) {
        expect(update!.statusText).not.toContain(canary)
      }
    }
  })
})

describe('applyDingTalkApprovalCardTerminalUpdate (presentation follow-up, never the source of truth)', () => {
  afterEach(() => {
    vi.unstubAllEnvs()
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  it('sends the built update through the injected sender', async () => {
    const sends: unknown[] = []
    const outcome = await applyDingTalkApprovalCardTerminalUpdate(
      executed(),
      { operatorDisplayName: '张审批' },
      async (update) => { sends.push(update) },
    )
    expect(outcome).toEqual({ status: 'updated', outTrackId: DELIVERY_ID })
    expect(sends).toEqual([{
      outTrackId: DELIVERY_ID,
      statusText: `已由 张审批 同意 · ${ACTED_AT_TEXT}`,
      actionsVisible: false,
    }])
  })

  it('NO ROLLBACK: a failing card update resolves to a typed failure — it never throws back into the action path', async () => {
    const outcome = await applyDingTalkApprovalCardTerminalUpdate(
      executed(),
      { operatorDisplayName: '张审批' },
      async () => { throw new Error('DingTalk 5xx with card payload details') },
    )
    expect(outcome).toEqual({ status: 'failed', outTrackId: DELIVERY_ID, reason: 'Error' })
  })

  it('no-op outcomes skip without touching the sender', async () => {
    const sender = vi.fn()
    const outcome = await applyDingTalkApprovalCardTerminalUpdate(
      { outcome: 'rejected', reason: 'payload_not_object' },
      {},
      sender,
    )
    expect(outcome).toEqual({ status: 'skipped', reason: 'no_update_for_outcome' })
    expect(sender).not.toHaveBeenCalled()
  })

  it('without an injected sender the production sender is env-gated: stream config off → skipped, zero network', async () => {
    vi.stubEnv('DINGTALK_INTERACTIVE_CARD_STREAM_ENABLED', '')
    const fetchMock = vi.fn()
    vi.stubGlobal('fetch', fetchMock)

    const outcome = await applyDingTalkApprovalCardTerminalUpdate(executed(), { operatorDisplayName: '张审批', integrationId: 'synthetic-integration' })
    expect(outcome).toEqual({ status: 'skipped', reason: 'stream_config_disabled' })
    expect(fetchMock).not.toHaveBeenCalled()
    expect(createDingTalkApprovalCardStreamUpdateSender()).toBeNull()
  })

  it('production sender: stream credentials → app token → PUT /v1.0/card/instances with the terminal statusText', async () => {
    __resetDingTalkAppAccessTokenCacheForTests()
    vi.stubEnv('DINGTALK_INTERACTIVE_CARD_STREAM_ENABLED', '1')
    vi.stubEnv('DINGTALK_INTERACTIVE_CARD_CLIENT_ID', 'stream-client-id')
    vi.stubEnv('DINGTALK_INTERACTIVE_CARD_CLIENT_SECRET', 'stream-client-secret')
    vi.stubEnv('DINGTALK_INTERACTIVE_CARD_TEMPLATE_ID', 'tmpl-1')

    const fetchMock = vi.fn()
      .mockResolvedValueOnce(new Response(JSON.stringify({ errcode: 0, access_token: 'app-tok', expires_in: 7200 }), { status: 200, headers: { 'Content-Type': 'application/json' } }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ success: true }), { status: 200, headers: { 'Content-Type': 'application/json' } }))
    vi.stubGlobal('fetch', fetchMock)

    const outcome = await applyDingTalkApprovalCardTerminalUpdate(executed(), { operatorDisplayName: '张审批', integrationId: 'synthetic-integration' })
    expect(outcome).toEqual({ status: 'updated', outTrackId: DELIVERY_ID })

    expect(fetchMock).toHaveBeenCalledTimes(2)
    const [tokenUrl] = fetchMock.mock.calls[0] as [string]
    expect(tokenUrl).toContain('/gettoken?appkey=stream-client-id&appsecret=stream-client-secret')
    const [updateUrl, updateInit] = fetchMock.mock.calls[1] as [string, RequestInit]
    expect(updateUrl).toBe('https://api.dingtalk.com/v1.0/card/instances')
    expect(updateInit.method).toBe('PUT')
    expect((updateInit.headers as Record<string, string>)['x-acs-dingtalk-access-token']).toBe('app-tok')
    expect(JSON.parse(String(updateInit.body))).toMatchObject({
      outTrackId: DELIVERY_ID,
      cardData: {
        cardParamMap: {
          statusText: `已由 张审批 同意 · ${ACTED_AT_TEXT}`,
          actionsVisible: 'false',
        },
      },
    })
    __resetDingTalkAppAccessTokenCacheForTests()
  })
})
