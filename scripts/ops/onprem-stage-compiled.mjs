// Build-only. Copy live SQL and compile the operator CLI outside the source tree.
import { copyFileSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { inventoryFile, migrationInventory } from './onprem-migration-inventory.mjs'

function checkCompiledMigrations(source, backend) {
  const names = readdirSync(source).filter(name => name.endsWith('.ts')).sort()
  const compiled = path.join(backend, 'dist/src/db/migrations')
  const actual = readdirSync(compiled).filter(name => name.endsWith('.js')).sort()
  const expected = names.map(name => name.slice(0, -3) + '.js').sort()
  if (!names.length || JSON.stringify(actual) !== JSON.stringify(expected)) {
    throw new Error('Compiled migration set differs from TypeScript sources. Rebuild from a clean dist.')
  }
}

function compileSmoke(source, backend) {
  const manifest = path.join(backend, 'package.json')
  const pkg = JSON.parse(readFileSync(manifest, 'utf8'))
  if (pkg.scripts['smoke:sqlserver'] !== 'tsx scripts/smoke-sqlserver.ts') {
    throw new Error('Unexpected SQL Server smoke command')
  }
  const ts = createRequire(new URL('../../packages/core-backend/package.json', import.meta.url))('typescript')
  const result = ts.transpileModule(readFileSync(path.join(source, 'scripts/smoke-sqlserver.ts'), 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022, removeComments: true },
    reportDiagnostics: true,
  })
  if (result.diagnostics?.some(item => item.category === ts.DiagnosticCategory.Error)) {
    throw new Error('Failed to compile the SQL Server smoke command')
  }
  mkdirSync(path.join(backend, 'scripts'), { recursive: true })
  writeFileSync(path.join(backend, 'scripts/smoke-sqlserver.mjs'), result.outputText, { flag: 'wx' })
  pkg.scripts['smoke:sqlserver'] = 'node scripts/smoke-sqlserver.mjs'
  writeFileSync(manifest, JSON.stringify(pkg, null, 2) + '\n')
}

export function stageCompiledRuntime(source, backend, product) {
  if (!['attendance', 'multitable'].includes(product) || realpathSync(source) === realpathSync(backend)) {
    throw new Error('Expected a separate package staging directory')
  }
  const from = path.join(source, 'src/db/migrations')
  const to = path.join(backend, 'src/db/migrations')
  checkCompiledMigrations(from, backend)
  mkdirSync(path.dirname(to), { recursive: true })
  mkdirSync(to)
  for (const name of readdirSync(from)) {
    if (name.endsWith('.ts')) continue
    if (name === '_meta') {
      mkdirSync(path.join(to, name))
      copyFileSync(path.join(from, name, 'applied.json'), path.join(to, name, 'applied.json'))
      continue
    }
    if (!name.endsWith('.sql') || !lstatSync(path.join(from, name)).isFile()) {
      throw new Error('Unrecognized migration input. Review the on-prem runtime set.')
    }
    copyFileSync(path.join(from, name), path.join(to, name))
  }
  writeFileSync(path.join(backend, inventoryFile), migrationInventory(backend), { flag: 'wx' })
  if (product === 'multitable') compileSmoke(source, backend)
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  if (process.argv.length !== 4) throw new Error('Expected the staging directory and product')
  const source = fileURLToPath(new URL('../../packages/core-backend', import.meta.url))
  stageCompiledRuntime(source, path.resolve(process.argv[2], 'packages/core-backend'), process.argv[3])
}
