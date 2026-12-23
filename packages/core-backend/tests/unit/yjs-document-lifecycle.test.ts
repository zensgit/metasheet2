import { describe, expect, it, vi } from 'vitest'
import * as Y from 'yjs'
import { EventEmitter } from 'node:events'
import { createServer } from 'node:http'
import { Server } from 'socket.io'
import { YjsSyncService } from '../../src/collab/yjs-sync-service'
import { YjsWebSocketAdapter } from '../../src/collab/yjs-websocket-adapter'
import { matchesYjsNotice } from '../../src/collab/yjs-record-incarnation'
import { MemoryYjsDocumentStore, createMemoryDocumentWorld } from '../helpers/yjs-memory-document-store'

describe('record identity and lease cleanup', () => {
  it('rejects an unverified identity even when all three fixture properties are absent', async () => {
    const { MemoryYjsDocumentStore, createMemoryDocumentWorld } = await import('../helpers/yjs-memory-document-store')
    const { seedOf } = await import('../helpers/yjs-document-store-contract')
    const world = createMemoryDocumentWorld([['local-fixture', { version: 1, data: {} }]])
    const store = new MemoryYjsDocumentStore(world)
    await store.beat('fixture-owner')
    const opened = await store.open('local-fixture', 'fixture-owner', { encodeSeed: seedOf, mustRebuild: false })
    expect(opened.kind).toBe('opened')
    if (opened.kind !== 'opened') return
    expect(opened.lease.incarnation).toBeUndefined()
    expect(await store.appendUpdate(opened.lease, seedOf({}).state)).toBeNull()
  })
  it('sweep can collect a deleted record after its former holder discovers the deletion', async () => {
    const { MemoryYjsDocumentStore, createMemoryDocumentWorld } = await import('../helpers/yjs-memory-document-store')
    const { YjsSyncService } = await import('../../src/collab/yjs-sync-service')
    const world = createMemoryDocumentWorld([['local-fixture', { version: 1, data: {}, incarnation: 'old' }]])
    const store = new MemoryYjsDocumentStore(world)
    const service = new YjsSyncService(store)
    try {
      const doc = await service.getOrCreateDoc('local-fixture')
      world.snapshots.delete('local-fixture')
      world.records.delete('local-fixture')
      expect(await service.isCurrentDocument('local-fixture', doc)).toBe(false)
      expect(service.getDoc('local-fixture')).toBeUndefined()
      await store.sweep()
      expect(world.control.has('local-fixture')).toBe(false)
    } finally { await service.destroy() }
  })
})

describe('delayed recovery notifications', () => {
  it('preserves the newer document when a recovery notification arrives after reopening', async () => {
    const { MemoryYjsDocumentStore, createMemoryDocumentWorld } = await import('../helpers/yjs-memory-document-store')
    const { YjsSyncService } = await import('../../src/collab/yjs-sync-service')
    const id = 'local-fixture'
    const before = { incarnation: 'unchanged', version: 1, data: { field: 1 } }
    const world = createMemoryDocumentWorld([[id, before]])
    const store = new MemoryYjsDocumentStore(world)
    const service = new YjsSyncService(store)
    try {
      await service.getOrCreateDoc(id)
      const firstEpoch = service.generationOf(id)
      expect(await service.releaseDoc(id)).toBe('released')
      world.records.set(id, { ...before, version: 2, data: { field: 2 } })
      const next = await service.getOrCreateDoc(id)
      expect(service.generationOf(id)).not.toBe(firstEpoch)
      expect(next.getMap('fields').get('field')).toBe(2)
      next.getMap('fields').set('note', 3)
      await vi.waitFor(() => expect(service.writeMark(id)?.ackedSeq).toBe(2))
      const current = { ...world.control.get(id) }
      await service.invalidateDocs([id], [{ recordId: id, incarnation: before.incarnation }])
      expect({ held: service.getDoc(id) === next, claimUnchanged: world.control.get(id)?.claim === current.claim }).toEqual({ held: true, claimUnchanged: true })
    } finally { await service.destroy() }
  })
})

it('a new subscriber is refused when a version change cannot be read', async () => {
  const { MemoryYjsDocumentStore, createMemoryDocumentWorld } = await import('../helpers/yjs-memory-document-store')
  const { YjsSyncService, YjsDocUnavailableError } = await import('../../src/collab/yjs-sync-service')
  const id = 'local-fixture'
  const old = { incarnation: 'stable', version: 1, data: { field: 1 } }
  const world = createMemoryDocumentWorld([[id, old]])
  const store = new MemoryYjsDocumentStore(world)
  const service = new YjsSyncService(store)
  try {
    const held = await service.getOrCreateDoc(id)
    service.setCatchUp({ apply: () => { throw new Error('no movement to apply') } })
    world.records.set(id, { ...old, version: 2, data: { field: 2 } })
    const read = vi.spyOn(store, 'readMovement').mockRejectedValue(new Error('transient read'))
    const result = await service.getOrCreateDoc(id).then(doc => ({ delivered: doc === held, value: doc.getMap('fields').get('field') }), err => ({ refused: err instanceof YjsDocUnavailableError }))
    expect(read).toHaveBeenCalledTimes(1)
    expect(service.getDoc(id)).toBe(held)
    expect(result).toEqual({ refused: true })
  } finally { await service.destroy() }
})

it('never applies or relays a replacement row read between inspection and catch-up', async () => {
  const id = 'local-fixture'
  const old = { incarnation: 'original', version: 1, data: { field: 'old' } }
  const world = createMemoryDocumentWorld([[id, old]])
  const store = new MemoryYjsDocumentStore(world)
  const service = new YjsSyncService(store)
  const apply = vi.fn(() => 'merged' as const)
  try {
    const held = await service.getOrCreateDoc(id)
    const claim = { ...world.control.get(id) }
    service.setCatchUp({ apply })
    world.records.set(id, { ...old, version: 2 })
    world.before = operation => {
      if (operation === 'readMovement') world.records.set(id, { incarnation: 'next', version: 3, data: { field: 'new' } })
    }
    await service.heartbeat()
    expect(apply).not.toHaveBeenCalled()
    expect(service.getDoc(id)).toBeUndefined()
    expect(world.control.get(id)?.claim).not.toBe(claim.claim)
    expect(await service.isCurrentDocument(id, held)).toBe(false)
  } finally { await service.destroy() }
})

function socketStage(service: YjsSyncService, recordId: string, incarnation: string) {
  const adapter = new YjsWebSocketAdapter(service)
  const io = new Server(createServer())
  const ns = io.of('/yjs')
  const use = vi.spyOn(ns, 'use')
  adapter.setTokenVerifier(async token => token)
  adapter.setAuthChecker(async () => ({ canRead: true, canWrite: true, recordIncarnation: incarnation }))
  adapter.register(io)
  async function connect(id: string) {
    const inbound = new EventEmitter()
    const send = vi.fn()
    const join = vi.fn()
    const relay = vi.fn()
    const socket = { id, connected: true, handshake: { auth: { token: id } },
      on: inbound.on.bind(inbound), emit: send, join, leave: vi.fn(), to: () => ({ emit: relay }) }
    const next = vi.fn()
    await use.mock.calls[0][0](socket as never, next)
    expect(next.mock.calls).toEqual([[]])
    ns.listeners('connection')[0](socket as never)
    const subscribe = () => inbound.listeners('yjs:subscribe')[0]({ recordId, protocol: 1, generation: null })
    return { send, join, relay, subscribe, update: inbound.listeners('yjs:update')[0], message: inbound.listeners('yjs:message')[0] }
  }
  return { adapter, io, connect }
}

it('rejects only the failed repeat subscription on a socket that is already authorized', async () => {
  const recordId = 'synthetic-record'
  const incarnation = 'synthetic-row'
  const world = createMemoryDocumentWorld([[recordId, { data: { note: 'unchanged' }, version: 1, incarnation }]])
  const store = new MemoryYjsDocumentStore(world)
  const service = new YjsSyncService(store)
  const { adapter, io, connect } = socketStage(service, recordId, incarnation)
  try {
    const peer = await connect('member')
    await peer.subscribe()
    expect(peer.send.mock.calls.map(([event]) => event)).toEqual(['yjs:subscribed', 'yjs:message'])
    const epoch = service.generationOf(recordId)!
    expect(peer.join.mock.calls.map(([name]) => name)).toContain(`yjs-epoch:${JSON.stringify([recordId, incarnation, epoch, 1])}`)
    const presence = adapter.getPresenceSnapshot(recordId)
    peer.send.mockClear()
    world.before = op => { if (op === 'inspect') throw new Error('temporary failure') }
    await peer.subscribe()
    expect(peer.send.mock.calls).toEqual([['yjs:error', { recordId, code: 'UNAVAILABLE', message: 'Record document unavailable' }]])
    expect(adapter.getPresenceSnapshot(recordId)).toEqual(presence)
    world.before = null
    peer.send.mockClear()
    // A valid sync-step-one asks for the server state on the original subscription.
    await peer.message({ recordId, generation: service.generationOf(recordId), data: new Uint8Array([0, 0, 1, 0]) })
    expect(peer.send.mock.calls.map(([name]) => name)).toContain('yjs:message')
    expect(peer.send.mock.calls.filter(([name]) => name === 'yjs:error')).toEqual([])
  } finally { world.before = null; await service.destroy(); await io.close() }
})

it('refuses an inbound edit before applying or relaying it when the subscribed record has been replaced', async () => {
  const recordId = 'target'
  const row = { incarnation: 'original', version: 1, data: { quantity: 2 } }
  const world = createMemoryDocumentWorld([[recordId, row]])
  const service = new YjsSyncService(new MemoryYjsDocumentStore(world))
  const { io, connect } = socketStage(service, recordId, row.incarnation)
  const client = new Y.Doc()
  try {
    const peer = await connect('member')
    await peer.subscribe()
    await peer.message({ recordId, data: [0, 0, 1, 0] })
    const held = service.getDoc(recordId)!
    Y.applyUpdate(client, Y.encodeStateAsUpdate(held))
    const edit = (quantity: number) => {
      const vector = Y.encodeStateVector(client)
      client.getMap('fields').set('quantity', quantity)
      return Array.from(Y.encodeStateAsUpdate(client, vector))
    }
    await peer.update({ recordId, data: edit(3) })
    await vi.waitFor(() => expect(peer.relay).toHaveBeenCalledTimes(1))
    expect(held.getMap('fields').get('quantity')).toBe(3)
    const applied = vi.fn()
    held.on('update', applied)
    world.records.set(recordId, { ...row, incarnation: 'replacement' })
    await peer.update({ recordId, data: edit(4) })
    await vi.waitFor(() => {
      expect(applied.mock.calls.length > 0 || peer.send.mock.calls.some(([event]) => event === 'yjs:invalidated')).toBe(true)
    })
    expect(applied).not.toHaveBeenCalled()
    expect(peer.send).toHaveBeenCalledWith('yjs:invalidated', { recordId, reason: 'reopen' })
    expect(peer.relay).toHaveBeenCalledTimes(1)
    expect(world.records.get(recordId)?.data).toEqual({ quantity: 2 })
  } finally { client.destroy(); await service.destroy(); await io.close() }
})

it('a versioned notification matches an older copy or the observed generation at the same version', () => {
  const doc = { recordId: 'r', incarnation: 'physical', openedVersion: 8, epoch: 'old', claim: 'c' }
  const target = { recordId: 'r', incarnation: 'physical', committedVersion: 8, documentEpoch: 'old' }
  expect(matchesYjsNotice(target, { ...doc, openedVersion: 7, epoch: 'different' })).toBe(true)
  expect(matchesYjsNotice(target, doc)).toBe(true)
  expect(matchesYjsNotice(target, { ...doc, epoch: 'new' })).toBe(false)
  expect(matchesYjsNotice(target, { ...doc, openedVersion: 9 })).toBe(false)
  expect(matchesYjsNotice({ ...target, incarnation: 'other' }, doc)).toBe(false)
  expect(matchesYjsNotice({ ...doc, claim: 'other' }, doc)).toBe(false)
})

it('warns on a bare record identity and forwards the original invalidation target', async () => {
  const { createYjsInvalidator } = await import('../../src/collab/yjs-invalidation')
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
  const cancelPending = vi.fn(), invalidateDocs = vi.fn(), notifyInvalidated = vi.fn()
  const invalidate = createYjsInvalidator({ bridge: { cancelPending }, syncService: { invalidateDocs }, adapter: { notifyInvalidated } })
  const bare = { recordId: 'record', incarnation: 'row' }
  try {
    for (const target of [{ ...bare, retired: true }, { ...bare, committedVersion: 2 }, { ...bare, epoch: 'epoch', claim: 'claim' }]) {
      await invalidate(['record'], [target])
    }
    expect(warn).not.toHaveBeenCalled()
    await invalidate(['record'], [bare])
    expect(warn).toHaveBeenCalledTimes(1)
    for (const operation of [cancelPending, invalidateDocs, notifyInvalidated]) {
      expect(operation).toHaveBeenLastCalledWith(['record'], [bare])
    }
  } finally { warn.mockRestore() }
})

it('a repeated versioned notice preserves the successor edit until the whole record is invalidated', async () => {
  const { YjsRecordBridge } = await import('../../src/collab/yjs-record-bridge')
  const { createYjsInvalidator } = await import('../../src/collab/yjs-invalidation')
  const id = 'same-row'
  const row = { incarnation: 'physical', version: 1, data: { field: 'before' } }
  const service = new YjsSyncService(new MemoryYjsDocumentStore(createMemoryDocumentWorld([[id, row]])))
  const bridge = new YjsRecordBridge(service, { patchRecords: vi.fn() } as never, async () => null, { mergeWindowMs: 10_000 })
  const invalidate = createYjsInvalidator({ bridge, syncService: service, adapter: { notifyInvalidated: vi.fn() } })
  const notice = [{ recordId: id, incarnation: row.incarnation, committedVersion: 2 }]
  try {
    const old = await service.getOrCreateDoc(id)
    bridge.observe(id, old)
    old.getMap('fields').set('note', 'old edit')
    expect(bridge.getMetrics().pendingWriteCount).toBe(1)
    row.version = 2
    row.data = { field: 'after' }
    await invalidate([id], notice)
    expect(bridge.getMetrics().pendingWriteCount).toBe(0)
    expect(service.getDoc(id)).toBeUndefined()
    const fresh = await service.getOrCreateDoc(id)
    expect(fresh.getMap('fields').get('field')?.toString()).toBe('after')
    bridge.observe(id, fresh)
    fresh.getMap('fields').set('note', 'successor edit')
    await vi.waitFor(() => expect(service.writeMark(id)?.ackedSeq).toBe(2))
    await invalidate([id], notice)
    expect(bridge.getMetrics().pendingWriteCount).toBe(1)
    expect(service.getDoc(id)).toBe(fresh)
    expect(fresh.getMap('fields').get('note')).toBe('successor edit')
    await invalidate([id])
    expect(bridge.getMetrics().pendingWriteCount).toBe(0)
    expect(service.getDoc(id)).toBeUndefined()
  } finally { bridge.destroy(); await service.destroy() }
})

it('rechecks a notification during the first store read before publishing a document', async () => {
  const id = 'opening'
  const world = createMemoryDocumentWorld([[id, { incarnation: 'row', version: 7, data: { field: 'value' } }]])
  const store = new MemoryYjsDocumentStore(world)
  const service = new YjsSyncService(store)
  const open = store.open.bind(store)
  let firstEpoch: string | undefined
  vi.spyOn(store, 'open').mockImplementationOnce(async (...args) => {
    const outcome = await open(...args)
    if (outcome.kind !== 'opened') throw new Error('expected the initial document')
    firstEpoch = outcome.lease.epoch
    await service.invalidateDocs([id], [{ recordId: id, incarnation: 'row', committedVersion: 7, documentEpoch: null }])
    expect(service.getDoc(id)).toBeUndefined()
    return outcome
  })
  try {
    const doc = await service.getOrCreateDoc(id)
    expect(doc.getMap('fields').toJSON()).toEqual({ field: 'value' })
    expect(service.generationOf(id)).not.toBe(firstEpoch)
    expect(store.open).toHaveBeenCalledTimes(2)
  } finally { await service.destroy() }
})

it.each(['open', 'inspect'] as const)('a foreign notice during %s rechecks a clean claim without losing its confirmed bytes', async phase => {
  const id = 'clean-claim'
  const world = createMemoryDocumentWorld([[id, { incarnation: 'row', version: 7, data: { field: 'value' } }]])
  const store = new MemoryYjsDocumentStore(world)
  const service = new YjsSyncService(store)
  try {
    const old = await service.getOrCreateDoc(id)
    const epoch = service.generationOf(id)
    old.getText('confirmed').insert(0, 'retained collaborative text')
    await vi.waitFor(() => expect(service.writeMark(id)?.ackedSeq).toBe(2))
    expect(await service.releaseDoc(id)).toBe('released')
    const snapshot = structuredClone(world.snapshots.get(id))
    const inspect = vi.spyOn(store, 'inspect')
    const open = vi.spyOn(store, 'open')
    world.after = async operation => {
      if (operation !== phase) return
      world.after = null
      await service.invalidateDocs([id], [{ recordId: id, incarnation: 'foreign', retired: true }])
      expect(service.getDoc(id)).toBeUndefined()
    }
    const next = await service.getOrCreateDoc(id)
    expect(next.getText('confirmed').toString()).toBe('retained collaborative text')
    expect(service.generationOf(id)).toBe(epoch)
    expect(world.snapshots.get(id)).toEqual(snapshot)
    expect(world.updates).toEqual([])
    expect(inspect).toHaveBeenCalledTimes(2)
    expect(open).toHaveBeenCalledTimes(1)
  } finally { world.after = null; await service.destroy() }
})

it('a delayed targeted notice retires a reclaimed generation and preserves edits in its successor', async () => {
  const id = 'released'
  const world = createMemoryDocumentWorld([[id, { incarnation: 'row', version: 7, data: { f: 'same' } }]])
  const service = new YjsSyncService(new MemoryYjsDocumentStore(world))
  try {
    await service.getOrCreateDoc(id)
    const documentEpoch = service.generationOf(id)!
    const target = { recordId: id, incarnation: 'row', committedVersion: 7, documentEpoch }
    expect(await service.releaseDoc(id)).toBe('released')
    await service.getOrCreateDoc(id)
    expect(service.generationOf(id)).toBe(documentEpoch)
    await service.invalidateDocs([id], [target])
    expect(service.getDoc(id)).toBeUndefined()
    const successor = await service.getOrCreateDoc(id)
    expect(service.generationOf(id)).not.toBe(documentEpoch)
    successor.getText('note').insert(0, 'new edit')
    await vi.waitFor(() => expect(service.writeMark(id)?.ackedSeq).toBe(2))
    const claim = world.control.get(id)!.claim
    await service.invalidateDocs([id], [target])
    expect(service.getDoc(id)).toBe(successor)
    expect(successor.getText('note').toString()).toBe('new edit')
    expect(world.control.get(id)!.claim).toBe(claim)
    expect(world.updates).toHaveLength(1)
  } finally { await service.destroy() }
})


it('another instance addresses a targeted generation without sending its successor a reopen', async () => {
  const id = 'shared-record', incarnation = 'physical'
  const world = createMemoryDocumentWorld([[id, { incarnation, version: 7, data: { field: 'value' } }]])
  const origin = new YjsSyncService(new MemoryYjsDocumentStore(world))
  const holder = new YjsSyncService(new MemoryYjsDocumentStore(world))
  const adapter = new YjsWebSocketAdapter(origin)
  const io = new Server(createServer())
  adapter.register(io)
  const to = vi.spyOn(io.of('/yjs'), 'to')
  try {
    await holder.getOrCreateDoc(id)
    const documentEpoch = holder.generationOf(id)!
    const notice = { recordId: id, incarnation, documentEpoch, committedVersion: 7 }
    const { createYjsInvalidator } = await import('../../src/collab/yjs-invalidation')
    const invalidate = createYjsInvalidator({ bridge: { cancelPending: vi.fn() }, syncService: origin, adapter })
    await invalidate([id], [notice])
    expect(to.mock.calls).toEqual([[`yjs-epoch:${JSON.stringify([id, incarnation, documentEpoch, 7])}`]])
    await holder.invalidateDocs([id], [notice])
    const fresh = await holder.getOrCreateDoc(id)
    expect(holder.generationOf(id)).not.toBe(documentEpoch)
    await invalidate([id], [notice])
    expect(to.mock.calls[1]).toEqual(to.mock.calls[0])
    expect(holder.getDoc(id)).toBe(fresh)
  } finally { await origin.destroy(); await holder.destroy(); await io.close() }
})

it('an authoritative link change addresses the observed document while a pure materialization leaves it alone', async () => {
  const { readYjsRecordOwners } = await import('../../src/collab/yjs-record-incarnation')
  const { createYjsInvalidationPostCommitHook } = await import('../../src/multitable/post-commit-hooks')
  const query = vi.fn(async (_sql: string, _params: unknown[]) => ({
    rows: [{ id: 'link', version: 7, yjs_incarnation: 'physical', document_epoch: 'old' }],
  }))
  const targets = await readYjsRecordOwners(query, ['link'])
  expect(query).toHaveBeenCalledTimes(1)
  expect(query.mock.calls[0][0]).toContain('SELECT s.epoch FROM meta_record_yjs_states')
  expect(query.mock.calls[0][0]).toContain('ORDER BY id FOR KEY SHARE')
  const local = { recordId: 'link', incarnation: 'physical', openedVersion: 7 }
  expect(matchesYjsNotice(targets[0], { ...local, epoch: 'old' })).toBe(true)
  expect(matchesYjsNotice(targets[0], { ...local, epoch: 'new' })).toBe(false)
  const invalidate = vi.fn()
  const hook = createYjsInvalidationPostCommitHook(invalidate)
  const group = { recordIds: ['link', 'formula'], sheetId: 'sheet', actorId: null }
  await hook({ ...group, committedOwners: targets })
  await hook({ ...group, recordIds: ['formula'], committedOwners: [] })
  expect(invalidate.mock.calls).toEqual([[['link'], targets]])
})

it('a failed final read cannot publish a seed invalidated while that read was pending', async () => {
  const id = 'new-seed'
  const world = createMemoryDocumentWorld([[id, { incarnation: 'row', version: 7, data: { field: 'value' } }]])
  const store = new MemoryYjsDocumentStore(world)
  const service = new YjsSyncService(store)
  let oldEpoch: string | undefined
  vi.spyOn(store, 'inspect').mockImplementationOnce(async () => {
    oldEpoch = world.control.get(id)?.epoch
    await service.invalidateDocs([id], [{ recordId: id, incarnation: 'row', committedVersion: 7, documentEpoch: null }])
    throw new Error('read unavailable')
  })
  try {
    await expect(service.getOrCreateDoc(id)).rejects.toThrow('Record document is not available')
    expect(oldEpoch).toBeDefined()
    expect(service.getDoc(id)).toBeUndefined()
    const opened = await service.getOrCreateDoc(id)
    expect(opened.getMap('fields').toJSON()).toEqual({ field: 'value' })
    expect(service.generationOf(id)).not.toBe(oldEpoch)
  } finally { await service.destroy() }
})
