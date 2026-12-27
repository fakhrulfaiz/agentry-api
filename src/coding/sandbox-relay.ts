/**
 * The chat's own tools for an agent in a sandbox that calls MCP servers by address (Codex): a small server on the
 * sandbox's own loopback that passes each message over its pipes to the API, which answers it. The sandbox needs no way
 * to Agentry on the network and Agentry opens no port. The server takes only this run's token and ends with the run.
 */
import { randomBytes } from 'node:crypto'
import type { RunHost } from './adapter.ts'
import { answerRelayed, MAX_RELAY_BODY, type BrowserRelay } from './browser-relay.ts'
import { boundedLines, type SubprocessService } from './run.ts'

const START_MS = 15_000
const TOKEN_ENV = 'AGENTRY_RELAY_TOKEN'

/** Runs in the sandbox with its Node. A line out: `{port}`, then `{id, body}`; a line in: `{id, status, body}`. It ends when its input does. */
const SERVER = `
const http = require('node:http'), { timingSafeEqual } = require('node:crypto')
const want = Buffer.from('Bearer ' + process.env.${TOKEN_ENV}); delete process.env.${TOKEN_ENV}
const open = new Map(); let last = 0, rest = ''
const say = (value) => process.stdout.write(JSON.stringify(value) + '\\n')
const server = http.createServer((req, res) => {
  const auth = Buffer.from(req.headers.authorization || '')
  if (auth.length !== want.length || !timingSafeEqual(auth, want)) return res.writeHead(401).end()
  if ((req.url || '').split('?')[0] !== '/mcp') return res.writeHead(404).end()
  if (req.method === 'DELETE') return res.writeHead(200).end()
  if (req.method !== 'POST') return res.writeHead(405, { allow: 'POST, DELETE' }).end()
  const parts = []; let size = 0
  req.on('data', (part) => { size += part.length; if (size > ${String(MAX_RELAY_BODY)}) { res.writeHead(413).end(); req.destroy() } else parts.push(part) })
  req.on('end', () => { if (res.writableEnded) return; const id = ++last; open.set(id, res); res.on('close', () => open.delete(id)); say({ id, body: Buffer.concat(parts).toString('utf8') }) })
})
process.stdin.setEncoding('utf8')
process.stdin.on('data', (part) => {
  rest += part
  for (let at = rest.indexOf('\\n'); at >= 0; at = rest.indexOf('\\n')) {
    const line = rest.slice(0, at); rest = rest.slice(at + 1)
    const { id, status, body } = JSON.parse(line), res = open.get(id)
    if (res) body === undefined ? res.writeHead(status).end() : res.writeHead(status, { 'content-type': 'application/json' }).end(body)
  }
})
process.stdin.on('end', () => process.exit(0))
server.listen(0, '127.0.0.1', () => say({ port: server.address().port }))
`

interface Handle { stdin?: NodeJS.WritableStream; stdout?: NodeJS.ReadableStream; stderr?: NodeJS.ReadableStream; done: Promise<unknown>; terminate?: () => void }

/** @throws when it did not start within 15 seconds (a sandbox without Node). */
export async function openSandboxRelay(subprocess: SubprocessService, cwd: string, call: NonNullable<RunHost['agentry']>): Promise<BrowserRelay> {
  const token = randomBytes(32).toString('base64url')
  const child = subprocess.spawn({ argv: ['bash', '-lc', 'exec node -e "$1"', 'sh', SERVER], cwd, stdio: { stdin: 'pipe', stdout: 'pipe', stderr: 'pipe' }, graceMs: 1000, env: { [TOKEN_ENV]: token } }) as Handle
  child.stderr?.resume()
  child.stdin?.on('error', () => undefined)
  let closed = false
  const close = async (): Promise<void> => {
    if (closed) return
    closed = true
    child.stdin?.end()
    try { child.terminate?.() } catch { /* already gone */ }
    await child.done.catch(() => undefined)
  }
  // A line is a body in JSON: its quotes and line breaks are escaped once more.
  const lines = boundedLines(child.stdout!, MAX_RELAY_BODY * 2)
  const started = await Promise.race([
    lines.next().then(({ value }) => { try { return (JSON.parse(String(value)) as { port?: unknown }).port } catch { return undefined } }, () => undefined),
    new Promise<undefined>(resolve => setTimeout(() => { resolve(undefined) }, START_MS).unref()),
  ])
  if (typeof started !== 'number') {
    await close()
    throw new Error('The tool server did not start in the sandbox')
  }
  void (async () => {
    for await (const line of lines) {
      let asked: { id?: unknown; body?: unknown }
      try { asked = JSON.parse(line) as typeof asked } catch { continue }
      if (typeof asked.id !== 'number' || typeof asked.body !== 'string') continue
      void answerRelayed(asked.body, call).then((answer) => { if (!closed) child.stdin?.write(`${JSON.stringify({ id: asked.id, ...answer })}\n`) })
    }
  })().catch(() => undefined)
  return { url: `http://127.0.0.1:${String(started)}/mcp`, token, close }
}
