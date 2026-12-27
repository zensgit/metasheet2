import { describe, expect, it } from 'vitest'
import {
  filterMobileRecentItems,
  mobileRecentGroups,
  shouldGroupMobileRecent,
  type ShellRecentItem,
} from '../src/utils/shellRecentItems'

const now = Date.UTC(2026, 0, 10)
function items(kinds: string): ShellRecentItem[] {
  return Array.from(kinds, (kind, i) => ({
    kind: kind === 'b' ? 'base' : kind === 'p' ? 'page' : 'app',
    id: String(i), name: String(i), to: '/' + i,
    openedAt: new Date(now - i).toISOString(),
  }))
}

describe('mobile recent layout', () => {
  it.each([
    ['abapbb', false, false],
    ['abapbbp', false, true],
    ['ppbb', true, false],
    ['abapb', true, true],
    ['abapbb', true, true],
    ['bbbbbbp', false, false],
    ['abppaaa', false, false],
    ['bbppppp', false, true],
    ['bbppp', false, false],
  ] as const)('decides from %s with previous grouping %s', (kinds, previous, grouped) => {
    expect(shouldGroupMobileRecent(items(kinds), previous)).toBe(grouped)
  })

  it('takes six in time order or the newest and three of each kind, without repeating the newest', () => {
    const list = items('bpabbbaabppbbb')
    const ids = (grouped: boolean) => mobileRecentGroups(list, grouped).map(group => group.items.map(item => item.id))
    expect(ids(false)).toEqual([['0', '1', '2', '3', '4', '5']])
    expect(ids(true)).toEqual([['0'], ['3', '4', '5'], ['1', '2', '6']])
    expect(mobileRecentGroups([], false)).toEqual([])
  })

  it('includes exactly seven days, excludes one millisecond older, the current entry and its app alias', () => {
    const list = items('apbpa')
    const week = 7 * 86_400_000
    list[3].openedAt = new Date(now - week).toISOString()
    list[4].openedAt = new Date(now - week - 1).toISOString()
    expect(filterMobileRecentItems(list, now, { kind: 'page', id: '1' }, '/0').map(item => item.id)).toEqual(['2', '3'])
    expect(filterMobileRecentItems(list, now, { kind: 'base', id: '2' }, '/sheet').map(item => item.id)).toEqual(['0', '1', '3'])
  })
})
