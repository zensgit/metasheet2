"""Carry an active staging learning installation through a runner override rewrite."""

import json
import os
from pathlib import Path
import re
import subprocess
import sys


CA_TARGET = "/etc/metasheet/course-media-ca.crt"
NETWORK = "dingcourse-staging-media"
AWS_KEYS = {"AWS_ACCESS_KEY_ID", "AWS_SECRET_ACCESS_KEY", "AWS_SESSION_TOKEN"}
MEDIA_KEYS = {
    "AWS_ACCESS_KEY_ID", "AWS_SECRET_ACCESS_KEY", "NODE_EXTRA_CA_CERTS",
    "ELEARNING_MEDIA_PLAYBACK_SIGNING_SECRET", "ELEARNING_MEDIA_S3_REGION",
    "ELEARNING_MEDIA_S3_BUCKET", "ELEARNING_MEDIA_S3_FORCE_PATH_STYLE",
    "ELEARNING_MEDIA_S3_ENDPOINT", "ELEARNING_MEDIA_MAX_OBJECT_BYTES",
    "ELEARNING_MEDIA_ORG_QUOTA_BYTES", "ELEARNING_ENABLED", "ELEARNING_CONTENT_ENABLED",
    "ELEARNING_MEDIA_ENABLED", "ELEARNING_ASSESSMENT_ENABLED", "ELEARNING_ENROLLMENT_ENABLED",
}


def require(ok):
    if not ok:
        raise ValueError("learning configuration mismatch")


def inspect(*args):
    record, = json.loads(subprocess.check_output(["docker", *args], stderr=subprocess.DEVNULL))
    return record


def preserve(file, live, env):
    # Keep only references to the existing private media files. Never import the
    # old override, which also pins images and owns unrelated window switches.
    if env.get("ELEARNING_MEDIA_ENABLED") != "true":
        return
    mounts = [v for v in live["Mounts"] if v["Destination"] == CA_TARGET]
    if not mounts and NETWORK not in live["NetworkSettings"]["Networks"]:
        return  # Other layouts must pass the rendered continuity check unchanged.
    mount, = mounts
    require(mount["Type"] == "bind" and mount["RW"] is False and env["NODE_EXTRA_CA_CERTS"] == CA_TARGET)
    ca = Path(mount["Source"])
    root = ca.parent.parent
    require(root.parent == Path.home() / ".metasheet2" and re.fullmatch(r"dingcourse-media-stage-[0-9]{8}", root.name))
    require(ca == root / "tls" / "ca.pem" and NETWORK in live["NetworkSettings"]["Networks"])
    media = root / "backend-media.env"
    for path in (root, ca.parent, ca, media):
        meta = path.stat()
        require(path.resolve() == path and meta.st_uid == os.getuid() and not meta.st_mode & 0o077)
    require(ca.is_file() and media.is_file())
    settings = {}
    for line in media.read_text().splitlines():
        key, value = line.split("=", 1)
        require(key in MEDIA_KEYS and key not in settings and value and env.get(key) == value)
        settings[key] = value
    require(settings.keys() == MEDIA_KEYS)
    network = inspect("network", "inspect", NETWORK)
    require(network["Internal"] is True and network["Name"] == NETWORK)
    # The runner writes the two-service skeleton itself. Only add backend
    # resources, leaving its image, environment and the web service untouched.
    text = file.read_text()
    require(text.count("\n  web:\n") == 1)
    section = f"""
    env_file:
      - path: {json.dumps(str(media))}
        format: raw
    volumes:
      - type: bind
        source: {json.dumps(str(ca))}
        target: {CA_TARGET}
        read_only: true
        bind:
          create_host_path: false
    networks: [default, course-media]"""
    file.write_text(text.replace("\n  web:\n", section + "\n  web:\n") +
                    f"\nnetworks:\n  course-media:\n    external: true\n    name: {NETWORK}\n")


def enabled_flags(env):
    return {k for k, v in env.items() if k.startswith("ELEARNING_") and k.endswith("_ENABLED") and v == "true"}


def verify_private_media(candidate, live):
    media = candidate["networks"]["course-media"]
    require(media["name"] == NETWORK and media["external"] is True)
    ca, = (m["Source"] for m in live["Mounts"] if m["Destination"] == CA_TARGET)
    for name, service in candidate["services"].items():
        if name == "backend":
            continue
        require(all(candidate["networks"][n]["name"] != NETWORK for n in service.get("networks", {})))
        for key, value in service.get("environment", {}).items():
            if key == "ELEARNING_MEDIA_ENABLED" and value == "false":
                continue  # The common env file can disable media for non-backend services.
            require(not key.startswith("ELEARNING_MEDIA_") and key not in AWS_KEYS)
        require(not any(v.get("source") == ca for v in service.get("volumes", [])))


def verify_owner(candidate, live, service):
    # A matching container name and network can belong to another deployment.
    labels = live["Config"]["Labels"]
    runner = Path.home() / ".metasheet2" / "window-runner"
    files = ("docker-compose.app.staging.yml", "docker-compose.window-runner.override.yml")
    require(labels["com.docker.compose.project.config_files"] == ",".join(str(runner / f) for f in files))
    require(labels["com.docker.compose.project"] == candidate["name"])
    workdir = Path(labels["com.docker.compose.project.working_dir"])
    require(workdir.is_absolute() and workdir.resolve(strict=True) == Path.cwd())
    require(labels["com.docker.compose.service"] == service)
    require("/" + candidate["services"][service]["container_name"] == live["Name"] == "/metasheet-staging-" + service)


def verify(candidate, live, env, deploy):
    backend = candidate["services"]["backend"]
    proposed = backend.get("environment", {})
    require(enabled_flags(proposed) == enabled_flags(env))
    if env.get("ELEARNING_ENABLED") != "true":
        return

    verify_owner(candidate, live, "backend")
    if deploy:
        verify_owner(candidate, inspect("inspect", "metasheet-staging-web"), "web")
    networks = {candidate["networks"][key]["name"] for key in backend["networks"]}
    require(live["NetworkSettings"]["Networks"].keys() <= networks)
    require(proposed.get("SKIP_PLUGINS") != "true")
    keys = {key for key in env if key.startswith("ELEARNING_")}
    if env.get("ELEARNING_MEDIA_ENABLED") == "true":
        # The backend image defaults to production. Any other mode selects local disk.
        uses_s3 = env.get("NODE_ENV", "").strip() == "production"
        candidate_mode = proposed.get("NODE_ENV", "production")
        require(isinstance(candidate_mode, str) and (candidate_mode.strip() == "production") == uses_s3)
        media_keys = AWS_KEYS | {"NODE_EXTRA_CA_CERTS"}
        keys.update(media_keys & env.keys())
        for key in proposed.keys() - env.keys():
            require(key not in media_keys and not key.startswith("ELEARNING_MEDIA_"))
        ca = env.get("NODE_EXTRA_CA_CERTS", "")
        if NETWORK in live["NetworkSettings"]["Networks"]:
            verify_private_media(candidate, live)
        for mount in live["Mounts"]:
            if ca == mount["Destination"] or ca.startswith(mount["Destination"].rstrip("/") + "/"):
                require(any(v.get("type") == "bind" and v.get("source") == mount["Source"]
                            and v.get("target") == mount["Destination"] and v.get("read_only") is True
                            for v in backend.get("volumes", [])))
    # Compose escapes literal dollars in the JSON model.
    require(all(isinstance(proposed.get(k), str) and proposed[k].replace("$$", "$") == env[k] for k in keys))


def main():
    mode = sys.argv[1]
    checking = mode in ("verify", "verify-deploy")
    require((mode == "preserve" and len(sys.argv) == 3) or (checking and len(sys.argv) == 2))
    # Drain the pipe even when disabled so a large config cannot cause SIGPIPE.
    candidate = json.load(sys.stdin) if checking else None
    live = inspect("inspect", "metasheet-staging-backend")
    require(live["Name"] == "/metasheet-staging-backend" and live["State"]["Running"] is True)
    env = dict(line.split("=", 1) for line in live["Config"]["Env"])
    if checking:
        verify(candidate, live, env, deploy=mode == "verify-deploy")
    elif env.get("ELEARNING_ENABLED") == "true":
        preserve(Path(sys.argv[2]), live, env)


if __name__ == "__main__":
    try:
        main()
    except (AttributeError, KeyError, OSError, TypeError, ValueError, subprocess.CalledProcessError):
        raise SystemExit("Staging learning configuration could not be preserved")
