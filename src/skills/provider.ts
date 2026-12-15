/**
 * The agent-scoped `agentry` skill provider: serves exactly one agent's
 * resolved skills (built-ins, library, private) into DSH's skill registry.
 * Registered on the agent's scope, so no other agent sees it.
 */

import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { SkillCandidate, SkillDefinition, SkillProvider, SkillProviderControl } from '@deepseek-ai/dsh-skill'
import type { OwnerId } from '../auth/authenticator.ts'
import { skillDir } from './disk.ts'
import { skillBody } from './package.ts'
import type { SkillRow } from '../store/store.ts'
import type { ResolvedSkills } from './resolve.ts'

export const AGENTRY_SKILL_PROVIDER = 'agentry'

/** Discovery sources the provider reports, one per kind. */
export const AGENTRY_SOURCES = { builtin: 'agentry-builtin', library: 'agentry-library', private: 'agentry-private', project: 'agentry-project', sandbox: 'agentry-sandbox' } as const

/** Rank of Agentry skills against other providers' duplicates (lower wins). */
const RANK = 50

/**
 * @param deps - `resolve` reads the agent's skills (called on every catalog read); `root` is the installed-skills folder.
 * @returns the factory `ctx.skills.registerProvider` takes.
 */
export function createAgentrySkillProvider(deps: {
  resolve: () => Promise<ResolvedSkills>
  root: string
  /** Called (best effort, not awaited) when a learned skill (`source: 'chat'`, agent scope) is loaded for a session. */
  onLoad?: (row: SkillRow) => void
}): (control: SkillProviderControl) => SkillProvider {
  return () => ({
    name: AGENTRY_SKILL_PROVIDER,
    async list() {
      const resolved = await deps.resolve()
      const candidate = (name: string, description: string, dir: string, source: string): SkillCandidate => ({
        name,
        description,
        path: join(dir, 'SKILL.md'),
        source,
        provider: AGENTRY_SKILL_PROVIDER,
        invocation: { modelInvocable: true, userInvocable: true },
        resourceBase: { kind: 'directory', path: dir },
        rank: RANK,
        locator: dir,
      })
      return [
        ...resolved.builtins.map(b => candidate(b.name, b.description, b.dir, AGENTRY_SOURCES.builtin)),
        ...resolved.installed.map(r => candidate(r.name, r.description, skillDir(deps.root, r), r.scope === 'agent' ? AGENTRY_SOURCES.private : r.scope === 'project' ? AGENTRY_SOURCES.project : AGENTRY_SOURCES.library)),
        // `dir` is a path inside the sandbox, where the agent's own file tools read the skill's other files.
        ...resolved.sandbox.map(k => candidate(k.name, k.description, k.dir, AGENTRY_SOURCES.sandbox)),
      ]
    },
    async get(candidate): Promise<SkillDefinition | undefined> {
      const dir = candidate.locator as string
      if (candidate.source === AGENTRY_SOURCES.sandbox) {
        // The text was read from the sandbox when the catalog was built; nothing is read from this host.
        const found = (await deps.resolve()).sandbox.find(k => k.dir === dir)
        if (found === undefined) return undefined
        return {
          name: candidate.name,
          description: candidate.description,
          path: join(dir, 'SKILL.md'),
          invocation: candidate.invocation,
          source: candidate.source,
          provider: AGENTRY_SKILL_PROVIDER,
          resourceBase: { kind: 'directory', path: dir },
          content: skillBody(found.skill_md),
        }
      }
      const text = await readFile(join(dir, 'SKILL.md'), 'utf8').catch(() => undefined)
      if (text === undefined) return undefined
      if (deps.onLoad !== undefined) {
        const onLoad = deps.onLoad
        void deps.resolve().then((resolved) => {
          const row = resolved.installed.find(r => r.scope === 'agent' && r.source === 'chat' && skillDir(deps.root, r) === dir)
          if (row !== undefined) onLoad(row)
        }).catch(() => undefined)
      }
      return {
        name: candidate.name,
        description: candidate.description,
        path: join(dir, 'SKILL.md'),
        invocation: candidate.invocation,
        source: candidate.source,
        provider: AGENTRY_SKILL_PROVIDER,
        resourceBase: { kind: 'directory', path: dir },
        content: skillBody(text),
      }
    },
  })
}

/** Live providers' invalidate hooks, by owner, so an install or edit refreshes every open session of that owner. */
export class SkillInvalidations {
  readonly #byOwner = new Map<string, Set<() => void>>()

  /**
   * @param owner - session owner.
   * @param invalidate - the provider registration's `control.invalidate`.
   * @returns a dispose function that forgets the hook.
   */
  add(owner: OwnerId, invalidate: () => void): () => void {
    const set = this.#byOwner.get(owner) ?? new Set()
    this.#byOwner.set(owner, set)
    set.add(invalidate)
    return () => {
      set.delete(invalidate)
      if (set.size === 0) this.#byOwner.delete(owner)
    }
  }

  readonly #bySession = new Map<string, Set<() => void>>()

  /**
   * @param sessionId - the chat.
   * @param refresh - re-reads that chat's own skills (its sandbox) and tells its provider to list again.
   * @returns a dispose function that forgets the hook.
   */
  addSession(sessionId: string, refresh: () => void): () => void {
    const set = this.#bySession.get(sessionId) ?? new Set()
    this.#bySession.set(sessionId, set)
    set.add(refresh)
    return () => {
      set.delete(refresh)
      if (set.size === 0) this.#bySession.delete(sessionId)
    }
  }

  /** @param sessionId - a chat that starts a turn: its sandbox skills are read again. */
  refreshSession(sessionId: string): void {
    for (const hook of [...(this.#bySession.get(sessionId) ?? [])]) hook()
  }

  /** @param owner - owner whose installed skills or agents changed. */
  invalidate(owner: OwnerId): void {
    for (const hook of [...(this.#byOwner.get(owner) ?? [])]) hook()
  }
}
