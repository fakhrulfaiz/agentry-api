/**
 * Local models of people's own computers (Ollama, LM Studio) as models of this server. DSH knows them as one provider,
 * whose address is a relay in this process. DSH gives each call the chat it is for; the relay takes the chat's owner from
 * the store and passes the call on only to a computer of that same person. A call without a chat is refused.
 */
import { randomBytes, timingSafeEqual } from 'node:crypto'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { ComputerOffline, PROGRAMS, type Direct, type DirectComputers, type SharedModel } from './direct.ts'

export const OWN_MODELS = 'your-computers'
const TOKEN = 'x-agentry-relay'
const CHAT = 'x-agentry-chat'
const MOST = 64 * 1024 * 1024
/** What to count on when the program does not say how much a model holds. */
const CONTEXT = 8192

/** The id of a model on a person's computer, known here or not. */
export const isOwnModel = (model: string): boolean => /^[0-9a-f]{12}\/(?:ollama|lmstudio)\//u.test(model)
const idOf = (computer: Direct, model: SharedModel): string => `${computer.key}/${model.program}/${model.id}`

export interface OwnModelRow { id: string; name: string; available: boolean; reason?: string; images?: true }

interface Profile { displayName: string; api: string; baseURL: string; retryPolicy: { mode: 'normal'; maxRetries: number }; models: Array<{ id: string; name: string; contextWindow: number; input: string[] }> }
/** DSH's registry of provider routes (`ctx.piAiProviders`). */
export interface ProviderRegistry { register(provider: string, profile: Profile): { (): void; replace(profile: Profile): void } }

export class OwnModels {
  readonly #token = randomBytes(32).toString('base64url')
  readonly #server = createServer((req, res) => { void this.#call(req, res) })
  #port: Promise<number> | undefined
  #registry: ProviderRegistry | undefined
  #route: ReturnType<ProviderRegistry['register']> | undefined
  #last: Promise<void> = Promise.resolve()

  constructor(
    private readonly computers: DirectComputers,
    /** The owner of a chat, also of one that a chat started. */
    private readonly ownerOf: (sessionId: string) => Promise<string | undefined>,
    private readonly warn: (message: string) => void = () => undefined,
  ) {}

  /** Headers for a call of DSH's general adapter; others are left alone. */
  sign(call: { provider: string; sessionId?: unknown }, headers: Headers): void {
    if (call.provider !== OWN_MODELS) return
    headers.set(TOKEN, this.#token)
    // The adapter refuses a call without a key or this header.
    headers.set('authorization', 'Bearer none')
    if (call.sessionId !== undefined) headers.set(CHAT, String(call.sessionId))
  }

  /** Mounts the provider; the result takes it out again. */
  attach(registry: ProviderRegistry): () => void {
    this.#registry = registry
    this.refresh()
    return () => {
      this.#registry = this.#route = undefined
      this.#server.closeAllConnections()
      this.#server.close()
    }
  }

  /** The shared models changed. */
  refresh(): void {
    this.#last = this.#last.then(async () => {
      const models = this.computers.all().flatMap(computer => computer.known.map(model => ({
        id: idOf(computer, model), name: `${model.id} (${computer.name})`, contextWindow: model.context ?? CONTEXT, input: model.images === true ? ['text', 'image'] : ['text'],
      })))
      if (this.#registry === undefined || (models.length === 0 && this.#route === undefined)) return
      this.#port ??= new Promise((resolve, reject) => {
        this.#server.once('error', reject)
        this.#server.listen(0, '127.0.0.1', () => { resolve((this.#server.address() as AddressInfo).port) })
        this.#server.unref()
      })
      const profile: Profile = { displayName: 'Your computers', api: 'openai-completions', baseURL: `http://127.0.0.1:${String(await this.#port)}/v1`, retryPolicy: { mode: 'normal', maxRetries: 1 }, models }
      if (this.#route === undefined) this.#route = this.#registry?.register(OWN_MODELS, profile)
      else this.#route.replace(profile)
    }).catch((error: unknown) => { this.warn(`agents-api: models of people's computers could not be added: ${error instanceof Error ? error.message : 'error'}`) })
  }

  /** The models a person sees: those of their own computers. */
  list(owner: string): OwnModelRow[] {
    return this.computers.all(owner).flatMap(computer => computer.models.map((model) => {
      const available = this.computers.isLive(computer.key)
      return { id: idOf(computer, model), name: `${model.id} (${computer.name})`, available, ...(available ? {} : { reason: `${computer.name} is offline` }), ...(model.images === true ? { images: true as const } : {}) }
    }))
  }

  async #call(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const no = (status: number, message: string): void => { if (res.headersSent) res.destroy(); else res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify({ error: { message, type: 'invalid_request_error' } })) }
    const given = Buffer.from(String(req.headers[TOKEN] ?? ''))
    const right = Buffer.from(this.#token)
    if (given.length !== right.length || !timingSafeEqual(given, right)) { no(401, 'Not allowed'); return }
    if (req.method !== 'POST' || req.url !== '/v1/chat/completions') { no(404, 'Not found'); return }
    const over = new AbortController()
    res.once('close', () => { over.abort() })
    try {
      const chunks: Buffer[] = []
      let size = 0
      for await (const chunk of req as AsyncIterable<Buffer>) {
        size += chunk.length
        if (size > MOST) { no(413, 'This is too much for a local model.'); return }
        chunks.push(chunk)
      }
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { model?: unknown }
      const chat = req.headers[CHAT]
      const owner = typeof chat === 'string' ? await this.ownerOf(chat) : undefined
      const found = this.computers.all().flatMap(computer => computer.known.map(model => ({ computer, model }))).find(one => idOf(one.computer, one.model) === body.model)
      if (found === undefined || owner === undefined || found.computer.owner !== owner) { no(403, 'This model is on another person\'s computer. Choose another model.'); return }
      const { computer, model } = found
      if (!computer.models.some(one => one.program === model.program && one.id === model.id)) { no(400, `${model.id} is not shared by ${computer.name} any more. Turn it on there, or choose another model.`); return }
      const answer = await this.computers.ask(computer.key, { do: 'model', program: model.program, body: { ...body, model: model.id } }, over.signal)
      if (answer.status !== 200) {
        let text = ''
        for await (const chunk of answer.body) { text += chunk.toString('utf8'); if (text.length > 4000) break }
        const said = (() => { try { const { error } = JSON.parse(text) as { error?: string | { message?: string } }; return typeof error === 'string' ? error : error?.message } catch { return undefined } })()
        no(400, `${PROGRAMS[model.program]} on ${computer.name}: ${(said ?? `error ${String(answer.status)}`).slice(0, 500)}`)
        return
      }
      res.writeHead(200, { 'content-type': (body as { stream?: unknown }).stream === true ? 'text/event-stream' : 'application/json' })
      for await (const chunk of answer.body) if (!res.write(chunk)) await new Promise<void>((go) => { res.once('drain', go); res.once('close', go) })
      res.end()
    } catch (error: unknown) {
      if (over.signal.aborted) return
      if (!(error instanceof ComputerOffline)) this.warn(`agents-api: a local model did not answer: ${error instanceof Error ? error.message : 'error'}`)
      no(400, error instanceof ComputerOffline ? `The model is on your computer. ${error.message}` : 'The model on your computer did not answer.')
    }
  }
}
