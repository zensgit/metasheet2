const localHosts = new Set(['127.0.0.1', 'localhost', '[::1]'])
export const enabled = ['member_a', 'member_b', 'signin_chromium', 'signin_firefox', 'signin_webkit']

export const fixtureUrl = new URL('../verification-output/_tasks-fullstack/fixture.json', import.meta.url)

// Derive all grant targets instead of trusting arbitrary user IDs from the fixture file.
export function fixtureAccounts(orgId) {
  if (typeof orgId !== 'string' || !/^tf_[a-f0-9]{12}$/.test(orgId)) throw new Error('Invalid synthetic organization')
  return Object.fromEntries([...enabled, 'handler_chromium', 'handler_firefox', 'handler_webkit', 'paging', 'decision_chromium', 'decision_firefox', 'decision_webkit', 'role_only', 'no_role', 'admin'].map(name => {
    const id = orgId + '_' + name
    return [name, { id, email: id + '@tasks-fullstack.test' }]
  }))
}

export function seedConfig() {
  const { DATABASE_URL, TASKS_TEST_API_URL, TASKS_TEST_PASSWORD } = process.env
  if (!DATABASE_URL || !TASKS_TEST_API_URL || !TASKS_TEST_PASSWORD?.trim()) {
    throw new Error('Missing configuration')
  }
  const db = new URL(DATABASE_URL)
  const api = new URL(TASKS_TEST_API_URL)
  if (!['postgres:', 'postgresql:'].includes(db.protocol) || !localHosts.has(db.hostname)
    || db.pathname !== '/tasks_fullstack_test' || db.search || db.hash) {
    throw new Error('Expected a disposable local database')
  }
  if (api.protocol !== 'http:' || !localHosts.has(api.hostname) || api.username || api.password
    || api.pathname !== '/' || api.search || api.hash) {
    throw new Error('Expected a local API origin')
  }
  return { db, api, password: TASKS_TEST_PASSWORD }
}
