/** Whether a path of a chat's folder stays in it, links followed. What is not there yet counts by the nearest folder that is. */
import { lstat, realpath } from 'node:fs/promises'
import { dirname, isAbsolute, relative, resolve } from 'node:path'

const leaves = (from: string, to: string): boolean => { const way = relative(from, to); return /^\.\.(?:[/\\]|$)/u.test(way) || isAbsolute(way) }
const missing = (error: NodeJS.ErrnoException): undefined => { if (error.code === 'ENOENT') return undefined; throw error }

/** @returns the full path, or `undefined` when it leads out of `root`. */
export async function insideFolder(root: string, path: string): Promise<string | undefined> {
  const top = await realpath(root)
  const target = resolve(root, path)
  if (leaves(resolve(root), target) && leaves(top, target)) return undefined
  for (let there = target; ; there = dirname(there)) {
    const real = await realpath(there).catch(missing)
    if (real !== undefined) return leaves(top, real) ? undefined : target
    // A link to nothing: writing there would make what it names. Asked of the entry itself, because another file of the
    // same copy may have made this folder since, which is no reason to refuse.
    if ((await lstat(there).catch(missing))?.isSymbolicLink() === true || dirname(there) === there) return undefined
  }
}
