/**
 * Bridge from DSH approval and user-question requests to the Agents API
 * `approval` required action.
 *
 * DSH seams (pinned `dsh-v0.3.0-rc.4`; both are Cordis waterfalls, there is no
 * registration call):
 * - `approval/request`: `(req: ApprovalRequestEvent, next) => Promise<ApprovalOutcome>`
 *   with `ApprovalRequestEvent { agent; toolName; callId?; reason?; displayReason?; signal? }`
 *   and `ApprovalOutcome = 'allowed-once' | 'rejected' | 'cancelled' | 'unavailable'`
 *   (`dsh-user-approval/types`). `ApprovalService.request` appends
 *   `approval/asked { id, toolName, callId?, reason? }` before the waterfall
 *   runs and `approval/decided` after it settles; the `id` is the wire id here.
 * - `user-questions/request`: `(req: AskUserQuestionRequestEvent, next) => Promise<AskUserQuestionAnswer>`
 *   with `AskUserQuestionRequestEvent { questions; agent?; signal?; wait?: { callId; timed? } }`
 *   and `AskUserQuestionAnswer { answers: { id; selected: string[]; custom? }[] }`
 *   (`dsh-user-questions/types`). Empty `selected` without `custom` means skipped.
 *
 * The listeners run first (`prepend`): the DSH web remote bridge, mounted
 * earlier, otherwise holds every request while a DSH web tab is connected and
 * the Agents API client never sees it. They claim only requests whose agent is
 * a registered Agents API session, or a subagent (header `origin: subagent`)
 * of one, and call `next()` for everything else, so the DSH web UI keeps
 * answering its own sessions. A subagent's request surfaces on its parent
 * session as an `approval` action marked with `subagent_id`, and the parent's
 * `approval_response` answers it; it stays pending until answered or until the
 * child's own turn ends (the parent's turn ending does not cancel it, because
 * a child can outlive the parent's turn).
 *
 * Questions from a subagent never reach this listener: `UserQuestionService.ask`
 * refuses any agent that is not a live root (`DELEGATED_CALLER`) before the
 * waterfall runs, timed (`askTimed`) or not, and tells the child to put the
 * question in its final result. Timed questions of a root session
 * (`wait.timed`) need a client claim over RPC (`attachWait`); they are not
 * claimed. Pending requests live in memory only: after a restart DSH repair
 * closes the turn, so no approval is pending and an old id is not found.
 */

import { randomUUID } from 'node:crypto'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { Session, SessionEvent } from '@deepseek-ai/dsh-session'
import type { ApprovalOutcome, ApprovalRequestEvent } from '@deepseek-ai/dsh-user-approval/types'
import type { AskUserQuestionAnswer, AskUserQuestionItem, AskUserQuestionRequestEvent } from '@deepseek-ai/dsh-user-questions/types'
import { AgentsApiRequestError } from '../errors.ts'
import type { OAIRequiredAction } from '../types.ts'
import { takeSecretOutcome } from '../secrets/secret-outcomes.ts'
import type { ApprovalMode } from '../types.ts'
import { decideRequest, describeRequest, type CallInfo } from './levels.ts'

/** Decisions a client may post for an `approval` action. */
export type ApprovalDecision = 'approve' | 'deny' | 'answer'

/** The `approval` variant of {@link OAIRequiredAction}. */
export type ApprovalAction = Extract<OAIRequiredAction, { type: 'approval' }>

/** How a pending `approval` action ended. */
export interface ActionOutcome {
  status: 'approved' | 'denied' | 'answered' | 'skipped' | 'cancelled'
  /** For `answered`: the picked options and typed text. */
  answer?: string
}

/** Pending approvals and questions of the sessions this API owns. */
export interface ApprovalBridge {
  /**
   * Required actions currently waiting for a client answer.
   * @param sessionId - Agents API session id.
   * @returns the pending `approval` actions, oldest first.
   */
  pending(sessionId: string): ApprovalAction[]
  /**
   * Resolve one pending request.
   * @param sessionId - Agents API session id.
   * @param approvalId - `id` of the `approval` action.
   * @param decision - `approve`/`deny` for an approval; `answer` or `deny` (skip) for a question.
   * @param payload - for `answer`: `{ selected, custom? }` for one question, else `{ answers: [...] }`.
   * @param options - `remember`: with `approve`, also store the request's key as "Always allow" (ignored when the request cannot be remembered).
   * @returns `resolved`, or `not_found` when the id is unknown, already answered, or cancelled.
   * @throws AgentsApiRequestError 400 `decision_not_applicable` when the decision does not fit the request kind, or 400 `invalid_approval_response` when an `answer` payload does not answer every question.
   */
  answer(sessionId: string, approvalId: string, decision: ApprovalDecision, payload?: unknown, options?: { remember?: boolean }): 'resolved' | 'not_found'
  /**
   * Settle every pending request of a session as cancelled (approvals resolve
   * `cancelled`, questions reject).
   * @param sessionId - Agents API session id.
   */
  cancelAll(sessionId: string): void
  /**
   * The pending request with this id, whichever session shows it.
   * @returns the claimed session, the session that asked (a subagent's own id) and the action; undefined when none.
   */
  find(approvalId: string): { sessionId: string; source: string; action: ApprovalAction } | undefined
  /**
   * Ask for a decision on something a process of ours (not a DSH agent) wants to do, such as a coding tool speaking ACP
   * on This computer. The session's approval level and "Always allow" list decide first; otherwise an `approval` action
   * shows on the session until answered, aborted, or the session goes away. A turn ending does not cancel it.
   * @param sessionId - Agents API session that shows the request.
   */
  ask(sessionId: string, request: ExternalApproval): Promise<ApprovalOutcome>
}

/** A request from a process of ours that is not a DSH agent. */
export interface ExternalApproval {
  /** Who asks, as an id no DSH session has (so a turn ending does not cancel it). */
  source: string
  /** The coding run that asks; the request shows also while the chat has no open turn. */
  runId?: string | undefined
  /** DSH-style tool name: `bash` for a command, `edit` for a file change, else any name. */
  toolName: string
  callId?: string | undefined
  /** What a person reads. */
  prompt: string
  /** The call's input (`{ command }` for `bash`), used for the "Always allow" key. */
  input?: unknown
  /** The request changes files inside the session's folder (the `edits` level lets it through). */
  inWorkspace?: boolean | undefined
  /** Nobody watches this run: what is not allowed already is `unavailable`, not asked. */
  unattended?: boolean | undefined
  signal?: AbortSignal | undefined
}

/** The Agents API session a request is shown on. */
export interface ClaimedSession {
  /** Agents API session id. */
  sessionId: string
  /** Set when the request came from this subagent (Host child session id) of the session. */
  subagentId?: string
}

/**
 * Which Agents API session owns an agent: its own session when registered,
 * else the registered parent of a subagent.
 * @param agent - agent behind a DSH request.
 * @param isRegistered - whether a session id is a live Agents API session.
 * @returns the claim, or `undefined` to delegate the request.
 */
export function claimAgent(agent: Pick<Agent, 'session'>, isRegistered: (sessionId: string) => boolean): ClaimedSession | undefined {
  const session = agent.session
  if (isRegistered(session.id)) return { sessionId: session.id }
  const parent = session.header?.parentSession
  if (session.header?.origin === 'subagent' && parent !== undefined && isRegistered(parent)) {
    return { sessionId: parent, subagentId: session.id }
  }
  return undefined
}

/** Collaborators supplied by the plugin. */
export interface ApprovalBridgeDeps {
  /**
   * Which Agents API session owns an agent.
   * @param agent - agent behind a DSH request.
   * @returns the claim, or `undefined` to delegate the request.
   */
  claims(agent: Agent): ClaimedSession | undefined
  /**
   * Called after the pending set of a session changed.
   * @param sessionId - Agents API session id.
   * @param actions - all pending `approval` actions of the session.
   */
  onChange(sessionId: string, actions: OAIRequiredAction[]): void
  /**
   * Called once when a pending action ends, so a transcript can keep a record.
   * @param sessionId - Agents API session id.
   * @param approvalId - `id` of the action.
   * @param outcome - how it ended.
   */
  onResolved?(sessionId: string, approvalId: string, outcome: ActionOutcome): void
  /** The tool call (name and arguments) behind a request, when it was recorded. */
  callOf?(callId: string | undefined): CallInfo | undefined
  /** `mcp__<server>__` of the Composio tools, for the "Always allow" key of an app action. */
  composioPrefix?: string
  /**
   * The approval level and remembered keys that apply to a request, before anyone is asked.
   * @param claim - the session that shows the request (the parent chat for a subagent).
   * @param source - the session that asked (a helper's own id).
   */
  policy?(claim: ClaimedSession, source: string): Promise<{ level: ApprovalMode; alwaysAllow: readonly string[] } | undefined>
  /** Store keys as "Always allow" for the agent or bot of this session. */
  remember?(sessionId: string, keys: readonly string[]): Promise<void>
  /** A request was allowed without asking. */
  onAuto?(sessionId: string, auto: { approvalId: string; toolName: string; callId?: string; prompt: string; decidedBy: 'level' | 'always_allow'; subagentId?: string }): void
}

/** `source` is the session that asked: the claimed session itself, or its subagent. */
type Entry = { action: ApprovalAction; source: string; detach: () => void; keys?: string[] } & (
  | { kind: 'approval'; settle: (outcome: ApprovalOutcome) => void }
  | { kind: 'question'; questions: readonly AskUserQuestionItem[]; settle: (answer: AskUserQuestionAnswer) => void; reject: (error: Error) => void }
)

/** `approval/asked` payload remembered until its request reaches the listener. */
interface Asked {
  id: string
  toolName: string
  callId: string | undefined
}

/** Tools whose card is not Allow/Deny: how their two answers read in the saved record ("Signed in", "Skipped"). */
const OUTCOME_WORDS: Record<string, { approve: string; deny: string }> = {
  request_sign_in: { approve: 'Signed in', deny: 'Skipped' },
  secret_request: { approve: 'Saved to Vault', deny: 'Declined' },
}

/** Reason prefix written by `approveEscalation` in `dsh-sandbox`; a test pins it against the real function. */
const ESCALATION_REASON_PREFIX = 'escalate sandbox to '

/**
 * Install the answerers and the Session-event hook.
 * @param ctx - plugin context; every listener is registered through `ctx.effect`.
 * @param deps - session ownership and change notification.
 * @returns the bridge.
 */
export function installApprovalBridge(ctx: Context, deps: ApprovalBridgeDeps): ApprovalBridge {
  const pending = new Map<string, Map<string, Entry>>()
  const asked = new Map<string, Asked[]>()

  const actionsOf = (sessionId: string): ApprovalAction[] =>
    [...pending.get(sessionId)?.values() ?? []].map(entry => entry.action)

  const notify = (sessionId: string): void => {
    deps.onChange(sessionId, actionsOf(sessionId))
  }

  const remove = (sessionId: string, id: string): Entry | undefined => {
    const entries = pending.get(sessionId)
    const entry = entries?.get(id)
    if (entry === undefined) return undefined
    entry.detach()
    entries!.delete(id)
    if (entries!.size === 0) pending.delete(sessionId)
    return entry
  }

  const add = (sessionId: string, entry: Entry, signal: AbortSignal | undefined): void => {
    let entries = pending.get(sessionId)
    if (entries === undefined) {
      entries = new Map()
      pending.set(sessionId, entries)
    }
    entries.set(entry.action.id, entry)
    if (signal !== undefined) {
      const onAbort = (): void => {
        const dropped = remove(sessionId, entry.action.id)
        if (dropped === undefined) return
        drop(sessionId, dropped)
        notify(sessionId)
      }
      signal.addEventListener('abort', onAbort, { once: true })
      const detach = entry.detach
      entry.detach = () => {
        signal.removeEventListener('abort', onAbort)
        detach()
      }
    }
    notify(sessionId)
  }

  const drop = (sessionId: string, entry: Entry): void => {
    cancel(entry)
    deps.onResolved?.(sessionId, entry.action.id, { status: 'cancelled' })
  }

  /** Cancel every pending request that `source` asked, whichever session shows it. */
  const cancelSource = (source: string): void => {
    for (const [sessionId, entries] of [...pending]) {
      const ids = [...entries.values()].filter(entry => entry.source === source).map(entry => entry.action.id)
      for (const id of ids) {
        const entry = remove(sessionId, id)
        if (entry !== undefined) drop(sessionId, entry)
      }
      if (ids.length > 0) notify(sessionId)
    }
  }

  const takeAsked = (source: string, req: ApprovalRequestEvent): string => {
    const queue = asked.get(source) ?? []
    const index = queue.findIndex(row => row.toolName === req.toolName && row.callId === req.callId)
    if (index === -1) return `appr_${randomUUID().replaceAll('-', '')}`
    return queue.splice(index, 1)[0]!.id
  }

  ctx.effect(() => ctx.on('approval/request', async (req: ApprovalRequestEvent, next: () => Promise<ApprovalOutcome>) => {
    const claim = deps.claims(req.agent)
    if (claim === undefined || req.signal?.aborted === true) return next()
    const { sessionId, subagentId } = claim
    const source = req.agent.session.id
    const id = takeAsked(source, req)
    const prompt = req.displayReason?.en ?? req.reason ?? `Approve ${req.toolName}`
    const info = describeRequest(req, deps.callOf?.(req.callId), deps.composioPrefix ?? 'mcp__composio__')
    if (!info.alwaysAsk && deps.policy !== undefined) {
      const decidedBy = await deps.policy(claim, source).then(
        policy => policy === undefined ? undefined : decideRequest({ level: policy.level, alwaysAllow: policy.alwaysAllow, info }),
        () => undefined,
      )
      if ((req.signal as AbortSignal | undefined)?.aborted === true) return 'cancelled'
      if (decidedBy !== undefined) {
        deps.onAuto?.(sessionId, { approvalId: id, toolName: req.toolName, ...(req.callId === undefined ? {} : { callId: req.callId }), prompt, decidedBy, ...(subagentId === undefined ? {} : { subagentId }) })
        return 'allowed-once'
      }
    }
    const keys = info.alwaysAsk ? undefined : info.keys
    return new Promise<ApprovalOutcome>((resolve) => {
      add(sessionId, {
        kind: 'approval',
        source,
        detach: () => undefined,
        settle: resolve,
        ...(keys === undefined ? {} : { keys }),
        action: {
          type: 'approval',
          id,
          kind: req.reason?.startsWith(ESCALATION_REASON_PREFIX) === true ? 'sandbox_escalation' : 'tool_approval',
          prompt,
          options: ['approve', 'deny'],
          tool_name: req.toolName,
          ...(req.callId === undefined ? {} : { call_id: req.callId }),
          ...(subagentId === undefined ? {} : { subagent_id: subagentId }),
          can_remember: keys !== undefined,
          ...(keys === undefined ? {} : { remember_key: keys.join(', ') }),
        },
      }, req.signal)
    })
  }, { prepend: true }), 'agents-api: approval answerer')

  ctx.effect(() => ctx.on('user-questions/request', (req: AskUserQuestionRequestEvent, next: () => Promise<AskUserQuestionAnswer>) => {
    const claim = req.agent === undefined ? undefined : deps.claims(req.agent)
    if (claim === undefined || req.wait?.timed === true || req.signal?.aborted === true) return next()
    const { sessionId, subagentId } = claim
    const only = req.questions.length === 1 ? req.questions[0] : undefined
    return new Promise<AskUserQuestionAnswer>((resolve, reject) => {
      add(sessionId, {
        kind: 'question',
        source: req.agent!.session.id,
        questions: req.questions,
        detach: () => undefined,
        settle: resolve,
        reject,
        action: {
          type: 'approval',
          id: req.wait?.callId ?? `appr_${randomUUID().replaceAll('-', '')}`,
          kind: 'user_question',
          prompt: req.questions.map(item => item.question).join('\n'),
          options: only?.options?.map(option => option.label) ?? [],
          // A single question with a presentation intent (DSH's app approval) keeps its item so the client can draw it.
          ...(only === undefined || only.intent !== undefined ? { questions: req.questions } : {}),
          ...(subagentId === undefined ? {} : { subagent_id: subagentId }),
          can_remember: false,
        },
      }, req.signal)
    })
  }, { prepend: true }), 'agents-api: user-question answerer')

  ctx.effect(() => ctx.on('session/event', (session: Session, event: SessionEvent) => {
    if (event.type === 'approval/asked') {
      const data = event.data
      const queue = asked.get(session.id) ?? []
      queue.push({ id: data.id, toolName: data.toolName, callId: data.callId })
      asked.set(session.id, queue)
    } else if (event.type === 'approval/decided') {
      const queue = asked.get(session.id)
      const index = queue?.findIndex(row => row.id === event.data.id) ?? -1
      if (index !== -1) queue!.splice(index, 1)
    } else if (event.type === 'turn/end') {
      // Approvals are turn-enclosed: whatever this session asked belongs to a finished turn.
      // A subagent's requests shown on this session are its own turn's, so they stay.
      cancelSource(session.id)
    }
  }), 'agents-api: approval ids')

  ctx.effect(() => ctx.on('session/disposed', (session: Session) => {
    asked.delete(session.id)
    bridge.cancelAll(session.id)
    cancelSource(session.id)
  }), 'agents-api: approval cleanup')

  const bridge: ApprovalBridge = {
    pending: actionsOf,
    answer(sessionId, approvalId, decision, payload, options) {
      const entry = pending.get(sessionId)?.get(approvalId)
      if (entry === undefined) return 'not_found'
      const resolution = resolveEntry(entry, decision, payload)
      if (options?.remember === true && decision === 'approve' && entry.keys !== undefined) {
        void deps.remember?.(sessionId, entry.keys).catch((error: unknown) => {
          ctx.logger.warn(`agents-api: could not remember ${entry.keys!.join(', ')}: ${String(error)}`)
        })
      }
      remove(sessionId, approvalId)
      resolution()
      deps.onResolved?.(sessionId, approvalId, outcomeOf(entry, decision, payload))
      notify(sessionId)
      return 'resolved'
    },
    find(approvalId) {
      for (const [sessionId, entries] of pending) {
        const entry = entries.get(approvalId)
        if (entry !== undefined) return { sessionId, source: entry.source, action: entry.action }
      }
      return undefined
    },
    async ask(sessionId, request) {
      if (request.signal?.aborted === true) return 'cancelled'
      const id = `appr_${randomUUID().replaceAll('-', '')}`
      const info = describeRequest({ toolName: request.toolName, ...(request.inWorkspace === true ? { reason: `${ESCALATION_REASON_PREFIX}workspace-write` } : {}) }, { name: request.toolName, arguments: request.input ?? {} }, deps.composioPrefix ?? 'mcp__composio__')
      if (!info.alwaysAsk && deps.policy !== undefined) {
        const decidedBy = await deps.policy({ sessionId }, request.source).then(
          policy => policy === undefined ? undefined : decideRequest({ level: policy.level, alwaysAllow: policy.alwaysAllow, info }),
          () => undefined,
        )
        if ((request.signal as AbortSignal | undefined)?.aborted === true) return 'cancelled'
        if (decidedBy !== undefined) {
          deps.onAuto?.(sessionId, { approvalId: id, toolName: request.toolName, ...(request.callId === undefined ? {} : { callId: request.callId }), prompt: request.prompt, decidedBy })
          return 'allowed-once'
        }
      }
      if (request.unattended === true) return 'unavailable'
      const keys = info.alwaysAsk ? undefined : info.keys
      return new Promise<ApprovalOutcome>((resolve) => {
        add(sessionId, {
          kind: 'approval',
          source: request.source,
          detach: () => undefined,
          settle: resolve,
          ...(keys === undefined ? {} : { keys }),
          action: {
            type: 'approval',
            id,
            kind: 'tool_approval',
            prompt: request.prompt,
            options: ['approve', 'deny'],
            tool_name: request.toolName,
            ...(request.callId === undefined ? {} : { call_id: request.callId }),
            ...(request.runId === undefined ? {} : { run_id: request.runId }),
            can_remember: keys !== undefined,
            ...(keys === undefined ? {} : { remember_key: keys.join(', ') }),
          },
        }, request.signal)
      })
    },
    cancelAll(sessionId) {
      const entries = [...pending.get(sessionId)?.keys() ?? []]
      for (const id of entries) {
        const entry = remove(sessionId, id)
        if (entry !== undefined) drop(sessionId, entry)
      }
      if (entries.length > 0) notify(sessionId)
    },
  }
  return bridge
}

/** The outcome of an answer that {@link resolveEntry} already accepted. */
function outcomeOf(entry: Entry, decision: ApprovalDecision, payload: unknown): ActionOutcome {
  if (entry.kind === 'approval') {
    const approved = decision === 'approve'
    const words = entry.action.tool_name === undefined ? undefined : OUTCOME_WORDS[entry.action.tool_name]
    const noted = approved && (entry.action.tool_name === 'secret_request' || entry.action.tool_name === 'request_sign_in') ? takeSecretOutcome(entry.action.id) : undefined
    const answer = noted ?? (words === undefined ? undefined : approved ? words.approve : words.deny)
    return { status: approved ? 'approved' : 'denied', ...(answer === undefined ? {} : { answer }) }
  }
  if (decision === 'deny') return { status: 'skipped' }
  const answer = questionAnswer(entry.questions, payload).answers
    .map(row => [...row.selected, ...(row.custom === undefined ? [] : [row.custom])].join(', '))
    .join('; ')
  return { status: 'answered', answer }
}

/** Settle an entry as cancelled. */
function cancel(entry: Entry): void {
  if (entry.kind === 'approval') entry.settle('cancelled')
  else entry.reject(new Error('question cancelled'))
}

/**
 * Validate a decision against the request and return the settle action.
 * @throws AgentsApiRequestError 400 when the decision or payload does not fit the request.
 */
function resolveEntry(entry: Entry, decision: ApprovalDecision, payload: unknown): () => void {
  if (entry.kind === 'approval') {
    if (decision === 'answer') {
      throw new AgentsApiRequestError('"answer" applies to user questions; use "approve" or "deny"', 400, 'decision_not_applicable')
    }
    const outcome: ApprovalOutcome = decision === 'approve' ? 'allowed-once' : 'rejected'
    return () => { entry.settle(outcome) }
  }
  if (decision === 'approve') {
    throw new AgentsApiRequestError('"approve" applies to approvals; use "answer" or "deny" (skip) for a question', 400, 'decision_not_applicable')
  }
  const answer: AskUserQuestionAnswer = decision === 'deny'
    ? { answers: entry.questions.map(item => ({ id: item.id, selected: [] })) }
    : questionAnswer(entry.questions, payload)
  return () => { entry.settle(answer) }
}

/**
 * Build the answer batch from an `answer` payload.
 * @throws AgentsApiRequestError 400 `invalid_approval_response` unless the payload answers each question once.
 */
function questionAnswer(questions: readonly AskUserQuestionItem[], payload: unknown): AskUserQuestionAnswer {
  const invalid = (message: string): AgentsApiRequestError => new AgentsApiRequestError(message, 400, 'invalid_approval_response')
  if (payload === null || typeof payload !== 'object') throw invalid('"answer" needs a payload object')
  const body = payload as Record<string, unknown>
  const only = questions.length === 1 ? questions[0] : undefined
  const rows: unknown = Array.isArray(body['answers'])
    ? body['answers']
    : only !== undefined && Array.isArray(body['selected']) ? [{ id: only.id, ...body }] : undefined
  if (!Array.isArray(rows)) {
    throw invalid(only === undefined ? 'payload needs "answers" with one entry per question' : 'payload needs "selected" or "answers"')
  }
  const answers = rows.map((row: unknown) => {
    const item = row as Record<string, unknown> | null
    const selected = item?.['selected']
    const custom = item?.['custom']
    if (typeof item?.['id'] !== 'string' || !Array.isArray(selected) || selected.some(value => typeof value !== 'string')
      || (custom !== undefined && typeof custom !== 'string')) {
      throw invalid('each answer needs a string "id", a string array "selected", and an optional string "custom"')
    }
    return { id: item['id'], selected: selected as string[], ...(custom === undefined ? {} : { custom }) }
  })
  const expected = questions.map(item => item.id)
  const given = answers.map(item => item.id)
  if (given.length !== expected.length || expected.some(id => !given.includes(id)) || new Set(given).size !== given.length) {
    throw invalid(`answers must cover exactly the question ids: ${expected.join(', ')}`)
  }
  return { answers }
}
