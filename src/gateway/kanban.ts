/**
 * Kanban board routes (`/agents/kanban/...`), owner-scoped. Every change goes through `moveCard`
 * (`../kanban/machine.ts`); writes run one at a time per owner so a revision check and its write
 * cannot interleave (one API process, as DSH's Team).
 *
 * - `GET/POST /agents/kanban/cards`, `GET/POST/DELETE /agents/kanban/cards/{id}`
 * - `POST /agents/kanban/cards/{id}/move`, `POST /agents/kanban/cards/{id}/comments`, `POST /agents/kanban/cards/{id}/send-back`
 * - `POST /agents/kanban/dispatch`
 */
import { randomUUID } from 'node:crypto'
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { OwnerId } from '../auth/authenticator.ts'
import { AgentsApiRequestError } from '../errors.ts'
import { badRequest, json, notFound, readBody, routeParam, writeRequestError } from '../http.ts'
import { runToStop } from '../kanban/coding.ts'
import { cardWire, KANBAN_STATUSES, KanbanError, parseCardInput, type CardCoding, type KanbanCard, type KanbanStatus } from '../kanban/card.ts'
import { assertParents } from '../kanban/graph.ts'
import { kanbanLock } from '../kanban/lock.ts'
import { moveCard } from '../kanban/machine.ts'
import type { GatewayHost } from './host.ts'
import type { Route } from './types.ts'

const CREATE_STATUSES: readonly KanbanStatus[] = ['triage', 'todo', 'ready']

/** Runs the dispatcher once for an owner; set by the gateway when the dispatcher exists. */
export type DispatchOnce = (owner: OwnerId) => Promise<string[]>

/** What the routes need to accept a coding card. */
export interface CodingCards {
  /** The coding tools this deployment offers. */
  tools(): readonly string[]
  /** Stops a coding run the owner no longer wants; does not wait for it to close. */
  stop?(owner: OwnerId, sessionId: string, runId: string): Promise<void>
}

/** Kanban card routes. */
export class KanbanRoutes {
  constructor(
    private readonly host: Pick<GatewayHost, 'store' | 'outside'>,
    private readonly dispatch: DispatchOnce = () => Promise.resolve([]),
    private readonly coding: CodingCards = { tools: () => [] },
    /** Whether a chat is waiting for the owner (an approval or a question). */
    private readonly isWaiting: (sessionId: string) => boolean = () => false,
  ) {}

  private readonly wire = (card: KanbanCard) => cardWire(card, this.isWaiting)

  /** A card just made Ready starts now; the timer's pass is only the backstop. */
  private startReady(owner: OwnerId, changed: readonly { status: KanbanStatus }[]): void {
    if (changed.some(card => card.status === 'ready')) void this.dispatch(owner).catch(() => undefined)
  }

  /** @returns the routes, to be placed before `/agents/:agent_id`. */
  routes(): Route[] {
    return [
      { method: 'GET', pattern: '/agents/kanban/cards', handler: (_req, res, url, _params, p) => this.guard(res, () => this.list(res, url, p.owner)) },
      { method: 'POST', pattern: '/agents/kanban/cards', handler: (req, res, _url, _params, p) => this.guard(res, () => this.create(req, res, p.owner)) },
      { method: 'GET', pattern: '/agents/kanban/cards/:card_id', handler: (_req, res, _url, params, p) => this.guard(res, () => this.get(res, params, p.owner)) },
      { method: 'POST', pattern: '/agents/kanban/cards/:card_id', handler: (req, res, _url, params, p) => this.guard(res, () => this.update(req, res, params, p.owner)) },
      { method: 'DELETE', pattern: '/agents/kanban/cards/:card_id', handler: (_req, res, _url, params, p) => this.guard(res, () => this.remove(res, params, p.owner)) },
      { method: 'POST', pattern: '/agents/kanban/cards/:card_id/move', handler: (req, res, _url, params, p) => this.guard(res, () => this.move(req, res, params, p.owner)) },
      { method: 'POST', pattern: '/agents/kanban/cards/:card_id/comments', handler: (req, res, _url, params, p) => this.guard(res, () => this.comment(req, res, params, p.owner)) },
      { method: 'POST', pattern: '/agents/kanban/cards/:card_id/send-back', handler: (req, res, _url, params, p) => this.guard(res, () => this.sendBack(req, res, params, p.owner)) },
      { method: 'POST', pattern: '/agents/kanban/dispatch', handler: (_req, res, _url, _params, p) => this.guard(res, async () => { json(res, 200, { started: await this.dispatch(p.owner) }) }) },
    ]
  }

  /** Answers a `KanbanError` with its status and code; anything else is rethrown. */
  private async guard(res: ServerResponse, run: () => Promise<void>): Promise<void> {
    try {
      await run()
    } catch (error) {
      if (!(error instanceof KanbanError)) throw error
      writeRequestError(res, new AgentsApiRequestError(error.message, error.http, error.code))
    }
  }

  /** Stops the coding run of `before` when the owner's change (`after`, `undefined` for a deleted card) leaves nobody wanting it. */
  private async stopUnwanted(owner: OwnerId, before: KanbanCard, after: KanbanCard | undefined): Promise<void> {
    const run = runToStop(before, after)
    if (run !== undefined) await this.coding.stop?.(owner, run.sessionId, run.runId).catch(() => undefined)
  }

  /** Runs `work` after this owner's earlier writes. */
  private serial<T>(owner: OwnerId, work: () => Promise<T>): Promise<T> {
    return kanbanLock.run(owner, work)
  }

  private async all(owner: OwnerId): Promise<KanbanCard[]> {
    return (await this.host.store.kanbanCards.list(owner, { limit: 5000, order: 'asc' })).data
  }

  private async save(owner: OwnerId, cards: readonly KanbanCard[]): Promise<void> {
    for (const card of cards) await this.host.store.kanbanCards.update(owner, card.id, card)
  }

  private async cardFor(res: ServerResponse, owner: OwnerId, params: Record<string, string>): Promise<KanbanCard | undefined> {
    const id = routeParam(params, 'card_id')
    const card = await this.host.store.kanbanCards.get(owner, id)
    if (card === undefined) notFound(res, `Card "${id}" not found`)
    return card
  }

  /** `revision` of an edit or move body; a missing one is a 400, a stale one a 409. */
  private checkRevision(card: KanbanCard, raw: Record<string, unknown>): void {
    if (typeof raw.revision !== 'number') throw new KanbanError('revision_required', 'Field "revision" must be the card\'s current revision', 400)
    if (raw.revision !== card.revision) throw new KanbanError('stale_revision', `Card "${card.id}" changed (revision ${String(card.revision)}); reload it`)
  }

  private async assertAssignee(owner: OwnerId, assignee: string | null | undefined): Promise<void> {
    if (typeof assignee !== 'string') return
    const agent = await this.host.store.agents.get(owner, assignee)
    if (agent === undefined) throw new KanbanError('assignee_missing', `Agent "${assignee}" does not exist`, 400)
    const refusal = this.host.outside.refusal(agent, 'card')
    if (refusal !== undefined) throw new KanbanError('runs_on_unsupported', refusal.message, 400)
  }

  /**
   * A coding card needs a tool this server offers and one of the owner's sandboxes, and has no agent.
   * @throws KanbanError 400 `coding_and_assignee`, `coding_tool_unknown` or `sandbox_not_found`.
   */
  private async assertCoding(owner: OwnerId, coding: CardCoding | null, assignee: string | null): Promise<void> {
    if (coding === null) return
    if (assignee !== null) throw new KanbanError('coding_and_assignee', 'A card goes to an agent or to a coding tool, not both', 400)
    if (!this.coding.tools().includes(coding.tool)) throw new KanbanError('coding_tool_unknown', `"${coding.tool}" is not a coding tool this server offers`, 400)
    const environment = await this.host.store.environments.get(owner, coding.environment_id)
    if (environment === undefined || environment.provider !== 'sandbox') throw new KanbanError('sandbox_not_found', `"${coding.environment_id}" is not one of your sandboxes`, 400)
  }

  async list(res: ServerResponse, url: URL, owner: OwnerId): Promise<void> {
    const status = url.searchParams.get('status')
    const assignee = url.searchParams.get('assignee')
    const archived = url.searchParams.get('include_archived') === 'true'
    const label = url.searchParams.get('label')?.toLowerCase()
    const words = (url.searchParams.get('q') ?? '').toLowerCase().split(/\s+/u).filter(Boolean)
    const has = (c: KanbanCard) => {
      if (words.length === 0) return true
      const text = [c.title, c.body, ...(c.labels ?? []), ...c.comments.map(one => one.text), ...c.runs.map(run => run.summary ?? '')].join('\n').toLowerCase()
      return words.every(word => text.includes(word))
    }
    const data = (await this.all(owner)).filter(c => (status ? c.status === status : archived || c.status !== 'archived') && (!assignee || c.assignee === assignee) && (!label || (c.labels ?? []).some(one => one.toLowerCase() === label)) && has(c))
    json(res, 200, { object: 'list', data: data.map(this.wire) })
  }

  async get(res: ServerResponse, params: Record<string, string>, owner: OwnerId): Promise<void> {
    const card = await this.cardFor(res, owner, params)
    if (card !== undefined) json(res, 200, this.wire(card))
  }

  async create(req: IncomingMessage, res: ServerResponse, owner: OwnerId): Promise<void> {
    const raw = await readBody(req)
    const parsed = parseCardInput(raw, false)
    if ('error' in parsed) {
      badRequest(res, parsed.error)
      return
    }
    const status = (raw.status ?? 'todo') as KanbanStatus
    if (!CREATE_STATUSES.includes(status)) {
      badRequest(res, 'Field "status" must be triage, todo or ready')
      return
    }
    const card = await this.serial(owner, async () => {
      await this.assertAssignee(owner, parsed.value.assignee)
      await this.assertCoding(owner, parsed.value.coding ?? null, parsed.value.assignee ?? null)
      const cards = await this.all(owner)
      const now = Math.floor(Date.now() / 1000)
      const made: KanbanCard = {
        id: `kb_${randomUUID().replaceAll('-', '')}`,
        title: parsed.value.title!,
        body: parsed.value.body ?? '',
        priority: parsed.value.priority ?? 0,
        labels: parsed.value.labels ?? [],
        due_on: parsed.value.due_on ?? null,
        status: 'todo',
        assignee: parsed.value.assignee ?? null,
        coding: parsed.value.coding ?? null,
        waiting_for: null,
        parents: parsed.value.parents ?? [],
        comments: [],
        runs: [],
        blocked_reason: null,
        scheduled_at: null,
        failures: 0,
        revision: 1,
        created_at: now,
        updated_at: now,
      }
      assertParents(cards, made.id, made.parents)
      if (status !== 'todo') moveCard([...cards, made], made, status, { now })
      return this.host.store.kanbanCards.create(owner, status === 'todo' ? made : { ...moveCard([...cards, made], made, status, { now })[0]!, revision: 1 })
    })
    json(res, 201, this.wire(card))
    this.startReady(owner, [card])
  }

  async update(req: IncomingMessage, res: ServerResponse, params: Record<string, string>, owner: OwnerId): Promise<void> {
    const raw = await readBody(req)
    const parsed = parseCardInput(raw, true)
    if ('error' in parsed) {
      badRequest(res, parsed.error)
      return
    }
    const updated = await this.serial(owner, async () => {
      const card = await this.cardFor(res, owner, params)
      if (card === undefined) return undefined
      this.checkRevision(card, raw)
      await this.assertAssignee(owner, parsed.value.assignee)
      const assignee = parsed.value.assignee !== undefined ? parsed.value.assignee : card.assignee
      const coding = parsed.value.coding !== undefined ? parsed.value.coding : (card.coding ?? null)
      await this.assertCoding(owner, coding, assignee)
      if (parsed.value.parents !== undefined) assertParents(await this.all(owner), card.id, parsed.value.parents)
      const now = Math.floor(Date.now() / 1000)
      let next: KanbanCard = { ...card, ...parsed.value, coding, waiting_for: parsed.value.coding !== undefined ? null : (card.waiting_for ?? null), revision: card.revision + 1, updated_at: now }
      // A ready card given a parent that is not finished waits for it (the move rule, applied to the edit).
      if (parsed.value.parents !== undefined && (card.status === 'ready' || card.status === 'scheduled')) {
        const all = await this.all(owner)
        const open = next.parents.some(id => { const s = all.find(c => c.id === id)?.status; return s !== undefined && s !== 'done' && s !== 'archived' })
        if (open) next = { ...next, status: 'todo', scheduled_at: null }
      }
      await this.save(owner, [next])
      return { next, card }
    })
    if (updated !== undefined) {
      await this.stopUnwanted(owner, updated.card, updated.next)
      json(res, 200, this.wire(updated.next))
      this.startReady(owner, [updated.next])
    }
  }

  async move(req: IncomingMessage, res: ServerResponse, params: Record<string, string>, owner: OwnerId): Promise<void> {
    const raw = await readBody(req)
    if (typeof raw.status !== 'string' || !KANBAN_STATUSES.includes(raw.status as KanbanStatus)) {
      badRequest(res, 'Field "status" must be a kanban status')
      return
    }
    const to = raw.status as KanbanStatus
    const result = await this.serial(owner, async () => {
      const card = await this.cardFor(res, owner, params)
      if (card === undefined) return undefined
      this.checkRevision(card, raw)
      const changed = moveCard(await this.all(owner), card, to, {
        ...(typeof raw.summary === 'string' ? { summary: raw.summary } : {}),
        ...(typeof raw.reason === 'string' ? { reason: raw.reason } : {}),
        ...(typeof raw.at === 'number' ? { at: raw.at } : {}),
      })
      await this.save(owner, changed)
      return { card: this.wire(changed[0]!), changed: changed.map(this.wire), before: card, after: changed[0]! }
    })
    if (result !== undefined) {
      await this.stopUnwanted(owner, result.before, result.after)
      json(res, 200, { card: result.card, changed: result.changed })
      this.startReady(owner, result.changed)
    }
  }

  /** Review or Blocked: the owner's words are saved as a comment and the card goes to Ready, in one step. */
  async sendBack(req: IncomingMessage, res: ServerResponse, params: Record<string, string>, owner: OwnerId): Promise<void> {
    const raw = await readBody(req)
    if (typeof raw.text !== 'string' || raw.text.trim() === '') {
      badRequest(res, 'Field "text" must be a non-empty string')
      return
    }
    const text = raw.text.trim()
    const result = await this.serial(owner, async () => {
      const card = await this.cardFor(res, owner, params)
      if (card === undefined) return undefined
      this.checkRevision(card, raw)
      if (card.status !== 'review' && card.status !== 'blocked') throw new KanbanError('not_waiting', `Card "${card.id}" is ${card.status}; only a card in review or blocked can be sent back`)
      const now = Math.floor(Date.now() / 1000)
      const commented: KanbanCard = {
        ...card,
        comments: [...card.comments, { id: `kc_${randomUUID().replaceAll('-', '')}`, author: 'user', text, created_at: now }],
        runs: card.runs.map((run, index) => (index === card.runs.length - 1 ? { ...run, sent_back: true } : run)),
      }
      const changed = moveCard(await this.all(owner), commented, 'ready', { now })
      await this.save(owner, changed)
      return { card: this.wire(changed[0]!), changed: changed.map(this.wire) }
    })
    if (result !== undefined) {
      json(res, 200, result)
      this.startReady(owner, result.changed)
    }
  }

  async comment(req: IncomingMessage, res: ServerResponse, params: Record<string, string>, owner: OwnerId): Promise<void> {
    const raw = await readBody(req)
    if (typeof raw.text !== 'string' || raw.text.trim() === '') {
      badRequest(res, 'Field "text" must be a non-empty string')
      return
    }
    const text = raw.text.trim()
    const updated = await this.serial(owner, async () => {
      const card = await this.cardFor(res, owner, params)
      if (card === undefined) return undefined
      const now = Math.floor(Date.now() / 1000)
      const next: KanbanCard = {
        ...card,
        comments: [...card.comments, { id: `kc_${randomUUID().replaceAll('-', '')}`, author: 'user', text, created_at: now }],
        revision: card.revision + 1,
        updated_at: now,
      }
      await this.save(owner, [next])
      return next
    })
    if (updated !== undefined) json(res, 200, this.wire(updated))
  }

  async remove(res: ServerResponse, params: Record<string, string>, owner: OwnerId): Promise<void> {
    const removed = await this.serial(owner, async () => {
      const card = await this.cardFor(res, owner, params)
      if (card === undefined) return false as const
      if (card.status !== 'triage' && card.status !== 'archived') throw new KanbanError('card_active', `Card "${card.id}" is ${card.status}; archive it first`)
      const now = Math.floor(Date.now() / 1000)
      const children = (await this.all(owner)).filter(c => c.parents.includes(card.id))
      await this.save(owner, children.map(c => ({ ...c, parents: c.parents.filter(p => p !== card.id), revision: c.revision + 1, updated_at: now })))
      await this.host.store.kanbanCards.delete(owner, card.id)
      return card
    })
    if (removed !== false) {
      await this.stopUnwanted(owner, removed, undefined)
      json(res, 200, { id: params.card_id, deleted: true })
    }
  }
}
