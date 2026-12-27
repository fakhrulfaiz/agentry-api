/**
 * Approval levels and "Always allow": which approval requests an agent or bot
 * answers on the user's behalf, and the key a remembered answer is stored under.
 *
 * Decision order for one request: the always-ask list asks; else a remembered
 * key approves; else level `full` approves, `edits` approves a file tool's
 * escalation inside the workspace; anything else asks as before.
 */

import { slugsInCall } from '../composio-grants.ts'
import { PROJECT_FILE_TOOL } from '../mount-project-file.ts'
import { innerTool } from '../on-demand-tools.ts'
import type { ApprovalMode } from '../types.ts'

export const APPROVAL_MODES: readonly ApprovalMode[] = ['ask', 'edits', 'full']
/** Most remembered keys one agent or bot keeps. */
export const ALWAYS_ALLOW_MAX = 50
const KEY_MAX = 600

/** Tools that ask at every level: secrets and sign-ins, going public, deleting a sandbox or computer. */
export const ALWAYS_ASK_TOOLS: ReadonlySet<string> = new Set(['secret_request', 'request_sign_in', 'publish_site', 'sandbox_delete', 'computer_delete', 'machine_delete'])

/** DSH file tools; `edits` lets their escalation to the workspace through. */
export const FILE_TOOLS: ReadonlySet<string> = new Set(['read', 'write', 'edit', 'apply_patch', 'read_image'])

/** The question before a person's own computer is used in a chat (`src/computers/gate.ts`). */
export const USE_COMPUTER = 'use_computer'

/** A command of an agent's program that asks to run without its fence. Remembered apart from the same command inside it. */
export const COMMAND_OUTSIDE = 'command_outside_folder'

const ESCALATION = /^escalate sandbox to ([a-z-]+)/u

/** The tool call behind an approval request, as seen before it ran. */
export interface CallInfo {
  name: string
  arguments: unknown
}

/** What a request is, for the decision and for "Always allow". */
export interface RequestInfo {
  /** Asks at every level. */
  alwaysAsk: boolean
  /** Keys an "Always allow" would store; absent when the request cannot be remembered. */
  keys?: string[]
  /** A file tool working inside the workspace (what `edits` lets through). */
  file: boolean
  /** Full access does not let it through; only a remembered key does. */
  needsYes?: boolean
}

/** @returns whether `value` is an approval level. */
export function isApprovalMode(value: unknown): value is ApprovalMode {
  return typeof value === 'string' && APPROVAL_MODES.includes(value as ApprovalMode)
}

/** @returns the lower of two levels (`ask` < `edits` < `full`). */
export function lowerMode(a: ApprovalMode, b: ApprovalMode): ApprovalMode {
  return APPROVAL_MODES.indexOf(a) <= APPROVAL_MODES.indexOf(b) ? a : b
}

/**
 * @param body - an agent or bot create/update body.
 * @returns an error message, or `undefined` when `approval_mode` and `always_allow` are valid.
 */
export function validateApprovalFields(body: { approval_mode?: unknown; always_allow?: unknown }): string | undefined {
  if (body.approval_mode !== undefined && !isApprovalMode(body.approval_mode)) return 'approval_mode must be "ask", "edits" or "full"'
  const list = body.always_allow
  if (list === undefined) return undefined
  if (!Array.isArray(list) || list.some(item => typeof item !== 'string' || item.trim() === '' || item.length > KEY_MAX)) {
    return `always_allow must be an array of non-empty strings (at most ${String(KEY_MAX)} characters each)`
  }
  if (new Set(list).size > ALWAYS_ALLOW_MAX) return `always_allow holds at most ${String(ALWAYS_ALLOW_MAX)} entries`
  return undefined
}

/** @returns the list without duplicates, in order. */
export function cleanAlwaysAllow(list: readonly string[]): string[] {
  return [...new Set(list)]
}

/** @returns `list` with `keys` added; the oldest entries drop out past the maximum. */
export function addAlwaysAllow(list: readonly string[], keys: readonly string[]): string[] {
  const next = [...list.filter(item => !keys.includes(item)), ...keys]
  return next.slice(Math.max(0, next.length - ALWAYS_ALLOW_MAX))
}

/**
 * Classify one approval request.
 * @param req - the DSH request (`toolName`, `reason`).
 * @param call - the tool call recorded before it ran, when known.
 * @param composioPrefix - `mcp__<server>__` of the Composio tools.
 */
export function describeRequest(req: { toolName: string; reason?: string | undefined }, call: CallInfo | undefined, composioPrefix: string): RequestInfo {
  const target = ESCALATION.exec(req.reason ?? '')?.[1]
  const file = FILE_TOOLS.has(req.toolName) && target === 'workspace-write'
  if (ALWAYS_ASK_TOOLS.has(req.toolName)) return { alwaysAsk: true, file: false }
  const args = (call?.arguments ?? {}) as Record<string, unknown>
  // Adding is an edit; replacing what other chats read is asked about.
  if (req.toolName === PROJECT_FILE_TOOL) return call === undefined || args['replace'] === true ? { alwaysAsk: false, file: false } : { alwaysAsk: false, file: true, keys: [`tool:${PROJECT_FILE_TOOL}`] }
  // One program of one computer. One that is signed in to everything (a browser, mail) is asked about in each chat.
  if (req.toolName === USE_COMPUTER && typeof args['app'] === 'string') return args['each'] === true ? { alwaysAsk: true, file: false } : { alwaysAsk: false, needsYes: true, file: false, keys: [`computer-app:${String(args['id'])}:${args['app'].toLowerCase()}:${String(args['name'])}`] }
  // One computer, never all of them. The name is for the person who reads the list.
  if (req.toolName === USE_COMPUTER) return { alwaysAsk: false, needsYes: true, file: false, keys: [`computer:${String(args['id'])}:${String(args['name'])}`] }
  // On Windows the shell is `pwsh`: there too only this command is remembered, never the whole tool.
  if (req.toolName === 'bash' || req.toolName === 'pwsh' || req.toolName === COMMAND_OUTSIDE) {
    const command = typeof args['command'] === 'string' ? args['command'].trim() : ''
    return { alwaysAsk: false, file: false, ...(command === '' || command.length > KEY_MAX ? {} : { keys: [`${req.toolName === COMMAND_OUTSIDE ? 'cmd-outside' : 'cmd'}:${command}`] }) }
  }
  if (req.toolName.startsWith(composioPrefix)) {
    const slugs = slugsInCall(req.toolName.slice(composioPrefix.length), args)
    const keys = slugs === 'malformed' ? [] : [...new Set(slugs)].map(slug => `composio:${slug}`)
    return { alwaysAsk: false, file: false, ...(keys.length === 0 || keys.length > 5 ? {} : { keys }) }
  }
  // One tool that stands for many: "Always allow" is for the one that ran.
  const inner = innerTool(req.toolName, args)
  if (inner !== undefined) return { alwaysAsk: false, file: false, keys: [`tool:${req.toolName}.${inner}`] }
  // An escalated file tool is remembered with its target, so "write in the workspace" never allows "write anywhere".
  return { alwaysAsk: false, file, keys: [target === undefined ? `tool:${req.toolName}` : `tool:${req.toolName}@${target}`] }
}

/**
 * @returns why the request is allowed without asking, or `undefined` when the person is asked.
 */
export function decideRequest(input: { level: ApprovalMode; alwaysAllow: readonly string[]; info: RequestInfo }): 'level' | 'always_allow' | undefined {
  const { level, alwaysAllow, info } = input
  if (info.alwaysAsk) return undefined
  if (info.keys !== undefined && info.keys.length > 0 && info.keys.every(key => alwaysAllow.includes(key))) return 'always_allow'
  if (info.needsYes === true) return undefined
  if (level === 'full') return 'level'
  if (level === 'edits' && info.file) return 'level'
  return undefined
}

/** Remembers each tool call's name and arguments until its approval is decided; the request event carries neither. */
export class CallTracker {
  readonly #calls = new Map<string, CallInfo>()

  record(callId: string | undefined, name: string, args: unknown): void {
    if (callId === undefined) return
    this.#calls.set(callId, { name, arguments: args })
    if (this.#calls.size > 500) this.#calls.delete(this.#calls.keys().next().value as string)
  }

  get(callId: string | undefined): CallInfo | undefined {
    return callId === undefined ? undefined : this.#calls.get(callId)
  }
}
