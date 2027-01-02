import type { QueryResult } from 'pg'
import { fieldsOf, rowOrgSql, sessionRowOrg, textOf, writeNamingRowOrg } from '../org/row-org'
import type { PluginStorage } from '../types/plugin'

export type PluginStorageQuery = (sql: string, params?: unknown[]) => Promise<Pick<QueryResult, 'rows'>>

interface DurableStorageOptions {
  pluginName: string
  query: PluginStorageQuery
}

interface HostPluginStorageOptions {
  pluginName: string
  query: PluginStorageQuery
}

export interface DurablePluginStorage extends PluginStorage {
  durable: true
}

export interface MemoryPluginStorage extends PluginStorage {
  durable: false
}

export class PluginDurableStorageError extends Error {
  code = 'PLUGIN_DURABLE_STORAGE_UNAVAILABLE'
  status = 501
  details: { pluginName: string; operation: string }

  constructor(pluginName: string, operation: string, cause?: unknown) {
    super('plugin durable storage is unavailable')
    this.name = 'PluginDurableStorageError'
    this.details = { pluginName, operation }
    if (cause !== undefined) {
      this.cause = cause
    }
  }
}

/**
 * Strict mode: the key is held by a record of another organization, or of none anybody can tell, or the value to be
 * stored is not of the organization that stores it. Nothing was read out, changed or removed.
 */
export class PluginStorageOrganizationError extends Error {
  code = 'PLUGIN_STORAGE_ORG_MISMATCH'
  status = 409
  details: { pluginName: string; operation: string }

  constructor(pluginName: string, operation: string) {
    super('plugin storage record is not of this organization')
    this.name = 'PluginStorageOrganizationError'
    this.details = { pluginName, operation }
  }
}

function normalizeStorageKey(key: string): string {
  if (typeof key !== 'string' || key.trim() === '') {
    throw new Error('plugin storage key is required')
  }
  return key
}

function serializeStorageValue(value: unknown): string {
  if (value === undefined) {
    throw new Error('plugin storage value must be JSON-serializable')
  }
  return JSON.stringify(value)
}

async function runStorageQuery(
  pluginName: string,
  operation: string,
  query: PluginStorageQuery,
  sql: string,
  params?: unknown[],
): Promise<Pick<QueryResult, 'rows'>> {
  try {
    return await query(sql, params)
  } catch (error) {
    throw new PluginDurableStorageError(pluginName, operation, error)
  }
}

/** The key under which the integration plugin keeps the reminder of a sheet: the sheet id follows. */
const SHEET_KEY_PREFIX = 'stockPrepManualRows:lastPull:v1:'

/** What a stored record points at, for the organization that strict mode names: its tenant and its sheets. */
function recordPointers(key: string, value: unknown): [tenant: string | null, sheetIds: string[]] {
  const record = fieldsOf(value)
  const sheetIds = [
    record.sheetId,
    fieldsOf(record.target).sheetId,
    fieldsOf(fieldsOf(record.actionSnapshot).target).sheetId,
    key.startsWith(SHEET_KEY_PREFIX) ? key.slice(SHEET_KEY_PREFIX.length) : null,
  ].map(textOf).filter((id): id is string => id !== null)
  return [textOf(record.tenantId), sheetIds]
}

export function createMemoryPluginStorage(): MemoryPluginStorage {
  const storageCache = new Map<string, unknown>()
  return {
    durable: false,
    async get<T = unknown>(key: string): Promise<T | null> {
      const storageKey = normalizeStorageKey(key)
      if (!storageCache.has(storageKey)) return null
      return storageCache.get(storageKey) as T
    },
    async set<T = unknown>(key: string, value: T): Promise<void> {
      storageCache.set(normalizeStorageKey(key), value)
    },
    async consume<T = unknown>(key: string): Promise<T | null> {
      const storageKey = normalizeStorageKey(key)
      if (!storageCache.has(storageKey)) return null
      const value = storageCache.get(storageKey) as T
      storageCache.delete(storageKey)
      return value
    },
    async delete(key: string): Promise<void> {
      storageCache.delete(normalizeStorageKey(key))
    },
    async list(prefix = ''): Promise<string[]> {
      return Array.from(storageCache.keys()).filter((key) => key.startsWith(prefix)).sort()
    },
  }
}

export function createPluginDurableStorage(options: DurableStorageOptions): DurablePluginStorage {
  const pluginName = normalizeStorageKey(options.pluginName)
  const query = options.query
  const run = (operation: string, sql: string, params: unknown[]) =>
    runStorageQuery(pluginName, operation, query, sql, params)

  /**
   * Remove one record and answer it. Strict mode removes only the acting organization's: where the key is held and
   * nothing was removed, that is a refusal, not an absence.
   */
  async function remove(operation: 'consume' | 'delete', storageKey: string, returning: string) {
    let named = false
    const result = await writeNamingRowOrg((owned) => {
      named = owned
      return run(
        operation,
        `DELETE FROM plugin_kv
          WHERE plugin = $1 AND key = $2${owned ? ' AND org_id = $3' : ''}${owned || returning ? `
          RETURNING ${returning || '1'}` : ''}`,
        [pluginName, storageKey, ...(owned ? [sessionRowOrg()] : [])],
      )
    })
    if (named && result.rows.length === 0) {
      const held = await run(operation, 'SELECT 1 FROM plugin_kv WHERE plugin = $1 AND key = $2', [pluginName, storageKey])
      if (held.rows.length > 0) throw new PluginStorageOrganizationError(pluginName, operation)
    }
    return result
  }

  return {
    durable: true,
    async get<T = unknown>(key: string): Promise<T | null> {
      const storageKey = normalizeStorageKey(key)
      const result = await writeNamingRowOrg((named) => run(
        'get',
        `SELECT value${named ? ', org_id' : ''}
           FROM plugin_kv
          WHERE plugin = $1 AND key = $2`,
        [pluginName, storageKey],
      ))
      if (result.rows.length === 0) return null
      const row = result.rows[0] as { value: T; org_id?: string | null }
      if (row.org_id !== undefined && (row.org_id === null || row.org_id !== sessionRowOrg())) {
        throw new PluginStorageOrganizationError(pluginName, 'get')
      }
      return row.value
    },
    async set<T = unknown>(key: string, value: T): Promise<void> {
      const storageKey = normalizeStorageKey(key)
      const serialized = serializeStorageValue(value)
      // The organization is named when a record is made and stays: by what the record points at, which is enough for a
      // first write. Strict mode writes over a record only for the organization it belongs to, which whoever writes has
      // to act for (the session's, or the one a background task was issued for, withTaskOrg), and stores no record of
      // one organization on behalf of another.
      let named = false
      const result = await writeNamingRowOrg((owned) => {
        named = owned
        if (!owned) {
          return run(
            'set',
            `INSERT INTO plugin_kv (plugin, key, value, updated_at)
             VALUES ($1, $2, $3::jsonb, now())
             ON CONFLICT (plugin, key)
             DO UPDATE SET value = EXCLUDED.value, updated_at = now()`,
            [pluginName, storageKey, serialized],
          )
        }
        return run(
          'set',
          `INSERT INTO plugin_kv (plugin, key, value, updated_at, org_id)
           SELECT $1::text, $2::text, $3::jsonb, now(), n.org_id
             FROM (SELECT ${rowOrgSql({ tenant: '$4', sheets: '$5', session: '$6' })} AS org_id) n
            WHERE $6::text IS NULL OR n.org_id IS NULL OR n.org_id = $6::text
           ON CONFLICT (plugin, key)
           DO UPDATE SET value = EXCLUDED.value, updated_at = now()
             WHERE plugin_kv.org_id = EXCLUDED.org_id AND plugin_kv.org_id = $6::text
           RETURNING 1`,
          [pluginName, storageKey, serialized, ...recordPointers(storageKey, value), sessionRowOrg()],
        )
      })
      if (named && result.rows.length === 0) throw new PluginStorageOrganizationError(pluginName, 'set')
    },
    async consume<T = unknown>(key: string): Promise<T | null> {
      const result = await remove('consume', normalizeStorageKey(key), 'value')
      if (result.rows.length === 0) return null
      return (result.rows[0] as { value: T }).value
    },
    async delete(key: string): Promise<void> {
      await remove('delete', normalizeStorageKey(key), '')
    },
    async list(prefix = ''): Promise<string[]> {
      const result = await writeNamingRowOrg((named) => {
        const params: unknown[] = prefix ? [pluginName, prefix] : [pluginName]
        const owner = named ? ` AND org_id = $${params.push(sessionRowOrg())}` : ''
        return run(
          'list',
          `SELECT key
           FROM plugin_kv
          WHERE plugin = $1${prefix ? ' AND starts_with(key, $2)' : ''}${owner}
          ORDER BY key ASC`,
          params,
        )
      })
      return result.rows.map((row) => String((row as { key: string }).key))
    },
  }
}

export function createHostPluginStorage(options: HostPluginStorageOptions): PluginStorage {
  if (options.pluginName === 'plugin-integration-core') {
    return createPluginDurableStorage(options)
  }
  return createMemoryPluginStorage()
}
