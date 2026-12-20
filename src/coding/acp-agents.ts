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
}

/** The ACP agents this build can run, in the order listed. */
export const ACP_AGENTS = [
  { id: 'gemini', name: 'Gemini CLI', command: 'gemini', args: ['--acp'], install: 'npm install -g @google/gemini-cli' },
  { id: 'opencode', name: 'OpenCode', command: 'opencode', args: ['acp'], install: 'npm install -g opencode-ai' },
] as const satisfies readonly AcpAgent[]

export type AcpToolId = (typeof ACP_AGENTS)[number]['id']

/** @returns the ACP agent with this tool id, or `undefined` for any other tool. */
export function acpAgent(id: string): AcpAgent | undefined {
  return ACP_AGENTS.find(agent => agent.id === id)
}
