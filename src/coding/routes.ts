/**
 * Coding tools over HTTP (Agentry extension, owner scoped): sign-in, settings, direct runs and stopping a delegation.
 *
 * - `GET /agents/coding-tools`: `{ object: 'list', data: CodingTool[], preferred, secrets_enabled, git }`; never a credential. A tool run through ACP (`acp-agents.ts`, on `AGENTRY_CODING_TOOLS`) is an entry with `protocol: 'acp'` and `installed` (found on the host's PATH); its `signed_in` means installed, as it uses the person's own login.
 * - `POST /agents/coding-tools` `{ preferred?, git?, default_brain? }`: "Use for coding", the git name and email runs commit as (`git: null` clears; 400 `bad_git_identity`) and the owner's default brain (`{ tool, model? }`, or null for Agentry's own loop: where a new chat or a bot with no brain of its own thinks); answers like the GET, which also carries `default_brain`.
 * - `POST /agents/coding-tools/{tool}` `{ model }`: the tool's default model (`null` clears); answers the `CodingTool`.
 * - `POST /agents/coding-tools/{tool}/sign-in`: `{ id, url, user_code? }`.
 * - `POST /agents/coding-tools/{tool}/sign-in/complete` `{ id, code? }`: the `CodingTool`, or 202 `{ pending: true }` while a device sign-in waits.
 * - `POST /agents/coding-tools/{tool}/key` `{ name, key, model? }`: an API key instead of a sign-in, for the agents that take one (`keys`); answers the `CodingTool`.
 * - `POST /agents/coding-tools/{tool}/install`: 202, download its program to this server; `DELETE`: remove it. Admins only; `server_program` says how it is.
 * - `DELETE /agents/coding-tools/{tool}/sign-in/{id}`: cancel. `DELETE /agents/coding-tools/{tool}`: sign out.
 * - `POST /agents/sessions/{id}/delegations` `{ to, task, new_session?, continue? }`: a direct run (`continue` is a run id of this chat and tool: that run's session goes on); answers the subagent resource.
 * - `POST /agents/sessions/{id}/subagents/{sid}/stop`: stop a helper or a coding run; answers the subagent resource.
 *
 * Without secrets.key sign-in and settings answer 501 `secrets_disabled`.
 */
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { SessionId } from '@deepseek-ai/dsh-session'
import type { OwnerId } from '../auth/authenticator.ts'
import { AgentsApiRequestError } from '../errors.ts'
import { SelfContained } from '../self-contained.ts'
import type { Route } from '../gateway/types.ts'
import type { LoggedSubagent } from '../history/session-history.ts'
import { badRequest, errorMessage, json, notFound, readBody, routeParam, writeRequestError } from '../http.ts'
import { subagentsOf } from '../mount-delegate-tools.ts'
import { SecretsDisabledError, type OwnerSecrets } from '../secrets/owner-secrets.ts'
import { SignInError } from '../claude-code/signin.ts'
import type { SessionIndexRow } from '../store/store.ts'
import { acpAgent, isCustomToolId, type AcpAgent } from './acp-agents.ts'
import type { CustomAgents } from './custom-agents.ts'
import { SANDBOX_ACP, sandboxAdapter } from './acp-sandbox.ts'
import { ADAPTERS, CODING_TOOL_IDS, type CodingToolId, type PlanWindow } from './adapter.ts'
import { readKey, type KeyName } from './keys.ts'
import type { Rooms, ServerProgram } from './room.ts'
import type { GitIdentity } from './git-identity.ts'
import { DirectError, startDirect, stopHostRun, type DirectDeps } from './direct.ts'
import { checkGitIdentity } from './git-identity.ts'
import { codingHost, codingSecret } from './host.ts'
import { bwrapWorks, fenceState, type FenceState } from './host-fence.ts'
import { detectHostTools, resolveProgram, systemDetectDeps, type HostTool } from './host-target.ts'
import { configOf } from '../session-resource.ts'
import { runResource } from './runs.ts'
import { effectivePreferred, MODEL_NAME, outsideDefault, planOf, readDefaultBrain, toolBrain, type CodingPrefs, type CodingSettings, type DefaultBrain } from './settings.ts'
import type { SignInRegistry } from './sign-in.ts'

/** The one tool whose program a server keeps for the chats and sign-ins of its people. */
const SERVER_PROGRAM: CodingToolId = 'claude-code'

/** A coding tool as the web app sees it. */
export interface CodingTool {
  id: CodingToolId
  name: string
  signed_in: boolean
  /** How the person signs in: paste a code, enter a code on the tool's page, or in the sandbox's terminal. */
  sign_in: 'code' | 'device' | 'terminal' | 'key'
  /** Whose API keys it takes, by the variable that holds one (with `sign_in: 'key'` the only way in, else instead of the sign-in), and whether a model has to be named with it. */
  keys?: readonly KeyName[]
  needs_model?: boolean
  /** What is stored is an API key, not a sign-in. */
  has_key?: true
  /** Its program on this server, where it can be put there (`POST …/install`). */
  server_program?: ServerProgram & { can_install: boolean }
  /** Signed in with the person's own login on this computer, for chats that run there (only where the API is on their machine). */
  signed_in_here?: boolean
  /** Claude Code on this computer: whether the commands it runs in a chat are fenced (`host-fence.ts`). */
  fence?: FenceState
  /** As a chat's brain it needs no sandbox on this server (`room.ts`). */
  without_sandbox?: true
  /** As a chat's or bot's brain it answers in the chat itself, with the tools, apps and skills of that agent or bot. */
  in_chat?: true
  /** Epoch seconds of the stored sign-in; `null` when signed out. */
  updated_at: number | null
  /** The default model; `null` for the tool's own. */
  model: string | null
  /** The plan windows the tool last reported (empty until a run reports one); one that has reset shows no share used. */
  plan: PlanWindow[]
  /** Epoch seconds when the newest window was seen, "as of the last run"; `null` with none. */
  plan_seen_at: number | null
  /** `acp` for a tool run through the Agent Client Protocol on This computer; absent for the others. */
  protocol?: 'acp'
  /** ACP tools only: the command that installs the tool. */
  install_command?: string
  /** ACP tools only: the program to run in a terminal to sign in. */
  command?: string
  /** ACP tools only: the command was found on the host's PATH. */
  installed?: boolean
  /** `custom` for the owner's own ACP agent (id `custom:<id>`); absent for the build's tools. */
  source?: 'custom'
}

export interface CodingToolsDeps {
  /** The tools the deployment offers, in order (each has an adapter). */
  tools: readonly CodingToolId[]
  secrets: OwnerSecrets
  /** Whether a tool answers in a chat that has no sandbox. Absent: none does. */
  withoutSandbox?: (tool: CodingToolId) => Promise<boolean>
  answersInChat?: (tool: CodingToolId) => boolean
  /** The owner's own ACP agents, listed after the tools above and run on This computer. Absent: none. */
  customAgents?: CustomAgents
  settings: CodingSettings
  /** Checks a default that names an outside agent. Absent: none can be named. */
  outside?: Pick<SelfContained, 'check'>
  signIns: SignInRegistry
  direct: DirectDeps
  requireSession(res: ServerResponse, owner: OwnerId, sessionId: string): Promise<SessionIndexRow | undefined>
  /** One child of a session (a helper or a coding run). */
  subagentOf(row: SessionIndexRow, id: string): Promise<LoggedSubagent | undefined>
  /** How long a stop waits for the run to close before answering (default 3 s). */
  stopWaitMs?: number
  /** Which ACP tools are installed on the host (default: look on its PATH, at most every 30 s). */
  /** The tools found on the person's own computer, each with whether its own login works there; absent where the API is not on their machine. */
  hostTools?(): Promise<readonly HostTool[]>
  /** Whether Claude Code's commands are fenced here (default: look). */
  fence?(): Promise<FenceState>
  detectAcp?(tools: readonly CodingToolId[]): Promise<readonly HostTool[]>
  /** The programs that this server can download for its people; absent where it cannot (the desktop app, not Linux). */
  programs?: Pick<Rooms, 'state' | 'install' | 'remove'> & { mayChange(owner: OwnerId): boolean }
}

function fail(res: ServerResponse, status: number, code: string, message: string): void {
  json(res, status, { error: { type: status >= 500 ? 'server_error' : 'invalid_request_error', message, code } })
}

/** The Task-4 routes. */
export class CodingToolsApi {
  constructor(private readonly deps: CodingToolsDeps) {}

  routes(): Route[] {
    return [
      { method: 'GET', pattern: '/agents/coding-tools', handler: (_req, res, _url, _params, p) => this.list(res, p.owner) },
      { method: 'POST', pattern: '/agents/coding-tools', handler: (req, res, _url, _params, p) => this.setPreferred(req, res, p.owner) },
      { method: 'POST', pattern: '/agents/coding-tools/:tool/sign-in/complete', handler: (req, res, _url, params, p) => this.complete(req, res, params, p.owner) },
      { method: 'POST', pattern: '/agents/coding-tools/:tool/install', handler: (_req, res, _url, params, p) => this.changeProgram(res, params, p.owner, true) },
      { method: 'DELETE', pattern: '/agents/coding-tools/:tool/install', handler: (_req, res, _url, params, p) => this.changeProgram(res, params, p.owner, false) },
      { method: 'POST', pattern: '/agents/coding-tools/:tool/key', handler: (req, res, _url, params, p) => this.setKey(req, res, params, p.owner) },
      { method: 'POST', pattern: '/agents/coding-tools/:tool/sign-in', handler: (_req, res, _url, params, p) => this.start(res, params, p.owner) },
      { method: 'DELETE', pattern: '/agents/coding-tools/:tool/sign-in/:sign_in_id', handler: (_req, res, _url, params, p) => this.cancel(res, params, p.owner) },
      { method: 'POST', pattern: '/agents/coding-tools/:tool', handler: (req, res, _url, params, p) => this.setModel(req, res, params, p.owner) },
      { method: 'DELETE', pattern: '/agents/coding-tools/:tool', handler: (_req, res, _url, params, p) => this.signOut(res, params, p.owner) },
      { method: 'POST', pattern: '/agents/sessions/:session_id/delegations', handler: (req, res, _url, params, p) => this.delegate(req, res, params, p.owner) },
      { method: 'POST', pattern: '/agents/sessions/:session_id/subagents/:subagent_id/stop', handler: (_req, res, _url, params, p) => this.stop(res, params, p.owner) },
    ]
  }

  /** The tools as the list route answers them (for the harness list). */
  /** Looks again for the programs on this computer at the next read (one was just installed). */
  forgetFound(): void { this.#acpSeen = undefined }

  async toolsFor(owner: OwnerId): Promise<CodingTool[]> {
    return (await this.#listBody(owner)).data
  }

  async signedIn(owner: OwnerId): Promise<CodingToolId[]> {
    const signed: CodingToolId[] = []
    for (const tool of this.deps.tools) if ((await this.deps.secrets.status(owner, codingSecret(tool))).configured) signed.push(tool)
    return signed
  }

  #fenceSeen: { at: number; state: Promise<FenceState> } | undefined

  /** Looked up at most once a minute: the person may install what is missing meanwhile. */
  #fence(): Promise<FenceState> {
    const now = Date.now()
    if (this.#fenceSeen === undefined || now - this.#fenceSeen.at > 60_000) {
      const deps = systemDetectDeps()
      this.#fenceSeen = { at: now, state: (this.deps.fence?.() ?? fenceState({ platform: deps.platform, find: program => resolveProgram(program, deps), works: bwrapWorks })).catch(() => ({ on: false })) }
    }
    return this.#fenceSeen.state
  }

  #acpSeen: { at: number; found: Promise<readonly HostTool[]> } | undefined

  /** The ACP tools of this deployment found on the host, looked up at most every 30 seconds. */
  #acpTools(): Promise<readonly HostTool[]> {
    const now = Date.now()
    if (this.#acpSeen === undefined || now - this.#acpSeen.at > 30_000) {
      const wanted = this.deps.tools.filter(tool => acpAgent(tool) !== undefined)
      this.#acpSeen = { at: now, found: wanted.length === 0 ? Promise.resolve([]) : (this.deps.detectAcp?.(wanted) ?? detectHostTools(systemDetectDeps(), wanted)).catch(() => []) }
    }
    return this.#acpSeen.found
  }

  async #tool(tool: CodingToolId, owner: OwnerId, prefs: CodingPrefs): Promise<CodingTool> {
    const acp = acpAgent(tool)
    // Where the API is not on the person's computer, these run in a sandbox like the others, with a key.
    const keyed = this.deps.hostTools === undefined ? SANDBOX_ACP.get(tool) : undefined
    if (acp !== undefined && keyed === undefined) {
      const installed = (await this.#acpTools()).find(found => found.tool === tool)?.path !== undefined
      return { id: tool, name: acp.name, signed_in: installed, sign_in: 'terminal', updated_at: null, model: prefs.models[tool] ?? null, plan: [], plan_seen_at: null, protocol: 'acp', installed, command: acp.command, ...(acp.install === undefined ? {} : { install_command: acp.install }) }
    }
    const status = await this.deps.secrets.status(owner, codingSecret(tool))
    const keys = keyed?.acp.keys ?? ADAPTERS.get(tool)?.keys
    const hasKey = keyed === undefined && keys !== undefined && status.configured && readKey(keys, await this.deps.secrets.get(owner, codingSecret(tool)).catch(() => undefined)) !== undefined
    const here = (await this.deps.hostTools?.().catch(() => []))?.find(found => found.tool === tool)
    return {
      id: tool,
      name: sandboxAdapter(tool)?.name ?? tool,
      signed_in: status.configured,
      ...(await this.deps.withoutSandbox?.(tool) === true ? { without_sandbox: true as const } : {}),
      ...(this.deps.answersInChat?.(tool) === true ? { in_chat: true as const } : {}),
      ...(here === undefined ? {} : { installed: here.path !== undefined, signed_in_here: here.signedIn, ...(tool === 'claude-code' && here.path !== undefined ? { fence: await this.#fence() } : {}) }),
      sign_in: keyed === undefined ? this.deps.signIns.get(tool)?.kind ?? 'terminal' : 'key',
      ...(keys === undefined ? {} : { keys }),
      ...(keyed === undefined ? {} : { needs_model: keyed.acp.needsModel === true }),
      ...(hasKey ? { has_key: true as const } : {}),
      ...(tool !== SERVER_PROGRAM || this.deps.programs === undefined ? {} : { server_program: { ...await this.deps.programs.state(tool), can_install: this.deps.programs.mayChange(owner) } }),
      updated_at: status.updated_at,
      model: prefs.models[tool] ?? null,
      ...(hasKey ? { plan: [], plan_seen_at: null } : planOf(prefs, tool)),
    }
  }

  /** The owner's own ACP agents as tools: `installed` is a PATH check (or the file, for an absolute path). */
  async #customTools(owner: OwnerId, prefs: CodingPrefs): Promise<CodingTool[]> {
    const agents: AcpAgent[] = await this.deps.customAgents?.acpAgents(owner) ?? []
    if (agents.length === 0) return []
    const found = await detectHostTools(systemDetectDeps(), [], agents).catch(() => [])
    return agents.map((agent): CodingTool => {
      const installed = found.find(tool => tool.tool === agent.id)?.path !== undefined
      return { id: agent.id as CodingToolId, name: agent.name, signed_in: installed, sign_in: 'terminal', updated_at: null, model: prefs.models[agent.id as CodingToolId] ?? null, plan: [], plan_seen_at: null, protocol: 'acp', installed, command: agent.command, source: 'custom' }
    })
  }

  async #listBody(owner: OwnerId) {
    const prefs = await this.deps.settings.read(owner)
    const data = [...await Promise.all(this.deps.tools.map(tool => this.#tool(tool, owner, prefs))), ...await this.#customTools(owner, prefs)]
    return { object: 'list' as const, data, preferred: effectivePreferred(prefs.preferred, data.filter(tool => tool.signed_in && tool.protocol === undefined).map(tool => tool.id)) ?? null, secrets_enabled: this.deps.secrets.enabled, git: prefs.git, default_brain: prefs.default_brain, with_secrets: prefs.with_secrets }
  }

  /** The tool named in the path, or an answered 404. */
  #pathTool(res: ServerResponse, params: Record<string, string>): CodingToolId | undefined {
    const id = routeParam(params, 'tool')
    const tool = (CODING_TOOL_IDS as readonly string[]).includes(id) ? id as CodingToolId : undefined
    if (tool === undefined || !this.deps.tools.includes(tool)) {
      fail(res, 404, 'coding_tool_unavailable', `"${id}" is not a coding tool this server offers.`)
      return undefined
    }
    return tool
  }

  /** Whether secrets are off; answers 501 if so. */
  #secretsOff(res: ServerResponse): boolean {
    if (this.deps.secrets.enabled) return false
    fail(res, 501, 'secrets_disabled', 'This server cannot store sign-in tokens. Ask the administrator to set AGENTRY_SECRETS_KEY.')
    return true
  }

  async list(res: ServerResponse, owner: OwnerId): Promise<void> {
    json(res, 200, await this.#listBody(owner))
  }

  async setPreferred(req: IncomingMessage, res: ServerResponse, owner: OwnerId): Promise<void> {
    const body = await readBody(req)
    const wanted = body['preferred']
    const hasPreferred = wanted !== undefined
    const hasGit = body['git'] !== undefined
    const hasBrain = body['default_brain'] !== undefined
    const withSecrets = body['with_secrets']
    if (!hasPreferred && !hasGit && !hasBrain && withSecrets === undefined) {
      badRequest(res, 'Send preferred, git, default_brain, with_secrets, or more than one')
      return
    }
    if (withSecrets !== undefined && typeof withSecrets !== 'boolean') {
      badRequest(res, 'with_secrets must be true or false')
      return
    }
    let brain: DefaultBrain | null | undefined
    if (hasBrain) {
      brain = body['default_brain'] === null ? null : readDefaultBrain(body['default_brain'])
      if (brain === null && body['default_brain'] !== null) {
        badRequest(res, 'default_brain must be null, { "tool": "<agent id>", "model": "<model id>" or null } or { "runs_on": "<outside agent id>", "model": "<model id>" or null }')
        return
      }
      const outside = outsideDefault(brain)
      if (outside !== undefined) {
        try {
          await (this.deps.outside ?? new SelfContained([], () => undefined)).check(outside)
        } catch (error: unknown) {
          if (!(error instanceof AgentsApiRequestError)) throw error
          writeRequestError(res, error)
          return
        }
      }
    }
    if (hasPreferred && wanted !== null && (typeof wanted !== 'string' || !(CODING_TOOL_IDS as readonly string[]).includes(wanted))) {
      badRequest(res, `preferred must be null or one of: ${this.deps.tools.join(', ')}`)
      return
    }
    let git: GitIdentity | null | undefined
    if (hasGit) {
      if (body['git'] === null) git = null
      else {
        const checked = checkGitIdentity(body['git'])
        if (!checked.ok) {
          fail(res, 400, 'bad_git_identity', checked.reason)
          return
        }
        git = checked.identity
      }
    }
    if (this.#secretsOff(res)) return
    if (hasPreferred && wanted !== null) {
      if (!this.deps.tools.includes(wanted as CodingToolId)) {
        fail(res, 404, 'coding_tool_unavailable', `"${wanted as string}" is not a coding tool this server offers.`)
        return
      }
      if (!(await this.signedIn(owner)).includes(wanted as CodingToolId)) {
        fail(res, 409, 'not_signed_in', `Sign in to ${sandboxAdapter(wanted as CodingToolId)?.name ?? wanted as string} first.`)
        return
      }
    }
    await this.deps.settings.write(owner, { ...(hasPreferred ? { preferred: wanted as CodingToolId | null } : {}), ...(git === undefined ? {} : { git }), ...(brain === undefined ? {} : { default_brain: brain }), ...(withSecrets === undefined ? {} : { with_secrets: withSecrets }) })
    json(res, 200, await this.#listBody(owner))
  }

  async setModel(req: IncomingMessage, res: ServerResponse, params: Record<string, string>, owner: OwnerId): Promise<void> {
    const tool = this.#pathTool(res, params)
    if (tool === undefined) return
    const body = await readBody(req)
    const model = body['model']
    if (model !== null && (typeof model !== 'string' || !MODEL_NAME.test(model.trim()))) {
      badRequest(res, 'model must be null or a model name (letters, digits, . _ : / @ - and no spaces)')
      return
    }
    if (model === null && this.deps.hostTools === undefined && SANDBOX_ACP.get(tool)?.acp.needsModel === true) {
      badRequest(res, `${sandboxAdapter(tool)?.name ?? tool} needs a model`)
      return
    }
    if (this.#secretsOff(res)) return
    const prefs = await this.deps.settings.write(owner, { model: { tool, model: model === null ? null : model.trim() } })
    json(res, 200, await this.#tool(tool, owner, prefs))
  }

  async setKey(req: IncomingMessage, res: ServerResponse, params: Record<string, string>, owner: OwnerId): Promise<void> {
    const tool = this.#pathTool(res, params)
    if (tool === undefined || this.#secretsOff(res)) return
    const acp = this.deps.hostTools === undefined ? SANDBOX_ACP.get(tool)?.acp : undefined
    const keys = acp?.keys ?? ADAPTERS.get(tool)?.keys
    if (keys === undefined) {
      fail(res, 409, 'no_key', `${sandboxAdapter(tool)?.name ?? tool} does not take a key here.`)
      return
    }
    const body = await readBody(req)
    const [name, key, model] = [body['name'], typeof body['key'] === 'string' ? body['key'].trim() : '', body['model']]
    if (!keys.some(one => one.env === name)) {
      badRequest(res, `name must be one of: ${keys.map(one => one.env).join(', ')}`)
      return
    }
    if (!/^[\x21-\x7e]{8,1000}$/u.test(key)) {
      badRequest(res, 'key must be an API key: 8 to 1000 characters without spaces')
      return
    }
    if (model !== undefined && model !== null && (typeof model !== 'string' || !MODEL_NAME.test(model.trim())) || acp?.needsModel === true && typeof model !== 'string') {
      badRequest(res, `model must be a model name (letters, digits, . _ : / @ - and no spaces)${acp?.needsModel === true ? `; ${sandboxAdapter(tool)?.name ?? tool} needs one` : ''}`)
      return
    }
    await this.deps.secrets.set(owner, codingSecret(tool), JSON.stringify({ env: name, value: key }))
    // Its plan windows, if any, were of the sign-in that the key replaces; the model chosen for that still counts.
    if (acp === undefined) await this.deps.settings.clearPlan(owner, tool)
    const prefs = acp === undefined && typeof model !== 'string' ? await this.deps.settings.read(owner) : await this.deps.settings.write(owner, { model: { tool, model: typeof model === 'string' ? model.trim() : null } })
    json(res, 200, await this.#tool(tool, owner, prefs))
  }

  async changeProgram(res: ServerResponse, params: Record<string, string>, owner: OwnerId, install: boolean): Promise<void> {
    const tool = this.#pathTool(res, params)
    if (tool === undefined) return
    const { programs } = this.deps
    if (tool !== SERVER_PROGRAM || programs === undefined) {
      fail(res, 409, 'not_installable', `${sandboxAdapter(tool)?.name ?? tool} cannot be installed on this server.`)
      return
    }
    if (!programs.mayChange(owner)) {
      fail(res, 403, 'admin_only', 'Only an admin can change what is installed on this server.')
      return
    }
    if (install) programs.install(tool)
    else await programs.remove(tool)
    json(res, install ? 202 : 200, await this.#tool(tool, owner, await this.deps.settings.read(owner)))
  }

  async start(res: ServerResponse, params: Record<string, string>, owner: OwnerId): Promise<void> {
    const tool = this.#pathTool(res, params)
    if (tool === undefined || this.#secretsOff(res)) return
    const flow = this.deps.signIns.get(tool)
    if (flow === undefined) {
      fail(res, 409, 'sign_in_in_terminal', `${sandboxAdapter(tool)?.name ?? tool} signs in inside the sandbox's terminal.`)
      return
    }
    try {
      json(res, 200, await flow.start(owner))
    } catch (error: unknown) {
      this.#signInFailure(res, error)
    }
  }

  async complete(req: IncomingMessage, res: ServerResponse, params: Record<string, string>, owner: OwnerId): Promise<void> {
    const tool = this.#pathTool(res, params)
    if (tool === undefined || this.#secretsOff(res)) return
    const flow = this.deps.signIns.get(tool)
    if (flow === undefined) {
      fail(res, 409, 'sign_in_in_terminal', `${sandboxAdapter(tool)?.name ?? tool} signs in inside the sandbox's terminal.`)
      return
    }
    const body = await readBody(req)
    if (typeof body['id'] !== 'string' || body['id'] === '') {
      badRequest(res, 'Field "id" is required')
      return
    }
    try {
      const done = await flow.complete(owner, body['id'], typeof body['code'] === 'string' ? body['code'] : undefined)
      if ('pending' in done) {
        json(res, 202, { pending: true })
        return
      }
      await this.deps.secrets.set(owner, codingSecret(tool), done.credential)
      json(res, 200, await this.#tool(tool, owner, await this.deps.settings.read(owner)))
    } catch (error: unknown) {
      this.#signInFailure(res, error)
    }
  }

  async cancel(res: ServerResponse, params: Record<string, string>, owner: OwnerId): Promise<void> {
    const tool = this.#pathTool(res, params)
    if (tool === undefined) return
    const id = routeParam(params, 'sign_in_id')
    await this.deps.signIns.get(tool)?.cancel(owner, id)
    json(res, 200, { id, cancelled: true })
  }

  async signOut(res: ServerResponse, params: Record<string, string>, owner: OwnerId): Promise<void> {
    const tool = this.#pathTool(res, params)
    if (tool === undefined || this.#secretsOff(res)) return
    await this.deps.secrets.remove(owner, codingSecret(tool))
    const prefs = await this.deps.settings.read(owner)
    // "Use for coding" does not stay on a tool that is signed out.
    if (prefs.preferred === tool) await this.deps.settings.write(owner, { preferred: null })
    // Its plan windows described the account that just left.
    await this.deps.settings.clearPlan(owner, tool)
    json(res, 200, await this.#tool(tool, owner, await this.deps.settings.read(owner)))
  }

  #signInFailure(res: ServerResponse, error: unknown): void {
    if (error instanceof SecretsDisabledError) {
      this.#secretsOff(res)
      return
    }
    if (!(error instanceof SignInError)) throw error
    const status = error.code === 'bad_code' || error.code === 'rejected' ? 400 : error.code === 'unknown_flow' ? 409 : 502
    fail(res, status, `sign_in_${error.code}`, error.message)
  }

  async delegate(req: IncomingMessage, res: ServerResponse, params: Record<string, string>, owner: OwnerId): Promise<void> {
    const sessionId = routeParam(params, 'session_id')
    const row = await this.deps.requireSession(res, owner, sessionId)
    if (row === undefined) return
    const body = await readBody(req)
    const to = body['to']
    if (typeof to !== 'string' || !((CODING_TOOL_IDS as readonly string[]).includes(to) || isCustomToolId(to))) {
      badRequest(res, `Field "to" must be a coding tool: ${CODING_TOOL_IDS.join(', ')}, or custom:<id> of your own agent`)
      return
    }
    const task = typeof body['task'] === 'string' ? body['task'].trim() : ''
    if (task === '' || task.length > 100_000) {
      badRequest(res, 'Field "task" must be 1 to 100000 characters')
      return
    }
    if (body['new_session'] !== undefined && typeof body['new_session'] !== 'boolean') {
      badRequest(res, 'Field "new_session" must be true or false')
      return
    }
    if (body['brain'] !== undefined && typeof body['brain'] !== 'boolean') {
      badRequest(res, 'Field "brain" must be true or false')
      return
    }
    const model = body['model']
    if (model !== undefined && model !== null && (typeof model !== 'string' || !MODEL_NAME.test(model))) {
      badRequest(res, 'Field "model" must be a model id or null')
      return
    }
    const continued = body['continue']
    if (continued !== undefined && (typeof continued !== 'string' || continued === '')) {
      badRequest(res, 'Field "continue" must be the id of a run')
      return
    }
    if (continued !== undefined && body['new_session'] === true) {
      badRequest(res, 'Fields "continue" and "new_session" cannot be used together')
      return
    }
    if (continued !== undefined) {
      // A run of this chat and of this tool; anything else is not a run to continue.
      const host = codingHost()
      const root = host?.rootSession(sessionId) ?? sessionId
      const known = (await this.deps.direct.store().externalRuns.list(owner, root)).find(run => run.id === continued && run.provider === to)
      if (known === undefined) {
        fail(res, 404, 'run_not_found', `No ${to} run with id "${continued}" in this chat.`)
        return
      }
    }
    // No model named: a run of the chat's own brain (its saved agent's), else of the owner's default, uses the model chosen there.
    const own = row.body === null || row.body === undefined ? undefined : configOf(row).agent.brain
    const brain = typeof model === 'string' ? undefined : own ?? toolBrain((await this.deps.settings.read(owner).catch(() => undefined))?.default_brain)
    const runModel = typeof model === 'string' ? model : brain?.tool === to && typeof brain.model === 'string' ? brain.model : undefined
    try {
      const run = await startDirect(this.deps.direct, { owner, sessionId, to: to as CodingToolId, task, newSession: body['new_session'] === true, ...(body['brain'] === true ? { brain: true } : {}), ...(runModel === undefined ? {} : { model: runModel }), ...(continued === undefined ? {} : { continueRunId: continued }) })
      json(res, 200, runResource(run))
    } catch (error: unknown) {
      if (error instanceof DirectError) fail(res, error.status, error.code, error.message)
      else if (error instanceof AgentsApiRequestError) writeRequestError(res, error)
      else {
        this.deps.direct.ctx.logger.warn(`agents-api: direct coding run failed in ${sessionId}: ${errorMessage(error)}`)
        fail(res, 500, 'coding_start_failed', 'The coding run could not start.')
      }
    }
  }

  async stop(res: ServerResponse, params: Record<string, string>, owner: OwnerId): Promise<void> {
    const row = await this.deps.requireSession(res, owner, routeParam(params, 'session_id'))
    if (row === undefined) return
    const id = routeParam(params, 'subagent_id')
    let child = await this.deps.subagentOf(row, id)
    if (child === undefined) {
      notFound(res, 'subagent not found')
      return
    }
    const agent = this.deps.direct.liveAgent(row.id)
    // A run on This computer is not a subagent of a live chat: it has its own stop.
    const onHost = child.resource.status !== 'closed' && stopHostRun(id)
    // A closed child, or a chat that is not live (nothing of ours can be running), has nothing to stop.
    if (onHost || (child.resource.status !== 'closed' && agent !== undefined)) {
      if (!onHost) {
        try {
          subagentsOf(this.deps.direct.ctx).interrupt(id as SessionId, { kind: 'ancestor', agent: agent as Agent })
        } catch (error: unknown) {
          fail(res, 409, 'cannot_stop', errorMessage(error))
          return
        }
      }
      const until = Date.now() + (this.deps.stopWaitMs ?? 3000)
      while (Date.now() < until) {
        await new Promise(resolve => setTimeout(resolve, 100))
        child = await this.deps.subagentOf(row, id) ?? child
        if (child.resource.status === 'closed') break
      }
    }
    json(res, 200, child.resource)
  }
}
