import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createApp, defineComponent, h, ref, type App } from 'vue'
import { mountMetaCellEditor } from './helpers/mount-meta-cell-editor'
import { metaCoreLabel } from '../src/multitable/utils/meta-core-labels'

const useYjsCellBindingMock = vi.fn(() => ({
  active: ref(false),
  text: ref(''),
  setText: vi.fn(),
  collaborators: ref([]),
  release: vi.fn(),
}))

vi.mock('../src/multitable/composables/useYjsCellBinding', () => ({
  useYjsCellBinding: (...args: unknown[]) => useYjsCellBindingMock(...args),
  // useYjsScalarCell (now constructed for number cells) imports this from here;
  // the mock must re-export it or the real scalar binding crashes on setup.
  isYjsCollabEnabled: () => false,
}))

async function loadEditor() {
  return (await import('../src/multitable/components/cells/MetaCellEditor.vue')).default
}

describe('MetaCellEditor Yjs binding eligibility', () => {
  let app: App<Element> | null = null
  let container: HTMLDivElement | null = null

  beforeEach(() => {
    useYjsCellBindingMock.mockClear()
    container = document.createElement('div')
    document.body.appendChild(container)
  })

  afterEach(() => {
    if (app) app.unmount()
    if (container) container.remove()
    app = null
    container = null
  })

  it('does not construct a Yjs binding for non-string editors', async () => {
    const MetaCellEditor = await loadEditor()

    app = createApp(defineComponent({
      render() {
        return h(MetaCellEditor, {
          field: { id: 'fld_qty', name: 'Quantity', type: 'number' },
          modelValue: 12,
          recordId: 'rec_1',
          'onUpdate:modelValue': vi.fn(),
          onConfirm: vi.fn(),
          onCancel: vi.fn(),
          onOpenLinkPicker: vi.fn(),
        })
      },
    }))

    app.mount(container!)

    expect(useYjsCellBindingMock).not.toHaveBeenCalled()
  })

  it('constructs a Yjs binding for normal string editors with a record id', async () => {
    const MetaCellEditor = await loadEditor()

    app = createApp(defineComponent({
      render() {
        return h(MetaCellEditor, {
          field: { id: 'fld_title', name: 'Title', type: 'string' },
          modelValue: 'hello',
          recordId: 'rec_1',
          'onUpdate:modelValue': vi.fn(),
          onConfirm: vi.fn(),
          onCancel: vi.fn(),
          onOpenLinkPicker: vi.fn(),
        })
      },
    }))

    app.mount(container!)

    expect(useYjsCellBindingMock).toHaveBeenCalledTimes(1)
  })

  // round 3: a SINGLE shared mount helper (props-override style, matching the round-2 grid spec's
  // `mountGrid`) for the P3-2 / NIT / round-4 tests below — one `h(MetaCellEditor, ...)` render
  // call, reused. NIT (round 4): this used to wrap that render inline in this file, in its own
  // local `defineComponent({ ... })` (or, briefly while investigating, a plain
  // `createApp({ render: ... })`) — EITHER shape is itself picked up by `vue/one-component-per-file`
  // as "a component" once a file already has more than one, and this file already carries the two
  // pre-existing `defineComponent` literals below (each already flagged; that 2-warning baseline is
  // the one this change must leave untouched). Moving the render call OUT to
  // `./helpers/mount-meta-cell-editor.ts` — a file that holds exactly one such call — is what
  // actually adds zero new warnings: the rule only fires on a file with MORE than one.
  async function mountEditor(propsOverride: Record<string, unknown>): Promise<HTMLElement> {
    const MetaCellEditor = await loadEditor()
    app = mountMetaCellEditor(container!, MetaCellEditor, {
      field: { id: 'fld_title', name: 'Title', type: 'string' },
      modelValue: 'hello',
      recordId: 'rec_1',
      'onUpdate:modelValue': vi.fn(),
      onConfirm: vi.fn(),
      onCancel: vi.fn(),
      onOpenLinkPicker: vi.fn(),
      ...propsOverride,
    })
    return container!
  }

  it.each(['bad\0', 'literal\\0'])('keeps rejected text out of the REST draft, case %#', async (text) => {
    const onYjsCommit = vi.fn()
    const onUpdate = vi.fn()
    const setText = vi.fn()
    useYjsCellBindingMock.mockReturnValueOnce({ active: ref(true), text: ref(''), setText, collaborators: ref([]), release: vi.fn() })
    const root = await mountEditor({ onYjsCommit, 'onUpdate:modelValue': onUpdate })
    const [options] = useYjsCellBindingMock.mock.calls[0] as unknown as [{ hasInvalidInput: () => boolean }]
    let invalid: boolean | undefined
    setText.mockImplementation(() => { invalid = options.hasInvalidInput?.() })
    const input = root.querySelector('input')!
    input.value = text
    input.dispatchEvent(new Event('input'))
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter' }))
    expect(invalid).toBe(text.includes('\0'))
    expect(setText).toHaveBeenCalledTimes(1)
    expect(onUpdate.mock.calls).toEqual(invalid ? [] : [[text]])
    expect(onYjsCommit).toHaveBeenCalledTimes(1)
  })

  it('cancels the rejected edit before it can fall back to a REST commit', async () => {
    const onCancel = vi.fn()
    const onConfirm = vi.fn()
    await mountEditor({ onCancel, onConfirm })
    const options = useYjsCellBindingMock.mock.calls[0] as unknown as [{ onInvalidChange: () => void }]
    options[0].onInvalidChange()
    expect(onCancel).toHaveBeenCalledTimes(1)
    expect(onConfirm).not.toHaveBeenCalled()
  })

  it('the text input does not let the record be edited once the binding says it is locked for this user, and does otherwise', async () => {
    const binding = (readOnly: boolean) => ({ active: ref(false), text: ref(''), setText: vi.fn(), collaborators: ref([]), release: vi.fn(), readOnly: ref(readOnly) })
    useYjsCellBindingMock.mockReturnValueOnce(binding(true))
    const locked = await mountEditor({})
    expect((locked.querySelector('input.meta-cell-editor__input') as HTMLInputElement).readOnly).toBe(true)
    // Why it does not take text is said at the cell itself, with the text for a locked record.
    const notice = locked.querySelector('[data-testid="cell-editor-record-locked"]')
    expect(notice?.getAttribute('role')).toBe('status')
    expect(notice?.textContent?.trim()).toBe(metaCoreLabel('yjs.recordLocked', false))
    app?.unmount()
    app = null
    useYjsCellBindingMock.mockReturnValueOnce(binding(false))
    const open = await mountEditor({})
    expect((open.querySelector('input.meta-cell-editor__input') as HTMLInputElement).readOnly).toBe(false)
    expect(open.querySelector('[data-testid="cell-editor-record-locked"]')).toBeNull()
  })

  // P3-2 (grid-commit-reliability, round 3): onAiRunTab (Tab pressed FROM the
  // in-editor AI-run button) omits the `yjs-commit` emit that onTextTab and
  // onTextBlur both emit when the Yjs text binding is live for this exact
  // cell — the host (MetaGridTable) reads that emit to skip the redundant
  // REST patch once Yjs already carried the edit. Without it, tabbing OUT
  // via the button specifically (as opposed to tabbing out of the `<input>`
  // itself) would leave the host thinking REST still owns the commit.
  it('P3-2: Tab FROM the AI-run button emits yjs-commit when the text binding is active, BEFORE tab-commit', async () => {
    // P3-2 (round 4): the ORDER matters, not just that both fire — the host (MetaGridTable) reads
    // `yjs-commit` to skip a redundant REST patch, and only does so if it arrives before it acts on
    // `tab-commit`'s own confirm/close. A same-tick swap (tab-commit emitted first) would pass every
    // assertion the round-3 test above already had (both call counts stay 1) while being the wrong
    // behaviour — recording emission order in a shared array is what actually pins it. MUTATION:
    // swapping the two emit statements in onAiRunTab reds the `order` assertion below (call counts
    // alone stay green).
    const order: string[] = []
    const onYjsCommit = vi.fn(() => order.push('yjs-commit'))
    const onTabCommit = vi.fn(() => order.push('tab-commit'))
    const root = await mountEditor({
      field: {
        id: 'fld_title',
        name: 'Title',
        type: 'string',
        property: { aiShortcut: { kind: 'summarize', sourceFieldIds: ['fld_title'] } },
      },
      aiRunState: { pending: false, busy: false },
      hostCommitPolicy: 'grid',
      onAiRun: vi.fn(),
      onYjsCommit,
      onTabCommit,
    })

    const binding = useYjsCellBindingMock.mock.results[0]!.value as { active: { value: boolean } }
    binding.active.value = true // connection completes — the text path is now live

    const button = root.querySelector('[data-test="cell-ai-run"]') as HTMLButtonElement
    expect(button).toBeTruthy() // sanity: the button IS rendered in this session

    const evt = new KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true })
    button.dispatchEvent(evt)

    expect(evt.defaultPrevented).toBe(true)
    expect(onYjsCommit).toHaveBeenCalledTimes(1)
    expect(onTabCommit).toHaveBeenCalledTimes(1)
    expect(order).toEqual(['yjs-commit', 'tab-commit'])
  })

  // Negative control for the test above: the SAME Tab-from-button path when
  // the binding never activates must NOT emit yjs-commit — proves the emit
  // above is conditioned on `yjsActive`, not unconditional.
  it('does not subscribe when opening a text cell owned by another organization', async () => {
    const onCancel = vi.fn()
    await mountEditor({ captureRealtimeOwner: () => () => false, onCancel })
    expect(onCancel).toHaveBeenCalledTimes(1)
    expect(useYjsCellBindingMock).not.toHaveBeenCalled()
  })

  it('stops an open text editor before writing under a changed owner', async () => {
    let current = true
    const onCancel = vi.fn()
    const onUpdate = vi.fn()
    const onConfirm = vi.fn()
    const root = await mountEditor({
      captureRealtimeOwner: () => () => current,
      onCancel, onConfirm, 'onUpdate:modelValue': onUpdate,
    })
    const binding = useYjsCellBindingMock.mock.results[0]!.value
    binding.active.value = true
    const input = root.querySelector('input')!
    input.value = 'valid'
    input.dispatchEvent(new Event('input'))
    current = false
    input.value = 'rejected'
    input.dispatchEvent(new Event('input'))
    current = true
    input.dispatchEvent(new Event('input'))
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
    expect(onConfirm).not.toHaveBeenCalled()
    expect(onCancel).toHaveBeenCalledTimes(1)
    expect(binding.setText.mock.calls).toEqual([['valid']])
    expect(onUpdate.mock.calls).toEqual([['valid']])
  })

  it('P3-2 negative control: Tab FROM the AI-run button does not emit yjs-commit when the binding is inactive', async () => {
    const onYjsCommit = vi.fn()
    const onTabCommit = vi.fn()
    const root = await mountEditor({
      field: {
        id: 'fld_title',
        name: 'Title',
        type: 'string',
        property: { aiShortcut: { kind: 'summarize', sourceFieldIds: ['fld_title'] } },
      },
      aiRunState: { pending: false, busy: false },
      hostCommitPolicy: 'grid',
      onAiRun: vi.fn(),
      onYjsCommit,
      onTabCommit,
    })

    const button = root.querySelector('[data-test="cell-ai-run"]') as HTMLButtonElement
    const evt = new KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true })
    button.dispatchEvent(evt)

    expect(onYjsCommit).not.toHaveBeenCalled()
    expect(onTabCommit).toHaveBeenCalledTimes(1)
  })

  // NIT (grid-commit-reliability round 3, number-prefix loss — regression guard, event-level):
  // when NO valid numeric draft was EVER reached this edit session (a lone '-' as the very FIRST
  // keystroke), blur must still discard (emit `cancel`), not commit (emit `blur-commit`) — the
  // byte-identical round-2 P3-C behaviour. Deliberately asserted HERE, at the MetaCellEditor level,
  // rather than through the full MetaGridTable integration: when nothing was ever resolved,
  // `editCell`'s staged value in the grid stays at the ORIGINAL row value the whole session, so
  // `confirmEdit`'s own "only if changed" no-patch guard would ALSO produce zero `patch-cell` calls
  // even under a wrongly-permissive mutation (e.g. one that mistakenly starts the round-3
  // `numberHasValidDraft` flag `true`) — a `patchSpy`-only assertion through the grid cannot
  // discriminate that mutation. Checking WHICH event fired (`cancel` vs `blur-commit`) can.
  it('NIT regression guard: a lone "-" as the FIRST keystroke still emits cancel on blur, not blur-commit', async () => {
    const onCancel = vi.fn()
    const onBlurCommit = vi.fn()
    const root = await mountEditor({
      field: { id: 'fld_score', name: 'Score', type: 'number' },
      modelValue: 10,
      recordId: null,
      hostCommitPolicy: 'grid',
      onCancel,
      onBlurCommit,
    })

    const input = root.querySelector('.meta-cell-editor__input') as HTMLInputElement
    input.value = '-'
    input.dispatchEvent(new InputEvent('input', { bubbles: true, data: '-', inputType: 'insertText' }))
    const outside = document.createElement('button')
    document.body.appendChild(outside)
    input.dispatchEvent(new FocusEvent('blur', { relatedTarget: outside, bubbles: true }))

    expect(onCancel).toHaveBeenCalledTimes(1)
    expect(onBlurCommit).not.toHaveBeenCalled()
    outside.remove()
  })

  // ── round 4, P3-4: four load-bearing hostCommitPolicy guards that already existed (each is
  //             already the FIRST statement in its handler) but had zero discriminating coverage.
  //             Each test below documents the mutation it catches. ────────────────────────────
  describe('round 4 (P3-4): hostCommitPolicy guards with a mutation-tested probe', () => {
    it('guard 1: hostCommitPolicy \'none\' on a number editor blurred mid-invalid-draft has ZERO side effects from the blur itself (no cancel, no blur-commit, no yjs-commit)', async () => {
      // The strongest assertion available for the 'none'-policy early return at the TOP of
      // onScalarBlur (before shouldIgnoreBlur, before the numberInvalidRawDraft branch), spying
      // the FULL emit surface directly on MetaCellEditor rather than relying on one particular
      // listener a given host happens to wire.
      //
      // Round-4 interaction worth recording: BEFORE this file's own P2 fix (onNumberInput gating
      // `numberInvalidRawDraft` on `hostCommitPolicy === 'grid'`), multitable-bulk-edit-dialog.
      // spec.ts's existing "does not dismiss the dialog..." test caught this exact guard's removal
      // too (via `cancel` → `onCancel`, since the flag used to get set regardless of policy). AFTER
      // the P2 fix, that flag can no longer become true at all under 'none' — so on THAT dialog,
      // deleting onScalarBlur's own guard now emits an unlistened `blur-commit` instead (dialog
      // doesn't wire `@blur-commit`), invisible to that test. This spy — mounting MetaCellEditor
      // directly and listening for `blur-commit` itself, not just `cancel` — is what actually stays
      // discriminating for "the guard is missing entirely" post-P2 (see multitable-bulk-edit-dialog.
      // spec.ts's own updated comment on that test for the same note from the other side).
      //
      // What THIS probe still cannot discriminate: hoisting just the
      // `numberInvalidRawDraft.value = false` reset line above the guard while leaving the guard's
      // own `return` in place. Under 'none' policy every OTHER handler in this component
      // (onScalarTab, onNumberInput's own 'none' branch) ALSO early-returns on
      // `hostCommitPolicy !== 'grid'` first, so no LATER event in this component can ever observe
      // that the flag was reset early — that specific reordering has no consequence reachable
      // through MetaCellEditor's public surface. Recorded honestly here rather than faked with a
      // probe engineered to look discriminating for it; the guard's PRESENCE (which this DOES
      // catch) is the load-bearing part.
      const onCancel = vi.fn()
      const onBlurCommit = vi.fn()
      const onYjsCommit = vi.fn()
      const onUpdateModelValue = vi.fn()
      const root = await mountEditor({
        field: { id: 'fld_score', name: 'Score', type: 'number' },
        modelValue: 10,
        recordId: null,
        hostCommitPolicy: undefined, // 'none' — MetaBulkEditDialog never sets this prop
        onCancel,
        onBlurCommit,
        onYjsCommit,
        'onUpdate:modelValue': onUpdateModelValue,
      })

      const input = root.querySelector('.meta-cell-editor__input') as HTMLInputElement
      input.value = '-' // sanitizes to '' on the getter — an in-progress, not-yet-resolved draft
      input.dispatchEvent(new InputEvent('input', { bubbles: true, data: '-', inputType: 'insertText' }))
      // The keystroke's own onNumberInput legitimately emits update:modelValue(null) under 'none'
      // (P2, round 4 — see multitable-bulk-edit-dialog.spec.ts for that byte-identical-to-main
      // assertion); clear it so what follows is purely about the BLUR's own side effects.
      onUpdateModelValue.mockClear()

      const outside = document.createElement('button')
      document.body.appendChild(outside)
      input.dispatchEvent(new FocusEvent('blur', { relatedTarget: outside, bubbles: true }))

      expect(onCancel).not.toHaveBeenCalled()
      expect(onBlurCommit).not.toHaveBeenCalled()
      expect(onYjsCommit).not.toHaveBeenCalled()
      expect(onUpdateModelValue).not.toHaveBeenCalled()
      outside.remove()
    })

    it('guard 3: hostCommitPolicy \'none\' on a real date editor does not intercept Tab (onScalarTab)', async () => {
      // MUTATION: removing `if (props.hostCommitPolicy !== 'grid') return` from the top of
      // onScalarTab reds this (defaultPrevented flips true — Tab preventDefault'd with nothing
      // consuming the `tab-commit` emit, trapping keyboard focus).
      const root = await mountEditor({
        field: { id: 'fld_due', name: 'Due', type: 'date' },
        modelValue: '2024-01-01',
        recordId: null,
        hostCommitPolicy: undefined,
      })

      const input = root.querySelector('.meta-cell-editor__input') as HTMLInputElement
      expect(input.type).toBe('date') // sanity: the real-date branch (onScalarTab), not date-like string
      const evt = new KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true })
      input.dispatchEvent(evt)

      expect(evt.defaultPrevented).toBe(false)
    })

    it('guard 4: hostCommitPolicy \'none\' on a date-like string editor does not intercept Tab (onPlainTab)', async () => {
      // MUTATION: removing `if (props.hostCommitPolicy !== 'grid') return` from the top of
      // onPlainTab reds this the same way as guard 3 above.
      const root = await mountEditor({
        field: { id: 'fld_due_date', name: 'Due Date', type: 'string' }, // name matches the
        // date-field-name convention (isDateLikeStringField) — renders the date-like <input
        // type="date"> branch (onPlainTab), not the plain text branch (onTextTab).
        modelValue: '2024-01-01',
        recordId: null,
        hostCommitPolicy: undefined,
      })

      const input = root.querySelector('.meta-cell-editor__input') as HTMLInputElement
      expect(input.type).toBe('date') // sanity: the date-like string branch (onPlainTab)
      const evt = new KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true })
      input.dispatchEvent(evt)

      expect(evt.defaultPrevented).toBe(false)
    })
  })

  // ── round 5, P3-3: onAiRunBlur's three guards (shouldIgnoreBlur, the yjs-commit-before-
  //             blur-commit emit, hostCommitPolicy) had zero discriminating coverage — each test
  //             below reds under removing exactly the one guard it names. ────────────────────────
  describe('round 5 (P3-3): onAiRunBlur guard coverage', () => {
    const AI_STRING_FIELD = {
      id: 'fld_title',
      name: 'Title',
      type: 'string' as const,
      property: { aiShortcut: { kind: 'summarize', sourceFieldIds: ['fld_title'] } },
    }

    it('guard A (shouldIgnoreBlur): blur FROM the AI-run button back INTO the editor input is an in-editor focus move, not a commit', async () => {
      // MUTATION: removing `if (shouldIgnoreBlur(e)) return` from onAiRunBlur reds this —
      // onBlurCommit would fire even though focus never left the editor.
      const onBlurCommit = vi.fn()
      const onYjsCommit = vi.fn()
      const root = await mountEditor({
        field: AI_STRING_FIELD,
        aiRunState: { pending: false, busy: false },
        hostCommitPolicy: 'grid',
        onAiRun: vi.fn(),
        onBlurCommit,
        onYjsCommit,
      })

      const input = root.querySelector('.meta-cell-editor__input') as HTMLInputElement
      const button = root.querySelector('[data-test="cell-ai-run"]') as HTMLButtonElement
      expect(button).toBeTruthy() // sanity: the button IS rendered in this session

      // Shift+Tab from the button natively returns focus to the input — simulated directly as the
      // blur event the browser would fire, `relatedTarget` pointing back INTO the editor.
      button.dispatchEvent(new FocusEvent('blur', { relatedTarget: input, bubbles: true }))

      expect(onBlurCommit).not.toHaveBeenCalled()
      expect(onYjsCommit).not.toHaveBeenCalled()
    })

    it('guard B (yjs-commit-before-blur-commit order): a genuine click-away emits yjs-commit BEFORE blur-commit when the text binding is active', async () => {
      // MUTATION: swapping the two emit statements in onAiRunBlur (or dropping the `yjsActive.value`
      // check so yjs-commit fires even when inactive) reds the `order` assertion below; deleting the
      // `if (yjsActive.value) emit('yjs-commit')` line entirely reds the count assertion too.
      const order: string[] = []
      const onYjsCommit = vi.fn(() => order.push('yjs-commit'))
      const onBlurCommit = vi.fn(() => order.push('blur-commit'))
      const root = await mountEditor({
        field: AI_STRING_FIELD,
        aiRunState: { pending: false, busy: false },
        hostCommitPolicy: 'grid',
        onAiRun: vi.fn(),
        onYjsCommit,
        onBlurCommit,
      })

      const binding = useYjsCellBindingMock.mock.results[0]!.value as { active: { value: boolean } }
      binding.active.value = true // connection completes — the text path is now live

      const button = root.querySelector('[data-test="cell-ai-run"]') as HTMLButtonElement
      const outside = document.createElement('button')
      document.body.appendChild(outside)
      button.dispatchEvent(new FocusEvent('blur', { relatedTarget: outside, bubbles: true }))

      expect(onYjsCommit).toHaveBeenCalledTimes(1)
      expect(onBlurCommit).toHaveBeenCalledTimes(1)
      expect(order).toEqual(['yjs-commit', 'blur-commit'])
      outside.remove()
    })

    it('guard B negative control: the identical click-away when the binding is inactive does not emit yjs-commit', async () => {
      const onYjsCommit = vi.fn()
      const onBlurCommit = vi.fn()
      const root = await mountEditor({
        field: AI_STRING_FIELD,
        aiRunState: { pending: false, busy: false },
        hostCommitPolicy: 'grid',
        onAiRun: vi.fn(),
        onYjsCommit,
        onBlurCommit,
      })

      const button = root.querySelector('[data-test="cell-ai-run"]') as HTMLButtonElement
      const outside = document.createElement('button')
      document.body.appendChild(outside)
      button.dispatchEvent(new FocusEvent('blur', { relatedTarget: outside, bubbles: true }))

      expect(onYjsCommit).not.toHaveBeenCalled()
      expect(onBlurCommit).toHaveBeenCalledTimes(1)
      outside.remove()
    })

    it('guard C (hostCommitPolicy): policy \'none\' on the AI-run button\'s own blur is a true no-op — no blur-commit, no yjs-commit', async () => {
      // MUTATION: removing `if (props.hostCommitPolicy !== 'grid') return` from the TOP of
      // onAiRunBlur reds this — MetaBulkEditDialog (which never sets hostCommitPolicy) would see a
      // stray blur-commit from this button that it never asked for and has no listener prepared for.
      const onBlurCommit = vi.fn()
      const onYjsCommit = vi.fn()
      const root = await mountEditor({
        field: AI_STRING_FIELD,
        aiRunState: { pending: false, busy: false },
        hostCommitPolicy: undefined, // 'none'
        onAiRun: vi.fn(),
        onBlurCommit,
        onYjsCommit,
      })

      const button = root.querySelector('[data-test="cell-ai-run"]') as HTMLButtonElement
      const outside = document.createElement('button')
      document.body.appendChild(outside)
      button.dispatchEvent(new FocusEvent('blur', { relatedTarget: outside, bubbles: true }))

      expect(onBlurCommit).not.toHaveBeenCalled()
      expect(onYjsCommit).not.toHaveBeenCalled()
      outside.remove()
    })
  })

  // ── round 5, P3-4: blur-commit's own emit-doc says it is emitted "ONLY by the plain
  //             scalar/text/number/date branches" — but the AI-run button renders for `longText`
  //             fields too (`aiRunVisible`), so onAiRunBlur must exclude that field type to keep the
  //             contract true. ─────────────────────────────────────────────────────────────────────
  describe('round 5 (P3-4): onAiRunBlur excludes longText — that contract stays "ONLY the four scalar/text/number/date branches"', () => {
    it('a click-away from the AI-run button on a plain longText cell does NOT emit blur-commit (Cmd/Ctrl+Enter is that editor\'s own confirm story)', async () => {
      // MUTATION: removing `if (props.field.type === 'longText') return` from onAiRunBlur reds this
      // — the button is reachable (aiRunVisible admits `longText`), so without the gate this would
      // emit blur-commit exactly like the `string` case the positive control below re-confirms.
      const onBlurCommit = vi.fn()
      const root = await mountEditor({
        field: {
          id: 'fld_notes',
          name: 'Notes',
          type: 'longText',
          property: { aiShortcut: { kind: 'summarize', sourceFieldIds: ['fld_notes'] } },
        },
        modelValue: 'some notes',
        aiRunState: { pending: false, busy: false },
        hostCommitPolicy: 'grid',
        onAiRun: vi.fn(),
        onBlurCommit,
      })

      // Sanity: the plain (non-rich) longText branch actually rendered — no `property.rich`.
      expect(root.querySelector('.meta-cell-editor__textarea')).toBeTruthy()
      const button = root.querySelector('[data-test="cell-ai-run"]') as HTMLButtonElement
      expect(button).toBeTruthy() // sanity: aiRunVisible DOES admit longText

      const outside = document.createElement('button')
      document.body.appendChild(outside)
      button.dispatchEvent(new FocusEvent('blur', { relatedTarget: outside, bubbles: true }))

      expect(onBlurCommit).not.toHaveBeenCalled()
      outside.remove()
    })

    it('positive control: the identical click-away on a `string` field (same AI-run button) still emits blur-commit', async () => {
      const onBlurCommit = vi.fn()
      const root = await mountEditor({
        field: {
          id: 'fld_title',
          name: 'Title',
          type: 'string',
          property: { aiShortcut: { kind: 'summarize', sourceFieldIds: ['fld_title'] } },
        },
        aiRunState: { pending: false, busy: false },
        hostCommitPolicy: 'grid',
        onAiRun: vi.fn(),
        onBlurCommit,
      })

      const button = root.querySelector('[data-test="cell-ai-run"]') as HTMLButtonElement
      const outside = document.createElement('button')
      document.body.appendChild(outside)
      button.dispatchEvent(new FocusEvent('blur', { relatedTarget: outside, bubbles: true }))

      expect(onBlurCommit).toHaveBeenCalledTimes(1)
      outside.remove()
    })
  })
})
