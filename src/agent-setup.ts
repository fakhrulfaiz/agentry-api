/**
 * The session agent composition shared by ordinary chats and delegated
 * children. `AgentsGateway` supplies the host services; a delegated child gets
 * the target agent's full setup with a new pending-call bag, no parent session
 * id and no second sandbox lease or browser relay. Keeping this out of
 * `gateway.ts` also keeps the planned gateway split small.
 */
import { mountSecretRequest } from './mount-secret-request.ts'
import { createRunner, runImagesFromEnv } from './throwaway.ts'
import { localWorkspace, mountConvertFile, sandboxWorkspace } from './mount-convert-file.ts'
import { mountShowApp } from './mount-show-app.ts'
import type { SheetDataStore } from './files/sheet-data.ts'
import type { ShownApp } from './history/apps.ts'
import { mountPublish, PUBLISH_TOOL } from './mount-publish.ts'
import { localReader, sandboxReader } from './publish/reader.ts'
import type { PublishService } from './publish/service.ts'
import type { Vault } from './secrets/vault.ts'
import { mountBotComputerNote } from './bot-computer.ts'
import { mountVaultSession } from './secrets/vault-session.ts'
import type { Context } from '@deepseek-ai/cordis'
import type { ScheduleService } from '@deepseek-ai/dsh-schedule'
import { applyHostToolsRestrict, flushRegistrations, withToolFilter, type RegistrationSink } from './host-tools.ts'
import { hiddenToolNames } from './tool-groups.ts'
import { compareToolKeys, planTools, toolOrderKey } from './tool-plan.ts'
import { resolveToolsConfig, type ToolsConfig } from './tool-presets.ts'
import { toolTokens, type CatalogTool } from './tool-catalog.ts'
import { COMPOSIO_KEPT_TOOLS } from './composio-relay.ts'
import { groupOfTool } from './tool-groups.ts'
import { BotInputError, getBot, isBotAgent } from './bot-records.ts'
import { MAKER_AGENT_ID } from './builtin-agents.ts'
import { BOT_TOOL_NAMES, mountBotTools, type RoomScheduleInput } from './mount-bot-tools.ts'
import { mountBotContacts, mountBotSelfInstructions, mountRoomInstructions } from './mount-bot-social.ts'
import { botContactsText, resolveBotContacts } from './bot-contacts.ts'
import { listDepartments } from './bot-departments.ts'
import { getRoom, listRoomMessages } from './room-routing.ts'
import { mountAgentInstructions } from './mount-instructions.ts'
import { mountAgentNotes } from './mount-agent-notes.ts'
import type { LearningBackend, SelfLearningService } from './self-learning/contract.ts'
import { mountLearnTool } from './mount-learn-tool.ts'
import { mountRememberTool } from './mount-remember-tool.ts'
import { mountSessionSearchTool } from './self-learning-recall.ts'
import { learningOf } from './learning-settings.ts'
import type { OAILearningProposedEvent } from './types.ts'
import { AGENT_TOOL_NAMES, mountAgentTools } from './mount-agent-tools.ts'
import { DELEGATION_TOOL_NAMES } from './delegation/tool.ts'
import { OLD_DELEGATION_TOOLS, REPLACED_CONTROL_TOOLS, withoutDelegationNames } from './delegation/compat.ts'
import { SANDBOX_TOOL_NAMES } from './mount-sandbox-tools.ts'
import { AGENTRY_APP_TOOL_NAMES } from './mount-agentry-apps.ts'
import { AGENTRY_TOOL_NAMES, mountAgentryTools } from './mount-agentry-tools.ts'
import { mountAgentryAppTools } from './mount-agentry-apps.ts'
import type { AppToolRecord } from './app-tools.ts'
import { mountComposioAppTools } from './mount-composio-app-tools.ts'
import { mountComposio } from './mount-composio.ts'
import { effectiveGrants } from './composio-grants.ts'
import { DEFAULT_COMPOSIO_MCP_URL, grantsAllowNoApps, ownerComposioTool } from './mount-owner-composio.ts'
import type { ComposioRelay } from './composio-relay.ts'
import { AgentsApiMcpConfigError, mcpToolsFrom, mountMcpTools, normalizeServerName, parseMcpPublicName } from './mount-mcp-tools.ts'
import { recordMountedTools, serverTool, serversForMount } from './mcp-servers.ts'
import { schemaTokens } from './tool-tokens.ts'
import { resolveMcpVaultRefs, usesVaultRefs } from './mcp-vault-refs.ts'
import { mountFunctionTools } from './mount-function-tools.ts'
import { mountScheduleGuidance } from './mount-schedule-guidance.ts'
import { mountSkillTools } from './skills/tools.ts'
import type { InstallDeps } from './skills/install.ts'
import type { GithubDeps } from './skills/github.ts'
import { HAND_OVER_HIDDEN_TOOLS } from './coding/hand-over.ts'
import { mountSandboxTools } from './mount-sandbox-tools.ts'
import type { AgentrySandboxProvider } from './sandbox/agentry-sandbox-provider.ts'
import type { SandboxRegistry } from './sandbox/registry.ts'
import type { BuiltinLibraryItem } from './agent-import/builtin-library.ts'
import type { AgentDraft } from './agent-import/parse.ts'
import type { ImportCandidate } from './agent-import/fetch.ts'
import type { LibrarySource, Store } from './store/store.ts'
import type { PendingFunctionCalls } from './pending-function-calls.ts'
import type { OwnerId } from './auth/authenticator.ts'
import type { EnvironmentRecord, EnvironmentTemplateConfig } from './environment-types.ts'
import type { SdkEnvironment } from './environment/environment-compat.ts'
import type { BrowserSandbox } from './mount-browser.ts'
import type {
  OAIAgent,
  OAIEnvironmentConfig,
  OAIFunctionTool,
  OAIHostToolsConfig,
} from './types.ts'

/** Every tool name the API may register on a session's own scope (never DSH globals). */
const API_SCOPE_TOOL_NAMES: readonly string[] = [...AGENT_TOOL_NAMES, ...AGENTRY_TOOL_NAMES, ...AGENTRY_APP_TOOL_NAMES, PUBLISH_TOOL, ...DELEGATION_TOOL_NAMES, ...SANDBOX_TOOL_NAMES, ...BOT_TOOL_NAMES]

/** Sandbox identity inherited by a delegated child, without a second lease. */
export interface InheritedSandbox {
  owner: string
  sandboxId: string
  workspace: string
  /** The environment record id, used to mark the chat's own sandbox in agent-facing tools. */
  environmentId?: string | undefined
}

/**
 * Host services the composition needs. Every method is a thin closure over
 * `AgentsGateway`, so no private gateway state leaks into a preset plugin.
 */
export interface AgentSetupHost {
  ctx: Context
  store: Store
  /** The owner's Vault; absent in hosts that do not offer it (tests, standalone). */
  vault?: Vault | undefined
  sandboxes: SandboxRegistry
  composioRelay?: ComposioRelay | undefined
  composio: {
    mcpUrl?: string
    serverLabel: string
    approvalVerbs: readonly string[]
    approvalSlugs: readonly string[]
  }
  skillsGithub?: GithubDeps | undefined
  schedule?: (() => ScheduleService | undefined) | undefined
  /** Create a schedule whose run delivers its result into a bot room (maker tool only). */
  createRoomSchedule?: ((owner: OwnerId, input: RoomScheduleInput) => Promise<{ id: string }>) | undefined
  builtinSkills: () => readonly { name: string }[]
  builtinAgentIds: () => readonly string[]
  mountAgentrySkills: (agentCtx: Context, agentId: string, owner: OwnerId, chat?: { sessionId?: string | undefined; environmentId?: string }) => void
  onAgentChange: (agentId: string) => Promise<void>
  /** Announce a stored note or skill on a chat's live stream (ephemeral). */
  emitLearning: (sessionId: string, event: Omit<OAILearningProposedEvent, 'event_id'>) => void
  hostToolSchemas: () => Promise<readonly { name: string; description: string }[]>
  schemasForAgent: (agent: unknown) => readonly { name: string; description: string }[]
  checkModel: (model: string) => Promise<string | undefined>
  builtinLibraryItems: () => Promise<BuiltinLibraryItem[]>
  librarySourceAgents: (owner: OwnerId) => Promise<Array<{ source: LibrarySource; candidates: ImportCandidate[]; error?: string }>>
  libraryDraft: (url: string) => Promise<AgentDraft>
  environmentJson: (owner: OwnerId, record: EnvironmentRecord) => Promise<SdkEnvironment>
  moveChat: (id: string, projectId: string | null) => Promise<boolean>
  installDeps: () => InstallDeps
  provisionEnvironment: (owner: OwnerId, raw: Record<string, unknown>, inline?: EnvironmentTemplateConfig) => Promise<SdkEnvironment>
  destroyEnvironment: (record: EnvironmentRecord) => Promise<void>
  ownerComposioKey: (owner: OwnerId) => Promise<string | undefined>
  mountSessionPreset: (agentCtx: Context, owner: OwnerId, environment?: OAIEnvironmentConfig) => Promise<Omit<BrowserSandbox, 'sessionId'> | undefined>
  mountBrowser: (agentCtx: Context, agent: OAIAgent, sandbox: BrowserSandbox | undefined) => Promise<void>
  /** The "Your computer" text for a bot chat on the bot's own computer; `undefined` when it does not apply. */
  botComputerNote?: ((owner: OwnerId, botId: string, roomId: string | undefined, environmentId: string) => Promise<string | undefined>) | undefined
  /** The owner's stored app wrapper tools (`app_tool_create`). */
  storedAppTools: (owner: OwnerId) => Promise<AppToolRecord[]>
  /** The apps a chat's log holds (`show_app`), for `read_app` and the edit check; absent where there is no log. */
  appsOf?: ((sessionId: string) => Promise<ShownApp[]>) | undefined
  /** The full files behind sheets that show only their first rows. */
  sheetData?: SheetDataStore | undefined
  /** Whether running a Composio tool asks for approval by the configured rules. */
  isComposioWrite: (slug: string) => boolean
  /** Every Host tool name, so a wrapper cannot take one. */
  hostToolCatalog: () => Promise<ReadonlySet<string>>
  /** `publish_site` (absent in hosts without it). */
  publish?: PublishService | undefined
  /** Tell the chat when an app the user was asked to connect turns connected. */
  watchConnection: (owner: OwnerId, sessionId: string, app: string) => void
  /** Tool groups and presets from server config (default: the shipped ones). */
  tools?: ToolsConfig | undefined
}

export interface AgentSetupOptions {
  /** Omitted for a delegated child: no chat-move tool and no session-bound browser relay. */
  sessionId?: string | undefined
  /** Room context is data-only prompt context for a bot turn, never a tool or authority. */
  roomContext?: { roomId: string; botId: string } | undefined
  agent: OAIAgent
  owner: OwnerId
  cwd: string
  environment?: OAIEnvironmentConfig | undefined
  pending: PendingFunctionCalls
  functionTools?: readonly OAIFunctionTool[] | undefined
  /** A delegated child uses its parent's sandbox; no preset lease is taken here. */
  inheritedSandbox?: InheritedSandbox | undefined
  /** Extra tools registered on the filtered scope, before `host_tools` restrictions. */
  extraTools?: ((scopeCtx: Context, sandbox: Omit<BrowserSandbox, 'sessionId'> | undefined, agentCtx: Context, info: { hiddenGroups: ReadonlySet<string> }) => void | Promise<void>) | undefined
}

/** What a `files` or `site` line handed over, in words. */
function describeDelivery(role: 'files' | 'site', text: string): string {
  try {
    const body = JSON.parse(text) as { files?: Array<{ path: string }>; url?: string }
    return role === 'files' ? `delivered ${(body.files ?? []).map(file => file.path).join(', ')}` : `published ${body.url ?? 'a site'}`
  } catch {
    return role === 'files' ? 'delivered files' : 'published a site'
  }
}

/**
 * Read the room context a bot turn sees. `mountRoomInstructions` bounds the
 * transcript itself; the text is maker-independent room data, not harness text.
 */
async function roomContextFor(host: AgentSetupHost, owner: OwnerId, roomId: string): Promise<Parameters<typeof mountRoomInstructions>[1] | undefined> {
  const room = await getRoom(host.store, owner, roomId)
  if (room === undefined) return undefined
  const messages = await listRoomMessages(host.store, owner, roomId)
  const transcript = messages.map((message) => {
    if (message.author.kind === 'you') return `You: ${message.text}`
    // A mini app's HTML is not words to the model: name it.
    if (message.role === 'app') {
      let title = 'an app'
      try { title = String((JSON.parse(message.text) as { title?: unknown }).title ?? title) } catch { /* keep the generic name */ }
      return `Bot: [showed the mini app "${title}"]`
    }
    if (message.role === 'files' || message.role === 'site') return `Bot: [${describeDelivery(message.role, message.text)}]`
    return `Bot: ${message.text}`
  })
  return { transcript }
}

/**
 * Copy the source agent's active learned notes into the bot. The maker never writes harness text:
 * each note goes through the reviewed learning backend, scoped to the bot as its new owner.
 */
async function seedBotMemory(host: AgentSetupHost, owner: OwnerId, sourceAgentId: string, botId: string, sessionId: string | undefined, model: string): Promise<{ notes: number }> {
  const source = await host.store.agents.get(owner, sourceAgentId)
  const bot = await host.store.agents.get(owner, botId)
  if (source === undefined) throw new BotInputError(`agent "${sourceAgentId}" not found`)
  if (bot === undefined) throw new BotInputError(`bot "${botId}" not found`)
  const sourceLearning = learningOf(source)
  const botLearning = learningOf(bot)
  if (!sourceLearning.enabled || !botLearning.enabled) return { notes: 0 }
  const get = (host.ctx as { get?: (name: string, strict?: boolean) => unknown }).get
  let backend: LearningBackend | undefined
  if (get !== undefined) {
    try { backend = get.call(host.ctx, 'learningBackend', false) as LearningBackend | undefined } catch { backend = undefined }
  }
  if (backend === undefined) throw new BotInputError('the learning service is not available')
  const principal = { kind: 'owner' as const, id: owner as string, agentId: sourceAgentId }
  const sourceTarget = { agentId: sourceAgentId, memory: sourceLearning.memory, autoApprove: sourceLearning.auto_approve }
  const botTarget = { agentId: botId, memory: botLearning.memory, autoApprove: botLearning.auto_approve }
  const rows = await backend.listNotes(principal, sourceTarget)
  const active = rows.filter(row => row.status === 'active' && (row.kind === 'user' || row.kind === 'work'))
  for (const row of active) {
    await backend.stageNote(principal, {
      kind: row.kind,
      content: row.content,
      provenance: { sessionId: sessionId ?? '', model, at: new Date().toISOString(), trigger: 'user' },
    }, botTarget)
  }
  return { notes: active.length }
}

/**
 * Build the `agents.create` / `agents.resume` setup for one agent.
 * @param host - gateway-backed services.
 * @param options - agent, owner, workspace and delegation options.
 */
export function buildAgentSetup(host: AgentSetupHost, options: AgentSetupOptions): (agentCtx: Context) => Promise<void> {
  const { agent, owner, pending, sessionId, inheritedSandbox, extraTools } = options
  const functionTools = options.functionTools ?? []
  const toolsConfig = host.tools ?? resolveToolsConfig()
  const cwd = inheritedSandbox?.workspace ?? options.cwd
  const environment = inheritedSandbox === undefined
    ? options.environment
    : ({ type: 'sandbox', environment_id: inheritedSandbox.environmentId ?? inheritedSandbox.sandboxId } as OAIEnvironmentConfig)
  return async (agentCtx) => {
    const sandbox = inheritedSandbox === undefined
      ? await host.mountSessionPreset(agentCtx, owner, environment)
      : { ...inheritedSandbox }
    host.mountAgentrySkills(agentCtx, agent.id, owner, { sessionId, ...(environment?.type === 'sandbox' && environment.environment_id !== undefined ? { environmentId: environment.environment_id } : {}) })
    if (host.vault !== undefined) {
      await mountVaultSession(agentCtx, {
        vault: host.vault, owner, agentId: agent.id, sessionId,
        sandbox: sandbox === undefined ? undefined : { sandboxId: sandbox.sandboxId, user: 'agent' },
        warn: message => { host.ctx.logger.warn(message) },
      })
      mountSecretRequest(agentCtx, { vault: host.vault, owner, agentId: agent.id, sessionId, sandbox: sandbox !== undefined })
    }
    mountAgentInstructions(agentCtx, agent.instructions, agent.name)
    if (isBotAgent(agent)) {
      mountBotSelfInstructions(agentCtx, agent.id, agent.name)
      const profile = await getBot(host.store, owner, agent.id)
      const departments = await listDepartments(host.store, owner)
      const contacts = await resolveBotContacts(host.store, owner, agent.id, agent.model)
      mountBotContacts(agentCtx, botContactsText({
        callerName: agent.name ?? 'a bot',
        callerDepartment: departments.find(row => row.id === profile?.department_id)?.name ?? null,
        contacts,
      }))
      if (options.roomContext !== undefined) {
        const context = await roomContextFor(host, owner, options.roomContext.roomId)
        if (context !== undefined) mountRoomInstructions(agentCtx, context)
        if (sandbox?.environmentId !== undefined && host.botComputerNote !== undefined) {
          const note = await host.botComputerNote(owner, agent.id, options.roomContext.roomId, sandbox.environmentId)
          if (note !== undefined) mountBotComputerNote(agentCtx, note)
        }
      }
    }
    await mountAgentNotes(agentCtx, host.store, owner, agent)
    // Tools this session registers on its own scope are outside DSH's mask: `host_tools.deny` skips them
    // here, and a built-in agent's `allow` keeps only the ones it lists (saved agents keep them all).
    //
    // Tool groups (`src/tool-groups.ts`) only add names to the hidden set: they compile to this same mask. The chat's
    // tools are registered in one fixed order (shared tools, then kind groups, then per-agent ones, by name) so the
    // model request's cached prefix is as long as it can be; nothing here depends on the turn.
    const plan = await planTools(host.store, owner, toolsConfig, agent)
    // The tools `delegate` replaced are never offered, whatever the groups say; the lenient list drops the ones a setup lacks.
    // An agent that hands over its coding does not get the tools that write code (reading and searching stay, to check the work).
    const groupHidden = [...hiddenToolNames(plan.modes), ...OLD_DELEGATION_TOOLS, ...REPLACED_CONTROL_TOOLS, ...(agent.hand_over_coding === true ? HAND_OVER_HIDDEN_TOOLS : [])]
    const scopeNames = new Set<string>()
    const denied = new Set([...(agent.host_tools?.deny ?? []), ...groupHidden])
    const allowed = agent.built_in === true && agent.host_tools?.allow != null ? new Set(agent.host_tools.allow) : undefined
    const keep = (name: string): boolean => !denied.has(name) && (allowed === undefined || allowed.has(name))
    const sink: RegistrationSink = []
    const appToolNames = new Map<string, string>()
    const scopeCtx = withToolFilter(agentCtx, keep, scopeNames, sink)
    // Saved app tools and the Gmail and Calendar tools: the Apps group and `host_tools.deny` hide them too (a built-in agent's `allow` list never covered them).
    const appsCtx = withToolFilter(agentCtx, name => !denied.has(name), scopeNames, sink)
    mountAgentTools(scopeCtx, {
      owner,
      store: host.store,
      defaultModel: agent.model,
      // What the agent can really call: its own scope (preset tools plus this session's MCP and wire tools).
      // Without the agent, the default preset's catalog (the model-facing tools are not in the global registry).
      // A built-in agent (the setup assistant) creates agents for other work: offer them the whole Host catalog, not its own few tools.
      listTools: async (caller) => maskHostCatalog(
        (caller !== undefined && agent.built_in !== true
          ? host.schemasForAgent(caller)
          : await host.hostToolSchemas()
        ).map(schema => ({ name: schema.name, description: schema.description })),
        agent.built_in === true ? null : agent.host_tools,
      ),
      // The built-in assistant has no apps of its own and sets agents up for the user, so it may grant any app.
      callerGrants: agent.built_in === true ? null : effectiveGrants(agent),
      onChange: host.onAgentChange,
      builtinSkills: () => new Set(host.builtinSkills().map(skill => skill.name)),
      checkModel: host.checkModel,
    })
    // The internal maker is the only session that sees the evolution steps. Social text lands in a
    // bot profile; copied notes go through the reviewed learning backend; schedules go through the host.
    if (agent.id === MAKER_AGENT_ID) {
      mountBotTools(scopeCtx, {
        owner,
        store: host.store,
        seedMemory: async (sourceAgentId, botId) => await seedBotMemory(host, owner, sourceAgentId, botId, sessionId, agent.model),
        createRoomSchedule: async (input) => {
          if (host.createRoomSchedule === undefined) throw new BotInputError('the schedule service is not available')
          return await host.createRoomSchedule(owner, input)
        },
      })
    }
    // A saved agent that keeps notes can save them while it talks (the review shares the same writes).
    if (agent.built_in !== true && learningOf(agent).memory) {
      mountRememberTool(scopeCtx, { owner, store: host.store, agentId: agent.id, sessionId, emit: sessionId === undefined ? undefined : event => { host.emitLearning(sessionId, event) } })
    }
    // A saved agent that learns can look back through its own past chats (owner + agent only).
    if (agent.built_in !== true && learningOf(agent).enabled) {
      mountSessionSearchTool(scopeCtx, { owner, store: host.store, agentId: agent.id, sessionId, autoApprove: learningOf(agent).auto_approve })
      mountLearnTool(scopeCtx, { owner, agentId: agent.id, memory: learningOf(agent).memory, autoApprove: learningOf(agent).auto_approve, sessionId, service: () => { try { return (host.ctx as { get?: (name: string, strict?: boolean) => unknown }).get?.('selfLearning', false) as SelfLearningService | undefined } catch { return undefined } } })
    }
    // A small app shown right in the chat (every session; the web app renders it in a locked frame).
    const sandboxProvider = host.sandboxes.get('sandbox') as AgentrySandboxProvider | undefined
    // `run_sheet` and `run_doc` need the sandbox service and the runner image. Their containers count against their own owner, not the person's sandboxes.
    const runImages = runImagesFromEnv(process.env)
    const runner = runImages !== undefined && sessionId !== undefined && sandboxProvider?.api !== undefined ? createRunner(sandboxProvider.api(`${owner}--code-run`), `${owner}--code-run`, runImages, sessionId) : undefined
    const workspace = sandbox !== undefined && sandboxProvider?.api !== undefined
      ? sandboxWorkspace(sandboxProvider.api(owner).envd(sandbox.sandboxId), sandboxReader(sandboxProvider.api(owner).envd(sandbox.sandboxId), sandbox.workspace), sandbox.workspace)
      : cwd !== undefined && sandbox === undefined ? localWorkspace(cwd) : undefined
    mountShowApp(scopeCtx, sessionId !== undefined && host.appsOf !== undefined ? { store: host.store, owner, sessionId, apps: host.appsOf, ...(host.sheetData ? { data: host.sheetData } : {}), ...(workspace ? { workspace } : {}), ...(runner ? { runner } : {}) } : undefined)
    if (runner?.convert !== undefined && workspace !== undefined) mountConvertFile(scopeCtx, { runner, workspace })
    // Put a folder of the workspace online (asks the person first).
    if (sessionId !== undefined && host.publish !== undefined) {
      const reader = sandbox !== undefined && sandboxProvider?.api !== undefined
        ? sandboxReader(sandboxProvider.api(owner).envd(sandbox.sandboxId), sandbox.workspace)
        : cwd !== undefined && sandbox === undefined ? localReader(cwd) : undefined
      if (reader !== undefined) mountPublish(scopeCtx, { service: host.publish, context: { owner, sessionId, agentId: agent.id, botId: isBotAgent(agent) ? agent.id : null }, reader })
    }
    // Projects, the Library and environments (before the mask, like the agent tools).
    mountAgentryTools(scopeCtx, {
      owner,
      store: host.store,
      sessionId: sessionId ?? '',
      defaultModel: agent.model,
      callerGrants: agent.built_in === true ? null : effectiveGrants(agent),
      builtinAgentIds: new Set(host.builtinAgentIds()),
      library: {
        builtin: host.builtinLibraryItems,
        sources: host.librarySourceAgents,
        draft: host.libraryDraft,
      },
      describe: (record) => host.environmentJson(owner, record),
      ...(sandboxProvider?.api === undefined ? {} : { sandboxLimits: () => sandboxProvider.api(owner).limits() }),
      askSchedules: agent.built_in === true,
      moveChat: sessionId === undefined ? async () => false : (id, projectId) => host.moveChat(id, projectId),
      omitChatTool: sessionId === undefined,
    })
    // Connected apps, in a chat of its own (a delegated child has no chat to tell when an app is connected):
    // the built-in assistant gets every app tool; other agents get apps_list and apps_connect for their own apps.
    // Other agents get them only when the owner has a Composio key (without one no app can be connected).
    // Bots always get the app discovery/connection tools. Without a saved
    // Composio key, apps_connect returns the actionable setup error instead of
    // leaving the model to promise a Connect button with no tool to create it.
    if (sessionId !== undefined && (agent.built_in === true || isBotAgent(agent) || (!grantsAllowNoApps(effectiveGrants(agent)) && await host.ownerComposioKey(owner) !== undefined))) {
      mountAgentryAppTools(scopeCtx, {
        scope: agent.built_in === true ? 'assistant' : isBotAgent(agent) ? 'bot' : 'shared',
        grants: effectiveGrants(agent),
        owner,
        store: host.store,
        sessionId,
        key: () => host.ownerComposioKey(owner),
        url: host.composio.mcpUrl ?? DEFAULT_COMPOSIO_MCP_URL,
        watch: app => host.watchConnection(owner, sessionId, app),
        reserved: () => host.hostToolCatalog(),
        isWrite: slug => host.isComposioWrite(slug),
      })
    }
    // The user's isolated sandboxes, when Agentry Sandbox is configured.
    if (sandboxProvider?.api !== undefined) {
      mountSandboxTools(scopeCtx, {
        owner,
        store: host.store,
        provider: sandboxProvider,
        cwd,
        provision: (raw, inline) => host.provisionEnvironment(owner, raw, inline),
        destroy: (record) => host.destroyEnvironment(record),
        describe: (record) => host.environmentJson(owner, record),
        limits: () => sandboxProvider.api(owner).limits(),
        ...(sandbox?.environmentId === undefined ? {} : { currentEnvironmentId: sandbox.environmentId }),
      })
    }
    mountSkillTools(scopeCtx, {
      owner,
      deps: host.installDeps(),
      agentId: async () => (await host.store.agents.get(owner, agent.id))?.id,
      ...(host.skillsGithub === undefined ? {} : { github: host.skillsGithub }),
    })
    if (extraTools !== undefined) await extraTools(scopeCtx, sandbox, agentCtx, { hiddenGroups: new Set(Object.entries(plan.modes).filter(([, mode]) => mode === 'off').map(([id]) => id)) })
    // The owner's Composio tool and the app wrappers that ride on it (decided here so the wrappers join the ordered flush).
    const composioPrefix = `mcp__${host.composio.serverLabel}__`
    let mcpTools = mcpToolsFrom(agent.tools).filter(tool => plan.modes['apps'] !== 'off' || tool.server_label !== host.composio.serverLabel)
    // The owner's registry servers this agent (or this chat) uses: one deterministic order (by label), after the inline servers,
    // and ahead of the owner's Composio tool, so the per-agent block of the tool list is the same on every start. A server that
    // is gone, or that mounts under the same name as an inline one, is left out.
    const registry = await serversForMount(host.store, owner, agent.mcp_servers)
    for (const id of registry.missing) host.ctx.logger.warn(`agents-api: MCP server ${id} of agent ${agent.id} no longer exists; skipped`)
    const taken = new Set(mcpTools.map(tool => normalizeServerName(tool.server_label)))
    const registryUsed = registry.records.filter((record) => {
      const name = normalizeServerName(record.server_label)
      if (taken.has(name)) {
        host.ctx.logger.warn(`agents-api: MCP server ${record.server_label} of agent ${agent.id} has the same name as another of its servers; skipped`)
        return false
      }
      taken.add(name)
      return true
    })
    mcpTools = [...mcpTools, ...registryUsed.map(serverTool)]
    // `{{vault.NAME}}` in a header or env value becomes the secret granted to this agent, only here at mount time.
    if (usesVaultRefs(mcpTools)) {
      const granted = host.vault?.enabled === true ? await host.vault.granted(owner, agent.id, sessionId) : []
      mcpTools = resolveMcpVaultRefs(mcpTools, granted, message => new AgentsApiMcpConfigError(message), message => { host.ctx.logger.warn(message) })
    }
    // Raw Composio tool names this chat does not see: `host_tools.deny` names such as `mcp__composio__COMPOSIO_SEARCH_TOOLS`.
    const composioHide = new Set([...denied].filter(name => name.startsWith(composioPrefix)).map(name => name.slice(composioPrefix.length)))
    const keptComposio = COMPOSIO_KEPT_TOOLS.filter(name => !composioHide.has(name))
    // The owner's stored Composio key: built here on every create and resume, never saved with the session.
    // Agents that allow no app (or whose Apps group is off) skip it, so they start without contacting Composio.
    const ownerTool = plan.modes['apps'] === 'off' || grantsAllowNoApps(effectiveGrants(agent)) ? undefined : ownerComposioTool(mcpTools, await host.ownerComposioKey(owner), host.composio.mcpUrl ?? DEFAULT_COMPOSIO_MCP_URL, host.composio.serverLabel, keptComposio)
    if (ownerTool !== undefined) mcpTools.push(ownerTool)
    // The owner's stored wrapper tools ride on the same Composio connection; the built-in assistant gets none.
    const hasComposio = mcpTools.some(tool => tool.server_label === host.composio.serverLabel)
    const stored = hasComposio && agent.built_in !== true && plan.modes['apps'] !== 'off' ? await host.storedAppTools(owner) : undefined
    for (const record of stored ?? []) appToolNames.set(record.name, 'apps')
    if (plan.modes['apps'] !== 'off') {
      mountComposioAppTools(appsCtx, {
        serverLabel: host.composio.serverLabel,
        grants: effectiveGrants(agent),
        ...(stored === undefined ? {} : { stored }),
        isWrite: slug => host.isComposioWrite(slug),
        sendPolicy: agent.send_policy ?? 'ask',
      })
    }
    // Owner-scoped copies of DSH's schedule tools shadow the preset's, which see every user's tasks.
    // Loaded only with a Host schedule service: the schedule packages are optional peers.
    if (host.schedule?.() !== undefined) {
      const { mountScheduleTools } = await import('./mount-schedule-tools.ts')
      mountScheduleTools(withToolFilter(agentCtx, () => true, new Set(), sink), {
        schedule: host.schedule!,
        ownersOf: ids => host.store.sessions.ownersOf(ids),
        owner,
        hostTools: { ...agent.host_tools, deny: [...(agent.host_tools?.deny ?? []), ...groupHidden] },
      })
    }
    flushRegistrations(agentCtx, sink, (a, b) => compareToolKeys(toolOrderKey(a, appToolNames), toolOrderKey(b, appToolNames)))
    // Our scope tools are registered only when they apply (`delegate` with no targets, sandbox tools with a sandbox
    // provider, ...). A name from these families that was not registered this time must not reach DSH's mask,
    // which refuses names it does not know and fails the whole session.
    for (const name of API_SCOPE_TOOL_NAMES) scopeNames.add(name)
    // No old delegation name (nor `delegate`, which this API registers itself) may reach DSH's mask: it refuses unknown names.
    const maskTools = withoutDelegationNames(agent.host_tools)
    // A sandbox's preset registers a coding `delegate` meant for helpers (src/sandbox/coding.ts); DSH no longer gates a
    // tool per step, so a chat hides that inherited one here (its own `delegate`, when it has targets, stays).
    const inheritedDelegate = sessionId !== undefined && sandbox !== undefined ? ['delegate'] : []
    applyHostToolsRestrict(agentCtx, maskTools, scopeNames, agent.built_in === true || sessionId === undefined, groupHidden, inheritedDelegate)
    mountScheduleGuidance(agentCtx)
    mountFunctionTools(agentCtx, functionTools, pending)
    await mountMcpTools(agentCtx, host.composioRelay === undefined ? mcpTools : host.composioRelay.rewriteAll(mcpTools, composioHide), cwd)
    // What each registry server really offered this time is kept on its entry (the Plugins page shows it before any test).
    if (registryUsed.length > 0) {
      try {
        const schemas = host.schemasForAgent(agentCtx) as unknown as Array<{ name: string; description?: string; parameters?: Record<string, unknown> }>
        for (const record of registryUsed) {
          const name = normalizeServerName(record.server_label)
          const seen = schemas.filter(schema => parseMcpPublicName(schema.name)?.serverName === name).map(schema => ({
            name: parseMcpPublicName(schema.name)!.rawName,
            description: schema.description ?? null,
            tokens: schemaTokens({ name: schema.name, description: schema.description ?? '', parameters: schema.parameters ?? {} }),
            ...(schema.parameters === undefined ? {} : { parameters: schema.parameters }),
          })).sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0)
          await recordMountedTools(host.store, owner, record, seen)
        }
      } catch (error: unknown) {
        host.ctx.logger.warn(`agents-api: could not record MCP server tools: ${error instanceof Error ? error.message : String(error)}`)
      }
    }
    // A sandbox child has no browser relay of its own: that state belongs to the parent session.
    // A local child still gets the ordinary "no browser here" guidance.
    if (sessionId === undefined) {
      if (sandbox === undefined) await host.mountBrowser(agentCtx, agent, undefined)
    } else await host.mountBrowser(agentCtx, agent, sandbox === undefined ? undefined : { ...sandbox, sessionId })
    mountComposio(agentCtx, {
      grants: effectiveGrants(agent),
      approvalVerbs: new Set(host.composio.approvalVerbs),
      approvalSlugs: new Set(host.composio.approvalSlugs),
      sendPolicy: agent.send_policy ?? 'ask',
      serverLabel: host.composio.serverLabel,
    })
    logPromptSize(host, agentCtx, agent, plan.modes, appToolNames)
  }
}

/** Keep the Host catalog the model sees in step with the agent's tool mask. */
function maskHostCatalog<T extends { name: string }>(rows: T[], hostTools: OAIHostToolsConfig | null | undefined): T[] {
  if (!hostTools) return rows
  let out = rows
  if (hostTools.allow !== undefined && hostTools.allow !== null && hostTools.allow.length > 0) {
    const allow = new Set(hostTools.allow)
    out = out.filter(row => allow.has(row.name))
  }
  if (hostTools.deny !== undefined && hostTools.deny !== null && hostTools.deny.length > 0) {
    const deny = new Set(hostTools.deny)
    out = out.filter(row => !deny.has(row.name))
  }
  return out
}

/**
 * `AGENTRY_DEBUG_PROMPT_SIZE=1`: one line per tool group with its estimated tokens, and the total, for the tools this
 * chat's agent can see once it is built (labels and numbers only; characters / 4 through DSH's token meter).
 */
function logPromptSize(host: AgentSetupHost, agentCtx: Context, agent: OAIAgent, modes: Readonly<Record<string, string>>, extra: ReadonlyMap<string, string>): void {
  if (process.env['AGENTRY_DEBUG_PROMPT_SIZE'] !== '1') return
  try {
    const rows = host.schemasForAgent(agentCtx) as unknown as CatalogTool[]
    const perGroup = new Map<string, { tools: number; tokens: number }>()
    for (const row of rows) {
      const label = groupOfTool(row.name, extra) ?? (row.name.startsWith('mcp__') ? 'mcp' : 'other')
      const entry = perGroup.get(label) ?? { tools: 0, tokens: 0 }
      entry.tools += 1
      entry.tokens += toolTokens({ name: row.name, description: row.description ?? '', parameters: row.parameters ?? {} })
      perGroup.set(label, entry)
    }
    let total = 0
    for (const [label, entry] of perGroup) {
      total += entry.tokens
      process.stderr.write(`[agentry-prompt] agent=${agent.id} group=${label} mode=${modes[label] ?? '-'} tools=${String(entry.tools)} tokens=${String(entry.tokens)}\n`)
    }
    process.stderr.write(`[agentry-prompt] agent=${agent.id} total tools=${String(rows.length)} tokens=${String(total)}\n`)
  } catch (error: unknown) {
    host.ctx.logger.warn(`agents-api: prompt size log failed: ${error instanceof Error ? error.message : String(error)}`)
  }
}
