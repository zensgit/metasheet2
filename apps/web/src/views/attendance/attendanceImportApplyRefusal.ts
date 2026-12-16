type Translate = (en: string, zh: string) => string

// Core refuses an import apply when its frozen plan no longer holds at write time. Async:
// a changed record, the write posture or job state, operation rows, or the replay
// precondition. Sync: core rechecks in its own transaction, so the plugin mapping first
// fires with the frozen-zone recheck (#7286); without it the routes would answer 500 if
// core threw this code. Nothing is written.
export const ATTENDANCE_IMPORT_PLAN_CHANGED_CODE = 'ATTENDANCE_IMPORT_LEGACY_PLAN_PRECONDITION_CHANGED'

// Only a fixed message for the known code crosses into the UI; never render server values.
export function attendanceImportApplyRefusalMessage(code: unknown, tr: Translate): string | null {
  if (code !== ATTENDANCE_IMPORT_PLAN_CHANGED_CODE) return null
  return tr(
    'Some attendance records changed while this import was being applied (for example a punch, an approval, or a day\'s timezone being frozen). Nothing was written. Preview the file again, then import. If this message appears again, ask an attendance administrator.',
    '导入期间，部分考勤记录已被改动（例如有人打卡、审批通过，或某天的时区已冻结），本次导入没有写入任何数据。请重新预览后再导入；如再次出现，请联系考勤管理员。',
  )
}

// A failed async job stores no error text for this refusal; its reason arrives as
// executionReasonCode. A stored error always wins.
export function attendanceImportJobRefusalMessage(
  job: { error?: string | null; executionReasonCode?: string | null } | null | undefined,
  tr: Translate,
): string | null {
  if (!job || job.error) return null
  return attendanceImportApplyRefusalMessage(job.executionReasonCode, tr)
}
