/** Types of the Notifier: what is sent, the owner's settings, and the document stored for them. */

import type { OwnerId } from '../auth/authenticator.ts'
import type { PushDevice } from './push.ts'

export type NotifyKind = 'needs_you' | 'problem' | 'schedule_done' | 'usage' | 'workflow' | 'finished'

/** What a button does. `answer` picks a choice of a question; `value` of a button is the id it acts on. */
export type NotifyVerb = 'approve' | 'always' | 'deny' | 'retry' | 'dismiss' | 'run_now' | 'answer'

export interface NotifyButton {
  verb: NotifyVerb
  label: string
  /** The approval or problem id; for `answer` `<actionId>:<choiceIndex>`. */
  value?: string
}

/** One thing to tell the owner. One message per (owner, key). */
export interface NotifyItem {
  kind: NotifyKind
  key: string
  title: string
  detail?: string
  buttons: NotifyButton[]
  /** Path inside the web app (`/c/<id>`); joined with `AGENTRY_WEB_URL` when that is set. */
  link?: string
  /** Set on an item that asks a free-text or choice question: a reply to the message answers it. */
  question?: { actionId: string }
  /** `detail` is not the whole text: a browser gets no button that approves or answers it. */
  cut?: boolean
}

/** The message a transport posts. Button `value` is already `<verb>:<id>`. */
export interface NotifyMessage {
  title: string
  detail?: string
  buttons: Array<{ label: string; value: string; style: 'primary' | 'danger' | 'default' }>
  /** The Open button; without a URL the message says "Open Agentry" as text. */
  open: { label: string; url?: string } | undefined
  /** Text under the buttons, such as "Reply to this message to answer". */
  footer?: string
}

export const NOTIFY_ACTION_ID = 'agentry_notify'

export interface NotificationSettings {
  kinds: { needs_you: boolean; problems: boolean; schedule_done: boolean; usage: boolean; workflow: boolean; finished: boolean }
  quiet_hours: { start: string; end: string; tz: string } | null
  destinations: Array<{ binding_id: string; provider: string; label: string; enabled: boolean }>
  /** Browsers that show notifications, and the key to subscribe one with. */
  devices: Array<{ id: string; name: string; added_at: number }>
  push_key: string
  /** Whether a browser's notification has buttons. */
  buttons: boolean
}

/** Stored per owner. Absent fields take their defaults. */
export interface NotificationData {
  kinds?: Partial<NotificationSettings['kinds']>
  quiet_hours?: NotificationSettings['quiet_hours']
  /** Binding id to enabled; absent means enabled. */
  destinations?: Record<string, boolean>
  /** Task ids marked "tell me when done". */
  tasks?: Record<string, true>
  devices?: PushDevice[]
  buttons?: boolean
}

export interface NotificationCollection {
  get(owner: OwnerId): Promise<NotificationData | undefined>
  put(owner: OwnerId, data: NotificationData): Promise<void>
}
