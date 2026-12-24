import { describe, expect, it } from 'vitest'
import { fingerprintTaskCreate, isCreateKey, isPrintableId, isStorableText, isValidMemberId, MEMBER_ID_MAX_LENGTH, resolveCreateAssigneeIds } from '../../src/services/task-create'
import { newTaskEventId } from '../../src/services/task-ids-runtime'

describe('task create assignees', () => {
  it('inserts the creator when the field is omitted', () => {
    expect(resolveCreateAssigneeIds({ assignees: undefined, creatorId: 'u1' })).toEqual(['u1'])
  })

  it('inserts nobody when the array is empty', () => {
    expect(resolveCreateAssigneeIds({ assignees: [], creatorId: 'u1' })).toEqual([])
  })

  it('inserts only the listed users', () => {
    expect(resolveCreateAssigneeIds({ assignees: ['u2', 'u2'], creatorId: 'u1' })).toEqual(['u2'])
  })

  it('rejects an assignee id the table check would refuse', () => {
    for (const assignees of [['bad id'], ['备料'], ['usr\n'], ['usr\u0000']]) {
      expect(() => resolveCreateAssigneeIds({ assignees, creatorId: 'u1' })).toThrowError(
        expect.objectContaining({ status: 422, code: 'INVALID_ASSIGNEES' }),
      )
    }
    expect(() => resolveCreateAssigneeIds({ assignees: undefined, creatorId: 'bad id' })).toThrowError(
      expect.objectContaining({ status: 422, code: 'INVALID_ASSIGNEES' }),
    )
  })

  it('rejects "." and ".." for both an explicit assignee and the omitted-field creator row', () => {
    for (const dot of ['.', '..']) {
      expect(() => resolveCreateAssigneeIds({ assignees: [dot], creatorId: 'u1' })).toThrowError(
        expect.objectContaining({ status: 422, code: 'INVALID_ASSIGNEES' }),
      )
      expect(() => resolveCreateAssigneeIds({ assignees: undefined, creatorId: dot })).toThrowError(
        expect.objectContaining({ status: 422, code: 'INVALID_ASSIGNEES' }),
      )
    }
  })

  it('bounds member ids at 255 characters for an explicit assignee, the creator row, and the shared validator', () => {
    expect(MEMBER_ID_MAX_LENGTH).toBe(255)
    const at = 'u'.repeat(255)
    const over = 'u'.repeat(256)
    expect(isValidMemberId(at)).toBe(true)
    expect(isValidMemberId(over)).toBe(false)
    expect(resolveCreateAssigneeIds({ assignees: [at], creatorId: 'u1' })).toEqual([at])
    expect(resolveCreateAssigneeIds({ assignees: undefined, creatorId: at })).toEqual([at])
    expect(() => resolveCreateAssigneeIds({ assignees: [over], creatorId: 'u1' })).toThrowError(
      expect.objectContaining({ status: 422, code: 'INVALID_ASSIGNEES' }),
    )
    expect(() => resolveCreateAssigneeIds({ assignees: undefined, creatorId: over })).toThrowError(
      expect.objectContaining({ status: 422, code: 'INVALID_ASSIGNEES' }),
    )
  })
})

describe('create assignee soft limit (M3R3-IN-2)', () => {
  const idsOf = (n: number) => Array.from({ length: n }, (_, i) => `u${i}`)

  it('accepts 50 distinct ids and 51 entries that are 50 distinct', () => {
    expect(resolveCreateAssigneeIds({ assignees: idsOf(50), creatorId: 'c' })).toHaveLength(50)
    expect(resolveCreateAssigneeIds({ assignees: [...idsOf(50), 'u0'], creatorId: 'c' })).toHaveLength(50)
  })

  it('rejects 51 distinct ids as 422 LIMIT', () => {
    expect(() => resolveCreateAssigneeIds({ assignees: idsOf(51), creatorId: 'c' })).toThrowError(
      expect.objectContaining({ status: 422, code: 'LIMIT' }),
    )
  })

  it('validates every id before counting', () => {
    expect(() => resolveCreateAssigneeIds({ assignees: [...idsOf(60), '..'], creatorId: 'c' })).toThrowError(
      expect.objectContaining({ status: 422, code: 'INVALID_ASSIGNEES' }),
    )
  })
})

describe('storable user text (M3R3-IN-3, M3R3-IN-4)', () => {
  it('rejects U+0000 and lone surrogates, accepts well-formed text including surrogate pairs', () => {
    for (const bad of ['a\u0000b', '\u0000', '\ud800', '\udfff', 'a\udc00b', 'x\ud83d', '\ude00y', '\ude00\ud83d']) {
      expect(isStorableText(bad), JSON.stringify(bad)).toBe(false)
    }
    for (const good of ['', 'abc', '任务', '\ud83d\ude00', 'a\ud83d\ude00b\ud83d\ude00', '\ufffd']) {
      expect(isStorableText(good), JSON.stringify(good)).toBe(true)
    }
  })
})

describe('printable lookup ids', () => {
  it('accepts printable ASCII and rejects U+0000, other controls, non-ASCII, empty and non-strings', () => {
    expect(isPrintableId('tsk_abc')).toBe(true)
    for (const bad of ['', 'a\u0000b', '\u0000', 'a b', 'tsk_\n', 'tsk_é', 42, null, undefined]) {
      expect(isPrintableId(bad), JSON.stringify(bad)).toBe(false)
    }
  })
})

describe('task event ids', () => {
  it('uses the tev_ prefix', () => {
    expect(newTaskEventId().startsWith('tev_')).toBe(true)
  })
})

describe('C3 ordinary create keys', () => {
  it('accepts the existing bounded key shape, including canonical UUIDs, and rejects null or malformed values', () => {
    for (const key of ['9d4c1b7e-2f3a-4c5d-8e6f-0a1b2c3d4e5f', 'abcdefgh', 'A_b-C_d-', 'k'.repeat(64)]) {
      expect(isCreateKey(key), key).toBe(true)
    }
    for (const key of [null, undefined, '', 'short', 'k'.repeat(65), 'has space', 'abc/defgh', 42, {}]) {
      expect(isCreateKey(key), JSON.stringify(key)).toBe(false)
    }
  })

  it('hashes a stable normalized intent and changes for every create field', () => {
    const base = {
      title: '备料复核',
      assignees: ['usr_b', 'usr_a'],
      completionMode: 'any' as const,
      dates: {
        dueDate: '2031-03-15',
        dueTime: '08:45:00',
        startDate: '2031-03-14',
        startTime: '09:00:00',
        timeZone: 'Asia/Shanghai',
      },
      dueAt: new Date('2031-03-15T00:45:00.000Z'),
      remindAt: new Date('2031-03-14T00:00:00.000Z'),
    }
    const fingerprint = fingerprintTaskCreate(base)
    expect(fingerprint).toMatch(/^[a-f0-9]{64}$/)
    expect(fingerprintTaskCreate({ ...base, assignees: ['usr_a', 'usr_b', 'usr_a'] })).toBe(fingerprint)
    expect(fingerprintTaskCreate({ ...base, remindAt: new Date('2031-03-14T08:00:00+08:00') })).toBe(fingerprint)
    expect(fingerprintTaskCreate({ ...base, title: 'Another' })).not.toBe(fingerprint)
    expect(fingerprintTaskCreate({ ...base, assignees: ['usr_a'] })).not.toBe(fingerprint)
    expect(fingerprintTaskCreate({ ...base, completionMode: 'all' as const })).not.toBe(fingerprint)
    expect(fingerprintTaskCreate({ ...base, dates: { ...base.dates, dueTime: '08:46:00' } })).not.toBe(fingerprint)
    expect(fingerprintTaskCreate({ ...base, dueAt: null })).not.toBe(fingerprint)
    expect(fingerprintTaskCreate({ ...base, remindAt: null })).not.toBe(fingerprint)
    expect(fingerprintTaskCreate({ ...base, remindAt: undefined })).not.toBe(fingerprint)
  })
})
