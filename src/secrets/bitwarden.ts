/**
 * Bitwarden (and Vaultwarden) as a Vault source, through the `bw` command line tool.
 *
 * One connection per owner. The account's API key and master password are sealed in `owner_secrets` (row
 * `source:bitwarden`) and only ever reach `bw` through the child's environment, never its arguments. The session key
 * lives in memory. Lists carry names only; a value is read when a linked secret is used and kept for 60 seconds.
 */
import { createHash } from 'node:crypto'
import { spawn } from 'node:child_process'
import { mkdir, rm } from 'node:fs/promises'
import { join } from 'node:path'
import type { OwnerId } from '../auth/authenticator.ts'
import type { OwnerSecrets } from './owner-secrets.ts'
import { VaultError, type LinkedSource } from './vault.ts'

/** Row name of the sealed account in `owner_secrets`. */
export const BITWARDEN_ROW = 'source:bitwarden'
const CALL_TIMEOUT_MS = 60_000
const LIST_MAX = 500
const LIST_FRESH_MS = 10 * 60_000
const SYNC_FRESH_MS = 60_000
const VALUE_FRESH_MS = 60_000

export type BitwardenErrorCode = 'bitwarden_password' | 'bitwarden_api_key' | 'bitwarden_unreachable' | 'bitwarden_timeout' | 'bitwarden_server' | 'bitwarden_cli_missing' | 'bitwarden_not_connected'

/** A refused Bitwarden request. Messages never contain a credential or a value. */
export class BitwardenError extends Error {
  readonly status: number
  constructor(readonly code: BitwardenErrorCode, message: string) {
    super(message)
    this.name = 'BitwardenError'
    this.status = code === 'bitwarden_cli_missing' ? 501 : 400
  }
}

/** The state of the connection. */
export interface BitwardenStatus {
  kind: 'bitwarden'
  connected: boolean
  server: string | null
  items: number | null
  refreshed_at: number | null
  last_error: string | null
  cli: boolean
}

/** A Bitwarden item without any value. */
export interface BitwardenItem {
  id: string
  name: string
  type: 'login' | 'note' | 'card' | 'identity'
  site?: string
  username?: string
  /** Fields a secret can be linked to: `password`, `username`, `notes`, `totp` (those the item has) and custom field names. */
  fields: string[]
}

/** What to connect with. */
export interface BitwardenConnectInput {
  server_url: string
  client_id: string
  client_secret: string
  master_password: string
}

interface Account { server: string; clientId: string; clientSecret: string; password: string }

interface State {
  account?: Account | undefined
  session?: string | undefined
  list?: BitwardenItem[] | undefined
  count: number | null
  listedAt: number
  syncedAt: number
  refreshedAt: number | null
  lastError: string | null
  values: Map<string, { value: string; at: number }>
  queue: Promise<unknown>
}

interface RunResult { code: number | null; stdout: string; stderr: string }

/** Options for {@link Bitwarden}. */
export interface BitwardenOptions {
  secrets: OwnerSecrets
  /** Folder holding one `bw` data folder per owner. */
  dir: string
  /** The `bw` program; default `AGENTRY_BW_BIN`, else `bw` on PATH. */
  bin?: string | undefined
  /** Timeout of one `bw` call; default 60 s. */
  timeoutMs?: number
  now?: () => number
}

const TYPES = ['login', 'note', 'card', 'identity'] as const

function hostOf(uri: unknown): string | undefined {
  if (typeof uri !== 'string' || uri === '') return undefined
  try {
    const host = new URL(/^[a-z][a-z0-9+.-]*:\/\//iu.test(uri) ? uri : `https://${uri}`).hostname.toLowerCase()
    return host === '' ? undefined : host
  } catch {
    return undefined
  }
}

function summarize(raw: Record<string, unknown>): BitwardenItem | undefined {
  const id = raw['id']
  const name = raw['name']
  if (typeof id !== 'string' || typeof name !== 'string') return undefined
  const type = TYPES[(typeof raw['type'] === 'number' ? raw['type'] : 1) - 1] ?? 'note'
  const login = (raw['login'] ?? {}) as Record<string, unknown>
  const fields: string[] = []
  const username = type === 'login' && typeof login['username'] === 'string' && login['username'] !== '' ? login['username'] : undefined
  if (type === 'login') {
    if (typeof login['password'] === 'string' && login['password'] !== '') fields.push('password')
    if (username !== undefined) fields.push('username')
  }
  if (typeof raw['notes'] === 'string' && raw['notes'] !== '') fields.push('notes')
  if (type === 'login' && typeof login['totp'] === 'string' && login['totp'] !== '') fields.push('totp')
  for (const field of Array.isArray(raw['fields']) ? raw['fields'] as unknown[] : []) {
    const fieldName = (field as Record<string, unknown> | null)?.['name']
    if (typeof fieldName === 'string' && fieldName !== '' && !fields.includes(fieldName)) fields.push(fieldName)
  }
  const uris = Array.isArray(login['uris']) ? login['uris'] as unknown[] : []
  const site = type === 'login' ? uris.map(entry => hostOf((entry as Record<string, unknown> | null)?.['uri'])).find(host => host !== undefined) : undefined
  return { id, name, type, ...(site === undefined ? {} : { site }), ...(username === undefined ? {} : { username }), fields }
}

function valueOf(item: Record<string, unknown>, field: string): string | undefined {
  const login = (item['login'] ?? {}) as Record<string, unknown>
  const text = (value: unknown): string | undefined => typeof value === 'string' && value !== '' ? value : undefined
  if (field === 'password') return text(login['password'])
  if (field === 'username') return text(login['username'])
  if (field === 'notes') return text(item['notes'])
  for (const entry of Array.isArray(item['fields']) ? item['fields'] as unknown[] : []) {
    const record = entry as Record<string, unknown> | null
    if (record?.['name'] === field) return text(record['value'])
  }
  return undefined
}

function privateHost(host: string): boolean {
  return host === 'localhost' || host.endsWith('.local') || !host.includes('.')
    || /^(127|10)\./u.test(host) || /^192\.168\./u.test(host) || /^172\.(1[6-9]|2\d|3[01])\./u.test(host)
}

/** @returns the server URL without a trailing slash. @throws BitwardenError when it is not a usable address. */
export function checkServerUrl(value: unknown): string {
  const bad = new BitwardenError('bitwarden_server', 'server must be an https:// address (http:// only for localhost or a LAN address)')
  if (typeof value !== 'string' || value.trim() === '' || value.length > 300) throw bad
  let url: URL
  try { url = new URL(value.trim()) } catch { throw bad }
  if (url.username !== '' || url.password !== '' || url.search !== '' || url.hash !== '') throw bad
  if (url.protocol === 'http:' && !privateHost(url.hostname)) throw bad
  if (url.protocol !== 'http:' && url.protocol !== 'https:') throw bad
  return url.toString().replace(/\/+$/u, '')
}

/** Bitwarden / Vaultwarden through the `bw` CLI. */
export class Bitwarden implements LinkedSource {
  readonly #secrets: OwnerSecrets
  readonly #dir: string
  readonly #bin: string | undefined
  readonly #timeoutMs: number
  readonly #now: () => number
  readonly #states = new Map<OwnerId, State>()

  constructor(options: BitwardenOptions) {
    this.#secrets = options.secrets
    this.#dir = options.dir
    this.#bin = options.bin
    this.#timeoutMs = options.timeoutMs ?? CALL_TIMEOUT_MS
    this.#now = options.now ?? Date.now
  }

  /** Whether the `bw` program can be started. */
  async cliAvailable(): Promise<boolean> {
    try {
      const result = await this.#spawn(['--version'], {}, 15_000)
      return result.code === 0
    } catch {
      return false
    }
  }

  /** The connection's state; never fails. */
  async status(owner: OwnerId): Promise<BitwardenStatus> {
    const cli = await this.cliAvailable()
    const row = (await this.#secrets.list(owner, BITWARDEN_ROW))[0]
    const state = this.#states.get(owner)
    const server = typeof row?.meta['server'] === 'string' ? row.meta['server'] : null
    return { kind: 'bitwarden', connected: row !== undefined, server, items: row === undefined ? null : state?.count ?? null, refreshed_at: row === undefined ? null : (state?.refreshedAt == null ? null : Math.floor(state.refreshedAt / 1000)), last_error: row === undefined ? null : state?.lastError ?? null, cli }
  }

  /**
   * Check the three credentials against the server and keep them.
   * @throws BitwardenError with a plain-words message; VaultError `secrets_disabled` without a secrets key.
   */
  async connect(owner: OwnerId, input: BitwardenConnectInput): Promise<BitwardenStatus> {
    if (!this.#secrets.enabled) throw new VaultError('secrets_disabled', 'this server cannot store secrets; ask the administrator to set AGENTRY_SECRETS_KEY')
    const server = checkServerUrl(input.server_url)
    for (const [label, value] of [['client_id', input.client_id], ['client_secret', input.client_secret], ['master_password', input.master_password]] as const) {
      if (typeof value !== 'string' || value === '' || value.length > 1000 || /[\0\r\n]/u.test(value)) throw new BitwardenError(label === 'master_password' ? 'bitwarden_password' : 'bitwarden_api_key', `${label} is missing or invalid`)
    }
    if (!await this.cliAvailable()) throw new BitwardenError('bitwarden_cli_missing', 'Bitwarden CLI not installed')
    const account: Account = { server, clientId: input.client_id, clientSecret: input.client_secret, password: input.master_password }
    return await this.#serial(owner, async (state) => {
      state.account = account
      state.session = undefined
      state.values.clear()
      try {
        await this.#login(owner, account, state)
        await this.#sync(owner, state, true)
        await this.#loadList(owner, state, true)
      } catch (error) {
        await this.#spawn(['logout'], this.#env(owner, {})).catch(() => undefined)
        state.session = undefined
        state.account = undefined
        throw error
      }
      await this.#secrets.set(owner, BITWARDEN_ROW, JSON.stringify({ client_id: account.clientId, client_secret: account.clientSecret, password: account.password }), { server })
      state.lastError = null
      return await this.status(owner)
    })
  }

  /** Sync and re-read the item list. @throws BitwardenError when disconnected or the server cannot be reached. */
  async refresh(owner: OwnerId): Promise<BitwardenStatus> {
    return await this.#serial(owner, async (state) => {
      try {
        await this.#sync(owner, state, true)
        await this.#loadList(owner, state, true)
        state.lastError = null
      } catch (error) {
        if (error instanceof BitwardenError && error.code !== 'bitwarden_not_connected') state.lastError = error.message
        throw error
      }
      return await this.status(owner)
    })
  }

  /** Log out, forget the folder and the sealed credentials. Linked secrets stay but resolve to nothing. */
  async disconnect(owner: OwnerId): Promise<void> {
    await this.#serial(owner, async (state) => {
      await this.#spawn(['logout'], this.#env(owner, {})).catch(() => undefined)
      await rm(this.#folder(owner), { recursive: true, force: true })
      await this.#secrets.remove(owner, BITWARDEN_ROW)
      this.#states.delete(owner)
      state.values.clear()
    })
  }

  /** Item summaries (names only), at most 500, filtered by `q` on name, site and username. */
  async items(owner: OwnerId, q?: string): Promise<BitwardenItem[]> {
    return await this.#serial(owner, async (state) => {
      const list = await this.#loadList(owner, state, false)
      const needle = q?.trim().toLowerCase() ?? ''
      const found = needle === '' ? list : list.filter(item => [item.name, item.site ?? '', item.username ?? ''].some(text => text.toLowerCase().includes(needle)))
      return found.slice(0, LIST_MAX)
    })
  }

  async check(owner: OwnerId, itemId: string, field: string): Promise<{ site: string | null; username: string | null }> {
    let list: BitwardenItem[]
    try {
      list = await this.#serial(owner, state => this.#loadList(owner, state, false))
    } catch (error) {
      if (error instanceof BitwardenError) throw new VaultError(error.code === 'bitwarden_not_connected' ? 'bitwarden_not_connected' : 'invalid_source', error.message)
      throw error
    }
    const item = list.find(entry => entry.id === itemId)
    if (item === undefined) throw new VaultError('invalid_source', 'no such Bitwarden item')
    if (!item.fields.includes(field)) throw new VaultError('invalid_source', 'that Bitwarden item has no such field')
    return { site: item.site ?? null, username: item.username ?? null }
  }

  async read(owner: OwnerId, itemId: string, field: string): Promise<string | undefined> {
    try {
      return await this.#serial(owner, state => this.#read(owner, state, itemId, field))
    } catch (error) {
      if (error instanceof BitwardenError) {
        const state = this.#states.get(owner)
        if (state !== undefined && error.code !== 'bitwarden_not_connected') state.lastError = error.message
        return undefined
      }
      throw error
    }
  }

  // --- internals ---------------------------------------------------------------------------------------------

  #state(owner: OwnerId): State {
    let state = this.#states.get(owner)
    if (state === undefined) {
      state = { count: null, listedAt: 0, syncedAt: 0, refreshedAt: null, lastError: null, values: new Map(), queue: Promise.resolve() }
      this.#states.set(owner, state)
    }
    return state
  }

  /** One `bw` job per owner at a time (its data folder is not safe for two). */
  async #serial<T>(owner: OwnerId, job: (state: State) => Promise<T>): Promise<T> {
    const state = this.#state(owner)
    const run = state.queue.then(() => job(state), () => job(state))
    state.queue = run.catch(() => undefined)
    return await run
  }

  #folder(owner: OwnerId): string {
    return join(this.#dir, createHash('sha256').update(owner).digest('hex').slice(0, 24))
  }

  /** The child's whole environment: PATH, the data folder and the variables of this call. */
  #env(owner: OwnerId, extra: Record<string, string>): Record<string, string> {
    return { PATH: process.env['PATH'] ?? '', BITWARDENCLI_APPDATA_DIR: this.#folder(owner), BW_NOINTERACTION: 'true', ...extra }
  }

  async #spawn(args: string[], env: Record<string, string>, timeoutMs = this.#timeoutMs): Promise<RunResult> {
    const bin = this.#bin ?? process.env['AGENTRY_BW_BIN'] ?? 'bw'
    return await new Promise<RunResult>((resolve, reject) => {
      const child = spawn(bin, args, { env: { PATH: process.env['PATH'] ?? '', ...env }, stdio: ['ignore', 'pipe', 'pipe'] })
      let stdout = ''
      let stderr = ''
      let done = false
      const finish = (action: () => void): void => {
        if (done) return
        done = true
        clearTimeout(timer)
        action()
      }
      const timer = setTimeout(() => {
        child.kill('SIGKILL')
        finish(() => { reject(new BitwardenError('bitwarden_timeout', 'Bitwarden did not answer in time')) })
      }, timeoutMs)
      child.stdout.on('data', (chunk: Buffer) => { if (stdout.length < 64 * 1024 * 1024) stdout += chunk.toString('utf8') })
      child.stderr.on('data', (chunk: Buffer) => { if (stderr.length < 64 * 1024) stderr += chunk.toString('utf8') })
      child.on('error', (error: NodeJS.ErrnoException) => {
        finish(() => { reject(error.code === 'ENOENT' ? new BitwardenError('bitwarden_cli_missing', 'Bitwarden CLI not installed') : error) })
      })
      child.on('close', code => { finish(() => { resolve({ code, stdout, stderr }) }) })
    })
  }

  /** Map a failed call to words. Never repeats the CLI's text, which could quote an input. */
  #fail(result: RunResult): BitwardenError {
    const text = `${result.stderr}\n${result.stdout}`
    if (/invalid master password|master password is (incorrect|invalid)|incorrect master password/iu.test(text)) return new BitwardenError('bitwarden_password', 'The master password was refused.')
    if (/client_id or client_secret|invalid_client|api key|invalid client/iu.test(text)) return new BitwardenError('bitwarden_api_key', 'Bitwarden refused the API key.')
    if (/not logged in|vault is locked|\blocked\b|session key|not authenticated/iu.test(text)) return new BitwardenError('bitwarden_not_connected', 'Bitwarden needs signing in again.')
    return new BitwardenError('bitwarden_unreachable', 'Bitwarden could not be reached or did not accept the request.')
  }

  async #loginFresh(owner: OwnerId, account: Account): Promise<string> {
    const config = await this.#spawn(['config', 'server', account.server], this.#env(owner, {}))
    if (config.code !== 0) throw this.#fail(config)
    const login = await this.#spawn(['login', '--apikey'], this.#env(owner, { BW_CLIENTID: account.clientId, BW_CLIENTSECRET: account.clientSecret }))
    if (login.code !== 0 && !/already logged in/iu.test(`${login.stderr}${login.stdout}`)) throw this.#fail(login)
    return await this.#unlock(owner, account)
  }

  async #unlock(owner: OwnerId, account: Account): Promise<string> {
    const unlock = await this.#spawn(['unlock', '--passwordenv', 'BW_PASSWORD', '--raw'], this.#env(owner, { BW_PASSWORD: account.password }))
    if (unlock.code !== 0 || unlock.stdout.trim() === '') throw this.#fail(unlock)
    return unlock.stdout.trim()
  }

  /** Log out, then sign in with the API key and unlock. */
  async #login(owner: OwnerId, account: Account, state: State): Promise<void> {
    await mkdir(this.#folder(owner), { recursive: true, mode: 0o700 })
    await this.#spawn(['logout'], this.#env(owner, {})).catch(() => undefined)
    state.session = await this.#loginFresh(owner, account)
  }

  async #accountOf(owner: OwnerId, state: State): Promise<Account> {
    if (state.account !== undefined) return state.account
    const row = (await this.#secrets.list(owner, BITWARDEN_ROW))[0]
    const sealed = row === undefined ? undefined : await this.#secrets.get(owner, BITWARDEN_ROW)
    if (row === undefined || sealed === undefined || typeof row.meta['server'] !== 'string') throw new BitwardenError('bitwarden_not_connected', 'Bitwarden is not connected.')
    const parsed = JSON.parse(sealed) as Record<string, string>
    state.account = { server: row.meta['server'], clientId: parsed['client_id'] ?? '', clientSecret: parsed['client_secret'] ?? '', password: parsed['password'] ?? '' }
    return state.account
  }

  /** Run a `bw` call with the session; on "locked" or "not logged in", sign in once more and retry once. */
  async #authed(owner: OwnerId, state: State, args: string[]): Promise<RunResult> {
    const account = await this.#accountOf(owner, state)
    if (state.session === undefined) state.session = await this.#unlock(owner, account).catch(async () => await this.#loginFresh(owner, account))
    let result = await this.#spawn(args, this.#env(owner, { BW_SESSION: state.session }))
    if (result.code !== 0 && this.#fail(result).code === 'bitwarden_not_connected') {
      state.session = await this.#unlock(owner, account).catch(async () => await this.#loginFresh(owner, account))
      result = await this.#spawn(args, this.#env(owner, { BW_SESSION: state.session }))
    }
    return result
  }

  async #sync(owner: OwnerId, state: State, force: boolean): Promise<void> {
    if (!force && this.#now() - state.syncedAt < SYNC_FRESH_MS) return
    const result = await this.#authed(owner, state, ['sync'])
    if (result.code !== 0) throw this.#fail(result)
    state.syncedAt = this.#now()
  }

  async #loadList(owner: OwnerId, state: State, force: boolean): Promise<BitwardenItem[]> {
    if (!force && state.list !== undefined && this.#now() - state.listedAt < LIST_FRESH_MS) return state.list
    await this.#sync(owner, state, force)
    const result = await this.#authed(owner, state, ['list', 'items'])
    if (result.code !== 0) throw this.#fail(result)
    let raw: unknown
    try { raw = JSON.parse(result.stdout) } catch { throw new BitwardenError('bitwarden_unreachable', 'Bitwarden answered with something unreadable.') }
    if (!Array.isArray(raw)) throw new BitwardenError('bitwarden_unreachable', 'Bitwarden answered with something unreadable.')
    // Values are dropped here: only names and field names stay.
    const list = (raw as Array<Record<string, unknown>>).map(summarize).filter((item): item is BitwardenItem => item !== undefined)
    state.list = list
    state.count = list.length
    state.listedAt = this.#now()
    state.refreshedAt = this.#now()
    return list
  }

  async #read(owner: OwnerId, state: State, itemId: string, field: string): Promise<string | undefined> {
    const key = `${itemId}\0${field}`
    const cached = state.values.get(key)
    if (cached !== undefined && this.#now() - cached.at < VALUE_FRESH_MS) return cached.value
    await this.#accountOf(owner, state)
    await this.#sync(owner, state, false)
    let value: string | undefined
    if (field === 'totp') {
      const result = await this.#authed(owner, state, ['get', 'totp', itemId])
      value = result.code === 0 && result.stdout.trim() !== '' ? result.stdout.trim() : undefined
    } else {
      const result = await this.#authed(owner, state, ['get', 'item', itemId])
      if (result.code !== 0) {
        const error = this.#fail(result)
        if (error.code === 'bitwarden_unreachable' && /not found/iu.test(result.stderr)) value = undefined
        else throw error
      } else {
        try { value = valueOf(JSON.parse(result.stdout) as Record<string, unknown>, field) } catch { value = undefined }
      }
    }
    if (value === undefined) {
      state.lastError = 'A linked secret\'s Bitwarden item or field is missing.'
      return undefined
    }
    state.values.set(key, { value, at: this.#now() })
    return value
  }
}
