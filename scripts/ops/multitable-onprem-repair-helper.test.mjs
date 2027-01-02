import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test from 'node:test'

const helper = readFileSync(new URL('./multitable-onprem-repair-helper.sh', import.meta.url), 'utf8').replaceAll('\r\n', '\n')
const override = '--accept-loss-of-old-secrets'

function fixture(context, content) {
  const dir = mkdtempSync(path.join(tmpdir(), 'repair-helper-'))
  context.after(() => rmSync(dir, { recursive: true, force: true }))
  const file = path.join(dir, 'test.env')
  writeFileSync(path.join(dir, 'helper.sh'), helper)
  writeFileSync(file, content, { mode: 0o640 })
  function run(command, key, ...args) {
    const result = spawnSync('bash', ['helper.sh', command, '--env-file', 'test.env', '--key', key, ...args], {
      cwd: dir,
      encoding: 'utf8',
      env: { PATH: process.env.PATH, SYSTEMROOT: process.env.SYSTEMROOT ?? '' },
    })
    if (result.error) throw result.error
    return { status: result.status, output: (result.stdout + result.stderr).replaceAll('\r\n', '\n') }
  }
  return { run, read: () => readFileSync(file, 'utf8'), stat: () => statSync(file) }
}

for (const key of ['ENCRYPTION_KEY', 'ENCRYPTION_SALT', 'JWT_SECRET']) {
  test(`generate-secret protects existing ${key} and requires explicit loss acceptance`, context => {
    const original = `${key}=synthetic-existing\n`
    const { run, read } = fixture(context, original)
    const refused = run('generate-secret', key)
    assert.equal(refused.status, 1)
    assert.ok(refused.output.includes(override) && !refused.output.includes('synthetic-existing'))
    if (key.startsWith('ENCRYPTION_')) assert.ok(/stored credentials.*old value.*unreadable/i.test(refused.output))
    assert.ok(read() === original)
    const accepted = run('generate-secret', key, override)
    assert.equal(accepted.status, 0)
    assert.ok(accepted.output === `${key} updated\n`)
    assert.ok(new RegExp(`^${key}=[a-f0-9]{64}\\n$`).test(read()))
  })
}

test('generate-secret replaces public placeholders but protects built-in encryption defaults', context => {
  const password = fixture(context, 'POSTGRES_PASSWORD="change-me"\n')
  assert.equal(password.run('generate-secret', 'POSTGRES_PASSWORD').status, 0)
  assert.ok(/^POSTGRES_PASSWORD=[a-f0-9]{64}\n$/.test(password.read()))
  for (const setting of ['key', 'salt']) {
    const key = `ENCRYPTION_${setting.toUpperCase()}`
    const original = `${key}=default-${setting}-change-in-production\n`
    const { run, read } = fixture(context, original)
    const refused = run('generate-secret', key)
    assert.equal(refused.status, 1)
    assert.ok(refused.output.includes(override) && read() === original)
  }
})

test('generate-secret does not bypass populated declarations with whitespace, export or duplicates', context => {
  for (const original of ['  ENCRYPTION_KEY = synthetic\n', 'export ENCRYPTION_KEY=synthetic\n', 'ENCRYPTION_KEY=\nENCRYPTION_KEY=synthetic\n']) {
    const { run, read } = fixture(context, original)
    assert.equal(run('generate-secret', 'ENCRYPTION_KEY').status, 1)
    assert.ok(read() === original)
  }
})

test('new database: missing and empty settings generate without disclosing either value', context => {
  const { run, read } = fixture(context, 'ENCRYPTION_SALT=\n')
  for (const key of ['ENCRYPTION_KEY', 'ENCRYPTION_SALT']) {
    const result = run('generate-secret', key)
    assert.equal(result.status, 0)
    assert.ok(result.output === `${key} updated\n`)
  }
  assert.ok(/^ENCRYPTION_SALT=[a-f0-9]{64}\nENCRYPTION_KEY=[a-f0-9]{64}\n$/.test(read()))
})

test('set-env writes literally by atomic replacement and reports only the setting name', context => {
  const { run, read, stat } = fixture(context, 'OTHER=keep\r\nPOSTGRES_PASSWORD=\r\n')
  const before = stat()
  const value = '/synthetic / & \\ | $HOME $(echo changed) end '
  const result = run('set-env', 'POSTGRES_PASSWORD', '--value', value)
  assert.equal(result.status, 0)
  assert.ok(result.output === 'POSTGRES_PASSWORD updated\n')
  assert.ok(read() === `OTHER=keep\r\nPOSTGRES_PASSWORD=${value}\r\n`)
  const after = stat()
  assert.notEqual(after.ino, before.ino)
  assert.ok(after.mode === before.mode && after.uid === before.uid && after.gid === before.gid)
})
