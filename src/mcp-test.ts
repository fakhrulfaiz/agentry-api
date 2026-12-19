/**
 * Try an MCP server before it is saved: connect, ask for its tools, disconnect. Plain JSON-RPC over HTTP (JSON or
 * event-stream answers) or over a child's stdin and stdout; no MCP client library, so nothing here mounts anything.
 * Header and env values are never logged; failure text is masked.
 */
import { spawn } from 'node:child_process'
import { tmpdir } from 'node:os'
import { validateMcpTool } from './mount-mcp-tools.ts'
import { schemaTokens } from './tool-tokens.ts'
import type { OAIMcpHttpTransport, OAIMcpStdioTransport } from './types.ts'

export type McpTestErrorCode = 'unauthorized' | 'not_found' | 'unreachable' | 'timeout' | 'command_failed' | 'invalid'

/** A tool the server listed; `tokens` is the estimated size of its schema. */
export interface McpTestTool { name: string; description?: string; tokens: number; parameters?: Record<string, unknown> }

export type McpTestResult =
  | { ok: true; tools: McpTestTool[] }
  | { ok: false; error: { code: McpTestErrorCode; message: string; header?: string } }

/** How long a whole test may take. */
export const MCP_TEST_TIMEOUT_MS = 15_000
const PROTOCOL_VERSION = '2025-03-26'
const MAX_PAGES = 10

class TestFailure extends Error {
  constructor(readonly code: McpTestErrorCode, message: string, readonly header?: string) {
    super(message)
  }
}

function fail(code: McpTestErrorCode, message: string, header?: string): McpTestResult {
  return { ok: false, error: { code, message, ...(header === undefined ? {} : { header }) } }
}

/** Replace every given value (4 characters or more) in `text` by `***`. */
export function maskValues(text: string, values: readonly string[]): string {
  let out = text
  for (const value of values) if (value.length >= 4) out = out.split(value).join('***')
  return out
}

/** The header most likely to be wrong after a 401: an auth-looking one, else the first, else `Authorization`. */
function headerToFix(headers: Record<string, string>): string {
  const names = Object.keys(headers)
  return names.find(name => name.toLowerCase() === 'authorization') ?? names.find(name => /auth|key|token/iu.test(name)) ?? names[0] ?? 'Authorization'
}

const initializeRequest = { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: PROTOCOL_VERSION, capabilities: {}, clientInfo: { name: 'agentry', version: '1' } } }

function toolsFrom(result: unknown): { tools: McpTestTool[]; next: string | undefined } {
  const record = (result ?? {}) as Record<string, unknown>
  const list = Array.isArray(record['tools']) ? record['tools'] as Array<Record<string, unknown>> : []
  return {
    tools: list.filter(tool => typeof tool['name'] === 'string').map(tool => ({
      name: tool['name'] as string,
      ...(typeof tool['description'] === 'string' ? { description: tool['description'].slice(0, 300) } : {}),
      ...(tool['inputSchema'] !== null && typeof tool['inputSchema'] === 'object' ? { parameters: tool['inputSchema'] as Record<string, unknown> } : {}),
      tokens: schemaTokens({ name: tool['name'] as string, description: typeof tool['description'] === 'string' ? tool['description'] : '', parameters: (tool['inputSchema'] !== null && typeof tool['inputSchema'] === 'object' ? tool['inputSchema'] : {}) as Record<string, unknown> }),
    })),
    next: typeof record['nextCursor'] === 'string' ? record['nextCursor'] : undefined,
  }
}

/** The JSON-RPC message with `id` in an event-stream or JSON body. */
function messageWithId(text: string, contentType: string, id: number): Record<string, unknown> | undefined {
  const candidates: string[] = contentType.includes('text/event-stream')
    ? text.split(/\r?\n\r?\n/u).map(block => block.split(/\r?\n/u).filter(line => line.startsWith('data:')).map(line => line.slice(5).trimStart()).join('\n')).filter(data => data !== '')
    : [text]
  for (const candidate of candidates) {
    try {
      const parsed = JSON.parse(candidate) as unknown
      for (const message of Array.isArray(parsed) ? parsed : [parsed]) {
        if (message !== null && typeof message === 'object' && (message as Record<string, unknown>)['id'] === id) return message as Record<string, unknown>
      }
    } catch { /* not JSON: try the next block */ }
  }
  return undefined
}

async function testHttp(transport: OAIMcpHttpTransport, signal: AbortSignal): Promise<McpTestResult> {
  const headers = transport.headers ?? {}
  const base: Record<string, string> = { 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...headers }
  let session: string | undefined
  const post = async (body: unknown, id: number | undefined): Promise<Record<string, unknown> | undefined> => {
    const response = await fetch(transport.server_url, { method: 'POST', headers: { ...base, ...(session === undefined ? {} : { 'mcp-session-id': session }) }, body: JSON.stringify(body), signal })
    if (response.status === 401 || response.status === 403) throw new TestFailure('unauthorized', `The server refused the sign-in (${String(response.status)}). Check the ${headerToFix(headers)} header.`, headerToFix(headers))
    if (response.status === 404) throw new TestFailure('not_found', 'The server answered "not found". Check the address.')
    if (!response.ok) throw new TestFailure('unreachable', `The server answered with an error (${String(response.status)}).`)
    session = response.headers.get('mcp-session-id') ?? session
    if (id === undefined) return undefined
    const message = messageWithId(await response.text(), response.headers.get('content-type') ?? '', id)
    if (message === undefined) throw new TestFailure('invalid', 'The server did not answer like an MCP server.')
    if (message['error'] !== undefined) throw new TestFailure('invalid', 'The server refused the MCP handshake.')
    return message
  }
  try {
    await post(initializeRequest, 1)
    await post({ jsonrpc: '2.0', method: 'notifications/initialized' }, undefined)
    const tools: McpTestTool[] = []
    let cursor: string | undefined
    for (let page = 0; page < MAX_PAGES; page += 1) {
      const message = await post({ jsonrpc: '2.0', id: 2 + page, method: 'tools/list', params: cursor === undefined ? {} : { cursor } }, 2 + page)
      const { tools: more, next } = toolsFrom(message?.['result'])
      tools.push(...more)
      if (next === undefined) break
      cursor = next
    }
    return { ok: true, tools }
  } finally {
    if (session !== undefined) void fetch(transport.server_url, { method: 'DELETE', headers: { ...base, 'mcp-session-id': session }, signal: AbortSignal.timeout(2000) }).catch(() => undefined)
  }
}

async function testStdio(transport: OAIMcpStdioTransport, signal: AbortSignal): Promise<McpTestResult> {
  const env = transport.env ?? {}
  const secrets = Object.values(env)
  return await new Promise<McpTestResult>((resolve) => {
    let child: ReturnType<typeof spawn>
    try {
      child = spawn(transport.command, transport.args ?? [], { env: { PATH: process.env['PATH'] ?? '', HOME: process.env['HOME'] ?? tmpdir(), ...env }, cwd: tmpdir(), stdio: ['pipe', 'pipe', 'pipe'] })
    } catch {
      resolve(fail('command_failed', 'The command could not be started.'))
      return
    }
    let stderr = ''
    let buffer = ''
    let done = false
    let nextId = 2
    const tools: McpTestTool[] = []
    const finish = (result: McpTestResult): void => {
      if (done) return
      done = true
      signal.removeEventListener('abort', onAbort)
      child.kill('SIGKILL')
      resolve(result)
    }
    const send = (message: unknown): void => { child.stdin?.write(`${JSON.stringify(message)}\n`) }
    const onAbort = (): void => { finish(fail('timeout', 'The server did not answer in time.')) }
    signal.addEventListener('abort', onAbort)
    const onMessage = (message: Record<string, unknown>): void => {
      if (message['id'] === undefined) return
      if (message['error'] !== undefined) { finish(fail('invalid', 'The server refused the MCP handshake.')); return }
      if (message['id'] === 1) {
        send({ jsonrpc: '2.0', method: 'notifications/initialized' })
        send({ jsonrpc: '2.0', id: nextId, method: 'tools/list', params: {} })
        return
      }
      const { tools: more, next } = toolsFrom(message['result'])
      tools.push(...more)
      if (next === undefined || nextId > MAX_PAGES) { finish({ ok: true, tools }); return }
      nextId += 1
      send({ jsonrpc: '2.0', id: nextId, method: 'tools/list', params: { cursor: next } })
    }
    child.stdout?.on('data', (chunk: Buffer) => {
      buffer += chunk.toString('utf8')
      let index = buffer.indexOf('\n')
      while (index >= 0) {
        const line = buffer.slice(0, index).trim()
        buffer = buffer.slice(index + 1)
        index = buffer.indexOf('\n')
        if (line === '') continue
        try { onMessage(JSON.parse(line) as Record<string, unknown>) } catch { /* a log line, not a message */ }
      }
    })
    child.stderr?.on('data', (chunk: Buffer) => { if (stderr.length < 4000) stderr += chunk.toString('utf8') })
    child.stdin?.on('error', () => undefined)
    child.on('error', (error: NodeJS.ErrnoException) => {
      finish(fail('command_failed', error.code === 'ENOENT' ? 'Command not found on the Agentry server.' : 'The command could not be started.'))
    })
    child.on('close', () => {
      finish(fail('command_failed', maskValues(stderr, secrets).trim().slice(0, 300) || 'The command stopped before it answered.'))
    })
    send(initializeRequest)
  })
}

/**
 * Connect to an MCP server, list its tools and disconnect.
 * @param transport - the wire transport, with `{{vault.X}}` references already replaced.
 * @param secretValues - every value to hide from failure text (resolved Vault values and plain header or env values).
 */
export async function testMcpServer(transport: unknown, secretValues: readonly string[] = [], timeoutMs = MCP_TEST_TIMEOUT_MS): Promise<McpTestResult> {
  const problem = validateMcpTool({ type: 'mcp', server_label: 'test', transport: transport as OAIMcpHttpTransport }, 0)
  if (problem !== undefined) return fail('invalid', problem.replace(/^agent\.tools\[0\] \(mcp\): /u, ''))
  const checked = transport as OAIMcpHttpTransport | OAIMcpStdioTransport
  const controller = new AbortController()
  const timer = setTimeout(() => { controller.abort() }, timeoutMs)
  try {
    return checked.type === 'http' ? await testHttp(checked, controller.signal) : await testStdio(checked, controller.signal)
  } catch (error) {
    if (error instanceof TestFailure) return fail(error.code, error.message, error.header)
    if (controller.signal.aborted) return fail('timeout', 'The server did not answer in time.')
    return fail('unreachable', maskValues('The server could not be reached.', secretValues))
  } finally {
    clearTimeout(timer)
  }
}

export type McpCallResult =
  | { ok: true; result: unknown }
  | { ok: false; error: { code: McpTestErrorCode; message: string; header?: string } }

async function callHttp(transport: OAIMcpHttpTransport, tool: string, args: Record<string, unknown>, signal: AbortSignal): Promise<McpCallResult> {
  const headers = transport.headers ?? {}
  const base: Record<string, string> = { 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...headers }
  let session: string | undefined
  const post = async (body: unknown, id: number | undefined): Promise<Record<string, unknown> | undefined> => {
    const response = await fetch(transport.server_url, { method: 'POST', headers: { ...base, ...(session === undefined ? {} : { 'mcp-session-id': session }) }, body: JSON.stringify(body), signal })
    if (response.status === 401 || response.status === 403) throw new TestFailure('unauthorized', `The server refused the sign-in (${String(response.status)}). Check the ${headerToFix(headers)} header.`, headerToFix(headers))
    if (response.status === 404) throw new TestFailure('not_found', 'The server answered "not found". Check the address.')
    if (!response.ok) throw new TestFailure('unreachable', `The server answered with an error (${String(response.status)}).`)
    session = response.headers.get('mcp-session-id') ?? session
    if (id === undefined) return undefined
    const message = messageWithId(await response.text(), response.headers.get('content-type') ?? '', id)
    if (message === undefined) throw new TestFailure('invalid', 'The server did not answer like an MCP server.')
    return message
  }
  try {
    await post(initializeRequest, 1)
    await post({ jsonrpc: '2.0', method: 'notifications/initialized' }, undefined)
    const message = await post({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: tool, arguments: args } }, 2)
    if (message?.['error'] !== undefined) {
      const err = message['error'] as Record<string, unknown>
      const msg = typeof err['message'] === 'string' ? err['message'] : 'The tool call failed.'
      return { ok: false, error: { code: 'invalid', message: msg } }
    }
    return { ok: true, result: message?.['result'] ?? null }
  } finally {
    if (session !== undefined) void fetch(transport.server_url, { method: 'DELETE', headers: { ...base, 'mcp-session-id': session }, signal: AbortSignal.timeout(2000) }).catch(() => undefined)
  }
}

async function callStdio(transport: OAIMcpStdioTransport, tool: string, args: Record<string, unknown>, signal: AbortSignal): Promise<McpCallResult> {
  const env = transport.env ?? {}
  const secrets = Object.values(env)
  return await new Promise<McpCallResult>((resolve) => {
    let child: ReturnType<typeof spawn>
    try {
      child = spawn(transport.command, transport.args ?? [], { env: { PATH: process.env['PATH'] ?? '', HOME: process.env['HOME'] ?? tmpdir(), ...env }, cwd: tmpdir(), stdio: ['pipe', 'pipe', 'pipe'] })
    } catch { resolve({ ok: false, error: { code: 'command_failed', message: 'The command could not be started.' } }); return }
    let stderr = ''
    let buffer = ''
    let done = false
    const finish = (result: McpCallResult): void => { if (done) return; done = true; signal.removeEventListener('abort', onAbort); child.kill('SIGKILL'); resolve(result) }
    const send = (message: unknown): void => { child.stdin?.write(`${JSON.stringify(message)}\n`) }
    const onAbort = (): void => { finish({ ok: false, error: { code: 'timeout', message: 'The server did not answer in time.' } }) }
    signal.addEventListener('abort', onAbort)
    const onMessage = (message: Record<string, unknown>): void => {
      if (message['id'] === undefined) return
      if (message['id'] === 1) {
        if (message['error'] !== undefined) { finish({ ok: false, error: { code: 'invalid', message: 'The server refused the MCP handshake.' } }); return }
        send({ jsonrpc: '2.0', method: 'notifications/initialized' })
        send({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: tool, arguments: args } })
        return
      }
      if (message['id'] === 2) {
        if (message['error'] !== undefined) {
          const err = message['error'] as Record<string, unknown>
          finish({ ok: false, error: { code: 'invalid', message: typeof err['message'] === 'string' ? err['message'] : 'The tool call failed.' } })
          return
        }
        finish({ ok: true, result: message['result'] ?? null })
      }
    }
    child.stdout?.on('data', (chunk: Buffer) => {
      buffer += chunk.toString('utf8')
      let index = buffer.indexOf('\n')
      while (index >= 0) { const line = buffer.slice(0, index).trim(); buffer = buffer.slice(index + 1); index = buffer.indexOf('\n'); if (line === '') continue; try { onMessage(JSON.parse(line) as Record<string, unknown>) } catch { /* ignore */ } }
    })
    child.stderr?.on('data', (chunk: Buffer) => { if (stderr.length < 4000) stderr += chunk.toString('utf8') })
    child.stdin?.on('error', () => undefined)
    child.on('error', (error: NodeJS.ErrnoException) => { finish({ ok: false, error: { code: 'command_failed', message: error.code === 'ENOENT' ? 'Command not found on the Agentry server.' : 'The command could not be started.' } }) })
    child.on('close', () => { finish({ ok: false, error: { code: 'command_failed', message: maskValues(stderr, secrets).trim().slice(0, 300) || 'The command stopped before it answered.' } }) })
    send(initializeRequest)
  })
}

/** Connect to an MCP server, call one tool, disconnect. */
export async function callMcpTool(transport: unknown, tool: string, args: Record<string, unknown>, secretValues: readonly string[] = [], timeoutMs = MCP_TEST_TIMEOUT_MS): Promise<McpCallResult> {
  const problem = validateMcpTool({ type: 'mcp', server_label: 'test', transport: transport as OAIMcpHttpTransport }, 0)
  if (problem !== undefined) return { ok: false, error: { code: 'invalid', message: problem.replace(/^agent\.tools\[0\] \(mcp\): /u, '') } }
  if (typeof tool !== 'string' || tool.trim() === '') return { ok: false, error: { code: 'invalid', message: 'tool is required' } }
  const checked = transport as OAIMcpHttpTransport | OAIMcpStdioTransport
  const controller = new AbortController()
  const timer = setTimeout(() => { controller.abort() }, timeoutMs)
  try {
    return checked.type === 'http' ? await callHttp(checked, tool, args, controller.signal) : await callStdio(checked, tool, args, controller.signal)
  } catch (error) {
    if (error instanceof TestFailure) return { ok: false, error: { code: error.code, message: error.message, ...(error.header === undefined ? {} : { header: error.header }) } }
    if (controller.signal.aborted) return { ok: false, error: { code: 'timeout', message: 'The server did not answer in time.' } }
    return { ok: false, error: { code: 'unreachable', message: maskValues('The server could not be reached.', secretValues) } }
  } finally {
    clearTimeout(timer)
  }
}
