/**
 * Coding tools as adapters. One runner (`run.ts`) starts any tool in a sandbox; an adapter only says how: the command
 * line, the environment, how to read the tool's output into steps and an answer, and how it signs in. Adding a tool
 * means adding one adapter here, not another model-facing tool.
 */
import type { LivePiece } from './live-words.ts'
import type { KeyName } from './keys.ts'
import { ACP_AGENTS, type AcpToolId, type CustomToolId } from './acp-agents.ts'
import { claudeCodeAdapter } from './claude-code.ts'
import { codexAdapter } from './codex.ts'
import type { CodingStep } from './runs.ts'

/** A tool id: the closed set the build knows, or `custom:<id>` for the owner's own ACP agent (valid only for that owner, resolved where it runs). */
export type CodingToolId = 'claude-code' | 'codex' | AcpToolId | CustomToolId

/** Every tool id the build knows (an owner's own agents are not in it); those with an adapter in {@link ADAPTERS} run in sandboxes, the ACP agents (`acp-agents.ts`) run on This computer. */
export const CODING_TOOL_IDS: readonly CodingToolId[] = ['claude-code', 'codex', ...ACP_AGENTS.map(agent => agent.id)]

/** What a run used, from the tool's own report. Every field is the tool's number; none is computed here. */
export interface RunUsage {
  input_tokens: number
  output_tokens: number
  cached_tokens: number
  /** The tool's own estimate in US dollars; `null` when it gave none. Never counted toward Agentry's usage or limits. */
  cost_estimate_usd: number | null
}

/** One plan window a tool reported (the 5-hour or weekly share of a subscription). */
export interface PlanWindow {
  window: 'five_hour' | 'weekly' | 'other'
  /** Words for a person: `5-hour`, `Weekly`, `Weekly Opus`. */
  label: string
  /** Share used, 0 to 1; `null` when the tool gave none or the window has reset since. */
  used: number | null
  /** Epoch seconds when the window resets; `null` when unknown. */
  resets_at: number | null
  status: 'ok' | 'warning' | 'reached'
}

/** Something a tool asks before it does it, in the shape the chat's approval card needs. */
export interface HostAsk {
  kind: 'command' | 'file' | 'other'
  /** The tool's own name for it (`Bash`, `Write`). */
  tool: string
  /** What the person reads. */
  title: string
  command?: string
  /** The command asks to run without the tool's own fence. */
  outside?: true
  file?: string
  callId?: string
  input: Record<string, unknown>
  signal: AbortSignal
}

/** What Agentry offers a run while it works: answers to what it asks, on "This computer" the chat's browser and the screen, and the chat's own tools. */
export interface RunHost {
  approve(ask: HostAsk): Promise<'allowed' | 'rejected' | 'cancelled'>
  /** One JSON-RPC message to the browser's tool server; its reply (`undefined` for a notification). Absent: no browser. */
  browser?(message: Record<string, unknown>): Promise<Record<string, unknown> | undefined>
  /** The same for this computer's screen (`src/screen/brain-screen.ts`), which asks the person itself. Absent: no screen. */
  screen?(message: Record<string, unknown>): Promise<Record<string, unknown> | undefined>
  /** The same for the chat's own Agentry tools (`agentry-tools.ts`), which ask the person themselves. Absent: none. */
  agentry?(message: Record<string, unknown>): Promise<Record<string, unknown> | undefined>
}

export interface RunInput {
  task: string
  /** What the chat it answers in is about, beside the task: instructions, notes. Never set on Windows. */
  about?: string
  /** The program in this sandbox is too old for what was asked of it first ({@link RunOutcome} `old_program`). */
  isOldProgram?: boolean
  cwd: string
  model?: string
  /** The tool's own session id to continue; absent for a fresh run. */
  resume?: string
  /** A new session id for a fresh run (the tool may name its own, see {@link RunIo.session}). */
  sessionId: string
  /** The folder holding the agent's skills for this run (`CodingAdapter.skills`), when there is one. */
  skillsDir?: string
  /** Set when the run in a sandbox gets the screen (on a Desktop) or the sandbox's browser: what to add (`CodingAdapter.screen`) and the note. */
  screen?: { args: readonly string[]; note: string }
  /** For an agent that takes tool servers over ACP: the sandbox's browser, by name. */
  browser?: Record<string, { command: string; args: string[]; env: Record<string, string> }>
  /** Set for a run of a tool that can ask and be answered while it works (Claude Code): on "This computer", and in a sandbox for the chat's own tools. */
  host?: RunHost
  /** The chat's browser as an MCP server on this computer (`browser-relay.ts`), for a tool that calls MCP servers itself; its token is in the environment variable `tokenEnv`. */
  browserServer?: { url: string; tokenEnv: string }
  /** The chat's own Agentry tools the same way (`sandbox-relay.ts` in a sandbox), which ask the person themselves. */
  agentryServer?: { url: string; tokenEnv: string }
  /** This computer's screen the same way (`src/screen/brain-screen.ts`, which asks the person first). */
  screenServer?: { url: string; tokenEnv: string }
}

export interface RunIo {
  write(text: string): void
  endInput(): void
  /** The tool's stdout, line by line, each line bounded; ends when the process has exited and its streams closed. */
  lines: AsyncIterable<string>
  step(step: CodingStep): void
  /** What it writes or does before that is a step, where the tool tells. */
  live(piece: LivePiece): void
  /** The tool's own session id, once known. */
  session(id: string): void
  /** The tail of the process's stderr (bounded); complete once {@link lines} has ended. */
  stderr(): string
  /** What the run used, once the tool says (the last call wins). */
  usage(usage: RunUsage): void
  /** A plan window the tool reported; a later one of the same kind replaces an earlier one. */
  plan(window: PlanWindow): void
}

export interface RunOutcome {
  ok: boolean
  answer: string
  failure?: 'limit' | 'signed_out' | 'lost_session' | 'old_program' | 'other'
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
  /** Installs the program when it is missing, where that is not one npm package. */
  install?: string
  /** Version installed when the CLI is missing in a sandbox. */
  version: string
  /** The operator chose that version: it is not changed from the app. */
  isPinned?: boolean
  /** Arguments of a command that exits 0 when the sandbox user is signed in; used only when no credential is stored. */
  authCheck?: string
  /** The command's arguments for this run (the task is never among them). */
  argv(input: RunInput): string[]
  /** Environment for this one process: where the credential goes. Never persisted, never logged. */
  env(credential: string | undefined): Record<string, string>
  /** Variables of the sandbox removed for a run that has a stored credential, because the tool would use them instead (an API key is billed). */
  unset?: readonly string[]
  /** API keys it takes in the place of a sign-in; stored like one, `env` tells them apart. */
  keys?: readonly KeyName[]
  /** Shell run in the login shell before the command (and before `authCheck`): where the tool keeps its own state (`CODEX_HOME`). No secrets, no user text. */
  setup?: string
  /** Files to place before a run and read back after it; undefined when the sign-in is an env value. */
  files?: { path: string; newer(a: string, b: string): string }
  /**
   * Where the agent's Agentry skills go for this tool, as a plugin-style folder outside the workspace and the user's
   * own tool settings. `dir` is under `~/.agentry/coding/<tool>/`; `argv` adds the flags that load it.
   */
  skills?: {
    dir: string
    /** Folder inside `dir` that holds one folder per skill. */
    subdir: string
    /** A file the tool needs in `dir` before it loads the folder (path relative to `dir`). */
    manifest?: { path: string; text: string }
    argv(dir: string): string[]
    /**
     * `dir` is the tool's own skills folder, shared with the user's: nothing in it is wiped. Only the folders placed
     * earlier (listed in a marker file there) are removed, a folder the user put there is never touched or replaced.
     */
    shared?: boolean
  }
  /**
   * After the run (whatever its end), a shell step that prints what the tool left about the plan, and the parser of its
   * output. `session` is the tool's own session id of the run. Nothing is read when the run has no session.
   */
  afterRun?(session: string): { script: string; args: readonly string[]; parse(out: string): PlanWindow[] }
  /**
   * The tool's arguments that give it MCP servers started inside the sandbox: the screen server (`desktop-mcp`, on a
   * Desktop) without the `hiddenTools`, and `more` by name (the sandbox's browser). `argv` places them (and adds the note
   * from `RunInput.screen`). Absent: the tool gets neither.
   */
  screen?(server: { command: string; args: string[]; env: Record<string, string> } | undefined, hiddenTools: readonly string[], more?: Record<string, { command: string; args: string[]; env: Record<string, string> }>): string[]
  /** Feed the task, read the output and say how the run ended. */
  drive(io: RunIo, input: RunInput): Promise<RunOutcome>
}

const claudeCode = claudeCodeAdapter()
const codex = codexAdapter()

/** The adapters this build can run. */
export const ADAPTERS: ReadonlyMap<CodingToolId, CodingAdapter> = new Map<CodingToolId, CodingAdapter>([[claudeCode.id, claudeCode], [codex.id, codex]])
