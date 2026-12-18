// The generated object identities are reserved even before the export is enabled.
const storageIdPattern = /^(base|sht|fld|view|rec)_el_res_[a-f0-9]{32}$/
export const ASSIGNMENT_RESULTS_STORAGE_ID_SQL_PATTERN = storageIdPattern.source

export function isAssignmentResultsStorageId(value: unknown): boolean {
  return typeof value === 'string' && storageIdPattern.test(value.trim())
}
