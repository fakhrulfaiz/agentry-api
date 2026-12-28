/**
 * Where the agent's web browser runs. The sandbox implementation is `browserMcpTool` in `src/mount-browser.ts` (Playwright
 * MCP inside the sandbox over the envd stdio bridge); the host implementation (`host-browser.ts`) runs the same Playwright
 * MCP on the person's computer with their installed Edge or Chrome. A provider hands back the MCP tool to mount and a way
 * to stop it.
 */
import type { OAIMcpTool } from '../types.ts'

export interface BrowserStartInput {
  owner: string
  /** The bot or chat the browser belongs to; one profile each. */
  botOrChatId: string
  /** The chat: in the desktop app's browser each chat has its own page, also when several share a bot's profile. Default: `botOrChatId`. */
  chatId?: string
  /** The folder the chat works in: the desktop app's browser shows pages from there. */
  folder?: string
  /** The browser's profile folder: inside Agentry's data folder, never the person's own browser profile. */
  profileDir: string
}

export interface BrowserProvider {
  start(input: BrowserStartInput): Promise<{ mcp: OAIMcpTool; stop(): Promise<void> }>
}

/** There is no browser to run: none installed, or the Playwright MCP program is missing. The message is safe to show. */
export class NoBrowserError extends Error {
  override name = 'NoBrowserError'
}
