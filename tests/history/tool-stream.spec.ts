import type { AssistantStreamFrame } from '@deepseek-ai/dsh-agent'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ToolCallStreamer, type ToolCallDelta } from '../../src/history/tool-stream.ts'

const chunk = (id: string, argumentsDelta: string, name?: string): AssistantStreamFrame => ({
  type: 'chunk', attemptId: 'a1', revision: 1, index: 0, time: 0,
  chunk: { type: 'tool-call-delta', index: 0, id, argumentsDelta, ...(name === undefined ? {} : { name }) },
} as unknown as AssistantStreamFrame)

describe('tool call streamer', () => {
  let sent: ToolCallDelta[]
  let streamer: ToolCallStreamer

  beforeEach(() => {
    vi.useFakeTimers()
    sent = []
    streamer = new ToolCallStreamer((_sessionId, event) => { sent.push(event) })
  })
  afterEach(() => {
    streamer.dispose()
    vi.useRealTimers()
  })

  it('batches show_app arguments with the offset of what was already sent', () => {
    streamer.accept('s1', chunk('c1', '', 'show_app'))
    streamer.accept('s1', chunk('c1', '{"title":'))
    streamer.accept('s1', chunk('c1', '"Tip"'))
    expect(sent).toEqual([])
    vi.advanceTimersByTime(100)
    streamer.accept('s1', chunk('c1', ',"html":"<p>'))
    vi.advanceTimersByTime(100)
    const first = '{"title":"Tip"'
    expect(sent).toEqual([
      { type: 'agent.session.tool_call.delta', session_id: 's1', call_id: 'c1', name: 'show_app', offset: 0, delta: first },
      { type: 'agent.session.tool_call.delta', session_id: 's1', call_id: 'c1', name: 'show_app', offset: first.length, delta: ',"html":"<p>' },
    ])
  })

  it('sends nothing for other tools', () => {
    streamer.accept('s1', chunk('c1', '{"command":', 'bash'))
    streamer.accept('s1', chunk('c1', '"ls"}'))
    vi.advanceTimersByTime(1000)
    expect(sent).toEqual([])
  })

  it('sends what is pending when the attempt ends', () => {
    streamer.accept('s1', chunk('c1', '{}', 'show_app'))
    streamer.accept('s1', { type: 'end', attemptId: 'a1', revision: 2, index: 1, outcome: { kind: 'abandoned' } } as unknown as AssistantStreamFrame)
    expect(sent).toMatchObject([{ call_id: 'c1', offset: 0, delta: '{}' }])
    vi.advanceTimersByTime(1000)
    expect(sent).toHaveLength(1)
  })
})
