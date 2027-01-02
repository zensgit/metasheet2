// Delegation (委托) config client — talks to /api/approval-delegations.
// ADMIN-managed (approval-templates:manage): an admin configures delegations for any
// user, so the create payload carries the chosen delegatorUserId.
import { apiGet, apiPost, apiFetch } from '../utils/api'

const USE_MOCK = import.meta.env.DEV || (globalThis as { __APPROVAL_MOCK__?: boolean }).__APPROVAL_MOCK__ === true

export interface DelegationRecord {
  id: string
  delegatorUserId: string
  delegateeUserId: string
  scope: 'all' | 'template'
  scopeTemplateId: string | null
  startAt: string
  endAt: string
  active: boolean
  // Audit-only: approvals routed via this delegator (per-delegator, derived server-side).
  // Present on the admin audit list + the self-service /mine list; absent otherwise.
  routedApprovalCount?: number
}

export interface CreateDelegationPayload {
  delegatorUserId: string
  delegateeUserId: string
  scope: 'all' | 'template'
  scopeTemplateId?: string | null
  startAt: string
  endAt: string
}

export interface UpdateDelegationPayload {
  delegateeUserId?: string
  scope?: 'all' | 'template'
  scopeTemplateId?: string | null
  startAt?: string
  endAt?: string
  active?: boolean
}

const mockDelegations: DelegationRecord[] = []
// The self-service (我的委托) surface is scoped server-side to the actor; in mock/DEV mode
// there is no auth context, so own rows are tagged with this sentinel delegator id.
const MOCK_SELF = '__me__'

/** Every page of a list: a server with several organizations answers 200 at a time and says that more follow. */
async function everyDelegation(path: string): Promise<DelegationRecord[]> {
  // By id: a delegation made between two pages moves the last one of a page to the next.
  const found = new Map<string, DelegationRecord>()
  for (let page = 1; ; page += 1) {
    const at = page === 1 ? path : `${path}${path.includes('?') ? '&' : '?'}page=${page}`
    const { data, hasMore } = await apiGet<{ data?: DelegationRecord[]; hasMore?: boolean }>(at)
    const before = found.size
    for (const record of data ?? []) found.set(record.id, record)
    if (hasMore !== true || found.size === before) return [...found.values()]
  }
}

export async function listDelegations(opts: { includeInactive?: boolean } = {}): Promise<DelegationRecord[]> {
  if (USE_MOCK) return opts.includeInactive ? [...mockDelegations] : mockDelegations.filter((d) => d.active)
  const qs = opts.includeInactive ? '?includeInactive=true' : ''
  return everyDelegation(`/api/approval-delegations${qs}`)
}

/** Self-service: the caller's OWN delegations (active + history), scoped server-side to the actor. */
export async function listOwnDelegations(): Promise<DelegationRecord[]> {
  if (USE_MOCK) return mockDelegations.filter((d) => d.delegatorUserId === MOCK_SELF)
  return everyDelegation('/api/approval-delegations/mine')
}

export async function createDelegation(payload: CreateDelegationPayload): Promise<DelegationRecord> {
  if (USE_MOCK) {
    const rec: DelegationRecord = {
      id: `mock-${mockDelegations.length + 1}`,
      delegatorUserId: payload.delegatorUserId,
      delegateeUserId: payload.delegateeUserId,
      scope: payload.scope,
      scopeTemplateId: payload.scope === 'template' ? payload.scopeTemplateId ?? null : null,
      startAt: payload.startAt,
      endAt: payload.endAt,
      active: true,
    }
    mockDelegations.push(rec)
    return rec
  }
  const res = await apiPost<{ data: DelegationRecord }>('/api/approval-delegations', payload)
  return res.data
}

export async function updateDelegation(id: string, patch: UpdateDelegationPayload): Promise<DelegationRecord | null> {
  if (USE_MOCK) {
    const d = mockDelegations.find((x) => x.id === id)
    if (!d) return null
    const scope = patch.scope ?? d.scope
    Object.assign(d, {
      delegateeUserId: patch.delegateeUserId ?? d.delegateeUserId,
      scope,
      scopeTemplateId: scope === 'template' ? patch.scopeTemplateId ?? d.scopeTemplateId : null,
      startAt: patch.startAt ?? d.startAt,
      endAt: patch.endAt ?? d.endAt,
      active: patch.active ?? d.active,
    })
    return d
  }
  const res = await apiFetch(`/api/approval-delegations/${encodeURIComponent(id)}`, { method: 'PATCH', body: JSON.stringify(patch) })
  if (!res.ok) throw new Error(`Failed to update delegation (${res.status})`)
  return ((await res.json()) as { data: DelegationRecord }).data
}

export async function disableDelegation(id: string): Promise<void> {
  if (USE_MOCK) {
    const d = mockDelegations.find((x) => x.id === id)
    if (d) d.active = false
    return
  }
  const res = await apiFetch(`/api/approval-delegations/${encodeURIComponent(id)}`, { method: 'DELETE' })
  if (!res.ok) throw new Error(`Failed to disable delegation (${res.status})`)
}

// Form helpers (testable, used by the 委托设置 dialog). Validation returns a zh
// message or null; buildCreatePayload normalizes to the API shape.
export interface DelegationForm {
  delegatorUserId: string
  delegateeUserId: string
  scope: 'all' | 'template'
  scopeTemplateId: string
  startAt: string
  endAt: string
}

export function validateDelegationForm(form: DelegationForm): string | null {
  if (!form.delegatorUserId.trim()) return '请填写委托人'
  if (!form.delegateeUserId.trim()) return '请填写被委托人'
  if (form.delegatorUserId.trim() === form.delegateeUserId.trim()) return '委托人与被委托人不能相同'
  if (form.scope === 'template' && !form.scopeTemplateId.trim()) return '指定表单范围需要选择表单'
  if (!form.startAt || !form.endAt) return '请填写时间窗'
  if (new Date(form.endAt).getTime() <= new Date(form.startAt).getTime()) return '结束时间必须晚于开始时间'
  return null
}

export function buildCreatePayload(form: DelegationForm): CreateDelegationPayload {
  return {
    delegatorUserId: form.delegatorUserId.trim(),
    delegateeUserId: form.delegateeUserId.trim(),
    scope: form.scope,
    scopeTemplateId: form.scope === 'template' ? form.scopeTemplateId.trim() : null,
    startAt: new Date(form.startAt).toISOString(),
    endAt: new Date(form.endAt).toISOString(),
  }
}

// ── Self-service (我的委托) ──────────────────────────────────────────────────
// The delegator is ALWAYS the caller (forced server-side), so the own form/payload omit it.
export interface OwnDelegationForm {
  delegateeUserId: string
  scope: 'all' | 'template'
  scopeTemplateId: string
  startAt: string
  endAt: string
}

export type OwnCreateDelegationPayload = Omit<CreateDelegationPayload, 'delegatorUserId'>

// O-8 / F8-1: the self-service form (MyDelegationView.vue) follows the shell locale through a
// required `isZh`. `validateDelegationForm` above serves the admin DelegationSettingsView.vue, which
// is slice F8-2 and stays zh-CN until then.
export function validateOwnDelegationForm(form: OwnDelegationForm, isZh: boolean): string | null {
  if (!form.delegateeUserId.trim()) return isZh ? '请填写被委托人' : 'Enter the delegate.'
  if (form.scope === 'template' && !form.scopeTemplateId.trim()) return isZh ? '指定表单范围需要选择表单' : 'Choose a form for a single-form delegation.'
  if (!form.startAt || !form.endAt) return isZh ? '请填写时间窗' : 'Enter the start and end time.'
  if (new Date(form.endAt).getTime() <= new Date(form.startAt).getTime()) return isZh ? '结束时间必须晚于开始时间' : 'The end time must be later than the start time.'
  return null
}

export function buildOwnCreatePayload(form: OwnDelegationForm): OwnCreateDelegationPayload {
  return {
    delegateeUserId: form.delegateeUserId.trim(),
    scope: form.scope,
    scopeTemplateId: form.scope === 'template' ? form.scopeTemplateId.trim() : null,
    startAt: new Date(form.startAt).toISOString(),
    endAt: new Date(form.endAt).toISOString(),
  }
}

export async function createOwnDelegation(payload: OwnCreateDelegationPayload): Promise<DelegationRecord> {
  if (USE_MOCK) {
    const rec: DelegationRecord = {
      id: `mock-mine-${mockDelegations.length + 1}`,
      delegatorUserId: MOCK_SELF,
      delegateeUserId: payload.delegateeUserId,
      scope: payload.scope,
      scopeTemplateId: payload.scope === 'template' ? payload.scopeTemplateId ?? null : null,
      startAt: payload.startAt,
      endAt: payload.endAt,
      active: true,
    }
    mockDelegations.push(rec)
    return rec
  }
  const res = await apiPost<{ data: DelegationRecord }>('/api/approval-delegations/mine', payload)
  return res.data
}

export async function disableOwnDelegation(id: string): Promise<void> {
  if (USE_MOCK) {
    const d = mockDelegations.find((x) => x.id === id && x.delegatorUserId === MOCK_SELF)
    if (d) d.active = false
    return
  }
  const res = await apiFetch(`/api/approval-delegations/mine/${encodeURIComponent(id)}`, { method: 'DELETE' })
  if (!res.ok) throw new Error(`Failed to disable delegation (${res.status})`)
}
