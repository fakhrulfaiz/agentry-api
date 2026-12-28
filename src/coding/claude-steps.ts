/**
 * Bounded projection of the Claude Code CLI stream-json output into the item shapes the helper card already renders.
 * The parser only reads the lines it is given; it never changes or owns the run.
 */
import type { CodingStep } from './runs.ts'
import type { StepPicture } from './step-pictures.ts'

/** A long job must not look as if it stopped: past {@link MAX_CLAUDE_TOTAL} its steps go on, with only the start of what they hold. */
export const MAX_CLAUDE_STEPS = 1_000
export const MAX_CLAUDE_TEXT = 8 * 1024
export const MAX_CLAUDE_TOTAL = 256 * 1024
/** A partial line is bounded too: emitted steps are capped, but so is the JSON waiting for its newline. */
export const MAX_CLAUDE_LINE = 16 * 1024 * 1024
const SHORT_TEXT = 200

const TRUNCATED = '… (truncated)'
const TRUNCATED_BYTES = Buffer.from(TRUNCATED, 'utf8')

/** Byte-bounded so multibyte output cannot be twice the advertised 8 KiB. */
export const bound = (text: string): string => {
  const bytes = Buffer.from(text, 'utf8')
  if (bytes.length <= MAX_CLAUDE_TEXT) return text
  const head = bytes.subarray(0, MAX_CLAUDE_TEXT - TRUNCATED_BYTES.length).toString('utf8').replace(/\uFFFD$/u, '')
  return `${head}${TRUNCATED}`
}

const contentOf = (step: CodingStep): string => step.kind === 'message' ? step.text : step.kind === 'tool_output' ? step.output : step.arguments
export const sizeOf = (step: CodingStep): number => Buffer.byteLength(contentOf(step), 'utf8')

/** The step as it is kept, when `kept` bytes of earlier ones are. */
export function fitted(step: CodingStep, kept: number): CodingStep {
  const cut = (text: string): string => {
    const whole = bound(text)
    return whole.length <= SHORT_TEXT || kept + Buffer.byteLength(whole, 'utf8') <= MAX_CLAUDE_TOTAL ? whole : `${whole.slice(0, SHORT_TEXT)}${TRUNCATED}`
  }
  return step.kind === 'message' ? { ...step, text: cut(step.text) } : step.kind === 'tool_output' ? { ...step, output: cut(step.output) } : { ...step, arguments: cut(step.arguments) }
}

const object = (value: unknown): Record<string, unknown> | undefined => typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : undefined

const text = (value: unknown): string => typeof value === 'string' ? value : ''

function contentText(value: unknown): string {
  if (typeof value === 'string') return value
  return Array.isArray(value) ? value.map(part => typeof part === 'string' ? part : text(object(part)?.['text'])).join('') : ''
}

/** The pictures of a result: what the program saw. */
function picturesOf(value: unknown): { pictures?: StepPicture[] } {
  const pictures = !Array.isArray(value) ? [] : value.flatMap((part): StepPicture[] => {
    const source = object(part)?.['type'] === 'image' ? object(object(part)?.['source']) : undefined
    return typeof source?.['data'] === 'string' && typeof source['media_type'] === 'string' ? [{ media_type: source['media_type'], data: source['data'] }] : []
  })
  return pictures.length === 0 ? {} : { pictures }
}

/** Incremental NDJSON parser. `write` returns the steps added by that chunk; `onSteps` sees the same batches. */
export class ClaudeCodeStdoutParser {
  private readonly decoder = new TextDecoder()
  private readonly collected: CodingStep[] = []
  private readonly calls = new Map<string, string>()
  private buffer = ''
  private skipLine = false
  private bytes = 0

  constructor(
    private readonly runId: string,
    private readonly onSteps?: (steps: CodingStep[]) => void,
    private readonly onError?: (error: unknown) => void,
  ) {}

  /** The step that holds a tool use, by Claude Code's own id for it. */
  stepOf(useId: string): string {
    return this.calls.get(useId) ?? useId
  }

  /** The steps emitted so far. */
  get steps(): readonly CodingStep[] {
    return this.collected
  }

  /** Feed one stdout chunk. Malformed lines are ignored. */
  write(chunk: string | Uint8Array): CodingStep[] {
    this.buffer += typeof chunk === 'string' ? chunk : this.decoder.decode(chunk, { stream: true })
    return this.consume(false)
  }

  /** Flush a trailing unterminated line. */
  end(): CodingStep[] {
    this.buffer += this.decoder.decode()
    return this.consume(true)
  }

  private consume(final: boolean): CodingStep[] {
    const emitted: CodingStep[] = []
    const lines = this.buffer.split('\n')
    this.buffer = final ? '' : lines.pop() ?? ''
    for (const raw of lines) {
      if (this.skipLine) {
        this.skipLine = false
        continue
      }
      const line = raw.endsWith('\r') ? raw.slice(0, -1) : raw
      if (line === '') continue
      if (Buffer.byteLength(line, 'utf8') > MAX_CLAUDE_LINE) {
        this.report(new Error('oversized stdout line'))
        continue
      }
      try {
        this.parseLine(JSON.parse(line) as unknown, emitted)
      } catch (error) {
        // A broken line is not worth failing the helper run; the caller may still want a diagnostic.
        this.report(error)
      }
    }
    // A line without a newline must not grow without bound; drop it and the rest of that line.
    if (!final && Buffer.byteLength(this.buffer, 'utf8') > MAX_CLAUDE_LINE) {
      this.buffer = ''
      this.skipLine = true
      this.report(new Error('oversized stdout line'))
    }
    if (emitted.length > 0) this.onSteps?.(emitted)
    return emitted
  }

  private report(error: unknown): void {
    try {
      this.onError?.(error)
    } catch {
      // Logging must not change the parser's behaviour either.
    }
  }

  private parseLine(frame: unknown, emitted: CodingStep[]): void {
    const row = object(frame)
    if (row?.['type'] !== 'assistant' && row?.['type'] !== 'user') return
    const content = object(row['message'])?.['content']
    // Claude Code marks the steps of a helper it started with the call that started it.
    const starter = text(row['parent_tool_use_id'])
    const parent = starter === '' ? {} : { parent: this.calls.get(starter) ?? starter }
    if (typeof content === 'string' && row['type'] === 'user') {
      // A helper's own task: the call that started it has it already.
      if (starter !== '') return
      this.emit({ id: '', kind: 'tool_output', call_id: '', output: content, at: this.now() }, emitted)
      return
    }
    if (!Array.isArray(content)) return
    for (const part of content) {
      const block = object(part)
      if (block === undefined) continue
      if (row['type'] === 'assistant') {
        if (block['type'] === 'text') {
          const value = text(block['text'])
          if (value !== '') this.emit({ id: '', kind: 'message', text: value, at: this.now(), ...parent }, emitted)
        } else if (block['type'] === 'tool_use') {
          const id = text(block['id'])
          const name = text(block['name'])
          if (id === '' || name === '') continue
          const stepId = this.nextId()
          this.calls.set(id, stepId)
          this.emit({ id: stepId, kind: 'tool_call', call_id: stepId, name, arguments: JSON.stringify(block['input'] ?? {}), at: this.now(), ...parent }, emitted)
        }
      } else if (block['type'] === 'tool_result') {
        const useId = text(block['tool_use_id'])
        if (useId === '') continue
        this.emit({
          id: '',
          kind: 'tool_output',
          call_id: this.calls.get(useId) ?? useId,
          output: contentText(block['content']),
          failed: block['is_error'] === true,
          ...picturesOf(block['content']),
          at: this.now(),
          ...parent,
        }, emitted)
      }
    }
  }

  private nextId(): string {
    return `item_${this.runId}_step_${String(this.collected.length + 1)}`
  }

  private now(): number {
    return Math.floor(Date.now() / 1000)
  }

  private emit(step: CodingStep, emitted: CodingStep[]): void {
    if (this.collected.length >= MAX_CLAUDE_STEPS) return
    const kept = fitted(step.id === '' ? { ...step, id: this.nextId() } : step, this.bytes)
    this.bytes += sizeOf(kept)
    this.collected.push(kept)
    emitted.push(kept)
  }
}
