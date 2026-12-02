"""Preflight for the accepted personal BOM native contract.

The 2026-11-27 pairing ran against yuantus-plm product head
8c0ef62eddb8705eca225fb28f345056ab79095c. That tree has
plm_bom_eco_intent_receipt.py and does not have meta_bom_eco_intent_audit.py.
Domain audits are audit_logs rows with method ECO-INTENT.
"""
from __future__ import annotations

import json
import os
import re
import subprocess
import tempfile
import unittest
from pathlib import Path

HERE = Path(__file__).resolve().parent
REPO = HERE.parents[2]
VERIFY = HERE / 'verify.py'
NATIVE_SERVER = HERE / 'native_server.py'
README = HERE / 'README.md'
WIRE = REPO / 'packages/core-backend/src/services/plm-personal-bom-write-wire.ts'
RECEIPT = 'src/yuantus/meta_engine/models/plm_bom_eco_intent_receipt.py'
ABSENT_AUDIT = 'src/yuantus/meta_engine/models/meta_bom_eco_intent_audit.py'
HISTORICAL_AUDIT_HASH = '43fa6b51817351911edb77a3a7aef3be881472f5de165c9fab3d0fc6d452f525'
HISTORICAL_NATIVE_HEAD = '1f2e36ceaf29536a82f6d6a35f69b22b913be0e4'
HISTORICAL_PROOFS = (
    REPO / 'docs/development/plm-personal-bom-paired-http-verification-20261017.json',
    REPO / 'docs/development/plm-personal-bom-browser-verification-20261017.json',
)
RECEIPT_SENTENCE = (
    'one ECO-INTENT audit log for Auth user 42 in tenant default and org fixture-org'
)
NATIVE_POSTGRES_HELP = (
    "Put the native tenant, identity, and global stores on this run's disposable PostgreSQL cluster"
)
POSTGRES_DATABASES = (
    'yuantus_global',
    'yuantus_identity',
    'yuantus_tenant_default_fixture-org',
)


def _quoted_repo_paths(source: str) -> list[str]:
    return re.findall(r"'((?:packages|apps|src)/[^']+)'", source)


def _git_checkout(path: Path) -> None:
    subprocess.run(['git', 'init'], cwd=path, check=True, capture_output=True, text=True)
    subprocess.run(['git', 'config', 'user.email', 'preflight@example.com'], cwd=path, check=True)
    subprocess.run(['git', 'config', 'user.name', 'preflight'], cwd=path, check=True)
    subprocess.run(
        ['git', '-c', 'commit.gpgsign=false', 'commit', '--allow-empty', '-m', 'fixture'],
        cwd=path,
        check=True,
        capture_output=True,
        text=True,
    )


def _touch(path: Path) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text('fixture\n')


class NativeContractPreflightTest(unittest.TestCase):
    def test_accepted_tree_without_audit_module_passes_preflight(self) -> None:
        proof = self._run(include_receipt=True, include_absent_audit=False)
        self.assertIn('failure', proof)
        self.assertNotIn('meta_bom_eco_intent_audit.py', json.dumps(proof))
        self.assertIn('initdb', proof['failure'])
        native = proof['source_sha256']['native']
        self.assertIn(RECEIPT, native)
        self.assertNotIn(ABSENT_AUDIT, native)

    def test_missing_receipt_module_still_fails_preflight(self) -> None:
        with self.assertRaises(AssertionError) as caught:
            self._run(include_receipt=False, include_absent_audit=True)
        text = str(caught.exception)
        self.assertIn(RECEIPT, text)
        self.assertIn('preflight', text)
        self.assertNotIn('source_sha256', text)

    def test_native_server_reads_eco_intent_audit_log(self) -> None:
        source = NATIVE_SERVER.read_text()
        self.assertNotIn('meta_bom_eco_intent_audit.py', source)
        self.assertNotIn('MetaBomEcoIntentAudit', source)
        self.assertNotIn('auth_subject_id', source)
        self.assertNotIn('rbac_actor_id', source)
        self.assertIn("AuditLog.method=='ECO-INTENT'", source)
        self.assertIn("('tenant', tenant)", source)
        self.assertIn("('identity', identity)", source)
        self.assertIn("('global', business_db.SessionLocal)", source)
        self.assertIn("(row.user_id,row.tenant_id,row.org_id)==(42,'default','fixture-org')", source)

    def test_readme_describes_the_audit_log_row(self) -> None:
        text = README.read_text()
        self.assertIn(RECEIPT_SENTENCE, text)
        self.assertNotIn('RBAC actor 900', text)

    def test_help_lists_the_native_postgres_lane(self) -> None:
        result = subprocess.run(
            ['python3', str(VERIFY), '--help'],
            capture_output=True,
            text=True,
            timeout=15,
            check=False,
        )
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn('--native-postgres', result.stdout)
        self.assertIn(NATIVE_POSTGRES_HELP, ' '.join(result.stdout.split()))

    def test_missing_receipt_still_fails_when_native_postgres_is_requested(self) -> None:
        with self.assertRaises(AssertionError) as caught:
            self._run(include_receipt=False, include_absent_audit=False, native_postgres=True)
        text = str(caught.exception)
        self.assertIn(RECEIPT, text)
        self.assertIn('preflight', text)
        self.assertNotIn('unrecognized arguments', text)

    def test_native_postgres_flag_records_postgresql_before_the_native_child(self) -> None:
        proof = self._run(
            include_receipt=True,
            include_absent_audit=False,
            native_postgres=True,
            database_tools_exit=0,
        )
        self.assertEqual(proof['native_database'], 'postgresql')
        self.assertIn('native child exited before message', proof['failure'])
        self.assertIn(RECEIPT, proof['source_sha256']['native'])
        self.assertNotIn(ABSENT_AUDIT, proof['source_sha256']['native'])

    def test_default_lane_records_sqlite_before_the_native_child(self) -> None:
        proof = self._run(
            include_receipt=True,
            include_absent_audit=False,
            native_postgres=False,
            database_tools_exit=0,
        )
        self.assertEqual(proof['native_database'], 'sqlite')
        self.assertIn('native child exited before message', proof['failure'])

    def test_native_server_postgres_lane_creates_the_three_databases(self) -> None:
        source = NATIVE_SERVER.read_text()
        self.assertIn("if not postgres:c.exec_driver_sql('BEGIN')", source)
        self.assertIn("postgresql+psycopg://plm_test@/", source)
        self.assertIn("'ENABLE_METASHEET':'false'", source)
        code, stderr, sql = self._run_native_server(postgres=True)
        self.assertNotEqual(code, 0)
        self.assertTrue(
            "No module named 'sqlalchemy'" in stderr or "No module named 'yuantus'" in stderr,
            stderr,
        )
        for name in POSTGRES_DATABASES:
            self.assertIn('DROP DATABASE IF EXISTS "' + name + '"', sql)
            self.assertIn('CREATE DATABASE "' + name + '"', sql)
        self.assertIn('postgresql://plm_test@/postgres?host=', sql)
        self.assertNotIn('sqlite:', sql)

    def test_native_server_default_lane_does_not_open_postgres(self) -> None:
        code, stderr, sql = self._run_native_server(postgres=False)
        self.assertNotEqual(code, 0)
        self.assertTrue(
            "No module named 'sqlalchemy'" in stderr or "No module named 'yuantus'" in stderr,
            stderr,
        )
        self.assertNotIn('psycopg', stderr)
        self.assertEqual(sql, '')

    def test_historical_fingerprints_keep_the_recorded_audit_module(self) -> None:
        live = VERIFY.read_text()
        self.assertIn("'" + RECEIPT + "'", live)
        self.assertNotIn("'" + ABSENT_AUDIT + "'", live)
        for path in HISTORICAL_PROOFS:
            proof = json.loads(path.read_text())
            native = proof['source_sha256']['native']
            self.assertEqual(native[ABSENT_AUDIT], HISTORICAL_AUDIT_HASH)
            self.assertNotIn(RECEIPT, native)
            self.assertEqual(proof['source_heads']['native'], HISTORICAL_NATIVE_HEAD)
            self.assertTrue(proof['recorded_utc'].startswith('2026-10-17'))

    def test_exact_audit_authority_stays_on_the_audit_log_tuple(self) -> None:
        source = NATIVE_SERVER.read_text()
        self.assertIn(
            "(row.user_id,row.tenant_id,row.org_id)==(42,'default','fixture-org')",
            source,
        )
        self.assertNotIn('created_by_id', source)
        self.assertIn('ECO.created_by_id 900 is not rechecked here.', VERIFY.read_text())
        self.assertIn(
            'ECO `created_by_id` 900 is a native unit-test fact and is not rechecked by this harness.',
            README.read_text(),
        )

    def test_personal_write_grant_contract_is_unchanged(self) -> None:
        wire = WIRE.read_text()
        self.assertIn(
            "{ method: 'POST', path: '/api/v1/plm-bom-write-grant/verify', body: { connection_id: connectionId } }",
            wire,
        )
        self.assertIn("{ method: 'DELETE', path: '/api/v1/plm-bom-write-grant/grant' }", wire)
        self.assertIn("purpose: z.literal('bom_write')", wire)
        self.assertNotIn('plm-approval-grants', wire)
        self.assertNotIn('ENABLE_METASHEET', wire)
        for path in (VERIFY, NATIVE_SERVER, HERE / 'meta_server.mts', HERE / 'browser_check.mts', README):
            self.assertNotIn('plm-approval-grants', path.read_text(), path.name)

    def test_readme_documents_the_native_postgres_lane_and_historical_fingerprints(self) -> None:
        text = README.read_text()
        self.assertIn('`--native-postgres`', text)
        self.assertIn('those three stores stay SQLite', text)
        self.assertIn('plm-personal-bom-paired-http-verification-20261017.json', text)
        self.assertIn('plm-personal-bom-browser-verification-20261017.json', text)
        self.assertIn(HISTORICAL_NATIVE_HEAD, text)
        self.assertIn('They are not the current fingerprint list.', text)

    def _run(
        self,
        *,
        include_receipt: bool,
        include_absent_audit: bool,
        native_postgres: bool = False,
        database_tools_exit: int = 2,
    ) -> dict:
        verify_source = VERIFY.read_text()
        with tempfile.TemporaryDirectory(prefix='bom-preflight-') as tmp:
            root = Path(tmp)
            meta = root / 'meta'
            native = root / 'native'
            tools = root / 'tools'
            meta.mkdir()
            native.mkdir()
            tools.mkdir()
            for name in ('python', 'node', 'tsx'):
                script = tools / name
                script.write_text('#!/bin/sh\nexit 2\n')
                script.chmod(0o755)
            for name in ('initdb', 'pg_ctl'):
                script = tools / name
                script.write_text('#!/bin/sh\nexit ' + str(database_tools_exit) + '\n')
                script.chmod(0o755)
            for rel in _quoted_repo_paths(verify_source):
                if rel == ABSENT_AUDIT:
                    continue
                checkout = meta if rel.startswith('packages/') or rel.startswith('apps/') else native
                _touch(checkout / rel)
            if include_receipt:
                _touch(native / RECEIPT)
            else:
                receipt = native / RECEIPT
                if receipt.exists():
                    receipt.unlink()
            if include_absent_audit:
                _touch(native / ABSENT_AUDIT)
            elif (native / ABSENT_AUDIT).exists():
                (native / ABSENT_AUDIT).unlink()
            _git_checkout(meta)
            _git_checkout(native)
            output = root / 'proof.json'
            command = [
                'python3',
                str(VERIFY),
                '--meta-checkout',
                str(meta),
                '--native-checkout',
                str(native),
                '--python',
                str(tools / 'python'),
                '--node',
                str(tools / 'node'),
                '--tsx',
                str(tools / 'tsx'),
                '--pg-bin',
                str(tools),
                '--output',
                str(output),
            ]
            if native_postgres:
                command.append('--native-postgres')
            result = subprocess.run(
                command,
                capture_output=True,
                text=True,
                timeout=30,
                check=False,
            )
            if not output.exists():
                combined = result.stderr + result.stdout
                raise AssertionError(
                    'preflight stopped before proof; exit '
                    + str(result.returncode)
                    + '\n'
                    + combined
                )
            proof = json.loads(output.read_text())
            if result.returncode == 0 or 'failure' not in proof:
                raise AssertionError('fixture must not report a completed paired run: ' + output.read_text())
            return proof

    def _run_native_server(self, *, postgres: bool) -> tuple[int, str, str]:
        with tempfile.TemporaryDirectory(prefix='bom-native-lane-') as tmp:
            root = Path(tmp)
            owned = root / 'owned'
            owned.mkdir()
            fake = root / 'fake'
            fake.mkdir()
            log = root / 'sql.log'
            (fake / 'psycopg.py').write_text(
                'import os\n'
                'class _Conn:\n'
                '    def execute(self, sql):\n'
                '        with open(os.environ["PAIRED_SQL_LOG"], "a", encoding="utf-8") as handle:\n'
                '            handle.write(sql + "\\n")\n'
                '    def close(self):\n'
                '        return None\n'
                'def connect(dsn, autocommit=False):\n'
                '    with open(os.environ["PAIRED_SQL_LOG"], "a", encoding="utf-8") as handle:\n'
                '        handle.write("CONNECT " + dsn + "\\n")\n'
                '    return _Conn()\n'
            )
            env = os.environ.copy()
            env['PYTHONPATH'] = str(fake)
            env['PAIRED_OWNED_ROOT'] = str(owned)
            env['PAIRED_SQL_LOG'] = str(log)
            env.pop('PAIRED_NATIVE_POSTGRES', None)
            env.pop('PAIRED_PG_SOCKET', None)
            if postgres:
                env['PAIRED_NATIVE_POSTGRES'] = '1'
                env['PAIRED_PG_SOCKET'] = str(root / 'socket')
            result = subprocess.run(
                ['python3', '-u', str(NATIVE_SERVER)],
                capture_output=True,
                text=True,
                timeout=20,
                check=False,
                env=env,
                cwd=owned,
            )
            sql = log.read_text() if log.exists() else ''
            return result.returncode, result.stderr + result.stdout, sql


if __name__ == '__main__':
    unittest.main()
