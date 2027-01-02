#!/usr/bin/env bash
set -euo pipefail

PACKAGE_FILE="${1:-}"
VERIFY_SHA="${VERIFY_SHA:-1}"
VERIFY_NO_GITHUB_LINKS="${VERIFY_NO_GITHUB_LINKS:-1}"
EXTRACT_ROOT="${EXTRACT_ROOT:-}"
VERIFY_REPORT_JSON="${VERIFY_REPORT_JSON:-}"
VERIFY_REPORT_MD="${VERIFY_REPORT_MD:-}"
cleanup_extract_root=0
list_file=""
pkg_name=""
pkg_root=""
archive_type="unknown"
# Derived (not hardcoded) — set by verify_no_loopback_frontend_config() itself on a
# successful run; stays "SKIPPED" if that function's call site is ever removed from
# the main flow below, so write_optional_report cannot report a check that never ran.
loopback_status="SKIPPED"
# Same pattern: set to PASS only by verify_stock_preparation_manual_rows_contract() itself.
manual_rows_status="SKIPPED"
# The range-fill provenance check runs the probe that sits beside this verifier (shipped in the
# package next to it, see multitable-onprem-package-build.sh REQUIRED_PATHS).
VERIFY_SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

function die() {
  echo "[multitable-onprem-package-verify] ERROR: $*" >&2
  exit 1
}

function info() {
  echo "[multitable-onprem-package-verify] $*" >&2
}

function search_fixed_string() {
  local needle="$1"
  shift

  # Use grep for package files. The verifier runs under Git Bash on Windows,
  # where ripgrep argument conversion can rewrite a leading slash in a marker
  # such as /manual-fields into a filesystem path. Grep handles both the
  # ignored build output and the extracted /tmp paths without that conversion.
  grep -rIF -- "$needle" "$@" >/dev/null 2>&1
}

function search_extended_regex() {
  local pattern="$1"
  shift

  grep -rIE -- "$pattern" "$@" >/dev/null 2>&1
}

function verify_windows_entrypoints() {
  local root="$1"
  local start_script="${root}/deploy.bat"
  local remote_script="${root}/deploy-remote.bat"
  local bootstrap_script="${root}/bootstrap-admin.bat"

  if ! search_fixed_string 'multitable-onprem-deploy-launcher.ps1' "$start_script"; then
    die "deploy.bat must call the self-bootstrapping PowerShell launcher (multitable-onprem-deploy-launcher.ps1) so first apply on an upgrade uses the freshest apply helper from the supplied package"
  fi

  if search_fixed_string 'multitable-onprem-apply-package.sh' "$start_script"; then
    die "deploy.bat must not require bash or the .sh apply helper"
  fi

  if search_fixed_string 'multitable-onprem-apply-package.ps1' "$start_script"; then
    die "deploy.bat must not call the apply helper directly; it must go through the launcher so a stale installed apply helper cannot win on first apply"
  fi

  # #1526 follow-up (2026-05-20): deploy.bat must capture the launcher's
  # ERRORLEVEL into APPLY_EXIT, emit a parseable `apply exit=N` marker,
  # and propagate the captured code as its own exit. Otherwise a stale
  # %ERRORLEVEL% leak elsewhere in the call chain could leave the outer
  # scheduled-task Last Result as 1 when apply itself returned 0.
  search_fixed_string 'set "APPLY_EXIT=%ERRORLEVEL%"' "$start_script" || die "deploy.bat must capture the launcher exit code into APPLY_EXIT"
  search_fixed_string '[multitable-onprem-deploy] apply exit=%APPLY_EXIT%' "$start_script" || die "deploy.bat must echo a parseable apply exit marker"
  search_fixed_string 'exit /b %APPLY_EXIT%' "$start_script" || die "deploy.bat must propagate the captured APPLY_EXIT as its own exit code"

  local launcher_helper="${root}/scripts/ops/multitable-onprem-deploy-launcher.ps1"
  if [[ ! -f "$launcher_helper" ]]; then
    die "PowerShell launcher script must be packaged for deploy.bat self-bootstrap"
  fi
  search_fixed_string '[multitable-onprem-deploy-launcher]' "$launcher_helper" || die "launcher must self-identify in its logs"
  search_fixed_string 'Write-Host ("[multitable-onprem-deploy-launcher] {0}" -f $Message)' "$launcher_helper" || die "launcher must log through Write-Host so informational messages do not pollute helper return values"
  if search_fixed_string 'Write-Output ("[multitable-onprem-deploy-launcher] {0}" -f $Message)' "$launcher_helper"; then
    die "launcher must not log through Write-Output; PowerShell success-stream output pollutes helper return values such as the staging root"
  fi
  search_fixed_string 'Expand-StagingArchive' "$launcher_helper" || die "launcher must extract the supplied package into a staging directory before invoking the apply helper"
  search_fixed_string "defaulting to short Windows staging root" "$launcher_helper" || die "launcher must default to a short Windows staging root when METASHEET_ONPREM_STAGING_ROOT is unset"
  search_fixed_string "C:\ms-tmp" "$launcher_helper" || die "launcher must use C:\\ms-tmp as the built-in short Windows staging default"
  search_fixed_string 'System.IO.Compression.ZipFile' "$launcher_helper" || die "launcher must use .NET ZipFile for zip extraction instead of Expand-Archive"
  search_fixed_string 'ExtractToDirectory' "$launcher_helper" || die "launcher must extract zip archives with ZipFile.ExtractToDirectory"
  if search_fixed_string 'Expand-Archive' "$launcher_helper"; then
    die "launcher must not use Expand-Archive for zip deploy extraction; use .NET ZipFile so default zip deploy avoids Expand-Archive cleanup/path failures"
  fi
  search_fixed_string 'Resolve-StagedPackageRoot' "$launcher_helper" || die "launcher must resolve the staged package root before invoking the apply helper"
  search_fixed_string 'METASHEET_ONPREM_STAGING_ROOT' "$launcher_helper" || die "launcher must support METASHEET_ONPREM_STAGING_ROOT for short Windows staging paths"
  search_fixed_string '-StagingRoot $stagingBase' "$launcher_helper" || die "launcher must pass its resolved staging base to the staged apply helper"
  search_fixed_string 'multitable-onprem-apply-package.ps1' "$launcher_helper" || die "launcher must invoke the staged apply helper from inside the extracted package"
  search_fixed_string 'Remove-Item -LiteralPath $stage' "$launcher_helper" || die "launcher must clean up staging extraction on exit"
  # #1526 follow-up (2026-05-20): launcher must use the apply.ps1
  # throw/no-throw contract (not $LASTEXITCODE, which leaks from external
  # subprograms apply invoked) and must emit a parseable `apply exit=N`
  # marker so deploy-remote.log / scheduled-task stdout carry an
  # unambiguous inner-most exit signal.
  search_fixed_string 'apply exit=' "$launcher_helper" || die "launcher must emit a parseable apply exit marker before exiting"
  if search_fixed_string 'if ($null -ne $LASTEXITCODE) {' "$launcher_helper"; then
    die "launcher must not derive its exit from \$LASTEXITCODE (it leaks from apply's external sub-programs); use the try/catch throw/no-throw contract instead"
  fi

  local apply_helper="${root}/scripts/ops/multitable-onprem-apply-package.ps1"
  search_fixed_string 'Write-Host "[multitable-onprem-apply-package] $Message"' "$apply_helper" || die "PowerShell apply helper must log through Write-Host so informational messages do not pollute helper return values"
  if search_fixed_string 'Write-Output "[multitable-onprem-apply-package] $Message"' "$apply_helper"; then
    die "PowerShell apply helper must not log through Write-Output; PowerShell success-stream output pollutes helper return values such as the staging root"
  fi
  search_fixed_string 'Preflight dependencies in staging (pinned pnpm, frozen lockfile)' "$apply_helper" || die "PowerShell apply helper must complete a pinned frozen dependency preflight before touching the live root"
  search_fixed_string 'Activate preflighted dependencies in live root (offline, rollback protected)' "$apply_helper" || die "PowerShell apply helper must activate only preflighted dependencies inside the rollback transaction"
  search_fixed_string "defaulting to short Windows staging root" "$apply_helper" || die "PowerShell apply helper must default to a short Windows staging root when METASHEET_ONPREM_STAGING_ROOT is unset"
  search_fixed_string "C:\ms-tmp" "$apply_helper" || die "PowerShell apply helper must use C:\\ms-tmp as the built-in short Windows staging default"
  search_fixed_string 'System.IO.Compression.ZipFile' "$apply_helper" || die "PowerShell apply helper must use .NET ZipFile for zip extraction instead of Expand-Archive"
  search_fixed_string 'ExtractToDirectory' "$apply_helper" || die "PowerShell apply helper must extract zip archives with ZipFile.ExtractToDirectory"
  if search_fixed_string 'Expand-Archive' "$apply_helper"; then
    die "PowerShell apply helper must not use Expand-Archive for zip deploy extraction; use .NET ZipFile so default zip deploy avoids Expand-Archive cleanup/path failures"
  fi
  search_fixed_string 'DependencyRefreshTimeoutSec' "$apply_helper" || die "PowerShell apply helper must expose dependency refresh timeout"
  search_fixed_string 'DependencyRefreshHeartbeatSec' "$apply_helper" || die "PowerShell apply helper must expose dependency refresh heartbeat"
  search_fixed_string 'METASHEET_ONPREM_STAGING_ROOT' "$apply_helper" || die "PowerShell apply helper must support METASHEET_ONPREM_STAGING_ROOT for short Windows extraction paths"
  search_fixed_string 'Staging base:' "$apply_helper" || die "PowerShell apply helper must log the resolved staging base"
  search_fixed_string 'dependency-preflight-' "$apply_helper" || die "PowerShell apply helper must write dependency preflight stdout/stderr logs"
  search_fixed_string 'dependency-activate-' "$apply_helper" || die "PowerShell apply helper must write live dependency activation stdout/stderr logs"
  search_fixed_string 'pnpm path:' "$apply_helper" || die "PowerShell apply helper must log pnpm path before dependency refresh"
  search_fixed_string 'pnpm version:' "$apply_helper" || die "PowerShell apply helper must log pnpm version before dependency refresh"
  search_fixed_string 'Resolve-PnpmInstallCommand' "$apply_helper" || die "PowerShell apply helper must resolve a dedicated pnpm install command"
  search_fixed_string "\$SupportedPackagePnpmVersion = '9.15.9'" "$apply_helper" || die "PowerShell apply helper must pin the package-supported pnpm version to 9.15.9"
  search_fixed_string 'prepare "pnpm@$RequiredVersion" --activate' "$apply_helper" || die "PowerShell apply helper must activate the pinned pnpm version through corepack when available"
  search_fixed_string 'PNPM_VERSION_MISMATCH' "$apply_helper" || die "PowerShell apply helper must reject a resolved pnpm version that differs from package metadata"
  search_fixed_string 'pnpm.cmd' "$apply_helper" || die "PowerShell apply helper must prefer pnpm.cmd for Windows scheduled-task install"
  search_fixed_string 'cmd.exe' "$apply_helper" || die "PowerShell apply helper must run dependency refresh through cmd.exe"
  search_fixed_string 'dependency-refresh-wrapper' "$apply_helper" || die "PowerShell apply helper must generate a dependency refresh command wrapper"
  search_fixed_string 'CI=true' "$apply_helper" || die "PowerShell apply helper must force dependency refresh into non-interactive CI mode"
  search_fixed_string 'PNPM_CONFIG_CONFIRM_MODULES_PURGE=false' "$apply_helper" || die "PowerShell apply helper must disable pnpm module purge confirmation"
  search_fixed_string '--reporter=append-only' "$apply_helper" || die "PowerShell apply helper must use append-only pnpm reporter for deploy logs"
  search_fixed_string '--offline' "$apply_helper" || die "PowerShell apply helper must activate the staging-prefetched dependency set offline"
  search_fixed_string '--store-dir' "$apply_helper" || die "PowerShell apply helper must pin a deploy-local pnpm store"
  search_fixed_string '.pnpm-store' "$apply_helper" || die "PowerShell apply helper must create a deploy-local pnpm store"
  search_fixed_string 'config get registry' "$apply_helper" || die "PowerShell apply helper must log pnpm registry diagnostics"
  search_fixed_string 'config get store-dir' "$apply_helper" || die "PowerShell apply helper must log pnpm store diagnostics"
  search_fixed_string 'taskkill.exe' "$apply_helper" || die "PowerShell apply helper must kill the dependency refresh process tree on timeout"
  search_fixed_string 'still running after' "$apply_helper" || die "PowerShell apply helper must emit dependency refresh heartbeat progress"
  search_fixed_string 'timed out after' "$apply_helper" || die "PowerShell apply helper must fail dependency refresh with a timeout"
  search_fixed_string 'Get-DependencyRefreshExitCodeFromLog' "$apply_helper" || die "PowerShell apply helper must recover the wrapper exit marker when Start-Process exit code is blank"
  search_fixed_string 'WaitForExit()' "$apply_helper" || die "PowerShell apply helper must wait for process exit before reading ExitCode"
  search_fixed_string 'New-PackageOverlayTransaction' "$apply_helper" || die "PowerShell apply helper must snapshot overwritten package files before live activation"
  search_fixed_string 'Move-WorkspaceNodeModulesForRollback' "$apply_helper" || die "PowerShell apply helper must preserve existing workspace node_modules before live activation"
  search_fixed_string 'Restore-WorkspaceNodeModules' "$apply_helper" || die "PowerShell apply helper must restore existing workspace node_modules after activation failure"
  search_fixed_string 'Restore-PackageOverlay' "$apply_helper" || die "PowerShell apply helper must restore package files after activation failure"
  search_fixed_string 'PACKAGE_DEPENDENCY_ROLLBACK_FAILED' "$apply_helper" || die "PowerShell apply helper must fail distinctly when rollback itself is incomplete"
  local preflight_line overlay_line
  preflight_line="$(grep -nF 'Preflight dependencies in staging (pinned pnpm, frozen lockfile)' "$apply_helper" | tail -n 1 | cut -d: -f1)"
  overlay_line="$(grep -nF 'Copy-PackageOverlay -Transaction $overlayTransaction' "$apply_helper" | tail -n 1 | cut -d: -f1)"
  [[ -n "$preflight_line" && -n "$overlay_line" && "$preflight_line" -lt "$overlay_line" ]] || die "PowerShell apply helper must run dependency preflight before the live package overlay"
  if search_fixed_string "-not (Test-Path -LiteralPath (Join-Path \$resolvedRoot 'node_modules'))" "$apply_helper"; then
    die "PowerShell apply helper must not skip dependency refresh just because root node_modules already exists"
  fi
  # #1526 follow-up (2026-05-20): apply.ps1 must load the env file before
  # migration/restart so node migrate.js inherits DATABASE_URL / JWT_SECRET.
  # Without these markers an older apply.ps1 would silently regress to the
  # pre-fix state where official Windows apply died with "DATABASE_URL not set".
  search_fixed_string 'Import-AppEnvFile' "$apply_helper" || die "PowerShell apply helper must define Import-AppEnvFile to load the deploy env file before migration (#1526 migration env loading)"
  search_fixed_string 'Loaded env from' "$apply_helper" || die "PowerShell apply helper must invoke env loading and log the source path before migration (#1526 migration env loading)"

  if ! search_fixed_string 'deploy-remote.log' "$remote_script"; then
    die "deploy-remote.bat must continue writing output\\logs\\deploy-remote.log"
  fi

  # #1526 follow-up (2026-05-20): deploy-remote.bat is what Windows
  # scheduled tasks call. Previously it fired deploy.bat in the
  # background via `start ""` and exited 0 - so the scheduled-task
  # Last Result was always 0, regardless of whether apply succeeded
  # or failed (and the apply log never carried a final exit marker).
  # The wrapper must now be SYNCHRONOUS, capture ERRORLEVEL, append
  # `apply exit=N` to deploy-remote.log AND to stdout, and propagate.
  if search_fixed_string 'start "" /min cmd /c' "$remote_script"; then
    die "deploy-remote.bat must not fire deploy.bat as a background `start \"\"` process; it must invoke deploy.bat synchronously so the captured apply exit can become the wrapper's exit code"
  fi
  search_fixed_string 'call "%~dp0deploy.bat" "%~1" "%~2" >> "%~dp0output\logs\deploy-remote.log" 2>&1' "$remote_script" || die "deploy-remote.bat must forward the plan to deploy.bat and append stdout/stderr to deploy-remote.log"
  search_fixed_string 'set "APPLY_EXIT=%ERRORLEVEL%"' "$remote_script" || die "deploy-remote.bat must capture deploy.bat's ERRORLEVEL into APPLY_EXIT"
  search_fixed_string '[multitable-onprem-deploy-remote] apply exit=%APPLY_EXIT%' "$remote_script" || die "deploy-remote.bat must emit a parseable apply exit marker to deploy-remote.log and stdout"
  search_fixed_string 'exit /b %APPLY_EXIT%' "$remote_script" || die "deploy-remote.bat must propagate the captured APPLY_EXIT as its own exit code so the outer scheduled-task Last Result matches the apply outcome"

  if [[ -n "$deploy_run_wrapper" ]] && ! search_fixed_string 'call "%~dp0deploy.bat" "%~1"' "$deploy_run_wrapper"; then
    die "$(basename "$deploy_run_wrapper") must delegate to deploy.bat"
  fi
  if [[ -n "$deploy_run_wrapper" ]]; then
    search_fixed_string 'set "APPLY_EXIT=%ERRORLEVEL%"' "$deploy_run_wrapper" || die "$(basename "$deploy_run_wrapper") must capture deploy.bat's ERRORLEVEL into APPLY_EXIT"
    search_fixed_string '[multitable-onprem-deploy-label] apply exit=%APPLY_EXIT%' "$deploy_run_wrapper" || die "$(basename "$deploy_run_wrapper") must echo a parseable apply exit marker"
    search_fixed_string 'exit /b %APPLY_EXIT%' "$deploy_run_wrapper" || die "$(basename "$deploy_run_wrapper") must propagate APPLY_EXIT"
  fi

  if ! search_fixed_string 'multitable-onprem-bootstrap-admin.ps1' "$bootstrap_script"; then
    die "bootstrap-admin.bat must call the PowerShell-native multitable bootstrap helper"
  fi

  if [[ -n "$bootstrap_run_wrapper" ]] && ! search_fixed_string 'call "%~dp0bootstrap-admin.bat" "%~1" "%~2" "%~3"' "$bootstrap_run_wrapper"; then
    die "$(basename "$bootstrap_run_wrapper") must delegate to bootstrap-admin.bat"
  fi
}

function verify_root_runtime_dependencies() {
  local root="$1"
  local package_json="${root}/package.json"

  search_fixed_string '"bcryptjs"' "$package_json" || die "root package.json must include bcryptjs for Windows bootstrap compatibility"
  search_fixed_string '"packageManager": "pnpm@9.15.9"' "$package_json" || die "packaged root package.json must pin pnpm@9.15.9"
}

function verify_no_native_bcrypt_dependency() {
  local root="$1"
  local core_backend_package_json="${root}/packages/core-backend/package.json"
  local lockfile="${root}/pnpm-lock.yaml"

  [[ -f "$core_backend_package_json" ]] || die "core-backend package.json must be present"
  [[ -f "$lockfile" ]] || die "pnpm-lock.yaml must be present"
  search_fixed_string '"bcryptjs":' "$core_backend_package_json" || die "core-backend package.json must keep the portable bcryptjs runtime"
  if search_fixed_string '"bcrypt":' "$core_backend_package_json" || search_fixed_string '"@types/bcrypt":' "$core_backend_package_json"; then
    die "core-backend package.json must not depend on native bcrypt or its unused type package"
  fi
  if grep -Eq "^[[:space:]]+(bcrypt@|'@types/bcrypt@)" "$lockfile"; then
    die "pnpm lockfile must not contain native bcrypt build dependencies"
  fi
}

function verify_integration_plugin_runtime_dependencies() {
  local root="$1"
  local workspace_yaml="${root}/pnpm-workspace.yaml"
  local lockfile="${root}/pnpm-lock.yaml"
  local web_package_json="${root}/apps/web/package.json"
  local core_backend_package_json="${root}/packages/core-backend/package.json"
  local generic_sqlserver_smoke="${root}/packages/core-backend/scripts/smoke-sqlserver.ts"
  local plugin_package_json="${root}/plugins/plugin-integration-core/package.json"
  local k3_sqlserver_smoke="${root}/plugins/plugin-integration-core/scripts/smoke-k3-sqlserver-executor.cjs"
  local sql_executor="${root}/plugins/plugin-integration-core/lib/adapters/k3-wise-sqlserver-executor.cjs"
  local c5_sqlserver_smoke_runbook="${root}/docs/operations/data-source-system-integration-c5-k3-mssql-smoke-runbook-20260615.md"
  local mssql_helper_package_json="${root}/packages/mssql-readonly-utils/package.json"
  local mssql_helper="${root}/packages/mssql-readonly-utils/index.cjs"
  local sdk_package_json="${root}/packages/openapi/dist-sdk/package.json"
  local plugin_entry="${root}/plugins/plugin-integration-core/index.cjs"

  if [[ -f "${root}/packages/core-backend/dist/onprem-migrations.json" ]]; then
    generic_sqlserver_smoke="${root}/packages/core-backend/scripts/smoke-sqlserver.mjs"
    [[ -f "${root}/scripts/ops/onprem-migration-inventory.mjs" ]] || die "Packaged migration verifier missing"
    [[ ! -e "${root}/packages/core-backend/scripts/smoke-sqlserver.ts" ]] || die "Unexpected smoke TypeScript source"
    search_fixed_string '"smoke:sqlserver": "node scripts/smoke-sqlserver.mjs"' "$core_backend_package_json" || die "Compiled SQL Server smoke command missing"
    node "${VERIFY_SCRIPT_DIR}/onprem-migration-inventory.mjs" "$root" || die "Compiled migration inventory validation failed"
  else
    # Before the migration inventory, the package shipped the TypeScript CLI.
    search_fixed_string '"smoke:sqlserver": "tsx scripts/smoke-sqlserver.ts"' "$core_backend_package_json" || die "core-backend package.json must expose the generic SQL Server smoke command"
  fi
  search_fixed_string '"@metasheet/sdk": "workspace:*"' "$web_package_json" || die "web package.json must keep the packaged workspace SDK dependency"
  search_fixed_string 'export function buildConfig' "$generic_sqlserver_smoke" || die "generic SQL Server smoke script must be packaged and export buildConfig for its test seam"
  search_fixed_string '../dist/src/data-adapters/MSSQLAdapter.js' "$generic_sqlserver_smoke" || die "generic SQL Server smoke script must load the deployable compiled MSSQLAdapter path"
  search_fixed_string '../src/data-adapters/MSSQLAdapter.ts' "$generic_sqlserver_smoke" || die "generic SQL Server smoke script must keep a local source fallback for development/tests"
  search_fixed_string 'MSSQL_LEGACY_TLS' "$generic_sqlserver_smoke" || die "generic SQL Server smoke script must expose legacy TLS knobs"
  search_fixed_string '"@metasheet/mssql-readonly-utils"' "$core_backend_package_json" || die "core-backend package.json must include the shared MSSQL read-only helper dependency"
  search_fixed_string '"mssql"' "$plugin_package_json" || die "plugin-integration-core package.json must include mssql for the built-in SQL Server read executor"
  search_fixed_string '"@metasheet/mssql-readonly-utils"' "$plugin_package_json" || die "plugin-integration-core package.json must include the shared MSSQL read-only helper dependency"
  search_fixed_string '"smoke:k3-sqlserver-executor": "node scripts/smoke-k3-sqlserver-executor.cjs"' "$plugin_package_json" || die "plugin-integration-core package.json must expose the K3 SQL Server smoke command"
  search_fixed_string 'K3_MSSQL_LEGACY_TLS' "$k3_sqlserver_smoke" || die "K3 SQL Server smoke script must be packaged and expose legacy TLS knobs"
  search_fixed_string 'pnpm --filter @metasheet/core-backend smoke:sqlserver' "$c5_sqlserver_smoke_runbook" || die "C5 SQL Server smoke runbook must document the generic SQL Server smoke command"
  search_fixed_string 'pnpm --filter plugin-integration-core smoke:k3-sqlserver-executor' "$c5_sqlserver_smoke_runbook" || die "C5 SQL Server smoke runbook must document the K3 SQL Server smoke command"
  search_fixed_string 'No write boundary is crossed' "$c5_sqlserver_smoke_runbook" || die "C5 SQL Server smoke runbook must keep the no-write boundary"
  search_fixed_string "  - 'packages/*'" "$workspace_yaml" || die "pnpm-workspace.yaml must include packages/* so workspace helper packages resolve during deploy dependency refresh"
  search_fixed_string 'version: link:../mssql-readonly-utils' "$lockfile" || die "pnpm-lock.yaml must link core-backend to packages/mssql-readonly-utils for frozen deploy installs"
  search_fixed_string 'version: link:../../packages/mssql-readonly-utils' "$lockfile" || die "pnpm-lock.yaml must link plugin-integration-core to packages/mssql-readonly-utils for frozen deploy installs"
  search_fixed_string 'version: link:../../packages/openapi/dist-sdk' "$lockfile" || die "pnpm-lock.yaml must link the web app to the packaged SDK for frozen deploy installs"
  search_fixed_string '"name": "@metasheet/mssql-readonly-utils"' "$mssql_helper_package_json" || die "shared MSSQL helper package.json must declare @metasheet/mssql-readonly-utils"
  search_fixed_string '"main": "index.cjs"' "$mssql_helper_package_json" || die "shared MSSQL helper package.json must expose index.cjs as its runtime main"
  search_fixed_string '"name": "@metasheet/sdk"' "$sdk_package_json" || die "packaged SDK package.json must declare @metasheet/sdk"
  search_fixed_string 'createK3WiseSqlServerReadOnlyExecutor' "$sql_executor" || die "SQL Server read-only executor must be packaged"
  search_fixed_string 'buildSharedSimpleSelectQuery' "$sql_executor" || die "SQL Server executor must call the shared bounded read-only SELECT helper"
  search_fixed_string 'function buildSimpleSelectQuery' "$mssql_helper" || die "shared MSSQL helper must package the bounded SELECT builder"
  search_fixed_string 'SELECT TOP' "$mssql_helper" || die "shared MSSQL helper must build bounded read-only SELECT statements"
  search_fixed_string 'SQLSERVER_WRITE_EXECUTOR_DISABLED' "$sql_executor" || die "SQL Server executor must keep built-in writes disabled"
  search_fixed_string 'createK3WiseSqlServerChannelFactory({ queryExecutor: sqlServerQueryExecutor })' "$plugin_entry" || die "plugin runtime must inject the built-in SQL Server query executor"
}

function verify_deployable_artifact_contract() {
  local root="$1"
  local deployment_txt="${root}/DEPLOYMENT.txt"
  local install_txt="${root}/INSTALL.txt"
  local metadata_json="${root}/PACKAGE-METADATA.json"

  search_fixed_string 'deployable on-prem application package' "$deployment_txt" || die "DEPLOYMENT.txt must say the archive is deployable"
  search_fixed_string 'source-only archive' "$deployment_txt" || die "DEPLOYMENT.txt must explain that the workspace layout is not source-only"
  search_fixed_string 'not direct-replace-safe' "$deployment_txt" || die "DEPLOYMENT.txt must warn against direct replacement of a running install"
  search_fixed_string 'deploy.bat <downloaded-package.zip>' "$deployment_txt" || die "DEPLOYMENT.txt must show the Windows upgrade entrypoint"
  search_fixed_string 'METASHEET_ONPREM_STAGING_ROOT' "$deployment_txt" || die "DEPLOYMENT.txt must document the short Windows staging root override"
  search_fixed_string 'node_modules are intentionally not bundled' "$deployment_txt" || die "DEPLOYMENT.txt must document node_modules policy"

  search_fixed_string 'DEPLOYMENT.txt' "$install_txt" || die "INSTALL.txt must point operators at DEPLOYMENT.txt"
  search_fixed_string 'deployable-onprem-app-package' "$install_txt" || die "INSTALL.txt must identify the artifact type"
  search_fixed_string 'not a source-only archive' "$install_txt" || die "INSTALL.txt must distinguish deployable package from source-only archive"

  search_fixed_string '"artifactKind": "deployable-onprem-app-package"' "$metadata_json" || die "PACKAGE-METADATA.json must identify deployable artifact kind"
  search_fixed_string '"deployMode": "fresh-extract-or-existing-root-apply"' "$metadata_json" || die "PACKAGE-METADATA.json must document deploy mode"
  search_fixed_string '"directReplaceSafe": false' "$metadata_json" || die "PACKAGE-METADATA.json must mark direct replacement unsafe"
  search_fixed_string '"nodeModulesBundled": false' "$metadata_json" || die "PACKAGE-METADATA.json must document node_modules policy"
  search_fixed_string '"dependencyInstallMode": "refresh-on-apply"' "$metadata_json" || die "PACKAGE-METADATA.json must document dependency refresh policy"
  search_fixed_string '"pnpmVersion": "9.15.9"' "$metadata_json" || die "PACKAGE-METADATA.json must pin pnpm 9.15.9"
  search_fixed_string '"dependencyPreflight": "staging-full-install-before-live-overlay"' "$metadata_json" || die "PACKAGE-METADATA.json must document staging dependency preflight"
  search_fixed_string '"dependencyFailureRollback": true' "$metadata_json" || die "PACKAGE-METADATA.json must document dependency failure rollback"
  search_fixed_string '"windowsEntryPoint": "deploy.bat <package.zip|package.tgz>"' "$metadata_json" || die "PACKAGE-METADATA.json must document the Windows entrypoint"
  search_fixed_string '"windowsFirstHopBootstrap": "release sidecar:' "$metadata_json" || die "PACKAGE-METADATA.json must document the first-hop bootstrap release sidecar"
  search_fixed_string '"windowsFirstHopBootstrapWrapper": "release sidecar:' "$metadata_json" || die "PACKAGE-METADATA.json must document the first-hop bootstrap wrapper release sidecar"
  search_fixed_string '"windowsStagingRootEnv": "METASHEET_ONPREM_STAGING_ROOT"' "$metadata_json" || die "PACKAGE-METADATA.json must document the Windows staging root environment override"
  search_fixed_string '"windowsDefaultStagingRoot": "C:\\ms-tmp"' "$metadata_json" || die "PACKAGE-METADATA.json must document the built-in short Windows staging default"
}

function verify_build_provenance() {
  local root="$1"
  local prov="${root}/BUILD_PROVENANCE.json"

  [[ -f "$prov" ]] || die "BUILD_PROVENANCE.json must be present in the package (build provenance attestation missing)"
  search_fixed_string '"schema": "metasheet-onprem-build-provenance/v1"' "$prov" || die "BUILD_PROVENANCE.json must declare schema metasheet-onprem-build-provenance/v1"
  # gitCommit must be a real 40-hex SHA, never the "unknown" fallback or a short SHA,
  # so a reviewer can independently check ancestry (e.g. merge-base --is-ancestor c4c40934d).
  if ! grep -Eq '"gitCommit": *"[0-9a-f]{40}"' "$prov"; then
    die "BUILD_PROVENANCE.json gitCommit must be a full 40-hex commit (got a missing/short/unknown value); the package cannot prove its source provenance"
  fi
  search_fixed_string '"builtAt"' "$prov" || die "BUILD_PROVENANCE.json must record builtAt"
  verify_web_range_fill_provenance "$root"
}

function verify_web_range_fill_provenance() {
  # multitable-onprem-package-build.sh (assert_packaged_web_range_fill) records the multitable
  # range-fill switch it verified in BUILD_PROVENANCE.json webBuildFlags. Re-read the packaged web
  # dist with the same probe and require the declared value, the recorded value and the dist bytes
  # to agree. Packages built before that record existed carry no webBuildFlags at all; they are
  # reported and skipped (the frozen S6-A package is one of them), so a package whose provenance
  # omits the block is NOT range-fill verified by this check.
  local root="$1"
  local prov="${root}/BUILD_PROVENANCE.json"
  local probe="${VERIFY_SCRIPT_DIR}/multitable-onprem-web-range-fill-probe.mjs"
  local fields declared recorded expected observed

  fields="$(node - "$prov" <<'NODE'
const fs = require('node:fs')
let doc
try {
  doc = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'))
} catch {
  process.exit(3)
}
const flags = doc && doc.webBuildFlags
if (flags === undefined) {
  process.stdout.write('absent')
  process.exit(0)
}
if (!flags || typeof flags !== 'object') process.exit(4)
const declared = flags.VITE_MULTITABLE_RANGE_FILL_ENABLED
const recorded = flags.rangeFillInPackagedDist
process.stdout.write(`${typeof declared === 'string' ? declared : '<not-a-string>'}|${typeof recorded === 'string' ? recorded : '<not-a-string>'}`)
NODE
)" || die "BUILD_PROVENANCE.json webBuildFlags could not be read (invalid JSON or not an object)"

  if [[ "$fields" == "absent" ]]; then
    info "BUILD_PROVENANCE.json has no webBuildFlags (package predates the range-fill record); range-fill provenance check skipped"
    return 0
  fi
  IFS='|' read -r declared recorded <<<"$fields"
  [[ "$declared" == "true" || "$declared" == "false" ]] \
    || die "BUILD_PROVENANCE.json webBuildFlags.VITE_MULTITABLE_RANGE_FILL_ENABLED must be literal true or false"
  expected="off"
  if [[ "$declared" == "true" ]]; then
    expected="on"
  fi
  [[ "$recorded" == "$expected" ]] \
    || die "BUILD_PROVENANCE.json webBuildFlags disagree: VITE_MULTITABLE_RANGE_FILL_ENABLED=${declared} but rangeFillInPackagedDist=${recorded}"
  [[ -f "$probe" ]] || die "range-fill probe missing beside the verifier: scripts/ops/multitable-onprem-web-range-fill-probe.mjs"
  observed="$(node "$probe" "${root}/apps/web/dist")" || die "range-fill probe could not read the packaged web dist"
  [[ "$observed" == "$recorded" ]] \
    || die "packaged web dist has range fill '${observed}' but BUILD_PROVENANCE.json records '${recorded}' (provenance and dist disagree)"
  info "Range fill provenance OK: ${observed}"
}

function verify_integration_fix_markers() {
  # #1912 (K3 WISE M1 Material Save-only) must be present in the packaged adapters AND
  # BUILD_PROVENANCE must agree. Each side is checked independently with a distinct
  # failure message, so a stale adapter (build predates the fix) or a stale/lying
  # provenance file is caught and the disagreeing side is named.
  local root="$1"
  local prov="${root}/BUILD_PROVENANCE.json"
  local doc_templates="${root}/plugins/plugin-integration-core/lib/adapters/k3-wise-document-templates.cjs"
  local webapi_adapter="${root}/plugins/plugin-integration-core/lib/adapters/k3-wise-webapi-adapter.cjs"
  local marker='material-k3wise-customer-profile-v1'
  local adapter_has=0
  local prov_claims=0

  search_fixed_string "$marker" "$doc_templates" && adapter_has=1 || true
  search_fixed_string '"embedded": true' "$prov" && prov_claims=1 || true

  if [[ "$prov_claims" == "1" && "$adapter_has" == "0" ]]; then
    die "BUILD_PROVENANCE claims issue1912 embedded=true but packaged k3-wise-document-templates.cjs is MISSING the '${marker}' marker (stale adapter in the package)"
  fi
  if [[ "$prov_claims" == "0" && "$adapter_has" == "1" ]]; then
    die "Packaged k3-wise-document-templates.cjs contains the '${marker}' marker but BUILD_PROVENANCE reports issue1912 embedded!=true (provenance file is stale or wrong)"
  fi
  if [[ "$adapter_has" == "0" ]]; then
    die "#1912 marker '${marker}' not found in packaged k3-wise-document-templates.cjs (build predates the M1 Material Save-only fix)"
  fi
  # Fail-closed validation half of #1912 (separate adapter file).
  search_fixed_string 'Unknown K3 WISE material profile' "$webapi_adapter" || die "#1912 fail-closed marker ('Unknown K3 WISE material profile') not found in packaged k3-wise-webapi-adapter.cjs"
}

function verify_migration_bridge_contract() {
  local root="$1"
  local provider="${root}/packages/core-backend/dist/src/db/migration-provider.js"
  local legacy_must_change="${root}/packages/core-backend/migrations/056_add_users_must_change_password.sql"
  local timestamp_must_change="${root}/packages/core-backend/dist/src/db/migrations/zzzz20260512100000_add_users_must_change_password.js"
  local onprem_record_create_repair="${root}/packages/core-backend/dist/src/db/migrations/zzzz20260516113000_repair_onprem_multitable_record_create.js"

  search_fixed_string 'MIGRATION_INCLUDE_SUPERSEDED_LEGACY_SQL' "$provider" || die "migration-provider.js must expose the superseded legacy SQL opt-in"
  search_fixed_string '032_create_approval_records' "$provider" || die "migration-provider.js must carry the superseded legacy SQL skip list"
  search_fixed_string '20250926_create_audit_tables' "$provider" || die "migration-provider.js must no-op the superseded audit SQL on upgraded on-prem databases"
  search_fixed_string '037_add_gallery_form_support' "$provider" || die "migration-provider.js must no-op superseded gallery/form SQL on upgraded on-prem DBs"
  search_fixed_string '038_config_and_secrets' "$provider" || die "migration-provider.js must no-op superseded config/secrets SQL on upgraded on-prem DBs"
  search_fixed_string "to_regclass('public.users') IS NOT NULL" "$legacy_must_change" || die "056_add_users_must_change_password.sql must no-op when users table is absent"
  search_fixed_string 'must_change_password' "$timestamp_must_change" || die "timestamp users must_change_password bridge migration must be packaged"
  search_fixed_string 'meta_record_revisions' "$onprem_record_create_repair" || die "on-prem record-create repair migration must create meta_record_revisions"
  search_fixed_string 'plugin_multitable_object_registry' "$onprem_record_create_repair" || die "on-prem record-create repair migration must repair integration staging field validation"
}

function verify_stock_preparation_mvp_contract() {
  local root="$1"
  local migration="${root}/packages/core-backend/migrations/066_create_integration_stock_prep_audit.sql"
  local sealed_runtime_migration="${root}/packages/core-backend/migrations/073_create_sealed_export_stock_prep_runtime_authority.sql"
  local smoke="${root}/scripts/ops/stock-preparation-mvp-postdeploy-smoke.mjs"
  local acceptance="${root}/scripts/ops/stock-preparation-onprem-acceptance.ps1"
  local sealed_acceptance="${root}/scripts/ops/stock-preparation-s6a-onprem-acceptance.ps1"
  local sealed_runbook="${root}/docs/operations/stock-preparation-s6a-sqlserver-onprem-runbook-20260731.md"
  local pm2_sample="${root}/scripts/ops/stock-preparation-pm2-sample.mjs"

  search_fixed_string 'integration_stock_prep_audit' "$migration" || die "migration 066 must create the stock-preparation audit surface"
  search_fixed_string 'integration_sealed_export_stock_prep_bindings' "$sealed_runtime_migration" || die "migration 073 must create the sealed-export stock-preparation binding authority"
  search_fixed_string 'integration_sealed_export_stock_prep_runs' "$sealed_runtime_migration" || die "migration 073 must create the resumable sealed-export stock-preparation run store"
  search_fixed_string 'auditActionsCovered' "$smoke" || die "stock-preparation MVP postdeploy smoke must report audit action coverage"
  search_fixed_string 'selfScanClean' "$smoke" || die "stock-preparation MVP postdeploy smoke must report its values-free self scan"
  search_fixed_string 'S.pass =' "$smoke" || die "stock-preparation MVP postdeploy smoke must emit the final pass flag"
  search_fixed_string 'Get-ArchiveProvenanceGitCommit' "$acceptance" || die "stock-preparation one-click acceptance must bind ExpectedGitSha to in-archive provenance"
  search_fixed_string 'pm2StableOnline' "$acceptance" || die "stock-preparation one-click acceptance must verify stable PM2 online state"
  search_fixed_string 'auditActionsCovered' "$acceptance" || die "stock-preparation one-click acceptance must require complete audit action coverage"
  search_fixed_string 'selfScanClean' "$acceptance" || die "stock-preparation one-click acceptance must require its values-free self scan"
  search_fixed_string 'externalPlmK3ErpWrite' "$acceptance" || die "stock-preparation one-click acceptance must report the external-write invariant"
  search_fixed_string 'stock-preparation-pm2-sample.mjs' "$acceptance" || die "stock-preparation one-click acceptance must use the PM2 safe projection helper"
  search_fixed_string 'stock-preparation/sqlserver-sealed-snapshot/acceptance/v2' "$sealed_acceptance" || die "S6-A acceptance must emit the frozen values-free evidence schema"
  search_fixed_string 'internal/stock-preparation/sqlserver-sealed-snapshot/run' "$sealed_acceptance" || die "S6-A acceptance must call only the controlled runtime route"
  search_fixed_string 'internal_noop' "$sealed_acceptance" || die "S6-A acceptance must prove idempotent replay"
  search_fixed_string '24999' "$sealed_acceptance" || die "S6-A acceptance must require the server-reported line count to remain within the certified cap"
  search_fixed_string 'machineBindingDigest' "$sealed_acceptance" || die "S6-A acceptance must bind evidence to the executing machine"
  search_fixed_string 'operationBindingDigest' "$sealed_acceptance" || die "S6-A acceptance must bind evidence to the controlled operation"
  search_fixed_string 'ExpectedServiceRuntimeSha' "$sealed_acceptance" || die "S6-A acceptance must bind evidence to the service runtime SHA"
  search_fixed_string 'ExpectedPackageSha256' "$sealed_acceptance" || die "S6-A acceptance must bind evidence to the package SHA256"
  search_fixed_string 'BUILD_PROVENANCE.json' "$sealed_acceptance" || die "S6-A acceptance must verify in-package build provenance"
  search_fixed_string 'Get-S6FileSha256' "$sealed_acceptance" || die "S6-A acceptance must hash the original package archive"
  # CLOSED SET OF TWO exact headings, each bound to a known package generation — NOT a loosened
  # match. The frozen S6-A package ships the pre-R12 runbook ('... Before Migration 073'); any
  # package built from main >= R12/#4742 ships the corrected heading ('... Before Migrations
  # 073, 074 And 075' — 074/075 need the same roles). The first main-built verification run
  # (stock-prep-main-package-verify shakedown, run 30972892447) caught the single-string pin
  # failing every main-built package while the frozen lane stayed green — verifier-vs-runbook
  # drift, two record points. A third heading variant is still a hard failure.
  if ! search_fixed_string 'Create PostgreSQL Roles Before Migrations 073, 074 And 075' "$sealed_runbook"; then
    search_fixed_string 'Create PostgreSQL Roles Before Migration 073' "$sealed_runbook" || die "S6-A runbook must require role creation before migration 073 (074/075 wording for main-built packages)"
  fi
  search_fixed_string 'Unconditional Flag-Off Restoration' "$sealed_runbook" || die "S6-A runbook must require flag-off restoration"
  search_fixed_string 'nextTestMachineAction=STOP_AND_WAIT' "$sealed_runbook" || die "S6-A runbook must retain the separate S6-B execution gate"
  search_fixed_string 'metasheet-backend' "$pm2_sample" || die "stock-preparation PM2 safe projection helper must be packaged"
}

# 人工补充行 (stock-prep manual supplementary rows, ADR adr-stock-prep-manual-rows-20261030; #6663 B1, #6664 B2,
# #6671 B3, #6672 B4, #6949/#6950 parent options and dependents). The required file list covers new modules.
# These markers cover files that existed before the feature, using route paths and identifiers. The host markers matter
# because tsc never cleans dist: a dist rebuilt from an older tree can keep a stale manual-rows .js beside an
# older univer-meta.js, which the required list alone would accept. Each search is bound to the one file (or the
# built JS chunks) that carries the code: the same strings also sit in comments, in the gate's own definitions,
# in sibling plugin files and could sit in non-JS files under dist, and none of those prove the feature.
function verify_stock_preparation_manual_rows_contract() {
  local root="$1"
  local plugin_routes="${root}/plugins/plugin-integration-core/lib/http-routes.cjs"
  local host_routes="${root}/packages/core-backend/dist/src/routes/univer-meta.js"
  local web_chunks=("${root}"/apps/web/dist/assets/*.js)

  search_fixed_string "'/api/integration/stock-preparation/projects/:projectNo/target/manual-rows'" "$plugin_routes" || die "plugin http-routes.cjs must register the stock-prep manual-rows switch route (manual rows B4)"
  search_fixed_string "'/sheets/:sheetId/manual-rows'" "$host_routes" || die "core-backend dist/src/routes/univer-meta.js must register the manual-row create route (manual rows B2)"
  search_fixed_string 'resolveGenericCreateRefusal' "$host_routes" || die "core-backend dist/src/routes/univer-meta.js must refuse generic create on stock-prep project sheets (manual rows B3)"
  search_extended_regex "^[[:space:]]*router\.get\('/sheets/:sheetId/manual-rows/parent-options'," "$host_routes" || die "core-backend dist/src/routes/univer-meta.js must register the manual-row parent options route"
  search_extended_regex "^[[:space:]]*router\.get\('/records/:recordId/manual-parent-dependents'," "$host_routes" || die "core-backend dist/src/routes/univer-meta.js must register the manual-row parent dependents route"
  [[ -f "${web_chunks[0]}" ]] || die "web dist has no built JS chunks under apps/web/dist/assets"
  search_fixed_string '/manual-fields' "${web_chunks[@]}" || die "web dist JS chunks must call the manual-row edit route (manual rows B3)"
  search_fixed_string '/target/manual-rows' "${web_chunks[@]}" || die "web dist JS chunks must call the stock-prep manual-rows switch route (manual rows B4)"
  search_fixed_string '/manual-rows/parent-options' "${web_chunks[@]}" || die "web dist JS chunks must call the manual-row parent options route"
  search_fixed_string '/manual-parent-dependents' "${web_chunks[@]}" || die "web dist JS chunks must call the manual-row parent dependents route"

  manual_rows_status="PASS"
}

function verify_sealed_export_package_provenance() {
  local root="$1"

  if ! node - "$root" <<'NODE'
const path = require('node:path')

const root = process.argv[2]
try {
  const verifier = require(path.join(
    root,
    'plugins/plugin-integration-core/lib/sealed-export/' +
      'sealed-export-package-provenance.cjs',
  ))
  const result = verifier.verifySealedExportRuntimePackageProvenance({
    repoRoot: root,
  })
  if (
    result?.verified !== true
    || result?.runtimePackageVerified !== true
    || result?.repositoryEvidenceRequired !== true
    || result?.externalPackagePinRequired !== true
  ) {
    process.exit(1)
  }
} catch {
  process.exit(1)
}
NODE
  then
    die "S6-A sealed-export package provenance pins did not verify"
  fi
}

function verify_generic_integration_workbench_contract() {
  local root="$1"
  local web_dist="${root}/apps/web/dist"
  local install_txt="${root}/INSTALL.txt"
  local easy_start="${root}/docs/deployment/multitable-windows-onprem-easy-start-20260319.md"
  local k3_runbook="${root}/docs/operations/integration-k3wise-internal-trial-runbook.md"
  local sql_executor_handoff="${root}/docs/operations/integration-k3wise-sql-executor-bridge-handoff.md"
  local bridge_codex_handoff="${root}/docs/development/k3wise-bridge-machine-codex-handoff-20260513.md"
  local postdeploy_smoke="${root}/scripts/ops/integration-k3wise-postdeploy-smoke.mjs"
  local delivery_readiness="${root}/scripts/ops/integration-k3wise-delivery-readiness.mjs"
  local issue1542_seed="${root}/scripts/ops/integration-issue1542-seed-workbench-systems.mjs"
  local postdeploy_summary="${root}/scripts/ops/integration-k3wise-postdeploy-summary.mjs"
  local gate_contract_checker="${root}/scripts/ops/integration-k3wise-gate-contract-check.mjs"
  local live_gate_package="${root}/docs/operations/integration-k3wise-live-gate-execution-package.md"
  local operator_handoff="${root}/docs/operations/integration-k3wise-onprem-operator-handoff-checklist.md"
  local webapi_read_manifest="${root}/docs/operations/integration-k3wise-webapi-read-list-customer-sample-manifest.md"
  local relationship_mapping_manifest="${root}/docs/operations/integration-k3wise-relationship-mapping-customer-sample-manifest.md"
  local gate_contract_design="${root}/docs/development/data-factory-issue1526-gate-contract-check-design-20260518.md"
  local gate_contract_verification="${root}/docs/development/data-factory-issue1526-gate-contract-check-verification-20260518.md"
  local gate_template_design="${root}/docs/development/data-factory-issue1526-gate-contract-template-init-design-20260518.md"
  local gate_template_verification="${root}/docs/development/data-factory-issue1526-gate-contract-template-init-verification-20260518.md"
  local material_only_gate_design="${root}/docs/development/integration-k3wise-material-only-gate-checker-design-20260526.md"
  local material_only_gate_verification="${root}/docs/development/integration-k3wise-material-only-gate-checker-verification-20260526.md"
  local process_control_plane="${root}/docs/operations/integration-k3wise-material-only-process-control-plane-20260527.md"
  local bridge_refresh_design="${root}/docs/development/bridge-agent-source-refresh-staging-design-20260522.md"
  local bridge_refresh_verification="${root}/docs/development/bridge-agent-source-refresh-staging-verification-20260522.md"
  local multitable_target_adapter="${root}/plugins/plugin-integration-core/lib/adapters/metasheet-multitable-target-adapter.cjs"
  local multitable_target_fieldid_design="${root}/docs/development/metasheet-multitable-target-fieldid-map-design-20260522.md"
  local multitable_target_fieldid_verification="${root}/docs/development/metasheet-multitable-target-fieldid-map-verification-20260522.md"
  local gate_intake_template="${root}/scripts/ops/fixtures/integration-k3wise/gate-intake-template.json"
  local onsite_evidence_template="${root}/scripts/ops/fixtures/integration-k3wise/evidence-onsite-c4-c9-template.json"

  search_fixed_string '/integrations/workbench' "$web_dist" || die "web dist must include the Data Factory route"
  search_fixed_string '/integrations/k3-wise' "$web_dist" || die "web dist must include the K3 WISE setup route"
  search_fixed_string '数据工厂' "$web_dist" || die "web dist must include Data Factory navigation/page copy"
  search_fixed_string '打开多维表' "$web_dist" || die "web dist must include staging multitable open-link copy"
  search_fixed_string '新建记录入口' "$web_dist" || die "web dist must clarify the staging multitable record-create entry (#651 C1)"
  search_fixed_string '导出清洗结果' "$web_dist" || die "web dist must include cleansed export copy"
  search_fixed_string '发布 API 数据服务暂不开放' "$web_dist" || die "web dist must include data-service placeholder copy"
  search_fixed_string 'dictMap' "$web_dist" || die "web dist must include the workbench dictionary mapping editor"
  search_fixed_string 'Save-only' "$web_dist" || die "web dist must keep Save-only execution copy"
  # issue #1526 P2 (#1595): staging project ID scope UX must ship in the bundle.
  search_fixed_string '规范化为 integration 作用域' "$web_dist" || die "web dist must include the staging project ID one-click normalize action (#1526 P2)"
  search_fixed_string 'normalize-k3-setup-project-id' "$web_dist" || die "web dist must include the K3 setup project ID normalize action (#651 C3)"
  search_fixed_string '否则会触发 plugin-scope 警告' "$web_dist" || die "web dist must include the K3 setup project ID scope hint (#1526 P2)"
  search_fixed_string '/integrations/workbench' "$easy_start" || die "Windows on-prem guide must document the Data Factory route"
  search_fixed_string '/integrations/k3-wise' "$easy_start" || die "Windows on-prem guide must document the K3 WISE setup route"
  search_fixed_string 'SQL Server is an advanced channel' "$k3_runbook" || die "K3 runbook must document SQL Server as an advanced channel"
  search_fixed_string 'SQLSERVER_EXECUTOR_MISSING' "$k3_runbook" || die "K3 runbook must document the SQL executor missing disposition"
  search_fixed_string 'integration-k3wise-sql-executor-bridge-handoff.md' "$k3_runbook" || die "K3 runbook must link the SQL executor bridge handoff"
  search_fixed_string 'createK3WiseSqlServerChannelFactory({ queryExecutor })' "$sql_executor_handoff" || die "SQL executor handoff must document the injection point"
  search_fixed_string 'testConnection' "$sql_executor_handoff" || die "SQL executor handoff must document testConnection"
  search_fixed_string 'select({' "$sql_executor_handoff" || die "SQL executor handoff must document select"
  search_fixed_string 'insertMany({' "$sql_executor_handoff" || die "SQL executor handoff must document insertMany"
  search_fixed_string 'SQLSERVER_EXECUTOR_MISSING' "$sql_executor_handoff" || die "SQL executor handoff must document missing-executor behavior"
  search_fixed_string 'SQL Server executor handoff' "$bridge_codex_handoff" || die "Bridge Codex handoff must document SQL executor handoff"
  search_fixed_string 'queryExecutor.testConnection' "$bridge_codex_handoff" || die "Bridge Codex handoff must document queryExecutor.testConnection"
  search_fixed_string 'queryExecutor.select' "$bridge_codex_handoff" || die "Bridge Codex handoff must document queryExecutor.select"
  search_fixed_string 'queryExecutor.insertMany' "$bridge_codex_handoff" || die "Bridge Codex handoff must document queryExecutor.insertMany"
  search_fixed_string 'data-factory-frontend-route' "$postdeploy_smoke" || die "postdeploy smoke must check the Data Factory frontend route"
  search_fixed_string 'data-factory-adapter-discovery' "$postdeploy_smoke" || die "postdeploy smoke must check Data Factory adapter discovery"
  search_fixed_string 'sqlserver-executor-availability' "$postdeploy_smoke" || die "postdeploy smoke must report SQL executor availability"
  search_fixed_string '--package-verify' "$delivery_readiness" || die "delivery readiness must consume package verify evidence"
  search_fixed_string '--gate-contract-check' "$delivery_readiness" || die "delivery readiness must consume GATE contract checker evidence"
  search_fixed_string 'CUSTOMER_TRIAL_READY' "$delivery_readiness" || die "delivery readiness must still emit customer-trial ready decision"
  search_fixed_string '--issue1542-workbench-smoke' "$postdeploy_smoke" || die "postdeploy smoke must include Data Factory issue #1542 workbench retest flag"
  search_fixed_string '--issue1542-install-staging' "$postdeploy_smoke" || die "postdeploy smoke must include Data Factory issue #1542 install-staging retest flag"
  search_fixed_string '--issue1542-workbench-smoke' "$k3_runbook" || die "K3 runbook must document the Data Factory issue #1542 workbench retest"
  search_fixed_string '--issue1542-install-staging' "$k3_runbook" || die "K3 runbook must document the Data Factory issue #1542 install-staging retest"
  search_fixed_string 'integration-issue1542-seed-workbench-systems.mjs' "$k3_runbook" || die "K3 runbook must document the issue #1542 metadata seed helper"
  search_fixed_string '--bridge-source-refresh-smoke' "$postdeploy_smoke" || die "postdeploy smoke must include the Bridge Agent source refresh flag"
  search_fixed_string '--bridge-refresh-install-staging' "$postdeploy_smoke" || die "postdeploy smoke must include the Bridge Agent staging install flag"
  search_fixed_string 'bridge:legacy-sql-readonly' "$postdeploy_smoke" || die "postdeploy smoke must know the readonly Bridge Agent source adapter"
  search_fixed_string 'bridge-refresh-target-install' "$postdeploy_smoke" || die "postdeploy smoke must emit the Bridge refresh staging target install check"
  search_fixed_string 'bridge-refresh-${sourceObject}-run' "$postdeploy_smoke" || die "postdeploy smoke must emit Bridge refresh object run checks"
  search_fixed_string '--bridge-source-refresh-smoke' "$k3_runbook" || die "K3 runbook must document the Bridge Agent source refresh smoke"
  search_fixed_string '--bridge-refresh-install-staging' "$k3_runbook" || die "K3 runbook must document the Bridge Agent staging install flag"
  search_fixed_string 'bridge-refresh-bom_child-run' "$k3_runbook" || die "K3 runbook must document the Bridge Agent BOM child refresh check"
  search_fixed_string 'plm_raw_items' "$bridge_refresh_design" || die "Bridge source refresh design must document the raw staging target"
  search_fixed_string 'BA-M3' "$bridge_refresh_design" || die "Bridge source refresh design must identify the BA-M3 scope"
  search_fixed_string 'node --test scripts/ops/integration-k3wise-postdeploy-smoke.test.mjs' "$bridge_refresh_verification" || die "Bridge source refresh verification must document the focused postdeploy smoke test"
  search_fixed_string '--bridge-source-refresh-smoke' "$bridge_refresh_verification" || die "Bridge source refresh verification must document the entity-machine flag"
  search_fixed_string 'resolveProvisionedFieldIdMap' "$multitable_target_adapter" || die "MetaSheet multitable target adapter must resolve provisioned physical field IDs"
  search_fixed_string 'mapRecordFieldsForWrite' "$multitable_target_adapter" || die "MetaSheet multitable target adapter must map logical write fields to physical field IDs"
  search_fixed_string 'Unknown fieldId: sourceSystemId' "$multitable_target_fieldid_design" || die "MetaSheet multitable target field-id design must document the BA-M3 failure"
  search_fixed_string 'metasheet-multitable-target-adapter.test.cjs' "$multitable_target_fieldid_verification" || die "MetaSheet multitable target field-id verification must document the adapter regression test"
  search_fixed_string 'metasheet:staging' "$issue1542_seed" || die "issue #1542 seed helper must create the staging source system"
  search_fixed_string 'erp:k3-wise-webapi' "$issue1542_seed" || die "issue #1542 seed helper must create the K3 target system"
  search_fixed_string 'invalidAdapters' "$postdeploy_summary" || die "postdeploy summary must render Data Factory adapter drift details"
  search_fixed_string 'READ_ANSWER_IDS' "$gate_contract_checker" || die "GATE contract checker must validate WebAPI read/list answer IDs"
  search_fixed_string 'RELATIONSHIP_ANSWER_IDS' "$gate_contract_checker" || die "GATE contract checker must validate relationship answer IDs"
  search_fixed_string 'GATE_BLOCKED' "$gate_contract_checker" || die "GATE contract checker must distinguish incomplete customer evidence"
  search_fixed_string 'SECRET_QUERY_PATTERN' "$gate_contract_checker" || die "GATE contract checker must reject secret-looking query parameters"
  search_fixed_string '--init-template' "$gate_contract_checker" || die "GATE contract checker must initialize a fillable packet template"
  search_fixed_string 'k3wise-gate-contract-packet.template.json' "$gate_contract_checker" || die "GATE contract checker must write the canonical packet template file"
  search_fixed_string 'README-CUSTOMER-HANDOFF.zh.md' "$gate_contract_checker" || die "GATE contract checker must write the customer handoff README"
  search_fixed_string 'PASS_MATERIAL_DRY_RUN_READY' "$gate_contract_checker" || die "GATE contract checker must include the Material-only dry-run readiness decision (#1792)"
  search_fixed_string 'material-only' "$gate_contract_checker" || die "GATE contract checker must support the --scope material-only sub-acceptance (#1792)"
  search_fixed_string 'MATERIAL_ONLY_READ_ANSWER_IDS' "$gate_contract_checker" || die "GATE contract checker must define the Material-only read answer-id subset (#1792)"
  search_fixed_string 'k3wise-gate-material-only-packet.template.json' "$gate_contract_checker" || die "GATE contract checker must provide a Material-only packet template"
  search_fixed_string 'material-only' "$material_only_gate_design" || die "Material-only GATE checker design must document the --scope material-only fast lane"
  search_fixed_string '--scope material-only' "$material_only_gate_verification" || die "Material-only GATE checker verification must document the --scope material-only invocation"
  search_fixed_string 'material-only' "$live_gate_package" || die "live GATE package runbook must document the Material-only sub-acceptance lane (#1792)"
  search_fixed_string 'Material-only lane' "$process_control_plane" || die "process control plane must define the Material-only lane"
  search_fixed_string 'Full / customer-trial lane' "$process_control_plane" || die "process control plane must define the Full / customer-trial lane (distinct terminal states)"
  search_fixed_string 'Blocked-reason taxonomy' "$process_control_plane" || die "process control plane must define the blocked-reason taxonomy mapping"
  search_fixed_string 'independently confirms each gate artifact' "$process_control_plane" || die "process control plane must define the Reviewer responsibility"
  search_fixed_string 'does not import workflow-job-contract' "$process_control_plane" || die "process control plane must keep the no-workflow-job-contract / no-runtime boundary"
  search_fixed_string 'materialOnlySafety' "$gate_contract_checker" || die "GATE contract checker must validate the Material-only safety answers (scope/BOM/Save-only/autoSubmit/autoAudit/previewFields)"
  search_fixed_string '--init-template' "$install_txt" || die "INSTALL.txt must document the GATE contract template initializer"
  search_fixed_string 'README-CUSTOMER-HANDOFF.zh.md' "$install_txt" || die "INSTALL.txt must document the generated customer handoff README"
  search_fixed_string '8 redacted' "$install_txt" || die "INSTALL.txt must explain the generated sample skeleton count"
  search_fixed_string 'integration-k3wise-gate-contract-check.mjs' "$webapi_read_manifest" || die "WebAPI read/list manifest must point operators at the packaged GATE checker"
  search_fixed_string '--init-template' "$webapi_read_manifest" || die "WebAPI read/list manifest must document template initialization"
  search_fixed_string 'README-CUSTOMER-HANDOFF.zh.md' "$webapi_read_manifest" || die "WebAPI read/list manifest must mention the generated customer handoff README"
  search_fixed_string 'O1-MAT' "$webapi_read_manifest" || die "WebAPI read/list manifest must document O1-O6 customer answers"
  search_fixed_string 'integration-k3wise-gate-contract-check.mjs' "$relationship_mapping_manifest" || die "relationship mapping manifest must point operators at the packaged GATE checker"
  search_fixed_string '--init-template' "$relationship_mapping_manifest" || die "relationship mapping manifest must document template initialization"
  search_fixed_string 'README-CUSTOMER-HANDOFF.zh.md' "$relationship_mapping_manifest" || die "relationship mapping manifest must mention the generated customer handoff README"
  search_fixed_string 'R1' "$relationship_mapping_manifest" || die "relationship mapping manifest must document R1-R7 customer answers"
  search_fixed_string 'Stage 1 Lock' "$gate_contract_design" || die "GATE contract checker design must document the Stage 1 Lock boundary"
  search_fixed_string 'pnpm verify:integration-k3wise:gate-contract' "$gate_contract_verification" || die "GATE contract checker verification must document the local verification command"
  search_fixed_string '--init-template' "$gate_template_design" || die "GATE template design must document template initialization"
  search_fixed_string 'GATE_BLOCKED' "$gate_template_verification" || die "GATE template verification must prove the generated template cannot pass as-is"
  search_fixed_string 'integration-k3wise-delivery-readiness.mjs' "$live_gate_package" || die "live GATE package must document delivery readiness compiler"
  search_fixed_string 'VERIFY_REPORT_JSON' "$live_gate_package" || die "live GATE package must document package verifier report capture"
  search_fixed_string '--package-verify' "$live_gate_package" || die "live GATE package must document the package verify readiness gate"
  search_fixed_string '--gate-contract-check' "$live_gate_package" || die "live GATE package must document the GATE contract readiness gate"
  search_fixed_string 'gate-intake-template.json' "$live_gate_package" || die "live GATE package must document the customer-facing GATE intake template"
  search_fixed_string '"_sections"' "$gate_intake_template" || die "GATE intake template must carry A.1-A.6 customer-facing sections"
  search_fixed_string '"A.6"' "$gate_intake_template" || die "GATE intake template must document rollback contract section A.6"
  search_fixed_string '<fill-outside-git>' "$gate_intake_template" || die "GATE intake template must keep credential placeholders out of Git"
  search_fixed_string '"autoSubmit": false' "$gate_intake_template" || die "GATE intake template must default autoSubmit=false"
  search_fixed_string '"autoAudit": false' "$gate_intake_template" || die "GATE intake template must default autoAudit=false"
  search_fixed_string 'evidence-onsite-c4-c9-template.json' "$live_gate_package" || die "live GATE package must document the on-site C4-C9 evidence template"
  search_fixed_string 'integration-k3wise-onprem-operator-handoff-checklist.md' "$easy_start" || die "Windows on-prem guide must list the K3 on-prem operator handoff checklist"
  search_fixed_string 'Package Download And Verify' "$operator_handoff" || die "operator handoff checklist must include package verification phase"
  search_fixed_string 'gate-intake-template.json' "$operator_handoff" || die "operator handoff checklist must reference customer GATE intake template"
  search_fixed_string 'evidence-onsite-c4-c9-template.json' "$operator_handoff" || die "operator handoff checklist must reference C4-C9 evidence worksheet"
  search_fixed_string 'Claude Code Boundary' "$operator_handoff" || die "operator handoff checklist must document Claude Code boundary"
  search_fixed_string '"C4"' "$onsite_evidence_template" || die "on-site evidence template must document C4"
  search_fixed_string '"C9"' "$onsite_evidence_template" || die "on-site evidence template must document C9"
  search_fixed_string '"initialDecision": "The checked-in template intentionally compiles to PARTIAL before it is filled."' "$onsite_evidence_template" || die "on-site evidence template must document initial PARTIAL behavior"
  search_fixed_string '"autoSubmit": false' "$onsite_evidence_template" || die "on-site evidence template must default autoSubmit=false"
  search_fixed_string '"autoAudit": false' "$onsite_evidence_template" || die "on-site evidence template must default autoAudit=false"
}

function verify_bridge_agent_tooling_contract() {
  local root="$1"
  local smoke_script="${root}/scripts/ops/bridge-agent-driver-smoke.ps1"
  local smoke_template_json="${root}/scripts/ops/fixtures/bridge-agent-driver-smoke/evidence.template.json"
  local smoke_template_md="${root}/scripts/ops/fixtures/bridge-agent-driver-smoke/evidence.template.md"
  local smoke_runbook="${root}/docs/operations/bridge-agent-driver-smoke-runbook-20260520.md"
  local readonly_script="${root}/scripts/ops/bridge-agent-readonly.ps1"
  local readonly_task_script="${root}/scripts/ops/bridge-agent-readonly-scheduled-task.ps1"
  local readonly_config="${root}/scripts/ops/fixtures/bridge-agent-readonly/config.example.json"
  local readonly_runbook="${root}/docs/operations/bridge-agent-readonly-runbook-20260521.md"
  local install_txt="${root}/INSTALL.txt"

  if LC_ALL=C grep -n '[^ -~]' "$smoke_script" >/dev/null 2>&1; then
    die "Bridge Agent driver smoke must remain ASCII-safe for Windows PowerShell 5.1"
  fi
  search_fixed_string 'SELECT @@VERSION' "$smoke_script" || die "Bridge Agent driver smoke must run SELECT @@VERSION only"
  search_fixed_string "[ValidateSet('SqlClient', 'Odbc', 'OleDb')]" "$smoke_script" || die "Bridge Agent driver smoke must support SqlClient/Odbc/OleDb provider modes"
  search_fixed_string 'OdbcDriverName' "$smoke_script" || die "Bridge Agent driver smoke must allow BA-M0 approved ODBC driver names"
  search_fixed_string 'OleDbProviderName' "$smoke_script" || die "Bridge Agent driver smoke must allow BA-M0 approved OLE DB provider names"
  search_fixed_string 'data[$kStr]=<redacted>' "$smoke_script" || die "Bridge Agent driver smoke must redact sensitive Exception.Data values"
  search_fixed_string '"spec": "ba-m0.5-driver-smoke"' "$smoke_template_json" || die "Bridge Agent driver smoke JSON evidence template must identify the BA-M0.5 smoke spec"
  search_fixed_string '"decision": "<PASS | FAIL>"' "$smoke_template_json" || die "Bridge Agent driver smoke JSON evidence template must document PASS/FAIL decision shape"
  search_fixed_string '"sqlServerVersionRedacted"' "$smoke_template_json" || die "Bridge Agent driver smoke JSON evidence template must document redacted @@VERSION evidence"
  search_fixed_string 'does not start' "$smoke_runbook" || die "Bridge Agent driver smoke runbook must preserve the BA-M1 gate"
  search_fixed_string 'Secret hygiene' "$smoke_runbook" || die "Bridge Agent driver smoke runbook must document evidence hygiene"
  search_fixed_string 'BA-M0.5 Driver Smoke Evidence' "$smoke_template_md" || die "Bridge Agent driver smoke Markdown evidence template must be packaged"

  search_fixed_string 'System.Data.SqlClient.SqlConnection' "$readonly_script" || die "readonly Bridge Agent must use the approved SqlClient provider"
  search_fixed_string 'BA-M1 MVP only supports localhost binding' "$readonly_script" || die "readonly Bridge Agent must reject non-localhost bindings"
  search_fixed_string 'RAW_SQL_REJECTED' "$readonly_script" || die "readonly Bridge Agent must reject raw SQL requests"
  search_fixed_string 'INVALID_FILTERS' "$readonly_script" || die "readonly Bridge Agent must reject invalid structured filters"
  search_fixed_string 'filter field is not allowlisted' "$readonly_script" || die "readonly Bridge Agent filters must be object-field allowlisted"
  search_fixed_string 'filter value must be a primitive equality value' "$readonly_script" || die "readonly Bridge Agent filters must stay primitive equality-only"
  search_fixed_string 'AddWithValue' "$readonly_script" || die "readonly Bridge Agent filters must bind values as SQL parameters"
  search_fixed_string 'filtersApplied' "$readonly_script" || die "readonly Bridge Agent query responses must expose whether structured filters were applied"
  search_fixed_string 'SELECT TOP $Limit' "$readonly_script" || die "readonly Bridge Agent must build bounded SELECT TOP queries"
  search_fixed_string ' WHERE ' "$readonly_script" || die "readonly Bridge Agent must build filtered SELECT queries without accepting raw SQL"
  search_fixed_string 'ConvertTo-QuotedIdentifier' "$readonly_script" || die "readonly Bridge Agent must quote allowlisted SQL identifiers"
  search_fixed_string 'sharedSecretEnvVar' "$readonly_script" || die "readonly Bridge Agent must read its shared secret from a local environment variable"
  search_fixed_string 'ConvertTo-BridgeError' "$readonly_script" || die "readonly Bridge Agent must redact returned errors"

  if LC_ALL=C grep -n '[^ -~]' "$readonly_task_script" >/dev/null 2>&1; then
    die "readonly Bridge Agent scheduled task helper must remain ASCII-safe for Windows PowerShell 5.1"
  fi
  search_fixed_string "ValidateSet('Install', 'Start', 'Stop', 'Status', 'Uninstall')" "$readonly_task_script" || die "readonly Bridge Agent scheduled task helper must expose install/start/stop/status/uninstall actions"
  search_fixed_string 'MetaSheetReadonlyBridgeAgent' "$readonly_task_script" || die "readonly Bridge Agent scheduled task helper must use a stable task name"
  search_fixed_string 'Register-ScheduledTask' "$readonly_task_script" || die "readonly Bridge Agent scheduled task helper must register a Windows Scheduled Task"
  search_fixed_string "New-ScheduledTaskPrincipal -UserId 'SYSTEM' -LogonType ServiceAccount -RunLevel Highest" "$readonly_task_script" || die "readonly Bridge Agent scheduled task helper must run as SYSTEM"
  search_fixed_string '-ExecutionTimeLimit (New-TimeSpan -Seconds 0)' "$readonly_task_script" || die "readonly Bridge Agent scheduled task helper must disable the default 72h task execution limit"
  search_fixed_string 'bridge-agent-readonly.ps1' "$readonly_task_script" || die "readonly Bridge Agent scheduled task helper must launch the readonly agent script"
  search_fixed_string 'Get-ScheduledTaskInfo' "$readonly_task_script" || die "readonly Bridge Agent scheduled task helper must report LastTaskResult"
  search_fixed_string 'System.Net.Sockets.TcpClient' "$readonly_task_script" || die "readonly Bridge Agent scheduled task helper must include a secret-free local listener check"
  search_fixed_string 'Health: unhealthy' "$readonly_task_script" || die "readonly Bridge Agent scheduled task helper must flag unhealthy task/listener status"

  search_fixed_string '"host": "127.0.0.1"' "$readonly_config" || die "readonly Bridge Agent example config must bind to localhost"
  search_fixed_string 'METASHEET_BRIDGE_SQL_USERNAME' "$readonly_config" || die "readonly Bridge Agent config must keep SQL username in an env var"
  search_fixed_string 'METASHEET_BRIDGE_SQL_PASSWORD' "$readonly_config" || die "readonly Bridge Agent config must keep SQL password in an env var"
  search_fixed_string 'METASHEET_BRIDGE_SHARED_SECRET' "$readonly_config" || die "readonly Bridge Agent config must keep the shared secret in an env var"
  search_fixed_string 'v_MetaSheet_MaterialRead' "$readonly_config" || die "readonly Bridge Agent config must prefer material readonly views"
  search_fixed_string 'v_MetaSheet_BomRead' "$readonly_config" || die "readonly Bridge Agent config must prefer BOM readonly views"
  search_fixed_string 'v_MetaSheet_BomChildRead' "$readonly_config" || die "readonly Bridge Agent config must prefer BOM child readonly views"

  search_fixed_string 'ValidateConfigOnly' "$readonly_runbook" || die "readonly Bridge Agent runbook must document config validation"
  search_fixed_string 'http://127.0.0.1:19091/' "$readonly_runbook" || die "readonly Bridge Agent runbook must document localhost endpoint"
  search_fixed_string 'Raw SQL must fail' "$readonly_runbook" || die "readonly Bridge Agent runbook must document negative raw-SQL check"
  search_fixed_string 'netsh http add urlacl' "$readonly_runbook" || die "readonly Bridge Agent runbook must document HttpListener URL ACL setup"
  search_fixed_string 'Persistent Scheduled Task Start' "$readonly_runbook" || die "readonly Bridge Agent runbook must document persistent scheduled task startup"
  search_fixed_string 'bridge-agent-readonly-scheduled-task.ps1' "$readonly_runbook" || die "readonly Bridge Agent runbook must point operators at the scheduled task helper"
  search_fixed_string 'Machine-level environment variables' "$readonly_runbook" || die "readonly Bridge Agent runbook must document SYSTEM environment variable handling"

  search_fixed_string 'bridge-agent-driver-smoke.ps1' "$install_txt" || die "INSTALL.txt must mention the BA-M0.5 Bridge Agent driver smoke"
  search_fixed_string 'bridge-agent-readonly.ps1' "$install_txt" || die "INSTALL.txt must mention the BA-M1 readonly Bridge Agent"
  search_fixed_string 'bridge-agent-readonly-scheduled-task.ps1' "$install_txt" || die "INSTALL.txt must mention the readonly Bridge Agent scheduled task helper"
  search_fixed_string 'bridge-agent-readonly-runbook-20260521.md' "$install_txt" || die "INSTALL.txt must point operators at the readonly Bridge Agent runbook"
}

function write_optional_report() {
  local checksum_status="SKIPPED"
  local link_status="SKIPPED"
  local extract_mode="temporary"
  local extract_root_json="null"
  local report_json_tmp=""
  local report_md_tmp=""

  if [[ "$VERIFY_SHA" == "1" ]]; then
    checksum_status="PASS"
  fi
  if [[ "$VERIFY_NO_GITHUB_LINKS" == "1" ]]; then
    link_status="PASS"
  fi
  if [[ "$cleanup_extract_root" == "0" ]]; then
    extract_mode="preserved"
    extract_root_json="\"${pkg_root}\""
  fi

  if [[ -n "$VERIFY_REPORT_JSON" ]]; then
    mkdir -p "$(dirname "$VERIFY_REPORT_JSON")"
    report_json_tmp="${VERIFY_REPORT_JSON}.tmp.$$"
    printf '%s\n' \
      '{' \
      '  "ok": true,' \
      "  \"packageFile\": \"${PACKAGE_FILE}\"," \
      "  \"packageName\": \"${pkg_name}\"," \
      "  \"archiveType\": \"${archive_type}\"," \
      "  \"packageRootInArchive\": \"${pkg_name}\"," \
      "  \"extractMode\": \"${extract_mode}\"," \
      "  \"extractRoot\": ${extract_root_json}," \
      '  "checks": [' \
      '    {' \
      '      "name": "checksum",' \
      "      \"status\": \"${checksum_status}\"" \
      '    },' \
      '    {' \
      '      "name": "required-content",' \
      '      "status": "PASS",' \
      "      \"requiredCount\": ${#required[@]}" \
      '    },' \
      '    {' \
      '      "name": "deployability-contract",' \
      '      "status": "PASS",' \
      '      "artifactKind": "deployable-onprem-app-package",' \
      '      "deployMode": "fresh-extract-or-existing-root-apply",' \
      '      "directReplaceSafe": false,' \
      '      "nodeModulesBundled": false' \
      '    },' \
      '    {' \
      '      "name": "no-github-links",' \
      "      \"status\": \"${link_status}\"" \
      '    },' \
      '    {' \
      '      "name": "loopback",' \
      "      \"status\": \"${loopback_status}\"" \
      '    },' \
      '    {' \
      '      "name": "stock-prep-manual-rows",' \
      "      \"status\": \"${manual_rows_status}\"" \
      '    }' \
      '  ],' \
      "  \"generatedAt\": \"$(date -u +"%Y-%m-%dT%H:%M:%SZ")\"" \
      '}' \
      > "$report_json_tmp"
    mv "$report_json_tmp" "$VERIFY_REPORT_JSON"
  fi

  if [[ -n "$VERIFY_REPORT_MD" ]]; then
    mkdir -p "$(dirname "$VERIFY_REPORT_MD")"
    report_md_tmp="${VERIFY_REPORT_MD}.tmp.$$"
    {
      echo "# Multitable On-Prem Package Verify"
      echo
      echo "- Overall: **PASS**"
      echo "- Package: \`${PACKAGE_FILE}\`"
      echo "- Package root in archive: \`${pkg_name}\`"
      echo "- Archive type: \`${archive_type}\`"
      echo "- Extract mode: \`${extract_mode}\`"
      if [[ "$cleanup_extract_root" == "0" ]]; then
        echo "- Extract root: \`${pkg_root}\`"
      fi
      echo
      echo "## Checks"
      echo
      echo "- Checksum: \`${checksum_status}\`"
      echo "- Required content: \`PASS\` (${#required[@]} paths)"
      echo "- Deployability contract: \`PASS\` (deployable-onprem-app-package, directReplaceSafe=false, nodeModulesBundled=false)"
      echo "- No GitHub links in delivery docs: \`${link_status}\`"
      if [[ "$loopback_status" == "PASS" ]]; then
        echo "- Loopback frontend config: \`PASS\` (no loopback VITE_API_URL/BASE embedded in apps/web/dist)"
      else
        echo "- Loopback frontend config: \`${loopback_status}\`"
      fi
      echo "- Stock-prep manual rows (人工补充行) runtime markers: \`${manual_rows_status}\`"
    } > "$report_md_tmp"
    mv "$report_md_tmp" "$VERIFY_REPORT_MD"
  fi
}

function verify_no_github_links() {
  local root="$1"
  local patterns='github\.com|githubusercontent\.com|github\.io'
  local targets=()

  [[ -f "${root}/INSTALL.txt" ]] && targets+=("${root}/INSTALL.txt")
  [[ -f "${root}/DEPLOYMENT.txt" ]] && targets+=("${root}/DEPLOYMENT.txt")
  [[ -d "${root}/docs/deployment" ]] && targets+=("${root}/docs/deployment")

  if [[ ${#targets[@]} -eq 0 ]]; then
    return 0
  fi

  if command -v rg >/dev/null 2>&1; then
    if rg -n --ignore-case "$patterns" "${targets[@]}" >/tmp/multitable_onprem_link_hits.txt 2>/dev/null; then
      cat /tmp/multitable_onprem_link_hits.txt >&2 || true
      rm -f /tmp/multitable_onprem_link_hits.txt || true
      die "Found disallowed GitHub links in on-prem package delivery files"
    fi
    rm -f /tmp/multitable_onprem_link_hits.txt || true
  else
    if grep -RInE "$patterns" "${targets[@]}" >/tmp/multitable_onprem_link_hits.txt 2>/dev/null; then
      cat /tmp/multitable_onprem_link_hits.txt >&2 || true
      rm -f /tmp/multitable_onprem_link_hits.txt || true
      die "Found disallowed GitHub links in on-prem package delivery files"
    fi
    rm -f /tmp/multitable_onprem_link_hits.txt || true
  fi
}

# Ported from scripts/ops/attendance-onprem-package-verify.sh's loopback rule (same
# pattern, same target: apps/web/dist). A frontend bundle that embeds a loopback
# VITE_API_URL/BASE (baked in at web-build time, pointing at 127.0.0.1/localhost) would
# be wired to the CI runner's own loopback instead of the operator's configured API host
# once deployed on-prem — the multitable on-prem path never had this check; attendance's
# did. `search_extended_regex` returns non-zero (no match, not "checked and clean") for a
# target directory that does not exist at all — verified: `grep -rIE ... /nonexistent` and
# ripgrep's `rg` both return non-zero on a missing path. In this script's own full run, an
# earlier required-content check already fails closed on a missing apps/web/dist (its
# `apps/web/dist/index.html` entry), so the full pipeline is not exposed today; the explicit
# `[[ -d ... ]] || die` below guards the function itself so calling it standalone (as the
# focused test does, and as any future reordering might) cannot silently report PASS on a
# package missing its frontend bundle. Attendance's script has the identical required-content
# entry for apps/web/dist/index.html ahead of its own loopback check, for the same reason —
# this is not a claim that attendance's script has a live, unguarded exposure.
function verify_no_loopback_frontend_config() {
  local root="$1"
  local web_dist="${root}/apps/web/dist"

  [[ -d "$web_dist" ]] || die "apps/web/dist missing; cannot verify frontend bundle is loopback-free"

  if search_extended_regex 'VITE_API_(URL|BASE):"http://(127\.0\.0\.1|localhost)' "$web_dist"; then
    die "Frontend bundle embeds loopback VITE_API_* config; rebuild package with isolated web env"
  fi

  loopback_status="PASS"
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

function verify_no_bundled_node_modules() {
  local archive_list_file="$1"
  local matches
  matches="$(mktemp)"
  if grep -E '(^|/)node_modules(/|$)' "$archive_list_file" > "$matches"; then
    local sample
    sample="$(head -n 5 "$matches" | tr '\n' '; ')"
    rm -f "$matches"
    die "Package must not contain node_modules entries; deploy refreshes dependencies during apply. First entries: ${sample}"
  fi
  rm -f "$matches"
}

function verify_no_macos_metadata_entries() {
  local archive_list_file="$1"
  local matches
  matches="$(mktemp)"
  if LC_ALL=C grep -E '(^|/)(\._[^/]+|__MACOSX)(/|$)' "$archive_list_file" > "$matches"; then
    local sample
    sample="$(head -n 5 "$matches" | tr '\n' '; ')"
    rm -f "$matches"
    die "Package must not contain macOS AppleDouble/resource-fork metadata entries. First entries: ${sample}"
  fi
  rm -f "$matches"
}

function verify_windows_zip_zipfile_smoke() {
  local archive="$1"
  local smoke_root
  [[ "$archive" == *.zip ]] || return 0
  command -v pwsh >/dev/null 2>&1 || die "pwsh is required to smoke Windows ZipFile extraction behavior for zip packages"
  smoke_root="$(mktemp -d)"
  PACKAGE_ARCHIVE="$(cd "$(dirname "$archive")" && pwd)/$(basename "$archive")" \
  EXTRACT_ROOT="$smoke_root" \
  pwsh -NoProfile -NonInteractive -Command '
    $ErrorActionPreference = "Stop"
    Add-Type -AssemblyName System.IO.Compression.FileSystem
    [System.IO.Compression.ZipFile]::ExtractToDirectory($env:PACKAGE_ARCHIVE, $env:EXTRACT_ROOT)
    $root = Get-Item -LiteralPath $env:EXTRACT_ROOT
    $candidates = @()
    if (
      (Test-Path -LiteralPath (Join-Path $root.FullName "pnpm-lock.yaml")) -and
      (Test-Path -LiteralPath (Join-Path $root.FullName "PACKAGE-METADATA.json")) -and
      (Test-Path -LiteralPath (Join-Path $root.FullName "scripts/ops/multitable-onprem-apply-package.ps1"))
    ) {
      $candidates += $root
    }
    $candidates += @(
      Get-ChildItem -LiteralPath $env:EXTRACT_ROOT -Directory -Recurse -ErrorAction Stop |
        Where-Object {
          (Test-Path -LiteralPath (Join-Path $_.FullName "pnpm-lock.yaml")) -and
          (Test-Path -LiteralPath (Join-Path $_.FullName "PACKAGE-METADATA.json")) -and
          (Test-Path -LiteralPath (Join-Path $_.FullName "scripts/ops/multitable-onprem-apply-package.ps1"))
        }
    )
    if ($candidates.Count -ne 1) {
      throw ("Expected exactly one Windows-expanded package root, got {0}: {1}" -f $candidates.Count, (($candidates | ForEach-Object { $_.FullName }) -join "; "))
    }
  ' || {
    rm -rf "$smoke_root" || true
    die "Windows ZipFile extraction smoke failed for zip package"
  }
  rm -rf "$smoke_root"
}

# When sourced (e.g. by the focused test), define functions only — do not run the
# package verification main flow. Direct execution (BASH_SOURCE[0] == $0) runs normally.
if [[ "${BASH_SOURCE[0]:-}" == "${0:-}" ]]; then

[[ -n "$PACKAGE_FILE" ]] || die "Usage: scripts/ops/multitable-onprem-package-verify.sh <package.tgz|package.zip>"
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
    archive_type="tgz"
    tar -xzf "$PACKAGE_FILE" -C "$EXTRACT_ROOT"
    tar -tzf "$PACKAGE_FILE" > "$list_file"
    ;;
  *.zip)
    archive_type="zip"
    command -v unzip >/dev/null 2>&1 || die "unzip is required to verify zip packages"
    unzip -q "$PACKAGE_FILE" -d "$EXTRACT_ROOT"
    verify_windows_zip_zipfile_smoke "$PACKAGE_FILE"
    if command -v zipinfo >/dev/null 2>&1; then
      zipinfo -1 "$PACKAGE_FILE" > "$list_file"
    else
      find "$EXTRACT_ROOT" -mindepth 1 -print | sed "s#^${EXTRACT_ROOT}/##" > "$list_file"
    fi
    ;;
  *)
    die "Unsupported package extension (expected .tgz/.tar.gz/.zip): ${PACKAGE_FILE}"
    ;;
esac

pkg_name="$(head -n 1 "$list_file" | cut -d/ -f1)"
pkg_root="${EXTRACT_ROOT}/${pkg_name}"
verify_no_macos_metadata_entries "$list_file"
verify_no_bundled_node_modules "$list_file"

required=(
  "DEPLOYMENT.txt"
  "PACKAGE-METADATA.json"
  "BUILD_PROVENANCE.json"
  "apps/web/dist/index.html"
  "apps/web/package.json"
  "packages/core-backend/dist/src/index.js"
  "packages/core-backend/dist/src/data-adapters/MSSQLAdapter.js"
  "packages/core-backend/dist/src/db/migrate.js"
  "packages/core-backend/dist/scripts/bootstrap-yida-initialization-owner.js"
  "packages/core-backend/dist/src/integration/yida-initialization-bootstrap.js"
  "packages/core-backend/dist/src/multitable/stock-preparation-manual-rows.js"
  "packages/core-backend/dist/src/multitable/stock-preparation-manual-rows-gate.js"
  "packages/core-backend/dist/src/multitable/stock-preparation-manual-row-parent-options.js"
  "packages/core-backend/dist/scripts/attendance-timezone-legacy-repair.js"
  "packages/core-backend/dist/src/attendance/attendance-timezone-legacy-repair.js"
  "packages/core-backend/dist/src/db/migration-provider.js"
  "packages/core-backend/dist/src/db/migrations/zzzz20260512100000_add_users_must_change_password.js"
  "packages/core-backend/dist/src/db/migrations/zzzz20260516113000_repair_onprem_multitable_record_create.js"
  "packages/core-backend/package.json"
  "packages/core-backend/src/db/migrations/20250925_create_view_tables.sql"
  "packages/core-backend/src/db/migrations/20250926_create_audit_tables.sql"
  "packages/openapi/dist-sdk/package.json"
  "packages/openapi/dist-sdk/index.js"
  "packages/core-backend/migrations/056_add_users_must_change_password.sql"
  "packages/core-backend/migrations/057_create_integration_core_tables.sql"
  "packages/core-backend/migrations/058_integration_runs_running_unique.sql"
  "packages/core-backend/migrations/059_integration_runs_history_index.sql"
  "packages/core-backend/migrations/066_create_integration_stock_prep_audit.sql"
  "packages/core-backend/migrations/073_create_sealed_export_stock_prep_runtime_authority.sql"
  "bootstrap-admin.bat"
  "deploy.bat"
  "deploy-remote.bat"
  "plugins/plugin-attendance/plugin.json"
  "plugins/plugin-attendance/index.cjs"
  "plugins/plugin-integration-core/plugin.json"
  "plugins/plugin-integration-core/index.cjs"
  "plugins/plugin-integration-core/lib/http-routes.cjs"
  "plugins/plugin-integration-core/lib/yida-connection-probe.cjs"
  "plugins/plugin-integration-core/lib/stock-preparation-manual-rows.cjs"
  "plugins/plugin-integration-core/lib/sealed-export/vectors/s6a-package-provenance-pins.json"
  "plugins/plugin-integration-core/lib/adapters/k3-wise-document-templates.cjs"
  "plugins/plugin-integration-core/lib/adapters/k3-wise-webapi-adapter.cjs"
  "plugins/plugin-integration-core/lib/adapters/k3-wise-sqlserver-channel.cjs"
  "plugins/plugin-integration-core/lib/adapters/k3-wise-sqlserver-executor.cjs"
  "plugins/plugin-integration-core/scripts/smoke-k3-sqlserver-executor.cjs"
  "plugins/plugin-elearning/plugin.json"
  "plugins/plugin-elearning/app.manifest.json"
  "plugins/plugin-elearning/index.cjs"
  "plugins/plugin-elearning/lib/feature-flags.cjs"
  "scripts/ops/integration-k3wise-onprem-preflight.mjs"
  "scripts/ops/integration-yida-l4-preflight.mjs"
  "scripts/ops/data-source-upgrade-precheck.mjs"
  "scripts/ops/ipaas-predeploy-checks.sql"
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
  "scripts/ops/stock-preparation-pull-batch-install.mjs"
  "scripts/ops/stock-preparation-scheduled-pull.mjs"
  "scripts/ops/multitable-permission-lists-postdeploy-smoke.mjs"
  "scripts/ops/bridge-agent-driver-smoke.ps1"
  "scripts/ops/fixtures/bridge-agent-driver-smoke/evidence.template.json"
  "scripts/ops/fixtures/bridge-agent-driver-smoke/evidence.template.md"
  "scripts/ops/bridge-agent-readonly.ps1"
  "scripts/ops/bridge-agent-readonly-scheduled-task.ps1"
  "scripts/ops/fixtures/bridge-agent-readonly/config.example.json"
  "scripts/ops/fixtures/integration-k3wise/gate-intake-template.json"
  "scripts/ops/fixtures/integration-k3wise/evidence-onsite-c4-c9-template.json"
  "scripts/ops/fixtures/integration-k3wise/run-mock-poc-demo.mjs"
  "scripts/ops/multitable-onprem-bootstrap-admin.ps1"
  "scripts/ops/multitable-onprem-apply-package.sh"
  "scripts/ops/multitable-onprem-apply-package.ps1"
  "scripts/ops/multitable-onprem-package-install.sh"
  "scripts/ops/multitable-onprem-package-upgrade.sh"
  "scripts/ops/multitable-onprem-deploy-easy.sh"
  "scripts/ops/multitable-onprem-healthcheck.sh"
  "scripts/ops/multitable-onprem-network-selfcheck.sh"
  "scripts/ops/multitable-onprem-network-selfcheck.ps1"
  "scripts/ops/attendance-onprem-publish-web-dist.sh"
  "scripts/ops/attendance-onprem-publish-web-dist.ps1"
  "scripts/ops/web-dist-retain-assets.mjs"
  "scripts/ops/attendance-wsl-portproxy-refresh.ps1"
  "scripts/ops/attendance-wsl-portproxy-task.ps1"
  "docker/app.env.example"
  "docker/app.env.multitable-onprem.template"
  "ops/nginx/multitable-onprem.conf.example"
  "docs/operations/k3-poc-onprem-preflight-runbook.md"
  "docs/operations/integration-k3wise-onprem-operator-handoff-checklist.md"
  "docs/operations/integration-k3wise-internal-trial-runbook.md"
  "docs/operations/integration-k3wise-live-gate-execution-package.md"
  "docs/operations/integration-k3wise-material-only-process-control-plane-20260527.md"
  "docs/operations/data-source-system-integration-c5-k3-mssql-smoke-runbook-20260615.md"
  "docs/operations/integration-k3wise-webapi-read-list-customer-sample-manifest.md"
  "docs/operations/integration-k3wise-relationship-mapping-customer-sample-manifest.md"
  "docs/operations/bridge-agent-driver-smoke-runbook-20260520.md"
  "docs/operations/bridge-agent-readonly-runbook-20260521.md"
  "docs/operations/stock-preparation-s6a-sqlserver-onprem-runbook-20260731.md"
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
  "docs/deployment/multitable-platform-rc-notes-20260404.md"
  "docs/deployment/multitable-windows-onprem-easy-start-20260319.md"
  "docs/deployment/multitable-onprem-package-layout-20260319.md"
  "docs/deployment/tasks-enablement.md"
)

for rel in "${required[@]}"; do
  [[ -e "${pkg_root}/${rel}" ]] || die "Required package content missing: ${rel}"
done

deploy_run_wrapper="$(find "$pkg_root" -maxdepth 1 -type f -name 'deploy-*.bat' ! -name 'deploy.bat' ! -name 'deploy-remote.bat' | head -n 1)"
[[ -n "$deploy_run_wrapper" ]] || die "Required package content missing: deploy-<run>.bat"
bootstrap_run_wrapper="$(find "$pkg_root" -maxdepth 1 -type f -name 'bootstrap-admin-*.bat' | head -n 1)"
[[ -n "$bootstrap_run_wrapper" ]] || die "Required package content missing: bootstrap-admin-<run>.bat"
verify_windows_entrypoints "$pkg_root"
verify_root_runtime_dependencies "$pkg_root"
verify_no_native_bcrypt_dependency "$pkg_root"
verify_integration_plugin_runtime_dependencies "$pkg_root"
verify_deployable_artifact_contract "$pkg_root"
verify_build_provenance "$pkg_root"
verify_integration_fix_markers "$pkg_root"
verify_migration_bridge_contract "$pkg_root"
verify_stock_preparation_mvp_contract "$pkg_root"
verify_stock_preparation_manual_rows_contract "$pkg_root"
verify_sealed_export_package_provenance "$pkg_root"
verify_generic_integration_workbench_contract "$pkg_root"
verify_bridge_agent_tooling_contract "$pkg_root"
verify_no_loopback_frontend_config "$pkg_root"

if [[ "$VERIFY_NO_GITHUB_LINKS" == "1" ]]; then
  verify_no_github_links "$pkg_root"
fi

write_optional_report

info "Package verify OK"
info "  package: ${PACKAGE_FILE}"
info "  root: ${pkg_root}"
if [[ -n "$VERIFY_REPORT_JSON" ]]; then
  info "  verify_report_json: ${VERIFY_REPORT_JSON}"
fi
if [[ -n "$VERIFY_REPORT_MD" ]]; then
  info "  verify_report_md: ${VERIFY_REPORT_MD}"
fi

fi  # end direct-execution guard
