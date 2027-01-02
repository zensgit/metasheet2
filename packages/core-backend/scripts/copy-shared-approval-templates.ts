/**
 * Gives every organization a template of its own where approvals of several organizations stand under one. Attribution
 * leaves such a template without an organization and counts it, and isolation cannot be enforced while it exists.
 *
 * One organization keeps the template: the one it was attributed to, else the one with most approvals under it. Each
 * other one gets a copy with all versions and published definitions, and its approvals are pointed to the copy. What
 * repeats the template of an approval follows the approval; template groups and delegations limited to the template
 * follow their organization. The numbers of the approvals, their forms and their history stay as they are.
 *
 * Configuration is not changed: an automation rule, the workflow settings of a table or an open hand-off keeps the
 * template it names. Those of an organization that got a copy are listed, for somebody to choose the copy there. What
 * they start before that stands under the kept template again, and another run then makes another copy.
 *
 * A dry run unless --apply is given. Each template is one transaction, during which it can be neither used nor changed.
 *
 * DATABASE_URL names the database. In a source tree and in an installed package:
 *   pnpm --filter @metasheet/core-backend exec tsx scripts/copy-shared-approval-templates.ts [--apply]
 *   node packages/core-backend/dist/scripts/copy-shared-approval-templates.js [--apply]
 */
import { randomBytes, randomUUID } from 'node:crypto'
import type { Pool, PoolClient } from 'pg'
import { REPEAT_APPROVAL_BACKFILL } from '../src/db/migrations/zzzz20261229238000_org_approvals'

type Db = Pick<PoolClient, 'query'>
/** A copy to be made: `org` has `approvals` under the template `id`, which stays with `keeper`. */
type Share = { id: string; key: string; keeper: string; org: string; approvals: number }

export type CopySummary = { templates: number; copies: number; approvals: number }

const SHARES = `
  SELECT id::text AS id, key, keeper, org, approvals
    FROM (SELECT u.*, COALESCE(u.owner, first_value(u.org) OVER (PARTITION BY u.id ORDER BY u.approvals DESC, u.org COLLATE "C")) AS keeper
            FROM (SELECT t.id, t.key, COALESCE(v.org_id, t.org_id) AS owner, i.org_id AS org, count(*)::int AS approvals
                    FROM approval_templates t JOIN approval_instances i ON i.template_id = t.id
                    LEFT JOIN org_backfill_verdict v ON v.table_name = 'approval_templates' AND v.row_id = t.id::text
                                                    AND v.verdict = 'assigned'
                   WHERE t.org_attribution <> 'system' AND i.org_id IS NOT NULL AND ($1::uuid IS NULL OR t.id = $1)
                   GROUP BY t.id, v.org_id, i.org_id) u) k
   WHERE org <> keeper
   ORDER BY key, org COLLATE "C"`

const CONFIGURED = `
  SELECT 'automation rule ' || r.id AS place
    FROM automation_rules r JOIN meta_sheets s ON s.id = r.sheet_id JOIN meta_bases b ON b.id = s.base_id
   WHERE b.org_id = $2 AND concat(r.trigger_config, r.action_config, r.actions) LIKE '%' || $1 || '%'
  UNION ALL
  SELECT 'workflow settings of table ' || c.sheet_id
    FROM (SELECT sheet_id, workflow AS settings FROM multitable_batch_result_configs
          UNION ALL SELECT sheet_id, links FROM multitable_batch_workflow_links) c
    JOIN meta_sheets s ON s.id = c.sheet_id JOIN meta_bases b ON b.id = s.base_id
   WHERE b.org_id = $2 AND c.settings::text LIKE '%' || $1 || '%'
  UNION ALL
  SELECT 'open hand-off ' || h.id FROM stock_prep_row_handoffs h
   WHERE h.tenant_id = $2 AND h.status = 'open' AND concat(h.steps, h.completion_cc) LIKE '%' || $1 || '%'
   ORDER BY 1`

/** Old and new ids as two parallel arrays, from parameter `n` on. */
const pairs = (n: number): string => `unnest($${n}::uuid[], $${n + 1}::uuid[]) m(old_id, new_id)`
const renewed = (n: number, column: string): string => `(SELECT m.new_id FROM ${pairs(n)} WHERE m.old_id = ${column})`

/** Rows that repeat the template of an approval, by the column that names the approval. */
const FOLLOWING: readonly string[] = [
  `UPDATE approval_metrics r SET template_id = i.template_id
     FROM approval_instances i WHERE i.id = r.instance_id AND i.template_id = $2 AND r.template_id = $1`,
  `UPDATE dingtalk_todo_mirrors r SET template_id = i.template_id::text
     FROM approval_instances i WHERE i.id = r.instance_id AND i.template_id = $2 AND r.template_id = $1::uuid::text`,
  `UPDATE multitable_record_approval_submissions r SET template_id = i.template_id::text
     FROM approval_instances i WHERE i.id = r.approval_instance_id AND i.template_id = $2 AND r.template_id = $1::uuid::text`,
  `UPDATE multitable_automation_approval_bridges r SET approval_template_id = i.template_id::text,
          approval_published_definition_id = CASE WHEN r.approval_published_definition_id IS NOT NULL THEN i.published_definition_id::text END
     FROM approval_instances i WHERE i.id = r.approval_instance_id AND i.template_id = $2 AND r.approval_template_id = $1::uuid::text`,
  `UPDATE stock_prep_row_handoff_flows r SET template_id = i.template_id, template_version_id = i.template_version_id,
          published_definition_id = i.published_definition_id
     FROM approval_instances i WHERE i.id = r.instance_id AND i.template_id = $2 AND r.template_id = $1`,
]

async function copyFor(client: Db, { id, key, org }: Share): Promise<void> {
  const copy = randomUUID()
  const renew = async (table: string): Promise<[string[], string[]]> => {
    const { rows } = await client.query<{ id: string }>(`SELECT id FROM ${table} WHERE template_id = $1`, [id])
    return [rows.map(row => row.id), rows.map(() => randomUUID())]
  }
  const versions = await renew('approval_template_versions')
  const definitions = await renew('approval_published_definitions')

  // Attributed further down: a closed organization cannot get a new template, but the approvals it has need one.
  await client.query(
    `INSERT INTO approval_templates (id, key, name, description, category, status, visibility_scope, sla_hours, created_at, updated_at)
     SELECT $2, $3, name, description, category, status, visibility_scope, sla_hours, created_at, updated_at
       FROM approval_templates WHERE id = $1`,
    [id, copy, `${key}_copy_${randomBytes(4).toString('hex')}`],
  )
  await client.query(
    `INSERT INTO approval_template_versions
       (id, template_id, version, status, form_schema, approval_graph, publish_note, restored_from_version_id, created_at, updated_at)
     SELECT m.new_id, $1, v.version, v.status, v.form_schema, v.approval_graph, v.publish_note,
            ${renewed(2, 'v.restored_from_version_id')}, v.created_at, v.updated_at
       FROM ${pairs(2)} JOIN approval_template_versions v ON v.id = m.old_id`,
    [copy, ...versions],
  )
  await client.query(
    `INSERT INTO approval_published_definitions
       (id, template_id, template_version_id, runtime_graph, is_active, published_at, created_at, updated_at)
     SELECT m.new_id, $1, ${renewed(4, 'd.template_version_id')}, d.runtime_graph, d.is_active, d.published_at, d.created_at, d.updated_at
       FROM ${pairs(2)} JOIN approval_published_definitions d ON d.id = m.old_id`,
    [copy, ...definitions, ...versions],
  )
  await client.query(
    `UPDATE approval_templates c SET org_id = $3, org_attribution = 'org',
            active_version_id = ${renewed(4, 't.active_version_id')}, latest_version_id = ${renewed(4, 't.latest_version_id')}
       FROM approval_templates t WHERE t.id = $1 AND c.id = $2`,
    [id, copy, org, ...versions],
  )

  await client.query(
    `UPDATE approval_instances i SET template_id = $2,
            template_version_id = COALESCE(${renewed(4, 'i.template_version_id')}, i.template_version_id),
            published_definition_id = COALESCE(${renewed(6, 'i.published_definition_id')}, i.published_definition_id),
            subject_snapshot = CASE WHEN i.subject_snapshot ->> 'templateId' = $1::uuid::text
              THEN jsonb_set(i.subject_snapshot, '{templateId}', to_jsonb($2::uuid::text)) ELSE i.subject_snapshot END
      WHERE i.template_id = $1 AND i.org_id = $3`,
    [id, copy, org, ...versions, ...definitions],
  )
  for (const statement of FOLLOWING) await client.query(statement, [id, copy])

  // The record of a grouping run refers to the link, and is what undoes the run: it is moved before the old link goes.
  await client.query(
    `INSERT INTO approval_template_group_links (org_id, template_id, group_id, linked_by, linked_at, unlinked_at)
     SELECT org_id, $2, group_id, linked_by, linked_at, unlinked_at
       FROM approval_template_group_links WHERE template_id = $1 AND org_id = $3`,
    [id, copy, org],
  )
  await client.query(
    'UPDATE approval_template_group_backfill_batch_links SET template_id = $2 WHERE template_id = $1 AND org_id = $3',
    [id, copy, org],
  )
  await client.query('DELETE FROM approval_template_group_links WHERE template_id = $1 AND org_id = $2', [id, org])
  await client.query(
    'UPDATE approval_delegations SET scope_template_id = $2::uuid::text WHERE scope_template_id = $1::uuid::text AND org_id = $3',
    [id, copy, org],
  )
}

async function divide(client: Db, id: string): Promise<Share[]> {
  // Whoever starts an approval holds its template until the approval is stored.
  await client.query('SELECT 1 FROM approval_templates WHERE id = $1 FOR UPDATE', [id])
  const { rows: shares } = await client.query<Share>(SHARES, [id])
  for (const share of shares) await copyFor(client, share)
  if (shares[0]) {
    const { keeper } = shares[0]
    await client.query(
      `INSERT INTO org_backfill_evidence (table_name, row_id, org_id, source, level, noted_by)
       VALUES ('approval_templates', $1, $2, 'kept_by', 'disposition', 'command:copy-shared-approval-templates')
       ON CONFLICT DO NOTHING`,
      [id, keeper],
    )
    await client.query(
      `UPDATE approval_templates SET org_id = $2, org_attribution = 'org' WHERE id = $1 AND org_id IS DISTINCT FROM $2`,
      [id, keeper],
    )
  }
  return shares
}

async function inTransaction<T>(pool: Pick<Pool, 'connect'>, run: (client: Db) => Promise<T>): Promise<T> {
  const client = await pool.connect()
  try {
    await client.query('BEGIN')
    const result = await run(client)
    await client.query('COMMIT')
    return result
  } catch (error) {
    await client.query('ROLLBACK')
    throw error
  } finally {
    client.release()
  }
}

export async function copySharedApprovalTemplates(
  pool: Pick<Pool, 'query' | 'connect'>,
  { apply, log = () => undefined }: { apply: boolean; log?: (message: string) => void },
): Promise<CopySummary> {
  const summary: CopySummary = { templates: 0, copies: 0, approvals: 0 }
  const { rows: planned } = await pool.query<Share>(SHARES, [null])
  for (const id of new Set(planned.map(share => share.id))) {
    const shares = apply ? await inTransaction(pool, client => divide(client, id)) : planned.filter(share => share.id === id)
    if (shares.length) summary.templates += 1
    for (const { key, keeper, org, approvals } of shares) {
      summary.copies += 1
      summary.approvals += approvals
      log(`${apply ? '[apply]' : '[dry-run]'} ${key}: stays with ${keeper}, ${org} ${apply ? 'has' : 'would get'} a copy with ${approvals} approval(s)`)
      const { rows: places } = await pool.query<{ place: string }>(CONFIGURED, [id, org])
      if (places.length) log(`[choose the copy] ${org}, still naming ${key}: ${places.map(({ place }) => place).join(', ')}`)
    }
  }
  // An approval without an organization stays under the kept template and takes its organization.
  if (apply) await inTransaction(pool, async (client) => { for (const statement of REPEAT_APPROVAL_BACKFILL) await client.query(statement) })
  return summary
}

async function main(): Promise<void> {
  const databaseUrl = process.env.DATABASE_URL
  if (!databaseUrl) throw new Error('DATABASE_URL is required')
  const apply = process.argv.includes('--apply')
  const { default: pg } = await import('pg')
  const pool: Pool = new pg.Pool({ connectionString: databaseUrl, max: 2 })
  if (!apply) console.log('[dry-run] no rows will be written — pass --apply to write')
  try {
    const { templates, copies, approvals } = await copySharedApprovalTemplates(pool, { apply, log: message => console.log(message) })
    console.log(`${apply ? '' : '[dry-run] '}done: ${templates} template(s) of several organizations, `
      + `${copies} ${apply ? 'copies made' : 'copies to make'}, ${approvals} approval(s) ${apply ? 'moved' : 'to move'}`)
  } finally {
    await pool.end()
  }
}

// Importing this module (a test does) must not start it.
if (process.argv[1]?.includes('copy-shared-approval-templates')) {
  main().catch((error) => {
    console.error('copy failed:', error instanceof Error ? error.message : String(error))
    process.exit(1)
  })
}
