// The full installer runs this after migration and before the first PM2 start.
// The companion installer shares its seven-key editor, but owns a separate
// program-file rollback point. Each full apply gets its own config snapshot.
import fs from 'node:fs'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { acquireLock, hashFile, planYidaEnv, regularFile, sha256, writeDurable } from './metasheet-r88-test-package.mjs'

function update([mode, root, file, expected, option]) {
  if (!path.isAbsolute(root) || !path.isAbsolute(file) || !/^[a-f0-9]{64}$/i.test(expected)) {
    throw new Error('Expected absolute installation and configuration paths and their configuration digest')
  }
  const base = path.join(fs.realpathSync.native(root), 'output', 'yida-backup')
  const before = expected.toLowerCase()
  if (hashFile(file) !== before) throw new Error('PACKAGE_CONFIG_CHANGED')
  if (mode === 'rollback' || mode === 'preview') {
    if (!/^[a-f0-9-]{36}$/.test(option)) throw new Error('Invalid YiDa backup ID')
    const directory = path.join(base, option)
    const record = JSON.parse(fs.readFileSync(regularFile(path.join(directory, 'record.json')), 'utf8'))
    const copy = fs.readFileSync(regularFile(path.join(directory, 'app.env')))
    if (record.file !== file || sha256(copy) !== record.before ||
        (before !== record.after && before !== record.before)) {
      throw new Error('YiDa backup or selected configuration changed; rollback refused')
    }
    if (mode === 'rollback' && before !== record.before) {
      if (hashFile(file) !== before) throw new Error('PACKAGE_CONFIG_CHANGED')
      writeDurable(file, copy, { mode: fs.statSync(file).mode & 0o777 })
    }
    return { hash: record.before, backup: option }
  }

  if (!['check', 'install'].includes(mode) || !['true', 'false'].includes(option)) {
    throw new Error('Invalid YiDa operation')
  }
  const plan = planYidaEnv(file, option === 'true')
  if (sha256(plan.raw) !== before) throw new Error('PACKAGE_CONFIG_CHANGED')
  const after = sha256(plan.text)
  if (mode === 'check' || before === after) return { hash: after, backup: null }

  const backup = randomUUID()
  const directory = path.join(base, backup)
  fs.mkdirSync(base, { recursive: true })
  if (fs.realpathSync.native(base) !== base) throw new Error('Linked YiDa backup directory refused')
  fs.mkdirSync(directory, { mode: 0o700 })
  const copy = path.join(directory, 'app.env')
  const meta = path.join(directory, 'record.json')
  const record = JSON.stringify({ file, before, after }) + '\n'
  writeDurable(copy, plan.raw, { createOnly: true })
  writeDurable(meta, record, { createOnly: true })
  if (hashFile(copy) !== before || hashFile(meta) !== sha256(record)) throw new Error('YiDa backup verification failed')
  if (hashFile(file) !== before) throw new Error('PACKAGE_CONFIG_CHANGED')
  writeDurable(file, plan.text, { mode: plan.fileMode })
  return { hash: after, backup }
}

try {
  const args = process.argv.slice(2)
  const lock = await acquireLock(fs.realpathSync.native(args[1]))
  try {
    console.log(JSON.stringify(update(args)))
  } finally {
    await new Promise(resolve => lock.close(resolve))
  }
} catch (error) {
  console.error('[onprem-yida] ' + error.message)
  process.exitCode = 1
}
