/** Bounded projection of Claude Code SDK stdout lines into helper-card steps. */
import { describe, expect, it, vi } from 'vitest'
import { ClaudeCodeStdoutParser, MAX_CLAUDE_LINE, MAX_CLAUDE_STEPS, MAX_CLAUDE_TEXT, MAX_CLAUDE_TOTAL } from '../src/coding/claude-steps.ts'

const assistant = (content: unknown[]) => JSON.stringify({ type: 'assistant', message: { content } })
const user = (content: unknown[]) => JSON.stringify({ type: 'user', message: { content } })

describe('ClaudeCodeStdoutParser', () => {
  it('emits messages, tool calls and matching tool outputs in order', () => {
    const first = assistant([
      { type: 'text', text: 'I will check files' },
      { type: 'tool_use', id: 'toolu_1', name: 'Bash', input: { command: 'ls' } },
    ])
    const second = user([{ type: 'tool_result', tool_use_id: 'toolu_1', content: 'a.txt\nb.txt', is_error: false }])
    const steps = new ClaudeCodeStdoutParser('run-1').write(`${first}\n${second}\n`)
    expect(steps.map(step => step.kind)).toEqual(['message', 'tool_call', 'tool_output'])
    expect(steps[0]).toMatchObject({ id: 'item_run-1_step_1', text: 'I will check files' })
    expect(steps[1]).toMatchObject({ id: 'item_run-1_step_2', name: 'Bash', arguments: '{"command":"ls"}' })
    expect(steps[2]).toMatchObject({ id: 'item_run-1_step_3', call_id: steps[1]!.id, output: 'a.txt\nb.txt', failed: false })
  })

  it('marks the steps of a helper it started with the call that started it, and leaves out the helper\'s task', () => {
    const inner = (row: string) => JSON.stringify({ ...JSON.parse(row) as object, parent_tool_use_id: 'toolu_a' })
    const parser = new ClaudeCodeStdoutParser('r')
    const steps = parser.write([
      assistant([{ type: 'tool_use', id: 'toolu_a', name: 'Agent', input: { description: 'Read a.txt' } }]),
      inner(JSON.stringify({ type: 'user', message: { content: 'Read a.txt' } })),
      inner(assistant([{ type: 'tool_use', id: 'toolu_b', name: 'Read', input: {} }])),
      inner(user([{ type: 'tool_result', tool_use_id: 'toolu_b', content: '3' }])),
      user([{ type: 'tool_result', tool_use_id: 'toolu_a', content: '3' }]),
      assistant([{ type: 'text', text: 'It is 3' }]),
    ].join('\n') + '\n')
    expect(steps.map(step => [step.kind, step.parent])).toEqual([
      ['tool_call', undefined], ['tool_call', steps[0]!.id], ['tool_output', steps[0]!.id], ['tool_output', undefined], ['message', undefined],
    ])
    // What an approval names.
    expect([parser.stepOf('toolu_b'), parser.stepOf('unknown')]).toEqual([steps[1]!.id, 'unknown'])
  })

  it('buffers a partial line and flushes a final unterminated line', () => {
    const line = assistant([{ type: 'text', text: 'done' }])
    const parser = new ClaudeCodeStdoutParser('run-1')
    expect(parser.write(line.slice(0, 20))).toEqual([])
    expect(parser.write(line.slice(20))).toEqual([])
    expect(parser.end().flatMap(step => step.kind === 'message' ? [step.text] : [])).toEqual(['done'])
  })

  it('ignores malformed, non-message and thinking lines', () => {
    const lines = [
      'not json',
      JSON.stringify({ type: 'system', subtype: 'init' }),
      JSON.stringify({ type: 'result', subtype: 'success', result: 'done' }),
      assistant([{ type: 'thinking', thinking: 'secret' }]),
    ]
    expect(new ClaudeCodeStdoutParser('run-1').write(`${lines.join('\n')}\n`)).toEqual([])
  })

  it('truncates large outputs before emitting them', () => {
    const line = user([{ type: 'tool_result', tool_use_id: 'toolu_1', content: 'x'.repeat(MAX_CLAUDE_TEXT + 500) }])
    const [step] = new ClaudeCodeStdoutParser('run-1').write(`${line}\n`)
    expect(step).toMatchObject({ kind: 'tool_output' })
    const output = step?.kind === 'tool_output' ? step.output : ''
    expect(output).toContain('… (truncated)')
    expect(output.length).toBeLessThanOrEqual(MAX_CLAUDE_TEXT)
  })

  it('bounds an unterminated line by bytes, not UTF-16 units', () => {
    const onError = vi.fn()
    const parser = new ClaudeCodeStdoutParser('run-1', undefined, onError)
    expect(parser.write('é'.repeat(MAX_CLAUDE_LINE / 2 + 100))).toEqual([])
    const steps = parser.write(`\n${assistant([{ type: 'text', text: 'after' }])}\n`)
    expect(steps.flatMap(step => step.kind === 'message' ? [step.text] : [])).toEqual(['after'])
    expect(onError).toHaveBeenCalled()
  })

  it('reads plain strings inside a tool result content array', () => {
    const [step] = new ClaudeCodeStdoutParser('run-1').write(`${user([{ type: 'tool_result', tool_use_id: 'toolu_1', content: ['one', 'two'] }])}\n`)
    expect(step).toMatchObject({ kind: 'tool_output', output: 'onetwo' })
  })

  it('drops an oversized line without buffering it and keeps parsing later lines', () => {
    const onError = vi.fn()
    const parser = new ClaudeCodeStdoutParser('run-1', undefined, onError)
    expect(parser.write('x'.repeat(MAX_CLAUDE_LINE + 100))).toEqual([])
    const steps = parser.write(`\n${assistant([{ type: 'text', text: 'after' }])}\n`)
    expect(steps.flatMap(step => step.kind === 'message' ? [step.text] : [])).toEqual(['after'])
    expect(parser.end()).toEqual([])
    expect(onError).toHaveBeenCalled()
  })

  it('counts the text and total caps in bytes, not UTF-16 units', () => {
    const line = user([{ type: 'tool_result', tool_use_id: 'toolu_1', content: 'é'.repeat(MAX_CLAUDE_TEXT) }])
    const [step] = new ClaudeCodeStdoutParser('run-1').write(`${line}\n`)
    expect(step).toMatchObject({ kind: 'tool_output' })
    const output = step?.kind === 'tool_output' ? step.output : ''
    expect(output).toContain('… (truncated)')
    expect(Buffer.byteLength(output, 'utf8')).toBeLessThanOrEqual(MAX_CLAUDE_TEXT)
  })

  it('stops at the step count cap', () => {
    const lines = Array.from({ length: MAX_CLAUDE_STEPS + 5 }, () => assistant([{ type: 'text', text: 'x' }]))
    const steps = new ClaudeCodeStdoutParser('run-1').write(`${lines.join('\n')}\n`)
    expect(steps).toHaveLength(MAX_CLAUDE_STEPS)
    expect(steps.at(-1)?.id).toBe(`item_run-1_step_${String(MAX_CLAUDE_STEPS)}`)
  })

  it('past the total text cap keeps every step, cut short', () => {
    const lines = Array.from({ length: 40 }, () => assistant([{ type: 'text', text: 'x'.repeat(MAX_CLAUDE_TEXT + 500) }]))
    const steps = new ClaudeCodeStdoutParser('run-1').write(`${lines.join('\n')}\n`)
    const bytes = steps.reduce((sum, step) => sum + Buffer.byteLength(step.kind === 'message' ? step.text : step.kind === 'tool_output' ? step.output : step.arguments, 'utf8'), 0)
    expect(steps).toHaveLength(40)
    expect(bytes).toBeLessThanOrEqual(MAX_CLAUDE_TOTAL + MAX_CLAUDE_TEXT + 40 * 250)
  })

  it('reports malformed lines through onError', () => {
    const onError = vi.fn()
    new ClaudeCodeStdoutParser('run-1', undefined, onError).write('not json\n')
    expect(onError).toHaveBeenCalledTimes(1)
  })

  it('passes each newly emitted batch to onSteps once', () => {
    const onSteps = vi.fn()
    const parser = new ClaudeCodeStdoutParser('run-1', onSteps)
    parser.write(`${assistant([{ type: 'text', text: 'working' }])}\n`)
    parser.write(`${user([{ type: 'tool_result', tool_use_id: 'toolu_1', content: 'ok' }])}\n`)
    expect(onSteps).toHaveBeenCalledTimes(2)
    expect(onSteps.mock.calls.map(call => (call[0] as unknown[]).length)).toEqual([1, 1])
  })
})
