/**
 * Additive Agentry API adapter for the standalone self-learning plugin.
 *
 * It only provides the two optional services the plugin looks up with `ctx.get`:
 * an authenticated owner identity and a skill sink that stages pending-review
 * skills in the API's existing catalog. It registers no `session/event` hook,
 * changes none of the API's hooks, and never activates or writes a skill
 * itself. With the plugin absent, installation is a no-op.
 */

import type { Context } from '@deepseek-ai/cordis'
import type { OwnerId } from './auth/authenticator.ts'
import { skillDir } from './skills/disk.ts'
import { stageSkill, type InstallDeps } from './skills/install.ts'
import { packageFromEditor } from './skills/package.ts'
import type { LearningIdentity, LearningPrincipal, LearningSkillSink, SkillProposal, SkillSinkResult } from './self-learning/contract.ts'
import type { LearningStore } from './self-learning/store.ts'
import { SkillNameTakenError } from './store/store.ts'

/** What the adapter needs from its host: server-side session state and install deps. */
export interface SelfLearningAdapterDeps {
  /** Owner of a session in the API's index. Must not read event data or request bodies. */
  ownerFor(sessionId: string): Promise<OwnerId | undefined>
  /** The gateway's skill install dependencies, read when a proposal is staged. */
  installDeps(): InstallDeps
  /** Optional operational warning (a duplicate proposal is normal, not a chat error). */
  warn?(message: string): void
}

/** One proposal refused because the owner already has a skill of that name. */
export interface RejectedProposal {
  principal: LearningPrincipal
  proposal: SkillProposal
  reason: string
  id: string
  location: string
}

/** The services handed to the plugin, plus a diagnostic list of refusals. */
export interface SelfLearningAdapter {
  readonly identity: LearningIdentity
  readonly sink: LearningSkillSink
  readonly rejected: readonly RejectedProposal[]
}

const RESERVED_IDS = new Set(['null', 'undefined', 'global'])

/** Accept only a real server-side owner id; never invent a profile or global principal. */
function asOwner(id: unknown, what: string): OwnerId {
  if (typeof id !== 'string' || id === '' || RESERVED_IDS.has(id)) throw new Error(`self-learning: ${what} has no usable server-side owner`)
  return id as OwnerId
}

/** Cordis `get` throws when a service is absent; the service is optional here. */
function pluginStore(ctx: Context): LearningStore | undefined {
  const get = (ctx as { get?: (name: string, strict?: boolean) => unknown }).get
  if (typeof get !== 'function') return undefined
  try {
    const service = get.call(ctx, 'selfLearning', false) as { store?: LearningStore } | undefined
    return service?.store
  } catch {
    return undefined
  }
}

/** Presence check that never throws, including in minimal Cordis contexts. */
function pluginProvided(ctx: Context): boolean {
  const reflect = (ctx as { reflect?: { _getImpl?: (name: string, strict?: boolean) => unknown } }).reflect
  if (typeof reflect?._getImpl === 'function') {
    try {
      if (reflect._getImpl('selfLearning', false) === undefined) return false
    } catch {
      // Fall through to the non-strict lookup below.
    }
  }
  const get = (ctx as { get?: (name: string, strict?: boolean) => unknown }).get
  if (typeof get !== 'function') return false
  try {
    const service = get.call(ctx, 'selfLearning', false)
    return service !== undefined && service !== null
  } catch {
    return false
  }
}

/**
 * Build the adapter services. The caller decides whether the plugin is present;
 * `installSelfLearningAdapter` does that check safely.
 */
export function createSelfLearningAdapter(ctx: Context, deps: SelfLearningAdapterDeps): SelfLearningAdapter {
  const rejected: RejectedProposal[] = []

  const identity: LearningIdentity = {
    async principalFor(session) {
      const id = (session as { id?: unknown } | undefined)?.id
      if (typeof id !== 'string' || id === '') throw new Error('self-learning: session has no id')
      const owner = asOwner(await deps.ownerFor(id), 'session')
      return { kind: 'owner', id: owner }
    },
  }

  /** Keep a refusal out of the chat flow and in the plugin's proposal history. */
  async function refuse(principal: LearningPrincipal, proposal: SkillProposal, reason: string): Promise<SkillSinkResult> {
    const location = `rejected:${proposal.name}`
    let id = location
    const store = pluginStore(ctx)
    if (store !== undefined) {
      try {
        const row = await store.insertProposal(principal, proposal, { status: 'rejected', location })
        id = row.id
      } catch (error: unknown) {
        deps.warn?.(`self-learning: could not record the rejected proposal for "${proposal.name}": ${String(error)}`)
      }
    }
    rejected.push({ principal, proposal, reason, id, location })
    deps.warn?.(`self-learning: duplicate skill "${proposal.name}" was not staged: ${reason}`)
    return { id, location }
  }

  const sink: LearningSkillSink = {
    async stage(principal, proposal) {
      const owner = principal.kind === 'owner' ? asOwner(principal.id, 'principal') : undefined
      if (owner === undefined) throw new Error('self-learning: the API sink needs an owner principal')
      const install = deps.installDeps()
      const pkg = packageFromEditor({ name: proposal.name, description: proposal.description, body: proposal.body }, install.reserved())
      try {
        const row = await stageSkill(install, owner, pkg, { scope: 'library' }, 'chat', null, 'pending_review')
        return { id: row.id, location: skillDir(install.root, row) }
      } catch (error: unknown) {
        // The API's duplicate-name error is a rejected proposal, not a turn failure.
        if (error instanceof SkillNameTakenError) return refuse(principal, proposal, 'duplicate skill name')
        throw error
      }
    },
  }

  return { identity, sink, rejected }
}

/**
 * Provide `learningIdentity` and `learningSkillSink` only when the plugin is
 * installed. The returned function removes both services.
 */
export function installSelfLearningAdapter(ctx: Context, deps: SelfLearningAdapterDeps): () => void {
  if (!pluginProvided(ctx)) return () => {}
  const adapter = createSelfLearningAdapter(ctx, deps)
  const disposeIdentity = (ctx as unknown as {
    provide(name: 'learningIdentity', value: LearningIdentity): () => void
  }).provide('learningIdentity', adapter.identity)
  const disposeSink = (ctx as unknown as {
    provide(name: 'learningSkillSink', value: LearningSkillSink): () => void
  }).provide('learningSkillSink', adapter.sink)
  return () => {
    disposeIdentity()
    disposeSink()
  }
}
