import type { IncomingMessage, ServerResponse } from 'node:http'
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { worksWithoutWebhook, type ChannelHealth, type ResolvedChannelsConfig } from '../channels/config.ts'
import { CHANNEL_ADAPTERS, channelAdapter } from '../channels/catalog.ts'
import { builtinAgent } from '../builtin-agents.ts'
import { getAdapter } from 'chat/adapters'
import type { OwnerId, Principal } from '../auth/authenticator.ts'
import { badRequest, json, notFound, readBody, routeParam } from '../http.ts'
import type { GatewayHost } from './host.ts'
import type { ChannelConfigVault } from '../channels/vault.ts'

export class ChannelRoutes {
  constructor(
    private readonly host: Pick<GatewayHost, 'store'>,
    private readonly config: ResolvedChannelsConfig,
    private readonly vault: ChannelConfigVault,
    private readonly onConfigChanged: () => Promise<void> = async () => undefined,
    private readonly health: () => ChannelHealth = () => ({ state: 'off' }),
    private readonly publicWebhooks = true,
  ) {}

  async catalog(): Promise<unknown[]> {
    const saved = new Set((await this.vault.list()).map(item => item.provider))
    const health = this.health()
    return CHANNEL_ADAPTERS.map(adapter => {
      const enabled = saved.has(adapter.id) || (this.config.enabled && this.config.adapters[adapter.id]?.enabled === true)
      const sdk = getAdapter(adapter.id)
      const env = sdk?.env
      const rawGroups = [...(env?.required ?? []), ...(env?.optional ?? []), ...(env?.credentialModes ?? []).flatMap(group => group.vars)]
      const keys = rawGroups.map(field => field.key)
      const prefix = commonEnvPrefix(keys)
      const field = (item: { key: string; description: string; secret?: boolean }) => {
        const suffix = prefix && item.key.startsWith(prefix) ? item.key.slice(prefix.length) : item.key
        return { key: item.key, option: adapterOption(adapter.id, suffix), description: item.description, secret: item.secret === true, value_type: fieldValueType(item) }
      }
      return {
        id: adapter.id, name: adapter.name, category: adapter.category,
        can_receive_messages: adapter.canReceiveMessages, can_reply: adapter.canReply,
        setup_url: adapter.setupUrl,
        configured: saved.has(adapter.id) || this.config.adapters[adapter.id] !== undefined,
        enabled,
        ...(this.publicWebhooks || adapter.id === 'telegram' ? {} : { available: false }),
        state: enabled ? health.state : 'off',
        ...(enabled && health.error !== undefined ? { error: health.error } : {}),
        ...(env ? { setup: {
          required: (env.required ?? []).map(field),
          credential_modes: (env.credentialModes ?? []).map(group => ({ label: group.label, fields: group.vars.map(field) })),
          optional: (env.optional ?? []).map(field),
          config: env.config ?? [],
          notes: env.notes,
        } } : {}),
      }
    })
  }

  async configStatus(): Promise<unknown> {
    return { object: 'list', secrets_enabled: this.vault.enabled, data: await this.vault.list() }
  }

  async saveConfig(req: IncomingMessage, res: ServerResponse, provider: string, principal: Principal): Promise<void> {
    if (!this.requireAdmin(res, principal)) return
    const adapter = channelAdapter(provider)
    if (!adapter) { notFound(res, 'Channel adapter not found'); return }
    if (!this.vault.enabled) { json(res, 501, { error: { type: 'server_error', code: 'secrets_disabled', message: 'Ask the administrator to set AGENTRY_SECRETS_KEY before saving channel credentials.' } }); return }
    const body = await readBody(req)
    const raw = body['options']
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) { badRequest(res, 'options must be an object'); return }
    let serialized: string
    try { serialized = JSON.stringify(raw) } catch { badRequest(res, 'options must be JSON serializable'); return }
    if (serialized.length > 16_384) { badRequest(res, 'Channel settings are too large'); return }
    const options = raw as Record<string, unknown>
    if (Object.keys(options).length === 0 || Object.values(options).some(value => value === null || (typeof value !== 'string' && typeof value !== 'number' && typeof value !== 'boolean' && typeof value !== 'object'))) {
      badRequest(res, 'Enter the adapter options as a JSON object'); return
    }
    const webhookPath = options['webhookPath']
    if (webhookPath !== undefined && (typeof webhookPath !== 'string' || !webhookPath.startsWith(`/channels/${provider}`) || !/^\/channels\/[a-z0-9_-]+(?:\/[a-z0-9_-]+)*$/u.test(webhookPath))) {
      badRequest(res, 'webhookPath must be a safe path under /channels/{provider}'); return
    }
    if (provider === 'telegram') {
      if (!isNonEmptyString(options['botToken'])) { badRequest(res, 'Telegram requires botToken'); return }
      if (options['mode'] !== undefined && !['auto', 'polling', 'webhook'].includes(String(options['mode']))) { badRequest(res, 'Telegram mode must be auto, polling, or webhook'); return }
      if (!this.publicWebhooks) {
        if (options['mode'] === 'webhook') { badRequest(res, 'This install has no public address, so Telegram can only use polling'); return }
        options['mode'] = 'polling'
      }
      if (options['mode'] === 'webhook' && !isNonEmptyString(options['secretToken'])) { badRequest(res, 'Telegram webhook mode requires secretToken'); return }
    }
    if (!this.publicWebhooks && !worksWithoutWebhook(provider, options)) { badRequest(res, 'This install has no public address; only Telegram (polling) is available'); return }
    const previous = await this.vault.get(provider)
    await this.vault.set(provider, options, principal.owner)
    try {
      await this.onConfigChanged()
    } catch (error) {
      await this.vault.restore(provider, previous, principal.owner)
      await this.onConfigChanged().catch(() => undefined)
      throw error
    }
    json(res, 200, { object: 'channel.config', provider, configured: true, enabled: true })
  }

  async deleteConfig(res: ServerResponse, provider: string, principal: Principal): Promise<void> {
    if (!this.requireAdmin(res, principal)) return
    if (!channelAdapter(provider)) { notFound(res, 'Channel adapter not found'); return }
    if (!this.vault.enabled) { json(res, 501, { error: { type: 'server_error', code: 'secrets_disabled', message: 'Channel credential storage is unavailable.' } }); return }
    const previous = await this.vault.get(provider)
    await this.vault.delete(provider)
    try {
      await this.onConfigChanged()
    } catch (error) {
      await this.vault.restore(provider, previous, principal.owner)
      await this.onConfigChanged().catch(() => undefined)
      throw error
    }
    json(res, 200, { object: 'channel.config.deleted', provider, deleted: true })
  }

  private requireAdmin(res: ServerResponse, principal: Principal): boolean {
    if (principal.roles.has('agentry-admin')) return true
    json(res, 403, { error: { type: 'permission_error', code: 'admin_required', message: 'An Agentry admin role is required to configure channel adapters.' } })
    return false
  }

  async list(res: ServerResponse, owner: OwnerId): Promise<void> {
    const rows = await this.host.store.channelBindings.list(owner)
    json(res, 200, { object: 'list', data: rows.map(row => ({ id: row.id, provider: row.provider, platform_user_id: row.platformUserId, agent_id: row.agentId, session_id: row.sessionId, created_at: Math.floor(row.createdAt.getTime() / 1000), updated_at: Math.floor(row.updatedAt.getTime() / 1000) })) })
  }

  async createPairCode(req: IncomingMessage, res: ServerResponse, owner: OwnerId): Promise<void> {
    const body = await readBody(req)
    const provider = typeof body['provider'] === 'string' ? body['provider'] : ''
    const adapter = channelAdapter(provider)
    const savedConfig = adapter ? await this.vault.get(provider) : undefined
    const enabled = savedConfig !== undefined || (this.config.enabled && this.config.adapters[provider]?.enabled === true)
    if (!adapter || !adapter.canReceiveMessages || !enabled) {
      badRequest(res, 'This channel adapter is not enabled for inbound messages')
      return
    }
    const agentId = typeof body['agent_id'] === 'string' && body['agent_id'].trim() ? body['agent_id'].trim() : null
    if (agentId && builtinAgent(agentId, '') === undefined && await this.host.store.agents.get(owner, agentId) === undefined) {
      notFound(res, 'Agent not found')
      return
    }
    const code = randomBytes(5).toString('hex').toUpperCase()
    const createdAt = new Date()
    const expiresAt = new Date(createdAt.getTime() + 10 * 60 * 1000)
    const id = `chc_${randomUUID().replaceAll('-', '')}`
    const codeHash = createHash('sha256').update(code).digest('hex')
    await this.host.store.channelCodes.create({ id, ownerId: owner, provider, agentId, codeHash, expiresAt, consumedAt: null, createdAt })
    json(res, 201, { code, provider, expires_at: Math.floor(expiresAt.getTime() / 1000) })
  }

  async delete(res: ServerResponse, params: Record<string, string>, owner: OwnerId): Promise<void> {
    const id = routeParam(params, 'channel_id')
    if (!(await this.host.store.channelBindings.delete(owner, id))) {
      notFound(res, 'Channel binding not found')
      return
    }
    json(res, 200, { id, object: 'channel.deleted', deleted: true })
  }
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0
}

function commonEnvPrefix(keys: string[]): string {
  if (keys.length === 0) return ''
  let prefix = keys[0] ?? ''
  for (const key of keys.slice(1)) {
    let length = 0
    while (length < prefix.length && prefix[length] === key[length]) length++
    prefix = prefix.slice(0, length)
  }
  const boundary = prefix.lastIndexOf('_')
  return boundary < 0 ? '' : prefix.slice(0, boundary + 1)
}

function adapterOption(provider: string, suffix: string): string {
  const special: Record<string, Record<string, string>> = {
    telegram: { WEBHOOK_SECRET_TOKEN: 'secretToken' },
    matrix: { BASE_URL: 'homeserverUrl' },
  }
  // Every Chat SDK adapter calls the bot's name `userName`.
  if (suffix === 'BOT_USERNAME') return 'userName'
  return special[provider]?.[suffix] ?? suffix.toLowerCase().replace(/_([a-z0-9])/gu, (_match, letter: string) => letter.toUpperCase())
}

function fieldValueType(field: { key: string; description: string }): 'string' | 'boolean' | 'number' | 'string[]' {
  if (/comma-separated/iu.test(field.description)) return 'string[]'
  if (/set to true|enable|disable signature verification/iu.test(field.description)) return 'boolean'
  if (/(?:PORT|INTERVAL_MS|TIMEOUT_MS|MAX_RETRIES)$/u.test(field.key)) return 'number'
  return 'string'
}
