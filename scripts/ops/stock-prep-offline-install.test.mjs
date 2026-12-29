import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, mkdirSync, writeFileSync, existsSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

const library = fileURLToPath(new URL('./stock-prep-offline-instance.sh', import.meta.url))

function probe(t, code, args = []) {
  const dir = mkdtempSync(join(tmpdir(), 'b3-gates-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const call = () => spawnSync('bash', ['-c', 'source "$1"; shift; ' + code, '_', library, ...args],
    { cwd: dir, encoding: 'utf8', env: { PATH: process.env.PATH } })
  return { dir, call }
}

test('case, digest and port fail before resource creation', t => {
  const digest = 'b'.repeat(64)
  const { dir, call } = probe(t, 'inputs "$PWD/case" alpha 18123 "$1"; echo valid', [digest])
  assert.equal(call().stdout, 'valid\n')
  for (const [id, port, sum] of [['unknown', '18123', digest], ['alpha', '0', digest],
    ['beta', '99999', digest], ['beta', '1234', 'short'], ['alpha', '1+22', digest]]) {
    const p = probe(t, 'inputs "$PWD/case" "$@"', [id, port, sum])
    assert.match(p.call().stderr, /B3_INPUT/)
  }
  assert.equal(existsSync(join(dir, 'case')), false)
})

test('an occupied directory or a partial attempt is never a new instance', t => {
  const { dir, call } = probe(t, 'state="$PWD/case"; fresh_directory')
  assert.equal(call().status, 0)
  mkdirSync(join(dir, 'case'))
  writeFileSync(join(dir, 'case', 'partial'), 'x')
  assert.match(call().stderr, /B3_OCCUPIED/)
})

test('an equal migration count cannot conceal a missing or substituted name', t => {
  const { dir, call } = probe(t, 'check_ledger expected actual 2')
  writeFileSync(join(dir, 'expected'), 'one\ntwo\n')
  writeFileSync(join(dir, 'actual'), 'one\ntwo\n')
  assert.equal(call().status, 0)
  for (const rows of ['one\n', 'one\nthree\n', 'one\none\n']) {
    writeFileSync(join(dir, 'actual'), rows)
    assert.match(call().stderr, /B3_LEDGER/)
  }
})

test('a nonlocal Docker context must not split preflight and startup', t => {
  const { call } = probe(t, 'DOCKER_CONTEXT=remote; engine')
  assert.match(call().stderr, /B3_ENGINE/)
  const p = probe(t, 'DOCKER_HOST=tcp://example.invalid; engine')
  assert.match(p.call().stderr, /B3_ENGINE/)
})

test('a database with unrelated objects is not empty even without any migration ledger', t => {
  const { call } = probe(t, 'sql(){ echo 1; }; blank_db')
  assert.match(call().stderr, /B3_NOT_EMPTY/)
  const empty = probe(t, 'sql(){ echo 0; }; blank_db')
  assert.equal(empty.call().status, 0)
})
