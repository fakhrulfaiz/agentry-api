import { describe, expect, it } from 'vitest'
import { bulkEdit } from '../src/sheet-bulk.ts'

const book = { sheets: [{ name: 'A', cells: { A1: 'Item', B1: 'Qty', A2: 'tea', B2: 2, C2: '=B2*$B$1&"B2"', A3: 'cake', B3: 9, C3: '=B3*$B$1&"B2"', A4: 'none' } }] }
const cells = (bulk: object) => bulkEdit(book, undefined, bulk).sheets[0]!.cells

describe('bulk sheet edits', () => {
  it('fills a formula that moves with each cell, keeping fixed parts and quoted text', () => {
    expect(cells({ fill: [{ range: 'D2:D3', formula: '=LOG10(B2)+$B$1&"B2"' }] })).toMatchObject({ D2: '=LOG10(B2)+$B$1&"B2"', D3: '=LOG10(B3)+$B$1&"B2"' })
  })

  it('sorts rows, moves each formula with its row and keeps empty values last', () => {
    expect(cells({ sort: { range: 'A2:C4', by: 'B', descending: true } })).toMatchObject({ A2: 'cake', C2: '=B2*$B$1&"B2"', A3: 'tea', C3: '=B3*$B$1&"B2"', A4: 'none' })
    expect(() => cells({ sort: { range: 'A2:C4', by: 'C' } })).toThrow(/holds formulas/u)
    expect(() => cells({ sort: { range: 'A2:C4', by: 'Z' } })).toThrow(/inside the range/u)
  })

  it('formats, and checks the result like any workbook', () => {
    expect(bulkEdit(book, 'A', { format: { bold: ['A1:C1'], col_widths: { A: 200 }, frozen_rows: 1 } }).sheets[0]).toMatchObject({ bold: ['A1:C1'], colWidths: { A: 200 }, frozenRows: 1 })
    expect(() => cells({ format: { col_widths: { A: -1 } } })).toThrow(/colWidths/u)
  })
})

it('formats cells with a fill colour and merges, and refuses a colour that is not hex', () => {
  const workbook = { sheets: [{ name: 'S', cells: { A1: 'x' } }] }
  const next = bulkEdit(workbook, undefined, { format: { style: [{ range: 'A1:B2', bg: '#ffff00' }], merge: ['A4:C4'] } })
  expect(next.sheets[0]).toMatchObject({ styles: [{ range: 'A1:B2', bg: '#ffff00' }], merged: ['A4:C4'] })
  expect(() => bulkEdit(workbook, undefined, { format: { style: [{ range: 'A1', bg: 'yellow' }] } })).toThrow(/hex/)
})
