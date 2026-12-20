/**
 * The chat's browser for Codex and the ACP agents: the relay answers only its own token, passes messages through, hears
 * tool calls, and Codex gets its address with the token left to the environment.
 */
import { describe, expect, it } from 'vitest'
import { openBrowserRelay, RELAY_TOKEN_ENV } from '../src/coding/browser-relay.ts'
import { codexAdapter } from '../src/coding/codex.ts'

describe('browser relay', () => {
  it('refuses another token and relays messages for its own', async () => {
    const seen: unknown[] = []
    let calls = 0
    const relay = await openBrowserRelay(async (message) => { seen.push(message); return message['id'] === undefined ? undefined : { jsonrpc: '2.0', id: message['id'], result: { ok: true } } }, () => { calls += 1 })
    try {
      const post = (auth: string, body: unknown): Promise<Response> => fetch(relay.url, { method: 'POST', headers: { authorization: auth, 'content-type': 'application/json' }, body: JSON.stringify(body) })
      expect((await post('Bearer wrong', { jsonrpc: '2.0', id: 1, method: 'tools/list' })).status).toBe(401)
      expect(seen).toEqual([])
      const reply = await post(`Bearer ${relay.token}`, { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'browser_navigate' } })
      expect(await reply.json()).toEqual({ jsonrpc: '2.0', id: 2, result: { ok: true } })
      expect((await post(`Bearer ${relay.token}`, { jsonrpc: '2.0', method: 'notifications/initialized' })).status).toBe(202)
      expect(calls).toBe(1)
    } finally {
      await relay.close()
    }
  })

  it('gives Codex the address and leaves the token to the environment', () => {
    const args = codexAdapter().argv({ task: 'x', cwd: '/w', sessionId: 's', browserServer: { url: 'http://127.0.0.1:9/mcp', tokenEnv: RELAY_TOKEN_ENV } })
    expect(args).toContain('mcp_servers.browser.url="http://127.0.0.1:9/mcp"')
    expect(args).toContain(`mcp_servers.browser.bearer_token_env_var="${RELAY_TOKEN_ENV}"`)
    expect(args.slice(-1)).toEqual(['-'])
  })
})
