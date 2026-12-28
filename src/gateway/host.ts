/** The services of `AgentsGateway` that its modules use. */

import type { LiveWords } from '../coding/live-words.ts'
import type { FileStore } from '../files/file-store.ts'
import type { ProjectChat, ProjectContext } from '../project-context.ts'
import type { ProjectFiles } from '../project-files.ts'
import type { Call } from '../on-demand-tools.ts'
import type { ApprovalLevels } from './approval-levels.ts'
import type { AgentSetupHost } from '../agent-setup.ts'
import type { Vault } from '../secrets/vault.ts'
import type { ServerResponse } from 'node:http'
import type { Context } from '@deepseek-ai/cordis'
import type { AgentHandle, AgentSetup } from '@deepseek-ai/dsh-agent'
import type { ScheduleService } from '@deepseek-ai/dsh-schedule'
import type {} from '@deepseek-ai/dsh-agent-default-model'
import type {} from '@deepseek-ai/dsh-tools'
import type {} from '@deepseek-ai/dsh-llm'
import type { ApprovalBridge } from '../approvals/approval-bridge.ts'
import { type AgentrySandboxProvider } from '../sandbox/agentry-sandbox-provider.ts'
import { type EnvdClient } from '@agentry/sandbox/client'
import { SkillInvalidations } from '../skills/provider.ts'
import { TerminalHub } from '../sandbox/terminals.ts'
import type { HostTerminalHub } from '../local/host-terminals.ts'
import { BrowserLiveHub, type RelayProcess } from '../sandbox/browser-live.ts'
import { BrowserRecorder } from '../sandbox/browser-recording.ts'
import { DeliverablesCache } from '../history/deliverables-cache.ts'
import type { KeptFiles } from '../files/kept-files.ts'
import type { DeliverableEntry } from '../history/deliverables.ts'
import type { ShownApp } from '../history/apps.ts'
import { type GithubDeps } from '../skills/github.ts'
import { type BuiltinSkill } from '../skills/resolve.ts'
import type { ComposioRelay } from '../composio-relay.ts'
import type { ToolsConfig } from '../tool-presets.ts'
import type { ToolRoutes } from './tools.ts'
import type { SandboxToolCache } from '../sandbox-tool-cache.ts'
import { OwnerSecrets } from '../secrets/owner-secrets.ts'
import { LibrarySourcesApi } from '../agent-import/library.ts'
import { BuiltinLibraryApi } from '../agent-import/builtin-library.ts'
import { ConnectWatcher } from '../app-connect-watcher.ts'
import { type BrowserMode } from '../mount-browser.ts'
import { PendingFunctionCalls } from '../pending-function-calls.ts'
import { CommandsApi, type CommandService } from '../commands.ts'
import { AttachmentIngest, type AttachedFiles } from '../files/ingest.ts'
import type { FileSource } from '../files/content.ts'
import { WatchHub } from '../files/watch.ts'
import { SessionRegistry } from '../session-registry.ts'
import { type ProjectionBase } from '../history/projector.ts'
import type { SessionHistory } from '../history/session-history.ts'
import type { ArtifactS3Config } from '../artifacts.ts'
import type { ChangesRecorder } from '../history/changes-recorder.ts'
import type { Rewinds } from './rewinds.ts'
import { type SdkEnvironment } from '../environment/environment-compat.ts'
import type { SandboxProvider } from '../sandbox/contract.ts'
import type { SandboxRegistry } from '../sandbox/registry.ts'
import type { EnvironmentRecord, EnvironmentTemplate, EnvironmentTemplateConfig } from '../environment-types.ts'
import { type SessionIndexRow, type Store } from '../store/store.ts'
import type { OAIAgent, OAIAgentSession, OAIEnvironmentConfig, OAIProject, SessionStatus, UpdateSessionParams } from '../types.ts'
import type { OwnerId } from '../auth/authenticator.ts'
import type { UsageService } from '../usage/service.ts'
import type { ProblemsService } from '../usage/problems.ts'
import type { Notifier } from '../notify/service.ts'
import type { ReplayRecorder } from '../replay/recorder.ts'
import type { Features } from '../features.ts'
import type { PublishService } from '../publish/service.ts'
import type { RoomScheduleInput } from '../mount-bot-tools.ts'
import { type SetupJob } from './types.ts'
import type { DelegateSandbox, DelegatePresetLease } from '../delegate/presets.ts'
import type { SandboxPresetLease } from '../sandbox/presets.ts'
import type { OutsideDefault, SelfContained } from '../self-contained.ts'

/** Services every gateway module reaches through; the gateway supplies closures over its own state. */
export interface GatewayHost {
  /** Which optional features are on. */
  readonly features: Features
  /** Usage ledger, prices and spending limits. */
  readonly usage: UsageService
  /** Problems for the Inbox. */
  readonly problems: ProblemsService
  /** Storage, logs, tracing and metrics. */
  readonly ops: import('../ops/service.ts').Operations
  /** Sites published with `publish_site`. */
  readonly publish: PublishService
  /** Screen recordings of a bot's desktop turns. */
  readonly replays: ReplayRecorder
  readonly approvalLevels: ApprovalLevels
  /** Messages the owner through their paired channel accounts. */
  readonly notifier: Notifier
  readonly activeProject: (owner: OwnerId, id: string) => Promise<OAIProject>
  readonly agentOptionsFor: (agent: OAIAgent) => Promise<{ provider: string; model: string; reasoningEffort?: NonNullable<ReturnType<Context["agentDefaultModel"]["currentSelection"]>["reasoningEffort"]>; }>
  readonly approvals: ApprovalBridge
  readonly artifacts: ArtifactS3Config | undefined
  readonly keptFiles: KeptFiles
  readonly attachFiles: (owner: OwnerId, sessionId: string, fileIds: readonly string[], agent: OAIAgent) => Promise<AttachedFiles>
  readonly attachedStore: Store | undefined
  readonly allowedDesktopBrowsers: () => Promise<readonly string[]>
  readonly browserBridgePath: string | undefined
  /** Whether this owner may start programs of their own on this machine (`host-commands.ts`). */
  readonly mayRunHere: (owner: OwnerId) => boolean
  readonly browserDefault: BrowserMode
  readonly browserLive: BrowserLiveHub
  readonly browserProbes: Map<string, Promise<boolean>>
  readonly browserRecorder: BrowserRecorder
  /** The tools sandboxes gave a chat the last time the browser and desktop servers were mounted. */
  readonly sandboxTools: SandboxToolCache
  readonly buildAgentSetup: (sessionId: string, resolved: OAIAgent, pending: PendingFunctionCalls, cwd: string, owner: OwnerId, environment?: OAIEnvironmentConfig, metadata?: Record<string, string>) => AgentSetup
  readonly builtinLibraryApi: BuiltinLibraryApi
  readonly builtinSkills: () => readonly BuiltinSkill[]
  readonly changeSettings: (row: SessionIndexRow, owner: OwnerId, body: UpdateSessionParams) => Promise<OAIAgentSession | undefined>
  readonly commands: () => CommandService | undefined
  readonly commandsAllow: ReadonlySet<string> | undefined
  readonly commandsApi: CommandsApi
  readonly commandsRunning: Set<string>
  readonly composio: { serverLabel: string; approvalVerbs: readonly string[]; approvalSlugs: readonly string[]; mcpUrl?: string; }
  readonly composioRelay: ComposioRelay | undefined
  /** Tool groups and presets from server config (`tools:`). */
  readonly toolsConfig: ToolsConfig
  /** Tool discovery and presets (`gateway/tools.ts`). */
  readonly toolRoutes: ToolRoutes
  readonly connectWatcher: ConnectWatcher
  readonly ctx: Context
  readonly defaultModelName: () => string
  /** Providers whose models are whole agents running outside Agentry (`runs_on`). */
  readonly outside: SelfContained
  /** The agents that can answer inside a chat now (`coding/chat-brain.ts`); empty without the plugin `dsh-cli-agents`. */
  readonly chatBrains: ReadonlySet<string>
  /** Whether such an agent has a place to work in this environment: a sandbox, or a room on the server for a chat without one. */
  readonly brainPlace: (owner: OwnerId, environment: OAIEnvironmentConfig | undefined, isBotChat?: boolean) => Promise<boolean>
  /** Chats that were set up without something they may have now: asked at the next message (`refreshIfStale`). */
  readonly outdated: Map<string, () => Promise<boolean>>
  /** Children of chats that answer with a brain of their own (`coding/brain-children.ts`). */
  readonly brainChildren: import('../coding/brain-children.ts').BrainChildren
  /**
   * The model route of a bot's or saved agent's own brain, for a task in the place of the chat that asks; `undefined` when it has none.
   * @throws DelegationRefusal when that brain has no place to work there.
   */
  readonly brainForTask: (owner: OwnerId, agentId: string, environment: OAIEnvironmentConfig | undefined) => Promise<{ provider: string; model: string } | undefined>
  /** The outside agent the owner's default names, if it names one. */
  readonly defaultRunsOn: (owner: OwnerId) => Promise<OutsideDefault | undefined>
  /** The agent, on the owner's default when it is one that follows it and has not chosen where it runs. */
  readonly withDefault: (owner: OwnerId, agent: OAIAgent) => Promise<OAIAgent>
  /** The owner's "This computer" environment, where the API runs on the person's own machine; else `undefined`. */
  readonly thisComputer: (owner: OwnerId) => Promise<string | undefined>
  /** A chat model that can run now, when the server's own route has no key; `undefined` when that route works or nothing else does. */
  readonly standInModel: () => Promise<string | undefined>
  /** Delegated work still running per chat. */
  readonly openDelegations: import('../delegation/open.ts').OpenDelegations
  readonly delegatePresets: { acquire(owner: string, agentId: string, sandbox?: DelegateSandbox): Promise<DelegatePresetLease>; evictAgent(agentId: string): Promise<void>; registered: () => string[]; dispose(): Promise<void>; } | undefined
  readonly deleteEnvironmentsForSession: (owner: OwnerId, sessionId: string) => Promise<void>
  readonly deliverablesCache: DeliverablesCache<DeliverableEntry>
  readonly appsCache: DeliverablesCache<ShownApp>
  readonly destroyEnvironment: (record: EnvironmentRecord) => Promise<void>
  readonly discardSession: (owner: OwnerId, sessionId: string) => Promise<void>
  readonly ensureLive: (row: SessionIndexRow) => Promise<void>
  readonly environmentAdoption: { pollMs: number; maxMs: number; }
  readonly environmentJson: (owner: OwnerId, record: EnvironmentRecord) => Promise<SdkEnvironment>
  readonly fileSources: FileSource[]
  readonly getEnvironment: (res: ServerResponse, params: Record<string, string>, owner: OwnerId) => Promise<void>
  readonly handles: Map<string, AgentHandle>
  readonly history: SessionHistory
  readonly hostToolCatalog: () => Promise<ReadonlySet<string>>
  /** Calls a route here as the owner, for tools that do what the app does. */
  readonly callAs: (owner: OwnerId) => Call
  readonly hostToolSchemas: () => Promise<ReturnType<Context['tools']['getAll']>>
  readonly ingest: AttachmentIngest
  readonly inlineFileRefs: <T extends EnvironmentTemplateConfig>(owner: OwnerId, config: T) => Promise<T>
  readonly libraryApi: LibrarySourcesApi
  readonly ownerSecrets: OwnerSecrets
  /** The owner's Vault of keys and tokens for agents. */
  readonly vault: Vault
  readonly isWithoutSecrets: NonNullable<AgentSetupHost['isWithoutSecrets']>
  readonly pendingBySession: Map<string, PendingFunctionCalls>
  readonly providerOr400: (res: ServerResponse, record: EnvironmentRecord) => SandboxProvider | undefined
  readonly provisionEnvironment: (owner: OwnerId, raw: Record<string, unknown>, inline?: EnvironmentTemplateConfig, opts?: { background?: boolean; metadata?: Record<string, string>; }) => Promise<SdkEnvironment>
  readonly provisioning: Map<string, { deleted: boolean; }>
  readonly recordStatus: (sessionId: string, status: SessionStatus, error: string | null) => void
  readonly requireSession: (res: ServerResponse, owner: OwnerId, sessionId: string) => Promise<SessionIndexRow | undefined>
  readonly resuming: Map<string, Promise<void>>
  readonly routeAcceptsImages: (agent: OAIAgent) => Promise<boolean>
  readonly changes: ChangesRecorder
  /** Whether the chat works, or one of its hand-overs does. */
  readonly isBusy: (owner: OwnerId, sessionId: string) => Promise<boolean>
  readonly rewinds: Rewinds
  readonly sandboxEnvironmentOf: (owner: OwnerId, environment: OAIEnvironmentConfig | undefined) => Promise<boolean>
  readonly sandboxFailure: (res: ServerResponse, e: unknown) => void
  readonly sandboxHasBrowser: (envd: EnvdClient) => Promise<boolean>
  readonly sandboxOfSession: (owner: OwnerId, sessionId: string) => Promise<{ provider: AgentrySandboxProvider; record: EnvironmentRecord; } | undefined>
  readonly sandboxServices: import('../sandbox/services.ts').SandboxServices | undefined
  readonly directComputers: import('../computers/direct.ts').DirectComputers
  /** @throws AgentsApiRequestError 409 when the sandbox service of an environment is not connected (any more). */
  readonly requireService: (record: EnvironmentRecord) => void
  readonly computerServices: import('../bot-computer.ts').ComputerServices | undefined
  readonly sandboxPresets: { acquire(owner: string, sandboxId: string, workspace: string): Promise<SandboxPresetLease>; evict(sandboxId: string): Promise<void>; registered: () => string[]; dispose(): Promise<void>; } | undefined
  readonly sandboxes: SandboxRegistry
  readonly schedule: () => ScheduleService | undefined
  /** Create a room-delivery schedule for a maker bot (Task 12 refines the delivery). */
  readonly createRoomSchedule: (owner: OwnerId, input: RoomScheduleInput) => Promise<{ id: string }>
  readonly sessionPayload: (session: OAIAgentSession, base: ProjectionBase, owner: OwnerId) => Promise<OAIAgentSession & { session: OAIAgentSession; items: unknown[]; turns: unknown[]; }>
  readonly sessionRegistry: SessionRegistry
  /** What the agents that answer a chat are writing now. */
  readonly liveWords: LiveWords
  readonly setupFailures: Map<string, string>
  readonly setups: Map<string, SetupJob>
  readonly skillInvalidations: SkillInvalidations
  /** What each chat's project tells it. */
  readonly projectContext: ProjectContext
  readonly projectFiles: ProjectFiles
  /** A stored chat as its project sees it. */
  readonly projectChat: (row: Pick<SessionIndexRow, 'id' | 'ownerId' | 'projectId'>) => Promise<ProjectChat>
  /** A file in a chat's folder or sandbox (`ArtifactRoutes.sessionFile`). */
  readonly sessionFile: (owner: OwnerId, sessionId: string, path: string) => Promise<{ size: number; read(): Promise<Uint8Array> } | undefined>
  /** Uploads that no message carries yet; undefined when uploads are off. */
  readonly stagedFiles: FileStore | undefined
  readonly skillsGithub: GithubDeps | undefined
  readonly skillsRoot: string
  readonly snapshotProvider: () => AgentrySandboxProvider | undefined
  readonly snapshotTarget: (res: ServerResponse, params: Record<string, string>, owner: OwnerId) => Promise<{ record: EnvironmentRecord; provider: AgentrySandboxProvider; sandboxId: string; } | undefined>
  readonly startBrowserRelay: (envd: EnvdClient, port: number, intervalMs: number, recordingsDir?: string) => RelayProcess
  readonly statusWrites: Map<string, Promise<void>>
  readonly store: Store
  readonly templateFor: (owner: OwnerId, id: string) => Promise<EnvironmentTemplate | undefined>
  readonly terminals: TerminalHub
  /** Shells on "This computer" (local edition). */
  readonly hostTerminals: HostTerminalHub
  readonly triggerTurn: (sessionId: string, userText: string, attached?: AttachedFiles) => Promise<void>
  readonly watchHub: WatchHub
  readonly workspacesRoot: string
}
