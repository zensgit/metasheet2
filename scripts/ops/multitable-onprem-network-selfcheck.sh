#!/usr/bin/env bash
# On-prem network / security-gateway self-check (issue #6868).
#
# Run this from the machine the customer's people actually use (the client LAN, so the request
# crosses the customer's gateway), and again on the server itself or over a tunnel that bypasses
# the gateway. Compare the two result sets: a check that FAILs only on the LAN path is the
# gateway, not the application.
#
# Why this exists: a customer security gateway between the LAN and the server was observed to
# (a) reset a native DELETE, (b) reset any request whose body contains script-like or SQL-like
# text, and (c) rewrite 4xx/5xx JSON into NUL-padded text/html. Every check below is either
# public or side-effect free, so nothing is read or written in customer data.
#
# PASS RULE (deliberate, see the review on #6868): an unauthenticated request that receives the
# server's own 401 JSON has already proved "reached the server, was not reset" and PASSES checks
# 1-4. "The server's own" is proven by X-Request-ID: every request sends a fresh id and the server
# echoes exactly that value. A JSON answer carrying a different id came from another hop (a WAF
# JSON block page) and FAILs; a JSON answer with no id cannot be attributed and is a WARN.
#
# MULTITABLE_SELFCHECK_TOKEN is optional. It adds the authenticated business-path check 7, and it
# is what lets check 5 reach the server's JSON 404: without a token the global JWT gate answers 401
# before routing, so check 5 is then a WARN (404_not_exercised_without_token). Full acceptance of
# section 9a item 3 needs a run with the token.
#
# CHECK 5 PASS RULE: HTTP 404, a JSON content type, a response X-Request-ID equal to the id sent,
# error.code NOT_FOUND, and a body that is exactly what the server's JSON.stringify sends (see
# body_is_compact_json_object). Anything else is a FAIL, with one exception: an anonymous run that
# gets the login gate's clean 401 UNAUTHORIZED is a WARN. With a token, a 401 is a FAIL.
#
# SIGNOFF: the last line of every run is one of
#   SIGNOFF checks1-5=PASS auth=token
#   SIGNOFF checks1-5=NOT_MET auth=<anonymous|token> not_pass=<ids|none>
# It is PASS only when the run had a token and checks 1, 2, 3, 4 and 5 each printed PASS. fail=0
# alone is not a sign-off: a JSON block page without X-Request-ID leaves checks 1-3 at WARN with
# fail=0. The SIGNOFF line does not change the exit code.
#
# Redirects are never followed. A 3xx on check 0 stops the run (checks 1-7 SKIP) with a HINT to
# rerun with the address the browser ends up on: following it would test a different address.
#
# Windows PowerShell 5.1 counterpart: multitable-onprem-network-selfcheck.ps1. No Node needed.
#
# Usage:
#   bash multitable-onprem-network-selfcheck.sh --base-url <url>
#   bash multitable-onprem-network-selfcheck.sh --selftest [--base-url <loopback url>]
#
#   MULTITABLE_SELFCHECK_TOKEN=<token> bash ... --base-url <url>   # optional, checks 5 + 7
#
# --selftest defaults the base URL to the loopback front door of an on-prem install
# (http://127.0.0.1, the same base scripts/ops/multitable-onprem-healthcheck.sh uses) and
# refuses any non-loopback base URL (127.0.0.1, localhost, [::1]): the point is to prove the
# script and the server agree without leaving the machine.
#
# Output: one line per check
#   PASS|FAIL|SKIP|WARN <id> <name> status=<code> <reason>
# followed at the end by the SUMMARY line and the SIGNOFF line (above),
# where status=0 means "no HTTP response arrived". A FAIL (and a WARN on checks 1-5) is followed
# by a HINT line naming the numbered item in the "网络/网关要求" (network / gateway requirements)
# section of
# docs/deployment/multitable-windows-onprem-easy-start-20260319.md.
#
# Base URL, host, IP, port and token are never printed. Reasons are a fixed ASCII vocabulary.
#
# Exit code: 0 = no FAIL, 1 = at least one FAIL, 2 = usage error.
# Check 0 (health) without any response does NOT stop the run: the remaining checks then tell
# an operator whether anything at all gets through, and the output says the run is unreliable.
#
# Requires: bash 4+, curl.

set -uo pipefail

# NOT `set -e`: a failed probe is data, not a reason to abort, and curl is always inspected
# through its exit code rather than through an errexit trap.
# NOT `set -x`, ever: the trace would print the base URL and the Authorization header.

TOKEN_ENV_NAME='MULTITABLE_SELFCHECK_TOKEN'
DEFAULT_SELFTEST_BASE_URL='http://127.0.0.1'
RESERVED_PATH_PREFIX='/api/__multitable_network_selfcheck__'
REQUEST_TIMEOUT_SECS=10
CONNECT_TIMEOUT_SECS=5
# A genuine JSON error envelope is ~100 bytes. Anything at or above this is padding, not a body.
MAX_ERROR_BODY_BYTES=4096
DOC_ANCHOR='docs/deployment/multitable-windows-onprem-easy-start-20260319.md section 9a "网络/网关要求 (network / gateway requirements)"'

BASE_URL=''
SELFTEST=0
TOKEN=''
AUTH_CONFIG_FILE=''
RESERVED_PATH=''
RUN_ID=''
TMP_DIR=''
PASS_COUNT=0
FAIL_COUNT=0
WARN_COUNT=0
SKIP_COUNT=0
SUMMARY_PRINTED=0
HEALTH_HAD_RESPONSE=0
HEALTH_REDIRECTED=0
CHECK5_NOT_EXERCISED=0
# Verdict per check id (index = id), read by the SIGNOFF line.
CHECK_VERDICTS=()

# Request-id census: every request this run sent, and the X-Request-ID each response carried.
SENT_IDS=()
RESP_IDS=()

# Per-request results, set by probe().
PROBE_STATUS=0
PROBE_RESULT='no_response'
PROBE_REQ_ID=''
PROBE_RESP_ID=''
PROBE_BODY_FILE=''
PROBE_HEADER_FILE=''

usage() {
  cat <<'EOF'
Usage: multitable-onprem-network-selfcheck.sh --base-url <url>
       multitable-onprem-network-selfcheck.sh --selftest [--base-url <loopback url>]

  --base-url <url>  Application front door to check: the address people type in the browser,
                    scheme + host + optional port only (no path, query, credentials or
                    fragment). Required unless --selftest is given.
  --selftest        Run against the loopback front door of this machine instead
                    (default http://127.0.0.1). Use it on the server to prove the script and
                    the server agree, then run again from the client LAN and compare.
  -h, --help        Show this text.

Optional: MULTITABLE_SELFCHECK_TOKEN=<token> in the environment enables check 7 (one
authenticated business-path GET) and lets check 5 reach the JSON 404 (without it check 5 is a
WARN). The token is never printed.

The last line is SIGNOFF checks1-5=PASS|NOT_MET: PASS needs a token and checks 1-5 each PASS.

Exit code: 0 = no FAIL, 1 = at least one FAIL, 2 = usage error.
EOF
}

die_usage() {
  # A usage error is not a run: no SUMMARY line, because nothing was checked.
  SUMMARY_PRINTED=1
  printf 'ERROR %s\n' "$1" >&2
  usage >&2
  exit 2
}

parse_args() {
  while (($# > 0)); do
    case "$1" in
      --base-url)
        (($# >= 2)) || die_usage '--base-url needs a value'
        BASE_URL="$2"
        shift 2
        ;;
      --base-url=*)
        BASE_URL="${1#--base-url=}"
        shift
        ;;
      --selftest)
        SELFTEST=1
        shift
        ;;
      -h|--help)
        usage
        exit 0
        ;;
      *)
        die_usage 'unrecognized argument'
        ;;
    esac
  done
}

# Strip whitespace and trailing slashes, and drop a trailing /api so callers can paste the API
# base they use elsewhere (http://host/api) without ending up on /api/api/health.
normalize_base_url() {
  local url="$1"
  url="${url#"${url%%[![:space:]]*}"}"
  url="${url%"${url##*[![:space:]]}"}"
  while [[ "$url" == */ ]]; do url="${url%/}"; done
  if [[ "$url" == */api ]]; then url="${url%/api}"; fi
  BASE_URL="$url"
}

# Returns a short reason token when the base URL is unusable, nothing when it is fine.
base_url_issue() {
  local url="$1" rest hostport host
  case "$url" in
    http://?*|https://?*) ;;
    *) printf 'scheme'; return 0 ;;
  esac
  case "$url" in
    *[?#]*) printf 'path_not_allowed'; return 0 ;;
  esac
  rest="${url#*://}"
  [[ -n "$rest" ]] || { printf 'host_missing'; return 0; }
  # One trailing path segment is tolerated only because normalize_base_url already stripped a
  # trailing /api; anything else means the caller pasted something that is not a front door.
  case "$rest" in
    */*) printf 'path_not_allowed'; return 0 ;;
    *@*) printf 'credentials_not_allowed'; return 0 ;;
  esac
  hostport="${rest}"
  host="$(host_of_authority "$hostport")"
  case "$host" in
    ''|'[]') printf 'host_missing'; return 0 ;;
  esac
}

# Host part of host[:port]. A bracketed IPv6 literal ([::1]:8080) keeps its brackets and is cut at
# its closing bracket, not at its first colon. An unclosed bracket yields an empty host.
host_of_authority() {
  local hostport="$1"
  if [[ "$hostport" == '['* ]]; then
    if [[ "$hostport" == *']'* ]]; then
      printf '%s]' "${hostport%%]*}"
    fi
    return 0
  fi
  printf '%s' "${hostport%%:*}"
}

is_loopback_base_url() {
  local url="$1" rest hostport host
  rest="${url#*://}"
  hostport="${rest%%/*}"
  host="$(host_of_authority "$hostport")"
  case "$host" in
    127.0.0.1|localhost|'[::1]'|'::1') return 0 ;;
    *) return 1 ;;
  esac
}

random_hex() {
  local hex
  hex="$(od -An -tx1 -N16 /dev/urandom 2>/dev/null | tr -d ' \n')"
  if [[ -z "$hex" ]]; then
    hex="$(printf '%s%s' "$(date +%s)" "$$")"
  fi
  printf '%s' "$hex"
}

new_request_id() {
  printf 'selfcheck-%s-%s' "$RUN_ID" "$(random_hex)"
}

# Map a curl exit code onto a fixed-ASCII reason. The raw curl message is never printed: it
# carries the address, and text a gateway injected is not something to echo back.
curl_exit_reason() {
  case "$1" in
    5) printf 'no_response_proxy_unresolved' ;;
    6) printf 'no_response_host_unresolved' ;;
    7) printf 'no_response_connect_refused' ;;
    28) printf 'no_response_timeout' ;;
    35) printf 'no_response_tls_failed' ;;
    52) printf 'no_response_empty_reply' ;;
    55) printf 'no_response_send_failed' ;;
    56) printf 'no_response_receive_failed' ;;
    *) printf 'no_response' ;;
  esac
}

# NUL byte anywhere in the file. `tr -d '\0'` removes every 0x00 (GNU tr and the one Git Bash
# ships both expand it), so a shorter output means at least one NUL was present.
has_nul_byte() {
  local total stripped
  total="$(wc -c < "$1" 2>/dev/null | tr -d '[:space:]')"
  stripped="$(tr -d '\0' < "$1" 2>/dev/null | wc -c | tr -d '[:space:]')"
  [[ -n "$total" && -n "$stripped" && "$total" != "$stripped" ]]
}

# The body's first non-whitespace byte, as lowercase hex (empty when the body is all whitespace).
first_significant_hex() {
  od -An -tx1 -v "$1" 2>/dev/null \
    | tr ' ' '\n' \
    | grep -v -E '^(|09|0a|0d|20)$' \
    | head -n 1
}

body_starts_with_nul() {
  [[ "$(od -An -tx1 -N1 -v "$1" 2>/dev/null | tr -d ' \n')" == '00' ]]
}

# True when the body opens a JSON object/array, allowing a UTF-8 BOM and leading whitespace.
body_is_json_shape() {
  local hex
  hex="$(od -An -tx1 -v "$1" 2>/dev/null | tr -d ' \n')"
  hex="${hex#efbbbf}"
  case "$hex" in
    7b*|5b*) return 0 ;;
  esac
  return 1
}

# PADDING RULE for check 5, applied identically by the PowerShell script: the body must be one
# compact JSON object, the shape JSON.stringify produces:
#   - first byte '{' and last byte '}' (no BOM, nothing before or after the object);
#   - no CR, LF or TAB byte anywhere (JSON.stringify escapes those inside strings);
#   - no space byte outside a JSON string (a space inside a string value is content).
# NUL bytes and bodies of MAX_ERROR_BODY_BYTES or more are rejected before this runs.
body_is_compact_json_object() {
  local file="$1" total stripped first last
  total="$(wc -c < "$file" 2>/dev/null | tr -d '[:space:]')"
  stripped="$(tr -d '\r\n\t' < "$file" 2>/dev/null | wc -c | tr -d '[:space:]')"
  [[ -n "$total" && "$total" == "$stripped" ]] || return 1
  first="$(od -An -tx1 -N1 -v "$file" 2>/dev/null | tr -d ' \n')"
  last="$(tail -c 1 "$file" 2>/dev/null | od -An -tx1 -v 2>/dev/null | tr -d ' \n')"
  [[ "$first" == '7b' && "$last" == '7d' ]] || return 1
  LC_ALL=C awk '
    BEGIN { in_string = 0; escaped = 0; bad = 0 }
    {
      n = length($0)
      for (i = 1; i <= n; i++) {
        c = substr($0, i, 1)
        if (in_string) {
          if (escaped) escaped = 0
          else if (c == "\\") escaped = 1
          else if (c == "\"") in_string = 0
        } else if (c == "\"") {
          in_string = 1
        } else if (c == " ") {
          bad = 1
          exit
        }
      }
    }
    END { exit (bad || in_string) ? 1 : 0 }' "$file" 2>/dev/null
}

header_value() {
  local name_lc
  name_lc="$(printf '%s' "$1" | tr 'A-Z' 'a-z')"
  tr -d '\r' < "$2" 2>/dev/null | awk -v name="$name_lc" '
    BEGIN { FS = ":" }
    {
      key = tolower($1)
      if (key != name) next
      sub(/^[^:]*:[[:space:]]*/, "")
      print
      exit
    }'
}

content_type_is_json() {
  local value
  value="$(header_value 'content-type' "$1")"
  value="$(printf '%s' "$value" | tr 'A-Z' 'a-z')"
  [[ "$value" == *json* ]]
}

# Check 5 validates the WHOLE body against the server's error envelope, exactly as the backend
# writes it (JSON.stringify of { ok: false, error: { code, message } }, keys in that order):
#   {"ok":false,"error":{"code":"<UPPER_SNAKE>","message":"<JSON string>"}}
# A top-level-only "code", extra or missing keys, or JSON that does not parse do not match, so a
# rewritten body cannot pass by carrying the right code somewhere in it. The message is a JSON
# string: any character except a quote, a backslash or a control character, or a JSON escape.
ENVELOPE_RE='^\{"ok":false,"error":\{"code":"([A-Z][A-Z0-9_]{0,63})","message":"([^"\\[:cntrl:]]|\\["\\/bfnrt]|\\u[0-9a-fA-F]{4})*"\}\}$'

# The exact bytes the server sends for an unmatched /api route
# (packages/core-backend/src/middleware/request-id.ts writeApiNotFound). Check 5 PASSes only on
# these bytes, so no decoding, re-encoding or lookalike body can stand in for them.
SERVER_404_BODY='{"ok":false,"error":{"code":"NOT_FOUND","message":"API route not found"}}'

# Every byte printable ASCII (0x20-0x7E). The server's error envelopes are ASCII; a byte outside
# that range (broken or re-encoded UTF-8, a substituted character) was added on the way.
body_is_printable_ascii() {
  [[ -s "$1" ]] || return 1
  ! LC_ALL=C grep -q '[^ -~]' "$1" 2>/dev/null
}

# Byte-for-byte equality with SERVER_404_BODY, in bash itself: `cmp` (diffutils) is missing on minimal
# RHEL-family installs, where it turned a healthy server into a FAIL that blamed the gateway. The C
# locale compares bytes, the trailing x keeps final newlines, and the size catches NUL bytes, which a
# bash string cannot hold.
body_is_server_404() {
  local LC_ALL=C body size
  size="$(wc -c < "$1" 2>/dev/null | tr -d '[:space:]')"
  [[ "$size" == "${#SERVER_404_BODY}" ]] || return 1
  body="$(cat "$1" 2>/dev/null; printf x)"
  [[ "$body" == "${SERVER_404_BODY}x" ]]
}

# Prints the envelope's error.code when the whole body is the server's error envelope; else nothing.
envelope_code_of() {
  local LC_ALL=C body
  body="$(cat "$1" 2>/dev/null; printf x)"
  body="${body%x}"
  if [[ "$body" =~ $ENVELOPE_RE ]]; then
    printf '%s' "${BASH_REMATCH[1]}"
  fi
}

# One HTTP request. Sets the PROBE_* variables and never prints anything.
#   probe <METHOD> <path> <body-or-empty> <send-authorization 0|1>
probe() {
  local method="$1" path="$2" body="$3" with_auth="$4"
  local body_file header_file status rc
  body_file="${TMP_DIR}/body.$$.$RANDOM"
  header_file="${TMP_DIR}/header.$$.$RANDOM"
  : > "$body_file"
  : > "$header_file"

  PROBE_REQ_ID="$(new_request_id)"
  PROBE_RESP_ID=''
  PROBE_BODY_FILE="$body_file"
  PROBE_HEADER_FILE="$header_file"

  local -a args=(
    -q -sS -X "$method"
    --max-time "$REQUEST_TIMEOUT_SECS"
    --connect-timeout "$CONNECT_TIMEOUT_SECS"
    -D "$header_file"
    -o "$body_file"
    -H "X-Request-ID: ${PROBE_REQ_ID}"
    -H 'Accept: application/json'
    -A 'multitable-onprem-network-selfcheck'
  )
  # The bearer header goes through a 0600 curl config file, never argv: a command line is
  # readable by every local user (ps, /proc/<pid>/cmdline) for as long as the request runs.
  if [[ "$with_auth" == '1' && -n "$AUTH_CONFIG_FILE" ]]; then
    args+=(--config "$AUTH_CONFIG_FILE")
  fi
  if [[ "$method" != 'GET' ]]; then
    args+=(-H 'Content-Type: application/json' --data-binary "$body")
  fi

  status="$(curl "${args[@]}" "${BASE_URL}${path}" -w '%{http_code}' 2>/dev/null)"
  rc=$?

  SENT_IDS+=("$PROBE_REQ_ID")

  if ((rc != 0)); then
    PROBE_STATUS=0
    PROBE_RESULT="$(curl_exit_reason "$rc")"
    RESP_IDS+=('')
    return 0
  fi
  PROBE_STATUS="${status:-0}"
  if [[ ! "$PROBE_STATUS" =~ ^[0-9]+$ ]] || ((PROBE_STATUS == 0)); then
    PROBE_STATUS=0
    PROBE_RESULT='no_response_unparseable_status'
    RESP_IDS+=('')
    return 0
  fi
  PROBE_RESULT='response'
  PROBE_RESP_ID="$(header_value 'x-request-id' "$header_file")"
  RESP_IDS+=("$PROBE_RESP_ID")
  return 0
}

record() {
  local id="$1" name="$2" verdict="$3" status="$4" reason="$5"
  printf '%s %s %s status=%s %s\n' "$verdict" "$id" "$name" "$status" "$reason"
  CHECK_VERDICTS[$id]="$verdict"
  case "$verdict" in
    PASS) PASS_COUNT=$((PASS_COUNT + 1)) ;;
    FAIL) FAIL_COUNT=$((FAIL_COUNT + 1)) ;;
    WARN) WARN_COUNT=$((WARN_COUNT + 1)) ;;
    SKIP) SKIP_COUNT=$((SKIP_COUNT + 1)) ;;
  esac
}

hint() {
  local item="$1"
  printf 'HINT item %s -> see %s\n' "$item" "$DOC_ANCHOR"
}

# Which section 9a item a FAIL on checks 1-4 points at.
#   - Checks 2/3 (script / SQL text in the body, probed_item 2): whatever came back instead of the
#     server's own answer (a reset, an HTML block page, a JSON block page) is content inspection,
#     item 2. The server never answers these probes with HTML.
#   - Checks 1/4 (native DELETE / PATCH, probed_item 1): a response that arrived but was rewritten
#     (NUL bytes, HTML, padding) is the error-page rule, item 3; a reset, or another hop answering
#     instead of the server, is the method rule, item 1.
hint_for() {
  local probed_item="$1" reason="$2"
  if [[ "$probed_item" == '2' ]]; then
    hint 2
    return 0
  fi
  case "$reason" in
    body_*|content_type_*) hint 3 ;;
    *) hint "$probed_item" ;;
  esac
}

body_ok_true() {
  grep -qE '"ok"[[:space:]]*:[[:space:]]*(true|1)' "$1"
}

# Shared verdict for checks 1-4, the "did the request reach the server" probes. A JSON body alone
# does not prove the server answered: a WAF or proxy can answer with its own JSON block page. Every
# probe sends a fresh X-Request-ID and the server echoes exactly that value back, so:
#   response id == sent id            -> the server answered               (server_json_ok)
#   response id present but different -> another hop answered              (FAIL)
#   response id absent                -> JSON, but nothing proves who did  (WARN)
transport_verdict() {
  local body_file="$1" status="$2" result="$3" sent_id="$4" resp_id="$5"
  [[ "$result" == 'response' ]] || { printf 'no_response'; return 0; }
  has_nul_byte "$body_file" && { printf 'body_contains_nul'; return 0; }
  body_is_json_shape "$body_file" || { printf 'body_not_json'; return 0; }
  if [[ -n "$resp_id" && "$resp_id" != "$sent_id" ]]; then
    printf 'answered_by_other_hop_request_id_mismatch'
    return 0
  fi
  case "$status" in
    200|201|204|400|401|403|404|405) ;;
    *) printf 'unexpected_status_json_envelope'; return 0 ;;
  esac
  if [[ -z "$resp_id" ]]; then
    printf 'reached_json_without_request_id'
    return 0
  fi
  printf 'server_json_ok'
}

# WARN for checks 1-4: a JSON answer without X-Request-ID cannot be told apart from a gateway's
# JSON block page, so it is reported, not passed. Item 5 is X-Request-ID passthrough.
warn_without_request_id() {
  local id="$1" name="$2" status="$3"
  record "$id" "$name" 'WARN' "$status" 'reached_json_without_request_id'
  printf 'HINT item 5 -> see %s (no X-Request-ID came back, so this run cannot prove the server answered rather than a gateway; this is a WARN)\n' "$DOC_ANCHOR"
}

check_0_health() {
  probe GET /api/health '' 0
  local verdict='FAIL' reason='no_response'
  if [[ "$PROBE_RESULT" == 'response' ]]; then
    HEALTH_HAD_RESPONSE=1
    if ((PROBE_STATUS >= 300 && PROBE_STATUS < 400)); then
      # Redirects are deliberately NOT followed: following one would make every later check test
      # a different address than the one given. Stop and ask for the final address instead.
      HEALTH_REDIRECTED=1
      reason="redirect_status_${PROBE_STATUS}"
    elif ((PROBE_STATUS >= 200 && PROBE_STATUS < 300)); then
      if has_nul_byte "$PROBE_BODY_FILE"; then
        reason='body_contains_nul'
      elif ! body_is_json_shape "$PROBE_BODY_FILE"; then
        reason='body_not_json'
      elif ! body_ok_true "$PROBE_BODY_FILE"; then
        reason='body_missing_ok_true'
      else
        verdict='PASS'
        reason='health_json_2xx'
      fi
    else
      reason="unexpected_status_${PROBE_STATUS}"
    fi
  else
    reason="$PROBE_RESULT"
  fi
  record 0 'health' "$verdict" "$PROBE_STATUS" "$reason"
  if ((HEALTH_REDIRECTED == 1)); then
    printf 'HINT redirect -> the base URL answered with a redirect, which this script does not follow. Rerun with the address the browser ends up on (often the https one, or another port). Checks 1-7 are skipped for this run.\n'
  elif [[ "$verdict" == 'FAIL' ]]; then
    hint 6
  fi
  if [[ "$HEALTH_HAD_RESPONSE" != '1' ]]; then
    printf 'NOTE check 0 received no response at all: the lines below describe one path to one address and are unreliable on their own. Run the same command on the server itself and compare.\n'
  fi
}

check_1_native_delete() {
  probe DELETE /api/method-probe '' 1
  local verdict='FAIL' reason
  reason="$(transport_verdict "$PROBE_BODY_FILE" "$PROBE_STATUS" "$PROBE_RESULT" "$PROBE_REQ_ID" "$PROBE_RESP_ID")"
  if [[ "$reason" == 'reached_json_without_request_id' ]]; then
    warn_without_request_id 1 'native-delete' "$PROBE_STATUS"
    return 0
  fi
  if [[ "$reason" == 'server_json_ok' ]]; then
    if ((PROBE_STATUS == 200)); then
      if grep -qE '"method"[[:space:]]*:[[:space:]]*"DELETE"' "$PROBE_BODY_FILE"; then
        verdict='PASS'; reason='delete_reached_server'
      else
        reason='delete_response_missing_method'
      fi
    else
      verdict='PASS'
      reason="delete_reached_server_status_${PROBE_STATUS}_json"
    fi
  fi
  record 1 'native-delete' "$verdict" "$PROBE_STATUS" "$reason"
  if [[ "$verdict" == 'FAIL' ]]; then
    hint_for 1 "$reason"
  fi
}

# hint_item: 2 for the body content rules (script / SQL text), 1 for the method rule (PATCH).
check_2_3_4_transport() {
  local id="$1" name="$2" method="$3" path="$4" body="$5" hint_item="$6"
  probe "$method" "$path" "$body" 1
  local verdict='FAIL' reason
  reason="$(transport_verdict "$PROBE_BODY_FILE" "$PROBE_STATUS" "$PROBE_RESULT" "$PROBE_REQ_ID" "$PROBE_RESP_ID")"
  if [[ "$reason" == 'reached_json_without_request_id' ]]; then
    warn_without_request_id "$id" "$name" "$PROBE_STATUS"
    return 0
  fi
  if [[ "$reason" == 'server_json_ok' ]]; then
    verdict='PASS'
    reason="$(printf '%s' "$method" | tr 'A-Z' 'a-z')_reached_server_status_${PROBE_STATUS}_json"
  fi
  record "$id" "$name" "$verdict" "$PROBE_STATUS" "$reason"
  if [[ "$verdict" == 'FAIL' ]]; then
    hint_for "$hint_item" "$reason"
  fi
}

check_5_error_envelope() {
  probe GET "$RESERVED_PATH" '' 1
  local verdict='FAIL' reason='no_response'
  if [[ "$PROBE_RESULT" == 'response' ]]; then
    local size code
    size="$(wc -c < "$PROBE_BODY_FILE" 2>/dev/null | tr -d '[:space:]')"
    code=''
    if ! content_type_is_json "$PROBE_HEADER_FILE"; then
      reason='content_type_not_json'
    elif body_starts_with_nul "$PROBE_BODY_FILE"; then
      reason='body_starts_with_nul'
    elif has_nul_byte "$PROBE_BODY_FILE"; then
      reason='body_contains_nul'
    elif [[ -n "$size" ]] && ((size >= MAX_ERROR_BODY_BYTES)); then
      reason="body_padded_${size}_bytes"
    elif ! body_is_json_shape "$PROBE_BODY_FILE"; then
      reason='body_not_json'
    elif ! body_is_compact_json_object "$PROBE_BODY_FILE"; then
      # Trailing / leading whitespace, a BOM, line breaks or spaces between tokens: the server's
      # own body is a single JSON.stringify line, so any of these was added on the way.
      reason='body_not_compact_json'
    elif ! body_is_printable_ascii "$PROBE_BODY_FILE"; then
      # Broken or re-encoded UTF-8, or any other non-ASCII byte: the server writes ASCII here.
      reason='body_not_ascii'
    elif code="$(envelope_code_of "$PROBE_BODY_FILE")"; [[ -z "$code" ]]; then
      # Compact, but not the server's error envelope (a top-level-only code, a missing or extra
      # key, JSON that does not parse): something other than the server wrote or edited it.
      reason='body_not_error_envelope'
    else
      if [[ -z "$TOKEN" && "$PROBE_STATUS" == '401' && "$code" == 'UNAUTHORIZED' ]]; then
        # The global JWT gate answers 401 before routing, so without a token the JSON 404 this
        # check exists for (the response a field gateway rewrote) is never produced. The 401
        # arriving as clean JSON is worth something, but item 3 is not proven: WARN.
        verdict='WARN'
        CHECK5_NOT_EXERCISED=1
        reason='404_not_exercised_without_token'
      elif [[ -n "$PROBE_RESP_ID" && "$PROBE_RESP_ID" != "$PROBE_REQ_ID" ]]; then
        reason='answered_by_other_hop_request_id_mismatch'
      elif [[ -z "$PROBE_RESP_ID" ]]; then
        reason='request_id_missing'
      elif [[ "$PROBE_STATUS" == '401' && "$code" == 'UNAUTHORIZED' ]]; then
        reason='404_not_exercised_token_rejected'
      elif [[ "$PROBE_STATUS" != '404' ]]; then
        reason="unexpected_status_${PROBE_STATUS}"
      elif [[ "$code" == 'NOT_FOUND' ]] && ! body_is_server_404 "$PROBE_BODY_FILE"; then
        # The right shape and code, but not the bytes the server sends: something rewrote it.
        reason='body_not_server_404'
      elif [[ "$code" == 'NOT_FOUND' ]]; then
        verdict='PASS'
        reason="error_envelope_${code}_${PROBE_STATUS}"
      elif [[ -z "$code" ]]; then
        reason='error_code_missing'
      else
        reason="error_code_${code}"
      fi
    fi
  else
    reason="$PROBE_RESULT"
  fi
  record 5 'json-error-envelope' "$verdict" "$PROBE_STATUS" "$reason"
  if [[ "$verdict" == 'FAIL' ]]; then
    case "$reason" in
      answered_by_other_hop_request_id_mismatch)
        printf 'HINT item 3 -> see %s (the JSON came back with a different X-Request-ID: another hop answered instead of the server)\n' "$DOC_ANCHOR"
        ;;
      request_id_missing)
        printf 'HINT item 3 -> see %s (the JSON came back without X-Request-ID, so nothing proves the server answered; see item 5 too)\n' "$DOC_ANCHOR"
        ;;
      404_not_exercised_token_rejected)
        printf 'HINT item 3 -> see %s (the server rejected %s, so the JSON 404 was not reached: rerun with a valid session token)\n' "$DOC_ANCHOR" "$TOKEN_ENV_NAME"
        ;;
      *) hint 3 ;;
    esac
  elif [[ "$verdict" == 'WARN' ]]; then
    printf 'HINT item 3 -> see %s (the 401 came back as clean JSON, but the JSON 404 path is only reached with an accepted token: full acceptance of item 3 needs a run with %s set)\n' "$DOC_ANCHOR" "$TOKEN_ENV_NAME"
  fi
}

# Check 6 reads the X-Request-ID every response above carried. Missing is a WARN, never a FAIL:
# a gateway may strip it and a server older than the X-Request-ID change does not send one.
check_6_request_id() {
  local i total=0 present=0 missing_count=0 rewritten=0 sent resp
  local -a ids=()
  for i in "${!SENT_IDS[@]}"; do
    total=$((total + 1))
    resp="${RESP_IDS[$i]:-}"
    sent="${SENT_IDS[$i]}"
    if [[ -z "$resp" ]]; then
      missing_count=$((missing_count + 1))
    else
      present=$((present + 1))
      if [[ "$resp" != "$sent" ]]; then rewritten=$((rewritten + 1)); fi
      ids+=("$resp")
    fi
  done
  if ((present == 0)); then
    record 6 'request-id-passthrough' 'WARN' 0 'x_request_id_header_missing'
    printf 'HINT item 5 -> see %s (pass X-Request-ID through, or this server predates it; this is a WARN and does not fail the run)\n' "$DOC_ANCHOR"
    return 0
  fi
  if ((missing_count > 0)); then
    record 6 'request-id-passthrough' 'WARN' 0 "x_request_id_missing_on_${missing_count}_of_${total}_responses"
    return 0
  fi
  if ((rewritten > 0)); then
    record 6 'request-id-passthrough' 'WARN' 0 'x_request_id_present_but_rewritten'
    return 0
  fi
  record 6 'request-id-passthrough' 'PASS' 0 'x_request_id_echoed'
}

check_7_business_path() {
  if [[ -z "$TOKEN" ]]; then
    record 7 'business-path-auth-me' 'SKIP' 0 'no_token_supplied'
    return 0
  fi
  probe GET /api/auth/me '' 1
  local verdict='FAIL' reason='no_response'
  if [[ "$PROBE_RESULT" == 'response' ]]; then
    if ((PROBE_STATUS != 200)); then
      reason="unexpected_status_${PROBE_STATUS}"
    elif has_nul_byte "$PROBE_BODY_FILE"; then
      reason='body_contains_nul'
    elif ! body_is_json_shape "$PROBE_BODY_FILE"; then
      reason='body_not_json'
    else
      verdict='PASS'; reason='authenticated_json_200'
    fi
  else
    reason="$PROBE_RESULT"
  fi
  record 7 'business-path-auth-me' "$verdict" "$PROBE_STATUS" "$reason"
  if [[ "$verdict" == 'FAIL' ]]; then
    hint 6
  fi
}

skip_after_redirect() {
  local id name
  for id in 1 2 3 4 5 7 6; do
    case "$id" in
      1) name='native-delete' ;;
      2) name='post-script-body' ;;
      3) name='post-sql-body' ;;
      4) name='patch-transport' ;;
      5) name='json-error-envelope' ;;
      7) name='business-path-auth-me' ;;
      6) name='request-id-passthrough' ;;
    esac
    record "$id" "$name" 'SKIP' 0 'skipped_base_url_redirects'
  done
}

print_summary() {
  ((SUMMARY_PRINTED == 0)) || return 0
  SUMMARY_PRINTED=1
  local code=0
  ((FAIL_COUNT > 0)) && code=1
  # Check 5 cannot reach the JSON 404 without an accepted token (see check_5_error_envelope).
  # Printed right before SUMMARY so it travels with the line operators paste into a ticket.
  if ((CHECK5_NOT_EXERCISED == 1)); then
    printf 'NOTE check 5 did not exercise the JSON 404: full acceptance of section 9a item 3 needs a run with %s set.\n' "$TOKEN_ENV_NAME"
  fi
  printf 'SUMMARY pass=%s fail=%s warn=%s skip=%s exit=%s\n' \
    "$PASS_COUNT" "$FAIL_COUNT" "$WARN_COUNT" "$SKIP_COUNT" "$code"
  print_signoff
}

# The delivery-checklist sign-off condition, machine-checkable: a run with a token in which checks
# 1-5 each printed PASS. A WARN, SKIP, FAIL or missing line on any of them is NOT_MET, whatever the
# SUMMARY counts say.
print_signoff() {
  local auth_state='anonymous' id not_pass=''
  [[ -n "$TOKEN" ]] && auth_state='token'
  for id in 1 2 3 4 5; do
    if [[ "${CHECK_VERDICTS[$id]:-}" != 'PASS' ]]; then
      not_pass="${not_pass:+${not_pass},}${id}"
    fi
  done
  if [[ -z "$not_pass" && "$auth_state" == 'token' ]]; then
    printf 'SIGNOFF checks1-5=PASS auth=token\n'
  else
    printf 'SIGNOFF checks1-5=NOT_MET auth=%s not_pass=%s\n' "$auth_state" "${not_pass:-none}"
  fi
}

cleanup() {
  print_summary
  if [[ -n "$TMP_DIR" && -d "$TMP_DIR" ]]; then
    rm -rf "$TMP_DIR"
  fi
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

main() {
  parse_args "$@"

  if ! command -v curl >/dev/null 2>&1; then
    die_usage 'curl is required'
  fi

  if [[ -z "$BASE_URL" && "$SELFTEST" == '1' ]]; then
    BASE_URL="$DEFAULT_SELFTEST_BASE_URL"
  fi
  if [[ -z "$BASE_URL" ]]; then
    die_usage '--base-url is required (or use --selftest)'
  fi
  normalize_base_url "$BASE_URL"
  local issue
  issue="$(base_url_issue "$BASE_URL")"
  case "$issue" in
    scheme|host_missing) die_usage '--base-url must be an absolute http(s) URL with a host' ;;
    path_not_allowed) die_usage '--base-url must be scheme://host[:port] only, with no path, query or fragment' ;;
    credentials_not_allowed) die_usage '--base-url must not carry credentials' ;;
  esac
  if [[ "$SELFTEST" == '1' ]] && ! is_loopback_base_url "$BASE_URL"; then
    die_usage '--selftest only accepts a loopback base URL (127.0.0.1, localhost, ::1)'
  fi

  TOKEN="${!TOKEN_ENV_NAME:-}"
  RUN_ID="$(random_hex)"
  TMP_DIR="$(mktemp -d 2>/dev/null || mktemp -d -t selfcheck)"
  [[ -d "$TMP_DIR" ]] || die_usage 'could not create a temporary directory'
  chmod 700 "$TMP_DIR" 2>/dev/null || true
  if [[ -n "$TOKEN" ]]; then
    # A curl config value is a quoted string: refuse anything that could break out of it.
    case "$TOKEN" in
      *[[:space:]]*|*'"'*|*'\'*)
        die_usage "${TOKEN_ENV_NAME} must be a bare token (no whitespace, quotes or backslashes)"
        ;;
    esac
    AUTH_CONFIG_FILE="${TMP_DIR}/auth.curlrc"
    (umask 077 && printf 'header = "Authorization: Bearer %s"\n' "$TOKEN" > "$AUTH_CONFIG_FILE")
  fi

  local mode='live'
  [[ "$SELFTEST" == '1' ]] && mode='selftest'
  local auth_state='anonymous'
  [[ -n "$TOKEN" ]] && auth_state='token'

  printf 'multitable-onprem-network-selfcheck mode=%s auth=%s\n' "$mode" "$auth_state"

  # One random reserved path for the whole run: it is a diagnostic namespace, never a route.
  RESERVED_PATH="${RESERVED_PATH_PREFIX}/$(random_hex)"

  check_0_health
  if ((HEALTH_REDIRECTED == 1)); then
    skip_after_redirect
    print_summary
    exit 1
  fi
  check_1_native_delete
  check_2_3_4_transport 2 'post-script-body' POST "$RESERVED_PATH" '{"value":"<script>alert(1)</script>","probe":true}' 2
  check_2_3_4_transport 3 'post-sql-body' POST "$RESERVED_PATH" '{"value":"'"'"' OR 1=1; DROP TABLE x;--","probe":true}' 2
  check_2_3_4_transport 4 'patch-transport' PATCH "$RESERVED_PATH" '{"value":"network-selfcheck","probe":true}' 1
  check_5_error_envelope
  check_7_business_path
  check_6_request_id

  print_summary
  if ((FAIL_COUNT > 0)); then
    exit 1
  fi
  exit 0
}

main "$@"
