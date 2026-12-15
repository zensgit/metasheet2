"""Real disposable SQLite tests; no service or provider is started."""
from __future__ import annotations

import importlib.util
import json
from pathlib import Path
import sqlite3
import stat
import subprocess
import sys
import tempfile
import unittest

SCRIPT = next(path for path in [Path(__file__).with_name("seed_qian_plm_review_fixture.py"),
                               Path(__file__).with_name("seed_qian_stock_review_fixture.py")] if path.is_file()).resolve()
PLM_ROOT = SCRIPT.parent.parent
if "--plm-root" in sys.argv:
    argument_index = sys.argv.index("--plm-root")
    PLM_ROOT = Path(sys.argv[argument_index + 1]).resolve()
    del sys.argv[argument_index:argument_index + 2]
spec = importlib.util.spec_from_file_location("qian_fixture_seed", SCRIPT)
seed = importlib.util.module_from_spec(spec)
spec.loader.exec_module(seed)


class QianFixtureSeedTest(unittest.TestCase):
    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory(prefix="qian-seed-test-", dir="/tmp")
        self.directory = Path(self.temporary.name)

    def tearDown(self):
        self.temporary.cleanup()

    def run_seed(self, name="fixture", env=None, cwd=None):
        output = self.directory / name
        result = subprocess.run([sys.executable, str(SCRIPT), "--plm-root", str(PLM_ROOT), "--output-dir", str(output),
                                 "--sqlite-path", str(output / "plm.sqlite")],
                                env={} if env is None else env, cwd=cwd or self.directory,
                                capture_output=True, text=True, timeout=30, check=False)
        return result, output

    def test_real_baselines_identities_and_private_output(self):
        result, output = self.run_seed()
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertEqual(json.loads(result.stdout), {"status": "ready", "counts": {"accounts": 3, "baselines": 2, "positions": 2}})
        manifest = json.loads((output / "manifest.json").read_text())
        self.assertEqual(manifest["verified"], {"realFrozenBaselines": 2, "changedPositions": 2, "restrictedComparisonRefused": True})
        self.assertTrue(manifest["synthetic"])
        self.assertEqual(len(manifest["positions"]), 2)
        self.assertEqual(len({p["lineId"] for p in manifest["positions"]}), 2)
        self.assertEqual(len({p["lineConfig"] for p in manifest["positions"]}), 2)
        self.assertEqual(len({p["childId"] for p in manifest["positions"]}), 1)
        self.assertEqual(stat.S_IMODE(output.stat().st_mode), 0o700)
        for name in ["manifest.json", "seed-input.json", "plm.sqlite", "seed.log"]:
            self.assertEqual(stat.S_IMODE((output / name).stat().st_mode), 0o600)
        for account in manifest["accounts"].values():
            self.assertGreaterEqual(len(account["password"]), 24)
            self.assertTrue(account["password"] not in result.stdout + result.stderr, "PRIVATE_VALUE_IN_STDOUT")
        with sqlite3.connect(output / "plm.sqlite") as db:
            baselines = db.execute("SELECT id,is_locked,snapshot FROM meta_baselines ORDER BY name").fetchall()
            self.assertEqual(len(baselines), 2)
            self.assertEqual([row[1] for row in baselines], [1, 1])
            for row, qty in zip(baselines, [2, 3]):
                children = json.loads(row[2])["children"]
                self.assertEqual(len(children), 2)
                self.assertEqual([entry["relationship"]["properties"]["quantity"] for entry in children], [qty, qty])
                self.assertEqual(len({entry["child"]["drawing_number"] for entry in children}), 1)
            self.assertEqual(db.execute("SELECT COUNT(*) FROM auth_users WHERE is_superuser=0").fetchone()[0], 2)

    def test_rejects_existing_directory_and_keeps_database_unchanged(self):
        output = self.directory / "fixture"
        output.mkdir()
        database = output / "plm.sqlite"
        database.write_bytes(b"synthetic-existing-database-sentinel")
        result, _ = self.run_seed()
        self.assertEqual(result.returncode, 2)
        self.assertEqual(json.loads(result.stdout), {"status": "refused", "code": "OUTPUT_EXISTS"})
        self.assertEqual(database.read_bytes(), b"synthetic-existing-database-sentinel")

    def test_rejects_database_outside_the_new_directory(self):
        output = self.directory / "fixture"
        with self.assertRaisesRegex(ValueError, "SQLITE_OUTSIDE_NEW_OUTPUT"):
            seed.prepare(output, self.directory / "outside.sqlite")
        self.assertFalse(output.exists())

    def test_rejects_invalid_source_root_before_creating_output(self):
        output = self.directory / "fixture"
        result = subprocess.run([sys.executable, str(SCRIPT), "--plm-root", str(self.directory / "missing-source"),
            "--output-dir", str(output), "--sqlite-path", str(output / "plm.sqlite")],
            env={}, cwd=self.directory, capture_output=True, text=True, timeout=10, check=False)
        self.assertEqual(result.returncode, 2)
        self.assertEqual(json.loads(result.stdout), {"status": "refused", "code": "PLM_ROOT_INVALID"})
        self.assertFalse(output.exists())

    def test_rejects_dangling_output_symlink(self):
        output = self.directory / "fixture"
        output.symlink_to(self.directory / "elsewhere")
        with self.assertRaisesRegex(ValueError, "OUTPUT_SYMLINK"):
            seed.prepare(output, output / "plm.sqlite")
        self.assertFalse((self.directory / "elsewhere").exists())

    def test_ignores_inherited_database_settings_and_cwd_dotenv(self):
        sentinel = self.directory / "never-touch.sqlite"
        sentinel.write_bytes(b"unrelated-synthetic-database")
        (self.directory / ".env").write_text("YUANTUS_DATABASE_URL=sqlite:///" + str(sentinel) + "\n")
        result, output = self.run_seed(env={"YUANTUS_DATABASE_URL": "sqlite:///" + str(sentinel),
            "YUANTUS_IDENTITY_DATABASE_URL": "sqlite:///" + str(sentinel),
            "YUANTUS_JWT_SECRET_KEY": "NEVER-INHERIT-THIS-SYNTHETIC-SECRET"}, cwd=self.directory)
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertEqual(sentinel.read_bytes(), b"unrelated-synthetic-database")
        manifest = (output / "manifest.json").read_text()
        self.assertTrue("NEVER-INHERIT" not in manifest, "INHERITED_SECRET_IN_MANIFEST")
        self.assertTrue(str(sentinel) not in manifest, "INHERITED_DATABASE_IN_MANIFEST")

    def test_new_directories_receive_new_credentials_and_review_keys(self):
        first, first_output = self.run_seed("one")
        second, second_output = self.run_seed("two")
        self.assertEqual((first.returncode, second.returncode), (0, 0))
        one = json.loads((first_output / "manifest.json").read_text())
        two = json.loads((second_output / "manifest.json").read_text())
        self.assertTrue(one["accounts"]["purchaser"]["password"] != two["accounts"]["purchaser"]["password"], "CREDENTIAL_REUSED")
        self.assertTrue(one["positions"][0]["reviewKey"] != two["positions"][0]["reviewKey"], "REVIEW_KEY_REUSED")
        self.assertTrue(one["runtime"]["YUANTUS_JWT_SECRET_KEY"] != two["runtime"]["YUANTUS_JWT_SECRET_KEY"], "SIGNING_KEY_REUSED")


if __name__ == "__main__":
    unittest.main()
