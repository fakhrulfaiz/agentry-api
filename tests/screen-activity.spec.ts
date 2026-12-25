/** The list under the Screen view: what each screen step is for, and how it went; refused steps are not listed. */
import { afterEach, describe, expect, it } from 'vitest'
import type { Context } from '@deepseek-ai/cordis'
import { gatedScreen, type ScreenChild } from '../src/screen/brain-screen.ts'
import { forgetScreenAnswers, installComputerUseGate, ScreenActivity } from '../src/screen/computer-use.ts'

afterEach(() => { forgetScreenAnswers() })

type Hook = (exec: { name: string; arguments?: unknown }, next: () => Promise<unknown>) => Promise<unknown>

function gate(activity: ScreenActivity) {
  const hooks = new Map<string, Hook>()
  installComputerUseGate({ on: (event: string, fn: Hook) => { hooks.set(event, fn) } } as unknown as Context, { screen: true, sessionId: 's', activity, approve: async () => 'allowed-once' })
  return (name: string, args: unknown, result: () => Promise<unknown>) => hooks.get('tools/execute')!({ name, arguments: args }, result)
}
const shown = (activity: ScreenActivity) => activity.steps().map(step => [step.label, step.status])

describe('screen activity', () => {
  it('lists a step by its description while it runs and after, newest first', async () => {
    const activity = new ScreenActivity()
    const run = gate(activity)
    let during: unknown
    await run('cua_run_code', { code: 'secret()', description: 'Open Notepad' }, async () => { during = shown(activity); return { isError: false } })
    await run('mcp__cua-driver-mcp__click', {}, async () => ({ isError: true }))
    await expect(run('cua_run_code', '{"description":"Type hello"}', async () => { throw new Error('boom') })).rejects.toThrow('boom')
    await run('bash', { description: 'not a screen step' }, async () => ({}))
    expect(during).toEqual([['Open Notepad', 'running']])
    expect(shown(activity)).toEqual([['Type hello', 'failed'], ['click', 'failed'], ['Open Notepad', 'done']])
    expect(JSON.stringify(activity.steps())).not.toContain('secret()')
  })

  it('keeps the last 50', () => {
    const activity = new ScreenActivity()
    for (let i = 0; i < 60; i += 1) activity.step(`step ${String(i)}`)(false)
    expect(activity.steps()).toHaveLength(50)
    expect(activity.steps()[0]!.label).toBe('step 59')
  })

  it('lists an agent brain\'s steps, not its reference calls', async () => {
    const SERVER = 'process.stdin.setEncoding("utf8");let b="";process.stdin.on("data",d=>{b+=d;let i;while((i=b.indexOf("\\n"))>=0){const m=JSON.parse(b.slice(0,i));b=b.slice(i+1);process.stdout.write(JSON.stringify({jsonrpc:"2.0",id:m.id,result:{isError:m.params.name==="cua_run_code"&&m.params.arguments.description==="Fails"}})+"\\n")}})'
    const target: ScreenChild = { command: process.execPath, args: ['-e', SERVER], env: { PATH: process.env['PATH'] ?? '' } }
    const activity = new ScreenActivity()
    const call = gatedScreen({ target, sessionId: 's', signal: new AbortController().signal, activity, ask: async () => 'allowed-once' })
    const run = (id: number, name: string, args: unknown = {}) => call({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } })
    await run(1, 'cua_get_api_reference')
    await run(2, 'cua_run_code', { description: 'Open Notepad' })
    await run(3, 'cua_run_code', { description: 'Fails' })
    expect(shown(activity)).toEqual([['Fails', 'failed'], ['Open Notepad', 'done']])
    call.close()
  })
})
