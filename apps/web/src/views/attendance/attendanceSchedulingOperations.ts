import type { apiFetch } from '../../utils/api'
import { createAttendanceIdentifiedCreateSender, createAttendanceOperationSender } from './attendanceOperation'

// Both senders key unconfirmed operations by endpoint and payload. Creation carries its
// operation id from the first request; consent negotiates one only when the server asks.
export function createAttendanceSchedulingOperations(send: typeof apiFetch) {
  const submit = createAttendanceOperationSender()
  const create = createAttendanceIdentifiedCreateSender()
  return {
    createSwap: (payload: object) => create(send, '/api/attendance/shift-swap-requests', payload),
    createDispatch: (query: string, payload: object) => create(send,
      '/api/attendance/schedule-dispatch-requests' + (query ? '?' + query : ''), payload),
    async respondSwap(id: string, action: 'accept' | 'reject') {
      const path = '/api/attendance/shift-swap-requests/' + encodeURIComponent(id) + '/' + action
      // The consent boundary owns its version and node.
      return submit(send, path, {})
    },
  }
}
