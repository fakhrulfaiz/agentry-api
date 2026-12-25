/**
 * Files and folders of an environment.
 *
 * Moved out of `gateway.ts` unchanged; `host` is the gateway's closures (`GatewayHost`).
 */

import { runsOnHost } from '../environment/local.ts'
import { readdir } from 'node:fs/promises'
import { posix } from 'node:path'
import type { IncomingMessage, ServerResponse } from 'node:http'
import type {} from '@deepseek-ai/dsh-agent-default-model'
import type {} from '@deepseek-ai/dsh-tools'
import type {} from '@deepseek-ai/dsh-llm'
import { badRequest, errorMessage, json, notFound, readBody, routeParam } from '../http.ts'
import { normalizeWorkspaceSubdir, shellQuote } from '../sandbox/workspace-subdir.ts'
import { type AgentrySandboxProvider } from '../sandbox/agentry-sandbox-provider.ts'
import { absoluteFilePath, parseFileListQuery, parseFileWrite, selectFilePage, type SdkEnvironmentFile } from '../environment/file-compat.ts'
import type { OwnerId } from '../auth/authenticator.ts'
import { listSandboxSkills, readSandboxSkillFile, sandboxSkillHasScripts, SandboxSkillFileError } from '../skills/sandbox-skills.ts'
import type { GatewayHost } from './host.ts'

/** Files and folders of an environment. */
export class EnvironmentFileRoutes {
  constructor(private readonly host: Pick<GatewayHost, 'providerOr400' | 'store'>) {}

  async writeEnvironmentFile(req: IncomingMessage, res: ServerResponse, params: Record<string, string>, owner: OwnerId): Promise<void> {
    const record = await this.host.store.environments.get(owner, routeParam(params, 'environment_id'))
    if (!record) {
      notFound(res, 'environment not found')
      return
    }
    const write = parseFileWrite(await readBody(req))
    if ('error' in write) {
      badRequest(res, write.error)
      return
    }
    if (write.kind === 'file_id') {
      badRequest(res, 'a file referenced by file_id cannot be copied into a live environment yet; send it inline as {"type":"inline","path","data"}')
      return
    }
    const provider = this.host.providerOr400(res, record)
    if (provider === undefined) return
    try {
      await provider.writeFile(record, write.path, write.bytes)
      const file: SdkEnvironmentFile = { object: 'agent.environment.file', environment_id: record.id, path: absoluteFilePath(write.path), size_bytes: write.bytes.length }
      json(res, 201, file)
    } catch (error: unknown) {
      badRequest(res, errorMessage(error))
    }
  }

  async listEnvironmentFiles(res: ServerResponse, url: URL, params: Record<string, string>, owner: OwnerId): Promise<void> {
    const record = await this.host.store.environments.get(owner, routeParam(params, 'environment_id'))
    if (!record) {
      notFound(res, 'environment not found')
      return
    }
    const query = parseFileListQuery(url)
    if ('error' in query) {
      badRequest(res, query.error)
      return
    }
    const provider = this.host.providerOr400(res, record)
    if (provider === undefined) return
    try {
      const page = selectFilePage(await provider.listFiles(record), query)
      // Sizes are read for the page only.
      const data: SdkEnvironmentFile[] = await Promise.all(page.items.map(async relative => ({
        object: 'agent.environment.file' as const,
        environment_id: record.id,
        path: absoluteFilePath(relative),
        size_bytes: (await provider.readFile(record, relative)).length,
      })))
      json(res, 200, { object: 'list', data, has_more: page.has_more, ...(page.next !== undefined ? { next: page.next } : {}) })
    } catch (error: unknown) {
      badRequest(res, errorMessage(error))
    }
  }

  /** `GET /agents/environments/{id}/folders?path=`: the immediate sub-folders of one workspace folder. */
  async listEnvironmentFolders(res: ServerResponse, url: URL, params: Record<string, string>, owner: OwnerId): Promise<void> {
    const record = await this.host.store.environments.get(owner, routeParam(params, 'environment_id'))
    if (!record) {
      notFound(res, 'environment not found')
      return
    }
    const folder = normalizeWorkspaceSubdir(url.searchParams.get('path') ?? undefined)
    if (typeof folder === 'object') {
      badRequest(res, folder.error)
      return
    }
    const provider = this.host.providerOr400(res, record)
    if (provider === undefined) return
    const root = record.provider_metadata['workspace_directory']
    if (root === undefined) {
      badRequest(res, `environment ${record.id} has no workspace`)
      return
    }
    const dir = folder === undefined ? root : posix.join(root, folder)
    try {
      let names: string[]
      if (runsOnHost(provider.kind)) {
        try {
          names = (await readdir(dir, { withFileTypes: true })).filter(e => e.isDirectory()).map(e => e.name)
        } catch (error: unknown) {
          if ((error as NodeJS.ErrnoException).code === 'ENOENT' || (error as NodeJS.ErrnoException).code === 'ENOTDIR') {
            notFound(res, `folder not found: ${folder ?? ''}`)
            return
          }
          throw error
        }
      } else {
        const sandbox = provider as Partial<AgentrySandboxProvider>
        if (typeof sandbox.exec !== 'function') {
          badRequest(res, `sandbox provider "${provider.kind}" cannot list folders`)
          return
        }
        const sandboxId = record.provider_metadata['sandbox_id']
        if (typeof sandbox.api === 'function' && sandboxId !== undefined) await sandbox.api(owner).start(sandboxId)
        const script = `cd -- ${shellQuote(dir)} 2>/dev/null || exit 44; for d in .[!.]* ..?* *; do if [ -d "$d" ] && [ ! -L "$d" ]; then printf '%s\\n' "$d"; fi; done`
        const result = await sandbox.exec(record, script)
        if (result.code === 44) {
          notFound(res, `folder not found: ${folder ?? ''}`)
          return
        }
        if (result.code !== 0) throw new Error(result.stderr.trim().slice(-500) || `exit code ${String(result.code)}`)
        names = result.stdout.split('\n').filter(n => n !== '')
      }
      names.sort((a, b) => a.toLowerCase().localeCompare(b.toLowerCase()) || (a < b ? -1 : a > b ? 1 : 0))
      const limit = 500
      const data = names.slice(0, limit).map(name => ({ name, path: folder === undefined ? name : `${folder}/${name}` }))
      json(res, 200, { object: 'list', path: folder ?? '', data, has_more: names.length > limit })
    } catch (error: unknown) {
      json(res, 503, { error: { type: 'server_error', code: 'sandbox_unavailable', message: errorMessage(error) } })
    }
  }

  /** `GET /agents/environments/{id}/skills`: the skills in the sandbox's `.agents/skills`; an unreachable sandbox answers `unavailable: true`. */
  async listEnvironmentSkills(res: ServerResponse, params: Record<string, string>, owner: OwnerId): Promise<void> {
    const record = await this.host.store.environments.get(owner, routeParam(params, 'environment_id'))
    if (!record) {
      notFound(res, 'environment not found')
      return
    }
    const provider = this.host.providerOr400(res, record)
    if (provider === undefined) return
    try {
      const skills = await listSandboxSkills(provider, record)
      json(res, 200, { object: 'list', data: skills.map(s => ({ name: s.name, description: s.description, has_scripts: sandboxSkillHasScripts(s), files: s.files.length })) })
    } catch {
      json(res, 200, { object: 'list', data: [], unavailable: true })
    }
  }

  /** `GET /agents/environments/{id}/skills/{name}`: one sandbox skill with its files and `SKILL.md`. */
  async viewEnvironmentSkill(res: ServerResponse, params: Record<string, string>, owner: OwnerId): Promise<void> {
    const record = await this.host.store.environments.get(owner, routeParam(params, 'environment_id'))
    if (!record) {
      notFound(res, 'environment not found')
      return
    }
    const name = routeParam(params, 'name')
    const provider = this.host.providerOr400(res, record)
    if (provider === undefined) return
    try {
      const skill = (await listSandboxSkills(provider, record, name))[0]
      if (skill === undefined) notFound(res, `Skill "${name}" not found in this sandbox`)
      else json(res, 200, { name: skill.name, description: skill.description, kind: 'sandbox', files: skill.files, skill_md: skill.skill_md })
    } catch (error: unknown) {
      json(res, 503, { error: { type: 'server_error', code: 'sandbox_unavailable', message: errorMessage(error) } })
    }
  }

  /** `GET /agents/environments/{id}/skills/{name}/files/{path}`: one text file of a sandbox skill. */
  async readEnvironmentSkillFile(res: ServerResponse, params: Record<string, string>, owner: OwnerId): Promise<void> {
    const record = await this.host.store.environments.get(owner, routeParam(params, 'environment_id'))
    if (!record) {
      notFound(res, 'environment not found')
      return
    }
    const provider = this.host.providerOr400(res, record)
    if (provider === undefined) return
    try {
      json(res, 200, await readSandboxSkillFile(provider, record, routeParam(params, 'name'), params['path'] ?? ''))
    } catch (error: unknown) {
      if (error instanceof SandboxSkillFileError) {
        json(res, error.status, { error: { type: 'invalid_request_error', message: error.message, code: error.code } })
        return
      }
      json(res, 503, { error: { type: 'server_error', code: 'sandbox_unavailable', message: errorMessage(error) } })
    }
  }

  async readEnvironmentFile(res: ServerResponse, params: Record<string, string>, owner: OwnerId): Promise<void> {
    const record = await this.host.store.environments.get(owner, routeParam(params, 'environment_id'))
    if (!record) {
      notFound(res, 'environment not found')
      return
    }
    const filePath = params['path'] ?? ''
    if (filePath.trim() === '') {
      badRequest(res, 'file path is required')
      return
    }
    const provider = this.host.providerOr400(res, record)
    if (provider === undefined) return
    try {
      const bytes = await provider.readFile(record, filePath)
      res.statusCode = 200
      res.setHeader('Content-Type', 'application/octet-stream')
      res.end(Buffer.from(bytes))
    } catch (error: unknown) {
      badRequest(res, errorMessage(error))
    }
  }
}
