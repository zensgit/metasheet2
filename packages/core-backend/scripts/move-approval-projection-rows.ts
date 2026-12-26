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
 * under the same record id; what people added to it in the old base (comments, links, attachments, columns of their
 * own) does not come with it. A second run finds nothing left to move.
 *
 *   DATABASE_URL=… pnpm --filter @metasheet/core-backend exec tsx scripts/move-approval-projection-rows.ts
 *   DATABASE_URL=… MULTI_ORG_ENABLED=true pnpm --filter @metasheet/core-backend exec tsx \
 *     scripts/move-approval-projection-rows.ts --apply
 *   Deployed server: node packages/core-backend/dist/scripts/move-approval-projection-rows.js [--apply]
 */
import type { PoolClient } from 'pg'
import { pool } from '../src/db/pg'
import { ApprovalRecordProjectionService, projectionSheetIdSql } from '../src/multitable/approval-record-projection-service'
import { fenceWriterEntry } from '../src/multitable/canonical-sheet-fence'
import { isMultiOrgStrict } from '../src/org/multi-org-mode'

export interface MoveSummary {
  /** Rows that lie in another base than the one of their approval's organization, or in the sheet of another template. */
  found: number
  moved: number
  /** Of those, rows with nowhere to go: their approval has no active organization or no template. */
  left: number
  failed: number
}

/** Takes the row out of the sheet it lies in. */
async function vacate(client: PoolClient, instanceId: string): Promise<void> {
  const { rows } = await client.query<{ record_id: string; sheet_id: string | null }>(
    `SELECT p.record_id, r.sheet_id
       FROM approval_record_projection p
       LEFT JOIN meta_records r ON r.id = p.record_id
      WHERE p.instance_id = $1`,
    [instanceId],
  )
  for (const { record_id: recordId, sheet_id: sheetId } of rows) {
    if (sheetId) await fenceWriterEntry((sql, params) => client.query(sql, params), sheetId)
    await client.query('DELETE FROM meta_records WHERE id = $1', [recordId])
  }
  // With its mapping in place, an approval that has not changed since would count as projected already.
  await client.query('DELETE FROM approval_record_projection WHERE instance_id = $1', [instanceId])
}

export async function moveApprovalProjectionRows(
  options: { apply: boolean; log?: (message: string) => void },
): Promise<MoveSummary> {
  if (options.apply && !isMultiOrgStrict()) {
    throw new Error('Rows are moved in multi-organization mode only (MULTI_ORG_ENABLED=true)')
  }
  if (!pool) throw new Error('DATABASE_URL is required')
  const { rows } = await pool.query<{ instance_id: string; movable: boolean }>(
    `SELECT p.instance_id, o.org_id IS NOT NULL AND i.template_id IS NOT NULL AS movable
       FROM approval_record_projection p
       JOIN approval_instances i ON i.id = p.instance_id
       LEFT JOIN orgs o ON o.org_id = i.org_id AND o.status = 'active'
       LEFT JOIN meta_bases mapped ON mapped.id = p.base_id
       LEFT JOIN meta_records r ON r.id = p.record_id
       LEFT JOIN meta_sheets s ON s.id = r.sheet_id
       LEFT JOIN meta_bases b ON b.id = s.base_id
       CROSS JOIN LATERAL (SELECT ${projectionSheetIdSql('i')} AS sheet_id) own
      WHERE mapped.org_id IS DISTINCT FROM i.org_id
         OR (r.id IS NOT NULL AND b.org_id IS DISTINCT FROM i.org_id)
         OR p.sheet_id <> own.sheet_id OR r.sheet_id <> own.sheet_id
      ORDER BY p.instance_id`,
  )
  const summary: MoveSummary = { found: rows.length, moved: 0, left: 0, failed: 0 }
  const projection = new ApprovalRecordProjectionService()
  for (const { instance_id: instanceId, movable } of rows) {
    if (!movable) {
      summary.left += 1
      continue
    }
    if (!options.apply) continue
    try {
      const outcome = await projection.reconcile(instanceId, (client) => vacate(client, instanceId))
      if (outcome.status === 'projected') summary.moved += 1
      else summary.left += 1
    } catch (error) {
      summary.failed += 1
      options.log?.(`approval ${instanceId} not moved: ${error instanceof Error ? error.message : String(error)}`)
    }
  }
  return summary
}

async function main(): Promise<void> {
  const args = process.argv.slice(2)
  if (args.some((arg) => arg !== '--apply')) throw new Error('The only option is --apply')
  const apply = args.includes('--apply')
  try {
    const { found, moved, left, failed } = await moveApprovalProjectionRows({ apply, log: (message) => console.log(message) })
    console.log(
      `${apply ? '' : '[dry-run] '}${found} row(s) in a base or sheet that is not their approval's: `
      + `${apply ? `${moved} moved` : `${found - left} to move`}, ${left} without one to go to, ${failed} failed`,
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
