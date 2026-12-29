// Runs Restore-Backup.ps1 against a PostgreSQL server of its own that is thrown away afterwards.
// RESTORE_TEST_PGBIN: a directory with the server and client programs of one version. RESTORE_TEST_SHELL: powershell.exe
// or pwsh. Without a directory everything is skipped, unless EXPECT_DB=1.
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { once } from 'node:events'
import { appendFileSync, chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, truncateSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import os from 'node:os'
import path from 'node:path'
import test, { after, before } from 'node:test'
import { fileURLToPath } from 'node:url'

const SCRIPT = fileURLToPath(new URL('./Restore-Backup.ps1', import.meta.url))
const WINDOWS = process.platform === 'win32'
const SHELL = process.env.RESTORE_TEST_SHELL || (WINDOWS ? 'powershell.exe' : 'pwsh')
const PGBIN = process.env.RESTORE_TEST_PGBIN || ''
const skip = PGBIN || process.env.EXPECT_DB === '1' ? false : 'RESTORE_TEST_PGBIN is not set'
const TRIAL = 'metasheet_restore_test'

// A database that one plain pg_restore cannot bring back: a check constraint calls a function that calls another one by
// bare name, and the extensions belong to the owner of the database. The rest is what a restore could lose without
// anybody noticing.
const SCHEMA = `
CREATE EXTENSION pgcrypto;
CREATE EXTENSION btree_gist;
CREATE TABLE kysely_migration (name text PRIMARY KEY);
INSERT INTO kysely_migration VALUES ('one'), ('two');
CREATE FUNCTION day_text(d date) RETURNS text LANGUAGE sql IMMUTABLE AS $$ SELECT to_char(d, 'YYYY-MM-DD') $$;
CREATE FUNCTION day_name(d date) RETURNS bytea LANGUAGE sql IMMUTABLE AS $$ SELECT convert_to(day_text(d), 'UTF8') $$;
CREATE FUNCTION fixed_path() RETURNS int LANGUAGE sql SET search_path = pg_catalog AS $$ SELECT 1 $$;
CREATE TABLE runs (id serial PRIMARY KEY, day date NOT NULL, name bytea NOT NULL CHECK (name = day_name(day)));
CREATE INDEX runs_by_day ON runs (day_text(day));
INSERT INTO runs (day, name) SELECT d::date, day_name(d::date) FROM generate_series('2026-01-01'::date, '2026-03-31'::date, '1 day') x(d);
SELECT setval('runs_id_seq', 5000);
CREATE TABLE keep_for (action text PRIMARY KEY, days int NOT NULL);
INSERT INTO keep_for VALUES ('login', 30);
CREATE TABLE log (at date NOT NULL, action text, days int) PARTITION BY RANGE (at);
CREATE TABLE log_2026 PARTITION OF log FOR VALUES FROM ('2026-01-01') TO ('2027-01-01');
CREATE FUNCTION set_days() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN SELECT k.days INTO STRICT NEW.days FROM keep_for k WHERE k.action = NEW.action; RETURN NEW; END $$;
CREATE TRIGGER days_of_log BEFORE INSERT ON log FOR EACH ROW EXECUTE FUNCTION set_days();
INSERT INTO log (at, action) SELECT '2026-02-01', 'login' FROM generate_series(1, 40);
UPDATE log SET days = 7;
CREATE TRIGGER days_of_runs BEFORE INSERT ON runs FOR EACH ROW EXECUTE FUNCTION set_days();
ALTER TABLE runs DISABLE TRIGGER days_of_runs;
CREATE TABLE children (id int, run int);
INSERT INTO children VALUES (1, 1), (2, 999999);
ALTER TABLE children ADD CONSTRAINT children_run FOREIGN KEY (run) REFERENCES runs (id) NOT VALID;
CREATE SCHEMA guard;
CREATE TABLE guard.rows (note text CHECK (length(note) < 20));
INSERT INTO guard.rows VALUES ('中文'), (NULL);
CREATE VIEW run_days AS SELECT day FROM runs;
CREATE MATERIALIZED VIEW run_names AS SELECT id, day_text(day) AS name FROM runs;
GRANT SELECT ON runs TO site_reader;
COMMENT ON TABLE runs IS 'kept';
CREATE TABLE "备料" (id int);
`
const DIGEST = `
SELECT 'table ' || c.oid::regclass || ' ' || pg_get_userbyid(relowner) || ' ' || coalesce(relacl::text, '') || ' ' || coalesce(obj_description(c.oid), '') || ' '
  || coalesce(md5((xpath('/row/c/text()', query_to_xml('SELECT string_agg(t::text, E''\\n'' ORDER BY t::text) AS c FROM ' || c.oid::regclass || ' t', false, true, '')))[1]::text), 'empty')
  FROM pg_class c WHERE relkind IN ('r', 'p', 'v', 'm') AND relnamespace::regnamespace::text IN ('public', 'guard')
UNION ALL SELECT 'index ' || pg_get_indexdef(indexrelid) FROM pg_index WHERE indrelid::regclass::text !~ '^pg_'
UNION ALL SELECT 'trigger ' || pg_get_triggerdef(oid) || tgenabled::text FROM pg_trigger WHERE NOT tgisinternal
UNION ALL SELECT 'constraint ' || conrelid::regclass || ' ' || conname || ' ' || convalidated::text FROM pg_constraint WHERE conrelid <> 0
UNION ALL SELECT 'sequence ' || schemaname || sequencename || last_value FROM pg_sequences
UNION ALL SELECT 'function ' || p.oid::regprocedure || md5(prosrc) || coalesce(proconfig::text, '') || pg_get_userbyid(proowner)
  FROM pg_proc p WHERE pronamespace::regnamespace::text IN ('public', 'guard')
UNION ALL SELECT 'extension ' || extname || extversion || pg_get_userbyid(extowner) FROM pg_extension
UNION ALL SELECT 'owner ' || pg_get_userbyid(datdba) || pg_encoding_to_char(encoding) || datcollate || datctype FROM pg_database WHERE datname = current_database()
ORDER BY 1`

let work, port, archive, environment
const program = name => path.join(PGBIN, WINDOWS ? `${name}.exe` : name)
function pg(name, args, options = {}) {
  const run = spawnSync(program(name), args, { encoding: 'utf8', env: environment, ...options })
  if (!options.mayFail) assert.equal(run.status, 0, `${name}: ${run.error?.message ?? ''}${run.stderr}`)
  return run
}
const query = (database, sql) => pg('psql', ['-X', '-w', '-At', '-v', 'ON_ERROR_STOP=1', '-U', 'postgres', '-d', database, '-c', sql]).stdout.trimEnd()
const databases = () => query('postgres', 'SELECT datname FROM pg_database WHERE NOT datistemplate ORDER BY 1').split(/\r?\n/)
const without = (name, database = name) => { if (databases().includes(name)) query('postgres', `DROP DATABASE ${database}`) }

/** Runs the script the way an operator does, in a console that already has PG settings of its own. */
function restore(args, { env = {}, before: first = '', after: last = '' } = {}) {
  const names = { '-EnvFile': path.join(work, 'site', 'app.env'), '-PgBin': PGBIN, '-Backup': archive, ...args }
  const list = Object.entries(names).filter(([, value]) => value !== undefined).map(([name, value]) => value === true ? [name] : [name, value])
  const quoted = list.map(([name, value]) => value === undefined ? name : `${name} '${value.replaceAll("'", "''")}'`).join(' ')
  const how = first || last
    ? ['-Command', [first, `& '${SCRIPT.replaceAll("'", "''")}' ${quoted}`, last, 'exit $LASTEXITCODE'].filter(Boolean).join('; ')]
    : ['-File', SCRIPT, ...list.flat()]
  const [shell, ...start] = WINDOWS ? ['cmd.exe', '/d', '/c', 'chcp', '936', '>nul', '&', SHELL, '-ExecutionPolicy', 'Bypass'] : [SHELL]
  const run = spawnSync(shell, [...start, '-NoProfile', '-NonInteractive', ...how], {
    env: { ...environment, PGUSER: 'nobody', PGDATABASE: 'nowhere', PGPASSWORD: 'wrong', PGPORT: '1', PGOPTIONS: '-c search_path=nowhere', ...env },
  })
  const decoder = new TextDecoder(WINDOWS ? 'gbk' : 'utf-8')
  // eslint-disable-next-line no-control-regex
  return { code: run.status, text: (decoder.decode(run.stdout) + decoder.decode(run.stderr)).replace(/\u001b\[[0-9;]*m/g, '') }
}

before(async () => {
  if (skip) return
  assert.ok(PGBIN && existsSync(program('initdb')), 'RESTORE_TEST_PGBIN has no initdb')
  work = mkdtempSync(path.join(os.tmpdir(), 'restore backup-'))
  port = await new Promise(resolve => { const s = createServer().listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)) }) })
  const kept = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^(PG|LC_|LANG$|PSModulePath$)/i.test(name)))
  environment = { ...kept, PGHOST: '127.0.0.1', PGPORT: String(port), PGCLIENTENCODING: 'UTF8', LC_ALL: 'C', PGPASSFILE: path.join(work, 'pgpass') }
  writeFileSync(path.join(work, 'pw'), 'admin-pw')
  writeFileSync(environment.PGPASSFILE, '127.0.0.1:*:*:postgres:admin-pw\n', { mode: 0o600 })
  pg('initdb', ['-D', path.join(work, 'data'), '-U', 'postgres', '-A', 'scram-sha-256', `--pwfile=${path.join(work, 'pw')}`, '--encoding=UTF8', '--no-locale'], { stdio: ['ignore', 'ignore', 'pipe'] })
  appendFileSync(path.join(work, 'data', 'pg_hba.conf'), '\nhost all all 127.0.0.0/8 scram-sha-256\n')
  // The server keeps the handles it is given, so it gets none of ours.
  pg('pg_ctl', ['-D', path.join(work, 'data'), '-w', '-l', path.join(work, 'server.log'), '-o', `-h 127.0.0.1 -p ${port} -c unix_socket_directories= -c fsync=off`, 'start'], { stdio: 'ignore' })
  query('postgres', "CREATE ROLE site_app LOGIN PASSWORD 'app-pw'")
  query('postgres', 'CREATE ROLE site_reader')
  query('postgres', 'CREATE DATABASE site OWNER site_app TEMPLATE template0')
  mkdirSync(path.join(work, 'site'))
  writeFileSync(path.join(work, 'site', 'schema.sql'), SCHEMA)
  const url = `postgres://site_app:app-pw@127.0.0.1:${port}/site`
  // CREATE in the public schema is no longer everybody's right since PostgreSQL 15; the owner of the database has it.
  pg('psql', ['-X', '-q', '-v', 'ON_ERROR_STOP=1', '-d', url, '-f', path.join(work, 'site', 'schema.sql')])
  writeFileSync(path.join(work, 'site', 'app.env'), `\ufeff# DATABASE_URL=postgres://comment\r\nDATABASE_URL="${url}"\r\nPGOPTIONS=-c statement_timeout=1\r\nPORT=8900\r\n`)
  archive = path.join(work, "it's a backup.dump")
  pg('pg_dump', ['-Fc', '-f', archive, '-d', url])
})
after(() => {
  if (!work) return
  if (existsSync(path.join(work, 'data', 'postmaster.pid'))) pg('pg_ctl', ['-D', path.join(work, 'data'), '-w', '-m', 'immediate', 'stop'], { stdio: 'ignore' })
  rmSync(work, { recursive: true, force: true, maxRetries: 10, retryDelay: 500 })
})

test('one plain pg_restore loses the rows of a table and the owner of the extensions, which is why the script exists', { skip }, () => {
  const owners = "SELECT string_agg(DISTINCT pg_get_userbyid(extowner), ' ') FROM pg_extension WHERE extname <> 'plpgsql'"
  query('postgres', 'CREATE DATABASE plain OWNER site_app TEMPLATE template0')
  assert.equal(pg('pg_restore', ['-U', 'postgres', '-d', 'plain', archive], { mayFail: true }).status, 1)
  assert.equal(query('plain', 'SELECT count(*) FROM runs'), '0')
  assert.deepEqual([query('site', owners), query('plain', owners)], ['site_app', 'postgres'])
  without('plain')
})

test('a trial restores everything, compares it, and leaves nothing behind', { skip }, () => {
  const was = { names: databases(), digest: query('site', DIGEST) }
  const run = restore({})
  assert.equal(run.code, 0, run.text)
  assert.match(run.text, /a backup\.dump（\d{4}-\d\d-\d\d \d\d:\d\d 做的）/)
  assert.match(run.text, /试恢复成功/)
  assert.match(run.text, /试验用的数据库已经删掉/)
  assert.deepEqual({ names: databases(), digest: query('site', DIGEST) }, was)
})

test('a live database of more than 700 MB is no problem', { skip }, () => {
  // Only looks large: the size of a database is the size of the files in its directory.
  const file = path.join(work, 'data', 'base', query('site', 'SELECT oid FROM pg_database WHERE datname = current_database()'), '999999999')
  try {
    writeFileSync(file, '')
    truncateSync(file, 800 * 1024 ** 2)
    const run = restore({})
    assert.match(run.text, /现在的数据库：site（.*，8\d\d MB）/)
    assert.equal(run.code, 0, run.text)
  } finally {
    rmSync(file, { force: true })
  }
})

test('a restore under a name of its own is the same as the original', { skip }, () => {
  const run = restore({ '-NewDatabase': 'site_old' })
  assert.equal(run.code, 0, run.text)
  assert.match(run.text, /恢复完成：site_old/)
  assert.match(run.text, /它有 2 项数据库升级，现在的 site 有 2 项/)
  assert.match(run.text, /表里的内容没有和现在比较/)
  assert.equal(query('site_old', DIGEST), query('site', DIGEST))
  assert.equal(query('site_old', "SELECT count(*) FROM pg_proc, unnest(proconfig) c WHERE c LIKE '%restore_backup%'"), '0')
  assert.notEqual(query('site_old', "SELECT count(*) FROM pg_statistic WHERE starelid = 'runs'::regclass"), '0')
})

test('names that must not be used are refused and nothing changes', { skip }, () => {
  if (!databases().includes('site_old')) assert.equal(restore({ '-NewDatabase': 'site_old' }).code, 0)
  query('site_old', 'DELETE FROM children')
  const was = [databases(), query('site', DIGEST), query('site_old', DIGEST)]
  for (const [name, says] of [['site', /就是现在的数据库/], [TRIAL, /是试恢复用的名字/], ['site_old', /已经有一个叫 site_old 的数据库/], ['20261226_ms', /只能用小写字母、数字和下划线.*字母开头.*最多 63 个字符/], ['SITE', /只能用小写字母/], ['dbname=site', /只能用小写字母/], ['a;b', /只能用小写字母/]]) {
    const run = restore({ '-NewDatabase': name })
    assert.equal(run.code, 2, run.text)
    assert.match(run.text, says)
    assert.match(run.text, /原来的数据库没有改动/)
  }
  assert.deepEqual([databases(), query('site', DIGEST), query('site_old', DIGEST)], was)
  without('site_old')
})

test('a quote left by a trailing backslash is explained before asking for missing parameters', { skip }, () => {
  const run = restore({ '-PgBin': 'bin" -Backup file.dump', '-Backup': undefined })
  assert.equal(run.code, 2, run.text)
  assert.match(run.text, /路径末尾不要写反斜杠/)
})

test('what a trial that was cut off has left is replaced, and a stranger with the same name is not touched', { skip }, () => {
  query('postgres', `CREATE DATABASE ${TRIAL}`)
  let run = restore({})
  assert.equal(run.code, 0, run.text)
  assert.match(run.text, /上一次的试验没有做完/)
  query('postgres', `CREATE DATABASE ${TRIAL}`)
  for (const theirs of [
    `COMMENT ON DATABASE ${TRIAL} IS 'mine'`,
    `COMMENT ON DATABASE ${TRIAL} IS NULL; CREATE TABLE kept_rows (id int)`,
    'DROP TABLE kept_rows; SELECT lo_create(1)',
    "SELECT lo_unlink(1); CREATE FUNCTION kept() RETURNS int LANGUAGE sql AS 'SELECT 1'",
  ]) {
    query(TRIAL, theirs)
    run = restore({})
    assert.equal(run.code, 2, run.text)
    assert.match(run.text, /不是这个脚本建的/)
  }
  assert.equal(query(TRIAL, 'SELECT kept()'), '1')
  query('postgres', `COMMENT ON DATABASE ${TRIAL} IS 'trial of Restore-Backup.ps1'`)
  run = restore({})
  assert.equal(run.code, 0, run.text)
  assert.match(run.text, /上一次的试验没有做完/)
  assert.ok(!databases().includes(TRIAL))
})

test('what differs from the live database is named, and a limit set on the database does not stop the script', { skip }, () => {
  query('site', `INSERT INTO children VALUES (3, 1); INSERT INTO kysely_migration VALUES ('three'); INSERT INTO U&"\\5907\\6599" VALUES (1)`)
  query('site', 'CREATE OR REPLACE FUNCTION fixed_path() RETURNS int LANGUAGE sql SET search_path = pg_catalog AS $$ SELECT 2 $$')
  query('postgres', 'ALTER DATABASE site SET statement_timeout = 1')
  query('postgres', 'ALTER DATABASE site CONNECTION LIMIT 77')
  try {
    const run = restore({})
    assert.equal(run.code, 1, run.text)
    assert.match(run.text, /public\.children：现在 3，恢复出来 2/)
    assert.match(run.text, /public\."备料"：现在 1，恢复出来 0/)
    assert.match(run.text, /function fixed_path\(\)：现在/)
    assert.match(run.text, /setting statement_timeout：现在 1，恢复出来 没有/)
    assert.match(run.text, /database：现在 .* 77 /)
    assert.match(run.text, /上面 6 项和现在的数据库不一样/)
    assert.ok(!databases().includes(TRIAL))
    const named = restore({ '-NewDatabase': 'site_before' })
    assert.equal(named.code, 1, named.text)
    assert.match(named.text, /setting statement_timeout：现在 1，恢复出来 没有/)
    assert.doesNotMatch(named.text, /children/)
    assert.match(named.text, /恢复完成：site_before/)
    assert.match(named.text, /它有 2 项数据库升级，现在的 site 有 3 项/)
  } finally {
    query('postgres', 'ALTER DATABASE site RESET statement_timeout')
    query('postgres', 'ALTER DATABASE site CONNECTION LIMIT -1')
    query('site', 'CREATE OR REPLACE FUNCTION fixed_path() RETURNS int LANGUAGE sql SET search_path = pg_catalog AS $$ SELECT 1 $$')
    query('site', `DELETE FROM children WHERE id = 3; DELETE FROM kysely_migration WHERE name = 'three'; DELETE FROM U&"\\5907\\6599"`)
    without('site_before')
  }
})

test('the database owner gets trusted extensions even when postgres owns one and another is gone', { skip }, () => {
  query('site', 'DROP EXTENSION pgcrypto, btree_gist; CREATE EXTENSION pgcrypto')
  try {
    const run = restore({ '-NewDatabase': 'site_crypto' })
    assert.equal(run.code, 0, run.text)
    assert.equal(query('site_crypto', "SELECT count(*) FROM pg_extension WHERE extname IN ('pgcrypto', 'btree_gist') AND extowner = 'site_app'::regrole"), '2')
  } finally {
    query('site', 'DROP EXTENSION pgcrypto; SET ROLE site_app; CREATE EXTENSION pgcrypto; CREATE EXTENSION btree_gist')
    without('site_crypto')
  }
})

test('an extension that the database owner cannot create again is named, also under a name of its own', { skip }, () => {
  const dump = path.join(work, 'helper.dump')
  query('postgres', 'CREATE ROLE helper; GRANT CREATE ON DATABASE site TO helper')
  query('site', "GRANT CREATE ON SCHEMA public TO helper; SET ROLE helper; CREATE EXTENSION citext SCHEMA public VERSION '1.4'; RESET ROLE; CREATE EXTENSION hstore SCHEMA guard")
  try {
    query('site', 'ALTER ROLE site_app SUPERUSER; SET ROLE site_app; CREATE EXTENSION dblink; RESET ROLE; ALTER ROLE site_app NOSUPERUSER')
    pg('pg_dump', ['-U', 'postgres', '-Fc', '-f', dump, '-d', 'site'])
    for (const name of [undefined, 'site_helper']) {
      const run = restore({ '-Backup': dump, ...(name && { '-NewDatabase': name }) })
      assert.equal(run.code, 1, run.text)
      assert.match(run.text, /extension dblink：现在 \S+ site_app，恢复出来 \S+ postgres/)
      assert.match(run.text, /extension citext：现在 1\.4 helper，恢复出来 \S+ site_app/)
      assert.doesNotMatch(run.text, /extension (hstore|pgcrypto)：|permission denied/)
    }
    assert.equal(query('site_helper', "SELECT extnamespace::regnamespace FROM pg_extension WHERE extname = 'hstore'"), 'guard')
  } finally {
    without('site_helper')
    query('site', 'DROP EXTENSION IF EXISTS citext, dblink, hstore; REVOKE CREATE ON SCHEMA public FROM helper')
    query('postgres', 'REVOKE CREATE ON DATABASE site FROM helper; DROP ROLE helper')
  }
})

test('a backup without data is never called restored', { skip }, () => {
  const dump = path.join(work, 'empty.dump')
  pg('pg_dump', ['-U', 'postgres', '-Fc', '--schema-only', '-f', dump, '-d', 'site'])
  const run = restore({ '-Backup': dump, '-NewDatabase': 'site_empty' })
  assert.equal(run.code, 2, run.text)
  assert.match(run.text, /没有数据库升级的记录/)
  assert.doesNotMatch(run.text, /恢复完成/)
  without('site_empty')
})

test('a large backup needs space even when the live database is small, unless checked by hand', { skip: skip || (!WINDOWS && 'the script only looks at Windows disks') }, () => {
  const before = 'function Get-PSDrive { param($Name) [pscustomobject]@{ Free = 2GB } }; function Get-Item { param($LiteralPath) [pscustomobject]@{ Length = 512MB } }'
  const run = restore({}, { before })
  assert.equal(run.code, 2, run.text)
  assert.match(run.text, /[A-Z] 盘的空间不够：还空着 2\.0 GB，至少要 5 GB。请先腾出空间.*-DiskChecked 再运行/)
  assert.ok(!databases().includes(TRIAL))
  const checked = restore({ '-DiskChecked': true }, { before })
  assert.equal(checked.code, 0, checked.text)
})

test('the disk of another machine cannot be seen, so somebody has to say that it was checked', { skip: skip || (process.platform === 'darwin' && 'needs a second loopback address') }, async () => {
  // Through this the server sees a client whose address is not its own.
  const proxy = spawn(process.execPath, ['-e', `
    const net = require('node:net')
    net.createServer(a => {
      const b = net.connect({ host: '127.0.0.1', port: ${port}, localAddress: '127.0.0.2' })
      a.on('error', () => b.destroy()); b.on('error', () => a.destroy()); a.pipe(b).pipe(a)
    }).listen(0, '127.0.0.1', function () { console.log(this.address().port) })`], { stdio: ['ignore', 'pipe', 'inherit'] })
  try {
    const [through] = await once(proxy.stdout, 'data')
    const file = path.join(work, 'site', 'far.env')
    writeFileSync(file, `DATABASE_URL=postgres://site_app:app-pw@127.0.0.1:${String(through).trim()}/site\n`)
    const run = restore({ '-EnvFile': file })
    assert.equal(run.code, 2, run.text)
    assert.match(run.text, /数据库不在这台机器上.*至少空着 1 GB.*-DiskChecked/)
    assert.ok(!databases().includes(TRIAL))
    const checked = restore({ '-EnvFile': file, '-DiskChecked': true })
    assert.equal(checked.code, 0, checked.text)
  } finally {
    proxy.kill()
  }
})

test('a damaged backup is never called restored', { skip }, () => {
  const bytes = readFileSync(archive)
  const cut = path.join(work, 'cut.dump')
  writeFileSync(cut, bytes.subarray(0, Math.floor(bytes.length / 2)))
  const was = [databases(), query('site', DIGEST)]
  const trial = restore({ '-Backup': cut })
  assert.equal(trial.code, 2, trial.text)
  assert.match(trial.text, /停在「|读不了这份备份/)
  assert.doesNotMatch(trial.text, /试恢复成功|试恢复做完了|没做完的 metasheet_restore_test 还留着/)
  assert.deepEqual([databases(), query('site', DIGEST)], was)
  const named = restore({ '-Backup': cut, '-NewDatabase': 'half' })
  assert.equal(named.code, 2, named.text)
  assert.doesNotMatch(named.text, /恢复完成/)
  if (databases().includes('half')) assert.match(named.text, /没做完的 half 还留着/)
  without('half')
  assert.equal(restore({ '-Backup': path.join(work, 'nothing.dump') }).code, 2)
})

test('Ctrl+C during the data step leaves the named database and says so once', { skip: skip || (WINDOWS && 'needs SIGINT') }, () => {
  const bin = path.join(work, 'interrupt')
  mkdirSync(bin)
  for (const name of ['psql', 'createdb']) symlinkSync(program(name), path.join(bin, name))
  writeFileSync(path.join(bin, 'pg_restore'), `#!/bin/sh
case " $* " in *" --section=data "*) kill -INT "$PPID" || exit 1; exec sleep 2;; esac
exec "${program('pg_restore')}" "$@"
`, { mode: 0o755 })
  try {
    const run = restore({ '-PgBin': bin, '-NewDatabase': 'interrupted' })
    assert.doesNotMatch(run.text, /没有做成|恢复完成/)
    assert.equal(run.text.match(/没做完的 interrupted 还留着/g)?.length, 1, run.text)
    assert.ok(databases().includes('interrupted'))
  } finally {
    without('interrupted')
  }
})

test('the password is asked for only when the server wants one', { skip }, () => {
  const env = { PGPASSFILE: path.join(work, 'no-such-file') }
  const typed = password => `function Read-Host { param($Prompt, [switch]$AsSecureString) ConvertTo-SecureString '${password}' -AsPlainText -Force }`
  const right = restore({}, { env, before: typed('admin-pw') })
  assert.equal(right.code, 0, right.text)
  const wrong = restore({}, { env, before: typed('not it') })
  assert.equal(wrong.code, 2, wrong.text)
  assert.match(wrong.text, /password authentication failed/)
  assert.match(wrong.text, /postgres 登录失败.*密码不对.*重新运行命令/)
  assert.ok(!databases().includes(TRIAL))
  const was = [databases(), query('site', DIGEST)]
  const nobody = restore({}, { env })
  const failed = restore({}, { env, before: 'function Read-Host { throw "prompt failed" }' })
  for (const run of [nobody, failed]) {
    assert.equal(run.code, 2, run.text)
    assert.match(run.text, /需要 postgres 的密码.*不能询问.*没有改动任何数据库.*普通 PowerShell 窗口.*%APPDATA%\\postgresql\\pgpass\.conf.*主机:端口:\*:postgres:密码.*只允许.*Windows 账户读取.*用完后删除/)
    assert.match(run.text, /原来的数据库没有改动/)
    assert.doesNotMatch(run.text, /prompt failed/)
  }
  assert.deepEqual([databases(), query('site', DIGEST)], was)
  assert.doesNotMatch(right.text + wrong.text + nobody.text + failed.text, /admin-pw|app-pw/)
})

test('site logins stay off command lines and mixed percent escapes work', { skip }, () => {
  const file = path.join(work, 'site', 'percent.env')
  writeFileSync(file, `DATABASE_URL=postgres://site_app:50%ready%2F%40@127.0.0.1:${port}/site\n`)
  const args = { '-EnvFile': file }
  const seen = path.join(work, 'arguments.txt')
  if (!WINDOWS) {
    // Stand-ins that write down what they are called with.
    args['-PgBin'] = path.join(work, 'watched')
    mkdirSync(args['-PgBin'])
    for (const name of ['psql', 'pg_restore', 'createdb']) {
      writeFileSync(path.join(args['-PgBin'], name), `#!/bin/sh\nprintf '%s\\n' "$*" >> '${seen}'\nexec '${program(name)}' "$@"\n`)
      chmodSync(path.join(args['-PgBin'], name), 0o755)
    }
  }
  query('postgres', "ALTER ROLE site_app PASSWORD '50%ready%2F@'")
  try {
    const run = restore(args)
    assert.equal(run.code, 0, run.text)
    writeFileSync(file, `DATABASE_URL=postgres://other:unused@127.0.0.1:${port}/site?connect_timeout=5&user=site_app&password=50%25ready%252F%40&application_name=restore\nPGPASSFILE=${environment.PGPASSFILE}\n`)
    const login = restore(args, { before: 'Remove-Item Env:PGPASSFILE', after: "if (Test-Path Env:PGPASSFILE) { throw 'PGPASSFILE was left behind' }" })
    assert.equal(login.code, 0, login.text)
    assert.doesNotMatch(run.text + login.text, /ready|unused/)
    if (!WINDOWS) {
      const calls = readFileSync(seen, 'utf8')
      assert.match(calls, /postgres:\/\/127\.0\.0\.1:\d+\/site\?connect_timeout=5&application_name=restore /)
      assert.doesNotMatch(calls, /ready|unused|user=|password=/)
      assert.match(calls, /metasheet_restore_test trial of Restore-Backup\.ps1/)
    }
  } finally {
    query('postgres', "ALTER ROLE site_app PASSWORD 'app-pw'")
  }
})

test('programs of another version are refused', { skip: skip || (WINDOWS && 'needs a stand-in for a program') }, () => {
  const other = path.join(work, 'other')
  mkdirSync(other)
  for (const name of ['psql', 'createdb', 'dropdb']) symlinkSync(program(name), path.join(other, name))
  writeFileSync(path.join(other, 'pg_restore'), '#!/bin/sh\necho "pg_restore (PostgreSQL) 9.6.1"\n')
  chmodSync(path.join(other, 'pg_restore'), 0o755)
  const run = restore({ '-PgBin': other })
  assert.equal(run.code, 2, run.text)
  assert.match(run.text, /-PgBin 也要用 \d+ 的 bin 目录/)
  assert.ok(!databases().includes(TRIAL))
})
