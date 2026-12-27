/**
 * DIRECTORY_DEPROVISION_ENABLED, as directory sync has always read it: trimmed, case-folded 'true' / '1' / 'yes'.
 * A module of its own, without imports, so the readiness report can ask the same reader (MO-S1).
 */
export function isDirectoryDeprovisionEnabled(): boolean {
  return ['true', '1', 'yes'].includes(
    String(process.env.DIRECTORY_DEPROVISION_ENABLED ?? '').trim().toLowerCase(),
  )
}
