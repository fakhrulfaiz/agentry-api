/**
 * One small tool that stands for a family of them, so a prompt carries a few lines instead of every schema: called
 * without `tool` it answers with what it has and each one's arguments; called with `tool` and `arguments` it runs that
 * one. The chat's tool list never changes, so the cached start of the prompt stays valid. Each inner tool is a call of
 * a REST route as the chat's owner, so the checks are the same as in the app. What changes something asks the owner
 * first, in words that name the thing; "Always allow" is remembered for that one inner tool.
 */
import type { Context } from '@deepseek-ai/cordis'
import type { ToolDefinition } from '@deepseek-ai/dsh-tools'
import { excerpt } from './excerpt.ts'

/** A REST call as the owner. */
export type Call = (method: string, path: string, body?: unknown) => Promise<{ status: number; body: any }>

export interface RestTool {
  description: string
  properties?: Record<string, unknown>
  required?: string[]
  /** Changes nothing, so it never asks. */
  reads?: boolean
  /** What the approval card says; the tool's name and arguments when absent. */
  says?(args: any, call: Call): Promise<string>
  run(args: any, call: Call): Promise<unknown>
}

/** A refusal the model reads. */
export class RestToolError extends Error {}

/** @throws RestToolError with the route's own words when it refused. */
export async function ok(call: Call, method: string, path: string, body?: unknown): Promise<any> {
  const answer = await call(method, path, body)
  if (answer.status >= 400) throw new RestToolError(String(answer.body?.error?.message ?? `the request failed (${String(answer.status)})`))
  return answer.body
}

export const text = (description: string) => ({ type: 'string', description })

/** Names of the tools made here: their calls carry the inner tool's name (`innerTool`). */
export const ON_DEMAND_TOOLS: ReadonlySet<string> = new Set(['agentry_workflows', 'agentry_kanban', 'agentry_bots'])

/** @returns the inner tool a call of `name` runs, for a remembered approval. */
export function innerTool(name: string, args: unknown): string | undefined {
  const inner = (args as { tool?: unknown } | null | undefined)?.tool
  return ON_DEMAND_TOOLS.has(name) && typeof inner === 'string' && inner !== '' ? inner : undefined
}

export interface OnDemandTool {
  name: string
  /** What it is for; the inner tools' names are added. */
  description: string
  tools: Record<string, RestTool>
  /** Said above the list of tools. */
  guide?: string
}

const inputSchema = (tool: RestTool) => ({ type: 'object', properties: tool.properties ?? {}, required: tool.required ?? [] })

/** @returns the answer to one call, as text for the model; bad input is an answer, not a crash. */
export async function runOnDemand(spec: OnDemandTool, raw: unknown, call: Call): Promise<string> {
  const { tool: name, arguments: given } = (raw ?? {}) as { tool?: unknown; arguments?: unknown }
  const entries = Object.entries(spec.tools)
  if (name === undefined || name === null || name === '') {
    return JSON.stringify({ ...(spec.guide === undefined ? {} : { guide: spec.guide }), tools: entries.map(([id, tool]) => ({ tool: id, description: tool.description, arguments: inputSchema(tool), ...(tool.reads === true ? {} : { asks_first: true }) })) })
  }
  const tool = Object.hasOwn(spec.tools, String(name)) ? spec.tools[String(name)]! : undefined
  if (tool === undefined) return JSON.stringify({ error: `no tool "${String(name)}"; there are ${entries.map(([id]) => id).join(', ')}` })
  const args = typeof given === 'object' && given !== null && !Array.isArray(given) ? given as Record<string, unknown> : {}
  const missing = (tool.required ?? []).filter(key => args[key] === undefined)
  if (missing.length > 0) return JSON.stringify({ error: `missing: ${missing.join(', ')}`, arguments: inputSchema(tool) })
  try {
    const value = await tool.run(args, call)
    return typeof value === 'string' ? value : JSON.stringify(value)
  } catch (error) {
    if (error instanceof RestToolError) return JSON.stringify({ error: error.message })
    throw error
  }
}

/** Register a family on an agent scope, with its approval cards. */
export function mountOnDemandTool(agentCtx: Context, spec: OnDemandTool, call: Call): void {
  agentCtx.tools.register({
    name: spec.name,
    description: `${spec.description} Call it with nothing to see its tools and their arguments, then with "tool" and "arguments". Tools: ${Object.keys(spec.tools).join(', ')}.`,
    parameters: {
      type: 'object',
      properties: { tool: text('Which one to run; leave out to list them'), arguments: { type: 'object', description: 'Its arguments' } },
      additionalProperties: false,
    },
    output: {
      schema: { type: 'string' },
      render: (_args: unknown, value: unknown) => [{ type: 'text' as const, text: String(value) }],
    },
    execute: (args: unknown) => runOnDemand(spec, args, call),
  } as unknown as ToolDefinition)
  if (typeof (agentCtx as { on?: unknown }).on !== 'function') return
  agentCtx.on('tools/pre-execute', (async (exec: { name: string; arguments: unknown }, next: () => Promise<unknown>): Promise<unknown> => {
    if (exec.name !== spec.name) return next()
    const { tool: name, arguments: given } = (exec.arguments ?? {}) as { tool?: unknown; arguments?: unknown }
    const tool = typeof name === 'string' && Object.hasOwn(spec.tools, name) ? spec.tools[name]! : undefined
    const args = (typeof given === 'object' && given !== null ? given : {}) as Record<string, unknown>
    // A call that only lists, reads or will be refused for its input does nothing to approve.
    if (tool === undefined || tool.reads === true || (tool.required ?? []).some(key => args[key] === undefined)) return next()
    const reason = await tool.says?.(args, call).catch(() => undefined) ?? `${String(name).replaceAll('_', ' ')}: ${excerpt(JSON.stringify(args), 200)}`
    return { kind: 'ask' as const, reason, displayReason: { en: reason } }
  }) as never)
}
