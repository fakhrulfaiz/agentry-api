/**
 * What a person's computer shares with this server itself, without a sandbox service: its local models and its folders.
 *
 * The desktop app keeps one request open (`POST /agents/computers/direct`), on which this server asks for things. Each
 * answer comes as a request of its own (`POST /agents/computers/direct/{ask_id}`): one line `{ "status": … }`, then the
 * bytes. The computer decides about every request; what it does not share, it refuses.
 */
import { createHash, randomUUID } from 'node:crypto'
import { chmodSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { dirname } from 'node:path'
import type { Principal } from '../auth/authenticator.ts'
import type { Route } from '../gateway.ts'
import { json, readBody, routeParam } from '../http.ts'
import { writeEvent, writeSSEHeaders } from '../sse.ts'
import { DEVICE, DEVICE_HEADER, deviceName } from './link.ts'

export const PROGRAMS = { ollama: 'Ollama', lmstudio: 'LM Studio' } as const
export type Program = keyof typeof PROGRAMS
export interface SharedModel { program: Program; id: string; /** Tokens it can hold. */ context?: number; images?: boolean }
export interface SharedFolder { id: string; name: string; write: boolean }
export type Ask =
  | { do: 'model'; program: Program; body: unknown }
  | { do: 'folder'; folder: string; action: string; args: Record<string, unknown> }
export interface Answer { status: number; body: AsyncIterable<Buffer> }

/** The computer cannot answer: off, asleep, or it stopped in the middle. */
export class ComputerOffline extends Error {}

const PING_MS = 20_000
const CHECK_MS = 15_000
/** A computer that is there says so this soon, also when the answer takes long. */
const SEEN_MS = 10_000
const MOST_MODELS = 100
const MOST_FOLDERS = 20
const MODEL_ID = /^[\w./:@+-]{1,200}$/u
const FOLDER_ID = /^[\w-]{1,64}$/u

/** One desktop app of one person. */
export interface Direct {
  key: string
  owner: string
  name: string
  models: SharedModel[]
  /** Every model it ever shared, so that a chat with one of them says what is wrong with it. */
  known: SharedModel[]
  folders: SharedFolder[]
}
interface Live { res: ServerResponse; end(): void }
interface Waiting { owner: string; key: string; seen(): void; answered(answer: Answer): void; failed(error: Error): void }

const words = (value: unknown, most: number): string => (typeof value === 'string' ? value.replace(/[\s\p{Cc}]+/gu, ' ').trim().slice(0, most) : '')
const list = (value: unknown): Array<Record<string, unknown>> => (Array.isArray(value) ? value.filter(one => typeof one === 'object' && one !== null) as Array<Record<string, unknown>> : [])

function readOffer(body: Record<string, unknown>): { models: SharedModel[]; folders: SharedFolder[] } {
  return {
    models: list(body['models']).flatMap((one): SharedModel[] => {
      const { program, id, context, images } = one
      if (typeof program !== 'string' || !Object.hasOwn(PROGRAMS, program) || typeof id !== 'string' || !MODEL_ID.test(id)) return []
      return [{ program: program as Program, id, ...(Number.isInteger(context) && (context as number) >= 1024 ? { context: context as number } : {}), ...(images === true ? { images: true } : {}) }]
    }).slice(0, MOST_MODELS),
    folders: list(body['folders']).flatMap((one): SharedFolder[] => {
      const name = words(one['name'], 80)
      return typeof one['id'] === 'string' && FOLDER_ID.test(one['id']) && name !== '' ? [{ id: one['id'], name, write: one['write'] === true }] : []
    }).slice(0, MOST_FOLDERS),
  }
}

const sameModel = (a: SharedModel, b: SharedModel): boolean => a.program === b.program && a.id === b.id

export interface DirectOptions {
  /** Keeps the shared models over a restart; memory only without it. */
  file?: string | undefined
  /** The models of some computer changed. */
  changed?(): void
  /** Who a request is from now: a key that was taken back ends the connection. */
  who?(req: IncomingMessage): Promise<string | undefined>
  seenMs?: number
  checkMs?: number
}

export class DirectComputers {
  readonly #options: DirectOptions
  readonly #all = new Map<string, Direct>()
  readonly #live = new Map<string, Live>()
  readonly #waiting = new Map<string, Waiting>()

  constructor(options: DirectOptions = {}) {
    this.#options = options
    if (options.file === undefined) return
    try {
      for (const one of JSON.parse(readFileSync(options.file, 'utf8')) as Direct[]) this.#all.set(one.key, { ...one, folders: [] })
    } catch { /* none yet */ }
  }

  routes(): Route[] {
    return [
      { method: 'POST', pattern: '/agents/computers/direct', handler: (req, res, _url, _params, p) => this.#open(req, res, p) },
      { method: 'PUT', pattern: '/agents/computers/direct', handler: (req, res, _url, _params, p) => this.#change(req, res, p) },
      { method: 'POST', pattern: '/agents/computers/direct/:ask_id', handler: (req, res, _url, params, p) => this.#answer(req, res, routeParam(params, 'ask_id'), p) },
    ]
  }

  /** Every computer known, or one person's. */
  all(owner?: string): Direct[] { return [...this.#all.values()].filter(one => owner === undefined || one.owner === owner) }
  isLive(key: string): boolean { return this.#live.has(key) }

  #keyOf(req: IncomingMessage, owner: string): string | undefined {
    const device = req.headers[DEVICE_HEADER]
    return typeof device === 'string' && DEVICE.test(device) ? createHash('sha256').update(`${owner}\n${device}`).digest('hex').slice(0, 12) : undefined
  }

  #take(key: string, owner: string, name: string, body: Record<string, unknown>): void {
    const offer = readOffer(body)
    const before = this.#all.get(key)
    const known = [...offer.models, ...(before?.known ?? []).filter(one => !offer.models.some(now => sameModel(now, one)))].slice(0, MOST_MODELS)
    // An app that was installed again is a new device under the old name: its offline twin goes. If that is a second real
    // computer, it is back with its next connection.
    const twins = [...this.#all.values()].filter(one => one.key !== key && one.owner === owner && one.name === name && !this.#live.has(one.key))
    for (const one of twins) this.#all.delete(one.key)
    this.#all.set(key, { key, owner, name, known, ...offer })
    if (twins.length === 0 && before !== undefined && before.name === name && JSON.stringify([before.models, before.known]) === JSON.stringify([offer.models, known])) return
    if (twins.length === 0 && before === undefined && offer.models.length === 0) return
    this.#save()
    this.#options.changed?.()
  }

  #save(): void {
    const { file } = this.#options
    if (file === undefined) return
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 })
    const partial = `${file}.${String(process.pid)}.tmp`
    writeFileSync(partial, JSON.stringify([...this.#all.values()].filter(one => one.known.length > 0).map(({ folders: _folders, ...one }) => one)), { mode: 0o600 })
    renameSync(partial, file)
    try { chmodSync(file, 0o600) } catch { /* not supported */ }
  }

  async #open(req: IncomingMessage, res: ServerResponse, principal: Principal): Promise<void> {
    const { owner } = principal
    const key = this.#keyOf(req, owner)
    if (key === undefined) { json(res, 400, { error: { type: 'invalid_request_error', code: 'invalid_device', message: `${DEVICE_HEADER} must be 8 to 64 letters, digits, - or _` } }); return }
    this.#take(key, owner, deviceName(req) || 'My computer', await readBody(req))
    this.#live.get(key)?.end()
    writeSSEHeaders(res)
    const live: Live = { res, end: () => { res.end(); gone() } }
    const ping = setInterval(() => { res.write(': \n\n') }, PING_MS)
    const check = setInterval(() => {
      void this.#options.who?.(req).then((now) => { if (now !== owner) live.end() }, () => undefined)
    }, this.#options.checkMs ?? CHECK_MS)
    const gone = (): void => {
      clearInterval(ping)
      clearInterval(check)
      if (this.#live.get(key) !== live) return
      this.#live.delete(key)
      const one = this.#all.get(key)
      if (one !== undefined) one.folders = []
      for (const waiting of [...this.#waiting.values()]) if (waiting.key === key) waiting.failed(new ComputerOffline(`${one?.name ?? 'The computer'} went offline.`))
    }
    this.#live.set(key, live)
    res.once('close', gone)
    writeEvent(res, 'ready', {})
  }

  async #change(req: IncomingMessage, res: ServerResponse, principal: Principal): Promise<void> {
    const key = this.#keyOf(req, principal.owner)
    if (key === undefined || !this.#live.has(key)) { json(res, 409, { error: { type: 'invalid_request_error', code: 'not_connected', message: 'This computer is not connected' } }); return }
    this.#take(key, principal.owner, deviceName(req) || 'My computer', await readBody(req))
    json(res, 200, { ok: true })
  }

  async #answer(req: IncomingMessage, res: ServerResponse, id: string, principal: Principal): Promise<void> {
    const waiting = this.#waiting.get(id)
    if (waiting === undefined || waiting.owner !== principal.owner || waiting.key !== this.#keyOf(req, principal.owner)) {
      json(res, 404, { error: { type: 'invalid_request_error', code: 'not_found', message: 'Nobody waits for this answer' } })
      req.resume()
      return
    }
    waiting.seen()
    const chunks = req[Symbol.asyncIterator]() as AsyncIterator<Buffer>
    let head = Buffer.alloc(0)
    try {
      for (;;) {
        const { value, done } = await chunks.next()
        if (done === true) throw new ComputerOffline('The computer stopped answering.')
        head = Buffer.concat([head, value])
        const line = head.indexOf(10)
        if (line === -1) { if (head.length > 4096) throw new ComputerOffline('The computer answered with something else.'); continue }
        const { status } = JSON.parse(head.subarray(0, line).toString('utf8')) as { status?: unknown }
        const rest = head.subarray(line + 1)
        await new Promise<void>((over, broke) => {
          const body = (async function* (): AsyncGenerator<Buffer> {
            let whole = false
            try {
              if (rest.length > 0) yield rest
              for (;;) {
                const next = await chunks.next()
                if (next.done === true) break
                yield next.value
              }
              whole = true
            } catch { throw new ComputerOffline('The computer went offline in the middle of its answer.') } finally { if (whole) over(); else broke(new Error('not wanted any more')) }
          })()
          waiting.answered({ status: Number.isInteger(status) ? status as number : 502, body })
        })
        json(res, 200, { ok: true })
        return
      }
    } catch (error: unknown) {
      waiting.failed(error instanceof ComputerOffline ? error : new ComputerOffline('The computer stopped answering.'))
      req.destroy()
    }
  }

  /** Asks a computer for something. The caller has checked that it belongs to the person who asks. */
  async ask(key: string, what: Ask, signal?: AbortSignal): Promise<Answer> {
    const one = this.#all.get(key)
    const live = this.#live.get(key)
    if (one === undefined || live === undefined) throw new ComputerOffline(`${one?.name ?? 'That computer'} is offline.`)
    signal?.throwIfAborted()
    const id = randomUUID()
    let stop: (() => void) | undefined
    let late: NodeJS.Timeout | undefined
    try {
      return await new Promise<Answer>((resolve, reject) => {
        late = setTimeout(() => { reject(new ComputerOffline(`${one.name} is offline.`)); live.end() }, this.#options.seenMs ?? SEEN_MS)
        stop = () => { if (!live.res.writableEnded) writeEvent(live.res, 'stop', { id }); reject(signal?.reason as Error) }
        signal?.addEventListener('abort', stop, { once: true })
        this.#waiting.set(id, { owner: one.owner, key, seen: () => { clearTimeout(late) }, answered: resolve, failed: reject })
        writeEvent(live.res, 'ask', { id, ...what })
      })
    } finally {
      clearTimeout(late)
      if (stop !== undefined) signal?.removeEventListener('abort', stop)
      this.#waiting.delete(id)
    }
  }
}
