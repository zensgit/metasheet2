#!/usr/bin/env bash
# Recovery is limited to a sealed, synthetic B3 instance.
set -euo pipefail
# shellcheck source=scripts/ops/stock-prep-offline-instance.sh
source "$(dirname -- "${BASH_SOURCE[0]}")/stock-prep-offline-instance.sh"

manifest() {
  (
    cd "$backup" || exit 1
    for file in app.dump source.dump uploads.tar attachments.tar database.txt metadata; do
      [[ -f $file ]] || exit 1
      sha256sum -- "$file" || exit 1
    done
    cd "$vault" || exit 1
    for file in encryption source.password accounts.json sandbox.env packs.json mapping.json; do
      [[ -f $file ]] || exit 1
      sha256sum -- "$file" || exit 1
    done
  )
}
seal_backup() {
  local checksums receipt
  checksums=$(mktemp "$backup/.CHECKSUMS.XXXXXX") || fail B4_INCOMPLETE
  if ! manifest > "$checksums"; then
    rm -f -- "$checksums"
    fail B4_INCOMPLETE
  fi
  [[ -s "$checksums" ]] || { rm -f -- "$checksums"; fail B4_INCOMPLETE; }
  receipt=$(sha256sum "$checksums" | cut -d' ' -f1)
  [[ $receipt =~ ^[a-f0-9]{64}$ ]] || { rm -f -- "$checksums"; fail B4_DIGEST; }
  mv -f -- "$checksums" "$backup/CHECKSUMS"
  printf '%s\n' "$receipt"
}
validate_backup() {
  [[ $1 =~ ^[a-f0-9]{64}$ && $(sha256sum "$backup/CHECKSUMS" | cut -d' ' -f1) == "$1" ]] || fail B4_DIGEST
  manifest | cmp -s - "$backup/CHECKSUMS" || fail B4_INCOMPLETE
  [[ $(<"$backup/metadata") == "$sample $digest $image" ]] || fail B4_VERSION
}
locations() {
  [[ $1 == /* && $2 == /* && ! -L $1 && ! -L $2 ]] || fail B4_PATH
  backup=$(realpath -m "$1")
  vault=$(realpath -m "$2")
  for folder in "$backup" "$vault"; do
    [[ $folder != "$state" && $folder != "$state/"* && $folder != "$root/"* ]] || fail B4_PATH
  done
  [[ $backup != "$vault" && $backup != "$vault/"* && $vault != "$backup/"* ]] || fail B4_PATH
  projects=true
}
# This narrow exercise restores no queued work, Redis or login sessions.
quiet_db() {
  local pending
  pending=$(dc exec -T postgres psql -X -qAt -U metasheet -d metasheet -v ON_ERROR_STOP=1 <<'SQL'
SELECT format('SELECT count(*) FROM %I HAVING count(*) > 0;', tablename)
FROM pg_tables WHERE schemaname='public' AND tablename ~
 '(outbox|_jobs|_tasks|deliveries|tokens|schedules|webhooks|retries|retry|_queue|job_runs|sync_runs|outbound_intent|automation_rules)' \gexec
SQL
)
  [[ -z $pending ]] || fail B4_PENDING
  [[ $(sql "SELECT count(*)=1 AND bool_and(kind='data-source:sql-readonly' AND id='offline-system-$sample') FROM integration_external_systems") == t ]] || fail B4_EXTERNAL
  [[ $(sql "SELECT count(*)=1 AND bool_and(id='offline-source-$sample') FROM data_sources") == t ]] || fail B4_SOURCE
}
# Compare only stable application data. Audit, sessions and cache are not row identities.
snapshot() {
  local table
  sql "SELECT extname,extversion,pg_get_userbyid(extowner) FROM pg_extension ORDER BY 1;
    SELECT tablename,tableowner FROM pg_tables WHERE schemaname='public' ORDER BY 1;
    SELECT p.proname,pg_get_function_identity_arguments(p.oid),pg_get_userbyid(p.proowner),md5(p.prosrc)
    FROM pg_proc p JOIN pg_namespace n ON p.pronamespace=n.oid WHERE n.nspname='public' ORDER BY 1,2,3,4"
  for table in kysely_migration meta_records meta_fields user_roles user_orgs user_namespace_admissions \
      role_permissions spreadsheet_permissions record_permissions multitable_attachments; do
    sql "SELECT '$table',count(*),md5(string_agg(item,'|' ORDER BY item)) FROM (SELECT row_to_json(t)::text item FROM $table t) s"
  done
  sql 'SELECT count(*),md5(string_agg(id::text || role || is_admin::text,chr(44) ORDER BY id)) FROM users'
}
pg() { dc exec -T postgres "$@"; }
files() {
  local mode=$1 volume=$2
  [[ $mode == ro || $mode == rw ]] || fail B4_MODE
  shift 2
  clean_docker run --rm -i --network none --pull never --read-only -v "${project}_$volume:/files:$mode" \
     --entrypoint tar "ghcr.io/zensgit/metasheet2-backend:$image" -C /files "$@"
}
business_checks() {
  live human verify
  live attachment verify
}
