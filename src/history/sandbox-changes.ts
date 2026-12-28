/**
 * The shadow repository of a sandbox chat. DSH's `workspace-changes` recorder runs git and reads files through the
 * Host's own `subprocess` and `fs`, so it never sees a sandbox's workspace. This one runs git inside the sandbox through
 * envd: a repository at `/tmp/agentry-changes/<session>.git`. It is gone with the sandbox's `/tmp` (Stop or Reset).
 */
import { ATTRIBUTES, EXCLUDES, gitSettings, safeName, TREE, type GitOptions, type GitResult, type Shadow } from './changes-shadow.ts'

export type ExecResult = GitResult

/** Where a session's commands run, or `undefined` for a session that is not on a sandbox. */
export interface SandboxTarget {
  /** Workspace directory inside the sandbox. */
  dir: string
  exec(script: string, opts?: { timeoutMs?: number; signal?: AbortSignal }): Promise<ExecResult>
}

/** Shell-quote one argument. */
const sq = (s: string): string => `'${s.replace(/'/g, `'\\''`)}'`

/** Shadow repository location for a session (ids are reduced to a safe name). */
export const shadowDir = (sessionId: string): string => `/tmp/agentry-changes/${safeName(sessionId)}.git`

const env = (sessionId: string, dir: string, index = 'agentry-index'): string => {
  const g = shadowDir(sessionId)
  const vars = { GIT_DIR: g, GIT_WORK_TREE: dir, GIT_INDEX_FILE: `${g}/${index}`, ...gitSettings('/dev/null', '/dev/null') }
  return `export ${Object.entries(vars).map(([name, value]) => `${name}=${sq(value)}`).join(' ')}`
}

/** The snapshot script: create the shadow repository once, stage everything, print the tree id (after `partial` if a file could not be staged). */
export function snapshotScript(sessionId: string, dir: string): string {
  const g = shadowDir(sessionId)
  const errors = sq(`${g}/agentry-errors`)
  const add = `LC_ALL=C git add -A --ignore-errors -- . >/dev/null 2>${errors}`
  return [
    'set -e',
    `cd ${sq(dir)}`,
    `if [ ! -d ${sq(g)} ]; then mkdir -p /tmp/agentry-changes && git init -q --bare ${sq(g)}; fi`,
    // Rewritten every time so shadow repositories made before `.browser/` was excluded pick it up too.
    `mkdir -p ${sq(`${g}/info`)} && printf '%s\\n' ${EXCLUDES.join(' ')} > ${sq(`${g}/info/exclude`)}`,
    `printf %s ${sq(ATTRIBUTES)} > ${sq(`${g}/info/attributes`)}`,
    env(sessionId, dir),
    `if ! ${add}; then`,
    // A repository without a commit inside the folder is left out; anything else that failed is said.
    `  sed -n "s|^error: '\\(.*\\)/' does not have a commit checked out\\$|/\\1/|p" ${errors} >> ${sq(`${g}/info/exclude`)}`,
    `  ${add} || echo partial`,
    'fi',
    'git write-tree',
  ].join('\n')
}

/** Base64 sent per command: a single argument has a limit. */
const CHUNK = 64 * 1024

export function sandboxShadow(sessionId: string, target: SandboxTarget, place: string): Shadow {
  const g = shadowDir(sessionId)
  return {
    place,
    dir: target.dir,
    persistent: false,
    keepsLinks: true,
    async snapshot() {
      const out = await target.exec(snapshotScript(sessionId, target.dir), { timeoutMs: 30_000 })
      const lines = out.stdout.trim().split('\n')
      const tree = lines.pop() ?? ''
      if (out.code !== 0 || !TREE.test(tree)) throw new Error(`snapshot failed (exit ${String(out.code)}): ${out.stderr.trim().slice(0, 200)}`)
      return { tree, partial: lines.includes('partial') }
    },
    async git(args: string[], options: GitOptions = {}) {
      const exec = { timeoutMs: options.timeoutMs ?? 30_000, ...(options.signal === undefined ? {} : { signal: options.signal }) }
      let from = ''
      if (options.input !== undefined) {
        // File names reach git from a file, never through the shell.
        const data = Buffer.from(options.input).toString('base64')
        const file = sq(`${g}/agentry-input`)
        for (let at = 0; at < data.length || at === 0; at += CHUNK) {
          const out = await target.exec(`printf %s ${sq(data.slice(at, at + CHUNK))} ${at === 0 ? '>' : '>>'} ${file}.b64`, exec)
          if (out.code !== 0) return out
        }
        from = ` < ${file}`
      }
      const script = [
        env(sessionId, target.dir, options.index === 'restore' ? 'agentry-restore-index' : 'agentry-index'),
        ...(from === '' ? [] : [`base64 -d ${sq(`${g}/agentry-input.b64`)} > ${sq(`${g}/agentry-input`)}`]),
        `cd ${sq(target.dir)}`,
        `git ${args.map(sq).join(' ')}${from}`,
      ].join('\n')
      return target.exec(script, exec)
    },
  }
}
