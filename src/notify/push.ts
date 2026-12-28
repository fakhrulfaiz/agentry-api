/**
 * Notifications on a phone or computer through its browser (Web Push). The message is encrypted for that one browser
 * (RFC 8291), so the push service of Apple, Google, Mozilla or Microsoft carries it without reading it, and signed with
 * this server's own key (RFC 8292). Written with Node's crypto: the usual library is under the MPL.
 */

import { createCipheriv, createECDH, createHash, createPrivateKey, hkdfSync, randomBytes } from 'node:crypto'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { SignJWT } from 'jose'
import { AgentsApiRequestError } from '../errors.ts'

/** One browser that shows notifications. */
export interface PushDevice {
  /** From the endpoint, so the browser can tell which one it is. */
  id: string
  name: string
  endpoint: string
  /** The browser's public key and shared secret, base64url. */
  p256dh: string
  auth: string
  /** Unix seconds. */
  added_at: number
}

/** What the page's service worker shows. */
export interface PushMessage {
  title: string
  body?: string
  /** Path inside the web app. */
  link?: string
  /** A later message with the same tag takes this one's place. */
  tag?: string
  /** Buttons, at most two; `action` is what `POST /agents/notifications/press` takes. A browser without them shows none. */
  actions?: Array<{ action: string; title: string }>
}

/** Only these get a request: the address comes from a browser, so any other would let a person make this server call it. */
const SERVICES = ['fcm.googleapis.com', 'push.apple.com', 'push.services.mozilla.com', 'notify.windows.com']
const RECORD = 4096
/** What fits in one record, after its header, tag and end mark. */
const MAX_BYTES = 3500
const HOUR = 3600

const bytes = (text: string): Buffer => Buffer.from(text, 'base64url')
export const deviceId = (endpoint: string): string => createHash('sha256').update(endpoint).digest('hex').slice(0, 24)

/** @throws AgentsApiRequestError 400 when it is not a subscription of a push service known here. */
export function readDevice(body: Record<string, unknown>, now: number): PushDevice {
  const bad = (message: string): AgentsApiRequestError => new AgentsApiRequestError(message, 400, 'invalid_request')
  const { endpoint, name } = body
  const keys = body['keys'] as Record<string, unknown> | null | undefined
  const url = typeof endpoint === 'string' && endpoint.length <= 2048 ? URL.parse(endpoint) : null
  if (typeof endpoint !== 'string' || url === null || url.protocol !== 'https:' || url.port !== '' || url.username !== '' || !SERVICES.some(host => url.hostname === host || url.hostname.endsWith(`.${host}`))) throw bad('Field "endpoint" must be the address of a push service')
  const p256dh = keys?.['p256dh']
  const auth = keys?.['auth']
  if (typeof p256dh !== 'string' || typeof auth !== 'string' || bytes(p256dh).length !== 65 || bytes(p256dh)[0] !== 4 || bytes(auth).length !== 16) throw bad('Field "keys" must have the "p256dh" and "auth" of the subscription')
  return { id: deviceId(endpoint), name: (typeof name === 'string' ? name.trim().slice(0, 60) : '') || 'A browser', endpoint, p256dh, auth, added_at: Math.floor(now / 1000) }
}

/** `text` for one browser, as the body of the request. `salt` and `key` are only given by tests. */
export function encrypt(text: Buffer, device: Pick<PushDevice, 'p256dh' | 'auth'>, salt = randomBytes(16), key?: Buffer): Buffer {
  const own = createECDH('prime256v1')
  if (key === undefined) own.generateKeys()
  else own.setPrivateKey(key)
  const theirs = bytes(device.p256dh)
  const mine = own.getPublicKey()
  const secret = Buffer.from(hkdfSync('sha256', own.computeSecret(theirs), bytes(device.auth), Buffer.concat([Buffer.from('WebPush: info\0'), theirs, mine]), 32))
  const cipher = createCipheriv('aes-128-gcm', Buffer.from(hkdfSync('sha256', secret, salt, 'Content-Encoding: aes128gcm\0', 16)), Buffer.from(hkdfSync('sha256', secret, salt, 'Content-Encoding: nonce\0', 12)))
  const size = Buffer.alloc(5)
  size.writeUInt32BE(RECORD)
  size[4] = mine.length
  // 2: the last record.
  return Buffer.concat([salt, size, mine, cipher.update(Buffer.concat([text, Buffer.from([2])])), cipher.final(), cipher.getAuthTag()])
}

/** What goes into the record. A message that is too big loses its text, and with it every button that approves or answers. */
export function payload(message: PushMessage): Buffer {
  const whole = Buffer.from(JSON.stringify(message))
  if (whole.length <= MAX_BYTES) return whole
  return Buffer.from(JSON.stringify({ ...message, body: undefined, actions: message.actions?.filter(({ action }) => !/^(?:approve|answer):/u.test(action)) }))
}

interface Keys { public: string; private: string }

export class PushSender {
  #keys: Promise<Keys> | undefined

  /**
   * @param dir - folder that keeps this server's key. Without it every browser must turn notifications on again.
   * @param contact - who runs this server, for the push service: a `https:` or `mailto:` address.
   */
  constructor(private readonly dir: string, private readonly contact: string, private readonly request: typeof fetch = fetch) {}

  #load(): Promise<Keys> {
    return this.#keys ??= (async () => {
      const file = join(this.dir, 'key.json')
      const saved = await readFile(file, 'utf8').catch((error: NodeJS.ErrnoException) => { if (error.code === 'ENOENT') return undefined; throw error })
      if (saved !== undefined) return JSON.parse(saved) as Keys
      const pair = createECDH('prime256v1')
      const keys = { public: pair.generateKeys('base64url'), private: pair.getPrivateKey('base64url') }
      await mkdir(this.dir, { recursive: true, mode: 0o700 })
      await writeFile(file, JSON.stringify(keys), { mode: 0o600, flag: 'wx' })
      return keys
    })().catch((error: unknown) => { this.#keys = undefined; throw error })
  }

  /** The key a browser subscribes with. */
  async publicKey(): Promise<string> {
    return (await this.#load()).public
  }

  /** @returns `gone` when the browser has taken its permission back or was deleted. @throws when the service refuses or does not answer. */
  async send(device: PushDevice, message: PushMessage, urgent: boolean): Promise<'sent' | 'gone'> {
    const keys = await this.#load()
    const point = bytes(keys.public)
    const key = createPrivateKey({ format: 'jwk', key: { kty: 'EC', crv: 'P-256', x: point.subarray(1, 33).toString('base64url'), y: point.subarray(33).toString('base64url'), d: bytes(keys.private).toString('base64url') } })
    const token = await new SignJWT({}).setProtectedHeader({ alg: 'ES256', typ: 'JWT' }).setAudience(new URL(device.endpoint).origin).setSubject(this.contact).setExpirationTime('12h').sign(key)
    const text = payload(message)
    const response = await this.request(device.endpoint, {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(15_000),
      headers: { Authorization: `vapid t=${token}, k=${keys.public}`, 'Content-Encoding': 'aes128gcm', 'Content-Type': 'application/octet-stream', TTL: String(24 * HOUR), Urgency: urgent ? 'high' : 'normal' },
      body: new Uint8Array(encrypt(text, device)),
    })
    await response.body?.cancel()
    if (response.status === 404 || response.status === 410) return 'gone'
    if (!response.ok) throw new Error(`push service answered ${String(response.status)}`)
    return 'sent'
  }
}
