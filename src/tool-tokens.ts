/** Estimated tokens of one tool schema, by DSH's token-meter heuristic (tool-schema characters / 4 plus framing). */
import { estimateToolsTokens } from '@deepseek-ai/dsh-token-meter/estimate'

/**
 * @param tool - the tool as the model sees it.
 * @returns estimated tokens (a heuristic, not a tokenizer).
 */
export function schemaTokens(tool: { name: string; description: string; parameters: Record<string, unknown> }): number {
  return estimateToolsTokens({ tools: [{ name: tool.name, description: tool.description, parameters: tool.parameters }] } as never)
}
