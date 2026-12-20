import { mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { DeviceKeys } from '../src/devices/devices.ts'

const request = (token: string) => ({ headers: { authorization: `Bearer ${token}` } }) as never

describe('paired computers', () => {
  it('a code works once and the key it gives is accepted until it is signed out', async () => {
    const keys = new DeviceKeys({ dir: mkdtempSync(join(tmpdir(), 'dev-')), owner: 'local' })
    const { code } = keys.createCode()
    const first = keys.redeem(code.toLowerCase(), 'Work laptop')
    expect(first.ok).toBe(true)
    if (!first.ok) return
    expect(await keys.authenticator().authenticate(request(first.key))).toMatchObject({ ok: true })
    expect(keys.redeem(code, 'again')).toEqual({ ok: false, reason: 'invalid_code' })
    expect(keys.list()).toMatchObject([{ name: 'Work laptop' }])
    expect(JSON.stringify(keys.list())).not.toContain('sha256')
    expect(keys.revoke(first.id)).toBe(true)
    expect(await keys.authenticator().authenticate(request(first.key))).toMatchObject({ ok: false })
  })

  it('keeps only a hash on disk and a code ends after ten minutes', () => {
    const dir = mkdtempSync(join(tmpdir(), 'dev-'))
    let now = 1_000_000
    const keys = new DeviceKeys({ dir, owner: 'local', now: () => now })
    const old = keys.createCode().code
    now += 10 * 60_000 + 1
    expect(keys.redeem(old, 'x')).toEqual({ ok: false, reason: 'invalid_code' })
    const fresh = keys.createCode().code
    const made = keys.redeem(fresh, 'x')
    expect(made.ok).toBe(true)
    if (made.ok) expect(readFileSync(join(dir, 'devices.json'), 'utf8')).not.toContain(made.key)
  })

  it('five wrong codes in a minute stop further tries, even a right one', () => {
    const keys = new DeviceKeys({ dir: mkdtempSync(join(tmpdir(), 'dev-')), owner: 'local' })
    const { code } = keys.createCode()
    for (let i = 0; i < 5; i += 1) expect(keys.redeem('WRONGWRONG12', 'x')).toEqual({ ok: false, reason: 'invalid_code' })
    expect(keys.redeem(code, 'x')).toEqual({ ok: false, reason: 'rate_limited' })
  })
})
