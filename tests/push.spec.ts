/** Notifications in a browser: the encryption (RFC 8291's own example), whom the server calls, and what is sent. */
import { createECDH } from 'node:crypto'
import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { ownerId } from '../src/auth/authenticator.ts'
import { encrypt, payload, PushSender, readDevice, type PushMessage } from '../src/notify/push.ts'
import { Notifier } from '../src/notify/service.ts'
import type { NotificationData } from '../src/notify/types.ts'

const KEYS = { p256dh: 'BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4', auth: 'BTBZMqHH6r4Tts7J_aSIgg' }
const ENDPOINT = 'https://web.push.apple.com/abc'
const ME = ownerId('me')

describe('Web Push', () => {
  it('encrypts like the example of RFC 8291', () => {
    const body = encrypt(Buffer.from('When I grow up, I want to be a watermelon'), KEYS, Buffer.from('DGv6ra1nlYgDCS1FRnbzlw', 'base64url'), Buffer.from('yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw', 'base64url'))
    expect(body.toString('base64url')).toBe('DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A_yl95bQpu6cVPTpK4Mqgkf1CXztLVBSt2Ks3oZwbuwXPXLWyouBWLVWGNWQexSgSxsj_Qulcy4a-fN')
  })

  it('leaves no Approve on a message that lost its text', () => {
    const actions = [{ action: 'approve:a', title: 'Approve' }, { action: 'deny:a', title: 'Deny' }]
    expect(JSON.parse(payload({ title: 'Wren', body: 'x'.repeat(4000), actions }).toString())).toEqual({ title: 'Wren', actions: [actions[1]] })
  })

  it('takes only addresses of push services', () => {
    expect(readDevice({ endpoint: ENDPOINT, keys: KEYS, name: 'iPhone' }, 5000)).toMatchObject({ name: 'iPhone', added_at: 5 })
    for (const endpoint of ['http://web.push.apple.com/a', 'https://127.0.0.1/a', 'https://push.apple.com.evil.example/a', 'https://fcm.googleapis.com:8443/a', 'https://x@fcm.googleapis.com/a', 'nonsense']) expect(() => readDevice({ endpoint, keys: KEYS }, 0)).toThrow(/push service/u)
    expect(() => readDevice({ endpoint: ENDPOINT, keys: { ...KEYS, auth: 'short' } }, 0)).toThrow(/keys/u)
  })

  it('signs with a key that stays, and says when a browser is gone', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'agentry-push-'))
    const request = vi.fn(async (_url: string | URL | Request, _init?: RequestInit) => new Response(null, { status: 201 }))
    const device = readDevice({ endpoint: ENDPOINT, keys: KEYS }, 0)
    const sender = new PushSender(dir, 'mailto:admin@example.com', request)
    expect(await sender.send(device, { title: 'Hi' }, true)).toBe('sent')
    const headers = request.mock.calls[0]![1]!.headers as Record<string, string>
    const [, token, key] = /^vapid t=([^,]+), k=(.+)$/u.exec(headers['Authorization']!)!
    expect(JSON.parse(Buffer.from(token!.split('.')[1]!, 'base64url').toString())).toMatchObject({ aud: 'https://web.push.apple.com', sub: 'mailto:admin@example.com' })
    expect(key).toBe(await new PushSender(dir, 'mailto:admin@example.com').publicKey())
    request.mockResolvedValueOnce(new Response(null, { status: 410 }))
    expect(await sender.send(device, { title: 'Hi' }, true)).toBe('gone')
    request.mockResolvedValueOnce(new Response(null, { status: 403 }))
    await expect(sender.send(device, { title: 'Hi' }, true)).rejects.toThrow('403')
  })
})

describe('the Notifier with a browser', () => {
  const setup = () => {
    let data: NotificationData | undefined
    const pushed: PushMessage[] = []
    const send = vi.fn(async (_device: unknown, message: PushMessage): Promise<'sent' | 'gone'> => { pushed.push(message); return 'sent' })
    const telegram: string[] = []
    const notifier = new Notifier({
      store: () => ({ notifications: { get: async () => data, put: async (_owner: unknown, next: NotificationData) => { data = next } }, channelBindings: { list: async () => [{ id: 'b1', provider: 'telegram', platformUserId: '1' }] } }) as never,
      push: { publicKey: async () => 'key', send }, approvals: {} as never, ownsSession: async () => true, problemAction: async () => '', warn: () => undefined,
    })
    notifier.attach({ canSend: () => true, send: async (_binding, message) => { telegram.push(message.title); return undefined } })
    return { notifier, pushed, telegram, send }
  }
  const other = () => { const pair = createECDH('prime256v1'); return { p256dh: pair.generateKeys('base64url'), auth: KEYS.auth } }

  it('tells the browser too, an answer that is ready only there, and forgets a browser that is gone', async () => {
    const { notifier, pushed, telegram, send } = setup()
    await notifier.addDevice(ME, { endpoint: ENDPOINT, keys: KEYS, name: 'iPhone' })
    const settings = await notifier.addDevice(ME, { endpoint: ENDPOINT, keys: other(), name: 'iPhone' })
    expect(settings.devices.map(row => row.name)).toEqual(['iPhone'])
    expect(JSON.stringify(settings)).not.toContain(ENDPOINT)
    await notifier.notify(ME, { kind: 'needs_you', key: 'a', title: 'Wren has a question', detail: 'Which one?', buttons: [], link: '/bots/w' })
    await notifier.notify(ME, { kind: 'finished', key: 'b', title: 'Trip', buttons: [], link: '/c/1' })
    expect(pushed).toEqual([{ title: 'Wren has a question', body: 'Which one?', link: '/bots/w', tag: 'a' }, { title: 'Trip', link: '/c/1', tag: 'b' }])
    expect(telegram).toEqual(['Wren has a question'])
    send.mockResolvedValueOnce('gone')
    await notifier.notify(ME, { kind: 'problem', key: 'c', title: 'x', buttons: [] })
    expect((await notifier.settings(ME)).devices).toEqual([])
  })
})
