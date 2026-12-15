import { computed, nextTick, ref, watch, type Ref } from 'vue'
import { ATTENDANCE_ADMIN_SECTION_IDS } from './useAttendanceAdminRail'

export function useAttendanceSetupDeliveryHistory(
  activeSection: Ref<string>,
  adminForbidden: Ref<boolean>,
  initialSection: () => string,
) {
  const setupDeliveryHistory = ref(false)
  const deliveryHistoryHeading = ref<HTMLElement | null>(null)

  // Only the initial deep-link watcher ignores access changes during a history retry.
  // The workspace and delivery data still use the actual permission state.
  const initialSectionForbidden = computed(() => !setupDeliveryHistory.value && adminForbidden.value)

  function trackSelection(id: string, source?: 'setup') {
    setupDeliveryHistory.value = source === 'setup' && id === ATTENDANCE_ADMIN_SECTION_IDS.notificationDeliveries
  }

  // A new route target takes precedence, even while the old workspace is blocked.
  watch(initialSection, () => { setupDeliveryHistory.value = false })

  // Keyboard navigation can switch sections without going through selectAdminSection.
  watch(activeSection, id => {
    if (id !== ATTENDANCE_ADMIN_SECTION_IDS.notificationDeliveries) setupDeliveryHistory.value = false
  })

  watch([setupDeliveryHistory, deliveryHistoryHeading], async ([active, heading]) => {
    if (!active || !heading) return
    // Wait for v-show and the rail's own scroll before positioning a long history.
    await nextTick()
    if (!setupDeliveryHistory.value || heading !== deliveryHistoryHeading.value) return
    heading.closest('[data-admin-section]')?.scrollIntoView({ block: 'start' })
    heading.focus({ preventScroll: true })
  }, { flush: 'post' })

  return { setupDeliveryHistory, deliveryHistoryHeading, initialSectionForbidden, trackSelection }
}
