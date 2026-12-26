import { createHash } from 'node:crypto'
import express from 'express'
import { register } from 'prom-client'
import { afterEach, expect, it, vi } from 'vitest'

vi.mock('../../src/db/pg', () => ({ pool: null, query: vi.fn() }))
const redisGet = vi.hoisted(() => vi.fn())
vi.mock('ioredis', () => ({
  default: class {
    connect() { return Promise.resolve() }
    on() { return this }
    get = redisGet
  },
}))

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
  // cache-init also registers internal counters on prom-client's default registry.
  for (const { name } of register.getMetricsAsArray()) {
    if (name.startsWith('cache_internal_')) register.removeSingleMetric(name)
  }
  vi.resetModules()
})

async function boot(type: string, commit?: string) {
  vi.stubEnv('CACHE_TYPE', type)
  vi.stubEnv('METASHEET_BUILD_COMMIT', commit)
  vi.stubEnv('METASHEET_BUILD_IMAGE_TAG', 'synthetic')
  vi.stubEnv('REDIS_ARTIFICIAL_DELAY_MS', '0')
  const { cache } = await import('../../src/cache-init')
  const { registry, installMetrics } = await import('../../src/metrics/metrics')
  installMetrics(express())
  return { cache, registry }
}

function identity(text: string, build: string, initial: string) {
  const rows = text.split('\n').filter(line => line.startsWith('metasheet_phase5_cache_uptime_seconds'))
  expect.soft(rows).toHaveLength(1)
  if (rows.length !== 1) return
  const match = rows[0].match(/^metasheet_phase5_cache_uptime_seconds\{instance="([a-f0-9]{24})",build="([^"]+)",plugin_initial="([^"]+)"\} (\d+)$/)
  expect(match?.slice(2, 4)).toEqual([build, initial])
  expect(Number(match?.[4])).toBeLessThanOrEqual(Math.floor(process.uptime()))
  return match?.[1]
}

const zero = { memory_read: 0, redis_read: 0, null_bypass: 0, rbac_bypass: 0, read_error: 0, redis_unavailable: 0 }
function events(text: string, counts: Partial<typeof zero>) {
  const rows = text.split('\n').filter(line => line.startsWith('metasheet_phase5_cache_events_total'))
  expect.soft(rows.sort()).toEqual(Object.entries({ ...zero, ...counts })
    .map(([event, n]) => `metasheet_phase5_cache_events_total{event="${event}"} ${n}`).sort())
}

it('keeps one build and instance through a plugin switch and preserves the SLO counters', async () => {
  const commit = 'AB01234567'.repeat(4)
  const build = createHash('sha256').update(commit.toLowerCase()).digest('hex').slice(0, 16)
  const { Logger } = await import('../../src/core/logger')
  const started = vi.spyOn(Logger.prototype, 'logWithoutRequestContext').mockImplementation(() => {})
  const { cache, registry } = await boot('memory', commit)
  const before = await registry.metrics()
  const instance = identity(before, build, 'memory')
  expect(started.mock.calls).toEqual([['info', 'PHASE5_CACHE_PRODUCER_STARTED', { instance, build }]])
  events(before, {})
  expect(await cache.get('probe:key')).toEqual({ ok: true, value: null })
  await cache.set('probe:key', 42)
  expect(await cache.get('probe:key')).toEqual({ ok: true, value: 42 })
  expect(cache.switchTo('null')).toBe(true)
  expect(await cache.get('probe:key')).toEqual({ ok: true, value: null })
  const after = await registry.metrics()
  expect(identity(after, build, 'memory')).toBe(instance)
  events(after, { memory_read: 2, null_bypass: 1 })
  expect(after.match(/^cache_(?:hits|miss)_total.*$/gm)?.sort()).toEqual([
    'cache_hits_total{impl="memory",key_pattern="probe"} 1',
    'cache_miss_total{impl="memory",key_pattern="probe"} 1',
  ])
})

it('separates disconnected Redis, an ordinary miss and a rejected get without changing fallback', async () => {
  const { registry } = await boot('redis', 'g'.repeat(40))
  const { RedisCache } = await import('../../src/cache/implementations/redis-cache')
  identity(await registry.metrics(), 'unknown', 'memory')
  const miss = { ok: true, value: null }
  expect(await new RedisCache().get('probe:key')).toEqual(miss)
  events(await registry.metrics(), { redis_read: 1, redis_unavailable: 1 })
  const redis = new RedisCache('synthetic')
  await Promise.resolve()
  redisGet.mockResolvedValueOnce(null).mockRejectedValueOnce(new Error('synthetic'))
  expect(await redis.get('probe:key')).toEqual(miss)
  events(await registry.metrics(), { redis_read: 2, redis_unavailable: 1 })
  expect(await redis.get('probe:key')).toEqual(miss)
  expect(redisGet).toHaveBeenCalledTimes(2)
  const after = await registry.metrics()
  events(after, { redis_read: 3, redis_unavailable: 1, read_error: 1 })
  expect(after.match(/^cache_(?:hits|miss)_total.*$/gm)).toEqual(['cache_miss_total{impl="redis",key_pattern="probe"} 3'])
})

it('only records a bypass for an injected RBAC query and a singular miss without a pool', async () => {
  const { registry } = await boot('null')
  const { listUserPermissions } = await import('../../src/rbac/service')
  identity(await registry.metrics(), 'unknown', 'null')
  expect(await listUserPermissions('synthetic')).toEqual([])
  const noPool = await registry.metrics()
  events(noPool, {})
  expect(noPool.match(/^rbac_perm_cache_miss_total.*$/gm)).toEqual(['rbac_perm_cache_miss_total 1'])
  const query = vi.fn(async () => ({ rows: [] }))
  expect(await listUserPermissions('synthetic', query)).toEqual([])
  expect(query).toHaveBeenCalled()
  const after = await registry.metrics()
  events(after, { rbac_bypass: 1 })
  expect(after.match(/^rbac_perm_cache_.*$/gm)?.sort()).toEqual([
    'rbac_perm_cache_hits_total 0', 'rbac_perm_cache_miss_total 1', 'rbac_perm_cache_misses_total 0',
  ])
})

it('reads provenance once at HTTP setup and tolerates a failed lookup', async () => {
  const config = await import('../../src/config/build-info')
  const lookup = vi.spyOn(config, 'getBuildInfo').mockImplementation(() => { throw new Error('unavailable') })
  const { registry, installMetrics } = await import('../../src/metrics/metrics')
  expect(lookup).not.toHaveBeenCalled()
  installMetrics(express())
  const instance = identity(await registry.metrics(), 'unknown', 'unknown')
  installMetrics(express())
  expect(identity(await registry.metrics(), 'unknown', 'unknown')).toBe(instance)
  expect(lookup).toHaveBeenCalledTimes(1)
})
