import { expect, test, type Page } from '@playwright/test'
import { commandId, token } from '../tests/fixtures/yidaTargetSettings'
import { installStockPrepRoutes, STOCK_PREP_HARNESS, type StockPrepRouteLog } from './stock-prep-fixtures'

// 宜搭首次接入 inside 「数据来源与体检」: what only a real layout and cascade can show. Synthetic values, no real YiDa.
const ready = { commandId, status: 'ready', draft: null, canSend: false, tokenIssued: false, externalWriteAttempted: false,
  sendEnabled: false, connectionTestEnabled: true, formFieldsReadEnabled: true }

function expectNoUnmockedRoutes(log: StockPrepRouteLog): void {
  expect(log.unmocked).toEqual([])
}

async function openSetup(page: Page): Promise<StockPrepRouteLog> {
  await page.addInitScript(value => localStorage.setItem('auth_token', value), token)
  const log = await installStockPrepRoutes(page, 'ready')
  await page.route(url => url.pathname.startsWith('/api/integration/yida-owner-send/initialization'), route => route.request().method() === 'GET'
    ? route.fulfill({ json: { ok: true, data: ready } })
    : route.fulfill({ status: 429, json: { ok: false, error: { code: 'YIDA_CONNECTION_TEST_THROTTLED' } } }))
  await page.goto(`${STOCK_PREP_HARNESS}?actor=platform&scenario=ready&tab=install`)
  await page.getByTestId('stock-prep-yida-setup-toggle').click()
  await expect(page.getByTestId('sp-yida-status')).toContainText('服务器已就绪')
  return log
}

for (const [device, viewport] of [['phone', { width: 375, height: 800 }], ['desktop', { width: 1280, height: 800 }]] as const) {
  test(`测试连接被拒绝时，原因在屏幕内并显示为红色（${device}）`, async ({ page }, testInfo) => {
    await page.setViewportSize(viewport)
    const log = await openSetup(page)
    for (const [key, value] of Object.entries({ 'app-type': 'APP_SYN', 'form-uuid': 'FORM-SYN', appKey: 'SYN-KEY',
      appSecret: 'SYN-SECRET', systemToken: 'SYN-TOKEN', userId: 'SYN-USER' })) await page.getByTestId('sp-yida-' + key).fill(value)
    const button = page.getByTestId('sp-yida-connection-test')
    await button.evaluate(node => node.scrollIntoView({ block: 'center' }))
    await button.click()
    const error = page.getByTestId('sp-yida-error')
    await expect(error).toHaveText('YIDA_CONNECTION_TEST_THROTTLED')
    await expect(error).toBeInViewport({ ratio: 1 })
    await expect(page.getByTestId('sp-yida-error-hint')).toBeInViewport({ ratio: 1 })
    const danger = await page.evaluate(() => {
      const probe = document.createElement('i')
      probe.style.color = 'var(--ms-color-danger)'
      document.body.append(probe)
      const color = getComputedStyle(probe).color
      probe.remove()
      return color
    })
    expect(danger).not.toBe(await page.getByTestId('sp-yida-status').evaluate(node => getComputedStyle(node).color))
    await expect(error).toHaveCSS('color', danger)
    await expect(page.locator('.sp-yida-setup__req').first()).toHaveCSS('color', danger)
    // The setup lies on the card of the page. A background of its own would need a padding of its own.
    await expect(page.getByTestId('stock-prep-yida-preview-panel')).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)')
    await page.screenshot({ path: testInfo.outputPath(`yida-setup-refused-${device}.png`), animations: 'disabled' })
    expectNoUnmockedRoutes(log)
  })
}
