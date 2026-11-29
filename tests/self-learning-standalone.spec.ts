/**
 * Task 2b gate: a plain DSH profile gets Hermes-shaped memory and loadable
 * learned skills without an `@agentry/api` service or an approval route.
 */

import { createHash } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { SessionEvent } from '@deepseek-ai/dsh-session'
import { logEvent } from './support/fake-session-query.ts'
import plugin from '../src/self-learning.ts'
import { createFileLearningBackend, HERMES_NOTE_LIMITS } from '../src/self-learning/backend.ts'
import { openLearningStore } from '../src/self-learning/store.ts'
import type { AgentLearningTarget } from '../src/self-learning/contract.ts'

type Listener = (session: unknown, event: SessionEvent) => void
type AgentListener = (payload: { agent: unknown; source: string }) => void
type ToolDefinition = {
  name: string
  description: string
  parameters: unknown
  output: unknown
  execute(args: unknown): Promise<unknown>
}
type PromptSection = { name: string; order: number; text: string | (() => string) }
interface AgentScope {
  tools: { register(definition: ToolDefinition): void; get(name: string): ToolDefinition | undefined }
  systemPrompt: { section(section: PromptSection): void; getSectionOrder(): number }
  get(name: string): unknown
  inject(names: readonly string[], install: (target: AgentScope) => void): () => void
}

const PROFILE_ID = 'standalone-profile'
const SKILL_NAME = 'release-checklist'
const SKILL_BODY = '# Release checklist\n\nRead the notes, list the steps, then verify each one.'
const ANSWER = JSON.stringify({
  kind: 'skill',
  skill: {
    name: SKILL_NAME,
    description: 'Prepare a release checklist from the project notes',
    body: SKILL_BODY,
  },
})
const TARGET: AgentLearningTarget = { agentId: PROFILE_ID, memory: true, autoApprove: true }

/** Only DSH's Cordis surface: no API host marker, sink, identity or agent lookup. */
function standaloneContext() {
  const services = new Map<string, unknown>()
  const listeners = new Map<string, Array<Listener | AgentListener>>()
  const ctx = {
    get: vi.fn((name: string, _strict?: boolean) => services.get(name)),
    provide: vi.fn((name: string, value: unknown) => {
      services.set(name, value)
      return () => { services.delete(name) }
    }),
    on: vi.fn((name: string, listener: Listener | AgentListener) => {
      const current = listeners.get(name) ?? []
      current.push(listener)
      listeners.set(name, current)
      return () => { listeners.set(name, current.filter(item => item !== listener)) }
    }),
    logger: { warn: vi.fn() },
  }
  return {
    ctx,
    services,
    emitSession(session: unknown, event: SessionEvent): void {
      for (const listener of [...(listeners.get('session/event') ?? [])]) (listener as Listener)(session, event)
    },
    emitAgent(agent: unknown): void {
      for (const listener of [...(listeners.get('agent/created') ?? [])]) (listener as AgentListener)({ agent, source: 'startup' })
    },
  }
}

/** The agent-scope injection surface DSH uses for per-agent tools and prompt sections. */
function agentScope() {
  const tools = new Map<string, ToolDefinition>()
  const sections: PromptSection[] = []
  const toolSurface = {
    register(definition: ToolDefinition) { tools.set(definition.name, definition) },
    get(name: string) { return tools.get(name) },
  }
  const promptSurface = {
    section(section: PromptSection) { sections.push(section) },
    getSectionOrder() { return 0 },
  }
  const scope: AgentScope = {
    tools: toolSurface,
    systemPrompt: promptSurface,
    get(name: string) {
      if (name === 'tools') return toolSurface
      if (name === 'systemPrompt') return promptSurface
      return undefined
    },
    inject(_names: readonly string[], install: (target: AgentScope) => void) {
      install(scope)
      return () => {}
    },
  }
  return { agent: { id: 'agent_native', ctx: scope }, tools, sections }
}

async function callTool(definition: ToolDefinition | undefined, args: Record<string, unknown>): Promise<Record<string, unknown>> {
  expect(definition).toBeDefined()
  return JSON.parse(String(await definition?.execute(args))) as Record<string, unknown>
}

function reviewLlm() {
  async function* stream(_options: Record<string, unknown>) {
    yield { type: 'text-delta', text: ANSWER }
  }
  return { stream: vi.fn(stream) }
}

function session(turn: number): unknown {
  return {
    id: 'sess_standalone',
    header: { origin: 'user' },
    deriveMessages: () => [
      { role: 'user', content: [{ type: 'text', text: `Turn ${turn}: prepare the release checklist` }], source: { kind: 'user' } },
      { role: 'assistant', content: [{ type: 'text', text: `Done ${turn}` }], source: { kind: 'model', provider: 'test', model: 'test/model' } },
    ],
  }
}

async function settle(): Promise<void> {
  await vi.waitFor(() => {}, { timeout: 20 })
  for (let index = 0; index < 4; index += 1) await new Promise<void>(resolve => setImmediate(resolve))
}

describe('standalone Hermes parity', () => {
  let root: string
  let previousDshHome: string | undefined

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'self-learning-standalone-'))
    previousDshHome = process.env['DSH_HOME']
    process.env['DSH_HOME'] = join(root, 'dsh')
  })

  afterEach(() => {
    if (previousDshHome === undefined) delete process.env['DSH_HOME']
    else process.env['DSH_HOME'] = previousDshHome
    rmSync(root, { recursive: true, force: true })
  })

  it('keeps notes through the standalone memory tool and refuses overfull stores', async () => {
    const host = standaloneContext()
    const dispose = plugin.apply(host.ctx as never, { enabled: true, memoryDir: join(root, 'learning'), profileId: PROFILE_ID })
    const { agent, tools } = agentScope()
    host.emitAgent(agent)
    const memory = tools.get('memory')
    expect(memory?.description).toContain('kind "user"')

    const encoded = createHash('sha256').update(PROFILE_ID, 'utf8').digest('hex')
    const userFile = join(root, 'learning', 'profile', encoded, 'USER.md')
    const workFile = join(root, 'learning', 'profile', encoded, 'MEMORY.md')

    const added = await callTool(memory, { action: 'add', kind: 'user', content: 'The user prefers short answers.' })
    expect(added).toMatchObject({ ok: true, status: 'active', message: expect.stringContaining('Saved.') })
    expect(readFileSync(userFile, 'utf8')).toBe('The user prefers short answers.\n')

    const listed = await callTool(memory, { action: 'list' })
    const notes = listed['notes'] as Array<{ id: string; kind: string; content: string }>
    expect(notes).toHaveLength(1)
    expect(notes[0]).toMatchObject({ kind: 'user', content: 'The user prefers short answers.' })

    const replaced = await callTool(memory, { action: 'replace', id: notes[0]?.id, content: 'The user wants concise answers.' })
    expect(replaced).toMatchObject({ ok: true, status: 'active' })
    expect(readFileSync(userFile, 'utf8')).toBe('The user wants concise answers.\n')
    expect(readFileSync(userFile, 'utf8')).not.toContain('prefers short')

    const removed = await callTool(memory, { action: 'remove', id: notes[0]?.id })
    expect(removed).toMatchObject({ ok: true })
    expect(readFileSync(userFile, 'utf8')).toBe('')

    const work = await callTool(memory, { action: 'add', kind: 'work', content: 'The project pins its dependencies.' })
    expect(work).toMatchObject({ ok: true, status: 'active' })
    expect(readFileSync(workFile, 'utf8')).toBe('The project pins its dependencies.\n')

    const full = await callTool(memory, {
      action: 'add',
      kind: 'user',
      content: 'x'.repeat(HERMES_NOTE_LIMITS.user),
    })
    expect(full).toMatchObject({ ok: true, status: 'active' })
    const refused = await callTool(memory, { action: 'add', kind: 'user', content: 'One more fact.' })
    expect(refused['ok']).toBe(false)
    expect(String(refused['message'])).toContain('1,375/1,375')
    expect(String(refused['message'])).toContain('replace or remove first')
    expect(readFileSync(userFile, 'utf8').split('\n').filter(text => text !== '')).toHaveLength(1)

    dispose()
  })

  it('freezes the memory block for a session that already started', async () => {
    const host = standaloneContext()
    const dispose = plugin.apply(host.ctx as never, { enabled: true, memoryDir: join(root, 'learning'), profileId: PROFILE_ID })
    const first = agentScope()
    host.emitAgent(first.agent)
    await callTool(first.tools.get('memory'), { action: 'add', kind: 'user', content: 'The user prefers short answers.' })

    const second = agentScope()
    host.emitAgent(second.agent)
    const secondSection = second.sections.find(section => section.name === 'self-learning:memory')
    expect(secondSection).toBeDefined()
    expect(String(typeof secondSection?.text === 'function' ? secondSection.text() : secondSection?.text))
      .toContain('The user prefers short answers.')

    const listed = await callTool(first.tools.get('memory'), { action: 'list' })
    const noteId = (listed['notes'] as Array<{ id: string }>)[0]?.id
    await callTool(first.tools.get('memory'), { action: 'remove', id: noteId })

    const frozen = String(typeof secondSection?.text === 'function' ? secondSection.text() : secondSection?.text)
    expect(frozen).toContain('The user prefers short answers.')
    const third = agentScope()
    host.emitAgent(third.agent)
    const thirdSection = third.sections.find(section => section.name === 'self-learning:memory')
    const thirdText = thirdSection === undefined ? '' : String(typeof thirdSection.text === 'function' ? thirdSection.text() : thirdSection.text)
    expect(thirdText).not.toContain('The user prefers short answers.')

    dispose()
  })

  it('turns a reviewed proposal into a loadable DSH skill with version history', async () => {
    const host = standaloneContext()
    const llm = reviewLlm()
    host.services.set('llm', llm)
    const dispose = plugin.apply(host.ctx as never, { enabled: true, memoryDir: join(root, 'learning'), profileId: PROFILE_ID })

    const current = session(1)
    for (let turn = 1; turn <= 10; turn += 1) {
      host.emitSession(current, logEvent('turn/start', { turn }, turn * 10))
      host.emitSession(current, logEvent('turn/end', { turn, reason: { kind: 'completed' } }, turn * 10 + 1))
    }

    const skillFile = join(root, 'dsh', 'skills', SKILL_NAME, 'SKILL.md')
    await vi.waitFor(() => {
      expect(llm.stream).toHaveBeenCalledTimes(1)
      expect(existsSync(skillFile)).toBe(true)
    }, { timeout: 5000 })
    await settle()

    const text = readFileSync(skillFile, 'utf8')
    expect(text).toContain(`name: ${SKILL_NAME}`)
    expect(text).toContain('description: Prepare a release checklist from the project notes')
    expect(text).toContain(SKILL_BODY)
    expect(text.startsWith('---\n')).toBe(true)

    const versionDir = join(root, 'dsh', 'skills', SKILL_NAME, '.versions')
    const versions = readFileSync(join(versionDir, '1.json'), 'utf8')
    expect(JSON.parse(versions)).toMatchObject({ version: 1, source: 'learned', body: SKILL_BODY })

    const encoded = createHash('sha256').update(PROFILE_ID, 'utf8').digest('hex')
    expect(existsSync(join(root, 'learning', 'profile', encoded, 'skills', SKILL_NAME, 'SKILL.md'))).toBe(false)
    dispose()
  })

  it('patches and rolls back skills in place and refuses patches to a locked skill', async () => {
    const skillsDir = join(root, 'dsh', 'skills')
    const backend = createFileLearningBackend({
      store: openLearningStore(join(root, 'learning')),
      skillsDir,
    })
    const principal = { kind: 'profile' as const, id: PROFILE_ID }
    const reviewTarget = { ...TARGET, autoApprove: false }
    const provenance = { sessionId: 'sess_standalone', model: 'test/model', at: new Date().toISOString(), trigger: 'user' } as const
    const skillFile = join(skillsDir, SKILL_NAME, 'SKILL.md')
    const staged = await backend.stage(principal, {
      name: SKILL_NAME,
      description: 'Prepare a release checklist from the project notes',
      body: SKILL_BODY,
      provenance,
    }, TARGET)
    expect(staged.location).toBe(skillFile)

    const corrected = '# Release checklist\n\nRead the notes, list the steps, verify each one, then archive the notes.'
    const proposed = await backend.stage(principal, {
      name: SKILL_NAME,
      description: 'Prepare a release checklist from the project notes',
      body: corrected,
      provenance,
      patch: { name: SKILL_NAME, reason: 'Add the archive step' },
    }, reviewTarget)
    expect(proposed.location).toBe(skillFile)
    expect((await backend.viewSkill(principal, TARGET, SKILL_NAME))?.pendingPatch)
      .toMatchObject({ body: corrected, reason: 'Add the archive step' })
    expect(readFileSync(skillFile, 'utf8')).toContain(SKILL_BODY)
    expect(readFileSync(skillFile, 'utf8')).not.toContain(corrected)

    const patched = await backend.approvePatch(principal, TARGET, SKILL_NAME)
    expect(patched?.body).toBe(corrected)
    expect(readFileSync(skillFile, 'utf8')).toContain(corrected)
    expect((await backend.listVersions(principal, TARGET, SKILL_NAME)).map(version => version.source))
      .toEqual(['learned', 'edited'])

    const rolled = await backend.rollback(principal, TARGET, SKILL_NAME, 1)
    expect(rolled?.body).toBe(SKILL_BODY)
    expect(readFileSync(skillFile, 'utf8')).toContain(SKILL_BODY)
    expect((await backend.listVersions(principal, TARGET, SKILL_NAME)).map(version => version.source))
      .toEqual(['learned', 'edited', 'rollback'])

    await backend.setFlags(principal, TARGET, SKILL_NAME, { locked: true })
    await expect(backend.stage(principal, {
      name: SKILL_NAME,
      description: 'Prepare a release checklist from the project notes',
      body: '# Locked\n\nDo not patch.',
      provenance,
      patch: { name: SKILL_NAME, reason: 'Should be refused' },
    }, reviewTarget)).rejects.toThrow(/locked/u)
    await expect(backend.approvePatch(principal, TARGET, SKILL_NAME, '# Locked\n\nDo not patch.'))
      .rejects.toThrow(/locked/u)
    expect((await backend.viewSkill(principal, TARGET, SKILL_NAME))?.locked).toBe(true)
  })
})
