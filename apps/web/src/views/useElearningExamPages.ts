import { computed, inject, nextTick, onScopeDispose, ref, watch, type Ref } from 'vue'
import { routerKey } from 'vue-router'
import {
  isElearningAssessmentCourse,
  type ElearningLearnerAssessmentCourse,
  type ElearningLearnerCourse,
} from '../services/elearning'

type Destination = { view: 'exam' | 'result'; version: string }

// Only explicit learner actions call the exam start API. A bookmark may show a
// resume button or an existing result, never create a new attempt.
export function useElearningExamPages(
  courses: Ref<ElearningLearnerCourse[]>,
  saveBeforeLeave: () => Promise<boolean>,
) {
  const router = inject(routerKey, null)
  const destination = ref<Destination | null>(null)
  const page = ref<HTMLDialogElement>()
  const course = computed(() => {
    const match = courses.value.find(c => c.courseVersionId === destination.value?.version)
    return match && isElearningAssessmentCourse(match) ? match : null
  })
  if (router) {
    onScopeDispose(router.beforeEach(() => {
      if (destination.value?.view === 'exam') return saveBeforeLeave()
    }))
    watch(router.currentRoute, ({ query }) => {
      if (typeof query.exam === 'string' && query.result === undefined) {
        destination.value = { view: 'exam', version: query.exam }
      } else if (typeof query.result === 'string' && query.exam === undefined) {
        destination.value = { view: 'result', version: query.result }
      } else {
        destination.value = null
      }
    }, { immediate: true })
  }

  async function navigate(to: Destination | null, replace = false): Promise<void> {
    if (!router) {
      if (!to && destination.value?.view === 'exam' && !await saveBeforeLeave()) return
      destination.value = to
      return
    }
    const query = { ...router.currentRoute.value.query }
    delete query.exam
    delete query.result
    if (to) query[to.view] = to.version
    if (replace) await router.replace({ query })
    else await router.push({ query })
  }

  function open(view: Destination['view'], item: ElearningLearnerAssessmentCourse, replace = false) {
    return navigate({ view, version: item.courseVersionId }, replace)
  }

  watch([page, destination], async ([el], [previous, from]) => {
    if (el && !el.hasAttribute('inert')) {
      if (!el.open) {
        if (typeof el.showModal === 'function') el.showModal()
        else el.open = true
      }
      if (typeof el.showModal === 'function') el.querySelector('h1')?.focus({ preventScroll: true })
    } else if (previous && from) {
      await nextTick()
      const card = Array.from(document.querySelectorAll<HTMLElement>('[data-course-version-id]'))
        .find(item => item.dataset.courseVersionId === from.version)
      card?.querySelector<HTMLButtonElement>(`[data-testid="elearning-${from.view === 'exam' ? 'start-exam' : 'view-result'}"]`)?.focus({ preventScroll: true })
      card?.scrollIntoView?.({ block: 'center' })
    }
  }, { flush: 'post' })

  return { course, destination, page, open, close: () => navigate(null, true) }
}
