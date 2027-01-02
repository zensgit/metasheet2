/**
 * What a refused request must not have touched beside the rows its case names: every audit, event, delivery and log table
 * that says which organization a row is of, read as that organization's rows. Tables without such a column are not seen.
 */
import type { MultiOrgFixture, ObjectSet } from '../../helpers/multi-org-fixture'

const NAMES = '(audit|event|deliver|notification|outbox|ledger|histor|activit|_logs?$)'
const found = new WeakMap<MultiOrgFixture, Promise<string>>()

function statement(fx: MultiOrgFixture): Promise<string> {
  const known = found.get(fx) ?? (async () => {
    const { rows } = await fx.db.query(`SELECT c.table_name AS name, min(c.column_name) AS col
      FROM information_schema.columns c JOIN information_schema.tables t USING (table_schema, table_name)
      WHERE c.table_schema = 'public' AND t.table_type = 'BASE TABLE' AND c.column_name IN ('org_id', 'tenant_id')
        AND c.table_name ~ $1 GROUP BY c.table_name ORDER BY 1`, [NAMES])
    if (!rows.length) throw new Error('no audit or event table found: the side check would see nothing')
    return (rows as Array<{ name: string; col: string }>).map(({ name, col }) => `SELECT '${name}' AS name,
      count(*)::text || ':' || md5(coalesce(string_agg(md5(t::text), '' ORDER BY md5(t::text)), '')) AS state
      FROM public."${name}" t WHERE t."${col}"::text = $1`).join(' UNION ALL ')
  })()
  found.set(fx, known)
  return known
}

export const orgOfSet = (fx: MultiOrgFixture, set: ObjectSet): string => (set === 'b' ? fx.orgs.b : fx.orgs.a)

export async function sideRows(fx: MultiOrgFixture, org: string): Promise<Record<string, string>> {
  const { rows } = await fx.db.query(await statement(fx), [org])
  return Object.fromEntries((rows as Array<{ name: string; state: string }>).map(row => [row.name, row.state]))
}

export const changed = (before: Record<string, string>, after: Record<string, string>): string[] =>
  Object.keys(after).filter(name => before[name] !== after[name])
