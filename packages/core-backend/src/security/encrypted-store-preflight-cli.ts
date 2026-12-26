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
  on(event: 'error', listener: () => void): unknown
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

export async function runDatabase(env: NodeJS.ProcessEnv, create: (config: ClientConfig) => Connection): Promise<Result> {
  let client: Connection | undefined
  let failed = false
  let result: Result
  try {
    const { getEncryptionMaterialIssues } = await import('./encrypted-secrets')
    if (getEncryptionMaterialIssues(env).length) return failure('Unusable ENCRYPTION_KEY or ENCRYPTION_SALT.')
    const config = configFor(env)
    if (!config) return failure('Missing or unsupported database configuration.')
    const connection = create(config)
    client = connection
    connection.on('error', () => { failed = true })
    await connection.connect()
    await connection.query('SET default_transaction_read_only = on')
    const check = await connection.query('SHOW transaction_read_only')
    if ((check.rows[0] as { transaction_read_only?: string })?.transaction_read_only !== 'on') {
      return failure('Read-only mode not confirmed.')
    }
    result = await checkStores((sql, params) => connection.query(sql, params), env)
  } catch {
    result = failure('Configuration or database check failed.')
  } finally {
    try { await client?.end() } catch { failed = true }
  }
  return failed ? failure('Database connection failed.') : result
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
