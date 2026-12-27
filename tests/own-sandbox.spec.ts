import { expect, it } from 'vitest'
import { BOT_KIND } from '../src/agent-kind.ts'
import { ownerId } from '../src/auth/authenticator.ts'
import { isKeptWithoutSecrets } from '../src/coding/own-sandbox.ts'
import type { EnvironmentRecord } from '../src/environment-types.ts'
import { MemoryStore } from './support/memory-store.ts'

it('keeps the Vault out of a sandbox made for a chat that a coding agent answers, and of no other', async () => {
  const store = new MemoryStore(), ada = ownerId('ada')
  await store.ensureOwner(ada)
  const env = (id: string, session?: string) => ({ id, object: 'environment', status: 'connected', provider: 'sandbox', provider_metadata: {}, created_at: 1, ...(session === undefined ? {} : { session_id: session }) }) as EnvironmentRecord
  await store.environments.create(ada, env('env_own', 'sess_1'))
  await store.environments.create(ada, env('env_shared'))
  const out = (tool: string | null, environmentId?: string, sessionId = 'sess_1', owner = ada) => isKeptWithoutSecrets(store, owner, { agent: { id: 'agent_1', metadata: {}, brain: tool === null ? null : { tool } }, sessionId, environmentId })
  expect(await out('claude-code', 'env_own')).toBe(true)
  expect(await out(null, 'env_own')).toBe(false)
  expect(await out('claude-code', 'env_shared')).toBe(false)
  expect(await out('claude-code', 'env_own', 'sess_2')).toBe(false)
  expect(await out('claude-code', 'env_own', 'sess_1', ownerId('bob'))).toBe(false)
  expect(await out('claude-code')).toBe(false)
})

it('keeps it out of a bot\'s own computer and the bots\' shared one too, not of one somebody picked', async () => {
  const store = new MemoryStore(), ada = ownerId('ada')
  await store.ensureOwner(ada)
  const env = (id: string, provider_metadata: Record<string, string>) => ({ id, object: 'environment', status: 'connected', provider: 'sandbox', provider_metadata, created_at: 1 }) as EnvironmentRecord
  await store.environments.create(ada, env('env_bot', { bot_id: 'bot_1', computer: 'desktop' }))
  await store.environments.create(ada, env('env_bots', { shared_bots: '1' }))
  await store.environments.create(ada, env('env_picked', {}))
  const out = (id: string, environmentId: string, metadata: Record<string, string> = { kind: BOT_KIND }) => isKeptWithoutSecrets(store, ada, { agent: { id, metadata, brain: { tool: 'claude-code' } }, sessionId: 'sess_1', environmentId })
  expect(await out('bot_1', 'env_bot')).toBe(true)
  expect(await out('bot_2', 'env_bot')).toBe(false)
  expect(await out('bot_2', 'env_bots')).toBe(true)
  expect(await out('bot_1', 'env_picked')).toBe(false)
  expect(await out('agent_1', 'env_bots', {})).toBe(false)
})
