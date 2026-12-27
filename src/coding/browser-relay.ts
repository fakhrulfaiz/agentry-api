/**
 * The chat's browser for one run of an agent that calls MCP servers itself (Codex, the ACP agents): an MCP server on
 * 127.0.0.1 that passes each message to the browser through the API. The browser's own address and key never leave the
 * API; the agent gets this server's address and a token that only this run's relay accepts, gone when the run ends.
 */
import { randomBytes, timingSafeEqual } from 'node:crypto'
import { createServer, type IncomingMessage } from 'node:http'
import type { AddressInfo } from 'node:net'
import type { RunHost } from './adapter.ts'

/** The server name every agent sees, so its calls read `mcp__browser__…` like Agentry's own. */
export const RELAY_NAME = 'browser'
/** The environment variable that holds the token for an agent that reads it from there (Codex). */
export const RELAY_TOKEN_ENV = 'AGENTRY_BROWSER_TOKEN'
/** The same for the screen's relay. */
export const SCREEN_TOKEN_ENV = 'AGENTRY_SCREEN_RUN_TOKEN'

/** For the chat's own Agentry tools. */
export const TOOLS_TOKEN_ENV = 'AGENTRY_TOOLS_TOKEN'

export const MAX_RELAY_BODY = 8 * 1024 * 1024

export interface BrowserRelay {
  url: string
  token: string
  close(): Promise<void>
}

async function readBody(req: IncomingMessage): Promise<string | undefined> {
  const parts: Buffer[] = []
  let size = 0
  for await (const chunk of req) {
    size += (chunk as Buffer).length
    if (size > MAX_RELAY_BODY) return undefined
    parts.push(chunk as Buffer)
  }
  return Buffer.concat(parts).toString('utf8')
}

/** What a relay answers to one posted body: a JSON-RPC message or a batch. */
export async function answerRelayed(body: string | undefined, call: NonNullable<RunHost['browser']>, onToolCall?: () => void): Promise<{ status: number; body?: string }> {
  const answer = async (message: Record<string, unknown>): Promise<Record<string, unknown> | undefined> => {
    if (message['method'] === 'tools/call') onToolCall?.()
    try {
      return await call(message)
    } catch {
      return message['id'] === undefined ? undefined : { jsonrpc: '2.0', id: message['id'], error: { code: -32000, message: 'The tool server did not answer.' } }
    }
  }
  let parsed: unknown
  try { parsed = body === undefined ? undefined : JSON.parse(body) } catch { parsed = undefined }
  const messages = Array.isArray(parsed) ? parsed : [parsed]
  if (parsed === undefined || messages.some(message => typeof message !== 'object' || message === null)) return { status: 400 }
  const replies = (await Promise.all((messages as Array<Record<string, unknown>>).map(answer))).filter(reply => reply !== undefined)
  return replies.length === 0 ? { status: 202 } : { status: 200, body: JSON.stringify(Array.isArray(parsed) ? replies : replies[0]) }
}

/** @returns a running relay to `call`; `onToolCall` hears each `tools/call` that goes through. */
export async function openBrowserRelay(call: NonNullable<RunHost['browser']>, onToolCall?: () => void): Promise<BrowserRelay> {
  const token = randomBytes(32).toString('base64url')
  const expected = Buffer.from(`Bearer ${token}`)
  const server = createServer((req, res) => {
    void (async () => {
      const auth = Buffer.from(req.headers.authorization ?? '')
      if (auth.length !== expected.length || !timingSafeEqual(auth, expected)) { res.writeHead(401).end(); return }
      if ((req.url ?? '').split('?')[0] !== '/mcp') { res.writeHead(404).end(); return }
      if (req.method === 'DELETE') { res.writeHead(200).end(); return }
      if (req.method !== 'POST') { res.writeHead(405, { allow: 'POST, DELETE' }).end(); return }
      const { status, body } = await answerRelayed(await readBody(req), call, onToolCall)
      if (body === undefined) res.writeHead(status).end()
      else res.writeHead(status, { 'content-type': 'application/json' }).end(body)
    })().catch(() => { if (!res.headersSent) res.writeHead(500).end() })
  })
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => { server.off('error', reject); resolve() })
  })
  const { port } = server.address() as AddressInfo
  return {
    url: `http://127.0.0.1:${String(port)}/mcp`,
    token,
    close: () => new Promise<void>((resolve) => { server.closeAllConnections(); server.close(() => resolve()) }),
  }
}
