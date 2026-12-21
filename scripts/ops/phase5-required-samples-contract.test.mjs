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
        code: error && typeof error.code === 'number' ? error.code : 0,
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

async function runPhase5Validation(metricsText) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'phase5-required-samples-'));
  const outputPath = path.join(dir, 'phase5.json');
  const server = createServer((req, res) => {
    if (req.url !== '/metrics/prom') {
      res.writeHead(404);
      res.end('not found');
      return;
    }

    res.writeHead(200, { 'content-type': 'text/plain; version=0.0.4' });
    res.end(metricsText);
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
    return { ...result, json };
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
  const day = new Date().toISOString().slice(0, 10).replaceAll('-', '');
  const current = path.join(dir, `phase5-${day}.json`);
  const base = path.join(dir, 'base.json');
  const weekly = path.join(dir, 'trend.md');
  const run = (script, ...args) => execFileResult('bash', ['scripts/phase5-' + script + '.sh', ...args], {
    cwd: repoRoot, env: { ...process.env, METRICS_URL: '', RATE_DROP_PCT: '5', MEMORY_INCREASE_PCT: '25' },
  });
  try {
    for (const total of [0, 5]) {
      await writeFile(base, JSON.stringify({ counters: { cache_hit_rate: 90 } }));
      const input = passingCounters.replace('rbac_perm_cache_hits_total 10', 'rbac_perm_cache_hits_total 0')
        .replace('rbac_perm_cache_miss_total 1', 'rbac_perm_cache_miss_total ' + total);
      const result = await runPhase5Validation(input + passingLatencySamples);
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
