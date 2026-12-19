/**
 * Runs code the agent wrote against one sheet, document or deck, on headless Univer. Meant for a throwaway container
 * with no network: reads `{ kind, content, code }` from the first argument's file and writes
 * `{ ok, content, result, logs }` or `{ ok: false, error, logs }` to the second. `content` is Agentry's stored JSON of
 * that kind, both ways. `sheet.ts`, `sheet-style.ts` and `sheet-extras.ts` are copies of the web app's mapping.
 */
import { spawnSync } from 'node:child_process'
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { format } from 'node:util'
import { LocaleType, Univer, UniverInstanceType } from '@univerjs/core'
import { FUniver } from '@univerjs/core/facade'
import { UniverDataValidationPlugin } from '@univerjs/data-validation'
import { UniverDocsPlugin } from '@univerjs/docs'
import '@univerjs/docs/facade'
import { UniverFormulaEnginePlugin } from '@univerjs/engine-formula'
import { UniverRenderEnginePlugin } from '@univerjs/engine-render'
import { UniverSheetsPlugin } from '@univerjs/sheets'
import { UniverSheetsConditionalFormattingPlugin } from '@univerjs/sheets-conditional-formatting'
import { UniverSheetsDataValidationPlugin } from '@univerjs/sheets-data-validation'
import { UniverSheetsFilterPlugin } from '@univerjs/sheets-filter'
import { UniverSheetsFormulaPlugin } from '@univerjs/sheets-formula'
import { UniverSheetsHyperLinkPlugin } from '@univerjs/sheets-hyper-link'
import { UniverSheetsNotePlugin } from '@univerjs/sheets-note'
import { UniverSheetsNumfmtPlugin } from '@univerjs/sheets-numfmt'
import { UniverSheetsSortPlugin } from '@univerjs/sheets-sort'
import '@univerjs/engine-formula/facade'
import '@univerjs/sheets/facade'
import '@univerjs/sheets-conditional-formatting/facade'
import '@univerjs/sheets-data-validation/facade'
import '@univerjs/sheets-filter/facade'
import '@univerjs/sheets-formula/facade'
import '@univerjs/sheets-hyper-link/facade'
import '@univerjs/sheets-note/facade'
import '@univerjs/sheets-numfmt/facade'
import '@univerjs/sheets-sort/facade'
import { fromUniver, parseWorkbook, stringifyWorkbook, toUniver, type UniverWorkbook, type Workbook } from './sheet'

const [input, output] = process.argv.slice(2) as [string, string]
const LOG_MAX = 8000
const logs: string[] = []
let logged = 0
const log = (...args: unknown[]) => {
  if (logged > LOG_MAX) return
  const line = format(...args)
  logged += line.length
  logs.push(line.slice(0, LOG_MAX))
}
const finish = (value: object): never => {
  writeFileSync(output, JSON.stringify({ ...value, logs }))
  process.exit(0)
}
const fail = (error: unknown): never => finish({ ok: false, error: error instanceof Error ? `${error.name}: ${error.message}` : String(error) })
process.on('uncaughtException', fail)
process.on('unhandledRejection', fail)

const given = JSON.parse(readFileSync(input, 'utf8')) as { kind: 'sheet' | 'doc' | 'deck' | 'python'; content: unknown; code: string }

// Univer writes its own notices to the console; only the code's output is reported.
const quiet = () => undefined
Object.assign(console, { log: quiet, info: quiet, warn: quiet, debug: quiet, error: quiet })

const univer = new Univer({ locale: LocaleType.EN_US, locales: { [LocaleType.EN_US]: {} } })
const plugins = given.kind === 'sheet' || given.kind === 'python'
  ? [UniverFormulaEnginePlugin, UniverSheetsPlugin, UniverSheetsFormulaPlugin, UniverSheetsNumfmtPlugin, UniverSheetsConditionalFormattingPlugin, UniverDataValidationPlugin, UniverSheetsDataValidationPlugin, UniverSheetsFilterPlugin, UniverSheetsHyperLinkPlugin, UniverSheetsNotePlugin, UniverSheetsSortPlugin]
  : [UniverRenderEnginePlugin, UniverDocsPlugin]
for (const plugin of plugins) univer.registerPlugin(plugin as never)
const api = FUniver.newAPI(univer) as any
const settle = () => new Promise((resolve) => setTimeout(resolve, 700))

interface Body { dataStream: string; paragraphs?: { paragraphId?: string }[] }
let units = 0
/** A stored body as a live Univer document. Univer finds paragraphs by id, and older bodies have none. */
function openBody(data: { body: Body } & Record<string, unknown>) {
  data.body.paragraphs?.forEach((paragraph, i) => { paragraph.paragraphId ||= `p${String(i)}-${String(units)}` })
  const id = `unit-${String(units++)}`
  univer.createUnit(UniverInstanceType.UNIVER_DOC, { documentStyle: {}, ...structuredClone(data), id } as never)
  return api.getDocument(id)
}

/** Replaces every `find` in a document, the new words keeping the style of the old. @returns how many. */
function replaceText(doc: any, find: string, replacement: string): number {
  let count = 0
  for (const paragraph of doc.getParagraphs()) {
    for (const range of paragraph.findAllText(find).reverse()) {
      const { startOffset } = range.getRange()
      const style = range.getCommonExplicitTextStyle()
      if (!range.setText(replacement)) continue
      if (replacement !== '' && Object.keys(style ?? {}).length > 0) doc.getTextRange(startOffset, startOffset + replacement.length).setTextStyle(style)
      count++
    }
  }
  return count
}

/** What the code gets, and how to read the changed content back afterwards. */
function prepare(): { scope: Record<string, unknown>; after: () => unknown } {
  if (given.kind === 'sheet') {
    const parsed = parseWorkbook(JSON.stringify(given.content))
    if (!parsed.ok) fail(parsed.error)
    const before = (parsed as { workbook: Workbook }).workbook
    const workbook = api.createWorkbook(toUniver(before))
    return {
      scope: { univerAPI: api, workbook, sheet: workbook.getActiveSheet(), calculate: settle },
      after: () => {
        const after = fromUniver(workbook.save() as UniverWorkbook)
        // Charts are Agentry's own, so Univer never sees them: each stays with the sheet of its name.
        for (const sheet of after.sheets) {
          const charts = before.sheets.find((s) => s.name === sheet.name)?.charts
          if (charts?.length) sheet.charts = charts
        }
        return JSON.parse(stringifyWorkbook(after))
      },
    }
  }
  if (given.kind === 'doc') {
    const stored = given.content as { body: Body; tableSource: Record<string, unknown> }
    const doc = openBody(stored as never)
    return {
      scope: { univerAPI: api, doc, replaceText },
      after: () => {
        const saved = doc.save()
        return { body: saved.body, tableSource: saved.tableSource ?? stored.tableSource }
      },
    }
  }
  type Rich = { body: Body } & Record<string, unknown>
  type Element = { richText?: { rich?: Rich } }
  type Page = { id: string; pageElements: Record<string, Element> }
  const deck = given.content as { body: { pageOrder: string[]; pages: Record<string, Page> } }
  const open = new Map<Element, any>()
  /** A text box's words as a Univer document; what the code does to it is written back. */
  const text = (element: Element) => {
    if (!element.richText?.rich?.body) return null
    if (!open.has(element)) open.set(element, openBody(element.richText.rich))
    return open.get(element)
  }
  const slides = deck.body.pageOrder.map((id) => deck.body.pages[id]!)
  return {
    scope: { deck, slides, text, replaceText },
    after: () => {
      for (const [element, doc] of open) element.richText!.rich!.body = doc.save().body
      return deck
    },
  }
}

/** Python over a workbook: Univer works out the formulas, then each sheet is a DataFrame. Ends the run. */
async function python(): Promise<never> {
  const parsed = parseWorkbook(JSON.stringify(given.content))
  if (!parsed.ok) fail(parsed.error)
  const workbook = api.createWorkbook(toUniver((parsed as { workbook: Workbook }).workbook))
  await settle()
  const dir = join(dirname(output), 'data')
  rmSync(dir, { recursive: true, force: true })
  mkdirSync(dir)
  const csv = (value: unknown) => (value === null || value === undefined ? '' : /[",\r\n]/.test(String(value)) ? `"${String(value).replace(/"/g, '""')}"` : String(value))
  const names: string[] = workbook.getSheets().map((sheet: any, i: number) => {
    const rows = sheet.getDataRange().getValues() as unknown[][]
    writeFileSync(join(dir, `${String(i)}.csv`), rows.map((row) => row.map(csv).join(',')).join('\n'))
    return sheet.getSheetName() as string
  })
  writeFileSync(join(dir, 'names.json'), JSON.stringify(names))
  writeFileSync(join(dir, 'main.py'), `import json, os
import pandas as pd
full = pd.read_csv('/workspace/full.csv', low_memory=False) if os.path.exists('/workspace/full.csv') else None
def _read(i):
    try:
        return pd.read_csv(f'{i}.csv')
    except pd.errors.EmptyDataError:
        return pd.DataFrame()
sheets = {name: _read(i) for i, name in enumerate(json.load(open('names.json')))}
df = next(iter(sheets.values()))
exec(compile(open('code.py').read(), 'code.py', 'exec'))
`)
  writeFileSync(join(dir, 'code.py'), given.code)
  const ran = spawnSync('python3', ['main.py'], { cwd: dir, encoding: 'utf8', timeout: 17_000, killSignal: 'SIGKILL', maxBuffer: 4 * 1024 * 1024 })
  if (ran.error || ran.status !== 0) fail(ran.signal === 'SIGKILL' ? 'the code took too long' : (ran.stderr || String(ran.error)).trim().slice(-2000))
  return finish({ ok: true, content: null, result: ran.stdout.length > LOG_MAX ? `${ran.stdout.slice(0, LOG_MAX)}… (cut)` : ran.stdout })
}
if (given.kind === 'python') await python()

const { scope, after } = prepare()
await settle()

const AsyncFunction = (async () => undefined).constructor as new (...args: string[]) => (...args: unknown[]) => Promise<unknown>
let result: unknown
try {
  result = await new AsyncFunction(...Object.keys(scope), 'console', given.code)(...Object.values(scope), { log, info: log, warn: log, error: log })
} catch (error) {
  fail(error)
}
await settle()

const content = after()
let text: string
try {
  text = JSON.stringify(result ?? null)
} catch {
  text = JSON.stringify(String(result))
}
finish({ ok: true, content, result: text.length > LOG_MAX ? `${text.slice(0, LOG_MAX)}… (cut)` : JSON.parse(text) })
