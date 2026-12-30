#!/usr/bin/env bash
# Shared gates for synthetic installations. No service is started when sourcing this file.
set -euo pipefail
umask 077
export LC_ALL=C
root=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)
fail() { echo "$1" >&2; exit 1; }

inputs() {
  [[ $# == 4 && $1 == /* && $1 != *:* && $1 != *$'\n'* && $2 =~ ^(alpha|beta)$ &&
     $3 =~ ^[1-9][0-9]{3,4}$ && $4 =~ ^[a-f0-9]{64}$ ]] || fail B3_INPUT
  (( $3 >= 1024 && $3 <= 65535 )) || fail B3_INPUT
  [[ ! -L $1 ]] || fail B3_OCCUPIED
  state=$(realpath -m -- "$1")
  [[ "$state" != "$root" && "$state" != "$root/"* && -d $(dirname -- "$state") ]] || fail B3_INPUT
  sample=$2 port=$3 digest=$4
  project="ms2lab$(printf '%s' "$state" | sha256sum | cut -c1-16)"
}

fresh_directory() { [[ ! -e $state && ! -L $state ]] || fail B3_OCCUPIED; }

engine() {
  [[ -z ${DOCKER_CONTEXT:-} && ${DOCKER_HOST:-unix:///var/run/docker.sock} == unix:///* ]] || fail B3_ENGINE
  export DOCKER_HOST="${DOCKER_HOST:-unix:///var/run/docker.sock}"
}

preflight() {
  engine
  for cmd in docker curl ss sha256sum openssl flock; do command -v "$cmd" >/dev/null || fail B3_TOOLS; done
  cd "$root"
  printf '%s  KIT.SHA256\n' "$digest" | sha256sum --strict --status -c - || fail B3_KIT
  (
    shopt -s dotglob nullglob
    entries=(*)
    [[ ${#entries[@]} == 14 ]] || fail B3_TOOLS
    sha256sum images/SHA256SUMS stock-prep-offline-* | cmp -s - KIT.SHA256 || fail B3_TOOLS
    cd images
    sha256sum compose.yml images.env images.lock images.tar instance.env.example verify-images.sh | cmp -s - SHA256SUMS || fail B3_IMAGES
  )
  bash images/verify-images.sh --loaded >/dev/null || fail B3_IMAGES
  image=$(cut -d= -f2 images/images.env)
  [[ $image =~ ^[0-9a-f]{40}$ ]] || fail B3_IMAGES
  docker compose version >/dev/null
  exec 9<"$(dirname "$state")"
  flock -n 9 || fail B3_BUSY
}

clean_docker() {
  env -i PATH="$PATH" HOME="$HOME" DOCKER_HOST="${DOCKER_HOST:-unix:///var/run/docker.sock}" \
    LAB_ACCESS="${access:-ro}" LAB_STATE="$state" LAB_TOOLS="$root" LAB_CASE="$sample" LAB_PROJECTS="${projects:-false}" \
    docker "$@"
}
dc() {
  clean_docker compose --project-name "$project" --env-file "$root/images/images.env" \
    --env-file "$state/instance.env" -f "$root/images/compose.yml" -f "$root/stock-prep-offline-lab.yml" "$@"
}
check_free() {
  fresh_directory
  local kind found
  found=$(clean_docker container ls -aq --filter "label=com.docker.compose.project=$project")
  [[ -z $found ]] || fail B3_OCCUPIED
  for kind in volume network; do
    found=$(clean_docker "$kind" ls -q --filter "label=com.docker.compose.project=$project")
    [[ -z $found ]] || fail B3_OCCUPIED
  done
  found=$(clean_docker volume ls -q --filter "name=^${project}_")
  [[ -z $found ]] || fail B3_OCCUPIED
  found=$(ss -H -ltn "sport = :$port")
  [[ -z $found ]] || fail B3_PORT
  found=$(df -Pk "$(dirname "$state")" | awk 'END{print $4}')
  (( found >= 1048576 )) || fail B3_DISK
}
prepare() {
  check_free
  mkdir -m 700 -- "$state"
  {
    echo "WEB_PORT=$port"
    for key in POSTGRES_PASSWORD JWT_SECRET ENCRYPTION_KEY ENCRYPTION_SALT; do
      printf '%s=' "$key"
      openssl rand -hex 32
    done
  } > "$state/instance.env"
  clean_docker run --rm --pull never --network none --read-only --user "$(id -u):$(id -g)" \
    -v "$root:/offline:ro" -v "$state:/instance:rw" -e OFFLINE_CASE="$sample" -e OFFLINE_DIR=/instance \
    "ghcr.io/zensgit/metasheet2-backend:$image" node /offline/stock-prep-offline-sandbox.mjs config
  dc config --images | sort | cmp -s - <(cut -d ' ' -f1 images/images.lock | sort) || fail B3_COMPOSE
}
sql() { dc exec -T postgres psql -X -U metasheet -d metasheet -v ON_ERROR_STOP=1 -qAtc "$1" </dev/null; }
blank_db() {
  [[ $(sql "SELECT count(*) FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
    WHERE n.nspname !~ '^pg_' AND n.nspname <> 'information_schema'") == 0 ]] || fail B3_NOT_EMPTY
}
db_identity() { sql 'SELECT system_identifier FROM pg_control_system()'; }
start_db() {
  dc up -d --pull never --wait --wait-timeout 120 postgres redis > "$state/db.log" 2>&1 || fail B3_DATABASE
}
record() {
  local cluster
  cluster=$(db_identity)
  [[ $cluster =~ ^[0-9]+$ ]] || fail B3_DATABASE
  printf '%s\n' "$cluster" > "$state/cluster"
  printf '%s\n' "$project $sample $port $image $digest" > "$state/binding"
  (cd "$state"; sha256sum binding cluster instance.env source.password sandbox.env packs.json mapping.json accounts.json migrations) > "$state/seal"
}
existing() {
  [[ -f $state/seal && -f $state/binding && $(<"$state/binding") == "$project $sample $port $image $digest" ]] || fail B3_INSTANCE
  (cd "$state"; sha256sum --strict --status -c seal) || fail B3_CONFIG
  for volume in postgres-data redis-data attachments uploads; do
    [[ $(clean_docker volume inspect --format '{{index .Labels "com.docker.compose.project"}}' "${project}_$volume") == "$project" ]] || fail B3_VOLUME
  done
}
check_ledger() {
  [[ $3 =~ ^[1-9][0-9]*$ && $(wc -l < "$1") == "$3" ]] || fail B3_LEDGER
  cmp -s "$1" "$2" || fail B3_LEDGER
}
ledger() {
  sql 'SELECT name FROM kysely_migration' | sort > "$state/ledger"
  check_ledger "$state/migrations" "$state/ledger" "$(wc -l < "$state/migrations")"
}
migrate() {
  blank_db
  local phase arg count
  for phase in before apply after repeat; do
    arg=--list
    if [[ $phase == apply || $phase == repeat ]]; then arg=--latest; fi
    dc run --rm --pull never --no-deps -T backend node packages/core-backend/dist/src/db/migrate.js "$arg" \
      > "$state/$phase.log" 2>&1 </dev/null || fail "B3_MIGRATION_$phase"
    case $phase in
      before)
        grep -qx 'Applied: 0' "$state/before.log" || fail B3_NOT_EMPTY
        count=$(awk '/^Pending: /{print $2}' "$state/before.log")
        sed -n 's/^  - //p' "$state/before.log" | sort -u > "$state/migrations"
        dc run --rm --pull never --no-deps -T backend node -e '
          const p=require("./packages/core-backend/dist/src/db/migration-provider.js")
          p.createCoreBackendMigrationProvider({excludedNames:[]}).getMigrations().then(m=>console.log(Object.keys(m).join("\n")))
        ' </dev/null | sort > "$state/provider"
        check_ledger "$state/migrations" "$state/provider" "$count" ;;
      apply)
        [[ $(grep -c 'was executed successfully' "$state/apply.log") == "$count" ]] || fail B3_APPLIED ;;
      after)
        grep -qx "Applied: $count" "$state/after.log" || fail B3_APPLIED
        grep -qx 'Pending: 0' "$state/after.log" || fail B3_PENDING
        ledger ;;
      repeat)
        if grep -q 'was executed successfully' "$state/repeat.log"; then fail B3_REPEAT; fi
        ledger ;;
    esac
  done
  echo "migrations=$count excluded=0 failed=0 pending=0 repeated=0"
}
seed() {
  access=rw dc run --rm --pull never --no-deps -T --user "$(id -u):$(id -g)" \
    backend node "/offline/stock-prep-offline-$1.mjs" seed </dev/null
}
live() { dc exec -T backend node "/offline/stock-prep-offline-$1.mjs" "$2" </dev/null; }
healthy() {
  curl -fsS --noproxy '*' --max-time 5 "http://127.0.0.1:$port/api/health" 2>/dev/null |
    dc exec -T backend node -e '
      const r=JSON.parse(require("node:fs").readFileSync(0,"utf8"))
      if (r.status!=="ok" || !r.ok || r.build?.commit!==process.argv[1]) process.exit(1)
    ' "$image" 2>/dev/null
}
start_app() {
  projects=$1
  dc up -d --pull never backend web > "$state/start.log" 2>&1 </dev/null || fail B3_START
  for _ in {1..60}; do if healthy; then return; fi; sleep 2; done
  fail B3_HEALTH
}
recheck() {
  [[ $(db_identity) == "$(<"$state/cluster")" ]] || fail B3_CLUSTER
  ledger
  healthy || fail B3_HEALTH
  live users recheck
  live sandbox recheck
}
