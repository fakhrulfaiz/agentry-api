/**
 * Sandbox snapshots: save, list, download, import and restore.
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
import { SandboxApiError } from '@agentry/sandbox/client'
import { forgetWorkspaceAlias } from '../sandbox/workspace-alias.ts'
import { collectSandboxLeftover } from '../sandbox/leftover.ts'
import { newestFirst, snapshotJson, snapshotMessage } from '../sandbox/snapshots.ts'
import { browserPorts } from '../mount-browser.ts'
import type { EnvironmentRecord } from '../environment-types.ts'
import type { OwnerId } from '../auth/authenticator.ts'
import type { GatewayHost } from './host.ts'

/** Sandbox snapshots: save, list, download, import and restore. */
export class SnapshotRoutes {
  constructor(private readonly host: Pick<GatewayHost, 'browserLive' | 'browserProbes' | 'ctx' | 'getEnvironment' | 'sandboxes' | 'store' | 'terminals'>) {}

  /** The Agentry Sandbox provider, or `undefined` when none is registered. */
  snapshotProvider(): AgentrySandboxProvider | undefined {
    const p = this.host.sandboxes.get('sandbox') as Partial<AgentrySandboxProvider> | undefined
    return typeof p?.api === 'function' ? p as AgentrySandboxProvider : undefined
  }

  /** The environment's sandbox for a snapshot route, or the error response already sent. */
  async snapshotTarget(res: ServerResponse, params: Record<string, string>, owner: OwnerId): Promise<{ record: EnvironmentRecord; provider: AgentrySandboxProvider; sandboxId: string } | undefined> {
    const record = await this.host.store.environments.get(owner, routeParam(params, 'environment_id'))
    if (!record) {
      notFound(res, 'environment not found')
      return undefined
    }
    const provider = this.snapshotProvider()
    const sandboxId = record.provider_metadata['sandbox_id']
    if (provider === undefined || record.provider !== 'sandbox' || sandboxId === undefined) {
      json(res, 409, { error: { type: 'invalid_request_error', code: 'environment_not_snapshotable', message: 'This environment does not take snapshots.' } })
      return undefined
    }
    return { record, provider, sandboxId }
  }

  /** Answers a failed service call with its own status and plain message. */
  sandboxFailure(res: ServerResponse, e: unknown): void {
    if (e instanceof SandboxApiError) {
      json(res, e.status >= 400 ? e.status : 502, { error: { type: 'invalid_request_error', code: e.code === 'not_found' ? 'resource_not_found' : e.code, message: snapshotMessage(e) } })
      return
    }
    json(res, 502, { error: { type: 'invalid_request_error', code: 'sandbox_error', message: errorMessage(e) } })
  }

  /** Environment ids of the owner's sandboxes, by sandbox id, so a snapshot can name its environment. */
  async environmentsBySandbox(owner: OwnerId): Promise<Map<string, string>> {
    const out = new Map<string, string>()
    let after: string | undefined
    for (;;) {
      const page = await this.host.store.environments.list(owner, { limit: 100, order: 'asc', ...(after === undefined ? {} : { after }) })
      for (const env of page.data) {
        const sandboxId = env.provider_metadata['sandbox_id']
        if (sandboxId !== undefined) out.set(sandboxId, env.id)
      }
      if (!page.has_more || page.data.length === 0) return out
      after = page.data[page.data.length - 1]!.id
    }
  }

  /** `POST /agents/environments/{id}/snapshots`: start saving a snapshot (202 `saving`). */
  async saveSnapshot(req: IncomingMessage, res: ServerResponse, params: Record<string, string>, owner: OwnerId): Promise<void> {
    const target = await this.snapshotTarget(res, params, owner)
    if (target === undefined) return
    const body = await readBody(req).catch(() => ({})) as { name?: unknown; level?: unknown; stop_first?: unknown }
    if (body.name !== undefined && body.name !== null && (typeof body.name !== 'string' || body.name.trim().length > 80)) return badRequest(res, 'Field "name" must be a string of at most 80 characters')
    if (body.level !== undefined && body.level !== null && body.level !== 'workspace' && body.level !== 'disk' && body.level !== 'memory') return badRequest(res, 'Field "level" must be workspace, disk or memory')
    if (body.stop_first !== undefined && typeof body.stop_first !== 'boolean') return badRequest(res, 'Field "stop_first" must be a boolean')
    // A coding tool's sign-in file a hard-ended run left behind must not be kept in the snapshot.
    await collectSandboxLeftover(owner, target.sandboxId, message => { this.host.ctx.logger.warn(message) }).catch(() => undefined)
    try {
      const snap = await target.provider.api(owner).snapshot(target.sandboxId, {
        ...(typeof body.name === 'string' && body.name.trim() !== '' ? { name: body.name.trim() } : {}),
        ...(typeof body.level === 'string' ? { level: body.level } : {}),
        ...(body.stop_first === true ? { stop_first: true } : {}),
      })
      json(res, 202, snapshotJson(snap, target.record.id))
    } catch (e: unknown) {
      this.sandboxFailure(res, e)
    }
  }

  /** `GET /agents/environments/{id}/snapshots`: this environment's snapshots, newest first. */
  async listEnvironmentSnapshots(res: ServerResponse, params: Record<string, string>, owner: OwnerId): Promise<void> {
    const target = await this.snapshotTarget(res, params, owner)
    if (target === undefined) return
    try {
      const snaps = await target.provider.api(owner).listSnapshots({ sandbox: target.sandboxId })
      json(res, 200, { object: 'list', data: newestFirst(snaps).map(s => snapshotJson(s, target.record.id)) })
    } catch (e: unknown) {
      this.sandboxFailure(res, e)
    }
  }

  /** `GET /agents/environments/{id}/network-log`: what a `sites` sandbox reached (the service's log; `limit`, `since`, `group=host` pass through). */
  async networkLog(res: ServerResponse, url: URL, params: Record<string, string>, owner: OwnerId): Promise<void> {
    const target = await this.snapshotTarget(res, params, owner)
    if (target === undefined) return
    const query: { limit?: string; since?: string; group?: string } = {}
    for (const key of ['limit', 'since', 'group'] as const) {
      const value = url.searchParams.get(key)
      if (value !== null) query[key] = value
    }
    try {
      json(res, 200, await target.provider.networkLog(owner, target.sandboxId, query))
    } catch (e: unknown) {
      this.sandboxFailure(res, e)
    }
  }

  /** `GET /agents/environments/snapshots`: every snapshot of the owner, including ones whose environment was deleted. */
  async listAllSnapshots(res: ServerResponse, owner: OwnerId): Promise<void> {
    const provider = this.snapshotProvider()
    if (provider === undefined) {
      json(res, 200, { object: 'list', data: [] })
      return
    }
    try {
      const [snaps, ids] = await Promise.all([provider.api(owner).listSnapshots(), this.environmentsBySandbox(owner)])
      json(res, 200, { object: 'list', data: newestFirst(snaps).map(s => snapshotJson(s, (s.sandbox_id ? ids.get(s.sandbox_id) : undefined) ?? null)) })
    } catch (e: unknown) {
      this.sandboxFailure(res, e)
    }
  }

  /** `GET` (poll) or `DELETE` one snapshot of the owner. */
  async snapshotCall(res: ServerResponse, owner: OwnerId, params: Record<string, string>, action: 'get' | 'delete'): Promise<void> {
    const provider = this.snapshotProvider()
    if (provider === undefined) {
      notFound(res, 'snapshot not found')
      return
    }
    const id = routeParam(params, 'snapshot_id')
    try {
      if (action === 'delete') {
        await provider.api(owner).deleteSnapshot(id)
        json(res, 200, { id, object: 'snapshot.deleted', deleted: true })
        return
      }
      const snap = await provider.api(owner).getSnapshot(id)
      json(res, 200, snapshotJson(snap, (snap.sandbox_id ? (await this.environmentsBySandbox(owner)).get(snap.sandbox_id) : undefined) ?? null))
    } catch (e: unknown) {
      this.sandboxFailure(res, e)
    }
  }

  /** `GET /agents/environments/snapshots/{id}/content`: streams a files-only snapshot's tar.gz from the service (never held in memory). */
  async downloadSnapshot(_req: IncomingMessage, res: ServerResponse, params: Record<string, string>, owner: OwnerId): Promise<void> {
    const provider = this.snapshotProvider()
    if (provider === undefined) return notFound(res, 'snapshot not found')
    const id = routeParam(params, 'snapshot_id')
    const abort = new AbortController()
    res.on('close', () => { if (!res.writableEnded) abort.abort() })
    try {
      const up = await provider.downloadSnapshot(owner, id, abort.signal)
      const headers: Record<string, string> = { 'content-type': 'application/gzip', 'cache-control': 'no-store' }
      for (const h of ['content-length', 'content-disposition']) {
        const v = up.headers.get(h)
        if (v) headers[h] = v
      }
      res.writeHead(200, headers)
      if (!up.body) return void res.end()
      await pipeline(Readable.fromWeb(up.body as unknown as NodeReadableStream), res).catch(() => {})
    } catch (e: unknown) {
      if (!res.headersSent) this.sandboxFailure(res, e)
      else res.destroy()
    }
  }

  /** `POST /agents/environments/snapshots/import?name=`: streams an uploaded tar.gz to the service as a new files-only snapshot (201). */
  async importSnapshot(req: IncomingMessage, res: ServerResponse, url: URL, owner: OwnerId): Promise<void> {
    const provider = this.snapshotProvider()
    if (provider === undefined) return notFound(res, 'snapshot not found')
    const name = url.searchParams.get('name') ?? undefined
    if (name !== undefined && name.length > 200) return badRequest(res, 'Query "name" must be at most 200 characters')
    const len = req.headers['content-length']
    const abort = new AbortController()
    req.on('aborted', () => abort.abort())
    try {
      const service = url.searchParams.get('service_id')
      const snap = await provider.importSnapshot(owner, req, { ...(name ? { name } : {}), ...(service ? { service_id: service } : {}), ...(typeof len === 'string' && /^\d+$/.test(len) ? { contentLength: Number(len) } : {}), signal: abort.signal })
      json(res, 201, snapshotJson(snap, null))
    } catch (e: unknown) {
      this.sandboxFailure(res, e)
    }
  }

  /** `POST /agents/environments/{id}/restore {snapshot_id}`: put a snapshot back; answers the environment. */
  async restoreSnapshot(req: IncomingMessage, res: ServerResponse, params: Record<string, string>, owner: OwnerId): Promise<void> {
    const target = await this.snapshotTarget(res, params, owner)
    if (target === undefined) return
    const body = await readBody(req).catch(() => ({})) as { snapshot_id?: unknown }
    if (typeof body.snapshot_id !== 'string' || !/^snap_[0-9a-f]{32}$/.test(body.snapshot_id)) return badRequest(res, 'Field "snapshot_id" must be a snapshot id')
    try {
      await target.provider.api(owner).restore(target.sandboxId, body.snapshot_id)
    } catch (e: unknown) {
      this.sandboxFailure(res, e)
      return
    }
    // A restore can rebuild the machine: shells and the browser inside it are gone.
    this.host.terminals.closeEnvironment(target.record.id)
    this.host.browserLive.closeEnvironment(target.record.id)
    browserPorts.releaseSandbox(target.sandboxId)
    this.host.browserProbes.delete(target.sandboxId)
    forgetWorkspaceAlias(target.sandboxId)
    await this.host.getEnvironment(res, params, owner)
  }
}
