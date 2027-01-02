/**
 * B-4 (Slice B design lock §B-4): terminal card update — the presentation follow-up that maps the
 * B-3 callback outcome union onto an in-place DingTalk card update.
 *
 * Non-negotiables encoded here:
 * - PRESENTATION ONLY: the approval engine + delivery ledger stay the source of truth. This module
 *   has NO database access at all — a failed card update can not roll anything back by
 *   construction (lock §B-4: "do not roll back the approval"). Duplicate clicks converge through
 *   the wrapper's stale summary on the next callback.
 * - VALUES-FREE COPY (§2/§5, same fence as the B-2 card body): the terminal `statusText` is built
 *   exclusively from status-level fields (card state, acted action/time, instance status, stable
 *   engine reason codes) plus the server-side operator display name the callback adapter resolved
 *   from LOCAL user data. Titles, request numbers, node names, form values, and payload-supplied
 *   display text never enter the copy.
 * - NO EXISTENCE ORACLE (§5.2, review P3-H): `delivery_not_found` and every `operator_unresolved`
 *   reason render the BYTE-EQUAL neutral copy, so card copy never confirms whether a delivery id
 *   exists. Do not split these strings.
 * - FAILURE ISOLATION: `applyDingTalkApprovalCardTerminalUpdate` never throws. Update failures
 *   are logged values-free (reason class + ledger delivery id only — never card payloads or API
 *   error bodies) and surface as a typed outcome the caller may ignore.
 */
import { Logger } from '../../core/logger'
import { isMultiOrgStrict } from '../../org/multi-org-mode'
import { resolveApprovalCardUpdateConfig } from './approval-card-config'
import { DingTalkMessageConfigError } from './config-validation-error'
import {
  fetchDingTalkAppAccessToken,
  updateDingTalkInteractiveApprovalCard,
} from './client'
import { resolveDingTalkInteractiveCardStreamConfig } from './interactive-card-stream'
import type { DingTalkApprovalCardCallbackResult } from './interactive-card-callback'
import type {
  ApprovalCardActionOutcome,
  ApprovalCardDeliverySummary,
} from '../../services/ApprovalCardDeliveryAction'
import { resolveCompanyTimezone } from '../../attendance/company-timezone'
import { resolveMultitableBusinessTimezone } from '../../multitable/business-timezone'
import { CANCEL_ROUND_CENTRAL_DECISION_REFUSED_CODE } from '../../approvals/approval-cancel-round-central-decision-gate'

const logger = new Logger('DingTalkInteractiveCardUpdate')

/**
 * Ratified §B-4 copy for an unmapped operator — and (review P3-H) the SHARED neutral copy for an
 * unknown delivery id: both cases must stay byte-equal so the card never oracles ledger existence.
 */
export const DINGTALK_APPROVAL_CARD_NEUTRAL_UNPROCESSABLE_TEXT = '请先在网页端绑定钉钉后再处理'
/** Ratified §B-4 copy for non-recipient / permission-denied outcomes. */
export const DINGTALK_APPROVAL_CARD_NO_PERMISSION_TEXT = '当前账号无权处理该审批'
/** Server-side inconsistency (missing link secret, wrapper row vanished): generic, values-free. */
export const DINGTALK_APPROVAL_CARD_SYSTEM_UNAVAILABLE_TEXT = '暂时无法处理，请在网页端处理该审批'
/**
 * AOI-12: the engine refuses every decision on this approval that does not come from the owning
 * application's own screens, so this card can never decide it. Values-free, and keyed on the one
 * engine code that refusal carries.
 */
export const DINGTALK_APPROVAL_CARD_HANDLE_IN_APP_TEXT = '请在应用内处理'

export type DingTalkApprovalCardTerminalUpdate = {
  /** The ledger delivery id — identical to the card's outTrackId (B-2 anchor). */
  outTrackId: string
  /** Terminal or retryable status copy. */
  statusText: string
  /** False when the approval/card state is genuinely terminal, and when this card can never decide the approval. */
  actionsVisible?: false
}

export type DingTalkApprovalCardUpdateSender = (update: DingTalkApprovalCardTerminalUpdate) => Promise<void>

export type DingTalkApprovalCardTerminalUpdateContext = {
  /** Source from the authoritative delivery ledger, never callback payload. */
  integrationId?: string
  /**
   * Operator display name resolved by the callback adapter from LOCAL user data (users.name).
   * Never sourced from callback payload display text (lock §B-4).
   */
  operatorDisplayName?: string | null
  /**
   * The company timezone of the approval's organization, read by the caller after the decision was
   * committed (this module has no database access). Missing → the deployment's business timezone.
   */
  companyTimezone?: string | null
  /** Clock override for tests; production uses the ledger acted_at first, then now. */
  now?: Date
}

export type DingTalkApprovalCardTerminalUpdateOutcome =
  | { status: 'updated'; outTrackId: string }
  | { status: 'skipped'; reason: 'no_update_for_outcome' | 'stream_config_disabled' | 'source_integration_unresolved' }
  /** `reason` is the error class name only — values-free by construction. */
  | { status: 'failed'; outTrackId: string; reason: string }

// The handled time is shown in the company timezone for every approval type: a card has no viewer
// device to follow. The acted time is presentation-only; the ledger keeps the instant.
function formatCardTime(
  value: Date | string | null | undefined,
  companyTimezone: string | null | undefined,
): string | null {
  if (value === null || value === undefined) return null
  const date = value instanceof Date ? value : new Date(value)
  if (Number.isNaN(date.getTime())) return null
  const CARD_TIME_FORMATTER = new Intl.DateTimeFormat('zh-CN', {
    timeZone: resolveCompanyTimezone(companyTimezone) ?? resolveMultitableBusinessTimezone(),
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  })
  return CARD_TIME_FORMATTER.format(date)
}

/**
 * Stale/duplicate convergence: the current TRUE terminal state, derived ONLY from status-level
 * summary fields. Precedence: this card's own acted claim → the instance's terminal status → the
 * card's lifecycle state (expired/superseded/undelivered).
 */
function staleStatusText(summary: ApprovalCardDeliverySummary, companyTimezone: string | null | undefined): string {
  if (summary.cardState === 'acted') {
    const time = formatCardTime(summary.actedAt, companyTimezone)
    const suffix = time ? ` · ${time}` : ''
    if (summary.actedAction === 'approve') return `已同意${suffix}`
    if (summary.actedAction === 'reject') return `已驳回${suffix}`
    return `已处理${suffix}`
  }
  switch (summary.approval.status) {
    case 'approved':
      return '审批已通过'
    case 'rejected':
      return '审批已拒绝'
    case 'revoked':
      return '审批已撤销'
    default:
      break
  }
  if (summary.cardState === 'expired') return '卡片已过期，请在网页端处理'
  if (summary.cardState === 'superseded') return '该任务已流转，请在网页端查看'
  return '卡片已失效，请在网页端查看'
}

/**
 * The §B-4 mapping table as a pure function: callback outcome → terminal card update, or `null`
 * for the no-op rows (parse-level rejection has no card to address; unsupported actions are a
 * recorded no-op per §B-3 step 2).
 */
export function buildDingTalkApprovalCardTerminalUpdate(
  result: DingTalkApprovalCardCallbackResult,
  context: DingTalkApprovalCardTerminalUpdateContext = {},
): DingTalkApprovalCardTerminalUpdate | null {
  switch (result.outcome) {
    case 'rejected':
    case 'ignored_unsupported_action':
      return null
    case 'delivery_not_found':
      // P3-H: byte-equal with operator_unresolved below — never an existence oracle.
      return { outTrackId: result.outTrackId, statusText: DINGTALK_APPROVAL_CARD_NEUTRAL_UNPROCESSABLE_TEXT }
    case 'operator_unresolved':
      return { outTrackId: result.deliveryId, statusText: DINGTALK_APPROVAL_CARD_NEUTRAL_UNPROCESSABLE_TEXT }
    case 'link_secret_unavailable':
    case 'wrapper_not_found':
      return { outTrackId: result.deliveryId, statusText: DINGTALK_APPROVAL_CARD_SYSTEM_UNAVAILABLE_TEXT }
    case 'executed': {
      const name = typeof context.operatorDisplayName === 'string' ? context.operatorDisplayName.trim() : ''
      const time = formatCardTime(result.summary.actedAt, context.companyTimezone)
        ?? formatCardTime(context.now ?? new Date(), context.companyTimezone)!
      return {
        outTrackId: result.deliveryId,
        statusText: name ? `已由 ${name} 同意 · ${time}` : `已同意 · ${time}`,
        actionsVisible: false,
      }
    }
    case 'stale':
      return {
        outTrackId: result.deliveryId,
        statusText: staleStatusText(result.summary, context.companyTimezone),
        actionsVisible: false,
      }
    case 'engine_rejected': {
      if (result.code === CANCEL_ROUND_CENTRAL_DECISION_REFUSED_CODE) {
        // Not a retry and not this operator's permissions: no click on this card can ever decide the
        // approval, so the buttons are hidden and the copy says where it is handled.
        return {
          outTrackId: result.deliveryId,
          statusText: DINGTALK_APPROVAL_CARD_HANDLE_IN_APP_TEXT,
          actionsVisible: false,
        }
      }
      const permissionDenied = result.httpStatus === 403 || result.code === 'APPROVAL_ASSIGNMENT_REQUIRED'
      return {
        outTrackId: result.deliveryId,
        statusText: permissionDenied
          ? DINGTALK_APPROVAL_CARD_NO_PERMISSION_TEXT
          // Reason-coded failure copy: the STABLE engine code only, never the engine message
          // (which may carry titles/names) and never form values (lock §B-4 row 5).
          : `无法处理该审批（${result.code}）`,
      }
    }
  }
}

/**
 * Web deep-link convergence is deliberately narrower than the Stream callback mapping. It updates
 * only the interactive card named by the authoritative delivery summary, and only after the
 * approval engine reports a true reject/revoke terminal state. Replaying the same outcome produces
 * the same update-by-key payload, so retries and stale deep-link submissions are idempotent.
 */
export function buildDingTalkApprovalCardWebTerminalUpdate(
  outcome: ApprovalCardActionOutcome,
  companyTimezone?: string | null,
): DingTalkApprovalCardTerminalUpdate | null {
  if (outcome.status !== 'ok' && outcome.status !== 'stale') return null

  const { summary } = outcome
  if (summary.deliveryKind !== 'interactive_card') return null

  if (summary.approval.status === 'revoked') {
    return {
      outTrackId: summary.deliveryId,
      statusText: '审批已撤销',
      actionsVisible: false,
    }
  }
  if (summary.approval.status !== 'rejected') return null

  const actedAt = summary.actedAction === 'reject' ? formatCardTime(summary.actedAt, companyTimezone) : null
  return {
    outTrackId: summary.deliveryId,
    statusText: actedAt ? `已驳回 · ${actedAt}` : '审批已拒绝',
    actionsVisible: false,
  }
}

/**
 * Production sender: same env-gated Stream credentials the B-2 send used (`resolve…StreamConfig`),
 * app-token via the shared cache, official update endpoint. Returns `null` when the stream gate is
 * off — with the flag off no card was ever sent by this channel, so there is nothing to update.
 *
 * Strict multi-organization mode sends with the stored application of the integration the card went
 * out with, and only when that integration belongs to the approval's organization and is the one the
 * Stream gate names.
 */
export function createDingTalkApprovalCardStreamUpdateSender(
  env: NodeJS.ProcessEnv = process.env,
  integrationId?: string,
): DingTalkApprovalCardUpdateSender | null {
  const config = resolveDingTalkInteractiveCardStreamConfig(env)
  if (config.enabled === false) return null
  return async (update) => {
    if (isMultiOrgStrict()) {
      const source = integrationId && integrationId === config.integrationId
        ? await resolveApprovalCardUpdateConfig(update.outTrackId, integrationId)
        : null
      if (!source || source.appKey !== config.clientId) {
        throw new DingTalkMessageConfigError('integration_not_found', 'DingTalk card update integration is not configured')
      }
      const accessToken = await fetchDingTalkAppAccessToken(source)
      await updateDingTalkInteractiveApprovalCard(accessToken, update, source)
      return
    }
    const accessToken = await fetchDingTalkAppAccessToken({
      appKey: config.clientId,
      appSecret: config.clientSecret,
    })
    await updateDingTalkInteractiveApprovalCard(accessToken, update, { appKey: config.clientId, integrationId })
  }
}

async function applyBuiltDingTalkApprovalCardTerminalUpdate(
  build: () => DingTalkApprovalCardTerminalUpdate | null,
  fallbackOutTrackId: string,
  sender?: DingTalkApprovalCardUpdateSender,
  integrationId?: string,
): Promise<DingTalkApprovalCardTerminalUpdateOutcome> {
  try {
    const update = build()
    if (!update) return { status: 'skipped', reason: 'no_update_for_outcome' }

    if (!sender && !integrationId) return { status: 'skipped', reason: 'source_integration_unresolved' }
    const send = sender ?? createDingTalkApprovalCardStreamUpdateSender(process.env, integrationId)
    if (!send) return { status: 'skipped', reason: 'stream_config_disabled' }

    await send(update)
    return { status: 'updated', outTrackId: update.outTrackId }
  } catch (error) {
    if (isMultiOrgStrict() && error instanceof DingTalkMessageConfigError) {
      return { status: 'skipped', reason: 'source_integration_unresolved' }
    }
    const reason = error instanceof Error ? error.name : 'UnknownError'
    // Values-free: stable error class + ledger id only. Never log error messages, API bodies,
    // comments, approval titles, or card parameter values.
    logger.warn(`DingTalk approval-card terminal update failed (card_update_failed:${reason}) delivery=${fallbackOutTrackId}`)
    return { status: 'failed', outTrackId: fallbackOutTrackId, reason }
  }
}

/**
 * Post-commit presentation hook for the `/m/approval-decision` web path. This function is total:
 * DingTalk/config failures resolve to a typed failure and can never alter the committed approval or
 * delivery ledger. The route intentionally ignores that typed result after recording the warning.
 */
export async function applyDingTalkApprovalCardWebTerminalUpdate(
  outcome: ApprovalCardActionOutcome,
  sender?: DingTalkApprovalCardUpdateSender,
  companyTimezone?: string | null,
): Promise<DingTalkApprovalCardTerminalUpdateOutcome> {
  const outTrackId =
    outcome.status === 'ok' || outcome.status === 'stale' || outcome.status === 'engine_rejected'
      ? outcome.summary.deliveryId
      : 'unknown'
  return applyBuiltDingTalkApprovalCardTerminalUpdate(
    () => buildDingTalkApprovalCardWebTerminalUpdate(outcome, companyTimezone),
    outTrackId,
    sender,
    'summary' in outcome ? outcome.summary.integrationId : undefined,
  )
}

/**
 * The B-4 follow-up hook: build the terminal update for an outcome and send it. NEVER throws and
 * touches no database — the committed approval action is out of reach from here (no-rollback
 * invariant). Failures log values-free (error class + delivery id) and duplicate clicks converge
 * later through the wrapper's stale summary.
 */
export async function applyDingTalkApprovalCardTerminalUpdate(
  result: DingTalkApprovalCardCallbackResult,
  context: DingTalkApprovalCardTerminalUpdateContext = {},
  sender?: DingTalkApprovalCardUpdateSender,
): Promise<DingTalkApprovalCardTerminalUpdateOutcome> {
  const outTrackId = 'deliveryId' in result ? result.deliveryId : ('outTrackId' in result ? result.outTrackId : 'unknown')
  return applyBuiltDingTalkApprovalCardTerminalUpdate(
    () => buildDingTalkApprovalCardTerminalUpdate(result, context),
    outTrackId,
    sender,
    context.integrationId,
  )
}
