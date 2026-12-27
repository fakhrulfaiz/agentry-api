/** Small things kept for a person, so that every browser and device has them: words for voice, and what sleeps in the Inbox. */
import type { OwnerId } from './auth/authenticator.ts'
import { AgentsApiRequestError } from './errors.ts'
import type { OpsSettingsStore } from './ops/store.ts'
import { MAX_WORDS, readWords, type OwnWord } from './voice/words.ts'

/** Something of the Inbox that is out of sight until `until`. */
export interface Snooze {
  /** The Inbox's own name for it. */
  id: string
  /** ISO time. */
  until: string
  /** What it looked like then; when it looks different, something new happened and it shows again. */
  mark: string
}

const MAX_SNOOZES = 200
const MAX_YEARS_MS = 366 * 86_400_000

interface Kept { voice_words: OwnWord[]; snoozed: Snooze[] }

export class Personal {
  /** Changes of one person go one after another; two devices would lose each other's otherwise. */
  readonly #tails = new Map<OwnerId, Promise<unknown>>()

  constructor(private readonly store: () => OpsSettingsStore, private readonly now: () => number = Date.now) {}

  async #read(owner: OwnerId): Promise<Kept> {
    const body = (await this.store().get(`person:${owner}`))?.body as Partial<Kept> | undefined
    return { voice_words: body?.voice_words ?? [], snoozed: (body?.snoozed ?? []).filter(one => Date.parse(one.until) > this.now()) }
  }

  #change(owner: OwnerId, change: (kept: Kept) => Kept): Promise<Kept> {
    const work = (this.#tails.get(owner) ?? Promise.resolve()).then(async () => {
      const next = change(await this.#read(owner))
      await this.store().put(`person:${owner}`, { body: { ...next }, sealed: null })
      return next
    })
    const tail = work.catch(() => undefined).then(() => { if (this.#tails.get(owner) === tail) this.#tails.delete(owner) })
    this.#tails.set(owner, tail)
    return work
  }

  async words(owner: OwnerId): Promise<OwnWord[]> {
    return (await this.#read(owner)).voice_words
  }

  /** @throws AgentsApiRequestError 400 for a list that cannot be kept. */
  async setWords(owner: OwnerId, value: unknown): Promise<OwnWord[]> {
    const words = readWords(value)
    if (words === undefined) throw new AgentsApiRequestError(`words must be a list of at most ${MAX_WORDS} { word, heard? }, each up to 60 characters`)
    return (await this.#change(owner, kept => ({ ...kept, voice_words: words }))).voice_words
  }

  async snoozed(owner: OwnerId): Promise<Snooze[]> {
    return (await this.#read(owner)).snoozed
  }

  /** `until: null` wakes it. */
  async snooze(owner: OwnerId, value: Record<string, unknown>): Promise<Snooze[]> {
    const { id, until, mark = '' } = value
    if (typeof id !== 'string' || id === '' || id.length > 300) throw new AgentsApiRequestError('id must be a string of at most 300 characters')
    if (typeof mark !== 'string' || mark.length > 300) throw new AgentsApiRequestError('mark must be a string of at most 300 characters')
    const at = typeof until === 'string' ? Date.parse(until) : Number.NaN
    if (until !== null && !(at > this.now() && at < this.now() + MAX_YEARS_MS)) throw new AgentsApiRequestError('until must be a time within the next year, or null')
    return (await this.#change(owner, (kept) => {
      const others = kept.snoozed.filter(one => one.id !== id)
      return { ...kept, snoozed: until === null ? others : [...others, { id, until: new Date(at).toISOString(), mark }].slice(-MAX_SNOOZES) }
    })).snoozed
  }
}
