/**
 * Walks a run's pinned graph (spec §7). Everything a run has done is in its step rows, so each
 * pass ("pump") reads them and starts whatever has become ready; pause, retry and recovery are
 * the same pass. Passes of one run happen one at a time.
 */

import { randomUUID } from 'node:crypto'
import type { OwnerId } from '../auth/authenticator.ts'
import { OwnerLock } from '../kanban/lock.ts'
import type { Store } from '../store/store.ts'
import { evalCondition } from './conditions.ts'
import { ANNOTATION_KINDS } from './graph.ts'
import { fill, type Refs } from './refs.ts'
import { latestDue, nextDue } from './schedule.ts'
import type { Workflow, WorkflowEdge, WorkflowGraph, WorkflowNode, WorkflowRunRecord, WorkflowRunSource, WorkflowRunStatus, WorkflowStepRecord } from './types.ts'

const CANCELLED = 'run cancelled'
const TERMINAL: ReadonlySet<WorkflowRunStatus> = new Set(['done', 'failed', 'stopped'])

export const DEFAULT_MAX_CONCURRENT_STEPS = 4
export const DEFAULT_MAX_STEPS_PER_RUN = 500
/** How many workflows may start one another in a row. */
export const MAX_CHAIN = 5

/** The fields the runner fills references into; `http` fills its own, and `code` is never filled. */
const FILLED: Partial<Record<WorkflowNode['kind'], readonly string[]>> = {
  prompt: ['text'], agent: ['prompt', 'instructions'], llm: ['prompt', 'system'], output: ['title', 'message'], condition: ['value'],
}
const USES_INPUT = /\{\{\s*input(\.[^{}]*)?\}\}/

export interface StepContext {
  owner: OwnerId
  workflow: { id: string; title: string }
  runId: string | null
  stepId: string
  node: WorkflowNode
  /** The text of the steps wired into this one. */
  input: string
  /** What `{{}}` may name here. */
  refs: Refs
  /** Aborted when the run is cancelled. */
  signal: AbortSignal
  setSession(sessionId: string): Promise<void>
  /** Whether the step's chat is waiting for the owner. */
  setWaiting(waiting: boolean): Promise<void>
}

export interface WorkflowRunnerDeps {
  store: () => Store
  executeAgentStep(step: StepContext): Promise<{ output: string }>
  executeLlmStep(step: StepContext): Promise<{ output: string }>
  executeCodeStep?(step: StepContext): Promise<{ output: string }>
  executeHttpStep?(step: StepContext): Promise<{ output: string }>
  notify(owner: OwnerId, item: { key: string; title: string; detail: string }): Promise<void>
  maxConcurrentSteps?: number
  maxStepsPerRun?: number
  now?: () => number
  logger?: { warn(message: string): void }
}

export interface StartOptions {
  triggerNodeId?: string
  fromNodeId?: string
  input?: string
  /** Idempotency key: the same one starts one run. */
  requestId?: string
  source?: WorkflowRunSource
}

interface RunSubject {
  owner: OwnerId
  workflow: { id: string; title: string }
  /** The graph step names come from: the run's own snapshot. */
  graph?: WorkflowGraph
}

const newId = (prefix: string): string => `${prefix}_${randomUUID().replaceAll('-', '')}`
const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error))
const nameOf = (node: WorkflowNode): string => String(node.fields.stepName ?? node.id)

/** The nodes a run walks: all of them, what follows `fromNodeId`, or, with several triggers, what one leads to (and what feeds that). */
function nodesOfRun(run: WorkflowRunRecord): WorkflowNode[] {
  const { nodes, edges } = run.graph
  const steps = nodes.filter(node => !ANNOTATION_KINDS.has(node.kind))
  const reach = (from: string[], next: (id: string) => string[]) => {
    const seen = new Set<string>()
    const open = [...from]
    for (let id = open.pop(); id !== undefined; id = open.pop()) {
      if (seen.has(id)) continue
      seen.add(id)
      open.push(...next(id))
    }
    return seen
  }
  const down = (id: string) => edges.filter(edge => edge.from === id).map(edge => edge.to)
  if (run.from_node_id !== null) {
    const after = reach([run.from_node_id], down)
    return steps.filter(node => after.has(node.id))
  }
  // A trigger only picks a part of the graph when there is another one to tell it apart from.
  if (run.trigger_node_id === null || steps.filter(node => node.kind === 'trigger').length < 2) return steps
  const after = reach([run.trigger_node_id], down)
  const triggers = new Set(steps.filter(node => node.kind === 'trigger' && node.id !== run.trigger_node_id).map(node => node.id))
  const all = reach([...after], id => edges.filter(edge => edge.to === id && !triggers.has(edge.from)).map(edge => edge.from))
  return steps.filter(node => all.has(node.id))
}

/** The last attempt per node; a step skipped by a cancel does not count, so a retry runs it. */
function latestByNode(steps: readonly WorkflowStepRecord[]): Map<string, WorkflowStepRecord> {
  const latest = new Map<string, WorkflowStepRecord>()
  for (const step of steps) {
    if (step.status === 'skipped' && step.error === CANCELLED) latest.delete(step.node_id)
    else latest.set(step.node_id, step)
  }
  return latest
}

export class WorkflowRunner {
  private readonly locks = new OwnerLock()
  private readonly starts = new OwnerLock()
  private readonly inflight = new Set<Promise<void>>()
  private readonly controllers = new Map<string, AbortController>()
  private readonly waiting = new Set<string>()
  private recovered = false

  constructor(private readonly deps: WorkflowRunnerDeps) {}

  /** Resolves when no step is being executed. */
  async whenIdle(): Promise<void> {
    while (this.inflight.size > 0) await Promise.all([...this.inflight])
  }

  async start(owner: OwnerId, workflow: Workflow, options: StartOptions): Promise<{ run: WorkflowRunRecord; created: boolean }> {
    const store = this.deps.store()
    const result = await this.starts.run(workflow.id, async () => {
      const [last] = await store.workflowRuns.list(owner, workflow.id, { limit: 1 })
      const source = options.source ?? 'manual'
      const manual = workflow.graph.nodes.find(node => node.kind === 'trigger' && node.fields.triggerType === 'manual')
      return store.workflowRuns.insert(owner, {
        id: newId('wr'),
        workflow_id: workflow.id,
        number: (last?.number ?? 0) + 1,
        // With several triggers and none named, a manual run walks the whole graph.
        trigger_node_id: options.triggerNodeId ?? (options.fromNodeId === undefined ? manual?.id ?? null : null),
        source,
        status: 'running',
        error: null,
        started_at: this.now(),
        ended_at: null,
        graph: workflow.graph,
        revision: workflow.revision,
        from_node_id: options.fromNodeId ?? null,
        input: options.input ?? null,
        idempotency_key: options.requestId ?? null,
      })
    })
    if (result.created) await this.advance(owner, result.run.id)
    return result
  }

  /** @returns whether this call decided the step (false: it was not waiting). */
  async decide(owner: OwnerId, stepId: string, approved: boolean): Promise<boolean> {
    const store = this.deps.store()
    const step = await store.workflowSteps.get(owner, stepId)
    if (step === undefined) return false
    const patch: Partial<WorkflowStepRecord> = approved
      ? { status: 'done', output: step.input, ended_at: this.now() }
      : { status: 'failed', error: 'declined by owner', ended_at: this.now() }
    if (await store.workflowSteps.transition(owner, stepId, ['approval'], patch) === undefined) return false
    if (step.run_id !== null) await this.advance(owner, step.run_id)
    return true
  }

  /** Runs a failed or stopped step again. @returns false when it is not the node's last attempt or did not stop. */
  async retry(owner: OwnerId, runId: string, stepId: string): Promise<boolean> {
    return this.locks.run(runId, async () => {
      const store = this.deps.store()
      const run = await store.workflowRuns.get(owner, runId)
      const workflow = run === undefined ? undefined : await store.workflows.get(owner, run.workflow_id)
      if (run === undefined || workflow === undefined) return false
      const steps = await store.workflowSteps.forRun(owner, runId)
      const step = latestByNode(steps).get(steps.find(item => item.id === stepId)?.node_id ?? '')
      if (step?.id !== stepId || (step.status !== 'failed' && step.status !== 'stopped')) return false
      const node = run.graph.nodes.find(item => item.id === step.node_id)!
      const next: WorkflowRunRecord = { ...run, status: 'running', error: null, ended_at: null }
      await store.workflowRuns.update(owner, next)
      await this.startStep({ owner, workflow, graph: next.graph }, next, node, step.attempt + 1, this.inputsFor(next, node, latestByNode(steps)))
      await this.pump(owner, runId)
      return true
    })
  }

  async cancel(owner: OwnerId, runId: string): Promise<WorkflowRunRecord | undefined> {
    return this.locks.run(runId, async () => {
      const store = this.deps.store()
      const run = await store.workflowRuns.get(owner, runId)
      if (run === undefined || TERMINAL.has(run.status)) return run
      await store.workflowRuns.update(owner, { ...run, status: 'stopping' })
      const steps = await store.workflowSteps.forRun(owner, runId)
      for (const step of steps) {
        this.controllers.get(step.id)?.abort()
        await store.workflowSteps.transition(owner, step.id, ['running', 'approval'], { status: 'stopped', ended_at: this.now() })
      }
      const latest = latestByNode(steps)
      for (const node of nodesOfRun(run)) {
        if (latest.has(node.id)) continue
        await store.workflowSteps.insert(owner, this.stepRow(run.workflow_id, run.id, node, 1, { status: 'skipped', error: CANCELLED }))
      }
      const stopped: WorkflowRunRecord = { ...run, status: 'stopped', ended_at: this.now() }
      await store.workflowRuns.update(owner, stopped)
      return stopped
    })
  }

  /** Runs one node on its own; only `prompt` nodes wired into it give it text. */
  async runSolo(owner: OwnerId, workflow: Workflow, nodeId: string): Promise<WorkflowStepRecord | undefined> {
    const node = workflow.graph.nodes.find(item => item.id === nodeId && !ANNOTATION_KINDS.has(item.kind))
    if (node === undefined) return undefined
    const input = workflow.graph.edges
      .filter(edge => edge.to === nodeId)
      .map(edge => workflow.graph.nodes.find(item => item.id === edge.from)!)
      .filter(item => item.kind === 'prompt')
      .map(item => String(item.fields.text ?? ''))
      .join('\n\n')
    return this.startStep({ owner, workflow }, { id: null, input: null }, node, 1, [{ name: '', text: input }])
  }

  workflow(owner: OwnerId, id: string): Promise<Workflow | undefined> {
    return this.deps.store().workflows.get(owner, id)
  }

  /** When a trigger node next fires, or `null` when it will not. */
  async nextDueAt(owner: OwnerId, workflow: Workflow, node: WorkflowNode): Promise<number | null> {
    if (workflow.paused || node.schedule === undefined) return null
    const { after, last } = await this.countingFrom(owner, workflow, node)
    return node.schedule.kind === 'at' && last === node.schedule.at ? null : nextDue(node.schedule, after)
  }

  /** The plugin's timer: recovers once after a start, then starts the runs that are due. */
  async tick(): Promise<void> {
    if (!this.recovered) {
      await this.recover()
      this.recovered = true
    }
    for (const { owner, workflow } of await this.deps.store().allWorkflows()) {
      try {
        await this.fireDue(owner, workflow)
      } catch (error: unknown) {
        this.deps.logger?.warn(`workflow ${workflow.id} schedule: ${messageOf(error)}`)
      }
    }
  }

  /**
   * Fails what a restart cut off, so it can be retried, and carries on with the rest. A prompt is
   * never sent again by itself.
   */
  async recover(): Promise<void> {
    const store = this.deps.store()
    for (const { owner, step } of await store.workflowSteps.running()) {
      if (this.controllers.has(step.id)) continue
      const run = step.run_id === null ? undefined : await store.workflowRuns.get(owner, step.run_id)
      const error = run?.status === 'approval' && step.session_id !== null ? 'interrupted: session approval lost on restart' : 'interrupted by API restart'
      await store.workflowSteps.transition(owner, step.id, ['running'], { status: 'failed', error, ended_at: this.now() })
    }
    for (const { owner, run } of await store.workflowRuns.active()) {
      if (run.status === 'stopping') await this.cancel(owner, run.id)
      else await this.advance(owner, run.id)
    }
  }

  private async countingFrom(owner: OwnerId, workflow: Workflow, node: WorkflowNode): Promise<{ after: number; last: number | undefined }> {
    const run = await this.deps.store().workflowRuns.lastScheduled(owner, workflow.id, node.id)
    const key = run?.idempotency_key?.split(':').at(-1)
    const last = key === undefined ? undefined : Number(key)
    return { after: Math.max(last ?? 0, workflow.armed?.[node.id]?.at ?? workflow.updated_at), last }
  }

  private async fireDue(owner: OwnerId, workflow: Workflow): Promise<void> {
    if (workflow.paused) return
    for (const node of workflow.graph.nodes) {
      if (node.kind !== 'trigger' || node.fields.triggerType !== 'schedule' || node.schedule === undefined) continue
      const { after, last } = await this.countingFrom(owner, workflow, node)
      if (node.schedule.kind === 'at' && last === node.schedule.at) continue
      const due = latestDue(node.schedule, after, this.now())
      if (due === undefined) continue
      // One at a time per trigger: a run waiting for an approval must not collect more behind it.
      const previous = await this.deps.store().workflowRuns.lastScheduled(owner, workflow.id, node.id)
      if (previous !== undefined && !TERMINAL.has(previous.status)) continue
      await this.start(owner, workflow, { source: 'schedule', triggerNodeId: node.id, requestId: `sched:${node.id}:${String(due)}` })
    }
  }

  private now(): number {
    return this.deps.now?.() ?? Math.floor(Date.now() / 1000)
  }

  private advance(owner: OwnerId, runId: string): Promise<void> {
    return this.locks.run(runId, () => this.pump(owner, runId))
  }

  /** One pass over a run. Call only while holding the run's lock. */
  private async pump(owner: OwnerId, runId: string): Promise<void> {
    const store = this.deps.store()
    const run = await store.workflowRuns.get(owner, runId)
    if (run === undefined || run.status === 'stopping' || TERMINAL.has(run.status)) return
    const workflow = await store.workflows.get(owner, run.workflow_id)
    if (workflow === undefined) return
    const nodes = nodesOfRun(run)
    const inRun = new Set(nodes.map(node => node.id))
    const max = this.deps.maxConcurrentSteps ?? DEFAULT_MAX_CONCURRENT_STEPS
    const cap = this.deps.maxStepsPerRun ?? DEFAULT_MAX_STEPS_PER_RUN
    let limit = run.error
    let steps = await store.workflowSteps.forRun(owner, runId)
    for (let progressed = true; progressed && limit === null;) {
      progressed = false
      for (const node of nodes) {
        const latest = latestByNode(steps)
        if (latest.has(node.id)) continue
        const incoming = run.from_node_id === node.id ? [] : run.graph.edges.filter(edge => edge.to === node.id && inRun.has(edge.from))
        const states = incoming.map(edge => edgeState(edge, latest))
        if (states.includes('open')) continue
        const skipped = incoming.length > 0 && !states.includes('taken')
        const occupies = !skipped && ['agent', 'llm', 'code', 'http', 'output'].includes(node.kind)
        if (occupies && [...latest.values()].filter(step => step.status === 'running').length >= max) continue
        if (steps.length >= cap) {
          limit = `step limit reached (${String(cap)})`
          break
        }
        const attempt = steps.filter(step => step.node_id === node.id).length + 1
        if (skipped) await store.workflowSteps.insert(owner, this.stepRow(workflow.id, runId, node, attempt, { status: 'skipped' }))
        else await this.startStep({ owner, workflow, graph: run.graph }, run, node, attempt, this.inputsFor(run, node, latest))
        steps = await store.workflowSteps.forRun(owner, runId)
        progressed = true
      }
    }

    const last = [...latestByNode(steps).values()]
    const failed = last.find(step => step.status === 'failed')
    let status: WorkflowRunStatus
    if (last.some(step => step.status === 'approval' || this.waiting.has(step.id))) status = 'approval'
    else if (last.some(step => step.status === 'running')) status = 'running'
    else if (limit !== null || failed !== undefined) status = 'failed'
    else status = last.some(step => step.status === 'stopped') ? 'stopped' : 'done'
    const error = limit ?? (status === 'failed' ? failed?.error ?? null : null)
    await store.workflowRuns.update(owner, { ...run, status, error, ended_at: TERMINAL.has(status) ? this.now() : null })
    if (status === 'done' || status === 'failed') {
      const output = status === 'done' ? steps.findLast(step => step.status === 'done')?.output ?? '' : error ?? ''
      await this.follow(owner, run, status, output).catch((error: unknown) => { this.deps.logger?.warn(`workflow ${workflow.id} followers: ${messageOf(error)}`) })
    }
  }

  /** Starts the owner's workflows triggered by this one finishing. */
  private async follow(owner: OwnerId, run: WorkflowRunRecord, status: 'done' | 'failed', input: string): Promise<void> {
    const depth = Number(/^after:(\d+):/.exec(run.idempotency_key ?? '')?.[1] ?? 0)
    if (depth >= MAX_CHAIN) return
    for (const entry of await this.deps.store().allWorkflows()) {
      const { workflow } = entry
      if (entry.owner !== owner || workflow.id === run.workflow_id || workflow.paused) continue
      for (const node of workflow.graph.nodes) {
        if (node.kind !== 'trigger' || node.fields.triggerType !== 'workflow' || node.fields.workflowId !== run.workflow_id) continue
        if (node.fields.on !== 'any' && node.fields.on !== status) continue
        await this.start(owner, workflow, { source: 'workflow', triggerNodeId: node.id, input, requestId: `after:${String(depth + 1)}:${node.id}:${run.id}` })
      }
    }
  }

  /** The text of the taken wires into `node`, with the name of the step each came from. */
  private inputsFor(run: WorkflowRunRecord, node: WorkflowNode, latest: Map<string, WorkflowStepRecord>): Array<{ name: string; text: string }> {
    return run.graph.edges
      .filter(edge => edge.to === node.id && edgeState(edge, latest) === 'taken')
      .map(edge => ({ from: edge.from, name: nameOf(run.graph.nodes.find(item => item.id === edge.from)!), text: latest.get(edge.from)!.output ?? '' }))
      .sort((a, b) => Number(b.from === node.fields.source) - Number(a.from === node.fields.source))
  }

  private stepRow(workflowId: string, runId: string | null, node: WorkflowNode, attempt: number, patch: Partial<WorkflowStepRecord>): WorkflowStepRecord {
    const status = patch.status ?? 'running'
    const ended = status === 'running' || status === 'approval' ? null : this.now()
    return {
      id: newId('ws'),
      workflow_id: workflowId,
      run_id: runId,
      node_id: node.id,
      attempt,
      agent_id: node.kind === 'agent' ? String(node.fields.agentId) : null,
      session_id: null,
      status,
      output: null,
      branch: null,
      error: null,
      started_at: status === 'skipped' ? null : this.now(),
      ended_at: ended,
      input: null,
      ...patch,
    }
  }

  private async startStep(subject: RunSubject, run: { id: string | null; input: string | null }, node: WorkflowNode, attempt: number, inputs: Array<{ name: string; text: string }>): Promise<WorkflowStepRecord> {
    const { owner, workflow } = subject
    const given = inputs.filter(item => item.text !== '')
    // A chat is told where each input came from, even a single one.
    const input = given.length > 1 || (node.kind === 'agent' && given.length > 0) ? given.map(item => `--- input from ${item.name} ---\n${item.text}`).join('\n\n') : given[0]?.text ?? ''
    const before = run.id === null ? [] : await this.deps.store().workflowSteps.forRun(owner, run.id)
    const byName = new Map<string, string>()
    for (const done of latestByNode(before).values()) {
      const source = done.status === 'done' ? subject.graph?.nodes.find(item => item.id === done.node_id) : undefined
      if (source !== undefined) byName.set(nameOf(source), done.output ?? '')
    }
    const refs: Refs = { input: given.length > 1 ? input : given[0]?.text ?? '', byName }
    const filled: WorkflowNode = { ...node, fields: { ...node.fields } }
    for (const name of FILLED[node.kind] ?? []) {
      const value = filled.fields[name]
      if (typeof value === 'string') filled.fields[name] = fill(value, refs)
    }
    // A text that says where the input goes does not get it appended too.
    const placed = (node.kind === 'agent' || node.kind === 'llm') && (FILLED[node.kind] ?? []).some(name => USES_INPUT.test(String(node.fields[name] ?? '')))
    let patch: Partial<WorkflowStepRecord>
    if (node.kind === 'trigger') patch = { status: 'done', output: run.input ?? '' }
    else if (node.kind === 'prompt') patch = { status: 'done', output: String(filled.fields.text ?? '') }
    else if (node.kind === 'condition') {
      const tested = inputs[0]?.text ?? ''
      patch = { status: 'done', input: tested, output: tested, branch: evalCondition(String(node.fields.operator), String(filled.fields.value ?? ''), tested, String(node.fields.path ?? '')) }
    } else if (node.kind === 'approval') {
      patch = { status: 'approval', input: run.id === null ? String(node.fields.message ?? '') : input }
    } else patch = { status: 'running', input }
    const step = this.stepRow(workflow.id, run.id, node, attempt, patch)
    await this.deps.store().workflowSteps.insert(owner, step)
    if (step.status === 'running') this.execute(subject, step, filled, placed ? '' : input, refs)
    return step
  }

  private execute({ owner, workflow }: RunSubject, step: WorkflowStepRecord, node: WorkflowNode, input: string, refs: Refs): void {
    const controller = new AbortController()
    this.controllers.set(step.id, controller)
    const context: StepContext = {
      owner,
      workflow: { id: workflow.id, title: workflow.title },
      runId: step.run_id,
      stepId: step.id,
      node,
      input,
      refs,
      signal: controller.signal,
      setSession: async (sessionId) => { await this.deps.store().workflowSteps.transition(owner, step.id, ['running'], { session_id: sessionId }) },
      setWaiting: async (waiting) => {
        if (waiting === this.waiting.has(step.id)) return
        if (waiting) this.waiting.add(step.id)
        else this.waiting.delete(step.id)
        if (step.run_id !== null) await this.advance(owner, step.run_id)
      },
    }
    const work = async () => {
      let patch: Partial<WorkflowStepRecord>
      try {
        const { output } = node.kind === 'agent' ? await this.deps.executeAgentStep(context)
          : node.kind === 'llm' ? await this.deps.executeLlmStep(context)
            : node.kind === 'code' ? await this.executor('executeCodeStep')(context)
              : node.kind === 'http' ? await this.executor('executeHttpStep')(context)
                : await this.sendNotice(context)
        patch = { status: 'done', output }
      } catch (error: unknown) {
        patch = { status: 'failed', error: messageOf(error) }
      }
      this.controllers.delete(step.id)
      this.waiting.delete(step.id)
      // A cancelled step is no longer running, so a late answer is dropped here.
      await this.deps.store().workflowSteps.transition(owner, step.id, ['running'], { ...patch, ended_at: this.now() })
      if (step.run_id !== null) await this.advance(owner, step.run_id)
    }
    const tracked: Promise<void> = work()
      .catch((error: unknown) => { this.deps.logger?.warn(`workflow step ${step.id}: ${messageOf(error)}`) })
      .finally(() => { this.inflight.delete(tracked) })
    this.inflight.add(tracked)
  }

  private executor(name: 'executeCodeStep' | 'executeHttpStep'): (step: StepContext) => Promise<{ output: string }> {
    const run = this.deps[name]
    if (run === undefined) throw new Error('this server cannot run that step')
    return run
  }

  private async sendNotice({ owner, workflow, node, input, stepId }: StepContext): Promise<{ output: string }> {
    const detail = String(node.fields.message ?? '') || input
    const step = node.fields.stepName === undefined ? '' : `: ${String(node.fields.stepName)}`
    await this.deps.notify(owner, { key: stepId, title: String(node.fields.title ?? '') || `${workflow.title}${step}`, detail })
    return { output: detail }
  }
}

/** `open` while the source has not finished well; `dead` when it was skipped or took the other branch. */
function edgeState(edge: WorkflowEdge, latest: Map<string, WorkflowStepRecord>): 'open' | 'taken' | 'dead' {
  const source = latest.get(edge.from)
  if (source?.status === 'skipped') return 'dead'
  if (source?.status !== 'done') return 'open'
  return edge.branch === undefined || edge.branch === source.branch ? 'taken' : 'dead'
}
