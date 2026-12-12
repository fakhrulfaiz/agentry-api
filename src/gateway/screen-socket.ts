/**
 * `GET /v1/agents/screen-socket?environment_id=<id>`: a WebSocket to a desktop sandbox's VNC (websockify, port 6080).
 * The API authenticates like any request, checks the environment is the caller's and a desktop, then opens the
 * WebSocket upgrade to Agentry Sandbox's port proxy (with the service credentials) and pipes the two sockets.
 * Failures before the upgrade answer a plain HTTP response and close.
 */
import { request as httpRequest, type IncomingMessage } from 'node:http'
import { request as httpsRequest } from 'node:https'
import type { Duplex } from 'node:stream'
import { requireAnyRole, type Authenticator, type OwnerId } from '../auth/authenticator.ts'
import { isDesktopEnvironment } from '../environment/browser-image.ts'
import type { AgentrySandboxProvider } from '../sandbox/agentry-sandbox-provider.ts'
import type { EnvironmentRecord } from '../environment-types.ts'

/** The websockify port in the Desktop image. */
export const SCREEN_SOCKET_PORT = 6080

export interface ScreenSocketDeps {
  authenticator: Authenticator
  environment: (owner: OwnerId, id: string) => Promise<EnvironmentRecord | undefined>
  provider: () => AgentrySandboxProvider | undefined
}

/** Answers a plain HTTP error on an upgrade socket and closes it. */
function refuse(socket: Duplex, status: number, code: string, message: string): void {
  const body = JSON.stringify({ error: { type: 'invalid_request_error', code, message } })
  const reason = ({ 400: 'Bad Request', 401: 'Unauthorized', 403: 'Forbidden', 404: 'Not Found', 409: 'Conflict', 502: 'Bad Gateway' } as Record<number, string>)[status] ?? 'Error'
  socket.end(`HTTP/1.1 ${String(status)} ${reason}\r\nContent-Type: application/json\r\nContent-Length: ${String(Buffer.byteLength(body))}\r\nConnection: close\r\n\r\n${body}`)
}

/** The handler for `registerUpgrade`. */
export function screenSocketHandler(deps: ScreenSocketDeps): (req: IncomingMessage, socket: Duplex, head: Buffer) => Promise<void> {
  return async (req, socket, head) => {
    socket.on('error', () => socket.destroy())
    try {
      const auth = requireAnyRole(await deps.authenticator.authenticate(req), ['agentry-user', 'agentry-admin'])
      if (!auth.ok) return refuse(socket, auth.status, auth.code, auth.message)
      const owner = auth.principal.owner
      const environmentId = new URL(req.url ?? '/', 'http://x').searchParams.get('environment_id') ?? ''
      const record = environmentId === '' ? undefined : await deps.environment(owner, environmentId)
      const provider = deps.provider()
      const sandboxId = record?.provider_metadata['sandbox_id']
      if (record === undefined || provider === undefined || record.provider !== 'sandbox' || sandboxId === undefined) return refuse(socket, 404, 'environment_not_found', 'environment not found')
      if (!isDesktopEnvironment(record)) return refuse(socket, 409, 'not_a_desktop', 'This environment has no screen.')
      const target = provider.portTarget(owner, sandboxId, SCREEN_SOCKET_PORT, '')
      const headers: Record<string, string | string[]> = { ...target.headers, connection: 'Upgrade', upgrade: 'websocket' }
      for (const [name, value] of Object.entries(req.headers)) {
        if (name.startsWith('sec-websocket-') && value !== undefined) headers[name] = value
      }
      const url = new URL(target.url)
      const upstream = (url.protocol === 'https:' ? httpsRequest : httpRequest)(url, { method: 'GET', headers })
      const fail = (): void => {
        if (!socket.destroyed && !socket.writableEnded) refuse(socket, 502, 'sandbox_unreachable', 'Agentry Sandbox could not open the screen.')
        upstream.destroy()
      }
      upstream.on('error', fail)
      upstream.on('response', (res) => {
        // The service refused the upgrade: pass its status on as a plain response.
        const body = JSON.stringify({ error: { type: 'invalid_request_error', code: 'sandbox_unreachable', message: `Agentry Sandbox answered ${String(res.statusCode)}.` } })
        res.resume()
        if (!socket.destroyed) socket.end(`HTTP/1.1 502 Bad Gateway\r\nContent-Type: application/json\r\nContent-Length: ${String(Buffer.byteLength(body))}\r\nConnection: close\r\n\r\n${body}`)
      })
      upstream.on('upgrade', (res, upSocket, upHead) => {
        const lines = [`HTTP/1.1 ${String(res.statusCode)} ${res.statusMessage ?? 'Switching Protocols'}`]
        for (let i = 0; i < res.rawHeaders.length; i += 2) lines.push(`${res.rawHeaders[i]}: ${res.rawHeaders[i + 1]}`)
        socket.write(`${lines.join('\r\n')}\r\n\r\n`)
        if (upHead.length > 0) socket.write(upHead)
        if (head.length > 0) upSocket.write(head)
        const close = (): void => { socket.destroy(); upSocket.destroy() }
        socket.on('error', close).on('close', close)
        upSocket.on('error', close).on('close', close)
        socket.pipe(upSocket)
        upSocket.pipe(socket)
      })
      upstream.end()
    } catch {
      refuse(socket, 502, 'sandbox_unreachable', 'Agentry Sandbox could not open the screen.')
    }
  }
}
