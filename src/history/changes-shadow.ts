/**
 * A shadow repository: a git repository of Agentry's own beside a chat's folder, which records the folder as it is
 * without touching the folder's own `.git`. It lives in the sandbox (`sandbox-changes.ts`) or on this machine
 * (`host-shadow.ts`); `changes-recorder.ts` works with either.
 */

export interface GitResult {
  code: number
  stdout: string
  stderr: string
  /** Output went over the cap and was cut. */
  truncated?: boolean
}

export interface GitOptions {
  /** Written to git's standard input. */
  input?: string
  /** Work on a second index, so the one of the snapshots stays as it is. */
  index?: 'restore'
  timeoutMs?: number
  signal?: AbortSignal
  maxBytes?: number
}

export interface Shadow {
  /** Which machine: two chats share a folder only on the same one. */
  place: string
  /** The folder it records. */
  dir: string
  /** Whether its records outlive the API process. */
  persistent: boolean
  /** Links cannot be made again as links here, so they are left as they are. */
  keepsLinks: boolean
  /**
   * Record the folder as it is now.
   * @returns the tree, and whether some file could not be read (then nothing may be put back from it).
   * @throws {TooBigError} when the folder is not one to copy.
   */
  snapshot(): Promise<{ tree: string; partial: boolean }>
  git(args: string[], options?: GitOptions): Promise<GitResult>
  /** Remember the permissions of files git is about to write; call the result afterwards to give them back. */
  keepModes?(paths: readonly string[]): Promise<() => Promise<void>>
  /** Which of these files were written after `ms`; only where the times of files can be trusted. */
  writtenSince?(paths: readonly string[], ms: number): Promise<string[]>
}

/** The folder is a home or root folder, or holds more than Agentry copies. */
export class TooBigError extends Error {}

/** A session id as a file name. */
export const safeName = (sessionId: string): string => sessionId.replace(/[^A-Za-z0-9_-]/g, '_')

export const TREE = /^[0-9a-f]{40,64}$/

/** Folders that are never copied. */
export const EXCLUDES = ['node_modules/', '__pycache__/', '.venv/', '/.browser/']

/** Every file's bytes are kept as they are: no line ends, filters or encodings, whatever the folder's `.gitattributes` says. */
export const ATTRIBUTES = '* -text -filter -ident -working-tree-encoding\n'

/**
 * Git's settings, given as environment so that no file of the machine or the folder adds any.
 * @param none - an empty file or `/dev/null`.
 */
export function gitSettings(none: string, noHooks: string): Record<string, string> {
  const settings: Array<[string, string]> = [
    ['core.autocrlf', 'false'], ['core.safecrlf', 'false'], ['core.hooksPath', noHooks], ['core.fsmonitor', 'false'],
    ['core.excludesFile', none], ['core.attributesFile', none], ['core.compression', '1'], ['core.looseCompression', '1'],
    ['core.longpaths', 'true'], ['gc.auto', '0'],
  ]
  return {
    GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: none, GIT_ATTR_NOSYSTEM: '1', GIT_TERMINAL_PROMPT: '0', GIT_LITERAL_PATHSPECS: '1',
    GIT_CONFIG_COUNT: String(settings.length),
    ...Object.fromEntries(settings.flatMap(([key, value], at) => [[`GIT_CONFIG_KEY_${String(at)}`, key], [`GIT_CONFIG_VALUE_${String(at)}`, value]])),
  }
}

/** What `git add` says about a repository inside the folder that has no commit yet; such a folder is left out. */
export const EMPTY_REPOSITORY = /^error: '(.*)\/' does not have a commit checked out$/gm
