/**
 * Closed population of the sites that lock or write a `users` row, write the session watermark,
 * write another table of user authorization facts, or call a user lock helper. The scan and the
 * ledger must be equal in both directions, and the fact writers agree with the registry of
 * authorization input writers.
 *
 * This guard is about where the sites are. That a transaction declares its users before any other
 * lock is asserted in the source of every declaring file by the last but one section here, and in
 * the statements issued by the statement-order tests of each entry and by the real-database suite.
 */
import fs from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { SESSION_LOCK_SITES, USER_ACCESS_ANCHORED_SITES, USER_ACCESS_SITE_LEDGER, type UserAccessProtocolState } from '../helpers/user-access-site-ledger'
import { AUTHORIZATION_INPUT_WRITERS } from '../../src/rbac/authorization-input-writers'
import { countLateAcquisitions, countSessionLockSites, countUserAccessSites, scanLateAcquisitions, scanSessionLockSites, scanUserAccessSites, scanUserAccessStageHelperReferences, USER_ACCESS_SCAN_ROOTS, USER_AUTHORIZATION_FACT_TABLES, userAuthorizationFactTablesWritten } from '../helpers/user-access-site-scan'

const REPO_ROOT = path.resolve(__dirname, '../../../..')
const scan = scanUserAccessSites(REPO_ROOT)

const NEVER_DECLARES: readonly UserAccessProtocolState[] = ['writer-unverified', 'reader-unverified', 'inside-complete-set', 'migration', 'ops-script', 'synthetic-disposable', 'plugin', 'test-config']

describe('user access site ledger', () => {
  it('keeps the second-stage helpers dormant outside the transaction protocol modules', () => {
    expect(scanUserAccessStageHelperReferences(REPO_ROOT)).toEqual({
      'packages/core-backend/src/auth/user-access-lock.ts': 14,
      'packages/core-backend/src/auth/user-access-protocol-stage.ts': 2,
      'packages/core-backend/src/auth/user-access-scope.ts': 5,
      'packages/core-backend/src/auth/user-access-transaction.ts': 5,
    })
  })

  it('walks the real tree', () => {
    expect(scan.files).toBeGreaterThan(2000)
    expect(fs.existsSync(path.join(REPO_ROOT, 'packages/core-backend/src/auth/user-access-lock.ts'))).toBe(true)
  })

  it('every discovered file is registered with the same site counts, and every registered file is discovered', () => {
    const discovered = Object.keys(scan.sites).sort()
    const registered = Object.keys(USER_ACCESS_SITE_LEDGER).sort()
    expect(discovered.filter((file) => !(file in USER_ACCESS_SITE_LEDGER)), 'discovered but not registered').toEqual([])
    expect(registered.filter((file) => !(file in scan.sites)), 'registered but not discovered').toEqual([])
    const drift = discovered
      .filter((file) => JSON.stringify(sorted(scan.sites[file])) !== JSON.stringify(sorted(USER_ACCESS_SITE_LEDGER[file].sites)))
      .map((file) => ({ file, discovered: sorted(scan.sites[file]), registered: sorted(USER_ACCESS_SITE_LEDGER[file].sites) }))
    expect(drift, 'site counts differ').toEqual([])
  })

  it('a state matches what the file contains', () => {
    const problems: string[] = []
    for (const [file, entry] of Object.entries(USER_ACCESS_SITE_LEDGER)) {
      const declarations = entry.sites.declaration ?? 0
      if (entry.state === 'declares' && (declarations < 1 || !entry.note)) problems.push(`${file}: declares without a declaration call or without a note`)
      if (NEVER_DECLARES.includes(entry.state) && declarations > 0) problems.push(`${file}: ${entry.state} with a declaration call`)
      if (entry.state === 'module-entry' && ((entry.sites.lockHelper ?? 0) < 1 || declarations > 0 || !entry.note)) problems.push(`${file}: module-entry without a module row entry call`)
      if (entry.state === 'migration' && !file.includes('/migrations/')) problems.push(`${file}: migration outside a migrations directory`)
      if (entry.state === 'plugin' && !file.startsWith('plugins/')) problems.push(`${file}: plugin outside plugins`)
      if (entry.state === 'ops-script' && !(file.startsWith('scripts/') || file.startsWith('packages/core-backend/scripts/'))) problems.push(`${file}: ops-script outside a scripts directory`)
    }
    expect(problems).toEqual([])
    const states = Object.values(USER_ACCESS_SITE_LEDGER).map((entry) => entry.state)
    expect(states.filter((state) => state === 'module')).toHaveLength(1)
    expect(states.filter((state) => state === 'row-helper')).toHaveLength(1)
    expect(USER_ACCESS_SITE_LEDGER['packages/core-backend/src/auth/user-access-lock.ts'].state).toBe('module')
    expect(USER_ACCESS_SITE_LEDGER['packages/core-backend/src/directory/access-graph-mutex.ts'].state).toBe('row-helper')
  })

  it('the files that declare are exactly these, with these numbers of declaration calls', () => {
    const declaring = Object.entries(USER_ACCESS_SITE_LEDGER)
      .filter(([, entry]) => (entry.sites.declaration ?? 0) > 0)
      .map(([file, entry]) => [file.replace('packages/core-backend/src/', ''), entry.sites.declaration])
    expect(declaring).toEqual([
      ['packages/core-backend/scripts/dingtalk-corp-backfill.ts', 1],
      ['admin/user-recycle.ts', 4],
      ['auth/admin-grant-local-credential.ts', 1],
      ['auth/dingtalk-identity-repair.ts', 1],
      ['auth/dingtalk-oauth.ts', 6],
      ['auth/invite-accept-writes.ts', 1],
      ['auth/session-revocation.ts', 1],
      ['auth/user-activate.ts', 1],
      ['directory/access-graph-mutex.ts', 1],
      ['directory/controlled-handover.ts', 2],
      ['directory/deprovision-evidence-api.ts', 2],
      ['directory/directory-sync.ts', 4],
      ['directory/local-directory-org.ts', 1],
      ['directory/local-member-profile.ts', 1],
      ['directory/member-comparison.ts', 1],
      ['rbac/authorization-input-lock.ts', 1],
      ['org/home-org.ts', 1],
      ['routes/admin-user-batch.ts', 2],
      ['routes/admin-users.ts', 7],
      ['routes/attendance-roster.ts', 1],
      ['routes/auth.ts', 2],
      ['routes/elearning-assignment-results.ts', 1],
      ['routes/roles.ts', 3],
      ['services/elearning-onboarding-certificates.ts', 1],
      ['services/elearning-onboarding-followup.ts', 1],
      ['services/elearning-onboarding.ts', 1],
    ])
  })

  it('a script excluded as synthetic shows, in its file, every line that confines it to a database it builds itself', () => {
    const synthetic = Object.entries(USER_ACCESS_SITE_LEDGER).filter(([, entry]) => entry.state === 'synthetic-disposable')
    expect(synthetic.map(([file]) => file)).toEqual(['packages/core-backend/scripts/verify-recovery-manual-checkpoint.mts'])
    const problems: string[] = []
    for (const [file, entry] of synthetic) {
      const text = fs.readFileSync(path.join(REPO_ROOT, file), 'utf8')
      if (!entry.note || (entry.anchors ?? []).length < 4) problems.push(`${file}: excluded without a note or with too few anchors`)
      for (const anchor of entry.anchors ?? []) {
        // An anchor is a whole source line of the file, not a fragment of a comment.
        if (!text.split('\n').some((line) => line.trim() === anchor)) problems.push(`${file}: missing ${anchor}`)
      }
      if (!(file.startsWith('scripts/') || file.startsWith('packages/core-backend/scripts/'))) problems.push(`${file}: synthetic outside a scripts directory`)
    }
    expect(problems).toEqual([])
    // Only this state carries anchors: no other entry is excused by them.
    expect(Object.entries(USER_ACCESS_SITE_LEDGER).filter(([, entry]) => entry.anchors && entry.state !== 'synthetic-disposable')).toEqual([])
  })

  it('the Qian fixture checks its empty test database before seeding users and grants, then locks only the stock record for a mutation', () => {
    const file = 'scripts/ops/qian-cross-system-fixture.mjs'
    const text = fs.readFileSync(path.join(REPO_ROOT, file), 'utf8')
    expect(USER_ACCESS_SITE_LEDGER[file].state).toBe('ops-script')
    expect(userAuthorizationFactTablesWritten(text)).toEqual([
      'permissions', 'role_permissions', 'roles', 'user_namespace_admissions', 'user_orgs', 'user_roles',
    ])
    const seed = text.slice(text.indexOf('async function seedDatabase('), text.indexOf('export function fixtureMutationIdentity('))
    const check = seed.indexOf("database.occupied === false, 'EMPTY_FIXTURE_DATABASE_REQUIRED'")
    expect(check).toBeGreaterThan(-1)
    expect(seed.slice(0, check)).toMatch(/SELECT current_database\(\) AS name, EXISTS \(\s+SELECT 1 FROM users/)
    expect(countUserAccessSites(seed.slice(check))).toEqual({ write: 1, factWrite: 8 })
    // The scanner conservatively counts a locking query that joins users even with an explicit OF list.
    expect(text).toMatch(/JOIN users u ON u\.id=b\.owner_id[^;`]*FOR UPDATE OF r`/)
  })

  it('a file whose sites are inside a complete set opens no transaction, asks before every row lock, and is reached from the callers named', () => {
    const INSIDE: Record<string, { entry: string; callers: string[] }> = {
      'packages/core-backend/src/directory/deprovision-ledger.ts': { entry: 'applyDirectoryDeprovisionCandidate', callers: ['packages/core-backend/src/directory/directory-sync.ts'] },
    }
    const registered = Object.entries(USER_ACCESS_SITE_LEDGER).filter(([, entry]) => entry.state === 'inside-complete-set').map(([file]) => file)
    expect(registered).toEqual(Object.keys(INSIDE))
    const sources = Object.keys(USER_ACCESS_SITE_LEDGER).filter((file) => file.startsWith('packages/core-backend/src/'))
    for (const [file, { entry, callers }] of Object.entries(INSIDE)) {
      const text = fs.readFileSync(path.join(REPO_ROOT, file), 'utf8')
      expect(USER_ACCESS_SITE_LEDGER[file].note, file).toBeTruthy()
      expect(text, file).not.toMatch(/\btransaction\(\s*async/)
      // Every row lock on a user in the file has the question right above it.
      const rowLocks = [...text.matchAll(/FROM users WHERE id = \$1::text FOR UPDATE/g)]
      expect(rowLocks.length, file).toBe(USER_ACCESS_SITE_LEDGER[file].sites.rowLock)
      for (const lock of rowLocks) {
        const before = text.slice(Math.max(0, (lock.index ?? 0) - 400), lock.index)
        expect(before, file).toMatch(/requireDeclaredForWrite\(\[localUserId\]\)\n\s*const locked = await client\.query\(\n\s*`SELECT id $/)
      }
      const call = new RegExp(`\\b${entry}\\(`)
      const calling = sources.filter((source) => source !== file && call.test(fs.readFileSync(path.join(REPO_ROOT, source), 'utf8')))
      expect(calling, entry).toEqual(callers)
    }
  })

  it('the corp backfill script declares its users, then takes the identity maintenance lock and its table locks, then locks the user rows', () => {
    const text = fs.readFileSync(path.join(REPO_ROOT, 'packages/core-backend/scripts/dingtalk-corp-backfill.ts'), 'utf8')
    const at = (needle: string): number => {
      const first = text.indexOf(needle)
      expect(first, needle).toBeGreaterThan(-1)
      expect(text.indexOf(needle, first + 1), `${needle} occurs once`).toBe(-1)
      return first
    }
    const order = [
      at('await declareUserAccess(client, { exclusive: users })'),
      at("pg_advisory_xact_lock(hashtext('directory:identity-maintenance'))"),
      at('LOCK TABLE directory_integrations, directory_accounts, directory_account_links IN SHARE MODE NOWAIT'),
      at('LOCK TABLE user_external_identities IN SHARE ROW EXCLUSIVE MODE NOWAIT'),
      at('FROM users WHERE id=ANY($1::text[]) ORDER BY id FOR UPDATE'),
    ]
    expect(order).toEqual([...order].sort((left, right) => left - right))
    // The declared users are the users whose rows are locked: one list feeds both.
    expect(text).toContain("const lockedUsers = await client.query('SELECT id FROM users WHERE id=ANY($1::text[]) ORDER BY id FOR UPDATE', [users])")
  })

  it('declares results and onboarding users together before locking and validating the actor session', () => {
    const runtime = fs.readFileSync(path.join(REPO_ROOT, 'packages/core-backend/src/services/elearning-pilot-runtime.ts'), 'utf8')
    const route = fs.readFileSync(path.join(REPO_ROOT, 'packages/core-backend/src/routes/elearning-assignment-results.ts'), 'utf8')
    const onboarding = fs.readFileSync(path.join(REPO_ROOT, 'packages/core-backend/src/routes/elearning-onboarding.ts'), 'utf8')
    expect(runtime).toContain("import { userAccessTransaction } from '../auth/user-access-transaction'")
    expect(runtime).toContain('createElearningAssignmentResultsRouter({ db: { transaction: userAccessTransaction }, env })')
    expect(runtime).toContain('createElearningOnboardingRouter({ db: { transaction: userAccessTransaction }, env })')
    expect(route).toContain('return operation(tx, await readElearningResultActor(tx, req, env), req)')
    expectInOrder(route, [
      'const additional = planUsers ? await planUsers(orgId) : []',
      'await declareUserAccess(tx, { shared: [actorId, ...additional] })',
      'FOR SHARE OF account, membership, session',
      'await validateStrictSession(query, token, actorId)',
    ])
    expectInOrder(onboarding, [
      'await readElearningResultActor(tx, req, env, target ? async orgId => {',
      "if (target === 'profile')", 'return [id]',
      'plan = await planOnboardingBatch(tx,', 'return plan ? [plan.ownerId, ...plan.userIds] : []',
      'if (!actor.isGlobalAdmin || !actor.canExportExamResults',
      'await isActiveElearningMember(tx, actor.orgId, actor.actorId)',
      'return action(tx, actor, req, plan)',
    ])
  })

  it('runs all onboarding timer transactions through the user access entry and locks only planned learners', () => {
    const read = (file: string) => fs.readFileSync(path.join(REPO_ROOT, 'packages/core-backend/src', file), 'utf8')
    const host = read('index.ts')
    expect(host).toContain("import { userAccessTransaction } from './auth/user-access-transaction'")
    expect(host).toContain('await runDueElearningOnboarding({ query: db.query.bind(db), transaction: userAccessTransaction })')
    const batches = read('services/elearning-onboarding.ts')
    expectInOrder(batches, [
      'const plan = await planOnboardingBatch(tx, key)',
      'await declareUserAccess(tx, { shared: [plan.ownerId, ...plan.userIds] })',
      'await runOnboardingBatch(tx, plan, true, env)',
    ])
    // The three conditional user row locks are assembled from SQL fragments.
    expect(batches).toContain('u.id = ANY($7::text[]) ORDER BY u.id FOR SHARE OF u, m')
    const followups = read('services/elearning-onboarding-followup.ts')
    expectInOrder(followups, [
      'pendingEvents(false)', 'await declareUserAccess(tx, { shared: [owner, ...planned] })',
      'await verifyOnboardingOwner(tx, orgId, owner)', 'pendingEvents(true)',
    ])
    expect(followups).toContain('m.user_id = ANY($3::text[]) ORDER BY u.id FOR SHARE OF u, membership, m, c, e')
    const certificates = read('services/elearning-onboarding-certificates.ts')
    expectInOrder(certificates, [
      'graduates(false)', 'await declareUserAccess(tx, { shared: [...owners, ...planned] })',
      'await verifyOnboardingOwner(tx, orgId, owner)', 'graduates(true)',
    ])
    expect(certificates).toContain('m.user_id = ANY($3::text[]) ORDER BY m.user_id, m.id FOR SHARE OF m, member, u')
  })

  it('the ordinary session issue takes the key of the account shared before it locks the row, and a writer that does not finish in time means signing in again', () => {
    const text = fs.readFileSync(path.join(REPO_ROOT, 'packages/core-backend/src/routes/auth.ts'), 'utf8')
    const body = text.slice(text.indexOf('async function issueAuthSessionToken('), text.indexOf('async function getInviteTarget('))
    expect(body.length).toBeGreaterThan(500)
    const declaredAt = body.indexOf('await declareUsersForAccessGraphWrite(client, [], { shared: [user.id] })')
    const rowAt = body.indexOf("client.query('SELECT id FROM users WHERE id = $1 FOR SHARE', [user.id])")
    expect(declaredAt).toBeGreaterThan(-1)
    expect(rowAt).toBeGreaterThan(declaredAt)
    // The account is read, never written, by this transaction: it is not taken exclusive.
    expect(body).not.toMatch(/declareUsersForAccessGraphWrite\(client, \[user\.id\]/)
    expect(body.slice(declaredAt, rowAt)).toContain('if (isUserAccessBusyError(error)) throw sessionChanged()')
  })

  it('every anchored site is still present in its file', () => {
    const missing = USER_ACCESS_ANCHORED_SITES.filter(({ file, anchor }) => {
      const full = path.join(REPO_ROOT, file)
      return !fs.existsSync(full) || !fs.readFileSync(full, 'utf8').includes(anchor)
    }).map(({ file, anchor }) => `${file}: ${anchor}`)
    expect(missing).toEqual([])
    expect(USER_ACCESS_ANCHORED_SITES.map(({ kind }) => kind)).toEqual(expect.arrayContaining(['table-lock-from-constant', 'dynamic-write', 'dynamic-lock-excluded']))
  })
})

describe('authorization fact writers and the registry of authorization input writers', () => {
  // Classes of the registry that write nothing a member is judged by: catalogue inserts and cascade-parent content.
  const NOT_FACT_WRITERS = new Set(['C', 'P'])
  // Dynamic writers: the table comes from a parameter, so text discovery cannot attribute them; they are anchored sites.
  const DYNAMIC_ONLY = new Set(['packages/core-backend/src/routes/admin-routes.ts'])
  const registered = new Map<string, string[]>()
  for (const entry of AUTHORIZATION_INPUT_WRITERS) {
    if (NOT_FACT_WRITERS.has(entry.class)) continue
    registered.set(entry.file, [...(registered.get(entry.file) ?? []), entry.id])
  }
  // Tables both populations know: every table a registered statement names, that is also a fact table here.
  const sharedTables = new Set(AUTHORIZATION_INPUT_WRITERS.flatMap((entry) => entry.statements.map((statement) => statement.table))
    .filter((table) => table !== 'users' && (USER_AUTHORIZATION_FACT_TABLES as readonly string[]).includes(table)))

  it('the registry is not empty and shares membership, direct grant, admission and role content tables with this population', () => {
    expect(registered.size).toBeGreaterThan(15)
    expect([...sharedTables].sort()).toEqual(expect.arrayContaining(['role_permissions', 'roles', 'user_namespace_admissions', 'user_permissions', 'user_roles']))
  })

  it('every registered writer file is in the ledger with a write site, or is an anchored dynamic writer', () => {
    const missing = [...registered.keys()].filter((file) => {
      if (DYNAMIC_ONLY.has(file)) return !USER_ACCESS_ANCHORED_SITES.some((site) => site.file === file && site.kind === 'dynamic-write')
      const sites = USER_ACCESS_SITE_LEDGER[file]?.sites
      return !sites || ((sites.write ?? 0) + (sites.factWrite ?? 0) + (sites.factHelper ?? 0)) === 0
    })
    expect(missing).toEqual([])
  })

  it('every source file that writes a shared table is a registered writer', () => {
    const unregistered = Object.keys(scan.sites)
      .filter((file) => file.startsWith('packages/core-backend/src/') && !file.includes('/migrations/'))
      .filter((file) => userAuthorizationFactTablesWritten(fs.readFileSync(path.join(REPO_ROOT, file), 'utf8')).some((table) => sharedTables.has(table)))
      .filter((file) => !registered.has(file))
    expect(unregistered).toEqual([])
  })

  it('single-member intake writes only the directory account authorization fact and its preview writes none', () => {
    const writtenBy = (name: string) => userAuthorizationFactTablesWritten(
      fs.readFileSync(path.join(REPO_ROOT, 'packages/core-backend/src/directory', name), 'utf8'),
    )
    expect(writtenBy('single-member-intake.ts')).toEqual(['directory_accounts'])
    expect(writtenBy('directory-preview-members.ts')).toEqual([])
  })

  it('every administrator DingTalk grant upsert declares and locks the same users before its strict-connection check', () => {
    const calls: Array<{ file: string; users: string }> = []
    for (const file of Object.keys(scan.sites).sort()) {
      const source = fs.readFileSync(path.join(REPO_ROOT, file), 'utf8')
      for (const call of source.matchAll(/await upsertDingTalkGrants\(client, (\[userId\]|userIds),/g)) {
        const users = call[1]
        const at = call.index!
        const startsAt = source.lastIndexOf('transaction(async (client) => {', at)
        expect(startsAt, file).toBeGreaterThanOrEqual(0)
        const transaction = source.slice(startsAt, at)
        const declaration = transaction.indexOf('await declareUsersForAccessGraphWrite(client, ' + users)
        const lock = transaction.indexOf('await lockUsersForAccessGraphWrite(client, ' + users + ')')
        const identity = transaction.indexOf('await assertUsersCanEnableDingTalkGrant(client, ' + users + ')')
        const guard = transaction.indexOf('await guardAdminLegacyGrantSwitch' + (users === 'userIds' ? 'Set' : '') + '(client,')
        expect(declaration, file).toBeGreaterThanOrEqual(0)
        expect(lock, file).toBeGreaterThan(declaration)
        expect(identity, file).toBeGreaterThan(lock)
        expect(guard, file).toBeGreaterThan(identity)
        calls.push({ file, users })
      }
    }
    expect(calls).toEqual([
      { file: 'packages/core-backend/src/directory/member-comparison.ts', users: '[userId]' },
      { file: 'packages/core-backend/src/routes/admin-users.ts', users: '[userId]' },
      { file: 'packages/core-backend/src/routes/admin-users.ts', users: 'userIds' },
    ])
  })

  it('a file with a fact write site and no declaration is never registered as a reader', () => {
    const wrong = Object.entries(USER_ACCESS_SITE_LEDGER)
      .filter(([, entry]) => entry.state === 'reader-unverified' && ((entry.sites.factWrite ?? 0) + (entry.sites.factHelper ?? 0) + (entry.sites.write ?? 0) + (entry.sites.watermarkWrite ?? 0)) > 0)
      .map(([file]) => file)
    expect(wrong).toEqual([])
  })
})

describe('user access site population', () => {
  // One known member per source of population. Losing a root, an extension or a spelling drops it.
  it.each([
    ['plugin runtime file, shared row locks', 'plugins/plugin-attendance/index.cjs', 'rowLock', 7],
    ['plugin library file', 'plugins/plugin-attendance/lib/attendance-business-trip.cjs', 'rowLock', 1],
    ['shell script that writes user rows', 'scripts/ops/dingtalk-lifecycle-staging-canary-remote.sh', 'write', 1],
    ['PowerShell script that writes user rows', 'scripts/ops/multitable-onprem-bootstrap-admin.ps1', 'write', 1],
    ['script under the backend package', 'packages/core-backend/scripts/dingtalk-corp-backfill.ts', 'rowLock', 1],
    ['API token issuance user-access lock helper', 'packages/core-backend/src/multitable/api-token-service.ts', 'lockHelper', 1],
    ['row lock on a template relation', 'packages/core-backend/src/auth/admin-grant-browser-context.ts', 'rowLock', 2],
    ['explicit key share', 'packages/core-backend/src/auth/security-action-proof.ts', 'rowLock', 1],
    ['row lock inside a trigger installed by a migration', 'packages/core-backend/src/db/migrations/zzzz20261102150000_dingtalk_login_repairs.ts', 'rowLock', 1],
    ['literal table lock', 'packages/core-backend/src/directory/controlled-handover.ts', 'tableLock', 1],
    ['implicit row write', 'packages/core-backend/src/routes/admin-users.ts', 'write', 3],
    ['watermark write', 'packages/core-backend/src/auth/strict-credential-chain.ts', 'watermarkWrite', 1],
    ['row helper call', 'packages/core-backend/src/directory/directory-sync.ts', 'lockHelper', 4],
    ['membership write without a users row site', 'packages/core-backend/src/rbac/role-assignment.ts', 'factWrite', 2],
    ['role content and member removal', 'packages/core-backend/src/routes/roles.ts', 'factWrite', 8],
    ['admission write', 'packages/core-backend/src/rbac/namespace-admission.ts', 'factWrite', 3],
    ['direct grant write', 'packages/core-backend/src/admin/authorization-exception-write.ts', 'factWrite', 2],
    ['membership helper call from a command', 'packages/core-backend/src/admin/platform-role-unassign-command.ts', 'factHelper', 3],
  ] as const)('%s', (_what, file, kind, atLeast) => {
    expect(scan.sites[file]?.[kind] ?? 0).toBeGreaterThanOrEqual(atLeast)
  })

  it.each(USER_ACCESS_SCAN_ROOTS)('dropping the %s root loses registered files', (root) => {
    const reduced = scanUserAccessSites(REPO_ROOT, USER_ACCESS_SCAN_ROOTS.filter((candidate) => candidate !== root))
    const lost = Object.keys(USER_ACCESS_SITE_LEDGER).filter((file) => !(file in reduced.sites))
    expect(lost.length).toBeGreaterThan(0)
    expect(lost.every((file) => file.startsWith(`${root}/`))).toBe(true)
  })
})

describe('session-level advisory locks', () => {
  const found = scanSessionLockSites(REPO_ROOT)

  it('every session-level lock request is registered with the same counts, and every registered one is found', () => {
    const registered = Object.fromEntries(SESSION_LOCK_SITES.map(({ file, waiting, trying }) => [file, { ...(waiting ? { waiting } : {}), ...(trying ? { trying } : {}) }]))
    expect(found).toEqual(registered)
    expect(SESSION_LOCK_SITES.filter((site) => site.waiting).length).toBe(3)
  })

  it('every request that may wait shows, in its file, an idle connection and a bounded wait', () => {
    const missing: string[] = []
    for (const site of SESSION_LOCK_SITES) {
      if (!site.waiting) continue
      const text = fs.readFileSync(path.join(REPO_ROOT, site.file), 'utf8')
      if (!site.idle || !text.includes(site.idle)) missing.push(`${site.file}: idle`)
      if (!site.bound || !text.includes(site.bound)) missing.push(`${site.file}: bound`)
      // The idle evidence comes before the lock request in the file.
      const lock = text.search(/\bpg_advisory_lock(?:_shared)?\s*\(/)
      if (site.idle && text.includes(site.idle) && text.lastIndexOf(site.idle, lock + site.idle.length) === -1) missing.push(`${site.file}: idle after the request`)
    }
    expect(missing).toEqual([])
  })

  it('every request that may wait names the cases that show its conditions while the code runs, and each named case exists', () => {
    const shown = SESSION_LOCK_SITES.filter((site) => site.waiting).map((site) => {
      const runtime = site.runtime
      const present = (['idle', 'bound', 'released', 'unknownOutcome'] as const).filter((condition) => runtime?.[condition] !== undefined)
      const missing = present.filter((condition) => {
        const named = runtime![condition]!
        const text = fs.readFileSync(path.join(REPO_ROOT, named.file), 'utf8')
        return !text.includes(`it('${named.title}', async () => {`)
      })
      return { file: site.file.replace('packages/core-backend/src/', ''), present, missing, explained: (runtime?.notShown ?? '').length > 0, ends: runtime?.ends.how }
    })
    // What is shown for each request, and what is not, is this and nothing else.
    expect(shown).toEqual([
      { file: 'attendance/w4c0-identity.ts', present: ['idle', 'bound', 'released'], missing: [], explained: true, ends: 'ends-with-the-process' },
      { file: 'attendance/w7-context-source-transition.ts', present: ['idle', 'bound', 'released'], missing: [], explained: true, ends: 'ends-with-the-process' },
      { file: 'auth/security-action-attempt-admission.ts', present: ['bound', 'released', 'unknownOutcome'], missing: [], explained: true, ends: 'discarded-by-the-module' },
    ])
  })

  it('after an outcome that is not known the connection of a waiting request is not used again', () => {
    const SOURCE_ROOTS = ['packages/core-backend/src', 'packages/core-backend/scripts', 'scripts', 'plugins']
    const sources = (dir: string): string[] => fs.readdirSync(path.join(REPO_ROOT, dir), { withFileTypes: true }).flatMap((entry) => {
      const relative = `${dir}/${entry.name}`
      if (entry.isDirectory()) return ['node_modules', '__tests__', 'dist', 'tests'].includes(entry.name) ? [] : sources(relative)
      return /\.(?:ts|mts|cts|js|mjs|cjs)$/.test(entry.name) && !/\.test\.[a-z]+$/.test(entry.name) ? [relative] : []
    })
    const all = SOURCE_ROOTS.flatMap(sources)
    expect(all.length).toBeGreaterThan(500)
    for (const site of SESSION_LOCK_SITES) {
      if (!site.waiting) continue
      const ends = site.runtime!.ends
      if (ends.how === 'discarded-by-the-module') {
        expect(fs.readFileSync(path.join(REPO_ROOT, site.file), 'utf8'), site.file).toContain(ends.shows)
        continue
      }
      // The request is behind one exported function, and that function is called from the command
      // line entries named and from nowhere else in the sources.
      const call = new RegExp(`\\b${ends.reachedThrough}\\(`)
      const callers = all.filter((file) => {
        const text = fs.readFileSync(path.join(REPO_ROOT, file), 'utf8')
        const code = text.split('\n').filter((line) => !/^\s*(?:\/\/|\*|#)/.test(line)).join('\n')
        return call.test(code.replace(new RegExp(`export async function ${ends.reachedThrough}\\(`), ''))
      })
      expect(callers, ends.reachedThrough).toEqual([...ends.onlyCallers])
      // Each entry closes the pool after its main function: no connection outlives the process.
      for (const entry of ends.onlyCallers) expect(fs.readFileSync(path.join(REPO_ROOT, entry), 'utf8'), entry).toContain(ends.shows)
    }
  })

  it('no file that requests a waiting session-level lock also takes a user key or the gate itself', () => {
    const both = SESSION_LOCK_SITES.filter((site) => site.waiting).filter((site) => {
      const sites = scan.sites[site.file]
      return (sites?.declaration ?? 0) > 0 || (sites?.lockHelper ?? 0) > 0
    }).map((site) => site.file)
    expect(both).toEqual([])
  })

  it.each([
    ['a waiting request', "await c.query('SELECT pg_advisory_lock($1::bigint)', [key])", { waiting: 1 }],
    ['a shared waiting request, schema-qualified', "await c.query('SELECT pg_catalog.pg_advisory_lock_shared($1)', [key])", { waiting: 1 }],
    ['requests that never wait', "q('SELECT pg_try_advisory_lock($1)'); q('SELECT pg_try_advisory_lock_shared($1, $2)')", { trying: 2 }],
    ['transaction-level requests and unlocks', "q('SELECT pg_advisory_xact_lock($1)'); q('SELECT pg_try_advisory_xact_lock($1)'); q('SELECT pg_advisory_unlock($1)')", {}],
    ['a comment', "// SELECT pg_advisory_lock($1)", {}],
  ] as const)('counts: %s', (_what, source, expected) => {
    expect(countSessionLockSites(source)).toEqual(expected)
  })
})

describe('transactions of the files that declare', () => {
  // A transaction that declares is opened so that its keys are remembered and its deadline ends it:
  // through the transaction of key holders, which the declaring files import under the name the
  // database helper gives it, or through the central entry. The transaction function of the database
  // helper itself, a transaction on the pool manager and a connection taken by hand are outside both.
  const BYPASS = /poolManager\s*\.\s*get\s*\(\s*\)\s*\.\s*transaction\s*\(|getInternalPool\s*\(\s*\)\s*\.\s*connect\s*\(|import\s*\{[^}]*\btransaction\b[^}]*\}\s*from\s*'(?:\.\.?\/)+db\/pg'/
  const HOLDER = 'packages/core-backend/src/auth/user-access-transaction.ts'
  const read = (file: string) => fs.readFileSync(path.join(REPO_ROOT, 'packages/core-backend/src', file), 'utf8')

  it('no file with a declaration call or a call of the reader entry opens a transaction past the transaction of key holders', () => {
    const declaring = Object.entries(USER_ACCESS_SITE_LEDGER)
      .filter(([file, entry]) => file.startsWith('packages/core-backend/src/') && ((entry.sites.declaration ?? 0) > 0 || entry.state === 'module-entry'))
      .map(([file]) => file)
    expect(declaring.length).toBeGreaterThan(12)
    const bypassing = declaring.filter((file) => file !== HOLDER && BYPASS.test(fs.readFileSync(path.join(REPO_ROOT, file), 'utf8')))
    expect(bypassing).toEqual([])
  })

  it('the central entry and the session renewal open their transactions through it, and the database helper is as it was', () => {
    expect(read('rbac/authorization-input-lock.ts')).toContain('return userAccessTransaction((client) => handler(')
    expect(read('auth/AuthService.ts')).toContain('const result = await userAccessTransaction(async (client): Promise<Registration> => {')
    // The helper is pinned by another suite and is not the place of this protocol: it opens the pool transaction itself.
    expect(read('db/pg.ts')).toContain('return poolManager.get().transaction(handler)')
    expect(read('db/pg.ts')).not.toContain('user-access')
    expect(read('auth/user-access-transaction.ts')).toContain("import { transaction as helperTransaction } from '../db/pg'")
  })

  it('POSITIVE CONTROL — the three ways around are found', () => {
    expect(BYPASS.test('await poolManager.get().transaction(async (client) => { await declareUserAccess(client, d) })')).toBe(true)
    expect(BYPASS.test('const c = await poolManager.get()\n  .getInternalPool().connect()')).toBe(true)
    expect(BYPASS.test("import { query, transaction } from '../db/pg'")).toBe(true)
    expect(BYPASS.test("import { transaction as run } from '../../db/pg'")).toBe(true)
    expect(BYPASS.test("import { transaction } from '../auth/user-access-transaction'\nimport { query } from '../db/pg'")).toBe(false)
  })
})

describe('a declaration is the first lock of its transaction', () => {
  const DECLARATION = /\bdeclare(?:UsersForAccessGraphWrite|UserAccess)\(/g
  // Where a transaction begins, or a function that is handed one.
  const OPENS = /\b[A-Za-z]*[Tt]ransaction\(\s*async \(|\basync function \w+\(/g
  // Anything that takes a lock or writes.
  const LOCKS_OR_WRITES = /FOR (?:NO KEY )?UPDATE|FOR (?:KEY )?SHARE|LOCK TABLE|pg_advisory|\block[A-Z]\w*|\bacquire\w*Lock\(|\b(?:INSERT INTO|UPDATE \w+ SET|DELETE FROM)\b/
  // The two modules that define the declaration: what they call is the declaration itself.
  const DEFINES = ['packages/core-backend/src/auth/user-access-lock.ts', 'packages/core-backend/src/directory/access-graph-mutex.ts']

  /** For every declaration call: the code from where its transaction begins up to the call. */
  function beforeDeclarations(text: string): Array<{ line: number; opened: boolean; earlier: string | null }> {
    const found: Array<{ line: number; opened: boolean; earlier: string | null }> = []
    for (const call of text.matchAll(DECLARATION)) {
      const at = call.index ?? 0
      if (text.slice(Math.max(0, at - 9), at) === 'function ') continue
      const lineStart = text.lastIndexOf('\n', at) + 1
      if (/^\s*(?:\/\/|\*)/.test(text.slice(lineStart, at))) continue
      let opensAt = -1
      for (const open of text.slice(0, at).matchAll(OPENS)) opensAt = open.index ?? -1
      const code = (opensAt < 0 ? '' : text.slice(opensAt, at)).split('\n').filter((line) => !/^\s*(?:\/\/|\*)/.test(line)).join('\n')
      // The name of the function that is handed the transaction is not a call inside it.
      const body = code.replace(/^async function \w+\(/, '')
      found.push({ line: text.slice(0, at).split('\n').length, opened: opensAt >= 0, earlier: LOCKS_OR_WRITES.exec(body)?.[0] ?? null })
    }
    return found
  }

  it('in every file that declares, nothing locks or writes between the start of a transaction and its declaration', () => {
    const declaring = Object.entries(USER_ACCESS_SITE_LEDGER).filter(([file, entry]) => (entry.sites.declaration ?? 0) > 0 && !DEFINES.includes(file))
    expect(declaring.length).toBeGreaterThan(12)
    const inspected = declaring.map(([file, entry]) => {
      const found = beforeDeclarations(fs.readFileSync(path.join(REPO_ROOT, file), 'utf8'))
      return { file, declarations: found.length, registered: entry.sites.declaration, late: found.filter((one) => !one.opened || one.earlier !== null) }
    })
    // Each of the three onboarding transactions needs its own first declaration.
    // Account for them separately from the existing platform-wide count.
    const onboarding = inspected.filter(one => one.file.startsWith('packages/core-backend/src/services/elearning-onboarding'))
    expect(onboarding).toHaveLength(3)
    for (const one of onboarding) expect(one).toMatchObject({ declarations: 1, registered: 1, late: [] })
    const seen = inspected.filter(one => !onboarding.includes(one))
    expect(seen.filter((one) => one.declarations !== one.registered || one.late.length > 0)).toEqual([])
    expect(seen.reduce((sum, one) => sum + one.declarations, 0)).toBe(45)
  })

  it('POSITIVE CONTROL — a declaration after a row lock, a lock helper, a table lock, an advisory lock or a write is found; after settings it is not', () => {
    const inTransaction = (lines: string[]) => beforeDeclarations(['await transaction(async (client) => {', ...lines, '  await declareUsersForAccessGraphWrite(client, [userId])', '})'].join('\n'))
    expect(inTransaction(["  await client.query('SET TRANSACTION ISOLATION LEVEL READ COMMITTED')", '  // lockUsersForAccessGraphWrite( comes later'])).toEqual([{ line: 4, opened: true, earlier: null }])
    expect(inTransaction(['  await lockUsersForAccessGraphWrite(client, [userId])'])[0].earlier).toBe('lockUsersForAccessGraphWrite')
    expect(inTransaction(['  const users = await readRows(executor, statements.lockUser, [userId])'])[0].earlier).toBe('lockUser')
    expect(inTransaction(["  await client.query('SELECT id FROM users WHERE id = $1 FOR UPDATE', [userId])"])[0].earlier).toBe('FOR UPDATE')
    expect(inTransaction(["  await client.query('SELECT id FROM users WHERE id = $1 FOR SHARE', [userId])"])[0].earlier).toBe('FOR SHARE')
    expect(inTransaction(["  await client.query('LOCK TABLE user_external_identities IN SHARE MODE')"])[0].earlier).toBe('LOCK TABLE')
    expect(inTransaction(["  await client.query('SELECT pg_advisory_xact_lock($1)', [key])"])[0].earlier).toBe('pg_advisory')
    expect(inTransaction(['  await acquireSourceSyncFreezeLock(client, integrationId)'])[0].earlier).toBe('acquireSourceSyncFreezeLock(')
    expect(inTransaction(["  await client.query('UPDATE users SET name = $2 WHERE id = $1', [userId, name])"])[0].earlier).toBe('UPDATE users SET')
    expect(inTransaction(["  await client.query('INSERT INTO user_roles (user_id, role_id) VALUES ($1, $2)', [userId, roleId])"])[0].earlier).toBe('INSERT INTO')
    // A function that is handed the transaction: its own name is not a lock, a lock in its body is.
    expect(beforeDeclarations('export async function lockAndApply(client, userId) {\n  await declareUserAccess(client, { exclusive: [userId] })\n}')).toEqual([{ line: 2, opened: true, earlier: null }])
    expect(beforeDeclarations('export async function apply(client, userId) {\n  await lockNamespaceAdmissionWrites(client, userId)\n  await declareUserAccess(client, { exclusive: [userId] })\n}')[0].earlier).toBe('lockNamespaceAdmissionWrites')
    // A declaration with no transaction before it is reported, a definition is not a call.
    expect(beforeDeclarations('  declareUserAccess(client, { exclusive: [userId] })')).toEqual([{ line: 1, opened: false, earlier: null }])
    expect(beforeDeclarations('export async function declareUserAccess(client, declaration) {}')).toEqual([])
  })
})

describe('users added inside a central entry transaction', () => {
  const ENTRY = 'packages/core-backend/src/rbac/authorization-input-lock.ts'

  // The entry reads ahead the users a plan may add and refuses a user it did not declare. No number
  // of such users is signed, so a plan that has any is refused. No production work asks a central
  // entry token for more yet: the first one that does is registered here, with the signed number.
  it('no production source that works with a central entry token asks it for more users or admissions', () => {
    const found = scanLateAcquisitions(REPO_ROOT)
    expect(Object.keys(found).filter((file) => file !== ENTRY)).toEqual([])
  })

  it('POSITIVE CONTROL — a request is found whatever the token is called and however the request is built, and only next to the entry', () => {
    const uses = "import { withAuthorizationInputTransaction } from '../rbac/authorization-input-lock'\n"
    expect(countLateAcquisitions(`${uses}await tx.acquire({ userIds: [holderId] })`)).toBe(1)
    expect(countLateAcquisitions(`${uses}await token\n  .acquire (request)\nawait token.acquire(more)`)).toBe(2)
    expect(countLateAcquisitions('async function work(tx: AuthorizationInputTx) { await tx.acquire({ admissionUserIds: ids }) }')).toBe(1)
    // A commented request is none, and so is the acquire of something that is not the entry token.
    expect(countLateAcquisitions(`${uses}// await tx.acquire({ userIds: [holderId] })`)).toBe(0)
    expect(countLateAcquisitions('await leaderLock.acquire(key)')).toBe(0)
  })
})

describe('user access site discovery, statement by statement', () => {
  it.each([
    ['plain row lock', 'await c.query(`SELECT id FROM users WHERE id = $1 FOR UPDATE`)', { rowLock: 1 }],
    ['no key update and key share', 'q(`SELECT 1 FROM users u WHERE u.id = $1 FOR NO KEY UPDATE`); q(`SELECT 1 FROM public.users WHERE id = $1 FOR KEY SHARE`)', { rowLock: 2 }],
    ['joined statement', 'q(`SELECT uo.org_id FROM user_orgs uo JOIN users u ON u.id = uo.user_id WHERE u.id = $1 FOR SHARE OF uo, u`)', { rowLock: 1 }],
    ['template relation', 'const s = `SELECT u.id FROM ${users} u WHERE u.id = $1 FOR SHARE`', { rowLock: 1 }],
    ['schema-qualified template relation', 'const s = `SELECT u.id FROM ${schema}.users u WHERE u.id = $1 FOR UPDATE`', { rowLock: 1 }],
    ['builder lock', "await trx.selectFrom('users').select(['id']).where('id', '=', id).forShare().executeTakeFirst()", { rowLock: 1 }],
    ['builder lock on an aliased relation', "await trx.selectFrom('users as u').select(['u.id']).forUpdate().execute()", { rowLock: 1 }],
    ['table lock', 'await c.query(`LOCK TABLE users, user_roles IN SHARE ROW EXCLUSIVE MODE NOWAIT`)', { tableLock: 1 }],
    ['update, delete and insert', 'q(`UPDATE users SET is_active = false WHERE id = $1`); q(`DELETE FROM users WHERE id = $1`); q(`INSERT INTO users (id) VALUES ($1)`)', { write: 3 }],
    ['builder writes', "db.updateTable('users'); db.deleteFrom('users'); db.insertInto('users')", { write: 3 }],
    ['watermark writes', 'q(`INSERT INTO user_session_revocations (user_id) VALUES ($1)`); q(`UPDATE user_session_revocations SET reason = $2`)', { watermarkWrite: 2 }],
    ['helper calls', 'await lockUsersForAccessGraphWrite(c, ids); await lockUserAccessShared(c, id)', { lockHelper: 2 }],
    ['declaration calls', 'await declareUserAccess(c, { exclusive: ids }); await declareUsersForAccessGraphWrite(c, ids)', { declaration: 2 }],
    ['membership and direct grant writes', 'q(`INSERT INTO user_roles (user_id, role_id) VALUES ($1, $2)`); q(`DELETE FROM user_roles WHERE user_id = $1`); q(`DELETE FROM public.user_permissions WHERE user_id = $1`)', { factWrite: 3 }],
    ['admission, role content and session writes', 'q(`INSERT INTO user_namespace_admissions (user_id) VALUES ($1)`); q(`UPDATE roles SET name = $2`); q(`DELETE FROM role_permissions WHERE role_id = $1`); q(`UPDATE user_sessions SET revoked_at = now()`)', { factWrite: 4 }],
    ['builder fact writes', "db.insertInto('user_roles'); db.deleteFrom('role_permissions'); db.updateTable('user_orgs')", { factWrite: 3 }],
    ['fact helper calls', 'await assignUserRoles(o); await unassignUserRoles(o); await grantNamespaceAdmissions(o); await writeAuthorizationException(tx, o)', { factHelper: 4 }],
  ] as const)('finds: %s', (_what, source, expected) => {
    expect(countUserAccessSites(source)).toEqual(expected)
  })

  it.each([
    ['another table', 'q(`SELECT id FROM user_roles WHERE user_id = $1 FOR UPDATE`); q(`UPDATE users_archive SET x = 1`); q(`LOCK TABLE user_roles IN SHARE MODE`); q(`INSERT INTO user_roles_archive (id) VALUES ($1)`); q(`UPDATE role_permissions_view SET x = 1`)'],
    ['a comment line', '// SELECT id FROM users WHERE id = $1 FOR UPDATE\n * UPDATE users SET is_active = false\n-- DELETE FROM users'],
    ['a helper definition', 'export async function lockUsersForAccessGraphWrite(client, ids) {}\nexport async function declareUserAccess(client, declaration) {}\nexport async function assignUserRoles(options) {}'],
    ['a column reference', 'q(`UPDATE attendance_records SET owner_id = users.id, role_id = user_roles.role_id FROM other WHERE true`)'],
  ] as const)('ignores: %s', (_what, source) => {
    expect(countUserAccessSites(source)).toEqual({})
  })
})

function expectInOrder(source: string, fragments: string[]): void {
  let previous = -1
  for (const fragment of fragments) {
    const at = source.indexOf(fragment)
    expect(at, fragment).toBeGreaterThan(previous)
    previous = at
  }
}

function sorted(counts: Record<string, number | undefined>): Record<string, number> {
  return Object.fromEntries(Object.entries(counts).filter(([, value]) => (value ?? 0) > 0).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) as Record<string, number>
}
