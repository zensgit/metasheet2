import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('../../', import.meta.url))
const scripts = path.join(root, 'scripts')
const read = file => readFileSync(file, 'utf8')
const run = (file, ...args) => spawnSync('bash', [path.join(scripts, 'phase5-' + file + '.sh'), ...args], { encoding: 'utf8' })
function success(result) {
  assert.equal(result.status, 0, result.stderr)
  return result.stdout
}

function fixture(t) {
  const dir = mkdtempSync(path.join(tmpdir(), 'phase5 maintenance-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const policy = path.join(dir, 'phase5-thresholds.json')
  const report = path.join(dir, 'report.json')
  const patch = path.join(dir, 'changes.patch')
  const baseline = JSON.parse(read(path.join(scripts, 'phase5-thresholds.json')))
  baseline.thresholds.find(row => row.metric === 'plugin_reload_latency_p95').threshold = 2
  writeFileSync(policy, JSON.stringify(baseline, null, 2) + '\n')
  const original = read(policy)
  const update = (...args) => run('update-thresholds', report, policy, ...args)
  const preview = () => run('slo-threshold-pr', report, policy, patch)
  return { dir, policy, report, patch, original, update, preview }
}

test('generation, preview and explicit application use the same P95 proposal exactly once', t => {
  const { dir, policy, report, patch, original, update, preview } = fixture(t)
  const nightly = path.join(dir, 'nightly')
  mkdirSync(nightly)
  for (let i = 1; i <= 5; ++i) {
    const day = new Date(Date.now() - i * 86400000).toISOString().slice(0, 10).replaceAll('-', '')
    writeFileSync(path.join(nightly, 'phase5-' + day + '.json'), JSON.stringify({
      percentiles: { 'metasheet_plugin_reload_duration_seconds{plugin_name="example-plugin"}': { p95: 1 } },
    }))
  }
  const generator = path.join(dir, 'phase5-slo-tighten-suggestions.sh')
  copyFileSync(path.join(scripts, path.basename(generator)), generator)
  success(spawnSync('bash', [generator, nightly, report, '30'], { encoding: 'utf8' }))
  const dry = success(update('--dry-run'))
  assert.match(dry, /1\.15/)
  assert.equal(success(update()), dry)
  success(preview())
  assert.equal(read(patch), dry)
  assert.equal(read(policy), original)
  assert.equal(existsSync(policy + '.bak'), false)
  success(update('--apply', '--backup'))
  const expected = JSON.parse(original)
  expected.thresholds.find(item => item.metric === 'plugin_reload_latency_p95').threshold = 1.15
  assert.deepEqual(JSON.parse(read(policy)), expected)
  assert.equal(read(policy + '.bak'), original)
  const applied = read(policy)
  assert.notEqual(update('--apply').status, 0, 'stale proposal must fail')
  assert.equal(read(policy), applied)
})

test('no suggestions leave the target byte-identical and clear stale previews', t => {
  const { policy, report, patch, original, update, preview } = fixture(t)
  writeFileSync(report, '{"suggestions":[]}')
  writeFileSync(patch, 'stale')
  success(preview())
  assert.equal(read(patch), '')
  assert.match(success(update()), /No threshold changes/)
  success(update('--apply', '--backup'))
  assert.equal(read(policy), original)
  assert.equal(existsSync(policy + '.bak'), false)
})

test('bad input and mixed valid/invalid batches fail without any partial writes', t => {
  const { policy, report, original, update } = fixture(t)
  const proposal = { metric: 'plugin_reload_latency_p95', current_threshold: 2, suggested_threshold: 1.15, sample_count: 5 }
  const bad = [
    { current_threshold: 3 }, { suggested_threshold: 0 }, { suggested_threshold: 2.01 },
    { suggested_threshold: '1' }, { sample_count: 4 }, { sample_count: 5.5 },
    { metric: 'cache_hit_rate', current_threshold: 80, suggested_threshold: 70 },
    { metric: 'plugin_reload_latency_p99', current_threshold: 5 }, { metric: 'unknown' },
  ]
  for (const suggestions of [[proposal, proposal], [proposal, { ...proposal, ...bad[6] }], ...bad.map(x => [{ ...proposal, ...x }])]) {
    writeFileSync(report, JSON.stringify({ suggestions }))
    assert.notEqual(update('--apply', '--backup').status, 0)
    assert.equal(read(policy), original)
    assert.equal(existsSync(policy + '.bak'), false)
  }
  for (const input of ['{', '{}', '{"suggestions":null}', '{"suggestions":[]}{}']) {
    writeFileSync(report, input)
    assert.notEqual(update('--apply').status, 0)
    assert.equal(read(policy), original)
  }
})

test('weekly trend picks the latest seven dated reports despite checkout mtimes', t => {
  const { dir } = fixture(t)
  const out = path.join(dir, 'trend.md')
  for (let day = 1; day <= 9; ++day) {
    const name = path.join(dir, 'phase5-2025020' + day + '.json')
    writeFileSync(name, JSON.stringify({ counters: { cache_total: 0 } }))
    utimesSync(name, 0, 0)
  }
  for (const day of ['other', '20250230', '20990210']) writeFileSync(path.join(dir, 'phase5-' + day + '.json'), 'invalid')
  symlinkSync('phase5-other.json', path.join(dir, 'phase5-20250210.json'))
  success(run('weekly-trend', dir, out, '7'))
  assert.deepEqual(read(out).split('\n').filter(line => line.startsWith('| 2025-')).map(line => line.slice(2, 12)),
    [9, 8, 7, 6, 5, 4, 3].map(day => '2025-02-0' + day))
})

test('retention handles GNU/Linux and protects files outside the strict dated set', t => {
  const { dir } = fixture(t)
  const date = ago => new Date(Date.now() - ago * 86400000).toISOString().slice(0, 10).replaceAll('-', '')
  const keep = [date(0), date(44), date(-1), '20250230', 'notes', '20241101-copy']
  const remove = [date(46), date(80)]
  const file = suffix => path.join(dir, 'phase5-' + suffix + '.json')
  for (const suffix of [...keep, ...remove]) writeFileSync(file(suffix), '{}')
  assert.notEqual(run('retention-cleanup', dir, '0').status, 0)
  const link = path.join(dir, 'link')
  symlinkSync(dir, link, 'dir')
  assert.notEqual(run('retention-cleanup', link, '45').status, 0)
  assert.equal(existsSync(file(remove[0])), true)
  success(run('retention-cleanup', dir, '45'))
  for (const suffix of keep) assert.equal(existsSync(file(suffix)), true)
  for (const suffix of remove) assert.equal(existsSync(file(suffix)), false)
})

for (const [workflow, prefix] of [['weekly-maintenance', 'weekly-maint'], ['threshold-update', 'threshold-update']]) {
  const raw = read(path.join(root, '.github/workflows/phase5-' + workflow + '.yml'))
  test(workflow + ' passes an actual UTC date through the action output', t => {
    const { dir } = fixture(t)
    const output = path.join(dir, 'output')
    const line = raw.match(/^\s*echo "date=\$\(date -u .*\)".*GITHUB_OUTPUT.*$/m)?.[0]
    assert.ok(line)
    success(spawnSync('bash', ['-c', line], { env: { ...process.env, GITHUB_OUTPUT: output }, encoding: 'utf8' }))
    const date = read(output).trim().split('=')[1]
    assert.match(date, /^\d{8}$/)
    const branch = raw.match(/^\s*branch:\s*(.*)$/m)?.[1]
    assert.equal(branch, 'chore/phase5-' + prefix + '-${{ steps.plan.outputs.date }}')
    const ref = branch.replace('${{ steps.plan.outputs.date }}', date)
    const check = spawnSync('git', ['check-ref-format', '--branch', ref], { cwd: dir, encoding: 'utf8' })
    assert.equal(check.status, 0, check.stderr)
    assert.match(raw, /id: plan/)
    assert.match(raw, /add-paths:/)
    assert.doesNotMatch(raw, /(?:thresholds|suggestions|cleanup|trend)\.sh .*\|\| true/)
  })
}

test('scheduled updates stay dry and do not use a package manager or stage backups', () => {
  const raw = read(path.join(root, '.github/workflows/phase5-threshold-update.yml'))
  assert.doesNotMatch(raw, /corepack|pnpm|setup-node|github\.event\.inputs|git (add|commit)|\.bak/)
  assert.match(raw, /type: boolean\s+default: false/)
  const gated = raw.split(/\n      - name:/).filter(step => /--apply|create-pull-request/.test(step))
  assert.equal(gated.length, 2)
  for (const step of gated) {
    assert.match(step, /if: github\.event_name == 'workflow_dispatch' && inputs\.apply == true && steps\.plan\.outputs\.changes == 'true'/)
  }
  assert.match(raw, /add-paths: scripts\/phase5-thresholds\.json/)
})
