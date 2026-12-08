import { computed, inject, provide, type InjectionKey, type Ref } from 'vue'
import type { OrgChipItem } from '../components/layout/shellOrgChipState'

export const orgOptionLabelsKey: InjectionKey<Readonly<Ref<ReadonlyMap<string, string>>>> = Symbol('orgOptionLabels')

export function provideOrgOptionLabels(profiles: Readonly<Ref<readonly OrgChipItem[]>>): void {
  provide(orgOptionLabelsKey, computed(() => {
    const counts = new Map<string, number>()
    for (const { name, orgId } of profiles.value) {
      const label = name || orgId
      counts.set(label, (counts.get(label) ?? 0) + 1)
    }
    const labels = new Map<string, string>()
    for (const { name, orgId } of profiles.value) {
      if (name) labels.set(orgId, counts.get(name) === 1 ? name : `${name} (${orgId})`)
    }
    return labels
  }))
}

/** Resolve display text for an option that the caller's own membership list supplies. */
export function useOrgOptionLabel(): (orgId: string) => string {
  const labels = inject(orgOptionLabelsKey, null)
  return orgId => labels?.value.get(orgId) ?? orgId
}
