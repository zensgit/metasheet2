import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createAttendanceSchedulingOperations } from '../src/views/attendance/attendanceSchedulingOperations'
import { createAttendanceSessionGuard } from '../src/composables/useAttendanceSessionGuard'
import type { apiFetch } from '../src/utils/api'

const id = '00000000-0000-4000-8000-000000000001'
const nextId = '00000000-0000-4000-8000-000000000002'
let minted = 0
vi.mock('../src/utils/uuid', () => ({ randomUuid: () => (minted++ === 0 ? id : nextId) }))
const refusal = () => new Response(JSON.stringify({ ok: false, error: { code: 'W4C0_OPERATION_ID_REQUIRED' } }), { status: 422 })
const ok = () => new Response(JSON.stringify({ ok: true }))
const payload = { requesterAssignmentId: 'assignment-a', counterpartyAssignmentId: 'assignment-b', orgId: 'org-a' }
const send = vi.fn<typeof apiFetch>()
const bodies = () => send.mock.calls.map(call => JSON.parse(String(call[1]?.body)))
beforeEach(() => {
  send.mockReset()
  minted = 0
})

describe('scheduling operations at the attendance write boundary', () => {
  it('sends swap creation with an operation id on the first request', async () => {
    send.mockResolvedValue(ok())
    await createAttendanceSchedulingOperations(send).createSwap(payload)
    expect(send.mock.calls.map(call => call[0])).toEqual(['/api/attendance/shift-swap-requests'])
    expect(bodies()).toEqual([{ ...payload, operationId: id }])
  })

  it('reuses the swap-create operation id after an uncertain response', async () => {
    send.mockRejectedValueOnce(new Error('connection lost')).mockResolvedValueOnce(ok())
    const operations = createAttendanceSchedulingOperations(send)
    await expect(operations.createSwap(payload)).rejects.toThrow('connection lost')
    await operations.createSwap(payload)
    expect(bodies()).toEqual([{ ...payload, operationId: id }, { ...payload, operationId: id }])
  })

  it('starts a new operation id once a swap creation is confirmed', async () => {
    send.mockImplementation(async () => ok())
    const operations = createAttendanceSchedulingOperations(send)
    await operations.createSwap(payload)
    await operations.createSwap(payload)
    expect(bodies()).toEqual([{ ...payload, operationId: id }, { ...payload, operationId: nextId }])
  })

  it.each(['accept', 'reject'] as const)('negotiates %s consent without supplying a manager approval cursor', async (action) => {
    send.mockResolvedValueOnce(refusal()).mockResolvedValueOnce(ok())
    await createAttendanceSchedulingOperations(send).respondSwap('request/a', action)
    expect(send.mock.calls.map(call => call[0])).toEqual(Array(2).fill('/api/attendance/shift-swap-requests/request%2Fa/' + action))
    expect(bodies()).toEqual([{}, { operationId: id }])
  })

  it('preserves one consent retry while a different request is processed', async () => {
    send.mockResolvedValueOnce(refusal()).mockRejectedValueOnce(new Error('connection lost')).mockResolvedValueOnce(ok()).mockResolvedValueOnce(ok())
    const operations = createAttendanceSchedulingOperations(send)
    await expect(operations.respondSwap('request-a', 'accept')).rejects.toThrow()
    await operations.respondSwap('request-b', 'reject')
    await operations.respondSwap('request-a', 'accept')
    expect(bodies()).toEqual([{}, { operationId: id }, {}, { operationId: id }])
  })

  it('keeps the create operation id when a success response contains an incomplete receipt', async () => {
    send.mockResolvedValueOnce(new Response('{')).mockResolvedValueOnce(ok())
    const operations = createAttendanceSchedulingOperations(send)
    await expect((await operations.createSwap(payload)).json()).rejects.toThrow()
    await operations.createSwap(payload)
    expect(bodies()).toEqual([{ ...payload, operationId: id }, { ...payload, operationId: id }])
  })

  it('sends dispatch creation with an operation id on the first request and keeps its organization query', async () => {
    const dispatch = { userId: 'employee-a', targetShiftId: 'shift-a', startDate: '2026-12-08', endDate: '2026-12-09', slotIndex: 0 }
    send.mockResolvedValueOnce(ok())
    await createAttendanceSchedulingOperations(send).createDispatch('orgId=org-a', dispatch)
    expect(send.mock.calls.map(call => call[0])).toEqual(['/api/attendance/schedule-dispatch-requests?orgId=org-a'])
    expect(bodies()).toEqual([{ ...dispatch, operationId: id }])
  })

  it('sends a refused creation once', async () => {
    send.mockResolvedValue(new Response(JSON.stringify({ error: { code: 'SHIFT_SWAP_APPROVAL_FLOW_REQUIRED' } }), { status: 422 }))
    await createAttendanceSchedulingOperations(send).createSwap(payload)
    expect(bodies()).toEqual([{ ...payload, operationId: id }])
  })

  it('does not resend a creation after a principal change', async () => {
    let principal = 'person-a'
    const guard = createAttendanceSessionGuard('org-a', () => principal)
    send.mockImplementation(async () => { principal = 'person-b'; return refusal() })
    await expect(createAttendanceSchedulingOperations(guard.wrapFetch(send)).createSwap(payload)).rejects.toThrow('ATTENDANCE_SESSION_CHANGED')
    expect(bodies()).toEqual([{ ...payload, operationId: id }])
  })

  it('does not send the W4 consent retry after a principal change', async () => {
    let principal = 'person-a'
    const guard = createAttendanceSessionGuard('org-a', () => principal)
    send.mockImplementation(async () => { principal = 'person-b'; return refusal() })
    await expect(createAttendanceSchedulingOperations(guard.wrapFetch(send)).respondSwap('request-a', 'accept')).rejects.toThrow('ATTENDANCE_SESSION_CHANGED')
    expect(bodies()).toEqual([{}])
  })
})
