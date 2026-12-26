import { inject, type InjectionKey } from 'vue'
import { apiFetch } from '../../utils/api'

export const directorySessionGuard: InjectionKey<() => void> = Symbol('directorySessionGuard')

export function useDirectoryFetch(): typeof apiFetch {
  const check = inject(directorySessionGuard, null)
  if (!check) return apiFetch
  return (path, options) => apiFetch(path, {
    ...options,
    assertSession(headers) {
      check()
      options?.assertSession?.(headers)
    },
  })
}
