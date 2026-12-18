/**
 * The sync service as the holder of record documents: what it does with each answer of the document
 * store, when it gives a document up, and what it never does with a record it could not retire.
 *
 * The store is the one kept in memory. A test steps in around a store operation to fail it, to lose
 * its answer, or to hold it while something else happens.
 */
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import * as Y from 'yjs'
import { YjsDocHeldElsewhereError, YjsDocUnavailableError, YjsSyncService } from '../../src/collab/yjs-sync-service'
import {
  MemoryYjsDocumentStore,
  seededMemoryStore,
  type MemoryDocumentWorld,
  type MemoryStoreOperation,
} from '../helpers/yjs-memory-document-store'

const R = 'rec_1'
const settle = (ms = 0) => new Promise<void>((resolve) => setTimeout(resolve, ms))
const fieldsOf = (doc: Y.Doc) => doc.getMap('fields').toJSON()
const edit = (doc: Y.Doc, key: string, value: unknown) => doc.getMap('fields').set(key, value as never)
const ops = (world: MemoryDocumentWorld, operation: MemoryStoreOperation) => world.log.filter((entry) => entry === `${operation}:${R}`).length

const services: YjsSyncService[] = []
function serviceOver(world: MemoryDocumentWorld, options: ConstructorParameters<typeof YjsSyncService>[1] = {}): YjsSyncService {
  const service = new YjsSyncService(new MemoryYjsDocumentStore(world), options)
  services.push(service)
  return service
}
function start(data: Record<string, unknown> = { f1: 'one' }, options: ConstructorParameters<typeof YjsSyncService>[1] = {}) {
  let version = 1
  let current = data
  const { world } = seededMemoryStore(async () => current, () => version)
  const service = serviceOver(world, options)
  return {
    world,
    service,
    writeRecord(next: Record<string, unknown>) {
      current = next
      version += 1
    },
  }
}
/** A gate a store operation waits at, and the function that opens it. */
function gate(): { wait: Promise<void>; open: () => void } {
  let open: () => void = () => undefined
  const wait = new Promise<void>((resolve) => { open = resolve })
  return { wait, open }
}

afterEach(async () => {
  // A case that set the clock of the test and did not get to put it back leaves none behind.
  vi.useRealTimers()
  vi.restoreAllMocks()
  for (const service of services.splice(0)) await service.destroy()
})

describe('the instance a service is', () => {
  it('is made anew for every service and never taken from the environment', () => {
    const a = start().service
    const b = start().service
    expect(a.instanceId).not.toBe(b.instanceId)
    expect(a.instanceId).toMatch(/^[0-9a-f-]{36}$/)
    const source = readFileSync(path.resolve(__dirname, '../../src/collab/yjs-sync-service.ts'), 'utf8')
    expect(source).toContain('readonly instanceId: string = randomUUID()')
    // Nothing a restarted process would have in common with its predecessor goes into it.
    const body = source.split('\n').filter((line) => !/^\s*(\/\/|\*|\/\*)/.test(line)).join('\n')
    expect(body).not.toMatch(/hostname|process\.pid|process\.env|os\./)
  })

  it('holds the documents it opens under its own id and a claim of its own', async () => {
    const { world, service } = start()
    await service.getOrCreateDoc(R)
    const control = world.control.get(R)!
    expect(control.owner).toBe(service.instanceId)
    expect(control.claim).toBeTruthy()
  })
})

describe('a document another instance holds', () => {
  it('is neither loaded nor rebuilt: the opener is told it is held elsewhere and the store is unchanged', async () => {
    const { world, service: holder } = start()
    const doc = await holder.getOrCreateDoc(R)
    edit(doc, 'f1', 'in progress')
    await settle()
    const before = { control: { ...world.control.get(R)! }, updates: world.updates.length }

    const other = serviceOver(world)
    await expect(other.getOrCreateDoc(R)).rejects.toBeInstanceOf(YjsDocHeldElsewhereError)
    await expect(other.getOrCreateDoc(R)).rejects.toBeInstanceOf(YjsDocUnavailableError)

    expect(other.getDoc(R)).toBeUndefined()
    expect({ control: { ...world.control.get(R)! }, updates: world.updates.length }).toEqual(before)
    // The holder is not disturbed.
    edit(doc, 'f1', 'still editing')
    await settle()
    expect(world.updates).toHaveLength(2)
    expect(holder.getDoc(R)).toBe(doc)
  })

  it('stays refused after its holder is gone without having given it up, for as long as the heartbeat of that holder is fresh', async () => {
    const { world, service: holder } = start()
    const doc = await holder.getOrCreateDoc(R)
    edit(doc, 'f1', 'unconfirmed')
    await settle()
    // The holder goes away with unconfirmed content: nothing is given up, the holder stays recorded.
    holder.setActivityProbe(() => true)
    await holder.destroy()
    expect(world.control.get(R)).toMatchObject({ owner: holder.instanceId, writtenSeq: 2, confirmedSeq: 1 })

    const next = serviceOver(world)
    await expect(next.getOrCreateDoc(R)).rejects.toBeInstanceOf(YjsDocHeldElsewhereError)
  })
})

describe('storing a change', () => {
  it('a stored change is neither confirmed nor ends anything', async () => {
    const { world, service } = start()
    const doc = await service.getOrCreateDoc(R)
    edit(doc, 'f1', 'a')
    edit(doc, 'f2', 'b')
    await settle()
    expect(world.control.get(R)).toMatchObject({ writtenSeq: 3, confirmedSeq: 1 })
    expect(service.getDoc(R)).toBe(doc)
    expect(service.getMetrics()).toMatchObject({ unsuccessfulCount: 0, quarantinedCount: 0 })
  })

  it.each<[string, (world: MemoryDocumentWorld) => void]>([
    ['the store fails before storing it', (world) => {
      world.before = (operation) => { if (operation === 'appendUpdate') throw new Error('connection lost') }
    }],
    ['the store stores it but the answer is lost', (world) => {
      world.after = (operation) => { if (operation === 'appendUpdate') throw new Error('answer lost') }
    }],
  ])('%s: the document ends, its generation is retired, and the next open reads the record', async (_label, breakStore) => {
    const { world, service } = start()
    const doc = await service.getOrCreateDoc(R)
    const opened = world.control.get(R)!.epoch
    vi.spyOn(console, 'error').mockImplementation(() => undefined)
    breakStore(world)
    edit(doc, 'f1', 'applied and relayed, not known to be stored')
    await settle()
    world.before = null
    world.after = null

    expect(service.getDoc(R)).toBeUndefined()
    expect(service.getMetrics()).toMatchObject({ unsuccessfulCount: 1, quarantinedCount: 0 })
    const retired = world.control.get(R)!
    expect(retired.epoch).not.toBe(opened)
    expect(retired).toMatchObject({ writtenSeq: 0, confirmedSeq: 0, owner: null, claim: null })

    const next = await service.getOrCreateDoc(R)
    expect(next).not.toBe(doc)
    expect(fieldsOf(next)).toEqual({ f1: 'one' })
  })

  it('a store that does not answer in time counts as not stored', async () => {
    const { world, service } = start({ f1: 'one' }, { writeDeadlineMs: 20 })
    const doc = await service.getOrCreateDoc(R)
    vi.spyOn(console, 'error').mockImplementation(() => undefined)
    const held = gate()
    world.before = (operation) => (operation === 'appendUpdate' ? held.wait : undefined)
    edit(doc, 'f1', 'stuck')
    await settle(60)
    expect(service.getDoc(R)).toBeUndefined()
    expect(service.getMetrics().unsuccessfulCount).toBe(1)
    // The statement lands after all: its generation is retired by then, and it stores nothing.
    held.open()
    await settle()
    expect(world.updates).toEqual([])
  })

  it('a stale answer ends the document through the invalidation it was given: record writes cancelled first, editors told last', async () => {
    const { world, service } = start()
    const order: string[] = []
    service.setSelfInvalidator(async (recordIds) => {
      order.push(`cancel ${recordIds.join(',')}`)
      await service.invalidateDocs(recordIds)
      order.push(`tell ${recordIds.join(',')}`)
    })
    const doc = await service.getOrCreateDoc(R)
    vi.spyOn(console, 'error').mockImplementation(() => undefined)
    // The control row no longer names this claim.
    world.control.set(R, { ...world.control.get(R)!, claim: 'the claim of a later open' })
    edit(doc, 'f1', 'under a claim that is no longer current')
    await settle()

    expect(order).toEqual([`cancel ${R}`, `tell ${R}`])
    expect(service.getDoc(R)).toBeUndefined()
    expect(world.updates).toEqual([])
    // The row was not this claim's to retire: it is left as it is, and the record is not marked.
    expect(world.control.get(R)).toMatchObject({ claim: 'the claim of a later open', writtenSeq: 1 })
    expect(service.getMetrics()).toMatchObject({ unsuccessfulCount: 1, quarantinedCount: 0 })
  })

  it('a document that was already ended does not end the document that took its place', async () => {
    const { world, service } = start()
    const first = await service.getOrCreateDoc(R)
    vi.spyOn(console, 'error').mockImplementation(() => undefined)
    const held = gate()
    world.before = (operation) => (operation === 'appendUpdate' ? held.wait : undefined)
    edit(first, 'f1', 'late')
    world.before = null
    await service.invalidateDocs([R])
    const reopening = service.getOrCreateDoc(R)
    held.open()
    const second = await reopening
    await settle()
    // The late write of the first document found its lease stale; the second document is untouched.
    expect(service.getDoc(R)).toBe(second)
    expect(service.getMetrics().unsuccessfulCount).toBe(0)
    expect(fieldsOf(second)).toEqual({ f1: 'one' })
  })
})

describe('one store call for a document at a time', () => {
  const R2 = 'rec_2'
  const appends = (world: MemoryDocumentWorld, recordId = R) => world.log.filter((entry) => entry === `appendUpdate:${recordId}`).length
  /** What the store holds for a record, loaded the way a later open loads it. */
  function stored(world: MemoryDocumentWorld, recordId = R): Record<string, unknown> {
    const doc = new Y.Doc()
    const snapshot = world.snapshots.get(recordId)
    if (snapshot) Y.applyUpdate(doc, snapshot.state)
    for (const row of world.updates.filter((update) => update.recordId === recordId)) Y.applyUpdate(doc, row.update)
    return fieldsOf(doc)
  }

  it('changes that are made while a store call is on its way wait, and go into the next call as one update, in the order they were made', async () => {
    const { world, service } = start()
    const doc = await service.getOrCreateDoc(R)
    const held = gate()
    world.before = (operation, recordId) => (operation === 'appendUpdate' && recordId === R ? held.wait : undefined)
    const text = new Y.Text()
    doc.getMap('fields').set('note', text)
    await settle()
    text.insert(text.length, 'a')
    text.insert(text.length, 'b')
    edit(doc, 'f2', 'two')
    text.insert(text.length, 'c')
    await settle(20)
    // One call is on its way, with the first change; the four made since wait.
    expect(appends(world)).toBe(1)
    world.before = null
    held.open()
    await settle(20)
    expect(appends(world)).toBe(2)
    expect(world.updates.filter((update) => update.recordId === R)).toHaveLength(2)
    expect(stored(world)).toMatchObject({ note: 'abc', f2: 'two', f1: 'one' })
    // Nothing waits any more: the next change is a call of its own.
    edit(doc, 'f3', 'three')
    await settle(20)
    expect(appends(world)).toBe(3)
    expect(stored(world)).toMatchObject({ note: 'abc', f2: 'two', f3: 'three' })
  })

  it('a document whose store call is held does not hold up the document of another record', async () => {
    const { world, service } = start()
    const doc = await service.getOrCreateDoc(R)
    const other = await service.getOrCreateDoc(R2)
    const held = gate()
    world.before = (operation, recordId) => (operation === 'appendUpdate' && recordId === R ? held.wait : undefined)
    for (let index = 0; index < 5; index += 1) edit(doc, `k${index}`, index)
    edit(other, 'f2', 'written meanwhile')
    await settle(20)
    expect(appends(world, R)).toBe(1)
    expect(appends(world, R2)).toBe(1)
    expect(stored(world, R2)).toMatchObject({ f2: 'written meanwhile' })
    world.before = null
    held.open()
    await settle(20)
    expect(appends(world, R)).toBe(2)
    expect(stored(world, R)).toMatchObject({ k0: 0, k4: 4 })
  })

  it('a document with changes that wait is not quiet: it is not given up before they are stored', async () => {
    const { world, service } = start()
    const doc = await service.getOrCreateDoc(R)
    const held = gate()
    world.before = (operation, recordId) => (operation === 'appendUpdate' && recordId === R ? held.wait : undefined)
    edit(doc, 'f2', 'first')
    edit(doc, 'f3', 'waits')
    await settle(10)
    await expect(service.releaseDoc(R)).resolves.toBe('kept')
    world.before = null
    held.open()
    await settle(20)
    expect(stored(world)).toMatchObject({ f2: 'first', f3: 'waits' })
    await expect(service.releaseDoc(R)).resolves.toBe('released')
    expect(world.control.get(R)).toMatchObject({ owner: null })
    expect(stored(world)).toMatchObject({ f2: 'first', f3: 'waits' })
  })

  it('a store call that is not stored ends the document, and what waited behind it is not sent', async () => {
    const { world, service } = start()
    const doc = await service.getOrCreateDoc(R)
    const held = gate()
    world.before = async (operation, recordId) => {
      if (operation !== 'appendUpdate' || recordId !== R) return
      await held.wait
      throw new Error('connection lost')
    }
    edit(doc, 'f2', 'first')
    edit(doc, 'f3', 'waits')
    edit(doc, 'f4', 'waits too')
    await settle(10)
    held.open()
    await settle(30)
    world.before = null
    await settle(30)
    expect(appends(world)).toBe(1)
    expect(service.getDoc(R)).toBeUndefined()
    expect(world.updates.filter((update) => update.recordId === R)).toEqual([])
  })

  it('what waited behind a store call that was not stored is not sent even when the invalidation that should end the document does nothing', async () => {
    const { world, service } = start()
    const doc = await service.getOrCreateDoc(R)
    // An invalidation that fails to end the document. With the invalidation the product wires, the
    // document is dropped before anything else happens, and this cannot occur; the case pins that
    // the round that met the failure stops by itself and does not rely on that.
    service.setSelfInvalidator(async () => undefined)
    const held = gate()
    world.before = async (operation, recordId) => {
      if (operation !== 'appendUpdate' || recordId !== R) return
      await held.wait
      throw new Error('connection lost')
    }
    edit(doc, 'f2', 'first')
    edit(doc, 'f3', 'waits')
    await settle(10)
    held.open()
    await settle(30)
    world.before = null
    await settle(30)
    expect(appends(world)).toBe(1)
    expect(world.updates.filter((update) => update.recordId === R)).toEqual([])
  })

  it('the orderly stop waits for the changes that wait, and gives the document up with all of them stored', async () => {
    const { world, service } = start()
    const doc = await service.getOrCreateDoc(R)
    const held = gate()
    world.before = (operation, recordId) => (operation === 'appendUpdate' && recordId === R ? held.wait : undefined)
    edit(doc, 'f2', 'first')
    edit(doc, 'f3', 'waits')
    await settle(10)
    const stopping = service.stop()
    await settle(20)
    expect(world.control.get(R)).toMatchObject({ owner: service.instanceId })
    world.before = null
    held.open()
    await stopping
    expect(world.control.get(R)).toMatchObject({ owner: null })
    expect(stored(world)).toMatchObject({ f2: 'first', f3: 'waits' })
  })
})

describe('retiring a generation', () => {
  it('an opener waits for a retirement that is under way and then reads the record', async () => {
    const { world, service, writeRecord } = start()
    const doc = await service.getOrCreateDoc(R)
    edit(doc, 'f1', 'refused content')
    await settle()
    const held = gate()
    world.before = (operation) => (operation === 'invalidate' ? held.wait : undefined)
    writeRecord({ f1: 'committed elsewhere' })
    const retiring = service.invalidateDocs([R])
    let reopened = false
    const reopening = service.getOrCreateDoc(R).then((next) => {
      reopened = true
      return next
    })
    await settle(20)
    // The opener neither loads the old generation nor retires it itself.
    expect(reopened).toBe(false)
    expect(ops(world, 'open')).toBe(1)
    held.open()
    await retiring
    expect(fieldsOf(await reopening)).toEqual({ f1: 'committed elsewhere' })
  })

  it('records this instance holds no document for are left alone', async () => {
    const { world, service } = start()
    await service.invalidateDocs([R, 'rec_other'])
    expect(world.log).toEqual([])
  })
})

describe('a record whose generation could not be retired', () => {
  async function marked() {
    const made = start()
    const doc = await made.service.getOrCreateDoc(R)
    edit(doc, 'f1', 'never reached the record')
    await settle()
    made.world.before = (operation) => { if (operation === 'invalidate') throw new Error('the retirement cannot be stored') }
    await expect(made.service.invalidateDocs([R])).rejects.toThrow('the retirement cannot be stored')
    return { ...made, held: { ...made.world.control.get(R)! } }
  }

  it('is marked by record: the mark outlives the document, and the store still names this instance as the holder', async () => {
    const { world, service, held } = await marked()
    expect(service.getDoc(R)).toBeUndefined()
    expect(service.getMetrics().quarantinedCount).toBe(1)
    expect(world.control.get(R)).toEqual(held)
    expect(held).toMatchObject({ owner: service.instanceId, writtenSeq: 2, confirmedSeq: 1 })
  })

  it.each<[string, (service: YjsSyncService) => Promise<unknown>]>([
    ['the release of the one record', (service) => service.releaseDoc(R)],
    ['the idle cleanup', (service) => service.cleanupIdleDocs(-1)],
    ['the end of the service', (service) => service.destroy()],
  ])('%s stores no snapshot, confirms nothing and does not give the document up', async (_label, path) => {
    const { world, service, held } = await marked()
    world.before = null
    await path(service)
    expect(world.log.filter((entry) => /^(release|confirm|invalidate|appendUpdate):/.test(entry)))
      .toEqual([`appendUpdate:${R}`, `invalidate:${R}`])
    expect(world.control.get(R)).toEqual(held)
    expect(world.snapshots.get(R)).toMatchObject({ seq: 1 })
  })

  it.each<[string, (service: YjsSyncService) => Promise<unknown>]>([
    ['the release of the one record', (service) => service.releaseDoc(R)],
    ['the idle cleanup', (service) => service.cleanupIdleDocs(-1)],
    ['the end of the service', (service) => service.destroy()],
  ])('a document that is in memory while its record is marked is dropped by %s, not given up', async (_label, path) => {
    const { world, service } = start()
    const doc = await service.getOrCreateDoc(R)
    // The state the rules do not reach by themselves, made by hand: a mark next to a held document.
    const held = { ...world.control.get(R)! }
    ;(service as unknown as { quarantined: Map<string, unknown> }).quarantined.set(R, { recordId: R, epoch: held.epoch, owner: held.owner, claim: held.claim })
    await path(service)
    expect(service.getDoc(R)).toBeUndefined()
    expect(world.log).toEqual([`open:${R}`])
    expect(world.control.get(R)).toEqual(held)
    expect(doc.isDestroyed).toBe(true)
  })

  it('the next open builds a new generation from the record and clears the mark; the marked generation is never loaded', async () => {
    const { world, service, held } = await marked()
    world.before = null
    const next = await service.getOrCreateDoc(R)
    expect(fieldsOf(next)).toEqual({ f1: 'one' })
    expect(world.control.get(R)!.epoch).not.toBe(held.epoch)
    expect(world.updates).toEqual([])
    expect(service.getMetrics().quarantinedCount).toBe(0)
  })

  it('a marked record is rebuilt even when the store would let the stored generation be loaded', async () => {
    const { world, service, held } = await marked()
    world.before = null
    // Made by hand: the row reads as given up clean, on the version the record has.
    world.control.set(R, { ...held, writtenSeq: 2, confirmedSeq: 2, owner: null, claim: null })
    const next = await service.getOrCreateDoc(R)
    expect(fieldsOf(next)).toEqual({ f1: 'one' })
    expect(world.control.get(R)!.epoch).not.toBe(held.epoch)
    expect(world.updates).toEqual([])
  })

  it('the mark stays while the store cannot open the record either', async () => {
    const { world, service } = await marked()
    world.before = () => { throw new Error('the store is down') }
    await expect(service.getOrCreateDoc(R)).rejects.toBeInstanceOf(YjsDocUnavailableError)
    expect(service.getMetrics().quarantinedCount).toBe(1)
  })
})

describe('what the service keeps for a record nobody has open', () => {
  /** The numbers the service keeps for opens that are under way. There is no other way to see them. */
  const openNumbers = (service: YjsSyncService): Map<string, number> => (service as unknown as { openGenerations: Map<string, number> }).openGenerations

  it('an open is taken off the table of opens under way in one place only, where it has finished: the number kept for it is noted and removed by that table', () => {
    const source = readFileSync(path.join(__dirname, '../../src/collab/yjs-sync-service.ts'), 'utf8')
    const touching = source.split('\n').map((line) => line.trim()).filter((line) => /this\.opening\s*(\.(delete|clear|set)\(|=[^=])/.test(line))
    expect(touching).toEqual([
      'this.opening.delete(recordId)',
      'this.opening.set(recordId, opened)',
    ])
    // The removal stands in the completion of the open itself, next to the removal of its number.
    const at = source.indexOf('this.opening.delete(recordId)')
    const before = source.slice(source.lastIndexOf('this.open(recordId).finally(', at), at)
    expect(before.split('\n').map((line) => line.trim())).toEqual([
      'this.open(recordId).finally(() => {',
      'if (this.opening.get(recordId) !== opened) return',
      '',
    ])
    expect(source).toContain('if (this.opening.has(recordId)) {\n        this.openGenerations.set(recordId, this.openGenerationOf(recordId) + 1)')
    const numbers = source.split('\n').map((line) => line.trim()).filter((line) => /this\.openGenerations\.(delete|clear|set)\(/.test(line))
    expect(numbers).toEqual([
      'this.openGenerations.delete(recordId)',
      'this.openGenerations.set(recordId, this.openGenerationOf(recordId) + 1)',
    ])
  })

  it('records that are written elsewhere and that this instance neither holds nor opens leave nothing behind, however many there are', async () => {
    const { service } = start()
    for (let round = 0; round < 3; round += 1) {
      await service.invalidateDocs(Array.from({ length: 200 }, (_, index) => `rec_other_${round}_${index}`))
    }
    expect(openNumbers(service).size).toBe(0)
  })

  it('a held record that is written elsewhere leaves nothing behind either, and neither does opening it again', async () => {
    const { service, writeRecord } = start()
    await service.getOrCreateDoc(R)
    writeRecord({ f1: 'committed elsewhere' })
    await service.invalidateDocs([R])
    expect(openNumbers(service).size).toBe(0)
    const next = await service.getOrCreateDoc(R)
    expect(fieldsOf(next)).toEqual({ f1: 'committed elsewhere' })
    expect(openNumbers(service).size).toBe(0)
  })

  it('an open that was under way when its record was written elsewhere does not publish what it read, opens again, and when it has finished nothing is kept', async () => {
    const { world, service, writeRecord } = start()
    const held = gate()
    let opens = 0
    world.after = async (operation) => {
      if (operation !== 'open') return
      opens += 1
      if (opens === 1) await held.wait
    }
    const opening = service.getOrCreateDoc(R)
    await settle(20)
    expect(opens).toBe(1)
    writeRecord({ f1: 'committed elsewhere' })
    await service.invalidateDocs([R])
    // The open is still under way: its number is kept for it.
    expect(openNumbers(service).get(R)).toBe(1)
    held.open()
    const doc = await opening
    expect(opens).toBe(2)
    expect(fieldsOf(doc)).toEqual({ f1: 'committed elsewhere' })
    expect(openNumbers(service).size).toBe(0)
  })

  it('the record is written elsewhere twice while one open of it is under way, the second time during the second read: neither read is published, and the third is', async () => {
    const { world, service, writeRecord } = start()
    const gates = [gate(), gate()]
    let opens = 0
    world.after = async (operation) => {
      if (operation !== 'open') return
      opens += 1
      if (opens <= 2) await gates[opens - 1].wait
    }
    const opening = service.getOrCreateDoc(R)
    await settle(20)
    expect(opens).toBe(1)
    writeRecord({ f1: 'first write elsewhere' })
    await service.invalidateDocs([R])
    gates[0].open()
    for (let waited = 0; opens < 2 && waited < 200; waited += 1) await settle(5)
    expect(opens).toBe(2)
    writeRecord({ f1: 'second write elsewhere' })
    await service.invalidateDocs([R])
    expect(openNumbers(service).get(R)).toBe(2)
    gates[1].open()
    const doc = await opening
    expect(opens).toBe(3)
    expect(fieldsOf(doc)).toEqual({ f1: 'second write elsewhere' })
    expect(openNumbers(service).size).toBe(0)
  })
})

describe('an open of a record that the service stopped waiting for', () => {
  /** Holds the first open of the record in the store, and counts how many opens run there at once. */
  function holdingTheFirstOpen(world: MemoryDocumentWorld) {
    const held = gate()
    const seen = { running: 0, most: 0, first: true }
    world.before = async (operation) => {
      if (operation !== 'open') return
      seen.running += 1
      seen.most = Math.max(seen.most, seen.running)
      if (seen.first) {
        seen.first = false
        await held.wait
      }
    }
    world.after = (operation) => { if (operation === 'open') seen.running -= 1 }
    return { held, seen }
  }

  it('for one record at most one open runs in the store: the next one starts when the earlier one has settled, so a later open is never overtaken', async () => {
    const { world, service } = start({ f1: 'one' }, { transactionDeadlineMs: 40 })
    const { held, seen } = holdingTheFirstOpen(world)
    // The store does not answer in time: the opener is told the document is unavailable.
    await expect(service.getOrCreateDoc(R)).rejects.toBeInstanceOf(YjsDocUnavailableError)
    expect(ops(world, 'open')).toBe(1)
    // That open is still running. The next opener starts nothing for the record and is told the same.
    await expect(service.getOrCreateDoc(R)).rejects.toBeInstanceOf(YjsDocUnavailableError)
    expect(ops(world, 'open')).toBe(1)
    // A third opener waits; the earlier open settles within its wait, and only then is the record opened again.
    const third = service.getOrCreateDoc(R)
    await settle(5)
    expect(ops(world, 'open')).toBe(1)
    held.open()
    const doc = await third
    expect(ops(world, 'open')).toBe(2)
    expect(seen.most).toBe(1)
    expect(fieldsOf(doc)).toEqual({ f1: 'one' })
    // The document that was handed out is the one the store holds: its changes are stored, and nothing ends it.
    edit(doc, 'f1', 'two')
    await settle()
    expect(service.getDoc(R)).toBe(doc)
    expect(world.updates).toHaveLength(1)
    expect(service.getMetrics().unsuccessfulCount).toBe(0)
  })

  it('a marked record is not retired again while such an open of it is still running', async () => {
    const { world, service } = start({ f1: 'one' }, { transactionDeadlineMs: 40 })
    const doc = await service.getOrCreateDoc(R)
    edit(doc, 'f1', 'never reached the record')
    await settle()
    world.before = (operation) => { if (operation === 'invalidate') throw new Error('the retirement cannot be stored') }
    await expect(service.invalidateDocs([R])).rejects.toThrow('the retirement cannot be stored')
    expect(service.getMetrics().quarantinedCount).toBe(1)
    const { held } = holdingTheFirstOpen(world)
    await expect(service.getOrCreateDoc(R)).rejects.toBeInstanceOf(YjsDocUnavailableError)
    const retirements = ops(world, 'invalidate')
    // A round of upkeep while that open runs: the record is left alone.
    await service.heartbeat()
    await settle()
    expect(ops(world, 'invalidate')).toBe(retirements)
    expect(service.getMetrics().quarantinedCount).toBe(1)
    // Once it has settled, the next round tries the retirement again. The generation it names is
    // gone by then (that open built a new one from the record), so the mark goes.
    held.open()
    await settle()
    await service.heartbeat()
    await settle()
    expect(ops(world, 'invalidate')).toBe(retirements + 1)
    expect(service.getMetrics().quarantinedCount).toBe(0)
    const again = await service.getOrCreateDoc(R)
    expect(fieldsOf(again)).toEqual({ f1: 'one' })
  })
})

describe('subscribing while a held document changes', () => {
  it.each(['invalidated', 'timed out'] as const)('does not reopen while the store release of a document that %s is still running', async (exit) => {
    const { world, service } = start({ f1: 'one' }, { transactionDeadlineMs: 20 })
    const original = await service.getOrCreateDoc(R)
    const entered = gate()
    const allowRelease = gate()
    world.before = (operation) => {
      if (operation !== 'release') return
      entered.open()
      return allowRelease.wait
    }
    vi.useFakeTimers()
    const release = service.releaseDoc(R)
    let subscriber: Promise<Y.Doc> | undefined
    try {
      await Promise.race([entered.wait, release.then(() => { throw new Error('release did not reach the store') })])
      if (exit === 'invalidated') {
        await service.invalidateDocs([R])
      } else {
        await vi.advanceTimersByTimeAsync(20)
        expect(await release).toBe('kept')
      }
      expect(service.getDoc(R)).toBeUndefined()
      subscriber = service.getOrCreateDoc(R)
      let answered = false
      const refused = expect(subscriber.finally(() => { answered = true })).rejects.toBeInstanceOf(YjsDocUnavailableError)
      // The subscriber waits within the limit of a store transaction, round after round, and is then
      // refused. The clock is moved on until it has its answer, and not further than ten limits.
      for (let step = 0; step < 10 && !answered; step += 1) await vi.advanceTimersByTimeAsync(20)
      expect(answered).toBe(true)
      await refused
      expect(ops(world, 'open')).toBe(1)

      allowRelease.open()
      await release
      const replacement = await service.getOrCreateDoc(R)
      expect(replacement).not.toBe(original)
      expect(service.getDoc(R)).toBe(replacement)
      expect(ops(world, 'open')).toBe(2)
    } finally {
      world.before = null
      allowRelease.open()
      await Promise.allSettled([release, subscriber])
      vi.useRealTimers()
    }
  })

  it('checks and reuses the replacement after an earlier held-document read returns', async () => {
    const { world, service } = start()
    const original = await service.getOrCreateDoc(R)
    const inspectEntered = gate()
    const inspectMayReturn = gate()
    world.after = (operation) => {
      if (operation !== 'inspect') return
      world.after = null
      inspectEntered.open()
      return inspectMayReturn.wait
    }
    const lateSubscriber = service.getOrCreateDoc(R)
    try {
      await Promise.race([inspectEntered.wait, lateSubscriber.then(() => { throw new Error('subscriber skipped inspection') })])
      await service.invalidateDocs([R])
      const replacement = await service.getOrCreateDoc(R)
      expect(replacement).not.toBe(original)
      const lease = { ...world.control.get(R) }
      const inspected = world.heartbeatLog.filter((operation) => operation === `inspect:${R}`).length

      inspectMayReturn.open()
      expect(await lateSubscriber).toBe(replacement)
      expect(service.getDoc(R)).toBe(replacement)
      expect(world.control.get(R)).toEqual(lease)
      expect(ops(world, 'open')).toBe(2)
      expect(world.heartbeatLog.filter((operation) => operation === `inspect:${R}`)).toHaveLength(inspected + 1)
    } finally {
      world.after = null
      inspectMayReturn.open()
      await Promise.allSettled([lateSubscriber])
    }
  })

  it.each(['released', 'kept'] as const)('waits for an active release that ends %s before choosing a document', async (outcome) => {
    const { world, service } = start()
    const original = await service.getOrCreateDoc(R)
    const releaseEntered = gate()
    const releaseMayFinish = gate()
    world.before = (operation) => {
      if (operation !== 'release') return
      releaseEntered.open()
      return releaseMayFinish.wait
    }
    const release = service.releaseDoc(R)
    let subscriber: Promise<Y.Doc> | undefined
    try {
      await Promise.race([releaseEntered.wait, release.then(() => { throw new Error('release never entered the store') })])
      subscriber = service.getOrCreateDoc(R)
      const nextTurn = new Promise<string>((resolve) => setImmediate(() => resolve('waiting')))
      expect(await Promise.race([subscriber.then(() => 'settled'), nextTurn])).toBe('waiting')
      expect(ops(world, 'open')).toBe(1)
      if (outcome === 'kept') {
        edit(original, 'f2', 'new change')
        await vi.waitFor(() => expect(service.writeMark(R)?.ackedSeq).toBe(2))
      }
      releaseMayFinish.open()
      expect(await release).toBe(outcome)
      const received = await subscriber
      expect(service.getDoc(R)).toBe(received)
      if (outcome === 'kept') {
        expect(received).toBe(original)
        expect(fieldsOf(received)).toEqual({ f1: 'one', f2: 'new change' })
        expect(ops(world, 'open')).toBe(1)
      } else {
        expect(received).not.toBe(original)
        expect(fieldsOf(received)).toEqual({ f1: 'one' })
        expect(ops(world, 'open')).toBe(2)
      }
    } finally {
      world.before = null
      releaseMayFinish.open()
      await Promise.allSettled([release, subscriber])
    }
  })

  it('a release that starts while the check of a subscriber is being read is waited for: the subscriber is not handed the document that is given up', async () => {
    const { world, service } = start()
    const original = await service.getOrCreateDoc(R)
    const inspectEntered = gate()
    const inspectMayReturn = gate()
    const releaseEntered = gate()
    const releaseMayFinish = gate()
    world.after = (operation) => {
      if (operation !== 'inspect') return
      world.after = null
      inspectEntered.open()
      return inspectMayReturn.wait
    }
    world.before = (operation) => {
      if (operation !== 'release') return
      releaseEntered.open()
      return releaseMayFinish.wait
    }
    const subscriber = service.getOrCreateDoc(R)
    let release: Promise<string> | undefined
    try {
      await Promise.race([inspectEntered.wait, subscriber.then(() => { throw new Error('the subscriber was not checked') })])
      release = service.releaseDoc(R)
      await Promise.race([releaseEntered.wait, release.then(() => { throw new Error('the release did not reach the store') })])
      // The check comes back while the release runs in the store: the document is still held, and
      // it is the one that was checked, but it is being released.
      inspectMayReturn.open()
      const nextTurn = new Promise<string>((resolve) => setImmediate(() => resolve('waiting')))
      expect(await Promise.race([subscriber.then(() => 'settled'), nextTurn])).toBe('waiting')
      releaseMayFinish.open()
      expect(await release).toBe('released')
      const received = await subscriber
      expect(received).not.toBe(original)
      expect(received.isDestroyed).toBe(false)
      expect(original.isDestroyed).toBe(true)
      expect(service.getDoc(R)).toBe(received)
      expect(ops(world, 'open')).toBe(2)
    } finally {
      world.before = null
      world.after = null
      inspectMayReturn.open()
      releaseMayFinish.open()
      await Promise.allSettled([subscriber, release])
    }
  })

  it('a subscriber that arrives while a release waits for its confirmation keeps the document: the release gives nothing up', async () => {
    const { world, service } = start()
    const doc = await service.getOrCreateDoc(R)
    edit(doc, 'f2', 'answered and not confirmed')
    await vi.waitFor(() => expect(service.writeMark(R)?.ackedSeq).toBe(2))
    const confirmEntered = gate()
    const confirmMayReturn = gate()
    world.before = (operation) => {
      if (operation !== 'confirm') return
      confirmEntered.open()
      return confirmMayReturn.wait
    }
    const release = service.releaseDoc(R)
    try {
      await Promise.race([confirmEntered.wait, release.then(() => { throw new Error('the release did not wait for a confirmation') })])
      // Nothing of the release is in the store yet, and nothing here says a release is under way.
      const handed = await service.getOrCreateDoc(R)
      expect(handed).toBe(doc)
      confirmMayReturn.open()
      expect(await release).toBe('kept')
      expect(ops(world, 'release')).toBe(0)
      expect(handed.isDestroyed).toBe(false)
      expect(service.getDoc(R)).toBe(handed)
      expect(world.control.get(R)).toMatchObject({ owner: service.instanceId, confirmedSeq: 2 })
      expect(ops(world, 'open')).toBe(1)
      // With nobody arriving during the wait, the same document is given up the next time.
      world.before = null
      expect(await service.releaseDoc(R)).toBe('released')
    } finally {
      world.before = null
      confirmMayReturn.open()
      await Promise.allSettled([release])
    }
  })

  it('what is held changes during every check: after three rounds the subscriber is told the document is unavailable, and it has opened nothing', async () => {
    const { world, service } = start()
    await service.getOrCreateDoc(R)
    const replacements: Y.Doc[] = []
    let rounds = 0
    world.after = async (operation) => {
      if (operation !== 'inspect' || !service.getDoc(R)) return
      rounds += 1
      // During the read of each check the document ends and another subscriber opens the record again.
      await service.invalidateDocs([R])
      replacements.push(await service.getOrCreateDoc(R))
    }
    try {
      await expect(service.getOrCreateDoc(R)).rejects.toBeInstanceOf(YjsDocUnavailableError)
      // Three checks, no fourth; and the only opens are the first one and the three of the others.
      expect(rounds).toBe(3)
      expect(replacements).toHaveLength(3)
      expect(ops(world, 'open')).toBe(4)
      expect(service.getDoc(R)).toBe(replacements[2])
      expect(replacements[2].isDestroyed).toBe(false)
    } finally {
      world.after = null
    }
    // Once what is held stays, the next subscriber gets it.
    await expect(service.getOrCreateDoc(R)).resolves.toBe(replacements[2])
    expect(ops(world, 'open')).toBe(4)
  })

  it('two subscribers whose checks were being read while the document was replaced both get the replacement, and neither opens the record', async () => {
    const { world, service } = start()
    const original = await service.getOrCreateDoc(R)
    const bothEntered = gate()
    const mayReturn = gate()
    let reads = 0
    world.after = (operation) => {
      if (operation !== 'inspect') return
      reads += 1
      if (reads === 2) {
        world.after = null
        bothEntered.open()
      }
      return mayReturn.wait
    }
    const first = service.getOrCreateDoc(R)
    const second = service.getOrCreateDoc(R)
    try {
      await bothEntered.wait
      await service.invalidateDocs([R])
      const replacement = await service.getOrCreateDoc(R)
      const generation = world.control.get(R)?.epoch
      mayReturn.open()
      const [a, b] = await Promise.all([first, second])
      expect(replacement).not.toBe(original)
      expect(a).toBe(replacement)
      expect(b).toBe(replacement)
      expect(ops(world, 'open')).toBe(2)
      expect(world.control.get(R)?.epoch).toBe(generation)
    } finally {
      world.after = null
      mayReturn.open()
      await Promise.allSettled([first, second])
    }
  })
})

describe('giving a document up', () => {
  it('a quiet document is confirmed up to what was answered, stored as a snapshot and given up, in that order', async () => {
    const { world, service } = start()
    const doc = await service.getOrCreateDoc(R)
    edit(doc, 'f2', 'kept in the document')
    await settle()
    expect(await service.releaseDoc(R)).toBe('released')
    expect(world.log).toEqual([`open:${R}`, `appendUpdate:${R}`, `confirm:${R}`, `release:${R}`])
    expect(world.control.get(R)).toMatchObject({ writtenSeq: 3, confirmedSeq: 3, owner: null, claim: null })
    expect(service.getDoc(R)).toBeUndefined()

    // Another instance loads it as it is: same generation, nothing rebuilt.
    const generation = world.control.get(R)!.epoch
    const other = serviceOver(world)
    expect(fieldsOf(await other.getOrCreateDoc(R))).toEqual({ f1: 'one', f2: 'kept in the document' })
    expect(world.control.get(R)).toMatchObject({ epoch: generation, owner: other.instanceId })
  })

  it.each<[string, (service: YjsSyncService, world: MemoryDocumentWorld) => (() => void)]>([
    ['a store write is on its way', (_service, world) => {
      const held = gate()
      world.before = (operation) => (operation === 'appendUpdate' ? held.wait : undefined)
      return held.open
    }],
    ['a record write is waiting or running', (service) => {
      service.setActivityProbe(() => true)
      return () => service.setActivityProbe(null)
    }],
  ])('a document is not given up while %s', async (_label, busy) => {
    const { world, service } = start()
    const doc = await service.getOrCreateDoc(R)
    const free = busy(service, world)
    edit(doc, 'f2', 'x')
    await settle()
    expect(await service.releaseDoc(R)).toBe('kept')
    await service.cleanupIdleDocs(-1)
    expect(service.getDoc(R)).toBe(doc)
    expect(ops(world, 'release')).toBe(0)
    expect(ops(world, 'confirm')).toBe(0)
    free()
    world.before = null
    await settle()
    expect(await service.releaseDoc(R)).toBe('released')
  })

  it.each([
    { arrival: 'a store write', append: true, probe: false },
    { arrival: 'a record write', append: false, probe: true },
    { arrival: 'both kinds of writes', append: true, probe: true },
  ])('rechecks quiet state after confirmation: $arrival arrived', async ({ append, probe }) => {
    const { world, service } = start()
    const doc = await service.getOrCreateDoc(R)
    edit(doc, 'f2', 'acknowledged')
    await vi.waitFor(() => expect(service.writeMark(R)?.ackedSeq).toBe(2))
    expect(world.control.get(R)).toMatchObject({ writtenSeq: 2, confirmedSeq: 1, owner: service.instanceId })
    const control = { ...world.control.get(R) }
    const snapshot = world.snapshots.get(R)
    expect(snapshot?.seq).toBe(1)
    const confirmEntered = gate()
    const confirmMayReturn = gate()
    const appendEntered = gate()
    const appendMayCommit = gate()
    world.before = (operation) => {
      if (operation === 'confirm') {
        confirmEntered.open()
        return confirmMayReturn.wait
      }
      if (operation === 'appendUpdate') {
        appendEntered.open()
        return appendMayCommit.wait
      }
    }
    const release = service.releaseDoc(R)
    try {
      await Promise.race([confirmEntered.wait, release.then(() => { throw new Error('release skipped confirmation') })])
      if (probe) service.setActivityProbe(() => true)
      if (append) {
        edit(doc, 'f3', 'waiting')
        await appendEntered.wait
      }
      expect(world.control.get(R)?.writtenSeq).toBe(2)

      confirmMayReturn.open()
      expect(await release).toBe('kept')
      expect(ops(world, 'release')).toBe(0)
      expect(service.getDoc(R)).toBe(doc)
      expect(world.control.get(R)).toEqual({ ...control, confirmedSeq: 2 })
      expect(world.snapshots.get(R)).toBe(snapshot)
    } finally {
      world.before = null
      service.setActivityProbe(null)
      confirmMayReturn.open()
      appendMayCommit.open()
      await Promise.allSettled([release])
    }
  })

  it('a confirmation that cannot be stored ends nothing: the document stays held and unconfirmed, and the next try stores it', async () => {
    const { world, service } = start()
    const doc = await service.getOrCreateDoc(R)
    edit(doc, 'f2', 'x')
    await settle()
    world.before = (operation) => { if (operation === 'confirm') throw new Error('confirm failed') }
    expect(await service.releaseDoc(R)).toBe('kept')
    expect(service.getDoc(R)).toBe(doc)
    expect(world.control.get(R)).toMatchObject({ writtenSeq: 2, confirmedSeq: 1, owner: service.instanceId })
    expect(service.getMetrics().unsuccessfulCount).toBe(0)
    expect(ops(world, 'release')).toBe(0)

    world.before = null
    expect(await service.releaseDoc(R)).toBe('released')
    expect(world.control.get(R)).toMatchObject({ writtenSeq: 3, confirmedSeq: 3, owner: null })
  })

  it('a change stored after the document was judged quiet stops the release: the document stays held and goes on', async () => {
    const { world, service } = start()
    const doc = await service.getOrCreateDoc(R)
    // The release is held before it reaches the store; a change is stored meanwhile.
    const held = gate()
    world.before = (operation) => (operation === 'release' ? held.wait : undefined)
    const releasing = service.releaseDoc(R)
    await settle()
    world.before = null
    edit(doc, 'f2', 'slipped in')
    await settle()
    expect(world.control.get(R)).toMatchObject({ writtenSeq: 2, confirmedSeq: 1 })
    held.open()

    expect(await releasing).toBe('kept')
    expect(service.getDoc(R)).toBe(doc)
    expect(world.control.get(R)).toMatchObject({ writtenSeq: 2, confirmedSeq: 1, owner: service.instanceId })
    expect(world.snapshots.get(R)).toMatchObject({ seq: 1 })
    expect(service.getMetrics().unsuccessfulCount).toBe(0)
    // It is given up later like any other quiet document, with the change in it.
    expect(await service.releaseDoc(R)).toBe('released')
    const other = serviceOver(world)
    expect(fieldsOf(await other.getOrCreateDoc(R))).toEqual({ f1: 'one', f2: 'slipped in' })
  })

  it('a change that arrives after the release is stored is not in the snapshot and is not stored: the document ends and the editors are told', async () => {
    const { world, service } = start()
    const told: string[][] = []
    service.setSelfInvalidator(async (recordIds) => {
      await service.invalidateDocs(recordIds)
      told.push([...recordIds])
    })
    const doc = await service.getOrCreateDoc(R)
    vi.spyOn(console, 'error').mockImplementation(() => undefined)
    // The release is stored; its answer is held; a change arrives meanwhile.
    const held = gate()
    world.after = (operation) => (operation === 'release' ? held.wait : undefined)
    const releasing = service.releaseDoc(R)
    await settle()
    world.after = null
    expect(world.control.get(R)).toMatchObject({ owner: null, writtenSeq: 2, confirmedSeq: 2 })
    // The write of that change has not reached the store yet when the release answers.
    const stuck = gate()
    world.before = (operation) => (operation === 'appendUpdate' ? stuck.wait : undefined)
    edit(doc, 'f2', 'after the release')
    world.before = null
    await settle()
    held.open()
    // Released in the store, but a change arrived meanwhile: the document is not dropped in silence.
    expect(await releasing).toBe('kept')
    expect(told).toEqual([])
    expect(service.getDoc(R)).toBe(doc)
    stuck.open()
    await settle()

    expect(told).toEqual([[R]])
    expect(service.getDoc(R)).toBeUndefined()
    // Nobody holds it, everything stored is confirmed, and the late change is nowhere.
    expect(world.control.get(R)).toMatchObject({ owner: null, claim: null, writtenSeq: 2, confirmedSeq: 2 })
    expect(world.updates).toEqual([])
    const other = serviceOver(world)
    expect(fieldsOf(await other.getOrCreateDoc(R))).toEqual({ f1: 'one' })
  })

  it('the judgment, the sequence number and the snapshot are taken without a wait between them', () => {
    const source = readFileSync(path.resolve(__dirname, '../../src/collab/yjs-sync-service.ts'), 'utf8')
    const from = source.indexOf('if (!this.isQuiet(recordId, entry) || entry.owedConfirm !== null || entry.confirmedSeq < entry.ackedSeq) return')
    const to = source.indexOf('this.store.release(entry.lease, snapshot)')
    expect(from).toBeGreaterThan(0)
    expect(to).toBeGreaterThan(from)
    const between = source.slice(from, to)
    expect(between).toContain('const quietSeq = entry.ackedSeq')
    expect(between).toContain('Y.encodeStateAsUpdate(entry.doc)')
    expect(between).not.toMatch(/\bawait\b/)
    // And the judgment itself is not asynchronous.
    expect(source).toMatch(/private isQuiet\(recordId: string, entry: HeldDocument\): boolean \{/)
  })

  it('a release that the store cannot run ends the document', async () => {
    const { world, service } = start()
    const doc = await service.getOrCreateDoc(R)
    vi.spyOn(console, 'error').mockImplementation(() => undefined)
    world.before = (operation) => { if (operation === 'release') throw new Error('release failed') }
    expect(await service.releaseDoc(R)).toBe('kept')
    await settle()
    expect(service.getDoc(R)).toBeUndefined()
    expect(doc.isDestroyed).toBe(true)
    expect(world.control.get(R)).toMatchObject({ owner: null, writtenSeq: 0 })
    expect(service.getMetrics().unsuccessfulCount).toBe(1)
  })

  it('a release under a lease that is no longer current ends the document', async () => {
    const { world, service } = start()
    const doc = await service.getOrCreateDoc(R)
    vi.spyOn(console, 'error').mockImplementation(() => undefined)
    world.control.set(R, { ...world.control.get(R)!, claim: 'the claim of a later open' })
    expect(await service.releaseDoc(R)).toBe('kept')
    await settle()
    expect(service.getDoc(R)).toBeUndefined()
    expect(doc.isDestroyed).toBe(true)
    expect(world.snapshots.get(R)).toMatchObject({ seq: 1 })
    expect(world.control.get(R)).toMatchObject({ claim: 'the claim of a later open', writtenSeq: 1 })
  })

  it('the same instance opens a document it gave up: a change of the earlier document that is still on its way is not stored', async () => {
    const { world, service } = start()
    const first = await service.getOrCreateDoc(R)
    expect(await service.releaseDoc(R)).toBe('released')
    const second = await service.getOrCreateDoc(R)
    expect(second).not.toBe(first)
    expect(world.control.get(R)).toMatchObject({ owner: service.instanceId, writtenSeq: 2, confirmedSeq: 2 })
    // The earlier document is gone; whatever is applied to it stores nothing.
    expect(first.isDestroyed).toBe(true)
    edit(second, 'f2', 'second document')
    await settle()
    expect(world.updates).toHaveLength(1)
    expect(world.control.get(R)).toMatchObject({ writtenSeq: 3 })
  })
})

describe('the end of a service', () => {
  it('gives up what is quiet, so the next instance loads it as it is', async () => {
    const { world, service } = start()
    const doc = await service.getOrCreateDoc(R)
    edit(doc, 'f2', 'x')
    await settle()
    const generation = world.control.get(R)!.epoch
    await service.destroy()
    expect(world.control.get(R)).toMatchObject({ epoch: generation, owner: null, writtenSeq: 3, confirmedSeq: 3 })

    const next = serviceOver(world)
    expect(fieldsOf(await next.getOrCreateDoc(R))).toEqual({ f1: 'one', f2: 'x' })
    expect(world.control.get(R)!.epoch).toBe(generation)
  })

  it('waits for the store writes that are on their way before it judges', async () => {
    const { world, service } = start()
    const doc = await service.getOrCreateDoc(R)
    const held = gate()
    world.before = (operation) => (operation === 'appendUpdate' ? held.wait : undefined)
    edit(doc, 'f2', 'x')
    world.before = null
    const ending = service.destroy()
    await settle(20)
    expect(ops(world, 'release')).toBe(0)
    held.open()
    await ending
    expect(world.control.get(R)).toMatchObject({ owner: null, writtenSeq: 3, confirmedSeq: 3 })
  })

  it('hands nothing out while it ends: a subscriber that arrives then is told the document is unavailable', async () => {
    const { world, service } = start()
    const doc = await service.getOrCreateDoc(R)
    const writeEntered = gate()
    const writeMayReturn = gate()
    world.before = (operation) => {
      if (operation !== 'appendUpdate') return
      writeEntered.open()
      return writeMayReturn.wait
    }
    edit(doc, 'f2', 'on its way to the store')
    await writeEntered.wait
    // The end of the service waits for the store write that is on its way; the document is still held.
    const ending = service.destroy()
    try {
      expect(service.getDoc(R)).toBe(doc)
      await expect(service.getOrCreateDoc(R)).rejects.toBeInstanceOf(YjsDocUnavailableError)
      expect(ops(world, 'open')).toBe(1)
    } finally {
      world.before = null
      writeMayReturn.open()
      await ending
    }
  })

  it('opens nothing afterwards', async () => {
    const { service } = start()
    await service.destroy()
    await expect(service.getOrCreateDoc(R)).rejects.toBeInstanceOf(YjsDocUnavailableError)
  })
})
