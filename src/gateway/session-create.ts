/**
 * Creating, provisioning, setting up and resuming sessions.
 *
 * Moved out of `gateway.ts` unchanged; `host` is the gateway's closures (`GatewayHost`).
 */

import { mkdir } from 'node:fs/promises'
import { isAbsolute, join, posix } from 'node:path'
import { randomUUID } from 'node:crypto'
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type {} from '@deepseek-ai/dsh-agent-default-model'
import type {} from '@deepseek-ai/dsh-tools'
import { ReasoningEffortId } from '@deepseek-ai/dsh-llm'
import type {} from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import { agentryAt } from '../agentry-bot.ts'
import { materializeAgent } from '../agent-records.ts'
import { mintEventId } from '../bridge.ts'
import { AgentsApiRequestError, SessionCreateError } from '../errors.ts'
import { errorMessage, json, readBody, writeRequestError } from '../http.ts'
import { fileIdsFromInput, overlayAgent, userTextFromInput } from '../input.ts'
import { validateHostTools } from '../host-tools.ts'
import { validateToolFields } from '../tool-presets.ts'
import { withChatTools } from '../tool-plan.ts'
import { validateMcpServerIds } from '../mcp-servers.ts'
import { normalizeWorkspaceSubdir, shellQuote } from '../sandbox/workspace-subdir.ts'
import { type AgentrySandboxProvider } from '../sandbox/agentry-sandbox-provider.ts'
import { sandboxStartErrorIn } from '../sandbox/presets.ts'
import { validateMountableTools } from '../mount-function-tools.ts'
import { AgentsApiMcpConfigError } from '../mount-mcp-tools.ts'
import { builtinAgent } from '../builtin-agents.ts'
import { validateBrowserField } from '../mount-browser.ts'
import { validateBrainField } from '../coding/hand-over.ts'
import { validateComputersField } from '../computers/computers.ts'
import { PendingFunctionCalls } from '../pending-function-calls.ts'
import { type AttachedFiles } from '../files/ingest.ts'
import { frameSseId, WireProjector, type ProjectionBase } from '../history/projector.ts'
import { runsOutside } from '../self-contained.ts'
import { isBotAgent } from '../agent-kind.ts'
import { settleChatBrain } from '../coding/chat-brain.ts'
import { NO_STORED_CONFIG } from '../recovery.ts'
import { baseOf, configOf } from '../session-resource.ts'
import { resolveProjectDefaults } from '../session-project.ts'
import { writeEvent, writeSSEHeaders } from '../sse.ts'
import { directorySegment, runsOnHost } from '../environment/local.ts'
import { normalizeTemplateConfig, parseTemplateInput, unsupportedFields } from '../environment/template-compat.ts'
import type { SandboxProvider } from '../sandbox/contract.ts'
import type { EnvironmentRecord, OAISandboxEnvironment } from '../environment-types.ts'
import { StoreUnavailableError, type SessionIndexRow } from '../store/store.ts'
import type { CreateSessionParams, OAIAgent, OAIAgentSession, OAIEnvironmentConfig, OAIOpenAIHostedEnvironment, SessionConfig, SessionStatus } from '../types.ts'
import type { OwnerId } from '../auth/authenticator.ts'
import type { GatewayHost } from './host.ts'
import { type ProvisionedSession, type QueuedFirstMessage, type SetupJob } from './types.ts'
import { assertChatModel, sessionProjectId, lookUpModel } from './util.ts'

/** `error` on the wire and `last_error` for a session whose background setup failed. */
const SETUP_FAILED = 'The session could not be set up'

/**
 * Map an agent-create failure to what the caller sees.
 * @param error - failure from the sandbox preflight, `agents.create`, or the index insert.
 * @returns a store outage as is, 400 for an invalid MCP config, 503 `sandbox_unavailable`, else `SessionCreateError`.
 */
function createFailure(error: unknown): Error {
  if (error instanceof StoreUnavailableError || error instanceof AgentsApiRequestError) return error
  if (error instanceof AgentsApiMcpConfigError) return new AgentsApiRequestError(error.message, 400, 'bad_request')
  const sandboxDown = sandboxStartErrorIn(error)
  if (sandboxDown !== undefined) return new AgentsApiRequestError(sandboxDown.message, 503, 'sandbox_unavailable')
  return new SessionCreateError(error)
}

/**
 * Text shown for a failed background setup: the reason when it is safe to show
 * (invalid MCP config, sandbox down), else a generic line; `AGENTRY_DEBUG_ERRORS=1`
 * appends the cause (it can name host paths, so never in production).
 * @param error - setup failure.
 */
function setupFailureMessage(error: unknown): string {
  const mapped = createFailure(error)
  if (mapped instanceof AgentsApiRequestError) return mapped.message
  return process.env['AGENTRY_DEBUG_ERRORS'] === '1' ? `${SETUP_FAILED}: ${errorMessage(error)}` : SETUP_FAILED
}

/**
 * Provider that owns `model`. The profile default is used when it lists the
 * model, or when no catalog is available. Otherwise the first configured
 * provider that lists the id is used, so a CoreWork model string is not sent
 * to an unrelated default route.
 * @param ctx - host context that may expose `llm`.
 * @param model - model id from the session agent.
 * @param fallback - `agentDefaultModel` provider.
 */
async function providerForModel(ctx: Context, model: string, fallback: string): Promise<string> {
  return (await lookUpModel(ctx, model, fallback)).provider
}

/** Keys of a hosted environment that ask for something to be provisioned (a template or inline template fields). */
const HOSTED_FIELDS = ['environment_template_id', 'files', 'env', 'network', 'packages', 'plugins', 'skills', 'setup_commands', 'capability_directories', 'provider', 'image'] as const

/** Whether an `openai_hosted` environment names a template or inline fields; a bare one provisions nothing. */
function wantsHostedEnvironment(environment: OAIOpenAIHostedEnvironment): boolean {
  return HOSTED_FIELDS.some(field => environment[field] !== undefined && environment[field] !== null)
}

/** Creating, provisioning, setting up and resuming sessions. */
export class SessionCreate {
  constructor(private readonly host: Pick<GatewayHost, 'requireService' | 'features' | 'activeProject' | 'attachFiles' | 'buildAgentSetup' | 'ctx' | 'defaultModelName' | 'defaultRunsOn' | 'chatBrains' | 'brainPlace' | 'outside' | 'withDefault' | 'standInModel' | 'discardSession' | 'handles' | 'history' | 'ingest' | 'inlineFileRefs' | 'pendingBySession' | 'recordStatus' | 'resuming' | 'sandboxEnvironmentOf' | 'toolsConfig' | 'sandboxPresets' | 'sandboxes' | 'sessionPayload' | 'sessionRegistry' | 'setupFailures' | 'setups' | 'statusWrites' | 'store' | 'templateFor' | 'triggerTurn' | 'usage' | 'workspacesRoot'>) {}

  async createSession(req: IncomingMessage, res: ServerResponse, url: URL, owner: OwnerId): Promise<void> {
    const body = await readBody(req) as unknown as CreateSessionParams
    let provisioned: ProvisionedSession
    let fileIds: string[]
    const userText = userTextFromInput(body.input)
    try {
      fileIds = fileIdsFromInput(body.input)
      await this.host.ingest.validate(owner, fileIds)
      // A brain that answers in the chat does so on the person's own plan.
      const onOwnPlan = body.agent?.brain != null && this.host.chatBrains.has(body.agent.brain.tool) && (body.environment?.type === 'sandbox' || await this.host.brainPlace(owner, body.environment))
      if (!onOwnPlan && ((userText !== undefined && userText !== '') || fileIds.length > 0)) {
        // A new chat is refused up front when a limit is reached, before anything is created.
        const saved = typeof body.agent_id === 'string' && body.agent_id !== '' ? body.agent_id : null
        await this.host.usage.assertCanStart({ owner, agentId: saved, botId: body.metadata?.['bot_id'] ?? null })
      }
      provisioned = await this.provisionSession(owner, body, { queued: (userText !== undefined && userText !== '') || fileIds.length > 0, files: fileIds.length > 0 })
    } catch (error: unknown) {
      if (error instanceof AgentsApiRequestError) {
        writeRequestError(res, error)
        return
      }
      if (error instanceof SessionCreateError) {
        this.host.ctx.logger.warn(`agents-api: session create failed: ${errorMessage(error)}`)
        // Development aid: AGENTRY_DEBUG_ERRORS=1 returns the cause (it can name host paths, so never in production).
        const detail = process.env['AGENTRY_DEBUG_ERRORS'] === '1' ? { detail: errorMessage((error as { cause?: unknown }).cause ?? error) } : {}
        json(res, 500, { error: { type: 'server_error', message: 'The session could not be created', code: error.code, ...detail } })
        return
      }
      throw error
    }
    const { sessionId, projector, base } = provisioned
    const start = provisioned.start!
    let attached: AttachedFiles | undefined
    if (fileIds.length > 0) {
      try {
        attached = await this.host.attachFiles(owner, sessionId, fileIds, provisioned.resolved)
      } catch (error: unknown) {
        await this.host.discardSession(owner, sessionId)
        if (error instanceof AgentsApiRequestError) {
          writeRequestError(res, error)
          return
        }
        this.host.ctx.logger.warn(`agents-api: attaching files failed: ${errorMessage(error)}`)
        json(res, 500, { error: { type: 'server_error', message: 'The files could not be attached', code: 'attach_failed' } })
        return
      }
    }

    const oaiSession = projector.snapshot()
    const stream = body.stream === true
      || url.searchParams.get('stream') === 'true'
      || (req.headers.accept ?? '').includes('text/event-stream')
    const hasInput = (userText !== undefined && userText !== '') || attached !== undefined
    const first: QueuedFirstMessage | undefined = hasInput
      ? {
          begin: () => {
            void this.host.triggerTurn(sessionId, userText ?? '', attached).catch((error: unknown) => {
              this.emitError(sessionId, error)
              // The row said `in_progress` while the message was queued; no turn started.
              if (projector.status === 'idle') this.host.recordStatus(sessionId, 'idle', null)
            })
          },
          drop: () => {
            void attached?.rollback()
          },
        }
      : undefined

    if (stream) {
      writeSSEHeaders(res)
      const unsubscribe = this.host.sessionRegistry.subscribe(sessionId, (evt, sseId) => {
        writeEvent(res, evt.type, evt, sseId)
      })
      req.on('close', () => {
        unsubscribe()
      })
      writeEvent(res, projector.created.event.type, projector.created.event, frameSseId(projector.created))
      // Setup emits `agent.session.idle` when no message is queued, or the turn's events, or `error` and `agent.session.failed`.
      start(first)
      return
    }

    json(res, 200, await this.host.sessionPayload(oaiSession, base, owner))
    start(first)
  }

  /**
   * Create an idle session for `owner` without an HTTP request: same agent
   * resolution, workspace, agent creation, and index row as
   * `POST /agents/sessions`, and no turn.
   * @param owner - owner recorded on the session.
   * @param params - session body; `input` and `stream` do not apply.
   * @returns the new session resource, status `idle`.
   * @throws AgentsApiRequestError 400 for an invalid agent, tool, workspace, or reasoning effort, 404 for an unknown `agent_id` or foreign Project, or 409 `project_archived` for an archived one.
   * @throws SessionCreateError when the agent or the index row cannot be created; nothing stays registered.
   * @throws StoreUnavailableError when the store is unavailable.
   */
  async createIdleSession(owner: OwnerId, params: Omit<CreateSessionParams, 'input' | 'stream'>): Promise<OAIAgentSession> {
    return (await this.provisionSession(owner, params)).projector.snapshot()
  }

  /**
   * Resolve the session agent, prepare its workspace, register its projector,
   * create its agent, and insert its index row. Starts no turn.
   *
   * With `background`, the index row is written first (status `in_progress` when a
   * first message is queued, else `idle`) and the agent is built only when the
   * caller calls `start`, so the create request does not wait for MCP connections.
   * A Sandbox environment's preset is still checked before the row is written.
   * @param owner - owner recorded on the session.
   * @param body - session body; `input` and `stream` are ignored.
   * @param background - build the agent after answering; `queued` says whether a first message waits for it, `files` whether it carries any.
   * @returns the session id, its live projector and projection base, the resolved agent, and `start` for a background create.
   * @throws AgentsApiRequestError 400 for an invalid agent, tool, workspace, or reasoning effort, or 404 for an unknown `agent_id`.
   * @throws SessionCreateError when `agents.create` or the index insert fails; the projector, handle, and agent are removed first.
   * @throws StoreUnavailableError when the store is unavailable, after the same cleanup.
   */
  async provisionSession(owner: OwnerId, body: CreateSessionParams, background?: { queued: boolean; files?: boolean }): Promise<ProvisionedSession> {
    const requestedProject = sessionProjectId(body.project_id)
    const project = requestedProject === null || requestedProject === undefined ? null : await this.host.activeProject(owner, requestedProject)
    body = resolveProjectDefaults(body, project)
    const toolFieldsError = await validateToolFields(this.host.store, owner, this.host.toolsConfig, body) ?? (body.agent === undefined ? undefined : await validateToolFields(this.host.store, owner, this.host.toolsConfig, body.agent))
    if (toolFieldsError !== undefined) throw new AgentsApiRequestError(toolFieldsError, 400, 'bad_request')
    const serversError = await validateMcpServerIds(this.host.store, owner, body.mcp_servers) ?? await validateMcpServerIds(this.host.store, owner, body.agent?.mcp_servers, 'agent.mcp_servers')
    if (serversError !== undefined) throw new AgentsApiRequestError(serversError, 400, 'bad_request')
    const withTools = withChatTools(await this.resolveSessionAgent(body, owner), body)
    // The chat's own server list replaces the agent's for this chat (stored in the session's config, so a resume mounts the same).
    let resolved = body.mcp_servers == null ? withTools : { ...withTools, mcp_servers: [...body.mcp_servers] }
    const refusal = background?.files === true ? this.host.outside.refusal(resolved, 'files') : undefined
    if (refusal !== undefined) throw refusal
    const toolError = validateMountableTools(resolved.tools)
    if (toolError) throw new AgentsApiRequestError(toolError, 400, 'bad_request')
    const hostToolsError = validateHostTools(resolved.host_tools)
    if (hostToolsError) throw new AgentsApiRequestError(hostToolsError, 400, 'bad_request')
    const browserError = validateBrowserField(resolved.browser)
    if (browserError) throw new AgentsApiRequestError(browserError, 400, 'bad_request')
    if (resolved.screen !== undefined && resolved.screen !== null && typeof resolved.screen !== 'boolean') throw new AgentsApiRequestError('screen must be a boolean or null', 400, 'bad_request')
    const computersError = validateComputersField(resolved.computers)
    if (computersError) throw new AgentsApiRequestError(computersError, 400, 'bad_request')
    const brainError = (resolved.brain as unknown) === 'default' ? 'Leave "agent.brain" out to follow the default' : validateBrainField(resolved.brain)
    if (brainError) throw new AgentsApiRequestError(brainError, 400, 'bad_request')

    const sessionId = SessionId(`sess_${randomUUID().replaceAll('-', '')}`)
    let cwd: string
    let environment: OAIEnvironmentConfig
    try {
      const workspace = await this.resolveSessionWorkspace(body.environment, owner, sessionId)
      cwd = workspace.cwd
      environment = workspace.environment
    } catch (error: unknown) {
      if (error instanceof AgentsApiRequestError) throw error
      throw new AgentsApiRequestError(errorMessage(error), 400, 'bad_request')
    }
    resolved = settleChatBrain(resolved, { mounted: this.host.chatBrains, hasPlace: resolved.brain != null && await this.host.brainPlace(owner, environment), isBotChat: isBotAgent(resolved) || body.metadata?.['bot_id'] !== undefined })
    assertChatModel(await this.host.store.modelKinds.all(), this.host.outside.modelId(resolved))
    const agentOptions = await this.agentOptionsFor(resolved)
    if (resolved.reasoning?.effort != null) {
      try {
        await this.host.ctx.llm.resolveCallConfig({ ...agentOptions })
      } catch (error: unknown) {
        throw new AgentsApiRequestError(errorMessage(error), 400, 'bad_request')
      }
    }
    const pending = new PendingFunctionCalls()
    const config: SessionConfig = {
      agent: resolved,
      environment,
      metadata: body.metadata ?? {},
      vault_ids: body.vault_ids ?? [],
      project_id: body.project_id ?? null,
    }
    const now = new Date()
    const base: ProjectionBase = {
      sessionId,
      createdAt: Math.floor(now.getTime() / 1000),
      agent: config.agent,
      environment: config.environment,
      metadata: config.metadata,
      vaultIds: config.vault_ids,
      projectId: config.project_id ?? null,
    }
    const projector = new WireProjector(base, false)
    if (background?.queued === true) projector.status = 'in_progress'
    // Registered before the agent exists so no event logged during creation is missed.
    this.host.sessionRegistry.register(projector, cwd)

    const createLive = async (): Promise<void> => {
      const handle = await this.host.ctx.agents.create({
        sessionId,
        meta: { cwd },
        agentOptions,
        setup: this.host.buildAgentSetup(sessionId, resolved, pending, cwd, owner, environment, config.metadata),
      })
      this.host.handles.set(sessionId, handle)
      // Sandbox sessions start in full access: the container is the boundary (the agent has sudo there), and
      // DSH's in-container confinement would set no_new_privs and break sudo. The user can still switch modes.
      if (await this.host.sandboxEnvironmentOf(owner, environment)) {
        (this.host.ctx.agents.get(sessionId) as { session?: { append(type: string, data: unknown): void } } | undefined)?.session?.append('sandbox/mode', { mode: 'danger-full-access' })
      }
      this.host.pendingBySession.set(sessionId, pending)
    }
    const undoLive = async (): Promise<void> => {
      pending.rejectAll(new Error('session create failed'))
      const created = this.host.handles.get(sessionId)
      this.host.handles.delete(sessionId)
      this.host.pendingBySession.delete(sessionId)
      if (created) {
        try {
          await created.dispose()
        } catch {
          // Host teardown already ran.
        }
      }
    }
    const insertRow = (status: SessionStatus): Promise<unknown> => this.host.store.sessions.insert({
      id: sessionId,
      ownerId: owner,
      agentId: typeof body.agent_id === 'string' && body.agent_id !== '' ? body.agent_id : null,
      environmentId: null,
      projectId: config.project_id ?? null,
      dshSessionId: sessionId,
      status,
      lastError: null,
      model: this.host.outside.modelId(resolved),
      reasoningEffort: resolved.reasoning?.effort ?? null,
      body: config,
      createdAt: now,
      updatedAt: now,
    })

    if (background === undefined) {
      try {
        await createLive()
        await insertRow('idle')
      } catch (error: unknown) {
        this.host.sessionRegistry.delete(sessionId)
        await undoLive()
        throw createFailure(error)
      }
      return { sessionId, projector, base, resolved }
    }

    let lease: AsyncDisposable | undefined
    try {
      // A sandbox that cannot start still answers 503 here, not as a failed session later.
      lease = await this.preflightSandbox(owner, environment)
      await insertRow(projector.status)
    } catch (error: unknown) {
      this.host.sessionRegistry.delete(sessionId)
      await Promise.resolve(lease?.[Symbol.asyncDispose]()).catch(() => undefined)
      throw createFailure(error)
    }
    const start = (first?: QueuedFirstMessage): void => {
      this.runSetup(sessionId, projector, { createLive, undoLive, ...(lease === undefined ? {} : { lease }) }, first)
    }
    return { sessionId, projector, base, resolved, start }
  }

  /**
   * Hold the session's Sandbox preset for the length of a background setup, so a
   * sandbox that cannot start is refused before the create request is answered.
   * @returns the lease, or `undefined` for a session that does not run in a sandbox.
   * @throws as `SandboxPresets.acquire` (`SandboxStartError` when the sandbox cannot start).
   */
  async preflightSandbox(owner: OwnerId, environment: OAIEnvironmentConfig): Promise<AsyncDisposable | undefined> {
    if (environment.type !== 'sandbox' || environment.environment_id === undefined || this.host.sandboxPresets === undefined) return undefined
    const record = await this.host.store.environments.get(owner, environment.environment_id)
    const sandboxId = record?.provider_metadata['sandbox_id']
    const workspace = record?.provider_metadata['workspace_directory']
    if (record === undefined || record.provider === 'local' || sandboxId === undefined || workspace === undefined) return undefined
    return this.host.sandboxPresets.acquire(owner, sandboxId, workspace)
  }

  /**
   * Build a session's agent after its create request was answered. Requests that
   * need the agent wait on the job (`ensureLive`, `stopLiveAgent`). When the agent
   * is live, the queued first message starts (or is dropped after a cancel or
   * delete), else `agent.session.idle` is emitted. A failure marks the session
   * failed (`failSetup`).
   * @param sessionId - new session.
   * @param projector - its registered projector.
   * @param steps - agent creation, its undo, and the preflight sandbox lease to release.
   * @param first - the queued first message, if any.
   */
  runSetup(
    sessionId: string,
    projector: WireProjector,
    steps: { createLive: () => Promise<void>; undoLive: () => Promise<void>; lease?: AsyncDisposable },
    first: QueuedFirstMessage | undefined,
  ): void {
    let finish!: () => void
    const job: SetupJob = { settled: new Promise<void>((resolve) => { finish = resolve }), dropQueued: false }
    this.host.setups.set(sessionId, job)
    const run = async (): Promise<void> => {
      try {
        await steps.createLive()
      } catch (error: unknown) {
        await steps.undoLive()
        await this.failSetup(sessionId, projector, error)
        return
      } finally {
        await Promise.resolve(steps.lease?.[Symbol.asyncDispose]()).catch(() => undefined)
      }
      // `idle` before the message goes in, so `triggerTurn` starts a turn instead of steering.
      projector.status = 'idle'
      if (first !== undefined && !job.dropQueued) {
        first.begin()
        return
      }
      if (first !== undefined) {
        first.drop()
        this.host.recordStatus(sessionId, 'idle', null)
      }
      this.host.sessionRegistry.emitEphemeral(sessionId, { type: 'agent.session.idle', event_id: mintEventId(), session: projector.snapshot() })
    }
    void run()
      .catch((error: unknown) => {
        this.host.ctx.logger.warn(`agents-api: session setup for ${sessionId} failed: ${errorMessage(error)}`)
      })
      .finally(() => {
        this.host.setups.delete(sessionId)
        finish()
      })
  }

  /**
   * Mark a session whose background setup failed: `failed` with the shown text
   * in the projection and the index, `error` and `agent.session.failed` on its
   * stream, then unregister it. Later requests that need the agent answer 409
   * `session_setup_failed`.
   * @param sessionId - session id.
   * @param projector - its registered projector.
   * @param error - setup failure.
   */
  async failSetup(sessionId: string, projector: WireProjector, error: unknown): Promise<void> {
    const shown = setupFailureMessage(error)
    this.host.ctx.logger.warn(`agents-api: session setup failed for ${sessionId}: ${errorMessage(error)}`)
    this.host.setupFailures.set(sessionId, shown)
    projector.status = 'failed'
    projector.error = shown
    this.emitError(sessionId, new Error(shown))
    this.host.sessionRegistry.emitEphemeral(sessionId, { type: 'agent.session.failed', event_id: mintEventId(), session: projector.snapshot() })
    this.host.recordStatus(sessionId, 'failed', shown)
    await this.host.statusWrites.get(sessionId)
    this.host.sessionRegistry.delete(sessionId)
  }

  /** Wire `error` event for a dispatch failure. It is not a Session log fact, so it carries no `id`. */
  emitError(sessionId: string, error: unknown): void {
    this.host.sessionRegistry.emitEphemeral(sessionId, {
      type: 'error',
      event_id: mintEventId(),
      session_id: sessionId,
      error: { message: errorMessage(error) },
    })
  }

  /**
   * Rebuild the agent of a session that is not live in this process: fold its
   * Session log into a projector, register it, then resume the agent. Frame ids
   * after the resume continue from the fold, so they equal what a later replay
   * assigns. The session index row is updated to the status the fold ends in.
   * @param row - session index row with a stored setup.
   * @throws when the log cannot be read or the agent cannot be resumed; nothing stays registered.
   */
  async resumeSession(row: SessionIndexRow): Promise<void> {
    const config = configOf(row)
    const cwd = await this.host.history.workspace(row.id)
    // The index row is written before the log's first entry: a chat cut off in between has nothing to go on from.
    if (cwd === undefined) throw new AgentsApiRequestError('Nothing of this chat was saved, so it cannot go on. Start a new chat.', 409, 'session_not_resumable')
    const projector = await this.host.history.fold(baseOf(row))
    const pending = new PendingFunctionCalls()
    this.host.sessionRegistry.register(projector, cwd)
    try {
      const options = await this.agentOptionsFor(config.agent)
      const handle = await this.host.ctx.agents.resume({
        resumeSessionId: SessionId(row.id),
        agentOptions: options,
        setup: this.host.buildAgentSetup(row.id, config.agent, pending, cwd, row.ownerId, config.environment, config.metadata),
      })
      // The log brings back the model the chat ran on before. When that is the default and it has no key, the one standing in for it is chosen.
      if (options.model !== this.host.outside.modelId(config.agent)) {
        try {
          const live = this.host.ctx.agents.get(SessionId(row.id)) as { model?: { select(route: { provider: string; model: string }): void } } | undefined
          live?.model?.select({ provider: options.provider, model: options.model })
        } catch (error: unknown) {
          this.host.ctx.logger.warn(`agents-api: could not move chat ${row.id} to ${options.model}: ${error instanceof Error ? error.message : String(error)}`)
        }
      }
      if (await this.host.store.sessions.get(row.id, 'any') === undefined) {
        // Deleted while the resume was in flight: undo it.
        this.host.sessionRegistry.delete(row.id)
        await handle.dispose().catch(() => undefined)
        return
      }
      this.host.handles.set(row.id, handle)
      this.host.pendingBySession.set(row.id, pending)
    } catch (error: unknown) {
      this.host.sessionRegistry.delete(row.id)
      throw error
    }
    this.host.recordStatus(row.id, projector.status, projector.error)
  }

  /**
   * Make sure the session has a live agent, resuming it from its log after a restart.
   * @param row - session index row.
   * @throws AgentsApiRequestError 409 `session_not_resumable` when the row has no stored setup.
   */
  async ensureLive(row: SessionIndexRow): Promise<void> {
    // A session created moments ago may still be building its agent.
    await this.host.setups.get(row.id)?.settled
    const failed = this.host.setupFailures.get(row.id)
    if (failed !== undefined) {
      throw new AgentsApiRequestError(failed, 409, 'session_setup_failed')
    }
    // The resume registers its projector only after reading the log, so an in-flight attempt is checked first.
    const inFlight = this.host.resuming.get(row.id)
    if (inFlight !== undefined) {
      await inFlight
      return
    }
    if (this.host.sessionRegistry.get(row.id) !== undefined) return
    if (row.body === null) {
      throw new AgentsApiRequestError(`Session "${row.id}" ${NO_STORED_CONFIG} and cannot be continued`, 409, 'session_not_resumable')
    }
    const attempt = this.resumeSession(row).finally(() => {
      this.host.resuming.delete(row.id)
    })
    this.host.resuming.set(row.id, attempt)
    await attempt
  }

  /**
   * Live agent of a session this API owns, resuming it from its Session log
   * with its stored setup when it is not live. Concurrent calls share one resume.
   * @param sessionId - DSH session id, for example from `schedule/resolve-agent`.
   * @returns the agent, or `undefined` when no index row has this id.
   * @throws AgentsApiRequestError 409 `session_not_resumable` when the row has no stored setup.
   * @throws StoreUnavailableError when the store is unavailable.
   * @throws when the resume fails, or the session was deleted while it resumed.
   */
  async agentFor(sessionId: string): Promise<Agent | undefined> {
    const row = await this.host.store.sessions.get(sessionId, 'any')
    if (row === undefined) return undefined
    await this.ensureLive(row)
    const agent = this.host.handles.get(row.id)?.agent ?? this.host.ctx.agents.get(SessionId(row.id))
    if (agent === undefined) throw new Error(`Session "${row.id}" has no live agent`)
    return agent
  }

  /**
   * The session agent: the owner's saved agent with `agent` fields overlaid, or the inline `agent`.
   * @param body - session body.
   * @param owner - owner whose saved agents are searched.
   * @returns the resolved agent.
   * An agent that has not chosen where it runs, and an inline one that names neither `model` nor `runs_on`, take the owner's
   * default. The outcome is stored with the chat, so a later change of the default does not reach it.
   * @throws AgentsApiRequestError 404 for an unknown `agent_id`, 400 when neither `agent` nor `agent_id` is usable or the agent it runs on is not available.
   */
  async resolveSessionAgent(body: CreateSessionParams, owner: OwnerId): Promise<OAIAgent> {
    const outside = this.host.outside
    const defaultModel = this.host.defaultModelName()
    if (body.agent?.runs_on === 'default') throw new AgentsApiRequestError('Leave "agent.runs_on" out to follow the default', 400, 'bad_request')
    if (typeof body.agent_id === 'string' && body.agent_id !== '') {
      const found = builtinAgent(body.agent_id, this.host.defaultModelName(), this.host.features) ?? await this.host.store.agents.get(owner, body.agent_id)
      if (!found) throw new AgentsApiRequestError(`Agent "${body.agent_id}" not found`, 404, 'resource_not_found')
      const saved = agentryAt(found, body.metadata?.['bot_place'])
      if (body.agent === undefined || (body.agent.model === undefined && body.agent.runs_on === undefined)) {
        const own = outside.split(body.agent === undefined ? saved : overlayAgent(saved, body.agent))
        const placed = await this.host.withDefault(owner, own)
        if (runsOutside(placed)) await outside.check(placed, placed !== own)
        return placed
      }
      // The chat's own choice wins over whatever the agent runs on, a brain included.
      const settled = overlayAgent(saved, await outside.settle(body.agent, { runs_on: saved.runs_on, model: saved.model }, () => defaultModel))
      if (runsOutside(settled)) delete settled.brain
      return settled
    }
    if (body.agent) {
      if (body.agent.model === '') throw new AgentsApiRequestError('Field "agent.model" cannot be empty', 400, 'bad_request')
      const agent = await outside.settle(body.agent, undefined, () => defaultModel)
      if (agent.runs_on != null || agent.model != null) return materializeAgent({ ...agent, model: agent.model ?? null })
      const standard = agent.runs_on === null ? undefined : await this.host.defaultRunsOn(owner)
      if (standard !== undefined) await outside.check(standard, true)
      return materializeAgent({ ...agent, ...(standard ?? { model: defaultModel }) })
    }
    throw new AgentsApiRequestError('Field "agent" or "agent_id" is required', 400, 'bad_request')
  }

  async resolveSessionWorkspace(
    environment: OAIEnvironmentConfig | undefined,
    owner: OwnerId,
    sessionId: string,
  ): Promise<{ cwd: string; environment: OAIEnvironmentConfig }> {
    if (environment?.type === 'self_hosted' && environment.workspace_directory) {
      if (!isAbsolute(environment.workspace_directory)) {
        throw new Error('environment.workspace_directory must be an absolute path')
      }
      return { cwd: environment.workspace_directory, environment }
    }
    if (environment?.type === 'local') {
      if (!environment.workspace_directory || !isAbsolute(environment.workspace_directory)) {
        throw new Error('environment.workspace_directory must be an absolute path')
      }
      return { cwd: environment.workspace_directory, environment }
    }
    if (environment?.type === 'sandbox' || (environment?.type === 'openai_hosted' && wantsHostedEnvironment(environment))) {
      return this.sandboxWorkspace(owner, sessionId, environment)
    }
    const cwd = await this.defaultWorkspace(owner, sessionId)
    if (environment === undefined || environment.type === 'none') {
      return { cwd, environment: { type: 'local', workspace_directory: cwd } }
    }
    return { cwd, environment }
  }

  /**
   * A session on a sandbox environment. `sandbox` with an `environment_id` attaches that environment;
   * otherwise (`openai_hosted` with a template id or inline fields, or `sandbox` with a `template_id`)
   * an environment is provisioned through the template's provider, else the default. The provider must
   * be able to run the agent's tools (`exec`) and apply every requested template field.
   */
  async sandboxWorkspace(
    owner: OwnerId,
    sessionId: string,
    spec: OAISandboxEnvironment | OAIOpenAIHostedEnvironment,
  ): Promise<{ cwd: string; environment: OAIEnvironmentConfig }> {
    const bad = (message: string, code: string, status: 400 | 404 = 400) => new AgentsApiRequestError(message, status, code)
    const needsExec = (provider: SandboxProvider) => {
      if (!provider.capabilities.exec) throw bad(`sandbox provider "${provider.kind}" cannot run an agent's tools, so it cannot back a session`, 'sandbox_exec_unavailable')
    }
    if (spec.type === 'sandbox' && spec.environment_id !== undefined) {
      const record = await this.host.store.environments.get(owner, spec.environment_id)
      if (record === undefined) throw bad(`environment not found: ${spec.environment_id}`, 'resource_not_found', 404)
      const provider = this.host.sandboxes.get(record.provider)
      if (provider === undefined) throw bad(`sandbox provider "${record.provider}" is not available`, 'bad_request')
      needsExec(provider)
      this.host.requireService(record)
      if (record.status === 'failed') throw new AgentsApiRequestError(`The sandbox could not be made${record.error ? `: ${record.error}` : ''}. Try again, or choose another.`, 409, 'environment_failed')
      const directory = record.provider_metadata['workspace_directory']
      if (directory === undefined) throw bad(`environment ${record.id} has no host workspace`, 'sandbox_exec_unavailable')
      const folder = this.sessionFolder(spec)
      if (folder === undefined) return { cwd: directory, environment: { type: 'sandbox', environment_id: record.id } }
      const cwd = posix.join(directory, folder)
      await this.ensureFolder(owner, record, provider, cwd)
      return { cwd, environment: { type: 'sandbox', environment_id: record.id, directory: folder } }
    }
    const templateId = spec.type === 'sandbox' ? spec.template_id : typeof spec.environment_template_id === 'string' ? spec.environment_template_id : undefined
    const template = templateId === undefined ? undefined : await this.host.templateFor(owner, templateId)
    if (templateId !== undefined && template === undefined) throw bad(`template not found: ${templateId}`, 'resource_not_found', 404)
    const inline = spec.type === 'openai_hosted' ? parseTemplateInput(spec) : { config: {} }
    if ('error' in inline) throw bad(inline.error, 'bad_request')
    let provider: SandboxProvider
    try {
      const name = ('provider' in inline ? inline.provider : undefined) ?? template?.provider
      provider = name !== undefined ? this.host.sandboxes.require(name) : this.host.sandboxes.default()
    } catch (error: unknown) {
      throw bad(errorMessage(error), 'bad_request')
    }
    needsExec(provider)
    const config = { ...normalizeTemplateConfig(template?.config ?? {}), ...inline.config }
    const unsupported = unsupportedFields(config, provider)
    if (unsupported.length > 0) throw bad(`sandbox provider "${provider.kind}" cannot apply template fields: ${unsupported.join(', ')}`, 'sandbox_template_unsupported')
    const id = `env_${randomUUID().replaceAll('-', '')}`
    let created: Awaited<ReturnType<SandboxProvider['create']>>
    try {
      created = await provider.create(owner, id, { session_id: sessionId, template: await this.host.inlineFileRefs(owner, config) })
    } catch (error: unknown) {
      throw bad(errorMessage(error), 'bad_request')
    }
    if (created.status === 'failed') {
      await provider.destroy({ id, object: 'environment', status: 'failed', provider: provider.kind, provider_metadata: { ...created.handle }, created_at: 0 } as EnvironmentRecord).catch(() => {})
      throw new AgentsApiRequestError(`the sandbox could not be created${created.error ? `: ${created.error}` : ''}`, 409, 'environment_failed')
    }
    const record: EnvironmentRecord = {
      id,
      object: 'environment',
      status: created.status,
      provider: provider.kind,
      provider_metadata: provider.kind === 'local' ? { workspace_directory: created.workspacePath } : { ...created.handle },
      created_at: Math.floor(Date.now() / 1000),
      ...(templateId !== undefined ? { template_id: templateId } : {}),
      session_id: sessionId,
      ...(created.error !== undefined ? { error: created.error } : {}),
    }
    await this.host.store.environments.create(owner, record)
    const folder = this.sessionFolder(spec)
    if (folder === undefined) return { cwd: created.workspacePath, environment: { type: 'sandbox', environment_id: id } }
    const cwd = posix.join(created.workspacePath, folder)
    await this.ensureFolder(owner, record, provider, cwd)
    return { cwd, environment: { type: 'sandbox', environment_id: id, directory: folder } }
  }

  /** The validated starting folder of a sandbox session spec, or `undefined` for the workspace root. */
  sessionFolder(spec: OAISandboxEnvironment | OAIOpenAIHostedEnvironment): string | undefined {
    if (spec.type !== 'sandbox') return undefined
    const folder = normalizeWorkspaceSubdir(spec.directory)
    if (typeof folder === 'object') throw new AgentsApiRequestError(folder.error, 400, 'bad_request')
    return folder
  }

  /**
   * Create a session's starting folder in its environment, starting a stopped sandbox first.
   * @throws AgentsApiRequestError 409 `directory_unavailable` when the folder cannot be made.
   */
  async ensureFolder(owner: OwnerId, record: EnvironmentRecord, provider: SandboxProvider, cwd: string): Promise<void> {
    const unavailable = (detail: string) => new AgentsApiRequestError(`the folder "${cwd}" is not available: ${detail}`, 409, 'directory_unavailable')
    try {
      if (runsOnHost(provider.kind)) {
        await mkdir(cwd, { recursive: true })
        return
      }
      const sandbox = provider as Partial<AgentrySandboxProvider>
      if (typeof sandbox.exec !== 'function') return
      const sandboxId = record.provider_metadata['sandbox_id']
      if (typeof sandbox.api === 'function' && sandboxId !== undefined) await sandbox.api(owner).start(sandboxId)
      const result = await sandbox.exec(record, `mkdir -p -- ${shellQuote(cwd)}`)
      if (result.code !== 0) throw unavailable(result.stderr.trim().slice(-500) || `exit code ${String(result.code)}`)
    } catch (error: unknown) {
      if (error instanceof AgentsApiRequestError) throw error
      throw unavailable(errorMessage(error))
    }
  }

  async defaultWorkspace(owner: OwnerId, sessionId: string): Promise<string> {
    const dir = join(this.host.workspacesRoot, directorySegment(owner, 'owner'), sessionId)
    await mkdir(dir, { recursive: true })
    return dir
  }

  /**
   * Model route a session's agent starts with: the outside agent it runs on, else the profile default, or the
   * first provider that lists the model. This is the one place that turns `runs_on` and `model` into a DSH route.
   * @param agent - session agent.
   */
  async agentOptionsFor(agent: OAIAgent): Promise<{ provider: string; model: string; reasoningEffort?: NonNullable<ReturnType<Context['agentDefaultModel']['currentSelection']>['reasoningEffort']> }> {
    // An outside agent is never replaced by another model, and has no reasoning effort for Agentry to set.
    const outside = this.host.outside.route(agent)
    if (outside !== undefined) return outside
    const defaults = this.host.ctx.agentDefaultModel.currentSelection()
    const chosen = agent.model ?? this.host.defaultModelName()
    // An agent or bot nobody chose a model for has the server's default. With no key for that, it uses one that works.
    const model = chosen === this.host.defaultModelName() ? await this.host.standInModel().catch(() => undefined) ?? chosen : chosen
    const provider = await providerForModel(this.host.ctx, model, defaults.provider)
    const effort = agent.reasoning?.effort
    const reasoningEffort = effort == null ? defaults.reasoningEffort : ReasoningEffortId(effort)
    return {
      provider,
      model,
      ...(reasoningEffort === undefined ? {} : { reasoningEffort }),
    }
  }
}
