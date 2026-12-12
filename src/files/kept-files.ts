/**
 * Copies of the files an agent handed over, so they can still be opened after the sandbox or
 * working folder they were made in is gone. In a folder by default, in S3 (SeaweedFS, any
 * compatible store) when the artifact settings name one.
 */

import { mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { getS3Artifact, putS3Artifact, removeS3Artifacts, sanitizeRelativePath, type ArtifactS3Config } from '../artifacts.ts'

/** Kept copies, by chat and by path relative to its workspace. Unsafe paths are ignored. */
export interface KeptFiles {
  put(sessionId: string, path: string, bytes: Uint8Array): Promise<void>
  get(sessionId: string, path: string): Promise<Buffer | undefined>
  /** Forget everything kept for a chat. */
  remove(sessionId: string): Promise<void>
}

/** @param root - folder the copies live in. */
export function folderKeptFiles(root: string): KeptFiles {
  const chat = (sessionId: string) => join(root, 'sessions', sessionId, 'artifacts')
  const file = (sessionId: string, path: string) => {
    const safe = sanitizeRelativePath(path)
    return safe === undefined ? undefined : join(chat(sessionId), ...safe.split('/'))
  }
  return {
    async put(sessionId, path, bytes) {
      const to = file(sessionId, path)
      if (to === undefined) return
      await mkdir(dirname(to), { recursive: true })
      await writeFile(to, bytes)
    },
    async get(sessionId, path) {
      const from = file(sessionId, path)
      if (from === undefined) return undefined
      try {
        return await readFile(from)
      } catch (error: unknown) {
        const code = (error as { code?: string }).code
        if (code === 'ENOENT' || code === 'ENOTDIR' || code === 'EISDIR') return undefined
        throw error
      }
    },
    async remove(sessionId) {
      await rm(join(root, 'sessions', sessionId), { recursive: true, force: true })
    },
  }
}

/** @param config - the S3 bucket the copies go to. */
export function s3KeptFiles(config: ArtifactS3Config): KeptFiles {
  return {
    put: (sessionId, path, bytes) => putS3Artifact(config, sessionId, path, bytes),
    get: (sessionId, path) => getS3Artifact(config, sessionId, path),
    remove: sessionId => removeS3Artifacts(config, sessionId),
  }
}
