/**
 * Mount Agents API `agent.instructions` onto the Host system prompt.
 */

import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-system-prompt'

/** Section name for wire agent instructions on the agent scope. */
export const AGENTS_API_INSTRUCTIONS_SECTION = 'agents-api:instructions'

/**
 * Order after `deployment:persona-prefix` (0) and before plan/tool guidance
 * bands so API instructions act as the session persona.
 */
export const AGENTS_API_INSTRUCTIONS_ORDER = 10

/** Section name for a saved agent's self-introduction. */
export const AGENTS_API_IDENTITY_SECTION = 'agents-api:identity'

/** Orders the identity line just before the wire instructions. */
export const AGENTS_API_IDENTITY_ORDER = 9

/**
 * @param name - saved agent name.
 * @returns the line a saved agent introduces itself with, or `undefined` for no name.
 */
export function agentIdentityLine(name: string | null | undefined): string | undefined {
  const trimmed = name?.trim() ?? ''
  return trimmed.length > 0
    ? `You are ${trimmed}, an agent built on Agentry. When asked who or what you are, introduce yourself as ${trimmed}, an agent built on Agentry.`
    : undefined
}

/** Section name for the always-on workspace and shell guidance. */
export const AGENTS_API_GUIDANCE_SECTION = 'agents-api:workspace-guidance'

/** Orders the guidance directly after the wire instructions. */
export const AGENTS_API_GUIDANCE_ORDER = 11

/** Rules that keep shell use inside the workspace and office work on skill scripts. */
export const AGENTS_API_GUIDANCE_TEXT = [
  'Do not search the whole filesystem (`/`, `/mnt`, or a home-wide `find`); stay inside the workspace.',
  "For office files (docx, pptx, xlsx), use the matching office skill's own scripts instead of looking for Python or Node libraries.",
  'When a task creates more than one file, put them in one folder named for the task (for example `sales-report/`), not loose in the workspace root, unless the user names a place or the files belong in an existing project\'s structure. The folder stays in the workspace, so later chats can find and reuse it; mention the folder in your answer.',
  'When you make something to look at (a web page, a picture, a document), show it in the same answer: with `show_app` when you have it, or hand over the file with `present`. An HTML file you hand over shows as a page in the chat. Never start a web server to show something, as the person cannot open an address on this machine, and publish only when they ask to put it online.',
].join('\n')

/**
 * Register non-empty wire instructions as an agent-scoped system-prompt section.
 * @param agentCtx - agent-scoped Cordis context from `agents.create` setup.
 * @param instructions - Agents API `agent.instructions` value.
 * @param name - saved agent name; a non-empty name adds the identity line.
 */
export function mountAgentInstructions(
  agentCtx: Context,
  instructions: string | null | undefined,
  name?: string | null,
): void {
  const text = instructions?.trim() ?? ''
  if (agentCtx.get('systemPrompt') === undefined) {
    if (text.length === 0) return
    throw new Error(
      'agent.instructions requires Host ctx.systemPrompt; use a base-backed agents profile',
    )
  }
  const identity = agentIdentityLine(name)
  if (identity !== undefined) {
    agentCtx.systemPrompt.section({ name: AGENTS_API_IDENTITY_SECTION, order: AGENTS_API_IDENTITY_ORDER, text: identity, interpolate: false })
  }
  if (text.length > 0) {
    agentCtx.systemPrompt.section({
      name: AGENTS_API_INSTRUCTIONS_SECTION,
      order: AGENTS_API_INSTRUCTIONS_ORDER,
      text,
      // The owner's words: `{{x}}` in them is text, not a DSH prompt variable.
      interpolate: false,
    })
  }
  agentCtx.systemPrompt.section({
    name: AGENTS_API_GUIDANCE_SECTION,
    order: AGENTS_API_GUIDANCE_ORDER,
    text: AGENTS_API_GUIDANCE_TEXT,
  })
}
