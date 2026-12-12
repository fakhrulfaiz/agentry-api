/**
 * What the sandbox-side coding runner (`@agentry/api/coding-sandbox`, its own bundle) needs from the gateway: the
 * owner's credential, the time limit and where to record runs. Shared through `globalThis` like the sandbox
 * credentials, because the runner is loaded as a separate module by DSH's preset registry.
 */
import type { CodingToolId } from './adapter.ts'
import type { ExternalRun } from './runs.ts'

/** The gateway's side of the runner. */
export interface CodingHost {
  /** A run is stopped after this long. */
  timeoutMs: number
  /** The owner's sealed credential for a tool, or `undefined` when none is stored. Never log or return it. */
  credential(owner: string, tool: CodingToolId): Promise<string | undefined>
  /** Store a credential the tool refreshed during a run. */
  saveCredential(owner: string, tool: CodingToolId, value: string): Promise<void>
  /** A run started or changed; `run.status` says which. */
  record(owner: string, run: ExternalRun): Promise<void>
  /** The chat a child belongs to; runs are stored on it. */
  rootSession(sessionId: string): string
}

const HOST = Symbol.for('agentry.coding.host')

/** Install (or with `undefined` remove) the gateway's side. */
export function setCodingHost(host: CodingHost | undefined): void {
  ;(globalThis as Record<symbol, unknown>)[HOST] = host
}

/** @returns the gateway's side, or `undefined` before it is installed. */
export function codingHost(): CodingHost | undefined {
  return (globalThis as Record<symbol, unknown>)[HOST] as CodingHost | undefined
}

/** Name of the owner secret that holds a tool's sign-in. Claude Code keeps the name it always had. */
export function codingSecret(tool: CodingToolId): string {
  return tool
}

/** Name of the owner secret that holds the Claude Code sign-in token. */
export const CLAUDE_CODE_SECRET = 'claude-code'
/** Id the agent editor stores in `delegation.agent_ids` for Claude Code. */
export const CLAUDE_CODE_DELEGATE_ID = 'claude-code'
