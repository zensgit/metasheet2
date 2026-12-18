/**
 * The document store kept in memory, held to the cases every document store is held to, and the two
 * ways a test can step in around one of its operations.
 */
import { randomUUID } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { defineDocumentStoreContract, seedOf, type DocumentStoreHarness } from '../helpers/yjs-document-store-contract'
import { createMemoryDocumentWorld, MemoryYjsDocumentStore } from '../helpers/yjs-memory-document-store'

const SWEEP_MIN_AGE_SECONDS = 600

function memoryHarness(): DocumentStoreHarness {
  const world = createMemoryDocumentWorld()
  const store = new MemoryYjsDocumentStore(world, { sweepMinAgeSeconds: SWEEP_MIN_AGE_SECONDS, holderExpirySeconds: 10, deadHeartbeatFactor: 10 })
  return {
    store,
    sweepMinAgeSeconds: SWEEP_MIN_AGE_SECONDS,
    holderExpirySeconds: 10,
    deadHeartbeatFactor: 10,
    newInstanceId: () => `instance_${randomUUID()}`,
    async putMovement(recordId, movement) {
      world.movements.set(recordId, movement)
    },
    // Nothing is locked in memory: the query is never used, the answer is what the world holds.
    inTransaction: (work) => work(async () => ({ rows: [] })),
    async ageHeartbeat(instanceId, seconds) {
      const beatAt = world.heartbeats.get(instanceId)
      if (beatAt !== undefined) world.heartbeats.set(instanceId, beatAt - seconds)
    },
    async removeHeartbeat(instanceId) {
      world.heartbeats.delete(instanceId)
    },
    async hasHeartbeat(instanceId) {
      return world.heartbeats.has(instanceId)
    },
    newRecordId: () => `rec_${randomUUID()}`,
    async putRecord(recordId, data, version, lock) {
      world.records.set(recordId, { data, version, lock, incarnation: null })
    },
    async removeRecord(recordId) {
      world.records.delete(recordId)
    },
    async control(recordId) {
      const control = world.control.get(recordId)
      if (!control) return null
      return { ...control }
    },
    async setControl(recordId, control) {
      world.control.set(recordId, { ...control, incarnation: world.records.get(recordId)?.incarnation })
    },
    async content(recordId) {
      const snapshot = world.snapshots.get(recordId)
      return {
        snapshot: snapshot ? { epoch: snapshot.epoch, seq: snapshot.seq, state: snapshot.state } : null,
        updates: world.updates
          .filter((row) => row.recordId === recordId)
          .sort((a, b) => (a.seq ?? 0) - (b.seq ?? 0))
          .map((row) => ({ epoch: row.epoch, seq: row.seq })),
      }
    },
    async putLegacyContent(recordId, snapshot, updates) {
      if (snapshot) world.snapshots.set(recordId, { state: snapshot, epoch: null, seq: null, writtenAt: world.now() })
      for (const update of updates) world.updates.push({ recordId, update, epoch: null, seq: null, writtenAt: world.now() })
    },
    async putUpdateRow(recordId, epoch, seq, update) {
      world.updates.push({ recordId, update, epoch, seq, writtenAt: world.now() })
    },
    async removeSnapshot(recordId) {
      world.snapshots.delete(recordId)
    },
    async ageContent(recordId, seconds) {
      const snapshot = world.snapshots.get(recordId)
      if (snapshot) snapshot.writtenAt -= seconds
      for (const row of world.updates) if (row.recordId === recordId) row.writtenAt -= seconds
    },
  }
}

defineDocumentStoreContract('store in memory', memoryHarness)

describe('store in memory: stepping in around an operation', () => {
  const plain = { encodeSeed: seedOf, mustRebuild: false }

  it('a failure before the operation stores nothing', async () => {
    const world = createMemoryDocumentWorld([['r', { data: { f1: 'one' }, version: 1, incarnation: null }]])
    const store = new MemoryYjsDocumentStore(world)
    await store.beat('a')
    const outcome = await store.open('r', 'a', plain)
    if (outcome.kind !== 'opened') throw new Error('not opened')
    world.before = (operation) => {
      if (operation === 'appendUpdate') throw new Error('not stored')
    }
    await expect(store.appendUpdate(outcome.lease, new Uint8Array([0, 0]))).rejects.toThrow('not stored')
    expect(world.updates).toEqual([])
    expect(world.control.get('r')).toMatchObject({ writtenSeq: 1 })
  })

  it('a failure after the operation leaves the write stored although the caller got an error', async () => {
    const world = createMemoryDocumentWorld([['r', { data: { f1: 'one' }, version: 1, incarnation: null }]])
    const store = new MemoryYjsDocumentStore(world)
    await store.beat('a')
    const outcome = await store.open('r', 'a', plain)
    if (outcome.kind !== 'opened') throw new Error('not opened')
    world.after = (operation) => {
      if (operation === 'invalidate') throw new Error('answer lost')
    }
    await expect(store.invalidate(outcome.lease)).rejects.toThrow('answer lost')
    expect(world.control.get('r')).toMatchObject({ writtenSeq: 0, confirmedSeq: 0, owner: null, claim: null })
    expect(world.control.get('r')!.epoch).not.toBe(outcome.lease.epoch)
  })

  it('an operation can be held before it takes effect, and takes effect on what is stored when it is let go', async () => {
    const world = createMemoryDocumentWorld([['r', { data: { f1: 'one' }, version: 1, incarnation: null }]])
    const store = new MemoryYjsDocumentStore(world)
    await store.beat('a')
    const outcome = await store.open('r', 'a', plain)
    if (outcome.kind !== 'opened') throw new Error('not opened')
    let letGo: () => void = () => undefined
    const gate = new Promise<void>((resolve) => { letGo = resolve })
    world.before = (operation) => (operation === 'appendUpdate' ? gate : undefined)
    const pending = store.appendUpdate(outcome.lease, new Uint8Array([0, 0]))
    world.before = null
    expect(await store.invalidate(outcome.lease)).toBe(true)
    letGo()
    // Held while its generation was retired: it finds the lease stale.
    expect(await pending).toBeNull()
    expect(world.log).toEqual(['open:r', 'appendUpdate:r', 'invalidate:r'])
    expect(world.heartbeatLog).toEqual(['beat:a'])
  })
})

it('reading a control row includes its physical binding', async () => {
  const h = memoryHarness()
  const id = h.newRecordId(), owner = h.newInstanceId()
  await h.putRecord(id, { f: 'same' }, 7)
  await h.store.beat(owner)
  const result = await h.store.open(id, owner, { encodeSeed: seedOf, mustRebuild: false })
  expect(result.kind).toBe('opened')
  const before = await h.control(id)
  const world = (h.store as unknown as { world: ReturnType<typeof createMemoryDocumentWorld> }).world
  world.control.get(id)!.incarnation = 'different-binding'
  expect(await h.control(id)).not.toEqual(before)
})
