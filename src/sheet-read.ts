/**
 * What `read_app` gives the model of a large spreadsheet: its structure instead of every cell, or the cells of one
 * range. A whole large workbook costs many tokens and is cut by the result limit anyway.
 */

/** A sheet app at most this long (characters of JSON) is read whole. */
export const SHEET_READ_WHOLE_MAX = 8_000
/** The most cells one range read returns. */
export const SHEET_RANGE_MAX = 1_500

interface Sheet { name: string; cells: Record<string, unknown>; charts?: unknown[]; styles?: unknown[]; merged?: unknown[] }

const REF = /^([A-Z]{1,2})([1-9][0-9]*)$/u
const column = (letters: string): number => [...letters].reduce((n, c) => n * 26 + c.charCodeAt(0) - 64, 0)
const at = (ref: string): { row: number; col: number } => {
  const m = REF.exec(ref)!
  return { row: Number(m[2]), col: column(m[1]!) }
}

const sheetsOf = (html: string): Sheet[] => (JSON.parse(html) as { sheets: Sheet[] }).sheets

/** Rows of cells, as `{ "1": { "A1": .., "B1": .. } }`, for the wanted row numbers. */
function rows(cells: Record<string, unknown>, wanted: (row: number, col: number) => boolean): Record<string, Record<string, unknown>> {
  const out: Record<string, Record<string, unknown>> = {}
  for (const [ref, value] of Object.entries(cells)) {
    const { row, col } = at(ref)
    if (wanted(row, col)) (out[String(row)] ??= {})[ref] = value
  }
  return out
}

/** Each sheet's name, used size, first rows, last rows, formula count and charts. */
export function sheetSummary(html: string): unknown[] {
  return sheetsOf(html).map((sheet) => {
    const refs = Object.keys(sheet.cells).map(at)
    const lastRow = refs.reduce((n, r) => Math.max(n, r.row), 0)
    const lastCol = Object.keys(sheet.cells).reduce((max, ref) => at(ref).col > at(max).col ? ref : max, 'A1')
    return {
      name: sheet.name,
      last_row: lastRow,
      last_column: REF.exec(lastCol)![1],
      formulas: Object.values(sheet.cells).filter(v => typeof v === 'string' && v.startsWith('=')).length,
      first_rows: rows(sheet.cells, row => row <= 6),
      last_rows: rows(sheet.cells, row => row > 6 && row > lastRow - 3),
      charts: sheet.charts ?? [],
      ...(sheet.styles?.length ? { styles: sheet.styles.slice(0, 40) } : {}),
      ...(sheet.merged?.length ? { merged: sheet.merged.slice(0, 40) } : {}),
    }
  })
}

/**
 * The cells of one range of one sheet (default the first).
 * @throws Error with a message for the model when the sheet or range is wrong or too large.
 */
export function sheetRange(html: string, range: string, name?: string): { sheet: string; range: string; rows: unknown } {
  const sheets = sheetsOf(html)
  const sheet = name === undefined ? sheets[0] : sheets.find(s => s.name === name)
  if (sheet === undefined) throw new Error(`No sheet "${String(name)}" in this app (sheets: ${sheets.map(s => s.name).join(', ')})`)
  const [from, to = from] = range.toUpperCase().split(':')
  if (from === undefined || !REF.test(from) || !REF.test(to!)) throw new Error('range must be a cell or range such as A1:G50')
  const a = at(from)
  const b = at(to!)
  const size = (Math.abs(b.row - a.row) + 1) * (Math.abs(b.col - a.col) + 1)
  if (size > SHEET_RANGE_MAX) throw new Error(`range is ${String(size)} cells; read at most ${String(SHEET_RANGE_MAX)} at a time`)
  return {
    sheet: sheet.name,
    range,
    rows: rows(sheet.cells, (row, col) => row >= Math.min(a.row, b.row) && row <= Math.max(a.row, b.row) && col >= Math.min(a.col, b.col) && col <= Math.max(a.col, b.col)),
  }
}
