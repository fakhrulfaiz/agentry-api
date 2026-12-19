import { CHANNEL_ADAPTERS, channelAdapter } from './catalog.ts'

export interface ResolvedChannelsConfig {
  enabled: boolean
  adapters: Record<string, { enabled: boolean; options: Record<string, unknown> }>
}

export class ChannelConfigError extends Error {
  constructor(readonly field: string, message: string) {
    super(`agents-api: invalid channels config at ${field}: ${message}`)
    this.name = 'ChannelConfigError'
  }
}

export function resolveChannels(input: unknown): ResolvedChannelsConfig {
  if (input === undefined || input === null) return { enabled: false, adapters: {} }
  if (typeof input !== 'object' || Array.isArray(input)) throw new ChannelConfigError('channels', 'must be an object')
  const value = input as Record<string, unknown>
  const enabled = value['enabled'] === true
  const rawAdapters = value['adapters']
  if (!enabled) return { enabled: false, adapters: {} }
  if (rawAdapters === undefined || rawAdapters === null || typeof rawAdapters !== 'object' || Array.isArray(rawAdapters)) {
    throw new ChannelConfigError('channels.adapters', 'must be a map of configured Chat SDK adapters')
  }
  const adapters: ResolvedChannelsConfig['adapters'] = {}
  for (const [id, raw] of Object.entries(rawAdapters as Record<string, unknown>)) {
    if (!channelAdapter(id)) throw new ChannelConfigError(`channels.adapters.${id}`, 'is not in the supported first-party adapter catalog')
    if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) throw new ChannelConfigError(`channels.adapters.${id}`, 'must be an object')
    const options = { ...(raw as Record<string, unknown>) }
    const adapterEnabled = options['enabled'] !== false
    delete options['enabled']
    adapters[id] = { enabled: adapterEnabled, options }
  }
  if (!CHANNEL_ADAPTERS.some(({ id }) => adapters[id]?.enabled)) throw new ChannelConfigError('channels.adapters', 'must configure at least one enabled adapter')
  return { enabled, adapters }
}

/** How the channel runtime is doing, for the dashboard. One runtime serves every adapter, so one state. */
export interface ChannelHealth {
  state: 'off' | 'starting' | 'running' | 'failed'
  error?: string
}

/** A start failure in words safe to show: adapter errors can carry tokens or URLs, so only a missing package is named. */
export function channelStartError(error: unknown): string {
  if (error instanceof ChannelDependencyError) return `A channel package is not installed on the API: ${error.packageName}.`
  const missing = /Cannot find (?:package|module) '([^'/]*(?:\/[^'/]+)?)'/u.exec(error instanceof Error ? error.message : '')?.[1]
  if (missing !== undefined) return `A channel package is not installed on the API: ${missing}.`
  return 'Channels could not start. Check the credentials and the API log.'
}

export class ChannelDependencyError extends Error {
  constructor(readonly packageName: string, cause?: unknown) {
    super(`Chat channel adapter dependency "${packageName}" is missing. Install it with pnpm add ${packageName}.`, { cause })
    this.name = 'ChannelDependencyError'
  }
}

/**
 * @param id - adapter id.
 * @param options - the adapter's saved options.
 * @returns whether it can receive messages with no public webhook: Telegram in `polling` mode.
 */
export function worksWithoutWebhook(id: string, options: Record<string, unknown> | undefined): boolean {
  return id === 'telegram' && options?.['mode'] === 'polling'
}
