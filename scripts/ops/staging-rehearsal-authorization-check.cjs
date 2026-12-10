'use strict'

const { createRequire } = require('node:module')
const { resolve } = require('node:path')

const cloneName = 'window_runner_rehearsal'
const digestPattern = /^[0-9a-f]{64}$/

async function checkClone(client, fence, expectedOid, expectedAddrs) {
  if (!/^[1-9][0-9]*$/.test(expectedOid) || !expectedAddrs.length) throw new Error('Missing clone identity')
  let measurement
  let tx = false
  try {
    await client.connect()
    await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY')
    tx = true
    const scope = await client.query(`
      SELECT d.datname = $1 AND d.oid::text = $2 AS is_clone,
             pg_catalog.current_schema() = 'public' AS is_public,
             pg_catalog.current_setting('transaction_read_only') = 'on' AS is_read_only,
             pg_catalog.inet_server_addr() = ANY ($3::inet[]) AS is_server
        FROM pg_catalog.pg_database AS d
       WHERE d.datname = pg_catalog.current_database()
    `, [cloneName, expectedOid, expectedAddrs])
    const row = scope.rows[0]
    if (scope.rows.length !== 1 || row.is_clone !== true || row.is_public !== true ||
        row.is_read_only !== true || row.is_server !== true) throw new Error('Clone context mismatch')
    // The product computes its catalog digest with this transaction-local search path.
    await client.query("SELECT pg_catalog.set_config('search_path','pg_catalog,public,pg_temp',true)")
    measurement = await fence.inspectAuthorizationOperationSchema(client.query.bind(client))
  } finally {
    try {
      if (tx) await client.query('ROLLBACK')
    } finally {
      await client.end()
    }
  }
  if (typeof measurement.digest !== 'string' || !digestPattern.test(measurement.digest) ||
      (measurement.baseDigest !== undefined && (typeof measurement.baseDigest !== 'string' || !digestPattern.test(measurement.baseDigest))) ||
      typeof measurement.ordinary !== 'boolean' || typeof measurement.d21Ready !== 'boolean') {
    throw new Error('Invalid catalog measurement')
  }
  // Evaluate the unmodified candidate predicate only after the read-only client has closed.
  const supported = fence.isSupportedAuthorizationOperationSchema(measurement)
  if (typeof supported !== 'boolean') throw new Error('Invalid candidate result')
  return { digest: measurement.digest, baseDigest: measurement.baseDigest ?? null,
    ordinary: measurement.ordinary, d21Ready: measurement.d21Ready, supported }
}

async function main() {
  const phase = process.env.REHEARSAL_AUTH_PHASE ?? 'migrated'
  if (phase !== 'baseline' && phase !== 'migrated') throw new Error('Unknown catalog probe phase')
  const rev = process.env.REHEARSAL_AUTH_REVISION
  if (!/^[0-9a-f]{40}$/.test(rev || '') || process.env.METASHEET_BUILD_COMMIT !== rev) throw new Error('Image mismatch')
  const uri = process.env.DATABASE_URL
  if (!uri || new URL(uri).pathname !== '/' + cloneName) throw new Error('Clone URL mismatch')
  const backend = createRequire(resolve('packages/core-backend/package.json'))
  const { Client } = backend('pg')
  const fence = backend('./dist/src/admin/authorization-operation-fence.js')
  const client = new Client({ connectionString: uri, connectionTimeoutMillis: 5000, statement_timeout: 2500, query_timeout: 10000 })
  client.on('error', () => {}) // Active-query errors also reject the query promise.
  const addrs = (process.env.REHEARSAL_AUTH_ADDRS || '').split(/\s+/).filter(Boolean)
  const receipt = await checkClone(client, fence, process.env.REHEARSAL_AUTH_OID, addrs)
  console.log(JSON.stringify(receipt))
  if (phase === 'migrated' && !receipt.supported) process.exitCode = 1
}

module.exports = { checkClone }
if (module.id === '[eval]' || require.main === module) {
  main().catch(() => {
    process.stderr.write('REHEARSAL_AUTHORIZATION_CHECK_FAILED\n')
    process.exitCode = 1
  })
}
