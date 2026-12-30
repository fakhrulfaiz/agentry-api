/** Claude Code answering inside a chat: the real runner with a fake CLI, and its steps as the chat's items. */
import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { brainRoute, chatBrain, settleChatBrain, taskOf, type BrainStep } from '../src/coding/chat-brain.ts'
import { setCodingHost } from '../src/coding/host.ts'
import { answerInSandbox, codingProvider, mountRunner, reservationOf } from '../src/coding/run.ts'
import { LiveWords, type WritingEvent } from '../src/coding/live-words.ts'
import type { ExternalRun } from '../src/coding/runs.ts'
import { ItemTimer } from '../src/history/item-timer.ts'
import { itemsFromEvent } from '../src/items.ts'
import type { OAIAgent } from '../src/types.ts'
import { hostWith } from './support/coding-host.ts'
import { localSubprocess as subprocess } from './support/local-subprocess.ts'

const FAKE = `
const fs = require('fs')
const argv = process.argv.slice(2)
const part = (event, parent = null) => out({ type: 'stream_event', parent_tool_use_id: parent, event })
const out = (frame) => process.stdout.write(JSON.stringify(frame) + '\\n')
let stdin = ''
process.stdin.on('data', (chunk) => { stdin += chunk })
process.stdin.on('end', () => {
  fs.appendFileSync(process.env.FAKE_OUT, JSON.stringify({ argv, stdin }) + '\\n')
  if (process.env.FAKE_OLD && argv.includes('--system-prompt-snapshot')) { process.stderr.write("error: unknown option '--system-prompt-snapshot'\\n"); process.exit(1) }
  if (argv.includes('gone')) { process.stderr.write('No conversation found with session ID: gone\\n'); process.exit(1) }
  out({ type: 'system', subtype: 'init', session_id: 'own-1' })
  if (stdin.includes('wait')) { setInterval(() => undefined, 1000); return }
  if (stdin.includes('slowly')) {
    part({ type: 'content_block_start', content_block: { type: 'thinking' } })
    part({ type: 'content_block_start', content_block: { type: 'text', text: '' } })
    part({ type: 'content_block_delta', delta: { type: 'text_delta', text: 'I look ' } })
    part({ type: 'content_block_delta', delta: { type: 'text_delta', text: 'first.' } })
    part({ type: 'content_block_delta', delta: { type: 'text_delta', text: 'Not mine' } }, 'toolu_0')
    out({ type: 'assistant', message: { content: [{ type: 'text', text: 'I look first.' }] } })
    part({ type: 'content_block_start', content_block: { type: 'tool_use', id: 'toolu_1', name: 'Bash' } })
  }
  if (stdin.includes('big')) out({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'toolu_0', content: 'x'.repeat(200000) }] } })
  out({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'toolu_1', name: 'Bash', input: { command: 'ls' } }] } })
  out({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'toolu_1', content: 'a.txt' }] } })
  out({ type: 'assistant', message: { content: [{ type: 'text', text: 'One file.' }] } })
  out({ type: 'result', subtype: 'success', is_error: false, result: 'One file.', usage: { input_tokens: 5, output_tokens: 2, cache_read_input_tokens: 9 } })
})
`

let recorded: ExternalRun[]
let outFile: string
let off: () => void
let cwd: string

beforeEach(() => {
  const dir = mkdtempSync(join(tmpdir(), 'chat-brain-'))
  cwd = mkdtempSync(join(tmpdir(), 'chat-brain-work-'))
  outFile = join(dir, 'out.jsonl')
  const script = join(dir, 'claude')
  writeFileSync(script, `#!${process.execPath}\n${FAKE}`)
  chmodSync(script, 0o755)
  process.env['AGENTRY_CLAUDE_CODE_COMMAND'] = script
  process.env['FAKE_OUT'] = outFile
  recorded = []
  setCodingHost(hostWith({ credential: async () => 'token', record: async (_owner, run) => { recorded.push(run) } }))
  off = mountRunner('sbx_b', codingProvider({ name: 'coding-sbx_b', owner: 'o1', sandboxId: 'sbx_b', subprocess, logger: { warn: () => undefined } }))
})

afterEach(() => {
  off()
  setCodingHost(undefined)
  delete process.env['AGENTRY_CLAUDE_CODE_COMMAND']
  delete process.env['FAKE_OUT']
})

let shown: WritingEvent[] = []
const live = new LiveWords((event) => { shown.push(event) }, () => 'evt')
const brain = (sandboxId: string | undefined = 'sbx_b') => chatBrain('claude-code', {
  chatOf: async () => ({ owner: 'o1', cwd, sandboxId, agent: { instructions: 'Be short.' }, about: ['You are Ada.'], said: undefined }),
  live, keepPlan: async () => undefined, warn: () => undefined,
})
async function ask(question: { text: string; resume?: string; earlier?: string; signal?: AbortSignal }, from = brain()) {
  const steps: BrainStep[] = []
  const sessions: string[] = []
  const end = await from.answer({ chat: 'sess_1', signal: new AbortController().signal, ...question }, { step: step => { steps.push(step) }, session: id => { sessions.push(id) } })
  return { end, steps, sessions }
}
const sent = (): { argv: string[]; stdin: string } => JSON.parse(readFileSync(outFile, 'utf8').trim().split('\n').at(-1)!) as { argv: string[]; stdin: string }

const told = (): string | undefined => { const { argv } = sent(); return argv[argv.indexOf('--append-system-prompt') + 1] }

describe('Claude Code answers in the chat', () => {
  it('shows what it writes before that is a step, and lets go of it at the end', async () => {
    shown = []
    const { steps } = await ask({ text: 'slowly' })
    const seen = shown.map(({ text, doing }) => [text, doing?.kind])
    expect(seen[0]).toEqual(['', 'thinking'])
    // The words stay until the call after them saves them; a helper's are left out.
    expect(seen).toContainEqual(['I look first.', undefined])
    expect(shown.some(one => one.text.includes('Not mine'))).toBe(false)
    expect(seen.at(-1)).toEqual(['One file.', undefined])
    expect(steps.map(step => step.kind)).toEqual(['said', 'call', 'result', 'said'])
    expect(live.of('sess_1')).toBeUndefined()
  })

  it('keeps a step whose output is a very long line', async () => {
    const { steps } = await ask({ text: 'big' })
    expect(steps[0]).toMatchObject({ kind: 'result', call: 'toolu_0' })
  })

  it('gives its steps, its session and the answer to the chat, and stores no run beside it', async () => {
    const { end, steps, sessions } = await ask({ text: 'What is here?', earlier: 'You: hi' })
    expect(end).toEqual({ ok: true, answer: 'One file.', usage: { input: 5, output: 2, cached: 9 } })
    expect(steps.map(step => step.kind)).toEqual(['call', 'result', 'said'])
    expect(steps[0]).toMatchObject({ name: 'Bash' })
    expect(steps[1]).toMatchObject({ call: (steps[0] as { call: string }).call, output: 'a.txt' })
    expect(sessions.at(-1)).toBe('own-1')
    expect(sent().stdin).toBe('Said in this chat before, without you:\nYou: hi\n\nThe new message:\nWhat is here?')
    expect(told()).toBe('Instructions for this chat:\nBe short.\n\nYou are Ada.')
    expect(recorded).toEqual([])
    expect(reservationOf('sbx_b')).toBeUndefined()
  })

  it('goes on in its own session with the new message only, and says when that session is gone', async () => {
    await ask({ text: 'And now?', resume: 'own-1' })
    expect(sent()).toMatchObject({ stdin: 'And now?', argv: expect.arrayContaining(['--resume', 'own-1']) as string[] })
    // What it is told goes with every message, so a change counts at once.
    expect(told()).toContain('You are Ada.')
    const { end, steps } = await ask({ text: 'And now?', resume: 'gone' })
    expect(end).toMatchObject({ ok: false, lost: true })
    expect(steps).toEqual([])
  })

  it('is told anew each time, also by an older program that cannot forget the first time', async () => {
    await ask({ text: 'a' })
    expect(sent().argv.join(' ')).toContain('--system-prompt-snapshot off')
    process.env['FAKE_OLD'] = '1'
    try { expect((await ask({ text: 'b' })).end).toMatchObject({ ok: true }) } finally { delete process.env['FAKE_OLD'] }
    expect(sent().argv).not.toContain('--system-prompt-snapshot')
    expect(told()).toContain('Be short.')
  })

  it('stops with the turn and frees the sandbox', async () => {
    const stop = new AbortController()
    const answer = ask({ text: 'wait', signal: stop.signal })
    setTimeout(() => { stop.abort() }, 1500)
    expect((await answer).end).toMatchObject({ ok: false })
    expect(reservationOf('sbx_b')).toBeUndefined()
  })

  it('says in words why it cannot answer', async () => {
    expect((await ask({ text: 'x' }, chatBrain('claude-code', { chatOf: async () => ({ owner: 'o1', cwd, sandboxId: undefined, agent: { instructions: null }, about: [] }), keepPlan: async () => undefined, warn: () => undefined }))).end).toMatchObject({ ok: false, problem: expect.stringContaining('needs a sandbox') as string })
    await expect(answerInSandbox('sbx_none', { chat: 'c', cwd, tool: 'claude-code', task: 'x', signal: new AbortController().signal }, { step: () => undefined, session: () => undefined })).rejects.toThrow('not running')
  })
})

describe('what it reads', () => {
  it('is the chat as the person sees it when it starts, and only what it missed later', () => {
    expect(taskOf({ text: 'now', earlier: 'from the log' }, 'You: hi\nBot: hello')).toBe('Said in this chat before, without you:\nYou: hi\nBot: hello\n\nThe new message:\nnow')
    expect(taskOf({ text: 'now', resume: 'own-1' }, 'You: hi\nBot: hello')).toBe('now')
    expect(taskOf({ text: 'now', resume: 'own-1', earlier: 'missed' }, 'You: hi')).toContain('missed')
    // A program reads a skill or command only as the first thing in the message.
    expect(taskOf({ text: '/tidy my list', resume: 'own-1', earlier: 'missed' })).toBe('/tidy my list\n\nSaid in this chat before, without you:\nmissed')
    expect(taskOf({ text: '/home/me is full', resume: 'own-1', earlier: 'missed' })).toMatch(/^Said in this chat/u)
  })
})

describe('which chats have it', () => {
  const agent = (value: unknown): OAIAgent => ({ model: 'm', brain: value }) as unknown as OAIAgent
  const here = { mounted: new Set(['claude-code']), hasPlace: true }
  it('only chats where it has a place, whose agent is mounted, whatever the request says', () => {
    expect(brainRoute(settleChatBrain(agent({ tool: 'claude-code', model: 'sonnet' }), here))).toEqual({ provider: 'brain', model: 'brain/claude-code@sonnet' })
    for (const other of [{ hasPlace: false }, { mounted: new Set<string>() }]) {
      expect(brainRoute(settleChatBrain(agent({ tool: 'claude-code', in_chat: true }), { ...here, ...other }))).toBeUndefined()
    }
    expect(brainRoute(settleChatBrain(agent(null), here))).toBeUndefined()
  })
})

describe('its steps as items', () => {
  it('are the items of Agentry\'s own steps, with the time a call took', () => {
    const timer = new ItemTimer()
    const event = (seq: number, step: unknown) => ({ type: 'plugin:brains/step', ignorable: true, seq, time: seq * 1000, data: { brain: 'claude-code', step } }) as never
    const read = (value: never) => { const items = itemsFromEvent(value, 'turn_1'); timer.settle(value, items); return items[0]! }
    const call = read(event(1, { kind: 'call', id: 'a', call: 'toolu_1', name: 'Bash', input: '{"command":"ls"}', at: 1 }))
    expect(read(event(2, { kind: 'call', id: 'd', call: 'toolu_2', name: 'mcp__agentry__show_app', input: '{}', at: 2 }))).toMatchObject({ name: 'show_app' })
    const result = read(event(3, { kind: 'result', id: 'b', call: 'toolu_1', output: 'no', failed: true, at: 3, parent: 'toolu_0' }))
    expect(call).toMatchObject({ type: 'function_call', name: 'Bash', arguments: { command: 'ls' }, call_id: 'toolu_1', turn_id: 'turn_1', timing: { started_at_ms: 1000, completed_at_ms: 3000 } })
    expect(result).toMatchObject({ type: 'function_call_output', call_id: 'toolu_1', output: 'no', status: 'failed', parent_call_id: 'toolu_0' })
    expect(read(event(4, { kind: 'said', id: 'c', text: 'Looking.', at: 4 }))).toMatchObject({ type: 'message', role: 'assistant', content: [{ text: 'Looking.' }] })
    expect(itemsFromEvent(event(5, null), 'turn_1')).toEqual([])
  })
})
