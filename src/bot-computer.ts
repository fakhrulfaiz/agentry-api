/**
 * A bot's computer. `own` and `desktop` bots get a sandbox environment made for them on their first turn
 * (standard template, or the built-in Desktop template), named after the bot, with `bot_id` in its metadata.
 * It is kept between chats; one that was deleted is made again. `sandbox` is one the owner picked and `server`
 * has none. `shared` bots all use one environment per owner ("Bots' sandbox", found by a metadata marker, made on
 * first need and again when deleted), each in its own folder `bots/<folder>` of its workspace. A chat may override the bot's computer with a sandbox or the server.
 *
 * With several sandbox services a bot stays where it started: its service is kept on its profile, a service that is
 * gone is an error it can read, and this machine is never used in its place.
 */

import type { OwnerId } from './auth/authenticator.ts'
import { botComputerOf, getBot } from './bot-records.ts'
import { getRoom, listRooms } from './room-routing.ts'
import type { Store } from './store/store.ts'
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-system-prompt'
import type { EnvironmentRecord } from './environment-types.ts'
import type { BotComputerKind, BotProfile } from './types.ts'

/** Id of the built-in Desktop template (`tpl_builtin_<key>`). */
export const DESKTOP_TEMPLATE_ID = 'tpl_builtin_desktop'

export interface BotComputerDeps {
  store: Store
  /** Creates a sandbox environment and waits for it; `metadata` is kept on the record. */
  provision: (owner: OwnerId, body: Record<string, unknown>, metadata: Record<string, string>) => Promise<{ id: string }>
  /** The owner's "This computer" environment, where the API runs on the person's own machine: the server is that computer, so a bot "on the server" works on it. */
  thisComputer?: ((owner: OwnerId) => Promise<string | undefined>) | undefined
  /** The connected sandbox services; absent: there is one, and it needs no name. */
  services?: ComputerServices | undefined
  logger?: { warn: (message: string) => void } | undefined
}

/** What a bot's computer needs to know of the sandbox services (`sandbox/services.ts`). */
export interface ComputerServices {
  /** Where a bot made at `since` (seconds) works while nobody chose: a service, or `null` for this machine. */
  defaultFor(since: number): string | null
  /** The service a sandbox is on. */
  serviceOf(sandboxId: string): string | undefined
  get(id: string): unknown
  notConnected(id: string | undefined): Error
}

/**
 * Where a bot's `shared`, `own` or `desktop` computer is: the service it chose or started on, else the default.
 * @returns `null` for this machine; an unnamed service when the deployment has only one.
 */
export async function locateComputer(store: Store, owner: OwnerId, bot: Pick<BotProfile, 'computer_kind' | 'computer_service' | 'environment_id' | 'created_at'>, services: ComputerServices | undefined): Promise<{ service?: string } | null> {
  if (services === undefined) return {}
  const { environment_id: id, service_id: chosen } = botComputerOf(bot)
  if (chosen !== undefined) return { service: chosen }
  if (id === null) {
    const service = services.defaultFor(bot.created_at)
    return service === null ? null : { service }
  }
  // It had a sandbox: the service of that one, also when the sandbox itself was deleted.
  const made = (await store.environments.get(owner, id))?.provider_metadata
  const service = made?.['service_id'] ?? services.serviceOf(made?.['sandbox_id'] ?? '')
  if (service === undefined) throw services.notConnected(undefined)
  return { service }
}

/** Metadata marker of the owner's shared computer (found by it, never by name). */
export const SHARED_MARKER = 'shared_bots'
/** Name of the shared computer. */
export const SHARED_NAME = "Bots' sandbox"

const ownName = (bot: string, isDesktop: boolean): string => `${bot}'s ${isDesktop ? 'desktop' : 'sandbox'}`

/** A sandbox's name. Those of bots were called "Wren's computer" until 2026-12-27; a computer is a real one now. */
export function sandboxName(metadata: Record<string, string>): string | undefined {
  const name = metadata['name']
  const isBots = metadata['bot_id'] !== undefined || metadata[SHARED_MARKER] === '1'
  return isBots ? name?.replace(/(?<=['’]s?) computer$/u, metadata['computer'] === 'desktop' ? ' desktop' : ' sandbox') : name
}
/** One browser profile for the shared computer's sign-ins. */
const SHARED_PROFILE = 'bots-shared'

/** Resolves which environment a bot's turn runs in, making the bot's own computer when it has none yet. */
export class BotComputers {
  readonly #deps: BotComputerDeps
  /** One creation per bot at a time, so two turns never make two computers. */
  readonly #making = new Map<string, Promise<string | undefined>>()
  /** Shared-computer work per owner, one at a time: one computer is made, and no two bots get the same folder. */
  readonly #shared = new Map<string, Promise<unknown>>()

  constructor(deps: BotComputerDeps) {
    this.#deps = deps
  }

  /**
   * @param roomId - the chat the turn belongs to; its override wins over the bot's computer.
   * @returns the environment id the turn runs in, or `undefined` for the server.
   */
  async environmentFor(owner: OwnerId, botId: string, roomId?: string): Promise<string | undefined> {
    const room = roomId === undefined ? undefined : await getRoom(this.#deps.store, owner, roomId)
    // A chat over the app's pages sets things up: it has no shell, so no computer is started for it.
    if (room?.place === 'app') return this.#deps.thisComputer?.(owner)
    const override = room?.computer
    if (override != null && override.kind !== 'shared') return override.kind === 'sandbox' ? override.environment_id ?? undefined : this.#deps.thisComputer?.(owner)
    const bot = await getBot(this.#deps.store, owner, botId)
    if (bot === undefined) return undefined
    const computer = botComputerOf(bot)
    if (override == null && computer.kind === 'server') return this.#deps.thisComputer?.(owner)
    if (override == null && computer.kind === 'sandbox') return computer.environment_id ?? undefined
    const at = override?.service_id === undefined ? await this.#locate(owner, bot) : { service: override.service_id }
    if (at === null) return this.#deps.thisComputer?.(owner)
    if (at.service !== undefined && this.#deps.services?.get(at.service) === undefined) throw this.#deps.services!.notConnected(at.service)
    if (override == null && (computer.kind === 'own' || computer.kind === 'desktop')) return this.ensure(owner, bot, at.service)
    return this.#serial(owner, () => this.#ensureShared(owner, bot.id, at.service))
  }

  /** {@link locateComputer}; a bot nobody chose a computer for stays on this machine once it has worked here. */
  async #locate(owner: OwnerId, bot: BotProfile): Promise<{ service?: string } | null> {
    const kind = botComputerOf(bot).kind
    // A chat of a bot on this machine or on a picked sandbox, set to the shared computer.
    const other = kind === 'server' || kind === 'sandbox'
    const at = await locateComputer(this.#deps.store, owner, other ? { created_at: bot.created_at, computer_kind: 'shared' } : bot, this.#deps.services)
    if (at === null && !other) await this.#deps.store.bots.update(owner, bot.id, { ...bot, computer_kind: 'server' })
    return at
  }

  /**
   * @returns the folder (relative to the workspace, `bots/<folder>`) the bot works in when its chat runs on `environmentId`,
   * which is the owner's shared computer; `undefined` on any other computer. Gives the bot its folder when it has none.
   */
  async directoryFor(owner: OwnerId, botId: string, environmentId: string): Promise<string | undefined> {
    const record = await this.#deps.store.environments.get(owner, environmentId)
    if (record?.provider_metadata[SHARED_MARKER] !== '1') return undefined
    return this.#serial(owner, async () => {
      const bot = await getBot(this.#deps.store, owner, botId)
      if (bot === undefined) return undefined
      return `bots/${await this.#folderOf(owner, bot)}`
    })
  }

  #serial<T>(owner: OwnerId, work: () => Promise<T>): Promise<T> {
    const previous = this.#shared.get(owner) ?? Promise.resolve()
    const task = previous.then(work, work)
    const tail = task.catch(() => undefined)
    this.#shared.set(owner, tail)
    void tail.then(() => { if (this.#shared.get(owner) === tail) this.#shared.delete(owner) })
    return task
  }

  /** The bot's folder on the shared computer: kept once chosen, else its handle (a number follows when taken). */
  async #folderOf(owner: OwnerId, bot: BotProfile): Promise<string> {
    if (bot.computer_folder !== undefined) return bot.computer_folder
    const taken = new Set((await this.#deps.store.bots.list(owner, { limit: 100 })).data.flatMap(other => other.id !== bot.id && other.computer_folder !== undefined ? [other.computer_folder] : []))
    let folder = bot.handle
    for (let n = 2; taken.has(folder); n += 1) folder = `${bot.handle}-${String(n)}`
    const fresh = await getBot(this.#deps.store, owner, bot.id) ?? bot
    await this.#deps.store.bots.update(owner, bot.id, { ...fresh, computer_folder: folder })
    return folder
  }

  /** The owner's shared computer: the one with the marker that still works, else a new one. */
  async #ensureShared(owner: OwnerId, botId: string, service: string | undefined): Promise<string | undefined> {
    const store = this.#deps.store
    let id: string | undefined
    let after: string | undefined
    scan: for (;;) {
      const page = await store.environments.list(owner, { limit: 100, order: 'asc', ...(after === undefined ? {} : { after }) })
      for (const record of page.data) {
        if (record.provider_metadata[SHARED_MARKER] === '1' && this.#isOn(record, service) && await this.#usable(owner, record.id)) { id = record.id; break scan }
      }
      if (!page.has_more || page.last_id === null) break
      after = page.last_id
    }
    id ??= (await this.#deps.provision(owner, { provider: 'sandbox', name: SHARED_NAME, profile_key: SHARED_PROFILE, ...(service === undefined ? {} : { service_id: service }) }, { [SHARED_MARKER]: '1', computer: 'shared' })).id
    // Re-read: the owner may have changed the bot's computer while this one was being made.
    const fresh = await getBot(store, owner, botId)
    const computer = fresh === undefined ? undefined : botComputerOf(fresh)
    if (fresh !== undefined && computer?.kind === 'shared' && (computer.service_id ?? service) === service) {
      const folder = await this.#folderOf(owner, fresh)
      const latest = await getBot(store, owner, botId) ?? fresh
      if (latest.environment_id !== id || latest.computer_service !== service) await store.bots.update(owner, botId, { ...latest, environment_id: id, computer_folder: folder, ...(service === undefined ? {} : { computer_service: service }) })
    }
    return id
  }

  /** @returns the bot's own/desktop environment id, creating it once when it is missing. */
  ensure(owner: OwnerId, bot: BotProfile, service?: string): Promise<string | undefined> {
    const key = `${owner}:${bot.id}`
    const running = this.#making.get(key)
    if (running !== undefined) return running
    const task = this.#ensure(owner, bot.id, service).finally(() => { this.#making.delete(key) })
    this.#making.set(key, task)
    return task
  }

  /** Whether an environment is on this service (always, when there is only one). */
  #isOn(record: EnvironmentRecord, service: string | undefined): boolean {
    return service === undefined || (record.provider_metadata['service_id'] ?? this.#deps.services?.serviceOf(record.provider_metadata['sandbox_id'] ?? '')) === service
  }

  async #usable(owner: OwnerId, id: string): Promise<boolean> {
    const record = await this.#deps.store.environments.get(owner, id)
    if (record === undefined || record.provider !== 'sandbox') return false
    // A setup that failed before it had a sandbox can never run a session.
    return !(record.status === 'failed' && record.provider_metadata['sandbox_id'] === undefined)
  }

  /** An earlier computer of this bot and kind (kept when the owner switched kinds and back). */
  async #findOwned(owner: OwnerId, botId: string, kind: string, service: string | undefined): Promise<string | undefined> {
    let after: string | undefined
    for (;;) {
      const page = await this.#deps.store.environments.list(owner, { limit: 100, order: 'asc', ...(after === undefined ? {} : { after }) })
      for (const record of page.data) {
        if (record.provider_metadata['bot_id'] === botId && record.provider_metadata['computer'] === kind && this.#isOn(record, service) && await this.#usable(owner, record.id)) return record.id
      }
      if (!page.has_more || page.last_id === null) return undefined
      after = page.last_id
    }
  }

  async #ensure(owner: OwnerId, botId: string, service: string | undefined): Promise<string | undefined> {
    const store = this.#deps.store
    const bot = await getBot(store, owner, botId)
    if (bot === undefined) return undefined
    const { kind, environment_id: current } = botComputerOf(bot)
    if (kind !== 'own' && kind !== 'desktop') return current ?? undefined
    if (current !== null && await this.#usable(owner, current)) return current
    let id = await this.#findOwned(owner, bot.id, kind, service)
    if (id === undefined) {
      const name = ownName(bot.name.slice(0, 60), kind === 'desktop')
      // The provider is named: the deployment's default may be plain folders on the server, which is no computer.
      id = (await this.#deps.provision(owner, { provider: 'sandbox', name, profile_key: bot.id, ...(kind === 'desktop' ? { template_id: DESKTOP_TEMPLATE_ID } : {}), ...(service === undefined ? {} : { service_id: service }) }, { bot_id: bot.id, computer: kind })).id
    }
    // Re-read: the owner may have changed the bot's computer while this one was being made.
    const fresh = await getBot(store, owner, bot.id)
    const now = fresh === undefined ? undefined : botComputerOf(fresh)
    if (fresh !== undefined && now?.kind === kind && (now.service_id ?? service) === service) await store.bots.update(owner, bot.id, { ...fresh, environment_id: id, ...(service === undefined ? {} : { computer_service: service }) })
    return id
  }
}

/** What the sandbox service says about the owner's sandboxes (see `AgentrySandboxProvider.overview`). */
export interface ComputerOverview {
  sandboxes: ReadonlyMap<string, { state: string; place: string; started_at: number | null; last_used_at: number | null }>
  places: ReadonlyMap<string, boolean>
}

export type ComputerState = 'ready' | 'asleep' | 'starting' | 'unreachable' | 'none'

/** One row of `GET /agents/bots/computers`. */
export interface BotComputerRow {
  bot_id: string
  room_id?: string
  kind: BotComputerKind
  environment_id: string | null
  name: string
  place: string | null
  state: ComputerState
  state_at: number | null
  /** The sandbox service it is on (absent on this machine). */
  service_id?: string
}

/**
 * One row per bot, plus one per chat whose own computer differs from its bot's. States come from the environment
 * records and a single `overview` of the service (no call per row); `overview` is read only when a row needs it.
 */
export async function listBotComputers(
  store: Store,
  owner: OwnerId,
  overview: () => Promise<ComputerOverview | undefined>,
  here?: { environmentId: string | undefined; services?: ComputerServices | undefined },
): Promise<BotComputerRow[]> {
  const bots = (await store.bots.list(owner, { limit: 100 })).data
  const rooms = await listRooms(store, owner)
  let loaded: Promise<ComputerOverview | undefined> | undefined
  const service = (): Promise<ComputerOverview | undefined> => (loaded ??= overview())
  const names = new Map(bots.map(bot => [bot.id, bot.name]))

  const row = async (botId: string, asked: BotComputerKind, environmentId: string | null, on: { service?: string } | null, roomId?: string): Promise<BotComputerRow> => {
    const kind = on === null && asked !== 'sandbox' ? 'server' : asked
    const made = environmentId === null ? undefined : (await store.environments.get(owner, environmentId))?.provider_metadata
    const at = kind === 'server' ? undefined : (kind === 'sandbox' ? undefined : on?.service) ?? made?.['service_id'] ?? (made?.['sandbox_id'] === undefined ? undefined : here?.services?.serviceOf(made['sandbox_id']))
    const base = { bot_id: botId, ...(roomId === undefined ? {} : { room_id: roomId }), kind, environment_id: environmentId, ...(at === undefined ? {} : { service_id: at }) }
    const none = (name: string): BotComputerRow => ({ ...base, name, place: null, state: 'none', state_at: null })
    // Where the API runs on the person's own machine, "the server" is that computer.
    if (here?.environmentId !== undefined && kind === 'server') return { ...base, environment_id: here.environmentId, name: 'This computer', place: null, state: 'ready', state_at: null }
    if (kind === 'server') return none('This server')
    const record = environmentId === null ? undefined : await store.environments.get(owner, environmentId)
    if (record === undefined) return none(kind === 'shared' ? SHARED_NAME : ownName(names.get(botId) ?? 'Bot', kind === 'desktop'))
    const name = sandboxName(record.provider_metadata) ?? record.id
    const known = { ...base, name }
    const changedAt = record.updated_at ?? record.created_at
    const sandboxId = record.provider_metadata['sandbox_id']
    // A folder on this computer is simply there.
    if (record.provider === 'host') return { ...known, place: null, state: 'ready', state_at: null }
    if (sandboxId === undefined) {
      return record.status === 'failed' ? { ...known, place: null, state: 'unreachable', state_at: changedAt } : { ...known, place: null, state: 'starting', state_at: changedAt }
    }
    const seen = await service()
    const sandbox = seen?.sandboxes.get(sandboxId)
    if (sandbox === undefined) return { ...known, place: null, state: 'unreachable', state_at: changedAt }
    const up = seen?.places.get(sandbox.place) !== false
    if (!up || sandbox.state === 'failed' || sandbox.state === 'deleting') return { ...known, place: sandbox.place, state: 'unreachable', state_at: changedAt }
    if (sandbox.state === 'running') return { ...known, place: sandbox.place, state: 'ready', state_at: sandbox.started_at ?? sandbox.last_used_at ?? changedAt }
    if (sandbox.state === 'stopped') return { ...known, place: sandbox.place, state: 'asleep', state_at: sandbox.last_used_at ?? changedAt }
    return { ...known, place: sandbox.place, state: 'starting', state_at: changedAt }
  }

  const rows: BotComputerRow[] = []
  for (const bot of bots) {
    const computer = botComputerOf(bot)
    // A service that is gone still has its row: the computer is unreachable, not somewhere else.
    const on = await locateComputer(store, owner, bot, here?.services).catch(() => ({}))
    rows.push(await row(bot.id, computer.kind, computer.environment_id, on))
    for (const room of rooms) {
      const override = room.computer
      if (override == null || !room.member_bot_ids.includes(bot.id)) continue
      if (override.kind === computer.kind && (override.kind === 'shared' ? override.service_id === undefined || override.service_id === computer.service_id : override.environment_id === computer.environment_id)) continue
      rows.push(await row(bot.id, override.kind, override.environment_id, override.kind === 'shared' ? override.service_id === undefined ? on : { service: override.service_id } : {}, room.id))
    }
  }
  return rows
}

/** Section name for "Your computer" on the agent scope. */
export const BOT_COMPUTER_SECTION = 'agentry:computer'

const BROWSER_NAMES: Record<string, string> = { chrome: 'Google Chrome', edge: 'Microsoft Edge', brave: 'Brave', chromium: 'Chromium' }

/** @returns the browser a desktop really runs: the chosen one only while the admin allows it, else Chromium. */
export function effectiveBrowser(chosen: string | undefined, allowed: readonly string[]): string {
  return chosen !== undefined && chosen !== 'chromium' && allowed.includes(chosen) ? (BROWSER_NAMES[chosen] ?? 'Chromium') : 'Chromium'
}

/** What the "Your computer" text is filled from. */
export interface ComputerNoteInput {
  name: string
  kind: 'own' | 'desktop' | 'shared' | 'sandbox'
  /** Shared computer only: the bot's folder in the workspace (`bots/<folder>`). */
  folder?: string | undefined
  /** The machine it runs on, when the sandbox service said. */
  place?: string | undefined
  workspace: string
  /** Desktop only: the browser's display name and whether the extra Firefox app is there. */
  browser?: string | undefined
  firefox?: boolean | undefined
}

/** The "Your computer" text for a bot chat running on the bot's own computer. */
export function computerNote(input: ComputerNoteInput): string {
  const what = input.kind === 'desktop' ? 'a desktop with a screen' : 'a Linux sandbox'
  if (input.kind === 'shared') {
    const home = input.folder === undefined ? input.workspace : `${input.workspace}/bots/${input.folder}`
    return `Your computer: ${input.name} (${what}${input.place === undefined ? '' : `, on ${input.place}`}). It is shared with the owner's other bots, so other bots' files and software are on it too. Your own files belong in ${home}, which is also this chat's working directory; leave the other bots' folders alone. Software you installed and browser sign-ins stay between chats, so check what is there before reinstalling or recreating. This chat already runs on it; you don't need sandbox_create or sandbox_exec for it.`
  }
  const lines = [
    `Your computer: ${input.name} (${what}${input.place === undefined ? '' : `, on ${input.place}`}). It is yours across all your chats: files in ${input.workspace}, software you installed and browser sign-ins stay between chats, so check what is there before reinstalling or recreating. This chat already runs on it; you don't need sandbox_create or sandbox_exec for it.`,
  ]
  if (input.kind === 'desktop') lines[0] += ` Browser: ${input.browser ?? 'Chromium'} (shown on the screen). Apps: terminal, files, editor${input.firefox === true ? ', Firefox' : ''}.`
  return lines[0]!
}

/** Dependencies of {@link resolveComputerNote}. */
export interface ComputerNoteDeps {
  store: Store
  /** The sandbox service's overview (`undefined` when it is unreachable). */
  overview: () => Promise<ComputerOverview | undefined>
  /** Browsers the admin allows (cached by the caller; empty when unknown). */
  allowedBrowsers: () => Promise<readonly string[]>
}

/**
 * The note for a chat turn of a bot, or `undefined` when the chat does not run on that bot's own computer
 * (the server, or a sandbox that is not its computer) or something cannot be resolved.
 * @param environmentId - the environment the chat's session runs in.
 */
export async function resolveComputerNote(deps: ComputerNoteDeps, owner: OwnerId, botId: string, roomId: string | undefined, environmentId: string): Promise<string | undefined> {
  try {
    const bot = await getBot(deps.store, owner, botId)
    if (bot === undefined) return undefined
    const override = roomId === undefined ? undefined : (await getRoom(deps.store, owner, roomId))?.computer
    const computer = override != null ? { kind: override.kind, environment_id: override.kind === 'shared' ? environmentId : override.environment_id } : botComputerOf(bot)
    if (computer.kind === 'server' || computer.environment_id !== environmentId) return undefined
    const record: EnvironmentRecord | undefined = await deps.store.environments.get(owner, environmentId)
    const workspace = record?.provider_metadata['workspace_directory']
    if (record === undefined || record.provider !== 'sandbox' || workspace === undefined) return undefined
    const sandboxId = record.provider_metadata['sandbox_id']
    const kind = computer.kind === 'desktop' ? 'desktop' : computer.kind === 'own' ? 'own' : computer.kind === 'shared' ? 'shared' : 'sandbox'
    const place = sandboxId === undefined ? undefined : (await deps.overview().catch(() => undefined))?.sandboxes.get(sandboxId)?.place
    const name = sandboxName(record.provider_metadata) ?? ownName(bot.name, computer.kind === 'desktop')
    if (kind !== 'desktop') return computerNote({ name, kind, place, workspace, folder: bot.computer_folder })
    const allowed = await deps.allowedBrowsers().catch(() => [] as string[])
    return computerNote({ name, kind, place, workspace, browser: effectiveBrowser(record.provider_metadata['desktop_browser'], allowed), firefox: record.provider_metadata['desktop_firefox'] === '1' && allowed.includes('firefox') })
  } catch {
    return undefined
  }
}

/** Registers the "Your computer" section for a bot chat; after the bot's other sections and before the room transcript. */
export function mountBotComputerNote(agentCtx: Context, text: string): void {
  if (agentCtx.get('systemPrompt') === undefined) return
  agentCtx.systemPrompt.section({ name: BOT_COMPUTER_SECTION, order: 13.5, text, interpolate: false })
}
