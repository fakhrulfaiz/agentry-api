/** Passing a WebSocket on to another server: the upgrade is asked for there, then the two sockets are piped. */
import { request as httpRequest, type IncomingMessage } from 'node:http'
import { request as httpsRequest } from 'node:https'
import type { Duplex } from 'node:stream'

/** Answers a plain HTTP error on an upgrade socket and closes it. */
export function refuseUpgrade(socket: Duplex, status: number, code: string, message: string): void {
  const body = JSON.stringify({ error: { type: 'invalid_request_error', code, message } })
  const reason = ({ 400: 'Bad Request', 401: 'Unauthorized', 403: 'Forbidden', 404: 'Not Found', 409: 'Conflict', 502: 'Bad Gateway' } as Record<number, string>)[status] ?? 'Error'
  socket.end(`HTTP/1.1 ${String(status)} ${reason}\r\nContent-Type: application/json\r\nContent-Length: ${String(Buffer.byteLength(body))}\r\nConnection: close\r\n\r\n${body}`)
}

export interface PipeTarget {
  url: string | URL
  headers: Record<string, string>
  /** What the caller is told when the other server does not answer. */
  problem: string
  /** The other server said no; `true` when this answered the caller itself. */
  refused?(status: number): boolean
  /** The two are connected; `end` closes both. The function it returns runs when they are apart again. */
  opened?(end: () => void): () => void
}

export function pipeUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer, target: PipeTarget): void {
  const headers: Record<string, string | string[]> = { ...target.headers, connection: 'Upgrade', upgrade: 'websocket' }
  for (const [name, value] of Object.entries(req.headers)) {
    if (name.startsWith('sec-websocket-') && value !== undefined) headers[name] = value
  }
  const url = new URL(target.url)
  const upstream = (url.protocol === 'https:' ? httpsRequest : httpRequest)(url, { method: 'GET', headers })
  upstream.on('error', () => {
    if (!socket.destroyed && !socket.writableEnded) refuseUpgrade(socket, 502, 'sandbox_unreachable', target.problem)
    upstream.destroy()
  })
  upstream.on('response', (res) => {
    res.resume()
    if (target.refused?.(res.statusCode ?? 0) === true || socket.destroyed) return
    refuseUpgrade(socket, 502, 'sandbox_unreachable', `Agentry Sandbox answered ${String(res.statusCode)}.`)
  })
  upstream.on('upgrade', (res, upSocket, upHead) => {
    const lines = [`HTTP/1.1 ${String(res.statusCode)} ${res.statusMessage ?? 'Switching Protocols'}`]
    for (let i = 0; i < res.rawHeaders.length; i += 2) lines.push(`${res.rawHeaders[i]}: ${res.rawHeaders[i + 1]}`)
    socket.write(`${lines.join('\r\n')}\r\n\r\n`)
    if (upHead.length > 0) socket.write(upHead)
    if (head.length > 0) upSocket.write(head)
    let apart: (() => void) | undefined
    const close = (): void => { socket.destroy(); upSocket.destroy(); apart?.(); apart = undefined }
    socket.on('error', close).on('close', close)
    upSocket.on('error', close).on('close', close)
    // The caller may be gone since it asked.
    if (socket.destroyed) return close()
    apart = target.opened?.(close)
    socket.pipe(upSocket)
    upSocket.pipe(socket)
  })
  upstream.end()
}
