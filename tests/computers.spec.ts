/** A person's own computers: whose they are, what a chat gets, and the question before the first use. */
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { Context } from '@deepseek-ai/cordis'
import { startTestService, type TestService } from '@agentry/sandbox/testing'
import type { ExternalApproval } from '../src/approvals/approval-bridge.ts'
import { decideRequest, describeRequest } from '../src/approvals/levels.ts'
import { Computers, type OwnComputer } from '../src/computers/computers.ts'
import { COMPUTER_NEEDS_ALLOW, COMPUTER_REFUSED, forgetComputerAnswers, mountComputersGate } from '../src/computers/gate.ts'
import { SandboxServices } from '../src/sandbox/services.ts'
import { MemoryStore } from './support/memory-store.ts'

describe('the computers of a person', () => {
  let service: TestService
  beforeEach(async () => { service = await startTestService() })
  afterEach(async () => { await service.close() })

  it('are theirs alone, and are what makes the tools appear', async () => {
    const store = new MemoryStore()
    const computers = new Computers(new SandboxServices({ env: { url: service.url, key: service.key }, store: () => store.sandboxServices, secretsKey: 'x'.repeat(32), workspacesRoot: '/tmp', here: false }))
    expect(await computers.tools('alice', 'use')).toEqual([])
    const { code, address } = await computers.newCode('alice')
    expect(address).toBe(service.url)
    const linked = await fetch(`${service.url}/v1/computers/link`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ code, name: 'Laptop' }) })
    expect(linked.status).toBe(201)

    const [laptop] = (await computers.list('alice')).data
    expect(laptop).toMatchObject({ name: 'Laptop', connected: false, windows: [] })
    expect((await computers.list('bob')).data).toEqual([])
    await expect(computers.remove('bob', laptop!.id)).rejects.toThrow(/no such computer/)

    const [look] = await computers.tools('alice', 'look')
    expect(look!.allowed_tools).toEqual(['computer_list', 'computer_read', 'computer_zoom'])
    expect(look!.transport).toMatchObject({ headers: { 'X-Agentry-Owner': 'alice' } })
    expect((await computers.tools('alice', 'use'))[0]!.allowed_tools).toContain('computer_click')

    await computers.remove('alice', laptop!.id)
    expect((await computers.list('alice')).data).toEqual([])
    await service.close()
    expect((await computers.list('alice')).away).toHaveLength(1)
  })
})

describe('the question before a computer is used', () => {
  afterEach(() => { forgetComputerAnswers() })
  const laptop = (id: string, window: string): OwnComputer => ({ id, name: `Laptop ${id}`, connected: true, windows: [{ id: window, title: 'Budget\n.xlsx', app: 'Excel', minimized: false }], created_at: 1, service_id: 's' })
  function gate(answers: string[], unattended = false, computers = [laptop('a', 'win_1'), laptop('b', 'win_2')]) {
    const asked: ExternalApproval[] = []
    let hook: (exec: object, next: () => Promise<unknown>) => Promise<unknown>
    mountComputersGate({ on: (_event: string, fn: typeof hook) => { hook = fn } } as unknown as Context, {
      sessionId: 'sess_1', unattended, computers: async () => computers, apps: async () => [{ name: 'Excel', app: 'EXCEL.EXE', each: false }, { name: 'Google Chrome', app: 'chrome.exe', each: true }, { name: 'Grid', app: 'grid.exe', each: false, by: 'Launcher', open: false }, { name: 'Deck', app: 'deck.exe', each: false, by: 'Launcher', open: true }],
      approve: async (_id, request) => { asked.push(request); return (answers.shift() ?? 'rejected') as 'rejected' },
    })
    return { asked, call: (name: string, args: unknown = {}) => hook({ name, arguments: args }, async () => 'ran') }
  }

  it('comes once for each computer, and never for the list or other tools', async () => {
    const { asked, call } = gate(['allowed-once', 'rejected'])
    expect(await call('mcp__computer__computer_list')).toBe('ran')
    expect(await call('bash')).toBe('ran')
    expect(asked).toEqual([])
    expect(await call('mcp__computer__computer_read', { window: 'win_1' })).toBe('ran')
    expect(await call('mcp__computer__computer_click', JSON.stringify({ window: 'win_1' }))).toBe('ran')
    expect(asked.map(a => a.prompt)).toEqual(['Use Laptop a in this chat: the windows you share from it, now "Budget .xlsx" (Excel)'])
    expect(await call('mcp__computer_2__computer_click', { window: 'win_2' })).toEqual({ kind: 'deny', reason: COMPUTER_REFUSED })
    expect(await call('mcp__computer__computer_click', { window: 'win_9' })).toMatchObject({ kind: 'deny' })
  })

  it('is one of its own for a program, and its windows are only for a chat that asked', async () => {
    const pc = { ...laptop('a', 'win_1'), apps: true }
    const { asked, call } = gate(['allowed-once', 'allowed-once', 'rejected'], false, [pc])
    expect(await call('mcp__computer__computer_app')).toBe('ran')
    expect(await call('mcp__computer__computer_app', { app: 'PowerShell' })).toMatchObject({ kind: 'deny' })
    expect(asked).toEqual([])
    expect(await call('mcp__computer__computer_app', { app: 'excel' })).toBe('ran')
    pc.windows.push({ id: 'win_3', title: 'Book1', app: 'EXCEL.EXE', minimized: false, asked: 'Excel' }, { id: 'win_4', title: 'Inbox', app: 'chrome.exe', minimized: false, asked: 'Google Chrome' })
    expect(await call('mcp__computer__computer_read', { window: 'win_3' })).toBe('ran')
    expect(asked.map(a => a.prompt)).toEqual(['Use Excel on Laptop a in this chat, with all its windows'])
    // The windows the person ticked are another question, and so is a program another chat asked for.
    expect(await call('mcp__computer__computer_read', { window: 'win_1' })).toBe('ran')
    expect(await call('mcp__computer__computer_read', { window: 'win_4' })).toMatchObject({ kind: 'deny', reason: COMPUTER_REFUSED })
    expect(asked).toHaveLength(3)
    const info = (request: ExternalApproval) => describeRequest({ toolName: request.toolName }, { name: request.toolName, arguments: request.input }, 'mcp__composio__')
    expect(info(asked[0]!)).toMatchObject({ needsYes: true, keys: ['computer-app:a:excel.exe:Excel on Laptop a'] })
    // A browser is signed in to everything: there is no "always" for it.
    expect(info(asked[2]!)).toEqual({ alwaysAsk: true, file: false })
  })

  it('names what opened a program, and does not ask about one that only its launcher can open', async () => {
    const { asked, call } = gate(['allowed-once'], false, [{ ...laptop('a', 'win_1'), apps: true }])
    expect(await call('mcp__computer__computer_app', { app: 'grid' })).toMatchObject({ kind: 'deny', reason: expect.stringMatching(/opened from Launcher/) })
    expect(asked).toEqual([])
    expect(await call('mcp__computer__computer_app', { app: 'deck' })).toBe('ran')
    expect(asked.map(a => a.prompt)).toEqual(['Use Deck (opened by Launcher) on Laptop a in this chat, with all its windows'])
  })

  it('is not waited for when nobody is there', async () => {
    const { asked, call } = gate(['unavailable'], true)
    expect(await call('mcp__computer__computer_read', { window: 'win_1' })).toEqual({ kind: 'deny', reason: COMPUTER_NEEDS_ALLOW })
    expect(asked[0]!.unattended).toBe(true)
  })

  it('is not skipped by Full access, only by "Always allow" for that computer', () => {
    const info = describeRequest({ toolName: 'use_computer' }, { name: 'use_computer', arguments: { id: 'a', name: 'Laptop' } }, 'mcp__composio__')
    expect(decideRequest({ level: 'full', alwaysAllow: ['computer:b:Laptop', 'tool:use_computer'], info })).toBeUndefined()
    expect(decideRequest({ level: 'ask', alwaysAllow: ['computer:a:Laptop'], info })).toBe('always_allow')
  })
})
