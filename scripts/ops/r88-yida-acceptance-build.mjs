// Build-only. Keep the three signed-off #7255 files byte-for-byte intact.
// Produce an independent verifier for this release, never an option that loosens v15.
import { createHash } from 'node:crypto'
import { lstatSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { checkBatchAuthorization, FROZEN_COMMIT, MIGRATIONS_NOT_RUN } from './r88-yida-upgrade-contract.mjs'

const v15 = {
  'r88-v15-acceptance-readonly.mjs': 'e5938ba1fd29836c85f3ae4e93daf7889cfa964b3b0096c40433af8ca4b4cb2a',
  'r88-v15-acceptance-switches.mjs': 'ab2286ca32a1b81dcf90fda7f8c1bab66d50ce4df5625c6f7a863be5b80f39fe',
  'r88-v15-acceptance-db.cjs': '9712e83eee1259dde23bb9b9447a75e7d01131ec933e2aae447cf99104a45a09',
}
const cli = 'r88-yida-acceptance-readonly.mjs'
const probe = 'r88-yida-acceptance-db.cjs'
const sha = bytes => createHash('sha256').update(bytes).digest('hex')

function replaceOnce(text, anchor, addition) {
  if (text.split(anchor).length !== 2) throw new Error('Unexpected acceptance template')
  return text.replace(anchor, () => addition)
}

// The reviewed probe owns the read-only transaction, rollback and YiDa inventory.
// Add the release delta to that same snapshot, before any inventory reads.
function databaseProbe(source) {
  const extra = `
        const upgrade = ${JSON.stringify(MIGRATIONS_NOT_RUN)}
        const seen = await rows(sql\`SELECT name FROM public.kysely_migration WHERE name = ANY(\${upgrade})\`)
        const names = new Set(seen.map(r => r.name))
        out.upgradeApplied = Object.fromEntries(upgrade.map(n => [n, names.has(n)]))
        for (const table of ['integration_yida_target_settings', 'integration_yida_setting_operations',
            'integration_yida_send_retry_events']) out.newTables[table] = await exists(table)
        const [columns] = await rows(sql\`SELECT NOT EXISTS (
          SELECT 1 FROM (VALUES
            ('integration_stock_prep_refresh_execution', 'bom_review_receipts'),
            ('integration_yida_target_settings', 'definition'),
            ('integration_yida_target_settings', 'enabled'),
            ('integration_yida_target_settings', 'version'),
            ('integration_yida_setting_operations', 'source_digest'),
            ('integration_yida_setting_operations', 'version'),
            ('integration_yida_send_retry_events', 'event'),
            ('integration_yida_send_retry_events', 'predecessor')
          ) wanted(rel, col)
          WHERE NOT EXISTS (SELECT 1 FROM information_schema.columns
            WHERE table_schema = 'public' AND table_name = wanted.rel AND column_name = wanted.col)
        ) AS ok\`)
        out.upgradeColumns = columns.ok === true
        const [guards] = await rows(sql\`SELECT count(*) = 2 AS ok
          FROM pg_catalog.pg_trigger t
          WHERE t.tgrelid = to_regclass('public.integration_yida_send_retry_events')
            AND t.tgname IN ('trg_yida_send_retry_events_immutable', 'trg_yida_send_retry_events_truncate')
            AND t.tgfoid = to_regprocedure('public.integration_yida_send_approval_immutable_guard()')
            AND t.tgenabled IN ('O', 'A') AND NOT t.tgisinternal\`)
        out.retryGuards = guards.ok === true`
  const anchor = 'out.metaBasesCreatedBy = col.ok === true'
  return replaceOnce(source, anchor, anchor + extra)
    .replaceAll('r88-v15-acceptance', 'r88-yida-acceptance')
    .replace('R88 v15 post-install', 'R88 YiDa upgrade post-install')
}

export function buildYidaAcceptance(bundle) {
  const root = realpathSync.native(bundle)
  const load = name => {
    const file = join(root, name)
    if (!lstatSync(file).isFile()) throw new Error('Expected a regular acceptance input')
    return readFileSync(file)
  }
  const save = (name, text) => writeFileSync(join(root, name), text, { flag: 'wx' })
  for (const [name, expected] of Object.entries(v15)) {
    if (sha(load(name)) !== expected) throw new Error('The v15 acceptance kit differs from #7255')
  }
  const manifest = JSON.parse(load('manifest.json'))
  if (manifest.version !== 1 || manifest.frozenCommit !== FROZEN_COMMIT || MIGRATIONS_NOT_RUN.length !== 23) {
    throw new Error('Wrong YiDa release')
  }
  for (const name of MIGRATIONS_NOT_RUN) {
    const path = name.startsWith('109_') ? 'migrations/' + name + '.sql' : 'dist/src/db/migrations/' + name + '.js'
    const key = 'packages/core-backend/' + path
    if (manifest.files[key] !== sha(load('payload/' + key))) throw new Error('Missing or changed upgrade migration: ' + name)
  }

  // Check the compiled batch entry points before writing either acceptance tool.
  const assets = Object.keys(manifest.files).filter(name => /^apps\/web\/dist\/assets\/[^/]+\.js$/.test(name))
  const contains = (name, text) => Object.hasOwn(manifest.files, name) && load('payload/' + name).includes(text)
  const marker = text => assets.some(name => contains(name, text))
  const { batchWeb, batchBackend } = checkBatchAuthorization(marker, contains)
  if (!batchWeb || !batchBackend) throw new Error('Missing batch authorization code (4c)')

  const db = databaseProbe(load('r88-v15-acceptance-db.cjs').toString('utf8'))
  const inputs = [
    ...Object.keys(v15), 'manifest.json', 'metasheet-r88-test-package.mjs', 'metasheet-r88-migration-runner.cjs',
    'r88-yida-upgrade-contract.mjs', 'web-dist-retain-assets.mjs', 'r88-yida-switches.cjs',
  ]
  const hashes = Object.fromEntries(inputs.map(name => [name, sha(load(name))]))
  hashes[probe] = sha(db)
  const release = { frozen: FROZEN_COMMIT, hashes, migrations: MIGRATIONS_NOT_RUN }
  const source = readFileSync(new URL(cli, import.meta.url), 'utf8')
  const entry = replaceOnce(source, 'const release = null', 'const release = ' + JSON.stringify(release, null, 2))
  save(probe, db)
  save(cli, entry)
  return [cli, probe]
}
