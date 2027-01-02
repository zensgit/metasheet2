/**
 * T3 — promote pending_activation → activated (design lock Rev 4.2 §2.3 / §6).
 *
 * Single durable transaction: status + is_active + optional password + optional
 * memberships. Rejects inactive directory sources for SSO-shaped activates.
 *
 * Load-bearing mutation notes (source-link hardening):
 * - Explicit `directoryAccountId` must JOIN a real link row with
 *   `link_status = 'linked'` AND `local_user_id` exactly the pending user.
 *   LEFT JOIN + "only reject truthy mismatched local_user_id" is forbidden:
 *   missing link / unlinked / null local_user_id must fail closed.
 * - Implicit source branch requires `link_status = 'linked'` exactly
 *   (never `COALESCE(NULL, 'linked')`).
 * - SOURCE_MISSING vs LINK_MISMATCH stay precise: missing/unlinked → MISSING;
 *   linked-to-another-user → MISMATCH.
 * - mode=sso additionally requires authoritative DingTalk provider on both
 *   account and integration plus corp_id consistency between those rows.
 *   Request body corp/provider hints are never consulted.
 */

import { HOME_ORG_ELSEWHERE_MESSAGE, isHomeOrgElsewhere, isHomeOrgRefusal } from '../org/home-org'
import { endInvitesAwayFromHome } from './invite-ledger'
import { isMultiOrgStrict } from '../org/multi-org-mode'
import { keepOwnAccounts } from '../org/grant-target'
import { AccountLinkRefusedError, accountsGivenNewSignIn } from './account-link-refusal'
import * as bcrypt from 'bcryptjs'
import { transaction } from './user-access-transaction'
import { translateRecoveryConflict } from '../db/recovery-conflict'
import { getBcryptSaltRounds } from '../security/auth-runtime-config'
import {
  declareUsersForAccessGraphWrite,
  lockUsersForAccessGraphWrite,
  supersedeDeprovisionEvidenceForAccessGraphWrite,
} from '../directory/access-graph-mutex'
import { USER_ACCESS_WRITE_DEADLINE_MS } from './user-access-lock'
import { claimLoginAlias } from './login-alias-service'
import { buildUnusablePasswordHash } from './user-activation'
import {
  buildDirectoryAccountLinkedIdentityOpenIdSql,
  canDirectoryAccountEnableDingTalkGrant,
  type DirectoryAccountGrantOpenIdSource,
} from '../directory/dingtalk-grant-open-id'
import { isDirectoryAdmitting } from '../directory/org-directory-sources'
import {
  closedDingTalkOrigin,
  closedPasswordOrigin,
  connectionAdmitsLegacyGrant,
  type ClosedExternalOrigin,
  type QueryClient,
} from './strict-credential-chain'

import {
  checkOrdinaryDingTalkSource,
  checkEmptyDingTalkScope,
  refuseDingTalkSource,
  type DingTalkLoginSource,
} from './dingtalk-login-source'
import { isMultiOrgEnabled } from '../org/multi-org-mode'
import { activationOrgId, storedOrgId } from '../org/org-membership-at-home'

export type ActivateMode = 'temp_password' | 'sso' | 'admin_no_password'

export const ACTIVATE_MODES: readonly ActivateMode[] = [
  'temp_password',
  'sso',
  'admin_no_password',
] as const

export function isActivateMode(value: unknown): value is ActivateMode {
  return value === 'temp_password' || value === 'sso' || value === 'admin_no_password'
}

export type ActivateUserInput = {
  userId: string
  mode: ActivateMode
  adminUserId?: string
  /**
   * Strict mode: the organization the administrator acts in. Somebody it does not look after is not found, and only its
   * own directory accounts are a source.
   */
  actingOrgId?: string
  /** When mode=temp_password; generated if omitted. */
  temporaryPassword?: string
  orgId?: string | null
  enableDingTalkGrant?: boolean
  /** SSO: directory account that must be active + linked to this user. */
  directoryAccountId?: string | null
  /** OAuth SSO: provider identity that the locked directory source must still match. */
  loginSource?: DingTalkLoginSource
  expectedDingTalkIdentity?: {
    corpId: string
    openId?: string | null
    unionId?: string | null
  } | null
}

export type RegisteredActivationSession = { sid: string; issuedAt: number; tenantId?: string }

export type ActivateUserResult = {
  session?: RegisteredActivationSession
  userId: string
  activationStatus: 'activated'
  isActive: true
  temporaryPassword?: string
  localPasswordSet: boolean
  /** The org the membership was actually written to — derived from the directory source (#4833 audit surface). */
  membershipOrgId: string | null
  /** Closed stored origin for the issuer. A body org is not an origin. */
  externalOrigin: ClosedExternalOrigin | null
}

/**
 * Closed set of activation failure reasons this module is allowed to throw.
 *
 * This is the authored-reason set. `ACTIVATE_FAILED` is deliberately NOT a member: it is the
 * response layer's fallback for everything unauthored, and admitting it here would make the
 * throw-site/policy-table set equality in
 * `tests/unit/admin-users-activate-error-closure.test.ts` trivially satisfiable.
 *
 * Adding a reason without adding its policy-table row is a compile error at the table's
 * `Record<ActivateErrorCode, …>` type (see `ACTIVATE_ERROR_POLICY` in `routes/admin-users.ts`);
 * throwing a reason that is not a member is a compile error here at `throwCoded`.
 */
export type ActivateErrorCode =
  | 'ACTIVATE_USER_REQUIRED'
  | 'ACTIVATE_USER_NOT_FOUND'
  | 'ACTIVATE_NOT_PENDING'
  | 'ACTIVATE_RACE'
  | 'ACTIVATE_ALIAS_CONFLICT'
  | 'ACTIVATE_ALIAS_REQUIRED'
  | 'ACTIVATE_ALIAS_FAILED'
  | 'ACTIVATE_SOURCE_MISSING'
  | 'ACTIVATE_SOURCE_INACTIVE'
  | 'ACTIVATE_INTEGRATION_INACTIVE'
  | 'ACTIVATE_LINK_MISMATCH'
  /**
   * SSO: provider is not DingTalk or corp_id is inconsistent. Any mode: every active eligible
   * source carries an empty integration org_id (nothing can anchor a membership write).
   */
  | 'ACTIVATE_SOURCE_INELIGIBLE'
  /** Caller-supplied orgId disagrees with the org derived from the directory-source integration. */
  | 'ACTIVATE_ORG_MISMATCH'
  /** Multiple ACTIVE directory sources in different orgs; the caller must name one (#4833). */
  | 'ACTIVATE_ORG_AMBIGUOUS'
  /**
   * DT-HARDEN-02: a non-SSO activation asked for the DingTalk grant, but a linked corp DingTalk
   * directory account has no openId — neither its own nor one a DingTalk login recorded for the
   * same corp+unionId. Same rule as the directory page's bind/admit grant check.
   */
  | 'ACTIVATE_DINGTALK_OPEN_ID_REQUIRED'
  /** SSO against exactly one strict directory connection. Password modes do not use this. */
  | 'ACTIVATE_STRICT_CONNECTION'
  /** The chosen org has more than one directory connection and at least one is strict. */
  | 'ACTIVATE_CONNECTION_AMBIGUOUS'
  | 'ACTIVATE_HOME_ORG_ELSEWHERE'

function throwCoded(message: string, code: ActivateErrorCode): never {
  const err = new Error(message)
  ;(err as Error & { code?: string }).code = code
  throw err
}

/**
 * Activate a pending user. All durable writes in one transaction.
 */
export async function activatePendingUser(
  input: ActivateUserInput,
  registerSession?: (client: Parameters<Parameters<typeof transaction>[0]>[0]) => Promise<RegisteredActivationSession>,
  options: { /** Epoch milliseconds by which the activation should have committed; from now when absent. */ deadlineAt?: number } = {},
): Promise<ActivateUserResult> {
  const userId = String(input.userId || '').trim()
  if (!userId) throwCoded('userId is required', 'ACTIVATE_USER_REQUIRED')
  // One budget for the activation: it covers the password hash and the transaction. A caller that
  // activates one account for one request passes the budget of that request; otherwise it starts here.
  const deadlineAt = options.deadlineAt ?? Date.now() + USER_ACCESS_WRITE_DEADLINE_MS

  let temporaryPassword: string | undefined
  let passwordHash: string | null = null
  let localPasswordSet = false
  let mustChangePassword = false
  // Derived-only: seeded null so no refactor can ever revive the client-orgId-as-membership
  // shape by skipping the source resolution — the ONLY assignment is from the helper's return.
  let membershipOrgId: string | null = null
  let externalOrigin: ClosedExternalOrigin | null = null

  if (input.mode === 'temp_password') {
    temporaryPassword = input.temporaryPassword?.trim() || generateTempPassword()
    passwordHash = await bcrypt.hash(temporaryPassword, getBcryptSaltRounds())
    localPasswordSet = true
    mustChangePassword = true
  } else if (input.mode === 'sso') {
    // SSO activate: unusable local password; login via DingTalk after grant.
    passwordHash = await buildUnusablePasswordHash()
    localPasswordSet = false
    mustChangePassword = false
  } else {
    passwordHash = await buildUnusablePasswordHash()
    localPasswordSet = false
  }

  // O2-S2: `users` is a recovery-authority table — a write under a held recovery lease
  // fails with the marker 40001. Re-raise it as the named retryable RecoveryConflictError
  // (mapActivateError in routes/admin-users.ts maps it to a retryable 409); every other
  // error — every ACTIVATE_* reason included — rethrows unchanged.
  const session = await translateRecoveryConflict(() => transaction(async (client) => {
    if (input.loginSource) await client.query('SET TRANSACTION ISOLATION LEVEL READ COMMITTED')
    const isOwn = async (): Promise<boolean> =>
      input.actingOrgId === undefined || (await keepOwnAccounts(client.query, input.actingOrgId, [userId])).length > 0
    // Asked before the wait as well: an account of another organization is neither waited for nor held.
    if (!await isOwn()) throwCoded('User not found', 'ACTIVATE_USER_NOT_FOUND')
    await declareUsersForAccessGraphWrite(client, [userId], { deadlineAt })
    const lockedUsers = await lockUsersForAccessGraphWrite(client, [userId])
    const user = lockedUsers.get(userId)
    if (!user || !await isOwn()) {
      throwCoded('User not found', 'ACTIVATE_USER_NOT_FOUND')
    }
    if (user.activationStatus !== 'pending_activation') {
      throwCoded(
        'User is not pending_activation',
        'ACTIVATE_NOT_PENDING',
      )
    }

    // Closeout review P1: EVERY activation mode resolves and validates the authoritative
    // directory source — the gated form (`sso || directoryAccountId`) let temp_password /
    // admin_no_password activate an offboarded or source-dead pending user by simply not
    // mentioning the source, which the design lock forbids ("admin 激活同样不得对 inactive
    // 目录源静默开通"). Pending users exist only via directory admission, so a pending user
    // with no linked active source is a refusal (ACTIVATE_SOURCE_MISSING), not a pass.
    //
    // The membership org DERIVES from the source integration in every mode; a client-supplied
    // orgId may only CONFIRM it. The gated form discarded the DB's org for non-SSO modes and
    // trusted the client's — "org A 的目录账号 + org B 的 orgId" wrote a cross-org membership.
    // #4833: when the person has ACTIVE sources in more than one org, "derive" has no unique
    // answer — the helper validates a caller-supplied orgId against the SET of active eligible
    // sources (mismatch → ACTIVATE_ORG_MISMATCH) and refuses a caller who names none
    // (ACTIVATE_ORG_AMBIGUOUS) instead of silently picking the lowest account id.
    const source = await assertDirectorySourceActiveForActivate(client, {
      userId,
      directoryAccountId: input.directoryAccountId ?? null,
      requireDingTalkSso: input.mode === 'sso',
      expectedDingTalkIdentity: input.expectedDingTalkIdentity ?? null,
      requestedOrgId: activationOrgId(input.orgId) || null,
      actingOrgId: input.actingOrgId,
    })
    if (isMultiOrgStrict() && !await isDirectoryAdmitting(client, source.orgId, source.connectionIds)) {
      throwCoded('Directory integration is not active; cannot activate', 'ACTIVATE_INTEGRATION_INACTIVE')
    }
    membershipOrgId = source.orgId
    const activationScope = await resolveActivationCredentialScope(client, {
      mode: input.mode,
      connectionIds: source.connectionIds,
    })
    externalOrigin = activationScope.origin
    if (input.loginSource?.connectionId && !source.connectionIds.includes(input.loginSource.connectionId)) {
      refuseDingTalkSource()
    }
    const skipLegacyDingTalkGrant = activationScope.skipLegacyGrant

    // DT-HARDEN-02 on the activation path. The directory page's bind/admit refuses a DingTalk grant
    // for a corp member without an openId; activation used to write the grant row unconditionally
    // (see the grant INSERT below), so a pending corp member could be granted here without one.
    // Same predicate and same linked-openId SQL as the directory page (one shared module).
    // EVERY mode, SSO included: the admin route also accepts mode 'sso' and forwards no
    // expectedDingTalkIdentity, and without one the SSO source match does not pin any openId.
    // The DingTalk-callback SSO activation is unaffected: its source row's openId already equals
    // the scanning login's openId, so the predicate holds.
    // Scope: the source(s) this activation can use — active, linked, DingTalk; narrowed to the
    // named account when the caller passed one (a deactivated old link does not block).
    if (input.enableDingTalkGrant === true && !skipLegacyDingTalkGrant) {
      const linkedAccounts = await client.query(
        `SELECT account.corp_id,
                account.open_id,
                ${buildDirectoryAccountLinkedIdentityOpenIdSql('account')} AS linked_identity_open_id
           FROM directory_account_links link
           JOIN directory_accounts account ON account.id = link.directory_account_id
          WHERE link.local_user_id = $1
            AND link.link_status = 'linked'
            AND account.provider = 'dingtalk'
            AND account.is_active = TRUE
            AND ($2::uuid IS NULL OR account.id = $2::uuid)`,
        [userId, input.directoryAccountId?.trim() || null],
      )
      const rows = linkedAccounts.rows as DirectoryAccountGrantOpenIdSource[]
      if (rows.some((row) => !canDirectoryAccountEnableDingTalkGrant(row))) {
        throwCoded(
          'DingTalk login cannot be granted yet: the linked DingTalk directory member has no openId (missing DingTalk openId)',
          'ACTIVATE_DINGTALK_OPEN_ID_REQUIRED',
        )
      }
    }

    // Strict mode: the permission to sign in is a new way to sign in, so the owner says yes to it, by activating the
    // account with a DingTalk sign-in that proved who they are. An activation by an administrator, with a temporary
    // password or without one, writes none: asked for it, nothing is activated.
    const claimedByOwner = input.mode === 'sso' && input.expectedDingTalkIdentity != null
    if (isMultiOrgStrict() && input.enableDingTalkGrant === true && !skipLegacyDingTalkGrant && !claimedByOwner
      && (await accountsGivenNewSignIn(client, { provider: 'dingtalk', userIds: [userId], permission: true })).length > 0) {
      throw new AccountLinkRefusedError('LOGIN_IDENTITY_CONFIRMATION_REQUIRED')
    }

    const updated = await client.query(
      `UPDATE users
          SET activation_status = 'activated',
              is_active = TRUE,
              password_hash = COALESCE($2, password_hash),
              local_password_set = $3,
              must_change_password = $4,
              updated_at = NOW()
        WHERE id = $1
          AND activation_status = 'pending_activation'
        RETURNING id`,
      [userId, passwordHash, localPasswordSet, mustChangePassword],
    )
    if (!updated.rows[0]) {
      throwCoded('Activation race: user no longer pending', 'ACTIVATE_RACE')
    }

    // Active membership for current org when provided.
    if (membershipOrgId) {
      if (isMultiOrgStrict() && await isHomeOrgElsewhere(client, { userId, orgId: membershipOrgId })) {
        throwCoded(HOME_ORG_ELSEWHERE_MESSAGE, 'ACTIVATE_HOME_ORG_ELSEWHERE')
      }
      // `user_orgs` is (user_id, org_id, is_active, created_at) with PK (user_id, org_id) — there
      // is no `updated_at`. Writing one raised `42703` and aborted this transaction, which is why
      // the "schema variance" fallback underneath could never help: once a statement fails inside
      // a transaction, Postgres rejects every later statement with `25P02`, the fallback
      // included. The net effect was that activating a pending user WITH an org — the ordinary
      // case — could not succeed at all; it died at COMMIT. Writing the real shape is the fix,
      // and the fallback goes with it: a second guess at the schema is not a substitute for
      // matching it.
      // MO-A3a: a source outside the home organization refuses this one activation; the whole activation rolls back.
      try {
        await client.query(
          `INSERT INTO user_orgs (user_id, org_id, is_active, created_at)
           VALUES ($1, $2, TRUE, NOW())
           ON CONFLICT (user_id, org_id) DO UPDATE
             SET is_active = TRUE`,
          [userId, membershipOrgId],
        )
      } catch (error) {
        if (isHomeOrgRefusal(error)) throwCoded(HOME_ORG_ELSEWHERE_MESSAGE, 'ACTIVATE_HOME_ORG_ELSEWHERE')
        throw error
      }
      // A first membership names the home, as the command that sets one does.
      await endInvitesAwayFromHome((sql, params) => client.query(sql, params), userId, { firstMembership: true })
    }

    if (input.enableDingTalkGrant === true && !skipLegacyDingTalkGrant) {
      // The DingTalk grant lives in `user_external_auth_grants` — the table `dingtalk-oauth.ts`
      // reads to decide whether a login is allowed. This wrote `user_external_identities
      // .grant_enabled`, a column no migration creates, inside a `.catch`: activation reported
      // success while the person was never actually granted DingTalk login. Same upsert shape the
      // OAuth bind path uses.
      //
      // The swallow is gone with it. Inside a transaction a failed statement poisons the
      // connection, so catching the rejection does not make the failure harmless — it only moves
      // the error to whichever innocent statement runs next, as `25P02`.
      await client.query(
        `INSERT INTO user_external_auth_grants (provider, local_user_id, enabled, granted_by, created_at, updated_at)
         VALUES ('dingtalk', $1, TRUE, $2, NOW(), NOW())
         ON CONFLICT (provider, local_user_id)
         DO UPDATE SET enabled = TRUE, granted_by = EXCLUDED.granted_by, updated_at = NOW()`,
        [userId, `activate:${input.adminUserId ?? 'system'}`],
      )
    }

    // Alias claims are MANDATORY inside the same transaction as activation.
    // No client opt-out: post-commit / optional claim left "activated + password issued
    // but cannot log in" under AUTH_LOGIN_USE_ALIASES. Fail closed → full activate rollback.
    const fields: Array<{ raw: string | null; kind: 'email' | 'username' | 'mobile' }> = [
      { raw: user.email, kind: 'email' },
      { raw: user.username, kind: 'username' },
      { raw: user.mobile, kind: 'mobile' },
    ]
    let claimedAny = false
    for (const field of fields) {
      if (!field.raw || !String(field.raw).trim()) continue
      const claimed = await claimLoginAlias({
        userId,
        rawValue: field.raw,
        kind: field.kind,
        source: 't3_activate',
        client,
      })
      if (claimed.ok === false) {
        // Never echo claim.message (may contain raw PostgreSQL text). Map codes only:
        // CONFLICT / REQUIRED → client 409; WRITE_FAILED → 500 ACTIVATE_ALIAS_FAILED.
        if (claimed.code === 'ALIAS_CONFLICT') {
          throwCoded(
            `Login alias for ${field.kind} is already claimed by another account`,
            'ACTIVATE_ALIAS_CONFLICT',
          )
        }
        if (claimed.code === 'ALIAS_EMPTY') {
          throwCoded(
            `Login alias for ${field.kind} is empty after normalization`,
            'ACTIVATE_ALIAS_REQUIRED',
          )
        }
        throwCoded(
          'Failed to claim login alias during activation',
          'ACTIVATE_ALIAS_FAILED',
        )
      }
      claimedAny = true
    }
    if (!claimedAny) {
      throwCoded(
        'Activation requires at least one claimable login identifier (email, username, or mobile)',
        'ACTIVATE_ALIAS_REQUIRED',
      )
    }

    await supersedeDeprovisionEvidenceForAccessGraphWrite(client, {
      userIds: [userId],
      actorId: input.adminUserId ?? userId,
      reason: 'superseded by pending-user activation',
    })
    // The source fence, including the empty-scope table lock, comes after all prior writers.
    const registered = registerSession ? await registerSession(client) : undefined
    if (input.loginSource) {
      await checkOrdinaryDingTalkSource(client, input.loginSource)
      if (!externalOrigin && input.loginSource.connectionId) await checkEmptyDingTalkScope(client)
    }
    return registered
  }))

  return {
    ...(session && { session }),
    userId,
    activationStatus: 'activated',
    isActive: true,
    temporaryPassword,
    localPasswordSet,
    membershipOrgId,
    externalOrigin,
  }
}

type DirectorySourceRow = {
  account_active: boolean
  integration_status: string
  local_user_id: string | null
  link_status: string | null
  account_provider: string | null
  integration_provider: string | null
  account_corp_id: string | null
  integration_corp_id: string | null
  account_open_id: string | null
  account_union_id: string | null
  integration_org_id: string | null
  integration_id: string | null
}

const ACTIVATION_CONNECTION_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i

/**
 * Classifies the chosen org's directory connections through the store scope read.
 * SSO on exactly one strict connection refuses before the users update. More than
 * one connection with any strict connection refuses as ambiguous. Password modes
 * keep a password origin and skip the legacy DingTalk grant when that single
 * anchoring connection is strict.
 */
async function resolveActivationCredentialScope(
  client: { query: (sql: string, params?: unknown[]) => Promise<{ rows: unknown[] }> },
  input: { mode: ActivateMode; connectionIds: readonly string[] },
): Promise<{ origin: ClosedExternalOrigin | null; skipLegacyGrant: boolean }> {
  const admits: Array<{ id: string; legacy: boolean }> = []
  for (const connectionId of input.connectionIds) {
    if (!ACTIVATION_CONNECTION_UUID.test(connectionId)) {
      throwCoded(
        'Directory source is not a DingTalk account eligible for SSO activation',
        'ACTIVATE_SOURCE_INELIGIBLE',
      )
    }
    admits.push({
      id: connectionId,
      legacy: await connectionAdmitsLegacyGrant(client as QueryClient, connectionId),
    })
  }
  const strictCount = admits.filter((row) => !row.legacy).length
  if (input.connectionIds.length > 1 && strictCount > 0) {
    throwCoded(
      'Multiple directory connections include a strict login connection',
      'ACTIVATE_CONNECTION_AMBIGUOUS',
    )
  }
  if (input.mode === 'sso' && strictCount === 1) {
    throwCoded(
      'SSO activation is closed for this strict directory connection',
      'ACTIVATE_STRICT_CONNECTION',
    )
  }
  if (input.mode === 'sso') {
    const origin = admits.length === 1 && admits[0]?.legacy
      ? closedDingTalkOrigin(admits[0].id)
      : null
    return { origin, skipLegacyGrant: false }
  }
  return {
    origin: closedPasswordOrigin(),
    skipLegacyGrant: admits.length === 1 && admits[0]?.legacy === false,
  }
}

async function assertDirectorySourceActiveForActivate(
  client: { query: (sql: string, params?: unknown[]) => Promise<{ rows: unknown[] }> },
  options: {
    userId: string
    directoryAccountId: string | null
    requireDingTalkSso: boolean
    expectedDingTalkIdentity: ActivateUserInput['expectedDingTalkIdentity']
    requestedOrgId: string | null
    /** Accounts of any other organization are as good as not there. */
    actingOrgId?: string
  },
): Promise<{ orgId: string; connectionIds: readonly string[] }> {
  // Closed set: linked directory account must be active; integration active.
  // Explicit id: account row + link fail-closed (INNER semantics enforced in TS after LEFT JOIN
  // so we can distinguish SOURCE_MISSING account-not-found from LINK_MISMATCH).
  // Implicit: start from links with exact link_status='linked' (no COALESCE default).
  //
  // FOR SHARE OF di (post-merge review P1, 2026-08-10): the activation transaction locks
  // `users` but read this source unlocked, so under READ COMMITTED an admin could deactivate the
  // integration on another connection and COMMIT between this read and the activation's own
  // commit — activating a user against a now-inactive source ("admin 激活不得对 inactive 目录源
  // 静默开通"). FOR SHARE on the integration row serialises against that deactivation: it either
  // blocks the admin's UPDATE until activation commits, or — if the deactivation already
  // committed — the shared-lock EPQ recheck refetches the latest row so the status test below
  // sees the fresh 'inactive'.
  //
  // ONLY `di` is locked, deliberately. The account/link rows (`da.is_active`, `l.link_status`)
  // need no lock HERE: every production writer of those columns on a linked row first takes
  // `lockUsersForAccessGraphWrite` on this same user, which the activation already holds across
  // read→commit — so those races are already serialised. The writers, audited 2026-08-10:
  //   - directory sync sweep — backstopped by the link-table-driven recheck-throw at
  //     directory-sync.ts:3341-3358 (aborts if the link changed under it);
  //   - manual (un)bind — directory-sync.ts:6688 locks both the target and the prior holder;
  //   - local provider create/archive — local-directory-org.ts:477 / :635.
  // (Deprovision and OAuth bind do NOT write these columns — they were named in error in an
  // earlier draft of this comment.) Integration `status` is the sole field with no per-user
  // cover — an admin deactivating an integration takes no user lock — which is exactly what this
  // FOR SHARE closes. A positive control pins the account-path mitigation:
  // directory-activation-source-lock.db.test.ts asserts a users-lock-holding account
  // deactivation makes this activation block on the users lock and refuse.
  //
  // LOCK ORDER: users FIRST (above), THEN this integration FOR SHARE. Every writer that touches
  // both must keep that order; no production writer takes them in reverse (verified 2026-08-10).
  //
  // LOAD-BEARING INVARIANT: integration `status` is checked in TypeScript below, NOT in this
  // WHERE. That placement is what makes the FOR SHARE recheck useful — under READ COMMITTED,
  // EPQ refetches the concurrently-updated row and the TS check sees the new status and
  // refuses. Pushing `AND di.status = 'active'` into the SQL would make EPQ DROP the row
  // instead, turning ACTIVATE_INTEGRATION_INACTIVE into ACTIVATE_SOURCE_MISSING (or worse).
  // Do not move the status predicate into the WHERE clause.
  const sql = options.directoryAccountId
    ? `SELECT da.id, da.is_active AS account_active, di.status AS integration_status,
              l.local_user_id, l.link_status,
              da.provider AS account_provider, di.provider AS integration_provider,
              da.corp_id AS account_corp_id, di.corp_id AS integration_corp_id,
              da.open_id AS account_open_id, da.union_id AS account_union_id,
              di.org_id AS integration_org_id, di.id::text AS integration_id
         FROM directory_accounts da
         JOIN directory_integrations di ON di.id = da.integration_id
         LEFT JOIN directory_account_links l ON l.directory_account_id = da.id
        WHERE da.id = $1
          FOR SHARE OF di`
    : `SELECT da.id, da.is_active AS account_active, di.status AS integration_status,
              l.local_user_id, l.link_status,
              da.provider AS account_provider, di.provider AS integration_provider,
              da.corp_id AS account_corp_id, di.corp_id AS integration_corp_id,
              da.open_id AS account_open_id, da.union_id AS account_union_id,
              di.org_id AS integration_org_id, di.id::text AS integration_id
         FROM directory_account_links l
         JOIN directory_accounts da ON da.id = l.directory_account_id
         JOIN directory_integrations di ON di.id = da.integration_id
        WHERE l.local_user_id = $1
          AND l.link_status = 'linked'
        ORDER BY da.id
          FOR SHARE OF di`

  const params = options.directoryAccountId
    ? [options.directoryAccountId]
    : [options.userId]
  const result = await client.query(sql, params)
  const rows = (result.rows as DirectorySourceRow[])
    .filter((candidate) => options.actingOrgId === undefined || candidate.integration_org_id === options.actingOrgId)
  const row = rows[0]

  if (!row) {
    throwCoded('No linked active directory account for activation', 'ACTIVATE_SOURCE_MISSING')
  }

  // Fail closed on the link itself (explicit path especially — LEFT JOIN can return account
  // rows with no link / unlinked / null local_user_id).
  const linkStatus = row.link_status == null ? null : String(row.link_status)
  const linkedUserId = row.local_user_id == null ? null : String(row.local_user_id)
  if (linkStatus !== 'linked') {
    // Not a linked source for anyone (missing row, pending, unlinked, …).
    throwCoded('No linked active directory account for activation', 'ACTIVATE_SOURCE_MISSING')
  }
  if (linkedUserId !== options.userId) {
    // Linked status but not this pending user: precise mismatch vs missing.
    if (linkedUserId) {
      throwCoded('Directory link points to a different user', 'ACTIVATE_LINK_MISMATCH')
    }
    throwCoded('No linked active directory account for activation', 'ACTIVATE_SOURCE_MISSING')
  }

  const isDingTalkEligible = (candidate: DirectorySourceRow): boolean => {
    const accountProvider = String(candidate.account_provider || '').toLowerCase()
    const integrationProvider = String(candidate.integration_provider || '').toLowerCase()
    const accountCorp = String(candidate.account_corp_id || '').trim()
    const integrationCorp = String(candidate.integration_corp_id || '').trim()
    const providerAndCorpEligible = (
      accountProvider === 'dingtalk'
      && integrationProvider === 'dingtalk'
      && accountCorp.length > 0
      && accountCorp === integrationCorp
    )
    if (!providerAndCorpEligible) return false

    const expected = options.expectedDingTalkIdentity
    if (!expected) return true
    const expectedCorp = String(expected.corpId || '').trim()
    const expectedOpenId = String(expected.openId || '').trim()
    const expectedUnionId = String(expected.unionId || '').trim()
    if (
      expectedCorp.length === 0
      || (expectedOpenId.length === 0 && expectedUnionId.length === 0)
      || accountCorp !== expectedCorp
    ) {
      return false
    }
    if (
      expectedOpenId.length > 0
      && String(candidate.account_open_id || '').trim() !== expectedOpenId
    ) {
      return false
    }
    if (
      expectedUnionId.length > 0
      && String(candidate.account_union_id || '').trim() !== expectedUnionId
    ) {
      return false
    }
    return true
  }

  const eligibleRows = options.requireDingTalkSso
    ? rows.filter(isDingTalkEligible)
    : rows
  if (eligibleRows.length === 0) {
    throwCoded(
      'Directory source is not a DingTalk account eligible for SSO activation',
      'ACTIVATE_SOURCE_INELIGIBLE',
    )
  }
  const activeEligibleRows = eligibleRows.filter(
    (candidate) =>
      candidate.account_active === true
      && String(candidate.integration_status || '').toLowerCase() === 'active',
  )
  if (activeEligibleRows.length > 0) {
    // #4833: derive against the SET of active eligible sources, not the first row. An active
    // source whose integration carries no org is misconfigured — it cannot anchor a membership
    // write, so it never joins the candidate set.
    const candidateOrgIds = [...new Set(
      activeEligibleRows
        .map((candidate) => storedOrgId(candidate.integration_org_id))
        .filter((orgId) => orgId.length > 0),
    )]
    if (candidateOrgIds.length === 0) {
      throwCoded(
        'Directory source is not a DingTalk account eligible for SSO activation',
        'ACTIVATE_SOURCE_INELIGIBLE',
      )
    }
    const connectionIdsFor = (orgId: string): readonly string[] => {
      const ids = activeEligibleRows
        .filter((candidate) => storedOrgId(candidate.integration_org_id) === orgId)
        .map((candidate) => String(candidate.integration_id || '').trim())
        .filter((id) => id.length > 0)
      return [...new Set(ids)].sort()
    }
    const resolve = (orgId: string): { orgId: string; connectionIds: readonly string[] } => ({
      orgId,
      connectionIds: connectionIdsFor(orgId),
    })
    if (options.requestedOrgId) {
      // Compatibility mode reads the named id with `trim`. Should two organizations differ in white space only, it names
      // neither of them.
      const requested = options.requestedOrgId
      const named = candidateOrgIds.filter((orgId) => (isMultiOrgEnabled() ? orgId : orgId.trim()) === requested)
      if (named.length === 1) return resolve(named[0])
      // The caller named an org none of the person's ACTIVE sources belongs to — steering.
      throwCoded(
        'orgId does not match the directory source integration for this user',
        'ACTIVATE_ORG_MISMATCH',
      )
    }
    if (candidateOrgIds.length === 1) {
      return resolve(candidateOrgIds[0])
    }
    // No orgId and more than one legitimate answer: refusing beats silently picking one —
    // activation would otherwise write an arbitrary org's membership (#4833).
    throwCoded(
      'Multiple active directory sources in different orgs; orgId is required to disambiguate',
      'ACTIVATE_ORG_AMBIGUOUS',
    )
  }
  if (eligibleRows.some(
    (candidate) => String(candidate.integration_status || '').toLowerCase() !== 'active',
  )) {
    throwCoded('Directory integration is not active; cannot activate', 'ACTIVATE_INTEGRATION_INACTIVE')
  }
  throwCoded('Directory account is inactive; cannot activate', 'ACTIVATE_SOURCE_INACTIVE')
}

function generateTempPassword(): string {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789!@#'
  let out = 'Tmp#'
  for (let i = 0; i < 12; i += 1) {
    out += alphabet[Math.floor(Math.random() * alphabet.length)]
  }
  return out
}

type ActivationSourceQueryClient = {
  query: (sql: string, params?: unknown[]) => Promise<{ rows: unknown[] }>
}

/**
 * Validates one explicitly named directory account as the activation source for `userId`, using
 * the same closed set as `activatePendingUser` (linked to this user, account in service,
 * integration active, integration org present). The account path is always explicit: a blank
 * `directoryAccountId` is refused rather than falling back to the implicit link lookup.
 * DingTalk-specific eligibility is not applied (`requireDingTalkSso: false`, no expected
 * identity), so local-provider accounts qualify exactly as they do for an administrator
 * activation. `ACTIVATE_*` errors from the closed set propagate unchanged.
 */
export async function resolveActivationDirectorySource(
  client: ActivationSourceQueryClient,
  input: {
    userId: string
    directoryAccountId: string
    requestedOrgId?: string | null
  },
): Promise<{ orgId: string; directoryAccountId: string }> {
  const directoryAccountId = typeof input.directoryAccountId === 'string'
    ? input.directoryAccountId.trim()
    : ''
  if (!directoryAccountId) {
    throwCoded('No linked active directory account for activation', 'ACTIVATE_SOURCE_MISSING')
  }
  const source = await assertDirectorySourceActiveForActivate(client, {
    userId: input.userId,
    directoryAccountId,
    requireDingTalkSso: false,
    expectedDingTalkIdentity: null,
    requestedOrgId: activationOrgId(input.requestedOrgId) || null,
  })
  return { orgId: source.orgId, directoryAccountId }
}

/**
 * Ids of the directory accounts currently linked (`link_status = 'linked'`) to `userId`, in a
 * stable order. Read-only; takes no row locks.
 */
export async function listLinkedDirectoryAccountIds(
  client: ActivationSourceQueryClient,
  userId: string,
): Promise<string[]> {
  const result = await client.query(
    `SELECT directory_account_id
       FROM directory_account_links
      WHERE local_user_id = $1
        AND link_status = 'linked'
      ORDER BY directory_account_id`,
    [userId],
  )
  return (result.rows as Array<{ directory_account_id: unknown }>).map((row) =>
    String(row.directory_account_id),
  )
}
