import { describe, expect, it, vi } from 'vitest'
import { ownerId } from '../src/auth/authenticator.ts'
import { WorkflowRunner, type StepContext } from '../src/workflows/runner.ts'
import { armSchedules, nextDue } from '../src/workflows/schedule.ts'
import type { Workflow, WorkflowEdge, WorkflowNode, WorkflowSchedule } from '../src/workflows/types.ts'
import { MemoryStore } from './support/memory-store.ts'

const A = ownerId('alice')
const at = (text: string) => Date.parse(text) / 1000

describe('nextDue', () => {
  const after = at('2026-03-28T10:00:00Z')
  it.each<[string, WorkflowSchedule, number]>([
    ['every', { kind: 'every', minutes: 5 }, after + 300],
    ['at', { kind: 'at', at: 42 }, 42],
    ['daily later today', { kind: 'daily', hour: 12, minute: 30 }, at('2026-03-28T12:30:00Z')],
    ['daily tomorrow', { kind: 'daily', hour: 10, minute: 0 }, at('2026-03-29T10:00:00Z')],
    ['daily in a zone, across its clock change', { kind: 'daily', hour: 9, minute: 0, tz: 'Europe/London' }, at('2026-03-29T08:00:00Z')],
  ])('%s', (_name, schedule, expected) => {
    expect(nextDue(schedule, after)).toBe(expected)
  })
})

const trigger: WorkflowNode = { id: 't', kind: 'trigger', at: { x: 0, y: 0 }, fields: { triggerType: 'schedule' }, schedule: { kind: 'every', minutes: 10 } }

async function setup(extra: WorkflowNode[] = [], edges: WorkflowEdge[] = []) {
  const store = new MemoryStore()
  await store.ensureOwner(A)
  const graph = { nodes: [trigger, ...extra], edges }
  const workflow: Workflow = { id: 'wf_1', title: 'Flow', graph, revision: 1, format: 1, created_at: 0, updated_at: 0, armed: armSchedules(undefined, graph, 0) }
  await store.workflows.create(A, workflow)
  const clock = { now: 0 }
  const llm = vi.fn((_step: StepContext) => new Promise<{ output: string }>(() => undefined))
  const runner = new WorkflowRunner({ store: () => store, executeAgentStep: llm, executeLlmStep: llm, notify: async () => undefined, now: () => clock.now })
  const runs = async () => (await store.workflowRuns.list(A, 'wf_1', { limit: 100 })).map(run => [run.source, run.trigger_node_id, run.status, run.idempotency_key])
  return { store, runner, workflow, clock, runs }
}

describe('schedules', () => {
  it('a draft never fires, and a published one fires from the snapshot, not the draft', async () => {
    const { store, runner, workflow, clock, runs } = await setup()
    await store.workflows.update(A, 'wf_1', { ...workflow, published: null })
    clock.now = 5000
    await runner.tick()
    expect(await runs()).toEqual([])
    const slow: WorkflowNode = { ...trigger, schedule: { kind: 'every', minutes: 1000 } }
    await store.workflows.update(A, 'wf_1', { ...workflow, graph: { nodes: [slow], edges: [] }, published: { revision: 1, graph: workflow.graph, at: 0 } })
    await runner.tick()
    expect(await runs()).toHaveLength(1)
  })

  it('fires when due, once however long the server was down, and counts on from that time', async () => {
    const { runner, clock, runs } = await setup()
    await runner.tick()
    clock.now = 599
    await runner.tick()
    expect(await runs()).toEqual([])
    clock.now = 600 * 7 + 30
    await runner.tick()
    await runner.tick()
    expect(await runs()).toEqual([['schedule', 't', 'done', 'sched:t:4200']])
    expect(await runner.nextDueAt(A, (await runner.workflow(A, 'wf_1'))!, trigger)).toBe(4800)
  })

  it('a paused workflow never fires, and a resumed one waits a full interval', async () => {
    const { store, runner, clock, runs, workflow } = await setup()
    await store.workflows.update(A, 'wf_1', { ...workflow, paused: true })
    clock.now = 10_000
    await runner.tick()
    expect(await runs()).toEqual([])
    await store.workflows.update(A, 'wf_1', { ...workflow, armed: armSchedules({ ...workflow, paused: true }, workflow.graph, 10_000) })
    await runner.tick()
    expect(await runs()).toEqual([])
    clock.now = 10_600
    await runner.tick()
    expect(await runs()).toHaveLength(1)
  })

  it('keeps its timer through edits that leave the schedule alone', () => {
    const before = { graph: { nodes: [trigger], edges: [] }, armed: { t: { at: 5, spec: JSON.stringify(trigger.schedule) } } }
    expect(armSchedules(before, { nodes: [{ ...trigger, at: { x: 9, y: 9 } }], edges: [] }, 99).t!.at).toBe(5)
    expect(armSchedules(before, { nodes: [{ ...trigger, schedule: { kind: 'every', minutes: 1 } }], edges: [] }, 99).t!.at).toBe(99)
  })

  it('does not stack up runs behind one that is still waiting', async () => {
    const { runner, clock, runs } = await setup([{ id: 'ok', kind: 'approval', at: { x: 0, y: 0 }, fields: {} }], [{ id: 'e', from: 't', to: 'ok', type: 'text' }])
    clock.now = 600
    await runner.tick()
    clock.now = 1200
    await runner.tick()
    expect(await runs()).toHaveLength(1)
  })
})

describe('recovery after a restart', () => {
  it('fails the step that was running, without sending it again, and leaves approvals waiting', async () => {
    const node = (id: string, kind: WorkflowNode['kind']): WorkflowNode => ({ id, kind, at: { x: 0, y: 0 }, fields: {} })
    const { store, runner, workflow } = await setup([node('l', 'llm'), node('ok', 'approval'), node('after', 'llm')], [{ id: 'e', from: 'ok', to: 'after', type: 'text' }])
    const { run } = await runner.start(A, workflow, {})

    const sent = vi.fn(async () => ({ output: 'again' }))
    // The clock stays at 0, so the schedule is not due and only the recovery acts.
    const restarted = new WorkflowRunner({ store: () => store, executeAgentStep: sent, executeLlmStep: sent, notify: async () => undefined, now: () => 0 })
    await restarted.tick()
    await restarted.whenIdle()
    const steps = Object.fromEntries((await store.workflowSteps.forRun(A, run.id)).map(step => [step.node_id, [step.status, step.error]]))
    expect(steps).toEqual({ t: ['done', null], l: ['failed', 'interrupted by API restart'], ok: ['approval', null] })
    expect(sent).not.toHaveBeenCalled()
    expect((await store.workflowRuns.get(A, run.id))!.status).toBe('approval')

    const waiting = (await store.workflowSteps.forRun(A, run.id)).find(step => step.node_id === 'ok')!
    await restarted.decide(A, waiting.id, true)
    await restarted.whenIdle()
    expect((await store.workflowRuns.get(A, run.id))!.status).toBe('failed')
    expect(sent).toHaveBeenCalledTimes(1)
  })
})
