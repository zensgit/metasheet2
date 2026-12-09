/**
 * Whether the writer of an incoming change had seen what the server took into the document from
 * the record.
 *
 * When an automation writes a field and the server takes that value into a held document, a
 * client may have changed the same field without having seen it. Both wrote the same key of the
 * `fields` map at the same time; which value stays is decided by the ids of the two writers and
 * has nothing to do with who wrote first. So such a change is not applied: the document ends.
 *
 * It can be told from the change itself. An entry that sets a key of a map is inserted after the
 * entry that held the key before, and says which one that was. A writer that had seen the entry
 * of the server writes after that entry, or after a later one of the same key. A writer that had
 * not writes after an earlier one, or after none.
 *
 * This reads the structure of a document and of an update, which the library does not promise to
 * keep: a pinned unit test (the cases the design verified by a probe) fails first when it changes.
 */
import * as Y from 'yjs'
import type { YjsMergeEntry } from './yjs-sync-service'

/**
 * `seen`: no entry of the change writes a field whose value the server took in without its writer
 * having seen it. `unseen`: at least one does. `unattributable`: an entry of the change follows
 * an entry that is found neither in the change nor in the document.
 */
export type YjsMergeVisibility = 'seen' | 'unseen' | 'unattributable'

type Id = { client: number; clock: number }
type ListItem = { id: Id; length: number; left: ListItem | null; parent: unknown; parentSub: string | null }
type UpdateItem = { id: Id; length: number; origin: Id | null; parent: unknown; parentSub: string | null }

const holds = (item: { id: Id; length: number }, id: Id): boolean =>
  item.id.client === id.client && item.id.clock <= id.clock && id.clock < item.id.clock + item.length

/** The entry of the document that holds `id`, or null when the document does not have it. */
function itemOf(doc: Y.Doc, id: Id): ListItem | null {
  if (Y.getState(doc.store, id.client) <= id.clock) return null
  try {
    const found = Y.getItem(doc.store, Y.createID(id.client, id.clock)) as unknown
    return found instanceof Y.Item ? (found as unknown as ListItem) : null
  } catch {
    return null
  }
}

/**
 * True when the entry `origin` is the entry `mark` of the key or stands after it in the list of the key.
 *
 * The list is walked block by block, and one block can hold several entries: entries of one writer
 * with consecutive numbers that were both replaced are kept as one block. Two values the server
 * took in one after the other end up like that once somebody writes the key again. So when both
 * stand in the same block, their numbers decide: the later entry has the higher number.
 */
function standsAtOrAfter(fields: Y.Map<unknown>, key: string, origin: Id, mark: YjsMergeEntry): boolean {
  let at = -1
  let markAt = -1
  let index = 0
  let item = (fields as unknown as { _map: Map<string, ListItem> })._map.get(key) ?? null
  // From the newest block of the key to the oldest.
  for (; item; item = item.left, index += 1) {
    if (holds(item, origin)) at = index
    if (holds(item, mark)) markAt = index
  }
  if (at === -1 || markAt === -1) return false
  if (at !== markAt) return at < markAt
  return origin.clock >= mark.clock
}

export function mergeVisibilityOf(
  doc: Y.Doc,
  update: Uint8Array,
  mergeEntryOf: (fieldId: string) => YjsMergeEntry | null,
): YjsMergeVisibility {
  let structs: unknown[]
  try {
    structs = Y.decodeUpdate(update).structs as unknown[]
  } catch {
    return 'unattributable'
  }
  const fields = doc.getMap('fields')
  const items = structs.filter((struct): struct is UpdateItem => struct instanceof Y.Item) as UpdateItem[]
  // The entries of the change by writer, so that the entry an entry follows is found without going
  // through all of them every time. An update lists the entries of a writer in the order of their
  // numbers, which the search below relies on. In an update built otherwise an entry may not be
  // found here; it is then looked for in the document, is not there, and the change is refused.
  const byWriter = new Map<number, UpdateItem[]>()
  for (const item of items) {
    const list = byWriter.get(item.id.client)
    if (list) list.push(item)
    else byWriter.set(item.id.client, [item])
  }
  const withinChange = (id: Id, except: UpdateItem): UpdateItem | undefined => {
    const list = byWriter.get(id.client)
    if (!list) return undefined
    let low = 0
    let high = list.length - 1
    while (low <= high) {
      const middle = (low + high) >> 1
      const candidate = list[middle]
      if (id.clock < candidate.id.clock) high = middle - 1
      else if (id.clock >= candidate.id.clock + candidate.length) low = middle + 1
      else return candidate === except ? undefined : candidate
    }
    return undefined
  }
  /**
   * For an entry of the change: the key of `fields` it writes (null when it writes none), and the
   * entry of the document its chain follows (null when it follows none).
   */
  const resolved = new Map<UpdateItem, { key: string | null; follows: Id | null } | 'unattributable'>()
  const resolve = (item: UpdateItem, depth: number): { key: string | null; follows: Id | null } | 'unattributable' => {
    const known = resolved.get(item)
    if (known) return known
    let answer: { key: string | null; follows: Id | null } | 'unattributable'
    if (!item.origin) {
      // It names its parent and its key itself.
      answer = { key: item.parent === 'fields' && typeof item.parentSub === 'string' ? item.parentSub : null, follows: null }
    } else {
      const origin = item.origin
      const within = depth < items.length ? withinChange(origin, item) : undefined
      if (within) {
        // It follows an entry of the same change: it writes what that entry writes, and the chain
        // follows what that entry follows.
        answer = resolve(within, depth + 1)
      } else {
        const inDocument = itemOf(doc, origin)
        if (!inDocument) answer = 'unattributable'
        else answer = { key: inDocument.parent === fields && typeof inDocument.parentSub === 'string' ? inDocument.parentSub : null, follows: origin }
      }
    }
    resolved.set(item, answer)
    return answer
  }
  let unseen = false
  for (const item of items) {
    const answer = resolve(item, 0)
    if (answer === 'unattributable') return 'unattributable'
    if (answer.key === null) continue
    const mark = mergeEntryOf(answer.key)
    if (!mark) continue
    if (!answer.follows || !standsAtOrAfter(fields, answer.key, answer.follows, mark)) unseen = true
  }
  return unseen ? 'unseen' : 'seen'
}
