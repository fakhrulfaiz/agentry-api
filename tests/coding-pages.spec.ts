import { describe, expect, it } from 'vitest'
import { pagesOf } from '../src/coding/pages.ts'
import { mountShowApp } from '../src/mount-show-app.ts'
import { ownerId } from '../src/auth/authenticator.ts'
import { MemoryStore } from './support/memory-store.ts'

let n = 0
const call = (name: string, args: unknown, output = 'ok', isError = false) => {
  const call_id = `c${String(++n)}`
  return [{ kind: 'tool_call', id: `i${call_id}`, call_id, name, arguments: typeof args === 'string' ? args : JSON.stringify(args) }, { kind: 'tool_output', id: `o${call_id}`, call_id, output, failed: isError }] as never[]
}

describe('the pages of a run', () => {
  it('finds HTML files the agent wrote inside the workspace, however the agent names them', () => {
    expect(pagesOf([
      ...call('Write', { file_path: '/work/site/index.html', content: 'x' }),
      ...call('Write', { file_path: '/work/site/main.css', content: 'x' }),
      ...call('Read', { file_path: '/work/read.html' }),
      ...call('Write', { file_path: '/other/away.html', content: 'x' }),
      ...call('Write', { file_path: '/work/no.html', content: 'x' }, 'denied', true),
      ...call('Edit', { changes: [{ path: 'codex.html', kind: 'add' }, { path: 'old.html', kind: 'delete' }] }),
      ...call('Write', '{"file_path":"/work/long.html","content":"<h1>cut off… (truncated)'),
    ], '/work')).toEqual(['site/index.html', 'codex.html', 'long.html'])
    expect(pagesOf(call('Write', { file_path: 'C:\\Users\\a\\work\\site\\index.html' }), 'C:\\Users\\a\\work')).toEqual(['site/index.html'])
  })

  it('leaves out a page the agent handed over itself', () => {
    expect(pagesOf([...call('Write', { file_path: '/work/a.html' }), ...call('mcp__agentry__present', { files: [{ path: 'a.html' }] }, 'Presented /work/a.html')], '/work')).toEqual([])
  })
})

it('keeps an app that an agent brain shows, as its call is not in the log', async () => {
  const store = new MemoryStore(), owner = ownerId('alice')
  await store.ensureOwner(owner)
  const tools = new Map<string, { execute(args: unknown, exec?: unknown): Promise<{ app_id: string }> }>()
  mountShowApp({ tools: { register: (tool: { name: string }) => { tools.set(tool.name, tool as never) } } } as never, { store, owner, sessionId: 's1', apps: async () => [] })
  const show = tools.get('show_app')!
  await show.execute({ title: 'Mine', html: '<p>log</p>' }, { callId: 'call_1' })
  expect(await store.appEdits.list(owner, 's1')).toEqual([])
  const { app_id } = await show.execute({ title: 'Tip', html: '<p>one</p>' }, { callId: 'brain:run1:1' })
  await show.execute({ title: 'Tip', app_id, html: '<p>two</p>' }, { callId: 'brain:run1:2' })
  expect(await store.appEdits.list(owner, 's1')).toMatchObject([{ appId: app_id, title: 'Tip', kind: 'app', html: '<p>two</p>' }])
})
