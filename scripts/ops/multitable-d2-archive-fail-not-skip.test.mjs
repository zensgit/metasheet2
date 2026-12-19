import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..', '..')
const coreBackend = join(repoRoot, 'packages/core-backend')
const vitest = join(repoRoot, 'node_modules/.bin/vitest')
const files = [
  {
    file: 'tests/integration/multitable-recovery-archive-catalog-realdb.test.ts',
    sentinel: 'recovery_archive_realdb_harness_missing_database_url',
  },
  {
    file: 'tests/integration/multitable-recovery-archive-stale-pin-cleanup-realdb.test.ts',
    sentinel: 'recovery_archive_stale_pin_realdb_harness_missing_database_url',
  },
  {
    file: 'tests/integration/multitable-recovery-archive-section-causality-realdb.test.ts',
    sentinel: 'section_causality_realdb_harness_missing_database_url',
  },
  {
    file: 'tests/integration/multitable-recovery-archive-operation-binding-realdb.test.ts',
    sentinel: 'operation_binding_realdb_harness_missing_database_url',
  },
  {
    file: 'tests/integration/multitable-recovery-archive-coverage-binding-realdb.test.ts',
    sentinel: 'recovery_archive_coverage_binding_realdb_harness_missing_database_url',
  },
  {
    file: 'tests/integration/multitable-recovery-archive-key-registry-realdb.test.ts',
    sentinel: 'recovery_archive_key_registry_realdb_harness_missing_database_url',
  },
  {
    file: 'tests/integration/multitable-recovery-archive-claim-anchor-realdb.test.ts',
    sentinel: 'recovery_archive_claim_anchor_realdb_harness_missing_database_url',
  },
  {
    file: 'tests/integration/multitable-recovery-archive-source-pin-authority-realdb.test.ts',
    sentinel: 'recovery_archive_source_pin_realdb_harness_missing_database_url',
  },
  {
    file: 'tests/integration/multitable-recovery-archive-object-receipt-authority-realdb.test.ts',
    sentinel: 'recovery_archive_object_receipt_realdb_harness_missing_database_url',
  },
  {
    file: 'tests/integration/multitable-recovery-archive-crypto-registry-realdb.test.ts',
    sentinel: 'recovery_archive_crypto_registry_realdb_harness_missing_database_url',
  },
  {
    file: 'tests/integration/multitable-recovery-archive-writer-block-realdb.test.ts',
    sentinel: 'recovery_archive_writer_block_realdb_harness_missing_database_url',
  },
  {
    file: 'tests/integration/multitable-recovery-archive-bounded-source-realdb.test.ts',
    sentinel: 'recovery_archive_bounded_source_realdb_harness_missing_database_url',
  },
  {
    file: 'tests/integration/multitable-recovery-archive-owned-claim-realdb.test.ts',
    sentinel: 'recovery_archive_owned_claim_realdb_harness_missing_database_url',
  },
  {
    file: 'tests/integration/multitable-recovery-archive-owned-capture-realdb.test.ts',
    sentinel: 'recovery_archive_owned_capture_realdb_harness_missing_database_url',
  },
  {
    file: 'tests/integration/multitable-recovery-archive-attachment-admission-realdb.test.ts',
    sentinel: 'recovery_archive_attachment_admission_realdb_harness_missing_database_url',
  },
  {
    file: 'tests/integration/multitable-recovery-archive-source-deletion-realdb.test.ts',
    sentinel: 'SOURCE_DELETION_DATABASE_URL_REQUIRED',
  },
  {
    file: 'tests/integration/multitable-recovery-archive-records-entry-realdb.test.ts',
    sentinel: 'RECORDS_ENTRY_DATABASE_URL_REQUIRED',
  },
  {
    file: 'tests/integration/multitable-recovery-archive-sheet-config-entry-realdb.test.ts',
    sentinel: 'SHEET_CONFIG_ENTRY_DATABASE_URL_REQUIRED',
  },
  {
    file: 'tests/integration/multitable-recovery-archive-provisioning-first-create-realdb.test.ts',
    sentinel: 'ARCHIVE_PROVISIONING_DATABASE_URL_REQUIRED',
  },
  {
    file: 'tests/integration/multitable-recovery-archive-view-share-entry-realdb.test.ts',
    sentinel: 'VIEW_SHARE_ENTRY_DATABASE_URL_REQUIRED',
  },
  {
    file: 'tests/integration/multitable-recovery-archive-foreign-reset-admission-realdb.test.ts',
    sentinel: 'recovery_archive_foreign_reset_admission_realdb_harness_missing_database_url',
  },
  {
    file: 'tests/integration/multitable-recovery-archive-retention-admission-realdb.test.ts',
    sentinel: 'recovery_archive_retention_admission_realdb_harness_missing_database_url',
  },
  {
    file: 'tests/integration/multitable-recovery-archive-fresh-writer-admission-realdb.test.ts',
    sentinel: 'recovery_archive_fresh_writer_admission_realdb_harness_missing_database_url',
  },
  {
    file: 'tests/integration/multitable-recovery-archive-owned-composer-realdb.test.ts',
    sentinel: 'recovery_archive_owned_composer_realdb_harness_missing_database_url',
  },
  {
    file: 'tests/integration/multitable-recovery-archive-owned-cleanup-realdb.test.ts',
    sentinel: 'recovery_archive_owned_cleanup_realdb_harness_missing_database_url',
  },
  {
    file: 'tests/integration/multitable-recovery-archive-legal-hold-authority-realdb.test.ts',
    sentinel: 'recovery_archive_legal_hold_realdb_harness_missing_database_url',
  },
  {
    file: 'tests/integration/multitable-recovery-archive-restore-jobs-realdb.test.ts',
    sentinel: 'recovery_archive_restore_job_realdb_harness_missing_database_url',
  },
  {
    file: 'tests/integration/multitable-recovery-archive-reconstruction-realdb.test.ts',
    sentinel: 'recovery_archive_reconstruction_realdb_harness_missing_database_url',
  },
]

test('each armed D2 real-DB spec fails instead of skipping when DATABASE_URL is absent', () => {
  for (const { file, sentinel } of files) {
    const env = {
      ...process.env,
      METASHEET_REAL_DB_TEST_STEP: '1',
    }
    delete env.DATABASE_URL

    const result = spawnSync(vitest, ['--config', 'vitest.integration.config.ts', 'run', file, '--reporter=dot'], {
      cwd: coreBackend,
      env,
      encoding: 'utf8',
    })
    assert.ifError(result.error)
    assert.equal(result.signal, null)
    assert.notEqual(result.status, 0, `the armed real-DB file ${file} must fail without DATABASE_URL`)
    assert.match(`${result.stdout}\n${result.stderr}`, new RegExp(sentinel))
  }
})
