import { expect, test, type Page } from '@playwright/test'

const harness = '/verification/attendance-admin-calendar-policy-move-harness.html?section=attendance-admin-import'
const sectionId = '#attendance-admin-import'
const sample = { source: 'manual', mode: 'override', entries: [{ userId: 'fixture-user', workDate: '2026-01-14' }] }

async function openImport(page: Page, beforePreview?: () => Promise<void>) {
  const previews: string[] = []
  const commits: string[] = []
  await page.addInitScript(() => localStorage.setItem('metasheet_locale', 'zh-CN'))
  await page.route('**/api/**', async route => {
    const req = route.request()
    const path = new URL(req.url()).pathname
    if (path === '/api/plugins') {
      return route.fulfill({ json: [{ name: 'plugin-attendance', status: 'active', contributes: { views: [] } }] })
    }
    let data: unknown = { items: [], summary: null, total: 0 }
    if (path === '/api/attendance/import/template') {
      data = { payloadExample: sample, mappingProfiles: [{ id: 'example', name: 'Fixture', payloadExample: sample }] }
    } else if (path === '/api/attendance/import/prepare') {
      data = { commitToken: 'fixture', expiresAt: '2099-01-01T00:00:00.000Z' }
    } else if (path === '/api/attendance/import/preview') {
      previews.push(req.postDataJSON().mode)
      await beforePreview?.()
      data = { items: sample.entries, rowCount: 1 }
    } else if (path === '/api/attendance/import/preview-async') {
      previews.push(req.postDataJSON().mode)
      data = { job: { id: 'fixture-job', status: 'queued' } }
    } else if (path === '/api/attendance/import/jobs/fixture-job') {
      data = { id: 'fixture-job', status: 'completed', preview: { items: sample.entries, rowCount: 1 } }
    } else if (path === '/api/attendance/import/commit') {
      commits.push(req.postDataJSON().mode)
      data = { imported: 1, meta: {} }
    }
    return route.fulfill({ json: { ok: true, data } })
  })
  await page.goto(harness)
  const section = page.locator(sectionId)
  await expect(section).toBeVisible()
  await section.getByRole('button', { name: '高级选项', exact: true }).click()
  return {
    section, previews, commits,
    mode: section.locator('#attendance-import-mode'),
    json: section.locator('#attendance-import-payload'),
    preview: section.getByRole('button', { name: '预览', exact: true }),
    run: section.locator('[data-import-run]'),
    dialog: section.locator('[data-import-override-confirm]'),
    template: section.getByRole('button', { name: '加载模板', exact: true }),
  }
}

test('a new form, the built-in sample and a mapping profile all preview and submit merge', async ({ page }) => {
  const { section, mode, json, template, previews, commits, preview, run, dialog } = await openImport(page)
  await expect(mode).toHaveValue('merge')
  await expect(section.getByText(/此表单默认合并/)).toBeVisible()
  await template.click()
  await expect(json).toHaveValue(/"mode": "merge"/)
  await expect(mode).toHaveValue('merge')
  await json.fill('{}')
  await section.locator('#attendance-import-profile').selectOption('example')
  await section.getByRole('button', { name: '应用配置', exact: true }).click()
  await expect(json).toHaveValue(/"mappingProfileId": "example"/)
  expect(JSON.parse(await json.inputValue())).toMatchObject({ mode: 'merge', entries: sample.entries })
  await preview.click()
  await expect.poll(() => previews).toEqual(['merge'])
  await run.click()
  await expect(dialog).toHaveCount(0)
  await expect.poll(() => commits).toEqual(['merge'])
})

test('a merge preview finishing after the operator selects override cannot authorize an overwrite', async ({ page }) => {
  let release!: () => void
  const delayed = new Promise<void>(resolve => { release = resolve })
  const { mode, previews, commits, preview, run, dialog } = await openImport(page, () => delayed)
  await preview.click()
  await expect.poll(() => previews).toEqual(['merge'])
  await mode.selectOption('override')
  release()
  await expect(preview).toBeEnabled()
  await expect(run).toBeDisabled()
  await preview.click()
  await expect.poll(() => previews).toEqual(['merge', 'override'])
  await run.click()
  await expect(dialog).toBeVisible()
  const submit = dialog.locator('[data-import-override-confirm-submit]')
  await expect(submit).toBeDisabled()
  expect(commits).toEqual([])
  await dialog.getByRole('checkbox').check()
  await submit.click()
  await expect.poll(() => commits).toEqual(['override'])
})

test('edits while an override preview is running require previewing the new draft', async ({ page }) => {
  let release!: () => void
  const delayed = new Promise<void>(resolve => { release = resolve })
  const { section, mode, previews, commits, preview, run } = await openImport(page, () => delayed)
  await mode.selectOption('override')
  await section.locator('#attendance-import-user').fill('original-fixture')
  await preview.click()
  await expect.poll(() => previews).toEqual(['override'])
  await section.locator('#attendance-import-user').fill('different-fixture')
  release()
  await expect(preview).toBeEnabled()
  await expect(run).toBeDisabled()
  expect(commits).toEqual([])
})

test('pasted explicit mode updates the guard without rewriting JSON, and a reload starts over safely', async ({ page }) => {
  const { mode, json, run, template, commits } = await openImport(page)
  const pasted = '{ "source": "operator-template", "mode": "override" }'
  await json.fill(pasted)
  await expect(mode).toHaveValue('override')
  await expect(json).toHaveValue(pasted)
  await expect(run).toBeDisabled()
  await template.click()
  await expect(json).toHaveValue(/"source": "manual"/)
  expect(JSON.parse(await json.inputValue()).mode).toBe('override')
  await expect(run).toBeDisabled()
  await page.reload()
  await expect(mode).toHaveValue('merge')
  expect(commits).toEqual([])
})

for (const kind of ['chunked', 'async'] as const) {
  test(`an explicit override stays preview-gated on the ${kind} path`, async ({ page }) => {
    const { section, json, run, preview, previews, commits } = await openImport(page)
    const input = kind === 'chunked'
      ? { csvText: 'workDate\n' + '2026-01-14\n'.repeat(10_000) }
      : { csvFileId: 'fixture-upload' }
    await json.fill(JSON.stringify({ mode: 'override', ...input }))
    await expect(run).toBeDisabled()
    await preview.click()
    await expect.poll(() => previews).toEqual(kind === 'chunked' ? ['override', 'override'] : ['override'])
    await expect(run).toBeEnabled()
    await section.locator('#attendance-import-user').fill('changed-fixture')
    await expect(run).toBeDisabled()
    expect(commits).toEqual([])
  })
}
