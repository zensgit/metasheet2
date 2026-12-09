import { onMounted, ref } from 'vue'
import { apiFetch } from '../../utils/api'

/**
 * Server authorization for the approval-flow configuration endpoint.
 * The view also checks the destination's attendanceAdmin feature before showing the entry.
 *
 *   unknown  - not probed yet
 *   allowed  - 200
 *   denied   - 403
 *   error    - anything else (transport failure, 401, 5xx): the entry stays hidden, nothing is
 *              concluded about permission, and the probe is not repeated by this composable.
 */
export type AttendanceFlowsEntryState = 'unknown' | 'allowed' | 'denied' | 'error'

export function useAttendanceFlowsEntry(canOpen: () => boolean) {
  const state = ref<AttendanceFlowsEntryState>('unknown')

  async function probe(): Promise<void> {
    try {
      // The smallest page; the response body is not read. `suppressUnauthorizedRedirect` keeps a
      // 401 here from signing the user out of the page they are on: a probe must not navigate.
      const response = await apiFetch('/api/attendance/approval-flows?page=1&pageSize=1', {
        method: 'GET',
        suppressUnauthorizedRedirect: true,
      })
      if (response.status === 200) state.value = 'allowed'
      else if (response.status === 403) state.value = 'denied'
      else state.value = 'error'
    } catch {
      state.value = 'error'
    }
  }

  onMounted(() => {
    if (canOpen()) void probe()
  })

  return { state }
}
