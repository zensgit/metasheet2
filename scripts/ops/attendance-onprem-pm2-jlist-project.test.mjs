import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

const helper = fileURLToPath(new URL('./attendance-onprem-pm2-jlist-project.mjs', import.meta.url))

function project(raw) {
  return spawnSync(process.execPath, [helper], { input: raw, encoding: 'utf8' })
}

test('case-colliding env keys project to the start-script fields and drop env values', () => {
  const secret = 'INJECTION-SENTINEL'
  const drive = 'CASE-KEY-SENTINEL'
  const raw = JSON.stringify([{
    name: 'metasheet-backend',
    pm_id: 0,
    pid: 7868,
    pm2_env: {
      status: 'online',
      pm_cwd: 'C:\\metasheet',
      pm_exec_path: 'C:\\metasheet\\packages\\core-backend\\dist\\src\\index.js',
      restart_time: 7,
      SYSTEMDRIVE: drive,
      SystemDrive: drive,
      METASHEET_C6_TEST_FAILURE_INJECTION_ENABLED: secret,
      env: { Path: 'first', PATH: 'second', integration_core_c6_test_failure_injection_json: secret },
    },
  }])
  const result = project(raw)
  assert.equal(result.status, 0, result.stderr)
  assert.equal(result.stdout.includes(secret), false)
  assert.equal(result.stdout.includes(drive), false)
  assert.equal(result.stdout.includes('first'), false)
  assert.equal(result.stdout.includes('second'), false)
  assert.equal(result.stderr, '')
  const [app] = JSON.parse(result.stdout)
  assert.equal(app.name, 'metasheet-backend')
  assert.equal(app.pm_id, 0)
  assert.equal(app.pid, 7868)
  assert.equal(app.pm2_env.status, 'online')
  assert.equal(app.pm2_env.pm_cwd, 'C:\\metasheet')
  assert.equal(app.pm2_env.pm_exec_path, 'C:\\metasheet\\packages\\core-backend\\dist\\src\\index.js')
  assert.equal(app.pm2_env.METASHEET_C6_TEST_FAILURE_INJECTION_ENABLED, '1')
  assert.equal(app.pm2_env.INTEGRATION_CORE_C6_TEST_FAILURE_INJECTION_JSON, '1')
  assert.equal(Object.hasOwn(app.pm2_env, 'SYSTEMDRIVE'), false)
  assert.equal(Object.hasOwn(app.pm2_env, 'SystemDrive'), false)
  assert.equal(Object.hasOwn(app.pm2_env, 'restart_time'), false)
})

test('a leading BOM still projects, and malformed jlist is a parse error with no payload echo', () => {
  const bom = project('\uFEFF[]')
  assert.equal(bom.status, 0)
  assert.equal(bom.stdout, '[]')

  const broken = '[{ this is not json SYSTEMDRIVE'
  const failed = project(broken)
  assert.equal(failed.status, 1)
  assert.equal(failed.stdout, '')
  assert.equal(failed.stderr, 'PM2_JLIST_PARSE_FAILED\n')
  assert.equal(failed.stderr.includes('SYSTEMDRIVE'), false)
  assert.equal(failed.stderr.includes(broken), false)
})
