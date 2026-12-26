/**
 * Programs that a person names themselves: an MCP server given as a command (`transport.type: "stdio"`) and an agent of
 * their own. Such a program can read this server's files and keys, so where it runs is decided here:
 *
 * - in a chat with a sandbox: always inside that sandbox, whoever it is (`placeMcpCommands`);
 * - anywhere else (a chat on this server, a test, a workflow's step): on this machine, for those who may (`mayRunHere`):
 *   an admin, or everyone where the API runs on the person's own computer.
 */
import { AgentsApiMcpConfigError } from './mount-mcp-tools.ts'
import { DEFAULT_BRIDGE_PATH, type BrowserSandbox } from './mount-browser.ts'
import { BRIDGE_ENV } from './sandbox/remote/stdio-bridge.ts'
import type { OAIMcpStdioTransport, OAIMcpTool } from './types.ts'

export const COMMAND_REFUSED = 'Only an admin can start a program on this server. In a chat with a sandbox it runs in the sandbox, for everyone.'

/** Whether a transport starts a program; anything malformed is left to the validation after it. */
export function isCommand(transport: unknown): transport is OAIMcpStdioTransport {
  return transport !== null && typeof transport === 'object' && (transport as { type?: unknown }).type === 'stdio'
}

/** A login shell where there is one: it knows the sandbox's `PATH` (Node, uv and what a template installed). */
const START = 'command -v bash >/dev/null 2>&1 && exec bash -lc \'exec "$@"\' bash "$@"; exec "$@"'

/** The same server, started inside the sandbox: on this machine runs only the bridge, with the service key in its environment. */
function inSandbox(tool: OAIMcpTool, transport: OAIMcpStdioTransport, sandbox: Pick<BrowserSandbox, 'owner' | 'sandboxId' | 'workspace'>, credentials: { url: string; key: string }, bridgePath: string): OAIMcpTool {
  return {
    ...tool,
    transport: {
      type: 'stdio',
      command: process.execPath,
      args: [bridgePath],
      env: {
        [BRIDGE_ENV.url]: credentials.url,
        [BRIDGE_ENV.key]: credentials.key,
        [BRIDGE_ENV.owner]: sandbox.owner,
        [BRIDGE_ENV.sandboxId]: sandbox.sandboxId,
        [BRIDGE_ENV.cwd]: sandbox.workspace,
        [BRIDGE_ENV.user]: 'agent',
        [BRIDGE_ENV.command]: JSON.stringify(['/bin/sh', '-c', START, 'sh', transport.command, ...(transport.args ?? [])]),
        [BRIDGE_ENV.programEnv]: JSON.stringify(transport.env ?? {}),
      },
    },
  }
}

/**
 * Decide where each MCP server of a chat runs that is given as a command. Servers with an address stay as they are.
 * @param place.sandbox - the chat's sandbox; its servers never run on this machine, also when the sandbox cannot be reached.
 * @returns the servers to mount. One that may not run is left out when it is not required.
 * @throws AgentsApiMcpConfigError for a required one that may not run.
 */
export function placeMcpCommands(tools: readonly OAIMcpTool[], place: {
  sandbox: Pick<BrowserSandbox, 'owner' | 'sandboxId' | 'workspace'> | undefined
  credentials: { url: string; key: string } | undefined
  mayRunHere: boolean
  bridgePath?: string | undefined
  warn(message: string): void
}): OAIMcpTool[] {
  return tools.flatMap((tool) => {
    const transport = tool.transport
    if (!isCommand(transport)) return [tool]
    if (place.sandbox !== undefined && place.credentials !== undefined) return [inSandbox(tool, transport, place.sandbox, place.credentials, place.bridgePath ?? DEFAULT_BRIDGE_PATH)]
    if (place.sandbox === undefined && place.mayRunHere) return [tool]
    const message = `MCP server ${tool.server_label}: ${place.sandbox === undefined ? COMMAND_REFUSED : 'the sandbox it runs in cannot be reached.'}`
    if (tool.required !== false) throw new AgentsApiMcpConfigError(message)
    place.warn(`agents-api: ${message} Left out.`)
    return []
  })
}
