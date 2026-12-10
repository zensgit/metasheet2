/**
 * The heartbeat of a sync service instance, and what a round of it does: the heartbeat itself, the
 * retirements that could not be stored earlier, and the check of every document the instance
 * believes it holds. Also the same check before a held document is handed to one more subscriber.
 *
 * The store is the one kept in memory, with a clock the test moves. Everything here is one store
 * and several service instances over it; nothing here starts a second process.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import * as Y from 'yjs'
import { YjsDocHeldElsewhereError, YjsDocUnavailableError, YjsSyncService } from '../../src/collab/yjs-sync-service'
import { MemoryYjsDocumentStore, seededMemoryStore, type MemoryDocumentWorld } from '../helpers/yjs-memory-document-store'

const R = 'rec_1'
const EXPIRY = 10
const settle = (ms = 0) => new Promise<void>((resolve) => setTimeout(resolve, ms))
const fieldsOf = (doc: Y.Doc) => doc.getMap('fields').toJSON()
const edit = (doc: Y.Doc, key: string, value: unknown) => doc.getMap('fields').set(key, value as never)
function gate(): { wait: Promise<void>; open: () => void } {
  let open: () => void = () => undefined
  const wait = new Promise<void>((resolve) => { open = resolve })
  return { wait, open }
}

const services: YjsSyncService[] = []
function start(data: Record<string, unknown> = { f1: 'one' }) {
  let version = 1
  let current: Record<string, unknown> | null = data
  const clock = { seconds: 1_000 }
  const { world } = seededMemoryStore(async () => current, () => version)
  world.now = () => clock.seconds
  const service = (): { service: YjsSyncService; told: string[][] } => {
    const one = new YjsSyncService(new MemoryYjsDocumentStore(world, { holderExpirySeconds: EXPIRY }))
    const told: string[][] = []
    one.setSelfInvalidator(async (recordIds) => {
      await one.invalidateDocs(recordIds)
      told.push([...recordIds])
    })
    services.push(one)
    return { service: one, told }
  }
  return {
    world,
    clock,
    service,
    /** An authoritative write made somewhere this instance does not see. */
    writeRecord(next: Record<string, unknown> | null) {
      current = next
      version += 1
      return version
    },
  }
}
const beats = (world: MemoryDocumentWorld, instanceId: string) => world.heartbeatLog.filter((entry) => entry === `beat:${instanceId}`).length

afterEach(async () => {
  vi.restoreAllMocks()
  for (const service of services.splice(0)) await service.destroy()
})

describe('the heartbeat of an instance', () => {
  it('is written before the first claim and again by every round', async () => {
    const { world, service: make } = start()
    const { service } = make()
    await service.getOrCreateDoc(R)
    expect(world.heartbeatLog[0]).toBe(`beat:${service.instanceId}`)
    expect(world.log[0]).toBe(`open:${R}`)
    await service.heartbeat()
    await service.heartbeat()
    expect(beats(world, service.instanceId)).toBe(3)
  })

  it('a tick that comes while the heartbeat statement of an earlier tick is on its way sends no second one', async () => {
    const { world, service: make } = start()
    const { service } = make()
    const held = gate()
    world.before = (operation) => (operation === 'beat' ? held.wait : undefined)
    const first = service.heartbeat()
    const second = service.heartbeat()
    await settle()
    expect(beats(world, service.instanceId)).toBe(1)
    held.open()
    await Promise.all([first, second])
    world.before = null
    await service.heartbeat()
    expect(beats(world, service.instanceId)).toBe(2)
  })

  it('the heartbeat does not wait for the check of an earlier tick: while that check is held up, every tick still writes one, and no second check starts', async () => {
    const { world, service: make } = start()
    const { service } = make()
    await service.getOrCreateDoc(R)
    const written = beats(world, service.instanceId)
    expect(world.heartbeatLog.filter(entry => entry.startsWith('inspect'))).toEqual([`inspect:${R}`])
    const afterOpen = world.heartbeatLog.length
    const inspections = () => world.heartbeatLog.slice(afterOpen).filter((entry) => entry.startsWith('inspect')).length
    // The read of the check hangs.
    const held = gate()
    world.before = (operation) => (operation === 'inspect' ? held.wait : undefined)
    const first = service.heartbeat()
    await settle()
    expect(beats(world, service.instanceId)).toBe(written + 1)
    expect(inspections()).toBe(1)
    // Two more ticks come while it hangs.
    const second = service.heartbeat()
    await settle()
    const third = service.heartbeat()
    await settle()
    expect(beats(world, service.instanceId)).toBe(written + 3)
    expect(inspections()).toBe(1)
    held.open()
    await Promise.all([first, second, third])
    world.before = null
    await service.heartbeat()
    expect(inspections()).toBe(2)
  })

  it('no timer runs unless an interval is given; with one, ticks come by themselves', async () => {
    const { world } = start()
    const quiet = new YjsSyncService(new MemoryYjsDocumentStore(world, { holderExpirySeconds: EXPIRY }))
    const ticking = new YjsSyncService(new MemoryYjsDocumentStore(world, { holderExpirySeconds: EXPIRY }), { heartbeatIntervalMs: 15 })
    services.push(quiet, ticking)
    await settle(120)
    expect(beats(world, quiet.instanceId)).toBe(0)
    expect(beats(world, ticking.instanceId)).toBeGreaterThanOrEqual(2)
    await ticking.destroy()
    const stopped = beats(world, ticking.instanceId)
    await settle(60)
    expect(beats(world, ticking.instanceId)).toBe(stopped)
  })

  it('a heartbeat that cannot be stored ends no document and concludes nothing; the next claim writes one first', async () => {
    const { world, service: make } = start()
    const { service, told } = make()
    const doc = await service.getOrCreateDoc(R)
    vi.spyOn(console, 'error').mockImplementation(() => undefined)
    world.before = (operation) => { if (operation === 'beat') throw new Error('the store is down') }
    await service.heartbeat()
    expect(service.getDoc(R)).toBe(doc)
    expect(told).toEqual([])
    expect(world.heartbeatLog.filter((entry) => entry.startsWith('inspect'))).toEqual([`inspect:${R}`])
    world.before = null
    const before = beats(world, service.instanceId)
    await service.getOrCreateDoc('rec_2')
    expect(beats(world, service.instanceId)).toBe(before + 1)
  })
})

describe('a holder that is gone', () => {
  it('with unconfirmed content: the next instance is refused while the heartbeat of the holder is fresh, and takes the document over once it is stale', async () => {
    const { world, clock, service: make } = start()
    const { service: holder } = make()
    const doc = await holder.getOrCreateDoc(R)
    edit(doc, 'f1', 'unconfirmed')
    await settle()
    // The holder goes away without giving the document up: it is not quiet.
    holder.setActivityProbe(() => true)
    await holder.destroy()
    const left = { ...world.control.get(R)! }
    expect(left).toMatchObject({ owner: holder.instanceId, writtenSeq: 2, confirmedSeq: 1 })

    const { service: next } = make()
    clock.seconds += EXPIRY - 3
    await expect(next.getOrCreateDoc(R)).rejects.toBeInstanceOf(YjsDocHeldElsewhereError)
    expect(world.control.get(R)).toEqual(left)

    clock.seconds += 5
    const taken = await next.getOrCreateDoc(R)
    // A new generation, built from the record: the unconfirmed content is not carried over.
    expect(fieldsOf(taken)).toEqual({ f1: 'one' })
    const control = world.control.get(R)!
    expect(control.epoch).not.toBe(left.epoch)
    expect(control).toMatchObject({ owner: next.instanceId, writtenSeq: 1, confirmedSeq: 1 })
    expect(world.updates).toEqual([])
  })

  it('with everything confirmed: what was stored is carried over to the new generation', async () => {
    const { world, clock, service: make } = start()
    const { service: holder } = make()
    const doc = await holder.getOrCreateDoc(R)
    edit(doc, 'f2', 'confirmed')
    await settle()
    // Confirmed in the store, then the holder goes away without a release.
    const lease = { recordId: R, epoch: world.control.get(R)!.epoch, owner: holder.instanceId, claim: world.control.get(R)!.claim! }
    await new MemoryYjsDocumentStore(world).confirm(lease, 2, null)
    holder.setActivityProbe(() => true)
    await holder.destroy()

    clock.seconds += EXPIRY + 1
    const { service: next } = make()
    const taken = await next.getOrCreateDoc(R)
    expect(fieldsOf(taken)).toEqual({ f1: 'one', f2: 'confirmed' })
    expect(world.control.get(R)!.epoch).not.toBe(lease.epoch)
    expect(world.control.get(R)).toMatchObject({ owner: next.instanceId, writtenSeq: 2, confirmedSeq: 2 })
  })
})

describe('what a round checks about the documents it holds', () => {
  /** A holds R; its heartbeat goes stale; B takes R over. A is still running. */
  async function takenOver() {
    const made = start()
    const a = made.service()
    const doc = await a.service.getOrCreateDoc(R)
    made.clock.seconds += EXPIRY + 1
    const b = made.service()
    const taken = await b.service.getOrCreateDoc(R)
    return { ...made, a, b, doc, taken, control: { ...made.world.control.get(R)! } }
  }

  it('a holder whose document was taken over finds out in its next round: the document ends, its editors are told, and nothing of the new holder is touched', async () => {
    const { world, a, b, doc, control } = await takenOver()
    vi.spyOn(console, 'error').mockImplementation(() => undefined)
    expect(a.service.getDoc(R)).toBe(doc)

    await a.service.heartbeat()
    await settle()

    expect(a.told).toEqual([[R]])
    expect(a.service.getDoc(R)).toBeUndefined()
    // Not this instance's to retire: the row is as the new holder left it, and the record is not marked.
    expect(world.control.get(R)).toEqual(control)
    expect(a.service.getMetrics().quarantinedCount).toBe(0)
    expect(b.told).toEqual([])
    // Later rounds have nothing left to say about it.
    await a.service.heartbeat()
    await settle()
    expect(a.told).toEqual([[R]])
  })

  it('the same check runs before a held document is handed to one more subscriber', async () => {
    const { a, control, world } = await takenOver()
    vi.spyOn(console, 'error').mockImplementation(() => undefined)
    // No round has run since the takeover. A subscriber arrives on the earlier holder.
    await expect(a.service.getOrCreateDoc(R)).rejects.toBeInstanceOf(YjsDocHeldElsewhereError)
    expect(a.told).toEqual([[R]])
    expect(a.service.getDoc(R)).toBeUndefined()
    expect(world.control.get(R)).toEqual(control)
  })

  it('a record written by someone else ends the document within a round, and a reopened document reads the record', async () => {
    const { service: make, writeRecord, world } = start()
    const { service, told } = make()
    vi.spyOn(console, 'error').mockImplementation(() => undefined)
    const doc = await service.getOrCreateDoc(R)
    await service.heartbeat()
    expect(told).toEqual([])

    writeRecord({ f1: 'written elsewhere' })
    await service.heartbeat()
    await settle()

    expect(told).toEqual([[R]])
    expect(service.getDoc(R)).toBeUndefined()
    expect(world.control.get(R)).toMatchObject({ owner: null, writtenSeq: 0 })
    const reopened = await service.getOrCreateDoc(R)
    expect(reopened).not.toBe(doc)
    expect(fieldsOf(reopened)).toEqual({ f1: 'written elsewhere' })
  })

  it('a record written by someone else is also found before a held document is handed to one more subscriber', async () => {
    const { service: make, writeRecord } = start()
    const { service, told } = make()
    vi.spyOn(console, 'error').mockImplementation(() => undefined)
    const doc = await service.getOrCreateDoc(R)
    writeRecord({ f1: 'written elsewhere' })
    const again = await service.getOrCreateDoc(R)
    expect(again).not.toBe(doc)
    expect(fieldsOf(again)).toEqual({ f1: 'written elsewhere' })
    expect(told).toEqual([[R]])
  })

  it('a record that is gone ends the document', async () => {
    const { service: make, writeRecord } = start()
    const { service, told } = make()
    vi.spyOn(console, 'error').mockImplementation(() => undefined)
    await service.getOrCreateDoc(R)
    writeRecord(null)
    await service.heartbeat()
    await settle()
    expect(told).toEqual([[R]])
    expect(service.getDoc(R)).toBeUndefined()
  })

  it('a record write of this instance that returns after the read of a round was sent is not taken for a write of someone else', async () => {
    const { world, service: make, writeRecord } = start()
    const { service, told } = make()
    const doc = await service.getOrCreateDoc(R)
    // The read of the round has read the record at version 1 and its answer is on its way.
    const held = gate()
    world.before = (operation) => (operation === 'inspect' ? held.wait : undefined)
    const round = service.heartbeat()
    await settle()
    world.before = null
    // Meanwhile a record write of this instance commits and returns: the record is at version 2,
    // and so is the document.
    const version = writeRecord({ f1: 'written by this instance' })
    const mark = service.writeMark(R)!
    await service.recordWritten(R, mark, version)
    expect(service.baseVersionOf(R)).toBe(2)
    held.open()
    await round
    await settle()

    // The answer said version 1; the document stands on 2. Nothing is concluded from it this round.
    expect(told).toEqual([])
    expect(service.getDoc(R)).toBe(doc)
    // The next round reads version 2 and agrees.
    await service.heartbeat()
    await settle()
    expect(told).toEqual([])
    expect(service.getDoc(R)).toBe(doc)
  })

  it('a record whose record write is running is left for the next round; one whose write is only waiting is not', async () => {
    const { service: make, writeRecord } = start()
    const { service, told } = make()
    vi.spyOn(console, 'error').mockImplementation(() => undefined)
    const doc = await service.getOrCreateDoc(R)
    writeRecord({ f1: 'the write that is running has already committed' })
    // A record write of this instance is with the write service: it may have committed already.
    service.setWriteProbe(() => true)
    // Another one is waiting behind it, which by itself holds nothing up.
    service.setActivityProbe(() => true)
    await service.heartbeat()
    await settle()
    expect(told).toEqual([])
    expect(service.getDoc(R)).toBe(doc)
    // Nothing is running any more; a write is still waiting. The difference counts now.
    service.setWriteProbe(null)
    await service.heartbeat()
    await settle()
    expect(told).toEqual([[R]])
  })

  it('a document that was ended and reopened while the read of a round was under way is not judged by that read', async () => {
    const { world, service: make } = start()
    const { service, told } = make()
    const first = await service.getOrCreateDoc(R)
    const held = gate()
    world.before = (operation) => (operation === 'inspect' ? held.wait : undefined)
    const round = service.heartbeat()
    await settle()
    world.before = null
    await service.invalidateDocs([R])
    const second = await service.getOrCreateDoc(R)
    expect(second).not.toBe(first)
    held.open()
    await round
    await settle()
    expect(service.getDoc(R)).toBe(second)
    expect(told).toEqual([])
    expect(service.getMetrics().unsuccessfulCount).toBe(0)
  })

  it.each([false, true])('a failed read preserves the cached document and refuses only the new subscription (record changed: %s)', async (changed) => {
    const { world, service: make, writeRecord } = start()
    const { service, told } = make()
    vi.spyOn(console, 'error').mockImplementation(() => undefined)
    const doc = await service.getOrCreateDoc(R)
    if (changed) writeRecord({ f1: 'written elsewhere' })
    const writes = [...world.log]
    world.before = (operation) => { if (operation === 'inspect') throw new Error('read failed') }
    await service.heartbeat()
    await settle()
    expect(told).toEqual([])
    expect(service.getDoc(R)).toBe(doc)
    await expect(service.getOrCreateDoc(R)).rejects.toBeInstanceOf(YjsDocUnavailableError)
    expect(service.getDoc(R)).toBe(doc)
    expect(told).toEqual([])
    expect(world.log).toEqual(writes)
    world.before = null
    const next = await service.getOrCreateDoc(R)
    if (changed) {
      expect(next).not.toBe(doc)
      expect(fieldsOf(next)).toEqual({ f1: 'written elsewhere' })
    } else {
      expect(next).toBe(doc)
      expect(told).toEqual([])
    }
  })

  it('a read that fails is counted, so that documents that are not being checked can be seen', async () => {
    const { world, service: make } = start()
    const { service } = make()
    vi.spyOn(console, 'error').mockImplementation(() => undefined)
    await service.getOrCreateDoc(R)
    expect(service.getMetrics().heldCheckFailureCount).toBe(0)
    world.before = (operation) => { if (operation === 'inspect') throw new Error('read failed') }
    await service.heartbeat()
    await settle()
    expect(service.getMetrics().heldCheckFailureCount).toBe(1)
    // The check before one more subscriber counts the same way.
    await expect(service.getOrCreateDoc(R)).rejects.toBeInstanceOf(YjsDocUnavailableError)
    expect(service.getMetrics().heldCheckFailureCount).toBe(2)
    // A read that is answered counts nothing.
    world.before = null
    await service.heartbeat()
    await settle()
    expect(service.getMetrics().heldCheckFailureCount).toBe(2)
  })
})

describe('the removal of the heartbeat rows of instances that are long gone', () => {
  const removals = (world: MemoryDocumentWorld) => world.heartbeatLog.filter((entry) => entry.startsWith('removeDeadHeartbeats:')).length

  it('one statement at a time: while one is on its way, further rounds send none, and the rounds do not wait for it', async () => {
    const { world, service: make } = start()
    const { service } = make()
    let open: () => void = () => undefined
    const held = new Promise<void>((resolve) => { open = resolve })
    world.before = (operation) => (operation === 'removeDeadHeartbeats' ? held : undefined)
    // Nothing is held and nothing is marked, so each round is done at once and the next one starts.
    await service.heartbeat()
    await service.heartbeat()
    await service.heartbeat()
    expect(removals(world)).toBe(1)
    expect(beats(world, service.instanceId)).toBe(3)
    // Once it has ended, the next round sends one again.
    open()
    await settle()
    world.before = null
    await service.heartbeat()
    await settle()
    expect(removals(world)).toBe(2)
  })

  it('one that fails is not in the way of the next', async () => {
    const { world, service: make } = start()
    const { service } = make()
    world.before = (operation) => { if (operation === 'removeDeadHeartbeats') throw new Error('the store refused') }
    await service.heartbeat()
    await settle()
    world.before = null
    await service.heartbeat()
    await settle()
    expect(removals(world)).toBe(2)
  })
})

describe('a record whose generation could not be retired, in a round', () => {
  async function marked() {
    const made = start()
    const { service } = made.service()
    const doc = await service.getOrCreateDoc(R)
    edit(doc, 'f1', 'never reached the record')
    await settle()
    made.world.before = (operation) => { if (operation === 'invalidate') throw new Error('the retirement cannot be stored') }
    await expect(service.invalidateDocs([R])).rejects.toThrow('the retirement cannot be stored')
    return { ...made, service, held: { ...made.world.control.get(R)! } }
  }

  it('is retried every round while the store refuses, and retired without a snapshot once it answers; nobody has to open the record for that', async () => {
    const { world, service, held } = await marked()
    await service.heartbeat()
    expect(service.getMetrics().quarantinedCount).toBe(1)
    expect(world.control.get(R)).toEqual(held)

    world.before = null
    await service.heartbeat()

    expect(service.getMetrics().quarantinedCount).toBe(0)
    const retired = world.control.get(R)!
    expect(retired.epoch).not.toBe(held.epoch)
    expect(retired).toMatchObject({ writtenSeq: 0, confirmedSeq: 0, owner: null, claim: null })
    expect(world.log.filter((entry) => /^(release|confirm):/.test(entry))).toEqual([])
    // Another instance can open it now, from the record.
    const { service: other } = (() => {
      const one = new YjsSyncService(new MemoryYjsDocumentStore(world, { holderExpirySeconds: EXPIRY }))
      services.push(one)
      return { service: one }
    })()
    expect(fieldsOf(await other.getOrCreateDoc(R))).toEqual({ f1: 'one' })
  })

  it('when the record is no longer this instance\'s, the retry changes nothing in the store and the mark goes', async () => {
    const { world, service, held } = await marked()
    world.before = null
    const theirs = { ...held, epoch: 'the generation of a later holder', owner: 'another-instance', claim: 'their claim' }
    world.control.set(R, theirs)
    await service.heartbeat()
    expect(service.getMetrics().quarantinedCount).toBe(0)
    expect(world.control.get(R)).toEqual(theirs)
    // And it is not tried again.
    const invalidations = world.log.filter((entry) => entry.startsWith('invalidate')).length
    await service.heartbeat()
    expect(world.log.filter((entry) => entry.startsWith('invalidate')).length).toBe(invalidations)
  })
})
