import { describe, it, expect, vi } from 'vitest'
import { previewAssistantFollowUp, commitAssistantFollowUp, previewAssistantSharedView, commitAssistantSharedView, type AssistantSharedViewDraft, type AssistantFollowUpDraft } from '../src/multitable/api/businessAssistantDrafts'
import { apiFetch } from '../src/utils/api'

vi.mock('../src/utils/api', () => ({ apiFetch: vi.fn() }))

describe('follow-up draft requests', () => {
  it('serializes only the source query definition and commits by draft version alone', async () => {
    vi.mocked(apiFetch).mockResolvedValue({ ok: true, json: async () => ({ ok: true, data: {} }) } as Response)
    const scope = { projectNo: 'P1', sheetId: 'sheet', viewId: 'view', purchaseOption: 'opaque-id', intent: 'unfinished_purchases' } as const
    const staleGuard = vi.fn().mockReturnValue(false)
    await previewAssistantFollowUp('base', 'name', { ...scope, ...{ recordIds: ['untrusted'], reply: 'private' } }, staleGuard)
    const [path, opts] = vi.mocked(apiFetch).mock.calls[0]
    expect(path).toBe('/api/multitable/business-assistant/follow-up-drafts')
    expect(JSON.parse(String(opts?.body))).toEqual({ baseId: 'base', name: 'name', source: scope })
    expect(() => opts!.assertSession!(new Headers())).toThrow()
    await commitAssistantFollowUp({ draftId: 'draft/unsafe', version: 1, items: [{ label: 'private title' }] } as AssistantFollowUpDraft, () => true)
    const [commitPath, commitOpts] = vi.mocked(apiFetch).mock.calls[1]
    expect(commitPath).toBe('/api/multitable/business-assistant/follow-up-drafts/draft%2Funsafe/commit')
    expect(JSON.parse(String(commitOpts?.body))).toEqual({ version: 1 })
  })
  it('keeps a narrowed purchase definition for follow-up tables and refuses a shared-view fallback', async () => {
    vi.mocked(apiFetch).mockReset().mockResolvedValue({ ok: true, json: async () => ({ ok: true, data: {} }) } as Response)
    const source = { projectNo: 'P1', sheetId: 'sheet', viewId: 'view', purchaseOption: 'buy', intent: 'unanswered_unfinished_purchases' } as const
    await previewAssistantFollowUp('base', 'name', { ...source, ...{ recordIds: ['stale'], history: ['private'] } }, () => true)
    expect(JSON.parse(String(vi.mocked(apiFetch).mock.calls[0][1]?.body))).toEqual({ baseId: 'base', name: 'name', source })
    expect(() => previewAssistantSharedView('共享', source, () => true)).toThrow()
    expect(apiFetch).toHaveBeenCalledOnce()
  })

  it('passes only explicit rules to a shared-view preview and claims its opaque draft without a filter payload', async () => {
    vi.mocked(apiFetch).mockClear()
    vi.mocked(apiFetch).mockResolvedValue({ ok: true, json: async () => ({ ok: true, data: {} }) } as Response)
    const source = { projectNo: 'P1', sheetId: 'sheet', viewId: 'view', purchaseOption: 'buy', intent: 'unanswered_purchases' } as const
    await previewAssistantSharedView('采购', { ...source, ...{ filterInfo: 'untrusted', recordIds: ['row'] } }, () => false)
    const [url, opts] = vi.mocked(apiFetch).mock.calls[0]
    expect(url).toBe('/api/multitable/business-assistant/shared-view-drafts')
    expect(JSON.parse(String(opts?.body))).toEqual({ name: '采购', source })
    expect(() => opts?.assertSession?.(new Headers())).toThrow()
    await commitAssistantSharedView({ draftId: 'draft/id', version: 1, name: 'ignored' } as AssistantSharedViewDraft, () => true)
    const [claim, options] = vi.mocked(apiFetch).mock.calls[1]
    expect(claim).toBe('/api/multitable/business-assistant/shared-view-drafts/draft%2Fid/commit')
    expect(JSON.parse(String(options?.body))).toEqual({ version: 1 })
  })

})
