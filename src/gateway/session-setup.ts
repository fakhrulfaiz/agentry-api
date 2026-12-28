/**
 * Glue that mounts a session agent: skills, browser, presets, connectors, and the shared agent setup host.
 *
 * Moved out of `gateway.ts` unchanged; `host` is the gateway's closures (`GatewayHost`).
 */

import { installComputerUseGate } from '../screen/computer-use.ts'
import { Computers } from '../computers/computers.ts'
import { mountFolders } from '../computers/folders.ts'
import { mountProjectFile } from '../mount-project-file.ts'
import { workspaceOf } from '../mount-convert-file.ts'
import { mountComputersGate, mountComputersGuidance } from '../computers/gate.ts'
import { typedComputer } from '../computers/link.ts'
import { runsOnHost } from '../environment/local.ts'
import { browserProfileDir } from '../browser/host-browser.ts'
import { NoBrowserError } from '../browser/provider.ts'
import { HOST_PROVIDER, type HostChat, type HostComputerProvider } from '../local/computer.ts'
import { sheetDataOf } from '../files/sheet-data.ts'
import type { Context } from '@deepseek-ai/cordis'
import type { AgentSetup } from '@deepseek-ai/dsh-agent'
import type { SkillProvider, SkillProviderControl } from '@deepseek-ai/dsh-skill'
import type {} from '@deepseek-ai/dsh-agent-default-model'
import type {} from '@deepseek-ai/dsh-tools'
import type {} from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import { errorMessage } from '../http.ts'
import { AGENTRY_PRESET_ID } from '../preset.ts'
import type { SandboxToolCache } from '../sandbox-tool-cache.ts'
import { type AgentrySandboxProvider } from '../sandbox/agentry-sandbox-provider.ts'
import { sandboxCredentials } from '../sandbox/presets.ts'
import { createAgentrySkillProvider } from '../skills/provider.ts'
import { sweepStaged, type InstallDeps } from '../skills/install.ts'
import { recordingsDirOf } from '../sandbox/browser-live.ts'
import { mountBrowserRecordingTools } from '../mount-browser-recording.ts'
import { isWriteSlug } from '../composio-grants.ts'
import { resolveAgentSkills } from '../skills/resolve.ts'
import { createSandboxSkillSource, listSandboxSkills } from '../skills/sandbox-skills.ts'
import { mountMcpTools } from '../mount-mcp-tools.ts'
import { COMPOSIO_SECRET, DEFAULT_COMPOSIO_MCP_URL } from '../mount-owner-composio.ts'
import { builtinAgent, builtinAgents } from '../builtin-agents.ts'
import type { AppToolRecord } from '../app-tools.ts'
import { listInventory } from '../connectors/composio-status.ts'
import { isDesktopEnvironment } from '../environment/browser-image.ts'
import { desktopMcpTool, mountDesktopGuidance, mountScreenGuard, mountSignInRequest } from '../mount-desktop.ts'
import { BRIDGE_HOST_CWD, browserPorts, browserMcpTool, browserMode, mountBrowserGuidance, type BrowserSandbox } from '../mount-browser.ts'
import { resolveComputerNote } from '../bot-computer.ts'
import { PendingFunctionCalls } from '../pending-function-calls.ts'
import { buildAgentSetup, type AgentSetupHost } from '../agent-setup.ts'
import { resolveDelegateTargets } from '../delegate-catalog.ts'
import { allowedKinds } from '../delegation/compat.ts'
import { DelegationLedger } from '../delegation/ledger.ts'
import { agentTargets, forkTarget, helperTarget } from '../delegation/sources.ts'
import { DelegationRefusal, type TargetKind, type TargetSource } from '../delegation/targets.ts'
import { mountDelegation } from '../delegation/tool.ts'
import { codingHost } from '../coding/host.ts'
import { handOverText, withoutCoders } from '../coding/hand-over.ts'
import { codingNeedsSandbox, codingTargets } from '../coding/targets.ts'
import { detectHostTools, hostCodingTargets, hostCodingUnavailable, systemDetectDeps, type ChatBrowser, type HostTool } from '../coding/host-target.ts'
import { isBotAgent } from '../agent-kind.ts'
import { isCrownedBot, pausedBotName } from '../bot-records.ts'
import { createBotMounters } from '../bots-mounters.ts'
import { resolveBotContacts } from '../bot-contacts.ts'
import { botTargets } from '../mount-bot-relay.ts'
import { delegateActivation, type DelegateStart } from '../mount-delegate-tools.ts'
import type { OAIAgent, OAIEnvironmentConfig, OAIFunctionTool, SessionConfig } from '../types.ts'
import type { OwnerId } from '../auth/authenticator.ts'
import { mintEventId } from '../bridge.ts'
import { BOT_SETTINGS } from '../bot-settings-tools.ts'
import { KANBAN_BOARD } from '../kanban/tools.ts'
import { mountOnDemandTool } from '../on-demand-tools.ts'
import { WORKFLOW_BUILDER } from '../workflows/mcp.ts'
import { kanbanLock } from '../kanban/lock.ts'
import { mountKanbanTools } from '../mount-kanban-tools.ts'
import type { GatewayHost } from './host.ts'

/**
 * Mount the profile's default agent preset so the session sees its tools.
 * A profile without `agentPresets` keeps the global tool layer.
 * @param agentCtx - agent-scoped context from `agents.create` setup.
 */
async function mountDefaultPreset(agentCtx: Context, id: string = AGENTRY_PRESET_ID): Promise<void> {
  const get = (agentCtx as { get?: (name: string) => unknown }).get
  if (typeof get !== 'function') return
  let presets: { mount?: (ctx: Context, id?: string) => Promise<unknown> } | undefined
  try {
    presets = get.call(agentCtx, 'agentPresets') as typeof presets
  } catch {
    return
  }
  if (presets === undefined || typeof presets.mount !== 'function') return
  await presets.mount(agentCtx, id)
}

/** The sandbox a delegated child inherits. */
type InheritedSandboxLike = { owner: string; sandboxId: string; workspace: string; environmentId?: string }

/** Glue that mounts a session agent: skills, browser, presets, connectors, and the shared agent setup host. */
export class SessionSetup {
  constructor(private readonly host: Pick<GatewayHost, 'mayRunHere' | 'requireService' | 'agentOptionsFor' | 'outside' | 'withDefault' | 'brainForTask' | 'brainChildren' | 'outdated' | 'allowedDesktopBrowsers' | 'browserBridgePath' | 'browserDefault' | 'browserLive' | 'browserProbes' | 'browserRecorder' | 'history' | 'keptFiles' | 'builtinLibraryApi' | 'builtinSkills' | 'changeSettings' | 'composio' | 'composioRelay' | 'toolsConfig' | 'connectWatcher' | 'createRoomSchedule' | 'features' | 'ctx' | 'defaultModelName' | 'delegatePresets' | 'openDelegations' | 'destroyEnvironment' | 'ensureLive' | 'environmentJson' | 'hostToolCatalog' | 'hostToolSchemas' | 'callAs' | 'libraryApi' | 'ownerSecrets' | 'vault' | 'isWithoutSecrets' | 'publish' | 'provisionEnvironment' | 'sandboxHasBrowser' | 'approvals' | 'sandboxPresets' | 'sandboxServices' | 'directComputers' | 'sandboxTools' | 'sandboxes' | 'schedule' | 'skillInvalidations' | 'projectContext' | 'projectFiles' | 'skillsGithub' | 'skillsRoot' | 'sessionRegistry' | 'startBrowserRelay' | 'store' | 'triggerTurn'>) {}

  /** @returns what skill installs need; the store is read at call time (it opens after the gateway). */
  installDeps(): InstallDeps {
    const gateway = this
    return {
      get store() { return gateway.host.store },
      root: this.host.skillsRoot,
      reserved: () => new Set(this.host.builtinSkills().map(b => b.name)),
      invalidate: owner => { this.host.skillInvalidations.invalidate(owner) },
      builtins: () => this.host.builtinSkills(),
    }
  }

  /** Delete skills left in review for more than a day. */
  async sweepSkills(): Promise<void> {
    try {
      await sweepStaged(this.installDeps(), Math.floor(Date.now() / 1000))
    } catch (error: unknown) {
      this.host.ctx.logger.warn(`agents-api: skill sweep failed: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  /**
   * Register the agent-scoped `agentry` skill provider. It re-reads the saved
   * agent's selection on every catalog read, so edits apply to live sessions;
   * an agent that is not saved (the default chat) gets the default-chat set.
   * @param agentCtx - agent-scoped context.
   * @param agentId - session agent id.
   * @param owner - session owner.
   * @param chat.sessionId - the chat, whose project's skills are added (read on every catalog read, so a moved chat follows its project).
   * @param chat.environmentId - the sandbox the chat runs in: its `.agents/skills` are added, read when the catalog is first needed and again whenever the chat starts a turn.
   */
  mountAgentrySkills(agentCtx: Context, agentId: string, owner: OwnerId, chat: { sessionId?: string | undefined; environmentId?: string } = {}): void {
    const { sessionId, environmentId } = chat
    const registry = (agentCtx as { get?: (name: string) => unknown }).get?.call(agentCtx, 'skills') as
      { registerProvider?: (create: (control: SkillProviderControl) => SkillProvider) => () => void } | undefined
    if (typeof registry?.registerProvider !== 'function') return
    const sandbox = environmentId === undefined ? undefined : createSandboxSkillSource(
      async () => {
        const record = await this.host.store.environments.get(owner, environmentId)
        const provider = record === undefined || runsOnHost(record.provider) ? undefined : this.host.sandboxes.get(record.provider)
        return record === undefined || provider === undefined ? [] : listSandboxSkills(provider, record)
      },
      message => { this.host.ctx.logger.warn(message) },
    )
    const create = createAgentrySkillProvider({
      root: this.host.skillsRoot,
      resolve: async () => resolveAgentSkills({
        agent: await this.host.store.agents.get(owner, agentId),
        owner,
        store: this.host.store,
        builtins: this.host.builtinSkills(),
        sandboxSkills: await sandbox?.get() ?? [],
        projectId: sessionId === undefined ? null : (await this.host.store.sessions.get(sessionId, owner))?.projectId ?? this.host.sessionRegistry.get(sessionId)?.projector.base.projectId ?? null,
      }),
      onLoad: (row) => { void this.host.store.skills.countUse(row.id, owner).catch(() => undefined) },
    })
    const unregister = registry.registerProvider((control) => {
      const forget = this.host.skillInvalidations.add(owner, control.invalidate)
      control.signal.addEventListener('abort', forget, { once: true })
      if (sandbox !== undefined && sessionId !== undefined) {
        const forgetSession = this.host.skillInvalidations.addSession(sessionId, () => { sandbox.refresh(); control.invalidate() })
        control.signal.addEventListener('abort', forgetSession, { once: true })
      }
      return create(control)
    })
    ;(agentCtx as { effect?: (fn: () => () => void) => void }).effect?.(() => unregister)
  }

  /**
   * Mount the session's preset: `agentry`, or for a session on an Agentry
   * Sandbox environment that sandbox's preset (every tool runs inside it),
   * held for the agent's lifetime.
   * @returns the sandbox the session runs in, or `undefined` for a local chat.
   */
  async mountSessionPreset(agentCtx: Context, owner: OwnerId, environment: OAIEnvironmentConfig | undefined): Promise<Omit<BrowserSandbox, 'sessionId'> | undefined> {
    const environmentId = environment?.type === 'sandbox' ? environment.environment_id : undefined
    const record = environmentId === undefined ? undefined : await this.host.store.environments.get(owner, environmentId)
    if (environmentId !== undefined && record === undefined) throw new Error(`environment ${environmentId} no longer exists; this session cannot run`)
    if (record === undefined || runsOnHost(record.provider)) {
      await mountDefaultPreset(agentCtx)
      return undefined
    }
    // Never fall back to the host for a non-local environment: an unroutable session fails.
    const sandboxId = record.provider_metadata['sandbox_id']
    if (sandboxId === undefined) throw new Error(`environment ${record.id} has no sandbox (${record.status}${record.error ? `: ${record.error}` : ''}); this session cannot run`)
    this.host.requireService(record)
    if (this.host.sandboxPresets === undefined) throw new Error('Agentry Sandbox sessions need an agent preset registry')
    const workspace = record.provider_metadata['workspace_directory']
    if (workspace === undefined) throw new Error(`environment ${record.id} has no workspace path`)
    const lease = await this.host.sandboxPresets.acquire(owner, sandboxId, workspace)
    ;(agentCtx as { effect?: (fn: () => () => void) => void }).effect?.(() => () => { void lease[Symbol.asyncDispose]() })
    await mountDefaultPreset(agentCtx, lease.presetId)
    return { owner, sandboxId, workspace, provider: record.provider, environmentId: record.id, ...(isDesktopEnvironment(record) ? { desktop: true } : {}) }
  }

  /** Whether the sandbox has the browser, checked once and cached; a failed check counts as no and is not cached. */
  probeBrowser(sandbox: BrowserSandbox): Promise<boolean> {
    const cached = this.host.browserProbes.get(sandbox.sandboxId)
    if (cached !== undefined) return cached
    const probe = (async () => {
      const provider = this.host.sandboxes.get(sandbox.provider ?? '') as Partial<AgentrySandboxProvider> | undefined
      if (typeof provider?.api !== 'function') throw new Error('no sandbox provider')
      return await this.host.sandboxHasBrowser(provider.api(sandbox.owner).envd(sandbox.sandboxId))
    })()
    this.host.browserProbes.set(sandbox.sandboxId, probe)
    return probe.catch((error: unknown) => {
      this.host.browserProbes.delete(sandbox.sandboxId)
      this.host.ctx.logger.warn(`agents-api: could not check the browser in sandbox ${sandbox.sandboxId}: ${errorMessage(error)}`)
      return false
    })
  }

  /**
   * The web browser for an agent that has it on (or on auto with a sandbox that has it): in a sandbox chat, Playwright
   * MCP inside the sandbox through the stdio bridge (in memory, never in the
   * saved config); in a local chat, no tools and a prompt line saying why.
   */
  async mountBrowser(agentCtx: Context, resolved: OAIAgent, sandbox: BrowserSandbox | undefined, hostChat?: HostChat): Promise<void> {
    if (hostChat !== undefined) {
      this.mountHostScreen(agentCtx, resolved, hostChat)
      return this.mountHostBrowser(agentCtx, resolved, hostChat)
    }
    const mode = browserMode(resolved, this.host.browserDefault)
    const credentials = sandbox === undefined ? undefined : sandboxCredentials(sandbox.sandboxId)
    // A desktop session always gets the desktop tools (the screen is the point of a desktop), even with the browser off.
    if (sandbox?.desktop === true && credentials !== undefined) await this.mountDesktop(agentCtx, sandbox, credentials, resolved.name ?? 'The agent', resolved.id)
    if (mode === 'off') return
    if (sandbox === undefined || credentials === undefined) {
      if (mode === 'on') mountBrowserGuidance(agentCtx, 'local')
      return
    }
    if (mode === 'auto' && !await this.probeBrowser(sandbox)) {
      mountBrowserGuidance(agentCtx, 'absent')
      return
    }
    mountBrowserGuidance(agentCtx, 'sandbox', sandbox.desktop === true)
    try {
      await mountMcpTools(agentCtx, [browserMcpTool(sandbox, credentials, this.host.browserBridgePath)], BRIDGE_HOST_CWD)
      this.cacheSandboxTools(agentCtx)
      this.mountBrowserRecording(agentCtx, sandbox)
    } catch (error: unknown) {
      // `required: false` already tolerates a server that fails to start; this covers the client itself.
      this.host.ctx.logger.warn(`agents-api: the web browser did not start for sandbox ${sandbox.sandboxId}: ${errorMessage(error)}`)
    }
  }

  /**
   * The chat's "This computer" environment, when it runs on one: the folder it works in and the key its browser
   * profile is kept under (the bot, else the chat).
   */
  async hostChat(owner: OwnerId, environment: OAIEnvironmentConfig | undefined, key: string | undefined, cwd: string | undefined, chatId?: string): Promise<HostChat | undefined> {
    if (environment?.type !== 'sandbox' || environment.environment_id === undefined || key === undefined) return undefined
    const record = await this.host.store.environments.get(owner, environment.environment_id)
    if (record?.provider !== HOST_PROVIDER) return undefined
    const workspace = cwd ?? record.provider_metadata['workspace_directory']
    return workspace === undefined ? undefined : { owner, environmentId: record.id, workspace, key, ...(chatId === undefined ? {} : { chatId }) }
  }

  /**
   * The browser of a chat on "This computer": the desktop app's own, else the person's installed Edge or Chrome through Playwright MCP, headless,
   * with the bot's or chat's own profile. With none installed the chat gets a notice that there is no browser and goes on.
   */
  async mountHostBrowser(agentCtx: Context, resolved: OAIAgent, chat: HostChat): Promise<void> {
    if (browserMode(resolved, this.host.browserDefault) === 'off') return
    const provider = (this.host.sandboxes.get(HOST_PROVIDER) as HostComputerProvider | undefined)
    if (provider?.browser === undefined || provider.profilesDir === undefined) return
    try {
      const started = await provider.browser.start({ owner: chat.owner, botOrChatId: chat.key, ...(chat.chatId === undefined ? {} : { chatId: chat.chatId }), folder: chat.workspace, profileDir: browserProfileDir(provider.profilesDir, chat.key) })
      mountBrowserGuidance(agentCtx, 'host', false, undefined, started.mcp.transport.type === 'http')
      await mountMcpTools(agentCtx, [started.mcp], chat.workspace)
    } catch (error: unknown) {
      mountBrowserGuidance(agentCtx, 'none', false, error instanceof NoBrowserError ? error.message : 'a browser that could not start,')
      if (!(error instanceof NoBrowserError)) this.host.ctx.logger.warn(`agents-api: the web browser did not start on this computer: ${errorMessage(error)}`)
    }
  }

  /**
   * This computer's screen in a chat on This computer of the desktop app: DSH's computer use is already mounted in the
   * host, so only Agentry's rules go on top of it (`src/screen/computer-use.ts`).
   */
  mountHostScreen(agentCtx: Context, resolved: OAIAgent, chat: HostChat): void {
    if (chat.chatId === undefined) return
    installComputerUseGate(agentCtx, { screen: resolved.screen === true, sessionId: chat.chatId, approve: codingHost()?.approve })
  }

  /** The person's own computers (Agentry Link), for an agent or bot that may look at or use them. Never fails a chat. */
  async mountComputers(agentCtx: Context, resolved: OAIAgent, owner: OwnerId, sessionId: string, unattended: boolean): Promise<void> {
    this.host.outdated.delete(sessionId)
    const mode = resolved.computers ?? 'off'
    if (mode === 'off') return
    try {
      const computers = new Computers(this.host.sandboxServices)
      const tools = await computers.tools(owner, mode)
      if (tools.length === 0) {
        // One that is connected later comes with the next message.
        this.host.outdated.set(sessionId, async () => (await computers.tools(owner, mode).catch(() => [])).length > 0)
        return
      }
      mountComputersGate(agentCtx, { sessionId, unattended, approve: (id, request) => this.host.approvals.ask(id, request), computers: async () => (await computers.list(owner)).data, apps: id => computers.apps(owner, id) })
      mountComputersGuidance(agentCtx, () => typedComputer(sessionId))
      await mountMcpTools(agentCtx, tools, BRIDGE_HOST_CWD)
    } catch (error: unknown) {
      this.host.ctx.logger.warn(`agents-api: the tools for the person's own computers did not start: ${errorMessage(error)}`)
    }
  }

  /** The desktop app's browser for a tool that works in this chat: the same page and profile the chat itself uses. */
  async chatBrowser(agent: OAIAgent, chat: HostChat): Promise<ChatBrowser | undefined> {
    if (browserMode(agent, this.host.browserDefault) === 'off') return undefined
    const provider = (this.host.sandboxes.get(HOST_PROVIDER) as HostComputerProvider | undefined)
    if (provider?.browser === undefined || provider.profilesDir === undefined) return undefined
    const { mcp } = await provider.browser.start({ owner: chat.owner, botOrChatId: chat.key, ...(chat.chatId === undefined ? {} : { chatId: chat.chatId }), folder: chat.workspace, profileDir: browserProfileDir(provider.profilesDir, chat.key) })
    // Playwright MCP (no app browser) is a program of its own and not reachable this way.
    return mcp.transport.type === 'http' ? { url: mcp.transport.server_url, headers: mcp.transport.headers ?? {} } : undefined
  }

  /** Record the browser and desktop tools this chat now has, for `GET /agents/tool_groups` (never fails a chat). */
  cacheSandboxTools(agentCtx: Context): void {
    try {
      this.host.sandboxTools.fill(this.host.ctx.tools.getAll(agentCtx as Parameters<Context['tools']['getAll']>[0]) as unknown as Parameters<SandboxToolCache['fill']>[0])
    } catch (error: unknown) {
      this.host.ctx.logger.warn(`agents-api: could not record the sandbox tools: ${errorMessage(error)}`)
    }
  }

  /** `desktop-mcp` and its guidance for a chat on a Desktop sandbox. */
  async mountDesktop(agentCtx: Context, sandbox: BrowserSandbox, credentials: { url: string; key: string }, agentName: string, agentId?: string): Promise<void> {
    mountDesktopGuidance(agentCtx)
    const provider = this.host.sandboxes.get('sandbox') as Partial<AgentrySandboxProvider> | undefined
    mountScreenGuard(agentCtx, sandbox.sandboxId, async () => {
      const answer = await provider?.proxyPort?.(sandbox.owner, sandbox.sandboxId, 6081, 'control', { method: 'GET', headers: {}, signal: AbortSignal.timeout(3_000) }).catch(() => undefined)
      return answer?.ok === true && (await answer.json().catch(() => ({})) as { holder?: unknown }).holder === 'person'
    })
    mountSignInRequest(agentCtx, agentName, this.host.vault === undefined || agentId === undefined ? undefined : { vault: this.host.vault, owner: sandbox.owner as OwnerId, agentId, sessionId: sandbox.sessionId })
    try {
      await mountMcpTools(agentCtx, [desktopMcpTool(sandbox, credentials, this.host.browserBridgePath)], BRIDGE_HOST_CWD)
      this.cacheSandboxTools(agentCtx)
    } catch (error: unknown) {
      this.host.ctx.logger.warn(`agents-api: the desktop tools did not start for sandbox ${sandbox.sandboxId}: ${errorMessage(error)}`)
    }
  }

  /** The recording tools for a sandbox chat that just got its browser tools. */
  mountBrowserRecording(agentCtx: Context, sandbox: BrowserSandbox): void {
    const provider = this.host.sandboxes.get(sandbox.provider ?? '') as Partial<AgentrySandboxProvider> | undefined
    if (typeof provider?.api !== 'function' || sandbox.environmentId === undefined) return
    const api = provider.api.bind(provider)
    const { owner, sandboxId, sessionId, workspace } = sandbox
    mountBrowserRecordingTools(agentCtx, this.host.browserRecorder, {
      owner,
      sessionId,
      environmentId: sandbox.environmentId,
      workspace,
      start: () => this.host.startBrowserRelay(api(owner as OwnerId).envd(sandboxId), browserPorts.portOf(sandboxId, sessionId), this.host.browserLive.intervalMs, recordingsDirOf(workspace)),
    })
  }

  /** What a bot's chat is told, for an agent that answers as the bot; `undefined` for every other chat. */
  async botBrief(owner: OwnerId, { agent, environment, metadata }: Pick<SessionConfig, 'agent' | 'environment' | 'metadata'>): Promise<{ about: string[]; said: string | undefined } | undefined> {
    const { room_id: roomId, bot_id: botId } = metadata
    return isBotAgent(agent) ? this.setupHost(agent, owner).bots?.brief({
      owner, agent, environmentId: environment.type === 'sandbox' ? environment.environment_id : undefined,
      ...(roomId !== undefined && botId !== undefined ? { roomContext: { roomId, botId } } : {}),
    }) : undefined
  }

  /**
   * Agent composition shared by create and resume.
   * @param sessionId - the session being set up.
   * @param resolved - session agent.
   * @param pending - the session's parked function calls.
   * @param cwd - session working directory.
   * @returns the `agents.create` / `agents.resume` setup callback.
   */
  buildAgentSetup(sessionId: string, resolved: OAIAgent, pending: PendingFunctionCalls, cwd: string, owner: OwnerId, environment?: OAIEnvironmentConfig, metadata?: Record<string, string>): AgentSetup {
    const roomId = metadata?.room_id
    const botId = metadata?.bot_id
    return buildAgentSetup(this.setupHost(resolved, owner), {
      sessionId,
      agent: resolved,
      owner,
      cwd,
      environment,
      pending,
      ...(roomId !== undefined && botId !== undefined ? { roomContext: { roomId, botId } } : {}),
      functionTools: resolved.tools.filter((tool): tool is OAIFunctionTool => tool.type === 'function'),
      extraTools: async (scopeCtx, sandbox, agentCtx, info) => {
        // A chat the kanban dispatcher started for a card can finish, block or comment on that card.
        const cardId = metadata?.kanban_card
        if (cardId !== undefined) mountKanbanTools(scopeCtx, { owner, store: this.host.store, cardId, sessionId, lock: kanbanLock, coding: metadata?.kanban_coding === 'true' })
        // Workflows, the board and bots' settings, one small tool each. A workflow's own step or a card's chat never gets
        // them: it could start itself again.
        if (cardId === undefined && metadata?.source !== 'workflow') {
          for (const spec of [WORKFLOW_BUILDER, KANBAN_BOARD, ...(this.host.features.enabled('bots') ? [BOT_SETTINGS] : [])]) mountOnDemandTool(scopeCtx, spec, this.host.callAs(owner))
        }
        const sandboxOf = sandbox === undefined ? undefined : {
          owner: sandbox.owner,
          sandboxId: sandbox.sandboxId,
          workspace: sandbox.workspace,
          ...(sandbox.environmentId === undefined ? {} : { environmentId: sandbox.environmentId }),
        }
        const hostChat = sandbox === undefined ? await this.hostChat(owner, environment, isBotAgent(resolved) ? resolved.id : sessionId, cwd, sessionId) : undefined
        const row = await this.host.store.sessions.get(sessionId, owner)
        const projectId = row === undefined ? this.host.sessionRegistry.get(sessionId)?.projector.base.projectId : row.projectId
        await this.host.projectContext.mount(agentCtx, { owner, sessionId, projectId, sandboxId: sandbox?.sandboxId })
        const project = projectId == null ? undefined : await this.host.store.projects.get(owner, projectId)
        const files = workspaceOf(this.host.sandboxes.get('sandbox') as AgentrySandboxProvider | undefined, owner, sandboxOf, cwd)
        if (project !== undefined && files !== undefined) {
          mountProjectFile(scopeCtx, {
            workspace: files, project: project.name,
            save: async (name, bytes, replace) => {
              if (await this.host.store.projects.get(owner, project.id) === undefined) throw new Error('The project is gone.')
              return this.host.projectFiles.put(owner, project.id, name, bytes, replace)
            },
          })
        }
        await this.mountComputers(agentCtx, resolved, owner, sessionId, cardId !== undefined || metadata?.source === 'schedule' || metadata?.source === 'workflow')
        const folders = resolved.computers ?? 'off'
        if (folders !== 'off') {
          mountFolders(agentCtx, {
            owner, sessionId, mayWrite: folders === 'use', computers: this.host.directComputers, approve: (id, request) => this.host.approvals.ask(id, request),
            unattended: cardId !== undefined || metadata?.source === 'schedule' || metadata?.source === 'workflow',
            workspace: workspaceOf(this.host.sandboxes.get('sandbox') as AgentrySandboxProvider | undefined, owner, sandboxOf, cwd),
          })
        }
        await this.mountDelegation(scopeCtx, agentCtx, resolved, owner, sessionId, sandboxOf, info.hiddenGroups, metadata, hostChat, environment)
      },
    })
  }

  /** The coding tools installed on this computer and whether each is signed in, looked up at most every 30 seconds; with an owner, their own ACP agents too. */
  async hostCodingTools(owner?: OwnerId, refresh = false): Promise<readonly HostTool[]> {
    const now = Date.now()
    if (refresh || this.hostToolsCache === undefined || now - this.hostToolsCache.at > 30_000) {
      const tools = codingHost()?.tools
      this.hostToolsCache = { at: now, tools: detectHostTools(systemDetectDeps(), tools) }
    }
    const fixed = await this.hostToolsCache.tools
    // The owner's own agents are looked up each time (a stat of the program): they change as the person edits them.
    const custom = owner === undefined ? [] : await codingHost()?.customAgents?.(owner).catch(() => []) ?? []
    return custom.length === 0 ? fixed : [...fixed, ...await detectHostTools(systemDetectDeps(), [], custom)]
  }

  private hostToolsCache: { at: number; tools: Promise<readonly HostTool[]> } | undefined

  /**
   * Register `delegate` and `delegations`: the helpers, the saved agents the chat may delegate to and, for a bot, the bots
   * it can reach, narrowed by what the agent's old tool list and its tool groups allowed.
   */
  private async mountDelegation(scopeCtx: Context, agentCtx: Context, resolved: OAIAgent, owner: OwnerId, sessionId: string, sandboxOf: InheritedSandboxLike | undefined, hiddenGroups: ReadonlySet<string>, metadata?: Record<string, string>, hostChat?: HostChat, environment?: OAIEnvironmentConfig): Promise<void> {
    const roomId = metadata?.room_id
    const ledger = new DelegationLedger({ opened: id => { this.host.openDelegations.opened(sessionId, id) }, closed: id => { this.host.openDelegations.closed(sessionId, id) } })
    const sources: TargetSource[] = [async () => [helperTarget(agentCtx, ledger, model => this.host.outside.providerOf(model) === undefined ? undefined : `"${model}" is an agent, not a model a helper can use. Delegate to a saved agent that runs on it.`), forkTarget(agentCtx, ledger)]]
    const presets = this.host.delegatePresets
    /** Hold a preset lease for as long as the child runs. */
    const withLease = async (agentId: string, run: (presetId: string) => Promise<DelegateStart>): Promise<DelegateStart> => {
      const lease = await presets!.acquire(owner, agentId, sandboxOf)
      try {
        const started = await run(lease.presetId)
        // A coding run this agent makes uses its skills (`CodingHost.skills`) until the agent's run ends.
        const callers = codingHost()?.callerAgents
        callers?.set(started.childId, agentId)
        if (started.result !== undefined) {
          void started.result.catch(() => undefined).finally(() => { callers?.delete(started.childId); void lease[Symbol.asyncDispose]() })
        } else {
          callers?.delete(started.childId)
          await lease[Symbol.asyncDispose]()
        }
        return started
      } catch (error) {
        await lease[Symbol.asyncDispose]()
        throw error
      }
    }
    // One that answers with a brain of its own is no chat of the store; the brain asks for it by the child's id.
    const withBrain = (agentId: string, brain: unknown, started: DelegateStart): DelegateStart => {
      if (brain !== undefined) this.host.brainChildren.add(started.childId, { owner, parent: sessionId, agentId })
      return started
    }
    ;(agentCtx as { effect?: (fn: () => () => void) => void }).effect?.(() => () => { this.host.brainChildren.forget(sessionId) })
    if (presets !== undefined) {
      sources.push(async () => agentTargets(agentCtx, ledger, await resolveDelegateTargets({
        owner,
        selfId: resolved.id,
        store: this.host.store,
        defaultModel: this.host.defaultModelName(),
        delegation: resolved.delegation,
        multiAgentEnabled: resolved.multi_agent?.enabled,
      }), (target, task, exec) => withLease(target.id, async (presetId) => {
        const brain = await this.host.brainForTask(owner, target.id, environment)
        return withBrain(target.id, brain, await delegateActivation(agentCtx, target, task, exec, presetId, { route: brain ?? this.host.outside.route(target) }))
      })))
      // Every bot can ask the other bots it can reach, whatever its own delegation setting says.
      if (isBotAgent(resolved) && this.host.features.enabled('bots')) {
        sources.push(async () => botTargets({
          contacts: await resolveBotContacts(this.host.store, owner, resolved.id, this.host.defaultModelName()),
          ledger,
          pausedName: id => pausedBotName(this.host.store, owner, id),
          // A bot's own chat goes on while the other bot works; schedules and kanban cards wait inside the call, as before.
          background: roomId !== undefined && metadata?.schedule !== 'true' && metadata?.kanban_card === undefined,
          start: (target, task, exec, delivery) => withLease(target.id, async (presetId) => {
            const agent = await this.host.store.agents.get(owner, target.id)
            const brain = await this.host.brainForTask(owner, target.id, environment)
            const route = brain ?? (agent === undefined ? undefined : this.host.outside.route(await this.host.withDefault(owner, agent)))
            return withBrain(target.id, brain, await delegateActivation(agentCtx, { id: target.id, name: target.name, label: target.name, description: target.description, model: target.model, builtIn: false }, task, exec, presetId, { delivery, route }))
          }),
        }))
      }
    }
    const kinds = allowedKinds(resolved.host_tools, { builtIn: resolved.built_in === true && !isCrownedBot(resolved.id), withoutHelpers: isCrownedBot(resolved.id) && metadata?.bot_place === 'app', hiddenGroups })
    // Coding tools: only in a sandbox chat, signed-in tools the agent may use. Helpers under this chat read the same setting.
    const coding = codingHost()
    if (coding !== undefined) {
      // What this agent knows about the owner's coding tools; a change is picked up at the next message with no turn and no open work.
      coding.mounted.set(sessionId, { owner, revision: await coding.revision(owner) })
      ;(agentCtx as { effect?: (fn: () => () => void) => void }).effect?.(() => () => { coding.mounted.delete(sessionId) })
    }
    if (coding !== undefined && sandboxOf !== undefined) {
      const delegation = kinds.has('coding') && resolved.multi_agent?.enabled !== false ? resolved.delegation : { mode: 'off' as const, agent_ids: [] }
      sources.push(async () => codingTargets({ owner, sandboxId: sandboxOf.sandboxId, delegation, signedIn: await coding.signedIn(owner), wait: false, agentCtx, ledger }))
      coding.chats.set(sessionId, { owner, delegation })
      ;(agentCtx as { effect?: (fn: () => () => void) => void }).effect?.(() => () => { coding.chats.delete(sessionId) })
    }
    // On "This computer": the person's own installed tools, signed in as they are, in the chat's folder.
    let hostTools: readonly HostTool[] = []
    if (coding !== undefined && sandboxOf === undefined && hostChat !== undefined) {
      hostTools = await this.hostCodingTools(owner)
      const delegation = kinds.has('coding') && resolved.multi_agent?.enabled !== false ? resolved.delegation : { mode: 'off' as const, agent_ids: [] }
      sources.push(async () => hostCodingTargets({ owner, workspace: hostChat.workspace, delegation, tools: await this.hostCodingTools(owner), wait: false, agentCtx, ledger, browser: () => this.chatBrowser(resolved, hostChat), screen: resolved.screen === true }))
      coding.chats.set(sessionId, { owner, delegation })
      ;(agentCtx as { effect?: (fn: () => () => void) => void }).effect?.(() => () => { coding.chats.delete(sessionId) })
    }
    const handOver = resolved.hand_over_coding === true
    const all = (await Promise.all(sources.map(source => source()))).flat().filter(target => kinds.has(target.kind))
    // "Hand over all coding": no plain helper or fork to write the code in the coding tool's place.
    const targets = handOver ? withoutCoders(all) : all
    const dshKinds = new Set<TargetKind>(['helper', 'fork', 'agent'])
    // The tool the owner wants coding work to go to (their choice while signed in, else the first signed in).
    const preferredCoding = coding === undefined || sandboxOf === undefined ? undefined : await coding.preferred(owner)
    if (handOver) {
      const codingLabels = targets.filter(target => target.kind === 'coding').map(target => target.label)
      const section = (agentCtx as { get?: (name: string) => unknown }).get?.('systemPrompt') as { section(spec: { name: string; order: number; text: string }): void } | undefined
      section?.section({ name: 'agents-api:hand-over-coding', order: 12, text: handOverText({ sandbox: sandboxOf !== undefined, tools: codingLabels, preferred: preferredCoding }) })
    }
    const unavailable = coding !== undefined && sandboxOf === undefined && kinds.has('coding') && resolved.multi_agent?.enabled !== false
      ? (hostChat === undefined ? codingNeedsSandbox(resolved.delegation, await coding.signedIn(owner)) : hostCodingUnavailable(resolved.delegation, hostTools))
      : []
    /** Why a child's last turn failed (a model without balance, a limit), as its own log says. */
    const reasonOf = (id: string): string | undefined => {
      const error = this.host.sessionRegistry.listSubagents(sessionId).find(child => child.id === id)?.turns.at(-1)?.error
      return error?.message
    }
    mountDelegation(scopeCtx, {
      targets,
      unavailable,
      ...(preferredCoding === undefined ? {} : { preferredCoding }),
      list: async () => {
        const live = new Set(this.host.sessionRegistry.listSubagents(sessionId).filter(child => child.status === 'active').map(child => child.id))
        return ledger.rows().map(row => ({ id: row.id, label: row.label, state: dshKinds.has(row.kind) && live.has(row.id) ? 'running' as const : row.state === 'running' && dshKinds.has(row.kind) ? 'done' as const : row.state, ...(reasonOf(row.id) === undefined ? {} : { reason: reasonOf(row.id)! }) }))
      },
      continueRun: async (id, request) => {
        const entry = ledger.get(id)
        if (entry === undefined) {
          // A coding run the user started directly, or one from before an API restart: the chat's stored runs know it.
          const run = coding === undefined ? undefined : await coding.findRun(owner, sessionId, id)
          const target = run === undefined ? undefined : targets.find(candidate => candidate.kind === 'coding' && candidate.id === run.provider)
          return target === undefined ? undefined : await target.start({ ...request, continueId: id })
        }
        if (entry.continueWith === undefined) throw new DelegationRefusal(`${entry.label} cannot be continued; start a new delegation.`)
        try {
          return await entry.continueWith(request)
        } catch (error: unknown) {
          const reason = reasonOf(id)
          if (reason === undefined || error instanceof DelegationRefusal) throw error
          throw new DelegationRefusal(`${entry.label} failed and cannot be continued: ${reason}. Tell the user this reason.`)
        }
      },
      stop: async (id) => {
        const entry = ledger.get(id)
        if (entry?.stop === undefined || entry.state !== 'running') return false
        await entry.stop()
        return true
      },
    })
  }

  /**
   * Mount a saved agent's composition into a delegated child. Called by the
   * `@agentry/api/delegate-runtime` plugin row when DSH binds the child preset.
   * @param agentCtx - child agent's scoped context.
   * @param config - target id, owner and inherited sandbox.
   */
  async applyDelegateSetup(agentCtx: Context, config: { owner: string; agentId: string; sandbox?: { owner: string; sandboxId: string; workspace: string; environmentId?: string | undefined } }): Promise<void> {
    const owner = config.owner as OwnerId
    const saved = builtinAgent(config.agentId, this.host.defaultModelName(), this.host.features) ?? await this.host.store.agents.get(owner, config.agentId)
    if (saved === undefined) throw new Error(`saved agent ${config.agentId} no longer exists; this delegation cannot start`)
    const agent = await this.host.withDefault(owner, saved)
    const setup = buildAgentSetup(this.setupHost(agent, owner), {
      agent,
      owner,
      cwd: config.sandbox?.workspace ?? process.cwd(),
      pending: new PendingFunctionCalls(),
      ...(config.sandbox === undefined ? {} : { inheritedSandbox: config.sandbox }),
    })
    await setup(agentCtx)
  }

  /**
   * The host services the shared agent composition needs.
   * @returns closures over this gateway, safe to hand to a preset plugin.
   */
  setupHost(agent: OAIAgent, owner: OwnerId): AgentSetupHost {
    return {
      ctx: this.host.ctx,
      store: this.host.store,
      vault: this.host.vault,
      isWithoutSecrets: (person, chat) => this.host.isWithoutSecrets(person, chat),
      mayRunHere: person => this.host.mayRunHere(person),
      browserBridgePath: this.host.browserBridgePath,
      sandboxes: this.host.sandboxes,
      ...(this.host.composioRelay === undefined ? {} : { composioRelay: this.host.composioRelay }),
      composio: this.host.composio,
      tools: this.host.toolsConfig,
      ...(this.host.skillsGithub === undefined ? {} : { skillsGithub: this.host.skillsGithub }),
      schedule: this.host.schedule,
      ...(this.host.features.enabled('bots') ? { bots: createBotMounters({
        ctx: this.host.ctx,
        store: this.host.store,
        createRoomSchedule: (owner, input) => this.host.createRoomSchedule(owner, input),
        botComputerNote: (owner, botId, roomId, environmentId) => {
          const provider = this.host.sandboxes.get('sandbox') as Partial<AgentrySandboxProvider> | undefined
          return resolveComputerNote({
            store: this.host.store,
            overview: async () => typeof provider?.overview === 'function' ? provider.overview(owner) : undefined,
            allowedBrowsers: () => this.host.allowedDesktopBrowsers(),
          }, owner, botId, roomId, environmentId)
        },
      }) } : {}),
      builtinSkills: this.host.builtinSkills,
      builtinAgentIds: () => builtinAgents('').map(agent => agent.id),
      mountAgentrySkills: (agentCtx, agentId, owner, chat) => this.mountAgentrySkills(agentCtx, agentId, owner, chat),
      onAgentChange: async (agentId) => { await this.host.delegatePresets?.evictAgent(agentId) },
      emitLearning: (sessionId, event) => { this.host.sessionRegistry.emitEphemeral(sessionId, { ...event, event_id: mintEventId() }) },
      hostToolSchemas: () => this.host.hostToolSchemas(),
      schemasForAgent: (agent) => this.host.ctx.tools.getAll(agent as Parameters<Context['tools']['getAll']>[0]),
      checkModel: async (model, target) => {
        try {
          if (target !== undefined && this.host.outside.route(target) !== undefined) {
            await this.host.outside.settle({ model }, target, () => model)
            return undefined
          }
        } catch (error: unknown) {
          return errorMessage(error)
        }
        if (this.host.outside.providerOf(model) !== undefined) return `"${model}" is an agent, not a model; the user chooses it with Runs on`
        try {
          await this.host.ctx.llm.resolveCallConfig({ ...(await this.host.agentOptionsFor({ ...agent, runs_on: null, model })) })
          return undefined
        } catch {
          return `model "${model}" is not available`
        }
      },
      builtinLibraryItems: () => this.host.builtinLibraryApi.items(),
      librarySourceAgents: (owner) => this.host.libraryApi.sourceAgents(owner),
      libraryDraft: async (url) => this.host.libraryApi.draft(url, await this.host.hostToolCatalog()),
      environmentJson: (owner, record) => this.host.environmentJson(owner, record),
      moveChat: async (id, projectId) => {
        const row = await this.host.store.sessions.get(id, owner)
        return row !== undefined && await this.host.changeSettings(row, owner, { project_id: projectId }) !== undefined
      },
      installDeps: () => this.installDeps(),
      provisionEnvironment: (owner, raw, inline) => this.host.provisionEnvironment(owner, raw, inline),
      destroyEnvironment: (record) => this.host.destroyEnvironment(record),
      ownerComposioKey: (owner) => this.ownerComposioKey(owner),
      mountSessionPreset: (agentCtx, owner, environment) => this.mountSessionPreset(agentCtx, owner, environment),
      mountBrowser: (agentCtx, agent, sandbox, hostChat) => this.mountBrowser(agentCtx, agent, sandbox, hostChat),
      hostChat: (owner, environment, key, cwd, chatId) => this.hostChat(owner, environment, key, cwd, chatId),
      storedAppTools: (owner) => this.storedAppTools(owner),
      appsOf: (sessionId) => this.host.history.apps(sessionId),
      sheetData: sheetDataOf(this.host.keptFiles),
      isComposioWrite: (slug) => this.isComposioWrite(slug),
      hostToolCatalog: () => this.host.hostToolCatalog(),
      publish: this.host.publish,
      watchConnection: (owner, sessionId, app) => this.watchConnection(owner, sessionId, app),
    }
  }

  /** Whether running a Composio tool asks for approval by the configured rules. */
  isComposioWrite(slug: string): boolean {
    return isWriteSlug(slug, new Set(this.host.composio.approvalVerbs), new Set(this.host.composio.approvalSlugs))
  }

  /** The owner's stored app wrapper tools; a store failure means none (logged). */
  async storedAppTools(owner: OwnerId): Promise<AppToolRecord[]> {
    try {
      return (await this.host.store.appTools.list(owner, { limit: 100, order: 'asc' })).data
    } catch (error: unknown) {
      this.host.ctx.logger.warn(`agents-api: the app tools of owner ${owner} could not be read: ${errorMessage(error)}`)
      return []
    }
  }

  /**
   * Tell the chat when an app turns connected: polls the owner's connection every few seconds and posts one short
   * message as the next input, starting a turn when the chat is idle.
   */
  watchConnection(owner: OwnerId, sessionId: string, app: string): void {
    this.host.connectWatcher.watch({
      sessionId,
      app,
      read: async () => {
        const key = await this.ownerComposioKey(owner)
        if (key === undefined) return undefined
        const result = await listInventory(key, [app], this.host.composio.mcpUrl ?? DEFAULT_COMPOSIO_MCP_URL)
        const entry = result.ok ? result.inventory[app] : undefined
        if (entry === undefined) return undefined
        const label = entry.accounts.find(a => a.status === 'active')?.alias ?? undefined
        return { active: entry.connected, ...(label ? { label } : {}) }
      },
      deliver: async (text) => {
        const row = await this.host.store.sessions.get(sessionId, owner)
        if (row === undefined) return false
        try {
          await this.host.ensureLive(row)
          await this.host.triggerTurn(SessionId(sessionId), text)
          return true
        } catch (error: unknown) {
          this.host.ctx.logger.warn(`agents-api: could not tell chat ${sessionId} that ${app} is connected: ${errorMessage(error)}`)
          return false
        }
      },
    })
  }

  /**
   * The owner's stored Composio key for mounting; a store or unsealing failure means none (logged without the key).
   * @param owner - session owner.
   */
  async ownerComposioKey(owner: OwnerId): Promise<string | undefined> {
    try {
      return await this.host.ownerSecrets.get(owner, COMPOSIO_SECRET)
    } catch (error: unknown) {
      this.host.ctx.logger.warn(`agents-api: the Composio key of owner ${owner} could not be read: ${error instanceof Error ? error.name : 'error'}`)
      return undefined
    }
  }
}
