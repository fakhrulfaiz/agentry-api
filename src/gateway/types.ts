/** Public and shared types of the gateway. */

import type { SpeechLike } from '../voice/voice.ts'
import type { ServerIdentity } from '../server-identity.ts'
import type { ChannelHealth } from '../channels/config.ts'
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { ScheduleService } from '@deepseek-ai/dsh-schedule'
import type { SkillSummary, SkillViewOptions } from '@deepseek-ai/dsh-skill'
import type {} from '@deepseek-ai/dsh-agent-default-model'
import type {} from '@deepseek-ai/dsh-tools'
import type {} from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import type { OwnerId } from '../auth/authenticator.ts'
import type { ApprovalBridge } from '../approvals/approval-bridge.ts'
import { type SandboxPresets } from '../sandbox/presets.ts'
import { type EnvdClient } from '@agentry/sandbox/client'
import { type RelayProcess } from '../sandbox/browser-live.ts'
import { type GithubDeps } from '../skills/github.ts'
import { type BuiltinSkill } from '../skills/resolve.ts'
import type { ComposioRelay } from '../composio-relay.ts'
import type { ToolsConfig } from '../tool-presets.ts'
import { type BrowserMode } from '../mount-browser.ts'
import type { DelegatePresets } from '../delegate/presets.ts'
import { type CommandService } from '../commands.ts'
import { type AttachmentsPort } from '../files/attached.ts'
import { type FilesRuntime } from '../files/api.ts'
import { WireProjector, type ProjectionBase } from '../history/projector.ts'
import type { SessionHistory } from '../history/session-history.ts'
import type { ArtifactS3Config } from '../artifacts.ts'
import type { WorkspaceChangesLike } from '../history/turn-changes.ts'
import { type JobRegistryLike } from '../jobs.ts'
import { type OfficeToPdfLike } from '../render/office-api.ts'
import type { SandboxRegistry } from '../sandbox/registry.ts'
import type { OAIAgent } from '../types.ts'
import type { Principal } from '../auth/authenticator.ts'
import type { RoomTurnsLike } from '../room-turns.ts'
import type { ResolvedChannelsConfig } from '../channels/config.ts'
import type { FeatureId, Features } from '../features.ts'

export interface Route {
  method: string
  pattern: string
  /** The route belongs to this feature and is left out of the route table when the feature is off. */
  feature?: FeatureId
  handler: (
    req: IncomingMessage,
    res: ServerResponse,
    url: URL,
    params: Record<string, string>,
    principal: Principal,
  ) => Promise<void>
}

/** Backends wired by plugin apply. */
export interface GatewayOptions {
  /** Which optional features are on (default: all). */
  features?: Features
  /** Providers whose models are whole agents running outside Agentry (default none). */
  selfContainedProviders?: readonly string[] | undefined
  /** This server's identity for the public `GET /agents/server` (without it the route answers 404). */
  server?: ServerIdentity
  /** Where the models that people's computers share are kept over a restart. */
  computersFile?: string
  /** Where moves of bots between a computer and this server are kept (`move/`); without it nothing can be moved. */
  movesDir?: string
  /** Other computers paired with a one-time code (the local edition); absent: not offered. */
  devices?: import('../devices/devices.ts').DeviceKeys
  /** Whether platforms can post to this API (default true). Off in the local edition: channels other than polling ones are unavailable. */
  publicWebhooks?: boolean
  /** The web app's address (`AGENTRY_WEB_URL`), for Open links in notifications. */
  webUrl?: string
  /** Sends notifications to browsers. Tests give their own. */
  push?: Pick<import('../notify/push.ts').PushSender, 'publicKey' | 'send'> | undefined
  /** This API's public address (`AGENTRY_PUBLIC_URL`); turns on Agentry links for `publish_site`. */
  publicUrl?: string
  /** The address Agentry Link gets when it is not `publicUrl` (`AGENTRY_LINK_URL`): one that leads only `/v1/computers` here, such as the web app's. */
  linkUrl?: string
  /** Where Agentry-link sites are stored (`AGENTRY_PUBLISH_DIR`; default `<workspaces>/.published`). */
  publishDir?: string
  /** Netlify client (tests inject a fake). */
  netlify?: import('../publish/netlify.ts').NetlifyClient
  /** Vercel client (tests inject a fake). */
  vercel?: import('../publish/vercel.ts').VercelClient
  /** Minutes a running session may go without an event before it is a `stalled` problem (default 10; `AGENTRY_STALL_MINUTES`). */
  stallMinutes?: number
  /** Clock in milliseconds, for tests of usage periods and stall checks. */
  clock?: () => number
  /** The model price lookup; default reads the DSH catalog. Tests pass their own. */
  catalogPrice?: () => Promise<import('../usage/catalog-price.ts').CatalogPrice | undefined>
  /** Chat SDK adapter availability exposed without credentials. */
  channels?: ResolvedChannelsConfig
  /** Rebuilds configured Chat SDK adapters after an admin updates channel credentials. */
  restartChannelRuntime?: () => Promise<void>
  channelHealth?: () => ChannelHealth
  /** Limits of workflow runs; the defaults apply when absent. */
  workflow?: { maxConcurrentSteps: number; stepTimeoutMs: number; maxStepsPerRun: number }
  /** Sandbox providers for `/agents/environments`, by name, with a default. */
  sandboxes: SandboxRegistry
  /** Per-sandbox agent presets; sessions on Agentry Sandbox environments mount theirs. Absent: such sessions cannot start. */
  sandboxPresets?: SandboxPresets
  /** The connected sandbox services; absent: none can be added and the `sandbox` provider, if any, is the only one. */
  sandboxServices?: import('../sandbox/services.ts').SandboxServices
  /** Per-target presets for delegated children; absent means delegation cannot start a child. */
  delegatePresets?: DelegatePresets
  /** Owner ids that are admins (`resolveAdmins`); absent means nobody. */
  admins?: readonly string[]
  /** The Agentry Sandbox service for machine management: base URL and its admin key (absent: 501 `machines_not_configured`). */
  sandboxService?: { url: string; adminKey?: string }
  /** Fetch for the sandbox service's admin routes (tests point it at a fake). */
  adminFetch?: typeof fetch
  /** The log on disk; absent: the log routes answer 501. */
  logs?: import('../ops/logs.ts').LogBook
  /** DSH's stored sessions, read at call time, so a deleted chat's log goes too; absent leaves them. */
  sessionLogs?: () => import('../ops/session-files.ts').SessionLogs | undefined
  /** DSH's index of what was said in chats, for `GET /agents/search`. */
  sessionSearch?: () => Pick<import('@deepseek-ai/dsh-session-search').SessionSearchService, 'stream'>
  /** Root of `<owner>/<session>/` default session workspaces. */
  workspacesRoot: string
  /** Where a chat's brain works without a sandbox (tests). */
  brainRooms?: import('../coding/room.ts').Rooms
  /** The bundled runtime payload's `runtime.json`, for `GET /agents/environments/runtimes`; absent means none. */
  runtimeInfoPath?: string
  /** Reads items, turns, and wire events from the Session log. */
  history: SessionHistory
  /** Pending approvals and questions; the gateway answers, cancels, and deletes through it. */
  approvals: ApprovalBridge
  /** Room turn engine; tests inject a stub so route tests need no live model. */
  roomTurns?: RoomTurnsLike | undefined
  /** The Host schedule service when the profile provides one, read at call time. */
  schedule: () => ScheduleService | undefined
  /** The Host skill registry when the profile provides one, read at call time. */
  skills: () => { list: (options?: SkillViewOptions) => Promise<readonly SkillSummary[]> } | undefined
  /** Milliseconds the skill catalog is cached (`skills.cacheTtlSeconds` * 1000). */
  skillsTtlMs: number
  /** The Host command registry when the profile provides one, read at call time. */
  commands: () => CommandService | undefined
  /** Milliseconds the command catalog is cached (`commands.cacheTtlSeconds` * 1000). */
  commandsTtlMs: number
  /** Slash commands Agentry exposes (`commands.allow`); `undefined` exposes every Host command. */
  commandsAllow?: readonly string[]
  /** Agentry's built-in skills, loaded at plugin start; absent means none. */
  builtinSkills?: () => readonly BuiltinSkill[]
  /** Folder of installed skills (`skills.dir`); absent disables the Agentry skill provider's installed skills. */
  skillsRoot?: string
  /** Composio grant enforcement and send approvals (`composio` config). */
  composio?: { serverLabel: string; approvalVerbs: readonly string[]; approvalSlugs: readonly string[]; mcpUrl?: string }
  /** `secrets.key`: seals owners' connector keys; absent means the key routes answer 501 and no owner key is mounted. */
  secretsKey?: string | undefined
  /** The coding tools (`AGENTRY_CODING_TOOLS`); absent means none is on. */
  coding?: import('../coding/service.ts').CodingConfig | undefined
  /** Sign-in flows that replace the built-in ones, by tool (tests; a tool's own flow is registered in `coding/sign-in.ts`). */
  codingSignIns?: ReadonlyMap<import('../coding/adapter.ts').CodingToolId, import('../coding/sign-in.ts').SignInFlow> | undefined
  /** Hosts agent-import links may point at (`agents.importHosts`; default GitHub and gists). */
  importHosts?: readonly string[]
  /** Fetch for Composio connection lookups (tests point it at a fake). */
  composioFetch?: typeof fetch
  /** Relay that Composio MCP tools are pointed at so agent setup does not wait for the connector (`composio-relay.ts`). */
  composioRelay?: ComposioRelay
  /** Tool groups and presets, validated (`resolveToolsConfig`); absent means the shipped ones. */
  tools?: ToolsConfig
  /** What agents without a `browser` value do (`browser.default`: auto, on or off; `true`/`false` mean on/off; default auto). */
  browserDefault?: BrowserMode | boolean
  /** Whether the sandbox behind `envd` has the browser (default: runs `command -v playwright-mcp` as `agent`). */
  sandboxHasBrowser?: (envd: EnvdClient) => Promise<boolean>
  /** JSON file that keeps the tools sandboxes gave a chat (browser, desktop) across restarts; absent keeps them in memory only. */
  sandboxToolsFile?: string
  /** The sandbox stdio bridge program (tests); default `lib/sandbox-stdio-bridge.js`. */
  browserBridgePath?: string
  /** Most frames a second the live browser view sends (`browser.liveFps`, default 10, at most 15). */
  browserLiveFps?: number
  /** Starts the live-view relay in a sandbox (tests); default `startRelay`. */
  startBrowserRelay?: (envd: EnvdClient, port: number, intervalMs: number, recordingsDir?: string) => RelayProcess
  /** GitHub endpoints for skill imports (tests point it at a fake). */
  skillsGithub?: GithubDeps
  /** Host skill discovery sources hidden from the catalog (developer folders). */
  skillsHiddenSources?: readonly string[]
  artifacts?: ArtifactS3Config
  /** Staging bytes and limits for `/agents/files`; absent when `uploads.dir` is not configured (uploads answer 501). */
  files?: FilesRuntime
  /** The DSH attachment service when the profile provides one, read at call time. */
  attachments?: () => AttachmentsPort | undefined
  /** DSH's speech service; absent in a profile without it. */
  speech?: () => SpeechLike | undefined
  /** DSH's Office-to-PDF service when the profile provides one, read at call time (absent: renders answer 503). */
  officeToPdf?: () => OfficeToPdfLike | undefined
  /** DSH's workspace-changes service when the profile provides one, read at call time (absent: local chats list no changes). */
  workspaceChanges?: () => WorkspaceChangesLike | undefined
  /** `<DSH home>/agentry/undo`: the copies that let a person put back what an answer changed on this machine. */
  undoDir?: string
  /** DSH's background job registry (`ctx.jobs`), read at call time. */
  jobs?: () => JobRegistryLike | undefined
  /** Whether the self-learning plugin is loaded and enabled (`GET /agents/learning`); absent means no. */
  learningAvailable?: () => boolean
  /** The per-owner review limits the plugin enforces (shown by `GET /agents/learning/usage`). */
  learningLimits?: () => { reviewsPerDay: number; reviewTokensPerMonth: number } | undefined
  /** Test seam: replaces the chat the `/learn` route starts. */
  learningStart?: (owner: OwnerId, agentId: string, prompt: string) => Promise<string>
}

/** A session created by `provisionSession`: projector registered, agent live, index row written, no turn started. */
export interface ProvisionedSession {
  /** New session id. */
  sessionId: SessionId
  /** Live projector registered in the session registry. */
  projector: WireProjector
  /** Projection base the projector was built from. */
  base: ProjectionBase
  /** Resolved session agent. */
  resolved: OAIAgent
  /**
   * Background create only: start building the agent. Until it is live, requests
   * that need it wait; `first` is the queued first message, started once setup
   * ends (or dropped when a cancel or delete arrived meanwhile).
   */
  start?: (first?: QueuedFirstMessage) => void
}

/** The first message of a session whose agent is still being set up. */
export interface QueuedFirstMessage {
  /** Start the turn; the agent is live. */
  begin: () => void
  /** Drop the message (release staged files). */
  drop: () => void
}

/** An agent setup that runs after `POST /agents/sessions` answered. */
export interface SetupJob {
  /** Resolves (never rejects) once the agent is live or its setup failed. */
  readonly settled: Promise<void>
  /** Set by a cancel or delete during setup: the queued first message is dropped, not started. */
  dropQueued: boolean
}
