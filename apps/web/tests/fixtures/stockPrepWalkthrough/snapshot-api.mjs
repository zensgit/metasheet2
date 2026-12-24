// Offline GET-only transport for the stock-prep snapshot view. No fallback to an application client.
export const projectId = 'prep-syn-26128'
export const tenantId = 'tenant-syn'
const base = '/api/integration/stock-preparation/snapshot-batches'
const headers = { 'Cache-Control': 'private, no-store' }

export function createSnapshotApi({ list, pairs, received }) {
  const routes = new Map([[base, { query: { tenantId, projectId }, data: list }]])
  for (const { summary, detail } of pairs) {
    const diff = base + '/' + encodeURIComponent(summary.snapshotBatchId) + '/diff'
    routes.set(diff, { query: { tenantId, projectId }, data: summary })
    const query = { tenantId, projectId }
    if (summary.baseSnapshotBatchId) query.baseSnapshotBatchId = summary.baseSnapshotBatchId
    routes.set(diff + '/rows', { query, data: detail })
  }
  for (const data of received) {
    const path = base + '/' + encodeURIComponent(data.snapshotBatchId) + '/received-lines'
    routes.set(path, { query: { tenantId, projectId, page: '0' }, data })
  }

  return async function apiFetch(path, options = {}) {
    const [route, query, extra] = typeof path === 'string' ? path.split('?') : []
    const match = routes.get(route)
    const params = new URLSearchParams(query)
    // Every private batch read opts into specification markers and disables caching.
    if (!match || extra !== undefined || (options.method ?? 'GET') !== 'GET' || options.body != null ||
      (route !== base && (options.cache !== 'no-store' || new Headers(options.headers).get('X-Stock-Prep-Snapshot-Spec') !== '1')) ||
      params.size !== Object.keys(match.query).length ||
      !Object.entries(match.query).every(([key, value]) => params.get(key) === value)) {
      return Response.json({ ok: false }, { status: 403, headers })
    }
    return Response.json({ ok: true, data: match.data }, { headers })
  }
}
