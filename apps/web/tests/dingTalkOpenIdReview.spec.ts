import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest'
import { createApp, nextTick, reactive } from 'vue'
import DingTalkOpenIdReview from '../src/views/DingTalkOpenIdReview.vue'
import { ADMIN_USER_BATCH_LIMIT, buildImportSheet, buildImportTemplateCsv, buildUpdateExportCsv, normalizeImportRows, parseCsv } from '../src/views/adminUserBatch'
import { checkOpenIdHeaders, checkOpenIdSheet, splitOpenIdRows, type OpenIdRow } from '../src/views/openIdImport'
import { notifyAuthPrincipalChange } from '../src/composables/authPrincipal'

const request = vi.hoisted(() => vi.fn())
vi.mock('../src/utils/api', () => ({ apiFetch: request }))
const person = { email: 'one@example.test', userId: 'member-a', openId: 'Synthetic-next' }
const another = { email: 'two@example.test', userId: 'member-b', openId: 'Other-next' }
const preview = { userId: person.userId, name: '示例甲', action: 'replace', previousSuffix: 'prev', nextSuffix: 'next', preview: 'preview-one' }
const success = (data: object) => ({ ok: true, json: async () => ({ ok: true, data }) })
function show(rows: OpenIdRow[] = splitOpenIdRows([person, another]).reviews) {
  const el = document.createElement('section')
  const app = createApp(DingTalkOpenIdReview, { rows: reactive(rows) })
  app.mount(el)
  return { el, unmount: () => app.unmount() }
}
async function flushPromises() {
  await new Promise<void>(resolve => setTimeout(resolve, 0))
  await nextTick()
}

describe('DingTalk OpenID spreadsheet review', () => {
  beforeEach(() => {
    request.mockReset()
    localStorage.setItem('auth_token', 'synthetic-browser-a')
    notifyAuthPrincipalChange()
  })
  afterEach(() => {
    localStorage.removeItem('auth_token')
    notifyAuthPrincipalChange()
    vi.restoreAllMocks()
  })
  it('adds an opt-in blank column, keeps old sheets unchanged and never exports an identity', () => {
    const user = { id: 'member-a', name: '示例甲', email: person.email, role: 'user', is_active: true, openId: person.openId }
    expect(buildImportTemplateCsv()).not.toContain('钉钉 OpenID')
    expect(buildUpdateExportCsv([user])).not.toContain('钉钉 OpenID')
    const enabled = buildImportTemplateCsv([['参考', '文本']], true)
    expect(enabled).toContain('班次生效日期,钉钉 OpenID,参考类别')
    expect(normalizeImportRows(parseCsv(enabled))).toEqual([])
    const exported = buildUpdateExportCsv([user], true)
    expect(exported).not.toContain(user.openId)
    expect(parseCsv(exported)[0]['钉钉 OpenID']).toBe('')
  })
  it('round-trips a text-format column for every data row with no prefilled identifier or fake records', async () => {
    const { utils, read, write } = await import('xlsx')
    const book = utils.book_new()
    utils.book_append_sheet(book, buildImportSheet(utils, true), '用户')
    const sheet = read(write(book, { type: 'array', bookType: 'xlsx' }), { type: 'array', cellNF: true }).Sheets['用户']
    const [labels] = utils.sheet_to_json<string[]>(sheet, { header: 1 })
    const col = labels.indexOf('钉钉 OpenID')
    expect(col).toBe(labels.length - 1)
    for (const r of [1, ADMIN_USER_BATCH_LIMIT]) {
      expect(sheet[utils.encode_cell({ r, c: col })]).toMatchObject({ t: 's', v: '', z: '@' })
    }
    expect(utils.sheet_to_json<string[]>(sheet, { header: 1 }).slice(1).filter(row => row.some(Boolean))).toEqual([])
    expect(utils.sheet_to_json(buildImportSheet(utils, false), { header: 1 })).toHaveLength(1)
  })
  it('keeps identity proposals separate from user creation and permission changes', () => {
    const raw = parseCsv('姓名,邮箱,角色,钉钉 OpenID\n示例甲,ONE@example.test,admin,Synthetic-next\n示例乙,two@example.test,user,')
    const split = splitOpenIdRows(raw)
    expect(split.ordinary).toEqual([raw[1]])
    expect(split.reviews).toEqual([{ email: person.email, openId: person.openId, index: 1 }])
    expect(JSON.stringify(normalizeImportRows(split.ordinary))).not.toContain(person.openId)
    expect(splitOpenIdRows([{ userId: 't', email: person.email, dingtalkOpenId: 'Lower' }]).reviews)
      .toEqual([{ userId: 't', email: person.email, openId: 'Lower', index: 1 }])
    expect(() => checkOpenIdHeaders(['邮箱', 'openId', '钉钉 OpenID'])).toThrow()
    expect(() => checkOpenIdHeaders(['邮箱', '邮箱', '钉钉 OpenID'])).toThrow()
  })
  it('keeps a blank duplicate out of profile writes regardless of which row came first', () => {
    const byEmail = { email: person.email.toUpperCase(), roleId: 'admin' }
    const byId = { userId: person.userId, name: 'changed' }
    for (const rows of [[byEmail, person], [person, byId]]) {
      const split = splitOpenIdRows(rows)
      expect(split.ordinary).toEqual([])
      expect(split.reviews.map(row => row.error)).toEqual(['同一成员或 OpenID 在表内重复', '同一成员或 OpenID 在表内重复'])
    }
    expect(splitOpenIdRows([byEmail, byEmail])).toEqual({ ordinary: [byEmail, byEmail], reviews: [] })
  })
  it('blocks the same known member identified once by email and once by ID without changing the proposal', () => {
    const members = [{ id: person.userId, email: person.email.toUpperCase() }]
    const email = { email: person.email }
    const id = { userId: person.userId }
    for (const [proposal, blank] of [[email, id], [id, email]]) {
      const proposed = { ...proposal, openId: person.openId }
      for (const rows of [[proposed, blank], [blank, proposed]]) {
        const split = splitOpenIdRows(rows, members)
        expect(split.ordinary).toEqual([])
        expect(split.reviews.map(row => row.error)).toEqual(['同一成员或 OpenID 在表内重复', '同一成员或 OpenID 在表内重复'])
      }
    }
    const separate = splitOpenIdRows([{ ...id, openId: person.openId }, { email: another.email }], members)
    expect(separate.ordinary).toEqual([{ email: another.email }])
    expect(separate.reviews).toEqual([{ index: 1, userId: person.userId, email: '', openId: person.openId }])
  })
  it('holds only incomparable off-page rows and never fills in identifiers from the list', () => {
    const id = { userId: person.userId, openId: person.openId }
    const email = { 邮箱: person.email, department: '采购' }
    const ordinary = { userId: 'different-id', email: another.email }
    const error = '无法确认是否同一成员，请补齐邮箱或用户 ID 后重新导入'
    for (const rows of [[id, email, ordinary], [email, id, ordinary]]) {
      const split = splitOpenIdRows(rows)
      expect(split.ordinary).toEqual([ordinary])
      expect(split.reviews.map(row => row.error)).toEqual([error, error])
    }
    const other = { id: another.userId, email: person.email }
    expect(splitOpenIdRows([id, email], [other])).toEqual({
      ordinary: [email], reviews: [{ ...id, email: '', index: 1 }],
    })
    expect(splitOpenIdRows([id, { email: person.email, openId: another.openId }]).reviews.map(row => row.error))
      .toEqual([error, error])
    expect(splitOpenIdRows([{ userId: person.userId }, email]).reviews).toEqual([])
  })
  it('checks source cell types even on an offset sheet with a formatted value', async () => {
    const { utils } = await import('xlsx')
    const labels = ['邮箱', '钉钉 OpenID']
    const sheet = utils.aoa_to_sheet([])
    utils.sheet_add_aoa(sheet, [labels, [person.email, '000123']], { origin: 'B3' })
    sheet['!ref'] = 'B3:C4'
    expect(() => checkOpenIdSheet(sheet, labels, utils)).not.toThrow()
    for (const cell of [{ t: 'n', v: 123, w: '000123' }, { t: 's', v: '000123', f: 'TEXT(123,"000000")' }]) {
      sheet.C4 = cell
      expect(() => checkOpenIdSheet(sheet, labels, utils)).toThrow('只接受文本')
    }
  })
  it('blocks both sides of ambiguous duplicates, invalid inputs and formulas', () => {
    const invalid = splitOpenIdRows([person, { ...another, openId: person.openId }, { ...person, openId: 'replacement' },
      { email: 'three@example.test', openId: '=formula' }, { email: 'wrong', openId: 'abcde' }])
    expect(invalid.ordinary).toEqual([])
    expect(invalid.reviews.map(r => Boolean(r.error))).toEqual([true, true, true, true, true])
    const panel = show(invalid.reviews)
    expect(panel.el.querySelector('button')).toBeNull()
    expect(panel.el.textContent).not.toContain('=formula')
    panel.unmount()
  })
  it('previews and explicitly confirms only one person, never sends ordinary profile fields', async () => {
    request.mockResolvedValueOnce(success(preview)).mockResolvedValueOnce(success({ reviewCode: 'one-use-code', expires: Date.now() + 240000 }))
    const panel = show()
    expect(request).not.toHaveBeenCalled()
    panel.el.querySelector('button')!.click()
    await flushPromises()
    expect(panel.el.textContent).toContain('示例甲')
    expect(panel.el.textContent).toContain('prev')
    expect(panel.el.textContent).not.toContain(person.openId)
    expect(JSON.parse(request.mock.calls[0][1].body)).toEqual({ mode: 'preview', ...person })
    expect(panel.el.querySelectorAll('[data-testid="openid-confirm"]')).toHaveLength(1)
    panel.el.querySelector<HTMLButtonElement>('[data-testid="openid-confirm"]')!.click()
    await flushPromises()
    expect(JSON.parse(request.mock.calls[1][1].body)).toEqual({ mode: 'confirm', ...person, confirm: 'replace', preview: 'preview-one' })
    expect(request.mock.calls.every(c => c[0] === '/api/admin/users/dingtalk-openid/review')).toBe(true)
    expect(panel.el.textContent).toContain('待私有工具核验')
    expect(panel.el.textContent).not.toContain('one-use-code')
    expect(localStorage.length).toBe(1)
    panel.unmount()
  })
  it('distinguishes a blank from equal suffixes and drops malformed comparisons', async () => {
    request.mockResolvedValueOnce(success({ ...preview, previousSuffix: 'next' }))
      .mockResolvedValueOnce(success({ ...preview, previousSuffix: null, action: 'fill' }))
      .mockResolvedValueOnce(success({ ...preview, previousSuffix: person.openId }))
    const panel = show()
    for (const message of ['完整标识不同', '补录空缺', '未取得有效结果']) {
      panel.el.querySelector('button')!.click()
      await flushPromises()
      expect(panel.el.textContent).toContain(message)
      expect(panel.el.textContent).not.toContain(person.openId)
      if (message !== '未取得有效结果') panel.el.querySelectorAll('button')[1].click()
      await nextTick()
    }
    expect(panel.el.querySelector('[data-testid="openid-confirm"]')).toBeNull()
    panel.unmount()
  })
  it('accepts an exported user ID without an email and never guesses by name or phone', async () => {
    const { reviews } = splitOpenIdRows([{ ...person, email: '' }, { name: '示例甲', phone: '10000', openId: another.openId }])
    expect(reviews[0].error).toBeUndefined()
    expect(reviews[1].error).toBe('请填写邮箱或用户 ID')
    request.mockResolvedValueOnce(success(preview))
    const panel = show(reviews)
    expect(panel.el.querySelectorAll('button')).toHaveLength(1)
    panel.el.querySelector('button')!.click()
    await flushPromises()
    expect(JSON.parse(request.mock.calls[0][1].body)).toEqual({ mode: 'preview', userId: person.userId, openId: person.openId })
    expect(panel.el.textContent).toContain('示例甲')
    panel.unmount()
  })
  it('refuses conflicts without reflecting server values', async () => {
    request.mockResolvedValueOnce({ ok: false, json: async () => ({ ok: false, error: { code: 'OPENID_REVIEW_CONFLICT', message: person.openId } }) })
    const panel = show()
    panel.el.querySelector('button')!.click()
    await flushPromises()
    expect(panel.el.textContent).toContain('归属冲突')
    expect(panel.el.textContent).not.toContain(person.openId)
    expect(panel.el.querySelector('[data-testid="openid-confirm"]')).toBeNull()
    panel.unmount()
  })
  it('clears stale confirmations and ignores a late response when the session changes', async () => {
    let finish!: (data: unknown) => void
    request.mockReturnValueOnce(new Promise(resolve => { finish = resolve }))
    const panel = show()
    panel.el.querySelector('button')!.click()
    localStorage.setItem('auth_token', 'synthetic-browser-b')
    notifyAuthPrincipalChange()
    await nextTick()
    finish(success(preview))
    await flushPromises()
    expect(panel.el.textContent).not.toContain(person.email)
    expect(panel.el.querySelector('[data-testid="openid-confirm"]')).toBeNull()
    panel.unmount()
  })
})
