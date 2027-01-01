import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, writeFileSync, rmSync, mkdirSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

const script = fileURLToPath(new URL('./stock-prep-offline-recovery.sh', import.meta.url))
function setup(t) {
  const dir = mkdtempSync(join(tmpdir(), 'b4-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  mkdirSync(join(dir, 'vault'))
  mkdirSync(join(dir, 'backup'))
  const run = cmd => spawnSync('bash', ['-c', [
    'source "$1"', 'backup=$PWD/backup vault=$PWD/vault sample=alpha digest=kit image=revision', cmd,
  ].join('\n'), '_', script], { cwd: dir, encoding: 'utf8', env: { PATH: process.env.PATH } })
  for (const file of ['app.dump', 'source.dump', 'uploads.tar', 'attachments.tar', 'database.txt', 'metadata']) {
    writeFileSync(join(dir, 'backup', file), file === 'metadata' ? 'alpha kit revision\n' : 'sample')
  }
  for (const file of ['encryption', 'source.password', 'accounts.json', 'sandbox.env', 'packs.json', 'mapping.json']) {
    writeFileSync(join(dir, 'vault', file), 'private')
  }
  const sealed = run('seal_backup')
  assert.equal(sealed.status, 0, sealed.stderr)
  assert.match(sealed.stdout.trim(), /^[0-9a-f]{64}$/)
  return { dir, run, check: (prefix = '') => run(prefix + '\nvalidate_backup ' + sealed.stdout.trim()) }
}

test('verify the exact backup and private material before creating the target', t => {
  const { dir, check } = setup(t)
  assert.equal(check().status, 0)
  assert.doesNotMatch(readFileSync(join(dir, 'backup', 'CHECKSUMS'), 'utf8'), /private/)
  assert.notEqual(check('image=wrong').status, 0)
  assert.notEqual(check('sample=beta').status, 0)
  assert.notEqual(check('digest=other').status, 0)
  writeFileSync(join(dir, 'vault', 'encryption'), 'other')
  assert.notEqual(check().status, 0)
})

for (const name of ['attachments.tar', 'app.dump', 'source.dump', 'uploads.tar', 'database.txt']) {
  test('refuse corrupt or missing ' + name, t => {
    const { dir, check } = setup(t)
    const path = join(dir, 'backup', name)
    writeFileSync(path, 'changed')
    assert.notEqual(check().status, 0)
    rmSync(path)
    assert.notEqual(check().status, 0)
  })
}

test('do not publish a receipt when manifest creation is incomplete', t => {
  const { dir, run } = setup(t)
  rmSync(join(dir, 'backup', 'CHECKSUMS'))
  rmSync(join(dir, 'backup', 'source.dump'))
  const result = run('seal_backup')
  assert.notEqual(result.status, 0)
  assert.equal(existsSync(join(dir, 'backup', 'CHECKSUMS')), false)
})
