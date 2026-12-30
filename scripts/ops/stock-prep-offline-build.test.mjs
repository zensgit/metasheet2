import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync, readdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

const build = fileURLToPath(new URL('./stock-prep-offline-build.sh', import.meta.url))
const context = fileURLToPath(new URL('./stock-prep-offline-context.sh', import.meta.url))
const sha = '1'.repeat(40)
const refs = ['postgres:15-alpine', 'redis:7-alpine', ...['backend', 'web'].map((name) => `ghcr.io/zensgit/metasheet2-${name}:${sha}`)]

// An isolated Docker CLI double. No network, daemon, registry login or real credentials.
function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'ms-offline-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const out = join(dir, 'offline')
  const docker = join(dir, 'docker')
  writeFileSync(docker, `#!/usr/bin/env bash
set -eu
echo "$1 $2" >> "$LOG"
case "$1 $2" in
  'image inspect')
    ref=\${!#}
    case "$ref" in
      postgres:*) n=1 ;;
      redis:*) n=2 ;;
      *backend:*) n=3 ;;
      *web:*) n=4 ;;
      *) exit 31 ;;
    esac
    arch=amd64
    rev=\${ref##*:}
    # Docker 29 omits Config.Labels entirely on unlabelled official images.
    if [[ $n -lt 3 ]]; then
      [[ "$4" != *".Config.Labels"* ]] || exit 1
      rev=""
    fi
    if [[ $n == 4 ]]; then
      case "$FAULT" in
        missing) exit 1 ;;
        revision) rev=unknown ;;
        arch) arch=arm64 ;;
        replaced) n=5 ;;
        raced) if [[ -e "$SAVED" ]]; then n=6; fi ;;
      esac
    fi
    printf 'sha256:%064d linux/%s %s\\n' "$n" "$arch" "$rev"
    ;;
  'image save')
    [[ "$3" == -o ]]
    archive=$PWD/$4
    cd "$(dirname "$LOG")"
    printf '%s\\n' "\${@:5}" > saved-refs
    mkdir -p layers/app/packages/core-backend
    if [[ "$FAULT" == hidden-env ]]; then
      echo 'fake-value-never-print' > layers/app/packages/core-backend/.env
    fi
    tar -czf lower.tgz -C layers .
    rm -f layers/app/packages/core-backend/.env
    touch layers/app/packages/core-backend/.wh..env
    tar -cf upper.tar -C layers .
    python3 -c 'import json,sys
print(json.dumps([dict(RepoTags=[ref], Layers=["lower.tgz", "upper.tar"]) for ref in sys.argv[1:]]))' "\${@:5}" > manifest.json
    if [[ "$FAULT" == wrong-ref ]]; then sed -i s/redis/other/ manifest.json; fi
    if [[ "$FAULT" == bad-layer ]]; then echo broken > upper.tar; fi
    tar -cf "$archive" manifest.json lower.tgz upper.tar
    if [[ "$FAULT" == truncated ]]; then truncate -s 2048 "$archive"; fi
    touch "$SAVED"
    [[ "$FAULT" != save ]]
    ;;
  *) exit 32 ;;
esac
`, { mode: 0o700 })
  const run = (args, fault = '') => spawnSync('bash', args, {
    cwd: dir,
    encoding: 'utf8',
    env: { PATH: `${dir}:${process.env.PATH}`, LOG: join(dir, 'calls'), SAVED: join(dir, 'saved'), FAULT: fault, JWT_SECRET: 'synthetic-do-not-copy' },
  })
  return { dir, out, run }
}

test('saves exactly four images, checksums the complete package and checks loaded ids', (t) => {
  const { dir, out, run } = fixture(t)
  const result = run([build, sha, out])
  assert.equal(result.status, 0, result.stderr)
  assert.deepEqual(readFileSync(join(dir, 'saved-refs'), 'utf8').trim().split('\n'), refs)
  assert.equal(readFileSync(join(out, 'images.env'), 'utf8'), `IMAGE_TAG=${sha}\n`)
  assert.deepEqual(readdirSync(out).sort(), [
    'SHA256SUMS', 'compose.yml', 'images.env', 'images.lock', 'images.tar', 'instance.env.example', 'verify-images.sh',
  ])
  for (const file of readdirSync(out)) assert.doesNotMatch(readFileSync(join(out, file), 'utf8'), /synthetic-do-not-copy/)
  execFileSync('sha256sum', ['--strict', '-c', 'SHA256SUMS'], { cwd: out })
  const verify = join(out, 'verify-images.sh')
  assert.equal(run([verify, '--check']).status, 0)
  assert.equal(run([verify, '--loaded']).status, 0)
  assert.notEqual(run([verify, '--loaded'], 'replaced').status, 0)
  assert.notEqual(run([build, sha, out]).status, 0, 'refuse to overwrite a prior package')
  writeFileSync(join(out, 'images.tar'), 'damaged')
  assert.notEqual(run([verify, '--check']).status, 0)
  assert.notEqual(run([verify, '--loaded']).status, 0)
})

test('a missing checksum entry must not turn a partial bundle green', (t) => {
  const { out, run } = fixture(t)
  assert.equal(run([build, sha, out]).status, 0)
  const f = join(out, 'SHA256SUMS')
  writeFileSync(f, readFileSync(f, 'utf8').replace(/^.*compose\.yml\n/m, ''))
  assert.notEqual(run([join(out, 'verify-images.sh'), '--check']).status, 0)
})

test('rejects unlisted Compose overrides and hidden environment files', (t) => {
  const { out, run } = fixture(t)
  assert.equal(run([build, sha, out]).status, 0)
  for (const name of ['compose.override.yml', '.env']) {
    writeFileSync(join(out, name), 'unlisted')
    assert.notEqual(run([join(out, 'verify-images.sh'), '--check']).status, 0)
    rmSync(join(out, name))
  }
})

test('rejects latest and short revisions before touching Docker', (t) => {
  const { dir, out, run } = fixture(t)
  for (const tag of ['latest', sha.slice(0, 8), sha + '\n']) {
    assert.notEqual(run([build, tag, out]).status, 0)
  }
  assert.equal(existsSync(join(dir, 'calls')), false)
  assert.equal(existsSync(out), false)
})

for (const fault of ['missing', 'revision', 'arch', 'save', 'raced', 'hidden-env', 'wrong-ref', 'bad-layer', 'truncated']) {
  test(`fail closed on ${fault} without publishing a partial package`, (t) => {
    const { dir, out, run } = fixture(t)
    const result = run([build, sha, out], fault)
    assert.notEqual(result.status, 0)
    if (fault === 'hidden-env') assert.match(result.stderr, /environment-file-in-layer/)
    if (['wrong-ref', 'bad-layer'].includes(fault)) assert.match(result.stderr, /invalid-image-archive/)
    assert.doesNotMatch(result.stdout + result.stderr, /fake-value-never-print/)
    assert.equal(existsSync(out), false)
    const calls = readFileSync(join(dir, 'calls'), 'utf8')
    assert.equal(calls.includes('image save'), ['save', 'raced', 'hidden-env', 'wrong-ref', 'bad-layer'].includes(fault))
    assert.doesNotMatch(calls, /pull|push|login|run|load|tag|build/)
  })
}

test('build context uses the selected commit and excludes tracked environment files', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'ms-context-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const git = (...args) => execFileSync('git', args, { cwd: dir, encoding: 'utf8' }).trim()
  git('init', '-q')
  for (const path of ['packages/core-backend', 'apps/web', 'plugins', 'scripts', 'vendor']) {
    execFileSync('mkdir', ['-p', path], { cwd: dir })
    writeFileSync(join(dir, path, 'index.js'), 'tracked')
  }
  for (const file of ['Dockerfile.backend', 'Dockerfile.frontend', 'tsconfig.json', 'package.json',
    'pnpm-lock.yaml', 'pnpm-workspace.yaml', 'packages/core-backend/.env', 'apps/web/.env.local']) {
    writeFileSync(join(dir, file), 'synthetic')
  }
  execFileSync('mkdir', ['docker'], { cwd: dir })
  writeFileSync(join(dir, 'docker/nginx.conf'), 'synthetic')
  git('add', '-f', '.')
  git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '--no-gpg-sign', '-qm', 'sample')
  const commit = git('rev-parse', 'HEAD')
  writeFileSync(join(dir, 'apps/web/index.js'), 'dirty')
  const input = execFileSync('bash', [context, commit], { cwd: dir })
  const files = execFileSync('tar', ['-tf', '-'], { input, encoding: 'utf8' }).split('\n')
  assert.ok(files.includes('docker/nginx.conf') && files.includes('vendor/index.js') && files.includes('Dockerfile.backend'))
  assert.ok(files.every(file => !file.includes('.env')))
  assert.equal(execFileSync('tar', ['-xOf', '-', 'apps/web/index.js'], { input, encoding: 'utf8' }), 'tracked')
  assert.notEqual(spawnSync('bash', [context, 'HEAD'], { cwd: dir }).status, 0)
})
