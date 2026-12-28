import { createHash } from 'node:crypto'
import { sql, type Kysely } from 'kysely'
import { MO_A2A_UP_STATEMENTS } from './zzzz20261217100000_org_registry'

// The registry migration embedded both identifier arrays when it first ran. Its ledger
// entry survives changes to _org-registry-columns, so existing databases need this repair.
// SHA-256 of pg_proc.prosrc from each historical version of the registry on main.
const PREVIOUS_BODIES = new Set([
  '847a761ef147d74400c4c6ef80c9a1d80689f137a28d2aa19a6e0bed5637e635', // #7292
  'cb3901a8241c3408155a92c2ccad0e11c0eed55acc33e52e6335ca2076ccbfcf', // #7437
  'bf29261d74045ff60a337470945327f43c054129e2b6f123154e1824ed02fb96', // #7221
])

const digest = (text: string) => createHash('sha256').update(text).digest('hex')

export async function up(db: Kysely<unknown>): Promise<void> {
  // Pin the entire trusted DDL from #7238. Never execute text taken from the target database.
  // Keep the historical arrays frozen. Later columns belong in the post-backfill
  // manifest with a separate forward migration for any additional guard coverage.
  const ddl = MO_A2A_UP_STATEMENTS.find(s => /^CREATE FUNCTION mo\.mo_scoped_table_blockers\(\)/.test(s))
  if (!ddl || digest(ddl) !== '567b5f05362de89539db77c80ed70d35125a4a68dfc36e0d97eeaf0888582a55') {
    throw new Error('ORG_SCOPED_BLOCKERS_SOURCE_CHANGED')
  }

  const { rows } = await sql<{ prosrc: string }>`
    SELECT p.prosrc FROM pg_catalog.pg_proc p
    JOIN pg_catalog.pg_language l ON l.oid = p.prolang
    WHERE p.oid = pg_catalog.to_regprocedure('mo.mo_scoped_table_blockers()')
      AND p.prokind = 'f' AND l.lanname = 'plpgsql' AND p.provolatile = 's'
      AND p.proretset AND NOT p.prosecdef AND NOT p.proleakproof AND NOT p.proisstrict
      AND p.proparallel = 'u' AND p.proconfig IS NULL AND p.prosupport = 0
      AND p.procost = 100 AND p.prorows = 1000
      AND pg_catalog.pg_get_function_result(p.oid) =
        'TABLE(table_name text, checked boolean, unattributed bigint, unresolved bigint, drift bigint)'
  `.execute(db)
  const body = rows[0]?.prosrc
  if (body && body === ddl.split('$$')[1]) return
  if (!body || !PREVIOUS_BODIES.has(digest(body))) throw new Error('ORG_SCOPED_BLOCKERS_UNRECOGNIZED')

  // Preserve the function OID, owner and grants. Leave registrations, evidence and switch rows alone.
  await sql.raw(ddl.replace(/^CREATE /, 'CREATE OR REPLACE ')).execute(db)
}

export async function down(_db: Kysely<unknown>): Promise<void> {
  // Fresh installs already had this definition. Preserve the checks on rollback
  // because the original list cannot be inferred from the ledger.
}
