// fence.mjs <site folder> <connection string>: would the installed program accept this database for changes of roles? Reads the structure only.
import { createRequire } from 'node:module'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
const [root, url] = process.argv.slice(2), backend = path.join(root, 'packages', 'core-backend')
const { Client } = createRequire(path.join(backend, 'package.json'))('pg')
const loaded = await import(pathToFileURL(path.join(backend, 'dist', 'src', 'admin', 'authorization-operation-fence.js')).href)
const fence = loaded.inspectAuthorizationOperationSchema ? loaded : loaded.default
const db = new Client({ connectionString: url })
await db.connect()
await db.query('BEGIN'); await db.query("SELECT set_config('search_path', 'pg_catalog,public,pg_temp', true)")
const found = await fence.inspectAuthorizationOperationSchema((sql, values) => db.query(sql, values))
await db.query('ROLLBACK'); await db.end()
console.log(fence.isSupportedAuthorizationOperationSchema(found) ? 'yes' : 'no')
