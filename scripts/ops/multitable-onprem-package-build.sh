#!/usr/bin/env bash
set -euo pipefail

export COPYFILE_DISABLE=1

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
OUTPUT_DIR="${OUTPUT_DIR:-${ROOT_DIR}/output/releases/multitable-onprem}"
INSTALL_DEPS="${INSTALL_DEPS:-0}"
BUILD_WEB="${BUILD_WEB:-0}"
BUILD_BACKEND="${BUILD_BACKEND:-0}"
# Multitable range fill (select / drag-fill / copy range / paste range) is a BUILD-TIME web switch,
# default OFF everywhere else (Dockerfile.frontend, build-dingtalk-staging-images.sh). The offline
# package builds it ON by default: owner decision 2026-10-18 (#6079). Only the literal strings true
# and false are accepted; an unset variable means true, an empty or any other value stops the build
# before anything runs. The value must also match what the PACKAGED web dist actually carries --
# assert_packaged_web_range_fill reads the bytes, because the CI lanes build the web app in an
# earlier step and call this script with BUILD_WEB=0.
VITE_MULTITABLE_RANGE_FILL_ENABLED="${VITE_MULTITABLE_RANGE_FILL_ENABLED-true}"
RANGE_FILL_PROBE="${ROOT_DIR}/scripts/ops/multitable-onprem-web-range-fill-probe.mjs"
RANGE_FILL_IN_PACKAGED_DIST=""
PACKAGE_PREFIX="${PACKAGE_PREFIX:-metasheet-multitable-onprem}"
PACKAGE_VERSION="${PACKAGE_VERSION:-$(node -p "require('./package.json').version" 2>/dev/null || echo unknown)}"
PACKAGE_TAG="${PACKAGE_TAG:-$(date +%Y%m%d-%H%M%S)}"
PACKAGE_PNPM_VERSION="9.15.9"
PACKAGE_NAME="${PACKAGE_PREFIX}-v${PACKAGE_VERSION}-${PACKAGE_TAG}"
BUILD_ROOT="${OUTPUT_DIR}/.build/${PACKAGE_NAME}"
PACKAGE_ROOT="${BUILD_ROOT}/${PACKAGE_NAME}"
TMP_OUTPUT_DIR="${OUTPUT_DIR}/.tmp/${PACKAGE_NAME}"
ARCHIVE_TGZ_PATH="${OUTPUT_DIR}/${PACKAGE_NAME}.tgz"
ARCHIVE_ZIP_PATH="${OUTPUT_DIR}/${PACKAGE_NAME}.zip"
ARCHIVE_TGZ_TMP_PATH="${TMP_OUTPUT_DIR}/${PACKAGE_NAME}.tgz"
ARCHIVE_ZIP_TMP_PATH="${TMP_OUTPUT_DIR}/${PACKAGE_NAME}.zip"
ARCHIVE_TGZ_SHA_TMP_PATH="${ARCHIVE_TGZ_TMP_PATH}.sha256"
ARCHIVE_ZIP_SHA_TMP_PATH="${ARCHIVE_ZIP_TMP_PATH}.sha256"
BOOTSTRAP_PS1_PATH="${OUTPUT_DIR}/${PACKAGE_NAME}-deploy-bootstrap.ps1"
BOOTSTRAP_BAT_PATH="${OUTPUT_DIR}/${PACKAGE_NAME}-deploy-bootstrap.bat"
BOOTSTRAP_PS1_TMP_PATH="${TMP_OUTPUT_DIR}/${PACKAGE_NAME}-deploy-bootstrap.ps1"
BOOTSTRAP_BAT_TMP_PATH="${TMP_OUTPUT_DIR}/${PACKAGE_NAME}-deploy-bootstrap.bat"
BOOTSTRAP_PS1_SHA_TMP_PATH="${BOOTSTRAP_PS1_TMP_PATH}.sha256"
BOOTSTRAP_BAT_SHA_TMP_PATH="${BOOTSTRAP_BAT_TMP_PATH}.sha256"
METADATA_JSON_PATH="${OUTPUT_DIR}/${PACKAGE_NAME}.json"
METADATA_JSON_TMP_PATH="${TMP_OUTPUT_DIR}/${PACKAGE_NAME}.json"
CHECKSUM_FILE="${OUTPUT_DIR}/SHA256SUMS"
checksum_tmp=""
PACKAGE_RUN_LABEL="${PACKAGE_TAG%%-*}"
windows_yida_push=true
r90=false
windows_yida_policy=""
# PREP2 candidates must never turn a local stock-preparation upgrade into
# an opt-in to external delivery. The installer leaves existing site choices alone.
if [[ "$PACKAGE_RUN_LABEL" =~ ^[rR]88$ || "$PACKAGE_RUN_LABEL" =~ ^[pP][rR][eE][pP]2$ ]]; then
  windows_yida_push=false
elif [[ "$PACKAGE_RUN_LABEL" =~ ^[rR]90$ ]]; then
  r90=true
  windows_yida_push=false
  windows_yida_policy='"windowsYidaPolicy": "force-off",'
fi

function windows_yida_guide() {
  if [[ "$r90" == true ]]; then
    cat <<'GUIDE'
  R90 Windows apply and recovery force all seven YiDa switches off.
  Plan is read-only. Use the matching R90 sidecar, verified migration plan
  and recoverable backup. See R90-Windows.md in the verification kit.
GUIDE
  elif [[ "$windows_yida_push" == false ]]; then
    cat <<'GUIDE'
  This package does not manage YiDa switches. It preserves existing settings.
  Check they are disabled in the approved configuration before local acceptance.
  Do not pass -NoYidaPush with this package.
GUIDE
  elif [[ "$1" == full ]]; then
    cat <<'GUIDE'
R89 and later Windows installs (new sites and upgrades):
  Apply enables the seven YiDa switches in the selected -EnvFile by default.
  Pass -NoYidaPush to the matching PS1 sidecar for both calls to set all seven
  to false. Planning is read-only. A change first saves a verified copy under
  output/yida-backup and prints a rollback ID. Follow docs/deployment/R89-Windows.zh-CN.md
  to restore the selected file and re-plan. Installation never sends forms.
  Authorization and sending are separate actions.
GUIDE
  else
    cat <<'GUIDE'
  R89+ Windows: new installs and upgrades enable seven YiDa switches by default.
  Use -NoYidaPush on the PS1 sidecar to disable all seven. See DEPLOYMENT.txt
  and docs/deployment/R89-Windows.zh-CN.md for backup and rollback.
GUIDE
  fi
}

REQUIRED_PATHS=(
  "apps/web/dist"
  "apps/web/package.json"
  "packages/core-backend/dist"
  "packages/core-backend/package.json"
  "packages/core-backend/scripts/smoke-sqlserver.ts"
  "packages/mssql-readonly-utils"
  "packages/openapi/dist-sdk"
  # The compiled runner also loads live SQL from src/db/migrations. Preserve
  # those names for existing Kysely migration histories, not only fresh installs.
  "packages/core-backend/src/db/migrations"
  "packages/core-backend/migrations"
  "plugins/plugin-attendance"
  "plugins/plugin-integration-core"
  "plugins/plugin-elearning"
  "scripts/ops/attendance-onprem-bootstrap.sh"
  "scripts/ops/attendance-onprem-bootstrap-admin.sh"
  "scripts/ops/attendance-onprem-env-check.sh"
  "scripts/ops/attendance-onprem-update.sh"
  "scripts/ops/attendance-onprem-publish-web-dist.sh"
  "scripts/ops/attendance-onprem-publish-web-dist.ps1"
  "scripts/ops/web-dist-retain-assets.mjs"
  "scripts/ops/metasheet-r88-test-package.mjs"
  "scripts/ops/multitable-onprem-yida.mjs"
  "scripts/ops/attendance-onprem-deploy-easy.sh"
  "scripts/ops/attendance-onprem-package-install.sh"
  "scripts/ops/attendance-onprem-package-upgrade.sh"
  "scripts/ops/attendance-onprem-healthcheck.sh"
  "scripts/ops/attendance-onprem-start-pm2.ps1"
  "scripts/ops/attendance-wsl-portproxy-refresh.ps1"
  "scripts/ops/attendance-wsl-portproxy-task.ps1"
  "scripts/ops/multitable-onprem-bootstrap-admin.ps1"
  "scripts/ops/multitable-onprem-deploy-easy.sh"
  "scripts/ops/multitable-onprem-apply-package.sh"
  "scripts/ops/multitable-onprem-apply-package.ps1"
  "scripts/ops/multitable-onprem-deploy-launcher.ps1"
  # S6-A win32 artifact-root ACL + attestation step invoked by the apply helper
  # before the PM2 restart. Absent from the package, an S6-A host cannot be
  # attested and the runtime stays refused.
  "scripts/ops/multitable-onprem-s6a-artifact-root-acl.ps1"
  "scripts/ops/multitable-onprem-package-install.sh"
  "scripts/ops/multitable-onprem-package-upgrade.sh"
  "scripts/ops/multitable-onprem-healthcheck.sh"
  # Network/security-gateway self-check (issue #6868): an operator runs it from the client
  # LAN. Pure PowerShell 5.1 and pure bash+curl, no Node on the customer terminal.
  "scripts/ops/multitable-onprem-network-selfcheck.sh"
  "scripts/ops/multitable-onprem-network-selfcheck.ps1"
  "scripts/ops/multitable-onprem-package-verify.sh"
  # The verifier's range-fill provenance check calls this probe beside itself, so it ships with it.
  "scripts/ops/multitable-onprem-web-range-fill-probe.mjs"
  # K3 WISE PoC operator tooling — preflight (C1/C2), live PoC packet builder
  # (C3), evidence compiler (C10), delivery readiness compiler, postdeploy
  # smoke + summary, the #1542 metadata seed helper, mock fixtures, and the
  # K3 operator runbooks.
  # The package also ships
  # plugins/plugin-integration-core above so the backend registers
  # /api/integration/* routes and the offline mock chain can resolve its
  # adapter imports from the package root.
  "scripts/ops/integration-k3wise-onprem-preflight.mjs"
  # YiDa L4 preflight: the read-only, values-free pre-start server checks an operator
  # runs from the deploy root before the one-time YiDa local initialization (L4).
  "scripts/ops/integration-yida-l4-preflight.mjs"
  # Read-only checks an operator runs against the platform database before an upgrade. The first takes pg from
  # packages/core-backend, the second needs psql.
  "scripts/ops/data-source-upgrade-precheck.mjs"
  "scripts/ops/ipaas-predeploy-checks.sql"
  # Restores a backup into a new database: tried before an upgrade, needed to go back to the version before it.
  "scripts/ops/Restore-Backup.ps1"
  "scripts/ops/integration-k3wise-live-poc-preflight.mjs"
  "scripts/ops/integration-k3wise-live-poc-evidence.mjs"
  "scripts/ops/integration-k3wise-delivery-readiness.mjs"
  "scripts/ops/integration-k3wise-postdeploy-smoke.mjs"
  "scripts/ops/integration-issue1542-seed-workbench-systems.mjs"
  "scripts/ops/integration-k3wise-postdeploy-summary.mjs"
  "scripts/ops/integration-k3wise-gate-contract-check.mjs"
  "scripts/ops/stock-preparation-mvp-postdeploy-smoke.mjs"
  "scripts/ops/stock-preparation-onprem-acceptance.ps1"
  "scripts/ops/stock-preparation-s6a-onprem-acceptance.ps1"
  "scripts/ops/stock-preparation-pm2-sample.mjs"
  # Batch identifier (R-65): the per-sheet pull-batch install client (BI-2) and the scheduled
  # PLM-pull client. Both are plain HTTP clients over node built-ins; the install client imports
  # a helper from the scheduled-pull client by relative path, so the two always ship together.
  "scripts/ops/stock-preparation-pull-batch-install.mjs"
  "scripts/ops/stock-preparation-scheduled-pull.mjs"
  "scripts/ops/multitable-permission-lists-postdeploy-smoke.mjs"
  "scripts/ops/fixtures/integration-k3wise"
  # Legacy SQL readonly Bridge Agent tooling. BA-M0.5 proves the approved
  # Windows SQL driver can connect with SELECT @@VERSION only. BA-M1 then
  # exposes a localhost-only, readonly, allowlisted HTTP bridge for operator
  # validation before MetaSheet runtime integration begins.
  "scripts/ops/bridge-agent-driver-smoke.ps1"
  "scripts/ops/fixtures/bridge-agent-driver-smoke"
  "scripts/ops/bridge-agent-readonly.ps1"
  "scripts/ops/bridge-agent-readonly-scheduled-task.ps1"
  "scripts/ops/fixtures/bridge-agent-readonly"
  "docs/operations/k3-poc-onprem-preflight-runbook.md"
  "docs/operations/multitable-batch-configuration-reuse.md"
  "docs/operations/integration-k3wise-onprem-operator-handoff-checklist.md"
  "docs/operations/integration-k3wise-internal-trial-runbook.md"
  "docs/operations/integration-k3wise-live-gate-execution-package.md"
  "docs/operations/integration-k3wise-material-only-process-control-plane-20260527.md"
  "docs/operations/integration-k3wise-sql-executor-bridge-handoff.md"
  "docs/operations/data-source-system-integration-c5-k3-mssql-smoke-runbook-20260615.md"
  "docs/operations/bridge-agent-driver-smoke-runbook-20260520.md"
  "docs/operations/bridge-agent-readonly-runbook-20260521.md"
  "docs/operations/stock-preparation-s6a-sqlserver-onprem-runbook-20260731.md"
  "docs/operations/integration-k3wise-webapi-read-list-customer-sample-manifest.md"
  "docs/operations/integration-k3wise-relationship-mapping-customer-sample-manifest.md"
  "docs/development/k3wise-bridge-machine-codex-handoff-20260513.md"
  "docs/development/data-factory-workbench-todo-20260514.md"
  "docs/development/data-factory-workbench-development-20260514.md"
  "docs/development/data-factory-workbench-verification-20260514.md"
  "docs/development/data-factory-cleansed-export-development-20260514.md"
  "docs/development/data-factory-cleansed-export-verification-20260514.md"
  "docs/development/data-factory-postdeploy-smoke-development-20260514.md"
  "docs/development/data-factory-postdeploy-smoke-verification-20260514.md"
  "docs/development/data-factory-adapter-discovery-postdeploy-development-20260514.md"
  "docs/development/data-factory-adapter-discovery-postdeploy-verification-20260514.md"
  "docs/development/data-factory-postdeploy-summary-adapter-details-development-20260514.md"
  "docs/development/data-factory-postdeploy-summary-adapter-details-verification-20260514.md"
  "docs/development/data-factory-issue1542-postdeploy-smoke-design-20260515.md"
  "docs/development/data-factory-issue1542-postdeploy-smoke-verification-20260515.md"
  "docs/development/data-factory-issue1542-seed-workbench-systems-development-20260515.md"
  "docs/development/data-factory-issue1542-seed-workbench-systems-verification-20260515.md"
  "docs/development/data-factory-issue1542-install-smoke-development-20260515.md"
  "docs/development/data-factory-issue1542-install-smoke-verification-20260515.md"
  "docs/development/data-factory-sql-executor-diagnostic-development-20260515.md"
  "docs/development/data-factory-sql-executor-diagnostic-verification-20260515.md"
  "docs/development/data-factory-sql-executor-bridge-handoff-development-20260515.md"
  "docs/development/data-factory-sql-executor-bridge-handoff-verification-20260515.md"
  "docs/development/data-factory-delivery-readiness-evidence-gates-development-20260515.md"
  "docs/development/data-factory-delivery-readiness-evidence-gates-verification-20260515.md"
  "docs/development/data-factory-issue1526-gate-contract-check-design-20260518.md"
  "docs/development/data-factory-issue1526-gate-contract-check-verification-20260518.md"
  "docs/development/data-factory-issue1526-gate-contract-template-init-design-20260518.md"
  "docs/development/data-factory-issue1526-gate-contract-template-init-verification-20260518.md"
  "docs/development/data-factory-issue1526-gate-contract-install-entry-design-20260518.md"
  "docs/development/data-factory-issue1526-gate-contract-install-entry-verification-20260518.md"
  "docs/development/data-factory-issue1526-gate-contract-package-verify-design-20260518.md"
  "docs/development/data-factory-issue1526-gate-contract-package-verify-verification-20260518.md"
  "docs/development/integration-k3wise-material-only-gate-checker-design-20260526.md"
  "docs/development/integration-k3wise-material-only-gate-checker-verification-20260526.md"
  "docs/development/data-factory-issue1526-delivery-readiness-gate-contract-design-20260518.md"
  "docs/development/data-factory-issue1526-delivery-readiness-gate-contract-verification-20260518.md"
  "docs/development/data-factory-sqlserver-readonly-executor-design-20260519.md"
  "docs/development/data-factory-sqlserver-readonly-executor-verification-20260519.md"
  "docs/development/onprem-package-dependency-refresh-design-20260519.md"
  "docs/development/onprem-package-dependency-refresh-verification-20260519.md"
  "docs/development/onprem-package-dependency-refresh-diagnostics-design-20260519.md"
  "docs/development/onprem-package-dependency-refresh-diagnostics-verification-20260519.md"
  "docs/development/onprem-package-dependency-refresh-wrapper-design-20260519.md"
  "docs/development/onprem-package-dependency-refresh-wrapper-verification-20260519.md"
  "docs/development/data-factory-issue1526-wrapper-sql-followup-design-20260519.md"
  "docs/development/data-factory-issue1526-wrapper-sql-followup-verification-20260519.md"
  "docs/development/bridge-agent-source-refresh-staging-design-20260522.md"
  "docs/development/bridge-agent-source-refresh-staging-verification-20260522.md"
  "docs/development/metasheet-multitable-target-fieldid-map-design-20260522.md"
  "docs/development/metasheet-multitable-target-fieldid-map-verification-20260522.md"
  "docs/development/data-factory-readiness-package-verify-delivery-development-20260515.md"
  "docs/development/data-factory-readiness-package-verify-delivery-verification-20260515.md"
  "docs/development/onprem-migration-gap-guard-development-20260514.md"
  "docs/development/onprem-migration-gap-guard-verification-20260514.md"
  "docker/app.env.example"
  "docker/app.env.multitable-onprem.template"
  "ops/nginx/multitable-onprem.conf.example"
  "ops/systemd/metasheet-backend.service.example"
  "ops/systemd/metasheet-healthcheck.service.example"
  "ops/systemd/metasheet-healthcheck.timer.example"
  "ecosystem.config.cjs"
  "package.json"
  "pnpm-lock.yaml"
  "pnpm-workspace.yaml"
  "vendor/xlsx-0.20.3.tgz"
  "docs/deployment/multitable-windows-onprem-easy-start-20260319.md"
  "docs/deployment/R89-Windows.zh-CN.md"
  "docs/deployment/multitable-onprem-package-layout-20260319.md"
  "docs/deployment/multitable-platform-rc-notes-20260404.md"
  "docs/deployment/tasks-enablement.md"
)

function info() {
  echo "[multitable-onprem-package-build] $*" >&2
}

function die() {
  echo "[multitable-onprem-package-build] ERROR: $*" >&2
  exit 1
}

function run() {
  info "+ $*"
  "$@"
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
    prune_node_modules "$dst"
  else
    cp "$src" "$dst"
  fi
}

function prune_node_modules() {
  local root="$1"
  [[ -e "$root" ]] || return 0
  # On-prem packages intentionally refresh dependencies on apply. Bundling
  # pnpm node_modules symlinks makes Windows extraction/copy fail on staged
  # paths before the dependency refresh can run.
  while IFS= read -r -d '' path; do
    rm -rf "$path"
  done < <(find "$root" -name node_modules -prune -print0)
}

function assert_no_macos_metadata_entries() {
  local archive="$1"
  local archive_type="$2"
  local label="$3"
  local matches
  case "$archive_type" in
    tgz)
      matches="$(tar -tzf "$archive" | LC_ALL=C grep -E '(^|/)(\._[^/]+|__MACOSX)(/|$)' | head -20 || true)"
      ;;
    zip)
      if command -v zipinfo >/dev/null 2>&1; then
        matches="$(zipinfo -1 "$archive" | LC_ALL=C grep -E '(^|/)(\._[^/]+|__MACOSX)(/|$)' | head -20 || true)"
      elif command -v unzip >/dev/null 2>&1; then
        matches="$(unzip -Z -1 "$archive" | LC_ALL=C grep -E '(^|/)(\._[^/]+|__MACOSX)(/|$)' | head -20 || true)"
      else
        die "zipinfo or unzip is required to inspect zip package entries"
      fi
      ;;
    *)
      die "Unknown archive type for macOS metadata check: ${archive_type}"
      ;;
  esac
  if [[ -n "$matches" ]]; then
    die "${label} must not contain macOS AppleDouble/resource-fork metadata entries. First entries: ${matches//$'\n'/, }"
  fi
}

function prune_non_runtime_artifacts() {
  local root="$1"
  [[ -d "$root" ]] || return 0
  # Strip internal plugin test suites, spike notes, and source maps so customer
  # on-prem archives contain runtime deliverables only (preserving runtime
  # fixtures such as yida-rule-templates and verified migration directories).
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

function write_windows_entrypoints() {
  cat > "${PACKAGE_ROOT}/deploy.bat" <<'EOF'
@echo off
setlocal
if "%~1"=="" (
  echo Usage: deploy.bat ^<package.zip^|package.tgz^> ^<approved-plan.json^>
  exit /b 64
)
REM Call the self-bootstrapping launcher so the FIRST apply on an upgrade uses
REM the freshest apply helper from inside the supplied package, not the stale
REM helper sitting in the installed root. The launcher extracts to a staging
REM temp dir, locates the staged apply helper, and invokes it with this
REM installed root as -RootDir. See multitable-onprem-deploy-launcher.ps1.
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0scripts\ops\multitable-onprem-deploy-launcher.ps1" -RootDir "%~dp0." -PackageArchive "%~1" -MigrationPlan "%~2"
set "APPLY_EXIT=%ERRORLEVEL%"
echo [multitable-onprem-deploy] apply exit=%APPLY_EXIT%
exit /b %APPLY_EXIT%
EOF

  # deploy-remote.bat is what Windows scheduled tasks typically call.
  # Previous versions fired deploy.bat in the background via `start ""`
  # and exited 0 immediately, so the scheduled-task Last Result never
  # reflected the actual apply outcome. #1526 follow-up makes it
  # synchronous: invoke deploy.bat in-process, redirect stdout/stderr to
  # deploy-remote.log, capture ERRORLEVEL, append "apply exit=N" to the
  # log AND to stdout, and propagate the captured code as the wrapper's
  # exit.
  cat > "${PACKAGE_ROOT}/deploy-remote.bat" <<'EOF'
@echo off
setlocal
if "%~1"=="" (
  echo Usage: deploy-remote.bat ^<package.zip^|package.tgz^> ^<approved-plan.json^>
  exit /b 64
)
if not exist "%~dp0output\logs" mkdir "%~dp0output\logs"
call "%~dp0deploy.bat" "%~1" "%~2" >> "%~dp0output\logs\deploy-remote.log" 2>&1
set "APPLY_EXIT=%ERRORLEVEL%"
>> "%~dp0output\logs\deploy-remote.log" echo [multitable-onprem-deploy-remote] apply exit=%APPLY_EXIT%
echo [multitable-onprem-deploy-remote] apply exit=%APPLY_EXIT%. See output\logs\deploy-remote.log
exit /b %APPLY_EXIT%
EOF

  cat > "${PACKAGE_ROOT}/deploy-${PACKAGE_RUN_LABEL}.bat" <<'EOF'
@echo off
setlocal
call "%~dp0deploy.bat" "%~1" "%~2"
set "APPLY_EXIT=%ERRORLEVEL%"
echo [multitable-onprem-deploy-label] apply exit=%APPLY_EXIT%
exit /b %APPLY_EXIT%
EOF

  cat > "${PACKAGE_ROOT}/bootstrap-admin.bat" <<'EOF'
@echo off
setlocal
if "%~1"=="" (
  echo Usage: bootstrap-admin.bat ^<admin-email^> ^<admin-password^> [admin-name]
  exit /b 64
)
if "%~2"=="" (
  echo Usage: bootstrap-admin.bat ^<admin-email^> ^<admin-password^> [admin-name]
  exit /b 64
)
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0scripts\ops\multitable-onprem-bootstrap-admin.ps1" -RootDir "%~dp0." -AdminEmail "%~1" -AdminPassword "%~2" -AdminName "%~3"
exit /b %ERRORLEVEL%
EOF

  cat > "${PACKAGE_ROOT}/bootstrap-admin-${PACKAGE_RUN_LABEL}.bat" <<'EOF'
@echo off
setlocal
call "%~dp0bootstrap-admin.bat" "%~1" "%~2" "%~3"
exit /b %ERRORLEVEL%
EOF
}

function write_windows_first_hop_bootstrap_assets() {
  cp "${PACKAGE_ROOT}/scripts/ops/multitable-onprem-deploy-launcher.ps1" "$BOOTSTRAP_PS1_TMP_PATH"

  cat > "$BOOTSTRAP_BAT_TMP_PATH" <<EOF
@echo off
setlocal
if "%~1"=="" (
  echo Usage: ${PACKAGE_NAME}-deploy-bootstrap.bat ^<package.zip^|package.tgz^> [installed-root] [install-deps:0^|1] [run-migrations:0^|1] [approved-plan.json]
  exit /b 64
)
set "INSTALL_ROOT=%~2"
if "%INSTALL_ROOT%"=="" set "INSTALL_ROOT=%cd%"
set "INSTALL_DEPS=%~3"
if "%INSTALL_DEPS%"=="" set "INSTALL_DEPS=1"
set "RUN_MIGRATIONS=%~4"
if "%RUN_MIGRATIONS%"=="" set "RUN_MIGRATIONS=1"
REM First-hop bootstrap sidecar. Use this from a release download when the
REM already-installed deploy.bat/launcher is too old to stage the new package
REM under C:\ms-tmp. It intentionally bypasses the installed launcher and runs
REM the fresh launcher sidecar next to this .bat file.
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0${PACKAGE_NAME}-deploy-bootstrap.ps1" -RootDir "%INSTALL_ROOT%" -PackageArchive "%~1" -InstallDeps "%INSTALL_DEPS%" -RunMigrations "%RUN_MIGRATIONS%" -MigrationPlan "%~5"
set "APPLY_EXIT=%ERRORLEVEL%"
echo [multitable-onprem-deploy-bootstrap] apply exit=%APPLY_EXIT%
exit /b %APPLY_EXIT%
EOF
}

function write_deployment_guides() {
  cat > "${PACKAGE_ROOT}/DEPLOYMENT.txt" <<EOF
MetaSheet Multitable On-Prem Deployable Package
Version: ${PACKAGE_VERSION}
Tag: ${PACKAGE_TAG}

What this archive is:
  This is a deployable on-prem application package. It contains the built
  frontend bundle, built backend dist, migrations, packaged plugins, deploy
  scripts, environment templates, nginx/systemd examples, and operator docs.

Why it looks like a source tree:
  The runtime uses workspace-relative paths, so the archive intentionally keeps
  directories such as apps/web/dist, packages/core-backend/dist, plugins,
  scripts, docker, ops, and docs. That layout does not mean this is a
  source-only archive.

What this archive is not:
  It is not a single binary.
  It is not a node_modules snapshot.
  It is not meant to be applied by hand-copying only selected source folders.
  It is not direct-replace-safe for a running installation without the apply
  helper or documented install flow.

Fresh Windows install:
  Extract a reference copy in a separate directory for documentation and the
  docker/app.env.multitable-onprem.template file. Never extract into RootDir.
  Create an empty RootDir and copy only the template to RootDir/docker/app.env.
  Complete the configuration, then follow INSTALL.txt (First-hop bootstrap)
  and docs/deployment/multitable-windows-onprem-easy-start-20260319.md.
  Use the original archive with the matching sidecar for BOTH plan and apply.
  Keep the plan outside RootDir. An existing backend must remain online.

$(windows_yida_guide full)

Upgrade / corrective reroll:
  Generate and confirm a migration plan using the matching bootstrap sidecar.
  Keep the same -EnvFile on both calls. Only for default config and proxy,
  from an existing root with a plan-aware launcher, you may apply with:
    deploy.bat <downloaded-package.zip> <approved-plan.json>

  Windows deploy defaults staging to C:\ms-tmp when no override is supplied, so
  .zip and .tgz applies avoid deep %TEMP% / MAX_PATH failures by default. You
  can still pin a different short local root before running deploy.bat:
    mkdir C:\ms-tmp 2>NUL
    set "METASHEET_ONPREM_STAGING_ROOT=C:\ms-tmp"
    deploy.bat <downloaded-package.zip> <approved-plan.json>

  Or run the PowerShell helper directly:
    powershell -NoProfile -ExecutionPolicy Bypass -File scripts\ops\multitable-onprem-apply-package.ps1 -RootDir . -PackageArchive <downloaded-package.zip> -MigrationPlan <approved-plan.json> -StagingRoot C:\ms-tmp

Dependency policy:
  node_modules are intentionally not bundled. The apply helper defaults to
  InstallDeps=1 and uses pnpm ${PACKAGE_PNPM_VERSION}, the exact version used by
  the package build. It first performs a full frozen install in staging. Only a
  successful preflight may enter the live-root overlay/dependency transaction;
  a live dependency activation failure restores both package files and the
  previous workspace node_modules before migrations or restart. Do not bypass
  this contract with --no-frozen-lockfile. The SheetJS (xlsx 0.20.3) tarball
  ships inside the package at vendor/xlsx-0.20.3.tgz, so the staging preflight
  needs only the npm registry.

Verification:
  A valid delivery asset passes:
    scripts/ops/multitable-onprem-package-verify.sh <package.zip|package.tgz>
EOF

  cat > "${PACKAGE_ROOT}/PACKAGE-METADATA.json" <<EOF
{
  "name": "${PACKAGE_NAME}",
  "version": "${PACKAGE_VERSION}",
  "tag": "${PACKAGE_TAG}",
  "artifactKind": "deployable-onprem-app-package",
  "windowsYidaPush": ${windows_yida_push},${windows_yida_policy}
  "deployMode": "fresh-extract-or-existing-root-apply",
  "directReplaceSafe": false,
  "nodeModulesBundled": false,
  "dependencyInstallMode": "refresh-on-apply",
  "pnpmVersion": "${PACKAGE_PNPM_VERSION}",
  "dependencyPreflight": "staging-full-install-before-live-overlay",
  "dependencyFailureRollback": true,
  "windowsEntryPoint": "deploy.bat <package.zip|package.tgz>",
  "windowsApplyCommand": "deploy.bat <package.zip|package.tgz> <approved-plan.json>",
  "windowsMigrationPlanRequired": true,
  "windowsFreshInstall": "bootstrap with a configuration-only target; extract reference files separately",
  "windowsFirstHopBootstrap": "release sidecar: ${PACKAGE_NAME}-deploy-bootstrap.ps1",
  "windowsFirstHopBootstrapWrapper": "release sidecar: ${PACKAGE_NAME}-deploy-bootstrap.bat",
  "windowsStagingRootEnv": "METASHEET_ONPREM_STAGING_ROOT",
  "windowsDefaultStagingRoot": "C:\\\\ms-tmp",
  "linuxEntryPoint": "scripts/ops/multitable-onprem-package-install.sh",
  "includedRuntimeRoots": [
    "apps/web/dist",
    "packages/core-backend/dist",
    "packages/core-backend/migrations",
    "packages/mssql-readonly-utils",
    "packages/openapi/dist-sdk",
    "plugins",
    "scripts/ops",
    "docker",
    "ops",
    "docs"
  ]
}
EOF
}

function write_build_provenance() {
  # Build-time source provenance + #1912 fix-marker attestation. The verify flow
  # (multitable-onprem-package-verify.sh) requires this file, asserts a real
  # 40-hex gitCommit, and cross-checks the issue1912 marker against the packaged
  # adapter. Helpers only — no customer runtime is touched here.
  local git_commit git_commit_short git_ref on_main marker_file marker_str embedded
  git_commit="${GITHUB_SHA:-$(git -C "$ROOT_DIR" rev-parse HEAD 2>/dev/null || echo unknown)}"
  if [[ "$git_commit" =~ ^[0-9a-f]{40}$ ]]; then
    git_commit_short="${git_commit:0:12}"
  else
    git_commit="unknown"
    git_commit_short="unknown"
  fi
  git_ref="${GITHUB_REF_NAME:-$(git -C "$ROOT_DIR" rev-parse --abbrev-ref HEAD 2>/dev/null || echo unknown)}"
  # Soft provenance signal: is the build commit reachable on origin/main? Never fail
  # (offline/disconnected builds are legitimate) — just record it for the reviewer.
  on_main="unknown"
  if [[ "$git_commit" != "unknown" ]] && git -C "$ROOT_DIR" rev-parse --verify -q origin/main >/dev/null 2>&1; then
    if git -C "$ROOT_DIR" merge-base --is-ancestor "$git_commit" origin/main 2>/dev/null; then
      on_main="true"
    else
      on_main="false"
      info "WARNING: build commit ${git_commit_short} is not on origin/main; package provenance is local-only"
    fi
  fi
  # Compute the #1912 marker presence from the STAGED adapter (the exact file about
  # to be packaged) — not a hardcoded literal — so the verify cross-check is real.
  marker_file="${PACKAGE_ROOT}/plugins/plugin-integration-core/lib/adapters/k3-wise-document-templates.cjs"
  marker_str="material-k3wise-customer-profile-v1"
  if [[ -f "$marker_file" ]] && grep -qF -- "$marker_str" "$marker_file"; then
    embedded="true"
  else
    embedded="false"
  fi
  cat > "${PACKAGE_ROOT}/BUILD_PROVENANCE.json" <<EOF
{
  "schema": "metasheet-onprem-build-provenance/v1",
  "packageName": "${PACKAGE_NAME}",
  "version": "${PACKAGE_VERSION}",
  "tag": "${PACKAGE_TAG}",
  "gitCommit": "${git_commit}",
  "gitCommitShort": "${git_commit_short}",
  "gitRef": "${git_ref}",
  "sourceIsOnOriginMain": "${on_main}",
  "ciRunId": "${GITHUB_RUN_ID:-local}",
  "ciRunAttempt": "${GITHUB_RUN_ATTEMPT:-local}",
  "builtAt": "$(date -u +"%Y-%m-%dT%H:%M:%SZ")",
  "webBuildFlags": {
    "VITE_MULTITABLE_RANGE_FILL_ENABLED": "${VITE_MULTITABLE_RANGE_FILL_ENABLED}",
    "rangeFillInPackagedDist": "${RANGE_FILL_IN_PACKAGED_DIST}"
  },
  "fixMarkers": {
    "issue1912": {
      "title": "K3 WISE M1 Material Save-only backend fix",
      "adapter": "plugins/plugin-integration-core/lib/adapters/k3-wise-document-templates.cjs",
      "marker": "${marker_str}",
      "embedded": ${embedded}
    }
  }
}
EOF
}

function assert_packaged_web_range_fill() {
  # Reads the web dist that is about to ship (the staged copy) and requires its baked range-fill
  # switch to equal VITE_MULTITABLE_RANGE_FILL_ENABLED. The probe answers on|off|unknown; unknown
  # (a toolchain change moved the minified shape, or the dist has no range toolbar) fails too.
  local expected observed
  expected="off"
  if [[ "${VITE_MULTITABLE_RANGE_FILL_ENABLED}" == "true" ]]; then
    expected="on"
  fi
  observed="$(node "$RANGE_FILL_PROBE" "${PACKAGE_ROOT}/apps/web/dist")" \
    || die "range-fill probe could not read the packaged web dist"
  if [[ "$observed" == "unknown" ]]; then
    # Not a switch problem: changing VITE_MULTITABLE_RANGE_FILL_ENABLED cannot fix this.
    die "range-fill probe cannot read the switch from the packaged web dist (answer: unknown). The probe no longer matches what this build emits (range toolbar text missing, or not exactly one baked default of the grid-range-fill-flags.ts shape) -- a toolchain upgrade or a source change moved it. Update RANGE_FILL_TOOLBAR_TEXT / RANGE_FILL_BAKED_DEFAULT_SHAPE in scripts/ops/multitable-onprem-web-range-fill-probe.mjs; do not change VITE_MULTITABLE_RANGE_FILL_ENABLED. Reproduce locally: VITE_MULTITABLE_RANGE_FILL_ENABLED=true pnpm --filter @metasheet/web build && node scripts/ops/multitable-onprem-web-range-fill-probe.mjs apps/web/dist (prints the reason on stderr); node --test scripts/ops/__tests__/multitable-onprem-package-range-fill.test.mjs checks the source binding"
  fi
  if [[ "$observed" != "$expected" ]]; then
    die "packaged web dist has range fill '${observed}' but VITE_MULTITABLE_RANGE_FILL_ENABLED=${VITE_MULTITABLE_RANGE_FILL_ENABLED} requires '${expected}'; rebuild apps/web with VITE_MULTITABLE_RANGE_FILL_ENABLED=true (or BUILD_WEB=1), or set VITE_MULTITABLE_RANGE_FILL_ENABLED=false to package an OFF build on purpose"
  fi
  RANGE_FILL_IN_PACKAGED_DIST="$observed"
  info "Packaged web dist range fill: ${observed}"
}

function cleanup() {
  [[ -n "$checksum_tmp" ]] && rm -f "$checksum_tmp" || true
  rm -rf "$TMP_OUTPUT_DIR" || true
}

function stamp_packaged_version() {
  local rel="$1"
  local file="${PACKAGE_ROOT}/${rel}"
  [[ -f "$file" ]] || return 0
  node - "$file" "$PACKAGE_VERSION" <<'EOF'
const fs = require('fs')

const [, , file, version] = process.argv
const raw = fs.readFileSync(file, 'utf8')
const json = JSON.parse(raw)
json.version = version
fs.writeFileSync(file, `${JSON.stringify(json, null, 2)}\n`, 'utf8')
EOF
}

function stamp_packaged_package_manager() {
  local file="${PACKAGE_ROOT}/package.json"
  node - "$file" "$PACKAGE_PNPM_VERSION" <<'EOF'
const fs = require('fs')

const [, , file, pnpmVersion] = process.argv
const json = JSON.parse(fs.readFileSync(file, 'utf8'))
json.packageManager = `pnpm@${pnpmVersion}`
fs.writeFileSync(file, `${JSON.stringify(json, null, 2)}\n`, 'utf8')
EOF
}

[[ "${VITE_MULTITABLE_RANGE_FILL_ENABLED}" == "true" || "${VITE_MULTITABLE_RANGE_FILL_ENABLED}" == "false" ]] \
  || die "VITE_MULTITABLE_RANGE_FILL_ENABLED must be literal true or false"

if [[ "$INSTALL_DEPS" == "1" ]]; then
  run pnpm install --frozen-lockfile
fi

if [[ "$BUILD_WEB" == "1" ]]; then
  # Only the literal true reaches Vite; false builds with the variable removed, which is the
  # front end's own default (grid-range-fill-flags.ts enables on the exact string 'true' only).
  web_build_env=(env -u VITE_MULTITABLE_RANGE_FILL_ENABLED)
  if [[ "${VITE_MULTITABLE_RANGE_FILL_ENABLED}" == "true" ]]; then
    web_build_env=(env VITE_MULTITABLE_RANGE_FILL_ENABLED=true)
  fi
  run "${web_build_env[@]}" pnpm --filter @metasheet/web build
fi

if [[ "$BUILD_BACKEND" == "1" ]]; then
  run pnpm --filter @metasheet/core-backend build
fi

trap cleanup EXIT

if [[ "$r90" == true ]]; then
  r90_kit="${OUTPUT_DIR}/${PACKAGE_NAME}-verification"
  [[ ! -e "$r90_kit" && ! -L "$r90_kit" ]] || die "Use a new R90 verification output directory"
fi

for rel in "${REQUIRED_PATHS[@]}"; do
  [[ -e "${ROOT_DIR}/${rel}" ]] || die "Required file missing before packaging: ${rel}"
done

run rm -rf "$BUILD_ROOT"
run mkdir -p "$PACKAGE_ROOT"
run mkdir -p "$OUTPUT_DIR"
run mkdir -p "$TMP_OUTPUT_DIR"
command -v zip >/dev/null 2>&1 || command -v 7z >/dev/null 2>&1 \
  || die "zip or 7z is required to build the Windows package"

for rel in "${REQUIRED_PATHS[@]}"; do
  copy_path "$rel"
done
prune_node_modules "$PACKAGE_ROOT"
prune_non_runtime_artifacts "$PACKAGE_ROOT"

assert_packaged_web_range_fill

stamp_packaged_version "package.json"
stamp_packaged_version "packages/core-backend/package.json"
stamp_packaged_package_manager
write_windows_entrypoints
write_deployment_guides
write_build_provenance
if [[ "$r90" == true ]]; then
  run node "${ROOT_DIR}/scripts/ops/r90/installer-profile.mjs" "$PACKAGE_ROOT"
fi

cat > "${PACKAGE_ROOT}/INSTALL.txt" <<EOF
MetaSheet Multitable On-Prem Package
Version: ${PACKAGE_VERSION}
Tag: ${PACKAGE_TAG}

Artifact type:
  deployable-onprem-app-package

Read first:
  DEPLOYMENT.txt

Important:
  This archive is a deployable on-prem package, not a source-only archive.
  It intentionally preserves workspace-style runtime paths because the backend,
  frontend, plugins, migrations, and ops scripts are resolved from those
  locations. Do not hand-copy selected directories into a running installation.
  For Windows use the matching bootstrap sidecar for planning and applying.
  For new sites extract a reference copy in a separate directory. Never extract into RootDir.
  Create an empty RootDir with only the completed docker/app.env from the template.
  For upgrades leave the existing backend online. Keep the plan outside RootDir.

$(windows_yida_guide short)

Install quickstart:
  docs/deployment/multitable-windows-onprem-easy-start-20260319.md

Package layout guide:
  docs/deployment/multitable-onprem-package-layout-20260319.md

Server-side apply helpers:
  deploy.bat <package.zip|package.tgz> <approved-plan.json>
  deploy-remote.bat <package.zip|package.tgz> <approved-plan.json>
  deploy-${PACKAGE_RUN_LABEL}.bat <package.zip|package.tgz> <approved-plan.json>
  bootstrap-admin.bat <admin-email> <admin-password> [admin-name]
  bootstrap-admin-${PACKAGE_RUN_LABEL}.bat <admin-email> <admin-password> [admin-name]

deploy.bat now calls scripts/ops/multitable-onprem-deploy-launcher.ps1 first,
which extracts the supplied package to a staging temp dir and invokes the
apply helper *from inside the new package*. This avoids the prior
"first apply uses the stale installed helper" issue on upgrades.

First-hop bootstrap sidecar:
  In the release directory, replace placeholders with absolute paths and the
  configured backend port. Keep the original ZIP beside the matching PS1.
  Generate a new plan, check the target fingerprint, migration list and backups.
  After approval run the second command with the same ZIP, root, file and plan.
    powershell -NoProfile -ExecutionPolicy Bypass -File ".\\${PACKAGE_NAME}-deploy-bootstrap.ps1" -RootDir "<install-root>" -PackageArchive ".\\${PACKAGE_NAME}.zip" -EnvFile "<config-file>" -BackendPort <port> -PlanMigrations -MigrationPlan "<plan.json>"
    powershell -NoProfile -ExecutionPolicy Bypass -File ".\\${PACKAGE_NAME}-deploy-bootstrap.ps1" -RootDir "<install-root>" -PackageArchive ".\\${PACKAGE_NAME}.zip" -EnvFile "<config-file>" -BackendPort <port> -MigrationPlan "<plan.json>"
  -BackendPort checks /health and /api/plugins directly on the local backend.
  Omit it only for the default local reverse proxy. The batch wrappers assume
  that proxy and default configuration. Use PowerShell for a selected -EnvFile.
  Existing sites only: an approved file-only repair requires both -InstallDeps 0
  and -RunMigrations 0. Never skip either phase for a new installation.
  The sidecar uses the current launcher logic immediately, defaults staging to
  C:\ms-tmp on Windows, and invokes the staged package's fresh apply helper.

Multitable permission-list closeout smoke (#3408):
  Set METASHEET_AUTH_TOKEN to a dedicated admin token, then run:
    node scripts/ops/multitable-permission-lists-postdeploy-smoke.mjs --base-url http://localhost:<port> --out-dir <safe-output-dir>
  Add --base-id <dedicated-smoke-base-id> when one is available. Without it,
  the script considers only token-visible bases with an explicit perf/smoke/test
  name and fails closed before mutation if no safe reusable base exists. It
  deletes its temporary sheet and emits values-free evidence only.

Stock-preparation batch identifier and scheduled pull clients (Node 18+ only):
  node scripts/ops/stock-preparation-pull-batch-install.mjs --help
    -> per-sheet pull-batch install client. The default is a values-free
       dry-run; install and abort act on one project and each run needs its
       own owner approval.
  node scripts/ops/stock-preparation-scheduled-pull.mjs --help
    -> scheduled PLM pull client for the OS timer; dry-run unless --apply.
  Both read their API address and token from the environment (see --help).

K3 WISE PoC operator tools (Node only; no Docker needed to run these):
  Runtime plugin:
    plugins/plugin-integration-core
      -> registers /api/integration/* routes used by the K3 WISE setup page.
  node scripts/ops/integration-k3wise-onprem-preflight.mjs --mock --out-dir <art>
    -> deployment readiness preflight (env / Postgres / migrations / fixtures).
       Add --live --gate-file <gate.json> once the customer GATE answers arrive.
  node scripts/ops/integration-k3wise-live-poc-preflight.mjs --input <gate.json> --out-dir <packet-dir>
    -> builds the Save-only live PoC packet from the GATE answer JSON.
  node scripts/ops/integration-k3wise-gate-contract-check.mjs --init-template <safe-dir>
    -> creates a fillable O1-O6/R1-R7 GATE contract packet,
       README-CUSTOMER-HANDOFF.zh.md, and 8 redacted sample skeletons outside
       Git. Fill the generated directory with customer evidence before running
       the checker below.
  node scripts/ops/integration-k3wise-gate-contract-check.mjs --input <contract.json> --out-dir <art>
    -> verifies O1-O6 and R1-R7 customer evidence before WebAPI read/list or
       relationship runtime work starts.
  node scripts/ops/integration-k3wise-live-poc-evidence.mjs --packet <packet.json> --evidence <evidence.json>
    -> compiles the live PoC evidence into a PASS / PARTIAL / FAIL signoff.
  Runbooks:
    docs/operations/k3-poc-onprem-preflight-runbook.md           (per-check fix recipes)
    docs/operations/integration-k3wise-onprem-operator-handoff-checklist.md (deploy-to-live handoff checklist)
    docs/operations/integration-k3wise-internal-trial-runbook.md  (post-deploy auth smoke)
    docs/operations/integration-k3wise-live-gate-execution-package.md (C0-C10 sequence + customer GATE fields)
    docs/operations/data-source-system-integration-c5-k3-mssql-smoke-runbook-20260615.md (C5 generic/K3 SQL Server smoke)

Legacy SQL readonly Bridge Agent tools (Windows bridge host only):
  powershell -ExecutionPolicy Bypass -File scripts\ops\bridge-agent-driver-smoke.ps1 ...
    -> BA-M0.5 driver smoke, runs connection.Open() and SELECT @@VERSION only.
  powershell -ExecutionPolicy Bypass -File scripts\ops\bridge-agent-readonly.ps1 -ConfigPath <local-config>
    -> BA-M1 localhost-only readonly bridge for allowlisted SQL views.
  powershell -ExecutionPolicy Bypass -File scripts\ops\bridge-agent-readonly-scheduled-task.ps1 -Action Install -StartAfterInstall
    -> persistent Windows Scheduled Task launcher for the readonly bridge.
  Runbooks:
    docs/operations/bridge-agent-driver-smoke-runbook-20260520.md
    docs/operations/bridge-agent-readonly-runbook-20260521.md

Runtime dependencies:
  node_modules are intentionally not bundled. deploy.bat defaults to
  InstallDeps=1 and activates dependencies with pinned pnpm ${PACKAGE_PNPM_VERSION}.
  The helper first runs the complete frozen install in staging; only then does
  it enter a rollback-protected live overlay and offline dependency activation.
  Do not hand-copy files or use --no-frozen-lockfile.

Windows staging root:
  The Windows helpers default staging to C:\ms-tmp when no override is supplied.
  If you need a different short local directory, set METASHEET_ONPREM_STAGING_ROOT
  before running deploy.bat:
    mkdir C:\ms-tmp 2>NUL
    set "METASHEET_ONPREM_STAGING_ROOT=C:\ms-tmp"
    deploy.bat <downloaded-package.zip> <approved-plan.json>
EOF

# Check the rendered instructions, including Bash heredoc expansion of the sidecar name.
for guide in "${PACKAGE_ROOT}/DEPLOYMENT.txt" "${PACKAGE_ROOT}/INSTALL.txt" \
  "${PACKAGE_ROOT}/docs/deployment/multitable-windows-onprem-easy-start-20260319.md" \
  "${PACKAGE_ROOT}/docs/deployment/multitable-onprem-package-layout-20260319.md"; do
  [[ -s "$guide" ]] || die "Missing Windows guide: $guide"
  if grep -Fq '${PACKAGE_NAME}' "$guide"; then die "Unexpanded name in $guide"; fi
  if grep -E 'deploy(-[^ ]+)?[.]bat <[^>]+>' "$guide" | grep -Fv '<approved-plan.json>'; then
    die "Missing approved plan in $guide"
  fi
done
for guide in "${PACKAGE_ROOT}/DEPLOYMENT.txt" "${PACKAGE_ROOT}/INSTALL.txt"; do
  grep -Fq 'Never extract into RootDir' "$guide" || die "Missing Windows fresh-install separation in $guide"
done
grep -Fq -- '-PlanMigrations -MigrationPlan' "${PACKAGE_ROOT}/INSTALL.txt" || die "Missing Windows plan command"
grep -Fq -- "${PACKAGE_NAME}-deploy-bootstrap.ps1" "${PACKAGE_ROOT}/INSTALL.txt" || die "Missing Windows sidecar"

run rm -f "$ARCHIVE_TGZ_TMP_PATH" "$ARCHIVE_ZIP_TMP_PATH" "$ARCHIVE_TGZ_SHA_TMP_PATH" "$ARCHIVE_ZIP_SHA_TMP_PATH" "$BOOTSTRAP_PS1_TMP_PATH" "$BOOTSTRAP_BAT_TMP_PATH" "$BOOTSTRAP_PS1_SHA_TMP_PATH" "$BOOTSTRAP_BAT_SHA_TMP_PATH" "$METADATA_JSON_TMP_PATH"
write_windows_first_hop_bootstrap_assets
find "$PACKAGE_ROOT" \( -name '._*' -o -name '__MACOSX' \) -prune -exec rm -rf {} +
run env COPYFILE_DISABLE=1 tar --no-xattrs -czf "$ARCHIVE_TGZ_TMP_PATH" -C "$BUILD_ROOT" "$PACKAGE_NAME"
# Git for Windows provides unzip and tar but may only have 7-Zip for writing.
if command -v zip >/dev/null 2>&1; then
  (cd "$BUILD_ROOT" && run env COPYFILE_DISABLE=1 zip -X -qr "$ARCHIVE_ZIP_TMP_PATH" "$PACKAGE_NAME")
else
  (cd "$BUILD_ROOT" && run 7z a -tzip -mx=5 -bso0 "$ARCHIVE_ZIP_TMP_PATH" "$PACKAGE_NAME")
fi
assert_no_macos_metadata_entries "$ARCHIVE_TGZ_TMP_PATH" tgz "tgz package"
assert_no_macos_metadata_entries "$ARCHIVE_ZIP_TMP_PATH" zip "zip package"
assert_no_non_runtime_or_sourcemap_entries "$ARCHIVE_TGZ_TMP_PATH" tgz "tgz package"
assert_no_non_runtime_or_sourcemap_entries "$ARCHIVE_ZIP_TMP_PATH" zip "zip package"
write_sha_file "$ARCHIVE_TGZ_TMP_PATH"
write_sha_file "$ARCHIVE_ZIP_TMP_PATH"
write_sha_file "$BOOTSTRAP_PS1_TMP_PATH"
write_sha_file "$BOOTSTRAP_BAT_TMP_PATH"
if [[ "$r90" == true ]]; then
  run node "${ROOT_DIR}/scripts/ops/r90/build-kit.mjs" "$PACKAGE_ROOT" "$TMP_OUTPUT_DIR"
fi

checksum_tmp="$(mktemp)"
if [[ -f "$CHECKSUM_FILE" ]]; then
  awk \
    -v tgz="${PACKAGE_NAME}.tgz" \
    -v zip="${PACKAGE_NAME}.zip" \
    -v ps1="${PACKAGE_NAME}-deploy-bootstrap.ps1" \
    -v bat="${PACKAGE_NAME}-deploy-bootstrap.bat" \
    '$2 != tgz && $2 != zip && $2 != ps1 && $2 != bat { print }' \
    "$CHECKSUM_FILE" > "$checksum_tmp"
else
  : > "$checksum_tmp"
fi
add_checksum_entry "$ARCHIVE_TGZ_TMP_PATH" >> "$checksum_tmp"
add_checksum_entry "$ARCHIVE_ZIP_TMP_PATH" >> "$checksum_tmp"
add_checksum_entry "$BOOTSTRAP_PS1_TMP_PATH" >> "$checksum_tmp"
add_checksum_entry "$BOOTSTRAP_BAT_TMP_PATH" >> "$checksum_tmp"

cat > "${METADATA_JSON_TMP_PATH}" <<EOF
{
  "name": "${PACKAGE_NAME}",
  "version": "${PACKAGE_VERSION}",
  "tag": "${PACKAGE_TAG}",
  "artifactKind": "deployable-onprem-app-package",
  "windowsYidaPush": ${windows_yida_push},${windows_yida_policy}
  "deployMode": "fresh-extract-or-existing-root-apply",
  "directReplaceSafe": false,
  "nodeModulesBundled": false,
  "pnpmVersion": "${PACKAGE_PNPM_VERSION}",
  "dependencyPreflight": "staging-full-install-before-live-overlay",
  "dependencyFailureRollback": true,
  "windowsEntryPoint": "deploy.bat <package.zip|package.tgz>",
  "windowsApplyCommand": "deploy.bat <package.zip|package.tgz> <approved-plan.json>",
  "windowsMigrationPlanRequired": true,
  "windowsFreshInstall": "bootstrap with a configuration-only target; extract reference files separately",
  "windowsFirstHopBootstrap": "$(basename "$BOOTSTRAP_PS1_PATH")",
  "windowsFirstHopBootstrapWrapper": "$(basename "$BOOTSTRAP_BAT_PATH")",
  "windowsStagingRootEnv": "METASHEET_ONPREM_STAGING_ROOT",
  "windowsDefaultStagingRoot": "C:\\\\ms-tmp",
  "attendanceOnly": false,
  "productMode": "platform",
  "includedPlugins": ["plugin-attendance", "plugin-integration-core", "plugin-elearning"],
  "archive": "$(basename "$ARCHIVE_TGZ_PATH")",
  "archiveZip": "$(basename "$ARCHIVE_ZIP_PATH")",
  "checksumFile": "$(basename "$CHECKSUM_FILE")",
  "generatedAt": "$(date -u +"%Y-%m-%dT%H:%M:%SZ")"
}
EOF

mv "$ARCHIVE_TGZ_TMP_PATH" "$ARCHIVE_TGZ_PATH"
mv "$ARCHIVE_ZIP_TMP_PATH" "$ARCHIVE_ZIP_PATH"
mv "$ARCHIVE_TGZ_SHA_TMP_PATH" "${ARCHIVE_TGZ_PATH}.sha256"
mv "$ARCHIVE_ZIP_SHA_TMP_PATH" "${ARCHIVE_ZIP_PATH}.sha256"
mv "$BOOTSTRAP_PS1_TMP_PATH" "$BOOTSTRAP_PS1_PATH"
mv "$BOOTSTRAP_BAT_TMP_PATH" "$BOOTSTRAP_BAT_PATH"
mv "$BOOTSTRAP_PS1_SHA_TMP_PATH" "${BOOTSTRAP_PS1_PATH}.sha256"
mv "$BOOTSTRAP_BAT_SHA_TMP_PATH" "${BOOTSTRAP_BAT_PATH}.sha256"
mv "$checksum_tmp" "$CHECKSUM_FILE"
checksum_tmp=""
mv "${METADATA_JSON_TMP_PATH}" "${METADATA_JSON_PATH}"
if [[ "$r90" == true ]]; then
  mv "$TMP_OUTPUT_DIR/verification" "$r90_kit"
  info "  verification_kit: $r90_kit"
fi
rm -rf "$TMP_OUTPUT_DIR"

info "Package built:"
info "  archive_tgz: ${ARCHIVE_TGZ_PATH}"
info "  archive_zip: ${ARCHIVE_ZIP_PATH}"
info "  checksum_tgz: ${ARCHIVE_TGZ_PATH}.sha256"
info "  checksum_zip: ${ARCHIVE_ZIP_PATH}.sha256"
info "  bootstrap_ps1: ${BOOTSTRAP_PS1_PATH}"
info "  bootstrap_bat: ${BOOTSTRAP_BAT_PATH}"
info "  checksum_bootstrap_ps1: ${BOOTSTRAP_PS1_PATH}.sha256"
info "  checksum_bootstrap_bat: ${BOOTSTRAP_BAT_PATH}.sha256"
info "  index: ${CHECKSUM_FILE}"
info "  metadata_json: ${METADATA_JSON_PATH}"
