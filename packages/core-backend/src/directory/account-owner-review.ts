import { query, transaction } from '../db/pg'
import { acquireSourceSyncFreezeLock } from './source-sync-freeze-lock'

type Client = { query: (sql: string, params: unknown[]) => Promise<{ rows: Record<string, unknown>[] }> }

type Conflict = {
  targetIntegrationId: string
  runId: string
  accountId: string
  sourceIntegrationId: string
  externalKey: string
}

const sameOwnerIdentity = `(review.source_integration_id, review.org_id, review.corp_id, review.key_digest)
  = (excluded.source_integration_id, excluded.org_id, excluded.corp_id, excluded.key_digest)`

// Reuse the recorded source and identity when an explicit single-member intake could move this row.
// A pending or confirmed review on any target still protects the existing owner.
export const directoryAccountHasOwnerReview = `EXISTS (
  SELECT 1 FROM directory_account_owner_reviews r
   WHERE r.account_id = a.id AND r.source_integration_id = a.integration_id
     AND r.org_id = i.org_id AND r.corp_id = a.corp_id
     AND r.key_digest = sha256(convert_to(a.external_key, 'UTF8'))
)`

// Pin the administrator's choice to the observed identity and both connections. No grant,
// account link, or directory ownership is ever changed by retaining the existing source.
export async function recordDirectoryAccountOwnerConflict(client: Client, conflict: Conflict): Promise<boolean> {
  const result = await client.query(
    `INSERT INTO directory_account_owner_reviews AS review
       (target_integration_id, account_id, source_integration_id, org_id, corp_id, key_digest, last_run_id)
     SELECT target.id, a.id, source.id, source.org_id, source.corp_id, sha256(convert_to(a.external_key, 'UTF8')), $2
       FROM directory_accounts a
       JOIN directory_integrations source ON source.id = a.integration_id AND source.provider = a.provider AND source.corp_id = a.corp_id
       JOIN directory_integrations target ON target.id = $1 AND target.provider = source.provider
         AND target.org_id = source.org_id AND target.corp_id = source.corp_id AND target.id <> source.id
      WHERE a.id = $3 AND source.id = $4 AND a.external_key = $5 AND a.provider = 'dingtalk'
     ON CONFLICT (target_integration_id, account_id) DO UPDATE SET
       retained_by = CASE WHEN ${sameOwnerIdentity} THEN review.retained_by END,
       source_integration_id = excluded.source_integration_id, org_id = excluded.org_id,
       corp_id = excluded.corp_id, key_digest = excluded.key_digest,
       last_run_id = CASE WHEN review.retained_by IS NOT NULL AND ${sameOwnerIdentity}
         THEN review.last_run_id ELSE excluded.last_run_id END
     RETURNING retained_by IS NOT NULL AS retained`,
    [conflict.targetIntegrationId, conflict.runId, conflict.accountId, conflict.sourceIntegrationId, conflict.externalKey],
  )
  return result.rows[0]?.retained === true
}

// Both the detail view and its write recheck the tuple. An old tab cannot approve a moved
// account, a renamed identity or a review superseded by a newer completed sync.
const currentOwnerReview = `
  directory_accounts a
  JOIN directory_integrations source ON source.id = a.integration_id
    AND source.provider = 'dingtalk' AND source.provider = a.provider AND source.corp_id = a.corp_id
  JOIN directory_integrations target ON target.id = $1 AND target.org_id = source.org_id
    AND target.provider = source.provider AND target.corp_id = source.corp_id
  WHERE review.target_integration_id = target.id AND review.source_integration_id = source.id
    AND review.account_id = a.id AND review.key_digest = sha256(convert_to(a.external_key, 'UTF8'))
    AND review.corp_id = source.corp_id AND review.org_id = target.org_id AND target.org_id = $3
    AND review.last_run_id = $2 AND review.last_run_id = (
      SELECT id FROM directory_sync_runs WHERE integration_id = target.id AND status = 'completed'
      ORDER BY started_at DESC, id DESC LIMIT 1
    )`

export async function listDirectoryAccountOwnerConflicts(targetId: string, runId: string, orgId = 'default') {
  const result = await query(
    `SELECT a.id AS "accountId", a.name AS "displayName", source.id AS "sourceIntegrationId",
            source.name AS "sourceIntegrationName", review.retained_by IS NOT NULL AS retained
       FROM directory_account_owner_reviews review, ${currentOwnerReview}
      ORDER BY a.name, a.id`, [targetId, runId, orgId],
  )
  return result.rows
}

export async function retainDirectoryAccountOwner(targetId: string, runId: string, accountId: string, actor: string, orgId = 'default') {
  return transaction(async (client) => {
    // Serialize confirmation with the target sync, including a newer run in which the member
    // disappeared and which therefore never updated this member's review row.
    await client.query('SET TRANSACTION ISOLATION LEVEL READ COMMITTED')
    await acquireSourceSyncFreezeLock(client, targetId.toLowerCase())
    const result = await client.query(
      `UPDATE directory_account_owner_reviews review SET retained_by = COALESCE(review.retained_by, $5)
         FROM ${currentOwnerReview} AND review.account_id = $4 RETURNING review.account_id`,
      [targetId, runId, orgId, accountId, actor],
    )
    return result.rows.length === 1
  })
}
