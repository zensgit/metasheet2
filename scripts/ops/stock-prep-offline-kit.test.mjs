import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync, mkdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

const builder = fileURLToPath(new URL('./stock-prep-offline-kit.sh', import.meta.url))
function sample(t) {
  const dir = mkdtempSync(join(tmpdir(), 'b34-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const images = join(dir, 'input')
  const kit = join(dir, 'kit')
  mkdirSync(images)
  const files = ['compose.yml', 'images.env', 'images.lock', 'images.tar', 'instance.env.example', 'verify-images.sh']
  for (const file of files) writeFileSync(join(images, file), 'echo unexpected > ' + join(dir, 'executed'))
  writeFileSync(join(images, 'SHA256SUMS'), execFileSync('sha256sum', files, { cwd: images }))
  const pack = () => spawnSync('bash', [builder, images, kit], { cwd: dir, encoding: 'utf8' })
  const result = pack()
  assert.equal(result.status, 0, result.stderr)
  const digest = result.stdout.trim()
  const check = (sum = digest) => spawnSync('bash', [builder, '--check', kit, sum], { cwd: dir, encoding: 'utf8' })
  assert.equal(check().stdout, 'KIT_OK\n')
  assert.ok(!existsSync(join(dir, 'executed')))
  return { dir, kit, check, pack }
}

test('independent checker rejects changed nested code without executing it', t => {
  const { dir, kit, check, pack } = sample(t)
  assert.notEqual(pack().status, 0)
  assert.notEqual(check('f'.repeat(64)).status, 0)
  writeFileSync(join(kit, 'images', 'verify-images.sh'), 'touch ' + join(dir, 'executed'))
  assert.notEqual(check().status, 0)
  assert.ok(!existsSync(join(dir, 'executed')))
})

test('extra files, missing tools or mismatched manifests cannot become valid kits', t => {
  const { kit, check } = sample(t)
  for (const file of ['.env', 'images/compose.override.yml', 'extra']) {
    writeFileSync(join(kit, file), 'extra')
    assert.notEqual(check().status, 0)
    rmSync(join(kit, file))
  }
  const script = join(kit, 'stock-prep-offline-restore.sh')
  const initial = readFileSync(script)
  rmSync(script)
  assert.notEqual(check().status, 0)
  writeFileSync(script, initial)
  assert.equal(check().status, 0)
  writeFileSync(join(kit, 'KIT.SHA256'), 'changed')
  assert.notEqual(check().status, 0)
})
