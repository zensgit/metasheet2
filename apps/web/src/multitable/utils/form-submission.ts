import type { MetaFieldPermission } from '../types'

export function isSameFormValue(left: unknown, right: unknown): boolean {
  if (Array.isArray(left) || Array.isArray(right)) {
    const leftValues = Array.isArray(left) ? left.map(String) : left == null ? [] : [String(left)]
    const rightValues = Array.isArray(right) ? right.map(String) : right == null ? [] : [String(right)]
    if (leftValues.length !== rightValues.length) return false
    return leftValues.every((value, index) => value === rightValues[index])
  }
  return left === right
}

export function writableFormSubmission(
  data: Record<string, unknown>,
  original: Record<string, unknown>,
  permissions: Record<string, MetaFieldPermission>,
): Record<string, unknown> | null {
  const entries = Object.entries(data)
  const writable = entries.filter(([key]) => {
    const permission = permissions[key]
    return permission?.visible !== false && permission?.readOnly !== true
  })
  if (writable.length === entries.length) return data
  if (!writable.some(([key, value]) => !isSameFormValue(value, original[key]))) return null
  return Object.fromEntries(writable)
}
