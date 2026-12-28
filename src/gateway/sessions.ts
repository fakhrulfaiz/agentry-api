/**
 * Listing, reading, updating and deleting sessions, and their status bookkeeping.
 *
 * Moved out of `gateway.ts` unchanged; `host` is the gateway's closures (`GatewayHost`).
 */

import { isBotCardChat } from '../kanban/card-chat.ts'
import type { IncomingMessage, ServerResponse } from 'node:http'
import type {} from '@deepseek-ai/dsh-agent-default-model'
import type {} from '@deepseek-ai/dsh-tools'
import { ReasoningEffortId } from '@deepseek-ai/dsh-llm'
import type {} from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import { AgentsApiRequestError } from '../errors.ts'
import { isApprovalMode } from '../approvals/levels.ts'
import { SESSION_APPROVAL_KEY, type ApprovalLevels } from './approval-levels.ts'
import { errorMessage, json, listQuery, metadataFilter, notFound, readBody, routeParam, writeRequestError } from '../http.ts'
import { browserPorts } from '../mount-browser.ts'
import { subagentsOf } from '../mount-delegate-tools.ts'
import { codingHost } from '../coding/host.ts'
import { brainRoute, settleChatBrain } from '../coding/chat-brain.ts'
import { validateBrainField } from '../coding/hand-over.ts'
import { isBotAgent } from '../agent-kind.ts'
import { hasOpenWork } from '../delegation/busy.ts'
import { applySessionUpdate, configOf, sessionFromRow } from '../session-resource.ts'
import type { SessionEvent } from '@deepseek-ai/dsh-session'
import { encodeSessionCursor, type SessionIndexRow } from '../store/store.ts'
import type { OAIAgent, OAIAgentSession, OAIRequiredAction, SessionConfig, SessionStatus, UpdateSessionParams } from '../types.ts'
import type { OwnerId } from '../auth/authenticator.ts'
import type { GatewayHost } from './host.ts'
import { deliverRoomScheduleResult, roomScheduleResultOf } from './rooms.ts'
import { sessionProjectId, lookUpModel } from './util.ts'
import { stepUsagesOf } from '../history/projector.ts'
import type { OAITurn } from '../types.ts'
import type { ReplayFrame } from '../history/projector.ts'
import type { RecordTurnInput } from '../usage/service.ts'

/** Listing, reading, updating and deleting sessions, and their status bookkeeping. */
export class SessionRoutes {
  constructor(private readonly host: Pick<GatewayHost, 'ops' | 'projectContext' | 'brainPlace' | 'outdated' | 'activeProject' | 'approvals' | 'attachedStore' | 'browserRecorder' | 'commandsApi' | 'connectWatcher' | 'ctx' | 'deleteEnvironmentsForSession' | 'appsCache' | 'deliverablesCache' | 'keptFiles' | 'ensureLive' | 'handles' | 'openDelegations' | 'pendingBySession' | 'changes' | 'schedule' | 'sessionRegistry' | 'setupFailures' | 'setups' | 'statusWrites' | 'store' | 'vault' | 'usage' | 'problems' | 'notifier' | 'replays' | 'agentOptionsFor' | 'defaultModelName' | 'outside' | 'chatBrains' | 'sandboxEnvironmentOf' | 'approvalLevels' | 'toolRoutes' | 'features'>) {}

  /** Newest first, from index rows only. `after` names the last session of the previous page. */
  async listSessions(res: ServerResponse, url: URL, owner: OwnerId): Promise<void> {
    const query = listQuery(url)
    const after = query.after === undefined ? undefined : await this.host.store.sessions.get(query.after, owner)
    const metadata = metadataFilter(url)
    const projectParam = url.searchParams.get('project_id')
    const projectId = projectParam === null ? undefined : (projectParam === '' ? null : projectParam)
    const page = await this.host.store.sessions.list({
      owner,
      limit: query.limit,
      ...(metadata === undefined ? {} : { metadata }),
      // Bot conversations run in sessions of their own; they are listed only when asked for by room or bot.
      ...(metadata?.['room_id'] === undefined && metadata?.['bot_id'] === undefined ? { withoutMetadataKey: 'room_id' } : {}),
      ...(projectId === undefined ? {} : { projectId }),
      ...(after === undefined ? {} : { cursor: encodeSessionCursor(after.createdAt, after.id) }),
    })
    const memo: Parameters<ApprovalLevels['effectiveMode']>[2] = new Map()
    json(res, 200, {
      object: 'list',
      // A bot's card chats are bot conversations: listed only when asked for by bot.
      data: await Promise.all(page.data.filter(row => metadata?.['bot_id'] !== undefined || !isBotCardChat(row.body?.metadata)).map(row => this.withMode(this.host.sessionRegistry.getOAISession(row.id) ?? sessionFromRow(row), row, memo))),
      first_id: page.data[0]?.id ?? null,
      last_id: page.data.at(-1)?.id ?? null,
      has_more: page.nextCursor !== null,
    })
  }

  /**
   * Find the session index row the owner holds, or answer 404.
   * @param res - response that receives the 404.
   * @param owner - calling principal.
   * @param sessionId - session id from the route.
   * @returns the row, or `undefined` after a 404 was written.
   */
  async requireSession(res: ServerResponse, owner: OwnerId, sessionId: string): Promise<SessionIndexRow | undefined> {
    const row = await this.host.store.sessions.get(sessionId, owner)
    if (!row) notFound(res, `Session "${sessionId}" not found`)
    return row
  }

  async getSession(res: ServerResponse, params: Record<string, string>, owner: OwnerId): Promise<void> {
    const row = await this.requireSession(res, owner, routeParam(params, 'session_id'))
    if (!row) return
    const session = await this.withMode(this.host.sessionRegistry.getOAISession(row.id) ?? sessionFromRow(row), row)
    json(res, 200, { ...session, ...await this.host.toolRoutes.sessionSummary(owner, configOf(row).agent) })
  }

  /** The session with its effective approval level (this chat's own override, else the agent's or bot's). */
  async withMode(session: OAIAgentSession, row: SessionIndexRow, memo?: Parameters<ApprovalLevels['effectiveMode']>[2]): Promise<OAIAgentSession> {
    return { ...session, approval_mode: await this.host.approvalLevels.effectiveMode(row, undefined, memo) }
  }

  /**
   * `POST /v1/agents/sessions/{id}/approval_mode`: set or clear this chat's own approval level.
   * Body `{ approval_mode: 'ask' | 'edits' | 'full' | null }`; `null` returns to the agent's or bot's level.
   */
  async setApprovalMode(req: IncomingMessage, res: ServerResponse, params: Record<string, string>, owner: OwnerId): Promise<void> {
    const row = await this.requireSession(res, owner, routeParam(params, 'session_id'))
    if (!row) return
    const body = await readBody(req) as { approval_mode?: unknown }
    const mode = body.approval_mode
    if (mode !== null && !isApprovalMode(mode)) {
      writeRequestError(res, new AgentsApiRequestError('Field "approval_mode" must be "ask", "edits", "full" or null', 400, 'bad_request'))
      return
    }
    const session = await this.mergeSessionMetadata(row, owner, { [SESSION_APPROVAL_KEY]: mode })
    if (session === undefined) {
      notFound(res, `Session "${row.id}" not found`)
      return
    }
    json(res, 200, await this.withMode(session, await this.host.store.sessions.get(row.id, owner) ?? row))
  }

  async updateSession(req: IncomingMessage, res: ServerResponse, params: Record<string, string>, owner: OwnerId): Promise<void> {
    const sessionId = routeParam(params, 'session_id')
    const row = await this.requireSession(res, owner, sessionId)
    if (!row) return
    const body = await readBody(req) as unknown as UpdateSessionParams
    try {
      const session = await this.changeSettings(row, owner, body)
      if (session === undefined) {
        notFound(res, `Session "${sessionId}" not found`)
        return
      }
      json(res, 200, await this.withMode(session, await this.host.store.sessions.get(row.id, owner) ?? row))
    } catch (error: unknown) {
      if (!(error instanceof AgentsApiRequestError)) throw error
      writeRequestError(res, error)
    }
  }

  /**
   * Apply a settings update: validate (including a Project move), retarget the
   * live agent when the model or reasoning effort changed, then write the index,
   * then the live projection.
   * @param row - the session's index row.
   * @param owner - calling principal.
   * @param body - update body.
   * @returns the updated resource, or `undefined` when the row disappeared.
   * @throws AgentsApiRequestError 400 when `agent.model` would be empty, 404 for a foreign or missing Project, 409 `project_archived` for an archived one, or 409 `session_setting_not_live` when the live agent cannot take the change; nothing is stored then.
   */
  async changeSettings(row: SessionIndexRow, owner: OwnerId, body: UpdateSessionParams): Promise<OAIAgentSession | undefined> {
    const projectId = sessionProjectId(body.project_id)
    if (projectId !== undefined && projectId !== null) await this.host.activeProject(owner, projectId)
    const current = configOf(row)
    await this.#staysWhereItRuns(current.agent, body.agent)
    let next = applySessionUpdate(current, { ...body, ...(projectId === undefined ? {} : { project_id: projectId }) })
    if (next === undefined) {
      throw new AgentsApiRequestError('Field "agent.model" cannot be null or empty', 400, 'bad_request')
    }
    if (body.agent?.brain !== undefined) next = { ...next, agent: await this.#withBrain(next, owner, body.agent.brain) }
    const merge = body.metadata_merge
    if (merge !== undefined && (merge === null || typeof merge !== 'object' || Object.values(merge).some(value => value !== null && typeof value !== 'string'))) {
      throw new AgentsApiRequestError('Field "metadata_merge" must map keys to strings or null', 400, 'bad_request')
    }
    // A merge-only update skips the whole-row write below, which would overwrite a concurrent merge with this request's stale copy.
    if (body.agent === undefined && body.metadata === undefined && merge !== undefined) {
      if (projectId === undefined) return this.mergeSessionMetadata(row, owner, merge)
      const moved = await this.host.store.sessions.update(row.id, owner, { projectId })
      if (!moved) return undefined
      return this.mergeSessionMetadata(row, owner, merge)
    }
    if (this.host.outside.modelId(next.agent) !== this.host.outside.modelId(current.agent) || next.agent.reasoning?.effort !== current.agent.reasoning?.effort) {
      await this.applyLiveModel(row, next.agent, current.agent.model)
    }
    const updated = await this.host.store.sessions.update(row.id, owner, {
      model: this.host.outside.modelId(next.agent),
      reasoningEffort: next.agent.reasoning?.effort ?? null,
      ...(projectId === undefined ? {} : { projectId }),
      body: next,
    })
    if (!updated) return undefined
    // With a brain a chat has no Vault secrets (`own-sandbox.ts`); without one it gets them back, at the next message.
    if ((next.agent.brain == null) !== (current.agent.brain == null)) this.host.outdated.set(row.id, async () => true)
    const settled = this.host.sessionRegistry.applyConfig(row.id, next) ?? sessionFromRow(updated)
    return merge === undefined ? settled : this.mergeSessionMetadata(row, owner, merge)
  }

  /**
   * The chat's agent with another brain, or none (`null`).
   * @throws AgentsApiRequestError 400 `model_switch_unsupported` for a brain that cannot answer in this chat.
   */
  async #withBrain(config: SessionConfig, owner: OwnerId, brain: { tool: string; model?: string | null } | null): Promise<OAIAgent> {
    const error = validateBrainField(brain)
    if (error !== undefined) throw new AgentsApiRequestError(error, 400, 'bad_request')
    const agent = settleChatBrain({ ...config.agent, brain }, {
      mounted: this.host.chatBrains, hasPlace: brain !== null && await this.host.brainPlace(owner, config.environment, isBotAgent(config.agent) || config.metadata['bot_id'] !== undefined),
    })
    if (brain !== null && brainRoute(agent) === undefined) throw new AgentsApiRequestError('This chat cannot move to that agent. Start a new chat with it.', 400, 'model_switch_unsupported')
    return agent
  }

  /**
   * A chat stays where it runs: DSH summarises a chat when its model changes, which an outside agent cannot do. The
   * agent's own model may change.
   * @throws AgentsApiRequestError 400 `model_switch_unsupported`.
   */
  async #staysWhereItRuns(current: OAIAgent, patch: UpdateSessionParams['agent']): Promise<void> {
    const outside = this.host.outside
    const now = outside.split(current).runs_on ?? null
    const wanted = outside.split(patch ?? {})
    const moves = wanted.runs_on !== undefined && (wanted.runs_on ?? null) !== now
    if (now === null) {
      if (moves) throw new AgentsApiRequestError('This chat cannot move to another agent. Start a new chat with it.', 400, 'model_switch_unsupported')
      return
    }
    const name = (await outside.list()).find(agent => agent.id === now)?.name ?? now
    const refuse = (): AgentsApiRequestError => new AgentsApiRequestError(`This chat runs on ${name} and stays there. Start a new chat to use something else.`, 400, 'model_switch_unsupported')
    if (moves) throw refuse()
    if (typeof wanted.model === 'string' && wanted.model !== outside.split(current).model) {
      const agent = await outside.check({ runs_on: now })
      if (!agent.models.includes(wanted.model)) throw refuse()
    }
  }

  /**
   * Merge metadata keys into a session (`null` deletes a key) and refresh the live projection.
   * @param row - the session's index row.
   * @param owner - calling principal.
   * @param merge - keys to set or delete.
   * @returns the updated resource, or `undefined` when the row disappeared or has no stored setup.
   */
  async mergeSessionMetadata(row: SessionIndexRow, owner: OwnerId, merge: Record<string, string | null>): Promise<OAIAgentSession | undefined> {
    const updated = await this.host.store.sessions.mergeMetadata(row.id, owner, merge)
    if (updated?.body == null) return undefined
    return this.host.sessionRegistry.applyConfig(row.id, configOf(updated)) ?? sessionFromRow(updated)
  }

  /**
   * Point the session's live agent at a model and reasoning effort. The agent
   * applies the complete selection from its next model step; a step already
   * running is unchanged.
   * @param row - the session's index row, used to resume the agent when it is not live.
   * @param agent - the agent configuration after the update.
   * @param modelBefore - the model before the update; a model that is not offered is refused only when it differs from this.
   * @throws AgentsApiRequestError 409 `session_setting_not_live` when no live agent exists, the model is not offered, the route or effort is unsupported, or the selection cannot be recorded.
   */
  async applyLiveModel(row: SessionIndexRow, agent: OAIAgent, modelBefore: string | null): Promise<void> {
    const notLive = (message: string): AgentsApiRequestError => new AgentsApiRequestError(message, 409, 'session_setting_not_live')
    try {
      await this.host.ensureLive(row)
    } catch (error: unknown) {
      throw notLive(`Session "${row.id}" is not running and could not be resumed: ${errorMessage(error)}`)
    }
    const live = this.host.ctx.agents.get(SessionId(row.id))
    if (live === undefined) throw notLive(`Session "${row.id}" has no running agent`)
    const outside = this.host.outside.route(agent)
    const model = outside?.model ?? agent.model ?? this.host.defaultModelName()
    const found = outside !== undefined ? { provider: outside.provider, known: true } : await lookUpModel(
      this.host.ctx,
      model,
      live.model.current()?.provider ?? this.host.ctx.agentDefaultModel.currentSelection().provider,
    )
    if (found.known === false && model !== modelBefore) throw notLive(`Model "${model}" is not offered by any configured provider`)
    const provider = found.provider
    const effort = outside === undefined ? agent.reasoning?.effort : undefined
    const route = { provider, model, ...(effort == null ? {} : { reasoningEffort: ReasoningEffortId(effort) }) }
    try {
      await this.host.ctx.llm.resolveCallConfig(route)
      live.model.select(route)
    } catch (error: unknown) {
      throw notLive(errorMessage(error))
    }
  }

  async deleteSession(res: ServerResponse, params: Record<string, string>, owner: OwnerId): Promise<void> {
    const sessionId = routeParam(params, 'session_id')
    if (!await this.requireSession(res, owner, sessionId)) return
    // Order matters: the live agent is stopped first so a turn in flight cannot
    // call `schedule_create this_session` after the sweep; then the tasks go; the
    // index row goes last. When the sweep fails the session stays indexed and
    // resumes on its next use.
    await this.stopLiveAgent(sessionId)
    try {
      await this.deleteSchedulesForSession(sessionId)
    } catch (error: unknown) {
      this.host.ctx.logger.warn(`agents-api: schedule cleanup for ${sessionId} failed: ${errorMessage(error)}`)
      json(res, 500, { error: { type: 'server_error', message: 'Scheduled tasks for this session could not be removed', code: 'schedule_cleanup_failed' } })
      return
    }
    await this.discardSession(owner, sessionId)
    json(res, 200, { id: sessionId, object: 'agent.session.deleted', deleted: true })
  }

  /**
   * Remove a session's environments, index row, pending approvals and function
   * calls, registry entry, and live agent without an HTTP request. Scheduled
   * tasks that deliver to it are not touched; `DELETE /agents/sessions/{id}`
   * removes them first.
   * @param owner - owner of the session.
   * @param sessionId - session to remove.
   * @throws StoreUnavailableError when the store is unavailable.
   */
  async discardSession(owner: OwnerId, sessionId: string): Promise<void> {
    // The chat's coding runs end first: the run's row goes with the session, and its sandbox may go with the environments.
    await this.stopLiveAgent(sessionId)
    await this.host.deleteEnvironmentsForSession(owner, sessionId)
    await this.host.store.files.deleteForSession(owner, sessionId)
    await this.host.keptFiles.remove(sessionId).catch((error: unknown) => {
      this.host.ctx.logger.warn(`agents-api: could not remove the kept files of ${sessionId}: ${errorMessage(error)}`)
    })
    await this.host.store.learningData.deleteSession(owner, sessionId)
    await this.host.store.sessions.delete(sessionId, owner)
    this.host.sessionRegistry.delete(sessionId)
    this.host.statusWrites.delete(sessionId)
    this.host.vault.clearTemp(sessionId)
    this.host.projectContext.forget(sessionId)
    await this.stopLiveAgent(sessionId)
    this.host.changes.forget(sessionId)
    this.host.deliverablesCache.delete(sessionId)
    this.host.appsCache.delete(sessionId)
    // Its working folder and DSH's log of it, once nothing writes to them.
    this.host.ops.files.forget(owner, sessionId)
  }

  /**
   * A live chat that mounted an older view of the owner's coding tools (a sign-in, sign-out, "Use for coding" or a default
   * model changed since), or whose set-up is `outdated` (another brain, a computer connected since), gets a new agent at its next message, but only when it has no turn and no open work: DSH answers
   * a result only to the agent that handed the work over, so a new agent would lose it. Otherwise it stays as it is and is
   * looked at again at the next message after the work ends.
   * @param row - the session about to receive a message.
   */
  async refreshIfStale(row: SessionIndexRow): Promise<void> {
    if (this.host.sessionRegistry.get(row.id) === undefined) return
    const coding = codingHost()
    const mounted = coding?.mounted.get(row.id)
    const isOld = coding !== undefined && mounted !== undefined && mounted.revision !== await coding.revision(mounted.owner)
    if (!isOld && await this.host.outdated.get(row.id)?.() !== true) return
    const status = this.host.sessionRegistry.get(row.id)?.projector.status
    const agentStatus = (this.host.handles.get(row.id)?.agent as { status?: string } | undefined)?.status
    if (status === 'in_progress' || status === 'requires_action' || (agentStatus !== undefined && agentStatus !== 'idle')) return
    const settling = (): boolean => false
    if (await hasOpenWork({ open: this.host.openDelegations, settling, store: this.host.store }, row.ownerId as OwnerId, row.id)) return
    this.host.outdated.delete(row.id)
    await this.stopLiveAgent(row.id)
    this.host.sessionRegistry.unload(row.id)
  }

  /**
   * Cancel the session's turn, reject its pending approvals and function calls,
   * and dispose the live agent. Safe to call twice and for a session with no
   * live agent.
   * @param sessionId - session whose agent stops.
   */
  async stopLiveAgent(sessionId: string): Promise<void> {
    const setup = this.host.setups.get(sessionId)
    if (setup !== undefined) {
      setup.dropQueued = true
      await setup.settled
    }
    this.host.setupFailures.delete(sessionId)
    this.host.connectWatcher.stop(sessionId)
    browserPorts.releaseSession(sessionId)
    this.host.browserRecorder.forget(sessionId)
    this.host.changes.abandon(sessionId)
    this.host.approvals.cancelAll(sessionId)
    this.host.pendingBySession.get(sessionId)?.rejectAll(new Error(`Session "${sessionId}" was deleted`))
    this.host.pendingBySession.delete(sessionId)
    const live = this.host.ctx.agents.get(SessionId(sessionId))
    live?.cancel({ kind: 'user' }, { keepInbox: true })
    if (live !== undefined) {
      // DSH keeps an accepted coding run independent of its parent: only this ends it (it needs no stored row).
      try {
        await subagentsOf(this.host.ctx).drainDescendants([live])
      } catch (error: unknown) {
        this.host.ctx.logger.warn(`agents-api: could not stop the work of ${sessionId}: ${errorMessage(error)}`)
      }
    }
    const handle = this.host.handles.get(sessionId)
    this.host.handles.delete(sessionId)
    if (handle) {
      try {
        await handle.dispose()
      } catch {
        // Host teardown already ran; the Agents API session is unregistered.
      }
    }
  }

  /**
   * Delete every scheduled task that delivers to or involves `sessionId`
   * (chat-created `new` tasks list the chat only in `involvedSessionIds`, and a
   * delivered `new_once` task is retargeted). Runs before the index row is
   * removed, so `agentFor` never hands a deleted session's deliveries to the
   * Host's default resolver. A task already deleted elsewhere is skipped.
   * @param sessionId - session being deleted.
   * @throws when the schedule service rejects `catalog` or a delete; the session is then left in place.
   */
  async deleteSchedulesForSession(sessionId: string): Promise<void> {
    const schedule = this.host.schedule()
    if (schedule === undefined) return
    for (const entry of await schedule.catalog()) {
      const targeted = 'sessionId' in entry.target && entry.target.sessionId === sessionId
      if (!targeted && !entry.involvedSessionIds.includes(SessionId(sessionId))) continue
      await schedule.edit({ id: entry.id, action: 'delete' })
    }
  }

  /**
   * Record a status change in the session index. Writes for one session run in
   * the order the statuses were produced; a failed write is logged and never
   * thrown into the Session event listener that produced it.
   * @param sessionId - session id.
   * @param status - new status.
   * @param error - error text for `failed`, else `null`.
   */
  recordStatus(sessionId: string, status: SessionStatus, error: string | null): void {
    const store = this.host.attachedStore
    if (store === undefined) return
    const previous = this.host.statusWrites.get(sessionId) ?? Promise.resolve()
    const next = previous
      .then(() => store.sessions.update(sessionId, 'any', { status, lastError: error }))
      .then(() => undefined, (failure: unknown) => {
        this.host.ctx.logger.warn(`agents-api: status write for ${sessionId} failed: ${errorMessage(failure)}`)
      })
    this.host.statusWrites.set(sessionId, next)
  }

  /**
   * Show the session's pending approvals and questions, and write the status
   * that follows from them.
   * @param sessionId - session id.
   * @param actions - all pending `approval` actions.
   */
  setInteractionActions(sessionId: string, actions: readonly OAIRequiredAction[]): void {
    this.host.problems.noteWaiting(sessionId, actions.length)
    this.#notifyActions(sessionId, actions)
    const change = this.host.sessionRegistry.setInteractionActions(sessionId, actions)
    if (change !== undefined) this.recordStatus(sessionId, change.status, change.error)
  }

  /** Tell the owner about requests they have not been told about (the Notifier sends one message per request). */
  #notifyActions(sessionId: string, actions: readonly OAIRequiredAction[]): void {
    const requests = actions.filter(action => action.type === 'approval')
    if (requests.length === 0) return
    void this.host.problems.describe(sessionId).then((info) => {
      // A chat that started in a paired channel already shows its requests there.
      if (info === undefined || info.metadata['channel'] !== undefined) return
      for (const action of requests) this.host.notifier.background(info.owner, this.host.notifier.interactionItem({ name: info.name, sessionId, botId: info.metadata['kanban_card'] === undefined ? info.botId : null }, action))
    }).catch(() => undefined)
  }

  /**
   * Resolves when every status write requested so far has finished.
   * @returns a promise that never rejects.
   */
  async statusWritesSettled(): Promise<void> {
    await Promise.all([...this.host.statusWrites.values()])
  }

  /**
   * Project one Session event of a live session: fan its frames out and write
   * the status it produced.
   * @param sessionId - session id.
   * @param event - committed Session event.
   */
  applySessionEvent(sessionId: string, event: SessionEvent): void {
    // The projector clears its open turn on `turn/end`; capture it for the schedule hook first.
    const turnId = event.type === 'turn/end' ? this.host.sessionRegistry.getCurrentTurnId(sessionId) : undefined
    if ((event.type as string) === 'agent-preset/selected') this.host.commandsApi.invalidate()
    if (event.type === 'turn/start') this.host.changes.start(sessionId, `turn_${String(event.seq)}`)
    else if (event.type === 'turn/end') {
      // A recording still running stops with the turn; the end snapshot waits for its file.
      this.host.replays.turnEnded(sessionId)
      const recording = this.host.browserRecorder.turnEnded(sessionId)
      if (recording !== undefined) this.host.changes.hold(sessionId, recording)
      this.host.changes.end(sessionId)
    }
    const step = this.host.sessionRegistry.apply(sessionId, event)
    if (step?.status) this.recordStatus(sessionId, step.status.status, step.status.error)
    this.host.problems.touch(sessionId)
    if (step !== undefined && event.type === 'turn/end') this.#turnEnded(sessionId, step.frames)
    // The turn's end cleared the shown actions; a subagent's requests outlive it.
    if (step !== undefined && event.type === 'turn/end') {
      const pending = this.host.approvals.pending(sessionId)
      if (pending.length > 0) this.setInteractionActions(sessionId, pending)
      void this.#postScheduleResult(sessionId, turnId).catch((error: unknown) => {
        this.host.ctx.logger.warn(`room schedule delivery failed for session ${sessionId}: ${String(error)}`)
      })
    }
  }

  /**
   * A turn ended: write its usage to the ledger and update the session's problems. Both run in the background.
   * @param sessionId - session id.
   * @param frames - the frames the turn's end produced.
   */
  #turnEnded(sessionId: string, frames: readonly ReplayFrame[]): void {
    const turn = frames.map(frame => frame.event).find((event): event is Extract<typeof event, { turn: OAITurn }> => 'turn' in event && /^agent\.session\.turn\.(completed|failed|cancelled)$/u.test(event.type))?.turn
    const state = this.host.sessionRegistry.get(sessionId)
    if (turn === undefined || state === undefined) return
    const items = state.projector.items
    this.host.problems.turnEnded(sessionId, turn, items)
    const usage = this.#usageOf(sessionId, turn, items)
    this.host.usage.recordInBackground(usage)
    const { agent } = state.projector.base
    this.host.ops.turnEnded(sessionId, { id: agent.id, name: agent.name ?? undefined, model: agent.model ?? '' }, turn, items, usage)
  }

  /** @returns what the ledger records for `turn`: tokens summed over its steps (each step re-sends the conversation), model, provider and source. */
  async #usageOf(sessionId: string, turn: OAITurn, items: Parameters<typeof stepUsagesOf>[0]): Promise<RecordTurnInput | undefined> {
    const steps = stepUsagesOf(items, turn.id)
    const usage = steps.length > 0
      ? {
          input: steps.reduce((sum, step) => sum + step.input_tokens, 0),
          cached: steps.reduce((sum, step) => sum + step.input_tokens_details.cached_tokens, 0),
          output: steps.reduce((sum, step) => sum + step.output_tokens, 0),
          reasoning: steps.reduce((sum, step) => sum + step.output_tokens_details.reasoning_tokens, 0),
        }
      : turn.usage == null ? undefined : { input: turn.usage.input_tokens, cached: turn.usage.input_tokens_details.cached_tokens, output: turn.usage.output_tokens, reasoning: turn.usage.output_tokens_details.reasoning_tokens }
    const store = this.host.attachedStore
    if (usage === undefined || store === undefined) return undefined
    const row = await store.sessions.get(sessionId, 'any')
    if (row === undefined) return undefined
    const metadata = row.body?.metadata ?? {}
    const botId = metadata['bot_id'] ?? null
    let provider = ''
    try {
      if (row.body !== null) provider = (await this.host.agentOptionsFor(row.body.agent)).provider
    } catch {
      // An unknown route stays unpriced unless the catalog knows the model by name.
    }
    const scheduled = metadata['schedule'] === 'true' || items.some(item => item.type === 'message' && item.role === 'user' && item.source === 'schedule' && item.turn_id === turn.id)
    return {
      owner: row.ownerId, sessionId, turnId: turn.id, agentId: row.agentId, botId, model: row.model, provider, usage,
      source: scheduled ? 'schedule' : botId === null ? 'chat' : 'bot',
    }
  }

  /**
   * Deliver a completed scheduled turn into the room named on its session metadata. Run-now and timed
   * occurrences both end here; the DSH delivery receipt alone carries no answer.
   * @param sessionId - session the scheduled prompt was delivered to.
   * @param turnId - turn captured before `turn/end` cleared it.
   */
  async #postScheduleResult(sessionId: string, turnId: string | undefined): Promise<void> {
    const state = this.host.sessionRegistry.get(sessionId)
    if (state === undefined || turnId === undefined) return
    const metadata = state.projector.base.metadata
    const roomId = metadata['room_id']
    const botId = metadata['bot_id']
    if (metadata['schedule'] !== 'true' || roomId === undefined || botId === undefined) return
    if (!this.host.features.enabled('bots')) {
      // Rooms are off: report the lost delivery in the Inbox, never throw into the turn.
      this.host.problems.scheduleRefused(sessionId, new Error('rooms are not available on this server'))
      return
    }
    const text = roomScheduleResultOf(state.projector, turnId)
    if (text === undefined) return
    const row = await this.host.store.sessions.get(sessionId, 'any')
    if (row === undefined) return
    await deliverRoomScheduleResult(this.host.store, row.ownerId, {
      room_id: roomId,
      bot_id: botId,
      session_id: sessionId,
      text,
    })
  }
}
