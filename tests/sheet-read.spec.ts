import { describe, expect, it } from 'vitest'
import { sheetRange, sheetSummary } from '../src/sheet-read.ts'

const cells: Record<string, unknown> = { A1: 'Name', B1: 'Year' }
for (let row = 2; row <= 500; row++) Object.assign(cells, { [`A${String(row)}`]: `book ${String(row)}`, [`B${String(row)}`]: 2010 })
const html = JSON.stringify({ sheets: [{ name: 'Data', cells }] })

describe('reading a large sheet', () => {
  it('gives the structure in a fraction of the size', () => {
    const summary = sheetSummary(html)
    expect(summary).toMatchObject([{ name: 'Data', last_row: 500, last_column: 'B', first_rows: { 1: { A1: 'Name' } }, last_rows: { 500: { A500: 'book 500' } } }])
    expect(JSON.stringify(summary).length).toBeLessThan(html.length / 10)
  })

  it('reads one range and refuses a huge or unknown one', () => {
    expect(sheetRange(html, 'a10:a11').rows).toEqual({ 10: { A10: 'book 10' }, 11: { A11: 'book 11' } })
    expect(() => sheetRange(html, 'A1:Z500')).toThrow(/at most/u)
    expect(() => sheetRange(html, 'A1', 'Nope')).toThrow(/No sheet/u)
  })
})
