import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { copyNew, hashFile, payloadFiles } from './yida-r86-hotfix.mjs'

const script = fileURLToPath(import.meta.url)
const supportFiles = ['yida-r86-hotfix.mjs', 'web-dist-retain-assets.mjs']

export function buildBundle(staging, out) {
  staging = fs.realpathSync.native(staging)
  out = path.resolve(out)
  const dist = path.join(staging, 'apps', 'web', 'dist')
  const relative = path.relative(dist, out)
  if (relative === '' || (!path.isAbsolute(relative) && relative !== '..' && !relative.startsWith('..' + path.sep))) {
    throw new Error('Bundle directory must be outside the web dist')
  }
  const { paths } = payloadFiles(staging)
  const files = Object.fromEntries(paths.map(rel => [rel, hashFile(path.join(staging, rel))]))
  fs.mkdirSync(out) // Require a new, empty destination.
  for (const rel of paths) copyNew(path.join(staging, rel), path.join(out, 'payload', rel))
  for (const file of supportFiles) copyNew(path.join(path.dirname(script), file), path.join(out, file))
  fs.writeFileSync(path.join(out, 'manifest.json'), JSON.stringify({ version: 1, files }, null, 2) + '\n')
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fs.realpathSync(script)) {
  try {
    if (process.argv.length !== 4) throw new Error('Usage: <compiled-tree> <new-bundle-dir>')
    buildBundle(process.argv[2], process.argv[3])
    console.log('Patch bundle prepared: ' + path.resolve(process.argv[3]))
  } catch (error) {
    console.error('[yida-r86-hotfix-build] ' + error.message)
    process.exitCode = 1
  }
}
