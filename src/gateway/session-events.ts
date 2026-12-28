/**
 * Session input events, the event stream, commands, items and turns.
 *
 * Moved out of `gateway.ts` unchanged; `host` is the gateway's closures (`GatewayHost`).
 */

import { noteTyped } from '../computers/link.ts'
import { refreshCanvasNote } from '../mount-show-app.ts'
import { settleCodingCalls } from '../coding/runs.ts'
import { HEARD_FLAG, NOTE_FLAG } from '../coding/note-block.ts'
import { codingHost } from '../coding/host.ts'
import { takeNote } from '../coding/notes.ts'
import type { IncomingMessage, ServerResponse } from 'node:http'
import type {} from '@deepseek-ai/dsh-agent-default-model'
import type {} from '@deepseek-ai/dsh-tools'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import type {} from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import { mintEventId } from '../bridge.ts'
import { AgentsApiRequestError } from '../errors.ts'
import { badRequest, errorMessage, json, listQuery, notFound, paginate, readBody, routeParam, writeRequestError } from '../http.ts'
import { fileIdsFromInput, parseApprovalResponse, userTextFromInput } from '../input.ts'
import { copyIntoSandboxUploads } from '../sandbox/agentry-sandbox-provider.ts'
import { slashCommandItem } from '../items.ts'
import { COMMAND_NAME, commandNotFound } from '../commands.ts'
import { withFileIds } from '../files/item-parts.ts'
import { type AttachedFiles } from '../files/ingest.ts'
import { compareFramePositions, framePosition, frameSseId, parseFrameId, type FramePosition, type ProjectionBase } from '../history/projector.ts'
import { baseOf, configOf, sessionFromRow } from '../session-resource.ts'
import { writeEvent, writeSSEHeaders } from '../sse.ts'
import { type SessionIndexRow } from '../store/store.ts'
import type { OAIAgent, OAIAgentSession, OAIInputEvent, OAIRewind, OAISessionEvent, OAIToolResultInputEvent } from '../types.ts'
import type { OwnerId } from '../auth/authenticator.ts'
import type { GatewayHost } from './host.ts'
import { Rewinds } from './rewinds.ts'
import { brainRoute } from '../coding/chat-brain.ts'

export const STREAM_PING_MS = 15_000

/**
 * Accept CoreAgent's event list, a single input event, or a bare `{ input }`.
 * @param body - POST /events JSON.
 */
function inputEventsFromBody(body: Record<string, unknown>): OAIInputEvent[] {
  if (Array.isArray(body['events'])) return body['events'] as OAIInputEvent[]
  const type = body['type']
  if (typeof type === 'string' && type.startsWith('agent.session.input.')) {
    return [body as unknown as OAIInputEvent]
  }
  if ('input' in body) {
    return [{ type: 'agent.session.input.message', input: body['input'] } as OAIInputEvent]
  }
  return []
}

/** @returns the `rewind` of a message event, checked. */
function parseRewind(value: unknown): OAIRewind | undefined {
  if (value === undefined || value === null) return undefined
  const rewind = value as Partial<OAIRewind>
  if (typeof value !== 'object' || typeof rewind.item_id !== 'string' || [rewind.restore_files, rewind.force].some(flag => flag !== undefined && typeof flag !== 'boolean')) {
    throw new AgentsApiRequestError('Field "rewind" needs "item_id", with "restore_files" and "force" as booleans')
  }
  return rewind as OAIRewind
}

/** Thrown when a chat's agent is still not live after `startWaitMs`. */
class StartTimeout extends AgentsApiRequestError {
  constructor() {
    super('This chat is taking too long to start. Your message was not sent; try again.', 503, 'session_start_timeout')
  }
}

/** Settles as `work` does, or rejects with `StartTimeout` after `ms`; `work` itself goes on. */
async function withinStart(work: Promise<void>, ms: number): Promise<void> {
  let timer: NodeJS.Timeout | undefined
  try {
    await Promise.race([work, new Promise<never>((_resolve, reject) => { timer = setTimeout(() => { reject(new StartTimeout()) }, ms) })])
  } finally {
    clearTimeout(timer)
  }
}

/** Session input events, the event stream, commands, items and turns. */
export class SessionEvents {
  /** How long a message waits for its chat's agent: over the sandbox create budget (180 s), under the 300 s clients give up at. */
  startWaitMs = 200_000
  /** Per session, the message requests still waiting for its agent; a cancel marks them, and they are then refused. */
  readonly #waiting = new Map<string, Set<{ cancelled: boolean }>>()

  constructor(private readonly host: Pick<GatewayHost, 'changes' | 'approvals' | 'changeSettings' | 'commands' | 'commandsAllow' | 'commandsRunning' | 'ctx' | 'ensureLive' | 'history' | 'ingest' | 'isBusy' | 'outside' | 'pendingBySession' | 'recordStatus' | 'requireSession' | 'resuming' | 'routeAcceptsImages' | 'sandboxOfSession' | 'liveWords' | 'sessionRegistry' | 'setups' | 'skillInvalidations' | 'store' | 'usage'>) {
    this.rewinds = new Rewinds(host)
  }

  readonly rewinds: Rewinds

  /**
   * `POST /agents/sessions/:session_id/commands/:name`: run one Host slash
   * command outside a turn and answer its outcome. Refused with 409
   * `session_busy` while a turn is running or another command is executing.
   * @param req - request carrying `{ input?: string }`.
   * @param res - outgoing response.
   * @param params - route captures `session_id` and `name`.
   * @param owner - authenticated caller.
   */
  async runCommand(req: IncomingMessage, res: ServerResponse, params: Record<string, string>, owner: OwnerId): Promise<void> {
    const sessionId = routeParam(params, 'session_id')
    const name = routeParam(params, 'name')
    const row = await this.host.store.sessions.get(sessionId, owner)
    if (!row) {
      notFound(res, `Session "${sessionId}" not found`)
      return
    }
    const body = await readBody(req)
    if (body.input !== undefined && typeof body.input !== 'string') {
      badRequest(res, '"input" must be a string')
      return
    }
    const commands = this.host.commands()
    if (commands === undefined || !COMMAND_NAME.test(name) || (this.host.commandsAllow !== undefined && !this.host.commandsAllow.has(name))) {
      commandNotFound(res, name)
      return
    }
    try {
      await this.host.ensureLive(row)
    } catch (error: unknown) {
      if (error instanceof AgentsApiRequestError) {
        writeRequestError(res, error)
        return
      }
      json(res, 500, { error: { type: 'server_error', message: errorMessage(error), code: 'session_resume_failed' } })
      return
    }
    const agent = this.host.ctx.agents.get(SessionId(sessionId))
    if (agent === undefined) {
      notFound(res, `Session "${sessionId}" not found`)
      return
    }
    const status = this.host.sessionRegistry.get(sessionId)?.projector.status
    if (status === 'in_progress' || status === 'requires_action' || this.host.commandsRunning.has(sessionId)) {
      writeRequestError(res, new AgentsApiRequestError('The session is busy: wait for the current turn or command to finish', 409, 'session_busy'))
      return
    }
    const input = typeof body.input === 'string' && body.input !== '' ? ` ${body.input}` : ''
    const aborted = new AbortController()
    const onClose = (): void => {
      if (!res.writableEnded) aborted.abort()
    }
    res.on('close', onClose)
    this.host.commandsRunning.add(sessionId)
    try {
      const execution = await commands.execute(agent, `/${name}${input}`, [], aborted.signal)
      if (execution === undefined) {
        commandNotFound(res, name)
        return
      }
      const item = this.host.sessionRegistry.get(sessionId)?.projector.items
        .find(candidate => candidate.type === 'slash_command' && candidate.command_id === execution.commandId)
        ?? slashCommandItem({ seq: 0, commandId: execution.commandId, name }, execution.result, null)
      json(res, 200, {
        command_id: execution.commandId,
        name,
        status: execution.result.kind,
        ...(execution.result.text === undefined ? {} : { text: execution.result.text }),
        item,
      })
    } catch (error: unknown) {
      this.host.ctx.logger.warn(`agents-api: command "${name}" failed in session ${sessionId}: ${errorMessage(error)}`)
      json(res, 500, { error: { type: 'server_error', message: `Command "${name}" failed`, code: 'command_failed' } })
    } finally {
      this.host.commandsRunning.delete(sessionId)
      res.off('close', onClose)
    }
  }

  async postEvents(req: IncomingMessage, res: ServerResponse, params: Record<string, string>, owner: OwnerId): Promise<void> {
    const sessionId = routeParam(params, 'session_id')
    const row = await this.host.store.sessions.get(sessionId, owner)
    if (!row) {
      notFound(res, `Session "${sessionId}" not found`)
      return
    }
    const input = await readBody(req)
    const batch = inputEventsFromBody(input)
    try {
      await this.validateBatchFiles(owner, batch, row)
    } catch (error: unknown) {
      if (error instanceof AgentsApiRequestError) {
        writeRequestError(res, error)
        return
      }
      throw error
    }
    if (batch.length > 0 && batch.every(evt => evt.type === 'agent.session.input.approval_response')
      && this.host.sessionRegistry.get(sessionId) === undefined) {
      // Approvals never survive a restart, so there is nothing to resume for.
      writeRequestError(res, new AgentsApiRequestError('No pending approval: the session is not running', 404, 'approval_not_found'))
      return
    }
    if (batch.some(evt => evt.type === 'agent.session.input.cancel')) {
      for (const request of this.#waiting.get(sessionId) ?? []) request.cancelled = true
      const setup = this.host.setups.get(sessionId)
      if (setup !== undefined) setup.dropQueued = true
      // Nothing runs before the agent is live, so Stop never waits for a start (or causes one). A turn a restart cut off
      // (still marked running, no agent) is the exception: only the resume below ends it.
      const cutOff = row.status === 'in_progress' || row.status === 'requires_action'
      const notLive = this.host.resuming.has(sessionId) || this.host.sessionRegistry.get(sessionId) === undefined
      if (batch.every(evt => evt.type === 'agent.session.input.cancel') && (setup !== undefined || (notLive && !cutOff))) {
        await this.#cancelBeforeLive(res, row, owner, setup !== undefined)
        return
      }
    }
    const request = { cancelled: false }
    const waiting = this.#waiting.get(sessionId) ?? new Set()
    this.#waiting.set(sessionId, waiting.add(request))
    try {
      await withinStart(this.host.ensureLive(row), this.startWaitMs)
      if (request.cancelled) throw new AgentsApiRequestError('The message was stopped before it was sent', 409, 'message_cancelled')
    } catch (error: unknown) {
      if (error instanceof AgentsApiRequestError) {
        json(res, error.status, { error: { type: 'invalid_request_error', message: error.message, code: error.code } })
        return
      }
      json(res, 500, { error: { type: 'server_error', message: errorMessage(error), code: 'session_resume_failed' } })
      return
    } finally {
      waiting.delete(request)
      if (waiting.size === 0 && this.#waiting.get(sessionId) === waiting) this.#waiting.delete(sessionId)
    }
    if (!this.host.ctx.sessions.get(SessionId(sessionId))) {
      notFound(res, `Session "${sessionId}" not found`)
      return
    }
    try {
      for (const evt of batch) {
        await this.applyInputEvent(owner, row, evt)
      }
    } catch (error: unknown) {
      if (error instanceof AgentsApiRequestError) {
        writeRequestError(res, error)
        return
      }
      json(res, 500, {
        error: {
          type: 'server_error',
          message: errorMessage(error),
          code: 'event_apply_failed',
        },
      })
      return
    }
    json(res, 200, await this.sessionPayload(this.host.sessionRegistry.getOAISession(sessionId) ?? sessionFromRow(row), baseOf(row), owner))
  }

  /** Answers a cancel for a chat whose agent is not live; one still being set up shows idle from now on. */
  async #cancelBeforeLive(res: ServerResponse, row: SessionIndexRow, owner: OwnerId, settingUp: boolean): Promise<void> {
    const projector = this.host.sessionRegistry.get(row.id)?.projector
    if (settingUp && projector !== undefined) {
      projector.status = 'idle'
      this.host.recordStatus(row.id, 'idle', null)
      this.host.sessionRegistry.emitEphemeral(row.id, { type: 'agent.session.idle', event_id: mintEventId(), session: projector.snapshot() })
    }
    json(res, 200, await this.sessionPayload(this.host.sessionRegistry.getOAISession(row.id) ?? sessionFromRow(row), baseOf(row), owner))
  }

  /** Session plus the items and turns CoreWork reads after create and follow-up. */
  async sessionPayload(
    session: OAIAgentSession,
    base: ProjectionBase,
    owner: OwnerId,
  ): Promise<OAIAgentSession & { session: OAIAgentSession; items: unknown[]; turns: unknown[] }> {
    const page = { limit: 100, order: 'asc' as const }
    const folded = await this.host.history.fold(base)
    const items = settleCodingCalls(await withFileIds(this.host.store, owner, base.sessionId, paginate(folded.items, page).data))
    return { ...session, session, items, turns: paginate(folded.turns, page).data }
  }

  async streamEvents(req: IncomingMessage, res: ServerResponse, params: Record<string, string>, owner: OwnerId): Promise<void> {
    const sessionId = routeParam(params, 'session_id')
    const row = await this.host.requireSession(res, owner, sessionId)
    if (!row) return
    writeSSEHeaders(res)
    const header = req.headers['last-event-id']
    const raw = Array.isArray(header) ? header[0] : header
    // An unreadable id replays everything.
    const lastId: FramePosition | undefined = raw === undefined || raw === '' ? undefined : parseFrameId(raw) ?? { id: 0, sub: 0 }

    let open = true
    // Frames are written in order through one chain, because an item frame with attachments waits for its file ids.
    let chain = Promise.resolve()
    // A connection that died without a word (a laptop that slept, another network) is told apart from a quiet one by these.
    const ping = setInterval(() => { if (open && !res.writableEnded && !res.destroyed) res.write(': ping\n\n') }, STREAM_PING_MS)
    req.on('close', () => { clearInterval(ping) })
    const write = (evt: OAISessionEvent, sseId: string | undefined): void => {
      chain = chain
        .then(() => this.streamedEvent(owner, sessionId, evt))
        .then((ready) => {
          if (open) writeEvent(res, ready.type, ready, sseId)
        }, () => undefined)
    }
    if (lastId === undefined) {
      const unsubscribe = this.host.sessionRegistry.subscribe(sessionId, write)
      req.on('close', () => {
        open = false
        unsubscribe()
      })
      const session = this.host.sessionRegistry.getOAISession(sessionId) ?? sessionFromRow(row)
      const type = session.status === 'requires_action'
        ? 'agent.session.requires_action'
        : session.status === 'in_progress'
          ? 'agent.session.in_progress'
          : session.status === 'failed' ? 'agent.session.failed' : 'agent.session.idle'
      write({ type, event_id: mintEventId(), session }, undefined)
      const words = this.host.liveWords.of(sessionId)
      if (words !== undefined) write(words, undefined)
      return
    }

    // Subscribe before folding: frames produced while the log is read are buffered, then flushed after the replayed ones.
    let replaying = true
    const buffered: Array<{ evt: OAISessionEvent; sseId: string | undefined }> = []
    const unsubscribe = this.host.sessionRegistry.subscribe(sessionId, (evt, sseId) => {
      if (replaying) buffered.push({ evt, sseId })
      else write(evt, sseId)
    })
    req.on('close', () => {
      open = false
      unsubscribe()
    })
    let lastWritten = lastId
    try {
      for (const frame of await this.host.history.wireEvents(baseOf(row), lastId)) {
        write(frame.event, frameSseId(frame))
        lastWritten = framePosition(frame)
      }
    } catch (error: unknown) {
      unsubscribe()
      open = false
      clearInterval(ping)
      this.host.ctx.logger.warn(`agents-api: replay of ${sessionId} failed: ${errorMessage(error)}`)
      res.end()
      return
    }
    for (const { evt, sseId } of buffered) {
      const position = sseId === undefined ? undefined : parseFrameId(sseId)
      if (position !== undefined && compareFramePositions(position, lastWritten) <= 0) continue
      write(evt, sseId)
      if (position !== undefined) lastWritten = position
    }
    // Pending approvals are not in the log, so replay cannot show them: tell this client once.
    const live = this.host.sessionRegistry.getOAISession(sessionId)
    if (live !== undefined && (live.status === 'requires_action' || live.required_actions.some(action => action.type === 'approval'))) {
      write({ type: 'agent.session.requires_action', event_id: mintEventId(), session: live }, undefined)
    }
    const words = this.host.liveWords.of(sessionId)
    if (words !== undefined) write(words, undefined)
    replaying = false
  }

  /** `GET .../rewind?item_id=`: what going back to before that message would take. */
  async getRewind(res: ServerResponse, url: URL, params: Record<string, string>, owner: OwnerId): Promise<void> {
    const sessionId = routeParam(params, 'session_id')
    const row = await this.host.store.sessions.get(sessionId, owner)
    if (row === undefined) return notFound(res, `Session "${sessionId}" not found`)
    const itemId = url.searchParams.get('item_id')
    if (itemId === null || itemId === '') return badRequest(res, 'Parameter "item_id" is needed')
    const preview = await this.rewinds.preview(owner, row, itemId)
    if (preview === undefined) return notFound(res, 'There is no such message to go back to.')
    // A bot's chat goes back from its room, so that the room's own lines go too.
    json(res, 200, row.body?.metadata['room_id'] === undefined ? preview : { ...preview, reason: 'not_supported' })
  }

  /**
   * A stream event as the client receives it: a user message item's
   * attachments are named by their file ids, as in `GET .../items`.
   * @param owner - session owner.
   * @param sessionId - session id.
   * @param evt - wire event.
   * @returns the event to write.
   */
  async streamedEvent(owner: OwnerId, sessionId: string, evt: OAISessionEvent): Promise<OAISessionEvent> {
    if (!('item' in evt) || evt.item.type !== 'message' || !evt.item.content.some(part => 'attachment_id' in part)) return evt
    try {
      const [item] = await withFileIds(this.host.store, owner, sessionId, [evt.item])
      return { ...evt, item } as OAISessionEvent
    } catch {
      // The store is unavailable: the message still shows, without its file links.
      return evt
    }
  }

  async listItems(res: ServerResponse, url: URL, params: Record<string, string>, owner: OwnerId): Promise<void> {
    const row = await this.host.requireSession(res, owner, routeParam(params, 'session_id'))
    if (!row) return
    const page = await this.host.history.items(baseOf(row), listQuery(url))
    json(res, 200, { ...page, data: settleCodingCalls(await withFileIds(this.host.store, owner, row.id, page.data)) })
  }

  async listTurns(res: ServerResponse, url: URL, params: Record<string, string>, owner: OwnerId): Promise<void> {
    const row = await this.host.requireSession(res, owner, routeParam(params, 'session_id'))
    if (!row) return
    json(res, 200, await this.host.history.turns(baseOf(row), listQuery(url)))
  }

  async getTurn(res: ServerResponse, params: Record<string, string>, owner: OwnerId): Promise<void> {
    const turnId = routeParam(params, 'turn_id')
    const row = await this.host.requireSession(res, owner, routeParam(params, 'session_id'))
    if (!row) return
    const turn = await this.host.history.turn(baseOf(row), turnId)
    if (!turn) {
      notFound(res, `Turn "${turnId}" not found`)
      return
    }
    json(res, 200, turn)
  }

  async applyInputEvent(owner: OwnerId, row: SessionIndexRow, evt: OAIInputEvent): Promise<void> {
    const sessionId = row.id
    switch (evt.type) {
      case 'agent.session.input.message': return this.rewinds.locked(sessionId, async () => {
        const rewind = parseRewind(evt.rewind)
        const text = userTextFromInput(evt.input)
        const fileIds = fileIdsFromInput(evt.input)
        await this.host.ingest.validate(owner, fileIds)
        if (evt.model != null || evt.reasoning?.effort !== undefined) {
          const fresh = await this.host.store.sessions.get(sessionId, owner)
          if (fresh === undefined) throw new AgentsApiRequestError(`Session "${sessionId}" not found`, 404, 'resource_not_found')
          await this.host.changeSettings(fresh, owner, {
            agent: {
              ...(evt.model == null ? {} : { model: evt.model }),
              ...(evt.reasoning?.effort === undefined ? {} : { reasoning: { effort: evt.reasoning.effort } }),
            },
          })
        }
        const attached = fileIds.length === 0
          ? undefined
          : await this.attachFiles(owner, sessionId, fileIds, configOf((await this.host.store.sessions.get(sessionId, owner)) ?? row).agent)
        if (rewind !== undefined) {
          if (!text && attached === undefined) throw new AgentsApiRequestError('A rewind needs the message that follows it')
          if (row.body?.metadata['room_id'] !== undefined) throw new AgentsApiRequestError('A bot chat goes back from its room.', 409, 'rewind_unsupported')
          try {
            await this.rewinds.goBack(owner, (await this.host.store.sessions.get(sessionId, owner)) ?? row, rewind)
          } catch (error: unknown) {
            await attached?.rollback()
            throw error
          }
          // The spending limit was asked before anything changed.
          await this.#send(sessionId, text ?? '', attached)
          return
        }
        if (text || attached !== undefined) await this.triggerTurn(SessionId(sessionId), text ?? '', attached)
      })
      case 'agent.session.input.approval_response': {
        const response = parseApprovalResponse(evt)
        if (this.host.approvals.answer(sessionId, response.id, response.decision, response.payload, { remember: response.remember === true }) === 'not_found') {
          throw new AgentsApiRequestError(`No pending approval "${response.id}"`, 404, 'approval_not_found')
        }
        return
      }
      case 'agent.session.input.cancel': {
        this.host.approvals.cancelAll(sessionId)
        this.host.pendingBySession.get(sessionId)?.rejectAll(new Error('turn cancelled'))
        const agent = this.host.ctx.agents.get(SessionId(sessionId))
        agent?.cancel({ kind: 'user' }, { keepInbox: true })
        return
      }
      case 'agent.session.input.tool_result': {
        this.applyToolResult(sessionId, evt)
        return
      }
      case 'agent.session.input.function_call_output': {
        const output = typeof evt.output === 'string' ? evt.output : JSON.stringify(evt.output)
        this.applyToolResult(sessionId, {
          type: 'agent.session.input.tool_result',
          turn_id: evt.turn_id ?? this.host.sessionRegistry.getCurrentTurnId(sessionId) ?? '',
          call_id: evt.call_id,
          success: true,
          output,
        })
        return
      }
      default:
        return
    }
  }

  applyToolResult(sessionId: string, evt: OAIToolResultInputEvent): void {
    const pending = this.host.pendingBySession.get(sessionId)
    if (!pending?.has(evt.call_id)) {
      throw new AgentsApiRequestError(
        `No pending function call with call_id "${evt.call_id}"`,
        400,
        'unknown_call_id',
      )
    }
    if (evt.turn_id) {
      const current = this.host.sessionRegistry.getCurrentTurnId(sessionId)
      if (current !== undefined && current !== evt.turn_id) {
        throw new AgentsApiRequestError(
          `turn_id "${evt.turn_id}" does not match the open turn "${current}"`,
          400,
          'turn_mismatch',
        )
      }
    }
    const outcome = evt.success
      ? {
        success: true as const,
        output: typeof evt.output === 'string' ? evt.output : JSON.stringify(evt.output),
      }
      : { success: false as const, error: evt.error }
    if (!pending.complete(evt.call_id, outcome)) {
      throw new AgentsApiRequestError(
        `No pending function call with call_id "${evt.call_id}"`,
        400,
        'unknown_call_id',
      )
    }
  }

  /**
   * Check the file ids of every message event in a batch before any event is applied.
   * @param owner - authenticated caller.
   * @param batch - input events of one request.
   * @param row - the session they go to.
   * @throws AgentsApiRequestError as `AttachmentIngest.validate`, 400 `duplicate_file_id` when two events use one id, 400 `unsupported_content_part`, or 400 `model_takes_no_files` when the chat runs on an outside agent.
   */
  async validateBatchFiles(owner: OwnerId, batch: readonly OAIInputEvent[], row: SessionIndexRow): Promise<void> {
    const seen = new Set<string>()
    for (const evt of batch) {
      if (evt.type !== 'agent.session.input.message') continue
      const ids = fileIdsFromInput(evt.input)
      const refusal = ids.length === 0 || row.body === null ? undefined : this.host.outside.refusal(row.body.agent, 'files')
      if (refusal !== undefined) throw refusal
      for (const id of ids) {
        if (seen.has(id)) throw new AgentsApiRequestError('The same file id is used more than once', 400, 'duplicate_file_id')
        seen.add(id)
      }
      await this.host.ingest.validate(owner, ids)
    }
  }

  /**
   * Attach staged files to a session's next message.
   * @param owner - authenticated caller.
   * @param sessionId - session the message goes to.
   * @param fileIds - staged file ids.
   * @param agent - the session agent, to decide whether images go to the model as images.
   * @returns the blocks, note, and commit and rollback callbacks.
   * @throws AgentsApiRequestError as `AttachmentIngest.attach`.
   */
  async attachFiles(owner: OwnerId, sessionId: string, fileIds: readonly string[], agent: OAIAgent): Promise<AttachedFiles> {
    const cwd = this.host.sessionRegistry.get(sessionId)?.workspace ?? await this.host.history.workspace(sessionId)
    if (cwd === undefined) throw new AgentsApiRequestError(`Session "${sessionId}" has no workspace`, 409, 'uploads_unsafe')
    const sandbox = await this.host.sandboxOfSession(owner, sessionId)
    return this.host.ingest.attach({
      owner, sessionId, cwd, ids: fileIds, supportsImages: () => this.host.routeAcceptsImages(agent),
      ...(sandbox === undefined ? {} : { copy: (name: string, source: AsyncIterable<Uint8Array>) => copyIntoSandboxUploads(sandbox.provider, sandbox.record, name, source) }),
    })
  }

  async triggerTurn(sessionId: string, userText: string, attached?: AttachedFiles): Promise<void> {
    const running = this.host.sessionRegistry.get(sessionId)?.projector.status
    if (running !== 'in_progress' && running !== 'requires_action') {
      // A new turn only starts under the spending limits; a message steering a running turn is not refused.
      try {
        const body = (await this.host.store.sessions.get(sessionId, 'any'))?.body
        // A brain answers on the person's own plan.
        if (body == null || brainRoute(body.agent) === undefined) await this.host.usage.checkSession(sessionId, { problem: body?.metadata['bot_id'] !== undefined })
      } catch (error: unknown) {
        await attached?.rollback()
        throw error
      }
    }
    return this.#send(sessionId, userText, attached)
  }

  /**
   * Gives the running turn one more message; its agent reads it at the next step.
   * @returns false when no turn runs: nothing was sent, and the files are taken back.
   */
  async steerTurn(sessionId: string, userText: string, attached?: AttachedFiles): Promise<boolean> {
    const agent = this.host.ctx.agents.get(SessionId(sessionId))
    // Nothing is awaited between this check and the message, so it can never start a turn of its own.
    if (agent === undefined || this.host.sessionRegistry.get(sessionId)?.projector.status !== 'in_progress') {
      await attached?.rollback()
      return false
    }
    codingHost()?.budget.reset(sessionId)
    noteTyped(sessionId)
    agent.steer(createUserMessage({
      content: [
        ...(userText === '' ? [] : [{ type: 'text' as const, text: userText }]),
        ...(attached === undefined ? [] : [...attached.blocks, { type: 'text' as const, text: attached.note }]),
      ],
      source: { kind: 'user' },
    }))
    await attached?.commit()
    return true
  }

  async #send(sessionId: string, userText: string, attached?: AttachedFiles): Promise<void> {
    // A person (or a Kanban start) wrote: the coding runs a model may start in this chat count from here.
    codingHost()?.budget.reset(sessionId)
    noteTyped(sessionId)
    // What a coding run the user started directly came to rides with this message, once.
    const note = await takeNote(this.host.store, sessionId).catch((error: unknown) => {
      this.host.ctx.logger.warn(`agents-api: could not read the coding note of ${sessionId}: ${errorMessage(error)}`)
      return undefined
    })
    // So does what the person did with the files of an answer (Undo, Redo).
    const heard = await this.host.changes.takeHeard(sessionId).catch((error: unknown) => {
      this.host.ctx.logger.warn(`agents-api: could not read what was undone in ${sessionId}: ${errorMessage(error)}`)
      return undefined
    })
    // The model is told what is on the canvas before each new turn of a chat that already has some.
    if ((this.host.sessionRegistry.get(sessionId)?.projector.turns.length ?? 0) > 0) {
      await refreshCanvasNote(sessionId).catch((error: unknown) => { this.host.ctx.logger.warn(`agents-api: could not read the canvas of ${sessionId}: ${errorMessage(error)}`) })
    }
    const carried = this.rewinds.take(sessionId)
    return new Promise((resolve, reject) => {
      try {
        const agent = this.host.ctx.agents.get(SessionId(sessionId))
        if (!agent) throw new Error(`Agent "${sessionId}" is not running`)
        const message = createUserMessage({
          content: [
            // Our own block, first and flagged: the item list hides it, and a typed tag is never taken for it.
            ...(note === undefined ? [] : [{ type: 'text' as const, text: note.text, [NOTE_FLAG]: true }]),
            ...(heard === undefined ? [] : [{ type: 'text' as const, text: heard.text, [HEARD_FLAG]: true }]),
            ...(carried?.notes ?? []),
            ...(userText === '' ? [] : [{ type: 'text' as const, text: userText }]),
            ...(carried?.files ?? []),
            ...(attached === undefined ? [] : [...attached.blocks, { type: 'text' as const, text: attached.note }]),
          ],
          source: { kind: 'user' },
        })
        const status = this.host.sessionRegistry.get(sessionId)?.projector.status
        if (status === 'in_progress' || status === 'requires_action') {
          agent.steer(message)
        } else {
          // A new turn: the sandbox's skills may have changed since the last one.
          this.host.skillInvalidations.refreshSession(sessionId)
          agent.followup(message)
        }
      } catch (error) {
        void (attached?.rollback() ?? Promise.resolve()).then(() => {
          reject(error instanceof Error ? error : new Error(errorMessage(error)))
        })
        return
      }
      void Promise.all([attached?.commit(), note?.commit().catch(() => undefined), heard?.commit().catch(() => undefined)]).then(() => {
        resolve()
      })
    })
  }
}
