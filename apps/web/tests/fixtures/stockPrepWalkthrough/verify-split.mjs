import { exerciseFollowup } from './verify-followup.mjs'
import { expandAllFields } from './verify-fields.mjs'

// Run each scenario from a fresh copy of the same captured order.
export async function exerciseSplit(page, expect, snap, mode) {
  const id = name => page.getByTestId(name)
  const button = name => page.getByRole('button', { name, exact: true })
  const shaft = { code: 'WL-07', name: '传动轴', oldSpec: 'Ø25', spec: 'Ø25', oldQty: 2, received: 5 }
  const slide = { code: 'WL-08', name: '直线滑块', oldSpec: 'H20', spec: 'H25', oldQty: 4, received: 6 }
  const isSupplement = mode === 'supplement'
  const label = isSupplement ? '补差' : '独立追加'
  const selected = isSupplement ? [shaft, slide] : [shaft]
  const issuedQty = part => isSupplement ? part.received - part.oldQty : part.received
  const totalQty = part => part.oldQty + issuedQty(part)
  const checkbox = part => page.getByRole('checkbox', { name: '交接' + part.name, exact: true })
  const picker = part => id('walk-mode-' + part.code)
  const original = part => id('walk-record-' + part.code)
  const extra = part => id('walk-extra-' + part.code)
  const plan = key => id('stock-prep-refresh-change-plan-' + key)
  const dispatch = id('walk-dispatch')
  const sheet = id('walk-sheet')
  const history = id('walk-history')
  const historyRow = part => history.locator('tbody tr').filter({ hasText: part.code })
  const quantity = row => row.locator('[data-name="本行数量"]')

  await button('待确认').click()
  await id('walk-receive').click()
  await button('更多').click()
  await button('售后备件').click()
  if (isSupplement) await button('应用到本项目预览').click()
  else await button('取消试算').click()
  await expandAllFields(page, expect)
  await plan('ack').locator('input').check()
  await plan('typed-project-no').fill('XM-26128')
  const dialogs = []
  const acceptDiscard = async dialog => {
    dialogs.push(dialog.message())
    await dialog.accept()
  }
  page.on('dialog', acceptDiscard)
  await plan('confirm').click()
  page.off('dialog', acceptDiscard)
  expect(dialogs).toHaveLength(isSupplement ? 1 : 0)
  if (isSupplement) expect(dialogs[0]).toContain('不会保存方案')

  for (const part of selected) {
    await checkbox(part).check()
    await expect(picker(part)).toHaveValue('')
    await expect(dispatch).toBeDisabled()
  }
  // Choosing only the first of two modes must not enable the batch.
  for (const part of selected) {
    await expect(dispatch).toBeDisabled()
    await picker(part).selectOption(mode)
  }
  await expect(dispatch).toBeEnabled()
  await checkbox(shaft).uncheck()
  await checkbox(shaft).check()
  await expect(picker(shaft)).toHaveValue('')
  await expect(dispatch).toBeDisabled()
  if (isSupplement) await expect(picker(slide)).toHaveValue('supplement')
  await picker(shaft).selectOption(mode)
  await expect(dispatch).toBeEnabled()
  await id('walk-fill-mode').selectOption({ label: '顺序交接' })
  await snap(label + '-交接选择')
  await dispatch.click()

  await expect(sheet.locator('tbody tr')).toHaveCount(8 + selected.length)
  const originalsBeforeEdit = new Map()
  for (const part of selected) {
    await expect(original(part)).toContainText(part.oldSpec)
    await expect(quantity(original(part))).toHaveText(part.oldQty + ' 件')
    await expect(original(part).locator('[data-name="来源批次"]')).toHaveText('第 1 批')
    await expect(original(part)).toContainText('原行已完成')
    await expect(original(part).locator('[data-name="提前周期"]')).toHaveText(part === shaft ? '0 天' : '5 天')
    await expect(original(part).locator('[data-name="需求日期"]')).toHaveText(part === shaft ? '2026-12-17' : '2026-12-18')
    await expect(extra(part)).toContainText(part.spec)
    await expect(quantity(extra(part))).toHaveText(issuedQty(part) + ' 件')
    const origin = extra(part).locator('[data-name="来源批次"]')
    await expect(origin).toContainText('第 2 批 · ' + label)
    await expect(origin).toContainText('两批合计 ' + totalQty(part) + ' 件')
    await expect(extra(part)).toContainText('待填写')
    for (const field of ['提前周期', '需求日期', '工艺备注']) {
      await expect(extra(part).locator('[data-name="' + field + '"]')).toHaveText('—')
    }
    originalsBeforeEdit.set(part.code, await original(part).innerText())
  }
  if (!isSupplement) await expect(extra(slide)).toHaveCount(0)
  await snap(label + '-全部记录')
  await exerciseFollowup(page, expect, snap, mode)
  await id('walk-pending').click()
  await expect(sheet.locator('tbody tr')).toHaveCount(selected.length)
  for (const part of selected) {
    await expect(original(part)).toHaveCount(0)
    await expect(quantity(extra(part))).toHaveText(issuedQty(part) + ' 件')
  }

  await id('walk-nav-history').click()
  // Neither trying a candidate nor applying an unsaved local preview
  // changes the version saved for this order at confirmation time.
  await expect(id('walk-history-saved-plan')).toHaveText('标准设备 · v3')
  await expect(id('walk-history-progress')).toContainText('已模拟下发 ' + selected.length + ' 行')
  await expect(id('walk-history-confirmation')).not.toContainText('售后备件')
  await expect(history.locator('tbody tr')).toHaveCount(8)
  for (const part of selected) {
    const row = historyRow(part)
    await expect(row.locator('[data-name="PLM 原始总量"]')).toHaveText(part.received + ' 件')
    const issued = row.locator('[data-name="模拟下发"]')
    await expect(issued).toContainText(issuedQty(part) + ' 件 · ' + label)
    await expect(issued).toContainText('合计 ' + totalQty(part) + ' 件')
    await expect(row.locator('[data-name="接收规格 · 版本"]')).toContainText(part.spec)
  }
  await snap(label + '-批次回看')
  await button('第 1 批').click()
  await expect(history.locator('[data-name="模拟下发"]')).toHaveCount(0)
  for (const part of selected) {
    const row = historyRow(part)
    await expect(row.locator('[data-name="PLM 原始总量"]')).toHaveText(part.oldQty + ' 件')
    await expect(row.locator('[data-name="接收规格 · 版本"]')).toContainText(part.oldSpec)
  }

  await id('walk-nav-tasks').click()
  const panel = page.getByRole('region', { name: '岗位交接演示', exact: true })
  await id('walk-role-process').click()
  const tasks = panel.locator('.handoffs__row')
  await expect(tasks).toHaveCount(selected.length)
  const task = tasks.filter({ has: page.getByRole('button', { name: /传动轴/ }) })
  await task.getByRole('button', { name: /传动轴/ }).click()
  await expect(id('walk-material-detail')).toContainText(issuedQty(shaft) + ' 件')
  const note = label + '传动轴已核对'
  await task.getByRole('button', { name: '保存办理结果', exact: true }).click()
  await task.getByLabel('备注', { exact: true }).fill(note)
  await task.getByRole('button', { name: '确认保存办理结果', exact: true }).click()
  await expect(id('walk-material-detail')).toContainText(note)
  await button('查看多维表回填').click()
  await expect(extra(shaft)).toContainText(note)
  if (isSupplement) await expect(extra(slide)).not.toContainText(note)
  for (const part of selected) {
    await expect(original(part)).toHaveText(originalsBeforeEdit.get(part.code), { useInnerText: true })
  }
  await snap(label + '-岗位回填')
}
