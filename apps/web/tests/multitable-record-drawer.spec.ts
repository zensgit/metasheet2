import { afterEach, describe, expect, it, vi } from 'vitest'
import { createApp, h, nextTick, ref } from 'vue'
import MetaRecordDrawer from '../src/multitable/components/MetaRecordDrawer.vue'
import { recordLabel } from '../src/multitable/utils/meta-record-labels'
import * as authenticatedApi from '../src/utils/api'

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

async function flushUi(cycles = 4) {
  for (let i = 0; i < cycles; i += 1) {
    await Promise.resolve()
    await nextTick()
  }
}
// Record inspector v3 (2026-09-05, PR-A §1.2): watch/workflow/permissions/duplicate/delete moved
// from standalone header buttons into the kebab menu, which Teleports its open content to
// `document.body` — NOT a descendant of `container` — so a test that needs one of those rows opens
// the kebab first and queries `document.body`.
async function openKebabMenu(root: HTMLElement) {
  const trigger = root.querySelector<HTMLButtonElement>('[data-testid="record-inspector-menu"]')
  trigger?.click()
  await flushUi()
}

describe('MetaRecordDrawer', () => {
  it('reads a tick box stored as text by an older paste like the real value', async () => {
    const container = document.createElement('div')
    document.body.appendChild(container)
    const data = { yes: true, no: false, oldYes: 'true', oldNo: 'false' }
    const app = createApp({
      render: () => h(MetaRecordDrawer, {
        visible: true, record: { id: 'rec_1', version: 1, data }, canEdit: true, canComment: false, canDelete: false,
        fields: Object.keys(data).map((id) => ({ id, name: id, type: 'boolean' })),
      }),
    })
    app.mount(container)
    await flushUi()
    const boxes = [...container.querySelectorAll<HTMLInputElement>('.meta-record-drawer__check input')]
    expect(boxes.map((box) => box.checked)).toEqual([true, false, true, false])
    app.unmount()
    container.remove()
  })

  it('edits longText values with a textarea in the drawer', async () => {
    const patchSpy = vi.fn()
    const container = document.createElement('div')
    document.body.appendChild(container)

    const app = createApp({
      render() {
        return h(MetaRecordDrawer, {
          visible: true,
          record: {
            id: 'rec_notes_1',
            version: 1,
            data: {
              fld_notes: 'line 1',
            },
          },
          fields: [
            { id: 'fld_notes', name: 'Notes', type: 'longText' },
          ],
          canEdit: true,
          canComment: false,
          canDelete: false,
          onPatch: patchSpy,
        })
      },
    })

    app.mount(container)
    await flushUi()

    const textarea = container.querySelector('.meta-record-drawer__textarea') as HTMLTextAreaElement | null
    expect(textarea).not.toBeNull()
    textarea!.value = 'line 1\nline 2'
    textarea!.dispatchEvent(new Event('change', { bubbles: true }))
    await flushUi()

    expect(patchSpy).toHaveBeenCalledWith('fld_notes', 'line 1\nline 2')

    app.unmount()
    container.remove()
  })

  it('uses scoped field permissions to render readonly fields as display-only values', async () => {
    const patchSpy = vi.fn()
    const container = document.createElement('div')
    document.body.appendChild(container)

    const app = createApp({
      render() {
        return h(MetaRecordDrawer, {
          visible: true,
          record: {
            id: 'rec_readonly_1',
            version: 1,
            data: {
              fld_title: 'Locked title',
            },
          },
          fields: [
            { id: 'fld_title', name: 'Title', type: 'string' },
          ],
          canEdit: true,
          canComment: false,
          canDelete: false,
          rowActions: {
            canEdit: true,
            canDelete: false,
            canComment: false,
          },
          fieldPermissions: {
            fld_title: { visible: true, readOnly: true },
          },
          onPatch: patchSpy,
        })
      },
    })

    app.mount(container)
    await flushUi()

    expect(container.querySelector('.meta-record-drawer__input')).toBeNull()
    expect(container.querySelector('.meta-record-drawer__text')?.textContent).toContain('Locked title')
    expect(patchSpy).not.toHaveBeenCalled()

    app.unmount()
    container.remove()
  })

  it('loads and renders record history in the History tab', async () => {
    const listRecordHistory = vi.fn().mockResolvedValue([
      {
        id: 'rev_2',
        sheetId: 'sheet_orders',
        recordId: 'rec_history_1',
        version: 2,
        action: 'update',
        source: 'rest',
        actorId: 'user_1',
        changedFieldIds: ['fld_title'],
        patch: { fld_title: 'Updated' },
        snapshot: { fld_title: 'Updated' },
        createdAt: '2026-04-30T09:00:00.000Z',
      },
    ])
    const container = document.createElement('div')
    document.body.appendChild(container)

    const app = createApp({
      render() {
        return h(MetaRecordDrawer, {
          visible: true,
          record: {
            id: 'rec_history_1',
            version: 2,
            data: {
              fld_title: 'Updated',
            },
          },
          fields: [
            { id: 'fld_title', name: 'Title', type: 'string' },
          ],
          canEdit: true,
          canComment: false,
          canDelete: false,
          sheetId: 'sheet_orders',
          apiClient: { listRecordHistory } as any,
        })
      },
    })

    app.mount(container)
    await flushUi()

    ;(Array.from(container.querySelectorAll('.meta-record-drawer__tab')).find((button) =>
      button.textContent?.includes('History'),
    ) as HTMLButtonElement | undefined)?.click()
    await flushUi()

    expect(listRecordHistory).toHaveBeenCalledWith('sheet_orders', 'rec_history_1', { limit: 50 })
    expect(container.textContent).toContain('Updated')
    expect(container.textContent).toContain('v2')
    expect(container.textContent).toContain('Title')
    expect(container.textContent).toContain('user_1')

    app.unmount()
    container.remove()
  })

  it('shows history unavailable when no api client is provided', async () => {
    const container = document.createElement('div')
    document.body.appendChild(container)

    const app = createApp({
      render() {
        return h(MetaRecordDrawer, {
          visible: true,
          record: {
            id: 'rec_history_2',
            version: 1,
            data: {
              fld_title: 'Alpha',
            },
          },
          fields: [
            { id: 'fld_title', name: 'Title', type: 'string' },
          ],
          canEdit: true,
          canComment: false,
          canDelete: false,
        })
      },
    })

    app.mount(container)
    await flushUi()

    ;(Array.from(container.querySelectorAll('.meta-record-drawer__tab')).find((button) =>
      button.textContent?.includes('History'),
    ) as HTMLButtonElement | undefined)?.click()
    await flushUi()

    expect(container.textContent).toContain('History unavailable for this record.')

    app.unmount()
    container.remove()
  })

  it('loads and toggles record watch state', async () => {
    const getRecordSubscriptionStatus = vi.fn().mockResolvedValue({
      subscribed: false,
      subscription: null,
      items: [],
    })
    const subscribeRecord = vi.fn().mockResolvedValue({
      subscribed: true,
      subscription: {
        id: 'sub_1',
        sheetId: 'sheet_orders',
        recordId: 'rec_watch_1',
        userId: 'user_1',
        createdAt: '2026-05-05T00:00:00.000Z',
        updatedAt: '2026-05-05T00:00:00.000Z',
      },
    })
    const unsubscribeRecord = vi.fn().mockResolvedValue({
      subscribed: false,
      subscription: null,
    })
    const container = document.createElement('div')
    document.body.appendChild(container)

    const app = createApp({
      render() {
        return h(MetaRecordDrawer, {
          visible: true,
          record: {
            id: 'rec_watch_1',
            version: 1,
            data: { fld_title: 'Alpha' },
          },
          fields: [{ id: 'fld_title', name: 'Title', type: 'string' }],
          canEdit: true,
          canComment: false,
          canDelete: false,
          sheetId: 'sheet_orders',
          apiClient: {
            getRecordSubscriptionStatus,
            subscribeRecord,
            unsubscribeRecord,
          } as any,
        })
      },
    })

    app.mount(container)
    await flushUi()
    await openKebabMenu(container)

    const watchButton = Array.from(document.querySelectorAll('button')).find((button) =>
      button.textContent?.includes('Watch'),
    ) as HTMLButtonElement | undefined
    expect(getRecordSubscriptionStatus).toHaveBeenCalledWith('sheet_orders', 'rec_watch_1')
    expect(watchButton?.textContent).toContain('Watch')

    watchButton?.click()
    await flushUi()
    expect(subscribeRecord).toHaveBeenCalledWith('sheet_orders', 'rec_watch_1')
    // Selecting the item auto-closes the menu; reopen to read the post-click "Watching" label.
    await openKebabMenu(container)
    expect(document.body.textContent).toContain('Watching')

    ;(Array.from(document.querySelectorAll('button')).find((button) =>
      button.textContent?.includes('Watching'),
    ) as HTMLButtonElement | undefined)?.click()
    await flushUi()
    expect(unsubscribeRecord).toHaveBeenCalledWith('sheet_orders', 'rec_watch_1')

    app.unmount()
    container.remove()
  })

  it('honors scoped row actions and exposes the workflow entry', async () => {
    const toggleCommentsSpy = vi.fn()
    const openAutomationSpy = vi.fn()
    const patchSpy = vi.fn()
    const container = document.createElement('div')
    document.body.appendChild(container)

    const app = createApp({
      render() {
        return h(MetaRecordDrawer, {
          visible: true,
          record: {
            id: 'rec_scoped_1',
            version: 1,
            data: {
              fld_title: 'Scoped title',
            },
          },
          fields: [
            { id: 'fld_title', name: 'Title', type: 'string' },
          ],
          canEdit: true,
          canComment: true,
          canDelete: true,
          canManageAutomation: true,
          rowActions: {
            canEdit: false,
            canDelete: false,
            canComment: true,
          },
          onPatch: patchSpy,
          onToggleComments: toggleCommentsSpy,
          onOpenAutomation: openAutomationSpy,
        })
      },
    })

    app.mount(container)
    await flushUi()

    expect(container.querySelector('.meta-record-drawer__input')).toBeNull()
    await openKebabMenu(container)
    // Delete is gated on `resolvedCanDelete` (rowActions.canDelete ?? canDelete) — rowActions here
    // sets canDelete:false, overriding the sheet-level canDelete:true prop.
    expect(document.body.textContent).not.toContain('Delete')
    expect(document.body.textContent).toContain('Workflow')

    ;(container.querySelector('button[title="Comments"]') as HTMLButtonElement | null)?.click()
    ;(document.querySelector('button[title="Open workflow designer"]') as HTMLButtonElement | null)?.click()
    await flushUi()

    expect(toggleCommentsSpy).toHaveBeenCalledTimes(1)
    expect(openAutomationSpy).toHaveBeenCalledTimes(1)
    expect(patchSpy).not.toHaveBeenCalled()

    app.unmount()
    container.remove()
  })

  it('shows multiple selected link summaries for link fields', async () => {
    const container = document.createElement('div')
    document.body.appendChild(container)

    const app = createApp({
      render() {
        return h(MetaRecordDrawer, {
          visible: true,
          record: {
            id: 'rec_1',
            version: 1,
            data: {
              fld_vendor: ['vendor_1', 'vendor_2'],
            },
          },
          fields: [
            { id: 'fld_vendor', name: 'Vendor', type: 'link' },
          ],
          canEdit: true,
          canComment: false,
          canDelete: false,
          linkSummariesByField: {
            fld_vendor: [
              { id: 'vendor_1', display: 'Acme Supply' },
              { id: 'vendor_2', display: 'Beacon Labs' },
            ],
          },
        })
      },
    })

    app.mount(container)
    await nextTick()

    // Record inspector v3 (2026-09-05, PR-B1 §1.3 "Link chips"): the read-only comma-joined summary
    // ("Acme Supply, Beacon Labs") is now ONE MetaCellRenderer chip per linked record, and the picker
    // button beside POPULATED chips reads `record.editLinks` (the count-bearing "Edit linked records
    // (2)" copy stays for the empty state — see the fields panel's `linkButtonLabel`). Both pins
    // updated to the chip DOM. This deprecated shell threads no `fetchRecord`, so the chips are the
    // plain (non-clickable) `span` form — zero click affordance, zero fetches (HI-1).
    expect(container.textContent).toContain(recordLabel('record.editLinks', false))
    expect(container.textContent).not.toContain('Edit linked records (2)')
    const chips = Array.from(container.querySelectorAll('.meta-cell-renderer__link')).map((el) => el.textContent?.trim())
    expect(chips).toEqual(['Acme Supply', 'Beacon Labs'])
    expect(container.querySelector('[data-test="link-chip"]')).toBeNull()

    app.unmount()
    container.remove()
  })

  it('uses person-specific labels for people fields', async () => {
    const container = document.createElement('div')
    document.body.appendChild(container)

    const app = createApp({
      render() {
        return h(MetaRecordDrawer, {
          visible: true,
          record: {
            id: 'rec_people_2',
            version: 1,
            data: {
              fld_owner: ['user_1'],
            },
          },
          fields: [
            { id: 'fld_owner', name: 'Owner', type: 'link', property: { refKind: 'user', limitSingleRecord: true } },
          ],
          canEdit: true,
          canComment: false,
          canDelete: false,
          linkSummariesByField: {
            fld_owner: [{ id: 'user_1', display: 'Jamie' }],
          },
        })
      },
    })

    app.mount(container)
    await nextTick()

    expect(container.textContent).toContain('Edit person (1)')
    expect(container.textContent).toContain('Jamie')

    app.unmount()
    container.remove()
  })

  it('shows attachment filenames from attachment summaries', async () => {
    vi.spyOn(authenticatedApi, 'apiFetch').mockResolvedValue(new Response(new Uint8Array([1]), { status: 200 }))
    vi.stubGlobal('URL', class extends URL {
      static createObjectURL = () => 'blob:drawer-thumbnail'
      static revokeObjectURL = () => {}
    })
    const container = document.createElement('div')
    document.body.appendChild(container)

    const app = createApp({
      render() {
        return h(MetaRecordDrawer, {
          visible: true,
          record: {
            id: 'rec_2',
            version: 1,
            data: {
              fld_files: ['att_2'],
            },
          },
          fields: [
            { id: 'fld_files', name: 'Files', type: 'attachment' },
          ],
          canEdit: true,
          canComment: false,
          canDelete: false,
          attachmentSummariesByField: {
            fld_files: [{
              id: 'att_2',
              filename: 'diagram.png',
              mimeType: 'image/png',
              size: 2048,
              url: '/api/multitable/attachments/att_2',
              thumbnailUrl: '/api/multitable/attachments/att_2?thumbnail=true',
              uploadedAt: '2026-03-19T11:00:00.000Z',
            }],
          },
        })
      },
    })

    app.mount(container)
    await nextTick()

    expect(container.textContent).toContain('diagram.png')
    expect(container.textContent).not.toContain('att_2')
    const image = container.querySelector('img') as HTMLImageElement | null
    expect(image).not.toBeNull()
    await vi.waitFor(() => expect(image?.getAttribute('src')).toBe('blob:drawer-thumbnail'))

    app.unmount()
    container.remove()
  })

  it('removes attachments through deleteAttachmentFn without emitting patch after the record refresh', async () => {
    const container = document.createElement('div')
    document.body.appendChild(container)
    const record = ref({ id: 'rec_remove_2', version: 1, data: { fld_files: ['att_remove'] } })
    const deleteAttachmentFn = vi.fn(async () => {
      record.value = { id: 'rec_remove_2', version: 2, data: { fld_files: [] } }
    })
    const patchSpy = vi.fn()

    const app = createApp({
      render() {
        return h(MetaRecordDrawer, {
          visible: true,
          record: record.value,
          fields: [
            { id: 'fld_files', name: 'Files', type: 'attachment' },
          ],
          canEdit: true,
          canComment: false,
          canDelete: false,
          attachmentSummariesByField: {
            fld_files: [{
              id: 'att_remove',
              filename: 'remove.pdf',
              mimeType: 'application/pdf',
              size: 1024,
              url: '/api/multitable/attachments/att_remove',
              thumbnailUrl: null,
              uploadedAt: '2026-03-21T12:30:00.000Z',
            }],
          },
          deleteAttachmentFn,
          onPatch: patchSpy,
        })
      },
    })

    app.mount(container)
    await nextTick()

    container.querySelector<HTMLButtonElement>('.meta-attachment-list__remove')!.click()
    await flushUi()

    expect(deleteAttachmentFn).toHaveBeenCalledWith('att_remove', {
      recordId: 'rec_remove_2',
      fieldId: 'fld_files',
    })
    expect(container.querySelector('.meta-attachment-list__remove')).toBeNull()
    expect(patchSpy).not.toHaveBeenCalled()

    app.unmount()
    container.remove()
  })

  it('replaces an existing single attachment by patching the new uploaded id', async () => {
    const container = document.createElement('div')
    document.body.appendChild(container)
    const uploadFn = vi.fn().mockResolvedValue({
      id: 'att_replace',
      filename: 'replace.pdf',
      mimeType: 'application/pdf',
      size: 1024,
      url: '/api/multitable/attachments/att_replace',
      thumbnailUrl: null,
      uploadedAt: '2026-03-21T12:30:00.000Z',
    })
    const patchSpy = vi.fn()

    const app = createApp({
      render() {
        return h(MetaRecordDrawer, {
          visible: true,
          record: {
            id: 'rec_replace_1',
            version: 1,
            data: {
              fld_files: ['att_old'],
            },
          },
          fields: [
            { id: 'fld_files', name: 'Files', type: 'attachment', property: { maxFiles: 1 } },
          ],
          canEdit: true,
          canComment: false,
          canDelete: false,
          uploadFn,
          attachmentSummariesByField: {
            fld_files: [{
              id: 'att_old',
              filename: 'old.pdf',
              mimeType: 'application/pdf',
              size: 1024,
              url: '/api/multitable/attachments/att_old',
              thumbnailUrl: null,
              uploadedAt: '2026-03-21T12:30:00.000Z',
            }],
          },
          onPatch: patchSpy,
        })
      },
    })

    app.mount(container)
    await nextTick()

    const input = container.querySelector('.meta-record-drawer__file-input') as HTMLInputElement | null
    const file = new File(['replace'], 'replace.pdf', { type: 'application/pdf' })
    Object.defineProperty(input, 'files', {
      value: {
        0: file,
        length: 1,
        item: (index: number) => (index === 0 ? file : null),
        [Symbol.iterator]: function* iterator() {
          yield file
        },
      },
      configurable: true,
    })
    input?.dispatchEvent(new Event('change'))
    await flushUi()

    expect(uploadFn).toHaveBeenCalledWith(file, {
      recordId: 'rec_replace_1',
      fieldId: 'fld_files',
    })
    expect(patchSpy).toHaveBeenCalledWith('fld_files', ['att_replace'], 'rec_replace_1')

    app.unmount()
    container.remove()
  })

  it('passes on a remove that ended after the record changed with all its arguments (its record and the removed ids)', async () => {
    const container = document.createElement('div')
    document.body.appendChild(container)
    let settleDelete!: () => void
    const deleteAttachmentFn = vi.fn(() => new Promise<void>((resolve) => { settleDelete = resolve }))
    const patchSpy = vi.fn()
    const fileRecord = (id: string, ids: string[]) => ({ id, version: 1, data: { fld_files: ids } })
    const record = ref(fileRecord('rec_A', ['att_a1', 'att_a2']))

    const app = createApp({
      render() {
        return h(MetaRecordDrawer, {
          visible: true,
          record: record.value,
          fields: [{ id: 'fld_files', name: 'Files', type: 'attachment' }],
          canEdit: true,
          canComment: false,
          canDelete: false,
          deleteAttachmentFn,
          onPatch: patchSpy,
        })
      },
    })

    app.mount(container)
    await flushUi()
    ;(container.querySelector('.meta-attachment-list__remove') as HTMLButtonElement).click()
    await flushUi()
    record.value = fileRecord('rec_B', ['att_b1'])
    await flushUi()
    settleDelete()
    await flushUi()

    expect(deleteAttachmentFn).toHaveBeenCalledWith('att_a1', { recordId: 'rec_A', fieldId: 'fld_files' })
    expect(patchSpy.mock.calls).toEqual([['fld_files', ['att_a2'], 'rec_A', ['att_a1']]])

    app.unmount()
    container.remove()
  })
})
