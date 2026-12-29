/**
 * Names the organization of the recorded DingTalk personal deliveries: that of the base their rule is on, else that of
 * the base their record is on. A delivery with neither left stays empty and is counted.
 *
 * From packages/core-backend:
 *   tsx scripts/backfill-dingtalk-person-delivery-orgs.ts [--apply]
 *   node dist/scripts/backfill-dingtalk-person-delivery-orgs.js [--apply]     (an installed package)
 * Without --apply nothing is written. Each batch is a transaction of its own and a run can be repeated. The last run
 * belongs right before isolation is enforced, which freezes the column.
 */
import { Pool } from 'pg'

const APPLY = `, changed AS (
    UPDATE dingtalk_person_deliveries d SET org_id = r.target
      FROM resolved r
     WHERE d.id = r.id AND r.target IS NOT NULL AND d.org_id IS DISTINCT FROM r.target
    RETURNING d.id
  )`

export async function backfillDingTalkPersonDeliveryOrgs(
  pool: Pool,
  { apply = false, batchSize = 250 }: { apply?: boolean; batchSize?: number } = {},
): Promise<{ eligible: number; updated: number; unresolved: number }> {
  const statement = `WITH batch AS (
    SELECT id, org_id, automation_rule_id, record_id FROM dingtalk_person_deliveries
     WHERE ($1::text IS NULL OR id > $1) ORDER BY id LIMIT $2
  ), resolved AS (
    SELECT d.id, d.org_id, COALESCE(rule_base.org_id, record_base.org_id) AS target
      FROM batch d
      LEFT JOIN automation_rules rule ON rule.id = d.automation_rule_id
      LEFT JOIN meta_sheets rule_sheet ON rule_sheet.id = rule.sheet_id
      LEFT JOIN meta_bases rule_base ON rule_base.id = rule_sheet.base_id
      LEFT JOIN meta_records record ON record.id = d.record_id
      LEFT JOIN meta_sheets record_sheet ON record_sheet.id = record.sheet_id
      LEFT JOIN meta_bases record_base ON record_base.id = record_sheet.base_id
  )${apply ? APPLY : ''}
  SELECT (SELECT max(id) FROM batch) AS cursor,
         count(*) FILTER (WHERE target IS NOT NULL AND org_id IS DISTINCT FROM target)::int AS eligible,
         count(*) FILTER (WHERE target IS NULL AND org_id IS NULL)::int AS unresolved,
         ${apply ? '(SELECT count(*)::int FROM changed)' : '0'} AS updated
    FROM resolved`
  const totals = { eligible: 0, updated: 0, unresolved: 0 }
  let cursor: string | null = null
  for (;;) {
    const { rows } = await pool.query<{ cursor: string | null; eligible: number; updated: number; unresolved: number }>(
      statement, [cursor, batchSize],
    )
    const row = rows[0]!
    if (row.cursor === null) return totals
    cursor = row.cursor
    totals.eligible += row.eligible
    totals.updated += row.updated
    totals.unresolved += row.unresolved
  }
}

async function main(): Promise<void> {
  const args = process.argv.slice(2)
  if (args.some(arg => arg !== '--apply')) throw new Error('The only argument is --apply')
  if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL is required')
  const apply = args.length > 0
  const pool = new Pool({ connectionString: process.env.DATABASE_URL, max: 1 })
  try {
    console.log(JSON.stringify({ apply, ...await backfillDingTalkPersonDeliveryOrgs(pool, { apply }) }))
  } finally {
    await pool.end()
  }
}

// Not when the function is imported.
if (process.argv[1]?.includes('backfill-dingtalk-person-delivery-orgs')) {
  main().catch((error: Error & { code?: string }) => {
    // The text of a connection error can name the host.
    console.error('The organizations of the deliveries were not filled:', error.code ?? error.message)
    process.exitCode = 1
  })
}
