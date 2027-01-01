import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createApp, defineComponent, h, type App, type Component } from 'vue'
import Queue from '../src/components/integration/stockPreparation/StockPreparationConfirmationQueueView.vue'
import Board from '../src/components/integration/stockPreparation/StockPreparationProjectBoardView.vue'

vi.mock('../src/composables/useAuth', () => ({
  useAuth: () => ({
    getAccessSnapshot: () => ({ roles: [], permissions: ['stock-prep:read', 'stock-prep:operate'] }),
  }),
}))
vi.mock('../src/components/integration/stockPreparation/StockPreparationProjectSyncPanel.vue', () => ({
  default: defineComponent({
    emits: ['synced'],
    setup: (_, { emit }) => () => h('button', { id: 'refresh-board', onClick: () => emit('synced', null) }),
  }),
}))

const scope = { tenantId: 'tenant-a', workspaceId: 'workspace-a' }
const projectNo = 'SYN-1'
const ok = (data: unknown) => Response.json({ ok: true, data })
const turn = (expectedTargetId = 'syn-next') => ok({
  projectNo, configured: true, expectedTargetId, currentStepKey: 'process',
  stepIndex: 1, stepCount: 3, isCurrentHandler: true, completed: false, lostStepKeys: [],
})

for (const page of ['queue', 'board', 'refresh']) {
  describe(`handoff before ${page}`, () => {
    let app: App
    let root: HTMLElement
    let finish: (response: Response) => void
    let reads: string[]
    const queue = page === 'queue'
    const shown = () => root.querySelector(queue ? '[data-testid="stock-prep-confirmation-counts"]' : '[data-testid="stock-prep-project-board-status"]')
    const button = () => root.querySelector<HTMLButtonElement>(queue ? '[data-testid="stock-prep-handoff-advance"]' : '[data-testid="stock-prep-project-board-notify-next"]')
    const answer = (pendingDecisionCount = 0) => ok(queue ? { rowCount: 1, rows: [{
      decisionId: 'syn-row', inputFingerprint: 'synthetic', conflictType: 'duplicate_expanded_key', status: 'pending',
    }] } : {
      projectNo, tenantId: scope.tenantId, pendingDecisionCount, ledgerReady: true, directoryReady: true,
    })

    beforeEach(() => {
      vi.useFakeTimers()
      localStorage.setItem('auth_token', 'synthetic-a')
      root = document.createElement('div')
      finish = () => { throw new Error('Expected a pending request') }
      reads = []
    })
    afterEach(() => {
      app.unmount()
      localStorage.removeItem('auth_token')
      vi.unstubAllGlobals()
      vi.useRealTimers()
    })

    async function start(hold: 'handoff' | 'main' | 'target' | 'confirm' | 'advance') {
      let waiting = page !== 'refresh'
      vi.stubGlobal('fetch', async (url: string) => {
        const path = new URL(url, window.location.href).pathname
        if (path.endsWith('/operator/projects')) return ok({ tenantId: scope.tenantId, projects: [] })
        if (waiting && ['target', 'confirm', 'advance'].includes(hold) && path.endsWith('/' + hold)) {
          return new Promise<Response>(resolve => { finish = resolve })
        }
        const read = path.endsWith('/handoff') ? 'handoff'
          : path.endsWith(queue ? '/confirmation-decisions' : '/board') ? 'main' : null
        if (!read) return new Response(null, { status: 404 })
        reads.push(read)
        if (waiting && read === hold) return new Promise<Response>(resolve => { finish = resolve })
        return read === 'handoff' ? turn() : answer()
      })
      app = createApp((queue ? Queue : Board) as Component, { scope, projectNo })
      app.mount(root)
      if (queue) root.querySelector<HTMLButtonElement>('[data-testid="stock-prep-confirmation-queue-refresh"]')!.click()
      await vi.advanceTimersByTimeAsync(0)
      if (page === 'refresh') {
        expect(button()).not.toBeNull()
        waiting = true
        reads = []
        root.querySelector<HTMLButtonElement>('#refresh-board')!.click()
        await vi.advanceTimersByTimeAsync(0)
      }
      expect(reads).toEqual(hold === 'handoff' ? ['handoff'] : ['handoff', 'main'])
    }

    it('continues without a turn on timeout and ignores a late registration', async () => {
      await start('handoff')
      await vi.advanceTimersByTimeAsync(2999)
      expect(reads).toEqual(['handoff'])
      await vi.advanceTimersByTimeAsync(1)
      expect(reads).toEqual(['handoff', 'main'])
      expect(shown()).not.toBeNull()
      expect(button()?.disabled ?? true).toBe(true)
      finish(turn())
      await vi.advanceTimersByTimeAsync(0)
      expect(button()?.disabled ?? true).toBe(true)
      expect(reads).toEqual(['handoff', 'main'])
    })

    if (page === 'refresh') {
      it.each(['same', 'other'])('compares the %s target after a timed-out refresh', async target => {
        await start('handoff')
        await vi.advanceTimersByTimeAsync(3000)
        const retry = () => root.querySelector<HTMLButtonElement>('[data-testid="stock-prep-project-board-handoff-retry"]')
        expect(retry()).not.toBeNull()
        root.querySelector<HTMLButtonElement>('#refresh-board')!.click()
        await vi.advanceTimersByTimeAsync(0)
        finish(target === 'same' ? turn() : turn('syn-other'))
        await vi.advanceTimersByTimeAsync(0)
        expect(reads).toEqual(['handoff', 'main', 'handoff', 'main'])
        expect(retry()).toBeNull()
        if (target === 'same') expect(button()!.disabled).toBe(false)
        else expect(button()?.disabled ?? true).toBe(true)
      })
    }

    it('ignores a 401 from a timed-out handoff', async () => {
      await start('handoff')
      await vi.advanceTimersByTimeAsync(5000)
      finish(new Response(null, { status: 401 }))
      await vi.advanceTimersByTimeAsync(0)
      expect(localStorage.getItem('auth_token')).toBe('synthetic-a')
      expect(shown()).not.toBeNull()
    })

    if (queue) {
      it.each([200, 401])('does not reload the queue for another account after a late decision %i', async status => {
        await start('confirm')
        root.querySelector<HTMLButtonElement>('[data-testid="stock-prep-confirmation-select"]')!.click()
        await vi.advanceTimersByTimeAsync(0)
        root.querySelector('form')!.dispatchEvent(new Event('submit', { cancelable: true }))
        localStorage.setItem('auth_token', 'synthetic-b')
        finish(status === 401 ? new Response(null, { status }) : ok({}))
        await vi.advanceTimersByTimeAsync(5000)
        expect(localStorage.getItem('auth_token')).toBe('synthetic-b')
        expect(reads).toEqual(['handoff', 'main'])
      })
    } else {
      it('ignores an old 401 from the parallel project target read', async () => {
        await start('target')
        localStorage.setItem('auth_token', 'synthetic-b')
        finish(new Response(null, { status: 401 }))
        await vi.advanceTimersByTimeAsync(5000)
        expect(localStorage.getItem('auth_token')).toBe('synthetic-b')
      })
    }

    if (page !== 'refresh') {
      it.each([200, 401])('discards a late advance %i before reading another turn', async status => {
        await start('advance')
        button()!.click()
        localStorage.setItem('auth_token', 'synthetic-b')
        finish(status === 401 ? new Response(null, { status }) : ok({ changed: true }))
        await vi.advanceTimersByTimeAsync(5000)
        expect(localStorage.getItem('auth_token')).toBe('synthetic-b')
        expect(reads).toEqual(['handoff', 'main'])
      })
    }

    for (const stage of ['handoff', 'main'] as const) {
      it.each([200, 401])(`drops a late ${stage} %i after an account change`, async status => {
        await start(stage)
        localStorage.setItem('auth_token', 'synthetic-b')
        finish(status === 401 ? new Response(null, { status }) : stage === 'handoff' ? turn() : answer(1))
        await vi.advanceTimersByTimeAsync(5000)
        expect(localStorage.getItem('auth_token')).toBe('synthetic-b')
        expect(reads).toEqual(stage === 'handoff' ? ['handoff'] : ['handoff', 'main'])
        if (page === 'refresh') expect(root.querySelector('[data-testid="stock-prep-project-board-pending"]')).toBeNull()
        else expect(shown()).toBeNull()
      })
    }
  })
}
