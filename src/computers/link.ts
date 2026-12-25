/**
 * The way a person's computer reaches a sandbox service through this API, so the service can stay private.
 *
 * - The desktop app opens `GET /agents/computers/socket` with its Agentry key and an id of its own. This API registers the
 *   computer at the service for that person, keeps the computer's key sealed, and passes the connection on.
 * - Agentry Link opens the service's own addresses (`/computers/link`, `/computers/socket`) here. Its key names the service.
 *
 * Nothing on the line is read here.
 */
import { AsyncLocalStorage } from 'node:async_hooks'
import type { IncomingMessage } from 'node:http'
import type { Duplex } from 'node:stream'
import { SandboxApiError } from '@agentry/sandbox/client'
import { bearerToken, requireAnyRole, type Authenticator, type OwnerId } from '../auth/authenticator.ts'
import { pipeUpgrade, refuseUpgrade } from '../gateway/upgrade.ts'
import type { SandboxServices } from '../sandbox/services.ts'
import type { OwnerSecrets } from '../secrets/owner-secrets.ts'
import type { Computers } from './computers.ts'

export const DEVICE_HEADER = 'x-agentry-device'
const NAME_HEADER = 'x-agentry-device-name'
export const DEVICE = /^[\w-]{8,64}$/u
const SECRET = 'computer:'
/** `agl_<service id>.<the service's own key of that computer>`. */
const LINK_KEY = /^agl_([\w-]+)\.(.+)$/u
const ANSWER_MS = 10_000
/** A key that was taken back ends the connection this soon at the latest. */
const CHECK_MS = 15_000
const WRONG_TRIES = 5
const WRONG_MS = 60_000

interface Saved { service_id: string; id: string; name: string; key: string }

/** What the desktop app calls its computer. */
export function deviceName(req: IncomingMessage): string {
  try { return decodeURIComponent(String(req.headers[NAME_HEADER] ?? '')).replace(/[\s\p{Cc}]+/gu, ' ').trim().slice(0, 60) } catch { return '' }
}

/** The desktop app a request came from. */
const from = new AsyncLocalStorage<{ owner: string; device: string }>()
/** The computers whose desktop app is connected now, by person and app. */
const connected = new Map<string, { id: string; name: string }>()
/** Which app the newest message of a chat was typed in. Absent: a phone, a browser, a schedule. */
const typedOn = new Map<string, string>()
const keyOf = (owner: string, device: string): string => `${owner}\n${device}`

/** Runs a request so that a chat it writes to knows the computer it was typed on. */
export function fromDevice<T>(req: IncomingMessage, owner: string, run: () => T): T {
  const device = req.headers[DEVICE_HEADER]
  return typeof device === 'string' && DEVICE.test(device) ? from.run({ owner, device }, run) : run()
}
/** A message goes into the chat now. */
export function noteTyped(sessionId: string): void {
  const now = from.getStore()
  if (now === undefined) typedOn.delete(sessionId)
  else typedOn.set(sessionId, keyOf(now.owner, now.device))
}
/** The shared computer the chat's newest message was typed on. */
export function typedComputer(sessionId: string): { id: string; name: string } | undefined {
  const key = typedOn.get(sessionId)
  return key === undefined ? undefined : connected.get(key)
}

export interface ComputerLinkOptions {
  authenticator: Authenticator
  services: SandboxServices | undefined
  computers: Computers
  secrets: Pick<OwnerSecrets, 'get' | 'set' | 'remove'>
  /** Makes sure the store knows the person. */
  known?(owner: OwnerId): Promise<void>
  warn?(message: string): void
  fetch?: typeof fetch
  checkMs?: number
}

export class ComputerLink {
  readonly #options: ComputerLinkOptions
  /** One registration of an app at a time, so two connections do not make two computers. */
  readonly #making = new Map<string, Promise<Saved>>()
  #wrong: number[] = []

  constructor(options: ComputerLinkOptions) { this.#options = options }

  async #redeem(serviceId: string, code: unknown, name: unknown): Promise<{ status: number; body: Record<string, unknown> }> {
    const service = this.#options.services?.get(serviceId)
    if (service === undefined) throw new SandboxApiError(404, 'not_found', 'That sandbox service is not connected')
    const res = await (this.#options.fetch ?? fetch)(`${service.url}/v1/computers/link`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ code, name }), signal: AbortSignal.timeout(ANSWER_MS),
    }).catch(() => { throw new SandboxApiError(0, 'unreachable', `${service.name} is not reachable`) })
    return { status: res.status, body: await res.json().catch(() => ({})) as Record<string, unknown> }
  }

  /** The computer of a desktop app at the person's service, made at its first connection. */
  async #own(owner: OwnerId, device: string, name: string): Promise<Saved> {
    const kept = await this.#options.secrets.get(owner, `${SECRET}${device}`)
    if (kept !== undefined) {
      const saved = JSON.parse(kept) as Saved
      if (this.#options.services?.get(saved.service_id) !== undefined && this.#options.services.usable(saved.service_id, owner)) return saved
    }
    const making = keyOf(owner, device)
    const running = this.#making.get(making)
    if (running !== undefined) return running
    const make = (async () => {
      const { code, service_id: serviceId } = await this.#options.computers.newCode(owner)
      const { status, body } = await this.#redeem(serviceId, code, name)
      if (status !== 201 || typeof body['key'] !== 'string') {
        const said = (body['error'] as { message?: unknown } | undefined)?.message
        throw new SandboxApiError(status, 'not_connected', typeof said === 'string' ? said : 'The sandbox service did not take this computer')
      }
      const saved: Saved = { service_id: serviceId, id: String(body['id']), name: String(body['name']), key: body['key'] }
      await this.#options.secrets.set(owner, `${SECRET}${device}`, JSON.stringify(saved))
      return saved
    })()
    this.#making.set(making, make)
    try { return await make } finally { this.#making.delete(making) }
  }

  /** `GET /agents/computers/socket`, for the desktop app. */
  async app(req: IncomingMessage, socket: Duplex, head: Buffer): Promise<void> {
    socket.on('error', () => socket.destroy())
    const may = async () => requireAnyRole(await this.#options.authenticator.authenticate(req), ['agentry-user', 'agentry-admin'])
    try {
      const auth = await may()
      if (!auth.ok) return refuseUpgrade(socket, auth.status, auth.code, auth.message)
      const { owner } = auth.principal
      const device = req.headers[DEVICE_HEADER]
      if (typeof device !== 'string' || !DEVICE.test(device)) return refuseUpgrade(socket, 400, 'invalid_device', `${DEVICE_HEADER} must be 8 to 64 letters, digits, - or _`)
      const name = deviceName(req)
      await this.#options.known?.(owner)
      const mine = await this.#own(owner, device, name)
      const service = this.#options.services!.get(mine.service_id)!
      pipeUpgrade(req, socket, head, {
        url: `${service.url}/v1/computers/socket`, headers: { authorization: `Bearer ${mine.key}` }, problem: `${service.name} is not reachable.`,
        refused: (status) => {
          if (status !== 401) return false
          // The person removed this computer. Its app is told, and makes a new one only when it is turned on again.
          void this.#options.secrets.remove(owner, `${SECRET}${device}`).catch(() => undefined)
          refuseUpgrade(socket, 401, 'computer_removed', 'This computer was removed from Agentry.')
          return true
        },
        opened: (end) => {
          const here = { id: mine.id, name: mine.name }
          connected.set(keyOf(owner, device), here)
          const check = setInterval(() => { void may().then((now) => { if (!now.ok || now.principal.owner !== owner) end() }, () => undefined) }, this.#options.checkMs ?? CHECK_MS)
          return () => {
            clearInterval(check)
            if (connected.get(keyOf(owner, device)) === here) connected.delete(keyOf(owner, device))
          }
        },
      })
    } catch (error: unknown) {
      if (socket.destroyed) return
      const known = error instanceof SandboxApiError
      if (!known) this.#options.warn?.(`agents-api: a computer could not be connected: ${error instanceof Error ? error.message : 'error'}`)
      refuseUpgrade(socket, known && error.status !== 0 && error.status < 500 ? 409 : 502, known ? error.code : 'not_connected', known ? error.message : 'This computer could not be connected.')
    }
  }

  /** `POST /computers/link`, for Agentry Link: the code is the credential, and only codes this API gave out are passed on. */
  async link(code: unknown, name: unknown): Promise<{ status: number; body: Record<string, unknown> }> {
    const no = (status: number, message: string) => ({ status, body: { error: { type: 'invalid_request_error', code: 'code_refused', message } } })
    const now = Date.now()
    this.#wrong = this.#wrong.filter(at => at > now - WRONG_MS)
    if (this.#wrong.length >= WRONG_TRIES) return no(429, 'Too many wrong codes. Wait a minute and try again.')
    const serviceId = this.#options.computers.serviceOfCode(code)
    if (serviceId === undefined) {
      this.#wrong.push(now)
      return no(400, 'This code is wrong, used or too old. Make a new one on the page.')
    }
    try {
      const { status, body } = await this.#redeem(serviceId, code, name)
      return { status, body: typeof body['key'] === 'string' ? { ...body, key: `agl_${serviceId}.${body['key']}` } : body }
    } catch (error: unknown) {
      return no(502, error instanceof SandboxApiError ? error.message : 'The sandbox service is not reachable.')
    }
  }

  /** `GET /computers/socket`, for Agentry Link. */
  linked(req: IncomingMessage, socket: Duplex, head: Buffer): void {
    socket.on('error', () => socket.destroy())
    const [, serviceId, key] = LINK_KEY.exec(bearerToken(req) ?? '') ?? []
    const service = serviceId === undefined ? undefined : this.#options.services?.get(serviceId)
    if (service === undefined || key === undefined) return refuseUpgrade(socket, 401, 'unauthorized', 'This computer is not connected.')
    pipeUpgrade(req, socket, head, {
      url: `${service.url}/v1/computers/socket`, headers: { authorization: `Bearer ${key}` }, problem: `${service.name} is not reachable.`,
      refused: (status) => {
        if (status !== 401) return false
        refuseUpgrade(socket, 401, 'unauthorized', 'This computer was removed.')
        return true
      },
    })
  }
}
