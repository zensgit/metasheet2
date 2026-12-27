/**
 * Discovery of every source site that locks or writes a `users` row, writes the session
 * watermark, writes another table of user authorization facts, or calls a user lock helper. Text discovery only: it finds the population that the
 * ledger in `user-access-site-ledger.ts` must account for; it proves nothing about lock order.
 *
 * Roots: packages, plugins and scripts. Extensions: every source and SQL extension, and the shell,
 * PowerShell and Python scripts that can carry SQL. Tests and fixtures are excluded.
 */
import fs from 'node:fs'
import path from 'node:path'

export const USER_ACCESS_SCAN_ROOTS = ['packages', 'plugins', 'scripts'] as const
export const USER_ACCESS_SCAN_EXTENSIONS = ['.ts', '.mts', '.cts', '.js', '.cjs', '.mjs', '.sql', '.sh', '.ps1', '.py'] as const
const SKIP_DIRS = new Set(['node_modules', 'dist', 'build', 'coverage', 'tests', '__tests__', 'fixtures', '__fixtures__', '.turbo', '.vite'])

export type UserAccessSiteKind = 'rowLock' | 'tableLock' | 'write' | 'watermarkWrite' | 'factWrite' | 'factHelper' | 'lockHelper' | 'declaration'
export type UserAccessSiteCounts = Partial<Record<UserAccessSiteKind, number>>

const LOCK = /FOR\s+(?:NO\s+KEY\s+UPDATE|KEY\s+SHARE|UPDATE|SHARE)\b|\.for(?:Update|Share|NoKeyUpdate|KeyShare)\s*\(/gi
const RELATION = /(?:FROM|JOIN|UPDATE|INTO)\s+(?:ONLY\s+)?((?:\$\{[^}]+\}[A-Za-z0-9_."]*)|[A-Za-z_][A-Za-z0-9_."]*)/gi
const WRITE = /UPDATE\s+(?:ONLY\s+)?(?:public\.)?"?users"?(?![A-Za-z0-9_])(?!\s*\.)|UPDATE\s+\$\{users\}|DELETE\s+FROM\s+(?:ONLY\s+)?(?:public\.)?"?users"?(?![A-Za-z0-9_])|INSERT\s+INTO\s+(?:public\.)?"?users"?(?![A-Za-z0-9_])|(?:updateTable|deleteFrom|insertInto)\(\s*['"]users['"]/gi
const WATERMARK_WRITE = /(?:INSERT\s+INTO|UPDATE|DELETE\s+FROM)\s+(?:public\.)?"?user_session_revocations"?(?![A-Za-z0-9_])|(?:updateTable|deleteFrom|insertInto)\(\s*['"]user_session_revocations['"]/gi
/**
 * Tables that hold a user's authorization facts without being the users table: membership, direct
 * grants, namespace admission, organization membership, external sign-in grants and identities,
 * directory links and accounts, delegated administration scopes, and the role content every
 * member of a role is judged by.
 * A writer of these changes what a reader of that user decides, whether or not it touches the user row.
 */
export const USER_AUTHORIZATION_FACT_TABLES = [
  'user_roles', 'user_permissions', 'user_namespace_admissions', 'user_orgs', 'user_external_auth_grants',
  'user_external_identities', 'directory_account_links', 'directory_accounts', 'directory_integrations',
  'roles', 'role_permissions', 'permissions', 'user_sessions',
  'delegated_role_admin_scopes', 'delegated_role_admin_member_groups', 'delegated_role_admin_activation',
  // MO-A3a: decides which organization a session is issued for.
  'user_home_org',
] as const

/** Helpers that write those tables on the caller's transaction: a call of one is a write site of the caller. */
export const USER_AUTHORIZATION_FACT_HELPERS = [
  'assignUserRoles', 'unassignUserRoles',
  'grantNamespaceAdmissions', 'writeUserNamespaceAdmission', 'disableNamespaceAdmissionsWithoutRoles',
  'writeAuthorizationException', 'revokeLockedLegacyUserPermission', 'syncLegacyAdminProfile',
  'upsertDingTalkGrants',
] as const

const FACT_TABLE = `(?:${USER_AUTHORIZATION_FACT_TABLES.join('|')})`
const FACT_WRITE = new RegExp(
  `(?:INSERT\\s+INTO|UPDATE|DELETE\\s+FROM|TRUNCATE(?:\\s+TABLE)?|MERGE\\s+INTO)\\s+(?:ONLY\\s+)?(?:public\\.)?"?${FACT_TABLE}"?(?![A-Za-z0-9_])`
  + `|(?:updateTable|deleteFrom|insertInto)\\(\\s*['"]${FACT_TABLE}['"]`,
  'gi',
)
const FACT_HELPER = new RegExp(`\\b(?:${USER_AUTHORIZATION_FACT_HELPERS.join('|')})\\s*\\(`, 'g')

const LOCK_HELPER = /\b(?:lockUsersForAccessGraphWrite|lockVisibleUsersForAccessGraphWrite|lockUserAccessShared)\s*\(/g
const DECLARATION = /\b(?:declareUserAccess|declareUsersForAccessGraphWrite)\s*\(/g

function isCommentLine(text: string, index: number): boolean {
  const start = text.lastIndexOf('\n', index - 1) + 1
  const line = text.slice(start, text.indexOf('\n', index) === -1 ? text.length : text.indexOf('\n', index)).trim()
  return line.startsWith('//') || line.startsWith('*') || line.startsWith('#') || line.startsWith('--') || line.startsWith('/*')
}

/** `users`, `public.users`, `"users"`, `${users}`, `${schema}.users`: every spelling that names the users relation. */
function namesUsers(relation: string): boolean {
  const bare = relation.replace(/"/g, '').toLowerCase()
  if (bare === '${users}' || /^\$\{[^}]*'users'[^}]*\}$/.test(bare)) return true
  const last = bare.slice(bare.lastIndexOf('.') + 1)
  return last === 'users'
}

/** A lock clause counts when `users` is a relation of the statement it closes. */
function rowLockCount(text: string): number {
  let count = 0
  for (const match of text.matchAll(LOCK)) {
    const at = match.index ?? 0
    if (isCommentLine(text, at)) continue
    if (match[0].startsWith('.')) {
      // A builder lock closes the builder chain that the nearest selectFrom opened.
      const opened = text.lastIndexOf('selectFrom', at)
      if (opened !== -1 && at - opened < 2000 && /^selectFrom\(\s*['"]users(?:['"]|\s+as\s)/.test(text.slice(opened, opened + 80))) count += 1
      continue
    }
    const start = Math.max(text.lastIndexOf('SELECT', at), text.lastIndexOf('select ', at))
    const statement = start !== -1 && at - start < 2000 ? text.slice(start, at + match[0].length + 160) : text.slice(Math.max(0, at - 800), at + match[0].length + 160)
    if ([...statement.matchAll(RELATION)].some((found) => namesUsers(found[1]))) count += 1
  }
  return count
}

const TABLE_LOCK = /LOCK\s+TABLE\s+([^;`'"]{0,600})/gi

/** A literal table lock that lists the users relation. Lists built from a constant are in the anchored ledger. */
function tableLockCount(text: string): number {
  let count = 0
  for (const match of text.matchAll(TABLE_LOCK)) {
    if (isCommentLine(text, match.index ?? 0)) continue
    const list = match[1].split(/\bIN\b/i)[0]
    if (list.split(',').some((name) => namesUsers(name.trim().replace(/^ONLY\s+/i, '')))) count += 1
  }
  return count
}

function plainCount(text: string, pattern: RegExp, skipDefinitions = false): number {
  let count = 0
  for (const match of text.matchAll(pattern)) {
    const at = match.index ?? 0
    if (isCommentLine(text, at)) continue
    if (skipDefinitions && /(?:function|async)\s+$/.test(text.slice(Math.max(0, at - 24), at))) continue
    count += 1
  }
  return count
}

/** The authorization fact tables a source text writes, by name, sorted. */
export function userAuthorizationFactTablesWritten(text: string): string[] {
  const tables = new Set<string>()
  for (const match of text.matchAll(FACT_WRITE)) {
    if (isCommentLine(text, match.index ?? 0)) continue
    const name = USER_AUTHORIZATION_FACT_TABLES.find((table) => new RegExp(`(?:^|[^A-Za-z0-9_])${table}(?![A-Za-z0-9_])`).test(match[0]))
    if (name) tables.add(name)
  }
  return [...tables].sort()
}

export function countUserAccessSites(text: string): UserAccessSiteCounts {
  const counts: UserAccessSiteCounts = {}
  const set = (kind: UserAccessSiteKind, value: number) => { if (value > 0) counts[kind] = value }
  set('rowLock', rowLockCount(text))
  set('tableLock', tableLockCount(text))
  set('write', plainCount(text, WRITE))
  set('watermarkWrite', plainCount(text, WATERMARK_WRITE))
  set('factWrite', plainCount(text, FACT_WRITE))
  set('factHelper', plainCount(text, FACT_HELPER, true))
  set('lockHelper', plainCount(text, LOCK_HELPER, true))
  set('declaration', plainCount(text, DECLARATION, true))
  return counts
}

function walk(dir: string, out: string[]): void {
  let entries: fs.Dirent[]
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true })
  } catch {
    return
  }
  for (const entry of entries) {
    if (entry.isSymbolicLink()) continue
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) {
      if (!SKIP_DIRS.has(entry.name)) walk(full, out)
    } else if (entry.isFile() && (USER_ACCESS_SCAN_EXTENSIONS as readonly string[]).includes(path.extname(entry.name)) && !/\.(?:test|spec)\.[cm]?[jt]s$/.test(entry.name)) {
      out.push(full)
    }
  }
}

const SITE_HINT = new RegExp(`users|user_session_revocations|UserAccess|AccessGraphWrite|${USER_AUTHORIZATION_FACT_TABLES.join('|')}|${USER_AUTHORIZATION_FACT_HELPERS.join('|')}`)

const STAGE_HELPERS = /\b(?:acquireExclusiveUserBatchGate|exclusiveUserBatchTransaction|bindUserAccessScopeClient|currentUserAccessBatchGate|reserveUserAccessBatchGate|readUserAccessProtocolStageAhead|readUserAccessProtocolStageInTransaction)\b/g

export function scanUserAccessStageHelperReferences(repoRoot: string, roots: readonly string[] = USER_ACCESS_SCAN_ROOTS): Record<string, number> {
  const files: string[] = []
  for (const root of roots) walk(path.join(repoRoot, root), files)
  const references: Record<string, number> = {}
  for (const file of files) {
    const count = plainCount(fs.readFileSync(file, 'utf8'), STAGE_HELPERS)
    if (count) references[path.relative(repoRoot, file).split(path.sep).join('/')] = count
  }
  return references
}

export function scanUserAccessSites(repoRoot: string, roots: readonly string[] = USER_ACCESS_SCAN_ROOTS): { files: number; sites: Record<string, UserAccessSiteCounts> } {
  const files: string[] = []
  for (const root of roots) walk(path.join(repoRoot, root), files)
  const sites: Record<string, UserAccessSiteCounts> = {}
  for (const file of files.sort()) {
    const text = fs.readFileSync(file, 'utf8')
    if (!SITE_HINT.test(text)) continue
    const counts = countUserAccessSites(text)
    if (Object.keys(counts).length > 0) sites[path.relative(repoRoot, file).split(path.sep).join('/')] = counts
  }
  return { files: files.length, sites }
}

/* ───────────────────────────── session-level advisory locks ───────────────────────────── */

const SESSION_LOCK_WAITING = /\bpg_advisory_lock(?:_shared)?\s*\(/g
const SESSION_LOCK_TRYING = /\bpg_try_advisory_lock(?:_shared)?\s*\(/g

export type SessionLockSiteCounts = { waiting?: number; trying?: number }

/**
 * Session-level advisory lock requests of a source text: `waiting` may block, `trying` never does.
 * Transaction-level requests (`…_xact_lock`) are not counted here.
 */
export function countSessionLockSites(text: string): SessionLockSiteCounts {
  const counts: SessionLockSiteCounts = {}
  const waiting = plainCount(text, SESSION_LOCK_WAITING)
  const trying = plainCount(text, SESSION_LOCK_TRYING)
  if (waiting > 0) counts.waiting = waiting
  if (trying > 0) counts.trying = trying
  return counts
}

export function scanSessionLockSites(repoRoot: string, roots: readonly string[] = USER_ACCESS_SCAN_ROOTS): Record<string, SessionLockSiteCounts> {
  const files: string[] = []
  for (const root of roots) walk(path.join(repoRoot, root), files)
  const sites: Record<string, SessionLockSiteCounts> = {}
  for (const file of files.sort()) {
    const text = fs.readFileSync(file, 'utf8')
    if (!text.includes('advisory_lock')) continue
    const counts = countSessionLockSites(text)
    if (Object.keys(counts).length > 0) sites[path.relative(repoRoot, file).split(path.sep).join('/')] = counts
  }
  return sites
}

/* ───────────────────────── users added inside a central entry transaction ───────────────────────── */

const CENTRAL_TOKEN_USER = /authorization-input-lock['"]|\bAuthorizationInputTx\b/
const LATE_ACQUISITION = /\.acquire\s*\(/g

/**
 * Requests for more users or admissions made to a central entry token. A file counts when it works
 * with the token (it imports the entry or names the token type) and calls `.acquire(` on anything:
 * the request shape is not parsed, so a renamed token or a request built elsewhere still counts.
 */
export function countLateAcquisitions(text: string): number {
  if (!CENTRAL_TOKEN_USER.test(text)) return 0
  return plainCount(text, LATE_ACQUISITION)
}

export function scanLateAcquisitions(repoRoot: string, roots: readonly string[] = USER_ACCESS_SCAN_ROOTS): Record<string, number> {
  const files: string[] = []
  for (const root of roots) walk(path.join(repoRoot, root), files)
  const found: Record<string, number> = {}
  for (const file of files.sort()) {
    const count = countLateAcquisitions(fs.readFileSync(file, 'utf8'))
    if (count > 0) found[path.relative(repoRoot, file).split(path.sep).join('/')] = count
  }
  return found
}
