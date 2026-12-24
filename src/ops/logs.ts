/**
 * The server's log on disk: one JSON object per line, in files by day and size. It listens to DSH's own logger
 * (`ctx.logger.exporter`), so it has what every plugin writes. Keys and tokens are masked before a line is written.
 */
import { createReadStream, mkdirSync, type WriteStream, createWriteStream, statSync } from 'node:fs'
import { open, readdir, rm, stat } from 'node:fs/promises'
import { join } from 'node:path'

export const LOG_LEVELS = ['error', 'warn', 'info', 'debug'] as const
export type LogLevel = typeof LOG_LEVELS[number]

export interface LogSettings { level: LogLevel; keep_days: number; max_mb: number }
export const DEFAULT_LOG_SETTINGS: LogSettings = { level: 'info', keep_days: 14, max_mb: 100 }

export interface LogLine { id: string; at_ms: number; level: LogLevel; source: string; text: string }

/** A file is closed at this size and the next one starts. */
const FILE_BYTES = 10 * 1024 * 1024
/** Longer texts are cut. */
const MAX_TEXT = 8000
/** Bytes read from the end of a file at a time. */
const CHUNK = 256 * 1024
/** At most this much is searched for one page of answers; the cursor goes on from there. */
const MAX_READ = 20 * 1024 * 1024
const NAME = /^agentry-(\d{4}-\d{2}-\d{2})-(\d{3,})\.jsonl$/u

const SECRETS: Array<[RegExp, string]> = [
  [/\b(bearer|basic)\s+[\w.~+/=-]{8,}/giu, '$1 ***'],
  [/\b(sk|pk|rk|ghp|gho|ghs|glpat|xox[abprs]|agk|agm)[-_][\w-]{8,}/gu, '$1-***'],
  [/\bgithub_pat_\w{8,}/gu, 'github_pat_***'],
  [/\beyJ[\w-]{8,}\.[\w-]{8,}\.[\w-]+/gu, '***'],
  // `key=…`, `"token": "…"`, `password: …`, also in an address.
  [/((?:api[_-]?key|token|secret|password|passwd|authorization|cookie)["']?\s*[=:]\s*["']?)(?!\*{3}|bearer|basic)[^\s"'&,;}]{4,}/giu, '$1***'],
  // A password in an address: scheme://user:password@host.
  [/(\b[a-z][a-z0-9+.-]*:\/\/[^\s:/@]*:)[^\s@/]+@/giu, '$1***@'],
]

/** @returns `text` without the keys, tokens and passwords that can be told by their form. */
export function maskSecrets(text: string): string {
  return SECRETS.reduce((out, [pattern, by]) => out.replace(pattern, by), text)
}

/** Colour codes of a terminal. */
// eslint-disable-next-line no-control-regex
const COLOURS = /\u001b\[[0-9;]*m/gu

interface Cursor { file: string; end: number }

export class LogBook {
  readonly #dir: string
  readonly #now: () => number
  #settings: LogSettings = { ...DEFAULT_LOG_SETTINGS }
  #stream: WriteStream | undefined
  #file = ''
  #bytes = 0
  #broken = false
  /** Read by the logger for each line, so a change counts at once. */
  readonly levels: { default: number } = { default: LOG_LEVELS.indexOf(DEFAULT_LOG_SETTINGS.level) }
  /** Times of the last errors, for the health page. */
  #errors: number[] = []
  errorsTotal = 0
  warningsTotal = 0

  constructor(dir: string, now: () => number = Date.now) {
    this.#dir = dir
    this.#now = now
  }

  get settings(): LogSettings {
    return { ...this.#settings }
  }

  apply(settings: LogSettings): void {
    this.#settings = { ...settings }
    this.levels.default = LOG_LEVELS.indexOf(settings.level)
  }

  /** Errors in the last `ms`. */
  errorsSince(ms: number): number {
    const from = this.#now() - ms
    return this.#errors.filter(at => at >= from).length
  }

  /** Write one line. Never throws: a full disk must not stop the service. */
  write(line: Omit<LogLine, 'id'>): void {
    if (line.level === 'error') {
      this.errorsTotal += 1
      this.#errors.push(line.at_ms)
      if (this.#errors.length > 10_000) this.#errors = this.#errors.slice(-5000)
    } else if (line.level === 'warn') {
      this.warningsTotal += 1
    }
    const plain = line.text.replace(COLOURS, '')
    const text = maskSecrets(plain.length > MAX_TEXT ? `${plain.slice(0, MAX_TEXT)}…` : plain)
    const row = `${JSON.stringify({ at_ms: line.at_ms, level: line.level, source: line.source, text })}\n`
    try {
      this.#open(line.at_ms).write(row)
      this.#bytes += Buffer.byteLength(row)
    } catch {
      this.#stream = undefined
    }
  }

  #open(atMs: number): WriteStream {
    const day = new Date(atMs).toISOString().slice(0, 10)
    const current = NAME.exec(this.#file)
    if (this.#stream !== undefined && !this.#broken && current?.[1] === day && this.#bytes < FILE_BYTES) return this.#stream
    const next = this.#stream !== undefined
    this.#stream?.end()
    this.#broken = false
    mkdirSync(this.#dir, { recursive: true, mode: 0o700 })
    let number = current?.[1] === day ? Number(current[2]) : 1
    let bytes = 0
    for (;; number += 1) {
      this.#file = `agentry-${day}-${String(number).padStart(3, '0')}.jsonl`
      try {
        bytes = statSync(join(this.#dir, this.#file)).size
      } catch {
        bytes = 0
      }
      if (bytes < FILE_BYTES) break
    }
    this.#bytes = bytes
    const stream = createWriteStream(join(this.#dir, this.#file), { flags: 'a', mode: 0o600 })
    stream.on('error', () => { this.#broken = true })
    this.#stream = stream
    // A busy hour must not go far over the size.
    if (next) void this.prune().catch(() => undefined)
    return stream
  }

  /** Files, oldest first, with their sizes. */
  async #files(): Promise<Array<{ name: string; day: string; bytes: number }>> {
    let names: string[]
    try {
      names = await readdir(this.#dir)
    } catch {
      return []
    }
    const found = names.flatMap((name) => {
      const match = NAME.exec(name)
      return match === null ? [] : [{ name, day: match[1]!, number: Number(match[2]) }]
    }).sort((a, b) => a.day === b.day ? a.number - b.number : a.day < b.day ? -1 : 1)
    return Promise.all(found.map(async ({ name, day }) => ({ name, day, bytes: await stat(join(this.#dir, name)).then(info => info.size, () => 0) })))
  }

  async bytes(): Promise<number> {
    return (await this.#files()).reduce((sum, file) => sum + file.bytes, 0)
  }

  /** Remove files past the days to keep, then the oldest while the rest is over the size. The file in use stays. */
  async prune(): Promise<void> {
    const files = await this.#files()
    const oldest = new Date(this.#now() - this.#settings.keep_days * 86_400_000).toISOString().slice(0, 10)
    let total = files.reduce((sum, file) => sum + file.bytes, 0)
    for (const file of files) {
      if (file.name === this.#file || (file.day >= oldest && total <= this.#settings.max_mb * 1024 * 1024)) continue
      await rm(join(this.#dir, file.name), { force: true })
      total -= file.bytes
    }
  }

  /** Remove everything kept; the next line starts a new file. */
  async clear(): Promise<number> {
    const files = await this.#files()
    const stream = this.#stream
    this.#stream = undefined
    this.#file = ''
    if (stream !== undefined) await new Promise<void>((resolve) => { stream.end(() => { resolve() }) })
    for (const file of files) await rm(join(this.#dir, file.name), { force: true })
    return files.reduce((sum, file) => sum + file.bytes, 0)
  }

  /** Everything kept, oldest first. */
  async *download(): AsyncGenerator<Buffer> {
    await this.flushed()
    for (const file of await this.#files()) {
      try {
        for await (const chunk of createReadStream(join(this.#dir, file.name))) yield chunk as Buffer
      } catch (error: unknown) {
        // Removed by the clean-up meanwhile.
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
      }
    }
  }

  /** Resolves when the lines written so far are in the file. */
  async flushed(): Promise<void> {
    const stream = this.#stream
    if (stream === undefined || stream.writableLength === 0) return
    await new Promise<void>((resolve) => { stream.write('', () => { resolve() }) })
  }

  /**
   * One page, newest first.
   * @param query - least serious level shown, words to find, the cursor of the page before, and how many.
   */
  async read(query: { level: LogLevel; q: string; before?: string; limit: number }): Promise<{ data: LogLine[]; next: string | null }> {
    await this.flushed()
    const files = (await this.#files()).reverse()
    const from = query.before === undefined ? undefined : cursorOf(query.before)
    const worst = LOG_LEVELS.indexOf(query.level)
    const words = query.q.toLowerCase()
    const data: LogLine[] = []
    let read = 0
    for (const file of files) {
      if (from !== undefined && file.name > from.file && file.day >= from.file.slice(8, 18)) continue
      let end = from?.file === file.name ? Math.min(from.end, file.bytes) : file.bytes
      const handle = await open(join(this.#dir, file.name), 'r').catch(() => undefined)
      if (handle === undefined) continue
      try {
        while (end > 0) {
          const start = Math.max(0, end - CHUNK)
          const buffer = Buffer.alloc(end - start)
          await handle.read(buffer, 0, buffer.length, start)
          read += buffer.length
          // A line cut at the front belongs to the chunk before this one.
          const first = start === 0 ? 0 : buffer.indexOf(10) + 1
          if (first === 0 && start !== 0) { end = start; continue }
          let lineEnd = buffer.length
          while (lineEnd > first) {
            const at = buffer.lastIndexOf(10, lineEnd - 2)
            const lineStart = Math.max(first, at + 1)
            const position = start + lineStart
            const line = parse(buffer.subarray(lineStart, lineEnd).toString('utf8'))
            lineEnd = lineStart
            if (line === undefined || LOG_LEVELS.indexOf(line.level) > worst) continue
            if (words !== '' && !`${line.source} ${line.text}`.toLowerCase().includes(words)) continue
            data.push({ id: `${file.name}:${String(position)}`, ...line })
            if (data.length === query.limit) return { data, next: `${file.name}:${String(position)}` }
          }
          end = start + first
          if (read >= MAX_READ) return { data, next: `${file.name}:${String(end)}` }
        }
      } finally {
        await handle.close()
      }
    }
    return { data, next: null }
  }

  async close(): Promise<void> {
    const stream = this.#stream
    this.#stream = undefined
    if (stream !== undefined) await new Promise<void>((resolve) => { stream.end(() => { resolve() }) })
  }
}

function cursorOf(text: string): Cursor | undefined {
  const colon = text.lastIndexOf(':')
  const file = text.slice(0, colon)
  const end = Number(text.slice(colon + 1))
  return NAME.test(file) && Number.isSafeInteger(end) && end >= 0 ? { file, end } : undefined
}

function parse(row: string): Omit<LogLine, 'id'> | undefined {
  try {
    const line = JSON.parse(row) as Partial<LogLine>
    if (typeof line.at_ms !== 'number' || typeof line.text !== 'string' || !LOG_LEVELS.includes(line.level as LogLevel)) return undefined
    return { at_ms: line.at_ms, level: line.level as LogLevel, source: String(line.source ?? ''), text: line.text }
  } catch {
    return undefined
  }
}
