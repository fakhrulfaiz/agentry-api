/**
 * Workflow definition routes (`/agents/workflows...`), owner-scoped. Writes run one at a time per
 * owner so a revision check and its write cannot interleave (one API process).
 */
import { randomUUID } from 'node:crypto'
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { OwnerId } from '../auth/authenticator.ts'
import { builtinAgent } from '../builtin-agents.ts'
import { AgentsApiRequestError } from '../errors.ts'
import { badRequest, json, listQuery, notFound, readBody, routeParam, writeRequestError } from '../http.ts'
import { OwnerLock } from '../kanban/lock.ts'
import { ANNOTATION_KINDS, NODE_KINDS, validateGraph } from '../workflows/graph.ts'
import type { Workflow, WorkflowGraph, WorkflowVersionKind } from '../workflows/types.ts'
import type { GatewayHost } from './host.ts'
import type { Route } from './types.ts'

const KEPT_VERSIONS = 50
const MAX_TITLE = 200
const EMPTY: WorkflowGraph = { nodes: [], edges: [] }

const now = (): number => Math.floor(Date.now() / 1000)
const newId = (prefix: string): string => `${prefix}_${randomUUID().replaceAll('-', '')}`

export class WorkflowRoutes {
  private readonly lock = new OwnerLock()

  constructor(private readonly host: Pick<GatewayHost, 'store'>) {}

  /** @returns the routes, to be placed before `/agents/:agent_id`. */
  routes(): Route[] {
    const one = '/agents/workflows/:workflow_id'
    return [
      { method: 'GET', pattern: '/agents/workflows/features', handler: async (_req, res) => { this.features(res) } },
      { method: 'GET', pattern: '/agents/workflows', handler: (_req, res, url, _params, p) => this.list(res, url, p.owner) },
      { method: 'POST', pattern: '/agents/workflows', handler: (req, res, _url, _params, p) => this.create(req, res, p.owner) },
      { method: 'GET', pattern: one, handler: (_req, res, _url, params, p) => this.get(res, params, p.owner) },
      { method: 'PUT', pattern: one, handler: (req, res, _url, params, p) => this.save(req, res, params, p.owner) },
      { method: 'DELETE', pattern: one, handler: (_req, res, _url, params, p) => this.remove(res, params, p.owner) },
      { method: 'POST', pattern: `${one}/pause`, handler: (req, res, _url, params, p) => this.pause(req, res, params, p.owner) },
      { method: 'GET', pattern: `${one}/versions`, handler: (_req, res, _url, params, p) => this.versions(res, params, p.owner) },
      { method: 'POST', pattern: `${one}/versions/:version_id/restore`, handler: (_req, res, _url, params, p) => this.restore(res, params, p.owner) },
    ]
  }

  features(res: ServerResponse): void {
    json(res, 200, { kinds: NODE_KINDS, triggers: ['manual', 'schedule'], outputs: ['notify'], format: 1 })
  }

  async list(res: ServerResponse, url: URL, owner: OwnerId): Promise<void> {
    const page = await this.host.store.workflows.list(owner, listQuery(url))
    const data = await Promise.all(page.data.map(async (workflow) => {
      const [run] = await this.host.store.workflowRuns.list(owner, workflow.id, { limit: 1 })
      return {
        id: workflow.id,
        title: workflow.title,
        steps: workflow.graph.nodes.filter(node => !ANNOTATION_KINDS.has(node.kind)).length,
        updated_at: workflow.updated_at,
        last_run: run === undefined ? null : { status: run.status, at: run.started_at },
        ...(workflow.paused ? { paused: true } : {}),
      }
    }))
    json(res, 200, { ...page, data })
  }

  async create(req: IncomingMessage, res: ServerResponse, owner: OwnerId): Promise<void> {
    const raw = await readBody(req)
    const title = titleOf(raw.title)
    if (title === undefined) {
      badRequest(res, `Field "title" must be 1 to ${MAX_TITLE} characters`)
      return
    }
    const graph = raw.graph === undefined ? EMPTY : await this.checkedGraph(res, owner, raw.graph)
    if (graph === undefined) return
    const at = now()
    const workflow: Workflow = { id: newId('wf'), title, graph, revision: 1, format: 1, created_at: at, updated_at: at, ...(raw.paused === true ? { paused: true } : {}) }
    await this.host.store.workflows.create(owner, workflow)
    await this.addVersion(owner, workflow, 'auto')
    json(res, 201, workflow)
  }

  async get(res: ServerResponse, params: Record<string, string>, owner: OwnerId): Promise<void> {
    const workflow = await this.workflowFor(res, owner, params)
    if (workflow !== undefined) json(res, 200, this.detail(workflow))
  }

  async save(req: IncomingMessage, res: ServerResponse, params: Record<string, string>, owner: OwnerId): Promise<void> {
    const raw = await readBody(req)
    const title = raw.title === undefined ? undefined : titleOf(raw.title)
    if (raw.title !== undefined && title === undefined) {
      badRequest(res, `Field "title" must be 1 to ${MAX_TITLE} characters`)
      return
    }
    if (typeof raw.baseRevision !== 'number') {
      badRequest(res, 'Field "baseRevision" must be the revision you are editing')
      return
    }
    await this.lock.run(owner, async () => {
      const workflow = await this.workflowFor(res, owner, params)
      if (workflow === undefined) return
      if (workflow.revision !== raw.baseRevision) {
        const message = `Workflow "${workflow.id}" changed (revision ${String(workflow.revision)}); reload it`
        json(res, 409, { error: { type: 'invalid_request_error', message, code: 'revision_conflict' }, current: this.detail(workflow) })
        return
      }
      const graph = raw.graph === undefined ? workflow.graph : await this.checkedGraph(res, owner, raw.graph)
      if (graph === undefined) return
      const next = withPaused({ ...workflow, title: title ?? workflow.title, graph, revision: workflow.revision + 1, updated_at: now() }, typeof raw.paused === 'boolean' ? raw.paused : workflow.paused === true)
      await this.host.store.workflows.update(owner, next.id, next)
      if (JSON.stringify(graph) !== JSON.stringify(workflow.graph)) await this.addVersion(owner, next, 'auto')
      json(res, 200, next)
    })
  }

  async remove(res: ServerResponse, params: Record<string, string>, owner: OwnerId): Promise<void> {
    await this.lock.run(owner, async () => {
      const workflow = await this.workflowFor(res, owner, params)
      if (workflow === undefined) return
      await this.host.store.deleteWorkflowData(owner, workflow.id)
      json(res, 200, { id: workflow.id, object: 'workflow.deleted', deleted: true })
    })
  }

  async pause(req: IncomingMessage, res: ServerResponse, params: Record<string, string>, owner: OwnerId): Promise<void> {
    const raw = await readBody(req)
    if (typeof raw.paused !== 'boolean') {
      badRequest(res, 'Field "paused" must be true or false')
      return
    }
    const paused = raw.paused
    await this.lock.run(owner, async () => {
      const workflow = await this.workflowFor(res, owner, params)
      if (workflow === undefined) return
      // The graph is unchanged, so the revision is too: an open editor can still save.
      const next = withPaused({ ...workflow, updated_at: now() }, paused)
      await this.host.store.workflows.update(owner, next.id, next)
      json(res, 200, this.detail(next))
    })
  }

  async versions(res: ServerResponse, params: Record<string, string>, owner: OwnerId): Promise<void> {
    const workflow = await this.workflowFor(res, owner, params)
    if (workflow === undefined) return
    const data = (await this.host.store.workflowVersions.list(owner, workflow.id)).map(v => ({ id: v.id, at: v.created_at, kind: v.kind, revision: v.revision }))
    json(res, 200, { object: 'list', data, first_id: data[0]?.id ?? null, last_id: data.at(-1)?.id ?? null, has_more: false })
  }

  async restore(res: ServerResponse, params: Record<string, string>, owner: OwnerId): Promise<void> {
    await this.lock.run(owner, async () => {
      const workflow = await this.workflowFor(res, owner, params)
      if (workflow === undefined) return
      const versionId = routeParam(params, 'version_id')
      const version = await this.host.store.workflowVersions.get(owner, workflow.id, versionId)
      if (version === undefined) {
        notFound(res, `Version "${versionId}" not found`)
        return
      }
      // An agent named by an old version may be gone since.
      const graph = await this.checkedGraph(res, owner, version.graph)
      if (graph === undefined) return
      const next: Workflow = { ...workflow, graph, revision: workflow.revision + 1, updated_at: now() }
      await this.host.store.workflows.update(owner, next.id, next)
      await this.addVersion(owner, next, 'restore')
      json(res, 200, this.detail(next))
    })
  }

  private detail(workflow: Workflow) {
    const triggers = workflow.graph.nodes.filter(node => node.kind === 'trigger').map(node => ({
      node_id: node.id,
      type: node.fields.triggerType === 'schedule' ? 'schedule' : 'manual',
      next_due_at: null,
    }))
    return { workflow, triggers }
  }

  private async workflowFor(res: ServerResponse, owner: OwnerId, params: Record<string, string>): Promise<Workflow | undefined> {
    const id = routeParam(params, 'workflow_id')
    const workflow = await this.host.store.workflows.get(owner, id)
    if (workflow === undefined) notFound(res, `Workflow "${id}" not found`)
    return workflow
  }

  /** Answers 400 naming the first problem and returns `undefined` when the graph is not acceptable. */
  private async checkedGraph(res: ServerResponse, owner: OwnerId, value: unknown): Promise<WorkflowGraph | undefined> {
    const known = new Set<string>()
    const nodes = (value as { nodes?: unknown } | null)?.nodes
    for (const node of Array.isArray(nodes) ? nodes : []) {
      const id = (node as { fields?: { agentId?: unknown } } | null)?.fields?.agentId
      if (typeof id === 'string' && (builtinAgent(id, '') !== undefined || await this.host.store.agents.get(owner, id) !== undefined)) known.add(id)
    }
    const check = validateGraph(value, id => known.has(id))
    if (!check.ok) {
      writeRequestError(res, new AgentsApiRequestError(check.message, 400, 'bad_request'))
      return undefined
    }
    const { nodes: graphNodes, edges, strokes } = value as WorkflowGraph
    return { nodes: graphNodes, edges, ...(strokes === undefined ? {} : { strokes }) }
  }

  private async addVersion(owner: OwnerId, workflow: Workflow, kind: WorkflowVersionKind): Promise<void> {
    await this.host.store.workflowVersions.insert(owner, { id: newId('wv'), workflow_id: workflow.id, revision: workflow.revision, kind, graph: workflow.graph, created_at: now() })
    await this.host.store.workflowVersions.prune(owner, workflow.id, KEPT_VERSIONS)
  }
}

function titleOf(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const title = value.trim()
  return title === '' || title.length > MAX_TITLE ? undefined : title
}

function withPaused(workflow: Workflow, paused: boolean): Workflow {
  const { paused: _old, ...rest } = workflow
  return paused ? { ...rest, paused: true } : rest
}
