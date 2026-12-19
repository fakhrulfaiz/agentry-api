import { describe, expect, it } from 'vitest'
import { liveWorkflow, publishView } from '../src/workflows/live.ts'
import type { Workflow, WorkflowGraph } from '../src/workflows/types.ts'

const graph = (text: string): WorkflowGraph => ({ nodes: [{ id: 'p', kind: 'prompt', at: { x: 0, y: 0 }, fields: { text } }], edges: [] })
const flow = (extra: Partial<Workflow> = {}): Workflow => ({ id: 'wf', title: 'T', graph: graph('draft'), revision: 3, format: 1, created_at: 1, updated_at: 2, ...extra })

describe('what triggers run', () => {
  it('runs the published snapshot, not the draft', () => {
    const live = liveWorkflow(flow({ published: { revision: 2, graph: graph('live'), at: 5 } }))
    expect(live?.graph.nodes[0]?.fields.text).toBe('live')
  })

  it('runs nothing for a draft or a paused workflow', () => {
    expect(liveWorkflow(flow({ published: null }))).toBeUndefined()
    expect(liveWorkflow(flow({ paused: true, published: { revision: 3, graph: graph('x'), at: 5 } }))).toBeUndefined()
  })

  it('treats a workflow from before publishing as live as saved', () => {
    expect(liveWorkflow(flow())?.graph.nodes[0]?.fields.text).toBe('draft')
    expect(publishView(flow())).toEqual({ published: { revision: 3, at: 2 }, changed: false })
  })

  it('says a draft is not published and when the draft moved past the snapshot', () => {
    expect(publishView(flow({ published: null }))).toEqual({ published: null, changed: false })
    expect(publishView(flow({ published: { revision: 2, graph: graph('live'), at: 5 } }))).toEqual({ published: { revision: 2, at: 5 }, changed: true })
    expect(publishView(flow({ published: { revision: 3, graph: graph('draft'), at: 5 } })).changed).toBe(false)
  })
})
