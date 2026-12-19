/**
 * Session artifacts, deliverables, apps, the artifact watch stream and session file reads.
 *
 * Moved out of `gateway.ts` unchanged; `host` is the gateway's closures (`GatewayHost`).
 */

import { readFile, realpath, writeFile } from 'node:fs/promises'
import { join, sep } from 'node:path'
import { createHash, randomBytes } from 'node:crypto'
import type { IncomingMessage, ServerResponse } from 'node:http'
import type {} from '@deepseek-ai/dsh-agent-default-model'
import type {} from '@deepseek-ai/dsh-tools'
import type {} from '@deepseek-ai/dsh-llm'
import { badRequest, errorMessage, json, notFound, readBody, routeParam } from '../http.ts'
import { storedDeck } from '../deck-model.ts'
import { storedDoc } from '../doc-model.ts'
import { appOf, currentApps } from '../history/apps.ts'
import { sheetDataOf } from '../files/sheet-data.ts'
import { DOC_STORED_MAX, refreshCanvasNote, SHOW_APP_HTML_MAX, SHOW_APP_KINDS, SHOW_APP_TITLE_MAX } from '../mount-show-app.ts'
import { parseWorkbook, SheetError } from '../sheet-workbook.ts'
import { MAX_FILE_BYTES, PublishError, siteName } from '../publish/files.ts'
import type { PublishDestination } from '../publish/types.ts'
import { MAX_ARTIFACT_BYTES } from '../sandbox/agentry-sandbox-provider.ts'
import { WatchLimitError } from '../files/watch.ts'
import { watchLocalDir } from '../files/local-watch.ts'
import { writeEvent, writeSSEHeaders } from '../sse.ts'
import { artifactContentDisposition, artifactContentType, getWorkspaceArtifact, listS3Artifacts, listWorkspaceArtifacts, sanitizeRelativePath, statWorkspaceArtifact } from '../artifacts.ts'
import { type SandboxTarget } from '../history/sandbox-changes.ts'
import { WorkspaceUnavailableError, type SessionFile } from '../render/office-api.ts'
import type { OwnerId } from '../auth/authenticator.ts'
import type { GatewayHost } from './host.ts'

/** Largest full file kept behind a sheet. */
const SHEET_DATA_MAX_BYTES = 64 * 1024 * 1024

const BLANK_WORKBOOK = '{"sheets":[{"name":"Sheet1","cells":{}}]}'

/** A sheet's html must be a valid workbook; answers 400 `invalid_sheet` and returns false when it is not. */
function validSheet(res: ServerResponse, html: unknown): boolean {
  try {
    parseWorkbook(String(html))
    return true
  } catch (error) {
    if (!(error instanceof SheetError)) throw error
    json(res, 400, { error: { type: 'invalid_request_error', code: 'invalid_sheet', message: error.message } })
    return false
  }
}

/** Session artifacts, deliverables, apps, the artifact watch stream and session file reads. */
export class ArtifactRoutes {
  /** Copies still being made, so shutdown and tests can wait for them. */
  private readonly keeping = new Set<Promise<void>>()

  constructor(private readonly host: Pick<GatewayHost, 'appsCache' | 'artifacts' | 'ctx' | 'deliverablesCache' | 'keptFiles' | 'history' | 'publish' | 'requireSession' | 'sandboxChanges' | 'sandboxOfSession' | 'sessionRegistry' | 'store' | 'watchHub'>) {}

  /**
   * The agent handed files over: copy them aside, in the background, so they outlive the
   * sandbox or folder. A file that cannot be read or stored is logged and skipped.
   * @param sessionId - the chat (a subagent's files belong to its parent).
   * @param data - the `deliverables/presented` event data.
   */
  keep(sessionId: string, data: unknown): void {
    const paths = ((data as { files?: { path?: unknown }[] }).files ?? []).flatMap(f => typeof f.path === 'string' && f.path !== '' ? [f.path] : [])
    if (paths.length === 0) return
    const job = this.copy(sessionId, paths)
      .catch((error: unknown) => { this.host.ctx.logger.warn(`agents-api: could not keep files of ${sessionId}: ${errorMessage(error)}`) })
      .finally(() => { this.keeping.delete(job) })
    this.keeping.add(job)
  }

  /** Resolves once the copies under way are done. */
  async keptSettled(): Promise<void> { await Promise.all(this.keeping) }

  private async copy(sessionId: string, paths: readonly string[]): Promise<void> {
    const row = await this.host.store.sessions.get(sessionId, 'any')
    if (row === undefined) return
    const sandbox = await this.host.sandboxOfSession(row.ownerId, sessionId)
    const workspace = await this.localWorkspace(sessionId)
    const root = workspace === undefined ? undefined : `${workspace.replace(/\/+$/, '')}/`
    for (const path of paths) {
      const relative = root !== undefined && path.startsWith(root) ? path.slice(root.length) : path
      let bytes: Uint8Array | undefined
      if (sandbox !== undefined) {
        const size = await sandbox.provider.fileSize(sandbox.record, relative)
        if (size !== undefined && size <= MAX_ARTIFACT_BYTES) bytes = await sandbox.provider.readFile(sandbox.record, relative)
      } else if (workspace !== undefined) {
        const found = await statWorkspaceArtifact(workspace, relative)
        if (found !== undefined && found.size <= MAX_ARTIFACT_BYTES) bytes = await readFile(found.absolute)
      }
      if (bytes !== undefined) await this.host.keptFiles.put(sessionId, relative, bytes)
    }
  }

  private async localWorkspace(sessionId: string): Promise<string | undefined> {
    return this.host.sessionRegistry.get(sessionId)?.workspace ?? await this.host.history.workspace(sessionId)
  }

  async streamArtifactWatch(req: IncomingMessage, res: ServerResponse, params: Record<string, string>, owner: OwnerId): Promise<void> {
    const sessionId = routeParam(params, 'session_id')
    if (!await this.host.requireSession(res, owner, sessionId)) return

    const sandbox = await this.host.sandboxOfSession(owner, sessionId)
    let source: ((signal: AbortSignal) => AsyncIterable<string[]>) | undefined
    if (sandbox !== undefined) {
      source = (signal) => sandbox.provider.watch(sandbox.record, signal)
    } else {
      const workspace = await this.localWorkspace(sessionId)
      if (workspace !== undefined) source = (signal) => watchLocalDir(workspace, signal)
    }

    if (source === undefined) {
      notFound(res, `Session "${sessionId}" workspace cannot be watched`)
      return
    }

    let unsub: (() => void) | undefined
    try {
      unsub = this.host.watchHub.subscribe(owner, sessionId, source, (event) => {
        if (res.writableEnded || res.destroyed) return
        if (event.type === 'changed') writeEvent(res, 'changed', { paths: event.paths })
        else if (event.type === 'reset') writeEvent(res, 'reset', {})
        else if (event.type === 'closed') writeEvent(res, 'closed', {})
      })
    } catch (error) {
      if (error instanceof WatchLimitError) {
        json(res, 429, { error: { type: 'rate_limit_error', code: error.code, message: error.message } })
        return
      }
      throw error
    }

    writeSSEHeaders(res)
    const ping = setInterval(() => { if (!res.writableEnded && !res.destroyed) res.write(': ping\n\n') }, 15_000)
    req.on('close', () => {
      clearInterval(ping)
      unsub?.()
    })
  }

  async listArtifacts(res: ServerResponse, params: Record<string, string>, owner: OwnerId): Promise<void> {
    const sessionId = routeParam(params, 'session_id')
    if (!await this.host.requireSession(res, owner, sessionId)) return
    // A sandbox session's files live in the sandbox, whatever artifact store is configured.
    const sandbox = await this.host.sandboxOfSession(owner, sessionId)
    if (sandbox !== undefined) {
      try {
        json(res, 200, { object: 'list', data: await sandbox.provider.listEntries(sandbox.record) })
      } catch (e: unknown) {
        json(res, 503, { error: { type: 'server_error', code: 'sandbox_unavailable', message: errorMessage(e) } })
      }
      return
    }
    const workspace = await this.localWorkspace(sessionId)
    if (workspace === undefined && this.host.artifacts !== undefined) {
      json(res, 200, { object: 'list', data: await listS3Artifacts(this.host.artifacts, sessionId) })
      return
    }
    if (workspace === undefined) {
      notFound(res, `Session "${sessionId}" has no workspace`)
      return
    }
    json(res, 200, { object: 'list', data: await listWorkspaceArtifacts(workspace) })
  }

  async listDeliverables(res: ServerResponse, params: Record<string, string>, owner: OwnerId): Promise<void> {
    const sessionId = routeParam(params, 'session_id')
    const row = await this.host.requireSession(res, owner, sessionId)
    if (!row) return
    const version = this.logVersion(sessionId, row)
    const data = await this.host.deliverablesCache.get(sessionId, version, async () => {
      const workspace = this.host.sessionRegistry.get(sessionId)?.workspace ?? await this.host.history.workspace(sessionId)
      const root = workspace === undefined ? undefined : `${workspace.replace(/\/+$/, '')}/`
      return (await this.host.history.deliverables(sessionId)).map(entry =>
        root !== undefined && entry.path.startsWith(root) ? { ...entry, path: entry.path.slice(root.length) } : entry)
    })
    json(res, 200, { object: 'list', data })
  }

  async listApps(res: ServerResponse, params: Record<string, string>, owner: OwnerId): Promise<void> {
    const sessionId = routeParam(params, 'session_id')
    const row = await this.host.requireSession(res, owner, sessionId)
    if (!row) return
    const shown = await this.host.appsCache.get(sessionId, this.logVersion(sessionId, row), () => this.host.history.apps(sessionId))
    json(res, 200, { object: 'list', data: currentApps(shown, await this.host.store.appEdits.list(owner, sessionId)) })
  }

  /** `{ data: { name, rows } }` for a sheet that shows only the first rows of a file, `{ data: null }` otherwise. */
  async getAppData(res: ServerResponse, params: Record<string, string>, owner: OwnerId): Promise<void> {
    const sessionId = routeParam(params, 'session_id')
    if (!await this.host.requireSession(res, owner, sessionId)) return
    json(res, 200, { data: await sheetDataOf(this.host.keptFiles).info(sessionId, routeParam(params, 'app_id')) ?? null })
  }

  /** Keeps the whole file behind a sheet: the body is CSV, `?name=` the file's name and `?rows=` its data rows. */
  async putAppData(req: IncomingMessage, res: ServerResponse, url: URL, params: Record<string, string>, owner: OwnerId): Promise<void> {
    const sessionId = routeParam(params, 'session_id')
    const appId = routeParam(params, 'app_id')
    if (!await this.host.requireSession(res, owner, sessionId)) return
    if (!/^[A-Za-z0-9_-]{1,64}$/u.test(appId)) { badRequest(res, 'app_id is not an app id'); return }
    const name = url.searchParams.get('name')?.trim().slice(0, 200) ?? ''
    const rows = Number(url.searchParams.get('rows'))
    if (name === '' || !Number.isSafeInteger(rows) || rows < 0) { badRequest(res, 'name and rows are required'); return }
    const chunks: Buffer[] = []
    let size = 0
    for await (const chunk of req) {
      size += (chunk as Buffer).byteLength
      if (size <= SHEET_DATA_MAX_BYTES) chunks.push(chunk as Buffer)
    }
    if (size > SHEET_DATA_MAX_BYTES) {
      json(res, 413, { error: { type: 'invalid_request_error', code: 'file_too_large', message: 'The file is too large (at most 64 MB).' } })
      return
    }
    await sheetDataOf(this.host.keptFiles).put(sessionId, appId, { name, rows }, Buffer.concat(chunks))
    json(res, 200, { data: { name, rows } })
  }

  /**
   * The person edited a workspace file by hand: replace its bytes. `base` is the version they opened (`fileVersion`);
   * 409 `file_changed` when the file is no longer that, so an edit never lands on top of the agent's.
   * `base=new` makes a file instead (an import): 409 `file_exists` when there is one of that name. Otherwise 404 for a missing file.
   */
  async putArtifact(req: IncomingMessage, res: ServerResponse, url: URL, params: Record<string, string>, owner: OwnerId): Promise<void> {
    const sessionId = routeParam(params, 'session_id')
    if (!await this.host.requireSession(res, owner, sessionId)) return
    const rawPath = params['path'] ?? ''
    if (sanitizeRelativePath(rawPath) === undefined) { badRequest(res, 'artifact path escapes the session workspace'); return }
    const base = url.searchParams.get('base') ?? ''
    if (base === '') { badRequest(res, 'base is required: the version of the file you opened'); return }
    const chunks: Buffer[] = []
    let size = 0
    for await (const chunk of req) {
      size += (chunk as Buffer).byteLength
      if (size <= MAX_ARTIFACT_BYTES) chunks.push(chunk as Buffer)
    }
    if (size > MAX_ARTIFACT_BYTES) {
      json(res, 413, { error: { type: 'invalid_request_error', code: 'file_too_large', message: `The file is too large (at most ${String(MAX_ARTIFACT_BYTES / 1024 / 1024)} MB).` } })
      return
    }
    const bytes = Buffer.concat(chunks)
    let current: Uint8Array | undefined
    let write: () => Promise<void>
    const sandbox = await this.host.sandboxOfSession(owner, sessionId)
    if (sandbox !== undefined) {
      try {
        if (await sandbox.provider.fileSize(sandbox.record, rawPath) !== undefined) current = await sandbox.provider.readFile(sandbox.record, rawPath)
        else if (base !== 'new') { notFound(res, 'artifact not found'); return }
      } catch (e: unknown) {
        json(res, 503, { error: { type: 'server_error', code: 'sandbox_unavailable', message: errorMessage(e) } })
        return
      }
      write = () => sandbox.provider.writeFile(sandbox.record, rawPath, bytes)
    } else {
      const workspace = await this.localWorkspace(sessionId)
      const stat = workspace === undefined ? undefined : await statWorkspaceArtifact(workspace, rawPath)
      if (workspace === undefined || (stat === undefined && base !== 'new')) { notFound(res, 'artifact not found'); return }
      if (stat === undefined) {
        // A new file goes at the top of the workspace; `wx` refuses a name that is taken, links included.
        if (rawPath.includes('/')) { badRequest(res, 'a new file goes at the top of the workspace'); return }
        write = () => writeFile(join(workspace, rawPath), bytes, { flag: 'wx' })
      } else {
        // A link in the workspace must not lead the write outside it.
        const target = await realpath(stat.absolute)
        if (!target.startsWith(await realpath(workspace) + sep)) { badRequest(res, 'artifact path escapes the session workspace'); return }
        current = await readFile(target)
        write = () => writeFile(target, bytes)
      }
    }
    if (base === 'new') {
      if (current !== undefined) {
        json(res, 409, { error: { type: 'invalid_request_error', code: 'file_exists', message: 'There is already a file with that name' } })
        return
      }
    } else if (current === undefined || fileVersion(current) !== base) {
      json(res, 409, { error: { type: 'invalid_request_error', code: 'file_changed', message: 'The file changed since you opened it' } })
      return
    }
    try {
      await write()
    } catch (error: unknown) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
      json(res, 409, { error: { type: 'invalid_request_error', code: 'file_exists', message: 'There is already a file with that name' } })
      return
    }
    json(res, 200, { version: fileVersion(bytes) })
  }

  /**
   * The person edited an app by hand: store the new HTML as its latest version.
   * 400 `invalid_sheet` (a sheet's html is not a valid workbook), 404 `app_not_found`, 409 `app_changed` (the app is newer than `base_updated_at`), 413 `app_too_large`.
   */
  async saveApp(req: IncomingMessage, res: ServerResponse, params: Record<string, string>, owner: OwnerId): Promise<void> {
    const sessionId = routeParam(params, 'session_id')
    const appId = routeParam(params, 'app_id')
    if (!await this.host.requireSession(res, owner, sessionId)) return
    const body = await readBody(req)
    if (typeof body['html'] !== 'string' || body['html'].trim() === '') { badRequest(res, 'html is required'); return }
    if (typeof body['base_updated_at'] !== 'number' || !Number.isInteger(body['base_updated_at'])) { badRequest(res, 'base_updated_at is required: the updated_at of the app you last saw'); return }
    if (Buffer.byteLength(body['html'], 'utf8') > DOC_STORED_MAX) {
      json(res, 413, { error: { type: 'invalid_request_error', code: 'app_too_large', message: `html is too large (at most ${String(SHOW_APP_HTML_MAX / 1024)} KB)` } })
      return
    }
    // Read the log afresh: the agent may have changed the app a moment ago.
    const shown = (await this.host.history.apps(sessionId)).find(app => app.app_id === appId)
    const before = await this.host.store.appEdits.get(owner, sessionId, appId)
    const current = appOf(shown, before)
    if (current === undefined) {
      json(res, 404, { error: { type: 'invalid_request_error', code: 'app_not_found', message: `App "${appId}" was not shown in this chat` } })
      return
    }
    if (current.kind !== 'doc' && current.kind !== 'deck' && Buffer.byteLength(body['html'], 'utf8') > SHOW_APP_HTML_MAX) {
      json(res, 413, { error: { type: 'invalid_request_error', code: 'app_too_large', message: `html is too large (at most ${String(SHOW_APP_HTML_MAX / 1024)} KB)` } })
      return
    }
    if (current.kind === 'sheet' && !validSheet(res, body['html'])) return
    if (current.updated_at !== body['base_updated_at']) {
      json(res, 409, { error: { type: 'invalid_request_error', code: 'app_changed', message: 'The app changed since you opened it' } })
      return
    }
    // Strictly after the agent's version and any earlier edit, so the edit always counts as the newest.
    const createdAtMs = Math.max(Date.now(), (shown?.shown_ms ?? 0) + 1, (before?.createdAtMs ?? 0) + 1)
    const edit = { owner, sessionId, appId, title: current.title, kind: current.kind, html: current.kind === 'doc' ? storedDoc(body['html']) : current.kind === 'deck' ? storedDeck(body['html']) : body['html'], createdAtMs }
    await this.host.store.appEdits.put(edit)
    await refreshCanvasNote(sessionId)
    json(res, 200, appOf(shown, edit))
  }

  /**
   * The person makes an app by hand (a blank doc): it has no `show_app` line, only its first edit row.
   * 400 `title` missing or too long, unknown `kind`, `invalid_sheet`; 404 session; 413 `app_too_large`.
   */
  async createApp(req: IncomingMessage, res: ServerResponse, params: Record<string, string>, owner: OwnerId): Promise<void> {
    const sessionId = routeParam(params, 'session_id')
    if (!await this.host.requireSession(res, owner, sessionId)) return
    const body = await readBody(req)
    const title = body['title']
    if (typeof title !== 'string' || title.trim() === '') { badRequest(res, 'title is required'); return }
    if (title.trim().length > SHOW_APP_TITLE_MAX) { badRequest(res, `title is too long (at most ${String(SHOW_APP_TITLE_MAX)} characters)`); return }
    const kind = SHOW_APP_KINDS.find(known => known === body['kind'])
    if (kind === undefined) { badRequest(res, `kind must be one of ${SHOW_APP_KINDS.join(', ')}`); return }
    const given = body['html'] ?? ''
    if (typeof given !== 'string') { badRequest(res, 'html must be a text'); return }
    let html: string = given
    // A blank sheet is an empty workbook, not an empty text.
    if (kind === 'sheet' && html.trim() === '') html = BLANK_WORKBOOK
    if (Buffer.byteLength(html, 'utf8') > (kind === 'doc' || kind === 'deck' ? DOC_STORED_MAX : SHOW_APP_HTML_MAX)) {
      json(res, 413, { error: { type: 'invalid_request_error', code: 'app_too_large', message: `html is too large (at most ${String(SHOW_APP_HTML_MAX / 1024)} KB)` } })
      return
    }
    if (kind === 'sheet' && !validSheet(res, html)) return
    if (kind === 'doc') html = storedDoc(html)
    if (kind === 'deck') html = storedDeck(html)
    const edit = { owner, sessionId, appId: `app_${randomBytes(6).toString('hex')}`, title: title.trim(), kind, html, createdAtMs: Date.now() }
    await this.host.store.appEdits.put(edit)
    await refreshCanvasNote(sessionId)
    json(res, 200, { app_id: edit.appId, title: edit.title, kind, updated_at: Math.floor(edit.createdAtMs / 1000) })
  }

  /**
   * The person confirmed Publish on the canvas: put `html` online as the site's `index.html` and record it against the chat and app.
   * Reads nothing from the chat's workspace (a sandbox or this machine), so it works for both kinds of chat.
   * 400 bad `destination`/`html`, 400 `kind_not_publishable` (a sheet), 404 `app_not_found`, 409 `no_host`, 413 `app_too_large`, 502 `publish_failed`.
   */
  async publishApp(req: IncomingMessage, res: ServerResponse, params: Record<string, string>, owner: OwnerId): Promise<void> {
    const sessionId = routeParam(params, 'session_id')
    const appId = routeParam(params, 'app_id')
    const row = await this.host.requireSession(res, owner, sessionId)
    if (!row) return
    const body = await readBody(req)
    const wanted = body['destination']
    if (wanted !== undefined && wanted !== 'netlify' && wanted !== 'vercel' && wanted !== 'agentry') { badRequest(res, 'destination must be "netlify", "vercel" or "agentry"'); return }
    if (typeof body['html'] !== 'string' || body['html'].trim() === '') { badRequest(res, 'html is required'); return }
    if (body['name'] !== undefined && typeof body['name'] !== 'string') { badRequest(res, 'name must be a text'); return }
    if (Buffer.byteLength(body['html'], 'utf8') > MAX_FILE_BYTES) {
      json(res, 413, { error: { type: 'invalid_request_error', code: 'app_too_large', message: `html is too large (at most ${String(MAX_FILE_BYTES / 1024 / 1024)} MB)` } })
      return
    }
    const shown = (await this.host.history.apps(sessionId)).find(app => app.app_id === appId)
    const found = appOf(shown, await this.host.store.appEdits.get(owner, sessionId, appId))
    if (found === undefined) {
      json(res, 404, { error: { type: 'invalid_request_error', code: 'app_not_found', message: `App "${appId}" was not shown in this chat` } })
      return
    }
    if (found.kind === 'sheet') {
      json(res, 400, { error: { type: 'invalid_request_error', code: 'kind_not_publishable', message: 'A spreadsheet cannot be published' } })
      return
    }
    const title = found.title
    const name = siteName(typeof body['name'] === 'string' && body['name'].trim() !== '' ? body['name'] : title)
    // The person pressed Publish, so the tokens are looked up as the owner, not as the chat's agent.
    const context = { owner, sessionId, agentId: row.agentId, botId: null, appId, asOwner: true }
    let destination: PublishDestination
    try {
      destination = await this.host.publish.destinationFor(context, wanted)
    } catch (error: unknown) {
      if (error instanceof PublishError) { json(res, 409, { error: { type: 'invalid_request_error', code: 'no_host', message: error.message } }); return }
      throw error
    }
    try {
      json(res, 200, await this.host.publish.publishHtml(context, { name, destination, html: body['html'] }))
    } catch (error: unknown) {
      if (error instanceof PublishError) { json(res, 502, { error: { type: 'server_error', code: 'publish_failed', message: error.message } }); return }
      throw error
    }
  }

  /** A running session can add to its log at any moment (`undefined`: do not cache); otherwise the log is fixed until the row changes. */
  private logVersion(sessionId: string, row: { updatedAt: Date; status: string }): string | undefined {
    const live = this.host.sessionRegistry.getOAISession(sessionId)?.status
    return live === 'in_progress' || live === 'requires_action' ? undefined : `${String(row.updatedAt.getTime())}:${row.status}`
  }

  async getArtifact(res: ServerResponse, params: Record<string, string>, owner: OwnerId, download: boolean): Promise<void> {
    const sessionId = routeParam(params, 'session_id')
    if (!await this.host.requireSession(res, owner, sessionId)) return
    const rawPath = params['path'] ?? ''
    if (sanitizeRelativePath(rawPath) === undefined) {
      badRequest(res, 'artifact path escapes the session workspace')
      return
    }
    // The live file first; the kept copy when the sandbox or folder no longer has it.
    let body: Uint8Array | undefined
    const sandbox = await this.host.sandboxOfSession(owner, sessionId)
    if (sandbox !== undefined) {
      try {
        const size = await sandbox.provider.fileSize(sandbox.record, rawPath)
        if (size !== undefined && size > MAX_ARTIFACT_BYTES) {
          json(res, 413, { error: { type: 'invalid_request_error', code: 'file_too_large', message: `artifacts over ${String(MAX_ARTIFACT_BYTES / 1024 / 1024)} MB are not served` } })
          return
        }
        body = size === undefined ? undefined : Buffer.from(await sandbox.provider.readFile(sandbox.record, rawPath))
      } catch (e: unknown) {
        if (/invalid workspace path/.test(errorMessage(e))) { badRequest(res, 'artifact path escapes the session workspace'); return }
        body = await this.host.keptFiles.get(sessionId, rawPath)
        if (body === undefined) {
          json(res, 503, { error: { type: 'server_error', code: 'sandbox_unavailable', message: errorMessage(e) } })
          return
        }
      }
    } else {
      const workspace = await this.localWorkspace(sessionId)
      if (workspace !== undefined) body = await getWorkspaceArtifact(workspace, rawPath)
    }
    body ??= await this.host.keptFiles.get(sessionId, rawPath)
    if (body === undefined) {
      notFound(res, 'artifact not found')
      return
    }
    res.statusCode = 200
    res.setHeader('Content-Type', artifactContentType(rawPath))
    res.setHeader('Content-Disposition', artifactContentDisposition(rawPath, download))
    res.setHeader('X-Content-Type-Options', 'nosniff')
    // The web app answers byte ranges (video seeking) only when it knows the size.
    res.setHeader('Content-Length', String(body.byteLength))
    res.end(body)
  }

  /**
   * Resolves once the session's queued sandbox snapshots settled, so a tool never races the turn-start snapshot.
   * @param sessionId - session id.
   */
  changesSettled(sessionId: string): Promise<void> {
    return this.host.sandboxChanges.settled(sessionId)
  }

  /** Where a sandbox session's git commands run; `undefined` for other sessions or when the lookup fails. */
  async sandboxTarget(sessionId: string): Promise<SandboxTarget | undefined> {
    try {
      const row = await this.host.store.sessions.get(sessionId, 'any')
      if (row === undefined) return undefined
      const sandbox = await this.host.sandboxOfSession(row.ownerId, sessionId)
      if (sandbox === undefined || typeof sandbox.provider.exec !== 'function') return undefined
      return { dir: sandbox.provider.workspaceDir(sandbox.record), exec: (script, opts) => sandbox.provider.exec(sandbox.record, script, opts) }
    } catch {
      return undefined
    }
  }

  /**
   * One workspace file of a session, by a sanitized relative path: sandbox, artifact store or local folder,
   * as `getArtifact` reads them. The version is `<size>:<mtime>` (content hash for the artifact store).
   * @throws {WorkspaceUnavailableError} when the sandbox cannot be reached.
   */
  async sessionFile(owner: OwnerId, sessionId: string, path: string): Promise<SessionFile | undefined> {
    const sandbox = await this.host.sandboxOfSession(owner, sessionId)
    if (sandbox !== undefined) {
      let stat: { size: number; mtimeMs: number } | undefined
      try {
        stat = await sandbox.provider.fileStat(sandbox.record, path)
      } catch (e: unknown) {
        const kept = await this.keptFile(sessionId, path)
        if (kept !== undefined) return kept
        throw new WorkspaceUnavailableError(errorMessage(e), { cause: e })
      }
      if (stat === undefined) return this.keptFile(sessionId, path)
      return {
        size: stat.size,
        version: `${String(stat.size)}:${String(stat.mtimeMs)}`,
        read: async () => {
          try {
            return await sandbox.provider.readFile(sandbox.record, path)
          } catch (e: unknown) {
            throw new WorkspaceUnavailableError(errorMessage(e), { cause: e })
          }
        },
      }
    }
    const workspace = await this.localWorkspace(sessionId)
    const stat = workspace === undefined ? undefined : await statWorkspaceArtifact(workspace, path)
    if (stat === undefined) return this.keptFile(sessionId, path)
    return {
      size: stat.size,
      version: `${String(stat.size)}:${String(Math.trunc(stat.mtimeMs))}`,
      read: async () => new Uint8Array(await readFile(stat.absolute)),
    }
  }

  private async keptFile(sessionId: string, path: string): Promise<SessionFile | undefined> {
    const body = await this.host.keptFiles.get(sessionId, path)
    if (body === undefined) return undefined
    return { size: body.length, version: `${String(body.length)}:${createHash('sha1').update(body).digest('hex')}`, read: () => Promise.resolve(new Uint8Array(body)) }
  }

  /**
   * Working directory of a session: the live one, else the Session log header's.
   * @param res - response that receives a 404 when neither is known.
   * @param sessionId - session id.
   * @returns the absolute directory, or `undefined` after a 404 was written.
   */
  async workspaceOf(res: ServerResponse, sessionId: string): Promise<string | undefined> {
    const workspace = this.host.sessionRegistry.get(sessionId)?.workspace ?? await this.host.history.workspace(sessionId)
    if (workspace === undefined) notFound(res, `Session "${sessionId}" has no workspace`)
    return workspace
  }
}

/** A file's version for save-back: its size and FNV-1a hash. The web app computes the same. */
export function fileVersion(bytes: Uint8Array): string {
  let hash = 0x811c9dc5
  for (const byte of bytes) hash = Math.imul(hash ^ byte, 0x01000193)
  return `${String(bytes.byteLength)}-${(hash >>> 0).toString(16)}`
}
