/** Reads a folder of the chat's workspace for `publish_site`: on the server (a local directory) or in a sandbox (through envd). */

import { lstat, readdir, readFile, realpath } from 'node:fs/promises'
import { isAbsolute, join, posix, relative, resolve, sep } from 'node:path'
import { runInEnvd, sq, type EnvdClient } from '@agentry/sandbox/client'
import { PublishError, type FolderFile } from './files.ts'

export interface FolderListing {
  files: FolderFile[]
  /** Folders left out without looking inside (`node_modules/`, `.git/`, `.agentry*`), relative to the published folder. */
  pruned: string[]
}

export interface FolderReader {
  list(folder: string): Promise<FolderListing>
  read(folder: string, path: string): Promise<Uint8Array>
}

const SCAN_LIMIT = 50_000
const pruneName = (name: string): boolean => name === 'node_modules' || name === '.git' || name.startsWith('.agentry')

/** The folder on the server: inside `cwd`, never through a link that leaves it. */
export function localReader(cwd: string): FolderReader {
  const base = async (folder: string): Promise<string> => {
    const root = await realpath(cwd)
    const target = await realpath(resolve(root, folder)).catch(() => { throw new PublishError(`There is no folder "${folder}" in this chat's workspace.`) })
    const inside = relative(root, target)
    if (inside.startsWith('..') || isAbsolute(inside)) throw new PublishError('The folder must be inside this chat\'s workspace.')
    return target
  }
  return {
    async list(folder) {
      const root = await base(folder)
      const files: FolderFile[] = []
      const pruned: string[] = []
      let seen = 0
      const walk = async (dir: string, prefix: string): Promise<void> => {
        for (const entry of await readdir(dir, { withFileTypes: true })) {
          seen += 1
          if (seen > SCAN_LIMIT) throw new PublishError('The folder has too many files to publish.')
          if (entry.isDirectory()) {
            if (pruneName(entry.name)) pruned.push(`${prefix}${entry.name}/`)
            else await walk(join(dir, entry.name), `${prefix}${entry.name}/`)
          } else if (entry.isFile()) {
            files.push({ path: `${prefix}${entry.name}`, size: (await lstat(join(dir, entry.name))).size })
          }
        }
      }
      await walk(root, '')
      return { files, pruned }
    },
    async read(folder, path) {
      const root = await base(folder)
      const target = await realpath(join(root, ...path.split('/')))
      if (relative(root, target).split(sep)[0] === '..') throw new PublishError(`"${path}" is outside the folder.`)
      return new Uint8Array(await readFile(target))
    },
  }
}

/** The folder in a sandbox, relative to its workspace unless absolute. */
export function sandboxReader(envd: EnvdClient, workspace: string): FolderReader {
  const absolute = (folder: string): string => {
    const joined = folder.startsWith('/') ? folder : folder.startsWith('~/') ? `/home/agent/${folder.slice(2)}` : posix.join(workspace, folder)
    const normal = posix.normalize(joined)
    if (!folder.startsWith('/') && !folder.startsWith('~/') && posix.relative(workspace, normal).startsWith('..')) throw new PublishError('The folder must be inside the workspace.')
    return normal.replace(/\/+$/u, '') || '/'
  }
  return {
    async list(folder) {
      const dir = absolute(folder)
      const script = `cd ${sq(dir)} 2>/dev/null || { echo "no such folder" >&2; exit 3; }; find . \\( -name node_modules -o -name .git -o -name '.agentry*' \\) -type d -prune -printf 'D %P\\0' -o -type f -printf 'F %s %P\\0'`
      const result = await runInEnvd(envd, 'agent', script, { timeoutMs: 60_000 })
      if (result.code === 3) throw new PublishError(`There is no folder "${folder}" in the sandbox.`)
      if (result.code !== 0) throw new PublishError('The folder could not be listed.')
      const files: FolderFile[] = []
      const pruned: string[] = []
      for (const item of result.stdout.split('\0')) {
        if (item.startsWith('D ')) pruned.push(`${item.slice(2)}/`)
        else if (item.startsWith('F ')) {
          const rest = item.slice(2)
          const space = rest.indexOf(' ')
          const size = Number(rest.slice(0, space))
          if (space > 0 && Number.isFinite(size)) files.push({ path: rest.slice(space + 1), size })
        }
        if (files.length > SCAN_LIMIT) throw new PublishError('The folder has too many files to publish.')
      }
      return { files, pruned }
    },
    async read(folder, path) {
      return await envd.readFile(posix.join(absolute(folder), path), 'agent')
    },
  }
}
