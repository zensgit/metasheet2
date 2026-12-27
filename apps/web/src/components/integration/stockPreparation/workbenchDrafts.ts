import { inject, onMounted, onScopeDispose, provide, type InjectionKey } from 'vue'

type HasEdits = () => boolean
const draftsKey: InjectionKey<Set<HasEdits>> = Symbol('workbench drafts')

/** Editors keep their own values and save baselines. Only ask about mounted editors. */
export function useWorkbenchDraft(hasEdits: HasEdits): void {
  const drafts = inject(draftsKey, null)
  if (!drafts) return
  drafts.add(hasEdits)
  onScopeDispose(() => drafts.delete(hasEdits))
}

export function provideWorkbenchDrafts(bi: (zh: string, en: string) => string, ownEdits?: HasEdits) {
  const drafts = new Set<HasEdits>()
  if (ownEdits) drafts.add(ownEdits)
  provide(draftsKey, drafts)
  const dirty = () => Array.from(drafts).some(hasEdits => hasEdits())
  function warnBeforeUnload(event: BeforeUnloadEvent) {
    if (!dirty()) return
    event.preventDefault()
    event.returnValue = true
  }
  onMounted(() => window.addEventListener('beforeunload', warnBeforeUnload))
  onScopeDispose(() => window.removeEventListener('beforeunload', warnBeforeUnload))
  return () => !dirty() || window.confirm(bi('放弃未保存的修改？', 'Discard unsaved changes?'))
}
