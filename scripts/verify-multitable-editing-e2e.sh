#!/usr/bin/env bash
# Run only against a disposable local PostgreSQL database and local servers.
set -euo pipefail
umask 077
cd "$(dirname "$0")/.."
browser=${EDITING_BROWSER-chromium}
case "$browser" in
  chromium|firefox|webkit) ;;
  *) echo 'Unsupported editing browser' >&2; exit 2 ;;
esac
export FE_BASE_URL="${FE_BASE_URL:-http://127.0.0.1:18893}"
export API_BASE_URL="${API_BASE_URL:-http://127.0.0.1:18943}"
result=2
out=''
backend_pid=''
web_pid=''
cleanup() {
  trap - EXIT
  for pid in "$backend_pid" "$web_pid"; do
    if [[ -n "$pid" ]]; then kill "$pid" 2>/dev/null || true; fi
  done
  for pid in "$backend_pid" "$web_pid"; do
    if [[ -n "$pid" ]]; then wait "$pid" 2>/dev/null || true; fi
  done
  # Raw traces and logs can contain credentials. Keep only the filtered evidence.
  if [[ -n "$out" ]]; then
    rm -rf -- "$out/results" "$out/attachments"
    rm -f -- "$out"/{results.json,migrate.log,backend.log,web.log,playwright.log}
  fi
  exit "$result"
}
trap cleanup EXIT
trap 'exit 2' INT TERM

# Check every destination before probing a server, minting a token or migrating.
node <<'JS'
const { FE_BASE_URL, API_BASE_URL, DATABASE_URL } = process.env
const local = url => ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)
try {
  if (FE_BASE_URL === API_BASE_URL) throw Error()
  for (const base of [FE_BASE_URL, API_BASE_URL]) {
    const url = new URL(base)
    if (!local(url) || url.protocol !== 'http:' || !url.port || url.origin !== base) throw Error()
  }
  const db = new URL(DATABASE_URL)
  if (!local(db) || !['postgres:', 'postgresql:'].includes(db.protocol)
    || db.pathname !== '/multitable_editing_test' || db.search || db.hash) throw Error()
} catch {
  console.error('Expected loopback HTTP origins with ports and a local multitable_editing_test database')
  process.exit(2)
}
JS

mkdir -p artifacts/multitable-editing
out=$(mktemp -d "$PWD/artifacts/multitable-editing/run.XXXXXX")
mkdir "$out/attachments" "$out/evidence"
printf '*\n' > "$out/.gitignore"
echo "Editing run ${out##*/}"
echo 'Backend not ready' > "$out/evidence/backend.log"
echo 'Web not ready' > "$out/evidence/web.log"
# Both the migrator and the backend must use the database checked above.
export NODE_ENV=development SECRET_PROVIDER=env
JWT_SECRET=$(openssl rand -hex 32)
export JWT_SECRET
export PRODUCT_MODE=platform
export RBAC_TOKEN_TRUST=true RBAC_BYPASS=false RBAC_OPTIONAL=''
export ATTACHMENT_PATH="$out/attachments"
export AUTH_SELF_REGISTRATION_ENABLED=true
export SKIP_PLUGINS=true DISABLE_WORKFLOW=true DISABLE_EVENT_BUS=true
# Never forward developer tokens to a service through a configured proxy.
export NO_PROXY='*' no_proxy='*'
ready() {
  [[ "$(curl -q -s --max-time 2 -o /dev/null -w '%{http_code}' "$1")" == 2?? ]]
}
if [[ "${CI:-}" == true ]] && { ready "$API_BASE_URL/health" || ready "$FE_BASE_URL"; }; then
  echo 'CI must start its own editing stack' >&2
  exit 2
fi
wait_for() {
  for ((i=0; i<90; i++)); do
    kill -0 "$2" 2>/dev/null || break
    if ready "$1"; then return; fi
    sleep 1
  done
  echo "$3 startup failed" >&2
  exit 2
}

if ! ready "$API_BASE_URL/health"; then
  echo 'Migrating test database'
  pnpm --filter @metasheet/core-backend db:migrate > "$out/migrate.log" 2>&1
  (
    cd packages/core-backend
    HOST=$(node -p 'new URL(process.env.API_BASE_URL).hostname.replace(/[\[\]]/g,"")')
    export PORT="${API_BASE_URL##*:}" HOST
    exec node --import tsx src/index.ts
  ) > "$out/backend.log" 2>&1 &
  backend_pid=$!
  wait_for "$API_BASE_URL/health" "$backend_pid" Backend
# One case registers a second user. An empty request creates nothing, and the
# documentation address keeps it out of this machine's own registration limit.
elif curl -q -s --max-time 5 -H 'Content-Type: application/json' -H 'X-Forwarded-For: 192.0.2.1' -d '{}' \
  "$API_BASE_URL/api/auth/register" | grep SELF_REGISTRATION_DISABLED > /dev/null; then
  echo 'The running backend refuses self-registration, which these tests need.' >&2
  echo 'Restart it with AUTH_SELF_REGISTRATION_ENABLED=true, or stop it and this script starts its own.' >&2
  exit 2
fi
echo 'Backend ready' | tee "$out/evidence/backend.log"
if ! ready "$FE_BASE_URL"; then
  (
    cd apps/web
    export VITE_API_URL="$API_BASE_URL"
    if [[ "$browser" != chromium ]]; then
      exec node node_modules/vite/bin/vite.js --host "$(node -p 'new URL(process.env.FE_BASE_URL).hostname.replace(/[\[\]]/g,"")')" \
        --port "${FE_BASE_URL##*:}" --strictPort
    fi
    # Chromium can reload on reconnect during offline tests. Vite 5 keeps its
    # development socket open even with HMR disabled.
    exec node --input-type=module <<'JS'
import { createServer } from 'vite'

const url = new URL(process.env.FE_BASE_URL)
const server = await createServer({
  server: {
    host: url.hostname.replace(/[\[\]]/g, ''),
    port: Number(url.port),
    strictPort: true,
    hmr: false,
    ws: false,
  },
})
await server.listen()
JS
  ) > "$out/web.log" 2>&1 &
  web_pid=$!
  wait_for "$FE_BASE_URL" "$web_pid" Web
fi
echo 'Web ready' | tee "$out/evidence/web.log"
AUTH_TOKEN=$(node <<'JS'
fetch(process.env.API_BASE_URL + '/api/auth/dev-token', {
  redirect: 'error', signal: AbortSignal.timeout(10000),
}).then(async response => {
  const { token } = await response.json()
  if (!response.ok || typeof token !== 'string' || !token.trim()) throw Error()
  process.stdout.write(token)
}).catch(() => { console.error('Development sign-in failed'); process.exit(2) })
JS
)
export AUTH_TOKEN
export PLAYWRIGHT_JSON_OUTPUT_FILE="$out/results.json"
status=0
(
  cd packages/core-backend
  npx --no-install playwright test --config tests/e2e/playwright.editing.config.ts \
    --browser="$browser" --workers=1 --retries=0 --trace=retain-on-failure --reporter=list,json --output="$out/results"
) > "$out/playwright.log" 2>&1 || status=$?
if [[ ! -s "$out/results.json" ]]; then
  echo 'No Playwright report' >&2
  exit 2
fi
node packages/core-backend/tests/e2e/editing-report.mjs "$out" "$status" "$browser" || status=1
if [[ "$status" == 0 ]]; then result=0; else result=1; fi
