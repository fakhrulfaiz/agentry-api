import { last4, openSecret, sealSecret } from '../secrets/seal.ts'
import type { ChannelConfigStore } from './types.ts'

const VAULT_OWNER = 'agentry-global-channel-config'

export interface ChannelConfigStatus {
  provider: string
  configured: boolean
  last4: string | null
  updated_at: number | null
}

/** Encrypts deployment-wide adapter options before they enter Postgres. */
export class ChannelConfigVault {
  constructor(private readonly key: string | undefined, private readonly store: () => ChannelConfigStore) {}

  get enabled(): boolean { return Boolean(this.key) }

  async list(): Promise<ChannelConfigStatus[]> {
    return (await this.store().list()).map(row => ({ provider: row.provider, configured: true, last4: row.last4, updated_at: Math.floor(row.updatedAt.getTime() / 1000) }))
  }

  async get(provider: string): Promise<Record<string, unknown> | undefined> {
    if (!this.key) return undefined
    const row = await this.store().get(provider)
    if (!row) return undefined
    const text = openSecret(this.key, VAULT_OWNER, provider, row.sealed)
    const value: unknown = JSON.parse(text)
    if (value === null || typeof value !== 'object' || Array.isArray(value)) throw new Error(`agents-api: saved channel config for ${provider} is invalid`)
    return value as Record<string, unknown>
  }

  async set(provider: string, options: Record<string, unknown>, updatedBy: string): Promise<ChannelConfigStatus> {
    if (!this.key) throw new Error('channel config storage is disabled; set AGENTRY_SECRETS_KEY')
    const serialized = JSON.stringify(options)
    const secret = Object.entries(options).find(([key, value]) => /token|secret|key|password/i.test(key) && typeof value === 'string')?.[1]
    const row = await this.store().put({
      provider,
      sealed: sealSecret(this.key, VAULT_OWNER, provider, serialized),
      last4: typeof secret === 'string' && secret.length ? last4(secret) : null,
      updatedBy,
      updatedAt: new Date(),
    })
    return { provider, configured: true, last4: row.last4, updated_at: Math.floor(row.updatedAt.getTime() / 1000) }
  }

  async restore(provider: string, options: Record<string, unknown> | undefined, updatedBy: string): Promise<void> {
    if (options === undefined) await this.store().delete(provider)
    else await this.set(provider, options, updatedBy)
  }

  async delete(provider: string): Promise<boolean> {
    if (!this.key) throw new Error('channel config storage is disabled; set AGENTRY_SECRETS_KEY')
    return this.store().delete(provider)
  }
}
