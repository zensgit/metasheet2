/**
 * Moves projected approvals into the projection base of their approval's organization, and there into the sheet of their
 * template.
 *
 * While a deployment serves one organization, every projected approval lies in one base. The server writes into the
 * base of the approval's organization once it serves several, and leaves the older rows where they are: only this
 * command moves them. The same holds for the row of an approval that `copy-shared-approval-templates.ts` pointed to a
 * copy of its template: it lies in the sheet of the kept one. So run it after that command, and when no server process
 * works in single-organization mode any more: such a process would write the moved rows back.
 *
 * Without `--apply` it only counts. Each row is moved in a transaction of its own and written anew from its approval
 * under the same record id. Only what the approval says can be written anew: a row with anything else on it (comments,
 * links, attachments, values in columns of their own, …) stays where it is and is reported with what hangs on it, by
 * kind and number. Once that is settled, a later run moves it.
 *
 * Rows are read in batches in the order of their approvals. After each batch the command says how to go on from there
 * (`--after`), should it be stopped; without the option it starts at the beginning, where moved rows are not found again.
 *
 *   DATABASE_URL=… pnpm --filter @metasheet/core-backend exec tsx scripts/move-approval-projection-rows.ts
 *   DATABASE_URL=… MULTI_ORG_ENABLED=true pnpm --filter @metasheet/core-backend exec tsx \
 *     scripts/move-approval-projection-rows.ts --apply
 *   Deployed server: node packages/core-backend/dist/scripts/move-approval-projection-rows.js [--apply] [--after <approval id>]
 */
import type { PoolClient } from 'pg'
import { pool } from '../src/db/pg'
import {
  ApprovalRecordProjectionService, PROJECTED_KEY_PATTERN, projectionSheetIdSql,
} from '../src/multitable/approval-record-projection-service'
import { fenceWriterEntry } from '../src/multitable/canonical-sheet-fence'
import { isMultiOrgStrict } from '../src/org/multi-org-mode'

export interface MoveSummary {
  /** Rows that lie in another base than the one of their approval's organization, or in the sheet of another template. */
  found: number
  moved: number
  /** Of those, rows with nowhere to go: their approval has no active organization or no template. */
  left: number
  /** Of those, rows that stay because of what hangs on them. */
  kept: number
  /** What hangs on the kept rows, by kind. */
  attached: Attached
  failed: number
}

type Attached = Record<string, number>
type Query = (sql: string, params: unknown[]) => Promise<{ rows: unknown[] }>

const BATCH_SIZE = 200

/**
 * What names a record and is not made from it: kind, table, column. It would be deleted with the row, or stay behind and
 * name a row that lies in another sheet and in another organization by then.
 */
export const NAMES_A_RECORD: ReadonlyArray<readonly [kind: string, table: string, column: string]> = [
  ['links', 'meta_links', 'record_id'],
  ['links', 'meta_links', 'foreign_record_id'],
  ['attachments', 'multitable_attachments', 'record_id'],
  ['comments', 'meta_comments', 'row_id'],
  ['permissions', 'record_permissions', 'record_id'],
  ['subscriptions', 'meta_record_subscriptions', 'record_id'],
  ['notifications', 'meta_record_subscription_notifications', 'record_id'],
  ['tasks', 'task_source_links', 'record_id'],
  ['follow-ups', 'business_assistant_follow_up_items', 'source_record_id'],
  ['approvals', 'multitable_record_approval_submissions', 'record_id'],
  ['batch results', 'multitable_batch_results', 'record_id'],
  ['automation', 'multitable_automation_approval_bridges', 'record_id'],
  ['automation', 'multitable_automation_suspensions', 'record_id'],
  ['automation', 'meta_automation_date_reminder_fires', 'record_id'],
  // Not by `live_record_id`, which is the same row or none: the readiness scan compares the organizations of a message and
  // the row it was about also when its link opens nothing any more.
  ['automation', 'meta_automation_batch_rows', 'record_id'],
  ['automation', 'meta_automation_batch_delivery_rows', 'record_id'],
  ['automation', 'multitable_button_run_dedup', 'record_id'],
  ['messages', 'dingtalk_group_deliveries', 'record_id'],
  ['AI runs', 'multitable_ai_bulk_job_rows', 'record_id'],
  ['AI runs', 'multitable_ai_bulk_preview_cache', 'record_id'],
  ['AI runs', 'multitable_ai_usage_ledger', 'record_id'],
  ['history', 'meta_record_revisions', 'record_id'],
  ['history', 'meta_record_version_markers', 'record_id'],
  ['history', 'meta_history_baselines', 'record_id'],
  ['history', 'meta_field_value_tombstones', 'record_id'],
  ['history', 'meta_link_tombstones', 'record_id'],
  ['history', 'meta_link_tombstones', 'foreign_record_id'],
  ['history', 'meta_records_trash', 'record_id'],
  ['archives', 'meta_recovery_archive_attachment_stages', 'record_id'],
  ['archives', 'meta_recovery_archive_derived_effects', 'record_id'],
]

/**
 * The same inside a document: kind, table, column. A plan of a batch push names its rows before any of them has a result.
 * What an event said when it happened counts as well: the readiness scan asks for the organization of its record.
 */
export const NAMES_A_RECORD_IN_JSON: ReadonlyArray<readonly [kind: string, table: string, column: string]> = [
  ['batch plans', 'multitable_batch_push_groups', 'records'],
  ['automation', 'automation_rules', 'action_config'],
  ['automation', 'automation_rules', 'actions'],
  ['automation', 'multitable_automation_executions', 'trigger_event'],
  ['automation', 'meta_automation_outbox', 'payload'],
  ['webhooks', 'multitable_webhook_deliveries', 'payload'],
  ['follow-ups', 'business_assistant_follow_up_drafts', 'definition'],
  ['follow-ups', 'business_assistant_follow_up_tables', 'disclosure'],
  ['archives', 'meta_recovery_archive_derived_effects', 'link_invalidations'],
]

const ATTACHED_SQL = `SELECT record_id, kind, sum(n)::int AS n FROM (
  ${NAMES_A_RECORD.map(([kind, table, column]) =>
    `SELECT ${column} AS record_id, '${kind}' AS kind, count(*) AS n FROM ${table}
      WHERE ${column} = ANY($1::text[])${table === 'multitable_attachments' ? ' AND deleted_at IS NULL' : ''} GROUP BY 1`,
  ).join('\n  UNION ALL ')}
  ${NAMES_A_RECORD_IN_JSON.map(([kind, table, column]) =>
    // Every id is a string of its own in the document, whatever holds it.
    `UNION ALL SELECT named.id, '${kind}', count(*) FROM ${table} t JOIN unnest($1::text[]) AS named(id)
      ON position('"' || named.id || '"' IN t.${column}::text) > 0 GROUP BY 1`,
  ).join('\n  ')}
  UNION ALL SELECT named.id, 'API writes', count(*)
    FROM oapi_write_audit a JOIN unnest($1::text[]) AS named(id) ON named.id = ANY(a.record_ids) GROUP BY 1
  UNION ALL SELECT r.id, 'values', count(*)
    FROM meta_records r CROSS JOIN LATERAL jsonb_each(r.data) AS cell(key, value)
   WHERE r.id = ANY($1::text[]) AND cell.key !~ $2 AND cell.value NOT IN ('null', '""', '[]', '{}') GROUP BY 1
  UNION ALL SELECT id, 'lock', 1 FROM meta_records WHERE id = ANY($1::text[]) AND locked
  UNION ALL SELECT record_id, 'unsaved edits', written_seq - confirmed_seq
    FROM meta_record_yjs_control WHERE record_id = ANY($1::text[]) AND written_seq > confirmed_seq
) attached GROUP BY record_id, kind ORDER BY record_id, kind`

/** What hangs on each of these records that the projection could not write again. Records without anything are left out. */
async function attachedTo(query: Query, recordIds: readonly string[]): Promise<Map<string, Attached>> {
  const { rows } = await query(ATTACHED_SQL, [recordIds, PROJECTED_KEY_PATTERN])
  const attached = new Map<string, Attached>()
  for (const { record_id: recordId, kind, n } of rows as Array<{ record_id: string; kind: string; n: number }>) {
    attached.set(recordId, { ...attached.get(recordId), [kind]: n })
  }
  return attached
}

const describeAttached = (attached: Attached): string =>
  Object.entries(attached).map(([kind, n]) => `${kind} ${n}`).join(', ')

/** Takes the row out of the sheet it lies in, unless something hangs on it: then it answers what, and changes nothing. */
async function vacate(client: PoolClient, instanceId: string): Promise<Attached | null> {
  const query: Query = (sql, params) => client.query(sql, params)
  const { rows } = await client.query<{ record_id: string; sheet_id: string | null }>(
    `SELECT p.record_id, r.sheet_id
       FROM approval_record_projection p
       LEFT JOIN meta_records r ON r.id = p.record_id
      WHERE p.instance_id = $1`,
    [instanceId],
  )
  for (const { record_id: recordId, sheet_id: sheetId } of rows) {
    if (sheetId) await fenceWriterEntry(query, sheetId)
    // Who adds a link to the row or a file waits from here on.
    await client.query('SELECT 1 FROM meta_records WHERE id = $1 FOR UPDATE', [recordId])
    const attached = (await attachedTo(query, [recordId])).get(recordId)
    if (attached) return attached
    await client.query('DELETE FROM meta_records WHERE id = $1', [recordId])
  }
  // With its mapping in place, an approval that has not changed since would count as projected already.
  await client.query('DELETE FROM approval_record_projection WHERE instance_id = $1', [instanceId])
  return null
}

interface Candidate { instance_id: string; record_id: string; movable: boolean }

/** The next rows, in the order of their approvals, that lie in another base or sheet than their approval's. */
async function misplacedRows(after: string, limit: number): Promise<Candidate[]> {
  const { rows } = await pool!.query<Candidate>(
    `SELECT p.instance_id, p.record_id, o.org_id IS NOT NULL AND i.template_id IS NOT NULL AS movable
       FROM approval_record_projection p
       JOIN approval_instances i ON i.id = p.instance_id
       LEFT JOIN orgs o ON o.org_id = i.org_id AND o.status = 'active'
       LEFT JOIN meta_bases mapped ON mapped.id = p.base_id
       LEFT JOIN meta_records r ON r.id = p.record_id
       LEFT JOIN meta_sheets s ON s.id = r.sheet_id
       LEFT JOIN meta_bases b ON b.id = s.base_id
       CROSS JOIN LATERAL (SELECT ${projectionSheetIdSql('i')} AS sheet_id) own
      WHERE p.instance_id > $1
        AND (mapped.org_id IS DISTINCT FROM i.org_id
          OR (r.id IS NOT NULL AND b.org_id IS DISTINCT FROM i.org_id)
          OR p.sheet_id <> own.sheet_id OR r.sheet_id <> own.sheet_id)
      ORDER BY p.instance_id
      LIMIT $2`,
    [after, limit],
  )
  return rows
}

export async function moveApprovalProjectionRows(
  options: { apply: boolean; after?: string; batchSize?: number; log?: (message: string) => void },
): Promise<MoveSummary> {
  if (options.apply && !isMultiOrgStrict()) {
    throw new Error('Rows are moved in multi-organization mode only (MULTI_ORG_ENABLED=true)')
  }
  if (!pool) throw new Error('DATABASE_URL is required')
  const db = pool
  const batchSize = options.batchSize ?? BATCH_SIZE
  const summary: MoveSummary = { found: 0, moved: 0, left: 0, kept: 0, attached: {}, failed: 0 }
  const projection = new ApprovalRecordProjectionService()
  const keep = (instanceId: string, attached: Attached): void => {
    summary.kept += 1
    for (const [kind, n] of Object.entries(attached)) summary.attached[kind] = (summary.attached[kind] ?? 0) + n
    options.log?.(`approval ${instanceId} stays where it is: ${describeAttached(attached)}`)
  }
  const move = async (instanceId: string): Promise<void> => {
    let attached: Attached | null = null
    try {
      const outcome = await projection.reconcile(instanceId, async (client) => {
        attached = await vacate(client, instanceId)
        return attached === null
      })
      if (outcome.status === 'projected') summary.moved += 1
      else if (attached) keep(instanceId, attached)
      else summary.left += 1
    } catch (error) {
      summary.failed += 1
      options.log?.(`approval ${instanceId} not moved: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  let after = options.after ?? ''
  for (let more = true; more;) {
    const rows = await misplacedRows(after, batchSize)
    summary.found += rows.length
    summary.left += rows.filter((row) => !row.movable).length
    const movable = rows.filter((row) => row.movable)
    if (options.apply) {
      for (const row of movable) await move(row.instance_id)
    } else {
      const attached = await attachedTo((sql, params) => db.query(sql, params), movable.map((row) => row.record_id))
      for (const row of movable) if (attached.has(row.record_id)) keep(row.instance_id, attached.get(row.record_id)!)
    }
    more = rows.length === batchSize
    if (more) {
      after = rows[rows.length - 1]!.instance_id
      options.log?.(`${summary.found} row(s) so far; to go on from here: --after ${after}`)
    }
  }
  return summary
}

async function main(): Promise<void> {
  const args = process.argv.slice(2)
  const apply = args.includes('--apply')
  const rest = args.filter((arg) => arg !== '--apply')
  if (rest.length > 0 && (rest.length !== 2 || rest[0] !== '--after' || !rest[1])) {
    throw new Error('The options are --apply and --after <approval id>')
  }
  try {
    const { found, moved, left, kept, attached, failed } = await moveApprovalProjectionRows(
      { apply, after: rest[1], log: (message) => console.log(message) },
    )
    console.log(
      `${apply ? '' : '[dry-run] '}${found} row(s) in a base or sheet that is not their approval's: `
      + `${apply ? `${moved} moved` : `${found - left - kept} to move`}, ${left} without one to go to, `
      + `${kept} kept for what hangs on them${kept > 0 ? ` (${describeAttached(attached)})` : ''}, ${failed} failed`,
    )
    if (failed > 0) process.exitCode = 1
  } finally {
    await pool?.end()
  }
}

// Importing this module (a test does) must not start it.
if (process.argv[1]?.includes('move-approval-projection-rows')) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : String(error))
    process.exitCode = 1
  })
}
