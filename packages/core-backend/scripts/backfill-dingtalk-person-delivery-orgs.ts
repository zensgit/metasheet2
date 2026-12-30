/**
 * Names the organization of the recorded DingTalk personal deliveries that name none: that of the bases their rule and
 * their record are on, or of the one that is left, else the only organization there is.
 *   - unresolved: neither is left. The delivery stays empty.
 *   - disputed: the rule is in one organization and the record in another, and nothing says which of them moved. Both are
 *     noted in org_backfill_evidence, so the delivery stays empty in every later run as well, whichever of the two is
 *     deleted meanwhile, until somebody decides it before isolation is enforced: with a row of level `disposition` there,
 *     which the next run applies, or with UPDATE … SET org_id.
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
import { DELIVERY_ORG, DELIVERY_ORG_DISPUTED, DELIVERY_ORG_SOURCES } from '../src/db/migrations/zzzz20261229234000_dingtalk_person_delivery_org'

const APPLY = `, changed AS (
    UPDATE dingtalk_person_deliveries d SET org_id = r.target
      FROM resolved r
     WHERE d.id = r.id AND r.target IS NOT NULL AND d.org_id IS NULL
    RETURNING d.id
  ), noted_now AS (
    INSERT INTO org_backfill_evidence (table_name, row_id, org_id, source, noted_by)
    SELECT 'dingtalk_person_deliveries', r.id, side.org_id, side.source, 'backfill:person-deliveries'
      FROM resolved r CROSS JOIN LATERAL (VALUES ('rule', r.by_rule), ('record', r.by_record)) side (source, org_id)
     WHERE r.disputed AND r.org_id IS NULL AND r.by_rule <> r.by_record
    ON CONFLICT DO NOTHING
  )`

interface BackfillTotals { eligible: number; updated: number; conflicting: number; disputed: number; unresolved: number }

export async function backfillDingTalkPersonDeliveryOrgs(
  pool: Pool,
  { apply = false, batchSize = 250 }: { apply?: boolean; batchSize?: number } = {},
): Promise<BackfillTotals> {
  const statement = `WITH batch AS (
    SELECT id, org_id, automation_rule_id, record_id FROM dingtalk_person_deliveries
     WHERE ($1::text IS NULL OR id > $1) ORDER BY id LIMIT $2
  ), resolved AS (
    SELECT d.id, d.org_id, rule_base.org_id AS by_rule, record_base.org_id AS by_record,
           ${DELIVERY_ORG_DISPUTED} AS disputed, ${DELIVERY_ORG} AS target
      FROM batch d ${DELIVERY_ORG_SOURCES}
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
