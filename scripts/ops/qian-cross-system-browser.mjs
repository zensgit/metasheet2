#!/usr/bin/env node

import { createRequire } from 'node:module'
import { isDeepStrictEqual } from 'node:util'
import { cleanChildEnvironment, inCleanChild, isolatedWorkerFlag, runCleanChild } from './qian-cross-system-environment.mjs'
import {
  QianAcceptanceError,
  isMain,
  mutateSyntheticFixture,
  readArgs,
  readPrivateJson,
  receiptBoundary,
  requireCheck,
  validatePlmManifest,
  writerExecutionId,
  writerRecordId,
} from './qian-cross-system-fixture.mjs'

const require = createRequire(import.meta.url)
const draftPath = '/api/multitable/business-assistant/follow-up-drafts'
const purchasePath = '/api/multitable/business-assistant/purchase-query'
const pendingQueries = new WeakMap()
const sourcePathPattern = /^\/api\/multitable\/sheets\/[^/]+\/business-assistant\/follow-up\/items\/[^/]+\/source$/
const reviewResponses = new WeakMap()
const pendingEdits = new WeakMap()
const workFields = {
  status: '跟进中', owner: 'Synthetic purchaser', note: '核对到货日期\n等待供应商答复', dueDate: '2025-02-28',
}
const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/
const reviewLabel = /复核对应备料行|Review linked stock row/
const panelId = 'stock-prep-occurrence-review'
const createLabel = /生成备料复核表|Create a stock review table/
const confirmLabel = /确认创建并打开跟进表|Confirm and open follow-up table/
const recordLabel = /打开对应备料行|Open linked stock row/

export function localOrigin(value) {
  let url
  try {
    url = new URL(value)
  } catch {
    throw new QianAcceptanceError('LOCAL_HTTP_ORIGIN_REQUIRED')
  }
  requireCheck(url.protocol === 'http:' && url.hostname === '127.0.0.1' && url.port
    && !url.username && !url.password && url.pathname === '/' && !url.search && !url.hash,
  'LOCAL_HTTP_ORIGIN_REQUIRED')
  return url.origin
}

function validateFixtures(plm, stock) {
  validatePlmManifest(plm)
  requireCheck(stock?.version === 1 && stock.synthetic === true && stock.receiptBoundary === receiptBoundary
    && stock.tenantId === plm.tenant && stock.drawingNumber === plm.drawingNumber
    && /^QIAN-SYN-[0-9a-f]{16}$/.test(stock.projectNo)
    && /^sheet_[0-9a-f]{24}$/.test(stock.sheetId)
    && /^view_[0-9a-f]{24}$/.test(stock.viewId)
    && /^base_qian_g4_[0-9a-f]{16}$/.test(stock.baseId)
    && Array.isArray(stock.positions) && stock.positions.length === 2
    && plm.positions.every(position => stock.positions.some(row => row?.name === position.name
      && row.destinationKey === position.destinationKey && writerRecordId.test(row.recordId)))
    && writerRecordId.test(stock.purchaseRootRecordId)
    && new Set([stock.purchaseRootRecordId, ...stock.positions.map(row => row.recordId)]).size === 3
    && writerExecutionId.test(stock.writerEvidence?.firstExecutionId) && writerExecutionId.test(stock.writerEvidence?.retryExecutionId)
    && stock.writerEvidence.firstExecutionId !== stock.writerEvidence.retryExecutionId, 'FIXTURE_MANIFEST_MISMATCH')
  for (const account of [plm.accounts?.purchaser, plm.accounts?.restrictedEngineer, stock.accounts?.purchaser, stock.accounts?.restricted]) {
    requireCheck([account?.login, account?.password].every(value => typeof value === 'string' && value.length > 0), 'MISSING_FIXTURE_ACCOUNT')
  }
}

export function allowBrowserRequest(url, method, endpoints) {
  if (![endpoints.plm, endpoints.web, endpoints.api].includes(url.origin)) return false
  if (['GET', 'HEAD', 'OPTIONS'].includes(method)) return true
  if (url.origin === endpoints.plm) return method === 'POST' && url.pathname === '/api/v1/auth/login'
  // The authenticated transport probe only echoes the method and touches no records.
  if (url.pathname === '/api/method-probe') return ['POST', 'DELETE'].includes(method)
  if (method !== 'POST') return false
  if (url.pathname === purchasePath) return url.href === url.origin + purchasePath
  return url.pathname === '/api/auth/login' || url.pathname === draftPath
    || /^\/api\/multitable\/business-assistant\/follow-up-drafts\/[^/]+\/commit$/.test(url.pathname)
}

// The normal browser policy denies every PATCH. A save can consume this exact
// request once, on the frame that created the synthetic follow-up table.
export function purchaseEditPermit(frame, endpoints, table, item) {
  requireCheck(table.sheetId?.startsWith('sheet_') && uuid.test(table.sheetId.slice(6))
    && table.viewId?.startsWith('view_') && uuid.test(table.viewId.slice(5))
    && uuid.test(item.id) && item.version === 1, 'PURCHASE_EDIT_SCOPE_REQUIRED')
  const path = `/api/multitable/sheets/${table.sheetId}/business-assistant/follow-up/items/${item.id}`
  const body = { viewId: table.viewId, version: item.version, ...workFields }
  let used = false
  return {
    path,
    consume(request) {
      if (used || request.method() !== 'PATCH' || request.frame() !== frame
        || ![endpoints.web + path, endpoints.api + path].includes(request.url())) return false
      try {
        if (!isDeepStrictEqual(request.postDataJSON(), body)) return false
      } catch {
        return false
      }
      used = true
      return true
    },
  }
}

function reviewData(page, response, code) {
  const data = reviewResponses.get(page.context())?.get(response.request())?.data
  requireCheck(data, code)
  return data
}

async function newSession(browser, locale, endpoints, observations) {
  const context = await browser.newContext({ locale, serviceWorkers: 'block' })
  const proofs = new WeakMap()
  reviewResponses.set(context, proofs)
  context.setDefaultTimeout(15_000)
  context.setDefaultNavigationTimeout(30_000)
  await context.routeWebSocket('**/*', socket => socket.close())
  await context.route('**/*', async route => {
    const request = route.request()
    const url = new URL(request.url())
    const purchaseQuery = url.pathname === purchasePath && request.method() === 'POST'
    const allowed = allowBrowserRequest(url, request.method(), endpoints)
    if (purchaseQuery ? !allowed || !pendingQueries.get(context)?.(request) : !allowed && !pendingEdits.get(context)?.consume(request)) {
      observations.blocked++
      await route.abort()
      return
    }
    const target = url.origin !== endpoints.plm && url.pathname.startsWith('/api/')
      ? new URL(url.pathname + url.search, endpoints.api) : url
    try {
      const response = await route.fetch({ url: target.href, maxRedirects: 0, timeout: 15_000 })
      const location = response.headers().location
      // Chromium can follow a redirect without reinvoking this route handler. The only
      // expected redirect is the PLM handoff, checked explicitly in openPosition.
      if (response.status() >= 300 && response.status() < 400 && location) {
        observations.blocked++
        await route.abort()
        return
      }
      // A successful commit navigates immediately. Capture the real API payload before
      // Chromium discards its response body on that navigation.
      if (response.ok() && (url.pathname === draftPath || url.pathname.startsWith(draftPath + '/')
        || sourcePathPattern.test(url.pathname))) {
        const payload = await response.json().catch(() => null)
        if (payload) proofs.set(request, payload)
      }
      await route.fulfill({ response })
    } catch {
      observations.proxyFailures++
      await route.abort().catch(() => {})
    }
  })
  return context
}

async function stockLogin(context, endpoint, account) {
  const page = await context.newPage()
  await page.goto(endpoint + '/login')
  await page.locator('input[autocomplete="username"]').fill(account.login)
  await page.locator('input[type="password"]').fill(account.password)
  await page.locator('button[type="submit"]').click()
  await page.waitForFunction(() => Boolean(localStorage.getItem('auth_token')))
  return page
}

// The PLM handoff opens a different UI from the project board. Exercise the actual
// launchers separately, with the same session and data used to verify the handoff.
async function verifyBoardAssistant(page, web, stock, locale, expect) {
  const zh = locale === 'zh-CN'
  const path = `/api/integration/stock-preparation/projects/${stock.projectNo}/board`
  const url = new URL('/stock-prep', web)
  url.search = new URLSearchParams({ tab: 'project-board', projectNo: stock.projectNo }).toString()
  await step('BOARD_ASSISTANT_ENTRY_UNAVAILABLE', async () => {
    await page.goto(url.href)
    await page.getByTestId('open-stock-prep-assistant').click()
  })
  const panel = page.getByTestId('stock-prep-assistant')
  const [response] = await step('BOARD_ASSISTANT_READ_MISSING', () => Promise.all([
    serverResponse(page, 'GET', path),
    panel.getByRole('button', { name: zh ? '当前项目有多少有效备料行？' : 'How many active stock-preparation rows are there?', exact: true }).click(),
  ]))
  requireStatus(response.status(), [200], 'BOARD_ASSISTANT_READ_FAILED')
  const board = (await response.json())?.data
  requireCheck(board?.tenantId === stock.tenantId && board.projectNo === stock.projectNo && board.pullTargetReady === true
    && board.activePulledRowCount === 3 && board.pulledRowCountBounded === false
    && board.fillTarget?.sheetId === stock.sheetId && board.fillTarget.viewId === stock.viewId,
  'BOARD_ASSISTANT_SOURCE_MISMATCH')
  await step('BOARD_ASSISTANT_ANSWER_MISMATCH', async () => {
    await expect(panel.getByRole('status')).toContainText(zh ? '当前项目有 3 行有效备料记录。' : 'This project has 3 active stock-preparation rows.')
    await expect(panel.getByRole('status')).toContainText(stock.projectNo)
  })
}

async function verifyViewAssistant(page, web, stock, locale, expectedRows, expect) {
  const zh = locale === 'zh-CN'
  await step('VIEW_ASSISTANT_ENTRY_UNAVAILABLE', async () => {
    await page.goto(`${web}/multitable/${stock.sheetId}/${stock.viewId}`)
    await page.locator('[data-action="open-business-assistant"]').click()
  })
  const panel = page.getByTestId('business-assistant')
  const [response] = await step('VIEW_ASSISTANT_COUNT_MISSING', () => Promise.all([
    page.waitForResponse(entry => {
      const url = new URL(entry.url())
      return entry.request().method() === 'GET' && url.pathname === '/api/multitable/view'
        && url.searchParams.get('assistant') === 'true' && url.searchParams.get('assistantDetail') === 'count'
        && url.searchParams.get('sheetId') === stock.sheetId && url.searchParams.get('viewId') === stock.viewId
    }),
    panel.getByRole('button', { name: zh ? '统计当前视图记录' : 'Count current view records', exact: true }).click(),
  ]))
  requireStatus(response.status(), [200], 'VIEW_ASSISTANT_COUNT_FAILED')
  requireCheck(isDeepStrictEqual(await response.json(), { ok: true, data: { count: expectedRows } }), 'VIEW_ASSISTANT_VISIBILITY_MISMATCH')
  await step('VIEW_ASSISTANT_ANSWER_MISMATCH', () => expect(panel.getByTestId('assistant-count-result').locator('strong'))
    .toHaveText(zh ? `「Stock entry」共有 ${expectedRows} 条可读记录` : `${expectedRows} readable records in “Stock entry”`))
}

async function plmLogin(context, endpoint, manifest, account) {
  const page = await context.newPage()
  await page.goto(endpoint + '/login?next=/home')
  await page.locator('#tenant-id').fill(manifest.tenant)
  await page.locator('#org-id').fill(manifest.org)
  await page.locator('#username').fill(account.login)
  await page.locator('#password').fill(account.password)
  await Promise.all([
    page.waitForURL(url => url.origin === endpoint && url.pathname === '/home'),
    page.locator('button[type="submit"]').click(),
  ])
  return page
}

function homeComparison(endpoint, manifest) {
  const url = new URL('/home', endpoint)
  url.search = new URLSearchParams({
    qian_part: manifest.rootItemId,
    qian_question: 'compare',
    before_baseline: manifest.beforeBaselineId,
    after_baseline: manifest.afterBaselineId,
  }).toString()
  return url.href
}

async function compare(page, endpoint, manifest, surface) {
  if (surface === 'home') {
    await page.goto(homeComparison(endpoint, manifest))
  } else {
    await page.goto(endpoint + '/workspace')
    await page.locator('#item-id').fill(manifest.rootItemId)
    await page.locator('#qian-launcher').click()
    await page.locator('#qian-versions').click()
    await page.locator('#qian-before').selectOption(manifest.beforeBaselineId)
    await page.locator('#qian-after').selectOption(manifest.afterBaselineId)
    const [response] = await Promise.all([
      page.waitForResponse(entry => {
        const url = new URL(entry.url())
        return url.origin === endpoint && url.pathname === `/api/v1/products/${manifest.rootItemId}`
          && url.searchParams.get('projection') === 'frozen_bom_comparison'
          && url.searchParams.get('before_baseline') === manifest.beforeBaselineId
          && url.searchParams.get('after_baseline') === manifest.afterBaselineId
          && entry.request().method() === 'GET'
      }),
      page.locator('#qian-compare').click(),
    ])
    return response
  }
}

function stockLink(endpoint, position) {
  const url = new URL('/stock-prep', endpoint)
  url.searchParams.set('bomReview', position.destinationKey)
  return url.href
}

function serverResponse(page, method, path) {
  return page.waitForResponse(response => {
    const { pathname } = new URL(response.url())
    return response.request().method() === method && (typeof path === 'string' ? pathname === path : path.test(pathname))
  })
}

async function openPosition(context, plmPage, endpoints, plmPosition, stockPosition, expect) {
  const links = plmPage.getByRole('link', { name: reviewLabel })
  await expect(links).toHaveCount(2)
  const link = links.filter({ hasText: plmPosition.lineId })
  await expect(link).toHaveCount(1)
  const href = new URL(await link.getAttribute('href'), endpoints.plm)
  requireCheck(href.origin === endpoints.plm && href.searchParams.get('qian_stock_review') === plmPosition.reviewKey,
    'PLM_POSITION_LINK_MISMATCH')
  // The browser context supplies its real PLM session, but never auto-follows a Location.
  const redirect = await context.request.get(href.href, { maxRedirects: 0 })
  const location = redirect.headers().location
  requireCheck(redirect.status() === 303 && location, 'PLM_POSITION_HANDOFF_NOT_REDIRECTED')
  const destination = new URL(location, href)
  requireCheck(destination.origin === endpoints.web && destination.pathname === '/stock-prep'
    && !destination.username && !destination.password && !destination.hash
    && destination.searchParams.get('tab') === 'project-board'
    && destination.searchParams.get('bomReview') === stockPosition.destinationKey
    && destination.searchParams.size === 2, 'PLM_POSITION_DESTINATION_MISMATCH')
  const stockPage = await context.newPage()
  await stockPage.goto(destination.href)
  return stockPage
}

async function prepareTable(page, stock, positionName) {
  const panel = page.getByTestId(panelId)
  await panel.getByRole('button', { name: createLabel }).click()
  const form = panel.locator('.follow-up-table')
  await form.locator('select').selectOption(stock.baseId)
  await form.locator('input').fill(`Synthetic Qian position review ${positionName}`)
  return form
}

function requireStatus(status, accepted, code) {
  if (accepted.includes(status)) return
  const error = new QianAcceptanceError(code)
  error.status = status
  throw error
}

async function step(code, operation) {
  try {
    return await operation()
  } catch (error) {
    if (error instanceof QianAcceptanceError) throw error
    throw new QianAcceptanceError(code)
  }
}

async function confirmTable(page, web, form, draft, stock) {
  const [created] = await step('REVIEW_CONFIRM_REQUEST_MISSING', () => Promise.all([
    serverResponse(page, 'POST', `${draftPath}/${draft.draftId}/commit`),
    form.getByRole('button', { name: confirmLabel }).click(),
  ]))
  requireStatus(created.status(), [201], 'REVIEW_TABLE_NOT_CREATED')
  const table = reviewData(page, created, 'REVIEW_TABLE_RESPONSE_MISSING')
  requireCheck(table?.baseId === stock.baseId && table.sheetId && table.viewId && table.sheetId !== stock.sheetId, 'REVIEW_TABLE_TARGET_MISMATCH')
  await step('REVIEW_TABLE_NAVIGATION_FAILED', () =>
    page.waitForURL(url => url.origin === web && url.pathname === `/multitable/${table.sheetId}/${table.viewId}`))
  return table
}

// Use the ordinary grid as an independent reference. Never send the returned
// cells, notes or identifiers to the runtime report.
async function purchaseSnapshot(page, stock) {
  const params = new URLSearchParams({ sheetId: stock.sheetId, viewId: stock.viewId, limit: '200', offset: '0' })
  const { status, data } = await stockRequest(page, '/api/multitable/view?' + params)
  requireCheck(status === 200 && data?.id === stock.sheetId && data.view?.id === stock.viewId
    && data.rows?.length === 3 && !data.meta?.warnings?.length
    && data.rows.every(row => Number.isSafeInteger(row.version) && row.version > 0), 'PURCHASE_GRID_UNAVAILABLE')
  const field = name => {
    const matches = data.fields.filter(f => f.name === name)
    requireCheck(matches.length === 1 && matches[0].id, 'PURCHASE_GRID_FIELD_MISSING')
    return matches[0].id
  }
  const option = field('自制/外购')
  const project = field('项目号')
  const reply = field('采购回复')
  const done = field('采购完成')
  const code = field('图号')
  const name = field('名称')
  const matches = data.rows.filter(row => row.data[option] === '外购' && !row.data[reply])
  requireCheck(matches.length === 1 && matches[0].id === stock.purchaseRootRecordId
    && matches[0].data[code] === 'QIAN-SYNTHETIC-ROOT' && matches[0].data[done] === false, 'PURCHASE_GRID_MATCH_MISMATCH')
  for (const position of stock.positions) {
    const cells = data.rows.find(row => row.id === position.recordId)?.data
    requireCheck(cells?.[option] === (position.name === 'left' ? '外购' : '自制')
      && cells[done] === (position.name === 'right')
      && cells[reply] === `Synthetic ${position.name} reply`, 'PURCHASE_GRID_REPLY_MISMATCH')
  }
  const rows = new Map(data.rows.map(row => [row.id, { version: row.version, data: row.data }]))
  requireCheck(rows.size === 3 && data.rows.every(row => row.data[project] === stock.projectNo)
    && rows.get(stock.purchaseRootRecordId)?.data[name] === 'Synthetic', 'PURCHASE_GRID_MATCH_MISMATCH')
  return { rows, option, project, reply, done, code, name, viewName: data.view.name }
}

async function verifyFollowUpConversation(page, table, saved, expect) {
  const panel = page.getByTestId('business-assistant')
  const input = panel.getByTestId('assistant-question')
  const result = panel.getByTestId('assistant-follow-up-result')
  const path = `/api/multitable/sheets/${table.sheetId}/business-assistant/follow-up`
  await page.locator('[data-action="open-business-assistant"]').click()
  let reads = 0
  for (const [text, format] of [['其中哪些已经逾期', 'list'], ['这些里面逾期的有几条？', 'count'], ['其中逾期的谁在跟？', 'owners']]) {
    await input.fill(text)
    const [response] = await Promise.all([serverResponse(page, 'GET', path), input.press('Enter')])
    requireStatus(response.status(), [200], 'FOLLOW_UP_CONTEXT_READ_FAILED')
    const params = new URL(response.url()).searchParams
    const list = (await response.json())?.data
    requireCheck(params.get('viewId') === table.viewId && !params.has('purpose')
      && list?.viewId === table.viewId && isDeepStrictEqual(list.items, [saved]), 'FOLLOW_UP_CONTEXT_SCOPE_MISMATCH')
    await expect(result).toHaveAttribute('data-format', format)
    await expect(result).toContainText('已逾期')
    await expect(result).toContainText(/\b1\b/)
    if (format === 'count') await expect(result.locator('li')).toHaveCount(0)
    else await expect(result.locator('li')).toContainText(saved.label)
    if (format === 'owners') await expect(result).toContainText(workFields.owner)
    else await expect(result).not.toContainText(workFields.owner)
    await expect(result).not.toContainText(workFields.note)
    reads++
  }
  await panel.getByTestId('assistant-close').click()
  await expect(panel).toBeHidden()
  return reads
}

async function checkPurchaseEdit(page, endpoints, table, expect) {
  const follow = page.getByTestId('assistant-follow-up')
  const listPath = `/api/multitable/sheets/${table.sheetId}/business-assistant/follow-up?viewId=${table.viewId}`
  const read = async () => {
    const { status, data } = await stockRequest(page, listPath)
    requireCheck(status === 200 && data?.viewId === table.viewId && data.items?.length === 1, 'PURCHASE_LIST_MISMATCH')
    return data.items[0]
  }
  const item = await read()
  requireCheck(item.status === '待处理' && item.owner === '' && item.note === '' && item.dueDate === null
    && Object.keys(workFields).every(key => item.editableFields?.includes(key)), 'PURCHASE_ITEM_NOT_EDITABLE')
  const overdue = follow.getByTestId('follow-up-filter-overdue')
  const all = follow.getByTestId('follow-up-filter-all')
  const rows = follow.locator('tbody tr')
  await step('PURCHASE_UNDATED_FILTER_MISMATCH', async () => {
    await expect(rows).toHaveCount(1)
    await expect(rows.getByTestId('follow-up-overdue')).toHaveCount(0)
    await overdue.click()
    await expect(overdue).toHaveAttribute('aria-pressed', 'true')
    await expect(rows).toHaveCount(0)
    await all.click()
    await expect(all).toHaveAttribute('aria-pressed', 'true')
    await expect(rows).toHaveCount(1)
  })
  await step('PURCHASE_EDITOR_UNAVAILABLE', () => follow.getByTestId('follow-up-edit').click())
  await follow.getByTestId('follow-up-status').selectOption(workFields.status)
  await follow.getByTestId('follow-up-owner').fill(workFields.owner)
  await follow.getByTestId('follow-up-note').fill(workFields.note)
  await follow.getByTestId('follow-up-due-date').fill(workFields.dueDate)
  const permit = purchaseEditPermit(page.mainFrame(), endpoints, table, item)
  pendingEdits.set(page.context(), permit)
  try {
    const [save] = await step('PURCHASE_SAVE_REQUEST_MISSING', () => Promise.all([
      serverResponse(page, 'PATCH', permit.path),
      follow.getByTestId('follow-up-save').click(),
    ]))
    requireStatus(save.status(), [200], 'PURCHASE_EDIT_REJECTED')
    const result = await save.json()
    requireCheck(result.ok && result.data?.version === 2 && result.data.id === item.id, 'PURCHASE_EDIT_NOT_CONFIRMED')
  } finally {
    pendingEdits.delete(page.context())
  }
  await step('PURCHASE_EDITOR_NOT_CLOSED', () => expect(follow.getByTestId('follow-up-edit')).toBeVisible())
  await page.reload()
  const cells = rows.locator('td')
  await expect(cells).toHaveCount(6)
  await expect(cells.nth(1)).toHaveText(workFields.status)
  await expect(cells.nth(2)).toHaveText(workFields.owner)
  await expect(cells.nth(3)).toHaveText(workFields.note)
  const saved = await read()
  requireCheck(saved.id === item.id && saved.version === 2
    && Object.entries(workFields).every(([key, value]) => saved[key] === value), 'PURCHASE_EDIT_NOT_PERSISTED')
  await expect(cells.nth(4)).toContainText(workFields.dueDate)
  await expect(rows.getByTestId('follow-up-overdue')).toBeVisible()
  await expect(all).toHaveAttribute('aria-pressed', 'true')
  const followUpContextReads = await step('FOLLOW_UP_CONTEXT_MISMATCH', () =>
    verifyFollowUpConversation(page, table, saved, expect))
  const purchaseOverdueRows = await step('PURCHASE_OVERDUE_FILTER_MISMATCH', async () => {
    await expect(overdue).toHaveAttribute('aria-pressed', 'true')
    await expect(all).toHaveAttribute('aria-pressed', 'false')
    await expect(rows).toHaveCount(1)
    await expect(rows.getByTestId('follow-up-overdue')).toContainText('逾期')
    return rows.count()
  })
  await step('PURCHASE_COMPACT_REMINDER_CLIPPED', async () => {
    const desktop = page.viewportSize()
    try {
      await page.setViewportSize({ width: 390, height: 844 })
      await expect(page.locator('.mt-workbench__rail--collapsed')).toBeVisible()
      await expect(rows.getByTestId('follow-up-overdue')).toBeInViewport({ ratio: 1 })
      await expect(rows.getByTestId('follow-up-edit')).toBeInViewport({ ratio: 1 })
      await expect.poll(() => follow.locator('.follow-up__table-wrap').evaluate(el =>
        el.scrollWidth <= el.clientWidth,
      )).toBe(true)
    } finally {
      await page.setViewportSize(desktop)
    }
  })
  return { path: permit.path + '/source', purchaseOverdueRows, followUpContextReads }
}

export function verifyPurchaseDictionaryRead(params, view, stock, before) {
  const fields = view?.meta?.stockPreparationProcurementFields
  const options = view?.fields?.find(field => field.id === before.option)?.options
  const permission = view?.meta?.permissions?.viewPermissions?.[stock.viewId]
  requireCheck(params.size === 5 && isDeepStrictEqual(Object.fromEntries(params), {
    sheetId: stock.sheetId, viewId: stock.viewId, assistant: 'true', limit: '1', offset: '0',
  }) && view?.id === stock.sheetId && view.view?.id === stock.viewId && view.view.sheetId === stock.sheetId
    && view.view.name === before.viewName && view.rows?.length === 1 && before.rows.has(view.rows[0].id)
    && fields?.projectNo === before.project && fields.makeOrBuy === before.option && fields.procurementReply === before.reply
    && fields.procurementDone === before.done && fields.componentName === before.name && fields.componentCode === before.code
    && isDeepStrictEqual(options?.map(option => option.value), ['外购', '自制'])
    && permission?.canAccess === true && typeof permission.canConfigure === 'boolean', 'PURCHASE_DICTIONARY_MISMATCH')
  return permission.canConfigure
}

function purchaseBody(stock, before, intent) {
  return {
    sheetId: stock.sheetId, viewId: stock.viewId, projectNo: stock.projectNo,
    projectFieldId: before.project, fieldId: before.option, purchaseOption: '外购', intent, filters: {},
  }
}

// The aggregate returns evidence only for matching rows. Establish all three original
// identities and the exact match independently, without trusting the assistant's count.
export function verifyPurchaseContextRead(body, data, stock, before, intent, canConfigure) {
  const combined = intent === 'unanswered_unfinished_purchases'
  const ids = [stock.purchaseRootRecordId, ...stock.positions.map(position => position.recordId)]
  const expected = [...before.rows].filter(([, { data: cells }]) => cells[before.option] === '外购'
    && !cells[before.reply] && (!combined || cells[before.done] === false))
  requireCheck((combined || intent === 'unanswered_purchases') && isDeepStrictEqual(body, purchaseBody(stock, before, intent))
    && before.rows.size === 3 && isDeepStrictEqual(new Set(before.rows.keys()), new Set(ids))
    && [...before.rows.values()].every(row => row.data[before.project] === stock.projectNo)
    && expected.length === 1 && expected[0][0] === stock.purchaseRootRecordId, 'PURCHASE_CONTEXT_SCOPE_MISMATCH')
  const cells = expected[0][1].data
  requireCheck(isDeepStrictEqual(data, {
    sheetId: stock.sheetId, viewId: stock.viewId, projectNo: stock.projectNo, viewName: before.viewName,
    reviewed: before.rows.size, matched: expected.length, truncated: false, distinctMaterials: null,
    canCreateFollowUp: true, canSaveView: !combined && canConfigure,
    rows: [{ id: stock.purchaseRootRecordId, group: combined ? 'unanswered_unfinished' : 'unanswered',
      label: cells[before.name] + ' · ' + cells[before.code], manual: false, replyDate: null }],
  }), 'PURCHASE_CONTEXT_SCOPE_MISMATCH')
}

async function scopedPurchaseRead(page, stock, before, intent, ask) {
  const context = page.context()
  const expected = purchaseBody(stock, before, intent)
  pendingQueries.set(context, request => {
    if (request.frame() !== page.mainFrame()) return false
    try {
      if (!isDeepStrictEqual(request.postDataJSON(), expected)) return false
    } catch { return false }
    pendingQueries.delete(context)
    return true
  })
  try {
    const [response] = await Promise.all([serverResponse(page, 'POST', purchasePath), ask()])
    requireStatus(response.status(), [200], 'PURCHASE_CONTEXT_READ_FAILED')
    return response
  } finally {
    pendingQueries.delete(context)
  }
}

async function verifyPurchase(page, endpoints, stock, expect) {
  const before = await step('PURCHASE_GRID_READ_FAILED', () => purchaseSnapshot(page, stock))
  const project = new URLSearchParams({ tab: 'project-board', projectNo: stock.projectNo })
  await page.goto(endpoints.web + '/stock-prep?' + project)
  await page.getByTestId('open-stock-prep-assistant').click()
  const panel = page.getByTestId('stock-prep-assistant')
  const ask = async text => {
    await panel.getByRole('textbox', { name: '当前项目的问题', exact: true }).fill(text)
    await panel.getByRole('button', { name: '查询', exact: true }).click()
  }
  const label = 'Synthetic · QIAN-SYNTHETIC-ROOT'
  const name = 'Synthetic Qian purchase follow-up'
  const form = panel.locator('.follow-up-table')
  const purchaseContextReads = await step('PURCHASE_QUERY_MISMATCH', async () => {
    // The session allows no model requests. Switching question language must retain the scope.
    const [dictionary] = await Promise.all([
      serverResponse(page, 'GET', '/api/multitable/view'), ask('帮我看看哪些外购件还没回音啊？'),
    ])
    requireStatus(dictionary.status(), [200], 'PURCHASE_DICTIONARY_READ_FAILED')
    const canConfigure = verifyPurchaseDictionaryRead(new URL(dictionary.url()).searchParams, (await dictionary.json())?.data, stock, before)
    await expect(panel).toContainText('本项目的哪个选项代表外购？')
    const answer = panel.locator('.board-assistant__answer')
    const context = panel.getByTestId('purchase-context')
    let reads = 0
    for (const question of ['只看外购的', 'Which of those are still open?', '还剩几条？', '其中哪些已经逾期']) {
      const intent = reads === 0 ? 'unanswered_purchases' : 'unanswered_unfinished_purchases'
      const response = await scopedPurchaseRead(page, stock, before, intent, () => ask(question))
      verifyPurchaseContextRead(response.request().postDataJSON(), (await response.json())?.data, stock, before, intent, canConfigure)
      await expect(answer).toContainText(/本次核对\s*3\s*行有效记录，命中\s*1\s*行。/)
      await expect(panel.getByTestId('purchase-project-total')).toHaveText('已统计当前视图中你可见的全部项目记录。')
      await expect(answer.locator('section li button')).toHaveText([label])
      await expect(context).toContainText(reads === 0 ? '未回复' : '未回复且未完成')
      if (question === '还剩几条？') await expect(panel.getByTestId('purchase-count')).toContainText(/命中\s*1\s*行/)
      if (question === '其中哪些已经逾期') await expect(panel.getByTestId('purchase-deadline-hint')).toContainText('跟进截止日')
      reads++
    }
    await ask('把这些做成今天的跟进表')
    await form.locator('select').selectOption(stock.baseId)
    await form.locator('input').fill(name)
    return reads
  })
  const [preview] = await step('PURCHASE_PREVIEW_MISSING', () => Promise.all([
    serverResponse(page, 'POST', draftPath),
    form.getByRole('button', { name: '预览跟进表' }).click(),
  ]))
  requireStatus(preview.status(), [201], 'PURCHASE_PREVIEW_REJECTED')
  const source = preview.request().postDataJSON().source
  const draft = reviewData(page, preview, 'PURCHASE_PREVIEW_RESPONSE_MISSING')
  requireCheck(source.intent === 'unanswered_unfinished_purchases' && source.purchaseOption === '外购'
    && source.projectNo === stock.projectNo && source.viewId === stock.viewId && source.sheetId === stock.sheetId
    && draft.name === name && draft.baseId === stock.baseId && draft.recordCount === 1
    && draft.items?.length === 1 && draft.items[0].label === label, 'PURCHASE_PREVIEW_MISMATCH')
  await step('PURCHASE_PREVIEW_UI_MISMATCH', () => expect(form.locator('details li')).toHaveText([label]))
  const table = await confirmTable(page, endpoints.web, form, draft, stock)
  const follow = page.getByTestId('assistant-follow-up')
  await step('PURCHASE_TABLE_UI_MISMATCH', () =>
    expect(follow.locator('.follow-up__source > span')).toHaveText([label]))
  const { path, purchaseOverdueRows, followUpContextReads } = await step('PURCHASE_EDIT_FAILED', () =>
    checkPurchaseEdit(page, endpoints, table, expect))
  const [evidence] = await step('PURCHASE_SOURCE_REQUEST_MISSING', () => Promise.all([
    serverResponse(page, 'GET', path),
    follow.getByTestId('follow-up-source').click(),
  ]))
  const original = reviewData(page, evidence, 'PURCHASE_SOURCE_RESPONSE_MISSING')
  requireCheck(new URL(evidence.url()).searchParams.get('viewId') === table.viewId
    && original.baseId === stock.baseId && original.sheetId === stock.sheetId && original.viewId === stock.viewId
    && original.recordId === stock.purchaseRootRecordId, 'PURCHASE_SOURCE_MISMATCH')
  await verifyInspector(page, '图号', 'QIAN-SYNTHETIC-ROOT', expect)
  const after = await purchaseSnapshot(page, stock)
  requireCheck(isDeepStrictEqual(before, after), 'PURCHASE_SOURCE_CHANGED')
  return { purchaseGridRows: before.rows.size, purchaseMatches: draft.recordCount, purchaseTables: 1,
    purchaseContextReads, followUpContextReads, purchaseEditsPersisted: 1, purchaseOverdueRows,
    purchaseSources: 1, purchaseRowsUnchanged: after.rows.size }
}

async function verifyInspector(page, field, expected, expect) {
  await step('REVIEW_SOURCE_INSPECTOR_MISMATCH', async () => {
    await expect(page.getByTestId('record-inspector-copy-link')).toBeVisible()
    const value = page.locator('.meta-record-drawer__field')
      .filter({ has: page.getByText(field, { exact: true }) }).locator('.meta-record-drawer__value')
    await expect.poll(() => value.evaluate(node => node.querySelector('input')?.value ?? node.textContent?.trim()))
      .toBe(expected)
  })
}

async function purchaserReview(page, web, stock, position, expect) {
  const panel = page.getByTestId(panelId)
  await step('STOCK_POSITION_UNAVAILABLE', async () => {
    await expect(panel.getByRole('button', { name: recordLabel })).toBeVisible()
    await expect(panel).toContainText(stock.drawingNumber)
  })
  const form = await step('REVIEW_BASE_NOT_SELECTABLE', () => prepareTable(page, stock, position.name))
  const [preview] = await step('REVIEW_PREVIEW_REQUEST_MISSING', () => Promise.all([
    serverResponse(page, 'POST', draftPath),
    form.getByRole('button', { name: /预览跟进表|Preview follow-up table/ }).click(),
  ]))
  requireStatus(preview.status(), [201], 'REVIEW_PREVIEW_NOT_CREATED')
  const draft = reviewData(page, preview, 'REVIEW_PREVIEW_RESPONSE_MISSING')
  requireCheck(draft?.recordCount === 1 && draft?.items?.length === 1 && draft.items[0].label === stock.drawingNumber,
    'REVIEW_PREVIEW_ITEM_MISMATCH')
  await step('REVIEW_PREVIEW_UI_MISMATCH', () => expect(form.locator('details li')).toHaveText([stock.drawingNumber]))
  const table = await confirmTable(page, web, form, draft, stock)
  const followUp = page.getByTestId('assistant-follow-up')
  await step('REVIEW_TABLE_UI_MISMATCH', async () => {
    await expect(followUp).toContainText(stock.drawingNumber)
    await expect(followUp.getByTestId('follow-up-source')).toHaveCount(1)
  })
  const [source] = await step('REVIEW_SOURCE_REQUEST_MISSING', () => Promise.all([
    serverResponse(page, 'GET', sourcePathPattern),
    followUp.getByTestId('follow-up-source').click(),
  ]))
  requireCheck(source.ok(), 'REVIEW_SOURCE_NOT_OPENED')
  const original = reviewData(page, source, 'REVIEW_SOURCE_RESPONSE_MISSING')
  requireCheck(original?.baseId === stock.baseId && original?.sheetId === stock.sheetId
    && original?.viewId === stock.viewId && original?.recordId === position.recordId, 'REVIEW_SOURCE_POSITION_MISMATCH')
  await verifyInspector(page, '采购回复', `Synthetic ${position.name} reply`, expect)
  const sourceUrl = new URL(source.url())
  return { table, draftId: draft.draftId, position, sourcePath: sourceUrl.pathname + sourceUrl.search }
}

async function verifyRestrictions(context, endpoints, plm, stock, expect, assistantChecks) {
  const plmPage = await plmLogin(context, endpoints.plm, plm, plm.accounts.restrictedEngineer)
  const comparison = await compare(plmPage, endpoints.plm, plm, 'workspace')
  requireStatus(comparison.status(), [403, 404], 'RESTRICTED_PLM_COMPARISON_WAS_NOT_REFUSED')
  const comparisonBody = await comparison.text()
  requireCheck(!plm.positions.some(row => comparisonBody.includes(row.lineId) || comparisonBody.includes(row.reviewKey)),
    'RESTRICTED_PLM_COMPARISON_LEAKED_POSITION')
  await expect(plmPage.getByText('Cannot verify both frozen BOMs completely. Check the versions and access.', { exact: true })).toBeVisible()
  await expect(plmPage.getByRole('link', { name: reviewLabel })).toHaveCount(0)

  const page = await stockLogin(context, endpoints.web, stock.accounts.restricted)
  // The right position is explicitly denied to this account in the original view.
  await verifyViewAssistant(page, endpoints.web, stock, 'en-US', 2, expect)
  assistantChecks.restrictedViewCounts++
  const right = stock.positions.find(position => position.name === 'right')
  const [occurrence] = await Promise.all([
    page.waitForResponse(entry => {
      const url = new URL(entry.url())
      return [endpoints.web, endpoints.api].includes(url.origin) && url.pathname === '/api/multitable/view'
        && url.searchParams.get('assistantDetail') === 'bomOccurrence'
        && url.searchParams.get('reviewKey') === right.destinationKey && entry.request().method() === 'GET'
    }),
    page.goto(stockLink(endpoints.web, right)),
  ])
  requireStatus(occurrence.status(), [403, 404], 'RESTRICTED_STOCK_POSITION_WAS_NOT_REFUSED')
  const occurrenceBody = await occurrence.text()
  requireCheck(!occurrenceBody.includes(stock.drawingNumber) && !occurrenceBody.includes(right.recordId),
    'RESTRICTED_STOCK_POSITION_LEAKED_RECORD')
  const panel = page.getByTestId(panelId)
  await expect(panel.getByText(/This stock position could not be verified/)).toBeVisible()
  await expect(panel.getByRole('button', { name: recordLabel })).toHaveCount(0)
  await expect(panel.getByRole('button', { name: createLabel })).toHaveCount(0)
  await expect(panel).not.toContainText(stock.drawingNumber)

  const left = stock.positions.find(position => position.name === 'left')
  await page.goto(stockLink(endpoints.web, left))
  await expect(panel.getByRole('button', { name: recordLabel })).toBeVisible()
  const form = await prepareTable(page, stock, 'restricted')
  const [preview] = await Promise.all([
    serverResponse(page, 'POST', draftPath),
    form.getByRole('button', { name: /预览跟进表|Preview follow-up table/ }).click(),
  ])
  requireStatus(preview.status(), [403, 404], 'RESTRICTED_REVIEW_PREVIEW_WAS_NOT_REFUSED')
  await expect(panel.getByRole('alert')).toContainText('The review table could not be created.')
  await expect(panel.getByRole('button', { name: confirmLabel })).toHaveCount(0)
  return { previewStatus: preview.status() }
}

async function stockRequest(page, path, method = 'GET', body) {
  return page.evaluate(async ({ path, method, body }) => {
    const response = await fetch(path, {
      method,
      cache: 'no-store',
      headers: { Authorization: 'Bearer ' + localStorage.getItem('auth_token'), 'Content-Type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    })
    return { status: response.status, data: (await response.json().catch(() => null))?.data }
  }, { path, method, body })
}

async function verifyStaleEvidence(context, endpoints, stock, accepted) {
  const page = await stockLogin(context, endpoints.web, stock.accounts.purchaser)
  const { table, draftId, position, sourcePath } = accepted
  const tablePath = `/api/multitable/sheets/${table.sheetId}/business-assistant/follow-up?viewId=${table.viewId}`
  const replay = id => stockRequest(page, `${draftPath}/${id}/commit`, 'POST', { version: 1 })
  const preview = name => stockRequest(page, draftPath, 'POST', {
    name,
    baseId: stock.baseId,
    source: { intent: 'bom_occurrence', projectNo: stock.projectNo, sheetId: stock.sheetId, viewId: stock.viewId,
      reviewKey: position.destinationKey },
  })
  const change = type => mutateSyntheticFixture(stock, { type, positionName: position.name })

  async function oldEvidenceHidden() {
    const list = await stockRequest(page, tablePath)
    const source = await stockRequest(page, sourcePath)
    const committed = await replay(draftId)
    requireCheck(list.status === 200 && list.data?.items?.length === 0, 'STALE_REVIEW_ITEMS_STILL_VISIBLE')
    requireCheck(source.status === 404, 'STALE_REVIEW_SOURCE_STILL_VISIBLE')
    requireCheck(committed.status === 404, 'STALE_REVIEW_DRAFT_REPLAY_ACCEPTED')
  }

  const pending = await preview('Synthetic review pending batch change')
  requireCheck(pending.status === 201 && pending.data?.recordCount === 1 && pending.data?.draftId,
    'PENDING_REVIEW_NOT_CREATED')
  await change('revoke-source')
  try {
    await oldEvidenceHidden()
  } finally {
    await change('restore-source')
  }
  const restored = await stockRequest(page, sourcePath)
  const restoredList = await stockRequest(page, tablePath)
  const restoredReplay = await replay(draftId)
  requireCheck(restored.status === 200 && restored.data?.recordId === position.recordId
    && restoredList.status === 200 && restoredList.data?.items?.length === 1
    && restoredReplay.status === 200 && restoredReplay.data?.sheetId === table.sheetId, 'REVIEW_SOURCE_NOT_RESTORED')

  await change('replace-receipt')
  await oldEvidenceHidden()
  const stale = await replay(pending.data.draftId)
  requireCheck(stale.status === 409, 'PENDING_REVIEW_ACCEPTED_CHANGED_BATCH')
  const fresh = await preview('Synthetic review after batch change')
  requireCheck(fresh.status === 201 && fresh.data?.recordCount === 1, 'CURRENT_RECEIPT_REVIEW_UNAVAILABLE')
}

async function main(argv) {
  let stage = 'INVALID_ARGUMENTS'
  const observations = { blocked: 0, proxyFailures: 0 }
  const assistantChecks = { boardAnswers: 0, purchaserViewCounts: 0, restrictedViewCounts: 0 }
  const acceptedReviews = []
  let browser
  try {
    const options = readArgs(argv, ['--plm-url', '--metasheet-url', '--metasheet-api-url', '--plm-manifest', '--metasheet-manifest'])
    const endpoints = {
      plm: localOrigin(options.get('--plm-url')),
      web: localOrigin(options.get('--metasheet-url')),
      api: localOrigin(options.get('--metasheet-api-url')),
    }
    requireCheck(new Set(Object.values(endpoints)).size === 3, 'DISTINCT_FIXTURE_SERVICES_REQUIRED')
    stage = 'READ_FIXTURE_MANIFESTS_FAILED'
    const plm = await readPrivateJson(options.get('--plm-manifest'))
    const stock = await readPrivateJson(options.get('--metasheet-manifest'))
    validateFixtures(plm, stock)

    stage = 'CHROMIUM_LAUNCH_FAILED'
    const { chromium, expect: playwrightExpect } = require('@playwright/test')
    const expect = playwrightExpect.configure({ timeout: 12_000 })
    browser = await chromium.launch({ headless: true, env: cleanChildEnvironment() })

    for (const { name, surface, locale } of [
      { name: 'left', surface: 'home', locale: 'zh-CN' },
      { name: 'right', surface: 'workspace', locale: 'en-US' },
    ]) {
      const context = await newSession(browser, locale, endpoints, observations)
      try {
        stage = 'PURCHASER_LOGIN_FAILED'
        const purchaser = await stockLogin(context, endpoints.web, stock.accounts.purchaser)
        stage = 'PURCHASER_ASSISTANT_FAILED'
        await verifyBoardAssistant(purchaser, endpoints.web, stock, locale, expect)
        assistantChecks.boardAnswers++
        await verifyViewAssistant(purchaser, endpoints.web, stock, locale, 3, expect)
        assistantChecks.purchaserViewCounts++
        const plmPage = await plmLogin(context, endpoints.plm, plm, plm.accounts.purchaser)
        stage = 'FROZEN_COMPARISON_FAILED'
        const comparison = await compare(plmPage, endpoints.plm, plm, surface)
        if (comparison) requireCheck(comparison.ok(), 'FROZEN_COMPARISON_API_FAILED')
        await expect(plmPage.getByText(/来源 · PLM 冻结 BOM 基线|Source · Frozen PLM BOM baselines/)).toBeVisible()
        const position = plm.positions.find(position => position.name === name)
        const stockPosition = stock.positions.find(position => position.name === name)
        stage = 'STOCK_POSITION_OPEN_FAILED'
        const stockPage = await openPosition(context, plmPage, endpoints, position, stockPosition, expect)
        stage = 'PURCHASER_REVIEW_FAILED'
        acceptedReviews.push(await purchaserReview(stockPage, endpoints.web, stock, stockPosition, expect))
      } finally {
        await context.unrouteAll({ behavior: 'wait' })
        await context.close()
      }
    }

    stage = 'PURCHASE_REVIEW_FAILED'
    const purchase = await newSession(browser, 'zh-CN', endpoints, observations)
    try {
      const page = await stockLogin(purchase, endpoints.web, stock.accounts.purchaser)
      Object.assign(assistantChecks, await verifyPurchase(page, endpoints, stock, expect))
    } finally {
      await purchase.unrouteAll({ behavior: 'wait' })
      await purchase.close()
    }

    stage = 'RESTRICTED_REVIEW_FAILED'
    const restricted = await newSession(browser, 'en-US', endpoints, observations)
    let denial
    try {
      denial = await verifyRestrictions(restricted, endpoints, plm, stock, expect, assistantChecks)
    } finally {
      await restricted.unrouteAll({ behavior: 'wait' })
      await restricted.close()
    }
    requireCheck(observations.blocked === 0 && observations.proxyFailures === 0, 'UNEXPECTED_FIXTURE_REQUEST')

    stage = 'STALE_EVIDENCE_CHECK_FAILED'
    const originalPurchaser = await newSession(browser, 'en-US', endpoints, observations)
    try {
      await verifyStaleEvidence(originalPurchaser, endpoints, stock, acceptedReviews[0])
    } finally {
      await originalPurchaser.unrouteAll({ behavior: 'wait' })
      await originalPurchaser.close()
    }
    requireCheck(observations.blocked === 0 && observations.proxyFailures === 0, 'UNEXPECTED_FIXTURE_REQUEST')
    return {
      ok: true,
      counts: { frozenComparisons: 2, positionLinks: 2, singleItemPreviews: 2, reviewTables: 2, reviewedSources: 2,
        restrictedComparisons: 1, restrictedPositionReads: 1, restrictedPreviews: 1, sourceRevocations: 1,
        receiptReplacements: 1, stalePendingDrafts: 1, ...assistantChecks },
      restrictedPreviewStatus: denial.previewStatus,
      replacementSimulation: true,
      receiptBoundary,
    }
  } catch (error) {
    return {
      ok: false,
      code: error instanceof QianAcceptanceError ? error.code : stage,
      ...(error instanceof QianAcceptanceError && Number.isInteger(error.status) ? { httpStatus: error.status } : {}),
      verifiedPositions: acceptedReviews.length,
      requests: observations,
    }
  } finally {
    if (browser) await browser.close().catch(() => {})
  }
}

if (isMain(import.meta.url)) {
  const [entry, ...args] = process.argv.slice(2)
  if (entry !== isolatedWorkerFlag) {
    const status = runCleanChild(import.meta.url, process.argv.slice(2))
    if (status === null) process.stdout.write(JSON.stringify({ ok: false, code: 'ISOLATED_NODE_WORKER_FAILED' }) + '\n')
    process.exitCode = status ?? 1
  } else {
    const report = inCleanChild() ? await main(args) : { ok: false, code: 'WORKER_ENVIRONMENT_NOT_ISOLATED' }
    process.stdout.write(JSON.stringify(report) + '\n')
    process.exitCode = report.ok ? 0 : 1
  }
}
