/**
 * Other computers that opened this server with a one-time code (the local edition's "Let my other computers connect").
 * Each gets its own key, kept only as a hash in `devices.json` beside the database, listed here and signed out by deleting
 * the entry. A pairing code is made by the owner, works once and ends after ten minutes; wrong codes are limited.
 */

import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import { chmodSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { dirname, join } from 'node:path'
import { generateApiKey, hashApiKey } from '../auth/api-keys.ts'
import type { Authenticator, Principal } from '../auth/authenticator.ts'
import { bearerToken, ownerId, unauthenticated } from '../auth/authenticator.ts'
import { json, readBody } from '../http.ts'

interface DeviceRecord { id: string; name: string; hash: string; createdAt: string; lastSeenAt: string | null }

/** Letters and digits without the ones that look alike (no 0 O 1 I L). */
const CODE_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789'
const CODE_LENGTH = 12
const CODE_TTL_MS = 10 * 60_000
const MAX_WRONG = 5
const WRONG_WINDOW_MS = 60_000

export class DeviceKeys {
  readonly #file: string
  readonly #owner: string
  readonly #now: () => number
  readonly #codes = new Map<string, number>()
  #records: DeviceRecord[]
  #wrong: number[] = []

  constructor(options: { dir: string; owner: string; now?: () => number }) {
    this.#file = join(options.dir, 'devices.json')
    this.#owner = options.owner
    this.#now = options.now ?? Date.now
    this.#records = this.#read()
  }

  #read(): DeviceRecord[] {
    try {
      const parsed: unknown = JSON.parse(readFileSync(this.#file, 'utf8'))
      return Array.isArray(parsed) ? parsed.filter((r): r is DeviceRecord => typeof r?.id === 'string' && typeof r?.hash === 'string') : []
    } catch {
      return []
    }
  }

  #save(): void {
    mkdirSync(dirname(this.#file), { recursive: true, mode: 0o700 })
    const partial = `${this.#file}.${String(process.pid)}.tmp`
    writeFileSync(partial, JSON.stringify(this.#records), { mode: 0o600 })
    renameSync(partial, this.#file)
    chmodSync(this.#file, 0o600)
  }

  /** A new one-time code for the owner to give to another computer. */
  createCode(): { code: string; expiresAt: string } {
    const now = this.#now()
    for (const [code, until] of this.#codes) if (until <= now) this.#codes.delete(code)
    const bytes = randomBytes(CODE_LENGTH)
    const code = [...bytes].map(b => CODE_ALPHABET[b % CODE_ALPHABET.length]).join('')
    this.#codes.set(code, now + CODE_TTL_MS)
    return { code, expiresAt: new Date(now + CODE_TTL_MS).toISOString() }
  }

  /**
   * Spend a code for a key. Each code works once; after five wrong codes in a minute every try waits.
   * @returns the key (shown only now), or why not.
   */
  redeem(code: string, name: string): { ok: true; id: string; key: string } | { ok: false; reason: 'rate_limited' | 'invalid_code' } {
    const now = this.#now()
    this.#wrong = this.#wrong.filter(at => now - at < WRONG_WINDOW_MS)
    if (this.#wrong.length >= MAX_WRONG) return { ok: false, reason: 'rate_limited' }
    const wanted = code.trim().toUpperCase().replace(/[\s-]/g, '')
    let found: string | undefined
    for (const [known, until] of this.#codes) {
      const a = Buffer.from(known)
      const b = Buffer.from(wanted)
      if (a.length === b.length && timingSafeEqual(a, b) && until > now) found = known
    }
    if (found === undefined) {
      this.#wrong.push(now)
      return { ok: false, reason: 'invalid_code' }
    }
    this.#codes.delete(found)
    const key = generateApiKey()
    const id = randomUUID()
    this.#records.push({ id, name: name.trim().slice(0, 80) || 'Another computer', hash: hashApiKey(key), createdAt: new Date(now).toISOString(), lastSeenAt: null })
    this.#save()
    return { ok: true, id, key }
  }

  list(): Array<Omit<DeviceRecord, 'hash'>> {
    return this.#records.map(({ hash: _hash, ...rest }) => rest)
  }

  /** Sign a computer out: its key stops working at once. */
  revoke(id: string): boolean {
    const before = this.#records.length
    this.#records = this.#records.filter(r => r.id !== id)
    if (this.#records.length === before) return false
    this.#save()
    return true
  }

  /** Accepts the keys of the paired computers, as the owner with the same roles as the local key. */
  authenticator(): Authenticator {
    const principal: Principal = { owner: ownerId(this.#owner), roles: new Set(['agentry-user', 'agentry-admin'] as const) }
    return {
      authenticate: (req: IncomingMessage) => {
        const token = bearerToken(req)
        if (token === undefined) return Promise.resolve(unauthenticated('Missing bearer token'))
        const presented = createHash('sha256').update(token).digest()
        let found: DeviceRecord | undefined
        for (const record of this.#records) {
          if (timingSafeEqual(presented, Buffer.from(record.hash.slice('sha256:'.length), 'hex'))) found ??= record
        }
        if (found === undefined) return Promise.resolve(unauthenticated('Invalid API key provided'))
        found.lastSeenAt = new Date(this.#now()).toISOString()
        return Promise.resolve({ ok: true as const, principal })
      },
    }
  }
}

const fail = (res: ServerResponse, status: number, code: string, message: string): void => json(res, status, { error: { type: 'invalid_request_error', code, message } })

/** `GET /agents/devices`, `POST /agents/devices/pairing`, `DELETE /agents/devices/:id` (admin) and the public `POST /agents/devices/redeem`. */
export class DeviceRoutes {
  constructor(private readonly keys: DeviceKeys) {}

  list(res: ServerResponse): void {
    json(res, 200, { object: 'list', data: this.keys.list() })
  }

  pairing(res: ServerResponse): void {
    json(res, 200, { object: 'agentry.pairing', ...this.keys.createCode() })
  }

  revoke(res: ServerResponse, id: string): void {
    if (this.keys.revoke(id)) json(res, 200, { id, deleted: true })
    else fail(res, 404, 'resource_not_found', 'No such computer.')
  }

  async redeem(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const body = await readBody(req)
    const code = typeof body['code'] === 'string' ? body['code'] : ''
    const name = typeof body['name'] === 'string' ? body['name'] : ''
    const result = this.keys.redeem(code, name)
    if (result.ok) json(res, 200, { object: 'agentry.device', id: result.id, key: result.key })
    else if (result.reason === 'rate_limited') fail(res, 429, 'rate_limited', 'Too many wrong codes. Wait a minute.')
    else fail(res, 400, 'invalid_code', 'That code is wrong or has expired.')
  }
}
