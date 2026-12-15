import { chromium, firefox, webkit } from '@playwright/test'
import { assertTaskResponse } from './task-openapi-shape'

export async function verifyTaskContractInBrowser(
  browserName: string,
  baseUrl: string,
  token: string,
  taskId: string,
): Promise<void> {
  if (browserName !== 'chromium' && browserName !== 'firefox' && browserName !== 'webkit') {
    throw new Error('TASK_CONTRACT_UNSUPPORTED_BROWSER')
  }
  const base = new URL(baseUrl)
  if (base.origin !== baseUrl || base.protocol !== 'http:' || base.hostname !== '127.0.0.1' || !base.port) {
    throw new Error('TASK_CONTRACT_INVALID_ORIGIN')
  }

  const browser = await { chromium, firefox, webkit }[browserName].launch()
  try {
    const page = await browser.newPage({ serviceWorkers: 'block' })
    // Serve only the empty page. All three API reads go to the live HTTP server.
    const entry = baseUrl + '/__task_contract_browser__.html'
    await page.route(entry, route => route.fulfill({ contentType: 'text/html', body: '<!doctype html>' }))
    await page.goto(entry)
    const read = async (template: string, path: string) => {
      const result = await page.evaluate(async ({ path, token }) => {
        const response = await fetch(path, {
          headers: { Authorization: `Bearer ${token}` },
          mode: 'same-origin',
          redirect: 'error',
          credentials: 'omit',
          cache: 'no-store',
        })
        return { status: response.status, body: await response.json() as unknown }
      }, { path, token }).catch(() => { throw new Error('TASK_CONTRACT_FETCH_FAILED') })
      if (result.status !== 200) throw new Error('TASK_CONTRACT_UNEXPECTED_STATUS')
      assertTaskResponse('GET', template, result.status, result.body)
      return result.body
    }

    const list = await read('/api/tasks', '/api/tasks') as { items: { id: string }[] }
    const detail = await read('/api/tasks/{id}', '/api/tasks/' + encodeURIComponent(taskId)) as { id: string }
    const count = await read('/api/todo/count', '/api/todo/count?sources=task') as {
      count: number, sources: { task: string }
    }
    if (list.items?.length !== 1 || list.items[0].id !== taskId || detail.id !== taskId) {
      throw new Error('TASK_CONTRACT_UNEXPECTED_TASK')
    }
    if (count.count !== 1 || count.sources.task !== 'ok') throw new Error('TASK_CONTRACT_UNEXPECTED_COUNT')
  } finally {
    await browser.close()
  }
}
