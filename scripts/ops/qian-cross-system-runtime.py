#!/usr/bin/env python3
"""Run Qian's synthetic cross-system browser acceptance in one disposable local environment.

Requires existing Node/tsx/Vite/Playwright dependencies, a PLM Python virtualenv,
and PostgreSQL binaries. Never installs software, reuses a service, reads a caller
DSN, or connects to a customer source. The production small pull reads only this run’s
synthetic PostgreSQL schema. Private fixtures and logs remain in the new output directory.
"""
from __future__ import annotations

import argparse
import hashlib
import json
import os
from pathlib import Path
import re
import secrets
import shlex
import shutil
import signal
import socket
import stat
import subprocess
import sys
import time
from urllib.request import HTTPRedirectHandler, ProxyHandler, build_opener


BOUNDARY = "SYNTHETIC_SQL_SMALL_APPLY_WRITER_RECEIPTS"
EXCLUDES = "008_plugin_infrastructure.sql,048_create_event_bus_tables.sql,049_create_bpmn_workflow_tables.sql,042a_core_model_views.sql,20250924140000_create_gantt_tables.ts,20250925_create_view_tables.sql"
PLM_KEYS = {
    "YUANTUS_DATABASE_URL", "YUANTUS_IDENTITY_DATABASE_URL", "YUANTUS_TENANCY_MODE",
    "YUANTUS_SCHEMA_MODE", "YUANTUS_AUTH_MODE", "YUANTUS_JWT_SECRET_KEY",
}
CORE_KEYS = {
    "DATABASE_URL", "DB_SSL", "NODE_ENV", "SECRET_PROVIDER", "JWT_SECRET", "ENCRYPTION_KEY", "ENCRYPTION_SALT",
    "STOCK_PREP_SANDBOX_MODE", "STOCK_PREP_SANDBOX_TARGET_OBJECT_IDS",
    "BUSINESS_ASSISTANT_ENABLED", "STOCK_PREP_BOARD_ASSISTANT_ENABLED",
    "MULTITABLE_STOCK_PREP_PROJECT_SHEETS_ENABLED", "MULTITABLE_AI_ENABLED",
    "RBAC_BYPASS", "RBAC_OPTIONAL", "RBAC_TOKEN_TRUST", "QIAN_STOCK_REVIEW_TARGETS",
    "INTEGRATION_CORE_STOCK_PREPARATION_TABLE_ACTIONS_JSON",
}


class Refused(Exception):
    pass


class Parser(argparse.ArgumentParser):
    def error(self, message):
        raise Refused("INVALID_ARGUMENTS")


class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        raise Refused("HEALTH_REDIRECT_REFUSED")


def emit(stage: str, **counts) -> None:
    print(json.dumps({"stage": stage, **counts}), flush=True)


def private_write(path: Path, text: str) -> None:
    fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    with os.fdopen(fd, "w", encoding="utf-8") as stream:
        stream.write(text)


def private_text(path: Path) -> str:
    fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW)
    with os.fdopen(fd, "r", encoding="utf-8") as stream:
        info = os.fstat(stream.fileno())
        if not stat.S_ISREG(info.st_mode) or stat.S_IMODE(info.st_mode) != 0o600 or info.st_size > 1024 * 1024:
            raise Refused("PRIVATE_MANIFEST_REQUIRED")
        return stream.read()


def private_json(path: Path):
    return json.loads(private_text(path))


def new_output(path: Path, repo: Path) -> Path:
    if path.is_symlink() or path.exists() or not path.parent.is_dir():
        raise Refused("NEW_OUTPUT_REQUIRED")
    output = path.resolve()
    # Vite serves public directly and copies it into every production build.
    public = (repo / "apps/web/public").resolve()
    if output == public or public in output.parents:
        raise Refused("OUTPUT_INSIDE_PUBLIC")
    output.mkdir(mode=0o700)
    return output


def port_value(value: str) -> int:
    try:
        port = int(value)
    except ValueError:
        raise Refused("INVALID_PORT") from None
    if not 1024 <= port <= 65535:
        raise Refused("INVALID_PORT")
    return port


def reserve_ports(requested: list[int | None]) -> list[int]:
    """Probe all ports together; actual service binds still fail closed on a race."""
    sockets = []
    ports = []
    try:
        for requested_port in requested:
            handle = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
            sockets.append(handle)
            handle.bind(("127.0.0.1", requested_port or 0))
            ports.append(handle.getsockname()[1])
        return ports
    finally:
        for handle in sockets:
            handle.close()


def base_environment(output: Path, node: Path, python: Path, pg_bin: Path) -> dict[str, str]:
    # OS launch variables only; no proxy, application, database or debug environment is inherited.
    paths = [str(node.parent), str(python.parent), str(pg_bin), "/usr/bin", "/bin", "/usr/sbin", "/sbin"]
    return {
        "PATH": os.pathsep.join(dict.fromkeys(paths)), "HOME": str(Path.home()),
        "TMPDIR": str(output / "tmp"), "TMP": str(output / "tmp"), "TEMP": str(output / "tmp"),
        "PYTHONNOUSERSITE": "1", "PYTHONDONTWRITEBYTECODE": "1", "PYTHONIOENCODING": "utf-8",
        "PYTHONUTF8": "1", "LC_ALL": "C",
    }


def postgres_auth(output: Path, port: int, database_name: str) -> tuple[Path, str]:
    password = secrets.token_hex(32)
    password_file = output / "pg-password.private"
    private_write(password_file, password + "\n")
    return password_file, f"postgresql://qian_g4:{password}@127.0.0.1:{port}/{database_name}"


def runtime_environment(manifest, kind: str, database: str, sqlite: Path) -> dict[str, str]:
    if not isinstance(manifest, dict) or kind not in {"plm", "core"}:
        raise Refused("SYNTHETIC_RUNTIME_REQUIRED")
    keys = PLM_KEYS if kind == "plm" else CORE_KEYS
    runtime = manifest.get("runtime") if isinstance(manifest, dict) else None
    if manifest.get("synthetic") is not True or not isinstance(runtime, dict) or set(runtime) != keys:
        raise Refused("SYNTHETIC_RUNTIME_REQUIRED")
    if any(not isinstance(value, str) or "\0" in value for value in runtime.values()):
        raise Refused("INVALID_RUNTIME_VALUE")
    expected = {
        "YUANTUS_DATABASE_URL": "sqlite:///" + str(sqlite),
        "YUANTUS_IDENTITY_DATABASE_URL": "sqlite:///" + str(sqlite),
        "YUANTUS_TENANCY_MODE": "single", "YUANTUS_SCHEMA_MODE": "create_all", "YUANTUS_AUTH_MODE": "required",
    } if kind == "plm" else {
        "DATABASE_URL": database, "DB_SSL": "false", "NODE_ENV": "production", "SECRET_PROVIDER": "env",
        "BUSINESS_ASSISTANT_ENABLED": "true", "STOCK_PREP_BOARD_ASSISTANT_ENABLED": "true",
        "MULTITABLE_STOCK_PREP_PROJECT_SHEETS_ENABLED": "true", "MULTITABLE_AI_ENABLED": "0",
        "RBAC_BYPASS": "false", "RBAC_OPTIONAL": "0", "RBAC_TOKEN_TRUST": "false",
        "STOCK_PREP_SANDBOX_MODE": "true",
    }
    if any(runtime.get(key) != value for key, value in expected.items()):
        raise Refused("ISOLATED_RUNTIME_REQUIRED")
    if kind == "core":
        tenant = manifest.get("tenantId")
        project = manifest.get("projectNo")
        if (manifest.get("receiptBoundary") != BOUNDARY or not isinstance(tenant, str) or not tenant
                or not isinstance(project, str) or not re.fullmatch(r"QIAN-SYN-[0-9a-f]{16}", project)):
            raise Refused("SYNTHETIC_RECEIPT_BOUNDARY_REQUIRED")
        object_id = "plm_stock_preparation_sandbox_p_" + hashlib.sha256((tenant + ":" + project).encode()).hexdigest()[:24]
        if (runtime["STOCK_PREP_SANDBOX_TARGET_OBJECT_IDS"] != object_id
                or not re.fullmatch(r"[0-9a-f]{64}", runtime["ENCRYPTION_KEY"])
                or not re.fullmatch(r"[0-9a-f]{48}", runtime["ENCRYPTION_SALT"])):
            raise Refused("SYNTHETIC_APPLY_SCOPE_REQUIRED")
    return dict(runtime)


def owned_cluster(output: Path, data: Path, run_id: str) -> bool:
    """Never stop a PGDATA discovered from a caller's environment or a PID file."""
    try:
        return (not output.is_symlink() and not data.is_symlink()
                and data.resolve() == output.resolve() / "pgdata"
                and stat.S_IMODE(output.stat().st_mode) == 0o700
                and private_json(output / "owner.json") == {"kind": "qian-g4-runtime", "run": run_id})
    except (OSError, ValueError, Refused):
        return False


def stop_group(process) -> None:
    # Only live Popen objects created with start_new_session=True are admitted.
    if process.poll() is not None:
        return
    try:
        if os.getpgid(process.pid) != process.pid:
            raise Refused("PROCESS_GROUP_OWNERSHIP_LOST")
        os.killpg(process.pid, signal.SIGTERM)
        try:
            process.wait(timeout=8)
        except subprocess.TimeoutExpired:
            os.killpg(process.pid, signal.SIGKILL)
            process.wait(timeout=5)
    except ProcessLookupError:
        pass


def verified_browser_counts(report) -> dict[str, int]:
    expected = {"frozenComparisons": 2, "positionLinks": 2, "singleItemPreviews": 2, "reviewTables": 2, "reviewedSources": 2,
                "restrictedComparisons": 1, "restrictedPositionReads": 1, "restrictedPreviews": 1,
                "sourceRevocations": 1, "receiptReplacements": 1, "stalePendingDrafts": 1,
                "boardAnswers": 2, "purchaserViewCounts": 2, "restrictedViewCounts": 1,
                "purchaseGridRows": 3, "purchaseMatches": 1, "purchaseTables": 1,
                "purchaseContextReads": 4, "followUpContextReads": 3,
                "purchaseEditsPersisted": 1, "purchaseOverdueRows": 1,
                "purchaseSources": 1, "purchaseRowsUnchanged": 3}
    if not isinstance(report, dict):
        raise Refused("BROWSER_REPORT_INVALID")
    counts = report.get("counts")
    if (report.get("ok") is not True or report.get("receiptBoundary") != BOUNDARY
            or report.get("replacementSimulation") is not True
            or not isinstance(counts, dict) or counts != expected
            or any(type(value) is not int for value in counts.values())
            or type(report.get("restrictedPreviewStatus")) is not int
            or report["restrictedPreviewStatus"] not in {403, 404}):
        raise Refused("BROWSER_REPORT_INVALID")
    return counts


def verified_writer_counts(report) -> dict[str, int]:
    expected = {"writerRows": 3, "writerPositions": 2, "successfulApplies": 2, "retryWrites": 0, "stableReceipts": 2}
    if (not isinstance(report, dict) or report.get("ok") is not True or report.get("receiptBoundary") != BOUNDARY
            or not isinstance(report.get("counts"), dict) or report["counts"] != expected
            or any(type(value) is not int for value in report["counts"].values())):
        raise Refused("WRITER_REPORT_INVALID")
    return report["counts"]


class Runtime:
    def __init__(self, output: Path, pg_bin: Path, env: dict[str, str], run_id: str):
        self.output, self.pg_bin, self.env, self.run_id = output, pg_bin, env, run_id
        self.children = []
        self.logs = {}
        self.pg_started = False
        self.sequence = 0

    def spawn(self, name: str, command: list[str], env=None):
        self.sequence += 1
        log = self.output / f"{self.sequence:02d}-{name}.private.log"
        self.logs[name] = log
        fd = os.open(log, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
        with os.fdopen(fd, "wb") as stream:
            process = subprocess.Popen(command, cwd=self.output, env=env or self.env,
                                       stdout=stream, stderr=subprocess.STDOUT, start_new_session=True)
        self.children.append(process)
        return process

    def command(self, name: str, command: list[str], env=None, timeout=180):
        process = self.spawn(name, command, env)
        try:
            result = process.wait(timeout=timeout)
        except subprocess.TimeoutExpired:
            stop_group(process)
            raise Refused("CHILD_TIMEOUT") from None
        if result != 0:
            raise Refused("CHILD_FAILED")

    def listening_evidence(self, port: int, marker: Path | None, name: str | None) -> bool:
        if marker is not None:
            if not marker.exists():
                return False
            if private_json(marker) != {"run": self.run_id, "port": port}:
                raise Refused("READY_MARKER_NOT_OWNED")
            return True
        if name not in {"plm", "web"}:
            raise Refused("LISTEN_EVIDENCE_REQUIRED")
        text = re.sub(r"\x1b\[[0-9;]*m", "", private_text(self.logs[name]))
        origin = re.escape(f"http://127.0.0.1:{port}")
        prefix = r"Uvicorn running on\s+" if name == "plm" else r"Local:\s+"
        return re.search(prefix + origin + r"(?:/|\s|$)", text) is not None

    def ready(self, process, port: int, path: str, *, marker=None, name=None):
        opener = build_opener(ProxyHandler({}), NoRedirect())
        deadline = time.monotonic() + 120
        while time.monotonic() < deadline:
            if process.poll() is not None:
                raise Refused("SERVICE_EXITED")
            if not self.listening_evidence(port, marker, name):
                time.sleep(0.25)
                continue
            try:
                # Redirects must never turn a loopback readiness probe into an external request.
                with opener.open(f"http://127.0.0.1:{port}{path}", timeout=1) as response:
                    if response.geturl().split("/", 3)[:3] != ["http:", "", f"127.0.0.1:{port}"]:
                        raise Refused("HEALTH_REDIRECT_REFUSED")
                    if response.status == 200:
                        return
            except OSError:
                pass
            time.sleep(0.25)
        raise Refused("SERVICE_TIMEOUT")

    def cleanup(self) -> bool:
        ok = True
        for child in reversed(self.children):
            try:
                stop_group(child)
            except (OSError, Refused, subprocess.TimeoutExpired):
                ok = False
        if self.pg_started:
            if not owned_cluster(self.output, self.output / "pgdata", self.run_id):
                return False
            try:
                self.command("pg-stop", [str(self.pg_bin / "pg_ctl"), "-D", str(self.output / "pgdata"),
                                        "-m", "immediate", "-w", "stop"], timeout=30)
            except (OSError, Refused):
                ok = False
        return ok


def executable(path: Path) -> Path:
    # Resolving a venv/bin/python symlink changes sys.prefix and silently loses
    # its installed packages. Validate the target, execute the caller's venv path.
    result = path.expanduser().absolute()
    if not result.resolve(strict=True).is_file() or not os.access(result, os.X_OK):
        raise Refused("EXECUTABLE_REQUIRED")
    return result


def local_web_dependencies(repo: Path, output: Path) -> None:
    farm = output / "node_modules"
    farm.mkdir(mode=0o700)
    # The generated Vite config resolves its plugins through this farm. Vite's own
    # writable dependency cache is separate; original node_modules is never mutated.
    for entry in (repo / "apps/web/node_modules").iterdir():
        if not entry.name.startswith("."):
            (farm / entry.name).symlink_to(entry.resolve(), target_is_directory=entry.is_dir())


def prepare_web(runtime: Runtime, repo: Path, node: Path, vite: Path, api_port: int, web_port: int,
                production: bool) -> tuple[list[str], dict[str, str]]:
    output = runtime.output
    local_web_dependencies(repo, output)
    config = output / "vite.config.mjs"
    private_write(config, "import original from " + json.dumps(str(repo / "apps/web/vite.config.ts")) + ";\n"
                  + "export default async env => { const config = typeof original === 'function' ? await original(env) : original; return { ...config, cacheDir: "
                  + json.dumps(str(output / "web-cache")) + ", server: { ...config.server, host: '127.0.0.1' } } };\n")
    env = {**runtime.env, "METASHEET_ENV_DIR": str(output / "frontend-env")}
    command = [str(node), str(vite)]
    project = [str(repo / "apps/web"), "--config", str(config)]
    if production:
        # Build fresh with same-origin API paths. Only the local preview server
        # needs to know where to proxy requests. Never serve a prior dist.
        bundle = output / "web-dist"
        bundle.mkdir(mode=0o700)
        project.extend(["--outDir", str(bundle)])
        runtime.command("build-web", [str(node), "--max-old-space-size=4096", str(vite), "build", *project],
                        env, timeout=300)
        if not (bundle / "index.html").is_file():
            raise Refused("WEB_BUILD_MISSING")
        command.append("preview")
    return [*command, *project, "--host", "127.0.0.1", "--port", str(web_port), "--strictPort"], {
        **env, "VITE_API_URL": f"http://127.0.0.1:{api_port}", "VITE_PORT": str(web_port),
    }


def run(args) -> int:
    if os.name != "posix":
        raise Refused("POSIX_REQUIRED")
    repo = args.repo_root.resolve(strict=True)
    plm_root = args.plm_root.resolve(strict=True)
    python = executable(args.plm_python)
    pg_bin = args.pg_bin.resolve(strict=True)
    for name in ["initdb", "pg_ctl", "createdb"]:
        executable(pg_bin / name)
    node = executable(args.node or Path(shutil.which("node", path="/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin") or "/missing-node"))
    scripts = repo / "scripts/ops"
    tsx = repo / "packages/core-backend/node_modules/tsx/dist/cli.mjs"
    vite = repo / "apps/web/node_modules/vite/bin/vite.js"
    for path in [tsx, vite, scripts / "seed_qian_plm_review_fixture.py", scripts / "qian-cross-system-fixture.mjs",
                 scripts / "qian-cross-system-browser.mjs", scripts / "qian-cross-system-pull.mjs", plm_root / "src/yuantus/api/app.py"]:
        if not path.is_file():
            raise Refused("RUNTIME_INPUT_MISSING")
    ports = reserve_ports([args.pg_port, args.plm_port, args.api_port, args.web_port])
    pg_port, plm_port, api_port, web_port = ports
    output = new_output(args.output_dir, repo)
    run_id = secrets.token_hex(12)
    private_write(output / "owner.json", json.dumps({"kind": "qian-g4-runtime", "run": run_id}))
    for name in ["tmp", "socket", "frontend-env"]:
        (output / name).mkdir(mode=0o700)
    private_write(output / ".env", "")
    env = base_environment(output, node, python, pg_bin)
    runtime = Runtime(output, pg_bin, env, run_id)
    ok, code, stage, counts, restricted_status = False, "RUN_FAILED", "prepare", {}, None
    pull_attempted = pull_verified = False
    try:
        if args.production_web:
            stage = "build-web"
            emit(stage)
        web_command, web_env = prepare_web(runtime, repo, node, vite, api_port, web_port, args.production_web)
        stage = "postgres"
        emit(stage)
        database_name = "qian_g4_" + run_id
        password_file, database = postgres_auth(output, pg_port, database_name)
        runtime.command("initdb", [str(pg_bin / "initdb"), "-D", str(output / "pgdata"), "--auth-local=trust",
                                  "--auth-host=scram-sha-256", "--pwfile", str(password_file), "-U", "qian_g4", "--no-locale", "-E", "UTF8"])
        options = shlex.join(["-h", "127.0.0.1", "-p", str(pg_port), "-k", str(output / "socket")])
        runtime.pg_started = True  # Even a partially successful pg_ctl start owns only this new PGDATA.
        runtime.command("pg-start", [str(pg_bin / "pg_ctl"), "-D", str(output / "pgdata"), "-l", str(output / "postgres.private.log"), "-o", options, "-w", "start"])
        runtime.command("createdb", [str(pg_bin / "createdb"), "-h", str(output / "socket"), "-p", str(pg_port), "-U", "qian_g4", database_name])
        private_write(output / "pg-url.private", database + "\n")
        stage = "migrate"
        emit(stage)
        runtime.command("migrate", [str(node), str(tsx), str(repo / "packages/core-backend/src/db/migrate.ts")],
                        {**env, "DATABASE_URL": database, "DB_SSL": "false", "MIGRATION_EXCLUDE": EXCLUDES,
                         "DOTENV_CONFIG_PATH": str(output / ".env")}, timeout=600)
        stage = "seed"
        emit(stage)
        plm_dir = output / "plm-fixture"
        sqlite = plm_dir / "demo.sqlite"
        runtime.command("seed-plm", [str(python), str(scripts / "seed_qian_plm_review_fixture.py"), "--plm-root", str(plm_root),
                                    "--output-dir", str(plm_dir), "--sqlite-path", str(sqlite)])
        plm_manifest, core_manifest = plm_dir / "manifest.json", output / "metasheet-seed.json"
        browser_manifest = output / "metasheet-manifest.json"
        runtime.command("seed-core", [str(node), str(scripts / "qian-cross-system-fixture.mjs"), "--pg-url-file", str(output / "pg-url.private"),
                                     "--plm-manifest", str(plm_manifest), "--output", str(core_manifest)])
        plm, core = private_json(plm_manifest), private_json(core_manifest)
        plm_env = runtime_environment(plm, "plm", database, sqlite)
        core_env = runtime_environment(core, "core", database, sqlite)
        stage = "services"
        emit(stage)
        plm_process = runtime.spawn("plm", [str(python), "-m", "uvicorn", "yuantus.api.app:create_app", "--factory", "--host", "127.0.0.1", "--port", str(plm_port)], {
            **env, **plm_env, "PYTHONPATH": str(plm_root / "src"),
            "YUANTUS_QIAN_STOCK_REVIEW_BINDINGS": json.dumps(plm["plmBindings"], ensure_ascii=False),
            "YUANTUS_QIAN_STOCK_REVIEW_URL": f"http://127.0.0.1:{web_port}/stock-prep",
        })
        launcher = output / "start-core.ts"
        marker = output / "core-ready.private.json"
        private_write(launcher, "import { writeFileSync } from 'node:fs'\nimport { MetaSheetServer } from " + json.dumps(str(repo / "packages/core-backend/src/index.ts")) + "\n"
                      + "const server = new MetaSheetServer(" + json.dumps({"host": "127.0.0.1", "port": api_port,
                                                                 "pluginDirs": [str(repo / "plugins/plugin-integration-core")]}) + ")\n"
                      + "server.start().then(() => writeFileSync(" + json.dumps(str(marker)) + ", "
                      + json.dumps(json.dumps({"run": run_id, "port": api_port}))
                      + ", { mode: 0o600, flag: 'wx' })).catch(() => { console.error('CORE_START_FAILED'); process.exitCode = 1 })\n")
        core_process = runtime.spawn("core", [str(node), str(tsx), str(launcher)], {
            **env, **core_env, "HOST": "127.0.0.1", "PORT": str(api_port),
            "NODE_PATH": str(repo / "packages/core-backend/node_modules"),
            "METASHEET_VERSION": json.loads((repo / "package.json").read_text())["version"],
            "DISABLE_WORKFLOW": "true", "DISABLE_EVENT_BUS": "true", "DOTENV_CONFIG_PATH": str(output / ".env"),
        })
        web_process = runtime.spawn("web", web_command, web_env)
        runtime.ready(plm_process, plm_port, "/api/v1/health", name="plm")
        runtime.ready(core_process, api_port, "/health", marker=marker)
        runtime.ready(web_process, web_port, "/", name="web")
        stage = "small-apply"
        emit(stage, services=3)
        pull_attempted = True
        runtime.command("small-apply", [str(node), str(scripts / "qian-cross-system-pull.mjs"),
                        "--metasheet-api-url", f"http://127.0.0.1:{api_port}", "--seed-manifest", str(core_manifest),
                        "--output", str(browser_manifest)], timeout=180)
        counts = verified_writer_counts(private_json(runtime.logs["small-apply"]))
        pull_verified = True
        stage = "browser"
        emit(stage, services=3)
        runtime.command("browser", [str(node), str(scripts / "qian-cross-system-browser.mjs"),
                                   "--plm-url", f"http://127.0.0.1:{plm_port}", "--metasheet-url", f"http://127.0.0.1:{web_port}",
                                   "--metasheet-api-url", f"http://127.0.0.1:{api_port}", "--plm-manifest", str(plm_manifest), "--metasheet-manifest", str(browser_manifest)], timeout=300)
        browser_report = private_json(runtime.logs["browser"])
        counts = {**counts, **verified_browser_counts(browser_report)}
        restricted_status = browser_report["restrictedPreviewStatus"]
        ok, code = True, "PASSED"
    except Refused as error:
        code = str(error)
    except (Exception, KeyboardInterrupt):
        code = "LOCAL_RUNTIME_FAILED"
    finally:
        # A second interrupt must not abandon the remaining owned services mid-cleanup.
        signal.signal(signal.SIGTERM, signal.SIG_IGN)
        signal.signal(signal.SIGINT, signal.SIG_IGN)
        cleanup = runtime.cleanup()
        report = {"ok": ok and cleanup, "stage": stage, "code": code if cleanup else "CLEANUP_FAILED",
                  "servicesStopped": cleanup, "counts": counts, "restrictedPreviewStatus": restricted_status, "receiptBoundary": BOUNDARY,
                  "customerSourceAccess": False, "enterpriseModelCovered": False, "sourcePullAttempted": pull_attempted,
                  "sourcePullExecuted": True if pull_verified else None if pull_attempted else False,
                  "sourcePullVerified": pull_verified, "replacementSimulation": ok}
        if args.production_web:
            report["webMode"] = "production-preview"
        private_write(output / "report.json", json.dumps(report) + "\n")
        print(json.dumps(report), flush=True)
    return 0 if report["ok"] else 1


def main(argv=None) -> int:
    parser = Parser(description=__doc__)
    for name in ["plm-root", "plm-python", "pg-bin", "output-dir"]:
        parser.add_argument("--" + name, type=Path, required=True)
    parser.add_argument("--repo-root", type=Path, default=Path(__file__).resolve().parents[2])
    parser.add_argument("--node", type=Path)
    parser.add_argument("--production-web", action="store_true",
                        help="Build a fresh frontend in the private output directory and run the same checks on Vite preview.")
    for name in ["pg-port", "plm-port", "api-port", "web-port"]:
        parser.add_argument("--" + name, type=port_value)
    previous = os.umask(0o077)
    previous_term = signal.getsignal(signal.SIGTERM)
    previous_int = signal.getsignal(signal.SIGINT)
    def interrupted(_signum, _frame):
        raise Refused("INTERRUPTED")
    signal.signal(signal.SIGTERM, interrupted)
    signal.signal(signal.SIGINT, interrupted)
    try:
        return run(parser.parse_args(argv))
    except Refused as error:
        print(json.dumps({"ok": False, "code": str(error)}))
        return 2
    except (OSError, ValueError):
        print(json.dumps({"ok": False, "code": "INVALID_LOCAL_INPUT"}))
        return 2
    finally:
        signal.signal(signal.SIGTERM, previous_term)
        signal.signal(signal.SIGINT, previous_int)
        os.umask(previous)


if __name__ == "__main__":
    raise SystemExit(main())
