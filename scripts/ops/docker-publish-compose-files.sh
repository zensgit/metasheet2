# shellcheck shell=bash
# Included from the dispatched checkout in the detached window. Only the application
# file is ever passed to Compose. The stores file describes two existing containers.
compose_files_identity() {
  local base="$1" service files stores=""
  [[ "$base" == /* && "$base" != *,* && "$base" != *$'\n'* && "$base" != *$'\r'* ]] || return 1
  for service in backend web postgres redis; do
    # Keep trailing newlines in a label distinct from the one printed by inspect.
    files="$(label_of "metasheet-$service" com.docker.compose.project.config_files && printf .)" || return 1
    files="${files%$'\n.'}"
    case "$service" in
      backend|web) [[ "$files" == "$base" ]] || return 1 ;;
      postgres) stores="$files" ;;
      redis) [[ "$files" == "$stores" ]] || return 1 ;;
    esac
  done
  if [[ "$stores" == "$base" ]]; then
    printf 'base\n'
    return 0
  fi
  [[ "$stores" == "$base,"* ]] || return 1
  local overlay="${stores#"$base,"}"
  [[ "$overlay" == "$HOME/.metasheet2/credential-maintenance/"* ]] || return 1
  # Accept only the generated, private production layout. Never source the overlay or
  # read either credential file. Bind the definition to the live read-only Redis mount.
  timeout 30 python3 -IB - "$overlay" <<'PY'
import hashlib, json, os, re, stat, subprocess, sys
from pathlib import Path

def require(condition):
    if not condition:
        raise SystemExit(1)

root = Path.home() / ".metasheet2" / "credential-maintenance"
file = Path(sys.argv[1])
directory = file.parent
require(directory.parent == root and re.fullmatch(r"production-[0-9]{8}T[0-9]{4}Z", directory.name))
require(sys.argv[1] == str(directory / "stores.override.yml") and file.resolve() == file)
require(directory.stat().st_uid == os.getuid() and stat.S_IMODE(directory.stat().st_mode) == 0o700)

def private_file(path, modes):
    st = path.lstat()
    require(stat.S_ISREG(st.st_mode) and st.st_nlink == 1 and st.st_uid == os.getuid())
    require(stat.S_IMODE(st.st_mode) in modes and st.st_size > 0)
    return st

private_file(directory / "postgres.env", (0o600,))
private_file(directory / "redis.conf", (0o600, 0o640))
definition = private_file(file, (0o600,))
require(definition.st_size <= 16384)
with os.fdopen(os.open(file, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK), "rb") as stream:
    require(os.path.samestat(os.fstat(stream.fileno()), definition))
    actual = stream.read(16385)

fmt = '[{{json .Config.Cmd}},{{json .Config.Healthcheck.Test}},{{json .Mounts}}]'
command, health, mounts = json.loads(subprocess.check_output(
    ["docker", "inspect", "-f", fmt, "metasheet-redis"], timeout=15))
target = "/run/metasheet-redis.conf"
source = str(directory / "redis.conf")
require(command == ["redis-server", target])
require(isinstance(health, list) and len(health) == 2 and health[0] == "CMD-SHELL")
# Compare both stages as data, without running the command or reading the mounted file.
require(isinstance(health[1], str) and health[1].split(" | ") == [
    f'REDISCLI_AUTH="$(cat {target})" redis-cli ping', "grep -q PONG",
])
mount, = [m for m in mounts if m["Destination"] == target]
require(mount["Type"] == "bind" and mount["Source"] == source and mount["RW"] is False)

# The generator emits one document with a single-line JSON health test. Compare
# that list to the running container and require the rest of the template verbatim.
expected = f"""services:
  postgres:
    env_file: !override
      - path: {directory}/postgres.env
        format: raw
  redis:
    command: [redis-server, {target}]
    volumes:
      - {source}:{target}:ro
    healthcheck:
      test: """.encode()
require(len(actual) <= 16384 and actual.startswith(expected))
test = actual[len(expected):].decode("utf-8").removesuffix("\n")
require("\n" not in test and "\r" not in test)
declared = json.loads(test)
require(isinstance(declared, list) and len(declared) == 2 and declared[0] == health[0])
# Compose turns a literal $$ into $ before handing the test to the engine.
require(isinstance(declared[1], str) and declared[1].replace("$$", "$") == health[1])
print(hashlib.sha256(actual).hexdigest())
PY
}
