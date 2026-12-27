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
 * @throws RoomInputError when it is none of `{ kind: "desktop" }`, `{ kind: "computer", computer }` and `{ kind: "window", window, title?, computer? }`.
 */
export function parseScreen(value: unknown): RoomScreen | undefined {
  if (value === undefined || value === null) return undefined
  const { kind, window, title, computer } = (typeof value === 'object' ? value : {}) as Record<string, unknown>
  if (kind === 'desktop') return { kind }
  const [name, place] = [title, computer].map(text => (typeof text === 'string' ? clean(text, TITLE_MAX) : ''))
  if (kind === 'computer' && place) return { kind, computer: place }
  if (kind !== 'window' || typeof window !== 'string' || !WINDOW.test(window)) {
    throw new RoomInputError('Field "screen" must be { kind: "desktop" }, { kind: "computer", computer } or { kind: "window", window, title, computer }')
  }
  return { kind, window, ...(name ? { title: name } : {}), ...(place ? { computer: place } : {}) }
}

/** Whether the bot may use that window is not decided here: the computer tools ask the person first (`computers/gate.ts`). */
export function screenNote(screen: RoomScreen | undefined): string {
  if (screen === undefined) return ''
  if (screen.kind === 'desktop') return '[The screen they have for this chat is your own desktop. Work there, unless the message names another place.]\n'
  if (screen.kind === 'computer') {
    return `[The screen they have for this chat is their own computer "${screen.computer}", no window of it yet. Work there with the mcp__computer__* tools, not on your own desktop or browser, unless the message names another place: a shared window from computer_list, or ask for the program with computer_app. Cannot get one? Say what they can do; do not do it somewhere else instead.]\n`
  }
  return `[The screen they have for this chat is a window of their own computer: ${screen.window}${screen.title === undefined ? '' : ` "${screen.title}"`}${screen.computer === undefined ? '' : ` on "${screen.computer}"`}. Work there with the mcp__computer__* tools, unless the message names another place; no need to look for it first.]\n`
}

/** Both notes for one message. */
export function messageNotes(message: Pick<RoomMessage, 'page' | 'screen'> | undefined): string {
  return `${pageNote(message?.page)}${screenNote(message?.screen)}`
}
