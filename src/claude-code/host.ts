/**
 * What the sandbox-side Claude Code wrapper (`@agentry/api/claude-code-sandbox`, its own bundle) needs from the
 * gateway: the owner's token, the settings and where to record runs. Shared through `globalThis` like the sandbox
 * credentials, because the wrapper is loaded as a separate module by DSH's preset registry.
 */
import type { ExternalRun } from './runs.ts'

/** Settings of the helper, from the deployment. */
export interface ClaudeCodeSettings {
  /** Command started in the sandbox's login shell. */
  command: string
  /** Version installed when the CLI is missing in a sandbox. */
  version: string
  /** A run is stopped after this long. */
  timeoutMs: number
}

/** The gateway's side of the wrapper. */
export interface ClaudeCodeHost {
  settings: ClaudeCodeSettings
  /** The owner's sealed sign-in token, or `undefined` when none is stored. Never log or return it. */
  token(owner: string): Promise<string | undefined>
  /** A run started or changed; `run.status` says which. */
  record(owner: string, run: ExternalRun): Promise<void>
}

const HOST = Symbol.for('agentry.claude-code.host')

/** Install (or with `undefined` remove) the gateway's side. */
export function setClaudeCodeHost(host: ClaudeCodeHost | undefined): void {
  ;(globalThis as Record<symbol, unknown>)[HOST] = host
}

/** @returns the gateway's side, or `undefined` before it is installed. */
export function claudeCodeHost(): ClaudeCodeHost | undefined {
  return (globalThis as Record<symbol, unknown>)[HOST] as ClaudeCodeHost | undefined
}

/** Name of the owner secret that holds the Claude Code sign-in token. */
export const CLAUDE_CODE_SECRET = 'claude-code'
/** Id the agent editor stores in `delegation.agent_ids` for Claude Code. */
export const CLAUDE_CODE_DELEGATE_ID = 'claude-code'
/** Model-facing name of the tool the sandbox preset mounts. */
export const CLAUDE_CODE_TOOL = 'subagent_claude_code'
/** Version installed in a sandbox that has no Claude Code (override with `AGENTRY_CLAUDE_CODE_VERSION`). */
export const DEFAULT_CLAUDE_CODE_VERSION = '2.1.332'
