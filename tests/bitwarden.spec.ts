/** Bitwarden as a Vault source, against a fake `bw` program (a node script). Values are fake. */
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { ownerId } from '../src/auth/authenticator.ts'
import { Bitwarden } from '../src/secrets/bitwarden.ts'
import { OwnerSecrets } from '../src/secrets/owner-secrets.ts'
import { Vault } from '../src/secrets/vault.ts'
import { MemoryStore } from './support/memory-store.ts'

const A = ownerId('owner-a')
const roots: string[] = []
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }) })

const ITEMS = [
  { id: 'item-1', type: 1, name: 'GitHub', login: { username: 'octo', password: 'fake-item-password', uris: [{ uri: 'https://github.com/login' }], totp: null }, fields: [{ name: 'api_key', value: 'fake-custom-value' }] },
  { id: 'item-2', type: 2, name: 'Wifi note', notes: 'fake-note-text' },
]

/** A node script that behaves like `bw` for one fake account. */
function fakeBw(root: string): { bin: string; items: string; log: string } {
  const items = join(root, 'items.json')
  const log = join(root, 'calls.log')
  writeFileSync(items, JSON.stringify(ITEMS))
  const bin = join(root, 'bw')
  writeFileSync(bin, `#!/usr/bin/env node
const fs = require('node:fs'), path = require('node:path')
const args = process.argv.slice(2), env = process.env
fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify(args) + '\\n')
const [cmd, sub] = args
if (cmd === '--version') { console.log('2026.1.0'); process.exit(0) }
const dir = env.BITWARDENCLI_APPDATA_DIR; fs.mkdirSync(dir, { recursive: true })
const state = path.join(dir, 'state')
const fail = (text) => { process.stderr.write(text + '\\n'); process.exit(1) }
if (cmd === 'config') { fs.writeFileSync(path.join(dir, 'server'), args[2]); process.exit(0) }
if (cmd === 'logout') { if (!fs.existsSync(state)) fail('You are not logged in.'); fs.rmSync(state); process.exit(0) }
if (cmd === 'login') {
  if (env.BW_CLIENTID !== 'user.fake-client' || env.BW_CLIENTSECRET !== 'fake-secret') fail('client_id or client_secret is incorrect. Try again.')
  fs.writeFileSync(state, '1'); console.log('You are logged in!'); process.exit(0)
}
if (cmd === 'unlock') {
  if (!fs.existsSync(state)) fail('You are not logged in.')
  if (env.BW_PASSWORD !== 'fake-master-pw') fail('Invalid master password.')
  process.stdout.write('fake-session-key'); process.exit(0)
}
if (env.BW_SESSION !== 'fake-session-key') fail('Vault is locked.')
const items = JSON.parse(fs.readFileSync(${JSON.stringify(items)}, 'utf8'))
if (cmd === 'sync') { console.log('Syncing complete.'); process.exit(0) }
if (cmd === 'list') { console.log(JSON.stringify(items)); process.exit(0) }
if (cmd === 'get' && sub === 'item') { const item = items.find(i => i.id === args[2]); if (!item) fail('Not found.'); console.log(JSON.stringify(item)); process.exit(0) }
fail('unknown command')
`)
  chmodSync(bin, 0o755)
  return { bin, items, log }
}

async function setup() {
  const root = mkdtempSync(join(tmpdir(), 'agentry-bw-'))
  roots.push(root)
  const fake = fakeBw(root)
  const store = new MemoryStore()
  await store.ensureOwner(A)
  const secrets = new OwnerSecrets({ key: 'k'.repeat(48), store: () => store, warn: () => undefined })
  const clock = { t: 1_000_000 }
  const bitwarden = new Bitwarden({ secrets, dir: join(root, 'bitwarden'), bin: fake.bin, now: () => clock.t })
  const vault = new Vault(secrets, async (_owner, id) => id === 'agent-1', bitwarden)
  const connect = (over: Record<string, string> = {}) => bitwarden.connect(A, { server_url: 'https://vault.example.com/', client_id: 'user.fake-client', client_secret: 'fake-secret', master_password: 'fake-master-pw', ...over })
  return { fake, bitwarden, vault, clock, connect, secrets }
}

describe('Bitwarden source', () => {
  it('connects, lists names only, and keeps secrets out of argv', async () => {
    const { bitwarden, connect, fake } = await setup()
    expect(await bitwarden.status(A)).toMatchObject({ connected: false, cli: true })
    const status = await connect()
    expect(status).toMatchObject({ kind: 'bitwarden', connected: true, server: 'https://vault.example.com', items: 2, last_error: null, cli: true })
    const items = await bitwarden.items(A)
    expect(items).toEqual([
      { id: 'item-1', name: 'GitHub', type: 'login', site: 'github.com', username: 'octo', fields: ['password', 'username', 'api_key'] },
      { id: 'item-2', name: 'Wifi note', type: 'note', fields: ['notes'] },
    ])
    expect(await bitwarden.items(A, 'wifi')).toHaveLength(1)
    const text = JSON.stringify(items)
    for (const value of ['fake-item-password', 'fake-custom-value', 'fake-note-text']) expect(text).not.toContain(value)
    const argv = readFileSync(fake.log, 'utf8')
    for (const value of ['fake-secret', 'fake-master-pw', 'fake-session-key']) expect(argv).not.toContain(value)
  })

  it('refuses a wrong master password or API key with plain codes and keeps nothing', async () => {
    const { bitwarden, connect } = await setup()
    await expect(connect({ master_password: 'wrong-master-pw' })).rejects.toMatchObject({ code: 'bitwarden_password', status: 400 })
    await expect(connect({ client_secret: 'wrong-secret' })).rejects.toMatchObject({ code: 'bitwarden_api_key' })
    await expect(connect({ server_url: 'http://example.com' })).rejects.toMatchObject({ code: 'bitwarden_server' })
    expect((await bitwarden.status(A)).connected).toBe(false)
  })

  it('links a secret, resolves it through granted, and drops it when the item is gone or Bitwarden is disconnected', async () => {
    const { vault, bitwarden, connect, fake, clock } = await setup()
    await expect(vault.put(A, 'GH_PASS', { source: { kind: 'bitwarden', item_id: 'item-1', field: 'password' } })).rejects.toMatchObject({ code: 'bitwarden_not_connected' })
    await connect()
    await expect(vault.put(A, 'GH_PASS', { source: { kind: 'bitwarden', item_id: 'item-9', field: 'password' } })).rejects.toMatchObject({ code: 'invalid_source' })
    await expect(vault.put(A, 'GH_PASS', { source: { kind: 'bitwarden', item_id: 'item-1', field: 'nope' } })).rejects.toMatchObject({ code: 'invalid_source' })
    const info = await vault.put(A, 'GH_PASS', { source: { kind: 'bitwarden', item_id: 'item-1', field: 'password' }, agents: ['agent-1'] })
    expect(info).toMatchObject({ name: 'GH_PASS', source: 'bitwarden', last4: '', source_ref: { item_id: 'item-1', field: 'password' } })
    await vault.put(A, 'GH_KEY', { source: { kind: 'bitwarden', item_id: 'item-1', field: 'api_key' }, agents: ['agent-1'] })
    const login = await vault.put(A, 'GH_LOGIN', { kind: 'login', source: { kind: 'bitwarden', item_id: 'item-1', field: 'password' }, agents: ['agent-1'] })
    expect(login).toMatchObject({ kind: 'login', site: 'github.com', username: 'octo', source: 'bitwarden' })
    expect(JSON.stringify(await vault.list(A))).not.toContain('fake-item-password')
    // Changing only the note keeps the link.
    await vault.put(A, 'GH_PASS', { note: 'github' })
    const granted = await vault.granted(A, 'agent-1')
    expect(granted.find(s => s.name === 'GH_PASS')).toMatchObject({ value: 'fake-item-password', note: 'github' })
    expect(granted.find(s => s.name === 'GH_KEY')?.value).toBe('fake-custom-value')
    expect(granted.find(s => s.name === 'GH_LOGIN')).toMatchObject({ value: 'fake-item-password', login: { site: 'github.com', username: 'octo' } })
    expect(await vault.granted(A, 'agent-2')).toEqual([])
    // The item disappears from Bitwarden: the secret is left out and the source records why.
    writeFileSync(fake.items, JSON.stringify(ITEMS.slice(1)))
    clock.t += 5 * 60_000
    expect((await vault.granted(A, 'agent-1')).map(s => s.name)).toEqual([])
    expect((await bitwarden.status(A)).last_error).toMatch(/missing/)
    // Disconnect: nothing resolves, the linked secrets stay listed.
    writeFileSync(fake.items, JSON.stringify(ITEMS))
    await bitwarden.disconnect(A)
    expect((await bitwarden.status(A)).connected).toBe(false)
    expect(await vault.granted(A, 'agent-1')).toEqual([])
    expect((await vault.list(A)).map(s => s.source)).toEqual(['bitwarden', 'bitwarden', 'bitwarden'])
  })

  it('answers 501 for a missing bw program', async () => {
    const { secrets } = await setup()
    const bitwarden = new Bitwarden({ secrets, dir: join(tmpdir(), 'agentry-bw-none'), bin: '/nonexistent/bw' })
    expect((await bitwarden.status(A)).cli).toBe(false)
    await expect(bitwarden.connect(A, { server_url: 'https://vault.example.com', client_id: 'user.fake-client', client_secret: 'fake-secret', master_password: 'fake-master-pw' })).rejects.toMatchObject({ code: 'bitwarden_cli_missing', status: 501 })
  })
})
