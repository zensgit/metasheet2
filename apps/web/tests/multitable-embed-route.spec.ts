import { describe, expect, it } from 'vitest'
import { defineComponent } from 'vue'
import { createMemoryHistory, createRouter } from 'vue-router'
import {
  buildMultitableRoute,
  buildPublicMultitableFormRoute,
  resolveMultitableRouteProps,
  resolvePublicMultitableFormRouteProps,
} from '../src/router/multitableRoute'
import { resolveRouteDocumentTitle } from '../src/router/routeTitles'
import { AppRouteNames, ROUTE_PATHS } from '../src/router/types'

function resolveMultitableProps(path: string) {
  const MultitableRouteStub = defineComponent({
    name: 'MultitableRouteStub',
    template: '<div />',
  })
  const router = createRouter({
    history: createMemoryHistory(),
    routes: [buildMultitableRoute(MultitableRouteStub)],
  })

  return router.push(path).then(async () => {
    await router.isReady()
    expect(router.currentRoute.value.name).toBe(AppRouteNames.MULTITABLE)
    const matched = router.currentRoute.value.matched.find((record) => record.name === AppRouteNames.MULTITABLE)
    expect(matched?.path).toBe(ROUTE_PATHS.MULTITABLE)
    return resolveMultitableRouteProps(router.currentRoute.value as any)
  })
}

describe('multitable app shell route wiring', () => {
  it('names the page in both languages', () => {
    const { meta } = buildMultitableRoute(defineComponent({ template: '<div />' }))
    expect(resolveRouteDocumentTitle(meta, true)).toBe('多维表 - MetaSheet')
    expect(resolveRouteDocumentTitle(meta, false)).toBe('Multitable - MetaSheet')
  })

  it.each([
    ['', undefined],
    ['?batchRows=instance-1', 'instance-1'],
    // Asked for a batch without naming one: refused by the server, never the whole table.
    ['?batchRows=', '-'],
    ['?batchRows', '-'],
  ])('maps the batch of a source table link %s', async (query, batchRows) => {
    expect((await resolveMultitableProps('/multitable/sheet_orders/view_grid' + query)).batchRows).toBe(batchRows)
  })

  it('maps the pilot grid URL contract into embed host props', async () => {
    const props = await resolveMultitableProps('/multitable/sheet_orders/view_grid?baseId=base_ops')

    expect(props).toEqual({
      baseId: 'base_ops',
      sheetId: 'sheet_orders',
      viewId: 'view_grid',
      recordId: undefined,
      commentId: undefined,
      fieldId: undefined,
      openComments: undefined,
      mode: undefined,
      embedded: undefined,
      role: undefined,
    })
  })

  it('maps the pilot form URL contract and ignores invalid optional query values', async () => {
    const props = await resolveMultitableProps('/multitable/sheet_orders/view_form?baseId=base_ops&mode=form&recordId=rec_123&embedded=1&role=viewer&unknown=skipme')

    expect(props).toEqual({
      baseId: 'base_ops',
      sheetId: 'sheet_orders',
      viewId: 'view_form',
      recordId: 'rec_123',
      commentId: undefined,
      fieldId: undefined,
      openComments: undefined,
      mode: 'form',
      embedded: true,
      role: 'viewer',
    })
  })

  it('maps forced non-grid view modes for direct smoke links', async () => {
    const props = await resolveMultitableProps('/multitable/sheet_orders/view_gantt?mode=gantt')

    expect(props).toMatchObject({
      sheetId: 'sheet_orders',
      viewId: 'view_gantt',
      mode: 'gantt',
    })
  })

  it('maps comment jump query state into workbench props', async () => {
    const props = await resolveMultitableProps('/multitable/sheet_orders/view_grid?baseId=base_ops&recordId=rec_123&commentId=cmt_42&fieldId=fld_notes&openComments=true')

    expect(props).toEqual({
      baseId: 'base_ops',
      sheetId: 'sheet_orders',
      viewId: 'view_grid',
      recordId: 'rec_123',
      commentId: 'cmt_42',
      fieldId: 'fld_notes',
      openComments: true,
      mode: undefined,
      embedded: undefined,
      role: undefined,
    })
  })
})

describe('public multitable form route wiring', () => {
  it('maps the public form URL contract into route props', async () => {
    const PublicFormStub = defineComponent({
      name: 'PublicFormStub',
      template: '<div />',
    })
    const router = createRouter({
      history: createMemoryHistory(),
      routes: [buildPublicMultitableFormRoute(PublicFormStub)],
    })

    await router.push('/multitable/public-form/sheet_orders/view_form?publicToken=pub_123')
    await router.isReady()

    expect(router.currentRoute.value.name).toBe(AppRouteNames.MULTITABLE_PUBLIC_FORM)
    const matched = router.currentRoute.value.matched.find((record) => record.name === AppRouteNames.MULTITABLE_PUBLIC_FORM)
    expect(matched?.path).toBe(ROUTE_PATHS.MULTITABLE_PUBLIC_FORM)
    expect(matched?.meta).toMatchObject({
      hideNavbar: true,
      requiresAuth: false,
      skipShellBootstrap: true,
    })
    expect(resolvePublicMultitableFormRouteProps(router.currentRoute.value as any)).toEqual({
      sheetId: 'sheet_orders',
      viewId: 'view_form',
      publicToken: 'pub_123',
      prefillQuery: {},
    })
  })

  it('surfaces only prefill_* query params (first value) and excludes other query', async () => {
    const PublicFormStub = defineComponent({ name: 'PublicFormStub', template: '<div />' })
    const router = createRouter({
      history: createMemoryHistory(),
      routes: [buildPublicMultitableFormRoute(PublicFormStub)],
    })

    await router.push('/multitable/public-form/sheet_orders/view_form?publicToken=pub_123&prefill_fld_a=Alpha&prefill_fld_b=Bravo&prefill_fld_b=Second&other=x')
    await router.isReady()

    expect(resolvePublicMultitableFormRouteProps(router.currentRoute.value as any)).toEqual({
      sheetId: 'sheet_orders',
      viewId: 'view_form',
      publicToken: 'pub_123',
      prefillQuery: { prefill_fld_a: 'Alpha', prefill_fld_b: 'Bravo' },
    })
  })
})
