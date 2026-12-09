/**
 * Whether the writer of a change had seen what the server took into the document from the record.
 *
 * These cases pin how the library lays out a document and an update: which entry a write of a map
 * key is inserted after, and what an update says about it. They are the cases the design verified
 * with a probe. When the library changes that layout, they fail first.
 */
import { describe, expect, it } from 'vitest'
import * as Y from 'yjs'

import { mergeVisibilityOf } from '../../src/collab/yjs-merge-visibility'
import type { YjsMergeEntry } from '../../src/collab/yjs-sync-service'

/** A server document with two fields, and a client that holds a copy of it. */
function setup(): { server: Y.Doc; client: Y.Doc } {
  const server = new Y.Doc()
  server.transact(() => {
    server.getMap('fields').set('f', 7)
    const text = new Y.Text()
    text.insert(0, 'a title')
    server.getMap('fields').set('title', text)
  }, 'seed')
  const client = new Y.Doc()
  Y.applyUpdate(client, Y.encodeStateAsUpdate(server))
  return { server, client }
}
function capture(doc: Y.Doc, change: () => void): Uint8Array {
  let made: Uint8Array | null = null
  const handler = (update: Uint8Array) => { made = update }
  doc.on('update', handler)
  doc.transact(change, 'local')
  doc.off('update', handler)
  if (!made) throw new Error('the change made no update')
  return made
}
const head = (doc: Y.Doc, key: string): YjsMergeEntry => {
  const item = (doc.getMap('fields') as unknown as { _map: Map<string, { id: { client: number; clock: number } }> })._map.get(key)!
  return { client: item.id.client, clock: item.id.clock }
}
/** The server takes a value into its document; the entry that holds it is the mark. */
function merge(server: Y.Doc, key: string, value: unknown): { mark: YjsMergeEntry; update: Uint8Array } {
  const update = capture(server, () => { server.getMap('fields').set(key, value as never) })
  return { mark: head(server, key), update }
}
const marks = (entries: Record<string, YjsMergeEntry>) => (fieldId: string): YjsMergeEntry | null => entries[fieldId] ?? null

describe('a change that sets a key the server took a value into', () => {
  it('by a writer that had not seen it: the entry follows the one that held the key before', () => {
    const { server, client } = setup()
    const before = head(server, 'f')
    const { mark } = merge(server, 'f', 12)
    const update = capture(client, () => { client.getMap('fields').set('f', 9) })
    const [item] = Y.decodeUpdate(update).structs as unknown as Array<{ origin: { client: number; clock: number } | null; parentSub: string | null; parent: unknown }>
    // The layout this rests on: the entry names what it follows, and not its key.
    expect(item.origin).toEqual(before)
    expect(item.parentSub).toBeNull()
    expect(mergeVisibilityOf(server, update, marks({ f: mark }))).toBe('unseen')
  })

  it('by a writer that had seen it: the entry follows the entry of the server', () => {
    const { server, client } = setup()
    const { mark, update: merged } = merge(server, 'f', 12)
    Y.applyUpdate(client, merged)
    const update = capture(client, () => { client.getMap('fields').set('f', 9) })
    const [item] = Y.decodeUpdate(update).structs as unknown as Array<{ origin: { client: number; clock: number } | null }>
    expect(item.origin).toEqual(mark)
    expect(mergeVisibilityOf(server, update, marks({ f: mark }))).toBe('seen')
  })

  it('by a writer that had seen a later write of the key by somebody else: seen', () => {
    const { server, client } = setup()
    const { mark, update: merged } = merge(server, 'f', 12)
    const other = new Y.Doc()
    Y.applyUpdate(other, Y.encodeStateAsUpdate(server))
    const later = capture(other, () => { other.getMap('fields').set('f', 20) })
    Y.applyUpdate(server, later)
    Y.applyUpdate(client, merged)
    Y.applyUpdate(client, later)
    const update = capture(client, () => { client.getMap('fields').set('f', 9) })
    expect(mergeVisibilityOf(server, update, marks({ f: mark }))).toBe('seen')
  })

  it('two values taken in one after the other and then replaced by a writer that saw both: the two entries of the server are one block, and a writer that saw only the first has not seen the second', () => {
    const { server, client } = setup()
    const late = new Y.Doc()
    Y.applyUpdate(late, Y.encodeStateAsUpdate(server))
    const firstMerge = merge(server, 'f', 12)
    Y.applyUpdate(late, firstMerge.update)
    const { mark, update: secondMerge } = merge(server, 'f', 15)
    expect(mark).toEqual({ client: firstMerge.mark.client, clock: firstMerge.mark.clock + 1 })
    // A writer that saw both replaces the value.
    Y.applyUpdate(client, firstMerge.update)
    Y.applyUpdate(client, secondMerge)
    Y.applyUpdate(server, capture(client, () => { client.getMap('fields').set('f', 20) }))
    // The layout this rests on: the two replaced entries are kept as one block of two.
    const block = Y.getItem(server.store, Y.createID(firstMerge.mark.client, firstMerge.mark.clock)) as unknown as { length: number }
    expect(block.length).toBe(2)

    // A second writer holds the second value as well, and not the write that came after it.
    const current = new Y.Doc()
    Y.applyUpdate(current, Y.encodeStateAsUpdate(late))
    Y.applyUpdate(current, secondMerge)

    const stale = capture(late, () => { late.getMap('fields').set('f', 9) })
    const [item] = Y.decodeUpdate(stale).structs as unknown as Array<{ origin: { client: number; clock: number } | null }>
    expect(item.origin).toEqual(firstMerge.mark)
    expect(mergeVisibilityOf(server, stale, marks({ f: mark }))).toBe('unseen')

    // The writer that saw the second value: seen.
    const fine = capture(current, () => { current.getMap('fields').set('f', 10) })
    expect((Y.decodeUpdate(fine).structs as unknown as Array<{ origin: { client: number; clock: number } | null }>)[0].origin).toEqual(mark)
    expect(mergeVisibilityOf(server, fine, marks({ f: mark }))).toBe('seen')
    // With the first value as the mark, both had seen it.
    expect(mergeVisibilityOf(server, stale, marks({ f: firstMerge.mark }))).toBe('seen')
  })

  it('a key that first appears with what the server took in, written by a writer that had not seen it: the entry follows none and names its key itself', () => {
    const { server, client } = setup()
    const { mark } = merge(server, 'added', 3)
    const update = capture(client, () => { client.getMap('fields').set('added', 4) })
    const [item] = Y.decodeUpdate(update).structs as unknown as Array<{ origin: unknown; parentSub: string | null; parent: unknown }>
    expect(item.origin).toBeNull()
    expect(item.parent).toBe('fields')
    expect(item.parentSub).toBe('added')
    expect(mergeVisibilityOf(server, update, marks({ added: mark }))).toBe('unseen')
  })

  it('two writes of the key by a writer that had not seen it, sent as one update: the second follows the first inside the update, and both count as not seen', () => {
    const { server, client } = setup()
    const { mark } = merge(server, 'f', 12)
    const first = capture(client, () => { client.getMap('fields').set('f', 8) })
    const second = capture(client, () => { client.getMap('fields').set('f', 9) })
    const update = Y.mergeUpdates([first, second])
    expect(mergeVisibilityOf(server, update, marks({ f: mark }))).toBe('unseen')
    // Seen, the same two writes are fine.
    const fresh = setup()
    const freshMerge = merge(fresh.server, 'f', 12)
    Y.applyUpdate(fresh.client, freshMerge.update)
    const one = capture(fresh.client, () => { fresh.client.getMap('fields').set('f', 8) })
    const two = capture(fresh.client, () => { fresh.client.getMap('fields').set('f', 9) })
    expect(mergeVisibilityOf(fresh.server, Y.mergeUpdates([one, two]), marks({ f: freshMerge.mark }))).toBe('seen')
  })

  it('five writes of the key, sent as one update: each follows the one before it inside the update, whichever of them it is, and the answer is that of the first', () => {
    const made = (seen: boolean) => {
      const { server, client } = setup()
      const { mark, update: merged } = merge(server, 'f', 12)
      if (seen) Y.applyUpdate(client, merged)
      const writes = [1, 2, 3, 4, 5].map((value) => capture(client, () => { client.getMap('fields').set('f', value) }))
      const update = Y.mergeUpdates(writes)
      // The layout this rests on: five entries of one writer, in the order of their numbers, each
      // of the later four following the one before it.
      const items = (Y.decodeUpdate(update).structs as unknown as Array<{ id: { client: number; clock: number }; origin: { client: number; clock: number } | null }>).filter((item) => item.origin !== undefined && item.origin !== null)
      expect(items).toHaveLength(5)
      for (let index = 1; index < items.length; index += 1) {
        expect(items[index].id.clock).toBe(items[index - 1].id.clock + 1)
        expect(items[index].origin).toEqual(items[index - 1].id)
      }
      return mergeVisibilityOf(server, update, marks({ f: mark }))
    }
    expect(made(false)).toBe('unseen')
    expect(made(true)).toBe('seen')
  })

  it('an update put together from the first and the third change of a writer, the second being with the server already: the third follows the second, which is not in the update, and is judged by it', () => {
    const { server, client } = setup()
    // The writer sets another key, then the key; the server has both. Then the server takes a
    // value into the key, which the writer does not see, and the writer sets the key again.
    const first = capture(client, () => { client.getMap('fields').set('other', 1) })
    const second = capture(client, () => { client.getMap('fields').set('f', 8) })
    Y.applyUpdate(server, first)
    Y.applyUpdate(server, second)
    const { mark } = merge(server, 'f', 12)
    const third = capture(client, () => { client.getMap('fields').set('f', 9) })
    expect(mergeVisibilityOf(server, third, marks({ f: mark }))).toBe('unseen')

    // No client sends this: the first and the third change as one update, with a gap between them.
    const forged = Y.mergeUpdates([first, third])
    const structs = Y.decodeUpdate(forged).structs as unknown as Array<{ id: { client: number; clock: number }; length: number; origin?: { client: number; clock: number } | null }>
    const entries = structs.filter((struct) => struct instanceof Y.Item)
    // The layout this rests on: two entries of one writer, one number apart, and the later one
    // follows the entry whose number lies between them: the very number at which the first ends.
    expect(structs).toHaveLength(3)
    expect(entries).toHaveLength(2)
    expect(entries[1].id.clock).toBe(entries[0].id.clock + 2)
    expect(entries[1].origin).toEqual({ client: entries[0].id.client, clock: entries[0].id.clock + entries[0].length })
    expect(mergeVisibilityOf(server, forged, marks({ f: mark }))).toBe('unseen')
  })

  it('a collaborative text set for the key by a writer that had not seen it: not seen; the characters of the text are not taken for writes of a key', () => {
    const { server, client } = setup()
    const { mark, update: merged } = merge(server, 'f', 12)
    const setText = (doc: Y.Doc) => capture(doc, () => {
      const text = new Y.Text()
      text.insert(0, 'typed')
      doc.getMap('fields').set('f', text)
    })
    expect(mergeVisibilityOf(server, setText(client), marks({ f: mark }))).toBe('unseen')
    const seen = new Y.Doc()
    Y.applyUpdate(seen, Y.encodeStateAsUpdate(server))
    expect(merged.length).toBeGreaterThan(0)
    expect(mergeVisibilityOf(server, setText(seen), marks({ f: mark }))).toBe('seen')
  })

  it('a writer that had not seen it and only removes the key: nothing of it writes the key, and what the server took in stays', () => {
    const { server, client } = setup()
    const { mark } = merge(server, 'f', 12)
    const update = capture(client, () => { client.getMap('fields').delete('f') })
    expect(mergeVisibilityOf(server, update, marks({ f: mark }))).toBe('seen')
    Y.applyUpdate(server, update)
    expect(server.getMap('fields').get('f')).toBe(12)
  })
})

describe('changes that are not in question', () => {
  it('a write of a key the server took nothing into, and typing into a text, whatever the writer had seen', () => {
    const { server, client } = setup()
    const { mark } = merge(server, 'f', 12)
    const otherKey = capture(client, () => { client.getMap('fields').set('g', 1) })
    expect(mergeVisibilityOf(server, otherKey, marks({ f: mark }))).toBe('seen')
    const typing = capture(client, () => { (client.getMap('fields').get('title') as Y.Text).insert(7, ' typed') })
    expect(mergeVisibilityOf(server, typing, marks({ f: mark }))).toBe('seen')
    const firstCharacters = capture(client, () => {
      const text = new Y.Text()
      client.getMap('fields').set('note', text)
      text.insert(0, 'new')
    })
    expect(mergeVisibilityOf(server, firstCharacters, marks({ f: mark }))).toBe('seen')
  })

  it('with nothing taken in, every write is fine', () => {
    const { server, client } = setup()
    merge(server, 'f', 12)
    const update = capture(client, () => { client.getMap('fields').set('f', 9) })
    expect(mergeVisibilityOf(server, update, () => null)).toBe('seen')
  })
})

describe('a change that cannot be attributed', () => {
  it('an entry that follows an entry found neither in the change nor in the document', () => {
    const { server, client } = setup()
    const { mark } = merge(server, 'f', 12)
    capture(client, () => { client.getMap('fields').set('f', 8) })
    const second = capture(client, () => { client.getMap('fields').set('f', 9) })
    expect(mergeVisibilityOf(server, second, marks({ f: mark }))).toBe('unattributable')
  })

  it('bytes that are not an update', () => {
    const { server } = setup()
    const { mark } = merge(server, 'f', 12)
    expect(mergeVisibilityOf(server, new Uint8Array([255, 255, 255, 1, 2, 3]), marks({ f: mark }))).toBe('unattributable')
  })
})
