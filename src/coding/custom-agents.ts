/**
 * The owner's own ACP agents ("Add agent" under Connect agents): a name, a program and its arguments, and optional
 * environment variables. They are owner secret rows (`coding-agent:<id>`, so every store kind and the sealing are the
 * ones the Vault uses): the sealed value holds the environment, the row's meta the rest and the last check. The
 * environment's values never leave this module except to start the agent on This computer.
 */
import { randomUUID } from 'node:crypto'
import { isAbsolute as isAbsolutePosix, win32 } from 'node:path'
import type { OwnerId } from '../auth/authenticator.ts'
import type { OwnerSecrets } from '../secrets/owner-secrets.ts'
import { CUSTOM_TOOL_PREFIX, isCustomToolId, type AcpAgent } from './acp-agents.ts'
import type { AcpCheckResult } from './acp-check.ts'
import type { HarnessModel, ModelsState } from './harness.ts'

const PREFIX = 'coding-agent:'
/** Most custom agents one owner may keep. */
export const MAX_CUSTOM_AGENTS = 20

/** What the web app sees of a custom agent: never an environment value. */
export interface CustomAgent {
  id: string
  name: string
  command: string
  args: string[]
  /** The names of the environment variables set for it. */
  env_names: string[]
  created_at: number
  updated_at: number
  /** The last Check, or `null` when it was never checked or changed since. */
  check: { at: number; ok: boolean; name?: string; version?: string; models?: HarnessModel[]; models_state?: ModelsState; default_model?: string; needs_sign_in?: boolean; error?: string } | null
}

/** What may be saved. */
export interface CustomAgentInput {
  name: string
  command: string
  args: string[]
  /** A value of `null` keeps the stored value of that name (an edit that leaves a secret alone). */
  env: Record<string, string | null>
}

export type Validated = { ok: true; input: CustomAgentInput } | { ok: false; message: string }

const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,99}$/u
const BLOCKED_ENV = /^(?:AGENTRY_|DSH_)/iu
const SHELL_CHARS = /[;&|<>`$"'*?\n\r\0]/u
const CONTROL = /[\u0000-\u001f\u007f]/u

/**
 * Check a body for create or update. No shell strings: `command` is one program (a name on the PATH, or an absolute
 * path), `args` is a list.
 */
export function validateCustomAgent(body: Record<string, unknown>, partial: boolean): Validated {
  const has = (key: string): boolean => body[key] !== undefined
  const name = body['name']
  const command = body['command']
  if (!partial || has('name')) {
    if (typeof name !== 'string' || name.trim() === '' || name.trim().length > 60 || CONTROL.test(name)) return { ok: false, message: 'name must be 1 to 60 characters' }
  }
  if (!partial || has('command')) {
    if (typeof command !== 'string' || command.trim() === '') return { ok: false, message: 'command must name a program' }
    const value = command.trim()
    const absolute = isAbsolutePosix(value) || win32.isAbsolute(value)
    if (value.length > 300 || CONTROL.test(value) || SHELL_CHARS.test(value) || (!absolute && /\s/u.test(value))) return { ok: false, message: 'command must be one program name or an absolute path; put its arguments in args' }
  }
  const args = body['args']
  if (args !== undefined && (!Array.isArray(args) || args.length > 50 || args.some(arg => typeof arg !== 'string' || arg.length > 2000 || arg.includes('\0')))) return { ok: false, message: 'args must be a list of at most 50 strings' }
  const env = body['env']
  const kept: Record<string, string | null> = {}
  if (env !== undefined) {
    if (typeof env !== 'object' || env === null || Array.isArray(env)) return { ok: false, message: 'env must be an object of names and values' }
    const entries = Object.entries(env as Record<string, unknown>)
    if (entries.length > 30) return { ok: false, message: 'env may hold at most 30 variables' }
    for (const [key, value] of entries) {
      if (!ENV_NAME.test(key) || BLOCKED_ENV.test(key)) return { ok: false, message: `"${key}" is not a usable environment variable name` }
      if (value !== null && (typeof value !== 'string' || value.length > 4000 || value.includes('\0'))) return { ok: false, message: `the value of ${key} must be a string of at most 4000 characters` }
      kept[key] = value as string | null
    }
  }
  return { ok: true, input: { name: typeof name === 'string' ? name.trim() : '', command: typeof command === 'string' ? command.trim() : '', args: Array.isArray(args) ? args as string[] : [], env: kept } }
}

const rowName = (id: string): string => `${PREFIX}${id}`
const isId = (id: string): boolean => /^[a-z0-9]{8}$/u.test(id)

interface Meta {
  name: string
  command: string
  args: string[]
  env_names: string[]
  created_at: number
  check?: CustomAgent['check']
}

function readMeta(meta: Record<string, unknown>): Meta | undefined {
  const { name, command, args, env_names: envNames, created_at: createdAt } = meta
  if (typeof name !== 'string' || typeof command !== 'string' || !Array.isArray(args) || !Array.isArray(envNames) || typeof createdAt !== 'number') return undefined
  const check = typeof meta['check'] === 'object' && meta['check'] !== null ? meta['check'] as CustomAgent['check'] : null
  return { name, command, args: args.filter((arg): arg is string => typeof arg === 'string'), env_names: envNames.filter((entry): entry is string => typeof entry === 'string'), created_at: createdAt, check }
}

export class CustomAgents {
  constructor(private readonly secrets: OwnerSecrets) {}

  get enabled(): boolean { return this.secrets.enabled }

  async list(owner: OwnerId): Promise<CustomAgent[]> {
    const rows = await this.secrets.list(owner, PREFIX)
    const out: CustomAgent[] = []
    for (const row of rows) {
      const meta = readMeta(row.meta)
      if (meta === undefined) continue
      out.push({ id: row.name.slice(PREFIX.length), ...meta, check: meta.check ?? null, updated_at: row.updated_at })
    }
    return out.sort((a, b) => a.created_at - b.created_at || a.id.localeCompare(b.id))
  }

  async get(owner: OwnerId, id: string): Promise<CustomAgent | undefined> {
    if (!isId(id)) return undefined
    return (await this.list(owner)).find(agent => agent.id === id)
  }

  /** The owner's agents as ACP agents under the tool id `custom:<id>`; the environment is read only when one is started. */
  async acpAgents(owner: OwnerId): Promise<AcpAgent[]> {
    return (await this.list(owner)).map(agent => this.#asAcp(owner, agent))
  }

  /** @returns the owner's agent for a `custom:<id>` tool id; `undefined` for any other id or another owner's agent. */
  async acpAgentOf(owner: OwnerId, toolId: string): Promise<AcpAgent | undefined> {
    if (!isCustomToolId(toolId)) return undefined
    const agent = await this.get(owner, toolId.slice(CUSTOM_TOOL_PREFIX.length))
    return agent === undefined ? undefined : this.#asAcp(owner, agent)
  }

  #asAcp(owner: OwnerId, agent: CustomAgent): AcpAgent {
    return { id: `${CUSTOM_TOOL_PREFIX}${agent.id}`, name: agent.name, command: agent.command, args: agent.args, source: 'custom', loadEnv: () => this.env(owner, agent.id) }
  }

  /** The stored environment (values), for starting the agent. */
  async env(owner: OwnerId, id: string): Promise<Record<string, string>> {
    if (!isId(id)) return {}
    const value = await this.secrets.get(owner, rowName(id))
    return parseEnv(value)
  }

  /** @throws SecretsDisabledError without `secrets.key`; Error with `code` `too_many` at the limit. */
  async create(owner: OwnerId, input: CustomAgentInput): Promise<CustomAgent> {
    if ((await this.list(owner)).length >= MAX_CUSTOM_AGENTS) throw new TooManyAgents()
    const id = randomUUID().replaceAll('-', '').slice(0, 8)
    const env = withoutNulls(input.env)
    await this.#save(owner, id, { name: input.name, command: input.command, args: input.args, env_names: Object.keys(env), created_at: Math.floor(Date.now() / 1000) }, env)
    return (await this.get(owner, id))!
  }

  /** Change fields; a changed program, arguments or environment forgets the last check. @returns `undefined` for an unknown id. */
  async update(owner: OwnerId, id: string, change: Partial<CustomAgentInput>): Promise<CustomAgent | undefined> {
    const current = await this.get(owner, id)
    if (current === undefined) return undefined
    const stored = await this.env(owner, id)
    let env = stored
    if (change.env !== undefined) {
      env = {}
      for (const [key, value] of Object.entries(change.env)) {
        const kept = value ?? stored[key]
        if (kept !== undefined) env[key] = kept
      }
    }
    const next = { name: change.name ?? current.name, command: change.command ?? current.command, args: change.args ?? current.args }
    const changed = next.command !== current.command || JSON.stringify(next.args) !== JSON.stringify(current.args) || JSON.stringify(env) !== JSON.stringify(stored)
    await this.#save(owner, id, { ...next, env_names: Object.keys(env), created_at: current.created_at, ...(changed || current.check === null ? {} : { check: current.check }) }, env)
    return await this.get(owner, id)
  }

  async remove(owner: OwnerId, id: string): Promise<boolean> {
    if ((await this.get(owner, id)) === undefined) return false
    await this.secrets.remove(owner, rowName(id))
    return true
  }

  /** Keep a check's answer with the agent (no environment value is in it). */
  async recordCheck(owner: OwnerId, id: string, result: AcpCheckResult): Promise<void> {
    const current = await this.get(owner, id)
    if (current === undefined) return
    const check: NonNullable<CustomAgent['check']> = { at: Math.floor(Date.now() / 1000), ok: result.ok, ...(result.name === undefined ? {} : { name: result.name }), ...(result.version === undefined ? {} : { version: result.version }), ...(result.models === undefined ? {} : { models: result.models }), ...(result.models_state === undefined ? {} : { models_state: result.models_state }), ...(result.default_model === undefined ? {} : { default_model: result.default_model }), ...(result.needs_sign_in === undefined ? {} : { needs_sign_in: result.needs_sign_in }), ...(result.error === undefined ? {} : { error: result.error }) }
    await this.secrets.setMeta(owner, rowName(id), { name: current.name, command: current.command, args: current.args, env_names: current.env_names, created_at: current.created_at, check })
  }

  async #save(owner: OwnerId, id: string, meta: Omit<Meta, 'check'> & { check?: CustomAgent['check'] }, env: Record<string, string>): Promise<void> {
    await this.secrets.set(owner, rowName(id), JSON.stringify({ env }), meta)
  }
}

export class TooManyAgents extends Error {
  constructor() { super(`at most ${String(MAX_CUSTOM_AGENTS)} custom agents`) }
}

function withoutNulls(env: Record<string, string | null>): Record<string, string> {
  return Object.fromEntries(Object.entries(env).filter((entry): entry is [string, string] => entry[1] !== null))
}

function parseEnv(value: string | undefined): Record<string, string> {
  if (value === undefined) return {}
  try {
    const parsed = JSON.parse(value) as { env?: unknown }
    if (typeof parsed.env !== 'object' || parsed.env === null) return {}
    return Object.fromEntries(Object.entries(parsed.env as Record<string, unknown>).filter((entry): entry is [string, string] => typeof entry[1] === 'string'))
  } catch {
    return {}
  }
}
