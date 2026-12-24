/**
 * The owner's add-ons. Switching one on puts its chat servers into the MCP server registry, so agents
 * and bots use them like any other server; switching it off keeps those entries (and who uses them)
 * but no chat mounts them, and removing it takes them away.
 */

import { randomUUID } from 'node:crypto'
import type { OwnerId } from '../auth/authenticator.ts'
import { OwnerLock } from '../kanban/lock.ts'
import { agentsUsing, createServer, detachServer, listServers } from '../mcp-servers.ts'
import type { Store } from '../store/store.ts'
import { addonAddress, AddonError, readManifest, type AddonConnection } from './client.ts'
import type { AddonManifest, AddonRecord } from './types.ts'

export const ADDON_LIMIT = 20
/** How old a list of nodes and choices may be when it is asked for. */
const FRESH_SECONDS = 20

const now = (): number => Math.floor(Date.now() / 1000)
const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error))

export interface AddonDeps {
  store: () => Store
  reservedLabels: () => readonly string[]
  /** Live setups of agents that use a changed server are made again at their next start. */
  evict: (agents: readonly { id: string }[]) => Promise<void>
}

export type AddonWire = Omit<AddonRecord, 'key'> & { open_url: string | null }

export function addonWire({ key: _key, ...record }: AddonRecord): AddonWire {
  const { open } = record.manifest
  return { ...record, open_url: open === null ? null : open.startsWith('/') ? `${record.address}${open}` : open }
}

export class Addons {
  private readonly lock = new OwnerLock()

  constructor(private readonly deps: AddonDeps) {}

  async list(owner: OwnerId): Promise<AddonRecord[]> {
    return (await this.deps.store().addons.list(owner, { limit: ADDON_LIMIT * 2, order: 'asc' })).data
  }

  /** The owner's add-ons, each asked again when what it said is old. One that is away keeps what it said last. */
  async fresh(owner: OwnerId): Promise<AddonRecord[]> {
    return Promise.all((await this.list(owner)).map(record => (record.enabled && now() - record.last_check.at >= FRESH_SECONDS ? this.check(owner, record.id).then(found => found ?? record) : record)))
  }

  async add(owner: OwnerId, given: { address: unknown; key: unknown }): Promise<AddonRecord> {
    const connection = { address: addonAddress(given.address), key: keyOf(given.key) }
    const manifest = await readManifest(connection)
    return this.lock.run(owner, async () => {
      const others = await this.list(owner)
      if (others.some(one => one.address === connection.address)) throw new AddonError(`${manifest.name} is there already`)
      if (others.length >= ADDON_LIMIT) throw new AddonError(`At most ${String(ADDON_LIMIT)} add-ons`)
      const at = now()
      const record: AddonRecord = { id: `addon_${randomUUID().replaceAll('-', '')}`, object: 'agent.addon', ...connection, enabled: true, manifest, servers: {}, last_check: { ok: true, error: null, at }, created_at: at, updated_at: at }
      await this.deps.store().addons.create(owner, record)
      return this.settle(owner, record)
    })
  }

  /** Switches it on or off, or gives it another address or key. */
  async update(owner: OwnerId, id: string, given: { enabled?: unknown; address?: unknown; key?: unknown }): Promise<AddonRecord | undefined> {
    const existing = await this.deps.store().addons.get(owner, id)
    if (existing === undefined) return undefined
    const connection: AddonConnection = { address: given.address === undefined ? existing.address : addonAddress(given.address), key: given.key === undefined ? existing.key : keyOf(given.key) }
    const enabled = given.enabled === undefined ? existing.enabled : given.enabled === true
    // Another address or key has to work before it takes the place of the one that did.
    const moved = connection.address !== existing.address || connection.key !== existing.key
    const manifest = moved ? await readManifest(connection) : existing.manifest
    return this.lock.run(owner, async () => {
      const current = await this.deps.store().addons.get(owner, id)
      if (current === undefined) return undefined
      return this.settle(owner, { ...current, ...connection, enabled, manifest, ...(moved ? { last_check: { ok: true, error: null, at: now() } } : {}) })
    })
  }

  /** Asks the add-on again what it has. */
  async check(owner: OwnerId, id: string): Promise<AddonRecord | undefined> {
    const existing = await this.deps.store().addons.get(owner, id)
    if (existing === undefined) return undefined
    let manifest: AddonManifest | undefined
    let error: string | null = null
    try {
      manifest = await readManifest(existing)
    } catch (problem: unknown) {
      error = messageOf(problem)
    }
    return this.lock.run(owner, async () => {
      const current = await this.deps.store().addons.get(owner, id)
      // Changed or removed while it was asked: this answer is about the old one.
      if (current === undefined || current.address !== existing.address || current.key !== existing.key) return current
      return this.settle(owner, { ...current, manifest: manifest ?? current.manifest, last_check: { ok: manifest !== undefined, error, at: now() } })
    })
  }

  async remove(owner: OwnerId, id: string): Promise<boolean> {
    return this.lock.run(owner, async () => {
      const store = this.deps.store()
      const record = await store.addons.get(owner, id)
      if (record === undefined) return false
      for (const server of Object.values(record.servers)) await this.drop(owner, server)
      await store.addons.delete(owner, id)
      return true
    })
  }

  private async drop(owner: OwnerId, server: string): Promise<void> {
    const users = await detachServer(this.deps.store(), owner, server)
    await this.deps.store().mcpServers.delete(owner, server)
    await this.deps.evict(users)
  }

  /** Makes the registry entries follow the add-on, and stores it. Call only while holding the owner's lock. */
  private async settle(owner: OwnerId, record: AddonRecord): Promise<AddonRecord> {
    const store = this.deps.store()
    const servers: Record<string, string> = {}
    const there = new Map((await listServers(store, owner)).map(server => [server.id, server]))
    for (const { label, title, path } of record.manifest.servers) {
      const transport = { type: 'http' as const, server_url: `${record.address}${path}`, headers: { Authorization: `Bearer ${record.key}` } }
      const known = there.get(record.servers[label] ?? '')
      if (known === undefined) {
        if (!record.enabled) continue
        const taken = new Set([...there.values()].map(server => server.server_label))
        const free = [label, ...Array.from({ length: 9 }, (_, index) => `${label}-${String(index + 2)}`)].find(name => !taken.has(name)) ?? label
        const made = await createServer(store, owner, { server_label: free, description: title || null, transport }, this.deps.reservedLabels())
        servers[label] = made.id
        there.set(made.id, made)
        await store.mcpServers.update(owner, made.id, { ...made, addon_id: record.id })
        continue
      }
      servers[label] = known.id
      const off = !record.enabled
      if (JSON.stringify(known.transport) === JSON.stringify(transport) && (known.off === true) === off) continue
      const { off: _off, ...rest } = known
      await store.mcpServers.update(owner, known.id, { ...rest, transport, addon_id: record.id, ...(off ? { off: true as const } : {}), updated_at: now() })
      await this.deps.evict(await agentsUsing(store, owner, known.id))
    }
    for (const [label, id] of Object.entries(record.servers)) if (servers[label] === undefined && there.has(id)) await this.drop(owner, id)
    const next = { ...record, servers, updated_at: now() }
    return await store.addons.update(owner, record.id, next) ?? next
  }
}

function keyOf(given: unknown): string {
  const key = typeof given === 'string' ? given.trim() : ''
  if (key === '' || key.length > 1000 || !/^[\x21-\x7e]+$/u.test(key)) throw new AddonError('Paste the key that the add-on gave you')
  return key
}
