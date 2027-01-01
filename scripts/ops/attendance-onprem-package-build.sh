#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
# shellcheck source=onprem-package-content.sh
source "${ROOT_DIR}/scripts/ops/onprem-package-content.sh"
OUTPUT_DIR="${OUTPUT_DIR:-${ROOT_DIR}/output/releases/attendance-onprem}"
INSTALL_DEPS="${INSTALL_DEPS:-0}"
BUILD_WEB="${BUILD_WEB:-1}"
BUILD_BACKEND="${BUILD_BACKEND:-1}"
PACKAGE_PREFIX="${PACKAGE_PREFIX:-metasheet-attendance-onprem}"
PACKAGE_VERSION="${PACKAGE_VERSION:-$(node -p "require('./package.json').version" 2>/dev/null || echo unknown)}"
PACKAGE_TAG="${PACKAGE_TAG:-$(date +%Y%m%d-%H%M%S)}"
PACKAGE_NAME="${PACKAGE_PREFIX}-v${PACKAGE_VERSION}-${PACKAGE_TAG}"
BUILD_ROOT="${OUTPUT_DIR}/.build/${PACKAGE_NAME}"
PACKAGE_ROOT="${BUILD_ROOT}/${PACKAGE_NAME}"
ARCHIVE_TGZ_PATH="${OUTPUT_DIR}/${PACKAGE_NAME}.tgz"
ARCHIVE_ZIP_PATH="${OUTPUT_DIR}/${PACKAGE_NAME}.zip"
ARCHIVE_TGZ_TMP_PATH="${BUILD_ROOT}/${PACKAGE_NAME}.tgz"
ARCHIVE_ZIP_TMP_PATH="${BUILD_ROOT}/${PACKAGE_NAME}.zip"
CHECKSUM_FILE="${OUTPUT_DIR}/SHA256SUMS"
PACKAGE_RUN_LABEL="${PACKAGE_TAG%%-*}"

REQUIRED_PATHS=(
  "apps/web/dist"
  "apps/web/package.json"
  "packages/core-backend/dist"
  "packages/core-backend/package.json"
  "packages/mssql-readonly-utils"
  # The packaged migration runner resolves compiled TS migrations from dist,
  # source SQL migrations from src/db/migrations, and legacy SQL bridge
  # migrations from packages/core-backend/migrations.
  "packages/core-backend/src/db/migrations"
  "packages/core-backend/migrations"
  "plugins/plugin-attendance"
  "scripts/ops/attendance-onprem-package-install.sh"
  "scripts/ops/attendance-onprem-package-upgrade.sh"
  "scripts/ops/attendance-onprem-deploy-easy.sh"
  "scripts/ops/attendance-onprem-start-pm2.ps1"
  "scripts/ops/attendance-onprem-deploy-run.ps1"
  "scripts/ops/attendance-onprem-bootstrap.sh"
  "scripts/ops/attendance-onprem-bootstrap-admin.sh"
  "scripts/ops/attendance-onprem-env-check.sh"
  "scripts/ops/attendance-onprem-healthcheck.sh"
  "scripts/ops/attendance-onprem-update.sh"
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
  "ops/systemd/metasheet-backend.service.example"
  "ops/systemd/metasheet-healthcheck.service.example"
  "ops/systemd/metasheet-healthcheck.timer.example"
  "ecosystem.config.cjs"
  "package.json"
  "pnpm-lock.yaml"
  "pnpm-workspace.yaml"
  "vendor/xlsx-0.20.3.tgz"
  "docs/deployment/attendance-windows-onprem-easy-start-20260306.md"
  "docs/deployment/attendance-onprem-package-layout-20260306.md"
  "docs/deployment/attendance-windows-onprem-no-docker-20260306.md"
  "docs/deployment/attendance-windows-wsl-onprem-20260306.md"
  "docs/deployment/attendance-windows-wsl-direct-commands-20260306.md"
  "docs/deployment/attendance-windows-wsl-customer-profiled-commands-20260306.md"
  "docs/deployment/attendance-onprem-app-env-template-20260306.md"
  "docs/deployment/attendance-onprem-postdeploy-30min-verification-20260306.md"
)

function info() {
  echo "[attendance-onprem-package-build] $*" >&2
}

function die() {
  echo "[attendance-onprem-package-build] ERROR: $*" >&2
  exit 1
}

function run() {
  info "+ $*"
  "$@"
}

function build_web_dist() {
  local env_dir
  env_dir="$(mktemp -d)"
  trap 'rm -rf "$env_dir"' RETURN
  info "Using isolated env dir for web build: ${env_dir}"
  run env METASHEET_ENV_DIR="$env_dir" pnpm --filter @metasheet/web build
}

function hash_value() {
  local file="$1"
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum "$file" | awk '{print $1}'
  elif command -v shasum >/dev/null 2>&1; then
    shasum -a 256 "$file" | awk '{print $1}'
  else
    die "Missing hash tool: sha256sum or shasum"
  fi
}

function write_sha_file() {
  local archive="$1"
  local hash
  hash="$(hash_value "$archive")"
  printf '%s  %s\n' "$hash" "$(basename "$archive")" > "${archive}.sha256"
}

function add_checksum_entry() {
  local archive="$1"
  local base
  local hash
  base="$(basename "$archive")"
  hash="$(hash_value "$archive")"
  printf '%s  %s\n' "$hash" "$base"
}

function copy_path() {
  local rel="$1"
  local src="${ROOT_DIR}/${rel}"
  local dst="${PACKAGE_ROOT}/${rel}"
  [[ -e "$src" ]] || die "Missing path: ${rel}"
  mkdir -p "$(dirname "$dst")"
  if [[ -d "$src" ]]; then
    cp -R "$src" "$dst"
  else
    cp "$src" "$dst"
  fi
}

function write_windows_entrypoints() {
  cat > "${PACKAGE_ROOT}/start-pm2.bat" <<'EOF'
@echo off
setlocal
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0scripts\ops\attendance-onprem-start-pm2.ps1" -RootDir "%~dp0."
exit /b %ERRORLEVEL%
EOF

  cat > "${PACKAGE_ROOT}/start-pm2-remote.bat" <<'EOF'
@echo off
setlocal
if not exist "%~dp0output\logs" mkdir "%~dp0output\logs"
call "%~dp0start-pm2.bat" >> "%~dp0output\logs\start-pm2-remote.log" 2>&1
exit /b %ERRORLEVEL%
EOF

  cat > "${PACKAGE_ROOT}/deploy-${PACKAGE_RUN_LABEL}.bat" <<EOF
@echo off
setlocal
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0scripts\\ops\\attendance-onprem-deploy-run.ps1" -RootDir "%~dp0." -RunLabel "${PACKAGE_RUN_LABEL}"
exit /b %ERRORLEVEL%
EOF
}

function write_onprem_workspace_manifest() {
  cat > "${PACKAGE_ROOT}/pnpm-workspace.yaml" <<'EOF'
packages:
  - 'packages/*'
  - 'plugins/*'
EOF
}

if [[ "$INSTALL_DEPS" == "1" ]]; then
  run pnpm install --frozen-lockfile
fi

if [[ "$BUILD_WEB" == "1" ]]; then
  build_web_dist
fi

if [[ "$BUILD_BACKEND" == "1" ]]; then
  run pnpm --filter @metasheet/core-backend build
fi

for rel in "${REQUIRED_PATHS[@]}"; do
  [[ -e "${ROOT_DIR}/${rel}" ]] || die "Required file missing before packaging: ${rel}"
done

run rm -rf "$BUILD_ROOT"
run mkdir -p "$PACKAGE_ROOT"
run mkdir -p "$OUTPUT_DIR"
command -v zip >/dev/null 2>&1 || die "zip command is required to build Windows package"

for rel in "${REQUIRED_PATHS[@]}"; do
  # The staging helper copies the SQL files after checking the compiled set.
  [[ "$rel" != "packages/core-backend/src/db/migrations" ]] || continue
  copy_path "$rel"
done

node "${ROOT_DIR}/scripts/ops/onprem-stage-compiled.mjs" "$PACKAGE_ROOT" attendance
prune_non_runtime_artifacts "$PACKAGE_ROOT"
write_onprem_workspace_manifest
write_windows_entrypoints

cat > "${PACKAGE_ROOT}/INSTALL.txt" <<EOF
MetaSheet Attendance On-Prem Package
Version: ${PACKAGE_VERSION}
Tag: ${PACKAGE_TAG}

Install quickstart:
  docs/deployment/attendance-windows-onprem-easy-start-20260306.md

Package layout guide:
  docs/deployment/attendance-onprem-package-layout-20260306.md
EOF

# Always create fresh archives in the clean build directory. Updating an old
# ZIP in place would retain files that were removed from a later build.
run tar -czf "$ARCHIVE_TGZ_TMP_PATH" -C "$BUILD_ROOT" "$PACKAGE_NAME"
(cd "$BUILD_ROOT" && run zip -X -qr "$PACKAGE_NAME.zip" "$PACKAGE_NAME")
assert_no_non_runtime_or_sourcemap_entries "$ARCHIVE_TGZ_TMP_PATH" tgz "tgz package"
assert_no_non_runtime_or_sourcemap_entries "$ARCHIVE_ZIP_TMP_PATH" zip "zip package"
run mv "$ARCHIVE_TGZ_TMP_PATH" "$ARCHIVE_TGZ_PATH"
run mv "$ARCHIVE_ZIP_TMP_PATH" "$ARCHIVE_ZIP_PATH"
write_sha_file "$ARCHIVE_TGZ_PATH"
write_sha_file "$ARCHIVE_ZIP_PATH"

checksum_tmp="$(mktemp)"
trap 'rm -f "$checksum_tmp"' EXIT
if [[ -f "$CHECKSUM_FILE" ]]; then
  awk -v tgz="${PACKAGE_NAME}.tgz" -v zip="${PACKAGE_NAME}.zip" '$2 != tgz && $2 != zip { print }' "$CHECKSUM_FILE" > "$checksum_tmp"
else
  : > "$checksum_tmp"
fi
add_checksum_entry "$ARCHIVE_TGZ_PATH" >> "$checksum_tmp"
add_checksum_entry "$ARCHIVE_ZIP_PATH" >> "$checksum_tmp"
mv "$checksum_tmp" "$CHECKSUM_FILE"
trap - EXIT

cat > "${OUTPUT_DIR}/${PACKAGE_NAME}.json" <<EOF
{
  "name": "${PACKAGE_NAME}",
  "version": "${PACKAGE_VERSION}",
  "tag": "${PACKAGE_TAG}",
  "attendanceOnly": true,
  "includedPlugins": ["plugin-attendance"],
  "archive": "$(basename "$ARCHIVE_TGZ_PATH")",
  "archiveZip": "$(basename "$ARCHIVE_ZIP_PATH")",
  "checksumFile": "$(basename "$CHECKSUM_FILE")",
  "generatedAt": "$(date -u +"%Y-%m-%dT%H:%M:%SZ")"
}
EOF

info "Package built:"
info "  archive_tgz: ${ARCHIVE_TGZ_PATH}"
info "  archive_zip: ${ARCHIVE_ZIP_PATH}"
info "  checksum_tgz: ${ARCHIVE_TGZ_PATH}.sha256"
info "  checksum_zip: ${ARCHIVE_ZIP_PATH}.sha256"
info "  index: ${CHECKSUM_FILE}"
