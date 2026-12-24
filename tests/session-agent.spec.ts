import { describe, expect, it } from 'vitest'
import { ownerId } from '../src/auth/authenticator.ts'
import { AGENTRY_BOT_ID } from '../src/agent-kind.ts'
import { AGENTRY_APP_TOOLS, AGENTRY_BOT_TOOLS, agentryAt, crownedAgentry } from '../src/agentry-bot.ts'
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

  it('Agentry sets up the app behind the Ask Agentry button and is an assistant in Bot mode, before and after a refresh', async () => {
    const has = (agent: { host_tools?: { allow?: string[] | null } | null }, name: string) => agent.host_tools?.allow?.includes(name) === true
    const crown = crownedAgentry('m')
    const app = agentryAt(crown, 'app')
    expect([has(crown, 'agent_create'), has(crown, 'sandbox_create'), has(crown, 'bot_department_create')]).toEqual([false, false, true])
    expect([has(app, 'agent_create'), has(app, 'sandbox_create'), has(app, 'bot_department_create')]).toEqual([true, true, false])
    for (const both of ['delegate', 'schedule_create', 'apps_list', 'bot_new', 'web_search']) expect([both, has(crown, both), has(app, both)]).toEqual([both, true, true])
    // Neither brief names a tool its place does not have.
    for (const [agent, tools] of [[crown, AGENTRY_BOT_TOOLS], [app, AGENTRY_APP_TOOLS]] as const) {
      const other = agent === crown ? AGENTRY_APP_TOOLS : AGENTRY_BOT_TOOLS
      // `write`, `edit` and the like are ordinary words too.
      for (const name of other) if (!tools.includes(name) && name.includes('_')) expect(agent.instructions).not.toMatch(new RegExp(`\\b${name}\\b`, 'u'))
    }
    expect(agentryAt({ ...crown, id: 'bot_1' }, 'app').instructions).toBe(crown.instructions)

    const saved: Array<{ body: { agent: { host_tools?: { allow?: string[] } } } }> = []
    await refreshSessionAgent({
      sessions: { get: async () => ({ id: 's', agentId: AGENTRY_BOT_ID, body: { agent: crown, metadata: { bot_place: 'app' } } }), update: async (_id: string, _owner: string, patch: never) => { saved.push(patch); return undefined } },
      agents: { get: async () => crown },
    } as never, me, 's')
    expect(has(saved[0]!.body.agent, 'agent_create')).toBe(true)
  })
})
