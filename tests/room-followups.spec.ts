/**
 * A bot's chat stays free while work it handed over runs: the turn ends at its first idle, the room follows the
 * session, and the turn the result starts is stored as a new line. The frames below are the ones the session emits:
 * a turn is `turn.created`, its items (a user message only when the user sent one), `turn.completed`, then `idle`.
 */

import { describe, expect, it, vi } from 'vitest'
import { createSavedAgent } from '../src/agent-service.ts'
import { ownerId } from '../src/auth/authenticator.ts'
import { evolveAgentToBot, getBot, resetStalePresence, updateBotProfile } from '../src/bot-records.ts'
import { OpenDelegations } from '../src/delegation/open.ts'
import { appendRoomMessage, createRoom, getRoom, listRoomMessages } from '../src/room-routing.ts'
import { RoomTurns, type RoomTurnEvent } from '../src/room-turns.ts'
import type { OAIAgentSession } from '../src/types.ts'
import { MemoryStore } from './support/memory-store.ts'

type Frame = Record<string, unknown> & { type: string }

async function world(over: Partial<ConstructorParameters<typeof RoomTurns>[0]> = {}) {
  const store = new MemoryStore()
  const owner = ownerId('alice')
  await store.ensureOwner(owner)
  const listeners = new Set<(event: RoomTurnEvent) => void>()
  const fire = (event: Frame): void => { for (const fn of [...listeners]) fn(event as RoomTurnEvent) }
  const open = new OpenDelegations()
  const sent: string[] = []
  let working = false
  let items = 0
  /** What the session does when the room sends a prompt. */
  let onPrompt: (text: string) => Promise<void> = async () => undefined
  const cancelTurn = vi.fn()
  const stopCodingRun = vi.fn(async () => undefined)
  const made: Array<Record<string, unknown>> = []

  const session = {
    begin: (id: string) => { working = true; fire({ type: 'agent.session.in_progress' }); fire({ type: 'agent.session.turn.created', turn: { id } }) },
    user: (id: string, text: string) => fire({ type: 'agent.session.turn.item.done', turn_id: id, item: { type: 'message', role: 'user', content: [{ type: 'input_text', text }] } }),
    say: (id: string, text: string) => fire({ type: 'agent.session.turn.item.done', turn_id: id, item: { id: `item_${String(++items)}`, type: 'message', role: 'assistant', content: [{ type: 'output_text', text }] } }),
    end: (id: string, how: 'completed' | 'cancelled' = 'completed') => { fire({ type: `agent.session.turn.${how}`, turn: { id } }); working = false; fire({ type: 'agent.session.idle' }) },
    /** A whole turn the user started. */
    userTurn: (id: string, text: string, reply: string) => { session.begin(id); session.user(id, text); if (reply !== '') session.say(id, reply); session.end(id) },
    /** The run ends: the agent is woken at once, then the run is closed. */
    wake: (runId: string) => { working = true; open.closed('sess_1', runId) },
  }

  const turns = new RoomTurns({
    store,
    createSession: async (_owner, params) => {
      made.push({ ...params })
      await store.sessions.insert({
        id: 'sess_1', ownerId: owner, agentId: typeof params.agent_id === 'string' ? params.agent_id : null, environmentId: null, projectId: null, dshSessionId: 'sess_1',
        status: 'idle', lastError: null, model: 'deepseek-chat', reasoningEffort: null,
        body: { agent: { model: 'deepseek-chat' } as never, environment: { type: 'local' } as never, metadata: params.metadata ?? {}, vault_ids: [] },
        createdAt: new Date(), updatedAt: new Date(),
      })
      return { id: 'sess_1' } as OAIAgentSession
    },
    ensureLive: async () => undefined,
    triggerTurn: async (_sessionId, text) => { sent.push(text); await onPrompt(text) },
    cancelTurn,
    stopCodingRun,
    subscribe: (_sessionId, fn) => { listeners.add(fn); return () => { listeners.delete(fn) } },
    openDelegations: open,
    settling: () => working,
    workspaceOf: async () => '/work/sess_1',
    timeoutMs: 2_000,
    maxTurnMs: 10_000,
    logger: { warn: vi.fn() },
    ...over,
  })

  const source = await createSavedAgent(store, owner, { model: 'deepseek-chat', name: 'Wren source', description: 'helper' })
  const bot = await evolveAgentToBot(store, owner, { source_agent_id: source.id, name: 'Wren', handle: 'wren' })
  const room = await createRoom(store, owner, { kind: 'dm', member_bot_ids: [bot.id] })
  const say = async (text: string) => {
    const message = await appendRoomMessage(store, owner, room.id, { author: { kind: 'you' }, text })
    if (message === undefined) throw new Error('room gone')
    return message
  }
  const lines = async (...roles: string[]) => (await listRoomMessages(store, owner, room.id)).filter(message => roles.includes(message.role))
  const answers = async () => (await lines('assistant')).map(message => message.text)
  const presence = async () => (await getBot(store, owner, bot.id))?.presence
  return {
    store, owner, turns, open, session, room, bot, sent, cancelTurn, stopCodingRun, made, say, lines, answers, presence, fire,
    onPrompt: (fn: (text: string) => Promise<void>) => { onPrompt = fn },
  }
}

/** The first message: the bot starts a run and says who is on it. */
async function startWork(w: Awaited<ReturnType<typeof world>>, reply = 'On it', runs = ['run_1']) {
  const first = await w.say('Have Claude Code add a login page')
  w.onPrompt(async (text) => {
    w.session.begin('turn_1'); w.session.user('turn_1', text)
    for (const run of runs) w.open.opened('sess_1', run)
    if (reply !== '') w.session.say('turn_1', reply)
    w.session.end('turn_1')
  })
  await w.turns.run(w.owner, w.room.id, w.bot.id, first.id)
  return first
}

describe('bot chats follow delegated work', () => {
  it('ends the turn while work runs, answers a message meanwhile, then stores the result', async () => {
    const w = await world()
    await startWork(w)
    expect(await w.answers()).toEqual(['On it'])
    expect((await getRoom(w.store, w.owner, w.room.id))?.busy).toBe(false)
    expect(await w.presence()).toBe('working')

    const second = await w.say('what is next?')
    w.onPrompt(async (text) => { w.session.userTurn('turn_2', text, 'Two meetings') })
    await w.turns.run(w.owner, w.room.id, w.bot.id, second.id)

    w.session.wake('run_1')
    w.session.begin('turn_3'); w.session.say('turn_3', 'The page is ready'); w.session.end('turn_3')

    await vi.waitFor(async () => { expect(await w.answers()).toEqual(['On it', 'Two meetings', 'The page is ready']) })
    const late = (await w.lines('assistant')).at(-1)!
    // The late answer is a line of the bot's own, attached to the last message, stored like any other.
    expect(late).toMatchObject({ author: { kind: 'bot', bot_id: w.bot.id }, session_id: 'sess_1', reply_to: second.id })
    await vi.waitFor(async () => { expect(await w.presence()).toBe('available') })
    expect((await getRoom(w.store, w.owner, w.room.id))?.busy).toBe(false)
  })

  it('reaches the room even when the bot wrote nothing in the first turn', async () => {
    const w = await world()
    await startWork(w, '')
    expect(await w.answers()).toEqual([])
    w.session.wake('run_1')
    w.session.begin('turn_2'); w.session.say('turn_2', 'Done: the login page is at /login'); w.session.end('turn_2')
    await vi.waitFor(async () => { expect(await w.answers()).toEqual(['Done: the login page is at /login']) })
  })

  it('stores a follow-up once, with its files and approvals', async () => {
    const w = await world()
    await startWork(w)
    w.session.wake('run_1')
    w.session.begin('turn_2')
    const action = { type: 'approval', id: 'appr_1', prompt: 'Approve the deploy?' }
    // The same card arrives on every status frame until it is answered.
    w.fire({ type: 'agent.session.requires_action', session: { required_actions: [action] } })
    w.fire({ type: 'agent.session.requires_action', session: { required_actions: [action] } })
    await vi.waitFor(async () => { expect((await w.lines('approval')).length).toBe(1) })
    w.fire({ type: 'agent.session.in_progress', session: { required_actions: [] } })
    const item = (type: string, body: Record<string, unknown>) => w.fire({ type: type === 'function_call' ? 'agent.session.turn.item.added' : 'agent.session.turn.item.done', turn_id: 'turn_2', item: { type, ...body } })
    item('function_call', { id: 'i1', call_id: 'c1', name: 'present', arguments: JSON.stringify({ files: [{ path: 'report.md', description: 'The report' }] }) })
    item('function_call_output', { id: 'i2', call_id: 'c1', output: 'Presented /work/sess_1/report.md' })
    w.session.say('turn_2', 'The report is ready')
    w.session.end('turn_2')

    await vi.waitFor(async () => { expect(await w.answers()).toEqual(['On it', 'The report is ready']) })
    expect((await w.lines('approval')).map(message => ({ text: message.text, reply_to: message.reply_to, action: message.action?.id }))).toEqual([{ text: 'Approve the deploy?', reply_to: expect.any(String), action: 'appr_1' }])
    expect((await w.lines('files')).map(message => JSON.parse(message.text))).toEqual([{ files: [{ path: 'report.md', description: 'The report' }] }])
  })

  it('an approval asked between turns (by a bot or agent it asked) is stored once and the bot needs the owner until it is answered', async () => {
    const w = await world()
    await startWork(w)
    // The asked bot needs an approval: its frame reaches the chat's stream while the bot itself has no turn.
    const action = { type: 'approval', id: 'appr_9', prompt: 'Approve the deploy?' }
    w.fire({ type: 'agent.session.requires_action', session: { required_actions: [action] } })
    w.fire({ type: 'agent.session.requires_action', session: { required_actions: [action] } })
    await vi.waitFor(async () => { expect((await w.lines('approval')).length).toBe(1) })
    expect((await w.lines('approval'))[0]).toMatchObject({ text: 'Approve the deploy?', action: { id: 'appr_9' }, author: { kind: 'bot', bot_id: w.bot.id }, session_id: 'sess_1' })
    await vi.waitFor(async () => { expect(await w.presence()).toBe('needs_you') })
    // Answered: the status frame carries no action, and the bot is working again.
    w.fire({ type: 'agent.session.in_progress', session: { required_actions: [] } })
    await vi.waitFor(async () => { expect(await w.presence()).toBe('working') })
    // The same approval is not stored a second time by the turn that follows.
    w.session.wake('run_1')
    w.session.begin('turn_2')
    w.fire({ type: 'agent.session.requires_action', session: { required_actions: [action] } })
    w.fire({ type: 'agent.session.in_progress', session: { required_actions: [] } })
    w.session.say('turn_2', 'Deployed'); w.session.end('turn_2')
    await vi.waitFor(async () => { expect(await w.answers()).toEqual(['On it', 'Deployed']) })
    expect((await w.lines('approval')).length).toBe(1)
  })

  it('a turn the room did not send, stored while no one is following, leaves the bot available', async () => {
    const w = await world()
    const first = await w.say('hello')
    w.onPrompt(async (text) => {
      // A turn nobody here sent (the answer of a helper follow-up) ends first; the user's own turn comes after it.
      w.session.begin('turn_f'); w.session.say('turn_f', 'The helper says 42'); w.session.end('turn_f')
      w.session.userTurn('turn_1', text, 'Hi')
    })
    await w.turns.run(w.owner, w.room.id, w.bot.id, first.id)
    await vi.waitFor(async () => { expect(await w.answers()).toEqual(['Hi', 'The helper says 42']) })
    await vi.waitFor(async () => { expect(await w.presence()).toBe('available') })
    expect((await getRoom(w.store, w.owner, w.room.id))?.busy).toBe(false)
  })

  it('two results in one turn make one line', async () => {
    const w = await world()
    await startWork(w, 'On it', ['run_1', 'run_2'])
    w.session.wake('run_1')
    w.session.begin('turn_2')
    // The second result lands while the bot is already answering: DSH steers it into the same turn.
    w.session.wake('run_2')
    w.session.say('turn_2', 'Both pages are ready')
    w.session.end('turn_2')
    await vi.waitFor(async () => { expect(await w.presence()).toBe('available') })
    expect(await w.answers()).toEqual(['On it', 'Both pages are ready'])
  })

  it('a message sent as the result arrives is answered, and no turn is stored twice', async () => {
    const w = await world()
    await startWork(w)
    w.session.wake('run_1')
    w.session.begin('turn_2')
    w.session.say('turn_2', 'The page is ready')
    // The room is busy with the result; the message waits for its lock and is sent afterwards.
    const second = await w.say('and the tests?')
    w.onPrompt(async (text) => { w.session.userTurn('turn_3', text, 'Tests pass') })
    const answered = w.turns.run(w.owner, w.room.id, w.bot.id, second.id)
    await new Promise(resolve => setTimeout(resolve, 20))
    expect(w.sent).toEqual(['Have Claude Code add a login page'])
    w.session.end('turn_2')
    await answered
    await vi.waitFor(async () => { expect(await w.answers()).toEqual(['On it', 'The page is ready', 'Tests pass']) })
    expect(w.sent).toEqual(['Have Claude Code add a login page', 'and the tests?'])
  })

  it('a result that wakes the bot while a message is being answered is stored once, after it', async () => {
    const w = await world()
    await startWork(w)
    const second = await w.say('and the tests?')
    w.onPrompt(async (text) => {
      // The result's turn runs first, inside the user's turn of the room, then the user's own turn.
      w.session.wake('run_1')
      w.session.begin('turn_2'); w.session.say('turn_2', 'The page is ready'); w.session.end('turn_2')
      w.session.userTurn('turn_3', text, 'Tests pass')
    })
    await w.turns.run(w.owner, w.room.id, w.bot.id, second.id)
    await vi.waitFor(async () => { expect(await w.answers()).toEqual(['On it', 'Tests pass', 'The page is ready']) })
    await vi.waitFor(async () => { expect(await w.presence()).toBe('available') })
    expect(await w.answers()).toHaveLength(3)
  })

  it('Stop during a follow-up stores nothing and the next result still arrives', async () => {
    const w = await world()
    await startWork(w, 'On it', ['run_1', 'run_2'])
    w.session.wake('run_1')
    w.session.begin('turn_2')
    w.session.say('turn_2', 'Half of an answer')
    await w.turns.cancel(w.owner, w.room.id)
    expect(w.cancelTurn).toHaveBeenCalledWith('sess_1')
    w.session.end('turn_2', 'cancelled')
    await vi.waitFor(async () => { expect((await getRoom(w.store, w.owner, w.room.id))?.busy).toBe(false) })
    expect(await w.answers()).toEqual(['On it'])
    // The second run is still open: the bot is still followed, and its result is reported.
    expect(await w.presence()).toBe('working')
    w.session.wake('run_2')
    w.session.begin('turn_3'); w.session.say('turn_3', 'The second page is ready'); w.session.end('turn_3')
    await vi.waitFor(async () => { expect(await w.answers()).toEqual(['On it', 'The second page is ready']) })
  })

  it('a direct @ run opens a run but wakes nobody: no follow-up, and the bot is free again', async () => {
    const w = await world()
    const first = await w.say('hello')
    w.onPrompt(async (text) => {
      w.session.begin('turn_1'); w.session.user('turn_1', text)
      // The user's own direct run is recorded as open while it runs; its result is stored by the room's direct path.
      w.open.opened('sess_1', 'run_direct')
      w.session.say('turn_1', 'Hi')
      w.session.end('turn_1')
    })
    await w.turns.run(w.owner, w.room.id, w.bot.id, first.id)
    expect(await w.presence()).toBe('working')
    w.open.closed('sess_1', 'run_direct')
    await vi.waitFor(async () => { expect(await w.presence()).toBe('available') })
    expect(await w.answers()).toEqual(['Hi'])
  })

  it('deleting the chat stops the follow-up: a later result is not stored', async () => {
    const w = await world()
    await startWork(w)
    w.turns.forget(w.room.id)
    w.session.wake('run_1')
    w.session.begin('turn_2'); w.session.say('turn_2', 'The page is ready'); w.session.end('turn_2')
    await new Promise(resolve => setTimeout(resolve, 30))
    expect(await w.answers()).toEqual(['On it'])
  })

  it('deleting the bot stops following its chats and stops its open coding runs, and no one else\'s', async () => {
    const w = await world()
    await startWork(w)
    const base = { object: 'external_run' as const, session_id: 'sess_1', name: 'Claude Code', provider: 'claude-code' as const, prompt: 'p', created_at: 1 }
    await w.store.externalRuns.put(w.owner, { ...base, id: 'run_1', status: 'running' })
    await w.store.externalRuns.put(w.owner, { ...base, id: 'run_done', status: 'completed' })
    await w.turns.forgetBot(w.owner, 'bot_someone_else')
    expect(w.stopCodingRun).not.toHaveBeenCalled()
    await w.turns.forgetBot(w.owner, w.bot.id)
    expect(w.stopCodingRun).toHaveBeenCalledExactlyOnceWith(w.owner, 'sess_1', 'run_1')
    // Its result is not stored any more.
    w.session.wake('run_1')
    w.session.begin('turn_2'); w.session.say('turn_2', 'The page is ready'); w.session.end('turn_2')
    await new Promise(resolve => setTimeout(resolve, 30))
    expect(await w.answers()).toEqual(['On it'])
  })

  it('starts a bot\'s chat in its folder on a shared computer, and in the workspace root elsewhere', async () => {
    const w = await world({ botEnvironment: async () => 'env_shared', botDirectory: async (_owner, _bot, env) => env === 'env_shared' ? 'bots/wren' : undefined })
    const first = await w.say('hi')
    w.onPrompt(async (text) => { w.session.userTurn('turn_1', text, 'Hi') })
    await w.turns.run(w.owner, w.room.id, w.bot.id, first.id)
    expect(w.made[0]).toMatchObject({ environment: { type: 'sandbox', environment_id: 'env_shared', directory: 'bots/wren' } })
    const plain = await world({ botEnvironment: async () => 'env_own' })
    const m = await plain.say('hi')
    plain.onPrompt(async (text) => { plain.session.userTurn('turn_1', text, 'Hi') })
    await plain.turns.run(plain.owner, plain.room.id, plain.bot.id, m.id)
    expect((plain.made[0]!['environment'] as Record<string, unknown>)['directory']).toBeUndefined()
  })

  it('does not replace the live agent while work it handed over is open; the next message after the work ends does', async () => {
    const refreshSession = vi.fn(async () => undefined)
    const w = await world({ refreshSession })
    await startWork(w)
    // Anything that moves the roster: another bot is made while the run goes on.
    const source = await createSavedAgent(w.store, w.owner, { model: 'deepseek-chat', name: 'Finch source', description: 'helper' })
    await evolveAgentToBot(w.store, w.owner, { source_agent_id: source.id, name: 'Finch', handle: 'finch' })
    const second = await w.say("what's on my calendar?")
    w.onPrompt(async (text) => { w.session.userTurn('turn_2', text, 'Two meetings') })
    await w.turns.run(w.owner, w.room.id, w.bot.id, second.id)
    expect(refreshSession).not.toHaveBeenCalled()
    // The result still reaches the room, from the same agent.
    w.session.wake('run_1')
    w.session.begin('turn_3'); w.session.say('turn_3', 'The page is ready'); w.session.end('turn_3')
    await vi.waitFor(async () => { expect(await w.answers()).toEqual(['On it', 'Two meetings', 'The page is ready']) })
    await vi.waitFor(async () => { expect(await w.presence()).toBe('available') })
    const third = await w.say('and tomorrow?')
    w.onPrompt(async (text) => { w.session.userTurn('turn_4', text, 'Free') })
    await w.turns.run(w.owner, w.room.id, w.bot.id, third.id)
    expect(refreshSession).toHaveBeenCalledTimes(1)
  })

  it('does not replace the live agent while a coding run of the chat is still running, even when nothing is open', async () => {
    const refreshSession = vi.fn(async () => undefined)
    const w = await world({ refreshSession })
    const first = await w.say('hello')
    w.onPrompt(async (text) => { w.session.userTurn('turn_1', text, 'Hi') })
    await w.turns.run(w.owner, w.room.id, w.bot.id, first.id)
    await w.store.externalRuns.put(w.owner, { object: 'external_run', session_id: 'sess_1', name: 'Codex', provider: 'codex', prompt: 'p', created_at: 1, id: 'run_direct', status: 'running' })
    const source = await createSavedAgent(w.store, w.owner, { model: 'deepseek-chat', name: 'Finch source', description: 'helper' })
    await evolveAgentToBot(w.store, w.owner, { source_agent_id: source.id, name: 'Finch', handle: 'finch' })
    const second = await w.say('again')
    w.onPrompt(async (text) => { w.session.userTurn('turn_2', text, 'Yes') })
    await w.turns.run(w.owner, w.room.id, w.bot.id, second.id)
    expect(refreshSession).not.toHaveBeenCalled()
  })

  it('after a restart no bot stays working', async () => {
    const w = await world()
    await updateBotProfile(w.store, w.owner, w.bot.id, { presence: 'working' })
    expect(await resetStalePresence(w.store)).toBe(1)
    expect(await w.presence()).toBe('available')
  })
})
