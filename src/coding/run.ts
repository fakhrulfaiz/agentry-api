/**
 * One coding run in a sandbox, for any tool. The provider (`codingProvider`) is mounted inside a sandbox's preset
 * group, so the CLI starts through that sandbox's `subprocess` service, as the sandbox user. Order of one run: take
 * the sandbox's reservation, check or install the CLI, place credential files, snapshot the changed files, spawn
 * `bash -lc 'exec <command> "$@"'`, let the adapter drive it, read credentials back, diff, record, release.
 *
 * The task goes to the CLI on stdin and the credential in the one process's environment: neither is ever in argv,
 * in the sandbox's persistent environment, in a log or in a response.
 */
import type { LivePiece } from './live-words.ts'
import { randomUUID } from 'node:crypto'
import { StringDecoder } from 'node:string_decoder'
import type { ResolvedSubagentStartRequest, SubagentProvider, SubagentResult, SubagentRun } from '@deepseek-ai/dsh-subagent'
import { runAcp, type AcpMcpSpec } from './acp.ts'
import { acpAgent } from './acp-agents.ts'
import { SANDBOX_ACP, sandboxAdapter, sandboxSpawn, type SandboxAcpAdapter } from './acp-sandbox.ts'
import { readKey } from './keys.ts'
import { type CodingAdapter, type CodingToolId, type PlanWindow, type RunIo, type RunOutcome, type RunUsage } from './adapter.ts'
import { BRIDGE_NAME, type AgentryCall } from './agentry-tools.ts'
import { pagesOf } from './pages.ts'
import { TOOLS_TOKEN_ENV, type BrowserRelay } from './browser-relay.ts'
import { gitEnv } from './git-identity.ts'
import { codingHost, type CodingHost } from './host.ts'
import { finalizeRun, type ChangedFile, type CodingStep, type ExternalRun } from './runs.ts'
import { HIDDEN_SCREEN_TOOLS, SANDBOX_BROWSER_NOTE, SCREEN_NOTE, SCREEN_SERVER } from './screen.ts'
import { openSandboxRelay } from './sandbox-relay.ts'
import { BROWSER_SERVER_LABEL, runBrowserServer } from '../mount-browser.ts'
import { placeSkills, type SkillShell } from './skills.ts'
import { namedSkill } from './slash.ts'
import { planNote, resetWords, settleWindows, windowKey } from './usage.ts'

/** The answer handed to the parent is cut here; the card keeps the whole of it. */
export const MAX_RESULT_ANSWER = 4000
const MAX_LINE = 64 * 1024
/** With the chat's tools on the pipe a line can hold a whole call; one that is dropped would never be answered. */
const MAX_TOOL_LINE = 16 * 1024 * 1024
const MAX_CHANGES = 200
const MAX_LISTED_CHANGES = 30

/** A failure the user can act on; the message is safe to show. */
export class CodingError extends Error {
  override name = 'CodingError'
}

/** A second run was asked for in a sandbox that is already running one. */
export class SandboxBusyError extends Error {
  override name = 'SandboxBusyError'
  /** The id of the tool that is running. */
  readonly running: string
  constructor(running: string) {
    super(`${sandboxAdapter(running as CodingToolId)?.name ?? running} is still running in this sandbox. Wait for it to finish or stop it first.`)
    this.running = running
  }
}

export interface CodingRunOptions {
  tool: CodingToolId
  model?: string
  /** The earlier run to continue, in the same tool. */
  continueRun?: ExternalRun
  /** The user started this run directly: the model is told its result with the next message. */
  unreported?: boolean
  /** The tool is the chat's brain (`ExternalRun.brain`). */
  brain?: boolean
  /**
   * What to send when there is no session of the tool to resume (the earlier run kept none, or the sandbox was reset and
   * the tool no longer has it): the whole task. The run's own task may be only a follow-up to the earlier session.
   */
  freshTask?: string | undefined
  /** Set when the run is one answer inside the chat itself (`chat-brain.ts`): what happens goes here, and no run is stored. */
  into?: RunListener
  /** The tool's own session to go on with, for a run with {@link into}, which has no stored run to continue. */
  resume?: string | undefined
  /** What the chat's agent is told, for a run with {@link into}. */
  about?: string | undefined
}

export interface RunListener {
  step(step: CodingStep): void
  live?(piece: LivePiece): void
  session(id: string): void
  /** Once, when nothing of the run is left. */
  end(end: RunEnd): void
}

export type RunEnd = (
  | { ok: true; answer: string }
  /** `lost`: the session to go on with is gone, and nothing was done. */
  | { ok: false; reason: string; lost: boolean }
) & { usage?: RunUsage | undefined; plan: PlanWindow[] }

interface Reservation { options: CodingRunOptions; taken: boolean; /** Ends the run that took the reservation and waits for its end. */ halt?: () => Promise<void> }

/** Shared through `globalThis`: the caller and the provider may be separate bundles. */
const RESERVATIONS = Symbol.for('agentry.coding.reservations')
function reservations(): Map<string, Reservation> {
  const holder = globalThis as Record<symbol, unknown>
  return (holder[RESERVATIONS] ??= new Map<string, Reservation>()) as Map<string, Reservation>
}

/**
 * Claim a sandbox for one run before starting it; the provider's `start` for that sandbox takes the options.
 * @throws SandboxBusyError when a run is already reserved or running there.
 */
export function reserve(sandboxId: string, options: CodingRunOptions): void {
  const held = reservations().get(sandboxId)
  if (held !== undefined) throw new SandboxBusyError(held.options.tool)
  reservations().set(sandboxId, { options, taken: false })
}

/** Give a reservation back when the run never reached the provider (a later step failed). A run in progress frees itself. */
export function release(sandboxId: string): void {
  if (reservations().get(sandboxId)?.taken === false) reservations().delete(sandboxId)
}

/**
 * End the run that holds a sandbox (for a deleted sandbox or chat) and wait until it has closed and freed the sandbox.
 * Needs no chat or stored row. Does nothing when no run has started there.
 */
export async function stopSandboxRun(sandboxId: string): Promise<void> {
  await reservations().get(sandboxId)?.halt?.().catch(() => undefined)
}

/** @returns the options a sandbox's reservation holds, or `undefined` when it has none (for tests and diagnostics). */
export function reservationOf(sandboxId: string): CodingRunOptions | undefined {
  return reservations().get(sandboxId)?.options
}

/**
 * The run that holds a sandbox's screen: reserved or running there. It ends with the run, whatever the end (finish,
 * failure, stop, timeout), because the reservation is what ends then.
 * @returns the tool's id and display name, or `undefined` when no run holds the sandbox.
 */
export function activeRun(sandboxId: string): { tool: CodingToolId; name: string } | undefined {
  const tool = reservations().get(sandboxId)?.options.tool
  return tool === undefined ? undefined : { tool, name: sandboxAdapter(tool)?.name ?? tool }
}

const MOUNTED = Symbol.for('agentry.coding.mounted')
function mounted(): Map<string, SubagentProvider> {
  const holder = globalThis as Record<symbol, unknown>
  return (holder[MOUNTED] ??= new Map<string, SubagentProvider>()) as Map<string, SubagentProvider>
}

/** Make a sandbox's provider known to who answers a chat from it. @returns takes it out again. */
export function mountRunner(sandboxId: string, provider: SubagentProvider): () => void {
  mounted().set(sandboxId, provider)
  return () => { if (mounted().get(sandboxId) === provider) mounted().delete(sandboxId) }
}

/**
 * One answer of a tool inside the chat `chat`: it runs like any other run of the sandbox, but nothing is stored of it here.
 * @returns how it ended, once nothing of it runs any more.
 * @throws SandboxBusyError, CodingError: it could not start; the message is safe to show.
 */
export async function answerInSandbox(
  sandboxId: string,
  input: { chat: string; cwd: string; tool: CodingToolId; model?: string | undefined; task: string; resume?: string | undefined; about?: string | undefined; signal: AbortSignal },
  out: Pick<RunListener, 'step' | 'live' | 'session'>,
): Promise<RunEnd> {
  const provider = mounted().get(sandboxId)
  if (provider === undefined) throw new CodingError('The sandbox of this chat is not running.')
  let ended: RunEnd | undefined
  reserve(sandboxId, {
    tool: input.tool, brain: true, resume: input.resume, about: input.about, ...(input.model === undefined ? {} : { model: input.model }),
    into: { ...out, end: (end) => { ended = end } },
  })
  const run = await provider.start!({ cwd: input.cwd, signal: input.signal, prompt: [{ type: 'text', text: input.task }], parent: { session: { id: input.chat } } } as unknown as ResolvedSubagentStartRequest)
  await run.result
  return ended ?? { ok: false, reason: 'It ended without an answer.', lost: false, plan: [] }
}

/** The provider takes the options; from now on the run itself frees the sandbox. */
function take(sandboxId: string): CodingRunOptions {
  const held = reservations().get(sandboxId)
  if (held === undefined) throw new CodingError('Coding tools start through delegate; nothing was reserved for this run.')
  held.taken = true
  return held.options
}

function finish(sandboxId: string): void {
  reservations().delete(sandboxId)
}

interface Handle {
  stdin?: NodeJS.WritableStream | undefined
  stdout?: NodeJS.ReadableStream | undefined
  stderr?: NodeJS.ReadableStream | undefined
  done: Promise<{ exitCode: number | null }>
  terminate?: () => void
  waitForExit?: () => Promise<unknown>
}
interface SpawnSpec { argv: readonly string[]; cwd: string; env?: NodeJS.ProcessEnv | undefined; stdio?: unknown; graceMs?: number; signal?: AbortSignal; [key: string]: unknown }
export interface SubprocessService { spawn(spec: SpawnSpec): unknown }

export interface ProviderDeps {
  /** Provider name on `ctx.subagents`: `coding-<sandboxId>` (the registry is Host-wide). */
  name: string
  /** The sandbox's owner, whose credentials the runs use. */
  owner: string
  sandboxId: string
  /** A room of its own on the server (`room.ts`), which never holds the Vault's secrets. */
  isRoom?: boolean
  subprocess: SubprocessService
  logger: { warn(message: string): void }
}

/** Run a shell script in the sandbox's login shell and collect its output. `args` become `$1...`; `env` is for this one process. */
async function sh(subprocess: SubprocessService, script: string, cwd: string, ms: number, options: { env?: NodeJS.ProcessEnv; args?: readonly string[]; maxOut?: number } = {}): Promise<{ code: number | null; out: string }> {
  const child = subprocess.spawn({
    argv: ['bash', '-lc', script, 'sh', ...(options.args ?? [])],
    cwd,
    stdio: { stdin: 'ignore', stdout: 'pipe', stderr: 'pipe' },
    graceMs: 1000,
    signal: AbortSignal.timeout(ms),
    ...(options.env === undefined ? {} : { env: options.env }),
  }) as Handle
  const limit = options.maxOut ?? 64 * 1024
  let out = ''
  child.stdout?.on('data', (chunk: Buffer) => { if (out.length < limit) out += chunk.toString('utf8') })
  child.stderr?.on('data', (chunk: Buffer) => { if (out.length < limit) out += chunk.toString('utf8') })
  try {
    return { code: (await child.done).exitCode, out }
  } catch {
    return { code: null, out }
  }
}

/** The shell steps `placeSkills` needs, over a sandbox's subprocess service. */
function skillShell(subprocess: SubprocessService): SkillShell {
  return {
    run: (script, args, cwd) => sh(subprocess, script, cwd, 60_000, { args }),
    async feed(script, args, cwd, bytes) {
      const child = subprocess.spawn({ argv: ['bash', '-lc', script, 'sh', ...args], cwd, stdio: { stdin: 'pipe', stdout: 'pipe', stderr: 'pipe' }, graceMs: 1000, signal: AbortSignal.timeout(60_000) }) as Handle
      // The sandbox's subprocess service has no 'ignore' for output: read it and drop it.
      child.stdout?.resume()
      child.stderr?.resume()
      child.stdin?.on('error', () => undefined)
      child.stdin?.end(Buffer.from(bytes))
      try { return (await child.done).exitCode } catch { return null }
    },
  }
}

/**
 * Make sure the sandbox can run the tool: the CLI is there (`shared` by its machine or installed when missing) and, without a stored credential,
 * the sandbox user is signed in.
 * @returns a sentence for the answer when the CLI had to be installed, else `undefined`.
 * @throws CodingError with the reason.
 */
export async function preflight(subprocess: SubprocessService, opts: { name: string; command: string; npmPackage: string; version: string; install?: string | undefined; authCheck?: string | undefined; setup?: string | undefined; cwd: string; hasToken: boolean; /** The program every sandbox of the machine sees, when there is one. */ shared?: (() => Promise<string | undefined>) | undefined }): Promise<string | undefined> {
  let note: string | undefined
  const quoted = `'${opts.command.replace(/'/gu, `'\\''`)}'`
  const isThere = async (): Promise<boolean> => (await sh(subprocess, `command -v ${quoted} >/dev/null 2>&1`, opts.cwd, 30_000)).code === 0
  const link = async (): Promise<boolean> => {
    const path = await opts.shared?.().catch(() => undefined)
    if (path === undefined) return false
    return (await sh(subprocess, 'test -x "$1" && mkdir -p "$HOME/.local/bin" && ln -sf "$1" "$HOME/.local/bin/$2"', opts.cwd, 30_000, { args: [path, opts.command] })).code === 0 && isThere()
  }
  if (!await isThere() && !await link()) {
    const install = await sh(subprocess, `{ ${opts.install ?? `npm install -g --prefix "$HOME/.local" ${opts.npmPackage}@${opts.version}`}; } 2>&1 | tail -n 5; exit \${PIPESTATUS[0]}`, opts.cwd, 5 * 60_000)
    if (install.code !== 0) throw new CodingError(`${opts.name} is not installed in this sandbox and installing it failed: ${install.out.trim().split('\n').slice(-2).join(' ').slice(0, 300) || 'no output'}`)
    note = `${opts.name} was not in this sandbox, so ${opts.install === undefined ? `version ${opts.version}` : 'it'} was installed first.`
  }
  if (!opts.hasToken && opts.authCheck !== undefined && (await sh(subprocess, `${opts.setup ?? ''}${quoted} ${opts.authCheck} >/dev/null 2>&1`, opts.cwd, 30_000)).code !== 0) {
    throw new CodingError(`${opts.name} is not signed in. Sign in to ${opts.name === 'Claude Code' ? 'Claude' : opts.name} under Plugins, then Connect agents, then try again.`)
  }
  return note
}

/** What ended a run, for the reason a person reads. */
export interface FailureFacts { signedIn: boolean; timedOut: boolean; timeoutMs: number; aborted?: boolean; exitCode?: number | null; detail?: string | undefined }

/**
 * The reason a run did not complete, in words the user can act on.
 * @param name - the tool's display name.
 * @param facts - what the runner knows: a credential was used, the run hit the time limit, how the process ended.
 */
export function explainFailure(name: string, facts: FailureFacts): string {
  if (facts.timedOut) return `${name} timed out after ${String(Math.round(facts.timeoutMs / 60_000))} min and was stopped.`
  if (facts.aborted === true) return `${name} was stopped.`
  if (facts.detail !== undefined) return facts.detail
  if (facts.exitCode === 127) return `${name} is not installed in this sandbox.`
  const detail = facts.exitCode === undefined || facts.exitCode === null ? '' : ` (exit code ${String(facts.exitCode)})`
  return facts.signedIn
    ? `${name} could not finish. Its sign-in may have expired: sign in again under Plugins, then Connect agents.${detail}`
    : `${name} could not finish. If it is not signed in, sign in under Plugins, then Connect agents.${detail}`
}

/**
 * What the parent is told when a run ends: the answer (cut at 4,000 characters) and the files it changed, or what went
 * wrong and not to do the coding itself. The full answer and the steps stay on the card.
 */
export function resultText(outcome: RunOutcome, changes: readonly ChangedFile[], runId: string, plan: readonly PlanWindow[] = []): string {
  const files = changes.length === 0 ? '' : `\n\nChanged files:\n${changes.slice(0, MAX_LISTED_CHANGES).map(file => `- ${file.path} +${String(file.added)} -${String(file.removed)}`).join('\n')}${changes.length > MAX_LISTED_CHANGES ? `\n- and ${String(changes.length - MAX_LISTED_CHANGES)} more` : ''}`
  const near = planNote(plan)
  const id = `${near === undefined ? '' : `\n\n${near}`}\n\nDelegation id: ${runId} (pass it as continue to follow up).`
  if (outcome.ok) {
    const answer = outcome.answer.length > MAX_RESULT_ANSWER ? `${outcome.answer.slice(0, MAX_RESULT_ANSWER)}\n... (cut; the whole answer is on the card)` : outcome.answer
    return `${outcome.detail === undefined ? '' : `${outcome.detail}\n\n`}${answer}${files}${id}`
  }
  const never = 'Do not write the code yourself'
  switch (outcome.failure) {
    case 'limit':
      return `${outcome.detail ?? "The coding tool's plan usage limit was reached."} ${never}: tell the user and offer another signed-in coding tool.${files}${id}`
    case 'signed_out':
      return `${outcome.detail ?? 'The coding tool is not signed in.'} Tell the user to sign in under Plugins, then Connect agents, and offer another signed-in coding tool. ${never}.${files}${id}`
    case 'lost_session':
    case 'other':
      return `${outcome.detail ?? 'The coding tool could not finish.'} Report this to the user and offer another signed-in coding tool. ${never}.${files}${id}`
    default:
      return `${outcome.detail ?? 'The run ended without an answer.'}${files}${id}`
  }
}

/** stdout as bounded lines: a line over the limit is dropped whole. */
export async function* boundedLines(stream: NodeJS.ReadableStream, limit: number = MAX_LINE): AsyncGenerator<string> {
  const decoder = new StringDecoder('utf8')
  let buffer = ''
  let skipping = false
  const complete = function* (): Generator<string> {
    let at = buffer.indexOf('\n')
    while (at >= 0) {
      const line = buffer.slice(0, at)
      buffer = buffer.slice(at + 1)
      if (skipping) skipping = false
      else if (line.length <= limit) yield line.endsWith('\r') ? line.slice(0, -1) : line
      at = buffer.indexOf('\n')
    }
  }
  try {
    for await (const chunk of stream) {
      buffer += decoder.write(typeof chunk === 'string' ? Buffer.from(chunk) : chunk as Buffer)
      yield* complete()
      if (buffer.length > limit) { buffer = ''; skipping = true }
    }
  } catch (error: unknown) {
    // The stream is cut after the tool exited when something it started keeps the pipe open: what was read stands.
    if ((error as { code?: unknown } | null)?.code !== 'ERR_STREAM_PREMATURE_CLOSE') throw error
  }
  buffer += decoder.end()
  if (!skipping && buffer !== '' && buffer.length <= limit) yield buffer
}

const SNAPSHOT = [
  'root="$1"; bases="$2"',
  'for d in "$root" "$root"/*/; do',
  '  d="${d%/}"',
  '  [ -e "$d/.git" ] || continue',
  '  rel="${d#"$root"}"; rel="${rel#/}"',
  '  base=$(printf \'%s\\n\' "$bases" | awk -F\'\\t\' -v r="$rel" \'$1==r {print $2}\')',
  '  head=$(git -C "$d" rev-parse -q --verify HEAD 2>/dev/null)',
  '  printf \'R\\t%s\\t%s\\n\' "$rel" "$head"',
  '  git -C "$d" -c core.quotepath=off diff --numstat "${base:-HEAD}" 2>/dev/null | sed \'s/^/N\\t/\'',
  '  git -C "$d" -c core.quotepath=off ls-files --others --exclude-standard 2>/dev/null | while IFS= read -r f; do',
  '    n=$(wc -l < "$d/$f" 2>/dev/null | tr -d \' \')',
  '    printf \'U\\t%s\\t%s\\n\' "${n:-0}" "$f"',
  '  done',
  'done',
].join('\n')

interface Snapshot { heads: Map<string, string>; files: Map<string, { added: number; removed: number }> }

/** Per repository under the workspace (the folder and its direct subfolders): HEAD and the lines changed since `bases`. */
async function snapshot(subprocess: SubprocessService, cwd: string, bases?: ReadonlyMap<string, string>): Promise<Snapshot> {
  const result: Snapshot = { heads: new Map(), files: new Map() }
  const text = bases === undefined ? '' : [...bases].map(([rel, head]) => `${rel}\t${head}`).join('\n')
  const { out } = await sh(subprocess, SNAPSHOT, cwd, 60_000, { args: [cwd, text], maxOut: 1024 * 1024 })
  let rel = ''
  for (const line of out.split('\n')) {
    const [kind, a, b, c] = line.split('\t')
    const key = (path: string): string => rel === '' ? path : `${rel}/${path}`
    if (kind === 'R' && a !== undefined) { rel = a; if (b !== undefined && b !== '') result.heads.set(a, b) } else if (kind === 'N' && c !== undefined) {
      result.files.set(key(c), { added: Number(a) || 0, removed: Number(b) || 0 })
    } else if (kind === 'U' && b !== undefined) result.files.set(key(b), { added: Number(a) || 0, removed: 0 })
  }
  return result
}

/** The files whose state differs between two snapshots. */
function changedFiles(before: Snapshot, after: Snapshot): ChangedFile[] {
  const changed: ChangedFile[] = []
  for (const [path, now] of after.files) {
    const was = before.files.get(path)
    if (was === undefined || was.added !== now.added || was.removed !== now.removed) changed.push({ path, added: now.added, removed: now.removed })
  }
  return changed.sort((a, b) => a.path < b.path ? -1 : 1).slice(0, MAX_CHANGES)
}

/** Put a credential file in place for one run: the value travels in the placing process's environment, never in argv. */
async function placeFile(subprocess: SubprocessService, path: string, value: string, cwd: string): Promise<boolean> {
  const script = 'p="$AGENTRY_FILE"; case "$p" in "~/"*) p="$HOME/${p#"~/"}";; esac; d="$(dirname "$p")"; mkdir -p "$d" && chmod 700 "$d" && umask 077 && printf \'%s\' "$AGENTRY_VALUE" > "$p"'
  return (await sh(subprocess, script, cwd, 30_000, { env: { AGENTRY_FILE: path, AGENTRY_VALUE: value } })).code === 0
}

/** Read a credential file back and remove it. */
async function takeFile(subprocess: SubprocessService, path: string, cwd: string): Promise<string | undefined> {
  const script = 'p="$AGENTRY_FILE"; case "$p" in "~/"*) p="$HOME/${p#"~/"}";; esac; [ -f "$p" ] && cat "$p"; rm -f "$p"'
  const read = await sh(subprocess, script, cwd, 30_000, { env: { AGENTRY_FILE: path }, maxOut: 256 * 1024 })
  return read.code === 0 && read.out !== '' ? read.out : undefined
}

/** Per owner and tool, the last save in the queue: compare-and-save steps run one after another. Shared like the reservations. */
const SAVES = Symbol.for('agentry.coding.saves')

/**
 * Store a sign-in the tool refreshed during a run, only when it is newer than the one stored at this moment (another
 * sandbox may have saved a newer one meanwhile), and only while a sign-in is stored (one removed meanwhile stays removed).
 */
export async function keepNewer(host: Pick<CodingHost, 'credential' | 'saveCredential'>, owner: string, tool: CodingToolId, newer: (a: string, b: string) => string, after: string): Promise<void> {
  const holder = globalThis as Record<symbol, unknown>
  const queues = (holder[SAVES] ??= new Map<string, Promise<void>>()) as Map<string, Promise<void>>
  const key = `${owner}\u0000${tool}`
  const step = (queues.get(key) ?? Promise.resolve()).then(async () => {
    const stored = await host.credential(owner, tool)
    if (stored !== undefined && stored !== after && newer(stored, after) === after) await host.saveCredential(owner, tool, after)
  })
  const tail = step.catch(() => undefined)
  queues.set(key, tail)
  void tail.then(() => { if (queues.get(key) === tail) queues.delete(key) })
  await step
}

const textOf = (blocks: ReadonlyArray<{ type: string; text?: string }>): string => blocks.map(block => block.type === 'text' ? block.text ?? '' : '').join('')
const now = (): number => Math.floor(Date.now() / 1000)

interface StartRequest extends Pick<ResolvedSubagentStartRequest, 'cwd' | 'signal' | 'prompt'> {
  parent?: { session?: { id?: unknown } } | undefined
}

/**
 * The coding provider for one sandbox. It has no start-time capabilities: the tool, model and continuation come from
 * the reservation the caller made with `reserve`, which this provider takes.
 */
export function codingProvider(deps: ProviderDeps): SubagentProvider {
  return {
    name: deps.name,
    capabilities: { agentOptions: false, agentPreset: false, depthLimit: false },
    inheritsParentContext: false,
    async start(request: ResolvedSubagentStartRequest): Promise<SubagentRun> {
      const options = take(deps.sandboxId)
      try {
        return await startRun(deps, request as StartRequest, options)
      } catch (error: unknown) {
        finish(deps.sandboxId)
        throw error
      }
    },
  }
}

async function startRun(deps: ProviderDeps, request: StartRequest, options: CodingRunOptions): Promise<SubagentRun> {
  const host = codingHost()
  if (host === undefined) throw new CodingError('Coding tools are not set up on this server.')
  const adapter = sandboxAdapter(options.tool)
  const acp = SANDBOX_ACP.get(options.tool)
  if (adapter === undefined) throw new CodingError(`${options.tool} cannot run on this server.`)
  const { subprocess, owner } = deps
  const callerId = String(request.parent?.session?.id ?? '')
  const secrets = deps.isRoom === true ? [] : await host.secretsInReach?.(owner, deps.sandboxId, host.rootSession(callerId), callerId) ?? []
  if (secrets.length > 0) {
    const named = `${secrets.slice(0, 5).join(', ')}${secrets.length > 5 ? ` and ${String(secrets.length - 5)} more` : ''}`
    throw new CodingError(`${adapter.name} did not start: it could read the Vault secrets of this sandbox (${named}). In the Vault, let only other agents use them, or turn on "Run beside Vault secrets" in Plugins, Connect agents.`)
  }
  const credential = await host.credential(owner, options.tool)
  const installNote = await preflight(subprocess, { name: adapter.name, command: adapter.command, npmPackage: adapter.npmPackage, version: adapter.version, install: adapter.install, authCheck: adapter.authCheck, setup: adapter.setup, cwd: request.cwd, hasToken: credential !== undefined, ...(deps.isRoom === true ? {} : { shared: async () => host.sharedProgram?.(owner, deps.sandboxId, options.tool, adapter.version) }) })
  if (acp !== undefined && readKey(acp.acp.keys, credential) === undefined) throw new CodingError(`${adapter.name} has no key. Add one under Plugins, then Connect agents.`)
  let task = textOf(request.prompt)
  const parentId = callerId
  const rootId = host.rootSession(parentId)
  // The agent's skills, rebuilt for every run (outside the workspace and the user's own tool settings).
  let skillsDir: string | undefined
  if (adapter.skills !== undefined) {
    try {
      const folders = await host.skills(owner, rootId, parentId)
      const placed = skillsDir = await placeSkills(skillShell(subprocess), adapter.skills, folders, request.cwd, message => { deps.logger.warn(message) })
      if (placed !== undefined && adapter.id !== 'claude-code') task = namedSkill(task, folders, folder => `${placed}/${folder.name}`)
    } catch (error: unknown) {
      deps.logger.warn(`coding: skills were not placed: ${error instanceof Error ? error.name : 'error'}`)
    }
  }
  // On a Desktop computer the tool may use its screen (the host knows from the environment's template or image).
  const id = randomUUID()
  // On a Desktop computer the tool may use its screen; wherever the sandbox has the browser, the tool gets it too.
  // An agent that takes servers over ACP would see every screen tool, also the ones a run never gets: it has the browser only.
  const desktop = deps.isRoom !== true && adapter.screen !== undefined && acp === undefined && await host.desktop(owner, deps.sandboxId).catch(() => false)
  const browser = deps.isRoom === true || adapter.screen === undefined ? undefined : await host.sandboxBrowser?.(owner, deps.sandboxId, rootId).catch(() => undefined)
  const browserServers = browser === undefined ? {} : { [BROWSER_SERVER_LABEL]: runBrowserServer({ runId: id, port: browser.port, desktop: browser.desktop, workspace: request.cwd }) }
  const screen = adapter.screen === undefined || (!desktop && browser === undefined)
    ? undefined
    : {
        args: adapter.screen(desktop ? structuredClone(SCREEN_SERVER) : undefined, HIDDEN_SCREEN_TOOLS, browserServers),
        note: [desktop ? SCREEN_NOTE : undefined, browser === undefined ? undefined : SANDBOX_BROWSER_NOTE].filter(part => part !== undefined).join('\n\n'),
      }
  const before = await snapshot(subprocess, request.cwd)

  const abort = new AbortController()
  const stop = (): void => { abort.abort() }
  if (request.signal.aborted) stop()
  request.signal.addEventListener('abort', stop, { once: true })
  let timedOut = false
  const timer = setTimeout(() => { timedOut = true; stop() }, host.timeoutMs)

  let run: ExternalRun = {
    id,
    object: 'external_run',
    session_id: rootId,
    ...(rootId === parentId ? {} : { parent_subagent_id: parentId }),
    name: adapter.name,
    provider: options.tool,
    ...(options.model === undefined ? {} : { model: options.model }),
    prompt: task,
    status: 'running',
    created_at: now(),
    ...(options.continueRun === undefined ? {} : { continues: options.continueRun.id }),
    ...(options.unreported === true ? { unreported: true, direct: true } : {}),
    ...(options.brain === true ? { brain: true } : {}),
  }
  let steps: CodingStep[] = []
  let usage: RunUsage | undefined
  const windows = new Map<string, PlanWindow>()
  let chain: Promise<void> = Promise.resolve()
  const record = (next: ExternalRun): Promise<void> => {
    run = next
    if (options.into !== undefined) return chain
    chain = chain.then(async () => {
      try { await host.record(owner, next) } catch (error: unknown) { deps.logger.warn(`coding: could not record run ${id}: ${error instanceof Error ? error.name : 'error'}`) }
    })
    return chain
  }

  let credentialFile: string | undefined
  const cleanup = async (): Promise<void> => {
    clearTimeout(timer)
    request.signal.removeEventListener('abort', stop)
    try {
      if (credentialFile !== undefined) await takeFile(subprocess, credentialFile, request.cwd).catch(() => undefined)
    } finally {
      finish(deps.sandboxId)
    }
  }

  const execute = (): Promise<SubagentResult> => {
    return (async () => {
      let note = installNote
      let outcome: RunOutcome = { ok: false, answer: '', failure: 'other' }
      let exitCode: number | null = null
      let agentry: AgentryCall | undefined
      let relay: BrowserRelay | undefined
      // An answer inside the chat (`into`) shows its words itself.
      const live = options.brain === true && options.into === undefined ? host.live?.(rootId) : undefined
      try {
        // The chat's own tools, for the chat's brain: Claude Code asks for them over its open pipes, Codex calls a server beside it.
        agentry = options.brain === true ? host.chatTools?.(rootId, id, abort.signal) : undefined
        if (agentry !== undefined && (adapter.id === 'codex' || acp !== undefined)) {
          relay = await openSandboxRelay(subprocess, request.cwd, agentry).catch((error: unknown) => { deps.logger.warn(`coding: run ${id} goes on without the chat's tools: ${error instanceof Error ? error.message : 'error'}`); return undefined })
        }
        // What the program may do in its sandbox is not asked about, as before; the chat's tools ask the person themselves.
        const tools = agentry === undefined ? {} : adapter.id === 'claude-code'
          ? { host: { approve: async () => 'allowed' as const, agentry } }
          : relay === undefined ? {} : { agentryServer: { url: relay.url, tokenEnv: TOOLS_TOKEN_ENV } }
        let resume = options.resume ?? options.continueRun?.transcript_id
        let sent = task
        // A new session starts with the whole task, not with a follow-up to a session it does not have.
        const startOver = (): void => {
          if (options.freshTask === undefined || options.freshTask === sent) return
          sent = options.freshTask
          void record({ ...run, prompt: sent })
        }
        if (options.continueRun !== undefined && resume === undefined) {
          note = joinNotes(note, 'The earlier session was not kept, so this started a new session.')
          startOver()
        }
        let isOldProgram = false
        for (let attempt = 0; attempt < 3; attempt += 1) {
          const input = { task: sent, cwd: request.cwd, ...(options.about === undefined ? {} : { about: options.about, isOldProgram }), ...tools, ...(screen === undefined ? {} : { screen }), ...(acp === undefined ? {} : { browser: browserServers }), ...(skillsDir === undefined ? {} : { skillsDir }), ...(options.model === undefined ? {} : { model: options.model }), ...(resume === undefined ? {} : { resume }), sessionId: randomUUID() }
          const attemptRun = await (acp === undefined
            ? (sink: RunSink) => runOnce(deps, adapter, input, credential, relay === undefined ? {} : { [TOOLS_TOKEN_ENV]: relay.token }, abort.signal, sink)
            : (sink: RunSink) => runAcpOnce(deps, acp, { ...input, runId: id }, credential, relay, abort.signal, sink))({
            step: (told) => { const step = host.keepPictures?.(rootId, told) ?? told; options.into?.step(step); steps.push(step); if (run.status === 'running') void record({ ...run, steps: [...steps] }); live?.step(step) },
            live: (piece) => { options.into?.live?.(piece); live?.piece(piece) },
            session: (session) => { options.into?.session(session); if (run.transcript_id !== session) void record({ ...run, transcript_id: session, steps: [...steps] }) },
            usage: (value) => { usage = value },
            plan: (window) => {
              windows.set(windowKey(window), window)
              if (run.status === 'running') void record({ ...run, plan: [...windows.values()], steps: [...steps] })
            },
          })
          outcome = attemptRun.outcome
          exitCode = attemptRun.exitCode
          if (outcome.failure === 'old_program' && !abort.signal.aborted) { isOldProgram = true; continue }
          if (outcome.failure === 'lost_session' && resume !== undefined && options.into === undefined && !abort.signal.aborted) {
            note = joinNotes(note, 'The earlier session was gone (the sandbox may have been reset), so this started a new session.')
            resume = undefined
            steps = []
            startOver()
            continue
          }
          break
        }
      } catch (error: unknown) {
        deps.logger.warn(`coding: run ${id} failed: ${error instanceof Error ? error.name : 'error'}`)
        outcome = { ok: false, answer: '', failure: 'other' }
      }
      live?.end(false)
      agentry?.close()
      await relay?.close().catch(() => undefined)
      try {
        // A credential the tool refreshed while it ran: keep it when it is newer than what is stored now.
        if (adapter.files !== undefined && credentialFile !== undefined && credential !== undefined) {
          const after = await takeFile(subprocess, credentialFile, request.cwd).catch(() => undefined)
          credentialFile = undefined
          if (after !== undefined && after !== credential) {
            await keepNewer(host, owner, options.tool, adapter.files.newer, after).catch((error: unknown) => { deps.logger.warn(`coding: could not keep the refreshed sign-in: ${error instanceof Error ? error.name : 'error'}`) })
          }
        }
        // What the tool left about the plan (Codex writes it to its session file, not to its output).
        if (adapter.afterRun !== undefined && run.transcript_id !== undefined) {
          try {
            const step = adapter.afterRun(run.transcript_id)
            const read = await sh(subprocess, step.script, request.cwd, 30_000, { args: step.args, maxOut: 128 * 1024 })
            for (const window of read.code === 0 ? step.parse(read.out) : []) windows.set(windowKey(window), window)
          } catch {
            // no plan is shown
          }
          const reached = [...windows.values()].find(window => window.status === 'reached' && window.resets_at !== null)
          if (outcome.failure === 'limit' && reached?.resets_at != null && !/resets/u.test(outcome.detail ?? '')) {
            outcome = { ...outcome, detail: `${(outcome.detail ?? '').replace(/\.$/u, '')}, ${resetWords(reached.resets_at)}.` }
          }
        }
        // A sandbox that is already gone has no changes to list.
        const changed = changedFiles(before, await snapshot(subprocess, request.cwd, before.heads).catch(() => before))
        // A tool that answered but kept working in the background (no clean exit) was stopped, not finished.
        if (outcome.ok && abort.signal.aborted && exitCode !== 0) outcome = { ok: false, answer: outcome.answer, failure: 'other' }
        const aborted = abort.signal.aborted && !timedOut
        const failed = !outcome.ok
        const reason = failed ? explainFailure(adapter.name, { signedIn: credential !== undefined, timedOut, timeoutMs: host.timeoutMs, aborted, exitCode, ...(outcome.detail === undefined ? {} : { detail: outcome.detail }) }) : undefined
        const pages = pagesOf(steps, request.cwd)
        const closed: ExternalRun = {
          ...run,
          status: outcome.ok ? 'completed' : aborted ? 'cancelled' : 'failed',
          closed_at: now(),
          steps: [...steps],
          ...(changed.length === 0 ? {} : { changes: changed }),
          ...(pages.length === 0 ? {} : { pages }),
          ...(reason === undefined ? {} : { error: reason }),
          ...(failed && !aborted ? { failure: timedOut ? 'timeout' as const : outcome.failure === undefined || outcome.failure === 'old_program' ? 'other' as const : outcome.failure } : {}),
          ...(usage === undefined ? {} : { usage }),
          ...(windows.size === 0 ? {} : { plan: [...windows.values()] }),
        }
        await chain
        options.into?.end({
          ...(outcome.ok ? { ok: true, answer: outcome.answer } : { ok: false, reason: reason!, lost: outcome.failure === 'lost_session' }),
          usage, plan: [...windows.values()],
        })
        await record(outcome.ok ? finalizeRun(closed, outcome.answer, note) : closed)
        await chain
        const forParent: RunOutcome = outcome.ok
          ? { ...outcome, ...(note === undefined ? {} : { detail: note }) }
          : timedOut || aborted
            ? { ok: false, answer: '', detail: reason! }
            : outcome.failure === 'limit' || outcome.failure === 'signed_out' ? outcome : { ...outcome, detail: reason! }
        return {
          output: [{ type: 'text', text: resultText(forParent, changed, id, settleWindows([...windows.values()], now())) }],
          stopReason: outcome.ok ? 'completed' : aborted ? 'aborted' : 'error',
        } as SubagentResult
      } finally {
        await cleanup()
      }
    })()
  }

  let result: Promise<SubagentResult>
  try {
    if (adapter.files !== undefined && credential !== undefined) {
      // Set before placing: a placement that timed out after writing still leaves the file to remove.
      credentialFile = adapter.files.path
      if (!await placeFile(subprocess, adapter.files.path, credential, request.cwd)) throw new CodingError(`${adapter.name} could not be given its sign-in in this sandbox.`)
    }
    await record(run)
    result = execute()
  } catch (error: unknown) {
    await cleanup()
    throw error
  }

  const halt = async (): Promise<void> => {
    stop()
    await result.catch(() => undefined)
  }
  const held = reservations().get(deps.sandboxId)
  if (held !== undefined) held.halt = halt
  return {
    id: id as SubagentRun['id'],
    result,
    dispose: halt,
  }
}

function joinNotes(a: string | undefined, b: string): string {
  return a === undefined ? b : `${a} ${b}`
}

interface RunSink { step(step: CodingStep): void; live(piece: LivePiece): void; session(id: string): void; usage(usage: RunUsage): void; plan(window: PlanWindow): void }

const noEntry = (name: string): string => `${name} did not get in with the key. Check it under Plugins, then Connect agents.`

/** One run of an agent that speaks ACP. The sandbox is the boundary, as for the others, so what it does there is not asked about; the chat's tools ask the person themselves. */
async function runAcpOnce(
  deps: ProviderDeps,
  adapter: SandboxAcpAdapter,
  input: Parameters<CodingAdapter['drive']>[1] & { runId: string },
  credential: string | undefined,
  relay: BrowserRelay | undefined,
  signal: AbortSignal,
  sink: RunSink,
): Promise<{ outcome: RunOutcome; exitCode: number | null }> {
  const env = {
    ...adapter.env(credential), ...gitEnv(await codingHost()?.gitIdentity(deps.owner).catch(() => undefined)),
    ...(relay === undefined ? {} : adapter.acp.toolsEnv?.({ url: relay.url, token: relay.token }) ?? {}),
  }
  const mcpServers: AcpMcpSpec[] = [
    ...Object.entries(input.browser ?? {}).map(([name, server]) => ({ name, ...server })),
    ...(relay === undefined || adapter.acp.toolsEnv !== undefined ? [] : [{ name: BRIDGE_NAME, url: relay.url, headers: { authorization: `Bearer ${relay.token}` } }]),
  ]
  const { outcome, exitCode } = await runAcp({
    agent: { id: adapter.id, name: adapter.name, command: adapter.command, args: adapter.acp.args, ...(acpAgent(adapter.id)?.takesHttp === true ? { takesHttp: true as const } : {}) }, path: adapter.command,
    runId: input.runId, task: input.screen === undefined ? input.task : `${input.screen.note}\n\n${input.task}`, cwd: input.cwd,
    model: input.model, strictModel: true, resume: input.resume, mcpServers, platform: 'linux', source: {}, signal, sink, approve: async () => 'allowed',
    spawn: sandboxSpawn(deps.subprocess, adapter, env),
  })
  // Some agents end well with their model's refusal as the answer.
  const refused = outcome.ok ? /^(?:HTTP (?=[45])|API call failed after )(\d+)\b/u.exec(outcome.answer)?.[1] : undefined
  if (refused !== undefined) {
    const failure = refused === '401' || refused === '403' ? 'signed_out' as const : refused === '402' || refused === '429' ? 'limit' as const : 'other' as const
    return { outcome: { ok: false, answer: '', failure, detail: failure === 'signed_out' ? noEntry(adapter.name) : `${adapter.name} stopped: ${outcome.answer.slice(0, 200)}` }, exitCode }
  }
  return { outcome: outcome.failure === 'signed_out' ? { ...outcome, detail: noEntry(adapter.name) } : outcome, exitCode }
}

/** Spawn the tool once and let the adapter drive it; waits for the process to be gone. */
async function runOnce(
  deps: ProviderDeps,
  adapter: CodingAdapter,
  input: Parameters<CodingAdapter['drive']>[1],
  credential: string | undefined,
  relayEnv: Record<string, string>,
  signal: AbortSignal,
  sink: RunSink,
): Promise<{ outcome: RunOutcome; exitCode: number | null }> {
  const own = adapter.env(credential)
  const unset = credential === undefined ? [] : (adapter.unset ?? []).filter(name => own[name] === undefined)
  const child = deps.subprocess.spawn({
    // A login shell, so the sandbox user's PATH (~/.local/bin, where npm installs the CLI) applies.
    argv: ['bash', '-lc', `${unset.length === 0 ? '' : `unset ${unset.join(' ')}; `}${adapter.setup ?? ''}exec ${adapter.command} "$@"`, adapter.command, ...adapter.argv(input), ...(input.skillsDir === undefined || adapter.skills === undefined ? [] : adapter.skills.argv(input.skillsDir))],
    cwd: input.cwd,
    stdio: { stdin: 'pipe', stdout: 'pipe', stderr: 'pipe' },
    graceMs: 3000,
    // The credential reaches this one process only: not the sandbox's persistent environment.
    // The owner's git name and email reach this one process too: they win over a repository's own user.name.
    env: { ...own, ...relayEnv, ...gitEnv(await codingHost()?.gitIdentity(deps.owner).catch(() => undefined)) },
  }) as Handle
  let exited = false
  const exit = Promise.resolve(child.done).then(
    (value) => { exited = true; return value.exitCode },
    () => { exited = true; return null },
  )
  const kill = (): void => {
    if (exited) return
    try { child.terminate?.() } catch { /* already gone */ }
  }
  // A process the tool left behind may hold a pipe open; once the tool itself is gone, give the streams a moment, then close them.
  void exit.then(() => { setTimeout(() => { (child.stdout as { destroy?: () => void } | undefined)?.destroy?.(); (child.stderr as { destroy?: () => void } | undefined)?.destroy?.() }, 2000).unref() })
  const onAbort = (): void => { kill() }
  if (signal.aborted) kill()
  signal.addEventListener('abort', onAbort, { once: true })
  let tail = ''
  const stderrEnded = new Promise<void>((resolve) => {
    if (child.stderr === undefined) { resolve(); return }
    child.stderr.on('data', (chunk: Buffer | string) => { tail = (tail + chunk.toString()).slice(-8 * 1024) })
    child.stderr.on('end', resolve)
    child.stderr.on('close', resolve)
    child.stderr.on('error', resolve)
  })
  child.stdin?.on('error', () => undefined)
  const io: RunIo = {
    write: (text) => { child.stdin?.write(text) },
    endInput: () => { child.stdin?.end() },
    lines: (async function* () {
      if (child.stdout !== undefined) yield* boundedLines(child.stdout, MAX_TOOL_LINE)
      await stderrEnded
    })(),
    step: sink.step,
    live: sink.live,
    session: sink.session,
    usage: sink.usage,
    plan: sink.plan,
    stderr: () => tail,
  }
  try {
    const outcome = await adapter.drive(io, input)
    return { outcome, exitCode: await exit }
  } finally {
    signal.removeEventListener('abort', onAbort)
    kill()
    if (!exited) await Promise.resolve(child.waitForExit?.()).catch(() => undefined)
    await exit
  }
}
