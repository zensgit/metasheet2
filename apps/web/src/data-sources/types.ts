// Generic external data-source connector — frontend types (UI-1).
//
// IMPORTANT: credentials are WRITE-ONLY across the wire. A1 encrypts them at rest and the backend
// never returns them in any GET/list response — so read types here carry NO credentials. Credentials
// only appear in the CREATE / credential-rotation payloads.

// Keep in sync with backend SUPPORTED_DATA_SOURCE_TYPES (postgresql is an accepted alias of postgres;
// the UI offers the distinct operator-facing kinds).
export const DATA_SOURCE_TYPES = ['postgres', 'sqlserver', 'mysql', 'http'] as const
export type DataSourceType = (typeof DATA_SOURCE_TYPES)[number]

export const DATA_SOURCE_TYPE_LABELS: Record<DataSourceType, string> = {
  postgres: 'PostgreSQL',
  sqlserver: 'SQL Server',
  mysql: 'MySQL / MariaDB',
  http: 'HTTP / REST',
}

/** Shape of one source from `GET /api/data-sources` (DataSourceManager.listDataSources projection). */
export interface DataSourceListItem {
  id: string
  name: string
  type: string
  connected: boolean
  /**
   * How many 数据工厂 bindings point at this source (canonical `connection_id` plus
   * owner-attributed legacy `config.dataSourceId`) — the same number the DELETE guard enforces.
   *
   * UNDEFINED IS NOT ZERO. The server omits the field when it could not count, and 0 would read as
   * "unreferenced, safe to delete" about a delete that may still be refused. Render the missing
   * case as 未知, never as 未被引用.
   *
   * A count only: which systems reference the source never crosses the wire.
   */
  referenceCount?: number
}

/**
 * Why a persisted source could not be loaded by the server (closed vocabulary, mirrored from the
 * backend's DATA_SOURCE_LOAD_STATES). Only `credentials_unreadable` can be fixed from the UI (by
 * re-entering credentials); the rest need an administrator.
 */
export const DATA_SOURCE_LOAD_STATES = [
  'credentials_unreadable',
  'unsupported_type',
  'load_failed',
] as const
export type DataSourceLoadState = (typeof DATA_SOURCE_LOAD_STATES)[number]

/**
 * One entry of `GET /api/data-sources` → `data.loadFailed`: a source that EXISTS but the server
 * could not load. Deliberately NOT a {@link DataSourceListItem}: it has no adapter behind it, so it
 * cannot be tested, browsed, edited or deleted — only re-sealed (see `loadState`). Visible only to
 * its owner and platform admins; the server omits the field when there is nothing to show.
 */
export interface DataSourceLoadFailedItem {
  id: string
  name: string
  type: string
  loadState: DataSourceLoadState
  ownerId: string | null
}

/** What `PUT /api/data-sources/:id/credentials` tells the UI beyond "it worked". */
export interface RotateDataSourceCredentialsResult {
  /**
   * The credentials were saved, but the source only goes live after a service restart (a source
   * armed for SQL write can only be bound at startup). False for every ordinary rotation.
   */
  restartRequired: boolean
}

/** Sanitized detail from `GET /api/data-sources/:id`; credentials are never returned. */
export interface DataSourceDetail extends DataSourceListItem {
  connection: DataSourceConnectionInput
  options?: { readOnly?: boolean; autoConnect?: boolean }
  hasCredentials?: boolean
}

/** Result from `GET /api/data-sources/:id/test`. Request success is separate from connection success. */
export interface DataSourceTestResult {
  id: string
  success: boolean
  latency?: string
  error?: { message?: string }
}

/** Result from `POST /api/data-sources/test` (ephemeral draft test). No `id` — nothing is persisted. */
export interface DataSourceDraftTestResult {
  success: boolean
  latency?: string
  error?: { message?: string }
}

export interface DataSourceColumnInfo {
  name: string
  type?: string
  nullable?: boolean
  primaryKey?: boolean
  defaultValue?: unknown
}

export interface DataSourceTableInfo {
  name: string
  schema?: string
  columns?: DataSourceColumnInfo[]
  /**
   * Backend marker for "were this entry's columns actually read?" (SchemaInfo/TableInfo.columnsLoaded).
   * false = list-only entry, `columns` is empty BY CONSTRUCTION — NOT "this table has no fields".
   * Absent = legacy/loaded shape, read `columns` as before.
   */
  columnsLoaded?: boolean
}

export interface DataSourceSchemaInfo {
  tables?: DataSourceTableInfo[]
  views?: DataSourceTableInfo[]
  /**
   * 'list' = names only (the default for GET /:id/schema without includeColumns);
   * 'full' = per-table columns were read. Absent = adapters that never had an N+1 listing.
   */
  detail?: 'list' | 'full'
}

export interface DataSourceSelectPayload {
  table: string
  select?: string[]
  limit?: number
  offset?: number
}

export interface DataSourceSelectResult {
  data: Array<Record<string, unknown>>
  metadata?: {
    totalCount?: number
    columns?: DataSourceColumnInfo[]
  }
}

/** Connection fields — a free-form record on the wire; these are the common typed keys the form uses. */
export interface DataSourceConnectionInput {
  host?: string
  port?: number
  database?: string
  server?: string
  baseURL?: string
  encrypt?: boolean
  trustServerCertificate?: boolean
}

/** Payload for `POST /api/data-sources`. Credentials are write-only (sent on create, never read back). */
export interface CreateDataSourcePayload {
  /** Left out where the server names the source (strict organization mode). The answer says the id it has. */
  id?: string
  name: string
  type: DataSourceType
  connection: DataSourceConnectionInput
  credentials?: { username?: string; password?: string; apiKey?: string; token?: string }
  options?: { readOnly?: boolean; autoConnect?: boolean }
}

/** Payload for `PUT /api/data-sources/:id`. Credentials use the dedicated rotation endpoint. */
export interface UpdateDataSourcePayload {
  name?: string
  connection?: DataSourceConnectionInput
  options?: { readOnly?: boolean; autoConnect?: boolean }
}

/** Payload for `PUT /api/data-sources/:id/credentials`. Blank fields are omitted by the UI. */
export interface RotateDataSourceCredentialsPayload {
  credentials: { username?: string; password?: string; apiKey?: string; token?: string }
}
