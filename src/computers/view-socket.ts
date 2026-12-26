/**
 * `GET /v1/agents/computers/view-socket?computer_id=&window=&kind=live|control`: a WebSocket to one window that a person
 * shares from their own computer. `live` is its video; `control` carries the person's mouse and keyboard, sealed between
 * their browser and Agentry Link, which asks at that computer and decides. This API checks whose computer it is and passes
 * the connection on to the sandbox service; it cannot read what `control` carries.
 */
import type { IncomingMessage } from 'node:http'
import type { Duplex } from 'node:stream'
import { SandboxApiError } from '@agentry/sandbox/client'
import { requireAnyRole, type Authenticator } from '../auth/authenticator.ts'
import { pipeUpgrade, refuseUpgrade } from '../gateway/upgrade.ts'
import type { Computers } from './computers.ts'

const COMPUTER = /^cmp_[0-9a-f]+$/u
const WINDOW = /^win_[a-z0-9]+$/u

/** The handler for `registerUpgrade`. */
export function viewSocketHandler(deps: { authenticator: Authenticator; computers: Pick<Computers, 'windowTarget'> }): (req: IncomingMessage, socket: Duplex, head: Buffer) => Promise<void> {
  return async (req, socket, head) => {
    socket.on('error', () => socket.destroy())
    try {
      const auth = requireAnyRole(await deps.authenticator.authenticate(req), ['agentry-user', 'agentry-admin'])
      if (!auth.ok) return refuseUpgrade(socket, auth.status, auth.code, auth.message)
      const query = new URL(req.url ?? '/', 'http://x').searchParams
      const [computer, window, kind] = [query.get('computer_id') ?? '', query.get('window') ?? '', query.get('kind') ?? 'live']
      if (!COMPUTER.test(computer) || !WINDOW.test(window) || (kind !== 'live' && kind !== 'control')) return refuseUpgrade(socket, 400, 'invalid_request', 'computer_id, window and kind (live or control) are required')
      pipeUpgrade(req, socket, head, {
        ...await deps.computers.windowTarget(auth.principal.owner, computer, window, kind),
        problem: 'The sandbox service is not reachable.',
        refused: (status) => {
          if (status !== 403 && status !== 404 && status !== 409) return false
          refuseUpgrade(socket, status, 'window_unavailable', status === 404 ? 'This window is not shared any more.' : 'This window cannot be controlled from here.')
          return true
        },
      })
    } catch (error: unknown) {
      if (socket.destroyed) return
      const missing = error instanceof SandboxApiError && error.status === 404
      refuseUpgrade(socket, missing ? 404 : 502, missing ? 'not_found' : 'sandbox_unreachable', missing ? 'There is no such computer.' : 'The sandbox service is not reachable.')
    }
  }
}
