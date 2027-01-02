import { randomBytes } from 'node:crypto'
import { CompiledQuery, sql, type Kysely } from 'kysely'
import { Logger } from '../core/logger'
import type { Database } from '../db/types'
import { nowTimestamp } from '../db/type-helpers'
import { membershipAtHomeSql } from '../org/org-membership-at-home'
import { isMultiOrgStrict } from '../org/multi-org-mode'
import { isSheetInsideFence } from '../org/object-org'
import type { ListPage } from '../util/response'
import {
  buildDingTalkMarkdown,
  buildSignedDingTalkWebhookUrl,
  normalizeDingTalkRobotSecret,
  normalizeDingTalkRobotWebhookUrl,
  validateDingTalkRobotResponse,
} from '../integrations/dingtalk/robot'
import { maskDingTalkWebhookUrl } from '../integrations/dingtalk/runtime-policy'
import {
  decryptDingTalkDestinationSecret,
  decryptDingTalkDestinationWebhookUrl,
  encryptDingTalkDestinationValue,
} from './dingtalk-group-destinations'
import type {
  DingTalkGroupDelivery,
  DingTalkGroupDestination,
  DingTalkGroupDestinationCreateInput,
  DingTalkGroupDestinationUpdateInput,
  DingTalkGroupTestSendInput,
} from './dingtalk-group-destinations'
import { namedOrgId } from '../org/org-membership-at-home'

const logger = new Logger('DingTalkGroupDestinationService')
const DINGTALK_REQUEST_TIMEOUT_MS = 5_000

type DingTalkGroupDestinationRow = {
  id: string
  name: string
  webhook_url: string
  secret: string | null
  enabled: boolean
  sheet_id: string | null
  org_id: string | null
  created_by: string
  created_at: string | Date
  updated_at?: string | Date | null
  last_tested_at?: string | Date | null
  last_test_status?: string | null
  last_test_error?: string | null
}

function generateId(): string {
  return randomBytes(16).toString('hex')
}

function rowToDestination(row: DingTalkGroupDestinationRow): DingTalkGroupDestination {
  const scope = row.org_id ? 'org' : row.sheet_id ? 'sheet' : 'private'
  // DT-HARDEN-03 P3: decrypt failures (wrong-key backfill, key rotation, corruption)
  // must not throw here — this runs inside Array.map for list/get, and the routes that
  // call it (GET /dingtalk-groups, GET /dingtalk-groups/:id/deliveries) have no
  // try/catch, so an uncaught throw on ANY row hangs the whole response with none of
  // the OTHER (readable) rows ever reaching the client. Flag the row instead; never
  // fall back to the raw stored value (it would leak the `enc:` ciphertext blob as a
  // "webhook URL" through the masking layer, which passes non-URLs through verbatim).
  let webhookUrl: string
  let secret: string | undefined
  let credentialUnreadable = false
  try {
    webhookUrl = decryptDingTalkDestinationWebhookUrl(row.webhook_url)
    secret = decryptDingTalkDestinationSecret(row.secret)
  } catch (error) {
    credentialUnreadable = true
    webhookUrl = ''
    secret = undefined
    logger.error(
      `DingTalk group destination ${row.id} has unreadable credentials (decrypt failed): ` +
      `${error instanceof Error ? error.message : String(error)}`,
    )
  }
  return {
    id: row.id,
    name: row.name,
    // DT-HARDEN-03: stored encrypted; the domain object always carries plaintext so
    // masking, signing and validation downstream keep working unchanged.
    webhookUrl,
    secret,
    ...(credentialUnreadable ? { credentialUnreadable: true as const } : {}),
    enabled: row.enabled,
    scope,
    sheetId: row.sheet_id ?? undefined,
    orgId: row.org_id ?? undefined,
    createdBy: row.created_by,
    createdAt: row.created_at instanceof Date ? row.created_at.toISOString() : row.created_at,
    updatedAt: row.updated_at ? (row.updated_at instanceof Date ? row.updated_at.toISOString() : row.updated_at) : undefined,
    lastTestedAt: row.last_tested_at ? (row.last_tested_at instanceof Date ? row.last_tested_at.toISOString() : row.last_tested_at) : undefined,
    lastTestStatus: row.last_test_status === 'success' || row.last_test_status === 'failed'
      ? row.last_test_status
      : undefined,
    lastTestError: row.last_test_error ?? undefined,
  }
}

function rowToDelivery(row: {
  id: string
  destination_id: string
  source_type: string
  subject: string
  content: string
  success: boolean
  http_status: number | null
  response_body: string | null
  error_message: string | null
  automation_rule_id: string | null
  record_id: string | null
  initiated_by: string | null
  created_at: string | Date
  delivered_at?: string | Date | null
}): DingTalkGroupDelivery {
  return {
    id: row.id,
    destinationId: row.destination_id,
    sourceType: row.source_type === 'manual_test' ? 'manual_test' : 'automation',
    subject: row.subject,
    content: row.content,
    success: row.success,
    httpStatus: row.http_status ?? undefined,
    responseBody: row.response_body ?? undefined,
    errorMessage: row.error_message ?? undefined,
    automationRuleId: row.automation_rule_id ?? undefined,
    recordId: row.record_id ?? undefined,
    initiatedBy: row.initiated_by ?? undefined,
    createdAt: row.created_at instanceof Date ? row.created_at.toISOString() : row.created_at,
    deliveredAt: row.delivered_at ? (row.delivered_at instanceof Date ? row.delivered_at.toISOString() : row.delivered_at) : undefined,
  }
}

// The body read is bounded by the same signal as the request: an aborted read resolves null, i.e.
// the existing unreadable-body path, even when an injected fetch does not tie the body to `signal`.
async function readJsonSafely(response: Response, signal: AbortSignal): Promise<unknown> {
  if (signal.aborted) return null
  let onAbort: (() => void) | undefined
  try {
    const body = response.json()
    body.catch(() => undefined)
    const aborted = new Promise<null>((resolve) => {
      onAbort = () => resolve(null)
      signal.addEventListener('abort', onAbort, { once: true })
    })
    return await Promise.race([body, aborted])
  } catch {
    return null
  } finally {
    if (onAbort) signal.removeEventListener('abort', onAbort)
  }
}

export class DingTalkGroupDestinationService {
  private db: Kysely<Database>
  private fetchFn: typeof fetch

  constructor(db: Kysely<Database>, fetchFn?: typeof fetch) {
    this.db = db
    this.fetchFn = fetchFn ?? globalThis.fetch
  }

  async createDestination(
    userId: string, input: DingTalkGroupDestinationCreateInput, sessionOrgId?: string,
  ): Promise<DingTalkGroupDestination> {
    const name = input.name?.trim()
    const webhookUrl = normalizeDingTalkRobotWebhookUrl(input.webhookUrl)
    const secret = normalizeDingTalkRobotSecret(input.secret)
    const sheetId = typeof input.sheetId === 'string' && input.sheetId.trim() ? input.sheetId.trim() : null
    const orgId = namedOrgId(input.orgId) ?? null
    const scope = input.scope ?? (orgId ? 'org' : sheetId ? 'sheet' : 'private')
    if (!name) throw new Error('Destination name is required')
    if (sheetId && orgId) throw new Error('DingTalk group destination cannot be both sheet and organization scoped')
    if (scope === 'sheet' && !sheetId) throw new Error('sheetId is required for sheet-scoped DingTalk group destinations')
    if (scope === 'org' && !orgId) throw new Error('orgId is required for organization DingTalk group destinations')
    if (scope === 'private' && (sheetId || orgId)) throw new Error('private DingTalk group destinations cannot include sheetId or orgId')

    if (isMultiOrgStrict()) {
      if (!sessionOrgId || (orgId && orgId !== sessionOrgId)) throw new Error('Destination not found')
      if (sheetId && !await isSheetInsideFence(
        (text, params) => this.db.executeQuery(CompiledQuery.raw(text, params ?? [])),
        sheetId,
        { authenticatedTenantId: sessionOrgId },
      )) throw new Error('Destination not found')
    }

    const id = generateId()
    const enabled = input.enabled ?? true
    const now = new Date().toISOString()

    await this.db.insertInto('dingtalk_group_destinations').values({
      id,
      name,
      // DT-HARDEN-03: validated as plaintext above, persisted encrypted.
      webhook_url: encryptDingTalkDestinationValue(webhookUrl),
      secret: secret ? encryptDingTalkDestinationValue(secret) : null,
      enabled,
      sheet_id: sheetId,
      org_id: orgId,
      owner_org_id: isMultiOrgStrict() ? sessionOrgId : undefined,
      created_by: userId,
      created_at: now,
    }).execute()

    logger.info(`Created DingTalk group destination ${id} for ${userId}`)
    return {
      id,
      name,
      webhookUrl,
      secret,
      enabled,
      scope,
      ...(sheetId ? { sheetId } : {}),
      ...(orgId ? { orgId } : {}),
      createdBy: userId,
      createdAt: now,
    }
  }

  private destinations(actingOrgId?: string) {
    if (!isMultiOrgStrict()) return this.db.selectFrom('dingtalk_group_destinations')
    return this.ownedDestinations().where('owner_org_id', '=', actingOrgId || null)
  }

  /** Strict mode: the destinations that belong to an active organization with all they name, whichever it is. */
  private ownedDestinations() {
    return this.db.selectFrom('dingtalk_group_destinations').where(sql<boolean>`
      EXISTS (SELECT 1 FROM orgs o WHERE o.org_id = dingtalk_group_destinations.owner_org_id AND o.status = 'active')
      AND (org_id IS NULL OR org_id = owner_org_id)
      AND (sheet_id IS NULL OR EXISTS (
        SELECT 1 FROM meta_sheets s JOIN meta_bases b ON b.id = s.base_id
        WHERE s.id = dingtalk_group_destinations.sheet_id AND b.org_id = dingtalk_group_destinations.owner_org_id
      ))`)
  }

  private destinationKey(id: string, actingOrgId?: string) {
    return isMultiOrgStrict() ? this.destinations(actingOrgId).select('id').where('id', '=', id) : id
  }

  /** In strict mode one page, and one more row than it holds where there are more. */
  async listDestinations(
    userId: string, sheetId?: string, orgId?: string, sessionOrgId?: string, page: ListPage = { limit: 200, offset: 0 },
  ): Promise<DingTalkGroupDestination[]> {
    const normalizedSheetId = typeof sheetId === 'string' && sheetId.trim() ? sheetId.trim() : ''
    const normalizedOrgId = namedOrgId(orgId) ?? ''
    let builder = this.destinations(sessionOrgId).selectAll()
    if (normalizedOrgId) {
      builder = builder.where((eb) =>
        eb.or([
          eb('org_id', '=', normalizedOrgId),
          eb.and([
            eb('sheet_id', 'is', null),
            eb('org_id', 'is', null),
            eb('created_by', '=', userId),
          ]),
        ]),
      )
    } else if (normalizedSheetId) {
      builder = builder.where((eb) =>
        eb.or([
          eb('sheet_id', '=', normalizedSheetId),
          // W4-PRE-1c item C (owner 裁决③, #4522 rev3 review, 2026-07-22 — the only
          // GitHub-persisted text is issuecomment-5042388830's acknowledgment: "两处 EXISTS
          // 统一为 user_orgs.is_active && users.is_active"): same finding shape as
          // `attendance-admin.ts`'s `canReadAttendanceDirectoryReadiness` and `api-tokens.ts`'s
          // `requireOrgMemberAccess` (both already fixed in #4526) — a deactivated PLATFORM
          // account (`users.is_active=false`) must not keep surfacing org-scoped destinations
          // through a `user_orgs` row that is still `is_active=true`. This is the byte-identical
          // twin of the `else` branch's EXISTS below; real-behavioral coverage for THIS branch
          // specifically lives in `attendance-w4pre1c-departure-permission-negative.db.test.ts`
          // case ⑤ leg 3 (the original PR shipped only leg 2, which never calls `listDestinations`
          // with a `sheetId` argument and so never reached this branch — review finding).
          eb.exists(
            eb.selectFrom('user_orgs')
              .innerJoin('users', 'users.id', 'user_orgs.user_id')
              .select('user_orgs.user_id')
              .whereRef('user_orgs.org_id', '=', 'dingtalk_group_destinations.org_id')
              .where('user_orgs.user_id', '=', userId)
              .where('user_orgs.is_active', '=', true)
              .where('users.is_active', '=', true)
              .where(sql<boolean>`${sql.raw(membershipAtHomeSql('user_orgs.user_id', 'user_orgs.org_id'))}`),
          ),
          eb.and([
            eb('sheet_id', 'is', null),
            eb('org_id', 'is', null),
            eb('created_by', '=', userId),
          ]),
        ]),
      )
    } else {
      builder = builder.where((eb) =>
        eb.or([
          // W4-PRE-1c item C (owner 裁决③, #4522 rev3 review, 2026-07-22 — the only
          // GitHub-persisted text is issuecomment-5042388830's acknowledgment: "两处 EXISTS
          // 统一为 user_orgs.is_active && users.is_active"): same finding shape as
          // `attendance-admin.ts`'s `canReadAttendanceDirectoryReadiness` and `api-tokens.ts`'s
          // `requireOrgMemberAccess` (both already fixed in #4526) — a deactivated PLATFORM
          // account (`users.is_active=false`) must not keep surfacing org-scoped destinations
          // through a `user_orgs` row that is still `is_active=true`.
          eb.exists(
            eb.selectFrom('user_orgs')
              .innerJoin('users', 'users.id', 'user_orgs.user_id')
              .select('user_orgs.user_id')
              .whereRef('user_orgs.org_id', '=', 'dingtalk_group_destinations.org_id')
              .where('user_orgs.user_id', '=', userId)
              .where('user_orgs.is_active', '=', true)
              .where('users.is_active', '=', true)
              .where(sql<boolean>`${sql.raw(membershipAtHomeSql('user_orgs.user_id', 'user_orgs.org_id'))}`),
          ),
          eb.and([
            eb('sheet_id', 'is', null),
            eb('org_id', 'is', null),
            eb('created_by', '=', userId),
          ]),
        ]),
      )
    }
    const listed = builder.orderBy('created_at', 'desc')
    const rows = await (isMultiOrgStrict() ? listed.orderBy('id').limit(page.limit + 1).offset(page.offset) : listed).execute()
    return rows.map((row) => rowToDestination(row as Parameters<typeof rowToDestination>[0]))
  }

  async getDestinationById(id: string, sessionOrgId?: string): Promise<DingTalkGroupDestination | undefined> {
    const row = await this.destinations(sessionOrgId)
      .selectAll()
      .where('id', '=', id)
      .executeTakeFirst()
    if (!row) return undefined
    return rowToDestination(row as Parameters<typeof rowToDestination>[0])
  }

  async listDeliveries(id: string, limit = 50, sessionOrgId?: string): Promise<DingTalkGroupDelivery[]> {
    const rows = await this.db.selectFrom('dingtalk_group_deliveries')
      .selectAll()
      .where('destination_id', '=', this.destinationKey(id, sessionOrgId))
      .orderBy('created_at', 'desc')
      .limit(limit)
      .execute()
    return rows.map((row) => rowToDelivery(row as Parameters<typeof rowToDelivery>[0]))
  }

  private async loadAuthorizedDestination(
    id: string,
    userId: string,
    sheetId?: string,
    orgId?: string,
    sessionOrgId?: string,
  ): Promise<DingTalkGroupDestinationRow> {
    const row = await this.destinations(sessionOrgId)
      .selectAll()
      .where('id', '=', id)
      .executeTakeFirst()
    if (!row) throw new Error('Destination not found')
    if (row.sheet_id !== null) {
      if (!sheetId || row.sheet_id !== sheetId) throw new Error('Not authorized')
      return row
    }
    if (row.org_id !== null) {
      if (!orgId || row.org_id !== orgId) throw new Error('Not authorized')
      return row
    }
    if (row.created_by !== userId) throw new Error('Not authorized')
    return row
  }

  async updateDestination(
    id: string,
    userId: string,
    input: DingTalkGroupDestinationUpdateInput,
    sheetId?: string,
    orgId?: string,
    sessionOrgId?: string,
  ): Promise<DingTalkGroupDestination> {
    await this.loadAuthorizedDestination(id, userId, sheetId, orgId, sessionOrgId)

    const updates: Record<string, unknown> = { updated_at: nowTimestamp() }
    if (input.name !== undefined) {
      const name = input.name.trim()
      if (!name) throw new Error('Destination name is required')
      updates.name = name
    }
    if (input.webhookUrl !== undefined) {
      // DT-HARDEN-03: validate the plaintext, persist encrypted.
      updates.webhook_url = encryptDingTalkDestinationValue(normalizeDingTalkRobotWebhookUrl(input.webhookUrl))
    }
    if (input.secret !== undefined) {
      const nextSecret = normalizeDingTalkRobotSecret(input.secret)
      updates.secret = nextSecret ? encryptDingTalkDestinationValue(nextSecret) : null
    }
    if (input.enabled !== undefined) updates.enabled = input.enabled

    await this.db.updateTable('dingtalk_group_destinations')
      .set(updates as never)
      .where('id', '=', this.destinationKey(id, sessionOrgId))
      .execute()

    const updated = await this.destinations(sessionOrgId)
      .selectAll()
      .where('id', '=', id)
      .executeTakeFirstOrThrow()
    return rowToDestination(updated as Parameters<typeof rowToDestination>[0])
  }

  async deleteDestination(id: string, userId: string, sheetId?: string, orgId?: string, sessionOrgId?: string): Promise<void> {
    await this.loadAuthorizedDestination(id, userId, sheetId, orgId, sessionOrgId)
    await this.db.deleteFrom('dingtalk_group_destinations')
      .where('id', '=', this.destinationKey(id, sessionOrgId))
      .execute()
  }

  /**
   * The ONE webhook POST in this service.
   *
   * Both public send surfaces — the operator's manual `testSend` and the server-originated
   * `sendToDestination` — funnel through here, so the DT-HARDEN-03 decrypt-at-rest step, the 5s
   * AbortController timeout, `validateDingTalkRobotResponse` and the delivery-ledger bookkeeping
   * exist EXACTLY ONCE. A second copy of this body is how one path quietly loses the timeout, or
   * the response validation, or stops recording history, while the other keeps them — which is the
   * whole reason it lives here instead of being pasted per caller.
   *
   * What it deliberately does NOT own: authorization (the caller decides whether it is loading on
   * behalf of a user or of the server) and the `last_test_*` columns (those describe a MANUAL TEST
   * and belong to `testSend` alone — a server-originated notification must never overwrite the
   * operator's last-test verdict). It throws `new Error(message)` on any failure, after the failed
   * delivery row has already been recorded, so a caller's own catch can add its bookkeeping without
   * having to re-derive what went wrong.
   */
  private async dispatchToDestinationRow(
    row: DingTalkGroupDestinationRow,
    params: {
      subject: string
      content: string
      sourceType: 'manual_test' | 'automation'
      initiatedBy?: string | null
    },
  ): Promise<void> {
    const { subject, content, sourceType } = params
    const initiatedBy = params.initiatedBy ?? null
    const id = row.id
    const payload = buildDingTalkMarkdown(subject, content)
    let deliveryRecorded = false
    let responseStatus: number | null = null
    let responseBody: string | null = null

    try {
      // DT-HARDEN-03: decrypt at rest → plaintext before validation/signing.
      const signedUrl = buildSignedDingTalkWebhookUrl(
        normalizeDingTalkRobotWebhookUrl(decryptDingTalkDestinationWebhookUrl(row.webhook_url)),
        normalizeDingTalkRobotSecret(decryptDingTalkDestinationSecret(row.secret)),
      )
      const controller = new AbortController()
      const timeout = setTimeout(() => controller.abort(), DINGTALK_REQUEST_TIMEOUT_MS)
      let response: Response
      let parsed: unknown
      // The timeout stays armed through the body read. A body that never completes is treated like
      // any other unreadable body (failed delivery, not re-sent): headers already came back, so the
      // message may have been delivered.
      try {
        response = await this.fetchFn(signedUrl, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'User-Agent': 'MetaSheet-DingTalk-Destination-Test/1.0',
          },
          body: JSON.stringify(payload),
          signal: controller.signal,
        })
        parsed = await readJsonSafely(response, controller.signal)
      } finally {
        clearTimeout(timeout)
      }

      responseStatus = response.status
      responseBody = parsed ? JSON.stringify(parsed) : response.statusText || null
      if (!response.ok) {
        deliveryRecorded = true
        await this.recordDeliverySafely({
          destinationId: id,
          sourceType,
          subject,
          content,
          initiatedBy,
          success: false,
          httpStatus: response.status,
          responseBody,
          errorMessage: `HTTP ${response.status}: ${response.statusText}`,
        })
        throw new Error(`HTTP ${response.status}: ${response.statusText}`)
      }
      try {
        validateDingTalkRobotResponse(parsed)
      } catch (error) {
        deliveryRecorded = true
        await this.recordDeliverySafely({
          destinationId: id,
          sourceType,
          subject,
          content,
          initiatedBy,
          success: false,
          httpStatus: response.status,
          responseBody,
          errorMessage: error instanceof Error ? error.message : 'DingTalk robot response validation failed',
        })
        throw error
      }
      deliveryRecorded = true
      await this.recordDeliverySafely({
        destinationId: id,
        sourceType,
        subject,
        content,
        initiatedBy,
        success: true,
        httpStatus: response.status,
        responseBody,
      })
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Unknown error'
      if (!deliveryRecorded) {
        await this.recordDeliverySafely({
          destinationId: id,
          sourceType,
          subject,
          content,
          initiatedBy,
          success: false,
          httpStatus: responseStatus,
          responseBody,
          errorMessage: message,
        })
      }
      throw new Error(message)
    }
  }

  async testSend(
    id: string,
    userId: string,
    input: DingTalkGroupTestSendInput,
    sheetId?: string,
    orgId?: string,
    sessionOrgId?: string,
  ): Promise<{ ok: true }> {
    const row = await this.loadAuthorizedDestination(id, userId, sheetId, orgId, sessionOrgId)

    const subject = input.subject?.trim() || 'MetaSheet DingTalk group test'
    const content = input.content?.trim() || 'This is a standard DingTalk group destination test message.'

    try {
      await this.dispatchToDestinationRow(row, {
        subject,
        content,
        sourceType: 'manual_test',
        initiatedBy: userId,
      })

      await this.db.updateTable('dingtalk_group_destinations')
        .set({
          updated_at: nowTimestamp(),
          last_tested_at: nowTimestamp(),
          last_test_status: 'success',
          last_test_error: null,
        })
        .where('id', '=', this.destinationKey(id, sessionOrgId))
        .execute()

      logger.info(
        `DingTalk group destination test sent to ${maskDingTalkWebhookUrl(decryptDingTalkDestinationWebhookUrl(row.webhook_url))}`,
      )
      return { ok: true }
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Unknown error'
      // `last_test_*` is the MANUAL-TEST verdict and is written here only. `dispatchToDestinationRow`
      // has already recorded the failed delivery row by the time this runs.
      await this.db.updateTable('dingtalk_group_destinations')
        .set({
          updated_at: nowTimestamp(),
          last_tested_at: nowTimestamp(),
          last_test_status: 'failed',
          last_test_error: message,
        })
        .where('id', '=', this.destinationKey(id, sessionOrgId))
        .execute()
      throw new Error(message)
    }
  }

  /**
   * 通知下一步 / server-originated send: deliver ONE message to ONE destination on behalf of the
   * SERVER, not an end user.
   *
   * Why there is no authorization argument here: `loadAuthorizedDestination` answers "may THIS user
   * reach this private/sheet/org-scoped destination", and a host-side notifier has no such user —
   * the caller is core itself, acting on a deploy-time configured destination id that an operator
   * put in a config file. Passing a fabricated userId through the per-user check would be a lie, so
   * this path skips it deliberately and instead keeps the three guards that still mean something
   * without a user:
   *   - a MISSING destination throws (a config typo must be loud, never a silent success),
   *   - a DISABLED destination throws (`enabled=false` is an operator saying "stop sending here";
   *     the server has no standing to override that, and unlike `testSend` — where a human is
   *     deliberately poking a destination they can see — nobody is watching this send), and
   *   - a destination that is NOT ORGANIZATION-SCOPED throws. That third one is the STRUCTURAL
   *     SUBSTITUTE for the user check this path cannot make, and it exists because dropping the
   *     user check without replacing it left a real hole:
   *
   *       POST /api/multitable/dingtalk-groups requires org-admin ONLY when `scope === 'org'`, and
   *       PATCH /:id passes an orgId (and therefore reaches `requireOrgAdminAccess`) only when the
   *       request carries one. So ANY authenticated user can create a PRIVATE-scope row —
   *       `org_id: null`, `created_by: themselves` — and later rewrite its `webhookUrl`, `secret`
   *       or `enabled` through `loadAuthorizedDestination`'s `created_by === userId` branch, with
   *       no admin anywhere in the loop. If an operator ever pastes such a row's id into the
   *       `stockPreparationHandoff` config, that ordinary user owns the terminal 仓库/采购 fan-out:
   *       they can silently repoint it at a DingTalk group of their choosing, or disable it, and
   *       the only visible symptom is that the right people stop being told.
   *
   *     An ORG-scoped row (`org_id !== null`) is the one shape whose CREATE and UPDATE are both
   *     admin-gated: create goes through `requireOrgAdminAccess` because `scope === 'org'`, and
   *     `loadAuthorizedDestination` refuses an org row unless a matching `orgId` was supplied —
   *     which the PATCH route only does after the same admin check. So "the row lives in the
   *     admin-only scope" is a property this method can verify from the row alone, with no user in
   *     hand, and it is what keeps a server-originated send on an admin-managed destination.
   *
   *     Note the asymmetry with `testSend`, and that it is correct: a human test-sending to their
   *     own private group is that human choosing to poke their own webhook. A SERVER send to a
   *     private group is core lending its authority to whoever happens to own the row.
   *
   * The ledger row is `source_type: 'automation'` (the only non-manual value `recordDelivery`
   * accepts), so a server notification is never mistaken for someone's manual test — and, by
   * construction, never touches `last_tested_at` / `last_test_status` / `last_test_error`.
   */
  async sendToDestination(
    id: string,
    input: { subject?: string; content?: string; initiatedBy?: string | null; tenantId?: string },
  ): Promise<{ ok: true }> {
    const row = await this.destinations(input.tenantId)
      .selectAll()
      .where('id', '=', id)
      .executeTakeFirst()
    if (!row) throw new Error('Destination not found')
    if (!row.enabled) throw new Error('Destination is disabled')
    // See the doc comment: private (`org_id`/`sheet_id` both null) and sheet-scoped rows are
    // writable by non-admins, so a server-originated send must not ride one. Loud, never silent —
    // a config pointing at the wrong scope has to be fixed, not worked around.
    if (row.org_id === null) {
      throw new Error(
        'Destination is not organization-scoped; server-originated sends ride only admin-managed destinations',
      )
    }

    const subject = input.subject?.trim() || 'MetaSheet notification'
    const content = input.content?.trim() || subject

    await this.dispatchToDestinationRow(row, {
      subject,
      content,
      sourceType: 'automation',
      initiatedBy: input.initiatedBy ?? null,
    })

    logger.info(
      `DingTalk group destination notification sent to ${maskDingTalkWebhookUrl(decryptDingTalkDestinationWebhookUrl(row.webhook_url))}`,
    )
    return { ok: true }
  }

  /** Strict mode: of these destinations, the ones `sendToDestination` sends to now, each with its organization. One statement. */
  async organizationsServedBy(ids: readonly string[]): Promise<Map<string, string>> {
    if (ids.length === 0) return new Map()
    const rows = await this.ownedDestinations()
      .select(['id', 'owner_org_id'])
      .where('id', 'in', [...ids])
      .where('enabled', '=', true)
      .where('org_id', 'is not', null)
      .execute()
    return new Map(rows.map((row) => [row.id, row.owner_org_id!]))
  }

  private async recordDelivery(input: {
    destinationId: string
    sourceType: 'manual_test' | 'automation'
    subject: string
    content: string
    initiatedBy?: string | null
    automationRuleId?: string | null
    recordId?: string | null
    success: boolean
    httpStatus?: number | null
    responseBody?: string | null
    errorMessage?: string | null
  }): Promise<void> {
    await this.db.insertInto('dingtalk_group_deliveries').values({
      id: generateId(),
      destination_id: input.destinationId,
      source_type: input.sourceType,
      subject: input.subject,
      content: input.content,
      success: input.success,
      http_status: input.httpStatus ?? null,
      response_body: input.responseBody ?? null,
      error_message: input.errorMessage ?? null,
      automation_rule_id: input.automationRuleId ?? null,
      record_id: input.recordId ?? null,
      initiated_by: input.initiatedBy ?? null,
      delivered_at: input.success ? sql<string>`CURRENT_TIMESTAMP` : null,
    }).execute()
  }

  private async recordDeliverySafely(input: Parameters<DingTalkGroupDestinationService['recordDelivery']>[0]): Promise<void> {
    try {
      await this.recordDelivery(input)
    } catch (error) {
      logger.warn('Failed to persist DingTalk group delivery history', {
        error: error instanceof Error ? error.message : String(error),
        destinationId: input.destinationId,
        sourceType: input.sourceType,
      })
    }
  }
}
