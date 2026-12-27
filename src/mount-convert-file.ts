/**
 * `convert_file`: an office file of the chat's workspace converted by LibreOffice in a throwaway container, the result
 * written next to it. The file never gets opened on this server or in the person's sandbox.
 */
import { mkdir, realpath, writeFile } from 'node:fs/promises'
import { basename, dirname, extname, isAbsolute, join, posix, relative, resolve } from 'node:path'
import type { EnvdClient } from '@agentry/sandbox/client'
import type { Context } from '@deepseek-ai/cordis'
import type { ToolDefinition } from '@deepseek-ai/dsh-tools'
import type { OwnerId } from './auth/authenticator.ts'
import { localReader, sandboxReader, type FolderReader } from './publish/reader.ts'
import type { AgentrySandboxProvider } from './sandbox/agentry-sandbox-provider.ts'
import { RunError, type Runner } from './throwaway.ts'

export const CONVERT_FILE_TOOL = 'convert_file'
const TARGETS = ['pdf', 'docx', 'xlsx', 'pptx', 'odt', 'csv', 'txt', 'html'] as const
const MAX_BYTES = 40 * 1024 * 1024

export interface Workspace {
  read(path: string): Promise<Uint8Array>
  /** Write a new file beside `beside`, without replacing anything. @returns its path as the agent names it. */
  writeBeside(beside: string, name: string, bytes: Uint8Array): Promise<string>
  /** New bytes for a file that is there. */
  replace(path: string, bytes: Uint8Array): Promise<void>
  /** Have a file with these bytes at the top of the workspace, without replacing anything. @returns its name. */
  ensure(name: string, bytes: Uint8Array): Promise<string>
  /** Write a file at a path, over one that is there; its folders are made. */
  put(path: string, bytes: Uint8Array): Promise<void>
}

/** `name-N.ext` for the Nth try. */
const numbered = (name: string, n: number): string => (n === 0 ? name : `${basename(name, extname(name))}-${String(n)}${extname(name)}`)

export function localWorkspace(cwd: string): Workspace {
  const reader = localReader(cwd)
  return {
    // An agent often names a file by its full path; one outside the folder is refused by the reader.
    read: path => reader.read('.', isAbsolute(path) ? relative(cwd, path) : path),
    async writeBeside(beside, name, bytes) {
      const root = await realpath(cwd)
      const dir = await realpath(dirname(resolve(root, beside)))
      const inside = relative(root, dir)
      if (inside.startsWith('..') || isAbsolute(inside)) throw new RunError('The file must be inside this chat\'s workspace.')
      for (let n = 0; n < 100; n++) {
        const target = join(dir, numbered(name, n))
        try {
          await writeFile(target, bytes, { flag: 'wx' })
          return relative(root, target)
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
        }
      }
      throw new RunError(`There are too many files called ${name}.`)
    },
    async replace(path, bytes) {
      const root = await realpath(cwd)
      const target = await realpath(resolve(root, path))
      const inside = relative(root, target)
      if (inside.startsWith('..') || isAbsolute(inside)) throw new RunError('The file must be inside this chat\'s workspace.')
      await writeFile(target, bytes)
    },
    async put(path, bytes) {
      const root = await realpath(cwd)
      const out = new RunError('The file must be inside this chat\'s workspace.')
      let there = resolve(root, path)
      const inside = async (at: string): Promise<boolean> => { const way = relative(root, await realpath(at)); return !way.startsWith('..') && !isAbsolute(way) }
      const target = there
      // The nearest folder that is there must be inside before any is made, and a link at the file's own place counts too.
      while (!await inside(there).catch((error: NodeJS.ErrnoException) => { if (error.code === 'ENOENT') return false; throw error })) {
        if (await realpath(there).then(() => true, () => false) || dirname(there) === there) throw out
        there = dirname(there)
      }
      await mkdir(dirname(target), { recursive: true })
      await writeFile(target, bytes)
    },
    async ensure(name, bytes) {
      const root = await realpath(cwd)
      for (let n = 0; n < 100; n++) {
        const file = numbered(basename(name), n)
        try {
          await writeFile(join(root, file), bytes, { flag: 'wx' })
          return file
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
          // Put here before, unless it is some other file of the same name.
          const there = await reader.read('.', file).catch(() => undefined)
          if (there !== undefined && Buffer.from(there).equals(bytes)) return file
        }
      }
      throw new RunError(`There are too many files called ${name}.`)
    },
  }
}

/** The files of a chat: of its sandbox, or of its folder on this server. */
export function workspaceOf(provider: Pick<AgentrySandboxProvider, 'api'> | undefined, owner: OwnerId, sandbox: { sandboxId: string; workspace: string } | undefined, cwd: string | undefined): Workspace | undefined {
  if (sandbox === undefined) return cwd === undefined ? undefined : localWorkspace(cwd)
  const envd = provider?.api?.(owner).envd(sandbox.sandboxId)
  return envd === undefined ? undefined : sandboxWorkspace(envd, sandboxReader(envd, sandbox.workspace), sandbox.workspace)
}

export function sandboxWorkspace(envd: EnvdClient, reader: FolderReader, workspace: string): Workspace {
  return {
    read: (path) => {
      const inside = posix.isAbsolute(path) ? posix.relative(workspace, path) : path
      return reader.read(posix.dirname(inside), posix.basename(inside))
    },
    async writeBeside(beside, name, bytes) {
      const dir = posix.resolve(workspace, posix.dirname(beside))
      for (let n = 0; n < 100; n++) {
        const target = posix.join(dir, numbered(name, n))
        if (await envd.readFile(target, 'agent').then(() => true, () => false)) continue
        await envd.writeFile(target, bytes, 'agent')
        return posix.relative(workspace, target)
      }
      throw new RunError(`There are too many files called ${name}.`)
    },
    async replace(path, bytes) {
      const target = posix.resolve(workspace, path)
      if (!target.startsWith(`${workspace.replace(/\/$/u, '')}/`)) throw new RunError('The file must be inside this chat\'s workspace.')
      await envd.writeFile(target, bytes, 'agent')
    },
    async put(path, bytes) {
      const target = posix.resolve(workspace, path)
      if (!target.startsWith(`${workspace.replace(/\/$/u, '')}/`)) throw new RunError('The file must be inside this chat\'s workspace.')
      await envd.writeFile(target, bytes, 'agent')
    },
    async ensure(name, bytes) {
      for (let n = 0; n < 100; n++) {
        const file = numbered(posix.basename(name), n)
        const target = posix.join(workspace, file)
        const there = await envd.readFile(target, 'agent').catch(() => undefined)
        if (there === undefined) {
          await envd.writeFile(target, bytes, 'agent')
          return file
        }
        if (Buffer.from(there).equals(bytes)) return file
      }
      throw new RunError(`There are too many files called ${name}.`)
    },
  }
}

export function mountConvertFile(agentCtx: Context, deps: { runner: Runner; workspace: Workspace }): void {
  agentCtx.tools.register({
    name: CONVERT_FILE_TOOL,
    description: `Convert an office file in the workspace with LibreOffice (Word, Excel, PowerPoint, OpenDocument, RTF, CSV, HTML) to ${TARGETS.join(', ')}. The result is saved next to the file; nothing is replaced. To read a file you cannot open, convert it to txt or csv first.`,
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'The file, relative to the workspace.' },
        to: { type: 'string', enum: [...TARGETS] },
      },
      required: ['path', 'to'],
      additionalProperties: false,
    },
    output: {
      schema: { type: 'object' },
      render: (_args: unknown, value: unknown) => [{ type: 'text' as const, text: JSON.stringify(value) }],
    },
    async execute(args: unknown) {
      const { path, to } = (args ?? {}) as { path?: unknown; to?: unknown }
      if (typeof path !== 'string' || path === '') throw new Error('path is required: the file to convert')
      if (!TARGETS.includes(to as typeof TARGETS[number])) throw new Error(`to must be one of ${TARGETS.join(', ')}`)
      const ext = extname(path).slice(1).toLowerCase()
      if (!/^[a-z0-9]{1,8}$/u.test(ext)) throw new Error('the file needs an extension such as .docx, so its format is known')
      const bytes = await deps.workspace.read(path).catch((error: unknown) => { throw new Error(`"${path}" could not be read: ${(error as Error).message}`) })
      if (bytes.byteLength > MAX_BYTES) throw new Error('the file is over 40 MB, too large to convert')
      const made = await deps.runner.convert!(bytes, ext, String(to))
      return { saved: await deps.workspace.writeBeside(path, `${basename(path, extname(path))}.${String(to)}`, made) }
    },
  } as ToolDefinition)
}
