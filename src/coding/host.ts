/**
 * What the sandbox-side coding runner (`@agentry/api/coding-sandbox`, its own bundle) needs from the gateway: the
 * owner's credential, the time limit and where to record runs. Shared through `globalThis` like the sandbox
 * credentials, because the runner is loaded as a separate module by DSH's preset registry.
 */
import type { ApprovalOutcome } from '@deepseek-ai/dsh-user-approval/types'
import type { ExternalApproval } from '../approvals/approval-bridge.ts'
import type { AcpAgent } from './acp-agents.ts'
import type { CodingToolId } from './adapter.ts'
import type { AgentryCall } from './agentry-tools.ts'
import type { OpenDelegations } from '../delegation/open.ts'
import type { AgentDelegation } from '../types.ts'
import type { RunBudget } from './budget.ts'
import type { GitIdentity } from './git-identity.ts'
import type { LiveWriter } from './live-words.ts'
import type { CodingStep, ExternalRun } from './runs.ts'
import type { SkillFolder } from './skills.ts'

/** What a chat's delegation setting allows for coding, kept for the helpers that run under it. */
export interface ChatCoding {
  owner: string
  /** The chat's effective delegation setting for coding tools (off when its tool groups or multi-agent setting turn them off). */
  delegation: AgentDelegation | undefined
}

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
  /** The tools this deployment offers. */
  tools: readonly CodingToolId[]
  /** The owner's own ACP agents (`custom:<id>`), for This computer only; their environment is read only at spawn. Absent: none. */
  customAgents?(owner: string): Promise<AcpAgent[]>
  /** Which of the offered tools the owner has signed in to. */
  signedIn(owner: string): Promise<CodingToolId[]>
  /** One run of a chat, to continue it. */
  findRun(owner: string, rootSessionId: string, runId: string): Promise<ExternalRun | undefined>
  /** The tool the owner wants coding work to go to: their choice when it is signed in, else the first signed-in tool; `undefined` when none is. */
  preferred(owner: string): Promise<CodingToolId | undefined>
  /** The model the owner set as a tool's default; `undefined` for the tool's own default. */
  defaultModel(owner: string, tool: CodingToolId): Promise<string | undefined>
  /** The git name and email the owner set for coding runs; `undefined` when none (git keeps its own). */
  gitIdentity(owner: string): Promise<GitIdentity | undefined>
  /**
   * Names of Vault secrets a run in this sandbox could read, while the owner has not allowed that: those of the chat's
   * agent, of the helper that made the call, and of the other live chats in the sandbox. Absent or empty: it may start.
   */
  secretsInReach?(owner: string, sandboxId: string, rootSessionId: string, callerSessionId: string): Promise<string[]>
  /** The tool's program as the sandbox's machine shares it with all its sandboxes, downloaded there at first use; `undefined` where that is not possible. */
  sharedProgram?(owner: string, sandboxId: string, tool: CodingToolId, version: string): Promise<string | undefined>
  /** Whether the sandbox is a Desktop computer (its environment's template or image, as the desktop tools decide): a run there may use the screen. */
  desktop(owner: string, sandboxId: string): Promise<boolean>
  /**
   * The sandbox's browser for a run of the chat `rootSessionId`: the chat's DevTools port (on a Desktop, the screen's
   * Chromium) and whether it is a Desktop. `undefined` when the chat's agent has the browser off or the sandbox has none.
   */
  sandboxBrowser?(owner: string, sandboxId: string, rootSessionId: string): Promise<{ port: number; desktop: boolean } | undefined>
  /**
   * The skills the calling agent has enabled, from the same source and rule the chat itself uses. The caller is the
   * helper or saved agent that made the call when it is known (`callerAgents`), else the chat's own agent.
   * @param rootSessionId - the chat the run belongs to.
   * @param callerSessionId - the session that made the call (the chat itself, or a helper under it).
   */
  skills(owner: string, rootSessionId: string, callerSessionId?: string): Promise<SkillFolder[]>
  /** Where those skills are put for a run on "This computer" (`host-skills.ts`); absent: such a run gets none. */
  hostSkills?: { root: string; warn(message: string): void }
  /** The saved agent a helper session runs as, by its session id (absent for a plain helper or fork). */
  callerAgents: Map<string, string>
  /** Work still running per chat. */
  open: OpenDelegations
  /** Live chats that can delegate coding, by session id (a helper looks up the chat it belongs to). */
  chats: Map<string, ChatCoding>
  /** Runs a model started per chat since a person last wrote. */
  budget: RunBudget
  /** Ask the person (through the chat's approval level and card) about something a coding tool wants to do; absent: every such request is refused. */
  approve?(sessionId: string, request: ExternalApproval): Promise<ApprovalOutcome>
  /** Keeps the pictures of a step and names them on it (`step-pictures.ts`). */
  keepPictures?(rootSessionId: string, step: CodingStep): CodingStep
  /** Shows what the chat's brain writes in a run beside the chat, as it writes it. */
  live?(sessionId: string): LiveWriter
  /** The live chat's own tools for one of its runs (`agentry-tools.ts`); `undefined` when the chat is not live. Stop ends its calls. */
  chatTools?(rootSessionId: string, runId: string, signal: AbortSignal): AgentryCall | undefined
  /** Changes when the owner's sign-ins, "Use for coding" or a tool's default model change (`codingRevision`). */
  revision(owner: string): Promise<string>
  /** What each live chat mounted: its owner and the `revision` it read, so a changed one can be refreshed at the next message. */
  mounted: Map<string, { owner: string; revision: string }>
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
