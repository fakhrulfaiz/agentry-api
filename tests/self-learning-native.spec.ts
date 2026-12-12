/**
 * Native DSH gate: the plugin must learn in a plain profile with no
 * `@agentry/api` service, no API sink and no activation path at all.
 */

import { createHash } from 'node:crypto'
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, relative, resolve } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import type { SessionEvent } from '@deepseek-ai/dsh-session'
import { logEvent } from './support/fake-session-query.ts'
import plugin from '../src/self-learning.ts'

type Listener = (session: unknown, event: SessionEvent) => void

const PROFILE_ID = 'native-profile'
const SKILL_NAME = 'release-checklist'
const ANSWER = JSON.stringify({
  kind: 'skill',
  skill: {
    name: SKILL_NAME,
    description: 'Prepare a release checklist from the project notes',
    body: '# Release checklist\n\nRead the notes, list the steps, then verify each one.',
  },
})

/** Nothing but Cordis's service/event surface and DSH's llm: no API service. */
function nativeContext() {
  const services = new Map<string, unknown>()
  const listeners = new Map<string, Listener[]>()
  const gets: string[] = []
  const provides: string[] = []
  const ctx = {
    // Deliberately no `reflect`: a plain DSH plugin context must not need it.
    get: vi.fn((name: string, _strict?: boolean) => {
      gets.push(name)
      return services.get(name)
    }),
    provide: vi.fn((name: string, value: unknown) => {
      provides.push(name)
      services.set(name, value)
      return () => { services.delete(name) }
    }),
    on: vi.fn((name: string, listener: Listener) => {
      const current = listeners.get(name) ?? []
      current.push(listener)
      listeners.set(name, current)
      return () => { listeners.set(name, current.filter(item => item !== listener)) }
    }),
  }
  return {
    ctx,
    gets,
    provides,
    services,
    emit: (session: unknown, event: SessionEvent): void => {
      for (const listener of [...(listeners.get('session/event') ?? [])]) listener(session, event)
    },
  }
}

/** DSH's `llm.stream()` shape: one bounded call, delivered as text-delta chunks. */
function reviewLlm() {
  async function* stream(_options: Record<string, unknown>) {
    yield { type: 'text-delta', text: ANSWER }
  }
  return { stream: vi.fn(stream) }
}

function session(turn: number): unknown {
  return {
    id: 'sess_native',
    header: { origin: 'user' },
    deriveMessages: () => [
      {
        role: 'user',
        content: [{ type: 'text', text: `Turn ${turn}: prepare the release checklist` }],
        source: { kind: 'user' },
      },
      {
        role: 'assistant',
        content: [{ type: 'text', text: `Done ${turn}` }],
        source: { kind: 'model', provider: 'test', model: 'test/model' },
      },
    ],
  }
}

function filesUnder(root: string, dir = root): string[] {
  const files: string[] = []
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name)
    if (entry.isDirectory()) files.push(...filesUnder(root, path))
    else files.push(relative(resolve(root), path).replace(/\\/gu, '/'))
  }
  return files
}

/** Let the fire-and-forget turn work, including its final filesystem writes, settle. */
async function settle(): Promise<void> {
  await new Promise<void>(resolvePromise => setTimeout(resolvePromise, 50))
  for (let index = 0; index < 4; index += 1) await new Promise<void>(resolvePromise => setImmediate(resolvePromise))
}

describe('native DSH integration gate', () => {
  let root: string

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'self-learning-native-'))
  })

  afterEach(() => {
    rmSync(root, { recursive: true, force: true })
  })

  it('reviews only the 10th completed turn in a profile with no @agentry/api service', async () => {
    const host = nativeContext()
    const llm = reviewLlm()
    host.services.set('llm', llm)

    const skillsDir = join(root, 'dsh-skills')
    const dispose = plugin.apply(host.ctx as never, {
      enabled: true,
      memoryDir: root,
      profileId: PROFILE_ID,
      skillsDir,
    })
    expect(host.provides).toEqual(['selfLearning'])
    expect(host.ctx.on).toHaveBeenCalledTimes(3)
    expect(host.ctx.on).toHaveBeenCalledWith('session/event', expect.any(Function))
    expect(host.ctx.on).toHaveBeenCalledWith('agent/created', expect.any(Function))
    expect(host.ctx.on).toHaveBeenCalledWith('internal/service', expect.any(Function))
    // The API, its sink and its identity adapter are all absent from this profile.
    expect([...host.services.keys()]).toEqual(['llm', 'selfLearning'])

    for (let turn = 1; turn <= 10; turn += 1) {
      const current = session(turn)
      host.emit(current, logEvent('turn/start', { turn }, turn * 10))
      host.emit(current, logEvent('tool/call', { name: 'read' }, turn * 10 + 1))
      host.emit(current, logEvent('turn/end', { turn, reason: { kind: 'completed' } }, turn * 10 + 2))
    }

    const encoded = createHash('sha256').update(PROFILE_ID, 'utf8').digest('hex')
    const principalDir = join(root, 'profile', encoded)
    const skillFile = join(skillsDir, SKILL_NAME, 'SKILL.md')
    await vi.waitFor(() => {
      expect(llm.stream).toHaveBeenCalledTimes(1)
      expect(existsSync(skillFile)).toBe(true)
    }, { timeout: 5000 })
    await settle()

    // One bounded reviewer pass, not one per turn.
    expect(llm.stream).toHaveBeenCalledTimes(1)
    const options = llm.stream.mock.calls[0]?.[0] as Record<string, unknown>
    expect(options).toMatchObject({
      purpose: 'self-learning-review',
      maxIterations: 1,
      maxTokens: expect.any(Number),
      temperature: 0,
      provider: 'test',
      model: 'model',
    })
    expect(String(options['system'])).toContain('skill')

    // A real, loadable DSH skill, written directly in Hermes mode.
    expect(skillFile.startsWith(`${resolve(skillsDir)}/`)).toBe(true)
    const skillText = readFileSync(skillFile, 'utf8')
    expect(skillText).toContain(`name: ${SKILL_NAME}`)
    expect(skillText).toContain('# Release checklist')
    const proposalDir = join(principalDir, 'proposals')
    const proposalFiles = readdirSync(proposalDir).filter(name => name.endsWith('.json'))
    expect(proposalFiles).toHaveLength(1)
    const row = JSON.parse(readFileSync(join(proposalDir, proposalFiles[0] ?? ''), 'utf8')) as {
      status: string
      principal: { kind: string; id: string }
      proposal: { name: string; provenance: { sessionId: string; model: string; trigger: string } }
      location: string
    }
    expect(row).toMatchObject({
      status: 'applied',
      principal: { kind: 'profile', id: PROFILE_ID },
      proposal: { name: SKILL_NAME, provenance: { sessionId: 'sess_native', model: 'test/model', trigger: 'user' } },
      location: skillFile,
    })

    // One loadable skill with its flags and history; all bookkeeping stays under the hashed root.
    expect(filesUnder(root).sort()).toEqual([
      `dsh-skills/${SKILL_NAME}/.meta.json`,
      `dsh-skills/${SKILL_NAME}/.versions/1.json`,
      `dsh-skills/${SKILL_NAME}/SKILL.md`,
      `profile/${encoded}/MEMORY.md`,
      `profile/${encoded}/USER.md`,
      `profile/${encoded}/audit.jsonl`,
      `profile/${encoded}/counters.json`,
      // The curator's first sighting seeds its clock and does nothing else.
      `profile/${encoded}/curator.json`,
      `profile/${encoded}/proposals/${proposalFiles[0]}`,
      `profile/${encoded}/reviews.jsonl`,
      `profile/${encoded}/usage.json`,
    ])
    expect(host.provides).toEqual(['selfLearning'])
    expect([...host.services.values()].some(value => value !== null && typeof value === 'object' && 'stage' in value)).toBe(false)
    expect(host.gets).not.toEqual(expect.arrayContaining(['agentsApi', 'agentryApi', 'api', 'stageSkill', 'activateSkill']))

    for (const source of ['../src/self-learning.ts', ...readdirSync('src/self-learning').map(name => `../src/self-learning/${name}`)]) {
      const text = readFileSync(new URL(source, import.meta.url), 'utf8')
      expect(text).not.toMatch(/(?:from\s+|import\s*\(|require\s*\(|import\s+)\s*['"]@agentry\/api/u)
      expect(text).not.toMatch(/from\s+['"][^'"]*skills\/(?:install|learned)['"]/u)
    }

    dispose()
    expect(host.services.has('selfLearning')).toBe(false)
  })

  /**
   * Runtime smoke with the pinned DSH's real Cordis service and event layers.
   * A full headless profile with a live model is still an owed live check.
   */
  it('boots and reviews in a real Cordis context with no @agentry/api row', async () => {
    const ctx = new Context()
    const llm = reviewLlm()
    ctx.provide('llm', llm)
    await ctx.plugin(plugin as never, { enabled: true, memoryDir: root, profileId: PROFILE_ID, skillsDir: join(root, 'dsh-skills') } as never)
    expect((ctx.get('selfLearning') as { isEnabled(): boolean }).isEnabled()).toBe(true)

    for (let turn = 1; turn <= 10; turn += 1) {
      const current = session(turn)
      ctx.emit('session/event', current as never, logEvent('turn/start', { turn }, turn * 10))
      ctx.emit('session/event', current as never, logEvent('turn/end', { turn, reason: { kind: 'completed' } }, turn * 10 + 1))
    }

    const encoded = createHash('sha256').update(PROFILE_ID, 'utf8').digest('hex')
    const skillFile = join(root, 'dsh-skills', SKILL_NAME, 'SKILL.md')
    await vi.waitFor(() => {
      expect(llm.stream).toHaveBeenCalledTimes(1)
      expect(existsSync(skillFile)).toBe(true)
      expect(filesUnder(root)).toContain(`profile/${encoded}/proposals/${readdirSync(join(root, 'profile', encoded, 'proposals'))[0]}`)
    }, { timeout: 5000 })
  })
})
