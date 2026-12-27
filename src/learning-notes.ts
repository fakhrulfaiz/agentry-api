/**
 * Writing an agent's notes, shared by the review (the plugin's note sink), the live `remember`
 * tool and nothing else that bypasses the rules: a kind (`user`, `work`) has a total limit
 * (`NOTE_LIMITS`, Hermes' defaults), text is scanned for injected instructions, and a change to an
 * active note is only made without the owner when the agent auto-approves.
 *
 * Owner-written notes (the HTTP routes) use the same limits but are not scanned or held for review.
 */

import { randomUUID } from 'node:crypto'
import type { OwnerId } from './auth/authenticator.ts'
import { NOTE_LIMITS, usageText, type NoteKind } from './learning-settings.ts'
import { scanProposal } from './self-learning/reviewer.ts'
import { holdsSecret, SECRET_REFUSED } from './self-learning/secrets.ts'
import type { AgentNoteRow, Store } from './store/store.ts'

/** Pending notes an agent may hold before new ones are dropped (nobody has looked at them). */
export const MAX_PENDING_NOTES = 50

export interface NoteWrite {
  kind: NoteKind
  content: string
  /** An existing note of the agent that this one corrects or replaces. */
  replaces?: string | null | undefined
  sessionId: string | null
  autoApprove: boolean
}

export type NoteResult =
  | { ok: true; note: AgentNoteRow; action: 'added' | 'updated' | 'unchanged'; /** `used/limit` of the kind when auto-approval had to leave the note pending for lack of room. */ full?: string }
  | { ok: false; code: 'invalid' | 'quarantined' | 'unknown_note' | 'too_many_pending' | 'needs_owner'; message: string }

const now = (): number => Math.floor(Date.now() / 1000)

/** Characters the agent's active notes of `kind` use, leaving out the notes in `except`. */
export function usedChars(notes: readonly AgentNoteRow[], kind: NoteKind, except: readonly string[] = []): number {
  return notes.filter(n => n.status === 'active' && n.kind === kind && !except.includes(n.id)).reduce((sum, n) => sum + n.content.length, 0)
}

/**
 * Add, or replace, one note of a saved agent.
 * @returns the stored note, or why nothing was stored. A note that does not fit under auto-approval is stored pending.
 */
export async function writeNote(store: Store, owner: OwnerId, agentId: string, write: NoteWrite): Promise<NoteResult> {
  const content = typeof write.content === 'string' ? write.content.trim() : ''
  if (write.kind !== 'user' && write.kind !== 'work') return { ok: false, code: 'invalid', message: 'kind must be "user" or "work"' }
  if (content === '') return { ok: false, code: 'invalid', message: 'content must not be empty' }
  const limit = NOTE_LIMITS[write.kind]
  if (content.length > limit) return { ok: false, code: 'invalid', message: `a ${write.kind} note may be at most ${limit.toLocaleString('en-US')} characters (the whole total for that kind); shorten it` }
  if (holdsSecret(content)) return { ok: false, code: 'invalid', message: SECRET_REFUSED }
  if (!scanProposal({ kind: write.kind, content }).safe) return { ok: false, code: 'quarantined', message: 'the note looks like an instruction, not a fact, and was not saved' }

  const existing = await store.agentNotes.list(owner, agentId)
  const target = write.replaces == null ? undefined : existing.find(n => n.id === write.replaces)
  if (write.replaces != null && target === undefined) return { ok: false, code: 'unknown_note', message: `no note "${write.replaces}" of this agent; use the ids from your notes` }
  const same = existing.find(n => n.kind === write.kind && n.content.trim().toLowerCase() === content.toLowerCase())
  if (same !== undefined && same.id !== target?.id) return { ok: true, note: same, action: 'unchanged' }

  const room = (except: readonly string[]): boolean => usedChars(existing, write.kind, except) + content.length <= limit
  const activeNow = write.autoApprove && room(target === undefined ? [] : [target.id])
  const full = write.autoApprove && !activeNow ? usageText(usedChars(existing, write.kind, target === undefined ? [] : [target.id]), write.kind) : undefined
  const at = now()

  if (target !== undefined && (target.status === 'pending_review' || activeNow)) {
    // A pending note is edited where it is; an active one is edited only when the agent auto-approves.
    const updated = await store.agentNotes.update(owner, agentId, target.id, { content, kind: write.kind, status: activeNow ? 'active' : target.status, updated_at: at })
    if (updated === undefined) return { ok: false, code: 'unknown_note', message: `no note "${target.id}" of this agent` }
    return { ok: true, note: updated, action: 'updated', ...(full === undefined ? {} : { full }) }
  }

  if (existing.filter(n => n.status === 'pending_review').length >= MAX_PENDING_NOTES) {
    return { ok: false, code: 'too_many_pending', message: `${String(MAX_PENDING_NOTES)} notes already wait for the owner's review` }
  }
  const row: AgentNoteRow = {
    id: `note_${randomUUID().replaceAll('-', '')}`,
    owner,
    agent_id: agentId,
    kind: write.kind,
    content,
    status: activeNow ? 'active' : 'pending_review',
    source_session_id: write.sessionId === '' ? null : write.sessionId,
    replaces: target?.id ?? null,
    created_at: at,
    updated_at: at,
  }
  await store.agentNotes.insert(row)
  return { ok: true, note: row, action: 'added', ...(full === undefined ? {} : { full }) }
}

/** Remove one of the agent's notes: a pending one always, an active one only with auto-approval. */
export async function removeNote(store: Store, owner: OwnerId, agentId: string, noteId: string, autoApprove: boolean): Promise<NoteResult> {
  const note = await store.agentNotes.get(owner, agentId, noteId)
  if (note === undefined) return { ok: false, code: 'unknown_note', message: `no note "${noteId}" of this agent` }
  if (note.status === 'active' && !autoApprove) return { ok: false, code: 'needs_owner', message: 'that note is approved; the owner removes it from the agent\'s Learning page' }
  await store.agentNotes.delete(owner, agentId, noteId)
  return { ok: true, note, action: 'updated' }
}
