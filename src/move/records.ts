/** What goes from a computer's Agentry to a server's, one JSON object per line. Both sides are this file's readers. */
import type { SessionEvent, SessionHeader } from '@deepseek-ai/dsh-session'
import type { AgentNoteRow, AppEditRow, FileRow, SessionIndexRow, SkillRow, SkillVersionRow } from '../store/store.ts'
import type { BotDepartment, BotProfile, OAIAgent, OAIProject, Room, RoomMessage } from '../types.ts'

/** Raised when a server cannot read what an older or newer app sends. */
export const MOVE_FORMAT = 1

export interface MovedFile { path: string; data: string }

/** The first message of a move. */
export interface Manifest {
  format: number
  /** The computer's name. */
  from: string
  /** The folder with the person's chat folders there. */
  root: string
  /** Every session's id, subagents' included. */
  sessions: string[]
}

export type Line =
  | { k: 'department'; v: BotDepartment }
  | { k: 'project'; v: OAIProject }
  | { k: 'agent'; v: OAIAgent }
  | { k: 'bot'; v: BotProfile }
  | { k: 'note'; v: AgentNoteRow }
  | { k: 'ledger'; agent: string; counters?: unknown; proposals: unknown[] }
  | { k: 'skill'; v: SkillRow; files: MovedFile[] }
  | { k: 'skill_version'; v: SkillVersionRow }
  | { k: 'attachment'; kind: 'image' | 'file'; id: string; media_type: string; name: string; data: string }
  | { k: 'session'; header: SessionHeader; inherited: number; row?: SessionIndexRow }
  | { k: 'events'; id: string; events: SessionEvent[] }
  | { k: 'session_end'; id: string }
  | { k: 'edit'; v: AppEditRow }
  | { k: 'file'; v: FileRow }
  | { k: 'docs'; agent: string; session: string; rows: Array<{ role: 'user' | 'assistant'; text: string }> }
  | { k: 'room'; v: Room }
  | { k: 'message'; v: RoomMessage }
  | { k: 'schedule'; title: string; prompt: string; timing: unknown; session: string; active: boolean; notify: boolean }
  /** A piece of a file in a chat's folder; `path` is relative to the folder with the chat folders. */
  | { k: 'data'; path: string; data: string; first: boolean; run: boolean }

/** The parts of DSH's own session storage used here (`ctx.sessionPersistence`). */
export interface LogHandle {
  readonly header: SessionHeader
  readonly inheritedEventCount: number
  read(offset?: number, length?: number): Promise<{ events: readonly SessionEvent[] }>
  append(events: readonly SessionEvent[]): Promise<void>
  flush(): Promise<void>
  close(): Promise<void>
}
export interface LogStore {
  flush(): Promise<void>
  list(): Promise<ReadonlyArray<{ header: SessionHeader }>>
  open(id: string, access: 'read'): Promise<LogHandle>
  create(header: SessionHeader, options?: { inheritedEventCount?: number }): Promise<LogHandle>
}
