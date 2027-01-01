#!/usr/bin/env bash
# install arguments, then backup directory, custody directory and trusted backup digest.
set -euo pipefail
# shellcheck source=scripts/ops/stock-prep-offline-recovery.sh
source "$(dirname "$0")/stock-prep-offline-recovery.sh"
[[ $# == 7 ]] || fail B4_INPUT
inputs "$1" "$2" "$3" "$4"
locations "$5" "$6"
preflight
fresh_directory
validate_backup "$7"
prepare
# The new JWT signing key and Postgres password stay local to this instance.
sed -i '/^ENCRYPTION_/d' "$state/instance.env"
cat "$vault/encryption" >> "$state/instance.env"
cp -- "$vault"/{accounts.json,source.password,packs.json,mapping.json,sandbox.env} "$state/"
start_db
blank_db
dc run --rm --no-deps --pull never -T backend node --input-type=module <<'NODE'
import { createRequire } from 'node:module'
import { readFileSync } from 'node:fs'
import { scenario, sourceConfig, prepareSource } from '/offline/stock-prep-offline-sandbox.mjs'
const { Client } = createRequire('/app/packages/core-backend/package.json')('pg')
const db = new Client(sourceConfig(process.env.DATABASE_URL))
try {
  await db.connect()
  await prepareSource(db, scenario(process.env), readFileSync('/instance/source.password','utf8'))
} catch {
  console.error('B4_SOURCE_INIT')
  process.exitCode = 1
} finally { await db.end() }
NODE
pg pg_restore -U metasheet -d "offline_plm_$sample" --single-transaction --exit-on-error < "$backup/source.dump" 2>"$state/source-restore.log" || fail B4_SOURCE_RESTORE
pg pg_restore -U metasheet -d metasheet --single-transaction --exit-on-error < "$backup/app.dump" 2>"$state/app-restore.log" || fail B4_APP_RESTORE
quiet_db
[[ $(sql 'SELECT count(*) FROM user_sessions') == 0 ]] || fail B4_SESSIONS
snapshot > "$state/restored.txt"
cmp -s "$backup/database.txt" "$state/restored.txt" || fail B4_DIFFERENCE
for volume in uploads attachments; do
  files rw "$volume" -xf - < "$backup/$volume.tar"
  files ro "$volume" -df - < "$backup/$volume.tar" || fail B4_VOLUME
done
sql 'SELECT name FROM kysely_migration' | sort > "$state/migrations"
start_app true
live users recheck
live sandbox recheck
business_checks
live human rewrite
business_checks
record
echo "B4_RESTORED seconds=$SECONDS differences=0 prior_sessions=0"
