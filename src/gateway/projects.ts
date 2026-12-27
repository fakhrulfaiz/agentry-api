/**
 * Projects CRUD routes.
 *
 * Moved out of `gateway.ts` unchanged; `host` is the gateway's closures (`GatewayHost`).
 */

import type { IncomingMessage, ServerResponse } from 'node:http'
import type {} from '@deepseek-ai/dsh-agent-default-model'
import type {} from '@deepseek-ai/dsh-tools'
import type {} from '@deepseek-ai/dsh-llm'
import { basename } from 'node:path'
import { artifactContentType, sanitizeRelativePath } from '../artifacts.ts'
import { directorySegment } from '../environment/local.ts'
import { AgentsApiRequestError } from '../errors.ts'
import { serveFile } from '../files/content.ts'
import { stagingKey } from '../files/file-store.ts'
import { PROJECT_FILE_BYTES } from '../project-files.ts'
import { WorkspaceUnavailableError } from '../render/office-api.ts'
import { badRequest, json, listQuery, notFound, readBody, routeParam, writeRequestError } from '../http.ts'
import { createProject, parseProjectInput, updateProject } from '../projects.ts'
import type { OAIProject } from '../types.ts'
import type { OwnerId } from '../auth/authenticator.ts'
import type { GatewayHost } from './host.ts'

/** Projects CRUD routes. */
export class ProjectRoutes {
  constructor(private readonly host: Pick<GatewayHost, 'store' | 'skillInvalidations' | 'changeSettings' | 'projectFiles' | 'sessionFile' | 'stagedFiles'>) {}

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
    await this.host.projectFiles.removeAll(owner, project.id)
    await this.setSkillsArchived(owner, project.id, true)
    json(res, 200, { id: project.id, object: 'project.deleted', deleted: true, ...(unfiled === undefined ? {} : { unfiled }) })
  }

  async listFiles(res: ServerResponse, params: Record<string, string>, owner: OwnerId): Promise<void> {
    const project = await this.projectFor(res, owner, params)
    if (project !== undefined) json(res, 200, { object: 'list', data: await this.host.projectFiles.list(owner, project.id) })
  }

  /**
   * `POST /agents/projects/:project_id/files`: add an upload (`file_id`, from `POST /agents/files`; it is used up) or a file of
   * one of the person's chats (`session_id` and `path`). A name that is taken answers 409 `file_exists` unless `replace` is true.
   */
  async addFile(req: IncomingMessage, res: ServerResponse, params: Record<string, string>, owner: OwnerId): Promise<void> {
    const body = await readBody(req)
    const { file_id: fileId, session_id: sessionId, path, name } = body
    if (name !== undefined && typeof name !== 'string') { badRequest(res, 'Field "name" must be a string'); return }
    if (typeof fileId !== 'string' && (typeof sessionId !== 'string' || typeof path !== 'string')) { badRequest(res, 'Send "file_id", or "session_id" and "path"'); return }
    const replace = body.replace === true
    const { projectFiles, stagedFiles, store } = this.host
    try {
      const project = await this.activeProject(owner, routeParam(params, 'project_id'))
      if (typeof fileId === 'string') {
        const row = await store.files.get(fileId, owner)
        if (row === undefined || row.status !== 'staged' || stagedFiles === undefined) { notFound(res, `File "${fileId}" not found`); return }
        const key = stagingKey(directorySegment(owner, 'owner'), row.id)
        const saved = await projectFiles.put(owner, project.id, name ?? row.name, await stagedFiles.get(key), replace)
        await store.files.deleteStaged(row.id, owner)
        await stagedFiles.delete(key)
        json(res, 201, saved)
        return
      }
      const clean = sanitizeRelativePath(path as string)
      const file = clean === undefined || await store.sessions.get(sessionId as string, owner) === undefined ? undefined : await this.host.sessionFile(owner, sessionId as string, clean)
      if (file === undefined) { notFound(res, 'The chat has no such file'); return }
      if (file.size > PROJECT_FILE_BYTES) throw new AgentsApiRequestError('A project\'s file can be at most 25 MB', 413, 'file_too_large')
      json(res, 201, await projectFiles.put(owner, project.id, name ?? basename(clean!), await file.read(), replace))
    } catch (error: unknown) {
      if (error instanceof WorkspaceUnavailableError) { json(res, 503, { error: { type: 'server_error', code: 'sandbox_unavailable', message: error.message } }); return }
      if (!(error instanceof AgentsApiRequestError)) throw error
      writeRequestError(res, error)
    }
  }

  async readFile(req: IncomingMessage, res: ServerResponse, params: Record<string, string>, owner: OwnerId): Promise<void> {
    const project = await this.projectFor(res, owner, params)
    if (project === undefined) return
    const name = routeParam(params, 'name')
    try {
      const file = await this.host.projectFiles.open(owner, project.id, name)
      await serveFile(req, res, { name, mediaType: artifactContentType(name), ...file })
    } catch (error: unknown) {
      if (!(error instanceof AgentsApiRequestError)) throw error
      writeRequestError(res, error)
    }
  }

  async removeFile(res: ServerResponse, params: Record<string, string>, owner: OwnerId): Promise<void> {
    const project = await this.projectFor(res, owner, params)
    if (project === undefined) return
    const name = routeParam(params, 'name')
    try {
      await this.host.projectFiles.remove(owner, project.id, name)
      json(res, 200, { name, object: 'project.file.deleted', deleted: true })
    } catch (error: unknown) {
      if (!(error instanceof AgentsApiRequestError)) throw error
      writeRequestError(res, error)
    }
  }
}
