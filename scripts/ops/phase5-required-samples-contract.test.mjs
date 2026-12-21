import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '../..');

function execFileResult(file, args, options) {
  return new Promise((resolve) => {
    execFile(file, args, options, (error, stdout, stderr) => {
      resolve({
        code: error ? (typeof error.code === 'number' ? error.code : 1) : 0,
        stdout,
        stderr,
      });
    });
  });
}

async function listen(server) {
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });

  const address = server.address();
  assert(address && typeof address === 'object');
  return `http://127.0.0.1:${address.port}/metrics/prom`;
}

async function close(server) {
  await new Promise((resolve, reject) => {
    server.close((error) => {
      if (error) {
        reject(error);
      } else {
        resolve();
      }
    });
  });
}

async function runPhase5Validation(metricsText, latencyText = metricsText) {
  let requests = 0;
  const dir = await mkdtemp(path.join(os.tmpdir(), 'phase5-required-samples-'));
  const outputPath = path.join(dir, 'phase5.json');
  const server = createServer((req, res) => {
    if (req.url !== '/metrics/prom') {
      res.writeHead(404);
      res.end('not found');
      return;
    }

    res.writeHead(200, { 'content-type': 'text/plain; version=0.0.4' });
    res.end(++requests === 1 ? metricsText : latencyText);
  });

  try {
    const metricsUrl = await listen(server);
    const result = await execFileResult(
      'bash',
      ['scripts/phase5-full-validate.sh', metricsUrl, outputPath],
      {
        cwd: repoRoot,
        env: { ...process.env, METRICS_AUTH_HEADER: '', EXTRA_CURL_HEADER: '' },
        maxBuffer: 1024 * 1024 * 10,
        timeout: 60_000,
      },
    );
    const json = JSON.parse(await readFile(outputPath, 'utf8'));
    return { ...result, json, requests };
  } finally {
    await close(server);
    await rm(dir, { recursive: true, force: true });
  }
}

const passingCounters = `
rbac_perm_cache_hits_total 10
rbac_perm_cache_miss_total 1
http_requests_total{method="GET",status="200"} 100
process_resident_memory_bytes 104857600
`;

const passingLatencySamples = `
metasheet_plugin_reload_duration_seconds_bucket{plugin_name="example-plugin",le="1"} 10
metasheet_plugin_reload_duration_seconds_sum{plugin_name="example-plugin"} 5
metasheet_plugin_reload_duration_seconds_count{plugin_name="example-plugin"} 10

metasheet_snapshot_operation_duration_seconds_bucket{operation="restore",le="1"} 10
metasheet_snapshot_operation_duration_seconds_sum{operation="restore"} 5
metasheet_snapshot_operation_duration_seconds_count{operation="restore"} 10

metasheet_snapshot_operation_duration_seconds_bucket{operation="create",le="1"} 10
metasheet_snapshot_operation_duration_seconds_sum{operation="create"} 5
metasheet_snapshot_operation_duration_seconds_count{operation="create"} 10
`;

test('marks overall status fail when required latency samples are missing', async () => {
  const result = await runPhase5Validation(passingCounters);

  assert.equal(result.code, 1);
  assert.equal(result.json.summary.overall_status, 'fail');
  assert.equal(result.json.summary.failed, 0);
  assert.equal(result.json.summary.na, 6);
  assert.equal(result.json.summary.passed, 5);
  assert.equal(result.json.assertions.filter((assertion) => assertion.status === 'na').length, 6);
});

test('keeps overall status pass when required latency samples satisfy thresholds', async () => {
  const result = await runPhase5Validation(`${passingCounters}\n${passingLatencySamples}`);

  assert.equal(result.code, 0);
  assert.equal(result.json.summary.overall_status, 'pass');
  assert.equal(result.json.summary.failed, 0);
  assert.equal(result.json.summary.na, 0);
  assert.equal(result.json.summary.passed, 11);
  assert.equal(result.json.counters.cache_counter_evidence, null);
  assert.equal(result.json.counters.cache_producer, null);
  assert.deepEqual(result.json.cache_latency_sampling, { process: 'unknown' });
});

test('distinguishes missing cache samples and enforces the inclusive 80 percent boundary', async () => {
  for (const [hits, misses, status] of [[0, 0, 'na'], [0, 5, 'fail'], [79, 21, 'fail'], [1, 999, 'fail'], [79999, 20001, 'fail'], [4, 1, 'pass']]) {
    const input = passingCounters.replace('rbac_perm_cache_hits_total 10', 'rbac_perm_cache_hits_total ' + hits)
      .replace('rbac_perm_cache_miss_total 1', 'rbac_perm_cache_miss_total ' + misses);
    const result = await runPhase5Validation(input + '\n' + passingLatencySamples);
    const cache = result.json.assertions.find(a => a.metric === 'cache_hit_rate');
    assert.equal(cache.actual, hits + misses > 0 ? 100 * hits / (hits + misses) : 0);
    assert.equal(cache.threshold, 80);
    assert.equal(cache.status, status);
    assert.equal(result.code, status === 'pass' ? 0 : 1);
  }
});

test('retains evidence for each supported counter when cache activity is missing', async () => {
  const unrelated = 'cache_hits_total_extra 0\nhttp_requests_total{status="200"} 5\n';
  const mixed = [
    '# HELP cache_hits_total Synthetic counter',
    '# TYPE cache_hits_total counter',
    'rbac_perm_cache_hits_total 0',
    'rbac_perm_cache_miss_total{category="a } b"} 0 1700000000000',
    'rbac_perm_cache_misses_total 0e0',
  ].join('\n');
  for (const [samples, expected] of [
    ['', {}],
    ['cache_hits_total invalid\ncache_hits_total{impl="memory"} 0', { cache_hits_total: 'other_sample' }],
    ['# TYPE cache_miss_total counter', { cache_miss_total: 'declared_only' }],
    [mixed, { cache_hits_total: 'declared_only', rbac_perm_cache_hits_total: 'zero',
      rbac_perm_cache_miss_total: 'zero', rbac_perm_cache_misses_total: 'zero' }],
  ]) {
    const result = await runPhase5Validation(unrelated + samples + '\n' + passingLatencySamples);
    assert.deepEqual(result.json.counters.cache_counter_evidence, expected);
    assert.equal(result.json.counters.cache_total, 0);
    assert.equal(result.json.assertions.find(a => a.metric === 'cache_hit_rate').status, 'na');
    assert.equal(result.code, 1);
  }
});

test('counts indented misses before applying the cache gate', async () => {
  const result = await runPhase5Validation(passingCounters + passingLatencySamples +
    '\ncache_hits_total 4\n  cache_miss_total{impl="a b"} 2 1700000000000\n');
  assert.equal(result.json.counters.cache_total, 6);
  assert.equal(result.json.assertions.find(a => a.metric === 'cache_hit_rate').status, 'fail');
  assert.equal(result.code, 1);
});

test('retains indented zero samples as exported', async () => {
  const result = await runPhase5Validation(passingLatencySamples +
    '\n  cache_hits_total 0\n\tcache_miss_total 0\n');
  assert.deepEqual(result.json.counters.cache_counter_evidence, { cache_hits_total: 'zero', cache_miss_total: 'zero' });
  assert.equal(result.code, 1);
});

test('reports missing cache samples separately from measured zero and preserves legacy baselines', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'phase5-reports-'));
  const current = path.join(dir, 'phase5-current.json');
  const base = path.join(dir, 'base.json');
  const weekly = path.join(dir, 'trend.md');
  const run = (script, ...args) => execFileResult('bash', ['scripts/phase5-' + script + '.sh', ...args], {
    cwd: repoRoot, env: { ...process.env, METRICS_URL: '', RATE_DROP_PCT: '5', MEMORY_INCREASE_PCT: '25' },
  });
  try {
    const invalid = await runPhase5Validation(
      passingCounters + passingLatencySamples + '\ncache_hits_total{impl="private-synthetic"} 4invalid\n');
    assert.equal(invalid.requests, 2);
    assert.equal(invalid.code, 1);
    assert.equal(invalid.json.summary.overall_status, 'fail');
    assert.equal(invalid.json.counters.cache_counter_input_invalid, true);
    assert.equal(invalid.json.counters.cache_total, 0);
    assert.equal(invalid.json.counters.cache_hit_rate_source, 'none');
    assert.equal(invalid.json.assertions.find(a => a.metric === 'cache_hit_rate').status, 'na');
    assert.ok(!JSON.stringify(invalid.json).includes('private-synthetic'));
    await writeFile(current, JSON.stringify(invalid.json));
    const rejected = await run('generate-report', current);
    assert.equal(rejected.code, 0);
    assert.match(rejected.stdout, /Cache Hit Rate\*\*: N\/A \(invalid counter input\)/);
    assert.ok(!rejected.stdout.includes('private-synthetic'));
    for (const total of [0, 5]) {
      await writeFile(base, JSON.stringify({ counters: { cache_hit_rate: 90 } }));
      const input = passingCounters.replace('rbac_perm_cache_hits_total 10', 'rbac_perm_cache_hits_total 0')
        .replace('rbac_perm_cache_miss_total 1', 'rbac_perm_cache_miss_total ' + total);
      const result = await runPhase5Validation(input + passingLatencySamples);
      assert.equal(result.json.counters.cache_counter_input_invalid, false);
      assert.equal(result.code, 1);
      assert.equal(result.json.summary.overall_status, 'fail');
      await writeFile(current, JSON.stringify(result.json));
      const summary = await run('build-slack-summary', current, base, base);
      const regression = await run('regression-check', base, current);
      const report = await run('generate-report', current);
      const trend = await run('weekly-trend', dir, weekly);
      assert.deepEqual([summary.code, regression.code, report.code, trend.code], [0, total ? 1 : 0, 0, 0]);
      assert.equal(summary.stdout.includes('Cache hit <80%'), total > 0);
      assert.ok(summary.stdout.includes(total ? 'Cache Hit: 0% (Δ -90.00pp)' : 'Cache Hit: N/A'));
      assert.equal(regression.stdout.includes('cache_hit_rate regression:'), total > 0);
      if (!total) {
        assert.match(regression.stdout, /cache_hit_rate N\/A/);
        await writeFile(base, JSON.stringify({ counters: { cache_hit_rate: 90, memory_rss_mb: 1 } }));
        const other = await run('regression-check', base, current);
        assert.equal(other.code, 1);
        assert.match(other.stdout, /memory_rss regression/);
      }
      const display = total ? '0%' : 'N/A';
      assert.ok(report.stdout.includes('| cache_hit_rate | ' + display + ' | 80% |'));
      assert.ok(report.stdout.includes('**Cache Hit Rate**: ' + display + ' ('));
      assert.ok((await readFile(weekly, 'utf8')).includes('| fail | ' + (total ? '0' : 'N/A') + ' |'));
    }
    await writeFile(base, JSON.stringify({ counters: { cache_total: 0, cache_hit_rate: 0 } }));
    assert.match((await run('build-slack-summary', current, base, base)).stdout, /Cache Hit: 0% \(Δ N\/A\)/);
    assert.match((await run('regression-check', base, current)).stdout, /cache_hit_rate N\/A/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('binds diagnostics to the cache scrape across separate synthetic backend processes', async () => {
  async function scrape(implementation, read = true) {
    const child = await execFileResult(process.execPath, ['--require', 'tsx/cjs', '-e', `
      const { cache } = require('./src/cache-init.ts');
      const { installMetrics } = require('./src/metrics/metrics.ts');
      const app = require('express')();
      installMetrics(app);
      (async () => {
        if (${read}) await cache.get('synthetic-private-key');
        const response = await require('supertest')(app).get('/metrics/prom').expect(200);
        process.stdout.write('BEGIN-PROM\\n' + response.text);
      })().catch(() => process.exit(1));
    `], {
      cwd: path.join(repoRoot, 'packages/core-backend'),
      env: { PATH: process.env.PATH, NODE_ENV: 'test', CACHE_TYPE: implementation, METASHEET_BUILD_COMMIT: 'a'.repeat(40) },
    });
    assert.equal(child.code, 0);
    const raw = child.stdout.split('BEGIN-PROM\n')[1];
    assert.ok(raw);
    return raw;
  }

  const first = await scrape('null');
  const second = await scrape('memory');
  const a = await runPhase5Validation(first, second + passingLatencySamples);
  const b = await runPhase5Validation(second, first + passingLatencySamples);
  const idle = await runPhase5Validation(await scrape('memory', false));
  assert.equal(idle.json.summary.na, 7);
  assert.equal(idle.json.counters.cache_hit_rate_source, 'none');
  assert.deepEqual(idle.json.counters.cache_counter_evidence, {
    cache_hits_total: 'declared_only', cache_miss_total: 'declared_only',
    rbac_perm_cache_hits_total: 'zero', rbac_perm_cache_miss_total: 'zero', rbac_perm_cache_misses_total: 'zero',
  });
  assert.deepEqual(idle.json.counters.cache_counter_evidence, a.json.counters.cache_counter_evidence);
  assert.deepEqual(idle.json.counters.cache_producer.events, {
    memory_read: 0, redis_read: 0, null_bypass: 0, read_error: 0, redis_unavailable: 0, rbac_bypass: 0,
  });
  for (const report of [a, b, idle]) {
    assert.equal(report.requests, 2);
    assert.equal(report.code, 1);
    assert.equal(report.json.summary.overall_status, 'fail');
    assert.equal(report.json.metrics_url, '[redacted]');
    assert.ok(!JSON.stringify(report.json).includes('synthetic-private-key'));
  }
  const left = a.json.counters.cache_producer;
  const right = b.json.counters.cache_producer;
  assert.match(left.instance, /^[a-f0-9]{24}$/);
  assert.match(right.instance, /^[a-f0-9]{24}$/);
  assert.notEqual(left.instance, right.instance);
  assert.equal(left.build, right.build);
  assert.equal(left.plugin_initial, 'null');
  assert.equal(left.events.null_bypass, 1);
  assert.equal(right.plugin_initial, 'memory');
  assert.equal(right.events.memory_read, 1);
  assert.equal(a.json.counters.cache_total, 0);
  assert.equal(b.json.counters.cache_total, 1);
  assert.equal(a.json.assertions.find(x => x.metric === 'cache_hit_rate').status, 'na');
  assert.equal(b.json.assertions.find(x => x.metric === 'cache_hit_rate').status, 'fail');
  assert.deepEqual(idle.json.cache_latency_sampling, { process: 'same' });
  for (const [report, other] of [[a, right], [b, left]]) {
    assert.deepEqual(report.json.cache_latency_sampling, { process: 'different' });
    assert.ok(!JSON.stringify(report.json).includes(other.instance));
  }

  // Vary the second scrape independently, including resets under a reused identity.
  function producer(uptime, reads) {
    return [
      `metasheet_phase5_cache_uptime_seconds{instance="${right.instance}",build="${right.build}",plugin_initial="memory"} ${uptime}`,
      ...Object.entries({ ...right.events, memory_read: reads }).map(([event, count]) =>
        `metasheet_phase5_cache_events_total{event="${event}"} ${count}`),
    ].join('\n') + '\n';
  }
  const earlier = producer(40, 1);
  const later = producer(41, 2);
  for (const [cache, latency, expected] of [
    [earlier, later, 'same'],
    [earlier, '', 'unknown'],
    ['', later, 'unknown'],
    [earlier, later + first, 'unknown'],
    [earlier, later.replace(right.build, 'unknown'), 'unknown'],
    [earlier, producer(39, 2), 'unknown'],
    [earlier, producer(41, 0), 'unknown'],
  ]) {
    const report = await runPhase5Validation(passingCounters + cache, latency + passingLatencySamples);
    assert.equal(report.requests, 2);
    assert.equal(report.code, 0);
    assert.equal(report.json.summary.overall_status, 'pass');
    assert.deepEqual(report.json.cache_latency_sampling, { process: expected });
    assert.deepEqual(report.json.counters.cache_producer, cache ? { ...right, uptime_seconds: 40 } : null);
  }
});

test('refuses non-200 responses from either scrape without echoing the target or body', async () => {
  for (const [first, second, expectedRequests] of [[204, 200, 1], [302, 200, 1], [200, 503, 2]]) {
    await assertRefusedResponse(first, second, expectedRequests);
  }
});

async function assertRefusedResponse(first, second, expectedRequests) {
  let requests = 0;
  const server = createServer((_req, res) => {
    const status = ++requests === 1 ? first : second;
    res.writeHead(status);
    res.end(status === 200 ? passingCounters + passingLatencySamples : 'synthetic-private-response');
  });
  try {
    const url = await listen(server);
    const result = await execFileResult('bash', ['scripts/phase5-full-validate.sh', url], {
      cwd: repoRoot, env: { ...process.env, METRICS_AUTH_HEADER: '', EXTRA_CURL_HEADER: '' },
      timeout: 60_000,
    });
    assert.equal(requests, expectedRequests);
    assert.equal(result.code, 1);
    assert.ok(!(result.stdout + result.stderr).includes(url));
    assert.ok(!(result.stdout + result.stderr).includes('synthetic-private-response'));
  } finally {
    await close(server);
  }
}
