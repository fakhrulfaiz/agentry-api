/**
 * Which folders "This computer" may work in. Pure rules over a path, the platform, the data folder and the person's
 * home folder, so Windows paths are tested on any machine with `path.win32`. A chosen folder is refused when it is a
 * whole drive or share, the home folder (or a folder that holds it), a system folder, or Agentry's own data folder
 * (or one that contains or sits inside it), or when it does not exist or cannot be written.
 */
import { posix, win32 } from 'node:path'

export type FolderRefusal = 'relative' | 'root' | 'home' | 'system' | 'data' | 'missing' | 'readonly'

export interface FolderCheckInput {
  /** What the person chose or typed. */
  path: string
  platform: NodeJS.Platform
  /** Agentry's data folder (or folders: no chosen folder may contain or sit inside any of them). */
  dataDir: string | readonly string[]
  /** The person's home folder. */
  home: string
  exists(path: string): boolean
  writable(path: string): boolean
  /** The folder behind links, when it can be read; the rules apply to it as well. */
  realpath?(path: string): string
}

export type FolderCheck = { ok: true; path: string } | { ok: false; reason: FolderRefusal }

/** Plain words for a refusal (the API's error message). */
export const FOLDER_MESSAGES: Record<FolderRefusal, string> = {
  relative: 'Use a full path (a drive letter or a network share on Windows).',
  root: 'Choose a folder, not a whole drive.',
  home: 'Choose a folder inside your home folder, not the home folder itself.',
  system: 'That is a system folder.',
  data: 'That is Agentry\'s own data folder, or holds it.',
  missing: 'That folder does not exist.',
  readonly: 'Agentry cannot write to that folder.',
}

const WIN_SYSTEM = ['windows', 'program files', 'program files (x86)', 'programdata']
const POSIX_SYSTEM = ['/usr', '/etc', '/bin', '/sbin', '/lib', '/lib64', '/boot', '/dev', '/proc', '/sys', '/System', '/Library', '/private/etc']

/** Normalised absolute path without a trailing separator, or `undefined` for a relative or device path. */
function normalise(input: string, platform: NodeJS.Platform): string | undefined {
  const text = input.trim().replace(/^"(.*)"$/u, '$1').trim()
  if (text === '' || text.includes('\0')) return undefined
  if (platform === 'win32') {
    const flat = text.replaceAll('/', '\\')
    if (/^\\\\[?.]\\/u.test(flat)) return undefined
    if (!/^[A-Za-z]:(\\|$)/u.test(flat) && !/^\\\\[^\\]+\\[^\\]+/u.test(flat)) return undefined
    const out = win32.normalize(/^[A-Za-z]:$/u.test(flat) ? `${flat}\\` : flat)
    const root = win32.parse(out).root
    return out.length > root.length ? out.replace(/\\+$/u, '') : out
  }
  if (!text.startsWith('/')) return undefined
  const out = posix.normalize(text)
  return out.length > 1 ? out.replace(/\/+$/u, '') : out
}

/** The same folder as `a` and `b` see it: Windows and macOS ignore case. */
const fold = (path: string, platform: NodeJS.Platform): string => (platform === 'win32' || platform === 'darwin' ? path.toLowerCase() : path)

/** Whether `child` is `parent` or below it. */
function within(child: string, parent: string, platform: NodeJS.Platform): boolean {
  const api = platform === 'win32' ? win32 : posix
  const rel = api.relative(fold(parent, platform), fold(child, platform))
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${api.sep}`) && !api.isAbsolute(rel))
}

/** The refusal for a normalised absolute folder, or `undefined` when the rules allow it. */
function refusal(path: string, input: FolderCheckInput): FolderRefusal | undefined {
  const { platform } = input
  const api = platform === 'win32' ? win32 : posix
  if (path === api.parse(path).root || path === api.parse(path).root.replace(/[\\/]+$/u, '')) return 'root'
  const dataDirs = (typeof input.dataDir === 'string' ? [input.dataDir] : input.dataDir).flatMap(dir => normalise(dir, platform) ?? [])
  const home = normalise(input.home, platform)
  if (home !== undefined && within(home, path, platform)) return 'home'
  // Agentry's own data: the folder, anything inside it and anything that contains it.
  if (dataDirs.some(data => within(path, data, platform) || within(data, path, platform))) return 'data'
  if (platform === 'win32') {
    const rest = path.slice(win32.parse(path).root.length).split('\\')[0]?.toLowerCase() ?? ''
    if (/^[A-Za-z]:\\/u.test(path) && WIN_SYSTEM.includes(rest)) return 'system'
    return undefined
  }
  if (POSIX_SYSTEM.some(system => within(path, system, platform))) return 'system'
  return undefined
}

/**
 * Check a chosen folder.
 * @returns the normalised path, or why it is refused (the first failing rule wins: shape, rules, existence, write access).
 */
export function checkFolder(input: FolderCheckInput): FolderCheck {
  const path = normalise(input.path, input.platform)
  if (path === undefined) return { ok: false, reason: 'relative' }
  const lexical = refusal(path, input)
  if (lexical !== undefined) return { ok: false, reason: lexical }
  if (!input.exists(path)) return { ok: false, reason: 'missing' }
  if (input.realpath !== undefined) {
    const real = normalise(input.realpath(path), input.platform)
    const behind = real === undefined ? undefined : refusal(real, input)
    if (behind !== undefined) return { ok: false, reason: behind }
  }
  if (!input.writable(path)) return { ok: false, reason: 'readonly' }
  return { ok: true, path }
}
