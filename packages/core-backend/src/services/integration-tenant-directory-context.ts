import { AsyncLocalStorage } from 'node:async_hooks'
import type { DatabaseAPI, DatabaseTransaction } from '../types/plugin'
import { createTenantPrincipalDirectoryBoundaryV1 } from './tenant-principal-directory-boundary'

type DirectoryScope = { query: DatabaseTransaction['query'] | null }

/**
 * Keep the integration plugin's membership check on the connection that owns its locks.
 * Only this directory follows the transaction. Ordinary queries and other plugins retain
 * their own database semantics, and the directory still accepts identity strings only.
 */
export function createIntegrationTenantDirectoryContext(database: DatabaseAPI) {
  const scopes = new AsyncLocalStorage<DirectoryScope>()
  const poolQuery: DatabaseAPI['query'] = database.query.bind(database)
  const transaction: DatabaseAPI['transaction'] = database.transaction.bind(database)
  const tenantPrincipalDirectory = createTenantPrincipalDirectoryBoundaryV1({
    async query(sql, params) {
      const scope = scopes.getStore()
      if (!scope) return { rows: await poolQuery(sql, params) }
      // Detached work inherits the scope. Never reuse an expired checkout or borrow a
      // different one to answer a question asked under a transaction that has ended.
      if (!scope.query) return { rows: [] }
      const rows = await scope.query(sql, params)
      return { rows: scope.query ? rows : [] }
    },
  })
  const scopedDatabase: DatabaseAPI = {
    ...database,
    transaction<T>(callback: (tx: DatabaseTransaction) => Promise<T>): Promise<T> {
      return transaction(async tx => {
        // Capture the original host method before handing the transaction to the plugin.
        const scope: DirectoryScope = { query: tx.query.bind(tx) }
        try {
          return await scopes.run(scope, callback, tx)
        } finally {
          scope.query = null
        }
      })
    },
  }
  return { database: scopedDatabase, tenantPrincipalDirectory }
}
