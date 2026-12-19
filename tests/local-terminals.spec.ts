import { afterEach, describe, expect, it, vi } from 'vitest'
import { HostTerminalHub, hostShell, loadNodePty, type HostPty, type PtySpawn } from '../src/local/host-terminals.ts'
import { TerminalError, type TerminalEvent } from '../src/sandbox/terminals.ts'

class FakePty implements HostPty {
  killed = false
  written: string[] = []
  size: [number, number]
  #data: Array<(d: string) => void> = []
  #exit: Array<(e: { exitCode: number }) => void> = []
  constructor(readonly pid: number, readonly file: string, readonly options: Parameters<PtySpawn>[2]) { this.size = [options.cols, options.rows] }
  onData(listener: (d: string) => void) { this.#data.push(listener) }
  onExit(listener: (e: { exitCode: number }) => void) { this.#exit.push(listener) }
  write(data: string) { this.written.push(data) }
  resize(cols: number, rows: number) { this.size = [cols, rows] }
  kill() { this.killed = true; for (const l of this.#exit) l({ exitCode: 0 }) }
  emit(data: string) { for (const l of this.#data) l(data) }
}

const hubs: HostTerminalHub[] = []
afterEach(() => { for (const hub of hubs.splice(0)) hub.stop() })

function setup() {
  const ptys: FakePty[] = []
  const hub = new HostTerminalHub({
    platform: 'linux',
    source: { AGENTRY_HOST_PATH: '/usr/bin', AGENTRY_HOST_HOME: '/home/u', SHELL: '/bin/zsh', AGENTRY_SECRETS_KEY: 'sealed', DEEPSEEK_API_KEY: 'sk-x' },
    pty: async () => (file, args, options) => { const pty = new FakePty(100 + ptys.length, file, options); ptys.push(pty); void args; return pty },
  })
  hubs.push(hub)
  return { hub, ptys }
}

describe('terminals on This computer', () => {
  it('opens in the workspace with no Agentry keys in the shell, resizes, streams and closes with no process left', async () => {
    const { hub, ptys } = setup()
    const id = await hub.open('local', 'env_a', { cwd: '/home/u/proj', cols: 100, rows: 30 })
    const pty = ptys[0]!
    expect(pty.options.cwd).toBe('/home/u/proj')
    expect(pty.file).toBe('/bin/zsh')
    expect(Object.keys(pty.options.env).filter(n => /AGENTRY|KEY|SECRET/iu.test(n))).toEqual([])
    const events: TerminalEvent[] = []
    pty.emit('hello ')
    const detach = hub.attach('local', 'env_a', id, e => events.push(e))
    pty.emit('world')
    expect(events.map(e => (e.kind === 'output' ? new TextDecoder().decode(e.data) : 'exit'))).toEqual(['hello ', 'world'])
    await hub.input('local', 'env_a', id, 'ls\n')
    expect(pty.written).toEqual(['ls\n'])
    await hub.resize('local', 'env_a', id, 120, 40)
    expect(pty.size).toEqual([120, 40])
    hub.close('local', 'env_a', id)
    expect(pty.killed).toBe(true)
    expect(hub.open_).toBe(0)
    expect(events.at(-1)).toEqual({ kind: 'exit', code: 0 })
    detach()
    await expect(hub.input('local', 'env_a', id, 'x')).rejects.toMatchObject({ status: 404 })
  })

  it('never mixes the terminals of two environments or two owners', async () => {
    const { hub, ptys } = setup()
    const a = await hub.open('local', 'env_a', { cwd: '/a' })
    await hub.open('local', 'env_b', { cwd: '/b' })
    await expect(hub.input('local', 'env_b', a, 'x')).rejects.toMatchObject({ code: 'terminal_not_found' })
    await expect(hub.input('mallory', 'env_a', a, 'x')).rejects.toMatchObject({ code: 'terminal_not_found' })
    hub.closeEnvironment('env_a')
    expect(ptys.map(p => p.killed)).toEqual([true, false])
    hub.stop()
    expect(ptys.every(p => p.killed)).toBe(true)
  })

  it('limits the shells per owner and refuses what a terminal cannot take', async () => {
    const { hub } = setup()
    for (let i = 0; i < 4; i += 1) await hub.open('local', 'env_a', { cwd: '/a' })
    await expect(hub.open('local', 'env_a', { cwd: '/a' })).rejects.toMatchObject({ status: 429, code: 'too_many_terminals' })
    const id = await hub.open('other', 'env_a', { cwd: '/a' })
    await expect(hub.input('other', 'env_a', id, '')).rejects.toMatchObject({ status: 400 })
  })

  it('answers 503 when the terminal module cannot be loaded, and the chat goes on', async () => {
    const hub = new HostTerminalHub({ pty: async () => { throw new TerminalError('terminals are not available on this computer (node-pty was not found)', 503, 'terminal_unavailable') } })
    hubs.push(hub)
    await expect(hub.open('local', 'env_a', { cwd: '/a' })).rejects.toMatchObject({ status: 503, code: 'terminal_unavailable' })
    await expect(loadNodePty('/nonexistent/dir/bin.js')).rejects.toMatchObject({ status: 503 })
  })

  it('picks PowerShell on Windows and the person\'s shell elsewhere', () => {
    expect(hostShell('win32', { SystemRoot: 'D:\\Win' })).toEqual({ file: 'D:\\Win\\System32\\WindowsPowerShell\\v1.0\\powershell.exe', args: ['-NoLogo'] })
    expect(hostShell('win32', {}).file).toBe('C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe')
    expect(hostShell('linux', { SHELL: '/usr/bin/fish' })).toEqual({ file: '/usr/bin/fish', args: ['-l'] })
    expect(hostShell('darwin', {})).toEqual({ file: '/bin/zsh', args: ['-l'] })
    void vi
  })
})
