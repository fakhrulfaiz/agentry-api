/**
 * The tools sandboxes give a chat, as seen the last time each server was mounted: the web browser (Playwright MCP inside
 * the sandbox) and the desktop tools (`desktop-mcp`). They exist only in sandbox chats, so a listing cannot ask a live
 * server; instead each mount records its `tools/list` result here (names, descriptions, estimated sizes), in memory and in a
 * small JSON file beside the skills folder, and `GET /v1/agents/tool_groups` reads it back. Before any sandbox chat has
 * mounted a server the list is empty and the group says so.
 */
import { mkdirSync, readFileSync } from 'node:fs'
import { writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'
import { BROWSER_SANDBOX_IMAGE, DESKTOP_SANDBOX_IMAGE } from './environment/browser-image.ts'
import { BROWSER_SERVER_LABEL } from './mount-browser.ts'
import { DESKTOP_SERVER_LABEL } from './mount-desktop.ts'
import { parseMcpPublicName } from './mount-mcp-tools.ts'
import { schemaTokens } from './tool-tokens.ts'

/** Groups that come from a sandbox. */
export type SandboxToolGroupId = 'browser' | 'desktop'

/** One sandbox-provided group: what it is and which template images carry it. */
export interface SandboxToolGroup {
  id: SandboxToolGroupId
  label: string
  summary: string
  /** MCP server label whose tools make the group. */
  server: string
  /** Template images that provide the server. */
  images: readonly string[]
  /** Said while no sandbox chat has mounted the server yet. */
  note: string
}

/** The sandbox groups, in listing order. A Desktop image carries both servers. */
export const SANDBOX_TOOL_GROUPS: readonly SandboxToolGroup[] = [
  {
    id: 'browser',
    label: 'Web browser',
    summary: 'Playwright MCP inside the sandbox: open pages, click, type and read them. Chats on a sandbox whose image has a browser.',
    server: BROWSER_SERVER_LABEL,
    images: [BROWSER_SANDBOX_IMAGE, DESKTOP_SANDBOX_IMAGE],
    note: 'Shown after the first chat on a sandbox with a browser',
  },
  {
    id: 'desktop',
    label: 'Desktop',
    summary: 'The screen of a Desktop sandbox: screenshot, mouse, keyboard and signing in. Chats on a Desktop sandbox.',
    server: DESKTOP_SERVER_LABEL,
    images: [DESKTOP_SANDBOX_IMAGE],
    note: 'Shown after the first chat on a Desktop sandbox',
  },
]

/** One cached tool, by its public name (`mcp__browser__browser_navigate`). */
export interface CachedSandboxTool {
  name: string
  description: string | null
  tokens: number | null
  /** Input schema; absent in a cache written before it was kept. */
  parameters?: Record<string, unknown>
}

/** What is cached for one group. */
export interface CachedSandboxTools {
  tools: CachedSandboxTool[]
  /** Unix seconds of the mount that filled it. */
  updated_at: number
}

/** The cache. */
export class SandboxToolCache {
  readonly #groups = new Map<SandboxToolGroupId, CachedSandboxTools>()

  /**
   * @param file - JSON file that keeps the cache across restarts; absent keeps it in memory only.
   * @param warn - receives a message when the file cannot be read or written.
   */
  constructor(private readonly file?: string, private readonly warn: (message: string) => void = () => undefined) {
    if (file === undefined) return
    try {
      const parsed = JSON.parse(readFileSync(file, 'utf8')) as Partial<Record<SandboxToolGroupId, CachedSandboxTools>>
      for (const group of SANDBOX_TOOL_GROUPS) {
        const entry = parsed[group.id]
        if (entry !== undefined && Array.isArray(entry.tools)) this.#groups.set(group.id, entry)
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') this.warn(`agents-api: could not read the sandbox tool cache: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  /** @returns what is cached for `id`, or `undefined` before any mount. */
  get(id: SandboxToolGroupId): CachedSandboxTools | undefined {
    return this.#groups.get(id)
  }

  /**
   * Record the tools a just-mounted chat sees for each sandbox server (every mount refreshes them).
   * @param schemas - the tools visible on the chat's agent scope (public names, schemas).
   */
  fill(schemas: ReadonlyArray<{ name: string; description?: string; parameters?: Record<string, unknown> }>): void {
    let changed = false
    for (const group of SANDBOX_TOOL_GROUPS) {
      const tools = schemas
        .filter(schema => parseMcpPublicName(schema.name)?.serverName === group.server)
        .map(schema => ({ name: schema.name, description: schema.description ?? null, tokens: schemaTokens({ name: schema.name, description: schema.description ?? '', parameters: schema.parameters ?? {} }), parameters: schema.parameters ?? {} }))
        .sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0)
      if (tools.length === 0) continue
      if (JSON.stringify(this.#groups.get(group.id)?.tools) === JSON.stringify(tools)) continue
      this.#groups.set(group.id, { tools, updated_at: Math.floor(Date.now() / 1000) })
      changed = true
    }
    if (changed) void this.#save()
  }

  async #save(): Promise<void> {
    if (this.file === undefined) return
    try {
      mkdirSync(dirname(this.file), { recursive: true })
      await writeFile(this.file, JSON.stringify(Object.fromEntries(this.#groups)), 'utf8')
    } catch (error) {
      this.warn(`agents-api: could not write the sandbox tool cache: ${error instanceof Error ? error.message : String(error)}`)
    }
  }
}
