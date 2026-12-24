import { sql, type Kysely } from 'kysely'

/**
 * `integration_external_systems.config.connectionOwnerId` is from now on written by the server only (iPaaS H2). Until
 * now the key was unknown, and an unknown config key was kept as sent, so a value already there says nothing about who
 * entered the credentials. Rows start without an owner; entering the credentials again gives them one.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`UPDATE integration_external_systems SET config = config - 'connectionOwnerId' WHERE config ? 'connectionOwnerId'`.execute(db)
}

/** Nothing to restore: no reader ever trusted the removed values. */
export async function down(_db: Kysely<unknown>): Promise<void> {}
