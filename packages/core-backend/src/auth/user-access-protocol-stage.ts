type Query = (sql: string, parameters?: unknown[]) => Promise<{ rows: Record<string, unknown>[] }>

export type UserAccessProtocolStage = 1 | 2

const READ_STAGE = 'SELECT stage FROM metasheet_enablement.protocol_stage_transitions ORDER BY version DESC LIMIT 1'
const PRESENCE_AND_ACCESS = `SELECT table_oid IS NOT NULL
    AND pg_catalog.has_table_privilege(table_oid, 'SELECT') AS readable
  FROM (SELECT pg_catalog.to_regclass('metasheet_enablement.protocol_stage_transitions')::oid AS table_oid) target`
const SAVE = 'SAVEPOINT metasheet_user_access_stage_read'
const ROLLBACK = 'ROLLBACK TO SAVEPOINT metasheet_user_access_stage_read'
const RELEASE = 'RELEASE SAVEPOINT metasheet_user_access_stage_read'
const CLAMP = `SELECT name, setting AS previous,
    pg_catalog.set_config(name, LEAST($1::int, NULLIF(setting::int, 0))::text, true)
  FROM pg_catalog.pg_settings WHERE name IN ('lock_timeout', 'statement_timeout') ORDER BY name`
const RESTORE = "SELECT pg_catalog.set_config('lock_timeout', $1, true), pg_catalog.set_config('statement_timeout', $2, true)"

function stageOf(result: Awaited<ReturnType<Query>>): UserAccessProtocolStage {
  return result.rows.length === 1 && result.rows[0].stage === 2 ? 2 : 1
}

/** Only for the writer's pre-read, using an autocommit query with the caller's read budget. */
export async function readUserAccessProtocolStageAhead(query: Query): Promise<UserAccessProtocolStage> {
  try {
    return stageOf(await query(READ_STAGE))
  } catch {
    return 1
  }
}

/** Only after the transaction's gate. An unreadable stage preserves the stronger phase-one locks. */
export async function readUserAccessProtocolStageInTransaction(
  client: { query: Query },
  timeoutMs: number,
): Promise<UserAccessProtocolStage> {
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 2_147_483_647) throw new RangeError('Invalid protocol stage read limit')
  await client.query(SAVE)
  let stage: UserAccessProtocolStage = 1
  try {
    const limits = await client.query(CLAMP, [timeoutMs])
    const lock = limits.rows.find((row) => row.name === 'lock_timeout')?.previous
    const statement = limits.rows.find((row) => row.name === 'statement_timeout')?.previous
    if (typeof lock !== 'string' || typeof statement !== 'string') throw new Error('Protocol stage read limits unavailable')
    const access = await client.query(PRESENCE_AND_ACCESS)
    if (access.rows.length === 1 && access.rows[0].readable === true) stage = stageOf(await client.query(READ_STAGE))
    await client.query(RESTORE, [lock, statement])
  } catch {
    await client.query(ROLLBACK)
    stage = 1
  }
  await client.query(RELEASE)
  return stage
}
