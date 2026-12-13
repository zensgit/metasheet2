import { readFile } from 'node:fs/promises'
import { enabled, fixtureAccounts, fixtureUrl, seedConfig } from '../../apps/web/fullstack-verification/seed-config.mjs'

let step = 'checking the local test configuration'

async function seed() {
  const { api, password } = seedConfig()
  step = 'reading the synthetic accounts'
  const { orgId } = JSON.parse(await readFile(fixtureUrl, 'utf8'))
  const accounts = fixtureAccounts(orgId)
  const roleId = `${orgId}_tasks_member`

  async function send(method, path, body, token) {
    const response = await fetch(api.origin + path, {
      method,
      headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
      body: JSON.stringify(body),
      redirect: 'error',
      signal: AbortSignal.timeout(15_000),
    })
    if (!response.ok) {
      step += ` (HTTP ${response.status})`
      throw new Error('Request failed')
    }
    return (await response.json()).data
  }

  step = 'signing in the synthetic administrator'
  const login = await send('POST', '/api/auth/login', { email: accounts.admin.email, password })
  if (!login?.token || login.user?.id !== accounts.admin.id || login.passwordChangeRequired) throw new Error('Invalid sign-in')

  step = 'creating the task member role'
  const role = await send('POST', '/api/roles', {
    id: roleId, name: roleId, permissions: ['tasks:read', 'tasks:write'],
  }, login.token)
  if (role?.id !== roleId) throw new Error('Role not created')

  step = 'assigning the task member role'
  for (const name of [...enabled, 'role_only']) {
    const assigned = await send('POST', `/api/admin/users/${encodeURIComponent(accounts[name].id)}/roles/assign`, { roleId }, login.token)
    if (assigned?.roleHeld !== true) throw new Error('Role not assigned')
  }

  step = 'enabling task access'
  for (const name of enabled) {
    const result = await send('PATCH', `/api/admin/users/${encodeURIComponent(accounts[name].id)}/namespaces/tasks/admission`, { enabled: true }, login.token)
    const admission = result?.namespaceAdmissions?.find((item) => item.namespace === 'tasks')
    if (!admission?.hasRole || !admission.enabled || !admission.effective) throw new Error('Task access not enabled')
  }
}

seed().catch(() => {
  console.error(`Tasks full-stack seed failed while ${step}.`)
  process.exitCode = 1
})
