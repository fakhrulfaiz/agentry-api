/** The local edition's one sign-in key: made once per install, kept in a private file outside the database. */

import { chmodSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { generateApiKey, hashApiKey } from '../auth/api-keys.ts'

/** The owner id every record of a local install belongs to. */
export const LOCAL_OWNER = 'local'

/** Name of the key file inside the data directory. */
export const LOCAL_KEY_FILE = 'local-key'

/**
 * Read the local key, or generate and store it on first use. The file is mode 0600 in a directory made 0700 and is
 * written whole before it is moved into place, so a crash never leaves a half-written key. The key is never logged.
 * @param dir - data directory (not the database file; keep it out of any committed config).
 * @returns the key, its `sha256:` hash for the `auth.apiKeys` entry, and whether this call created it.
 */
export function ensureLocalKey(dir: string): { key: string; hash: string; created: boolean } {
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const file = join(dir, LOCAL_KEY_FILE)
  try {
    const key = readFileSync(file, 'utf8').trim()
    if (/^agk_[A-Za-z0-9_-]{43}$/.test(key)) {
      chmodSync(file, 0o600)
      return { key, hash: hashApiKey(key), created: false }
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
  }
  const key = generateApiKey()
  const partial = `${file}.${String(process.pid)}.tmp`
  writeFileSync(partial, `${key}\n`, { mode: 0o600 })
  renameSync(partial, file)
  return { key, hash: hashApiKey(key), created: true }
}
