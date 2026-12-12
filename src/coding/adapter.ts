/**
 * Coding tools as adapters. One runner (`run.ts`) starts any tool in a sandbox; an adapter only says how: the command
 * line, the environment, how to read the tool's output into steps and an answer, and how it signs in. Adding a tool
 * means adding one adapter here, not another model-facing tool.
 */
import { claudeCodeAdapter } from './claude-code.ts'
import type { CodingStep } from './runs.ts'

export type CodingToolId = 'claude-code' | 'codex' | 'opencode' | 'gemini'

/** Every tool id the product knows; only those with an adapter in {@link ADAPTERS} can run. */
export const CODING_TOOL_IDS: readonly CodingToolId[] = ['claude-code', 'codex', 'opencode', 'gemini']

export interface RunInput {
  task: string
  cwd: string
  model?: string
  /** The tool's own session id to continue; absent for a fresh run. */
  resume?: string
  /** A new session id for a fresh run (the tool may name its own, see {@link RunIo.session}). */
  sessionId: string
}

export interface RunIo {
  write(text: string): void
  endInput(): void
  /** The tool's stdout, line by line, each line bounded; ends when the process has exited and its streams closed. */
  lines: AsyncIterable<string>
  step(step: CodingStep): void
  /** The tool's own session id, once known. */
  session(id: string): void
  /** The tail of the process's stderr (bounded); complete once {@link lines} has ended. */
  stderr(): string
}

export interface RunOutcome {
  ok: boolean
  answer: string
  failure?: 'limit' | 'signed_out' | 'lost_session' | 'other'
  /** A sentence for the user, safe to show (never output of the tool beyond its own error text). */
  detail?: string
}

export interface CodingAdapter {
  id: CodingToolId
  /** Display name: `Claude Code`. */
  name: string
  /** The command started in the sandbox's login shell. */
  command: string
  npmPackage: string
  /** Version installed when the CLI is missing in a sandbox. */
  version: string
  /** Arguments of a command that exits 0 when the sandbox user is signed in; used only when no credential is stored. */
  authCheck?: string
  /** The command's arguments for this run (the task is never among them). */
  argv(input: RunInput): string[]
  /** Environment for this one process: where the credential goes. Never persisted, never logged. */
  env(credential: string | undefined): Record<string, string>
  /** Files to place before a run and read back after it; undefined when the sign-in is an env value. */
  files?: { path: string; newer(a: string, b: string): string }
  /** Feed the task, read the output and say how the run ended. */
  drive(io: RunIo, input: RunInput): Promise<RunOutcome>
}

const claudeCode = claudeCodeAdapter()

/** The adapters this build can run. */
export const ADAPTERS: ReadonlyMap<CodingToolId, CodingAdapter> = new Map<CodingToolId, CodingAdapter>([[claudeCode.id, claudeCode]])
