/** Where an MCP server that is a command runs: in the chat's sandbox, else on this machine for those who may. */
import { spawnSync } from 'node:child_process'
import { describe, expect, it, vi } from 'vitest'
import { placeMcpCommands } from '../src/host-commands.ts'
import { bridgeConfigFromEnv } from '../src/sandbox/remote/stdio-bridge.ts'
import type { OAIMcpStdioTransport, OAIMcpTool } from '../src/types.ts'

const web: OAIMcpTool = { type: 'mcp', server_label: 'docs', transport: { type: 'http', server_url: 'https://example.com/mcp' } }
const program: OAIMcpTool = { type: 'mcp', server_label: 'files', allowed_tools: ['read'], required: false, transport: { type: 'stdio', command: 'printf', args: ['%s|', 'two words', '', '$HOME'], env: { TOKEN: 'fake-token-value' } } }
const sandbox = { owner: 'alice', sandboxId: 'sbx_1', workspace: '/workspace' }
const credentials = { url: 'http://sandbox', key: 'service-key' }
const place = (tools: OAIMcpTool[], more: Partial<Parameters<typeof placeMcpCommands>[1]> = {}) => placeMcpCommands(tools, { sandbox: undefined, credentials: undefined, mayRunHere: false, warn: () => undefined, ...more })

describe('placeMcpCommands', () => {
  it('runs it in the chat\'s sandbox, for an admin too, with its arguments and environment as they were', () => {
    for (const mayRunHere of [false, true]) {
      const [first, second] = place([web, program], { sandbox, credentials, mayRunHere, bridgePath: '/bridge.js' })
      expect(first).toBe(web)
      expect(second).toMatchObject({ server_label: 'files', allowed_tools: ['read'], required: false })
      const transport = second!.transport as OAIMcpStdioTransport
      expect([transport.command, transport.args]).toEqual([process.execPath, ['/bridge.js']])
      const inside = bridgeConfigFromEnv(transport.env!)
      expect(inside).toMatchObject({ sandboxId: 'sbx_1', owner: 'alice', cwd: '/workspace', user: 'agent', env: { TOKEN: 'fake-token-value' } })
      expect(spawnSync(inside.cmd, inside.args).stdout.toString()).toBe('two words||$HOME|')
    }
  })

  it('without a sandbox runs it here only for those who may; else leaves it out, or refuses a required one', () => {
    expect(place([program], { mayRunHere: true })).toEqual([program])
    const warn = vi.fn()
    expect(place([web, program], { warn })).toEqual([web])
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('Only an admin'))
    expect(() => place([{ ...program, required: true }])).toThrow(/Only an admin/)
    const { required: _, ...unsaid } = program
    expect(() => place([unsaid])).toThrow(/Only an admin/)
  })

  it('never falls back to this machine when the sandbox cannot be reached', () => {
    expect(place([program], { sandbox, mayRunHere: true })).toEqual([])
    expect(() => place([{ ...program, required: true }], { sandbox, mayRunHere: true })).toThrow(/cannot be reached/)
  })
})
