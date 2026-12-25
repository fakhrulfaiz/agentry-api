/**
 * The sandbox services this server is connected to: the one from `AGENTRY_SANDBOX_URL` (id `default`, not changed here)
 * and any number added in the app. They belong to the server, so an admin adds them; each owner's sandboxes stay their own
 * on every service. A sandbox stays on the service it was made on: `serviceOf` says which, and no call for it ever goes
 * to another one (each has its own key).
 */

import { randomUUID } from 'node:crypto'
import { SandboxApiError } from '@agentry/sandbox/client'
import { openSecret, sealSecret } from '../secrets/seal.ts'
import { createAgentrySandboxProvider, type AgentrySandboxProvider } from './agentry-sandbox-provider.ts'

/** Id of the service from the environment variables. */
export const ENV_SERVICE = 'default'
const SETTINGS = 'settings'
const SEAL_OWNER = 'server'
const SERVICE_LIMIT = 20
const CHECK_TIMEOUT_MS = 5000
const CHECK_FRESH_MS = 10_000

export interface SandboxServiceBody { name?: string; /** The one person it is for; absent: everyone. */ only?: string; address?: string; created_by?: string; created_at?: number; /** Sandboxes from before services had ids are on this one. */ holds_old?: boolean; /** On the `settings` row: where new work runs; `null` is this machine. */ default?: string | null; default_at?: number }
export interface SandboxServiceRow { id: string; body: SandboxServiceBody; sealed: string | null }
export interface SandboxServiceStore {
  list(): Promise<SandboxServiceRow[]>
  put(row: SandboxServiceRow): Promise<void>
  delete(id: string): Promise<void>
  /** Which service each sandbox is on, for every owner; `null` for one from before services had ids. */
  sandboxes(): Promise<Array<{ sandbox_id: string; service_id: string | null }>>
}

export interface Connection { url: string; key: string; name?: string }
interface Service extends Connection { id: string; name: string; managed: boolean; holdsOld: boolean; createdBy?: string; /** Connected with one person's own key where several people sign in: theirs alone. */ only?: string; createdAt: number; provider: AgentrySandboxProvider }

export type ServiceProblem = 'invalid-url' | 'insecure' | 'key-empty' | 'refused' | 'timeout' | 'key-rejected' | 'not-sandbox' | 'server-error' | 'one-person'
/** Whose key it is: `service` names each person itself, `access` belongs to one owner; `null` when the service is too old to say. */
export type KeyKind = { kind: 'service' } | { kind: 'access'; owner: string } | null
export type ServiceCheck = { ok: true; chat_helper: 'ready' | 'missing' | 'unknown'; key: KeyKind } | { ok: false; code: ServiceProblem; message: string }

const WORDS: Record<ServiceProblem, string> = {
  'invalid-url': 'That is not a web address',
  insecure: 'Use https:// (http:// works only on this computer, a private network or Tailscale)',
  'key-empty': 'Enter the key',
  refused: 'The sandbox service is not reachable',
  timeout: 'The sandbox service did not answer in time',
  'key-rejected': 'The sandbox service rejected the key',
  'not-sandbox': 'That address is not an Agentry sandbox service',
  'server-error': 'The sandbox service answered with an error',
  'one-person': 'This key belongs to one person, and it was not connected by them here. Remove it, and connect it again or use the service key',
}

/** A request the person can put right. */
export class SandboxServiceError extends Error {
  constructor(readonly code: ServiceProblem | 'exists' | 'limit' | 'fixed' | 'name' | 'secrets_off' | 'not_found', message: string) { super(message) }
}
const problem = (code: ServiceProblem): SandboxServiceError => new SandboxServiceError(code, WORDS[code])

/** Whether plain http may be used: the traffic stays on this machine, a private network or a Tailscale network. */
function privateHost(host: string): boolean {
  const name = host.replace(/^\[|\]$/gu, '').toLowerCase()
  if (name === 'localhost' || name.endsWith('.localhost') || name === '::1' || name.endsWith('.ts.net') || (!name.includes('.') && !name.includes(':'))) return true
  const [a = -1, b = -1] = /^\d+\.\d+\.\d+\.\d+$/u.test(name) ? name.split('.').map(Number) : []
  return a === 127 || a === 10 || (a === 192 && b === 168) || (a === 172 && b >= 16 && b <= 31) || (a === 100 && b >= 64 && b <= 127)
}

/** @returns the address without a trailing slash. */
export function serviceAddress(given: unknown): string {
  let url: URL
  try {
    url = new URL(typeof given === 'string' ? given.trim() : '')
  } catch {
    throw problem('invalid-url')
  }
  if ((url.protocol !== 'http:' && url.protocol !== 'https:') || url.username !== '' || url.password !== '' || url.search !== '' || url.hash !== '') throw problem('invalid-url')
  if (url.protocol === 'http:' && !privateHost(url.hostname)) throw problem('insecure')
  return `${url.origin}${url.pathname}`.replace(/\/+$/u, '')
}

const keyOf = (given: unknown): string => {
  const key = typeof given === 'string' ? given.trim() : ''
  if (key === '' || key.length > 1000 || !/^[\x21-\x7e]+$/u.test(key)) throw problem('key-empty')
  return key
}
const nameOf = (given: unknown): string => {
  const name = typeof given === 'string' ? given.trim() : ''
  if (name === '' || name.length > 60) throw new SandboxServiceError('name', 'Give it a name of at most 60 characters')
  return name
}

/** Asks a service who it is with the key: `GET /v1/limits` is answered only to a valid one. */
export async function checkService({ url, key }: Connection, doFetch: typeof fetch = fetch): Promise<ServiceCheck> {
  const no = (code: ServiceProblem): ServiceCheck => ({ ok: false, code, message: WORDS[code] })
  let res: Response
  try {
    res = await doFetch(`${url}/v1/limits`, { headers: { accept: 'application/json', authorization: `Bearer ${key}`, 'x-agentry-owner': 'agentry' }, redirect: 'manual', signal: AbortSignal.timeout(CHECK_TIMEOUT_MS) })
  } catch (error: unknown) {
    return no((error as Error).name === 'TimeoutError' ? 'timeout' : 'refused')
  }
  if (res.status === 401 || res.status === 403) { await res.body?.cancel(); return no('key-rejected') }
  const body = await res.json().catch(() => undefined) as { object?: unknown; chat_helper?: unknown } | undefined
  if (res.status >= 500) return no('server-error')
  if (res.status !== 200 || body?.object !== 'limits') return no('not-sandbox')
  return { ok: true, chat_helper: body.chat_helper === 'ready' || body.chat_helper === 'missing' ? body.chat_helper : 'unknown', key: await keyKind({ url, key }, doFetch) }
}

async function keyKind({ url, key }: Connection, doFetch: typeof fetch): Promise<KeyKind> {
  const said = await ask({ url, key }, 'agentry', 'GET', '/v1/me', undefined, doFetch).catch(() => undefined) as { kind?: unknown; owner?: unknown } | undefined
  return said?.kind === 'service' ? { kind: 'service' } : said?.kind === 'access' && typeof said.owner === 'string' ? { kind: 'access', owner: said.owner } : null
}

/** One call to a service in the name of an owner. @throws SandboxApiError */
export async function ask(at: Connection, owner: string, method: string, path: string, body?: unknown, doFetch: typeof fetch = fetch): Promise<unknown> {
  let res: Response
  try {
    res = await doFetch(`${at.url}${path}`, { method, headers: { accept: 'application/json', authorization: `Bearer ${at.key}`, 'x-agentry-owner': owner, ...(body === undefined ? {} : { 'content-type': 'application/json' }) }, ...(body === undefined ? {} : { body: JSON.stringify(body) }), redirect: 'manual', signal: AbortSignal.timeout(CHECK_TIMEOUT_MS) })
  } catch {
    throw new SandboxApiError(0, 'unreachable', `${at.name ?? 'The sandbox service'} is not reachable`)
  }
  const answer = await res.json().catch(() => undefined) as { error?: { code?: string; message?: string } } | undefined
  if (!res.ok) throw new SandboxApiError(res.status, answer?.error?.code ?? 'error', answer?.error?.message ?? `${at.name ?? 'The sandbox service'} answered ${String(res.status)}`)
  return answer
}

export interface SandboxServicesOptions {
  /** The service from the environment variables. */
  env?: Connection | undefined
  store: () => SandboxServiceStore
  /** Seals the keys (`AGENTRY_SECRETS_KEY`); without it no service can be added. */
  secretsKey: string | undefined
  workspacesRoot: string
  /** Whether this machine is the person's own ("This computer"): then it is the default until another is chosen. */
  here: boolean
  /** Whether only one person can sign in here. Where more can, a service connected with one person's access key is that person's alone. */
  onePerson?: boolean
  fetch?: typeof fetch
  warn?: (message: string) => void
}

export class SandboxServices {
  readonly #services = new Map<string, Service>()
  readonly #sandboxes = new Map<string, string>()
  readonly #checks = new Map<string, { at: number; answer: Promise<ServiceCheck> }>()
  readonly #listeners = new Set<() => void>()
  /** Names of services removed since the start, to say which one is gone. */
  readonly #gone = new Map<string, string>()
  #chosen: string | null | undefined
  #chosenAt = 0

  constructor(private readonly options: SandboxServicesOptions) {
    if (options.env !== undefined) this.#services.set(ENV_SERVICE, this.#service({ id: ENV_SERVICE, name: 'Sandbox service', ...options.env, managed: true, holdsOld: true, createdAt: 0 }))
  }

  #service(row: Omit<Service, 'provider'>): Service {
    return { ...row, provider: createAgentrySandboxProvider({ url: row.url, key: row.key, workspacesRoot: this.options.workspacesRoot }) }
  }

  /** Reads the saved services and which sandbox is on which. Call when the store is attached. */
  async load(): Promise<void> {
    const store = this.options.store()
    for (const { id, body, sealed } of await store.list()) {
      if (id === SETTINGS) { this.#chosen = body.default; this.#chosenAt = body.default_at ?? 0; continue }
      if (sealed === null || body.address === undefined || this.options.secretsKey === undefined) continue
      try {
        const key = openSecret(this.options.secretsKey, SEAL_OWNER, id, sealed)
        this.#services.set(id, this.#service({ id, name: body.name ?? 'Sandbox service', url: body.address, key, managed: false, holdsOld: body.holds_old === true, createdAt: body.created_at ?? 0, ...(body.created_by === undefined ? {} : { createdBy: body.created_by }), ...(body.only === undefined ? {} : { only: body.only }) }))
      } catch {
        // Another secrets key: the address is still there to give a new key to, but it cannot be used.
        this.options.warn?.(`agents-api: the key of the sandbox service "${body.name ?? id}" cannot be opened with this secrets key`)
      }
    }
    for (const { sandbox_id, service_id } of await store.sandboxes()) if (service_id !== null) this.#sandboxes.set(sandbox_id, service_id)
    this.#changed()
  }

  onChange(listener: () => void): () => void { this.#listeners.add(listener); return () => { this.#listeners.delete(listener) } }
  #changed(): void { for (const listener of this.#listeners) listener() }

  get size(): number { return this.#services.size }
  /** Whether a person may use a service: one connected with somebody's own key is theirs alone. */
  usable(id: string | undefined, owner: string): boolean {
    const service = id === undefined ? undefined : this.#services.get(id)
    return service !== undefined && (service.only === undefined || service.only === owner)
  }
  #of(owner?: string): Service[] { return [...this.#services.values()].filter(service => owner === undefined || this.usable(service.id, owner)) }
  /** Those a person can use; all of them without one. */
  list(owner?: string): Array<{ id: string; name: string; address: string; managed: boolean }> {
    return this.#of(owner).map(({ id, name, url, managed }) => ({ id, name, address: url, managed }))
  }
  get(id: string): Service | undefined { return this.#services.get(id) }
  providers(owner?: string): Array<[string, AgentrySandboxProvider]> { return this.#of(owner).map(service => [service.id, service.provider]) }

  /** Where new work runs: a service's id, or `null` for this machine. */
  defaultId(): string | null { return this.defaultFor(Infinity) }
  /** The same for something made at `since` (seconds): a choice does not move what was there before it. */
  defaultFor(since: number): string | null {
    if (this.#chosen !== undefined && since >= this.#chosenAt && (this.#chosen === null || this.#services.has(this.#chosen))) return this.#chosen
    return !this.options.here && this.#services.has(ENV_SERVICE) ? ENV_SERVICE : null
  }
  /** The service for a sandbox that names none: the default one, else the first. */
  forNew(owner: string): string | undefined {
    const id = this.defaultId()
    return id !== null && this.usable(id, owner) ? id : this.#of(owner)[0]?.id
  }

  /** The service a sandbox is on. One from before services had ids is on the service that was there then. */
  serviceOf(sandboxId: string): string | undefined {
    return this.#sandboxes.get(sandboxId) ?? [...this.#services.values()].find(service => service.holdsOld)?.id
  }
  remember(sandboxId: string, serviceId: string): void { this.#sandboxes.set(sandboxId, serviceId) }

  /** How many sandboxes people have on each service. */
  async counts(): Promise<Map<string, number>> {
    const old = [...this.#services.values()].find(service => service.holdsOld)?.id
    const counts = new Map<string, number>()
    for (const { service_id } of await this.options.store().sandboxes()) {
      const id = service_id ?? old
      if (id !== undefined) counts.set(id, (counts.get(id) ?? 0) + 1)
    }
    return counts
  }

  /** @throws SandboxApiError when the service is not connected (any more), or is somebody else's: never another service, never this machine. */
  provider(id: string | undefined, owner?: string): AgentrySandboxProvider {
    const service = id === undefined ? undefined : this.#services.get(id)
    if (service === undefined || (owner !== undefined && !this.usable(id, owner))) throw this.notConnected(id)
    return service.provider
  }
  notConnected(id: string | undefined): SandboxApiError {
    return new SandboxApiError(0, 'unreachable', `${this.#gone.get(id ?? '') ?? 'Its sandbox service'} is not connected`)
  }
  /** Address and key for one sandbox, for the parts that talk to it directly. */
  credentials(sandboxId: string | undefined): Connection | undefined {
    const service = this.#services.get((sandboxId === undefined ? this.defaultId() ?? this.#of()[0]?.id : this.serviceOf(sandboxId)) ?? '')
    return service === undefined ? undefined : { url: service.url, key: service.key, name: service.name }
  }

  /** Whether a service answers and can start chats, asked at most every 10 seconds. */
  check(id: string, again = false): Promise<ServiceCheck> {
    const service = this.#services.get(id)
    if (service === undefined) return Promise.resolve({ ok: false, code: 'refused', message: WORDS.refused })
    const known = this.#checks.get(id)
    if (!again && known !== undefined && Date.now() - known.at < CHECK_FRESH_MS) return known.answer
    const answer = checkService(service, this.options.fetch).then(found => this.#fits(found, service.only))
    this.#checks.set(id, { at: Date.now(), answer })
    return answer
  }

  /** One person's key that nobody here is known for (the server's settings, or saved before this was checked) would make everyone that person. */
  #fits(answer: ServiceCheck, only: string | undefined): ServiceCheck {
    return only === undefined && answer.ok && answer.key?.kind === 'access' && this.options.onePerson === false ? { ok: false, code: 'one-person', message: WORDS['one-person'] } : answer
  }

  /**
   * A key of the owner's own, for their computer: from the default service or the one asked for.
   * @returns the key (shown only now) and where it is good; `address` is what the service calls itself, else what this server uses.
   */
  async keyFor(owner: string, name: string, id = this.forNew(owner)): Promise<{ id: string; key: string; owner: string; address: string; service_id: string }> {
    const service = id === undefined ? undefined : this.#services.get(id)
    if (service === undefined) throw this.notConnected(id)
    const made = await ask(service, owner, 'POST', '/v1/keys', { name }, this.options.fetch) as { id: string; key: string; owner: string; address: string | null }
    return { id: made.id, key: made.key, owner: made.owner, address: made.address ?? service.url, service_id: service.id }
  }
  async revokeKey(owner: string, keyId: string, id = this.forNew(owner)): Promise<void> {
    const service = id === undefined ? undefined : this.#services.get(id)
    if (service === undefined) throw this.notConnected(id)
    await ask(service, owner, 'DELETE', `/v1/keys/${encodeURIComponent(keyId)}`, undefined, this.options.fetch)
  }

  async test(given: { address: unknown; key: unknown }): Promise<ServiceCheck> {
    try {
      return await checkService({ url: serviceAddress(given.address), key: keyOf(given.key) }, this.options.fetch)
    } catch (error: unknown) {
      if (error instanceof SandboxServiceError && error.code in WORDS) return { ok: false, code: error.code as ServiceProblem, message: error.message }
      throw error
    }
  }

  /** @returns the one person a new connection is for, or `undefined` for everyone. */
  async #working(connection: Connection, by: string): Promise<string | undefined> {
    const answer = await checkService(connection, this.options.fetch)
    if (!answer.ok) throw problem(answer.code)
    return answer.key?.kind === 'access' && this.options.onePerson === false ? by : undefined
  }

  #sealWith(): string {
    if (this.options.secretsKey === undefined || this.options.secretsKey === '') throw new SandboxServiceError('secrets_off', 'Keys cannot be saved: set AGENTRY_SECRETS_KEY')
    return this.options.secretsKey
  }

  /**
   * Adds a service that answers with the key.
   * @param given.holds_old - it is the one the desktop app was connected to before it could have several.
   */
  async add(given: { name: unknown; address: unknown; key: unknown; holds_old?: boolean }, by: string): Promise<string> {
    const secrets = this.#sealWith()
    const name = nameOf(given.name)
    const url = serviceAddress(given.address)
    const key = keyOf(given.key)
    this.#free(url)
    if (this.#services.size >= SERVICE_LIMIT) throw new SandboxServiceError('limit', `At most ${String(SERVICE_LIMIT)} sandbox services`)
    // The one an older app kept was tried when it was saved: it is taken over also while it is off.
    const only = given.holds_old === true ? undefined : await this.#working({ url, key }, by)
    this.#free(url)
    const id = `sbs_${randomUUID().replaceAll('-', '')}`
    const createdAt = Math.floor(Date.now() / 1000)
    const holdsOld = given.holds_old === true && ![...this.#services.values()].some(service => service.holdsOld)
    await this.options.store().put({ id, body: { name, address: url, created_by: by, created_at: createdAt, ...(only === undefined ? {} : { only }), ...(holdsOld ? { holds_old: true } : {}) }, sealed: sealSecret(secrets, SEAL_OWNER, id, key) })
    this.#services.set(id, this.#service({ id, name, url, key, managed: false, holdsOld, createdBy: by, createdAt, ...(only === undefined ? {} : { only }) }))
    this.#changed()
    return id
  }

  #free(url: string, except?: string): void {
    if ([...this.#services.values()].some(service => service.url === url && service.id !== except)) throw new SandboxServiceError('exists', 'That sandbox service is connected already')
  }

  #changeable(id: string): Service {
    const service = this.#services.get(id)
    if (service === undefined) throw new SandboxServiceError('not_found', 'Sandbox service not found')
    if (service.managed) throw new SandboxServiceError('fixed', 'This one is set in the server\'s configuration (AGENTRY_SANDBOX_URL)')
    return service
  }

  /** Renames it, or gives it another address or key; those must work before they take the place of the old ones. */
  async update(id: string, given: { name?: unknown; address?: unknown; key?: unknown }, by: string): Promise<void> {
    const service = this.#changeable(id)
    const next = { ...service, name: given.name === undefined ? service.name : nameOf(given.name), url: given.address === undefined ? service.url : serviceAddress(given.address), key: given.key === undefined ? service.key : keyOf(given.key) }
    this.#free(next.url, id)
    if (next.url !== service.url || next.key !== service.key) {
      const only = await this.#working(next, by)
      delete next.only
      if (only !== undefined) next.only = only
    }
    if (!this.#services.has(id)) throw new SandboxServiceError('not_found', 'Sandbox service not found')
    await this.options.store().put({ id, body: { name: next.name, address: next.url, created_at: next.createdAt, ...(next.createdBy === undefined ? {} : { created_by: next.createdBy }), ...(next.only === undefined ? {} : { only: next.only }), ...(next.holdsOld ? { holds_old: true } : {}) }, sealed: sealSecret(this.#sealWith(), SEAL_OWNER, id, next.key) })
    this.#services.set(id, this.#service(next))
    this.#checks.delete(id)
    this.#changed()
  }

  /** Forgets the address and key. The sandboxes stay on the service. */
  async remove(id: string): Promise<void> {
    const service = this.#changeable(id)
    await this.options.store().delete(id)
    this.#services.delete(id)
    this.#checks.delete(id)
    this.#gone.set(id, service.name)
    if (this.#chosen === id) {
      await this.options.store().delete(SETTINGS)
      this.#chosen = undefined
    }
    this.#changed()
  }

  async setDefault(id: string | null): Promise<void> {
    if (id !== null && !this.#services.has(id)) throw new SandboxServiceError('not_found', 'Sandbox service not found')
    const at = Math.floor(Date.now() / 1000)
    await this.options.store().put({ id: SETTINGS, body: { default: id, default_at: at }, sealed: null })
    this.#chosen = id
    this.#chosenAt = at
  }
}
