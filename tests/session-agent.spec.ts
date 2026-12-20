import { describe, expect, it } from 'vitest'
import { ownerId } from '../src/auth/authenticator.ts'
import { AGENTRY_BOT_ID } from '../src/agent-kind.ts'
import { crownedAgentry } from '../src/agentry-bot.ts'
import { refreshSessionAgent } from '../src/gateway/session-agent.ts'
import { browserMode } from '../src/mount-browser.ts'

const me = ownerId('me')

describe('a bot\'s existing chat after the bot changed', () => {
  it('takes the bot\'s current definition and keeps the chat\'s own model and effort', async () => {
    const saved: Array<Record<string, unknown>> = []
    const old = { ...crownedAgentry('own-model'), browser: false as const, instructions: 'old', reasoning: { effort: 'high' as const } }
    const store = (agentId: string | null, agent: unknown) => ({
      sessions: { get: async () => ({ id: 's', agentId, body: { agent: old, metadata: { room_id: 'r' } } }), update: async (_id: string, _owner: string, patch: Record<string, unknown>) => { saved.push(patch); return undefined } },
      agents: { get: async () => agent },
    }) as never
    await refreshSessionAgent(store(AGENTRY_BOT_ID, crownedAgentry('default')), me, 's')
    const { body } = saved[0] as { body: { agent: typeof old; metadata: unknown } }
    expect(body.agent).toMatchObject({ model: 'own-model', reasoning: { effort: 'high' } })
    expect(body.agent.instructions).not.toBe('old')
    expect(browserMode(body.agent, 'auto')).toBe('auto') // switched off before
    expect(body.metadata).toEqual({ room_id: 'r' })
    await refreshSessionAgent(store(null, undefined), me, 's'); await refreshSessionAgent(store('gone', undefined), me, 's')
    expect(saved).toHaveLength(1)
  })
})
