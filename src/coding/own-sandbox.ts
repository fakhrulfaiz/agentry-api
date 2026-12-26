/**
 * A sandbox made for one chat that Claude Code or another coding agent answers gets no Vault secrets. Such an agent runs
 * with full freedom there and must not read them (`secretsInReach`), so without this it could not start at all. Only a
 * sandbox that belongs to the chat: one that is older, shared or a bot's may hold the files of earlier work.
 */
import type { OwnerId } from '../auth/authenticator.ts'
import type { Store } from '../store/store.ts'
import type { OAIAgent } from '../types.ts'

export async function isKeptWithoutSecrets(store: Pick<Store, 'environments'>, owner: OwnerId, chat: { agent: Pick<OAIAgent, 'brain'>; sessionId: string | undefined; environmentId: string | undefined }): Promise<boolean> {
  if (typeof chat.agent.brain?.tool !== 'string' || chat.sessionId === undefined || chat.environmentId === undefined) return false
  return (await store.environments.get(owner, chat.environmentId))?.session_id === chat.sessionId
}
