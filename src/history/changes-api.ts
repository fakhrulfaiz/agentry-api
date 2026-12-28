/**
 * Per-turn changed files and diffs:
 *
 * - `GET /agents/sessions/:session_id/changes`: turns with a summary, newest first.
 * - `GET /agents/sessions/:session_id/turns/:turn_id/changes`: one turn's files.
 * - `GET /agents/sessions/:session_id/turns/:turn_id/changes/:index`: one file's diff.
 * - `POST /agents/sessions/:session_id/turns/:turn_id/changes/undo` and `.../redo`: put the turn's files back, or back again.
 *   Undo with `later` also puts back what the later answers changed.
 *
 * The API's own recorder (`changes-recorder.ts`) answers for the turns it has. For the others, a chat on this machine
 * reads DSH's `workspaceChanges` service (summaries announced by `workspace/changes` log events), which keeps them in
 * memory only and cannot put anything back. Files outside the workspace are counted but never listed or diffed.
 * Register before `/turns/:turn_id`.
 */
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { SessionEvent } from '@deepseek-ai/dsh-session'
import type { OwnerId } from '../auth/authenticator.ts'
import { badRequest, json, notFound, readBody, routeParam } from '../http.ts'
import type { Route } from '../gateway.ts'
import type { ChangesRecorder } from './changes-recorder.ts'
import { changeEventsByTurn, isOutside, toWireDiff, toWireSummary, turnIds, type ChangesSummary, type UndoState, type WorkspaceChangesLike } from './turn-changes.ts'

export interface ChangesApiDeps {
  requireSession(res: ServerResponse, owner: OwnerId, sessionId: string): Promise<unknown>
  /** The session's log, oldest first (empty when there is none). */
  events(sessionId: string): Promise<readonly SessionEvent[]>
  /** DSH's service, read at call time; absent means no changes for local chats. */
  workspaceChanges: () => WorkspaceChangesLike | undefined
  /** Whether the session runs on a sandbox (then DSH has nothing to say about it). */
  isSandbox(owner: OwnerId, sessionId: string): Promise<boolean>
  /** Whether the chat works now: a turn, a task it handed over, or an agent running beside it. */
  isBusy(owner: OwnerId, sessionId: string): Promise<boolean>
  recorder: ChangesRecorder
}

/** Where one turn's summary comes from. */
interface Source {
  summary: ChangesSummary | undefined
  undo: UndoState
  diff(index: number, signal: AbortSignal): ReturnType<WorkspaceChangesLike['diff']>
}

/** The recorder sees the workspace only; files DSH saw outside it stay counted. */
function withOutside(own: ChangesSummary, dsh: ChangesSummary | undefined): ChangesSummary {
  const outside = dsh?.files.filter(file => isOutside(file.path)) ?? []
  if (outside.length === 0) return own
  const sum = (of: 'added' | 'deleted'): number => own[of] + outside.reduce((all, file) => all + file[of], 0)
  return { turn: own.turn, files: [...own.files, ...outside], total: own.total + outside.length, added: sum('added'), deleted: sum('deleted') }
}

export class ChangesApi {
  constructor(private readonly deps: ChangesApiDeps) {}

  routes(): Route[] {
    return [
      { method: 'GET', pattern: '/agents/sessions/:session_id/changes', handler: (_req, res, _url, params, p) => this.list(res, params, p.owner) },
      { method: 'GET', pattern: '/agents/sessions/:session_id/turns/:turn_id/changes', handler: (_req, res, _url, params, p) => this.turn(res, params, p.owner) },
      { method: 'GET', pattern: '/agents/sessions/:session_id/turns/:turn_id/changes/:index', handler: (_req, res, _url, params, p) => this.file(res, params, p.owner) },
      { method: 'POST', pattern: '/agents/sessions/:session_id/turns/:turn_id/changes/undo', handler: (req, res, _url, params, p) => this.restore(req, res, params, p.owner, 'undo') },
      { method: 'POST', pattern: '/agents/sessions/:session_id/turns/:turn_id/changes/redo', handler: (req, res, _url, params, p) => this.restore(req, res, params, p.owner, 'redo') },
    ]
  }

  /** DSH's summaries of a chat on this machine; nothing for a sandbox chat. */
  private async host(owner: OwnerId, sessionId: string, events: readonly SessionEvent[]): Promise<(turnId: string) => Source> {
    const service = await this.deps.isSandbox(owner, sessionId) ? undefined : this.deps.workspaceChanges()
    const seqs = changeEventsByTurn(events)
    return (turnId) => {
      const seq = seqs.get(turnId)
      return {
        summary: seq === undefined ? undefined : service?.summary(sessionId, seq),
        undo: null,
        diff: (index, signal) => seq === undefined || service === undefined ? Promise.resolve(undefined) : service.diff(sessionId, seq, index, signal),
      }
    }
  }

  private async source(owner: OwnerId, sessionId: string, events: readonly SessionEvent[], turnId: string): Promise<Source> {
    const { recorder } = this.deps
    const own = await recorder.turn(sessionId, turnId)
    const dsh = (await this.host(owner, sessionId, events))(turnId)
    if (own === undefined) return dsh
    return {
      summary: withOutside(own.summary, dsh.summary),
      undo: own.undo,
      diff: (index, signal) => recorder.diff(sessionId, turnId, index, signal),
    }
  }

  private async list(res: ServerResponse, params: Record<string, string>, owner: OwnerId): Promise<void> {
    const sessionId = routeParam(params, 'session_id')
    if (await this.deps.requireSession(res, owner, sessionId) === undefined) return
    const events = await this.deps.events(sessionId)
    const own = new Map((await this.deps.recorder.list(sessionId)).map(entry => [entry.turnId, entry.summary]))
    const dsh = await this.host(owner, sessionId, events)
    const data = [...turnIds(events)].reverse().flatMap((turnId) => {
      const mine = own.get(turnId)
      const wire = toWireSummary(turnId, mine === undefined ? dsh(turnId).summary : withOutside(mine, dsh(turnId).summary))
      return wire.available && wire.total + wire.outside > 0 ? [{ turn_id: turnId, total: wire.total, added: wire.added, deleted: wire.deleted, outside: wire.outside }] : []
    })
    json(res, 200, { object: 'list', data })
  }

  private async turn(res: ServerResponse, params: Record<string, string>, owner: OwnerId): Promise<void> {
    const sessionId = routeParam(params, 'session_id')
    if (await this.deps.requireSession(res, owner, sessionId) === undefined) return
    const turnId = routeParam(params, 'turn_id')
    const events = await this.deps.events(sessionId)
    if (!turnIds(events).has(turnId)) {
      notFound(res, 'turn not found')
      return
    }
    const source = await this.source(owner, sessionId, events, turnId)
    json(res, 200, toWireSummary(turnId, source.summary, source.undo))
  }

  private async restore(req: IncomingMessage, res: ServerResponse, params: Record<string, string>, owner: OwnerId, direction: 'undo' | 'redo'): Promise<void> {
    const sessionId = routeParam(params, 'session_id')
    if (await this.deps.requireSession(res, owner, sessionId) === undefined) return
    const turnId = routeParam(params, 'turn_id')
    const body = await readBody(req)
    if (body['force'] !== undefined && typeof body['force'] !== 'boolean') {
      badRequest(res, 'Field "force" must be a boolean')
      return
    }
    if (body['later'] !== undefined && (typeof body['later'] !== 'boolean' || direction === 'redo')) {
      badRequest(res, 'Field "later" must be a boolean, and only an Undo takes it')
      return
    }
    const events = await this.deps.events(sessionId)
    if (!turnIds(events).has(turnId)) {
      notFound(res, 'turn not found')
      return
    }
    const all = [...turnIds(events)]
    const onwards = all.slice(all.indexOf(turnId))
    const result = await this.deps.recorder.restore(sessionId, body['later'] === true ? onwards : turnId, direction, body['force'] === true, () => this.deps.isBusy(owner, sessionId))
    const refused = (code: string, message: string, more: object = {}): void => {
      json(res, 409, { error: { type: 'invalid_request_error', code, message, ...more } })
    }
    if (result.ok) {
      const source = await this.source(owner, sessionId, events, turnId)
      json(res, 200, toWireSummary(turnId, source.summary, source.undo))
    } else if (result.code === 'turn_running') refused(result.code, 'The chat is working. Try again when it is done.')
    else if (result.code === 'files_changed') {
      // When only later answers changed them, one Undo of them all is offered.
      const answers = direction === 'undo' && body['later'] !== true ? await this.deps.recorder.onlyAnswers(sessionId, onwards) : 0
      refused(result.code, 'Files changed again after this.', { files: result.files, ...(answers > 1 ? { answers } : {}) })
    }
    else if (result.code === 'blocked') refused('restore_blocked', result.reason)
    else notFound(res, 'These changes can no longer be put back.')
  }

  private async file(res: ServerResponse, params: Record<string, string>, owner: OwnerId): Promise<void> {
    const sessionId = routeParam(params, 'session_id')
    if (await this.deps.requireSession(res, owner, sessionId) === undefined) return
    const turnId = routeParam(params, 'turn_id')
    const raw = routeParam(params, 'index')
    const index = /^\d{1,5}$/.test(raw) ? Number(raw) : -1
    const source = await this.source(owner, sessionId, await this.deps.events(sessionId), turnId)
    const listed = source.summary?.files[index]
    if (index < 0 || listed === undefined || isOutside(listed.path)) {
      notFound(res, 'These changes are no longer available.')
      return
    }
    const aborted = new AbortController()
    const onClose = (): void => { if (!res.writableEnded) aborted.abort() }
    res.on('close', onClose)
    try {
      const diff = await source.diff(index, aborted.signal)
      if (aborted.signal.aborted) return
      if (diff === undefined || isOutside(diff.path)) {
        notFound(res, 'These changes are no longer available.')
        return
      }
      json(res, 200, toWireDiff(diff))
    } catch {
      if (aborted.signal.aborted) return
      json(res, 503, { error: { type: 'server_error', code: 'changes_unavailable', message: 'The changes could not be read.' } })
    } finally {
      res.off('close', onClose)
    }
  }
}
