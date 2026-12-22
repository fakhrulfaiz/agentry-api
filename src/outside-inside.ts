/**
 * What an outside agent is made of (its graph or crew), for a client that draws it. A provider's plugin may offer it as an
 * optional service on the DSH context, `outside-agents:<provider id>`. Everything it hands over was written by whoever made
 * the agent: the shape is checked here, sizes are bounded, and unknown fields are dropped.
 */

/** The service a plugin provides as `outside-agents:<provider id>`. `id` is the agent's own id, without the provider. */
export interface OutsideDescriber {
  /** What DSH's model list has no field for. */
  list?(): Promise<ReadonlyArray<{ id: string; framework?: unknown; model?: unknown }>>
  /** `error` is a sentence for a person and carries no address or credential; `gone` says there is no such agent. */
  describe(id: string, options: { signal: AbortSignal; refresh: boolean }): Promise<{ view: unknown; page?: unknown } | { error: string; gone?: boolean }>
}

export const describerName = (provider: string): string => `outside-agents:${provider}`

export interface InsideTool {
  name: string
  description: string
  args: Array<{ name: string; type: string; description: string; default: string | null }>
}

export interface InsideNode {
  id: string
  /** `start`, `end`, `function`, `tools`, `graph`, `chain` or `step`; a client shows another word as a step. */
  kind: string
  file?: string
  line?: number
  source?: string
  /** Where the code comes from when it is not a file of the agent. */
  from?: string
  /** It can stop to ask the person something. */
  asks?: true
  prompts?: Array<{ name: string; text: string }>
  tools?: InsideTool[]
  graph?: InsideGraph
}

export interface InsideGraph {
  nodes: InsideNode[]
  edges: Array<{ from: string; to: string; conditional: boolean; label: string }>
}

export interface InsideCrew {
  process: string
  members: Array<{ role: string; goal: string; backstory: string; model: string; tools: InsideTool[] }>
  /** `agent` is an index in `members`, `context` indexes in `tasks`; `context_named` when the author chose them. */
  tasks: Array<{ name: string; description: string; expected_output: string; agent: number | null; context: number[]; context_named: boolean; tools: InsideTool[] }>
}

export interface OutsideInside {
  /** The agent loads. When false, `problem` says why and `where` in which file. */
  ok: boolean
  problem?: string
  where?: { file: string; line: number | null }
  entry?: string
  packages: string[] | null
  /** Names only, never a value. */
  env: Array<{ name: string; set: boolean }>
  warnings: string[]
  graph?: InsideGraph
  crew?: InsideCrew
  /** Where a person changes the agent. `local`: opens only in a browser on the service's own computer. */
  page?: { url: string; local: boolean }
  /** Something was left out because it was too long or too much. */
  truncated?: true
}

const NAME = 200
const TEXT = 20_000
const NODES = 300
const EDGES = 1000
const DEPTH = 5
const LIST = 100
const ALL_TEXT = 1_000_000

// Control characters, and the ones that make text read in another order than it is written.
// eslint-disable-next-line no-control-regex
const HIDDEN = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u200e\u200f\u202a-\u202e\u2066-\u2069]/gu

/** Text from a plugin without characters a person cannot see. */
export const visible = (text: string): string => text.replace(HIDDEN, '')

type Row = Record<string, unknown>
const isRow = (value: unknown): value is Row => typeof value === 'object' && value !== null && !Array.isArray(value)

/** Copies what is known out of a plugin's answer, counting what it lets through. */
class Reader {
  truncated = false
  #nodes = 0
  #text = 0

  text(value: unknown, max: number): string {
    if (typeof value !== 'string') return ''
    const room = Math.max(0, Math.min(max, ALL_TEXT - this.#text))
    const kept = value.length > room ? value.slice(0, room) : value
    if (kept.length < value.length) this.truncated = true
    this.#text += kept.length
    return kept.replace(/\r\n?/gu, '\n').replace(HIDDEN, '')
  }

  /** One line. */
  name(value: unknown): string {
    return this.text(value, NAME).replace(/\s+/gu, ' ').trim()
  }

  list<T>(value: unknown, max: number, read: (row: Row) => T | undefined): T[] {
    if (!Array.isArray(value)) return []
    if (value.length > max) this.truncated = true
    return value.slice(0, max).flatMap((row) => {
      const kept = isRow(row) ? read(row) : undefined
      return kept === undefined ? [] : [kept]
    })
  }

  names(value: unknown): string[] {
    return this.list(Array.isArray(value) ? value.map(name => ({ name })) : [], LIST, row => this.name(row['name']) || undefined)
  }

  tools(value: unknown): InsideTool[] {
    return this.list(value, LIST, tool => ({
      name: this.name(tool['name']),
      description: this.text(tool['description'], TEXT),
      args: this.list(tool['args'], LIST, arg => ({
        name: this.name(arg['name']),
        type: this.name(arg['type']),
        description: this.text(arg['description'], TEXT),
        default: typeof arg['default'] === 'string' ? this.name(arg['default']) : null,
      })),
    }))
  }

  /** A node's id is compared with the edges' ends, so it is kept as it is; one that is too long is left out. */
  id(value: unknown): string | undefined {
    if (typeof value === 'string' && value !== '' && value.length <= NAME) return value.replace(HIDDEN, '')
    this.truncated = true
    return undefined
  }

  graph(value: unknown, depth = 0): InsideGraph | undefined {
    if (!isRow(value) || !Array.isArray(value['nodes'])) return undefined
    const seen = new Set<string>()
    const nodes = this.list(value['nodes'], NODES, (node): InsideNode | undefined => {
      const id = this.id(node['id'])
      if (id === undefined || seen.has(id)) return undefined
      if (this.#nodes >= NODES) { this.truncated = true; return undefined }
      this.#nodes += 1
      seen.add(id)
      const inner = depth + 1 < DEPTH ? this.graph(node['graph'], depth + 1) : undefined
      if (inner === undefined && isRow(node['graph'])) this.truncated = true
      const prompts = this.list(node['prompts'], LIST, prompt => ({ name: this.name(prompt['name']), text: this.text(prompt['text'], TEXT) }))
      const tools = this.tools(node['tools'])
      return {
        id,
        kind: this.name(node['kind']) || 'step',
        ...(typeof node['file'] === 'string' ? { file: this.name(node['file']) } : {}),
        ...(Number.isSafeInteger(node['line']) ? { line: node['line'] as number } : {}),
        ...(typeof node['source'] === 'string' ? { source: this.text(node['source'], TEXT) } : {}),
        ...(typeof node['from'] === 'string' ? { from: this.name(node['from']) } : {}),
        ...(node['asks'] === true ? { asks: true as const } : {}),
        ...(prompts.length === 0 ? {} : { prompts }),
        ...(tools.length === 0 ? {} : { tools }),
        ...(inner === undefined ? {} : { graph: inner }),
      }
    })
    const edges = this.list(value['edges'], EDGES, (edge) => {
      const from = this.id(edge['from'])
      const to = this.id(edge['to'])
      if (from === undefined || to === undefined || !seen.has(from) || !seen.has(to)) return undefined
      return { from, to, conditional: edge['conditional'] === true, label: this.name(edge['label']) }
    })
    return { nodes, edges }
  }

  crew(value: unknown): InsideCrew | undefined {
    if (!isRow(value) || !Array.isArray(value['members']) || !Array.isArray(value['tasks'])) return undefined
    const members = this.list(value['members'], LIST, member => ({
      role: this.name(member['role']),
      goal: this.text(member['goal'], TEXT),
      backstory: this.text(member['backstory'], TEXT),
      model: this.name(member['model']),
      tools: this.tools(member['tools']),
    }))
    const count = Math.min(value['tasks'].length, LIST)
    const within = (index: unknown, length: number): index is number => Number.isSafeInteger(index) && (index as number) >= 0 && (index as number) < length
    const tasks = this.list(value['tasks'], LIST, task => ({
      name: this.name(task['name']),
      description: this.text(task['description'], TEXT),
      expected_output: this.text(task['expected_output'], TEXT),
      agent: within(task['agent'], members.length) ? task['agent'] : null,
      context: Array.isArray(task['context']) ? task['context'].slice(0, LIST).filter((index): index is number => within(index, count)) : [],
      context_named: task['named'] === true,
      tools: this.tools(task['tools']),
    }))
    return { process: this.name(value['process']), members, tasks }
  }
}

/** An address a client may open in a new tab: http or https, without a sign-in in it. */
function pageOf(value: unknown): { url: string; local: boolean } | undefined {
  if (!isRow(value) || typeof value['url'] !== 'string' || value['url'].length > 2000 || !URL.canParse(value['url'])) return undefined
  const url = new URL(value['url'])
  if ((url.protocol !== 'http:' && url.protocol !== 'https:') || url.username !== '' || url.password !== '') return undefined
  return { url: url.href, local: value['local'] === true }
}

/** @returns `undefined` when the answer is not a description at all. */
export function readInside(view: unknown, page: unknown): OutsideInside | undefined {
  if (!isRow(view) || typeof view['ok'] !== 'boolean') return undefined
  const read = new Reader()
  const where = view['where']
  const graph = read.graph(view['graph'])
  const crew = graph === undefined ? read.crew(view['crew']) : undefined
  const link = pageOf(page)
  const out: OutsideInside = {
    ok: view['ok'],
    ...(view['ok'] ? {} : { problem: read.text(view['problem'], 2000).trim() || 'This agent does not load.' }),
    ...(isRow(where) && typeof where['file'] === 'string' ? { where: { file: read.name(where['file']), line: Number.isSafeInteger(where['line']) ? where['line'] as number : null } } : {}),
    ...(typeof view['entry'] === 'string' && view['entry'] !== '' ? { entry: read.name(view['entry']) } : {}),
    packages: Array.isArray(view['packages']) ? read.names(view['packages']) : null,
    env: read.list(view['env'], LIST, row => typeof row['name'] === 'string' ? { name: read.name(row['name']), set: row['set'] === true } : undefined),
    warnings: read.names(view['warnings']),
    ...(graph === undefined ? {} : { graph }),
    ...(crew === undefined ? {} : { crew }),
    ...(link === undefined ? {} : { page: link }),
  }
  return read.truncated ? { ...out, truncated: true } : out
}
