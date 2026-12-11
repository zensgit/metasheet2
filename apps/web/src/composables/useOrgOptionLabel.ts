import { computed, inject, provide, toValue, type ComputedRef, type InjectionKey, type MaybeRefOrGetter, type Ref } from 'vue'
import { orgChipFullName, type OrgChipItem } from '../components/layout/shellOrgChipState'

export const orgOptionLabelsKey: InjectionKey<Readonly<Ref<ReadonlyMap<string, string>>>> = Symbol('orgOptionLabels')

// Repeated full names, including a name equal to an unnamed org's raw id, become `name (orgId)`.
export function useOrgOptionLabelMap(
  profiles: MaybeRefOrGetter<readonly OrgChipItem[]>,
): ComputedRef<ReadonlyMap<string, string>> {
  return computed(() => {
    const items = toValue(profiles)
    const counts = new Map<string, number>()
    for (const item of items) {
      const label = orgChipFullName(item)
      counts.set(label, (counts.get(label) ?? 0) + 1)
    }
    const labels = new Map<string, string>()
    for (const item of items) {
      const plain = orgChipFullName(item)
      labels.set(item.orgId, item.name && counts.get(plain) !== 1 ? `${plain} (${item.orgId})` : plain)
    }
    return labels
  })
}

export function provideOrgOptionLabels(profiles: Readonly<Ref<readonly OrgChipItem[]>>): void {
  provide(orgOptionLabelsKey, useOrgOptionLabelMap(profiles))
}

/** Resolve display text for an option that the caller's own membership list supplies. */
export function useOrgOptionLabel(): (orgId: string) => string {
  const labels = inject(orgOptionLabelsKey, null)
  return orgId => labels?.value.get(orgId) ?? orgId
}
