#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
PACKAGE_ARCHIVE="${1:-${PACKAGE_ARCHIVE:-}}"
DEPLOY_ROOT="${DEPLOY_ROOT:-${ROOT_DIR}}"
ENV_FILE="${ENV_FILE:-${DEPLOY_ROOT}/docker/app.env}"
API_BASE="${API_BASE:-http://127.0.0.1/api}"
BASE_URL="${BASE_URL:-http://127.0.0.1}"
CHECK_NGINX="${CHECK_NGINX:-1}"
EXTRACT_PARENT="${EXTRACT_PARENT:-${TMPDIR:-/tmp}}"
SERVICE_MANAGER="${SERVICE_MANAGER:-pm2}"
INSTALL_DEPS="${INSTALL_DEPS:-1}"
BUILD_WEB="${BUILD_WEB:-0}"
BUILD_BACKEND="${BUILD_BACKEND:-0}"
RUN_MIGRATIONS="${RUN_MIGRATIONS:-1}"
RESUME_ACTIVATION="${RESUME_ACTIVATION:-0}"
RESTART_SERVICE="${RESTART_SERVICE:-1}"
RELOAD_NGINX="${RELOAD_NGINX:-1}"
RUN_HEALTHCHECK="${RUN_HEALTHCHECK:-1}"

extract_root=""
activation_state=""
activation_phase=""
state_temp=""

function die() {
  echo "[multitable-onprem-apply-package] ERROR: $*" >&2
  exit 1
}

function info() {
  echo "[multitable-onprem-apply-package] $*" >&2
}

function run() {
  info "+ $*"
  "$@"
}

function abs_path() {
  local input="$1"
  if [[ -d "$input" ]]; then
    (cd "$input" && pwd)
  else
    local dir
    local base
    dir="$(dirname "$input")"
    base="$(basename "$input")"
    (cd "$dir" && printf '%s/%s\n' "$(pwd)" "$base")
  fi
}

function require_cmd() {
  local name="$1"
  command -v "$name" >/dev/null 2>&1 || die "Missing required command: ${name}"
}

function extract_package() {
  local archive="$1"
  local target="$2"

  case "$archive" in
    *.tgz|*.tar.gz)
      require_cmd tar
      run tar -xzf "$archive" -C "$target"
      ;;
    *.zip)
      require_cmd unzip
      run unzip -q "$archive" -d "$target"
      ;;
    *)
      die "Unsupported package extension (expected .zip, .tgz, or .tar.gz): ${archive}"
      ;;
  esac
}

function find_package_root() {
  local target="$1"
  local first_dir
  first_dir="$(find "$target" -mindepth 1 -maxdepth 1 -type d | head -n 1)"
  [[ -n "$first_dir" ]] || die "Failed to locate extracted package root in ${target}"
  printf '%s\n' "$first_dir"
}

function cleanup() {
  local result=$?
  if [[ "$activation_phase" == migrating ]]; then
    # A failed client can have lost the response to a committed transaction.
    local observed
    if observed="$(migration_ledger)" && [[ "$observed" == "$before" && "$(activation_identity)" == "$install_identity" ]]; then
      rm -- "$activation_state"
    else
      info 'PACKAGE_MIGRATION_UNCONFIRMED: keep the recovery state and rerun with RESUME_ACTIVATION=1 using the original inputs.'
    fi
  fi
  if [[ "$result" != 0 && "$activation_phase" == committed ]]; then
    info "PACKAGE_ACTIVATION_INCOMPLETE (exit ${result}): database migration succeeded; activation is incomplete."
    info "After correcting the failure, rerun the same command with RESUME_ACTIVATION=1 and the original archive, env file and approved migration plan."
    info "Recovery state: ${activation_state}"
  fi
  [[ -n "$state_temp" ]] && rm -f -- "$state_temp" || true
  [[ -n "$extract_root" ]] && rm -rf "$extract_root" || true
}
trap cleanup EXIT

function prepare_staged_backend() (
  local -r staged_root="$1"
  local -r runtime_dir="${staged_root}/packages/core-backend/dist/src/db"

  run env ENV_FILE="$ENV_FILE" REQUIRE_ATTENDANCE_ONLY="${REQUIRE_ATTENDANCE_ONLY:-0}" \
    bash "${staged_root}/scripts/ops/attendance-onprem-env-check.sh"

  if [[ "$INSTALL_DEPS" == "1" ]]; then
    (cd "$staged_root" && run pnpm install --frozen-lockfile)
  else
    # Reuse the installed dependencies without allowing pnpm to mutate them.
    for workspace in . packages/core-backend; do
      local live_modules="${DEPLOY_ROOT}/${workspace}/node_modules"
      if [[ -d "$live_modules" ]]; then
        run ln -s "$live_modules" "${staged_root}/${workspace}/node_modules"
      fi
    done
  fi

  if [[ "$BUILD_BACKEND" == "1" ]]; then
    (cd "$staged_root" && run pnpm --filter @metasheet/core-backend build)
  fi
  [[ -f "${runtime_dir}/migrate.js" ]] || die 'Staged backend migration entry point is missing'
)

function staged_database_command() (
  local -r migrate="$1"
  shift
  # Match the installed runtime's working directory for relative secret-file paths.
  cd "$DEPLOY_ROOT" || exit 1
  set +u
  set -a
  # shellcheck disable=SC1090
  source "$ENV_FILE" || exit 1
  set +a
  set -u
  run env NODE_ENV=production node "$migrate" "$@"
)

function migration_ledger() {
  local line
  line="$(staged_database_command "$staged_migrate" --ledger | sed -n '/^MIGRATION_LEDGER_SHA256=/p')" || return 1
  [[ "$line" =~ ^MIGRATION_LEDGER_SHA256=[a-f0-9]{64}$ ]] || return 1
  printf '%s\n' "${line#*=}"
}

function save_activation_state() {
  state_temp="$(mktemp "${activation_state}.XXXXXX")"
  printf '%s\n' "$1" > "$state_temp"
  sync -- "$state_temp"
  mv -T -- "$state_temp" "$activation_state"
  state_temp=""
  sync -- "$DEPLOY_ROOT"
}

function hash_file() {
  # Hash stdin so unusual file names do not affect the digest format.
  sha256sum < "$1" | cut -d ' ' -f 1
}

function activation_identity() {
  local archive plan config
  archive="$(hash_file "$PACKAGE_ARCHIVE")" || return
  plan="$(hash_file "$MIGRATION_PLAN")" || return
  config="$(hash_file "$ENV_FILE")" || return
  printf '%s\0' "$DEPLOY_ROOT" "$archive" "$plan" "$ENV_FILE" "$config" "$INSTALL_DEPS" "$BUILD_BACKEND" \
    "$BUILD_WEB" "$SERVICE_MANAGER" "$RESTART_SERVICE" "$RELOAD_NGINX" "$RUN_HEALTHCHECK" "$CHECK_NGINX" \
    "$API_BASE" "$BASE_URL" "${PM2_APP_NAME:-metasheet-backend}" "${SYSTEMD_SERVICE_NAME:-metasheet-backend.service}" \
    "${PM2_HOME:-}" "${ROOT_DIR_OVERRIDE:-}" "${WEB_DIST_SOURCE:-}" "${WEB_DIST_TARGET:-}" \
    | sha256sum | cut -d ' ' -f 1
}

[[ -n "$PACKAGE_ARCHIVE" ]] || die "Usage: scripts/ops/multitable-onprem-apply-package.sh <package.zip|package.tgz>"
[[ -f "$PACKAGE_ARCHIVE" ]] || die "Package archive not found: ${PACKAGE_ARCHIVE}"
[[ "$RESUME_ACTIVATION" == 0 || "$RESUME_ACTIVATION" == 1 ]] || die 'RESUME_ACTIVATION must be 0 or 1'
if [[ "$RESUME_ACTIVATION" == 1 && "$RUN_MIGRATIONS" != 1 ]]; then
  die 'Resume requires the original migration-enabled invocation (RUN_MIGRATIONS=1)'
fi
if [[ "$RUN_MIGRATIONS" == "1" ]]; then
  [[ -n "${MIGRATION_PLAN:-}" && -f "$MIGRATION_PLAN" ]] || die "MIGRATION_PLAN must name the approved database migration plan"
  MIGRATION_PLAN="$(abs_path "$MIGRATION_PLAN")"
  export MIGRATION_PLAN
fi

PACKAGE_ARCHIVE="$(abs_path "$PACKAGE_ARCHIVE")"
DEPLOY_ROOT="$(realpath -m -- "$DEPLOY_ROOT")"
EXTRACT_PARENT="$(realpath -m -- "$EXTRACT_PARENT")"
[[ -f "$ENV_FILE" ]] || die "ENV_FILE not found: ${ENV_FILE}"
ENV_FILE="$(abs_path "$ENV_FILE")"
activation_state="${DEPLOY_ROOT}/.metasheet-package-activation"
if [[ "$RUN_MIGRATIONS" == 1 && "$RESUME_ACTIVATION" == 0 && ! -d "$DEPLOY_ROOT" ]]; then
  run mkdir -p "$DEPLOY_ROOT"
fi
if [[ -d "$DEPLOY_ROOT" ]]; then
  require_cmd flock
  exec {deploy_lock}<"$DEPLOY_ROOT"
  flock -n "$deploy_lock" || die 'An installer already holds the deployment lock'
fi
if [[ "$RESUME_ACTIVATION" == 1 ]]; then
  [[ -f "$activation_state" && ! -L "$activation_state" ]] || die 'No committed activation state or pending attempt to resume'
elif [[ -e "$activation_state" || -L "$activation_state" ]]; then
  die 'Activation is incomplete. Correct the previous failure and rerun with RESUME_ACTIVATION=1 using the original inputs.'
elif [[ "$RUN_MIGRATIONS" == 1 && ! -w "$DEPLOY_ROOT" ]]; then
  die 'Deployment directory is not writable. No migration started. Restore write access and retry the original command.'
fi
if [[ "$RUN_MIGRATIONS" == "1" && ( "$EXTRACT_PARENT" == "$DEPLOY_ROOT" || "$EXTRACT_PARENT" == "$DEPLOY_ROOT/"* ) ]]; then
  die 'EXTRACT_PARENT must be outside the deployment root for a migration upgrade'
fi
if [[ "$RUN_MIGRATIONS" == 1 ]]; then
  require_cmd sha256sum
  require_cmd sync
  install_identity="$(activation_identity)"
  if [[ "$RESUME_ACTIVATION" == 1 ]]; then
    saved_state="$(cat -- "$activation_state")"
    case "$saved_state" in
      "$install_identity") activation_phase=committed ;;
      "pending:$install_identity") activation_phase=pending ;;
      *) die 'Activation inputs differ from the recorded attempt' ;;
    esac
  fi
fi
mkdir -p "$EXTRACT_PARENT"

extract_root="$(mktemp -d "${EXTRACT_PARENT%/}/package-apply-XXXXXX")"

info "Package archive: ${PACKAGE_ARCHIVE}"
info "Deploy root: ${DEPLOY_ROOT}"
info "Extract root: ${extract_root}"

extract_package "$PACKAGE_ARCHIVE" "$extract_root"
package_root="$(find_package_root "$extract_root")"

[[ -f "${package_root}/scripts/ops/multitable-onprem-package-upgrade.sh" ]] || die "Extracted package is missing multitable upgrade helper"
[[ ! -e "${package_root}/.metasheet-package-activation" && ! -L "${package_root}/.metasheet-package-activation" ]] \
  || die 'Archive contains the reserved activation state path'

if [[ "$RUN_MIGRATIONS" == "1" ]]; then
  prepare_staged_backend "$package_root"
  [[ "$(activation_identity)" == "$install_identity" ]] || die 'Activation inputs changed during staging'
  staged_migrate="${package_root}/packages/core-backend/dist/src/db/migrate.js"
  plan_ledgers="$(node -e '
    const plan = JSON.parse(require("node:fs").readFileSync(process.argv[1], "utf8"));
    const digest = value => typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
    if (plan.direction !== "up" || !digest(plan.before) || !digest(plan.after)) process.exit(1);
    console.log(plan.before, plan.after);
  ' "$MIGRATION_PLAN")"
  read -r before after <<< "$plan_ledgers"
  ledger="$(migration_ledger)" || die 'Could not confirm the current database ledger'
  [[ "$(activation_identity)" == "$install_identity" ]] || die 'Activation inputs changed during the database check'
  if [[ "$RESUME_ACTIVATION" == 1 ]]; then
    # No recorded success and no transition (including a no-op plan) cannot authorize activation.
    if [[ "$activation_phase" == pending && "$ledger" == "$before" ]]; then
      rm -- "$activation_state"
      die 'Still at the approved pre-migration ledger. No activation performed. Retry the original command without RESUME_ACTIVATION.'
    fi
    [[ "$ledger" == "$after" ]] || die 'Current database ledger does not match the approved post-migration ledger'
    info 'Confirmed the committed ledger; resuming activation without running migrations'
  else
    [[ "$ledger" == "$before" ]] || die 'PACKAGE_MIGRATION_PLAN_CHANGED: current ledger differs from the approved starting point'
    # Persist intent before the transaction. A crash after COMMIT must leave a way to check its outcome.
    save_activation_state "pending:$install_identity"
    info 'Running approved migrations from staging before changing live files'
    activation_phase=migrating
    staged_database_command "$staged_migrate" --apply-package-plan "$MIGRATION_PLAN" up
  fi
  if [[ "$activation_phase" != committed ]]; then
    activation_phase=committed
    save_activation_state "$install_identity"
    info 'Approved migrations complete; activating the package'
  fi
  [[ "$(activation_identity)" == "$install_identity" ]] || die 'Activation inputs changed before updating live files'
  # Dependency preflight installs a disposable tree. The live helper activates its own
  # dependencies at the installation path. Removing staged symlinks leaves live deps intact.
  find "$package_root" -name node_modules -prune -exec rm -rf -- {} +
  RUN_MIGRATIONS=0
  BUILD_BACKEND=0
fi

run mkdir -p "${DEPLOY_ROOT}/output/logs"
run cp -R "${package_root}/." "${DEPLOY_ROOT}"
run chmod +x "${DEPLOY_ROOT}/scripts/ops/"*.sh

cd "$DEPLOY_ROOT"
(
  # The installer holds the lock. A service started by the helper must not inherit it.
  if [[ -v deploy_lock ]]; then exec {deploy_lock}<&-; fi
  run env \
  ENV_FILE="$ENV_FILE" \
  API_BASE="$API_BASE" \
  BASE_URL="$BASE_URL" \
  CHECK_NGINX="$CHECK_NGINX" \
  SERVICE_MANAGER="$SERVICE_MANAGER" \
  INSTALL_DEPS="$INSTALL_DEPS" \
  BUILD_WEB="$BUILD_WEB" \
  BUILD_BACKEND="$BUILD_BACKEND" \
  RUN_MIGRATIONS="$RUN_MIGRATIONS" \
  RESTART_SERVICE="$RESTART_SERVICE" \
  RELOAD_NGINX="$RELOAD_NGINX" \
  RUN_HEALTHCHECK="$RUN_HEALTHCHECK" \
  "${DEPLOY_ROOT}/scripts/ops/multitable-onprem-package-upgrade.sh"
)

if [[ "$activation_phase" == committed ]]; then
  rm -- "$activation_state"
  activation_phase=""
fi

info "Package deploy complete"
info "Archive applied: ${PACKAGE_ARCHIVE}"
info "Root: ${DEPLOY_ROOT}"
