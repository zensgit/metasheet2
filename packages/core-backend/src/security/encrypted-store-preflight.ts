import type { EncryptedStoreProbeQuery, EncryptedStoreProbeReport } from './encrypted-store-probe'

export type Result = { code: 0 | 2 | 3; lines: string[] }
export const afterStart = 'Cannot check. After approved startup check GET /api/admin/security/encrypted-stores.'

const settings = new Set([
  'ENCRYPTION_KEY', 'ENCRYPTION_SALT', 'DATABASE_URL', 'NODE_ENV', 'SECRET_PROVIDER',
  'SECRET_FILE_PATH', 'ALLOW_SECRET_FALLBACK', 'APP_NAME', 'DB_SSL', 'DB_SSL_REJECT_UNAUTHORIZED',
  'DB_SSL_CA', 'DB_SSL_CERT', 'DB_SSL_KEY', 'PGOPTIONS', 'PGHOST', 'PGPORT', 'PGUSER',
  'PGDATABASE', 'PGPASSWORD', 'PGPASSFILE', 'PGSSLMODE', 'PGSSLCERT', 'PGSSLKEY',
  'PGSSLROOTCERT', 'PGSERVICE', 'PGSERVICEFILE', 'NODE_EXTRA_CA_CERTS', 'NODE_TLS_REJECT_UNAUTHORIZED',
])

export function parseEnv(text: string, inherited: NodeJS.ProcessEnv, platform = process.platform) {
  const env: NodeJS.ProcessEnv = Object.create(null)
  const seen = new Map<string, number[]>()
  const conflicts = new Set<string>()
  const errors: string[] = []
  const warnings: string[] = []
  const lines = text.replace(/^\uFEFF/, '').split(/\r?\n/)
  for (const [index, raw] of lines.entries()) {
    const line = raw.trim()
    const number = index + 1
    const equals = line.indexOf('=')
    const key = (equals < 0 ? line : line.slice(0, equals)).trim()
    const name = key.replace(/^export\s+/i, '').toUpperCase()
    if (settings.has(name) && /[^\x00-\x7F]/.test(raw)) {
      errors.push(`Non-ASCII ${name} line ${number}`)
      continue
    }
    if (/[\r\0\u0085\uFEFF\uFFFD]/.test(raw)) {
      errors.push(`Ambiguous line ${number}`)
      continue
    }
    if (!settings.has(name)) continue
    let value = line.slice(equals + 1).trim()
    const quoted = /^["']/.test(value)
    // Bash sources the file on Linux. Windows launchers read values literally.
    const mayExpand = platform !== 'win32' && /[$`\\]/.test(value) && !/^'[^']*'$/.test(value)
    if (equals < 0 || key !== name || mayExpand ||
      (quoted ? value.length < 2 || !value.endsWith(value[0]) : /["']$|\s#/.test(value))) {
      errors.push(`Ambiguous ${name} line ${number}`)
      continue
    }
    if (quoted) value = value.slice(1, -1)
    const positions = seen.get(name) ?? []
    if (positions.length && env[name] !== value) conflicts.add(name)
    positions.push(number)
    seen.set(name, positions)
    env[name] = value
  }
  for (const name of conflicts) errors.push(`Conflict ${name} lines ${seen.get(name)?.join(', ')}`)
  if (!errors.length && !env.NODE_ENV?.trim()) {
    env.NODE_ENV = 'production'
    warnings.push('NODE_ENV absent from file; assuming production, including TLS defaults.')
  }
  for (const name of settings) {
    if (inherited[name] !== undefined && inherited[name] !== env[name]) {
      warnings.push(`Warning: process ${name} differs; startup may use different settings.`)
    }
  }
  return { env, errors, warnings }
}

function counts(row: EncryptedStoreProbeReport['totals'] | EncryptedStoreProbeReport['stores'][number]) {
  return `encrypted=${row.encrypted} cannot-open=${row.undecryptable} plaintext=${row.plaintext} legacy-not-checked=${row.legacyNotChecked ?? 0}`
}

export async function checkStores(query: EncryptedStoreProbeQuery, env: NodeJS.ProcessEnv): Promise<Result> {
  const { probeEncryptedStores } = await import('./encrypted-store-probe')
  const { stores, totals, material } = await probeEncryptedStores({ query, env })
  const lines = stores.map(store => `${store.store}.${store.field} ${store.status} ${counts(store)}` +
    (store.truncated ? ` sample=${store.sampled} (not a full census)` : ''))
  lines.push(`Total ${counts(totals)} unreadable=${totals.unreadable} missing=${totals.missing}`)
  const incomplete = material.status !== 'ok' || material.issues.length > 0 || totals.unreadable > 0 ||
    !stores.some(store => store.status === 'ok')
  if (stores.every(store => store.status === 'table_missing')) lines.push('All tables missing: wrong or empty database or search path.')
  if (!totals.encrypted) lines.push('No encrypted values read; nothing to test. Key not verified.')
  if (totals.undecryptable) lines.push('Some encrypted values cannot be opened. Stop before changing material.')
  if (incomplete) lines.push('Incomplete check. Do not rely on these counts.')
  else if (totals.encrypted && !totals.undecryptable) lines.push('All encrypted values read opened. Unread rows were not tested.')
  return { code: incomplete ? 2 : totals.undecryptable ? 3 : 0, lines }
}
