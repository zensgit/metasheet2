import { onMounted, onScopeDispose, ref, watch } from 'vue'
import { businessTodayKey, getBusinessTimezone, zoneDayRangeUtcMs } from '../utils/business-timezone'

/** Roll the day at the instance's next midnight, including when a background tab wakes. */
export function useBusinessToday() {
  const today = ref(businessTodayKey())
  let timer: number | undefined

  function syncDay() {
    window.clearTimeout(timer)
    const zone = getBusinessTimezone()
    const now = Date.now()
    today.value = businessTodayKey(zone, now)
    const next = zoneDayRangeUtcMs(today.value, zone)?.endMs
    timer = window.setTimeout(syncDay, next && next > now ? next - now : 60_000)
  }

  onMounted(() => {
    syncDay()
    window.addEventListener('focus', syncDay)
    document.addEventListener('visibilitychange', syncDay)
  })
  watch(getBusinessTimezone, syncDay)
  onScopeDispose(() => {
    window.clearTimeout(timer)
    window.removeEventListener('focus', syncDay)
    document.removeEventListener('visibilitychange', syncDay)
  })
  return today
}
