/**
 * The migrations that build on the organization registry, newest first. Several of them wrap the same
 * `mo.mo_scoped_table_blockers()`, so a suite that needs an older schema takes the later ones back in exactly this
 * order. A new migration that extends the registry, or refers to what one of these created, adds its line here.
 */
import { setTimeout as after } from 'node:timers/promises'
import { sql, type Kysely } from 'kysely'
import { expect } from 'vitest'
import * as homeOrganization from '../../src/db/migrations/zzzz20261223220000_org_home_organization'
import * as bases from '../../src/db/migrations/zzzz20261229230000_org_multitable_bases'
import * as memberGroups from '../../src/db/migrations/zzzz20261229231000_org_member_groups'
import * as rootTables from '../../src/db/migrations/zzzz20261229232000_org_root_tables'
import * as apiTokens from '../../src/db/migrations/zzzz20261229233000_org_api_tokens'
import * as personDeliveries from '../../src/db/migrations/zzzz20261229234000_dingtalk_person_delivery_org'
import * as auditAndFiles from '../../src/db/migrations/zzzz20261229235000_audit_files_org'
import * as roleOrganizations from '../../src/db/migrations/zzzz20261229236000_role_home_org'
import * as webhooks from '../../src/db/migrations/zzzz20261229237000_org_webhooks'
import * as approvals from '../../src/db/migrations/zzzz20261229238000_org_approvals'
import * as projectionBases from '../../src/db/migrations/zzzz20261229239000_approval_projection_bases'
import * as remainingColumns from '../../src/db/migrations/zzzz20261229245000_org_remaining_columns'

export interface OrgMigration {
  down(db: Kysely<unknown>): Promise<void>
}

const NEWEST_FIRST: ReadonlyArray<readonly [stamp: string, migration: OrgMigration]> = [
  ['20261229245000', remainingColumns],
  ['20261229239000', projectionBases],
  ['20261229238000', approvals],
  ['20261229237000', webhooks],
  ['20261229236000', roleOrganizations],
  ['20261229235000', auditAndFiles],
  ['20261229234000', personDeliveries],
  ['20261229233000', apiTokens],
  ['20261229232000', rootTables],
  ['20261229231000', memberGroups],
  ['20261229230000', bases],
  ['20261223220000', homeOrganization],
]

/** The migrations later than the one with this time stamp (the digits after `zzzz` in its name), newest first. */
export function orgMigrationsAfter(stamp: string): OrgMigration[] {
  return NEWEST_FIRST.filter(([later]) => later > stamp).map(([, migration]) => migration)
}

type BothWays = OrgMigration & { up(db: Kysely<unknown>): Promise<void> }

/**
 * One migration that goes back and comes again while the later ones stay, each time in a transaction of its own. Going
 * back drops the outermost `mo.mo_scoped_table_blockers()`, so that one is put back at the end.
 */
export function orgMigrationAlone(db: Kysely<unknown>, migration: BothWays) {
  let outermost = ''
  const takeBack = () => db.transaction().execute(async trx => {
    const { rows } = await sql<{ text: string }>`
      SELECT pg_get_functiondef('mo.mo_scoped_table_blockers()'::regprocedure) AS text`.execute(trx)
    outermost = rows[0]!.text
    await migration.down(trx)
  })
  const apply = () => db.transaction().execute(async trx => {
    await migration.up(trx)
    await sql.raw(outermost).execute(trx)
  })
  return { takeBack, apply }
}

/**
 * Behind an ALTER that waits, every reader of the table waits too. So the migration gives up when another transaction
 * keeps the table, in both directions, and the time limits it sets end with it.
 */
export async function expectMigrationGivesUp(db: Kysely<unknown>, migration: BothWays, table: string): Promise<void> {
  const { takeBack, apply } = orgMigrationAlone(db, migration)
  const behindReader = (step: () => Promise<void>) => db.transaction().execute(async reader => {
    await sql`SELECT 1 FROM ${sql.table(table)}`.execute(reader)
    const ended = step().then(() => 'done', (error: { code?: string }) => error.code)
    return Promise.race([ended, after(15_000, 'still waiting', { ref: false })])
  })
  expect(await behindReader(takeBack)).toBe('55P03')
  await takeBack()
  expect(await behindReader(apply)).toBe('55P03')
  await apply()
  await db.transaction().execute(async trx => {
    await sql`SAVEPOINT seeded`.execute(trx)
    await sql`SELECT set_config('lock_timeout', '7s', true), set_config('statement_timeout', '7min', true)`.execute(trx)
    await migration.down(trx)
    await migration.up(trx)
    expect((await sql`SELECT current_setting('lock_timeout') AS lock, current_setting('statement_timeout') AS statement`
      .execute(trx)).rows).toEqual([{ lock: '7s', statement: '7min' }])
    await sql`ROLLBACK TO seeded`.execute(trx)
  })
}

/**
 * Going back is refused in the words of its reason, and what was assigned stays: the data is latched, a switch has left
 * its initial mode, or the ownership of a row was decided. Each state is the only thing that changed.
 */
export async function expectDownRefused(
  db: Kysely<unknown>, migration: OrgMigration, name: string, noted: { table: string; migration: string },
): Promise<void> {
  const evidence = (level: string, by: string) => sql`INSERT INTO org_backfill_evidence (table_name, row_id, org_id, source, level, noted_by)
    VALUES (${noted.table}, 'decided', 'default', 'review', ${level}, ${by})`
  const mode = (rule: string, value: string) => sql`UPDATE org_isolation_rules SET mode = ${value}, changed_by = 'test' WHERE rule = ${rule}`
  const states = [
    [mode('multi_org_data', 'latched'), 'multi-organization data is latched'],
    [mode('registry', 'closed'), 'a switch has left its initial mode'],
    ...['single_home', 'isolation', 'directory_sources'].map(rule => [mode(rule, 'enforcing'), 'a switch has left its initial mode'] as const),
    [evidence('disposition', `migration:${noted.migration}`), 'ownership decisions exist'],
    [evidence('direct', 'test'), 'ownership decisions exist'],
  ] as const
  const answers: string[] = []
  await db.transaction().execute(async trx => {
    const scoped = async () => (await sql`SELECT table_name FROM org_scoped_tables WHERE table_name = ${noted.table}`.execute(trx)).rows
    await sql`SAVEPOINT untouched`.execute(trx)
    for (const [state] of states) {
      // The switches guard each other; only the way back is asked here.
      await sql`SET LOCAL session_replication_role = replica`.execute(trx)
      await state.execute(trx)
      await sql`SET LOCAL session_replication_role = origin`.execute(trx)
      await sql`SAVEPOINT moved`.execute(trx)
      answers.push(await migration.down(trx).then(() => 'went back', (error: { code?: string; message: string }) => `${error.code} ${error.message}`))
      await sql`ROLLBACK TO moved`.execute(trx)
      expect(await scoped()).toEqual([{ table_name: noted.table }])
      await sql`ROLLBACK TO untouched`.execute(trx)
    }
  })
  expect(answers).toEqual(states.map(([, reason]) => `55000 ${name} down refused: ${reason}`))
}
