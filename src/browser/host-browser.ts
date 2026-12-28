/**
 * The browser of a chat on "This computer": the desktop app's own browser when it offers one (`AGENTRY_BROWSER_URL`), else Playwright MCP started directly as a stdio MCP server (no bridge) with the
 * person's installed Edge or Chrome, headless, with one profile folder per bot or chat inside Agentry's data folder.
 */
import { createRequire } from 'node:module'
import { isAbsolute, join, relative, resolve } from 'node:path'
import { directorySegment } from '../environment/local.ts'
import { hostProcessEnv } from '../local/host-env.ts'
import { BROWSER_SERVER_LABEL, PLAYWRIGHT_MCP_VERSION } from '../mount-browser.ts'
import type { OAIMcpTool } from '../types.ts'
import { appBrowser } from './host-relay.ts'
import { findBrowser, type FoundBrowser } from './find-browser.ts'
import { NoBrowserError, type BrowserProvider } from './provider.ts'

/** Shown to the chat when no browser could start; the chat goes on without browser tools. */
export const NO_BROWSER_MESSAGE = 'no browser available: install Microsoft Edge or Google Chrome on this computer to give the agent a browser.'

export interface HostBrowserDeps {
  platform: NodeJS.Platform
  /** The API's environment (`AGENTRY_HOST_PATH` and the Windows program folders are read from it). */
  env: Record<string, string | undefined>
  /** Agentry's data folder: profiles live under `<dataDir>/browser/<id>`. */
  dataDir: string
  exists(path: string): boolean
  /** The command that runs Playwright MCP (program and leading arguments), or `undefined` when it is not installed. */
  playwrightMcp(): string[] | undefined
}

/** The profile folder of one bot or chat: `<dataDir>/browser/<id>`; the id must be a single safe name. */
export function browserProfileDir(dataDir: string, id: string): string {
  return join(dataDir, 'browser', directorySegment(id, 'browser profile'))
}

/** Where Playwright MCP is: `AGENTRY_PLAYWRIGHT_MCP` (a `cli.js`), else the package next to the API, else not installed. */
export function resolvePlaywrightMcp(env: Record<string, string | undefined>, exists: (path: string) => boolean): string[] | undefined {
  const named = env['AGENTRY_PLAYWRIGHT_MCP']?.trim()
  if (named !== undefined && named !== '' && exists(named)) return [process.execPath, named]
  try {
    return [process.execPath, createRequire(import.meta.url).resolve('@playwright/mcp/cli.js')]
  } catch {
    return undefined
  }
}

/** The host browser provider. `start` throws {@link NoBrowserError} (a message safe to show) instead of mounting nothing silently. */
export function createHostBrowserProvider(deps: HostBrowserDeps): BrowserProvider & { find(): FoundBrowser | undefined } {
  const hostEnv = { ...deps.env, ...(deps.env['AGENTRY_HOST_PATH'] === undefined ? {} : { PATH: deps.env['AGENTRY_HOST_PATH'] }) }
  const find = (): FoundBrowser | undefined => findBrowser(deps.platform, hostEnv, deps.exists)
  return {
    find,
    async start(input) {
      // The desktop app's own browser (its address and token reach the API on its start-up line): nothing to install, one profile per bot and one page per chat.
      const app = appBrowser(deps.env)
      if (app !== undefined) {
        const mcp: OAIMcpTool = { type: 'mcp', server_label: BROWSER_SERVER_LABEL, required: false, transport: { type: 'http', server_url: `${app.url}/${directorySegment(input.botOrChatId, 'browser id')}/${directorySegment(input.chatId ?? input.botOrChatId, 'browser id')}`, headers: { authorization: `Bearer ${app.token}`, ...(input.folder === undefined ? {} : { 'x-agentry-folder': encodeURIComponent(input.folder) }) } } }
        return { mcp, stop: async () => { /* the app keeps the pages for the next turn */ } }
      }
      const browser = find()
      if (browser === undefined) throw new NoBrowserError(NO_BROWSER_MESSAGE)
      const program = deps.playwrightMcp()
      if (program === undefined) throw new NoBrowserError(`the browser tool is not installed with this app (Playwright MCP ${PLAYWRIGHT_MCP_VERSION}).`)
      // One profile per bot or chat, inside Agentry's data folder and nowhere else.
      const base = resolve(deps.dataDir, 'browser')
      const profile = resolve(input.profileDir)
      const inside = relative(base, profile)
      if (inside === '' || inside.startsWith('..') || isAbsolute(inside)) throw new NoBrowserError('the browser profile must be a folder inside Agentry\'s own data folder.')
      const [command, ...lead] = program
      const mcp: OAIMcpTool = {
        type: 'mcp',
        server_label: BROWSER_SERVER_LABEL,
        required: false,
        transport: {
          type: 'stdio',
          command: command!,
          args: [...lead, '--browser', 'chromium', '--executable-path', browser.path, '--user-data-dir', profile, '--output-dir', join(deps.dataDir, 'browser-output', directorySegment(input.botOrChatId, 'browser id')), '--headless'],
          env: hostProcessEnv(deps.platform, hostEnv, process.versions['electron'] === undefined ? {} : { ELECTRON_RUN_AS_NODE: '1' }),
        },
      }
      // The MCP client owns the process: it ends with the agent. Nothing else is running to stop.
      return { mcp, stop: async () => { /* the stdio server ends with its session */ } }
    },
  }
}
