import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import test from 'node:test';

const execFileAsync = promisify(execFile);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '../..');

async function calculateCacheHitRate(metricsText) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'phase5-cache-hit-rate-'));
  const metricsPath = path.join(dir, 'metrics.prom');

  try {
    await writeFile(metricsPath, metricsText);
    const { stdout } = await execFileAsync('bash', ['scripts/phase5-cache-hit-rate.sh', metricsPath], {
      cwd: repoRoot,
    });
    return JSON.parse(stdout);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

test('uses generic cache counters when they have samples', async () => {
  const result = await calculateCacheHitRate(`
# HELP cache_hits_total Total cache hits
cache_hits_total{impl="memory",key_pattern="foo"} 8
cache_miss_total{impl="memory",key_pattern="foo"} 2
rbac_perm_cache_hits_total 100
rbac_perm_cache_miss_total 1
`);

  assert.equal(result.source, 'generic_cache');
  assert.equal(result.hits, 8);
  assert.equal(result.misses, 2);
  assert.equal(result.total, 10);
  assert.equal(result.hit_rate, 80);
});

test('falls back to RBAC permission cache counters when generic cache is idle', async () => {
  const result = await calculateCacheHitRate(`
# HELP cache_hits_total Total cache hits
# HELP rbac_perm_cache_hits_total Total RBAC permission cache hits
rbac_perm_cache_hits_total 10
rbac_perm_cache_miss_total 1
`);

  assert.equal(result.source, 'rbac_permission_cache');
  assert.equal(result.hits, 10);
  assert.equal(result.misses, 1);
  assert.equal(result.total, 11);
  assert.equal(result.hit_rate, 90.91);
});

test('supports the legacy plural RBAC miss counter when singular misses are absent', async () => {
  const result = await calculateCacheHitRate(`
rbac_perm_cache_hits_total 9
rbac_perm_cache_misses_total 1
`);

  assert.equal(result.source, 'rbac_permission_cache_legacy');
  assert.equal(result.hits, 9);
  assert.equal(result.misses, 1);
  assert.equal(result.total, 10);
  assert.equal(result.hit_rate, 90);
});

test('keeps absent, zero and invalid counters unavailable', async () => {
  const result = await calculateCacheHitRate(`
# HELP cache_hits_total Total cache hits
# HELP rbac_perm_cache_hits_total Total RBAC permission cache hits
http_requests_total{method="GET",status="200"} 5
`);

  assert.equal(result.source, 'none');
  assert.equal(result.hits, 0);
  assert.equal(result.misses, 0);
  assert.equal(result.total, 0);
  assert.equal(result.hit_rate, 0);
  assert.deepEqual(result.counter_evidence, {
    cache_hits_total: 'declared_only',
    rbac_perm_cache_hits_total: 'declared_only',
  });

  const zero = await calculateCacheHitRate([
    ' cache_hits_total{impl="memory"} -0e12 9223372036854775807',
    '\tcache_miss_total +.000E-1 -9223372036854775808\r',
  ].join('\n'));
  assert.deepEqual(zero, {
    source: 'none', hits: 0, misses: 0, total: 0, hit_rate: 0,
    counter_evidence: { cache_hits_total: 'zero', cache_miss_total: 'zero' },
  });

  const validRbac = ['rbac_perm_cache_hits_total 9', 'rbac_perm_cache_miss_total 1'];
  const validHit = 'cache_hits_total{impl="memory"} 8';
  for (const invalid of [
    'cache_miss_total{impl="synthetic"}',
    'cache_miss_total 4invalid',
    'cache_miss_total 0 unavailable',
    'cache_miss_total 0 9223372036854775808',
    'cache_miss_total 0 1700000000000 unexpected',
    'cache_miss_total NaN',
    'cache_miss_total +Inf',
    'cache_miss_total 1e400',
    'cache_miss_total 1e-400',
    'cache_miss_total 9007199254740992',
    'cache_miss_total 1.00000000000000001',
    'cache_miss_total 0.4',
    'cache_miss_total 1\u2028',
    'cache_miss_total -1',
    'cache_miss_total -1e-400',
    'cache_miss_total{impl="synthetic",impl="memory"} 1',
    'cache_miss_total{impl="synthetic} 1',
  ]) {
    const blocked = await calculateCacheHitRate([
      '# TYPE cache_miss_total counter', validHit, invalid, ...validRbac,
    ].join('\n'));
    assert.deepEqual(blocked, {
      source: 'none', hits: 0, misses: 0, total: 0, hit_rate: 0,
      counter_evidence: {
        cache_hits_total: 'other_sample',
        cache_miss_total: 'other_sample',
        rbac_perm_cache_hits_total: 'other_sample',
        rbac_perm_cache_miss_total: 'other_sample',
      },
      counter_input_invalid: true,
    }, invalid);
  }

  const blockedFallback = await calculateCacheHitRate([
    'cache_hits_total\r', ...validRbac,
  ].join('\n'));
  assert.deepEqual(blockedFallback, {
    source: 'none', hits: 0, misses: 0, total: 0, hit_rate: 0,
    counter_evidence: {
      cache_hits_total: 'other_sample',
      rbac_perm_cache_hits_total: 'other_sample',
      rbac_perm_cache_miss_total: 'other_sample',
    },
    counter_input_invalid: true,
  });

  for (const samples of [
    [
      'cache_hits_total{impl="memory",key_pattern="team } A"} 4.0 1000',
      'cache_hits_total{key_pattern="team } A",impl="memory"} 4e0 2000',
      'cache_miss_total 2',
    ],
    ['cache_hits_total{impl="memory"} 2', 'cache_hits_total{impl="memory",key_pattern=""} 2', 'cache_miss_total 1'],
    ['cache_hits_total 2', 'cache_hits_total{__name__="cache_miss_total"} 2', 'cache_miss_total 1'],
  ]) {
    const duplicate = await calculateCacheHitRate(samples.join('\n'));
    assert.deepEqual(duplicate, {
      source: 'none', hits: 0, misses: 0, total: 0, hit_rate: 0,
      counter_evidence: { cache_hits_total: 'other_sample', cache_miss_total: 'other_sample' },
      counter_input_invalid: true,
    });
  }

  for (const samples of [
    ['cache_hits_total 9007199254740991', 'cache_miss_total 1'],
    ['cache_hits_total{series="a"} 9007199254740991', 'cache_hits_total{series="b"} 1'],
  ]) {
    const overflow = await calculateCacheHitRate([...samples, ...validRbac].join('\n'));
    assert.equal(overflow.source, 'none');
    assert.equal(overflow.total, 0);
    assert.equal(overflow.counter_input_invalid, true);
  }
});

test('counts complete sample lines when a cache key pattern contains spaces', async () => {
  const result = await calculateCacheHitRate([
    'cache_hits_total{impl="memory",key_pattern="team } A"} 4 1700000000000',
    'cache_miss_total{impl="memory",key_pattern="team } A"} 1 1700000000000',
  ].join('\n'));
  const expected = { source: 'generic_cache', hits: 4, misses: 1, total: 5, hit_rate: 80 };
  assert.deepEqual(result, expected);

  const integral = await calculateCacheHitRate([
    'cache_hits_total{key_pattern="team \\"A\\" } B,region=west"} 2.0',
    '  cache_hits_total{key_pattern="team \\"A\\" } B",region="west"} 20e-1',
    '\tcache_miss_total{key_pattern="team \\\\ D"} +1.0e0 1700000000000\r',
  ].join('\n'));
  assert.deepEqual(integral, expected);
});

test('parseCacheProducer reads one synthetic phase5 cache family', async () => {
  const { parseCacheProducer } = await import('../phase5-cache-producer.mjs');
  const instance = '0123456789abcdef01234567';
  const build = '0123456789abcdef';
  const names = ['memory_read', 'redis_read', 'null_bypass', 'read_error', 'redis_unavailable', 'rbac_bypass'];
  const uptime = (extra = '') =>
    `metasheet_phase5_cache_uptime_seconds{instance="${instance}",build="${build}",plugin_initial="memory"${extra}} 42`;
  const events = () => names.map((event, index) =>
    `metasheet_phase5_cache_events_total{event="${event}"} ${index === 0 ? 2 : 0}`).join('\n');
  const family = `${uptime()}\n${events()}`;
  assert.deepEqual(parseCacheProducer(`# comment\n${family}\nunrelated_metric_total 1\n`), {
    instance,
    build,
    plugin_initial: 'memory',
    uptime_seconds: 42,
    events: {
      memory_read: 2,
      redis_read: 0,
      null_bypass: 0,
      read_error: 0,
      redis_unavailable: 0,
      rbac_bypass: 0,
    },
  });
  const mixed = uptime().replace(instance, '0123456789abcdef89abcdef');
  // absent, malformed, mixed identities, duplicate series, partial, sensitive extra label, unrelated only
  for (const sample of [
    '',
    family.replace(instance, '0123456789ABCDEF01234567'),
    family.replace(build + '"', 'bad-build"'),
    family.replace('plugin_initial="memory"', 'plugin_initial="other"'),
    family.replace('} 2', '} -1'),
    family.replace('} 2', '} 9007199254740992'),
    family.replace('} 2', '} NaN'),
    family.replace('memory_read', 'other'),
    family.replace('memory_read"', 'memory_read",event="memory_read"'),
    family.replace('memory_read"', 'memory_read",scope="synthetic"'),
    `${uptime()}\n${mixed}\n${events()}`,
    `${family}\nmetasheet_phase5_cache_events_total{event="memory_read"} 9`,
    `${uptime()}\n${events().split('\n').slice(0, 5).join('\n')}`,
    `${uptime(',scope="extra"')}\n${events()}`,
    'unrelated_metric_total 1\n',
  ]) assert.equal(parseCacheProducer(sample), null);
});

test('emits valid null JSON through a symlinked checkout for an older backend', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'phase5-producer-'));
  try {
    await symlink(path.join(repoRoot, 'scripts'), path.join(dir, 'scripts'), 'dir');
    await writeFile(path.join(dir, 'metrics.prom'), 'process_resident_memory_bytes 123\n');
    const { stdout } = await execFileAsync(process.execPath, [
      path.join(dir, 'scripts/phase5-cache-producer.mjs'), path.join(dir, 'metrics.prom'),
    ]);
    assert.equal(stdout.trim(), 'null');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
