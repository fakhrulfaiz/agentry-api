/**
 * Gives everything that moves a new id and a new place. Ids are made from the move and the old id, so the same record
 * always gets the same new id and nothing on the server can be named, or overwritten, by what the computer sends.
 */
import { createHash } from 'node:crypto'
import { join, posix, win32 } from 'node:path'

const RECORD = /(?<![A-Za-z0-9])(?:(?:agent|sess|room|msg|proj|skill|note|dept|preset|ver)_[0-9a-f]{32}|file_[0-9a-f]{24})(?![0-9A-Za-z])/gu
const UUID = /(?<![0-9A-Za-z])[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}(?![0-9A-Za-z])/gu
const DIGEST = /sha256:[0-9a-f]{64}/gu
const SAFE = /^[A-Za-z0-9_@.-]+$/u

export class Mapper {
  readonly #seed: string
  readonly #from: string
  readonly #to: string
  /** Session ids of another shape (subagents), and pictures that got another name here. */
  readonly #known = new Map<string, string>()
  readonly #refs = new Map<string, object>()

  /**
   * @param seed - the move and its owner.
   * @param from - the folder with the person's chat folders on their computer.
   * @param to - the same folder here.
   */
  constructor(seed: string, from: string, to: string) {
    this.#seed = seed
    this.#from = from.replace(/[\\/]+$/u, '')
    this.#to = to
  }

  #hash(old: string): string { return createHash('sha256').update(`${this.#seed}\n${old}`).digest('hex').slice(0, 32) }

  learn(old: string, next?: string): void {
    const hash = this.#hash(old)
    this.#known.set(old, next ?? `${hash.slice(0, 8)}-${hash.slice(8, 12)}-${hash.slice(12, 16)}-${hash.slice(16, 20)}-${hash.slice(20)}`)
  }

  /** A stored picture or file, as this server names it. */
  stored(old: string, ref: { attachmentId: string }): void {
    if (ref.attachmentId === old) return
    this.#known.set(old, ref.attachmentId)
    this.#refs.set(old, ref)
  }

  id(old: string): string {
    return this.#known.get(old) ?? old.replace(RECORD, found => `${found.slice(0, found.indexOf('_') + 1)}${this.#hash(found).slice(0, found.length - found.indexOf('_') - 1)}`)
  }

  /** A folder or file of the computer here, or undefined when it is not among the person's chat folders. */
  path(old: string): string | undefined { return this.#place(this.#ids(old)) }

  /** `rest` is relative to the folder with the chat folders. Undefined for anything that would leave it. */
  inside(rest: string): string | undefined { return this.#below(this.#ids(rest)) }

  // From here on the ids are the new ones already.
  #place(path: string): string | undefined {
    if (this.#from === '' || !path.startsWith(this.#from)) return undefined
    const rest = path.slice(this.#from.length)
    return /^[\\/]/u.test(rest) ? this.#below(rest) : undefined
  }

  #below(rest: string): string | undefined {
    const parts = rest.split(this.#from.includes('\\') ? /[\\/]+/u : /\/+/u).filter(part => part !== '' && part !== '.')
    const [top, ...more] = parts
    if (top === undefined || !SAFE.test(top) || parts.some(part => part === '..' || part.includes('\0') || part.includes('\\'))) return undefined
    return join(this.#to, this.#top(top), ...more)
  }

  /** A chat's folder keeps its chat's id; a folder that several chats share gets a name of this move. */
  #top(name: string): string { return name.search(RECORD) === 0 ? name : `moved-${this.#hash('').slice(0, 8)}-${name}` }

  #ids(old: string): string {
    return old.replace(RECORD, found => this.id(found)).replace(UUID, found => this.#known.get(found) ?? found).replace(DIGEST, found => this.#known.get(found) ?? found)
  }

  text(old: string): string {
    const next = this.#ids(old)
    const place = this.#place(next)
    if (place !== undefined) return place
    if (this.#from === '' || !next.includes(this.#from)) return next
    return next.split(this.#from + (this.#from.includes('\\') ? win32.sep : posix.sep)).map((part, at) => {
      if (at === 0) return part
      const top = /^[A-Za-z0-9_@.-]+/u.exec(part)?.[0]
      return top === undefined ? `${this.#to}/${part}` : `${this.#to}/${this.#top(top)}${part.slice(top.length)}`
    }).join('')
  }

  value<T>(old: T): T {
    if (typeof old === 'string') return this.text(old) as T
    if (Array.isArray(old)) return old.map(one => this.value(one as unknown)) as T
    if (old === null || typeof old !== 'object') return old
    const next = Object.fromEntries(Object.entries(old).map(([key, one]) => [this.text(key), this.value(one as unknown)]))
    const ref = this.#refs.get((old as { attachmentId?: string }).attachmentId ?? '')
    return (ref === undefined ? next : { ...next, ...ref }) as T
  }
}
