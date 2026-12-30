/**
 * Coding tools on "This computer": the person's own installed `claude` and `codex`, signed in as they are, run in the
 * chat's folder. A standalone runner over the same adapters as the sandbox runner (`run.ts`): the adapter says how to
 * start the tool and read its output; this module starts the process on the host, with an allow-list environment (no
 * Agentry key, vault secret or DSH setting), and keeps the tool inside the folder. The tool runs behind its own fence
 * (`host-fence.ts`), never with its permission checks bypassed (the sandbox runner bypasses them because the sandbox is the boundary).
 */
import { spawn, type ChildProcess } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { statSync } from 'node:fs'
import { delimiter, posix, win32 } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import type { OwnerId } from '../auth/authenticator.ts'
import type { DelegationLedger } from '../delegation/ledger.ts'
import { DelegationRefusal, type StartedDelegation, type StartRequest, type Target, type UnavailableTarget } from '../delegation/targets.ts'
import { hostProcessEnv } from '../local/host-env.ts'
import type { AgentDelegation } from '../types.ts'
import { ACP_AGENTS, acpAgent, type AcpAgent } from './acp-agents.ts'
import { realAcpSpawn, runAcp, type AcpPermissionAsk, type AcpSpawn } from './acp.ts'
import { confineAcp, type AcpConfiner } from './acp-confine.ts'
import { COMMAND_OUTSIDE } from '../approvals/levels.ts'
import { ADAPTERS, type CodingAdapter, type CodingToolId, type HostAsk, type PlanWindow, type RunHost, type RunIo, type RunOutcome, type RunUsage } from './adapter.ts'
import { MODEL_RUN_LIMIT } from './budget.ts'
import { gitEnv } from './git-identity.ts'
import { hostFence, type HostFence } from './host-fence.ts'
import { codingHost, type CodingHost } from './host.ts'
import { placeHostSkills, skillList } from './host-skills.ts'
import type { AgentryCall } from './agentry-tools.ts'
import { pagesOf } from './pages.ts'
import { openBrowserRelay, RELAY_NAME, RELAY_TOKEN_ENV, SCREEN_TOKEN_ENV, type BrowserRelay } from './browser-relay.ts'
import { appScreen, gatedScreen, SCREEN_NAME, type GatedScreen } from '../screen/brain-screen.ts'
import { boundedLines, CodingError, explainFailure, resultText } from './run.ts'
import type { LivePiece } from './live-words.ts'
import { finalizeRun, type CodingStep, type ExternalRun } from './runs.ts'
import { allowedCoding } from './targets.ts'
import { batchCommandLine, isBatchLauncher } from './windows-cmd.ts'
import { namedSkill, withContext } from './slash.ts'
import { settleWindows, windowKey } from './usage.ts'

/** What the host knows about one coding tool on this computer. */
export interface HostTool {
  tool: CodingToolId
  name: string
  /** The program found on the person's PATH; absent when it is not installed. */
  path?: string
  /** Signed in with the person's own login (`<tool> auth status` / `login status` exits 0). An ACP agent has no such check: installed counts as usable, and it says itself when it is not signed in. */
  signedIn: boolean
  /** `acp` for a tool run through the generic ACP client (`acp.ts`). */
  protocol?: 'acp'
  /** An owner's own ACP agent (`custom:<id>`): how to start it. Absent for the build's tools. */
  agent?: AcpAgent
}

/** How the tool answers "am I signed in", on the host (the person's own store, not Agentry's file store). */
const AUTH_ARGS: Record<string, readonly string[]> = { 'claude-code': ['auth', 'status'], codex: ['login', 'status'] }

/**
 * @returns the full path of `command` on `pathValue`, trying the Windows executable extensions there; `undefined` when absent.
 */
export function findOnPath(command: string, pathValue: string, platform: NodeJS.Platform, exists: (path: string) => boolean, pathExt = '.EXE;.CMD;.BAT;.COM'): string | undefined {
  const api = platform === 'win32' ? win32 : posix
  const names = platform === 'win32' && !/\.[A-Za-z]+$/u.test(command) ? pathExt.split(';').filter(ext => ext !== '').map(ext => `${command}${ext.toLowerCase()}`) : [command]
  for (const dir of pathValue.split(platform === 'win32' ? ';' : delimiter)) {
    if (dir === '') continue
    for (const name of names) {
      const candidate = api.join(dir, name)
      if (exists(candidate)) return candidate
    }
  }
  return undefined
}

/** @returns the program a command names: a file when it is an absolute path, else what the PATH has; `undefined` when absent. */
export function resolveProgram(command: string, deps: Pick<DetectDeps, 'platform' | 'env' | 'exists'>): string | undefined {
  if ((deps.platform === 'win32' ? win32 : posix).isAbsolute(command)) return deps.exists(command) ? command : undefined
  return findOnPath(command, hostProcessEnv(deps.platform, deps.env)['PATH'] ?? '', deps.platform, deps.exists, deps.env['PATHEXT'])
}

export interface DetectDeps {
  platform: NodeJS.Platform
  env: Record<string, string | undefined>
  exists(path: string): boolean
  /** Runs a program with these arguments and the allow-list environment; resolves to its exit code (`null` when it could not run). */
  probe(path: string, args: readonly string[], env: Record<string, string>): Promise<number | null>
}

/**
 * Which of the build's coding tools are installed here, and signed in. Read-only: nothing is installed or changed.
 * The ACP agents (`acp-agents.ts`) are looked up only when `only` names them (`AGENTRY_CODING_TOOLS` switches them on).
 * `custom` are an owner's own agents, all looked up: a program name on the PATH or an absolute path that is a file.
 */
export async function detectHostTools(deps: DetectDeps, only?: readonly CodingToolId[], custom: readonly AcpAgent[] = []): Promise<HostTool[]> {
  const env = hostProcessEnv(deps.platform, deps.env)
  const out: HostTool[] = []
  for (const [tool, adapter] of ADAPTERS) {
    if (only !== undefined && !only.includes(tool)) continue
    const path = findOnPath(adapter.command, env['PATH'] ?? '', deps.platform, deps.exists, deps.env['PATHEXT'])
    if (path === undefined) { out.push({ tool, name: adapter.name, signedIn: false }); continue }
    const code = await deps.probe(path, AUTH_ARGS[tool] ?? ['--version'], env).catch(() => null)
    out.push({ tool, name: adapter.name, path, signedIn: code === 0 })
  }
  for (const agent of ACP_AGENTS) {
    if (only === undefined || !only.includes(agent.id)) continue
    const path = findOnPath(agent.command, env['PATH'] ?? '', deps.platform, deps.exists, deps.env['PATHEXT'])
    out.push({ tool: agent.id, name: agent.name, ...(path === undefined ? {} : { path }), signedIn: path !== undefined, protocol: 'acp' })
  }
  for (const agent of custom) {
    const path = resolveProgram(agent.command, deps)
    out.push({ tool: agent.id as CodingToolId, name: agent.name, ...(path === undefined ? {} : { path }), signedIn: path !== undefined, protocol: 'acp', agent })
  }
  return out
}

/**
 * The arguments for a run on the host: the adapter's own, with the sandbox runner's "bypass every permission and every
 * sandbox" flags replaced by the tool's own restricted mode, and the sandbox-only credential store setting left out so
 * the tool uses the person's own login. `fence` (`host-fence.ts`) adds its settings.
 * @throws CodingError for a tool this runner has no safe mode for.
 */
export function hostArguments(tool: CodingToolId, args: readonly string[], fence?: HostFence): string[] {
  const out: string[] = tool === 'codex' ? [...(fence?.codex ?? [])] : []
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!
    if (tool === 'claude-code' && arg === '--permission-mode') { out.push(arg, args[i + 1] === 'plan' ? 'plan' : 'acceptEdits'); i += 1; continue }
    if (tool === 'claude-code' && arg === '--settings' && fence?.settings !== undefined) { out.push(arg, JSON.stringify({ ...JSON.parse(args[i + 1]!) as object, ...fence.settings })); i += 1; continue }
    if (tool === 'codex' && arg === '-c' && args[i + 1] === 'cli_auth_credentials_store="file"') { i += 1; continue }
    if (tool === 'codex' && arg === '--dangerously-bypass-approvals-and-sandbox') { if (fence?.codex === undefined) out.push('--sandbox', 'workspace-write'); continue }
    out.push(arg)
  }
  if (tool !== 'claude-code' && tool !== 'codex') throw new CodingError(`${tool} has no restricted mode for This computer.`)
  if (out.some(arg => arg === 'bypassPermissions' || arg === '--dangerously-bypass-approvals-and-sandbox' || arg === '--dangerously-skip-permissions')) throw new CodingError('a run on This computer may not bypass the tool\'s permission checks.')
  return out
}

/** Whether `cwd` is the workspace or below it (the platform's rules: Windows ignores case). */
export function insideFolder(cwd: string, workspace: string, platform: NodeJS.Platform): boolean {
  const api = platform === 'win32' ? win32 : posix
  const fold = (p: string): string => (platform === 'win32' || platform === 'darwin' ? p.toLowerCase() : p)
  if (!api.isAbsolute(cwd) || !api.isAbsolute(workspace)) return false
  const rel = api.relative(fold(api.resolve(workspace)), fold(api.resolve(cwd)))
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${api.sep}`) && !api.isAbsolute(rel))
}

export interface HostSpawn {
  (path: string, args: readonly string[], options: { cwd: string; env: Record<string, string>; shell: boolean }): Pick<ChildProcess, 'stdin' | 'stdout' | 'stderr' | 'kill' | 'once'> & { pid?: number | undefined }
}

/** `shell` is set for a `.cmd` / `.bat` launcher: it runs through cmd.exe with a command line quoted by hand. */
const realSpawn: HostSpawn = (path, args, options) => {
  const { shell, ...rest } = options
  if (!shell) return spawn(path, [...args], { ...rest, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true })
  let line: string
  try {
    line = batchCommandLine(path, args)
  } catch (error: unknown) {
    throw new CodingError(`${error instanceof Error ? error.message : 'the tool could not be started'}; install its own program (not the npm launcher) to use it here.`)
  }
  return spawn(rest.env['ComSpec'] ?? 'cmd.exe', ['/d', '/s', '/c', `"${line}"`], { ...rest, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true, windowsVerbatimArguments: true })
}

/** A question to Agentry carries the whole change it asks about; one that was cut could never be answered. */
const MAX_HOST_LINE = 8 * 1024 * 1024

export interface HostRunInput {
  adapter: CodingAdapter
  /** The tool's program (from {@link detectHostTools}). */
  path: string
  task: string
  /** Where the tool runs; refused when it is not the workspace or below it. */
  cwd: string
  workspace: string
  model?: string | undefined
  resume?: string | undefined
  platform: NodeJS.Platform
  /** The API's environment, the source of the allow-list. */
  source: Record<string, string | undefined>
  signal: AbortSignal
  sink: { step(step: CodingStep): void; live?(piece: LivePiece): void; session(id: string): void; usage(usage: RunUsage): void; plan(window: PlanWindow): void }
  spawn?: HostSpawn
  git?: Record<string, string>
  /** Answers what the tool asks and lends it the chat's browser. Absent: it can ask nobody and refuses itself. */
  host?: RunHost | undefined  /** The chat's browser as an MCP server (`browser-relay.ts`), for a tool that calls MCP servers itself. */
  browserServer?: { url: string; token: string } | undefined
  /** This computer's screen the same way. */
  screenServer?: { url: string; token: string } | undefined
  /** The chat's skills, laid out for this tool (`host-skills.ts`). */
  skillsDir?: string | undefined
  /** Overrides the fence of this machine (tests); a real run always looks. */
  fence?: HostFence | undefined
}

/** Run the tool once on the host and let the adapter drive it. @throws CodingError when the folder rule or the safe mode refuses. */
export async function runOnHost(input: HostRunInput): Promise<{ outcome: RunOutcome; exitCode: number | null }> {
  const { adapter } = input
  if (!insideFolder(input.cwd, input.workspace, input.platform)) throw new CodingError(`${adapter.name} may only work inside the chosen folder.`)
  const runInput = { task: input.task, cwd: input.cwd, sessionId: randomUUID(), ...(input.model === undefined ? {} : { model: input.model }), ...(input.resume === undefined ? {} : { resume: input.resume }), ...(input.host === undefined ? {} : { host: input.host }), ...(input.browserServer === undefined ? {} : { browserServer: { url: input.browserServer.url, tokenEnv: RELAY_TOKEN_ENV } }), ...(input.screenServer === undefined ? {} : { screenServer: { url: input.screenServer.url, tokenEnv: SCREEN_TOKEN_ENV } }) }
  const fence = input.fence ?? (input.spawn === undefined ? await hostFence({ tool: adapter.id, path: input.path, workspace: input.workspace, platform: input.platform, source: input.source }) : undefined)
  const args = [...hostArguments(adapter.id, adapter.argv(runInput), fence), ...(input.skillsDir === undefined ? [] : adapter.skills?.argv(input.skillsDir) ?? [])]
  // The person's own login is used: nothing is passed in to sign the tool in.
  const env = hostProcessEnv(input.platform, input.source, { ...adapter.env(undefined), ...(input.git ?? {}), ...(input.browserServer === undefined ? {} : { [RELAY_TOKEN_ENV]: input.browserServer.token }), ...(input.screenServer === undefined ? {} : { [SCREEN_TOKEN_ENV]: input.screenServer.token }) })
  const child = (input.spawn ?? realSpawn)(input.path, args, { cwd: input.cwd, env, shell: input.platform === 'win32' && isBatchLauncher(input.path) })
  let exited = false
  const exit = new Promise<number | null>((resolve) => {
    child.once('exit', (code) => { exited = true; resolve(code) })
    child.once('error', () => { exited = true; resolve(null) })
  })
  const kill = (): void => { if (!exited) try { child.kill() } catch { /* already gone */ } }
  const onAbort = (): void => { kill() }
  if (input.signal.aborted) kill()
  input.signal.addEventListener('abort', onAbort, { once: true })
  let tail = ''
  const stderrEnded = new Promise<void>((resolve) => {
    if (child.stderr === null || child.stderr === undefined) { resolve(); return }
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
      if (child.stdout !== null && child.stdout !== undefined) yield* boundedLines(child.stdout, MAX_HOST_LINE)
      await stderrEnded
    })(),
    step: input.sink.step,
    live: input.sink.live ?? (() => undefined),
    session: input.sink.session,
    usage: input.sink.usage,
    plan: input.sink.plan,
    stderr: () => tail,
  }
  try {
    const outcome = await adapter.drive(io, runInput)
    return { outcome, exitCode: await exit }
  } finally {
    input.signal.removeEventListener('abort', onAbort)
    kill()
    await exit
  }
}

/** The real machine for {@link detectHostTools}: the file system and the tool's own `auth status` with a short time limit. */
export function systemDetectDeps(source: Record<string, string | undefined> = process.env): DetectDeps {
  return {
    platform: process.platform,
    env: source,
    exists: path => { try { return statSync(path).isFile() } catch { return false } },
    probe: (path, args, env) => new Promise((resolve) => {
      try {
        const batch = process.platform === 'win32' && isBatchLauncher(path)
        const child = batch
          ? spawn(env['ComSpec'] ?? 'cmd.exe', ['/d', '/s', '/c', `"${batchCommandLine(path, args)}"`], { env, stdio: 'ignore', windowsHide: true, windowsVerbatimArguments: true, timeout: 15_000 })
          : spawn(path, [...args], { env, stdio: 'ignore', windowsHide: true, timeout: 15_000 })
        child.once('error', () => resolve(null))
        child.once('exit', code => resolve(code))
      } catch {
        resolve(null)
      }
    }),
  }
}

export interface HostAcpInput {
  agent: ReturnType<typeof acpAgent> & object
  path: string
  runId: string
  task: string
  cwd: string
  workspace: string
  model?: string | undefined
  resume?: string | undefined
  platform: NodeJS.Platform
  source: Record<string, string | undefined>
  signal: AbortSignal
  sink: { step(step: CodingStep): void; session(id: string): void }
  approve?: ((ask: AcpPermissionAsk) => Promise<'allowed' | 'rejected' | 'cancelled'>) | undefined
  /** The chat's browser as an MCP server (`browser-relay.ts`); used only when the agent takes HTTP servers. */
  browserServer?: { url: string; token: string } | undefined
  screenServer?: { url: string; token: string } | undefined
  spawn?: AcpSpawn
  git?: Record<string, string>
  /** The person's own variables for their own agent; added after the allow-list. */
  ownEnv?: Record<string, string> | undefined
  /** DSH's `ctx.sandbox`: the agent runs under its write confinement. Absent only with an injected `spawn` (tests); a real run without it is refused. */
  confine?: AcpConfiner | undefined
}

/** Run an ACP agent once on the host, in the chat's folder, confined to it. @throws CodingError when the folder rule refuses or the confinement cannot run (`tier_unavailable:`). */
export async function runAcpOnHost(input: HostAcpInput): Promise<{ outcome: RunOutcome; exitCode: number | null }> {
  if (!insideFolder(input.cwd, input.workspace, input.platform)) throw new CodingError(`${input.agent.name} may only work inside the chosen folder.`)
  let spawnIt = input.spawn
  if (input.confine !== undefined || input.spawn === undefined) {
    const stateName = input.agent.source === 'custom' ? (input.agent.command.split(/[\\/]/u).pop() ?? '').replace(/\.[A-Za-z]+$/u, '') : input.agent.id
    const wrapped = await confineAcp(input.confine, stateName, input.path, input.agent.args, input.workspace, input.signal)
    const base = input.spawn ?? realAcpSpawn
    spawnIt = (_path, _args, options) => base(wrapped.path, wrapped.args, options)
  }
  const result = await runAcp({
    agent: input.agent, path: input.path, runId: input.runId, task: input.task, cwd: input.cwd, model: input.model, resume: input.resume, platform: input.platform, source: input.source,
    extraEnv: input.git, ownEnv: input.ownEnv, signal: input.signal, sink: input.sink, approve: input.approve, spawn: spawnIt,
    mcpServers: [
      ...(input.browserServer === undefined ? [] : [{ name: RELAY_NAME, url: input.browserServer.url, headers: { authorization: `Bearer ${input.browserServer.token}` } }]),
      ...(input.screenServer === undefined ? [] : [{ name: SCREEN_NAME, url: input.screenServer.url, headers: { authorization: `Bearer ${input.screenServer.token}` } }]),
    ],
  })
  return { outcome: result.outcome, exitCode: result.exitCode }
}

/**
 * Put an agent's permission request to the person through the chat's approval bridge (its level and "Always allow" first).
 * A command is asked as `bash`, a file change as `edit` inside the folder, anything else under its ACP kind.
 */
async function askPerson(approve: NonNullable<ReturnType<typeof codingHost>>['approve'] & object, chatId: string, runId: string, ask: AcpPermissionAsk, signal: AbortSignal): Promise<'allowed' | 'rejected' | 'cancelled'> {
  const input = typeof ask.rawInput === 'object' && ask.rawInput !== null ? ask.rawInput as Record<string, unknown> : {}
  const file = ask.kind === 'edit' || ask.kind === 'delete' || ask.kind === 'move'
  const toolName = ask.kind === 'execute' ? 'bash' : file ? 'edit' : `acp_${ask.kind}`
  const outcome = await approve(chatId, {
    source: `acp:${runId}`, runId, toolName, callId: ask.callId, prompt: ask.title, inWorkspace: file,
    input: ask.kind === 'execute' ? { command: typeof input['command'] === 'string' ? input['command'] : ask.title } : input,
    signal: AbortSignal.any([signal, ask.signal]),
  })
  return outcome === 'allowed-once' ? 'allowed' : outcome === 'rejected' ? 'rejected' : 'cancelled'
}

/** The address of a chat's browser tool server and what to send with every request. Never given to a tool. */
export interface ChatBrowser { url: string; headers: Record<string, string> }

/** @returns the caller of a browser's tool server (one JSON-RPC message over HTTP, its reply as JSON). */
export function browserCaller(browser: ChatBrowser, signal: AbortSignal, request: typeof fetch = fetch): NonNullable<RunHost['browser']> {
  return async (message) => {
    const res = await request(browser.url, { method: 'POST', headers: { ...browser.headers, 'content-type': 'application/json', accept: 'application/json' }, body: JSON.stringify(message), signal: AbortSignal.any([signal, AbortSignal.timeout(120_000)]) })
    if (message['id'] === undefined || res.status === 202) return undefined
    if (!res.ok) throw new CodingError('the browser did not answer.')
    return await res.json() as Record<string, unknown>
  }
}

/** Put what a tool asks to the person, by the chat's level and "Always allow" first. A file counts as workspace work only inside the folder. */
async function askAboutTool(approve: NonNullable<NonNullable<ReturnType<typeof codingHost>>['approve']>, chatId: string, runId: string, place: { workspace: string; platform: NodeJS.Platform }, ask: HostAsk, signal: AbortSignal): Promise<'allowed' | 'rejected' | 'cancelled'> {
  const inWorkspace = ask.kind === 'file' && ask.file !== undefined && insideFolder(ask.file, place.workspace, place.platform)
  const outcome = await approve(chatId, {
    source: `tool:${runId}`, runId,
    // Outside the folder it has a name of its own, so "Always allow" for the folder never covers the rest of the computer.
    toolName: ask.kind === 'command' ? (ask.outside === true ? COMMAND_OUTSIDE : 'bash') : ask.kind === 'file' ? (inWorkspace ? 'edit' : 'file_outside_folder') : ask.tool,
    ...(ask.callId === undefined ? {} : { callId: ask.callId }), prompt: ask.title, inWorkspace,
    input: ask.kind === 'command' ? { command: ask.command } : ask.input,
    signal: AbortSignal.any([signal, ask.signal]),
  })
  return outcome === 'allowed-once' ? 'allowed' : outcome === 'rejected' ? 'rejected' : 'cancelled'
}

/** The run's task and skills folder. A chat whose skills cannot be placed goes on without them. */
async function withHostSkills(host: CodingHost, input: { owner: string; chat: string; caller: string; adapter: CodingAdapter | undefined; task: string; isNew: boolean }): Promise<{ task: string; skillsDir?: string }> {
  const { adapter, task } = input
  if (host.hostSkills === undefined) return { task }
  try {
    const layout = adapter?.id === 'claude-code' ? adapter.skills : undefined
    const placed = await placeHostSkills(host.hostSkills.root, input.chat, layout, await host.skills(input.owner, input.chat, input.caller), host.hostSkills.warn)
    if (placed === undefined) return { task }
    if (layout !== undefined) return { task, skillsDir: placed.dir }
    const named = namedSkill(task, placed.folders, placed.dirOf)
    // A command of the agent's own stays first in its message.
    return { task: input.isNew ? withContext(named, `${await skillList(placed)}\n\n`) : named }
  } catch (error: unknown) {
    host.hostSkills.warn(`coding: skills were not placed: ${error instanceof Error ? error.name : 'error'}`)
    return { task }
  }
}

/** One run per folder at a time. */
const busy = new Set<string>()

export interface HostCodingTargetsInput {
  owner: OwnerId
  /** The chat's folder on this computer. */
  workspace: string
  delegation: AgentDelegation | undefined
  /** What {@link detectHostTools} found. */
  tools: readonly HostTool[]
  wait: boolean
  agentCtx: Context
  ledger: DelegationLedger
  platform?: NodeJS.Platform
  source?: Record<string, string | undefined>
  spawn?: HostSpawn
  /** Starts an ACP agent's process (tests). */
  acpSpawn?: AcpSpawn
  /** Overrides the agent context's `sandbox` service for an ACP agent's confinement (tests). */
  confine?: AcpConfiner
  /**
   * The person sent the task straight to the tool (`direct.ts`): the run is stored `unreported` so the model hears the
   * result with the next message, and it does not count against the model's run budget or hold a turn open.
   */
  direct?: boolean
  /** The tool is the chat's brain (`ExternalRun.brain`). */
  brain?: boolean
  /** False when the chat is not live, so a question could reach nobody: what would be asked is refused by the tool itself. */
  canAsk?: boolean
  /** The chat's browser, looked up when a run starts; `undefined` when it has none. */
  browser?: (() => Promise<ChatBrowser | undefined>) | undefined
  /** The agent has this computer's screen on (`OAIAgent.screen`): the run gets it too, through `gatedScreen`. */
  screen?: boolean | undefined
  /** The chat's own tools for a Claude Code run (`agentry-tools.ts`); asked for when a run starts. */
  bridge?: ((runId: string, signal: AbortSignal) => AgentryCall | undefined) | undefined
}

const answerText = (outcome: RunOutcome): string => outcome.answer

/** @returns one target per installed, signed-in tool the agent may use. None without a coding host. */
export function hostCodingTargets(input: HostCodingTargetsInput): Target[] {
  const host = codingHost()
  if (host === undefined) return []
  const usable = input.tools.filter(tool => tool.path !== undefined && tool.signedIn)
  return allowedCoding(input.delegation, usable.map(tool => tool.tool)).flatMap((toolId): Target[] => {
    const adapter = ADAPTERS.get(toolId)
    const found = usable.find(tool => tool.tool === toolId)
    const acp = found?.agent ?? acpAgent(toolId)
    if ((adapter === undefined && acp === undefined) || found?.path === undefined) return []
    const name = adapter?.name ?? acp!.name
    const platform = input.platform ?? process.platform
    const begin = async (request: StartRequest): Promise<StartedDelegation> => {
      const parent = String((request.exec.agent as { session?: { id?: unknown } } | undefined)?.session?.id ?? '')
      const root = host.rootSession(parent)
      let continueRun: ExternalRun | undefined
      if (request.continueId !== undefined) {
        continueRun = await host.findRun(input.owner, root, request.continueId)
        if (continueRun === undefined) throw new DelegationRefusal(`No ${name} run with id "${request.continueId}" in this chat.`)
        if (continueRun.provider !== toolId) throw new DelegationRefusal(`That run was ${continueRun.name}; continue it with ${continueRun.provider}.`)
      }
      if (input.direct !== true && !host.budget.canStart(root)) throw new DelegationRefusal(`${String(MODEL_RUN_LIMIT)} coding runs were started in this chat since the user last wrote. Do not start another: tell the user what is done and ask whether to go on.`)
      if (busy.has(input.workspace)) throw new DelegationRefusal(`A coding tool is still running in this folder. Wait for it to finish or stop it first.`)
      busy.add(input.workspace)
      const id = randomUUID()
      const now = (): number => Math.floor(Date.now() / 1000)
      const abort = new AbortController()
      const timer = setTimeout(() => { timedOut = true; abort.abort() }, host.timeoutMs)
      let timedOut = false
      let run: ExternalRun = { id, object: 'external_run', session_id: root, ...(root === parent ? {} : { parent_subagent_id: parent }), name: name, provider: toolId, ...(request.model === undefined ? {} : { model: request.model }), prompt: request.task, status: 'running', created_at: now(), ...(continueRun === undefined ? {} : { continues: continueRun.id }), ...(input.direct === true ? { unreported: true, direct: true } : {}), ...(input.brain === true ? { brain: true } : {}) }
      // The words of the chat's own brain are shown as it writes them.
      const live = input.brain === true ? host.live?.(root) : undefined
      let steps: CodingStep[] = []
      let usage: RunUsage | undefined
      const windows = new Map<string, PlanWindow>()
      let chain: Promise<void> = Promise.resolve()
      const record = (next: ExternalRun): void => {
        run = next
        chain = chain.then(async () => { try { await host.record(input.owner, next) } catch { /* the run goes on */ } })
      }
      record(run)
      const execute = async (): Promise<{ output: Array<{ type: 'text'; text: string }>; stopReason: string }> => {
        let outcome: RunOutcome = { ok: false, answer: '', failure: 'other' }
        let exitCode: number | null = null
        let relay: BrowserRelay | undefined
        let screenRelay: BrowserRelay | undefined
        let screenCall: GatedScreen | undefined
        let agentry: AgentryCall | undefined
        try {
          const model = request.model ?? await host.defaultModel(input.owner, toolId)
          const browser = host.approve === undefined ? undefined : await input.browser?.().catch(() => undefined)
          // Claude Code reaches the browser through its control channel; Codex and the ACP agents call an MCP server themselves.
          const relayed = acp !== undefined || adapter?.id === 'codex'
          const runHost: RunHost | undefined = host.approve === undefined || input.canAsk === false ? undefined : {
            approve: ask => askAboutTool(host.approve!, root, id, { workspace: input.workspace, platform }, ask, abort.signal),
            ...(browser === undefined || relayed ? {} : { browser: browserCaller(browser, abort.signal) }),
          }
          relay = browser === undefined || !relayed ? undefined : await openBrowserRelay(browserCaller(browser, abort.signal), () => {
            if (run.used_browser !== true && run.status === 'running') record({ ...run, used_browser: true, steps: [...steps] })
          }).catch(() => undefined)
          const browserServer = relay === undefined ? undefined : { url: relay.url, token: relay.token }
          // The screen asks the person itself, so it needs a live chat to ask in.
          const screenTarget = input.screen === true && host.approve !== undefined && input.canAsk !== false ? appScreen() : undefined
          screenCall = screenTarget === undefined ? undefined : gatedScreen({ target: screenTarget, sessionId: root, runId: id, ask: host.approve!, signal: abort.signal })
          if (screenCall !== undefined && runHost !== undefined && !relayed) runHost.screen = screenCall
          agentry = runHost === undefined || adapter?.id !== 'claude-code' ? undefined : input.bridge?.(id, abort.signal)
          if (agentry !== undefined) runHost!.agentry = agentry
          screenRelay = screenCall === undefined || !relayed ? undefined : await openBrowserRelay(screenCall).catch(() => undefined)
          const screenServer = screenRelay === undefined ? undefined : { url: screenRelay.url, token: screenRelay.token }
          const { task, skillsDir } = await withHostSkills(host, { owner: input.owner, chat: root, caller: parent, adapter, task: request.task, isNew: continueRun?.transcript_id === undefined })
          const ownEnv = acp?.loadEnv === undefined ? undefined : await acp.loadEnv()
          const result = acp !== undefined ? await runAcpOnHost({
            agent: acp, path: found.path!, runId: id, task, cwd: input.workspace, workspace: input.workspace, model, resume: continueRun?.transcript_id, platform,
            source: input.source ?? process.env, signal: abort.signal, ...(input.acpSpawn === undefined ? {} : { spawn: input.acpSpawn }),
            confine: input.confine ?? (input.agentCtx.get('sandbox') as AcpConfiner | undefined),
            git: gitEnv(await host.gitIdentity(input.owner).catch(() => undefined)), ownEnv,
            approve: host.approve === undefined || input.canAsk === false ? undefined : ask => askPerson(host.approve!, root, id, ask, abort.signal),
            browserServer, screenServer,
            sink: {
              step: (told) => { const step = host.keepPictures?.(root, told) ?? told; steps.push(step); if (run.status === 'running') record({ ...run, steps: [...steps] }); live?.step(step) },
              session: (session) => { if (run.transcript_id !== session) record({ ...run, transcript_id: session, steps: [...steps] }) },
            },
          }) : await runOnHost({
            adapter: adapter!, path: found.path!, task, skillsDir, cwd: input.workspace, workspace: input.workspace, model, resume: continueRun?.transcript_id, platform,
            source: input.source ?? process.env, signal: abort.signal, ...(input.spawn === undefined ? {} : { spawn: input.spawn }), host: runHost, browserServer, screenServer,
            git: gitEnv(await host.gitIdentity(input.owner).catch(() => undefined)),
            sink: {
              step: (told) => { const step = host.keepPictures?.(root, told) ?? told; steps.push(step); if (run.status === 'running') record({ ...run, steps: [...steps] }); live?.step(step) },
              session: (session) => { if (run.transcript_id !== session) record({ ...run, transcript_id: session, steps: [...steps] }) },
              live: (piece) => { live?.piece(piece) },
              usage: (value) => { usage = value },
              plan: (window) => { windows.set(windowKey(window), window); if (run.status === 'running') record({ ...run, plan: [...windows.values()], steps: [...steps] }) },
            },
          })
          outcome = result.outcome
          exitCode = result.exitCode
        } catch (error: unknown) {
          outcome = { ok: false, answer: '', failure: 'other', detail: error instanceof CodingError ? error.message : `${name} could not start on this computer.` }
        }
        clearTimeout(timer)
        live?.end(false)
        await relay?.close().catch(() => undefined)
        await screenRelay?.close().catch(() => undefined)
        screenCall?.close()
        agentry?.close()
        busy.delete(input.workspace)
        const aborted = abort.signal.aborted && !timedOut
        const reason = outcome.ok ? undefined : explainFailure(name, { signedIn: true, timedOut, timeoutMs: host.timeoutMs, aborted, exitCode, ...(outcome.detail === undefined ? {} : { detail: outcome.detail }) })
        const pages = pagesOf(steps, input.workspace)
        const closed: ExternalRun = { ...run, status: outcome.ok ? 'completed' : aborted ? 'cancelled' : 'failed', closed_at: now(), steps: [...steps], ...(pages.length === 0 ? {} : { pages }), ...(reason === undefined ? {} : { error: reason }), ...(usage === undefined ? {} : { usage }), ...(windows.size === 0 ? {} : { plan: [...windows.values()] }) }
        await chain
        record(outcome.ok ? finalizeRun(closed, answerText(outcome), undefined) : closed)
        await chain
        const forParent: RunOutcome = outcome.ok ? outcome : timedOut || aborted ? { ok: false, answer: '', detail: reason! } : outcome.failure === 'limit' || outcome.failure === 'signed_out' ? outcome : { ...outcome, detail: reason! }
        return { output: [{ type: 'text', text: resultText(forParent, [], id, settleWindows([...windows.values()], now())) }], stopReason: outcome.ok ? 'completed' : aborted ? 'aborted' : 'error' }
      }
      const result = execute()
      if (input.direct !== true) {
        host.budget.started(root)
        host.open.opened(root, id)
        void result.then(() => { host.open.closed(root, id) }, () => { host.open.closed(root, id) })
      }
      input.ledger.add({
        id, label: name, kind: 'coding',
        continueWith: (next: StartRequest) => begin({ ...next, continueId: id }),
        stop: async (): Promise<void> => { abort.abort() },
      }, result)
      if (!input.wait) return { id }
      const done = await result
      return { id, answer: done.output.map(block => block.text).join(''), ...(done.stopReason === 'completed' ? {} : { stopReason: done.stopReason }) }
    }
    return [{
      kind: 'coding', id: toolId, label: toolId, aliases: [name],
      description: `${name} writes and changes code in this chat's folder on the user's computer, signed in as the user. Give it the whole task; it reports back what it did.`,
      acceptsModel: true, start: begin,
    }]
  })
}

/** @returns the tools the agent may use that are not installed or not signed in here, with the reason (so the model can say why). */
export function hostCodingUnavailable(delegation: AgentDelegation | undefined, tools: readonly HostTool[]): UnavailableTarget[] {
  const known = tools.map(tool => tool.tool)
  return allowedCoding(delegation, known).flatMap((toolId) => {
    const found = tools.find(tool => tool.tool === toolId)
    if (found === undefined || (found.path !== undefined && found.signedIn)) return []
    return [{ label: toolId, aliases: [found.name], reason: found.path === undefined ? `${found.name} is not installed on this computer.` : `${found.name} is installed on this computer but not signed in. Ask the user to sign in to it in a terminal.` }]
  })
}

