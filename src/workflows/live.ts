/** Which version of a workflow its triggers run: the published snapshot, not the draft being edited. */
import type { Workflow, WorkflowGraph } from './types.ts'

export interface PublishedSnapshot {
  /** The draft revision it was taken from. */
  revision: number
  graph: WorkflowGraph
  at: number
}

/**
 * The workflow as its triggers see it, or `undefined` when they must not start it (paused, or never published).
 * A workflow with no `published` field predates publishing: it is live as saved, so nothing stops after an upgrade.
 */
export function liveWorkflow(workflow: Workflow): Workflow | undefined {
  if (workflow.paused || workflow.published === null) return undefined
  return workflow.published === undefined ? workflow : { ...workflow, graph: workflow.published.graph }
}

/** When it was published and whether the draft has moved on since; `published` is `null` for a draft. */
export function publishView(workflow: Workflow): { published: { revision: number; at: number } | null; changed: boolean } {
  const { published } = workflow
  if (published === null) return { published: null, changed: false }
  if (published === undefined) return { published: { revision: workflow.revision, at: workflow.updated_at }, changed: false }
  return { published: { revision: published.revision, at: published.at }, changed: JSON.stringify(published.graph) !== JSON.stringify(workflow.graph) }
}
