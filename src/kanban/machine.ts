/**
 * Kanban transitions. Every route, the dispatcher and the card tools move cards through `moveCard`,
 * so the rules (parents gate `ready`, completion promotes children, reopening demotes them) live once.
 */
import { KanbanError, type KanbanCard, type KanbanStatus } from './card.ts'

/** Extra input for a move. `at` is the scheduled time (seconds), `now` the clock. */
export interface MoveArg {
  summary?: string
  reason?: string
  at?: number
  now?: number
}

const SETTLED: ReadonlySet<KanbanStatus> = new Set(['done', 'archived'])

function bump(card: KanbanCard, now: number, patch: Partial<KanbanCard>): KanbanCard {
  return { ...card, ...patch, revision: card.revision + 1, updated_at: now }
}

/** True when every parent is done or archived (a missing parent counts as settled). */
function parentsSettled(cards: readonly KanbanCard[], card: KanbanCard): boolean {
  return card.parents.every(id => {
    const parent = cards.find(c => c.id === id)
    return parent === undefined || SETTLED.has(parent.status)
  })
}

/**
 * Move `card` to `to` and apply the knock-on changes to its children.
 * @returns every card that changed (the moved card first), each with `revision + 1`.
 * @throws KanbanError `running_by_dispatcher`, `reason_required`, `time_required` or `parent_not_done`.
 */
export function moveCard(cards: readonly KanbanCard[], card: KanbanCard, to: KanbanStatus, arg: MoveArg = {}): KanbanCard[] {
  const now = arg.now ?? Math.floor(Date.now() / 1000)
  if (to === 'running') throw new KanbanError('running_by_dispatcher', 'Only the dispatcher starts a card; mark it ready instead', 400)
  if (to === 'blocked' && (arg.reason === undefined || arg.reason.trim() === '')) throw new KanbanError('reason_required', 'Blocking a card needs a reason', 400)
  if (to === 'scheduled' && arg.at === undefined) throw new KanbanError('time_required', 'Scheduling a card needs a time', 400)
  if (to === 'ready') {
    const open = card.parents.find(id => {
      const parent = cards.find(c => c.id === id)
      return parent !== undefined && !SETTLED.has(parent.status)
    })
    if (open !== undefined) throw new KanbanError('parent_not_done', `Parent card "${open}" is not done yet`)
  }

  const runs = card.runs.map(r => ({ ...r }))
  const latest = runs.at(-1)
  if (latest !== undefined && latest.outcome === 'running') {
    if (to === 'done') Object.assign(latest, { outcome: 'completed', ended_at: now, summary: arg.summary ?? null })
    else if (to === 'blocked') Object.assign(latest, { outcome: 'blocked', ended_at: now, summary: arg.reason ?? null })
    else if (to === 'review') Object.assign(latest, { outcome: 'review', ended_at: now })
    else Object.assign(latest, { outcome: 'reclaimed', ended_at: now })
  }
  // Failures are counted in a row: a finished attempt, or the owner unblocking the card, starts again.
  const fresh = to === 'done' || to === 'review' || (card.status === 'blocked' && (to === 'ready' || to === 'todo'))
  const moved = bump(card, now, {
    status: to,
    runs,
    failures: fresh ? 0 : card.failures,
    blocked_reason: to === 'blocked' ? (arg.reason ?? null) : null,
    scheduled_at: to === 'scheduled' ? (arg.at ?? null) : null,
    // The dispatcher says again which sandbox a Ready coding card waits for.
    waiting_for: null,
  })
  const changed: KanbanCard[] = [moved]
  const next = cards.map(c => (c.id === moved.id ? moved : c))

  const becameSettled = SETTLED.has(to) && !SETTLED.has(card.status)
  const reopened = !SETTLED.has(to) && SETTLED.has(card.status)
  for (const child of cards) {
    if (!child.parents.includes(card.id)) continue
    if (becameSettled && child.status === 'todo' && (child.assignee !== null || (child.coding ?? null) !== null) && parentsSettled(next, child)) {
      changed.push(bump(child, now, { status: 'ready' }))
    } else if (reopened && child.status === 'ready') {
      changed.push(bump(child, now, { status: 'todo' }))
    }
  }
  return changed
}
