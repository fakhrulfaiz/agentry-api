/**
 * The coding tools that speak the Agent Client Protocol (ACP) over stdio. One generic client (`acp.ts`) drives all of
 * them, so adding a tool is one line here: its id (which becomes a `CodingToolId` and what `@id` and `delegate` use),
 * its name and the command that starts it in ACP mode. The command is looked up on the person's PATH; nothing is installed.
 * Claude Code and Codex keep their own adapters (`adapter.ts`).
 */

/** One ACP agent: how to start it. */
export interface AcpAgent {
  id: string
  /** Display name. */
  name: string
  /** The program on the person's PATH. */
  command: string
  /** Its arguments for ACP mode. */
  args: readonly string[]
  /** The command that installs it, shown to the person when it is not found. */
  install?: string
  /** It takes tool servers by address but does not say so when it starts. */
  takesHttp?: true
  /** `custom` for an owner's own agent (`custom-agents.ts`); absent for the build's. */
  source?: 'custom'
  /** An owner's own agent: reads its environment (unsealed), called only when the agent is started. Never logged or returned. */
  loadEnv?: () => Promise<Record<string, string>>
}

/** The start of a tool id that names an owner's own ACP agent: `custom:<id>`. */
export const CUSTOM_TOOL_PREFIX = 'custom:'

export type CustomToolId = `custom:${string}`

/** @returns whether `id` has the form of an owner's own agent's tool id (it still has to be one of that owner's). */
export function isCustomToolId(id: string): id is CustomToolId {
  return /^custom:[a-z0-9]{8}$/u.test(id)
}

/** The ACP agents this build can run, in the order listed. */
export const ACP_AGENTS = [
  { id: 'gemini', name: 'Gemini CLI', command: 'gemini', args: ['--acp'], install: 'npm install -g @google/gemini-cli' },
  { id: 'opencode', name: 'OpenCode', command: 'opencode', args: ['acp'], install: 'npm install -g opencode-ai' },
  { id: 'hermes', name: 'Hermes', command: 'hermes', args: ['acp'], takesHttp: true, install: 'pip install "hermes-agent[acp,mcp]"' },
  { id: 'pi', name: 'Pi', command: 'pi-acp', args: [], install: 'npm install -g @earendil-works/pi-coding-agent pi-acp' },
] as const satisfies readonly AcpAgent[]

export type AcpToolId = (typeof ACP_AGENTS)[number]['id']

/** @returns the ACP agent with this tool id, or `undefined` for any other tool. */
export function acpAgent(id: string): AcpAgent | undefined {
  return ACP_AGENTS.find(agent => agent.id === id)
}
