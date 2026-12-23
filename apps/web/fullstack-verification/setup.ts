import { mkdir, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'
import type { FullConfig } from '@playwright/test'
import { localOrigin, login, statePath, tokenKey } from './support'

export default async function setup(config: FullConfig): Promise<void> {
  const backend = localOrigin(process.env.TASKS_TEST_API_URL)
  const health = await fetch(`${backend}/health`, { redirect: 'error', signal: AbortSignal.timeout(5_000) })
    .catch(() => null)
  if (!health?.ok) throw new Error('Tasks backend /health is unavailable. Start the local test backend before running the walk.')

  const origin = localOrigin(config.projects[0]?.use.baseURL)
  await mkdir(dirname(statePath('member_a')), { recursive: true, mode: 0o700 })
  // The three sign-in accounts start with an empty browser and log in on the page itself.
  for (const name of ['member_a', 'member_b', 'role_only', 'no_role'] as const) {
    const token = await login(name)
    const state = { cookies: [], origins: [{ origin, localStorage: [{ name: tokenKey, value: token }] }] }
    await writeFile(statePath(name), JSON.stringify(state), { mode: 0o600 })
  }
}
