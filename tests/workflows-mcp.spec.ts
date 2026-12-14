/** The workflows MCP endpoint, over HTTP against the gateway. */
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { Context } from '@deepseek-ai/cordis'
import { createLocalProvider } from '../src/environment/local.ts'
import { AgentsGateway } from '../src/gateway.ts'
import { SessionRegistry } from '../src/session-registry.ts'
import { openAuthenticator } from './open-auth.ts'
import { fakeLlm } from './support/fake-model.ts'
import { FakeSessionQuery, testGatewayOptions } from './support/fake-session-query.ts'
import { MemoryStore } from './support/memory-store.ts'

const servers: Server[] = []
afterEach(async () => {
  await Promise.all(servers.splice(0).map(server => new Promise<void>((resolve) => { server.closeAllConnections(); server.close(() => resolve()) })))
})

async function start() {
  const context = { llm: fakeLlm(), logger: { warn() {}, info() {}, error() {} }, tools: { schemas: () => [] }, agentDefaultModel: { currentSelection: () => ({ provider: 'p', model: 'm' }) } } as unknown as Context
  const api = new AgentsGateway(context, openAuthenticator, '/v1', new MemoryStore(), new SessionRegistry(), testGatewayOptions(createLocalProvider(join(tmpdir(), 'agentry-mcp')), new FakeSessionQuery()))
  const server = createServer((req, res) => { void api.handle(req, res) })
  servers.push(server)
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const url = `http://127.0.0.1:${String((server.address() as AddressInfo).port)}/v1/agents/workflows/mcp`
  let id = 0
  const send = (body: unknown) => fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' }, body: JSON.stringify(body) })
  const rpc = async (method: string, params?: unknown) => await (await send({ jsonrpc: '2.0', id: ++id, method, params })).json() as any
  const tool = async (name: string, args: unknown = {}) => {
    const { result } = await rpc('tools/call', { name, arguments: args })
    return { isError: result.isError === true, value: result.isError === true ? result.content[0].text : JSON.parse(result.content[0].text) }
  }
  return { url, send, rpc, tool }
}

describe('the workflows MCP endpoint', () => {
  it('speaks the protocol', async () => {
    const { url, send, rpc } = await start()
    const hello = await rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '1' } })
    expect(hello.result).toMatchObject({ protocolVersion: '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'agentry-workflows' } })
    expect((await send({ jsonrpc: '2.0', method: 'notifications/initialized' })).status).toBe(202)
    const names = (await rpc('tools/list')).result.tools.map((t: { name: string }) => t.name)
    expect(names).toEqual(expect.arrayContaining(['workflow_guide', 'create_workflow', 'run_workflow', 'run_step']))
    // A person decides an approval step, never the agent that built the workflow.
    expect(names.join()).not.toContain('decide')
    expect((await rpc('nope')).error.code).toBe(-32601)
    expect((await fetch(url)).status).toBe(405)
  })

  it('builds a workflow without positions, runs it, and says what is wrong with a bad one', async () => {
    const { tool } = await start()
    const graph = {
      nodes: [
        { id: 't', kind: 'trigger', fields: { triggerType: 'manual' } },
        { id: 'a', kind: 'set', fields: { stepName: 'A', values: 'n: 2' } },
        { id: 'b', kind: 'set', fields: { stepName: 'B', values: 'twice: {{A.n}}{{A.n}}' } },
      ],
      edges: [{ from: 't', to: 'a' }, { from: 'a', to: 'b' }],
    }
    const made = await tool('create_workflow', { title: 'From MCP', graph })
    expect(made.isError).toBe(false)
    const xs = made.value.graph.nodes.map((n: { at: { x: number } }) => n.at.x)
    expect(xs[0]).toBeLessThan(xs[1])
    expect(xs[1]).toBeLessThan(xs[2])
    const run = await tool('run_workflow', { id: made.value.id })
    expect(run.value.run.status).toBe('done')
    expect(run.value.steps.find((s: { step: string }) => s.step === 'B').output).toBe('{"twice":"22"}')

    const stale = await tool('update_workflow', { id: made.value.id, baseRevision: 0, title: 'x' })
    expect(stale).toMatchObject({ isError: true, value: expect.stringContaining('changed') })
    const bad = await tool('create_workflow', { title: 'Bad', graph: { nodes: [{ id: 'a', kind: 'nope', fields: {} }], edges: [] } })
    expect(bad).toMatchObject({ isError: true, value: expect.stringContaining('unknown node kind') })
  })
})
