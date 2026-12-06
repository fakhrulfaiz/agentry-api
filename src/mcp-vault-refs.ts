/**
 * `{{vault.NAME}}` references in an MCP server's headers and env: stored as written, replaced by the value of the
 * Vault secret granted to the agent only when the server is mounted (or tested).
 */
import type { GrantedSecret } from './secrets/vault.ts'
import type { OAIMcpTool } from './types.ts'

const REF = /\{\{vault\.([A-Z][A-Z0-9_]{0,63})\}\}/gu
/** A value whose only secret part is references (any text outside `{{…}}` has no braces). */
const REFERENCE_ONLY = /^[^{}]*(\{\{vault\.[A-Z][A-Z0-9_]{0,63}\}\}[^{}]*)+$/u

/** Whether `value` is made only of text and Vault references, so it can be shown as written. */
export function isReferenceOnly(value: string): boolean {
  return REFERENCE_ONLY.test(value)
}

function valuesOf(tool: OAIMcpTool): Record<string, string> | undefined {
  return tool.transport.type === 'http' ? tool.transport.headers : tool.transport.env
}

/** The Vault names a server's headers or env refer to. */
export function referencedNames(tool: OAIMcpTool): string[] {
  const names = new Set<string>()
  for (const value of Object.values(valuesOf(tool) ?? {})) for (const match of value.matchAll(REF)) names.add(match[1]!)
  return [...names]
}

/** A server that cannot be mounted because a referenced secret is missing. */
export interface MissingSecret { label: string; name: string }

/**
 * Replace the references in one server's header or env values.
 * @returns the server with real values, or the first missing secret.
 */
export function resolveTool(tool: OAIMcpTool, secrets: ReadonlyMap<string, string>): { tool: OAIMcpTool } | { missing: string } {
  const values = valuesOf(tool)
  if (values === undefined) return { tool }
  const resolved: Record<string, string> = {}
  for (const [name, value] of Object.entries(values)) {
    let missing: string | undefined
    resolved[name] = value.replace(REF, (_all, secret: string) => {
      const found = secrets.get(secret)
      if (found === undefined) missing ??= secret
      return found ?? ''
    })
    if (missing !== undefined) return { missing }
  }
  return { tool: tool.transport.type === 'http' ? { ...tool, transport: { ...tool.transport, headers: resolved } } : { ...tool, transport: { ...tool.transport, env: resolved } } }
}

/** The words for a missing secret. */
export function missingMessage(label: string, name: string): string {
  return `MCP server ${label}: Vault secret ${name} is missing or not shared with this agent`
}

/**
 * Resolve every reference in `tools` from `granted`. A `required` server with a missing secret fails the setup; one
 * that is not required is skipped and reported through `skipped`.
 * @throws Error (from `fail`) with {@link missingMessage}.
 */
export function resolveMcpVaultRefs(
  tools: readonly OAIMcpTool[],
  granted: readonly GrantedSecret[],
  fail: (message: string) => Error,
  skipped: (message: string) => void,
): OAIMcpTool[] {
  const secrets = new Map(granted.map(secret => [secret.name, secret.value]))
  const out: OAIMcpTool[] = []
  for (const tool of tools) {
    const result = resolveTool(tool, secrets)
    if ('tool' in result) { out.push(result.tool); continue }
    const message = missingMessage(tool.server_label, result.missing)
    if (tool.required !== false) throw fail(message)
    skipped(`agents-api: ${message}; skipped`)
  }
  return out
}

/** Whether any server refers to a Vault secret. */
export function usesVaultRefs(tools: readonly OAIMcpTool[]): boolean {
  return tools.some(tool => referencedNames(tool).length > 0)
}
