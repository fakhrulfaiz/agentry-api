/**
 * Kanban board routes (`/agents/kanban/...`), owner-scoped. Every change goes through `moveCard`
 * (`../kanban/machine.ts`); writes run one at a time per owner so a revision check and its write
 * cannot interleave (one API process, as DSH's Team).
 *
 * - `GET/POST /agents/kanban/cards`, `GET/POST/DELETE /agents/kanban/cards/{id}`
 * - `POST /agents/kanban/cards/{id}/move`, `POST /agents/kanban/cards/{id}/comments`
 * - `POST /agents/kanban/dispatch`
 */
import { randomUUID } from 'node:crypto'
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { OwnerId } from '../auth/authenticator.ts'
import { AgentsApiRequestError } from '../errors.ts'
import { badRequest, json, notFound, readBody, routeParam, writeRequestError } from '../http.ts'
import { KANBAN_STATUSES, KanbanError, parseCardInput, type KanbanCard, type KanbanStatus } from '../kanban/card.ts'
import { assertParents } from '../kanban/graph.ts'
import { kanbanLock } from '../kanban/lock.ts'
import { moveCard } from '../kanban/machine.ts'
import type { GatewayHost } from './host.ts'
import type { Route } from './types.ts'

const CREATE_STATUSES: readonly KanbanStatus[] = ['triage', 'todo', 'ready']

/** Runs the dispatcher once for an owner; set by the gateway when the dispatcher exists. */
export type DispatchOnce = (owner: OwnerId) => Promise<string[]>

/** Kanban card routes. */
export class KanbanRoutes {
  constructor(
    private readonly host: Pick<GatewayHost, 'store'>,
    private readonly dispatch: DispatchOnce = () => Promise.resolve([]),
  ) {}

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
    if (typeof assignee === 'string' && await this.host.store.agents.get(owner, assignee) === undefined) {
      throw new KanbanError('assignee_missing', `Agent "${assignee}" does not exist`, 400)
    }
  }

  async list(res: ServerResponse, url: URL, owner: OwnerId): Promise<void> {
    const status = url.searchParams.get('status')
    const assignee = url.searchParams.get('assignee')
    const archived = url.searchParams.get('include_archived') === 'true'
    const data = (await this.all(owner)).filter(c => (status ? c.status === status : archived || c.status !== 'archived') && (!assignee || c.assignee === assignee))
    json(res, 200, { object: 'list', data })
  }

  async get(res: ServerResponse, params: Record<string, string>, owner: OwnerId): Promise<void> {
    const card = await this.cardFor(res, owner, params)
    if (card !== undefined) json(res, 200, card)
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
      const cards = await this.all(owner)
      const now = Math.floor(Date.now() / 1000)
      const made: KanbanCard = {
        id: `kb_${randomUUID().replaceAll('-', '')}`,
        title: parsed.value.title!,
        body: parsed.value.body ?? '',
        priority: parsed.value.priority ?? 0,
        status: 'todo',
        assignee: parsed.value.assignee ?? null,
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
    json(res, 201, card)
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
      if (parsed.value.parents !== undefined) assertParents(await this.all(owner), card.id, parsed.value.parents)
      const now = Math.floor(Date.now() / 1000)
      let next: KanbanCard = { ...card, ...parsed.value, revision: card.revision + 1, updated_at: now }
      // A ready card given a parent that is not finished waits for it (the move rule, applied to the edit).
      if (parsed.value.parents !== undefined && (card.status === 'ready' || card.status === 'scheduled')) {
        const all = await this.all(owner)
        const open = next.parents.some(id => { const s = all.find(c => c.id === id)?.status; return s !== undefined && s !== 'done' && s !== 'archived' })
        if (open) next = { ...next, status: 'todo', scheduled_at: null }
      }
      await this.save(owner, [next])
      return next
    })
    if (updated !== undefined) json(res, 200, updated)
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
      return { card: changed[0]!, changed }
    })
    if (result !== undefined) json(res, 200, result)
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
    if (updated !== undefined) json(res, 200, updated)
  }

  async remove(res: ServerResponse, params: Record<string, string>, owner: OwnerId): Promise<void> {
    const removed = await this.serial(owner, async () => {
      const card = await this.cardFor(res, owner, params)
      if (card === undefined) return false
      if (card.status !== 'triage' && card.status !== 'archived') throw new KanbanError('card_active', `Card "${card.id}" is ${card.status}; archive it first`)
      const now = Math.floor(Date.now() / 1000)
      const children = (await this.all(owner)).filter(c => c.parents.includes(card.id))
      await this.save(owner, children.map(c => ({ ...c, parents: c.parents.filter(p => p !== card.id), revision: c.revision + 1, updated_at: now })))
      await this.host.store.kanbanCards.delete(owner, card.id)
      return true
    })
    if (removed) json(res, 200, { id: params.card_id, deleted: true })
  }
}
