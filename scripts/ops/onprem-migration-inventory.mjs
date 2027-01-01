// Check the files the compiled provider can load, without executing package code.
// This is a consistency check. The release checksum is still verified separately.
import { createHash } from 'node:crypto'
import { lstatSync, readFileSync, readdirSync } from 'node:fs'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

export const inventoryFile = 'dist/onprem-migrations.json'

function regularFile(file) {
  if (!lstatSync(file).isFile()) throw new Error('Expected a regular migration file')
  return readFileSync(file)
}

export function migrationInventory(backend) {
  const files = {}
  for (const dir of ['dist/src/db/migrations', 'src/db/migrations', 'migrations']) {
    const folder = path.join(backend, dir)
    if (!lstatSync(folder).isDirectory()) throw new Error('Expected a migration directory')
    for (const name of readdirSync(folder).sort()) {
      if (/\.[cm]?tsx?$/i.test(name)) throw new Error('Unexpected TypeScript migration in package')
      if (!/\.(?:[cm]?js|sql)$/i.test(name)) continue
      const bytes = regularFile(path.join(folder, name))
      if (bytes.length === 0) throw new Error('Empty migration file')
      files[dir + '/' + name] = createHash('sha256').update(bytes).digest('hex')
    }
  }
  return JSON.stringify({ version: 1, files }, null, 2) + '\n'
}

export function verifyMigrationInventory(backend) {
  const saved = regularFile(path.join(backend, inventoryFile)).toString('utf8')
  if (saved !== migrationInventory(backend)) throw new Error('Packaged migration inventory mismatch')
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  if (process.argv.length !== 3) throw new Error('Expected the extracted package directory')
  verifyMigrationInventory(path.resolve(process.argv[2], 'packages/core-backend'))
}
