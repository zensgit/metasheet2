#!/usr/bin/env bash
set -euo pipefail

function usage() {
  cat <<'EOF'
Usage:
  multitable-onprem-repair-helper.sh set-env --env-file <path> --key <KEY> --value <VALUE>
  multitable-onprem-repair-helper.sh generate-secret --env-file <path> --key <KEY> [--accept-loss-of-old-secrets]
  multitable-onprem-repair-helper.sh ensure-dir --dir <path> [--service-user <user>] [--service-group <group>] [--mode <mode>]

Examples:
  multitable-onprem-repair-helper.sh set-env --env-file /opt/metasheet/docker/app.env --key PRODUCT_MODE --value platform
  multitable-onprem-repair-helper.sh generate-secret --env-file /opt/metasheet/docker/app.env --key JWT_SECRET
  multitable-onprem-repair-helper.sh ensure-dir --dir /opt/metasheet/storage/attachments
EOF
}

function die() {
  echo "[multitable-onprem-repair-helper] ERROR: $*" >&2
  exit 1
}

function require_arg_value() {
  local name="$1"
  local value="${2:-}"
  [[ -n "$value" ]] || die "Missing required value for ${name}"
}

function rewrite_env_key() {
  local env_file="$1"
  local key="$2"
  local value="$3"
  local policy="${4:-set}"
  local python=python3
  command -v python3 >/dev/null || python=python
  # A prefix prevents Git Bash from translating a leading slash into a Windows path.
  "$python" - "$env_file" "$key" "v$value" "$policy" <<'PY'
from pathlib import Path
import os
import re
import secrets
import stat
import sys
import tempfile

filename, key, prefixed_value, policy = sys.argv[1:]
value = prefixed_value[1:]
if not re.fullmatch(r'[A-Za-z_][A-Za-z0-9_]*', key) or '\n' in value or '\r' in value:
    sys.exit('Expected a setting name and a single-line value')
path = Path(filename).resolve()
if os.name == 'posix':
    # Serialize the check and rename even when the target does not exist yet.
    import fcntl
    directory = os.open(path.parent, os.O_RDONLY)
    fcntl.flock(directory, fcntl.LOCK_EX)
previous = path.stat() if path.exists() else None
content = path.read_bytes().decode('utf-8') if previous else ''
lines = content.split('\n')
declaration = re.compile(r'^[\s\ufeff]*(?:export\s+)?' + key + r'[\s\ufeff]*=(.*)$')
matches = []
for index, line in enumerate(lines):
    match = declaration.match(line)
    if match:
        matches.append((index, match.group(1).strip()))

encryption_material = key in ('ENCRYPTION_KEY', 'ENCRYPTION_SALT')
replaceable = {'', "''", '""'}
if not encryption_material:
    replaceable.update({'change-me', "'change-me'", '"change-me"'})
if policy == 'generate' and any(old not in replaceable for _, old in matches):
    warning = ''
    if encryption_material:
        warning = ' Stored credentials sealed with the old value will become unreadable.'
    sys.exit(f'{key} already has a value.{warning} To replace it, pass --accept-loss-of-old-secrets.')
if len(matches) > 1:
    sys.exit(f'Resolve duplicate declarations of {key} before updating it.')
if policy != 'set':
    value = secrets.token_hex(32)
replacement = f'{key}={value}'
if matches:
    index = matches[0][0]
    lines[index] = replacement + ('\r' if lines[index].endswith('\r') else '')
    content = '\n'.join(lines)
else:
    newline = '\r\n' if '\r\n' in content else '\n'
    if content and not content.endswith('\n'):
        content += newline
    content += replacement + newline

temporary = tempfile.NamedTemporaryFile(dir=path.parent, delete=False)
try:
    with temporary:
        temporary.write(content.encode('utf-8'))
    if previous:
        if os.name == 'posix':
            os.chown(temporary.name, previous.st_uid, previous.st_gid)
        os.chmod(temporary.name, stat.S_IMODE(previous.st_mode))
    os.replace(temporary.name, path)
finally:
    if os.path.exists(temporary.name):
        os.unlink(temporary.name)
print(f'{key} updated')
PY
}

function run_maybe_sudo() {
  if "$@"; then
    return 0
  fi
  if command -v sudo >/dev/null 2>&1; then
    sudo "$@"
    return 0
  fi
  return 1
}

command="${1:-}"
shift || true

case "$command" in
  set-env)
    env_file=""
    key=""
    value=""
    while [[ "$#" -gt 0 ]]; do
      case "$1" in
        --env-file)
          env_file="${2:-}"
          shift 2
          ;;
        --key)
          key="${2:-}"
          shift 2
          ;;
        --value)
          value="${2:-}"
          shift 2
          ;;
        -h|--help)
          usage
          exit 0
          ;;
        *)
          die "Unknown argument for set-env"
          ;;
      esac
    done
    require_arg_value "--env-file" "$env_file"
    require_arg_value "--key" "$key"
    require_arg_value "--value" "$value"
    rewrite_env_key "$env_file" "$key" "$value"
    ;;
  generate-secret)
    policy=generate
    env_file=""
    key=""
    while [[ "$#" -gt 0 ]]; do
      case "$1" in
        --accept-loss-of-old-secrets)
          policy=replace
          shift
          ;;
        --env-file)
          env_file="${2:-}"
          shift 2
          ;;
        --key)
          key="${2:-}"
          shift 2
          ;;
        -h|--help)
          usage
          exit 0
          ;;
        *)
          die "Unknown argument for generate-secret"
          ;;
      esac
    done
    require_arg_value "--env-file" "$env_file"
    require_arg_value "--key" "$key"
    rewrite_env_key "$env_file" "$key" '' "$policy"
    ;;
  ensure-dir)
    dir_path=""
    service_user="metasheet"
    service_group="metasheet"
    mode="775"
    while [[ "$#" -gt 0 ]]; do
      case "$1" in
        --dir)
          dir_path="${2:-}"
          shift 2
          ;;
        --service-user)
          service_user="${2:-}"
          shift 2
          ;;
        --service-group)
          service_group="${2:-}"
          shift 2
          ;;
        --mode)
          mode="${2:-}"
          shift 2
          ;;
        -h|--help)
          usage
          exit 0
          ;;
        *)
          die "Unknown argument for ensure-dir: $1"
          ;;
      esac
    done
    require_arg_value "--dir" "$dir_path"
    run_maybe_sudo mkdir -p "$dir_path" || die "Failed to create directory ${dir_path}"
    run_maybe_sudo chown "${service_user}:${service_group}" "$dir_path" || die "Failed to chown ${dir_path}"
    run_maybe_sudo chmod "$mode" "$dir_path" || die "Failed to chmod ${dir_path}"
    ls -ld "$dir_path"
    ;;
  -h|--help|"")
    usage
    ;;
  *)
    die "Unknown command: ${command}"
    ;;
esac
