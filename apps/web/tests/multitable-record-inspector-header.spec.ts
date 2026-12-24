/**
 * Record inspector v3 (2026-09-05, docs/development/multitable-record-inspector-v3-design-20260905.md,
 * PR-A §1.2 header + §1.5 keyboard). New surface this PR-A slice adds to MetaRecordInspector.vue:
 * the Row A toolbar (icon-only, never wraps) + kebab menu, the Row B title block (eyebrow +
 * primary-field value, editable when permitted), the prev/next keyboard chord, and the §3.3
 * tab-switch focus split. Pre-existing header/menu-item-gate/click-emit coverage already rewritten
 * in multitable-record-drawer-t5-migration.spec.ts (opens the kebab, asserts gates/classes/clicks
 * per item) is NOT duplicated here — this file's job is the NEW behaviors that spec never asserted:
 * toolbar structure, kebab a11y wiring + roving + Escape-refocus, title editing, the chord, and
 * tab-switch focus.
 *
 * i18n discipline: every string assertion below reads through `recordLabel`/`metaCoreLabel` (the
 * SAME helpers the component itself calls), never a hardcoded copy literal — so this file can never
 * drift from the label tables it is meant to test against.
 */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createApp, h, nextTick, ref, watch, type App, type VNodeChild } from 'vue'
import MetaRecordInspector from '../src/multitable/components/MetaRecordInspector.vue'
import { createWorkbenchUndo, drawerCommitContainers, installWorkbenchUndo, isWorkbenchGridSurface } from '../src/multitable/utils/workbench-undo'
import type { MetaField, MetaRecord } from '../src/multitable/types'
import { useLocale } from '../src/composables/useLocale'
import { recordLabel, recordPosition } from '../src/multitable/utils/meta-record-labels'
import { metaCoreLabel } from '../src/multitable/utils/meta-core-labels'
import { formatRecordFieldValue, resolvePrimaryField } from '../src/multitable/utils/recordDisplay'

async function flushUi(cycles = 4) {
  for (let i = 0; i < cycles; i += 1) {
    await Promise.resolve()
    await nextTick()
  }
}

function readSrc(rel: string): string {
  return readFileSync(join(__dirname, '..', rel), 'utf8')
}

const TITLE_FIELD: MetaField = { id: 'fld_title', name: 'Title', type: 'string' } as MetaField
const NOTES_FIELD: MetaField = { id: 'fld_notes', name: 'Notes', type: 'longText' } as MetaField
const FIELDS: MetaField[] = [TITLE_FIELD, NOTES_FIELD]
const RECORD: MetaRecord = { id: 'rec_1', version: 1, data: { fld_title: 'Alpha', fld_notes: '' } } as MetaRecord

function fakeApiClient() {
  return {
    getRecordSubscriptionStatus: vi.fn().mockResolvedValue({ subscribed: false, subscription: null }),
    subscribeRecord: vi.fn().mockResolvedValue({ subscribed: true, subscription: null }),
    unsubscribeRecord: vi.fn().mockResolvedValue({ subscribed: false, subscription: null }),
  }
}

interface HarnessOptions {
  record?: MetaRecord | null
  fields?: MetaField[]
  recordIds?: string[]
  canEdit?: boolean
  // P3-1 (2026-09-05, header-overflow-bound follow-up): every one of these defaults to `false` (the
  // pre-existing default shape every OTHER test in this file already relies on) unless a test opts
  // in — so adding them here changes no existing test's rendered output.
  canComment?: boolean
  canDelete?: boolean
  canCreate?: boolean
  canManageAutomation?: boolean
  canManageRecordPermissions?: boolean
  rowActions?: Record<string, unknown> | null
  fieldPermissions?: Record<string, unknown> | null
  openerEl?: HTMLElement | null
  preserveFocusOnClose?: boolean
  onClose?: () => void
  onNavigate?: (id: string) => void
  onPatch?: (fieldId: string, value: unknown) => void
}

// Tracked so `afterEach` can PROPERLY `app.unmount()` every mounted app (not just wipe
// `document.body.innerHTML`, which several sibling spec files in this repo do — that leaves
// MtPopover's `document.addEventListener('mousedown'/'keydown', ...)` listeners from the just-wiped
// instance still live, referencing detached elements; a later test's own keydown dispatch then also
// re-fires those stale handlers, observed as cross-test focus/console-error contamination when
// several kebab-opening tests in this file ran back to back). MtMenu/MtPopover mounted more than
// once per file makes correct teardown load-bearing here in a way most single-mount specs never hit.
const mountedApps: App[] = []

// F3 (2026-09-05, round 3): the ONE `createApp({ render })` in this file. `vue/one-component-per-file`
// counts every `createApp({...})` / `defineComponent({...})` object literal as a component and reports
// ALL of them once a file holds more than one — this file held three (mountInspector,
// mountToggleableInspector, and the record-prop re-sync test's inline app). Every mount now routes
// through this single factory with a render CLOSURE; reactive harness state lives in `ref`s the
// closure reads (so a later `someRef.value = …` re-renders exactly as the old `data()`-based inline
// component did). One component definition per file — no disable comment needed.
function mountApp(render: () => VNodeChild): { container: HTMLElement; app: App } {
  const container = document.createElement('div')
  document.body.appendChild(container)
  const app = createApp({ render })
  app.mount(container)
  mountedApps.push(app)
  return { container, app }
}

function mountInspector(options: HarnessOptions = {}): { container: HTMLElement; app: App } {
  return mountApp(() =>
    h(MetaRecordInspector, {
      visible: true,
      record: 'record' in options ? options.record : RECORD,
      fields: options.fields ?? FIELDS,
      canEdit: options.canEdit ?? true,
      canComment: options.canComment ?? false,
      canDelete: options.canDelete ?? false,
      canCreate: options.canCreate ?? false,
      canManageAutomation: options.canManageAutomation ?? false,
      canManageRecordPermissions: options.canManageRecordPermissions ?? false,
      recordIds: options.recordIds ?? ['rec_1'],
      rowActions: options.rowActions as any,
      fieldPermissions: options.fieldPermissions as any,
      sheetId: 'sheet_1',
      apiClient: fakeApiClient() as any,
      openerEl: options.openerEl,
      ...(options.preserveFocusOnClose ? { preserveFocusOnClose: true } : {}),
      ...(options.onClose ? { onClose: options.onClose } : {}),
      ...(options.onNavigate ? { onNavigate: options.onNavigate } : {}),
      ...(options.onPatch ? { onPatch: options.onPatch } : {}),
    }),
  )
}

// P1 (2026-09-05, focus capture/restore fix): the REAL workbench mounts this component's instance
// ONCE and toggles `visible` false→true→false→true→… over and over for every real open/close cycle
// (`mountInspector` above — like several OTHER pre-existing specs in this file — instead mounts
// with `visible` already `true` and unmounts the whole app for "close", which only exercises this
// file's onMounted/onBeforeUnmount FALLBACK path, never the live `watch(() => props.visible, ...)`
// mechanism the real workbench actually depends on). This harness reproduces the real shape: ONE
// persistent component instance, `visible` and `openerEl` both reactive so a test can drive the
// exact false→true→false→true sequence the finding names.
function mountToggleableInspector(): { container: HTMLElement; app: App; setVisible: (v: boolean) => void; setOpener: (el: HTMLElement | null) => void } {
  // F3 (round 3): `ref`s read inside the render closure replace the previous inline component's
  // `data()` — same reactivity (a write re-renders the ONE persistent MetaRecordInspector instance),
  // without a second `createApp({...})` object literal in this file. `apiClient` is created once here
  // rather than per render so its identity stays stable across the visible/opener toggles, matching
  // how the real workbench passes a single long-lived client.
  const visible = ref(false)
  const openerEl = ref<HTMLElement | null>(null)
  const apiClient = fakeApiClient() as any
  const { container, app } = mountApp(() =>
    h(MetaRecordInspector, {
      visible: visible.value,
      record: RECORD,
      fields: FIELDS,
      canEdit: true,
      canComment: false,
      canDelete: false,
      recordIds: ['rec_1'],
      sheetId: 'sheet_1',
      apiClient,
      openerEl: openerEl.value,
    }),
  )
  return {
    container,
    app,
    setVisible: (v: boolean) => { visible.value = v },
    setOpener: (el: HTMLElement | null) => { openerEl.value = el },
  }
}

afterEach(() => {
  while (mountedApps.length > 0) {
    try { mountedApps.pop()!.unmount() } catch { /* already unmounted by the test itself */ }
  }
  document.body.innerHTML = ''
  useLocale().setLocale('en')
  vi.restoreAllMocks()
})

function kebabTrigger(root: HTMLElement): HTMLButtonElement {
  return root.querySelector<HTMLButtonElement>('[data-testid="record-inspector-menu"]')!
}
async function openKebab(root: HTMLElement) {
  // jsdom does NOT move focus on `.click()` the way a real browser does for a mouse click on a
  // focusable button — an explicit `.focus()` first keeps `document.activeElement` at click time
  // truthful to a real click, which MtMenu's own "capture the trigger to restore focus to it later"
  // logic (see that file's own comment) depends on.
  const trigger = kebabTrigger(root)
  trigger.focus()
  // N3 (2026-09-05, round 3): identical exposure to the race fixed in
  // multitable-record-drawer-t5-migration.spec.ts's `openKebabMenu` (see its comment for the full
  // mechanism and the Date.now()-pinned proof): Vue's DOM event invoker drops the click at MtPopover's
  // OUTER trigger handler whenever the click lands in the same millisecond that handler was attached,
  // because the inner MtButton `@click` stamps the event first. Not yet observed failing in THIS file,
  // but every kebab-opening test here mounts the same component and clicks the same MtIconButton the
  // same way, so the latent flake is closed here too: let ≥1ms of real time elapse before clicking.
  // Round 4 (2026-09-05, NIT): an EXACT wait — spin (1ms timer per round, capped at 50) until
  // `Date.now()` has actually advanced past the value it held here, i.e. past every `attached` stamp
  // written during mount — rather than a fixed `setTimeout(2)` that only makes the advance likely.
  const start = Date.now()
  for (let i = 0; i < 50 && Date.now() <= start; i += 1) await new Promise<void>((resolve) => setTimeout(resolve, 1))
  trigger.click()
  await flushUi()
  // Round 5 (2026-09-05, refuter NIT): assert the menu actually OPENED — the same bounded settle +
  // assertion the t5 spec's `openKebabMenu` already carries — so a caller whose only expectation is
  // an ABSENCE (`.meta-record-drawer__inbox-link` is null; `onClose` was not called) can never pass
  // vacuously against a menu that never opened. Reports by name HERE, not as a downstream null-deref.
  for (let i = 0; i < 10 && !document.querySelector('.mt-menu'); i += 1) await flushUi()
  expect(document.querySelector('.mt-menu')).not.toBeNull()
}
function menuItems(): HTMLElement[] {
  return Array.from(document.querySelectorAll<HTMLElement>('.mt-menu [role^="menuitem"]'))
}

// P3-1 (2026-09-05, header-overflow-bound follow-up): the pinned allow-list for
// "toolbar holds only icon buttons + nav" (the design's own framing for why Row A "can never
// overflow by construction", MetaRecordInspector.vue's file-header comment). `.mt-popover__trigger`
// is MtMenu's own rendered trigger wrapper (the kebab `MtIconButton`) — see MtPopover.vue's template.
const ALLOWED_TOOLBAR_CHILD_SELECTOR = [
  '.meta-record-drawer__nav',
  '.meta-record-drawer__toolbar-spacer',
  '.meta-record-drawer__btn--comment',
  '[data-testid="record-inspector-copy-link"]',
  '.meta-record-drawer__expand',
  '.mt-popover__trigger',
  '.meta-record-drawer__close',
].join(', ')
function assertToolbarChildSetIsClosed(toolbar: Element) {
  for (const child of Array.from(toolbar.children)) {
    expect(child.matches(ALLOWED_TOOLBAR_CHILD_SELECTOR)).toBe(true)
  }
}

// G1 (2026-09-05, round 3): the DIRECT-child allow-list above bounds which boxes sit in the toolbar
// row, but a labelled control NESTED inside an allowed container (e.g. a stray `<button>` inside
// `.meta-record-drawer__nav`) sails through it. This closes that hole: EVERY interactive descendant
// of the toolbar (`button`, `a`, `[role="button"]`, at any depth) must be one of the seven known
// controls — identified by data-testid / class, or, for the two nav MtIconButtons (which carry
// neither), by their `aria-label` read through `recordLabel` so the pin follows the label table.
// `expectedCount` pins the set's SIZE too, so a duplicate of an allowed control is also caught.
// Mutation: add `<button aria-label="x">` inside `.meta-record-drawer__nav` in the component template
// → `offenders` is non-empty here (and the count is off by one) → red.
function allowedToolbarControlSelector(): string {
  return [
    `.meta-record-drawer__nav > button[aria-label="${recordLabel('record.previous', false)}"]`,
    `.meta-record-drawer__nav > button[aria-label="${recordLabel('record.next', false)}"]`,
    '.meta-record-drawer__btn--comment',
    '[data-testid="record-inspector-copy-link"]',
    '[data-testid="record-inspector-expand-toggle"]',
    '[data-testid="record-inspector-menu"]',
    '.meta-record-drawer__close',
  ].join(', ')
}
function assertToolbarControlSetIsClosed(toolbar: Element, expectedCount: number) {
  const controls = Array.from(toolbar.querySelectorAll<HTMLElement>('button, a, [role="button"]'))
  const offenders = controls.filter((el) => !el.matches(allowedToolbarControlSelector())).map((el) => el.outerHTML)
  expect(offenders).toEqual([])
  expect(controls).toHaveLength(expectedCount)
}

describe('MetaRecordInspector header v3 (PR-A §1.2)', () => {
  describe('Row A toolbar structure', () => {
    it.each([false, true])('defers blur to the close guard only when requested (%s)', async (defer) => {
      const onClose = vi.fn()
      const { container } = mountInspector({ onClose, ...(defer ? { preserveFocusOnClose: true } : {}) })
      await flushUi()
      const close = container.querySelector<HTMLButtonElement>('.meta-record-drawer__close')!
      const down = new MouseEvent('mousedown', { bubbles: true, cancelable: true })
      close.dispatchEvent(down)
      expect(down.defaultPrevented).toBe(defer)
      expect(onClose).not.toHaveBeenCalled()
      close.click()
      expect(onClose).toHaveBeenCalledTimes(1)
    })

    it('renders exactly one .meta-record-drawer__toolbar row', async () => {
      const { container } = mountInspector()
      await flushUi()
      expect(container.querySelectorAll('.meta-record-drawer__toolbar')).toHaveLength(1)
    })

    it('the toolbar child set is {nav, comment-chip?, copy-link, expand, menu, close} — comment chip absent when canComment is false (this harness)', async () => {
      const { container } = mountInspector({ recordIds: ['rec_0', 'rec_1', 'rec_2'] })
      await flushUi()
      const toolbar = container.querySelector('.meta-record-drawer__toolbar')!
      expect(toolbar.querySelector('.meta-record-drawer__nav')).toBeTruthy()
      expect(toolbar.querySelector('.meta-record-drawer__btn--comment')).toBeNull() // canComment: false
      expect(toolbar.querySelector('[data-testid="record-inspector-copy-link"]')).toBeTruthy()
      expect(toolbar.querySelector('[data-testid="record-inspector-expand-toggle"]')).toBeTruthy()
      expect(toolbar.querySelector('[data-testid="record-inspector-menu"]')).toBeTruthy()
      expect(toolbar.querySelector('.meta-record-drawer__close')).toBeTruthy()
      // G1: with canComment false the interactive descendant set is exactly {prev, next, copy-link,
      // expand, kebab, close} — six, at any depth, nothing else.
      assertToolbarControlSetIsClosed(toolbar, 6)
    })

    // [source] jsdom performs no layout, so an actual overflow/wrap can't be observed here — this
    // proves the DECLARATION exists (real-browser verification is §3 PR-A's own remit, see the
    // Chromium checklist run separately).
    it('[source] .meta-record-drawer__toolbar declares flex-wrap: nowrap (jsdom cannot verify the resulting layout)', () => {
      const src = readSrc('src/multitable/components/MetaRecordInspector.vue')
      const rule = src.match(/\.meta-record-drawer__toolbar\s*\{[^}]*\}/)?.[0] ?? ''
      expect(rule).toMatch(/flex-wrap:\s*nowrap/)
    })

    // P3-1 (2026-09-05): with EVERY optional header affordance present at once (the real overflow
    // risk profile — the previous test above always mounts with `canComment: false`, which can never
    // exercise the comment chip's own contribution to the row at all), the toolbar's direct child set
    // must still match the pinned allow-list exactly — nothing else may sneak in. Mutation: append a
    // stray labeled `<button>Preview</button>` inside `.meta-record-drawer__toolbar` in
    // MetaRecordInspector.vue's template → this test (and ONLY this test) reds.
    it('with ALL header gates true, the toolbar child set still matches the "icon buttons + nav only" allow-list exactly — no stray content', async () => {
      const { container } = mountInspector({
        recordIds: ['rec_0', 'rec_1', 'rec_2'],
        canComment: true,
        canDelete: true,
        canCreate: true,
        canManageAutomation: true,
        canManageRecordPermissions: true,
      })
      await flushUi()
      const toolbar = container.querySelector('.meta-record-drawer__toolbar')!
      // Sanity: prove the gates actually engaged (a vacuous pass with every gate silently ignored
      // would trivially satisfy the allow-list below for the wrong reason).
      expect(toolbar.querySelector('.meta-record-drawer__btn--comment')).toBeTruthy()
      expect(toolbar.children.length).toBeGreaterThanOrEqual(6)
      assertToolbarChildSetIsClosed(toolbar)
      // G1: every gate on → the interactive descendant set is exactly the seven known controls
      // (prev, next, comment chip, copy-link, expand, kebab, close), at any depth — a labelled
      // control smuggled INSIDE an allowed container (the direct-child check's blind spot) reds here.
      assertToolbarControlSetIsClosed(toolbar, 7)
    })

    // P3-1 (2026-09-05): the allow-list test above bounds WHICH elements the toolbar may contain
    // (the "stray element" failure mode, mutation-proven above) — it does NOT, by itself, bound how
    // WIDE an ALLOWED child may render (jsdom performs no layout, so an allowed child growing
    // arbitrarily wide is invisible to it). This is the source-text pin for the two CSS bounds that
    // cover THAT failure mode instead: the position-text span and the comment-chip button both carry
    // a `max-width` + overflow/ellipsis backstop, so neither can push the (non-shrinking, `flex-wrap:
    // nowrap`) toolbar row wider than the panel even if its content is unexpectedly long — see each
    // rule's own comment for why (compact-number formatting for the former, "no badge to cap" for
    // the latter). Real-browser verification of the resulting layout is out of scope for this pin,
    // same as this file's other CSS claims.
    it('[source] .meta-record-drawer__nav-pos and .meta-record-drawer__btn--comment both carry a max-width + overflow bound (jsdom cannot verify the resulting layout)', () => {
      const src = readSrc('src/multitable/components/MetaRecordInspector.vue')
      const navPosRule = src.match(/\.meta-record-drawer__nav-pos\s*\{[^}]*\}/)?.[0] ?? ''
      expect(navPosRule).toMatch(/max-width:\s*64px/)
      expect(navPosRule).toMatch(/text-overflow:\s*ellipsis/)
      // G2 (2026-09-05, round 3): `text-overflow: ellipsis` is inert without BOTH `overflow: hidden`
      // (the box must actually clip) and `white-space: nowrap` (the text must stay on the one line
      // that overflows) — pinning `max-width` + `text-overflow` alone would let either be dropped
      // with every assertion here still green. Mutation: delete `overflow: hidden` from the
      // `.meta-record-drawer__nav-pos` rule → the first line below reds.
      expect(navPosRule).toMatch(/overflow:\s*hidden/)
      expect(navPosRule).toMatch(/white-space:\s*nowrap/)
      const commentBtnRule = src.match(/\.meta-record-drawer__btn--comment\s*\{[^}]*\}/)?.[0] ?? ''
      expect(commentBtnRule).toMatch(/max-width:\s*140px/)
    })

    // N2 (2026-09-05, round 3; real-browser measured by the reviewer — Chromium, 560px panel, long
    // label injected: the chip's inline-flex root grew to the label's 239px while the 140px button
    // clipped it, so the label never overflowed ITSELF and `text-overflow: ellipsis` never rendered).
    // The fix lives entirely in this component's scoped `:deep()` rules (MetaCommentActionChip.vue is
    // comment-affordance-locked and untouched): the chip root becomes a block-level `flex` box capped
    // at `max-width: 100%` of the button's content box, and the label a `flex: 1 1 auto; min-width: 0`
    // item that overflows itself — the box the ellipsis renders on. Source-text pin ONLY: jsdom cannot
    // lay out, so the rendered ellipsis (label clientWidth < scrollWidth, button ≤ 140px, toolbar one
    // row) is re-measured in a real browser by the reviewer, not by this test.
    it('[source] the comment-chip :deep() rules bound the chip root (flex, min-width 0, max-width 100%) and make the label an overflowing flex item (jsdom cannot verify the rendered ellipsis)', () => {
      const src = readSrc('src/multitable/components/MetaRecordInspector.vue')
      const rootRule = src.match(/\.meta-record-drawer__btn--comment :deep\(\.meta-comment-action-chip\)\s*\{[^}]*\}/)?.[0] ?? ''
      expect(rootRule).toMatch(/display:\s*flex/)
      expect(rootRule).toMatch(/min-width:\s*0/)
      expect(rootRule).toMatch(/max-width:\s*100%/)
      const labelRule = src.match(/\.meta-record-drawer__btn--comment :deep\(\.meta-comment-action-chip__label\)\s*\{[^}]*\}/)?.[0] ?? ''
      expect(labelRule).toMatch(/flex:\s*1 1 auto/)
      expect(labelRule).toMatch(/min-width:\s*0/)
      expect(labelRule).toMatch(/overflow:\s*hidden/)
      expect(labelRule).toMatch(/text-overflow:\s*ellipsis/)
      expect(labelRule).toMatch(/white-space:\s*nowrap/)
    })

    // P2-A (2026-09-05, design brief §1.3): `.meta-record-drawer__tabs-bar` is the container-query
    // container; below 420px the tabs pill and each tab get narrow-width flex rules. Source-text pin
    // only — jsdom implements neither layout nor CSS Container Queries, so the resulting layout itself
    // is NOT verified here (same caveat this file's sibling flex-wrap pin above already discloses).
    // 2026-11-06: the original `flex: 1; min-width: 0` on both was measured in Safari and Chromium to
    // overlap the en tab labels at 360-440px (`flex: 1` = a zero basis, so the pill never wrapped away
    // from the hide-empty toggle and the tabs shrank below their text). The pin now holds the fix: a
    // content-sized basis on the pill (never `flex: 1` / a 0 basis), and tabs never narrower than their
    // labels. The measured outcome (no tab narrower than its text, en + zh-CN, 360/400/440/480px) is
    // in that PR's description.
    it('[source] .meta-record-drawer__tabs-bar is a container, and @container (width < 420px) gives the pill a content-sized basis (min-width 0) and each tab at least its label width (jsdom cannot verify the resulting layout)', () => {
      const src = readSrc('src/multitable/components/MetaRecordInspector.vue')
      const tabsBarRule = src.match(/\.meta-record-drawer__tabs-bar\s*\{[^}]*\}/)?.[0] ?? ''
      expect(tabsBarRule).toMatch(/container-type:\s*inline-size/)
      const query = src.match(/@container \(width < 420px\)\s*\{[\s\S]*?\n\}/)?.[0] ?? ''
      expect(query).toBeTruthy()
      // one rule each for the pill and the tab inside the block (a second one could undo the first)
      expect(query.match(/\.meta-record-drawer__tabs\s*\{/g)?.length).toBe(1)
      expect(query.match(/\.meta-record-drawer__tab\s*\{/g)?.length).toBe(1)
      const tabsRule = query.match(/\.meta-record-drawer__tabs\s*\{[^}]*\}/)?.[0] ?? ''
      expect(tabsRule).toMatch(/flex:\s*1 1 auto\s*;/)
      expect(tabsRule).toMatch(/min-width:\s*0\s*;/)
      // the overlap's cause: a zero flex basis on the pill (`flex: 1`, `flex: 1 1 0`, a `flex-basis`,
      // `width: 0`); and one `flex` declaration only, so a later one cannot override the content basis
      expect(tabsRule).not.toMatch(/flex:\s*1\s*;|flex:\s*1 1 0|flex-basis|(?<![-\w])width:\s*0/)
      expect(tabsRule.match(/(?<![-\w])flex:/g)?.length).toBe(1)
      const tabRule = query.match(/\.meta-record-drawer__tab\s*\{[^}]*\}/)?.[0] ?? ''
      expect(tabRule).toMatch(/flex:\s*1 1 auto\s*;/)
      expect(tabRule).toMatch(/min-width:\s*max-content\s*;/)
      expect(tabRule).not.toMatch(/min-width:\s*0/)
      // the padding that fits the four en labels on one row at the 360px drawer (measured; 12px wraps)
      expect(tabRule).toMatch(/padding:\s*5px 6px\s*;/)

      // Placement (real-browser-verified defect, caught before landing — see the @container block's
      // own comment): the block must come AFTER the UNCONDITIONAL base `.meta-record-drawer__tab`
      // rule (`min-width: 76px`), not before it. The rule-text assertions above alone do NOT catch a
      // regression that moves the block back above that base rule — the strings would still be
      // present, just in the wrong relative order, and same-specificity CSS cascade order (a
      // `@container` wrapper adds none of its own) would then let the LATER, unconditional base rule
      // (`min-width: 76px; padding: 5px 12px`) win at every width, so the en tabs wrap again.
      const baseTabRuleIndex = src.indexOf('.meta-record-drawer__tab { min-width: 76px')
      const containerQueryIndex = src.indexOf('@container (width < 420px)')
      expect(baseTabRuleIndex).toBeGreaterThan(0)
      expect(containerQueryIndex).toBeGreaterThan(baseTabRuleIndex)
    })
  })

  describe('kebab menu a11y wiring', () => {
    it('trigger carries aria-haspopup=menu and aria-expanded flips false -> true on open', async () => {
      const { container } = mountInspector()
      await flushUi()
      const trigger = kebabTrigger(container)
      expect(trigger.getAttribute('aria-haspopup')).toBe('menu')
      expect(trigger.getAttribute('aria-expanded')).toBe('false')
      trigger.click()
      await flushUi()
      expect(trigger.getAttribute('aria-expanded')).toBe('true')
    })

    it('comment-inbox item present iff resolvedCanComment && hasRouter — absent here (router-less, canComment false)', async () => {
      const { container } = mountInspector()
      await openKebab(container)
      expect(document.querySelector('.meta-record-drawer__inbox-link')).toBeNull()
    })
  })

  describe('the menu belongs to the record it was opened on', () => {
    const deleteItem = () => document.querySelector<HTMLElement>('.meta-record-drawer__btn--danger')

    it('closes when the drawer moves to another record or to none, and stays open when the same record is read again', async () => {
      const record = ref<MetaRecord | null>(RECORD)
      const onDelete = vi.fn()
      const apiClient = fakeApiClient() as any
      const { container } = mountApp(() => h(MetaRecordInspector, {
        visible: true, record: record.value, fields: FIELDS, canEdit: true, canComment: false, canDelete: true,
        recordIds: ['rec_1', 'rec_2'], sheetId: 'sheet_1', apiClient, onDelete,
      }))
      await openKebab(container)
      record.value = { ...RECORD, version: 2 }
      await flushUi()
      expect(deleteItem()).not.toBeNull()
      record.value = { ...RECORD, id: 'rec_2' }
      await flushUi()
      expect(menuItems()).toHaveLength(0)
      await openKebab(container)
      record.value = null
      await flushUi()
      expect(menuItems()).toHaveLength(0)
      expect(onDelete).not.toHaveBeenCalled()
    })

    it('offers no delete while the drawer shows no record', async () => {
      const { container } = mountInspector({ record: null, canDelete: true, canManageAutomation: true })
      await openKebab(container)
      expect(menuItems().length).toBeGreaterThan(0)
      expect(deleteItem()).toBeNull()
      expect(document.querySelector('.meta-record-drawer__menu-separator')).toBeNull()
    })
  })

  describe('MtMenu roving + Escape', () => {
    it('ArrowDown/ArrowUp/Home/End move focus among menu items', async () => {
      const { container } = mountInspector({ canEdit: true, rowActions: null })
      // canManageAutomation/canManageRecordPermissions/canCreate default false, canDelete false,
      // canLoadSubscription needs apiClient+sheetId+record.id (all present) -> watch item renders.
      // Settle the subscription-status fetch FIRST — MtMenu's own auto-focus-first-item logic
      // excludes `:disabled` items, and the watch row is `disabled` while `subscriptionLoading` is
      // still true; opening the menu before that resolves would find zero enabled items to focus.
      await flushUi()
      await openKebab(container)
      const items = menuItems()
      expect(items.length).toBeGreaterThan(0)
      expect(document.activeElement).toBe(items[0]) // auto-focused on open

      document.activeElement!.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true, cancelable: true }))
      expect(document.activeElement).toBe(items[items.length > 1 ? 1 : 0])

      document.activeElement!.dispatchEvent(new KeyboardEvent('keydown', { key: 'End', bubbles: true, cancelable: true }))
      expect(document.activeElement).toBe(items[items.length - 1])

      document.activeElement!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Home', bubbles: true, cancelable: true }))
      expect(document.activeElement).toBe(items[0])
    })

    it('Escape (dispatched inside the open menu) closes it and returns focus to the trigger', async () => {
      const { container } = mountInspector()
      const trigger = kebabTrigger(container)
      await flushUi() // settle the subscription fetch before opening — see the roving test's own comment
      await openKebab(container)
      const items = menuItems()
      expect(items.length).toBeGreaterThan(0)
      document.activeElement!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))
      await flushUi()
      expect(menuItems()).toHaveLength(0) // Teleported panel removed
      expect(document.activeElement).toBe(trigger)
    })
  })

  describe('root Escape dispatch order (§1.5 item 1: kebab open -> close menu, not the panel)', () => {
    it('Escape dispatched on the (still-focused) trigger while the menu is open closes the menu and emits no close', async () => {
      const onClose = vi.fn()
      const { container } = mountInspector({ onClose })
      const trigger = kebabTrigger(container)
      await openKebab(container)
      // The realistic race this covers: focus has not yet moved off the trigger onto the first item
      // (MtMenu's own auto-focus is a nextTick later) — dispatch straight on the trigger, which IS
      // inside `.meta-record-drawer` so it reaches `onInspectorKeydown`. See that function's own
      // comment for why the common "focus already on a menu item" case never reaches this listener
      // at all (Teleport breaks bubbling) and is covered by MtMenu's own Escape handling instead.
      trigger.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))
      await flushUi()
      expect(menuItems()).toHaveLength(0)
      expect(onClose).not.toHaveBeenCalled()
    })

    // Round 3 (2026-09-05, refuter finding on round 2): the COMMON real-world Escape path — focus on a
    // menu ITEM (MtMenu auto-focused it on open), not on the trigger — was asserted for "menu closed +
    // focus back on the trigger" on MtMenu in isolation (multitable-ui-p2-1b-overlays.spec.ts) and in
    // this file's `MtMenu roving + Escape` block, but never together with (c) "the REAL inspector did
    // NOT emit close". Mechanism as implemented (read before writing this): the menu content is
    // Teleported to `document.body`, so this keydown never bubbles into `.meta-record-drawer` and
    // never reaches the root `onInspectorKeydown` at all — MtMenu's own `.mt-menu` handler consumes
    // it (`preventDefault` + `isOpen=false` + a nextTick refocus of the trigger it captured at open);
    // the root handler's `defaultPrevented` early-return is an independent second guard for a
    // non-Teleported Escape. `defaultPrevented` is asserted below so the MECHANISM is pinned, not
    // just the outcome. Mutation: delete the `trigger.focus()` refocus in MtMenu.vue's Escape branch
    // → assertion (b) reds (activeElement is `body`, not the kebab) while the menu still closes.
    it('Escape dispatched on the FOCUSED MENU ITEM closes the menu, returns focus to the kebab trigger, and emits NO close (real MetaRecordInspector)', async () => {
      const onClose = vi.fn()
      const { container } = mountInspector({ onClose })
      const trigger = kebabTrigger(container)
      await flushUi() // settle the subscription fetch before opening — see the roving test's own comment
      await openKebab(container)
      const items = menuItems()
      expect(items.length).toBeGreaterThan(0)
      const focusedItem = document.activeElement as HTMLElement
      expect(items).toContain(focusedItem) // discriminating setup: focus IS on a menu item…
      expect(focusedItem).not.toBe(trigger) // …not on the trigger (the sibling test above covers that)

      const escape = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })
      focusedItem.dispatchEvent(escape)
      expect(escape.defaultPrevented).toBe(true) // MtMenu consumed it — the mechanism itself
      await flushUi()

      expect(menuItems()).toHaveLength(0) // (a) menu closed — Teleported panel removed
      expect(trigger.getAttribute('aria-expanded')).toBe('false')
      expect(document.activeElement).toBe(trigger) // (b) focus returned to the kebab trigger
      expect(onClose).not.toHaveBeenCalled() // (c) the PANEL did not close
      expect(container.querySelector('.meta-record-drawer')).toBeTruthy() // still rendered
    })

    it('positive control: Escape with the menu CLOSED emits close exactly once', async () => {
      const onClose = vi.fn()
      const { container } = mountInspector({ onClose })
      await flushUi()
      container.querySelector('.meta-record-drawer')!.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }),
      )
      await flushUi()
      expect(onClose).toHaveBeenCalledTimes(1)
    })
  })

  describe('Row B title block', () => {
    it('renders the eyebrow (record.title) and the primary-field value as an editable input when canEditField(primary) && type===string', async () => {
      const { container } = mountInspector()
      await flushUi()
      const eyebrow = container.querySelector('.meta-record-drawer__eyebrow')
      expect(eyebrow?.textContent).toBe(recordLabel('record.title', false))
      const input = container.querySelector<HTMLInputElement>('.meta-record-drawer__title-input')
      expect(input).toBeTruthy()
      expect(input!.value).toBe('Alpha')
      expect(input!.getAttribute('aria-label')).toBe(recordLabel('record.titleFieldAria', false))
    })

    it('renders a read-only title-text div when the primary field is not editable (canEdit false)', async () => {
      const { container } = mountInspector({ canEdit: false })
      await flushUi()
      expect(container.querySelector('.meta-record-drawer__title-input')).toBeNull()
      const text = container.querySelector('.meta-record-drawer__title-text')
      expect(text).toBeTruthy()
      expect(text!.textContent).toBe('Alpha')
    })

    it('change commits via the same patch sink as every other field editor', async () => {
      const onPatch = vi.fn()
      const { container } = mountInspector({ onPatch })
      await flushUi()
      const input = container.querySelector<HTMLInputElement>('.meta-record-drawer__title-input')!
      input.value = 'Beta'
      input.dispatchEvent(new Event('change', { bubbles: true }))
      await flushUi()
      expect(onPatch).toHaveBeenCalledWith('fld_title', 'Beta')
    })

    it('Escape reverts the displayed value, emits no patch, and does not close the panel (root sees defaultPrevented)', async () => {
      const onPatch = vi.fn()
      const onClose = vi.fn()
      const { container } = mountInspector({ onPatch, onClose })
      await flushUi()
      const input = container.querySelector<HTMLInputElement>('.meta-record-drawer__title-input')!
      input.value = 'Typed but not committed'
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))
      await flushUi()
      expect(input.value).toBe('Alpha')
      expect(onPatch).not.toHaveBeenCalled()
      expect(onClose).not.toHaveBeenCalled()
    })

    it('prop change (record.data) re-syncs the input value (server-rejection revert)', async () => {
      // F3 (round 3): a `ref` read by the render closure replaces this test's former inline
      // `data()`/`created()` component (see `mountApp`'s own comment) — identical reactivity.
      const record = ref<MetaRecord>(RECORD)
      const apiClient = fakeApiClient() as any
      const { container, app } = mountApp(() =>
        h(MetaRecordInspector, {
          visible: true,
          record: record.value,
          fields: FIELDS,
          canEdit: true,
          canComment: false,
          canDelete: false,
          recordIds: ['rec_1'],
          sheetId: 'sheet_1',
          apiClient,
        }),
      )
      await flushUi()
      record.value = { id: 'rec_1', version: 2, data: { fld_title: 'Reverted', fld_notes: '' } } as MetaRecord
      await flushUi()
      const input = container.querySelector<HTMLInputElement>('.meta-record-drawer__title-input')!
      expect(input.value).toBe('Reverted')
      app.unmount()
    })
  })

  describe('prev/next chord (§1.5 item 3)', () => {
    it('hides page navigation for an off-page notification record and restores it when the page arrives', async () => {
      const ids = ref(['rec_0', 'rec_2'])
      const onNavigate = vi.fn()
      const { container } = mountInspector({ get recordIds() { return ids.value }, onNavigate })
      await flushUi()
      expect(container.querySelector('.meta-record-drawer__nav')).toBeNull()
      expect(container.querySelector<HTMLInputElement>('.meta-record-drawer__title-input')?.value).toBe('Alpha')
      expect(container.querySelector('.meta-record-drawer__close')).toBeTruthy()

      for (const [key, code] of [['<', 'Comma'], ['>', 'Period']]) {
        container.querySelector('.meta-record-drawer')!.dispatchEvent(new KeyboardEvent('keydown', {
          key, code, ctrlKey: true, shiftKey: true, bubbles: true, cancelable: true,
        }))
      }
      expect(onNavigate).not.toHaveBeenCalled()

      ids.value = ['rec_1', 'rec_2']
      await flushUi()
      expect(container.querySelector('.meta-record-drawer__nav-pos')?.textContent).toBe(recordPosition(1, 2, false))
      const [prev, next] = container.querySelectorAll<HTMLButtonElement>('.meta-record-drawer__nav button')
      expect(prev.disabled).toBe(true)
      expect(next.disabled).toBe(false)
      next.click()
      expect(onNavigate.mock.calls).toEqual([['rec_2']])
    })

    it('mod+shift+Comma/Period from inside a text control emits navigate with the neighbour id', async () => {
      const onNavigate = vi.fn()
      const { container } = mountInspector({ recordIds: ['rec_0', 'rec_1', 'rec_2'], onNavigate })
      await flushUi()
      const textarea = container.querySelector('.meta-record-drawer__textarea') as HTMLTextAreaElement
      expect(textarea).toBeTruthy()
      textarea.dispatchEvent(new KeyboardEvent('keydown', {
        key: '<', code: 'Comma', ctrlKey: true, shiftKey: true, bubbles: true, cancelable: true,
      }))
      expect(onNavigate).toHaveBeenCalledWith('rec_0')
      textarea.dispatchEvent(new KeyboardEvent('keydown', {
        key: '>', code: 'Period', ctrlKey: true, shiftKey: true, bubbles: true, cancelable: true,
      }))
      expect(onNavigate).toHaveBeenCalledWith('rec_2')
    })

    it('the chord does nothing while an input method composes (moving on would commit the unconverted text)', async () => {
      const onNavigate = vi.fn()
      const { container } = mountInspector({ recordIds: ['rec_0', 'rec_1', 'rec_2'], onNavigate })
      await flushUi()
      const textarea = container.querySelector('.meta-record-drawer__textarea') as HTMLTextAreaElement
      const chord = new KeyboardEvent('keydown', {
        key: '>', code: 'Period', ctrlKey: true, shiftKey: true, isComposing: true, bubbles: true, cancelable: true,
      })
      textarea.dispatchEvent(chord)
      expect(onNavigate).not.toHaveBeenCalled()
      expect(chord.defaultPrevented).toBe(false)
      // A key the input method took (keyCode 229), as some engines report it without isComposing.
      const taken = new KeyboardEvent('keydown', {
        key: '>', code: 'Period', ctrlKey: true, shiftKey: true, bubbles: true, cancelable: true,
      })
      Object.defineProperty(taken, 'keyCode', { value: 229 })
      textarea.dispatchEvent(taken)
      expect(onNavigate).not.toHaveBeenCalled()
    })

    it('bounds: chord at the first/last record emits nothing', async () => {
      const onNavigate = vi.fn()
      const { container } = mountInspector({ recordIds: ['rec_1'], onNavigate })
      await flushUi()
      container.querySelector('.meta-record-drawer')!.dispatchEvent(new KeyboardEvent('keydown', {
        key: '<', code: 'Comma', ctrlKey: true, shiftKey: true, bubbles: true, cancelable: true,
      }))
      container.querySelector('.meta-record-drawer')!.dispatchEvent(new KeyboardEvent('keydown', {
        key: '>', code: 'Period', ctrlKey: true, shiftKey: true, bubbles: true, cancelable: true,
      }))
      expect(onNavigate).not.toHaveBeenCalled()
    })

    it('chord without Shift is ignored (not treated as the prev/next chord)', async () => {
      const onNavigate = vi.fn()
      const { container } = mountInspector({ recordIds: ['rec_0', 'rec_1', 'rec_2'], onNavigate })
      await flushUi()
      container.querySelector('.meta-record-drawer')!.dispatchEvent(new KeyboardEvent('keydown', {
        key: ',', code: 'Comma', ctrlKey: true, shiftKey: false, bubbles: true, cancelable: true,
      }))
      expect(onNavigate).not.toHaveBeenCalled()
    })

    it('bare ArrowUp/ArrowDown outside the tablist/splitter emit nothing (not hijacked by the chord or tab logic)', async () => {
      const onNavigate = vi.fn()
      const { container } = mountInspector({ recordIds: ['rec_0', 'rec_1', 'rec_2'], onNavigate })
      await flushUi()
      const input = container.querySelector<HTMLInputElement>('.meta-record-drawer__title-input')!
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowUp', bubbles: true, cancelable: true }))
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true, cancelable: true }))
      expect(onNavigate).not.toHaveBeenCalled()
    })

    it('mod+z still bubbles untouched (never defaultPrevented by this root handler)', async () => {
      const { container } = mountInspector({ recordIds: ['rec_0', 'rec_1', 'rec_2'] })
      await flushUi()
      const event = new KeyboardEvent('keydown', { key: 'z', ctrlKey: true, bubbles: true, cancelable: true })
      container.querySelector('.meta-record-drawer')!.dispatchEvent(event)
      expect(event.defaultPrevented).toBe(false)
    })
  })

  describe('§3.3 tab-switch focus', () => {
    it('pointer activation (click) focuses the first focusable control in the new tabpanel', async () => {
      const { container } = mountInspector()
      await flushUi()
      const historyTab = Array.from(container.querySelectorAll<HTMLButtonElement>('[role="tab"]'))
        .find((b) => b.textContent === recordLabel('record.history', false))!
      historyTab.click()
      await flushUi()
      const panel = container.querySelector('[role="tabpanel"]')!
      expect(panel.getAttribute('aria-labelledby')).toBe(historyTab.id)
      // The active element is either a focusable control inside the panel, or the panel itself
      // (tabindex=0 fallback) — never the tab button that was clicked.
      expect(document.activeElement).not.toBe(historyTab)
      expect(panel === document.activeElement || panel.contains(document.activeElement)).toBe(true)
    })

    it('arrow activation keeps focus ON the tab (APG), not the panel', async () => {
      const { container } = mountInspector()
      await flushUi()
      const [detailsTab] = Array.from(container.querySelectorAll<HTMLButtonElement>('[role="tab"]'))
      detailsTab.focus()
      detailsTab.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true, cancelable: true }))
      await flushUi()
      const tabs = Array.from(container.querySelectorAll<HTMLButtonElement>('[role="tab"]'))
      const historyTab = tabs.find((t) => t.getAttribute('aria-selected') === 'true')!
      expect(document.activeElement).toBe(historyTab)
    })
  })

  describe('splitter DOM order (§1.2)', () => {
    it('the splitter is the LAST focusable element in DOM order (not the first)', async () => {
      const { container } = mountInspector()
      await flushUi()
      const root = container.querySelector('.meta-record-drawer')!
      const focusable = Array.from(root.querySelectorAll<HTMLElement>(
        'a[href], button:not([disabled]), input:not([disabled]), textarea:not([disabled]), [role="tab"], [role="separator"]',
      ))
      expect(focusable.length).toBeGreaterThan(1)
      expect(focusable[focusable.length - 1].getAttribute('role')).toBe('separator')
    })
  })

  describe('focus capture/restore (openerEl)', () => {
    it('a connected openerEl is refocused when the inspector unmounts', async () => {
      const opener = document.createElement('button')
      document.body.appendChild(opener)
      const { app } = mountInspector({ openerEl: opener })
      await flushUi()
      app.unmount()
      expect(document.activeElement).toBe(opener)
      opener.remove()
    })

    it('a detached openerEl does not throw and falls back to .meta-grid', async () => {
      const gridRoot = document.createElement('div')
      gridRoot.className = 'meta-grid'
      gridRoot.tabIndex = -1
      document.body.appendChild(gridRoot)
      const opener = document.createElement('button') // never appended -> isConnected === false
      const { app } = mountInspector({ openerEl: opener })
      await flushUi()
      expect(() => app.unmount()).not.toThrow()
      expect(document.activeElement).toBe(gridRoot)
      gridRoot.remove()
    })

    it('no openerEl at all falls back to .meta-grid', async () => {
      const gridRoot = document.createElement('div')
      gridRoot.className = 'meta-grid'
      gridRoot.tabIndex = -1
      document.body.appendChild(gridRoot)
      const { app } = mountInspector({ openerEl: null })
      await flushUi()
      app.unmount()
      expect(document.activeElement).toBe(gridRoot)
      gridRoot.remove()
    })
  })

  // P1 (2026-09-05, verified finding): the two tests directly above mount with `visible` already
  // `true` and unmount the whole app for "close" — that exercises only this component's
  // onMounted/onBeforeUnmount FALLBACK path (see MetaRecordInspector.vue's own file-header comment
  // on the two). In the REAL workbench this instance is created ONCE and `visible` toggles
  // false→true→false→true→… for every real open/close — this describe block reproduces exactly
  // that, through `mountToggleableInspector` above.
  describe('P1: focus capture/restore fires on EVERY open/close, not just the first (real-workbench shape)', () => {
    it('autofocuses the title and restores focus to the CURRENT opener on every open/close cycle, not only the first', async () => {
      const opener1 = document.createElement('button')
      opener1.textContent = 'opener-1'
      document.body.appendChild(opener1)
      const opener2 = document.createElement('button')
      opener2.textContent = 'opener-2'
      document.body.appendChild(opener2)

      const { container, setVisible, setOpener } = mountToggleableInspector()
      await flushUi()
      expect(container.querySelector('.meta-record-drawer')).toBeNull() // starts closed

      // --- open #1 ---
      setOpener(opener1)
      setVisible(true)
      await flushUi()
      const titleInputAfterOpen1 = container.querySelector<HTMLInputElement>('.meta-record-drawer__title-input')
      expect(titleInputAfterOpen1).toBeTruthy()
      expect(document.activeElement).toBe(titleInputAfterOpen1) // autofocus on open #1

      // --- close #1 ---
      setVisible(false)
      await flushUi()
      expect(container.querySelector('.meta-record-drawer')).toBeNull()
      expect(document.activeElement).toBe(opener1) // restore on close #1

      // --- open #2, with a DIFFERENT opener --- this is the case the finding names: under the
      // reverted (onMounted-only) implementation, onMounted already fired once, at the instance's
      // FIRST-EVER creation (with `visible` still false) — it never fires again, so this second
      // open would leave focus wherever it already was, not on the title.
      setOpener(opener2)
      setVisible(true)
      await flushUi()
      const titleInputAfterOpen2 = container.querySelector<HTMLInputElement>('.meta-record-drawer__title-input')
      expect(titleInputAfterOpen2).toBeTruthy()
      expect(document.activeElement).toBe(titleInputAfterOpen2) // autofocus on open #2 too

      // --- close #2 --- restores to opener2 (the CURRENT open's opener), not opener1 (stale).
      setVisible(false)
      await flushUi()
      expect(document.activeElement).toBe(opener2)

      opener1.remove()
      opener2.remove()
    })
  })

  // Round 4 (2026-09-05, refuter P2 — stale opener, reproduced in Chromium): the workbench now hands
  // this component `openerEl: null` for an open that has no opener element (a comment click-through,
  // a deep link) instead of whatever element opened an EARLIER, already-closed panel. This block pins
  // what the component does with that `null`, against the REAL component in the real-workbench shape
  // (one persistent instance, `visible` toggling): `captureOpenerAndFocusTitle` prefers
  // `props.openerEl` and otherwise captures `document.activeElement` at the open edge (unless that is
  // `document.body`); `restoreFocusToOpener` falls back to `.meta-grid` only when the captured target
  // is missing or disconnected. Mutations: replace `props.openerEl ?? (active && …)` with
  // `props.openerEl ?? null` → the first test reds at "restores C" (focus lands on `.meta-grid`);
  // delete the `props.openerEl ??` preference → the same test reds at its positive control (focus
  // lands on the decoy, not A).
  describe('openerEl === null falls back to the pre-open activeElement, not a stale opener (round 4)', () => {
    it('open #1 with opener A (focus elsewhere) → close restores A; open #2 with openerEl null while C is focused → close restores C, not A and not .meta-grid', async () => {
      const gridRoot = document.createElement('div')
      gridRoot.className = 'meta-grid'
      gridRoot.tabIndex = -1
      document.body.appendChild(gridRoot)
      const decoy = document.createElement('button')
      decoy.textContent = 'decoy-focused-at-open-1'
      document.body.appendChild(decoy)
      const openerA = document.createElement('button')
      openerA.textContent = 'row-1-expand-icon'
      document.body.appendChild(openerA)
      const commentBtnC = document.createElement('button')
      commentBtnC.textContent = 'row-2-comment-button'
      document.body.appendChild(commentBtnC)

      const { container, setVisible, setOpener } = mountToggleableInspector()
      await flushUi()
      expect(container.querySelector('.meta-record-drawer')).toBeNull() // starts closed

      // --- open #1 — expand-icon shape: WB hands A as the opener. Focus is deliberately on a DECOY, so
      // a restore that reaches A can only have come from the `props.openerEl` preference.
      decoy.focus()
      expect(document.activeElement).toBe(decoy)
      setOpener(openerA)
      setVisible(true)
      await flushUi()
      expect(document.activeElement).toBe(container.querySelector('.meta-record-drawer__title-input')) // autofocus
      setVisible(false)
      await flushUi()
      expect(document.activeElement).toBe(openerA) // positive control — the round-2 P1 restore-to-opener holds

      // --- open #2 — comment click-through shape: C is focused (a real click leaves it so) and WB
      // hands `null` (round 4), NOT the previous open's A.
      commentBtnC.focus()
      expect(document.activeElement).toBe(commentBtnC)
      setOpener(null)
      setVisible(true)
      await flushUi()
      expect(document.activeElement).toBe(container.querySelector('.meta-record-drawer__title-input')) // autofocus again
      setVisible(false)
      await flushUi()
      expect(document.activeElement).toBe(commentBtnC) // the element focused at the open edge — the documented fallback
      expect(document.activeElement).not.toBe(openerA) // not the stale expand icon
      expect(document.activeElement).not.toBe(gridRoot) // and not the last-resort grid root

      gridRoot.remove()
      decoy.remove()
      openerA.remove()
      commentBtnC.remove()
    })

    it('openerEl null with NOTHING focused (document.body) at the open edge falls back to the .meta-grid root on close', async () => {
      const gridRoot = document.createElement('div')
      gridRoot.className = 'meta-grid'
      gridRoot.tabIndex = -1
      document.body.appendChild(gridRoot)

      const { setVisible, setOpener } = mountToggleableInspector()
      await flushUi()
      ;(document.activeElement as HTMLElement | null)?.blur()
      expect(document.activeElement).toBe(document.body)
      setOpener(null)
      setVisible(true)
      await flushUi()
      setVisible(false)
      await flushUi()
      expect(document.activeElement).toBe(gridRoot)

      gridRoot.remove()
    })

    // Round 5 (2026-09-05, refuter P3 — `body` handed through AS the opener): the two tests above
    // cover `openerEl === null`; this one covers `openerEl === document.body`, which the workbench
    // used to forward verbatim whenever nothing was focused at the expand click (Safari and
    // Firefox/macOS mouse clicks, any programmatic `.click()`). The pre-fix capture
    // `props.openerEl ?? (active && active !== document.body ? active : null)` filtered body from the
    // FALLBACK operand only, so a body OPENER was kept, passed `restoreFocusToOpener`'s connected
    // check, and close called `body.focus()` — never reaching `.meta-grid`. Mutation: revert the
    // `isRestorableOpener(props.openerEl)` guard to a bare `props.openerEl ??` preference → phase (1)
    // reds (activeElement stays `body`, not `.meta-grid`) and phase (2) reds (body, not C); the
    // positive control (3) stays green, so the red is the guard's, not the harness's.
    it('openerEl === document.body is treated as NO opener: close falls back to the pre-open activeElement, then to .meta-grid — never body.focus(); positive control: a real opener A is still restored', async () => {
      const gridRoot = document.createElement('div')
      gridRoot.className = 'meta-grid'
      gridRoot.tabIndex = -1
      document.body.appendChild(gridRoot)
      const commentBtnC = document.createElement('button')
      commentBtnC.textContent = 'row-2-comment-button'
      document.body.appendChild(commentBtnC)
      const decoy = document.createElement('button')
      decoy.textContent = 'decoy-focused-at-open-3'
      document.body.appendChild(decoy)
      const openerA = document.createElement('button')
      openerA.textContent = 'row-1-expand-icon'
      document.body.appendChild(openerA)

      const { container, setVisible, setOpener } = mountToggleableInspector()
      await flushUi()
      expect(container.querySelector('.meta-record-drawer')).toBeNull() // starts closed

      // (1) body opener, NOTHING focused at the open edge → the P3 itself: must land on `.meta-grid`.
      ;(document.activeElement as HTMLElement | null)?.blur()
      expect(document.activeElement).toBe(document.body)
      setOpener(document.body)
      setVisible(true)
      await flushUi()
      expect(document.activeElement).toBe(container.querySelector('.meta-record-drawer__title-input')) // autofocus still happens
      setVisible(false)
      await flushUi()
      expect(document.activeElement).toBe(gridRoot) // the last resort IS reached…
      expect(document.activeElement).not.toBe(document.body) // …instead of a no-op body.focus()

      // (2) body opener, C focused at the open edge → the captured pre-open target wins, exactly as it
      // does for `openerEl === null` (body IS "no opener", not a lower-priority opener).
      commentBtnC.focus()
      expect(document.activeElement).toBe(commentBtnC)
      setOpener(document.body)
      setVisible(true)
      await flushUi()
      setVisible(false)
      await flushUi()
      expect(document.activeElement).toBe(commentBtnC)
      expect(document.activeElement).not.toBe(gridRoot)

      // (3) positive control: a real, connected opener A is still preferred over the focused decoy.
      decoy.focus()
      expect(document.activeElement).toBe(decoy)
      setOpener(openerA)
      setVisible(true)
      await flushUi()
      setVisible(false)
      await flushUi()
      expect(document.activeElement).toBe(openerA)

      gridRoot.remove()
      commentBtnC.remove()
      decoy.remove()
      openerA.remove()
    })
  })

  // F1 (2026-09-05, round 3): `resolvePrimaryField(fields)` is literally `fields[0]` — and THIS
  // component reads it over its `fields` PROP, which the workbench binds as `scopedAllFields` (SHEET
  // order, view-hidden fields still present; only per-subject field-permission-hidden fields removed).
  // The three WB label call sites (`bulkFillRecordName` / `captureSelectionLabels` / `batchRecordLabel`)
  // read the SAME helper over `grid.visibleFields` (VIEW order, view-hidden removed) — so the two
  // answers diverge whenever a view hides or reorders sheet-field 0. This pins what the inspector
  // actually does today (sheet-order field 0, even a hidden, non-text one), so the divergence is
  // documented behavior with a test attached (see recordDisplay.ts's F1 comment), not an assumption.
  describe('F1: title reads the sheet-order first field (fields[0]) — not the first view-visible text field', () => {
    it('with fields[0] a property-hidden number field, the title shows ITS formatted value, not the string field a hidden-filtered (view) order would pick', async () => {
      const HIDDEN_NUMBER = { id: 'fld_amount', name: 'Amount', type: 'number', property: { hidden: true } } as unknown as MetaField
      const fields: MetaField[] = [HIDDEN_NUMBER, TITLE_FIELD, NOTES_FIELD]
      const record = { id: 'rec_1', version: 1, data: { fld_amount: 42, fld_title: 'Alpha', fld_notes: '' } } as unknown as MetaRecord

      // The helper itself: position 0 — no type filter, no hidden filter.
      expect(resolvePrimaryField(fields)?.id).toBe('fld_amount')
      // What a view that hides field 0 hands the WB label call sites instead — the divergence F1 names.
      const viewVisible = fields.filter((f) => !(f as { property?: { hidden?: boolean } }).property?.hidden)
      expect(resolvePrimaryField(viewVisible)?.id).toBe('fld_title')

      const { container } = mountInspector({ fields, record })
      await flushUi()
      // `number` is not `string` → no editable title input; the read-only title text renders field 0's
      // value through the SAME formatter the component uses.
      expect(container.querySelector('.meta-record-drawer__title-input')).toBeNull()
      const title = container.querySelector('.meta-record-drawer__title-text')!
      expect(title).toBeTruthy()
      expect(title.textContent).toBe(formatRecordFieldValue(HIDDEN_NUMBER, 42, { isZh: false }))
      expect(title.textContent).toContain('42')
      expect(title.textContent).not.toBe('Alpha') // NOT the first view-visible string field
    })
  })

  describe('label sourcing sanity (i18n discipline)', () => {
    it('grid.openRecord resolves through metaCoreLabel, not a hardcoded literal in this file', () => {
      expect(metaCoreLabel('grid.openRecord', false)).toBeTruthy()
      expect(metaCoreLabel('grid.openRecord', true)).toBeTruthy()
      expect(metaCoreLabel('grid.openRecord', false)).not.toBe(metaCoreLabel('grid.openRecord', true))
    })
  })
})

// Input-method composition (Chinese, Japanese, Korean...): Escape cancels the composition and Enter
// commits it, so in the title neither reverts, commits, blurs nor closes anything
// (utils/ime-keys.ts: isComposing, keyCode 229 — Safari's key that ends a composition — or key 'Process').
describe('MetaRecordInspector title keys during an input-method composition', () => {
  const IME_INITS: KeyboardEventInit[] = [{ isComposing: true }, { keyCode: 229 }]

  it('an Escape during a composition keeps the typed draft, stays in edit and closes nothing; a plain Escape still reverts without closing', async () => {
    const onPatch = vi.fn()
    const onClose = vi.fn()
    const { container } = mountInspector({ onPatch, onClose })
    await flushUi()
    const input = container.querySelector<HTMLInputElement>('.meta-record-drawer__title-input')!
    input.focus()
    input.value = 'Typed but not committed'
    for (const init of IME_INITS) {
      const event = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true, ...init })
      input.dispatchEvent(event)
      await flushUi()
      expect(event.defaultPrevented).toBe(false)
      expect(input.value).toBe('Typed but not committed')
      expect(document.activeElement).toBe(input)
    }
    expect(onClose).not.toHaveBeenCalled()
    expect(onPatch).not.toHaveBeenCalled()
    const plain = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })
    input.dispatchEvent(plain)
    await flushUi()
    expect(plain.defaultPrevented).toBe(true)
    expect(input.value).toBe('Alpha')
    expect(onClose).not.toHaveBeenCalled()
  })

  it('an Enter during a composition keeps the title in edit (no blur, nothing committed); a plain Enter still blurs, and the change that follows is the one patch', async () => {
    const onPatch = vi.fn()
    const { container } = mountInspector({ onPatch })
    await flushUi()
    const input = container.querySelector<HTMLInputElement>('.meta-record-drawer__title-input')!
    input.focus()
    input.value = 'Beta'
    for (const init of IME_INITS) {
      const event = new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true, ...init })
      input.dispatchEvent(event)
      await flushUi()
      expect(event.defaultPrevented).toBe(false)
      expect(document.activeElement).toBe(input)
    }
    expect(onPatch).not.toHaveBeenCalled()
    const plain = new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })
    input.dispatchEvent(plain)
    await flushUi()
    expect(plain.defaultPrevented).toBe(true)
    expect(document.activeElement).not.toBe(input)
    // what a browser does on blur with a changed value (jsdom does not)
    input.dispatchEvent(new Event('change', { bubbles: true }))
    await flushUi()
    expect(onPatch).toHaveBeenCalledTimes(1)
    expect(onPatch).toHaveBeenCalledWith('fld_title', 'Beta')
  })
})

// The workbench's own undo (utils/workbench-undo.ts) with the REAL inspector and fields panel, wired the
// way MultitableWorkbench wires it: installed on the document; a drawer `patch` marks a commit of that
// field's controls (drawerCommitContainers) and settles it at once, as an accepted server patch does
// (or, with `reject`, never, and the record re-renders as a rejected patch's rollback does); a record
// switch resets every history (the workbench's selected-record watch).
describe('MetaRecordInspector and the workbench-owned undo', () => {
  const removers: Array<() => void> = []
  afterEach(() => { while (removers.length) removers.pop()!() })

  function mountWithUndo(record = ref<MetaRecord>(RECORD), options: { reject?: boolean } = {}) {
    const undo = createWorkbenchUndo()
    const gridUndo = vi.fn()
    const patches: string[] = []
    removers.push(installWorkbenchUndo(undo, { undo: gridUndo, redo: vi.fn() }))
    const stopWatch = watch(() => record.value.id, () => undo.reset())
    removers.push(stopWatch)
    const { container } = mountApp(() =>
      h(MetaRecordInspector, {
        visible: true, record: record.value, fields: FIELDS, canEdit: true, canComment: false, canDelete: false,
        recordIds: ['rec_1', 'rec_2'], sheetId: 'sheet_1', apiClient: fakeApiClient() as any,
        onPatch: (fieldId: string, value: unknown) => {
          patches.push(`${record.value.id}:${fieldId}=${String(value)}`)
          const settle = undo.beginCommit(drawerCommitContainers(fieldId, resolvePrimaryField(FIELDS)?.id))
          if (options.reject) record.value = { ...record.value, data: { ...record.value.data } } as MetaRecord
          else settle()
        },
      }),
    )
    const title = () => container.querySelector<HTMLInputElement>('.meta-record-drawer__title-input')!
    const typeInto = (el: HTMLInputElement | HTMLTextAreaElement, next: string) => {
      el.dispatchEvent(new InputEvent('beforeinput', { bubbles: true, cancelable: true, inputType: 'insertText' }))
      el.value = next
      el.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText' }))
    }
    const press = (el: HTMLElement, init: KeyboardEventInit) => {
      const event = new KeyboardEvent('keydown', { bubbles: true, cancelable: true, ...init })
      el.dispatchEvent(event)
      return event.defaultPrevented
    }
    return { container, record, gridUndo, patches, title, typeInto, press }
  }

  it('a value for the same record that lands while the title holds its own typing does not overwrite it: the typing stays undoable, and left with no net typing the title shows that value', async () => {
    const { record, gridUndo, title, typeInto, press } = mountWithUndo()
    await flushUi()
    const input = title()
    input.focus()
    typeInto(input, 'Alpha draft')
    // own typing: undone from the title's history, no grid call
    expect(press(input, { key: 'z', metaKey: true })).toBe(true)
    expect(input.value).toBe('Alpha')
    expect(gridUndo).not.toHaveBeenCalled()
    // redo it, then a value for this record lands (someone else's, or the title's own earlier commit)
    expect(press(input, { key: 'Z', metaKey: true, shiftKey: true })).toBe(true)
    expect(input.value).toBe('Alpha draft')
    record.value = { id: 'rec_1', version: 2, data: { fld_title: 'Server value', fld_notes: '' } } as MetaRecord
    await flushUi()
    expect(input.value).toBe('Alpha draft')
    expect(press(input, { key: 'z', metaKey: true })).toBe(true)
    expect(input.value).toBe('Alpha')
    expect(gridUndo).not.toHaveBeenCalled()
    input.blur()
    await flushUi()
    expect(input.value).toBe('Server value')
  })

  it('Escape after typing again on a committed title shows the committed title, not the record\'s (which can still lag behind the commit), and saves nothing more', async () => {
    const { patches, title, typeInto } = mountWithUndo()
    await flushUi()
    const input = title()
    input.focus()
    typeInto(input, 'Alpha X')
    input.dispatchEvent(new Event('change', { bubbles: true }))
    await flushUi()
    expect(patches).toEqual(['rec_1:fld_title=Alpha X'])
    typeInto(input, 'Alpha XY')
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))
    await flushUi()
    expect(input.value).toBe('Alpha X')
    input.blur()
    await flushUi()
    expect(patches).toEqual(['rec_1:fld_title=Alpha X'])
  })

  it('Escape after typing again on a committed title shows the committed title also after a redraw that brings the record\'s older title', async () => {
    const { record, patches, title, typeInto } = mountWithUndo()
    await flushUi()
    const input = title()
    input.focus()
    typeInto(input, 'Alpha X')
    input.dispatchEvent(new Event('change', { bubbles: true }))
    await flushUi()
    typeInto(input, 'Alpha XY')
    // another field's answer redraws the record; its title has not taken the commit yet
    record.value = { ...record.value, version: 2, data: { ...record.value.data, fld_title: 'Alpha', fld_notes: 'n' } } as MetaRecord
    await flushUi()
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))
    await flushUi()
    expect(input.value).toBe('Alpha X')
    input.blur()
    await flushUi()
    expect(patches.filter((p) => p.includes('fld_title'))).toEqual(['rec_1:fld_title=Alpha X'])
  })

  it('Escape shows a value that landed, and records it: a newer value that lands then is shown, not kept out as typing', async () => {
    const { record, title, typeInto } = mountWithUndo()
    await flushUi()
    const input = title()
    input.focus()
    typeInto(input, 'Alpha draft')
    record.value = { id: 'rec_1', version: 2, data: { fld_title: 'Server value', fld_notes: '' } } as MetaRecord
    await flushUi()
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))
    await flushUi()
    expect(input.value).toBe('Server value')
    record.value = { id: 'rec_1', version: 3, data: { fld_title: 'Newer', fld_notes: '' } } as MetaRecord
    await flushUi()
    expect(input.value).toBe('Newer')
  })

  it('Escape after a value landed while the title held typing shows that value', async () => {
    const { record, title, typeInto } = mountWithUndo()
    await flushUi()
    const input = title()
    input.focus()
    typeInto(input, 'Alpha draft')
    record.value = { id: 'rec_1', version: 2, data: { fld_title: 'Server value', fld_notes: '' } } as MetaRecord
    await flushUi()
    expect(input.value).toBe('Alpha draft')
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))
    await flushUi()
    expect(input.value).toBe('Server value')
  })

  it('a move to another record while the title holds typing writes that record\'s title and drops the typing history: the next Cmd+Z does nothing', async () => {
    const { record, gridUndo, title, typeInto, press } = mountWithUndo()
    await flushUi()
    const input = title()
    input.focus()
    typeInto(input, 'Alpha draft')
    record.value = { id: 'rec_2', version: 1, data: { fld_title: 'Beta', fld_notes: '' } } as MetaRecord
    await flushUi()
    expect(input.value).toBe('Beta')
    expect(document.activeElement).toBe(input)
    expect(press(input, { key: 'z', metaKey: true })).toBe(true)
    expect(gridUndo).not.toHaveBeenCalled()
    expect(input.value).toBe('Beta')
  })

  it('a title commit (Enter, then the change the blur fires) ends the title\'s history: the next Cmd+Z does nothing, with no second patch', async () => {
    const { gridUndo, patches, title, typeInto, press } = mountWithUndo()
    await flushUi()
    const input = title()
    input.focus()
    typeInto(input, 'Alpha draft')
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }))
    input.dispatchEvent(new Event('change', { bubbles: true }))
    await flushUi()
    expect(patches).toEqual(['rec_1:fld_title=Alpha draft'])
    input.focus()
    expect(press(input, { key: 'z', metaKey: true })).toBe(true)
    expect(gridUndo).not.toHaveBeenCalled()
    // not restored to the pre-commit 'Alpha' (which the next blur would save back): still the commit
    expect(input.value).toBe('Alpha draft')
    expect(patches).toEqual(['rec_1:fld_title=Alpha draft'])
  })

  it('a rejected title commit snaps the title back to the saved value (the rollback re-render): the next Cmd+Z does nothing', async () => {
    const { gridUndo, patches, title, typeInto, press } = mountWithUndo(ref<MetaRecord>(RECORD), { reject: true })
    await flushUi()
    const input = title()
    input.focus()
    typeInto(input, 'Alpha draft')
    input.dispatchEvent(new Event('change', { bubbles: true }))
    await flushUi()
    expect(patches).toEqual(['rec_1:fld_title=Alpha draft'])
    expect(input.value).toBe('Alpha')
    input.focus()
    expect(press(input, { key: 'z', metaKey: true })).toBe(true)
    expect(gridUndo).not.toHaveBeenCalled()
    expect(input.value).toBe('Alpha')
  })

  it('the drawer moving to another record with equal content (an empty Notes in both) never brings record A\'s typing into record B', async () => {
    const record = ref<MetaRecord>(RECORD)
    const { container, gridUndo, patches, typeInto, press } = mountWithUndo(record)
    await flushUi()
    const notes = () => container.querySelector<HTMLTextAreaElement>('.meta-record-drawer__field[data-field-id="fld_notes"] textarea')!
    const a = notes()
    a.focus()
    typeInto(a, 'text meant for A')
    a.dispatchEvent(new InputEvent('beforeinput', { bubbles: true, cancelable: true, inputType: 'deleteContentBackward' }))
    a.value = ''
    a.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'deleteContentBackward' }))
    record.value = { id: 'rec_2', version: 1, data: { fld_title: 'Beta', fld_notes: '' } } as MetaRecord
    await flushUi()
    const b = notes()
    expect(b).toBe(a) // the same, reused element
    b.focus()
    expect(press(b, { key: 'z', metaKey: true })).toBe(true)
    expect(b.value).toBe('')
    expect(press(b, { key: 'Z', metaKey: true, shiftKey: true })).toBe(true)
    expect(b.value).toBe('')
    b.dispatchEvent(new Event('change', { bubbles: true }))
    await flushUi()
    expect(patches.some((entry) => entry.includes('text meant for A'))).toBe(false)
    expect(gridUndo).not.toHaveBeenCalled()
  })

  it('drawerCommitContainers finds the REAL fields panel row (and the title for the primary field), so a field commit ends that control\'s history', async () => {
    const { container, gridUndo, title, typeInto, press } = mountWithUndo()
    await flushUi()
    const [notesRow] = drawerCommitContainers('fld_notes', 'fld_title')
    expect(notesRow).toBeTruthy()
    const notes = notesRow.querySelector<HTMLTextAreaElement>('textarea')!
    expect(notes).toBeTruthy()
    expect(container.contains(notes)).toBe(true)
    expect(drawerCommitContainers('fld_title', 'fld_title')).toContain(title())
    notes.focus()
    typeInto(notes, 'a note')
    notes.dispatchEvent(new Event('change', { bubbles: true }))
    await flushUi()
    notes.focus()
    expect(press(notes, { key: 'z', metaKey: true })).toBe(true)
    expect(gridUndo).not.toHaveBeenCalled()
    expect(notes.value).toBe('a note')
  })

  it('isWorkbenchGridSurface on the REAL drawer: after a press on the title or a field, Cmd+Z on the page is the grid\'s; after one on a tab, the comment box or Send, nothing', async () => {
    const undo = createWorkbenchUndo({ isGridSurface: isWorkbenchGridSurface })
    const gridUndo = vi.fn()
    removers.push(installWorkbenchUndo(undo, { undo: gridUndo, redo: vi.fn() }))
    const { container } = mountApp(() =>
      h(MetaRecordInspector, {
        visible: true, record: RECORD, fields: FIELDS, canEdit: true, canComment: true, canDelete: false,
        recordIds: ['rec_1', 'rec_2'], sheetId: 'sheet_1', apiClient: fakeApiClient() as any, commentDraft: 'a comment',
      }),
    )
    await flushUi()
    const pressThenChord = (el: Element | null) => {
      expect(el).toBeTruthy()
      el!.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true }))
      gridUndo.mockClear()
      document.body.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, cancelable: true, key: 'z', metaKey: true }))
      return gridUndo.mock.calls.length
    }
    const title = () => container.querySelector('.meta-record-drawer__title-input')
    expect(pressThenChord(title())).toBe(1)
    expect(pressThenChord(container.querySelector('.meta-record-drawer__tab'))).toBe(0)
    expect(pressThenChord(container.querySelector('.meta-record-drawer__field[data-field-id="fld_notes"] textarea, .meta-record-drawer__field[data-field-id="fld_notes"] input'))).toBe(1)
    container.querySelector<HTMLButtonElement>('.meta-record-drawer__tab[id$="-tab-comments"]')!.click()
    await flushUi()
    expect(pressThenChord(container.querySelector('.meta-comment-composer textarea'))).toBe(0)
    expect(pressThenChord(title())).toBe(1)
    expect(pressThenChord(container.querySelector('.meta-comment-composer__submit'))).toBe(0)
  })

  it('isWorkbenchGridSurface on the REAL drawer\'s attachments: a press on a file input (the fields panel\'s or the attachments tab\'s; disabled for the whole upload) never leaves Cmd+Z on the page to the grid', async () => {
    const undo = createWorkbenchUndo({ isGridSurface: isWorkbenchGridSurface })
    const gridUndo = vi.fn()
    removers.push(installWorkbenchUndo(undo, { undo: gridUndo, redo: vi.fn() }))
    const fields: MetaField[] = [...FIELDS, { id: 'fld_files', name: 'Files', type: 'attachment' } as MetaField]
    const record = { ...RECORD, data: { ...RECORD.data, fld_files: [] } } as MetaRecord
    const { container } = mountApp(() =>
      h(MetaRecordInspector, {
        visible: true, record, fields, canEdit: true, canComment: false, canDelete: false,
        recordIds: ['rec_1'], sheetId: 'sheet_1', apiClient: fakeApiClient() as any,
        uploadFn: vi.fn(() => new Promise(() => {})),
      }),
    )
    await flushUi()
    const pressThenChord = (el: Element | null) => {
      expect(el).toBeTruthy()
      el!.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true }))
      gridUndo.mockClear()
      document.body.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, cancelable: true, key: 'z', metaKey: true }))
      return gridUndo.mock.calls.length
    }
    const title = () => container.querySelector('.meta-record-drawer__title-input')
    expect(pressThenChord(title())).toBe(1)
    expect(pressThenChord(container.querySelector('.meta-record-drawer__field[data-field-id="fld_files"] input[type="file"]'))).toBe(0)
    container.querySelector<HTMLButtonElement>('.meta-record-drawer__tab[id$="-tab-attachments"]')!.click()
    await flushUi()
    expect(pressThenChord(title())).toBe(1)
    expect(pressThenChord(container.querySelector('.meta-record-attachments-panel input[type="file"]'))).toBe(0)
    expect(pressThenChord(container.querySelector('.meta-record-attachments-panel'))).toBe(0)
  })
})
