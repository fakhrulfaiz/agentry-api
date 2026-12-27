/**
 * `@agentry/api/private-sandbox`: DSH's local sandbox (`@deepseek-ai/dsh-sandbox-local`), mounted in its place, that also
 * hides the {@link privatePaths} from what runs in it. DSH's fence stops writing outside the chat's folder and leaves all
 * reading open; so a bot's shell could read the person's keys, or Agentry's own key and then use the API as its owner.
 *
 * Linux with bubblewrap: an empty, closed folder is put over each of them (its private /proc hides the API's environment
 * too). macOS: a rule of the Seatbelt profile. Landlock (no user namespaces, as in most containers) and Windows cannot
 * take reading back: there the file tools refuse (`private-fs.ts`), and a shell can still read. A command that needs one
 * of them asks to run outside the sandbox, as for a write.
 */
import { spawnSync } from 'node:child_process'
import { realpathSync } from 'node:fs'
import { LocalSandboxProvider } from '@deepseek-ai/dsh-sandbox-local'
import type { ConfinedArgv, SandboxPolicy } from '@deepseek-ai/dsh-sandbox'
import { isUnder, privatePaths, type PrivatePath } from './private-paths.ts'

/** What a caller may add to DSH's policy: the program is an agent of its own, and needs its sign-in to reach its model. */
export interface OwnProgramPolicy { ownProgram?: boolean }

let permsKnown: boolean | undefined
/** `--perms` came with bubblewrap 0.5; before it the folder looks empty instead of closed. */
function bwrapHasPerms(): boolean {
  permsKnown ??= (() => {
    const version = /(\d+)\.(\d+)/u.exec(spawnSync('bwrap', ['--version'], { encoding: 'utf8', timeout: 5_000 }).stdout ?? '')
    return version !== null && (Number(version[1]) > 0 || Number(version[2]) >= 5)
  })()
  return permsKnown
}

/** bubblewrap arguments that hide `hidden`; a folder in `roots` that lies inside a hidden one stays, and stays writable. */
export function bwrapHides(hidden: readonly PrivatePath[], roots: readonly string[], perms: boolean): string[] {
  const args: string[] = []
  for (const { path, directory } of hidden) {
    if (roots.includes(path)) continue
    if (!directory) { args.push('--ro-bind', '/dev/null', path); continue }
    const inside = roots.filter(root => isUnder(root, path))
    // 0111 lets a program pass through to the folder inside and still list nothing.
    args.push(...(perms ? ['--perms', inside.length > 0 ? '0111' : '0000'] : []), '--tmpfs', path)
    for (const root of inside) args.push('--bind', root, root)
  }
  return args
}

/** The Seatbelt rules that do the same; the last rule that matches wins. */
export function seatbeltHides(hidden: readonly PrivatePath[], roots: readonly string[]): string {
  const quote = (path: string): string => `"${path.replaceAll('\\', '\\\\').replaceAll('"', '\\"')}"`
  const shown = hidden.filter(entry => !roots.includes(entry.path))
  if (shown.length === 0) return ''
  const inside = roots.filter(root => shown.some(entry => isUnder(root, entry.path)))
  return ` (deny file-read* file-write* ${shown.map(({ path, directory }) => `(${directory ? 'subpath' : 'literal'} ${quote(path)})`).join(' ')})${inside.length === 0 ? '' : ` (allow file-read* file-write* ${inside.map(root => `(subpath ${quote(root)})`).join(' ')})`}`
}

const real = (path: string): string => { try { return realpathSync.native(path) } catch { return path } }

/** Adds the hiding to an argv DSH made. An argv of a runner that cannot hide is given back as it is. */
export function hideIn(argv: readonly string[], hidden: readonly PrivatePath[], roots: readonly string[], perms: () => boolean = bwrapHasPerms): string[] {
  const end = argv.indexOf('--')
  if (hidden.length === 0 || end < 0) return [...argv]
  if (argv[0] === 'bwrap') return [...argv.slice(0, end), ...bwrapHides(hidden, roots, perms()), ...argv.slice(end)]
  if (argv[1] === '-p' && argv[2]?.startsWith('(version 1)') === true) return [argv[0]!, '-p', `${argv[2]}${seatbeltHides(hidden, roots)}`, ...argv.slice(3)]
  return [...argv]
}

export class PrivateSandboxProvider extends LocalSandboxProvider {
  override async confine(argv: readonly string[], policy: SandboxPolicy & OwnProgramPolicy, signal?: AbortSignal): Promise<ConfinedArgv> {
    const { ownProgram, ...rest } = policy
    const confined = await super.confine(argv, rest, signal)
    const writable = rest.mode === 'workspace-write' ? [...(rest.additionalWritableRoots ?? [])] : []
    const roots = rest.mode === 'workspace-write' ? [rest.workspaceRoot, ...writable].map(real) : []
    return { ...confined, argv: hideIn(confined.argv, privatePaths({ readable: writable.map(real), signIns: ownProgram !== true }), roots) }
  }
}

export default PrivateSandboxProvider
