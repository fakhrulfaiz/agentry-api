/**
 * The Notifier: Agentry writes to the owner first. `notify(owner, item)` sends one message per (owner, key) to every
 * enabled channel binding of the owner, as a direct message with buttons. More than 3 sends within 60 seconds, and
 * everything during quiet hours, is held and sent as one summary. Button presses and replies come back through
 * `press` and `reply`. Messages carry titles and short summaries only: never secret values, tool arguments beyond
 * the approval summary, or file contents.
 */

import type { OwnerId } from '../auth/authenticator.ts'
import { CHANNEL_ADAPTERS } from '../channels/catalog.ts'
import type { ChannelBinding } from '../channels/types.ts'
import { AgentsApiRequestError } from '../errors.ts'
import type { ProblemAction } from '../usage/problems.ts'
import type { ProblemRow } from '../usage/types.ts'
import type { ApprovalAction, ApprovalBridge } from '../approvals/approval-bridge.ts'
import type { Store } from '../store/store.ts'
import { readDevice, type PushDevice, type PushMessage, type PushSender } from './push.ts'
import { NOTIFY_ACTION_ID, type NotificationData, type NotificationSettings, type NotifyButton, type NotifyItem, type NotifyKind, type NotifyMessage, type NotifyVerb } from './types.ts'

/** Sends a message to one paired account. The channel runtime provides it while it runs. */
export interface NotifyTransport {
  /** Whether an adapter of this provider can post direct messages. */
  canSend(provider: string): boolean
  /** Post `message` as a direct message. @returns the id of the posted message when the adapter reports one. */
  send(binding: ChannelBinding, message: NotifyMessage): Promise<{ messageId?: string | undefined } | undefined>
}

export interface NotifierDeps {
  store: () => Store
  approvals: Pick<ApprovalBridge, 'find' | 'answer'>
  /** Whether `owner` owns the session. */
  ownsSession: (owner: OwnerId, sessionId: string) => Promise<boolean>
  /** Retry, run now or dismiss a problem of `owner`. @returns the words to reply with. @throws AgentsApiRequestError when it cannot. */
  problemAction: (owner: OwnerId, verb: 'retry' | 'run_now' | 'dismiss', id: string) => Promise<string>
  push: Pick<PushSender, 'publicKey' | 'send'>
  /** `AGENTRY_WEB_URL`, without a trailing slash. */
  webUrl?: string | undefined
  now?: () => number
  warn: (message: string) => void
}

const WINDOW_MS = 60_000
const MAX_PER_WINDOW = 3
const KEEP_MS = 24 * 3_600_000
/** More browsers than this: the oldest one goes. */
const MAX_DEVICES = 10
/** An answer that took less than this is one you were waiting for. */
export const LONG_ANSWER_S = 60
const HHMM = /^([01]\d|2[0-3]):([0-5]\d)$/u

const DEFAULT_KINDS: NotificationSettings['kinds'] = { needs_you: true, problems: true, schedule_done: true, usage: true, workflow: true, finished: true }
const KIND_FIELD: Record<NotifyKind, keyof NotificationSettings['kinds']> = { needs_you: 'needs_you', problem: 'problems', schedule_done: 'schedule_done', usage: 'usage', workflow: 'workflow', finished: 'finished' }

const DETAIL_MAX = 300
/** Chrome shows two buttons, and a longer title does not fit on one. */
const MAX_ACTIONS = 2
const ACTION_TITLE_MAX = 24

const oneLine = (text: string): string => text.trim().replace(/\s+/gu, ' ')

/** Cut `text` to one short plain piece of at most `max` characters. */
export function brief(text: string, max = DETAIL_MAX): string {
  const clean = oneLine(text)
  return clean.length > max ? `${clean.slice(0, max - 3)}...` : clean
}

/** Minutes since midnight of `ms` in `tz`. */
function minuteOfDay(ms: number, tz: string): number {
  const parts = new Intl.DateTimeFormat('en-GB', { timeZone: tz, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(ms)
  const part = (type: string): number => Number(parts.find(item => item.type === type)?.value ?? 0)
  return part('hour') * 60 + part('minute')
}

const toMinutes = (hhmm: string): number => Number(hhmm.slice(0, 2)) * 60 + Number(hhmm.slice(3, 5))

/** Whether `ms` falls inside the quiet hours (a window may cross midnight). */
export function inQuietHours(quiet: NotificationSettings['quiet_hours'], ms: number): boolean {
  if (quiet === null) return false
  const start = toMinutes(quiet.start)
  const end = toMinutes(quiet.end)
  if (start === end) return false
  const now = minuteOfDay(ms, quiet.tz)
  return start < end ? now >= start && now < end : now >= start || now < end
}

/** Milliseconds from `ms` until the quiet hours end (at least a second). */
function untilQuietEnds(quiet: NonNullable<NotificationSettings['quiet_hours']>, ms: number): number {
  const minutes = (toMinutes(quiet.end) - minuteOfDay(ms, quiet.tz) + 1440) % 1440
  const seconds = Math.floor(ms / 1000) % 60
  return Math.max(1000, (minutes === 0 ? 1440 : minutes) * 60_000 - seconds * 1000)
}

function validZone(tz: string): boolean {
  try { new Intl.DateTimeFormat('en-GB', { timeZone: tz }); return true } catch { return false }
}

/** The buttons of `item` in a browser's notification. Nothing there approves or answers what cannot be read whole. */
function pushActions(item: Pick<NotifyItem, 'detail' | 'buttons' | 'cut'>): NonNullable<PushMessage['actions']> {
  const unread = item.cut === true || item.detail === undefined || item.detail === ''
  const buttons = item.buttons.filter(({ verb }) => verb !== 'always' && !(unread && (verb === 'approve' || verb === 'answer')))
  // Choices of a question go all together or not at all.
  if (buttons.some(({ verb }) => verb === 'answer') && (buttons.length > MAX_ACTIONS || buttons.some(({ label }) => label.length > ACTION_TITLE_MAX))) return []
  return buttons.slice(0, MAX_ACTIONS).map(({ verb, value, label }) => ({ action: `${verb}:${value ?? ''}`, title: brief(label, ACTION_TITLE_MAX) }))
}

/** Where a message goes: paired accounts and browsers, and whether the browsers get buttons. */
interface Places { accounts: ChannelBinding[]; devices: PushDevice[]; buttons: boolean }

interface OwnerState {
  /** Send times (ms) within the last minute. */
  sent: number[]
  /** Held by the 3-per-minute rule. */
  batch: NotifyItem[]
  /** Held by quiet hours. */
  held: NotifyItem[]
  batchTimer?: NodeJS.Timeout | undefined
  quietTimer?: NodeJS.Timeout | undefined
}

export class Notifier {
  readonly #deps: NotifierDeps
  #transport: NotifyTransport | undefined
  readonly #seen = new Map<string, number>()
  readonly #owners = new Map<OwnerId, OwnerState>()
  /** Message `<provider>:<id>` to the question it asks. */
  readonly #questions = new Map<string, { owner: OwnerId; actionId: string; at: number }>()
  readonly #pending = new Set<Promise<unknown>>()

  constructor(deps: NotifierDeps) {
    this.#deps = deps
  }

  #now(): number { return this.#deps.now?.() ?? Date.now() }

  /** Use `transport` to send; the returned function detaches it. */
  attach(transport: NotifyTransport): () => void {
    this.#transport = transport
    return () => { if (this.#transport === transport) this.#transport = undefined }
  }

  /** Stop timers (the plugin is closing). */
  close(): void {
    for (const state of this.#owners.values()) { clearTimeout(state.batchTimer); clearTimeout(state.quietTimer) }
    this.#owners.clear()
  }

  /** Resolves when every background send has finished (tests await it). */
  async settled(): Promise<void> {
    while (this.#pending.size > 0) await Promise.allSettled([...this.#pending])
  }

  /** Run `notify` in the background; a failure is logged, never thrown into the event path. */
  background(owner: OwnerId, item: NotifyItem): void {
    const work = this.notify(owner, item).catch((error: unknown) => { this.#deps.warn(`agents-api: notify failed: ${error instanceof Error ? error.name : 'Error'}`) })
    this.#pending.add(work)
    void work.finally(() => { this.#pending.delete(work) })
  }

  // ---- settings -------------------------------------------------------------------------------------------------

  async #data(owner: OwnerId): Promise<NotificationData> {
    return await this.#deps.store().notifications.get(owner) ?? {}
  }

  #kinds(data: NotificationData): NotificationSettings['kinds'] {
    return { ...DEFAULT_KINDS, ...data.kinds }
  }

  /** @returns the owner's settings with one destination per channel binding. */
  async settings(owner: OwnerId): Promise<NotificationSettings> {
    const data = await this.#data(owner)
    const bindings = await this.#deps.store().channelBindings.list(owner)
    return {
      kinds: this.#kinds(data),
      quiet_hours: data.quiet_hours ?? null,
      destinations: bindings.map(binding => ({
        binding_id: binding.id,
        provider: binding.provider,
        label: `${CHANNEL_ADAPTERS.find(adapter => adapter.id === binding.provider)?.name ?? binding.provider} · ${binding.platformUserId}`,
        enabled: data.destinations?.[binding.id] !== false,
      })),
      devices: (data.devices ?? []).map(({ id, name, added_at }) => ({ id, name, added_at })),
      push_key: await this.#deps.push.publicKey(),
      buttons: data.buttons !== false,
    }
  }

  /**
   * Change the settings; fields not in `body` stay.
   * @throws AgentsApiRequestError 400 for a malformed field.
   */
  async update(owner: OwnerId, body: Record<string, unknown>): Promise<NotificationSettings> {
    const bad = (message: string): AgentsApiRequestError => new AgentsApiRequestError(message, 400, 'invalid_request')
    const data = await this.#data(owner)
    const next: NotificationData = { ...data }
    if (body['kinds'] !== undefined) {
      const kinds = body['kinds']
      if (kinds === null || typeof kinds !== 'object' || Array.isArray(kinds)) throw bad('Field "kinds" must be an object')
      const merged: Partial<NotificationSettings['kinds']> = { ...data.kinds }
      for (const [name, value] of Object.entries(kinds)) {
        if (!(name in DEFAULT_KINDS)) throw bad(`Unknown kind "${name}"`)
        if (typeof value !== 'boolean') throw bad(`Kind "${name}" must be true or false`)
        merged[name as keyof NotificationSettings['kinds']] = value
      }
      next.kinds = merged
    }
    if (body['quiet_hours'] !== undefined) {
      const quiet = body['quiet_hours'] as Record<string, unknown> | null
      if (quiet === null) next.quiet_hours = null
      else {
        if (typeof quiet !== 'object' || Array.isArray(quiet) || typeof quiet['start'] !== 'string' || typeof quiet['end'] !== 'string' || !HHMM.test(quiet['start']) || !HHMM.test(quiet['end'])) {
          throw bad('Field "quiet_hours" must be null or { start: "HH:MM", end: "HH:MM", tz }')
        }
        if (typeof quiet['tz'] !== 'string' || !validZone(quiet['tz'])) throw bad('Field "quiet_hours.tz" must be a time zone such as "Europe/Berlin"')
        next.quiet_hours = { start: quiet['start'], end: quiet['end'], tz: quiet['tz'] }
      }
    }
    if (body['destinations'] !== undefined) {
      if (!Array.isArray(body['destinations'])) throw bad('Field "destinations" must be an array of { binding_id, enabled }')
      const known = new Set((await this.#deps.store().channelBindings.list(owner)).map(binding => binding.id))
      const destinations = { ...data.destinations }
      for (const entry of body['destinations'] as unknown[]) {
        const row = entry as Record<string, unknown> | null
        if (row === null || typeof row !== 'object' || typeof row['binding_id'] !== 'string' || typeof row['enabled'] !== 'boolean') throw bad('Each destination needs a string "binding_id" and a boolean "enabled"')
        if (!known.has(row['binding_id'])) throw bad(`Unknown destination "${row['binding_id']}"`)
        destinations[row['binding_id']] = row['enabled']
      }
      next.destinations = destinations
    }
    if (body['buttons'] !== undefined) {
      if (typeof body['buttons'] !== 'boolean') throw bad('Field "buttons" must be true or false')
      next.buttons = body['buttons']
    }
    await this.#deps.store().notifications.put(owner, next)
    return this.settings(owner)
  }

  /**
   * Show notifications in this browser too.
   * @throws AgentsApiRequestError 400 when it is not a subscription.
   */
  async addDevice(owner: OwnerId, body: Record<string, unknown>): Promise<NotificationSettings> {
    const device = readDevice(body, this.#now())
    const data = await this.#data(owner)
    await this.#deps.store().notifications.put(owner, { ...data, devices: [...(data.devices ?? []).filter(row => row.id !== device.id), device].slice(-MAX_DEVICES) })
    return this.settings(owner)
  }

  async removeDevice(owner: OwnerId, id: string): Promise<NotificationSettings> {
    const data = await this.#data(owner)
    if (data.devices?.some(row => row.id === id) === true) await this.#deps.store().notifications.put(owner, { ...data, devices: data.devices.filter(row => row.id !== id) })
    return this.settings(owner)
  }

  /** The ids of the owner's tasks marked "tell me when done". */
  async taskFlags(owner: OwnerId): Promise<ReadonlySet<string>> {
    return new Set(Object.keys((await this.#data(owner)).tasks ?? {}))
  }

  async setTaskFlag(owner: OwnerId, taskId: string, on: boolean): Promise<void> {
    const data = await this.#data(owner)
    const tasks = { ...data.tasks }
    if (on) tasks[taskId] = true
    else delete tasks[taskId]
    await this.#deps.store().notifications.put(owner, { ...data, tasks })
  }

  // ---- sending --------------------------------------------------------------------------------------------------

  async #places(owner: OwnerId, data: NotificationData): Promise<Places | undefined> {
    const transport = this.#transport
    const accounts = transport === undefined ? [] : (await this.#deps.store().channelBindings.list(owner)).filter(binding => data.destinations?.[binding.id] !== false && transport.canSend(binding.provider))
    const devices = data.devices ?? []
    return accounts.length === 0 && devices.length === 0 ? undefined : { accounts, devices, buttons: data.buttons !== false }
  }

  async #toDevices(owner: OwnerId, devices: readonly PushDevice[], message: PushMessage, urgent: boolean): Promise<number> {
    const results = await Promise.all(devices.map(async (device) => {
      try {
        const result = await this.#deps.push.send(device, message, urgent)
        if (result === 'gone') await this.removeDevice(owner, device.id)
        return result === 'sent'
      } catch (error: unknown) {
        this.#deps.warn(`agents-api: notify a browser failed: ${error instanceof Error ? error.message : 'Error'}`)
        return false
      }
    }))
    return results.filter(Boolean).length
  }

  /** The web address of an in-app path, or `undefined` without `AGENTRY_WEB_URL`. */
  #url(path: string): string | undefined {
    const base = this.#deps.webUrl
    return base === undefined || base === '' ? undefined : `${base.replace(/\/+$/u, '')}${path}`
  }

  #message(item: Pick<NotifyItem, 'title' | 'detail' | 'buttons' | 'link' | 'question'>): NotifyMessage {
    const style = (verb: NotifyVerb): 'primary' | 'danger' | 'default' => verb === 'approve' ? 'primary' : verb === 'deny' ? 'danger' : 'default'
    const url = item.link === undefined ? undefined : this.#url(item.link)
    return {
      title: item.title,
      ...(item.detail === undefined || item.detail === '' ? {} : { detail: item.detail }),
      buttons: item.buttons.map(button => ({ label: button.label, value: `${button.verb}:${button.value ?? ''}`, style: style(button.verb) })),
      open: item.link === undefined ? undefined : { label: url === undefined ? 'Open Agentry' : 'Open', ...(url === undefined ? {} : { url }) },
      ...(item.question !== undefined && item.buttons.length === 0 ? { footer: 'Reply to this message to answer.' } : {}),
    }
  }

  /** Post to every destination. @returns how many accepted it. */
  async #deliver(owner: OwnerId, places: Places, message: NotifyMessage, item?: Pick<NotifyItem, 'kind' | 'key' | 'link' | 'question'> & Partial<Pick<NotifyItem, 'detail' | 'buttons' | 'cut'>>): Promise<number> {
    const { question } = item ?? {}
    const actions = places.buttons && item?.buttons !== undefined ? pushActions({ ...item, buttons: item.buttons }) : []
    let sent = await this.#toDevices(owner, places.devices, { title: message.title, ...(message.detail === undefined ? {} : { body: message.detail }), link: item?.link ?? '/', ...(item === undefined ? {} : { tag: item.key }), ...(actions.length === 0 ? {} : { actions }) }, item?.kind === 'needs_you')
    const transport = this.#transport
    // An answer that is ready is on its way in a paired chat already, and for the others it would be noise.
    for (const binding of transport === undefined || item?.kind === 'finished' ? [] : places.accounts) {
      try {
        const result = await transport!.send(binding, message)
        sent += 1
        if (question !== undefined && result?.messageId !== undefined) this.#questions.set(`${binding.provider}:${result.messageId}`, { owner, actionId: question.actionId, at: this.#now() })
      } catch (error: unknown) {
        this.#deps.warn(`agents-api: notify to ${binding.provider} failed: ${error instanceof Error ? error.name : 'Error'}`)
      }
    }
    return sent
  }

  #state(owner: OwnerId): OwnerState {
    let state = this.#owners.get(owner)
    if (state === undefined) { state = { sent: [], batch: [], held: [] }; this.#owners.set(owner, state) }
    return state
  }

  #summary(items: readonly NotifyItem[]): NotifyMessage {
    const titles = items.slice(0, 3).map(item => `- ${item.title}`)
    if (items.length > 3) titles.push(`and ${String(items.length - 3)} more`)
    return this.#message({ title: `${String(items.length)} things need you`, detail: titles.join('\n'), buttons: [], link: '/overview' })
  }

  /** Send held items: one item as itself, several as a summary. */
  async #flush(owner: OwnerId, items: NotifyItem[]): Promise<void> {
    if (items.length === 0) return
    const data = await this.#data(owner)
    const places = await this.#places(owner, data)
    if (places === undefined) return
    const state = this.#state(owner)
    state.sent.push(this.#now())
    if (items.length === 1) await this.#deliver(owner, places, this.#message(items[0]!), items[0]!)
    else await this.#deliver(owner, places, this.#summary(items), { kind: items.some(item => item.kind === 'needs_you') ? 'needs_you' : 'problem', key: 'summary', link: '/overview' })
  }

  #armBatch(owner: OwnerId, state: OwnerState): void {
    if (state.batchTimer !== undefined) return
    const first = state.sent[0] ?? this.#now()
    const wait = Math.max(1000, first + WINDOW_MS - this.#now() + 50)
    state.batchTimer = setTimeout(() => {
      state.batchTimer = undefined
      const items = state.batch.splice(0)
      this.#track(this.#flush(owner, items))
    }, wait)
    state.batchTimer.unref()
  }

  #armQuiet(owner: OwnerId, state: OwnerState, quiet: NonNullable<NotificationSettings['quiet_hours']>): void {
    if (state.quietTimer !== undefined) return
    state.quietTimer = setTimeout(() => {
      state.quietTimer = undefined
      this.#track(this.#endQuiet(owner, state))
    }, untilQuietEnds(quiet, this.#now()))
    state.quietTimer.unref()
  }

  async #endQuiet(owner: OwnerId, state: OwnerState): Promise<void> {
    const quiet = (await this.#data(owner)).quiet_hours ?? null
    if (quiet !== null && inQuietHours(quiet, this.#now())) { this.#armQuiet(owner, state, quiet); return }
    await this.#flush(owner, state.held.splice(0))
  }

  #track(work: Promise<void>): void {
    const tracked = work.catch((error: unknown) => { this.#deps.warn(`agents-api: notify failed: ${error instanceof Error ? error.name : 'Error'}`) })
    this.#pending.add(tracked)
    void tracked.finally(() => { this.#pending.delete(tracked) })
  }

  /** Tell the owner about `item` (once per key), unless its kind is off. */
  async notify(owner: OwnerId, item: NotifyItem): Promise<void> {
    const data = await this.#data(owner)
    if (!this.#kinds(data)[KIND_FIELD[item.kind]]) return
    const now = this.#now()
    for (const [key, at] of this.#seen) if (now - at > KEEP_MS) this.#seen.delete(key)
    for (const [key, entry] of this.#questions) if (now - entry.at > KEEP_MS) this.#questions.delete(key)
    const seenKey = `${owner}\0${item.key}`
    if (this.#seen.has(seenKey)) return
    this.#seen.set(seenKey, now)
    const places = await this.#places(owner, data)
    // An answer that is ready goes to browsers only; without one it must not count against the messages of a minute.
    if (places === undefined || (item.kind === 'finished' && places.devices.length === 0)) return
    const state = this.#state(owner)
    if (inQuietHours(data.quiet_hours ?? null, now)) {
      // An old "has answered" in the morning says nothing new.
      if (item.kind === 'finished') return
      state.held.push(item)
      this.#armQuiet(owner, state, data.quiet_hours!)
      return
    }
    state.sent = state.sent.filter(at => now - at < WINDOW_MS)
    if (state.batch.length > 0 || state.sent.length >= MAX_PER_WINDOW) {
      if (item.kind === 'finished') return
      state.batch.push(item)
      this.#armBatch(owner, state)
      return
    }
    state.sent.push(now)
    await this.#deliver(owner, places, this.#message(item), item)
  }

  /** Send "Test from Agentry" to the enabled destinations. @returns how many accepted it. */
  async test(owner: OwnerId): Promise<number> {
    const places = await this.#places(owner, await this.#data(owner))
    return places === undefined ? 0 : await this.#deliver(owner, places, this.#message({ title: 'Test from Agentry', detail: 'If you can read this, messages from Agentry reach you here.', buttons: [] }))
  }

  // ---- items ----------------------------------------------------------------------------------------------------

  /** A request an agent is waiting on: approval, question, sign-in or secret. */
  interactionItem(info: { name: string; sessionId: string; botId: string | null }, action: ApprovalAction): NotifyItem {
    const link = info.botId === null ? `/c/${info.sessionId}` : `/bots/${info.botId}`
    const key = `action:${action.id}`
    if (action.tool_name === 'request_sign_in' || action.tool_name === 'secret_request') {
      const first = action.prompt.split(/\r?\n/u)[0] ?? ''
      return { kind: 'needs_you', key, title: action.tool_name === 'request_sign_in' ? `${info.name} needs you to sign in` : `${info.name} needs a key or login from you`, detail: brief(first), buttons: [], link }
    }
    if (action.kind === 'user_question') {
      const single = action.questions === undefined
      const choices = single ? action.options.slice(0, 6) : []
      return {
        kind: 'needs_you', key, title: `${info.name} has a question`, detail: brief(action.prompt), cut: oneLine(action.prompt).length > DETAIL_MAX,
        buttons: choices.map((label, index) => ({ verb: 'answer' as const, label: brief(label, 40), value: `${action.id}:${String(index)}` })),
        link, ...(single ? { question: { actionId: action.id } } : {}),
      }
    }
    return {
      kind: 'needs_you', key, title: `${info.name} is waiting for your approval`, detail: brief(action.prompt),
      // A tool may have shortened its text itself, and one that asks to leave the sandbox does not name the command.
      cut: action.kind === 'sandbox_escalation' || oneLine(action.prompt).length > DETAIL_MAX || /…|\.\.\./u.test(action.prompt),
      buttons: [
        { verb: 'approve', label: 'Approve', value: action.id },
        ...(action.can_remember === true ? [{ verb: 'always' as const, label: 'Always allow', value: action.id }] : []),
        { verb: 'deny', label: 'Deny', value: action.id },
      ], link,
    }
  }

  /** A problem for the Inbox. `actions` are what the web offers; retry, run now and dismiss become buttons, the rest the link. */
  problemItem(row: ProblemRow, actions: readonly ProblemAction[]): NotifyItem {
    const labels: Partial<Record<ProblemAction, [NotifyVerb, string]>> = { retry: ['retry', 'Retry'], run_now: ['run_now', 'Run now'], dismiss: ['dismiss', 'Dismiss'] }
    const buttons: NotifyButton[] = actions.flatMap((action) => {
      const entry = labels[action]
      return entry === undefined ? [] : [{ verb: entry[0], label: entry[1], value: row.id }]
    })
    const usage = row.kind === 'limit_reached' || row.kind === 'limit_warning'
    const link = usage ? '/overview?settings=usage'
      : row.kind === 'learning_failed' ? `${row.botId === null ? '' : '/bots'}/memory?agent=${encodeURIComponent(row.agentId ?? '')}`
      : row.botId !== null ? `/bots/${row.botId}`
      : row.sessionId !== null ? `/c/${row.sessionId}`
      : row.taskId !== null ? `/scheduled/${row.taskId}` : '/overview'
    return { kind: row.kind === 'limit_warning' ? 'usage' : 'problem', key: `problem:${row.id}`, title: row.title, ...(row.detail === '' ? {} : { detail: brief(row.detail.replace(/^[A-Za-z_]+: /u, '')) }), buttons, link }
  }

  // ---- answers --------------------------------------------------------------------------------------------------

  /**
   * A button was pressed: of an `agentry_notify` card in a paired account, or of a browser's notification.
   * @param owner - whose button it is; only their requests and problems can be answered.
   * @param value - the button value, `<verb>:<id>` (`answer:<actionId>:<choiceIndex>`).
   * @returns whether it was done, and the words to reply with.
   */
  async press(owner: OwnerId, value: string): Promise<{ done: boolean; message: string }> {
    const done = (message: string): { done: boolean; message: string } => ({ done: true, message })
    const not = (message: string): { done: boolean; message: string } => ({ done: false, message })
    const colon = value.indexOf(':')
    const verb = value.slice(0, colon)
    const rest = value.slice(colon + 1)
    try {
      if (verb === 'approve' || verb === 'deny' || verb === 'always') {
        const gone = 'That request is no longer waiting.'
        const found = await this.#ownedAction(owner, rest)
        if (found === undefined) return not(gone)
        if (verb === 'always' && found.action.can_remember !== true) return not('This one cannot be remembered. Open Agentry to approve it.')
        // It may have been answered while the owner was looked up.
        const result = this.#deps.approvals.answer(found.sessionId, rest, verb === 'deny' ? 'deny' : 'approve', undefined, verb === 'always' ? { remember: true } : undefined)
        if (result === 'not_found') return not(gone)
        return done(verb === 'always' ? 'Approved, and remembered.' : verb === 'approve' ? 'Approved.' : 'Denied.')
      }
      if (verb === 'answer') {
        const cut = rest.lastIndexOf(':')
        const actionId = rest.slice(0, cut)
        const index = Number(rest.slice(cut + 1))
        const gone = 'That question is no longer waiting.'
        const found = await this.#ownedAction(owner, actionId)
        if (found === undefined) return not(gone)
        const choice = found.action.questions === undefined ? found.action.options[index] : undefined
        if (choice === undefined) return not('Open Agentry to answer this one.')
        if (this.#deps.approvals.answer(found.sessionId, actionId, 'answer', { selected: [choice] }) === 'not_found') return not(gone)
        return done(`Answered: ${brief(choice, 60)}.`)
      }
      if (verb === 'retry' || verb === 'run_now' || verb === 'dismiss') return done(await this.#deps.problemAction(owner, verb, rest))
    } catch (error: unknown) {
      if (error instanceof AgentsApiRequestError) return not(error.message)
      throw error
    }
    return not('I did not understand that button.')
  }

  async #ownedAction(owner: OwnerId, actionId: string): Promise<{ sessionId: string; action: ApprovalAction } | undefined> {
    const found = this.#deps.approvals.find(actionId)
    if (found === undefined || !(await this.#deps.ownsSession(owner, found.sessionId))) return undefined
    return { sessionId: found.sessionId, action: found.action }
  }

  /**
   * A text reply in a direct message: when it answers a question message, answer the question.
   * @param repliedTo - the id of the message that was replied to.
   * @returns the words to reply with, or `undefined` when the reply is not an answer.
   */
  async reply(binding: ChannelBinding, repliedTo: string, text: string): Promise<string | undefined> {
    const entry = this.#questions.get(`${binding.provider}:${repliedTo}`)
    if (entry === undefined || entry.owner !== binding.ownerId) return undefined
    const found = await this.#ownedAction(binding.ownerId, entry.actionId)
    if (found === undefined || found.action.questions !== undefined) return undefined
    try {
      this.#deps.approvals.answer(found.sessionId, entry.actionId, 'answer', { selected: [], custom: text.trim() })
    } catch (error: unknown) {
      if (error instanceof AgentsApiRequestError) return error.message
      throw error
    }
    this.#questions.delete(`${binding.provider}:${repliedTo}`)
    return 'Answered.'
  }
}

export { NOTIFY_ACTION_ID }
