/**
 * A locked record takes realtime changes from its locker and its creator only.
 *
 * Real connections against a real adapter, sync service and bridge; the document store and the
 * record are in memory. The lock is the one the record has when its document is opened.
 */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import { canEditWhileLocked, ensureRecordNotLocked } from '../../src/multitable/record-lock'
import { settle, until } from '../helpers/realtime-protection-harness'
import { RECORD, change, editor, sendUpdate, shared, stage, teardown, type Stage } from '../helpers/yjs-realtime-stage'

const stages: Stage[] = []
async function open(lock: Partial<Stage['world']['lock']> = {}): Promise<Stage> {
  const s = await stage({ mergeWindowMs: 30 })
  stages.push(s)
  Object.assign(s.world.lock, lock)
  return s
}
afterEach(async () => {
  for (const s of stages.splice(0)) await teardown(s)
})
const LOCKED = { locked: true, lockedBy: 'locker', createdBy: 'creator' }

describe('a record that is locked when its document is opened', () => {
  it('somebody who is neither its locker nor its creator is told at the subscription that the record is read-only for them', async () => {
    const s = await open(LOCKED)
    const other = await editor(s, 'editor')
    expect(other.subscribed).toHaveLength(1)
    expect(other.subscribed[0].readOnly).toBe(true)
    expect(s.sync.lockOf(RECORD)).toEqual(LOCKED)
  })

  it('a change of theirs is not applied, not relayed and not written; they are told that the record is locked, with a notice of its own, and are out of the record', async () => {
    const s = await open(LOCKED)
    const witness = await editor(s, 'locker')
    const other = await editor(s, 'editor')
    const before = shared(s)
    sendUpdate(other, change(other, 'f1', 'typed into a locked record'))
    await until(() => other.invalidated.length === 1)
    expect(other.invalidated).toEqual([{ recordId: RECORD, reason: 'locked' }])
    expect(other.errors).toEqual([])
    await settle(120)
    expect(shared(s)).toEqual(before)
    expect(witness.received).toEqual([])
    expect(witness.invalidated).toEqual([])
    expect(s.world.patches).toEqual([])
    // The document goes on for the others.
    expect(s.sync.getDoc(RECORD)).toBeDefined()
    sendUpdate(other, change(other, 'f2', 'once more'))
    await until(() => other.errors.length === 1)
    expect(other.errors[0]).toMatchObject({ code: 'FORBIDDEN', message: 'Not subscribed' })
  })

  it.each(['locker', 'creator'])('its %s is not read-only: a change of theirs is applied, relayed and written', async (user) => {
    const s = await open(LOCKED)
    const witness = await editor(s, user === 'locker' ? 'creator' : 'locker')
    const exempt = await editor(s, user)
    expect(exempt.subscribed[0].readOnly).toBe(false)
    sendUpdate(exempt, change(exempt, 'f1', `typed by the ${user}`))
    await until(() => shared(s).f1 === `typed by the ${user}`)
    await until(() => witness.received.length === 1)
    await until(() => s.world.patches.length === 1)
    expect(exempt.invalidated).toEqual([])
    expect(s.world.patches[0]).toMatchObject({ actorId: user })
  })

  it('who is read-only and who is refused is decided by the rule the record write uses: locker, creator, another editor and an administrator, each against that rule', async () => {
    const row = { locked: true, locked_by: 'locker', created_by: 'creator' }
    for (const user of ['locker', 'creator', 'editor', 'admin']) {
      const s = await open(LOCKED)
      const target = await editor(s, user)
      const mayEdit = canEditWhileLocked(user, { lockedBy: 'locker', createdBy: 'creator' })
      // The record write refuses exactly those the rule does not let through.
      let refusedByRecordWrite = false
      try {
        ensureRecordNotLocked(user, row, () => new Error('locked'))
      } catch {
        refusedByRecordWrite = true
      }
      expect(refusedByRecordWrite, user).toBe(!mayEdit)
      expect(target.subscribed[0].readOnly, user).toBe(!mayEdit)
      sendUpdate(target, change(target, 'f1', `typed by ${user}`))
      if (mayEdit) {
        await until(() => shared(s).f1 === `typed by ${user}`)
        expect(target.invalidated, user).toEqual([])
      } else {
        await until(() => target.invalidated.length === 1)
        expect(target.invalidated, user).toEqual([{ recordId: RECORD, reason: 'locked' }])
        expect(shared(s).f1, user).not.toBe(`typed by ${user}`)
      }
    }
  })

  it('in the source the adapter asks that rule itself, as that function', () => {
    const adapter = readFileSync(join(__dirname, '../../src/collab/yjs-websocket-adapter.ts'), 'utf8')
    expect(adapter).toContain("import { canEditWhileLocked } from '../multitable/record-lock'")
    expect(adapter).toContain('return lock !== null && lock.locked && !canEditWhileLocked(userId, { lockedBy: lock.lockedBy, createdBy: lock.createdBy })')
    expect(adapter.split('canEditWhileLocked(')).toHaveLength(2)
  })
})

describe('a record that is not locked when its document is opened', () => {
  it('nobody is read-only, and a change of anybody who may write is applied', async () => {
    const s = await open({ locked: false, lockedBy: null, createdBy: 'creator' })
    const other = await editor(s, 'editor')
    expect(other.subscribed[0].readOnly).toBe(false)
    expect(s.sync.lockOf(RECORD)).toEqual({ locked: false, lockedBy: null, createdBy: 'creator' })
    sendUpdate(other, change(other, 'f1', 'typed'))
    await until(() => shared(s).f1 === 'typed')
    expect(other.invalidated).toEqual([])
  })

  it('it is locked by somebody else while the document is open: the change that was on its way is not written, the document ends, every editor opens the record again, and the record is read-only for them then', async () => {
    const s = await open({ locked: false, lockedBy: null, createdBy: 'creator' })
    const other = await editor(s, 'editor')
    const locker = await editor(s, 'locker')
    // The lock lands outside the bridge: the record moves to its next version, and nobody tells this instance.
    Object.assign(s.world.lock, { locked: true, lockedBy: 'locker' })
    s.world.versions.set(RECORD, (s.world.versions.get(RECORD) ?? 1) + 1)
    sendUpdate(other, change(other, 'f1', 'typed while the lock landed'))
    await until(() => other.invalidated.length === 1 && locker.invalidated.length === 1)
    expect(other.invalidated).toEqual([{ recordId: RECORD, reason: 'reopen' }])
    expect(s.world.patches).toEqual([])
    expect((s.world.records.get(RECORD) as { f1?: unknown }).f1).not.toBe('typed while the lock landed')
    const again = await editor(s, 'editor')
    expect(again.subscribed[0].readOnly).toBe(true)
    expect(again.fields().f1).not.toBe('typed while the lock landed')
    const lockerAgain = await editor(s, 'locker')
    expect(lockerAgain.subscribed[0].readOnly).toBe(false)
  })
})
