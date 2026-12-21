/**
 * This computer's screen (desktop app only): the desktop shell serves cua-driver as an MCP endpoint and hands its address
 * and token to this process (`AGENTRY_SCREEN_URL`, `AGENTRY_SCREEN_TOKEN`). Every call goes through `gatedScreen` first:
 * the first one in a chat asks the person whether the screen may be used at all (at every level), and each call that acts
 * (click, type, open an app) is put to the chat's approval level and "Always allow" like any other tool. Reading the
 * screen asks nothing after that first answer. The shell adds its own rules (it waits while the person uses the computer,
 * and its tray can stop all screen use). An agent (Claude Code, Codex) reaches it the same way, through its run's relay.
 */
import type { ApprovalOutcome } from '@deepseek-ai/dsh-user-approval/types'
import type { ExternalApproval } from '../approvals/approval-bridge.ts'

/** The server name every caller sees (`mcp__screen__click`). */
export const SCREEN_NAME = 'screen'

/** The tool name of the first question in a chat; it asks at every level (`ALWAYS_ASK_TOOLS`). */
export const USE_SCREEN = 'use_screen'

/** Calls that only look: they ask nothing once the screen is allowed in the chat. */
export const SCREEN_READS: ReadonlySet<string> = new Set([
  'list_apps', 'list_windows', 'get_window_state', 'get_accessibility_tree', 'get_desktop_state', 'get_screen_size',
  'get_cursor_position', 'zoom', 'screenshot', 'check_permissions', 'start_session', 'end_session', 'get_session_state',
  'get_agent_cursor_state', 'set_agent_cursor_enabled', 'set_agent_cursor_motion', 'move_cursor',
])

export const SCREEN_NOTE = 'You can use this computer\'s screen: the mcp__screen__ tools (cua-driver). It is the person\'s own computer, and they may be using it. Use it only for desktop apps; for web pages use your browser. Find the app with list_apps or list_windows, or open it with launch_app; read a window with get_window_state and act on its elements with the app\'s pid and window_id, so the person keeps their mouse and keyboard. Each action may be put to the person first.'

/** The screen endpoint the desktop app gave this process, or `undefined` (no desktop app, or a build without the helper). */
export function appScreen(env: Record<string, string | undefined> = process.env): { url: string; token: string } | undefined {
  const url = env['AGENTRY_SCREEN_URL']
  const token = env['AGENTRY_SCREEN_TOKEN']
  return url === undefined || url === '' || token === undefined || token === '' ? undefined : { url, token }
}

const text = (value: unknown, max = 80): string => {
  const plain = typeof value === 'string' ? value.replace(/\s+/gu, ' ').trim() : ''
  return plain.length > max ? `${plain.slice(0, max - 1)}…` : plain
}

/** What a person reads on the approval card for one action. */
export function screenPrompt(name: string, args: Record<string, unknown>): string {
  const target = text(args['element_label'] ?? args['label'] ?? args['title'] ?? args['window_title'] ?? args['app'] ?? args['name'], 60)
  const on = target === '' ? '' : ` "${target}"`
  switch (name) {
    case 'click': case 'double_click': case 'right_click': return `${name === 'click' ? 'Click' : name === 'double_click' ? 'Double-click' : 'Right-click'}${on} on your screen`
    case 'type_text': return `Type "${text(args['text'])}" on your screen`
    case 'press_key': return `Press ${text(args['key'], 30)} on your screen`
    case 'hotkey': return `Press ${Array.isArray(args['keys']) ? args['keys'].map(key => text(key, 12)).join('+') : text(args['keys'], 30)} on your screen`
    case 'launch_app': return `Open ${target === '' ? 'an app' : target} on your computer`
    case 'scroll': return `Scroll${on} on your screen`
    case 'drag': return 'Drag on your screen'
    case 'bring_to_front': return `Bring${on === '' ? ' a window' : on} to the front`
    default: return `Use your screen: ${name}`
  }
}

/** Chats where the person allowed the screen, since this API started (a restart asks again). */
const allowedChats = new Set<string>()

/** For tests. */
export function forgetScreenAnswers(): void { allowedChats.clear() }

export interface GatedScreenInput {
  target: { url: string; token: string }
  /** The chat the question shows in. */
  sessionId: string
  /** Set for an agent's run, so the question shows while the chat has no turn open. */
  runId?: string | undefined
  ask(sessionId: string, request: ExternalApproval): Promise<ApprovalOutcome>
  signal: AbortSignal
  request?: typeof fetch
}

/** @returns the caller of the screen for one chat or run: one JSON-RPC message in, its reply out, the person asked first. */
export function gatedScreen(input: GatedScreenInput): (message: Record<string, unknown>) => Promise<Record<string, unknown> | undefined> {
  const send = input.request ?? fetch
  const forward = async (message: Record<string, unknown>): Promise<Record<string, unknown> | undefined> => {
    const res = await send(input.target.url, {
      method: 'POST',
      headers: { authorization: `Bearer ${input.target.token}`, 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify(message),
      signal: AbortSignal.any([input.signal, AbortSignal.timeout(120_000)]),
    })
    if (message['id'] === undefined || res.status === 202) return undefined
    if (!res.ok) throw new Error('the screen did not answer')
    return await res.json() as Record<string, unknown>
  }
  const refusal = (id: unknown, words: string): Record<string, unknown> => ({ jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: words }], isError: true } })
  const ask = (toolName: string, prompt: string, args: Record<string, unknown>, callId?: string): Promise<ApprovalOutcome> => input.ask(input.sessionId, {
    source: `screen:${input.runId ?? input.sessionId}`, ...(input.runId === undefined ? {} : { runId: input.runId }),
    toolName, prompt, input: args, ...(callId === undefined ? {} : { callId }), signal: input.signal,
  })
  return async (message) => {
    if (message['method'] !== 'tools/call') return forward(message)
    const params = typeof message['params'] === 'object' && message['params'] !== null ? message['params'] as Record<string, unknown> : {}
    const name = typeof params['name'] === 'string' ? params['name'] : ''
    const args = typeof params['arguments'] === 'object' && params['arguments'] !== null ? params['arguments'] as Record<string, unknown> : {}
    if (!allowedChats.has(input.sessionId)) {
      const answer = await ask(USE_SCREEN, 'Use your screen in this chat: see your windows, and click and type in your apps', {})
      if (answer !== 'allowed-once') return refusal(message['id'], 'The person did not let you use their screen. Do not try again; say what you could not do.')
      allowedChats.add(input.sessionId)
    }
    if (!SCREEN_READS.has(name)) {
      const answer = await ask(`screen_${name}`, screenPrompt(name, args), args)
      if (answer !== 'allowed-once') return refusal(message['id'], answer === 'rejected' ? `The person did not allow ${name}. Do not try it another way; say what you could not do.` : `${name} was not answered.`)
    }
    return forward(message)
  }
}
