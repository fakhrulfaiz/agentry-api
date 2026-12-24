/**
 * Steps that other programs do: `addon` runs a node of an add-on, `tool` one tool of a connected MCP
 * server. They run without asking: writing the step is the permission.
 */

import { runNode } from '../addons/client.ts'
import type { AddonRecord } from '../addons/types.ts'
import type { OwnerId } from '../auth/authenticator.ts'
import type { McpCallResult } from '../mcp-test.ts'
import type { McpServerRecord } from '../types.ts'
import { argumentsOf } from './app.ts'
import { filesIn, type WorkflowFile } from './files.ts'
import { addonWays } from './graph.ts'
import { fillValue } from './refs.ts'
import type { StepContext } from './runner.ts'

const OUTPUT_CAP = 1_000_000

export interface AddonStepDeps {
  addon(owner: OwnerId, id: string): Promise<AddonRecord | undefined>
  file(owner: OwnerId, file: WorkflowFile): Promise<{ name: string; media_type: string; data: Buffer }>
}

const textOf = (value: unknown): string => {
  const text = typeof value === 'string' ? value : JSON.stringify(value) ?? ''
  if (text.length > OUTPUT_CAP) throw new Error(`the result is larger than ${String(OUTPUT_CAP)} characters`)
  return text
}

/** `with.<name>` of the step, as the add-on's own fields. */
const given = (step: StepContext, name: string): unknown => step.node.fields[`with.${name}`]

export async function runAddonStep(deps: AddonStepDeps, step: StepContext): Promise<{ output: string; branches?: string[] }> {
  const record = await deps.addon(step.owner, String(step.node.fields.addon ?? ''))
  if (record === undefined) throw new Error('this add-on is not there any more; choose the step again')
  if (!record.enabled) throw new Error(`${record.manifest.name} is switched off (Plugins, Add-ons)`)
  const name = String(step.node.fields.node ?? '')
  const node = record.manifest.nodes.find(one => one.name === name)
  if (node === undefined) throw new Error(`${record.manifest.name} has no step "${name}" for this key`)
  const fields: Record<string, unknown> = {}
  for (const field of node.fields) {
    const written = given(step, field.name) ?? field.default
    const value = typeof written === 'string' ? fillValue(written, step.refs) : written
    if (field.type === 'file') {
      const files = filesIn(value)
      if (files.length > 1) throw new Error(`${field.label}: there are ${String(files.length)} files and this step takes one; use For each`)
      if (files[0] === undefined) {
        if (field.required) throw new Error(`${field.label}: there is no file`)
        continue
      }
      const file = await deps.file(step.owner, files[0])
      fields[field.name] = { name: file.name, media_type: file.media_type, data: file.data.toString('base64') }
      continue
    }
    if (value === undefined || value === '') {
      if (field.required) throw new Error(`${field.label} is empty`)
      continue
    }
    fields[field.name] = field.type === 'text' || field.type === 'long_text' || field.type === 'choice' ? textOf(value) : value
  }
  const { output, way } = await runNode(record, name, fields, step.stepId, step.signal)
  const ways = addonWays(step.node)
  if (ways.length === 0) return { output: textOf(output) }
  if (way === undefined || !ways.some(one => one.name === way)) throw new Error(`${node.title} went a way this step does not have${way === undefined ? '' : ` ("${way}")`}; choose the step again`)
  return { output: textOf(output), branches: [way] }
}

export interface ToolStepDeps {
  server(owner: OwnerId, id: string): Promise<McpServerRecord | undefined>
  call(owner: OwnerId, server: McpServerRecord, tool: string, args: Record<string, unknown>): Promise<McpCallResult>
}

/** What a tool said: its structured result, or its text (parsed by later steps when it is JSON). */
function said(result: unknown): { text: string; isError: boolean } {
  const { structuredContent, content, isError } = (typeof result === 'object' && result !== null ? result : {}) as { structuredContent?: unknown; content?: Array<{ type?: string; text?: string }>; isError?: boolean }
  const text = (Array.isArray(content) ? content : []).filter(part => part?.type === 'text').map(part => String(part.text ?? '')).join('\n')
  return { text: isError !== true && structuredContent !== undefined && structuredContent !== null ? textOf(structuredContent) : textOf(text), isError: isError === true }
}

export async function runToolStep(deps: ToolStepDeps, step: StepContext): Promise<{ output: string }> {
  const { fields } = step.node
  const server = await deps.server(step.owner, String(fields.server ?? ''))
  if (server === undefined) throw new Error('this server is not there any more; choose the tool again')
  if (server.off) throw new Error(`${server.server_label} is switched off (Plugins, Add-ons)`)
  const tool = String(fields.tool ?? '')
  if (tool === '') throw new Error('choose a tool')
  if (server.allowed_tools !== null && !server.allowed_tools.includes(tool)) throw new Error(`the tool "${tool}" is switched off for ${server.server_label}`)
  const answer = await deps.call(step.owner, server, tool, argumentsOf(step))
  if (!answer.ok) throw new Error(answer.error.message)
  const { text, isError } = said(answer.result)
  if (isError) throw new Error(text || 'the tool failed')
  return { output: text }
}
