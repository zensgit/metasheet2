/**
 * MO-H0: the integration suite is not one environment. CI runs it in lanes, each with its own flags and some with a
 * database of their own, and a suite without them stops before its first test. The multi-organization run gives every
 * file what its lane gives it in CI, each lane on a throwaway database of its own (tests/multi-org/run-lanes.ts).
 */
export interface LaneContext {
  /** The lane's database. */
  url: string
  /** An empty directory of the lane, for suites that ask for one. */
  directory: string
}

export interface Lane {
  name: string
  /** Created for the lane. A counted lane has the recorder installed in it, so its name says it is disposable. */
  database: string
  config: string
  env: (context: LaneContext) => Record<string, string>
  counted: boolean
  migrate: boolean
  /** The lane's own files; the one lane without this takes every file nothing else names. */
  takes?: (file: string) => boolean
}

const named = (...names: string[]) => {
  const files = new Set(names.map(name => `tests/integration/${name}`))
  return Object.assign((file: string) => files.has(file), { files: [...files] })
}

/** The files plugin-tests.yml runs on `attendance_timezone_ci`: their calendar policy reads every organization. */
export const ATTENDANCE_TIMEZONE = named(
  'attendance-timezone-policy-routes.db.test.ts', 'attendance-business-trip.db.test.ts',
  'attendance-multitimezone-browser.db.test.ts', 'attendance-timezone-display-browser.db.test.ts',
  'attendance-timezone-policy-write-routes.db.test.ts', 'attendance-timezone-target-routes.db.test.ts',
  'attendance-timezone-read-context.db.test.ts', 'attendance-timezone-default-recovery.db.test.ts',
  'attendance-timezone-legacy-repair.db.test.ts', 'attendance-timezone-policy-preview.db.test.ts',
  'attendance-timezone-runtime-locks.db.test.ts', 'attendance-timezone-runtime.db.test.ts',
  'attendance-timezone-scheduled.db.test.ts', 'attendance-trip-context-transition-dates.db.test.ts',
  'attendance-timezone-policy-store.db.test.ts', 'attendance-daily-calendar.db.test.ts',
)

/** Suites with a config of their own, which leaves token trust off; they ask for this database name. */
export const ADMIN_REVIEW = named(
  'admin-user-batch-review.db.test.ts', 'admin-user-recycle-review.db.test.ts', 'account-locale.db.test.ts',
)

/** Suites that accept no database but a shared CI name, and then build their own from it: nothing to count. */
export const FIXED_NAME = named('security-events-directory.db.test.ts', 'security-events-schema.db.test.ts')

/**
 * Run only inside the sandbox of scripts/ops/run-stock-preparation-yida-browser-ci.mjs, on a database cluster it
 * builds itself. Not run here: nothing they write can reach a counted database.
 */
export const SANDBOXED = named(
  'yida-effective-binding-realdb.test.ts', 'yida-initialization-runtime-realdb.test.ts',
  'stock-preparation-yida-owner-http-realdb.test.ts',
  'stock-preparation-yida-owner-browser-realdb.test.ts', 'stock-preparation-yida-initialization-http-realdb.test.ts',
  'stock-preparation-yida-initialization-browser-realdb.test.ts', 'automation-synthetic-preview-browser-realdb.test.ts',
)

/**
 * vitest.integration.config.ts excludes these: each has the config of its own CI step, which leaves token-claim trust
 * off. Their lanes run that config with the recorder added (vitest.multi-org-*.config.ts).
 */
export const TASKS_ENABLEMENT = named('task-enablement-http.db.test.ts')
export const PERMISSION_LIFECYCLE = named('permission-lifecycle-realdb.test.ts', 'permission-role-delete-realdb.test.ts')
export const PERMISSION_UX_ADMIN = named('permission-ux-admin.db.test.ts')
export const PERMISSION_UX_LEGACY = named('permission-ux-legacy.db.test.ts')
export const PERMISSION_UX_WITNESS = named('permission-ux-scope-witness.db.test.ts')

/** Authorization suites that no workflow and no runner names; each skips without its own database URL. */
export const UNCOVERED_AUTHORIZATION = named(
  'authorization-operation-http.db.test.ts', 'stock-preparation-guard-authorization.db.test.ts',
)

export const PERMISSION_BROWSER = named('permission-browser-realdb.test.ts')
export const BUSINESS_CHECK = named('business-check-realdb.test.ts')

const INTEGRATION_CONFIG = 'vitest.multi-org.config.ts'

const realDatabase = ({ url, directory }: LaneContext): Record<string, string> => ({
  EXPECT_DB: '1',
  METASHEET_REAL_DB_TEST_STEP: '1',
  ATTENDANCE_TEST_DATABASE_URL: url,
  METASHEET_ENV_DIR: `${directory}/empty-env`,
  ATTENDANCE_BROWSER_OUTPUT_DIR: `${directory}/browser-evidence`,
  AUTH_REGISTER_MAX_PER_IP: '50',
})

const authorizationFence = (file: string): boolean =>
  /^tests\/integration\/(authorization-operation-[^/]+|authorization-exception-write)\.db\.test\.ts$/.test(file)

/** Files this run does not execute, with what the report says about each group. */
export const NOT_RUN: ReadonlyArray<{ why: string; takes: (file: string) => boolean }> = [
  { why: 'run only inside the YiDa sandbox, on a database cluster it builds itself', takes: SANDBOXED },
  {
    why: 'NOT covered anywhere: no CI workflow runs them (each skips without its own database URL and no runner names '
      + 'the file), and they work through the authorization schema fence, which refuses a database carrying the recorder',
    takes: UNCOVERED_AUTHORIZATION,
  },
  {
    // The fence attests the schema of the tables it locks, triggers included; the recorder adds triggers there.
    why: 'ask for databases by exact name and act through the authorization schema fence, which refuses a database '
      + 'carrying the recorder; permission-authorization-operation-realdb.yml runs them with one organization',
    takes: authorizationFence,
  },
  {
    why: 'accepts only a database named permission_boundaries_synthetic, which the recorder does not take as disposable, '
      + 'and commits through the authorization schema fence; plugin-tests.yml runs it with one organization',
    takes: PERMISSION_BROWSER,
  },
  {
    why: 'builds its own tables in a private schema, so it writes no table that is counted; '
      + 'permission-business-check-realdb.yml runs it with one organization',
    takes: BUSINESS_CHECK,
  },
  { why: 'needs a Redis server; writes no database', takes: named('redis-runtime-stores.integration.test.ts') },
  {
    why: 'needs an outside MySQL server, which no lane has; b1b-capability-spike.yml runs it',
    takes: named('data-source-mysql-deadline-realdb.test.ts'),
  },
  {
    why: 'needs an outside SQL Server, which no lane has; sqlserver-smoke.yml runs it',
    takes: named('data-source-sqlserver-deadline-realdb.test.ts'),
  },
  {
    why: 'needs a dedicated server on its own port and user; no CI lane runs it',
    takes: named('stock-preparation-selected-append-realdb.test.ts'),
  },
]

export const LANES: readonly Lane[] = [
  {
    name: 'attendance-timezone', database: 'mo_multiorg_attendance_timezone', config: INTEGRATION_CONFIG,
    env: realDatabase, counted: true, migrate: true, takes: ATTENDANCE_TIMEZONE,
  },
  // Before the tasks lane, whose pattern takes this file too.
  {
    name: 'tasks-enablement', database: 'mo_multiorg_tasks_enablement', config: 'vitest.multi-org-tasks-enablement.config.ts',
    env: () => ({ EXPECT_DB: '1', RBAC_OPTIONAL: '' }), counted: true, migrate: true, takes: TASKS_ENABLEMENT,
  },
  {
    name: 'permission-lifecycle', database: 'mo_multiorg_permission_lifecycle',
    config: 'vitest.multi-org-permission-lifecycle.config.ts', env: () => ({ EXPECT_DB: '1' }),
    counted: true, migrate: true, takes: PERMISSION_LIFECYCLE,
  },
  // The two ux suites ask for the admin review database name; the suffix keeps it named as disposable.
  {
    name: 'permission-ux-admin', database: 'admin_review_synthetic_ux_admin_mo_multiorg',
    config: 'vitest.multi-org-permission-ux-admin.config.ts', env: () => ({ EXPECT_DB: '1', NODE_ENV: 'test' }),
    counted: true, migrate: true, takes: PERMISSION_UX_ADMIN,
  },
  {
    name: 'permission-ux-legacy', database: 'admin_review_synthetic_ux_legacy_mo_multiorg',
    config: 'vitest.multi-org-permission-ux-legacy.config.ts', env: () => ({ EXPECT_DB: '1', NODE_ENV: 'test' }),
    counted: true, migrate: true, takes: PERMISSION_UX_LEGACY,
  },
  {
    name: 'permission-ux-witness', database: 'mo_multiorg_permission_ux_witness',
    config: 'vitest.multi-org-permission-ux-witness.config.ts', env: () => ({ EXPECT_DB: '1', NODE_ENV: 'test' }),
    counted: true, migrate: true, takes: PERMISSION_UX_WITNESS,
  },
  {
    name: 'tasks', database: 'mo_multiorg_tasks', config: INTEGRATION_CONFIG,
    // The literals of tasks-realdb.yml: a synthetic secret for a throwaway database.
    env: () => ({ EXPECT_DB: '1', TASKS_ENABLED: 'true', JWT_SECRET: 'tasks-rbac-trust-jwt-secret-min-32b!', RBAC_OPTIONAL: '' }),
    counted: true, migrate: true, takes: file => /^tests\/integration\/task-[^/]+\.db\.test\.ts$/.test(file),
  },
  {
    name: 'admin-review', database: 'admin_review_synthetic_mo_multiorg', config: 'vitest.multi-org-admin.config.ts',
    env: () => ({ EXPECT_DB: '1', NODE_ENV: 'test' }), counted: true, migrate: true, takes: ADMIN_REVIEW,
  },
  {
    name: 'fixed-name', database: 'metasheet_test', config: 'vitest.integration.config.ts',
    env: () => ({ EXPECT_DB: '1', E1A_PG_MAJOR: '14' }), counted: false, migrate: false, takes: FIXED_NAME,
  },
  { name: 'default', database: 'mo_multiorg_ci', config: INTEGRATION_CONFIG, env: realDatabase, counted: true, migrate: true },
]

/**
 * What a lane's suites inherit from the run: not the migration exclusions. CI sets them on its migrate steps only, and a
 * suite that migrates a database of its own with them inherited gets a schema no deployment has.
 */
export function suiteEnvironment(inherited: Readonly<Record<string, string | undefined>>): Record<string, string | undefined> {
  const environment = { ...inherited }
  delete environment.MIGRATION_EXCLUDE
  return environment
}

/** The functions of tests/helpers that make a database of their own. */
export const DATABASE_CREATORS = ['createMigratedScratchDatabase', 'createMultiOrgFixture', 'createP11ScratchDatabase'] as const
const CREATES_DATABASE = new RegExp(`CREATE\\s+DATABASE|\\b(?:${DATABASE_CREATORS.join('|')})\\s*\\(`)

/** True for a test file that makes a database: the recorder is not there, so what it inserts into it is in no count. */
export const createsDatabase = (source: string): boolean => CREATES_DATABASE.test(source)

/** The files of each lane, and those this run does not execute. Every file is in exactly one of them. */
export function partition(files: readonly string[]): { lanes: Map<string, string[]>; notRun: Array<{ file: string; why: string }> } {
  const lanes = new Map<string, string[]>(LANES.map(lane => [lane.name, []]))
  const notRun: Array<{ file: string; why: string }> = []
  for (const file of [...files].sort()) {
    const left = NOT_RUN.find(group => group.takes(file))
    if (left) { notRun.push({ file, why: left.why }); continue }
    const lane = LANES.find(one => one.takes?.(file)) ?? LANES.find(one => !one.takes)!
    lanes.get(lane.name)!.push(file)
  }
  return { lanes, notRun }
}
