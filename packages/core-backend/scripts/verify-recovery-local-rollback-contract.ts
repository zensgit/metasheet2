export const ROLLBACK_REQUIRED_ARCHIVE_TABLES = [
  'meta_recovery_archives',
  'meta_recovery_archive_jobs',
  'meta_recovery_archive_job_chunks',
  'meta_recovery_archive_nonce_reservations',
] as const

export const ROLLBACK_SCOPED_TABLES: readonly string[] = [
  'meta_sheets',
  'meta_records',
  'meta_record_revisions',
  'multitable_attachments',
  'meta_record_history_operations',
  'meta_record_history_operation_members',
]

export const ROLLBACK_MIN_TABLE_COUNT = ROLLBACK_REQUIRED_ARCHIVE_TABLES.length + ROLLBACK_SCOPED_TABLES.length

export const ROLLBACK_OFF_RESPONSES = {
  catalog: { status: 503, body: { ok: false, error: {
    code: 'RECOVERY_ARCHIVE_CATALOG_DISABLED', message: 'Archive recovery is disabled.',
  } } },
  preview: { status: 503, body: { ok: false, error: {
    code: 'RECOVERY_ARCHIVE_RUNTIME_UNAVAILABLE', message: 'Archive recovery runtime is unavailable.',
  } } },
} as const
