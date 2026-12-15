/**
 * The JSON workbook an app of kind `sheet` holds in its `html`, and the cell edits `edit_cells` makes to it.
 * `{"sheets":[{"name":"Sheet1","cells":{"A1":"Item","B2":3.5,"B3":"=SUM(B2:B2)"},"colWidths":{"A":160},"frozenRows":1,"bold":["A1:B1"]}]}`
 */

export const SHEET_MAX_SHEETS = 5
export const SHEET_MAX_ROWS = 2000
export const SHEET_MAX_COLS = 52
export const SHEET_NAME_MAX = 31
export const SHEET_TEXT_MAX = 32767
export const SHEET_WIDTH_MAX = 2000

export type CellValue = string | number | boolean
export const SHEET_MAX_CHARTS = 6
export const CHART_TITLE_MAX = 80
export const CHART_TYPES = ['bar', 'line', 'area', 'pie'] as const

export interface Chart { type: (typeof CHART_TYPES)[number]; title: string; range: string }
export interface Sheet { name: string; cells: Record<string, CellValue>; colWidths?: Record<string, number>; frozenRows?: number; bold?: string[]; charts?: Chart[] }
export interface Workbook { sheets: Sheet[] }

/** Thrown for a workbook or cell edit that is not valid; the message is what the model (or the caller) reads. */
export class SheetError extends Error {}

const CELL = /^([A-Z]{1,2})([1-9][0-9]{0,3})$/u
const COLUMN = /^[A-Z]{1,2}$/u
const BAD_NAME = /[[\]:*?/\\]/u

/** Column letters to a 1-based number (A = 1, AZ = 52). */
function columnNumber(letters: string): number {
  let n = 0
  for (const ch of letters) n = n * 26 + ch.charCodeAt(0) - 64
  return n
}

/** Parse an A1 reference; `undefined` when it is not one or lies outside the limits. */
function parseRef(ref: string): { col: number; row: number } | undefined {
  const match = CELL.exec(ref)
  if (match === null) return undefined
  const col = columnNumber(match[1]!)
  const row = Number(match[2])
  return col > SHEET_MAX_COLS || row > SHEET_MAX_ROWS ? undefined : { col, row }
}

const refRule = `an A1 cell such as B3 (columns A-AZ, rows 1-${String(SHEET_MAX_ROWS)})`

function isValue(value: unknown): value is CellValue {
  return typeof value === 'string' || typeof value === 'boolean' || (typeof value === 'number' && Number.isFinite(value))
}

function checkValue(where: string, value: unknown): void {
  if (!isValue(value)) throw new SheetError(`${where}: the value must be a text, a finite number or true/false${where.startsWith('Cell') ? ' (leave empty cells out)' : ''}`)
  if (typeof value === 'string' && value.length > SHEET_TEXT_MAX) throw new SheetError(`${where}: the text is too long (at most ${String(SHEET_TEXT_MAX)} characters)`)
}

function plain(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function checkSheet(sheet: unknown, at: number): Sheet {
  const label = `sheets[${String(at)}]`
  if (!plain(sheet)) throw new SheetError(`${label} must be an object with a name and cells`)
  for (const key of Object.keys(sheet)) {
    if (!['name', 'cells', 'colWidths', 'frozenRows', 'bold', 'charts'].includes(key)) throw new SheetError(`${label}: unknown field "${key}" (allowed: name, cells, colWidths, frozenRows, bold, charts)`)
  }
  const { name, cells, colWidths, frozenRows, bold, charts } = sheet
  if (typeof name !== 'string' || name.trim() === '' || name.length > SHEET_NAME_MAX || BAD_NAME.test(name)) {
    throw new SheetError(`${label}: name must be 1-${String(SHEET_NAME_MAX)} characters without any of [ ] : * ? / \\`)
  }
  if (!plain(cells)) throw new SheetError(`${label}: cells must be an object of cell reference to value, such as {"A1":"Item","B2":3.5}`)
  for (const [ref, value] of Object.entries(cells)) {
    if (parseRef(ref) === undefined) throw new SheetError(`${label}: "${ref}" is not ${refRule}`)
    checkValue(`Cell ${ref}`, value)
  }
  const out: Sheet = { name, cells: cells as Record<string, CellValue> }
  if (colWidths !== undefined) {
    if (!plain(colWidths)) throw new SheetError(`${label}: colWidths must be an object of column letter to width in pixels, such as {"A":160}`)
    for (const [col, width] of Object.entries(colWidths)) {
      if (!COLUMN.test(col) || columnNumber(col) > SHEET_MAX_COLS) throw new SheetError(`${label}: colWidths column "${col}" must be a letter A-AZ`)
      if (typeof width !== 'number' || !Number.isFinite(width) || width <= 0 || width > SHEET_WIDTH_MAX) throw new SheetError(`${label}: colWidths ${col} must be a number above 0 and at most ${String(SHEET_WIDTH_MAX)}`)
    }
    out.colWidths = colWidths as Record<string, number>
  }
  if (frozenRows !== undefined) {
    if (typeof frozenRows !== 'number' || !Number.isInteger(frozenRows) || frozenRows < 0 || frozenRows > SHEET_MAX_ROWS) throw new SheetError(`${label}: frozenRows must be a whole number from 0 to ${String(SHEET_MAX_ROWS)}`)
    out.frozenRows = frozenRows
  }
  if (bold !== undefined) {
    if (!Array.isArray(bold)) throw new SheetError(`${label}: bold must be a list of ranges such as ["A1:B1"]`)
    for (const range of bold) {
      const ends = typeof range === 'string' ? range.split(':') : []
      if (ends.length > 2 || ends.some(end => parseRef(end) === undefined)) throw new SheetError(`${label}: bold range ${JSON.stringify(range)} must be a cell or a range such as A1:B1`)
    }
    out.bold = bold as string[]
  }
  if (charts !== undefined) out.charts = checkCharts(label, charts)
  return out
}

/** A chart list: at most 6; each has a type, a title and a range of at least 2 rows and 2 columns (first row = series names, first column = labels). */
function checkCharts(label: string, charts: unknown): Chart[] {
  if (!Array.isArray(charts)) throw new SheetError(`${label}: charts must be a list such as [{"type":"bar","title":"Spending","range":"A1:C6"}]`)
  if (charts.length > SHEET_MAX_CHARTS) throw new SheetError(`${label}: a sheet has at most ${String(SHEET_MAX_CHARTS)} charts`)
  return charts.map((chart: unknown, at) => {
    const where = `${label}: charts[${String(at)}]`
    if (!plain(chart)) throw new SheetError(`${where} must be an object with type, title and range`)
    for (const key of Object.keys(chart)) if (!['type', 'title', 'range'].includes(key)) throw new SheetError(`${where}: unknown field "${key}" (allowed: type, title, range)`)
    const { type, title, range } = chart
    if (typeof type !== 'string' || !(CHART_TYPES as readonly string[]).includes(type)) throw new SheetError(`${where}: type must be one of ${CHART_TYPES.join(', ')}`)
    if (typeof title !== 'string' || title.trim() === '' || title.length > CHART_TITLE_MAX) throw new SheetError(`${where}: title must be 1-${String(CHART_TITLE_MAX)} characters`)
    const ends = typeof range === 'string' ? range.split(':') : []
    const a = ends.length === 2 ? parseRef(ends[0]!) : undefined
    const b = ends.length === 2 ? parseRef(ends[1]!) : undefined
    if (a === undefined || b === undefined) throw new SheetError(`${where}: range must be a range such as A1:C6 (${refRule})`)
    if (b.row <= a.row || b.col <= a.col) throw new SheetError(`${where}: range ${String(range)} must run from its top-left cell to its bottom-right one and cover at least 2 rows and 2 columns (first row series names, first column labels)`)
    return { type, title, range } as Chart
  })
}

/**
 * Check a workbook's JSON text.
 * @param text - the app's `html`.
 * @returns the workbook.
 * @throws SheetError - with the first problem found, worded for the model.
 */
export function parseWorkbook(text: string): Workbook {
  let value: unknown
  try {
    value = JSON.parse(text)
  } catch {
    throw new SheetError('html for a sheet must be a JSON workbook: {"sheets":[{"name":"Sheet1","cells":{"A1":"Item","B1":3.5,"B2":"=SUM(B1:B1)"}}]}')
  }
  if (!plain(value) || !Array.isArray(value['sheets'])) throw new SheetError('The workbook must be an object with a "sheets" list: {"sheets":[{"name":"Sheet1","cells":{}}]}')
  for (const key of Object.keys(value)) if (key !== 'sheets') throw new SheetError(`The workbook has an unknown field "${key}" (only "sheets")`)
  const sheets = value['sheets'] as unknown[]
  if (sheets.length === 0 || sheets.length > SHEET_MAX_SHEETS) throw new SheetError(`A workbook has 1 to ${String(SHEET_MAX_SHEETS)} sheets`)
  const checked = sheets.map((sheet, at) => checkSheet(sheet, at))
  const names = new Set<string>()
  for (const { name } of checked) {
    if (names.has(name.toLowerCase())) throw new SheetError(`Two sheets are named "${name}"; names must differ`)
    names.add(name.toLowerCase())
  }
  return { sheets: checked }
}

/**
 * Set or clear cells of one sheet and/or replace its charts.
 * @param workbook - a valid workbook.
 * @param sheet - the sheet's name (the first when omitted).
 * @param cells - cell reference to the new value; `null` clears the cell. Optional when `charts` is given.
 * @param charts - the sheet's whole new chart list (`[]` clears). Optional when `cells` is given.
 * @returns the new workbook (the argument is left as it was).
 */
export function editCells(workbook: Workbook, sheet: unknown, cells: unknown, charts?: unknown): Workbook {
  if (sheet !== undefined && sheet !== null && typeof sheet !== 'string') throw new SheetError('sheet must be the name of a sheet')
  const hasCharts = charts !== undefined && charts !== null
  const hasCells = cells !== undefined && cells !== null
  if (!hasCells && !hasCharts) throw new SheetError('cells or charts is required: cells is an object of cell reference to value, such as {"B2":3.5,"C2":"=B2*2"} (null clears a cell); charts is the sheet\'s whole chart list')
  if (hasCells && (!plain(cells) || (Object.keys(cells).length === 0 && !hasCharts))) throw new SheetError('cells must be an object of cell reference to value, such as {"B2":3.5,"C2":"=B2*2"}; null clears a cell')
  const wanted = sheet === undefined || sheet === null || sheet === '' ? workbook.sheets[0]!.name : sheet
  const target = workbook.sheets.find(candidate => candidate.name === wanted)
  if (target === undefined) throw new SheetError(`No sheet "${wanted}" in this app (sheets: ${workbook.sheets.map(candidate => candidate.name).join(', ')})`)
  const next = { ...target.cells }
  if (hasCells) {
    for (const [ref, value] of Object.entries(cells)) {
      if (parseRef(ref) === undefined) throw new SheetError(`"${ref}" is not ${refRule}`)
      if (value === null) { delete next[ref]; continue }
      checkValue(`Cell ${ref}`, value)
      next[ref] = value as CellValue
    }
  }
  const edited: Sheet = { ...target, cells: next }
  if (hasCharts) {
    const list = checkCharts(`Sheet "${target.name}"`, charts)
    if (list.length === 0) delete edited.charts
    else edited.charts = list
  }
  return { sheets: workbook.sheets.map(candidate => candidate === target ? edited : candidate) }
}
