// Apply the release profile to the disposable application tree before hashing its files.
import { createHash, randomUUID } from 'node:crypto'
import fs from 'node:fs/promises'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { installerEdits } from './installer-edits.mjs'

const companion = 'metasheet-r88-test-package.mjs'
const digest = text => createHash('sha256').update(text).digest('hex')
const normalize = text => text.replace(/^\uFEFF/u, '').replace(/\r\n/gu, '\n')

function transform(name, source) {
  const profile = installerEdits[name]
  if (digest(source) === profile.result) return source
  if (profile.legacySource && digest(source) === profile.legacySource) {
    source = source.replace(profile.utf8[0], () => profile.utf8[1])
  }
  if (digest(source) !== profile.source) throw new Error('Unexpected installer source: ' + name)
  for (const edit of profile.edits) {
    if (Array.isArray(edit)) {
      source = source.replace(edit[0], () => edit[1])
    } else {
      // Omit the retired standalone install/rollback implementation.
      const start = source.indexOf(edit.from)
      const end = source.indexOf(edit.until, start + edit.from.length)
      if (start < 0 || end < 0) throw new Error('Unexpected installer boundaries: ' + name)
      source = source.slice(0, start) + edit.replacement + source.slice(end)
    }
  }
  if (digest(source) !== profile.result) throw new Error('Unexpected R90 installer output: ' + name)
  return source
}

export function renderR90ReadOnlyCompanion(text) {
  const source = normalize(text)
  const boundary = source.indexOf("export const webDist = 'apps/web/dist'\n")
  if (boundary < 0) throw new Error('Missing companion release header')
  // The application and outer verification kit have different frozen migration lists.
  // Preserve the supplied list and commit while closing both historical defaults.
  let header = source.slice(0, boundary)
  for (const key of ['allowYidaPush', 'defaultYidaPush']) {
    const assignment = new RegExp('^const ' + key + ' = (?:true|false)$', 'gm')
    if (header.match(assignment)?.length !== 1) throw new Error('Unexpected companion switch policy')
    header = header.replace(assignment, 'const ' + key + ' = false')
  }
  return header + transform(companion, source.slice(boundary))
}

async function readStaged(root, name) {
  const file = path.join(root, name)
  if (await fs.realpath(file) !== file || !(await fs.lstat(file)).isFile()) {
    throw new Error('Expected regular staged file: ' + name)
  }
  return { name, file, original: await fs.readFile(file, 'utf8') }
}

export async function applyR90InstallerProfile(stagedPackageRoot) {
  const root = await fs.realpath(stagedPackageRoot)
  const metadata = await readStaged(root, 'PACKAGE-METADATA.json')
  const data = JSON.parse(normalize(metadata.original))
  if (data.artifactKind !== 'deployable-onprem-app-package' || !/^r90(?:-|$)/i.test(data.tag)) {
    throw new Error('Expected a staged R90 application package')
  }
  const scripts = await Promise.all(Object.keys(installerEdits).map(name => readStaged(root, 'scripts/ops/' + name)))
  const changes = []
  for (const entry of scripts) {
    const name = path.basename(entry.name)
    const source = normalize(entry.original)
    const content = name === companion ? renderR90ReadOnlyCompanion(source) : transform(name, source)
    if (entry.original !== content) changes.push({ ...entry, content })
  }
  if (data.windowsYidaPush !== false || data.windowsYidaPolicy !== 'force-off') {
    data.windowsYidaPush = false
    data.windowsYidaPolicy = 'force-off'
    changes.push({ ...metadata, content: JSON.stringify(data, null, 2) + '\n' })
  }
  // Check all templates before touching the staging tree. Replace each complete file
  // independently so a write interrupted between files can be retried.
  for (const { file, content } of changes) {
    const temporary = file + '.' + randomUUID() + '.tmp'
    try {
      await fs.writeFile(temporary, content, { flag: 'wx', mode: (await fs.stat(file)).mode })
      await fs.rename(temporary, file)
    } finally {
      await fs.rm(temporary, { force: true })
    }
  }
  return { changedFiles: changes.map(change => change.name) }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  if (process.argv.length !== 3) throw new Error('Usage: installer-profile.mjs <staged-R90-application>')
  await applyR90InstallerProfile(process.argv[2])
}
