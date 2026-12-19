/**
 * What a sheet holds beside values and cell styles, each from one of Univer's open-source plugins or grid settings:
 * conditional formatting, data validation (dropdowns), the filter, notes, links, row heights, hidden rows and columns,
 * frozen columns. Read from and written to Univer's snapshot and its plugin `resources`.
 */
import { columnIndex, columnLetters, parseRange, parseRef, rangeText, refOf, MAX_COLS, MAX_ROWS, type UniverCell, type UniverSheet } from './sheet'
import { hexColor } from './sheet-style'

/** Either the short form (`when`, `value`, `bg`, …) or a rule exactly as Univer writes it (`rule`). */
export interface ConditionalRule { range: string; when?: string; value?: number | string; value2?: number; bg?: string; color?: string; bold?: boolean; rule?: object }
/** Either a dropdown of `list`, or a rule exactly as Univer writes it (`rule`). */
export interface ValidationRule { range: string; list?: string[]; rule?: object }
export interface SheetFilter { range: string; columns?: unknown[] }

export interface SheetExtras {
  conditional?: ConditionalRule[]
  validation?: ValidationRule[]
  filter?: SheetFilter
  /** By cell reference. */
  notes?: Record<string, string>
  links?: Record<string, string>
  /** By row number as shown (1 is the first). */
  rowHeights?: Record<string, number>
  hiddenRows?: number[]
  hiddenCols?: string[]
  frozenCols?: number
}

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)
const isRange = (v: unknown): v is string => typeof v === 'string' && parseRange(v) !== null
const SAFE_LINK = /^(?:https?:\/\/|mailto:)/iu

const NUMBER_OPS: Record<string, string> = { '>': 'greaterThan', '>=': 'greaterThanOrEqual', '<': 'lessThan', '<=': 'lessThanOrEqual', '=': 'equal', '!=': 'notEqual', between: 'between' }
const WHEN_OF = Object.fromEntries(Object.entries(NUMBER_OPS).map(([when, op]) => [op, when]))

/** The valid extras of a stored sheet, keys in a fixed order; anything not understood is left out. */
export function parseExtras(raw: Record<string, unknown>): SheetExtras {
  const out: SheetExtras = {}
  if (Array.isArray(raw.conditional)) {
    const rules = (raw.conditional as unknown[]).flatMap((r): ConditionalRule[] => {
      if (!isObject(r) || !isRange(r.range)) return []
      const range = r.range.toUpperCase()
      if (isObject(r.rule)) return [{ range, rule: r.rule }]
      const when = r.when
      if (typeof when !== 'string' || (when !== 'contains' && !(when in NUMBER_OPS))) return []
      if (typeof r.value !== 'number' && typeof r.value !== 'string') return []
      const bg = hexColor(r.bg)
      const color = hexColor(r.color)
      return [{ range, when, value: r.value, ...(typeof r.value2 === 'number' ? { value2: r.value2 } : {}), ...(bg ? { bg } : {}), ...(color ? { color } : {}), ...(r.bold === true ? { bold: true } : {}) }]
    })
    if (rules.length > 0) out.conditional = rules
  }
  if (Array.isArray(raw.validation)) {
    const rules = (raw.validation as unknown[]).flatMap((r): ValidationRule[] => {
      if (!isObject(r) || !isRange(r.range)) return []
      const range = r.range.toUpperCase()
      if (Array.isArray(r.list) && r.list.length > 0) return [{ range, list: r.list.map(String) }]
      return isObject(r.rule) ? [{ range, rule: r.rule }] : []
    })
    if (rules.length > 0) out.validation = rules
  }
  if (isObject(raw.filter) && isRange(raw.filter.range)) {
    const columns = raw.filter.columns
    out.filter = { range: raw.filter.range.toUpperCase(), ...(Array.isArray(columns) && columns.length > 0 ? { columns } : {}) }
  }
  const byCell = (value: unknown, ok: (text: string) => boolean): Record<string, string> | undefined => {
    if (!isObject(value)) return undefined
    const kept = Object.entries(value).filter((e): e is [string, string] => parseRef(e[0]) !== null && typeof e[1] === 'string' && e[1] !== '' && ok(e[1])).map(([ref, text]) => [ref.toUpperCase(), text] as const)
    kept.sort((a, b) => (a[0] < b[0] ? -1 : 1))
    return kept.length > 0 ? Object.fromEntries(kept) : undefined
  }
  const notes = byCell(raw.notes, () => true)
  if (notes) out.notes = notes
  const links = byCell(raw.links, (url) => SAFE_LINK.test(url))
  if (links) out.links = links
  if (isObject(raw.rowHeights)) {
    const kept = Object.entries(raw.rowHeights).filter((e): e is [string, number] => /^[1-9][0-9]*$/u.test(e[0]) && Number(e[0]) <= MAX_ROWS && typeof e[1] === 'number' && e[1] > 0 && e[1] <= 2000)
    if (kept.length > 0) out.rowHeights = Object.fromEntries(kept.map(([row, h]) => [row, Math.round(h)]))
  }
  if (Array.isArray(raw.hiddenRows)) {
    const rows = [...new Set((raw.hiddenRows as unknown[]).filter((n): n is number => Number.isInteger(n) && (n as number) >= 1 && (n as number) <= MAX_ROWS))].sort((a, b) => a - b)
    if (rows.length > 0) out.hiddenRows = rows
  }
  if (Array.isArray(raw.hiddenCols)) {
    const cols = [...new Set((raw.hiddenCols as unknown[]).filter((c): c is string => typeof c === 'string' && /^[A-Za-z]{1,2}$/u.test(c)).map((c) => c.toUpperCase()))].filter((c) => columnIndex(c) < MAX_COLS).sort((a, b) => columnIndex(a) - columnIndex(b))
    if (cols.length > 0) out.hiddenCols = cols
  }
  if (typeof raw.frozenCols === 'number' && Number.isInteger(raw.frozenCols) && raw.frozenCols > 0 && raw.frozenCols <= MAX_COLS) out.frozenCols = raw.frozenCols
  return out
}

interface UniverRange { startRow: number; startColumn: number; endRow: number; endColumn: number }
const toRange = (range: string): UniverRange => {
  const r = parseRange(range)!
  return { startRow: r.r1, startColumn: r.c1, endRow: r.r2, endColumn: r.c2 }
}
const fromRange = (r: UniverRange): string => {
  const [last, lastCol] = [Math.min(r.endRow, MAX_ROWS - 1), Math.min(r.endColumn, MAX_COLS - 1)]
  return r.startRow === last && r.startColumn === lastCol ? refOf(r.startRow, r.startColumn) : rangeText(r.startRow, r.startColumn, last, lastCol)
}

function toUniverRule(r: ConditionalRule): object {
  if (r.rule) return r.rule
  const style = { ...(r.bg ? { bg: { rgb: r.bg } } : {}), ...(r.color ? { cl: { rgb: r.color } } : {}), ...(r.bold ? { bl: 1 } : {}) }
  if (r.when === 'contains') return { type: 'highlightCell', subType: 'text', operator: 'containsText', value: String(r.value), style }
  return { type: 'highlightCell', subType: 'number', operator: NUMBER_OPS[r.when!], value: r.when === 'between' ? [Number(r.value), r.value2 ?? Number(r.value)] : Number(r.value), style }
}

function fromUniverRule(range: string, rule: Record<string, unknown>): ConditionalRule {
  const style = isObject(rule.style) ? rule.style : {}
  const simple = rule.type === 'highlightCell' && Object.keys(style).every((k) => k === 'bg' || k === 'cl' || k === 'bl')
  const bg = hexColor((style.bg as { rgb?: unknown } | undefined)?.rgb)
  const color = hexColor((style.cl as { rgb?: unknown } | undefined)?.rgb)
  const look = { ...(bg ? { bg } : {}), ...(color ? { color } : {}), ...(style.bl === 1 ? { bold: true } : {}) }
  if (simple && rule.subType === 'text' && rule.operator === 'containsText' && typeof rule.value === 'string') return { range, when: 'contains', value: rule.value, ...look }
  const when = WHEN_OF[String(rule.operator)]
  if (simple && rule.subType === 'number' && when !== undefined) {
    if (when === 'between' && Array.isArray(rule.value)) return { range, when, value: Number(rule.value[0]), value2: Number(rule.value[1]), ...look }
    if (typeof rule.value === 'number') return { range, when, value: rule.value, ...look }
  }
  return { range, rule }
}

/** Writes a sheet's extras into Univer's sheet data and returns its entries for the workbook's plugin resources, by plugin name. */
export function extrasToUniver(extras: SheetExtras, target: UniverSheet, unitId: string): Record<string, unknown> {
  const where = (range: string) => ({ ...toRange(range), unitId, sheetId: target.id })
  const out: Record<string, unknown> = {}
  if (extras.conditional) out.SHEET_CONDITIONAL_FORMATTING_PLUGIN = extras.conditional.map((r, i) => ({ cfId: `cf${String(i + 1)}`, stopIfTrue: false, ranges: [where(r.range)], rule: toUniverRule(r) }))
  if (extras.validation) out.SHEET_DATA_VALIDATION_PLUGIN = extras.validation.map((r, i) => ({ ...(r.list ? { type: 'list', formula1: JSON.stringify(r.list), showDropDown: true } : r.rule), uid: `dv${String(i + 1)}`, ranges: [where(r.range)] }))
  if (extras.filter) out.SHEET_FILTER_PLUGIN = { ref: toRange(extras.filter.range), filterColumns: extras.filter.columns ?? [], cachedFilteredOut: [] }
  if (extras.notes) {
    const rows: Record<number, Record<number, object>> = {}
    for (const [ref, note] of Object.entries(extras.notes)) {
      const { row, col } = parseRef(ref)!
      ;(rows[row] ??= {})[col] = { id: ref, row, col, width: 160, height: 80, note, show: false }
    }
    out.SHEET_NOTE_PLUGIN = rows
  }
  const cellData = (target.cellData ??= {})
  for (const [ref, url] of Object.entries(extras.links ?? {})) {
    const { row, col } = parseRef(ref)!
    const cell: UniverCell = ((cellData[String(row)] ??= {})[String(col)] ??= {})
    if (cell.f) continue
    const text = cell.v === undefined || cell.v === null ? url : String(cell.v)
    cell.p = {
      id: 'd',
      documentStyle: {},
      body: { dataStream: `${text}\r\n`, paragraphs: [{ startIndex: text.length }], sectionBreaks: [{ startIndex: text.length + 1 }], customRanges: [{ startIndex: 0, endIndex: text.length - 1, rangeType: 0, rangeId: ref, properties: { url } }] },
    } as unknown as UniverCell['p']
  }
  const rowData = (target.rowData ??= {})
  for (const [row, h] of Object.entries(extras.rowHeights ?? {})) rowData[String(Number(row) - 1)] = { h, ia: 0 }
  for (const row of extras.hiddenRows ?? []) (rowData[String(row - 1)] ??= {}).hd = 1
  const columnData = (target.columnData ??= {})
  for (const col of extras.hiddenCols ?? []) (columnData[String(columnIndex(col))] ??= {}).hd = 1
  if (extras.frozenCols && target.freeze) target.freeze = { ...target.freeze, xSplit: extras.frozenCols, startColumn: extras.frozenCols }
  return out
}

/** The extras of one sheet of a Univer snapshot. */
export function extrasFromUniver(src: UniverSheet, resources: readonly { name: string; data: string }[] | undefined): SheetExtras {
  const of = (name: string): unknown => {
    const data = resources?.find((r) => r.name === name)?.data
    if (!data) return undefined
    try { return (JSON.parse(data) as Record<string, unknown>)[src.id] } catch { return undefined }
  }
  const raw: Record<string, unknown> = {}
  const conditional = of('SHEET_CONDITIONAL_FORMATTING_PLUGIN') as Array<{ ranges: UniverRange[]; rule: Record<string, unknown> }> | undefined
  raw.conditional = conditional?.flatMap((c) => c.ranges.map((r) => fromUniverRule(fromRange(r), c.rule)))
  const validation = of('SHEET_DATA_VALIDATION_PLUGIN') as Array<Record<string, unknown> & { ranges: UniverRange[] }> | undefined
  raw.validation = validation?.flatMap(({ uid: _uid, ranges, ...rule }) => ranges.map((r) => {
    if (rule.type === 'list' && typeof rule.formula1 === 'string' && !rule.formula1.startsWith('=')) {
      let list: string[]
      try { list = (JSON.parse(rule.formula1) as unknown[]).map(String) } catch { list = rule.formula1.split(',') }
      return { range: fromRange(r), list }
    }
    return { range: fromRange(r), rule }
  }))
  const filter = of('SHEET_FILTER_PLUGIN') as { ref?: UniverRange; filterColumns?: unknown[] } | undefined
  if (filter?.ref) raw.filter = { range: fromRange(filter.ref), columns: filter.filterColumns }
  const notes = of('SHEET_NOTE_PLUGIN') as Record<string, Record<string, { note?: string }>> | undefined
  if (notes) raw.notes = Object.fromEntries(Object.entries(notes).flatMap(([row, cols]) => Object.entries(cols).map(([col, n]) => [refOf(Number(row), Number(col)), n.note])))
  const links: Record<string, string> = {}
  for (const [row, cols] of Object.entries(src.cellData ?? {})) {
    for (const [col, cell] of Object.entries(cols ?? {})) {
      const url = cell?.p?.body?.customRanges?.find((r) => r.rangeType === 0)?.properties?.url
      if (typeof url === 'string') links[refOf(Number(row), Number(col))] = url
    }
  }
  raw.links = links
  const heights: Record<string, number> = {}
  const hiddenRows: number[] = []
  for (const [row, data] of Object.entries(src.rowData ?? {})) {
    // `ia` is a height Univer measured itself; only one a person or the agent set is kept.
    if (typeof data?.h === 'number' && data.ia === 0) heights[String(Number(row) + 1)] = data.h
    if (data?.hd === 1) hiddenRows.push(Number(row) + 1)
  }
  raw.rowHeights = heights
  raw.hiddenRows = hiddenRows
  raw.hiddenCols = Object.entries(src.columnData ?? {}).filter(([, c]) => c?.hd === 1).map(([c]) => columnLetters(Number(c)))
  raw.frozenCols = src.freeze?.xSplit
  return parseExtras(raw)
}

/** The extras of a sheet alone, for writing it out in a fixed order. */
export const extrasOf = (sheet: SheetExtras): SheetExtras => parseExtras(sheet as Record<string, unknown>)
