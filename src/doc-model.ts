/**
 * A document app (`kind: 'doc'`) is stored as a Univer document: `{ body, tableSource }`. The agent never sees that or
 * HTML: it writes Markdown, reads the document as numbered blocks and changes it with block operations (`edit_doc`).
 * Documents stored as HTML before this are converted when read (`storedDoc`).
 */

import { createHash, randomBytes } from 'node:crypto'
import { parseHTML } from 'linkedom'
import { Marked } from 'marked'

interface TextStyle { bl?: number; it?: number; ul?: { s: number }; st?: { s: number }; ff?: string; fs?: number; cl?: { rgb?: string | null }; bg?: { rgb?: string | null }; va?: number }
interface Paragraph { startIndex: number; paragraphId?: string; paragraphStyle?: { namedStyleType?: number; headingId?: string; horizontalAlign?: number; borderBottom?: object }; bullet?: { listId: string; listType: string; nestingLevel: number } }
interface Body {
  dataStream: string
  paragraphs: Paragraph[]
  sectionBreaks: { startIndex: number; sectionId?: string }[]
  textRuns: { st: number; ed: number; ts?: TextStyle }[]
  customRanges: { startIndex: number; endIndex: number; rangeId: string; rangeType: number; properties?: { url?: string } }[]
  blockRanges: { blockId: string; blockType: string; startIndex: number; endIndex: number }[]
  tables: { startIndex: number; endIndex: number; tableId: string }[]
}
export interface Doc { body: Body; tableSource: Record<string, unknown> }

/** Thrown for a document edit that cannot be made; the message is what the model reads. */
export class DocError extends Error {}

const MONO = 'Courier New'
const HEADER_BG = '#f4f4f4'
const HEADING_1 = 4
const SAFE_URL = /^(https?:|mailto:|tel:|[/#])/iu
const marked = new Marked({ gfm: true, async: false })

const emptyBody = (): Body => ({ dataStream: '', paragraphs: [], sectionBreaks: [], textRuns: [], customRanges: [], blockRanges: [], tables: [] })

interface El { nodeType: number; textContent: string | null; childNodes: ArrayLike<El>; children: ArrayLike<El>; tagName: string; getAttribute: (name: string) => string | null; querySelectorAll: (selector: string) => ArrayLike<El> }
const kids = (list: ArrayLike<El>): El[] => Array.from(list)

/** HTML (what Markdown renders to, or a document stored before this) as a document. Ids start with `prefix`. */
export function htmlToDoc(html: string, prefix = createHash('sha1').update(html).digest('hex').slice(0, 8)): Doc {
  const body = emptyBody()
  const tableSource: Record<string, unknown> = {}
  let counter = 0
  const id = (): string => `${prefix}-${String(++counter)}`
  const put = (s: string) => { body.dataStream += s }
  const at = () => body.dataStream.length

  const inline = (node: El, style: TextStyle) => {
    if (node.nodeType === 3) {
      const text = (node.textContent ?? '').replace(/[\r\n\t]+/gu, ' ')
      if (text === '') return
      const st = at()
      put(text)
      if (Object.keys(style).length > 0) body.textRuns.push({ st, ed: at(), ts: { ...style } })
      return
    }
    if (node.nodeType !== 1) return
    const tag = node.tagName
    if (tag === 'SCRIPT' || tag === 'STYLE') return
    const next: TextStyle = { ...style }
    if (tag === 'STRONG' || tag === 'B') next.bl = 1
    if (tag === 'EM' || tag === 'I') next.it = 1
    if (tag === 'U') next.ul = { s: 1 }
    if (tag === 'S' || tag === 'DEL') next.st = { s: 1 }
    if (tag === 'CODE') next.ff = MONO
    if (tag === 'SUB') next.va = 2
    if (tag === 'SUP') next.va = 3
    const st = at()
    for (const child of kids(node.childNodes)) inline(child, next)
    const url = tag === 'A' ? node.getAttribute('href') ?? '' : ''
    if (url !== '' && SAFE_URL.test(url) && at() > st) body.customRanges.push({ startIndex: st, endIndex: at() - 1, rangeId: id(), rangeType: 0, properties: { url } })
  }

  const paragraph = (nodes: El[], extra: Omit<Paragraph, 'startIndex' | 'paragraphId'> = {}) => {
    for (const node of nodes) inline(node, {})
    body.paragraphs.push({ startIndex: at(), paragraphId: id(), ...extra })
    put('\r')
  }

  const list = (el: El, depth: number) => {
    const listId = id()
    const bullet = { listId, listType: el.tagName === 'OL' ? 'ORDER_LIST' : 'BULLET_LIST', nestingLevel: depth }
    for (const li of kids(el.children)) {
      // A tight Markdown list has its text straight in the item; a loose one has paragraphs.
      let loose: El[] = []
      const flush = () => {
        if (loose.some(n => n.nodeType === 1 || (n.textContent ?? '').trim() !== '')) paragraph(loose, { bullet })
        loose = []
      }
      for (const child of kids(li.childNodes)) {
        const tag = child.nodeType === 1 ? child.tagName : ''
        if (tag === 'UL' || tag === 'OL') { flush(); list(child, depth + 1) }
        else if (tag === 'P') { flush(); paragraph(kids(child.childNodes), { bullet }) }
        else if (tag !== 'INPUT') loose.push(child)
      }
      flush()
    }
  }

  const range = (blockType: string, inside: () => void) => {
    const startIndex = at()
    put('\x10')
    inside()
    body.blockRanges.push({ blockId: id(), blockType, startIndex, endIndex: at() })
    put('\x11')
  }

  const table = (el: El) => {
    const startIndex = at()
    const rows = kids(el.querySelectorAll('tr'))
    const columns = Math.max(1, ...rows.map(tr => tr.children.length))
    put('\x1a')
    for (const tr of rows) {
      put('\x1b')
      for (const cell of kids(tr.children)) {
        put('\x1c')
        const inner = kids(cell.children).filter(child => child.tagName === 'P')
        if (inner.length === 0) paragraph(kids(cell.childNodes))
        else for (const p of inner) paragraph(kids(p.childNodes))
        body.sectionBreaks.push({ startIndex: at(), sectionId: id() })
        put('\n\x1d')
      }
      put('\x0e')
    }
    put('\x0f')
    const tableId = id()
    body.tables.push({ startIndex, endIndex: at(), tableId })
    const margin = { start: { v: 10 }, end: { v: 10 }, top: { v: 5 }, bottom: { v: 5 } }
    const width = 660
    tableSource[tableId] = {
      tableId, align: 0, indent: { v: 0 }, textWrap: 0,
      position: { positionH: { relativeFrom: 0, posOffset: 0 }, positionV: { relativeFrom: 0, posOffset: 0 } },
      dist: { distB: 0, distL: 0, distR: 0, distT: 0 }, cellMargin: margin,
      size: { type: 1, width: { v: width } },
      tableColumns: Array.from({ length: columns }, () => ({ size: { type: 1, width: { v: width / columns } } })),
      tableRows: rows.map(tr => ({ trHeight: { val: { v: 30 }, hRule: 0 }, tableCells: kids(tr.children).map(cell => ({ margin, ...(cell.tagName === 'TH' ? { backgroundColor: { rgb: HEADER_BG } } : {}) })) })),
    }
  }

  const block = (el: El) => {
    const tag = el.tagName
    const heading = /^H([1-6])$/u.exec(tag)
    if (heading) paragraph(kids(el.childNodes), { paragraphStyle: { namedStyleType: HEADING_1 + Math.min(Number(heading[1]), 4) - 1, headingId: id() } })
    else if (tag === 'UL' || tag === 'OL') list(el, 0)
    else if (tag === 'TABLE') table(el)
    else if (tag === 'BLOCKQUOTE') range('quote', () => { for (const child of kids(el.children)) block(child) })
    else if (tag === 'PRE') range('code', () => {
      for (const line of (el.textContent ?? '').replace(/\n$/u, '').split('\n')) {
        put(line)
        body.paragraphs.push({ startIndex: at(), paragraphId: id() })
        put('\r')
      }
    })
    else if (tag === 'HR') paragraph([], { paragraphStyle: { borderBottom: { padding: 0, color: { rgb: '#cccccc' }, width: 1, dashStyle: 0 } } })
    else if (tag !== 'SCRIPT' && tag !== 'STYLE') paragraph(kids(el.childNodes))
  }

  const { document } = parseHTML(`<!doctype html><html><body>${html}</body></html>`)
  for (const node of kids((document.body as unknown as El).childNodes)) {
    if (node.nodeType === 1) block(node)
    else if (node.nodeType === 3 && (node.textContent ?? '').trim() !== '') paragraph([node])
  }
  if (!body.dataStream.endsWith('\r')) paragraph([])
  body.sectionBreaks.push({ startIndex: at(), sectionId: id() })
  put('\n')
  return { body, tableSource }
}

export const markdownToDoc = (markdown: string, prefix?: string): Doc => htmlToDoc(marked.parse(markdown) as string, prefix)

/**
 * @param stored - a doc app's stored content: a document as JSON, or HTML from before documents were stored this way.
 */
export function parseStoredDoc(stored: string): Doc {
  if (stored.trimStart().startsWith('{')) {
    try {
      const value = JSON.parse(stored) as { body?: Partial<Body>; tableSource?: Record<string, unknown> }
      if (typeof value.body?.dataStream === 'string') return { body: { ...emptyBody(), ...value.body }, tableSource: value.tableSource ?? {} }
    } catch { /* not JSON: read as text below */ }
  }
  return stored.trimStart().startsWith('<') ? htmlToDoc(stored) : markdownToDoc(stored)
}

export const storedDoc = (stored: string): string => JSON.stringify(parseStoredDoc(stored))

export function isBlankDoc(stored: string): boolean {
  // eslint-disable-next-line no-control-regex
  return parseStoredDoc(stored).body.dataStream.replace(/[\s\x00-\x1f]/gu, '') === ''
}

/** Where each top-level block sits in the stream: a paragraph, a run of list items, a table, a quote or a code block. */
function spans(body: Body): { from: number; to: number }[] {
  const stream = body.dataStream
  const ranges = new Map(body.blockRanges.map(r => [r.startIndex, r]))
  const tables = new Map(body.tables.map(t => [t.startIndex, t]))
  const bullets = new Set(body.paragraphs.filter(p => p.bullet !== undefined).map(p => p.startIndex))
  const out: { from: number; to: number; list: boolean }[] = []
  let start = 0
  for (let i = 0; i < stream.length; i++) {
    const range = stream[i] === '\x10' ? ranges.get(i) : undefined
    const table = stream[i] === '\x1a' ? tables.get(i) : undefined
    if (range !== undefined || table !== undefined) {
      const to = range !== undefined ? range.endIndex + 1 : table!.endIndex
      out.push({ from: i, to, list: false })
      i = to - 1
      start = to
    } else if (stream[i] === '\r') {
      const list = bullets.has(i)
      const last = out.at(-1)
      if (list && last?.list === true && last.to === start) last.to = i + 1
      else out.push({ from: start, to: i + 1, list })
      start = i + 1
    }
  }
  // The empty paragraph kept after a closing table, quote or code block is not one of the person's blocks.
  if (out.length > 1 && stream.length >= 3 && /[\x0f\x11]\r\n$/u.test(stream)) out.pop() // eslint-disable-line no-control-regex
  return out
}

/** One block as a document of its own, indexes counted from its start. */
function slice(doc: Doc, from: number, to: number): Doc {
  const { body } = doc
  const inside = (i: number) => i >= from && i < to
  const tables = body.tables.filter(t => inside(t.startIndex))
  return {
    body: {
      dataStream: body.dataStream.slice(from, to),
      paragraphs: body.paragraphs.filter(p => inside(p.startIndex)).map(p => ({ ...p, startIndex: p.startIndex - from })),
      sectionBreaks: body.sectionBreaks.filter(s => inside(s.startIndex)).map(s => ({ ...s, startIndex: s.startIndex - from })),
      textRuns: body.textRuns.filter(r => r.ed > from && r.st < to).map(r => ({ ...r, st: Math.max(r.st, from) - from, ed: Math.min(r.ed, to) - from })),
      customRanges: body.customRanges.filter(r => inside(r.startIndex)).map(r => ({ ...r, startIndex: r.startIndex - from, endIndex: r.endIndex - from })),
      blockRanges: body.blockRanges.filter(r => inside(r.startIndex)).map(r => ({ ...r, startIndex: r.startIndex - from, endIndex: r.endIndex - from })),
      tables: tables.map(t => ({ ...t, startIndex: t.startIndex - from, endIndex: t.endIndex - from })),
    },
    tableSource: Object.fromEntries(tables.map(t => [t.tableId, doc.tableSource[t.tableId]])),
  }
}

function join(blocks: readonly Doc[]): Doc {
  const body = emptyBody()
  const tableSource: Record<string, unknown> = {}
  for (const block of blocks) {
    const at = body.dataStream.length
    const b = block.body
    body.dataStream += b.dataStream
    body.paragraphs.push(...b.paragraphs.map(p => ({ ...p, startIndex: p.startIndex + at })))
    body.sectionBreaks.push(...b.sectionBreaks.map(s => ({ ...s, startIndex: s.startIndex + at })))
    body.textRuns.push(...b.textRuns.map(r => ({ ...r, st: r.st + at, ed: r.ed + at })))
    body.customRanges.push(...b.customRanges.map(r => ({ ...r, startIndex: r.startIndex + at, endIndex: r.endIndex + at })))
    body.blockRanges.push(...b.blockRanges.map(r => ({ ...r, startIndex: r.startIndex + at, endIndex: r.endIndex + at })))
    body.tables.push(...b.tables.map(t => ({ ...t, startIndex: t.startIndex + at, endIndex: t.endIndex + at })))
    Object.assign(tableSource, block.tableSource)
  }
  if (!body.dataStream.endsWith('\r')) {
    body.paragraphs.push({ startIndex: body.dataStream.length, paragraphId: `p-${randomBytes(4).toString('hex')}` })
    body.dataStream += '\r'
  }
  body.sectionBreaks.push({ startIndex: body.dataStream.length, sectionId: `s-${randomBytes(4).toString('hex')}` })
  body.dataStream += '\n'
  return { body, tableSource }
}

function blockToMarkdown(block: Doc): string {
  const { body } = block
  const stream = body.dataStream
  const text = (from: number, to: number): string => {
    const cuts = new Set([from, to])
    for (const r of body.textRuns) for (const i of [r.st, r.ed]) if (i > from && i < to) cuts.add(i)
    for (const l of body.customRanges) for (const i of [l.startIndex, l.endIndex + 1]) if (i > from && i < to) cuts.add(i)
    const points = [...cuts].sort((a, b) => a - b)
    let out = ''
    for (let k = 0; k + 1 < points.length; k++) {
      const a = points[k]!
      // eslint-disable-next-line no-control-regex
      let piece = stream.slice(a, points[k + 1]).replace(/[\x00-\x1f]/gu, '')
      if (piece === '') continue
      const ts = body.textRuns.find(r => r.st <= a && r.ed > a)?.ts ?? {}
      if (ts.ff === MONO) piece = `\`${piece}\``
      if (ts.st?.s === 1) piece = `~~${piece}~~`
      if (ts.it === 1) piece = `*${piece}*`
      if (ts.bl === 1) piece = `**${piece}**`
      const url = body.customRanges.find(l => l.rangeType === 0 && l.startIndex <= a && l.endIndex >= a)?.properties?.url
      out += url === undefined ? piece : `[${piece}](${url})`
    }
    return out
  }
  const paragraphs = [...body.paragraphs].sort((a, b) => a.startIndex - b.startIndex)
  const lines = (): { p: Paragraph; text: string }[] => {
    let start = 0
    return paragraphs.map((p) => {
      let from = start
      // eslint-disable-next-line no-control-regex
      while (from < p.startIndex && /[\x0e-\x1d\n]/u.test(stream[from]!)) from++
      start = p.startIndex + 1
      return { p, text: text(from, p.startIndex) }
    })
  }
  const kind = body.blockRanges[0]?.startIndex === 0 ? body.blockRanges[0].blockType : undefined
  if (kind === 'code') return `\`\`\`\n${stream.slice(1, body.blockRanges[0]!.endIndex).replace(/\r$/u, '').replace(/\r/gu, '\n')}\n\`\`\``
  if (body.tables[0]?.startIndex === 0) {
    const rows: string[][] = []
    let cellStart = 0
    for (let i = 0; i < stream.length; i++) {
      if (stream[i] === '\x1b') rows.push([])
      else if (stream[i] === '\x1c') cellStart = i + 1
      else if (stream[i] === '\x1d') rows.at(-1)!.push(text(cellStart, i).replace(/\|/gu, '\\|'))
    }
    const width = Math.max(1, ...rows.map(r => r.length))
    const line = (cells: string[]) => `| ${Array.from({ length: width }, (_, i) => cells[i] ?? '').join(' | ')} |`
    return [line(rows[0] ?? []), line(Array.from({ length: width }, () => '---')), ...rows.slice(1).map(line)].join('\n')
  }
  const all = lines().map(({ p, text: t }) => {
    if (p.bullet !== undefined) return `${'   '.repeat(p.bullet.nestingLevel)}${p.bullet.listType.startsWith('ORDER') ? '1.' : '-'} ${t}`
    const level = (p.paragraphStyle?.namedStyleType ?? 0) - HEADING_1 + 1
    if (level >= 1 && level <= 5) return `${'#'.repeat(level)} ${t}`
    if (p.paragraphStyle?.borderBottom !== undefined && t === '') return '---'
    return t
  })
  return kind === 'quote' ? all.map(line => `> ${line}`).join('\n') : all.join('\n')
}

/** The document as the agent reads it: each block in Markdown, after its number. */
export function docBlocks(doc: Doc): string {
  return spans(doc.body).map(({ from, to }, i) => `[${String(i + 1)}] ${blockToMarkdown(slice(doc, from, to))}`).join('\n\n')
}

export const DOC_OPS = ['replace', 'insert', 'delete'] as const

/**
 * Change a document by blocks. Every operation names blocks by their number before the call; blocks no operation
 * names keep their content and formatting exactly.
 * @throws DocError - with a message for the model.
 */
export function editDoc(doc: Doc, ops: unknown): Doc {
  if (!Array.isArray(ops) || ops.length === 0) throw new DocError('ops is required: a list such as [{"op":"replace","from":3,"markdown":"New text"}]')
  const blocks = spans(doc.body).map(({ from, to }) => slice(doc, from, to))
  const n = blocks.length
  const removed = new Set<number>()
  /** New blocks to place after block k (0: before the first). */
  const added = new Map<number, Doc[]>()
  const written = (markdown: unknown, at: number): Doc[] => {
    if (typeof markdown !== 'string' || markdown.trim() === '') throw new DocError(`ops[${String(at)}]: markdown is required`)
    const made = markdownToDoc(markdown, randomBytes(4).toString('hex'))
    return spans(made.body).map(({ from, to }) => slice(made, from, to))
  }
  const number = (value: unknown, at: number, name: string, min: number): number => {
    if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > n) throw new DocError(`ops[${String(at)}]: ${name} must be a block number from ${String(min)} to ${String(n)}`)
    return value
  }
  ops.forEach((raw: unknown, at) => {
    const { op, from, to, after, markdown } = (raw ?? {}) as { op?: unknown; from?: unknown; to?: unknown; after?: unknown; markdown?: unknown }
    if (op === 'insert') {
      const k = number(after ?? n, at, 'after', 0)
      added.set(k, [...added.get(k) ?? [], ...written(markdown, at)])
    } else if (op === 'replace' || op === 'delete') {
      const a = number(from, at, 'from', 1)
      const b = to === undefined || to === null ? a : number(to, at, 'to', a)
      for (let k = a; k <= b; k++) {
        if (removed.has(k)) throw new DocError(`ops[${String(at)}]: block ${String(k)} is already replaced or deleted by an earlier operation`)
        removed.add(k)
      }
      if (op === 'replace') added.set(a - 1, [...added.get(a - 1) ?? [], ...written(markdown, at)])
    } else throw new DocError(`ops[${String(at)}]: op must be one of ${DOC_OPS.join(', ')}`)
  })
  const out: Doc[] = [...added.get(0) ?? []]
  blocks.forEach((block, i) => {
    if (!removed.has(i + 1)) out.push(block)
    out.push(...added.get(i + 1) ?? [])
  })
  return join(out)
}
