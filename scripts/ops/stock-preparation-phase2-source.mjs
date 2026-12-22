// Build from committed objects only. Preflight uses an isolated bare repository and
// never checks out files, installs dependencies, runs migrations or starts services.
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const baseCommit = '786ad0f144ca67bcc59a976eb72f40c49d581bb3'
const firstChange = '04d52c3d9d15eaff846a8d5ce16f8cc690ee662e'
const scriptPath = 'scripts/ops/stock-preparation-phase2-source.mjs'
const runtimeBuilder = 'scripts/ops/multitable-onprem-package-build.sh'
const webTestRunner = 'apps/web/scripts/run-required-web-tests.sh'
const webTestTokens = 'apps/web/scripts/run-required-web-tests.tokens'
// Git Bash's GNU tar treats drive letters as remote host names.
const tar = process.platform === 'win32' ? path.join(process.env.SystemRoot, 'System32', 'tar.exe') : 'tar'
const script = fileURLToPath(import.meta.url)
const root = process.cwd()
const artifacts = path.join(root, 'artifacts', 'prep-phase2-48h')
const members = ['README.zh-CN.md', 'changes.patch', 'manifest.json', 'verify.mjs']
const hashes = 'SHA256SUMS'
const migrationRoot = 'packages/core-backend/src/db/migrations/'
const sha = bytes => createHash('sha256').update(bytes).digest('hex')
const json = obj => JSON.stringify(obj, null, 2) + '\n'
const write = (dir, name, data) => fs.writeFileSync(path.join(dir, name), data, { flag: 'wx' })

function check(ok, why) {
  if (!ok) throw new Error(why)
}

// No inherited object/index overrides, fetches, credentials or transport helpers.
const env = {
  PATH: process.env.PATH,
  SystemRoot: process.env.SystemRoot,
  GIT_ALLOW_PROTOCOL: '',
  GIT_TERMINAL_PROMPT: '0',
  GIT_NO_LAZY_FETCH: '1',
  GIT_NO_REPLACE_OBJECTS: '1',
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null',
}

function run(cmd, args, cwd = root, input, extra = {}) {
  try {
    return execFileSync(cmd, args, {
      cwd, env: { ...env, ...extra }, input, maxBuffer: 64 * 1024 * 1024,
      windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'],
    })
  } catch {
    throw new Error(cmd + ' ' + args[0] + ' failed. Check the local baseline, tools and available disk space.')
  }
}

const git = (...args) => run('git', args).toString().trim()
const tree = id => git('rev-parse', '--verify', id + '^{tree}')

function assertRefs(base, target) {
  check(base === baseCommit, 'Expected the full pre-phase-2 baseline')
  check(/^[a-f0-9]{40}$/.test(target) && target !== base, 'Expected the full target commit')
  check(git('cat-file', '-t', base) === 'commit', 'Missing base commit')
  check(fs.realpathSync.native(git('rev-parse', '--show-toplevel')) === fs.realpathSync.native(root),
    'Run this command from the repository root')
  for (const dir of [path.dirname(artifacts), artifacts]) {
    if (!fs.existsSync(dir)) fs.mkdirSync(dir)
    check(fs.lstatSync(dir).isDirectory() &&
      fs.realpathSync.native(dir) === path.join(fs.realpathSync.native(root), path.relative(root, dir)),
    'Linked output directory refused')
  }
}

function validatePath(file, status, before, after) {
  // These verification inputs predate the feature. Do not admit unrelated workflows,
  // HTML entry points, new configuration files or executable-mode changes.
  if (file === '.github/workflows/stock-prep-browser-verify.yml'
    || file === 'apps/web/verification/stock-prep-workbench-harness.html'
    || file === 'packages/core-backend/tsconfig.cache.tests.json'
    || file === 'scripts/ops/__tests__/stock-preparation-scheduled-pull.test.mjs') {
    check(status === 'M' && before === '100644' && after === '100644', 'Expected an existing verification input')
    return
  }
  if (file === webTestRunner || file === webTestTokens) {
    const mode = file === webTestRunner ? '100755' : '100644'
    check(before === mode && after === mode && status === 'M', 'Expected an existing web test registration file')
    return
  }
  if (file === runtimeBuilder) {
    check(before === '100755' && after === '100755' && status === 'M', 'Expected the existing executable runtime builder')
    return
  }
  check(after === '100644' && ['000000', '100644'].includes(before), 'Unexpected source mode')
  // Only the two existing deployment flag registry files may accompany the sandbox switch.
  if (file === 'scripts/ops/global-history-flag-manifest.mjs' || file === 'scripts/ops/global-history-flag-manifest.test.mjs') {
    check(status === 'M' && before === '100644', 'Expected an existing deployment flag registry file')
    return
  }
  const allowed = /^(?:apps\/web\/(?:src|tests|verification)\/|packages\/core-backend\/(?:src|tests)\/|packages\/openapi\/(?:src|dist|dist-sdk)\/|plugins\/plugin-integration-core\/(?:__tests__\/|lib\/|index\.cjs$|test-chain\.txt$)|scripts\/ops\/stock-preparation-phase2-(?:source(?:\.test)?|runtime\.test)\.mjs$)/
  check(allowed.test(file) && /^(?:[\w-][\w.-]*\/)*[\w-][\w.-]*\.(?:ts|vue|css|mjs|cjs|json|ya?ml|txt)$/.test(file)
    && !/(?:^|[./_-])(?:env|node_modules|credentials?|secrets?|passwords?|tokens?|private[-_]key)(?:[./_-]|$)/i.test(file)
    && !/(?:^|\/)(?:con|prn|aux|nul|com\d|lpt\d)(?:[./]|$)|\.\/|\.{2}/i.test(file), 'Unexpected source path')
  if (file.startsWith(migrationRoot)) {
    check(status === 'A' && /^zzzz\d{14}_stock_prep_[a-z0-9_]+\.ts$/.test(file.slice(migrationRoot.length)),
      'Expected new stock-preparation migrations only')
  }
}

function describe(callGit, base, target, baseTree, targetTree, patch) {
  const raw = callGit(['diff-tree', '--no-commit-id', '-r', '--raw', '--no-renames', '--no-abbrev',
    '-z', baseTree, targetTree]).toString().split('\0')
  raw.pop()
  const paths = new Set()
  const files = []
  const migrations = []
  for (let i = 0; i < raw.length; i += 2) {
    const match = /^:(000000|100644|100755) (100644|100755) [a-f0-9]{40} ([a-f0-9]{40}) ([AM])$/.exec(raw[i])
    check(match, 'Expected regular added or modified source files only')
    const [, before, after, blob, status] = match
    const file = raw[i + 1]
    validatePath(file, status, before, after)
    check(!paths.has(file.toLowerCase()), 'Case-insensitive path collision')
    paths.add(file.toLowerCase())
    files.push({ file, status, mode: after, blob })
    if (file.startsWith(migrationRoot)) migrations.push(path.parse(file).name)
  }
  check(migrations.length > 0, 'Missing phase-2 migrations')
  const blobs = callGit(['cat-file', '--batch'], files.map(f => f.blob + '\n').join(''))
  let offset = 0
  for (const file of files) {
    const end = blobs.indexOf(10, offset)
    const [id, type, size] = blobs.toString('ascii', offset, end).split(' ')
    check(end >= offset && id === file.blob && type === 'blob', 'Missing source blob')
    const data = blobs.subarray(end + 1, end + 1 + Number(size))
    check(data.length === Number(size) && !data.includes(0), 'Binary source refused')
    file.sha256 = sha(data)
    offset = end + 2 + data.length
  }
  // Also check removed/context lines, since they travel in the patch.
  check(!/-----BEGIN [A-Z ]*PRIVATE KEY-----|:\/\/[^\s/:@]+:[^\s/@]+@|(?:appSecret|authorityCode|appKey|password|accessToken)["']?\s*[:=]\s*["'][^"'\r\n]{10,}["']/i.test(patch.toString()),
    'Possible private configuration in patch. Inspect locally before packaging.')
  return { format: 'stock-preparation-source-v1', base, target, baseTree, targetTree,
    patchSha256: sha(patch), migrations: migrations.sort(), files }
}

function prove(manifest, patch) {
  const { base, target, baseTree, targetTree } = manifest
  check(baseTree === tree(base) && /^[a-f0-9]{40}$/.test(targetTree), 'Incorrect tree identifiers')
  check(sha(patch) === manifest.patchSha256, 'Patch digest mismatch')
  const scratch = fs.mkdtempSync(path.join(artifacts, '.source-verify-'))
  try {
    const objects = git('rev-parse', '--path-format=absolute', '--git-path', 'objects')
    run('git', ['init', '--quiet', '--bare', '--template=', '--object-format=sha1'], scratch)
    const isolated = (args, input) => run('git', args, scratch, input, { GIT_ALTERNATE_OBJECT_DIRECTORIES: objects })
    isolated(['read-tree', baseTree])
    const apply = ['apply', '--cached', '--whitespace=nowarn']
    isolated([...apply, '--check'], patch)
    isolated(apply, patch)
    check(isolated(['write-tree']).toString().trim() === targetTree, 'Applied tree differs from target')
    const actual = describe(isolated, base, target, baseTree, targetTree, patch)
    check(json(actual) === json(manifest), 'Source or migration manifest mismatch')
    isolated([...apply, '--reverse'], patch)
    check(isolated(['write-tree']).toString().trim() === baseTree, 'Reverse tree differs from baseline')
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true, maxRetries: 3 })
  }
}

function prepare(base, target) {
  check(git('cat-file', '-t', target) === 'commit' && git('rev-parse', firstChange + '^') === base,
    'Expected a phase-2 commit and its pinned starting point')
  git('merge-base', '--is-ancestor', firstChange, target)
  const patch = run('git', ['diff', '--binary', '--full-index', '--no-renames', '--no-ext-diff',
    '--no-textconv', '--no-color', '--src-prefix=a/', '--dst-prefix=b/', base, target, '--'])
  const manifest = describe((args, input) => run('git', args, root, input), base, target,
    tree(base), tree(target), patch)
  prove(manifest, patch)
  return { manifest, patch }
}

function instructions({ base, target, baseTree, targetTree, migrations }) {
  return [
    '# 备料二期源码增量包（含扣减）',
    '',
    '仅用于隔离构建和验收，不能直接安装到客户环境。不包含完整 Git 历史、依赖缓存、编译产物、数据库、现场配置或部署授权。',
    '源码基线不是现场版本证明。仅有已安装的运行目录或 R89 包不能直接使用本补丁。',
    '',
    '- 基线提交 ' + base,
    '- 基线文件树 ' + baseTree,
    '- 目标提交 ' + target,
    '- 目标文件树 ' + targetTree,
    '',
    '## 离线预检',
    '',
    '1. 独立取得可信的归档 SHA-256、SHA256SUMS 文件的 SHA-256 和两端提交号。用 Get-FileHash -Algorithm SHA256 或 sha256sum 核对归档后解压到新目录。只比对同包附带的摘要不能证明来源。',
    '2. 在运行包内代码前，核对 SHA256SUMS 自身摘要，再按其逐项核对文件，尤其是 verify.mjs。拒绝链接、多余文件及任何不符。',
    '3. 准备 Node.js 20+、Git 2.40+ 和包含完整基线对象的本地仓库。包目录置于仓库之外。进入仓库根目录，把下列 PACKAGE 和 TRUSTED_SUMS_SHA256 替换为解包绝对路径和可信清单摘要。',
    '',
    '    node "PACKAGE/verify.mjs" preflight ' + base + ' ' + target + ' TRUSTED_SUMS_SHA256',
    '',
    '预检只在 artifacts/prep-phase2-48h 下创建临时裸库和索引，按基线应用补丁、逐文件核对、反向应用并复核两棵树。无需目标提交对象，不改当前索引和工作文件。预检未检查数据库、依赖完整性或运行环境。',
    '',
    '## 隔离升级演练',
    '',
    '1. 另备全新、非稀疏、无现场配置和未跟踪文件的离线基线副本。Windows 可用 git -c core.autocrlf=false clone --no-hardlinks --no-checkout 复制本地基线仓库，再在新副本设置 git config core.autocrlf false 并用 git switch --detach 切到基线。核对 git rev-parse HEAD 等于上述基线，git status --porcelain 为空。禁止在运行目录操作。按顺序执行并在任一步失败时停止。',
    '',
    '    git apply --check --index "PACKAGE/changes.patch"',
    '    git apply --index "PACKAGE/changes.patch"',
    '    git write-tree',
    '',
    '2. 输出必须等于目标文件树。补丁仅还原文件树，不创建目标提交。用匹配锁文件的离线 pnpm 缓存和已审查的构建工具，在隔离副本完成以下步骤。若缓存不全，停止补齐离线资源后重试。构建前复核编译开关并保持外部读写、推送和后台任务关闭。',
    '',
    '    pnpm install --offline --frozen-lockfile',
    '    pnpm --filter @metasheet/core-backend build',
    '    pnpm --filter @metasheet/web build',
    '',
    '3. 使用专用合成 PostgreSQL 测试库，先确认基线迁移齐全，备份并验证可恢复。将下列 db:list 的待执行项与本包清单逐项核对。发现额外、缺失、顺序或名称冲突时停止。migrate 会执行全部待处理迁移，只能在确认目标和清单后单独运行。',
    '',
    '    pnpm --filter @metasheet/core-backend db:list',
    '    pnpm --filter @metasheet/core-backend migrate',
    '    pnpm --filter @metasheet/core-backend db:list',
    '',
    '4. 确认无待执行项并核对 kysely_migration、约束、触发器和索引。使用合成数据检查批次归档、补料、暂缓、权限隔离、独立核验、扣减并发与重复请求、历史和回执恢复。不得连接真实 PLM、K3 或宜搭。',
    '5. 另行准备并验证正式应用包、运行依赖、现场版本差异、配置、备份恢复和停写窗口。现场读取、升级和发布均需单独授权，本工具不会执行。',
    '',
    '## 本次新增迁移（' + migrations.length + ' 项，按名称排列）',
    '',
    ...migrations.map(name => '- ' + name),
    '',
    '## 回退',
    '',
    '1. 构建前可在仅应用本补丁的隔离副本执行下列命令。核对最终文件树等于基线。有其他改动时保留副本，重新准备干净基线。',
    '',
    '    git apply --reverse --check --index "PACKAGE/changes.patch"',
    '    git apply --reverse --index "PACKAGE/changes.patch"',
    '    git write-tree',
    '',
    '2. 源码回退不能还原数据库。迁移后应先停写和暂停任务，保存失败现场及新增数据，核准恢复点。用已演练的完整备份在隔离环境恢复数据库、上一版本前后端、插件和配置，复核迁移记录、批次、数量和回执，完成增量对账后再决定恢复服务。',
    '3. 规则、核验、追加和扣减等已有数据可能阻止 down。禁止删回执、跳过保护、直接 reset 或盲目连续 rollback。无法无损恢复时保持停写并安排前向修复。此包不执行数据库回退。',
    '',
  ].join('\n')
}

function sums(dir) {
  return members.map(name => sha(fs.readFileSync(path.join(dir, name))) + '  ' + name + '\n').join('')
}

function preflight(dir, base, target, digest) {
  check(/^[a-f0-9]{64}$/.test(digest), 'Supply the trusted SHA256SUMS digest')
  const entries = fs.readdirSync(dir, { withFileTypes: true })
  check(entries.length === members.length + 1 && entries.every(e => e.isFile() && [...members, hashes].includes(e.name)),
    'Expected only regular package files')
  const read = name => fs.readFileSync(path.join(dir, name))
  const list = read(hashes)
  check(sha(list) === digest && list.toString() === sums(dir), 'Package digest mismatch')
  const manifest = JSON.parse(read('manifest.json'))
  check(manifest.base === base && manifest.target === target, 'Wrong package baseline or target')
  check(read('README.zh-CN.md').toString() === instructions(manifest), 'Runbook mismatch')
  prove(manifest, read('changes.patch'))
  return manifest
}

function build({ manifest, patch }, name) {
  check(/^[a-z0-9][a-z0-9_-]{0,63}$/i.test(name), 'Expected a new output directory name')
  const verifier = run('git', ['cat-file', 'blob', manifest.target + ':' + scriptPath])
  check(verifier.toString().replaceAll('\r\n', '\n') === fs.readFileSync(script, 'utf8').replaceAll('\r\n', '\n'),
    'Run the verifier version committed in the target')
  const out = path.join(artifacts, name)
  fs.mkdirSync(out)
  const dir = path.join(out, 'source')
  fs.mkdirSync(dir)
  write(dir, 'README.zh-CN.md', instructions(manifest))
  write(dir, 'changes.patch', patch)
  write(dir, 'manifest.json', json(manifest))
  write(dir, 'verify.mjs', verifier)
  const list = sums(dir)
  write(dir, hashes, list)
  const sumsSha256 = sha(list)
  const archive = 'prep-phase2-source-' + manifest.target.slice(0, 12) + '.tar.gz'
  const archiveFile = path.join(out, archive)
  const pending = archiveFile + '.partial'
  run(tar, ['-czf', pending, ...members, hashes], dir)
  const unpacked = fs.mkdtempSync(path.join(out, '.roundtrip-'))
  try {
    run(tar, ['-xzf', pending], unpacked)
    preflight(unpacked, manifest.base, manifest.target, sumsSha256)
  } finally {
    fs.rmSync(unpacked, { recursive: true, force: true, maxRetries: 3 })
  }
  fs.renameSync(pending, archiveFile)
  const archiveSha256 = sha(fs.readFileSync(archiveFile))
  write(out, archive + '.sha256', archiveSha256 + '  ' + archive + '\n')
  return { archive, archiveSha256, sumsSha256 }
}

try {
  const [action, base, target, arg, ...rest] = process.argv.slice(2)
  check(!rest.length && ((action === 'check' && !arg) || (['build', 'preflight'].includes(action) && arg)),
    'Usage: check BASE TARGET | build BASE TARGET NEW_DIR_NAME | preflight BASE TARGET TRUSTED_SUMS_SHA256')
  assertRefs(base, target)
  const result = action === 'preflight'
    ? { manifest: preflight(path.dirname(script), base, target, arg) }
    : prepare(base, target)
  const details = action === 'build' ? build(result, arg) : {}
  const { files, migrations, ...summary } = result.manifest
  console.log(json({ ...summary, files: files.length, migrations: migrations.length,
    forwardAndReverseVerified: true, ...details }))
} catch (error) {
  console.error('[stock-preparation-phase2-source] ' + error.message)
  process.exitCode = 1
}
