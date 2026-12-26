import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

const script = fileURLToPath(new URL('../phase5-slo-tighten-suggestions.sh', import.meta.url))
const plugin = 'metasheet_plugin_reload_duration_seconds{plugin_name="example-plugin"}'
const create = 'metasheet_snapshot_operation_duration_seconds{operation="create"}'
const restore = 'metasheet_snapshot_operation_duration_seconds{operation="restore"}'

function fixture(t) {
  const dir = mkdtempSync(path.join(tmpdir(), 'phase5-suggestions-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const nightly = path.join(dir, 'nightly reports')
  const output = path.join(dir, 'result.json')
  mkdirSync(nightly)
  // A real threshold PR must not invalidate these fixed example values.
  const tools = path.join(dir, 'scripts')
  mkdirSync(tools)
  const generator = path.join(tools, path.basename(script))
  copyFileSync(script, generator)
  const policy = JSON.parse(readFileSync(path.join(path.dirname(script), 'phase5-thresholds.json'), 'utf8'))
  const limits = { plugin_reload_latency_p95: 2, snapshot_create_latency_p95: 5, snapshot_restore_latency_p95: 5 }
  for (const rule of policy.thresholds) rule.threshold = limits[rule.metric] ?? rule.threshold
  const writePolicy = rules => writeFileSync(path.join(tools, 'phase5-thresholds.json'), JSON.stringify({ thresholds: rules }))
  writePolicy(policy.thresholds)
  // Freeze a non-leap-year UTC boundary without adding a production override.
  writeFileSync(path.join(dir, 'date'), `#!/bin/sh\necho ${Date.parse('2026-03-01T00:01:00Z') / 1000}\n`, { mode: 0o755 })
  function write(day, percentiles) {
    const file = path.join(nightly, `phase5-${day}.json`)
    writeFileSync(file, JSON.stringify({ percentiles }))
    utimesSync(file, 0, 0)
  }
  function run(args = [], source = nightly) {
    return spawnSync('bash', [generator, source, output, ...args], {
      cwd: dir, encoding: 'utf8', env: { ...process.env, PATH: dir + path.delimiter + process.env.PATH },
    })
  }
  function generate(args) {
    const result = run(args)
    assert.equal(result.status, 0, result.stderr)
    return JSON.parse(readFileSync(output, 'utf8'))
  }
  return { dir, nightly, write, writePolicy, run, generate }
}

test('uses UTC filenames and the two middle observations across a 30-day window', t => {
  const { write, generate } = fixture(t)
  const days = ['20260301', '20260228', '20260227', '20260226', '20260225', '20260131']
  days.forEach((day, i) => write(day, {
    [plugin]: { p95: [1.5, 0.2, 1.2, 0.6, 0.8, 1.4][i] },
    [create]: { p95: i === 0 ? null : 2 },
    [restore]: { p95: 4.4 }, // 4.4 × 1.15 would loosen the current limit of 5.
    'redis_operation_duration_seconds{op="get"}': { p95: 0.01 },
  }))
  for (const day of ['20260130', '20260302', '20260229', '20260230', '20260228-copy']) write(day, { [plugin]: { p95: 1.9 } })
  assert.deepEqual(generate(), {
    generated_at: '2026-03-01T00:01:00Z', window_days: 30, file_count: 6,
    suggestions: [
      { metric: 'plugin_reload_latency_p95', current_threshold: 2, median_observed: 1, suggested_threshold: 1.15, sample_count: 6 },
      { metric: 'snapshot_create_latency_p95', current_threshold: 5, median_observed: 2, suggested_threshold: 2.3, sample_count: 5 },
    ],
  })
  assert.equal(generate(['1']).file_count, 1)
})

test('ignores malformed samples, rounded zero, and proposals equal to the current limit', t => {
  const { nightly, write, generate } = fixture(t)
  const samples = [1, 1, 1, 1, 0, -1, '1', true, null, 'Infinity']
  samples.forEach((p95, i) => write(String(20260210 + i), {
    [plugin]: { p95 }, [create]: { p95: 0.001 }, [restore]: { p95: 4.3478 },
  }))
  writeFileSync(path.join(nightly, 'phase5-20260220.json'), `{"percentiles":{${JSON.stringify(plugin)}:{"p95":1e999}}}`)
  assert.deepEqual(generate().suggestions, [])
})

test('uses the adjacent threshold policy, including the configured label selector', t => {
  const { write, writePolicy, generate } = fixture(t)
  writePolicy([{
    metric: 'plugin_reload_latency_p95', kind: 'latency', type: 'upper_bound', threshold: 3,
    prometheus_metric: 'test_latency', label_selector: { operation: 'test' },
  }])
  for (let i = 0; i < 5; i++) write(String(20260210 + i), { 'test_latency{operation="test"}': { p95: 2 } })
  assert.deepEqual(generate().suggestions, [
    { metric: 'plugin_reload_latency_p95', current_threshold: 3, median_observed: 2, suggested_threshold: 2.3, sample_count: 5 },
  ])
})

test('a zero-count histogram cannot supply a fifth positive observation', t => {
  const { write, generate } = fixture(t)
  for (let i = 0; i < 5; i++) write(String(20260210 + i), { [plugin]: { count: i, p95: 1 } })
  assert.deepEqual(generate().suggestions, [])
})

test('an empty day cannot be compensated by a second report on another day', t => {
  const { nightly, run } = fixture(t)
  writeFileSync(path.join(nightly, 'phase5-20260228.json'), '')
  writeFileSync(path.join(nightly, 'phase5-20260227.json'), '{}\n{}')
  assert.notEqual(run().status, 0)
})

test('returns an empty report without eligible days and rejects missing or invalid inputs', t => {
  const { dir, nightly, generate, run } = fixture(t)
  assert.deepEqual(generate(), { generated_at: '2026-03-01T00:01:00Z', window_days: 30, file_count: 0, suggestions: [] })
  assert.notEqual(run([], path.join(dir, 'missing')).status, 0)
  assert.notEqual(run(['0']).status, 0)
  writeFileSync(path.join(nightly, 'phase5-20260301.json'), '{invalid')
  assert.notEqual(run().status, 0)
})
