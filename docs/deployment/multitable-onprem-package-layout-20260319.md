# Multitable On-Prem Package Layout

Goal: deliver a full-app `multitable/platform` package without requiring `git pull` on the target host.

## Build on the release machine

```bash
cd /Users/huazhou/Downloads/Github/metasheet2-multitable
chmod +x scripts/ops/multitable-onprem-package-build.sh scripts/ops/multitable-onprem-package-verify.sh
PACKAGE_VERSION=2.5.1 \
PACKAGE_TAG=pilot-r2 \
INSTALL_DEPS=1 \
BUILD_WEB=1 \
BUILD_BACKEND=1 \
scripts/ops/multitable-onprem-package-build.sh
```

For a corrective reroll, do not run the build script bare. Its defaults are `INSTALL_DEPS=0`, `BUILD_WEB=0`, and `BUILD_BACKEND=0`, which only repackage whatever `dist/` is already on disk.

Output directory:

- `output/releases/multitable-onprem/*.tgz`
- `output/releases/multitable-onprem/*.zip`
- `output/releases/multitable-onprem/*.sha256`
- `output/releases/multitable-onprem/SHA256SUMS`
- `output/releases/multitable-onprem/*.json`

## GitHub Actions build

Workflow:

```text
.github/workflows/multitable-onprem-package-build.yml
```

The workflow builds:

- one `.tgz`
- one Windows-friendly `.zip`
- checksum files
- metadata json

The workflow already supports GitHub Release publishing through `publish_release=true`.

## Artifact type

The `.zip` and `.tgz` assets are deployable on-prem application packages, not
source-only archives. They intentionally preserve workspace-style runtime
paths, because the app resolves built frontend/backend output, plugins,
migrations, scripts, and deployment templates from those directories:

- `apps/web/dist`
- `packages/core-backend/dist`
- `packages/core-backend/migrations`
- `plugins/`
- `scripts/ops/`
- `docker/`
- `ops/`
- `docs/`

That structure can look like a source tree after extraction, but the release
asset is still the deployable package. It is not a single binary and it does
not bundle `node_modules`.

For upgrades, do not hand-copy selected directories over a running install.
Use the matching PowerShell sidecar to generate and approve a plan first.
R90 Windows applies and restores with all seven YiDa switches disabled.
Use the matching R90 verification kit and its R90-Windows.md instructions.
For the R89 profile only, also used by R91, Windows installs and upgrades enable seven YiDa settings by default.
Use the matching PS1 bootstrap with `-NoYidaPush` to disable them. Keep the
rollback ID for the selected configuration. See [R89 Windows](R89-Windows.zh-CN.md).

To assemble the matching R89 companion, run
`node scripts/ops/r89-windows-yida-build.mjs <verified-application-dir> <new-R89-YiDa-dir>`
in a clean checkout of the application freeze with the R88 v15 history available.
Include that new directory and `docs/deployment/R89-Windows.zh-CN.md` beside the
archive and sidecars. The R88 standalone switch tool belongs only in R88 kits.

For a new site follow the Windows quickstart, keeping the reference extraction
separate from the configuration-only root. For upgrades with the default
configuration and proxy, a plan-aware installed launcher can apply from the
existing deploy root:

```bat
deploy.bat <downloaded-package.zip> <approved-plan.json>
```

The package root includes `DEPLOYMENT.txt` and `PACKAGE-METADATA.json` so field
operators can distinguish deployable packages from source/documentation assets
without consulting GitHub issue history.

For a corrective reroll such as `v2.5.1`, set:

- `package_version=2.5.1`
- `package_tag=<your-reroll-tag>`

## Verify before delivery

```bash
VERIFY_REPORT_JSON=output/releases/multitable-onprem/verify/<PACKAGE_NAME>.tgz.verify.json \
VERIFY_REPORT_MD=output/releases/multitable-onprem/verify/<PACKAGE_NAME>.tgz.verify.md \
scripts/ops/multitable-onprem-package-verify.sh output/releases/multitable-onprem/<PACKAGE_NAME>.tgz

VERIFY_REPORT_JSON=output/releases/multitable-onprem/verify/<PACKAGE_NAME>.zip.verify.json \
VERIFY_REPORT_MD=output/releases/multitable-onprem/verify/<PACKAGE_NAME>.zip.verify.md \
scripts/ops/multitable-onprem-package-verify.sh output/releases/multitable-onprem/<PACKAGE_NAME>.zip
```

Or run the full release gate in one shot:

```bash
pnpm verify:multitable-onprem:release-gate
```

## Minimum package contents

```text
metasheet/
  DEPLOYMENT.txt
  PACKAGE-METADATA.json
  bootstrap-admin.bat
  bootstrap-admin-runXX.bat
  deploy.bat
  deploy-runXX.bat
  deploy-remote.bat
  apps/web/dist/
  packages/core-backend/dist/
  packages/core-backend/migrations/
  plugins/plugin-attendance/
  plugins/plugin-integration-core/
  plugins/plugin-elearning/
  vendor/xlsx-0.20.3.tgz
  scripts/ops/
    multitable-onprem-bootstrap-admin.ps1
    multitable-onprem-apply-package.sh
    multitable-onprem-apply-package.ps1
    multitable-onprem-package-install.sh
    multitable-onprem-package-upgrade.sh
    multitable-onprem-deploy-easy.sh
    multitable-onprem-healthcheck.sh
    multitable-onprem-network-selfcheck.sh
    multitable-onprem-network-selfcheck.ps1
  docker/app.env.multitable-onprem.template
  ops/nginx/multitable-onprem.conf.example
  docs/deployment/multitable-windows-onprem-easy-start-20260319.md
```

## Package mode

This package is:

- not attendance-only
- `PRODUCT_MODE=platform`
- intended for full-app deployment with multitable enabled

Current plugin policy:

- ships `plugin-attendance` alongside the core app
- ships `plugin-integration-core` so K3 WISE setup and `/api/integration/*` routes work in packaged deployments
- ships `plugin-elearning` (learning center / cloud classroom) switched off: its `activate()` returns before registering any route or job unless `ELEARNING_ENABLED` is exactly `true`, and no package default sets that flag; with the flag off, global administrators still see its card in the app catalog
  - once the learning center is on, `ELEARNING_AUDIENCE_SCAN_TIMEOUT_MS` bounds one database statement: the scan that finds the self-study courses a learner may see (`GET /api/elearning/me/courses`). It is a whole number of milliseconds, default `5000`; unset, blank or anything that is not a plain whole number also means `5000`, and `0` turns this timeout off so only the database connection's own statement timeout applies. When the scan runs out of time the request answers `503` with `{"error":"unavailable"}`, nothing is retried, and the backend logs one warning line `elearning_audience_scan_canceled` with the org id and the timeout. The usual cause is planner statistics that are stale right after a bulk import; they refresh with the next automatic or manual `ANALYZE` of the e-learning catalog tables (issue #6175). Raise the value only if a large catalog keeps hitting it; it is clamped to `DB_QUERY_TIMEOUT` (the pool's client-side query timeout, default `30000`) minus 1000 ms, because above that the pg client would give up first, without the 503/log path, and leave the statement running on the server. If the connection's own `DB_STATEMENT_TIMEOUT` is lower than this value, this value raises the server-side bound for that one statement.
- does not restrict the app shell to `/attendance`

## Customer delivery checklist

Before sending a package to a customer or field team, use:

- `/Users/huazhou/Downloads/Github/metasheet2-multitable/docs/deployment/multitable-onprem-customer-delivery-checklist-20260319.md`

## Network / gateway self-check (网络/网关自检, #6868)

Two operator scripts ship under `scripts/ops/` for the on-prem gateway requirements:

- `multitable-onprem-network-selfcheck.ps1` — pure Windows PowerShell 5.1 (also runs on pwsh 7),
  uses `System.Net.Http.HttpClient` so it can read the status code and the raw response bytes even
  for 4xx/5xx;
- `multitable-onprem-network-selfcheck.sh` — pure bash + `curl`.

Neither needs Node, a browser or a login, and both are also copied into the delivery bundle's
`ops/` directory. They read no business data: the only request path they invent is
`/api/__multitable_network_selfcheck__/<random>`, a reserved diagnostic namespace that answers the
server's ordinary JSON 401 (no token) or 404 `NOT_FOUND` (with a token). Give `-BaseUrl` /
`--base-url` (the front door people type in the browser); the optional
`MULTITABLE_SELFCHECK_TOKEN` environment variable is sent with checks 1-5, which lets check 5 reach the
JSON 404, and adds check 7 (`GET /api/auth/me`). The output never contains the address, host, port or token.

Requirements, how to run both scripts, and how to read the result:
`docs/deployment/multitable-windows-onprem-easy-start-20260319.md` sections 9a and 9b.

## Server-side apply helpers

The packaged root now includes a fixed deploy entrypoint for corrective rerolls:

- `bootstrap-admin.bat <admin-email> <admin-password> [admin-name]`
- `bootstrap-admin-runXX.bat <admin-email> <admin-password> [admin-name]`
- `deploy.bat <package.zip|package.tgz> <approved-plan.json>`
- `deploy-runXX.bat <package.zip|package.tgz> <approved-plan.json>`
- `deploy-remote.bat <package.zip|package.tgz> <approved-plan.json>`

For Windows Server, these wrappers delegate to `scripts/ops/multitable-onprem-apply-package.ps1`; the `.sh` helper remains available for Linux/WSL flows. The apply helper:

1. extracts the archive into a short staging directory,
2. activates the package-pinned pnpm version and completes a frozen dependency
   install in staging,
3. snapshots the files and workspace `node_modules` that the live activation
   can replace,
4. overlays the package and activates the already-prefetched dependencies
   offline; an activation failure restores both snapshots before aborting,
5. runs migrations and restarts PM2 only after dependency activation commits,
6. preserves the existing `docker/app.env`.

`node_modules` is intentionally excluded from the archive. The apply helper's
default `InstallDeps=1` uses the exact pnpm version recorded in
`PACKAGE-METADATA.json` and the packaged root `packageManager`. Corrective
rerolls must use `deploy.bat` or the PowerShell apply helper; hand-copying files
or using `--no-frozen-lockfile` bypasses the preflight/rollback contract.
The SheetJS tarball (`xlsx` 0.20.3) ships inside the package at
`vendor/xlsx-0.20.3.tgz` and is checked against the lockfile sha512, so the
staging preflight needs only the npm registry.

On Windows, both dependency phases are logged child processes. The apply helper
logs the resolved `pnpm` path/version, writes staging preflight logs to
`output\logs\dependency-preflight-*` and live activation logs to
`output\logs\dependency-activate-*`, emits heartbeat progress, and fails after
the configured timeout instead of hanging forever. Defaults are
`DependencyRefreshTimeoutSec=1800` and `DependencyRefreshHeartbeatSec=60`.
Each child process uses a generated `.cmd` wrapper through `cmd.exe`,
`--reporter=append-only`, and the deploy-local content-addressable
`.pnpm-store`. The second phase adds `--offline`, so network or registry
availability cannot change after the live overlay begins.

For a fresh Windows-only install, use `bootstrap-admin.bat` after the approved PowerShell apply so the customer can create the first admin account without needing bash or WSL.
