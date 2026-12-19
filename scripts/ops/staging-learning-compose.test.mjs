import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const STAGING_COMPOSE = join(HERE, '..', '..', 'docker-compose.app.staging.yml')

function runnerLabels(home) {
  const root = join(home, '.metasheet2', 'window-runner')
  return {
    'com.docker.compose.service': 'backend',
    'com.docker.compose.project': 'synthetic',
    'com.docker.compose.project.working_dir': home,
    'com.docker.compose.project.config_files': [
      join(root, 'docker-compose.app.staging.yml'),
      join(root, 'docker-compose.window-runner.override.yml'),
    ].join(','),
  }
}

test('staging learning retains private media in deploy and soak fixtures rendered by Compose', t => {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'staging-learning-')))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const root = join(home, '.metasheet2', 'dingcourse-media-stage-20000101')
  mkdirSync(join(root, 'tls'), { recursive: true, mode: 0o700 })
  const ca = join(root, 'tls', 'ca.pem')
  const media = join(root, 'backend-media.env')
  const baseEnv = join(home, 'main.env')
  const file = join(home, 'candidate.yml')
  const target = '/etc/metasheet/course-media-ca.crt'
  const network = 'dingcourse-staging-media'
  const secret = 'synthetic-$only-for-test'
  const settings = {
    ELEARNING_ENABLED: 'true', ELEARNING_CONTENT_ENABLED: 'true', ELEARNING_MEDIA_ENABLED: 'true',
    ELEARNING_ASSESSMENT_ENABLED: 'true', ELEARNING_ENROLLMENT_ENABLED: 'true',
    ELEARNING_MEDIA_S3_REGION: 'synthetic', ELEARNING_MEDIA_S3_BUCKET: 'synthetic',
    ELEARNING_MEDIA_S3_FORCE_PATH_STYLE: 'true', ELEARNING_MEDIA_S3_ENDPOINT: 'https://example.invalid',
    ELEARNING_MEDIA_MAX_OBJECT_BYTES: '5000', ELEARNING_MEDIA_ORG_QUOTA_BYTES: '50000',
    ELEARNING_MEDIA_PLAYBACK_SIGNING_SECRET: secret, NODE_EXTRA_CA_CERTS: target,
    AWS_ACCESS_KEY_ID: 'synthetic', AWS_SECRET_ACCESS_KEY: secret,
  }
  const entries = Object.entries(settings).map(([k, v]) => k + '=' + v)
  writeFileSync(baseEnv, 'DINGTALK_AUTH_ENABLED=true\n')
  writeFileSync(ca, 'synthetic', { mode: 0o600 })
  writeFileSync(media, entries.join('\n') + '\n', { mode: 0o600 })
  const live = {
    Name: '/metasheet-staging-backend', State: { Running: true }, Config: { Env: [...entries, 'NODE_ENV=production'], Labels: runnerLabels(home) },
    NetworkSettings: { Networks: { synthetic_default: {}, [network]: {} } },
    Mounts: [{ Type: 'bind', RW: false, Source: ca, Destination: target }],
  }
  const liveWeb = {
    Name: '/metasheet-staging-web', State: { Running: true },
    Config: { Labels: { ...runnerLabels(home), 'com.docker.compose.service': 'web' } },
  }
  writeFileSync(join(home, 'docker'), `#!/bin/sh
case "$*" in
  'inspect metasheet-staging-backend') printf '%s' "$TEST_LIVE";;
  'inspect metasheet-staging-web') printf '%s' "$TEST_WEB";;
  'network inspect ${network}') printf '%s' "$TEST_NET";;
  *) exit 9;;
esac
`, { mode: 0o700 })
  const helper = join(HERE, 'staging-learning-compose.py')
  function run(mode, current = live, input, internal = true, web = liveWeb) {
    const r = spawnSync('python3', [helper, mode, ...(mode === 'preserve' ? [file] : [])], {
      cwd: home, input, encoding: 'utf8', env: {
        ...process.env, HOME: home, PATH: home + ':' + process.env.PATH,
        TEST_LIVE: JSON.stringify([current]), TEST_WEB: JSON.stringify([web]),
        TEST_NET: JSON.stringify([{ Internal: internal, Name: network }]),
      },
    })
    assert.equal(r.stdout, '')
    assert.ok(!r.stderr.includes(secret))
    return r.status
  }
  for (const flag of ['TASKS_ENABLED', 'ATTENDANCE_TEST_SOAK']) {
    const initial = `services:
  backend:
    image: synthetic-backend
    environment:
      ${flag}: "true"
  web:
    image: synthetic-web
`
    writeFileSync(file, initial)
    assert.equal(run('preserve', { ...live, Config: { Env: ['ELEARNING_ENABLED=TRUE'] } }), 0)
    assert.notEqual(run('preserve', { ...live, State: { Running: false } }), 0)
    assert.equal(readFileSync(file, 'utf8'), initial)
    assert.notEqual(run('preserve', live, undefined, false), 0)
    assert.equal(readFileSync(file, 'utf8'), initial)
    assert.equal(run('preserve'), 0)
    assert.ok(!readFileSync(file, 'utf8').includes(secret))
    const rendered = spawnSync('docker', [
      'compose', '--project-directory', home, '-p', 'synthetic', '-f', STAGING_COMPOSE, '-f', file, 'config', '--format', 'json',
    ], { encoding: 'utf8', env: { ...process.env, APP_ENV_FILE: baseEnv, IMAGE_TAG: 'b'.repeat(40) } })
    assert.equal(rendered.status, 0, 'Compose must render the generated overlay')
    assert.equal(run('verify', live, rendered.stdout), 0)
    const foreignWeb = structuredClone(liveWeb)
    foreignWeb.Config.Labels['com.docker.compose.project.config_files'] = 'different-release'
    assert.equal(run('verify-deploy', live, rendered.stdout), 0)
    assert.notEqual(run('verify-deploy', live, rendered.stdout, true, foreignWeb), 0)
    assert.equal(run('verify', live, rendered.stdout, true, foreignWeb), 0)
    const model = JSON.parse(rendered.stdout)
    const { backend, web, postgres, redis } = model.services
    assert.equal(backend.environment[flag], 'true')
    assert.equal(backend.environment.DINGTALK_AUTH_ENABLED, 'true')
    assert.equal(backend.environment.METASHEET_BUILD_COMMIT, 'b'.repeat(40))
    assert.deepEqual(Object.keys(backend.networks).sort(), ['course-media', 'default'])
    assert.equal(model.networks['course-media'].external, true)
    for (const other of [web, postgres, redis]) {
      assert.ok(!JSON.stringify(other).includes(secret))
      assert.ok(!other.networks['course-media'])
    }
    for (const change of [
      c => { c.networks['course-media'].external = false },
      c => { c.services.web.networks['course-media'] = {} },
      c => { Object.assign(c.services.postgres.environment, settings) },
      c => { c.services.redis.environment = { AWS_SECRET_ACCESS_KEY: secret } },
      c => { c.services.postgres.environment.ELEARNING_MEDIA_ENABLED = 'true' },
      c => { c.services.web.volumes.push(backend.volumes.find(v => v.target === target)) },
    ]) {
      const altered = structuredClone(model)
      change(altered)
      assert.notEqual(run('verify', live, JSON.stringify(altered)), 0, String(change))
    }
    postgres.environment.ELEARNING_MEDIA_ENABLED = 'false'
    assert.equal(run('verify', live, JSON.stringify(model)), 0)
    const extra = structuredClone(live)
    extra.NetworkSettings.Networks.another = {}
    assert.notEqual(run('verify', extra, rendered.stdout), 0)
    delete backend.environment.ELEARNING_CONTENT_ENABLED
    assert.notEqual(run('verify', live, JSON.stringify(model)), 0)
  }
  const unchanged = readFileSync(file, 'utf8')
  for (const suffix of ['OTHER_SETTING=unexpected', 'ELEARNING_ENABLED=true', 'ELEARNING_ASSIGNMENT_ENABLED=true']) {
    writeFileSync(media, [...entries, suffix].join('\n'))
    assert.notEqual(run('preserve'), 0)
  }
  writeFileSync(media, entries.join('\n').replace(secret, 'changed'))
  assert.notEqual(run('preserve'), 0)
  writeFileSync(media, entries.join('\n'))
  chmodSync(media, 0o644)
  assert.notEqual(run('preserve'), 0)
  assert.equal(readFileSync(file, 'utf8'), unchanged)
})

test('staging learning refuses lost access, video storage settings and CA mounts without printing values', t => {
  const bin = realpathSync(mkdtempSync(join(tmpdir(), 'learning-compose-')))
  const sentinel = 'synthetic-private-value'
  const env = {
    ELEARNING_ENABLED: 'true', ELEARNING_MEDIA_ENABLED: 'true', ELEARNING_CONTENT_ENABLED: 'true',
    ELEARNING_ASSESSMENT_ENABLED: 'true', ELEARNING_ENROLLMENT_ENABLED: 'true',
    ELEARNING_MEDIA_S3_ENDPOINT: 'https://example.invalid', AWS_SECRET_ACCESS_KEY: sentinel, AWS_SESSION_TOKEN: sentinel,
    NODE_EXTRA_CA_CERTS: '/test/ca.crt', ELEARNING_MEDIA_PLAYBACK_SIGNING_SECRET: sentinel,
  }
  const backend = {
    container_name: 'metasheet-staging-backend', environment: env, networks: { default: {}, media: {} },
    volumes: [{ type: 'bind', read_only: true, source: '/test/ca.pem', target: env.NODE_EXTRA_CA_CERTS }],
  }
  const candidate = { name: 'synthetic', services: { backend }, networks: { default: { name: 'synthetic_default' }, media: { name: 'synthetic-media', external: true } } }
  const live = {
    Config: { Labels: runnerLabels(bin), Env: ['NODE_ENV=production', ...Object.entries(env).map(([k, v]) => k + '=' + v)] },
    NetworkSettings: { Networks: { synthetic_default: {}, 'synthetic-media': {} } },
    Mounts: [{ Type: 'bind', RW: false, Source: '/test/ca.pem', Destination: env.NODE_EXTRA_CA_CERTS }],
  }
  t.after(() => rmSync(bin, { recursive: true, force: true }))
  writeFileSync(join(bin, 'docker'), `#!/bin/sh
[ "$*" = "inspect metasheet-staging-backend" ] || exit 9
printf '%s' "$TEST_LIVE"
`, { mode: 0o700 })
  function verify(config, current = live) {
    const result = spawnSync('python3', [join(HERE, 'staging-learning-compose.py'), 'verify'], {
      cwd: bin, input: JSON.stringify(config), encoding: 'utf8',
      env: { ...process.env, HOME: bin, PATH: bin + ':' + process.env.PATH, TEST_LIVE: JSON.stringify([{ Name: '/metasheet-staging-backend', State: { Running: true }, ...current }]) },
    })
    assert.ok(!result.stdout.includes(sentinel) && !result.stderr.includes(sentinel))
    return result.status
  }
  assert.equal(verify(candidate), 0)
  assert.equal(verify({ services: { backend: { environment: {} } } }, { Config: { Env: ['OTHER=true'] } }), 0)
  for (const change of [
    c => { c.services.backend.environment.NODE_ENV = 'test' },
    c => { c.services.backend.environment.NODE_ENV = '' },
    c => { c.services.backend.environment.NODE_ENV = null },
    c => { c.services.backend.environment.ELEARNING_MEDIA_S3_FORCE_PATH_STYLE = 'true' },
    c => { c.name = 'unrelated' },
    c => { c.services.backend.container_name = 'other-backend' },
    c => { c.services.backend.environment.ELEARNING_ASSIGNMENT_ENABLED = 'true' },
    c => { c.services.backend.environment = {} },
    c => { delete c.services.backend.environment.ELEARNING_ASSESSMENT_ENABLED },
    c => { c.services.backend.environment.ELEARNING_ENABLED = 'TRUE' },
    c => { c.services.backend.environment.SKIP_PLUGINS = 'true' },
    c => { delete c.services.backend.environment.AWS_SESSION_TOKEN },
    c => { delete c.services.backend.environment.AWS_SECRET_ACCESS_KEY },
    c => { c.services.backend.environment.ELEARNING_MEDIA_PLAYBACK_SIGNING_SECRET = 'wrong' },
    c => { delete c.services.backend.networks.media },
    c => { c.networks.media.name = 'other' },
    c => { c.services.backend.volumes = [] },
    c => { c.services.backend.volumes[0].read_only = false },
  ]) {
    const altered = structuredClone(candidate)
    change(altered)
    assert.notEqual(verify(altered), 0, String(change))
  }
  for (const key of ['AWS_SESSION_TOKEN', 'ELEARNING_MEDIA_S3_ENDPOINT', 'NODE_EXTRA_CA_CERTS']) {
    const withoutKey = structuredClone(live)
    withoutKey.Config.Env = withoutKey.Config.Env.filter(line => !line.startsWith(key + '='))
    assert.notEqual(verify(candidate, withoutKey), 0, key)
  }
  assert.notEqual(verify(candidate, { Config: { Env: ['OTHER=true'] } }), 0)
  for (const key of Object.keys(live.Config.Labels)) {
    const unrelated = structuredClone(live)
    unrelated.Config.Labels[key] = key.endsWith('.working_dir') ? dirname(bin) : 'another-deployment'
    assert.notEqual(verify(candidate, unrelated), 0, key)
  }
  const parent = structuredClone(live)
  parent.Mounts[0].Destination = '/test'
  assert.notEqual(verify(candidate, parent), 0)
  assert.notEqual(verify(candidate, {}), 0)
})
