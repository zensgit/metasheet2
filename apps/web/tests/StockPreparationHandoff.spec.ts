import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createApp, nextTick, ref, type App as VueApp, type Component } from 'vue'
import StockPrepRowHandoffs from '../src/multitable/components/StockPrepRowHandoffs.vue'
import type { HandoffBatch, HandoffRow } from '../src/multitable/api/stock-prep-row-handoffs'
import type { MultitableApiClient } from '../src/multitable/api/client'

// 通知下一步 — the light multi-person handoff on the confirmation-queue workbench.
//
// WHAT THIS SUITE IS FOR. Several people each fill their own fields on a project's prep rows, in
// order. Whoever finishes presses 通知下一步; the turn moves on one notch and the group chat is told
// who is up. The last step additionally tells 仓库/采购.
//
// THE CONTROL IS A TURN SIGNAL, NOT A GUARD — the server re-checks the caller is the current handler
// and answers 403 regardless of what the template rendered. That is precisely why this file has to
// exist rather than leaning on the F-04 permission matrix: `handoff.read`/`handoff.advance` carry
// `control: null` in the shared manifest because their visibility is gated on RUNTIME TURN STATE as
// well as on permission, so "rendered == granted" is FALSE for them by design (a permitted principal
// who is not whose-turn-it-is correctly sees nothing). F-04 would red for a correct UI. The ten
// witnesses below cover what F-04 cannot:
//
//   H-01 not the current handler ⇒ no button, even holding read+operate
//   H-02 current handler + read+operate ⇒ button
//   H-03 read-only ⇒ no button, even when it IS their turn
//   H-04 a deployment with no chain configured ⇒ no button and no status line
//   H-05 a successful advance speaks a sentence, not an enum
//   H-06 an idempotent replay reads as a replay, not as an error
//   H-07 403 NOT_CURRENT_HANDLER renders its plain sentence, code subordinate
//   H-08 notifyOutcome 'failed' says the turn MOVED and the message did NOT go out
//   H-09 the terminal step's label names 仓库/采购
//   H-10 a rejected status read leaves the queue working and the control gone (fail soft)

const h = vi.hoisted(() => ({
  locale: 'zh-CN' as string,
  permissions: [] as string[],
  roles: [] as string[],
  apiFetch: vi.fn(),
}))

vi.mock('../src/composables/useLocale', () => ({
  useLocale: () => ({
    locale: ref(h.locale),
    isZh: ref(h.locale === 'zh-CN'),
    setLocale: vi.fn(),
  }),
}))

// The REAL `useAuth().hasPermission` semantics over an injectable snapshot, reproduced verbatim from
// stockPrepPermissionMatrix.spec.ts rather than stubbed to a constant: the operate tier is a
// CONJUNCTION (operate AND read), and H-03's whole point is that a read-only principal fails it.
// A constant probe would make that witness vacuous.
function realHasPermission(required: string): boolean {
  const normalized = String(required || '').trim()
  if (!normalized) return true
  const isAdmin = h.roles.includes('admin')
    || h.permissions.includes('*:*')
    || h.permissions.includes('admin:all')
  if (isAdmin || h.roles.includes('admin')) return true
  if (h.permissions.includes(normalized) || h.permissions.includes('*:*')) return true
  const [resource, action] = normalized.split(':')
  if (!resource || !action) return false
  if (h.permissions.includes(`${resource}:*`)) return true
  if (h.permissions.includes(`${resource}:admin`) && action !== 'admin') return true
  if (action === 'read' && h.permissions.includes(`${resource}:write`)) return true
  return false
}

vi.mock('../src/composables/useAuth', () => ({
  useAuth: () => ({
    hasPermission: (permission: string) => realHasPermission(permission),
    hasAdminAccess: () => h.roles.includes('admin'),
    getAccessSnapshot: () => ({ isAdmin: h.roles.includes('admin'), roles: h.roles, permissions: h.permissions }),
  }),
}))

// The network is mocked at the SAME boundary stockPreparationConfirmationQueue.spec.ts uses —
// `apiFetch` in utils/api — so the real confirmationQueue.ts client (its URL building, its envelope
// parsing and its error clamping) is under test rather than stubbed out from underneath.
vi.mock('../src/utils/api', async () => {
  const actual = await vi.importActual<typeof import('../src/utils/api')>('../src/utils/api')
  return { ...actual, apiFetch: h.apiFetch }
})

import {
  STOCK_PREP_ADMIN,
  STOCK_PREP_OPERATE,
  STOCK_PREP_READ,
  STOCK_PREP_WORKBENCH_CAPABILITIES,
} from '../src/services/integration/stockPreparation/workbenchAccess'
import {
  STOCK_PREP_ERROR_PLAIN,
  STOCK_PREP_HANDOFF_OUTCOME_PLAIN,
  STOCK_PREP_HANDOFF_STEP_PLAIN,
} from '../src/services/integration/stockPreparation/plainLanguage'
import StockPreparationConfirmationQueueView from '../src/components/integration/stockPreparation/StockPreparationConfirmationQueueView.vue'

const SCOPE = { tenantId: 'tenant-a', workspaceId: 'workspace-default' }
const PROJECT_NO = '200000006'

const ADVANCE_PATH = '/stock-preparation/handoff/advance'
const HANDOFF_PATH = '/stock-preparation/handoff'

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status })
}

/** One pending decision, values-free — enough for the queue to be POPULATED, which H-10 leans on. */
function queuePayload(): Record<string, unknown> {
  return {
    rowCount: 1,
    byStatus: { pending: 1 },
    byResolutionAction: {},
    parkedCount: 0,
    rows: [{
      decisionId: 'decision_1',
      conflictType: 'duplicate_expanded_key',
      status: 'pending',
      resolutionAction: null,
      inputFingerprint: 'sha16:0123456789abcdef',
      sourceRevisionPresent: true,
      confirmedByPresent: false,
      confirmedAtPresent: false,
      notesPresent: false,
      resolvedValuePresent: false,
      resolvedAuxValuePresent: false,
    }],
  }
}

/** The GET /handoff shape. Values-free: step keys, indices, booleans and a handler COUNT. */
function handoffStatus(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    configured: true,
    projectNo: PROJECT_NO,
    expectedTargetId: 'syn-registration',
    steps: [
      { key: 'prep_entry', order: 0, handlerCount: 1 },
      { key: 'process', order: 1, handlerCount: 2 },
      { key: 'final_review', order: 2, handlerCount: 1 },
    ],
    stepCount: 3,
    stepIndex: 0,
    currentStepKey: 'prep_entry',
    terminal: false,
    completed: false,
    isCurrentHandler: true,
    notifiedStepIndex: null,
    notificationsConfigured: true,
    // J1: the server decides both of these — it holds the monotonic claim column and the rosters.
    resendableStepKey: null,
    lostStepKeys: [],
    ...overrides,
  }
}

/** The contract's inert answer: a deployment that has never set a chain up. Still a 200. */
function handoffNotConfigured(): Record<string, unknown> {
  return {
    configured: false,
    projectNo: PROJECT_NO,
    steps: [],
    stepCount: 0,
    stepIndex: null,
    currentStepKey: null,
    terminal: false,
    completed: false,
    isCurrentHandler: false,
    notifiedStepIndex: null,
  }
}

function advanceResult(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    projectNo: PROJECT_NO,
    fromStepKey: 'prep_entry',
    currentStepKey: 'process',
    stepIndex: 1,
    stepCount: 3,
    changed: true,
    terminal: false,
    notified: true,
    notifyOutcome: 'sent',
    // G1: the route reports whether THIS request completed a hop whose notification was still owed.
    resumed: false,
    ...overrides,
  }
}

interface ServeConfig {
  /** Called once per GET /handoff, in order; the LAST entry serves every further call. */
  handoff?: Array<() => Response | Promise<Response>>
  advance?: () => Response | Promise<Response>
}

/**
 * J1: what the page actually POSTED. The resend invitation promises that pressing the button sends
 * the OWED hop's notice, and the only way that promise is checkable is by reading `fromStepKey` off
 * the wire — a click that advanced the current step instead would push the monotonic claim past the
 * owed hop and lose it, while looking identical on screen.
 */
function lastAdvanceBody(): Record<string, unknown> | null {
  const calls = (h.apiFetch as unknown as { mock: { calls: unknown[][] } }).mock.calls
  for (let i = calls.length - 1; i >= 0; i -= 1) {
    const [url, options] = calls[i] as [string, { body?: unknown } | undefined]
    if (!String(url).includes(ADVANCE_PATH)) continue
    const body = options && options.body
    if (typeof body === 'string') return JSON.parse(body)
    return (body as Record<string, unknown>) ?? null
  }
  return null
}

function serve(config: ServeConfig): void {
  let handoffCall = 0
  h.apiFetch.mockImplementation(async (url: string) => {
    const target = String(url)
    if (target.includes(ADVANCE_PATH)) {
      if (!config.advance) throw new Error(`unexpected advance call: ${target}`)
      return config.advance()
    }
    if (target.includes(HANDOFF_PATH)) {
      const steps = config.handoff ?? [() => json({ ok: true, data: handoffStatus() })]
      const step = steps[Math.min(handoffCall, steps.length - 1)]
      handoffCall += 1
      return step()
    }
    return json({ ok: true, data: queuePayload() })
  })
}

/** Drain the pending fetch/microtask chain and the Vue render queue. */
async function flush(): Promise<void> {
  for (let turn = 0; turn < 5; turn += 1) {
    await new Promise((done) => { setTimeout(done, 0) })
    await nextTick()
  }
}

describe('通知下一步 — the multi-person handoff on the confirmation queue', () => {
  let app: VueApp | null = null
  let container: HTMLDivElement | null = null

  beforeEach(() => {
    h.locale = 'zh-CN'
    h.roles = []
    h.permissions = []
    h.apiFetch.mockReset()
    serve({})
    container = document.createElement('div')
    document.body.appendChild(container)
  })

  afterEach(() => {
    if (app) app.unmount()
    if (container) container.remove()
    app = null
    container = null
    vi.clearAllMocks()
  })

  function asActor(permissions: string[]): void {
    h.roles = []
    h.permissions = [...permissions]
  }

  /**
   * Mount and drive the view to its LOADED state. The turn signal rides the queue refresh — this
   * view has no watcher and no onMounted, it loads when the operator presses 刷新列表 — so pressing
   * refresh is what makes the handoff status known, exactly as it is in the app.
   */
  async function render(): Promise<HTMLElement> {
    app = createApp(StockPreparationConfirmationQueueView as Component, { scope: SCOPE, projectNo: PROJECT_NO })
    app.mount(container!)
    await nextTick()
    await pressRefresh()
    return container!
  }

  async function pressRefresh(): Promise<void> {
    const refresh = container!.querySelector('[data-testid="stock-prep-confirmation-queue-refresh"]') as HTMLButtonElement | null
    expect(refresh, 'the queue refresh control must exist — every actor in this suite holds stock-prep:read').not.toBeNull()
    refresh!.click()
    await flush()
  }

  function advanceButton(): HTMLButtonElement | null {
    return container!.querySelector('[data-testid="stock-prep-handoff-advance"]') as HTMLButtonElement | null
  }

  function statusLine(): HTMLElement | null {
    return container!.querySelector('[data-testid="stock-prep-handoff-status"]') as HTMLElement | null
  }

  function noticeLine(): HTMLElement | null {
    return container!.querySelector('[data-testid="stock-prep-handoff-notice"]') as HTMLElement | null
  }

  function errorLine(): HTMLElement | null {
    return container!.querySelector('[data-testid="stock-prep-confirmation-error"]') as HTMLElement | null
  }

  function rowCount(): number {
    return container!.querySelectorAll('[data-testid="stock-prep-confirmation-row"]').length
  }

  // ---------------------------------------------------------------------------
  // The manifest pair the F-04 matrix cannot measure
  // ---------------------------------------------------------------------------

  it('H-00: the two handoff capabilities are in the shared manifest with control: null (F-04 cannot measure a runtime-gated control)', () => {
    const read = STOCK_PREP_WORKBENCH_CAPABILITIES.find((capability) => capability.capability === 'handoff.read')
    const advance = STOCK_PREP_WORKBENCH_CAPABILITIES.find((capability) => capability.capability === 'handoff.advance')
    expect(read).toBeDefined()
    expect(advance).toBeDefined()
    expect(read).toMatchObject({
      code: STOCK_PREP_READ,
      method: 'GET',
      path: '/api/integration/stock-preparation/handoff',
      control: null,
    })
    expect(advance).toMatchObject({
      code: STOCK_PREP_OPERATE,
      method: 'POST',
      path: '/api/integration/stock-preparation/handoff/advance',
      control: null,
    })
  })

  // ---------------------------------------------------------------------------
  // H-01 .. H-04 — who sees the button
  // ---------------------------------------------------------------------------

  it('H-01: the button is ABSENT when it is not the caller’s turn, even holding stock-prep read+operate', async () => {
    asActor([STOCK_PREP_READ, STOCK_PREP_OPERATE])
    serve({ handoff: [() => json({ ok: true, data: handoffStatus({ isCurrentHandler: false, currentStepKey: 'process', stepIndex: 1 }) })] })
    await render()

    // Positive control: the status DID load and the chain IS configured, so the absence below is the
    // turn state at work and not an unloaded page.
    expect(statusLine(), 'the status line must render for anyone who can read the turn').not.toBeNull()
    expect(statusLine()!.textContent).toContain(STOCK_PREP_HANDOFF_STEP_PLAIN.process.zh)

    expect(advanceButton(), 'a permitted principal who is not the current handler must see no button').toBeNull()
  })

  it('H-02: the button is PRESENT when it IS the caller’s turn and they hold read+operate', async () => {
    asActor([STOCK_PREP_READ, STOCK_PREP_OPERATE])
    serve({ handoff: [() => json({ ok: true, data: handoffStatus() })] })
    await render()

    const button = advanceButton()
    expect(button).not.toBeNull()
    expect(button!.textContent).toContain('通知下一步')
    expect(statusLine()!.textContent).toContain(STOCK_PREP_HANDOFF_STEP_PLAIN.prep_entry.zh)
  })

  it('reads the project registration before the list on both loads', async () => {
    asActor([STOCK_PREP_READ, STOCK_PREP_OPERATE])
    serve({})
    await render()
    await pressRefresh()
    const reads = h.apiFetch.mock.calls.map(([url]) => String(url))
      .filter(url => url.includes(HANDOFF_PATH) || url.includes('/confirmation-decisions?'))
    expect(reads.map(url => url.includes(HANDOFF_PATH) ? 'turn' : 'list')).toEqual(['turn', 'list', 'turn', 'list'])
  })

  it('H-02b: another number in the box takes the turn and its button away until that project is read', async () => {
    asActor([STOCK_PREP_READ, STOCK_PREP_OPERATE])
    serve({ handoff: [() => json({ ok: true, data: handoffStatus() })] })
    await render()
    const box = container!.querySelector('[data-testid="stock-prep-confirmation-project-input"]') as HTMLInputElement
    const type = async (value: string): Promise<void> => {
      box.value = value
      box.dispatchEvent(new Event('input'))
      await nextTick()
    }
    await type('200000007')
    expect(advanceButton(), 'a press here would pass on a project whose turn nobody has read').toBeNull()
    expect(statusLine()).toBeNull()
    await type(PROJECT_NO)
    expect(advanceButton()).not.toBeNull()
  })

  it('H-02c: a turn passed on while the number changed is known as passed on when the number comes back', async () => {
    asActor([STOCK_PREP_READ, STOCK_PREP_OPERATE])
    let answer: (response: Response) => void = () => {}
    serve({
      handoff: [() => json({ ok: true, data: handoffStatus() }), () => new Promise<Response>((resolve) => { answer = resolve }) as never],
      advance: () => json({ ok: true, data: { status: 'advanced', currentStepKey: 'purchase', notifyOutcome: 'sent' } }),
    })
    await render()
    const box = container!.querySelector('[data-testid="stock-prep-confirmation-project-input"]') as HTMLInputElement
    const type = async (value: string): Promise<void> => {
      box.value = value
      box.dispatchEvent(new Event('input'))
      await nextTick()
    }
    advanceButton()!.click()
    await flush()
    expect(noticeLine()).not.toBeNull()
    await type('200000007')
    expect(noticeLine(), 'what was just passed on is not said of another project').toBeNull()
    answer(json({ ok: true, data: handoffStatus({ isCurrentHandler: false }) }))
    await flush()
    await type(PROJECT_NO)
    expect(statusLine()).not.toBeNull()
    expect(advanceButton(), 'the turn is somebody else\'s now').toBeNull()
  })

  it('H-03: the button is ABSENT for a read-only principal even when it IS their turn', async () => {
    asActor([STOCK_PREP_READ])
    serve({ handoff: [() => json({ ok: true, data: handoffStatus({ isCurrentHandler: true }) })] })
    await render()

    // Positive control again: this actor CAN read the turn, so the status renders...
    expect(statusLine(), 'stock-prep:read alone still reads the turn signal').not.toBeNull()
    // ...and the advance, which is the OPERATE tier (a conjunction of operate AND read), does not.
    expect(advanceButton(), 'stock-prep:read alone must not offer the advance').toBeNull()
  })

  it('H-04: a deployment with NO chain configured renders neither the button nor a status line', async () => {
    asActor([STOCK_PREP_READ, STOCK_PREP_OPERATE])
    serve({ handoff: [() => json({ ok: true, data: handoffNotConfigured() })] })
    await render()

    expect(statusLine(), 'configured:false must render no turn line at all').toBeNull()
    expect(advanceButton(), 'configured:false must render no control').toBeNull()
    // ...and the queue itself is untouched by the feature being inert.
    expect(rowCount()).toBe(1)
  })

  // ---------------------------------------------------------------------------
  // H-05 .. H-08 — what the operator is told afterwards
  // ---------------------------------------------------------------------------

  it.each(['same', 'replacement', 'retry'])('H-05: keeps the receipt after a %s handoff read', async phase => {
    asActor([STOCK_PREP_READ, STOCK_PREP_OPERATE])
    serve({
      handoff: [
        () => json({ ok: true, data: handoffStatus() }),
        ...(phase === 'retry' ? [() => { throw new Error('offline') }] : []),
        () => json({ ok: true, data: handoffStatus(phase === 'same'
          ? { stepIndex: 1, currentStepKey: 'process', isCurrentHandler: false }
          : { expectedTargetId: 'syn-replacement' }) }),
      ],
      advance: () => json({ ok: true, data: advanceResult({ notifyOutcome: 'sent' }) }),
    })
    await render()
    advanceButton()!.click()
    await flush()
    if (phase === 'retry') await pressRefresh()

    const notice = noticeLine()
    expect(notice).not.toBeNull()
    const text = notice!.textContent ?? ''
    expect(text).toContain(STOCK_PREP_HANDOFF_OUTCOME_PLAIN.sent.zh)
    // The enum is present but SUBORDINATE — inside a <code>, never the whole of the message.
    expect(text.trim()).not.toBe('sent')
    expect(notice!.querySelector('code')?.textContent).toBe('sent')
    expect(errorLine(), 'a successful advance is not an error').toBeNull()

    if (phase === 'same') {
      expect(statusLine()!.textContent).toContain(STOCK_PREP_HANDOFF_STEP_PLAIN.process.zh)
    } else {
      expect(statusLine()).toBeNull()
      expect(container!.textContent).toContain('重新打开项目')
      await pressRefresh()
      expect(h.apiFetch.mock.calls.filter(([url]) => String(url).includes(ADVANCE_PATH))).toHaveLength(1)
    }
    expect(advanceButton()).toBeNull()
  })

  it('H-06: an idempotent replay (changed: false) reads as a replay, not as an error', async () => {
    asActor([STOCK_PREP_READ, STOCK_PREP_OPERATE])
    serve({
      handoff: [() => json({ ok: true, data: handoffStatus() })],
      advance: () => json({ ok: true, data: advanceResult({ changed: false, notified: false, notifyOutcome: 'skipped' }) }),
    })
    await render()
    advanceButton()!.click()
    await flush()

    const notice = noticeLine()
    expect(notice).not.toBeNull()
    expect(notice!.textContent).toContain('这一步之前已经交接过了,没有重复通知。')
    expect(errorLine(), 'a replay is not a failure and must not render as one').toBeNull()
  })

  it('H-07: a 403 NOT_CURRENT_HANDLER renders its plain sentence, with the code kept subordinate', async () => {
    asActor([STOCK_PREP_READ, STOCK_PREP_OPERATE])
    serve({
      handoff: [() => json({ ok: true, data: handoffStatus() })],
      advance: () => json({
        ok: false,
        error: { code: 'STOCK_PREPARATION_HANDOFF_NOT_CURRENT_HANDLER', message: 'not the current handler', details: {} },
      }, 403),
    })
    await render()
    advanceButton()!.click()
    await flush()

    const error = errorLine()
    expect(error).not.toBeNull()
    const text = error!.textContent ?? ''
    expect(text).toContain(STOCK_PREP_ERROR_PLAIN.STOCK_PREPARATION_HANDOFF_NOT_CURRENT_HANDLER.zh)
    expect(text).toContain('现在不是您这一步')
    // The code a person quotes when asking us for help — present, and subordinate to the sentence.
    expect(error!.querySelector('code')?.textContent).toBe('STOCK_PREPARATION_HANDOFF_NOT_CURRENT_HANDLER')
    expect(noticeLine(), 'a refused advance must not also claim a handoff happened').toBeNull()
  })

  it('H-07b: a 409 TARGET_TENANT_MISMATCH (the tenant wall) renders its own sentence and never invites a retry', async () => {
    asActor([STOCK_PREP_READ, STOCK_PREP_OPERATE])
    serve({
      handoff: [() => json({ ok: true, data: handoffStatus() })],
      advance: () => json({
        ok: false,
        error: { code: 'STOCK_PREPARATION_HANDOFF_TARGET_TENANT_MISMATCH', message: 'target not owned', details: {} },
      }, 409),
    })
    await render()
    advanceButton()!.click()
    await flush()

    const error = errorLine()
    expect(error).not.toBeNull()
    const text = error!.textContent ?? ''
    // What the operator reads, asserted FIRST and as literals: without its own row this code fell
    // through to the generic write sentence, and these are the lines that name that failure.
    expect(text, 'retrying cannot change a tenant-wall refusal').not.toContain('过一会儿再点一次')
    expect(text, 'not the generic write fallback either').not.toContain('这一步没有保存成功')
    expect(text).toContain('不属于您的工厂')
    expect(text).toContain('管理员')
    expect(text).toContain('体检：这套部署缺什么')
    expect(text).toContain(STOCK_PREP_ERROR_PLAIN.STOCK_PREPARATION_HANDOFF_TARGET_TENANT_MISMATCH?.zh ?? '<no row>')
    expect(error!.querySelector('code')?.textContent).toBe('STOCK_PREPARATION_HANDOFF_TARGET_TENANT_MISMATCH')
    expect(noticeLine(), 'a refused advance must not also claim a handoff happened').toBeNull()
  })

  it('H-08: notifyOutcome "failed" says the turn DID move and the message did NOT go out', async () => {
    asActor([STOCK_PREP_READ, STOCK_PREP_OPERATE])
    serve({
      handoff: [
        () => json({ ok: true, data: handoffStatus() }),
        () => json({ ok: true, data: handoffStatus({ stepIndex: 1, currentStepKey: 'process', isCurrentHandler: false }) }),
      ],
      advance: () => json({ ok: true, data: advanceResult({ notified: false, notifyOutcome: 'failed' }) }),
    })
    await render()
    advanceButton()!.click()
    await flush()

    const text = noticeLine()?.textContent ?? ''
    // BOTH halves, specifically. "通知失败" alone would read as "the handoff did not happen" and the
    // operator would press the button again; the honest sentence has to separate the two facts.
    expect(text).toContain('已经交给下一步了')
    expect(text).toContain('群里的消息没有发出去')
    expect(text).toContain('请您自己跟下一位说一声')
    expect(text).not.toBe('failed')
  })

  // ---------------------------------------------------------------------------
  // H-09 the last step, H-10 fail-soft
  // ---------------------------------------------------------------------------

  it('H-09: the terminal step’s label names 仓库/采购, not "the next person"', async () => {
    asActor([STOCK_PREP_READ, STOCK_PREP_OPERATE])
    serve({
      handoff: [() => json({
        ok: true,
        data: handoffStatus({ stepIndex: 2, currentStepKey: 'final_review', terminal: true }),
      })],
    })
    await render()

    const label = advanceButton()?.textContent ?? ''
    expect(label).toContain('仓库')
    expect(label).toContain('采购')
    expect(label).not.toContain('通知下一步')
  })

  it('H-10: a REJECTED handoff read leaves the queue working and the control gone (fail soft)', async () => {
    asActor([STOCK_PREP_READ, STOCK_PREP_OPERATE])

    // (a) The very first read blows up — a backend that predates this route, or a bad minute.
    serve({ handoff: [() => { throw new Error('handoff endpoint exploded') }] })
    await render()
    expect(rowCount(), 'the only page a floor operator has must keep working').toBe(1)
    expect(container!.querySelector('[data-testid="stock-prep-confirmation-counts"]')).not.toBeNull()
    expect(statusLine()).toBeNull()
    expect(advanceButton()).toBeNull()
    expect(errorLine(), 'an absent turn signal is not a queue error').toBeNull()

    // (b) ...and a read that fails AFTER a good one resets to inert rather than leaving a stale
    // control on screen that the operator would press against state nobody can vouch for.
    serve({
      handoff: [
        () => json({ ok: true, data: handoffStatus() }),
        () => { throw new Error('handoff endpoint exploded') },
      ],
    })
    await pressRefresh()
    expect(advanceButton(), 'the good read must render the control').not.toBeNull()
    await pressRefresh()
    expect(advanceButton(), 'the failed re-read must clear it, not keep the stale one').toBeNull()
    expect(statusLine()).toBeNull()
    expect(rowCount()).toBe(1)
  })

  // ---------------------------------------------------------------------------
  // The request the advance actually sends
  // ---------------------------------------------------------------------------

  it('H-11: the advance POSTs the registration from the cursor with the step', async () => {
    asActor([STOCK_PREP_READ, STOCK_PREP_OPERATE])
    serve({
      handoff: [() => json({ ok: true, data: handoffStatus() })],
      advance: () => json({ ok: true, data: advanceResult() }),
    })
    await render()
    advanceButton()!.click()
    await flush()

    const call = h.apiFetch.mock.calls.find(([url]) => String(url).includes(ADVANCE_PATH))
    expect(call).toBeDefined()
    const options = call![1] as { method?: string; body?: string }
    expect(options.method).toBe('POST')
    const body = JSON.parse(String(options.body)) as Record<string, unknown>
    expect(Object.keys(body).sort()).toEqual(['expectedTargetId', 'fromStepKey', 'projectNo', 'tenantId', 'workspaceId'])
    expect(body.expectedTargetId).toBe('syn-registration')
    expect(body.projectNo).toBe(PROJECT_NO)
    expect(body.fromStepKey).toBe('prep_entry')

    // ...and the read is a plain GET whose query is separated from the path by "?" (the O1 bug).
    const readCall = h.apiFetch.mock.calls.find(([url]) => {
      const target = String(url)
      return target.includes(HANDOFF_PATH) && !target.includes(ADVANCE_PATH)
    })
    expect(String(readCall![0])).toContain('/api/integration/stock-preparation/handoff?')
    expect(String(readCall![0])).toContain(`projectNo=${PROJECT_NO}`)
    const readOptions = readCall![1] as RequestInit | undefined
    expect([readOptions?.method, readOptions?.body]).toEqual([undefined, undefined])
  })

  /**
   * P3 pin. H-11 above asserts `fromStepKey === 'prep_entry'` — which is also the FIXTURE DEFAULT,
   * so a regression that hard-coded the first step (or read `steps[0].key`) would sail past it. The
   * whole compare-and-set story depends on this being the step the SERVER currently holds: send the
   * wrong one and the server answers 409 STEP_MISMATCH for a click that was perfectly legitimate,
   * or — worse, if the chain happened to be there — advances a step the operator was not on.
   * So: drive the view at a chain that is at `process`, and require the body to say `process`.
   */
  it('H-14: the advance sends the CURRENT step key, not a constant that happens to match', async () => {
    asActor([STOCK_PREP_READ, STOCK_PREP_OPERATE])
    serve({
      handoff: [() => json({
        ok: true,
        data: handoffStatus({ stepIndex: 1, currentStepKey: 'process', isCurrentHandler: true }),
      })],
      advance: () => json({ ok: true, data: advanceResult({ fromStepKey: 'process' }) }),
    })
    await render()
    advanceButton()!.click()
    await flush()

    const call = h.apiFetch.mock.calls.find(([url]) => String(url).includes(ADVANCE_PATH))
    expect(call, 'the advance was actually POSTed').toBeDefined()
    const body = JSON.parse(String((call![1] as { body?: string }).body)) as Record<string, unknown>
    expect(body.fromStepKey).toBe('process')
  })

  it('H-13: a COMPLETED chain says so in words and offers no further advance', async () => {
    asActor([STOCK_PREP_READ, STOCK_PREP_OPERATE])
    serve({
      handoff: [() => json({
        ok: true,
        // The contract's end state: past the last step. `isCurrentHandler` stays true here on
        // purpose — the ONLY thing withholding the button must be `completed`.
        data: handoffStatus({
          stepIndex: 2,
          currentStepKey: 'final_review',
          terminal: true,
          completed: true,
          isCurrentHandler: true,
        }),
      })],
    })
    await render()

    expect(statusLine()!.textContent).toContain('这个项目的备料接力已经走完。')
    expect(advanceButton(), 'a finished chain must not offer another advance').toBeNull()
  })

  it('H-12: a workbench admin (stock-prep:admin) satisfies both tiers and sees the control on their turn', async () => {
    asActor([STOCK_PREP_ADMIN])
    serve({ handoff: [() => json({ ok: true, data: handoffStatus() })] })
    await render()
    expect(advanceButton()).not.toBeNull()
  })

  // ── G1 (round-2 C0): the RESUME cross product ────────────────────────────────────────────────
  //
  // RC1 made a state the API could not produce before: a request that is BOTH a replay
  // (`changed: false`) AND the one that takes the at-most-once claim and dispatches. The notice used
  // `changed` as its discriminator and short-circuited on `changed === false`, so an operator whose
  // resend had just FAILED — or half-failed across 仓库/采购 — was told in words that nothing needed
  // sending, and the group that missed the notice was never chased. The claim is spent by then, so no
  // further click can ever resend it: being told the wrong thing here is terminal.
  //
  // The discriminator is `notifyOutcome`. `changed` only decides whether the turn moved.

  it('H-14 (G1): a resume whose send FAILED says the message did not go out, not "nothing to do"', async () => {
    asActor([STOCK_PREP_READ, STOCK_PREP_OPERATE])
    serve({
      handoff: [() => json({ ok: true, data: handoffStatus() })],
      advance: () => json({
        ok: true,
        data: advanceResult({ changed: false, notified: false, notifyOutcome: 'failed', resumed: true }),
      }),
    })
    await render()
    advanceButton()!.click()
    await flush()

    const text = noticeLine()?.textContent ?? ''
    expect(text).toContain('群里的消息没有发出去')
    expect(text).toContain('请您自己跟下一位说一声')
    expect(text, 'a failed send must never read as "nobody needed telling"').not.toContain('没有重复通知')
    expect(text).not.toContain('补发了')
    expect(errorLine(), 'the turn did move; this is a notice, not an error').toBeNull()
  })

  it('H-15 (G1): a resume whose terminal fan-out half-failed says one group was missed', async () => {
    asActor([STOCK_PREP_READ, STOCK_PREP_OPERATE])
    serve({
      handoff: [() => json({ ok: true, data: handoffStatus() })],
      advance: () => json({
        ok: true,
        data: advanceResult({ changed: false, terminal: true, notified: false, notifyOutcome: 'partial', resumed: true }),
      }),
    })
    await render()
    advanceButton()!.click()
    await flush()

    const text = noticeLine()?.textContent ?? ''
    expect(text).toContain(STOCK_PREP_HANDOFF_OUTCOME_PLAIN.partial.zh)
    expect(text).not.toContain('补发了')
    expect(text).not.toContain('没有重复通知')
  })

  it('H-16 (G1): a resume that SUCCEEDED says the owed notice went out now', async () => {
    asActor([STOCK_PREP_READ, STOCK_PREP_OPERATE])
    serve({
      handoff: [() => json({ ok: true, data: handoffStatus() })],
      advance: () => json({
        ok: true,
        // `resumed: true` is the route's committed verdict: this click found the hop already moved,
        // the notification still owed, and took the claim.
        data: advanceResult({ changed: false, notified: true, notifyOutcome: 'sent', resumed: true }),
      }),
    })
    await render()
    advanceButton()!.click()
    await flush()

    const text = noticeLine()?.textContent ?? ''
    expect(text, 'the operator must not be told nothing was sent when this click is what sent it').not.toContain('没有重复通知')
    expect(text).toContain('之前没发出去的通知')
    expect(noticeLine()!.querySelector('code')?.textContent).toBe('sent')
  })

  it('H-17 (G1): a plain replay (nothing owed) still reads as a replay', async () => {
    // The corner H-06 pins, restated here so the new discriminator cannot swallow it: `skipped` and
    // `not_configured` on a `changed:false` request really are "nothing needed sending".
    asActor([STOCK_PREP_READ, STOCK_PREP_OPERATE])
    for (const outcome of ['skipped', 'not_configured']) {
      serve({
        handoff: [() => json({ ok: true, data: handoffStatus() })],
        advance: () => json({
          ok: true,
          data: advanceResult({ changed: false, notified: false, notifyOutcome: outcome, resumed: false }),
        }),
      })
      await render()
      advanceButton()!.click()
      await flush()
      expect(noticeLine()?.textContent ?? '', `outcome ${outcome}`).toContain('这一步之前已经交接过了')
    }
  })

  // ── G6 (round-2 C4): the workbench can SEE a hop whose notice was lost ───────────────────────
  //
  // The claim is monotonic, so once a later hop is claimed an earlier owed one can never be sent.
  // RC1's recovery ("press the button again") is real but narrow: it needs the SAME handler, before
  // the chain moves on. When it does move on, the ping is simply gone — and until now nothing on the
  // screen said so. The status read already carries `notifiedStepIndex`; the page now reads it.
  it('H-18 (J1): a hop whose notice can never be sent is named, from the trail', async () => {
    // RE-SEEDED. The G6 version hand-fed {stepIndex:2, notifiedStepIndex:0} and called it "the gap";
    // that is the state where the TAIL hop is unclaimed — precisely the one the same handler's next
    // click still fixes. The state the server actually reports as lost carries the step KEYS, read
    // back from the notification_lost audit rows, because the monotonic column cannot express an
    // interior gap at all.
    asActor([STOCK_PREP_READ, STOCK_PREP_OPERATE])
    serve({
      handoff: [() => json({
        ok: true,
        data: handoffStatus({
          stepIndex: 2,
          currentStepKey: 'final_review',
          isCurrentHandler: false,
          notifiedStepIndex: 1,
          notificationsConfigured: true,
          lostStepKeys: ['prep_entry'],
        }),
      })],
    })
    await render()
    const gap = document.querySelector('[data-testid="stock-prep-handoff-notification-gap"]')
    expect(gap, 'a hop whose notice can never be sent must be visible on the page').not.toBeNull()
    expect(gap!.textContent).toContain('没发出去')
    expect(gap!.textContent).toContain('不能补发')
    // Named, not counted — the operator has to know WHICH step to go and confirm in person.
    expect(gap!.textContent).toContain(STOCK_PREP_HANDOFF_STEP_PLAIN.prep_entry.zh)
    // And it must not also invite a click that cannot help.
    expect(document.querySelector('[data-testid="stock-prep-handoff-notification-resendable"]')).toBeNull()
  })

  it('H-19 (J1): the STILL-SENDABLE hop invites the click instead of discouraging it', async () => {
    // This is the state the old banner fired on, telling the operator it could never be resent —
    // copy that discourages the one action that fixes it. It is an invitation now, and the button it
    // names is on screen even though the turn has moved past this caller.
    asActor([STOCK_PREP_READ, STOCK_PREP_OPERATE])
    serve({
      handoff: [() => json({
        ok: true,
        data: handoffStatus({
          stepIndex: 1,
          currentStepKey: 'process',
          isCurrentHandler: false,
          notifiedStepIndex: null,
          notificationsConfigured: true,
          resendableStepKey: 'prep_entry',
          expectedTargetId: 'syn-resend',
        }),
      })],
      advance: () => json({
        ok: true,
        data: advanceResult({ changed: false, notified: true, notifyOutcome: 'sent', resumed: true }),
      }),
    })
    await render()
    const invite = document.querySelector('[data-testid="stock-prep-handoff-notification-resendable"]')
    expect(invite, 'the owed notice must be surfaced as something the operator can still fix').not.toBeNull()
    expect(invite!.textContent).toContain('再点一次')
    expect(document.querySelector('[data-testid="stock-prep-handoff-notification-gap"]')).toBeNull()

    // The invitation names a button, so the button must be there — and pressing it must resend THAT
    // hop, not advance the current one.
    const button = advanceButton()
    expect(button, 'the invitation is only honest if the control it names is rendered').not.toBeNull()
    button!.click()
    await flush()
    expect(lastAdvanceBody()).toMatchObject({ fromStepKey: 'prep_entry', expectedTargetId: 'syn-resend' })
    expect(noticeLine()?.textContent ?? '').toContain('之前没发出去的通知')
  })

  it('H-20 (J1): a turn-state-only deployment shows neither banner', async () => {
    asActor([STOCK_PREP_READ, STOCK_PREP_OPERATE])
    serve({
      handoff: [() => json({
        ok: true,
        data: handoffStatus({
          stepIndex: 2,
          currentStepKey: 'final_review',
          isCurrentHandler: false,
          notifiedStepIndex: null,
          notificationsConfigured: false,
        }),
      })],
    })
    await render()
    expect(document.querySelector('[data-testid="stock-prep-handoff-notification-gap"]')).toBeNull()
    expect(document.querySelector('[data-testid="stock-prep-handoff-notification-resendable"]')).toBeNull()
  })

  it('H-21 (J2): a resume that took the claim never reads as "nothing needed sending"', async () => {
    // The G1 fix keyed off `attempted` (sent/partial/failed) alone, which left one outcome reaching
    // the replay sentence on a click that had just spent the hop's one chance to be announced.
    asActor([STOCK_PREP_READ, STOCK_PREP_OPERATE])
    serve({
      handoff: [() => json({ ok: true, data: handoffStatus() })],
      advance: () => json({
        ok: true,
        data: advanceResult({ changed: false, notified: false, notifyOutcome: 'no_destination', resumed: true }),
      }),
    })
    await render()
    advanceButton()!.click()
    await flush()
    expect(noticeLine()?.textContent ?? '').not.toContain('没有重复通知')
  })

  it('H-22 (J2): a configured chain with no destination does not blame the admin', async () => {
    // A legal turn-state-only chain used to be shown the unconfigured-deployment copy — telling the
    // operator an admin must set the chain up, on a screen whose button only renders because it IS.
    asActor([STOCK_PREP_READ, STOCK_PREP_OPERATE])
    serve({
      handoff: [() => json({ ok: true, data: handoffStatus({ notificationsConfigured: false }) })],
      advance: () => json({
        ok: true,
        data: advanceResult({ notified: false, notifyOutcome: 'no_destination' }),
      }),
    })
    await render()
    advanceButton()!.click()
    await flush()
    const text = noticeLine()?.textContent ?? ''
    expect(text).toContain(STOCK_PREP_HANDOFF_OUTCOME_PLAIN.no_destination.zh)
    expect(text, 'the chain IS configured; only the destination is absent').not.toContain('还没有配置备料接力的步骤')
  })

})

describe('material row handoffs', () => {
  let app: VueApp<Element>
  let root: HTMLDivElement
  const row = (id: string): HandoffRow => ({
    recordId: id, displayName: '物料 ' + id, missing: false, status: 'active', version: 2, recordVersion: 7,
    canHandle: true, canWithdraw: false, canCorrect: false, canVoid: false, correctableSteps: [],
    editableFields: [{ id: 'quantity', type: 'number', name: '数量', value: 4 }],
    steps: [{ stepKey: 'procurement', status: 'pending', result: null }], audit: [],
  })
  const batch = (rows: HandoffRow[]): HandoffBatch => ({
    id: 'batch-1', sheetId: 'sheet', projectNo: 'QA', stepKey: 'procurement', version: 3,
    status: 'open', rows, canComplete: false, notification: { status: 'sent', stepKey: 'procurement' },
  })
  function client(detail: HandoffBatch) {
    return {
      listStockPrepHandoffs: vi.fn().mockResolvedValue({ available: true, canCreate: true, batches: [] }),
      getStockPrepHandoff: vi.fn().mockResolvedValue(detail), createStockPrepHandoff: vi.fn().mockResolvedValue(detail),
      updateStockPrepHandoffRow: vi.fn().mockResolvedValue(detail), completeStockPrepHandoff: vi.fn().mockResolvedValue(detail),
      retryStockPrepFlow: vi.fn().mockResolvedValue(detail),
    }
  }
  async function render(api: ReturnType<typeof client>, initialBatchId = '') {
    root = document.createElement('div')
    document.body.appendChild(root)
    app = createApp(StockPrepRowHandoffs, { sheetId: 'sheet', initialBatchId, isZh: true,
      selectedIds: ['one', 'three', 'eight'], labels: { three: '测试件' }, client: api as unknown as MultitableApiClient })
    app.mount(root)
    await flush()
  }
  function button(label: string) {
    const hit = [...root.querySelectorAll('button')].find(x => x.textContent?.trim() === label)
    expect(hit, label).toBeTruthy()
    return hit!
  }
  afterEach(() => { app?.unmount(); root?.remove() })

  it('confirms stable selected IDs and reuses the same operation ID after a lost response', async () => {
    const api = client(batch([row('one'), row('three'), row('eight')]))
    api.createStockPrepHandoff.mockRejectedValueOnce(new TypeError('network'))
    await render(api)
    button('交接选中行 (3)').click(); await flush()
    expect(root.querySelector('.handoffs__confirm')?.textContent).toContain('测试件')
    expect(api.createStockPrepHandoff).not.toHaveBeenCalled()
    button('确认发起交接').click(); await flush()
    button('确认发起交接').click(); await flush()
    const [first, retry] = api.createStockPrepHandoff.mock.calls
    expect(first).toEqual(['sheet', expect.any(String), ['one', 'three', 'eight']])
    expect(retry).toEqual(first)
    expect(root.querySelectorAll('.handoffs__row')).toHaveLength(3)
    expect(root.textContent).toContain('通知已发送')
  })

  it('edits only the offered physical field and reloads current rights on a stale version', async () => {
    const entry = row('three')
    const api = client(batch([entry]))
    api.updateStockPrepHandoffRow.mockRejectedValueOnce(Object.assign(new Error('conflict'), { status: 409 }))
    api.getStockPrepHandoff.mockResolvedValueOnce(batch([entry]))
      .mockResolvedValueOnce(batch([{ ...entry, status: 'withdrawn', canHandle: false }]))
    await render(api, 'batch-1')
    button('保存办理结果').click(); await flush()
    const quantity = root.querySelector<HTMLInputElement>('input[type="number"]')!
    quantity.value = '10'; quantity.dispatchEvent(new Event('input')); await flush()
    root.querySelector('form')!.dispatchEvent(new Event('submit', { cancelable: true })); await flush()
    expect(api.updateStockPrepHandoffRow).toHaveBeenCalledWith('sheet', 'batch-1', 'three', {
      action: 'save', operationId: expect.any(String), expectedVersion: 2, recordVersion: 7, data: { quantity: 10 },
    })
    expect(root.textContent).toContain('已撤回')
    expect(root.textContent).not.toContain('保存办理结果')
    expect(root.getElementsByTagName('form')).toHaveLength(0)
  })

  it('shows the bound workflow and retries the exact failed attempt without changing selected rows', async () => {
    const detail = batch([{ ...row('three'), canHandle: false }])
    detail.flows = { entry: { id: 'flow-1', phase: 'entry', attemptNo: 1, templateId: 'template', releaseOn: 'human_approved', nodeKey: 'approve', status: 'blocked', instanceId: 'instance-1', errorCode: 'FORBIDDEN' }, completionCc: null }
    detail.canRetryEntryFlow = true
    const api = client(detail)
    await render(api, detail.id)
    expect(root.textContent).toContain('流程受阻')
    expect(root.textContent).not.toContain('保存办理结果')
    expect(root.querySelector('a')?.getAttribute('href')).toBe('/approvals/instance-1')
    button('重试本流程').click(); await flush()
    expect(api.retryStockPrepFlow).toHaveBeenCalledWith('sheet', detail.id, expect.any(String), 3, 'entry', 'flow-1')
    expect(api.createStockPrepHandoff).not.toHaveBeenCalled()
  })

  it('corrects the selected past step and shows the retained result and reason to an authorized reader', async () => {
    const entry = { ...row('one'), canHandle: false, canCorrect: true, canVoid: true,
      correctableSteps: [{ stepKey: 'design', editableFields: [] }, { stepKey: 'procurement', editableFields: [] }],
      audit: [{ action: 'correct', at: '2026-12-11', actorId: 'reviewer', stepKey: 'design', reason: '规格变更',
        result: '新规格', changes: [{ fieldId: 'size', name: '规格', before: 'A', after: 'B' }] }] }
    const api = client(batch([entry]))
    await render(api, 'batch-1')
    expect(root.textContent).toContain('规格变更')
    expect(root.textContent).toContain('A → B')
    button('更正').click(); await flush()
    const select = root.querySelector<HTMLSelectElement>('form select')!
    select.value = 'design'; select.dispatchEvent(new Event('change')); await flush()
    const [result, reason] = root.querySelectorAll<HTMLTextAreaElement>('form textarea')
    result.value = '已核对'; result.dispatchEvent(new Event('input'))
    reason.value = '型号修订'; reason.dispatchEvent(new Event('input')); await flush()
    root.querySelector('form')!.dispatchEvent(new Event('submit', { cancelable: true })); await flush()
    expect(api.updateStockPrepHandoffRow).toHaveBeenCalledWith('sheet', 'batch-1', 'one', {
      action: 'correct', targetStepKey: 'design', operationId: expect.any(String), expectedVersion: 2, recordVersion: 7, reason: '型号修订', result: '已核对',
    })
  })
})
