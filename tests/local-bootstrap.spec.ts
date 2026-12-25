import type { IncomingMessage } from 'node:http'
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { createApiKeyAuthenticator } from '../src/auth/api-keys.ts'
import { ensureLocalKey, LOCAL_KEY_FILE, LOCAL_OWNER } from '../src/local/bootstrap.ts'
import { Config } from '../src/index.ts'

const topKeys = (text: string): string[] => [...text.matchAll(/^ {8}([a-zA-Z]+):/gm)].map(match => match[1]!)
const localKeys = (text: string): string[] => [...text.matchAll(/^ {4}([a-zA-Z]+):/gm)].map(match => match[1]!)

let dir: string
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'agentry-local-')) })
afterEach(() => { rmSync(dir, { recursive: true, force: true }) })

const request = (bearer?: string): IncomingMessage => ({ headers: bearer === undefined ? {} : { authorization: `Bearer ${bearer}` } }) as IncomingMessage

describe('ensureLocalKey', () => {
  it('creates the key once and returns the same one after', () => {
    const first = ensureLocalKey(join(dir, 'data'))
    expect(first.created).toBe(true)
    const second = ensureLocalKey(join(dir, 'data'))
    expect(second.created).toBe(false)
    expect(second.key).toBe(first.key)
    expect(second.hash).toBe(first.hash)
  })

  it('the key file is mode 0600 in a 0700 directory', () => {
    ensureLocalKey(join(dir, 'data'))
    expect(statSync(join(dir, 'data', LOCAL_KEY_FILE)).mode & 0o777).toBe(0o600)
    expect(statSync(join(dir, 'data')).mode & 0o777).toBe(0o700)
  })

  it('a malformed key file is replaced', () => {
    ensureLocalKey(dir)
    const file = join(dir, LOCAL_KEY_FILE)
    rmSync(file)
    writeFileSync(file, 'junk')
    const again = ensureLocalKey(dir)
    expect(again.created).toBe(true)
    expect(readFileSync(file, 'utf8').trim()).toBe(again.key)
  })

  it('the hash verifies with the apiKeys authenticator and the owner is local; a wrong or missing key gets 401', async () => {
    const { key, hash } = ensureLocalKey(dir)
    const auth = createApiKeyAuthenticator([{ name: 'local', owner: LOCAL_OWNER, roles: ['agentry-user', 'agentry-admin'], hash }])
    const ok = await auth.authenticate(request(key))
    expect(ok.ok && ok.principal.owner).toBe(LOCAL_OWNER)
    expect(await auth.authenticate(request('agk_wrong'))).toMatchObject({ ok: false, status: 401 })
    expect(await auth.authenticate(request())).toMatchObject({ ok: false, status: 401 })
  })

  it('the generated hash is accepted by the apiKeys config', () => {
    const { hash } = ensureLocalKey(dir)
    const config = Config({ workspaces: '/w', database: { file: '/a.db' }, auth: { mode: 'apiKeys', apiKeys: [{ name: 'local', owner: LOCAL_OWNER, roles: ['agentry-user', 'agentry-admin'], hash }] } })
    expect(config.database).toEqual({ file: '/a.db' })
  })
})

describe('local profile patch', () => {
  it('repeats every top-level config key of the base patch (an id-targeted patch replaces the whole config)', () => {
    const base = readFileSync(new URL('../cordis.patch.yml', import.meta.url), 'utf8')
    const local = readFileSync(new URL('../profiles/local.patch.yml', import.meta.url), 'utf8')
    const baseKeys = new Set(topKeys(base.slice(base.indexOf('id: agents-api'), base.indexOf('# Office skills'))))
    const keys = new Set(localKeys(local.slice(local.indexOf('id: agents-api'), local.indexOf('id: mcp-composio'))))
    // The base patch lists `database.url` and `channels.adapters.telegram` from the environment; the local one has none of those.
    expect([...baseKeys].filter(key => !keys.has(key) && key !== 'features')).toEqual([])
    expect(local).not.toMatch(/devKey|keycloak/)
    expect(local).toMatch(/id: mcp-composio\n\s+disabled: true/)
  })

  it('mounts DSH\'s cua-driver adapter only on Linux with the shipped driver, and starts computer use off', () => {
    const local = readFileSync(new URL('../profiles/local.patch.yml', import.meta.url), 'utf8')
    const disabled = (id: string): string => new RegExp(`id: ${id}\\n\\s+(?:name: [^\\n]+\\n\\s+inject: [^\\n]+\\n\\s+)?disabled: !!js "([^"]+)"`).exec(local)![1]!
    const evaluate = (expression: string, platform: string, driver?: string): boolean =>
      new Function('process', `return ${expression}`)({ platform, env: driver === undefined ? {} : { AGENTRY_CUA_DRIVER: driver } }) as boolean
    const adapter = disabled('cua-driver-adapter')
    expect(evaluate(adapter, 'linux', '/app/cua/cua-driver')).toBe(false)
    expect(evaluate(adapter, 'linux')).toBe(true)
    expect(evaluate(adapter, 'win32', '/app/cua/cua-driver')).toBe(true)
    expect(evaluate(adapter, 'darwin')).toBe(true)
    // The bundle's own entry stays off on Linux without the driver, and on for DSH's providers on Windows and macOS.
    const entry = disabled('ui-cua')
    expect(evaluate(entry, 'linux')).toBe(true)
    expect(evaluate(entry, 'linux', '/x')).toBe(false)
    expect(evaluate(entry, 'win32')).toBe(false)
    expect(evaluate(entry, 'darwin')).toBe(false)
    expect(local).toMatch(/id: ui-cua[\s\S]*?config:\n\s+enabled: false/)
    expect(local).toContain("name: '@deepseek-ai/dsh-experimental-computer-use-cua-driver-mcp'")
  })
})
