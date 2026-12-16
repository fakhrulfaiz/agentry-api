import { describe, expect, it } from 'vitest'
import { decisionChoices, nodeMode, schemaFields, validateGraph } from '../src/workflows/graph.ts'
import type { WorkflowEdge, WorkflowNode, WorkflowNodeKind } from '../src/workflows/types.ts'

const node = (id: string, kind: WorkflowNodeKind, fields: WorkflowNode['fields'] = {}): WorkflowNode => ({ id, kind, at: { x: 0, y: 0 }, fields })
const edge = (from: string, to: string, branch?: 'yes' | 'no'): WorkflowEdge => ({ id: `${from}-${to}-${branch ?? ''}`, from, to, type: 'text', ...(branch ? { branch } : {}) })
const known = (id: string) => id === 'agent_1'
const check = (nodes: unknown[], edges: unknown[] = []) => validateGraph({ nodes, edges }, known)

const trigger = node('t', 'trigger', { triggerType: 'manual' })
const prompt = node('p', 'prompt', { text: 'hi' })
const test = node('c', 'condition', { operator: 'not_empty' })
const out = node('o', 'output', { target: 'notify' })

describe('validateGraph', () => {
  it('accepts the newer triggers and steps', () => {
    const nodes = [
      node('h', 'trigger', { triggerType: 'webhook' }), node('m', 'trigger', { triggerType: 'message', match: 'deploy' }),
      node('w', 'trigger', { triggerType: 'workflow', workflowId: 'wf_2', on: 'failed' }),
      node('k', 'code', { language: 'python', code: '' }), node('g', 'http', { method: 'GET', url: 'https://example.com' }),
    ]
    expect(check(nodes, [edge('h', 'k'), edge('k', 'g')])).toEqual({ ok: true })
  })

  it.each<[WorkflowNode, RegExp]>([
    [node('m', 'trigger', { triggerType: 'message', match: '  ' }), /start with/],
    [node('w', 'trigger', { triggerType: 'workflow', on: 'done' }), /choose the workflow/],
    [node('k', 'code', { language: 'ruby' }), /python or javascript/],
    [node('g', 'http', { method: 'TRACE' }), /method must be/],
  ])('refuses a half-filled %#', (bad, message) => {
    expect(check([bad])).toEqual({ ok: false, message: expect.stringMatching(message) })
  })

  it('accepts a full graph', () => {
    const agent = node('a', 'agent', { agentId: 'agent_1' })
    const nodes = [trigger, prompt, test, agent, out, node('n', 'note', { text: 'why' })]
    expect(check(nodes, [edge('t', 'c'), edge('p', 'c'), edge('c', 'a', 'yes'), edge('c', 'o', 'no'), edge('a', 'o')])).toEqual({ ok: true })
  })

  it.each<[string, unknown[], unknown[], RegExp]>([
    ['a graph that is not nodes and edges', [null], [], /node 0/],
    ['an unknown kind', [{ ...trigger, kind: 'image' }], [], /unknown node kind "image"/],
    ['a repeated node id', [trigger, trigger], [], /duplicate node id "t"/],
    ['an edge to nowhere', [trigger], [edge('t', 'missing')], /missing node "missing"/],
    ['a wired annotation', [trigger, node('n', 'note')], [edge('t', 'n')], /"n" is an annotation/],
    ['a wire into a trigger', [trigger, prompt], [edge('p', 't')], /"t" takes no input/],
    ['a wire out of an output', [out, test], [edge('o', 'c')], /"o" has no output/],
    ['a wire that is not text', [trigger, test], [{ ...edge('t', 'c'), type: 'image' }], /type "image"/],
    ['a condition edge without a branch', [test, out], [edge('c', 'o')], /needs a yes or no branch/],
    ['a branch on another node', [trigger, out], [edge('t', 'o', 'yes')], /only a condition or a switch has branches/],
    ['the same wire twice', [trigger, out], [edge('t', 'o'), { ...edge('t', 'o'), id: 'again' }], /duplicate edge/],
    ['a cycle', [node('x', 'llm', { prompt: 'a' }), node('y', 'llm', { prompt: 'b' })], [edge('x', 'y'), edge('y', 'x')], /workflow cycle at "[xy]"/],
    ['an agent the owner cannot see', [node('a', 'agent', { agentId: 'agent_2' })], [], /node "a": unknown agent/],
    ['a bad condition operator', [node('c', 'condition', { operator: 'regex' })], [], /node "c": operator/],
    ['a bad schedule', [{ ...trigger, schedule: { kind: 'every', minutes: 0 } }], [], /node "t": schedule/],
    ['another output target', [node('o', 'output', { target: 'channel' })], [], /node "o": target/],
    ['a node far off the canvas', [{ ...prompt, at: { x: 2_000_000, y: 0 } }], [], /node "p": position/],
    ['a field that is too long', [node('p', 'prompt', { text: 'x'.repeat(100_001) })], [], /node "p": field "text" is too long/],
    ['too many nodes', Array.from({ length: 201 }, (_, i) => node(`n${i}`, 'note')), [], /at most 200 nodes/],
    ['too many edges', [trigger], Array.from({ length: 401 }, () => edge('t', 't')), /at most 400 edges/],
  ])('rejects %s', (_name, nodes, edges, message) => {
    expect(check(nodes, edges)).toEqual({ ok: false, message: expect.stringMatching(message) })
  })
})

describe('model step modes', () => {
  const router = (fields: WorkflowNode['fields'] = {}) => node('r', 'llm', { mode: 'decide', choices: 'billing: money\nsupport: broken', ...fields })
  const wire = (to: string, branch: string): WorkflowEdge => ({ id: `r-${to}-${branch}`, from: 'r', to, type: 'text', branch })

  it('accepts an edge out of a decide step on one of its choices or else', () => {
    const nodes = [trigger, router(), node('o1', 'output', { target: 'notify' }), node('o2', 'output', { target: 'notify' })]
    expect(check(nodes, [edge('t', 'r'), wire('o1', 'billing'), wire('o2', 'else')])).toEqual({ ok: true })
  })

  it('rejects an edge out of a decide step on a name that is not a choice', () => {
    const result = check([trigger, router(), out], [edge('t', 'r'), wire('o', 'sales')])
    expect(result.ok).toBe(false)
  })

  it('rejects an unknown mode, more than 20 choices, and a choice called else or error', () => {
    expect(check([router({ mode: 'magic' })]).ok).toBe(false)
    const many = Array.from({ length: 21 }, (_, i) => `c${i}`).join('\n')
    expect(check([router({ choices: many })]).ok).toBe(false)
    expect(check([router({ choices: 'else: x' })]).ok).toBe(false)
    expect(check([router({ choices: 'error' })]).ok).toBe(false)
    expect(check([router({ minProbability: 2 })]).ok).toBe(false)
    expect(check([router({ minProbability: 0.4 })]).ok).toBe(true)
  })

  it('reads choices as name: description lines, trimmed and unique', () => {
    const choices = decisionChoices(router({ choices: ' billing : money, refunds \nbilling: again\n\nsupport' }))
    expect(choices).toEqual([{ name: 'billing', description: 'money, refunds' }, { name: 'support', description: '' }])
  })

  it('reads structured fields as name: type: description lines', () => {
    expect(schemaFields(node('s', 'llm', { mode: 'structured', schema: 'total: number: the amount\ntags: list\nwho' }))).toEqual([
      { name: 'total', type: 'number', description: 'the amount' }, { name: 'tags', type: 'list', description: '' }, { name: 'who', type: 'string', description: '' },
    ])
  })

  it('treats an llm node without a mode as generate and gives its edges no branch', () => {
    expect(nodeMode(node('g', 'llm'))).toBe('generate')
    expect(check([trigger, node('g', 'llm'), out], [edge('t', 'g'), edge('g', 'o')])).toEqual({ ok: true })
    expect(check([trigger, node('g', 'llm'), out], [edge('t', 'g'), { ...edge('g', 'o'), branch: 'else' }]).ok).toBe(false)
  })
})
