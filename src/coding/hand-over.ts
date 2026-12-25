/**
 * "Hand over all coding": an agent or bot that does not write code itself. Its file-writing and command tools are
 * removed, helpers and forks (DeepSeek would code in their place) are not offered, and its prompt says to give coding
 * work to the owner's coding tool and to check the result by reading. Also the leading `@tool` of a message, which
 * goes straight to that tool. Generic: nothing here knows about bots; callers pass bot handles in.
 */
import type { CodingToolId } from './adapter.ts'

/** The tools that write code or run commands; the switch removes them from the agent. */
export const CODE_WRITING_TOOLS = ['write', 'edit', 'bash', 'pwsh', 'workflow', 'sandbox_exec', 'sandbox_push', 'load_workspace_dependencies']

/** What the switch hides: the list above, plus `apply_patch`, which writes files too (a name a setup may lack, dropped quietly). */
export const HAND_OVER_HIDDEN_TOOLS: readonly string[] = [...CODE_WRITING_TOOLS, 'apply_patch']

/** Display names, for the `@` mention (an id, or the name without spaces, matches). */
const TOOL_NAMES: Readonly<Record<string, string>> = { 'claude-code': 'Claude Code', codex: 'Codex', opencode: 'OpenCode', gemini: 'Gemini CLI' }

/** @returns an error message, or `undefined` when `hand_over_coding` is absent or a boolean. */
export function validateHandOverField(value: unknown): string | undefined {
  return value === undefined || typeof value === 'boolean' ? undefined : 'hand_over_coding must be true or false'
}

/** @returns an error message for a bad `brain` (`{ tool: string }` or null), else `undefined`. */
export function validateBrainField(value: unknown): string | undefined {
  if (value === undefined || value === null || value === 'default') return undefined
  const { tool, model } = typeof value === 'object' ? value as { tool?: unknown; model?: unknown } : {} as { tool?: unknown; model?: unknown }
  if (model !== undefined && model !== null && (typeof model !== 'string' || model.length > 200 || /\s|^-/u.test(model))) return 'brain.model must be a model id or null'
  return typeof tool === 'string' && tool.trim() !== '' && tool.length <= 80 ? undefined : 'brain must be { "tool": "<coding tool id>", "model": "<model id>" or null } or null'
}

/**
 * With the switch on a plain helper or fork would write the code in the coding tool's place: they are not offered. Saved
 * agents, bots and coding tools stay.
 */
export function withoutCoders<T extends { kind: string }>(targets: readonly T[]): T[] {
  return targets.filter(target => target.kind !== 'helper' && target.kind !== 'fork')
}

/**
 * The prompt section of an agent that hands over its coding.
 * @param state - whether the chat has a sandbox and which coding tools it can use.
 */
export function handOverText(state: { sandbox: boolean; tools: readonly string[]; preferred?: string | undefined }): string {
  const never = 'Do not try to write the code yourself.'
  if (!state.sandbox) return `You do not write code, and this chat has no sandbox, so no coding tool can run here. If the user asks for code, say that a coding tool needs a chat with a sandbox, and offer to continue in one. ${never}`
  if (state.tools.length === 0) return `You do not write code, and no coding tool is signed in for you to give coding work to. If the user asks for code, tell them to sign in to one under Plugins, then Connect agents, or that this agent may not use it. ${never}`
  const target = state.preferred !== undefined && state.tools.includes(state.preferred) ? state.preferred : state.tools[0]!
  return `You do not write code. Give coding work to ${target} with delegate, then check the result by reading the changed files.`
}

/** What `norm('Claude Code')` and `norm('claude-code')` share. */
const norm = (text: string): string => text.toLowerCase().replace(/[^a-z0-9]/gu, '')

/**
 * A message that starts with a coding tool (`@codex fix the login test`) goes straight to it. Only a leading mention
 * counts: `@codex` in the middle of a sentence does not, nor does `@codex` alone, nor a handle that belongs to a bot.
 * @param text - the user's message.
 * @param tools - the coding tools that can be used now (signed in).
 * @param botHandles - handles of bots; a bot with the same handle takes the message.
 * @returns the tool and the task, or `undefined` when the message is not for a coding tool.
 */
export function leadingCodingMention(text: string, tools: readonly CodingToolId[], botHandles: readonly string[]): { tool: CodingToolId; task: string } | undefined {
  const match = /^\s*@([\p{L}\p{N}_-]+)[,:]?(?:\s+([\s\S]*\S))?\s*$/u.exec(text)
  if (match === null || match[2] === undefined) return undefined
  const handle = match[1]!.toLowerCase()
  if (botHandles.some(bot => bot.toLowerCase().replace(/^@/u, '') === handle)) return undefined
  const tool = tools.find(candidate => norm(candidate) === norm(handle) || norm(TOOL_NAMES[candidate] ?? candidate) === norm(handle))
  return tool === undefined ? undefined : { tool, task: match[2].trim() }
}
