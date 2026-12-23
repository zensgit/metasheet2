/**
 * Pending batch-workflow proposals created by template install.
 *
 * The row is written in the install transaction and deleted in the same transaction as a
 * successful explicit batch-result-config save. Insert is not an upsert: a replay or a later
 * retry must not recreate a proposal that was already consumed. The JSON is the whitelisted
 * descriptor with destination field ids. Provenance columns are ids and a version only.
 *
 * Read and delete run inside the caller's transaction. A missing relation must not be discovered
 * by a statement that raises 42P01: PostgreSQL aborts the transaction, and catching that error in
 * JavaScript does not clear the aborted state. COMMIT then rolls back earlier writes (including a
 * config upsert) while the route can already be holding a success payload. Presence is a
 * `to_regclass` probe, which returns null and leaves the transaction usable. Insert stays
 * fail-closed: installing a proposal before this migration must abort, not pretend the row exists.
 */
import { tryParseBatchWorkflowDescriptor, type BatchWorkflowDescriptor } from './template-batch-workflow'

export const BATCH_CONFIG_PROPOSALS_TABLE = 'multitable_batch_config_proposals'

/** Unqualified, matching the migration's CREATE TABLE and the DML below (search_path). */
const PROPOSALS_RELATION_PROBE = `SELECT to_regclass('${BATCH_CONFIG_PROPOSALS_TABLE}') AS name`

export const BATCH_PROPOSAL_INVALID_CODE = 'BATCH_PROPOSAL_INVALID'
export const BATCH_PROPOSAL_INVALID_MESSAGE =
  '待核对的批次方案已损坏，无法载入。请联系管理员修复，或重新从模板创建表。'

/**
 * A proposal row exists, but its JSON is not a strict descriptor.
 * The message is fixed: callers must not attach the stored document, field ids, or SQLSTATE.
 */
export class InvalidStoredBatchConfigProposalError extends Error {
  readonly status = 409
  readonly code = BATCH_PROPOSAL_INVALID_CODE
  constructor() {
    super(BATCH_PROPOSAL_INVALID_MESSAGE)
    this.name = 'InvalidStoredBatchConfigProposalError'
  }
}

export type ProposalQuery = (
  sql: string,
  params?: unknown[],
) => Promise<{ rows: unknown[]; rowCount?: number | null }>

/** True only when the probe names a relation. Null, a missing row, or any other shape is absent. */
export async function batchConfigProposalsTablePresent(query: ProposalQuery): Promise<boolean> {
  const result = await query(PROPOSALS_RELATION_PROBE)
  const name = (result.rows[0] as { name?: unknown } | undefined)?.name
  return typeof name === 'string' && name.length > 0
}

export async function insertBatchConfigProposal(
  query: ProposalQuery,
  input: {
    sheetId: string
    proposal: BatchWorkflowDescriptor
    templateId: string
    definitionId: string | null
  },
): Promise<void> {
  // Plain INSERT. ON CONFLICT DO UPDATE would resurrect a consumed proposal for the same sheet.
  // No presence probe and no 42P01 catch: a database without this table must fail the install.
  await query(
    `INSERT INTO ${BATCH_CONFIG_PROPOSALS_TABLE}
       (sheet_id, proposal, template_id, descriptor_version, definition_id)
     VALUES ($1, $2::jsonb, $3, $4, $5)`,
    [input.sheetId, JSON.stringify(input.proposal), input.templateId, input.proposal.version, input.definitionId],
  )
}

/**
 * Whitelisted proposal, or null when the table is not migrated yet or this sheet has no row.
 * A row whose JSON is not a strict descriptor throws InvalidStoredBatchConfigProposalError.
 * That is not the same as absence: the pending state is still there and must not be hidden.
 */
export async function readPendingBatchWorkflowProposal(
  query: ProposalQuery,
  sheetId: string,
): Promise<BatchWorkflowDescriptor | null> {
  if (!await batchConfigProposalsTablePresent(query)) return null
  const result = await query(
    `SELECT proposal FROM ${BATCH_CONFIG_PROPOSALS_TABLE} WHERE sheet_id = $1`,
    [sheetId],
  )
  const row = result.rows[0] as { proposal?: unknown } | undefined
  if (!row) return null
  const proposal = tryParseBatchWorkflowDescriptor(row.proposal)
  if (!proposal) throw new InvalidStoredBatchConfigProposalError()
  return proposal
}

/** No table means this migration has not run, so there is no proposal row to consume. */
export async function deletePendingBatchConfigProposal(query: ProposalQuery, sheetId: string): Promise<void> {
  if (!await batchConfigProposalsTablePresent(query)) return
  await query(`DELETE FROM ${BATCH_CONFIG_PROPOSALS_TABLE} WHERE sheet_id = $1`, [sheetId])
}
