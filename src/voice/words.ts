/**
 * The person's own words, put right after the speech model wrote what it heard: names it does not know come out as other
 * words ("tail scale", "term fin"). Only clear cases change; the rest is for `heard`, what the person saw it write instead.
 */

export interface OwnWord {
  word: string
  /** What the model writes instead. */
  heard: string[]
}

export const MAX_WORDS = 100
const MAX_LENGTH = 60
const MAX_HEARD = 10

const text = (value: unknown): string | undefined => {
  if (typeof value !== 'string') return undefined
  const clean = value.replace(/\s+/gu, ' ').trim()
  return clean !== '' && clean.length <= MAX_LENGTH && lettersOf(clean) !== '' ? clean : undefined
}

/** @returns the list, clean and without doubles; undefined when it is no such list. */
export function readWords(value: unknown): OwnWord[] | undefined {
  if (!Array.isArray(value) || value.length > MAX_WORDS) return undefined
  const words = new Map<string, OwnWord>()
  for (const one of value as unknown[]) {
    const { word: raw, heard: rawHeard = [] } = (one ?? {}) as { word?: unknown; heard?: unknown }
    const word = text(raw)
    if (word === undefined || !Array.isArray(rawHeard) || rawHeard.length > MAX_HEARD) return undefined
    const heard = rawHeard.map(text)
    if (heard.includes(undefined)) return undefined
    words.set(word, { word, heard: [...new Set(heard as string[])].filter(h => h !== word) })
  }
  return [...words.values()]
}

const lettersOf = (value: string): string => value.toLowerCase().replace(/[^\p{L}\p{N}]/gu, '')

/** Whether one letter more, less or different makes `a` into `b`. */
function oneApart(a: string, b: string): boolean {
  if (Math.abs(a.length - b.length) > 1) return false
  let i = 0
  while (i < a.length && a[i] === b[i]) i += 1
  let j = 0
  while (j < a.length - i && j < b.length - i && a[a.length - 1 - j] === b[b.length - 1 - j]) j += 1
  return Math.max(a.length, b.length) - i - j <= 1
}

/** A long word is rarely another one with one letter changed; its own plural is. */
const NEAR_FROM = 8
const isNear = (heard: string, wanted: string): boolean =>
  wanted.length >= NEAR_FROM && heard[0] === wanted[0] && !heard.startsWith(wanted) && oneApart(heard, wanted)

/** "Will" is a name and "will" is not: only a word nobody else writes that way takes its capitals. */
const ownsItsCapitals = (word: string): boolean => /.\p{Lu}|\p{N}/u.test(word) || lettersOf(word).length >= 6

const escape = (value: string): string => value.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')

export function applyWords(said: string, words: readonly OwnWord[]): string {
  let out = said
  for (const { word, heard } of words) {
    for (const wrong of heard) {
      const pattern = wrong.split(/[\s-]+/u).map(escape).join('[\\s-]+')
      out = out.replace(new RegExp(`(?<![\\p{L}\\p{N}])${pattern}(?![\\p{L}\\p{N}])`, 'giu'), () => word)
    }
    out = joined(out, word)
  }
  return out
}

/** Up to four words in a row that together are `word`, apart from spaces, hyphens and capitals. */
function joined(said: string, word: string): string {
  const wanted = lettersOf(word)
  const tokens = [...said.matchAll(/[\p{L}\p{N}]+/gu)].map(m => ({ from: m.index, to: m.index + m[0].length, letters: m[0].toLowerCase() }))
  let out = ''
  let done = 0
  for (let i = 0; i < tokens.length;) {
    let found = 0
    let letters = ''
    for (let n = 1; n <= 4 && i + n <= tokens.length; n += 1) {
      const last = tokens[i + n - 1]!
      if (n > 1 && !/^[\s-]+$/u.test(said.slice(tokens[i + n - 2]!.to, last.from))) break
      letters += last.letters
      if (letters.length > wanted.length + 1) break
      if (letters === wanted ? n > 1 || ownsItsCapitals(word) : isNear(letters, wanted)) { found = n; if (letters === wanted) break }
    }
    if (found === 0) { i += 1; continue }
    out += said.slice(done, tokens[i]!.from) + word
    done = tokens[i + found - 1]!.to
    i += found
  }
  return out + said.slice(done)
}
