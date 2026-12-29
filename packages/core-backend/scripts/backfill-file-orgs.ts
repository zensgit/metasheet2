/**
 * From packages/core-backend: tsx scripts/backfill-file-orgs.ts [--apply], or in an installed package
 * node dist/scripts/backfill-file-orgs.js [--apply]. Without --apply nothing is written.
 * Each statement commits one batch. Restarting skips settled rows, including past an orphan.
 *
 * While there is one organization, every file is its. Apply it then: with a second one, a file whose uploader has been
 * in both stays without an organization until somebody decides.
 */
import { Pool } from 'pg'

const APPLY = `, changed AS (
  UPDATE files f SET org_id = r.target
    FROM resolved r
   WHERE f.id = r.id AND f.org_id IS NOT DISTINCT FROM r.org_id
     AND r.target IS NOT NULL AND f.org_id IS DISTINCT FROM r.target
  RETURNING f.id, f.org_id, r.source
), evidence AS (
  INSERT INTO org_backfill_evidence (table_name, row_id, org_id, source, noted_by)
  SELECT 'files', id, org_id, source, 'backfill:files' FROM changed WHERE source IS NOT NULL
  ON CONFLICT DO NOTHING
)`

export async function backfillFileOrgs(
  pool: Pool,
  { apply = false, batchSize = 250 }: { apply?: boolean; batchSize?: number } = {},
): Promise<{ eligible: number; updated: number; unresolved: number }> {
  if (!Number.isSafeInteger(batchSize) || batchSize < 1) throw new RangeError('Invalid batch size')
  const totals = { eligible: 0, updated: 0, unresolved: 0 }
  let cursor: string | null = null
  // storage_file_id and the home user_id are unique. Use one source only. A recorded verdict,
  // including a conflict or an explicit disposition, takes priority over automatic attribution.
  // The home is where the uploader is today. It says nothing about the files of somebody who has been elsewhere, nor
  // about a file in a sheet: that one waits for the organization of its base.
  const statement = `WITH batch AS (
      SELECT id, owner_id, org_id FROM files
      WHERE ($1::text IS NULL OR id > $1) ORDER BY id LIMIT $2
    ), resolved AS (
      SELECT f.id, f.org_id,
        CASE WHEN v.verdict IS NOT NULL THEN v.org_id ELSE COALESCE(o.org_id, b.org_id, h.org_id) END AS target,
        CASE WHEN v.verdict IS NOT NULL THEN NULL
             WHEN o.org_id IS NOT NULL THEN 'single_org'
             WHEN b.org_id IS NOT NULL THEN 'attachment_sheet' ELSE 'owner_home' END AS source
      FROM batch f
      LEFT JOIN (SELECT min(org_id) AS org_id FROM orgs HAVING count(*) = 1) o ON true
      LEFT JOIN multitable_attachments a ON a.storage_file_id = f.id
      LEFT JOIN meta_sheets s ON s.id = a.sheet_id
      LEFT JOIN meta_bases b ON b.id = s.base_id
      LEFT JOIN user_home_org h ON h.user_id = f.owner_id AND f.owner_id <> 'anonymous' AND a.id IS NULL
        AND NOT EXISTS (SELECT 1 FROM user_orgs m WHERE m.user_id = h.user_id AND m.org_id <> h.org_id)
      LEFT JOIN LATERAL (
        SELECT verdict, org_id FROM org_backfill_verdict WHERE table_name = 'files' AND row_id = f.id
      ) v ON true
      WHERE f.org_id IS NULL OR v.verdict IS NOT NULL
    )${apply ? APPLY : ''}
    SELECT (SELECT max(id) FROM batch) AS cursor,
      count(*) FILTER (WHERE target IS NOT NULL AND org_id IS DISTINCT FROM target)::int AS eligible,
      count(*) FILTER (WHERE target IS NULL)::int AS unresolved,
      ${apply ? '(SELECT count(*)::int FROM changed)' : '0'} AS updated
    FROM resolved`
  for (;;) {
    const { rows } = await pool.query<{ cursor: string | null; eligible: number; unresolved: number; updated: number }>(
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
  if (args.length > 1 || args.some(arg => arg !== '--apply' && arg !== '--dry-run')) {
    throw new Error('Expected --dry-run or --apply')
  }
  if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL is required')
  const apply = args.includes('--apply')
  const pool = new Pool({ connectionString: process.env.DATABASE_URL, max: 1 })
  try {
    console.log({ dryRun: !apply, ...await backfillFileOrgs(pool, { apply }) })
  } finally {
    await pool.end()
  }
}

if (typeof require !== 'undefined' && typeof module !== 'undefined' && require.main === module) {
  main().catch((error: { code?: string; message?: string }) => {
    // The driver's messages can name a host or a value: its code is enough.
    console.error('File organization backfill failed:', error.code ?? error.message)
    process.exitCode = 1
  })
}
