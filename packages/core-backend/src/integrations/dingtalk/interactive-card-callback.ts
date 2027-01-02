/**
 * B-3 (Slice B design lock §B-3): DingTalk interactive-card Stream callback adapter.
 *
 * The ONLY business input accepted from a card callback is the owner-ratified triple
 * `{ outTrackId, action: 'approve', operatorDingTalkUserId }`. Everything else in the DingTalk
 * event is transport metadata — it is never parsed into business identifiers and may surface only
 * as values-free reason/category codes.
 *
 * Non-negotiables encoded here (lock §2/§5):
 * - LEDGER-ONLY: `outTrackId` must be a UUID-shaped `dingtalk_approval_card_deliveries.id`;
 *   payload instance/sheet/form fields are ignored by construction (the parser never reads them).
 * - APPROVE-ONLY: any other action is a recorded no-op (`ignored_unsupported_action`), never
 *   heuristically mapped. Card copy for that case is B-4's job.
 * - IDENTITY FAIL-CLOSED: the operator DingTalk user id resolves to an ACTIVE linked local user
 *   through the SAME directory-link predicates the A-chain send path uses
 *   (`directory_account_links.link_status='linked'` + `directory_accounts.provider='dingtalk'`
 *   + `directory_accounts.is_active` + `users.is_active`; mirrors the automation-executor
 *   recipient lateral and `ApprovalDirectoryOrg.resolveLinkedLocalUserIdByExternal`), pinned to
 *   the DELIVERY row's integration when present (DT-R2 per-corp discipline). Unmapped, inactive,
 *   or ambiguous operators get a typed refusal outcome and NO engine call.
 * - CORP CROSS-CHECK (P1-2 owner gate): the callback's corp anchor MUST equal the corp the delivery's
 *   own `integration_id` belongs to (`directory_integrations.corp_id`). Any failure is refused BEFORE
 *   any operator lookup or engine call. Without this, a corp-A userId that collides with a corp-B
 *   assignee's userId would resolve through the corp-B-pinned delivery and approve a corp-B task
 *   (cross-corp approval). Composes with `integration_unpinned`: an unpinned delivery already refuses,
 *   so this gate only ever runs on a corp-pinned delivery.
 *
 *   The anchor is read from the SDK-typed frame header (`eventCorpId`) when present, else the untyped
 *   body `corpId`. Whether a real card-callback frame carries the header AT ALL is UNVERIFIED — see
 *   `readCallbackCorpAnchor`. UAT §0-a settles it.
 *
 *   §0-a OBSERVABILITY (owner-scoped, 2026-07-12): the gate emits a VALUES-FREE presence record on
 *   EVERY callback that reaches it — refused and successful alike — carrying only
 *   `headerEventCorpIdPresent` / `bodyCorpIdPresent` booleans plus the delivery id. And the refusal is
 *   split into `corp_anchor_absent` / `corp_anchor_conflict` / `delivery_corp_unresolved` /
 *   `corp_mismatch`, because a single collapsed reason could not tell "a real frame carries no anchor"
 *   (⇒ the card is dead-on-arrival) from "the corps genuinely differ" (⇒ the attack) — opposite
 *   responses. Rejection BEHAVIOUR is unchanged; the card face stays neutral for every
 *   `operator_unresolved`, so none of this becomes an existence oracle.
 * - UNIFIED ACTION PATH: execution funnels through `executeApprovalActionFromCardDelivery`
 *   (A-4 wrapper) — assignee check, reject-comment gate, idempotent acted-claim, and server-side
 *   `channel='dingtalk_card'` attribution all apply untouched. No raw approvals route is called
 *   (static tripwire in `dingtalk-interactive-card-callback.test.ts`).
 * - SAME-SOURCE TOKEN THREADING: the A-4 wrapper requires the deep-link HMAC token. A Stream
 *   callback carries no link token — its trust anchor is the platform-verified Stream connection
 *   plus the fail-closed operator mapping above. To keep the wrapper as the single execution path
 *   (instead of adding a bypassing variant), the adapter re-signs the delivery id server-side with
 *   the SAME secret source the sender used (`approval-card-config`, env-first, per-integration
 *   pinned). A missing secret fail-closes BEFORE any engine call.
 *
 * The result is a typed union mapped by B-4 (`interactive-card-update.ts`) to an in-place card
 * update, hooked here at outcome production. The update is a PRESENTATION follow-up only: it never
 * throws back into this path and owns no ledger/engine access, so a failed card update can never
 * roll back a committed action (lock §B-4 row 6).
 */
import { checkCardConnectionBeforeDispatch } from '../../auth/dingtalk-legacy-resource-scope'
import { createHmac } from 'crypto'

import { Logger } from '../../core/logger'
import { deriveEntryOrg } from '../../org/acting-org'
import { DIRECTORY_OWNER_SQL } from '../../org/directory-acting-org'
import { isMultiOrgStrict } from '../../org/multi-org-mode'
import { activeMemberInOrgSql } from '../../org/org-membership'

import { findDingTalkApprovalCardDeliveryById } from './approval-card-deliveries'
import { resolveApprovalCardLinkSecretForIntegration } from './approval-card-config'
import {
  applyDingTalkApprovalCardTerminalUpdate,
  type DingTalkApprovalCardUpdateSender,
} from './interactive-card-update'
import {
  executeApprovalActionFromCardDelivery,
  type ApprovalCardDeliverySummary,
} from '../../services/ApprovalCardDeliveryAction'
import type { ApprovalProductService } from '../../services/ApprovalProductService'

const logger = new Logger('DingTalkInteractiveCardCallback')

type QueryFn = (sql: string, params?: unknown[]) => Promise<{ rows: unknown[] }>

/** The ratified business callback shape (lock §B-3). Nothing else crosses this boundary. */
export type DingTalkApprovalCardCallback = {
  outTrackId: string
  action: 'approve'
  operatorDingTalkUserId: string
}

export type DingTalkApprovalCardCallbackRejectReason =
  | 'payload_not_object'
  | 'missing_out_track_id'
  | 'out_track_id_not_uuid'
  | 'missing_operator'
  | 'operator_conflict'
  | 'unsupported_operator_id_type'

export type DingTalkApprovalCardCallbackParseResult =
  | { ok: true; callback: DingTalkApprovalCardCallback }
  | { ok: false; outcome: 'rejected'; reason: DingTalkApprovalCardCallbackRejectReason }
  | { ok: false; outcome: 'ignored_unsupported_action'; outTrackId: string }

/**
 * Typed outcome union for B-4's card-update mapping (lock §B-4 table). `summary` objects are
 * in-memory presentation inputs only — logging surfaces (the Stream worker) print outcome/reason
 * codes and delivery ids, never summaries.
 */
export type DingTalkApprovalCardCallbackResult =
  | { outcome: 'rejected'; reason: DingTalkApprovalCardCallbackRejectReason }
  | { outcome: 'ignored_unsupported_action'; outTrackId: string }
  | { outcome: 'delivery_not_found'; outTrackId: string }
  | {
      outcome: 'operator_unresolved'
      deliveryId: string
      /**
       * UAT §0-a observability (owner-scoped, 2026-07-12). The corp gate used to collapse THREE
       * distinct failures into one `corp_mismatch`, which made the §0-a hard gate un-runnable: a
       * refused click could not tell "the real frame carries NO corp anchor at all" (⇒ the card is
       * dead-on-arrival, close the flag) from "the corps genuinely differ" (⇒ a config error) from
       * "the integration row could not be resolved". They demand opposite responses.
       *
       *   corp_anchor_absent      — neither header `eventCorpId` nor body `corpId` was present.
       *   corp_anchor_conflict    — BOTH present and they DISAGREE. Must be its own reason: the old
       *                             reader returned '' on a disagreement, so a conflict was reported
       *                             as *absent* — the exact opposite diagnosis.
       *   delivery_corp_unresolved— the delivery's integration corp could not be resolved.
       *   corp_mismatch           — a real cross-corp click (the attack this gate exists to stop).
       *
       * The REJECTION behaviour is unchanged — all four still refuse, fail-closed, before any
       * operator lookup. Only the label is finer. The card face renders every `operator_unresolved`
       * with the SAME neutral text (buildDingTalkApprovalCardTerminalUpdate), so this never becomes
       * an existence oracle on the wire.
       */
      reason:
        | 'unlinked'
        | 'inactive'
        | 'ambiguous'
        | 'integration_unpinned'
        | 'corp_anchor_absent'
        | 'corp_anchor_conflict'
        | 'delivery_corp_unresolved'
        | 'corp_mismatch'
        | 'source_unavailable'
    }
  | { outcome: 'link_secret_unavailable'; deliveryId: string }
  | { outcome: 'executed'; deliveryId: string; summary: ApprovalCardDeliverySummary }
  | { outcome: 'stale'; deliveryId: string; summary: ApprovalCardDeliverySummary }
  | { outcome: 'engine_rejected'; deliveryId: string; code: string; httpStatus: number; summary: ApprovalCardDeliverySummary }
  | { outcome: 'wrapper_not_found'; deliveryId: string }

const UUID_SHAPE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

function readTrimmedString(value: unknown): string {
  return typeof value === 'string' ? value.trim() : ''
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null
}

/**
 * The corp anchor of the operator who clicked, with its PROVENANCE — not just its value.
 *
 * Two sources:
 *  - `eventCorpId` — the **SDK-typed header** corp id, when present. The Stream adapter stamps it onto
 *    the forwarded payload from the frame header (and strips any body-supplied one first, so the body
 *    cannot forge it). Preferred.
 *
 *    NOT called "gateway-guaranteed" any more (owner, 2026-07-12): `dingtalk-stream@2.1.5` declares
 *    `eventCorpId` only among the EVENT-topic headers, so a card **callback** frame may not carry it at
 *    all. Whether it is actually present on a real callback is UNVERIFIED — that is precisely what UAT
 *    §0-a exists to settle, and this struct is the instrument. Do not restore a guarantee claim here
 *    until a real frame has proved it.
 *  - `corpId` — the untyped top-level business field of the decoded callback `data`. Secondary.
 *
 * Returns PRESENCE FLAGS as well as the value, because the caller must distinguish "no anchor at all"
 * from "two anchors that disagree". The previous reader returned '' for BOTH, so a disagreement was
 * indistinguishable from an absence — opposite diagnoses, same symptom.
 */
interface CallbackCorpAnchor {
  /** The frame HEADER carried an `eventCorpId`. (Boolean only — the value is never logged.) */
  headerPresent: boolean
  /** The business body carried a top-level `corpId`. (Boolean only.) */
  bodyPresent: boolean
  /** Both present AND disagreeing. Fail-closed, and distinct from absent. */
  conflict: boolean
  /** The resolved anchor: header wins. '' when absent or conflicting. */
  value: string
}

type CallbackCorpGateResult =
  | 'matched'
  | 'corp_anchor_conflict'
  | 'corp_anchor_absent'
  | 'delivery_corp_unresolved'
  | 'corp_mismatch'

type CallbackCompletionEvidence = {
  deliveryId: string
  headerEventCorpIdPresent: boolean
  bodyCorpIdPresent: boolean
  corpGateResult: CallbackCorpGateResult
}

type ResolvedCallbackOutcome = {
  integrationId?: string
  result: DingTalkApprovalCardCallbackResult
  operatorDisplayName: string | null
  completionEvidence: CallbackCompletionEvidence | null
}

function readCallbackCorpAnchor(payload: unknown): CallbackCorpAnchor {
  const record = asRecord(payload)
  if (!record) return { headerPresent: false, bodyPresent: false, conflict: false, value: '' }
  const headerCorp = readTrimmedString(record.eventCorpId)
  const bodyCorp = readTrimmedString(record.corpId)
  const headerPresent = headerCorp.length > 0
  const bodyPresent = bodyCorp.length > 0
  const conflict = headerPresent && bodyPresent && headerCorp !== bodyCorp
  return {
    headerPresent,
    bodyPresent,
    conflict,
    value: conflict ? '' : (headerCorp || bodyCorp),
  }
}

/**
 * The DingTalk corp id that a delivery's `integration_id` belongs to (`directory_integrations.corp_id`).
 * Returns '' when it cannot be read, so the corp cross-check fail-closes rather than matching nothing.
 *
 * An earlier docstring said this covers "the integration row is missing (e.g. deleted)". The schema makes
 * that cause unreachable, and saying so was misleading: the FK
 * `dingtalk_approval_card_deliveries_integration_id_fkey` is ON DELETE SET NULL, so deleting an
 * integration UNPINS the delivery — which refuses earlier as `integration_unpinned`. A delivery can never
 * point at a missing integration (the FK forbids it).
 *
 * What IS reachable: the row exists but is not a DingTalk integration. This lookup deliberately requires
 * `provider='dingtalk'`, so a delivery pinned to a differently typed directory integration cannot supply
 * an authoritative DingTalk corp. That misconfiguration surfaces as `delivery_corp_unresolved` —
 * deliberately NOT as `corp_anchor_absent`, because the two demand opposite responses (fix our config vs.
 * close the flag because DingTalk sends no corp field).
 */
async function resolveIntegrationCorpId(query: QueryFn, integrationId: string): Promise<string> {
  const result = await query(
    `SELECT corp_id FROM directory_integrations WHERE id = $1::uuid AND provider = 'dingtalk'
        AND (config->'connectionDisabled') IS DISTINCT FROM 'true'::jsonb LIMIT 1`,
    [integrationId],
  )
  const row = (result.rows[0] ?? null) as { corp_id?: unknown } | null
  return readTrimmedString(row?.corp_id)
}

/**
 * The action a card button submitted, read from the documented DingTalk card-callback `content`
 * frame (string or pre-parsed object). Two channels are read from the SAME parse of `content`:
 *
 * - `cardPrivateData.params.action` — the OFFICIAL/PRIMARY channel DingTalk's approval-template
 *   callback handler fills (P2-2). A single action string.
 * - `cardPrivateData.actionIds` — the SECONDARY/backward-compat channel (depends on the operator
 *   configuring the component's actionId literally, e.g. `approve`). A list; a single entry is the
 *   clicked action, an empty/multi list carries no clean single opinion.
 *
 * The caller reconciles the two (they must AGREE when both are present) — see
 * `parseDingTalkApprovalCardCallback`.
 *
 * Review P3-1: returns `{ readable: false }` when content was PROVIDED but is unreadable (bad JSON
 * / not an object) — the caller must fail-close on that even when an explicit `action` spelling or
 * a `params.action` would otherwise be present (an unreadable wire frame is a frame whose opinion
 * we could not check, not the absence of one). `{ readable: true, ... }` with an empty
 * `paramsAction` and `[]` actionIds = readable but carrying no wire opinion.
 */
type WireActionRead =
  | { readable: false }
  | { readable: true; paramsAction: string; actionIds: string[] }

function readWireAction(content: unknown): WireActionRead {
  let record = asRecord(content)
  if (typeof content === 'string') {
    try {
      record = asRecord(JSON.parse(content))
    } catch {
      return { readable: false }
    }
  }
  if (record === null) return { readable: false }
  const cardPrivateData = asRecord(record.cardPrivateData)
  const paramsAction = readTrimmedString(asRecord(cardPrivateData?.params)?.action)
  const rawActionIds = cardPrivateData?.actionIds
  const actionIds = Array.isArray(rawActionIds)
    ? rawActionIds.filter((value): value is string => typeof value === 'string' && value.trim().length > 0)
    : []
  return { readable: true, paramsAction, actionIds }
}

/**
 * Reduces the readable wire frame to a single action opinion by reconciling the PRIMARY
 * (`params.action`) and SECONDARY (`actionIds`) channels:
 * - a multi-entry `actionIds` list is an ambiguous multi-button signal → `conflict` (no clean pick);
 * - otherwise both present channels must AGREE (disagreement → `conflict`, fail-closed no-op);
 * - either one alone is used; neither present → empty opinion (`''`).
 */
function resolveWireAction(read: { paramsAction: string; actionIds: string[] }): { action: string } | { conflict: true } {
  if (read.actionIds.length > 1) return { conflict: true }
  const idAction = read.actionIds.length === 1 ? read.actionIds[0] : ''
  if (read.paramsAction && idAction && read.paramsAction !== idAction) return { conflict: true }
  return { action: read.paramsAction || idAction }
}

/**
 * Parses/normalizes an incoming callback payload into the ratified triple. Accepts either the
 * pre-normalized business shape (`action`/`operatorDingTalkUserId`) or the documented DingTalk
 * wire frame (`userId` + `content.cardPrivateData.{params.action | actionIds}`).
 *
 * Action channels (P2-2): `content.cardPrivateData.params.action` is the OFFICIAL PRIMARY channel
 * DingTalk's approval-template callback fills; `content.cardPrivateData.actionIds` is SECONDARY
 * (backward-compat). Whenever more than one spelling is present — the two wire channels, or the
 * wire opinion vs the pre-normalized `action` — they must AGREE; any disagreement fail-closes to a
 * recorded no-op instead of picking a side. A template that fills only `params.action` (with or
 * without `actionIds`) is accepted; a single `actionIds` entry with no `params.action` still works.
 *
 * Validation order per lock §B-3: outTrackId UUID gate → action approve-only → operator present.
 * The transport frame's remaining fields are NEVER read.
 */
export function parseDingTalkApprovalCardCallback(payload: unknown): DingTalkApprovalCardCallbackParseResult {
  const record = asRecord(payload)
  if (!record) return { ok: false, outcome: 'rejected', reason: 'payload_not_object' }

  // 1. outTrackId — a UUID-shaped ledger delivery id, normalized to the canonical lowercase form.
  if (typeof record.outTrackId !== 'string' && record.outTrackId !== undefined && record.outTrackId !== null) {
    return { ok: false, outcome: 'rejected', reason: 'out_track_id_not_uuid' }
  }
  const rawOutTrackId = readTrimmedString(record.outTrackId)
  if (!rawOutTrackId) return { ok: false, outcome: 'rejected', reason: 'missing_out_track_id' }
  if (!UUID_SHAPE.test(rawOutTrackId)) return { ok: false, outcome: 'rejected', reason: 'out_track_id_not_uuid' }
  const outTrackId = rawOutTrackId.toLowerCase()

  // 2. action — exactly 'approve'; anything else (including ambiguity or unreadable content) is a
  //    recorded no-op, never mapped heuristically. The action opinion is reconciled across three
  //    possible spellings: the pre-normalized business `action`, the PRIMARY wire channel
  //    `content.cardPrivateData.params.action`, and the SECONDARY `content.cardPrivateData.actionIds`.
  const explicitAction = readTrimmedString(record.action)
  // No `content` key → a readable frame with no wire opinion (the pre-normalized business shape).
  const wire: WireActionRead = 'content' in record && record.content !== undefined
    ? readWireAction(record.content)
    : { readable: true, paramsAction: '', actionIds: [] }
  let action = ''
  // Review P3-1: content provided but unreadable (bad JSON / not an object) → fail-close (action
  // stays ''), even with an explicit approve spelling alongside — never accept what we could not
  // cross-check. A READABLE frame carrying a valid `params.action` is NOT rejected by this gate.
  if (wire.readable) {
    const resolved = resolveWireAction(wire)
    if (!('conflict' in resolved)) {
      const wireAction = resolved.action
      // The pre-normalized `action` and the resolved wire opinion must agree when both present.
      if (explicitAction && wireAction && explicitAction !== wireAction) action = ''
      else action = explicitAction || wireAction
    }
  }
  if (action !== 'approve') return { ok: false, outcome: 'ignored_unsupported_action', outTrackId }

  // 3. operator — staff-userid namespace only, fail-closed on absence or conflicting spellings.
  if (record.userIdType !== undefined && record.userIdType !== null
    && record.userIdType !== 1 && record.userIdType !== '1') {
    return { ok: false, outcome: 'rejected', reason: 'unsupported_operator_id_type' }
  }
  const explicitOperator = readTrimmedString(record.operatorDingTalkUserId)
  const wireOperator = readTrimmedString(record.userId)
  if (explicitOperator && wireOperator && explicitOperator !== wireOperator) {
    return { ok: false, outcome: 'rejected', reason: 'operator_conflict' }
  }
  const operatorDingTalkUserId = explicitOperator || wireOperator
  if (!operatorDingTalkUserId) return { ok: false, outcome: 'rejected', reason: 'missing_operator' }

  return { ok: true, callback: { outTrackId, action: 'approve', operatorDingTalkUserId } }
}

export type DingTalkApprovalCardCallbackDeps = {
  query: QueryFn
  approvals: Pick<ApprovalProductService, 'dispatchAction'>
  /** Scope checks and action authorization must use the same backing database. */
  transaction?: <T>(work: (client: { query: QueryFn }) => Promise<T>) => Promise<T>
  /**
   * B-4 card-update sender override (tests / alternate transports). Omitted → the production
   * sender behind the SAME env gate as the B-2 send (`resolveDingTalkInteractiveCardStreamConfig`);
   * with the gate off the terminal update is a silent no-op.
   */
  cardUpdateSender?: DingTalkApprovalCardUpdateSender
}

type ResolvedOperator =
  | { ok: true; userId: string; userName: string }
  | { ok: false; reason: 'unlinked' | 'inactive' | 'ambiguous' | 'integration_unpinned' }

/** There is no session here: in strict mode the callback acts for the organization of the integration it came through, while that is active. */
async function actingForIntegration(query: QueryFn, integrationId: string): Promise<{ actingOrgId?: string }> {
  if (!isMultiOrgStrict()) return {}
  const { rows } = await query(DIRECTORY_OWNER_SQL.integration, [integrationId])
  return await deriveEntryOrg(query, (rows[0] as { org_id?: string | null } | undefined)?.org_id) ?? {}
}

/**
 * DingTalk operator → ACTIVE linked local user, fail-closed. In strict mode that is an active member of the
 * integration's organization, as it is for a session. Same predicate set as the A-chain
 * send lateral (automation-executor recipient mapping), inverted, and pinned to the delivery's
 * integration (DT-R2). One external id resolving to MORE than one local user is refused as
 * ambiguous — identity is never a freshest-wins pick on this surface.
 *
 * OWNER HARD GATE (2026-07-10): the lookup MUST be corp-scoped by the delivery row's
 * integration_id. A NULL-integration delivery previously degraded to a GLOBAL DingTalk-userId
 * lookup — the exact cross-corp identity-collision face the gate forbids (corp X's "user123"
 * unlinked + corp Y's "user123" linked → wrong-person resolution). NULL now refuses outright
 * (`integration_unpinned`); an unpinned delivery's card is dead-on-click rather than
 * cross-corp-guessable.
 */
async function resolveOperatorLocalUser(
  query: QueryFn,
  operatorDingTalkUserId: string,
  integrationId: string,
): Promise<ResolvedOperator> {
  const result = await query(
    `SELECT DISTINCT u.id AS local_user_id,
            COALESCE(u.name, u.id) AS local_user_name,
            u.is_active${isMultiOrgStrict() ? ` AND ${activeMemberInOrgSql('u.id', 'i.org_id')}` : ''} AS local_user_active
       FROM directory_accounts a
       JOIN directory_integrations i
         ON i.id = a.integration_id
        AND i.provider = 'dingtalk'
       JOIN directory_account_links l
         ON l.directory_account_id = a.id
        AND l.link_status = 'linked'
        AND l.local_user_id IS NOT NULL
       JOIN users u ON u.id = l.local_user_id
      WHERE a.provider = 'dingtalk'
        AND a.external_user_id = $1
        AND a.is_active = TRUE
        AND a.integration_id = $2::uuid
        AND NULLIF(BTRIM(a.corp_id), '') IS NOT NULL
        AND NULLIF(BTRIM(a.corp_id), '') = NULLIF(BTRIM(i.corp_id), '')`,
    [operatorDingTalkUserId, integrationId],
  )
  const rows = result.rows as Array<{ local_user_id: string; local_user_name: string | null; local_user_active: boolean }>
  const byUser = new Map<string, { name: string; active: boolean }>()
  for (const row of rows) {
    if (typeof row.local_user_id !== 'string' || !row.local_user_id) continue
    byUser.set(row.local_user_id, {
      name: typeof row.local_user_name === 'string' && row.local_user_name ? row.local_user_name : row.local_user_id,
      active: row.local_user_active === true,
    })
  }
  if (byUser.size === 0) return { ok: false, reason: 'unlinked' }
  if (byUser.size > 1) return { ok: false, reason: 'ambiguous' }
  const [userId, info] = [...byUser.entries()][0]
  if (!info.active) return { ok: false, reason: 'inactive' }
  return { ok: true, userId, userName: info.name }
}

/**
 * Full B-3 execution: parse → ledger-only delivery resolve → fail-closed operator mapping →
 * same-source token threading → A-4 wrapper — then the B-4 terminal card update at outcome
 * production. Returns the typed outcome and emits one values-free completion-evidence record only
 * after the terminal-update attempt has completed; transport callers retain their existing outcome log.
 *
 * The B-4 follow-up is failure-isolated by construction: `applyDingTalkApprovalCardTerminalUpdate`
 * never throws and holds no query/engine access, so the committed action and the returned outcome
 * are identical whether the card update succeeds, fails, or is env-disabled (no-rollback, §B-4).
 */
export async function executeDingTalkApprovalCardCallback(
  deps: DingTalkApprovalCardCallbackDeps,
  payload: unknown,
): Promise<DingTalkApprovalCardCallbackResult> {
  const { result, operatorDisplayName, completionEvidence, integrationId } = await resolveDingTalkApprovalCardCallbackOutcome(deps, payload)
  await applyDingTalkApprovalCardTerminalUpdate(result, { operatorDisplayName, integrationId }, deps.cardUpdateSender)
  if (completionEvidence) {
    // One atomic, values-free record binds the corp-anchor result and terminal callback outcome to
    // the same completed invocation. UAT must consume this record instead of joining independent
    // anchor/handled log lines that could belong to different callbacks.
    logger.info('DingTalk interactive-card callback completed evidence', {
      ...completionEvidence,
      callbackOutcome: result.outcome,
    })
  }
  return result
}

/**
 * Outcome production (the B-3 pipeline), plus the server-side operator display name for B-4's
 * success copy — resolved from LOCAL user data by `resolveOperatorLocalUser`, never from callback
 * payload display text (lock §B-4).
 */
async function resolveDingTalkApprovalCardCallbackOutcome(
  deps: DingTalkApprovalCardCallbackDeps,
  payload: unknown,
): Promise<ResolvedCallbackOutcome> {
  const parsed = parseDingTalkApprovalCardCallback(payload)
  if (parsed.ok === false) {
    return {
      result: parsed.outcome === 'rejected'
        ? { outcome: 'rejected', reason: parsed.reason }
        : { outcome: 'ignored_unsupported_action', outTrackId: parsed.outTrackId },
      operatorDisplayName: null,
      completionEvidence: null,
    }
  }
  const { outTrackId, operatorDingTalkUserId } = parsed.callback

  // LEDGER-ONLY resolution (§2): the delivery row is the sole delivery → instance anchor.
  const delivery = await findDingTalkApprovalCardDeliveryById(deps.query, outTrackId)
  if (!delivery) {
    return { result: { outcome: 'delivery_not_found', outTrackId }, operatorDisplayName: null, completionEvidence: null }
  }

  // Owner hard gate (2026-07-10): operator identity may only resolve inside the delivery's own
  // DingTalk corp. An unpinned delivery (integration_id NULL) refuses OUTRIGHT — never a global
  // userId lookup (cross-corp identity-collision face).
  if (!delivery.integration_id) {
    return {
      result: { outcome: 'operator_unresolved', deliveryId: delivery.id, reason: 'integration_unpinned' },
      operatorDisplayName: null,
      completionEvidence: null,
    }
  }

  // P1-2 corp cross-check: the platform-verified corpId of the clicker (from the callback payload)
  // must equal the corp the delivery's integration belongs to. This closes the userid-collision
  // face left after the send-side gate: even if a corp-A userId collides with a corp-B assignee's
  // userId, a corp-A click carries corpId=corp-A and is refused against a corp-B-pinned delivery.
  // Fail-closed on an ABSENT payload corpId (readCallbackCorpId → '') — never skipped on a missing
  // field — and on a delivery whose integration corp cannot be resolved.
  const anchor = readCallbackCorpAnchor(payload)
  const deliveryCorpId = await resolveIntegrationCorpId(deps.query, delivery.integration_id)

  // UAT §0-a INSTRUMENT — emitted on EVERY callback that reaches the corp gate, refused AND successful.
  // Success must report it too: otherwise a successful click still could not prove WHICH source carried
  // the anchor (header-only ⇒ the header exists on real callback frames; body-only ⇒ it does not, and
  // the gate is really running on the untyped body).
  //
  // VALUES-FREE, hard rule: booleans and the delivery id ONLY. No corpId, no user id, no form values,
  // no raw payload — not here, not in any branch below. The delivery id is already the callback's public
  // outTrackId and is present in every existing outcome, so it introduces nothing new.
  //
  // LEVEL DEPENDENCY (review P3-1) — this is `info`, and `Logger` fixes its level AT CONSTRUCTION from
  // LOG_LEVEL. On a `LOG_LEVEL=warn` box (which scripts/dev-optimized-start.sh sets) winston DROPS this
  // record, and then "the log shows nothing" means BOTH "the frame carries no corp anchor → close the
  // flag" AND "your log level ate it → do nothing" — the very ambiguity §0-a exists to destroy. The UAT
  // runbook therefore requires LOG_LEVEL=info AND a self-check click that proves the probe is live
  // before any silence is interpreted. Pinned by dingtalk-corp-anchor-log-emission.test.ts, which
  // asserts the record reaches the TRANSPORT (a Logger.prototype spy cannot see a suppressed line).
  logger.info('DingTalk interactive-card callback corp anchor', {
    deliveryId: delivery.id,
    headerEventCorpIdPresent: anchor.headerPresent,
    bodyCorpIdPresent: anchor.bodyPresent,
  })

  // Fail-closed on every branch — the REJECTION behaviour is unchanged. Only the reason is finer, so
  // §0-a can tell "no anchor exists on a real frame" (⇒ dead-on-arrival, close the flag) apart from a
  // genuine cross-corp click (⇒ the attack) and from a misconfigured integration.
  //
  // ORDER MATTERS: `conflict` is checked BEFORE `absent`. A conflicting pair resolves to value '', so
  // testing emptiness first would report a DISAGREEMENT as an ABSENCE — the opposite diagnosis, and the
  // one that would wrongly tell an operator to close the flag.
  const corpRefusal: 'corp_anchor_conflict' | 'corp_anchor_absent' | 'delivery_corp_unresolved' | 'corp_mismatch' | null =
    anchor.conflict ? 'corp_anchor_conflict'
      : !anchor.value ? 'corp_anchor_absent'
        : !deliveryCorpId ? 'delivery_corp_unresolved'
          : anchor.value !== deliveryCorpId ? 'corp_mismatch'
            : null

  const completionEvidence: CallbackCompletionEvidence = {
    deliveryId: delivery.id,
    headerEventCorpIdPresent: anchor.headerPresent,
    bodyCorpIdPresent: anchor.bodyPresent,
    corpGateResult: corpRefusal ?? 'matched',
  }

  if (corpRefusal) {
    return {
      result: { outcome: 'operator_unresolved', deliveryId: delivery.id, reason: corpRefusal },
      operatorDisplayName: null,
      completionEvidence,
      integrationId: delivery.integration_id,
    }
  }

  const operator = await resolveOperatorLocalUser(deps.query, operatorDingTalkUserId, delivery.integration_id)
  if (operator.ok === false) {
    return {
      result: { outcome: 'operator_unresolved', deliveryId: delivery.id, reason: operator.reason },
      operatorDisplayName: null,
      completionEvidence,
      integrationId: delivery.integration_id,
    }
  }

  // Same-source signing (see module doc): resolve the secret exactly as the sender did — pinned
  // integration (env override wins inside the resolver). The legacy NULL-row resolver is
  // unreachable here by the owner gate above (P2 landing discipline: do NOT re-add it).
  const linkSecret = await resolveApprovalCardLinkSecretForIntegration(delivery.integration_id, deps.query)
  if (!linkSecret) {
    return {
      result: { outcome: 'link_secret_unavailable', deliveryId: delivery.id },
      operatorDisplayName: operator.userName,
      completionEvidence,
      integrationId: delivery.integration_id,
    }
  }
  const token = createHmac('sha256', linkSecret).update(delivery.id).digest('hex').slice(0, 32)

  const connectionId = delivery.integration_id
  const dispatch = async (query: QueryFn) => executeApprovalActionFromCardDelivery(
    { query, approvals: deps.approvals },
    {
      deliveryId: delivery.id,
      token,
      decision: 'approve',
      actor: {
        userId: operator.userId,
        ...await actingForIntegration(query, connectionId),
        userName: operator.userName,
        // Card callbacks never carry role elevation: the engine's assignee gate decides, and an
        // operator who is not the assignee is rejected there (zero bypass, lock §2).
        roles: [],
        ip: null,
        userAgent: null,
      },
    },
  )

  const disposition = await checkCardConnectionBeforeDispatch(deps.query, connectionId, false)
  // On an installed schema, hold the exact connection through the engine's decision and commit.
  let outcome: Awaited<ReturnType<typeof dispatch>> | null = null
  if (disposition === 'uninstalled') {
    outcome = await dispatch(deps.query)
  } else if (disposition === 'ordinary' && deps.transaction) {
    outcome = await deps.transaction(async ({ query }) => {
      if (await checkCardConnectionBeforeDispatch(query, connectionId, true) !== 'ordinary') return null
      return dispatch(query)
    })
  }
  if (!outcome) {
    return {
      result: { outcome: 'operator_unresolved', deliveryId: delivery.id, reason: 'source_unavailable' },
      operatorDisplayName: null,
      completionEvidence,
    }
  }

  const operatorDisplayName = operator.userName
  switch (outcome.status) {
    case 'ok':
      return {
        result: { outcome: 'executed', deliveryId: delivery.id, summary: outcome.summary },
        operatorDisplayName,
        completionEvidence,
        integrationId: delivery.integration_id,
      }
    case 'stale':
      return {
        result: { outcome: 'stale', deliveryId: delivery.id, summary: outcome.summary },
        operatorDisplayName,
        completionEvidence,
        integrationId: delivery.integration_id,
      }
    case 'engine_rejected':
      // Values-free: the engine's human-readable message may carry titles/names — only the stable
      // code and HTTP class cross this boundary. B-4 maps codes to reason-coded card copy.
      return {
        result: {
          outcome: 'engine_rejected',
          deliveryId: delivery.id,
          code: outcome.code,
          httpStatus: outcome.httpStatus,
          summary: outcome.summary,
        },
        operatorDisplayName,
        completionEvidence,
        integrationId: delivery.integration_id,
      }
    case 'not_found':
    default:
      return {
        result: { outcome: 'wrapper_not_found', deliveryId: delivery.id },
        operatorDisplayName,
        completionEvidence,
        integrationId: delivery.integration_id,
      }
  }
}
