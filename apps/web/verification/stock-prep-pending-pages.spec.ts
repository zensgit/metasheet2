import { expect, test, type Page } from '@playwright/test'
import {
  SYN_PROJECT_A,
  openStockPrepHarness,
  primaryFilledButtonCount,
  type StockPrepOpenOptions,
  type StockPrepRouteLog,
} from './stock-prep-fixtures'

// 「数据冲突确认」 and 「物料变更确认」: what only a real cascade can answer. Width, button fill, default button chrome.

const QUEUE = '[data-testid="stock-prep-confirmation-queue"]'
const PULL = '[data-testid="stock-prep-refresh-queue"]'
const DECISIONS = '/api/integration/stock-preparation/confirmation-decisions'

const ROWS = [
  ['dec_9f2c4a71b0e84c55', 'duplicate_expanded_key', 'pending', null],
  ['dec_77aa0c1d5be94f13', 'SOURCE_VALUE_NOT_A_NUMBER', 'pending', null],
  ['dec_c0ffee12345678aa', 'duplicate_expanded_key', 'confirmed', 'keep_multiple_rows'],
].map(([decisionId, conflictType, status, resolutionAction]) => ({
  decisionId, conflictType, status, resolutionAction, inputFingerprint: 'f'.repeat(24), resolvedValuePresent: false,
}))

async function serveRows(page: Page): Promise<void> {
  // The prefix also covers /readiness, /value-entry and /confirm; those keep the fixtures' own answers.
  await page.route(url => url.pathname.startsWith('/api/integration/stock-preparation/confirmation-decisions'), async (route) => {
    if (new URL(route.request().url()).pathname !== DECISIONS) return route.fallback()
    return route.fulfill({
      contentType: 'application/json',
      body: JSON.stringify({ ok: true, data: { rowCount: 3, byStatus: { pending: 2, confirmed: 1 }, byResolutionAction: {}, parkedCount: 0, rows: ROWS } }),
    })
  })
}

async function expectTidy(page: Page, root: string, solid: number): Promise<void> {
  expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth), 'no sideways scroll').toBeLessThanOrEqual(0)
  expect(await primaryFilledButtonCount(page, root), 'solid buttons').toBe(solid)
  const unstyled = await page.locator(`${root} button`).evaluateAll(buttons => buttons
    .filter(button => button.checkVisibility() && ['outset', 'inset'].includes(getComputedStyle(button).borderTopStyle))
    .map(button => button.textContent?.trim()))
  expect(unstyled, 'browser-default buttons').toEqual([])
}

let log: StockPrepRouteLog

async function open(page: Page, width: number, options: StockPrepOpenOptions): Promise<void> {
  await page.setViewportSize({ width, height: 900 })
  log = await openStockPrepHarness(page, options)
}

function expectNoUnmockedRoutes(): void {
  expect(log.unmocked, 'every request is answered by synthetic data').toEqual([])
}

test.afterEach(() => expectNoUnmockedRoutes())

for (const width of [1440, 390]) {
  test.describe(`待处理两页 · ${width}px`, () => {
    test('数据冲突确认: choosing a project, reading rows and deciding', async ({ page }) => {
      await open(page, width, { actor: 'operator', scenario: 'ready', tab: 'confirmation-queue' })
      await serveRows(page)
      await expect(page.getByTestId('stock-prep-confirmation-lead')).toBeVisible()
      await expect(page.locator('[data-testid="stock-prep-panel"] h2')).toHaveCount(1)
      await expectTidy(page, QUEUE, 0)
      await page.getByTestId('stock-prep-operator-project-pick').first().click()
      await expect(page.getByTestId('stock-prep-confirmation-row')).toHaveCount(3)
      await expect(page.getByTestId('stock-prep-confirmation-unconfirmable-hint').first()).toBeVisible()
      await expect(page.getByTestId('stock-prep-confirmation-counts')).toContainText('其中 1 条在这一页定不了')
      await expectTidy(page, QUEUE, 0)
      // Three sub-paths of the list route, answered by the shared fixtures.
      await page.getByTestId('stock-prep-confirmation-readiness').click()
      await expect(page.getByTestId('stock-prep-confirmation-readiness-result')).toContainText('可以开始')
      await page.getByTestId('stock-prep-confirmation-value-entry').first().click()
      await expect(page.getByTestId('stock-prep-confirmation-value-entry-value')).toHaveText('SYN-VALUE-01')
      await page.getByTestId('stock-prep-confirmation-select').first().click()
      await expect(page.getByTestId('stock-prep-confirmation-confirm')).toBeInViewport()
      await expectTidy(page, QUEUE, 1)
      await page.getByTestId('stock-prep-confirmation-confirm').click()
      await expect(page.getByTestId('stock-prep-confirmation-form')).toHaveCount(0)
      await expect(page.getByTestId('stock-prep-confirmation-error')).toHaveCount(0)
      expect(log.count('POST', '/confirmation-decisions/confirm')).toBe(1)
    })

    test('数据冲突确认: the read-only landing page', async ({ page }) => {
      await open(page, width, { actor: 'reader', scenario: 'ready' })
      await expect(page.getByTestId('stock-prep-confirmation-readonly')).toBeVisible()
      await expect(page.getByTestId('stock-prep-confirmation-go-refresh')).toHaveCount(0)
      await expectTidy(page, QUEUE, 1)
    })

    test('数据冲突确认: a read-only account sees who handles each row', async ({ page }) => {
      await open(page, width, { actor: 'reader', scenario: 'ready' })
      await serveRows(page)
      await page.getByTestId('stock-prep-confirmation-project-input').fill(SYN_PROJECT_A)
      await page.getByTestId('stock-prep-confirmation-queue-refresh').click()
      await expect(page.getByTestId('stock-prep-confirmation-row')).toHaveCount(3)
      await expect(page.getByTestId('stock-prep-confirmation-counts')).toContainText('等人处理: 2')
      await expect(page.getByTestId('stock-prep-confirmation-reader-hint').first()).toHaveText('由备料人员处理')
      await expect(page.locator(QUEUE)).not.toContainText('等您')
      await expectTidy(page, QUEUE, 0)
    })

    test('数据冲突确认 embedded in the project page: no second title, no second solid button', async ({ page }) => {
      await open(page, width, { actor: 'operator', scenario: 'ready', projectNo: SYN_PROJECT_A })
      await serveRows(page)
      await page.getByTestId('stock-prep-project-board-confirm-toggle').click()
      await expect(page.getByTestId('stock-prep-confirmation-row')).toHaveCount(3)
      await page.getByTestId('stock-prep-confirmation-select').first().click()
      await expect(page.locator(`${QUEUE} h2`)).toHaveCount(0)
      await expectTidy(page, QUEUE, 0)
    })

    test('物料变更确认: no project open leads to the project list', async ({ page }) => {
      await open(page, width, { actor: 'puller', scenario: 'governed', tab: 'refresh-queue' })
      await expect(page.getByTestId('stock-prep-refresh-lead')).toBeVisible()
      await expect(page.locator('[data-testid="stock-prep-panel"] h2')).toHaveCount(1)
      await expectTidy(page, PULL, 1)
      await page.getByTestId('stock-prep-refresh-go-projects').click()
      await expect(page.locator('[data-testid="stock-prep-panel"][data-active="home"]')).toBeVisible()
    })

    test('物料变更确认: both sides of a comparison are on screen', async ({ page }) => {
      await open(page, width, { actor: 'puller', scenario: 'governed', tab: 'refresh-queue', projectNo: SYN_PROJECT_A })
      const table = page.getByTestId('stock-prep-refresh-comparison').first()
      await expect(table).toBeVisible()
      for (const label of ['原来', '现在', '对照']) {
        const box = await table.locator(`td[data-label="${label}"]`).first().boundingBox()
        expect(box!.x + box!.width, label).toBeLessThanOrEqual(width)
      }
      await expectTidy(page, PULL, 0)
    })

    test('物料变更确认: the change plan gets the solid button only once it can be confirmed', async ({ page }) => {
      await open(page, width, { actor: 'puller', scenario: 'governedChangePlan', tab: 'refresh-queue', projectNo: SYN_PROJECT_A })
      const confirm = page.getByTestId('stock-prep-refresh-change-plan-confirm')
      await expect(confirm).toBeDisabled()
      await expectTidy(page, PULL, 0)
      await page.getByTestId('stock-prep-refresh-change-plan-ack').locator('input').check()
      await page.getByTestId('stock-prep-refresh-change-plan-typed-project-no').fill(SYN_PROJECT_A)
      await expect(confirm).toBeEnabled()
      await expectTidy(page, PULL, 1)
    })
  })
}
