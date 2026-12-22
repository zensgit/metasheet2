#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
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
  copy_path "$rel"
done

function prune_non_runtime_artifacts() {
  local root="$1"
  [[ -d "$root" ]] || return 0
  while IFS= read -r -d '' nm_path; do
    rm -rf "$nm_path"
  done < <(find "$root" -name node_modules -prune -print0)
  if [[ -d "${root}/plugins" ]]; then
    find "${root}/plugins" -type d -name '__tests__' -prune -exec rm -rf {} +
    find "${root}/plugins" -type f \( \
      -name '*.test.js' -o -name '*.test.cjs' -o -name '*.test.mjs' -o -name '*.test.ts' \
      -o -name '*.spec.js' -o -name '*.spec.cjs' -o -name '*.spec.mjs' -o -name '*.spec.ts' \
      -o -name 'SPIKE_NOTES.md' -o -name 'test-chain.txt' \
    \) -delete
  fi
  for sub in apps packages plugins; do
    if [[ -d "${root}/${sub}" ]]; then
      find "${root}/${sub}" -type f \( \
        -name '*.js.map' -o -name '*.mjs.map' -o -name '*.cjs.map' \
        -o -name '*.css.map' -o -name '*.d.ts.map' \
      \) -delete
    fi
  done
}

function assert_no_non_runtime_or_sourcemap_entries() {
  local archive="$1"
  local archive_type="$2"
  local label="$3"
  local leak_re='(^|/)(plugins/[^/]+/(__tests__(/|$)|SPIKE_NOTES\.md$|test-chain\.txt$|[^/]+\.(test|spec)\.(js|cjs|mjs|ts)$)|(apps|packages|plugins)/.*\.(js|mjs|cjs|css|d\.ts)\.map$)'
  local matches
  case "$archive_type" in
    tgz)
      matches="$(tar -tzf "$archive" | LC_ALL=C grep -E "$leak_re" | head -20 || true)"
      ;;
    zip)
      if command -v zipinfo >/dev/null 2>&1; then
        matches="$(zipinfo -1 "$archive" | LC_ALL=C grep -E "$leak_re" | head -20 || true)"
      elif command -v unzip >/dev/null 2>&1; then
        matches="$(unzip -Z -1 "$archive" | LC_ALL=C grep -E "$leak_re" | head -20 || true)"
      else
        die "zipinfo or unzip is required to inspect zip package entries"
      fi
      ;;
    *)
      die "Unknown archive type for non-runtime check: ${archive_type}"
      ;;
  esac
  if [[ -n "$matches" ]]; then
    die "${label} must not contain plugin test suites, internal spike notes, or sourcemap files. First entries: ${matches//$'\n'/, }"
  fi
}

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

run tar -czf "$ARCHIVE_TGZ_PATH" -C "$BUILD_ROOT" "$PACKAGE_NAME"
run bash -lc "cd \"$BUILD_ROOT\" && zip -qr \"$ARCHIVE_ZIP_PATH\" \"$PACKAGE_NAME\""
assert_no_non_runtime_or_sourcemap_entries "$ARCHIVE_TGZ_PATH" tgz "tgz package"
assert_no_non_runtime_or_sourcemap_entries "$ARCHIVE_ZIP_PATH" zip "zip package"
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
