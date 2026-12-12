/**
 * The kanban dispatcher: claims ready, assigned cards and starts a chat for the card's agent, one card
 * per agent at a time. A chat that ends without the agent reporting sends the card to review; a failed
 * start or chat counts against the card, and three block it.
 */
import type { OwnerId } from '../auth/authenticator.ts'
import type { Store } from '../store/store.ts'
import { KanbanError, type KanbanCard } from './card.ts'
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
  /** How a chat that is already running ends (a chat resumed after a restart has no watcher until this attaches one). */
  watchSession?: (sessionId: string) => Promise<'idle' | 'failed'>
  /** Removes a chat that never got its prompt, so a failed start leaves no empty chat behind. */
  discardCardSession?: (owner: OwnerId, sessionId: string) => Promise<void>
  lock?: OwnerLock
  now?: () => number
  logger?: { warn: (message: string) => void }
}

/** Failed starts or chats before a card is blocked. */
export const FAILURE_LIMIT = 3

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

  /** @returns the ids of the cards started. */
  async tick(owner: OwnerId): Promise<string[]> {
    const claimed = await this.#lock.run(owner, () => this.#claim(owner))
    const started: string[] = []
    for (const { card, parents, runId } of claimed) {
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
  async #claim(owner: OwnerId): Promise<{ card: KanbanCard; parents: KanbanCard[]; runId: string }[]> {
    let cards = await this.#all(owner)
    for (const due of cards.filter(c => c.status === 'scheduled' && c.scheduled_at !== null && c.scheduled_at <= this.#now())) {
      const next = this.#readyOrWait(cards, due)
      await this.#save(owner, [next])
      cards = cards.map(c => (c.id === next.id ? next : c))
    }
    const busy = new Set(cards.filter(c => c.status === 'running' && c.assignee !== null).map(c => c.assignee!))
    const ready = cards
      .filter(c => c.status === 'ready' && c.assignee !== null)
      .sort((a, b) => b.priority - a.priority || a.created_at - b.created_at)
    const claimed: { card: KanbanCard; parents: KanbanCard[]; runId: string }[] = []
    for (const card of ready) {
      const agent = card.assignee!
      if (busy.has(agent)) continue
      if (await this.#deps.store.agents.get(owner, agent) === undefined) {
        await this.#save(owner, moveCard(cards, card, 'blocked', { reason: 'agent_missing', now: this.#now() }))
        continue
      }
      busy.add(agent)
      const now = this.#now()
      const runId = `kr_${String(now)}_${String(card.runs.length + 1)}`
      const running: KanbanCard = {
        ...card,
        status: 'running',
        runs: [...card.runs, { id: runId, session_id: '', started_at: now, ended_at: null, outcome: 'running', summary: null }],
        blocked_reason: null,
        revision: card.revision + 1,
        updated_at: now,
      }
      await this.#save(owner, [running])
      claimed.push({ card: running, parents: cards.filter(c => card.parents.includes(c.id)), runId })
    }
    return claimed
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

  /** After a restart: running cards whose chat is not running here go back to ready (no failure counted). */
  async reclaim(): Promise<void> {
    for (const owner of await this.#deps.store.kanbanOwners()) {
      await this.#lock.run(owner, async () => {
        const cards = await this.#all(owner)
        for (const card of cards) {
          if (card.status !== 'running') continue
          const run = card.runs.at(-1)
          const sessionId = run?.session_id ?? ''
          if (sessionId !== '' && this.#deps.isLive(sessionId)) {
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
