/**
 * Live browser view, take-over, input, and the take-over gate for browser tools.
 *
 * Moved out of `gateway.ts` unchanged; `host` is the gateway's closures (`GatewayHost`).
 */

import type { IncomingMessage, ServerResponse } from 'node:http'
import type {} from '@deepseek-ai/dsh-agent-default-model'
import type {} from '@deepseek-ai/dsh-tools'
import type {} from '@deepseek-ai/dsh-llm'
import { badRequest, json, readBody, routeParam } from '../http.ts'
import { BrowserLiveError, recordingsDirOf, type LiveEvent } from '../sandbox/browser-live.ts'
import { parseInputEvents } from '../sandbox/browser-input.ts'
import { browserLookNote, browserToolGate, type BrowserGateDecision } from '../sandbox/browser-control.ts'
import { browserPorts, browserMode } from '../mount-browser.ts'
import { startHostLive } from '../browser/host-live.ts'
import { isBotAgent } from '../agent-kind.ts'
import { configOf } from '../session-resource.ts'
import { writeEvent, writeSSEHeaders } from '../sse.ts'
import type { OwnerId } from '../auth/authenticator.ts'
import type { GatewayHost } from './host.ts'

/** Live browser view, take-over, input, and the take-over gate for browser tools. */
export class BrowserRoutes {
  constructor(private readonly host: Pick<GatewayHost, 'browserDefault' | 'browserLive' | 'requireSession' | 'sandboxOfSession' | 'startBrowserRelay'>) {}

  /**
   * `GET /agents/sessions/{id}/browser/live`: the chat's browser as SSE `frame` events (base64 JPEG, url,
   * title), `idle` events with a `reason` while there is nothing to show, and `pointer` (`action` move, down or up, `x`, `y`) and `focus` (`x`, `y`, `width`, `height`) events for the agent's cursor (viewport CSS px, never replayed). Read-only; the relay runs in the
   * sandbox, so no sandbox address or key reaches the client.
   */
  async streamBrowserLive(req: IncomingMessage, res: ServerResponse, params: Record<string, string>, owner: OwnerId): Promise<void> {
    const sessionId = routeParam(params, 'session_id')
    const row = await this.host.requireSession(res, owner, sessionId)
    if (!row) return
    const sandbox = await this.host.sandboxOfSession(owner, sessionId)
    const sandboxId = sandbox?.record.provider_metadata['sandbox_id']
    const send = (event: LiveEvent): void => {
      if (res.writableEnded || res.destroyed) return
      if (event.kind === 'frame') writeEvent(res, 'frame', { data: event.data, url: event.url, title: event.title, width: event.width ?? null, height: event.height ?? null, timestamp: event.ts })
      else if (event.kind === 'idle') writeEvent(res, 'idle', { reason: event.reason })
      else if (event.kind === 'control') writeEvent(res, 'control', event.controlled ? { controlled: true, since: event.since } : { controlled: false, reason: event.reason })
      else if (event.kind === 'pointer') writeEvent(res, 'pointer', { action: event.action, x: event.x, y: event.y, timestamp: event.ts })
      else if (event.kind === 'focus') writeEvent(res, 'focus', { x: event.x, y: event.y, width: event.width, height: event.height, timestamp: event.ts })
      else res.end()
    }
    let detach: (() => void) | undefined
    if (sandbox !== undefined && sandboxId !== undefined && browserMode(configOf(row).agent, this.host.browserDefault) !== 'off') {
      const envd = sandbox.provider.api(owner).envd(sandboxId)
      const port = browserPorts.portOf(sandboxId, sessionId)
      try {
        writeSSEHeaders(res)
        detach = this.host.browserLive.attach(
          { owner, sessionId, environmentId: sandbox.record.id },
          () => this.host.startBrowserRelay(envd, port, this.host.browserLive.intervalMs, sandbox.record.provider_metadata['workspace_directory'] === undefined ? undefined : recordingsDirOf(sandbox.record.provider_metadata['workspace_directory'])),
          send,
        )
      } catch (error) {
        if (error instanceof BrowserLiveError) {
          writeEvent(res, 'error', { code: error.code, message: error.message })
          res.end()
          return
        }
        throw error
      }
    } else if (sandbox === undefined && process.env['AGENTRY_BROWSER_URL'] && process.env['AGENTRY_BROWSER_TOKEN'] && browserMode(configOf(row).agent, this.host.browserDefault) !== 'off') {
      // A chat on This computer in the desktop app: the app's own browser, shown as pictures.
      const agent = configOf(row).agent as { id?: string; metadata?: Record<string, string> | null } | undefined
      const keys = [...(agent?.id !== undefined && isBotAgent(agent) ? [agent.id] : []), sessionId]
      writeSSEHeaders(res)
      detach = startHostLive({ url: process.env['AGENTRY_BROWSER_URL'], token: process.env['AGENTRY_BROWSER_TOKEN'], keys, send })
    } else {
      writeSSEHeaders(res)
      send({ kind: 'idle', reason: sandbox === undefined ? 'not_sandbox' : 'browser_off' })
    }
    const ping = setInterval(() => { if (!res.writableEnded) res.write(': ping\n\n') }, 20_000)
    req.on('close', () => {
      clearInterval(ping)
      detach?.()
    })
  }

  /**
   * `POST /agents/sessions/{id}/browser/control` with `action` `take` (optional `force`) or `release`
   * (optional `control_id`): the user takes control of the chat's browser from the agent, or hands it back.
   * Taking needs an open live view of a sandbox chat whose agent has the browser.
   */
  async browserControl(req: IncomingMessage, res: ServerResponse, params: Record<string, string>, owner: OwnerId): Promise<void> {
    const sessionId = routeParam(params, 'session_id')
    const row = await this.host.requireSession(res, owner, sessionId)
    if (!row) return
    const body = await readBody(req)
    const action = body['action']
    if (action === 'release') {
      const controlId = typeof body['control_id'] === 'string' ? body['control_id'] : undefined
      this.host.browserLive.releaseControl(owner, sessionId, controlId)
      json(res, 200, { object: 'session.browser_control', session_id: sessionId, controlled: this.host.browserLive.controlled(sessionId) })
      return
    }
    if (action !== 'take') {
      badRequest(res, 'action must be "take" or "release"')
      return
    }
    if (await this.host.sandboxOfSession(owner, sessionId) === undefined || browserMode(configOf(row).agent, this.host.browserDefault) === 'off') {
      json(res, 409, { error: { type: 'invalid_request_error', code: 'browser_unavailable', message: process.env['AGENTRY_BROWSER_URL'] ? 'You can watch the app\'s browser, but taking control of it is not built yet.' : 'This chat has no browser to control.' } })
      return
    }
    try {
      const grant = this.host.browserLive.takeControl(owner, sessionId, body['force'] === true)
      json(res, 200, {
        object: 'session.browser_control', session_id: sessionId, controlled: true,
        control_id: grant.controlId, since: grant.since, idle_timeout_seconds: Math.round(grant.idleTimeoutMs / 1000),
      })
    } catch (error) {
      if (!(error instanceof BrowserLiveError)) throw error
      json(res, error.status, { error: { type: 'invalid_request_error', code: error.code, message: error.message } })
    }
  }

  /**
   * `POST /agents/sessions/{id}/browser/input` with `control_id` and `events` (at most 50): the user's mouse,
   * wheel, keys, text and page size, in the page's CSS pixels, sent to the page through the relay.
   */
  async browserInput(req: IncomingMessage, res: ServerResponse, params: Record<string, string>, owner: OwnerId): Promise<void> {
    const sessionId = routeParam(params, 'session_id')
    const row = await this.host.requireSession(res, owner, sessionId)
    if (!row) return
    const body = await readBody(req)
    const events = parseInputEvents(body['events'])
    if (typeof events === 'string') {
      badRequest(res, events)
      return
    }
    try {
      this.host.browserLive.input(owner, sessionId, typeof body['control_id'] === 'string' ? body['control_id'] : '', events)
      json(res, 200, { object: 'session.browser_input', accepted: events.length })
    } catch (error) {
      if (!(error instanceof BrowserLiveError)) throw error
      json(res, error.status, { error: { type: 'invalid_request_error', code: error.code, message: error.message } })
    }
  }

  /** The pre-execute decision for a browser tool call while the user may have control (`browser-control.ts`). */
  browserToolGate(sessionId: string, name: string, signal?: AbortSignal): Promise<BrowserGateDecision> {
    return browserToolGate(this.host.browserLive, sessionId, name, signal)
  }

  /** The note to put in front of a browser look's result right after a hand-back, if any. */
  browserLookNote(sessionId: string, name: string, isError: boolean): string | undefined {
    return browserLookNote(this.host.browserLive, sessionId, name, isError)
  }
}
