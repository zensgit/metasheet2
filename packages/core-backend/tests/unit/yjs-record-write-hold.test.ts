/**
 * A record write made from a realtime record document holds the document's place in the store for
 * as long as the write transaction runs, and is given up when the document is no longer the
 * current one of its record.
 *
 * Three parts: the service that holds the documents, asked directly; real connections against a
 * real adapter, sync service and bridge, with the document store and the record in memory; and
 * who in the source supplies what such a write does inside the transaction. That the control row
 * really cannot change while the transaction runs is decided on a real database, not here.
 */
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join, relative } from 'node:path'

import { afterEach, describe, expect, it, vi } from 'vitest'

import { YjsDocumentNotCurrentError, YjsSyncService } from '../../src/collab/yjs-sync-service'
import { until } from '../helpers/realtime-protection-harness'
import { MemoryYjsDocumentStore, seededMemoryStore, type MemoryDocumentWorld } from '../helpers/yjs-memory-document-store'
import { RECORD, change, editor, sendUpdate, shared, stage, teardown, type Stage } from '../helpers/yjs-realtime-stage'

const R = 'rec_1'
const noQuery = async () => ({ rows: [] })

const services: YjsSyncService[] = []
function start(): { world: MemoryDocumentWorld; service: YjsSyncService } {
  const { world } = seededMemoryStore(async () => ({ f1: 'one' }), 1)
  const service = new YjsSyncService(new MemoryYjsDocumentStore(world))
  services.push(service)
  return { world, service }
}
const stages: Stage[] = []
async function open(): Promise<Stage> {
  const s = await stage()
  stages.push(s)
  return s
}
afterEach(async () => {
  for (const service of services.splice(0)) await service.destroy()
  for (const s of stages.splice(0)) await teardown(s)
})

describe('the hold a record write takes on the document it is made from', () => {
  it('the document is the current one: the lease is checked once in the store, on the query it was handed, and the write goes on', async () => {
    const { world, service } = start()
    await service.getOrCreateDoc(R)
    const mark = service.writeMark(R)
    await expect(service.holdForRecordWrite(R, mark, noQuery)).resolves.toBeUndefined()
    expect(world.lockLog).toEqual([`lockLease:${R}`])
  })

  it('no mark, no document held, or a mark of another document: given up without asking the store', async () => {
    const { world, service } = start()
    await expect(service.holdForRecordWrite(R, null, noQuery)).rejects.toBeInstanceOf(YjsDocumentNotCurrentError)
    await service.getOrCreateDoc(R)
    const earlier = service.writeMark(R)
    await expect(service.holdForRecordWrite(R, null, noQuery)).rejects.toBeInstanceOf(YjsDocumentNotCurrentError)
    await service.invalidateDocs([R])
    await expect(service.holdForRecordWrite(R, earlier, noQuery)).rejects.toBeInstanceOf(YjsDocumentNotCurrentError)
    // The record has a new document by now: the mark of the earlier one does not borrow its place.
    await service.getOrCreateDoc(R)
    await expect(service.holdForRecordWrite(R, earlier, noQuery)).rejects.toBeInstanceOf(YjsDocumentNotCurrentError)
    expect(world.lockLog).toEqual([])
  })

  it('the store names another generation, another holder, another claim, or nothing: given up, each of them', async () => {
    const alter: Array<[string, (world: MemoryDocumentWorld) => void]> = [
      ['generation', (world) => { world.control.get(R)!.epoch = 'another-generation' }],
      ['holder', (world) => { world.control.get(R)!.owner = 'another-instance' }],
      ['claim', (world) => { world.control.get(R)!.claim = 'another-claim' }],
      ['no holder', (world) => { world.control.get(R)!.owner = null; world.control.get(R)!.claim = null }],
      ['no control row', (world) => { world.control.delete(R) }],
    ]
    for (const [what, apply] of alter) {
      const { world, service } = start()
      await service.getOrCreateDoc(R)
      const mark = service.writeMark(R)
      apply(world)
      await expect(service.holdForRecordWrite(R, mark, noQuery), what).rejects.toBeInstanceOf(YjsDocumentNotCurrentError)
      expect(world.lockLog, what).toEqual([`lockLease:${R}`])
    }
  })

  it('the document is ended in this process while the store is asked: given up, although the store said yes', async () => {
    const { world, service } = start()
    await service.getOrCreateDoc(R)
    const mark = service.writeMark(R)
    let answered: unknown = 'not asked'
    world.after = async (operation, _recordId, result) => {
      if (operation !== 'lockLease') return
      answered = result
      world.after = null
      await service.invalidateDocs([R])
    }
    await expect(service.holdForRecordWrite(R, mark, noQuery)).rejects.toBeInstanceOf(YjsDocumentNotCurrentError)
    expect(answered).toBe(true)
  })

  it('a store that cannot be asked: the error is thrown on, the write is given up', async () => {
    const { world, service } = start()
    await service.getOrCreateDoc(R)
    const mark = service.writeMark(R)
    world.before = (operation) => { if (operation === 'lockLease') throw new Error('connection reset') }
    await expect(service.holdForRecordWrite(R, mark, noQuery)).rejects.toThrow('connection reset')
  })
})

describe('the record write of the bridge', () => {
  it('supplies the hold with every write, and it is taken before the record is written', async () => {
    const s = await open()
    const order: string[] = []
    s.world.documents.after = ((previous) => (operation, recordId, result) => {
      if (operation === 'lockLease') order.push(`hold:${s.world.patches.length}`)
      return previous?.(operation, recordId, result)
    })(s.world.documents.after)
    const a = await editor(s, 'a')
    sendUpdate(a, change(a, 'f1', 'typed'))
    await until(() => s.world.patches.length === 1)
    expect(s.world.documentWriteHooks).toEqual(['supplied'])
    expect(order).toEqual(['hold:0'])
    sendUpdate(a, change(a, 'f2', 'more'))
    await until(() => s.world.patches.length === 2)
    expect(s.world.documentWriteHooks).toEqual(['supplied', 'supplied'])
    expect(order).toEqual(['hold:0', 'hold:1'])
    expect(a.invalidated).toEqual([])
  })

  it('the store names another holder when the write is made: nothing is written, the document ends, and every editor is told to open the record again', async () => {
    const s = await open()
    const a = await editor(s, 'a')
    const b = await editor(s, 'b')
    s.world.documents.before = ((previous) => async (operation, recordId) => {
      if (operation === 'lockLease') s.world.documents.control.get(RECORD)!.owner = 'another-instance'
      return previous?.(operation, recordId)
    })(s.world.documents.before)
    sendUpdate(a, change(a, 'f1', 'typed'))
    await until(() => a.invalidated.length === 1 && b.invalidated.length === 1)
    expect(a.invalidated).toEqual([{ recordId: RECORD, reason: 'reopen' }])
    expect(b.invalidated).toEqual([{ recordId: RECORD, reason: 'reopen' }])
    expect(s.world.patches).toEqual([])
    expect(s.world.documentWriteHooks).toEqual(['supplied'])
    expect(s.sync.getDoc(RECORD)).toBeUndefined()
    expect(shared(s)).toEqual({})
  })
})

describe('the version a record write of the bridge expects the record to have', () => {
  it('the service that holds the documents answers with the version the marked document stands on, and with nothing for a mark that is not of the held document', async () => {
    const { service } = start()
    await service.getOrCreateDoc(R)
    const mark = service.writeMark(R)
    expect(service.versionForRecordWrite(R, mark)).toBe(1)
    expect(service.versionForRecordWrite(R, null)).toBeNull()
    await service.recordWritten(R, mark!, 7)
    expect(service.versionForRecordWrite(R, mark)).toBe(7)
    await service.invalidateDocs([R])
    expect(service.versionForRecordWrite(R, mark)).toBeNull()
    // The record has a new document: the mark of the earlier one is not given its version.
    await service.getOrCreateDoc(R)
    expect(service.versionForRecordWrite(R, mark)).toBeNull()
    expect(service.versionForRecordWrite(R, service.writeMark(R))).toBe(1)
  })

  it('every write says it, and the next write says the version the one before it left', async () => {
    const s = await open()
    const a = await editor(s, 'a')
    sendUpdate(a, change(a, 'f1', 'typed'))
    await until(() => s.world.patches.length === 1)
    sendUpdate(a, change(a, 'f2', 'more'))
    await until(() => s.world.patches.length === 2)
    expect(s.world.expectedVersions).toEqual([1, 2])
    expect(a.invalidated).toEqual([])
  })

  it('somebody else wrote the record since, and this instance was not told: the write of the bridge is given up, what the other write set stays in the record, the document ends, and every editor is told to open the record again', async () => {
    const s = await open()
    const a = await editor(s, 'a')
    const b = await editor(s, 'b')
    // A write outside the bridge: the record moves to its next version. No notice reaches this instance.
    s.world.records.set(RECORD, { ...(s.world.records.get(RECORD) ?? {}), f1: 'set by the other write' })
    s.world.versions.set(RECORD, (s.world.versions.get(RECORD) ?? 1) + 1)
    const applied = vi.fn()
    s.sync.getDoc(RECORD)!.on('update', applied)
    sendUpdate(a, change(a, 'f1', 'typed over it'))
    await until(() => a.invalidated.length === 1 && b.invalidated.length === 1)
    expect(a.invalidated).toEqual([{ recordId: RECORD, reason: 'reopen' }])
    expect(applied).not.toHaveBeenCalled()
    expect(s.world.documentWriteHooks).toEqual([])
    expect(s.world.expectedVersions).toEqual([])
    expect(s.world.patches).toEqual([])
    expect(s.world.records.get(RECORD)).toMatchObject({ f1: 'set by the other write' })
    expect(s.sync.getDoc(RECORD)).toBeUndefined()
    // Opened again, the document is built from the record as the other write left it.
    const again = await editor(s, 'a')
    expect(again.fields().f1).toBe('set by the other write')
  })

  it('in the source the version is taken for the marked document, after the write was marked as running', () => {
    const bridge = readFileSync(join(__dirname, '../../src/collab/yjs-record-bridge.ts'), 'utf8')
      .split('\n').filter((line) => !/^\s*(\/\/|\*|\/\*)/.test(line)).join('\n')
    const running = bridge.indexOf('this.writing.add(recordId)')
    const taken = bridge.indexOf('sync.versionForRecordWrite(recordId, mark)')
    const written = bridge.indexOf('await this.recordWriteService.patchRecords(guarded)')
    expect(running).toBeGreaterThan(-1)
    expect(taken).toBeGreaterThan(running)
    expect(written).toBeGreaterThan(taken)
    expect(bridge).not.toContain('baseVersionOf(')
  })
})

describe('who supplies what a write made from a record document does inside the transaction', () => {
  const SRC = join(__dirname, '../../src')
  function sourceFiles(dir: string): string[] {
    return readdirSync(dir).flatMap((name) => {
      const path = join(dir, name)
      if (statSync(path).isDirectory()) return sourceFiles(path)
      return /\.(ts|tsx|js|mjs|cjs)$/.test(name) ? [path] : []
    })
  }
  const code = (text: string): string => text.split('\n').filter((line) => !/^\s*(\/\/|\*|\/\*)/.test(line)).join('\n')
  function suppliers(files: Array<{ file: string; text: string }>): string[] {
    return files.filter(({ text }) => /\bdocumentWrite\b/.test(code(text))).map(({ file }) => file).sort()
  }

  it('the name appears in the write service, which declares and calls it, and in the bridge, which supplies it: nowhere else', () => {
    const files = sourceFiles(SRC).map((path) => ({ file: relative(SRC, path), text: readFileSync(path, 'utf8') }))
    expect(files.length).toBeGreaterThan(500)
    expect(suppliers(files)).toEqual(['collab/yjs-record-bridge.ts', 'multitable/record-write-service.ts'])
    const bridge = code(files.find(({ file }) => file === 'collab/yjs-record-bridge.ts')!.text)
    expect(bridge.split('documentWrite').length - 1).toBe(1)
    const hook = bridge.slice(bridge.indexOf('documentWrite: { beforeRecordLocks:'), bridge.indexOf(' : input', bridge.indexOf('documentWrite: { beforeRecordLocks:')))
    expect(hook.trim().split('\n').map(line => line.trim())).toEqual([
      'documentWrite: { beforeRecordLocks: async (query: YjsTransactionQuery) => {',
      "if (typeof sync?.holdForRecordWrite === 'function') await sync.holdForRecordWrite(recordId, mark, query)",
      'if (owner) {',
      'const current = await query(lockYjsRecordSql, [recordId, owner.incarnation])',
      'if (!current.rows.length) throw new YjsRecordRetiredError()',
      '}',
      'if (isMultiOrgStrict()) {',
      'const orgId = input.access.authenticatedTenantId',
      'if (!orgId || !await isSheetInsideFence(query, input.sheetId, input.access)) throw new YjsContributionRefusedError()',
      'for (const actorId of allActorIds) {',
      "if (await readSessionOrgState(query, actorId, orgId) !== 'active') throw new YjsContributionRefusedError()",
      '}',
      '}',
      '}, ...(onVersionMismatch ? { onVersionMismatch } : {}) } }',
    ])
    const service = code(files.find(({ file }) => file === 'multitable/record-write-service.ts')!.text)
    // One declaration, two mentions in the guard rejecting both hooks (condition and error message),
    // two at the call before record locks, and one in the version mismatch check.
    expect(service.match(/\bdocumentWrite\b/g)).toHaveLength(6)
    expect(service.split('\n').map(line => line.trim())).toContain(
      "if (input.preWriteGuard && input.documentWrite) throw new Error('Cannot combine preWriteGuard and documentWrite')",
    )
  })

  it('whether a write may go on over another version is asked in the write service and answered in the bridge, by the catch-up that is attached to it and by nothing else; no other source file names the question', () => {
    const files = sourceFiles(SRC).map((path) => ({ file: relative(SRC, path), text: readFileSync(path, 'utf8') }))
    const naming = files.filter(({ text }) => /\bonVersionMismatch\b/.test(code(text))).map(({ file }) => file).sort()
    expect(naming).toEqual(['collab/yjs-record-bridge.ts', 'multitable/record-write-service.ts'])
    const bridge = code(files.find(({ file }) => file === 'collab/yjs-record-bridge.ts')!.text)
    // Without a catch-up attached there is no answer at all, and the answer is the judgment of the catch-up.
    expect(bridge).toContain('const onVersionMismatch = catchUp && mark')
    expect(bridge).toContain("if (catchUp.judge(recordId, mark.doc, facts).kind !== 'merge') return 'refuse'")
  })

  it('POSITIVE CONTROL — another file that names it is found, and a mention in a comment is not', () => {
    const files = [
      { file: 'multitable/record-write-service.ts', text: 'documentWrite?: Hooks' },
      { file: 'routes/example.ts', text: 'await service.patchRecords({ ...input, documentWrite: { beforeRecordLocks: async () => {} } })' },
      { file: 'routes/other.ts', text: '// documentWrite is supplied by the bridge only\nconst x = 1' },
    ]
    expect(suppliers(files)).toEqual(['multitable/record-write-service.ts', 'routes/example.ts'])
  })
})
