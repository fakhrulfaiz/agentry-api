/**
 * The Agentry page a bot chat message was sent from (the Ask Agentry drawer sends it), as one line for the model.
 * A title can hold text somebody else wrote, so it is cut to one short line that cannot close the note.
 */
import { RoomInputError } from './room-routing.ts'
import type { RoomPage } from './types.ts'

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
