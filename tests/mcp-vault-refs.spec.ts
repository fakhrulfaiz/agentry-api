import { describe, expect, it } from 'vitest'
import { isReferenceOnly, resolveMcpVaultRefs } from '../src/mcp-vault-refs.ts'
import { redactAgentSecrets } from '../src/redact.ts'
import type { OAIAgent, OAIMcpTool } from '../src/types.ts'

const tool = (label: string, headers: Record<string, string>, required?: boolean): OAIMcpTool => ({
  type: 'mcp', server_label: label, transport: { type: 'http', server_url: 'https://example.com/mcp', headers }, ...(required === undefined ? {} : { required }),
})
const granted = [{ name: 'GITHUB_TOKEN', note: null, value: 'fake-token-value' }]

describe('Vault references in MCP servers', () => {
  it('resolves a reference alone or inside text, and leaves other values alone', () => {
    const out = resolveMcpVaultRefs([tool('gh', { Authorization: 'Bearer {{vault.GITHUB_TOKEN}}', 'X-Plain': 'abc', 'X-Lower': '{{vault.lower}}' })], granted, m => new Error(m), () => undefined)
    expect((out[0]!.transport as { headers: Record<string, string> }).headers).toEqual({ Authorization: 'Bearer fake-token-value', 'X-Plain': 'abc', 'X-Lower': '{{vault.lower}}' })
  })

  it('fails a required server with a missing secret and skips one that is not required', () => {
    const skipped: string[] = []
    const missing = tool('gh', { Authorization: '{{vault.OTHER_KEY}}' })
    expect(() => resolveMcpVaultRefs([missing], granted, m => new Error(m), () => undefined)).toThrow('MCP server gh: Vault secret OTHER_KEY is missing or not shared with this agent')
    const out = resolveMcpVaultRefs([{ ...missing, required: false }, tool('ok', {})], granted, m => new Error(m), m => skipped.push(m))
    expect(out.map(t => t.server_label)).toEqual(['ok'])
    expect(skipped[0]).toContain('Vault secret OTHER_KEY is missing or not shared with this agent')
    expect(skipped[0]).not.toContain('fake-token-value')
  })

  it('masks literal values but returns reference-only values as written', () => {
    const agent = { tools: [tool('gh', { Authorization: 'Bearer {{vault.GITHUB_TOKEN}}', 'X-Key': 'real-literal', 'X-Mixed': '{{vault.A_B}}secret-text{' })] } as unknown as OAIAgent
    const headers = (redactAgentSecrets(agent).tools[0] as { transport: { headers: Record<string, string> } }).transport.headers
    expect(headers).toEqual({ Authorization: 'Bearer {{vault.GITHUB_TOKEN}}', 'X-Key': '***', 'X-Mixed': '***' })
    expect(isReferenceOnly('{{vault.A}}')).toBe(true)
    expect(isReferenceOnly('plain')).toBe(false)
  })
})
