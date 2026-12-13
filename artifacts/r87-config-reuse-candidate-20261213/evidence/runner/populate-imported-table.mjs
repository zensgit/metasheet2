// Uses UI actions only; caller provides scoped browser helpers and imported field metadata.
export async function populateImportedTable({page, expect, assert, receipt, spec, scenario, action, uiWrite, get, viewPath, shot}) {
  const quantity = receipt.fields.find(field => field.name === '采购数量')
  const owner = receipt.fields.find(field => field.name === '负责人')
  receipt.recordIds = []
  for (const [index, title] of spec.titles.entries()) {
    const created = await uiWrite('POST', '/api/multitable/records', '新增记录：' + title, () => page.getByRole('button', { name: '+ 新建记录', exact: true }).click())
    receipt.recordIds.push(created.record.id)
    const drawer = page.locator('.meta-record-drawer')
    const titleInput = drawer.locator('.meta-record-drawer__title-input')
    await action('填写事项：' + title, () => titleInput.fill(title))
    await uiWrite('POST', '/api/multitable/patch', '保存事项', () => titleInput.press('Tab'))
    if (quantity) {
      const input = drawer.locator(`[data-field-id="${quantity.id}"] input[type=number]`)
      await action('填写采购数量', () => input.fill(String(index + 2)))
      await uiWrite('POST', '/api/multitable/patch', '保存采购数量', () => input.press('Tab'))
    }
    if (owner) {
      const email = `r87-package-${spec.owners[index]}@example.invalid`
      await action('打开负责人选择器', () => drawer.locator(`[data-field-id="${owner.id}"] [data-test=drawer-person-picker-open]`).click())
      const picker = page.locator('.meta-person-picker')
      await action('搜索合成负责人：' + spec.owners[index], () => picker.locator('.meta-person-picker__input').fill(email))
      await action('选择负责人：' + spec.owners[index], () => picker.locator('.meta-person-picker__item').filter({ hasText: email }).locator('input[type=checkbox]').check())
      await uiWrite('POST', '/api/multitable/patch', '保存负责人', () => picker.locator('[data-test=person-picker-confirm]').click())
      await expect(picker).toHaveCount(0)
    }
    await action('关闭记录详情', () => drawer.locator('.meta-record-drawer__close').click())
  }
  await expect(page.locator('tr.meta-grid__row')).toHaveCount(spec.titles.length)
  const project = receipt.fields.find(field => field.name === '项目')
  if (project) {
  await action('选中全部业务样本记录', () => page.locator('.meta-grid thead input[type=checkbox]').check())
  await action('打开现有批量填写修改', () => page.getByRole('button', { name: '批量填写或修改所选记录', exact: true }).click())
  const bulk = page.getByRole('dialog', { name: '批量填写与修改', exact: true })
  await action('批量选择项目列', () => bulk.getByLabel('第 1 列', { exact: true }).selectOption(project.id))
  await action('批量填写项目', () => bulk.locator('.bulk-fill__editor input[type=text]').fill(spec.project))
  await action('预览批量修改', () => bulk.getByRole('button', { name: '预览修改', exact: true }).click())
  await expect(bulk.getByTestId('bulk-fill-summary')).toContainText(`将修改 ${spec.titles.length} 条记录、${spec.titles.length} 个单元格`)
  await shot('03-bulk-project-preview-1440')
  await action('确认批量修改项目', () => bulk.getByTestId('bulk-fill-apply').click())
  await expect(bulk.getByTestId('bulk-fill-results')).toContainText(`已成功 ${spec.titles.length} 条，失败 0 条`)
  await action('完成批量修改', () => bulk.getByRole('button', { name: '完成', exact: true }).click())
  receipt.assertions.push('Existing bulk fill UI set project on all records; preview and save succeeded')
  }
  const verified = await get(viewPath())
  assert.equal(verified.rows.length, spec.titles.length)
  if (project) assert.ok(verified.rows.every(row => row.data[project.id] === spec.project))
  assert.deepEqual(verified.fields.map(field => field.name), [spec.title, ...spec.fields.map(field => field.name)])
  const titleId = receipt.fields[0].id
  for (const [index, id] of receipt.recordIds.entries()) {
    const row = verified.rows.find(row => row.id === id)
    assert.equal(row.data[titleId], spec.titles[index])
    if (owner) assert.deepEqual(row.data[owner.id], ['r87-package-' + spec.owners[index]])
  }
  receipt.rows = verified.rows.map(({ id, version, data }) => ({ id, version, data }))
  receipt.assertions.push(`Imported columns retained unchanged; ${spec.titles.length} business records created and readback verified`)
  if (owner) receipt.assertions.push('Native person field: 2 handler rows + 1 reviewer row, forming two owner groups')
  await shot('04-prepared-' + scenario + '-1440')
}
