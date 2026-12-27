const PER_COLUMN_KEYS = new Set(['columnWidths', 'aggregations'])

type Config = Record<string, unknown>

function isObject(value: unknown): value is Config {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

function merge(current: Config, patch: Config, perColumn: boolean): Config {
  const next = new Map(Object.entries(current))
  for (const [key, value] of Object.entries(patch)) {
    const stored = next.get(key)
    if (value === null && !perColumn) next.delete(key)
    else if (perColumn && PER_COLUMN_KEYS.has(key) && isObject(value)) next.set(key, merge(isObject(stored) ? stored : {}, value, false))
    else next.set(key, value)
  }
  return Object.fromEntries(next)
}

/**
 * Applies only the settings a client sent to the stored view config.
 * Column widths and totals are merged one column at a time, and null removes a column's entry. Every other setting is
 * replaced as a whole, and null is stored: on a kanban it means no grouping, while a missing key means the default field.
 */
export function mergeViewConfigPatch(current: Config, patch: Config): Config {
  return merge(current, patch, true)
}
