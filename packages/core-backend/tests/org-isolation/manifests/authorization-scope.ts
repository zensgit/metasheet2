/**
 * MO-A3b: what the organization means to each writer of an authorization input, and to each reader that finds people by
 * the role they hold or reads a namespace admission. DATA, held to the source by
 * tests/unit/org-authorization-scope.guard.test.ts: a new writer of the registry, or a new file that reads admissions, reds there
 * until it has a line here.
 */

/**
 *   organization  gives or takes a right of somebody; the person has to be at home in the acting organization, or, where a
 *                 platform administrator asks on the platform's own surfaces, be one whose account it looks after
 *   catalogue     changes what a role is; the catalogue belongs to the deployment, a role the stock preparation made to
 *                 its organization
 *   platform      a platform administrator only, about no person
 *   follows       clears up after another write of this list, or decides where rights apply; gives nobody anything
 *   birth         makes an account, with what it starts with
 *   elsewhere     writes no right of anybody; its rows belong to the slice named
 */
export type WriterScope = 'organization' | 'catalogue' | 'platform' | 'follows' | 'birth' | 'elsewhere'
export type Proof = readonly [file: string, test: string]

const GRANTS = 'integration/org-grant-writers.db.test.ts'
const ROLES = 'integration/org-role-owners.db.test.ts'
const GROUPS = 'integration/org-member-groups.db.test.ts'
const HOME = 'integration/org-home.db.test.ts'
const ACCOUNTS = 'integration/admin-account-own-org.db.test.ts'
const PEOPLE = 'integration/org-people-candidates.db.test.ts'

const OUTSIDE: Proof = [GRANTS, '$actor – $name: nobody outside the organization']
const SCOPES: Proof = [GRANTS, '$actor – $name: only for a member at home here']
const OWN: Proof = [GRANTS, 'the platform administrator – $name: only for the people of the own organization']
const PURGED: Proof = [ACCOUNTS, 'the recycle bin is emptied and cleaned again for the own people only, and by the sweep for everybody']
const SYNCHRONISED: Proof = [GRANTS, 'synchronises rights only to people of the organization of the connection']
const FIRST_SIGN_IN: Proof = [GRANTS, 'gives the rights of the first sign-in only to somebody with a home organization']
const CATALOGUE: Proof = [GRANTS, 'is changed by a platform administrator only: %s']
const NEW_ACCOUNT: Proof = [ROLES, 'is no role for a new account of another organization']
const MADE_ROLE: Proof = [ROLES, '$actor gives it $name only when it belongs here, also while nobody holds it']

/** By the id of the writer in src/rbac/authorization-input-writers.ts. */
export const WRITER_SCOPES: Readonly<Record<string, readonly [scope: WriterScope, how: string, proof?: Proof]>> = {
  'W-01': ['organization', 'callers check the person, the writer itself whose role it is', OUTSIDE],
  'W-02': ['organization', 'callers check the person; a platform administrator takes also a role that may not be given', OUTSIDE],
  'W-03': ['follows', 'the scopes a revoked role carried, whichever organization they name', [GROUPS, 'names every scope that goes with a revoked role, also one that was kept from another organization']],
  'W-04': ['organization', 'a platform administrator only, about the own people; a delegate is refused every direct code (evaluateAuthorizationOperationAccess)', OWN],
  'W-05': ['organization', 'as W-04', OWN],
  'W-26': ['organization', 'as W-04', OWN],
  'W-07a': ['birth', 'without a home organization the account starts with no code', FIRST_SIGN_IN],
  'W-07b': ['birth', 'the organization of the account is given with it, without a name the one of the session, another one only while nobody administers it, and its role has to belong there', NEW_ACCOUNT],
  'W-08': ['follows', 'mirrors the administrator role of W-01 and W-02 in the account row', OUTSIDE],
  'W-10': ['organization', 'the batch of the accounts page, about the own people', OWN],
  'W-11': ['organization', 'takes everything from an account that is purged: one of the own people, or by the sweep whoever is due', PURGED],
  'W-12': ['organization', 'the person and the department are checked under the locks', SCOPES],
  'W-13': ['organization', 'the person and the member group are checked under the locks', SCOPES],
  'W-14': ['organization', 'the person and the template are checked under the locks', SCOPES],
  'W-14a': ['follows', 'the switch that comes with the first scope of W-12 to W-14', SCOPES],
  'W-14b': ['organization', 'the person is checked under the locks', SCOPES],
  'W-15': ['birth', 'as W-07b', NEW_ACCOUNT],
  'W-16': ['organization', 'callers check the person, the platform commands themselves as well', OUTSIDE],
  'W-17': ['follows', 'closes the namespaces a revoked role opened', OUTSIDE],
  'W-18': ['organization', 'the synchronisation keeps the people of the organization of its connection', SYNCHRONISED],
  'W-19': ['catalogue', 'platform administrator only', CATALOGUE],
  'W-20': ['catalogue', 'platform administrator only', CATALOGUE],
  'W-21': ['catalogue', 'platform administrator only', CATALOGUE],
  'W-27': ['catalogue', 'the holders of a role that is deleted, everywhere', CATALOGUE],
  'W-22': ['catalogue', 'the roles a plugin installs for the whole deployment; it gives them to nobody'],
  'W-23': ['catalogue', 'a role the stock preparation makes; only its organization changes it', MADE_ROLE],
  'W-25': ['platform', 'the generic table command; of these tables it reaches none, strict mode closes it but for data sources'],
  'X-03': ['platform', 'as W-25'],
  'W-28': ['follows', 'the home decides where the rights apply; it does not move while there are any', [HOME, 'moves a home only with no active membership and nothing granted, reading every per-user input']],
  'B-01': ['birth', 'as W-07a', FIRST_SIGN_IN],
  'B-02': ['birth', 'an account row alone: the role is the literal user, no code, no membership'],
  'B-03': ['birth', 'the account of a directory member; its rights come through W-01 and W-18', SYNCHRONISED],
  'B-04': ['birth', 'as W-07b', NEW_ACCOUNT],
  'B-05': ['birth', 'each account of the batch as W-07b', NEW_ACCOUNT],
  'C-01': ['elsewhere', 'names of codes, for the whole deployment; gives them to nobody'],
  'X-02': ['elsewhere', 'departments of a directory source: MO-A2b'],
  'P-01': ['elsewhere', 'departments of a directory source: MO-A2b'],
  'P-02': ['elsewhere', 'departments of a directory source: MO-A2b'],
  'P-04': ['elsewhere', 'departments of the local directory of an organization: MO-A2b'],
  'P-06': ['elsewhere', 'departments of a directory source: MO-A2b'],
  'P-03': ['elsewhere', 'member groups: MO-H14', [GROUPS, 'scheduled sync of default under isolation projects active members and ignores another organization’s matching marker']],
  'P-05': ['elsewhere', 'member groups: MO-H14', [GROUPS, 'creates in the session organization and adds only its active members']],
  'D-01': ['elsewhere', 'the credential of an administrator grant: MO-H8c'],
}

/**
 * The readers that go from a role to the people who hold it.
 *
 *   people    the answer names people to choose, to write to or to list: people of the organization only
 *   everyone  leaving somebody of another organization out would be the mistake: `why`
 *   platform  about the administrators of the deployment
 */
export interface RoleHolderReader {
  readonly rule: 'people' | 'everyone' | 'platform'
  readonly file: string
  /** The words of the statement, found once in the file. */
  readonly reads: string
  /** `people`: what keeps the others out. */
  readonly keeps?: string
  readonly why?: string
  readonly proof: Proof
}

const SRC = 'packages/core-backend/src'

export const ROLE_HOLDER_READERS: readonly RoleHolderReader[] = [
  { rule: 'people', file: `${SRC}/services/ApprovalProductService.ts`,
    reads: 'SELECT DISTINCT user_id FROM user_roles WHERE user_id = ANY($1::varchar[]) AND role_id = ANY($2::varchar[])',
    keeps: "AND role_id = ANY($2::varchar[])${orgPeopleCondition(access, 'user_id', params)}",
    proof: [GRANTS, 'the requester chooses among the holders of the organization'] },
  { rule: 'people', file: `${SRC}/services/approval-comment-service.ts`,
    reads: 'JOIN user_roles ur ON ur.role_id = r.id\n', keeps: "${visibleUserPredicate('u')}${orgPeopleCondition(input, 'u.id', params)}",
    proof: [PEOPLE, 'limits approval mentions to local instances and active members even for old assignments'] },
  { rule: 'people', file: `${SRC}/services/approval-comment-service.ts`,
    reads: 'JOIN user_roles ur ON ur.role_id = ro.id\n', keeps: "${visibleUserPredicate('u')}${orgPeopleCondition(input, 'u.id', params)}",
    proof: [PEOPLE, 'limits approval mentions to local instances and active members even for old assignments'] },
  { rule: 'people', file: `${SRC}/services/approval-designated-fallback-eligibility.ts`,
    reads: 'WHERE ur.role_id = ANY($1::text[])', keeps: "AND u.is_active = TRUE${orgPeopleCondition(access, 'u.id', params)}",
    proof: [GRANTS, 'an empty step falls back to the holders of the organization'] },
  { rule: 'people', file: `${SRC}/services/approval-directory.ts`,
    reads: 'SELECT 1 FROM user_roles ur WHERE ur.user_id = users.id AND ur.role_id = ANY(', keeps: "orgPeopleCondition(scope, 'users.id', params)",
    proof: [PEOPLE, 'scopes author and participant approval directories and exact names for %s'] },
  { rule: 'people', file: `${SRC}/services/stock-preparation-members.ts`,
    reads: 'WHERE ur.role_id = ANY($2::text[])', keeps: "WHERE ur.role_id = ANY($2::text[])${orgRosterCondition({ authenticatedTenantId }, 'u.id', memberParams)}",
    proof: [PEOPLE, 'limits the stock-preparation role roster before counting members outside a delegated scope'] },
  { rule: 'people', file: 'plugins/plugin-after-sales/lib/workflow-adapter.cjs',
    reads: 'WHERE ur.role_id = ANY($1::text[])${activeUserFilter}', keeps: 'rows.filter((row) => kept.has(row.user_id))',
    proof: [GRANTS, 'the host keeps the members of the organization an after-sales project belongs to, whatever the message says'] },
  // Two pages of the platform administrator that show the roster of the acting organization in strict mode.
  { rule: 'people', file: `${SRC}/routes/admin-role-members.ts`,
    reads: 'JOIN user_roles ur ON ur.role_id = t.id', keeps: 'JOIN user_roles ur ON ur.role_id = t.id${memberCondition}',
    proof: [PEOPLE, 'counts only the role members visible on the roster, including on an empty page'] },
  { rule: 'people', file: `${SRC}/routes/admin-users.ts`,
    reads: 'LEFT JOIN user_roles ur ON ur.role_id = r.id', keeps: "ur.role_id = r.id${orgRosterCondition(req, 'ur.user_id', params)}",
    proof: [PEOPLE, 'uses the same roster for an off-page pinned profile, summary and role options'] },
  { rule: 'everyone', file: `${SRC}/services/stock-preparation-members.ts`,
    reads: "const members = await query('SELECT user_id FROM user_roles WHERE role_id = $1', [roleId])",
    why: 'the rights of a holder elsewhere would change too: the delegate has to be refused',
    proof: [GRANTS, 'the scope check of the stock preparation members: their rights would change too'] },
  { rule: 'everyone', file: `${SRC}/services/stock-preparation-members.ts`,
    reads: "const members = await deps.query('SELECT user_id FROM user_roles WHERE role_id = $1', [roleId])",
    why: 'the cached rights of a holder elsewhere would stay in force',
    proof: [GRANTS, 'the cache of the stock preparation members: a stale right would stay in force'] },
  { rule: 'everyone', file: `${SRC}/routes/roles.ts`,
    reads: "executor.query('SELECT user_id FROM user_roles WHERE role_id=$1', [roleId])",
    why: 'the cached rights of a holder elsewhere would stay in force',
    proof: [GRANTS, 'the cache of the role catalogue: a stale right would stay in force'] },
  { rule: 'everyone', file: `${SRC}/rbac/authorization-input-lock.ts`,
    reads: 'SELECT DISTINCT user_id::text AS id FROM user_roles WHERE role_id = ANY($1::',
    why: 'the account of a holder elsewhere would be changed without its lock',
    proof: [GRANTS, 'the lock plan of a role change: an account it changes would not be locked'] },
  { rule: 'everyone', file: `${SRC}/org/org-membership.ts`,
    reads: "SELECT 1 FROM user_roles ur WHERE ur.user_id = u.id AND ur.role_id = 'admin'",
    why: 'asks for the members of one organization already; the role only lets a deployment administrator with a disabled account row in',
    proof: [GRANTS, 'the members of a task: whoever may sign in through the administrators is a member like at sign-in'] },
  { rule: 'platform', file: `${SRC}/admin/user-recycle.ts`,
    reads: "SELECT 1 FROM user_roles ur WHERE ur.user_id = u.id AND ur.role_id = 'admin'",
    why: 'the last administrator of the deployment is kept, wherever at home',
    proof: ['integration/admin-user-recycle-review.db.test.ts', 'serializes two administrators recycling one another and preserves the last administrator'] },
  { rule: 'platform', file: `${SRC}/auth/login-alias-service.ts`,
    reads: "JOIN user_roles ur ON ur.user_id = u.id AND ur.role_id = 'admin'",
    why: 'one administrator of the deployment has to be able to sign in by alias',
    proof: ['unit/login-alias-service.test.ts', 'T2b gate allows cutover only when platform admin has password+alias'] },
]

/**
 * A namespace admission is stored per person, not per organization (X.8 E12). It opens nothing outside the home of the
 * person in strict mode because of who is asked about:
 *
 *   session  the person of the request or of a stored authority: no session and no authority outside the home
 *   target   somebody a right is given to or taken from: at home here, checked by the caller (WRITER_SCOPES)
 *   roster   people shown on a page or found by a rule: the roster of the acting organization
 */
export const ADMISSION_READERS: Readonly<Record<string, readonly ('session' | 'target' | 'roster')[]>> = {
  [`${SRC}/rbac/namespace-admission.ts`]: ['session', 'target'],
  [`${SRC}/attendance/attendance-multitable-cleaning-authority.ts`]: ['session'],
  [`${SRC}/attendance/w4c3a-legacy-plan-enqueue.ts`]: ['session'],
  [`${SRC}/auth/AuthService.ts`]: ['session'],
  [`${SRC}/auth/security-action-privilege.ts`]: ['target'],
  [`${SRC}/admin/authorization-operation-snapshot.ts`]: ['target'],
  [`${SRC}/directory/directory-sync.ts`]: ['target'],
  [`${SRC}/integration/automation-live-authority.ts`]: ['session'],
  [`${SRC}/multitable/authz-version-protocol.ts`]: ['session'],
  [`${SRC}/multitable/business-assistant-shared-view.ts`]: ['session'],
  [`${SRC}/multitable/stock-preparation-project-sheet-schema-clamp.ts`]: ['session'],
  [`${SRC}/routes/admin-users.ts`]: ['roster'],
  [`${SRC}/routes/attendance-admin.ts`]: ['roster'],
  [`${SRC}/services/elearning-onboarding-access.ts`]: ['roster'],
  [`${SRC}/services/stock-preparation-members.ts`]: ['session', 'roster'],
}

export const ADMISSION_PROOFS: Readonly<Record<'session' | 'target' | 'roster', readonly Proof[]>> = {
  session: [[GRANTS, 'a stored admission counts in the home organization of its person and nowhere else'], ['integration/org-home-isolation.db.test.ts', 'A3A-4c automation authority and the group destination refuse it']],
  target: [OUTSIDE, SYNCHRONISED],
  roster: [[PEOPLE, 'checks active membership for attendance search, batch resolution and profile lookup'],
    [PEOPLE, 'limits the stock-preparation role roster before counting members outside a delegated scope'],
    ['integration/elearning-onboarding-followup.db.test.ts', 'assigns matching hires once and resolves only the current organization directory identity']],
}

/** The two inputs an admission decision is made of, and where they are read together. */
export const ADMISSION_INPUTS: readonly { readonly table: string; readonly reads: string; readonly times: number }[] = [
  { table: 'user_namespace_admissions', reads: 'FROM user_namespace_admissions\n       WHERE user_id = $1', times: 1 },
  { table: 'user_roles', reads: 'FROM user_roles ur\n       LEFT JOIN role_permissions rp ON rp.role_id = ur.role_id\n       WHERE ur.user_id = $1', times: 2 },
]
