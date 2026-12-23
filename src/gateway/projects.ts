/**
 * Projects CRUD routes.
 *
 * Moved out of `gateway.ts` unchanged; `host` is the gateway's closures (`GatewayHost`).
 */

import type { IncomingMessage, ServerResponse } from 'node:http'
import type {} from '@deepseek-ai/dsh-agent-default-model'
import type {} from '@deepseek-ai/dsh-tools'
import type {} from '@deepseek-ai/dsh-llm'
import { AgentsApiRequestError } from '../errors.ts'
import { badRequest, json, listQuery, notFound, readBody, routeParam, writeRequestError } from '../http.ts'
import { createProject, parseProjectInput, updateProject } from '../projects.ts'
import type { OAIProject } from '../types.ts'
import type { OwnerId } from '../auth/authenticator.ts'
import type { GatewayHost } from './host.ts'

/** Projects CRUD routes. */
export class ProjectRoutes {
  constructor(private readonly host: Pick<GatewayHost, 'store' | 'skillInvalidations' | 'changeSettings'>) {}

  /**
   * Archive (or restore) a project's skills with the project, so they stop (or start again) applying to its chats.
   * They stay `project` skills: never moved to the library.
   */
  private async setSkillsArchived(owner: OwnerId, projectId: string, archived: boolean): Promise<void> {
    const rows = await this.host.store.skills.list(owner, { scope: 'project', projectId })
    const at = Math.floor(Date.now() / 1000)
    for (const row of rows) {
      if ((row.lifecycle === 'archived') === archived) continue
      await this.host.store.skills.update(row.id, owner, { lifecycle: archived ? 'archived' : 'active', updated_at: at })
    }
    if (rows.length > 0) this.host.skillInvalidations.invalidate(owner)
  }

  /** A project of this owner, or a 404 response when it is missing or foreign. */
  async projectFor(res: ServerResponse, owner: OwnerId, params: Record<string, string>): Promise<OAIProject | undefined> {
    const id = routeParam(params, 'project_id')
    const project = await this.host.store.projects.get(owner, id)
    if (project === undefined) notFound(res, `Project "${id}" not found`)
    return project
  }

  /**
   * A Project a session may attach to: it must belong to the caller and be active.
   * @param owner - calling principal.
   * @param id - project id from a session body.
   * @returns the active Project.
   * @throws AgentsApiRequestError 404 when missing or foreign, 409 `project_archived` when archived.
   */
  async activeProject(owner: OwnerId, id: string): Promise<OAIProject> {
    const project = await this.host.store.projects.get(owner, id)
    if (project === undefined) throw new AgentsApiRequestError(`Project "${id}" not found`, 404, 'resource_not_found')
    if (project.status === 'archived') throw new AgentsApiRequestError(`Project "${id}" is archived; chats cannot be created on or moved into it`, 409, 'project_archived')
    return project
  }

  async createProject(req: IncomingMessage, res: ServerResponse, owner: OwnerId): Promise<void> {
    const parsed = parseProjectInput(await readBody(req), false)
    if ('error' in parsed) {
      badRequest(res, parsed.error)
      return
    }
    json(res, 201, await createProject(this.host.store, owner, parsed.value))
  }

  async listProjects(res: ServerResponse, url: URL, owner: OwnerId): Promise<void> {
    const status = url.searchParams.get('status')
    json(res, 200, await this.host.store.projects.list({
      owner,
      ...listQuery(url),
      ...(status === 'active' || status === 'archived' || status === 'all' ? { status } : {}),
    }))
  }

  async getProject(res: ServerResponse, params: Record<string, string>, owner: OwnerId): Promise<void> {
    const project = await this.projectFor(res, owner, params)
    if (project !== undefined) json(res, 200, project)
  }

  async updateProject(req: IncomingMessage, res: ServerResponse, params: Record<string, string>, owner: OwnerId): Promise<void> {
    const project = await this.projectFor(res, owner, params)
    if (project === undefined) return
    const parsed = parseProjectInput(await readBody(req), true)
    if ('error' in parsed) {
      badRequest(res, parsed.error)
      return
    }
    const updated = await updateProject(this.host.store, owner, project, parsed.value)
    if (updated === undefined) notFound(res, `Project "${project.id}" not found`)
    else json(res, 200, updated)
  }

  async setProjectStatus(res: ServerResponse, params: Record<string, string>, owner: OwnerId, archive: boolean): Promise<void> {
    const project = await this.projectFor(res, owner, params)
    if (project === undefined) return
    const now = Math.floor(Date.now() / 1000)
    const updated = await this.host.store.projects.update(owner, project.id, {
      ...project,
      status: archive ? 'archived' : 'active',
      archived_at: archive ? now : null,
      updated_at: now,
    })
    if (updated === undefined) {
      notFound(res, `Project "${project.id}" not found`)
      return
    }
    await this.setSkillsArchived(owner, project.id, archive)
    json(res, 200, updated)
  }

  /** Move every chat of a project to no project. @returns how many moved. */
  async #unfileChats(owner: OwnerId, projectId: string): Promise<number> {
    let moved = 0
    // A moved chat leaves the filter, so the first page is read again until it is empty.
    for (;;) {
      const { data } = await this.host.store.sessions.list({ owner, projectId, limit: 100 })
      let progress = 0
      for (const row of data) if (await this.host.changeSettings(row, owner, { project_id: null }) !== undefined) progress += 1
      if (progress === 0) return moved
      moved += progress
    }
  }

  /**
   * `DELETE /agents/projects/:project_id`. A project with chats is refused (409 `project_has_sessions`) unless
   * `?chats=unfile` says to keep its chats, in no project.
   */
  async deleteProject(res: ServerResponse, url: URL, params: Record<string, string>, owner: OwnerId): Promise<void> {
    const chats = url.searchParams.get('chats')
    if (chats !== null && chats !== 'unfile') {
      badRequest(res, 'Query "chats" must be "unfile"')
      return
    }
    const project = await this.projectFor(res, owner, params)
    if (project === undefined) return
    const unfiled = chats === 'unfile' ? await this.#unfileChats(owner, project.id) : undefined
    const sessions = await this.host.store.projects.countSessions(owner, project.id)
    if (sessions > 0) {
      writeRequestError(res, new AgentsApiRequestError(
        `Project "${project.id}" still has ${String(sessions)} session(s); archive it instead or move its chats out first`,
        409,
        'project_has_sessions',
      ))
      return
    }
    await this.host.store.projects.delete(owner, project.id)
    await this.setSkillsArchived(owner, project.id, true)
    json(res, 200, { id: project.id, object: 'project.deleted', deleted: true, ...(unfiled === undefined ? {} : { unfiled }) })
  }
}
