/** Pure projection of Claude Code runs into the existing synthetic-subagent item shapes. */
import { describe, expect, it } from 'vitest'
import { finalizeClaudeRun, runItems, runResource, type ClaudeCodeStep, type ExternalRun } from '../src/claude-code/runs.ts'

const run = (over: Partial<ExternalRun> = {}): ExternalRun => ({
  id: 'run-1',
  object: 'external_run',
  session_id: 'sess_a',
  name: 'Claude Code',
  provider: 'claude-code',
  prompt: 'make HELLO2.md',
  status: 'running',
  created_at: 100,
  ...over,
})

const text = (item: { content: Array<{ text?: string }> }): string => item.content.map(part => part.text ?? '').join('')

const steps: ClaudeCodeStep[] = [
  { id: 'item_run-1_step_1', kind: 'tool_call', call_id: 'toolu_1', name: 'Bash', arguments: '{"command":"ls"}', at: 101 },
  { id: 'item_run-1_step_2', kind: 'tool_output', call_id: 'toolu_1', output: 'a.txt\n', at: 102 },
  { id: 'item_run-1_step_3', kind: 'message', text: 'Final answer', at: 103 },
]

describe('runItems', () => {
  it('interleaves bounded steps and suppresses an answer that already arrived as a live message', () => {
    const items = runItems(finalizeClaudeRun(run({ status: 'completed', closed_at: 110, answer: 'Final answer', steps }), 'Final answer'))
    expect(items.map(item => item.id)).toEqual([
      'item_run-1_user',
      'item_run-1_step_1',
      'item_run-1_step_2',
      'item_run-1_step_3',
    ])
    expect(items[1]).toMatchObject({ type: 'function_call', call_id: 'toolu_1', name: 'Bash', arguments: '{"command":"ls"}', status: 'completed' })
    expect(items[2]).toMatchObject({ type: 'function_call_output', call_id: 'toolu_1', output: 'a.txt\n', status: 'completed' })
    expect(items[3]).toMatchObject({ type: 'message', role: 'assistant', status: 'completed' })
    expect(text(items[3] as { content: Array<{ text?: string }> })).toBe('Final answer')
  })

  it('keeps the answer item when it is not a live message', () => {
    const items = runItems(run({ status: 'completed', closed_at: 110, answer: 'All done', steps: steps.slice(0, 2) }))
    expect(items.map(item => item.id)).toEqual(['item_run-1_user', 'item_run-1_step_1', 'item_run-1_step_2', 'item_run-1_answer'])
  })

  it('adds an install note as its own message when the final answer is a duplicate', () => {
    const final = finalizeClaudeRun(run({ status: 'completed', closed_at: 110, answer: 'Final answer', steps }), 'Final answer', 'Claude Code was installed first.')
    const items = runItems(final)
    const assistant = items.filter(item => item.type === 'message' && item.role === 'assistant')
    expect(assistant.map(item => text(item as { content: Array<{ text?: string }> }))).toEqual(['Final answer', 'Claude Code was installed first.'])
    expect(items.some(item => item.id === 'item_run-1_answer')).toBe(false)
  })

  it('uses stable ids across projections', () => {
    const value = run({ status: 'completed', closed_at: 110, answer: 'All done', steps })
    expect(runItems(value).map(item => item.id)).toEqual(runItems(value).map(item => item.id))
  })
})

describe('runResource', () => {
  it('carries the transcript id only when the CLI started one', () => {
    expect(runResource(run({ transcript_id: 'abc-123' }))).toMatchObject({ transcript_id: 'abc-123' })
    expect('transcript_id' in runResource(run())).toBe(false)
  })
})
