/**
 * Environment start/stop/reset, terminals and port preview.
 *
 * Moved out of `gateway.ts` unchanged; `host` is the gateway's closures (`GatewayHost`).
 */

import type { IncomingMessage, ServerResponse } from 'node:http'
import { pipeline } from 'node:stream/promises'
import { Readable } from 'node:stream'
import type { ReadableStream as NodeReadableStream } from 'node:stream/web'
import type {} from '@deepseek-ai/dsh-agent-default-model'
import type {} from '@deepseek-ai/dsh-tools'
import type {} from '@deepseek-ai/dsh-llm'
import { badRequest, errorMessage, json, notFound, readBody, routeParam } from '../http.ts'
import { type AgentrySandboxProvider } from '../sandbox/agentry-sandbox-provider.ts'
import { LISTING_SCRIPT, parseListeningPorts } from '../sandbox/ports.ts'
import { SandboxApiError } from '@agentry/sandbox/client'
import { TerminalError } from '../sandbox/terminals.ts'
import { forgetWorkspaceAlias, workspaceOf } from '../sandbox/workspace-alias.ts'
import { browserPorts } from '../mount-browser.ts'
import { writeEvent, writeSSEHeaders } from '../sse.ts'
import type { EnvironmentRecord } from '../environment-types.ts'
import type { OwnerId } from '../auth/authenticator.ts'
import type { GatewayHost } from './host.ts'
import { HOST_PROVIDER } from '../local/computer.ts'
import type { HostTerminalHub } from '../local/host-terminals.ts'

/** Environment start/stop/reset, terminals and port preview. */
export class TerminalRoutes {
  constructor(private readonly host: Pick<GatewayHost, 'browserLive' | 'browserProbes' | 'getEnvironment' | 'hostTerminals' | 'sandboxFailure' | 'sandboxes' | 'snapshotTarget' | 'store' | 'terminals'>) {}

  /**
   * Start, stop or reset an environment's sandbox (Agentry Sandbox only; `local` has no lifecycle).
   * Answers the environment as `GET` would, or the service's refusal with its status (429 quota, 503 down).
   */
  async environmentAction(req: IncomingMessage, res: ServerResponse, params: Record<string, string>, owner: OwnerId, action: 'start' | 'stop' | 'reset'): Promise<void> {
    const record = await this.host.store.environments.get(owner, routeParam(params, 'environment_id'))
    if (!record) {
      notFound(res, 'environment not found')
      return
    }
    const provider = this.host.sandboxes.get(record.provider) as Partial<AgentrySandboxProvider> | undefined
    const sandboxId = record.provider_metadata['sandbox_id']
    if (provider?.api === undefined || sandboxId === undefined) {
      json(res, 409, { error: { type: 'invalid_request_error', code: 'environment_not_startable', message: 'This environment does not start or stop.' } })
      return
    }
    const body = action === 'reset' ? await readBody(req).catch(() => ({})) : {}
    const api = provider.api(owner)
    try {
      if (action === 'start') await api.start(sandboxId)
      else if (action === 'stop') await api.stop(sandboxId)
      else await api.reset(sandboxId, { keepWorkspace: (body as { keep_workspace?: unknown }).keep_workspace !== false })
    } catch (e: unknown) {
      const status = e instanceof SandboxApiError && e.status >= 400 ? e.status : 502
      json(res, status, { error: { type: 'invalid_request_error', code: e instanceof SandboxApiError ? e.code : 'sandbox_error', message: errorMessage(e) } })
      return
    }
    if (action !== 'start') {
      this.host.terminals.closeEnvironment(record.id)
      this.host.browserLive.closeEnvironment(record.id)
      browserPorts.releaseSandbox(sandboxId)
    }
    this.host.browserProbes.delete(sandboxId)
    if (action === 'reset') forgetWorkspaceAlias(sandboxId)
    await this.host.getEnvironment(res, params, owner)
  }

  /** The sandbox behind a terminal route's environment, or the error response already sent. */
  async terminalTarget(res: ServerResponse, params: Record<string, string>, owner: OwnerId): Promise<{ record: EnvironmentRecord; provider: AgentrySandboxProvider; sandboxId: string } | undefined> {
    const record = await this.host.store.environments.get(owner, routeParam(params, 'environment_id'))
    if (!record) {
      notFound(res, 'environment not found')
      return undefined
    }
    const provider = this.host.sandboxes.get(record.provider) as Partial<AgentrySandboxProvider> | undefined
    const sandboxId = record.provider_metadata['sandbox_id']
    if (provider?.api === undefined || sandboxId === undefined) {
      json(res, 409, { error: { type: 'invalid_request_error', code: 'environment_no_terminal', message: 'This environment has no terminal; only sandboxes do.' } })
      return undefined
    }
    return { record, provider: provider as AgentrySandboxProvider, sandboxId }
  }

  terminalError(res: ServerResponse, error: unknown): void {
    if (error instanceof TerminalError) json(res, error.status, { error: { type: 'invalid_request_error', code: error.code, message: error.message } })
    else if (error instanceof SandboxApiError) json(res, error.status >= 400 ? error.status : 502, { error: { type: 'invalid_request_error', code: error.code, message: errorMessage(error) } })
    else json(res, 502, { error: { type: 'invalid_request_error', code: 'terminal_unavailable', message: errorMessage(error) } })
  }

  /** `GET /agents/environments/{id}/ports`: ports an app in the sandbox listens on (all addresses), for the preview. */
  async listEnvironmentPorts(res: ServerResponse, params: Record<string, string>, owner: OwnerId): Promise<void> {
    const target = await this.host.snapshotTarget(res, params, owner)
    if (!target) return
    try {
      await target.provider.api(owner).start(target.sandboxId)
      const run = await target.provider.exec(target.record, LISTING_SCRIPT, { timeoutMs: 10_000 })
      json(res, 200, { object: 'list', data: parseListeningPorts(run.stdout).map(port => ({ port })) })
    } catch (e: unknown) {
      this.host.sandboxFailure(res, e)
    }
  }

  /** `GET|POST /agents/environments/{id}/ports/{port}/{path}`: the app's response, streamed (no buffering either way). */
  async proxyEnvironmentPort(req: IncomingMessage, res: ServerResponse, url: URL, params: Record<string, string>, owner: OwnerId): Promise<void> {
    const target = await this.host.snapshotTarget(res, params, owner)
    if (!target) return
    const port = Number(routeParam(params, 'port'))
    if (!Number.isInteger(port) || port < 1 || port > 65535) return badRequest(res, 'Port must be a number from 1 to 65535')
    const abort = new AbortController()
    res.on('close', () => { if (!res.writableEnded) abort.abort() })
    // Only headers that describe the request itself; the caller's credentials never reach the app.
    const headers: Record<string, string> = {}
    for (const name of ['accept', 'accept-language', 'content-type', 'content-length', 'range', 'if-none-match', 'if-modified-since', 'user-agent']) {
      const v = req.headers[name]
      if (typeof v === 'string') headers[name] = v
    }
    try {
      // The raw path after the port, trailing slash included: `/dir` and `/dir/` are different URLs to the app.
      const withPath = /\/ports\/\d+\/(.*)$/.exec(url.pathname)?.[1] ?? ''
      const up = await target.provider.proxyPort(owner, target.sandboxId, port, `${withPath}${url.search}`, {
        method: req.method ?? 'GET', headers, signal: abort.signal, ...(req.method === 'POST' ? { body: req } : {}),
      })
      const out: Record<string, string | string[]> = {}
      up.headers.forEach((v, k) => { if (!['connection', 'keep-alive', 'transfer-encoding', 'content-encoding', 'content-length'].includes(k)) out[k] = v })
      if (up.headers.get('content-encoding') === null && up.headers.get('content-length')) out['content-length'] = up.headers.get('content-length')!
      res.writeHead(up.status, out)
      if (!up.body) return void res.end()
      await pipeline(Readable.fromWeb(up.body as unknown as NodeReadableStream), res).catch(() => {})
    } catch (e: unknown) {
      if (!res.headersSent) this.host.sandboxFailure(res, e)
      else res.destroy()
    }
  }

  /** The terminal hub of an environment: this computer's own shells for a `host` environment, else the sandbox hub. */
  hubFor(record: EnvironmentRecord): Pick<HostTerminalHub, 'attach' | 'input' | 'resize' | 'close'> {
    return record.provider === HOST_PROVIDER ? this.host.hostTerminals : this.host.terminals
  }

  /** `POST .../terminals` on "This computer": the person's own shell in the environment's folder. */
  async openHostTerminal(req: IncomingMessage, res: ServerResponse, record: EnvironmentRecord, owner: OwnerId): Promise<void> {
    const body = await readBody(req).catch(() => ({})) as { cols?: unknown; rows?: unknown }
    const cwd = record.provider_metadata['workspace_directory']
    if (cwd === undefined) return badRequest(res, `environment ${record.id} has no folder`)
    try {
      const id = await this.host.hostTerminals.open(owner, record.id, { cwd, cols: body.cols, rows: body.rows })
      json(res, 200, { id, object: 'environment.terminal', environment_id: record.id })
    } catch (error) {
      this.terminalError(res, error)
    }
  }

  async openTerminal(req: IncomingMessage, res: ServerResponse, params: Record<string, string>, owner: OwnerId): Promise<void> {
    const stored = await this.host.store.environments.get(owner, routeParam(params, 'environment_id'))
    if (stored?.provider === HOST_PROVIDER) return this.openHostTerminal(req, res, stored, owner)
    const target = await this.terminalTarget(res, params, owner)
    if (!target) return
    const body = await readBody(req).catch(() => ({})) as { cols?: unknown; rows?: unknown }
    try {
      const api = target.provider.api(owner)
      await api.start(target.sandboxId)
      // The shell starts in the sandbox's workspace, like sandbox_exec and a chat on this environment; ~ holds installs.
      const directory = target.record.provider_metadata['workspace_directory']
      const envd = api.envd(target.sandboxId)
      const workspace = directory ? await workspaceOf(target.sandboxId, envd, directory) : undefined
      const id = await this.host.terminals.open(owner, target.record.id, envd, { ...(workspace ? { cwd: workspace } : {}), cols: body.cols, rows: body.rows })
      json(res, 200, { id, object: 'environment.terminal', environment_id: target.record.id })
    } catch (error) {
      this.terminalError(res, error)
    }
  }

  async streamTerminal(req: IncomingMessage, res: ServerResponse, params: Record<string, string>, owner: OwnerId): Promise<void> {
    const environmentId = routeParam(params, 'environment_id')
    const stored = await this.host.store.environments.get(owner, environmentId)
    if (!stored) {
      notFound(res, 'environment not found')
      return
    }
    let detach: (() => void) | undefined
    try {
      writeSSEHeaders(res)
      const open = (): boolean => !res.writableEnded && !res.destroyed
      detach = this.hubFor(stored).attach(owner, environmentId, routeParam(params, 'terminal_id'), (event) => {
        if (!open()) return
        if (event.kind === 'output') writeEvent(res, 'output', { data: Buffer.from(event.data).toString('base64') })
        else writeEvent(res, 'exit', { code: event.code })
      })
    } catch (error) {
      if (!res.headersSent) this.terminalError(res, error)
      else res.end()
      return
    }
    const ping = setInterval(() => { if (!res.writableEnded) res.write(': ping\n\n') }, 20_000)
    req.on('close', () => {
      clearInterval(ping)
      detach?.()
    })
  }

  async terminalCall(req: IncomingMessage | undefined, res: ServerResponse, params: Record<string, string>, owner: OwnerId, action: 'input' | 'resize' | 'close'): Promise<void> {
    const environmentId = routeParam(params, 'environment_id')
    const stored = await this.host.store.environments.get(owner, environmentId)
    if (!stored) {
      notFound(res, 'environment not found')
      return
    }
    const hub = this.hubFor(stored)
    const id = routeParam(params, 'terminal_id')
    try {
      const body = req ? await readBody(req).catch(() => ({})) as { data?: unknown; cols?: unknown; rows?: unknown } : {}
      if (action === 'input') await hub.input(owner, environmentId, id, body.data)
      else if (action === 'resize') await hub.resize(owner, environmentId, id, body.cols, body.rows)
      else hub.close(owner, environmentId, id)
      json(res, 200, { id, object: 'environment.terminal', ...(action === 'close' ? { deleted: true } : {}) })
    } catch (error) {
      this.terminalError(res, error)
    }
  }
}
