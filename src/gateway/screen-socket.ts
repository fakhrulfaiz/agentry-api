/**
 * `GET /v1/agents/screen-socket?environment_id=<id>`: a WebSocket to a desktop sandbox's VNC (websockify, port 6080).
 * The API authenticates like any request, checks the environment is the caller's and a desktop, then opens the
 * WebSocket upgrade to Agentry Sandbox's port proxy (with the service credentials) and pipes the two sockets.
 * Failures before the upgrade answer a plain HTTP response and close.
 */
import type { IncomingMessage } from 'node:http'
import type { Duplex } from 'node:stream'
import { requireAnyRole, type Authenticator, type OwnerId } from '../auth/authenticator.ts'
import { isDesktopEnvironment } from '../environment/browser-image.ts'
import type { AgentrySandboxProvider } from '../sandbox/agentry-sandbox-provider.ts'
import type { EnvironmentRecord } from '../environment-types.ts'
import { pipeUpgrade, refuseUpgrade } from './upgrade.ts'

/** The websockify port in the Desktop image. */
export const SCREEN_SOCKET_PORT = 6080

export interface ScreenSocketDeps {
  authenticator: Authenticator
  environment: (owner: OwnerId, id: string) => Promise<EnvironmentRecord | undefined>
  provider: () => AgentrySandboxProvider | undefined
}

/** The handler for `registerUpgrade`. */
export function screenSocketHandler(deps: ScreenSocketDeps): (req: IncomingMessage, socket: Duplex, head: Buffer) => Promise<void> {
  return async (req, socket, head) => {
    socket.on('error', () => socket.destroy())
    try {
      const auth = requireAnyRole(await deps.authenticator.authenticate(req), ['agentry-user', 'agentry-admin'])
      if (!auth.ok) return refuseUpgrade(socket, auth.status, auth.code, auth.message)
      const owner = auth.principal.owner
      const environmentId = new URL(req.url ?? '/', 'http://x').searchParams.get('environment_id') ?? ''
      const record = environmentId === '' ? undefined : await deps.environment(owner, environmentId)
      const provider = deps.provider()
      const sandboxId = record?.provider_metadata['sandbox_id']
      if (record === undefined || provider === undefined || record.provider !== 'sandbox' || sandboxId === undefined) return refuseUpgrade(socket, 404, 'environment_not_found', 'environment not found')
      if (!isDesktopEnvironment(record)) return refuseUpgrade(socket, 409, 'not_a_desktop', 'This environment has no screen.')
      const target = provider.portTarget(owner, sandboxId, SCREEN_SOCKET_PORT, '')
      pipeUpgrade(req, socket, head, { url: target.url, headers: target.headers, problem: 'Agentry Sandbox could not open the screen.' })
    } catch {
      refuseUpgrade(socket, 502, 'sandbox_unreachable', 'Agentry Sandbox could not open the screen.')
    }
  }
}
