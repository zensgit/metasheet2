import { strict as assert } from 'node:assert'
import { spawnSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

const compose = fileURLToPath(new URL('../../docker-compose.app.offline.yml', import.meta.url))
const synthetic = {
  IMAGE_TAG: 'a'.repeat(40),
  WEB_PORT: '18371',
  POSTGRES_PASSWORD: randomBytes(32).toString('hex'),
  JWT_SECRET: randomBytes(32).toString('hex'),
  ENCRYPTION_KEY: randomBytes(32).toString('hex'),
  ENCRYPTION_SALT: randomBytes(32).toString('hex'),
}

// Config only. Neither inherit the operator's secrets nor echo rendered config on failure.
function render(project, overrides = {}, missing) {
  const env = { PATH: process.env.PATH, ...synthetic, ...overrides }
  if (missing) delete env[missing]
  const result = spawnSync('docker', [
    'compose', '--env-file', '/dev/null', '-p', project, '-f', compose, 'config', '--format', 'json',
  ], { env, encoding: 'utf8' })
  assert.ifError(result.error)
  if (missing) {
    assert.ok(result.status !== 0 && result.stderr.includes(missing), `must require ${missing}`)
    return
  }
  assert.equal(result.status, 0, 'docker compose config must succeed')
  return JSON.parse(result.stdout)
}

test('only the six instance inputs are interpolated, all required', () => {
  const yaml = readFileSync(compose, 'utf8')
  const keys = new Set([...yaml.matchAll(/\$\{(\w+):\?/g)].map(match => match[1]))
  assert.deepEqual(keys, new Set(Object.keys(synthetic)))
  assert.doesNotMatch(yaml, /^\s*(env_file|build|container_name|include|extends):/m)
  for (const key of keys) render('offline-a', {}, key)
})

test('four preloaded images, healthy dependencies, only Web published on loopback', () => {
  const { services } = render('offline-a')
  const images = Object.fromEntries(Object.entries(services).map(([key, s]) => [key, s.image]))
  assert.deepEqual(images, {
    postgres: 'postgres:15-alpine',
    redis: 'redis:7-alpine',
    backend: `ghcr.io/zensgit/metasheet2-backend:${synthetic.IMAGE_TAG}`,
    web: `ghcr.io/zensgit/metasheet2-web:${synthetic.IMAGE_TAG}`,
  })
  for (const [name, service] of Object.entries(services)) {
    assert.equal(service.pull_policy, 'never')
    assert.equal(service.network_mode, undefined)
    if (name !== 'web') assert.equal(service.ports, undefined)
  }
  for (const name of ['postgres', 'redis']) {
    assert.ok(services[name].healthcheck.test.length)
    assert.equal(services.backend.depends_on[name].condition, 'service_healthy')
  }
  assert.ok(services.web.depends_on.backend)
  assert.equal(services.web.volumes, undefined)
  assert.equal(services.web.ports.length, 1)
  const [port] = services.web.ports
  assert.equal(port.host_ip, '127.0.0.1')
  assert.equal(port.target, 80)
  assert.equal(port.published, synthetic.WEB_PORT)
})

test('only intended runtime inputs reach each service, external switches are not inherited', () => {
  const { postgres, redis, backend, web } = render('offline-a', {
    AUTH_SELF_REGISTRATION_ENABLED: 'true', ENABLE_PLM: '1', PRODUCT_MODE: 'attendance',
  }).services
  assert.equal(web.environment, undefined)
  assert.equal(redis.environment, undefined)
  const pg = postgres.environment
  assert.deepEqual(Object.keys(pg).sort(), ['POSTGRES_DB', 'POSTGRES_PASSWORD', 'POSTGRES_USER'])
  assert.equal(pg.POSTGRES_USER, 'metasheet')
  assert.equal(pg.POSTGRES_DB, 'metasheet')
  assert.ok(pg.POSTGRES_PASSWORD === synthetic.POSTGRES_PASSWORD)
  const { DATABASE_URL, JWT_SECRET, ENCRYPTION_KEY, ENCRYPTION_SALT, ...publicEnv } = backend.environment
  assert.ok(DATABASE_URL === `postgresql://metasheet:${pg.POSTGRES_PASSWORD}@postgres:5432/metasheet?sslmode=disable`)
  assert.ok(JWT_SECRET === synthetic.JWT_SECRET && ENCRYPTION_KEY === synthetic.ENCRYPTION_KEY && ENCRYPTION_SALT === synthetic.ENCRYPTION_SALT)
  assert.deepEqual(publicEnv, {
    NODE_ENV: 'production', PRODUCT_MODE: 'platform', DEPLOYMENT_MODEL: 'onprem',
    HOST: '0.0.0.0', PORT: '8900', DB_SSL: 'false',
    PUBLIC_APP_URL: `http://127.0.0.1:${synthetic.WEB_PORT}`,
    CORS_ORIGIN: `http://127.0.0.1:${synthetic.WEB_PORT}`,
    REDIS_HOST: 'redis', REDIS_PORT: '6379', REDIS_URL: 'redis://redis:6379',
    AUTH_SELF_REGISTRATION_ENABLED: 'false', AUTH_TRUSTED_PROXY_COUNT: '1',
    ATTENDANCE_IMPORT_REQUIRE_TOKEN: '1', ATTENDANCE_IMPORT_UPLOAD_DIR: '/app/uploads/attendance-import',
    ATTACHMENT_PATH: '/app/data/attachments',
    STORAGE_PATH: '/app/uploads',
  })
})

test('separate projects keep all data volumes and networks independent', () => {
  const first = render('offline-a')
  const second = render('offline-b', { WEB_PORT: '18372' })
  assert.equal(second.services.web.ports[0].published, '18372')
  assert.notEqual(first.networks.default.name, second.networks.default.name)
  const mounts = {
    postgres: ['/var/lib/postgresql/data'],
    redis: ['/data'],
    backend: ['/app/data/attachments', '/app/uploads'],
  }
  const used = new Set()
  for (const [service, targets] of Object.entries(mounts)) {
    const volumes = first.services[service].volumes
    assert.deepEqual(volumes.map(v => v.target).sort(), targets)
    for (const { type, source, read_only } of volumes) {
      assert.equal(type, 'volume')
      assert.ok(!read_only && !used.has(source))
      used.add(source)
      assert.ok(!first.volumes[source].external)
      assert.notEqual(first.volumes[source].name, second.volumes[source].name)
    }
  }
})
