import { describe, expect, it, vi } from 'vitest'
import { createApp, defineComponent, h, isRef, nextTick, ref, unref } from 'vue'
import { createAttendanceSessionGuard, provideAttendanceSessionGuard } from '../src/composables/useAttendanceSessionGuard'
import { useAttendanceSetupReadiness } from '../src/views/attendance/useAttendanceSetupReadiness'
import { useAttendanceApprovalDirectoryReadiness } from '../src/views/attendance/useAttendanceApprovalDirectoryReadiness'
import { useAttendanceDecisionTrace } from '../src/views/attendance/useAttendanceDecisionTrace'
import { useAttendanceAdminUsers } from '../src/views/attendance/useAttendanceAdminUsers'
import { useTeamAvailability } from '../src/views/attendance/useTeamAvailability'
import { fetchTeamAvailability } from '../src/services/attendance/teamAvailability'
import type { apiFetch } from '../src/utils/api'

type ReadOptions = { apiFetch: typeof apiFetch; isSessionCurrent: () => boolean }
const readConsumers = [
  { name: 'setup', create(options: ReadOptions) {
    const model = useAttendanceSetupReadiness(options)
    return { model, load: () => model.loadReadiness('synthetic-org') }
  } },
  { name: 'directory', create(options: ReadOptions) {
    const model = useAttendanceApprovalDirectoryReadiness(options)
    return { model, load: () => model.loadReadiness('synthetic-org') }
  } },
  { name: 'trace', create(options: ReadOptions) {
    const model = useAttendanceDecisionTrace(options)
    return { model, load: () => model.loadTrace('self', { category: 'today_status', workDate: '2026-09-08' }) }
  } },
  { name: 'users', create(options: ReadOptions) {
    const model = useAttendanceAdminUsers(options)
    return { model, load: () => model.loadUsers('synthetic') }
  } },
  { name: 'team', create(options: ReadOptions) {
    const model = useTeamAvailability({
      fetchAvailability: query => fetchTeamAvailability(query, options.apiFetch),
      isSessionCurrent: options.isSessionCurrent,
    })
    return { model, load: () => model.load('synthetic-group', '2026-09-08', '2026-09-08') }
  } },
]

describe('attendance session guard', () => {
  describe.each(readConsumers)('$name read consumer', ({ create }) => {
    it.each(['response', 'rejection'])('preserves stale state across a late %s and sends no retry', async outcome => {
      const guard = createAttendanceSessionGuard('synthetic-org', () => 'synthetic-epoch')
      let resolve!: (response: Response) => void
      let reject!: (error: Error) => void
      const send = vi.fn(() => new Promise<Response>((yes, no) => { resolve = yes; reject = no }))
      const { model, load } = create({ apiFetch: guard.wrapFetch(send), isSessionCurrent: guard.isCurrent })
      const snapshot = () => JSON.stringify(Object.fromEntries(
        Object.entries(model).filter(([, value]) => isRef(value)).map(([key, value]) => [key, unref(value)]),
      ))
      const pending = load()
      expect(send).toHaveBeenCalledTimes(1)
      const before = snapshot()
      guard.invalidate()
      if (outcome === 'response') resolve(new Response('{}', { status: 403 }))
      else reject(new Error('synthetic transport failure'))
      await pending
      expect(snapshot() === before).toBe(true)
      await load()
      expect(send).toHaveBeenCalledTimes(1)
      expect(snapshot() === before).toBe(true)
    })
  })

  it.each([false, true])('inherits the root scope without rebinding or owning its disposal (stale=%s)', async stale => {
    let rootGuard!: ReturnType<typeof createAttendanceSessionGuard>
    let childGuard!: ReturnType<typeof createAttendanceSessionGuard>
    const visible = ref(false)
    const Child = defineComponent({
      setup() {
        childGuard = provideAttendanceSessionGuard('new-context-must-not-rebind')
        return () => h('span')
      },
    })
    const Root = defineComponent({
      setup() {
        rootGuard = provideAttendanceSessionGuard('original-context')
        return () => visible.value ? h(Child) : null
      },
    })
    const app = createApp(Root)
    const container = document.createElement('div')
    app.mount(container)
    try {
      if (stale) rootGuard.invalidate()
      visible.value = true
      await nextTick()
      expect(childGuard === rootGuard).toBe(true)
      expect(childGuard.orgId).toBe('original-context')
      expect(childGuard.stale.value).toBe(stale)
      visible.value = false
      await nextTick()
      expect(rootGuard.stale.value).toBe(stale)
    } finally { app.unmount() }
    expect(rootGuard.stale.value).toBe(true)
  })

  it('passes the exact request and body through while its scope is current', async () => {
    const guard = createAttendanceSessionGuard('org-a', () => 'actor:a:epoch1')
    const send = vi.fn().mockResolvedValue(new Response('{"ok":true}'))
    const options = { method: 'POST', body: '{"expectedVersion":1}' }
    const response = await guard.wrapFetch(send)('/cleaning-apply', options)
    expect(send).toHaveBeenCalledTimes(1)
    expect(send).toHaveBeenCalledWith('/cleaning-apply', options)
    expect(await response.json()).toEqual({ ok: true })
    expect(guard.stale.value).toBe(false)
  })

  it('blocks a deferred old action before send and does not recover on A-B-A', async () => {
    let identity = 'actor:a:epoch1'
    const guard = createAttendanceSessionGuard('org-a', () => identity)
    const send = vi.fn()
    const action = guard.wrapFetch(send)
    identity = 'actor:b:epoch2'
    await expect(action('/cleaning-apply', { method: 'POST' })).rejects.toThrow('ATTENDANCE_SESSION_CHANGED_RELOAD_REQUIRED')
    identity = 'actor:a:epoch1'
    await expect(action('/cleaning-apply', { method: 'POST' })).rejects.toThrow('ATTENDANCE_SESSION_CHANGED_RELOAD_REQUIRED')
    expect(send).not.toHaveBeenCalled()
  })

  it('rejects an already-sent response after the session changes without claiming rollback', async () => {
    let identity = 'actor:a:epoch1'
    const guard = createAttendanceSessionGuard('org-a', () => identity)
    let finish!: (response: Response) => void
    const send = vi.fn(() => new Promise<Response>(resolve => { finish = resolve }))
    const pending = guard.wrapFetch(send)('/cleaning-apply', { method: 'POST' })
    identity = 'actor:b:epoch2'
    finish(new Response('{}'))
    await expect(pending).rejects.toThrow('ATTENDANCE_SESSION_CHANGED_RELOAD_REQUIRED')
    expect(send).toHaveBeenCalledTimes(1)
  })

  it.each(['json', 'text', 'blob'] as const)('rejects a late %s payload', async method => {
    let identity = 'actor:a:epoch1'
    const guard = createAttendanceSessionGuard('org-a', () => identity)
    let finish!: (value: never) => void
    const response = new Response('{}')
    vi.spyOn(response, method).mockImplementation(() => new Promise(resolve => { finish = resolve }) as never)
    const guarded = await guard.wrapFetch(vi.fn().mockResolvedValue(response))('/records')
    const body = guarded[method]()
    identity = 'actor:b:epoch2'
    finish({} as never)
    await expect(body).rejects.toThrow('ATTENDANCE_SESSION_CHANGED_RELOAD_REQUIRED')
  })

  it('guards cloned bodies and disposal, preserving the original request count', async () => {
    const guard = createAttendanceSessionGuard('org-a', () => 'actor:a:epoch1')
    const send = vi.fn().mockResolvedValue(new Response('{}'))
    const response = await guard.wrapFetch(send)('/records')
    const clone = response.clone()
    guard.invalidate()
    await expect(clone.json()).rejects.toThrow('ATTENDANCE_SESSION_CHANGED_RELOAD_REQUIRED')
    await expect(guard.wrapFetch(send)('/cleaning-apply')).rejects.toThrow('ATTENDANCE_SESSION_CHANGED_RELOAD_REQUIRED')
    expect(send).toHaveBeenCalledTimes(1)
  })

  // Reading the body of a cloned Response takes more than a few microtasks. Without a real pause the
  // "does not set" cases below would pass before the clone has been looked at.
  async function settle(): Promise<void> {
    await new Promise(resolve => { setTimeout(resolve, 20) })
  }

  it.each([
    { label: 'error.code', body: { ok: false, error: { code: 'SESSION_ORG_REQUIRED', message: 'An authenticated session organization is required' } } },
    { label: 'top-level code', body: { ok: false, code: 'SESSION_ORG_REQUIRED' } },
  ])('sets sessionOrgRequired for $label on an attendance 403 and leaves the body readable', async ({ body }) => {
    const guard = createAttendanceSessionGuard('org-a', () => 'actor:a:epoch1')
    const response = new Response(JSON.stringify(body), { status: 403 })
    const guarded = await guard.wrapFetch(vi.fn().mockResolvedValue(response))('/api/attendance/records?page=1')
    // The refusal is noticed on a clone, so the returned response is already settled.
    expect(guard.sessionOrgRequired.value).toBe(false)
    expect(await guarded.json()).toEqual(body)
    await settle()
    expect(guard.sessionOrgRequired.value).toBe(true)
  })

  it.each([
    { label: 'another path', path: '/api/auth/session-orgs', status: 403, body: { error: { code: 'SESSION_ORG_REQUIRED' } } },
    { label: 'a path that only shares the prefix', path: '/api/attendance-admin/users', status: 403, body: { error: { code: 'SESSION_ORG_REQUIRED' } } },
    { label: 'the bare attendance path', path: '/api/attendance', status: 403, body: { error: { code: 'SESSION_ORG_REQUIRED' } } },
    { label: 'another code', path: '/api/attendance/records', status: 403, body: { ok: false, error: { code: 'FORBIDDEN' } } },
    { label: 'another status', path: '/api/attendance/records', status: 401, body: { error: { code: 'SESSION_ORG_REQUIRED' } } },
  ])('does not set sessionOrgRequired for $label', async ({ path, status, body }) => {
    const guard = createAttendanceSessionGuard('org-a', () => 'actor:a:epoch1')
    const response = new Response(JSON.stringify(body), { status })
    await guard.wrapFetch(vi.fn().mockResolvedValue(response))(path)
    await settle()
    expect(guard.sessionOrgRequired.value).toBe(false)
  })

  it('clears sessionOrgRequired only when a request that was refused is answered', async () => {
    const guard = createAttendanceSessionGuard('org-a', () => 'actor:a:epoch1')
    let refuse = true
    const send = guard.wrapFetch(vi.fn(async (path: string) => (
      refuse && !path.startsWith('/api/attendance/settings')
        ? new Response('{"error":{"code":"SESSION_ORG_REQUIRED"}}', { status: 403 })
        : new Response('{"ok":true}')
    )))
    await send('/api/attendance/records?from=2026-01-01')
    await settle()
    expect(guard.sessionOrgRequired.value).toBe(true)

    // This read never needed an organization, so its answer says nothing about the refusal.
    await send('/api/attendance/settings')
    await settle()
    expect(guard.sessionOrgRequired.value).toBe(true)

    refuse = false
    await send('/api/attendance/records', { method: 'POST' })
    await settle()
    expect(guard.sessionOrgRequired.value).toBe(true)

    await send('/api/attendance/records?from=2026-02-01')
    expect(guard.sessionOrgRequired.value).toBe(false)

    refuse = true
    await send('/api/attendance/records')
    await settle()
    expect(guard.sessionOrgRequired.value).toBe(true)
  })

  it('ignores a non-JSON refusal and still lets the caller read the body', async () => {
    const guard = createAttendanceSessionGuard('org-a', () => 'actor:a:epoch1')
    const response = new Response('not-json', { status: 403 })
    const guarded = await guard.wrapFetch(vi.fn().mockResolvedValue(response))('/api/attendance/records')
    await settle()
    expect(guard.sessionOrgRequired.value).toBe(false)
    expect(await guarded.text()).toBe('not-json')
  })

  it('ignores a response that cannot be cloned', async () => {
    const guard = createAttendanceSessionGuard('org-a', () => 'actor:a:epoch1')
    const payload = { error: { code: 'SESSION_ORG_REQUIRED' } }
    const response = { status: 403, json: async () => payload } as Response
    const guarded = await guard.wrapFetch(vi.fn().mockResolvedValue(response))('/api/attendance/records')
    await settle()
    expect(guard.sessionOrgRequired.value).toBe(false)
    expect(await guarded.json()).toEqual(payload)
  })

  it('ignores a clone that throws', async () => {
    const guard = createAttendanceSessionGuard('org-a', () => 'actor:a:epoch1')
    const response = new Response('{"error":{"code":"SESSION_ORG_REQUIRED"}}', { status: 403 })
    vi.spyOn(response, 'clone').mockImplementation(() => { throw new Error('clone failed') })
    await guard.wrapFetch(vi.fn().mockResolvedValue(response))('/api/attendance/records')
    await settle()
    expect(guard.sessionOrgRequired.value).toBe(false)
  })

  it('does not set sessionOrgRequired once the guard is stale', async () => {
    const guard = createAttendanceSessionGuard('org-a', () => 'actor:a:epoch1')
    guard.invalidate()
    const send = vi.fn()
    await expect(guard.wrapFetch(send)('/api/attendance/records')).rejects.toThrow('ATTENDANCE_SESSION_CHANGED_RELOAD_REQUIRED')
    expect(send).not.toHaveBeenCalled()
    expect(guard.sessionOrgRequired.value).toBe(false)

    let identity = 'actor:a:epoch1'
    const live = createAttendanceSessionGuard('org-a', () => identity)
    let finish!: (response: Response) => void
    const pending = live.wrapFetch(() => new Promise(resolve => { finish = resolve }))('/api/attendance/records')
    identity = 'actor:b:epoch2'
    finish(new Response(JSON.stringify({ error: { code: 'SESSION_ORG_REQUIRED' } }), { status: 403 }))
    await expect(pending).rejects.toThrow('ATTENDANCE_SESSION_CHANGED_RELOAD_REQUIRED')
    await settle()
    expect(live.sessionOrgRequired.value).toBe(false)
  })

  it('does not set sessionOrgRequired when the body arrives after the guard goes stale', async () => {
    const guard = createAttendanceSessionGuard('org-a', () => 'actor:a:epoch1')
    let release!: (body: unknown) => void
    const response = new Response('{"error":{"code":"SESSION_ORG_REQUIRED"}}', { status: 403 })
    vi.spyOn(response, 'clone').mockImplementation(() => {
      const copy = new Response('', { status: 403 })
      vi.spyOn(copy, 'json').mockReturnValue(new Promise(resolve => { release = resolve }))
      return copy
    })
    const pending = guard.wrapFetch(vi.fn().mockResolvedValue(response))('/api/attendance/records')
    const guarded = await Promise.race([
      pending,
      new Promise<Response>((_resolve, reject) => { setTimeout(() => reject(new Error('inspection delayed the response')), 30) }),
    ])
    expect(guard.sessionOrgRequired.value).toBe(false)
    expect(await guarded.json()).toEqual({ error: { code: 'SESSION_ORG_REQUIRED' } })
    guard.invalidate()
    release({ error: { code: 'SESSION_ORG_REQUIRED' } })
    await settle()
    expect(guard.sessionOrgRequired.value).toBe(false)
  })
})
