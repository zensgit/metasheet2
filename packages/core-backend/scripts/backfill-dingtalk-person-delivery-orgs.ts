/**
 * Names the organization of the recorded DingTalk personal deliveries that name none: that of the bases their rule and
 * their record are on, or of the one that is left, else the only organization there is.
 *   - unresolved: neither is left. The delivery stays empty.
 *   - disputed: the rule is in one organization and the record in another, and nothing says which of them moved. The
 *     delivery stays empty until somebody decides it (UPDATE … SET org_id, before isolation is enforced).
 *   - conflicting: it names an organization that neither its rule nor its record is in today. It keeps the one it went
 *     out for, for somebody to look at.
 * Strict mode shows a delivery without an organization to nobody.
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
     WHERE d.id = r.id AND r.target IS NOT NULL AND d.org_id IS NULL
    RETURNING d.id
  )`

interface BackfillTotals { eligible: number; updated: number; conflicting: number; disputed: number; unresolved: number }

export async function backfillDingTalkPersonDeliveryOrgs(
  pool: Pool,
  { apply = false, batchSize = 250 }: { apply?: boolean; batchSize?: number } = {},
): Promise<BackfillTotals> {
  const statement = `WITH batch AS (
    SELECT id, org_id, automation_rule_id, record_id FROM dingtalk_person_deliveries
     WHERE ($1::text IS NULL OR id > $1) ORDER BY id LIMIT $2
  ), named AS (
    SELECT d.id, d.org_id, rule_base.org_id AS by_rule, record_base.org_id AS by_record,
           COALESCE(rule_base.org_id <> record_base.org_id, false) AS disputed
      FROM batch d
      LEFT JOIN automation_rules rule ON rule.id = d.automation_rule_id
      LEFT JOIN meta_sheets rule_sheet ON rule_sheet.id = rule.sheet_id
      LEFT JOIN meta_bases rule_base ON rule_base.id = rule_sheet.base_id
      LEFT JOIN meta_records record ON record.id = d.record_id
      LEFT JOIN meta_sheets record_sheet ON record_sheet.id = record.sheet_id
      LEFT JOIN meta_bases record_base ON record_base.id = record_sheet.base_id
  ), resolved AS (
    SELECT n.*, CASE WHEN NOT n.disputed THEN COALESCE(n.by_rule, n.by_record,
        (SELECT min(org_id) FROM orgs HAVING count(*) = 1)) END AS target
      FROM named n
  )${apply ? APPLY : ''}
  SELECT (SELECT max(id) FROM batch) AS cursor,
         count(*) FILTER (WHERE target IS NOT NULL AND org_id IS NULL)::int AS eligible,
         count(*) FILTER (WHERE org_id <> target OR (disputed AND org_id NOT IN (by_rule, by_record)))::int AS conflicting,
         count(*) FILTER (WHERE disputed AND org_id IS NULL)::int AS disputed,
         count(*) FILTER (WHERE target IS NULL AND NOT disputed AND org_id IS NULL)::int AS unresolved,
         ${apply ? '(SELECT count(*)::int FROM changed)' : '0'} AS updated
    FROM resolved`
  const totals: BackfillTotals = { eligible: 0, updated: 0, conflicting: 0, disputed: 0, unresolved: 0 }
  let cursor: string | null = null
  for (;;) {
    const { rows } = await pool.query<BackfillTotals & { cursor: string | null }>(
      statement, [cursor, batchSize],
    )
    const row = rows[0]!
    if (row.cursor === null) return totals
    cursor = row.cursor
    totals.eligible += row.eligible
    totals.updated += row.updated
    totals.conflicting += row.conflicting
    totals.disputed += row.disputed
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
