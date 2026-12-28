import type { AssistantStreamFrame } from '@deepseek-ai/dsh-agent'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { LiveWords, type WritingEvent } from '../../src/coding/live-words.ts'
import { LiveStream } from '../../src/history/live-stream.ts'

const frame = (attemptId: string, chunk?: object): AssistantStreamFrame =>
  ({ type: chunk === undefined ? 'end' : 'chunk', attemptId, revision: 1, index: 0, time: 0, chunk }) as unknown as AssistantStreamFrame
const thinks = (text: string) => ({ type: 'reasoning-delta', index: 0, text })
const says = (text: string) => ({ type: 'text-delta', index: 1, text })

let sent: WritingEvent[]
let live: LiveStream
beforeEach(() => {
  vi.useFakeTimers()
  sent = []
  live = new LiveStream(new LiveWords((event) => { sent.push(event) }, () => 'e'))
})
afterEach(() => { live.dispose(); vi.useRealTimers() })

const take = (...frames: AssistantStreamFrame[]) => {
  for (const one of frames) { live.accept('s', one); vi.advanceTimersByTime(200) }
  return sent.splice(0).map(({ text, doing }) => ({ text, ...(doing === undefined ? {} : { doing }) }))
}

it('tells the newest line of the thought, then the words, and clears them once the step is saved', () => {
  expect(take(frame('a', thinks('▸ planner')), frame('a', thinks(' · 4s\n▸ exec')), frame('a', thinks('utor')), frame('a', says('Tea')), frame('a', says(' is hot')), frame('a'))).toEqual([
    { text: '', doing: { kind: 'thinking', line: '▸ planner' } },
    { text: '', doing: { kind: 'thinking', line: '▸ exec' } },
    { text: '', doing: { kind: 'thinking', line: '▸ executor' } },
    { text: 'Tea' }, { text: 'Tea is hot' }, { text: '' },
  ])
})

it('forgets the words of an attempt that is tried again, and says which tool is being called', () => {
  expect(take(frame('a', says('Half')), frame('b', { type: 'tool-call-delta', index: 0, id: 'c', name: 'bash', argumentsDelta: '' }))).toEqual([
    { text: 'Half' }, { text: '' }, { text: '', doing: { kind: 'tool', name: 'bash' } },
  ])
})

it('leaves an app that is being written to its own frames', () => {
  expect(take(frame('a', { type: 'tool-call-delta', index: 0, id: 'c', name: 'show_app', argumentsDelta: '{' }), frame('a'))).toEqual([])
})
