/**
 * A person's own computers, by the windows they share in Agentry Link. A sandbox service keeps the connection; this asks
 * every connected service in the name of the owner, so a person never sees another's computers.
 */
import { SandboxApiError, type WireComputer, type WireComputerApp } from '@agentry/sandbox/client'
import type { SandboxServices } from '../sandbox/services.ts'
import type { OAIMcpTool } from '../types.ts'

const ANSWER_MS = 5_000

/** What the tools of a chat may do on the person's computers. */
export type ComputersMode = 'off' | 'look' | 'use'
export const COMPUTERS_MODES: readonly ComputersMode[] = ['off', 'look', 'use']

/** @returns an error message, or `undefined` when the setting is valid. */
export function validateComputersField(value: unknown): string | undefined {
  return value === undefined || value === null || COMPUTERS_MODES.includes(value as ComputersMode) ? undefined : 'computers must be "off", "look", "use" or null'
}

export interface OwnComputer extends WireComputer { service_id: string }
export interface ComputerCode { code: string; expires_at: number; service_id: string; address: string; /** False: the service is older and gives chats no tools for it. */ tools: boolean }

const LOOK_TOOLS = ['computer_list', 'computer_read', 'computer_zoom']
/** The server names the tools come under: `computer`, and `computer_2` and so on for more services. */
const label = (index: number): string => (index === 0 ? 'computer' : `computer_${String(index + 1)}`)
/** The address for Agentry Link, which keeps only the origin and takes https alone, except on the same computer. */
export function linkAddress(publicUrl: string | undefined): string | undefined {
  try {
    const url = new URL(publicUrl ?? '')
    return url.pathname === '/' && (url.protocol === 'https:' || ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)) ? url.origin : undefined
  } catch { return undefined }
}
/** The part after `mcp__computer__computer_` of a tool of ours. */
export const computerTool = (name: string): string | undefined => /^mcp__computer(?:_\d+)?__computer_(\w+)$/u.exec(name)?.[1]

export class Computers {
  /** The service of each code given out, while the code works. */
  readonly #codes = new Map<string, { serviceId: string; until: number }>()

  /** @param address - this API's own address, when another computer can use it: Agentry Link then connects here, and the service can stay private. */
  constructor(private readonly services: SandboxServices | undefined, private readonly doFetch: typeof fetch = fetch, private readonly address?: string) {}

  /** The service that made a code of ours, once. */
  serviceOfCode(given: unknown): string | undefined {
    const code = typeof given === 'string' ? given.toUpperCase().replace(/[\s-]/gu, '') : ''
    const found = this.#codes.get(code)
    this.#codes.delete(code)
    return found !== undefined && found.until > Date.now() ? found.serviceId : undefined
  }

  async #call<T>(serviceId: string, owner: string, method: string, path = ''): Promise<T> {
    const service = this.services?.get(serviceId)
    if (service === undefined || !this.services!.usable(serviceId, owner)) throw new SandboxApiError(404, 'not_found', 'That sandbox service is not connected')
    let res: Response
    try {
      res = await this.doFetch(`${service.url}/v1/computers${path}`, { method, headers: { Authorization: `Bearer ${service.key}`, 'X-Agentry-Owner': owner }, signal: AbortSignal.timeout(ANSWER_MS) })
    } catch {
      throw new SandboxApiError(0, 'unreachable', `${service.name} is not reachable`)
    }
    if (!res.ok) {
      const error = (await res.json().catch(() => undefined) as { error?: { code?: string; message?: string } } | undefined)?.error
      throw new SandboxApiError(res.status, error?.code ?? 'error', error?.message ?? `${service.name} answered ${String(res.status)}`)
    }
    return (res.status === 204 ? undefined : await res.json()) as T
  }

  /** The owner's computers on every service. `away`: the names of services that did not answer. An older service has none. */
  async list(owner: string): Promise<{ data: OwnComputer[]; away: string[] }> {
    const away: string[] = []
    const found = await Promise.all((this.services?.list(owner) ?? []).map(async ({ id, name }) => {
      try {
        return (await this.#call<{ data: WireComputer[] }>(id, owner, 'GET')).data.map(computer => ({ ...computer, service_id: id }))
      } catch (error: unknown) {
        if (!(error instanceof SandboxApiError && error.status === 404)) away.push(name)
        return []
      }
    }))
    return { data: found.flat(), away }
  }

  /** A code for Agentry Link, from the service asked for or the default one. */
  async newCode(owner: string, serviceId?: string): Promise<ComputerCode> {
    const id = serviceId ?? this.services?.forNew(owner)
    if (id === undefined) throw new SandboxApiError(404, 'not_found', 'No sandbox service is connected')
    const made = await this.#call<{ code: string; expires_at: number; address?: string | null }>(id, owner, 'POST', '/codes')
    const now = Date.now()
    for (const [code, { until }] of this.#codes) if (until <= now) this.#codes.delete(code)
    this.#codes.set(made.code, { serviceId: id, until: made.expires_at * 1000 })
    return { code: made.code, expires_at: made.expires_at, service_id: id, address: this.address ?? made.address ?? this.services!.get(id)!.url, tools: made.address !== undefined }
  }

  async #serviceOf(owner: string, computerId: string): Promise<string> {
    const found = (await this.list(owner)).data.find(computer => computer.id === computerId)
    if (found === undefined) throw new SandboxApiError(404, 'not_found', 'There is no such computer')
    return found.service_id
  }

  /** Where the service serves one shared window of the owner's computer: its video, or control of it by hand. */
  async windowTarget(owner: string, id: string, window: string, kind: 'live' | 'control'): Promise<{ url: string; headers: Record<string, string> }> {
    const service = this.services!.get(await this.#serviceOf(owner, id))!
    return { url: `${service.url}/v1/computers/${encodeURIComponent(id)}/windows/${encodeURIComponent(window)}/${kind}`, headers: { authorization: `Bearer ${service.key}`, 'x-agentry-owner': owner } }
  }

  /** Unticks every window of it. */
  async stop(owner: string, id: string): Promise<void> { await this.#call(await this.#serviceOf(owner, id), owner, 'POST', `/${encodeURIComponent(id)}/stop`) }
  async remove(owner: string, id: string): Promise<void> { await this.#call(await this.#serviceOf(owner, id), owner, 'DELETE', `/${encodeURIComponent(id)}`) }

  /** The programs an agent may ask for there; an error says why there are none. */
  async apps(owner: string, id: string): Promise<WireComputerApp[]> {
    return (await this.#call<{ data: WireComputerApp[] }>(await this.#serviceOf(owner, id), owner, 'GET', `/${encodeURIComponent(id)}/apps`)).data
  }

  /**
   * The services' own tools for a chat, one server for each service that has a computer of the owner. In memory only: they hold
   * the service's key, and say that the person is asked here (`gate.ts`), so mount them only behind it.
   */
  async tools(owner: string, mode: 'look' | 'use'): Promise<OAIMcpTool[]> {
    const ids = [...new Set((await this.list(owner)).data.map(computer => computer.service_id))]
    return ids.map((id, index) => {
      const service = this.services!.get(id)!
      return {
        type: 'mcp', server_label: label(index), required: false,
        transport: { type: 'http', server_url: `${service.url}/mcp`, headers: { Authorization: `Bearer ${service.key}`, 'X-Agentry-Owner': owner, 'X-Agentry-Asked': 'yes' } },
        allowed_tools: mode === 'look' ? LOOK_TOOLS : [...LOOK_TOOLS, 'computer_click', 'computer_type', 'computer_key', 'computer_scroll', 'computer_steps', 'computer_app'],
      }
    })
  }
}
