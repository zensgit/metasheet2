/**
 * Wiring guard of the org_profiles real-DB lane.
 *
 * tests/integration/org-profiles.db.test.ts is the only behavioural evidence for the row locks, the
 * membership SQL and the org_profiles migration, and it runs in one place only:
 * .github/workflows/org-profiles-realdb.yml. That lane is path-filtered and is not a required check,
 * so a wiring change that quietly stops the suite from running would show nothing there. This guard
 * runs in the required no-DB `test` job (the default vitest.config.ts collects tests/unit by its
 * implicit include) and checks, as text, that:
 *
 *   CONFIG_EXCLUDE     the default vitest.config.ts still excludes the suite, so the no-DB job cannot
 *                      collect it and report it skipped-green;
 *   JOB_*              the job is there, keeps a literal PostgreSQL DATABASE_URL and EXPECT_DB '1' at job
 *                      level, has no `if` or `continue-on-error`, and no step sets either variable again;
 *   RUN_*              exactly one step runs vitest, once, under vitest.integration.config.ts, with the
 *                      whole suite file as its only file argument and no test-name filter, and nothing
 *                      in that step lets a red run pass;
 *   ZERO_SKIP          that vitest command is followed, in the same step, by
 *                      `node scripts/ops/vitest-zero-skip.mjs <report> 1` on the report the command writes;
 *   PATHS_*            the pull_request and push `paths` lists are non-empty, identical, and equal to
 *                      EXPECTED_TRIGGER_PATHS below;
 *   SENTINEL           the suite keeps its top-level sentinel, armed by EXPECT_DB === '1', which fails
 *                      when DATABASE_URL is missing;
 *   CASE_FLOOR         the suite keeps at least MIN_CASES cases (its 40 database cases and the sentinel).
 *
 * Every check is a pure function of the three texts. The second describe block feeds the function an
 * in-memory mutation of the real files for each key and expects exactly that key back, so each check is
 * seen red; nothing is written to disk. The workflow is read through parseYamlDocument (python3 and
 * PyYAML, fail-closed), as security-events-ci-wiring.test.ts does.
 */
import { readFileSync } from 'node:fs'
import { posix } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  isQuotedInTestExclude, parseYamlDocument, stepHasEnvDatabaseUrl, vitestInvocations,
} from '../../../../scripts/ops/ci-realdb-step-contract.mjs'

const SUITE = 'tests/integration/org-profiles.db.test.ts'
const JOB = 'org-profiles-realdb'
const PACKAGE_DIR = 'packages/core-backend'
const MIN_CASES = 41
const BACKSLASH = String.fromCharCode(92)

/** Both `paths` lists of the workflow, in order. A change to the list is a change to this guard too. */
const EXPECTED_TRIGGER_PATHS: readonly string[] = [
  'packages/core-backend/src/routes/org-profile.ts',
  'packages/core-backend/src/routes/employee-directory.ts',
  'packages/core-backend/src/employee-directory/**',
  'packages/core-backend/src/org-profile/**',
  'packages/core-backend/src/services/imageMagicBytes.ts',
  'packages/core-backend/src/util/response.ts',
  'packages/core-backend/src/routes/admin-users.ts',
  'packages/core-backend/src/routes/attendance-roster.ts',
  'packages/core-backend/src/middleware/auth.ts',
  'packages/core-backend/src/auth/**',
  'packages/core-backend/src/rbac/**',
  'packages/core-backend/src/audit/**',
  'packages/core-backend/src/admin/platform-actor-authority.ts',
  'packages/core-backend/src/directory/access-graph-mutex.ts',
  'packages/core-backend/src/multitable/authz-version-protocol.ts',
  'packages/core-backend/src/db/pg.ts',
  'packages/core-backend/src/db/db.ts',
  'packages/core-backend/src/db/sharding/tenant-context.ts',
  'packages/core-backend/src/integration/db/connection-pool.ts',
  'packages/core-backend/src/integration/db/connection-config.ts',
  'packages/core-backend/src/db/migrate.ts',
  'packages/core-backend/src/db/migration-provider.ts',
  'packages/core-backend/src/db/package-migration-plan.ts',
  'packages/core-backend/src/db/migrations/**',
  'packages/core-backend/tests/integration/org-profiles.db.test.ts',
  'packages/core-backend/tests/fixtures/directory-phone-groups.ts',
  'packages/core-backend/tests/fixtures/org-profile-logo.ts',
  'packages/core-backend/tests/setup.integration.ts',
  'packages/core-backend/tests/globalTeardown.ts',
  'packages/core-backend/tests/utils/pinned-server.ts',
  'packages/core-backend/vitest.config.ts',
  'packages/core-backend/vitest.integration.config.ts',
  'packages/core-backend/package.json',
  'pnpm-lock.yaml',
  'scripts/ops/vitest-zero-skip.mjs',
  '.github/workflows/org-profiles-realdb.yml',
]

interface LaneSources {
  config: string
  workflow: string
  suite: string
}

type Mapping = Record<string, unknown>

const isMapping = (value: unknown): value is Mapping =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

const hasKey = (value: Mapping, key: string) => Object.prototype.hasOwnProperty.call(value, key)

const read = (file: string) => readFileSync(new URL(file, import.meta.url), 'utf8').replace(/\r\n?/g, '\n')

function realSources(): LaneSources {
  return {
    config: read('../../vitest.config.ts'),
    workflow: read('../../../../.github/workflows/org-profiles-realdb.yml'),
    suite: read('../integration/org-profiles.db.test.ts'),
  }
}

/** Source text without block comments and `//` line comments; a `://` inside a URL is kept. */
function withoutComments(source: string): string {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .split('\n')
    .map((line) => line.replace(/(^|[^:])\/\/.*$/, '$1'))
    .join('\n')
}

const isNameFilter = (arg: string) => /^(?:-t|--testNamePattern|--test-name-pattern)(?:=|$)/.test(arg)

/** The failure keys of the lane's wiring, sorted; an empty array means every check holds. */
function laneWiringFailures(sources: LaneSources): string[] {
  const failures = new Set<string>()

  if (!isQuotedInTestExclude(sources.config, SUITE)) failures.add('CONFIG_EXCLUDE')

  const doc = parseYamlDocument(sources.workflow)
  const jobs = isMapping(doc) && isMapping(doc.jobs) ? doc.jobs : {}
  const job = jobs[JOB]
  if (!isMapping(job)) {
    failures.add('JOB_MISSING')
  } else {
    if (!stepHasEnvDatabaseUrl(job)) failures.add('JOB_DATABASE_URL')
    if (!isMapping(job.env) || job.env.EXPECT_DB !== '1') failures.add('JOB_EXPECT_DB')
    if (hasKey(job, 'if') || hasKey(job, 'continue-on-error')) failures.add('JOB_CONDITIONAL')
    const steps = Array.isArray(job.steps) ? job.steps.filter(isMapping) : []
    if (steps.some((step) => isMapping(step.env) && (hasKey(step.env, 'DATABASE_URL') || hasKey(step.env, 'EXPECT_DB')))) {
      failures.add('STEP_ENV_OVERRIDE')
    }

    const runSteps = steps.filter((step) => vitestInvocations(step).length > 0)
    if (runSteps.length !== 1) {
      failures.add('RUN_STEP')
    } else {
      const step = runSteps[0]
      const invocations = vitestInvocations(step)
      if (invocations.length !== 1) failures.add('RUN_STEP')
      const invocation = invocations[0]
      if (!invocation.usesIntegrationConfig) failures.add('RUN_CONFIG')
      if (JSON.stringify(invocation.wholeFileArgs) !== JSON.stringify([SUITE])) failures.add('RUN_WHOLE_FILE')
      if (invocation.args.some(isNameFilter)) failures.add('RUN_NAME_FILTER')

      const run = typeof step.run === 'string' ? step.run : ''
      if (
        hasKey(step, 'if') || hasKey(step, 'continue-on-error')
        || /\|\|\s*(?:true|:)(?![\w-])/.test(run) || /(?:^|[\s;])set\s+\+e(?![\w-])/m.test(run)
      ) {
        failures.add('RUN_SOFT')
      }

      const outputArg = invocation.args.find((arg) => arg.startsWith('--outputFile.json='))
      const report = outputArg
        ? posix.normalize(posix.join(PACKAGE_DIR, outputArg.slice('--outputFile.json='.length)))
        : null
      const lines = run.split('\n')
      const live = lines.map((line, index) => ({ line, index })).filter(({ line }) => !/^\s*#/.test(line))
      const vitestLine = live.find(({ line }) => /(?:^|\s)vitest(?:\s|$)/.test(line))
      const zeroSkip = live.filter(({ line }) => line.includes('vitest-zero-skip.mjs'))
      let zeroSkipHolds = false
      if (report !== null && vitestLine !== undefined && zeroSkip.length === 1) {
        const { line, index } = zeroSkip[0]
        const match = /^\s*node\s+scripts\/ops\/vitest-zero-skip\.mjs\s+(\S+)\s+(\S+)\s*$/.exec(line)
        const continuesPrevious = (lines[index - 1] ?? '').trimEnd().endsWith(BACKSLASH)
        zeroSkipHolds = match !== null && match[1] === report && match[2] === '1'
          && index > vitestLine.index && !continuesPrevious
      }
      if (!zeroSkipHolds) failures.add('ZERO_SKIP')
    }
  }

  const on = isMapping(doc) ? (isMapping(doc.True) ? doc.True : doc.on) : undefined
  const pathsOf = (event: string): string[] | null => {
    const trigger = isMapping(on) ? on[event] : undefined
    const paths = isMapping(trigger) ? trigger.paths : undefined
    return Array.isArray(paths) && paths.length > 0 && paths.every((item) => typeof item === 'string')
      ? (paths as string[])
      : null
  }
  const pullRequestPaths = pathsOf('pull_request')
  const pushPaths = pathsOf('push')
  if (pullRequestPaths === null || pushPaths === null) {
    failures.add('PATHS_EMPTY')
  } else {
    if (JSON.stringify(pullRequestPaths) !== JSON.stringify(pushPaths)) failures.add('PATHS_DIFFER')
    if (JSON.stringify(pullRequestPaths) !== JSON.stringify(EXPECTED_TRIGGER_PATHS)) failures.add('PATHS_PINNED')
  }

  const suite = withoutComments(sources.suite)
  const armed = /^const itIfExpectDb = process\.env\.EXPECT_DB === '1' \? it : it\.skip$/m.test(suite)
  const sentinel = /^itIfExpectDb\(\s*'sentinel[^']*',\s*\(\)\s*=>\s*\{\s*expect\(process\.env\.DATABASE_URL\)\.toBeTruthy\(\)\s*\}\)/m
    .test(suite)
  if (!armed || !sentinel) failures.add('SENTINEL')

  const cases = suite.match(/^\s*(?:it|test|itIfExpectDb)\(\s*['"`]/gm) ?? []
  // The roster adds two cases to the directory floor, including when phone rules are present.
  const rosterCases = 2
  if (cases.length < MIN_CASES + rosterCases) failures.add('CASE_FLOOR')

  return [...failures].sort()
}

afterEach(() => { expect(expect.getState().assertionCalls).toBeGreaterThan(0) })

describe('org_profiles real-DB lane wiring', () => {
  it('the default config, the workflow and the suite pass every check', () => {
    expect(laneWiringFailures(realSources())).toEqual([])
  })
})

/** Replace exactly one occurrence of `from`; the mutation must change the text. */
function replaceOnce(text: string, from: string | RegExp, to: string): string {
  if (typeof from === 'string') expect(text.split(from)).toHaveLength(2)
  else expect(text.match(new RegExp(from.source, from.flags.replace('g', '') + 'g'))).toHaveLength(1)
  const next = text.replace(from, to)
  expect(next).not.toBe(text)
  return next
}

/** Remove the LAST occurrence of `line` (the push list follows the pull_request list). */
function dropLast(text: string, line: string): string {
  const at = text.lastIndexOf(line)
  expect(at).toBeGreaterThan(text.indexOf(line))
  return text.slice(0, at) + text.slice(at + line.length)
}

/** Remove `line` from both lists: it must occur exactly twice. */
function dropBoth(text: string, line: string): string {
  expect(text.split(line)).toHaveLength(3)
  return text.split(line).join('')
}

type Mutation = [name: string, mutate: (sources: LaneSources) => LaneSources, expected: string[]]

const RUN_LINE = 'pnpm --filter @metasheet/core-backend exec vitest --config vitest.integration.config.ts run '
const ZERO_SKIP_LINE = '          node scripts/ops/vitest-zero-skip.mjs artifacts/org-profiles-realdb/vitest.json 1\n'
const RUN_STEP_NAME = '      - name: Run org profiles real-DB acceptance (whole file, zero skips)\n'
const workflow = (edit: (text: string) => string) => (s: LaneSources): LaneSources => ({ ...s, workflow: edit(s.workflow) })
const config = (edit: (text: string) => string) => (s: LaneSources): LaneSources => ({ ...s, config: edit(s.config) })
const suite = (edit: (text: string) => string) => (s: LaneSources): LaneSources => ({ ...s, suite: edit(s.suite) })

const MUTATIONS: Mutation[] = [
  ['the default config entry is commented out', config((t) => replaceOnce(t, `      '${SUITE}',\n`, `      // '${SUITE}',\n`)), ['CONFIG_EXCLUDE']],
  ['the job is renamed', workflow((t) => replaceOnce(t, `\n  ${JOB}:\n`, `\n  ${JOB}-renamed:\n`)), ['JOB_MISSING']],
  ['the job-level DATABASE_URL is removed', workflow((t) => replaceOnce(t, /^ {6}DATABASE_URL: .*\n/m, '')), ['JOB_DATABASE_URL']],
  ['the job-level DATABASE_URL becomes a secret expression', workflow((t) => replaceOnce(t, /^ {6}DATABASE_URL: .*$/m, '      DATABASE_URL: ${{ secrets.ORG_PROFILES_DATABASE_URL }}')), ['JOB_DATABASE_URL']],
  ['EXPECT_DB is 0 at job level', workflow((t) => replaceOnce(t, "      EXPECT_DB: '1'\n", "      EXPECT_DB: '0'\n")), ['JOB_EXPECT_DB']],
  ['EXPECT_DB is removed from the job', workflow((t) => replaceOnce(t, "      EXPECT_DB: '1'\n", '')), ['JOB_EXPECT_DB']],
  ['the job gets if: false', workflow((t) => replaceOnce(t, '    timeout-minutes: 25\n', '    timeout-minutes: 25\n    if: false\n')), ['JOB_CONDITIONAL']],
  ['the job gets continue-on-error', workflow((t) => replaceOnce(t, '    timeout-minutes: 25\n', '    timeout-minutes: 25\n    continue-on-error: true\n')), ['JOB_CONDITIONAL']],
  ['the run step sets EXPECT_DB again', workflow((t) => replaceOnce(t, RUN_STEP_NAME, `${RUN_STEP_NAME}        env:\n          EXPECT_DB: '0'\n`)), ['STEP_ENV_OVERRIDE']],
  ['the run step sets DATABASE_URL again', workflow((t) => replaceOnce(t, RUN_STEP_NAME, `${RUN_STEP_NAME}        env:\n          DATABASE_URL: ''\n`)), ['STEP_ENV_OVERRIDE']],
  ['the vitest command becomes an echo', workflow((t) => replaceOnce(t, RUN_LINE, RUN_LINE.replace('pnpm --filter @metasheet/core-backend exec vitest', 'echo vitest'))), ['RUN_STEP']],
  ['a second vitest command joins the step', workflow((t) => replaceOnce(t, ZERO_SKIP_LINE, `          pnpm --filter @metasheet/core-backend exec vitest run tests/unit/org-profile-text.test.ts\n${ZERO_SKIP_LINE}`)), ['RUN_STEP']],
  ['the run uses the default config', workflow((t) => replaceOnce(t, RUN_LINE, RUN_LINE.replace('vitest.integration.config.ts', 'vitest.config.ts'))), ['RUN_CONFIG']],
  ['the whole-file argument becomes a partial filter', workflow((t) => replaceOnce(t, `            ${SUITE} ${BACKSLASH}\n`, `            tests/integration/org-profiles ${BACKSLASH}\n`)), ['RUN_WHOLE_FILE']],
  ['a second suite file joins the run', workflow((t) => replaceOnce(t, `            ${SUITE} ${BACKSLASH}\n`, `            ${SUITE} tests/integration/admin-users.api.test.ts ${BACKSLASH}\n`)), ['RUN_WHOLE_FILE']],
  ['a -t name filter is added', workflow((t) => replaceOnce(t, '--reporter=verbose --reporter=json', '-t concurrent --reporter=verbose --reporter=json')), ['RUN_NAME_FILTER']],
  ['a --testNamePattern filter is added', workflow((t) => replaceOnce(t, '--reporter=verbose --reporter=json', '--testNamePattern=concurrent --reporter=verbose --reporter=json')), ['RUN_NAME_FILTER']],
  ['the run step gets continue-on-error', workflow((t) => replaceOnce(t, RUN_STEP_NAME, `${RUN_STEP_NAME}        continue-on-error: true\n`)), ['RUN_SOFT']],
  ['the run step gets an if', workflow((t) => replaceOnce(t, RUN_STEP_NAME, `${RUN_STEP_NAME}        if: always()\n`)), ['RUN_SOFT']],
  ['the run script turns off errexit', workflow((t) => replaceOnce(t, '          mkdir -p artifacts/org-profiles-realdb\n', '          set +e\n          mkdir -p artifacts/org-profiles-realdb\n')), ['RUN_SOFT']],
  ['the vitest command ends in || true', workflow((t) => replaceOnce(t, '--outputFile.json=../../artifacts/org-profiles-realdb/vitest.json\n', '--outputFile.json=../../artifacts/org-profiles-realdb/vitest.json || true\n')), ['RUN_SOFT']],
  ['the zero-skip check is removed', workflow((t) => replaceOnce(t, ZERO_SKIP_LINE, '')), ['ZERO_SKIP']],
  ['the zero-skip check is commented out', workflow((t) => replaceOnce(t, ZERO_SKIP_LINE, ZERO_SKIP_LINE.replace('node ', '# node '))), ['ZERO_SKIP']],
  ['the zero-skip check expects two files', workflow((t) => replaceOnce(t, ZERO_SKIP_LINE, ZERO_SKIP_LINE.replace('vitest.json 1', 'vitest.json 2'))), ['ZERO_SKIP']],
  ['the zero-skip check reads another report', workflow((t) => replaceOnce(t, ZERO_SKIP_LINE, ZERO_SKIP_LINE.replace('org-profiles-realdb/vitest.json', 'other/vitest.json'))), ['ZERO_SKIP']],
  ['the zero-skip check becomes vitest arguments', workflow((t) => replaceOnce(t, '--outputFile.json=../../artifacts/org-profiles-realdb/vitest.json\n', `--outputFile.json=../../artifacts/org-profiles-realdb/vitest.json ${BACKSLASH}\n`)), ['ZERO_SKIP']],
  ['the vitest command writes no JSON report', workflow((t) => replaceOnce(t, ' --outputFile.json=../../artifacts/org-profiles-realdb/vitest.json\n', '\n')), ['ZERO_SKIP']],
  ['the zero-skip check runs before vitest', workflow((t) => replaceOnce(replaceOnce(t, ZERO_SKIP_LINE, ''), '          mkdir -p artifacts/org-profiles-realdb\n', `          mkdir -p artifacts/org-profiles-realdb\n${ZERO_SKIP_LINE}`)), ['ZERO_SKIP']],
  ['the push paths become paths-ignore', workflow((t) => replaceOnce(t, '  push:\n    branches: [main]\n    paths:\n', '  push:\n    branches: [main]\n    paths-ignore:\n')), ['PATHS_EMPTY']],
  ['the push list loses one path', workflow((t) => dropLast(t, "      - 'pnpm-lock.yaml'\n")), ['PATHS_DIFFER']],
  ['both lists lose the same path', workflow((t) => dropBoth(t, "      - 'pnpm-lock.yaml'\n")), ['PATHS_PINNED']],
  ['the sentinel is armed by another value', suite((t) => replaceOnce(t, "process.env.EXPECT_DB === '1' ? it : it.skip", "process.env.EXPECT_DB === 'yes' ? it : it.skip")), ['SENTINEL']],
  ['the sentinel moves inside a describe block', suite((t) => replaceOnce(t, "\nitIfExpectDb('sentinel", "\n  itIfExpectDb('sentinel")), ['SENTINEL']],
  ['the sentinel no longer checks DATABASE_URL', suite((t) => replaceOnce(t, 'expect(process.env.DATABASE_URL).toBeTruthy()', 'expect(true).toBe(true)')), ['SENTINEL']],
  ['the sentinel is commented out', suite((t) => replaceOnce(t, "\nitIfExpectDb('sentinel", "\n// itIfExpectDb('sentinel")), ['CASE_FLOOR', 'SENTINEL']],
  ['a roster case is skipped', suite((t) => replaceOnce(t, "  it('filters and counts roster members", "  it.skip('filters and counts roster members")), ['CASE_FLOOR']],
  ['one database case becomes it.skip', suite((t) => replaceOnce(t, "  it('a member who is not a platform administrator", "  it.skip('a member who is not a platform administrator")), ['CASE_FLOOR']],
]

describe('each check is seen red on an in-memory mutation of the real files', () => {
  it.each(MUTATIONS)('%s', (_name, mutate, expected) => {
    expect(laneWiringFailures(mutate(realSources()))).toEqual(expected)
  })
})
