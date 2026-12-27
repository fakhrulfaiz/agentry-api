/**
 * A chat that Claude Code or another coding agent answers gets no Vault secrets in a sandbox that was made for it. Such an
 * agent runs with full freedom there and must not read them (`secretsInReach`), so without this it could not start at all.
 * Made for it: the chat's own sandbox, and for a bot its computer or the one bots share (what another bot's open chat there
 * has still stops it). A sandbox somebody picked may hold the files of earlier work.
 */
import type { OwnerId } from '../auth/authenticator.ts'
import { SHARED_MARKER } from '../bot-computer.ts'
import { isBotAgent } from '../agent-kind.ts'
import type { Store } from '../store/store.ts'
import type { OAIAgent } from '../types.ts'

export async function isKeptWithoutSecrets(store: Pick<Store, 'environments'>, owner: OwnerId, chat: { agent: Pick<OAIAgent, 'brain' | 'id' | 'metadata'>; sessionId: string | undefined; environmentId: string | undefined }): Promise<boolean> {
  if (typeof chat.agent.brain?.tool !== 'string' || chat.sessionId === undefined || chat.environmentId === undefined) return false
  const place = await store.environments.get(owner, chat.environmentId)
  if (place === undefined) return false
  const { bot_id: botId, [SHARED_MARKER]: isShared } = place.provider_metadata
  return place.session_id === chat.sessionId || (isBotAgent(chat.agent) && (botId === chat.agent.id || isShared === '1'))
}
