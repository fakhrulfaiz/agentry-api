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
import { SELF_LEARNING_API_HOST, type LearningIdentity, type LearningPrincipal, type LearningSkillSink, type SelfLearningApiHost, type SelfLearningService, type SkillProposal, type SkillSinkResult } from './self-learning/contract.ts'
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
function pluginService(ctx: Context): SelfLearningService | undefined {
  const get = (ctx as { get?: (name: string, strict?: boolean) => unknown }).get
  if (typeof get !== 'function') return undefined
  try {
    return get.call(ctx, 'selfLearning', false) as SelfLearningService | undefined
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

/** Whether the plugin is loaded and switched on for this server (`AGENTRY_SELF_LEARNING_ENABLED`). */
export function selfLearningAvailable(ctx: Context): boolean {
  if (!pluginProvided(ctx)) return false
  try {
    return pluginService(ctx)?.isEnabled({ kind: 'owner', id: 'availability' }) === true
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
    let result: SkillSinkResult = { id: `rejected:${proposal.name}`, location: `rejected:${proposal.name}` }
    const service = pluginService(ctx)
    if (service !== undefined) {
      try {
        result = await service.recordRejected(principal, proposal, reason)
      } catch (error: unknown) {
        deps.warn?.(`self-learning: could not record the rejected proposal for "${proposal.name}": ${String(error)}`)
      }
    }
    rejected.push({ principal, proposal, reason, id: result.id, location: result.location })
    deps.warn?.(`self-learning: duplicate skill "${proposal.name}" was not staged: ${reason}`)
    return result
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

/**
 * Publish the API-host marker. It is deliberately not one of the optional
 * identity/sink services: a standalone DSH profile has no such service, while
 * the plugin can see an API host before the adapter is attached.
 */
export function provideSelfLearningApiHost(ctx: Context): () => void {
  const host = ctx as unknown as {
    provide?(name: typeof SELF_LEARNING_API_HOST, value: SelfLearningApiHost): () => void
  }
  // Minimal hosts have no service registry; adding nothing keeps their boot
  // surface exactly as it was before the plugin was available.
  if (typeof host.provide !== 'function') return () => {}
  return host.provide(SELF_LEARNING_API_HOST, { version: 1, requiresAdapter: true })
}

/**
 * Order-independent adapter installation. Cordis starts plugin entries with
 * `Promise.all` and defers their callbacks, so the API cannot assume it boots
 * after `self-learning`. A single `internal/service` listener rechecks when the
 * plugin appears or disappears; it is not a `session/event` hook and does
 * nothing when no plugin is ever installed.
 */
export function watchSelfLearningAdapter(ctx: Context, deps: SelfLearningAdapterDeps): () => void {
  const services = ctx as unknown as {
    provide?: unknown
    on?(name: 'internal/service', listener: (name: unknown) => void): () => void
  }
  // Keep minimal hosts (no Cordis service registry) byte-for-byte unchanged.
  if (typeof services.provide !== 'function' || typeof services.on !== 'function') return () => {}
  let disposeAdapter: (() => void) | undefined
  const sync = (): void => {
    if (pluginProvided(ctx)) {
      if (disposeAdapter === undefined) disposeAdapter = installSelfLearningAdapter(ctx, deps)
    } else if (disposeAdapter !== undefined) {
      disposeAdapter()
      disposeAdapter = undefined
    }
  }
  const off = (ctx as unknown as {
    on(name: 'internal/service', listener: (name: unknown) => void): () => void
  }).on('internal/service', (name) => {
    if (name === 'selfLearning') sync()
  })
  // Register before checking: a service published in the gap must not be lost
  // or installed twice (sync is idempotent).
  sync()
  return () => {
    off()
    disposeAdapter?.()
    disposeAdapter = undefined
  }
}
