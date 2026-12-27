/**
 * Screen control for coding runs on a Desktop computer. The run gets the same screen tools as the chat (`desktop-mcp`,
 * started inside the sandbox) except `type_secret`: it is hidden, and the server is given no `DSH_SECRETS_DIR`, so it
 * has no secrets folder to read and refuses the tool whatever is asked. A note tells the tool to use the screen only to
 * see or test something. While a run is active the chat's own screen actions are refused (`screenRefusal`).
 *
 * Pure text and values only: nothing here imports the gateway, the store or bot modules.
 */
import { DESKTOP_DISPLAY, DESKTOP_MCP_PATH, DESKTOP_SERVER_LABEL } from '../environment/browser-image.ts'
import type { CodingToolId } from './adapter.ts'

/** How a tool starts the screen's MCP server inside the sandbox. `env` never holds a secret or `DSH_SECRETS_DIR`. */
export interface ScreenServer { command: string; args: string[]; env: Record<string, string> }

export const SCREEN_SERVER: ScreenServer = { command: 'node', args: [DESKTOP_MCP_PATH], env: { DISPLAY: DESKTOP_DISPLAY } }

/** Screen tools a coding run never sees. */
export const HIDDEN_SCREEN_TOOLS: readonly string[] = ['type_secret']

/** The server's name in a tool's own configuration (`mcp__desktop__<tool>` in Claude Code). */
export const SCREEN_SERVER_NAME = DESKTOP_SERVER_LABEL

/** Added to the run's instructions, apart from the task. */
export const SCREEN_NOTE = 'You may use the screen tools of the desktop this computer shares with a person, only to see or test something (for example to open a page you built and look at it). If the person has control of the screen, wait and try again later; do not keep trying.'

/** Added when a run in a sandbox has the sandbox's browser. */
export const SANDBOX_BROWSER_NOTE = 'You have a web browser: the mcp__browser__ tools (browser_navigate, browser_snapshot, browser_click and the rest). The person can watch it beside the chat. Use it to open, read or use web pages; prefer it to the screen tools for anything in a web page.'

/** What a run carries when it is on a Desktop: the tool's own arguments for the screen server, and the note. */
export interface ScreenSetup { args: readonly string[]; note: string }

/** The screen actions of the chat that a running coding tool blocks; `screenshot` is not among them. */
export const BLOCKED_SCREEN_ACTIONS: readonly string[] = ['click', 'move', 'drag', 'scroll', 'type', 'key', 'type_secret', 'open_app']

/** Whether this call of the chat (`mcp__desktop__click`) does something on the screen. */
export function isScreenAction(toolName: string): boolean {
  const prefix = `mcp__${SCREEN_SERVER_NAME}__`
  return toolName.startsWith(prefix) && BLOCKED_SCREEN_ACTIONS.includes(toolName.slice(prefix.length))
}

/**
 * @param toolName - the name of a tool call of the chat (`mcp__desktop__click`).
 * @param active - the run using the sandbox's screen, if any (`activeRun`).
 * @returns the refusal to give the chat, or `undefined` when the call may go on.
 */
export function screenRefusal(toolName: string, active: { tool: CodingToolId; name: string } | undefined): string | undefined {
  if (active === undefined || !isScreenAction(toolName)) return undefined
  return `${active.name} is using the screen. Wait until it has finished, or stop it.`
}

/** A TOML basic string (the quoting of a JSON string is valid TOML for these values). */
export const tomlString = (value: string): string => JSON.stringify(value)
const tomlKey = (key: string): string => /^[A-Za-z0-9_-]+$/u.test(key) ? key : tomlString(key)

/** The value of `-c mcp_servers.<name>.env=...`. */
export const tomlTable = (table: Record<string, string>): string => `{${Object.entries(table).map(([key, value]) => `${tomlKey(key)}=${tomlString(value)}`).join(',')}}`
export const tomlArray = (items: readonly string[]): string => `[${items.map(tomlString).join(',')}]`
