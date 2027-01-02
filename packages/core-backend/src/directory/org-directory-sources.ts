/**
 * MO-A1b (ADR v5 B.2, C.1): the life cycle of a directory source, behind `MULTI_ORG_DIRECTORY_SOURCES_ENABLED`.
 *
 * The database decides; this module asks it and names the answer:
 *  - unbind (`bound -> unbound`), rebind (`unbound -> bound`), discard (delete a source that never synced, with its
 *    connections) and the `directory_sources` switch (`shadow <-> enforcing`) are commands. They answer 409
 *    `MULTI_ORG_DISABLED` unless the switch variable is exactly `'true'` (checked by the routes, before any read).
 *    Turning the variable off makes the commands unavailable and never relaxes the database: a database switched to
 *    `enforcing` stays enforcing.
 *  - every refusal is read from the driver error's SQLSTATE and constraint name, never from its text (the server's
 *    messages may not be English), and becomes a stable code (`DirectorySourceRefusedError`). The mapping also serves
 *    the connection writes and the sync entries that existed before this slice. In shadow mode the database raises
 *    none of these constraints, so those entries answer exactly as before.
 *  - a refusal of a command is decided after reading the source again: when the row changed under the command, the
 *    answer is `DIRECTORY_SOURCE_CHANGED`, not the constraint the losing statement happened to meet.
 *
 * Provider and enterprise key are compared case-folded everywhere: the local source, the enterprise held elsewhere,
 * the next free slot, the connections of a source and the run that pins it (since the A1a case-fold repair a source row
 * and a run pin store the folded spelling, and a connection hangs under its source by lower(provider), lower(corp_id)).
 *
 * Lock order of a command transaction (B.0, C.0): the switch rows (switch command only, in rule order), then the
 * connections of the source, then their runs, then the source row. Starting a sync takes the connection (`FOR SHARE`)
 * before the source row, so the two never wait on each other in opposite orders.
 */
import { query, transaction } from '../db/pg'
import { readDirectorySourcesReadinessSnapshot } from '../org/readiness'
import { IsolationRuleChangedError, IsolationRuleMissingError, switchIsolationRule, type IsolationRuleState } from '../org/isolation-rules'

export const DIRECTORY_SOURCES_SWITCH_ENV = 'MULTI_ORG_DIRECTORY_SOURCES_ENABLED'

/** Exact `'true'` only: no trim, no case folding (C.0). Read on every call. */
export function isDirectorySourceCommandsEnabled(): boolean {
  return process.env.MULTI_ORG_DIRECTORY_SOURCES_ENABLED === 'true'
}

export const MULTI_ORG_DISABLED_CODE = 'MULTI_ORG_DISABLED' as const
export const MULTI_ORG_DISABLED_MESSAGE = 'Directory source commands are not enabled on this deployment; nothing was changed.'

type RefusalStatus = 404 | 409 | 422 | 503

/** A refusal with a stable code and a fixed sentence. `details` carries ids, counts and constraint names only. */
export class DirectorySourceRefusedError extends Error {
  readonly status: RefusalStatus
  readonly code: string
  readonly details: Record<string, unknown> | undefined
  /** The constraint the database named, for a values-free log line; null when the refusal was decided here. */
  readonly constraint: string | null

  constructor(status: RefusalStatus, code: string, message: string, details?: Record<string, unknown>, constraint: string | null = null) {
    super(message)
    this.name = 'DirectorySourceRefusedError'
    this.status = status
    this.code = code
    this.details = details
    this.constraint = constraint
  }
}

interface RefusalSpec { status: RefusalStatus; code: string; message: string }

const BOUND_ELSEWHERE: RefusalSpec = { status: 409, code: 'DIRECTORY_CORP_BOUND_ELSEWHERE', message: 'This enterprise is already bound to another organization.' }
const SLOT_TAKEN: RefusalSpec = { status: 409, code: 'DIRECTORY_PROVIDER_SLOT_TAKEN', message: 'The organization already has a live directory source for this provider.' }
const SOURCE_UNBOUND: RefusalSpec = { status: 409, code: 'DIRECTORY_SOURCE_UNBOUND', message: 'The directory source of this connection is unbound.' }
const TRIPLE_IMMUTABLE: RefusalSpec = { status: 409, code: 'DIRECTORY_SOURCE_TRIPLE_IMMUTABLE', message: 'The organization, provider and enterprise of a directory connection cannot be changed.' }
const SYNC_CONNECTION_TAKEN: RefusalSpec = { status: 409, code: 'DIRECTORY_SYNC_CONNECTION_TAKEN', message: 'Another connection of this enterprise already syncs or owns its accounts.' }
const HAS_HISTORY: RefusalSpec = { status: 409, code: 'DIRECTORY_SOURCE_HAS_HISTORY', message: 'A directory source that has synced is kept.' }
const LOCAL_FIXED: RefusalSpec = { status: 409, code: 'DIRECTORY_SOURCE_LOCAL_FIXED', message: 'The local directory source cannot be unbound, rebound or discarded.' }
const EMPTY_KEY: RefusalSpec = { status: 422, code: 'DIRECTORY_SOURCE_EMPTY_KEY', message: 'A directory source needs an enterprise key.' }
const ORG_CLOSED: RefusalSpec = { status: 409, code: 'ORG_CLOSED', message: 'The organization is closed.' }
const ORG_NOT_FOUND: RefusalSpec = { status: 404, code: 'ORG_NOT_FOUND', message: 'The organization is not in the registry.' }
const LATCHED: RefusalSpec = { status: 409, code: 'DIRECTORY_SOURCES_LATCHED', message: 'Directory sources cannot return to shadow mode once multi-organization data exists.' }
const ISOLATION_DEPENDS: RefusalSpec = { status: 409, code: 'DIRECTORY_SOURCES_ISOLATION_DEPENDS', message: 'Directory sources cannot return to shadow mode while isolation is enforced.' }
const RULE_MISSING: RefusalSpec = { status: 503, code: 'DIRECTORY_SOURCES_RULE_MISSING', message: 'The directory source switch is missing from the database; nothing was changed.' }

const CHANGED: RefusalSpec = { status: 409, code: 'DIRECTORY_SOURCE_CHANGED', message: 'The directory source changed; reload before retrying.' }
const NOT_FOUND = { code: 'DIRECTORY_SOURCE_NOT_FOUND', message: 'Directory source not found.' }
const CONNECTION_LIVE: RefusalSpec = { status: 409, code: 'DIRECTORY_SOURCE_CONNECTION_LIVE', message: 'An active or sync-enabled connection still uses this directory source.' }
const SYNC_RUNNING: RefusalSpec = { status: 409, code: 'DIRECTORY_SYNC_RUNNING', message: 'A sync of this directory source is running.' }
const REFERENCED: RefusalSpec = { status: 409, code: 'DIRECTORY_SOURCE_REFERENCED', message: 'Records still refer to a connection of this directory source.' }
const NOT_READY: RefusalSpec = { status: 409, code: 'DIRECTORY_SOURCES_NOT_READY', message: 'The directory sources are not ready for enforcing mode.' }
const SWITCH_CHANGED: RefusalSpec = { status: 409, code: 'DIRECTORY_SOURCES_SWITCH_CHANGED', message: 'The directory source switch changed; reload before retrying.' }

/**
 * Constraint name -> refusal (ADR C.1 MO-A1b). The two exits of one rule share a code: the claim index and the
 * trigger both mean "held by another organization". `ods_one_slot` and `ods_triple_immutable` are the unique index and
 * the trigger behind the same two rules, reached by a direct or concurrent write.
 */
export const DIRECTORY_SOURCE_REFUSALS: Readonly<Record<string, RefusalSpec>> = Object.freeze({
  ods_tenant_one_org: BOUND_ELSEWHERE,
  ods_tenant_claim: BOUND_ELSEWHERE,
  ods_one_live_source: SLOT_TAKEN,
  ods_one_slot: SLOT_TAKEN,
  di_source_live_fk: SOURCE_UNBOUND,
  dsr_source_live_fk: SOURCE_UNBOUND,
  di_triple_immutable: TRIPLE_IMMUTABLE,
  ods_triple_immutable: TRIPLE_IMMUTABLE,
  ods_one_sync_connection: SYNC_CONNECTION_TAKEN,
  di_one_sync_connection: SYNC_CONNECTION_TAKEN,
  ods_history_kept: HAS_HISTORY,
  ods_local_bound: LOCAL_FIXED,
  ods_empty_key: EMPTY_KEY,
  org_closed: ORG_CLOSED,
  org_not_registered: ORG_NOT_FOUND,
  oir_latched: LATCHED,
  // MO-A2a: while `isolation` is enforcing the rules it stands on cannot be relaxed (not latched: it lifts with isolation).
  oir_isolation_depends: ISOLATION_DEPENDS,
  oir_missing: RULE_MISSING,
})

/** The switch guard's blockers (B.2 `mo_oir_sources_guard`), by the readiness report's key. */
export const ENFORCEMENT_BLOCKERS = Object.freeze({
  enterpriseInSeveralOrganizations: 'oir_sources_tenant_conflict',
  emptyEnterpriseKey: 'oir_sources_empty_key',
  severalSyncConnections: 'oir_sources_sync_split',
  accountsSplitAcrossConnections: 'oir_sources_owner_split',
} as const)
const BLOCKER_CONSTRAINTS: readonly string[] = Object.values(ENFORCEMENT_BLOCKERS)

/** SQLSTATEs the source rules raise: unique violation, check violation, foreign key violation. */
const RULE_SQLSTATES = new Set(['23505', '23514', '23503'])
const TENANT_FAMILY = new Set(['ods_tenant_one_org', 'ods_tenant_claim'])

type DriverError = { code?: unknown; constraint?: unknown }

/** The constraint a source rule raised, or null for any other error. */
export function directorySourceConstraintOf(error: unknown): string | null {
  if (!error || typeof error !== 'object') return null
  const { code, constraint } = error as DriverError
  if (typeof code !== 'string' || !RULE_SQLSTATES.has(code) || typeof constraint !== 'string') return null
  return constraint in DIRECTORY_SOURCE_REFUSALS || BLOCKER_CONSTRAINTS.includes(constraint) ? constraint : null
}

function refuse(spec: RefusalSpec, details?: Record<string, unknown>, constraint: string | null = null): DirectorySourceRefusedError {
  return new DirectorySourceRefusedError(spec.status, spec.code, spec.message, details, constraint)
}

/** The refusal of a source rule, mapped by constraint name alone; null for any other error. */
export function directorySourceRefusalOf(error: unknown): DirectorySourceRefusedError | null {
  const constraint = directorySourceConstraintOf(error)
  if (!constraint) return null
  if (BLOCKER_CONSTRAINTS.includes(constraint)) return refuse(NOT_READY, { blockers: [constraint] }, constraint)
  return refuse(DIRECTORY_SOURCE_REFUSALS[constraint], undefined, constraint)
}

type Queryable = { query: (sql: string, params?: unknown[]) => Promise<{ rows: Array<Record<string, unknown>> }> }
const pool: Queryable = { query: (sql, params) => query(sql, params) as Promise<{ rows: Array<Record<string, unknown>> }> }

/**
 * For a write that names an organization, provider and enterprise (a connection create or save): the refusal of a
 * source rule, decided after reading the sources again. Concurrent writers of one enterprise meet the claim index or
 * the admission trigger depending on timing, and a second spelling of an enterprise the organization itself holds
 * meets the claim index too; so the tenant family is answered from what exists now: another organization holding the
 * case-folded enterprise is `DIRECTORY_CORP_BOUND_ELSEWHERE`, otherwise the organization holds it itself
 * (`DIRECTORY_PROVIDER_SLOT_TAKEN`). Null for any other error, which the caller handles as before.
 */
export async function resolveDirectorySourceRefusal(
  error: unknown,
  target: { orgId: string; provider: string; tenantKey: string },
  reader: Queryable = pool,
): Promise<DirectorySourceRefusedError | null> {
  const refusal = directorySourceRefusalOf(error)
  if (!refusal || !refusal.constraint || !TENANT_FAMILY.has(refusal.constraint)) return refusal
  const held = await reader.query(
    `SELECT EXISTS (SELECT 1 FROM org_directory_sources
       WHERE lower(provider) = lower($2) AND lower(tenant_key) = lower($3) AND org_id <> $1) AS elsewhere`,
    [target.orgId, target.provider, target.tenantKey],
  ).catch(() => null)
  if (!held) return refusal
  return held.rows[0]?.elsewhere === true ? refusal : refuse(SLOT_TAKEN, undefined, refusal.constraint)
}

/**
 * MO-A1b per-organization connection create: the organization must be in the registry (MO-A2a `orgs`) and not closed.
 * A plain read before the write: the insert that follows is checked again by the database, which refuses a closed
 * organization under a row lock (`org_closed`). An unknown id is refused here rather than registered as `auto` by the
 * connection's registration trigger.
 */
export async function assertDirectoryConnectionOrgOpen(orgId: string, reader: Queryable = pool): Promise<void> {
  const result = await reader.query('SELECT status FROM orgs WHERE org_id = $1', [orgId])
  const status = result.rows[0]?.status
  if (status === undefined) throw refuse(ORG_NOT_FOUND)
  if (status === 'closed') throw refuse(ORG_CLOSED)
}

/**
 * Whether one of these connections of the organization may bring people in: the organization is active, and the
 * enterprise is bound to it with claim 0. A database in shadow mode also admits an enterprise that another organization
 * holds, under a higher claim. `hold`: it stays so until the transaction ends; the rows are locked in the order above, and
 * the organization last.
 */
export async function isDirectoryAdmitting(
  reader: { query: (sql: string, params?: unknown[]) => Promise<{ rows: readonly unknown[] }> },
  orgId: string,
  connectionIds: readonly string[],
  hold = false,
): Promise<boolean> {
  const result = await reader.query(
    `SELECT 1 FROM directory_integrations i
       JOIN orgs o ON o.org_id = i.org_id AND o.status = 'active'
       JOIN org_directory_sources s ON s.org_id = i.org_id AND s.provider = i.source_provider AND s.tenant_key = i.source_tenant_key
      WHERE i.org_id = $1 AND i.id = ANY($2::uuid[]) AND s.state = 'bound' AND s.tenant_claim = 0
      LIMIT 1${hold ? ' FOR SHARE OF i, s, o' : ''}`,
    [orgId, connectionIds],
  )
  return result.rows.length > 0
}

/**
 * Whether the connection is in use for giving somebody a way to sign in: it is switched on, and it admits as above. One
 * predicate for the confirmation that is made, the confirmation that is used and the link that is written; a paused
 * connection is confirmed for and written with by none of them, whether or not it still synchronizes. `hold`: it stays so
 * until the transaction ends.
 */
export async function isDirectoryConnectionInUse(
  reader: { query: (sql: string, params?: unknown[]) => Promise<{ rows: readonly unknown[] }> },
  orgId: string,
  connectionId: string,
  hold = false,
): Promise<boolean> {
  const { rows } = await reader.query(
    `SELECT 1 FROM directory_integrations
      WHERE org_id = $1 AND id = $2::uuid AND status = 'active'${hold ? ' FOR SHARE' : ''}`,
    [orgId, connectionId],
  )
  return rows.length > 0 && isDirectoryAdmitting(reader, orgId, [connectionId], hold)
}

// ---- source rows ------------------------------------------------------------------------------------------------

export interface DirectorySourceState {
  id: string
  orgId: string
  provider: string
  tenantKey: string
  state: 'bound' | 'unbound'
  slot: number | null
  claim: number
  firstSyncedAt: string | null
  revision: number
}

const SOURCE_COLUMNS = 'id, org_id, provider, tenant_key, state, slot, tenant_claim, first_synced_at, revision'

function toSource(row: Record<string, unknown>): DirectorySourceState {
  const synced = row.first_synced_at
  return {
    id: String(row.id),
    orgId: String(row.org_id),
    provider: String(row.provider),
    tenantKey: String(row.tenant_key),
    state: row.state === 'unbound' ? 'unbound' : 'bound',
    slot: row.slot == null ? null : Number(row.slot),
    claim: Number(row.tenant_claim ?? 0),
    firstSyncedAt: synced == null ? null : synced instanceof Date ? synced.toISOString() : String(synced),
    revision: Number(row.revision),
  }
}

/** The local anchor's provider, compared case-folded: stricter than `ods_local_bound`, which compares exactly. */
const isLocal = (source: DirectorySourceState): boolean => source.provider.toLowerCase() === 'local'

async function readSource(reader: Queryable, id: string, lock = false): Promise<DirectorySourceState | null> {
  const result = await reader.query(`SELECT ${SOURCE_COLUMNS} FROM org_directory_sources WHERE id = $1${lock ? ' FOR UPDATE' : ''}`, [id])
  return result.rows[0] ? toSource(result.rows[0]) : null
}

export class DirectorySourceNotFoundError extends Error {
  readonly code = NOT_FOUND.code
  constructor() {
    super(NOT_FOUND.message)
    this.name = 'DirectorySourceNotFoundError'
  }
}

function checkRevision(source: DirectorySourceState, expectedRevision: number): void {
  if (source.revision !== expectedRevision) throw refuse(CHANGED, { revision: source.revision })
}

/** The running run that pins a source (B.2 `dsr_source_live_fk`), for the refusal's details. */
async function runningRunOf(reader: Queryable, source: DirectorySourceState): Promise<{ runId: string; startedAt: string } | null> {
  const result = await reader.query(
    `SELECT id, started_at FROM directory_sync_runs
      WHERE source_org_id = $1 AND lower(source_provider) = lower($2) AND lower(source_tenant_key) = lower($3) AND status = 'running'
      ORDER BY started_at LIMIT 1`,
    [source.orgId, source.provider, source.tenantKey],
  )
  const row = result.rows[0]
  if (!row) return null
  const started = row.started_at
  return { runId: String(row.id), startedAt: started instanceof Date ? started.toISOString() : String(started) }
}

/**
 * A command's refusal, decided after the transaction rolled back: read the source again; when it changed under the
 * command (another revision, or gone), that is the answer. Otherwise the constraint decides, with `decide` naming
 * what the constraint means for this command.
 */
async function refusalAfterRollback(
  error: unknown,
  id: string,
  expectedRevision: number,
  decide: (constraint: string, source: DirectorySourceState) => Promise<DirectorySourceRefusedError | null>,
): Promise<unknown> {
  if (error instanceof DirectorySourceRefusedError || error instanceof DirectorySourceNotFoundError) return error
  const constraint = directorySourceConstraintOf(error)
  if (!constraint) return error
  const now = await readSource(pool, id).catch(() => undefined)
  if (now === undefined) return directorySourceRefusalOf(error) ?? error
  if (now === null) return new DirectorySourceNotFoundError()
  if (now.revision !== expectedRevision) return refuse(CHANGED, { revision: now.revision }, constraint)
  return (await decide(constraint, now)) ?? directorySourceRefusalOf(error) ?? error
}

export interface DirectorySourceCommandInput {
  sourceId: string
  expectedRevision: number
  actorId: string
}

export interface DirectorySourceCommandResult {
  source: DirectorySourceState
  /** False when the source already was in the requested state (nothing written). */
  changed: boolean
}

/**
 * `bound -> unbound`. The database refuses while a live connection (active or sync-enabled) hangs under the source
 * (`di_source_live_fk`) or a run of it is `running` (`dsr_source_live_fk`, answered with the run id and start time).
 * An unbound source keeps holding its enterprise (I-03).
 */
export async function unbindDirectorySource(input: DirectorySourceCommandInput): Promise<DirectorySourceCommandResult> {
  try {
    return await transaction(async (client) => {
      const source = await readSource(client, input.sourceId, true)
      if (!source) throw new DirectorySourceNotFoundError()
      if (isLocal(source)) throw refuse(LOCAL_FIXED)
      checkRevision(source, input.expectedRevision)
      if (source.state === 'unbound') return { source, changed: false }
      const updated = await client.query(
        `UPDATE org_directory_sources SET state = 'unbound', slot = NULL, updated_by = $2 WHERE id = $1 RETURNING ${SOURCE_COLUMNS}`,
        [input.sourceId, input.actorId],
      )
      return { source: toSource(updated.rows[0]), changed: true }
    })
  } catch (error) {
    throw await refusalAfterRollback(error, input.sourceId, input.expectedRevision, async (constraint, source) => {
      // Either foreign key may be the one the database checks first when a live connection and a running run both hold the
      // source; the answer must not depend on that order, so a running run is looked for in both cases and wins.
      if (constraint !== 'di_source_live_fk' && constraint !== 'dsr_source_live_fk') return null
      const run = await runningRunOf(pool, source).catch(() => null)
      if (run) return refuse(SYNC_RUNNING, run, constraint)
      return constraint === 'di_source_live_fk' ? refuse(CONNECTION_LIVE, undefined, constraint) : refuse(SYNC_RUNNING, undefined, constraint)
    })
  }
}

/**
 * `unbound -> bound`, at the next free slot of the organization and provider (case-folded, so the slot never meets
 * a case variant's). In enforcing mode the database admits only slot 0 with claim 0 and no other live source of the
 * provider (`mo_ods_admit`): a multi-enterprise organization cannot bring an enterprise back while another is live.
 */
export async function rebindDirectorySource(input: DirectorySourceCommandInput): Promise<DirectorySourceCommandResult> {
  try {
    return await transaction(async (client) => {
      const source = await readSource(client, input.sourceId, true)
      if (!source) throw new DirectorySourceNotFoundError()
      if (isLocal(source)) throw refuse(LOCAL_FIXED)
      checkRevision(source, input.expectedRevision)
      if (source.state === 'bound') return { source, changed: false }
      const updated = await client.query(
        `UPDATE org_directory_sources s SET state = 'bound', updated_by = $2,
            slot = (SELECT COALESCE(MAX(o.slot) + 1, 0)::smallint FROM org_directory_sources o
                     WHERE o.org_id = s.org_id AND lower(o.provider) = lower(s.provider))
          WHERE s.id = $1 RETURNING ${SOURCE_COLUMNS}`,
        [input.sourceId, input.actorId],
      )
      return { source: toSource(updated.rows[0]), changed: true }
    })
  } catch (error) {
    throw await refusalAfterRollback(error, input.sourceId, input.expectedRevision, async (constraint, source) => {
      if (!TENANT_FAMILY.has(constraint)) return null
      return resolveDirectorySourceRefusal(error, { orgId: source.orgId, provider: source.provider, tenantKey: source.tenantKey })
    })
  }
}

// ---- discard ----------------------------------------------------------------------------------------------------

/**
 * The only referencing rows deleted together with a discarded connection: its sync runs (a source that never synced
 * has no completed run). Pinned by the guard test; every other foreign key that references `directory_integrations`,
 * found in the system catalog at the time of the command, refuses the discard while it has a row.
 */
export const DISCARD_DELETED_WITH_CONNECTION = Object.freeze(['public.directory_sync_runs.directory_sync_runs_integration_id_fkey'])

/** How the discard treats a column that holds a connection or run id with no foreign key to it. */
export type DiscardSoftReference =
  /** Rows matching `blocksWhile` (a condition over the row, aliased `c`) still need the connection: they refuse the discard. */
  | { holds: 'connection'; blocksWhile: string; reason: string }
  /** A journal: its rows stay behind and keep the deleted id. */
  | { holds: 'connection' | 'run'; blocksWhile: null; reason: string }

/** Anything but a finished row. A `failed` one is finished unless the operator requeue can send it back to `completing`. */
const OPEN_TODO_MIRROR = `c.status NOT IN ('completed', 'superseded', 'skipped', 'outcome_unknown')
  AND (c.status <> 'failed' OR (c.redelivery_safe AND c.dingtalk_task_id IS NOT NULL))`
const LIVE_SECURITY_PROOF = `c.status = 'issued' AND c.expires_at > clock_timestamp()`

/**
 * The catalog cannot see these columns, so each is listed by hand, by table (schema `public`) and column. The guard
 * test holds the list equal to the reference manifest's columns for connections and runs that have no foreign key.
 * A count is not a foreign key: a writer that does not lock the connection row can still store the id after the count.
 *
 * Not a column, so not listed: `user_sessions.external_auth_context` `$.connectionId` may dangle. Such a session needs
 * a login grant, whose foreign key to the connection is counted, and every use of it reads the grant again.
 */
export const DISCARD_SOFT_REFERENCES: Readonly<Record<string, Readonly<Record<string, DiscardSoftReference>>>> = Object.freeze({
  directory_home_org_reviews: {
    integration_id: {
      holds: 'connection',
      blocksWhile: null,
      reason: 'the review rows of the sync (MO-A3a): the discard deletes them with the connection, so they never hold it',
    },
    last_run_id: {
      holds: 'run',
      blocksWhile: null,
      reason: 'the run that last wrote a review row (MO-A3a): deleted by the discard together with that row',
    },
  },
  dingtalk_todo_mirrors: {
    integration_id: {
      holds: 'connection',
      blocksWhile: OPEN_TODO_MIRROR,
      // The worker stores the connection before the request leaves in strict mode, with DingTalk's answer otherwise.
      reason: 'an open todo is completed with the operator and credentials of this connection',
    },
  },
  security_action_challenges: {
    connection_id: {
      holds: 'connection',
      blocksWhile: LIVE_SECURITY_PROOF,
      reason: 'an unexpired proof can still be consumed for this connection (at most 300 seconds)',
    },
    method_connection_id: {
      holds: 'connection',
      blocksWhile: LIVE_SECURITY_PROOF,
      reason: 'an unexpired proof names the connection it was proven with (no writer stores one today)',
    },
  },
  directory_integration_capability_history: {
    integration_id: {
      holds: 'connection',
      blocksWhile: null,
      reason: 'append-only history: its rows cannot be removed, so counting them would keep the connection for good',
    },
  },
  dingtalk_login_repairs: {
    source_integration_ids: {
      holds: 'connection',
      blocksWhile: null,
      reason: 'repair journal: the ids are only matched against handovers, which need existing connections',
    },
  },
  org_directory_source_shadow_log: {
    integration_id: {
      holds: 'connection',
      blocksWhile: null,
      reason: 'diagnostic note of the source rules, meant to outlive the connection',
    },
  },
  // Listed only: this module builds no SQL on the event tables.
  security_events: {
    target_id: {
      holds: 'connection',
      blocksWhile: null,
      reason: 'security event journal (a connection or run id), removed by its own retention',
    },
    source_id: {
      holds: 'run',
      blocksWhile: null,
      reason: 'security event journal (a run id or schedule key), removed by its own retention',
    },
  },
})

export interface DirectorySourceReference {
  table: string
  /** The table's foreign keys that matched, by name; empty when the table has none. */
  constraints: string[]
  /** The table's blocking columns without a foreign key (`DISCARD_SOFT_REFERENCES`); absent when it has none. */
  columns?: string[]
  /** Rows of the table that reference a connection or run of the source, each counted once. */
  count: number
}

/** A blocking column without a foreign key: the column and the condition under which its row counts. */
interface SoftColumn { column: string; blocksWhile: string }

interface ForeignKey {
  schema: string
  table: string
  constraint: string
  columns: string[]
  referenced: string[]
}

const ident = (name: string): string => `"${name.replace(/"/g, '""')}"`

/** The catalog columns of a foreign key: its table and constraint, and its columns and the referenced ones in key order. */
const FOREIGN_KEY_COLUMNS = `n.nspname AS schema, r.relname AS table, c.conname AS constraint,
            ARRAY(SELECT a.attname::text FROM unnest(c.conkey) WITH ORDINALITY k(num, ord)
                    JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = k.num ORDER BY k.ord) AS columns,
            ARRAY(SELECT a.attname::text FROM unnest(c.confkey) WITH ORDINALITY k(num, ord)
                    JOIN pg_attribute a ON a.attrelid = c.confrelid AND a.attnum = k.num ORDER BY k.ord) AS referenced`

function toForeignKeys(rows: Array<Record<string, unknown>>): ForeignKey[] {
  return rows.map((row) => ({
    schema: String(row.schema),
    table: String(row.table),
    constraint: String(row.constraint),
    columns: (row.columns as string[]).map(String),
    referenced: (row.referenced as string[]).map(String),
  }))
}

/** Every foreign key that references a connection row, read from the system catalog when the command runs. */
export async function foreignKeysReferencingConnections(reader: Queryable): Promise<ForeignKey[]> {
  const result = await reader.query(
    `SELECT ${FOREIGN_KEY_COLUMNS}
       FROM pg_constraint c JOIN pg_class r ON r.oid = c.conrelid JOIN pg_namespace n ON n.oid = r.relnamespace
      WHERE c.contype = 'f' AND c.confrelid = 'public.directory_integrations'::regclass
      ORDER BY n.nspname, r.relname, c.conname`,
  )
  return toForeignKeys(result.rows)
}

/** Every foreign key that references a sync run row, read from the system catalog when the command runs. */
export async function foreignKeysReferencingRuns(reader: Queryable): Promise<ForeignKey[]> {
  const result = await reader.query(
    `SELECT ${FOREIGN_KEY_COLUMNS}
       FROM pg_constraint c JOIN pg_class r ON r.oid = c.conrelid JOIN pg_namespace n ON n.oid = r.relnamespace
      WHERE c.contype = 'f' AND c.confrelid = 'public.directory_sync_runs'::regclass
      ORDER BY n.nspname, r.relname, c.conname`,
  )
  return toForeignKeys(result.rows)
}

const keyName = (fk: ForeignKey): string => `${fk.schema}.${fk.table}.${fk.constraint}`
const joinOn = (fk: ForeignKey): string => fk.columns.map((column, i) => `c.${ident(column)} = p.${ident(fk.referenced[i])}`).join(' AND ')

interface ReferencingTable {
  schema: string
  table: string
  toConnections: ForeignKey[]
  toRuns: ForeignKey[]
  soft: SoftColumn[]
}

/**
 * Rows of one table that reference one of the connections `ids` or one of their runs through any of its foreign keys or
 * blocking columns, each row counted once however many of them it matches.
 */
async function countReferencingRows(reader: Queryable, { schema, table, toConnections, toRuns, soft }: ReferencingTable, ids: string[]): Promise<number> {
  const matches = [
    ...toConnections.map((fk) => `EXISTS (SELECT 1 FROM public.directory_integrations p WHERE p.id = ANY($1::uuid[]) AND ${joinOn(fk)})`),
    ...toRuns.map((fk) => `EXISTS (SELECT 1 FROM public.directory_sync_runs p WHERE p.integration_id = ANY($1::uuid[]) AND ${joinOn(fk)})`),
    ...soft.map(({ column, blocksWhile }) => `(c.${ident(column)} = ANY($1::uuid[]) AND ${blocksWhile})`),
  ]
  const result = await reader.query(
    `SELECT count(*) AS n FROM ${ident(schema)}.${ident(table)} c WHERE ${matches.join(' OR ')}`,
    [ids],
  )
  return Number(result.rows[0]?.n ?? 0)
}

export interface DirectorySourceDiscardResult {
  sourceId: string
  connectionsDeleted: number
  runsDeleted: number
  /** The deleted connections, so the caller can remove their schedule jobs after the commit. */
  connectionIds: string[]
}

/**
 * Discard: delete a source that never synced, together with its connections, as one transaction. It is the only
 * supported way to delete a connection row. Refused for the local source, for a source that has synced
 * (`ods_history_kept`), while a run of it is `running`, and while any row of any table references one of its
 * connections or their runs through a foreign key, or still needs one through a blocking column of
 * `DISCARD_SOFT_REFERENCES` (each table counted, B.2 / C.1). A discarded source frees nothing for a newcomer in
 * enforcing mode: the admission rule still sees the organization's other live sources.
 */
export async function discardDirectorySource(input: DirectorySourceCommandInput): Promise<DirectorySourceDiscardResult> {
  try {
    return await transaction(async (client) => {
      const peek = await readSource(client, input.sourceId)
      if (!peek) throw new DirectorySourceNotFoundError()
      if (isLocal(peek)) throw refuse(LOCAL_FIXED)
      checkRevision(peek, input.expectedRevision)
      if (peek.firstSyncedAt !== null) throw refuse(HAS_HISTORY)

      // Lock order: connections, their runs, then the source row. A connection hangs under its source by the case-folded
      // provider and enterprise (the A1a case-fold repair keys the foreign key on lower() columns), so match folded.
      const connections = await client.query(
        `SELECT id FROM directory_integrations
          WHERE org_id = $1 AND lower(provider) = lower($2) AND lower(corp_id) = lower($3) ORDER BY id FOR UPDATE`,
        [peek.orgId, peek.provider, peek.tenantKey],
      )
      const ids = connections.rows.map((row) => String(row.id))
      const runs = await client.query(
        `SELECT id, status, started_at FROM directory_sync_runs WHERE integration_id = ANY($1::uuid[]) ORDER BY id FOR UPDATE`,
        [ids],
      )
      const source = await readSource(client, input.sourceId, true)
      if (!source) throw new DirectorySourceNotFoundError()
      checkRevision(source, input.expectedRevision)
      if (source.firstSyncedAt !== null) throw refuse(HAS_HISTORY)
      const running = runs.rows.find((row) => row.status === 'running')
      if (running) {
        const started = running.started_at
        throw refuse(SYNC_RUNNING, { runId: String(running.id), startedAt: started instanceof Date ? started.toISOString() : String(started) })
      }

      const references: DirectorySourceReference[] = []
      if (ids.length > 0) {
        const byTable = new Map<string, ReferencingTable>()
        const entry = ({ schema, table }: { schema: string; table: string }) => {
          const key = `${schema}.${table}`
          let found = byTable.get(key)
          if (!found) byTable.set(key, found = { schema, table, toConnections: [], toRuns: [], soft: [] })
          return found
        }
        for (const fk of await foreignKeysReferencingConnections(client)) {
          if (!DISCARD_DELETED_WITH_CONNECTION.includes(keyName(fk))) entry(fk).toConnections.push(fk)
        }
        for (const fk of await foreignKeysReferencingRuns(client)) entry(fk).toRuns.push(fk)
        for (const [table, columns] of Object.entries(DISCARD_SOFT_REFERENCES)) {
          for (const [column, { blocksWhile }] of Object.entries(columns)) {
            if (blocksWhile !== null) entry({ schema: 'public', table }).soft.push({ column, blocksWhile })
          }
        }
        for (const [key, table] of [...byTable.entries()].sort(([a], [b]) => a.localeCompare(b))) {
          const count = await countReferencingRows(client, table, ids)
          if (count > 0) {
            const reference: DirectorySourceReference = { table: key, constraints: [...table.toConnections, ...table.toRuns].map((fk) => fk.constraint).sort(), count }
            if (table.soft.length > 0) reference.columns = table.soft.map(({ column }) => column).sort()
            references.push(reference)
          }
        }
      }
      if (references.length > 0) throw refuse(REFERENCED, { references })

      // MO-A3a: the sync's review rows name these connections without a foreign key.
      await client.query(`DELETE FROM directory_home_org_reviews WHERE integration_id = ANY($1::uuid[])`, [ids])
      const runsDeleted = await client.query(`DELETE FROM directory_sync_runs WHERE integration_id = ANY($1::uuid[]) RETURNING id`, [ids])
      const connectionsDeleted = await client.query(`DELETE FROM directory_integrations WHERE id = ANY($1::uuid[]) RETURNING id`, [ids])
      // Deleting the last connection reclaims a bound source that never synced (`di_source_reclaim`); an unbound one
      // stays until this statement.
      await client.query(`DELETE FROM org_directory_sources WHERE id = $1`, [input.sourceId])
      return {
        sourceId: input.sourceId,
        connectionsDeleted: connectionsDeleted.rows.length,
        runsDeleted: runsDeleted.rows.length,
        connectionIds: connectionsDeleted.rows.map((row) => String(row.id)).sort(),
      }
    })
  } catch (error) {
    throw await refusalAfterRollback(error, input.sourceId, input.expectedRevision, async () => null)
  }
}

// ---- the switch -------------------------------------------------------------------------------------------------

export type DirectorySourcesMode = 'shadow' | 'enforcing'

export interface DirectorySourcesEnforcementInput {
  mode: DirectorySourcesMode
  actorId: string
  /** The switch row's revision the caller saw; optional. */
  expectedRevision?: number
}

export interface DirectorySourcesEnforcementResult {
  mode: string
  revision: number
  changed: boolean
}

/**
 * `shadow <-> enforcing` on the persisted switch. The guard triggers re-check the four blockers while the update
 * holds the row (`mo_oir_sources_guard`) and refuse relaxing once multi-organization data is latched (`oir_latched`).
 * The guard stops at the first blocker it meets; the refusal lists every blocker the readiness report (the same
 * queries) finds right after, by constraint name.
 */
export async function setDirectorySourcesEnforcement(input: DirectorySourcesEnforcementInput): Promise<DirectorySourcesEnforcementResult> {
  let outcome: { state: IsolationRuleState; changed: boolean }
  try {
    outcome = await transaction((client) => switchIsolationRule(client, {
      rule: 'directory_sources', mode: input.mode, actor: input.actorId, expectedRevision: input.expectedRevision,
    }))
  } catch (error) {
    if (error instanceof IsolationRuleChangedError) throw refuse(SWITCH_CHANGED, { revision: error.revision })
    if (error instanceof IsolationRuleMissingError) throw refuse(RULE_MISSING)
    const constraint = directorySourceConstraintOf(error)
    if (!constraint) throw error
    if (!BLOCKER_CONSTRAINTS.includes(constraint)) throw directorySourceRefusalOf(error) ?? error
    const blockers = new Set<string>([constraint])
    try {
      const report = await readDirectorySourcesReadinessSnapshot(transaction)
      for (const [key, name] of Object.entries(ENFORCEMENT_BLOCKERS)) {
        if (report.blockers[key as keyof typeof ENFORCEMENT_BLOCKERS] > 0) blockers.add(name)
      }
    } catch {
      // The constraint the guard raised is the answer on its own.
    }
    throw refuse(NOT_READY, { blockers: BLOCKER_CONSTRAINTS.filter((name) => blockers.has(name)) }, constraint)
  }
  return { mode: outcome.state.mode, revision: outcome.state.revision, changed: outcome.changed }
}
