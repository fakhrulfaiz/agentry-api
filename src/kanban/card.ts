/**
 * Kanban card types and input validation. A card keeps its parents, comments and runs in one record
 * so a card is one owner-scoped row.
 */
import type { CodingToolId } from '../coding/adapter.ts'
import type { ChangedFile, RunFailure } from '../coding/runs.ts'

/** Failed starts or chats before a card is blocked. */
export const FAILURE_LIMIT = 3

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
  /** A coding card's run: the tool's run in the card's chat, which a later run continues. */
  external_run_id?: string
  /** The tool and sandbox the run used; a different tool or sandbox on the card starts a new session. */
  coding?: CardCoding
  /** Files the run changed. */
  changes?: ChangedFile[]
  /** Why the run failed, as the runner reports it. */
  failure?: RunFailure
  /** The owner sent the card back after this run. */
  sent_back?: boolean
}

/** A card given straight to a coding tool, in one of the owner's sandboxes. */
export interface CardCoding { tool: CodingToolId; environment_id: string }

export interface KanbanCard {
  id: string
  title: string
  body: string
  priority: number
  /** Words to group cards by; absent on a record from before labels. */
  labels?: string[]
  /** The day it should be done, `YYYY-MM-DD`: a day and no time, so it is the same day in every time zone. */
  due_on?: string | null
  status: KanbanStatus
  /** Saved agent id that runs the card. Exclusive with `coding`. */
  assignee: string | null
  /** The coding tool that runs the card, with the sandbox it works in. Exclusive with `assignee`; records from before this field read as `null`. */
  coding: CardCoding | null
  /** The name of the sandbox a Ready coding card is waiting for, while it is busy. */
  waiting_for: string | null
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
export type CardInput = Partial<Pick<KanbanCard, 'title' | 'body' | 'priority' | 'assignee' | 'parents' | 'coding' | 'labels' | 'due_on'>>

export const MAX_LABELS = 10
export const MAX_LABEL_LENGTH = 30

/** Trimmed labels, each once whatever its capitals; `undefined` when they are not labels. */
function parseLabels(raw: unknown): string[] | undefined {
  if (!Array.isArray(raw)) return undefined
  const found = new Map<string, string>()
  for (const one of raw) {
    const label = typeof one === 'string' ? one.trim().replace(/\s+/gu, ' ') : ''
    if (label === '' || label.length > MAX_LABEL_LENGTH) return undefined
    if (!found.has(label.toLowerCase())) found.set(label.toLowerCase(), label)
  }
  return found.size > MAX_LABELS ? undefined : [...found.values()]
}

function isDay(value: unknown): value is string {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/u.test(value)) return false
  const at = new Date(`${value}T00:00:00Z`)
  return !Number.isNaN(at.getTime()) && at.toISOString().startsWith(value)
}

/** What the dispatcher starts first: higher priority, then the earlier due day (none is last), then the older card. */
export function byUrgency(a: KanbanCard, b: KanbanCard): number {
  const days = [a.due_on ?? '9999', b.due_on ?? '9999'] as const
  return b.priority - a.priority || (days[0] < days[1] ? -1 : days[0] > days[1] ? 1 : a.created_at - b.created_at)
}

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
  if (raw.labels !== undefined) {
    const labels = parseLabels(raw.labels)
    if (labels === undefined) return { error: `Field "labels" must be at most ${String(MAX_LABELS)} words or short names of at most ${String(MAX_LABEL_LENGTH)} characters` }
    value.labels = labels
  }
  if (raw.due_on !== undefined) {
    if (raw.due_on !== null && !isDay(raw.due_on)) return { error: 'Field "due_on" must be a day such as 2027-01-31, or null' }
    value.due_on = raw.due_on
  }
  if (raw.assignee !== undefined) {
    if (raw.assignee !== null && (typeof raw.assignee !== 'string' || raw.assignee === '')) return { error: 'Field "assignee" must be an agent id or null' }
    value.assignee = raw.assignee
  }
  if (raw.coding !== undefined) {
    if (raw.coding === null) {
      value.coding = null
    } else {
      const coding = raw.coding as { tool?: unknown; environment_id?: unknown }
      if (typeof raw.coding !== 'object' || Array.isArray(raw.coding) || typeof coding.tool !== 'string' || coding.tool === '' || typeof coding.environment_id !== 'string' || coding.environment_id === '') {
        return { error: 'Field "coding" must be { tool, environment_id } or null' }
      }
      value.coding = { tool: coding.tool as CodingToolId, environment_id: coding.environment_id }
    }
  }
  if (raw.parents !== undefined) {
    if (!Array.isArray(raw.parents) || raw.parents.some(p => typeof p !== 'string')) return { error: 'Field "parents" must be an array of card ids' }
    value.parents = raw.parents as string[]
  }
  return { value }
}

/** @returns the card as it goes over the wire: a record written before coding cards has no `coding` or `waiting_for`. */
export function cardWire(card: KanbanCard, isWaiting: (sessionId: string) => boolean = () => false): KanbanCard & { needs_you: boolean } {
  const session = card.status === 'running' ? card.runs.at(-1)?.session_id : undefined
  return { ...card, labels: card.labels ?? [], due_on: card.due_on ?? null, coding: card.coding ?? null, waiting_for: card.waiting_for ?? null, needs_you: session !== undefined && session !== '' && isWaiting(session) }
}
