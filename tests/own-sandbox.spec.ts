import { expect, it } from 'vitest'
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
  const out = (tool: string | null, environmentId?: string, sessionId = 'sess_1', owner = ada) => isKeptWithoutSecrets(store, owner, { agent: tool === null ? { brain: null } : { brain: { tool } }, sessionId, environmentId })
  expect(await out('claude-code', 'env_own')).toBe(true)
  expect(await out(null, 'env_own')).toBe(false)
  expect(await out('claude-code', 'env_shared')).toBe(false)
  expect(await out('claude-code', 'env_own', 'sess_2')).toBe(false)
  expect(await out('claude-code', 'env_own', 'sess_1', ownerId('bob'))).toBe(false)
  expect(await out('claude-code')).toBe(false)
})
