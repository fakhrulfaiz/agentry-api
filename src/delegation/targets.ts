/**
 * Delegation targets: who the model can hand work to with `delegate`, how a name resolves to one target, and the
 * text that describes them. Generic: helpers, saved agents, bots and coding tools all arrive as `Target`s from
 * registered sources; nothing here knows where a target comes from.
 */
import type { DelegateExec } from '../mount-delegate-tools.ts'

/** At most this many targets are spelled out in the tool description. */
export const DELEGATE_SEARCH_THRESHOLD = 20

export type TargetKind = 'helper' | 'fork' | 'agent' | 'bot' | 'coding'

export interface StartRequest {
  task: string
  /** The delegation this one follows (set when `delegate` was called with `continue`). */
  continueId?: string
  model?: string
  exec: DelegateExec
}

/** `answer` is present only when the target waited for the work to end. */
export interface StartedDelegation { id: string; answer?: string; stopReason?: string }

export interface Target {
  kind: TargetKind
  /** `helper`, `fork`, an agent id, a bot id, `claude-code`, `codex`. */
  id: string
  /** What the model types. */
  label: string
  /** Other names that resolve to this target: its plain name, id, handle. */
  aliases: readonly string[]
  description: string
  acceptsModel: boolean
  start(request: StartRequest): Promise<StartedDelegation>
}

/** A target the owner has but this chat cannot use, so the model can say why instead of guessing. */
export interface UnavailableTarget { label: string; aliases: readonly string[]; reason: string }

export type TargetSource = () => Promise<readonly Target[]>

/** A refusal whose message is safe to show the model; the tool answers it as `{ error }` instead of failing the call. */
export class DelegationRefusal extends Error {
  override name = 'DelegationRefusal'
}

const norm = (text: string): string => text.trim().toLowerCase()
const bare = (text: string): string => norm(text).replace(/^@+/u, '')

/** The labels the model may use, as one sentence fragment; past the limit only the first ten and a pointer to search. */
function labelsText(targets: readonly Target[]): string {
  if (targets.length > DELEGATE_SEARCH_THRESHOLD) return `${targets.slice(0, 10).map(t => t.label).join(', ')}, … (call delegations with find for the rest)`
  return targets.map(t => t.label).join(', ')
}

/**
 * Resolve what the model typed. A bot is reached with `@`; without it a bot answers only when nothing else has the name,
 * so a bot called `codex` never hides the coding tool `codex`.
 * @param targets - the targets this chat can use.
 * @param raw - the model's `to`.
 * @param unavailable - known names this chat cannot use, refused with their reason.
 * @returns the one target, or a refusal that lists the valid labels.
 */
export function resolveTarget(targets: readonly Target[], raw: string, unavailable: readonly UnavailableTarget[] = []): Target | { error: string } {
  const wanted = norm(raw)
  if (wanted === '') return { error: `Say who to delegate to. Use one of: ${labelsText(targets)}.` }
  const handle = wanted.startsWith('@')
  const pool = handle ? targets.filter(target => target.kind === 'bot') : targets
  const tiers: Array<(target: Target) => boolean> = [
    target => norm(target.label) === wanted || (handle && bare(target.label) === bare(wanted)),
    target => target.aliases.some(alias => bare(alias) === bare(wanted)),
  ]
  for (const tier of tiers) {
    let hits = pool.filter(tier)
    if (!handle) {
      const others = hits.filter(target => target.kind !== 'bot')
      if (others.length > 0) hits = others
    }
    if (hits.length === 1) return hits[0]!
    if (hits.length > 1) return { error: `"${raw.trim()}" matches more than one target. Use one of: ${hits.map(t => t.label).join(', ')}.` }
  }
  const known = unavailable.find(row => [row.label, ...row.aliases].some(name => bare(name) === bare(wanted)))
  if (known !== undefined) return { error: `${known.reason} Tell the user; do not give the work to someone else unless they agree.` }
  return { error: `Unknown target "${raw.trim()}". Use one of: ${labelsText(targets)}.` }
}

/**
 * The `delegate` tool description: how to call it and who can be named. Above the limit only helpers and coding tools
 * are spelled out and `delegations` takes a `find` query for the rest.
 * @param targets - the targets this chat can use.
 * @param preferredCoding - the coding tool the user wants coding work to go to, when one is set.
 * @param unavailable - names the user may ask for that this chat cannot use, with the reason.
 */
export function describeTargets(targets: readonly Target[], preferredCoding?: string, unavailable: readonly UnavailableTarget[] = []): string {
  const lines = [
    'Hand work to a helper, a saved agent, a bot or a coding tool. `to` names who, `task` must be complete and self-contained (the target does not see this chat, except a fork). The work goes on while you do; in a chat its result comes back to you by itself as a new message, so say who is on it and end your turn, then tell the user what it found. To follow up on earlier work pass `continue` with its id and the next task; start a new delegation for unrelated work. `delegations` lists them and stops one.',
  ]
  const many = targets.length > DELEGATE_SEARCH_THRESHOLD
  const shown = many ? targets.filter(target => target.kind === 'helper' || target.kind === 'fork' || target.kind === 'coding') : targets
  lines.push('Targets:', ...shown.map(target => `- ${target.label}: ${target.description}`))
  if (many) lines.push(`More targets exist (${String(targets.length - shown.length)} saved agents and bots): call delegations with find to search by name or purpose, then use the label it gives.`)
  lines.push(...unavailable.map(row => `Not available in this chat: ${row.label}. ${row.reason}`))
  const preferred = preferredCoding === undefined ? undefined : targets.find(target => target.kind === 'coding' && (target.id === preferredCoding || target.label === preferredCoding))
  if (preferred !== undefined) lines.push(`Coding work goes to ${preferred.label}: give it to ${preferred.label} instead of writing the code yourself, except for tiny edits.`)
  return lines.join('\n')
}

/**
 * @param targets - the targets this chat can use.
 * @param query - the model's search words.
 * @returns up to ten targets whose label or description contains every word.
 */
export function findTargets(targets: readonly Target[], query: string): Target[] {
  const words = norm(query).split(/\s+/u).filter(Boolean)
  if (words.length === 0) return []
  return targets.filter((target) => {
    const text = `${target.label} ${target.description}`.toLowerCase()
    return words.every(word => text.includes(word))
  }).slice(0, 10)
}
