import { chmodSync, linkSync, mkdirSync, renameSync, symlinkSync, writeFileSync } from 'node:fs'
import path from 'node:path'

// Synthetic counterpart of the host-generated store definition. No credentials.
export function storeFixture(world, run = 'production-20260101T1200Z') {
  const dir = path.join(world.hostHome, '.metasheet2/credential-maintenance', run)
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const file = path.join(dir, 'stores.override.yml')
  const pgEnv = path.join(dir, 'postgres.env')
  const redis = path.join(dir, 'redis.conf')
  const dest = '/run/metasheet-redis.conf'
  const health = ['CMD-SHELL', 'REDISCLI_AUTH="$(cat /run/metasheet-redis.conf)" redis-cli ping | grep -q PONG']
  writeFileSync(pgEnv, 'synthetic\n', { mode: 0o600 })
  writeFileSync(redis, 'synthetic\n', { mode: 0o600 })
  const source = [
    'services:',
    '  postgres:',
    '    env_file: !override',
    `      - path: ${pgEnv}`,
    '        format: raw',
    '  redis:',
    `    command: [redis-server, ${dest}]`,
    '    volumes:',
    `      - ${redis}:${dest}:ro`,
    '    healthcheck:',
    `      test: ${JSON.stringify(health)}`,
    '',
  ].join('\n')
  writeFileSync(file, source, { mode: 0o600 })
  const base = path.join(world.repo, 'docker-compose.app.yml')
  const files = `${base},${file}`
  const label = (service, value) => writeFileSync(path.join(world.ds, 'ctr', `metasheet-${service}`, 'label.com.docker.compose.project.config_files'), value)
  function stores(value) {
    label('postgres', value)
    label('redis', value)
  }
  stores(files)
  const metadata = [['redis-server', dest], health, [{ Type: 'bind', Source: redis, Destination: dest, RW: false }]]
  const saveMetadata = () => writeFileSync(path.join(world.ds, 'ctr/metasheet-redis/store_metadata'), JSON.stringify(metadata))
  saveMetadata()
  return { base, file, files, label, stores, source, pgEnv, redis, metadata, saveMetadata }
}

function replaceMatchingHealth(f, before, after) {
  const original = JSON.stringify(f.metadata[1])
  f.metadata[1][1] = f.metadata[1][1].replace(before, after)
  f.saveMetadata()
  writeFileSync(f.file, f.source.replace(original, JSON.stringify(f.metadata[1])))
}

export const refusedStores = [
  ['backend inherits override', (f) => f.label('backend', f.files)],
  ['web has another base', (f) => f.label('web', f.base + '.other')],
  ['only redis has override', (f) => f.label('postgres', f.base)],
  ['only postgres has override', (f) => f.label('redis', f.base)],
  ['different overrides', (f) => f.label('redis', f.files.replace('1200Z', '1201Z'))],
  ['trailing newline in label', (f) => f.label('backend', f.base + '\n')],
  ['wrong order', (f) => f.stores(f.file + ',' + f.base)],
  ['another base', (f) => f.stores(f.base + '.other,' + f.file)],
  ['duplicate base', (f) => f.stores(f.base + ',' + f.base)],
  ['duplicate override', (f) => f.stores(f.files + ',' + f.file)],
  ['empty third path', (f) => f.stores(f.files + ',')],
  ['staging location', (_f, world) => storeFixture(world, 'staging-20260101T1200Z')],
  ['noncanonical path', (f) => f.stores(f.files.replace('/stores.', '/./stores.'))],
  ['file missing', (f) => renameSync(f.file, f.file + '.saved')],
  ['file symlink', (f) => { renameSync(f.file, f.file + '.saved'); symlinkSync(f.file + '.saved', f.file) }],
  ['hard link to store definition', (f) => linkSync(f.file, f.file + '.extra')],
  ['readable store directory', (f) => chmodSync(path.dirname(f.file), 0o755)],
  ['readable by others', (f) => chmodSync(f.file, 0o644)],
  ['missing pg input', (f) => renameSync(f.pgEnv, f.pgEnv + '.saved')],
  ['pg env not replaced', (f) => writeFileSync(f.file, f.source.replace(' !override', ''))],
  ['additional service', (f) => writeFileSync(f.file, f.source + '  web: {}\n')],
  ['extra dollar in health command', (f) => writeFileSync(f.file, f.source.replace('$(', () => '$$$('))],
  ['different health command in file', (f) => writeFileSync(f.file, f.source.replace('redis-cli ping', 'redis-cli ping --other'))],
  ['multiline health definition', (f) => writeFileSync(f.file, f.source.replace('test: [', 'test: [\n        '))],
  ['symlinked redis input', (f) => { renameSync(f.redis, f.redis + '.saved'); symlinkSync(f.redis + '.saved', f.redis) }],
  ['changed command', (f) => { f.metadata[0].pop(); f.saveMetadata() }],
  ['changed health check', (f) => { f.metadata[1][1] = 'redis-cli ping'; f.saveMetadata() }],
  ['matching but unrecognized health command', (f) => replaceMatchingHealth(f, 'redis-cli ping', 'redis-cli --raw ping')],
  ['matching but different expected response', (f) => replaceMatchingHealth(f, 'PONG', 'READY')],
  ['matching unauthenticated check', (f) => {
    const original = JSON.stringify(f.metadata[1])
    f.metadata[1][1] = 'redis-cli ping'
    f.saveMetadata()
    writeFileSync(f.file, f.source.replace(original, JSON.stringify(f.metadata[1])))
  }],
  ['writable bind', (f) => { f.metadata[2][0].RW = true; f.saveMetadata() }],
  ['unexpected bind source', (f) => { f.metadata[2][0].Source = f.pgEnv; f.saveMetadata() }],
]
