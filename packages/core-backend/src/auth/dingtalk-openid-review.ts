import { createHash, randomUUID } from 'node:crypto'
import { decryptStoredSecretValue, encryptStoredSecretValue, isEncryptedSecretValue } from '../security/encrypted-secrets'

export function openIdReviewEnabled(): boolean {
  return process.env.DINGTALK_OPENID_REVIEW_ENABLED === 'true'
}

export type OpenIdReviewInput = { email?: string; userId?: string; openId: string } & (
  | { mode: 'preview' }
  | { mode: 'confirm'; userId: string; preview: string; confirm: 'fill' | 'replace' }
)

type Binding = {
  actorId: string
  actorCredential: string
  userId: string
  before: string
  scope: string
}

type Review = {
  purpose: 'openid-preview-v1' | 'openid-review-v1'
  nonce: string
  orgId: string
  expires: number
  binding: string
  proposed: string
  browser?: string
}

const lifetime = 300_000
const hash = (...fields: string[]) => createHash('sha256').update(JSON.stringify(fields)).digest('hex')
const bind = (b: Binding) => hash(b.actorId, b.actorCredential, b.userId, b.before, b.scope)

function refused(): never {
  throw new Error('REPAIR_APPROVAL_REQUIRED')
}

function read(code: string, purpose: Review['purpose'], binding: Binding): Review {
  if (!openIdReviewEnabled() || !isEncryptedSecretValue(code)) refused()
  let review: Review
  try {
    review = JSON.parse(decryptStoredSecretValue(code))
  } catch {
    refused()
  }
  const now = Date.now()
  if (review?.purpose !== purpose || !Number.isSafeInteger(review.expires) ||
      review.expires <= now || review.expires > now + lifetime ||
      !review.orgId || !review.nonce || review.binding !== bind(binding)) refused()
  return review
}

// Neither seal is a repair proof. No password, session token, raw OpenID or scan code is carried.
export function reviewResult(
  input: OpenIdReviewInput,
  binding: Binding,
  orgId: string,
  sessionId: string,
  name: string,
  previous: string | null,
) {
  if (!openIdReviewEnabled()) refused()
  const action = previous ? 'replace' : 'fill'
  if (input.mode === 'preview') {
    if (previous === input.openId) return { action: 'unchanged' }
    const nonce = randomUUID()
    const plan: Review = {
      purpose: 'openid-preview-v1', nonce, orgId, expires: Date.now() + lifetime,
      binding: bind(binding), proposed: hash(nonce, input.openId), browser: hash(nonce, sessionId),
    }
    return {
      action, userId: binding.userId, name,
      previousSuffix: previous ? (previous.length > 4 ? previous.slice(-4) : '••••') : null,
      nextSuffix: input.openId.slice(-4),
      preview: encryptStoredSecretValue(JSON.stringify(plan)),
    }
  }
  const plan = read(input.preview, 'openid-preview-v1', binding)
  if (input.confirm !== action || previous === input.openId || plan.orgId !== orgId ||
      plan.browser !== hash(plan.nonce, sessionId) || plan.proposed !== hash(plan.nonce, input.openId)) refused()
  const confirmed: Review = { ...plan, purpose: 'openid-review-v1', browser: undefined }
  return { reviewCode: encryptStoredSecretValue(JSON.stringify(confirmed)), expires: confirmed.expires }
}

export function readConfirmedOpenId(code: string, binding: Binding) {
  const plan = read(code, 'openid-review-v1', binding)
  return {
    orgId: plan.orgId, nonce: plan.nonce, expires: plan.expires,
    matches: (openId: string) => hash(plan.nonce, openId) === plan.proposed,
  }
}

// The canonical source must belong to the same organization as both live memberships.
// Run this again under the repair transaction fences, with the same nonce and target.
export async function requireOpenIdReviewScope(
  client: { query: (sql: string, args: unknown[]) => Promise<{ rows: unknown[] }> },
  actorId: string, userId: string, orgId: string, accountId: string,
) {
  if (!openIdReviewEnabled() || !orgId || actorId === userId) refused()
  const result = await client.query(
    `SELECT 1 FROM users actor
       JOIN user_orgs ao ON ao.user_id=actor.id AND ao.is_active
       JOIN user_orgs member ON member.org_id=ao.org_id AND member.is_active AND member.user_id=$2
       JOIN directory_integrations i ON i.org_id=ao.org_id AND i.provider='dingtalk' AND i.status='active'
       JOIN directory_accounts a ON a.integration_id=i.id AND a.id=$4 AND a.is_active AND a.corp_id=i.corp_id
      WHERE actor.id=$1 AND ao.org_id=$3
        AND (actor.role='admin' OR EXISTS(SELECT 1 FROM user_roles r WHERE r.user_id=actor.id AND r.role_id='admin'))`,
    [actorId, userId, orgId, accountId],
  )
  if (result.rows.length !== 1) refused()
}
