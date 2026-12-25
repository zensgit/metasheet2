/**
 * The plugin-owned stock-preparation column metadata, kept across a person's field-settings save.
 *
 * Provisioning stamps each stock-preparation column with a stanza (`ownership`, `preserveOnRefresh`, `key`,
 * `optionSource`, and `extension` / `packId` on a customer pack's columns). The refresh planner and the generic
 * pipeline guard read it back to decide which columns a refresh may write. The field manager's save sends a whole
 * `property` built only from the keys its form knows, so without this rule adding one option to 备料状态 erased the
 * stanza: a pack's PLM column then stopped refreshing, and a human column lost its pipeline protection.
 *
 * The rule: a STORED stanza wins over the body / revision (omitted, cleared or changed). A field with no stored stanza
 * is left exactly as the caller built it, so recording or reverting to a stanza on such a field behaves as before.
 *
 * The human write lock, the manual-rows switch and the pull-batch band marker have their own modules and stricter
 * rules (a person can never SET those). Pure; no IO; no imports, so config-restore and the routes can both use it.
 */
export const STOCK_PREP_OWNERSHIP_MARKER_KEYS = Object.freeze([
  'stockPreparation',
  'stockPreparationMvp',
  'stockPreparationConfirmationDecision',
  'stockPreparationProjectOverview',
] as const)

function asPropertyObject(property: unknown): Record<string, unknown> | null {
  if (property && typeof property === 'object' && !Array.isArray(property)) return property as Record<string, unknown>
  if (typeof property === 'string' && property.trim()) {
    try {
      const parsed = JSON.parse(property)
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed as Record<string, unknown>
    } catch {
      return null
    }
  }
  return null
}

function storedMarkers(property: unknown): Array<[string, unknown]> {
  const stored = asPropertyObject(property)
  if (!stored) return []
  return STOCK_PREP_OWNERSHIP_MARKER_KEYS
    .filter((key) => Object.prototype.hasOwnProperty.call(stored, key) && stored[key] !== undefined)
    .map((key) => [key, stored[key]])
}

/** Does the property carry any of the plugin-owned stanzas (any value)? */
export function hasStockPrepOwnershipMarker(property: unknown): boolean {
  return storedMarkers(property).length > 0
}

/** Carry every stored stanza verbatim (on a copy) onto the next property; without one, return `nextProperty` itself. */
export function carryStockPrepOwnershipMarkers(
  storedProperty: unknown,
  nextProperty: Record<string, unknown>,
): Record<string, unknown> {
  const markers = storedMarkers(storedProperty)
  if (markers.length === 0) return nextProperty
  return { ...nextProperty, ...Object.fromEntries(markers.map(([key, value]) => [key, structuredClone(value)])) }
}
