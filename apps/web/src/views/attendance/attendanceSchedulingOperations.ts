import type { apiFetch } from '../../utils/api'
import { createAttendanceOperationSender } from './attendanceOperation'

// The sender keys unconfirmed operations by endpoint and payload.
export function createAttendanceSchedulingOperations(send: typeof apiFetch) {
  const submit = createAttendanceOperationSender()
  return {
    createSwap: (payload: object) => submit(send, '/api/attendance/shift-swap-requests', payload),
    createDispatch: (query: string, payload: object) => submit(send,
      '/api/attendance/schedule-dispatch-requests' + (query ? '?' + query : ''), payload),
    async respondSwap(id: string, action: 'accept' | 'reject') {
      const path = '/api/attendance/shift-swap-requests/' + encodeURIComponent(id) + '/' + action
      // The consent boundary owns its version and node.
      return submit(send, path, {})
    },
  }
}
