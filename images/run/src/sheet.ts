/**
 * Spreadsheets (`kind: 'sheet'` apps): the `html` field holds a small JSON workbook of our own (not Univer's snapshot, so
 * the model can write it). Pure helpers: parse and check it, a blank one, the two-way conversion to Univer's workbook
 * data, CSV, and the first rows for a thumbnail. Univer is never imported here.
 *
 * `{"sheets":[{"name":"Sheet1","cells":{"A1":"Item","B1":"Price","B2":3.5,"B3":"=SUM(B2:B2)"},"colWidths":{"A":160},"frozenRows":1,"bold":["A1:B1"]}]}`
 */
import { extrasFromUniver, extrasOf, extrasToUniver, parseExtras, type SheetExtras } from './sheet-extras'
import { compactStyles, fromUniverStyle, parseStyles, stylesByCell, toUniverStyle, type CellStyle, type StyleEntry } from './sheet-style'

export type CellValue = string | number | boolean

export interface Sheet extends SheetExtras {
  name: string
  /** A1 reference to value; a string starting with `=` is a formula. Empty cells are absent. */
  cells: Record<string, CellValue>
  /** Column letter to width in pixels. */
  colWidths?: Record<string, number>
  frozenRows?: number
  /** Ranges (`A1:B1`) or single cells (`A1`) set in bold. */
  bold?: string[]
  /** Fill, text colour, borders and the rest of the cell formatting (`sheet-style.ts`). */
  styles?: StyleEntry[]
  /** Merged ranges (`A1:C1`). */
  merged?: string[]
  /** Charts drawn from ranges of this sheet (the Charts view); at most `MAX_CHARTS`. */
  charts?: Chart[]
}

export const CHART_TYPES = ['bar', 'line', 'area', 'pie'] as const
export type ChartType = (typeof CHART_TYPES)[number]
/**
 * `range` (`A1:C6`): its first row holds the series names, its first column the labels, every other column is one series
 * (a pie uses the first series only).
 */
/** Where a chart floats over the cells, in grid pixels; absent until a person moves it. */
export interface ChartPos { x: number; y: number; w: number; h: number }
export interface Chart { type: ChartType; title: string; range: string; pos?: ChartPos }
export const MAX_CHARTS = 6
export const MAX_CHART_TITLE = 80

export interface Workbook { sheets: Sheet[] }

export const MAX_SHEETS = 5
export const MAX_ROWS = 2000
export const MAX_COLS = 52
export const MAX_BYTES = 256 * 1024

/** What a new spreadsheet holds. */
export const blankWorkbook = (): Workbook => ({ sheets: [{ name: 'Sheet1', cells: {} }] })
export const blankSheetJson = (): string => JSON.stringify(blankWorkbook())

/** Column letters to a zero-based index (`A` is 0, `AA` is 26). */
export function columnIndex(letters: string): number {
  let n = 0
  for (const ch of letters.toUpperCase()) n = n * 26 + (ch.charCodeAt(0) - 64)
  return n - 1
}

export function columnLetters(index: number): string {
  let n = index + 1
  let out = ''
  while (n > 0) {
    const r = (n - 1) % 26
    out = String.fromCharCode(65 + r) + out
    n = Math.floor((n - 1) / 26)
  }
  return out
}

const REF = /^([A-Za-z]{1,2})([1-9][0-9]*)$/u

/** `B3` to `{ row: 2, col: 1 }`, or null when it is not a cell inside the limits. */
export function parseRef(ref: string): { row: number; col: number } | null {
  const m = REF.exec(ref)
  if (m === null) return null
  const col = columnIndex(m[1]!)
  const row = Number(m[2]) - 1
  return col < MAX_COLS && row < MAX_ROWS ? { row, col } : null
}

export const refOf = (row: number, col: number): string => `${columnLetters(col)}${String(row + 1)}`

export function parseRange(range: string): { r1: number; c1: number; r2: number; c2: number } | null {
  const [a, b = a, extra] = range.split(':')
  if (a === undefined || extra !== undefined) return null
  const from = parseRef(a)
  const to = parseRef(b)
  if (from === null || to === null) return null
  return { r1: Math.min(from.row, to.row), c1: Math.min(from.col, to.col), r2: Math.max(from.row, to.row), c2: Math.max(from.col, to.col) }
}

export type ParsedWorkbook = { ok: true; workbook: Workbook } | { ok: false; error: string }

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)

/** Reads and checks the JSON text of a spreadsheet. Unknown fields are dropped. */
export function parseWorkbook(json: string): ParsedWorkbook {
  if (json.length > MAX_BYTES) return { ok: false, error: 'The spreadsheet is too large.' }
  let data: unknown
  try { data = JSON.parse(json) } catch { return { ok: false, error: 'The spreadsheet is not valid JSON.' } }
  if (!isObject(data) || !Array.isArray(data.sheets) || data.sheets.length === 0) return { ok: false, error: 'The spreadsheet has no sheets.' }
  if (data.sheets.length > MAX_SHEETS) return { ok: false, error: `A spreadsheet has at most ${String(MAX_SHEETS)} sheets.` }
  const sheets: Sheet[] = []
  const names = new Set<string>()
  for (const raw of data.sheets as unknown[]) {
    if (!isObject(raw) || typeof raw.name !== 'string' || raw.name.trim() === '') return { ok: false, error: 'Every sheet needs a name.' }
    const name = raw.name
    if (names.has(name)) return { ok: false, error: `Two sheets are named ${name}.` }
    names.add(name)
    const cells: Record<string, CellValue> = {}
    if (raw.cells !== undefined) {
      if (!isObject(raw.cells)) return { ok: false, error: `Sheet ${name}: cells must be an object.` }
      for (const [ref, value] of Object.entries(raw.cells)) {
        const at = parseRef(ref)
        if (at === null) return { ok: false, error: `Sheet ${name}: ${ref} is not a cell inside ${String(MAX_ROWS)} rows and ${String(MAX_COLS)} columns.` }
        if (value === null || value === '') continue
        if (typeof value !== 'string' && typeof value !== 'number' && typeof value !== 'boolean') return { ok: false, error: `Sheet ${name}: ${ref} must be text, a number or true/false.` }
        if (typeof value === 'number' && !Number.isFinite(value)) return { ok: false, error: `Sheet ${name}: ${ref} is not a finite number.` }
        cells[ref.toUpperCase()] = value
      }
    }
    const sheet: Sheet = { name, cells }
    if (isObject(raw.colWidths)) {
      const widths: Record<string, number> = {}
      for (const [letters, w] of Object.entries(raw.colWidths)) {
        if (!/^[A-Za-z]{1,2}$/u.test(letters) || columnIndex(letters) >= MAX_COLS || typeof w !== 'number' || !(w > 0)) return { ok: false, error: `Sheet ${name}: bad column width for ${letters}.` }
        widths[letters.toUpperCase()] = w
      }
      if (Object.keys(widths).length > 0) sheet.colWidths = widths
    }
    if (raw.frozenRows !== undefined) {
      if (typeof raw.frozenRows !== 'number' || !Number.isInteger(raw.frozenRows) || raw.frozenRows < 0 || raw.frozenRows > MAX_ROWS) return { ok: false, error: `Sheet ${name}: bad frozenRows.` }
      if (raw.frozenRows > 0) sheet.frozenRows = raw.frozenRows
    }
    if (raw.bold !== undefined) {
      if (!Array.isArray(raw.bold) || raw.bold.some((r) => typeof r !== 'string' || parseRange(r) === null)) return { ok: false, error: `Sheet ${name}: bold must be a list of ranges like A1:B1.` }
      if (raw.bold.length > 0) sheet.bold = (raw.bold as string[]).map((r) => r.toUpperCase())
    }
    Object.assign(sheet, parseExtras(raw))
    const styles = parseStyles(raw.styles)
    if (styles.length > 0) sheet.styles = styles
    if (Array.isArray(raw.merged)) {
      const merged = (raw.merged as unknown[]).flatMap((r) => (typeof r === 'string' && r.includes(':') && parseRange(r) !== null ? [r.toUpperCase()] : []))
      if (merged.length > 0) sheet.merged = merged
    }
    if (raw.charts !== undefined) {
      const charts = parseCharts(raw.charts, name)
      if (typeof charts === 'string') return { ok: false, error: charts }
      if (charts.length > 0) sheet.charts = charts
    }
    sheets.push(sheet)
  }
  return { ok: true, workbook: { sheets } }
}

/** The charts of a sheet, or the reason they are not valid. */
function parseCharts(raw: unknown, sheet: string): Chart[] | string {
  if (!Array.isArray(raw)) return `Sheet ${sheet}: charts must be a list.`
  if (raw.length > MAX_CHARTS) return `Sheet ${sheet}: a sheet has at most ${String(MAX_CHARTS)} charts.`
  const out: Chart[] = []
  for (const [i, c] of (raw as unknown[]).entries()) {
    const at = `Sheet ${sheet}: chart ${String(i + 1)}`
    if (!isObject(c)) return `${at} must be an object with type, title and range.`
    if (typeof c.type !== 'string' || !(CHART_TYPES as readonly string[]).includes(c.type)) return `${at}: type must be one of ${CHART_TYPES.join(', ')}.`
    if (typeof c.title !== 'string') return `${at}: title must be text.`
    if (c.title.length > MAX_CHART_TITLE) return `${at}: title is longer than ${String(MAX_CHART_TITLE)} characters.`
    if (typeof c.range !== 'string' || !c.range.includes(':') || parseRange(c.range) === null) return `${at}: range must be a range like A1:C6 inside ${String(MAX_ROWS)} rows and ${String(MAX_COLS)} columns.`
    const pos = c.pos as ChartPos | undefined
    if (pos !== undefined && (!isObject(pos) || ![pos.x, pos.y, pos.w, pos.h].every((n) => typeof n === 'number' && Number.isFinite(n) && n >= 0))) return `${at}: pos must be {x, y, w, h} in pixels.`
    out.push({ type: c.type as ChartType, title: c.title, range: c.range.toUpperCase(), ...(pos ? { pos } : {}) })
  }
  return out
}

/** The workbook as the JSON text that is stored: keys in a fixed order, cells in row then column order. */
export function stringifyWorkbook(workbook: Workbook): string {
  const sheets = workbook.sheets.map((s) => {
    const cells: Record<string, CellValue> = {}
    for (const ref of Object.keys(s.cells).sort(compareRefs)) cells[ref] = s.cells[ref]!
    const styles = compactStyles(stylesByCell(s.styles ?? []))
    return { name: s.name, cells, ...extrasOf(s), ...(styles.length > 0 ? { styles } : {}), ...(s.merged?.length ? { merged: [...s.merged].sort() } : {}), ...(s.colWidths ? { colWidths: s.colWidths } : {}), ...(s.frozenRows ? { frozenRows: s.frozenRows } : {}), ...(s.bold?.length ? { bold: s.bold } : {}), ...(s.charts?.length ? { charts: s.charts.map((c) => ({ type: c.type, title: c.title, range: c.range, ...(c.pos ? { pos: c.pos } : {}) })) } : {}) }
  })
  return JSON.stringify({ sheets })
}

function compareRefs(a: string, b: string): number {
  const x = parseRef(a)
  const y = parseRef(b)
  if (x === null || y === null) return a < b ? -1 : a > b ? 1 : 0
  return x.row - y.row || x.col - y.col
}

/** Same data once written the same way: used to tell a person's change from the stored text read back. */
export function normalizeWorkbookJson(json: string): string | null {
  const parsed = parseWorkbook(json)
  return parsed.ok ? stringifyWorkbook(parsed.workbook) : null
}

// ---- Univer data ----------------------------------------------------------------------------------------------

const STRING_TYPE = 1
const NUMBER_TYPE = 2
const BOOLEAN_TYPE = 3
const COLUMN_DEFAULT = 88

/** The part of Univer's `IWorkbookData` this code reads and writes (typed here so tests need no Univer). */
export interface UniverCell { v?: string | number | boolean | null; t?: number | null; f?: string | null; s?: unknown; p?: { body?: { dataStream?: string; customRanges?: Array<{ rangeType?: number; properties?: { url?: unknown } }> } } | null }
export interface UniverSheet {
  id: string
  name: string
  rowCount?: number
  columnCount?: number
  cellData?: Record<string, Record<string, UniverCell | undefined> | undefined>
  columnData?: Record<string, { w?: number; hd?: number } | undefined>
  rowData?: Record<string, { h?: number; ia?: number; hd?: number } | undefined>
  mergeData?: Array<{ startRow: number; startColumn: number; endRow: number; endColumn: number }>
  freeze?: { xSplit: number; ySplit: number; startRow: number; startColumn: number }
  defaultColumnWidth?: number
}
export interface UniverWorkbook {
  id: string
  name: string
  appVersion: string
  locale: string
  styles: Record<string, object | null | undefined>
  resources?: Array<{ name: string; data: string }>
  sheetOrder: string[]
  sheets: Record<string, UniverSheet>
}

const BOLD_STYLE = 'bold'

/** Univer's workbook data for a workbook. Room is left past the last used row and column, within the limits. */
export function toUniver(workbook: Workbook, id = 'workbook'): UniverWorkbook {
  const sheets: Record<string, UniverSheet> = {}
  const order: string[] = []
  const plugins: Record<string, Record<string, unknown>> = {}
  workbook.sheets.forEach((sheet, i) => {
    const sheetId = `sheet-${String(i + 1)}`
    order.push(sheetId)
    const cellData: Record<string, Record<string, UniverCell>> = {}
    let maxRow = 0
    let maxCol = 0
    for (const [ref, value] of Object.entries(sheet.cells)) {
      const at = parseRef(ref)
      if (at === null) continue
      maxRow = Math.max(maxRow, at.row)
      maxCol = Math.max(maxCol, at.col)
      const row = (cellData[String(at.row)] ??= {})
      row[String(at.col)] = typeof value === 'string'
        ? value.startsWith('=') ? { f: value } : { v: value, t: STRING_TYPE }
        : typeof value === 'number' ? { v: value, t: NUMBER_TYPE } : { v: value ? 1 : 0, t: BOOLEAN_TYPE }
    }
    for (const range of sheet.bold ?? []) {
      const r = parseRange(range)
      if (r === null) continue
      for (let y = r.r1; y <= r.r2; y++) {
        for (let x = r.c1; x <= r.c2; x++) {
          const cell = ((cellData[String(y)] ??= {})[String(x)] ??= {})
          cell.s = BOLD_STYLE
          maxRow = Math.max(maxRow, y)
          maxCol = Math.max(maxCol, x)
        }
      }
    }
    for (const [ref, style] of stylesByCell(sheet.styles ?? [])) {
      const at = parseRef(ref)!
      const cell = ((cellData[String(at.row)] ??= {})[String(at.col)] ??= {})
      cell.s = { ...toUniverStyle(style), ...(cell.s === BOLD_STYLE ? { bl: 1 } : {}) }
      maxRow = Math.max(maxRow, at.row)
      maxCol = Math.max(maxCol, at.col)
    }
    const mergeData = (sheet.merged ?? []).flatMap((range) => {
      const r = parseRange(range)
      return r === null ? [] : [{ startRow: r.r1, startColumn: r.c1, endRow: r.r2, endColumn: r.c2 }]
    })
    const columnData: Record<string, { w: number }> = {}
    for (const [letters, w] of Object.entries(sheet.colWidths ?? {})) columnData[String(columnIndex(letters))] = { w }
    const ySplit = sheet.frozenRows ?? 0
    sheets[sheetId] = {
      id: sheetId,
      name: sheet.name,
      rowCount: Math.min(MAX_ROWS, Math.max(100, maxRow + 21)),
      columnCount: Math.min(MAX_COLS, Math.max(26, maxCol + 6)),
      cellData,
      columnData,
      mergeData,
      freeze: { xSplit: 0, ySplit, startRow: ySplit, startColumn: 0 },
    }
    for (const [name, data] of Object.entries(extrasToUniver(sheet, sheets[sheetId]!, id))) (plugins[name] ??= {})[sheetId] = data
  })
  const resources = Object.entries(plugins).map(([name, data]) => ({ name, data: JSON.stringify(data) }))
  return { id, name: 'Spreadsheet', appVersion: '', locale: 'enUS', styles: { [BOLD_STYLE]: { bl: 1 } }, ...(resources.length > 0 ? { resources } : {}), sheetOrder: order, sheets }
}

function textOf(cell: UniverCell): CellValue | undefined {
  if (typeof cell.f === 'string' && cell.f.trim() !== '') return cell.f.startsWith('=') ? cell.f : `=${cell.f}`
  const v = cell.v
  if (v === null || v === undefined || v === '') {
    const stream = cell.p?.body?.dataStream
    if (typeof stream !== 'string') return undefined
    const text = stream.replace(/\r\n?$/u, '').replace(/\r/gu, '\n')
    return text === '' ? undefined : text
  }
  if (cell.t === BOOLEAN_TYPE) return v === true || v === 1 || v === '1' || (typeof v === 'string' && v.toUpperCase() === 'TRUE')
  if (cell.t === STRING_TYPE && typeof v !== 'string') return String(v)
  return v
}

/** Compresses a set of cells into ranges: runs along a row become `A1:C1`. */
export function boldRanges(cells: Array<{ row: number; col: number }>): string[] {
  const rows = new Map<number, number[]>()
  for (const { row, col } of cells) rows.set(row, [...(rows.get(row) ?? []), col])
  const out: string[] = []
  for (const row of [...rows.keys()].sort((a, b) => a - b)) {
    const cols = rows.get(row)!.sort((a, b) => a - b)
    let start = cols[0]!
    let prev = start
    const flush = () => out.push(start === prev ? refOf(row, start) : `${refOf(row, start)}:${refOf(row, prev)}`)
    for (const col of cols.slice(1)) {
      if (col === prev + 1) { prev = col; continue }
      flush()
      start = prev = col
    }
    flush()
  }
  return out
}

function isBold(styles: UniverWorkbook['styles'], s: unknown): boolean {
  const style = (typeof s === 'string' ? styles[s] : s) as { bl?: number } | null | undefined
  return style?.bl === 1
}

/** The workbook from Univer's data (a snapshot of the editor). Formula cells keep their text, never the computed value. */
export function fromUniver(data: Pick<UniverWorkbook, 'styles' | 'sheetOrder' | 'resources'> & { sheets: Record<string, UniverSheet> }): Workbook {
  const sheets: Sheet[] = []
  const used = new Set<string>()
  for (const id of data.sheetOrder) {
    const src = data.sheets[id]
    if (src === undefined) continue
    let name = src.name.trim() === '' ? `Sheet${String(sheets.length + 1)}` : src.name
    for (let n = 2; used.has(name); n++) name = `${src.name} ${String(n)}`
    used.add(name)
    const cells: Record<string, CellValue> = {}
    const bold: Array<{ row: number; col: number }> = []
    const styled = new Map<string, CellStyle>()
    for (const [r, rowData] of Object.entries(src.cellData ?? {})) {
      for (const [c, cell] of Object.entries(rowData ?? {})) {
        const row = Number(r)
        const col = Number(c)
        if (cell === undefined || row >= MAX_ROWS || col >= MAX_COLS) continue
        const style = fromUniverStyle(typeof cell.s === 'string' ? data.styles[cell.s] : cell.s)
        if (Object.keys(style).length > 0) styled.set(refOf(row, col), style)
        const value = textOf(cell)
        if (value !== undefined) {
          cells[refOf(row, col)] = value
          if (isBold(data.styles, cell.s)) bold.push({ row, col })
        }
      }
    }
    const sheet: Sheet = { name, cells, ...extrasFromUniver(src, data.resources) }
    if (styled.size > 0) sheet.styles = compactStyles(styled)
    if (src.mergeData?.length) sheet.merged = src.mergeData.map((m) => rangeText(m.startRow, m.startColumn, m.endRow, m.endColumn)).sort()
    const widths: Record<string, number> = {}
    for (const [c, col] of Object.entries(src.columnData ?? {})) {
      const w = col?.w
      if (typeof w === 'number' && w > 0 && w !== (src.defaultColumnWidth ?? COLUMN_DEFAULT) && Number(c) < MAX_COLS) widths[columnLetters(Number(c))] = Math.round(w)
    }
    if (Object.keys(widths).length > 0) sheet.colWidths = widths
    if (src.freeze && src.freeze.ySplit > 0) sheet.frozenRows = src.freeze.ySplit
    if (bold.length > 0) sheet.bold = boldRanges(bold)
    sheets.push(sheet)
  }
  return { sheets: sheets.length > 0 ? sheets : blankWorkbook().sheets }
}

// ---- Export ---------------------------------------------------------------------------------------------------

/** Computed values of formula cells, by sheet name then cell reference (read from the editor). */
export type ComputedValues = Record<string, Record<string, CellValue>>

const csvField = (value: CellValue): string => {
  const text = typeof value === 'boolean' ? (value ? 'TRUE' : 'FALSE') : String(value)
  return /[",\r\n]/u.test(text) ? `"${text.replace(/"/gu, '""')}"` : text
}

/** The first sheet as CSV. A formula cell holds its computed value when `values` has it, else its formula text. */
export function workbookToCsv(workbook: Workbook, values?: ComputedValues): string {
  const sheet = workbook.sheets[0]
  if (sheet === undefined) return ''
  const computed = values?.[sheet.name] ?? {}
  let maxRow = -1
  let maxCol = -1
  for (const ref of Object.keys(sheet.cells)) {
    const at = parseRef(ref)
    if (at === null) continue
    maxRow = Math.max(maxRow, at.row)
    maxCol = Math.max(maxCol, at.col)
  }
  const lines: string[] = []
  for (let r = 0; r <= maxRow; r++) {
    const line: string[] = []
    for (let c = 0; c <= maxCol; c++) {
      const ref = refOf(r, c)
      const raw = sheet.cells[ref]
      const value = typeof raw === 'string' && raw.startsWith('=') ? (computed[ref] ?? raw) : raw
      line.push(value === undefined ? '' : csvField(value))
    }
    lines.push(line.join(','))
  }
  return lines.length === 0 ? '' : `${lines.join('\r\n')}\r\n`
}

export interface ThumbCell { text: string; bold: boolean; number: boolean }
export interface ThumbGrid { rows: ThumbCell[][]; /** Relative column widths (from `colWidths` or the longest text). */ weights: number[] }

/** A picture-sized piece of the first sheet: the first rows that hold anything, in the first columns that do, or null when unreadable or empty. */
export function thumbGrid(json: string, maxRows = 6, maxCols = 4): ThumbGrid | null {
  const parsed = parseWorkbook(json)
  if (!parsed.ok) return null
  const sheet = parsed.workbook.sheets[0]!
  const at = Object.keys(sheet.cells).map((ref) => ({ ref, pos: parseRef(ref) })).filter((c): c is { ref: string; pos: { row: number; col: number } } => c.pos !== null)
  if (at.length === 0) return null
  const rowIds = [...new Set(at.map((c) => c.pos.row))].sort((a, b) => a - b).slice(0, maxRows)
  const colIds = [...new Set(at.filter((c) => rowIds.includes(c.pos.row)).map((c) => c.pos.col))].sort((a, b) => a - b).slice(0, maxCols)
  const bold = new Set<string>()
  for (const range of sheet.bold ?? []) {
    const r = parseRange(range)
    if (r === null) continue
    for (let y = r.r1; y <= r.r2; y++) for (let x = r.c1; x <= r.c2; x++) bold.add(refOf(y, x))
  }
  const rows = rowIds.map((row) => colIds.map((col): ThumbCell => {
    const ref = refOf(row, col)
    const v = sheet.cells[ref]
    return { text: v === undefined ? '' : typeof v === 'boolean' ? (v ? 'TRUE' : 'FALSE') : String(v), bold: bold.has(ref), number: typeof v === 'number' }
  }))
  const weights = colIds.map((col, i) => {
    const fixed = sheet.colWidths?.[columnLetters(col)]
    return fixed ?? Math.min(180, Math.max(48, Math.max(...rows.map((r) => r[i]!.text.length)) * 7 + 16))
  })
  return { rows, weights }
}

/** A safe file name for a downloaded spreadsheet. */
export function sheetFileName(title: string, extension: 'xlsx' | 'csv'): string {
  const base = title.replace(/[^\p{L}\p{N}._ -]+/gu, '-').replace(/\s+/gu, ' ').trim().slice(0, 80)
  return `${base === '' ? 'spreadsheet' : base}.${extension}`
}

// ---- Charts ---------------------------------------------------------------------------------------------------

export interface ChartSeries { name: string; values: Array<number | null> }
export interface ChartData { labels: string[]; series: ChartSeries[] }

/** A cell's value as the chart reads it: a formula takes its computed value. */
function shown(sheet: Sheet, values: ComputedValues | undefined, ref: string): CellValue | undefined {
  const raw = sheet.cells[ref]
  if (typeof raw === 'string' && raw.startsWith('=')) return values?.[sheet.name]?.[ref]
  return raw
}

const asNumber = (v: CellValue | undefined): number | null => {
  if (typeof v === 'number') return v
  if (typeof v === 'string' && v.trim() !== '' && Number.isFinite(Number(v))) return Number(v)
  return null
}

const asText = (v: CellValue | undefined): string => (v === undefined ? '' : typeof v === 'boolean' ? (v ? 'TRUE' : 'FALSE') : String(v))

/** What a chart draws: the range's first row names the series, its first column labels the rows (a pie keeps the first series). Text and empty cells are gaps. */
export function chartData(sheet: Sheet, values: ComputedValues | undefined, chart: Chart): ChartData {
  const r = parseRange(chart.range)
  if (r === null) return { labels: [], series: [] }
  const labels: string[] = []
  for (let row = r.r1 + 1; row <= r.r2; row++) labels.push(asText(shown(sheet, values, refOf(row, r.c1))))
  const series: ChartSeries[] = []
  const last = chart.type === 'pie' ? Math.min(r.c2, r.c1 + 1) : r.c2
  for (let col = r.c1 + 1; col <= last; col++) {
    const name = asText(shown(sheet, values, refOf(r.r1, col)))
    const nums: Array<number | null> = []
    for (let row = r.r1 + 1; row <= r.r2; row++) nums.push(asNumber(shown(sheet, values, refOf(row, col))))
    series.push({ name: name === '' ? `Series ${String(series.length + 1)}` : name, values: nums })
  }
  return { labels, series }
}

/** `A1:C6` for a selection (a single cell stays `A1`); both ends are cells inside the limits. */
export function rangeText(r1: number, c1: number, r2: number, c2: number): string {
  return `${refOf(Math.min(r1, r2), Math.min(c1, c2))}:${refOf(Math.max(r1, r2), Math.max(c1, c2))}`
}
