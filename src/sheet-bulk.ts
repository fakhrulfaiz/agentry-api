/**
 * Bulk actions of `edit_cells`, so a large sheet is changed without spelling out every cell: fill a range with one
 * value or formula, sort rows, and format (cell styles, merged cells, conditional formatting, dropdowns, filter, notes, links, sizes, hiding, freezing).
 */

import { parseWorkbook, SheetError, type CellValue, type Sheet, type Workbook } from './sheet-workbook.ts'

/** The most cells one `fill` entry writes. */
export const SHEET_FILL_MAX = 5_000

export interface Bulk { fill?: unknown; sort?: unknown; format?: unknown }

const REF = /^([A-Z]{1,2})([1-9][0-9]{0,3})$/u
const column = (letters: string): number => [...letters].reduce((n, c) => n * 26 + c.charCodeAt(0) - 64, 0)
const letters = (n: number): string => n > 26 ? letters(Math.floor((n - 1) / 26)) + letters((n - 1) % 26 + 1) : String.fromCharCode(64 + n)

interface Box { r1: number; r2: number; c1: number; c2: number }

function box(where: string, range: unknown): Box {
  const [from, to = from] = typeof range === 'string' ? range.toUpperCase().split(':') : []
  const a = REF.exec(from ?? '')
  const b = REF.exec(to ?? '')
  if (a === null || b === null) throw new SheetError(`${where}: range must be a cell or range such as A2:G551`)
  const rows = [Number(a[2]), Number(b[2])]
  const cols = [column(a[1]!), column(b[1]!)]
  return { r1: Math.min(...rows), r2: Math.max(...rows), c1: Math.min(...cols), c2: Math.max(...cols) }
}

/** Every cell reference of a formula, outside text in quotes, rewritten by `move`. */
function shift(formula: string, move: (colFixed: boolean, col: number, rowFixed: boolean, row: number) => { col: number; row: number }): string {
  return formula.split(/("(?:[^"]|"")*")/u).map((part, i) => i % 2 === 1 ? part : part.replace(/(?<![A-Za-z0-9_])(\$?)([A-Z]{1,2})(\$?)([1-9][0-9]{0,3})(?![A-Za-z0-9_(!])/gu, (_, cf: string, col: string, rf: string, row: string) => {
    const to = move(cf === '$', column(col), rf === '$', Number(row))
    return `${cf}${letters(Math.max(1, to.col))}${rf}${String(Math.max(1, to.row))}`
  })).join('')
}

const isFormula = (value: unknown): value is string => typeof value === 'string' && value.startsWith('=')

/** One value or formula over a range; a formula is written as for the top-left cell and moves with each cell. */
function fill(cells: Record<string, CellValue>, spec: unknown): void {
  for (const entry of Array.isArray(spec) ? spec : [spec]) {
    const { range, value, formula } = (entry ?? {}) as { range?: unknown; value?: unknown; formula?: unknown }
    const b = box('fill', range)
    if ((b.r2 - b.r1 + 1) * (b.c2 - b.c1 + 1) > SHEET_FILL_MAX) throw new SheetError(`fill: at most ${String(SHEET_FILL_MAX)} cells per range`)
    const given = formula ?? value
    if (typeof given !== 'string' && typeof given !== 'number' && typeof given !== 'boolean') throw new SheetError('fill: give a formula (for the top-left cell) or a value')
    for (let row = b.r1; row <= b.r2; row++) {
      for (let col = b.c1; col <= b.c2; col++) {
        cells[`${letters(col)}${String(row)}`] = isFormula(given)
          ? shift(given, (cf, c, rf, r) => ({ col: cf ? c : c + col - b.c1, row: rf ? r : r + row - b.r1 }))
          : given
      }
    }
  }
}

/** Numbers, then text, then true/false; empty cells stay last in either direction. */
function compare(a: CellValue | undefined, b: CellValue | undefined, descending: boolean): number {
  if (a === undefined || b === undefined) return a === b ? 0 : a === undefined ? 1 : -1
  const rank = (v: CellValue): number => typeof v === 'number' ? 0 : typeof v === 'string' ? 1 : 2
  const order = rank(a) - rank(b) || (typeof a === 'string' ? a.localeCompare(String(b)) : Number(a) - Number(b))
  return descending ? -order : order
}

/** Reorder the rows of a range by one column; a formula keeps pointing at its own row. */
function sort(cells: Record<string, CellValue>, spec: unknown): void {
  const { range, by, descending } = (spec ?? {}) as { range?: unknown; by?: unknown; descending?: unknown }
  const b = box('sort', range)
  const key = typeof by === 'string' && /^[A-Za-z]{1,2}$/u.test(by) ? column(by.toUpperCase()) : 0
  if (key < b.c1 || key > b.c2) throw new SheetError('sort: by must be a column letter inside the range (leave the header row out of the range)')
  const rows = Array.from({ length: b.r2 - b.r1 + 1 }, (_, i) => {
    const row = b.r1 + i
    return { row, values: Array.from({ length: b.c2 - b.c1 + 1 }, (_, j) => cells[`${letters(b.c1 + j)}${String(row)}`]) }
  })
  if (rows.some(r => isFormula(r.values[key - b.c1]))) throw new SheetError('sort: that column holds formulas, whose results you cannot see; sort by a column of values')
  rows.sort((x, y) => compare(x.values[key - b.c1], y.values[key - b.c1], descending === true))
  rows.forEach((from, i) => {
    const row = b.r1 + i
    from.values.forEach((value, j) => {
      const ref = `${letters(b.c1 + j)}${String(row)}`
      if (value === undefined) delete cells[ref]
      else cells[ref] = isFormula(value) ? shift(value, (_cf, col, rf, r) => ({ col, row: !rf && r === from.row ? row : r })) : value
    })
  })
}

/** How each `format` key changes the sheet: lists are added to (`null` clears), maps are merged (`null` removes a key). */
function format(sheet: Sheet, spec: unknown): Sheet {
  const given = (spec ?? {}) as Record<string, unknown>
  const out: Record<string, unknown> = { ...sheet }
  const list = (field: string, value: unknown) => {
    if (value === null) { delete out[field]; return }
    out[field] = [...(out[field] as unknown[] | undefined) ?? [], ...Array.isArray(value) ? value as unknown[] : [value]]
  }
  const map = (field: string, value: unknown) => {
    if (value === null) { delete out[field]; return }
    if (typeof value !== 'object' || Array.isArray(value)) throw new SheetError(`format: ${field} must be an object`)
    const next: Record<string, unknown> = { ...out[field] as Record<string, unknown> | undefined }
    for (const [key, entry] of Object.entries(value)) {
      if (entry === null) delete next[key]
      else next[key] = entry
    }
    if (Object.keys(next).length === 0) delete out[field]
    else out[field] = next
  }
  const set = (field: string, value: unknown) => {
    if (value === null) delete out[field]
    else out[field] = value
  }
  const keys: Record<string, (value: unknown) => void> = {
    style: v => list('styles', v),
    bold: v => list('bold', v),
    merge: v => list('merged', v),
    conditional: v => list('conditional', v),
    validation: v => list('validation', v),
    col_widths: v => map('colWidths', v),
    row_heights: v => map('rowHeights', v),
    notes: v => map('notes', v),
    links: v => map('links', v),
    filter: v => set('filter', typeof v === 'string' ? { range: v } : v),
    hide_rows: v => set('hiddenRows', v),
    hide_cols: v => set('hiddenCols', v),
    frozen_rows: v => set('frozenRows', v),
    frozen_cols: v => set('frozenCols', v),
  }
  const wanted = Object.entries(given).filter(([, value]) => value !== undefined)
  if (wanted.length === 0) throw new SheetError(`format: give one of ${Object.keys(keys).join(', ')}`)
  for (const [key, value] of wanted) {
    const apply = keys[key]
    if (apply === undefined) throw new SheetError(`format: unknown key "${key}" (allowed: ${Object.keys(keys).join(', ')})`)
    apply(value)
  }
  // Checked with the whole workbook afterwards.
  return out as unknown as Sheet
}

/**
 * @param workbook - a valid workbook.
 * @param name - the sheet (the first when omitted).
 * @returns the new workbook, checked like any other.
 * @throws SheetError - with a message for the model.
 */
export function bulkEdit(workbook: Workbook, name: unknown, bulk: Bulk): Workbook {
  const wanted = typeof name === 'string' && name !== '' ? name : workbook.sheets[0]!.name
  const target = workbook.sheets.find(s => s.name === wanted)
  if (target === undefined) throw new SheetError(`No sheet "${wanted}" in this app (sheets: ${workbook.sheets.map(s => s.name).join(', ')})`)
  let sheet: Sheet = { ...target, cells: { ...target.cells } }
  if (bulk.fill !== undefined) fill(sheet.cells, bulk.fill)
  if (bulk.sort !== undefined) sort(sheet.cells, bulk.sort)
  if (bulk.format !== undefined) sheet = format(sheet, bulk.format)
  return parseWorkbook(JSON.stringify({ sheets: workbook.sheets.map(s => s === target ? sheet : s) }))
}
