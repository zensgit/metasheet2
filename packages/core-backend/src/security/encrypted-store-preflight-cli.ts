import { readFile } from 'node:fs/promises'
import { isAbsolute } from 'node:path'
import { isMainThread, parentPort, Worker, workerData } from 'node:worker_threads'
import type { ClientConfig } from 'pg'
import { databaseConnectionConfig } from '../integration/db/connection-config'
import { afterStart, checkStores, parseEnv } from './encrypted-store-preflight'
import type { Result } from './encrypted-store-preflight'
import type { EncryptedStoreProbeQuery } from './encrypted-store-probe'

const usage = 'Usage: node packages/core-backend/dist/src/security/encrypted-store-preflight-cli.js --env-file <absolute path>'
const failure = (reason: string): Result => ({ code: 2, lines: [reason, afterStart] })

interface Connection {
  on(event: 'error', listener: (error: Error) => void): unknown
  connect(): Promise<unknown>
  query: EncryptedStoreProbeQuery
  end(): Promise<unknown>
}

function configFor(env: NodeJS.ProcessEnv): ClientConfig | null {
  if (!env.DATABASE_URL || (env.SECRET_PROVIDER && env.SECRET_PROVIDER !== 'env')) return null
  if (/\s|\\|#/.test(env.DATABASE_URL)) return null
  const url = new URL(env.DATABASE_URL)
  if (!['postgres:', 'postgresql:'].includes(url.protocol) || !url.hostname || !url.username ||
    !url.password || !/^\/[^/]+$/.test(url.pathname) || url.hash || /%00/i.test(url.href)) return null
  const params = url.searchParams
  for (const name of params.keys()) {
    if (!['options', 'sslmode', 'ssl'].includes(name) || params.getAll(name).length !== 1) return null
  }
  const options = params.get('options') ?? env.PGOPTIONS
  if (options && !/^-c\s*search_path=[\w$,.-]+$/.test(options)) return null
  if (!url.port && env.PGPORT) {
    if (!/^\d{1,5}$/.test(env.PGPORT) || Number(env.PGPORT) < 1 || Number(env.PGPORT) > 65535) return null
    url.port = env.PGPORT
  }
  if (env.NODE_EXTRA_CA_CERTS || env.NODE_TLS_REJECT_UNAUTHORIZED ||
    env.PGSERVICE || env.PGSERVICEFILE) return null
  const { ssl } = databaseConnectionConfig({ get: name => env[name] }, env)
  return { connectionString: url.href, ssl, options,
    application_name: env.APP_NAME || 'metasheet-backend',
    connectionTimeoutMillis: 10000, statement_timeout: 30000, query_timeout: 45000 }
}

function connectionFailure(error: unknown): Result {
  const code = (error as { code?: unknown } | null)?.code
  const message = error instanceof Error ? error.message : ''
  if (code === '28P01' || code === '28000') return failure('Login refused.')
  if (code === '3D000') return failure('Database does not exist.')
  if (typeof code === 'string' && /^(ERR_TLS_|ERR_SSL_|CERT_|DEPTH_ZERO_|SELF_SIGNED_|UNABLE_TO_)/.test(code) ||
    message === 'The server does not support SSL connections') return failure('TLS problem.')
  if (typeof code === 'string' && /^(ECONNREFUSED|ECONNRESET|ETIMEDOUT|ENETUNREACH|EHOSTUNREACH|ENOTFOUND|EAI_AGAIN|EPIPE)$/.test(code) ||
    message === 'timeout expired') return failure('Cannot reach the server.')
  const state = typeof code === 'string' && /^[0-9A-Z]{5}$/.test(code) ? ` (SQLSTATE ${code})` : ''
  return failure(`Other connection failure${state}.`)
}

async function transactionCommand(connection: Connection, sql: 'BEGIN READ ONLY' | 'ROLLBACK') {
  try {
    await connection.query(sql)
  } catch {
    // A transaction failure must never look like a missing table or column to the probe.
    throw new Error('Read-only transaction failed.')
  }
}

export async function runDatabase(env: NodeJS.ProcessEnv, create: (config: ClientConfig) => Connection): Promise<Result> {
  let client: Connection | undefined
  let failed: Result | undefined
  let result: Result
  try {
    const { getEncryptionMaterialIssues } = await import('./encrypted-secrets')
    if (getEncryptionMaterialIssues(env).length) return failure('Unusable ENCRYPTION_KEY or ENCRYPTION_SALT.')
    const config = configFor(env)
    if (!config) return failure('Missing or unsupported database configuration.')
    const connection = create(config)
    client = connection
    connection.on('error', error => { failed ??= connectionFailure(error) })
    try {
      await connection.connect()
    } catch (error) {
      return connectionFailure(error)
    }
    result = await checkStores(async (sql, params) => {
      await transactionCommand(connection, 'BEGIN READ ONLY')
      try {
        return await connection.query(sql, params)
      } finally {
        await transactionCommand(connection, 'ROLLBACK')
      }
    }, env)
  } catch {
    result = failure('Configuration or database check failed.')
  } finally {
    try { await client?.end() } catch (error) { failed ??= connectionFailure(error) }
  }
  return failed ?? result
}

function isolatedCheck(env: NodeJS.ProcessEnv): Promise<Result> {
  return new Promise(resolve => {
    const worker = new Worker(__filename, { workerData: env, env: {}, stdout: true, stderr: true, execArgv: [] })
    worker.stdout.resume()
    worker.stderr.resume()
    let result: Result | undefined
    worker.once('message', message => { result = message })
    worker.once('error', () => resolve(failure('Check failed.')))
    worker.once('exit', code => resolve(code === 0 && result ? result : failure('Check failed.')))
  })
}

export async function main(args: string[], inherited: NodeJS.ProcessEnv, read = async (path: string) => readFile(path, 'utf8'),
  run = isolatedCheck): Promise<Result> {
  if (args.length === 1 && args[0] === '--help') {
    return { code: 0, lines: [usage, 'Obtain owner approval. Match backup, key and salt. Check startup overrides and probe after restart.'] }
  }
  if (args.length !== 2 || args[0] !== '--env-file' || !isAbsolute(args[1])) return { code: 2, lines: [usage] }
  try {
    const { env, warnings, errors } = parseEnv(await read(args[1]), inherited)
    if (errors.length) return { code: 2, lines: [...warnings, ...errors] }
    const result = await run(env)
    return { code: result.code, lines: [...warnings, ...result.lines] }
  } catch {
    return failure('Cannot read file or run check.')
  }
}

if (require.main === module) {
  if (isMainThread) {
    void main(process.argv.slice(2), process.env).then(result => {
      process.exitCode = result.code
      process.stdout.write(result.lines.join('\n') + '\n')
    })
  } else {
    void import('pg').then(({ Client }) => runDatabase(workerData, config => new Client(config)))
      .then(result => parentPort?.postMessage(result))
      .catch(() => parentPort?.postMessage(failure('Check failed.')))
  }
}
