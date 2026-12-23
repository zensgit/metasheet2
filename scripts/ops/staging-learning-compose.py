"""Preserve active learning and assistant resources when rewriting the staging override."""

import json
import os
from pathlib import Path
import re
import subprocess
import sys
import traceback
from urllib.parse import urlsplit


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
ASSISTANT_KEYS = {
    "BUSINESS_ASSISTANT_ENABLED", "STOCK_PREP_BOARD_ASSISTANT_ENABLED",
    "INTEGRATION_CORE_STOCK_PREPARATION_TABLE_ACTIONS_JSON",
    "MULTITABLE_STOCK_PREP_PROJECT_SHEETS_ENABLED", "MULTITABLE_AI_BASE_URL",
    "MULTITABLE_AI_CONFIRM_LIVE_REQUESTS", "MULTITABLE_AI_ENABLED",
    "MULTITABLE_AI_MAX_OUTPUT_TOKENS", "MULTITABLE_AI_MODEL", "MULTITABLE_AI_PROVIDER",
    "MULTITABLE_AI_REQUEST_TIMEOUT_MS",
}
PROJECT = "com.docker.compose.project"
FILES = PROJECT + ".config_files"
PEER = "qian495"


def require(ok):
    if not ok:
        raise ValueError("learning configuration mismatch")


def inspect(*args):
    record, = json.loads(subprocess.check_output(["docker", *args], stderr=subprocess.DEVNULL))
    return record


def private_env(path, keys, env):
    # Only reuse the named file and the exact settings in the running backend.
    for p in (path.parent, path):
        meta = p.stat()
        require(p.resolve() == p and meta.st_uid == os.getuid() and not meta.st_mode & 0o077)
    require(path.is_file())
    seen = set()
    for line in path.read_text().splitlines():
        key, value = line.split("=", 1)
        require(key in keys and key not in seen and value and env.get(key) == value)
        seen.add(key)
    require(seen == keys)
    return {"path": str(path), "format": "raw"}


def assistant_active(live):
    files = live["Config"].get("Labels", {}).get(FILES, "")
    return (files.endswith("/qian.override.json") or
            any(n.endswith("_" + PEER) for n in live.get("NetworkSettings", {}).get("Networks", {})))


def assistant_peer(live, env):
    project = live["Config"]["Labels"][PROJECT]
    require(re.fullmatch(r"[a-z0-9][a-z0-9_-]*", project))
    name = project + "_" + PEER
    require(name in live["NetworkSettings"]["Networks"])
    network = inspect("network", "inspect", name)
    require(network["Name"] == name and network["Internal"] is True and network["Driver"] == "bridge")
    require(network["Labels"][PROJECT] == project and network["Labels"]["com.docker.compose.network"] == PEER)
    peer_name = project + "-" + PEER + "-1"
    peer = inspect("inspect", peer_name)
    require(peer["Name"] == "/" + peer_name and peer["State"]["Running"] is True)
    require({k: v["Name"] for k, v in network["Containers"].items()} ==
            {live["Id"]: live["Name"].lstrip("/"), peer["Id"]: peer_name})
    cfg, host = peer["Config"], peer["HostConfig"]
    require(cfg["Labels"][PROJECT] == project and cfg["Labels"]["com.docker.compose.service"] == PEER)
    require(re.fullmatch(r"[a-z0-9./_-]+:[0-9a-f]{40}", cfg["Image"]))
    require(cfg["User"] == f"{os.getuid()}:{os.getgid()}" and cfg["Entrypoint"] == ["node", "/forward.cjs"])
    require(cfg["Cmd"] == [] and host["ReadonlyRootfs"] is True and host["CapDrop"] == ["ALL"])
    require(host["RestartPolicy"]["Name"] == "unless-stopped")
    networks = peer["NetworkSettings"]["Networks"]
    alias = urlsplit(env["MULTITABLE_AI_BASE_URL"]).hostname
    require(alias and re.fullmatch(r"[a-z0-9._-]+", alias))
    require(networks.keys() == {name} and set(networks[name]["Aliases"]) == {alias, PEER, peer_name})

    # The forwarder stays running. Keep its pinned image and two read-only
    # mounts in the project model so it never becomes an orphan. No old YAML is run.
    sources = {}
    for m in peer["Mounts"]:
        require(m["Type"] == "bind" and m["RW"] is False and m["Destination"] not in sources)
        path = Path(m["Source"])
        require(path.resolve(strict=True) == path and path.stat().st_uid == os.getuid())
        sources[m["Destination"]] = path
    require(sources.keys() == {"/link", "/forward.cjs"} and sources["/link"] == Path.home() / ".qian495")
    script = sources["/forward.cjs"]
    require(script.parent.parent == Path.home() / ".local/share/metasheet-qian-staging")
    require(re.fullmatch(r"qian495-[a-f0-9]{9}", script.parent.name))
    require(script.name == "forward.cjs" and script.is_file() and sources["/link"].is_dir())
    return {
        "image": cfg["Image"], "user": cfg["User"], "entrypoint": cfg["Entrypoint"], "command": [],
        "read_only": True, "cap_drop": ["ALL"], "restart": "unless-stopped",
        "networks": {PEER: {"aliases": [alias]}},
        "volumes": [{"type": "bind", "source": str(src), "target": dst,
                     "read_only": True, "bind": {"create_host_path": False}}
                    for dst, src in sorted(sources.items())],
    }


def unique_object(pairs):
    obj = dict(pairs)
    require(len(pairs) == len(obj))
    return obj


def verify_pin(path, live, service, backend_image):
    # A previous image-only overlay can be retired after checking the revision
    # against the running service. Never use it as a source of Compose options.
    # The web can have been updated alone, by an overlay of its own: that one names
    # either its own revision for both services or the backend that kept running.
    image = live["Config"]["Image"]
    sha = image.rsplit(":", 1)[-1]
    require(re.fullmatch("[a-f0-9]{40}", sha))
    root = Path.home() / ".metasheet2/window-runner" / ("qian-p42-" + sha[:9])
    require(path == str(root / "qian.override.json"))
    file = Path(path)
    require(root.stat().st_uid == os.getuid() and not root.stat().st_mode & 0o077)
    require(file.resolve() == file and file.is_file() and file.stat().st_uid == os.getuid())
    require(file.stat().st_size < 16384 and file.stat().st_nlink == 1 and not file.stat().st_mode & 0o002)
    pin = json.loads(file.read_text(), object_pairs_hook=unique_object)
    require(pin.keys() == {"services"} and pin["services"].keys() == {"backend", "web"})
    backend, web = pin["services"]["backend"], pin["services"]["web"]
    require(web.keys() == {"image"} and backend.keys() == {"image", "environment"})
    require(pin["services"][service]["image"] == image)
    require(re.fullmatch(r"[a-z0-9./_-]+:" + sha, web["image"]))
    backend_sha = sha
    if service == "web" and backend["image"] == backend_image:
        backend_sha = backend_image.rsplit(":", 1)[-1]
        require(re.fullmatch("[a-f0-9]{40}", backend_sha))
    require(re.fullmatch(r"[a-z0-9./_-]+:" + backend_sha, backend["image"]))
    build = backend["environment"]
    require(build.keys() == {"METASHEET_BUILD_COMMIT", "METASHEET_BUILD_IMAGE_TAG", "METASHEET_BUILD_CREATED"})
    require(build["METASHEET_BUILD_COMMIT"] == build["METASHEET_BUILD_IMAGE_TAG"] == backend_sha)
    if service == "backend":
        env = dict(item.split("=", 1) for item in live["Config"]["Env"])
        require(all(env.get(k) == v for k, v in build.items()))


def verify_assistant(candidate, live, env):
    network = candidate["networks"][PEER]
    require(network["name"] == candidate["name"] + "_" + PEER and network["internal"] is True)
    services = candidate["services"]
    require(PEER in services["backend"]["networks"])
    expected = assistant_peer(live, env)
    peer = services[PEER]
    require(peer.keys() == expected.keys())
    for key, value in expected.items():
        if key == "volumes":
            mounts = sorted(peer[key], key=lambda v: v["target"])
            require(len(mounts) == len(value))
            for mount, wanted in zip(mounts, value):
                # Compose 2.38 omits a false create_host_path in rendered JSON.
                # Accept only that empty bind object or an explicit boolean false.
                bind = mount["bind"]
                require(bind == {} or (bind == wanted["bind"] and bind["create_host_path"] is False))
                require(mount["read_only"] is True and {**mount, "bind": wanted["bind"]} == wanted)
        else:
            require(peer[key] == value)
    private = {Path(m["source"]) for m in expected["volumes"]}
    private.add(Path.home() / ".metasheet2/staging-assistant/backend.env")
    for svc, spec in services.items():
        if svc != PEER:
            for mount in spec.get("volumes", []):
                if mount.get("type") == "bind":
                    source = Path(mount["source"]).resolve()
                    require(not any(source == p or p in source.parents or source in p.parents for p in private))
        if svc == "backend":
            continue
        require(not (spec.get("environment", {}).keys() & ASSISTANT_KEYS))
        if svc != PEER:
            require(all(candidate["networks"][n]["name"] != network["name"] for n in spec.get("networks", {})))

def media_resources(live, env):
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
    for path in (root, ca.parent, ca):
        meta = path.stat()
        require(path.resolve() == path and meta.st_uid == os.getuid() and not meta.st_mode & 0o077)
    require(ca.is_file() and media.is_file())
    media_ref = private_env(media, MEDIA_KEYS, env)
    network = inspect("network", "inspect", NETWORK)
    require(network["Internal"] is True and network["Name"] == NETWORK)
    return media_ref, {"type": "bind", "source": str(ca), "target": CA_TARGET,
                       "read_only": True, "bind": {"create_host_path": False}}


def preserve(file, live, env):
    refs, networks, additions = [], {}, {}
    media = media_resources(live, env) if env.get("ELEARNING_ENABLED") == "true" else None
    if media:
        ref, mount = media
        refs.append(ref)
        additions["volumes"] = [mount]
        networks["course-media"] = {"external": True, "name": NETWORK}
    extra_service = ""
    if assistant_active(live):
        refs.append(private_env(Path.home() / ".metasheet2/staging-assistant/backend.env", ASSISTANT_KEYS, env))
        peer = assistant_peer(live, env)
        networks[PEER] = {"internal": True}
        extra_service = f"\n  {PEER}: {json.dumps(peer)}\n"
    if not refs:
        return
    # Preserve only verified resources. The runner owns both images and window flags.
    text = file.read_text()
    require(text.count("\n  web:\n") == 1)
    additions.update(env_file=refs, networks=["default", *networks])
    section = "".join(f"\n    {k}: {json.dumps(v)}" for k, v in additions.items())
    file.write_text(text.replace("\n  web:\n", section + extra_service + "\n  web:\n") +
                    f"\nnetworks: {json.dumps(networks)}\n")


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


def verify_owner(candidate, live, service, assistant, backend_image):
    # A matching container name and network can belong to another deployment.
    labels = live["Config"]["Labels"]
    runner = Path.home() / ".metasheet2" / "window-runner"
    files = ("docker-compose.app.staging.yml", "docker-compose.window-runner.override.yml")
    actual = labels[FILES].split(",")
    require(actual[:2] == [str(runner / f) for f in files])
    if len(actual) != 2:
        require(assistant and len(actual) == 3)
        verify_pin(actual[2], live, service, backend_image)
    require(labels[PROJECT] == candidate["name"])
    workdir = Path(labels["com.docker.compose.project.working_dir"])
    require(workdir.is_absolute() and workdir.resolve(strict=True) == Path.cwd())
    require(labels["com.docker.compose.service"] == service)
    require("/" + candidate["services"][service]["container_name"] == live["Name"] == "/metasheet-staging-" + service)


def verify(candidate, live, env, deploy):
    backend = candidate["services"]["backend"]
    proposed = backend.get("environment", {})
    require(enabled_flags(proposed) == enabled_flags(env))
    assistant = assistant_active(live)
    if not assistant and env.get("ELEARNING_ENABLED") != "true":
        return

    backend_image = live["Config"].get("Image")
    verify_owner(candidate, live, "backend", assistant, backend_image)
    if deploy:
        web = inspect("inspect", "metasheet-staging-web")
        verify_owner(candidate, web, "web", assistant, backend_image)
        # A backend-only soak may already have retired the third file.
        if len(live["Config"]["Labels"][FILES].split(",")) == 3:
            # Each overlay was checked above against the service it runs. Two different
            # ones must still be one product: the same repository, backend and web.
            require(len(web["Config"]["Labels"][FILES].split(",")) == 3)
            if live["Config"]["Labels"][FILES] != web["Config"]["Labels"][FILES]:
                repo = re.fullmatch(r"(.+[/-])backend:[a-f0-9]{40}", backend_image)
                require(repo and web["Config"]["Image"].rsplit(":", 1)[0] == repo[1] + "web")
    if assistant:
        verify_assistant(candidate, live, env)
    networks = {candidate["networks"][key]["name"] for key in backend["networks"]}
    require(live["NetworkSettings"]["Networks"].keys() <= networks)
    require(proposed.get("SKIP_PLUGINS") != "true")
    keys = {key for key in env if key.startswith("ELEARNING_")}
    if assistant:
        keys.update(ASSISTANT_KEYS)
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
    else:
        preserve(Path(sys.argv[2]), live, env)


if __name__ == "__main__":
    try:
        main()
    except Exception as error:
        # Name the checks that refused, by function and line only: never a value.
        frames = [f for f in traceback.extract_tb(error.__traceback__) if f.filename == __file__ and f.name != "require"]
        where = " > ".join(f"{f.name}:{f.lineno}" for f in frames if f.name != "<module>")
        raise SystemExit(f"Staging learning configuration could not be preserved (check {where})") from None
