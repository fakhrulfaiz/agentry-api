/**
 * The Vault: an owner's keys and tokens that agents use without seeing them. Values are sealed in `owner_secrets`
 * as `vault:<NAME>` rows (see {@link OwnerSecrets}); `meta` holds the note and which agents may use each one. Plain
 * values leave this module only through {@link Vault.granted}, for writing into a sandbox and for masking.
 */
import type { OwnerId } from '../auth/authenticator.ts'
import type { OwnerSecrets } from './owner-secrets.ts'

/** Row-name prefix of Vault secrets in `owner_secrets`. */
export const VAULT_PREFIX = 'vault:'
/** Shortest value; shorter ones could not be masked safely in command output. */
export const VAULT_VALUE_MIN = 4
/** Longest value, in UTF-8 bytes. */
export const VAULT_VALUE_MAX = 16 * 1024
const NOTE_MAX = 200
const NAME = /^[A-Z][A-Z0-9_]{0,63}$/u

/** Whether `name` is a valid Vault secret name (environment-variable style). */
export function isSecretName(name: string): boolean {
  return NAME.test(name)
}

export type VaultErrorCode = 'invalid_name' | 'invalid_value' | 'invalid_note' | 'invalid_agents' | 'invalid_site' | 'invalid_username' | 'invalid_source' | 'bitwarden_not_connected' | 'not_found' | 'secrets_disabled'

/** `value` is one secret (a key or password); `login` is a site with a username and a password. */
export type VaultKind = 'value' | 'login'
const USERNAME_MAX = 200

/** A refused Vault request. Messages never contain a value. */
export class VaultError extends Error {
  readonly status: number
  constructor(readonly code: VaultErrorCode, message: string) {
    super(message)
    this.name = 'VaultError'
    this.status = code === 'not_found' ? 404 : code === 'secrets_disabled' ? 501 : 400
  }
}

/** Where a linked secret's value lives: one field of one Bitwarden item. */
export interface VaultSourceRef {
  kind: 'bitwarden'
  item_id: string
  /** `password` | `username` | `notes` | `totp` | a custom field name. */
  field: string
}

/**
 * An outside password manager the Vault can read values from. Values are read on use and never stored here.
 */
export interface LinkedSource {
  /**
   * Check that the item has the field.
   * @returns the item's site and username (for a login), without any value.
   * @throws VaultError (`invalid_source`, `bitwarden_not_connected`) when it cannot be linked.
   */
  check(owner: OwnerId, itemId: string, field: string): Promise<{ site: string | null; username: string | null }>
  /** The value, or `undefined` when the source is disconnected or the item or field is gone. */
  read(owner: OwnerId, itemId: string, field: string): Promise<string | undefined>
}

/** What may be shown about a secret. */
export interface VaultSecretInfo {
  name: string
  kind: VaultKind
  /** A login's site (host name); null for a value. */
  site: string | null
  /** A login's username (not secret, shown back); null for a value. */
  username: string | null
  note: string | null
  agents: 'all' | string[]
  last4: string
  /** `'bitwarden'` when the value is read from Bitwarden on use (no `last4`); otherwise null. */
  source: 'bitwarden' | null
  /** Which item and field a linked secret reads; null when not linked. */
  source_ref: { item_id: string; field: string } | null
  created_at: number
  updated_at: number
}

/** A change to a secret; omitted `value` (or, for a login, `password`, `username`, `site`) keeps the stored one. */
export interface VaultSecretInput {
  kind?: VaultKind
  value?: string
  /** Login only: a URL or host name; stored as the host name. */
  site?: string
  username?: string
  password?: string
  note?: string | null
  agents?: 'all' | string[]
  /** Link the secret to a Bitwarden item instead of storing a value (a login links its password). */
  source?: { kind: 'bitwarden'; item_id: string; field: string } | undefined
}

interface Meta { kind: VaultKind; site: string | null; username: string | null; note: string | null; agents: 'all' | string[]; source: VaultSourceRef | null }

function sourceOf(raw: unknown): VaultSourceRef | null {
  if (raw === null || typeof raw !== 'object') return null
  const { kind, item_id, field } = raw as Record<string, unknown>
  return kind === 'bitwarden' && typeof item_id === 'string' && typeof field === 'string' ? { kind, item_id, field } : null
}

function metaOf(raw: Record<string, unknown>): Meta {
  const agents = raw['agents']
  const login = raw['kind'] === 'login'
  return {
    kind: login ? 'login' : 'value',
    site: login && typeof raw['site'] === 'string' ? raw['site'] : null,
    username: login && typeof raw['username'] === 'string' ? raw['username'] : null,
    note: typeof raw['note'] === 'string' && raw['note'] !== '' ? raw['note'] : null,
    agents: Array.isArray(agents) ? agents.filter((id): id is string => typeof id === 'string') : 'all',
    source: sourceOf(raw['source']),
  }
}

function checkValue(value: unknown, label = 'value'): string {
  if (typeof value !== 'string') throw new VaultError('invalid_value', `${label} must be a string`)
  if (value === '***') throw new VaultError('invalid_value', `${label} is the mask shown for a hidden value; enter the real ${label}`)
  const bytes = Buffer.byteLength(value, 'utf8')
  if (value.trim().length < VAULT_VALUE_MIN) throw new VaultError('invalid_value', `${label} must be at least ${String(VAULT_VALUE_MIN)} characters`)
  if (bytes > VAULT_VALUE_MAX) throw new VaultError('invalid_value', `${label} must be at most ${String(VAULT_VALUE_MAX)} bytes`)
  return value
}

/** @returns the host name of a URL or host name, lower case. */
export function checkSite(site: unknown): string {
  if (typeof site !== 'string' || site.trim() === '' || site.length > 300) throw new VaultError('invalid_site', 'site must be a web address or host name, such as news.ycombinator.com')
  const text = site.trim()
  try {
    const host = new URL(/^[a-z][a-z0-9+.-]*:\/\//iu.test(text) ? text : `https://${text}`).hostname.toLowerCase()
    if (host === '' || !host.includes('.') && host !== 'localhost') throw new Error('no host')
    return host
  } catch {
    throw new VaultError('invalid_site', 'site must be a web address or host name, such as news.ycombinator.com')
  }
}

export function checkUsername(username: unknown): string {
  if (typeof username !== 'string' || username.trim() === '' || username.length > USERNAME_MAX || /[\r\n\0]/u.test(username)) {
    throw new VaultError('invalid_username', `username must be one line of text of at most ${String(USERNAME_MAX)} characters`)
  }
  return username
}

function checkNote(note: unknown): string | null {
  if (note === null || note === '') return null
  if (typeof note !== 'string' || note.length > NOTE_MAX) throw new VaultError('invalid_note', `note must be text of at most ${String(NOTE_MAX)} characters`)
  return note.trim() === '' ? null : note.trim()
}

/** A secret an agent may use, with its plain value (the password, for a login). */
export interface GrantedSecret {
  name: string
  note: string | null
  value: string
  login?: { site: string; username: string }
}

/** The owner's Vault. */
export class Vault {
  readonly #versions = new Map<OwnerId, number>()
  readonly #listeners = new Set<(owner: OwnerId) => void>()
  /** Logins kept only for one chat (never listed, never stored); gone with the chat or a restart. */
  readonly #temp = new Map<string, { owner: OwnerId; logins: Map<string, { site: string; username: string; password: string }> }>()

  /**
   * @param secrets - the sealed per-owner store.
   * @param agentExists - whether `id` is an agent (saved, bot or built-in) the owner can use.
   * @param linked - the password manager linked secrets read from, when there is one.
   */
  constructor(private readonly secrets: OwnerSecrets, private readonly agentExists: (owner: OwnerId, id: string) => Promise<boolean>, private readonly linked?: LinkedSource) {}

  /** Whether secrets can be stored (`AGENTRY_SECRETS_KEY` is set). */
  get enabled(): boolean {
    return this.secrets.enabled
  }

  /** Counter bumped on every change of the owner's Vault, so sessions know to rewrite their files. */
  version(owner: OwnerId): number {
    return this.#versions.get(owner) ?? 0
  }

  /** @returns a function that stops listening. */
  onChange(listener: (owner: OwnerId) => void): () => void {
    this.#listeners.add(listener)
    return () => { this.#listeners.delete(listener) }
  }

  /** The owner's secrets, without values. */
  async list(owner: OwnerId): Promise<VaultSecretInfo[]> {
    const rows = await this.secrets.list(owner, VAULT_PREFIX)
    // A login's password is never partly shown: no last4.
    return rows.map(row => {
      const { source, ...meta } = metaOf(row.meta)
      return { name: row.name.slice(VAULT_PREFIX.length), ...meta, last4: row.meta['kind'] === 'login' || source !== null ? '' : row.last4, source: source === null ? null : source.kind, source_ref: source === null ? null : { item_id: source.item_id, field: source.field }, created_at: row.created_at, updated_at: row.updated_at }
    })
  }

  /**
   * Create or change a secret. A new one needs `value`; `agents` defaults to `'all'`.
   * @throws VaultError on a bad name, value, note or agent id, or when storage is off.
   */
  async put(owner: OwnerId, name: string, input: VaultSecretInput): Promise<VaultSecretInfo> {
    if (!this.enabled) throw new VaultError('secrets_disabled', 'this server cannot store secrets; ask the administrator to set AGENTRY_SECRETS_KEY')
    if (!isSecretName(name)) throw new VaultError('invalid_name', 'name must use capital letters, digits and _, start with a letter, and be at most 64 characters')
    const note = input.note === undefined ? undefined : checkNote(input.note)
    const agents = input.agents === undefined ? undefined : await this.#checkAgents(owner, input.agents)
    const row = `${VAULT_PREFIX}${name}`
    const found = (await this.list(owner)).find(secret => secret.name === name)
    const kind: VaultKind = input.kind === undefined ? found?.kind ?? 'value' : input.kind
    if (kind !== 'value' && kind !== 'login') throw new VaultError('invalid_value', 'kind must be "value" or "login"')
    // Changing the kind starts a new secret: nothing carries over but the note and who may use it.
    const existing = found !== undefined && found.kind === kind ? found : undefined
    let secret: string | undefined
    let site = existing?.site ?? null
    let username = existing?.username ?? null
    let source: VaultSourceRef | null = existing?.source_ref === undefined || existing.source_ref === null ? null : { kind: 'bitwarden', ...existing.source_ref }
    if (input.source !== undefined) {
      if (input.value !== undefined || input.password !== undefined) throw new VaultError('invalid_value', 'a linked secret takes source, not a value')
      const ref = input.source as Partial<VaultSourceRef> | null
      if (ref === null || typeof ref !== 'object' || ref.kind !== 'bitwarden' || typeof ref.item_id !== 'string' || ref.item_id === '' || typeof ref.field !== 'string' || ref.field === '') {
        throw new VaultError('invalid_source', 'source must be { kind: "bitwarden", item_id, field }')
      }
      if (this.linked === undefined) throw new VaultError('bitwarden_not_connected', 'Bitwarden is not connected')
      if (kind === 'login' && ref.field !== 'password') throw new VaultError('invalid_source', 'a linked login reads the item\'s password')
      const item = await this.linked.check(owner, ref.item_id, ref.field)
      source = { kind: 'bitwarden', item_id: ref.item_id, field: ref.field }
      secret = `bitwarden:${ref.item_id}:${ref.field}`
      if (kind === 'login') {
        if (input.site !== undefined) site = checkSite(input.site)
        else if (item.site !== null) site = checkSite(item.site)
        if (input.username !== undefined) username = checkUsername(input.username)
        else if (item.username !== null) username = checkUsername(item.username)
        if (site === null) throw new VaultError('invalid_site', 'this item has no site; give the login a site')
        if (username === null) throw new VaultError('invalid_username', 'this item has no username; give the login a username')
      } else if (input.site !== undefined || input.username !== undefined) {
        throw new VaultError('invalid_value', 'site, username and password are for a login; use kind "login"')
      }
    } else if (kind === 'login') {
      if (input.value !== undefined) throw new VaultError('invalid_value', 'a login takes password, not value')
      secret = input.password === undefined ? undefined : checkValue(input.password, 'password')
      if (secret !== undefined) source = null
      if (input.site !== undefined) site = checkSite(input.site)
      if (input.username !== undefined) username = checkUsername(input.username)
      if (existing === undefined && (site === null || username === null || secret === undefined)) {
        throw new VaultError(site === null ? 'invalid_site' : username === null ? 'invalid_username' : 'invalid_value', 'a new login needs site, username and password')
      }
    } else {
      if (input.password !== undefined || input.site !== undefined || input.username !== undefined) throw new VaultError('invalid_value', 'site, username and password are for a login; use kind "login"')
      secret = input.value === undefined ? undefined : checkValue(input.value)
      if (secret !== undefined) source = null
      if (existing === undefined && secret === undefined) throw new VaultError('invalid_value', 'a new secret needs a value')
    }
    const meta = { kind, site, username, note: note === undefined ? found?.note ?? null : note, agents: agents ?? found?.agents ?? 'all' }
    const stored = { ...(kind === 'login' ? { kind, site, username } : {}), ...(meta.note === null ? {} : { note: meta.note }), agents: meta.agents, ...(source === null ? {} : { source }) }
    if (secret !== undefined) await this.secrets.set(owner, row, secret, stored)
    else await this.secrets.setMeta(owner, row, stored)
    this.#bump(owner)
    const saved = (await this.list(owner)).find(secret => secret.name === name)
    if (saved === undefined) throw new VaultError('not_found', `secret ${name} could not be read back`)
    return saved
  }

  /**
   * Keep a login for one session only: not in {@link list}, not stored. Replaces an earlier one of that name.
   * @throws VaultError on a bad name, site, username or password.
   */
  setTemp(owner: OwnerId, sessionId: string, name: string, login: { site: unknown; username: unknown; password: unknown }): void {
    if (!isSecretName(name)) throw new VaultError('invalid_name', 'name must use capital letters, digits and _, start with a letter, and be at most 64 characters')
    const entry = { site: checkSite(login.site), username: checkUsername(login.username), password: checkValue(login.password, 'password') }
    const held = this.#temp.get(sessionId)
    if (held !== undefined && held.owner !== owner) throw new VaultError('not_found', 'no such chat')
    const logins = held?.logins ?? new Map()
    logins.set(name, entry)
    this.#temp.set(sessionId, { owner, logins })
    this.#bump(owner)
  }

  /** A session's temporary login, without the password. */
  tempLogin(sessionId: string, name: string): { site: string; username: string } | undefined {
    const login = this.#temp.get(sessionId)?.logins.get(name)
    return login === undefined ? undefined : { site: login.site, username: login.username }
  }

  /** Forget one temporary login (the person saved it to the Vault instead). */
  dropTemp(sessionId: string, name: string): void {
    const held = this.#temp.get(sessionId)
    if (held?.logins.delete(name) === true) this.#bump(held.owner)
  }

  /** Forget every temporary login of a session (it was deleted). */
  clearTemp(sessionId: string): void {
    const held = this.#temp.get(sessionId)
    if (held === undefined) return
    this.#temp.delete(sessionId)
    this.#bump(held.owner)
  }

  /** @returns false when there was no such secret. */
  async remove(owner: OwnerId, name: string): Promise<boolean> {
    if (!this.enabled) throw new VaultError('secrets_disabled', 'this server cannot store secrets; ask the administrator to set AGENTRY_SECRETS_KEY')
    if (!isSecretName(name)) return false
    const existed = (await this.list(owner)).some(secret => secret.name === name)
    if (!existed) return false
    await this.secrets.remove(owner, `${VAULT_PREFIX}${name}`)
    this.#bump(owner)
    return true
  }

  /**
   * Secrets `agentId` may use, with plain values. Only for writing into a sandbox and for masking; never put a value
   * in a response, a log line or a saved config.
   */
  async granted(owner: OwnerId, agentId: string, sessionId?: string): Promise<GrantedSecret[]> {
    return await this.#collect(owner, agentId, sessionId)
  }

  /** The names of what {@link granted} gives, without opening a value. */
  async grantedNames(owner: OwnerId, agentId: string, sessionId?: string): Promise<string[]> {
    const held = sessionId === undefined ? undefined : this.#temp.get(sessionId)
    const saved = (await this.list(owner)).filter(secret => secret.agents === 'all' || secret.agents.includes(agentId)).map(secret => secret.name)
    return [...new Set([...saved, ...(held?.owner === owner ? held.logins.keys() : [])])]
  }

  /**
   * Every secret of the owner with its plain value, whoever may use it. Only for testing an MCP server before it is
   * saved; never put a value in a response, a log line or a saved config.
   */
  async all(owner: OwnerId): Promise<GrantedSecret[]> {
    return await this.#collect(owner, null, undefined)
  }

  async #collect(owner: OwnerId, agentId: string | null, sessionId: string | undefined): Promise<GrantedSecret[]> {
    const out: GrantedSecret[] = []
    const held = sessionId === undefined ? undefined : this.#temp.get(sessionId)
    const mine = held?.owner === owner ? held.logins : undefined
    for (const secret of await this.list(owner)) {
      if (agentId !== null && secret.agents !== 'all' && !secret.agents.includes(agentId)) continue
      if (mine?.has(secret.name) === true) continue
      const ref = secret.source_ref
      const value = ref === null
        ? await this.secrets.get(owner, `${VAULT_PREFIX}${secret.name}`)
        : await this.linked?.read(owner, ref.item_id, ref.field)
      if (value !== undefined) out.push({ name: secret.name, note: secret.note, value, ...(secret.kind === 'login' && secret.site !== null && secret.username !== null ? { login: { site: secret.site, username: secret.username } } : {}) })
    }
    for (const [name, login] of mine ?? []) out.push({ name, note: 'for this chat only', value: login.password, login: { site: login.site, username: login.username } })
    return out
  }

  async #checkAgents(owner: OwnerId, agents: unknown): Promise<'all' | string[]> {
    if (agents === 'all') return 'all'
    if (!Array.isArray(agents) || agents.length > 200 || agents.some(id => typeof id !== 'string' || id === '')) {
      throw new VaultError('invalid_agents', 'agents must be "all" or a list of agent ids')
    }
    const ids = [...new Set(agents as string[])]
    for (const id of ids) {
      if (!await this.agentExists(owner, id)) throw new VaultError('invalid_agents', `unknown agent id: ${id}`)
    }
    return ids
  }

  #bump(owner: OwnerId): void {
    this.#versions.set(owner, this.version(owner) + 1)
    for (const listener of this.#listeners) listener(owner)
  }
}
