import { afterEach, describe, expect, it, vi } from 'vitest'
import { createApp, h, type App } from 'vue'
import MetaGridTable from '../src/multitable/components/MetaGridTable.vue'
import type { MetaField, MetaRecord } from '../src/multitable/types'
import { useLocale } from '../src/composables/useLocale'

let app: App<Element> | null = null
let container: HTMLDivElement | null = null

afterEach(() => {
  app?.unmount()
  app = null
  container?.remove()
  container = null
  useLocale().setLocale('en')
})

const TITLE_FIELD: MetaField = { id: 'title', name: 'Title', type: 'string' }
const ONE_ROW: MetaRecord[] = [{ id: 'r1', version: 1, data: { title: 'Alpha' } }]

function mountGrid(props: Record<string, unknown>) {
  container = document.createElement('div')
  document.body.appendChild(container)
  app = createApp({
    setup() {
      return () => h(MetaGridTable, {
        rows: ONE_ROW,
        visibleFields: [TITLE_FIELD],
        sortRules: [],
        loading: false,
        currentPage: 1,
        totalPages: 1,
        startIndex: 0,
        canEdit: true,
        searchText: '',
        rowDensity: 'normal',
        ...props,
      })
    },
  })
  app.mount(container)
  return container
}

// Owner 2026-12-22: the toolbar's and the last-row 「+ 新建记录」 duplicated the footer's. The footer keeps the only one.
it.each([['with rows', ONE_ROW], ['empty', []]])('%s: no create button sits inside the scrolling table', (_label, rows) => {
  const root = mountGrid({ canCreate: true, rows })
  expect(root.querySelector('.meta-grid__table-wrap .meta-grid__add-row-btn')).toBeNull()
  expect(root.querySelectorAll('.meta-grid__footer-add-btn')).toHaveLength(1)
})

// 客户反馈 2026-10-27 (R74): 「如有1000行，我一定要拉到1000行后才可以新增」. The footer is outside the scroll area, always
// on screen, under the canCreate gate the workbench turns off when a sheet's required columns are PLM-locked (R68).
describe('MetaGridTable footer add-record entry', () => {
  const footerBtn = (root: HTMLElement) => root.querySelector('[data-testid="grid-footer-add-record"]') as HTMLButtonElement | null
  const text = (el: Element | null) => (el?.textContent ?? '').replace(/\s+/g, ' ').trim()

  it('is in the footer on a one-page sheet with no pager or page-size select, and emits create-record', () => {
    const onCreateRecord = vi.fn()
    const root = mountGrid({ canCreate: true, rows: ONE_ROW, onCreateRecord })
    const btn = footerBtn(root)
    expect(btn).not.toBeNull()
    expect(btn!.closest('.meta-grid__pagination')).not.toBeNull()
    expect(btn!.closest('.meta-grid__table-wrap')).toBeNull()
    expect(text(btn)).toBe('+ New record')
    btn!.click()
    expect(onCreateRecord).toHaveBeenCalledTimes(1)
  })

  it('stays in the footer while the flat grid has more rows to scroll-load', () => {
    const root = mountGrid({ canCreate: true, rows: ONE_ROW, canLoadMore: true, infiniteScroll: true, totalPages: 20, currentPage: 1, totalRows: 1000, pageSize: 50 })
    expect(footerBtn(root)).not.toBeNull()
  })

  it('is hidden when canCreate is false (the workbench passes false for a PLM-locked sheet and for readers)', () => {
    const root = mountGrid({ canCreate: false, rows: ONE_ROW })
    expect(footerBtn(root)).toBeNull()
    expect(root.querySelector('.meta-grid__pagination')).toBeNull()
  })

  it.each([
    ['an empty sheet', { rows: [] }],
    ['a search without matches', { searchText: 'no such value', totalRows: 0 }],
  ])('stays on %s, where no other create entry is left', (_label, props) => {
    const onCreateRecord = vi.fn()
    const root = mountGrid({ canCreate: true, onCreateRecord, ...props })
    footerBtn(root)!.click()
    expect(onCreateRecord).toHaveBeenCalledTimes(1)
  })

  it('zh: 「+ 新建记录」', () => {
    useLocale().setLocale('zh-CN')
    const root = mountGrid({ canCreate: true, rows: ONE_ROW })
    expect(text(footerBtn(root))).toBe('+ 新建记录')
  })
})
