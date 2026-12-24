// Real-browser witness for the grid footer 「跳转到第 [ ] 行」 (客户反馈 2026-10-27, R74; binding brief item 1:
// 「直接滚到这一行并高亮」). After a jump, the focused row must lie inside the visible band
//   [sticky header cell bottom, min(scrollport bottom, sticky aggregation footer top)],
// under production CSS. jsdom has no sticky geometry, so the vitest specs pin only the scroll arithmetic.
import { expect, test, type Page } from '@playwright/test'
import { mkdirSync } from 'node:fs'

const OUT = 'verification-output'
const INPUT = '[data-testid="grid-row-jump-input"]'

type W = Window & { __GRID_ROW_JUMP__?: { ready: boolean; selects: string[]; goToPage: number[]; offset: () => number } }

type Placement = { rowNumber: string | null; top: number; bottom: number; bandTop: number; bandBottom: number; windowed: boolean }

async function open(page: Page, query: string, errs: string[]): Promise<void> {
  page.on('console', (m) => { if (m.type() === 'error') errs.push(`console: ${m.text()}`) })
  page.on('pageerror', (e) => errs.push(`pageerror: ${String(e)}`))
  await page.setViewportSize({ width: 1100, height: 600 })
  await page.goto(`/verification/grid-row-jump-harness.html?${query}`, { waitUntil: 'domcontentloaded' })
  await page.waitForFunction(() => (window as W).__GRID_ROW_JUMP__?.ready === true, null, { timeout: 60_000 })
}

// Types the row number, presses Enter, waits until that record is the latest select (a loaded row selects at once,
// an unloaded one after its page lands), then lets the scroll settle.
async function jump(page: Page, value: string, recordId: string): Promise<void> {
  const before = await page.evaluate(() => (window as W).__GRID_ROW_JUMP__!.selects.length)
  await page.locator(INPUT).fill(value)
  await page.locator(INPUT).press('Enter')
  await page.waitForFunction(([n, id]) => {
    const s = (window as W).__GRID_ROW_JUMP__!.selects
    return s.length > n && s[s.length - 1] === id
  }, [before, recordId] as const, { timeout: 10_000 })
  await page.waitForTimeout(250)
}

async function placement(page: Page): Promise<Placement> {
  return page.evaluate((): Placement => {
    const wrap = document.querySelector('.meta-grid__table-wrap') as HTMLElement
    const wr = wrap.getBoundingClientRect()
    const th = (document.querySelector('.meta-grid__table thead th') as HTMLElement).getBoundingClientRect()
    const foot = document.querySelector('tfoot.meta-grid__foot td') as HTMLElement | null
    const bandTop = Math.max(wr.top + wrap.clientTop, th.bottom)
    const bandBottom = Math.min(wr.top + wrap.clientTop + wrap.clientHeight, foot ? foot.getBoundingClientRect().top : Number.POSITIVE_INFINITY)
    const row = document.querySelector('tbody tr.meta-grid__row--focused') as HTMLElement | null
    const r = row?.getBoundingClientRect()
    return {
      rowNumber: row?.querySelector('.meta-grid__row-num span')?.textContent?.trim() ?? null,
      top: r?.top ?? Number.NaN,
      bottom: r?.bottom ?? Number.NaN,
      bandTop,
      bandBottom,
      windowed: document.querySelector('[data-test="grid-top-spacer"], [data-test="grid-bottom-spacer"]') !== null,
    }
  })
}

function expectInBand(p: Placement, rowNumber: string, label: string): void {
  // eslint-disable-next-line no-console
  console.log(`[grid-row-jump] ${label}: ${JSON.stringify(p)}`)
  expect(p.rowNumber, `${label}: focused row`).toBe(rowNumber)
  // Half a pixel of slack for fractional row heights.
  expect(p.top, `${label}: row top below the sticky header`).toBeGreaterThanOrEqual(p.bandTop - 0.5)
  expect(p.bottom, `${label}: row bottom above the scrollport bottom / aggregation footer`).toBeLessThanOrEqual(p.bandBottom + 0.5)
}

for (const manual of ['reader', 'writer']) {
  test(`manual row filter stays on the left, beside any create action (${manual})`, async ({ page }) => {
    const errs: string[] = []
    await open(page, `manual=${manual}&mode=paged&total=300&size=50`, errs)
    const footer = page.locator('.meta-grid__pagination')
    const filter = page.getByTestId('grid-manual-row-filter')
    const add = page.getByTestId('grid-footer-add-manual-row')
    await expect(add).toHaveCount(manual === 'writer' ? 1 : 0)
    const first = manual === 'writer' ? add : filter
    for (const width of [1100, 360]) {
      await page.setViewportSize({ width, height: 600 })
      const left = await footer.evaluate(el => el.getBoundingClientRect().left + parseFloat(getComputedStyle(el).paddingLeft))
      expect((await first.boundingBox())!.x).toBeCloseTo(left, 0)
      if (width === 1100 && manual === 'writer') {
        const a = (await add.boundingBox())!
        expect((await filter.boundingBox())!.x - (a.x + a.width)).toBeLessThanOrEqual(12)
      }
      await filter.click()
      expect((await first.boundingBox())!.x).toBeCloseTo(left, 0)
      expect(await footer.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true)
      await expect(page.getByTestId('grid-row-jump-last')).toBeInViewport()
    }
    expect(errs).toEqual([])
  })
}

test('short landscape keeps the keyboard focus ring inside the scrolling footer', async ({ page, browserName }) => {
  const errs: string[] = []
  await open(page, 'mode=paged&total=51&size=50', errs)
  await page.setViewportSize({ width: 480, height: 320 })
  await page.locator('#app').evaluate(el => { el.style.height = '118px' })
  await page.getByTestId('grid-row-jump-input').focus()
  const tabKey = browserName === 'webkit' && process.platform === 'darwin' ? 'Alt+Tab' : 'Tab'
  await page.keyboard.press(tabKey)
  await page.keyboard.press(tabKey)
  const last = page.getByTestId('grid-row-jump-last')
  await expect(last).toBeFocused()
  await expect.poll(() => last.evaluate((el) => {
    const pager = el.closest('.meta-grid__pagination')
    if (!(pager instanceof HTMLElement) || !el.matches(':focus-visible')) return false
    const style = getComputedStyle(el)
    const width = parseFloat(style.outlineWidth)
    const color = style.outlineColor.replace(/\s/g, '')
    if (style.outlineStyle === 'none' || width <= 0 || color === 'transparent' || color === 'rgba(0,0,0,0)') return false
    const outset = Math.max(0, width + parseFloat(style.outlineOffset))
    const left = pager.getBoundingClientRect().left + pager.clientLeft
    const button = el.getBoundingClientRect()
    return button.left - outset >= left - 0.5 && button.right + outset <= left + pager.clientWidth + 0.5
  })).toBe(true)
  expect(errs).toEqual([])
})

for (const width of [480, 568, 769]) {
  test(`short landscape keeps the last row reachable at ${width}px`, async ({ page }) => {
    const errs: string[] = []
    await open(page, 'mode=paged&total=51&size=50', errs)
    await page.setViewportSize({ width, height: 320 })
    // Above 768px the sheet sidebar also takes 240px.
    await page.locator('#app').evaluate((el, w) => {
      el.style.height = '118px'
      el.style.width = w > 768 ? '528px' : '100%'
    }, width)
    await page.getByTestId('grid-row-jump-last').click()
    await expect.poll(() => page.evaluate(() => (window as W).__GRID_ROW_JUMP__!.selects.at(-1))).toBe('r50')
    await expect.poll(async () => {
      const p = await placement(page)
      const center = (p.top + p.bottom) / 2
      return p.rowNumber === '51' && center >= p.bandTop && center < p.bandBottom
    }).toBe(true)
    await page.getByText('Item 51', { exact: true }).click({ trial: true })
    expect(errs).toEqual([])
  })
}

for (const mode of ['all', 'paged']) {
  test(`last-row button reaches the visible end above the sticky footer (${mode})`, async ({ page }) => {
    const errs: string[] = []
    await open(page, `mode=${mode}&total=1997&size=50&agg=1`, errs)
    await page.getByTestId('grid-row-jump-last').click()
    await expect(page.locator(INPUT)).toHaveValue('1997')
    await expect.poll(() => page.evaluate(() => (window as W).__GRID_ROW_JUMP__!.selects.at(-1))).toBe('r1996')
    await expect.poll(async () => {
      const p = await placement(page)
      return p.rowNumber === '1997' && p.top >= p.bandTop - 0.5 && p.bottom <= p.bandBottom + 0.5
    }).toBe(true)
    expect(await page.evaluate(() => (window as W).__GRID_ROW_JUMP__!.goToPage)).toEqual(mode === 'paged' ? [40] : [])
    expect(errs).toEqual([])
  })
}

test('windowed (2000 rows held): jumps down to 4-digit rows and back up land inside the visible band', async ({ page }) => {
  mkdirSync(OUT, { recursive: true })
  const errs: string[] = []
  await open(page, 'mode=all&total=2000&size=50', errs)
  await jump(page, '90', 'r89')
  expectInBand(await placement(page), '90', 'windowed jump 90 (down)')
  await jump(page, '1500', 'r1499')
  const down = await placement(page)
  expect(down.windowed, 'the 2000-row set is windowed').toBe(true)
  expectInBand(down, '1500', 'windowed jump 1500 (down)')
  await page.screenshot({ path: `${OUT}/grid-row-jump-windowed-1500.png` })
  await jump(page, '500', 'r499')
  expectInBand(await placement(page), '500', 'windowed jump 500 (up)')
  expect(errs, `console/page errors:\n${errs.join('\n')}`).toEqual([])
})

test('windowed with the sticky aggregation footer: a jump to the last row clears the footer', async ({ page }) => {
  const errs: string[] = []
  await open(page, 'mode=all&total=2000&size=50&agg=1', errs)
  await jump(page, '2000', 'r1999')
  expectInBand(await placement(page), '2000', 'windowed + footer jump 2000 (last)')
  await jump(page, '1200', 'r1199')
  expectInBand(await placement(page), '1200', 'windowed + footer jump 1200 (up)')
  expect(errs, `console/page errors:\n${errs.join('\n')}`).toEqual([])
})

test('paged, 50 rows per page (not windowed): a jump to another page, then up on that page, then back to page 1', async ({ page }) => {
  mkdirSync(OUT, { recursive: true })
  const errs: string[] = []
  await open(page, 'mode=paged&total=1000&size=50', errs)
  await jump(page, '800', 'r799')
  const landed = await placement(page)
  expect(landed.windowed, '50 rows are not windowed').toBe(false)
  expect(await page.evaluate(() => (window as W).__GRID_ROW_JUMP__!.offset())).toBe(750)
  expectInBand(landed, '800', 'paged jump 800 (page 16 lands)')
  await jump(page, '760', 'r759')
  expectInBand(await placement(page), '760', 'paged jump 760 (up, same page)')
  await page.screenshot({ path: `${OUT}/grid-row-jump-paged-760-up.png` })
  await jump(page, '800', 'r799')
  // Page 1 lands with the scroll position page 16 left behind; row 5 lies above it.
  await jump(page, '5', 'r4')
  expect(await page.evaluate(() => (window as W).__GRID_ROW_JUMP__!.offset())).toBe(0)
  expectInBand(await placement(page), '5', 'paged jump 5 (page 1 lands, up)')
  expect(errs, `console/page errors:\n${errs.join('\n')}`).toEqual([])
})

test('paged with the sticky aggregation footer: a jump down on the page clears the footer', async ({ page }) => {
  const errs: string[] = []
  await open(page, 'mode=paged&total=1000&size=50&agg=1', errs)
  await jump(page, '40', 'r39')
  expectInBand(await placement(page), '40', 'paged + footer jump 40 (down)')
  await jump(page, '3', 'r2')
  expectInBand(await placement(page), '3', 'paged + footer jump 3 (up)')
  expect(errs, `console/page errors:\n${errs.join('\n')}`).toEqual([])
})

// R78 known limitation e: a keyboard move that changes the focused row must leave it in the same band as the jump.
// A click on the row's first cell focuses it (DOM focus goes to the grid root); then each key press selects the next
// record. Waits until the expected record is the latest select, then lets the scroll settle.
async function clickRow(page: Page, ri: number, recordId: string): Promise<void> {
  const before = await page.evaluate(() => (window as W).__GRID_ROW_JUMP__!.selects.length)
  await page.locator(`td[data-ri="${ri}"][data-ci="0"]`).click()
  await page.waitForFunction(([n, id]) => {
    const s = (window as W).__GRID_ROW_JUMP__!.selects
    return s.length > n && s[s.length - 1] === id
  }, [before, recordId] as const, { timeout: 10_000 })
}

async function keys(page: Page, key: string, times: number, recordId: string): Promise<void> {
  for (let i = 0; i < times; i++) await page.keyboard.press(key)
  await page.waitForFunction((id) => {
    const s = (window as W).__GRID_ROW_JUMP__!.selects
    return s[s.length - 1] === id
  }, recordId, { timeout: 10_000 })
  await page.waitForTimeout(250)
}

test('keyboard, windowed (2000 rows held): ArrowDown past the viewport and ArrowUp back under the header stay inside the visible band', async ({ page }) => {
  const errs: string[] = []
  await open(page, 'mode=all&total=2000&size=50', errs)
  await clickRow(page, 0, 'r0')
  await keys(page, 'ArrowDown', 40, 'r40')
  const down = await placement(page)
  expect(down.windowed, 'the 2000-row set is windowed').toBe(true)
  expectInBand(down, '41', 'keyboard windowed ArrowDown x40 (row 41)')
  await keys(page, 'ArrowUp', 30, 'r10')
  expectInBand(await placement(page), '11', 'keyboard windowed ArrowUp x30 (row 11)')
  expect(errs, `console/page errors:\n${errs.join('\n')}`).toEqual([])
})

test('keyboard, windowed with the sticky aggregation footer: ArrowDown clears the footer, ArrowUp clears the header', async ({ page }) => {
  const errs: string[] = []
  await open(page, 'mode=all&total=2000&size=50&agg=1', errs)
  await clickRow(page, 0, 'r0')
  await keys(page, 'ArrowDown', 30, 'r30')
  expectInBand(await placement(page), '31', 'keyboard windowed + footer ArrowDown x30 (row 31)')
  await keys(page, 'ArrowUp', 25, 'r5')
  expectInBand(await placement(page), '6', 'keyboard windowed + footer ArrowUp x25 (row 6)')
  expect(errs, `console/page errors:\n${errs.join('\n')}`).toEqual([])
})

test('keyboard, paged, 50 rows per page (not windowed): ArrowDown past the viewport, ArrowRight wrapping to the next row, and ArrowUp back under the header', async ({ page }) => {
  mkdirSync(OUT, { recursive: true })
  const errs: string[] = []
  await open(page, 'mode=paged&total=1000&size=50', errs)
  await clickRow(page, 0, 'r0')
  await keys(page, 'ArrowDown', 30, 'r30')
  const down = await placement(page)
  expect(down.windowed, '50 rows are not windowed').toBe(false)
  expectInBand(down, '31', 'keyboard paged ArrowDown x30 (row 31)')
  await page.screenshot({ path: `${OUT}/grid-row-keyboard-paged-31.png` })
  // Three fields: two presses walk to the last column, the third wraps to row 32.
  await keys(page, 'ArrowRight', 3, 'r31')
  expectInBand(await placement(page), '32', 'keyboard paged ArrowRight wrap (row 32)')
  await keys(page, 'ArrowUp', 26, 'r5')
  expectInBand(await placement(page), '6', 'keyboard paged ArrowUp x26 (row 6)')
  expect(errs, `console/page errors:\n${errs.join('\n')}`).toEqual([])
})

test('keyboard, paged with the sticky aggregation footer: ArrowDown to the last row clears the footer, ArrowUp clears the header', async ({ page }) => {
  const errs: string[] = []
  await open(page, 'mode=paged&total=1000&size=50&agg=1', errs)
  await clickRow(page, 0, 'r0')
  await keys(page, 'ArrowDown', 49, 'r49')
  expectInBand(await placement(page), '50', 'keyboard paged + footer ArrowDown x49 (row 50, last on the page)')
  await keys(page, 'ArrowUp', 44, 'r5')
  expectInBand(await placement(page), '6', 'keyboard paged + footer ArrowUp x44 (row 6)')
  expect(errs, `console/page errors:\n${errs.join('\n')}`).toEqual([])
})
