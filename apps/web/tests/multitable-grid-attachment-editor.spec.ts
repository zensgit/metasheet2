import { createApp, h, nextTick, ref } from 'vue'
import { describe, expect, it, vi } from 'vitest'
import MetaGridTable from '../src/multitable/components/MetaGridTable.vue'

async function flushUi() {
  await nextTick()
  await Promise.resolve()
  await nextTick()
}

describe('MetaGridTable attachment editing', () => {
  it('uses deleteAttachmentFn for grid attachment removals without patching the row again', async () => {
    const container = document.createElement('div')
    document.body.appendChild(container)
    const patchSpy = vi.fn()
    const deleteSpy = vi.fn().mockResolvedValue(undefined)

    const app = createApp({
      render() {
        return h(MetaGridTable, {
          rows: [
            { id: 'rec_1', version: 4, data: { fld_files: ['att_keep', 'att_remove'] } },
          ],
          visibleFields: [
            { id: 'fld_files', name: 'Files', type: 'attachment' },
          ],
          sortRules: [],
          loading: false,
          currentPage: 1,
          totalPages: 1,
          startIndex: 0,
          selectedRecordId: null,
          canEdit: true,
          canDelete: false,
          attachmentSummaries: {
            rec_1: {
              fld_files: [
                {
                  id: 'att_keep',
                  filename: 'keep.pdf',
                  mimeType: 'application/pdf',
                  size: 100,
                  url: '/api/multitable/attachments/att_keep',
                  thumbnailUrl: null,
                  uploadedAt: '2026-03-21T10:00:00.000Z',
                },
                {
                  id: 'att_remove',
                  filename: 'remove.pdf',
                  mimeType: 'application/pdf',
                  size: 120,
                  url: '/api/multitable/attachments/att_remove',
                  thumbnailUrl: null,
                  uploadedAt: '2026-03-21T10:01:00.000Z',
                },
              ],
            },
          },
          deleteAttachmentFn: deleteSpy,
          onPatchCell: patchSpy,
        })
      },
    })

    app.mount(container)
    await flushUi()

    ;(container.querySelector('.meta-grid__cell') as HTMLTableCellElement | null)
      ?.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }))
    await flushUi()

    const removeButtons = Array.from(container.querySelectorAll('.meta-attachment-list__remove')) as HTMLButtonElement[]
    removeButtons[1]?.click()
    await flushUi()

    expect(deleteSpy).toHaveBeenCalledWith('att_remove', {
      recordId: 'rec_1',
      fieldId: 'fld_files',
    })
    expect(patchSpy).not.toHaveBeenCalled()

    app.unmount()
    container.remove()
  })

  it('falls back to patching attachment ids when no deleteAttachmentFn is injected', async () => {
    const container = document.createElement('div')
    document.body.appendChild(container)
    const patchSpy = vi.fn()

    const app = createApp({
      render() {
        return h(MetaGridTable, {
          rows: [
            { id: 'rec_2', version: 7, data: { fld_files: ['att_a', 'att_b'] } },
          ],
          visibleFields: [
            { id: 'fld_files', name: 'Files', type: 'attachment' },
          ],
          sortRules: [],
          loading: false,
          currentPage: 1,
          totalPages: 1,
          startIndex: 0,
          selectedRecordId: null,
          canEdit: true,
          canDelete: false,
          attachmentSummaries: {
            rec_2: {
              fld_files: [
                {
                  id: 'att_a',
                  filename: 'a.pdf',
                  mimeType: 'application/pdf',
                  size: 100,
                  url: '/api/multitable/attachments/att_a',
                  thumbnailUrl: null,
                  uploadedAt: '2026-03-21T10:00:00.000Z',
                },
                {
                  id: 'att_b',
                  filename: 'b.pdf',
                  mimeType: 'application/pdf',
                  size: 120,
                  url: '/api/multitable/attachments/att_b',
                  thumbnailUrl: null,
                  uploadedAt: '2026-03-21T10:01:00.000Z',
                },
              ],
            },
          },
          onPatchCell: patchSpy,
        })
      },
    })

    app.mount(container)
    await flushUi()

    ;(container.querySelector('.meta-grid__cell') as HTMLTableCellElement | null)
      ?.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }))
    await flushUi()

    ;(container.querySelector('.meta-attachment-list__remove') as HTMLButtonElement | null)?.click()
    await flushUi()

    expect(patchSpy).toHaveBeenCalledWith('rec_2', 'fld_files', ['att_b'], 7)

    app.unmount()
    container.remove()
  })
})

describe('MetaGridTable attachment editing: a change its cell is not patched with yet', () => {
  const file = (id: string, filename: string) => ({
    id,
    filename,
    mimeType: 'application/pdf',
    size: 100,
    url: '',
    thumbnailUrl: null,
    uploadedAt: '2026-03-21T10:00:00.000Z',
  })

  async function settle() {
    for (let i = 0; i < 4; i += 1) await flushUi()
  }

  // Two rows with a text field and an attachment field. `pending()` asks the grid what the workbench asks it before
  // an undo or redo.
  function mountGrid(options: { deleteAttachmentFn?: (attachmentId: string) => Promise<void> } = {}) {
    const container = document.createElement('div')
    document.body.appendChild(container)
    const patchSpy = vi.fn()
    const deleteSpy = vi.fn(options.deleteAttachmentFn ?? (() => Promise.resolve()))
    const gridRef = ref<{ attachmentEditPending?: () => boolean } | null>(null)
    const loading = ref(false)
    const rows = ref<Array<{ id: string; version: number; data: Record<string, unknown> }>>([
      { id: 'rec_1', version: 4, data: { fld_name: 'Alpha', fld_files: ['att_keep', 'att_remove'] } },
      { id: 'rec_2', version: 2, data: { fld_name: 'Beta', fld_files: [] } },
    ])
    const app = createApp({
      render() {
        return h(MetaGridTable, {
          ref: gridRef,
          rows: rows.value,
          visibleFields: [
            { id: 'fld_name', name: 'Name', type: 'string' },
            { id: 'fld_files', name: 'Files', type: 'attachment' },
          ],
          sortRules: [],
          loading: loading.value,
          currentPage: 1,
          totalPages: 1,
          startIndex: 0,
          selectedRecordId: null,
          canEdit: true,
          canDelete: false,
          attachmentSummaries: {
            rec_1: { fld_files: [file('att_keep', 'keep.pdf'), file('att_remove', 'remove.pdf')] },
          },
          deleteAttachmentFn: deleteSpy,
          onPatchCell: patchSpy,
        })
      },
    })
    app.mount(container)
    let mounted = true
    const cell = (ri: number, ci: number) =>
      container.querySelector(`.meta-grid__cell[data-ri='${ri}'][data-ci='${ci}']`) as HTMLElement
    return {
      container,
      rows,
      loading,
      patchSpy,
      deleteSpy,
      cell,
      pending: () => gridRef.value?.attachmentEditPending?.() === true,
      async openEditor(ri: number, ci: number) {
        cell(ri, ci).dispatchEvent(new MouseEvent('dblclick', { bubbles: true }))
        await settle()
      },
      // Escape in the open editor's first input (the file input, or the text box) closes it without a patch.
      async escape() {
        ;(container.querySelector('.meta-cell-editor input') as HTMLInputElement).dispatchEvent(
          new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }),
        )
        await settle()
      },
      unmount() {
        if (!mounted) return
        mounted = false
        app.unmount()
        container.remove()
      },
    }
  }

  it('reports a removal its cell is not patched with yet while the attachment editor stays open, and nothing else', async () => {
    let answer!: () => void
    const removal = new Promise<void>((resolve) => {
      answer = resolve
    })
    const grid = mountGrid({ deleteAttachmentFn: () => removal })

    try {
      await grid.openEditor(0, 1)
      // An editor opened and not changed is not reported, also after its row is read again.
      expect(grid.pending()).toBe(false)
      grid.rows.value = [{ ...grid.rows.value[0], data: { fld_name: 'Alpha', fld_files: ['att_keep', 'att_remove'] } }, grid.rows.value[1]]
      await settle()
      expect(grid.pending()).toBe(false)

      ;(grid.container.querySelectorAll('.meta-attachment-list__remove')[1] as HTMLButtonElement).click()
      await settle()
      expect(grid.deleteSpy).toHaveBeenCalledWith('att_remove', { recordId: 'rec_1', fieldId: 'fld_files' })
      // As in the workbench, the rows are read again before the delete is answered (here the row no longer lists the
      // removed file), and the grid shows that it is loading meanwhile.
      grid.loading.value = true
      await settle()
      grid.rows.value = [{ id: 'rec_1', version: 5, data: { fld_name: 'Alpha', fld_files: ['att_keep'] } }, grid.rows.value[1]]
      grid.loading.value = false
      await settle()
      answer()
      await settle()
      // The editor is still open and lists the remaining file only; its cell is not patched yet.
      expect(grid.container.querySelectorAll('.meta-cell-editor .meta-attachment-list__remove')).toHaveLength(1)
      expect(grid.pending()).toBe(true)
      expect(grid.patchSpy).not.toHaveBeenCalled()

      await grid.escape()
      expect(grid.container.querySelector('.meta-cell-editor')).toBeNull()
      expect(grid.pending()).toBe(false)
      expect(grid.patchSpy).not.toHaveBeenCalled()

      // Another kind of cell's draft is not reported.
      await grid.openEditor(0, 0)
      const input = grid.container.querySelector('.meta-cell-editor input') as HTMLInputElement
      input.value = 'Alphax'
      input.dispatchEvent(new Event('input', { bubbles: true }))
      await settle()
      expect(grid.pending()).toBe(false)
    } finally {
      grid.unmount()
    }
  })

  it('reports a Clear all its cell is not patched with yet, until a click on another cell patches the cell', async () => {
    const grid = mountGrid()

    try {
      await grid.openEditor(0, 1)
      ;(grid.container.querySelector('.meta-cell-editor__clear-btn') as HTMLButtonElement).click()
      await settle()
      expect(grid.deleteSpy.mock.calls.map((call) => call[0])).toEqual(['att_keep', 'att_remove'])
      expect(grid.pending()).toBe(true)

      grid.cell(1, 0).click()
      await settle()
      expect(grid.patchSpy).toHaveBeenCalledWith('rec_1', 'fld_files', [], 4)
      expect(grid.pending()).toBe(false)
    } finally {
      grid.unmount()
    }
  })

  it('stops reporting a removal once its row has left the grid rows, as closing the editor then patches nothing', async () => {
    const grid = mountGrid()

    try {
      await grid.openEditor(0, 1)
      ;(grid.container.querySelectorAll('.meta-attachment-list__remove')[1] as HTMLButtonElement).click()
      await settle()
      expect(grid.pending()).toBe(true)

      grid.rows.value = [grid.rows.value[1]]
      await settle()
      expect(grid.pending()).toBe(false)
      grid.cell(0, 0).click()
      await settle()
      expect(grid.patchSpy).not.toHaveBeenCalled()
    } finally {
      grid.unmount()
    }
  })
})
