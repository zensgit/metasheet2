/**
 * A-3 (one-tap lock #3594 §5): the mobile decision page's ONLY api surface.
 *
 * Talks exclusively to the card-delivery endpoints — resolution is deliveryId + HMAC token,
 * never an instance id, and this module deliberately has NO import from `./api` so the page
 * cannot drift into calling the raw per-instance approval action route (locked by a tripwire spec).
 */
import { apiFetch } from '../utils/api'
import { useLocale } from '../composables/useLocale'

export interface ApprovalCardSummary {
  deliveryId: string
  cardState: 'sent' | 'acted' | 'superseded' | 'expired' | 'revoked'
  /** 'outcome_unknown' (PR #4046 Phase B): send attempted, response lost — the card MAY be delivered; the server keeps it actionable. */
  sendStatus: 'pending' | 'sent' | 'failed' | 'outcome_unknown'
  nodeKey: string
  recipientUserId: string
  viewerIsRecipient: boolean
  actionable: boolean
  approval: {
    instanceId: string
    title: string | null
    requestNo: string | null
    status: string
    currentNodeKey: string | null
    /** Lock-5 §1.3 / CR-3 — derived server-side from the effective NODE policy (`!== 'never'`). */
    rejectCommentRequired: boolean
    /** Lock-5 §1.3 — the full three-valued effective requirement at this delivery's node. Optional
     *  so an older server (which does not send it) degrades to the reject-only reading above. */
    commentRequired?: 'never' | 'reject_only' | 'always'
  }
  actedAction: string | null
  actedAt: string | null
}

export const ATTENDANCE_CANCEL_ROUND_CENTRAL_DECISION_UNSUPPORTED = 'ATTENDANCE_CANCEL_ROUND_CENTRAL_DECISION_UNSUPPORTED'

export interface ApprovalCardActionError {
  status: number
  code: string
  message: string
  /** Server may attach the real card summary alongside the error (409 stale / engine 4xx). */
  summary?: ApprovalCardSummary
}

export class UnreadableApprovalCardSummary extends Error {}

function summaryFromEnvelope(payload: { data?: ApprovalCardSummary } | null): ApprovalCardSummary | undefined {
  const summary = payload?.data
  if (typeof summary?.deliveryId !== 'string' || typeof summary.cardState !== 'string'
    || typeof summary.actionable !== 'boolean' || typeof summary.approval?.status !== 'string') return undefined
  return summary
}

async function readCardSummary(response: Response): Promise<ApprovalCardSummary> {
  // The decision may have committed even if its response stream ended after the headers.
  const payload = await response.json().catch(() => null) as { data?: ApprovalCardSummary } | null
  const summary = summaryFromEnvelope(payload)
  if (!summary) throw new UnreadableApprovalCardSummary('Card summary unavailable')
  return summary
}

async function parseError(response: Response): Promise<ApprovalCardActionError> {
  // O-8 / F8-1: fallback copy (only when the server sent no message) follows the shell locale.
  const { isZh } = useLocale()
  try {
    const payload = await response.json() as { error?: { code?: string; message?: string }; data?: ApprovalCardSummary }
    return {
      status: response.status,
      code: payload.error?.code ?? `HTTP_${response.status}`,
      message: payload.error?.message ?? (isZh.value ? `请求失败（${response.status}）` : `Request failed (${response.status})`),
      summary: summaryFromEnvelope(payload),
    }
  } catch {
    return { status: response.status, code: `HTTP_${response.status}`, message: isZh.value ? `请求失败（${response.status}）` : `Request failed (${response.status})` }
  }
}

/**
 * Lock §5: an unauthenticated card deep link drives the DingTalk OAuth launch DIRECTLY (not the
 * generic /login page). Mirrors LoginView's launch contract: GET the launch endpoint with the
 * decision page as redirect, then navigate to the returned URL. Returns false (with a message)
 * when the launch is unavailable so the page can render a manual retry button.
 */
export async function launchDingTalkLoginForDecision(fullPath: string, isCurrent: () => boolean): Promise<{ ok: boolean; message?: string }> {
  const { isZh } = useLocale()
  try {
    const response = await apiFetch(`/api/auth/dingtalk/launch?redirect=${encodeURIComponent(fullPath)}`, {
      method: 'GET',
      suppressUnauthorizedRedirect: true,
    } as RequestInit)
    const payload = await response.json().catch(() => null) as { success?: boolean; data?: { url?: string }; error?: { message?: string } } | null
    const launchUrl = typeof payload?.data?.url === 'string' ? payload.data.url : ''
    if (!response.ok || payload?.success !== true || !launchUrl) {
      return { ok: false, message: payload?.error?.message ?? (isZh.value ? '钉钉登录暂不可用，请稍后重试。' : 'DingTalk sign-in is unavailable right now. Please try again later.') }
    }
    if (!isCurrent()) return { ok: false }
    window.location.href = launchUrl
    return { ok: true }
  } catch {
    return { ok: false, message: isZh.value ? '钉钉登录暂不可用，请稍后重试。' : 'DingTalk sign-in is unavailable right now. Please try again later.' }
  }
}

export async function fetchApprovalCardSummary(deliveryId: string, token: string): Promise<ApprovalCardSummary> {
  const response = await apiFetch(`/api/approval-card-deliveries/${encodeURIComponent(deliveryId)}?t=${encodeURIComponent(token)}`, {
    reauthenticateInPlace: true,
  })
  if (!response.ok) throw Object.assign(new Error('card summary failed'), { cardError: await parseError(response) })
  return readCardSummary(response)
}

export async function submitApprovalCardDecision(
  deliveryId: string,
  token: string,
  decision: 'approve' | 'reject',
  comment?: string,
): Promise<ApprovalCardSummary> {
  const response = await apiFetch(`/api/approval-card-deliveries/${encodeURIComponent(deliveryId)}/actions`, {
    method: 'POST',
    reauthenticateInPlace: true,
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ t: token, decision, ...(comment ? { comment } : {}) }),
  })
  if (!response.ok) throw Object.assign(new Error('card decision failed'), { cardError: await parseError(response) })
  return readCardSummary(response)
}
