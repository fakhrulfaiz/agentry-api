/**
 * `/agents/learning` and `/agents/{agent_id}/learning...`: what a saved agent
 * has learned from chats, for the owner to review, edit and forget. Every
 * route is owner-scoped; another owner's agent, note or skill answers 404.
 *
 * Learned skills are ordinary rows of the `skills` table (`scope: 'agent'`,
 * `source: 'chat'`); notes live in `agent_notes` (`store.agentNotes`).
 */

import { randomUUID } from 'node:crypto'
import { mkdir, readFile, rename, rm } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { OwnerId } from '../auth/authenticator.ts'
import { json, notFound, readBody, routeParam } from '../http.ts'
import { learningOf, NOTE_LIMITS, usageText, type AgentLearning, type NoteKind } from '../learning-settings.ts'
import { usedChars } from '../learning-notes.ts'
import { archiveMergeSources } from '../self-learning-adapter.ts'
import { createAgentryRecallSource } from '../self-learning-recall.ts'
import { runSessionSearch } from 'dsh-self-learning'
import { buildLearnPrompt } from 'dsh-self-learning'
import { skillDir } from '../skills/disk.ts'
import { activateSkill, deleteSkill, editSkill, toWireInstalled, type InstallDeps } from '../skills/install.ts'
import { applyLearnedSkillBody, recordSkillVersion } from '../skills/learned.ts'
import { skillBody, SkillInvalidError } from '../skills/package.ts'
import { answerInstallError } from '../skills/routes.ts'
import type { AgentNoteKind, AgentNoteRow, SkillPatch, SkillRow, SkillVersionRow, SkillVersionSource, Store } from '../store/store.ts'
import { learningTrouble } from '../usage/learning-trouble.ts'
import type { Route } from './types.ts'

/** A note as the API shows it. */
export interface WireNote {
  id: string
  kind: AgentNoteKind
  content: string
  status: AgentNoteRow['status']
  source_session_id: string | null
  /** The active note approving this one replaces, or null. */
  replaces: string | null
  created_at: number
  updated_at: number
}

/** A learned skill as the API shows it (the body is the `SKILL.md` text after its frontmatter). */
export interface WireLearnedSkill {
  id: string
  name: string
  description: string
  body: string
  status: SkillRow['status']
  source_session_id: string | null
  used_count: number
  /** A reviewed correction waiting beside the applied body. */
  pending_patch?: SkillPatch
  /** A locked skill accepts no patch proposal, patch approval or rollback. */
  locked: boolean
  /** A pinned skill is never archived by the curator. */
  pinned: boolean
  /** `stale` after 14 days unused, `archived` after 30; archived skills are never loaded. */
  lifecycle: 'active' | 'stale' | 'archived'
  /** When the skill was last loaded into a chat, or null. */
  last_used_at: number | null
  created_at: number
  updated_at: number
}

/** One applied version of a learned skill; history is append-only. */
export interface WireSkillVersion {
  id: string
  version: number
  body: string
  description: string
  source: SkillVersionSource
  created_at: number
}

/** What the routes need from the gateway. */
export interface LearningDeps {
  store: () => Store
  installDeps: () => InstallDeps
  /** Whether the self-learning plugin is loaded and switched on for this server. */
  available: () => boolean
  /** Start a chat of this agent that carries out a `/learn` request; resolves to its session id. */
  /** The per-owner review limits in force, when the plugin is loaded. */
  limits?: () => { reviewsPerDay: number; reviewTokensPerMonth: number } | undefined
  startLearn?: (owner: OwnerId, agentId: string, prompt: string) => Promise<string>
}

const NOTE_KINDS: readonly string[] = ['user', 'work']
const SKILL_FLAG_KEYS: readonly string[] = ['locked', 'pinned']

const now = (): number => Math.floor(Date.now() / 1000)

/** @returns the note on the wire (no owner or agent id). */
export function wireNote(row: AgentNoteRow): WireNote {
  return { id: row.id, kind: row.kind, content: row.content, status: row.status, source_session_id: row.source_session_id, replaces: row.replaces ?? null, created_at: row.created_at, updated_at: row.updated_at }
}

function invalid(res: ServerResponse, message: string): void {
  json(res, 400, { error: { type: 'invalid_request_error', message, code: 'bad_request' } })
}

function conflict(res: ServerResponse, code: string, message: string): void {
  json(res, 409, { error: { type: 'invalid_request_error', message, code } })
}

/** The learning routes. */
export class LearningApi {
  constructor(private readonly deps: LearningDeps) {}

  /** @returns routes to place before `/agents/:agent_id`. */
  routes(): Route[] {
    return [
      { method: 'GET', pattern: '/agents/learning', handler: (_req, res) => Promise.resolve(void json(res, 200, { available: this.deps.available() })) },
      { method: 'GET', pattern: '/agents/:agent_id/learning', handler: (_req, res, _url, params, p) => this.get(res, params, p.owner) },
      { method: 'GET', pattern: '/agents/:agent_id/learning/activity', handler: (_req, res, url, params, p) => this.activity(res, url, params, p.owner) },
      { method: 'GET', pattern: '/agents/learning/usage', handler: (_req, res, _url, _params, p) => this.usage(res, p.owner) },
      { method: 'POST', pattern: '/agents/:agent_id/learning/learn', handler: (req, res, _url, params, p) => this.learn(req, res, params, p.owner) },
      { method: 'GET', pattern: '/agents/:agent_id/learning/search', handler: (_req, res, url, params, p) => this.search(res, url, params, p.owner) },
      { method: 'POST', pattern: '/agents/:agent_id/learning/skills/:skill_id/restore', handler: (_req, res, _url, params, p) => this.restoreSkill(res, params, p.owner) },
      { method: 'DELETE', pattern: '/agents/:agent_id/learning', handler: (_req, res, _url, params, p) => this.forgetAll(res, params, p.owner) },
      { method: 'POST', pattern: '/agents/:agent_id/learning/notes', handler: (req, res, _url, params, p) => this.createNote(req, res, params, p.owner) },
      { method: 'PATCH', pattern: '/agents/:agent_id/learning/notes/:note_id', handler: (req, res, _url, params, p) => this.updateNote(req, res, params, p.owner) },
      { method: 'DELETE', pattern: '/agents/:agent_id/learning/notes/:note_id', handler: (_req, res, _url, params, p) => this.deleteNote(res, params, p.owner) },
      { method: 'POST', pattern: '/agents/:agent_id/learning/skills/:skill_id/approve', handler: (req, res, _url, params, p) => this.approveSkill(req, res, params, p.owner) },
      { method: 'POST', pattern: '/agents/:agent_id/learning/skills/:skill_id/patch/approve', handler: (req, res, _url, params, p) => this.approvePatch(req, res, params, p.owner) },
      { method: 'DELETE', pattern: '/agents/:agent_id/learning/skills/:skill_id/patch', handler: (_req, res, _url, params, p) => this.rejectPatch(res, params, p.owner) },
      { method: 'GET', pattern: '/agents/:agent_id/learning/skills/:skill_id/versions', handler: (_req, res, _url, params, p) => this.listVersions(res, params, p.owner) },
      { method: 'POST', pattern: '/agents/:agent_id/learning/skills/:skill_id/rollback', handler: (req, res, _url, params, p) => this.rollbackSkill(req, res, params, p.owner) },
      { method: 'PATCH', pattern: '/agents/:agent_id/learning/skills/:skill_id', handler: (req, res, _url, params, p) => this.updateSkillFlags(req, res, params, p.owner) },
      { method: 'POST', pattern: '/agents/:agent_id/learning/skills/:skill_id/move-to-library', handler: (_req, res, _url, params, p) => this.moveSkill(res, params, p.owner) },
      { method: 'DELETE', pattern: '/agents/:agent_id/learning/skills/:skill_id', handler: (_req, res, _url, params, p) => this.deleteLearnedSkill(res, params, p.owner) },
    ]
  }

  /** The owner's saved agent, or a 404 answer and `undefined` (built-in agents are not saved agents). */
  private async agentOf(res: ServerResponse, params: Record<string, string>, owner: OwnerId): Promise<{ id: string; learning: AgentLearning } | undefined> {
    const id = routeParam(params, 'agent_id')
    const agent = await this.deps.store().agents.get(owner, id)
    if (agent === undefined) {
      notFound(res, `Agent "${id}" not found`)
      return undefined
    }
    return { id, learning: learningOf(agent) }
  }

  /** The agent's learned skill (`source: 'chat'`, agent scope), or a 404 answer and `undefined`. */
  private async skillOf(res: ServerResponse, agentId: string, skillId: string, owner: OwnerId): Promise<SkillRow | undefined> {
    const row = await this.deps.store().skills.get(skillId, owner)
    if (row === undefined || row.scope !== 'agent' || row.agent_id !== agentId || row.source !== 'chat') {
      notFound(res, `Skill "${skillId}" not found`)
      return undefined
    }
    return row
  }

  private async wireSkill(row: SkillRow): Promise<WireLearnedSkill> {
    const text = await readFile(join(skillDir(this.deps.installDeps().root, row), 'SKILL.md'), 'utf8').catch(() => '')
    return {
      id: row.id,
      name: row.name,
      description: row.description,
      body: skillBody(text).trimEnd(),
      status: row.status,
      source_session_id: row.source_session_id ?? null,
      used_count: row.used_count ?? 0,
      ...(row.pending_patch === undefined ? {} : { pending_patch: row.pending_patch }),
      locked: row.locked ?? false,
      pinned: row.pinned ?? false,
      lifecycle: row.lifecycle ?? 'active',
      last_used_at: row.last_used_at ?? null,
      created_at: row.created_at,
      updated_at: row.updated_at,
    }
  }

  /** @returns an applied version on the wire; ids are stable history records. */
  private wireVersion(row: SkillVersionRow): WireSkillVersion {
    return { id: row.id, version: row.version, body: row.body, description: row.description, source: row.source, created_at: row.created_at }
  }

  /**
   * Write the new body and append its history in one step; a reviewed patch is
   * cleared only after the new version exists.
   */
  private async applyVersion(
    owner: OwnerId,
    row: SkillRow,
    input: { body: string; description: string; source: SkillVersionSource },
    clearPatch: boolean,
  ): Promise<SkillRow | undefined> {
    const deps = this.deps.installDeps()
    const updated = await applyLearnedSkillBody(deps, owner, row, input)
    if (updated === undefined) return undefined
    if (!clearPatch) return updated
    return await deps.store.skills.update(row.id, owner, { pending_patch: null, updated_at: now() }) ?? updated
  }

  private async learnedSkills(owner: OwnerId, agentId: string): Promise<SkillRow[]> {
    return (await this.deps.store().skills.list(owner, { scope: 'agent', agentId })).filter(row => row.source === 'chat')
  }

  private async get(res: ServerResponse, params: Record<string, string>, owner: OwnerId): Promise<void> {
    const agent = await this.agentOf(res, params, owner)
    if (agent === undefined) return
    const notes = await this.deps.store().agentNotes.list(owner, agent.id)
    const learned = (await this.learnedSkills(owner, agent.id)).sort((a, b) => b.created_at - a.created_at || (a.id < b.id ? 1 : -1))
    const skills = learned.filter(row => row.lifecycle !== 'archived')
    const archived = learned.filter(row => row.lifecycle === 'archived')
    const curator = await this.deps.store().learningData.getCurator(owner, agent.id)
    json(res, 200, {
      object: 'agent.learning',
      agent_id: agent.id,
      settings: agent.learning,
      notes: notes.map(wireNote),
      note_limits: NOTE_LIMITS,
      trouble: await learningTrouble(this.deps.store().learningLedger, owner, agent.id),
      skills: await Promise.all(skills.map(row => this.wireSkill(row))),
      archived: await Promise.all(archived.map(row => this.wireSkill(row))),
      curator: { last_run_at: curator.last_run_at, proposals: curator.proposals },
    })
  }

  /** @returns an error message for note text that is not a non-empty string within its kind's total. */
  private contentError(content: unknown, kind: NoteKind): string | undefined {
    if (typeof content !== 'string' || content.trim() === '') return 'content must be a non-empty string'
    if (content.trim().length > NOTE_LIMITS[kind]) return `a ${kind} note may be at most ${NOTE_LIMITS[kind].toLocaleString('en-US')} characters`
    return undefined
  }

  /** Whether `extra` more characters fit in the agent's active notes of `kind`, leaving out the notes in `except`. */
  private async fits(owner: OwnerId, agentId: string, kind: NoteKind, extra: number, except: readonly string[] = []): Promise<{ ok: boolean; used: number }> {
    const used = usedChars(await this.deps.store().agentNotes.list(owner, agentId, { status: 'active' }), kind, except)
    return { ok: used + extra <= NOTE_LIMITS[kind], used }
  }

  private memoryFull(res: ServerResponse, kind: NoteKind, used: number): void {
    json(res, 409, { error: { type: 'invalid_request_error', message: `The agent's ${kind} notes are full (${usageText(used, kind)} characters); replace or remove a note first`, code: 'memory_full' } })
  }

  private async createNote(req: IncomingMessage, res: ServerResponse, params: Record<string, string>, owner: OwnerId): Promise<void> {
    const agent = await this.agentOf(res, params, owner)
    if (agent === undefined) return
    const body = await readBody(req)
    if (typeof body['kind'] !== 'string' || !NOTE_KINDS.includes(body['kind'])) return invalid(res, 'kind must be "user" or "work"')
    const kind = body['kind'] as NoteKind
    const error = this.contentError(body['content'], kind)
    if (error !== undefined) return invalid(res, error)
    const content = (body['content'] as string).trim()
    const room = await this.fits(owner, agent.id, kind, content.length)
    if (!room.ok) return this.memoryFull(res, kind, room.used)
    const at = now()
    const row: AgentNoteRow = { id: `note_${randomUUID().replaceAll('-', '')}`, owner, agent_id: agent.id, kind, content, status: 'active', source_session_id: null, replaces: null, created_at: at, updated_at: at }
    await this.deps.store().agentNotes.insert(row)
    json(res, 201, wireNote(row))
  }

  private async updateNote(req: IncomingMessage, res: ServerResponse, params: Record<string, string>, owner: OwnerId): Promise<void> {
    const agent = await this.agentOf(res, params, owner)
    if (agent === undefined) return
    const store = this.deps.store()
    const noteId = routeParam(params, 'note_id')
    const row = await store.agentNotes.get(owner, agent.id, noteId)
    if (row === undefined) return notFound(res, `Note "${noteId}" not found`)
    const body = await readBody(req)
    if (body['status'] !== undefined && body['status'] !== 'active') return invalid(res, 'status can only be set to "active"')
    if (body['content'] !== undefined) {
      const error = this.contentError(body['content'], row.kind)
      if (error !== undefined) return invalid(res, error)
    }
    const content = typeof body['content'] === 'string' ? body['content'].trim() : row.content
    const status = body['status'] === 'active' ? 'active' : row.status
    // Approving a replacement swaps it for the note it replaces, so that one's room is free.
    const replaced = row.replaces != null && (await store.agentNotes.get(owner, agent.id, row.replaces)) !== undefined ? row.replaces : undefined
    if (status === 'active') {
      const room = await this.fits(owner, agent.id, row.kind, content.length, [row.id, ...(replaced === undefined ? [] : [replaced])])
      if (!room.ok) return this.memoryFull(res, row.kind, room.used)
    }
    const updated = await store.agentNotes.update(owner, agent.id, row.id, { content, status, updated_at: now(), ...(status === 'active' && row.replaces != null ? { replaces: null } : {}) })
    if (updated === undefined) return notFound(res, `Note "${noteId}" not found`)
    if (status === 'active' && replaced !== undefined) await store.agentNotes.delete(owner, agent.id, replaced)
    json(res, 200, wireNote(updated))
  }

  private async deleteNote(res: ServerResponse, params: Record<string, string>, owner: OwnerId): Promise<void> {
    const agent = await this.agentOf(res, params, owner)
    if (agent === undefined) return
    const noteId = routeParam(params, 'note_id')
    if (!await this.deps.store().agentNotes.delete(owner, agent.id, noteId)) return notFound(res, `Note "${noteId}" not found`)
    json(res, 200, { id: noteId, deleted: true })
  }

  private async approveSkill(req: IncomingMessage, res: ServerResponse, params: Record<string, string>, owner: OwnerId): Promise<void> {
    const agent = await this.agentOf(res, params, owner)
    if (agent === undefined) return
    const row = await this.skillOf(res, agent.id, routeParam(params, 'skill_id'), owner)
    if (row === undefined) return
    const body = await readBody(req)
    if ((body['body'] !== undefined && typeof body['body'] !== 'string') || (body['description'] !== undefined && typeof body['description'] !== 'string')) {
      return invalid(res, 'body and description must be strings')
    }
    if ((typeof body['body'] === 'string' && body['body'].trim() === '') || (typeof body['description'] === 'string' && body['description'].trim() === '')) {
      return invalid(res, 'body and description must not be empty')
    }
    const deps = this.deps.installDeps()
    try {
      if (body['body'] !== undefined || body['description'] !== undefined) {
        const edit: { description?: string; body?: string } = {}
        if (typeof body['description'] === 'string') edit.description = body['description']
        if (typeof body['body'] === 'string') edit.body = body['body']
        await editSkill(deps, owner, row.id, edit)
      }
      const approved = await activateSkill(deps, owner, row.id)
      if (approved === undefined) return notFound(res, `Skill "${row.id}" not found`)
      if (row.merge_sources != null && row.merge_sources.length > 0) {
        await archiveMergeSources(this.deps.store(), owner, agent.id, row.merge_sources, new Date())
        await this.deps.store().skills.update(row.id, owner, { merge_sources: null })
      }
      const wire = await this.wireSkill(approved)
      // The first approval is the version the agent learned, even when the owner edited it here.
      if ((await this.deps.store().skillVersions.list(owner, row.id)).length === 0) {
        await recordSkillVersion(this.deps.store(), owner, approved, { body: wire.body, description: approved.description, source: 'learned' })
      }
      json(res, 200, wire)
    } catch (error) {
      if (error instanceof SkillInvalidError && answerInstallError(res, error)) return
      throw error
    }
  }

  private async approvePatch(req: IncomingMessage, res: ServerResponse, params: Record<string, string>, owner: OwnerId): Promise<void> {
    const agent = await this.agentOf(res, params, owner)
    if (agent === undefined) return
    const row = await this.skillOf(res, agent.id, routeParam(params, 'skill_id'), owner)
    if (row === undefined) return
    if (row.locked === true) return conflict(res, 'skill_locked', 'This learned skill is locked; unlock it before approving a patch')
    if (row.pending_patch === undefined) return conflict(res, 'no_patch_pending', 'This learned skill has no patch waiting for review')
    const body = await readBody(req)
    if (Object.keys(body).some(key => key !== 'body')) return invalid(res, 'only body may be edited when approving a patch')
    if (body['body'] !== undefined && typeof body['body'] !== 'string') return invalid(res, 'body must be a string')
    if (typeof body['body'] === 'string' && body['body'].trim() === '') return invalid(res, 'body must not be empty')
    const chosen = typeof body['body'] === 'string' ? body['body'] : row.pending_patch.body
    try {
      const updated = await this.applyVersion(owner, row, { body: chosen, description: row.description, source: 'edited' }, true)
      if (updated === undefined) return notFound(res, `Skill "${row.id}" not found`)
      json(res, 200, await this.wireSkill(updated))
    } catch (error) {
      if (error instanceof SkillInvalidError && answerInstallError(res, error)) return
      throw error
    }
  }

  private async rejectPatch(res: ServerResponse, params: Record<string, string>, owner: OwnerId): Promise<void> {
    const agent = await this.agentOf(res, params, owner)
    if (agent === undefined) return
    const row = await this.skillOf(res, agent.id, routeParam(params, 'skill_id'), owner)
    if (row === undefined) return
    if (row.pending_patch === undefined) return conflict(res, 'no_patch_pending', 'This learned skill has no patch waiting for review')
    const updated = await this.deps.store().skills.update(row.id, owner, { pending_patch: null, updated_at: now() })
    if (updated === undefined) return notFound(res, `Skill "${row.id}" not found`)
    json(res, 200, { id: row.id, patch_rejected: true })
  }

  private async listVersions(res: ServerResponse, params: Record<string, string>, owner: OwnerId): Promise<void> {
    const agent = await this.agentOf(res, params, owner)
    if (agent === undefined) return
    const row = await this.skillOf(res, agent.id, routeParam(params, 'skill_id'), owner)
    if (row === undefined) return
    const versions = await this.deps.store().skillVersions.list(owner, row.id)
    json(res, 200, { object: 'list', data: versions.map(version => this.wireVersion(version)) })
  }

  private async rollbackSkill(req: IncomingMessage, res: ServerResponse, params: Record<string, string>, owner: OwnerId): Promise<void> {
    const agent = await this.agentOf(res, params, owner)
    if (agent === undefined) return
    const row = await this.skillOf(res, agent.id, routeParam(params, 'skill_id'), owner)
    if (row === undefined) return
    if (row.locked === true) return conflict(res, 'skill_locked', 'This learned skill is locked; unlock it before rolling it back')
    const body = await readBody(req)
    if (Object.keys(body).some(key => key !== 'version')) return invalid(res, 'only version is accepted')
    const version = body['version']
    if (typeof version !== 'number' || !Number.isInteger(version) || version <= 0) return invalid(res, 'version must be a positive integer')
    const target = await this.deps.store().skillVersions.get(owner, row.id, version)
    if (target === undefined) return notFound(res, `Version ${String(version)} of skill "${row.id}" not found`)
    try {
      const updated = await this.applyVersion(owner, row, { body: target.body, description: target.description, source: 'rollback' }, true)
      if (updated === undefined) return notFound(res, `Skill "${row.id}" not found`)
      json(res, 200, await this.wireSkill(updated))
    } catch (error) {
      if (error instanceof SkillInvalidError && answerInstallError(res, error)) return
      throw error
    }
  }

  private async updateSkillFlags(req: IncomingMessage, res: ServerResponse, params: Record<string, string>, owner: OwnerId): Promise<void> {
    const agent = await this.agentOf(res, params, owner)
    if (agent === undefined) return
    const row = await this.skillOf(res, agent.id, routeParam(params, 'skill_id'), owner)
    if (row === undefined) return
    const body = await readBody(req)
    const keys = Object.keys(body)
    if (keys.length === 0 || keys.some(key => !SKILL_FLAG_KEYS.includes(key)) || keys.some(key => typeof body[key] !== 'boolean')) {
      return invalid(res, 'send at least one of locked or pinned as a boolean')
    }
    const flags: { locked?: boolean; pinned?: boolean } = {}
    if (typeof body['locked'] === 'boolean') flags.locked = body['locked']
    if (typeof body['pinned'] === 'boolean') flags.pinned = body['pinned']
    const updated = await this.deps.store().skills.update(row.id, owner, { ...flags, updated_at: now() })
    if (updated === undefined) return notFound(res, `Skill "${row.id}" not found`)
    json(res, 200, await this.wireSkill(updated))
  }

  private async deleteLearnedSkill(res: ServerResponse, params: Record<string, string>, owner: OwnerId): Promise<void> {
    const agent = await this.agentOf(res, params, owner)
    if (agent === undefined) return
    const row = await this.skillOf(res, agent.id, routeParam(params, 'skill_id'), owner)
    if (row === undefined) return
    await deleteSkill(this.deps.installDeps(), owner, row.id)
    json(res, 200, { id: row.id, deleted: true })
  }

  private async moveSkill(res: ServerResponse, params: Record<string, string>, owner: OwnerId): Promise<void> {
    const agent = await this.agentOf(res, params, owner)
    if (agent === undefined) return
    const row = await this.skillOf(res, agent.id, routeParam(params, 'skill_id'), owner)
    if (row === undefined) return
    const deps = this.deps.installDeps()
    const from = skillDir(deps.root, row)
    const to = skillDir(deps.root, { ...row, scope: 'library', agent_id: null })
    await mkdir(dirname(to), { recursive: true })
    await rm(to, { recursive: true, force: true })
    await rename(from, to)
    const moved = await deps.store.skills.update(row.id, owner, { scope: 'library', agent_id: null, updated_at: now() })
    if (moved === undefined) return notFound(res, `Skill "${row.id}" not found`)
    deps.invalidate(owner)
    // The row says `library`; it reads like any library skill from here on.
    json(res, 200, toWireInstalled(moved, []))
  }

  /** Put an archived learned skill back in use; its idle clock restarts. */
  private async restoreSkill(res: ServerResponse, params: Record<string, string>, owner: OwnerId): Promise<void> {
    const agent = await this.agentOf(res, params, owner)
    if (agent === undefined) return
    const row = await this.skillOf(res, agent.id, routeParam(params, 'skill_id'), owner)
    if (row === undefined) return
    const restored = await this.deps.store().skills.update(row.id, owner, { lifecycle: 'active', last_used_at: now(), updated_at: now() })
    if (restored === undefined) return notFound(res, `Skill "${row.id}" not found`)
    json(res, 200, await this.wireSkill(restored))
  }

  /** `GET .../learning/search?q=`: the agent's own `session_search`, for clients (owner + agent only). */
  /** `GET .../learning/activity?limit=`: the latest reviews of this agent from the audit ledger (owner + agent only). */
  private async activity(res: ServerResponse, url: URL, params: Record<string, string>, owner: OwnerId): Promise<void> {
    const agent = await this.agentOf(res, params, owner)
    if (agent === undefined) return
    const asked = Number(url.searchParams.get('limit') ?? 20)
    const limit = Number.isFinite(asked) ? Math.min(100, Math.max(1, Math.floor(asked))) : 20
    const rows = await this.deps.store().learningLedger.listAudit(owner, agent.id, 'review-decision', limit)
    const text = (value: unknown): string | undefined => (typeof value === 'string' ? value : undefined)
    const count = (value: unknown): number => (typeof value === 'number' && Number.isFinite(value) ? value : 0)
    const data = rows.map(({ at, detail }) => {
      const d = (detail ?? {}) as Record<string, unknown>
      const decision = (d['decision'] ?? {}) as Record<string, unknown>
      const reason = text(decision['reason'])
      return {
        at: new Date(at * 1000).toISOString(),
        session_id: text(d['sessionId']) ?? '',
        ...(text(d['trigger']) === undefined ? {} : { trigger: text(d['trigger']) }),
        outcome: d['outcome'] === 'failed' ? 'failed' : 'decision',
        decision: { kind: text(decision['kind']) ?? 'none', ...(reason === undefined ? {} : { reason }) },
        proposals: count(d['proposals']),
        tools: Array.isArray(d['tools']) ? d['tools'].filter((t): t is string => typeof t === 'string') : [],
        input_tokens: count(d['inputTokens']),
        output_tokens: count(d['outputTokens']),
        duration_ms: count(d['durationMs']),
      }
    })
    json(res, 200, { object: 'agent.learning.activity', agent_id: agent.id, data })
  }

  /** This month's reviews and tokens per agent, and the owner's limits. */
  private async usage(res: ServerResponse, owner: OwnerId): Promise<void> {
    const at = new Date()
    const dayStart = Math.floor(Date.UTC(at.getUTCFullYear(), at.getUTCMonth(), at.getUTCDate()) / 1000)
    const monthStart = Math.floor(Date.UTC(at.getUTCFullYear(), at.getUTCMonth(), 1) / 1000)
    const ledger = this.deps.store().learningLedger
    const [totals, byAgent] = await Promise.all([ledger.reviewTotals(owner, dayStart, monthStart), ledger.reviewsByAgent(owner, monthStart)])
    const limits = this.deps.limits?.()
    json(res, 200, {
      object: 'agent.learning.usage',
      month: at.toISOString().slice(0, 7),
      reviews_today: totals.day_reviews,
      reviews: totals.month_reviews,
      tokens: totals.month_tokens,
      ...(limits === undefined ? {} : { limits: { reviews_per_day: limits.reviewsPerDay, review_tokens_per_month: limits.reviewTokensPerMonth } }),
      agents: byAgent.map(row => ({ agent_id: row.agent_id, reviews: row.reviews, input_tokens: row.input_tokens, output_tokens: row.output_tokens })),
    })
  }

  /** `/learn`: start a chat of this agent that reads the source and saves one skill for review. */
  private async learn(req: IncomingMessage, res: ServerResponse, params: Record<string, string>, owner: OwnerId): Promise<void> {
    const agent = await this.agentOf(res, params, owner)
    if (agent === undefined) return
    const body = await readBody(req) as { source?: unknown }
    const source = typeof body.source === 'string' ? body.source.trim() : ''
    if (source.length > 20_000) return invalid(res, '`source` must be at most 20,000 characters')
    if (!agent.learning.enabled) return conflict(res, 'learning_disabled', 'This agent does not learn; switch learning on first')
    if (!this.deps.available() || this.deps.startLearn === undefined) return conflict(res, 'learning_unavailable', 'Self-learning is not switched on for this server')
    const sessionId = await this.deps.startLearn(owner, agent.id, buildLearnPrompt(source))
    json(res, 202, { object: 'agent.learning.learn', agent_id: agent.id, session_id: sessionId })
  }

  private async search(res: ServerResponse, url: URL, params: Record<string, string>, owner: OwnerId): Promise<void> {
    const agent = await this.agentOf(res, params, owner)
    if (agent === undefined) return
    const query = url.searchParams
    const num = (name: string): number | undefined => {
      const value = query.get(name)
      return value === null || value.trim() === '' || !Number.isFinite(Number(value)) ? undefined : Number(value)
    }
    const source = createAgentryRecallSource(() => this.deps.store(), () => owner)
    const result = await runSessionSearch(source, { principal: { kind: 'owner', id: owner }, agent: { agentId: agent.id, memory: false, autoApprove: false } }, {
      query: query.get('q') ?? '',
      limit: num('limit'),
      session_id: query.get('session_id') ?? undefined,
      around: num('around'),
      read: query.get('read') ?? undefined,
    })
    if (result['ok'] !== true) return invalid(res, String(result['message'] ?? 'bad search'))
    json(res, 200, { object: 'agent.learning.search', agent_id: agent.id, ...result })
  }

  private async forgetAll(res: ServerResponse, params: Record<string, string>, owner: OwnerId): Promise<void> {
    const agent = await this.agentOf(res, params, owner)
    if (agent === undefined) return
    const notes = await this.deps.store().agentNotes.deleteAll(owner, agent.id)
    await this.deps.store().learningData.deleteAgent(owner, agent.id)
    await this.deps.store().learningLedger.deleteAgent(owner, agent.id)
    const skills = await this.learnedSkills(owner, agent.id)
    for (const row of skills) await deleteSkill(this.deps.installDeps(), owner, row.id)
    json(res, 200, { deleted: { notes, skills: skills.length } })
  }
}
