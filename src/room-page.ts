/**
 * What the person had open when they sent a bot a message, as lines for the model: the Agentry page (the Ask Agentry drawer
 * sends it) and the screen beside the chat.
 * A title can hold text somebody else wrote, so it is cut to one short line that cannot close the note.
 */
import { RoomInputError } from './room-routing.ts'
import type { RoomMessage, RoomPage, RoomScreen } from './types.ts'

const PATH_MAX = 300
const TITLE_MAX = 120

/** @returns `text` on one line without the characters the note is built from. */
function clean(text: string, max: number): string {
  return text.replace(/[\p{C}[\]"]/gu, ' ').replace(/\s+/gu, ' ').trim().slice(0, max).trim()
}

/**
 * @param value - `page` of a request body.
 * @throws RoomInputError when it is not `{ path, title? }` with a path inside the app.
 */
export function parsePage(value: unknown): RoomPage | undefined {
  if (value === undefined || value === null) return undefined
  const { path, title } = (typeof value === 'object' ? value : {}) as { path?: unknown; title?: unknown }
  if (typeof path !== 'string' || !path.startsWith('/') || (title !== undefined && title !== null && typeof title !== 'string')) {
    throw new RoomInputError('Field "page" must be { path, title } with a path that starts with "/"')
  }
  const name = typeof title === 'string' ? clean(title, TITLE_MAX) : ''
  return { path: clean(path, PATH_MAX), ...(name === '' ? {} : { title: name }) }
}

/** @returns the bracketed line that goes before the user's words, or nothing. */
export function pageNote(page: RoomPage | undefined): string {
  if (page === undefined) return ''
  return `[Sent from the Agentry page ${page.path}${page.title === undefined ? '' : ` "${page.title}"`}. Background only: "this" or "here" may mean it.]\n`
}

const WINDOW = /^win_[\w-]{1,40}$/u

/**
 * @param value - `screen` of a request body.
 * @throws RoomInputError when it is neither `{ kind: "desktop" }` nor `{ kind: "window", window, title?, computer? }`.
 */
export function parseScreen(value: unknown): RoomScreen | undefined {
  if (value === undefined || value === null) return undefined
  const { kind, window, title, computer } = (typeof value === 'object' ? value : {}) as Record<string, unknown>
  if (kind === 'desktop') return { kind }
  if (kind !== 'window' || typeof window !== 'string' || !WINDOW.test(window)) {
    throw new RoomInputError('Field "screen" must be { kind: "desktop" } or { kind: "window", window, title, computer }')
  }
  const [name, place] = [title, computer].map(text => (typeof text === 'string' ? clean(text, TITLE_MAX) : ''))
  return { kind, window, ...(name ? { title: name } : {}), ...(place ? { computer: place } : {}) }
}

/** Whether the bot may use that window is not decided here: the computer tools ask the person first (`computers/gate.ts`). */
export function screenNote(screen: RoomScreen | undefined): string {
  if (screen === undefined) return ''
  if (screen.kind === 'desktop') return '[They chose your own desktop as the screen for this chat. Work there, unless the message names another place.]\n'
  return `[They chose a window of their own computer as the screen for this chat: ${screen.window}${screen.title === undefined ? '' : ` "${screen.title}"`}${screen.computer === undefined ? '' : ` on "${screen.computer}"`}. Work there with the mcp__computer__* tools, unless the message names another place; no need to look for it first.]\n`
}

/** Both notes for one message. */
export function messageNotes(message: Pick<RoomMessage, 'page' | 'screen'> | undefined): string {
  return `${pageNote(message?.page)}${screenNote(message?.screen)}`
}
