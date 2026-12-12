/**
 * Faster session lookup for DSH's JSONL store. To open one stored session it looks in every
 * project folder in turn, and each sandbox chat adds a folder, so opening a chat slows down
 * with every chat. This looks in several folders at once, from outside: the DSH checkout stays
 * untouched (`check:dsh-pin`). A DSH whose store no longer has these methods is left as it is.
 */

/** The private members of `JsonlSessionPersistence` (DSH 0.2.2) that are used. */
interface Lookup {
  findLog(id: string, signal?: AbortSignal): Promise<unknown>
  listProjectDirs(signal?: AbortSignal): Promise<string[]>
  rejectLegacyFlatArtifact(project: string, id: string, signal?: AbortSignal): Promise<void>
  resolveGenerationInDirectory(dir: string, signal?: AbortSignal): Promise<unknown>
}

const METHODS = ['findLog', 'listProjectDirs', 'rejectLegacyFlatArtifact', 'resolveGenerationInDirectory'] as const
/** Ids the store writes to disk as they are; anything else is escaped, so the original handles it. */
const PLAIN_ID = /^(?!\.\.?$)[A-Za-z0-9._-]+$/
/** Folders looked in at the same time. */
const AT_ONCE = 32

const done = new WeakSet<object>()

/**
 * @param persistence - the mounted `ctx.sessionPersistence`.
 * @returns whether its lookup is the faster one now.
 */
export function speedUpSessionLookup(persistence: unknown): boolean {
  if (typeof persistence !== 'object' || persistence === null) return false
  if (done.has(persistence)) return true
  const store = persistence as Lookup
  if (!METHODS.every(name => typeof store[name] === 'function')) return false
  const original = store.findLog
  store.findLog = async function (this: Lookup, id, signal) {
    if (!PLAIN_ID.test(id)) return original.call(this, id, signal)
    const projects = await this.listProjectDirs(signal)
    const matches: unknown[] = []
    let next = 0
    await Promise.all(Array.from({ length: Math.min(AT_ONCE, projects.length) }, async () => {
      for (let project = projects[next++]; project !== undefined; project = projects[next++]) {
        signal?.throwIfAborted()
        await this.rejectLegacyFlatArtifact(project, id, signal)
        const found = await this.resolveGenerationInDirectory(`${project}/${id}`, signal)
        if (found !== undefined) matches.push(found)
      }
    }))
    if (matches.length > 1) throw new Error(`duplicate JSONL session id "${id}" appears in multiple project directories`)
    return matches[0]
  }
  done.add(persistence)
  return true
}
