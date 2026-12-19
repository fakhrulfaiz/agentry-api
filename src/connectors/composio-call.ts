/**
 * One Composio meta-tool call made by the API itself with the owner's consumer key (no session, no model):
 * `initialize`, then `tools/call`. Used by the Agentry app tools (look up apps and actions, start a connection)
 * and the connection watcher. The key is only sent as a header and never logged.
 */
import { parseRpcBody, type ConnectionProblem } from './composio-status.ts'

const TIMEOUT_MS = 20_000

/** The JSON body a Composio meta tool answers with. */
export interface ComposioBody {
  successful?: boolean
  error?: unknown
  data?: Record<string, unknown>
}

export type ComposioCallResult = { ok: true; body: ComposioBody } | { ok: false; reason: ConnectionProblem }

/**
 * @param key - the owner's consumer key.
 * @param url - Composio's MCP endpoint.
 * @param name - meta tool name, for example `COMPOSIO_SEARCH_TOOLS`.
 * @param args - the tool's arguments.
 * @param fetchImpl - replaceable for tests.
 * @returns the answer's JSON body, or why the call could not be made (`rejected`: the key was refused).
 */
export async function callComposio(key: string, url: string, name: string, args: unknown, fetchImpl: typeof fetch = fetch, limits: { timeoutMs?: number; signal?: AbortSignal } = {}): Promise<ComposioCallResult> {
  const stop = (): AbortSignal => {
    const timeout = AbortSignal.timeout(limits.timeoutMs ?? TIMEOUT_MS)
    return limits.signal === undefined ? timeout : AbortSignal.any([limits.signal, timeout])
  }
  const rpc = (body: unknown, session?: string): Promise<Response> => fetchImpl(url, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      'x-consumer-api-key': key,
      ...(session ? { 'mcp-session-id': session } : {}),
    },
    body: JSON.stringify(body),
    signal: stop(),
  })
  const refused = (res: Response): boolean => res.status === 401 || res.status === 403
  try {
    const init = await rpc({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'agentry-api', version: '1' } } })
    if (!init.ok) return { ok: false, reason: refused(init) ? 'rejected' : 'unavailable' }
    await init.body?.cancel().catch(() => undefined)
    const session = init.headers.get('mcp-session-id') ?? undefined
    const res = await rpc({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name, arguments: args } }, session)
    if (!res.ok) return { ok: false, reason: refused(res) ? 'rejected' : 'unavailable' }
    const message = parseRpcBody(await res.text()) as { error?: unknown; result?: { isError?: boolean; content?: Array<{ text?: unknown }> } }
    const text = message.result?.content?.[0]?.text
    if (message.error || typeof text !== 'string') return { ok: false, reason: 'unavailable' }
    return { ok: true, body: JSON.parse(text) as ComposioBody }
  } catch {
    return { ok: false, reason: 'unavailable' }
  }
}
