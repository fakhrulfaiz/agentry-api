/**
 * The control channel of a Claude Code run on "This computer": with `--input-format stream-json` and
 * `--permission-prompt-tool stdio` Claude Code asks its host on stdout before it does something its own settings do not
 * allow, and reaches a tool server the host keeps (`type: "sdk"`) over the same pipe. So the person answers on the chat's
 * approval card, and the chat's browser is used without its address or key ever reaching the program.
 */
import type { RunHost } from './adapter.ts'
import { BRIDGE_NAME } from './agentry-tools.ts'

/** The browser's server name, as in Agentry's own loop (`mcp__browser__browser_navigate`). */
export const BROWSER_NAME = 'browser'

export const CONTROL_ARGS: readonly string[] = ['--input-format', 'stream-json', '--permission-prompt-tool', 'stdio']
/** This computer's screen, as in Agentry's own loop (`mcp__screen__click`). */
export const SCREEN_SERVER = 'screen'

/** The tool servers the host keeps for a run, by name. */
export function sdkServers(host: RunHost | undefined): string[] {
  return [...(host?.browser === undefined ? [] : [BROWSER_NAME]), ...(host?.screen === undefined ? [] : [SCREEN_SERVER]), ...(host?.agentry === undefined ? [] : [BRIDGE_NAME])]
}

/** The `--mcp-config` that declares the host's servers to Claude Code. */
export function sdkArgs(names: readonly string[]): string[] {
  return names.length === 0 ? [] : ['--mcp-config', JSON.stringify({ mcpServers: Object.fromEntries(names.map(name => [name, { type: 'sdk', name }])) })]
}

export const BROWSER_ARGS: readonly string[] = sdkArgs([BROWSER_NAME])
export const BROWSER_NOTE = 'You have a web browser of your own: the mcp__browser__ tools. The person can watch it beside the chat. Use it to open or look at web pages, instead of starting a browser on the computer.'

const object = (value: unknown): Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : {}
const string = (value: unknown): string => typeof value === 'string' ? value : ''

/** Only reads the web, as Agentry's own web tools do without asking. */
const READS_WEB: ReadonlySet<string> = new Set(['WebFetch', 'WebSearch'])
/** A fenced command wants to reach a website. The person has just allowed the command, or lets commands run: no second question. */
const NETWORK = 'SandboxNetworkAccess'
const COMMANDS: ReadonlySet<string> = new Set(['Bash', 'PowerShell', 'Monitor'])
/** They need a person at the program's own prompt. */
const NEEDS_TERMINAL: ReadonlySet<string> = new Set(['AskUserQuestion', 'ExitPlanMode'])

/** The first two messages: what the host offers, then the task. */
export function openingLines(task: string, servers: readonly string[]): string {
  const start = { type: 'control_request', request_id: 'agentry-init', request: { subtype: 'initialize', hooks: null, ...(servers.length > 0 ? { sdkMcpServers: [...servers] } : {}) } }
  const user = { type: 'user', session_id: '', parent_tool_use_id: null, message: { role: 'user', content: task } }
  return `${JSON.stringify(start)}\n${JSON.stringify(user)}\n`
}

/** Answers the control requests of one run. `handle` returns whether the frame was one of the channel's. */
export class ClaudeControl {
  private readonly open = new Map<string, AbortController>()
  private closed = false

  /** @param stepOf - the saved step of a tool use, so that an approval names the step it belongs to. */
  constructor(private readonly host: RunHost, private readonly write: (text: string) => void, private readonly stepOf: (useId: string) => string = id => id) {}

  handle(frame: Record<string, unknown>): boolean {
    if (frame['type'] === 'control_cancel_request') {
      this.open.get(string(frame['request_id']))?.abort()
      return true
    }
    if (frame['type'] === 'control_response') return true
    if (frame['type'] !== 'control_request') return false
    const id = string(frame['request_id'])
    const abort = new AbortController()
    this.open.set(id, abort)
    void this.answer(object(frame['request']), abort.signal)
      .then(response => ({ subtype: 'success', request_id: id, response }), () => ({ subtype: 'error', request_id: id, error: 'The request could not be answered.' }))
      .then((response) => {
        this.open.delete(id)
        if (!this.closed) this.write(`${JSON.stringify({ type: 'control_response', response })}\n`)
      })
    return true
  }

  /** The run is over: nothing still asked can be answered. */
  close(): void {
    this.closed = true
    for (const abort of this.open.values()) abort.abort()
    this.open.clear()
  }

  private async answer(request: Record<string, unknown>, signal: AbortSignal): Promise<Record<string, unknown>> {
    if (request['subtype'] === 'can_use_tool') return this.decide(request, signal)
    const server = request['subtype'] === 'mcp_message' ? (request['server_name'] === BROWSER_NAME ? this.host.browser : request['server_name'] === SCREEN_SERVER ? this.host.screen : request['server_name'] === BRIDGE_NAME ? this.host.agentry : undefined) : undefined
    if (server !== undefined) {
      const message = object(request['message'])
      // A notification has no reply; the channel still wants an answer.
      if (message['id'] === undefined) {
        await server(message).catch(() => undefined)
        return { mcp_response: { jsonrpc: '2.0', id: 0, result: {} } }
      }
      const reply = await server(message).catch(() => undefined)
      return { mcp_response: reply ?? { jsonrpc: '2.0', id: message['id'], error: { code: -32000, message: `The ${request['server_name'] === SCREEN_SERVER ? 'screen' : request['server_name'] === BRIDGE_NAME ? 'Agentry tools server' : 'browser'} did not answer.` } } }
    }
    throw new Error('not supported')
  }

  private async decide(request: Record<string, unknown>, signal: AbortSignal): Promise<Record<string, unknown>> {
    const tool = string(request['tool_name'])
    const input = object(request['input'])
    const allow = { behavior: 'allow', updatedInput: input }
    // The screen's relay and the chat's own tools ask the person themselves: asking here too would ask twice.
    if (READS_WEB.has(tool) || tool === NETWORK || (this.host.browser !== undefined && tool.startsWith(`mcp__${BROWSER_NAME}__`)) || (this.host.screen !== undefined && tool.startsWith(`mcp__${SCREEN_SERVER}__`)) || (this.host.agentry !== undefined && tool.startsWith(`mcp__${BRIDGE_NAME}__`))) return allow
    if (NEEDS_TERMINAL.has(tool)) return { behavior: 'deny', message: 'The person cannot see this here. Put it in your reply instead.' }
    const callId = string(request['tool_use_id'])
    const file = string(input['file_path']) || string(input['notebook_path'])
    const command = string(input['command'])
    const isCommand = COMMANDS.has(tool) && command !== ''
    const isOutside = isCommand && input['dangerouslyDisableSandbox'] === true
    const outcome = await this.host.approve({
      kind: isCommand ? 'command' : file !== '' ? 'file' : 'other',
      tool,
      title: isCommand ? `${isOutside ? 'Run outside the folder' : 'Run'}: ${command}` : file !== '' ? `${tool}: ${file}` : `Use ${string(request['display_name']) || tool}`,
      ...(isCommand ? { command } : {}),
      ...(isOutside ? { outside: true as const } : {}),
      ...(file === '' ? {} : { file }),
      ...(callId === '' ? {} : { callId: this.stepOf(callId) }),
      input,
      signal,
    })
    return outcome === 'allowed' ? allow : { behavior: 'deny', message: outcome === 'rejected' ? 'The person did not allow this. Do not try it another way; say what you could not do.' : 'This was not answered.' }
  }
}
