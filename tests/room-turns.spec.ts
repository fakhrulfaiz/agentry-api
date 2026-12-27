/**
 * Room turns: queued lines, stored replies, handoff, approvals, and the
 * continuity that makes a bot independent of the agent it came from.
 */

import { describe, expect, it, vi } from 'vitest'
import { createSavedAgent } from '../src/agent-service.ts'
import { ownerId, type OwnerId } from '../src/auth/authenticator.ts'
import { evolveAgentToBot, getBot, updateBotProfile } from '../src/bot-records.ts'
import { queueRoomLine } from '../src/room-queue.ts'
import { appendRoomMessage, createRoom, getRoom, listRoomMessages } from '../src/room-routing.ts'
import { OpenDelegations } from '../src/delegation/open.ts'
import { RoomTurns, type RoomTurnDeps, type RoomTurnEvent } from '../src/room-turns.ts'
import type { OAIAgentSession } from '../src/types.ts'
import { MemoryStore } from './support/memory-store.ts'

type Listener = (event: RoomTurnEvent) => void

async function harness(extra: Partial<RoomTurnDeps> = {}) {
  const store = new MemoryStore()
  const owner = ownerId('alice')
  await store.ensureOwner(owner)
  const prompts: Array<{ agent_id?: string; metadata: Record<string, string> }> = []
  const sent: string[] = []
  const socialAtCreate: Array<string | null | undefined> = []
  const refresh = vi.fn(async () => {})
  const listeners = new Set<Listener>()
  const fire = (event: RoomTurnEvent): void => { for (const fn of [...listeners]) fn(event) }
  let reply = 'A reply from the bot'
  let approval = false
  let duringTurn: (() => void | Promise<void>) | undefined
  let duringEnsure: (() => void | Promise<void>) | undefined

  const deps: RoomTurnDeps = {
    store,
    createSession: async (_owner, params) => {
      prompts.push({
        ...(params.environment === undefined ? {} : { environment: params.environment }),
        ...(typeof params.agent_id === 'string' ? { agent_id: params.agent_id } : {}),
        metadata: params.metadata ?? {},
      })
      const id = `sess_${String(prompts.length)}`
      await store.sessions.insert({
        id,
        ownerId: owner,
        agentId: typeof params.agent_id === 'string' ? params.agent_id : null,
        environmentId: null,
        projectId: null,
        dshSessionId: id,
        status: 'idle',
        lastError: null,
        model: 'deepseek-chat',
        reasoningEffort: null,
        body: {
          agent: { model: 'deepseek-chat' } as never,
          environment: { type: 'local' } as never,
          metadata: params.metadata ?? {},
          vault_ids: [],
        },
        createdAt: new Date(),
        updatedAt: new Date(),
      })
      return { id } as OAIAgentSession
    },
    ensureLive: async () => {
      const pending = duringEnsure
      duringEnsure = undefined
      if (pending !== undefined) await pending()
    },
    triggerTurn: async (_sessionId, text) => {
      sent.push(text)
      fire({
        type: 'agent.session.item.done',
        item: { id: 'item_reply_1', type: 'message', role: 'assistant', content: [{ type: 'output_text', text: reply }] },
      })
      if (approval) {
        fire({
          type: 'agent.session.requires_action',
          session: {
            required_actions: [{
              type: 'approval',
              id: 'appr_1',
              kind: 'tool_approval',
              prompt: 'Approve sending the message?',
              options: ['approve', 'deny'],
              tool_name: 'gmail_send_email',
            }],
          },
        })
      }
      const pending = duringTurn
      duringTurn = undefined
      if (pending !== undefined) await pending()
      fire({ type: 'agent.session.idle' })
    },
    cancelTurn: vi.fn(),
    refreshSession: refresh,
    subscribe: (_sessionId, fn) => {
      listeners.add(fn)
      return () => { listeners.delete(fn) }
    },
    logger: { warn: vi.fn() },
    ...extra,
  }
  const turns = new RoomTurns(deps)

  const bot = async (name: string, handle: string, socialPrompt?: string) => {
    const source = await createSavedAgent(store, owner, {
      model: 'deepseek-chat',
      name: `${name} source`,
      description: `${name} helper`,
    })
    const profile = await evolveAgentToBot(store, owner, { source_agent_id: source.id, name, handle })
    if (socialPrompt !== undefined) await updateBotProfile(store, owner, profile.id, { social_prompt: socialPrompt })
    return { source, profile }
  }

  return {
    store, owner, turns, bot, prompts, sent, refresh, deps,
    setReply: (text: string) => { reply = text },
    setApproval: (value: boolean) => { approval = value },
    setDuringTurn: (fn: (() => void | Promise<void>) | undefined) => { duringTurn = fn },
    setDuringEnsure: (fn: (() => void | Promise<void>) | undefined) => { duringEnsure = fn },
    emit: fire,
    cancelTurn: deps.cancelTurn,
    addRoomSession: async (roomId: string, botId: string, extra: Record<string, string>) => {
      const id = `sched_${String(extra.schedule === 'true' ? 1 : 0)}`
      await store.sessions.insert({
        id,
        ownerId: owner,
        agentId: botId,
        environmentId: null,
        projectId: null,
        dshSessionId: id,
        status: 'idle',
        lastError: null,
        model: 'deepseek-chat',
        reasoningEffort: null,
        body: {
          agent: {} as never,
          environment: { type: 'local' } as never,
          metadata: { room_id: roomId, bot_id: botId, kind: 'room_schedule', ...extra },
          vault_ids: [],
        },
        createdAt: new Date(),
        updatedAt: new Date(),
      })
      return id
    },
    /** The fake session setup reads the current profile, just like `buildAgentSetup` does. */
    noteSocial: async (botId: string) => {
      socialAtCreate.push((await getBot(store, owner, botId))?.social_prompt)
    },
    socialAtCreate,
  }
}

async function line(store: MemoryStore, owner: OwnerId, roomId: string, text: string) {
  const message = await appendRoomMessage(store, owner, roomId, { author: { kind: 'you' }, text })
  if (message === undefined) throw new Error(`room ${roomId} not found`)
  return message
}

describe('room turns', () => {
  it('leaves a paused bot paused while it answers its owner', async () => {
    const h = await harness()
    const { profile } = await h.bot('Ada', 'ada')
    const room = await createRoom(h.store, h.owner, { kind: 'dm', member_bot_ids: [profile.id] })
    await updateBotProfile(h.store, h.owner, profile.id, { presence: 'paused' })
    const trigger = await line(h.store, h.owner, room.id, 'are you there?')
    let during: string | undefined
    h.setDuringTurn(async () => { during = (await getBot(h.store, h.owner, profile.id))?.presence })

    await h.turns.run(h.owner, room.id, profile.id, trigger.id)

    expect(during).toBe('paused')
    expect((await getBot(h.store, h.owner, profile.id))?.presence).toBe('paused')
    expect(h.sent).toHaveLength(1)
  })

  it('gives a queued line with files a turn of its own, so its files stay with its words', async () => {
    const files: Array<readonly string[] | undefined> = []
    const h = await harness()
    const own = h.deps.triggerTurn
    h.deps.triggerTurn = async (sessionId, text, ids) => { files.push(ids); await own(sessionId, text, ids) }
    const { profile } = await h.bot('Ada', 'ada')
    const room = await createRoom(h.store, h.owner, { kind: 'dm', member_bot_ids: [profile.id] })
    const file = { id: 'file_1', name: 'a.txt', media_type: 'text/plain', bytes: 1 }
    const queued = await appendRoomMessage(h.store, h.owner, room.id, { author: { kind: 'you' }, text: 'read this', files: [file] })
    await queueRoomLine(h.store, h.owner, room.id, queued!.id)
    const trigger = await line(h.store, h.owner, room.id, 'now answer')

    await h.turns.run(h.owner, room.id, profile.id, trigger.id)
    await vi.waitFor(() => expect(h.sent).toHaveLength(2))

    expect(h.sent).toEqual(['now answer', 'read this'])
    expect(files).toEqual([undefined, ['file_1']])
  })

  it('feeds queued lines into the next prompt and stores the bot reply with the session id', async () => {
    const h = await harness()
    const { profile } = await h.bot('Ada', 'ada')
    const room = await createRoom(h.store, h.owner, { kind: 'dm', member_bot_ids: [profile.id] })
    const queued = await line(h.store, h.owner, room.id, 'queued earlier')
    await queueRoomLine(h.store, h.owner, room.id, queued.id)
    const trigger = await line(h.store, h.owner, room.id, 'now answer')

    await h.turns.run(h.owner, room.id, profile.id, trigger.id)

    expect(h.prompts[0]).toMatchObject({ agent_id: profile.id, metadata: { room_id: room.id, bot_id: profile.id } })
    expect(h.sent[0]).toContain('queued earlier')
    expect(h.sent[0]).toContain('now answer')
    const messages = await listRoomMessages(h.store, h.owner, room.id)
    expect(messages).toEqual(expect.arrayContaining([
      expect.objectContaining({
        author: { kind: 'bot', bot_id: profile.id },
        role: 'assistant',
        text: 'A reply from the bot',
        session_id: 'sess_1',
        item_id: 'item_reply_1',
        reply_to: trigger.id,
      }),
    ]))
  })

  it('gives a queued line to the running turn, and files what follows under that line', async () => {
    const steered: string[] = []
    const h = await harness({ steerTurn: async (_id, text) => { steered.push(text); return true } })
    const { profile } = await h.bot('Ada', 'ada')
    const room = await createRoom(h.store, h.owner, { kind: 'dm', member_bot_ids: [profile.id] })
    const first = await line(h.store, h.owner, room.id, 'make a plan')
    const user = (id: string) => h.emit({ type: 'agent.session.turn.item.done', item: { id, type: 'message', role: 'user' } })
    const say = (id: string, text: string) => h.emit({ type: 'agent.session.turn.item.done', item: { id, type: 'message', role: 'assistant', content: [{ type: 'output_text', text }] } })
    h.deps.triggerTurn = async () => { user('u1'); say('a1', 'Here is the plan') }
    const turn = h.turns.run(h.owner, room.id, profile.id, first.id)
    await vi.waitFor(async () => {
      const second = (await listRoomMessages(h.store, h.owner, room.id)).find(one => one.text === 'shorter please') ?? await line(h.store, h.owner, room.id, 'shorter please')
      await queueRoomLine(h.store, h.owner, room.id, second.id)
      expect(await h.turns.sendNow(h.owner, room.id, second.id)).toBe(true)
    })
    expect(steered).toEqual(['shorter please'])
    user('u2'); say('a2', 'Shorter plan'); h.emit({ type: 'agent.session.idle' })
    await turn
    const messages = await listRoomMessages(h.store, h.owner, room.id)
    expect(messages.map(one => one.text)).toEqual(['make a plan', 'Here is the plan', 'shorter please', 'Shorter plan'])
    expect(messages.some(one => one.queued === true)).toBe(false)
  })

  it('keeps a line queued when the turn ended before it could go in', async () => {
    const h = await harness({ steerTurn: async () => false })
    const { profile } = await h.bot('Ada', 'ada')
    const room = await createRoom(h.store, h.owner, { kind: 'dm', member_bot_ids: [profile.id] })
    const waiting = await line(h.store, h.owner, room.id, 'and this')
    await queueRoomLine(h.store, h.owner, room.id, waiting.id)
    expect(await h.turns.sendNow(h.owner, room.id, waiting.id)).toBe(false)
    expect(await listRoomMessages(h.store, h.owner, room.id)).toEqual([expect.objectContaining({ id: waiting.id, queued: true })])
    // With a turn that ends in the same moment, the line runs as a turn of its own.
    const first = await line(h.store, h.owner, room.id, 'start')
    let asked = false
    h.setDuringTurn(async () => { setTimeout(() => { void h.turns.sendNow(h.owner, room.id, waiting.id).then(() => { asked = true }) }, 0) })
    await h.turns.run(h.owner, room.id, profile.id, first.id)
    await vi.waitFor(() => { expect(asked).toBe(true) })
    await vi.waitFor(async () => { expect((await listRoomMessages(h.store, h.owner, room.id)).some(one => one.queued === true)).toBe(false) })
    expect(h.sent.join('\n')).toContain('and this')
  })

  it('lets a bot that keeps working run past the quiet limit, and stores its answer', async () => {
    // A long computer task: frames keep coming for longer than the quiet limit, then the turn settles.
    const h = await harness({ timeoutMs: 80, maxTurnMs: 5_000 })
    const { profile } = await h.bot('Ada', 'ada')
    const room = await createRoom(h.store, h.owner, { kind: 'dm', member_bot_ids: [profile.id] })
    const trigger = await line(h.store, h.owner, room.id, 'do the long thing')
    h.setReply('Done after a while')
    h.setDuringTurn(async () => {
      for (let i = 0; i < 5; i++) {
        await new Promise(resolve => setTimeout(resolve, 50))
        h.emit({ type: 'agent.session.in_progress', session: { required_actions: [] } })
      }
    })

    await h.turns.run(h.owner, room.id, profile.id, trigger.id)

    const messages = await listRoomMessages(h.store, h.owner, room.id)
    expect(messages.find(message => message.role === 'assistant')).toMatchObject({ text: 'Done after a while' })
    expect(messages.some(message => message.role === 'activity' && message.text.includes('timed out'))).toBe(false)
  })

  it('a bot turn ends at its first idle while work is open: the line is stored, the chat is free, the result is a second line', async () => {
    const open = new OpenDelegations()
    // A result that wakes the bot sets its agent running at once, before the run is closed.
    let working = false
    const h = await harness({ openDelegations: open, settling: () => working, timeoutMs: 60, maxTurnMs: 5_000 })
    const { profile } = await h.bot('Ada', 'ada')
    const room = await createRoom(h.store, h.owner, { kind: 'dm', member_bot_ids: [profile.id] })
    const trigger = await line(h.store, h.owner, room.id, 'fix the build')
    h.setReply('On it')
    h.setDuringTurn(() => { open.opened('sess_1', 'run_1') })

    await h.turns.run(h.owner, room.id, profile.id, trigger.id)

    expect((await listRoomMessages(h.store, h.owner, room.id)).filter(message => message.role === 'assistant').map(message => message.text)).toEqual(['On it'])
    expect((await getRoom(h.store, h.owner, room.id))?.busy).toBe(false)
    // The result wakes the bot after the quiet limit: no timer ends the wait.
    await new Promise(resolve => setTimeout(resolve, 150))
    working = true
    open.closed('sess_1', 'run_1')
    h.emit({ type: 'agent.session.turn.created', turn: { id: 'turn_late' } } as RoomTurnEvent)
    h.emit({ type: 'agent.session.item.done', item: { id: 'item_reply_2', type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Fixed' }] } })
    h.emit({ type: 'agent.session.turn.completed', turn: { id: 'turn_late' } } as RoomTurnEvent)
    working = false
    h.emit({ type: 'agent.session.idle' })

    await vi.waitFor(async () => {
      const messages = await listRoomMessages(h.store, h.owner, room.id)
      expect(messages.filter(message => message.role === 'assistant').map(message => message.text)).toEqual(['On it', 'Fixed'])
    })
    expect((await listRoomMessages(h.store, h.owner, room.id)).some(message => message.role === 'activity' && message.text.includes('timed out'))).toBe(false)
  })

  it('still ends a turn that goes quiet', async () => {
    const h = await harness({ timeoutMs: 60, maxTurnMs: 5_000 })
    const { profile } = await h.bot('Ada', 'ada')
    const room = await createRoom(h.store, h.owner, { kind: 'dm', member_bot_ids: [profile.id] })
    const trigger = await line(h.store, h.owner, room.id, 'hang')
    h.setDuringTurn(() => new Promise(resolve => setTimeout(resolve, 400)))

    await h.turns.run(h.owner, room.id, profile.id, trigger.id)

    const messages = await listRoomMessages(h.store, h.owner, room.id)
    expect(messages.some(message => message.role === 'activity' && message.text.includes('timed out'))).toBe(true)
    expect((await getRoom(h.store, h.owner, room.id))?.busy).toBe(false)
  })

  it('ignores the setup idle frame before the first turn is triggered', async () => {
    const h = await harness()
    const { profile } = await h.bot('Ada', 'ada')
    const room = await createRoom(h.store, h.owner, { kind: 'dm', member_bot_ids: [profile.id] })
    const first = await line(h.store, h.owner, room.id, 'first message')
    // A new session's setup emits idle before ensureLive resolves; that frame
    // must not settle the turn before the user's line is even sent.
    h.setDuringEnsure(() => h.emit({ type: 'agent.session.idle' }))

    await h.turns.run(h.owner, room.id, profile.id, first.id)

    expect(h.sent).toEqual(['first message'])
    const messages = await listRoomMessages(h.store, h.owner, room.id)
    expect(messages.find(message => message.role === 'assistant')?.text).toBe('A reply from the bot')
  })

  it('keeps a mini app the bot showed as an app line before its reply', async () => {
    const h = await harness()
    const { profile } = await h.bot('Ada', 'ada')
    const room = await createRoom(h.store, h.owner, { kind: 'dm', member_bot_ids: [profile.id] })
    const trigger = await line(h.store, h.owner, room.id, 'make a tip calculator')
    h.setDuringTurn(() => {
      h.emit({ type: 'agent.session.turn.item.added', item: { id: 'item_call_1', type: 'function_call', call_id: 'c1', name: 'show_app', arguments: JSON.stringify({ title: 'Tip', html: '<p>tip</p>' }) } })
      h.emit({ type: 'agent.session.turn.item.done', item: { id: 'item_out_1', type: 'function_call_output', call_id: 'c1', output: JSON.stringify({ app_id: 'app_aaaaaaaaaaaa', title: 'Tip' }) } })
    })

    await h.turns.run(h.owner, room.id, profile.id, trigger.id)

    const messages = await listRoomMessages(h.store, h.owner, room.id)
    const app = messages.find(message => message.role === 'app')
    expect(JSON.parse(app?.text ?? '{}')).toEqual({ app_id: 'app_aaaaaaaaaaaa', title: 'Tip', kind: 'app', html: '<p>tip</p>' })
    expect(app).toMatchObject({ item_id: 'item_call_1', reply_to: trigger.id })
  })

  it('keeps every answer of a turn, but not the words before a tool call', async () => {
    const h = await harness()
    const { profile } = await h.bot('Ada', 'ada')
    const room = await createRoom(h.store, h.owner, { kind: 'dm', member_bot_ids: [profile.id] })
    const trigger = await line(h.store, h.owner, room.id, 'two jobs')
    const say = (id: string, text: string) => h.emit({ type: 'agent.session.turn.item.done', item: { id, type: 'message', role: 'assistant', content: [{ type: 'output_text', text }] } })
    h.setDuringTurn(() => {
      say('item_1', 'Let me see')
      h.emit({ type: 'agent.session.turn.item.added', item: { id: 'item_2', type: 'function_call', call_id: 'c1', name: 'delegate', arguments: '{}' } })
      say('item_3', 'Two helpers are on it')
      say('item_4', 'The primes are 2, 3 and 5')
    })

    await h.turns.run(h.owner, room.id, profile.id, trigger.id)

    const said = (await listRoomMessages(h.store, h.owner, room.id)).filter(message => message.role === 'assistant')
    expect(said.map(message => message.text)).toEqual(['A reply from the bot', 'Two helpers are on it', 'The primes are 2, 3 and 5'])
    expect(said.slice(1).map(message => message.item_id)).toEqual(['item_3', 'item_4'])
  })

  it('keeps delivered files and published sites as their own lines', async () => {
    const h = await harness({ workspaceOf: async () => '/work/sess_1' })
    const { profile } = await h.bot('Ada', 'ada')
    const room = await createRoom(h.store, h.owner, { kind: 'dm', member_bot_ids: [profile.id] })
    const trigger = await line(h.store, h.owner, room.id, 'make a report and publish it')
    const site = { id: 'site_1', name: 'Menu', url: 'https://menu.example.app', destination: 'netlify', files: 2, size_bytes: 10 }
    h.setDuringTurn(() => {
      const done = (item: Record<string, unknown>) => h.emit({ type: item.type === 'function_call' ? 'agent.session.turn.item.added' : 'agent.session.turn.item.done', item } as never)
      done({ id: 'i1', type: 'function_call', call_id: 'c1', name: 'present', arguments: JSON.stringify({ files: [{ path: 'report.md', description: 'The report' }] }) })
      done({ id: 'i2', type: 'function_call_output', call_id: 'c1', output: 'Presented /work/sess_1/report.md' })
      done({ id: 'i3', type: 'function_call', call_id: 'c2', name: 'present', arguments: JSON.stringify({ files: [{ path: 'gone.md' }] }) })
      done({ id: 'i4', type: 'function_call_output', call_id: 'c2', output: 'Error: Cannot present gone.md: file not found.' })
      done({ id: 'i5', type: 'function_call', call_id: 'c3', name: 'publish_site', arguments: '{}' })
      done({ id: 'i6', type: 'function_call_output', call_id: 'c3', output: JSON.stringify(site) })
    })

    await h.turns.run(h.owner, room.id, profile.id, trigger.id)

    const messages = await listRoomMessages(h.store, h.owner, room.id)
    const files = messages.filter(message => message.role === 'files')
    expect(files.map(message => JSON.parse(message.text))).toEqual([{ files: [{ path: 'report.md', description: 'The report' }] }])
    expect(JSON.parse(messages.find(message => message.role === 'site')?.text ?? '{}')).toEqual(site)
  })

  it('settles the turn once an approval is answered instead of waiting forever', async () => {
    const h = await harness()
    const { profile } = await h.bot('Ada', 'ada')
    const room = await createRoom(h.store, h.owner, { kind: 'dm', member_bot_ids: [profile.id] })
    const trigger = await line(h.store, h.owner, room.id, 'send that email')
    h.setReply('Sent it')
    h.setApproval(true)
    // Answering a card tells subscribers the session is in progress again with no actions left.
    h.setDuringTurn(() => {
      h.emit({ type: 'agent.session.in_progress', session: { required_actions: [] } })
    })

    await h.turns.run(h.owner, room.id, profile.id, trigger.id)

    const messages = await listRoomMessages(h.store, h.owner, room.id)
    expect(messages.filter(message => message.role === 'approval')).toHaveLength(1)
    expect(messages.find(message => message.role === 'assistant')).toMatchObject({ text: 'Sent it', reply_to: trigger.id })
    expect((await getRoom(h.store, h.owner, room.id))?.busy).toBe(false)
    expect((await getBot(h.store, h.owner, profile.id))?.presence).toBe('available')
  })

  it('coalesces concurrent replay requests instead of dispatching a queued line twice', async () => {
    const h = await harness()
    const { profile } = await h.bot('Ada', 'ada')
    const room = await createRoom(h.store, h.owner, { kind: 'dm', member_bot_ids: [profile.id] })
    const first = await line(h.store, h.owner, room.id, 'first queued')
    const second = await line(h.store, h.owner, room.id, 'second queued')
    await queueRoomLine(h.store, h.owner, room.id, first.id)
    await queueRoomLine(h.store, h.owner, room.id, second.id)

    // A finished turn and a new follow-up can both ask for a replay at once.
    await Promise.all([
      h.turns.replay(h.owner, room.id),
      h.turns.replay(h.owner, room.id),
    ])

    expect(h.sent).toEqual(['first queued', 'second queued'])
    expect((await h.store.roomQueue.list(h.owner, { limit: 20 })).data).toEqual([])
  })

  it('a queued line that starts with a coding tool goes to the tool, not to the bot\'s model', async () => {
    const direct = vi.fn(async (_owner: unknown, _room: unknown, message: { text: string }) => message.text.startsWith('@codex') ? { done: Promise.resolve() } : undefined)
    const h = await harness({ direct })
    const { profile } = await h.bot('Ada', 'ada')
    const room = await createRoom(h.store, h.owner, { kind: 'dm', member_bot_ids: [profile.id] })
    const tool = await line(h.store, h.owner, room.id, '@codex fix the login test')
    const plain = await line(h.store, h.owner, room.id, 'and what is next?')
    await queueRoomLine(h.store, h.owner, room.id, tool.id)
    await queueRoomLine(h.store, h.owner, room.id, plain.id)
    await h.turns.replay(h.owner, room.id)
    expect(direct).toHaveBeenCalledTimes(2)
    expect(h.sent).toEqual(['and what is next?'])
    expect((await h.store.roomQueue.list(h.owner, { limit: 50 })).data.filter(entry => entry.room_id === room.id)).toEqual([])
  })

  it('keeps a queued line when its dispatch fails', async () => {
    const h = await harness()
    const { profile } = await h.bot('Ada', 'ada')
    const room = await createRoom(h.store, h.owner, { kind: 'dm', member_bot_ids: [profile.id] })
    const message = await line(h.store, h.owner, room.id, 'queued line')
    await queueRoomLine(h.store, h.owner, room.id, message.id)
    const run = vi.spyOn(h.turns, 'run').mockRejectedValueOnce(new Error('dispatch failed'))

    await h.turns.replay(h.owner, room.id)

    const pending = (await h.store.roomQueue.list(h.owner, { limit: 50 })).data.filter(entry => entry.room_id === room.id)
    expect(pending.map(entry => entry.message_id)).toEqual([message.id])
    run.mockRestore()
    await h.turns.replay(h.owner, room.id)
    expect(h.sent).toEqual(['queued line'])
    expect((await h.store.roomQueue.list(h.owner, { limit: 50 })).data.filter(entry => entry.room_id === room.id)).toEqual([])
  })



  it('does not start a turn that was stopped while the session was still starting', async () => {
    const h = await harness()
    const { profile } = await h.bot('Ada', 'ada')
    const room = await createRoom(h.store, h.owner, { kind: 'dm', member_bot_ids: [profile.id] })
    const first = await line(h.store, h.owner, room.id, 'first message')
    h.setDuringEnsure(() => h.turns.cancel(h.owner, room.id))

    await h.turns.run(h.owner, room.id, profile.id, first.id)

    expect(h.sent).toEqual([])
    expect(h.cancelTurn).toHaveBeenCalledWith('sess_1')
    expect((await listRoomMessages(h.store, h.owner, room.id)).some(message => message.role === 'assistant')).toBe(false)
  })

  it('does not store a reply after the turn was stopped mid-flight', async () => {
    const h = await harness()
    const { profile } = await h.bot('Ada', 'ada')
    const room = await createRoom(h.store, h.owner, { kind: 'dm', member_bot_ids: [profile.id] })
    const first = await line(h.store, h.owner, room.id, 'first message')
    h.setDuringTurn(() => h.turns.cancel(h.owner, room.id))

    await h.turns.run(h.owner, room.id, profile.id, first.id)

    expect(h.sent).toEqual(['first message'])
    expect((await listRoomMessages(h.store, h.owner, room.id)).some(message => message.role === 'assistant')).toBe(false)
  })


  it('keeps room-chat and room-schedule sessions separate', async () => {
    const h = await harness()
    const { profile } = await h.bot('Ada', 'ada')
    const room = await createRoom(h.store, h.owner, { kind: 'dm', member_bot_ids: [profile.id] })
    const scheduleSession = await h.addRoomSession(room.id, profile.id, { schedule: 'true' })
    const first = await line(h.store, h.owner, room.id, 'first message')

    await h.turns.run(h.owner, room.id, profile.id, first.id)

    expect(h.prompts).toHaveLength(1)
    expect(h.prompts[0]?.metadata.kind).toBe('room_chat')
    expect(h.prompts[0]?.metadata.schedule).toBeUndefined()
    expect(h.refresh).not.toHaveBeenCalled()

    await h.turns.cancel(h.owner, room.id)
    expect(h.cancelTurn).toHaveBeenCalledWith('sess_1')
    expect(h.cancelTurn).not.toHaveBeenCalledWith(scheduleSession)
  })

  it('bounds a coalesced prompt and leaves the rest of the backlog for later turns', async () => {
    const h = await harness()
    const { profile } = await h.bot('Ada', 'ada')
    const room = await createRoom(h.store, h.owner, { kind: 'dm', member_bot_ids: [profile.id] })

    const texts = Array.from({ length: 30 }, (_, i) => `line ${String(i).padStart(3, '0')}`)
    for (const text of texts) {
      const message = await line(h.store, h.owner, room.id, text)
      await queueRoomLine(h.store, h.owner, room.id, message.id)
    }
    const trigger = await line(h.store, h.owner, room.id, 'wake up')

    await h.turns.run(h.owner, room.id, profile.id, trigger.id)

    // One turn coalesces a bounded prefix, not the whole backlog.
    const firstLines = h.sent[0]?.split('\n') ?? []
    expect(firstLines.length).toBeLessThan(texts.length)
    expect(firstLines).toContain('line 000')
    expect(firstLines).not.toContain('line 029')
    expect(firstLines).toContain('wake up')

    // Nothing is lost: the remaining lines are answered by later turns.
    await vi.waitFor(() => {
      expect(h.sent.flatMap(prompt => prompt.split('\n'))).toEqual(expect.arrayContaining(texts))
    })
  })

  it('replays a line that arrived while the room was busy', async () => {
    const h = await harness()
    const { profile } = await h.bot('Ada', 'ada')
    const room = await createRoom(h.store, h.owner, { kind: 'dm', member_bot_ids: [profile.id] })
    const trigger = await line(h.store, h.owner, room.id, 'first turn')
    h.setDuringTurn(async () => {
      const queued = await line(h.store, h.owner, room.id, 'arrived while busy')
      await queueRoomLine(h.store, h.owner, room.id, queued.id)
    })

    await h.turns.run(h.owner, room.id, profile.id, trigger.id)

    await vi.waitFor(() => expect(h.sent).toContain('arrived while busy'))
    expect(await h.store.roomQueue.list(h.owner, { limit: 20 })).toMatchObject({ data: [] })
  })



  it('keeps working after the source agent is deleted', async () => {
    const h = await harness()
    const { source, profile } = await h.bot('Ada', 'ada')
    const room = await createRoom(h.store, h.owner, { kind: 'dm', member_bot_ids: [profile.id] })
    await h.store.agents.delete(h.owner, source.id)
    const trigger = await line(h.store, h.owner, room.id, 'still there?')

    await h.turns.run(h.owner, room.id, profile.id, trigger.id)

    expect(h.prompts[0]?.agent_id).toBe(profile.id)
    expect(await getBot(h.store, h.owner, profile.id)).toBeDefined()
  })

  it('moves an existing chat to the bot\'s new model before its next turn', async () => {
    const retarget = vi.fn(async () => {})
    const h = await harness({ retargetSession: retarget })
    const { profile } = await h.bot('Ada', 'ada')
    const room = await createRoom(h.store, h.owner, { kind: 'dm', member_bot_ids: [profile.id] })
    await h.turns.run(h.owner, room.id, profile.id, (await line(h.store, h.owner, room.id, 'first')).id)
    await h.turns.run(h.owner, room.id, profile.id, (await line(h.store, h.owner, room.id, 'same model')).id)
    expect(retarget).not.toHaveBeenCalled()

    await h.store.agents.update(h.owner, profile.id, { ...(await h.store.agents.get(h.owner, profile.id))!, model: 'other/model' })
    await h.turns.run(h.owner, room.id, profile.id, (await line(h.store, h.owner, room.id, 'second')).id)

    expect(retarget).toHaveBeenCalledWith(h.owner, 'sess_1', 'other/model')
  })

  it('gives the chat the bot\'s brain before the turn, and says why when that brain has no place', async () => {
    const settle = vi.fn(async () => true)
    const h = await harness({ settleBrain: settle })
    const { profile } = await h.bot('Ada', 'ada')
    const room = await createRoom(h.store, h.owner, { kind: 'dm', member_bot_ids: [profile.id] })
    h.setDuringTurn(() => { h.emit({ type: 'agent.session.item.done', item: { id: 'item_helper', type: 'message', role: 'assistant', parent_call_id: 'call_1', content: [{ type: 'output_text', text: 'to my boss only' }] } }) })
    await h.turns.run(h.owner, room.id, profile.id, (await line(h.store, h.owner, room.id, 'first')).id)
    expect(settle).toHaveBeenCalledWith(h.owner, 'sess_1')
    expect((await listRoomMessages(h.store, h.owner, room.id)).map(message => message.text)).not.toContain('to my boss only')

    settle.mockRejectedValueOnce(new Error('Claude Code has no place to work here.'))
    await h.turns.run(h.owner, room.id, profile.id, (await line(h.store, h.owner, room.id, 'second')).id)
    expect(h.sent).toHaveLength(1)
    expect((await listRoomMessages(h.store, h.owner, room.id)).at(-1)).toMatchObject({ role: 'activity', text: 'Ada could not finish this turn: Claude Code has no place to work here.' })
  })

  it('reads a social-prompt edit on the next turn without rewriting an earlier reply', async () => {
    const h = await harness()
    const { profile } = await h.bot('Ada', 'ada', 'old social text')
    const room = await createRoom(h.store, h.owner, { kind: 'dm', member_bot_ids: [profile.id] })
    const first = await line(h.store, h.owner, room.id, 'first')
    h.setReply('old stored reply')
    await h.noteSocial(profile.id)
    await h.turns.run(h.owner, room.id, profile.id, first.id)
    const before = (await h.store.sessions.get('sess_1', h.owner))?.body?.metadata.bot_social_revision

    await updateBotProfile(h.store, h.owner, profile.id, { social_prompt: 'new social text' })
    const second = await line(h.store, h.owner, room.id, 'second')
    h.setReply('new stored reply')
    await h.noteSocial(profile.id)
    await h.turns.run(h.owner, room.id, profile.id, second.id)

    expect(h.socialAtCreate).toEqual(['old social text', 'new social text'])
    expect(h.refresh).toHaveBeenCalledTimes(1)
    expect(h.prompts).toHaveLength(1)
    const after = (await h.store.sessions.get('sess_1', h.owner))?.body?.metadata.bot_social_revision
    expect(after).not.toBe(before)
    const messages = await listRoomMessages(h.store, h.owner, room.id)
    expect(messages.find(message => message.text === 'old stored reply')).toMatchObject({ role: 'assistant' })
    expect(messages.find(message => message.text === 'new stored reply')).toMatchObject({ role: 'assistant' })
  })

  it('creates sessions in the bot’s sandbox, a new one after it changes, and reports one that cannot start', async () => {
    const h = await harness()
    const { profile } = await h.bot('Ada', 'ada')
    const room = await createRoom(h.store, h.owner, { kind: 'dm', member_bot_ids: [profile.id] })
    await h.store.environments.create(h.owner, { id: 'env_a', object: 'environment', status: 'ready', provider: 'sandbox', provider_metadata: {}, created_at: 1 } as never)
    await expect(updateBotProfile(h.store, h.owner, profile.id, { environment_id: 'env_missing' })).rejects.toThrow('sandbox environments')

    await h.turns.run(h.owner, room.id, profile.id, (await line(h.store, h.owner, room.id, 'on the server')).id)
    await updateBotProfile(h.store, h.owner, profile.id, { environment_id: 'env_a' })
    h.setReply('from the sandbox')
    await h.turns.run(h.owner, room.id, profile.id, (await line(h.store, h.owner, room.id, 'in the sandbox')).id)
    expect(h.prompts).toHaveLength(2)
    expect((h.prompts[1] as { environment?: unknown }).environment).toEqual({ type: 'sandbox', environment_id: 'env_a' })

    h.setDuringEnsure(() => { throw new Error('Sandbox "env_a" was removed') })
    await h.turns.run(h.owner, room.id, profile.id, (await line(h.store, h.owner, room.id, 'again')).id)
    expect((await getRoom(h.store, h.owner, room.id))?.busy).toBe(false)
  })

  it('says why a started turn failed instead of leaving the chat silent', async () => {
    const h = await harness()
    const { profile } = await h.bot('Ada', 'ada')
    const room = await createRoom(h.store, h.owner, { kind: 'dm', member_bot_ids: [profile.id] })
    const trigger = await line(h.store, h.owner, room.id, 'please answer')
    h.setDuringTurn(() => { throw new Error('model crashed') })

    await h.turns.run(h.owner, room.id, profile.id, trigger.id)

    expect((await listRoomMessages(h.store, h.owner, room.id)).at(-1)).toMatchObject({
      role: 'activity',
      text: 'Ada could not finish this turn: model crashed',
      reply_to: trigger.id,
    })
    expect((await getRoom(h.store, h.owner, room.id))?.busy).toBe(false)
  })

  it('says why when the model call failed, which ends the turn without an answer', async () => {
    const h = await harness()
    const { profile } = await h.bot('Ada', 'ada')
    const room = await createRoom(h.store, h.owner, { kind: 'dm', member_bot_ids: [profile.id] })
    h.setDuringTurn(() => { h.emit({ type: 'agent.session.turn.failed', turn: { id: 'turn_1', error: { message: 'The service is not reachable' } } }) })
    await h.turns.run(h.owner, room.id, profile.id, (await line(h.store, h.owner, room.id, 'hello')).id)
    expect((await listRoomMessages(h.store, h.owner, room.id)).at(-1)).toMatchObject({ role: 'activity', text: 'Ada could not finish this turn: The service is not reachable' })
  })

  it('leaves the room idle and says why when a session cannot be created', async () => {
    const h = await harness()
    const { profile } = await h.bot('Ada', 'ada')
    const room = await createRoom(h.store, h.owner, { kind: 'dm', member_bot_ids: [profile.id] })
    h.store.sessions.insert = () => Promise.reject(new Error('Sandbox was removed'))
    await h.turns.run(h.owner, room.id, profile.id, (await line(h.store, h.owner, room.id, 'hello')).id)
    expect((await getRoom(h.store, h.owner, room.id))?.busy).toBe(false)
    expect((await listRoomMessages(h.store, h.owner, room.id)).at(-1)).toMatchObject({ role: 'activity', text: 'Could not start Ada: Sandbox was removed' })
  })
})
