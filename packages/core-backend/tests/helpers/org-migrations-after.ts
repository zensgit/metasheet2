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

export interface OrgMigration {
  down(db: Kysely<unknown>): Promise<void>
}

const NEWEST_FIRST: ReadonlyArray<readonly [stamp: string, migration: OrgMigration]> = [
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
