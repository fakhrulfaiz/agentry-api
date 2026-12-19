/** `request_sign_in` through the real approval service and bridge: raise, answer Done or Skip, tool result; and the recorded outcome words. */
import { describe, expect, it, onTestFinished, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { MemorySessionDataService, createLiveSession } from './support/live-session.ts'
import { SessionId } from '@deepseek-ai/dsh-session'
import SessionStore from '@deepseek-ai/dsh-session-store'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import ApprovalService from '@deepseek-ai/dsh-user-approval'
import { installApprovalBridge, type ActionOutcome } from '../src/approvals/approval-bridge.ts'
import { Readable } from 'node:stream'
import { VaultRoutes } from '../src/gateway/vault.ts'
import { defaultLoginName, runSignInRequest, signInPrompt, signInProblem } from '../src/mount-desktop.ts'
import { Vault } from '../src/secrets/vault.ts'
import { ownerId } from '../src/auth/authenticator.ts'
import { MemoryStore } from './support/memory-store.ts'
import { OwnerSecrets } from '../src/secrets/owner-secrets.ts'

async function setup() {
  const ctx = new Context()
  onTestFinished(() => ctx.fiber.dispose())
  await ctx.plugin(MemorySessionDataService)
  await ctx.plugin(SessionStore)
  await ctx.plugin(SessionProjectionRegistry)
  await ctx.plugin(ApprovalService)
  const session = await createLiveSession(ctx, { id: SessionId('sess-signin') })
  session.append('turn/start', { turn: 1 })
  session.append('user/message', createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'seed' }] }), { surfaceOp: 'append' })
  const agent = { session } as Agent
  const resolved: ActionOutcome[] = []
  const bridge = installApprovalBridge(ctx, {
    claims: candidate => candidate.session.id === session.id ? { sessionId: session.id } : undefined,
    onChange: vi.fn(),
    onResolved: (_s, _id, outcome) => { resolved.push(outcome) },
  })
  const run = (args: Record<string, unknown>, deps?: Parameters<typeof runSignInRequest>[4]) => runSignInRequest(request => ctx.approval.request(request), { agent, callId: 'call_1' }, 'Ada', args, deps)
  return { session, bridge, run, resolved }
}

describe('request_sign_in', () => {
  it('raises a card with the agent, site and reason, and Done tells the agent the person signed in', async () => {
    const { session, bridge, run, resolved } = await setup()
    const result = run({ site: 'GitHub', reason: 'It needs a code from your phone.' })
    await new Promise(resolve => setImmediate(resolve))
    const [action] = bridge.pending(session.id)
    expect(action).toMatchObject({ type: 'approval', tool_name: 'request_sign_in', prompt: 'Ada needs you to sign in to GitHub: It needs a code from your phone.' })
    expect(bridge.answer(session.id, action!.id, 'approve')).toBe('resolved')
    await expect(result).resolves.toBe('The person signed in on the screen. Take a screenshot and carry on.')
    expect(resolved).toEqual([{ status: 'approved', answer: 'Signed in' }])
  })

  it('Skip tells the agent the person skipped', async () => {
    const { session, bridge, run, resolved } = await setup()
    const result = run({ site: 'GitHub', url: 'https://github.com/login', reason: 'Captcha.' })
    await new Promise(resolve => setImmediate(resolve))
    const [action] = bridge.pending(session.id)
    expect(action!.prompt).toBe('Ada needs you to sign in to GitHub: Captcha.\nhttps://github.com/login')
    bridge.answer(session.id, action!.id, 'deny')
    await expect(result).resolves.toBe('The person skipped signing in.')
    expect(resolved).toEqual([{ status: 'denied', answer: 'Skipped' }])
  })

  it('rejects bad arguments without asking', async () => {
    const { session, bridge, run } = await setup()
    expect(await run({ site: '', reason: 'x' })).toMatch(/^Not asked: site/)
    expect(signInProblem({ site: 'A', reason: 'x', url: 'javascript:alert(1)' })).toMatch(/url/)
    expect(bridge.pending(session.id)).toEqual([])
    expect(signInPrompt('Ada', { site: 'A: B', reason: 'r' })).toBe('Ada needs you to sign in to A B: r')
  })
})

describe('request_sign_in with a login', () => {
  const OWNER = ownerId('owner-1')
  async function withVault() {
    const base = await setup()
    const store = new MemoryStore()
    await store.ensureOwner(OWNER)
    const vault = new Vault(new OwnerSecrets({ key: 'k'.repeat(48), store: () => store, warn: () => undefined }), async (_o, id) => id === 'agent-1')
    const deps = { vault, owner: OWNER, agentId: 'agent-1', sessionId: base.session.id }
    const routes = new VaultRoutes(vault, base.bridge, async () => true)
    const give = async (id: string, body: unknown) => {
      const res = { status: 0, body: '', writeHead(s: number) { this.status = s }, end(b: string) { this.body = b } }
      await routes.answerRequest(Object.assign(Readable.from([Buffer.from(JSON.stringify(body))]), { headers: {} }) as never, res as never, OWNER, id)
      return res.status
    }
    return { ...base, vault, deps, give }
  }
  const args = { site: 'MaraEPS', url: 'https://app.maraeps.com/login', reason: 'Needs your account.' }

  it('offers a login line and derives the name from the host', async () => {
    const { session, bridge, run, deps } = await withVault()
    void run(args, deps)
    await new Promise(resolve => setImmediate(resolve))
    expect(bridge.pending(session.id)[0]!.prompt).toBe('Ada needs you to sign in to MaraEPS: Needs your account.\nhttps://app.maraeps.com/login\nLogin: APP_MARAEPS_COM_LOGIN for app.maraeps.com')
    expect(defaultLoginName('app.maraeps.com')).toBe('APP_MARAEPS_COM_LOGIN')
  })

  it('a login given for the Vault is saved, granted to the agent, and never in the result or record', async () => {
    const { session, bridge, run, deps, give, vault, resolved } = await withVault()
    const result = run({ ...args, name: 'MARAEPS_LOGIN' }, deps)
    await new Promise(resolve => setImmediate(resolve))
    const [action] = bridge.pending(session.id)
    expect(await give(action!.id, { scope: 'vault', username: 'fakhrul', password: 'pw-secret-1' })).toBe(200)
    bridge.answer(session.id, action!.id, 'approve')
    const text = await result
    expect(text).toBe('Saved MARAEPS_LOGIN (login for app.maraeps.com) to the Vault. Use type_secret: click the username field, type_secret field username; click the password field, type_secret.')
    expect(JSON.stringify([text, resolved, action])).not.toContain('pw-secret')
    expect(resolved).toEqual([{ status: 'approved', answer: 'Login saved' }])
    expect((await vault.list(OWNER))[0]).toMatchObject({ name: 'MARAEPS_LOGIN', site: 'app.maraeps.com', username: 'fakhrul', agents: ['agent-1'] })
  })

  it('a login for this chat only is temporary; a retry prefills its username, and Done afterwards is a plain sign-in', async () => {
    const { session, bridge, run, deps, give, vault, resolved } = await withVault()
    let result = run({ ...args, name: 'MARAEPS_LOGIN' }, deps)
    await new Promise(resolve => setImmediate(resolve))
    let [action] = bridge.pending(session.id)
    await give(action!.id, { scope: 'chat', username: 'fakhrul', password: 'pw-secret-2' })
    bridge.answer(session.id, action!.id, 'approve')
    expect(await result).toContain('for this chat only. Use type_secret')
    expect(resolved[0]).toEqual({ status: 'approved', answer: 'Login for this chat' })
    expect(await vault.list(OWNER)).toEqual([])

    result = run({ ...args, name: 'MARAEPS_LOGIN', retry: true }, deps)
    await new Promise(resolve => setImmediate(resolve))
    ;[action] = bridge.pending(session.id)
    expect(action!.prompt.split('\n').at(-1)).toBe('Login: MARAEPS_LOGIN for app.maraeps.com (retry, as fakhrul)')
    bridge.answer(session.id, action!.id, 'approve')
    expect(await result).toBe('The person signed in on the screen. Take a screenshot and carry on.')
    expect(resolved[1]).toEqual({ status: 'approved', answer: 'Signed in' })
  })
})
