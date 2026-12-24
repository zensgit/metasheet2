import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const STAGING_COMPOSE = join(HERE, '..', '..', 'docker-compose.app.staging.yml')
const NEW_TAG = 'b'.repeat(40)
const ASSISTANT_SENTINEL = 'synthetic-private-assistant'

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

function mediaFixture(t) {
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
  'network inspect synthetic_qian495') printf '%s' "$TEST_QIAN_NET";;
  'inspect synthetic-qian495-1') printf '%s' "$TEST_QIAN_PEER";;
  *) exit 9;;
esac
`, { mode: 0o700 })
  const helper = join(HERE, 'staging-learning-compose.py')
  const sidecar = {}
  function run(mode, current = live, input, internal = true, web = liveWeb) {
    const r = spawnSync('python3', [helper, mode, ...(mode === 'preserve' ? [file] : [])], {
      cwd: home, input, encoding: 'utf8', env: {
        ...process.env, HOME: home, PATH: home + ':' + process.env.PATH,
        TEST_LIVE: JSON.stringify([current]), TEST_WEB: JSON.stringify([web]),
        TEST_NET: JSON.stringify([{ Internal: internal, Name: network }]),
        TEST_QIAN_NET: JSON.stringify([sidecar.network]), TEST_QIAN_PEER: JSON.stringify([sidecar.peer]),
      },
    })
    assert.equal(r.stdout, '')
    assert.ok(!r.stderr.includes(secret))
    assert.ok(!r.stderr.includes(ASSISTANT_SENTINEL))
    run.stderr = r.stderr
    return r.status
  }
  function render() {
    const rendered = spawnSync('docker', [
      'compose', '--project-directory', home, '-p', 'synthetic', '-f', STAGING_COMPOSE, '-f', file, 'config', '--format', 'json',
    ], { encoding: 'utf8', env: { ...process.env, APP_ENV_FILE: baseEnv, IMAGE_TAG: NEW_TAG } })
    assert.equal(rendered.status, 0, 'Compose must render the generated overlay')
    return rendered.stdout
  }
  return { home, live, liveWeb, file, media, secret, entries, settings, target, run, render, sidecar }
}

test('staging learning retains private media in deploy and soak fixtures rendered by Compose', t => {
  const { live, liveWeb, file, media, secret, entries, settings, target, run, render } = mediaFixture(t)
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
    const rendered = render()
    assert.equal(run('verify', live, rendered), 0)
    const foreignWeb = structuredClone(liveWeb)
    foreignWeb.Config.Labels['com.docker.compose.project.config_files'] = 'different-release'
    assert.equal(run('verify-deploy', live, rendered), 0)
    assert.notEqual(run('verify-deploy', live, rendered, true, foreignWeb), 0)
    assert.equal(run('verify', live, rendered, true, foreignWeb), 0)
    const model = JSON.parse(rendered)
    const { backend, web, postgres, redis } = model.services
    assert.equal(backend.environment[flag], 'true')
    assert.equal(backend.environment.DINGTALK_AUTH_ENABLED, 'true')
    assert.equal(backend.environment.METASHEET_BUILD_COMMIT, NEW_TAG)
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
    assert.notEqual(run('verify', extra, rendered), 0)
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

function assistantFixture(t) {
  const fixture = mediaFixture(t)
  const { home, live, liveWeb, sidecar, file } = fixture
  const oldTag = 'abcdef123' + 'a'.repeat(31)
  const image = (service, sha) => 'ghcr.io/zensgit/metasheet2-' + service + ':' + sha
  const pin = join(home, '.metasheet2', 'window-runner', 'qian-p42-' + oldTag.slice(0, 9), 'qian.override.json')
  const assistantEnv = join(home, '.metasheet2', 'staging-assistant', 'backend.env')
  const link = join(home, '.qian495')
  const forward = join(home, '.local', 'share', 'metasheet-qian-staging', 'qian495-abcdef123', 'forward.cjs')
  for (const dir of [dirname(pin), dirname(assistantEnv), dirname(forward), link]) {
    mkdirSync(dir, { recursive: true, mode: 0o700 })
  }
  writeFileSync(forward, '', { mode: 0o600 })
  const assistant = {
    BUSINESS_ASSISTANT_ENABLED: 'true', INTEGRATION_CORE_STOCK_PREPARATION_TABLE_ACTIONS_JSON: '[]',
    MULTITABLE_AI_BASE_URL: 'http://forward.example:8400', MULTITABLE_AI_CONFIRM_LIVE_REQUESTS: 'false',
    MULTITABLE_AI_ENABLED: 'true', MULTITABLE_AI_MAX_OUTPUT_TOKENS: '1000',
    MULTITABLE_AI_MODEL: ASSISTANT_SENTINEL, MULTITABLE_AI_PROVIDER: 'synthetic',
    MULTITABLE_AI_REQUEST_TIMEOUT_MS: '30000', MULTITABLE_STOCK_PREP_PROJECT_SHEETS_ENABLED: 'true',
    STOCK_PREP_BOARD_ASSISTANT_ENABLED: 'true',
  }
  const build = {
    METASHEET_BUILD_COMMIT: oldTag, METASHEET_BUILD_IMAGE_TAG: oldTag, METASHEET_BUILD_CREATED: '2026-12-01T00:00:00Z',
  }
  const envLines = obj => Object.entries(obj).map(([k, v]) => k + '=' + v)
  writeFileSync(assistantEnv, envLines(assistant).join('\n') + '\n', { mode: 0o600 })
  live.Id = 'backendid'
  live.Config.Env.push(...envLines(build), ...envLines(assistant))
  live.NetworkSettings.Networks.synthetic_qian495 = {}
  const filesLabel = 'com.docker.compose.project.config_files'
  for (const [service, container] of [['backend', live], ['web', liveWeb]]) {
    container.Config.Labels[filesLabel] += ',' + pin
    container.Config.Image = image(service, oldTag)
  }
  const overlay = { services: {
    backend: { image: live.Config.Image, environment: build },
    web: { image: liveWeb.Config.Image },
  } }
  writeFileSync(pin, JSON.stringify(overlay))
  chmodSync(pin, 0o644)
  sidecar.network = {
    Name: 'synthetic_qian495', Internal: true, Driver: 'bridge',
    Labels: { 'com.docker.compose.project': 'synthetic', 'com.docker.compose.network': 'qian495' },
    Containers: { backendid: { Name: 'metasheet-staging-backend' }, peerid: { Name: 'synthetic-qian495-1' } },
  }
  sidecar.peer = {
    Id: 'peerid', Name: '/synthetic-qian495-1', State: { Running: true },
    Config: {
      Image: 'example/image:' + 'd'.repeat(40), User: process.getuid() + ':' + process.getgid(),
      Entrypoint: ['node', '/forward.cjs'], Cmd: [],
      Labels: { 'com.docker.compose.project': 'synthetic', 'com.docker.compose.service': 'qian495' },
    },
    HostConfig: { ReadonlyRootfs: true, CapDrop: ['ALL'], RestartPolicy: { Name: 'unless-stopped' } },
    NetworkSettings: { Networks: { synthetic_qian495: { Aliases: ['synthetic-qian495-1', 'qian495', 'forward.example'] } } },
    Mounts: [
      { Type: 'bind', Source: link, Destination: '/link', RW: false },
      { Type: 'bind', Source: forward, Destination: '/forward.cjs', RW: false },
    ],
  }
  const candidate = `services:
  backend:
    image: ${image('backend', NEW_TAG)}
    environment:
      TASKS_ENABLED: "true"
  web:
    image: ${image('web', NEW_TAG)}
`
  writeFileSync(file, candidate)
  return { ...fixture, assistant, assistantEnv, candidate, oldTag, image, pin, overlay, filesLabel }
}

test('P42 preserves learning and the private assistant while deploying the requested images', t => {
  const { home, live, liveWeb, file, run, render, secret, assistant, candidate, oldTag, image, filesLabel, pin } = assistantFixture(t)
  assert.equal(run('preserve'), 0)
  const text = readFileSync(file, 'utf8')
  for (const token of [secret, assistant.MULTITABLE_AI_MODEL, oldTag, 'qian.override.json']) {
    assert.ok(!text.includes(token))
  }
  const rendered = render()
  assert.equal(run('verify-deploy', live, rendered), 0)
  assert.equal(run('verify', live, rendered), 0)
  const model = JSON.parse(rendered)
  const { backend, web, postgres, redis, qian495 } = model.services
  assert.equal(backend.image, image('backend', NEW_TAG))
  assert.equal(web.image, image('web', NEW_TAG))
  assert.equal(backend.environment.METASHEET_BUILD_COMMIT, NEW_TAG)
  assert.equal(backend.environment.METASHEET_BUILD_IMAGE_TAG, NEW_TAG)
  assert.equal(backend.environment.TASKS_ENABLED, 'true')
  assert.equal(backend.environment.ELEARNING_MEDIA_ENABLED, 'true')
  for (const [key, value] of Object.entries(assistant)) assert.equal(backend.environment[key], value)
  assert.deepEqual(Object.keys(backend.networks).sort(), ['course-media', 'default', 'qian495'])
  assert.equal(model.networks.qian495.internal, true)
  assert.deepEqual(Object.keys(qian495.networks), ['qian495'])
  assert.equal(qian495.read_only, true)
  // Compose 2.38 and 5 serialize the same non-creating bind differently.
  for (const bind of [{}, { create_host_path: false }]) {
    const compatible = structuredClone(model)
    for (const mount of compatible.services.qian495.volumes) mount.bind = bind
    assert.equal(run('verify-deploy', live, JSON.stringify(compatible)), 0)
  }
  for (const service of [web, redis, postgres, qian495]) {
    assert.ok(!JSON.stringify(service).includes(assistant.MULTITABLE_AI_MODEL))
    assert.ok(!JSON.stringify(service).includes(secret))
  }
  // A backend-only soak leaves the web container bound to the original P42 pin.
  live.Config.Labels[filesLabel] = runnerLabels(home)[filesLabel]
  writeFileSync(file, candidate)
  assert.equal(run('preserve'), 0)
  const afterSoak = render()
  assert.equal(run('verify-deploy', live, afterSoak), 0)
  const staleWeb = structuredClone(liveWeb)
  staleWeb.Config.Image = image('web', 'e'.repeat(40))
  assert.notEqual(run('verify-deploy', live, afterSoak, true, staleWeb), 0)
  assert.equal(run('verify', live, afterSoak, true, staleWeb), 0)
  // The runner owns two files for both containers after the first full deploy.
  liveWeb.Config.Labels[filesLabel] = runnerLabels(home)[filesLabel]
  rmSync(pin)
  writeFileSync(file, candidate)
  assert.equal(run('preserve'), 0)
  assert.equal(run('verify-deploy', live, render()), 0)
  for (const alter of [
    c => { c.networks.qian495.internal = false },
    c => { c.services.web.networks.qian495 = {} },
    c => { c.services.postgres.environment.MULTITABLE_AI_MODEL = assistant.MULTITABLE_AI_MODEL },
    c => { c.services.backend.environment.MULTITABLE_AI_BASE_URL = 'http://unrelated.invalid' },
    c => { delete c.services.backend.networks.qian495 },
    c => { delete c.services.qian495 },
    c => { c.services.qian495.read_only = false },
    c => { delete c.services.qian495.volumes[0].bind },
    c => { c.services.qian495.volumes[0].bind = { create_host_path: true } },
    c => { c.services.qian495.volumes[0].bind = { create_host_path: 0 } },
    c => { c.services.qian495.volumes[0].bind = { create_host_path: false, propagation: 'shared' } },
    c => { c.services.qian495.volumes[0].read_only = false },
    c => { c.services.qian495.volumes[0].source = join(home, 'unrelated') },
    c => { c.services.web.volumes.push(c.services.qian495.volumes[0]) },
    c => { c.services.backend.volumes.push({ type: 'bind', source: join(home, '.metasheet2'), target: '/unexpected' }) },
  ]) {
    const changed = structuredClone(model)
    alter(changed)
    assert.notEqual(run('verify-deploy', live, JSON.stringify(changed)), 0, String(alter))
  }
})

test('P42 accepts a web that was updated alone, each service with its own checked pin', t => {
  const { live, liveWeb, pin, overlay, run, render, filesLabel, image, oldTag } = assistantFixture(t)
  const webTag = 'fedcba987' + 'b'.repeat(31)
  const webPin = pin.replace(oldTag.slice(0, 9), webTag.slice(0, 9))
  mkdirSync(dirname(webPin), { recursive: true, mode: 0o700 })
  liveWeb.Config.Image = image('web', webTag)
  liveWeb.Config.Labels[filesLabel] = liveWeb.Config.Labels[filesLabel].replace(pin, webPin)
  const write = change => {
    const own = structuredClone(overlay)
    own.services.web.image = liveWeb.Config.Image
    change(own.services.backend)
    writeFileSync(webPin, JSON.stringify(own), { mode: 0o600 })
  }
  const revision = tag => backend => {
    backend.image = image('backend', tag)
    backend.environment.METASHEET_BUILD_COMMIT = backend.environment.METASHEET_BUILD_IMAGE_TAG = tag
  }
  write(() => {})
  assert.equal(run('preserve'), 0)
  const rendered = render()
  // The pin names the backend that kept running, or the web's own revision for both.
  assert.equal(run('verify-deploy', live, rendered), 0)
  write(revision(webTag))
  assert.equal(run('verify-deploy', live, rendered), 0)
  // Neither a third revision, nor a mix of image and build, nor the backend's pin for this web.
  write(revision('c'.repeat(40)))
  assert.notEqual(run('verify-deploy', live, rendered), 0)
  write(backend => { backend.environment.METASHEET_BUILD_COMMIT = webTag })
  assert.notEqual(run('verify-deploy', live, rendered), 0)
  write(() => {})
  const borrowed = structuredClone(liveWeb)
  borrowed.Config.Labels[filesLabel] = borrowed.Config.Labels[filesLabel].replace(webPin, pin)
  assert.notEqual(run('verify-deploy', live, rendered, true, borrowed), 0)
  assert.match(run.stderr, /^Staging learning configuration could not be preserved \(check main:\d+ > verify:\d+ > verify_owner:\d+ > verify_pin:\d+\)\n$/)
  // A web from another repository is not ours, even with a consistent pin of its own.
  const ours = liveWeb.Config.Image
  for (const foreign of ['example.invalid/other-web', 'ghcr.io/zensgit/metasheet2-other']) {
    liveWeb.Config.Image = foreign + ':' + webTag
    write(() => {})
    assert.notEqual(run('verify-deploy', live, rendered), 0, foreign)
    // Nor after a backend-only soak, which leaves the backend without an overlay.
    const soaked = structuredClone(live)
    soaked.Config.Labels[filesLabel] = soaked.Config.Labels[filesLabel].replace(',' + pin, '')
    assert.notEqual(run('verify-deploy', soaked, rendered), 0, foreign)
    liveWeb.Config.Image = ours
    write(() => {})
    assert.equal(run('verify-deploy', soaked, rendered), 0)
  }
  liveWeb.Config.Image = ours
  write(() => {})
  assert.equal(run('verify-deploy', live, rendered), 0)
  // No input at all still says where.
  assert.notEqual(run('verify-deploy', live, ''), 0)
  assert.match(run.stderr, /\(check main:\d+\)/)
  // The backend itself keeps the strict rule.
  const split = structuredClone(live)
  split.Config.Labels[filesLabel] = split.Config.Labels[filesLabel].replace(pin, webPin)
  assert.notEqual(run('verify-deploy', split, rendered), 0)
})

test('P42 rejects foreign ownership, modified pins and unexpected assistant inputs', t => {
  const { live, liveWeb, pin, overlay, run, render, filesLabel, sidecar, assistantEnv, file, candidate } = assistantFixture(t)
  assert.equal(run('preserve'), 0)
  const rendered = render()
  assert.equal(run('verify-deploy', live, rendered), 0)
  for (const mutate of [
    obj => { obj.services.backend.environment.TASKS_ENABLED = 'true' },
    obj => { obj.services.web.volumes = ['/unexpected'] },
    obj => { obj.services.backend.environment.METASHEET_BUILD_COMMIT = 'c'.repeat(40) },
    obj => { obj.services.web.image = 'example.invalid/other:latest' },
    obj => { obj.services.foreign = {} },
    obj => { obj.networks = {} },
  ]) {
    const altered = structuredClone(overlay)
    mutate(altered)
    writeFileSync(pin, JSON.stringify(altered))
    assert.notEqual(run('verify-deploy', live, rendered), 0, String(mutate))
  }
  writeFileSync(pin, '{"services":{},' + JSON.stringify(overlay).slice(1))
  assert.notEqual(run('verify-deploy', live, rendered), 0)
  writeFileSync(pin, JSON.stringify(overlay))
  for (const mutate of [
    c => { c.Config.Labels[filesLabel] += ',unexpected.yml' },
    c => { c.Config.Labels[filesLabel] = c.Config.Labels[filesLabel].replace('qian-p42-', 'foreign-') },
    c => { c.Config.Labels['com.docker.compose.project'] = 'foreign' },
    c => { c.Config.Image = 'example.invalid/other:latest' },
  ]) {
    const backend = structuredClone(live)
    mutate(backend)
    assert.notEqual(run('verify-deploy', backend, rendered), 0, String(mutate))
    const web = structuredClone(liveWeb)
    mutate(web)
    assert.notEqual(run('verify-deploy', live, rendered, true, web), 0, String(mutate))
  }
  const original = structuredClone(sidecar)
  for (const mutate of [
    c => { c.network.Internal = false },
    c => { c.network.Containers.extra = { Name: 'unrelated' } },
    c => { c.peer.Config.Labels['com.docker.compose.project'] = 'other' },
    c => { c.peer.Mounts[0].RW = true },
    c => { c.peer.NetworkSettings.Networks.other = {} },
  ]) {
    Object.assign(sidecar, structuredClone(original))
    mutate(sidecar)
    writeFileSync(file, candidate)
    assert.notEqual(run('preserve'), 0, String(mutate))
  }
  Object.assign(sidecar, original)
  chmodSync(assistantEnv, 0o644)
  assert.notEqual(run('preserve'), 0)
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
