/**
 * Three helpers lock the row of a user on behalf of a transaction opened elsewhere, and none of
 * them declares the user: the attendance target read, the lock of the subjects of an access
 * decision, and the entries of the credential chain. Whether the user was declared is decided by
 * the caller.
 *
 * This guard lists every caller. A caller whose transaction goes on to write a table of user
 * facts declares its users before the call, or runs inside the central entry, which declares the
 * targets of its plan before any other lock, or inside a transaction that declared a complete set.
 * A caller that declares nothing is listed as such, and its transaction writes no table of user
 * facts. A new caller fails here until it is placed in one of these groups.
 */
import fs from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'

const SRC = path.resolve(__dirname, '../../src')
const read = (file: string) => fs.readFileSync(path.join(SRC, file), 'utf8')

/** The tables a writer of user facts changes; a transaction that locked a user row before writing one of them holds that user's key. */
const USER_FACT_TABLES = [
  'users', 'user_roles', 'user_permissions', 'user_namespace_admissions', 'user_orgs', 'user_external_auth_grants',
  'directory_account_links', 'user_external_identities', 'directory_accounts', 'directory_integrations', 'roles',
  'role_permissions', 'permissions',
]
const FACT_WRITE = new RegExp(`\\b(?:INSERT INTO|UPDATE|DELETE FROM)\\s+(?:ONLY\\s+)?(?:${USER_FACT_TABLES.join('|')})\\b(?!\\.)`)
const FACT_HELPER = /\b(?:assignUserRoles|unassignUserRoles|grantNamespaceAdmissions|writeUserNamespaceAdmission|disableNamespaceAdmissionsWithoutRoles|writeAuthorizationException|revokeLockedLegacyUserPermission|syncLegacyAdminProfile|supersedeDeprovisionEvidenceForAccessGraphWrite|upsertDingTalkGrants)\s*\(/
const DECLARATION = /\bdeclare(?:UsersForAccessGraphWrite|UserAccess)\(/
const OPENS = /\b[A-Za-z]*[Tt]ransaction\(\s*(?:[\w.]+,\s*)?async \(|\basync function \w+\(/g

type Group =
  /** The caller declares in the same transaction, before the call. */
  | 'declares-before'
  /** The caller runs inside the central entry, which declares the targets of the plan. */
  | 'inside-central-entry'
  /** The caller is reached only from a transaction that declared a complete set; the helper asks first. */
  | 'inside-complete-set'
  /** The caller declares nothing; its transaction writes no table of user facts. */
  | 'undeclared-no-fact-write'

type Site = { line: number; group: Group; before: string; body: string }

/** Every call of `call` in `file`, with the text from the start of its transaction to the call and the text of the whole transaction. */
function callers(file: string, call: RegExp): Array<{ line: number; before: string; body: string }> {
  const text = read(file)
  const lines = text.split('\n')
  const found: Array<{ line: number; before: string; body: string }> = []
  for (const match of text.matchAll(call)) {
    const at = match.index ?? 0
    let opensAt = -1
    for (const open of text.slice(0, at).matchAll(OPENS)) opensAt = open.index ?? -1
    const line = text.slice(0, at).split('\n').length
    const openLine = opensAt < 0 ? line : text.slice(0, opensAt).split('\n').length
    // The transaction ends at the first later line that closes at the indentation of the line that opened it.
    const indent = lines[openLine - 1].length - lines[openLine - 1].trimStart().length
    let end = openLine
    while (end < lines.length && !(lines[end].startsWith(`${' '.repeat(indent)}}`) && lines[end].length - lines[end].trimStart().length === indent)) end += 1
    const uncommented = (from: number, to: number) => lines.slice(from, to).filter((one) => !/^\s*(?:\/\/|\*)/.test(one)).join('\n')
    found.push({ line, before: uncommented(openLine - 1, line - 1), body: uncommented(openLine - 1, end + 1) })
  }
  return found
}

function classify(file: string, call: RegExp, groups: readonly Group[]): Site[] {
  const found = callers(file, call)
  expect(found.map((one) => one.line).length, `${file}: number of callers`).toBe(groups.length)
  return found.map((one, index) => ({ ...one, group: groups[index] }))
}

function check(file: string, sites: Site[]): string[] {
  const problems: string[] = []
  for (const site of sites) {
    const at = `${file}:${site.line}`
    if (site.group === 'declares-before' && !DECLARATION.test(site.before)) problems.push(`${at}: no declaration between the start of the transaction and the call`)
    if (site.group === 'inside-central-entry' && !/withAuthorizationInputTransaction\(context\.plan, async \(tx\) => \{/.test(site.before)) problems.push(`${at}: not inside the central entry`)
    if (site.group === 'undeclared-no-fact-write') {
      if (DECLARATION.test(site.before)) problems.push(`${at}: listed as undeclared, but it declares`)
      const write = FACT_WRITE.exec(site.body)?.[0] ?? FACT_HELPER.exec(site.body)?.[0]
      if (write) problems.push(`${at}: undeclared, and its transaction writes user facts (${write.trim()})`)
    }
  }
  return problems
}

describe('callers of the helpers that lock a user row without declaring it', () => {
  it('the attendance target read, with the row lock: two commands inside the central entry, two reads that write nothing', () => {
    const commands = classify('admin/attendance-role-commands.ts', /resolveBatchUsers\(\[\.\.\.context\.userIds\], \{ kind: 'global' \}, runQuery, true\)/g, ['inside-central-entry', 'inside-central-entry'])
    expect(check('admin/attendance-role-commands.ts', commands)).toEqual([])
    // The rows locked are those of the targets of the plan, which the central entry declares exclusive.
    const source = read('admin/attendance-role-commands.ts')
    expect(source).toContain('plan: buildPlan(intent, roleIds, subjects, targetIds(userIds)),')
    expect(source).toMatch(/return Object\.freeze\(\{\n\s+intent,\n\s+roleIds: Object\.freeze\(\[\.\.\.roleIds\]\),\n\s+userIds: targets,\n\s+admissionUserIds: targets,/)

    const reads = classify('routes/attendance-admin.ts', /resolveBatchUsers\([^)]*, true\)/g, ['undeclared-no-fact-write', 'undeclared-no-fact-write'])
    expect(check('routes/attendance-admin.ts', reads)).toEqual([])
    // No other file calls it with the row lock.
    const elsewhere = walk(SRC).filter((file) => !['admin/attendance-role-commands.ts', 'routes/attendance-admin.ts', 'admin/attendance-role-target-read.ts'].includes(file))
      .filter((file) => /resolveBatchUsers\(/.test(read(file)))
    expect(elsewhere).toEqual([])
    // The remaining call of the route file passes no row lock.
    expect(read('routes/attendance-admin.ts').match(/resolveBatchUsers\([^)]*\)/g)).toHaveLength(3)
    expect(read('routes/attendance-admin.ts')).toContain('await resolveBatchUsers(userIds, preflightScope, query, false)')
  })

  it('the central entry declares the users of its plan before the world lock, the targets exclusive and the witnesses shared', () => {
    const entry = read('rbac/authorization-input-lock.ts')
    const declares = entry.indexOf('if (own) await declareUsersForAccessGraphWrite({ query }, normalized.declared.exclusive, { shared: normalized.declared.shared,')
    const world = entry.indexOf('const result = await query(AUTHORIZATION_INPUT_STATEMENTS.worldExclusiveTry)')
    expect(declares).toBeGreaterThan(0)
    expect(world).toBeGreaterThan(declares)
    expect(entry).toContain('declared: declaredUserKeys({ userIds, admissionUserIds }, { userIds: witnessUserIds, admissionUserIds: witnessAdmissionUserIds }),')
  })

  it('the lock of the subjects of an access decision: seven callers, three of them declare first', () => {
    const sites = classify('routes/admin-users.ts', /await lockSharedAccessSubjects\(client, /g, [
      'undeclared-no-fact-write', // scope template departments
      'undeclared-no-fact-write', // scope template member groups
      'undeclared-no-fact-write', // delegation activation
      'undeclared-no-fact-write', // platform member groups
      'declares-before', // delegated role change
      'declares-before', // a new invitation, which writes no user fact
      'declares-before', // status change
    ])
    expect(check('routes/admin-users.ts', sites)).toEqual([])
    const project = 'services/stock-preparation-project-delete-authority.ts'
    expect(read(project).match(/\blockSharedAccessSubjects\s*\(/g)).toHaveLength(1)
    const projectCalls = classify(project, /await lockSharedAccessSubjects\(client, /g, ['undeclared-no-fact-write'])
    expect(check(project, projectCalls)).toEqual([])
    expect(read(project)).toContain('await lockSharedAccessSubjects(client, [actor], { lockOnly: true })')
    const elsewhere = walk(SRC).filter((file) => !['routes/admin-users.ts', 'routes/roles.ts', 'admin/platform-actor-authority.ts', project].includes(file)).filter((file) => /lockSharedAccessSubjects\(/.test(read(file)))
    expect(elsewhere).toEqual([])
  })

  it('the role routes reach that lock through three helpers of their own file; every transaction that ends there declares first', () => {
    // One call of the lock, inside the authority helper.
    const inner = callers('routes/roles.ts', /await lockSharedAccessSubjects\(client, /g)
    expect(inner).toHaveLength(1)
    expect(inner[0].before).toMatch(/^async function lockRoleCatalogAuthority\(/)
    expect(read('routes/roles.ts').match(/\blockSharedAccessSubjects\(/g)).toHaveLength(1)
    // The authority helper has three callers: the check of who may change the catalogue, the grant helper, and the
    // delete, which declares every member of the role and the operator.
    const authority = callers('routes/roles.ts', /await lockRoleCatalogAuthority\(client, /g)
    expect(authority).toHaveLength(3)
    expect(authority[0].before).toMatch(/^async function assertRoleCatalogAuthority\(/)
    expect(authority[1].before).toMatch(/^async function assertRoleGrantAuthority\(/)
    expect(check('routes/roles.ts', [{ ...authority[2], group: 'declares-before' }])).toEqual([])
    expect(authority[2].before).toContain("await declareUsersForAccessGraphWrite(client, plannedMemberIds, { shared: actorId ? [actorId] : [], deadlineAt })")
    // The catalogue check has three callers, create, update and delete: each declares the operator.
    const catalogue = classify('routes/roles.ts', /await assertRoleCatalogAuthority\(client, /g, ['declares-before', 'declares-before', 'declares-before'])
    expect(check('routes/roles.ts', catalogue)).toEqual([])
    // The grant helper has two callers, create and update: each declares the operator.
    const grants = classify('routes/roles.ts', /await assertRoleGrantAuthority\(\{ client, /g, ['declares-before', 'declares-before'])
    expect(check('routes/roles.ts', grants)).toEqual([])
    // In all three the declaration is the first statement of the transaction.
    const opened = read('routes/roles.ts').match(/await transaction\(async \(client\) => \{\n(?:\s*\/\/[^\n]*\n)*\s*await declareUsersForAccessGraphWrite\(client, /g)
    expect(opened).toHaveLength(3)
    expect(read('routes/roles.ts').match(/await transaction\(async \(client\) => \{/g)).toHaveLength(3)
  })

  it('the entries of the credential chain that lock the row of their user: six callers, each after a declaration of that user', () => {
    const routes = classify('routes/admin-users.ts', /await guardAdminLegacyGrantSwitch(?:Set)?\(client, /g, ['declares-before', 'declares-before'])
    expect(check('routes/admin-users.ts', routes)).toEqual([])
    const memberFile = 'directory/member-comparison.ts'
    const grant = classify(memberFile, /await guardAdminLegacyGrantSwitch\(client, /g, ['declares-before'])
    expect(check(memberFile, grant)).toEqual([])
    expect(grant[0].before.split('\n').map(line => line.trim())).toEqual([
      'await transaction(async (client) => {',
      'await declareUsersForAccessGraphWrite(client, [userId])',
      'await lockUsersForAccessGraphWrite(client, [userId])',
      'await assertCurrent(client, evidence.id!)',
      'await assertUsersCanEnableDingTalkGrant(client, [userId])',
    ])
    expect(grant[0].body).toMatch(/await guardAdminLegacyGrantSwitch\(client, \{\s*userId,\s*actorId,\s*enabled: true,\s*\}\)\s+await upsertDingTalkGrants\(client, \[userId\], true, actorId\)/)
    const recycle = classify('admin/user-recycle.ts', /await sealExactAndCredentialSessions\(client, /g, ['declares-before'])
    expect(check('admin/user-recycle.ts', recycle)).toEqual([])
    const unbind = classify('directory/directory-sync.ts', /await sealExactAndCredentialSessions\(client, /g, ['declares-before'])
    expect(check('directory/directory-sync.ts', unbind)).toEqual([])
    const ledger = classify('directory/deprovision-ledger.ts', /await finishDeprovisionCredentials\(client, /g, ['inside-complete-set'])
    expect(ledger).toHaveLength(1)
    // Inside a complete set the chain asks before it locks the row, and before its watermark lock.
    const chain = read('auth/strict-credential-chain.ts')
    expect(chain).toMatch(/async function reselectHeldUser\(client: QueryClient, userId: string\): Promise<void> \{\n  requireDeclaredForWrite\(\[userId\]\)\n/)
    expect(chain).toContain('  requireDeclaredForWrite(prelockIds)\n')
    const entries = /\b(?:guardAdminLegacyGrantSwitch|guardAdminLegacyGrantSwitchSet|sealExactAndCredentialSessions|finishDeprovisionCredentials|applySelectedCredentialLegs)\(/
    expect(read(memberFile).match(new RegExp(entries.source, 'g'))).toHaveLength(1)
    const elsewhere = walk(SRC).filter((file) => !['routes/admin-users.ts', 'admin/user-recycle.ts', 'directory/directory-sync.ts', 'directory/deprovision-ledger.ts', 'auth/strict-credential-chain.ts', memberFile].includes(file))
      .filter((file) => entries.test(read(file)))
    expect(elsewhere).toEqual([])
  })

  it('the profile update that locks the user row declares the user first', () => {
    const source = read('routes/admin-users.ts')
    const declares = source.indexOf('          await declareUsersForAccessGraphWrite(client, [userId], { deadlineAt })\n          const locked = await client.query(\n            `SELECT ${ADMIN_USER_PROFILE_SELECT}\n             FROM users\n             WHERE id = $1\n             FOR UPDATE`,')
    expect(declares).toBeGreaterThan(0)
  })

  it('the entry that joins a transaction opened elsewhere has no caller in production', () => {
    // It declares nothing itself: the owner of the transaction declares at its own entry. So a caller
    // is the place where that has to be true. Today there is none; the first one fails here until it
    // is shown to run where its users are a declared complete set.
    const CALL = /\benterAuthorizationInputTransaction\s*\(/
    const repo = path.resolve(SRC, '../../..')
    const roots = ['packages/core-backend/src', 'packages/core-backend/scripts', 'scripts', 'plugins']
    const sources = (dir: string): string[] => {
      const full = path.join(repo, dir)
      if (!fs.existsSync(full)) return []
      return fs.readdirSync(full, { withFileTypes: true }).flatMap((entry) => {
        const relative = `${dir}/${entry.name}`
        if (entry.isDirectory()) return ['node_modules', 'dist', 'tests', '__tests__'].includes(entry.name) ? [] : sources(relative)
        return /\.(?:ts|mts|cts|js|mjs|cjs)$/.test(entry.name) ? [relative] : []
      })
    }
    const code = (file: string) => fs.readFileSync(path.join(repo, file), 'utf8').split('\n').filter((line) => !/^\s*(?:\/\/|\*|\/\*\*)/.test(line)).join('\n')
    const DEFINES = 'packages/core-backend/src/rbac/authorization-input-lock.ts'
    const callers = roots.flatMap(sources).filter((file) => file !== DEFINES && CALL.test(code(file)))
    expect(callers).toEqual([])
    // The module defines it once and calls it nowhere.
    expect(code(DEFINES).match(/\benterAuthorizationInputTransaction\b/g)).toHaveLength(1)
    // The two callers the entry would accept are the two writers that declare a complete set.
    const entry = read('rbac/authorization-input-lock.ts')
    expect(entry).toMatch(/directory_sync:[^\n]*PROJECTION_GRANT/)
    expect(entry).toMatch(/controlled_handover:[^\n]*CASCADE_PARENT_DELETE/)
    expect(read('directory/directory-sync.ts')).toContain('await declareUsersForAccessGraphWrite(client, declaredUserIds, { complete: true })')
    expect(read('directory/controlled-handover.ts').match(/await declareUsersForAccessGraphWrite\(c, declaredUserIds, \{ complete: true \}\)/g)).toHaveLength(2)
  })

  it('POSITIVE CONTROL: a caller listed as undeclared that writes user facts is reported, and so is a listed declaration that is missing', () => {
    const body = ['await transaction(async (client) => {', '  const subjects = await lockSharedAccessSubjects(client, [userId])', "  await client.query('UPDATE user_roles SET role_id = $1', [roleId])", '})'].join('\n')
    expect(check('sample.ts', [{ line: 2, group: 'undeclared-no-fact-write', before: body.split('\n')[0], body }])).toEqual(['sample.ts:2: undeclared, and its transaction writes user facts (UPDATE user_roles)'])
    const helper = body.replace("await client.query('UPDATE user_roles SET role_id = $1', [roleId])", 'await assignUserRoles({ userIds: [userId] })')
    expect(check('sample.ts', [{ line: 2, group: 'undeclared-no-fact-write', before: body.split('\n')[0], body: helper }])[0]).toContain('assignUserRoles(')
    expect(check('sample.ts', [{ line: 2, group: 'declares-before', before: body.split('\n')[0], body }])).toEqual(['sample.ts:2: no declaration between the start of the transaction and the call'])
    expect(check('sample.ts', [{ line: 3, group: 'declares-before', before: 'await transaction(async (client) => {\n  await declareUsersForAccessGraphWrite(client, [userId])', body }])).toEqual([])
    // A write of a table that is not one of user facts is not reported.
    expect(check('sample.ts', [{ line: 2, group: 'undeclared-no-fact-write', before: body.split('\n')[0], body: body.replace('UPDATE user_roles SET', 'UPDATE delegated_role_scope_templates SET') }])).toEqual([])
  })
})

function walk(dir: string, base = dir): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) return entry.name === '__tests__' || entry.name === 'migrations' ? [] : walk(full, base)
    return entry.name.endsWith('.ts') ? [path.relative(base, full)] : []
  })
}
