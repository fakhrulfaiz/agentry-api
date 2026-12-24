/**
 * "Hand over all coding": an agent with the switch on loses the tools that write code and the helper and fork targets,
 * is told what to do instead (or what is missing), and a bot chat message that starts with a coding tool goes straight
 * to it. The tool list is built by the real `buildAgentSetup` on a recording context.
 */
import { describe, expect, it, vi } from 'vitest'
import type { Context } from '@deepseek-ai/cordis'
import { buildAgentSetup, type AgentSetupHost } from '../src/agent-setup.ts'
import { ownerId } from '../src/auth/authenticator.ts'
import { CODE_WRITING_TOOLS, handOverText, leadingCodingMention, validateHandOverField, withoutCoders } from '../src/coding/hand-over.ts'
import { PendingFunctionCalls } from '../src/pending-function-calls.ts'
import { RoomDirect, runLine } from '../src/room-direct.ts'
import { createRoom } from '../src/room-routing.ts'
import { createBlankBot } from '../src/bot-records.ts'
import type { ExternalRun } from '../src/coding/runs.ts'
import type { OAIAgent } from '../src/types.ts'
import { MemoryStore } from './support/memory-store.ts'

const owner = ownerId('alice')

/** The deny list the setup hands DSH's `tools.restrict`. */
async function denyListOf(subject: Partial<OAIAgent>): Promise<string[]> {
  const restricted: Array<{ deny?: string[] }> = []
  const tools = { register: () => () => {}, guard: () => () => {}, restrict: (mask: { deny?: string[] }) => { restricted.push(mask); return () => {} }, get: () => undefined, execute: () => Promise.resolve({ results: [] }), getAll: () => [] }
  const systemPrompt = { section: () => {}, remove: () => {}, getSectionOrder: () => 0 }
  const agentCtx = { tools, systemPrompt, on: () => () => {}, get: (key: string) => key === 'systemPrompt' ? systemPrompt : undefined, plugin: () => Promise.resolve() } as unknown as Context
  const store = new MemoryStore()
  await store.ensureOwner(owner)
  const host = {
    ctx: { logger: { warn: vi.fn(), info: vi.fn() } } as unknown as Context, store, sandboxes: { get: () => undefined }, composio: { serverLabel: 'composio', approvalVerbs: [], approvalSlugs: [] },
    schedule: () => ({ deliveryLimits: () => ({ newSessionIntervalSeconds: 60 }) }), builtinSkills: () => [], builtinAgentIds: () => [], mountAgentrySkills: () => {}, onAgentChange: () => Promise.resolve(), emitLearning: () => {},
    hostToolSchemas: () => Promise.resolve([]), schemasForAgent: () => [], checkModel: () => Promise.resolve(undefined), builtinLibraryItems: () => Promise.resolve([]), librarySourceAgents: () => Promise.resolve([]),
    libraryDraft: () => Promise.reject(new Error('unused')), environmentJson: () => Promise.reject(new Error('unused')), moveChat: () => Promise.resolve(false), installDeps: () => ({}), provisionEnvironment: () => Promise.reject(new Error('unused')),
    destroyEnvironment: () => Promise.resolve(), ownerComposioKey: () => Promise.resolve(undefined), mountSessionPreset: () => Promise.resolve(undefined), mountBrowser: () => Promise.resolve(), storedAppTools: () => Promise.resolve([]),
    isComposioWrite: () => false, hostToolCatalog: () => Promise.resolve(new Set()), watchConnection: () => {},
  } as unknown as AgentSetupHost
  const agent = { id: 'agent_1', object: 'agent', created_at: 0, updated_at: 0, model: 'm', metadata: {}, tools: [], apps: {}, ...subject } as OAIAgent
  await buildAgentSetup(host, { sessionId: 'sess_1', agent, owner, cwd: '/tmp/work', pending: new PendingFunctionCalls() })(agentCtx)
  return restricted.flatMap(mask => mask.deny ?? [])
}

describe('the switch hides what writes code', () => {
  it('hides the code-writing tools, and keeps read, glob and grep', async () => {
    const on = await denyListOf({ hand_over_coding: true })
    // sandbox_* and workspace tools belong to scopes that are not mounted here; they are hidden through the same list by the tool filter.
    for (const name of ['write', 'edit', 'bash', 'workflow']) expect(on).toContain(name)
    expect(CODE_WRITING_TOOLS).toEqual(expect.arrayContaining(['sandbox_exec', 'sandbox_push', 'load_workspace_dependencies']))
    for (const name of ['read', 'glob', 'grep']) expect(on).not.toContain(name)
    const off = await denyListOf({})
    for (const name of ['write', 'edit', 'bash', 'workflow']) expect(off).not.toContain(name)
    expect(await denyListOf({ hand_over_coding: false })).toEqual(off)
  })

  it('takes plain helpers and forks out of the targets, and keeps saved agents, bots and coding tools', () => {
    const targets = [{ kind: 'helper' }, { kind: 'fork' }, { kind: 'agent' }, { kind: 'bot' }, { kind: 'coding' }]
    expect(withoutCoders(targets).map(target => target.kind)).toEqual(['agent', 'bot', 'coding'])
  })

  it('accepts only a boolean', () => {
    expect(validateHandOverField(true)).toBeUndefined()
    expect(validateHandOverField(undefined)).toBeUndefined()
    expect(validateHandOverField('yes')).toMatch(/true or false/u)
  })
})

describe('what the model is told', () => {
  it('names the tool to give coding work to', () => {
    expect(handOverText({ sandbox: true, tools: ['Claude Code', 'Codex'], preferred: 'Codex' })).toBe('You do not write code. Give coding work to Codex with delegate, then check the result by reading the changed files.')
    expect(handOverText({ sandbox: true, tools: ['Claude Code'], preferred: 'Codex' })).toContain('Give coding work to Claude Code with delegate')
  })

  it('says what is missing without a sandbox or a signed-in tool, and not to write the code itself', () => {
    const noSandbox = handOverText({ sandbox: false, tools: ['Claude Code'] })
    expect(noSandbox).toContain('no sandbox')
    expect(noSandbox).toContain('Do not try to write the code yourself')
    const noTool = handOverText({ sandbox: true, tools: [] })
    expect(noTool).toContain('no coding tool is signed in')
    expect(noTool).toContain('Do not try to write the code yourself')
  })
})

describe('leadingCodingMention', () => {
  it('takes a leading @tool and the rest as the task', () => {
    expect(leadingCodingMention('@codex fix login', ['codex'], [])).toEqual({ tool: 'codex', task: 'fix login' })
    expect(leadingCodingMention('  @Claude-Code, add a test\nfor login', ['claude-code'], [])).toEqual({ tool: 'claude-code', task: 'add a test\nfor login' })
  })

  it('ignores a mention in the middle, a bare mention, an unknown or signed-out tool', () => {
    expect(leadingCodingMention('ask @codex about it', ['codex'], [])).toBeUndefined()
    expect(leadingCodingMention('@codex', ['codex'], [])).toBeUndefined()
    expect(leadingCodingMention('@codex   ', ['codex'], [])).toBeUndefined()
    expect(leadingCodingMention('@gemini fix it', ['codex'], [])).toBeUndefined()
    expect(leadingCodingMention('@codex fix login', [], [])).toBeUndefined()
  })

  it('leaves a handle that belongs to a bot to the bot', () => {
    expect(leadingCodingMention('@codex fix login', ['codex'], ['codex'])).toBeUndefined()
    expect(leadingCodingMention('@codex fix login', ['codex'], ['@Codex'])).toBeUndefined()
    expect(leadingCodingMention('@codex fix login', ['codex'], ['other'])).toBeDefined()
  })
})

const doneRun = (over: Partial<ExternalRun> = {}): ExternalRun => ({ id: 'run-1', object: 'external_run', session_id: 'sess_a', name: 'Codex', provider: 'codex', prompt: 'fix login', status: 'completed', created_at: 1, closed_at: 2, answer: 'Fixed the login test', changes: [{ path: 'src/login.ts', added: 3, removed: 1 }], ...over }) as ExternalRun

describe('a coding mention in a bot chat', () => {
  async function setup(signedIn: Array<'codex'>, brain?: { tool: string; model?: string | null }, notes?: string) {
    const store = new MemoryStore()
    await store.ensureOwner(owner)
    const bot = await createBlankBot(store, owner, { model: 'm', name: 'Ada' })
    const room = await createRoom(store, owner, { member_bot_ids: [bot.id] })
    const started: unknown[] = []
    const direct = new RoomDirect({
      store: () => store,
      signedIn: async () => signedIn,
      brainOf: async () => brain,
      notesOf: async () => notes,
      sessionOf: async () => 'sess_room',
      start: async (input) => { started.push(input); return doneRun({ status: 'running' }) },
      reread: async () => doneRun(),
      warn: vi.fn(),
    })
    const message = (text: string) => ({ id: 'msg_1', object: 'room.message' as const, room_id: room.id, author: { kind: 'you' as const }, role: 'user' as const, text, session_id: null, created_at: '' })
    return { store, room, bot, direct, started, message }
  }

  it('stores the answer as the bot line without a bot turn', async () => {
    const t = await setup(['codex'])
    const pending = await t.direct.handle(owner, t.room, t.message('@codex fix login'))
    expect(pending).toBeDefined()
    await pending!.done
    expect(t.started).toEqual([{ owner, sessionId: 'sess_room', to: 'codex', task: 'fix login', newSession: false }])
    const lines = await t.store.roomMessages.forRoom(owner, t.room.id, 20)
    expect(lines).toEqual([expect.objectContaining({ author: { kind: 'bot', bot_id: t.bot.id }, reply_to: 'msg_1', session_id: 'sess_room', text: 'Fixed the login test\n\nChanged files:\n- src/login.ts +3 -1' })])
  })

  it('a bot whose brain is a coding tool sends every plain message to it, but not a slash command', async () => {
    const t = await setup([], { tool: 'codex', model: 'gpt-5.6-luna' })
    const pending = await t.direct.handle(owner, t.room, t.message('fix login'))
    await pending!.done
    expect(t.started).toEqual([{ owner, sessionId: 'sess_room', to: 'codex', task: 'fix login', newSession: false, brain: true, model: 'gpt-5.6-luna' }])
    expect(await t.direct.handle(owner, t.room, t.message('/compact'))).toBeUndefined()
  })

  it('names the files of a message in the task of the brain, and gives them back when it cannot start', async () => {
    const t = await setup([], { tool: 'codex' })
    const attached = { blocks: [], note: 'Attached files: uploads/a.txt (text/plain, 1 B)', commit: vi.fn(async () => {}), rollback: vi.fn(async () => {}) }
    const files = [{ id: 'file_1', name: 'a.txt', media_type: 'text/plain', bytes: 1 }]
    const with_ = (start: () => Promise<ExternalRun>) => new RoomDirect({ store: () => t.store, signedIn: async () => [], brainOf: async () => ({ tool: 'codex' }), notesOf: async () => undefined, sessionOf: async () => 'sess_room', attach: async () => attached, start: async (input) => { t.started.push(input); return start() }, reread: async () => doneRun(), warn: vi.fn() })
    await (await with_(async () => doneRun()).handle(owner, t.room, { ...t.message(''), files }))!.done
    expect(t.started[0]).toMatchObject({ task: attached.note })
    expect(attached.commit).toHaveBeenCalledOnce()
    await (await with_(async () => { throw new Error('boom') }).handle(owner, t.room, { ...t.message('read it'), files }))!.done
    expect(t.started[1]).toMatchObject({ task: `read it\n\n${attached.note}` })
    expect(attached.rollback).toHaveBeenCalledOnce()
  })

  it('hands the bot its notes with the first task of its brain, not with later ones', async () => {
    const t = await setup([], { tool: 'codex' }, 'What you remember: the user likes small commits')
    await (await t.direct.handle(owner, t.room, t.message('fix login')))!.done
    expect(t.started[0]).toMatchObject({ task: 'What you remember: the user likes small commits\n\nfix login' })
  })

  it('leaves other messages, a bot with that handle and a signed-out tool to the bot', async () => {
    const t = await setup(['codex'])
    expect(await t.direct.handle(owner, t.room, t.message('ask @codex later'))).toBeUndefined()
    expect(await (await setup([])).direct.handle(owner, t.room, t.message('@codex fix login'))).toBeUndefined()
    const both = await setup(['codex'])
    await createBlankBot(both.store, owner, { model: 'm', name: 'codex' })
    expect(await both.direct.handle(owner, both.room, both.message('@codex fix login'))).toBeUndefined()
    expect(t.started).toEqual([])
  })

  it('stores why it could not start, and what a failed run says', async () => {
    expect(runLine(doneRun({ status: 'failed', error: 'plan limit reached' }))).toBe('Codex did not finish: plan limit reached')
    const t = await setup(['codex'])
    const failing = new RoomDirect({ store: () => t.store, signedIn: async () => ['codex'], brainOf: async () => undefined, notesOf: async () => undefined, sessionOf: async () => 'sess_room', start: async () => { throw new Error('boom') }, reread: async () => undefined, warn: vi.fn() })
    await (await failing.handle(owner, t.room, t.message('@codex fix login')))!.done
    const lines = await t.store.roomMessages.forRoom(owner, t.room.id, 20)
    expect(lines.map(line => line.text)).toEqual(['The coding tool could not be started.'])
  })
})
