/** Save-time validation of a workflow graph (spec §6.3, §8.1). The first problem wins. */

import type { WorkflowGraph, WorkflowNode, WorkflowNodeKind } from './types.ts'

export const MAX_NODES = 200
export const MAX_EDGES = 400
export const MAX_COORD = 1_000_000
const MAX_TEXT = 100_000

/** Which sides of a node take a wire. */
const PORTS: Record<WorkflowNodeKind, { in: boolean; out: boolean }> = {
  trigger: { in: false, out: true },
  prompt: { in: false, out: true },
  agent: { in: true, out: true },
  llm: { in: true, out: true },
  code: { in: true, out: true },
  http: { in: true, out: true },
  set: { in: true, out: true },
  app: { in: true, out: true },
  addon: { in: true, out: true },
  tool: { in: true, out: true },
  condition: { in: true, out: true },
  switch: { in: true, out: true },
  wait: { in: true, out: true },
  approval: { in: true, out: true },
  output: { in: true, out: false },
  text: { in: false, out: false },
  note: { in: false, out: false },
  shape: { in: false, out: false },
}

/** Steps that do work: they can be retried, limited in time, run for each item, and fail into an error wire. */
export const WORKING_KINDS: ReadonlySet<WorkflowNodeKind> = new Set(['agent', 'llm', 'code', 'http', 'app', 'addon', 'tool', 'set', 'output'])
export const MAX_RETRIES = 5
const MAX_WAIT_SECONDS = 604_800
const MAX_CASES = 20

/** The cases of a `switch`, one per line. */
export const switchCases = (node: WorkflowNode): string[] =>
  [...new Set(String(node.fields.cases ?? '').split('\n').map(line => line.trim()))].filter(line => line !== '' && line !== 'else' && line !== 'error')

export const MODES = ['generate', 'decide', 'structured'] as const
export type ModelMode = typeof MODES[number]
export const FIELD_TYPES = ['string', 'number', 'boolean', 'list'] as const
export type SchemaField = { name: string; type: typeof FIELD_TYPES[number]; description: string }
export type Choice = { name: string; description: string }

/** The mode of a model step; a step with none is a plain call. */
export const nodeMode = (node: WorkflowNode): ModelMode => (MODES as readonly string[]).includes(String(node.fields.mode)) ? String(node.fields.mode) as ModelMode : 'generate'

const lines = (text: unknown): string[] => String(text ?? '').split('\n').map(line => line.trim()).filter(line => line !== '')

/** The choices of a decide step, one `name: description` per line; names are unique and never `else` or `error`. */
export const decisionChoices = (node: WorkflowNode): Choice[] => {
  const seen = new Set<string>()
  const found: Choice[] = []
  for (const line of lines(node.fields.choices)) {
    const cut = line.indexOf(':')
    const name = (cut < 0 ? line : line.slice(0, cut)).trim()
    if (name === '' || name === 'else' || name === 'error' || seen.has(name)) continue
    seen.add(name)
    found.push({ name, description: cut < 0 ? '' : line.slice(cut + 1).trim() })
  }
  return found
}

/** The ways out of an add-on's step, one `name: title` per line, copied from the add-on when the step was made. */
export const addonWays = (node: WorkflowNode): Array<{ name: string; title: string }> =>
  lines(node.fields.ways).map((line) => {
    const [name = '', ...title] = line.split(':')
    return { name: name.trim(), title: title.join(':').trim() || name.trim() }
  }).filter(way => way.name !== '' && way.name !== 'else' && way.name !== 'error')

/** The fields a structured step returns, one `name: type: description` per line. */
export const schemaFields = (node: WorkflowNode): SchemaField[] => {
  const seen = new Set<string>()
  const found: SchemaField[] = []
  for (const line of lines(node.fields.schema)) {
    const [rawName = '', rawType = '', ...rest] = line.split(':')
    const name = rawName.trim()
    if (name === '' || seen.has(name)) continue
    seen.add(name)
    const type = rawType.trim()
    found.push({ name, type: (FIELD_TYPES as readonly string[]).includes(type) ? type as SchemaField['type'] : 'string', description: rest.join(':').trim() })
  }
  return found
}

/** The branch names an edge may leave a node on, other than `error`; `undefined` is the plain way. */
export const waysOut = (node: WorkflowNode): Array<string | undefined> =>
  node.kind === 'condition' ? ['yes', 'no']
    : node.kind === 'switch' && isObject(node.fields) ? [...switchCases(node), 'else']
      : node.kind === 'llm' && isObject(node.fields) && nodeMode(node) === 'decide' ? [...decisionChoices(node).map(choice => choice.name), 'else']
        : node.kind === 'addon' && isObject(node.fields) && addonWays(node).length > 0 ? addonWays(node).map(way => way.name)
          : [undefined]

export const NODE_KINDS = Object.keys(PORTS) as WorkflowNodeKind[]
export const ANNOTATION_KINDS: ReadonlySet<WorkflowNodeKind> = new Set(['text', 'note', 'shape'])
export const CONDITION_OPERATORS = ['equals', 'contains', 'not_contains', 'starts_with', 'matches', 'greater_than', 'less_than', 'empty', 'not_empty', 'length_gt'] as const
export const TRIGGER_TYPES = ['manual', 'schedule', 'webhook', 'message', 'workflow'] as const
export const CODE_LANGUAGES = ['python', 'javascript'] as const
export const HTTP_METHODS = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'] as const

const oneOf = (values: readonly string[], value: unknown) => values.includes(String(value))

export type GraphCheck = { ok: true } | { ok: false; message: string }

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value)
const isNumber = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value)

function scheduleOk(value: unknown): boolean {
  if (!isObject(value)) return false
  if (value.kind === 'every') return Number.isInteger(value.minutes) && (value.minutes as number) >= 1
  if (value.kind === 'at') return isNumber(value.at) && value.at > 0
  if (value.kind !== 'daily') return false
  const inRange = (n: unknown, max: number) => Number.isInteger(n) && (n as number) >= 0 && (n as number) <= max
  if (!inRange(value.hour, 23) || !inRange(value.minute, 59)) return false
  if (value.tz === undefined) return true
  if (typeof value.tz !== 'string') return false
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: value.tz })
    return true
  } catch {
    return false
  }
}

/** @returns what is wrong with one node's own fields, or `undefined`. */
function nodeProblem(node: WorkflowNode, agentIdKnown: (id: string) => boolean): string | undefined {
  if (!isObject(node.at) || !isNumber(node.at.x) || !isNumber(node.at.y) || Math.abs(node.at.x) > MAX_COORD || Math.abs(node.at.y) > MAX_COORD) return 'position is out of range'
  if (!isObject(node.fields)) return 'fields must be an object'
  for (const [name, value] of Object.entries(node.fields)) {
    if (!['string', 'number', 'boolean'].includes(typeof value)) return `field "${name}" must be text, a number or a boolean`
    if (typeof value === 'string' && value.length > MAX_TEXT) return `field "${name}" is too long`
  }
  const { fields } = node
  if (node.schedule !== undefined && (node.kind !== 'trigger' || !scheduleOk(node.schedule))) return 'schedule is not valid'
  if (node.kind === 'trigger' && !oneOf(TRIGGER_TYPES, fields.triggerType)) return `triggerType must be one of ${TRIGGER_TYPES.join(', ')}`
  if (node.kind === 'trigger' && fields.triggerType === 'message' && String(fields.match ?? '').trim() === '') return 'say what a message must start with'
  if (node.kind === 'trigger' && fields.triggerType === 'workflow' && String(fields.workflowId ?? '') === '') return 'choose the workflow to follow'
  if (node.kind === 'trigger' && fields.triggerType === 'workflow' && !oneOf(['done', 'failed', 'any'], fields.on)) return 'on must be done, failed or any'
  if (node.kind === 'code' && !oneOf(CODE_LANGUAGES, fields.language)) return 'language must be python or javascript'
  if (node.kind === 'http' && !oneOf(HTTP_METHODS, fields.method)) return `method must be one of ${HTTP_METHODS.join(', ')}`
  if (node.kind === 'trigger' && fields.triggerType === 'schedule' && node.schedule === undefined) return 'schedule is missing'
  if (node.kind === 'agent' && (typeof fields.agentId !== 'string' || !agentIdKnown(fields.agentId))) return 'unknown agent'
  if (node.kind === 'condition' && !(CONDITION_OPERATORS as readonly string[]).includes(String(fields.operator))) return `operator must be one of ${CONDITION_OPERATORS.join(', ')}`
  if (node.kind === 'output' && fields.target !== 'notify') return 'target must be notify'
  const whole = (value: unknown, min: number, max: number) => value === undefined || (Number.isInteger(value) && (value as number) >= min && (value as number) <= max)
  if (node.kind === 'wait' && (fields.seconds === undefined || !whole(fields.seconds, 1, MAX_WAIT_SECONDS))) return `seconds must be 1 to ${MAX_WAIT_SECONDS}`
  // Half-typed steps save (the editor saves as you type); running them says what is missing.
  if (node.kind === 'app' && !/^[A-Z0-9_]{0,128}$/.test(String(fields.tool ?? ''))) return 'tool is not an action slug'
  if (node.kind === 'addon' && addonWays(node).length > MAX_CASES) return `at most ${MAX_CASES} ways out`
  if (node.kind === 'switch' && switchCases(node).length > MAX_CASES) return `at most ${MAX_CASES} cases`
  if (node.kind === 'llm' && fields.mode !== undefined && !oneOf(MODES, fields.mode)) return `mode must be one of ${MODES.join(', ')}`
  if (node.kind === 'llm' && lines(fields.choices).some(line => ['else', 'error'].includes(line.split(':')[0]!.trim()))) return 'a choice cannot be called else or error'
  if (node.kind === 'llm' && fields.minProbability !== undefined && !(typeof fields.minProbability === 'number' && fields.minProbability >= 0 && fields.minProbability <= 1)) return 'minProbability must be 0 to 1'
  if (node.kind === 'llm' && decisionChoices(node).length > MAX_CASES) return `at most ${MAX_CASES} choices`
  if (WORKING_KINDS.has(node.kind)) {
    if (!whole(fields.retries, 0, MAX_RETRIES)) return `retries must be 0 to ${MAX_RETRIES}`
    if (!whole(fields.retrySeconds, 0, 600)) return 'retrySeconds must be 0 to 600'
    if (!whole(fields.timeoutSeconds, 1, 3600)) return 'timeoutSeconds must be 1 to 3600'
    if (fields.onError !== undefined && fields.onError !== 'stop' && fields.onError !== 'continue') return 'onError must be stop or continue'
  }
  return undefined
}

/**
 * @param graph - untrusted value from a request.
 * @param agentIdKnown - whether the owner can see an agent id.
 * @returns the first problem, or `ok`.
 */
export function validateGraph(graph: unknown, agentIdKnown: (id: string) => boolean): GraphCheck {
  const fail = (message: string): GraphCheck => ({ ok: false, message })
  if (!isObject(graph) || !Array.isArray(graph.nodes) || !Array.isArray(graph.edges)) return fail('graph needs nodes and edges')
  if (graph.strokes !== undefined && !Array.isArray(graph.strokes)) return fail('strokes must be a list')
  if (graph.nodes.length > MAX_NODES) return fail(`at most ${MAX_NODES} nodes`)
  if (graph.edges.length > MAX_EDGES) return fail(`at most ${MAX_EDGES} edges`)
  for (const [index, node] of graph.nodes.entries()) {
    if (!isObject(node) || typeof node.id !== 'string' || node.id === '') return fail(`node ${index} needs an id`)
    if (!Object.hasOwn(PORTS, String(node.kind))) return fail(`unknown node kind "${String(node.kind)}"`)
  }
  const nodes = new Map<string, WorkflowNode>()
  for (const node of (graph as unknown as WorkflowGraph).nodes) {
    if (nodes.has(node.id)) return fail(`duplicate node id "${node.id}"`)
    nodes.set(node.id, node)
  }
  const edges = graph.edges as unknown[]
  const seen = new Set<string>()
  const next = new Map<string, string[]>()
  for (const [index, edge] of edges.entries()) {
    if (!isObject(edge) || typeof edge.id !== 'string' || typeof edge.from !== 'string' || typeof edge.to !== 'string') return fail(`edge ${index} needs an id, from and to`)
    const from = nodes.get(edge.from)
    const to = nodes.get(edge.to)
    if (from === undefined || to === undefined) return fail(`edge "${edge.id}" points at missing node "${from === undefined ? edge.from : edge.to}"`)
    for (const end of [from, to]) if (ANNOTATION_KINDS.has(end.kind)) return fail(`"${end.id}" is an annotation and takes no wires`)
    if (!PORTS[from.kind].out) return fail(`"${from.id}" has no output`)
    if (!PORTS[to.kind].in) return fail(`"${to.id}" takes no input`)
    if (edge.type !== 'text') return fail(`edge "${edge.id}" has type "${String(edge.type)}"; only text is supported`)
    const ways = waysOut(from)
    const error = edge.branch === 'error' && WORKING_KINDS.has(from.kind)
    if (!error && !ways.includes(edge.branch as string | undefined)) {
      if (from.kind === 'condition') return fail(`edge "${edge.id}" out of a condition needs a yes or no branch`)
      if (from.kind === 'switch') return fail(`edge "${edge.id}" out of a switch needs one of its cases or else`)
      if (from.kind === 'llm' && ways.length > 1) return fail(`edge "${edge.id}" out of a decide step needs one of its choices or else`)
      if (from.kind === 'addon' && ways[0] !== undefined) return fail(`edge "${edge.id}" out of "${from.id}" needs one of its ways: ${ways.join(', ')}`)
      return fail(`edge "${edge.id}": only a condition or a switch has branches`)
    }
    const key = JSON.stringify([edge.from, edge.to, edge.branch ?? null])
    if (seen.has(key)) return fail(`duplicate edge from "${edge.from}" to "${edge.to}"`)
    seen.add(key)
    next.set(edge.from, [...(next.get(edge.from) ?? []), edge.to])
  }
  const state = new Map<string, 'open' | 'done'>()
  const cycleAt = (id: string): string | undefined => {
    if (state.get(id) === 'done') return undefined
    if (state.get(id) === 'open') return id
    state.set(id, 'open')
    for (const child of next.get(id) ?? []) {
      const found = cycleAt(child)
      if (found !== undefined) return found
    }
    state.set(id, 'done')
    return undefined
  }
  for (const id of nodes.keys()) {
    const found = cycleAt(id)
    if (found !== undefined) return fail(`workflow cycle at "${found}"`)
  }
  for (const node of nodes.values()) {
    const problem = nodeProblem(node, agentIdKnown)
    if (problem !== undefined) return fail(`node "${node.id}": ${problem}`)
  }
  return { ok: true }
}
