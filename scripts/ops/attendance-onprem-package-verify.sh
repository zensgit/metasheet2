#!/usr/bin/env bash
set -euo pipefail

PACKAGE_FILE="${1:-}"
VERIFY_SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
VERIFY_SHA="${VERIFY_SHA:-1}"
VERIFY_NO_GITHUB_LINKS="${VERIFY_NO_GITHUB_LINKS:-1}"
EXTRACT_ROOT="${EXTRACT_ROOT:-}"
cleanup_extract_root=0
list_file=""

function die() {
  echo "[attendance-onprem-package-verify] ERROR: $*" >&2
  exit 1
}

function info() {
  echo "[attendance-onprem-package-verify] $*" >&2
}

function search_fixed_string() {
  local needle="$1"
  shift

  if command -v rg >/dev/null 2>&1; then
    rg --fixed-strings -- "$needle" "$@" >/dev/null 2>&1
    return
  fi

  grep -rIF -- "$needle" "$@" >/dev/null 2>&1
}

function search_extended_regex() {
  local pattern="$1"
  shift

  if command -v rg >/dev/null 2>&1; then
    rg -- "$pattern" "$@" >/dev/null 2>&1
    return
  fi

  grep -rIE -- "$pattern" "$@" >/dev/null 2>&1
}

function verify_windows_entrypoints() {
  local root="$1"
  local start_script="${root}/start-pm2.bat"
  local deploy_script="${root}/deploy-${run_label}.bat"

  if ! search_fixed_string '-RootDir "%~dp0."' "$start_script"; then
    die "start-pm2.bat must pass -RootDir \"%~dp0.\" to avoid Windows path quoting bugs"
  fi

  if [[ -n "$run_label" ]] && [[ -f "$deploy_script" ]]; then
    if ! search_fixed_string '-RootDir "%~dp0."' "$deploy_script"; then
      die "deploy-${run_label}.bat must pass -RootDir \"%~dp0.\" to avoid Windows path quoting bugs"
    fi
  fi
}

function verify_workspace_manifest() {
  local root="$1"
  local workspace_file="${root}/pnpm-workspace.yaml"
  [[ -f "$workspace_file" ]] || die "pnpm-workspace.yaml missing from package root"

  grep -q "^  - 'packages/\\*'\$" "$workspace_file" || die "on-prem workspace must include packages/*"
  grep -q "^  - 'plugins/\\*'\$" "$workspace_file" || die "on-prem workspace must include plugins/*"

  if grep -q "^  - 'apps/\\*'\$" "$workspace_file"; then
    die "on-prem workspace must exclude apps/* to avoid reinstalling prebuilt web sources"
  fi

  if grep -q "^  - 'packages/openapi/dist-sdk'\$" "$workspace_file"; then
    die "on-prem workspace must exclude packages/openapi/dist-sdk"
  fi
}

function verify_onprem_env_templates() {
  local root="$1"
  local rel

  # JWT_SECRET / BCRYPT_SALT_ROUNDS placeholders are pinned only on the two
  # attendance on-prem bootstrap templates (docker/app.env.example is a generic
  # example file, not gated on these same placeholder values).
  for rel in \
    "docker/app.env.attendance-onprem.template" \
    "docker/app.env.attendance-onprem.ready.env"
  do
    local abs="${root}/${rel}"
    grep -q '^JWT_SECRET=change-me$' "$abs" || die "${rel} must retain JWT_SECRET=change-me placeholder"
    grep -q '^BCRYPT_SALT_ROUNDS=12$' "$abs" || die "${rel} must pin BCRYPT_SALT_ROUNDS=12"
  done

  # ENCRYPTION_KEY / ENCRYPTION_SALT: check every env template shipped inside the
  # attendance on-prem package, including docker/app.env.example (it is part of
  # the `required` package contents checked above). Templates are not required
  # to declare these keys (this repo state predates #5711 adding the placeholder
  # lines), but if a key is declared at all, EVERY declaration of it in the file
  # must be an empty placeholder line -- not just at least one. A file with both
  # an empty placeholder line and a duplicate real-value line would otherwise
  # pass a naive "any line matches empty" check. `[[:space:]]*$` (rather than a
  # bare `$`) also tolerates trailing whitespace or a `\r` left by a CRLF save.
  #
  # Owner review F6 (2026-09-16): match the declaration syntaxes the loader honours, not just
  # one. The on-prem path is `set -a; . ./docker/app.env`, and Bash exports `  KEY=v` (indented)
  # and `export KEY=v` exactly like `KEY=v`; the previous line-anchored `^ENCRYPTION_KEY=` scan
  # saw neither, so a real value could ride into the package through either form. Accept and
  # reject syntaxes symmetrically: optional leading blanks and an optional `export ` prefix count
  # as a declaration for BOTH the "is it declared" and the "is it empty" test.
  local var
  for rel in \
    "docker/app.env.attendance-onprem.template" \
    "docker/app.env.attendance-onprem.ready.env" \
    "docker/app.env.example"
  do
    local abs="${root}/${rel}"
    for var in ENCRYPTION_KEY ENCRYPTION_SALT; do
      local declaration="^[[:space:]]*(export[[:space:]]+)?${var}="
      local empty_declaration="^[[:space:]]*(export[[:space:]]+)?${var}=[[:space:]]*$"
      if grep -qE "$declaration" "$abs"; then
        if grep -E "$declaration" "$abs" | grep -vqE "$empty_declaration"; then
          die "${rel} must keep every ${var}= declaration empty, including indented and 'export' forms (no real value committed to template)"
        fi
      fi
    done
  done
}

function verify_web_dist_publish_entrypoints() {
  local root="$1"

  search_fixed_string 'attendance-onprem-publish-web-dist.sh' "${root}/scripts/ops/attendance-onprem-bootstrap.sh" \
    || die "attendance-onprem-bootstrap.sh must publish apps/web/dist to the nginx root"
  search_fixed_string 'attendance-onprem-publish-web-dist.sh' "${root}/scripts/ops/attendance-onprem-update.sh" \
    || die "attendance-onprem-update.sh must publish apps/web/dist to the nginx root"
  search_fixed_string 'attendance-onprem-publish-web-dist.ps1' "${root}/scripts/ops/attendance-onprem-deploy-run.ps1" \
    || die "attendance-onprem-deploy-run.ps1 must publish apps/web/dist to the nginx root"
}

function verify_core_backend_migration_set() {
  local root="$1"
  local provider="${root}/packages/core-backend/dist/src/db/migration-provider.js"
  local dist_dir="${root}/packages/core-backend/dist/src/db/migrations"
  local source_dir="${root}/packages/core-backend/src/db/migrations"
  local legacy_sql_dir="${root}/packages/core-backend/migrations"
  local required_upgrade_migrations=(
    "zzzz20260318123000_formalize_meta_comments"
    "zzzz20260320150000_add_spreadsheet_permissions_and_cell_versions"
  )

  [[ -f "$provider" ]] || die "Required package content missing: packages/core-backend/dist/src/db/migration-provider.js"
  [[ -d "$dist_dir" ]] || die "Required package content missing: packages/core-backend/dist/src/db/migrations"
  [[ -d "$source_dir" ]] || die "Required package content missing: packages/core-backend/src/db/migrations"
  [[ -d "$legacy_sql_dir" ]] || die "Required package content missing: packages/core-backend/migrations"

  search_fixed_string 'MIGRATION_INCLUDE_SUPERSEDED_LEGACY_SQL' "$provider" \
    || die "migration-provider.js must expose the superseded legacy SQL opt-in"
  search_fixed_string '032_create_approval_records' "$provider" \
    || die "migration-provider.js must carry the superseded legacy SQL skip list"
  search_fixed_string '20250926_create_audit_tables' "$provider" \
    || die "migration-provider.js must no-op the superseded audit SQL on upgraded on-prem databases"

  [[ -f "${source_dir}/20250925_create_view_tables.sql" ]] \
    || die "Source SQL migration missing from package: 20250925_create_view_tables.sql"
  [[ -f "${source_dir}/20250926_create_audit_tables.sql" ]] \
    || die "Source SQL migration missing from package: 20250926_create_audit_tables.sql"
  [[ -f "${legacy_sql_dir}/056_add_users_must_change_password.sql" ]] \
    || die "Legacy SQL migration missing from package: 056_add_users_must_change_password.sql"

  local migration_name
  for migration_name in "${required_upgrade_migrations[@]}"; do
    [[ -f "${dist_dir}/${migration_name}.js" ]] \
      || die "Required upgraded-database migration missing from dist set: ${migration_name}.js"
  done

  if [[ -f "${root}/packages/core-backend/dist/onprem-migrations.json" ]]; then
    node "${VERIFY_SCRIPT_DIR}/onprem-migration-inventory.mjs" "$root" \
      || die "Compiled migration inventory validation failed"
    return
  fi

  # Historical archives have no inventory. Keep the original source-to-dist checks.
  for migration_name in "${required_upgrade_migrations[@]}"; do
    [[ -f "${source_dir}/${migration_name}.ts" ]] \
      || die "Required upgraded-database migration missing from source set: ${migration_name}.ts"
  done

  local missing_compiled=""
  local source_file
  while IFS= read -r source_file; do
    migration_name="$(basename "$source_file" .ts)"
    if [[ ! -f "${dist_dir}/${migration_name}.js" ]]; then
      missing_compiled+="${migration_name}"$'\n'
    fi
  done < <(find "$source_dir" -maxdepth 1 -type f -name '*.ts' ! -name '_*' | sort)

  if [[ -n "$missing_compiled" ]]; then
    echo "$missing_compiled" >&2
    die "Package missing compiled JS for one or more core backend TS migrations"
  fi
}

function verify_no_github_links() {
  local root="$1"
  local patterns='github\.com|githubusercontent\.com|github\.io'
  local targets=()

  [[ -f "${root}/INSTALL.txt" ]] && targets+=("${root}/INSTALL.txt")
  [[ -d "${root}/docs/deployment" ]] && targets+=("${root}/docs/deployment")

  if [[ ${#targets[@]} -eq 0 ]]; then
    return 0
  fi

  if command -v rg >/dev/null 2>&1; then
    if rg -n --ignore-case "$patterns" "${targets[@]}" >/tmp/attendance_onprem_link_hits.txt 2>/dev/null; then
      cat /tmp/attendance_onprem_link_hits.txt >&2 || true
      rm -f /tmp/attendance_onprem_link_hits.txt || true
      die "Found disallowed GitHub links in on-prem package delivery files"
    fi
    rm -f /tmp/attendance_onprem_link_hits.txt || true
  else
    if grep -RInE "$patterns" "${targets[@]}" >/tmp/attendance_onprem_link_hits.txt 2>/dev/null; then
      cat /tmp/attendance_onprem_link_hits.txt >&2 || true
      rm -f /tmp/attendance_onprem_link_hits.txt || true
      die "Found disallowed GitHub links in on-prem package delivery files"
    fi
    rm -f /tmp/attendance_onprem_link_hits.txt || true
  fi
}

function verify_sha() {
  local archive="$1"
  local dir
  local base
  local checksums_abs
  local line
  dir="$(dirname "$archive")"
  base="$(basename "$archive")"
  checksums_abs="$(cd "$dir" && pwd)/SHA256SUMS"
  [[ -f "$checksums_abs" ]] || die "SHA256SUMS not found next to package: ${checksums_abs}"
  line="$(grep " ${base}\$" "$checksums_abs" || true)"
  [[ -n "$line" ]] || die "Checksum entry missing for ${base} in SHA256SUMS"
  if command -v sha256sum >/dev/null 2>&1; then
    (cd "$dir" && printf '%s\n' "$line" | sha256sum -c -)
  elif command -v shasum >/dev/null 2>&1; then
    local expected
    local actual
    expected="$(printf '%s\n' "$line" | awk '{print $1}')"
    actual="$(shasum -a 256 "$archive" | awk '{print $1}')"
    [[ "$expected" == "$actual" ]] || die "Checksum mismatch for ${base}"
  else
    die "Missing checksum tool: sha256sum or shasum"
  fi
}

[[ -n "$PACKAGE_FILE" ]] || die "Usage: scripts/ops/attendance-onprem-package-verify.sh <package.tgz|package.zip>"
[[ -f "$PACKAGE_FILE" ]] || die "Package not found: ${PACKAGE_FILE}"

if [[ "$VERIFY_SHA" == "1" ]]; then
  verify_sha "$PACKAGE_FILE"
fi

if [[ -z "$EXTRACT_ROOT" ]]; then
  EXTRACT_ROOT="$(mktemp -d)"
  cleanup_extract_root=1
else
  mkdir -p "$EXTRACT_ROOT"
fi

list_file="$(mktemp)"
cleanup() {
  [[ -n "$list_file" ]] && rm -f "$list_file" || true
  if [[ "$cleanup_extract_root" == "1" ]]; then
    rm -rf "$EXTRACT_ROOT"
  fi
}
trap cleanup EXIT

case "$PACKAGE_FILE" in
  *.tgz|*.tar.gz)
    tar -xzf "$PACKAGE_FILE" -C "$EXTRACT_ROOT"
    tar -tzf "$PACKAGE_FILE" > "$list_file"
    ;;
  *.zip)
    command -v unzip >/dev/null 2>&1 || die "unzip is required to verify zip packages"
    unzip -q "$PACKAGE_FILE" -d "$EXTRACT_ROOT"
    if command -v zipinfo >/dev/null 2>&1; then
      zipinfo -1 "$PACKAGE_FILE" > "$list_file"
    else
      find "$EXTRACT_ROOT" -mindepth 1 -maxdepth 3 -print | sed "s#^${EXTRACT_ROOT}/##" > "$list_file"
    fi
    ;;
  *)
    die "Unsupported package extension (expected .tgz/.tar.gz/.zip): ${PACKAGE_FILE}"
    ;;
esac

pkg_name="$(head -n 1 "$list_file" | cut -d/ -f1)"
pkg_root="${EXTRACT_ROOT}/${pkg_name}"
run_label="$(printf '%s' "$pkg_name" | sed -nE 's/^.*-(run[0-9]+)(-.+)?$/\1/p')"

required=(
  "start-pm2.bat"
  "start-pm2-remote.bat"
  "apps/web/dist/index.html"
  "apps/web/package.json"
  "packages/core-backend/dist/src/index.js"
  "packages/core-backend/dist/src/db/migrate.js"
  "packages/core-backend/dist/scripts/attendance-timezone-legacy-repair.js"
  "packages/core-backend/dist/src/attendance/attendance-timezone-legacy-repair.js"
  "packages/core-backend/dist/src/db/migration-provider.js"
  "packages/core-backend/package.json"
  "packages/mssql-readonly-utils/package.json"
  "packages/mssql-readonly-utils/index.cjs"
  "packages/core-backend/src/db/migrations/20250925_create_view_tables.sql"
  "packages/core-backend/src/db/migrations/20250926_create_audit_tables.sql"
  "packages/core-backend/dist/src/db/migrations/zzzz20260318123000_formalize_meta_comments.js"
  "packages/core-backend/dist/src/db/migrations/zzzz20260320150000_add_spreadsheet_permissions_and_cell_versions.js"
  "packages/core-backend/migrations/056_add_users_must_change_password.sql"
  "plugins/plugin-attendance/plugin.json"
  "plugins/plugin-attendance/index.cjs"
  "scripts/ops/attendance-onprem-start-pm2.ps1"
  "scripts/ops/attendance-onprem-deploy-run.ps1"
  "scripts/ops/attendance-onprem-package-install.sh"
  "scripts/ops/attendance-onprem-package-upgrade.sh"
  "scripts/ops/attendance-onprem-publish-web-dist.sh"
  "scripts/ops/attendance-onprem-publish-web-dist.ps1"
  "scripts/ops/web-dist-retain-assets.mjs"
  "run-migrate.bat"
  "scripts/ops/attendance-wsl-portproxy-refresh.ps1"
  "scripts/ops/attendance-wsl-portproxy-task.ps1"
  "docker/app.env.example"
  "docker/app.env.attendance-onprem.template"
  "docker/app.env.attendance-onprem.ready.env"
  "ops/nginx/attendance-onprem.conf.example"
  "docs/deployment/attendance-windows-onprem-easy-start-20260306.md"
  "docs/deployment/attendance-windows-wsl-onprem-20260306.md"
  "docs/deployment/attendance-windows-wsl-direct-commands-20260306.md"
  "docs/deployment/attendance-windows-wsl-customer-profiled-commands-20260306.md"
)

for rel in "${required[@]}"; do
  [[ -e "${pkg_root}/${rel}" ]] || die "Required package content missing: ${rel}"
done

if [[ -n "$run_label" ]]; then
  [[ -e "${pkg_root}/deploy-${run_label}.bat" ]] || die "Required package content missing: deploy-${run_label}.bat"
fi

verify_windows_entrypoints "$pkg_root"

if [[ -d "${pkg_root}/plugins" ]]; then
  extra_plugins="$({
    find "${pkg_root}/plugins" -mindepth 1 -maxdepth 1 -type d -exec basename {} \;
  } | grep -v '^plugin-attendance$' || true)"
  if [[ -n "$extra_plugins" ]]; then
    echo "$extra_plugins" >&2
    die "Attendance on-prem package must only include plugin-attendance under plugins/"
  fi
fi

if [[ "$VERIFY_NO_GITHUB_LINKS" == "1" ]]; then
  verify_no_github_links "$pkg_root"
fi

verify_onprem_env_templates "$pkg_root"
verify_workspace_manifest "$pkg_root"
verify_web_dist_publish_entrypoints "$pkg_root"
verify_core_backend_migration_set "$pkg_root"

if search_extended_regex 'VITE_API_(URL|BASE):"http://(127\.0\.0\.1|localhost)' "${pkg_root}/apps/web/dist"; then
  die "Frontend bundle embeds loopback VITE_API_* config; rebuild package with isolated web env"
fi

info "Package verify OK"
info "  package: ${PACKAGE_FILE}"
info "  root: ${pkg_root}"
