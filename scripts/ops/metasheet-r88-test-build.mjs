import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { FROZEN_COMMIT, hashFile, payloadPaths, copyNew } from './metasheet-r88-test-package.mjs'

const script = fileURLToPath(import.meta.url)
const supportFiles = ['metasheet-r88-test-package.mjs', 'metasheet-r88-migration-runner.cjs', 'web-dist-retain-assets.mjs']

// The payload comes from a compiled tree that was checked out at FROZEN_COMMIT.
export function buildBundle(staging, out, { frozenCommit = FROZEN_COMMIT } = {}) {
  staging = fs.realpathSync.native(staging)
  out = path.resolve(out)
  const dist = path.join(staging, 'apps', 'web', 'dist')
  const relative = path.relative(dist, out)
  if (relative === '' || (!path.isAbsolute(relative) && relative !== '..' && !relative.startsWith('..' + path.sep))) {
    throw new Error('Bundle directory must be outside the web dist')
  }
  const paths = payloadPaths(staging)
  const files = Object.fromEntries(paths.map(rel => [rel, hashFile(path.join(staging, rel))]))
  fs.mkdirSync(out) // Require a new, empty destination.
  for (const rel of paths) copyNew(path.join(staging, rel), path.join(out, 'payload', rel))
  for (const file of supportFiles) copyNew(path.join(path.dirname(script), file), path.join(out, file))
  // Operator-only companions. Keep these outside payload/ and never invoke them during install.
  for (const file of ['r88-elearning-enable.zh-CN.md', 'r88-elearning-readonly.sql', 'r88-elearning-switches.cjs']) {
    copyNew(path.resolve(path.dirname(script), '../../docs/operations', file), path.join(out, file))
  }
  fs.writeFileSync(path.join(out, 'manifest.json'), JSON.stringify({ version: 1, frozenCommit, files }, null, 2) + '\n')
  return { files, paths }
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fs.realpathSync(script)) {
  try {
    if (process.argv.length !== 4) throw new Error('Usage: <compiled-tree> <new-bundle-dir>')
    const { files } = buildBundle(process.argv[2], process.argv[3])
    console.log('Package prepared: ' + path.resolve(process.argv[3]) + ' (' + Object.keys(files).length + ' files)')
  } catch (error) {
    console.error('[metasheet-r88-test-build] ' + error.message)
    process.exitCode = 1
  }
}
