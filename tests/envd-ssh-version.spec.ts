import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { EXPECTED_HELPER_VERSION } from '../src/sandbox/remote/envd-ssh.ts'

describe('sandbox helper version', () => {
  it('is the DSH pin, so a helper image at a version nobody tried is refused with a clear message', () => {
    const pin = readFileSync(new URL('../dsh.pin', import.meta.url), 'utf8').trim()
    expect(`dsh-v${EXPECTED_HELPER_VERSION}`).toBe(pin)
  })
})
