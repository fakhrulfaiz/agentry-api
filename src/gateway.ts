import { keepPictures, stepPictureSource } from './coding/step-pictures.ts'
import { LiveWords } from './coding/live-words.ts'
import { mintEventId } from './bridge.ts'
import { stat } from 'node:fs/promises'
import type { ActionOutcome } from './approvals/approval-bridge.ts'
import { listRooms, recordRoomActionOutcome } from './room-routing.ts'
import { hostname } from 'node:os'
import { isAbsolute, join, relative, resolve, sep } from 'node:path'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { randomBytes } from 'node:crypto'
import type { Duplex } from 'node:stream'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent, AgentHandle, AgentSetup } from '@deepseek-ai/dsh-agent'
import type { ScheduleService, ScheduleTiming } from '@deepseek-ai/dsh-schedule'
import type { SkillViewOptions } from '@deepseek-ai/dsh-skill'
import type {} from '@deepseek-ai/dsh-agent-default-model'
import type {} from '@deepseek-ai/dsh-tools'
import type {} from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import type { ApprovalBridge } from './approvals/approval-bridge.ts'
import { errorMessage, json, matchRoute, normalizePath, notFound, readBody, routeParam } from './http.ts'
import type { RoomScheduleInput } from './mount-bot-tools.ts'
import { AGENTRY_PRESET_ID } from './preset.ts'
import { providerRows, type AgentrySandboxProvider } from './sandbox/agentry-sandbox-provider.ts'
import { type SandboxPresets } from './sandbox/presets.ts'
import { runInEnvd, type EnvdClient } from '@agentry/sandbox/client'
import { SkillInvalidations } from './skills/provider.ts'
import { type InstallDeps } from './skills/install.ts'
import { SkillInstallApi } from './skills/routes.ts'
import { ComputerSkills } from './skills/computer-skills.ts'
import { TerminalHub } from './sandbox/terminals.ts'
import { HostTerminalHub } from './local/host-terminals.ts'
import { BrowserLiveHub, startRelay, type RelayProcess } from './sandbox/browser-live.ts'
import { BrowserRecorder } from './sandbox/browser-recording.ts'
import type { BrowserGateDecision } from './sandbox/browser-control.ts'
import { DeliverablesCache } from './history/deliverables-cache.ts'
import { folderKeptFiles, s3KeptFiles, type KeptFiles } from './files/kept-files.ts'
import type { DeliverableEntry } from './history/deliverables.ts'
import type { ShownApp } from './history/apps.ts'
import { ChatSearch, searchRoute } from './history/search.ts'
import { DEFAULT_APPROVAL_VERBS } from './mount-composio.ts'
import { DEFAULT_GITHUB, type GithubDeps } from './skills/github.ts'
import { resolveAgentSkills, type BuiltinSkill } from './skills/resolve.ts'
import type { ComposioRelay } from './composio-relay.ts'
import { resolveToolsConfig, type ToolsConfig } from './tool-presets.ts'
import { COMPOSIO_SECRET, DEFAULT_COMPOSIO_MCP_URL } from './mount-owner-composio.ts'
import { OwnerSecrets } from './secrets/owner-secrets.ts'
import { ChannelConfigVault } from './channels/vault.ts'
import { ComposioConnectorsApi } from './connectors/composio-routes.ts'
import type { CodingToolId } from './coding/adapter.ts'
import { codingSecret, setCodingHost, codingHost } from './coding/host.ts'
import { RunBudget } from './coding/budget.ts'
import { codingRevision } from './coding/revision.ts'
import { DESKTOP_BROWSER_CDP_PORT, isDesktopEnvironment } from './environment/browser-image.ts'
import { enabledSkillFolders } from './coding/skill-folders.ts'
import { hostSkillsRoot } from './coding/host-skills.ts'
import { OpenDelegations } from './delegation/open.ts'
import { watchCardTurn } from './kanban/watch.ts'
import { refreshSessionAgent } from './gateway/session-agent.ts'
import { ModelProvidersApi, type ModelProviderServices } from './model-providers/routes.ts'
import { SideModelApi, type SideModelSettings } from './model-providers/side-model.ts'
import { ExternalRunRecorder } from './coding/service.ts'
import { isBotAgent } from './agent-kind.ts'
import { browserCaller, resolveProgram, systemDetectDeps } from './coding/host-target.ts'
import { webAddress } from './sandbox/browser-input.ts'
import { startDirect, type DirectDeps } from './coding/direct.ts'
import { BrainChildren } from './coding/brain-children.ts'
import { DelegationRefusal } from './delegation/targets.ts'
import { brainRoute, CHAT_BRAINS, chatBrain, type Brains } from './coding/chat-brain.ts'
import { Rooms } from './coding/room.ts'
import { agentNotesText } from './mount-agent-notes.ts'
import { pausedBotName } from './bot-records.ts'
import { RoomDirect } from './room-direct.ts'
import { CodingToolsApi } from './coding/routes.ts'
import { CustomAgents } from './coding/custom-agents.ts'
import type { AcpConfiner } from './coding/acp-confine.ts'
import { HarnessApi } from './coding/harness-routes.ts'
import { ChannelBotChats } from './channels/bot-chat.ts'
import { CodingSettings, effectivePreferred, outsideDefault, toolBrain } from './coding/settings.ts'
import { hasChosen, runsOutside, SelfContained, type OutsideDefault } from './self-contained.ts'
import { signInRegistry } from './coding/sign-in.ts'
import { CodexSignIn } from './coding/codex-signin.ts'
import { ClaudeSignIn } from './claude-code/signin.ts'
import { AgentImportApi } from './agent-import/routes.ts'
import { DEFAULT_IMPORT_HOSTS } from './agent-import/fetch.ts'
import { LibrarySourcesApi } from './agent-import/library.ts'
import { BuiltinLibraryApi } from './agent-import/builtin-library.ts'
import { ConnectWatcher } from './app-connect-watcher.ts'
import { BROWSER_PROBE_COMMAND, browserMode, browserPorts, normalizeBrowserDefault, type BrowserMode, type BrowserSandbox } from './mount-browser.ts'
import { PendingFunctionCalls } from './pending-function-calls.ts'
import type { DelegatePresets } from './delegate/presets.ts'
import { setDelegateRuntimeHost } from './delegate/host.ts'
import { operationsRoutes } from './ops/routes.ts'
import { Operations } from './ops/service.ts'
import { SessionFiles } from './ops/session-files.ts'
import { ScheduleApi } from './schedules.ts'
import { CommandsApi, type CommandService, type CommandTarget } from './commands.ts'
import { toolImageSource } from './files/tool-images.ts'
import { openAttached, type AttachmentsPort } from './files/attached.ts'
import { AttachmentIngest, type AttachedFiles } from './files/ingest.ts'
import { FilesApi, uploadedFileSource } from './files/api.ts'
import type { FileSource } from './files/content.ts'
import { WatchHub } from './files/watch.ts'
import { SkillsApi, type SkillTarget } from './skills.ts'
import { SessionRegistry, type SessionListener } from './session-registry.ts'
import { type ProjectionBase } from './history/projector.ts'
import type { SessionHistory } from './history/session-history.ts'
import { configOf } from './session-resource.ts'
import type { ArtifactS3Config } from './artifacts.ts'
import { ChangesApi } from './history/changes-api.ts'
import { hasOpenWork } from './delegation/busy.ts'
import { ChangesRecorder } from './history/changes-recorder.ts'
import type { Shadow } from './history/changes-shadow.ts'
import { sandboxShadow, type SandboxTarget } from './history/sandbox-changes.ts'
import { hostShadow, hostStore } from './history/host-shadow.ts'
import { JobsApi } from './jobs.ts'
import { renderOfficePdf, type SessionFile } from './render/office-api.ts'
import { directorySegment, runsOnHost } from './environment/local.ts'
import { DEFAULT_ALLOWED_MEDIA_TYPES } from './files/config.ts'
import { stagingKey, type FileStore } from './files/file-store.ts'
import { callServer } from './mcp-servers.ts'
import { readRuntimeInfo } from './environment/runtime-info.ts'
import { type SdkEnvironment } from './environment/environment-compat.ts'
import type { SandboxProvider } from './sandbox/contract.ts'
import type { SandboxRegistry } from './sandbox/registry.ts'
import type { EnvironmentRecord, EnvironmentTemplate, EnvironmentTemplateConfig } from './environment-types.ts'
import type { SessionEvent } from '@deepseek-ai/dsh-session'
import { StoreUnavailableError, guardStore, type SessionIndexRow, type Store } from './store/store.ts'
import { CONTINUE_AFTER_RESTART } from './recovery.ts'
import type { CreateSessionParams, OAIAgent, OAIAgentSession, OAIEnvironmentConfig, OAIInputEvent, OAIProject, OAIRequiredAction, OAITurn, SessionStatus, UpdateSessionParams } from './types.ts'
import { requireAnyRole } from './auth/authenticator.ts'
import { screenSocketHandler } from './gateway/screen-socket.ts'
import { refuseUpgrade } from './gateway/upgrade.ts'
import { viewSocketHandler } from './computers/view-socket.ts'
import { ScreenRoutes } from './gateway/screen.ts'
import { watchAgents } from './screen/host-switch.ts'
import { agentryTools, type AgentryCall } from './coding/agentry-tools.ts'
import type { AuthResult, Authenticator, OwnerId, Principal } from './auth/authenticator.ts'
import type { GatewayHost } from './gateway/host.ts'
import { AgentRoutes } from './gateway/agents.ts'
import { ToolRoutes } from './gateway/tools.ts'
import { SandboxToolCache } from './sandbox-tool-cache.ts'
import { BotRoutes } from './gateway/bots.ts'
import { BotComputers, type ComputerServices } from './bot-computer.ts'
import { BotDepartmentRoutes } from './gateway/bot-departments.ts'
import { RoomRoutes } from './gateway/rooms.ts'
import { ChannelRoutes } from './gateway/channel-routes.ts'
import { VaultRoutes, VaultSourceRoutes } from './gateway/vault.ts'
import { Bitwarden } from './secrets/bitwarden.ts'
import { UsageRoutes } from './gateway/usage.ts'
import { FeatureRoutes } from './gateway/features.ts'
import { ServerDescriptorRoutes } from './gateway/server-descriptor.ts'
import { DeviceRoutes } from './devices/devices.ts'
import { ALL_FEATURES, type Features } from './features.ts'
import { ProblemsService } from './usage/problems.ts'
import { AgentsApiRequestError } from './errors.ts'
import { ReplayRecorder } from './replay/recorder.ts'
import { ReplayRoutes } from './gateway/replays.ts'
import { ApprovalLevels } from './gateway/approval-levels.ts'
import { textFromContent, toOAIUsage } from './input.ts'
import { PublishService } from './publish/service.ts'
import { PublishedRoutes } from './gateway/published.ts'
import { LONG_ANSWER_S, Notifier, brief } from './notify/service.ts'
import { PushSender } from './notify/push.ts'
import { NotificationRoutes } from './gateway/notifications.ts'
import { UsageLimitError, UsageService } from './usage/service.ts'
import { loadCatalogPrice } from './usage/catalog-price.ts'
import { MachineRoutes } from './gateway/machines.ts'
import { secretsInSandbox } from './secrets/vault-session.ts'
import { isKeptWithoutSecrets } from './coding/own-sandbox.ts'
import type { AgentSetupHost } from './agent-setup.ts'
import { Vault } from './secrets/vault.ts'
import { builtinAgent, builtinAgents } from './builtin-agents.ts'
import { isRoomChatSession, RoomTurns, type RoomTurnsLike } from './room-turns.ts'
import { LearningApi } from './gateway/learning.ts'
import { armLearnSession } from './mount-learn-tool.ts'
import { ProjectRoutes } from './gateway/projects.ts'
import { ProjectContext, type ProjectChat } from './project-context.ts'
import { ProjectFiles } from './project-files.ts'
import { AppToolRoutes } from './gateway/app-tools.ts'
import { McpServerRoutes } from './gateway/mcp-servers.ts'
import { addonRoutes } from './gateway/addons.ts'
import { sandboxServiceRoutes } from './gateway/sandbox-services.ts'
import { computerRoutes } from './gateway/computers.ts'
import { voiceRoutes } from './gateway/voice.ts'
import { inboxRoutes } from './gateway/inbox.ts'
import { Personal } from './personal.ts'
import { Voice } from './voice/voice.ts'
import { Computers, linkAddress } from './computers/computers.ts'
import { DirectComputers } from './computers/direct.ts'
import { LOCAL_OWNER as LOCAL } from './local/bootstrap.ts'
import { MoveIn } from './move/in.ts'
import { MoveOut } from './move/out.ts'
import type { LogStore } from './move/records.ts'
import { moveRoutes } from './move/routes.ts'
import { ComputerLink, fromDevice } from './computers/link.ts'
import { OWN_MODELS, OwnModels } from './computers/models.ts'
import { Addons } from './addons/addons.ts'
import { runAddonStep, runToolStep } from './workflows/addon.ts'
import { WorkflowFiles, type WorkflowFile } from './workflows/files.ts'
import { KanbanRoutes } from './gateway/kanban.ts'
import type { Call } from './on-demand-tools.ts'
import { handleMcp } from './workflows/mcp.ts'
import { Readable } from 'node:stream'
import { KanbanDispatcher, type CardSession } from './kanban/dispatcher.ts'
import { kanbanLock } from './kanban/lock.ts'
import { lookUpModel } from './gateway/util.ts'
import { WorkflowRoutes } from './gateway/workflows.ts'
import { runDecision } from './workflows/decisions.ts'
import { runAgentStep, runLlmStep, type AgentStepDeps } from './workflows/executors.ts'
import { runCodeStep, type CodeStepDeps } from './workflows/code.ts'
import { createRunner, runImagesFromEnv } from './throwaway.ts'
import { runAppStep } from './workflows/app.ts'
import { composioActions, type AppActions } from './workflows/app-actions.ts'
import { runHttpStep } from './workflows/http.ts'
import { WorkflowRunner } from './workflows/runner.ts'
import type { KanbanCard } from './kanban/card.ts'
import { ADAPTERS } from './coding/adapter.ts'
import { sandboxAdapter } from './coding/acp-sandbox.ts'
import { cardChatMetadata } from './kanban/card-chat.ts'
import type { CodingCardDeps } from './kanban/coding.ts'
import { kanbanCodingDeps } from './gateway/kanban-coding.ts'
import { SessionCreate } from './gateway/session-create.ts'
import { SessionRoutes } from './gateway/sessions.ts'
import { SessionEvents } from './gateway/session-events.ts'
import { SessionSetup } from './gateway/session-setup.ts'
import { EnvironmentRoutes } from './gateway/environments.ts'
import { SnapshotRoutes } from './gateway/snapshots.ts'
import { TerminalRoutes } from './gateway/terminals.ts'
import { BrowserRoutes } from './gateway/browser.ts'
import { EnvironmentFileRoutes } from './gateway/environment-files.ts'
import { ArtifactRoutes } from './gateway/artifacts.ts'
import { SubagentRoutes } from './gateway/subagents.ts'
export type { Route, GatewayOptions, ProvisionedSession, QueuedFirstMessage } from './gateway/types.ts'
import { type Route, type GatewayOptions, type SetupJob } from './gateway/types.ts'

/** A handler class that exists only while its feature is on; its routes are filtered out otherwise, so this never throws in a served request. */
function need<T>(value: T | undefined): T {
  if (value === undefined) throw new Error('feature is off')
  return value
}

/** One tool call of a workflow; longer than a test, since tools may work for a while. */
const WORKFLOW_TOOL_TIMEOUT_MS = 300_000

const METHODS = new Set(['GET', 'POST', 'PUT', 'PATCH', 'DELETE'])

/**
 * Request dispatcher registered on `ctx.webServer`.
 *
 * Every agent, template, environment, and session read and write is scoped
 * to the authenticated owner; another owner's record answers 404. Until a
 * store is attached, and after a store call rejects, routes answer 503
 * `store_unavailable`.
 */
export class AgentsGateway {
  readonly liveWords: LiveWords
  private readonly handles = new Map<string, AgentHandle>()
  private readonly pendingBySession = new Map<string, PendingFunctionCalls>()
  /** Tail of each session's status writes, so writes land in the order the statuses were produced. */
  private readonly statusWrites = new Map<string, Promise<void>>()
  /** Resumes in flight, so two requests do not resume one session twice. */
  private readonly resuming = new Map<string, Promise<void>>()
  /** Agent setups still running after their create request was answered, by session id. */
  private readonly setups = new Map<string, SetupJob>()
  /** Sessions whose background setup failed in this process, with the text shown for it. */
  private readonly setupFailures = new Map<string, string>()
  private readonly sandboxes: SandboxRegistry
  private readonly mayRunHere: (owner: OwnerId) => boolean
  private readonly sandboxPresets: SandboxPresets | undefined
  private readonly sandboxServices: import('./sandbox/services.ts').SandboxServices | undefined
  private readonly delegatePresets: DelegatePresets | undefined
  private readonly runtimeInfoPath: string | undefined
  private readonly workspacesRoot: string
  private readonly history: SessionHistory
  private readonly approvals: ApprovalBridge
  private readonly schedule: () => ScheduleService | undefined
  private readonly officeRender: Parameters<typeof renderOfficePdf>[0]
  /** Per-turn changes of sandbox chats (DSH's recorder cannot see inside a sandbox). */
  private readonly changes: ChangesRecorder
  /** Where the copies of chats on this machine lie; unset: they are not recorded. */
  private readonly undoDir: string | undefined
  private readonly artifacts: ArtifactS3Config | undefined
  private readonly keptFiles: KeptFiles
  private readonly routes: Route[]
  /** Agentry built-in skills. */
  private readonly builtinSkills: () => readonly BuiltinSkill[]
  /** Installed-skills folder. */
  private readonly skillsRoot: string
  private readonly skillInstallApi: SkillInstallApi
  /** Deliverables per session, reused until the session changes. */
  private readonly terminals = new TerminalHub()
  private readonly hostTerminals = new HostTerminalHub()
  private readonly browserLive: BrowserLiveHub
  private readonly startBrowserRelay: (envd: EnvdClient, port: number, intervalMs: number, recordingsDir?: string) => RelayProcess
  /** Browser recordings (`browser_recording_*` tools), stopped at turn end. */
  readonly browserRecorder: BrowserRecorder
  private readonly deliverablesCache = new DeliverablesCache<DeliverableEntry>(500)
  /** Smaller than the deliverables cache: an entry holds each app's HTML. */
  private readonly appsCache = new DeliverablesCache<ShownApp>(100)
  private readonly watchHub = new WatchHub()
  private readonly skillsGithub: GithubDeps | undefined
  private readonly composioRelay: ComposioRelay | undefined
  private readonly toolsConfig: ToolsConfig
  private readonly composio: { serverLabel: string; approvalVerbs: readonly string[]; approvalSlugs: readonly string[]; mcpUrl?: string }
  private readonly ownerSecrets: OwnerSecrets
  private readonly computers: Computers
  private readonly computerLink: ComputerLink
  /** What desktop apps share with this server itself: local models and folders. */
  readonly directComputers: DirectComputers
  /** The local models among it, as a DSH provider; mounted by `index.ts`. */
  readonly ownModels: OwnModels
  /** Bots that go from this computer to a server, and bots that come here. */
  private readonly moveOut: MoveOut | undefined
  private readonly moveIn: MoveIn | undefined
  private readonly vault: Vault
  /** Whether a chat's own sandbox gets no Vault secrets, so that a coding agent may run there (`coding/own-sandbox.ts`). */
  private readonly isWithoutSecrets: NonNullable<AgentSetupHost['isWithoutSecrets']>
  private readonly vaultRoutes: VaultRoutes
  private readonly vaultSourceRoutes: VaultSourceRoutes
  private readonly usage: UsageService
  private readonly problems: ProblemsService
  /** Messages the owner first through their paired channel accounts. */
  readonly notifier: Notifier
  /** Sites published with `publish_site`. */
  private readonly publish: PublishService
  private readonly publishedRoutes: PublishedRoutes
  /** Screen recordings of a bot's desktop turns. */
  private readonly replays: ReplayRecorder
  readonly approvalLevels: ApprovalLevels
  /** Only built when the `bots` feature is on; routes that use it are left out otherwise. */
  private readonly replayRoutes: ReplayRoutes | undefined
  private readonly notificationRoutes: NotificationRoutes
  private readonly usageRoutes: UsageRoutes
  private readonly features: Features
  /** Providers whose models are whole agents running outside Agentry (`runs_on`). */
  private readonly outside: SelfContained
  private readonly chatBrains = new Set<string>()
  private readonly brainChildren = new BrainChildren()
  private readonly outdated = new Map<string, () => Promise<boolean>>()
  private readonly rooms: Rooms
  private readonly chatSearch: ChatSearch | undefined
  /** Offers the agents that can answer inside a chat to the plugin `dsh-cli-agents`. */
  readonly attachBrains: (brains: Brains) => () => void
  private readonly featureRoutes: FeatureRoutes
  readonly screenRoutes: ScreenRoutes
  private readonly serverRoutes: ServerDescriptorRoutes
  private readonly deviceRoutes: DeviceRoutes | undefined
  private readonly machineRoutes: MachineRoutes
  /** Waits for an app connection the user was asked to finish, then tells the chat (`apps_connect`). */
  private readonly connectWatcher = new ConnectWatcher()
  private readonly browserDefault: BrowserMode
  private readonly sandboxHasBrowser: (envd: EnvdClient) => Promise<boolean>
  /** Auto-mode probe results by sandbox id; forgotten when the sandbox is reset or deleted. */
  private readonly browserProbes = new Map<string, Promise<boolean>>()
  private readonly browserBridgePath: string | undefined
  /** The tools sandboxes gave a chat the last time the browser and desktop servers were mounted. */
  private readonly sandboxTools: SandboxToolCache
  /** Refresh hooks of live sessions' Agentry skill providers, by owner. */
  readonly skillInvalidations = new SkillInvalidations()
  readonly projectFiles: ProjectFiles
  readonly projectContext: ProjectContext
  /** Commands Agentry exposes; `undefined` exposes all. */
  private readonly commandsAllow: ReadonlySet<string> | undefined
  private readonly commandsApi: CommandsApi
  /** The owner's Library sources (routes and the `library_*` tools). */
  private readonly libraryApi: LibrarySourcesApi
  /** The built-in Library (route and the `library_*` tools). */
  private readonly builtinLibraryApi: BuiltinLibraryApi
  private readonly ingest: AttachmentIngest
  /** Where uploaded bytes are read from (also used to copy template `file_id` files). */
  private fileSources: FileSource[] = []
  private readonly commands: () => CommandService | undefined
  /** Sessions with a command executing, so a second one is refused instead of interleaving. */
  private readonly commandsRunning = new Set<string>()
  private readonly agentRoutes: AgentRoutes
  private readonly toolRoutes: ToolRoutes
  /** Only built when the `bots` feature is on; routes that use it are left out otherwise. */
  private readonly botRoutes: BotRoutes | undefined
  /** Only built when the `bots` feature is on; routes that use it are left out otherwise. */
  private readonly botDepartmentRoutes: BotDepartmentRoutes | undefined
  /** Only built when the `bots` feature is on; routes that use it are left out otherwise. */
  private readonly roomRoutes: RoomRoutes | undefined
  private readonly channelRoutes: ChannelRoutes
  /** Only built when the `bots` feature is on. */
  private readonly roomTurns: RoomTurnsLike | undefined
  /** Runs of kanban cards given to a coding tool; none without coding tools. */
  private kanbanCoding: CodingCardDeps | undefined
  /** Only built when the `bots` feature is on. */
  private readonly botComputers: BotComputers | undefined
  private readonly projectRoutes: ProjectRoutes
  private readonly appToolRoutes: AppToolRoutes
  private readonly mcpServerRoutes: McpServerRoutes
  private readonly addons: Addons
  private readonly workflowFiles: WorkflowFiles
  private readonly staging: FileStore | undefined
  private readonly kanbanRoutes: KanbanRoutes
  private readonly workflowRoutes: WorkflowRoutes
  private get appActions(): AppActions {
    return composioActions({ key: owner => this.ownerSecrets.get(owner, COMPOSIO_SECRET), url: this.composio.mcpUrl ?? DEFAULT_COMPOSIO_MCP_URL })
  }
  readonly workflowRunner: WorkflowRunner
  /** Storage, auto-delete, logs, tracing, metrics and health. */
  readonly ops: Operations
  private readonly kanbanDispatcher: KanbanDispatcher
  private readonly sessionCreate: SessionCreate
  private readonly sessionRoutes: SessionRoutes
  private readonly sessionEvents: SessionEvents
  private readonly sessionSetup: SessionSetup
  private readonly environmentRoutes: EnvironmentRoutes
  private readonly snapshotRoutes: SnapshotRoutes
  private readonly terminalRoutes: TerminalRoutes
  private readonly browserRoutes: BrowserRoutes
  private readonly environmentFileRoutes: EnvironmentFileRoutes
  private readonly artifactRoutes: ArtifactRoutes
  private readonly subagentRoutes: SubagentRoutes
  private roomDirect: RoomDirect | undefined
  private readonly codingToolsApi: CodingToolsApi
  private readonly harnessApi: HarnessApi
  /** Stops running Claude sign-ins. */
  readonly disposeClaudeSignIn: () => Promise<void>
  /** Delegated work still running per chat: a bot turn or a kanban card waits for it. */
  readonly openDelegations = new OpenDelegations()
  #store: Store | undefined
  #storeError: string | undefined
  /** Owners whose `owners` row this store already holds. */
  readonly #knownOwners = new Set<OwnerId>()

  /**
   * @param ctx - plugin context with `webServer`, `sessions`, and `agents`.
   * @param authenticator - resolves the caller of every request under the prefix.
   * @param prefix - URL prefix, default `/v1`.
   * @param store - durable records, or `undefined` until `attachStore`.
   * @param sessionRegistry - live session directory.
   * @param options - environment provider and optional workspace and artifact backends.
   */
  constructor(
    private readonly ctx: Context,
    private readonly authenticator: Authenticator,
    private readonly prefix: string,
    store: Store | undefined,
    private readonly sessionRegistry: SessionRegistry,
    options: GatewayOptions,
  ) {
    // eslint-disable-next-line @typescript-eslint/no-this-alias
    const g = this
    this.liveWords = new LiveWords((event) => { this.sessionRegistry.emitEphemeral(event.session_id, event) }, mintEventId)
    this.features = options.features ?? ALL_FEATURES
    this.featureRoutes = new FeatureRoutes(this.features)
    this.screenRoutes = new ScreenRoutes(this.ctx, undefined, () => this.store.opsSettings)
    this.deviceRoutes = options.devices === undefined ? undefined : new DeviceRoutes(options.devices)
    this.serverRoutes = new ServerDescriptorRoutes(options.server, this.features, () => ({ hostFolders: this.sandboxes.get('host') !== undefined, devices: this.deviceRoutes !== undefined }))
    this.outside = new SelfContained(options.selfContainedProviders ?? [], () => { try { return this.ctx.get('llm') as never } catch { return undefined } }, (name) => { try { return this.ctx.get(name) as unknown } catch { return undefined } })
    const host = this.makeHost()
    const botsEnabled = this.features.enabled('bots')
    this.botComputers = !botsEnabled ? undefined : new BotComputers({
      get store() { return g.store },
      provision: (owner, body, metadata) => g.provisionEnvironment(owner, body, undefined, { metadata }),
      get services() { return g.computerServices },
      thisComputer: owner => g.environmentRoutes.ensureDefaultComputer(owner),
      logger: g.ctx.logger,
    })
    this.roomTurns = !botsEnabled ? undefined : options.roomTurns ?? new RoomTurns({
      get store() { return g.store },
      createSession: (owner, params) => g.createIdleSession(owner, params),
      ensureLive: async (sessionId) => {
        const row = await g.store.sessions.get(sessionId, 'any')
        if (row === undefined) throw new Error(`session ${sessionId} not found`)
        await g.ensureLive(row)
      },
      triggerTurn: async (sessionId, text, files = []) => g.triggerTurn(sessionId, text, files.length === 0 ? undefined : await g.attachToChat(sessionId, files)),
      steerTurn: async (sessionId, text, files) => g.sessionEvents.steerTurn(sessionId, text, files.length === 0 ? undefined : await g.attachToChat(sessionId, files)),
      get defaultModel() { return String(g.ctx.agentDefaultModel.currentSelection().model) },
      botEnvironment: (owner, botId, roomId) => g.botComputers?.environmentFor(owner, botId, roomId) ?? Promise.resolve(undefined),
      botDirectory: (owner, botId, environmentId) => g.botComputers?.directoryFor(owner, botId, environmentId) ?? Promise.resolve(undefined),
      workspaceOf: async (sessionId) => g.sessionRegistry.get(sessionId)?.workspace ?? await g.history.workspace(sessionId),
      cancelTurn: (sessionId) => { g.handles.get(sessionId)?.agent.cancel({ kind: 'user' }, { keepInbox: true }) },
      retargetSession: async (owner, sessionId, model) => {
        const row = await g.store.sessions.get(sessionId, owner)
        if (row !== undefined) await g.sessionRoutes.changeSettings(row, owner, { agent: { model } })
      },
      direct: (owner, room, message) => g.roomDirect?.handle(owner, room, message) ?? Promise.resolve(undefined),
      refreshSession: async (owner, sessionId) => {
        await g.sessionRoutes.stopLiveAgent(sessionId)
        g.sessionRegistry.unload(sessionId)
        await refreshSessionAgent(g.store, owner, sessionId)
      },
      settleBrain: (owner, sessionId) => g.settleBotBrain(owner, sessionId),
      subscribe: (sessionId, listener) => g.sessionRegistry.subscribe(sessionId, listener as never),
      openDelegations: g.openDelegations,
      stopCodingRun: async (owner, sessionId, runId) => { await g.kanbanCoding?.stop(owner, sessionId, runId) },
      // The agent is working or a result has just woken it (a waking delivery sets `running` at once).
      settling: (sessionId) => {
        const agent = g.handles.get(sessionId)?.agent as { status?: string } | undefined
        return agent !== undefined && agent.status !== 'idle'
      },
      whenQuiet: async (sessionId) => { await (g.handles.get(sessionId)?.agent as { whenIdle?: () => Promise<void> } | undefined)?.whenIdle?.() },
      logger: g.ctx.logger,
    })
    this.agentRoutes = new AgentRoutes(host)
    this.toolRoutes = new ToolRoutes(host)
    const botsOn = this.features.enabled('bots')
    this.botRoutes = botsOn ? new BotRoutes(host, (owner, botId) => this.roomTurns?.forgetBot?.(owner, botId) ?? Promise.resolve(), async owner => {
      try {
        return (await new CodingSettings(this.ownerSecrets).read(owner)).default_brain ?? undefined
      } catch {
        return undefined
      }
    }) : undefined
    this.botDepartmentRoutes = botsOn ? new BotDepartmentRoutes(host) : undefined
    this.roomRoutes = botsOn ? new RoomRoutes(host, this.roomTurns!, (owner, sessionId) => this.sessionRoutes.discardSession(owner, sessionId)) : undefined
    const channelVault = new ChannelConfigVault(options.secretsKey, () => this.store.channelConfigs)
    this.channelRoutes = new ChannelRoutes(host, options.channels ?? { enabled: false, adapters: {} }, channelVault, options.restartChannelRuntime ?? (async () => undefined), options.channelHealth, options.publicWebhooks ?? true)
    this.projectRoutes = new ProjectRoutes(host)
    this.appToolRoutes = new AppToolRoutes(host)
    this.mcpServerRoutes = new McpServerRoutes(host)
    this.addons = new Addons({
      store: () => g.store,
      reservedLabels: () => [g.composio.serverLabel.toLowerCase()],
      evict: async (agents) => { for (const agent of agents) await g.delegatePresets?.evictAgent(agent.id) },
    })
    const staging = this.staging = options.files?.staging
    this.workflowFiles = new WorkflowFiles({
      store: () => g.store,
      kept: () => g.keptFiles,
      limits: options.files?.limits ?? { maxFileBytes: 25 * 1024 * 1024, allowedMediaTypes: DEFAULT_ALLOWED_MEDIA_TYPES },
      ...(staging === undefined ? {} : {
        uploaded: async (owner: OwnerId, id: string) => {
          const [row] = await g.ingest.validate(owner, [id])
          const key = stagingKey(directorySegment(owner, 'owner'), id)
          const data = await staging.get(key)
          await g.store.files.deleteStaged(id, owner)
          await staging.delete(key)
          return { name: row!.name, media_type: row!.mediaType, data }
        },
      }),
    })
    this.kanbanDispatcher = new KanbanDispatcher({
      get store() { return g.store },
      lock: kanbanLock,
      startCardSession: (owner, card, prompt) => g.startCardSession(owner, card, prompt),
      isLive: sessionId => g.handles.has(sessionId),
      isQuiet: (sessionId) => {
        const status = g.sessionRegistry.get(sessionId)?.projector.status
        return status !== 'in_progress' && status !== 'requires_action' && !g.openDelegations.isOpen(sessionId)
      },
      watchSession: sessionId => g.watchCardSession(sessionId),
      get coding() { return g.kanbanCoding },
      discardCardSession: (owner, sessionId) => g.sessionRoutes.discardSession(owner, sessionId),
      logger: g.ctx.logger,
    })
    this.workflowRunner = new WorkflowRunner({
      store: () => g.store,
      ...(options.workflow === undefined ? {} : { maxConcurrentSteps: options.workflow.maxConcurrentSteps, maxStepsPerRun: options.workflow.maxStepsPerRun }),
      executeAgentStep: step => runAgentStep({ ...g.workflowAgentDeps(), ...(options.workflow === undefined ? {} : { timeoutMs: options.workflow.stepTimeoutMs }) }, step),
      executeLlmStep: async (step) => {
        // A model call outside a chat still starts only under the owner's spending limits.
        await g.usage.assertCanStart({ owner: step.owner, agentId: null, botId: null })
        return runLlmStep({
          stream: options => g.ctx.llm.stream(options as never),
          record: ({ provider, model, usage }) => {
            const tokens = toOAIUsage(usage)!
            return g.usage.recordTurn({
              owner: step.owner, sessionId: `workflow:${step.workflow.id}`, turnId: step.stepId, agentId: null, botId: null, provider, model, source: 'workflow',
              usage: { input: tokens.input_tokens, cached: tokens.input_tokens_details.cached_tokens, output: tokens.output_tokens, reasoning: tokens.output_tokens_details.reasoning_tokens },
            }).catch((error: unknown) => { g.ctx.logger.warn(`workflow step ${step.stepId} usage: ${String(error)}`) })
          },
          provider: async (model, fallback) => {
            const refusal = g.outside.refusal({ name: model, model }, 'workflow')
            if (refusal !== undefined) throw refusal
            return (await lookUpModel(g.ctx, model, fallback)).provider
          },
          kind: async model => (await g.store.modelKinds.all())[model] ?? 'chat',
          decide: args => runDecision({ fetch, connection: provider => g.modelProviders.connection(provider) }, args),
          defaults: () => {
            const { provider, model } = g.ctx.agentDefaultModel.currentSelection()
            return { provider: String(provider), model: String(model) }
          },
          ...(options.workflow === undefined ? {} : { timeoutMs: options.workflow.stepTimeoutMs }),
        }, step)
      },
      executeCodeStep: step => runCodeStep({ run: (...args) => g.runWorkflowCode(...args) }, step),
      executeAppStep: step => runAppStep({ call: (...args) => g.appActions.call(...args) }, step),
      executeAddonStep: step => runAddonStep({ addon: (owner, id) => g.store.addons.get(owner, id), file: (owner, file) => g.workflowFiles.read(owner, file) }, step),
      executeToolStep: step => runToolStep({
        server: (owner, id) => g.store.mcpServers.get(owner, id),
        call: (owner, server, tool, args) => callServer(g.vault, owner, server, tool, args, g.mayRunHere(owner), undefined, WORKFLOW_TOOL_TIMEOUT_MS),
      }, step),
      executeHttpStep: step => runHttpStep({ secret: async (owner, name) => (await g.vault.all(owner)).find(secret => secret.name === name)?.value }, step),
      notify: (owner, item) => g.notifier.notify(owner, { kind: 'workflow', buttons: [], ...item }),
      get logger() { return g.ctx.logger },
    })
    this.workflowRoutes = new WorkflowRoutes(host, this.workflowRunner, { publicUrl: options.publicUrl, prefix: this.prefix }, {
      search: (...args) => g.appActions.search(...args),
      call: (...args) => g.appActions.call(...args),
    }, this.workflowFiles)
    this.kanbanRoutes = new KanbanRoutes(host, owner => this.kanbanDispatcher.tick(owner), { tools: () => codingHost()?.tools ?? [], stop: async (owner, sessionId, runId) => { await this.kanbanCoding?.stop(owner, sessionId, runId) } }, sessionId => this.sessionRegistry.get(sessionId)?.projector.status === 'requires_action')
    this.sessionCreate = new SessionCreate(host)
    this.sessionRoutes = new SessionRoutes(host)
    this.sessionEvents = new SessionEvents(host)
    this.sessionSetup = new SessionSetup(host)
    this.environmentRoutes = new EnvironmentRoutes(host)
    this.snapshotRoutes = new SnapshotRoutes(host)
    this.terminalRoutes = new TerminalRoutes(host)
    this.browserRoutes = new BrowserRoutes(host)
    this.environmentFileRoutes = new EnvironmentFileRoutes(host)
    this.artifactRoutes = new ArtifactRoutes(host)
    this.subagentRoutes = new SubagentRoutes(host)
    if (store !== undefined) this.attachStore(store)
    this.sandboxes = options.sandboxes
    this.sandboxPresets = options.sandboxPresets
    this.sandboxServices = options.sandboxServices
    this.delegatePresets = options.delegatePresets
    setDelegateRuntimeHost({ applySetup: (agentCtx, config) => this.applyDelegateSetup(agentCtx, config) })
    this.runtimeInfoPath = options.runtimeInfoPath
    this.workspacesRoot = options.workspacesRoot
    this.hasRooms = options.devices === undefined
    const atOnce = Number(process.env['AGENTRY_BRAINS_AT_ONCE'])
    this.projectFiles = new ProjectFiles(options.workspacesRoot)
    this.projectContext = new ProjectContext({
      store: () => this.store, files: this.projectFiles, warn: message => { this.ctx.logger.warn(message) },
      sandbox: owner => (this.sandboxes.get('sandbox') as Partial<AgentrySandboxProvider> | undefined)?.api?.(owner),
    })
    this.rooms = options.brainRooms ?? new Rooms({ workspacesRoot: options.workspacesRoot, ...(Number.isInteger(atOnce) && atOnce > 0 ? { atOnce } : {}) })
    this.history = options.history
    this.approvals = options.approvals
    this.schedule = options.schedule
    this.artifacts = options.artifacts
    this.keptFiles = options.artifacts === undefined ? folderKeptFiles(join(options.workspacesRoot, '.kept')) : s3KeptFiles(options.artifacts)
    const { sessionSearch } = options
    this.chatSearch = sessionSearch === undefined ? undefined : new ChatSearch({
      index: sessionSearch, store: () => this.store,
      roomTitles: async owner => new Map((await listRooms(this.store, owner)).flatMap(room => room.name == null ? [] : [[room.id, room.name] as const])),
    })
    this.ops = new Operations({
      store: () => this.store,
      attached: () => this.#store,
      files: new SessionFiles({ logs: () => options.sessionLogs?.(), workspacesRoot: options.workspacesRoot, ...((options.skillsRoot ?? '') === '' ? {} : { brainSkills: hostSkillsRoot(options.skillsRoot!) }), ...(options.undoDir === undefined ? {} : { undoDir: options.undoDir }), warn: message => this.ctx.logger.warn(message) }),
      keptRoot: options.artifacts === undefined ? join(options.workspacesRoot, '.kept') : undefined,
      workspacesRoot: options.workspacesRoot,
      scheduledSessions: async () => new Set((await this.schedule()?.catalog() ?? []).flatMap(entry => ['sessionId' in entry.target ? String(entry.target.sessionId) : '', ...entry.involvedSessionIds.map(String)])),
      isBusy: sessionId => this.chatWorks(sessionId),
      ...(options.undoDir === undefined ? {} : { undoDir: options.undoDir }),
      discard: (owner, sessionId) => this.discardSession(owner, sessionId),
      logs: options.logs,
      sandboxServices: this.sandboxServices,
      activity: () => this.sessionRegistry.activity(),
      secretsKey: options.secretsKey,
      version: options.server?.version ?? '',
      info: message => this.ctx.logger.info(message),
      warn: message => this.ctx.logger.warn(message),
    })
    const scheduleApi = new ScheduleApi({
      schedule: options.schedule,
      store: () => this.store,
      createSession: (owner, params) => this.createIdleSession(owner, params),
      discardSession: (owner, sessionId) => this.discardSession(owner, sessionId),
      notify: { flags: owner => this.notifier.taskFlags(owner), set: (owner, taskId, on) => this.notifier.setTaskFlag(owner, taskId, on) },
      warn: message => this.ctx.logger.warn(message),
    })
    this.builtinSkills = options.builtinSkills ?? (() => [])
    this.skillsRoot = options.skillsRoot ?? ''
    this.skillsGithub = options.skillsGithub
    this.composioRelay = options.composioRelay
    this.toolsConfig = options.tools ?? resolveToolsConfig()
    this.composio = options.composio ?? { serverLabel: 'composio', approvalVerbs: DEFAULT_APPROVAL_VERBS, approvalSlugs: [] }
    this.browserDefault = normalizeBrowserDefault(options.browserDefault)
    this.sandboxHasBrowser = options.sandboxHasBrowser ?? (async (envd) => {
      try {
        return (await runInEnvd(envd, 'agent', BROWSER_PROBE_COMMAND, { timeoutMs: 5_000 })).code === 0
      } catch {
        throw new Error('browser probe failed')
      }
    })
    this.browserBridgePath = options.browserBridgePath
    this.sandboxTools = new SandboxToolCache(options.sandboxToolsFile, message => { this.ctx.logger.warn(message) })
    this.browserLive = new BrowserLiveHub({ minIntervalMs: Math.round(1000 / Math.min(15, Math.max(1, options.browserLiveFps ?? 10))) })
    this.browserRecorder = new BrowserRecorder(this.browserLive, { log: (message) => { this.ctx.logger.info(message) } })
    this.startBrowserRelay = options.startBrowserRelay ?? startRelay
    this.skillInstallApi = new SkillInstallApi(this.installDeps(), options.skillsGithub, () => this.sandboxes.get('host') === undefined ? undefined : new ComputerSkills())
    const learningApi = new LearningApi({ store: () => this.store, installDeps: () => this.installDeps(), available: options.learningAvailable ?? (() => false),
      ...(options.learningLimits === undefined ? {} : { limits: options.learningLimits }),
      startLearn: options.learningStart ?? (async (owner, agentId, prompt) => {
        const session = await this.createIdleSession(owner, { agent_id: agentId, metadata: { learn: 'true' } })
        armLearnSession(session.id)
        void this.triggerTurn(session.id, prompt).catch((error: unknown) => { this.ctx.logger.warn(`agents-api: /learn chat ${session.id} did not start: ${errorMessage(error)}`) })
        return session.id
      }),
    })
    this.ownerSecrets = new OwnerSecrets({ key: options.secretsKey, store: () => this.store, warn: message => this.ctx.logger.warn(message) })
    this.computers = new Computers(this.sandboxServices, fetch, linkAddress(options.linkUrl ?? options.publicUrl))
    this.directComputers = new DirectComputers({
      file: options.computersFile, changed: () => { this.ownModels.refresh() },
      who: async (req) => { const auth = requireAnyRole(await authenticator.authenticate(req), ['agentry-user', 'agentry-admin']); return auth.ok ? auth.principal.owner : undefined },
    })
    const { movesDir } = options
    if (movesDir !== undefined) {
      const shared = {
        store: () => this.store, logs: () => options.sessionLogs?.() as unknown as LogStore | undefined, attachments: () => options.attachments?.(), schedule: options.schedule,
        workspacesRoot: options.workspacesRoot, skillsRoot: options.skillsRoot ?? '',
      }
      // Only a person's own computer is moved away from.
      if (options.devices !== undefined) this.moveOut = new MoveOut({
        ...shared, file: join(movesDir, 'out.json'), name: hostname(), notifyFlags: owner => this.notifier.taskFlags(owner),
        running: () => { const { running, waiting } = this.sessionRegistry.activity(); return running + waiting },
      })
      this.moveIn = new MoveIn({
        ...shared, dir: movesDir, reservedSkills: () => this.installDeps().reserved(), defaultModel: () => this.defaultModelName(),
        notify: (owner, id) => this.notifier.setTaskFlag(owner, id, true),
        missingModel: async (agent) => {
          if (runsOutside(agent)) return this.outside.check(agent, false).then(() => undefined, () => agent.runs_on ?? agent.brain?.tool ?? undefined)
          if (agent.model === null) return undefined
          return (await lookUpModel(this.ctx, agent.model, '')).known === false ? agent.model : undefined
        },
        discardSession: (owner, id) => this.discardSession(owner, id),
        forgetLogs: ids => this.ops.files.removeLogs(ids),
        changed: owner => { this.installDeps().invalidate(owner) },
      })
    }
    this.ownModels = new OwnModels(this.directComputers, async (sessionId) => {
      let root = sessionId
      for (let parent = this.sessionRegistry.parentOf(root); parent !== undefined; parent = this.sessionRegistry.parentOf(root)) root = parent
      return (await this.store.sessions.ownersOf([root])).get(root)
    }, message => this.ctx.logger.warn(message))
    this.computerLink = new ComputerLink({ authenticator, services: this.sandboxServices, computers: this.computers, secrets: this.ownerSecrets, known: async (owner) => { await this.store.ensureOwner(owner) }, warn: message => this.ctx.logger.warn(message) })
    const bitwarden = new Bitwarden({ secrets: this.ownerSecrets, dir: join(options.workspacesRoot, '.bitwarden') })
    this.vault = new Vault(this.ownerSecrets, async (owner, id) => builtinAgent(id, '') !== undefined || (await this.store.agents.get(owner, id)) !== undefined, bitwarden)
    this.vaultSourceRoutes = new VaultSourceRoutes(bitwarden)
    this.vaultRoutes = new VaultRoutes(this.vault, this.approvals, async (owner, sessionId) => (await this.store.sessions.get(sessionId, owner)) !== undefined)
    this.notifier = new Notifier({
      store: () => this.store,
      approvals: this.approvals,
      ownsSession: async (owner, sessionId) => (await this.store.sessions.get(sessionId, owner)) !== undefined,
      problemAction: async (owner, verb, id) => {
        if (verb === 'dismiss') {
          if (await this.problems.dismiss(owner, id) === undefined) throw new AgentsApiRequestError('That problem is gone.', 404, 'not_found')
          return 'Dismissed.'
        }
        await this.usageRoutes.retryProblem(owner, id)
        return verb === 'run_now' ? 'Started the task.' : 'Trying again.'
      },
      push: options.push ?? new PushSender(join(options.workspacesRoot, '.push'), options.webUrl?.startsWith('https://') === true ? options.webUrl : 'mailto:admin@example.com'),
      ...(options.webUrl === undefined ? {} : { webUrl: options.webUrl }),
      ...(options.clock === undefined ? {} : { now: options.clock }),
      warn: message => this.ctx.logger.warn(message),
    })
    this.notificationRoutes = new NotificationRoutes(this.notifier)
    // A deploy token is the owner's Vault secret of that name, for the agents it is allowed for.
    const publishToken = async (name: string, owner: OwnerId, agentId: string | undefined) => {
      const info = (await this.vault.list(owner)).find(secret => secret.name === name && secret.kind === 'value')
      if (info === undefined || (agentId !== undefined && info.agents !== 'all' && !info.agents.includes(agentId))) return undefined
      return await this.ownerSecrets.get(owner, `vault:${name}`)
    }
    this.publish = new PublishService({
      store: () => this.store,
      netlifyToken: (owner, agentId) => publishToken('NETLIFY_TOKEN', owner, agentId),
      vercelToken: (owner, agentId) => publishToken('VERCEL_TOKEN', owner, agentId),
      ...(options.publicUrl === undefined ? {} : { publicUrl: options.publicUrl }),
      dir: options.publishDir ?? join(options.workspacesRoot, '.published'),
      ...(options.netlify === undefined ? {} : { netlify: options.netlify }),
      ...(options.vercel === undefined ? {} : { vercel: options.vercel }),
      ...(options.clock === undefined ? {} : { now: options.clock }),
      warn: message => this.ctx.logger.warn(message),
    })
    this.publishedRoutes = new PublishedRoutes(this.publish)
    const envdFor = async (owner: OwnerId, environmentId: string): Promise<EnvdClient | undefined> => {
      const record = await this.store.environments.get(owner, environmentId)
      const sandboxId = record?.provider === 'sandbox' ? record.provider_metadata['sandbox_id'] : undefined
      const provider = this.sandboxes.get('sandbox') as Partial<AgentrySandboxProvider> | undefined
      return typeof sandboxId === 'string' && typeof provider?.api === 'function' ? provider.api(owner).envd(sandboxId) : undefined
    }
    this.approvalLevels = new ApprovalLevels({ store: () => this.#store })
    this.replays = new ReplayRecorder({
      store: () => this.store,
      envdFor,
      turnOf: (sessionId) => {
        const state = this.sessionRegistry.get(sessionId)
        const turnId = state?.projector.currentTurnId
        if (state === undefined || turnId === undefined) return undefined
        const text = state.projector.items
          .filter(item => item.type === 'message' && item.role === 'user' && item.source !== 'schedule' && item.turn_id === turnId)
          .map(item => textFromContent((item as { content: unknown }).content).trim()).filter(part => part !== '').join(' ')
        return { turnId, text }
      },
      ...(options.clock === undefined ? {} : { now: options.clock }),
      warn: message => this.ctx.logger.warn(message),
    })
    this.replayRoutes = !this.features.enabled('bots') ? undefined : new ReplayRoutes({ store: () => this.store, recorder: this.replays, envdFor, ...(options.clock === undefined ? {} : { now: options.clock }) })
    this.problems = new ProblemsService({
      raised: (row, actions) => { this.notifier.background(row.owner, this.notifier.problemItem(row, actions)) },
      answered: (info, done) => {
        // Not the chats nobody opened by hand, nor those that answer in Telegram or Slack.
        const { channel, kanban_card: card, source, learn, schedule } = info.metadata
        if (done.seconds < LONG_ANSWER_S || channel !== undefined || card !== undefined || source === 'workflow' || learn !== undefined || schedule !== undefined) return
        this.notifier.background(info.owner, {
          kind: 'finished', key: `finished:${done.turnId}`, title: info.botId === null ? info.metadata['title'] ?? `${info.name} has answered` : `${info.name} has answered`,
          ...(done.result === '' ? {} : { detail: brief(done.result, 200) }), buttons: [], link: info.botId === null ? `/c/${done.sessionId}` : `/bots/${info.botId}`,
        })
      },
      scheduleDone: (info, done) => {
        void this.notifier.taskFlags(info.owner).then((flags) => {
          if (!flags.has(done.taskId)) return
          this.notifier.background(info.owner, {
            kind: 'schedule_done', key: `schedule_done:${done.taskId}:${done.turnId}`, title: `${done.taskTitle ?? 'A scheduled task'} is done`,
            ...(done.result === '' ? {} : { detail: brief(done.result, 300) }), buttons: [], link: info.botId === null ? `/c/${done.sessionId}` : `/bots/${info.botId}`,
          })
        }).catch(() => undefined)
      },
      store: () => this.store,
      ...(options.clock === undefined ? {} : { now: options.clock }),
      ...(options.stallMinutes === undefined ? {} : { stallMinutes: options.stallMinutes }),
      liveStatus: sessionId => this.sessionRegistry.get(sessionId)?.projector.status,
      pendingCount: sessionId => this.approvals.pending(sessionId).length,
      taskTitle: async (taskId) => (await this.schedule()?.catalog())?.find(entry => String(entry.id) === taskId)?.title,
      warn: message => this.ctx.logger.warn(message),
    })
    this.usage = new UsageService({
      features: this.features,
      store: () => this.store,
      problems: this.problems,
      catalog: options.catalogPrice ?? loadCatalogPrice,
      ...(options.clock === undefined ? {} : { now: options.clock }),
      warn: message => this.ctx.logger.warn(message),
    })
    this.usageRoutes = new UsageRoutes({
      usage: this.usage,
      problems: this.problems,
      store: () => this.store,
      ensureLive: async (sessionId) => {
        const row = await this.store.sessions.get(sessionId, 'any')
        if (row !== undefined) await this.sessionCreate.ensureLive(row)
      },
      triggerTurn: (sessionId, text) => this.triggerTurn(sessionId, text),
      schedule: () => this.schedule(),
      configuredModels: async (owner) => {
        const models = new Map<string, string>()
        const agents = await this.store.agents.list(owner, { limit: 100, order: 'desc' })
        for (const agent of [...agents.data, ...builtinAgents(this.defaultModelName(), this.features)]) {
          try {
            models.set(this.outside.modelId(agent), (await this.agentOptionsFor(agent)).provider)
          } catch {
            models.set(this.outside.modelId(agent), '')
          }
        }
        return [...models].map(([model, provider]) => ({ model, provider }))
      },
    })
    // The local edition has one person, and it is theirs.
    const personal = new Personal(() => this.store.opsSettings)
    const isAdmin = (owner: OwnerId): boolean => options.devices !== undefined || (options.admins ?? []).includes(owner)
    // Offering This computer already lets its people work on this machine.
    this.mayRunHere = owner => isAdmin(owner) || this.sandboxes.get('host') !== undefined
    this.machineRoutes = new MachineRoutes({ admins: options.admins ?? [], sandboxService: options.sandboxService, fetch: options.adminFetch ?? fetch, canMonitor: isAdmin })
    const coding = options.coding
    const claudeSignIn = new ClaudeSignIn({ cli: async () => await this.ownProgram('claude-code') ?? coding?.loginCli ?? 'claude', log: message => this.ctx.logger.warn(message) })
    const signIns = signInRegistry(claudeSignIn, new CodexSignIn({ cli: coding?.codexLoginCli ?? 'codex', log: message => this.ctx.logger.warn(message) }))
    for (const [tool, flow] of options.codingSignIns ?? []) signIns.set(tool, flow)
    const codingSettings = new CodingSettings(this.ownerSecrets)
    this.isWithoutSecrets = async (owner, chat) => !(await codingSettings.read(owner)).with_secrets && isKeptWithoutSecrets(this.store, owner, chat)
    const signedInTools = async (owner: string): Promise<CodingToolId[]> => {
      const signed: CodingToolId[] = []
      for (const tool of coding?.tools ?? []) if (await this.ownerSecrets.get(owner as OwnerId, codingSecret(tool)) !== undefined) signed.push(tool)
      return signed
    }
    const directDeps: DirectDeps = {
      ctx: this.ctx,
      store: () => this.store,
      ensureLive: row => this.ensureLive(row),
      liveAgent: sessionId => this.ctx.agents.get(SessionId(sessionId)),
      sandboxIdOf: async (owner, sessionId) => {
        const sandbox = await this.sandboxOfSession(owner, sessionId)
        const id = sandbox?.record.provider_metadata['sandbox_id']
        return typeof id === 'string' ? id : undefined
      },
      host: {
        chatOf: async (owner, row) => {
          const environment = configOf(row).environment
          const cwd = this.sessionRegistry.get(row.id)?.workspace ?? await this.history.workspace(row.id)
          // The browser profile is the bot's, or the chat's own when no bot owns it, as in Agentry's own loop.
          const agent = configOf(row).agent
          const chat = await this.sessionSetup.hostChat(owner, environment, isBotAgent(agent) ? agent.id : row.id, cwd, row.id)
          // The screen follows the agent as it is now (a bot changed since the chat began included).
          const live = this.sessionRegistry.get(row.id)?.projector.base.agent ?? agent
          // Looked up when the run starts: the chat is made live first.
          const bridge = (runId: string, signal: AbortSignal): AgentryCall | undefined => this.chatTools(row.id, runId, signal)
          return chat === undefined ? undefined : { workspace: chat.workspace, browser: () => this.sessionSetup.chatBrowser(agent, chat), screen: live.screen === true, bridge }
        },
        tools: owner => this.sessionSetup.hostCodingTools(owner),
      },
    }
    this.attachBrains = (brains) => {
      const remove = CHAT_BRAINS.filter(tool => coding?.tools.includes(tool) === true).map((tool) => {
        const off = brains.register(chatBrain(tool, {
          chatOf: async (chat) => {
            // A bot or saved agent that works for another chat: there, but as itself.
            const found = await this.store.sessions.get(chat, 'any')
            const child = found === undefined ? await this.brainChildren.get(chat) : undefined
            if (child !== undefined) {
              const [parent, agent] = await Promise.all([this.store.sessions.get(child.parent, child.owner), this.store.agents.get(child.owner, child.agentId)])
              const cwd = this.sessionRegistry.get(child.parent)?.workspace ?? await this.history.workspace(child.parent)
              if (parent === undefined || agent === undefined || cwd === undefined) return undefined
              const [bot, notes] = await Promise.all([this.sessionSetup.botBrief(child.owner, { agent, environment: configOf(parent).environment, metadata: {} }), agentNotesText(this.store, child.owner, agent)])
              return { owner: child.owner, cwd, agent, sandboxId: await directDeps.sandboxIdOf(child.owner, child.parent), about: [...bot?.about ?? [], ...(notes === undefined ? [] : [notes])] }
            }
            const row = found
            const cwd = row === undefined ? undefined : this.sessionRegistry.get(chat)?.workspace ?? await this.history.workspace(chat)
            if (row === undefined || cwd === undefined) return undefined
            const { agent } = configOf(row)
            const [bot, notes, project] = await Promise.all([this.sessionSetup.botBrief(row.ownerId, configOf(row)), agentNotesText(this.store, row.ownerId, agent), this.projectChat(row).then(one => this.projectContext.refresh(one))])
            return { owner: row.ownerId, cwd, agent, ...(row.projectId === null ? {} : { readable: this.projectFiles.dir(row.ownerId as OwnerId, row.projectId) }), sandboxId: await directDeps.sandboxIdOf(row.ownerId, chat), about: [...(project === undefined ? [] : [project]), ...bot?.about ?? [], ...(notes === undefined ? [] : [notes])], said: bot?.said }
          },
          rooms: this.hasRooms ? this.rooms : undefined,
          live: this.liveWords,
          keepPlan: (owner, id, plan) => codingSettings.recordPlan(owner as OwnerId, id, plan, Math.floor(Date.now() / 1000)),
          warn: message => this.ctx.logger.warn(message),
        }))
        this.chatBrains.add(tool)
        return () => { this.chatBrains.delete(tool); off() }
      })
      return () => { for (const off of remove) off() }
    }
    // Kanban cards given to a coding tool run in a chat of their own in the card's sandbox.
    this.kanbanCoding = coding === undefined ? undefined : kanbanCodingDeps({
      store: () => this.store,
      direct: directDeps,
      createChat: async (owner, card) => (await this.createCodingCardChat(owner, card)).id,
      discardChat: (owner, sessionId) => this.sessionRoutes.discardSession(owner, sessionId),
    })
    this.roomDirect = new RoomDirect({
      store: () => this.store,
      signedIn: owner => signedInTools(owner),
      // A chat that already runs on an outside agent stays there, and so does a bot that chose one.
      brainOf: async (owner, botId, roomId) => {
        const brain = await this.botBrain(owner, botId)
        // One that answers in the chat takes the bot's own turn.
        if (brain === undefined || this.botAsksInChat(brain.tool)) return undefined
        const chats = await this.store.sessions.list({ owner, metadata: { room_id: roomId, bot_id: botId }, limit: 50 })
        const chat = chats.data.find(isRoomChatSession)
        return chat?.body != null && runsOutside(chat.body.agent) ? undefined : brain
      },
      notesOf: async (owner, botId) => {
        const agent = await this.store.agents.get(owner, botId)
        return agent === undefined ? undefined : agentNotesText(this.store, owner, agent)
      },
      sessionOf: async (owner, roomId, botId) => {
        if (this.roomTurns?.sessionOf === undefined) throw new Error('rooms cannot name a chat')
        return this.roomTurns.sessionOf(owner, roomId, botId)
      },
      watch: chat => this.roomTurns?.watchRun?.(chat) ?? (() => undefined),
      attach: (_owner, sessionId, files) => this.attachToChat(sessionId, files),
      start: input => startDirect(directDeps, input),
      reread: async (owner, sessionId, runId) => (await this.store.externalRuns.list(owner, sessionId)).find(run => run.id === runId),
      warn: message => this.ctx.logger.warn(message),
    })
    this.roomRoutes?.useDirect(this.roomDirect)
    const customAgents = new CustomAgents(this.ownerSecrets)
    const codingToolsApi = new CodingToolsApi({
      tools: coding?.tools ?? [],
      answersInChat: tool => this.botAsksInChat(tool),
      withoutSandbox: async tool => this.chatBrains.has(tool) && this.hasRooms && this.rooms.has(tool) && this.rooms.works(),
      ...(this.hasRooms && process.platform === 'linux' ? { programs: { state: (tool: CodingToolId) => this.rooms.state(tool), install: (tool: CodingToolId) => { this.rooms.install(tool) }, remove: (tool: CodingToolId) => this.rooms.remove(tool), mayChange: isAdmin } } : {}),
      ...(coding === undefined ? {} : { customAgents }),
      ...(this.sandboxes.get('host') === undefined ? {} : { hostTools: () => this.sessionSetup.hostCodingTools() }),
      secrets: this.ownerSecrets,
      settings: codingSettings,
      outside: this.outside,
      signIns,
      direct: directDeps,
      requireSession: (res, owner, sessionId) => this.requireSession(res, owner, sessionId),
      subagentOf: async (row, id) => (await this.subagentRoutes.subagentsOf(row, id))[0],
    })
    this.codingToolsApi = codingToolsApi
    this.harnessApi = new HarnessApi({
      mayRunHere: owner => this.mayRunHere(owner),
      customAgents,
      confine: () => { try { return this.ctx.get('sandbox') as AcpConfiner | undefined } catch { return undefined } },
      tools: async (owner, refresh) => {
        if (refresh === true) {
          codingToolsApi.forgetFound()
          await this.sessionSetup.hostCodingTools(owner, true)
        }
        return codingToolsApi.toolsFor(owner)
      },
      cli: async (owner, tool, here) => {
        if (here) return { path: (await this.sessionSetup.hostCodingTools(owner)).find(found => found.tool === tool)?.path }
        // On a server the program that runs in chats answers, so that a name means the same model there; where it is not at hand, the one that signs people in.
        const own = await this.ownProgram(tool)
        const program = (tool === 'codex' ? coding?.codexLoginCli : coding?.loginCli) ?? ADAPTERS.get(tool)!.command
        return { path: own ?? resolveProgram(program, systemDetectDeps()), credential: await this.ownerSecrets.get(owner, codingSecret(tool)) }
      },
      models: () => this.modelProviders.modelOptions(),
      outside: () => this.outside.list(),
      inside: (id, refresh) => this.outside.inside(id, refresh),
    })
    if (coding === undefined) {
      setCodingHost(undefined)
    } else {
      const callerAgents = new Map<string, string>()
      const recorder = new ExternalRunRecorder({ store: () => this.store, registry: this.sessionRegistry, agentId: id => this.sessionRegistry.get(id)?.projector.base.agent.id ?? '' })
      setCodingHost({
        timeoutMs: coding.timeoutMs,
        live: sessionId => this.liveWords.open(sessionId),
        keepPictures: (sessionId, step) => keepPictures(step, sessionId, this.keptFiles, message => this.ctx.logger.warn(message)),
        chatTools: (sessionId, runId, signal) => this.chatTools(sessionId, runId, signal),
        credential: (owner, tool) => this.ownerSecrets.get(owner as OwnerId, codingSecret(tool)),
        saveCredential: async (owner, tool, value) => { await this.ownerSecrets.set(owner as OwnerId, codingSecret(tool), value) },
        record: async (owner, run) => {
          // No open/close here: a delegation stays open until its result has been delivered (`codingTargets` and the
          // ledger close it when `activation.result` settles, after DSH woke the parent). Closing when the run is stored
          // as ended would leave the chat looking idle just before the waking turn.
          await recorder.record(owner as OwnerId, run)
          // The plan windows the tool reported are kept per owner and tool, as of the run's end. Tokens and cost stay on the run.
          if (run.status !== 'running' && run.plan !== undefined && run.plan.length > 0) {
            await codingSettings.recordPlan(owner as OwnerId, run.provider, run.plan, run.closed_at ?? Math.floor(Date.now() / 1000)).catch((error: unknown) => { this.ctx.logger.warn(`coding: could not keep plan windows: ${error instanceof Error ? error.name : 'error'}`) })
          }
        },
        rootSession: sessionId => this.sessionRegistry.parentOf(sessionId) ?? sessionId,
        tools: coding.tools,
        customAgents: owner => customAgents.acpAgents(owner as OwnerId),
        signedIn: signedInTools,
        preferred: async owner => effectivePreferred((await codingSettings.read(owner as OwnerId)).preferred, await signedInTools(owner)),
        defaultModel: async (owner, tool) => (await codingSettings.read(owner as OwnerId)).models[tool],
        gitIdentity: async owner => (await codingSettings.read(owner as OwnerId)).git ?? undefined,
        desktop: (owner, sandboxId) => this.sandboxIsDesktop(owner as OwnerId, sandboxId),
        sharedProgram: async (owner, sandboxId, tool, version) => {
          if (tool !== 'claude-code') return undefined
          // An older sandbox service does not know this; the sandbox then gets its own.
          const provider = this.sandboxes.get('sandbox') as Partial<AgentrySandboxProvider> | undefined
          return (await provider?.api?.(owner).prepareBrain(sandboxId, { id: tool, version }).catch(() => undefined))?.path ?? undefined
        },
        secretsInReach: async (owner, sandboxId, rootSessionId, callerSessionId) => {
          if (!this.vault.enabled || (await codingSettings.read(owner as OwnerId)).with_secrets) return []
          const own = this.sessionRegistry.get(rootSessionId)?.projector.base.agent
          const environment = own === undefined ? undefined : (await this.store.sessions.get(rootSessionId, owner as OwnerId))?.body?.environment
          const isOut = own !== undefined && await this.isWithoutSecrets(owner as OwnerId, { agent: own, sessionId: rootSessionId, environmentId: environment?.type === 'sandbox' ? environment.environment_id : undefined })
          const agents = [isOut ? undefined : own?.id, callerAgents.get(callerSessionId)]
          const names = await Promise.all(agents.flatMap(id => id === undefined ? [] : [this.vault.grantedNames(owner as OwnerId, id, rootSessionId)]))
          return [...new Set([...names.flat(), ...secretsInSandbox(sandboxId)])]
        },
        sandboxBrowser: (owner, sandboxId, rootSessionId) => this.sandboxBrowserFor(owner as OwnerId, sandboxId, rootSessionId),
        findRun: async (owner, rootSessionId, runId) => (await this.store.externalRuns.list(owner as OwnerId, rootSessionId)).find(run => run.id === runId),
        // The caller's agent when a saved agent made the call, else the chat's own agent (the default chat has none).
        skills: async (owner, rootSessionId, callerSessionId) => enabledSkillFolders({
          store: this.store,
          owner: owner as OwnerId,
          agentId: (callerSessionId === undefined ? undefined : callerAgents.get(callerSessionId)) ?? this.sessionRegistry.get(rootSessionId)?.projector.base.agent.id,
          projectId: (await this.store.sessions.get(rootSessionId, owner as OwnerId))?.projectId ?? null,
          builtins: this.builtinSkills(),
          root: this.skillsRoot,
        }),
        ...(this.skillsRoot === '' ? {} : { hostSkills: { root: hostSkillsRoot(this.skillsRoot), warn: (message: string) => { this.ctx.logger.warn(message) } } }),
        callerAgents,
        open: this.openDelegations,
        chats: new Map(),
        revision: async (owner) => {
          const settings = await codingSettings.read(owner as OwnerId)
          const signed = await signedInTools(owner)
          return codingRevision({ signedIn: signed, preferred: effectivePreferred(settings.preferred, signed), models: settings.models })
        },
        mounted: new Map(),
        budget: new RunBudget(),
        approve: (sessionId, request) => this.approvals.ask(sessionId, request),
      })
    }
    this.disposeClaudeSignIn = async () => { await Promise.all([...signIns.values()].map(flow => flow.dispose?.())) }
    const importApi = new AgentImportApi({
      github: options.skillsGithub ?? DEFAULT_GITHUB,
      hosts: options.importHosts ?? DEFAULT_IMPORT_HOSTS,
      catalog: async () => new Set((await this.hostToolSchemas()).map(schema => schema.name)),
    })
    const libraryApi = new LibrarySourcesApi({
      github: options.skillsGithub ?? DEFAULT_GITHUB,
      hosts: options.importHosts ?? DEFAULT_IMPORT_HOSTS,
      store: () => this.store,
    })
    this.libraryApi = libraryApi
    this.builtinLibraryApi = new BuiltinLibraryApi(() => this.hostToolCatalog())
    const connectorsApi = new ComposioConnectorsApi({
      secrets: this.ownerSecrets,
      mcpUrl: this.composio.mcpUrl ?? DEFAULT_COMPOSIO_MCP_URL,
      ...(options.composioFetch === undefined ? {} : { fetch: options.composioFetch }),
    })
    const skillsApi = new SkillsApi({
      skills: options.skills,
      resolveTarget: (owner, sessionId) => this.resolveSkillTarget(owner, sessionId),
      ttlMs: options.skillsTtlMs,
      warn: message => this.ctx.logger.warn(message),
      ...(options.skillsHiddenSources ? { hiddenSources: new Set(options.skillsHiddenSources) } : {}),
      installed: owner => this.store.skills.list(owner, { status: 'active' }),
      defaultChat: async (owner) => {
        const resolved = await resolveAgentSkills({ agent: undefined, owner, store: this.store, builtins: this.builtinSkills() })
        return [
          ...resolved.builtins.map(b => ({ name: b.name, description: b.description, source: 'builtin', kind: 'builtin' as const, enabled: true })),
          ...resolved.installed.map(r => ({ name: r.name, description: r.description, source: r.source, kind: 'library' as const, id: r.id, has_scripts: r.has_scripts, enabled: true })),
        ]
      },
    })
    this.commands = options.commands
    this.commandsAllow = options.commandsAllow ? new Set(options.commandsAllow) : undefined
    this.commandsApi = new CommandsApi({
      commands: options.commands,
      resolveTarget: (owner, sessionId) => this.resolveCommandTarget(owner, sessionId),
      ttlMs: options.commandsTtlMs,
      ...(this.commandsAllow ? { allow: this.commandsAllow } : {}),
      warn: message => this.ctx.logger.warn(message),
    })
    const attachments = options.attachments ?? (() => undefined)
    this.attachments = attachments
    this.undoDir = options.undoDir
    this.changes = new ChangesRecorder({
      target: sessionId => this.changesTarget(sessionId),
      warn: message => this.ctx.logger.warn(message),
      ...(options.undoDir === undefined ? {} : { saved: hostStore(options.undoDir) }),
    })
    const changesApi = new ChangesApi({
      requireSession: (res, owner, sessionId) => this.requireSession(res, owner, sessionId),
      events: sessionId => this.history.events(sessionId),
      workspaceChanges: options.workspaceChanges ?? (() => undefined),
      isSandbox: async (owner, sessionId) => await this.sandboxOfSession(owner, sessionId) !== undefined,
      isBusy: (owner, sessionId) => this.isBusy(owner, sessionId),
      recorder: this.changes,
    })
    const jobsApi = new JobsApi({
      requireSession: (res, owner, sessionId) => this.requireSession(res, owner, sessionId),
      jobs: options.jobs ?? (() => undefined),
    })
    this.officeRender = {
      officeToPdf: options.officeToPdf ?? (() => undefined),
      requireSession: (res, owner, sessionId) => this.requireSession(res, owner, sessionId),
      sessionFile: (owner, sessionId, path) => this.sessionFile(owner, sessionId, path),
    }
    this.ingest = new AttachmentIngest({
      store: () => this.store,
      staging: options.files?.staging,
      limits: options.files?.limits ?? { maxFileBytes: 0, maxFilesPerMessage: 0, maxMessageBytes: 0, maxStagedBytesPerOwner: 0, allowedMediaTypes: [] },
      attachments,
      warn: message => this.ctx.logger.warn(message),
    })
    const uploaded = uploadedFileSource({
      store: () => this.store,
      staging: options.files?.staging,
      attached: row => openAttached(row, attachments()),
    })
    this.fileSources = [uploaded]
    const filesApi = new FilesApi({
      store: () => this.store,
      runtime: options.files,
      sources: [uploaded, toolImageSource({
        imageRefs: async (owner, sessionId) => {
          if (await this.store.sessions.get(sessionId, owner) === undefined) return undefined
          const children = new Set([...this.sessionRegistry.listSubagents(sessionId).map(child => child.id), ...await this.history.subagentIds(sessionId)])
          const logs = await Promise.all([sessionId, ...children].map(id => this.history.toolImages(id)))
          return logs.flat()
        },
        attachments,
      }), stepPictureSource({ owns: async (owner, sessionId) => await this.store.sessions.get(sessionId, owner) !== undefined, kept: () => this.keptFiles })],
      warn: message => this.ctx.logger.warn(message),
    })
    const table: Route[] = [
      // Before `/agents/:agent_id`, so `features` is never read as an agent id.
      { method: 'GET', pattern: '/agents/server', handler: (_req, res) => Promise.resolve(this.serverRoutes.show(res)) },
      { method: 'GET', pattern: '/agents/devices', handler: (_req, res, _url, _params, p) => Promise.resolve(this.deviceAdmin(res, p, d => d.list(res))) },
      { method: 'POST', pattern: '/agents/devices/pairing', handler: (_req, res, _url, _params, p) => Promise.resolve(this.deviceAdmin(res, p, d => d.pairing(res))) },
      { method: 'DELETE', pattern: '/agents/devices/:device_id', handler: (_req, res, _url, params, p) => Promise.resolve(this.deviceAdmin(res, p, d => d.revoke(res, routeParam(params, 'device_id')))) },
      { method: 'GET', pattern: '/agents/features', handler: (_req, res) => Promise.resolve(this.featureRoutes.list(res)) },
      { method: 'GET', pattern: '/agents/screen', handler: (_req, res) => Promise.resolve(this.screenRoutes.show(res)) },
      { method: 'POST', pattern: '/agents/screen', handler: (req, res) => this.screenRoutes.stop(req, res) },
      { method: 'GET', pattern: '/agents/screen/apps', handler: (_req, res) => this.screenRoutes.apps(res) },
      { method: 'DELETE', pattern: '/agents/screen/apps/:id', handler: (_req, res, _url, params) => this.screenRoutes.revoke(res, routeParam(params, 'id')) },
      { method: 'GET', pattern: '/agents/screen/system-input', handler: (_req, res) => Promise.resolve(this.screenRoutes.systemInput(res)) },
      { method: 'POST', pattern: '/agents/screen/system-input', handler: (req, res) => this.screenRoutes.setSystemInput(req, res) },
      { method: 'GET', pattern: '/agents/screen/own-display', handler: (_req, res) => this.screenRoutes.ownDisplay(res) },
      { method: 'POST', pattern: '/agents/screen/own-display', handler: (req, res) => this.screenRoutes.setOwnDisplay(req, res) },
      ...(this.chatSearch === undefined ? [] : [searchRoute(() => this.chatSearch!, () => this.ctx.logger)]),
      { method: 'GET', pattern: '/agents/me', handler: (_req, res, _url, _params, p) => Promise.resolve(this.machineRoutes.me(res, p.owner)) },
      { method: 'GET', pattern: '/agents/admin/machines', handler: (req, res, _url, _params, p) => this.machineRoutes.forward(req, res, p.owner, '/v1/admin/places') },
      { method: 'POST', pattern: '/agents/admin/machines', handler: (req, res, _url, _params, p) => this.machineRoutes.forward(req, res, p.owner, '/v1/admin/places') },
      { method: 'POST', pattern: '/agents/admin/machines/test', handler: (req, res, _url, _params, p) => this.machineRoutes.forward(req, res, p.owner, '/v1/admin/places/test') },
      { method: 'PUT', pattern: '/agents/admin/machines/:id', handler: (req, res, _url, params, p) => this.machineRoutes.forward(req, res, p.owner, `/v1/admin/places/${encodeURIComponent(routeParam(params, 'id'))}`) },
      { method: 'DELETE', pattern: '/agents/admin/machines/:id', handler: (req, res, _url, params, p) => this.machineRoutes.forward(req, res, p.owner, `/v1/admin/places/${encodeURIComponent(routeParam(params, 'id'))}`) },
      { method: 'GET', pattern: '/agents/admin/sandbox-limits', handler: (req, res, _url, _params, p) => this.machineRoutes.forward(req, res, p.owner, '/v1/admin/limits') },
      { method: 'PUT', pattern: '/agents/admin/sandbox-limits', handler: (req, res, _url, _params, p) => this.machineRoutes.forward(req, res, p.owner, '/v1/admin/limits') },
      { method: 'DELETE', pattern: '/agents/admin/sandbox-limits', handler: (req, res, _url, _params, p) => this.machineRoutes.forward(req, res, p.owner, '/v1/admin/limits') },
      { method: 'GET', pattern: '/agents/desktop-options', handler: (_req, res) => this.machineRoutes.desktopOptions(res) },
      { method: 'GET', pattern: '/agents/admin/desktop-settings', handler: (req, res, _url, _params, p) => this.machineRoutes.forward(req, res, p.owner, '/v1/admin/desktop') },
      { method: 'PUT', pattern: '/agents/admin/desktop-settings', handler: (req, res, _url, _params, p) => this.machineRoutes.forward(req, res, p.owner, '/v1/admin/desktop') },
      { method: 'GET', pattern: '/agents/admin/sandbox-overview', handler: (req, res, _url, _params, p) => this.machineRoutes.forward(req, res, p.owner, '/v1/admin/overview') },
      { method: 'GET', pattern: '/agents/vault/secrets', handler: (_req, res, _url, _params, p) => this.vaultRoutes.list(res, p.owner) },
      { method: 'PUT', pattern: '/agents/vault/secrets/:name', handler: (req, res, _url, params, p) => this.vaultRoutes.put(req, res, p.owner, routeParam(params, 'name')) },
      { method: 'GET', pattern: '/agents/vault/sources', handler: (_req, res, _url, _params, p) => this.vaultSourceRoutes.list(res, p.owner) },
      { method: 'PUT', pattern: '/agents/vault/sources/bitwarden', handler: (req, res, _url, _params, p) => this.vaultSourceRoutes.connect(req, res, p.owner) },
      { method: 'POST', pattern: '/agents/vault/sources/bitwarden/refresh', handler: (_req, res, _url, _params, p) => this.vaultSourceRoutes.refresh(res, p.owner) },
      { method: 'DELETE', pattern: '/agents/vault/sources/bitwarden', handler: (_req, res, _url, _params, p) => this.vaultSourceRoutes.disconnect(res, p.owner) },
      { method: 'GET', pattern: '/agents/vault/sources/bitwarden/items', handler: (_req, res, url, _params, p) => this.vaultSourceRoutes.items(res, url, p.owner) },
      { method: 'POST', pattern: '/agents/vault/requests/:action_id', handler: (req, res, _url, params, p) => this.vaultRoutes.answerRequest(req, res, p.owner, routeParam(params, 'action_id')) },
      { method: 'DELETE', pattern: '/agents/vault/secrets/:name', handler: (_req, res, _url, params, p) => this.vaultRoutes.remove(res, p.owner, routeParam(params, 'name')) },
      { method: 'GET', pattern: '/agents/usage', handler: (_req, res, url, _params, p) => this.usageRoutes.report(res, url, p.owner) },
      { method: 'GET', pattern: '/agents/usage/prices', handler: (_req, res, _url, _params, p) => this.usageRoutes.prices(res, p.owner) },
      { method: 'PUT', pattern: '/agents/usage/prices', handler: (req, res, _url, _params, p) => this.usageRoutes.putPrice(req, res, p.owner) },
      { method: 'GET', pattern: '/agents/usage/limits', handler: (_req, res, _url, _params, p) => this.usageRoutes.limits(res, p.owner) },
      { method: 'PUT', pattern: '/agents/usage/limits', handler: (req, res, _url, _params, p) => this.usageRoutes.putLimits(req, res, p.owner) },
      { method: 'GET', pattern: '/agents/notifications', handler: (_req, res, _url, _params, p) => this.notificationRoutes.get(res, p.owner) },
      { method: 'PUT', pattern: '/agents/notifications', handler: (req, res, _url, _params, p) => this.notificationRoutes.put(req, res, p.owner) },
      { method: 'POST', pattern: '/agents/notifications/devices', handler: (req, res, _url, _params, p) => this.notificationRoutes.addDevice(req, res, p.owner) },
      { method: 'DELETE', pattern: '/agents/notifications/devices/:id', handler: (_req, res, _url, params, p) => this.notificationRoutes.removeDevice(res, p.owner, routeParam(params, 'id')) },
      { method: 'POST', pattern: '/agents/notifications/press', handler: (req, res, _url, _params, p) => this.notificationRoutes.press(req, res, p.owner) },
      { method: 'POST', pattern: '/agents/notifications/test', handler: (_req, res, _url, _params, p) => this.notificationRoutes.test(res, p.owner) },
      { feature: 'bots', method: 'GET', pattern: '/agents/bots/:bot_id/replays', handler: (_req, res, _url, params, p) => need(this.replayRoutes).list(res, p.owner, params) },
      { feature: 'bots', method: 'GET', pattern: '/agents/bots/:bot_id/replays/:replay_id/video', handler: (req, res, _url, params, p) => need(this.replayRoutes).video(req, res, p.owner, params) },
      { feature: 'bots', method: 'GET', pattern: '/agents/bots/:bot_id/replays/:replay_id/steps', handler: (_req, res, _url, params, p) => need(this.replayRoutes).steps(res, p.owner, params) },
      { feature: 'bots', method: 'DELETE', pattern: '/agents/bots/:bot_id/replays/:replay_id', handler: (_req, res, _url, params, p) => need(this.replayRoutes).delete(res, p.owner, params) },
      { method: 'GET', pattern: '/agents/published', handler: (_req, res, _url, _params, p) => this.publishedRoutes.list(res, p.owner) },
      { method: 'GET', pattern: '/agents/published/destinations', handler: (_req, res, _url, _params, p) => this.publishedRoutes.destinations(res, p.owner) },
      { method: 'GET', pattern: '/agents/published/:site_id/domain', handler: (req, res, _url, params, p) => this.publishedRoutes.domain(req, res, p.owner, routeParam(params, 'site_id')) },
      { method: 'PUT', pattern: '/agents/published/:site_id/domain', handler: (req, res, _url, params, p) => this.publishedRoutes.domain(req, res, p.owner, routeParam(params, 'site_id')) },
      { method: 'DELETE', pattern: '/agents/published/:site_id', handler: (_req, res, _url, params, p) => this.publishedRoutes.remove(res, p.owner, routeParam(params, 'site_id')) },
      { method: 'GET', pattern: '/agents/problems', handler: (_req, res, url, _params, p) => this.usageRoutes.list(res, url, p.owner) },
      { method: 'POST', pattern: '/agents/problems/:problem_id/dismiss', handler: (_req, res, _url, params, p) => this.usageRoutes.dismiss(res, p.owner, routeParam(params, 'problem_id')) },
      { method: 'POST', pattern: '/agents/problems/:problem_id/retry', handler: (_req, res, _url, params, p) => this.usageRoutes.retry(res, p.owner, routeParam(params, 'problem_id')) },
      { method: 'GET', pattern: '/agents/channels/catalog', handler: async (_req, res) => { json(res, 200, { object: 'list', data: await this.channelRoutes.catalog() }) } },
      { method: 'GET', pattern: '/agents/channels/config', handler: async (_req, res) => { json(res, 200, await this.channelRoutes.configStatus()) } },
      { method: 'POST', pattern: '/agents/channels/adapters/:provider', handler: (req, res, _url, params, p) => this.channelRoutes.saveConfig(req, res, routeParam(params, 'provider'), p) },
      { method: 'DELETE', pattern: '/agents/channels/adapters/:provider', handler: (_req, res, _url, params, p) => this.channelRoutes.deleteConfig(res, routeParam(params, 'provider'), p) },
      { method: 'POST', pattern: '/agents/channels/pair-codes', handler: (req, res, _url, _params, p) => this.channelRoutes.createPairCode(req, res, p.owner) },
      { method: 'GET', pattern: '/agents/channels', handler: (_req, res, _url, _params, p) => this.channelRoutes.list(res, p.owner) },
      { method: 'DELETE', pattern: '/agents/channels/:channel_id', handler: (_req, res, _url, params, p) => this.channelRoutes.delete(res, params, p.owner) },
      { feature: 'bots', method: 'GET', pattern: '/bot-departments', handler: (_req, res, _url, _params, p) => need(this.botDepartmentRoutes).list(res, p.owner) },
      { feature: 'bots', method: 'POST', pattern: '/bot-departments', handler: (req, res, _url, _params, p) => need(this.botDepartmentRoutes).create(req, res, p.owner) },
      { feature: 'bots', method: 'POST', pattern: '/bot-departments/:department_id', handler: (req, res, _url, params, p) => need(this.botDepartmentRoutes).rename(req, res, params, p.owner) },
      { feature: 'bots', method: 'DELETE', pattern: '/bot-departments/:department_id', handler: (_req, res, _url, params, p) => need(this.botDepartmentRoutes).delete(res, params, p.owner) },
      // Before `/bots/:bot_id`-style patterns so `computers` is never read as a bot id.
      { feature: 'bots', method: 'GET', pattern: '/agents/bots/computers', handler: (_req, res, _url, _params, p) => need(this.botRoutes).computers(res, p.owner) },
      { feature: 'bots', method: 'GET', pattern: '/bots', handler: (_req, res, url, _params, p) => need(this.botRoutes).list(res, url, p.owner) },
      { feature: 'bots', method: 'POST', pattern: '/bots', handler: (req, res, _url, _params, p) => need(this.botRoutes).create(req, res, p.owner) },
      { feature: 'bots', method: 'POST', pattern: '/bots/:bot_id/update', handler: (req, res, _url, params, p) => need(this.botRoutes).update(req, res, params, p.owner) },
      { feature: 'bots', method: 'GET', pattern: '/bots/:bot_id', handler: (_req, res, _url, params, p) => need(this.botRoutes).get(res, params, p.owner) },
      { feature: 'bots', method: 'DELETE', pattern: '/bots/:bot_id', handler: (_req, res, _url, params, p) => need(this.botRoutes).delete(res, params, p.owner) },
      { feature: 'bots', method: 'GET', pattern: '/rooms', handler: (_req, res, url, _params, p) => need(this.roomRoutes).list(res, url, p.owner) },
      { feature: 'bots', method: 'POST', pattern: '/rooms', handler: (req, res, _url, _params, p) => need(this.roomRoutes).create(req, res, p.owner) },
      { feature: 'bots', method: 'GET', pattern: '/rooms/:room_id', handler: (_req, res, _url, params, p) => need(this.roomRoutes).get(res, params, p.owner) },
      { feature: 'bots', method: 'POST', pattern: '/rooms/:room_id', handler: (req, res, _url, params, p) => need(this.roomRoutes).rename(req, res, params, p.owner) },
      { feature: 'bots', method: 'DELETE', pattern: '/rooms/:room_id', handler: (_req, res, _url, params, p) => need(this.roomRoutes).delete(res, params, p.owner) },
      { feature: 'bots', method: 'GET', pattern: '/rooms/:room_id/rewind', handler: (_req, res, url, params, p) => need(this.roomRoutes).getRewind(res, url, params, p.owner) },
      { feature: 'bots', method: 'GET', pattern: '/rooms/:room_id/messages', handler: (_req, res, _url, params, p) => need(this.roomRoutes).listMessages(res, params, p.owner) },
      { feature: 'bots', method: 'POST', pattern: '/rooms/:room_id/messages', handler: (req, res, _url, params, p) => need(this.roomRoutes).postMessage(req, res, params, p.owner) },
      { feature: 'bots', method: 'POST', pattern: '/rooms/:room_id/messages/:message_id/send_now', handler: (_req, res, _url, params, p) => need(this.roomRoutes).sendNow(res, params, p.owner) },
      { feature: 'bots', method: 'POST', pattern: '/rooms/:room_id/stop', handler: (_req, res, _url, params, p) => need(this.roomRoutes).stop(res, params, p.owner) },
      { method: 'POST', pattern: '/agents', handler: (req, res, _url, _params, p) => this.agentRoutes.createAgent(req, res, p.owner) },
      { method: 'GET', pattern: '/agents', handler: (_req, res, url, _params, p) => this.agentRoutes.listAgents(res, url, p.owner) },
      { method: 'GET', pattern: '/agents/tool_groups', handler: (_req, res, _url, _params, p) => this.toolRoutes.listGroups(res, p.owner) },
      { method: 'GET', pattern: '/agents/presets', handler: (_req, res, _url, _params, p) => this.toolRoutes.listPresets(res, p.owner) },
      { method: 'POST', pattern: '/agents/presets', handler: (req, res, _url, _params, p) => this.toolRoutes.createPreset(req, res, p.owner) },
      { method: 'GET', pattern: '/agents/presets/:preset_id', handler: (_req, res, _url, params, p) => this.toolRoutes.getPreset(res, params, p.owner) },
      { method: 'POST', pattern: '/agents/presets/:preset_id', handler: (req, res, _url, params, p) => this.toolRoutes.updatePreset(req, res, params, p.owner) },
      { method: 'DELETE', pattern: '/agents/presets/:preset_id', handler: (_req, res, _url, params, p) => this.toolRoutes.deletePreset(res, params, p.owner) },
      { method: 'GET', pattern: '/agents/tools', handler: (_req, res, url, _params, p) => this.agentRoutes.listHostTools(res, url, p.owner) },
      { method: 'GET', pattern: '/agents/app-tools', handler: (_req, res, _url, _params, p) => this.appToolRoutes.listAppTools(res, p.owner) },
      { method: 'POST', pattern: '/agents/app-tools', handler: (req, res, _url, _params, p) => this.appToolRoutes.create(req, res, p.owner) },
      { method: 'GET', pattern: '/agents/app-tools/actions', handler: (_req, res, url) => this.appToolRoutes.actions(res, url) },
      { method: 'POST', pattern: '/agents/app-tools/:app_tool_id/run', handler: (req, res, _url, params, p) => this.appToolRoutes.run(req, res, params, p.owner) },
      { method: 'DELETE', pattern: '/agents/app-tools/:app_tool_id', handler: (_req, res, _url, params, p) => this.appToolRoutes.deleteAppTool(res, params, p.owner) },
      { method: 'POST', pattern: '/agents/projects', handler: (req, res, _url, _params, p) => this.projectRoutes.createProject(req, res, p.owner) },
      { method: 'GET', pattern: '/agents/projects', handler: (_req, res, url, _params, p) => this.projectRoutes.listProjects(res, url, p.owner) },
      { method: 'POST', pattern: '/agents/projects/:project_id/archive', handler: (_req, res, _url, params, p) => this.projectRoutes.setProjectStatus(res, params, p.owner, true) },
      { method: 'POST', pattern: '/agents/projects/:project_id/unarchive', handler: (_req, res, _url, params, p) => this.projectRoutes.setProjectStatus(res, params, p.owner, false) },
      { method: 'GET', pattern: '/agents/projects/:project_id/files', handler: (_req, res, _url, params, p) => this.projectRoutes.listFiles(res, params, p.owner) },
      { method: 'POST', pattern: '/agents/projects/:project_id/files', handler: (req, res, _url, params, p) => this.projectRoutes.addFile(req, res, params, p.owner) },
      { method: 'GET', pattern: '/agents/projects/:project_id/files/:name', handler: (req, res, _url, params, p) => this.projectRoutes.readFile(req, res, params, p.owner) },
      { method: 'DELETE', pattern: '/agents/projects/:project_id/files/:name', handler: (_req, res, _url, params, p) => this.projectRoutes.removeFile(res, params, p.owner) },
      { method: 'GET', pattern: '/agents/projects/:project_id', handler: (_req, res, _url, params, p) => this.projectRoutes.getProject(res, params, p.owner) },
      { method: 'POST', pattern: '/agents/projects/:project_id', handler: (req, res, _url, params, p) => this.projectRoutes.updateProject(req, res, params, p.owner) },
      { method: 'DELETE', pattern: '/agents/projects/:project_id', handler: (_req, res, url, params, p) => this.projectRoutes.deleteProject(res, url, params, p.owner) },
      { method: 'POST', pattern: '/agents/environments/templates', handler: (req, res, _url, _params, p) => this.environmentRoutes.createTemplate(req, res, p.owner) },
      { method: 'GET', pattern: '/agents/environments/templates', handler: (_req, res, url, _params, p) => this.environmentRoutes.listTemplates(res, url, p.owner) },
      { method: 'GET', pattern: '/agents/environments/templates/:template_id', handler: (_req, res, _url, params, p) => this.environmentRoutes.getTemplate(res, params, p.owner) },
      { method: 'POST', pattern: '/agents/environments/templates/:template_id', handler: (req, res, _url, params, p) => this.environmentRoutes.updateTemplate(req, res, params, p.owner) },
      { method: 'DELETE', pattern: '/agents/environments/templates/:template_id', handler: (_req, res, _url, params, p) => this.environmentRoutes.deleteTemplate(res, params, p.owner) },
      { method: 'GET', pattern: '/agents/environments/elsewhere', handler: (_req, res, _url, _params, p) => this.environmentRoutes.listElsewhere(res, p.owner) },
      { method: 'POST', pattern: '/agents/environments/elsewhere', handler: (req, res, _url, _params, p) => this.environmentRoutes.useElsewhere(req, res, p.owner) },
      { method: 'GET', pattern: '/agents/environments/runtimes', handler: async (_req, res) => { json(res, 200, await readRuntimeInfo(this.runtimeInfoPath)) } },
      { method: 'GET', pattern: '/agents/environments/providers', handler: async (_req, res, _url, _params, p) => {
        // The places of a service that is somebody else's alone are not shown.
        const mine = (place: object): boolean => !('service_id' in place) || this.sandboxServices === undefined || this.sandboxServices.usable(String(place.service_id), p.owner)
        json(res, 200, { object: 'list', data: (await providerRows(this.sandboxes)).map(row => ('places' in row ? { ...row, places: row.places.filter(mine) } : row)) })
      } },
      { method: 'GET', pattern: '/agents/environments/snapshots', handler: (_req, res, _url, _params, p) => this.snapshotRoutes.listAllSnapshots(res, p.owner) },
      { method: 'POST', pattern: '/agents/environments/snapshots/import', handler: (req, res, url, _params, p) => this.snapshotRoutes.importSnapshot(req, res, url, p.owner) },
      { method: 'GET', pattern: '/agents/environments/snapshots/:snapshot_id/content', handler: (req, res, _url, params, p) => this.snapshotRoutes.downloadSnapshot(req, res, params, p.owner) },
      { method: 'GET', pattern: '/agents/environments/snapshots/:snapshot_id', handler: (_req, res, _url, params, p) => this.snapshotRoutes.snapshotCall(res, p.owner, params, 'get') },
      { method: 'DELETE', pattern: '/agents/environments/snapshots/:snapshot_id', handler: (_req, res, _url, params, p) => this.snapshotRoutes.snapshotCall(res, p.owner, params, 'delete') },
      { method: 'POST', pattern: '/agents/environments', handler: (req, res, _url, _params, p) => this.environmentRoutes.createEnvironment(req, res, p.owner) },
      { method: 'GET', pattern: '/agents/environments', handler: (_req, res, url, _params, p) => this.environmentRoutes.listEnvironments(res, url, p.owner) },
      { method: 'POST', pattern: '/agents/environments/:environment_id/files', handler: (req, res, _url, params, p) => this.environmentFileRoutes.writeEnvironmentFile(req, res, params, p.owner) },
      { method: 'GET', pattern: '/agents/environments/:environment_id/files/*path', handler: (_req, res, _url, params, p) => this.environmentFileRoutes.readEnvironmentFile(res, params, p.owner) },
      { method: 'GET', pattern: '/agents/environments/:environment_id/skills', handler: (_req, res, _url, params, p) => this.environmentFileRoutes.listEnvironmentSkills(res, params, p.owner) },
      { method: 'GET', pattern: '/agents/environments/:environment_id/skills/:name/files/*path', handler: (_req, res, _url, params, p) => this.environmentFileRoutes.readEnvironmentSkillFile(res, params, p.owner) },
      { method: 'GET', pattern: '/agents/environments/:environment_id/skills/:name', handler: (_req, res, _url, params, p) => this.environmentFileRoutes.viewEnvironmentSkill(res, params, p.owner) },
      { method: 'GET', pattern: '/agents/environments/:environment_id/files', handler: (_req, res, url, params, p) => this.environmentFileRoutes.listEnvironmentFiles(res, url, params, p.owner) },
      { method: 'GET', pattern: '/agents/environments/:environment_id/folders', handler: (_req, res, url, params, p) => this.environmentFileRoutes.listEnvironmentFolders(res, url, params, p.owner) },
      { method: 'POST', pattern: '/agents/environments/:environment_id/start', handler: (req, res, _url, params, p) => this.terminalRoutes.environmentAction(req, res, params, p.owner, 'start') },
      { method: 'POST', pattern: '/agents/environments/:environment_id/stop', handler: (req, res, _url, params, p) => this.terminalRoutes.environmentAction(req, res, params, p.owner, 'stop') },
      { method: 'POST', pattern: '/agents/environments/:environment_id/reset', handler: (req, res, _url, params, p) => this.terminalRoutes.environmentAction(req, res, params, p.owner, 'reset') },
      { method: 'POST', pattern: '/agents/environments/:environment_id/snapshots', handler: (req, res, _url, params, p) => this.snapshotRoutes.saveSnapshot(req, res, params, p.owner) },
      { method: 'GET', pattern: '/agents/environments/:environment_id/snapshots', handler: (_req, res, _url, params, p) => this.snapshotRoutes.listEnvironmentSnapshots(res, params, p.owner) },
      { method: 'GET', pattern: '/agents/environments/:environment_id/network-log', handler: (_req, res, url, params, p) => this.snapshotRoutes.networkLog(res, url, params, p.owner) },
      { method: 'PUT', pattern: '/agents/environments/:environment_id/network', handler: (req, res, _url, params, p) => this.environmentRoutes.updateNetwork(req, res, params, p.owner) },
      { method: 'POST', pattern: '/agents/environments/:environment_id/restore', handler: (req, res, _url, params, p) => this.snapshotRoutes.restoreSnapshot(req, res, params, p.owner) },
      { method: 'GET', pattern: '/agents/environments/:environment_id/ports', handler: (_req, res, _url, params, p) => this.terminalRoutes.listEnvironmentPorts(res, params, p.owner) },
      { method: 'GET', pattern: '/agents/environments/:environment_id/ports/:port', handler: (req, res, url, params, p) => this.terminalRoutes.proxyEnvironmentPort(req, res, url, params, p.owner) },
      { method: 'POST', pattern: '/agents/environments/:environment_id/ports/:port', handler: (req, res, url, params, p) => this.terminalRoutes.proxyEnvironmentPort(req, res, url, params, p.owner) },
      { method: 'GET', pattern: '/agents/environments/:environment_id/ports/:port/*path', handler: (req, res, url, params, p) => this.terminalRoutes.proxyEnvironmentPort(req, res, url, params, p.owner) },
      { method: 'POST', pattern: '/agents/environments/:environment_id/ports/:port/*path', handler: (req, res, url, params, p) => this.terminalRoutes.proxyEnvironmentPort(req, res, url, params, p.owner) },
      { method: 'POST', pattern: '/agents/environments/:environment_id/terminals', handler: (req, res, _url, params, p) => this.terminalRoutes.openTerminal(req, res, params, p.owner) },
      { method: 'GET', pattern: '/agents/environments/:environment_id/terminals/:terminal_id/stream', handler: (req, res, _url, params, p) => this.terminalRoutes.streamTerminal(req, res, params, p.owner) },
      { method: 'POST', pattern: '/agents/environments/:environment_id/terminals/:terminal_id/input', handler: (req, res, _url, params, p) => this.terminalRoutes.terminalCall(req, res, params, p.owner, 'input') },
      { method: 'POST', pattern: '/agents/environments/:environment_id/terminals/:terminal_id/resize', handler: (req, res, _url, params, p) => this.terminalRoutes.terminalCall(req, res, params, p.owner, 'resize') },
      { method: 'DELETE', pattern: '/agents/environments/:environment_id/terminals/:terminal_id', handler: (_req, res, _url, params, p) => this.terminalRoutes.terminalCall(undefined, res, params, p.owner, 'close') },
      { method: 'GET', pattern: '/agents/environments/:environment_id', handler: (_req, res, _url, params, p) => this.environmentRoutes.getEnvironment(res, params, p.owner) },
      { method: 'POST', pattern: '/agents/environments/:environment_id', handler: (req, res, _url, params, p) => this.environmentRoutes.updateEnvironment(req, res, params, p.owner) },
      { method: 'DELETE', pattern: '/agents/environments/:environment_id', handler: (_req, res, url, params, p) => this.environmentRoutes.deleteEnvironment(res, params, p.owner, url) },
      { method: 'POST', pattern: '/agents/sessions', handler: (req, res, url, _params, p) => this.sessionCreate.createSession(req, res, url, p.owner) },
      { method: 'GET', pattern: '/agents/sessions', handler: (_req, res, url, _params, p) => this.sessionRoutes.listSessions(res, url, p.owner) },
      { method: 'GET', pattern: '/agents/sessions/:session_id/artifacts/watch', handler: (req, res, _url, params, p) => this.artifactRoutes.streamArtifactWatch(req, res, params, p.owner) },
      { method: 'GET', pattern: '/agents/sessions/:session_id/artifacts/*path', handler: (_req, res, url, params, p) => this.artifactRoutes.getArtifact(res, params, p.owner, url.searchParams.get('download') === '1') },
      { method: 'PUT', pattern: '/agents/sessions/:session_id/artifacts/*path', handler: (req, res, url, params, p) => this.artifactRoutes.putArtifact(req, res, url, params, p.owner) },
      { method: 'GET', pattern: '/agents/sessions/:session_id/renders/pdf/*path', handler: (req, res, _url, params, p) => renderOfficePdf(this.officeRender, req, res, p.owner, routeParam(params, 'session_id'), params['path'] ?? '') },
      { method: 'GET', pattern: '/agents/sessions/:session_id/deliverables', handler: (_req, res, _url, params, p) => this.artifactRoutes.listDeliverables(res, params, p.owner) },
      { method: 'POST', pattern: '/agents/sessions/:session_id/apps', handler: (req, res, _url, params, p) => this.artifactRoutes.createApp(req, res, params, p.owner) },
      { method: 'PUT', pattern: '/agents/sessions/:session_id/apps/:app_id', handler: (req, res, _url, params, p) => this.artifactRoutes.saveApp(req, res, params, p.owner) },
      { method: 'POST', pattern: '/agents/sessions/:session_id/apps/:app_id/publish', handler: (req, res, _url, params, p) => this.artifactRoutes.publishApp(req, res, params, p.owner) },
      { method: 'GET', pattern: '/agents/sessions/:session_id/apps/:app_id/data', handler: (_req, res, _url, params, p) => this.artifactRoutes.getAppData(res, params, p.owner) },
      { method: 'PUT', pattern: '/agents/sessions/:session_id/apps/:app_id/data', handler: (req, res, url, params, p) => this.artifactRoutes.putAppData(req, res, url, params, p.owner) },
      { method: 'GET', pattern: '/agents/sessions/:session_id/apps', handler: (_req, res, _url, params, p) => this.artifactRoutes.listApps(res, params, p.owner) },
      { method: 'GET', pattern: '/agents/sessions/:session_id/browser/live', handler: (req, res, _url, params, p) => this.browserRoutes.streamBrowserLive(req, res, params, p.owner) },
      { method: 'POST', pattern: '/agents/sessions/:session_id/browser/control', handler: (req, res, _url, params, p) => this.browserRoutes.browserControl(req, res, params, p.owner) },
      { method: 'POST', pattern: '/agents/sessions/:session_id/browser/input', handler: (req, res, _url, params, p) => this.browserRoutes.browserInput(req, res, params, p.owner) },
      { method: 'POST', pattern: '/agents/sessions/:session_id/browser/open', handler: (req, res, _url, params, p) => this.openBrowserPage(req, res, params, p.owner) },
      { method: 'GET', pattern: '/agents/sessions/:session_id/artifacts', handler: (_req, res, _url, params, p) => this.artifactRoutes.listArtifacts(res, params, p.owner) },
      { method: 'GET', pattern: '/agents/sessions/:session_id/subagents/:subagent_id/turns/:turn_id/items', handler: (_req, res, _url, params, p) => this.subagentRoutes.listSubagentTurnItems(res, params, p.owner) },
      { method: 'GET', pattern: '/agents/sessions/:session_id/subagents/:subagent_id/turns/:turn_id', handler: (_req, res, _url, params, p) => this.subagentRoutes.getSubagentTurn(res, params, p.owner) },
      { method: 'GET', pattern: '/agents/sessions/:session_id/subagents/:subagent_id/turns', handler: (_req, res, _url, params, p) => this.subagentRoutes.listSubagentTurns(res, params, p.owner) },
      { method: 'GET', pattern: '/agents/sessions/:session_id/subagents/:subagent_id/items', handler: (_req, res, _url, params, p) => this.subagentRoutes.listSubagentItems(res, params, p.owner) },
      { method: 'GET', pattern: '/agents/sessions/:session_id/subagents/:subagent_id', handler: (_req, res, _url, params, p) => this.subagentRoutes.getSubagent(res, params, p.owner) },
      { method: 'GET', pattern: '/agents/sessions/:session_id/subagents', handler: (_req, res, _url, params, p) => this.subagentRoutes.listSubagents(res, params, p.owner) },
      { method: 'POST', pattern: '/agents/sessions/:session_id/commands/:name', handler: (req, res, _url, params, p) => this.sessionEvents.runCommand(req, res, params, p.owner) },
      { method: 'POST', pattern: '/agents/sessions/:session_id/events', handler: (req, res, _url, params, p) => this.sessionEvents.postEvents(req, res, params, p.owner) },
      { method: 'GET', pattern: '/agents/sessions/:session_id/events', handler: (req, res, _url, params, p) => this.sessionEvents.streamEvents(req, res, params, p.owner) },
      { method: 'GET', pattern: '/agents/sessions/:session_id/rewind', handler: (_req, res, url, params, p) => this.sessionEvents.getRewind(res, url, params, p.owner) },
      { method: 'GET', pattern: '/agents/sessions/:session_id/items', handler: (_req, res, url, params, p) => this.sessionEvents.listItems(res, url, params, p.owner) },
      ...changesApi.routes(),
      ...jobsApi.routes(),
      { method: 'GET', pattern: '/agents/sessions/:session_id/turns/:turn_id', handler: (_req, res, _url, params, p) => this.sessionEvents.getTurn(res, params, p.owner) },
      { method: 'GET', pattern: '/agents/sessions/:session_id/turns', handler: (_req, res, url, params, p) => this.sessionEvents.listTurns(res, url, params, p.owner) },
      { method: 'POST', pattern: '/agents/sessions/:session_id/approval_mode', handler: (req, res, _url, params, p) => this.sessionRoutes.setApprovalMode(req, res, params, p.owner) },
      { method: 'POST', pattern: '/agents/sessions/:session_id', handler: (req, res, _url, params, p) => this.sessionRoutes.updateSession(req, res, params, p.owner) },
      { method: 'GET', pattern: '/agents/sessions/:session_id', handler: (_req, res, _url, params, p) => this.sessionRoutes.getSession(res, params, p.owner) },
      { method: 'DELETE', pattern: '/agents/sessions/:session_id', handler: (_req, res, _url, params, p) => this.sessionRoutes.deleteSession(res, params, p.owner) },
      ...scheduleApi.routes(),
      ...connectorsApi.routes(),
      ...this.codingToolsApi.routes(),
      ...this.harnessApi.routes(),
      ...this.modelProviders.routes(),
      ...this.sideModel.routes(),
      ...importApi.routes(),
      ...libraryApi.routes(),
      ...this.builtinLibraryApi.routes(),
      ...this.skillInstallApi.routes(),
      ...skillsApi.routes(),
      ...this.commandsApi.routes(),
      ...this.kanbanRoutes.routes(),
      // Before the workflow routes, or “mcp” would read as a workflow id.
      { method: 'POST', pattern: '/agents/workflows/mcp', handler: (req, res, _url, _params, p) => this.workflowMcp(req, res, p) },
      { method: 'GET', pattern: '/agents/workflows/mcp', handler: async (_req, res) => { json(res, 405, { error: { type: 'invalid_request_error', message: 'This MCP endpoint has no stream; send POST', code: 'method_not_allowed' } }) } },
      ...this.workflowRoutes.routes(),
      ...filesApi.routes(),
      ...learningApi.routes(),
      ...addonRoutes(this.addons),
      ...this.directComputers.routes(),
      ...moveRoutes(() => this.moveOut, () => this.moveIn),
      ...computerRoutes({ computers: this.computers, services: owner => this.sandboxServices?.list(owner).length ?? 0 }),
      ...sandboxServiceRoutes({
        services: this.sandboxServices,
        isAdmin,
        here: () => this.sandboxes.get('host') !== undefined,
      }),
      ...operationsRoutes(() => this.ops, isAdmin),
      ...voiceRoutes({ voice: new Voice(options.speech ?? (() => undefined)), isAdmin, personal }),
      ...inboxRoutes(personal),
      { method: 'GET', pattern: '/agents/mcp_servers', handler: (_req, res, _url, _params, p) => this.mcpServerRoutes.list(res, p.owner) },
      { method: 'POST', pattern: '/agents/mcp_servers', handler: (req, res, _url, _params, p) => this.mcpServerRoutes.create(req, res, p.owner) },
      { method: 'POST', pattern: '/agents/mcp_servers/test', handler: (req, res, _url, _params, p) => this.agentRoutes.testMcpServer(req, res, p.owner) },
      { method: 'POST', pattern: '/agents/mcp_servers/:server_id/test', handler: (req, res, _url, params, p) => this.mcpServerRoutes.test(req, res, params, p.owner) },
      { method: 'POST', pattern: '/agents/mcp_servers/:server_id/call', handler: (req, res, _url, params, p) => this.mcpServerRoutes.call(req, res, params, p.owner) },
      { method: 'GET', pattern: '/agents/mcp_servers/:server_id', handler: (_req, res, _url, params, p) => this.mcpServerRoutes.get(res, params, p.owner) },
      { method: 'POST', pattern: '/agents/mcp_servers/:server_id', handler: (req, res, _url, params, p) => this.mcpServerRoutes.update(req, res, params, p.owner) },
      { method: 'DELETE', pattern: '/agents/mcp_servers/:server_id', handler: (_req, res, _url, params, p) => this.mcpServerRoutes.remove(res, params, p.owner) },
      { method: 'POST', pattern: '/agents/:agent_id/mcp_servers', handler: (req, res, _url, params, p) => this.agentRoutes.addMcpServer(req, res, params, p.owner) },
      { method: 'DELETE', pattern: '/agents/:agent_id/mcp_servers/:server_label', handler: (_req, res, _url, params, p) => this.agentRoutes.removeMcpServer(res, params, p.owner) },
      { method: 'GET', pattern: '/agents/:agent_id/tools', handler: (_req, res, url, params, p) => this.toolRoutes.agentTools(res, url, params, p.owner) },
      { method: 'GET', pattern: '/agents/:agent_id', handler: (_req, res, _url, params, p) => this.agentRoutes.getAgent(res, params, p.owner) },
      { method: 'POST', pattern: '/agents/:agent_id', handler: (req, res, _url, params, p) => this.agentRoutes.updateAgent(req, res, params, p.owner) },
      { method: 'DELETE', pattern: '/agents/:agent_id', handler: (_req, res, _url, params, p) => this.agentRoutes.deleteAgent(res, params, p.owner) },
    ]
    // A route of a feature that is off answers 404 like any unknown path.
    this.routes = table.filter(route => route.feature === undefined || this.features.enabled(route.feature))
  }

  /** The closures the gateway's modules use instead of reaching into its private state. */
  private makeHost(): GatewayHost {
    // eslint-disable-next-line @typescript-eslint/no-this-alias
    const g = this
    return {
      activeProject: ((...args: unknown[]) => Reflect.apply(g.activeProject, g, args)) as GatewayHost['activeProject'],
      agentOptionsFor: ((...args: unknown[]) => Reflect.apply(g.agentOptionsFor, g, args)) as GatewayHost['agentOptionsFor'],
      get approvals() { return g.approvals },
      get artifacts() { return g.artifacts },
      get liveWords() { return g.liveWords },
      get keptFiles() { return g.keptFiles },
      attachFiles: ((...args: unknown[]) => Reflect.apply(g.attachFiles, g, args)) as GatewayHost['attachFiles'],
      get attachedStore() { return g.#store },
      allowedDesktopBrowsers: () => g.machineRoutes.allowedBrowsers(),
      get browserBridgePath() { return g.browserBridgePath },
      mayRunHere: owner => g.mayRunHere(owner),
      get browserDefault() { return g.browserDefault },
      get browserLive() { return g.browserLive },
      get browserProbes() { return g.browserProbes },
      get sandboxTools() { return g.sandboxTools },
      get browserRecorder() { return g.browserRecorder },
      buildAgentSetup: ((...args: unknown[]) => Reflect.apply(g.buildAgentSetup, g, args)) as GatewayHost['buildAgentSetup'],
      get builtinLibraryApi() { return g.builtinLibraryApi },
      get builtinSkills() { return g.builtinSkills },
      changeSettings: ((...args: unknown[]) => Reflect.apply(g.changeSettings, g, args)) as GatewayHost['changeSettings'],
      get commands() { return g.commands },
      get commandsAllow() { return g.commandsAllow },
      get commandsApi() { return g.commandsApi },
      get commandsRunning() { return g.commandsRunning },
      get composio() { return g.composio },
      get composioRelay() { return g.composioRelay },
      get connectWatcher() { return g.connectWatcher },
      get ctx() { return g.ctx },
      thisComputer: owner => g.environmentRoutes.ensureDefaultComputer(owner),
      standInModel: () => g.modelProviders.standIn(),
      get outside() { return g.outside },
      get chatBrains() { return g.chatBrains },
      brainPlace: (owner, environment, isBotChat) => g.brainPlace(owner, environment, isBotChat),
      defaultRunsOn: owner => g.defaultRunsOn(owner),
      withDefault: (owner, agent) => g.withDefault(owner, agent),
      brainChildren: g.brainChildren,
      outdated: g.outdated,
      brainForTask: (owner, agentId, environment) => g.brainForTask(owner, agentId, environment),
      defaultModelName: ((...args: unknown[]) => Reflect.apply(g.defaultModelName, g, args)) as GatewayHost['defaultModelName'],
      get delegatePresets() { return g.delegatePresets },
      get openDelegations() { return g.openDelegations },
      deleteEnvironmentsForSession: ((...args: unknown[]) => Reflect.apply(g.deleteEnvironmentsForSession, g, args)) as GatewayHost['deleteEnvironmentsForSession'],
      get deliverablesCache() { return g.deliverablesCache },
      get appsCache() { return g.appsCache },
      destroyEnvironment: ((...args: unknown[]) => Reflect.apply(g.destroyEnvironment, g, args)) as GatewayHost['destroyEnvironment'],
      discardSession: ((...args: unknown[]) => Reflect.apply(g.discardSession, g, args)) as GatewayHost['discardSession'],
      ensureLive: ((...args: unknown[]) => Reflect.apply(g.ensureLive, g, args)) as GatewayHost['ensureLive'],
      get environmentAdoption() { return g.environmentAdoption },
      environmentJson: ((...args: unknown[]) => Reflect.apply(g.environmentJson, g, args)) as GatewayHost['environmentJson'],
      get fileSources() { return g.fileSources },
      getEnvironment: ((...args: unknown[]) => Reflect.apply(g.getEnvironment, g, args)) as GatewayHost['getEnvironment'],
      get handles() { return g.handles },
      get history() { return g.history },
      hostToolCatalog: ((...args: unknown[]) => Reflect.apply(g.hostToolCatalog, g, args)) as GatewayHost['hostToolCatalog'],
      callAs: owner => g.callAs({ owner, roles: new Set(['agentry-user']) }),
      hostToolSchemas: ((...args: unknown[]) => Reflect.apply(g.hostToolSchemas, g, args)) as GatewayHost['hostToolSchemas'],
      get ingest() { return g.ingest },
      inlineFileRefs: ((...args: unknown[]) => Reflect.apply(g.inlineFileRefs, g, args)) as GatewayHost['inlineFileRefs'],
      get libraryApi() { return g.libraryApi },
      get ownerSecrets() { return g.ownerSecrets },
      get vault() { return g.vault },
      isWithoutSecrets: (owner, chat) => g.isWithoutSecrets(owner, chat),
      get toolsConfig() { return g.toolsConfig },
      get toolRoutes() { return g.toolRoutes },
      get usage() { return g.usage },
      get problems() { return g.problems },
      get ops() { return g.ops },
      get notifier() { return g.notifier },
      get publish() { return g.publish },
      get replays() { return g.replays },
      get approvalLevels() { return g.approvalLevels },
      get pendingBySession() { return g.pendingBySession },
      providerOr400: ((...args: unknown[]) => Reflect.apply(g.providerOr400, g, args)) as GatewayHost['providerOr400'],
      provisionEnvironment: ((...args: unknown[]) => Reflect.apply(g.provisionEnvironment, g, args)) as GatewayHost['provisionEnvironment'],
      get provisioning() { return g.provisioning },
      recordStatus: ((...args: unknown[]) => Reflect.apply(g.recordStatus, g, args)) as GatewayHost['recordStatus'],
      requireSession: ((...args: unknown[]) => Reflect.apply(g.requireSession, g, args)) as GatewayHost['requireSession'],
      get resuming() { return g.resuming },
      routeAcceptsImages: ((...args: unknown[]) => Reflect.apply(g.routeAcceptsImages, g, args)) as GatewayHost['routeAcceptsImages'],
      get changes() { return g.changes },
      isBusy: (owner, sessionId) => g.isBusy(owner, sessionId),
      get rewinds() { return g.sessionEvents.rewinds },
      sandboxEnvironmentOf: ((...args: unknown[]) => Reflect.apply(g.sandboxEnvironmentOf, g, args)) as GatewayHost['sandboxEnvironmentOf'],
      sandboxFailure: ((...args: unknown[]) => Reflect.apply(g.sandboxFailure, g, args)) as GatewayHost['sandboxFailure'],
      get sandboxHasBrowser() { return g.sandboxHasBrowser },
      sandboxOfSession: ((...args: unknown[]) => Reflect.apply(g.sandboxOfSession, g, args)) as GatewayHost['sandboxOfSession'],
      get sandboxPresets() { return g.sandboxPresets },
      get sandboxServices() { return g.sandboxServices },
      get directComputers() { return g.directComputers },
      get computerServices() { return g.computerServices },
      requireService: record => g.requireService(record),
      get sandboxes() { return g.sandboxes },
      get schedule() { return g.schedule },
      createRoomSchedule: ((...args: unknown[]) => Reflect.apply(g.createRoomSchedule, g, args)) as GatewayHost['createRoomSchedule'],
      sessionPayload: ((...args: unknown[]) => Reflect.apply(g.sessionPayload, g, args)) as GatewayHost['sessionPayload'],
      get sessionRegistry() { return g.sessionRegistry },
      get setupFailures() { return g.setupFailures },
      get setups() { return g.setups },
      get skillInvalidations() { return g.skillInvalidations },
      get projectContext() { return g.projectContext },
      get projectFiles() { return g.projectFiles },
      projectChat: row => g.projectChat(row),
      sessionFile: (owner, sessionId, path) => g.artifactRoutes.sessionFile(owner, sessionId, path),
      get stagedFiles() { return g.staging },
      get skillsGithub() { return g.skillsGithub },
      get skillsRoot() { return g.skillsRoot },
      snapshotProvider: ((...args: unknown[]) => Reflect.apply(g.snapshotProvider, g, args)) as GatewayHost['snapshotProvider'],
      snapshotTarget: ((...args: unknown[]) => Reflect.apply(g.snapshotTarget, g, args)) as GatewayHost['snapshotTarget'],
      get startBrowserRelay() { return g.startBrowserRelay },
      get statusWrites() { return g.statusWrites },
      get features() { return g.features },
      get store() { return g.store },
      templateFor: ((...args: unknown[]) => Reflect.apply(g.templateFor, g, args)) as GatewayHost['templateFor'],
      get terminals() { return g.terminals },
      get hostTerminals() { return g.hostTerminals },
      triggerTurn: ((...args: unknown[]) => Reflect.apply(g.triggerTurn, g, args)) as GatewayHost['triggerTurn'],
      get watchHub() { return g.watchHub },
      get workspacesRoot() { return g.workspacesRoot },
    }
  }

  /**
   * @returns the method and prefix-relative pattern of every route, with `:name` and `*name` captures.
   */
  /** Runs a device route for an admin; answers 404 when this server has no paired computers and 403 for anyone else. */
  private deviceAdmin(res: ServerResponse, principal: { roles: ReadonlySet<string> }, run: (devices: DeviceRoutes) => void): void {
    if (this.deviceRoutes === undefined) { notFound(res, 'Paired computers are not offered here.'); return }
    if (!principal.roles.has('agentry-admin')) { json(res, 403, { error: { type: 'invalid_request_error', code: 'forbidden', message: 'An admin is needed.' } }); return }
    run(this.deviceRoutes)
  }

  routeTable(): ReadonlyArray<{ method: string; pattern: string }> {
    return this.routes.map(({ method, pattern }) => ({ method, pattern }))
  }

  /**
   * Serve requests from `store`. Clears an earlier start failure.
   * @param store - opened store; its rejections answer 503 `store_unavailable`.
   */
  attachStore(store: Store): void {
    const guarded = guardStore(store)
    this.#store = { ...guarded, agents: watchAgents(guarded.agents) }
    this.#storeError = undefined
    this.#knownOwners.clear()
  }

  /** Stop using the attached store; routes answer 503 until the next `attachStore`. */
  detachStore(): void {
    this.#store = undefined
    this.#knownOwners.clear()
  }

  /**
   * Record that the store could not start; routes answer 503 with `message`.
   * @param message - start failure shown to clients.
   */
  failStore(message: string): void {
    this.#store = undefined
    this.#storeError = message
    this.#knownOwners.clear()
  }

  /**
   * Whether requests can be served: the store is attached, still opening, or failed to start.
   * @returns the state, with the start failure's message when it failed.
   */
  storeStatus(): { state: 'ready' } | { state: 'starting' } | { state: 'failed'; error: string } {
    if (this.#store !== undefined) return { state: 'ready' }
    return this.#storeError === undefined ? { state: 'starting' } : { state: 'failed', error: this.#storeError }
  }

  /** The attached store; a detach during a request surfaces as a store outage. */
  private requireService(record: EnvironmentRecord): void {
    const services = this.sandboxServices
    if (services === undefined || record.provider !== 'sandbox') return
    const id = record.provider_metadata['service_id'] ?? services.serviceOf(record.provider_metadata['sandbox_id'] ?? '')
    if (id === undefined || services.get(id) === undefined) throw new AgentsApiRequestError(`${services.notConnected(id).message}. This chat cannot run until it is connected again.`, 409, 'sandbox_service_not_connected')
  }

  private attachments: () => AttachmentsPort | undefined = () => undefined

  /** A live chat's own tools for one run of an agent brain. */
  private chatTools(sessionId: string, runId: string, signal: AbortSignal): AgentryCall | undefined {
    const running = this.ctx.agents.get(SessionId(sessionId))
    return running === undefined ? undefined : agentryTools({
      ctx: this.ctx, agent: running, sessionId, runId, signal, ask: (id, request) => this.approvals.ask(id, request),
      // A bot hands work to other bots; a helper of the agent's own cannot be one of them.
      ...(isBotAgent(this.sessionRegistry.get(sessionId)?.projector.base.agent ?? {}) ? { also: ['delegate'] } : {}),
      picture: async (attachment) => {
        const stored = await this.attachments()?.readImage(attachment)
        if (stored === undefined) throw new Error('no attachment store')
        return { data: stored.data, mediaType: stored.ref.mediaType }
      },
    })
  }

  /** What bots ask of the sandbox services. Without a list of them there is the one provider, or none. */
  private get computerServices(): ComputerServices | undefined {
    if (this.sandboxServices !== undefined) return this.sandboxServices
    if (this.sandboxes.get('sandbox') !== undefined) return undefined
    return { defaultFor: () => null, serviceOf: () => undefined, get: () => undefined, notConnected: () => new Error('No sandbox service is connected') }
  }

  private get store(): Store {
    if (this.#store === undefined) throw new StoreUnavailableError(this.#storeError ?? 'agents store is not attached')
    return this.#store
  }

  /**
   * Dispatch one HTTP request under the configured prefix.
   * @param req - incoming request.
   * @param res - outgoing response.
   */
  async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const began = performance.now()
    let pattern = 'other'
    // `close` also comes when the client goes away first.
    res.once('close', () => {
      this.ops.metrics.request(METHODS.has(req.method ?? '') ? req.method! : 'other', pattern, res.statusCode, (performance.now() - began) / 1000, String(res.getHeader('content-type') ?? '').startsWith('text/event-stream'))
    })
    await this.answer(req, res, (found) => { pattern = found })
  }

  private async answer(req: IncomingMessage, res: ServerResponse, matched: (pattern: string) => void): Promise<void> {
    // The one route without a bearer token: a workflow's webhook address carries its own secret.
    const hook = req.method === 'POST' ? /\/agents\/workflows\/hooks\/([\w-]+)\/([\w-]+)\/?$/.exec(new URL(req.url ?? '/', 'http://localhost').pathname) : null
    if (hook !== null) {
      if (this.#store === undefined) storeUnavailable(res, this.#storeError ?? 'agents store is opening')
      else await this.workflowRoutes.hook(req, res, hook[1]!, hook[2]!)
      return
    }
    // Redeeming a pairing code needs no key (the code is the credential); the other device routes do.
    if (this.deviceRoutes !== undefined && req.method === 'POST' && new URL(req.url ?? '/', 'http://localhost').pathname.replace(/\/+$/, '') === `${this.prefix}/agents/devices/redeem`) {
      await this.deviceRoutes.redeem(req, res)
      return
    }
    // The same for Agentry Link on a person's computer, at the path it knows from a sandbox service.
    if (req.method === 'POST' && this.#store !== undefined && new URL(req.url ?? '/', 'http://localhost').pathname.replace(/\/+$/, '') === `${this.prefix}/computers/link`) {
      const { code, name } = await readBody(req)
      const { status, body } = await this.computerLink.link(code, name)
      json(res, status, body)
      return
    }
    // The other route without a key: the server descriptor, so a client can check an address before sending a key.
    if (req.method === 'GET' && new URL(req.url ?? '/', 'http://localhost').pathname.replace(/\/+$/, '') === `${this.prefix}/agents/server`) {
      this.serverRoutes.show(res)
      return
    }
    const auth = requireAnyRole(await this.authenticator.authenticate(req), ['agentry-user', 'agentry-admin'])
    if (!auth.ok) {
      this.rejectAuth(res, auth)
      return
    }
    const { principal } = auth
    if (this.#store === undefined) {
      storeUnavailable(res, this.#storeError ?? 'agents store is opening')
      return
    }
    try {
      await fromDevice(req, principal.owner, () => this.dispatch(req, res, principal, matched))
    } catch (error: unknown) {
      if (error instanceof StoreUnavailableError) {
        if (res.headersSent) res.end()
        else storeUnavailable(res, error.message)
        return
      }
      throw error
    }
  }

  private async dispatch(req: IncomingMessage, res: ServerResponse, principal: Principal, matched?: (pattern: string) => void): Promise<void> {
    if (!this.#knownOwners.has(principal.owner)) {
      await this.store.ensureOwner(principal.owner)
      this.#knownOwners.add(principal.owner)
    }
    const url = new URL(req.url ?? '/', `http://${req.headers.host ?? 'localhost'}`)
    const method = (req.method ?? 'GET').toUpperCase()
    const pathname = normalizePath(url.pathname)
    const subpath = pathname.startsWith(this.prefix)
      ? normalizePath(pathname.slice(this.prefix.length) || '/')
      : pathname

    for (const route of this.routes) {
      if (route.method !== method) continue
      if (!route.pattern.includes(':') && !route.pattern.includes('*')) {
        if (subpath === route.pattern) {
          matched?.(route.pattern)
          await route.handler(req, res, url, {}, principal)
          return
        }
        continue
      }
      const params = matchRoute(route.pattern, subpath)
      if (params) {
        matched?.(route.pattern)
        await route.handler(req, res, url, params, principal)
        return
      }
    }
    notFound(res, `Cannot ${method} ${pathname}`)
  }

  /** Runs a route here as `principal`, without going over the network. */
  private callAs(principal: Principal, headers: IncomingMessage['headers'] = {}): Call {
    return (method, path, body) => new Promise((resolve, reject) => {
      const inner = Object.assign(Readable.from(body === undefined ? [] : [Buffer.from(JSON.stringify(body))]), { method, url: `${this.prefix}${path}`, headers }) as unknown as IncomingMessage
      let status = 200
      const out = {
        req: { headers: {} },
        headersSent: false,
        setHeader() {},
        writeHead(code: number) { status = code; return out },
        end(text?: string) { resolve({ status, body: text === undefined ? undefined : JSON.parse(String(text)) as unknown }) },
      }
      this.dispatch(inner, out as unknown as ServerResponse, principal).catch(reject)
    })
  }

  /** The workflows MCP endpoint: each tool runs a route here as the caller. */
  private async workflowMcp(req: IncomingMessage, res: ServerResponse, principal: Principal): Promise<void> {
    // The webhook address a tool reports is built from how the client reached us.
    const headers = { host: req.headers.host, 'x-forwarded-proto': req.headers['x-forwarded-proto'] }
    const answer = await handleMcp(await readBody(req), this.callAs(principal, headers))
    if (answer === undefined) res.writeHead(202).end()
    else json(res, 200, answer)
  }

  private rejectAuth(res: ServerResponse, failure: Extract<AuthResult, { ok: false }>): void {
    if (failure.status === 401) res.setHeader('WWW-Authenticate', 'Bearer')
    json(res, failure.status, {
      error: {
        type: failure.status === 401 ? 'authentication_error' : 'permission_error',
        message: failure.message,
        code: failure.code,
      },
    })
  }

  // One-line delegates to the modules in `gateway/` for the callers that reach in: the other modules (through `makeHost`), tests and plugin rows.

  private defaultModelName(): string { return this.agentRoutes.defaultModelName() }

  private async hostToolCatalog(): Promise<ReadonlySet<string>> { return this.agentRoutes.hostToolCatalog() }

  private async activeProject(owner: OwnerId, id: string): Promise<OAIProject> { return this.projectRoutes.activeProject(owner, id) }

  /**
   * Schemas a new session can call.
   *
   * The web profile keeps model-facing tools on the default agent preset, so
   * the global `schemas()` view is empty. The default preset's scope (leased
   * through `acquireScope`) is that list. Profiles without a preset roster keep the global registry.
   */
  private async hostToolSchemas(): Promise<ReturnType<Context['tools']['getAll']>> {
    const get = (this.ctx as { get?: (name: string) => unknown }).get
    if (typeof get === 'function') {
      try {
        const presets = get.call(this.ctx, 'agentPresets') as {
          acquireScope?: (id?: string) => Promise<{ key: Parameters<Context['tools']['getAll']>[0] } & AsyncDisposable>
        } | undefined
        if (presets !== undefined && typeof presets.acquireScope === 'function') {
          const lease = await presets.acquireScope(AGENTRY_PRESET_ID)
          try {
            return this.ctx.tools.getAll(lease.key)
          } finally {
            await lease[Symbol.asyncDispose]()
          }
        }
      } catch {
        // No preset roster, or the default preset did not mount.
      }
    }
    try {
      return this.ctx.tools.getAll()
    } catch (error: unknown) {
      // A name with two definitions in the deciding scope throws (ToolCompositionError); the catalog route must still answer.
      this.ctx.logger.warn(`agents-api: tool catalog unavailable: ${error instanceof Error ? error.message : String(error)}`)
      return []
    }
  }

  /**
   * Registry view for the skill catalog. A session id selects that session's live
   * agent as scope and its workspace as cwd; otherwise the default preset's scope
   * and the owner's default workspace root (when it exists) apply.
   * @param owner - authenticated caller.
   * @param sessionId - requested session, if any.
   * @returns the view, or `undefined` when the session is not owned by `owner`.
   */
  private async resolveSkillTarget(owner: OwnerId, sessionId: string | undefined): Promise<SkillTarget | undefined> {
    let cwd: string | undefined
    if (sessionId !== undefined) {
      const row = await this.store.sessions.get(sessionId, owner)
      if (!row) return undefined
      cwd = this.sessionRegistry.get(row.id)?.workspace ?? await this.history.workspace(row.id)
      await this.setups.get(row.id)?.settled
      const live = this.ctx.agents.get(SessionId(row.id))
      if (live !== undefined) return { scope: live as SkillViewOptions['scope'], cwd }
    } else {
      const root = join(this.workspacesRoot, directorySegment(owner, 'owner'))
      cwd = await stat(root).then(info => info.isDirectory() ? root : undefined, () => undefined)
    }
    const presets = (this.ctx as { get?: (name: string) => unknown }).get?.call(this.ctx, 'agentPresets') as {
      acquireScope?: (id?: string) => Promise<{ key: SkillViewOptions['scope'] } & AsyncDisposable>
    } | undefined
    if (typeof presets?.acquireScope !== 'function') return { scope: undefined, cwd }
    const lease = await presets.acquireScope(AGENTRY_PRESET_ID)
    return { scope: lease.key, cwd, release: () => lease[Symbol.asyncDispose]() }
  }

  /**
   * Registry view for the command catalog: the session's live agent, else the
   * default preset scope. A session that is not live is not resumed to list.
   * @param owner - authenticated caller.
   * @param sessionId - requested session.
   * @returns the view, or `undefined` when the session is not owned by `owner`.
   */
  private async resolveCommandTarget(owner: OwnerId, sessionId: string): Promise<CommandTarget | undefined> {
    const row = await this.store.sessions.get(sessionId, owner)
    if (!row) return undefined
    await this.setups.get(row.id)?.settled
    const live = this.ctx.agents.get(SessionId(row.id))
    if (live !== undefined) return { scope: live }
    const presets = (this.ctx as { get?: (name: string) => unknown }).get?.call(this.ctx, 'agentPresets') as {
      acquireScope?: (id?: string) => Promise<{ key: object } & AsyncDisposable>
    } | undefined
    if (typeof presets?.acquireScope !== 'function') return { scope: undefined }
    const lease = await presets.acquireScope(AGENTRY_PRESET_ID)
    return { scope: lease.key, release: () => lease[Symbol.asyncDispose]() }
  }

  /** Drop cached command catalogs; called when the command registry or a session's preset changes. */
  invalidateCommands(): void {
    this.commandsApi.invalidate()
  }

  /**
   * The chat a coding card's run goes in: an inline agent named after the tool (the run is made by the tool, not the
   * model, so nothing here calls a model) in the card's sandbox, tagged with the card.
   */
  async createCodingCardChat(owner: OwnerId, card: KanbanCard): Promise<OAIAgentSession> {
    const coding = card.coding
    if (coding === null || coding === undefined) throw new Error(`card "${card.id}" has no coding tool`)
    const name = sandboxAdapter(coding.tool)?.name ?? coding.tool
    return this.createIdleSession(owner, {
      agent: { model: this.defaultModelName(), name, instructions: `You are the chat of a ${name} run for a Kanban card. The tool does the work; you only keep its record.` },
      metadata: cardChatMetadata(card, {}),
      environment: { type: 'sandbox', environment_id: coding.environment_id },
    })
  }

  async createIdleSession(owner: OwnerId, params: Omit<CreateSessionParams, 'input' | 'stream'>): Promise<OAIAgentSession> { return this.sessionCreate.createIdleSession(owner, params) }

  createChannelSession(owner: OwnerId, agentId: string | null, metadata: Record<string, string>): Promise<OAIAgentSession> {
    // Existing bindings made before agent selection was added use Agentry by default.
    return this.createIdleSession(owner, { agent_id: agentId ?? 'agentry', metadata })
  }

  /** Channel accounts paired with a bot talk in its own chat. */
  readonly channelBots = new ChannelBotChats({
    store: () => this.store,
    turns: () => this.roomTurns,
    direct: () => this.roomDirect,
    defaultModel: () => String(this.ctx.agentDefaultModel.currentSelection().model),
  })

  subscribeChannelSession(sessionId: string, listener: SessionListener): () => void {
    return this.sessionRegistry.subscribe(sessionId, listener)
  }

  async channelInput(owner: OwnerId, sessionId: string, text: string): Promise<void> {
    const row = await this.store.sessions.get(sessionId, owner)
    if (row === undefined) throw new Error('Channel session not found')
    await this.ensureLive(row)
    const event: OAIInputEvent = { type: 'agent.session.input.message', input: [{ role: 'user', content: [{ type: 'input_text', text }] }] }
    await this.sessionEvents.applyInputEvent(owner, row, event)
  }

  /** Turns of a live session, oldest first; empty when it is not live. */
  turnsOf(sessionId: string): readonly OAITurn[] { return this.sessionRegistry.get(sessionId)?.projector.turns ?? [] }

  /** Tells a resumed bot chat to carry on after a restart cut its turn off. */
  async continueAfterRestart(row: SessionIndexRow): Promise<void> {
    // An outside agent would take "carry on" as new input: its chat waits for the person.
    if (this.outside.route(configOf(row).agent) !== undefined) throw new Error('an outside agent does not carry on by itself')
    await this.assertNotPaused(row.ownerId, row.body?.metadata['bot_id'])
    return this.triggerTurn(row.id, CONTINUE_AFTER_RESTART)
  }

  /** Refuses work nobody asked a paused bot for just now (a schedule, a workflow, a restart). A plain agent's id passes. */
  private async assertNotPaused(owner: OwnerId, botId: string | null | undefined): Promise<void> {
    const paused = botId == null ? undefined : await pausedBotName(this.store, owner, botId)
    if (paused !== undefined) throw new Error(`${paused} is paused`)
  }

  /** Keeps the outcome of an answered or dropped action on whatever transcript recorded the question. */
  async recordActionOutcome(sessionId: string, actionId: string, outcome: ActionOutcome): Promise<void> {
    const row = await this.store.sessions.get(sessionId, 'any')
    if (row !== undefined) await recordRoomActionOutcome(this.store, row.ownerId, sessionId, actionId, outcome)
  }

  async channelApproval(owner: OwnerId, sessionId: string, approvalId: string, decision: 'approve' | 'deny'): Promise<'resolved' | 'not_found'> {
    if (await this.store.sessions.get(sessionId, owner) === undefined) return 'not_found'
    return this.approvals.answer(sessionId, approvalId, decision)
  }

  /**
   * Create a schedule for a bot room. The idle session carries the room delivery target as metadata so
   * the turn-end hook can post one result back into that room's transcript.
   */
  async createRoomSchedule(owner: OwnerId, input: RoomScheduleInput): Promise<{ id: string }> {
    const service = this.schedule()
    if (service === undefined) throw new Error('The scheduled-task service is not available in this profile')
    const environmentId = await this.botComputers?.environmentFor(owner, input.delivery.bot_id, input.delivery.room_id)
    const directory = environmentId ? await this.botComputers?.directoryFor(owner, input.delivery.bot_id, environmentId) : undefined
    const session = await this.createIdleSession(owner, {
      agent_id: input.delivery.bot_id,
      ...(environmentId ? { environment: { type: 'sandbox' as const, environment_id: environmentId, ...(directory === undefined ? {} : { directory }) } } : {}),
      metadata: { room_id: input.delivery.room_id, bot_id: input.delivery.bot_id, kind: 'room_schedule', schedule: 'true' },
    })
    const entry = await service.create({
      title: input.title,
      prompt: input.prompt,
      timing: input.timing as ScheduleTiming,
      target: { kind: 'session', sessionId: SessionId(session.id) },
    }, SessionId(session.id))
    return { id: String(entry.id) }
  }

  private async requireSession(res: ServerResponse, owner: OwnerId, sessionId: string): Promise<SessionIndexRow | undefined> { return this.sessionRoutes.requireSession(res, owner, sessionId) }

  private async changeSettings(row: SessionIndexRow, owner: OwnerId, body: UpdateSessionParams): Promise<OAIAgentSession | undefined> { return this.sessionRoutes.changeSettings(row, owner, body) }

  /** At the start: a move that was broken off is over, on both sides of it. */
  async recoverMoves(): Promise<void> {
    if (await this.moveOut?.recover(LOCAL as OwnerId) === true) this.ctx.logger.info('agents-api: a move to a server was broken off; the bots here go on')
    const gone = await this.moveIn?.recover() ?? 0
    if (gone > 0) this.ctx.logger.info(`agents-api: ${String(gone)} incomplete move(s) taken away`)
  }

  async discardSession(owner: OwnerId, sessionId: string): Promise<void> { return this.sessionRoutes.discardSession(owner, sessionId) }

  private async sessionPayload(
    session: OAIAgentSession,
    base: ProjectionBase,
    owner: OwnerId,
  ): Promise<OAIAgentSession & { session: OAIAgentSession; items: unknown[]; turns: unknown[] }> { return this.sessionEvents.sessionPayload(session, base, owner) }

  recordStatus(sessionId: string, status: SessionStatus, error: string | null): void { return this.sessionRoutes.recordStatus(sessionId, status, error) }

  setInteractionActions(sessionId: string, actions: readonly OAIRequiredAction[]): void { return this.sessionRoutes.setInteractionActions(sessionId, actions) }

  async statusWritesSettled(): Promise<void> { return this.sessionRoutes.statusWritesSettled() }

  applySessionEvent(sessionId: string, event: SessionEvent): void {
    this.keepPresented(sessionId, event)
    return this.sessionRoutes.applySessionEvent(sessionId, event)
  }

  /** Copy aside the files a turn handed over (`src/files/kept-files.ts`). */
  keepPresented(sessionId: string, event: SessionEvent): void {
    if ((event.type as string) === 'deliverables/presented') this.artifactRoutes.keep(sessionId, event.data)
  }

  async keptSettled(): Promise<void> { return this.artifactRoutes.keptSettled() }

  #modelProviders: ModelProvidersApi | undefined
  /** The server's model providers: its routes, and the address and key a decision model's call needs. */
  private get modelProviders(): ModelProvidersApi {
    return this.#modelProviders ??= new ModelProvidersApi(() => {
      const [llm, settings, credentials] = ['llm', 'settings', 'credentials'].map(name => (this.ctx as unknown as { get?: (name: string) => unknown }).get?.(name))
      return llm && settings && credentials ? { llm, settings, credentials } as ModelProviderServices : undefined
    }, fetch, () => this.store.modelKinds, owner => this.ownModels.list(owner), provider => this.sideModel.providerRemoved(provider))
  }

  #sideModel: SideModelApi | undefined
  /** The model for chat titles and learning. */
  private get sideModel(): SideModelApi {
    return this.#sideModel ??= new SideModelApi({
      settings: () => (this.ctx as unknown as { get?: (name: string) => unknown }).get?.('settings') as SideModelSettings | undefined,
      providerOf: async (model) => {
        if (((await this.store.modelKinds.all())[model] ?? 'chat') !== 'chat') return undefined
        const { provider, known } = await lookUpModel(this.ctx, model, String(this.ctx.agentDefaultModel.currentSelection().provider))
        // A model on one person's computer is not for everybody's chats.
        return known === false || provider === OWN_MODELS ? undefined : provider
      },
    })
  }

  private async agentOptionsFor(agent: OAIAgent): Promise<{ provider: string; model: string; reasoningEffort?: NonNullable<ReturnType<Context['agentDefaultModel']['currentSelection']>['reasoningEffort']> }> { return this.sessionCreate.agentOptionsFor(agent) }

  installDeps(): InstallDeps { return this.sessionSetup.installDeps() }

  async sweepSkills(): Promise<void> { return this.sessionSetup.sweepSkills() }

  /** Recovers interrupted workflow runs once, then starts scheduled ones; the plugin runs it on a timer. */
  async workflowTick(): Promise<void> { await this.workflowRunner.tick() }

  /** One kanban dispatcher pass for every owner with scheduled, ready or running cards; the plugin runs it about once a minute. */
  async kanbanTick(): Promise<void> { await this.kanbanDispatcher.tickAll() }

  /** After a restart: kanban cards whose chat is gone go back to ready. */
  async kanbanReclaim(): Promise<void> { await this.kanbanDispatcher.reclaim() }

  /**
   * Starts the card's agent in a new chat, tagged with the card so the card tools mount, and sends the prompt.
   * Settles `idle` when the turn ends with no open approval, `failed` when the chat fails or exceeds two hours.
   */
  private async startCardSession(owner: OwnerId, card: KanbanCard, prompt: string): Promise<CardSession> {
    const agent = await this.store.agents.get(owner, card.assignee!)
    if (agent === undefined) throw new Error(`agent ${card.assignee!} not found`)
    const refusal = this.outside.refusal(agent, 'card')
    if (refusal !== undefined) throw refusal
    // A card does not follow the owner's default: only Agentry's own loop has the card tools.
    const session = await this.createIdleSession(owner, { agent_id: card.assignee!, ...(agent.runs_on === undefined ? { agent: { runs_on: null } } : {}), metadata: cardChatMetadata(card, agent) })
    const row = await this.store.sessions.get(session.id, 'any')
    if (row === undefined) throw new Error(`session ${session.id} not found`)
    try {
      await this.sessionCreate.ensureLive(row)
    } catch (error: unknown) {
      await this.sessionRoutes.discardSession(owner, session.id)
      throw error
    }
    const settled = this.watchCardSession(session.id)
    return { sessionId: session.id, settled, begin: () => this.triggerTurn(session.id, prompt) }
  }

  /** A workflow's `code` step: its files in a fresh directory of one of the owner's sandboxes, removed afterwards. */
  private async runWorkflowCode(...[owner, sandboxId, files, command, opts]: Parameters<CodeStepDeps['run']>): ReturnType<CodeStepDeps['run']> {
    if (sandboxId === 'throwaway') {
      const images = runImagesFromEnv(process.env)
      const sandboxes = this.sandboxes.get('sandbox') as AgentrySandboxProvider | undefined
      if (images === undefined || sandboxes?.api === undefined) throw new Error('throwaway containers are not set up on this server; choose a sandbox')
      const runner = createRunner(sandboxes.api(`${owner}--code-run`), `${owner}--code-run`, images, `workflow-step-${opts.stepId}`, 1000)
      return await runner.command(files, command, opts.timeoutMs)
    }
    const record = await this.store.environments.get(owner, sandboxId)
    // `local` environments run on this server: code only ever runs in an isolated sandbox.
    if (record === undefined) throw new Error('that sandbox does not exist')
    if (record.provider !== 'sandbox') throw new Error('a code step runs only in an isolated sandbox, and this is not one; choose a sandbox on a sandbox service')
    if (!record.provider_metadata['sandbox_id']) throw new Error(`that sandbox failed to set up${record.error ? `: ${record.error}` : ''}`)
    const provider = this.sandboxes.require(record.provider) as AgentrySandboxProvider
    const directory = `.agentry/steps/${opts.stepId}`
    // Starts a stopped sandbox before files are written into it.
    await provider.exec(record, 'true', { signal: opts.signal })
    for (const [name, content] of Object.entries(files)) await provider.writeFile(record, `${directory}/${name}`, Buffer.from(content))
    const at = `'${`${provider.workspaceDir(record)}/${directory}`.replaceAll("'", "'\\''")}'`
    return provider.exec(record, `cd ${at} && ${command}; code=$?; cd / && rm -rf ${at}; exit $code`, { timeoutMs: opts.timeoutMs, signal: opts.signal })
  }

  /** Starts the owner's workflows a channel message triggers. @returns their titles. */
  channelWorkflows(owner: OwnerId, channel: string, text: string, messageId: string | undefined): Promise<string[]> {
    return this.workflowRoutes.message(owner, channel, text, messageId)
  }

  /** What a workflow's `agent` step needs from the gateway: a new chat, followed like a card's. */
  private workflowAgentDeps(): AgentStepDeps {
    return {
      createSession: async (owner, params) => {
        await this.assertNotPaused(owner, params.agent_id)
        const agent = await this.store.agents.get(owner, params.agent_id)
        const refusal = agent === undefined ? undefined : this.outside.refusal(agent, 'workflow')
        if (refusal !== undefined) throw refusal
        // A step does not follow the owner's default.
        return (await this.createIdleSession(owner, { ...params, ...(agent !== undefined && agent.runs_on === undefined ? { agent: { runs_on: null } } : {}) })).id
      },
      send: async (sessionId, text, files) => {
        const row = await this.store.sessions.get(sessionId, 'any')
        if (row === undefined) throw new Error(`session ${sessionId} not found`)
        await this.sessionCreate.ensureLive(row)
        await this.triggerTurn(sessionId, text, files.length === 0 ? undefined : await this.attachToChat(sessionId, await this.stageWorkflowFiles(row.ownerId, files)))
      },
      cancel: (sessionId) => {
        this.approvals.cancelAll(sessionId)
        this.ctx.agents.get(SessionId(sessionId))?.cancel({ kind: 'user' }, { keepInbox: true })
      },
      subscribe: (sessionId, listener) => this.sessionRegistry.subscribe(sessionId, listener as never),
      isBusy: sessionId => this.openDelegations.isOpen(sessionId),
      finalText: (sessionId) => {
        const items = this.sessionRegistry.get(sessionId)?.projector.items ?? []
        const last = items.findLast(item => item.type === 'message' && item.role === 'assistant' && item.subagent_id === undefined)
        const content = (last as { content?: Array<{ text?: string }> } | undefined)?.content ?? []
        return content.map(part => part.text ?? '').join('')
      },
    }
  }

  /** A workflow's files as uploads that a message can carry. */
  private async stageWorkflowFiles(owner: OwnerId, files: readonly WorkflowFile[]): Promise<string[]> {
    const { staging } = this
    if (staging === undefined) throw new Error('this server takes no files in chats (set uploads.dir)')
    const ids: string[] = []
    for (const file of files) {
      const { name, media_type: mediaType, data } = await this.workflowFiles.read(owner, file)
      const id = `file_${randomBytes(12).toString('hex')}`
      const { bytes, sha256 } = await staging.put(stagingKey(directorySegment(owner, 'owner'), id), Readable.from([data]), { maxBytes: data.byteLength })
      await this.store.files.insert({ id, ownerId: owner, name, mediaType, bytes, sha256, status: 'staged', sessionId: null, attachment: null, workspacePath: null, createdAt: new Date(), attachedAt: null })
      ids.push(id)
    }
    return ids
  }

  /** How a card's chat ends: `idle` at the end of a turn with no open approval, `failed` when it fails or runs past two hours. */
  private watchCardSession(sessionId: string): Promise<'idle' | 'failed'> {
    return watchCardTurn({ subscribe: (id, listener) => this.sessionRegistry.subscribe(id, listener as never), open: this.openDelegations }, sessionId)
  }

  async mountSessionPreset(agentCtx: Context, owner: OwnerId, environment: OAIEnvironmentConfig | undefined): Promise<Omit<BrowserSandbox, 'sessionId'> | undefined> { return this.sessionSetup.mountSessionPreset(agentCtx, owner, environment) }

  async mountBrowser(agentCtx: Context, resolved: OAIAgent, sandbox: BrowserSandbox | undefined): Promise<void> { return this.sessionSetup.mountBrowser(agentCtx, resolved, sandbox) }

  private buildAgentSetup(sessionId: string, resolved: OAIAgent, pending: PendingFunctionCalls, cwd: string, owner: OwnerId, environment?: OAIEnvironmentConfig, metadata?: Record<string, string>): AgentSetup { return this.sessionSetup.buildAgentSetup(sessionId, resolved, pending, cwd, owner, environment, metadata) }

  private async applyDelegateSetup(agentCtx: Context, config: { owner: string; agentId: string; sandbox?: { owner: string; sandboxId: string; workspace: string; environmentId?: string | undefined } }): Promise<void> { return this.sessionSetup.applyDelegateSetup(agentCtx, config) }

  /** Brings a session back after a restart. A message that arrives meanwhile shares this resume instead of racing it for the log. */
  async resumeSession(row: SessionIndexRow): Promise<void> { return this.sessionCreate.ensureLive(row) }

  private async defaultRunsOn(owner: OwnerId): Promise<OutsideDefault | undefined> {
    return this.outside.providers.length === 0 ? undefined : outsideDefault((await new CodingSettings(this.ownerSecrets).read(owner)).default_brain)
  }

  /** Bots follow the owner's default until they choose; saved agents do not. */
  private async withDefault(owner: OwnerId, agent: OAIAgent): Promise<OAIAgent> {
    if (!isBotAgent(agent) || hasChosen(agent)) return agent
    const standard = await this.defaultRunsOn(owner)
    if (standard !== undefined) return { ...agent, ...standard }
    const brain = await this.botBrain(owner, agent.id)
    return brain === undefined ? agent : { ...agent, brain }
  }

  /** A stored chat as its project sees it. */
  private async projectChat(row: Pick<SessionIndexRow, 'id' | 'ownerId' | 'projectId'>): Promise<ProjectChat> {
    const owner = row.ownerId as OwnerId
    const id = row.projectId === null ? undefined : (await this.sandboxOfSession(owner, row.id))?.record.provider_metadata['sandbox_id']
    return { owner, sessionId: row.id, projectId: row.projectId, sandboxId: typeof id === 'string' ? id : undefined }
  }

  /** Brings a session's agent to life for a message; a live one that mounted an older view of the coding tools is first replaced when nothing is running in it. */
  private async ensureLive(row: SessionIndexRow): Promise<void> {
    if (row.body !== null) this.outside.requireMounted(row.body.agent)
    await this.sessionRoutes.refreshIfStale(row)
    await this.projectContext.refresh(await this.projectChat(row))
    return this.sessionCreate.ensureLive(row)
  }

  async agentFor(sessionId: string): Promise<Agent | undefined> { return this.sessionCreate.agentFor(sessionId) }

  /**
   * The agent a scheduled delivery runs on. A delivery is refused when a spending limit is reached (a `limit_reached`
   * problem) or when the session cannot resume (a `schedule_failed` problem), so the run is not silently skipped.
   */
  async agentForSchedule(sessionId: string): Promise<Agent | undefined> {
    if (!this.features.enabled('bots')) {
      const row = await this.store.sessions.get(sessionId, 'any')
      if (row?.body?.metadata['room_id'] !== undefined || row?.body?.metadata['bot_id'] !== undefined) {
        // The feature is off: no problem for the Inbox. The delivery is skipped; DSH records it as failed.
        this.ctx.logger.info(`agents-api: scheduled delivery to session ${sessionId} skipped, bots are off`)
        throw new Error('Bots are turned off on this server')
      }
    }
    try {
      const row = await this.store.sessions.get(sessionId, 'any')
      // Inside the `try`: the refusal is raised as a `schedule_failed` problem, so a skipped run is seen.
      if (row !== undefined) await this.assertNotPaused(row.ownerId, row.body?.metadata['bot_id'] ?? row.agentId)
      // A brain answers on the person's own plan.
      if (row?.body == null || brainRoute(configOf(row).agent) === undefined) await this.usage.checkSession(sessionId, { problem: true })
      if (row !== undefined) {
        await this.sessionRoutes.refreshIfStale(row)
        await this.projectContext.refresh(await this.projectChat(row))
      }
      // A scheduled delivery counts as a message of a person for the coding-run limit.
      codingHost()?.budget.reset(sessionId)
      return await this.agentFor(sessionId)
    } catch (error: unknown) {
      if (!(error instanceof UsageLimitError) && !(error instanceof StoreUnavailableError)) this.problems.scheduleRefused(sessionId, error)
      throw error
    }
  }

  /** Note an event of a session whose events do not pass through `applySessionEvent` (a subagent's), so a busy parent is not stalled. */
  touchSession(sessionId: string): void { this.problems.touch(sessionId) }

  /** An agent looked back at a chat to learn from it, with success or not. */
  learningReviewed(owner: OwnerId, agentId: string): void { this.problems.learningReviewed(owner, agentId) }

  /** `GET /p/<slug>/<path>`: a published Agentry-link site. Public, static, no cookies. */
  async servePublished(req: IncomingMessage, res: ServerResponse): Promise<void> {
    await this.publishedRoutes.serve(req, res)
  }

  /** A desktop tool is about to run in this session: start the turn's screen recording if the bot records. */
  async desktopToolCalled(sessionId: string): Promise<void> { await this.replays.desktopToolCalled(sessionId) }

  /** The time-based problem checks (stalled sessions, long waits); the plugin runs it about once a minute. */
  async sweepProblems(): Promise<void> {
    try {
      await this.problems.sweep()
    } catch (error: unknown) {
      this.ctx.logger.warn(`agents-api: problem sweep failed: ${errorMessage(error)}`)
    }
    try {
      await this.replays.sweep()
    } catch (error: unknown) {
      this.ctx.logger.warn(`agents-api: replay sweep failed: ${errorMessage(error)}`)
    }
  }

  private async templateFor(owner: OwnerId, id: string): Promise<EnvironmentTemplate | undefined> { return this.environmentRoutes.templateFor(owner, id) }

  private async inlineFileRefs<T extends EnvironmentTemplateConfig>(owner: OwnerId, config: T): Promise<T> { return this.environmentRoutes.inlineFileRefs(owner, config) }

  /** Environments whose provider `create` runs in the background, by id; `deleted` is set when the owner deleted one meanwhile. */
  private readonly provisioning = new Map<string, { deleted: boolean }>()

  /** How a create that timed out waits for the service to finish a sandbox it kept making (tests shorten it). */
  environmentAdoption = { pollMs: 5000, maxMs: 15 * 60_000 }

  async provisionEnvironment(owner: OwnerId, raw: Record<string, unknown>, inline?: EnvironmentTemplateConfig, opts: { background?: boolean; metadata?: Record<string, string> } = {}): Promise<SdkEnvironment> { return this.environmentRoutes.provisionEnvironment(owner, raw, inline, opts) }

  private async getEnvironment(res: ServerResponse, params: Record<string, string>, owner: OwnerId): Promise<void> { return this.environmentRoutes.getEnvironment(res, params, owner) }

  private snapshotProvider(): AgentrySandboxProvider | undefined { return this.snapshotRoutes.snapshotProvider() }

  private async snapshotTarget(res: ServerResponse, params: Record<string, string>, owner: OwnerId): Promise<{ record: EnvironmentRecord; provider: AgentrySandboxProvider; sandboxId: string } | undefined> { return this.snapshotRoutes.snapshotTarget(res, params, owner) }

  /** The WebSocket of a person's computer: the desktop app's (`/agents/computers/socket`) or Agentry Link's (`/computers/socket`); registered by `index.ts`. */
  async computerSocket(kind: 'app' | 'link', req: IncomingMessage, socket: Duplex, head: Buffer): Promise<void> {
    if (this.#store === undefined) { refuseUpgrade(socket, 502, 'starting', 'Agentry is starting.'); return }
    if (kind === 'app') await this.computerLink.app(req, socket, head)
    else this.computerLink.linked(req, socket, head)
  }

  /** The `/agents/computers/view-socket` WebSocket upgrade (a shared window: live, or control by hand); registered by `index.ts`. */
  async viewSocket(req: IncomingMessage, socket: Duplex, head: Buffer): Promise<void> {
    if (this.#store === undefined) { refuseUpgrade(socket, 502, 'starting', 'Agentry is starting.'); return }
    await (this.#viewSocket ??= viewSocketHandler({ authenticator: this.authenticator, computers: this.computers }))(req, socket, head)
  }

  #viewSocket: ReturnType<typeof viewSocketHandler> | undefined

  /** The `/agents/screen-socket` WebSocket upgrade (a desktop's VNC); registered by `index.ts`. */
  screenSocket(req: IncomingMessage, socket: Duplex, head: Buffer): Promise<void> {
    return (this.#screenSocket ??= screenSocketHandler({
      authenticator: this.authenticator,
      environment: (owner, id) => this.store.environments.get(owner, id),
      provider: () => this.snapshotRoutes.snapshotProvider(),
    }))(req, socket, head)
  }

  #screenSocket: ReturnType<typeof screenSocketHandler> | undefined

  private sandboxFailure(res: ServerResponse, e: unknown): void { return this.snapshotRoutes.sandboxFailure(res, e) }

  browserToolGate(sessionId: string, name: string, signal?: AbortSignal): Promise<BrowserGateDecision> { return this.browserRoutes.browserToolGate(sessionId, name, signal) }

  browserLookNote(sessionId: string, name: string, isError: boolean): string | undefined { return this.browserRoutes.browserLookNote(sessionId, name, isError) }

  private async deleteEnvironmentsForSession(owner: OwnerId, sessionId: string): Promise<void> { return this.environmentRoutes.deleteEnvironmentsForSession(owner, sessionId) }

  private async destroyEnvironment(record: EnvironmentRecord): Promise<void> { return this.environmentRoutes.destroyEnvironment(record) }

  private async environmentJson(owner: OwnerId, record: EnvironmentRecord): Promise<SdkEnvironment> { return this.environmentRoutes.environmentJson(owner, record) }

  private providerOr400(res: ServerResponse, record: EnvironmentRecord): SandboxProvider | undefined { return this.environmentRoutes.providerOr400(res, record) }

  changesSettled(sessionId: string): Promise<void> { return this.artifactRoutes.changesSettled(sessionId) }

  private async sandboxTarget(sessionId: string): Promise<SandboxTarget | undefined> { return this.artifactRoutes.sandboxTarget(sessionId) }

  /** Whether the chat works, or one of its hand-overs does: its log and its folder are not to be changed under it. */
  private async isBusy(owner: OwnerId, sessionId: string): Promise<boolean> {
    return this.chatWorks(sessionId) || await hasOpenWork({ open: this.openDelegations, store: this.store }, owner, sessionId)
  }

  /** Whether the chat's own agent works, is being set up, or waits for work it handed over. */
  private chatWorks(sessionId: string): boolean {
    const live = this.sessionRegistry.get(sessionId)?.projector.status
    const agent = (this.handles.get(sessionId)?.agent as { status?: string } | undefined)?.status
    return live === 'in_progress' || live === 'requires_action' || (agent !== undefined && agent !== 'idle') || this.setups.has(sessionId) || this.openDelegations.isOpen(sessionId)
  }

  /** The shadow repository of the folder a chat works in: in its sandbox, else on this machine. */
  private async changesTarget(sessionId: string): Promise<Shadow | undefined> {
    const row = await this.store.sessions.get(sessionId, 'any')
    if (row === undefined) return undefined
    const { environment } = configOf(row)
    if (environment?.type === 'sandbox' && environment.environment_id !== undefined) {
      const record = await this.store.environments.get(row.ownerId, environment.environment_id)
      if (record === undefined) return undefined
      if (!runsOnHost(record.provider)) {
        const target = await this.sandboxTarget(sessionId)
        return target === undefined ? undefined : sandboxShadow(sessionId, target, record.id)
      }
    }
    if (this.undoDir === undefined) return undefined
    const original = this.sessionRegistry.get(sessionId)?.workspace ?? await this.history.workspace(sessionId)
    if (original === undefined) return undefined
    // The agent may have been moved to another folder (a worktree); a folder inside the chat's own is still the chat's.
    const live = this.ctx.get('agents')?.get(SessionId(sessionId))
    const now = live === undefined ? undefined : (this.ctx.get('workingDirectory') as { get(session: unknown): string } | undefined)?.get(live.session)
    const inside = now === undefined ? '' : relative(original, now)
    const folder = now === undefined || (inside !== '..' && !inside.startsWith(`..${sep}`) && !isAbsolute(inside)) ? original : now
    return hostShadow(this.undoDir, sessionId, folder)
  }

  /** Copies of files kept longer than 14 days are removed. */
  async sweepUndo(): Promise<void> {
    try {
      await this.changes.sweep()
    } catch (error: unknown) {
      this.ctx.logger.warn(`agents-api: could not remove old copies of files: ${errorMessage(error)}`)
    }
  }

  private async sessionFile(owner: OwnerId, sessionId: string, path: string): Promise<SessionFile | undefined> { return this.artifactRoutes.sessionFile(owner, sessionId, path) }

  private async attachFiles(owner: OwnerId, sessionId: string, fileIds: readonly string[], agent: OAIAgent): Promise<AttachedFiles> { return this.sessionEvents.attachFiles(owner, sessionId, fileIds, agent) }

  /** Whether the owner's environment on this sandbox is a Desktop (template or image), found by scanning their environments. */
  /**
   * `POST /agents/sessions/{id}/browser/open` with `url` (http or https): the person opens a page in the chat's browser
   * themselves, with the bot's (or chat's) own sign-ins, through the same tool the agent uses. For a chat on This computer
   * in the desktop app; elsewhere 409 `browser_unavailable` (a sandbox browser is driven by taking control).
   */
  private async openBrowserPage(req: IncomingMessage, res: ServerResponse, params: Record<string, string>, owner: OwnerId): Promise<void> {
    const sessionId = routeParam(params, 'session_id')
    const row = await this.requireSession(res, owner, sessionId)
    if (!row) return
    const body = await readBody(req)
    const url = webAddress(body['url'])
    if (url === undefined) return json(res, 400, { error: { type: 'invalid_request_error', code: 'bad_request', message: 'url must be an http or https address.' } })
    const agent = this.sessionRegistry.get(row.id)?.projector.base.agent ?? configOf(row).agent
    const cwd = this.sessionRegistry.get(row.id)?.workspace ?? await this.history.workspace(row.id)
    const chat = await this.sessionSetup.hostChat(owner, configOf(row).environment, isBotAgent(agent) ? agent.id : row.id, cwd, row.id)
    const browser = chat === undefined ? undefined : await this.sessionSetup.chatBrowser(agent, chat).catch(() => undefined)
    if (browser === undefined) return json(res, 409, { error: { type: 'invalid_request_error', code: 'browser_unavailable', message: 'This chat has no browser to open a page in.' } })
    const reply = await browserCaller(browser, AbortSignal.timeout(60_000))({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'browser_navigate', arguments: { url } } }).catch(() => undefined)
    const result = reply?.['result'] as { isError?: boolean } | undefined
    if (result === undefined || result.isError === true) return json(res, 502, { error: { type: 'api_error', code: 'browser_failed', message: 'The page could not be opened.' } })
    json(res, 200, { object: 'session.browser_open', session_id: sessionId, url })
  }

  private async sandboxIsDesktop(owner: OwnerId, sandboxId: string): Promise<boolean> {
    let after: string | undefined
    for (;;) {
      const page = await this.store.environments.list(owner, { limit: 100, order: 'asc', ...(after === undefined ? {} : { after }) })
      const record = page.data.find(candidate => candidate.provider_metadata['sandbox_id'] === sandboxId)
      if (record !== undefined) return isDesktopEnvironment(record)
      if (!page.has_more || page.last_id === null) return false
      after = page.last_id
    }
  }

  /**
   * The sandbox's browser for a coding run of the chat `rootSessionId`: none when the chat's agent has it off or the
   * sandbox has no browser (checked once, as for the chat); on a Desktop the screen's Chromium, else the chat's own port.
   */
  private async sandboxBrowserFor(owner: OwnerId, sandboxId: string, rootSessionId: string): Promise<{ port: number; desktop: boolean } | undefined> {
    const agent = this.sessionRegistry.get(rootSessionId)?.projector.base.agent
    if (browserMode(agent ?? {}, this.browserDefault) === 'off') return undefined
    const desktop = await this.sandboxIsDesktop(owner, sandboxId)
    if (desktop) return { port: browserPorts.pin(sandboxId, rootSessionId, DESKTOP_BROWSER_CDP_PORT), desktop }
    let probe = this.browserProbes.get(sandboxId)
    if (probe === undefined) {
      const provider = this.sandboxes.get('sandbox') as Partial<AgentrySandboxProvider> | undefined
      if (typeof provider?.api !== 'function') return undefined
      probe = this.sandboxHasBrowser(provider.api(owner).envd(sandboxId))
      this.browserProbes.set(sandboxId, probe)
    }
    const has = await probe.catch(() => { this.browserProbes.delete(sandboxId); return false })
    return has ? { port: browserPorts.acquire(sandboxId, rootSessionId), desktop } : undefined
  }

  /** Not in the desktop app: there an agent works in the folder the person chose, and asks. */
  private readonly hasRooms: boolean

  /** The agent's program that this server keeps, brought to the version in use; nothing when it is not installed here. */
  private async ownProgram(tool: CodingToolId): Promise<string | undefined> {
    return this.hasRooms && this.rooms.has(tool) ? await this.rooms.program(tool).catch(() => undefined) : undefined
  }

  /** What a bot answers with: its own choice (null: Agentry's loop on purpose), else the owner's default. */
  private async botBrain(owner: OwnerId, botId: string): Promise<{ tool: string; model?: string | null } | undefined> {
    const agent = await this.store.agents.get(owner, botId)
    if (agent !== undefined && hasChosen(agent)) return agent.brain ?? undefined
    return toolBrain((await new CodingSettings(this.ownerSecrets).read(owner).catch(() => undefined))?.default_brain)
  }

  /** Not in the desktop app: there a bot's brain works beside the chat (`room-direct.ts`), on this computer too. */
  private botAsksInChat(tool: string): boolean { return this.hasRooms && this.chatBrains.has(tool) }

  private async brainForTask(owner: OwnerId, agentId: string, environment: OAIEnvironmentConfig | undefined): Promise<{ provider: string; model: string } | undefined> {
    const agent = await this.store.agents.get(owner, agentId)
    if (agent === undefined || runsOutside(agent)) return undefined
    const brain = isBotAgent(agent) ? await this.botBrain(owner, agentId) : agent.brain
    if (brain == null || !this.botAsksInChat(brain.tool)) return undefined
    if (!await this.brainPlace(owner, environment, true)) throw new DelegationRefusal(`${agent.name ?? 'That agent'} answers with ${ADAPTERS.get(brain.tool as CodingToolId)?.name ?? brain.tool}, which has no place to work in this chat`)
    return brainRoute({ brain: { tool: brain.tool, model: brain.model ?? null, in_chat: true } })
  }

  private async settleBotBrain(owner: OwnerId, sessionId: string): Promise<boolean> {
    const row = await this.store.sessions.get(sessionId, owner)
    if (row?.body == null) return false
    const { agent, environment } = configOf(row)
    if (runsOutside(agent)) return false
    const wanted = await this.botBrain(owner, agent.id)
    const brain = wanted !== undefined && this.botAsksInChat(wanted.tool) ? wanted : undefined
    const now = brainRoute(agent) === undefined ? undefined : agent.brain
    if (now?.tool === brain?.tool && (now?.model ?? null) === (brain?.model ?? null)) return brain !== undefined
    if (brain !== undefined && !await this.brainPlace(owner, environment, true)) {
      const name = ADAPTERS.get(brain.tool as CodingToolId)?.name ?? brain.tool
      throw new AgentsApiRequestError(`${name} has no place to work here. Install it under Plugins, then Connect agents, or give this bot a sandbox.`, 409, 'brain_needs_place')
    }
    const next: OAIAgent = { ...agent, brain: brain === undefined ? null : { tool: brain.tool, model: brain.model ?? null, in_chat: true } }
    // Set up anew: with a brain the chat has no Vault secrets (`own-sandbox.ts`). Not while something it handed over still runs, whose result would be lost.
    if (!this.openDelegations.isOpen(sessionId)) {
      await this.sessionRoutes.stopLiveAgent(sessionId)
      this.sessionRegistry.unload(sessionId)
    }
    const updated = await this.store.sessions.update(sessionId, owner, { model: this.outside.modelId(next), body: { ...configOf(row), agent: next } })
    if (!updated) return false
    await this.sessionRoutes.applyLiveModel(updated, next, null)
    this.sessionRegistry.applyConfig(sessionId, configOf(updated))
    return brain !== undefined
  }

  private async brainPlace(owner: OwnerId, environment: OAIEnvironmentConfig | undefined, isBotChat = false): Promise<boolean> {
    if (isBotChat && !this.hasRooms) return false
    const record = environment?.type === 'sandbox' && environment.environment_id !== undefined ? await this.store.environments.get(owner, environment.environment_id) : undefined
    if (environment?.type === 'sandbox' && record?.provider !== 'host') return this.sandboxEnvironmentOf(owner, environment)
    // Only a folder Agentry made for the person: the agent may change all of it.
    const folder = record?.provider_metadata['workspace_directory'] ?? (environment?.type === 'local' ? environment.workspace_directory : undefined)
    const home = join(resolve(this.workspacesRoot), directorySegment(owner, 'owner')) + sep
    return this.hasRooms && (folder === undefined || resolve(folder).startsWith(home)) && this.rooms.has('claude-code') && await this.rooms.works()
  }

  /** Whether a session environment is an Agentry Sandbox environment. */
  private async sandboxEnvironmentOf(owner: OwnerId, environment: OAIEnvironmentConfig | undefined): Promise<boolean> {
    if (environment?.type !== 'sandbox' || environment.environment_id === undefined) return false
    const record = await this.store.environments.get(owner, environment.environment_id)
    return record?.provider === 'sandbox' && record.provider_metadata['sandbox_id'] !== undefined
  }

  /**
   * The Agentry Sandbox a session runs in, when its environment is one: its workspace lives
   * there, not on host disk (the host path is an empty placeholder).
   */
  private async sandboxOfSession(owner: OwnerId, sessionId: string): Promise<{ provider: AgentrySandboxProvider; record: EnvironmentRecord } | undefined> {
    const row = await this.store.sessions.get(sessionId, owner)
    const environment = row === undefined ? undefined : configOf(row).environment
    if (environment?.type !== 'sandbox' || environment.environment_id === undefined) return undefined
    const record = await this.store.environments.get(owner, environment.environment_id)
    if (record === undefined || record.provider_metadata['sandbox_id'] === undefined) return undefined
    const provider = this.sandboxes.get(record.provider) as Partial<AgentrySandboxProvider> | undefined
    if (typeof provider?.listEntries !== 'function') return undefined
    return { provider: provider as AgentrySandboxProvider, record }
  }

  /**
   * Whether the session's model route takes images: its `inputModalities` lists `image`, or lists nothing (the
   * permissive rule DSH's own prompt path applies). A failed lookup counts as no.
   * @param agent - session agent.
   */
  private async routeAcceptsImages(agent: OAIAgent): Promise<boolean> {
    try {
      const { provider, model } = await this.agentOptionsFor(agent)
      const info = await this.ctx.llm.resolveModelInfo(provider, model)
      return info.inputModalities === undefined || info.inputModalities.includes('image')
    } catch (error: unknown) {
      this.ctx.logger.warn(`agents-api: could not resolve model modalities: ${errorMessage(error)}`)
      return false
    }
  }

  /** Attaches staged files to a chat's next message, or says why the agent it runs on takes none. */
  private async attachToChat(sessionId: string, files: readonly string[]): Promise<AttachedFiles> {
    const row = await this.store.sessions.get(sessionId, 'any')
    if (row === undefined) throw new AgentsApiRequestError(`Session "${sessionId}" not found`, 404, 'resource_not_found')
    const agent = configOf(row).agent
    const refusal = this.outside.refusal(agent, 'files')
    if (refusal !== undefined) throw refusal
    return this.sessionEvents.attachFiles(row.ownerId, sessionId, files, agent)
  }

  private triggerTurn(sessionId: string, userText: string, attached?: AttachedFiles): Promise<void> { return this.sessionEvents.triggerTurn(sessionId, userText, attached) }
}

/**
 * Write the 503 answered while the store is opening, failed, or rejecting calls.
 * @param res - outgoing response.
 * @param message - outage detail.
 */
function storeUnavailable(res: ServerResponse, message: string): void {
  json(res, 503, { error: { type: 'server_error', message, code: 'store_unavailable' } })
}
