import { describe, expect, it } from 'vitest'
import { claudeCodeAdapter } from '../src/coding/claude-code.ts'
import { batchCommandLine, isBatchLauncher } from '../src/coding/windows-cmd.ts'

describe('a .cmd launcher on Windows', () => {
  it('is recognised by its extension', () => {
    expect(isBatchLauncher('C:\\Users\\U\\AppData\\Roaming\\npm\\claude.cmd')).toBe(true)
    expect(isBatchLauncher('C:\\x\\codex.BAT')).toBe(true)
    expect(isBatchLauncher('C:\\x\\claude.exe')).toBe(false)
  })

  it('gets every argument quoted whole: a path with spaces, JSON, a trailing backslash', () => {
    const line = batchCommandLine('C:\\Program Files\\npm\\claude.cmd', ['-p', '--settings', '{"attribution":{"commit":"","pr":""}}', 'C:\\dir\\'])
    expect(line).toBe('"C:\\Program Files\\npm\\claude.cmd" "-p" "--settings" "{\\"attribution\\":{\\"commit\\":\\"\\",\\"pr\\":\\"\\"}}" "C:\\dir\\\\"')
  })

  it('refuses what cmd.exe would change: a line break or a percent sign', () => {
    expect(() => batchCommandLine('C:\\x.cmd', ['a\nb'])).toThrow(/cannot be passed/u)
    expect(() => batchCommandLine('C:\\x.cmd', ['%PATH%'])).toThrow(/cannot be passed/u)
  })

  it('takes Claude Code lent both the browser and the screen (npm installs it as claude.cmd)', () => {
    const server = async () => undefined
    const args = claudeCodeAdapter().argv({ task: 'hi', cwd: 'C:\\work', sessionId: 's1', host: { approve: async () => 'allowed', browser: server, screen: server, agentry: server } })
    expect(() => batchCommandLine('C:\\x\\claude.cmd', args)).not.toThrow()
  })
})
