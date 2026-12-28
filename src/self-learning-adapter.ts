/**
 * Additive Agentry API adapter for the standalone self-learning plugin.
 *
 * It only provides the two optional services the plugin looks up with `ctx.get`:
 * an authenticated owner identity and a skill sink that stages pending-review
 * skills in the API's existing catalog. It registers no `session/event` hook,
 * changes none of the API's hooks, and never activates or writes a skill
 * itself. With the plugin absent, installation is a no-op.
 */

import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import type { OwnerId } from './auth/authenticator.ts'
import { strToU8 } from 'fflate'
import { createLedgerLearningStore } from './self-learning-ledger.ts'
import { runsOutside } from './self-contained.ts'
import type { LearningStore } from 'dsh-self-learning'
import { skillDir } from './skills/disk.ts'
import { applyLearnedSkillBody } from './skills/learned.ts'
import { stageSkill, type InstallDeps } from './skills/install.ts'
import { packageFromEditor, skillBody } from './skills/package.ts'
import { SELF_LEARNING_API_HOST, type AgentLearningTarget, type LearningAgents, type LearningBackend, type LearningIdentity, type LearningNoteSink, type LearningPrincipal, type LearningReviewRead, type LearningSkillSink, type LearningSkillView, type MemoryProposal, type QuarantineRecord, type SelfLearningApiHost, type SelfLearningService, type SkillProposal, type SkillSinkResult, type SkillVersionView, type StageProposal } from 'dsh-self-learning'
import { learningOf } from './learning-settings.ts'
import { createAgentryRecallSource } from './self-learning-recall.ts'
import { redactSecrets } from 'dsh-self-learning'
import { removeNote, writeNote } from './learning-notes.ts'
import { SkillNameTakenError, type SkillRow, type Store } from './store/store.ts'
import type { OAILearningProposedEvent } from './types.ts'

/** What the adapter needs from its host: server-side session state and install deps. */
export interface SelfLearningAdapterDeps {
  /** Owner of a session in the API's index. Must not read event data or request bodies. */
  ownerFor(sessionId: string): Promise<OwnerId | undefined>
  /**
   * The saved agent a session belongs to and what it may learn; `undefined` when the session has
   * no saved agent, or the agent does not learn (the plugin then makes no reviewer call).
   */
  learningFor(sessionId: string): Promise<AgentLearningTarget | undefined>
  /** The gateway's skill install dependencies, read when a proposal is staged. */
  installDeps(): InstallDeps
  /** Announce a stored proposal on its chat's live stream (ephemeral; nothing replays it). */
  emit?(sessionId: string, event: Omit<OAILearningProposedEvent, 'event_id'>): void
  /** A review of this agent's chat ended, well or not. */
  reviewed?(owner: OwnerId, agentId: string): void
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
  readonly agents: LearningAgents
  readonly sink: LearningSkillSink
  readonly notes: LearningNoteSink
  /** Read-only, owner+agent scoped catalog for the Phase 3 review fork. */
  readonly reviewRead: LearningReviewRead
  /** The same host storage surface the standalone file backend implements, scoped to owner + agent. */
  readonly backend: LearningBackend
  /** Counters, audit, refusals and the review log in Postgres, keyed by owner + agent. */
  readonly ledgerStore: LearningStore
  readonly rejected: readonly RejectedProposal[]
}

/**
 * What a session may learn: its saved agent's settings, read from the API's own session index and agent
 * records (never from an event). `undefined` for a session with no saved agent, an agent that was
 * deleted or never turned learning on, or before the store is attached.
 */
export async function learningTargetFor(store: Store | undefined, sessionId: string): Promise<AgentLearningTarget | undefined> {
  const row = await store?.sessions.get(sessionId, 'any')
  if (store === undefined || row === undefined || row.agentId === null) return undefined
  const agent = await store.agents.get(row.ownerId, row.agentId)
  if (agent === undefined) return undefined
  // An outside agent keeps its own memory, and cannot review its own chats.
  if (row.body !== null && runsOutside(row.body.agent)) return undefined
  const learning = learningOf(agent)
  return learning.enabled ? { agentId: agent.id, memory: learning.memory, autoApprove: learning.auto_approve } : undefined
}

/** Archive the named learned skills of one agent (pinned ones stay). Used when a merge proposal is approved. */
export async function archiveMergeSources(store: Store, owner: OwnerId, agentId: string, names: readonly string[], at: Date): Promise<void> {
  const rows = (await store.skills.list(owner, { scope: 'agent', agentId })).filter(row => row.source === 'chat')
  for (const name of names) {
    const row = rows.find(skill => skill.name === name)
    if (row === undefined || row.pinned === true) continue
    await store.skills.update(row.id, owner, { lifecycle: 'archived', updated_at: Math.floor(at.getTime() / 1000) })
  }
}

const RESERVED_IDS = new Set(['null', 'undefined', 'global'])

const now = (): number => Math.floor(Date.now() / 1000)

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

/** The plugin's per-owner review limits, or undefined when it is not loaded. */
export function selfLearningLimits(ctx: Context): { reviewsPerDay: number; reviewTokensPerMonth: number } | undefined {
  return pluginService(ctx)?.limits()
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

  const agents: LearningAgents = {
    async targetFor(session) {
      const id = (session as { id?: unknown } | undefined)?.id
      if (typeof id !== 'string' || id === '') return undefined
      return deps.learningFor(id)
    },
  }

  /**
   * Keep a refusal out of the chat flow and in the plugin's proposal history.
   * The plugin's own `recordRejected` now delegates to the backend's `reject`,
   * which records directly, so this call cannot recurse.
   */
  async function refuse(principal: LearningPrincipal, proposal: SkillProposal, reason: string, agentId?: string): Promise<SkillSinkResult> {
    let result: SkillSinkResult = { id: `rejected:${proposal.name}`, location: `rejected:${proposal.name}` }
    const service = pluginService(ctx)
    if (service !== undefined) {
      try {
        result = await service.recordRejected(agentId === undefined ? principal : { ...principal, agentId }, proposal, reason)
      } catch (error: unknown) {
        deps.warn?.(`self-learning: could not record the rejected proposal for "${proposal.name}": ${String(error)}`)
      }
    } else {
      result = await backend.reject(principal, proposal, reason)
    }
    rejected.push({ principal, proposal, reason, id: result.id, location: result.location })
    deps.warn?.(`self-learning: duplicate skill "${proposal.name}" was not staged: ${reason}`)
    return result
  }

  const preview = (text: string): string => {
    const line = text.replace(/\s+/gu, ' ').trim()
    return line.length > 120 ? `${line.slice(0, 117)}...` : line
  }

  const sink: LearningSkillSink = {
    async stage(principal, proposal, target) {
      const owner = principal.kind === 'owner' ? asOwner(principal.id, 'principal') : undefined
      if (owner === undefined) throw new Error('self-learning: the API sink needs an owner principal')
      // Learned skills belong to one saved agent; a library skill is only made by the owner moving one.
      if (target === undefined) throw new Error('self-learning: the API sink needs the agent a skill was learned for')
      const install = deps.installDeps()
      const patch = proposal.patch
      if (patch !== undefined) {
        // A correction keeps the skill's id, name and agent: only the body waits for review.
        const row = (await install.store.skills.list(owner, { scope: 'agent', agentId: target.agentId }))
          .find(skill => skill.name === patch.name)
        if (row === undefined) throw new Error(`self-learning: learned skill "${patch.name}" not found for agent "${target.agentId}"`)
        if (row.locked === true) throw new Error(`self-learning: learned skill "${patch.name}" is locked; the owner must unlock it before a patch is proposed`)
        if (row.pending_patch !== undefined) throw new Error(`self-learning: learned skill "${patch.name}" already has a pending patch`)
        if (target.autoApprove) {
          const updated = await applyLearnedSkillBody(install, owner, row, { body: proposal.body, description: row.description, source: 'edited' })
          if (updated === undefined) throw new Error(`self-learning: learned skill "${patch.name}" disappeared while applying its patch`)
          deps.emit?.(proposal.provenance.sessionId, { type: 'agent.session.learning.proposed', session_id: proposal.provenance.sessionId, agent_id: target.agentId, kind: 'skill', name: updated.name, preview: preview(updated.description), status: 'active' })
          return { id: updated.id, location: skillDir(install.root, updated) }
        }
        const updated = await install.store.skills.update(row.id, owner, { pending_patch: { body: proposal.body, reason: patch.reason, created_at: now() }, updated_at: now() })
        if (updated === undefined) throw new Error(`self-learning: learned skill "${patch.name}" disappeared while staging its patch`)
        deps.emit?.(proposal.provenance.sessionId, { type: 'agent.session.learning.proposed', session_id: proposal.provenance.sessionId, agent_id: target.agentId, kind: 'skill', name: updated.name, preview: preview(patch.reason), status: 'pending_review' })
        return { id: updated.id, location: skillDir(install.root, updated) }
      }
      const pkg = packageFromEditor({ name: proposal.name, description: proposal.description, body: proposal.body }, install.reserved(), (proposal.files ?? []).map(file => ({ path: file.path, bytes: strToU8(file.content) })))
      // A clean proposal is active only when the owner switched on auto-approval for this agent.
      const status = target.autoApprove ? 'active' : 'pending_review'
      try {
        const row = await stageSkill(install, owner, pkg, { scope: 'agent', agentId: target.agentId }, 'chat', null, status, proposal.provenance.sessionId === '' ? null : proposal.provenance.sessionId)
        if (proposal.merge !== undefined) {
          // A merge archives the skills it replaces once the owner approves it (at once under auto-approval).
          if (target.autoApprove) await archiveMergeSources(install.store, owner, target.agentId, proposal.merge.archives, new Date())
          else await install.store.skills.update(row.id, owner, { merge_sources: proposal.merge.archives })
        }
        deps.emit?.(proposal.provenance.sessionId, { type: 'agent.session.learning.proposed', session_id: proposal.provenance.sessionId, agent_id: target.agentId, kind: 'skill', name: row.name, preview: preview(row.description), status })
        return { id: row.id, location: skillDir(install.root, row) }
      } catch (error: unknown) {
        // The API's duplicate-name error is a rejected proposal, not a turn failure.
        if (error instanceof SkillNameTakenError) return refuse(principal, proposal, 'duplicate skill name', target.agentId)
        throw error
      }
    },
  }

  const notes: LearningNoteSink = {
    async stage(principal, proposal: MemoryProposal, target) {
      const owner = principal.kind === 'owner' ? asOwner(principal.id, 'principal') : undefined
      if (owner === undefined) throw new Error('self-learning: the API note sink needs an owner principal')
      const store = deps.installDeps().store
      if (await store.agents.get(owner, target.agentId) === undefined) throw new Error(`self-learning: agent "${target.agentId}" not found for this owner`)
      // Same rules as the agent's live `remember` tool: kind totals, scan, pending unless auto-approved and it fits.
      // An active note may be replaced or removed only when the agent auto-approves; pending ones always may.
      const result = proposal.action === 'remove'
        ? await removeNote(store, owner, target.agentId, proposal.id ?? '', target.autoApprove)
        : await writeNote(store, owner, target.agentId, {
          kind: proposal.kind,
          content: proposal.content,
          ...(proposal.action === 'replace' && proposal.id !== undefined ? { replaces: proposal.id } : {}),
          sessionId: proposal.provenance.sessionId,
          autoApprove: target.autoApprove,
        })
      if (!result.ok) {
        deps.warn?.(`self-learning: a note for agent "${target.agentId}" was not kept: ${result.message}`)
        return undefined
      }
      const { note } = result
      if (result.action === 'unchanged') return { id: note.id, status: note.status }
      deps.emit?.(proposal.provenance.sessionId, { type: 'agent.session.learning.proposed', session_id: proposal.provenance.sessionId, agent_id: target.agentId, kind: 'note', preview: preview(note.content), status: note.status })
      return { id: note.id, status: note.status }
    },
  }

  /**
   * The fork's read tools never see another owner's or agent's rows. A body is
   * read from the staged SKILL.md only after the row has been matched here; the
   * model supplies a name, never a path.
   */
  const reviewRead: LearningReviewRead = {
    recall: createAgentryRecallSource(() => deps.installDeps().store, scope => (scope.principal.kind === 'owner' ? asOwner(scope.principal.id, 'principal') : undefined)),
    async list(principal, agent) {
      const owner = principal.kind === 'owner' ? asOwner(principal.id, 'principal') : undefined
      if (owner === undefined || agent === undefined) return { skills: [], notes: [] }
      const store = deps.installDeps().store
      const skills = (await store.skills.list(owner, { scope: 'agent', agentId: agent.agentId })).map(row => ({
        name: row.name,
        description: row.description,
        status: row.status,
        usedCount: row.used_count ?? 0,
      }))
      const notes = (await store.agentNotes.list(owner, agent.agentId)).map(note => ({
        id: note.id,
        kind: note.kind,
        content: note.content,
        status: note.status,
      }))
      return { skills, notes }
    },
    async viewSkill(principal, agent, name) {
      const owner = principal.kind === 'owner' ? asOwner(principal.id, 'principal') : undefined
      if (owner === undefined || agent === undefined) return undefined
      const depsForRead = deps.installDeps()
      const row = (await depsForRead.store.skills.list(owner, { scope: 'agent', agentId: agent.agentId }))
        .find(skill => skill.name === name)
      if (row === undefined) return undefined
      const text = await readFile(join(skillDir(depsForRead.root, row), 'SKILL.md'), 'utf8')
      return {
        name: row.name,
        description: row.description,
        body: skillBody(text),
        locked: row.locked ?? false,
        ...(row.pending_patch === undefined ? {} : { pendingPatch: row.pending_patch }),
      }
    },
  }

  function refusalOf(value: StageProposal): QuarantineRecord | undefined {
    if ('quarantined' in value) return value.quarantined
    if ('proposal' in value && 'reasons' in value) return value as QuarantineRecord
    return undefined
  }

  function ownerOf(principal: LearningPrincipal): OwnerId {
    if (principal.kind !== 'owner') throw new Error('self-learning: the API backend needs an owner principal')
    return asOwner(principal.id, 'principal')
  }

  async function skillsOf(owner: OwnerId, agentId: string): Promise<SkillRow[]> {
    return (await deps.installDeps().store.skills.list(owner, { scope: 'agent', agentId }))
      .filter(row => row.source === 'chat')
  }

  async function rowNamed(principal: LearningPrincipal, agent: AgentLearningTarget | undefined, name: string) {
    if (agent === undefined) return undefined
    const owner = ownerOf(principal)
    return (await skillsOf(owner, agent.agentId)).find(row => row.name === name)
  }

  /**
   * The API implementation of the plugin's storage surface. Every method takes
   * the owner from the plugin's identity and the agent from its lookup; a model
   * supplies only names and ids, never an owner or a path.
   */
  const backend: LearningBackend = {
    mode: 'agentry',

    async list(principal, agent) {
      const owner = ownerOf(principal)
      if (agent === undefined) return { skills: [], notes: [] }
      const store = deps.installDeps().store
      const skills = (await skillsOf(owner, agent.agentId)).map(row => ({
        name: row.name,
        description: row.description,
        status: row.status,
        usedCount: row.used_count ?? 0,
      }))
      const notes = (await store.agentNotes.list(owner, agent.agentId)).map(note => ({
        id: note.id, kind: note.kind, content: note.content, status: note.status,
      }))
      return { skills, notes }
    },

    async viewSkill(principal, agent, name) {
      const row = await rowNamed(principal, agent, name)
      if (row === undefined) return undefined
      const install = deps.installDeps()
      const text = await readFile(join(skillDir(install.root, row), 'SKILL.md'), 'utf8').catch(() => '')
      const view: LearningSkillView = {
        name: row.name,
        description: row.description,
        body: skillBody(text).trimEnd(),
        status: row.status,
        usedCount: row.used_count ?? 0,
        locked: row.locked ?? false,
        pinned: row.pinned ?? false,
        ...(row.pending_patch === undefined ? {} : { pendingPatch: row.pending_patch }),
        location: skillDir(install.root, row),
      }
      return view
    },

    async stage(principal, proposal, target) {
      const refusal = refusalOf(proposal)
      if (refusal !== undefined) {
        return refuse(principal, refusal.proposal as SkillProposal, refusal.reasons.join('; '), target?.agentId)
      }
      if (!('name' in proposal)) throw new Error('self-learning: no stageable skill proposal')
      return sink.stage(principal, proposal, target)
    },

    async stageNote(principal, proposal, target) {
      return notes.stage(principal, proposal, target)
    },

    async reject(principal, proposal, reason) {
      return refuse(principal, proposal, reason, principal.agentId)
    },

    async approvePatch(principal, agent, name, body) {
      const row = await rowNamed(principal, agent, name)
      if (row === undefined) return undefined
      if (row.locked === true) throw new Error(`self-learning: learned skill "${name}" is locked; unlock it before approving a patch`)
      const chosen = body ?? row.pending_patch?.body
      if (chosen === undefined) return backend.viewSkill(principal, agent, name)
      const owner = ownerOf(principal)
      const install = deps.installDeps()
      const updated = await applyLearnedSkillBody(install, owner, row, { body: chosen, description: row.description, source: 'edited' })
      if (updated === undefined) return undefined
      await install.store.skills.update(row.id, owner, { pending_patch: null, updated_at: now() })
      return backend.viewSkill(principal, agent, name)
    },

    async rejectPatch(principal, agent, name) {
      const row = await rowNamed(principal, agent, name)
      if (row === undefined || row.pending_patch === undefined) return false
      await deps.installDeps().store.skills.update(row.id, ownerOf(principal), { pending_patch: null, updated_at: now() })
      return true
    },

    async listVersions(principal, agent, name) {
      const row = await rowNamed(principal, agent, name)
      if (row === undefined) return []
      const versions = await deps.installDeps().store.skillVersions.list(ownerOf(principal), row.id)
      return versions.map((version): SkillVersionView => ({
        id: version.id,
        version: version.version,
        body: version.body,
        description: version.description,
        source: version.source,
        createdAt: new Date(version.created_at * 1000).toISOString(),
      }))
    },

    async rollback(principal, agent, name, version) {
      const row = await rowNamed(principal, agent, name)
      if (row === undefined) return undefined
      if (row.locked === true) throw new Error(`self-learning: learned skill "${name}" is locked; unlock it before rolling it back`)
      const owner = ownerOf(principal)
      const install = deps.installDeps()
      const chosen = await install.store.skillVersions.get(owner, row.id, version)
      if (chosen === undefined) return undefined
      const updated = await applyLearnedSkillBody(install, owner, row, { body: chosen.body, description: chosen.description, source: 'rollback' })
      if (updated === undefined) return undefined
      await install.store.skills.update(row.id, owner, { pending_patch: null, updated_at: now() })
      return backend.viewSkill(principal, agent, name)
    },

    async setFlags(principal, agent, name, flags) {
      const row = await rowNamed(principal, agent, name)
      if (row === undefined) return undefined
      await deps.installDeps().store.skills.update(row.id, ownerOf(principal), {
        ...(flags.locked === undefined ? {} : { locked: flags.locked }),
        ...(flags.pinned === undefined ? {} : { pinned: flags.pinned }),
        updated_at: now(),
      })
      return backend.viewSkill(principal, agent, name)
    },

    async listNotes(principal, agent) {
      if (agent === undefined) return []
      const notes = await deps.installDeps().store.agentNotes.list(ownerOf(principal), agent.agentId)
      return notes.map(note => ({
        id: note.id,
        kind: note.kind,
        content: note.content,
        status: note.status,
        ...(note.replaces === null || note.replaces === undefined ? {} : { replaces: note.replaces }),
        createdAt: new Date(note.created_at * 1000).toISOString(),
        updatedAt: new Date(note.updated_at * 1000).toISOString(),
      }))
    },

    recall: createAgentryRecallSource(() => deps.installDeps().store, scope => (scope.principal.kind === 'owner' ? asOwner(scope.principal.id, 'principal') : undefined)),

    async indexTurn(principal, agent, turn) {
      if (agent === undefined) return
      await deps.installDeps().store.learningData.indexMessages(ownerOf(principal), agent.agentId, turn.sessionId, [
        { role: 'user', text: redactSecrets(turn.user) },
        { role: 'assistant', text: redactSecrets(turn.assistant) },
      ])
    },

    async listLearned(principal, agent) {
      if (agent === undefined) return []
      return (await skillsOf(ownerOf(principal), agent.agentId)).map(row => ({
        name: row.name,
        description: row.description,
        status: row.status,
        usedCount: row.used_count ?? 0,
        pinned: row.pinned ?? false,
        lifecycle: row.lifecycle ?? 'active',
        ...(row.last_used_at == null ? {} : { lastUsedAt: new Date(row.last_used_at * 1000).toISOString() }),
        createdAt: new Date(row.created_at * 1000).toISOString(),
      }))
    },

    async setLifecycle(principal, agent, name, lifecycle, at) {
      const row = await rowNamed(principal, agent, name)
      if (row === undefined) return false
      if (lifecycle === 'archived' && row.pinned === true) return false
      const updated = await deps.installDeps().store.skills.update(row.id, ownerOf(principal), {
        lifecycle,
        updated_at: now(),
        ...(lifecycle === 'active' ? { last_used_at: Math.floor(at.getTime() / 1000) } : {}),
      })
      return updated !== undefined
    },

    async getCurator(principal, agent) {
      if (agent === undefined) return { proposals: 0 }
      const state = await deps.installDeps().store.learningData.getCurator(ownerOf(principal), agent.agentId)
      return { ...(state.last_run_at === null ? {} : { lastRunAt: new Date(state.last_run_at * 1000).toISOString() }), proposals: state.proposals }
    },

    async putCurator(principal, agent, state) {
      if (agent === undefined) return
      await deps.installDeps().store.learningData.putCurator(ownerOf(principal), agent.agentId, {
        last_run_at: Math.floor(Date.parse(state.lastRunAt ?? new Date().toISOString()) / 1000),
        proposals: state.proposals,
      })
    },

    async recordUsage(principal, entry) {
      const owner = ownerOf(principal)
      const row = (await deps.installDeps().store.skills.list(owner, { scope: 'agent' }))
        .find(skill => skill.name === entry.name && skill.source === 'chat')
      if (row === undefined) return
      await deps.installDeps().store.skills.countUse(row.id, owner, Math.floor(Date.parse(entry.at) / 1000) || undefined)
    },

    async memorySnapshot() {
      // The API's memory belongs to one saved agent; `mountAgentNotes` reads it
      // with that agent's id, so the owner-only backend surface stays empty.
      return { version: 0, user: '', agent: '' }
    },
  }

  const ledgerStore = createLedgerLearningStore(() => deps.installDeps().store, deps.reviewed)
  return { identity, agents, sink, notes, reviewRead, backend, ledgerStore, rejected }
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
  const disposeAgents = (ctx as unknown as {
    provide(name: 'learningAgents', value: LearningAgents): () => void
  }).provide('learningAgents', adapter.agents)
  const disposeNotes = (ctx as unknown as {
    provide(name: 'learningNoteSink', value: LearningNoteSink): () => void
  }).provide('learningNoteSink', adapter.notes)
  const disposeReviewRead = (ctx as unknown as {
    provide(name: 'learningReviewRead', value: LearningReviewRead): () => void
  }).provide('learningReviewRead', adapter.reviewRead)
  const disposeBackend = (ctx as unknown as {
    provide(name: 'learningBackend', value: LearningBackend): () => void
  }).provide('learningBackend', adapter.backend)
  const disposeStore = (ctx as unknown as {
    provide(name: 'learningStore', value: LearningStore): () => void
  }).provide('learningStore', adapter.ledgerStore)
  return () => {
    disposeIdentity()
    disposeSink()
    disposeAgents()
    disposeNotes()
    disposeReviewRead()
    disposeBackend()
    disposeStore()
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
