// Build the companion from the extracted, verified Windows application archive.
// Use a new output directory. Only the installer may change YiDa in an R89 kit.
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { buildBundle } from './metasheet-r88-test-build.mjs'
import { V15_COMMIT } from './r88-yida-upgrade-contract.mjs'

const script = fileURLToPath(import.meta.url)
const repo = path.resolve(path.dirname(script), '../..')

export function buildWindowsCompanion(source, out, frozenCommit, migrations) {
  if (!/^[a-f0-9]{40}$/.test(frozenCommit) || frozenCommit === V15_COMMIT ||
      !Array.isArray(migrations) || migrations.some(name => typeof name !== 'string')) {
    throw new Error('Expected an R89 Windows freeze and its migration list')
  }
  const { files } = buildBundle(source, out, { frozenCommit })
  const entry = path.join(out, 'metasheet-r88-test-package.mjs')
  const template = fs.readFileSync(entry, 'utf8')
  const start = template.indexOf('// App content')
  const end = template.indexOf('export const webDist')
  if (start < 0 || end <= start) throw new Error('Unexpected installer template')
  const profile = [
    'export const FROZEN_COMMIT = ' + JSON.stringify(frozenCommit),
    'const allowYidaPush = true',
    'const defaultYidaPush = true',
    'export const MIGRATIONS_NOT_RUN = ' + JSON.stringify(migrations, null, 2),
    '',
  ].join('\n')
  fs.writeFileSync(entry, template.slice(0, start) + profile + template.slice(end))
  if (fs.existsSync(path.join(out, 'r88-yida-switches.cjs'))) throw new Error('Legacy switch tool in R89 kit')
  return { frozenCommit, files: Object.keys(files).length, migrations: migrations.length }
}

if (process.argv[1] && fs.realpathSync.native(process.argv[1]) === fs.realpathSync.native(script)) {
  if (process.argv.length !== 4) throw new Error('Usage: <verified-application-dir> <new-R89-YiDa-dir>')
  const [source, out] = process.argv.slice(2)
  const git = (...args) => execFileSync('git', args, { cwd: repo, encoding: 'utf8' }).trim()
  const head = git('rev-parse', 'HEAD')
  const provenance = JSON.parse(fs.readFileSync(path.join(source, 'BUILD_PROVENANCE.json'), 'utf8'))
  if (provenance.gitCommit !== head || git('status', '--porcelain', '--untracked-files=no')) {
    throw new Error('Build the companion from the clean Windows application freeze')
  }
  const added = git('diff', '--diff-filter=A', '--name-only', V15_COMMIT, head, '--',
    'packages/core-backend/migrations', 'packages/core-backend/src/db/migrations')
  const migrations = added.split('\n').filter(Boolean).map(file => path.parse(file).name).sort()
  console.log(JSON.stringify(buildWindowsCompanion(source, out, head, migrations)))
}
