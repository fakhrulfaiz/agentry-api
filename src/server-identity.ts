/** This server's identity: a UUID made once and kept, so a client can tell that an address still points at the same server. */

import { randomUUID } from 'node:crypto'
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { hostname } from 'node:os'
import { dirname, join } from 'node:path'

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/** What `GET /agents/server` answers about this server (the capabilities come from the gateway). */
export interface ServerIdentity {
  /** Stable UUID, written once. */
  id: string
  /** Name shown to people (`AGENTRY_SERVER_LABEL`, default the host name). */
  label: string
  /** The `@agentry/api` version. */
  version: string
  /** Whether this server accepts an API key (false when only Keycloak sign-in works). Default true. */
  apiKeys?: boolean
}

/**
 * Read the id in `file`, or make one and store it (mode 0600, written whole, then moved into place).
 * @param file - path of the id file; its directory is created when missing.
 */
export function loadOrCreateServerId(file: string): string {
  try {
    const existing = readFileSync(file, 'utf8').trim()
    if (UUID.test(existing)) return existing.toLowerCase()
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
  }
  const id = randomUUID()
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 })
  const partial = `${file}.${String(process.pid)}.tmp`
  writeFileSync(partial, `${id}\n`, { mode: 0o600 })
  renameSync(partial, file)
  return id
}

/**
 * Work out this server's identity.
 * The id is `AGENTRY_SERVER_ID` when set (a UUID), else a file named `server-id` in `dir` (next to the SQLite
 * file in the local edition, the uploads directory or the DSH home otherwise).
 * @param input.env - `AGENTRY_SERVER_ID` and `AGENTRY_SERVER_LABEL`, raw.
 * @param input.dir - where the id file lives.
 * @throws Error when `AGENTRY_SERVER_ID` is set but is not a UUID.
 */
export function resolveServerIdentity(input: { env?: { id?: string | undefined; label?: string | undefined }; dir: string; version: string }): ServerIdentity {
  const fixed = input.env?.id?.trim() ?? ''
  if (fixed !== '' && !UUID.test(fixed)) throw new Error('agents-api: AGENTRY_SERVER_ID must be a UUID')
  const label = input.env?.label?.trim() || hostname()
  return { id: fixed !== '' ? fixed.toLowerCase() : loadOrCreateServerId(join(input.dir, 'server-id')), label, version: input.version }
}

/** The `@agentry/api` version from `package.json` (one folder above `src/` and `lib/`). */
export function packageVersion(): string {
  try {
    const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as { version?: unknown }
    return typeof pkg.version === 'string' ? pkg.version : 'unknown'
  } catch {
    return 'unknown'
  }
}
