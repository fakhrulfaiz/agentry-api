/**
 * OpenAI Agents API REST gateway for DeepSeek Harness.
 *
 * Official `OpenAI-Beta: agents=v1` routes implemented:
 * - Agents: `POST|GET /v1/agents`, `GET|POST|DELETE /v1/agents/{agent_id}`
 * - Host tools catalog: `GET /v1/agents/tools`
 * - Skill catalog: `GET /v1/agents/skills`
 * - Command catalog: `GET /v1/agents/commands`
 * - Files: `POST /v1/agents/files`, `GET /v1/agents/files/{file_id}/content`, `DELETE /v1/agents/files/{file_id}`
 * - Sessions: `POST|GET /v1/agents/sessions`, `GET|POST|DELETE /v1/agents/sessions/{session_id}`
 * - Events: `POST|GET /v1/agents/sessions/{session_id}/events`
 * - Items: `GET /v1/agents/sessions/{session_id}/items`
 * - Turns: `GET /v1/agents/sessions/{session_id}/turns`, `GET /v1/agents/sessions/{session_id}/turns/{turn_id}`
 * - Environments, artifacts, and subagents under the same prefix
 * - `GET /health` on the webserver, outside `/v1`: 200 once the store is open, 503 before or after a failed start
 *
 * Reference: https://developers.openai.com/api/docs/guides/agents-api
 *
 * @module @agentry/api
 */

import { screenActivity } from './screen/computer-use.ts'
import { hostComputerUse } from './screen/host-switch.ts'
import { fileURLToPath } from 'node:url'
import { existsSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { createHostBrowserProvider, resolvePlaywrightMcp } from './browser/host-browser.ts'
import { createHostProvider, defaultThisComputerFolder, HOST_PROVIDER } from './local/computer.ts'
import { loadBuiltins, type BuiltinSkill } from './skills/resolve.ts'
import { ComposioRelay, RELAY_ROUTE_PATH, relayEnabled } from './composio-relay.ts'
import { resolveToolsConfig, type ToolsConfigInput } from './tool-presets.ts'
import { DEFAULT_APPROVAL_VERBS } from './mount-composio.ts'
import { DEFAULT_COMPOSIO_MCP_URL } from './mount-owner-composio.ts'
import { validateSecretsKey } from './secrets/owner-secrets.ts'
import { DEFAULT_IMPORT_HOSTS } from './agent-import/fetch.ts'
import { LogBook } from './ops/logs.ts'
import type { SessionLogs } from './ops/session-files.ts'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { Context, Logger } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import type {} from '@deepseek-ai/dsh-host-webserver'
import type {} from '@deepseek-ai/dsh-agent'
import type {} from '@deepseek-ai/dsh-agent-default-model'
import type {} from '@deepseek-ai/dsh-tools'
import type {} from '@deepseek-ai/dsh-llm'
import type {} from '@deepseek-ai/dsh-user-approval'
import type {} from '@deepseek-ai/dsh-user-questions'
import type {} from '@deepseek-ai/dsh-session-query'
import type { SessionSearchService } from '@deepseek-ai/dsh-session-search'
import type {} from '@deepseek-ai/dsh-session-persistence'
import type { Session, SessionEvent } from '@deepseek-ai/dsh-session'
import { firstThen, type Authenticator, type OwnerId } from './auth/authenticator.ts'
import { API_KEY_HASH_PATTERN, createApiKeyAuthenticator, type ApiKeyEntry } from './auth/api-keys.ts'
import { createKeycloakAuthenticator } from './auth/keycloak.ts'
import { DeviceKeys } from './devices/devices.ts'
import { LOCAL_OWNER } from './local/bootstrap.ts'
import { createStaticKeyAuthenticator } from './auth/static-key.ts'
import { claimAgent, installApprovalBridge } from './approvals/approval-bridge.ts'
import { CallTracker } from './approvals/levels.ts'
import { bridgeChildSessionEvent, mintEventId } from './bridge.ts'
import { createLocalProvider, directorySegment } from './environment/local.ts'
import { resolveAdmins } from './gateway/machines.ts'
import { createRoutedSandboxProvider } from './sandbox/routed-provider.ts'
import { SandboxServices } from './sandbox/services.ts'
import { setCodingHost } from './coding/host.ts'
import { collectSandboxLeftover } from './sandbox/leftover.ts'
import { codingConfig } from './coding/service.ts'
import { agentryPresetRows, codingRows, createSandboxPresets, setSandboxCredentials, setSandboxPrepare, type PresetRegistryLike } from './sandbox/presets.ts'
import { createDelegatePresets, type DelegatePresets } from './delegate/presets.ts'
import { helperAgentOf, setDelegateRuntimeHost } from './delegate/host.ts'
import { copySkillsInto } from './sandbox/skills-copy.ts'
import { invalidateSandbox, setVaultSandboxRunner } from './secrets/vault-session.ts'
import { runInEnvd } from '@agentry/sandbox/client'
import { SandboxRegistry } from './sandbox/registry.ts'
import { DEFAULT_ALLOWED_MEDIA_TYPES, stagingDirectory, validateUploads, type UploadsConfig } from './files/config.ts'
import { createFilesystemFileStore, type FileStore } from './files/file-store.ts'
import { startSweeper } from './files/sweeper.ts'
import { AgentsGateway } from './gateway.ts'
import { packageVersion, resolveServerIdentity } from './server-identity.ts'
import type { ProviderRegistry } from './computers/models.ts'
import { leashSpeech } from './voice/leash.ts'
import type { SpeechLike } from './voice/voice.ts'
import { resolveFeatures, type FeatureId } from './features.ts'
import type { OfficeToPdfLike } from './render/office-api.ts'
import type { WorkspaceChangesLike } from './history/turn-changes.ts'
import { watchJobs, type JobRegistryLike } from './jobs.ts'
import { errorMessage } from './http.ts'
import { createSessionHistory } from './history/session-history.ts'
import { speedUpSessionLookup } from './history/session-lookup.ts'
import { LiveStream } from './history/live-stream.ts'
import { ToolCallStreamer } from './history/tool-stream.ts'
import { recoverSessions, recoveryUnavailable } from './recovery.ts'
import { resetStalePresence } from './bot-records.ts'
import { installScheduleResolver } from './schedule-resolver.ts'
import { learningTargetFor, provideSelfLearningApiHost, selfLearningAvailable, selfLearningLimits, watchSelfLearningAdapter } from './self-learning-adapter.ts'
import { CodeboxRemovedError, resolveRuntimeConfig, type RuntimeConfigInput } from './runtime-config.ts'
import { SessionRegistry } from './session-registry.ts'
import { migrate } from './store/migrate.ts'
import { openPostgresStore } from './store/postgres.ts'
import { openSqliteStore } from './store/sqlite/open.ts'
import { StoreStartError, type Store } from './store/store.ts'
import { channelStartError, resolveChannels, type ChannelHealth, type ResolvedChannelsConfig } from './channels/config.ts'
import { startChannelRuntime } from './channels/runtime.ts'
import type { Brains } from './coding/chat-brain.ts'
import { ChannelConfigVault } from './channels/vault.ts'

export * from './types.ts'
export * from './sse.ts'
export * from './agent-records.ts'
export * from './session-registry.ts'
export * from './items.ts'
export * from './http.ts'
export * from './input.ts'
export * from './bridge.ts'
export * from './history/projector.ts'
export * from './history/session-history.ts'
export * from './recovery.ts'
export * from './schedule-resolver.ts'
export * from './approvals/approval-bridge.ts'
export * from './session-resource.ts'
export * from './gateway.ts'
export { FEATURE_IDS, FeatureConfigError, resolveFeatures, type FeatureId, type Features } from './features.ts'
export * from './channels/catalog.ts'
export * from './channels/config.ts'
export * from './errors.ts'
export * from './pending-function-calls.ts'
export * from './mount-function-tools.ts'
export * from './mount-instructions.ts'
export * from './mount-mcp-tools.ts'
export * from './host-tools.ts'
export * from './environment-types.ts'
export * from './runtime-config.ts'
export * from './artifacts.ts'
export * from './files/config.ts'
export * from './files/file-store.ts'
export * from './files/names.ts'
export * from './files/sniff.ts'
export * from './files/content.ts'
export * from './files/note.ts'
export * from './files/ingest.ts'
export * from './files/item-parts.ts'
export * from './files/sweeper.ts'
export * from './files/attached.ts'
export * from './files/api.ts'
export * from './store/store.ts'
export { migrate, MigrationError } from './store/migrate.ts'
export { openPostgresStore } from './store/postgres.ts'
export * from './environment/provider.ts'
export { createLocalProvider, directorySegment } from './environment/local.ts'
export { SandboxRegistry, UnknownSandboxProviderError } from './sandbox/registry.ts'
export type { SandboxCapabilities, SandboxProvider, TemplateField } from './sandbox/contract.ts'
export { bearerToken, firstThen, ownerId, requireAnyRole, requireRole, unauthenticated } from './auth/authenticator.ts'
export type { AuthResult, Authenticator, OwnerId, Principal, Role as AuthRole } from './auth/authenticator.ts'
export { createKeycloakAuthenticator, type KeycloakAuthConfig } from './auth/keycloak.ts'
export { createStaticKeyAuthenticator } from './auth/static-key.ts'
export { createApiKeyAuthenticator, generateApiKey, hashApiKey, type ApiKeyEntry } from './auth/api-keys.ts'

/** Cordis plugin name. */
export const name = 'agents-api'

/** Host services required before routes can register. */
export const inject = ['webServer', 'sessions', 'agents', 'agentDefaultModel', 'tools', 'sessionQuery', 'sessionPersistence', 'llm', 'approval', 'userQuestions']

/** Resolved Keycloak settings: every field present after `Config` defaults. */
export interface ResolvedKeycloakConfig {
  issuer: string
  audience: string
  jwksTtlSeconds: number
  jwksCooldownSeconds: number
  algorithms: string[]
  clockToleranceSeconds: number
}

/** Resolved `auth` block: `Config` output with defaults applied. */
export interface ResolvedAuthConfig {
  mode: 'production' | 'apiKeys' | 'development'
  keycloak?: ResolvedKeycloakConfig
  devKey?: { key: string; owner: string; admin: boolean }
  apiKeys?: ApiKeyEntry[]
  /** Owner ids that may manage machines (`AGENTRY_ADMIN_OWNERS` when unset). */
  admins?: string[]
}

/** JWS algorithms accepted in `auth.keycloak.algorithms`. */
export const ALLOWED_ALGORITHMS: readonly string[] = ['RS256', 'RS384', 'RS512', 'PS256', 'PS384', 'PS512', 'ES256', 'ES384', 'ES512', 'EdDSA']

/** Plugin configuration as written in cordis.yml. `workspaces` is required; omitted artifact backends stay off and env fills them in. */
export interface Config extends RuntimeConfigInput {
  /** Authentication. Required: `production` verifies Keycloak tokens, `apiKeys` accepts named keys, `development` accepts a fixed key. */
  auth?: {
    /**
     * `production` requires `keycloak` and forbids `devKey` and `apiKeys`;
     * `apiKeys` requires a non-empty `apiKeys` list, accepts `keycloak` as a second credential, and forbids `devKey`;
     * `development` needs `devKey` or `keycloak` and forbids `apiKeys`.
     */
    mode: 'production' | 'apiKeys' | 'development'
    /** Keycloak realm verification. */
    keycloak?: {
      /** Realm issuer URL, matched against the token `iss`; JWKS lives at `${issuer}/protocol/openid-connect/certs`. */
      issuer: string
      /** Required token `aud`. */
      audience: string
      /** JWKS cache lifetime in seconds (default 600). */
      jwksTtlSeconds?: number
      /** Minimum seconds between JWKS refetches caused by an unknown `kid` (default 30). */
      jwksCooldownSeconds?: number
      /** Accepted JWS algorithms, non-empty subset of `ALLOWED_ALGORITHMS` (default `['RS256']`). */
      algorithms?: string[]
      /** Allowed clock skew in seconds (default 5). */
      clockToleranceSeconds?: number
    }
    /** Named API keys for simple self-hosting (mode `apiKeys`). Config holds hashes only; create entries with `pnpm keys:create`. */
    apiKeys?: ApiKeyEntry[]
    /** Owner ids that may manage machines (`GET /agents/me` `is_admin`, `/agents/admin/...`); env `AGENTRY_ADMIN_OWNERS` (comma-separated) when unset. Unset everywhere: in `development` mode the dev key's owner is the only admin, else nobody. */
    admins?: string[]
    /** Fixed development bearer key. */
    devKey?: {
      key: string
      /** Owner id the key acts as. */
      owner: string
      /** Grant the `agentry-admin` role (default true). */
      admin?: boolean
    }
  }
  /** Skill catalog served by `GET /agents/skills`. */
  skills?: {
    /** Seconds the catalog is cached in memory; 0 disables caching (default 60). Finite and non-negative. */
    cacheTtlSeconds?: number
    /** Folder of installed (library and private) skills (default `~/.dsh/agentry-skills`). */
    dir?: string
    /** Folder of Agentry's built-in skills (default this package's `skills/`). */
    builtinDir?: string
    /** Show skills from session workspaces' `.agents/skills` folders (default false). */
    workspaceSkills?: boolean
  }
  /** Composio connected apps: grant enforcement and approvals for writes on the user's behalf. */
  composio?: {
    /** MCP server label of the Composio tools (default `composio`). */
    serverLabel?: string
    /** Tool-slug words that mean a write; such calls ask first under `send_policy: ask` (default: send, create, update, delete and similar). */
    approvalVerbs?: string[]
    /** Extra tool slugs that always ask first (default none). */
    approvalSlugs?: string[]
    /** Composio's MCP endpoint, for owners' stored keys (default `https://connect.composio.dev/mcp`). */
    mcpUrl?: string
  }
  /**
   * Tool groups and Agentry presets (not DSH agent presets). Server defaults per kind of agent, then the preset an agent
   * follows, then the agent's own changes, then the chat's. Every group is `loaded` or `off`.
   * `defaults.<agent|bot|builtin>` maps group id to mode; `presets` adds to the shipped ones (an entry with a shipped id
   * replaces it); `defaultPreset` is what an agent with no `preset` follows (default `standard`).
   */
  tools?: ToolsConfigInput
  /** Agent import (`POST /agents/import`). */
  agents?: {
    /** Hosts import links may point at, https only (default github.com, raw.githubusercontent.com, gist.github.com, gist.githubusercontent.com). */
    importHosts?: string[]
  }
  /** Sealing of per-owner secrets (connector keys). Without `key` the key routes answer 501 `secrets_disabled`. */
  secrets?: {
    /** At least 32 bytes (`AGENTRY_SECRETS_KEY`, for example `openssl rand -base64 48`). Changing it makes stored keys unreadable. */
    key?: string
  }
  /** The web browser (Playwright MCP). It runs only inside Agentry Sandbox chats; there is no host browser. */
  browser?: {
    /** What agents whose `browser` field is absent or null get: `auto` (when the chat's sandbox has the browser), `on` or `off`; `true`/`false` mean on/off (default `auto`). */
    default?: 'auto' | 'on' | 'off' | boolean
    /** Most frames a second the live browser view (`/agents/sessions/{id}/browser/live`) sends, 1 to 15 (default 10). */
    liveFps?: number
  }
  /** Chat SDK channel adapters. Adapter credentials are server-side configuration only. */
  channels?: unknown
  /** Slash-command catalog served by `GET /agents/commands`. */
  commands?: {
    /** Seconds a catalog is cached in memory; 0 disables caching (default 60). Finite and non-negative. */
    cacheTtlSeconds?: number
    /** Command names Agentry lists and runs; others answer 404 (default `goal`, `plan`, `compact`, `export`). */
    allow?: string[]
  }
  /**
   * File uploads for chat attachments. Without `dir`, `POST /agents/files` answers 501 `uploads_disabled`.
   * Set `dir` to a directory outside `workspaces`; startup fails when it cannot be created or written.
   */
  uploads?: Partial<UploadsConfig>
  /** Limits of workflow runs. */
  workflow?: {
    /** Steps of one run that execute at the same time, 1 to 16 (default 4). */
    maxConcurrentSteps?: number
    /** How long an agent or model step may run, not counting a wait for the owner (default 30 minutes). */
    stepTimeoutMs?: number
    /** How often schedules are checked, at least 1000 (default 30000). */
    scheduleTickMs?: number
    /** Most step attempts one run may make (default 500). */
    maxStepsPerRun?: number
  }
  /** Optional areas, all on by default: `features: { bots: false }`. `AGENTRY_FEATURES_DISABLE` (comma list) wins. Unknown ids fail startup. */
  features?: Partial<Record<FeatureId, boolean>>
  /** Model providers whose models are whole agents that run outside Agentry (default none). Agents choose one with `runs_on`; see `src/self-contained.ts`. */
  selfContainedProviders?: string[]
  /** API path prefix (default `/v1`). */
  prefix?: string
  /** Agentry's database: exactly one of `url` (Postgres, the server edition) or `file` (SQLite, the local edition). */
  database?: {
    /** Postgres connection URL, for example `postgres://agentry:…@postgres:5432/agentry`. */
    url?: string
    /** SQLite database file; a relative path is under the DSH home (`DSH_HOME`, default `~/.dsh`). */
    file?: string
  }
  /** Rejected with `CodeboxRemovedError`: Codebox was removed. */
  codebox?: unknown
  /** Rejected: removed when records moved from JSON files to Postgres (`database.url`). */
  dataDir?: unknown
}

/** `Config` after validation: `auth`, `prefix`, `database`, and `workspaces` are always present; `codebox` and `dataDir` never are. */
export type ResolvedConfig = Omit<Config, 'auth' | 'prefix' | 'database' | 'codebox' | 'dataDir' | 'skills' | 'commands' | 'uploads' | 'composio' | 'browser' | 'channels' | 'workflow'> & {
  workflow: { maxConcurrentSteps: number; stepTimeoutMs: number; scheduleTickMs: number; maxStepsPerRun: number }
  auth: ResolvedAuthConfig
  browser: { default: 'auto' | 'on' | 'off' | boolean; liveFps: number }
  channels: ResolvedChannelsConfig
  skills: { cacheTtlSeconds: number; dir: string; builtinDir: string; workspaceSkills: boolean }
  commands: { cacheTtlSeconds: number; allow: string[] }
  composio: { serverLabel: string; approvalVerbs: string[]; approvalSlugs: string[]; mcpUrl: string }
  uploads: UploadsConfig
  prefix: string
  database: DatabaseConfig
}

/** Where Agentry keeps its records: Postgres (server edition) or a SQLite file (local edition). */
export type DatabaseConfig = { url: string } | { file: string }

/**
 * Pick the database from `database.url` / `database.file` (env `AGENTRY_DATABASE_URL` / `AGENTRY_DATABASE_FILE` in the bundled patch).
 * @param database - the `database` block; blank values count as unset.
 * @returns the one that is set; a relative file resolves against the DSH home.
 * @throws when neither or both are set.
 */
export function resolveDatabase(database: { url?: string | null; file?: string | null }): DatabaseConfig {
  const url = database.url?.trim() ?? ''
  const file = database.file?.trim() ?? ''
  if (url !== '' && file !== '') throw new Error('agents-api: set either "database.url" (Postgres) or "database.file" (SQLite), not both')
  if (url === '' && file === '') throw new Error('agents-api: "database.url" (Postgres) or "database.file" (SQLite) is required')
  if (url !== '') return { url }
  const home = process.env['DSH_HOME']?.trim()
  return { file: resolve(home === undefined || home === '' ? join(process.env['HOME'] ?? '', '.dsh') : home, file) }
}

/** Installed skills folder when `skills.dir` is not set. */
export const DEFAULT_SKILLS_DIR = `${process.env['HOME'] ?? ''}/.dsh/agentry-skills`

/** This package's `skills/` folder, beside `lib/` in a build and beside `src/` in a checkout. */
export const DEFAULT_BUILTIN_SKILLS_DIR = fileURLToPath(new URL('../skills/', import.meta.url))

/** Host skill sources hidden from Agentry: developer skill folders. `project-*` returns with `skills.workspaceSkills`. */
export const DEVELOPER_SKILL_SOURCES: readonly string[] = ['user-dsh', 'user-agents', 'project-dsh', 'project-agents']

/** Slash commands Agentry exposes by default; DSH's `/permission` and `/feedback` stay hidden. */
export const DEFAULT_COMMANDS_ALLOW: readonly string[] = ['goal', 'plan', 'compact', 'export']

/** Schemastery types `.default` as the object's value; `null` is how an optional nested object is left absent at runtime. */
const ABSENT = null as never

/** Validate and default plugin configuration. */
export const Config: z<Config, ResolvedConfig> = z.transform(z.object({
  auth: z.object({
    mode: z.union([z.const('production'), z.const('apiKeys'), z.const('development')]).required(),
    keycloak: z.object({
      issuer: z.string().required(),
      audience: z.string().required(),
      jwksTtlSeconds: z.number().default(600),
      jwksCooldownSeconds: z.number().default(30),
      algorithms: z.array(z.string()).default(['RS256']),
      clockToleranceSeconds: z.number().default(5),
    }).default(ABSENT),
    apiKeys: z.array(z.object({
      name: z.string().required(),
      owner: z.string().required(),
      roles: z.array(z.string()).required(),
      hash: z.string().required(),
    })).default(ABSENT),
    devKey: z.object({
      key: z.string().required(),
      owner: z.string().required(),
      admin: z.boolean().default(true),
    }).default(ABSENT),
    admins: z.array(z.string()).default(ABSENT),
  }).default(ABSENT),
  skills: z.object({
    cacheTtlSeconds: z.number().default(60),
    dir: z.string().default(DEFAULT_SKILLS_DIR),
    builtinDir: z.string().default(DEFAULT_BUILTIN_SKILLS_DIR),
    workspaceSkills: z.boolean().default(false),
  }).default({ cacheTtlSeconds: 60, dir: DEFAULT_SKILLS_DIR, builtinDir: DEFAULT_BUILTIN_SKILLS_DIR, workspaceSkills: false }),
  commands: z.object({
    cacheTtlSeconds: z.number().default(60),
    allow: z.array(z.string()).default([...DEFAULT_COMMANDS_ALLOW]),
  }).default({ cacheTtlSeconds: 60, allow: [...DEFAULT_COMMANDS_ALLOW] }),
  browser: z.object({
    default: z.union([z.boolean(), z.const('auto'), z.const('on'), z.const('off')]).default('auto'),
    liveFps: z.number().default(10),
  }).default({ default: 'auto', liveFps: 10 }),
  channels: z.any().default(ABSENT),
  tools: z.any().default(ABSENT),
  composio: z.object({
    serverLabel: z.string().default('composio'),
    approvalVerbs: z.array(z.string()).default([...DEFAULT_APPROVAL_VERBS]),
    approvalSlugs: z.array(z.string()).default([]),
    mcpUrl: z.string().default(DEFAULT_COMPOSIO_MCP_URL),
  }).default({ serverLabel: 'composio', approvalVerbs: [...DEFAULT_APPROVAL_VERBS], approvalSlugs: [], mcpUrl: DEFAULT_COMPOSIO_MCP_URL }),
  secrets: z.object({
    key: z.string(),
  }).default(ABSENT),
  agents: z.object({
    importHosts: z.array(z.string()).default([...DEFAULT_IMPORT_HOSTS]),
  }).default({ importHosts: [...DEFAULT_IMPORT_HOSTS] }),
  uploads: z.object({
    dir: z.string(),
    maxFileBytes: z.number().default(25 * 1024 * 1024),
    maxFilesPerMessage: z.number().default(10),
    maxMessageBytes: z.number().default(50 * 1024 * 1024),
    maxStagedBytesPerOwner: z.number().default(500 * 1024 * 1024),
    stagedTtlMinutes: z.number().default(1440),
    sweepIntervalMinutes: z.number().default(15),
    allowedMediaTypes: z.array(z.string()).default([...DEFAULT_ALLOWED_MEDIA_TYPES]),
  }).default({
    maxFileBytes: 25 * 1024 * 1024,
    maxFilesPerMessage: 10,
    maxMessageBytes: 50 * 1024 * 1024,
    maxStagedBytesPerOwner: 500 * 1024 * 1024,
    stagedTtlMinutes: 1440,
    sweepIntervalMinutes: 15,
    allowedMediaTypes: [...DEFAULT_ALLOWED_MEDIA_TYPES],
  } as UploadsConfig),
  workflow: z.object({
    maxConcurrentSteps: z.number().default(4),
    stepTimeoutMs: z.number().default(1_800_000),
    scheduleTickMs: z.number().default(30_000),
    maxStepsPerRun: z.number().default(500),
  }).default({ maxConcurrentSteps: 4, stepTimeoutMs: 1_800_000, scheduleTickMs: 30_000, maxStepsPerRun: 500 }),
  prefix: z.string().default('/v1'),
  features: z.dict(z.boolean()).default(ABSENT),
  selfContainedProviders: z.array(z.string()).default([]),
  database: z.object({
    url: z.string(),
    file: z.string(),
  }).required(),
  // Declared only so the transform can reject them by name.
  dataDir: z.any(),
  codebox: z.any(),
  workspaces: z.string().required(),
  artifacts: z.object({
    endpoint: z.string(),
    bucket: z.string(),
    prefix: z.string(),
    region: z.string(),
    accessKeyId: z.string(),
    secretAccessKey: z.string(),
  }).default(ABSENT),
  sandbox: z.object({
    url: z.string(),
    key: z.string(),
    adminKey: z.string().default(ABSENT),
  }).default(ABSENT),
}), (config) => {
  validateAuth(config.auth as ResolvedAuthConfig | undefined)
  const database = resolveDatabase(config.database as { url?: string | null; file?: string | null })
  if (typeof config.workspaces !== 'string' || config.workspaces.trim() === '') throw new Error('agents-api: "workspaces" must not be empty')
  const ttl = (config.skills as { cacheTtlSeconds: number }).cacheTtlSeconds
  if (!Number.isFinite(ttl) || ttl < 0) throw new Error('agents-api: "skills.cacheTtlSeconds" must be a finite number >= 0')
  const commandsTtl = (config.commands as { cacheTtlSeconds: number }).cacheTtlSeconds
  if (!Number.isFinite(commandsTtl) || commandsTtl < 0) throw new Error('agents-api: "commands.cacheTtlSeconds" must be a finite number >= 0')
  validateUploads(config.uploads as UploadsConfig)
  const workflow = config.workflow as ResolvedConfig['workflow']
  for (const [name, min, max] of [['maxConcurrentSteps', 1, 16], ['stepTimeoutMs', 1, 2_147_483_647], ['scheduleTickMs', 1000, 2_147_483_647], ['maxStepsPerRun', 1, 100_000]] as const) {
    const value = workflow[name]
    if (!Number.isInteger(value) || value < min || value > max) throw new Error(`agents-api: "workflow.${name}" must be an integer from ${String(min)} to ${String(max)}`)
  }
  validateSecretsKey((config.secrets as { key?: string } | undefined | null)?.key ?? undefined)
  if (config.codebox !== undefined && config.codebox !== null) throw new CodeboxRemovedError('the "codebox" config block')
  if (config.dataDir !== undefined && config.dataDir !== null) {
    throw new Error('agents-api: "dataDir" was removed; agents, environments, and the session index live in Postgres (database.url)')
  }
  resolveFeatures({ config: config.features ?? {} })
  return { ...config, database, features: config.features ?? {}, channels: resolveChannels(config.channels) }
}, true) as unknown as z<Config, ResolvedConfig>

/** Roles accepted in `auth.apiKeys[].roles`. */
const API_KEY_ROLES: readonly string[] = ['agentry-user', 'agentry-admin']

/**
 * Check `auth.apiKeys` entries.
 * @param apiKeys - entries from the `auth` block.
 * @throws when the list is empty, a name or owner is empty or a name repeats, a hash is not `sha256:` plus 64 lowercase hex characters, or roles are empty or unknown.
 */
function validateApiKeys(apiKeys: readonly ApiKeyEntry[]): void {
  if (apiKeys.length === 0) throw new Error('agents-api: auth.apiKeys must not be empty when auth.mode is "apiKeys"')
  const names = new Set<string>()
  apiKeys.forEach((entry, index) => {
    const where = `auth.apiKeys[${String(index)}]`
    if (!entry.name) throw new Error(`agents-api: ${where}.name must not be empty`)
    if (names.has(entry.name)) throw new Error(`agents-api: ${where} has duplicate name "${entry.name}"`)
    names.add(entry.name)
    if (!entry.owner) throw new Error(`agents-api: ${where}.owner must not be empty`)
    if (!API_KEY_HASH_PATTERN.test(entry.hash)) throw new Error(`agents-api: ${where}.hash must be "sha256:" followed by 64 lowercase hex characters`)
    if (entry.roles.length === 0) throw new Error(`agents-api: ${where}.roles must not be empty`)
    const unknown = entry.roles.filter(role => !API_KEY_ROLES.includes(role))
    if (unknown.length > 0) throw new Error(`agents-api: ${where}.roles has unsupported entries: ${unknown.join(', ')}`)
  })
}

/**
 * Check the `auth` block for contradictory or missing settings.
 * @param auth - validated `auth` block.
 * @throws when `auth` is missing, `keycloak.algorithms` is empty or names an unsupported algorithm, `production` lacks `keycloak` or sets `devKey` or `apiKeys`, `apiKeys` mode lacks valid entries or sets `devKey`, `development` has neither `devKey` nor `keycloak` or sets `apiKeys`, or `devKey.key` is empty.
 */
export function validateAuth(auth: ResolvedAuthConfig | undefined): void {
  if (auth === undefined) throw new Error('agents-api: "auth" is required (set auth.mode to production, apiKeys, or development)')
  const { mode, keycloak, devKey, apiKeys } = auth
  if (mode === 'production') {
    if (devKey !== undefined) throw new Error('agents-api: auth.devKey is not allowed when auth.mode is "production"')
    if (apiKeys !== undefined) throw new Error('agents-api: auth.apiKeys is not allowed when auth.mode is "production"; use mode "apiKeys"')
    if (keycloak === undefined) throw new Error('agents-api: auth.keycloak is required when auth.mode is "production"')
  } else if (mode === 'apiKeys') {
    if (devKey !== undefined) throw new Error('agents-api: auth.devKey is not allowed when auth.mode is "apiKeys"')
    if (apiKeys === undefined) throw new Error('agents-api: auth.apiKeys is required when auth.mode is "apiKeys"')
    validateApiKeys(apiKeys)
  } else {
    if (apiKeys !== undefined) throw new Error('agents-api: auth.apiKeys is not allowed when auth.mode is "development"; use mode "apiKeys"')
    if (devKey === undefined && keycloak === undefined) throw new Error('agents-api: auth.mode "development" needs auth.devKey or auth.keycloak')
  }
  if (keycloak !== undefined) {
    const unknown = keycloak.algorithms.filter(name => !ALLOWED_ALGORITHMS.includes(name))
    if (keycloak.algorithms.length === 0) throw new Error('agents-api: auth.keycloak.algorithms must not be empty')
    if (unknown.length > 0) throw new Error(`agents-api: auth.keycloak.algorithms has unsupported entries: ${unknown.join(', ')}`)
  }
  if (devKey !== undefined && !devKey.key) throw new Error('agents-api: auth.devKey.key must not be empty')
}

/**
 * Build the request authenticator from the resolved `auth` block.
 * @param auth - `auth` block from `Config` output.
 * @param warn - receives Keycloak rejection diagnostics.
 * @returns the authenticator for `auth.mode`: Keycloak; API keys, then Keycloak when `keycloak` is also set; or the dev key, then Keycloak when `keycloak` is also set.
 */
export function createAuthenticator(auth: ResolvedAuthConfig, warn: (message: string) => void): Authenticator {
  validateAuth(auth)
  const { keycloak, devKey, apiKeys } = auth
  const verifier = keycloak === undefined ? undefined : createKeycloakAuthenticator({ ...keycloak, warn })
  const local = apiKeys !== undefined
    ? createApiKeyAuthenticator(apiKeys)
    : devKey === undefined ? undefined : createStaticKeyAuthenticator(devKey)
  if (local !== undefined && verifier !== undefined) return firstThen(local, verifier)
  return (local ?? verifier)!
}

/** Whether the sign-in settings let in one owner only: a Keycloak realm can always have more. */
export function isOnePerson({ keycloak, devKey, apiKeys }: ResolvedAuthConfig): boolean {
  return keycloak === undefined && new Set(apiKeys?.map(entry => entry.owner) ?? (devKey === undefined ? [] : [devKey.owner])).size === 1
}

/**
 * Register the Agents API prefix route and Session-event bridge, then migrate,
 * open the Postgres store, and recover sessions that were running at shutdown
 * in the background. Scheduled deliveries (`schedule/resolve-agent`) to a
 * session in the index resume it through the gateway; the schedule service is
 * optional and read at call time. Until the store is open `/v1` answers 503
 * `store_unavailable`; when migration, connection, or recovery fails, a
 * `StoreStartError` is logged and `/v1` keeps answering 503 with its message.
 * @param ctx - plugin context with `webServer`, `sessions`, `agents`, `agentDefaultModel`, `tools`, `sessionQuery`, and `sessionPersistence`.
 * @param config - validated config.
 */
export function apply(ctx: Context, config: ResolvedConfig): void {
  const prefix = config.prefix
  const runtime = resolveRuntimeConfig(config)
  // Private to the service: not below the folders agents work in.
  const identityDir = 'file' in config.database
    ? dirname(config.database.file)
    : (config.uploads.dir?.trim() || join(process.env['DSH_HOME']?.trim() || join(process.env['HOME'] ?? '', '.dsh'), 'agentry'))
  // First, so the log on disk has the whole start.
  const logs = new LogBook(join(identityDir, 'logs'))
  const logFormat = { colors: false as const, maxLength: 8000 }
  ctx.logger.exporter({
    ...logFormat,
    levels: logs.levels,
    export: (message) => {
      let text: string
      try {
        text = Logger.format(logFormat as never, message)
      } catch {
        // A value that cannot be written as JSON.
        text = message.args.map(String).join(' ')
      }
      logs.write({ at_ms: message.ts, level: message.type, source: message.name, text })
    },
  })
  ctx.effect(() => () => { void logs.close() }, 'agents-api: log files')
  const stagingDir = stagingDirectory(config.uploads, runtime.workspacesRoot)
  const staging = stagingDir === undefined ? undefined : createFilesystemFileStore(stagingDir)
  const sessionRegistry = new SessionRegistry()
  const calls = new CallTracker()
  const approvals = installApprovalBridge(ctx, {
    claims: agent => claimAgent(agent, id => sessionRegistry.get(id) !== undefined),
    callOf: callId => calls.get(callId),
    composioPrefix: `mcp__${config.composio.serverLabel}__`,
    policy: async (claim, source) => await gateway.approvalLevels.policy(claim.sessionId, claim.subagentId === undefined ? undefined : helperAgentOf(source)),
    remember: async (sessionId, keys) => { await gateway.approvalLevels.remember(sessionId, keys) },
    onAuto: (sessionId, auto) => {
      sessionRegistry.emitEphemeral(sessionId, {
        type: 'agent.session.approval.auto',
        event_id: mintEventId(),
        session_id: sessionId,
        approval_id: auto.approvalId,
        tool_name: auto.toolName,
        ...(auto.callId === undefined ? {} : { call_id: auto.callId }),
        prompt: auto.prompt,
        decided_by: auto.decidedBy,
        ...(auto.subagentId === undefined ? {} : { subagent_id: auto.subagentId }),
      })
    },
    onChange: (sessionId, actions) => gateway.setInteractionActions(sessionId, actions),
    onResolved: (sessionId, actionId, outcome) => {
      void gateway.recordActionOutcome(sessionId, actionId, outcome).catch((error: unknown) => {
        ctx.logger.warn(`agents-api: could not record the outcome of ${actionId}: ${String(error)}`)
      })
    },
  })
  let builtinSkills: readonly BuiltinSkill[] = []
  void loadBuiltins(config.skills.builtinDir).then((loaded) => {
    builtinSkills = loaded
    if (loaded.length === 0) ctx.logger.warn(`agents-api: no built-in skills under ${config.skills.builtinDir}`)
  })
  const coding = codingConfig(process.env, message => ctx.logger.warn(message))
  const sandboxes = new SandboxRegistry('local')
  sandboxes.register(createLocalProvider(runtime.workspacesRoot))
  // The local edition (a SQLite file) also offers "This computer": the machine itself, in a folder the person chose.
  // A Postgres server can offer it too for one person's own machine: AGENTRY_HOST_PROVIDER=1 (off by default; on a shared
  // server every user would reach the server's own disk).
  const hostOnServer = process.env['AGENTRY_HOST_PROVIDER'] === '1'
  if ('file' in config.database || hostOnServer) {
    const appData = process.env['AGENTRY_APP_DATA_DIR']?.trim()
    const appDataDir = appData || ('file' in config.database ? dirname(config.database.file) : dirname(runtime.workspacesRoot))
    sandboxes.register(createHostProvider({
      dataDir: [appDataDir, ...(process.env['DSH_HOME']?.trim() ? [process.env['DSH_HOME'].trim()] : [])],
      home: process.env['AGENTRY_HOST_HOME']?.trim() || homedir(),
      profilesDir: appDataDir,
      browser: createHostBrowserProvider({ platform: process.platform, env: process.env, dataDir: appDataDir, exists: existsSync, playwrightMcp: () => resolvePlaywrightMcp(process.env, existsSync) }),
      defaultFolder: owner => defaultThisComputerFolder(runtime.workspacesRoot, owner),
    }))
  }
  const patch = fileURLToPath(new URL('../cordis.patch.yml', import.meta.url))
  const presetRows = agentryPresetRows(patch)
  const delegatePresets: DelegatePresets = createDelegatePresets({
    presets: () => ctx.get('agentPresets') as PresetRegistryLike | undefined,
    rows: () => presetRows,
  })
  ctx.effect(() => () => { void delegatePresets.dispose(); setDelegateRuntimeHost(undefined) })
  // The store is attached asynchronously.
  let sessionStore: Store | undefined
  // The connected sandbox services; the `sandbox` provider is there while at least one is.
  const sandboxServices = new SandboxServices({
    env: runtime.sandbox,
    store: () => sessionStore!.sandboxServices,
    secretsKey: config.secrets?.key ?? undefined,
    workspacesRoot: runtime.workspacesRoot,
    here: sandboxes.get(HOST_PROVIDER) !== undefined,
    onePerson: 'file' in config.database || isOnePerson(config.auth),
    warn: message => ctx.logger.warn(message),
  })
  const routedSandbox = createRoutedSandboxProvider(sandboxServices)
  let unregisterSandbox: (() => void) | undefined
  const syncSandboxProvider = () => {
    if (sandboxServices.size > 0) unregisterSandbox ??= sandboxes.register(routedSandbox)
    else {
      unregisterSandbox?.()
      unregisterSandbox = undefined
    }
  }
  syncSandboxProvider()
  sandboxServices.onChange(syncSandboxProvider)
  setSandboxCredentials(sandboxId => sandboxServices.credentials(sandboxId))
  ctx.effect(() => () => { setSandboxCredentials(undefined) })
  // Vault files are written through envd; values travel in the process environment, never in the script.
  setVaultSandboxRunner(async (owner, sandboxId, user, script, env) => await runInEnvd(routedSandbox.api(owner).envd(sandboxId), user, script, { env, timeoutMs: 30_000 }))
  ctx.effect(() => () => { setVaultSandboxRunner(undefined) })
  // Skills are copied whenever a sandbox's helper starts (first use, after a stop, reset or idle close).
  setSandboxPrepare(async (owner, sandboxId) => {
    invalidateSandbox(sandboxId)
    const copied = await copySkillsInto(routedSandbox.api(owner), sandboxId, [join(config.skills.dir, directorySegment(owner as OwnerId, 'owner')), config.skills.builtinDir])
    ctx.logger.info(`agents-api: sandbox ${sandboxId}: ${String(copied)} skill files copied`)
    await gateway.projectContext.sandboxStarted(sandboxId)
    // A sign-in file a coding run left behind when it ended hard (nothing else removes it), unless a run holds the sandbox.
    await collectSandboxLeftover(owner, sandboxId, message => { ctx.logger.warn(message) })
  })
  ctx.effect(() => () => { setSandboxPrepare(undefined) })
  const sandboxPresets = createSandboxPresets({
    presets: () => ctx.get('agentPresets') as PresetRegistryLike | undefined,
    rows: () => presetRows,
    // The coding provider in sandbox chats, only with AGENTRY_CODING_TOOLS (or AGENTRY_CLAUDE_CODE=1).
    ...(coding === undefined ? {} : { extraRows: codingRows }),
  })
  ctx.effect(() => () => { void sandboxPresets.dispose() })
  const relay = relayEnabled()
    ? new ComposioRelay({
      serverLabel: config.composio.serverLabel,
      origin: () => ctx.webServer.getOrigin(),
      cacheDir: process.env['AGENTRY_COMPOSIO_RELAY_CACHE_DIR'] ?? `${process.env['HOME'] ?? ''}/.dsh/agentry-composio-relay`,
      warn: message => ctx.logger.warn(message),
    })
    : undefined
  let restartChannelRuntime: (() => Promise<void>) | undefined
  let channelHealth: ChannelHealth = { state: 'off' }
  const features = resolveFeatures({ config: config.features, env: process.env['AGENTRY_FEATURES_DISABLE'] })
  // Platforms post to a public address; the local edition has none, so only polling channels run there (`AGENTRY_PUBLIC_WEBHOOKS=1` overrides).
  const publicWebhooks = process.env['AGENTRY_PUBLIC_WEBHOOKS'] === undefined || process.env['AGENTRY_PUBLIC_WEBHOOKS'] === '' ? 'url' in config.database : process.env['AGENTRY_PUBLIC_WEBHOOKS'] === '1'
  const server = resolveServerIdentity({ env: { id: process.env['AGENTRY_SERVER_ID'], label: process.env['AGENTRY_SERVER_LABEL'] }, dir: identityDir, version: packageVersion() })
  server.apiKeys = config.auth.mode !== 'production'
  // The local edition lets other computers pair with a one-time code; each gets its own key (see devices/devices.ts).
  const devices = 'file' in config.database ? new DeviceKeys({ dir: identityDir, owner: LOCAL_OWNER }) : undefined
  const baseAuth = createAuthenticator(config.auth, message => ctx.logger.warn(message))
  const gateway = new AgentsGateway(ctx, devices === undefined ? baseAuth : firstThen(baseAuth, devices.authenticator()), prefix, undefined, sessionRegistry, {
    features,
    selfContainedProviders: config.selfContainedProviders,
    server,
    computersFile: join(identityDir, 'computers.json'),
    movesDir: join(identityDir, 'moves'),
    ...(devices === undefined ? {} : { devices }),
    channels: config.channels,
    publicWebhooks,
    workflow: config.workflow,
    ...(process.env['AGENTRY_PUBLIC_URL'] === undefined || process.env['AGENTRY_PUBLIC_URL'].trim() === '' ? {} : { publicUrl: process.env['AGENTRY_PUBLIC_URL'].trim() }),
    ...(process.env['AGENTRY_LINK_URL'] === undefined || process.env['AGENTRY_LINK_URL'].trim() === '' ? {} : { linkUrl: process.env['AGENTRY_LINK_URL'].trim() }),
    ...(process.env['AGENTRY_PUBLISH_DIR'] === undefined || process.env['AGENTRY_PUBLISH_DIR'].trim() === '' ? {} : { publishDir: process.env['AGENTRY_PUBLISH_DIR'].trim() }),
    ...(process.env['AGENTRY_WEB_URL'] === undefined || process.env['AGENTRY_WEB_URL'].trim() === '' ? {} : { webUrl: process.env['AGENTRY_WEB_URL'].trim() }),
    ...(process.env['AGENTRY_STALL_MINUTES'] === undefined || !(Number(process.env['AGENTRY_STALL_MINUTES']) > 0) ? {} : { stallMinutes: Number(process.env['AGENTRY_STALL_MINUTES']) }),
    restartChannelRuntime: async () => { await restartChannelRuntime?.() },
    channelHealth: () => channelHealth,
    sandboxes,
    sandboxPresets,
    sandboxServices,
    delegatePresets,
    admins: resolveAdmins(config.auth),
    ...(runtime.sandbox === undefined ? {} : { sandboxService: { url: runtime.sandbox.url, ...(runtime.sandbox.adminKey === undefined ? {} : { adminKey: runtime.sandbox.adminKey }) } }),
    workspacesRoot: runtime.workspacesRoot,
    runtimeInfoPath: `${process.env['AGENTRY_OFFICE_RUNTIME'] ?? `${process.env['HOME'] ?? ''}/.dsh/office-runtime/primary-runtime`}/runtime.json`,
    history: createSessionHistory(ctx.sessionQuery, {
      persistence: () => {
        const persistence = ctx.sessionPersistence
        speedUpSessionLookup(persistence)
        return persistence
      },
      // Session ids are branded strings; the registry keys them by the plain id.
      isLive: id => ctx.sessions.get(id as Parameters<typeof ctx.sessions.get>[0]) !== undefined,
    }),
    approvals,
    schedule: () => ctx.get('schedule'),
    skills: () => ctx.get('skills'),
    skillsTtlMs: config.skills.cacheTtlSeconds * 1000,
    commands: () => ctx.get('commands'),
    commandsTtlMs: config.commands.cacheTtlSeconds * 1000,
    commandsAllow: config.commands.allow,
    builtinSkills: () => builtinSkills,
    skillsRoot: config.skills.dir,
    // Beside the skills folder (`~/.dsh` by default): the tools sandboxes give a chat, filled on each mount.
    sandboxToolsFile: join(dirname(config.skills.dir), 'agentry-sandbox-tools.json'),
    composio: config.composio,
    tools: resolveToolsConfig(config.tools ?? undefined),
    secretsKey: config.secrets?.key ?? undefined,
    coding,
    importHosts: config.agents?.importHosts ?? DEFAULT_IMPORT_HOSTS,
    ...(relay === undefined ? {} : { composioRelay: relay }),
    browserDefault: config.browser.default,
    browserLiveFps: config.browser.liveFps,
    skillsHiddenSources: DEVELOPER_SKILL_SOURCES.filter(source => !(config.skills.workspaceSkills && source.startsWith('project-'))),
    ...(runtime.artifacts === undefined ? {} : { artifacts: runtime.artifacts }),
    ...(staging === undefined ? {} : { files: { staging, limits: config.uploads } }),
    attachments: () => ctx.get('attachments'),
    speech: () => ctx.get('speechToText') as unknown as SpeechLike | undefined,
    officeToPdf: () => ctx.get('officeKit') as OfficeToPdfLike | undefined,
    workspaceChanges: () => ctx.get('workspaceChanges') as WorkspaceChangesLike | undefined,
    undoDir: join(process.env['DSH_HOME']?.trim() || join(homedir(), '.dsh'), 'agentry', 'undo'),
    jobs: () => ctx.get('jobs') as JobRegistryLike | undefined,
    learningAvailable: () => selfLearningAvailable(ctx),
    learningLimits: () => selfLearningLimits(ctx),
    logs,
    sessionLogs: () => ctx.sessionPersistence as unknown as SessionLogs | undefined,
    sessionSearch: () => {
      const index = ctx.get('sessionSearch') as unknown as SessionSearchService | undefined
      if (index === undefined) throw new Error('this host has no index of its chats (dsh-session-search-sqlite)')
      return index
    },
  })

  ctx.effect(() => () => {
    setCodingHost(undefined)
    void gateway.disposeClaudeSignIn()
  }, 'agents-api: coding tools')

  // Local models of people's computers: one more provider of DSH's general adapter, which tells the relay whose chat asks.
  ctx.inject(['piAiProviders'], (child) => {
    child.effect(() => gateway.ownModels.attach(child.get('piAiProviders') as ProviderRegistry), 'agents-api: models of people\'s computers')
  })
  ;(ctx.on as (event: string, listener: (call: { provider: string; sessionId?: unknown }, headers: Headers, next: () => Headers) => Headers) => unknown)(
    'llm-pi-ai/request-headers', (call, headers, next) => { gateway.ownModels.sign(call, headers); return next() },
  )

  // The plugin `dsh-cli-agents`, where it is installed: Claude Code then answers inside its chats.
  // Before DSH 0.4 had an index that skips broken chats, Agentry kept its own.
  ctx.inject(['sessionSearch'], (child) => {
    const old = (child.get('dshHomePath') as unknown as (...parts: string[]) => string)('agentry', 'search.db')
    for (const end of ['', '-wal', '-shm']) void rm(old + end, { force: true }).catch(() => undefined)
  })
  ctx.inject(['brains'], (child) => {
    child.effect(() => gateway.attachBrains((child as unknown as { brains: Brains }).brains), 'agents-api: agents that answer chats')
  })

  ctx.inject(['subprocess'], (child) => {
    child.effect(() => leashSpeech(child.subprocess as never), 'agents-api: speech program ends with the host')
  })

  // Job start, stop and finish reach the owning session's stream as ephemeral events (src/jobs.ts).
  ctx.inject(['jobs'], (jobsCtx) => {
    jobsCtx.effect(() => watchJobs(jobsCtx.get('jobs') as JobRegistryLike, (sessionId, event) => { sessionRegistry.emitEphemeral(sessionId, event) }, mintEventId), 'agents-api: job events')
  })

  if (staging !== undefined) ctx.effect(() => verifyStaging(staging, stagingDir!), 'agents-api: upload staging')

  const sweep = staging === undefined
    ? undefined
    : { staging, ttlMs: config.uploads.stagedTtlMinutes * 60_000, intervalMs: config.uploads.sweepIntervalMinutes * 60_000 }
  ctx.effect(() => openStore(ctx, config.database, gateway, sweep, async (attached) => {
    sessionStore = attached
    await sandboxServices.load()
    await gateway.ops.load()
    await gateway.screenRoutes.load()
    // DSH's computer use stays off while no agent or bot has the screen switch on (src/screen/host-switch.ts).
    const stopWatching = hostComputerUse.attach(ctx, attached, [LOCAL_OWNER as OwnerId])
    let stopChannels: () => Promise<void> = async () => undefined
    const reloadChannels = async () => {
      const stopCurrent = stopChannels
      stopChannels = async () => undefined
      await stopCurrent()
      const vault = new ChannelConfigVault(config.secrets?.key ?? undefined, () => attached.channelConfigs)
      const adapters = { ...config.channels.adapters }
      for (const saved of await attached.channelConfigs.list()) {
        const options = await vault.get(saved.provider)
        if (options) adapters[saved.provider] = { enabled: true, options }
      }
      const channels: ResolvedChannelsConfig = { enabled: config.channels.enabled || Object.values(adapters).some(adapter => adapter.enabled), adapters }
      channelHealth = { state: channels.enabled ? 'starting' : 'off' }
      if (!channels.enabled) return
      try {
        stopChannels = await startChannelRuntime({ ctx, config: channels, ...('url' in config.database ? { databaseUrl: config.database.url } : {}), ...(attached.channelState === undefined ? {} : { state: attached.channelState('agentry-channels') }), publicWebhooks, gateway, store: attached, features })
        channelHealth = { state: 'running' }
      } catch (error: unknown) {
        channelHealth = { state: 'failed', error: channelStartError(error) }
        throw error
      }
    }
    // Channels are optional and start in the background. A failure to start them (e.g. a network
    // error calling Telegram during `chat.initialize()`) used to throw out of onAttach: the store was
    // detached and every route answered 503 "agents store is opening" until a restart. A Telegram
    // that never answers also held up session recovery and the sweeper, which run after onAttach.
    // Now the store stays up, the failure is logged, and the start is retried with backoff
    // (30 s doubling to 5 min) until it succeeds.
    let disposed = false
    let retry: ReturnType<typeof setTimeout> | undefined
    const startChannels = async (delayMs: number): Promise<void> => {
      try {
        await reloadChannels()
        // Disposed while starting: stop the runtime that just came up instead of leaking it.
        if (disposed) await stopChannels()
      } catch (error: unknown) {
        if (disposed) return
        ctx.logger.warn(`agents-api: channels did not start (${errorMessage(error)}); retrying in ${String(Math.round(delayMs / 1000))} s`)
        retry = setTimeout(() => { void startChannels(Math.min(delayMs * 2, 300_000)) }, delayMs)
      }
    }
    void startChannels(30_000)
    restartChannelRuntime = reloadChannels
    return async () => {
      disposed = true
      clearTimeout(retry)
      restartChannelRuntime = undefined
      sessionStore = undefined
      stopWatching()
      await stopChannels()
    }
  }), 'agents-api: postgres store')

  ctx.effect(() => {
    // Staged skills not reviewed within a day are deleted; the first sweep waits for the store to open.
    const first = setTimeout(() => { void gateway.sweepSkills() }, 60_000)
    const timer = setInterval(() => { void gateway.sweepSkills() }, 3_600_000)
    return () => {
      clearTimeout(first)
      clearInterval(timer)
    }
  }, 'agents-api: staged skill sweep')

  ctx.effect(() => {
    // Kanban cards left running by a restart return to ready, then ready cards start every minute.
    const first = setTimeout(() => { void gateway.kanbanReclaim().catch((error: unknown) => { ctx.logger.warn(`agents-api: kanban reclaim failed: ${errorMessage(error)}`) }) }, 15_000)
    const timer = setInterval(() => { void gateway.kanbanTick().catch((error: unknown) => { ctx.logger.warn(`agents-api: kanban tick failed: ${errorMessage(error)}`) }) }, 60_000)
    return () => {
      clearTimeout(first)
      clearInterval(timer)
    }
  }, 'agents-api: kanban dispatcher')

  ctx.effect(() => {
    // The first pass also fails the steps a restart cut off.
    const run = () => { void gateway.workflowTick().catch((error: unknown) => { ctx.logger.warn(`agents-api: workflow tick failed: ${errorMessage(error)}`) }) }
    const first = setTimeout(run, 15_000)
    const timer = setInterval(run, config.workflow.scheduleTickMs)
    first.unref()
    timer.unref()
    return () => {
      clearTimeout(first)
      clearInterval(timer)
    }
  }, 'agents-api: workflow schedules')

  installScheduleResolver(ctx, sessionId => gateway.agentForSchedule(sessionId))

  // `show_app` arguments reach the session's stream while the model writes them (live only, never replayed).
  const toolStream = new ToolCallStreamer((sessionId, event) => { sessionRegistry.emitEphemeral(sessionId, { ...event, event_id: mintEventId() }) })
  const liveStream = new LiveStream(gateway.liveWords)
  ctx.on('agent/assistant-stream', ({ agent, frame }) => { toolStream.accept(agent.session.id, frame); liveStream.accept(agent.session.id, frame) }, { global: true })
  ctx.effect(() => () => { toolStream.dispose(); liveStream.dispose() }, 'agents-api: tool call stream')

  ctx.effect(() => {
    // Stalled sessions and long-waiting requests become Problems.
    const timer = setInterval(() => { void gateway.sweepProblems() }, 60_000)
    return () => { clearInterval(timer) }
  }, 'agents-api: problem sweep')

  ctx.effect(() => {
    // Chats and workflow runs past the days their owner chose, and old log files.
    const run = () => { void gateway.ops.sweep(); void gateway.sweepUndo() }
    const first = setTimeout(run, 300_000)
    const timer = setInterval(run, 3_600_000)
    first.unref()
    timer.unref()
    return () => {
      clearTimeout(first)
      clearInterval(timer)
    }
  }, 'agents-api: auto-delete')

  ctx.on('session/event', (session: Session, event: SessionEvent) => {
    const parent = session.header?.parentSession
    if (session.header?.origin === 'subagent' && parent && sessionRegistry.get(parent)) {
      bridgeChildSessionEvent(parent, session.id, event, sessionRegistry, session.header.createdAt)
      gateway.touchSession(parent)
      gateway.keepPresented(parent, event)
      return
    }
    gateway.applySessionEvent(session.id, event)
  })
  // Optional native self-learning plugin. The marker lets the plugin detect an
  // API host (and fail closed until its owner identity/sink are ready); the
  // watcher attaches those two services in either apply order. No `session/event`
  // hook is added, and without the plugin no identity or sink service appears.
  const disposeHostMarker = provideSelfLearningApiHost(ctx)
  const disposeSelfLearning = watchSelfLearningAdapter(ctx, {
    ownerFor: async (sessionId) => {
      const row = await sessionStore?.sessions.get(sessionId, 'any')
      if (row === undefined) throw new Error(`self-learning: no API session index row for "${sessionId}"`)
      return row.ownerId
    },
    learningFor: sessionId => learningTargetFor(sessionStore, sessionId),
    installDeps: () => gateway.installDeps(),
    reviewed: (owner, agentId) => { gateway.learningReviewed(owner, agentId) },
    emit: (sessionId, event) => { sessionRegistry.emitEphemeral(sessionId, { ...event, event_id: mintEventId() }) },
    warn: message => ctx.logger.warn(message),
  })
  ctx.effect(() => () => {
    disposeSelfLearning()
    disposeHostMarker()
  }, 'agents-api: self-learning adapter')
  // DSH's computer use: who is using the screen, and the tray's Stop (src/screen/computer-use.ts).
  screenActivity.watch(ctx)
  // The approval request carries no arguments; keep each call's so a command or app action can be matched against "Always allow".
  ctx.on('tools/pre-execute', (async (exec: { name: string; callId?: unknown; arguments: unknown }, next: () => Promise<unknown>) => {
    calls.record(typeof exec.callId === 'string' ? exec.callId : undefined, exec.name, exec.arguments)
    return next()
  }) as never, { prepend: true })
  // A chat's tools wait for its turn-start snapshot (src/history/changes-recorder.ts), as DSH's recorder does for its own.
  // So does each model request: an agent that answers the chat itself (Claude Code, Codex) changes files inside one.
  ctx.on('agent/request', (async (payload: { agent: { session: { id: unknown } } }, next: () => Promise<unknown>) => {
    await gateway.changesSettled(String(payload.agent.session.id))
    return next()
  }) as never, { global: true })
  ctx.on('tools/pre-execute', (async (exec: { agent?: { session?: { id?: unknown } } }, next: () => Promise<unknown>) => {
    const id = exec.agent?.session?.id
    if (id !== undefined) await gateway.changesSettled(String(id))
    return next()
  }) as never)
  // While the user has control of a chat's browser (live view take-over), its browser tools wait; after a
  // hand-back the agent is told to look at the page again (src/sandbox/browser-control.ts).
  ctx.on('tools/pre-execute', (async (exec: { name: string; signal?: AbortSignal; agent?: { session?: { id?: unknown } } }, next: () => Promise<unknown>) => {
    const id = exec.agent?.session?.id
    if (id === undefined || !exec.name.startsWith('mcp__browser__')) return next()
    const decision = await gateway.browserToolGate(String(id), exec.name, exec.signal)
    return decision.kind === 'allow' ? next() : decision
  }) as never)
  // A bot's first desktop tool call of a turn starts the screen recording (Replay); it stops when the turn ends.
  ctx.on('tools/pre-execute', (async (exec: { name: string; agent?: { session?: { id?: unknown } } }, next: () => Promise<unknown>) => {
    const id = exec.agent?.session?.id
    if (id !== undefined && exec.name.startsWith('mcp__desktop__')) await gateway.desktopToolCalled(String(id))
    return next()
  }) as never)
  ctx.on('tools/post-execute', (async (exec: { name: string; agent?: { session?: { id?: unknown } } }, result: { isError?: boolean; content?: ReadonlyArray<{ type?: string }> }, next: () => Promise<{ kind: string; content?: unknown }>) => {
    const decision = await next()
    const id = exec.agent?.session?.id
    if (id === undefined || decision.kind !== 'accept' || !exec.name.startsWith('mcp__browser__')) return decision
    const note = gateway.browserLookNote(String(id), exec.name, result.isError === true)
    if (note === undefined) return decision
    const content = Array.isArray(decision.content) ? decision.content as unknown[] : [...(result.content ?? [])]
    return { ...decision, content: [{ type: 'text', text: note }, ...content] }
  }) as never)
  ctx.on('commands/change', () => {
    gateway.invalidateCommands()
  })
  ctx.on('session/disposed', (session: Session) => {
    const parent = session.header?.parentSession
    if (session.header?.origin === 'subagent' && parent) {
      sessionRegistry.closeSubagent(parent, session.id)
    }
  })

  // Every route here checks its own credentials (API key, Keycloak, webhook signature) or is public by design, so each
  // is `auth: 'anonymous'`: since DSH 0.3.0 a route without `auth` needs a DSH Peer and answers 503 without one.
  ctx.effect(
    () => ctx.webServer.register({
      kind: 'exact',
      path: '/health',
      auth: 'anonymous',
      handler: (_req: IncomingMessage, res: ServerResponse) => {
        const { status, body } = healthResponse(gateway.storeStatus())
        res.statusCode = status
        res.setHeader('Content-Type', 'application/json')
        res.end(JSON.stringify(body))
      },
    }),
    'agents-api: /health',
  )

  // Numbers for Prometheus: 404 until an admin turns them on, then with a token of their own.
  ctx.effect(
    () => ctx.webServer.register({
      kind: 'exact',
      path: '/metrics',
      auth: 'anonymous',
      handler: async (req: IncomingMessage, res: ServerResponse) => {
        const { status, text } = req.method === 'GET' ? await gateway.ops.scrape(req.headers.authorization) : { status: 405, text: 'Send GET\n' }
        res.writeHead(status, { 'Content-Type': 'text/plain; version=0.0.4; charset=utf-8', 'Cache-Control': 'no-store' })
        res.end(text)
      },
    }),
    'agents-api: /metrics',
  )

  if (relay !== undefined) {
    ctx.effect(
      () => ctx.webServer.register({
        kind: 'prefix',
        path: RELAY_ROUTE_PATH,
        auth: 'anonymous',
        handler: (req: IncomingMessage, res: ServerResponse) => relay.handle(req, res),
      }),
      'agents-api: composio relay',
    )
  }

  // A desktop's screen (VNC over WebSocket), piped to Agentry Sandbox.
  ctx.effect(
    // `registerUpgrade` is optional only for test doubles of the web server.
    () => (ctx.webServer.registerUpgrade as typeof ctx.webServer.registerUpgrade | undefined)?.({
      path: `${prefix}/agents/screen-socket`,
      auth: 'anonymous',
      handler: (req, socket, head) => gateway.screenSocket(req, socket, head),
    }) ?? (() => {}),
    'agents-api: screen socket',
  )

  // A window a person shares from their own computer, live or controlled by hand.
  ctx.effect(
    () => (ctx.webServer.registerUpgrade as typeof ctx.webServer.registerUpgrade | undefined)?.({ path: `${prefix}/agents/computers/view-socket`, auth: 'anonymous', handler: (req, socket, head) => gateway.viewSocket(req, socket, head) }) ?? (() => {}),
    'agents-api: shared window socket',
  )

  // A person's own computer: from the desktop app, and from Agentry Link.
  for (const [kind, path] of [['app', `${prefix}/agents/computers/socket`], ['link', `${prefix}/computers/socket`]] as const) {
    ctx.effect(
      () => (ctx.webServer.registerUpgrade as typeof ctx.webServer.registerUpgrade | undefined)?.({ path, auth: 'anonymous', handler: (req, socket, head) => gateway.computerSocket(kind, req, socket, head) }) ?? (() => {}),
      `agents-api: computer socket (${kind})`,
    )
  }

  // Sites published to an Agentry link: public, static files only.
  ctx.effect(
    () => ctx.webServer.register({
      kind: 'prefix',
      path: '/p',
      auth: 'anonymous',
      handler: (req: IncomingMessage, res: ServerResponse) => { void gateway.servePublished(req, res) },
    }),
    'agents-api: published sites',
  )

  ctx.effect(
    () => ctx.webServer.register({
      kind: 'prefix',
      path: prefix,
      auth: 'anonymous',
      handler: (req: IncomingMessage, res: ServerResponse) => gateway.handle(req, res),
    }),
    `agents-api: ${prefix}`,
  )
}

/**
 * The `/health` answer: 200 once the store is attached (so `/v1` can serve), 503 while it
 * opens or after it failed to start. Container health checks and launchers wait on it.
 * @param store - the gateway's store state.
 * @returns status code and JSON body.
 */
export function healthResponse(store: ReturnType<AgentsGateway['storeStatus']>): { status: number; body: Record<string, unknown> } {
  if (store.state === 'ready') return { status: 200, body: { ok: true, service: 'agents-api' } }
  return { status: 503, body: { ok: false, service: 'agents-api', store: store.state, ...(store.state === 'failed' ? { error: store.error } : {}) } }
}

/**
 * Prove the staging directory is writable.
 * @param staging - staging byte store.
 * @param dir - its directory, for the message.
 * @returns the effect disposer (nothing to undo).
 * @throws Error naming the directory when it cannot be created or written.
 */
export async function verifyStaging(staging: FileStore, dir: string): Promise<() => void> {
  try {
    await staging.verify()
  } catch (error: unknown) {
    throw new Error(`agents-api: "uploads.dir" (${dir}) is not writable: ${errorMessage(error)}`, { cause: error })
  }
  return () => undefined
}

/**
 * Migrate, open, and attach the store; the returned disposer detaches and closes it.
 * @param ctx - plugin context, for logging.
 * @param database - Postgres URL or SQLite file.
 * @param gateway - gateway that serves from the store.
 * @param sweep - staging bytes, TTL, and interval of the upload sweeper started once the store is attached; `undefined` when uploads are off.
 * @param onAttach - notified when the store is attached; its disposer runs before the store closes.
 * @returns the effect disposer.
 * @throws StoreStartError after recording it on the gateway and logging it.
 */
async function openStore(
  ctx: Context,
  database: DatabaseConfig,
  gateway: AgentsGateway,
  sweep: { staging: FileStore; ttlMs: number; intervalMs: number } | undefined,
  onAttach?: (store: Store) => void | (() => void) | Promise<void | (() => void)>,
): Promise<() => Promise<void>> {
  let store: Store
  try {
    if ('file' in database) {
      store = await openSqliteStore(database.file)
    } else {
      await migrate(database.url)
      store = await openPostgresStore(database.url, error => ctx.logger.warn(`agents-api: idle Postgres connection failed: ${error.message}`))
    }
  } catch (error: unknown) {
    const failure = new StoreStartError(error)
    gateway.failStore(failure.message)
    ctx.logger.error(failure)
    throw failure
  }
  let unavailable: ReturnType<typeof recoveryUnavailable>
  try {
    unavailable = recoveryUnavailable(ctx.agents, ctx.sessionPersistence)
  } catch (error: unknown) {
    const failure = new StoreStartError(error)
    gateway.failStore(failure.message)
    await store.close()
    ctx.logger.error(failure)
    throw failure
  }
  gateway.attachStore(store)
  try {
    await gateway.recoverMoves()
  } catch (error: unknown) {
    ctx.logger.warn(`agents-api: could not end a broken-off move: ${errorMessage(error)}`)
  }
  let detach: void | (() => void)
  try {
    detach = await onAttach?.(store)
  } catch (error) {
    gateway.detachStore()
    await store.close()
    throw error
  }
  if (unavailable !== undefined) {
    ctx.logger.warn(`agents-api: recovery: skipped (${unavailable.message}); rows are left as they are and sessions resume lazily`)
  } else {
    try {
      const recovered = await recoverSessions({
        store,
        resume: row => gateway.resumeSession(row),
        turnsOf: id => gateway.turnsOf(id),
        continueSession: row => gateway.continueAfterRestart(row),
      })
      ctx.logger.info(`agents-api: recovery: resumed ${String(recovered.resumed.length)}, interrupted ${String(recovered.interrupted.length)}, bots continuing ${String(recovered.continued.length)}`)
      for (const { id, reason } of recovered.interrupted) ctx.logger.warn(`agents-api: session ${id} marked interrupted: ${reason}`)
    } catch (error: unknown) {
      ctx.logger.error(`agents-api: session recovery stopped early: ${errorMessage(error)}`)
    }
  }
  try {
    // A coding run the restart cut off stays "running" forever otherwise; it can be continued.
    const interrupted = await store.externalRuns.interruptRunning()
    if (interrupted > 0) ctx.logger.info(`agents-api: recovery: ${String(interrupted)} coding run(s) marked interrupted`)
  } catch (error: unknown) {
    ctx.logger.warn(`agents-api: could not mark interrupted coding runs: ${errorMessage(error)}`)
  }
  try {
    // A bot left "working" by a restart would stay so: what it was waiting for is gone.
    const reset = await resetStalePresence(store)
    if (reset > 0) ctx.logger.info(`agents-api: recovery: ${String(reset)} bot(s) set back to available`)
  } catch (error: unknown) {
    ctx.logger.warn(`agents-api: could not reset bot presence: ${errorMessage(error)}`)
  }
  const stopSweeper = sweep === undefined
    ? undefined
    : startSweeper({ ...sweep, store: () => store, warn: message => ctx.logger.warn(message) })
  return async () => {
    await stopSweeper?.()
    await detach?.()
    gateway.detachStore()
    await store.close()
  }
}
export * from './preset.ts'
export { loadBuiltins, resolveAgentSkills, type BuiltinSkill } from './skills/resolve.ts'
