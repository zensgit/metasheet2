import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { createReadStream, lstatSync, readFileSync, realpathSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = realpathSync.native(dirname(fileURLToPath(import.meta.url)))
const expectedDigest = '__R90_FILES_SHA256__'
const manifest = 'R90-FILES.json'

function regularFile(name) {
  let file = root
  for (const part of name.split('/')) {
    assert.ok(part && !/[. ]$/.test(part) && !/[<>:"\\|?*\x00-\x1f]/.test(part))
    assert.ok(!/^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(part))
    file = join(file, part)
    assert.ok(!lstatSync(file).isSymbolicLink())
  }
  assert.ok(lstatSync(file).isFile())
  return file
}

try {
  assert.equal(process.argv.length, 2)
  const bytes = readFileSync(regularFile(manifest))
  assert.equal(createHash('sha256').update(bytes).digest('hex'), expectedDigest)
  const files = JSON.parse(bytes.toString('utf8'))
  assert.ok(files && typeof files === 'object' && !Array.isArray(files))
  const entries = Object.entries(files)
  assert.ok(entries.length > 0)
  assert.equal(new Set(Object.keys(files).map(name => name.toLowerCase())).size, entries.length)
  for (const [name, expected] of entries) {
    assert.match(expected, /^[a-f0-9]{64}$/)
    const digest = createHash('sha256')
    for await (const chunk of createReadStream(regularFile(name))) digest.update(chunk)
    assert.equal(digest.digest('hex'), expected)
  }
  console.log(`R90 KIT OK   ${entries.length} files verified`)
} catch {
  console.error('R90 KIT REJECTED. Check the package manifest and files.')
  process.exitCode = 1
}
