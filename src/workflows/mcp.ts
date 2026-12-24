/**
 * The workflow routes as MCP tools, so an agent (Claude Code, Codex, any MCP client) can build, run
 * and fix workflows. Streamable HTTP, answered in plain JSON with no session. Each tool is a call of
 * a REST route with the caller's own key, so the checks are the same. Deciding an approval step is
 * left out on purpose: that is a person's answer.
 */
import { randomUUID } from 'node:crypto'
import type { AddonWire } from '../addons/addons.ts'
import { ok, RestToolError, text, type Call, type OnDemandTool, type RestTool } from '../on-demand-tools.ts'
import type { McpServerRecord } from '../types.ts'
import { CODE_LANGUAGES, CONDITION_OPERATORS, HTTP_METHODS, NODE_KINDS } from './graph.ts'
import type { WorkflowEdge, WorkflowGraph, WorkflowNode, WorkflowRun, WorkflowStep } from './types.ts'

const PROTOCOLS = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05']
const OUTPUT_PREVIEW = 4_000
const WAIT_SECONDS = 50
const MAX_WAIT_SECONDS = 280

const GUIDE = `A workflow is a graph: {"nodes": [...], "edges": [...]}.

Node: {"id": "unique", "kind": "...", "fields": {...}}. Leave "at" out and nodes are placed for you.
Field values are text, numbers or true/false. Give every step a unique "stepName".
Edge: {"from": "nodeId", "to": "nodeId", "branch": "..."}; "branch" only out of a condition (yes, no), a switch (a case or else), a model step in decide mode (one of its choices or else), or a failing step (error).
No cycles. To repeat a step over a list use "each".

References, in any text field: {{input}} (what the wires carry), {{Step name}}, {{Step name.field}}, {{Step name.list.0.field}}, and {{item}} / {{item.field}} / {{index}} inside a step with "each".

Kinds and their fields (${NODE_KINDS.join(', ')}):
- trigger: triggerType = manual | schedule | webhook | message | workflow. schedule also needs "schedule" on the node (not in fields): {"kind":"every","minutes":60} or {"kind":"daily","hour":9,"minute":0,"tz":"Asia/Kuala_Lumpur"} or {"kind":"at","at":<epoch seconds>}. message: match (first words), channel. workflow: workflowId, on = done | failed | any.
- prompt: text (fixed text or JSON to start from; takes no input).
- llm: prompt, system, provider, model (empty = default). One model call.
- agent: agentId (see list_agents), prompt. A whole agent chat with its tools.
- code: language = ${CODE_LANGUAGES.join(' | ')}, code, sandboxId (see list_sandboxes, or "throwaway" for a fresh offline container with Python and pandas). Input is on stdin, earlier results are in steps.json, printed text is the output (print JSON for fields).
- http: method = ${HTTP_METHODS.join(' | ')}, url (host written out, public addresses only, redirects not followed), headers ("Name: value" per line), body. {{secret:NAME}} uses a Vault value.
- set: values ("name: value" per line), output is a JSON object.
- app: tool (action slug, see find_app_actions), args (a JSON object as text).
- addon: a step of an add-on (see list_addon_steps): addon (id), node (its name), and each of its fields as "with.<field>". A file field takes a reference to a file. Steps with ways out branch on their names.
- tool: one tool of a connected MCP server (see list_tools): server (id), tool, args (a JSON object as text).
- condition: operator = ${CONDITION_OPERATORS.join(' | ')}, value, path (field of the input to test).
- switch: value (what to test), cases (one per line).
- wait: seconds. approval: message (waits for the owner to approve in the web app).
- output: target = "notify", title, message (tells the owner; takes no output wire).
- note: text (a comment on the canvas, no wires).

Files: a run started with files, or a webhook that got some, hands on {"text": "...", "files": [{"file", "name", "media_type", "bytes"}]}. {{input.files.0}} is the first one; for all of them use each = {{input.files}} and {{item}}. An agent step gets the files it is handed as attachments.

Working steps (llm, agent, code, http, app, addon, tool, set, output) also take: each (a reference to a list), retries (0-5), retrySeconds, timeoutSeconds, onError = stop | continue.

Test with run_step (one step, using the last run's data) before run_workflow. http, app, addon, tool and output steps act for real.`

const ID = { id: text('Workflow id') }
const GRAPH = { type: 'object', description: 'The whole graph, {nodes, edges}; read workflow_guide first', properties: { nodes: { type: 'array', items: { type: 'object' } }, edges: { type: 'array', items: { type: 'object' } } }, required: ['nodes', 'edges'] }

/** Positions for nodes that came without: columns by depth, keeping those already placed. */
function placed(graph: WorkflowGraph, current?: WorkflowGraph): WorkflowGraph {
  if (!Array.isArray(graph?.nodes) || !Array.isArray(graph.edges)) return graph
  const depths = new Map<string, number>()
  const depth = (id: string, seen: Set<string>): number => {
    if (depths.has(id)) return depths.get(id)!
    if (seen.has(id)) return 0
    seen.add(id)
    const found = Math.max(0, ...graph.edges.filter(edge => edge.to === id).map(edge => depth(edge.from, seen) + 1))
    depths.set(id, found)
    return found
  }
  const taken = new Map<number, number>()
  const nodes = graph.nodes.map((node: WorkflowNode) => {
    if (node === null || typeof node !== 'object' || node.at !== undefined) return node
    const known = current?.nodes.find(item => item.id === node.id)?.at
    if (known !== undefined) return { ...node, at: known }
    const column = depth(node.id, new Set())
    const row = taken.get(column) ?? 0
    taken.set(column, row + 1)
    return { ...node, at: { x: column * 280, y: row * 140 } }
  })
  const edges = graph.edges.map((edge: WorkflowEdge) => edge === null || typeof edge !== 'object' ? edge
    : { ...edge, id: edge.id ?? `e_${edge.from}_${edge.to}${edge.branch === undefined ? '' : `_${edge.branch}`}`, type: edge.type ?? 'text' })
  return { ...graph, nodes, edges }
}

const at = (id: unknown): string => `/agents/workflows/${encodeURIComponent(String(id))}`
const short = (value: string | null | undefined): string | null | undefined =>
  typeof value === 'string' && value.length > OUTPUT_PREVIEW ? `${value.slice(0, OUTPUT_PREVIEW)}… (${String(value.length)} characters; get_step gives all)` : value

/** The workflow's name for an approval card. */
async function titled(call: Call, id: unknown): Promise<string> {
  const { body } = await call('GET', at(id))
  return typeof body?.workflow?.title === 'string' ? `"${String(body.workflow.title)}"` : String(id)
}

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))

/** Asks again until `busy` is false or the time is up. */
async function settle<T>(read: () => Promise<T>, busy: (value: T) => boolean, seconds: unknown): Promise<T> {
  const limit = Date.now() + Math.min(Math.max(Number(seconds ?? WAIT_SECONDS) || 0, 0), MAX_WAIT_SECONDS) * 1000
  let value = await read()
  for (let pause = 50; busy(value) && Date.now() < limit; pause = Math.min(pause * 2, 1000)) {
    await sleep(pause)
    value = await read()
  }
  return value
}

/** A run with each step named, and long texts cut. */
async function runView(call: Call, id: unknown, runId: string, seconds: unknown) {
  const detail = await settle<{ run: WorkflowRun; steps: WorkflowStep[] }>(() => ok(call, 'GET', `${at(id)}/runs/${runId}`), value => value.run.status === 'running' || value.run.status === 'stopping', seconds)
  const { workflow } = await ok(call, 'GET', at(id))
  const names = new Map((workflow.graph as WorkflowGraph).nodes.map(node => [node.id, String(node.fields.stepName ?? node.id)]))
  return {
    run: detail.run,
    steps: detail.steps.map(step => ({ step: names.get(step.node_id) ?? step.node_id, id: step.id, node_id: step.node_id, status: step.status, output: short(step.output), ...(step.error ? { error: step.error } : {}), ...(step.branches?.length ? { branches: step.branches } : step.branch ? { branch: step.branch } : {}) })),
    ...(detail.run.status === 'approval' ? { note: 'Waiting for the owner to approve in the web app.' } : {}),
  }
}

const TOOLS: Record<string, RestTool> = {
  workflow_guide: { description: 'How to write a workflow graph: node kinds, their fields, wires and references. Read it before creating or changing one.', reads: true, run: async () => GUIDE },
  list_workflows: { description: 'The workflows, newest change first, with their last run.', reads: true, run: async (_args, call) => (await ok(call, 'GET', '/agents/workflows?limit=100')).data },
  get_workflow: { description: 'One workflow: graph, revision and triggers (with webhook addresses).', properties: ID, required: ['id'], reads: true, run: async ({ id }, call) => ok(call, 'GET', at(id)) },
  create_workflow: {
    description: 'Make a workflow. Triggers start working at once unless paused.',
    properties: { title: text('Name'), graph: GRAPH, paused: { type: 'boolean' } },
    required: ['title', 'graph'],
    says: async ({ title }) => `Make the workflow "${String(title)}"`,
    run: async ({ title, graph, paused }, call) => ok(call, 'POST', '/agents/workflows', { title, graph: placed(graph), ...(paused === true ? { paused } : {}) }),
  },
  update_workflow: {
    description: 'Change a workflow. A graph replaces the whole graph. baseRevision is the revision you read; if the owner changed it since, this fails.',
    properties: { ...ID, baseRevision: { type: 'number' }, title: text('New name'), graph: GRAPH, paused: { type: 'boolean' } },
    required: ['id', 'baseRevision'],
    says: async ({ id, paused, graph }, call) => `Change the workflow ${await titled(call, id)}${paused === true ? ' and pause it' : paused === false && graph === undefined ? ' and switch it on' : ''}`,
    run: async ({ id, baseRevision, title, graph, paused }, call) => {
      const current = graph === undefined ? undefined : (await ok(call, 'GET', at(id))).workflow.graph as WorkflowGraph
      return ok(call, 'PUT', at(id), { baseRevision, ...(title === undefined ? {} : { title }), ...(graph === undefined ? {} : { graph: placed(graph, current) }), ...(paused === undefined ? {} : { paused }) })
    },
  },
  delete_workflow: { description: 'Delete a workflow and its runs. This cannot be undone.', properties: ID, required: ['id'], says: async ({ id }, call) => `Delete the workflow ${await titled(call, id)} and its runs`, run: async ({ id }, call) => ok(call, 'DELETE', at(id)) },
  run_workflow: {
    description: 'Run a workflow and wait for it (up to waitSeconds). Its steps act for real.',
    properties: { ...ID, input: text('What the trigger hands on'), waitSeconds: { type: 'number', description: `Default ${String(WAIT_SECONDS)}, at most ${String(MAX_WAIT_SECONDS)}` } },
    required: ['id'],
    says: async ({ id }, call) => `Run the workflow ${await titled(call, id)}`,
    run: async ({ id, input, waitSeconds }, call) => {
      const run = await ok(call, 'POST', `${at(id)}/runs`, { requestId: randomUUID(), ...(input === undefined ? {} : { input }) })
      return runView(call, id, run.id, waitSeconds)
    },
  },
  get_run: {
    description: 'A run and its steps; the latest run when run_id is left out.',
    properties: { ...ID, run_id: text('Run id') },
    required: ['id'],
    reads: true,
    run: async ({ id, run_id }, call) => {
      const runId = run_id ?? (await ok(call, 'GET', `${at(id)}/runs?limit=1`)).data[0]?.id
      if (runId === undefined) return { note: 'This workflow has not run.' }
      return runView(call, id, String(runId), 0)
    },
  },
  cancel_run: { description: 'Stop a running run.', properties: { ...ID, run_id: text('Run id') }, required: ['id', 'run_id'], says: async ({ id }, call) => `Stop the run of ${await titled(call, id)}`, run: async ({ id, run_id }, call) => ok(call, 'POST', `${at(id)}/runs/${encodeURIComponent(String(run_id))}/cancel`) },
  run_step: {
    description: 'Run one step alone to test it, using the latest run’s data. It acts for real.',
    properties: { ...ID, node_id: text('Node id'), input: text('Sample input instead of the wired data'), results: { type: 'object', additionalProperties: { type: 'string' }, description: 'Outputs by node id of earlier steps tested since the last run' }, waitSeconds: { type: 'number' } },
    required: ['id', 'node_id'],
    says: async ({ id, node_id }, call) => `Test the step ${String(node_id)} of the workflow ${await titled(call, id)}`,
    run: async ({ id, node_id, input, results, waitSeconds }, call) => {
      const step = await ok(call, 'POST', `${at(id)}/steps/${encodeURIComponent(String(node_id))}/run`, { requestId: randomUUID(), ...(input === undefined ? {} : { input }), ...(results === undefined ? {} : { results }) })
      return settle<WorkflowStep>(() => ok(call, 'GET', `${at(id)}/steps/${step.id}`), value => value.status === 'running', waitSeconds)
    },
  },
  get_step: { description: 'One step of a run or test, with its whole input and output.', properties: { ...ID, step_id: text('Step id') }, required: ['id', 'step_id'], reads: true, run: async ({ id, step_id }, call) => ok(call, 'GET', `${at(id)}/steps/${encodeURIComponent(String(step_id))}`) },
  find_app_actions: {
    description: 'Actions of a connected app, for an app step: slug and arguments.',
    properties: { app: text('App slug, e.g. gmail'), query: text('What to do') },
    required: ['app', 'query'],
    reads: true,
    run: async ({ app, query }, call) => (await ok(call, 'GET', `/agents/workflows/actions?app=${encodeURIComponent(String(app))}&q=${encodeURIComponent(String(query))}`)).data,
  },
  list_addon_steps: {
    description: 'Steps that the add-ons bring, for an addon step: fields with their choices, outputs and ways out.',
    reads: true,
    run: async (_args, call) => (await ok(call, 'GET', '/agents/addons')).data.filter((addon: AddonWire) => addon.enabled).map((addon: AddonWire) => ({ addon: addon.id, name: addon.manifest.name, ...(addon.last_check.ok ? {} : { problem: addon.last_check.error }), steps: addon.manifest.nodes })),
  },
  list_tools: {
    description: 'Tools of the connected MCP servers, for a tool step. With server, one server’s tools and their arguments.',
    properties: { server: text('Server id') },
    reads: true,
    run: async ({ server }, call) => {
      const servers = (await ok(call, 'GET', '/agents/mcp_servers')).data as McpServerRecord[]
      return server === undefined
        ? servers.filter(one => !one.off).map(one => ({ server: one.id, name: one.server_label, tools: one.tools?.map(tool => tool.name) ?? 'not known yet; test the server on the Plugins page' }))
        : servers.find(one => one.id === server)?.tools ?? 'No such server, or its tools are not known yet.'
    },
  },
  list_agents: { description: 'Saved agents an agent step can use.', reads: true, run: async (_args, call) => (await ok(call, 'GET', '/agents?limit=100')).data.map((agent: { id: string; name?: string }) => ({ id: agent.id, name: agent.name })) },
  list_sandboxes: { description: 'Sandboxes a code step can run in.', reads: true, run: async (_args, call) => (await ok(call, 'GET', '/agents/environments?limit=100')).data.map((item: { id: string; name?: string; status?: string }) => ({ id: item.id, name: item.name, status: item.status })) },
}

/** The same tools as one for a chat, whose approval cards the MCP client otherwise shows itself. */
export const WORKFLOW_BUILDER: OnDemandTool = {
  name: 'agentry_workflows',
  description: 'The user\'s workflows: build, run, test and repair them. A workflow is a graph of steps that runs by hand, on a schedule, on a webhook or on a message, and can use models, agents, code, connected apps and add-ons.',
  guide: 'Read workflow_guide before writing a graph. To repair one: get_run, get_step for the step that failed, update_workflow, run_step for that step, then run_workflow. A workflow is at /workflows/<id>.',
  tools: TOOLS,
}

/** @returns the answer to one message, or `undefined` for a notification. */
export async function handleMcp(message: any, call: Call): Promise<object | undefined> {
  const { id, method, params } = message ?? {}
  const reply = (result: unknown) => ({ jsonrpc: '2.0', id, result })
  const refuse = (code: number, text: string) => ({ jsonrpc: '2.0', id: id ?? null, error: { code, message: text } })
  if (typeof method !== 'string') return refuse(-32600, 'Send one JSON-RPC request')
  if (id === undefined) return undefined
  if (method === 'initialize') {
    const asked = String(params?.protocolVersion ?? '')
    return reply({
      protocolVersion: PROTOCOLS.includes(asked) ? asked : PROTOCOLS[1],
      capabilities: { tools: {} },
      serverInfo: { name: 'agentry-workflows', version: '1' },
      instructions: 'Build, run and fix Agentry workflows. Call workflow_guide before writing a graph.',
    })
  }
  if (method === 'ping') return reply({})
  if (method === 'tools/list') {
    return reply({ tools: Object.entries(TOOLS).map(([name, tool]) => ({ name, description: tool.description, inputSchema: { type: 'object', properties: tool.properties ?? {}, required: tool.required ?? [] }, annotations: { readOnlyHint: tool.reads === true, destructiveHint: name === 'delete_workflow' } })) })
  }
  if (method !== 'tools/call') return refuse(-32601, `Unknown method "${method}"`)
  const tool = Object.hasOwn(TOOLS, String(params?.name)) ? TOOLS[String(params.name)]! : undefined
  if (tool === undefined) return refuse(-32602, `Unknown tool "${String(params?.name)}"`)
  const args = typeof params.arguments === 'object' && params.arguments !== null ? params.arguments : {}
  try {
    const missing = (tool.required ?? []).filter(name => args[name] === undefined)
    if (missing.length > 0) throw new RestToolError(`Missing: ${missing.join(', ')}`)
    const value = await tool.run(args, call)
    return reply({ content: [{ type: 'text', text: typeof value === 'string' ? value : JSON.stringify(value) }] })
  } catch (error: unknown) {
    if (!(error instanceof RestToolError)) throw error
    return reply({ content: [{ type: 'text', text: error.message }], isError: true })
  }
}
