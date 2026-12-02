"""Preflight for the accepted personal BOM native contract.

The 2026-11-27 pairing ran against yuantus-plm product head
8c0ef62eddb8705eca225fb28f345056ab79095c. That tree has
plm_bom_eco_intent_receipt.py and does not have meta_bom_eco_intent_audit.py.
Domain audits are audit_logs rows with method ECO-INTENT.
"""
from __future__ import annotations

import json
import re
import subprocess
import tempfile
import unittest
from pathlib import Path

HERE = Path(__file__).resolve().parent
VERIFY = HERE / 'verify.py'
NATIVE_SERVER = HERE / 'native_server.py'
README = HERE / 'README.md'
RECEIPT = 'src/yuantus/meta_engine/models/plm_bom_eco_intent_receipt.py'
ABSENT_AUDIT = 'src/yuantus/meta_engine/models/meta_bom_eco_intent_audit.py'
RECEIPT_SENTENCE = (
    'one ECO-INTENT audit log for Auth user 42 in tenant default and org fixture-org'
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

    def _run(self, *, include_receipt: bool, include_absent_audit: bool) -> dict:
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
                script.write_text('#!/bin/sh\nexit 2\n')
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
            result = subprocess.run(
                [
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
                ],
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


if __name__ == '__main__':
    unittest.main()
