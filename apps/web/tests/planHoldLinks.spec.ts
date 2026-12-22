import { describe, expect, it } from 'vitest'
import { linkedPlanHolds } from '../src/services/integration/stockPreparation/planHoldLinks'
import { createStockPrepPrivatePlan } from './fixtures/stockPrepPrivatePlan'

async function readPages(options: Parameters<typeof createStockPrepPrivatePlan>[0] = {}, editStatus = false) {
  const fixture = createStockPrepPrivatePlan(options)
  const { projectNo } = fixture.binding
  const page = await fixture.listHolds(projectNo)
  if (editStatus) fixture.fillStatus('rec_syn_1')
  const { proposal } = await fixture.readChangePlan(projectNo, { receipt: page.readReceipt?.id })
  // Reproduce two separate HTTP payloads, including the loss of undefined properties.
  return {
    plan: JSON.parse(JSON.stringify(proposal)) as typeof proposal,
    holds: JSON.parse(JSON.stringify(page.page.holds)) as typeof page.page.holds,
    fingerprint: page.holdSetFingerprint,
    more: page.page.next !== null,
  }
}

type Pages = Awaited<ReturnType<typeof readPages>>

function link({ plan, holds, fingerprint, more }: Pages) {
  return linkedPlanHolds(plan, holds, fingerprint, more)
}

describe('linking a complete content proposal to its open holds', () => {
  it('matches real planner output by record and exact key, independently of either list order', async () => {
    const pages = await readPages()
    const { plan, holds } = pages
    expect(plan.recordCount).toBe(6)
    expect(plan.records.some(record => record.dispositionCheck === 'manual')).toBe(true)
    expect(Object.keys(plan.records[2].fields!)).toHaveLength(2)
    holds[2].previouslyKept = true
    holds.reverse()
    plan.holdIds.push(plan.holdIds.shift()!)
    plan.records[2].fields = Object.fromEntries(Object.entries(plan.records[2].fields!).reverse())
    const before = JSON.stringify(pages)
    const links = link(pages)
    expect(links.size).toBe(6)
    for (const hold of holds) expect(links.get(String(hold.contentChanges[0].recordId))).toBe(hold)
    expect(links.get('rec_syn_3')?.previouslyKept).toBe(true)
    expect(JSON.stringify(pages)).toBe(before)
  })

  it('rejects a stale sheet read even if the stored hold set did not move', async () => {
    const pages = await readPages({}, true)
    expect(pages.plan.holdSetFingerprint).toBe(pages.fingerprint)
    expect(pages.plan.records[0].humanColumnsPresent?.stockPreparationStatus).toBe(true)
    expect(pages.holds[0].contentChanges[0].humanColumnsPresent?.stockPreparationStatus).toBe(false)
    expect(link(pages).size).toBe(0)
  })

  it('keeps the original cards while either real response is paged or a proposal is absent', async () => {
    const partialPlan = await readPages({ recordLimit: 2 })
    const partialHolds = await readPages({ holdLimit: 2 })
    expect(partialPlan.plan.recordPage.count).toBe(3)
    expect(partialHolds.more).toBe(true)
    expect(link(partialPlan).size).toBe(0)
    expect(link(partialHolds).size).toBe(0)
    expect(linkedPlanHolds(null, partialPlan.holds, partialPlan.fingerprint, false).size).toBe(0)
  })

  const invalid: [string, (pages: Pages) => void][] = [
    ['stale hold page', pages => { pages.fingerprint = 'other' }],
    ['missing hold page digest', pages => { pages.fingerprint = undefined }],
    ['both hold set digests blank', pages => { pages.fingerprint = pages.plan.holdSetFingerprint = ' ' }],
    ['no plan fingerprint', ({ plan }) => { plan.planFingerprint = null }],
    ['no source digest', ({ plan }) => { plan.sourceContentDigest = '' }],
    ['unloaded holds', pages => { pages.more = true }],
    ['extra proposal page', ({ plan }) => { plan.recordPage.next = 1 }],
    ['wrong proposal page', ({ plan }) => { plan.recordPage.index = 1 }],
    ['impossible page size', ({ plan }) => { plan.recordPage.size = 1 }],
    ['missing record', ({ plan }) => { plan.records.pop() }],
    ['wrong record count', ({ plan }) => { plan.recordCount++ }],
    ['blocked proposal', ({ plan }) => { plan.blocked = 'record_unbound' }],
    ['structural hold', ({ plan }) => { plan.structureHoldOpen = true }],
    ['runbook required', ({ plan }) => { plan.runbookHoldOpen = true }],
    ['candidate plan', ({ plan }) => { plan.candidates = [{ holdId: plan.holdIds[0], candidateId: null, history: '' }] }],
    ['different hold set', ({ plan }) => { plan.holdIds[0] = 'another' }],
    ['duplicate proposal hold', ({ plan }) => { plan.holdIds[0] = plan.holdIds[1] }],
    ['duplicate loaded hold', ({ holds }) => { holds[5].id = holds[1].id }],
    ['unknown hold fingerprint', ({ holds }) => { holds[5].fingerprint = ' ' }],
    ['closed hold', ({ holds }) => { holds[5].status = 'closed' }],
    ['legacy hold', ({ holds }) => { delete holds[5].previouslyKept }],
    ['unknown audit history', ({ holds }) => { holds[5].previouslyKept = null }],
    ['relationship hold', ({ holds }) => { holds[5].kind = 'relationship_content_change' }],
    ['relationship evidence', ({ holds }) => { holds[5].verification = { verdict: null, statusReason: null } }],
    ['extra hold detail', ({ holds }) => { holds[5].detail = { scope: 'project' } }],
    ['candidate hold', ({ holds }) => { holds[5].candidates.push({ candidateId: 'candidate' }) }],
    ['runbook hold', ({ holds }) => { holds[5].runbookOnly = true }],
    ['continuation', ({ holds }) => { holds[5].continuationId = 'continuation' }],
    ['split hold', ({ holds }) => { holds[5].pairPage!.count = 2 }],
    ['unknown hold page', ({ holds }) => { holds[5].pairPage = null }],
    ['multiple content records', ({ holds }) => { holds[5].contentChanges.push(holds[0].contentChanges[0]) }],
    ['missing content record', ({ holds }) => { holds[5].contentChanges = [] }],
    ['review baseline moved', ({ holds }) => { holds[5].contentChanges[0].reason = 'reviewed_content_moved' }],
    ['content relationship', ({ holds }) => { holds[5].contentChanges[0].inContinuation = 'other' }],
    ['plan relationship', ({ plan }) => { plan.records[5].inContinuation = 'other' }],
    ['record deleted', ({ plan }) => { plan.records[5].present = false }],
    ['repeated record', ({ plan }) => { plan.records[5] = plan.records[0] }],
    ['repeated hold record', ({ holds }) => { holds[5].contentChanges[0].recordId = holds[0].contentChanges[0].recordId }],
    ['different key', ({ plan }) => { plan.records[5].key = 'different' }],
    ['identical blank keys', ({ plan, holds }) => { plan.records[5].key = holds[5].contentChanges[0].key = ' ' }],
    ['duplicate key on both sides', ({ plan, holds }) => { plan.records[5].key = holds[5].contentChanges[0].key = plan.records[0].key }],
    ['different before', ({ plan }) => { plan.records[2].fields!.totalQuantity = { before: 1, after: 5 } }],
    ['formatted after', ({ holds }) => { holds[2].contentChanges[0].fields!.totalQuantity = { before: 2, after: '5' } }],
    ['unknown cell metadata', ({ holds }) => { holds[2].contentChanges[0].fields!.totalQuantity = { before: 2, after: 5, reviewOnly: true } }],
    ['extra hold field', ({ holds }) => { holds[2].contentChanges[0].fields!.extra = { before: 2, after: 5 } }],
    ['missing hold field', ({ holds }) => { delete holds[2].contentChanges[0].fields!.componentSpec }],
    ['empty fields on both sides', ({ plan, holds }) => { plan.records[2].fields = holds[2].contentChanges[0].fields = {} }],
    ['same incomplete pair', ({ plan, holds }) => {
      plan.records[2].fields!.totalQuantity = holds[2].contentChanges[0].fields!.totalQuantity = { before: 2 }
    }],
  ]

  it.each(invalid)('returns no partial mapping for %s', async (_case, change) => {
    const pages = await readPages()
    change(pages)
    expect(link(pages).size).toBe(0)
  })
})
