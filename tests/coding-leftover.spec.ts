/**
 * A Codex sign-in file left in a sandbox by a run that ended hard is collected at the next connection (when no run holds
 * the sandbox): the newer copy is kept, the file removed. The shell is a real `sh` over a throwaway home.
 */
import { execFile } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { setCodingHost } from '../src/coding/host.ts'
import { collectLeftover, type SandboxShell } from '../src/coding/leftover.ts'
import { release, reserve, SandboxBusyError } from '../src/coding/run.ts'
import { hostWith } from './support/coding-host.ts'

const auth = (lastRefresh: string, access: string): string => JSON.stringify({ last_refresh: lastRefresh, tokens: { access_token: access, refresh_token: 'r', account_id: 'x' } })
const STORED = auth('2026-12-12T10:00:00Z', 'stored')

let home: string
let file: string
let saved: string[]
const warn = vi.fn()

const shell: SandboxShell = (script, env) => new Promise((resolve) => {
  execFile('/bin/sh', ['-c', script], { env: { ...process.env, ...env, HOME: home } }, (error, stdout) => {
    resolve({ code: error === null ? 0 : typeof error.code === 'number' ? error.code : null, out: stdout })
  })
})

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'leftover-'))
  file = join(home, '.agentry', 'codex', 'auth.json')
  mkdirSync(join(home, '.agentry', 'codex'), { recursive: true })
  saved = []
  setCodingHost(hostWith({ tools: ['claude-code', 'codex'], credential: async () => STORED, saveCredential: async (_o, _t, value) => { saved.push(value) } }))
})
afterEach(() => { setCodingHost(undefined); release('sbx_1') })

describe('a leftover sign-in file', () => {
  it('is kept when newer than the stored one, and removed', async () => {
    const refreshed = auth('2026-12-12T12:00:00Z', 'refreshed')
    writeFileSync(file, refreshed)
    await collectLeftover({ owner: 'o1', sandboxId: 'sbx_1', shell, warn })
    expect(saved).toEqual([refreshed])
    expect(existsSync(file)).toBe(false)
    expect(() => reserve('sbx_1', { tool: 'codex' })).not.toThrow()
  })

  it('is only removed when older, so the stored sign-in is not overwritten by a used one', async () => {
    writeFileSync(file, auth('2026-12-12T08:00:00Z', 'older'))
    await collectLeftover({ owner: 'o1', sandboxId: 'sbx_1', shell, warn })
    expect(saved).toEqual([])
    expect(existsSync(file)).toBe(false)
  })

  it('is left alone while a run holds the sandbox', async () => {
    writeFileSync(file, auth('2026-12-12T12:00:00Z', 'refreshed'))
    reserve('sbx_1', { tool: 'claude-code' })
    await collectLeftover({ owner: 'o1', sandboxId: 'sbx_1', shell, warn })
    expect(saved).toEqual([])
    expect(existsSync(file)).toBe(true)
    expect(() => reserve('sbx_1', { tool: 'codex' })).toThrow(SandboxBusyError)
  })

  it('does nothing when there is no file, and nothing for a tool the server does not offer', async () => {
    await collectLeftover({ owner: 'o1', sandboxId: 'sbx_1', shell, warn })
    expect(saved).toEqual([])
    setCodingHost(hostWith({ tools: ['claude-code'], credential: async () => STORED, saveCredential: async (_o, _t, value) => { saved.push(value) } }))
    writeFileSync(file, auth('2026-12-12T12:00:00Z', 'x'))
    await collectLeftover({ owner: 'o1', sandboxId: 'sbx_1', shell, warn })
    expect(existsSync(file)).toBe(true)
  })

  it('a sandbox that cannot be reached is a warning, not a failure, and frees the sandbox', async () => {
    await collectLeftover({ owner: 'o1', sandboxId: 'sbx_1', shell: async () => { throw new Error('envd is down') }, warn })
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('could not collect'))
    expect(() => reserve('sbx_1', { tool: 'codex' })).not.toThrow()
  })
})
