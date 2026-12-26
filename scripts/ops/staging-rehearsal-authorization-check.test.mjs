import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { test } from 'node:test'
import { checkClone } from './staging-rehearsal-authorization-check.cjs'

const helperUrl = new URL('./staging-rehearsal-authorization-check.cjs', import.meta.url)
const remoteUrl = new URL('./attendance-staging-window-runner-remote.sh', import.meta.url)
const libUrl = new URL('./attendance-window-runner-pipeline.lib.sh', import.meta.url)
const workflowUrl = new URL('../../.github/workflows/attendance-staging-window-runner.yml', import.meta.url)
const targetSha = 'f30233dbf13615d0131abadb693c0dce01b97f02'
const backendRepo = 'ghcr.io/zensgit/metasheet2-backend'
const publishedDigest = 'sha256:27bfbcd5e94ef1881a02ed6c9491d0e892aba2e1a5086ecb72c7cf782ac31173'
const publishedImage = `${backendRepo}@${publishedDigest}`
const cloneName = 'window_runner_rehearsal'
const cloneOid = '88123'
const cloneAddrs = ['127.0.0.1', '2001:db8::1']
const receiptName = 'rehearsal-authorization.json'
const cloneDsn = 'postgresql://synthetic:private-fixture@invalid.example/window_runner_rehearsal?sslmode=disable'
const digest = 'a'.repeat(64)
const baseDigest = 'b'.repeat(64)
const baselineDigest = '49ffece37de8bb24ce108156bb1803170fe96c6ccf64a7c8b3ea3183add50d34'
const baseline = { digest: baselineDigest, baseDigest, ordinary: true, d21Ready: false, supported: false }
const mismatchingBaseline = { ...baseline, digest, baseDigest: baselineDigest }
const positive = { digest, baseDigest, ordinary: true, d21Ready: true, supported: true }

function cloneClient({
  database = cloneName,
  oid = cloneOid,
  schema = 'public',
  readOnly = true,
  server = true,
  failAt,
} = {}) {
  const events = []
  function mark(event) {
    events.push(event)
    if (event === failAt) throw new Error('private-fixture')
  }

  const client = {
    async connect() { mark('connect') },
    async end() { mark('end') },
    async query(sql, params) {
      const text = sql.trim().replace(/\s+/g, ' ').replace(/;$/, '')
      if (/^BEGIN\b/i.test(text)) {
        assert.match(text, /\bREAD ONLY\b/i)
        mark('begin')
      } else if (/current_database\(\)/i.test(text)) {
        assert.deepEqual(params, [cloneName, cloneOid, cloneAddrs])
        assert.equal(text, [
          'SELECT d.datname = $1 AND d.oid::text = $2 AS is_clone,',
          "pg_catalog.current_schema() = 'public' AS is_public,",
          "pg_catalog.current_setting('transaction_read_only') = 'on' AS is_read_only,",
          'pg_catalog.inet_server_addr() = ANY ($3::inet[]) AS is_server',
          'FROM pg_catalog.pg_database AS d',
          'WHERE d.datname = pg_catalog.current_database()',
        ].join(' '))
        mark('identity')
        return { rows: [{
          is_clone: database === cloneName && oid === cloneOid,
          is_public: schema === 'public',
          is_read_only: readOnly,
          is_server: server,
        }] }
      } else if (/set_config\('search_path'/i.test(text)) {
        assert.match(text, /'pg_catalog,public,pg_temp'\s*,\s*true/i)
        mark('search_path')
      } else if (text === 'SELECT catalog_fixture') {
        mark('catalog')
      } else if (/^(COMMIT|ROLLBACK)$/i.test(text)) {
        mark(text.toLowerCase())
      } else {
        assert.fail(`unexpected SQL: ${text}`)
      }
      return { rows: [] }
    },
  }
  return { client, events }
}

function cloneFence(events, { inspection = positive, supported = true, inspectError, predicateError } = {}) {
  return {
    async inspectAuthorizationOperationSchema(query) {
      events.push('inspect')
      if (inspectError) throw new Error('private-fixture')
      await query('SELECT catalog_fixture')
      return inspection
    },
    isSupportedAuthorizationOperationSchema(result) {
      events.push('predicate')
      assert.equal(result, inspection)
      if (predicateError) throw new Error('private-fixture')
      return supported
    },
  }
}

test('clone catalog is read only under the production search path before the offline predicate', async () => {
  const { client, events } = cloneClient()
  const result = await checkClone(client, cloneFence(events), cloneOid, cloneAddrs)

  assert.deepEqual(result, positive)
  assert.deepEqual(events.slice(0, 6), ['connect', 'begin', 'identity', 'search_path', 'inspect', 'catalog'])
  assert.equal(events[6], 'rollback')
  assert.deepEqual(events.slice(7), ['end', 'predicate'])
})

test('an unsupported clone produces only the values-free receipt, including a null base digest', async () => {
  const { client, events } = cloneClient()
  const inspection = { digest, ordinary: true, d21Ready: false, tableCount: 22, sentinel: 'private-fixture' }

  assert.deepEqual(await checkClone(client, cloneFence(events, { inspection, supported: false }), cloneOid, cloneAddrs),
    { digest, baseDigest: null, ordinary: true, d21Ready: false, supported: false })
  assert.deepEqual(events.slice(-2), ['end', 'predicate'])
})

for (const [label, options] of [
  ['real database', { database: 'synthetic_staging' }],
  ['different clone OID', { oid: '88124' }],
  ['wrong initial schema', { schema: 'synthetic_other' }],
  ['transaction not read only', { readOnly: false }],
  ['different PostgreSQL server', { server: false }],
]) {
  test(`the catalog is never queried on identity mismatch: ${label}`, async () => {
    const { client, events } = cloneClient(options)

    await assert.rejects(checkClone(client, cloneFence(events), cloneOid, cloneAddrs))
    assert.deepEqual(events, ['connect', 'begin', 'identity', 'rollback', 'end'])
  })
}

for (const [label, clientOptions, fenceOptions] of [
  ['connect failure', { failAt: 'connect' }, {}],
  ['catalog query failure', { failAt: 'catalog' }, {}],
  ['inspector failure', {}, { inspectError: true }],
  ['close failure', { failAt: 'end' }, {}],
]) {
  test(`the offline predicate is skipped on ${label}`, async () => {
    const { client, events } = cloneClient(clientOptions)
    await assert.rejects(checkClone(client, cloneFence(events, fenceOptions), cloneOid, cloneAddrs))

    assert.equal(events.at(-1), 'end')
    assert.ok(!events.includes('predicate'))
  })
}

test('an offline predicate exception propagates after the database client has closed', async () => {
  const { client, events } = cloneClient()
  await assert.rejects(checkClone(client, cloneFence(events, { predicateError: true }), cloneOid, cloneAddrs))

  assert.deepEqual(events.slice(-2), ['end', 'predicate'])
})

function runProbeCli(mode, { dsn = cloneDsn, phase } = {}) {
  // Exercise the exact node -e entry point while refusing real socket connections.
  const stub = String.raw`
const Module = require('node:module')
require('node:net').Socket.prototype.connect = () => { throw new Error('network is disabled in this test') }
const load = Module._load
Module._load = function (id, ...args) {
  if (id === 'pg') return { Client: class {
    on() {}
    async connect() {
      if (process.env.TEST_MODE === 'query-error') throw new Error(process.env.DATABASE_URL)
    }
    async query(sql) {
      if (sql.includes('pg_catalog.current_database()')) {
        return { rows: [{ is_clone: true, is_public: true, is_read_only: true, is_server: true }] }
      }
      return { rows: [] }
    }
    async end() {}
  } }
  if (id === './dist/src/admin/authorization-operation-fence.js') return {
    async inspectAuthorizationOperationSchema() {
      return {
        digest: process.env.TEST_MODE === 'invalid-digest' ? 'private-fixture' : 'a'.repeat(64),
        ordinary: true,
        d21Ready: process.env.TEST_MODE === 'supported',
      }
    },
    isSupportedAuthorizationOperationSchema(result) { return result.d21Ready },
  }
  return load.call(this, id, ...args)
}
`
  const result = spawnSync(process.execPath, ['-e', stub + '\n' + readFileSync(helperUrl, 'utf8')], {
    encoding: 'utf8',
    env: {
      DATABASE_URL: dsn,
      METASHEET_BUILD_COMMIT: mode === 'wrong-image' ? '1'.repeat(40) : targetSha,
      REHEARSAL_AUTH_REVISION: targetSha,
      REHEARSAL_AUTH_OID: cloneOid,
      REHEARSAL_AUTH_ADDRS: cloneAddrs.join(' '),
      ...(phase === undefined ? {} : { REHEARSAL_AUTH_PHASE: phase }),
      TEST_MODE: mode,
    },
  })
  assert.ifError(result.error)
  return result
}

test('node -e emits only a values-free receipt even on a negative predicate', () => {
  for (const [phase, mode, supported, status] of [
    [undefined, 'supported', true, 0],
    [undefined, 'unsupported', false, 1],
    ['migrated', 'unsupported', false, 1],
    ['baseline', 'unsupported', false, 0],
  ]) {
    const result = runProbeCli(mode, { phase })
    assert.equal(result.status, status, result.stderr)
    assert.equal(result.stderr, '')
    assert.equal(result.stdout, JSON.stringify({ digest, baseDigest: null, ordinary: true,
      d21Ready: supported, supported }) + '\n')
  }
})

test('node -e with a connection failure or wrong revision emits only the fixed error category', () => {
  for (const mode of ['query-error', 'wrong-image']) {
    const result = runProbeCli(mode)
    assert.equal(result.status, 1)
    assert.equal(result.stdout, '')
    assert.equal(result.stderr, 'REHEARSAL_AUTHORIZATION_CHECK_FAILED\n')
  }
})

test('node -e fails on a baseline execution error, invalid measurement or unknown phase', () => {
  for (const [mode, phase] of [
    ['query-error', 'baseline'],
    ['invalid-digest', 'baseline'],
    ['supported', 'unknown'],
  ]) {
    const result = runProbeCli(mode, { phase })
    assert.equal(result.status, 1)
    assert.equal(result.stdout, '')
    assert.equal(result.stderr, 'REHEARSAL_AUTHORIZATION_CHECK_FAILED\n')
  }
})

test('node -e with a non-clone database path emits only the fixed error category', () => {
  const dsn = cloneDsn.replace(`/${cloneName}?`, '/synthetic_staging?')
  const result = runProbeCli('supported', { dsn })
  assert.equal(result.status, 1)
  assert.equal(result.stdout, '')
  assert.equal(result.stderr, 'REHEARSAL_AUTHORIZATION_CHECK_FAILED\n')
})

function runnerFunction(remote, name) {
  const body = remote.match(new RegExp(`^${name}\\(\\) \\{[\\s\\S]*?\\n\\}`, 'm'))
  assert.ok(body, `the runner must define ${name}`)
  return body[0]
}

function runMigration(t, {
  sha = targetSha,
  mode = 'success',
  receipt = positive,
  receiptPathIsDirectory = false,
  baselineMode = 'success',
  baselineReceipt = baseline,
  provider,
  repoDigests = publishedImage,
} = {}) {
  const output = mkdtempSync(join(tmpdir(), 'rehearsal-authorization-test-'))
  t.after(() => rmSync(output, { recursive: true, force: true }))
  const remote = readFileSync(remoteUrl, 'utf8')
  const bash = String.raw`
set -euo pipefail
source "$LIB_FILE"
fail() { printf '%s\n' "$*" >&2; exit 1; }
log() { :; }
note() { printf '%s\n' "$*" >> "$OUTPUT_DIR/events.txt"; }
require_sha() { :; }
assert_free_disk_space() { :; }
prepare_container_runner() { :; }
materialize_target_migration_env() { :; }
assert_migration_rollout_flags_off() { :; }
resolve_postgres_creds() { printf 'testuser synthetic_staging'; }
resolve_backend_database_url() { printf '%s' "$CLONE_DSN" | sed "s/window_runner_rehearsal/synthetic_staging/"; }
assert_owner_exclusions_hold() { note "exclusions:$3"; }
action_migrate_read_only_prechecks() { :; }
action_migrate_backup() { :; }
action_migrate_apply() { note 'apply'; }
cleanup_target_migration_runtime() { note 'runtime-cleanup'; }
auth_round_trip() { :; }
snapshot_staging_ps() { :; }
curl() { printf '{"ok":true}'; }
rehearsal_shim_candidates_sql() { printf 'test candidate functions'; }
rehearsal_shim_validate_signatures() { printf '1'; }
rehearsal_shim_sql() { note "shim:$1"; }
rehearsal_shim_parity_sql() { printf 'test function digest'; }
docker() {
  if [[ "$1" == 'pull' ]]; then
    [[ "$2" == "$TEST_IMAGE_TAG" ]] || fail 'expected to pull the fixed SHA tag'
    return 0
  fi
  if [[ "$1 $2" == 'image inspect' ]]; then
    case "$4" in
      *RepoDigests*)
        [[ "$5" == "$TEST_IMAGE_TAG" ]] || fail 'expected to discover repo digests from the pulled tag'
        printf '%s\n' "$TEST_REPO_DIGESTS"
        ;;
      *Config.Labels*) printf '%s\n' "$DEPLOY_SHA" ;;
      '{{.Id}}') printf 'test-image-id\n' ;;
      *) fail 'unexpected docker image inspect format' ;;
    esac
    return 0
  fi
  if [[ "$1" == 'run' ]]; then
    shift
    [[ "$1 $2" == '--rm --pull=never' ]] || fail 'expected to use the locally inspected image'
    shift 2
    local dsn='' oid='' addrs='' revision='' phase=''
    while [[ "$1" == -* ]]; do
      case "$1" in
        --network|--env-file) ;;
        -e) case "$2" in
          DATABASE_URL=*) dsn="$2" ;;
          REHEARSAL_AUTH_OID=*) oid="$2" ;;
          REHEARSAL_AUTH_ADDRS=*) addrs="$2" ;;
          REHEARSAL_AUTH_REVISION=*) revision="$2" ;;
          REHEARSAL_AUTH_PHASE=*) phase="$2" ;;
        esac ;;
        *) fail 'unexpected docker run option' ;;
      esac
      shift 2
    done
    printf '%s\n' "$1" >> "$OUTPUT_DIR/image-refs.txt"
    shift
    run_target_fixture "$dsn" "$oid" "$addrs" "$revision" "$phase" "$@"
    return "$?"
  fi
  case "$*" in
    *'DROP DATABASE IF EXISTS'*) note 'clone-drop' ;;
    *'CREATE DATABASE'*) note 'clone-create' ;;
    *'pg_restore'*'--section=pre-data'*) note 'restore:pre-data' ;;
    *'pg_restore'*'--section=data'*) note 'restore:data' ;;
    *'pg_restore'*'--section=post-data'*) note 'restore:post-data' ;;
    *'test function digest'*)
      if [[ "$*" == *" -d $REHEARSAL_DB "* ]]; then
        note 'function-digest:clone'
      else
        note 'function-digest:staging'
      fi
      printf '%032d\n' 1
      ;;
    *'RESET session_replication_role'*) note 'replication-role:reset' ;;
    *'count(*) FROM kysely_migration'*)
      if [[ "$*" == *" -d $REHEARSAL_DB "* && -f "$OUTPUT_DIR/migrated" ]]; then
        printf '6\n'
      else
        printf '5\n'
      fi
      ;;
    *'pg_database'*) printf '%s\n' "$CLONE_OID" ;;
    inspect*) printf '%s\n' "$CLONE_ADDRS" ;;
  esac
}
run_target_fixture() {
  local dsn="$1" oid="$2" addrs="$3" revision="$4" phase="$5"
  shift 5
  if [[ -z "$dsn" && "$1" == 'node' && "$2" == '-e' ]]; then
    note 'provider-probe'
    "$NODE_BIN" -e "$3"
    return "$?"
  fi
  case "$*" in
    *"$MIGRATE_JS --list"*)
      if [[ "$dsn" == "DATABASE_URL=$CLONE_DSN" ]]; then
        note 'clone-pending'
      else
        note 'inventory'
      fi
      printf 'Pending: 0\n'
      ;;
    *"$MIGRATE_JS")
      [[ "$dsn" == "DATABASE_URL=$CLONE_DSN" ]] || fail 'test rehearsal did not use clone DSN'
      [[ ! -e "$OUTPUT_DIR/$RECEIPT_NAME" ]] || fail 'test found a final receipt before clone migration'
      : > "$OUTPUT_DIR/migrated"
      note 'clone-migrate'
      ;;
    *)
      [[ "$dsn" == "DATABASE_URL=$CLONE_DSN" && "$oid" == "REHEARSAL_AUTH_OID=$CLONE_OID" &&
         "$addrs" == "REHEARSAL_AUTH_ADDRS=$CLONE_ADDRS" && "$revision" == "REHEARSAL_AUTH_REVISION=$DEPLOY_SHA" ]] \
        || fail 'test catalog probe did not receive clone binding'
      local mode receipt
      case "$phase" in
        REHEARSAL_AUTH_PHASE=baseline)
          note 'catalog-probe:baseline'
          mode="$BASELINE_MODE"
          receipt="$BASELINE_RECEIPT"
          ;;
        REHEARSAL_AUTH_PHASE=migrated)
          note 'catalog-probe:migrated'
          if [[ "$RECEIPT_PATH_IS_DIRECTORY" == true ]]; then
            mkdir "$OUTPUT_DIR/$RECEIPT_NAME" || fail 'could not prepare the test receipt directory'
          fi
          mode="$PROBE_MODE"
          receipt="$PROBE_RECEIPT"
          ;;
        *) fail 'test catalog probe did not receive a recognized phase' ;;
      esac
      case "$mode" in
        exit-failure) printf '%s\n' "$receipt"; return 11 ;;
        empty) return 0 ;;
        *) printf '%s\n' "$receipt" ;;
      esac
      ;;
  esac
}
`
  const script = [
    bash,
    ...[
      'pilot_rehearsal_authorization_required', 'assert_pilot_rehearsal_secret_provider',
      'prepare_target_migration_image', 'target_migrate_exec', 'verify_rehearsal_authorization',
      'action_migrate_rehearse', 'action_migrate',
    ].map(name => runnerFunction(remote, name)),
    'action_migrate',
  ].join('\n')
  const result = spawnSync('bash', ['-o', 'pipefail', '-c', script], {
    encoding: 'utf8',
    env: {
      PATH: process.env.PATH,
      NODE_BIN: process.execPath,
      ...(provider === undefined ? {} : { SECRET_PROVIDER: provider }),
      HOME: output,
      HERE: mode === 'missing' ? output : fileURLToPath(new URL('.', helperUrl)),
      LIB_FILE: fileURLToPath(libUrl),
      OUTPUT_DIR: output,
      RUNNER_PERSIST_DIR: output,
      IMAGE_OWNER: 'zensgit',
      DEPLOY_SHA: sha,
      TEST_IMAGE_TAG: `${backendRepo}:${sha}`,
      TEST_REPO_DIGESTS: repoDigests,
      PROBE_MODE: mode,
      PROBE_RECEIPT: typeof receipt === 'string' ? receipt : JSON.stringify(receipt),
      BASELINE_MODE: baselineMode,
      BASELINE_RECEIPT: typeof baselineReceipt === 'string' ? baselineReceipt : JSON.stringify(baselineReceipt),
      RECEIPT_NAME: receiptName,
      RECEIPT_PATH_IS_DIRECTORY: String(receiptPathIsDirectory),
      CLONE_DSN: cloneDsn,
      CLONE_OID: cloneOid,
      CLONE_ADDRS: cloneAddrs.join(' '),
      REHEARSAL_DB: cloneName,
      MIGRATE_JS: '/test/migrate.js',
      POSTGRES_CONTAINER: 'postgres-fixture',
      BACKEND_CONTAINER: 'backend-fixture',
      CONTAINER_RUNNER_DIR: '/test/runner',
      RUN_STAMP: 'test',
      MIGRATE_BACKUP_PATH: '/test/backup',
      MIGRATE_BACKUP_SHA256: digest,
      MIGRATE_BACKUP_BYTES: '1',
      STAGING_WEB_HEALTH_URL: 'https://invalid.example',
    },
  })
  assert.ifError(result.error)
  const events = readFileSync(join(output, 'events.txt'), 'utf8').trim().split('\n')
  const imageRefFile = join(output, 'image-refs.txt')
  const imageRefs = existsSync(imageRefFile) ? readFileSync(imageRefFile, 'utf8').trim().split('\n') : []
  return { ...result, events, imageRefs, output }
}

const restoredClone = [
  'provider-probe', 'inventory', 'exclusions:before', 'clone-drop', 'clone-create',
  'restore:pre-data', 'shim:set', 'restore:data', 'restore:post-data', 'shim:reset',
  'function-digest:staging', 'function-digest:clone', 'replication-role:reset',
]
const migratedClone = [
  ...restoredClone, 'catalog-probe:baseline', 'clone-migrate', 'clone-pending',
  'exclusions:rehearsal', 'catalog-probe:migrated', 'clone-drop',
]

test('the fixed candidate probes the restored baseline and the migrated clone before real apply', t => {
  const result = runMigration(t, { repoDigests: `ghcr.io/archive/metasheet2-backend@${publishedDigest}\n${publishedImage}` })
  assert.equal(result.status, 0, result.stderr)
  assert.deepEqual(result.events, [...migratedClone, 'apply', 'runtime-cleanup'])
  assert.deepEqual(JSON.parse(readFileSync(join(result.output, receiptName), 'utf8')), {
    ...positive, baseline_match: true,
  })
  assert.deepEqual(result.imageRefs, Array(6).fill(publishedImage))
  assert.match(readFileSync(join(result.output, 'target-migration-image.txt'), 'utf8'),
    new RegExp(`^image=${publishedImage}$`, 'm'))
})

test('the fixed candidate blocks real apply when a valid migrated receipt cannot be written', t => {
  const result = runMigration(t, { receiptPathIsDirectory: true })

  assert.deepEqual(result.events, [...migratedClone, 'runtime-cleanup'])
  assert.notEqual(result.status, 0, result.stderr)
  assert.equal(statSync(join(result.output, receiptName)).isDirectory(), true)
  assert.match(result.stderr, /rehearsal authorization check failed; stopping before staging apply/)
})

for (const [label, repoDigests] of [
  ['different digest', `${backendRepo}@sha256:${digest}`],
  ['correct digest in a different repository', `ghcr.io/archive/metasheet2-backend@${publishedDigest}`],
]) {
  test(`the fixed candidate refuses a ${label} before using the image`, t => {
    const result = runMigration(t, { repoDigests })
    assert.equal(result.status, 1)
    assert.deepEqual(result.events, ['runtime-cleanup'])
    assert.deepEqual(result.imageRefs, [])
    assert.match(result.stderr, /pilot migration image does not match the published backend digest/)
  })
}

for (const [label, options] of [
  ['missing receipt', { baselineMode: 'empty' }],
  ['malformed receipt', { baselineReceipt: 'private-fixture' }],
  ['wrong receipt shape', { baselineReceipt: { ...baseline, d21Ready: 'false' } }],
  ['nonzero probe with matching receipt', { baselineMode: 'exit-failure' }],
  ['nonzero probe with a mismatching digest', { baselineMode: 'exit-failure', baselineReceipt: mismatchingBaseline }],
  ['missing tool', { mode: 'missing' }],
]) {
  test(`the fixed candidate stops before clone migration on a baseline ${label}`, t => {
    const result = runMigration(t, options)
    const probeEvents = options.mode === 'missing' ? [] : ['catalog-probe:baseline']
    assert.notEqual(result.status, 0, result.stderr)
    assert.deepEqual(result.events, [...restoredClone, ...probeEvents, 'clone-drop', 'runtime-cleanup'])
    assert.deepEqual(result.imageRefs, Array(2 + probeEvents.length).fill(publishedImage))
    assert.equal(existsSync(join(result.output, receiptName)), false)
    assert.doesNotMatch(result.stdout + result.stderr, /private-fixture/)
  })
}

for (const [label, { receipt = positive, mode, savesReceipt = true }] of [
  ['a supported migrated catalog', {}],
  ['an unsupported migrated catalog', { receipt: { ...positive, d21Ready: false, supported: false } }],
  ['a nonzero migrated probe with a valid receipt', { mode: 'exit-failure' }],
  ['a malformed migrated receipt', { receipt: 'private-fixture', savesReceipt: false }],
  ['a migrated receipt with a forged baseline flag', { receipt: { ...positive, baseline_match: true }, savesReceipt: false }],
]) {
  test(`a baseline full digest mismatch blocks real apply after rehearsing ${label}`, t => {
    const result = runMigration(t, {
      baselineReceipt: mismatchingBaseline,
      receipt,
      mode,
    })
    assert.notEqual(result.status, 0, result.stderr)
    assert.deepEqual(result.events, [...migratedClone, 'runtime-cleanup'])
    assert.deepEqual(result.imageRefs, Array(6).fill(publishedImage))
    assert.doesNotMatch(result.stdout + result.stderr, /private-fixture/)
    const receiptPath = join(result.output, receiptName)
    if (savesReceipt) {
      assert.equal(readFileSync(receiptPath, 'utf8'), JSON.stringify({ ...receipt, baseline_match: false }) + '\n')
    } else {
      assert.equal(existsSync(receiptPath), false)
    }
  })
}

for (const [label, { savesReceipt = false, ...options }] of [
  ['unsupported', { receipt: { ...positive, supported: false }, savesReceipt: true }],
  ['absent', { mode: 'empty' }],
  ['malformed', { receipt: 'not-json' }],
  ['wrong shape', { receipt: { supported: true } }],
  ['non-boolean approval', { receipt: { ...positive, supported: 'true' } }],
  ['approval inconsistent with D21 readiness', { receipt: { ...positive, d21Ready: false }, savesReceipt: true }],
  ['probe error', { mode: 'exit-failure', savesReceipt: true }],
]) {
  test(`the fixed candidate stops and cleans up on a migrated receipt failure: ${label}`, t => {
    const result = runMigration(t, options)
    assert.notEqual(result.status, 0, result.stderr)
    assert.deepEqual(result.events, [...migratedClone, 'runtime-cleanup'])
    assert.doesNotMatch(result.stdout + result.stderr, /private-fixture/)
    const receiptPath = join(result.output, receiptName)
    if (savesReceipt) {
      const expected = { ...(options.receipt ?? positive), baseline_match: true }
      assert.equal(readFileSync(receiptPath, 'utf8'), JSON.stringify(expected) + '\n')
    } else {
      assert.equal(existsSync(receiptPath), false)
    }
  })
}

for (const provider of ['', 'env']) {
  test(`the fixed candidate accepts the env provider with SECRET_PROVIDER=${JSON.stringify(provider)}`, t => {
    const result = runMigration(t, { provider })
    assert.equal(result.status, 0, result.stderr)
    assert.deepEqual(result.events.slice(0, 2), ['provider-probe', 'inventory'])
    assert.ok(result.events.includes('apply'))
  })
}

for (const provider of ['file', 'vault']) {
  test(`the fixed candidate rejects ${provider} before any migration command`, t => {
    const result = runMigration(t, { provider })
    assert.equal(result.status, 1)
    assert.deepEqual(result.events, ['provider-probe', 'runtime-cleanup'])
    assert.equal(result.stderr, 'rehearsal requires the env secret provider; stopping before migration\n')
  })

  test(`other fixed commits preserve their rehearsal and apply behavior with ${provider}`, t => {
    const sha = '1'.repeat(40)
    const result = runMigration(t, { sha, mode: 'missing', provider, repoDigests: `${backendRepo}@sha256:${digest}` })
    assert.equal(result.status, 0, result.stderr)
    assert.equal(result.events[0], 'inventory')
    assert.ok(!result.events.includes('provider-probe'))
    assert.ok(!result.events.some(event => event.startsWith('catalog-probe:')))
    assert.deepEqual(result.events.slice(-3), ['clone-drop', 'apply', 'runtime-cleanup'])
    assert.deepEqual(result.imageRefs, Array(3).fill(`${backendRepo}:${sha}`))
    assert.equal(existsSync(join(result.output, receiptName)), false)
  })
}

test('the workflow syncs the helper and names the receipt in its artifact allowlist', () => {
  const workflow = readFileSync(workflowUrl, 'utf8')
  const remote = readFileSync(remoteUrl, 'utf8')
  const bundle = workflow.slice(workflow.indexOf('tar -czf -'), workflow.indexOf('| ssh'))
  assert.match(bundle, /^\s*scripts\/ops\/staging-rehearsal-authorization-check\.cjs\s*\\$/m)

  assert.ok(runnerFunction(remote, 'verify_rehearsal_authorization').includes(receiptName))
  const artifact = workflow.slice(workflow.indexOf('uses: actions/upload-artifact@v4'))
  assert.ok(artifact.includes(`output/window-runner/${receiptName}\n`), 'include the exact values-free receipt path')
  assert.doesNotMatch(artifact, /^\s*output\/window-runner\/(?:\*\*?|rehearsal-\*)\s*$/m)
})
