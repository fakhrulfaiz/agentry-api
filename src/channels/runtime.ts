import { createHash } from 'node:crypto'
import { Pool } from 'pg'
import type { Context } from '@deepseek-ai/cordis'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { CHANNEL_ADAPTERS } from './catalog.ts'
import { builtinAgent } from '../builtin-agents.ts'
import { listSavedAgents } from '../agent-kind.ts'
import { AGENTRY_BOT_ID } from '../agent-kind.ts'
import type { Features } from '../features.ts'
import { listDepartments } from '../bot-departments.ts'
import { getBot, listBots } from '../bot-records.ts'
import type { ResolvedChannelsConfig } from './config.ts'
import { ChannelDependencyError, worksWithoutWebhook } from './config.ts'
import type { SessionListener } from '../session-registry.ts'
import type { Store } from '../store/store.ts'
import type { ChannelBinding } from './types.ts'
import type { AgentsGateway } from '../gateway.ts'
import { NOTIFY_ACTION_ID, type NotifyMessage } from '../notify/types.ts'

interface ChatThread { id: string; post(value: unknown): Promise<unknown> }
interface ChatMessage { id?: string; text: string; author: { userId: string }; isMe?: boolean; replyTo?: { id?: string } }
interface ChatChannel { id: string; post(value: unknown): Promise<unknown> }
interface ChatLike {
  onDirectMessage(handler: (thread: ChatThread, message: ChatMessage, channel: ChatChannel) => Promise<void>): void
  onNewMention(handler: (thread: ChatThread, message: ChatMessage, channel: ChatChannel) => Promise<void>): void
  onSlashCommand(handler: (event: ChatSlashCommandEvent) => Promise<void>): void
  onAction(actionIds: string[], handler: (event: ChannelActionEvent) => Promise<void>): void
  openDM(userId: string): Promise<{ post(value: unknown): Promise<unknown> }>
  channel(channelId: string): ChatChannel
  webhooks: Record<string, (request: Request, options?: { waitUntil?: (promise: Promise<unknown>) => void }) => Promise<Response>>
  initialize(): Promise<void>
  shutdown(): Promise<void>
}
interface ChannelActionEvent { actionId: string; value?: string; user: { userId: string }; thread: ChatThread | null; threadId: string }
interface ChatSlashCommandEvent { command: string; text: string; user: { userId: string; isMe?: boolean }; channel: ChatChannel; adapter: { name: string } }

export interface ChannelRuntimeDeps {
  ctx: Context
  config: ResolvedChannelsConfig
  /** Postgres URL: the runtime opens its own pool for Chat SDK state. Not needed when `state` is given. */
  databaseUrl?: string
  /** Chat SDK state adapter from the caller (the SQLite edition); replaces the Postgres pool state. */
  state?: unknown
  /** Whether this API has an address platforms can post to (default true). Off: only polling adapters start (Telegram with `mode: 'polling'`). */
  publicWebhooks?: boolean
  gateway: AgentsGateway
  store: Store
  /** Which optional features are on (default: all). */
  features?: Features | undefined
}

function providerFrom(channel: ChatChannel, thread: ChatThread): string {
  return channel.id.split(':', 1)[0] || thread.id.split(':', 1)[0] || ''
}

/** @returns a session listener that posts each approval a turn asks for once, as a card with Approve and Deny. */
function approvalCards(deps: ChannelRuntimeDeps, provider: string, thread: ChatThread): SessionListener {
  const posted = new Set<string>()
  return (event) => {
    if (event.type !== 'agent.session.requires_action') return
    for (const action of event.session.required_actions) {
      if (action.type !== 'approval' || posted.has(action.id)) continue
      posted.add(action.id)
      void (async () => {
        const mod = await import('chat')
        const card = mod.Card({ title: 'Approval required', subtitle: action.prompt, children: [mod.CardText(`${action.tool_name ?? 'Agentry tool'} · ${action.kind}`), mod.Actions([mod.Button({ id: 'agentry_approve', label: 'Approve', style: 'primary', value: action.id }), mod.Button({ id: 'agentry_deny', label: 'Deny', style: 'danger', value: action.id })])] })
        await thread.post(card)
      })().catch(error => deps.ctx.logger.warn(`agents-api: channel approval card failed (${provider}): ${error instanceof Error ? error.name : 'Error'}`))
    }
  }
}

/** Answers in the bot's own chat, the one the web app shows; the binding keeps its session so approvals reach it. */
async function answerAsBot(deps: ChannelRuntimeDeps, store: Store, thread: ChatThread, provider: string, binding: ChannelBinding, botId: string, text: string): Promise<void> {
  let unsubscribe: (() => void) | undefined
  try {
    const answers = await deps.gateway.channelBots.send(binding.ownerId, botId, text, async (sessionId) => {
      await store.channelBindings.setSession(binding.ownerId, binding.id, sessionId)
      unsubscribe = deps.gateway.subscribeChannelSession(sessionId, approvalCards(deps, provider, thread))
    })
    for (const answer of answers.length === 0 ? ['That turn ended without an answer.'] : answers) await thread.post(answer)
  } catch (error) {
    deps.ctx.logger.error(`agents-api: channel turn failed (${provider}): ${error instanceof Error ? error.name : 'Error'}`)
    await thread.post('Sorry, I could not start that turn.')
  } finally {
    unsubscribe?.()
  }
}

async function handleMessage(deps: ChannelRuntimeDeps, store: Store, thread: ChatThread, message: ChatMessage, channel: ChatChannel): Promise<void> {
  if ((message as ChatMessage & { author: { isMe?: boolean } }).author.isMe) return
  const provider = providerFrom(channel, thread)
  if (await handleChannelCommand(deps, provider, message.author.userId, message.text, value => thread.post(value))) return
  const binding = await store.channelBindings.find(provider, message.author.userId)
  if (binding && message.replyTo?.id !== undefined) {
    // A reply to a question the Notifier sent answers that question.
    const answered = await deps.gateway.notifier.reply(binding, message.replyTo.id, message.text)
    if (answered !== undefined) { await thread.post(answered); return }
  }
  if (!binding) {
    await thread.post('Open Agentry Settings → Channels, create a pairing code, then send /pair CODE here.')
    return
  }
  // A message a workflow waits for starts it and stays out of the chat.
  const started = await deps.gateway.channelWorkflows(binding.ownerId, provider, message.text, (message as { id?: string }).id)
  if (started.length > 0) { await thread.post(`Started ${started.join(', ')}.`); return }
  const botId = await deps.gateway.channelBots.botOf(binding.ownerId, binding.agentId)
  if (botId !== undefined) {
    await answerAsBot(deps, store, thread, provider, binding, botId, message.text)
    return
  }
  let sessionId = binding.sessionId
  if (!sessionId || !(await store.sessions.get(sessionId, binding.ownerId))) {
    const created = await deps.gateway.createChannelSession(binding.ownerId, binding.agentId, { source: provider, channel: provider })
    sessionId = created.id
    await store.channelBindings.setSession(binding.ownerId, binding.id, sessionId)
    await thread.post('Started a new Agentry chat.')
  }
  const chunks: string[] = []
  let wake: (() => void) | undefined
  let ended = false
  let failure = false
  const approvals = approvalCards(deps, provider, thread)
  const finish = (failed = false) => { ended = true; failure ||= failed; wake?.(); wake = undefined }
  const unsubscribe = deps.gateway.subscribeChannelSession(sessionId, event => {
    if (event.type === 'agent.session.turn.output_text.delta') {
      const delta = 'delta' in event ? event.delta : undefined
      if (typeof delta === 'string' && delta) { chunks.push(delta); wake?.(); wake = undefined }
    } else if (event.type === 'agent.session.requires_action') {
      approvals(event, undefined)
    } else if (event.type === 'agent.session.turn.failed' || event.type === 'agent.session.failed') finish(true)
    else if (event.type === 'agent.session.turn.completed' || event.type === 'agent.session.turn.cancelled' || event.type === 'agent.session.idle') finish()
  })
  const stream = async function* (): AsyncGenerator<string> {
    let sent = 0
    try {
      while (true) {
        while (sent < chunks.length) yield chunks[sent++]!
        if (ended) break
        await new Promise<void>(resolve => { wake = resolve })
      }
      if (failure && sent === 0) yield 'Sorry, that turn failed.'
    } finally { unsubscribe() }
  }
  try {
    await deps.gateway.channelInput(binding.ownerId, sessionId, message.text)
    await thread.post(stream())
  } catch (error) {
    unsubscribe()
    deps.ctx.logger.error(`agents-api: channel turn failed (${provider}): ${error instanceof Error ? error.name : 'Error'}`)
    await thread.post('Sorry, I could not start that turn.')
  }
}

/** The Chat SDK card of a Notifier message: title, short detail, one button per action and an Open link. */
async function buildNotifyCard(message: NotifyMessage): Promise<unknown> {
  const mod = await import('chat')
  const buttons: unknown[] = message.buttons.map(button => mod.Button({ id: NOTIFY_ACTION_ID, label: button.label, value: button.value, ...(button.style === 'default' ? {} : { style: button.style }) }))
  if (message.open?.url !== undefined) buttons.push(mod.LinkButton({ label: message.open.label, url: message.open.url }))
  const children: unknown[] = []
  if (message.open !== undefined && message.open.url === undefined) children.push(mod.CardText(message.open.label))
  if (message.footer !== undefined) children.push(mod.CardText(message.footer))
  if (buttons.length > 0) children.push(mod.Actions(buttons as never))
  return mod.Card({ title: message.title, ...(message.detail === undefined ? {} : { subtitle: message.detail }), children: children as never })
}

/** Accept the documented command, bot-addressed Telegram commands, and a pasted code by itself. */
function pairingCode(text: string): string | undefined {
  const normalized = text.trim().replace(/[\u200B-\u200D\uFEFF]/gu, '').replace(/\s+/gu, ' ')
  const command = /^(?:(?:<@[^>]+>|@\S+)\s*)?\/?pair(?:@\w+)?\s+([A-Fa-f0-9]{10})$/iu.exec(normalized)
  if (command?.[1]) return command[1].toUpperCase()
  return /^[A-Fa-f0-9]{10}$/u.test(normalized) ? normalized.toUpperCase() : undefined
}

async function consumePairingCode(store: Store, provider: string, platformUserId: string, code: string): Promise<boolean> {
  const hash = createHash('sha256').update(code).digest('hex')
  return (await store.channelCodes.consume(hash, provider, platformUserId)) !== undefined
}

/** Exported for tests. */
export async function handleChannelCommand(
  deps: ChannelRuntimeDeps,
  provider: string,
  platformUserId: string,
  text: string,
  post: (value: unknown) => Promise<unknown>,
): Promise<boolean> {
  const code = pairingCode(text)
  if (code) {
    const paired = await consumePairingCode(deps.store, provider, platformUserId, code)
    await post(paired ? 'Paired. You can chat with Agentry now.' : 'That code is invalid or expired.')
    return true
  }
  const command = /^\/(start|help|new|status|agents|agent|bots|bot|pair)(?:@\w+)?(?:\s+(.*))?$/iu.exec(text.trim())
  if (!command) return false
  const name = command[1]!.toLowerCase()
  if (name === 'help') {
    await post('Agentry channel commands:\n/start — begin or check this connection\n/pair CODE — link this account\n/agents — list available agents\n/agent NAME — switch this account to an agent\n/bots — list your bots\n/bot NAME — switch this account to a bot\n/new — start a fresh chat with the same agent\n/status — show the linked agent and chat state\n/help — show this message')
    return true
  }
  if (name === 'pair') {
    await post('Create a pairing code in Agentry Settings → Channels, then send /pair CODE.')
    return true
  }
  const binding = await deps.store.channelBindings.find(provider, platformUserId)
  if (!binding) {
    await post(name === 'start'
      ? 'Welcome to Agentry. Open Agentry Settings → Channels, choose an agent, create a pairing code, then send /pair CODE here. Send /help for commands.'
      : 'This account is not paired. Open Agentry Settings → Channels, create a pairing code, then send /pair CODE here.')
    return true
  }
  if (name === 'start') {
    const agent = binding.agentId ? builtinAgent(binding.agentId, '') ?? await deps.store.agents.get(binding.ownerId, binding.agentId) : undefined
    await post(`You’re connected to Agentry${agent?.name ? ` as ${agent.name}` : ''}. Send a message to start chatting, or /help for commands.`)
    return true
  }
  if (name === 'agents' || name === 'agent') {
    const builtin = builtinAgent('agentry', '')
    const saved = await listSavedAgents(deps.store, binding.ownerId, { limit: 100 })
    const agents = [...(builtin ? [builtin] : []), ...saved.data]
    const target = command[2]?.trim()
    if (name === 'agents' || !target) {
      const rows = agents.map(agent => `${agent.name ?? agent.id} — ${agent.id}`)
      await post(`Available agents:\n${rows.join('\n')}\nUse /agent NAME or /agent ID to switch.`)
      return true
    }
    let selected = agents.find(agent => agent.id === target)
    if (!selected) {
      const matching = agents.filter(agent => agent.name?.toLocaleLowerCase() === target.toLocaleLowerCase())
      if (matching.length === 1) selected = matching[0]
      else if (matching.length > 1) { await post('More than one agent has that name. Use its ID from /agents.'); return true }
    }
    if (!selected) { await post('Agent not found. Use /agents to see available agent names and IDs.'); return true }
    if (binding.agentId === selected.id) { await post(`${selected.name ?? selected.id} is already selected.`); return true }
    await deps.store.channelBindings.setAgent(binding.ownerId, binding.id, selected.id)
    await post(`Switched to ${selected.name ?? selected.id}. Your next message starts a new chat; previous chats remain in Agentry history.`)
    return true
  }
  if ((name === 'bots' || name === 'bot') && deps.features?.enabled('bots') === false) {
    await post('Bots are not available.')
    return true
  }
  if (name === 'bots' || name === 'bot') {
    const bots = await listBots(deps.store, binding.ownerId)
    // The crown exists once the web app has listed bots; until then it is simply not offered here.
    const crown = await getBot(deps.store, binding.ownerId, AGENTRY_BOT_ID)
    const all = [...(crown === undefined ? [] : [crown]), ...bots.filter(bot => bot.id !== AGENTRY_BOT_ID)]
    const departments = new Map((await listDepartments(deps.store, binding.ownerId)).map(row => [row.id, row.name]))
    const target = command[2]?.trim().replace(/^@/u, '')
    if (name === 'bots' || !target) {
      const rows = all.map(bot => `${bot.id === AGENTRY_BOT_ID ? '👑 ' : ''}${bot.name} — @${bot.handle} (${departments.get(bot.department_id ?? '') ?? 'Bots'}) — ${bot.id}`)
      await post(`Your bots:\n${rows.join('\n')}\nUse /bot NAME to switch.`)
      return true
    }
    let selected = all.find(bot => bot.id === target || bot.handle.toLowerCase() === target.toLowerCase())
    if (!selected) {
      const matching = all.filter(bot => bot.name.toLocaleLowerCase() === target.toLocaleLowerCase())
      if (matching.length === 1) selected = matching[0]
      else if (matching.length > 1) { await post('More than one bot has that name. Use its ID from /bots.'); return true }
    }
    if (!selected) { await post('Bot not found. Use /bots to see your bots.'); return true }
    if (binding.agentId === selected.id) { await post(`${selected.name} is already selected.`); return true }
    await deps.store.channelBindings.setAgent(binding.ownerId, binding.id, selected.id)
    await post(`Switched to ${selected.name}. Your next message starts a new chat.`)
    return true
  }
  if (name === 'status') {
    const row = binding.sessionId ? await deps.store.sessions.get(binding.sessionId, binding.ownerId) : undefined
    const agent = binding.agentId ? builtinAgent(binding.agentId, '') ?? await deps.store.agents.get(binding.ownerId, binding.agentId) : undefined
    const agentName = agent?.name ?? (binding.agentId === null || binding.agentId === 'agentry' ? 'Agentry' : binding.agentId)
    await post(`Paired with ${agentName}. Chat status: ${row?.status ?? 'not started'}${binding.sessionId ? ` · session ${binding.sessionId}` : ''}.`)
    return true
  }
  const botId = await deps.gateway.channelBots.botOf(binding.ownerId, binding.agentId)
  if (botId === undefined) {
    const session = await deps.gateway.createChannelSession(binding.ownerId, binding.agentId, { source: provider, channel: provider })
    await deps.store.channelBindings.setSession(binding.ownerId, binding.id, session.id)
  } else await deps.gateway.channelBots.startNew(binding.ownerId, botId)
  const agent = binding.agentId ? builtinAgent(binding.agentId, '') ?? await deps.store.agents.get(binding.ownerId, binding.agentId) : undefined
  await post(`Started a new chat with ${agent?.name ?? (binding.agentId === null || binding.agentId === 'agentry' ? 'Agentry' : binding.agentId)}. Your previous chat remains in Agentry history.`)
  return true
}

async function registerTelegramCommands(options: Record<string, unknown>, ctx: Context): Promise<void> {
  const token = typeof options['botToken'] === 'string' ? options['botToken'] : process.env['TELEGRAM_BOT_TOKEN']
  if (!token) return
  try {
    const response = await fetch(`https://api.telegram.org/bot${token}/setMyCommands`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ commands: [
        { command: 'start', description: 'Begin or check your Agentry connection' },
        { command: 'help', description: 'Show available Agentry commands' },
        { command: 'agents', description: 'List available agents' },
        { command: 'agent', description: 'Switch the agent for this chat' },
        { command: 'bots', description: 'List your bots' },
        { command: 'bot', description: 'Switch to a bot' },
        { command: 'new', description: 'Start a fresh chat' },
        { command: 'status', description: 'Show the current agent and chat status' },
        { command: 'pair', description: 'Link this account with a pairing code' },
      ] }),
    })
    const result = await response.json().catch(() => null) as { ok?: unknown } | null
    if (!response.ok || result?.ok !== true) ctx.logger.warn(`agents-api: could not publish Telegram command suggestions (HTTP ${response.status})`)
  } catch (error) {
    ctx.logger.warn(`agents-api: could not publish Telegram command suggestions (${error instanceof Error ? error.name : 'Error'})`)
  }
}

async function readBody(req: IncomingMessage, limit = 1024 * 1024): Promise<Buffer> {
  const chunks: Buffer[] = []
  let bytes = 0
  for await (const part of req) {
    const chunk = Buffer.isBuffer(part) ? part : Buffer.from(part as Uint8Array)
    bytes += chunk.length
    if (bytes > limit) throw new Error('body_too_large')
    chunks.push(chunk)
  }
  return Buffer.concat(chunks)
}

async function dispatchWebhook(chat: ChatLike, provider: string, req: IncomingMessage, res: ServerResponse, ctx: Context): Promise<void> {
  const handler = chat.webhooks[provider]
  if (!handler) { res.writeHead(404); res.end(); return }
  try {
    const body = await readBody(req)
    const url = new URL(req.url ?? '/', 'http://localhost')
    const request = new Request(url, { method: req.method ?? 'POST', headers: req.headers as HeadersInit, ...(body.length ? { body: new Blob([new Uint8Array(body)]) } : {}) })
    const pending: Promise<unknown>[] = []
    const response = await handler(request, { waitUntil: promise => { pending.push(promise) } })
    const responseBody = Buffer.from(await response.arrayBuffer())
    res.writeHead(response.status, Object.fromEntries(response.headers.entries()))
    res.end(responseBody)
    void Promise.allSettled(pending).then(results => {
      for (const result of results) if (result.status === 'rejected') ctx.logger.error(`agents-api: channel webhook handler failed (${provider}): ${result.reason instanceof Error ? result.reason.name : 'Error'}`)
    })
  } catch (error) {
    const status = error instanceof Error && error.message === 'body_too_large' ? 413 : 500
    if (!res.headersSent) res.writeHead(status, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({ ok: false }))
    ctx.logger.warn(`agents-api: channel webhook failed (${provider}): ${error instanceof Error ? error.name : 'Error'}`)
  }
}

/** Start the configured Chat SDK adapters and mount one verified webhook route per adapter. */
export async function startChannelRuntime(deps: ChannelRuntimeDeps): Promise<() => Promise<void>> {
  if (!deps.config.enabled) return async () => undefined
  const configured = CHANNEL_ADAPTERS.filter(adapter => deps.config.adapters[adapter.id]?.enabled)
  if (configured.length === 0) throw new Error('agents-api: channels are enabled but no adapters are configured')
  const publicWebhooks = deps.publicWebhooks ?? true
  const enabled = configured.filter(adapter => publicWebhooks || worksWithoutWebhook(adapter.id, deps.config.adapters[adapter.id]?.options))
  for (const skipped of configured.filter(adapter => !enabled.includes(adapter))) deps.ctx.logger.warn(`agents-api: channel ${skipped.id} needs a public address and is unavailable in the local edition`)
  if (enabled.length === 0) return async () => undefined
  if (deps.state === undefined && deps.databaseUrl === undefined) throw new Error('agents-api: channels need a state adapter or a Postgres URL')
  const pool = deps.state === undefined ? new Pool({ connectionString: deps.databaseUrl }) : undefined
  try {
    const [chatModule, stateModule] = await Promise.all([import('chat'), deps.state === undefined ? import('@chat-adapter/state-pg') : Promise.resolve(undefined)])
    const adapters: Record<string, unknown> = {}
    for (const definition of enabled) {
      try {
        const module = await import(definition.importPath ?? definition.packageName) as Record<string, unknown>
        const factory = module[definition.factoryName]
        if (typeof factory !== 'function') throw new Error(`missing export ${definition.factoryName}`)
        adapters[definition.id] = (factory as (options: Record<string, unknown>) => unknown)(deps.config.adapters[definition.id]!.options)
      } catch (cause) {
        throw new ChannelDependencyError(definition.packageName, cause)
      }
    }
    const state = deps.state ?? (stateModule!.createPostgresState as (options: Record<string, unknown>) => unknown)({ client: pool, keyPrefix: 'agentry-channels', autoCreateSchema: false })
    const Chat = chatModule.Chat as unknown as new (options: Record<string, unknown>) => ChatLike
    const chat = new Chat({ userName: 'agentry', adapters, state, fallbackStreamingPlaceholderText: null, logger: 'error' })
    const handle = async (thread: ChatThread, message: ChatMessage, channel: ChatChannel) => handleMessage(deps, deps.store, thread, message, channel)
    chat.onDirectMessage(handle)
    chat.onNewMention(handle)
    chat.onSlashCommand(async event => {
      if (event.user.isMe) return
      const provider = event.channel.id.split(':', 1)[0] || event.adapter.name.toLowerCase()
      const text = `${event.command}${event.text ? ` ${event.text}` : ''}`
      await handleChannelCommand(deps, provider, event.user.userId, text, value => event.channel.post(value))
    })
    chat.onAction(['agentry_approve', 'agentry_deny'], async event => {
      if (!event.thread || !event.value) return
      const provider = event.threadId.split(':', 1)[0] ?? ''
      const binding = await deps.store.channelBindings.find(provider, event.user.userId)
      if (!binding?.sessionId) return
      const decision = event.actionId === 'agentry_approve' ? 'approve' : 'deny'
      if (await deps.gateway.channelApproval(binding.ownerId, binding.sessionId, event.value, decision) === 'not_found') return
      await event.thread.post(decision === 'approve' ? 'Approved.' : 'Denied.')
    })
    chat.onAction([NOTIFY_ACTION_ID], async event => {
      if (!event.value) return
      const provider = event.threadId.split(':', 1)[0] ?? ''
      const binding = await deps.store.channelBindings.find(provider, event.user.userId)
      if (!binding) return
      const { message } = await deps.gateway.notifier.press(binding.ownerId, event.value)
      if (event.thread) await event.thread.post(message)
    })
    const detachNotifier = deps.gateway.notifier.attach({
      canSend: provider => enabled.some(adapter => adapter.id === provider && adapter.canReply),
      send: async (binding, message) => {
        const card = await buildNotifyCard(message)
        let target: { post(value: unknown): Promise<unknown> }
        try { target = await chat.openDM(binding.platformUserId) } catch { target = chat.channel(`${binding.provider}:${binding.platformUserId}`) }
        const sent = await target.post(card) as { id?: unknown } | undefined
        return { messageId: typeof sent?.id === 'string' && sent.id !== '' ? sent.id : undefined }
      },
    })
    await chat.initialize()
    const telegramOptions = deps.config.adapters['telegram']?.options
    if (enabled.some(adapter => adapter.id === 'telegram') && telegramOptions) await registerTelegramCommands(telegramOptions, deps.ctx)
    const disposers = enabled.filter(adapter => publicWebhooks || !worksWithoutWebhook(adapter.id, deps.config.adapters[adapter.id]?.options)).map(adapter => {
      const customPath = deps.config.adapters[adapter.id]?.options['webhookPath']
      const path = typeof customPath === 'string' && customPath.startsWith('/') ? customPath : adapter.webhookPath
      return deps.ctx.webServer.register({ kind: 'exact', path, auth: 'anonymous', handler: (req: IncomingMessage, res: ServerResponse) => { void dispatchWebhook(chat, adapter.id, req, res, deps.ctx) } })
    })
    return async () => {
      detachNotifier()
      for (const dispose of disposers) dispose()
      await chat.shutdown()
      await pool?.end()
    }
  } catch (error) {
    await pool?.end()
    throw error
  }
}
