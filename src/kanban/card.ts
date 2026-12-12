/**
 * Kanban card types and input validation. A card keeps its parents, comments and runs in one record
 * so a card is one owner-scoped row.
 */

export const KANBAN_STATUSES = ['triage', 'todo', 'scheduled', 'ready', 'running', 'blocked', 'review', 'done', 'archived'] as const
export type KanbanStatus = (typeof KANBAN_STATUSES)[number]

export interface KanbanComment {
  id: string
  author: 'user' | 'agent'
  text: string
  created_at: number
}

export interface KanbanRun {
  id: string
  session_id: string
  started_at: number
  ended_at: number | null
  outcome: 'running' | 'completed' | 'blocked' | 'review' | 'failed' | 'reclaimed'
  summary: string | null
}

export interface KanbanCard {
  id: string
  title: string
  body: string
  priority: number
  status: KanbanStatus
  /** Saved agent id that runs the card. */
  assignee: string | null
  parents: string[]
  comments: KanbanComment[]
  runs: KanbanRun[]
  blocked_reason: string | null
  scheduled_at: number | null
  failures: number
  revision: number
  created_at: number
  updated_at: number
}

/** Card fields a caller may set. */
export type CardInput = Partial<Pick<KanbanCard, 'title' | 'body' | 'priority' | 'assignee' | 'parents'>>

/** A refused kanban operation; `http` is the response status and `code` the stable error code. */
export class KanbanError extends Error {
  constructor(
    public readonly code: string,
    message: string,
    public readonly http: 400 | 404 | 409 = 409,
  ) {
    super(message)
    this.name = 'KanbanError'
  }
}

/**
 * Validate a card create or update body.
 * @param raw - parsed JSON body.
 * @param partial - update: omitted fields are left alone; create: `title` is required.
 * @returns the accepted fields, or a client-facing error message.
 */
export function parseCardInput(raw: Record<string, unknown>, partial: boolean): { value: CardInput } | { error: string } {
  const value: CardInput = {}
  if (!partial || raw.title !== undefined) {
    if (typeof raw.title !== 'string' || raw.title.trim() === '') return { error: 'Field "title" must be a non-empty string' }
    value.title = raw.title.trim()
  }
  if (raw.body !== undefined) {
    if (typeof raw.body !== 'string') return { error: 'Field "body" must be a string' }
    value.body = raw.body
  }
  if (raw.priority !== undefined) {
    if (typeof raw.priority !== 'number' || !Number.isInteger(raw.priority)) return { error: 'Field "priority" must be an integer' }
    value.priority = raw.priority
  }
  if (raw.assignee !== undefined) {
    if (raw.assignee !== null && (typeof raw.assignee !== 'string' || raw.assignee === '')) return { error: 'Field "assignee" must be an agent id or null' }
    value.assignee = raw.assignee
  }
  if (raw.parents !== undefined) {
    if (!Array.isArray(raw.parents) || raw.parents.some(p => typeof p !== 'string')) return { error: 'Field "parents" must be an array of card ids' }
    value.parents = raw.parents as string[]
  }
  return { value }
}
