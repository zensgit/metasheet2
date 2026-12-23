"""Pure lifecycle/argument guards. No services, databases or sockets are started."""
import importlib.util
import json
import os
import re
from pathlib import Path
import signal
import subprocess
import tempfile
import unittest
import venv
from unittest.mock import Mock, patch


spec = importlib.util.spec_from_file_location("qian_runtime", Path(__file__).with_name("qian-cross-system-runtime.py"))
runtime = importlib.util.module_from_spec(spec)
spec.loader.exec_module(runtime)


class RuntimeGuards(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.parent = Path(self.temp.name)

    def tearDown(self):
        self.temp.cleanup()

    def output(self):
        output = runtime.new_output(self.parent / "owned", self.parent)
        runtime.private_write(output / "owner.json", json.dumps({"kind": "qian-g4-runtime", "run": "synthetic-run"}))
        return output

    def test_output_must_be_new_and_symlinks_are_never_reused(self):
        previous = self.parent / "existing"
        previous.mkdir()
        witness = previous / "keep"
        witness.write_text("preserve")
        for path in [previous, self.parent / "link"]:
            if path != previous:
                path.symlink_to(previous, target_is_directory=True)
            with self.assertRaises(runtime.Refused):
                runtime.new_output(path, self.parent)
        self.assertEqual(witness.read_text(), "preserve")
        self.assertEqual(runtime.new_output(self.parent / "fresh", self.parent).stat().st_mode & 0o777, 0o700)

    def test_web_public_directory_cannot_contain_the_runtime_or_build(self):
        public = self.parent / "apps/web/public"
        public.parent.mkdir(parents=True)
        with self.assertRaisesRegex(runtime.Refused, "OUTPUT_INSIDE_PUBLIC"):
            runtime.new_output(public, self.parent)
        public.mkdir()
        alias = self.parent / "alias"
        alias.symlink_to(public, target_is_directory=True)
        for target in (public / "run", alias / "run"):
            with self.assertRaisesRegex(runtime.Refused, "OUTPUT_INSIDE_PUBLIC"):
                runtime.new_output(target, self.parent)
            self.assertFalse(target.exists())

    def test_private_files_are_exclusive_and_symlink_reads_are_refused(self):
        output = self.output()
        target = output / "private.json"
        runtime.private_write(target, "{}")
        self.assertEqual(target.stat().st_mode & 0o777, 0o600)
        with self.assertRaises(FileExistsError):
            runtime.private_write(target, "changed")
        link = output / "alias.json"
        link.symlink_to(target)
        with self.assertRaises(OSError):
            runtime.private_json(link)
        target.chmod(0o644)
        with self.assertRaises(runtime.Refused):
            runtime.private_json(target)

    def test_no_application_proxy_debug_or_database_environment_is_inherited(self):
        with patch.dict(os.environ, {"DATABASE_URL": "untrusted", "HTTPS_PROXY": "untrusted", "DEBUG": "*", "NODE_OPTIONS": "untrusted", "MULTITABLE_AI_ENABLED": "1"}):
            env = runtime.base_environment(self.parent, Path("/local/node"), Path("/python/bin/python"), Path("/postgres/bin"))
        self.assertTrue({"HOME", "PATH", "TMPDIR"}.issubset(env))
        self.assertTrue({"DATABASE_URL", "HTTPS_PROXY", "DEBUG", "NODE_OPTIONS", "MULTITABLE_AI_ENABLED"}.isdisjoint(env))
        self.assertEqual(env["TMPDIR"], str(self.parent / "tmp"))

    def web_fixture(self):
        output = self.output()
        repo = self.parent / "project"
        (repo / "apps/web/node_modules").mkdir(parents=True)
        context = runtime.Runtime(output, self.parent / "pg", {"PATH": "local"}, "synthetic-run")
        context.command = Mock()
        return context, (context, repo, Path("/local/node"), Path("/local/vite.js"), 23456, 23457)

    def test_default_web_server_does_not_build_or_use_a_previous_dist(self):
        context, inputs = self.web_fixture()
        args, env = runtime.prepare_web(*inputs, production=False)
        context.command.assert_not_called()
        self.assertNotIn("preview", args)
        self.assertNotIn("--outDir", args)
        self.assertEqual(args[-5:], ["--host", "127.0.0.1", "--port", "23457", "--strictPort"])
        self.assertEqual(env["VITE_API_URL"], "http://127.0.0.1:23456")

    def test_preview_serves_this_runs_build_with_the_same_isolated_environment(self):
        context, inputs = self.web_fixture()
        bundle = context.output / "web-dist"

        def build(label, args, env, timeout):
            self.assertEqual(label, "build-web")
            self.assertIn("build", args)
            self.assertEqual(args[args.index("--outDir") + 1], str(bundle))
            self.assertEqual(env, {**context.env, "METASHEET_ENV_DIR": str(context.output / "frontend-env")})
            self.assertEqual(bundle.stat().st_mode & 0o777, 0o700)
            (bundle / "index.html").write_text("synthetic")

        context.command.side_effect = build
        args, env = runtime.prepare_web(*inputs, production=True)
        context.command.assert_called_once()
        self.assertEqual(args[2], "preview")
        self.assertEqual(args[args.index("--outDir") + 1], str(bundle))
        self.assertEqual(args[-5:], ["--host", "127.0.0.1", "--port", "23457", "--strictPort"])
        self.assertEqual(env["VITE_API_URL"], "http://127.0.0.1:23456")

    def test_an_empty_build_cannot_fall_back_to_the_project_dist(self):
        context, inputs = self.web_fixture()
        prior = inputs[1] / "apps/web/dist"
        prior.mkdir()
        (prior / "index.html").write_text("old")
        with self.assertRaisesRegex(runtime.Refused, "WEB_BUILD_MISSING"):
            runtime.prepare_web(*inputs, production=True)
        self.assertEqual((prior / "index.html").read_text(), "old")

    def test_postgres_tcp_credentials_are_random_and_private(self):
        output = self.output()
        password_file, database = runtime.postgres_auth(output, 23456, "qian_g4_0123456789abcdef")
        password = password_file.read_text().strip()
        self.assertTrue(re.fullmatch(r"[0-9a-f]{64}", password) is not None, "INVALID_FIXTURE_PASSWORD_SHAPE")
        self.assertEqual(password_file.stat().st_mode & 0o777, 0o600)
        self.assertTrue(database == f"postgresql://qian_g4:{password}@127.0.0.1:23456/qian_g4_0123456789abcdef", "INVALID_FIXTURE_DATABASE_BINDING")

    def test_manifest_runtime_cannot_replace_database_or_enable_models(self):
        values = dict.fromkeys(runtime.CORE_KEYS, "synthetic")
        values.update({"DATABASE_URL": "owned-loopback-database", "DB_SSL": "false", "NODE_ENV": "production", "SECRET_PROVIDER": "env",
                       "BUSINESS_ASSISTANT_ENABLED": "true", "STOCK_PREP_BOARD_ASSISTANT_ENABLED": "true",
                       "MULTITABLE_STOCK_PREP_PROJECT_SHEETS_ENABLED": "true", "MULTITABLE_AI_ENABLED": "0",
                       "RBAC_BYPASS": "false", "RBAC_OPTIONAL": "0", "RBAC_TOKEN_TRUST": "false",
                       "STOCK_PREP_SANDBOX_MODE": "true",
                       "STOCK_PREP_SANDBOX_TARGET_OBJECT_IDS": "plm_stock_preparation_sandbox_p_5c6e86e7b21c858cc8674a6e",
                       "ENCRYPTION_KEY": "a" * 64, "ENCRYPTION_SALT": "b" * 48})
        manifest = {"synthetic": True, "tenantId": "synthetic-tenant", "projectNo": "QIAN-SYN-0000000000000000",
                    "receiptBoundary": runtime.BOUNDARY, "runtime": values}
        self.assertTrue(runtime.runtime_environment(manifest, "core", values["DATABASE_URL"], self.parent / "new.sqlite") == values,
                        "SYNTHETIC_RUNTIME_REJECTED")
        for change in [{"DATABASE_URL": "other-database"}, {"MULTITABLE_AI_ENABLED": "1"}, {"NODE_OPTIONS": "untrusted"},
                       {"RBAC_BYPASS": "true"}, {"STOCK_PREP_SANDBOX_MODE": "false"},
                       {"STOCK_PREP_SANDBOX_TARGET_OBJECT_IDS": "plm_stock_preparation_main"},
                       {"STOCK_PREP_SANDBOX_TARGET_OBJECT_IDS": values["STOCK_PREP_SANDBOX_TARGET_OBJECT_IDS"] + ",other"},
                       {"STOCK_PREP_APPLY_PRODUCTION": "true"}, {"ENCRYPTION_KEY": "caller-key"},
                       {"ENCRYPTION_SALT": "caller-salt"}]:
            altered = {**manifest, "runtime": {**values, **change}}
            with self.assertRaises(runtime.Refused):
                runtime.runtime_environment(altered, "core", values["DATABASE_URL"], self.parent / "new.sqlite")
        for change in [{"tenantId": "other-tenant"}, {"projectNo": "QIAN-SYN-1111111111111111"}, {"synthetic": False}]:
            with self.assertRaises(runtime.Refused):
                runtime.runtime_environment({**manifest, **change}, "core", values["DATABASE_URL"], self.parent / "new.sqlite")

    def test_cluster_cleanup_requires_private_matching_owner_and_exact_pgdata(self):
        output = self.output()
        data = output / "pgdata"
        data.mkdir()
        self.assertTrue(runtime.owned_cluster(output, data, "synthetic-run"))
        self.assertFalse(runtime.owned_cluster(output, data, "another-run"))
        self.assertFalse(runtime.owned_cluster(output, self.parent / "unrelated", "synthetic-run"))
        data.rmdir()
        data.symlink_to(self.parent, target_is_directory=True)
        self.assertFalse(runtime.owned_cluster(output, data, "synthetic-run"))
        context = runtime.Runtime(output, Path("/postgres/bin"), {}, "synthetic-run")
        context.pg_started = True
        context.command = Mock()
        self.assertFalse(context.cleanup())
        context.command.assert_not_called()

    def test_cleanup_only_stops_owned_children_and_owned_cluster(self):
        output = self.output()
        (output / "pgdata").mkdir()
        context = runtime.Runtime(output, Path("/postgres/bin"), {}, "synthetic-run")
        first, second = Mock(), Mock()
        context.children = [first, second]
        context.pg_started = True
        context.command = Mock()
        with patch.object(runtime, "stop_group") as stop:
            self.assertTrue(context.cleanup())
        self.assertEqual([call.args[0] for call in stop.call_args_list], [second, first])
        args = context.command.call_args.args[1]
        self.assertEqual(args[args.index("-D") + 1], str(output / "pgdata"))

    def test_process_group_guard_refuses_foreign_groups_and_does_not_signal_exited_children(self):
        process = Mock(pid=12345)
        process.poll.return_value = None
        with patch.object(os, "getpgid", return_value=22222), patch.object(os, "killpg") as kill:
            with self.assertRaises(runtime.Refused):
                runtime.stop_group(process)
            kill.assert_not_called()
        process.poll.return_value = 0
        with patch.object(os, "killpg") as kill:
            runtime.stop_group(process)
            kill.assert_not_called()

    def test_health_probe_cannot_follow_redirects(self):
        with self.assertRaises(runtime.Refused):
            runtime.NoRedirect().redirect_request(None, None, 302, "redirect", {}, "http://example.invalid/")

    def test_argument_ports_refuse_privileged_out_of_range_and_non_numeric_values(self):
        for value in ["0", "80", "65536", "not-a-port", "127.0.0.1"]:
            with self.assertRaises(runtime.Refused):
                runtime.port_value(value)
        self.assertEqual(runtime.port_value("23456"), 23456)

    def test_browser_counts_must_come_from_a_successful_bounded_report(self):
        counts = {"frozenComparisons": 2, "positionLinks": 2, "singleItemPreviews": 2, "reviewTables": 2, "reviewedSources": 2,
                  "restrictedComparisons": 1, "restrictedPositionReads": 1, "restrictedPreviews": 1,
                  "sourceRevocations": 1, "receiptReplacements": 1, "stalePendingDrafts": 1,
                  "boardAnswers": 2, "purchaserViewCounts": 2, "restrictedViewCounts": 1,
                  "purchaseGridRows": 3, "purchaseMatches": 1, "purchaseTables": 1,
                  "purchaseContextReads": 4, "followUpContextReads": 3,
                  "purchaseEditsPersisted": 1, "purchaseOverdueRows": 1,
                  "purchaseSources": 1, "purchaseRowsUnchanged": 3}
        report = {"ok": True, "receiptBoundary": runtime.BOUNDARY, "restrictedPreviewStatus": 403,
                  "replacementSimulation": True, "counts": counts}
        self.assertEqual(runtime.verified_browser_counts(report), counts)
        for key in ("purchaseGridRows", "purchaseMatches", "purchaseTables",
                    "purchaseContextReads", "followUpContextReads",
                    "purchaseEditsPersisted", "purchaseOverdueRows", "purchaseSources", "purchaseRowsUnchanged"):
            with self.subTest(key=key, missing=True), self.assertRaises(runtime.Refused):
                runtime.verified_browser_counts({**report, "counts": {k: v for k, v in counts.items() if k != key}})
            for invalid in [0, True, counts[key] - 1, counts[key] + 1]:
                with self.subTest(key=key, invalid=invalid), self.assertRaises(runtime.Refused):
                    runtime.verified_browser_counts({**report, "counts": {**counts, key: invalid}})
        self.assertEqual(runtime.verified_browser_counts({**report, "restrictedPreviewStatus": 404}), counts)
        for change in [{"ok": False}, {"receiptBoundary": "unverified"}, {"counts": {}},
                       {"counts": {**counts, "boardAnswers": 1}}, {"counts": {**counts, "purchaserViewCounts": 0}},
                       {"counts": {**counts, "restrictedViewCounts": True}},
                       {"counts": {key: value for key, value in counts.items() if key != "restrictedViewCounts"}},
                       {"counts": {**counts, "positionLinks": True}}, {"counts": {**counts, "positionLinks": 1}},
                       {"counts": {**counts, "sourceRevocations": 2}}, {"counts": {**counts, "extra": 1}},
                       {"restrictedPreviewStatus": 200}, {"restrictedPreviewStatus": 403.0}, {"restrictedPreviewStatus": None},
                       {"replacementSimulation": False}, {"replacementSimulation": None}]:
            with self.assertRaises(runtime.Refused):
                runtime.verified_browser_counts({**report, **change})

    def test_writer_evidence_requires_first_apply_and_a_stable_zero_write_retry(self):
        counts = {"writerRows": 3, "writerPositions": 2, "successfulApplies": 2, "retryWrites": 0, "stableReceipts": 2}
        report = {"ok": True, "receiptBoundary": runtime.BOUNDARY, "counts": counts}
        self.assertEqual(runtime.verified_writer_counts(report), counts)
        for change in [{"ok": False}, {"receiptBoundary": "PRESEEDED_SMALL_APPLY_RECEIPT_SOURCE_PULL_NOT_RUN"},
                       {"counts": {}}, {"counts": {**counts, "writerRows": 2}},
                       {"counts": {**counts, "successfulApplies": 1}}, {"counts": {**counts, "retryWrites": 1}},
                       {"counts": {**counts, "retryWrites": False}}, {"counts": {**counts, "stableReceipts": 1}},
                       {"counts": {**counts, "extra": 1}}]:
            with self.assertRaises(runtime.Refused):
                runtime.verified_writer_counts({**report, **change})

    def test_executable_preserves_real_virtualenv_identity_through_a_symlink(self):
        directory = self.parent / "venv"
        venv.EnvBuilder(with_pip=False, symlinks=True).create(directory)
        python = directory / "bin/python"
        alias = directory / "bin/qian-python"
        alias.symlink_to(python)
        selected = runtime.executable(alias)
        self.assertEqual(selected, alias.absolute())
        self.assertNotEqual(selected, alias.resolve())
        child = subprocess.run([str(selected), "-I", "-c", "import json,sys; print(json.dumps([sys.prefix,sys.base_prefix]))"],
                               env={}, capture_output=True, text=True, check=True, timeout=20)
        prefix, base_prefix = json.loads(child.stdout)
        self.assertEqual(Path(prefix).resolve(), directory.resolve())
        self.assertNotEqual(prefix, base_prefix)

    def test_missing_ready_marker_prevents_health_requests(self):
        output = self.output()
        context = runtime.Runtime(output, Path("/postgres/bin"), {}, "synthetic-run")
        process = Mock()
        process.poll.side_effect = [None, 0]
        opener = Mock()
        with patch.object(runtime, "build_opener", return_value=opener), patch.object(runtime.time, "sleep"):
            with self.assertRaises(runtime.Refused):
                context.ready(process, 23456, "/health", marker=output / "missing.json")
        opener.open.assert_not_called()

    def test_listen_evidence_requires_this_port_and_matching_private_marker(self):
        output = self.output()
        context = runtime.Runtime(output, Path("/postgres/bin"), {}, "synthetic-run")
        for name, line in [("plm", "INFO: Uvicorn running on http://127.0.0.1:23456 (Press CTRL+C to quit)"),
                           ("web", "  ➜  Local:   http://127.0.0.1:23456/")]:
            log = output / (name + ".log")
            runtime.private_write(log, line)
            context.logs[name] = log
            self.assertTrue(context.listening_evidence(23456, None, name))
            self.assertFalse(context.listening_evidence(23457, None, name))
        marker = output / "ready.json"
        runtime.private_write(marker, json.dumps({"run": "synthetic-run", "port": 23456}))
        self.assertTrue(context.listening_evidence(23456, marker, None))
        with self.assertRaises(runtime.Refused):
            context.listening_evidence(23457, marker, None)


if __name__ == "__main__":
    unittest.main()
