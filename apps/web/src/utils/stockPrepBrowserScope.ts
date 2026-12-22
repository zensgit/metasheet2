// Tenant hints can change independently of the token or the explicit session.
// Compare this snapshot locally only. It is never an authorization value.
export function readStockPrepBrowserScope(): string | null {
  try {
    const storage = typeof localStorage === 'undefined' ? null : localStorage
    const query = new URLSearchParams(typeof window === 'undefined' ? '' : window.location.search)
    return JSON.stringify([storage?.getItem('tenantId'), storage?.getItem('workspaceId'),
      query.get('tenantId'), query.get('workspaceId')])
  } catch {
    return null
  }
}
