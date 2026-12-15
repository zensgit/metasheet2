/**
 * Whether a realtime record document can catch up with a record that somebody else has written:
 * the judgment by itself. It is a function of what it is handed; nothing here connects anywhere.
 */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

import { describe, expect, it } from 'vitest'

import {
  judgeVersionCatchUp,
  sameAsDocument,
  type YjsCatchUpLocalState,
  type YjsCatchUpRange,
  type YjsDocumentFieldValue,
} from '../../src/collab/yjs-version-catch-up'
import { canEditWhileLocked } from '../../src/multitable/record-lock'

const automation = (version: number, ...changedFieldIds: string[]) => ({ version, action: 'update', source: 'automation', changedFieldIds })
const marker = (version: number, kind: string) => ({ version, kind })
const text = (value: string): YjsDocumentFieldValue => ({ kind: 'text', value })
const plain = (value: unknown): YjsDocumentFieldValue => ({ kind: 'value', value })

function range(overrides: Partial<YjsCatchUpRange> = {}): YjsCatchUpRange {
  return {
    expectedVersion: 3,
    currentVersion: 4,
    currentData: { title: 'a title', amount: 12, status: 'open' },
    locked: false,
    lockedBy: null,
    createdBy: 'creator',
    revisions: [automation(4, 'amount')],
    markers: [],
    ...overrides,
  }
}
function local(overrides: { pending?: string[]; contributors?: string[]; document?: Record<string, YjsDocumentFieldValue> } = {}): YjsCatchUpLocalState {
  const document: Record<string, YjsDocumentFieldValue> = { title: text('a title'), amount: plain(7), status: text('open'), ...(overrides.document ?? {}) }
  return {
    pendingFieldIds: new Set(overrides.pending ?? []),
    contributorIds: overrides.contributors ?? [],
    documentField: (fieldId) => document[fieldId] ?? { kind: 'absent' },
  }
}
const refused = (reason: string) => ({ kind: 'refuse', reason })

describe('coverage: every version between the two has exactly one revision or one marker', () => {
  it('one automation update: the field it changed is taken from the record', () => {
    expect(judgeVersionCatchUp(range(), local())).toEqual({ kind: 'merge', fieldIds: ['amount'], lock: { locked: false, lockedBy: null, createdBy: 'creator' } })
  })

  it('several steps, each version covered once, by revisions and markers together', () => {
    const verdict = judgeVersionCatchUp(range({
      currentVersion: 7,
      revisions: [automation(4, 'amount'), automation(6, 'amount')],
      markers: [marker(5, 'lock'), marker(7, 'unlock')],
    }), local())
    expect(verdict).toMatchObject({ kind: 'merge', fieldIds: ['amount'] })
  })

  it.each([
    ['a version with neither a revision nor a marker', range({ currentVersion: 5, revisions: [automation(5, 'amount')] }), 'gap'],
    ['nothing at all in the range', range({ revisions: [] }), 'gap'],
    ['the last version is missing', range({ currentVersion: 5, revisions: [automation(4, 'amount')] }), 'gap'],
    ['two revisions of one version', range({ revisions: [automation(4, 'amount'), automation(4, 'status')] }), 'duplicate'],
    ['a revision and a marker of one version', range({ markers: [marker(4, 'lock')] }), 'duplicate'],
    ['a step from before the range', range({ revisions: [automation(3, 'amount'), automation(4, 'amount')] }), 'gap'],
    ['a step from after the range', range({ revisions: [automation(4, 'amount'), automation(5, 'amount')] }), 'gap'],
    ['a version that is not a whole number', range({ revisions: [automation(4.5, 'amount')] }), 'gap'],
    ['the record is at an earlier version than the document stands on', range({ expectedVersion: 6, currentVersion: 4, revisions: [] }), 'behind'],
  ])('%s: cannot be caught up with', (_name, given, reason) => {
    expect(judgeVersionCatchUp(given, local())).toEqual(refused(reason))
  })

  it('the same version on both sides is covered by nothing: there is nothing to take, and the lock of the record is followed', () => {
    expect(judgeVersionCatchUp(range({ currentVersion: 3, revisions: [] }), local())).toEqual({ kind: 'merge', fieldIds: [], lock: { locked: false, lockedBy: null, createdBy: 'creator' } })
  })
})

describe('every step is one a document may catch up with', () => {
  it.each([
    ['an update that is not by an automation', { version: 4, action: 'update', source: 'rest', changedFieldIds: ['amount'] }],
    ['the result of an approval written back', { version: 4, action: 'update', source: 'approval', changedFieldIds: ['amount'] }],
    ['a write of the bridge of another process', { version: 4, action: 'update', source: 'yjs-bridge', changedFieldIds: ['amount'] }],
    ['a delete by an automation', { version: 4, action: 'delete', source: 'automation', changedFieldIds: [] }],
    ['a create by an automation', { version: 4, action: 'create', source: 'automation', changedFieldIds: [] }],
    ['a restore', { version: 4, action: 'update', source: 'restore', changedFieldIds: ['amount'] }],
  ])('%s cannot', (_name, revision) => {
    expect(judgeVersionCatchUp(range({ revisions: [revision] }), local())).toEqual(refused('not-mergeable'))
  })

  it('one such step among mergeable ones is enough', () => {
    const given = range({ currentVersion: 6, revisions: [automation(4, 'amount'), { version: 5, action: 'update', source: 'rest', changedFieldIds: ['status'] }, automation(6, 'amount')] })
    expect(judgeVersionCatchUp(given, local())).toEqual(refused('not-mergeable'))
  })

  it('a marker of a kind that is neither a lock nor an unlock cannot', () => {
    expect(judgeVersionCatchUp(range({ revisions: [], markers: [marker(4, 'archive')] }), local())).toEqual(refused('not-mergeable'))
  })

  it('a lock and an unlock can: only the version and the lock are followed', () => {
    const verdict = judgeVersionCatchUp(range({ currentVersion: 5, revisions: [], markers: [marker(4, 'lock'), marker(5, 'unlock')] }), local())
    expect(verdict).toEqual({ kind: 'merge', fieldIds: [], lock: { locked: false, lockedBy: null, createdBy: 'creator' } })
  })
})

describe('conflict, field by field', () => {
  it('a field the automation changed that has a change of this process waiting, being written or put back: conflict', () => {
    expect(judgeVersionCatchUp(range(), local({ pending: ['amount'] }))).toEqual(refused('conflict'))
  })

  it('a waiting change of another field is no conflict', () => {
    expect(judgeVersionCatchUp(range(), local({ pending: ['title'] }))).toMatchObject({ kind: 'merge', fieldIds: ['amount'] })
  })

  it('a field the document holds as a collaborative text, changed to another value: conflict, although nobody has a change waiting', () => {
    const given = range({ currentData: { title: 'another title', amount: 12, status: 'open' }, revisions: [automation(4, 'title')] })
    expect(judgeVersionCatchUp(given, local())).toEqual(refused('conflict'))
  })

  it('a field whose value in the record now is what the document holds is left out, also when a change of it waits and also when it is a text', () => {
    const given = range({ currentData: { title: 'a title', amount: 7, status: 'open' }, revisions: [automation(4, 'amount', 'title')] })
    expect(judgeVersionCatchUp(given, local({ pending: ['amount', 'title'] }))).toMatchObject({ kind: 'merge', fieldIds: [] })
  })

  it('the fields of every automation update of the range count, each once, in the order of their names', () => {
    const given = range({
      currentVersion: 6,
      currentData: { title: 'a title', amount: 12, status: 'open', rating: 5, tags: ['x', 'y'] },
      revisions: [automation(4, 'tags', 'amount'), automation(5, 'rating'), automation(6, 'amount')],
    })
    const verdict = judgeVersionCatchUp(given, local({ document: { rating: plain(1), tags: plain(['x']) } }))
    expect(verdict).toMatchObject({ kind: 'merge', fieldIds: ['amount', 'rating', 'tags'] })
  })

  it('a field the automation set and the document does not have is taken; one it cleared and the document does not have is left out', () => {
    const given = range({ currentData: { title: 'a title', amount: 12, added: 3 }, revisions: [automation(4, 'added', 'cleared')] })
    expect(judgeVersionCatchUp(given, local())).toMatchObject({ kind: 'merge', fieldIds: ['added'] })
  })

  it('a field the automation cleared while the document holds a value is a conflict, whether the document holds a value or a text', () => {
    const cleared = range({ currentData: { title: 'a title' }, revisions: [automation(4, 'amount')] })
    expect(judgeVersionCatchUp(cleared, local())).toEqual(refused('conflict'))
    const clearedToNull = range({ currentData: { title: 'a title', amount: null }, revisions: [automation(4, 'amount')] })
    expect(judgeVersionCatchUp(clearedToNull, local())).toEqual(refused('conflict'))
    const clearedText = range({ currentData: { amount: 12 }, revisions: [automation(4, 'title')] })
    expect(judgeVersionCatchUp(clearedText, local())).toEqual(refused('conflict'))
  })

  it('a conflict is found although an earlier field of the range is fine', () => {
    const given = range({ revisions: [automation(4, 'amount', 'status')], currentData: { title: 'a title', amount: 12, status: 'closed' } })
    expect(judgeVersionCatchUp(given, local())).toEqual(refused('conflict'))
  })
})

describe('the value of a field in the record against what the document holds: the encoding a document is seeded with', () => {
  it.each([
    ['a string against a text of the same characters', 'abc', text('abc'), true],
    ['a string against a text of other characters', 'abc', text('abd'), false],
    ['a string against the same plain string a client set', 'abc', plain('abc'), true],
    ['a number against the same number', 12, plain(12), true],
    ['a number against another number', 12, plain(13), false],
    ['a number against a text of its digits', 12, text('12'), false],
    ['a list against a list of the same members in the same order', ['x', 'y'], plain(['x', 'y']), true],
    ['a list against the same members in another order', ['x', 'y'], plain(['y', 'x']), false],
    ['false against false', false, plain(false), true],
    ['nothing against an absent key', undefined, { kind: 'absent' } as YjsDocumentFieldValue, true],
    ['null against an absent key', null, { kind: 'absent' } as YjsDocumentFieldValue, true],
    ['null against a value', null, plain(0), false],
    ['a value against an absent key', 0, { kind: 'absent' } as YjsDocumentFieldValue, false],
    ['an empty string against an absent key', '', { kind: 'absent' } as YjsDocumentFieldValue, false],
  ])('%s', (_name, recordValue, held, same) => {
    expect(sameAsDocument(recordValue, held)).toBe(same)
  })
})

describe('a lock in the range, or a record that is locked now', () => {
  const locked = { locked: true, lockedBy: 'locker', createdBy: 'creator' }

  it('nobody has anything waiting: the lock is followed', () => {
    const verdict = judgeVersionCatchUp(range({ ...locked, revisions: [], markers: [marker(4, 'lock')] }), local())
    expect(verdict).toEqual({ kind: 'merge', fieldIds: [], lock: locked })
  })

  it.each([
    ['the locker alone', ['locker'], 'merge'],
    ['the creator alone', ['creator'], 'merge'],
    ['the locker and the creator', ['locker', 'creator'], 'merge'],
    ['somebody else alone', ['editor'], 'refuse'],
    ['the locker first and somebody else after', ['locker', 'editor'], 'refuse'],
    ['somebody else first and the locker after', ['editor', 'locker'], 'refuse'],
    ['a contributor nobody can name', ['unknown'], 'refuse'],
  ])('what waits was contributed by %s', (_name, contributors, kind) => {
    const verdict = judgeVersionCatchUp(range({ ...locked, revisions: [], markers: [marker(4, 'lock')] }), local({ pending: ['title'], contributors }))
    expect(verdict.kind).toBe(kind)
    if (verdict.kind === 'refuse') expect(verdict.reason).toBe('locked-contributor')
  })

  it('the record was locked and unlocked again in the range: nobody locks it now, and only the creator passes', () => {
    const given = range({ currentVersion: 5, revisions: [], markers: [marker(4, 'lock'), marker(5, 'unlock')] })
    expect(judgeVersionCatchUp(given, local({ pending: ['title'], contributors: ['creator'] })).kind).toBe('merge')
    expect(judgeVersionCatchUp(given, local({ pending: ['title'], contributors: ['locker'] }))).toEqual(refused('locked-contributor'))
  })

  it('the record is locked now although the range holds no lock (it was locked before the document was opened): the contributors are judged all the same', () => {
    const given = range({ ...locked })
    expect(judgeVersionCatchUp(given, local({ pending: ['title'], contributors: ['editor'] }))).toEqual(refused('locked-contributor'))
    expect(judgeVersionCatchUp(given, local({ pending: ['title'], contributors: ['locker'] })).kind).toBe('merge')
  })

  it('only an unlock in the range and a record that is not locked: the contributors are not judged', () => {
    const given = range({ revisions: [], markers: [marker(4, 'unlock')] })
    expect(judgeVersionCatchUp(given, local({ pending: ['title'], contributors: ['editor'] })).kind).toBe('merge')
  })

  it('agrees with the rule the write service uses, contributor by contributor', () => {
    for (const actorId of ['locker', 'creator', 'editor', 'admin', '']) {
      const verdict = judgeVersionCatchUp(range({ ...locked, revisions: [], markers: [marker(4, 'lock')] }), local({ pending: ['title'], contributors: [actorId] }))
      expect(verdict.kind === 'merge', actorId).toBe(canEditWhileLocked(actorId, { lockedBy: 'locker', createdBy: 'creator' }))
    }
    const source = readFileSync(join(__dirname, '../../src/collab/yjs-version-catch-up.ts'), 'utf8')
    expect(source).toContain("import { canEditWhileLocked } from '../multitable/record-lock'")
    expect(source).toContain('if (!canEditWhileLocked(actorId, { lockedBy: lock.lockedBy, createdBy: lock.createdBy })) return refuse(')
  })

  it('a conflict is answered before the lock is looked at', () => {
    const given = range({ ...locked, markers: [], revisions: [automation(4, 'amount')] })
    expect(judgeVersionCatchUp(given, local({ pending: ['amount'], contributors: ['editor'] }))).toEqual(refused('conflict'))
  })
})

describe('the judgment reads nothing but what it is handed', () => {
  it('the module imports the lock rule and nothing else, awaits nothing, and does not name the question of the write service', () => {
    const source = readFileSync(join(__dirname, '../../src/collab/yjs-version-catch-up.ts'), 'utf8')
    const code = source.split('\n').filter((line) => !/^\s*(\/\/|\*|\/\*)/.test(line)).join('\n')
    expect(code.match(/^import .*$/gm)).toEqual(["import { canEditWhileLocked } from '../multitable/record-lock'"])
    expect(code).not.toMatch(/\bawait\b|\basync\b|Promise/)
    expect(code).not.toContain('onVersionMismatch')
  })
})
