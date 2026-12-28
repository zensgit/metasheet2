import { inject, onMounted, onScopeDispose, provide, type InjectionKey } from 'vue'

type HasEdits = () => boolean
/** What leaving stops: a pull that waits for an answer here, or one that is still reading or writing.
 * `reading`: another project is opened before it is known whether the pull can write without this one on screen. */
export type PullStop = 'waiting' | 'reading' | 'running' | null
/** `nextProjectNo` is the project the same page shows next, or '' when the page closes. */
type StopsPull = (nextProjectNo: string) => PullStop
const draftsKey: InjectionKey<Set<HasEdits>> = Symbol('workbench drafts')
const pullsKey: InjectionKey<Set<StopsPull>> = Symbol('workbench pulls')

/** Editors keep their own values and save baselines. Only ask about mounted editors. */
export function useWorkbenchDraft(hasEdits: HasEdits): void {
  const drafts = inject(draftsKey, null)
  if (!drafts) return
  drafts.add(hasEdits)
  onScopeDispose(() => drafts.delete(hasEdits))
}

/** A pull runs in its panel. The page around it asks before leaving stops it. */
export function useWorkbenchPull(stopsPull: StopsPull): void {
  const pulls = inject(pullsKey, null)
  if (!pulls) return
  pulls.add(stopsPull)
  onScopeDispose(() => pulls.delete(stopsPull))
}

export function provideWorkbenchDrafts(bi: (zh: string, en: string) => string, ownEdits?: HasEdits) {
  const drafts = new Set<HasEdits>()
  if (ownEdits) drafts.add(ownEdits)
  provide(draftsKey, drafts)
  const dirty = () => Array.from(drafts).some(hasEdits => hasEdits())
  const pulls = new Set<StopsPull>()
  provide(pullsKey, pulls)
  const pullStop = (nextProjectNo = '') => Array.from(pulls, stopsPull => stopsPull(nextProjectNo)).find(Boolean) ?? null
  function warnBeforeUnload(event: BeforeUnloadEvent) {
    if (!dirty() && !pullStop()) return
    event.preventDefault()
    event.returnValue = true
  }
  onMounted(() => window.addEventListener('beforeunload', warnBeforeUnload))
  onScopeDispose(() => window.removeEventListener('beforeunload', warnBeforeUnload))
  /** One question for everything that leaving loses. `otherEdits`: edits that the caller would otherwise ask about itself. */
  function confirmLeave(nextProjectNo = '', otherEdits = false): boolean {
    const stop = pullStop(nextProjectNo)
    const edits = dirty() || otherEdits
    if (!stop) return !edits || window.confirm(bi('放弃未保存的修改？', 'Discard unsaved changes?'))
    const pull = stop === 'waiting'
      ? bi('拉取正在等您确认，现在离开就停在这里，还没写入的数据要重新拉取才有',
        'The pull is waiting for your answer. If you leave now it stops here, and what is not written yet needs another pull')
      : stop === 'reading' ? bi('还在读取 PLM，现在离开，这次拉取可能不会写入，要回来再拉取一次',
        'PLM is still being read. If you leave now this pull may not be written, and you need to come back and pull again')
      : bi('还在拉取数据，现在离开会停在半路，备料表可能不完整，要重新拉取才能补齐',
        'Data is still being pulled. If you leave now it stops halfway, and the sheet may be incomplete until you pull again')
    return window.confirm(`${pull}${edits ? bi('；没保存的修改也会丢失', '. Unsaved changes are lost too') : ''}${bi('。确定离开吗？', '. Leave anyway?')}`)
  }
  return { confirmLeave, pullStop }
}
