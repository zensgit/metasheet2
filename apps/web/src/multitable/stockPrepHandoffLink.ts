import type { RouteLocationNormalizedLoaded } from 'vue-router'

export type StockPrepHandoffLink =
  | { kind: 'absent' | 'invalid' }
  | { kind: 'notification'; batchId: string; sheetId: string; viewId: string }

// The notification service sends one UUID in the query. Vue Router has already decoded the
// two path parameters. Compare them verbatim, without inferring a table from the open grid.
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
function validPart(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.trim() === value &&
    value !== '.' && value !== '..' && !value.includes('/') && !value.includes('\\')
}

export function stockPrepHandoffLink(
  route?: Pick<RouteLocationNormalizedLoaded, 'params' | 'query'>,
): StockPrepHandoffLink {
  const id = route?.query?.stockPrepHandoff
  if (id === undefined) return { kind: 'absent' }
  const { sheetId, viewId } = route?.params ?? {}
  if (typeof id !== 'string' || id.length !== 36 || !UUID.test(id) || !validPart(sheetId) || !validPart(viewId)) {
    return { kind: 'invalid' }
  }
  return { kind: 'notification', batchId: id.toLowerCase(), sheetId, viewId }
}
