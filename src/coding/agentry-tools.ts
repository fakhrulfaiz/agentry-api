/**
 * The chat's own tools for an agent brain (Claude Code), as an MCP server: the live chat agent's tool registry, without
 * what the agent has itself. A call runs through DSH's pipeline with that agent, so every gate still applies. A brain's
 * run has no open turn, where DSH cannot ask, so an `ask` on a call of ours goes to the approval path coding runs use.
 */
import type { Context } from '@deepseek-ai/cordis'
import type { ApprovalOutcome } from '@deepseek-ai/dsh-user-approval/types'
import type { ExternalApproval } from '../approvals/approval-bridge.ts'

/** The server name the brain sees (`mcp__agentry__...`). */
export const BRIDGE_NAME = 'agentry'

/** One line: it goes into a command line a `claude.cmd` must carry. */
export const BRIDGE_NOTE = 'The mcp__agentry__ tools are the person\'s Agentry tools and connected apps. Use them for those apps and for what Agentry stores; some of them ask the person first. The person sees your work only in this chat. When you make something to look at, show it in the same answer: a page, app, chart, slides or document of one file with mcp__agentry__show_app if you have it, files you wrote (an HTML page too) with mcp__agentry__present. Never start a web server to show something, as the person cannot open an address on this machine, and publish only when they ask to put it online.'

const AGENT_OWN = new Set([
  'read', 'write', 'edit', 'bash', 'pwsh', 'glob', 'grep', 'read_image', 'ask_user_question', 'todo_write', 'web_search', 'web_fetch',
  'job_list', 'job_output', 'job_kill', 'working_directory', 'skill', 'secret_request', 'delegate', 'workflow', 'list_subagent_models',
  'delegations', 'exit_plan_mode', 'create_goal', 'get_goal', 'update_goal', 'list_agents', 'send_message', 'wait_agent', 'interrupt_agent', 'cua', 'cua_run_code',
])
const AGENT_OWN_PREFIXES = ['team_task_', 'mcp__browser__', 'mcp__cua-driver-mcp__']

/** Whether the agent has this itself (files, terminal, web, browser, screen, plan, questions, delegation). */
export const isAgentOwnTool = (name: string): boolean => AGENT_OWN.has(name) || AGENT_OWN_PREFIXES.some(prefix => name.startsWith(prefix))

/** How the id of a call starts that an agent brain made: such a call is not in the chat's log. */
export const BRAIN_CALL = 'brain:'

type Message = Record<string, unknown>

/** The caller of the bridge for one run: a JSON-RPC message in, its reply out; `close` ends its approval rule. */
export type AgentryCall = ((message: Message) => Promise<Message | undefined>) & { close(): void }

export interface AgentryToolsInput {
  ctx: Context
  /** The chat's live agent. */
  agent: unknown
  /** The chat a question shows in. */
  sessionId: string
  runId: string
  /** The run's: Stop aborts its calls. */
  signal: AbortSignal
  ask(sessionId: string, request: ExternalApproval): Promise<ApprovalOutcome>
  /** Tools the agent has a kind of itself, and gets all the same. */
  also?: readonly string[]
  /** Reads a picture that a tool gave. Absent: the agent is told there was one. */
  picture?(attachment: never): Promise<{ data: Uint8Array; mediaType: string }>
}

interface Definition { name: string; description?: string; parameters?: unknown }
interface Execution { name: string; callId?: unknown; arguments?: unknown; signal?: AbortSignal }
interface Decision { kind: string; reason?: string }
interface Registry {
  getAll(agent: unknown): readonly Definition[]
  execute(input: Record<string, unknown>): Promise<{ results: Array<{ result: { isError?: boolean; content?: Array<{ type: string; text?: string; attachment?: unknown }> } }> }>
}

const REFUSED = 'The person did not allow this. Do not try it another way; say what you could not do.'

/** The model API takes tool names of 64 characters at most, the server's prefix included. */
const NAME_LIMIT = 64 - `mcp__${BRIDGE_NAME}__`.length

export function agentryTools(input: AgentryToolsInput): AgentryCall {
  const tools = input.ctx.tools as unknown as Registry
  const prefix = `${BRAIN_CALL}${input.runId}:`
  let calls = 0
  const scope = input.ctx as unknown as { on(event: string, fn: unknown, options: { prepend: boolean }): () => void }
  // First in line, so it sees what the gates after it decided.
  const dispose = scope.on('tools/pre-execute', async (exec: Execution, next: () => Promise<Decision>): Promise<Decision> => {
    const decision = await next()
    if (decision.kind !== 'ask' || !String(exec.callId ?? '').startsWith(prefix)) return decision
    const outcome = await input.ask(input.sessionId, {
      source: `tool:${input.runId}`, runId: input.runId, toolName: exec.name, callId: String(exec.callId),
      prompt: decision.reason ?? exec.name, input: exec.arguments, signal: input.signal,
    }).catch(() => 'rejected' as const)
    return outcome === 'allowed-once' && !input.signal.aborted ? { kind: 'allow' } : { kind: 'deny', reason: REFUSED }
  }, { prepend: true })

  const offered = (): Definition[] => tools.getAll(input.agent).filter(tool => (!isAgentOwnTool(tool.name) || input.also?.includes(tool.name) === true) && tool.name.length <= NAME_LIMIT)
  type Part = { type: 'text'; text: string } | { type: 'image'; data: string; mimeType: string }
  const partOf = async (block: { type: string; text?: string; attachment?: unknown }): Promise<Part> => {
    if (block.type === 'text') return { type: 'text', text: block.text ?? '' }
    const picture = block.type === 'image' && block.attachment !== undefined ? await input.picture?.(block.attachment as never).catch(() => undefined) : undefined
    return picture === undefined ? { type: 'text', text: `[${block.type}]` } : { type: 'image', data: Buffer.from(picture.data).toString('base64'), mimeType: picture.mediaType }
  }
  const result = (content: Part[], isError: boolean): Message => ({ content, ...(isError ? { isError } : {}) })
  const failed = (words: string): Message => result([{ type: 'text', text: words }], true)

  const callTool = async (params: Message): Promise<Message> => {
    const name = String(params['name'] ?? '')
    if (!offered().some(tool => tool.name === name)) return failed(`There is no tool "${name}" here.`)
    calls += 1
    try {
      const batch = await tools.execute({
        calls: [{ type: 'tool-call', id: `${prefix}${String(calls)}`, name, arguments: JSON.stringify(params['arguments'] ?? {}) }],
        agent: input.agent, signal: input.signal, maxParallelToolCalls: 1,
      })
      const done = batch.results[0]?.result
      if (done === undefined) return failed(`${name} gave no answer.`)
      return result(await Promise.all((done.content ?? []).map(partOf)), done.isError === true)
    } catch (error: unknown) {
      return failed(error instanceof Error ? error.message : `${name} failed.`)
    }
  }

  const call = async (message: Message): Promise<Message | undefined> => {
    const id = message['id']
    if (id === undefined) return undefined
    const reply = (value: Message): Message => ({ jsonrpc: '2.0', id, result: value })
    const params = (message['params'] ?? {}) as Message
    switch (message['method']) {
      case 'initialize': return reply({ protocolVersion: params['protocolVersion'] ?? '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: BRIDGE_NAME, version: '1' } })
      case 'ping': return reply({})
      case 'tools/list': return reply({ tools: offered().map(tool => ({ name: tool.name, description: tool.description ?? '', inputSchema: tool.parameters ?? { type: 'object' } })) })
      case 'tools/call': return reply(await callTool(params))
      default: return { jsonrpc: '2.0', id, error: { code: -32601, message: 'Not supported.' } }
    }
  }
  return Object.assign(call, { close: () => { dispose() } })
}
