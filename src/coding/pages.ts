/** The web pages a run made, from its own steps: what the chat shows as pages, whatever the agent says about them. */
import { posix, win32 } from 'node:path'
import type { CodingStep } from './runs.ts'

/** Names of the agents' tools that write files (Claude Code, Codex, the ACP agents). */
const WRITES = /write|edit|create|patch/iu
const PAGE = /\.html?$/iu

function pathsOf(args: string): string[] {
  let value: unknown
  // A long file is cut off in the step; its path comes first.
  try { value = JSON.parse(args) } catch { value = { path: /"(?:file_path|filePath|path)"\s*:\s*("(?:[^"\\]|\\.)*")/u.exec(args)?.[1] } }
  if (value === null || typeof value !== 'object') return []
  const { file_path, filePath, path, changes } = value as Record<string, unknown>
  const quoted = (text: unknown): unknown => { if (typeof text !== 'string' || !text.startsWith('"')) return text; try { return JSON.parse(text) } catch { return undefined } }
  const inside = Array.isArray(changes) ? changes.flatMap((change: { path?: unknown; kind?: unknown }) => (change?.kind === 'delete' ? [] : [change?.path])) : []
  return [file_path, filePath, quoted(path), ...inside].filter((found): found is string => typeof found === 'string' && found !== '')
}

/** @returns the pages below `workspace`, relative to it, the newest last; without those the run handed over itself. */
export function pagesOf(steps: readonly CodingStep[], workspace: string): string[] {
  const api = /^[a-z]:[\\/]|^\\\\/iu.test(workspace) ? win32 : posix
  const failed = new Set(steps.flatMap(step => (step.kind === 'tool_output' && step.failed === true ? [step.call_id] : [])))
  const relative = (path: string): string | undefined => {
    const rel = api.relative(workspace, api.resolve(workspace, path))
    return rel === '' || rel.startsWith('..') || api.isAbsolute(rel) ? undefined : rel.replaceAll('\\', '/')
  }
  const pages = new Set<string>()
  for (const step of steps) {
    if (step.kind !== 'tool_call' || failed.has(step.call_id) || step.name.startsWith('mcp__') || !WRITES.test(step.name)) continue
    for (const path of pathsOf(step.arguments)) {
      const page = PAGE.test(path) ? relative(path) : undefined
      if (page !== undefined) { pages.delete(page); pages.add(page) }
    }
  }
  for (const step of steps) {
    if (step.kind !== 'tool_output' || !step.output.startsWith('Presented ')) continue
    for (const line of step.output.split('\n')) if (line.startsWith('Presented ')) { const page = relative(line.slice('Presented '.length)); if (page !== undefined) pages.delete(page) }
  }
  return [...pages]
}
