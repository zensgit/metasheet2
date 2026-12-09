/**
 * The orderly stop of the realtime record documents: what each part does when the process is told
 * to stop, and the order they do it in.
 *
 * Real connections against a real adapter, sync service and bridge where a case needs them; the
 * document store and the record are in memory. Nothing connects to a database.
 */
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import * as Y from 'yjs'
import { YJS_SHUTDOWN_INBOUND_LIMIT_MS, YJS_SHUTDOWN_LIMIT_MS, shutdownYjs } from '../../src/collab/yjs-shutdown'
import { YjsDocUnavailableError, YjsSyncService } from '../../src/collab/yjs-sync-service'
import { settle, until } from '../helpers/realtime-protection-harness'
import { MemoryYjsDocumentStore, seededMemoryStore, type MemoryDocumentWorld } from '../helpers/yjs-memory-document-store'
import {
  RECORD,
  append,
  editor,
  persistenceOf,
  sendUpdate,
  shared,
  stage,
  teardown,
  type Stage,
} from '../helpers/yjs-realtime-stage'

const R = 'rec_1'
const edit = (doc: Y.Doc, key: string, value: unknown) => doc.getMap('fields').set(key, value as never)
function gate(): { wait: Promise<void>; open: () => void } {
  let open: () => void = () => undefined
  const wait = new Promise<void>((resolve) => { open = resolve })
  return { wait, open }
}

const stages: Stage[] = []
const services: YjsSyncService[] = []
async function open(options: Parameters<typeof stage>[0] = {}): Promise<Stage> {
  const s = await stage(options)
  stages.push(s)
  return s
}
function start(data: Record<string, unknown> = { f1: 'one' }) {
  const { world } = seededMemoryStore(async () => data, () => 1)
  const make = (): YjsSyncService => {
    const service = new YjsSyncService(new MemoryYjsDocumentStore(world))
    services.push(service)
    return service
  }
  return { world, make }
}
/** Every store operation in the order it was started, whichever of the two logs it is written to. */
function inOrder(world: MemoryDocumentWorld): string[] {
  const order: string[] = []
  const earlier = world.before
  world.before = async (operation, recordId) => {
    order.push(operation)
    if (earlier) await earlier(operation, recordId)
  }
  return order
}

afterEach(async () => {
  vi.useRealTimers()
  vi.restoreAllMocks()
  for (const s of stages.splice(0)) await teardown(s)
  for (const service of services.splice(0)) await service.destroy()
})

describe('the sync service stops in order', () => {
  it('gives up what is quiet under the generation it has, and removes its heartbeat last', async () => {
    const { world, make } = start()
    const service = make()
    await service.getOrCreateDoc(R)
    const generation = world.control.get(R)?.epoch
    expect(world.heartbeats.has(service.instanceId)).toBe(true)
    const order = inOrder(world)

    await service.stop()

    expect(order).toEqual(['release', 'endHeartbeat'])
    expect(world.control.get(R)).toMatchObject({ owner: null, epoch: generation })
    expect(world.heartbeats.has(service.instanceId)).toBe(false)
    expect(service.getDoc(R)).toBeUndefined()
    // The next instance loads it as it is: the generation stays, and clients keep their copies.
    world.before = null
    const next = make()
    await next.getOrCreateDoc(R)
    expect(world.control.get(R)).toMatchObject({ owner: next.instanceId, epoch: generation })
  })

  it('a document that is not quiet stays recorded as held by this instance; with the heartbeat gone the next instance takes it over at once, under a new generation', async () => {
    const { world, make } = start()
    const service = make()
    await service.getOrCreateDoc(R)
    const generation = world.control.get(R)?.epoch
    // A record write of this document is still waiting.
    service.setActivityProbe(() => true)

    await service.stop()

    expect(world.log.filter((entry) => entry === `release:${R}`)).toEqual([])
    expect(world.control.get(R)).toMatchObject({ owner: service.instanceId, epoch: generation })
    expect(world.heartbeats.has(service.instanceId)).toBe(false)
    const next = make()
    await next.getOrCreateDoc(R)
    expect(world.control.get(R)?.owner).toBe(next.instanceId)
    expect(world.control.get(R)?.epoch).not.toBe(generation)
  })

  it('waits for the store writes that are on their way before it judges what is quiet', async () => {
    const { world, make } = start()
    const service = make()
    const doc = await service.getOrCreateDoc(R)
    const entered = gate()
    const mayReturn = gate()
    world.before = (operation) => {
      if (operation !== 'appendUpdate') return
      entered.open()
      return mayReturn.wait
    }
    edit(doc, 'f2', 'on its way')
    await entered.wait
    let stopped = false
    const stopping = service.stop().then(() => { stopped = true })
    await settle(30)
    expect(stopped).toBe(false)
    expect(world.heartbeats.has(service.instanceId)).toBe(true)
    world.before = null
    mayReturn.open()
    await stopping
    // The write was answered before the judgment: it is confirmed and part of what is given up.
    const control = world.control.get(R)
    expect(control).toMatchObject({ owner: null, writtenSeq: 3, confirmedSeq: 3 })
    expect(world.heartbeats.has(service.instanceId)).toBe(false)
    const next = make()
    expect((await next.getOrCreateDoc(R)).getMap('fields').get('f2')).toBe('on its way')
  })

  it('a heartbeat that cannot be removed is reported and stops nothing: the documents are given up all the same', async () => {
    const { world, make } = start()
    const service = make()
    await service.getOrCreateDoc(R)
    const reported = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    world.before = (operation) => { if (operation === 'endHeartbeat') throw new Error('the store refused') }

    await expect(service.stop()).resolves.toBeUndefined()

    expect(reported).toHaveBeenCalledTimes(1)
    expect(world.control.get(R)?.owner).toBeNull()
    expect(world.heartbeats.has(service.instanceId)).toBe(true)
    expect(service.getDoc(R)).toBeUndefined()
  })

  it('opens and hands out nothing from the first line on, and a second stop does nothing', async () => {
    const { world, make } = start()
    const service = make()
    await service.getOrCreateDoc(R)
    // The release of the document is held in the store, so the stop is under way for as long as the test wants.
    const entered = gate()
    const mayReturn = gate()
    world.before = (operation) => {
      if (operation !== 'release') return
      entered.open()
      return mayReturn.wait
    }
    const stopping = service.stop()
    await entered.wait
    // Refused at once: a subscriber does not wait for the release of a service that is stopping.
    const nextTurn = new Promise<string>((resolve) => setImmediate(() => resolve('still waiting')))
    const refused = service.getOrCreateDoc(R).then(() => 'handed out', (error) => (error instanceof YjsDocUnavailableError ? 'refused' : 'failed otherwise'))
    expect(await Promise.race([refused, nextTurn])).toBe('refused')
    world.before = null
    mayReturn.open()
    await stopping
    await expect(service.getOrCreateDoc(R)).rejects.toBeInstanceOf(YjsDocUnavailableError)
    const ended = world.heartbeatLog.filter((entry) => entry.startsWith('endHeartbeat:')).length
    await service.stop()
    expect(world.heartbeatLog.filter((entry) => entry.startsWith('endHeartbeat:'))).toHaveLength(ended)
    expect(ended).toBe(1)
    expect(world.log.filter((entry) => entry === `open:${R}`)).toHaveLength(1)
  })

  it('an open that was under way when the service was stopped, on an instance that had not written a heartbeat yet, writes none: the heartbeat row the stop removes does not come back', async () => {
    const { world, make } = start()
    const service = make()
    const beats = (): number => world.heartbeatLog.filter((entry) => entry.startsWith('beat:')).length
    const opening = service.getOrCreateDoc(R).then(() => 'handed out', (error) => (error instanceof YjsDocUnavailableError ? 'refused' : 'failed otherwise'))
    // The open has started and waits; the stop comes before it has written anything.
    const stopping = service.stop()
    expect(await opening).toBe('refused')
    await stopping
    await settle(30)
    expect(beats()).toBe(0)
    expect(world.heartbeats.has(service.instanceId)).toBe(false)
    expect(world.log.filter((entry) => entry === `open:${R}`)).toHaveLength(0)
  })

  it('while it gives its documents up, the instance goes on saying that it is alive, and a tick that starts then does nothing else: no check of what it holds', async () => {
    const { world, make } = start()
    const service = make()
    edit(await service.getOrCreateDoc(R), 'f1', 'typed')
    // A second document, which is still held while the first is being given up.
    await service.getOrCreateDoc('rec_2')
    await settle(10)
    const beats = (): number => world.heartbeatLog.filter((entry) => entry.startsWith('beat:')).length
    const checks = (): number => world.heartbeatLog.filter((entry) => entry.startsWith('inspect:')).length
    // The release of the document is kept in the store for a while: the stop is under way.
    const entered = gate()
    const mayReturn = gate()
    world.before = (operation) => {
      if (operation !== 'release') return
      entered.open()
      return mayReturn.wait
    }
    const stopping = service.stop()
    await entered.wait
    const beatsBefore = beats()
    const checksBefore = checks()
    await service.heartbeat()
    await service.heartbeat()
    expect(beats()).toBe(beatsBefore + 2)
    expect(checks()).toBe(checksBefore)
    expect(world.heartbeats.has(service.instanceId)).toBe(true)
    world.before = null
    mayReturn.open()
    await stopping
    expect(world.heartbeats.has(service.instanceId)).toBe(false)
    // After the row is removed, a tick writes nothing.
    const afterStop = beats()
    await service.heartbeat()
    expect(beats()).toBe(afterStop)
    expect(world.heartbeats.has(service.instanceId)).toBe(false)
  })

  it('a heartbeat that is on its way when the stop comes to remove the row is waited for: the row is removed after it, and stays removed', async () => {
    const { world, make } = start()
    const service = make()
    await service.getOrCreateDoc(R)
    const order = inOrder(world)
    // A heartbeat is sent and kept in the store.
    const beatEntered = gate()
    const beatMayReturn = gate()
    const earlier = world.before
    world.before = async (operation, recordId) => {
      await earlier?.(operation, recordId)
      if (operation !== 'beat') return
      beatEntered.open()
      await beatMayReturn.wait
    }
    const beating = service.heartbeat()
    await beatEntered.wait
    const stopping = service.stop()
    await settle(40)
    // The stop has given the document up and waits for the heartbeat before it removes the row.
    expect(order).toContain('release')
    expect(order).not.toContain('endHeartbeat')
    beatMayReturn.open()
    await beating
    await stopping
    expect(order.indexOf('endHeartbeat')).toBeGreaterThan(order.lastIndexOf('beat'))
    expect(world.heartbeats.has(service.instanceId)).toBe(false)
  })

  it('a service that is ended without the orderly stop writes no heartbeat afterwards either; its row stays and goes stale by itself', async () => {
    const { world, make } = start()
    const service = make()
    await service.getOrCreateDoc(R)
    const beats = (): number => world.heartbeatLog.filter((entry) => entry.startsWith('beat:')).length
    expect(world.heartbeats.has(service.instanceId)).toBe(true)
    await service.destroy()
    const afterEnd = beats()
    await service.heartbeat()
    expect(beats()).toBe(afterEnd)
    expect(world.heartbeats.has(service.instanceId)).toBe(true)
    expect(world.heartbeatLog.filter((entry) => entry.startsWith('endHeartbeat:'))).toHaveLength(0)
  })

  it('no heartbeat is written after the stop, also with a timer of its own', async () => {
    const { world } = seededMemoryStore(async () => ({ f1: 'one' }), () => 1)
    const service = new YjsSyncService(new MemoryYjsDocumentStore(world), { heartbeatIntervalMs: 15 })
    services.push(service)
    await service.getOrCreateDoc(R)
    await until(() => world.heartbeatLog.filter((entry) => entry.startsWith('beat:')).length >= 2)
    await service.stop()
    const beats = world.heartbeatLog.filter((entry) => entry.startsWith('beat:')).length
    await settle(80)
    expect(world.heartbeatLog.filter((entry) => entry.startsWith('beat:'))).toHaveLength(beats)
    expect(world.heartbeats.has(service.instanceId)).toBe(false)
  })
})

describe('a round of the heartbeat that was under way when the stop began', () => {
  /**
   * Two documents. The record of the second was written by an automation, so a check of what is
   * held would find it moved and a catch-up would take the value in. One store operation of the
   * round is kept on its way until the stop has begun, then let go.
   */
  async function roundMeetsStop(held: 'beat' | 'invalidate' | 'inspect' | 'readMovement') {
    let data2: Record<string, unknown> = { f1: 'one' }
    let version2 = 1
    const { world } = seededMemoryStore(async (recordId) => (recordId === 'rec_2' ? data2 : { f1: 'one' }), (recordId) => (recordId === 'rec_2' ? version2 : 1))
    const service = new YjsSyncService(new MemoryYjsDocumentStore(world))
    services.push(service)
    const taken: string[] = []
    service.setCatchUp({
      apply(recordId, doc, range, version) {
        taken.push(recordId)
        service.applyRecordValues(recordId, doc, { values: { f1: range.currentData.f1 }, version, lock: { locked: false, lockedBy: null, createdBy: null } })
        return 'merged'
      },
    })
    await service.getOrCreateDoc(R)
    await service.getOrCreateDoc('rec_2')
    if (held === 'invalidate') {
      // A third record whose generation could not be retired: the round tries that again first.
      edit(await service.getOrCreateDoc('rec_3'), 'f1', 'never reached the record')
      await settle(10)
      world.before = (operation) => { if (operation === 'invalidate') throw new Error('the retirement cannot be stored') }
      await expect(service.invalidateDocs(['rec_3'])).rejects.toThrow('the retirement cannot be stored')
      world.before = null
    }
    await settle(10)
    data2 = { f1: 'from an automation' }
    version2 = 2
    const kept = { entered: gate(), go: gate() }
    const stopBegan = gate()
    // The stop stays at its first document until the round has ended: its other documents are
    // still held, and not yet being given up, when the round goes on.
    const stopMayGoOn = gate()
    let keptOnce = false
    const order: string[] = []
    world.before = async (operation) => {
      order.push(operation)
      if (operation === 'release') {
        stopBegan.open()
        await stopMayGoOn.wait
      }
      if (operation === held && !keptOnce) {
        keptOnce = true
        kept.entered.open()
        await kept.go.wait
      }
    }
    const round = service.heartbeat()
    await kept.entered.wait
    const at = order.length
    const stopping = service.stop()
    await stopBegan.wait
    kept.go.open()
    await round
    await settle(10)
    stopMayGoOn.open()
    await stopping
    return { world, service, taken, after: order.slice(at) }
  }

  it.each(['beat', 'invalidate', 'inspect', 'readMovement'] as const)('the stop began while its %s was on its way: the round ends there, nothing is checked or taken into a document any more, and every document is given up', async (held) => {
    const { world, service, taken, after } = await roundMeetsStop(held)
    expect(taken).toEqual([])
    // What the round would have gone on to after the step it was at.
    const later = { beat: ['invalidate', 'inspect', 'readMovement'], invalidate: ['inspect', 'readMovement'], inspect: ['readMovement'], readMovement: [] as string[] }[held]
    expect(after.filter((operation) => later.includes(operation))).toEqual([])
    expect(world.control.get(R)?.owner).toBe(null)
    expect(world.control.get('rec_2')?.owner).toBe(null)
    expect(world.heartbeats.has(service.instanceId)).toBe(false)
  })

  it('the stop began while the round read how the first of two moved records moved: the second is not read at all', async () => {
    const moved = new Set<string>()
    const { world } = seededMemoryStore(async (recordId) => (moved.has(recordId) ? { f1: 'from an automation' } : { f1: 'one' }), (recordId) => (moved.has(recordId) ? 2 : 1))
    const service = new YjsSyncService(new MemoryYjsDocumentStore(world))
    services.push(service)
    const taken: string[] = []
    service.setCatchUp({
      apply(recordId, doc, range, version) {
        taken.push(recordId)
        service.applyRecordValues(recordId, doc, { values: { f1: range.currentData.f1 }, version, lock: { locked: false, lockedBy: null, createdBy: null } })
        return 'merged'
      },
    })
    await service.getOrCreateDoc(R)
    await service.getOrCreateDoc('rec_2')
    await service.getOrCreateDoc('rec_3')
    await settle(10)
    moved.add('rec_2')
    moved.add('rec_3')
    const read = { entered: gate(), go: gate() }
    const stopBegan = gate()
    const stopMayGoOn = gate()
    const reads: string[] = []
    world.before = async (operation, recordId) => {
      if (operation === 'release') {
        stopBegan.open()
        await stopMayGoOn.wait
      }
      if (operation === 'readMovement') {
        reads.push(String(recordId))
        if (reads.length === 1) { read.entered.open(); await read.go.wait }
      }
    }
    const round = service.heartbeat()
    await read.entered.wait
    const stopping = service.stop()
    await stopBegan.wait
    read.go.open()
    await round
    await settle(10)
    expect(reads).toHaveLength(1)
    expect(taken).toEqual([])
    stopMayGoOn.open()
    await stopping
    expect(world.heartbeats.has(service.instanceId)).toBe(false)
  })

  it('with no stop: a document that began to be given up while the round read how its record moved takes nothing in, and is given up', async () => {
    let data2: Record<string, unknown> = { f1: 'one' }
    let version2 = 1
    const { world } = seededMemoryStore(async (recordId) => (recordId === 'rec_2' ? data2 : { f1: 'one' }), (recordId) => (recordId === 'rec_2' ? version2 : 1))
    const service = new YjsSyncService(new MemoryYjsDocumentStore(world))
    services.push(service)
    const taken: string[] = []
    service.setCatchUp({
      apply(recordId, doc, range, version) {
        taken.push(recordId)
        service.applyRecordValues(recordId, doc, { values: { f1: range.currentData.f1 }, version, lock: { locked: false, lockedBy: null, createdBy: null } })
        return 'merged'
      },
    })
    await service.getOrCreateDoc('rec_2')
    await settle(10)
    data2 = { f1: 'from an automation' }
    version2 = 2
    const read = { entered: gate(), go: gate() }
    const giving = { entered: gate(), go: gate() }
    world.before = async (operation) => {
      if (operation === 'readMovement') { read.entered.open(); await read.go.wait }
      if (operation === 'release') { giving.entered.open(); await giving.go.wait }
    }
    const round = service.heartbeat()
    await read.entered.wait
    const released = service.releaseDoc('rec_2')
    await giving.entered.wait
    read.go.open()
    await round
    await settle(10)
    expect(taken).toEqual([])
    giving.go.open()
    await released
    expect(world.control.get('rec_2')?.owner).toBe(null)
  })

  it('the same round with no stop goes on: the moved record is found and its value is taken in', async () => {
    let data2: Record<string, unknown> = { f1: 'one' }
    let version2 = 1
    const { world } = seededMemoryStore(async (recordId) => (recordId === 'rec_2' ? data2 : { f1: 'one' }), (recordId) => (recordId === 'rec_2' ? version2 : 1))
    const service = new YjsSyncService(new MemoryYjsDocumentStore(world))
    services.push(service)
    const taken: string[] = []
    service.setCatchUp({
      apply(recordId, doc, range, version) {
        taken.push(recordId)
        service.applyRecordValues(recordId, doc, { values: { f1: range.currentData.f1 }, version, lock: { locked: false, lockedBy: null, createdBy: null } })
        return 'merged'
      },
    })
    await service.getOrCreateDoc(R)
    await service.getOrCreateDoc('rec_2')
    await settle(10)
    data2 = { f1: 'from an automation' }
    version2 = 2
    const order = inOrder(world)
    await service.heartbeat()
    await settle(10)
    expect(order).toEqual(expect.arrayContaining(['beat', 'inspect', 'readMovement']))
    expect(taken).toEqual(['rec_2'])
  })
})

describe('the bridge lets its record writes finish', () => {
  it('a write that waits for its merge window is taken out at once, and the drain ends when the record is written', async () => {
    const s = await open({ mergeWindowMs: 30_000, bridgeOptions: { maxDelayMs: 60_000 } })
    const a = await editor(s, 'a')
    sendUpdate(a, append(a, 'f1', '-typed'))
    await until(() => shared(s).f1 === 'one-typed')
    expect(s.world.patches).toEqual([])
    expect(s.bridge.hasPendingRecord(RECORD)).toBe(true)

    await s.bridge.drain()

    expect(s.world.patches).toEqual([{ actorId: 'a', fields: { f1: 'one-typed' } }])
    expect(s.world.records.get(RECORD)).toMatchObject({ f1: 'one-typed' })
    expect(s.bridge.hasPendingRecord(RECORD)).toBe(false)
  })

  it('a write that runs is waited for, and the one that waited behind it is taken out after it', async () => {
    const s = await open({ mergeWindowMs: 10, bridgeOptions: { maxDelayMs: 20 } })
    const a = await editor(s, 'a')
    sendUpdate(a, append(a, 'f1', '-first'))
    await until(() => shared(s).f1 === 'one-first')
    // The write is taken out when its merge window is over, and is then held in its re-check.
    const held = gate()
    const readsBefore = s.world.permissionReads.length
    s.world.readGate = held.wait
    // The re-check of the write has asked, and waits at the gate.
    await until(() => s.world.permissionReads.length > readsBefore, 4000, 'the re-check of the first write')
    expect(s.world.patches).toEqual([])
    // A second change arrives while the first write runs, and waits behind it.
    s.world.readGate = null
    sendUpdate(a, append(a, 'f2', '-second'))
    await until(() => shared(s).f2 === 'two-second')
    let drained = false
    const draining = s.bridge.drain().then(() => { drained = true })
    await settle(60)
    expect(drained).toBe(false)
    held.open()
    await draining
    expect(s.world.records.get(RECORD)).toMatchObject({ f1: 'one-first', f2: 'two-second' })
    expect(s.world.patches).toHaveLength(2)
    expect(s.bridge.hasPendingRecord(RECORD)).toBe(false)
  })

  it('a write that was put back because its re-check was not answered is not due: the drain ends, and the write still waits', async () => {
    const s = await open({ mergeWindowMs: 10, bridgeOptions: { maxDelayMs: 20, recheckTimeoutMs: 40, deferRetryMinMs: 60_000, deferRetryMaxMs: 60_000, deferMaxMs: 600_000 } })
    const a = await editor(s, 'a')
    sendUpdate(a, append(a, 'f1', '-typed'))
    await until(() => shared(s).f1 === 'one-typed')
    // From here on the checks of this user are not answered.
    s.world.readFailsFor.add('a')
    await until(() => s.bridge.getMetrics().deferredFlushCount >= 1, 4000, 'the write to be put back')

    await s.bridge.drain()

    expect(s.world.patches).toEqual([])
    expect(s.bridge.hasPendingRecord(RECORD)).toBe(true)
  })

  it('with nothing waiting and nothing running the drain ends at once', async () => {
    const s = await open()
    await editor(s, 'a')
    await expect(s.bridge.drain()).resolves.toBeUndefined()
    expect(s.world.patches).toEqual([])
  })
})

describe('the adapter during the stop: first no new subscription, then the cut', () => {
  it('after the first step a new subscription is not answered, and a connection that is subscribed goes on: its change is applied, relayed and written', async () => {
    const s = await open({ mergeWindowMs: 30 })
    const a = await editor(s, 'a')
    const witness = await editor(s, 'witness')

    s.adapter.beginShutdown()

    sendUpdate(a, append(a, 'f1', '-typed during the stop'))
    await until(() => shared(s).f1 === 'one-typed during the stop')
    await until(() => witness.received.length === 1)
    await until(() => s.world.patches.length === 1)
    expect(s.world.records.get(RECORD)).toMatchObject({ f1: 'one-typed during the stop' })
    // A subscription is given the time an answer would take, and gets none.
    const late = await editor(s, 'late', { subscribeOnly: true }).then(() => 'answered', () => 'not answered')
    expect(late).toBe('not answered')
    expect(a.errors).toEqual([])
    expect(a.invalidated).toEqual([])
    expect(witness.invalidated).toEqual([])
    // An invalidation still tells the subscribers, as on any other day.
    await s.invalidate([RECORD])
    await until(() => a.invalidated.length === 1 && witness.invalidated.length === 1)
    expect(a.invalidated).toEqual([{ recordId: RECORD, reason: 'reopen' }])
  })

  it('at the cut every subscriber is told once, without having sent anything, that its copy is no longer taken; connections stay open', async () => {
    const s = await open()
    const a = await editor(s, 'a')
    const witness = await editor(s, 'witness')

    s.adapter.endInbound()

    await until(() => a.invalidated.length === 1 && witness.invalidated.length === 1)
    expect(a.invalidated).toEqual([{ recordId: RECORD, reason: 'refused' }])
    expect(witness.invalidated).toEqual([{ recordId: RECORD, reason: 'refused' }])
    expect(a.errors).toEqual([])
    // A second cut tells nobody again.
    s.adapter.endInbound()
    await settle(80)
    expect(a.invalidated).toHaveLength(1)
    expect(witness.invalidated).toHaveLength(1)
    expect(a.socket.connected).toBe(true)
    expect(witness.socket.connected).toBe(true)
  })

  it('after the cut a change is not applied, not relayed and not written, and it is answered: the sender is not subscribed', async () => {
    const s = await open({ mergeWindowMs: 30 })
    const a = await editor(s, 'a')
    const witness = await editor(s, 'witness')
    s.adapter.endInbound()
    await until(() => a.invalidated.length === 1)

    sendUpdate(a, append(a, 'f1', '-typed after the cut'))
    await until(() => a.errors.length === 1)
    expect(a.errors).toEqual([{ recordId: RECORD, code: 'FORBIDDEN', message: 'Not subscribed' }])
    await settle(120)
    expect(shared(s).f1).toBe('one')
    expect(witness.received).toEqual([])
    expect(s.world.patches).toEqual([])
    // A subscription is not answered after the cut either, and an invalidation tells nobody: nobody is subscribed.
    const late = await editor(s, 'late', { subscribeOnly: true }).then(() => 'answered', () => 'not answered')
    expect(late).toBe('not answered')
    await s.invalidate([RECORD]).catch(() => undefined)
    await settle(80)
    expect(a.invalidated).toHaveLength(1)
    expect(witness.invalidated).toHaveLength(1)
  })

  it('a subscription that is on its way when the cut is made is not made and not answered; what its connection sends afterwards is answered as not subscribed', async () => {
    const s = await open()
    const opening = gate()
    s.world.loadDelay = opening.wait
    const subscription = editor(s, 'a', { subscribeOnly: true }).then(() => 'answered', () => 'not answered')
    await until(() => s.world.documents.log.includes(`open:${RECORD}`))

    s.adapter.endInbound()

    s.world.loadDelay = null
    opening.open()
    await expect(subscription).resolves.toBe('not answered')
    const a = { socket: s.clients[0] }
    const errors: Array<{ code: string; message: string }> = []
    a.socket.on('yjs:error', (error: { code: string; message: string }) => { errors.push(error) })
    a.socket.emit('yjs:update', { recordId: RECORD, data: [0, 0] })
    await until(() => errors.length === 1)
    expect(errors[0]).toMatchObject({ code: 'FORBIDDEN', message: 'Not subscribed' })
    expect(s.adapter.getMetrics().activeSocketCount).toBe(0)
  })

  it('a change that is being held for an answer when the cut is made ends where it is: its sender was told at the cut, it gets no second refusal when its time is up, and it is not applied when the answer comes after all', async () => {
    const s = await open({ adapterOptions: { heldUpdateRetryMs: 20, heldUpdateMaxMs: 150 } })
    const a = await editor(s, 'a')
    s.world.fieldCheckUnknownFor.add('a')
    sendUpdate(a, append(a, 'f1', '-held'))
    await settle(60)
    expect(shared(s).f1).toBe('one')

    s.adapter.endInbound()

    s.world.fieldCheckUnknownFor.delete('a')
    await settle(300)
    expect(shared(s).f1).toBe('one')
    expect(a.invalidated).toEqual([{ recordId: RECORD, reason: 'refused' }])
    expect(a.errors).toEqual([])
    expect(s.world.patches).toEqual([])
  })

  it('a change whose check is running when the cut is made is not applied when the check answers yes; its sender was told at the cut', async () => {
    const s = await open()
    const a = await editor(s, 'a')
    const held = gate()
    s.world.readGateFor.set('a', held.wait)
    sendUpdate(a, append(a, 'f1', '-checked too late'))
    await settle(60)

    s.adapter.endInbound()

    s.world.readGateFor.delete('a')
    held.open()
    await settle(120)
    expect(shared(s).f1).toBe('one')
    expect(a.invalidated).toEqual([{ recordId: RECORD, reason: 'refused' }])
    expect(s.world.patches).toEqual([])
  })

  it('a change whose check is running when only the first step was taken is applied when the check answers yes', async () => {
    const s = await open({ mergeWindowMs: 30 })
    const a = await editor(s, 'a')
    const held = gate()
    s.world.readGateFor.set('a', held.wait)
    sendUpdate(a, append(a, 'f1', '-checked in time'))
    await settle(60)

    s.adapter.beginShutdown()

    s.world.readGateFor.delete('a')
    held.open()
    await until(() => shared(s).f1 === 'one-checked in time')
    await until(() => s.world.patches.length === 1)
    expect(a.invalidated).toEqual([])
  })
})

describe('the orderly stop as a whole', () => {
  it('what a client typed is written to the record, the document is given up under its generation, the heartbeat is removed, and the client is told once that its copy is no longer taken and stays connected', async () => {
    const s = await open({ mergeWindowMs: 30_000, bridgeOptions: { maxDelayMs: 60_000 } })
    const a = await editor(s, 'a')
    const generation = s.sync.generationOf(RECORD)
    sendUpdate(a, append(a, 'f1', '-typed before the stop'))
    await until(() => shared(s).f1 === 'one-typed before the stop')

    await expect(shutdownYjs({ adapter: s.adapter, bridge: s.bridge, sync: s.sync })).resolves.toBe('done')

    expect(s.world.records.get(RECORD)).toMatchObject({ f1: 'one-typed before the stop' })
    const control = s.world.documents.control.get(RECORD)
    expect(control).toMatchObject({ owner: null, epoch: generation })
    expect(control?.confirmedSeq).toBe(control?.writtenSeq)
    expect(s.world.documents.heartbeats.has(s.sync.instanceId)).toBe(false)
    await until(() => a.invalidated.length === 1)
    expect(a.invalidated).toEqual([{ recordId: RECORD, reason: 'refused' }])
    expect(a.errors).toEqual([])
    expect(a.socket.connected).toBe(true)
    // The next process loads the document as it is, under the same generation.
    const next = new YjsSyncService(persistenceOf(s.world))
    services.push(next)
    const doc = await next.getOrCreateDoc(RECORD)
    expect(next.generationOf(RECORD)).toBe(generation)
    expect((doc.getMap('fields').get('f1') as Y.Text).toString()).toBe('one-typed before the stop')
  })

  function parts(calls: string[], drain: (round: number) => Promise<void>) {
    let rounds = 0
    return {
      adapter: { beginShutdown: () => { calls.push('no new subscription') }, endInbound: () => { calls.push('the cut') } },
      bridge: {
        drain: async () => {
          rounds += 1
          const round = rounds
          calls.push(`record writes ${round}`)
          await drain(round)
          calls.push(`record writes ${round} done`)
        },
        destroy: () => { calls.push('bridge ended') },
      },
      sync: { stop: async () => { calls.push('documents'); await settle(10); calls.push('documents done') } },
    }
  }

  it('takes its first step before it returns, and the parts in order: no new subscription, record writes, the cut, record writes once more, documents and heartbeat, then the bridge is ended', async () => {
    const calls: string[] = []
    const stopping = shutdownYjs(parts(calls, () => settle(10)))
    expect(calls).toEqual(['no new subscription', 'record writes 1'])
    await expect(stopping).resolves.toBe('done')
    expect(calls).toEqual([
      'no new subscription',
      'record writes 1', 'record writes 1 done',
      'the cut',
      'record writes 2', 'record writes 2 done',
      'documents', 'documents done',
      'bridge ended',
    ])
  })

  it('the record writes that are let finish while changes still come in have a bound of their own: when it passes the cut is made, and the record writes are taken out once more after it', async () => {
    expect(YJS_SHUTDOWN_INBOUND_LIMIT_MS).toBe(2_000)
    expect(YJS_SHUTDOWN_INBOUND_LIMIT_MS).toBeLessThan(YJS_SHUTDOWN_LIMIT_MS)
    vi.useFakeTimers()
    const calls: string[] = []
    const never = new Promise<void>(() => undefined)
    const stopping = shutdownYjs(parts(calls, (round) => (round === 1 ? never : Promise.resolve())))
    let outcome: string | null = null
    void stopping.then((value) => { outcome = value })
    await vi.advanceTimersByTimeAsync(1_999)
    expect(calls).toEqual(['no new subscription', 'record writes 1'])
    await vi.advanceTimersByTimeAsync(2)
    expect(calls.slice(0, 4)).toEqual(['no new subscription', 'record writes 1', 'the cut', 'record writes 2'])
    await vi.advanceTimersByTimeAsync(50)
    expect(outcome).toBe('done')
    expect(calls.filter((call) => call === 'the cut')).toHaveLength(1)
    expect(calls.at(-1)).toBe('bridge ended')
  })

  it('has one time limit: when it runs out the answer says so, the cut is made if it was not made yet, and the steps that were not reached are not taken', async () => {
    expect(YJS_SHUTDOWN_LIMIT_MS).toBe(8_000)
    vi.useFakeTimers()
    // The record writes after the cut never end.
    const calls: string[] = []
    const never = new Promise<void>(() => undefined)
    const stopping = shutdownYjs(parts(calls, (round) => (round === 1 ? Promise.resolve() : never)))
    let outcome: string | null = null
    void stopping.then((value) => { outcome = value })
    await vi.advanceTimersByTimeAsync(7_999)
    expect(outcome).toBeNull()
    await vi.advanceTimersByTimeAsync(2)
    expect(outcome).toBe('out-of-time')
    expect(calls).toEqual(['no new subscription', 'record writes 1', 'record writes 1 done', 'the cut', 'record writes 2'])
    // The time runs out before the cut was reached: it is made then, once.
    const early: string[] = []
    const short = shutdownYjs(parts(early, () => never), 1_000, 5_000)
    let shortOutcome: string | null = null
    void short.then((value) => { shortOutcome = value })
    await vi.advanceTimersByTimeAsync(999)
    expect(early).toEqual(['no new subscription', 'record writes 1'])
    await vi.advanceTimersByTimeAsync(2)
    expect(shortOutcome).toBe('out-of-time')
    expect(early).toEqual(['no new subscription', 'record writes 1', 'the cut'])
    await vi.advanceTimersByTimeAsync(10_000)
    expect(early.filter((call) => call === 'the cut')).toHaveLength(1)
  })

  it('never rejects: a part that fails is answered as failed and the cut is made all the same, and a limit of its own is honoured', async () => {
    const calls: string[] = []
    const failing = shutdownYjs({
      adapter: { beginShutdown: () => undefined, endInbound: () => { calls.push('the cut') } },
      bridge: { drain: async () => { throw new Error('the bridge failed') }, destroy: () => undefined },
      sync: { stop: async () => undefined },
    })
    await expect(failing).resolves.toBe('failed')
    expect(calls).toEqual(['the cut'])
    const slow = shutdownYjs({
      adapter: { beginShutdown: () => undefined, endInbound: () => undefined },
      bridge: { drain: () => new Promise<void>(() => undefined), destroy: () => undefined },
      sync: { stop: async () => undefined },
    }, 30)
    await expect(slow).resolves.toBe('out-of-time')
  })
})

describe('a change that is sent while the stop is under way', () => {
  /** Holds every record write at the point where it takes the place of its document, until opened. */
  function holdRecordWrites(s: Stage): { open: () => void } {
    const held = gate()
    const earlier = s.world.documents.before
    s.world.documents.before = async (operation, recordId) => {
      if (operation === 'lockLease') await held.wait
      return earlier?.(operation, recordId)
    }
    return held
  }

  it('by an editor that is subscribed, while the record writes are being drained: it is written to the record before the document is given up, and it is in the document the next process loads', async () => {
    const s = await open({ mergeWindowMs: 30 })
    const a = await editor(s, 'a')
    const generation = s.sync.generationOf(RECORD)
    sendUpdate(a, append(a, 'f1', '-before'))
    await until(() => shared(s).f1 === 'one-before')
    const held = holdRecordWrites(s)

    const stopping = shutdownYjs({ adapter: s.adapter, bridge: s.bridge, sync: s.sync })
    // The drain is waiting for the record write that runs.
    await until(() => s.world.documents.lockLog.length === 1)
    sendUpdate(a, append(a, 'f1', '-during'))
    await settle(80)
    held.open()
    await expect(stopping).resolves.toBe('done')

    expect(s.world.records.get(RECORD)).toMatchObject({ f1: 'one-before-during' })
    expect(s.world.documents.control.get(RECORD)).toMatchObject({ owner: null, epoch: generation })
    const next = new YjsSyncService(persistenceOf(s.world))
    services.push(next)
    const doc = await next.getOrCreateDoc(RECORD)
    expect((doc.getMap('fields').get('f1') as Y.Text).toString()).toBe('one-before-during')
  })
})

describe('an editor that keeps typing while the process stops', () => {
  it('does not keep the stop from going on: at the bound the cut is made, the editor is told, everything that was taken in is written, and the document is given up with exactly what the record holds', async () => {
    const s = await open({ mergeWindowMs: 20, bridgeOptions: { maxDelayMs: 40 } })
    const a = await editor(s, 'a')
    const generation = s.sync.generationOf(RECORD)
    let typed = 0
    const typing = setInterval(() => {
      if (a.invalidated.length > 0) return
      typed += 1
      sendUpdate(a, append(a, 'f1', '.'))
    }, 15)
    try {
      await until(() => typed >= 3)
      await expect(shutdownYjs({ adapter: s.adapter, bridge: s.bridge, sync: s.sync }, 8_000, 150)).resolves.toBe('done')
    } finally {
      clearInterval(typing)
    }
    await until(() => a.invalidated.length === 1)
    expect(a.invalidated).toEqual([{ recordId: RECORD, reason: 'refused' }])
    const written = String((s.world.records.get(RECORD) as { f1?: unknown }).f1)
    // Something of what was typed is written, and never more than was sent. A change that was
    // still on its way when the cut was made is not among it: its sender was told at the cut.
    expect(written).toMatch(/^one\.+$/)
    expect(written.length - 'one'.length).toBeLessThanOrEqual(typed)
    expect(s.world.documents.control.get(RECORD)).toMatchObject({ owner: null, epoch: generation })
    expect(s.world.documents.heartbeats.has(s.sync.instanceId)).toBe(false)
    // Nothing that was applied to the document is missing from the record.
    const next = new YjsSyncService(persistenceOf(s.world))
    services.push(next)
    const doc = await next.getOrCreateDoc(RECORD)
    expect(next.generationOf(RECORD)).toBe(generation)
    expect((doc.getMap('fields').get('f1') as Y.Text).toString()).toBe(written)
    // What the editor sent after it was told is answered, not taken.
    const errorsBefore = a.errors.length
    sendUpdate(a, append(a, 'f1', '!'))
    await until(() => a.errors.length > errorsBefore)
    expect(a.errors.at(-1)).toEqual({ recordId: RECORD, code: 'FORBIDDEN', message: 'Not subscribed' })
    expect(String((s.world.records.get(RECORD) as { f1?: unknown }).f1)).toBe(written)
  })
})

describe('src/index.ts (text pin: the stop of the process cannot be executed here)', () => {
  const source = readFileSync(path.resolve(__dirname, '../../src/index.ts'), 'utf8').replace(/\r\n/g, '\n')

  it('the orderly stop is made of the three parts the process serves realtime documents with', () => {
    expect(source).toContain("const { shutdownYjs } = await import('./collab/yjs-shutdown')")
    expect(source).toContain('this.stopYjsDocuments = () => shutdownYjs({ adapter: yjsWsAdapter, bridge: yjsBridge, sync: yjsSyncService, transports: collabIO.engine })')
    expect(source.split('shutdownYjs(')).toHaveLength(2)
  })

  it('it starts in the first stretch of the stop, before anything is waited for, and the pool is not closed before it has ended', () => {
    const from = source.indexOf('private async stopOnce(signal: string): Promise<void> {')
    // Code only: the comments of this function use the word that is looked for below.
    const body = source.slice(from, source.indexOf("this.logger.info('Shutdown complete')", from))
      .split('\n').filter((line) => !/^\s*\/\//.test(line)).join('\n')
    expect(from).toBeGreaterThan(0)
    const started = body.indexOf('const yjsDocumentsStopping = this.stopYjsDocuments?.()')
    expect(started).toBeGreaterThan(0)
    // Nothing is awaited before it starts, and it starts before the other drains.
    expect(body.slice(0, started)).not.toMatch(/\bawait\b/)
    expect(started).toBeLessThan(body.indexOf('this.yidaOwnerRuntime.stop()'))
    // It is among the tasks the last barrier waits for, and that barrier comes before the pool is closed.
    const tasks = body.indexOf('const shutdownTasks: Promise<void>[] = [yjsDocumentsStop, ')
    const barrier = body.indexOf("'SHUTDOWN_TIMEOUT'")
    const poolClosed = body.indexOf('await pool.end()')
    expect(tasks).toBeGreaterThan(started)
    expect(barrier).toBeGreaterThan(tasks)
    expect(poolClosed).toBeGreaterThan(barrier)
  })

  it('keeps the transport open until the document deadline and bounds the final close at nine seconds', async () => {
    vi.useFakeTimers()
    try {
      const client = { close: vi.fn() }
      const transports = { clients: { one: client }, close: vi.fn() }
      const stopping = shutdownYjs({
        adapter: { beginShutdown: vi.fn(), endInbound: vi.fn() },
        bridge: { drain: () => new Promise<void>(() => undefined), destroy: vi.fn() },
        sync: { stop: vi.fn() }, transports,
      })
      await vi.advanceTimersByTimeAsync(7_999)
      expect(client.close).not.toHaveBeenCalled()
      await vi.advanceTimersByTimeAsync(1)
      expect(client.close).toHaveBeenCalledTimes(1)
      await vi.advanceTimersByTimeAsync(999)
      expect(transports.close).not.toHaveBeenCalled()
      await vi.advanceTimersByTimeAsync(1)
      await expect(stopping).resolves.toBe('out-of-time')
      expect(transports.close).toHaveBeenCalledTimes(1)
    } finally {
      vi.useRealTimers()
    }
  })
})
