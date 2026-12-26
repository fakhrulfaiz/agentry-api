/**
 * Parse Agents API input payloads into Host values.
 */

import type { TokenUsage } from '@deepseek-ai/dsh-llm'
import { AgentsApiRequestError } from './errors.ts'
import type { OAIAgent, OAIApprovalResponseInputEvent, OAIInputMessage, OAITokenUsage, SessionAgentParams } from './types.ts'

/**
 * Flatten create-session or input-event payloads into one user prompt.
 * @param input - string or input-message array from the wire.
 * @returns concatenated text, or `undefined` when no text is present.
 */
export function userTextFromInput(input: string | OAIInputMessage[] | undefined): string | undefined {
  if (input === undefined) return undefined
  if (typeof input === 'string') return input
  if (!Array.isArray(input)) return JSON.stringify(input)
  const text = input
    .flatMap(message => message.content ?? [])
    .filter((part): part is { type: 'input_text'; text: string } => part.type === 'input_text' && typeof part.text === 'string')
    .map(part => part.text)
    .join('\n')
  return text
}

/**
 * Collect the file ids of `input_image` and `input_file` parts, in order.
 * @param input - string or input-message array from the wire.
 * @returns the ids; empty for a string or a message without file parts.
 * @throws AgentsApiRequestError 400 `unsupported_content_part` for a file part with `image_url`, `file_data`, or `file_url`, or without a non-empty string `file_id`.
 */
export function fileIdsFromInput(input: string | OAIInputMessage[] | undefined): string[] {
  if (!Array.isArray(input)) return []
  const ids: string[] = []
  for (const part of input.flatMap(message => message.content ?? [])) {
    if (part.type !== 'input_image' && part.type !== 'input_file') continue
    if (part.image_url !== undefined || part.file_data !== undefined || part.file_url !== undefined) {
      throw new AgentsApiRequestError(`"${part.type}" accepts only "file_id"; image_url, file_data, and file_url are not supported`, 400, 'unsupported_content_part')
    }
    if (typeof part.file_id !== 'string' || part.file_id === '') {
      throw new AgentsApiRequestError(`"${part.type}" needs a "file_id" from POST /agents/files`, 400, 'unsupported_content_part')
    }
    ids.push(part.file_id)
  }
  return ids
}

/**
 * Parse a `tool/call` arguments payload. The Session log stores the model's
 * raw JSON string; recovered objects are kept as records.
 * @param raw - Session `arguments` value.
 * @returns an object suitable for `function_call.arguments`.
 */
export function parseToolArguments(raw: unknown): Record<string, unknown> {
  if (typeof raw === 'string') {
    try {
      const parsed: unknown = JSON.parse(raw)
      if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>
      }
      return { raw }
    } catch {
      return { raw }
    }
  }
  if (raw !== null && typeof raw === 'object' && !Array.isArray(raw)) {
    return raw as Record<string, unknown>
  }
  return {}
}

/**
 * Join model-facing content blocks into one string.
 * @param content - string, content-block array, or unknown JSON.
 * @returns concatenated text, or a JSON serialization of non-text values.
 */
export function textFromContent(content: unknown): string {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) {
    if (content == null) return ''
    return JSON.stringify(content)
  }
  const parts: string[] = []
  for (const block of content) {
    if (block === null || typeof block !== 'object') continue
    const rec = block as Record<string, unknown>
    // Reasoning is its own item; an assistant message's content repeats it in front of the text.
    if (rec.type === 'reasoning') continue
    if (typeof rec.text === 'string') {
      parts.push(rec.text)
      continue
    }
    if (rec.type === 'tool-result' && Array.isArray(rec.content)) {
      parts.push(textFromContent(rec.content))
    }
  }
  return parts.join('')
}

/**
 * Overlay session-create `agent` fields onto a saved agent. Supplied objects
 * and arrays replace the field; omitted fields keep the saved value.
 * @param base - saved agent copied into the session.
 * @param overlay - session-local overrides.
 * @returns a session-local agent configuration.
 */
export function overlayAgent(base: OAIAgent, overlay: SessionAgentParams): OAIAgent {
  return {
    ...base,
    ...(overlay.model !== undefined ? { model: overlay.model } : {}),
    ...(overlay.runs_on !== undefined ? { runs_on: overlay.runs_on } : {}),
    name: overlay.name !== undefined ? overlay.name : base.name,
    instructions: overlay.instructions !== undefined ? overlay.instructions : base.instructions,
    metadata: overlay.metadata === undefined ? base.metadata : (overlay.metadata ?? {}),
    tools: overlay.tools === undefined ? base.tools : (overlay.tools ?? []),
    ...(overlay.host_tools !== undefined ? { host_tools: overlay.host_tools } : {}),
    ...(overlay.multi_agent !== undefined ? { multi_agent: overlay.multi_agent } : {}),
    ...(overlay.reasoning !== undefined ? { reasoning: overlay.reasoning } : {}),
    ...(overlay.service_tier !== undefined ? { service_tier: overlay.service_tier } : {}),
    ...(overlay.text !== undefined ? { text: overlay.text } : {}),
    ...(overlay.browser !== undefined ? { browser: overlay.browser } : {}),
    ...(overlay.screen !== undefined ? { screen: overlay.screen } : {}),
    ...(overlay.computers !== undefined ? { computers: overlay.computers } : {}),
    ...(overlay.brain !== undefined ? { brain: overlay.brain } : {}),
    ...(overlay.preset != null ? { preset: overlay.preset } : {}),
    ...(overlay.mcp_servers != null ? { mcp_servers: [...overlay.mcp_servers] } : {}),
    ...(overlay.tool_groups != null ? { tool_groups: { ...base.tool_groups, ...overlay.tool_groups } } : {}),
  }
}

/**
 * Project DSH token usage onto the Agents API usage object.
 * @param usage - Session or turn usage, when recorded.
 * @returns wire usage, or `null` when unknown.
 */
export function toOAIUsage(usage: TokenUsage | undefined): OAITokenUsage | null {
  if (usage === undefined) return null
  const cached = usage.cacheReadTokens ?? 0
  const reasoning = usage.reasoningTokens ?? 0
  const input = usage.inputTokens + cached + (usage.cacheWriteTokens ?? 0)
  const output = usage.outputTokens
  return {
    input_tokens: input,
    input_tokens_details: { cached_tokens: cached },
    output_tokens: output,
    output_tokens_details: { reasoning_tokens: reasoning },
    total_tokens: usage.totalTokens ?? input + output,
  }
}

/**
 * Combine the step usages one turn reported. DSH re-sends the conversation on
 * every step, so input (and its cache) comes from the last step, while output
 * and reasoning are produced once per step and add up.
 * @param steps - the turn's step usages, in log order.
 * @returns the turn's usage, or `undefined` when no step reported any.
 */
export function turnUsageOf(steps: readonly OAITokenUsage[]): OAITokenUsage | undefined {
  const last = steps.at(-1)
  if (last === undefined) return undefined
  const output = steps.reduce((total, step) => total + step.output_tokens, 0)
  const reasoning = steps.reduce((total, step) => total + step.output_tokens_details.reasoning_tokens, 0)
  return {
    input_tokens: last.input_tokens,
    input_tokens_details: { cached_tokens: last.input_tokens_details.cached_tokens },
    output_tokens: output,
    output_tokens_details: { reasoning_tokens: reasoning },
    total_tokens: last.input_tokens + output,
  }
}

/** Decisions accepted on `agent.session.input.approval_response`. */
const APPROVAL_DECISIONS: readonly OAIApprovalResponseInputEvent['decision'][] = ['approve', 'deny', 'answer']

/**
 * Validate an `agent.session.input.approval_response` event.
 * @param raw - the event as received.
 * @returns the typed event.
 * @throws AgentsApiRequestError 400 `invalid_approval_response` when `id` is not a non-empty string or `decision` is not `approve`, `deny`, or `answer`.
 */
export function parseApprovalResponse(raw: object): OAIApprovalResponseInputEvent {
  const { id, decision, payload, remember } = raw as Record<string, unknown>
  if (typeof id !== 'string' || id === '') {
    throw new AgentsApiRequestError('approval_response needs a non-empty "id"', 400, 'invalid_approval_response')
  }
  const known = APPROVAL_DECISIONS.find(candidate => candidate === decision)
  if (known === undefined) {
    throw new AgentsApiRequestError('approval_response "decision" must be "approve", "deny", or "answer"', 400, 'invalid_approval_response')
  }
  return { type: 'agent.session.input.approval_response', id, decision: known, ...(remember === true ? { remember: true } : {}), ...(payload === undefined ? {} : { payload }) }
}
