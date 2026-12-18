import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { copyNew, hashFile, payloadFiles } from './yida-r86-hotfix.mjs'

const script = fileURLToPath(import.meta.url)
const supportFiles = ['yida-r86-hotfix.mjs', 'web-dist-retain-assets.mjs']

// version 1: the form-compat patch (R86 + #7062). version 2: the optional organization ID patch (R-107 revision,
// #7081), which applies on top of an installed form-compat release and pins every file it replaces.
export function buildBundle(staging, out, version = 1) {
  staging = fs.realpathSync.native(staging)
  out = path.resolve(out)
  const dist = path.join(staging, 'apps', 'web', 'dist')
  const relative = path.relative(dist, out)
  if (relative === '' || (!path.isAbsolute(relative) && relative !== '..' && !relative.startsWith('..' + path.sep))) {
    throw new Error('Bundle directory must be outside the web dist')
  }
  const { paths } = payloadFiles(staging, version)
  const files = Object.fromEntries(paths.map(rel => [rel, hashFile(path.join(staging, rel))]))
  fs.mkdirSync(out) // Require a new, empty destination.
  for (const rel of paths) copyNew(path.join(staging, rel), path.join(out, 'payload', rel))
  for (const file of supportFiles) copyNew(path.join(path.dirname(script), file), path.join(out, file))
  fs.writeFileSync(path.join(out, 'manifest.json'), JSON.stringify({ version, files }, null, 2) + '\n')
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fs.realpathSync(script)) {
  try {
    const args = process.argv.slice(2)
    const optionalOrg = args[0] === '--optional-org'
    if (optionalOrg) args.shift()
    if (args.length !== 2) throw new Error('Usage: [--optional-org] <compiled-tree> <new-bundle-dir>')
    buildBundle(args[0], args[1], optionalOrg ? 2 : 1)
    console.log('Patch bundle prepared: ' + path.resolve(args[1]))
  } catch (error) {
    console.error('[yida-r86-hotfix-build] ' + error.message)
    process.exitCode = 1
  }
}
