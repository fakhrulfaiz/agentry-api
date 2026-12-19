/**
 * Cell formatting of a spreadsheet: `styles` on a sheet is a list of `{ range, ...style }`, later entries over earlier
 * ones key by key (`null` clears a key). Read per cell, written back as few rectangles, and mapped to and from Univer's
 * style objects and exceljs's.
 */
import { parseRange, refOf } from './sheet'

export interface CellStyle {
  /** Fill and text colour, `#rrggbb`. */
  bg?: string
  color?: string
  italic?: boolean
  underline?: boolean
  strike?: boolean
  /** Font size in points. */
  size?: number
  align?: 'left' | 'center' | 'right'
  valign?: 'top' | 'middle' | 'bottom'
  wrap?: boolean
  /** An Excel number format such as `0.00` or `"RM" #,##0`. */
  numFmt?: string
  /** Border colour of the top, bottom, left and right side; `border` in the text form is all four. */
  bt?: string
  bb?: string
  bl?: string
  br?: string
}
export type StyleEntry = { range: string; border?: string | null } & { [K in keyof CellStyle]?: CellStyle[K] | null }

const COLORS = ['bg', 'color', 'bt', 'bb', 'bl', 'br'] as const
const FLAGS = ['italic', 'underline', 'strike', 'wrap'] as const
const ALIGN = ['left', 'center', 'right'] as const
const VALIGN = ['top', 'middle', 'bottom'] as const
const SIDES = ['bt', 'bb', 'bl', 'br'] as const
const KEYS = ['bg', 'color', 'italic', 'underline', 'strike', 'size', 'align', 'valign', 'wrap', 'numFmt', 'bt', 'bb', 'bl', 'br'] as const

/** `#abc`, `#aabbcc` or `rgb(1, 2, 3)` as `#rrggbb`; null when it is none of those. */
export function hexColor(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const v = value.trim().toLowerCase()
  if (/^#[0-9a-f]{6}$/u.test(v)) return v
  if (/^#[0-9a-f]{3}$/u.test(v)) return `#${[...v.slice(1)].map((c) => c + c).join('')}`
  const m = /^rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)/u.exec(v)
  return m === null ? null : `#${m.slice(1, 4).map((n) => Math.min(255, Number(n)).toString(16).padStart(2, '0')).join('')}`
}

/** The valid entries of a stored `styles` list; anything that is not understood is left out. */
export function parseStyles(raw: unknown): StyleEntry[] {
  if (!Array.isArray(raw)) return []
  return (raw as unknown[]).flatMap((item) => {
    if (typeof item !== 'object' || item === null) return []
    const src = item as Record<string, unknown>
    if (typeof src.range !== 'string' || parseRange(src.range) === null) return []
    const out: Record<string, unknown> = { range: src.range.toUpperCase() }
    const put = (key: string, value: unknown) => {
      if (value === null) { out[key] = null; return }
      if ((COLORS as readonly string[]).includes(key)) { const c = hexColor(value); if (c !== null) out[key] = c }
      else if ((FLAGS as readonly string[]).includes(key)) { if (typeof value === 'boolean') out[key] = value }
      else if (key === 'size') { if (typeof value === 'number' && value > 0 && value <= 400) out[key] = value }
      else if (key === 'align') { if ((ALIGN as readonly unknown[]).includes(value)) out[key] = value }
      else if (key === 'valign') { if ((VALIGN as readonly unknown[]).includes(value)) out[key] = value }
      else if (key === 'numFmt') { if (typeof value === 'string' && value !== '' && value.length <= 120) out[key] = value }
    }
    if (src.border !== undefined) for (const side of SIDES) put(side, src.border)
    for (const key of KEYS) if (src[key] !== undefined) put(key, src[key])
    return [out as StyleEntry]
  })
}

/** The style of each cell that has one, by A1 reference. */
export function stylesByCell(entries: readonly StyleEntry[]): Map<string, CellStyle> {
  const out = new Map<string, CellStyle>()
  for (const { range, border: _border, ...style } of entries) {
    const r = parseRange(range)
    if (r === null) continue
    for (let row = r.r1; row <= r.r2; row++) {
      for (let col = r.c1; col <= r.c2; col++) {
        const ref = refOf(row, col)
        const cell: Record<string, unknown> = { ...out.get(ref) }
        for (const [key, value] of Object.entries(style)) {
          if (value === null || value === false) delete cell[key]
          else cell[key] = value
        }
        if (Object.keys(cell).length === 0) out.delete(ref)
        else out.set(ref, cell as CellStyle)
      }
    }
  }
  return out
}

/** Cells of the same style as few rectangles, in a fixed order, so the same formatting is always the same text. */
export function compactStyles(cells: ReadonlyMap<string, CellStyle>): StyleEntry[] {
  const at = [...cells].map(([ref, style]) => {
    const p = parseRange(ref)!
    const fixed: Record<string, unknown> = {}
    for (const key of KEYS) if (style[key] !== undefined) fixed[key] = style[key]
    return { row: p.r1, col: p.c1, key: JSON.stringify(fixed) }
  }).sort((a, b) => a.row - b.row || a.col - b.col)
  const runs: { r1: number; r2: number; c1: number; c2: number; key: string }[] = []
  for (const cell of at) {
    const last = runs.at(-1)
    if (last && last.r1 === cell.row && last.c2 + 1 === cell.col && last.key === cell.key) last.c2 = cell.col
    else runs.push({ r1: cell.row, r2: cell.row, c1: cell.col, c2: cell.col, key: cell.key })
  }
  const boxes: typeof runs = []
  const open = new Map<string, (typeof runs)[number]>()
  for (const run of runs) {
    const id = `${String(run.c1)}:${String(run.c2)}:${run.key}`
    const above = open.get(id)
    if (above && above.r2 + 1 === run.r1) above.r2 = run.r1
    else { boxes.push(run); open.set(id, run) }
  }
  return boxes.map((b) => ({ range: b.r1 === b.r2 && b.c1 === b.c2 ? refOf(b.r1, b.c1) : `${refOf(b.r1, b.c1)}:${refOf(b.r2, b.c2)}`, ...(JSON.parse(b.key) as CellStyle) }))
}

// ---- Univer -----------------------------------------------------------------------------------------------------

type UniverBorder = { s?: number; cl?: { rgb?: string | null } | null } | null
interface UniverStyle {
  bg?: { rgb?: string | null } | null
  cl?: { rgb?: string | null } | null
  it?: number
  ul?: { s?: number } | null
  st?: { s?: number } | null
  fs?: number
  ht?: number | null
  vt?: number | null
  tb?: number | null
  n?: { pattern?: string } | null
  bd?: { t?: UniverBorder; b?: UniverBorder; l?: UniverBorder; r?: UniverBorder } | null
}

const UNIVER_SIDES = { bt: 't', bb: 'b', bl: 'l', br: 'r' } as const

export function toUniverStyle(style: CellStyle): UniverStyle {
  const out: UniverStyle = {}
  if (style.bg) out.bg = { rgb: style.bg }
  if (style.color) out.cl = { rgb: style.color }
  if (style.italic) out.it = 1
  if (style.underline) out.ul = { s: 1 }
  if (style.strike) out.st = { s: 1 }
  if (style.size) out.fs = style.size
  if (style.align) out.ht = ALIGN.indexOf(style.align) + 1
  if (style.valign) out.vt = VALIGN.indexOf(style.valign) + 1
  if (style.wrap) out.tb = 3
  if (style.numFmt) out.n = { pattern: style.numFmt }
  for (const side of SIDES) {
    const color = style[side]
    if (color) (out.bd ??= {})[UNIVER_SIDES[side]] = { s: 1, cl: { rgb: color } }
  }
  return out
}

export function fromUniverStyle(raw: unknown): CellStyle {
  const s = raw as UniverStyle | null | undefined
  const out: CellStyle = {}
  if (!s) return out
  const bg = hexColor(s.bg?.rgb)
  if (bg) out.bg = bg
  const color = hexColor(s.cl?.rgb)
  // Univer stamps its default text colour on typed cells; kept, it would be dark on dark in dark mode.
  if (color && color !== '#1b1c1f' && color !== '#000000') out.color = color
  if (s.it === 1) out.italic = true
  if (s.ul?.s === 1) out.underline = true
  if (s.st?.s === 1) out.strike = true
  if (typeof s.fs === 'number' && s.fs > 0 && s.fs !== 11) out.size = s.fs
  const align = s.ht ? ALIGN[s.ht - 1] : undefined
  if (align) out.align = align
  const valign = s.vt ? VALIGN[s.vt - 1] : undefined
  if (valign) out.valign = valign
  if (s.tb === 3) out.wrap = true
  if (s.n?.pattern && s.n.pattern !== 'General') out.numFmt = s.n.pattern
  for (const side of SIDES) {
    const b = s.bd?.[UNIVER_SIDES[side]]
    if (b && b.s !== 0) out[side] = hexColor(b.cl?.rgb) ?? '#000000'
  }
  return out
}

// ---- Excel (exceljs) --------------------------------------------------------------------------------------------

const EXCEL_SIDES = { bt: 'top', bb: 'bottom', bl: 'left', br: 'right' } as const
type Argb = { argb?: string } | undefined
interface ExcelCell {
  font?: { bold?: boolean; italic?: boolean; underline?: unknown; strike?: boolean; size?: number; color?: Argb }
  fill?: unknown
  alignment?: { horizontal?: string; vertical?: string; wrapText?: boolean }
  numFmt?: string
  border?: Partial<Record<'top' | 'bottom' | 'left' | 'right', { style?: string; color?: Argb }>>
}

const argb = (hex: string) => ({ argb: `FF${hex.slice(1).toUpperCase()}` })
const fromArgb = (color: Argb): string | null => (color?.argb && /^[0-9a-f]{8}$/iu.test(color.argb) ? `#${color.argb.slice(2).toLowerCase()}` : null)

/** Puts a style on an exceljs cell, keeping what its font already has (bold). */
export function toExcelStyle(cell: ExcelCell, style: CellStyle): void {
  const font = { ...cell.font, ...(style.color ? { color: argb(style.color) } : {}), ...(style.italic ? { italic: true } : {}), ...(style.underline ? { underline: true } : {}), ...(style.strike ? { strike: true } : {}), ...(style.size ? { size: style.size } : {}) }
  if (Object.keys(font).length > 0) cell.font = font
  if (style.bg) cell.fill = { type: 'pattern', pattern: 'solid', fgColor: argb(style.bg) }
  if (style.align || style.valign || style.wrap) cell.alignment = { ...(style.align ? { horizontal: style.align } : {}), ...(style.valign ? { vertical: style.valign } : {}), ...(style.wrap ? { wrapText: true } : {}) }
  if (style.numFmt) cell.numFmt = style.numFmt
  const border: NonNullable<ExcelCell['border']> = {}
  for (const side of SIDES) {
    const color = style[side]
    if (color) border[EXCEL_SIDES[side]] = { style: 'thin', color: argb(color) }
  }
  if (Object.keys(border).length > 0) cell.border = border
}

/** The style of an exceljs cell (theme colours are not resolved). */
export function fromExcelStyle(cell: ExcelCell): CellStyle {
  const out: CellStyle = {}
  const fill = cell.fill as { type?: string; pattern?: string; fgColor?: Argb } | undefined
  const bg = fill?.type === 'pattern' && fill.pattern === 'solid' ? fromArgb(fill.fgColor) : null
  if (bg) out.bg = bg
  const color = fromArgb(cell.font?.color)
  if (color && color !== '#000000') out.color = color
  if (cell.font?.italic) out.italic = true
  if (cell.font?.underline) out.underline = true
  if (cell.font?.strike) out.strike = true
  const h = cell.alignment?.horizontal
  if ((ALIGN as readonly unknown[]).includes(h)) out.align = h as CellStyle['align'] & string
  const v = cell.alignment?.vertical
  if ((VALIGN as readonly unknown[]).includes(v) && v !== 'bottom') out.valign = v as CellStyle['valign'] & string
  if (cell.alignment?.wrapText) out.wrap = true
  if (cell.numFmt && cell.numFmt !== 'General') out.numFmt = cell.numFmt
  for (const side of SIDES) {
    const b = cell.border?.[EXCEL_SIDES[side]]
    if (b?.style) out[side] = fromArgb(b.color) ?? '#000000'
  }
  return out
}
