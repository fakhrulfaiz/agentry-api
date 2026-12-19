/**
 * Editable slides (`kind: 'deck'`) are stored as a Univer slide deck (JSON). Like a document, the agent never sees
 * that: it writes Markdown (slides separated by `---`), reads the slides numbered and changes them with `edit_doc`.
 */

import { randomBytes } from 'node:crypto'
import { DocError, markdownToDoc, type Doc } from './doc-model.ts'

interface Element {
  id: string
  zIndex: number
  left: number
  top: number
  width: number
  height: number
  title: string
  description: string
  type: number
  richText?: { text?: string; rich?: { body: Doc['body'] } & Record<string, unknown> }
}
interface Page { id: string; pageElements: Record<string, Element> }
export interface Deck {
  id: string
  title: string
  pageSize: { width: number; height: number }
  body: { pageOrder: string[]; pages: Record<string, Page & Record<string, unknown>> }
}

const WIDTH = 960
const LEFT = 72
const INK = 'rgb(30,30,30)'

function textBox(markdown: string, box: { top: number; height: number; fs: number; zIndex: number }): Element {
  const id = `text-${randomBytes(4).toString('hex')}`
  const { body } = markdownToDoc(markdown, id)
  const width = WIDTH - LEFT * 2
  // A heading's size comes from the box, like the rest of its text.
  for (const paragraph of body.paragraphs) delete paragraph.paragraphStyle
  const end = body.dataStream.length - 1
  const cuts = [...new Set([0, end, ...body.textRuns.flatMap(run => [run.st, run.ed])])].filter(i => i <= end).sort((a, b) => a - b)
  const textRuns = cuts.slice(1).map((ed, i) => {
    const st = cuts[i]!
    const own = body.textRuns.find(run => run.st <= st && run.ed >= ed)?.ts
    return { st, ed, ts: { ...own, fs: box.fs, cl: { rgb: INK } } }
  })
  return {
    id, zIndex: box.zIndex, left: LEFT, top: box.top, width, height: box.height, title: '', description: '', type: 2,
    richText: { rich: { id, body: { ...body, textRuns }, documentStyle: { pageSize: { width, height: box.height }, marginTop: 0, marginBottom: 0, marginLeft: 0, marginRight: 0 } } },
  }
}

function makePage(markdown: string): Page & Record<string, unknown> {
  const id = `slide-${randomBytes(4).toString('hex')}`
  const lines = markdown.trim().split('\n')
  const heading = /^#{1,6}\s+(.*)$/u.exec(lines[0] ?? '')
  const title = heading ? heading[1]! : ''
  const rest = (heading ? lines.slice(1) : lines).join('\n').trim()
  const elements: Element[] = []
  const rows = rest.split('\n').filter(line => line.trim() !== '').length
  const cover = rest === '' || (rows <= 2 && !/^\s*([-*+]|\d+\.)\s/mu.test(rest))
  if (title !== '') elements.push(textBox(title, cover ? { top: 180, height: 120, fs: 40, zIndex: 1 } : { top: 48, height: 72, fs: 30, zIndex: 1 }))
  if (rest !== '') elements.push(textBox(rest, cover ? { top: 320, height: 100, fs: 20, zIndex: 2 } : { top: 148, height: 350, fs: rows > 9 ? 13 : rows > 6 ? 16 : 20, zIndex: 2 }))
  return { id, pageType: 0, zIndex: 1, title: '', description: '', pageBackgroundFill: { rgb: 'rgb(255,255,255)' }, pageElements: Object.fromEntries(elements.map(e => [e.id, e])) }
}

function pagesOf(markdown: string): (Page & Record<string, unknown>)[] {
  return markdown.split(/^\s*---\s*$/mu).filter(part => part.trim() !== '').map(makePage)
}

function withPages(pages: readonly (Page & Record<string, unknown>)[]): Deck {
  const all = pages.length > 0 ? pages : [makePage('')]
  return { id: 'deck', title: '', pageSize: { width: WIDTH, height: 540 }, body: { pageOrder: all.map(p => p.id), pages: Object.fromEntries(all.map(p => [p.id, p])) } }
}

/** @param stored - a deck as JSON, or the agent's Markdown. */
export function parseStoredDeck(stored: string): Deck {
  if (stored.trimStart().startsWith('{')) {
    try {
      const value = JSON.parse(stored) as Partial<Deck>
      if (Array.isArray(value.body?.pageOrder) && typeof value.body?.pages === 'object') return value as Deck
    } catch { /* not JSON: read as Markdown below */ }
  }
  return withPages(pagesOf(stored))
}

export const storedDeck = (stored: string): string => JSON.stringify(parseStoredDeck(stored))

function slideText(page: Page | undefined): string {
  const elements = Object.values(page?.pageElements ?? {}).sort((a, b) => a.top - b.top || a.left - b.left)
  return elements.map((element) => {
    const body = element.richText?.rich?.body
    if (body === undefined) return element.richText?.text ?? '(a shape or picture)'
    let start = 0
    return (body.paragraphs ?? []).map((paragraph) => {
      const text = body.dataStream.slice(start, paragraph.startIndex)
      start = paragraph.startIndex + 1
      return paragraph.bullet === undefined ? text : `${paragraph.bullet.listType.startsWith('ORDER') ? '1.' : '-'} ${text}`
    }).join('\n')
  }).filter(text => text.trim() !== '').join('\n')
}

/** The slides as the agent reads them: each one's text, after its number. */
export function deckSlides(deck: Deck): string {
  return deck.body.pageOrder.map((id, i) => `[${String(i + 1)}] ${slideText(deck.body.pages[id])}`).join('\n\n')
}

export function isBlankDeck(stored: string): boolean {
  const deck = parseStoredDeck(stored)
  const text = deck.body.pageOrder.map(id => slideText(deck.body.pages[id])).join('').trim()
  return text === '' || text === 'Click twice to write a title'
}

/**
 * Change a deck by slide numbers, with the operations of `edit_doc`. Slides no operation names keep their layout
 * exactly; a replaced slide is laid out again from its Markdown.
 * @throws DocError - with a message for the model.
 */
export function editDeck(deck: Deck, ops: unknown): Deck {
  if (!Array.isArray(ops) || ops.length === 0) throw new DocError('ops is required: a list such as [{"op":"replace","from":3,"markdown":"# Title\\n- point"}]')
  const slides = deck.body.pageOrder.map(id => deck.body.pages[id]!)
  const n = slides.length
  const removed = new Set<number>()
  const added = new Map<number, (Page & Record<string, unknown>)[]>()
  const written = (markdown: unknown, at: number) => {
    if (typeof markdown !== 'string' || markdown.trim() === '') throw new DocError(`ops[${String(at)}]: markdown is required`)
    return pagesOf(markdown)
  }
  const number = (value: unknown, at: number, name: string, min: number): number => {
    if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > n) throw new DocError(`ops[${String(at)}]: ${name} must be a slide number from ${String(min)} to ${String(n)}`)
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
        if (removed.has(k)) throw new DocError(`ops[${String(at)}]: slide ${String(k)} is already replaced or deleted by an earlier operation`)
        removed.add(k)
      }
      if (op === 'replace') added.set(a - 1, [...added.get(a - 1) ?? [], ...written(markdown, at)])
    } else throw new DocError(`ops[${String(at)}]: op must be one of replace, insert, delete`)
  })
  const out = [...added.get(0) ?? []]
  slides.forEach((slide, i) => {
    if (!removed.has(i + 1)) out.push(slide)
    out.push(...added.get(i + 1) ?? [])
  })
  return { ...withPages(out), id: deck.id, title: deck.title, pageSize: deck.pageSize }
}
