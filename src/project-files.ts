/**
 * A project's files: one flat folder per project, named by its id beside the person's chat folders, which is the truth (a file changed there
 * by hand shows as it is). Every chat of the project reads it; a sandbox gets a copy its agent cannot change.
 */
import { createReadStream } from 'node:fs'
import { link, lstat, mkdir, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { randomBytes } from 'node:crypto'
import { join, resolve } from 'node:path'
import type { SandboxApi } from '@agentry/sandbox/client'
import type { OwnerId } from './auth/authenticator.ts'
import { directorySegment } from './environment/local.ts'
import { AgentsApiRequestError } from './errors.ts'
import { sanitizeFileName } from './files/names.ts'

export const PROJECT_FILE_BYTES = 25 * 1024 * 1024
export const PROJECT_FILE_COUNT = 200
export const PROJECT_BYTES = 500 * 1024 * 1024
/** Where a sandbox has the copy: the same on every computer it was sent from. */
const IN_SANDBOX = '/project-files'
/** Half-written files; never listed. */
const PART = '.part-'

export interface ProjectFile { name: string; bytes: number; modified_at: number }
interface Found extends ProjectFile { modifiedMs: number }

const refuse = (message: string, status: 400 | 404 | 409 | 413, code: string): AgentsApiRequestError => new AgentsApiRequestError(message, status, code)
const megabytes = (bytes: number): string => `${String(bytes / 1024 / 1024)} MB`

export class ProjectFiles {
  readonly #root: string
  /** What each sandbox was sent, so a message sends only what changed. */
  readonly #sent = new Map<string, Map<string, string>>()
  readonly #syncing = new Map<string, Promise<void>>()

  constructor(workspacesRoot: string) { this.#root = resolve(workspacesRoot) }

  dir(owner: OwnerId, projectId: string): string {
    return join(this.#root, directorySegment(owner, 'owner'), directorySegment(projectId, 'project'))
  }

  sandboxDir(projectId: string): string { return `${IN_SANDBOX}/${directorySegment(projectId, 'project')}` }

  async #found(owner: OwnerId, projectId: string): Promise<Found[]> {
    const dir = this.dir(owner, projectId)
    const names = await readdir(dir).catch(() => [] as string[])
    const files = await Promise.all(names.filter(name => !name.startsWith('.')).map(async (name) => {
      // Not followed: a link would hand out a file from somewhere else.
      const info = await lstat(join(dir, name)).catch(() => undefined)
      return info?.isFile() === true ? { name, bytes: info.size, modified_at: Math.floor(info.mtimeMs / 1000), modifiedMs: info.mtimeMs } : undefined
    }))
    return files.filter(file => file !== undefined).sort((a, b) => a.name.localeCompare(b.name))
  }

  async list(owner: OwnerId, projectId: string): Promise<ProjectFile[]> {
    return (await this.#found(owner, projectId)).map(({ name, bytes, modified_at }) => ({ name, bytes, modified_at }))
  }

  /** @returns the file's path. @throws 404 when there is none. */
  async #path(owner: OwnerId, projectId: string, name: string): Promise<{ path: string; bytes: number }> {
    const path = join(this.dir(owner, projectId), name)
    const info = sanitizeFileName(name) === name ? await lstat(path).catch(() => undefined) : undefined
    if (info?.isFile() !== true) throw refuse(`The project has no file "${name}"`, 404, 'resource_not_found')
    return { path, bytes: info.size }
  }

  async open(owner: OwnerId, projectId: string, name: string): Promise<{ bytes: number; body: () => AsyncIterable<Uint8Array> }> {
    const { path, bytes } = await this.#path(owner, projectId, name)
    return { bytes, body: () => createReadStream(path) }
  }

  /**
   * Add a file.
   * @param replace - false: a name that is taken is refused with 409 `file_exists`.
   */
  async put(owner: OwnerId, projectId: string, rawName: string, bytes: Uint8Array, replace: boolean): Promise<ProjectFile> {
    const name = sanitizeFileName(rawName)
    if (name === undefined) throw refuse('The file needs a usable name', 400, 'bad_request')
    if (bytes.byteLength > PROJECT_FILE_BYTES) throw refuse(`A project's file can be at most ${megabytes(PROJECT_FILE_BYTES)}`, 413, 'file_too_large')
    const files = await this.#found(owner, projectId)
    const old = files.find(file => file.name === name)
    if (old !== undefined && !replace) throw refuse(`The project already has a file "${name}"`, 409, 'file_exists')
    if (old === undefined && files.length >= PROJECT_FILE_COUNT) throw refuse(`A project can have at most ${String(PROJECT_FILE_COUNT)} files`, 409, 'project_full')
    if (files.reduce((sum, file) => sum + file.bytes, 0) - (old?.bytes ?? 0) + bytes.byteLength > PROJECT_BYTES) throw refuse(`A project's files can be at most ${megabytes(PROJECT_BYTES)} together`, 409, 'project_full')
    const dir = this.dir(owner, projectId)
    await mkdir(dir, { recursive: true })
    const part = join(dir, `${PART}${randomBytes(6).toString('hex')}`)
    try {
      await writeFile(part, bytes)
      if (replace) await rename(part, join(dir, name))
      // A link fails when somebody added the name in the meantime.
      else await link(part, join(dir, name)).catch((error: unknown) => { throw (error as NodeJS.ErrnoException).code === 'EEXIST' ? refuse(`The project already has a file "${name}"`, 409, 'file_exists') : error })
    } finally {
      await rm(part, { force: true })
    }
    return { name, bytes: bytes.byteLength, modified_at: Math.floor(Date.now() / 1000) }
  }

  async remove(owner: OwnerId, projectId: string, name: string): Promise<void> {
    await rm((await this.#path(owner, projectId, name)).path)
  }

  async removeAll(owner: OwnerId, projectId: string): Promise<void> {
    await rm(this.dir(owner, projectId), { recursive: true, force: true })
  }

  /** The sandbox began anew: what it has is looked at again. */
  forgetSandbox(sandboxId: string): void {
    for (const key of this.#sent.keys()) if (key.startsWith(`${sandboxId}/`)) this.#sent.delete(key)
  }

  /** Make a sandbox's copy the same as the project's files. One at a time per sandbox and project. */
  async copyInto(api: SandboxApi, sandboxId: string, owner: OwnerId, projectId: string): Promise<void> {
    const key = `${sandboxId}/${projectId}`
    const next = (this.#syncing.get(key) ?? Promise.resolve()).catch(() => undefined).then(() => this.#copy(api, sandboxId, owner, projectId, key))
    this.#syncing.set(key, next)
    try { await next } finally { if (this.#syncing.get(key) === next) this.#syncing.delete(key) }
  }

  async #copy(api: SandboxApi, sandboxId: string, owner: OwnerId, projectId: string, key: string): Promise<void> {
    const files = await this.#found(owner, projectId)
    let sent = this.#sent.get(key)
    if (sent === undefined && files.length === 0) return
    const envd = api.envd(sandboxId)
    const root = { headers: envd.userHeaders('root') }
    const target = this.sandboxDir(projectId)
    const version = (file: Found): string => `${String(file.bytes)}:${String(file.modifiedMs)}`
    if (sent === undefined) {
      sent = new Map()
      // After a restart of this server: a copy with the size, made after our file changed, is that file.
      const there = await envd.filesystem.listDir({ path: target, depth: 1 }, root).then(answer => answer.entries, () => [])
      for (const entry of there) {
        const file = files.find(one => one.name === entry.name)
        const at = entry.modifiedTime === undefined ? 0 : Number(entry.modifiedTime.seconds) * 1000
        sent.set(entry.name, file !== undefined && Number(entry.size) === file.bytes && at > file.modifiedMs ? version(file) : '')
      }
    }
    for (const file of files) {
      if (sent.get(file.name) === version(file)) continue
      await envd.writeFile(`${target}/${file.name}`, await readFile(join(this.dir(owner, projectId), file.name)), 'root')
      sent.set(file.name, version(file))
    }
    for (const name of [...sent.keys()]) {
      if (files.some(file => file.name === name)) continue
      await envd.filesystem.remove({ path: `${target}/${name}` }, root)
      sent.delete(name)
    }
    this.#sent.set(key, sent)
  }
}
