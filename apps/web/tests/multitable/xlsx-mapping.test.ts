import { describe, expect, it } from 'vitest'
import * as XLSX from 'xlsx'

import {
  XLSX_MAX_BYTES,
  XLSX_MAX_ROWS,
  buildXlsxBuffer,
  mapXlsxColumnsToFields,
  parseXlsxBuffer,
  safeXlsxSheetName,
} from '../../src/multitable/import/xlsx-mapping'

const xlsxModule = XLSX as unknown as Parameters<typeof parseXlsxBuffer>[0]

function makeBuffer(rows: unknown[][], sheetName = 'Sheet1'): Uint8Array {
  const ws = XLSX.utils.aoa_to_sheet(rows)
  const wb = XLSX.utils.book_new()
  XLSX.utils.book_append_sheet(wb, ws, sheetName)
  return new Uint8Array(XLSX.write(wb, { type: 'array', bookType: 'xlsx' }) as ArrayBuffer)
}

describe('xlsx-mapping helpers', () => {
  describe('parseXlsxBuffer', () => {
    it('parses headers and rows from the first sheet', () => {
      const buffer = makeBuffer([
        ['Name', 'Age', 'Email'],
        ['Alice', 30, 'alice@example.com'],
        ['Bob', 25, 'bob@example.com'],
      ])
      const result = parseXlsxBuffer(xlsxModule, buffer)
      expect(result.headers).toEqual(['Name', 'Age', 'Email'])
      expect(result.rows).toEqual([
        ['Alice', '30', 'alice@example.com'],
        ['Bob', '25', 'bob@example.com'],
      ])
      expect(result.sheetName).toBe('Sheet1')
      expect(result.truncated).toBe(false)
    })

    it('reads a number in full where Excel shows it shortened, and as shown otherwise', () => {
      const cells: Array<[number, string | undefined, string]> = [
        [6901234567892, undefined, '6901234567892'],
        [1.23456, '0.00', '1.23456'],
        [0.1 + 0.2, '0.0', '0.3'],
        [0.0000001, undefined, '0.0000001'],
        [1e15, '0.00E+00', '1000000000000000'],
        [0, '_("$"* #,##0.00_);_("$"* (#,##0.00);_("$"* "-"??_)', '0'],
        [30, '0" pcs"', '30'],
        [123, '000000', '000123'],
        [1.5, '0.00', '1.50'],
        [1234.5, '#,##0.00', '1,234.50'],
        [0.125, '0.0%', '12.5%'],
      ]
      const ws = XLSX.utils.aoa_to_sheet([cells.map((_, i) => `c${i}`), cells.map(([value]) => value)])
      cells.forEach(([, format], i) => { if (format) ws[XLSX.utils.encode_cell({ r: 1, c: i })].z = format })
      const wb = XLSX.utils.book_new()
      XLSX.utils.book_append_sheet(wb, ws, 'Sheet1')
      const buffer = new Uint8Array(XLSX.write(wb, { type: 'array', bookType: 'xlsx' }) as ArrayBuffer)
      expect(parseXlsxBuffer(xlsxModule, buffer).rows).toEqual([cells.map(([, , text]) => text)])
    })

    it('honours an explicit sheet name when provided', () => {
      const ws1 = XLSX.utils.aoa_to_sheet([['x'], ['1']])
      const ws2 = XLSX.utils.aoa_to_sheet([['Title', 'Score'], ['Foo', 7]])
      const wb = XLSX.utils.book_new()
      XLSX.utils.book_append_sheet(wb, ws1, 'Ignore')
      XLSX.utils.book_append_sheet(wb, ws2, 'Records')
      const buffer = new Uint8Array(XLSX.write(wb, { type: 'array', bookType: 'xlsx' }) as ArrayBuffer)
      const result = parseXlsxBuffer(xlsxModule, buffer, { sheetName: 'Records' })
      expect(result.sheetName).toBe('Records')
      expect(result.headers).toEqual(['Title', 'Score'])
      expect(result.rows).toEqual([['Foo', '7']])
    })

    it('drops trailing empty header columns', () => {
      const buffer = makeBuffer([
        ['Name', '', ''],
        ['Alice', '', ''],
      ])
      const result = parseXlsxBuffer(xlsxModule, buffer)
      expect(result.headers).toEqual(['Name'])
      expect(result.rows).toEqual([['Alice']])
    })

    it('skips fully blank rows but keeps partially blank ones', () => {
      const buffer = makeBuffer([
        ['Name', 'City'],
        ['Alice', 'NYC'],
        ['', ''],
        ['Bob', ''],
      ])
      const result = parseXlsxBuffer(xlsxModule, buffer)
      expect(result.rows).toEqual([
        ['Alice', 'NYC'],
        ['Bob', ''],
      ])
    })

    it('caps row count at XLSX_MAX_ROWS and reports truncation', () => {
      const rows: unknown[][] = [['Name']]
      for (let i = 0; i < XLSX_MAX_ROWS + 5; i += 1) rows.push([`row-${i}`])
      const buffer = makeBuffer(rows)
      const result = parseXlsxBuffer(xlsxModule, buffer)
      expect(result.rows.length).toBe(XLSX_MAX_ROWS)
      expect(result.truncated).toBe(true)
    })

    it('falls back to the first sheet when the requested sheet name is unknown', () => {
      const buffer = makeBuffer([['x'], ['1']], 'OnlySheet')
      const result = parseXlsxBuffer(xlsxModule, buffer, { sheetName: 'DoesNotExist' })
      expect(result.sheetName).toBe('OnlySheet')
      expect(result.headers).toEqual(['x'])
      expect(result.rows).toEqual([['1']])
    })

    it('exposes finite row + byte caps', () => {
      expect(XLSX_MAX_BYTES).toBeGreaterThan(0)
      expect(XLSX_MAX_ROWS).toBeGreaterThan(0)
      expect(Number.isFinite(XLSX_MAX_BYTES)).toBe(true)
      expect(Number.isFinite(XLSX_MAX_ROWS)).toBe(true)
    })
  })

  describe('buildXlsxBuffer', () => {
    it('round-trips headers and rows', () => {
      const buffer = buildXlsxBuffer(xlsxModule, {
        headers: ['Name', 'Age'],
        rows: [
          ['Alice', 30],
          ['Bob', 25],
        ],
      })
      const parsed = parseXlsxBuffer(xlsxModule, buffer)
      expect(parsed.headers).toEqual(['Name', 'Age'])
      expect(parsed.rows).toEqual([
        ['Alice', '30'],
        ['Bob', '25'],
      ])
    })

    it('coerces nullish cells to empty strings', () => {
      const buffer = buildXlsxBuffer(xlsxModule, {
        headers: ['A', 'B'],
        rows: [
          ['x', null],
          [undefined, 'y'],
        ],
      })
      const parsed = parseXlsxBuffer(xlsxModule, buffer)
      expect(parsed.rows[0][1]).toBe('')
      expect(parsed.rows[1][0]).toBe('')
    })

    it('truncates long sheet names to 31 chars', () => {
      const longName = 'a'.repeat(50)
      const buffer = buildXlsxBuffer(xlsxModule, {
        sheetName: longName,
        headers: ['x'],
        rows: [['1']],
      })
      const parsed = parseXlsxBuffer(xlsxModule, buffer)
      expect(parsed.sheetName.length).toBeLessThanOrEqual(31)
    })

    // G-10 follow-up hardening: exports now name the tab after the sheet's user-authored DISPLAY
    // name, and SheetJS's check_ws_name (real module, no mocks here) THROWS on the reserved name
    // 'History' (case-insensitive), on leading/trailing apostrophes, and on []:*?/\ chars. These
    // goldens drive the REAL write path end-to-end: build must not throw and the tab must be valid.
    it.each([
      ['History', 'History_'],
      ['history', 'history_'],
      ['HISTORY', 'HISTORY_'],
      ["'Plan", 'Plan'],
      ["Plan'", 'Plan'],
      ["'History'", 'History_'], // edge-apostrophe strip must happen BEFORE the reserved check
      ['Q1/Q2: [draft]?*', 'Q1 Q2   draft'],
      ["''", 'Sheet1'], // nothing left after stripping ⇒ default
    ])('writes a real workbook for hostile sheet name %j (tab %j)', (hostile, expectedTab) => {
      const buffer = buildXlsxBuffer(xlsxModule, {
        sheetName: hostile,
        headers: ['x'],
        rows: [['1']],
      })
      const parsed = parseXlsxBuffer(xlsxModule, buffer)
      expect(parsed.sheetName).toBe(expectedTab)
      expect(parsed.rows).toEqual([['1']])
    })

    it('keeps interior apostrophes and ordinary names untouched', () => {
      const buffer = buildXlsxBuffer(xlsxModule, {
        sheetName: "Bob's Orders",
        headers: ['x'],
        rows: [['1']],
      })
      expect(parseXlsxBuffer(xlsxModule, buffer).sheetName).toBe("Bob's Orders")
    })
  })

  describe('safeXlsxSheetName', () => {
    it('applies rules in order: chars → trim → cap → edge apostrophes → reserved → default', () => {
      expect(safeXlsxSheetName('Orders')).toBe('Orders')
      expect(safeXlsxSheetName(undefined)).toBe('Sheet1')
      expect(safeXlsxSheetName('   ')).toBe('Sheet1')
      expect(safeXlsxSheetName('History')).toBe('History_')
      expect(safeXlsxSheetName('hIsToRy')).toBe('hIsToRy_')
      expect(safeXlsxSheetName("'Plan'")).toBe('Plan')
      expect(safeXlsxSheetName("' History '")).toBe('History_')
      expect(safeXlsxSheetName('a/b\\c[d]e:f*g?h')).toBe('a b c d e f g h')
      // The cap applies before the apostrophe strip, so a cut exposing an edge apostrophe is
      // still stripped; the result stays within 31 chars.
      const cut = safeXlsxSheetName(`${'a'.repeat(30)}'x`)
      expect(cut).toBe('a'.repeat(30))
      expect(cut.length).toBeLessThanOrEqual(31)
    })
  })

  describe('mapXlsxColumnsToFields', () => {
    const fields = [
      { id: 'fld_a', name: 'Name', type: 'string' as const, property: {} },
      { id: 'fld_b', name: 'Age', type: 'number' as const, property: {} },
      { id: 'fld_c', name: 'Total', type: 'formula' as const, property: {} },
      { id: 'fld_d', name: 'AutoNumber', type: 'string' as const, property: { readOnly: true } },
    ]

    it('matches headers case-insensitively and skips formula/readOnly fields', () => {
      const result = mapXlsxColumnsToFields(['name', 'AGE', 'Total', 'AutoNumber'], fields)
      expect(result.mapping).toEqual({ 0: 'fld_a', 1: 'fld_b' })
      expect(result.unmappedHeaders).toEqual(['Total', 'AutoNumber'])
      expect(result.unmappedFields).toEqual([])
    })

    it('reports leftover importable fields', () => {
      const result = mapXlsxColumnsToFields(['Name'], fields)
      expect(result.mapping).toEqual({ 0: 'fld_a' })
      expect(result.unmappedFields).toEqual(['fld_b'])
    })

    it('does not double-map duplicate headers to the same field', () => {
      const result = mapXlsxColumnsToFields(['Name', 'name', 'Age'], fields)
      expect(result.mapping).toEqual({ 0: 'fld_a', 2: 'fld_b' })
      expect(result.unmappedHeaders).toContain('name')
    })

    it('skips empty headers', () => {
      const result = mapXlsxColumnsToFields(['', 'Name', '   '], fields)
      expect(result.mapping).toEqual({ 1: 'fld_a' })
      expect(result.unmappedHeaders.length).toBe(2)
    })
  })
})
