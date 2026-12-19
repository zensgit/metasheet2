import { describe, expect, it } from 'vitest'
import { cellInputError } from '../../src/multitable/cell-input'

const nul = 'Value contains a null character'

describe('cellInputError', () => {
  it('rejects a real null character and keeps a literal backslash-u0000', () => {
    expect(cellInputError('text', 'a\0b')).toBe(nul)
    expect(cellInputError('text', '\0')).toBe(nul)
    expect(cellInputError('text', 'a\\u0000b')).toBeNull()
    expect(cellInputError('text', ['ok', 'bad\0'])).toBe(nul)
    expect(cellInputError('text', [[['x\0']]])).toBe(nul)
    expect(cellInputError('text', { ['a\0']: 1 })).toBe(nul)
    expect(cellInputError('text', { outer: { ['b\0']: true } })).toBe(nul)
    expect(cellInputError('text', { note: 'line\\u0000' })).toBeNull()
    expect(cellInputError('link', '["a\\u0000"]')).toBe(nul)
    expect(cellInputError('person', '["a\\\\u0000"]')).toBeNull()
    expect(cellInputError('attachment', '[{"\\u0000":1}]')).toBe(nul)
    expect(cellInputError('multiSelect', '[["\\\\u0000"]]')).toBeNull()
    expect(cellInputError('text', '["a\\u0000"]')).toBeNull()
    expect(cellInputError('link', '{"a\\u0000":1}')).toBeNull()
    expect(cellInputError('link', '[oops')).toBeNull()
    const value = { items: ['a'] }
    expect(cellInputError('link', value)).toBeNull()
    expect(value).toEqual({ items: ['a'] })
  })

  it('allows clears, years 0002 and 0020, leap days, and localized dates', () => {
    expect(cellInputError('date', null)).toBeNull()
    expect(cellInputError('date', undefined)).toBeNull()
    expect(cellInputError('date', '')).toBeNull()
    expect(cellInputError('date', '   ')).toBeNull()
    expect(cellInputError('date', '\t\r\n')).toBeNull()
    expect(cellInputError('date', '\t0002-01-02\n')).toBeNull()
    expect(cellInputError('date', '  0020-02-29  ')).toBeNull()
    expect(cellInputError('date', '1900-02-28')).toBeNull()
    expect(cellInputError('date', '2000-02-29')).toBeNull()
    expect(cellInputError('date', '2024-2-9')).toBeNull()
    expect(cellInputError('date', '2024/2/9')).toBeNull()
    expect(cellInputError('date', '2024.2.9')).toBeNull()
    expect(cellInputError('date', '2024年2月9日')).toBeNull()
    expect(cellInputError('date', '２０２４／２／９')).toBeNull()
    expect(cellInputError('date', '2024-2-9 08:30')).toBeNull()
    expect(cellInputError('date', '2000-02-29T00:00:00+00')).toBeNull()
    expect(cellInputError('date', '0002-01-02T03:04:05+00:00')).toBeNull()
    expect(cellInputError('date', 0)).toBeNull()
    expect(cellInputError('date', 1704067200000)).toBeNull()
  })

  it('rejects year zero, impossible days, bad offsets, and controls', () => {
    expect(cellInputError('date', '0000-01-01')).toBe('Invalid date')
    expect(cellInputError('date', '1900-02-29')).toBe('Invalid date')
    expect(cellInputError('date', '1900-02-29T00:00:00Z')).toBe('Invalid date')
    expect(cellInputError('date', '2023-02-29')).toBe('Invalid date')
    expect(cellInputError('date', '2024-02-30')).toBe('Invalid date')
    expect(cellInputError('date', '2024-04-31')).toBe('Invalid date')
    expect(cellInputError('date', '2024/2/30')).toBe('Invalid date')
    expect(cellInputError('date', '2024-02-30T00:00:00+00')).toBe('Invalid date')
    expect(cellInputError('date', '2024-06-15T12:00:00+24:00')).toBe('Invalid date')
    expect(cellInputError('date', '2024-06-15T12:00:00+08:60')).toBe('Invalid date')
    expect(cellInputError('date', '2024-06-15T24:00:00Z')).toBe('Invalid date')
    expect(cellInputError('date', 'not-a-dateT00:00:00Z')).toBe('Invalid date')
    expect(cellInputError('date', '1704067200000')).toBe('Invalid date')
    expect(cellInputError('date', 1.5)).toBe('Invalid date')
    expect(cellInputError('date', true)).toBe('Invalid date')
    expect(cellInputError('date', '2000-02-29\u0001')).toBe('Invalid date')
    expect(cellInputError('date', '2000-02-29\u007F')).toBe('Invalid date')
    expect(cellInputError('date', '2024-02-29\0')).toBe(nul)
  })

  it('leaves dateTime unchanged except for a null character', () => {
    expect(cellInputError('dateTime', '1900-02-29')).toBeNull()
    expect(cellInputError('dateTime', '0002-01-02')).toBeNull()
    expect(cellInputError('dateTime', '2024-02-30T00:00:00+99:00')).toBeNull()
    expect(cellInputError('dateTime', 'bad\0')).toBe(nul)
    expect(cellInputError('text', '1900-02-29')).toBeNull()
  })
})

it.each(['2023-02-29 00:00:00 GMT', '2024-01/02 10:00:00 UTC', '2024-01-01Z', '2024-01-01T12:00:00+60', '2024-02-31T03:00:00.000Z'])(
  'does not let stored-value parsing repair malformed date input %s',
  (value) => expect(cellInputError('date', value)).toBe('Invalid date'),
)

it('rejects a nested encoded identifier list when decoding yields a NUL', () => {
  const list = JSON.stringify(JSON.stringify(['a\0b']))
  expect(cellInputError('link', list)).toBe(nul)
  expect(cellInputError('text', list)).toBeNull()
})
