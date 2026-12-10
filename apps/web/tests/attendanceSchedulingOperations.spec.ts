import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createAttendanceSchedulingOperations } from '../src/views/attendance/attendanceSchedulingOperations'
import { createAttendanceSessionGuard } from '../src/composables/useAttendanceSessionGuard'
import type { apiFetch } from '../src/utils/api'

const id = '00000000-0000-4000-8000-000000000001'
vi.mock('../src/utils/uuid', () => ({ randomUuid: () => id }))
const refusal = () => new Response(JSON.stringify({ ok: false, error: { code: 'W4C0_OPERATION_ID_REQUIRED' } }), { status: 422 })
const ok = () => new Response(JSON.stringify({ ok: true }))
const payload = { requesterAssignmentId: 'assignment-a', counterpartyAssignmentId: 'assignment-b', orgId: 'org-a' }
const send = vi.fn<typeof apiFetch>()
const bodies = () => send.mock.calls.map(call => JSON.parse(String(call[1]?.body)))
beforeEach(() => send.mockReset())

describe('scheduling operations at the attendance write boundary', () => {
  it('preserves the exact legacy swap-create command until the server requires W4', async () => {
    send.mockResolvedValue(ok())
    await createAttendanceSchedulingOperations(send).createSwap(payload)
    expect(send.mock.calls.map(call => call[0])).toEqual(['/api/attendance/shift-swap-requests'])
    expect(bodies()).toEqual([payload])
  })

  it('negotiates stable swap creation and reuses its operation after an uncertain response', async () => {
    send.mockResolvedValueOnce(refusal()).mockRejectedValueOnce(new Error('connection lost')).mockResolvedValueOnce(ok())
    const operations = createAttendanceSchedulingOperations(send)
    await expect(operations.createSwap(payload)).rejects.toThrow('connection lost')
    await operations.createSwap(payload)
    expect(bodies()).toEqual([payload, { ...payload, operationId: id }, { ...payload, operationId: id }])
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

  it('retains the negotiated id when a success response contains an incomplete receipt', async () => {
    send.mockResolvedValueOnce(refusal()).mockResolvedValueOnce(new Response('{')).mockResolvedValueOnce(ok())
    const operations = createAttendanceSchedulingOperations(send)
    await expect((await operations.createSwap(payload)).json()).rejects.toThrow()
    await operations.createSwap(payload)
    expect(bodies()).toEqual([payload, { ...payload, operationId: id }, { ...payload, operationId: id }])
  })

  it('negotiates dispatch creation independently while retaining its organization query and payload', async () => {
    const dispatch = { userId: 'employee-a', targetShiftId: 'shift-a', startDate: '2026-12-08', endDate: '2026-12-09', slotIndex: 0 }
    send.mockResolvedValueOnce(refusal()).mockResolvedValueOnce(ok())
    await createAttendanceSchedulingOperations(send).createDispatch('orgId=org-a', dispatch)
    expect(send.mock.calls.map(call => call[0])).toEqual(Array(2).fill('/api/attendance/schedule-dispatch-requests?orgId=org-a'))
    expect(bodies()).toEqual([dispatch, { ...dispatch, operationId: id }])
  })

  it('never treats an unrelated 422 as an operation-id negotiation', async () => {
    send.mockResolvedValue(new Response(JSON.stringify({ error: { code: 'SHIFT_SWAP_APPROVAL_FLOW_REQUIRED' } }), { status: 422 }))
    await createAttendanceSchedulingOperations(send).createSwap(payload)
    expect(bodies()).toEqual([payload])
  })

  it('does not send the W4 retry after a principal change', async () => {
    let principal = 'person-a'
    const guard = createAttendanceSessionGuard('org-a', () => principal)
    send.mockImplementation(async () => { principal = 'person-b'; return refusal() })
    await expect(createAttendanceSchedulingOperations(guard.wrapFetch(send)).createSwap(payload)).rejects.toThrow('ATTENDANCE_SESSION_CHANGED')
    expect(bodies()).toEqual([payload])
  })
})
