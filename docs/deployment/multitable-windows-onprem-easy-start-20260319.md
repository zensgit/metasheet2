# Multitable Windows On-Prem Easy Start

Goal: deploy the full MetaSheet app with multitable enabled on `Windows Server + Ubuntu VM` or `Windows Server + WSL2`.

This package is not attendance-only. It runs with:

```env
PRODUCT_MODE=platform
```

## 1) Build or download the package

The release `.zip` and `.tgz` assets are deployable on-prem application
packages. They are not source-only archives, even though extracting them shows
workspace-style directories such as `apps/`, `packages/`, `plugins/`,
`scripts/`, `docker/`, `ops/`, and `docs/`. Those paths are part of the runtime
layout and are required by the deploy helpers.

Each package root includes:

- `DEPLOYMENT.txt` — operator-facing explanation of fresh install vs upgrade.
- `PACKAGE-METADATA.json` — machine-readable artifact kind and deploy mode.

### Windows PowerShell 5.1 (native installation or upgrade)

Use Node.js 20, pnpm 9.15.9, PM2 and an accessible PostgreSQL database. Have the
locked packages available in the dependency store or via a registry. Use short
absolute paths. Extract a reference copy in a separate directory for reading.
**Never extract into RootDir.** Keep RootDir outside any source checkout or
other installation. For a new site create an empty installation
directory, create its `docker` folder, and copy only the reference template
`docker/app.env.multitable-onprem.template` to `docker/app.env`. Finish the
configuration (section 4). For an upgrade keep the existing backend online
and use the original configuration. Stop business writes and verify backups.

For a fresh install, check that the selected PM2 home has no existing
`metasheet-backend`. Planning can start the PM2 daemon to inspect its app list.
If verification reports a conflicting app, check the PM2 home and installation
directory before retrying. Leave the other installation running.

R90 Windows applies and restores with all seven YiDa switches disabled.
Follow R90-Windows.md in the matching verification kit before applying.

The R89 profile, also used by R91, enables the seven YiDa switches on every
Windows install and upgrade. Add `-NoYidaPush` to both PS1 commands below to set all seven to
`false`. Planning only reports the choice. Apply backs up the selected file
before changing it and prints the rollback ID. Installation does not send
forms. Approval and sending are separate actions. See [Windows verification
and rollback](R89-Windows.zh-CN.md).

From the release directory set `$boot` and `$zip` to the matching PS1 sidecar
and original ZIP, `$root` to the target, `$envFile` to the selected configuration,
`$port` to its local backend port, and `$plan` to a new file outside the target.
Use absolute paths. Verify the database fingerprint and all migrations before
approving the plan. Run the second command only after approval.

```powershell
powershell.exe -NoProfile -ExecutionPolicy Bypass -File $boot -PackageArchive $zip -RootDir $root -EnvFile $envFile -BackendPort $port -PlanMigrations -MigrationPlan $plan
if ($LASTEXITCODE) { throw 'Planning failed' }
# After approval, same inputs
powershell.exe -NoProfile -ExecutionPolicy Bypass -File $boot -PackageArchive $zip -RootDir $root -EnvFile $envFile -BackendPort $port -MigrationPlan $plan
if ($LASTEXITCODE) { throw 'Installation failed' }
```

Verify both `/health` and `/api/plugins`. The Ubuntu extraction steps below
apply to Linux/WSL only. For an upgrade with the default configuration, default
local reverse proxy and a plan-aware installed launcher, the apply step can
also run from the existing installation directory:

```bat
deploy.bat <downloaded-package.zip> <approved-plan.json>
```

On Windows hosts with deep default `%TEMP%` paths, set a short local staging
root before running the upgrade. The deploy launcher and the staged apply helper
both honor the same variable, so zip extraction and package copy stay under the
short path instead of falling back to the user profile temp directory:

```bat
mkdir C:\ms-tmp 2>NUL
set "METASHEET_ONPREM_STAGING_ROOT=C:\ms-tmp"
deploy.bat <downloaded-package.zip> <approved-plan.json>
```

The setting only changes deploy staging/extraction. It does not change the
installed root, app data paths, database connection, dependency store, or service
configuration.

Local build on the release machine:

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

For a corrective reroll, do not run the build script bare. The defaults only repackage existing `dist/` content and do not force a fresh dependency install or rebuild.

Artifacts:

- `output/releases/multitable-onprem/*.tgz`
- `output/releases/multitable-onprem/*.zip`

Verify before delivery:

```bash
VERIFY_REPORT_JSON=output/releases/multitable-onprem/verify/<PACKAGE_NAME>.tgz.verify.json \
VERIFY_REPORT_MD=output/releases/multitable-onprem/verify/<PACKAGE_NAME>.tgz.verify.md \
scripts/ops/multitable-onprem-package-verify.sh output/releases/multitable-onprem/<PACKAGE_NAME>.tgz

VERIFY_REPORT_JSON=output/releases/multitable-onprem/verify/<PACKAGE_NAME>.zip.verify.json \
VERIFY_REPORT_MD=output/releases/multitable-onprem/verify/<PACKAGE_NAME>.zip.verify.md \
scripts/ops/multitable-onprem-package-verify.sh output/releases/multitable-onprem/<PACKAGE_NAME>.zip
```

## 2) Prepare the Ubuntu side

Install dependencies:

```bash
sudo apt-get update
sudo apt-get install -y curl git build-essential nginx redis-server postgresql postgresql-contrib
curl -fsSL https://deb.nodesource.com/setup_20.x | sudo -E bash -
sudo apt-get install -y nodejs
sudo npm install -g pnpm pm2
```

## 3) Extract the package (Ubuntu only)

```bash
sudo mkdir -p /opt/metasheet
sudo chown -R "$USER":"$USER" /opt/metasheet
tar -xzf metasheet-multitable-onprem-<version>.tgz -C /opt
# Or, for the Windows-friendly archive:
# unzip metasheet-multitable-onprem-<version>.zip -d /opt
mv /opt/metasheet-multitable-onprem-* /opt/metasheet 2>/dev/null || true
cd /opt/metasheet
cp docker/app.env.multitable-onprem.template docker/app.env
```

## 4) Edit app.env

At minimum, replace every `change-me` and keep these settings:

```env
NODE_ENV=production
PRODUCT_MODE=platform
DEPLOYMENT_MODEL=onprem
JWT_SECRET=<strong-random-secret>
POSTGRES_PASSWORD=<strong-db-password>
DATABASE_URL=postgres://metasheet:<strong-db-password>@127.0.0.1:5432/metasheet
ATTACHMENT_PATH=/opt/metasheet/data/attachments
ATTACHMENT_STORAGE_BASE_URL=http://<your-server-host>/files
ENCRYPTION_KEY=<openssl rand -hex 32>
ENCRYPTION_SALT=<openssl rand -hex 32, generated separately>
```

Set `ENCRYPTION_KEY` and `ENCRYPTION_SALT` on the lines the template already has, in place. Never append a second copy of either line: the first occurrence wins (`ecosystem.config.cjs` keeps the first value of each key it reads from `docker/app.env`), so an appended value is ignored and the template's empty line stays in effect — the backend then refuses to encrypt or decrypt stored credentials.

Create runtime directories:

```bash
mkdir -p /opt/metasheet/storage/attendance-import
mkdir -p /opt/metasheet/data/attachments
```

## 5) Create the database

```bash
sudo -u postgres psql <<'SQL'
CREATE USER metasheet WITH PASSWORD '<strong-db-password>';
CREATE DATABASE metasheet OWNER metasheet;
GRANT ALL PRIVILEGES ON DATABASE metasheet TO metasheet;
SQL
```

## 6) Configure Nginx

```bash
cd /opt/metasheet
sudo cp ops/nginx/multitable-onprem.conf.example /etc/nginx/sites-available/metasheet-platform.conf
sudo ln -sf /etc/nginx/sites-available/metasheet-platform.conf /etc/nginx/sites-enabled/metasheet-platform.conf
sudo rm -f /etc/nginx/sites-enabled/default
sudo nginx -t
sudo systemctl restart nginx
```

## 7) Install and start

```bash
cd /opt/metasheet
chmod +x scripts/ops/multitable-onprem-package-install.sh

ENV_FILE=/opt/metasheet/docker/app.env \
API_BASE="http://127.0.0.1/api" \
ADMIN_EMAIL="admin@your-company.local" \
ADMIN_PASSWORD="<StrongPasswordAtLeast12Chars>" \
ADMIN_NAME="Administrator" \
scripts/ops/multitable-onprem-package-install.sh
```

## 8) Healthcheck

```bash
cd /opt/metasheet
SERVICE_MANAGER=auto \
CHECK_NGINX=1 \
scripts/ops/multitable-onprem-healthcheck.sh
```

## 9a) Network / gateway requirements (网络/网关要求)

If a security gateway, WAF, IPS, DLP, proxy or load balancer sits between the client LAN and this
server, it must let the application's traffic through unchanged. A gateway that does not is the
single most common cause of "the app is broken" reports that turn out to be the network path, and
from the browser it looks exactly like an application bug (a delete that does nothing, a save that
never explains itself, an error page instead of a message).

Ask the network owner for all six points below, then prove them with the self-check in 9b.

1. **放行原生 HTTP 方法 `GET/POST/PATCH/PUT/DELETE`.** `DELETE` and `PATCH` are the ones most
   often reset or dropped. The app has a fallback (`POST` + `X-HTTP-Method-Override: DELETE`,
   `packages/core-backend/src/middleware/method-override.ts`) so a block on `DELETE` degrades
   instead of failing outright, but that fallback is a compatibility shim, not a substitute:
   allow the native methods.
2. **`/api/*` 不做内容检测（WAF/IPS/DLP 的 XSS、SQL 注入规则），或加入白名单.** Multitable is a
   data-entry product: legitimate cell values contain `<`, `'` and `--`. The application validates
   and escapes on the server; a content rule that resets these requests blocks real work and
   protects nothing.
3. **不要改写错误页，不要给响应体加填充.** Every 4xx/5xx from the server is JSON carrying an
   `error.code`, and the web client depends on that code to say what happened. Do not replace the
   response with an HTML error page, and do not pad the body with NUL bytes or whitespace. A NUL
   byte anywhere in the body makes the client treat the response as unreadable.
4. **不要截断或限速 `/socket.io` 与大文件上传.** WebSocket upgrades, long-lived connections,
   xlsx imports and attachments must not be buffered, truncated, or throttled below the
   application's own limits.
5. **透传 `X-Request-ID`.** The request header goes in, the response header comes out. It is how a
   user's error screen is matched to a server log line; stripping it costs everyone an hour. The
   server echoes a well-formed incoming id unchanged, and the self-check in 9b relies on that echo
   to tell the server's own answer from a gateway's block page.
6. **出现拦截时怎么查.** Run the self-check (9b) twice: once from a machine in the customer's LAN,
   once on the server itself or through a tunnel that bypasses the gateway. A check that fails only
   on the LAN path is the gateway. Then give the network administrator the failing item numbers,
   the time, and the request id printed in the server log for the same moment.

Do not "fix" this by disabling the whole-site WAF, disabling authentication, or introducing an
encoding workaround in the client: ask for a rule scoped to `/api/*` that matches points 1-5.

### 9b) On-prem network self-check (装机自检)

The package ships two scripts, same checks, no shared runtime:

| Script | Use it on | Needs |
| --- | --- | --- |
| `scripts/ops/multitable-onprem-network-selfcheck.ps1` | Windows Server / Windows terminal | Windows PowerShell 5.1 (built in) or PowerShell 7 |
| `scripts/ops/multitable-onprem-network-selfcheck.sh` | Linux / WSL / Git Bash | `bash` and `curl` |

Neither needs Node, a browser, or a login. Every check is public or side-effect free: it reads no
business record and writes nothing. The only path it invents is
`/api/__multitable_network_selfcheck__/<random>`, a reserved diagnostic namespace that answers the
server's normal JSON 401 (no token) or 404 `NOT_FOUND` (with a token) and is never a real route.

Run it on Windows PowerShell 5.1:

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File `
  .\scripts\ops\multitable-onprem-network-selfcheck.ps1 -BaseUrl http://<your-server-host>
```

Run it on Linux:

```bash
bash scripts/ops/multitable-onprem-network-selfcheck.sh --base-url http://<your-server-host>
```

`-BaseUrl` / `--base-url` is the front door people type in the browser: scheme, host and optional
port only, with no path, query, credentials or fragment.

For full acceptance, put a session token in the environment variable `MULTITABLE_SELFCHECK_TOKEN` for
that one run. The token is never a command-line argument and never printed. It is sent with checks 1-5
and with check 7 (`GET /api/auth/me`), always to the address given in the base URL; the health check
does not carry it:

```powershell
$env:MULTITABLE_SELFCHECK_TOKEN = '<token>'
powershell -NoProfile -ExecutionPolicy Bypass -File `
  .\scripts\ops\multitable-onprem-network-selfcheck.ps1 -BaseUrl http://<your-server-host>
Remove-Item Env:MULTITABLE_SELFCHECK_TOKEN
```

```bash
MULTITABLE_SELFCHECK_TOKEN='<token>' \
  bash scripts/ops/multitable-onprem-network-selfcheck.sh --base-url http://<your-server-host>
```

Without a token checks 1-4 still work. An unauthenticated request that receives the server's own
`401 {"ok":false,"error":{"code":"UNAUTHORIZED",...}}` has already proved the request reached the
server and was not reset, so that is a PASS, not a skip. "The server's own" is proven by
`X-Request-ID`: every request sends a fresh id and only a response that echoes exactly that id
counts as the server. A JSON answer with a different id came from a hop in between (for example a
WAF's JSON block page) and FAILs; a JSON answer with no id cannot be attributed and is a WARN.

Check 5 is the exception. The server's login gate answers `401` for every unknown `/api` path
before routing, so without a token the JSON `404` that a field gateway was seen rewriting is never
produced: an anonymous check 5 is a WARN (`404_not_exercised_without_token`), and the run prints a
`NOTE` above `SUMMARY`. **Full acceptance of 9a item 3 needs one run with
`MULTITABLE_SELFCHECK_TOKEN` set**, where check 5 PASSes only when all of these hold:

- HTTP status `404` (a `NOT_FOUND` body on `200`, or any other status, is a FAIL);
- the response `X-Request-ID` equals the id the script sent (a different id means another hop
  answered: FAIL `answered_by_other_hop_request_id_mismatch`; no id: FAIL `request_id_missing`);
- a JSON `Content-Type`, `error.code` `NOT_FOUND`, and an unpadded body. **Padding rule:** the body
  must be one compact JSON object exactly as the server's `JSON.stringify` sends it — first byte
  `{`, last byte `}` (no BOM, nothing before or after), no NUL, CR, LF or TAB byte anywhere, no space
  outside a JSON string, and under 4096 bytes. Trailing spaces, line breaks, indentation or a space
  between tokens are FAIL `body_not_compact_json`.
- the whole body is the server's error envelope, key for key:
  `{"ok":false,"error":{"code":"NOT_FOUND","message":"..."}}`. A body that only carries a top-level
  `"code"`, has a missing or extra key, or is not valid JSON is FAIL `body_not_error_envelope` — the
  right code somewhere in the body is not enough.
- every byte printable ASCII (FAIL `body_not_ascii` otherwise: broken or re-encoded UTF-8 is caught
  before anything is decoded), and the body is byte-for-byte the server's own 404,
  `{"ok":false,"error":{"code":"NOT_FOUND","message":"API route not found"}}` (FAIL
  `body_not_server_404` for any other message).

With a token, a `401` means the token was rejected: check 5 FAILs
(`404_not_exercised_token_rejected`) instead of warning; rerun with a valid session token.

Redirects are never followed, because following one would test a different address than the one
given. If `GET /api/health` answers a `3xx` (typically `http` redirecting to `https`), check 0
FAILs with `redirect_status_<code>`, checks 1-7 are skipped, and the `HINT redirect` line asks you
to rerun with the address the browser ends up on.

To prove the script and the server agree before blaming the network, run it on the server against
the loopback front door: `-SelfTest` (PowerShell) or `--selftest` (bash), which defaults the base
URL to `http://127.0.0.1` and refuses any non-loopback address (`127.0.0.1`, `localhost` and
`[::1]` are accepted).

#### Reading the result

Each check prints one line, and the run ends with a pasteable `SUMMARY` line and a `SIGNOFF` line:

```text
multitable-onprem-network-selfcheck mode=live auth=token
PASS 0 health status=200 health_json_2xx
FAIL 1 native-delete status=0 no_response_connection_reset
HINT item 1 -> see docs/deployment/multitable-windows-onprem-easy-start-20260319.md section 9a (network / gateway requirements)
PASS 2 post-script-body status=404 post_reached_server_status_404_json
PASS 3 post-sql-body status=404 post_reached_server_status_404_json
PASS 4 patch-transport status=404 patch_reached_server_status_404_json
PASS 5 json-error-envelope status=404 error_envelope_NOT_FOUND_404
PASS 7 business-path-auth-me status=200 authenticated_json_200
WARN 6 request-id-passthrough status=0 x_request_id_missing_on_1_of_7_responses
SUMMARY pass=6 fail=1 warn=1 skip=0 exit=1
SIGNOFF checks1-5=NOT_MET auth=token not_pass=1
```

The `SIGNOFF` line is the delivery sign-off condition in machine-checkable form. It reads
`SIGNOFF checks1-5=PASS auth=token` only when the run had `MULTITABLE_SELFCHECK_TOKEN` set **and**
checks 1, 2, 3, 4 and 5 each printed `PASS`; otherwise it reads
`SIGNOFF checks1-5=NOT_MET auth=<anonymous|token> not_pass=<check ids, or none>`. It does not change
the exit code. **`fail=0` is not a sign-off**: a gateway's JSON block page without `X-Request-ID`
leaves checks 1-3 at WARN, and an anonymous run leaves check 5 at WARN, while `SUMMARY` still says
`fail=0` and the exit code is 0. The delivery checklist
(`docs/deployment/multitable-onprem-customer-delivery-checklist-20260319.md` §7) signs off only on
a token run from the customer LAN **and** a token run on the server / direct path that each end in
`SIGNOFF checks1-5=PASS auth=token` with `fail=0`, and keeps the full output of both runs (every
line, not only `SUMMARY`) as evidence.

Check 6 is printed last because it reads the `X-Request-ID` of every response the run received.
`HINT item N` points at item N of section 9a: item 1 for a `DELETE` or `PATCH` that was reset or
answered by a hop other than the server; 2 for a script / SQL body that was reset or answered with
any block page (HTML or JSON); 3 for a rewritten or padded error page on the `DELETE` / `PATCH`
probes or on check 5; 5 for `X-Request-ID` (including a WARN on checks 1-4 whose JSON answer came
back without one); 6 (compare the LAN run with a run on the server) when health or the business
path fails. `HINT redirect` means check 0 got a redirect (see above).

`status=` is the HTTP status the client observed; `status=0` means no HTTP response arrived at all.
The exit code is `0` when nothing failed, `1` when at least one check failed, and `2` for a usage
error (bad arguments — nothing was checked).

| Item | What it proves |
| --- | --- |
| 0 health | `GET /api/health` reaches nginx, the backend and the database and answers JSON. If this fails, nothing else is meaningful: fix it first. A `3xx` is reported as `redirect_status_<code>` and stops the run. |
| 1 native delete | A native `DELETE /api/method-probe` reaches the server (this endpoint is a side-effect-free echo). |
| 2 script body | A JSON POST whose body contains `<script>alert(1)</script>` reaches the server. |
| 3 SQL body | Same, with `' OR 1=1; DROP TABLE x;--`. |
| 4 patch | A native `PATCH` with a harmless body reaches the server. |
| 5 JSON error envelope | With a token: an unknown `/api` path answers HTTP `404`, echoes the request's own `X-Request-ID`, and carries a compact JSON body (padding rule above) with `error.code` `NOT_FOUND`; anything else FAILs. Without a token only the login gate's `401` is reachable: WARN (still FAIL if that `401` is not clean, compact JSON). |
| 6 request id | Every response echoed the `X-Request-ID` it was sent. WARN if missing or changed: a gateway may strip or replace it, or the server predates it — a WARN never fails the run. |
| 7 business path | Only with a token: `GET /api/auth/me` answers 200 JSON. SKIP means unverified, not passed. |

Checks 1-4 count as "reached the server" only when the response echoes the request's own
`X-Request-ID`; that is what separates the server's JSON `401` / `404` from a gateway's JSON block
page.

- **0 fails** — the machine cannot reach the server at all: check the address, nginx, the backend
  and the local route. The remaining lines then describe one path and are not conclusive.
- **0 fails with `redirect_status_3xx`** — the address given redirects (usually to `https`). Rerun
  with the address the browser ends up on; nothing else was checked.
- **1-4 fail with `answered_by_other_hop_request_id_mismatch`** — a JSON answer arrived, but not
  from the server: a WAF / proxy answered with its own block page. Raise the item in the `HINT`.
- **1-4 say WARN `reached_json_without_request_id`** — JSON arrived without `X-Request-ID`, so the
  run cannot prove who answered. Fix item 5 (or confirm the server is new enough) and rerun.
- **0 passes, 1-4 or 5 fail** — the signature of a gateway interception. Run the same command on the
  server itself (or `-SelfTest`); if that run is all PASS, send the LAN run's failing item numbers,
  its time, and the request id from the server log for that moment to the network administrator.
- **Only 6 says WARN** — worth reporting, not a blocker.
- **5 says WARN `404_not_exercised_without_token`** — expected on an anonymous run; rerun once
  with `MULTITABLE_SELFCHECK_TOKEN` to accept item 3.
- **5 fails with `unexpected_status_<code>`, `body_not_compact_json`, `body_not_error_envelope`,
  `body_not_ascii`, `body_not_server_404` or `answered_by_other_hop_request_id_mismatch`** — the error envelope was rewritten on the way
  (status changed, body padded, re-serialized or replaced, or another hop answered): item 3.
- **5 fails with `404_not_exercised_token_rejected`** — the token was not accepted; rerun with a
  valid session token.

The output never contains the base URL, host, IP, port or token, so the whole output (every check,
`HINT`, `NOTE`, `SUMMARY` and `SIGNOFF` line) can be pasted into a ticket as it is — and for
sign-off it must be, not only the `SUMMARY` line.

## 9) Open the app

- Web: `http://<your-server-host>/`
- Multitable route example: `http://<your-server-host>/multitable`
- Data Factory: `http://<your-server-host>/integrations/workbench`
- K3 WISE quick-start preset: `http://<your-server-host>/integrations/k3-wise`

## 9.1) Data Factory and K3 WISE Setup

The package includes `plugin-integration-core`, which registers the
`/api/integration/*` control-plane routes used by both integration pages.

Use `/integrations/k3-wise` when the field team is setting up the standard K3
WISE Material/BOM path:

1. Fill K3 WISE WebAPI system name, version, environment, Base URL, and
   credential mode.
2. Leave Tenant ID and Workspace ID alone for a single-tenant PoC. Blank Tenant
   ID resolves to `default`; Workspace ID is optional.
3. Keep Base URL at protocol, host, and port only, for example
   `http://k3-server:port`.
4. Keep `/K3API/...` in the advanced endpoint paths. If both Base URL and
   endpoint paths contain `/K3API`, the UI warns because requests may be built
   with duplicate path segments.
5. Enable SQL Server only for implementation users. SQL reads must use
   allowlisted tables or views; SQL writes must target middle tables or
   controlled stored procedures. Do not expose direct K3 core-table writes in
   normal UI operation.
6. Use the Material/BOM preview cards to verify K3 `Data` JSON shape. Preview
   is local calculation only and does not write DB rows or call K3.
7. Save the K3 WebAPI system, test WebAPI, then install staging tables and
   create draft pipelines.

Use `/integrations/workbench` as the default Data Factory surface when the
customer needs configurable CRM / PLM / ERP / SRM / HTTP / SQL data movement
beyond the K3 preset:

1. Select source and target systems as data sources.
2. Load source and target datasets or document templates.
3. Create or open staging multitable sheets for raw data, cleansing, feedback,
   and run logs.
4. Configure cleansing mapping rules using only the whitelisted transforms
   (`trim`, `upper`, `lower`, `toNumber`, `dictMap`).
5. Add dictionary mappings and required/min/max validation rules as needed.
6. Generate payload preview first, then save the pipeline, run dry-run, and only
   then opt into Save-only execution.

Operator evidence for K3:

```bash
pnpm verify:integration-k3wise:onprem-preflight
pnpm verify:integration-k3wise:poc
```

Post-deploy internal-trial signoff uses:

```bash
node scripts/ops/integration-k3wise-postdeploy-smoke.mjs \
  --base-url "http://<your-server-host>" \
  --frontend-base-url "http://<your-frontend-nginx-host>" \
  --token-file "<admin-token-file>" \
  --tenant-id default \
  --require-auth \
  --out-dir artifacts/integration-k3wise/internal-trial/postdeploy-smoke

node scripts/ops/integration-k3wise-postdeploy-summary.mjs \
  --input artifacts/integration-k3wise/internal-trial/postdeploy-smoke/integration-k3wise-postdeploy-smoke.json \
  --require-auth-signoff
```

If the same nginx origin serves both `/api/*` and the SPA routes, omit
`--frontend-base-url`. If `--base-url` points at a backend/API-only surface,
set `--frontend-base-url` to the front door where `/`, `/login`,
`/integrations/workbench`, and `/integrations/k3-wise` return the web app.

Detailed operator runbooks included in the package:

- `docs/operations/k3-poc-onprem-preflight-runbook.md`
- `docs/operations/integration-k3wise-onprem-operator-handoff-checklist.md`
- `docs/operations/integration-k3wise-internal-trial-runbook.md`
- `docs/operations/integration-k3wise-live-gate-execution-package.md`

## 9.2) Tasks (optional)

Tasks are off in this package. To turn them on for a customer (the backend switch, a role with
task access, and task access for each person), follow
[tasks-enablement.md](./tasks-enablement.md) (`docs/deployment/tasks-enablement.md`, included in
the package). Set the switch only after the install or upgrade steps above have finished, then
restart the backend.

## 10) Upgrade later

```bash
cd /opt/metasheet
chmod +x scripts/ops/multitable-onprem-package-upgrade.sh
ENV_FILE=/opt/metasheet/docker/app.env \
API_BASE="http://127.0.0.1/api" \
BASE_URL="http://127.0.0.1" \
scripts/ops/multitable-onprem-package-upgrade.sh
```

## 10.1) One-command server-side package apply

If the field team keeps losing the SSH session during a long upgrade, keep a fixed deploy entrypoint on the server and feed it the next archive:

```bash
cd /opt/metasheet
chmod +x scripts/ops/multitable-onprem-apply-package.sh

ENV_FILE=/opt/metasheet/docker/app.env \
API_BASE="http://127.0.0.1/api" \
BASE_URL="http://127.0.0.1" \
scripts/ops/multitable-onprem-apply-package.sh /opt/releases/metasheet-multitable-onprem-<version>.zip
```

The packaged root now also includes Windows-native wrappers:

- `deploy.bat <package.zip|package.tgz> <approved-plan.json>`: synchronous apply + upgrade
- `deploy-runXX.bat <package.zip|package.tgz> <approved-plan.json>`: same helper with the packaged run label baked in
- `deploy-remote.bat <package.zip|package.tgz> <approved-plan.json>`: scheduled-task-friendly remote wrapper that writes `output/logs/deploy-remote.log`; release `584dbc88a` and later run synchronously and propagate `apply exit=N` (older packages used a detached background wrapper)
- `bootstrap-admin.bat <admin-email> <admin-password> [admin-name]`: create or repair the initial admin user on a pure Windows host
- `bootstrap-admin-runXX.bat <admin-email> <admin-password> [admin-name]`: same helper with the packaged run label baked in

These wrappers now call `scripts/ops/multitable-onprem-deploy-launcher.ps1`,
which extracts the supplied package, finds the apply helper inside that staged
package, and then invokes the fresh helper against the installed root. A plain
Windows Server 2022 host does not need bash or WSL just to apply a corrective
package reroll.

The PowerShell helper extracts the incoming archive into a short staging root. By default on Windows it uses `C:\ms-tmp` when `METASHEET_ONPREM_STAGING_ROOT` is unset; set that environment variable only if you need a different short local directory. Zip packages are extracted through `.NET ZipFile` instead of `Expand-Archive`, so the default deploy path avoids the prior `Expand-Archive` cleanup/path failure class as well as deep `%TEMP%` / `MAX_PATH` failures.

If the already-installed `deploy.bat` / launcher is too old to reach the new
package's launcher (for example it still stages under `%TEMP%` or still uses
`Expand-Archive` before the new package can take over), use the release sidecar
bootstrap assets instead of the installed launcher:

```powershell
powershell -NoProfile -ExecutionPolicy Bypass `
  -File .\metasheet-multitable-onprem-v<version>-<tag>-deploy-bootstrap.ps1 `
  -RootDir C:\path\to\installed\metasheet `
  -PackageArchive $zip -EnvFile $envFile -BackendPort $port -MigrationPlan $plan
```

The sidecar is generated next to the release `.zip` / `.tgz` files and reuses
the current launcher code immediately, so the first hop also defaults to
`C:\ms-tmp` and `.NET ZipFile`.

The package intentionally does **not** bundle `node_modules`. `deploy.bat`
defaults to `InstallDeps=1`, activates the exact pnpm version recorded in the
package, and completes a frozen install in staging before it changes the live
root. It then overlays the package and performs an offline dependency
activation inside a rollback transaction. If activation fails, the previous
package files and workspace `node_modules` are restored before migrations or
restart. Do not hand-copy corrective packages and do not use
`--no-frozen-lockfile`.

The Windows apply helper runs that dependency refresh with diagnostics rather
than as an unbounded silent command:

- install entrypoint: generated `.cmd` wrappers launched through
  `cmd.exe /d /s /c`, using the package-pinned pnpm version;
- staging phase: full frozen install before any live overlay;
- local cache: deploy-root `.pnpm-store`, populated by staging preflight;
- live phase: offline activation using that preflight-populated store;
- rollback: overwritten files and workspace `node_modules` are restored if the
  live dependency phase fails;
- pnpm reporter: `--reporter=append-only`, so scheduled-task logs can grow
  incrementally instead of waiting for an interactive renderer;
- default timeout: 1800 seconds;
- default heartbeat: 60 seconds;
- stdout/stderr logs: `output\logs\dependency-preflight-*` and
  `output\logs\dependency-activate-*`;
- tunables for exceptional hosts:
  `-DependencyRefreshTimeoutSec <seconds>` and
  `-DependencyRefreshHeartbeatSec <seconds>`.

If a scheduled deployment appears stuck at dependency refresh, inspect
`output\logs\deploy-remote.log` plus the matching preflight/activation logs
before rerunning. A timeout is a deploy failure, not a valid SQL/K3 runtime
test.

The packaged Windows admin bootstrap helper also avoids `node -e` and writes a short-lived `.cjs` file into the package-local `.tmp/node-bootstrap` directory before invoking Node. This sidesteps the Node v24 + Windows PowerShell type-stripping issue and keeps bundled dependencies such as `bcryptjs` resolvable from the packaged app root.

After the approved PowerShell apply completes on a fresh Windows-only install, create the first admin with:

```bat
bootstrap-admin.bat admin@your-company.local <StrongPasswordAtLeast12Chars> Administrator
```

If PostgreSQL is installed on Windows but `psql.exe` is not on `PATH`, the PowerShell helper now auto-probes common install roots such as `C:\Program Files\PostgreSQL\<version>\bin`. You can also override it explicitly:

```bat
set PSQL_PATH=C:\Program Files\PostgreSQL\17\bin\psql.exe
bootstrap-admin.bat admin@your-company.local <StrongPasswordAtLeast12Chars> Administrator
```

## 10.2) Scheduled-task remote apply (release 584dbc88a and later)

Verified on the on-prem bridge against release `584dbc88a` (the merge that
fixed the scheduled-task exit-code / log marker quirk for issue #1526). This
subsection documents the **scheduled-task** path specifically — the synchronous
`deploy.bat` and `deploy-runXX.bat` flows already worked and are unchanged here.

### Two upgrade-time gotchas to plan for

1. **Pre-584dbc88a installs cannot self-fix on the first scheduled run.**
   `deploy-remote.bat` and the launcher in older installs are the
   fire-and-forget version: they return `exit /b 0` immediately without
   waiting for `apply`, so the scheduled task's `LastTaskResult` never
   reflects what `apply` actually did. The new `deploy-remote.bat` (the one
   that captures `APPLY_EXIT` and writes `apply exit=N`) only takes effect
   **after** it is on disk in the installed root. On the upgrade run from a
   pre-584dbc88a state, the **old** `deploy-remote.bat` is what executes; the
   new wrappers only land as part of that run's copy step. Plan one of:

   - run a single synchronous `deploy.bat <new-package.zip> <approved-plan.json>` from the
     installed root first (the new wrappers land, the next scheduled-task
     invocation then uses them), or
   - if that installed first hop is itself too old to stage the new package,
     run the release sidecar `*-deploy-bootstrap.ps1` / `.bat` next to the
     downloaded package archive. The sidecar bypasses the installed launcher
     and stages through the current launcher logic immediately.

   Either path leaves a `>=584dbc88a` `deploy-remote.bat` on disk before the
   first scheduled-task run that is expected to report a real
   `LastTaskResult`. Path 1 assumes the pre-state's `apply.ps1` actually
   reaches its "Copy extracted package into root" step; if the install
   predates #1696 (env loading) or #1684 (dependency-refresh wrapper),
   `apply` may die before that step and path 2 (manual copy) is the safer
   option from the start.

2. **Scheduled Task running as `SYSTEM` needs the Administrator profile env.**
   `apply` calls `pnpm.cmd` (dependency refresh wrapper) and `pm2` (process
   manager). Both look up Node, pnpm, the pnpm store, and a writable home
   directory through environment variables that the LocalSystem account does
   not inherit. Without these, `pnpm` or PM2 fails — usually visibly in
   `deploy-remote.log` as `'pnpm' is not recognized` or as PM2 unable to
   write to its store. Configure the task with **explicit** environment
   variables before saving it:

   - `PATH` extended with the Administrator's Node install root (e.g.
     `C:\Program Files\nodejs`) and pnpm install root (e.g.
     `%LOCALAPPDATA%\pnpm` from the Administrator profile);
   - `HOME`, `HOMEPATH`, `USERPROFILE` pointing at the Administrator
     profile directory (e.g. `C:\Users\Administrator`);
   - `APPDATA` pointing at that profile's `AppData\Roaming`.

   If the operator policy forbids running the task as SYSTEM, schedule it as
   the Administrator account instead with `Run whether user is logged on or
   not` enabled — the same env then comes through naturally.

### Success acceptance (what to look for after a scheduled run)

A "real" successful scheduled-task apply has **all** of the following:

- the task's `LastTaskResult` is `0` (visible in Task Scheduler → History,
  or `Get-ScheduledTaskInfo -TaskName <task> | Select LastTaskResult`);
- `output/logs/deploy-remote.log` ends with these three parseable markers,
  in this order (inner-most to outer-most), each carrying the same exit
  code:

  ```text
  [multitable-onprem-deploy-launcher] apply exit=0
  [multitable-onprem-deploy] apply exit=0
  [multitable-onprem-deploy-remote] apply exit=0
  ```

- the apply log above the markers passes through the full progression:
  - dependency refresh (`[dependency-refresh-wrapper] pnpm install exit=0`),
  - migrations (`Run database migrations ...` completes),
  - PM2 restart and `pm2 save`,
  - `Package deploy complete`,
  - `Healthcheck OK`.

A failed apply leaves a non-zero in **all three** `apply exit=N` markers and
in `LastTaskResult`; the matching layer in the log shows where the failure
actually originated.

If `LastTaskResult` is `0` but any of the three markers is missing or shows a
different code, the wrapper chain is mixed (an older `deploy-remote.bat`
short-circuited before the new layers ran). Re-check gotcha #1 above. The
missing marker tells you which installed file is stale:

| Missing marker | Stale installed file to refresh from the new package |
| --- | --- |
| `[multitable-onprem-deploy-launcher] apply exit=...` | `scripts\ops\multitable-onprem-deploy-launcher.ps1` |
| `[multitable-onprem-deploy] apply exit=...` | `deploy.bat` |
| `[multitable-onprem-deploy-remote] apply exit=...` | `deploy-remote.bat` |

### Out of scope (deliberate)

This runbook section is about the Windows scheduled-task / `deploy-remote.bat`
plumbing only. It does **not** change:

- `plugins/plugin-integration-core` runtime,
- DB migration behavior,
- API runtime or frontend runtime,
- K3 Save / Submit / Audit semantics,
- SQL Server / TLS failure summarization (a separate #1526 actionable).

Customer GATE state is unchanged — this section is operational hygiene around
an already-shipped fix.

## 11) Delivery checklist

Before handing this package to a customer or field team, also review:

- `/Users/huazhou/Downloads/Github/metasheet2-multitable/docs/deployment/multitable-onprem-customer-delivery-checklist-20260319.md`
