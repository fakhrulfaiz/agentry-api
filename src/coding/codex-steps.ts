/**
 * Reads `codex exec --json` output (one JSON event per line) into the steps the helper card renders, the session id,
 * the run's usage and the final answer. Event and item names follow Codex's own `exec_events.rs`; the ones seen in a
 * real run are in `tests/fixtures/codex-exec*.jsonl`. Anything unknown is ignored.
 */
import type { RunUsage } from './adapter.ts'
import { bound, MAX_CLAUDE_STEPS, MAX_CLAUDE_TOTAL } from './claude-steps.ts'
import type { CodingStep } from './runs.ts'

const object = (value: unknown): Record<string, unknown> | undefined => typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : undefined
const text = (value: unknown): string => typeof value === 'string' ? value : ''
const count = (value: unknown): number => typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : 0

/** What `turn.completed` reports, in the meaning the cards share: uncached input apart from cached input. */
export function usageOfTurn(usage: Record<string, unknown>): RunUsage | undefined {
  const input = count(usage['input_tokens'])
  const cached = Math.min(input, count(usage['cached_input_tokens']))
  const output = count(usage['output_tokens'])
  if (input === 0 && output === 0) return undefined
  return { input_tokens: input - cached, output_tokens: output, cached_tokens: cached, cost_estimate_usd: null }
}

/** One run's stream. `feed` takes a stdout line and returns the steps it added. */
export class CodexStream {
  /** The tool's session (thread) id, once `thread.started` came. */
  session: string | undefined
  usage: RunUsage | undefined
  /** The `final_answer` message, else the last message. */
  answer = ''
  completed = false
  /** The message of `turn.failed` (a failed turn is the end of the run). */
  failed: string | undefined
  /** The last `error` event or error item: Codex also sends these for retries, so they only explain a run that ended without `turn.completed`. */
  lastError: string | undefined
  readonly steps: CodingStep[] = []
  private finalSeen = false
  private bytes = 0
  private readonly calls = new Map<string, string>()

  constructor(private readonly runId: string, private readonly now: () => number = () => Math.floor(Date.now() / 1000)) {}

  feed(line: string): CodingStep[] {
    let event: Record<string, unknown> | undefined
    try { event = object(JSON.parse(line)) } catch { return [] }
    if (event === undefined) return []
    const added: CodingStep[] = []
    switch (event['type']) {
      case 'thread.started':
        if (typeof event['thread_id'] === 'string' && event['thread_id'] !== '') this.session = event['thread_id']
        break
      case 'turn.completed':
        this.completed = true
        this.usage = usageOfTurn(object(event['usage']) ?? {})
        break
      case 'turn.failed':
        this.failed = text(object(event['error'])?.['message']) || 'The turn failed.'
        break
      case 'error':
        this.lastError = text(event['message']) || this.lastError
        break
      case 'item.started':
      case 'item.completed': {
        const item = object(event['item'])
        if (item !== undefined) this.item(item, event['type'] === 'item.completed', added)
        break
      }
      default:
        break
    }
    return added
  }

  private item(item: Record<string, unknown>, done: boolean, added: CodingStep[]): void {
    const id = text(item['id'])
    switch (item['type']) {
      case 'agent_message': {
        if (!done) return
        const value = text(item['text'])
        if (value === '') return
        if (item['phase'] === 'final_answer') { this.answer = value; this.finalSeen = true } else if (!this.finalSeen) this.answer = value
        this.emit({ id: '', kind: 'message', text: value, at: this.now() }, added)
        break
      }
      case 'command_execution': {
        const call = this.call(id, 'Bash', JSON.stringify({ command: text(item['command']) }), added)
        if (done) {
          const failed = item['status'] === 'failed' || item['status'] === 'declined' || (typeof item['exit_code'] === 'number' && item['exit_code'] !== 0)
          this.emit({ id: '', kind: 'tool_output', call_id: call, output: text(item['aggregated_output']), failed, at: this.now() }, added)
        }
        break
      }
      case 'file_change': {
        const changes = (Array.isArray(item['changes']) ? item['changes'] : []).map(change => object(change)).filter(change => change !== undefined)
        const call = this.call(id, 'Edit', JSON.stringify({ changes: changes.map(change => ({ path: text(change['path']), kind: text(change['kind']) })) }), added)
        if (done) this.emit({ id: '', kind: 'tool_output', call_id: call, output: changes.map(change => `${text(change['kind'])} ${text(change['path'])}`).join('\n'), failed: item['status'] === 'failed', at: this.now() }, added)
        break
      }
      case 'mcp_tool_call': {
        const call = this.call(id, `mcp__${text(item['server'])}__${text(item['tool'])}`, JSON.stringify(item['arguments'] ?? {}), added)
        if (done) {
          const error = text(object(item['error'])?.['message'])
          const content = object(item['result'])?.['content']
          const output = error !== '' ? error : (Array.isArray(content) ? content.map(part => text(object(part)?.['text'])).join('') : '')
          this.emit({ id: '', kind: 'tool_output', call_id: call, output, failed: error !== '' || item['status'] === 'failed', at: this.now() }, added)
        }
        break
      }
      case 'web_search':
        if (done) this.call(id, 'WebSearch', JSON.stringify({ query: text(item['query']) }), added)
        break
      case 'todo_list': {
        if (!done) return
        const items = (Array.isArray(item['items']) ? item['items'] : []).map(entry => object(entry)).filter(entry => entry !== undefined)
        if (items.length > 0) this.emit({ id: '', kind: 'message', text: items.map(entry => `${entry['completed'] === true ? '[x]' : '[ ]'} ${text(entry['text'])}`).join('\n'), at: this.now() }, added)
        break
      }
      case 'error':
        // A warning is not a failure.
        if (done && item['severity'] !== 'warning') this.lastError = text(item['message']) || this.lastError
        break
      default:
        // reasoning, sub-agent and hook items are not shown.
        break
    }
  }

  /** The tool call of an item, emitted the first time the item is seen. @returns its step id. */
  private call(id: string, name: string, args: string, added: CodingStep[]): string {
    const known = this.calls.get(id)
    if (known !== undefined) return known
    const stepId = this.nextId()
    this.calls.set(id, stepId)
    this.emit({ id: stepId, kind: 'tool_call', call_id: stepId, name, arguments: args, at: this.now() }, added)
    return stepId
  }

  private nextId(): string {
    return `item_${this.runId}_step_${String(this.steps.length + 1)}`
  }

  private emit(step: CodingStep, added: CodingStep[]): void {
    if (this.steps.length >= MAX_CLAUDE_STEPS || this.bytes >= MAX_CLAUDE_TOTAL) return
    const bounded: CodingStep = step.kind === 'message'
      ? { ...step, id: step.id || this.nextId(), text: bound(step.text) }
      : step.kind === 'tool_output'
        ? { ...step, id: step.id || this.nextId(), output: bound(step.output) }
        : { ...step, arguments: bound(step.arguments) }
    const size = Buffer.byteLength(bounded.kind === 'message' ? bounded.text : bounded.kind === 'tool_output' ? bounded.output : bounded.arguments, 'utf8')
    if (this.bytes + size > MAX_CLAUDE_TOTAL) return
    this.steps.push(bounded)
    added.push(bounded)
    this.bytes += size
  }
}
