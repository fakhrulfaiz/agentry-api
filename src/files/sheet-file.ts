/**
 * A `.csv` or `.xlsx` of a chat's workspace as the JSON workbook `edit_cells` and `run_sheet` work on. Saving patches what
 * changed into the file as it was, so cells nobody touched keep their dates, number formats and styles.
 */
import { SheetError, SHEET_MAX_COLS, SHEET_MAX_ROWS, SHEET_MAX_SHEETS, type CellValue, type Sheet, type StyleEntry, type Workbook } from '../sheet-workbook.ts'

export const isSheetFile = (path: string): boolean => /\.(csv|xlsx)$/iu.test(path)

export interface OpenedSheetFile {
  /** The file as a workbook's JSON text. */
  json: string
  /** The bytes of the file with `json` (the workbook after the edit) written into it. */
  write(json: string): Promise<Uint8Array>
}

const tooBig = new SheetError(`This file is larger than ${String(SHEET_MAX_ROWS)} rows or ${String(SHEET_MAX_COLS)} columns, so this tool would lose part of it. Change it with code in the workspace (bash) instead.`)

function letters(col: number): string {
  return col < 26 ? String.fromCharCode(65 + col) : `A${String.fromCharCode(65 + col - 26)}`
}
const refOf = (row: number, col: number): string => `${letters(col)}${String(row + 1)}`
function at(ref: string): { row: number; col: number } {
  const match = /^([A-Z]+)(\d+)$/u.exec(ref)!
  let col = 0
  for (const ch of match[1]!) col = col * 26 + ch.charCodeAt(0) - 64
  return { row: Number(match[2]) - 1, col: col - 1 }
}
function refsIn(range: string): string[] {
  const [from, to = from] = range.split(':') as [string, string?]
  const a = at(from!), b = at(to!)
  const out: string[] = []
  for (let r = a.row; r <= b.row; r++) for (let c = a.col; c <= b.col; c++) out.push(refOf(r, c))
  return out
}

export function parseCsv(text: string): string[][] {
  const body = text.replace(/^﻿/u, '')
  const rows: string[][] = []
  let row: string[] = []
  let field = ''
  let quoted = false
  for (let i = 0; i < body.length; i++) {
    const ch = body[i]!
    if (quoted) {
      if (ch === '"') { if (body[i + 1] === '"') { field += '"'; i++ } else quoted = false } else field += ch
    } else if (ch === '"' && field === '') quoted = true
    else if (ch === ',') { row.push(field); field = '' }
    else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && body[i + 1] === '\n') i++
      row.push(field); rows.push(row); row = []; field = ''
    } else field += ch
  }
  if (field !== '' || row.length > 0) { row.push(field); rows.push(row) }
  return rows
}

function openCsv(bytes: Uint8Array): OpenedSheetFile {
  const rows = parseCsv(new TextDecoder().decode(bytes))
  if (rows.length > SHEET_MAX_ROWS || rows.some(row => row.length > SHEET_MAX_COLS)) throw tooBig
  const cells: Record<string, CellValue> = {}
  rows.forEach((fields, row) => fields.forEach((raw, col) => {
    if (raw !== '') cells[refOf(row, col)] = String(Number(raw)) === raw ? Number(raw) : raw
  }))
  return {
    json: JSON.stringify({ sheets: [{ name: 'Sheet1', cells }] }),
    write: json => {
      const { sheets } = JSON.parse(json) as Workbook
      const sheet = sheets[0]!
      const extra = Object.keys(sheet).filter(key => key !== 'name' && key !== 'cells')
      if (sheets.length > 1 || extra.length > 0) throw new SheetError(`A .csv holds only the values of one sheet, so ${sheets.length > 1 ? 'a second sheet' : extra.join(', ')} cannot be saved in it. Make an .xlsx copy first (convert_file or bash) and edit that.`)
      const out: string[][] = []
      let width = 0
      for (const [ref, value] of Object.entries(sheet.cells)) {
        const { row, col } = at(ref)
        ;(out[row] ??= [])[col] = String(value)
        width = Math.max(width, col + 1)
      }
      const lines = Array.from(out, row => Array.from({ length: width }, (_, col) => {
        const text = row?.[col] ?? ''
        return /[",\r\n]/u.test(text) ? `"${text.replace(/"/gu, '""')}"` : text
      }).join(','))
      return Promise.resolve(new TextEncoder().encode(lines.length === 0 ? '' : `${lines.join('\n')}\n`))
    },
  }
}

function valueOf(value: unknown): CellValue | undefined {
  if (value === null || value === undefined || value === '') return undefined
  if (typeof value === 'string' || typeof value === 'boolean') return value
  if (typeof value === 'number') return Number.isFinite(value) ? value : undefined
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? undefined : value.toISOString().slice(0, 10)
  if (typeof value === 'object') {
    const v = value as { richText?: { text: string }[]; text?: unknown }
    if (Array.isArray(v.richText)) return v.richText.map(part => part.text).join('') || undefined
    if (typeof v.text === 'string') return v.text || undefined
  }
  return undefined
}

function argb(hex: string): string {
  const h = hex.slice(1)
  return `FF${(h.length === 3 ? [...h].map(c => c + c).join('') : h).toUpperCase()}`
}

async function openXlsx(bytes: Uint8Array): Promise<OpenedSheetFile> {
  // Zip entry names are stored uncompressed.
  if (/xl\/(charts|drawings|pivotTables|media|tables)\/|vbaProject/u.test(Buffer.from(bytes).toString('latin1'))) throw new SheetError('This .xlsx has charts, images, pivots, tables or macros, which this tool would remove. Change it with code in the workspace (bash) instead.')
  const { default: ExcelJS } = await import('exceljs')
  const book = new ExcelJS.Workbook()
  try { await book.xlsx.load(Buffer.from(bytes) as never) } catch { throw new SheetError('This is not an .xlsx file that can be read.') }
  if (book.worksheets.length === 0 || book.worksheets.length > SHEET_MAX_SHEETS) throw new SheetError(`This tool takes a workbook of 1 to ${String(SHEET_MAX_SHEETS)} sheets. Change this one with code in the workspace (bash) instead.`)
  const before: Sheet[] = book.worksheets.map(ws => {
    if (ws.rowCount > SHEET_MAX_ROWS || ws.columnCount > SHEET_MAX_COLS) throw tooBig
    const cells: Record<string, CellValue> = {}
    ws.eachRow((row, r) => row.eachCell((cell, c) => {
      if (cell.isMerged && cell.master !== cell) return
      const value = cell.formula ? `=${cell.formula}` : valueOf(cell.value)
      if (value !== undefined) cells[refOf(r - 1, c - 1)] = value
    }))
    const merged = [...((ws.model as { merges?: string[] }).merges ?? [])].sort()
    return { name: ws.name, cells, ...(merged.length > 0 ? { merged } : {}) }
  })
  return {
    json: JSON.stringify({ sheets: before }),
    write: async json => {
      const after = (JSON.parse(json) as Workbook).sheets
      for (const sheet of after) {
        const extra = Object.keys(sheet).filter(key => !['name', 'cells', 'merged', 'styles', 'bold', 'colWidths', 'rowHeights', 'frozenRows', 'frozenCols'].includes(key))
        if (extra.length > 0) throw new SheetError(`This tool cannot save ${extra.join(', ')} into an .xlsx. Do that part with code in the workspace (bash), for example openpyxl.`)
      }
      for (const ws of [...book.worksheets]) if (!after.some(sheet => sheet.name === ws.name)) book.removeWorksheet(ws.id)
      for (const sheet of after) {
        const old = before.find(s => s.name === sheet.name)
        const ws = book.getWorksheet(sheet.name) ?? book.addWorksheet(sheet.name)
        const oldMerged = new Set(old?.merged ?? [])
        const newMerged = new Set(sheet.merged ?? [])
        for (const range of oldMerged) if (!newMerged.has(range)) ws.unMergeCells(range)
        for (const ref of new Set([...Object.keys(old?.cells ?? {}), ...Object.keys(sheet.cells)])) {
          const value = sheet.cells[ref]
          if (value === old?.cells[ref]) continue
          ws.getCell(ref).value = value === undefined ? null : typeof value === 'string' && value.startsWith('=') && value.length > 1 ? { formula: value.slice(1) } : value
        }
        for (const range of newMerged) if (!oldMerged.has(range)) ws.mergeCells(range)
        // The workbook above carries no styles from the file, so every one here is part of the edit.
        const styles: StyleEntry[] = [...(sheet.bold ?? []).map(range => ({ range, bold: true })), ...(sheet.styles ?? [])]
        for (const entry of styles) {
          for (const ref of refsIn(entry.range)) {
            const cell = ws.getCell(ref)
            // A new object: cells loaded from a file can share one style.
            const style = structuredClone(cell.style ?? {})
            const font = { ...style.font } as Record<string, unknown>
            for (const [key, v] of Object.entries(entry)) {
              const set = v !== null
              if (key === 'bg') style.fill = set ? { type: 'pattern', pattern: 'solid', fgColor: { argb: argb(String(v)) } } : { type: 'pattern', pattern: 'none' }
              else if (key === 'color') font['color'] = set ? { argb: argb(String(v)) } : undefined
              else if (key === 'bold' || key === 'italic' || key === 'underline' || key === 'strike') font[key] = set ? v : undefined
              else if (key === 'size') font['size'] = set ? v : undefined
              else if (key === 'wrap') style.alignment = { ...style.alignment, wrapText: v === true }
              else if (key === 'align') style.alignment = { ...style.alignment, horizontal: (set ? v : undefined) as never }
              else if (key === 'valign') style.alignment = { ...style.alignment, vertical: (set ? v : undefined) as never }
              else if (key === 'numFmt') style.numFmt = set ? String(v) : 'General'
              else if (['border', 'bt', 'bb', 'bl', 'br'].includes(key)) {
                const line = set ? { style: 'thin' as const, color: { argb: argb(String(v)) } } : undefined
                const sides = key === 'border' ? ['top', 'bottom', 'left', 'right'] : [{ bt: 'top', bb: 'bottom', bl: 'left', br: 'right' }[key]!]
                style.border = { ...style.border, ...Object.fromEntries(sides.map(side => [side, line])) }
              }
            }
            style.font = font
            cell.style = style
          }
        }
        for (const [col, px] of Object.entries(sheet.colWidths ?? {})) ws.getColumn(col).width = Math.round(px / 7)
        for (const [row, px] of Object.entries((sheet as { rowHeights?: Record<string, number> }).rowHeights ?? {})) ws.getRow(Number(row)).height = Math.round(px * 0.75)
        const frozen = { row: sheet.frozenRows ?? 0, col: sheet.frozenCols ?? 0 }
        if (frozen.row > 0 || frozen.col > 0) ws.views = [{ state: 'frozen', ySplit: frozen.row, xSplit: frozen.col }]
      }
      return new Uint8Array(await book.xlsx.writeBuffer())
    },
  }
}

/** @throws SheetError - worded for the model, when this file is one for bash. */
export async function openSheetFile(path: string, bytes: Uint8Array): Promise<OpenedSheetFile> {
  return /\.csv$/iu.test(path) ? openCsv(bytes) : await openXlsx(bytes)
}
