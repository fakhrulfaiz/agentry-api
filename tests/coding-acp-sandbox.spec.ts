/** The ACP agents in a sandbox: what the process is given, and nothing of the sandbox's own beside it. */
import { describe, expect, it } from 'vitest'
import { SANDBOX_ACP, sandboxSpawn } from '../src/coding/acp-sandbox.ts'
import { readKey } from '../src/coding/keys.ts'

const stored = (env: string) => JSON.stringify({ env, value: 'k-1' })

describe('the ACP agents in a sandbox', () => {
  it('takes only a key that the agent has a name for', () => {
    const { acp } = SANDBOX_ACP.get('gemini')!
    expect(readKey(acp.keys, stored('GEMINI_API_KEY'))).toEqual({ env: 'GEMINI_API_KEY', value: 'k-1' })
    expect(readKey(acp.keys, stored('LD_PRELOAD'))).toBeUndefined()
    expect(readKey(acp.keys, 'not json')).toBeUndefined()
    expect(readKey(acp.keys, undefined)).toBeUndefined()
  })

  it('keeps OpenCode on the maker whose key was given, never its own free models', () => {
    const env = SANDBOX_ACP.get('opencode')!.env(stored('OPENROUTER_API_KEY'))
    expect(JSON.parse(env['OPENCODE_CONFIG_CONTENT']!)).toMatchObject({ enabled_providers: ['openrouter'], share: 'disabled' })
  })

  it('drops the other keys of the sandbox and never puts the key on the command line', () => {
    const agent = SANDBOX_ACP.get('hermes')!
    let spec: { argv: string[]; env: Record<string, string> } | undefined
    const subprocess = { spawn: (given: never) => { spec = given; return { done: new Promise(() => undefined) } } }
    sandboxSpawn(subprocess as never, agent, agent.env(stored('OPENAI_API_KEY')))('hermes', ['acp'], { cwd: '/workspace' } as never)
    expect(spec!.env['OPENAI_API_KEY']).toBe('k-1')
    expect(spec!.argv[2]).toMatch(/^unset .*ANTHROPIC_API_KEY/u)
    expect(spec!.argv[2]!.split('\n')[0]).not.toContain('OPENAI_API_KEY')
    expect(spec!.argv.join(' ')).not.toContain('k-1')
  })
})
