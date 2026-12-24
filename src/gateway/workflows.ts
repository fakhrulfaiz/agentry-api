/**
 * Workflow definition routes (`/agents/workflows...`), owner-scoped. Writes run one at a time per
 * owner so a revision check and its write cannot interleave (one API process).
 */
import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { OwnerId } from '../auth/authenticator.ts'
import { builtinAgent } from '../builtin-agents.ts'
import { AgentsApiRequestError } from '../errors.ts'
import { badRequest, json, listQuery, notFound, readBody, routeParam, writeRequestError } from '../http.ts'
import { UploadRejection } from '../files/sniff.ts'
import { OwnerLock } from '../kanban/lock.ts'
import { ANNOTATION_KINDS, NODE_KINDS, TRIGGER_TYPES, validateGraph } from '../workflows/graph.ts'
import type { AppActions } from '../workflows/app-actions.ts'
import { MAX_RUN_FILES, runInput, type WorkflowFile, type WorkflowFiles } from '../workflows/files.ts'
import { HookBodyError, readHookBody } from '../workflows/hook-body.ts'
import type { WorkflowRunner } from '../workflows/runner.ts'
import { liveWorkflow, publishView } from '../workflows/live.ts'
import { armSchedules } from '../workflows/schedule.ts'
import { ACTIVE_RUN_STATUSES, type Workflow, type WorkflowGraph, type WorkflowRun, type WorkflowRunRecord, type WorkflowStep, type WorkflowStepRecord, type WorkflowVersionKind } from '../workflows/types.ts'
import type { GatewayHost } from './host.ts'
import type { Route } from './types.ts'

const KEPT_VERSIONS = 50
const MAX_TITLE = 200
/** The largest webhook body, and how many of its runs may be unfinished at once. */
const MAX_HOOK_BODY = 100_000
const MAX_HOOK_RUNS = 10
/** The most earlier results one step test may bring. */
const MAX_RESULTS = 1_000_000
const EMPTY: WorkflowGraph = { nodes: [], edges: [] }

const now = (): number => Math.floor(Date.now() / 1000)
const newId = (prefix: string): string => `${prefix}_${randomUUID().replaceAll('-', '')}`

export class WorkflowRoutes {
  private readonly lock = new OwnerLock()

  constructor(
    private readonly host: Pick<GatewayHost, 'store' | 'outside'>,
    private readonly runner: WorkflowRunner,
    /** `AGENTRY_PUBLIC_URL`, and the path the API is served under. */
    private readonly address: { publicUrl?: string | undefined; prefix: string } = { prefix: '/v1' },
    private readonly actions?: AppActions,
    private readonly files?: WorkflowFiles,
  ) {}

  /** @returns the routes, to be placed before `/agents/:agent_id`. */
  routes(): Route[] {
    const one = '/agents/workflows/:workflow_id'
    return [
      { method: 'GET', pattern: '/agents/workflows/features', handler: async (_req, res) => { this.features(res) } },
      { method: 'GET', pattern: '/agents/workflows/actions', handler: (_req, res, url, _params, p) => this.searchActions(res, url, p.owner) },
      { method: 'GET', pattern: '/agents/workflows', handler: (_req, res, url, _params, p) => this.list(res, url, p.owner) },
      { method: 'POST', pattern: '/agents/workflows', handler: (req, res, _url, _params, p) => this.create(req, res, p.owner) },
      { method: 'GET', pattern: one, handler: (req, res, _url, params, p) => this.get(req, res, params, p.owner) },
      { method: 'PUT', pattern: one, handler: (req, res, _url, params, p) => this.save(req, res, params, p.owner) },
      { method: 'DELETE', pattern: one, handler: (_req, res, _url, params, p) => this.remove(res, params, p.owner) },
      { method: 'POST', pattern: `${one}/triggers/:node_id/reset-hook`, handler: (req, res, _url, params, p) => this.resetHook(req, res, params, p.owner) },
      { method: 'POST', pattern: `${one}/publish`, handler: (req, res, _url, params, p) => this.publish(req, res, params, p.owner) },
      { method: 'POST', pattern: `${one}/pause`, handler: (req, res, _url, params, p) => this.pause(req, res, params, p.owner) },
      { method: 'GET', pattern: `${one}/versions`, handler: (_req, res, _url, params, p) => this.versions(res, params, p.owner) },
      { method: 'POST', pattern: `${one}/versions/:version_id/restore`, handler: (req, res, _url, params, p) => this.restore(req, res, params, p.owner) },
      { method: 'POST', pattern: `${one}/files`, handler: (req, res, _url, params, p) => this.addFiles(req, res, params, p.owner) },
      { method: 'POST', pattern: `${one}/runs`, handler: (req, res, _url, params, p) => this.startRun(req, res, params, p.owner) },
      { method: 'GET', pattern: `${one}/runs`, handler: (_req, res, url, params, p) => this.listRuns(res, url, params, p.owner) },
      { method: 'GET', pattern: `${one}/runs/:run_id`, handler: (_req, res, _url, params, p) => this.getRun(res, params, p.owner) },
      { method: 'POST', pattern: `${one}/runs/:run_id/cancel`, handler: (_req, res, _url, params, p) => this.cancelRun(res, params, p.owner) },
      { method: 'POST', pattern: `${one}/runs/:run_id/steps/:step_id/retry`, handler: (_req, res, _url, params, p) => this.retryStep(res, params, p.owner) },
      { method: 'POST', pattern: `${one}/runs/:run_id/steps/:step_id/decision`, handler: (req, res, _url, params, p) => this.decideStep(req, res, params, p.owner) },
      { method: 'GET', pattern: `${one}/steps/:step_id`, handler: (_req, res, _url, params, p) => this.getStep(res, params, p.owner) },
      { method: 'POST', pattern: `${one}/steps/:node_id/run`, handler: (req, res, _url, params, p) => this.runStep(req, res, params, p.owner) },
    ]
  }

  features(res: ServerResponse): void {
    json(res, 200, { kinds: NODE_KINDS, triggers: TRIGGER_TYPES, outputs: ['notify'], format: 1 })
  }

  async searchActions(res: ServerResponse, url: URL, owner: OwnerId): Promise<void> {
    const app = (url.searchParams.get('app') ?? '').trim().toLowerCase()
    const query = (url.searchParams.get('q') ?? '').trim().slice(0, 200)
    if (!/^[a-z0-9_-]{1,64}$/.test(app) || query === '') {
      badRequest(res, 'Give "app" (its slug) and "q" (what to do)')
      return
    }
    try {
      json(res, 200, { object: 'list', data: await this.actions!.search(owner, app, query) })
    } catch (error: unknown) {
      writeRequestError(res, new AgentsApiRequestError(error instanceof Error ? error.message : String(error), 409, 'app_unavailable'))
    }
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
        ...publishView(workflow),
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
    if (raw.published !== undefined && typeof raw.published !== 'boolean') {
      badRequest(res, 'Field "published" must be true or false')
      return
    }
    const workflow: Workflow = { id: newId('wf'), title, graph, revision: 1, format: 1, created_at: at, updated_at: at, armed: armSchedules(undefined, graph, at), hooks: hooksFor(undefined, graph), ...(raw.paused === true ? { paused: true } : {}), published: raw.published === false ? null : { revision: 1, graph, at } }
    await this.host.store.workflows.create(owner, workflow)
    await this.addVersion(owner, workflow, 'auto')
    json(res, 201, wire(workflow))
  }

  async get(req: IncomingMessage, res: ServerResponse, params: Record<string, string>, owner: OwnerId): Promise<void> {
    const workflow = await this.workflowFor(res, owner, params)
    if (workflow !== undefined) json(res, 200, await this.detail(req, owner, workflow))
  }

  /** `POST .../hooks/:workflow_id/:token`, without a bearer token: the token is the key. */
  async hook(req: IncomingMessage, res: ServerResponse, workflowId: string, token: string): Promise<void> {
    const found = (await this.host.store.allWorkflows()).find(entry => entry.workflow.id === workflowId)
    const given = Buffer.from(token)
    const nodeId = Object.entries(found?.workflow.hooks ?? {}).find(([, value]) => value.length === given.length && timingSafeEqual(Buffer.from(value), given))?.[0]
    if (found === undefined || nodeId === undefined) {
      notFound(res, 'No such webhook')
      return
    }
    const { owner } = found
    const workflow = liveWorkflow(found.workflow)
    if (workflow === undefined) {
      writeRequestError(res, found.workflow.paused ? new AgentsApiRequestError('This workflow is paused', 409, 'workflow_paused') : new AgentsApiRequestError('This workflow is not published', 409, 'workflow_not_published'))
      return
    }
    if (!workflow.graph.nodes.some(node => node.id === nodeId && node.kind === 'trigger' && node.fields.triggerType === 'webhook')) {
      notFound(res, 'No such webhook')
      return
    }
    let sent
    try {
      sent = await readHookBody(req, { text: MAX_HOOK_BODY, files: this.files?.maxBytes ?? MAX_HOOK_BODY })
    } catch (error: unknown) {
      if (!(error instanceof HookBodyError)) throw error
      writeRequestError(res, new AgentsApiRequestError(error.message, error.status, error.status === 413 ? 'body_too_large' : 'bad_request'))
      return
    }
    const runs = await this.host.store.workflowRuns.list(owner, workflow.id, { limit: 50 })
    if (runs.filter(run => ACTIVE_RUN_STATUSES.includes(run.status)).length >= MAX_HOOK_RUNS) {
      writeRequestError(res, new AgentsApiRequestError('Too many runs of this workflow are unfinished', 429, 'too_many_runs'))
      return
    }
    const kept: WorkflowFile[] = []
    try {
      for (const file of sent.files) kept.push(await this.files!.keep(workflow.id, file))
    } catch (error: unknown) {
      if (!(error instanceof UploadRejection)) throw error
      writeRequestError(res, new AgentsApiRequestError(error.message, error.status, error.code))
      return
    }
    const key = req.headers['idempotency-key'] ?? req.headers['x-github-delivery']
    const { run } = await this.runner.start(owner, workflow, {
      source: 'webhook',
      triggerNodeId: nodeId,
      input: runInput(sent.text, kept, sent.fields),
      ...(typeof key === 'string' && key !== '' ? { requestId: `hook:${nodeId}:${key.slice(0, 150)}` } : {}),
    })
    json(res, 202, { run_id: run.id })
  }

  /** Starts the owner's workflows whose message trigger matches. @returns their titles. */
  async message(owner: OwnerId, channel: string, text: string, messageId: string | undefined): Promise<string[]> {
    const started: string[] = []
    const said = text.trim().toLowerCase()
    for (const entry of await this.host.store.allWorkflows()) {
      const workflow = liveWorkflow(entry.workflow)
      if (entry.owner !== owner || workflow === undefined) continue
      const node = workflow.graph.nodes.find(item => item.kind === 'trigger' && item.fields.triggerType === 'message'
        && [channel, ''].includes(String(item.fields.channel ?? '')) && opensWith(said, String(item.fields.match ?? '').trim().toLowerCase()))
      if (node === undefined) continue
      await this.runner.start(owner, workflow, { source: 'message', triggerNodeId: node.id, input: text, ...(messageId === undefined ? {} : { requestId: `msg:${node.id}:${messageId}` }) })
      started.push(workflow.title)
    }
    return started
  }

  async resetHook(req: IncomingMessage, res: ServerResponse, params: Record<string, string>, owner: OwnerId): Promise<void> {
    await this.lock.run(owner, async () => {
      const workflow = await this.workflowFor(res, owner, params)
      if (workflow === undefined) return
      const nodeId = routeParam(params, 'node_id')
      if (workflow.hooks?.[nodeId] === undefined) {
        notFound(res, `Node "${nodeId}" has no webhook address`)
        return
      }
      const next: Workflow = { ...workflow, hooks: { ...workflow.hooks, [nodeId]: newToken() } }
      await this.host.store.workflows.update(owner, next.id, next)
      json(res, 200, await this.detail(req, owner, next))
    })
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
        json(res, 409, { error: { type: 'invalid_request_error', message, code: 'revision_conflict' }, current: await this.detail(req, owner, workflow) })
        return
      }
      const graph = raw.graph === undefined ? workflow.graph : await this.checkedGraph(res, owner, raw.graph)
      if (graph === undefined) return
      const at = now()
      const revision = workflow.revision + 1
      // Edits go live as before unless `publish: false` (the editor's autosave), which only moves the draft.
      const keep = raw.publish === false
      const published: Workflow['published'] =
        workflow.published === null ? (raw.publish === true ? { revision, graph, at } : null)
          : workflow.published === undefined ? (keep ? { revision: workflow.revision, graph: workflow.graph, at: workflow.updated_at } : undefined)
            : keep ? workflow.published : { revision, graph, at }
      const wasLive = workflow.published !== null
      const armed = published === null || (keep && wasLive) ? workflow.armed : armSchedules(wasLive ? workflow : undefined, graph, at)
      const next = withPublished(withPaused({ ...workflow, title: title ?? workflow.title, graph, revision, updated_at: at, ...(armed === undefined ? {} : { armed }), hooks: hooksFor(workflow.hooks, graph) }, typeof raw.paused === 'boolean' ? raw.paused : workflow.paused === true), published)
      await this.host.store.workflows.update(owner, next.id, next)
      if (JSON.stringify(graph) !== JSON.stringify(workflow.graph)) await this.addVersion(owner, next, 'auto')
      json(res, 200, wire(next))
    })
  }

  async remove(res: ServerResponse, params: Record<string, string>, owner: OwnerId): Promise<void> {
    await this.lock.run(owner, async () => {
      const workflow = await this.workflowFor(res, owner, params)
      if (workflow === undefined) return
      const runs = await this.host.store.workflowRuns.list(owner, workflow.id, { limit: 1000 })
      for (const run of runs) if (ACTIVE_RUN_STATUSES.includes(run.status)) await this.runner.cancel(owner, run.id)
      await this.host.store.deleteWorkflowData(owner, workflow.id)
      await this.files?.forget(workflow.id)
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
      const at = now()
      const next = withPaused({ ...workflow, updated_at: at, armed: armSchedules(workflow, workflow.graph, at) }, paused)
      await this.host.store.workflows.update(owner, next.id, next)
      json(res, 200, await this.detail(req, owner, next))
    })
  }

  /** Publish the draft as it is now (triggers start running it) or take the workflow back to a draft. */
  async publish(req: IncomingMessage, res: ServerResponse, params: Record<string, string>, owner: OwnerId): Promise<void> {
    const raw = await readBody(req)
    if (typeof raw.published !== 'boolean') {
      badRequest(res, 'Field "published" must be true or false')
      return
    }
    await this.lock.run(owner, async () => {
      const workflow = await this.workflowFor(res, owner, params)
      if (workflow === undefined) return
      const at = now()
      // The draft is unchanged, so the revision is too: an open editor can still save.
      const wasLive = liveWorkflow(workflow) !== undefined
      const published: Workflow['published'] = raw.published ? { revision: workflow.revision, graph: workflow.graph, at } : null
      const armed = raw.published ? armSchedules(wasLive ? workflow : undefined, workflow.graph, at) : workflow.armed
      const { paused: _paused, ...rest } = workflow
      const next = withPublished({ ...rest, updated_at: at, ...(armed === undefined ? {} : { armed }) }, published)
      await this.host.store.workflows.update(owner, next.id, next)
      json(res, 200, await this.detail(req, owner, next))
    })
  }

  async versions(res: ServerResponse, params: Record<string, string>, owner: OwnerId): Promise<void> {
    const workflow = await this.workflowFor(res, owner, params)
    if (workflow === undefined) return
    const data = (await this.host.store.workflowVersions.list(owner, workflow.id)).map(v => ({ id: v.id, at: v.created_at, kind: v.kind, revision: v.revision }))
    json(res, 200, { object: 'list', data, first_id: data[0]?.id ?? null, last_id: data.at(-1)?.id ?? null, has_more: false })
  }

  async restore(req: IncomingMessage, res: ServerResponse, params: Record<string, string>, owner: OwnerId): Promise<void> {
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
      const at = now()
      const next: Workflow = { ...workflow, graph, revision: workflow.revision + 1, updated_at: at, armed: armSchedules(workflow, graph, at), hooks: hooksFor(workflow.hooks, graph) }
      await this.host.store.workflows.update(owner, next.id, next)
      await this.addVersion(owner, next, 'restore')
      json(res, 200, await this.detail(req, owner, next))
    })
  }

  /** Brings uploads (`POST /agents/files`) into the workflow, for a run or a step test. */
  async addFiles(req: IncomingMessage, res: ServerResponse, params: Record<string, string>, owner: OwnerId): Promise<void> {
    const raw = await readBody(req)
    const workflow = await this.workflowFor(res, owner, params)
    if (workflow === undefined) return
    const files = await this.takeFiles(res, owner, workflow, raw.file_ids)
    if (files !== undefined) json(res, 200, { object: 'list', data: files })
  }

  /** @returns the references, or `undefined` after answering what is wrong. */
  private async takeFiles(res: ServerResponse, owner: OwnerId, workflow: Workflow, ids: unknown): Promise<WorkflowFile[] | undefined> {
    if (!Array.isArray(ids) || ids.length > MAX_RUN_FILES || !ids.every(id => typeof id === 'string')) {
      badRequest(res, `Give at most ${String(MAX_RUN_FILES)} ids of uploaded files`)
      return undefined
    }
    if (ids.length === 0) return []
    try {
      return await this.files!.take(owner, workflow.id, ids as string[])
    } catch (error: unknown) {
      if (error instanceof UploadRejection) writeRequestError(res, new AgentsApiRequestError(error.message, error.status, error.code))
      else if (error instanceof AgentsApiRequestError) writeRequestError(res, error)
      else throw error
      return undefined
    }
  }

  async startRun(req: IncomingMessage, res: ServerResponse, params: Record<string, string>, owner: OwnerId): Promise<void> {
    const raw = await readBody(req)
    const requestId = requestIdOf(res, raw)
    if (requestId === undefined) return
    for (const name of ['fromNodeId', 'input'] as const) {
      if (raw[name] !== undefined && typeof raw[name] !== 'string') {
        badRequest(res, `Field "${name}" must be a string`)
        return
      }
    }
    const workflow = await this.workflowFor(res, owner, params)
    if (workflow === undefined) return
    if (workflow.paused) {
      writeRequestError(res, new AgentsApiRequestError(`Workflow "${workflow.id}" is paused`, 409, 'workflow_paused'))
      return
    }
    const fromNodeId = raw.fromNodeId as string | undefined
    if (fromNodeId !== undefined && !workflow.graph.nodes.some(node => node.id === fromNodeId && !ANNOTATION_KINDS.has(node.kind))) {
      notFound(res, `Node "${fromNodeId}" not found`)
      return
    }
    const files = await this.takeFiles(res, owner, workflow, raw.files ?? [])
    if (files === undefined) return
    const { run } = await this.runner.start(owner, workflow, {
      requestId,
      ...(fromNodeId === undefined ? {} : { fromNodeId }),
      ...(raw.input === undefined && files.length === 0 ? {} : { input: runInput((raw.input as string | undefined) ?? '', files) }),
    })
    json(res, 202, runWire((await this.host.store.workflowRuns.get(owner, run.id)) ?? run))
  }

  async listRuns(res: ServerResponse, url: URL, params: Record<string, string>, owner: OwnerId): Promise<void> {
    const workflow = await this.workflowFor(res, owner, params)
    if (workflow === undefined) return
    const { limit } = listQuery(url)
    const before = url.searchParams.get('before')
    const rows = await this.host.store.workflowRuns.list(owner, workflow.id, { limit: limit + 1, ...(before ? { before } : {}) })
    const data = rows.slice(0, limit).map(runWire)
    json(res, 200, { object: 'list', data, first_id: data[0]?.id ?? null, last_id: data.at(-1)?.id ?? null, has_more: rows.length > limit })
  }

  async getRun(res: ServerResponse, params: Record<string, string>, owner: OwnerId): Promise<void> {
    const run = await this.runFor(res, owner, params)
    if (run !== undefined) await this.answerRun(res, owner, run.id)
  }

  async cancelRun(res: ServerResponse, params: Record<string, string>, owner: OwnerId): Promise<void> {
    const run = await this.runFor(res, owner, params)
    if (run === undefined) return
    json(res, 200, runWire((await this.runner.cancel(owner, run.id)) ?? run))
  }

  async retryStep(res: ServerResponse, params: Record<string, string>, owner: OwnerId): Promise<void> {
    const found = await this.runStepFor(res, owner, params)
    if (found === undefined) return
    if (!await this.runner.retry(owner, found.run.id, found.step.id)) {
      writeRequestError(res, new AgentsApiRequestError('Only the last attempt of a failed or stopped step can be retried', 409, 'step_not_retryable'))
      return
    }
    await this.answerRun(res, owner, found.run.id)
  }

  async decideStep(req: IncomingMessage, res: ServerResponse, params: Record<string, string>, owner: OwnerId): Promise<void> {
    const raw = await readBody(req)
    if (typeof raw.approved !== 'boolean') {
      badRequest(res, 'Field "approved" must be true or false')
      return
    }
    const found = await this.runStepFor(res, owner, params)
    if (found === undefined) return
    if (!await this.runner.decide(owner, found.step.id, raw.approved)) {
      writeRequestError(res, new AgentsApiRequestError('This step is not waiting for a decision', 409, 'step_not_waiting'))
      return
    }
    await this.answerRun(res, owner, found.run.id)
  }

  async getStep(res: ServerResponse, params: Record<string, string>, owner: OwnerId): Promise<void> {
    const workflow = await this.workflowFor(res, owner, params)
    if (workflow === undefined) return
    const id = routeParam(params, 'step_id')
    const step = await this.host.store.workflowSteps.get(owner, id)
    if (step?.workflow_id !== workflow.id) {
      notFound(res, `Step "${id}" not found`)
      return
    }
    json(res, 200, stepWire(step))
  }

  async runStep(req: IncomingMessage, res: ServerResponse, params: Record<string, string>, owner: OwnerId): Promise<void> {
    const raw = await readBody(req)
    if (requestIdOf(res, raw) === undefined) return
    if (raw.input !== undefined && (typeof raw.input !== 'string' || raw.input.length > MAX_HOOK_BODY)) {
      badRequest(res, `Field "input" must be a string of at most ${String(MAX_HOOK_BODY)} characters`)
      return
    }
    const results = raw.results ?? {}
    if (typeof results !== 'object' || results === null || Array.isArray(results)
      || !Object.values(results).every(value => typeof value === 'string') || JSON.stringify(results).length > MAX_RESULTS) {
      badRequest(res, `Field "results" must map node ids to text, at most ${String(MAX_RESULTS)} characters`)
      return
    }
    const workflow = await this.workflowFor(res, owner, params)
    if (workflow === undefined) return
    const nodeId = routeParam(params, 'node_id')
    // An approval alone would wait with no run to decide it in.
    if (workflow.graph.nodes.some(node => node.id === nodeId && node.kind === 'approval')) {
      badRequest(res, 'An approval step only runs inside a workflow run')
      return
    }
    const step = await this.runner.runSolo(owner, workflow, nodeId, raw.input as string | undefined, results as Record<string, string>)
    if (step === undefined) {
      notFound(res, `Node "${nodeId}" not found`)
      return
    }
    json(res, 202, stepWire((await this.host.store.workflowSteps.get(owner, step.id)) ?? step))
  }

  private async runFor(res: ServerResponse, owner: OwnerId, params: Record<string, string>): Promise<WorkflowRunRecord | undefined> {
    const workflow = await this.workflowFor(res, owner, params)
    if (workflow === undefined) return undefined
    const id = routeParam(params, 'run_id')
    const run = await this.host.store.workflowRuns.get(owner, id)
    if (run?.workflow_id !== workflow.id) {
      notFound(res, `Run "${id}" not found`)
      return undefined
    }
    return run
  }

  private async runStepFor(res: ServerResponse, owner: OwnerId, params: Record<string, string>): Promise<{ run: WorkflowRunRecord; step: WorkflowStepRecord } | undefined> {
    const run = await this.runFor(res, owner, params)
    if (run === undefined) return undefined
    const id = routeParam(params, 'step_id')
    const step = await this.host.store.workflowSteps.get(owner, id)
    if (step?.run_id !== run.id) {
      notFound(res, `Step "${id}" not found`)
      return undefined
    }
    return { run, step }
  }

  private async answerRun(res: ServerResponse, owner: OwnerId, runId: string): Promise<void> {
    const run = (await this.host.store.workflowRuns.get(owner, runId))!
    json(res, 200, { run: runWire(run), steps: (await this.host.store.workflowSteps.forRun(owner, runId)).map(stepWire) })
  }

  private async detail(req: IncomingMessage, owner: OwnerId, workflow: Workflow) {
    const forwarded = req.headers['x-forwarded-proto']
    const base = this.address.publicUrl?.replace(/\/+$/, '') ?? `${typeof forwarded === 'string' ? forwarded.split(',')[0]! : 'http'}://${req.headers.host ?? 'localhost'}`
    const triggers = await Promise.all(workflow.graph.nodes.filter(node => node.kind === 'trigger').map(async node => ({
      node_id: node.id,
      type: String(node.fields.triggerType),
      next_due_at: node.fields.triggerType === 'schedule' ? await this.runner.nextDueAt(owner, workflow, node) : null,
      ...(node.fields.triggerType === 'webhook' && workflow.hooks?.[node.id] !== undefined
        ? { hook_url: `${base}${this.address.prefix}/agents/workflows/hooks/${workflow.id}/${workflow.hooks[node.id]!}` } : {}),
    })))
    return { workflow: wire(workflow), triggers }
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
    await this.withWays(owner, nodes)
    for (const node of Array.isArray(nodes) ? nodes : []) {
      const id = (node as { fields?: { agentId?: unknown } } | null)?.fields?.agentId
      if (typeof id !== 'string') continue
      const agent = builtinAgent(id, '') ?? await this.host.store.agents.get(owner, id)
      if (agent === undefined) continue
      const refusal = this.host.outside.refusal(agent, 'workflow')
      if (refusal !== undefined) {
        writeRequestError(res, refusal)
        return undefined
      }
      known.add(id)
    }
    const check = validateGraph(value, id => known.has(id))
    if (!check.ok) {
      writeRequestError(res, new AgentsApiRequestError(check.message, 400, 'bad_request'))
      return undefined
    }
    const { nodes: graphNodes, edges, strokes } = value as WorkflowGraph
    return { nodes: graphNodes, edges, ...(strokes === undefined ? {} : { strokes }) }
  }

  /** A step of an add-on that says no ways out (one an agent wrote) gets those the add-on names. */
  private async withWays(owner: OwnerId, nodes: unknown): Promise<void> {
    for (const node of Array.isArray(nodes) ? nodes : []) {
      const item = node as { kind?: unknown; fields?: Record<string, unknown> } | null
      if (item?.kind !== 'addon' || typeof item.fields !== 'object' || item.fields === null || item.fields.ways !== undefined || typeof item.fields.addon !== 'string') continue
      const record = await this.host.store.addons.get(owner, item.fields.addon)
      const ways = record?.manifest.nodes.find(one => one.name === item.fields!.node)?.ways
      if (ways !== undefined) item.fields.ways = ways.map(way => `${way.name}: ${way.title}`).join('\n')
    }
  }

  private async addVersion(owner: OwnerId, workflow: Workflow, kind: WorkflowVersionKind): Promise<void> {
    await this.host.store.workflowVersions.insert(owner, { id: newId('wv'), workflow_id: workflow.id, revision: workflow.revision, kind, graph: workflow.graph, created_at: now() })
    await this.host.store.workflowVersions.prune(owner, workflow.id, KEPT_VERSIONS)
  }
}

/** Whether `said` begins with those whole words: "run" does not match "running". */
const opensWith = (said: string, words: string): boolean => said.startsWith(words) && !/^[\p{L}\p{N}_]/u.test(said.slice(words.length))

const newToken = (): string => randomBytes(24).toString('base64url')

/** A secret for each webhook trigger: kept while its node is there. */
function hooksFor(previous: Workflow['hooks'], graph: WorkflowGraph): NonNullable<Workflow['hooks']> {
  return Object.fromEntries(graph.nodes.filter(node => node.kind === 'trigger' && node.fields.triggerType === 'webhook').map(node => [node.id, previous?.[node.id] ?? newToken()]))
}

function wire(stored: Workflow) {
  const { armed: _armed, hooks: _hooks, published: _published, ...workflow } = stored
  return { ...workflow, ...publishView(stored) }
}

function withPublished(workflow: Workflow, published: Workflow['published']): Workflow {
  const { published: _old, ...rest } = workflow
  return published === undefined ? rest : { ...rest, published }
}

function runWire({ graph: _graph, revision: _revision, from_node_id: _from, input: _input, idempotency_key: _key, ...run }: WorkflowRunRecord): WorkflowRun {
  return run
}

/** A wait marks itself in `agent_id`; no agent runs it. */
function stepWire(step: WorkflowStepRecord): WorkflowStep {
  return step.agent_id === 'wait' ? { ...step, agent_id: null } : step
}

function requestIdOf(res: ServerResponse, raw: Record<string, unknown>): string | undefined {
  if (typeof raw.requestId === 'string' && raw.requestId !== '' && raw.requestId.length <= 200) return raw.requestId
  badRequest(res, 'Field "requestId" must be a non-empty string')
  return undefined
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
