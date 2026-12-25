/**
 * The kanban dispatcher: claims ready, assigned cards and starts a chat for the card's agent, one card
 * per agent at a time. A chat that ends without the agent reporting sends the card to review; a failed
 * start or chat counts against the card, and three block it.
 */
import type { OwnerId } from '../auth/authenticator.ts'
import { pausedBotName } from '../bot-records.ts'
import type { Store } from '../store/store.ts'
import { FAILURE_LIMIT, KanbanError, type KanbanCard } from './card.ts'
import { codingTask, continuedRun, keepsRun, readyOrWait, settleCoding, type CodingCardDeps, type CodingCardResult } from './coding.ts'
import type { OwnerLock } from './lock.ts'
import { moveCard } from './machine.ts'

/** A started card chat: its id, and how it ended. */
export interface CardSession {
  sessionId: string
  settled: Promise<'idle' | 'failed'>
  /** Sends the prompt. Called after the chat id is on the card's run, so the card tools recognise the chat. */
  begin: () => Promise<void>
}

export interface DispatcherDeps {
  store: Store
  /** Creates the agent's chat for the card and sends the prompt; resolves once it is running. */
  startCardSession: (owner: OwnerId, card: KanbanCard, prompt: string) => Promise<CardSession>
  /** Whether a chat is running in this process (used to reclaim cards after a restart). */
  isLive: (sessionId: string) => boolean
  /** Whether a live chat has nothing going on: no turn, no question, no handed-over work. Its card's run is over. */
  isQuiet?: (sessionId: string) => boolean
  /** How a chat that is already running ends (a chat resumed after a restart has no watcher until this attaches one). */
  watchSession?: (sessionId: string) => Promise<'idle' | 'failed'>
  /** Removes a chat that never got its prompt, so a failed start leaves no empty chat behind. */
  discardCardSession?: (owner: OwnerId, sessionId: string) => Promise<void>
  /** Runs cards given to a coding tool; without it such cards stay where they are. */
  coding?: CodingCardDeps | undefined
  lock?: OwnerLock
  now?: () => number
  logger?: { warn: (message: string) => void }
}

export { FAILURE_LIMIT }

/** The first message of a card's chat: the task, what the parents delivered, the comments, and how to report. */
export function buildCardPrompt(card: KanbanCard, parents: readonly KanbanCard[]): string {
  const lines = [`Kanban card: ${card.title}`, '', card.body.trim() === '' ? '(no details)' : card.body.trim()]
  const delivered = parents.filter(p => p.runs.at(-1)?.summary)
  if (delivered.length > 0) {
    lines.push('', 'Finished parent cards:')
    for (const p of delivered) lines.push(`- ${p.title}: ${p.runs.at(-1)!.summary}`)
  }
  const said = card.comments.filter(c => c.author === 'user')
  if (said.length > 0) {
    lines.push('', 'Comments from the owner:')
    for (const c of said) lines.push(`- ${c.text}`)
  }
  lines.push('', 'When the work is done call kanban_complete with a short summary of what you delivered. If you need the owner, call kanban_block with the reason. Use kanban_comment for notes.')
  return lines.join('\n')
}

export class KanbanDispatcher {
  readonly #deps: DispatcherDeps
  readonly #inflight = new Set<Promise<void>>()
  /** Coding runs this process is waiting on, by kanban run id, so a reclaim leaves them alone. */
  readonly #watching = new Set<string>()
  readonly #lockless = { run: <T>(_owner: string, work: () => Promise<T>): Promise<T> => work() }

  constructor(deps: DispatcherDeps) {
    this.#deps = deps
  }

  get #lock(): Pick<OwnerLock, 'run'> { return this.#deps.lock ?? this.#lockless }
  #now(): number { return this.#deps.now?.() ?? Math.floor(Date.now() / 1000) }
  async #all(owner: OwnerId): Promise<KanbanCard[]> { return (await this.#deps.store.kanbanCards.list(owner, { limit: 5000, order: 'asc' })).data }
  async #save(owner: OwnerId, cards: readonly KanbanCard[]): Promise<void> {
    for (const card of cards) await this.#deps.store.kanbanCards.update(owner, card.id, card)
  }

  /** Resolves when every chat started by this dispatcher has been settled. */
  async whenIdle(): Promise<void> {
    while (this.#inflight.size > 0) await Promise.all([...this.#inflight])
  }

  /** One pass for every owner with scheduled, ready or running cards. */
  async tickAll(): Promise<void> {
    for (const owner of await this.#deps.store.kanbanOwners()) {
      try {
        await this.tick(owner)
      } catch (error: unknown) {
        this.#deps.logger?.warn(`kanban tick for ${owner} failed: ${String(error)}`)
      }
    }
  }

  /**
   * @param skip - cards not to start in this pass (the one whose run just ended: it waits for the next minute).
   * @returns the ids of the cards started.
   */
  async tick(owner: OwnerId, skip: ReadonlySet<string> = new Set()): Promise<string[]> {
    const claimed = await this.#lock.run(owner, () => this.#claim(owner, skip))
    const started: string[] = []
    for (const { card, parents, runId } of claimed) {
      if ((card.coding ?? null) !== null) {
        if (await this.#startCoding(owner, card, parents, runId)) started.push(card.id)
        continue
      }
      let session: CardSession | undefined
      try {
        session = await this.#deps.startCardSession(owner, card, buildCardPrompt(card, parents))
        const { sessionId } = session
        await this.#lock.run(owner, () => this.#attach(owner, card.id, runId, sessionId))
        this.#watch(owner, card.id, runId, session.settled)
        await session.begin()
        started.push(card.id)
      } catch (error: unknown) {
        await this.#lock.run(owner, () => this.#fail(owner, card.id, runId, error instanceof Error ? error.message : String(error)))
        if (session !== undefined) await this.#discard(owner, card.id, runId, session.sessionId)
      }
    }
    return started
  }

  /** `card` moved to ready, or to todo when a parent is open again (it then waits for the parent). */
  #readyOrWait(cards: readonly KanbanCard[], card: KanbanCard): KanbanCard {
    const arg = { now: this.#now() }
    try {
      return moveCard(cards, card, 'ready', arg)[0]!
    } catch (error: unknown) {
      if (!(error instanceof KanbanError) || error.code !== 'parent_not_done') throw error
      return moveCard(cards, card, 'todo', arg)[0]!
    }
  }

  async #discard(owner: OwnerId, cardId: string, runId: string, sessionId: string): Promise<void> {
    try {
      await this.#deps.discardCardSession?.(owner, sessionId)
    } catch (error: unknown) {
      this.#deps.logger?.warn(`kanban discard of ${sessionId} failed: ${String(error)}`)
      return
    }
    await this.#lock.run(owner, async () => {
      const card = await this.#deps.store.kanbanCards.get(owner, cardId)
      if (card === undefined) return
      await this.#save(owner, [{ ...card, runs: card.runs.map(r => (r.id === runId ? { ...r, session_id: '' } : r)), revision: card.revision + 1, updated_at: this.#now() }])
    })
  }

  /** Marks the next card of each idle agent running (a run with no chat yet). */
  async #claim(owner: OwnerId, skip: ReadonlySet<string>): Promise<{ card: KanbanCard; parents: KanbanCard[]; runId: string }[]> {
    let cards = await this.#all(owner)
    for (const due of cards.filter(c => c.status === 'scheduled' && c.scheduled_at !== null && c.scheduled_at <= this.#now())) {
      const next = this.#readyOrWait(cards, due)
      await this.#save(owner, [next])
      cards = cards.map(c => (c.id === next.id ? next : c))
    }
    const busy = new Set(cards.filter(c => c.status === 'running' && c.assignee !== null).map(c => c.assignee!))
    // A sandbox runs one coding run: the ones running now, and the ones claimed in this pass.
    const sandboxes = new Set(cards.filter(c => c.status === 'running' && (c.coding ?? null) !== null).map(c => c.coding!.environment_id))
    const ready = cards
      .filter(c => c.status === 'ready' && !skip.has(c.id) && (c.assignee !== null || (c.coding ?? null) !== null))
      .sort((a, b) => b.priority - a.priority || a.created_at - b.created_at)
    const claimed: { card: KanbanCard; parents: KanbanCard[]; runId: string }[] = []
    for (let card of ready) {
      const coding = card.coding ?? null
      if (coding !== null) {
        const waitingFor = await this.#sandboxWait(owner, card, coding.environment_id, sandboxes)
        if (waitingFor === 'skip') continue
        if (waitingFor !== null) {
          if (card.waiting_for !== waitingFor.name) await this.#save(owner, [{ ...card, waiting_for: waitingFor.name, revision: card.revision + 1, updated_at: this.#now() }])
          continue
        }
        sandboxes.add(coding.environment_id)
      } else {
        const agent = card.assignee!
        // A paused bot's card stays Ready, saying why, and starts by itself once the bot is resumed.
        const paused = await pausedBotName(this.#deps.store, owner, agent)
        const waitingFor = paused === undefined ? null : `${paused} (paused)`
        if ((card.waiting_for ?? null) !== waitingFor) {
          card = { ...card, waiting_for: waitingFor, revision: card.revision + 1, updated_at: this.#now() }
          await this.#save(owner, [card])
        }
        if (paused !== undefined || busy.has(agent)) continue
        if (await this.#deps.store.agents.get(owner, agent) === undefined) {
          await this.#save(owner, moveCard(cards, card, 'blocked', { reason: 'agent_missing', now: this.#now() }))
          continue
        }
        busy.add(agent)
      }
      const now = this.#now()
      const runId = `kr_${String(now)}_${String(card.runs.length + 1)}`
      const running: KanbanCard = {
        ...card,
        status: 'running',
        runs: [...card.runs, { id: runId, session_id: '', started_at: now, ended_at: null, outcome: 'running', summary: null }],
        blocked_reason: null,
        waiting_for: null,
        revision: card.revision + 1,
        updated_at: now,
      }
      await this.#save(owner, [running])
      claimed.push({ card: running, parents: cards.filter(c => card.parents.includes(c.id)), runId })
    }
    return claimed
  }

  /**
   * Whether a Ready coding card must wait: `null` when its sandbox is free, the busy sandbox's name when it is not,
   * `'skip'` when it cannot run at all (no coding tools here, or its sandbox is gone, which blocks the card).
   */
  async #sandboxWait(owner: OwnerId, card: KanbanCard, environmentId: string, taken: ReadonlySet<string>): Promise<{ name: string } | 'skip' | null> {
    const deps = this.#deps.coding
    if (deps === undefined) return 'skip'
    const state = await deps.busy(owner, environmentId)
    if (state === undefined) {
      const cards = await this.#all(owner)
      await this.#save(owner, moveCard(cards, card, 'blocked', { reason: 'The sandbox of this card was deleted. Pick another sandbox and press Ready.', now: this.#now() }))
      return 'skip'
    }
    return state.busy || taken.has(environmentId) ? { name: state.name } : null
  }

  /** A coding card: the tool starts in the card's chat; the card settles when the run ends. */
  async #startCoding(owner: OwnerId, card: KanbanCard, parents: readonly KanbanCard[], runId: string): Promise<boolean> {
    const deps = this.#deps.coding!
    const earlier = continuedRun(card)
    try {
      let started
      try {
        started = await deps.start(owner, card, codingTask(card, parents, earlier !== undefined), earlier?.external_run_id, earlier === undefined ? undefined : codingTask(card, parents, false))
      } catch (error: unknown) {
        // The chat of the earlier run is gone (a sandbox reset, a deleted chat): start over with the whole card.
        if ((error as { code?: unknown } | undefined)?.code !== 'continue_lost' || earlier === undefined) throw error
        started = await deps.start(owner, card, codingTask(card, parents, false), undefined)
      }
      await this.#lock.run(owner, async () => {
        const current = await this.#deps.store.kanbanCards.get(owner, card.id)
        if (!this.#open(current, runId) || !keepsRun(card, current)) {
          // The owner moved, deleted or changed the card while the run was starting: nobody wants this run.
          await deps.stop(owner, started.sessionId, started.runId).catch((error: unknown) => { this.#deps.logger?.warn(`kanban could not stop the run of ${card.id}: ${String(error)}`) })
          if (!this.#open(current, runId)) return
        }
        await this.#save(owner, [{
          ...current,
          runs: current.runs.map(r => (r.id === runId ? { ...r, session_id: started.sessionId, external_run_id: started.runId, coding: card.coding! } : r)),
          revision: current.revision + 1,
          updated_at: this.#now(),
        }])
      })
      this.#watchCoding(owner, card.id, runId, started.result)
      return true
    } catch (error: unknown) {
      const code = (error as { code?: unknown } | undefined)?.code
      const name = (error as { name?: unknown } | undefined)?.name
      if (code === 'sandbox_busy' || name === 'SandboxBusyError') {
        // Another run took the sandbox first: wait for it, as a busy sandbox does, and count nothing.
        const state = await deps.busy(owner, card.coding!.environment_id).catch(() => undefined)
        await this.#lock.run(owner, () => this.#requeue(owner, card.id, runId, state?.name ?? 'the sandbox'))
        return false
      }
      const message = error instanceof Error ? error.message : String(error)
      // A tool the owner has not signed in to, or that is gone, will not work on the next try either.
      // The same goes for any refusal of the request itself (a 4xx): a configuration error is the same on every attempt.
      const status = (error as { status?: unknown } | undefined)?.status
      if (code === 'not_signed_in' || code === 'coding_tool_unavailable' || code === 'needs_sandbox' || (typeof status === 'number' && status >= 400 && status < 500)) {
        await this.#lock.run(owner, () => this.#block(owner, card.id, runId, message))
        return false
      }
      await this.#lock.run(owner, () => this.#fail(owner, card.id, runId, message))
      return false
    }
  }

  /** The claimed card goes back to Ready, waiting for a sandbox; no failure is counted. */
  async #requeue(owner: OwnerId, cardId: string, runId: string, waitingFor: string): Promise<void> {
    const card = await this.#deps.store.kanbanCards.get(owner, cardId)
    if (!this.#open(card, runId)) return
    const moved = readyOrWait(await this.#all(owner), card, this.#now())
    await this.#save(owner, moved.map((c, index) => (index === 0 && c.status === 'ready' ? { ...c, waiting_for: waitingFor } : c)))
  }

  /** The claimed card is blocked with a reason the owner can act on. */
  async #block(owner: OwnerId, cardId: string, runId: string, reason: string): Promise<void> {
    const card = await this.#deps.store.kanbanCards.get(owner, cardId)
    if (!this.#open(card, runId)) return
    await this.#save(owner, moveCard(await this.#all(owner), card, 'blocked', { reason, now: this.#now() }))
  }

  /** Settles the card when its coding run ends, then lets the next card for that owner start at once. */
  #watchCoding(owner: OwnerId, cardId: string, runId: string, result: Promise<CodingCardResult>): void {
    this.#watching.add(runId)
    const watch = result.then(
      outcome => this.#settleCoding(owner, cardId, runId, outcome),
      (error: unknown) => this.#settleCoding(owner, cardId, runId, { status: 'failed', answer: '', reason: error instanceof Error ? error.message : String(error), changes: [] }),
    ).catch((error: unknown) => { this.#deps.logger?.warn(`kanban settle for ${cardId} failed: ${String(error)}`) })
      .then(async () => {
        this.#watching.delete(runId)
        // The sandbox is free again: do not make the next card wait for the minute.
        await this.tick(owner, new Set([cardId])).catch((error: unknown) => { this.#deps.logger?.warn(`kanban dispatch for ${owner} failed: ${String(error)}`) })
      })
    this.#inflight.add(watch)
    void watch.finally(() => { this.#inflight.delete(watch) })
  }

  async #settleCoding(owner: OwnerId, cardId: string, runId: string, result: CodingCardResult): Promise<void> {
    await this.#lock.run(owner, async () => {
      const card = await this.#deps.store.kanbanCards.get(owner, cardId)
      if (card === undefined) return
      await this.#save(owner, settleCoding(await this.#all(owner), card, runId, result, this.#now()))
    })
  }

  /** Settles the card when the chat ends. */
  #watch(owner: OwnerId, cardId: string, runId: string, settled: Promise<'idle' | 'failed'>): void {
    const watch = settled.then(
      outcome => this.#settle(owner, cardId, runId, outcome),
      () => this.#settle(owner, cardId, runId, 'failed'),
    ).catch((error: unknown) => { this.#deps.logger?.warn(`kanban settle for ${cardId} failed: ${String(error)}`) })
    this.#inflight.add(watch)
    void watch.finally(() => { this.#inflight.delete(watch) })
  }

  async #attach(owner: OwnerId, cardId: string, runId: string, sessionId: string): Promise<void> {
    const card = await this.#deps.store.kanbanCards.get(owner, cardId)
    if (card === undefined) return
    await this.#save(owner, [{ ...card, runs: card.runs.map(r => (r.id === runId ? { ...r, session_id: sessionId } : r)), revision: card.revision + 1, updated_at: this.#now() }])
  }

  /** The card still waits on this run (the agent has not finished, blocked or moved it). */
  #open(card: KanbanCard | undefined, runId: string): card is KanbanCard {
    return card !== undefined && card.status === 'running' && card.runs.find(r => r.id === runId)?.outcome === 'running'
  }

  async #settle(owner: OwnerId, cardId: string, runId: string, outcome: 'idle' | 'failed'): Promise<void> {
    await this.#lock.run(owner, async () => {
      const card = await this.#deps.store.kanbanCards.get(owner, cardId)
      if (!this.#open(card, runId)) return
      if (outcome === 'failed') await this.#fail(owner, cardId, runId, 'the chat failed')
      else await this.#save(owner, moveCard(await this.#all(owner), card, 'review', { now: this.#now() }))
    })
  }

  /** A failed start or chat: back to ready, or blocked once the limit is reached. */
  async #fail(owner: OwnerId, cardId: string, runId: string, reason: string): Promise<void> {
    const card = await this.#deps.store.kanbanCards.get(owner, cardId)
    if (!this.#open(card, runId)) return
    const now = this.#now()
    const failures = card.failures + 1
    const blocked = failures >= FAILURE_LIMIT
    // A parent reopened while the chat ran: the card waits for it instead of starting again.
    const waits = (await this.#all(owner)).some(p => card.parents.includes(p.id) && p.status !== 'done' && p.status !== 'archived')
    await this.#save(owner, [{
      ...card,
      status: blocked ? 'blocked' : waits ? 'todo' : 'ready',
      failures,
      blocked_reason: blocked ? `failed ${String(failures)} times: ${reason}` : null,
      runs: card.runs.map(r => (r.id === runId ? { ...r, outcome: 'failed' as const, ended_at: now, summary: reason } : r)),
      revision: card.revision + 1,
      updated_at: now,
    }])
  }

  /** A running coding card after a restart: a run that finished is settled, one that did not goes back to Ready. */
  async #reclaimCoding(owner: OwnerId, cards: readonly KanbanCard[], card: KanbanCard, runId: string, sessionId: string, externalRunId: string | undefined): Promise<void> {
    if (this.#watching.has(runId)) return
    const found = this.#deps.coding === undefined || sessionId === '' || externalRunId === undefined ? undefined : await this.#deps.coding.resultOf(owner, sessionId, externalRunId)
    // A run the store still shows as running has no process behind it any more.
    const result: CodingCardResult = found ?? { status: 'interrupted', answer: '', changes: [] }
    await this.#save(owner, settleCoding(cards, card, runId, result, this.#now()))
  }

  /** After a restart: running cards whose chat is not running here go back to ready (no failure counted). */
  async reclaim(): Promise<void> {
    for (const owner of await this.#deps.store.kanbanOwners()) {
      await this.#lock.run(owner, async () => {
        const cards = await this.#all(owner)
        for (const card of cards) {
          if (card.status !== 'running') continue
          const run = card.runs.at(-1)
          const sessionId = run?.session_id ?? ''
          if ((card.coding ?? null) !== null) {
            if (run !== undefined) await this.#reclaimCoding(owner, cards, card, run.id, sessionId, run.external_run_id)
            continue
          }
          // A chat that came back from a restart with its turn lost never ends, so its card starts over.
          if (sessionId !== '' && this.#deps.isLive(sessionId) && this.#deps.isQuiet?.(sessionId) !== true) {
            // A chat resumed after a restart has no watcher: attach one so the card still settles.
            if (run !== undefined && this.#deps.watchSession !== undefined) this.#watch(owner, card.id, run.id, this.#deps.watchSession(sessionId))
            continue
          }
          await this.#save(owner, [this.#readyOrWait(cards, card)])
        }
      })
    }
  }
}
