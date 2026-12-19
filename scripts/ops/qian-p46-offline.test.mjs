import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { scoreBlind as score44 } from './qian-p44-report.mjs'
import { scoreBlind as score45 } from './qian-p45-report.mjs'
import { scoreShards } from './qian-p46-report.mjs'

for (const [stage, score] of [[44, score44], [45, score45]]) {
  test(`P${stage} accepts the full synthetic packet and detects a missing observation`, () => {
    const path = new URL(`./fixtures/qian-p${stage}-blind.json`, import.meta.url)
    const cases = JSON.parse(readFileSync(path, 'utf8'))
    const observations = cases.map(({ id, expectedIntent }) => ({
      id, intent: expectedIntent, source: 'local', available: true, latencyMs: 1, clientMs: 2,
    }))
    assert.equal(score(cases, observations).correct, cases.length)
    assert.equal(score(cases, observations.slice(1)).missing, 1)
  })
}

test('offline Python capture is readable end to end by the Node scorer', () => {
  const dir = mkdtempSync(join(tmpdir(), 'qian-board-'))
  try {
    const output = join(dir, 'capture.ndjson')
    execFileSync('python3', ['-B', 'qian-p46-capture.py', output], {
      cwd: new URL('.', import.meta.url), timeout: 60000,
    })
    const report = scoreShards([readFileSync(output, 'utf8')])
    assert.equal(report.total, 500)
    assert.equal(report.unavailable, 0)
    assert.equal(report.missing, 0)
    assert.equal(report.falseAccepts, 0)
    assert.ok(report.correct / report.total >= 0.95)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
