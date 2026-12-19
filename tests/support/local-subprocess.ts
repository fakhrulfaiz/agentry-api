import { spawn } from 'node:child_process'
import type { SubprocessService } from '../../src/coding/run.ts'

/**
 * The sandbox's subprocess service over the local machine: real shell, real stdin, process-group kills. `doneOnExit`
 * settles `done` when the process exits, even if something it started still holds its output open (as the sandbox's does).
 */
export const localSubprocess: SubprocessService = {
  spawn(spec) {
    const [command, ...args] = spec.argv
    const stdio = spec.stdio as { stdin: string; stdout: string; stderr: string } | undefined
    // The sandbox's SSH subprocess service has no 'ignore' for output (it takes it as a collector and the call fails).
    if (stdio?.stdout === 'ignore' || stdio?.stderr === 'ignore') throw new Error('output mode ignore is not supported in a sandbox')
    const child = spawn(command!, args, { cwd: spec.cwd, env: { ...process.env, ...spec.env }, stdio: [stdio?.stdin === 'pipe' ? 'pipe' : 'ignore', 'pipe', 'pipe'], detached: true })
    const done = new Promise<{ exitCode: number | null }>((resolve) => { child.on(spec['doneOnExit'] === true ? 'exit' : 'close', code => { resolve({ exitCode: code }) }) })
    return { stdin: child.stdin, stdout: child.stdout, stderr: child.stderr, done, terminate: () => { try { process.kill(-child.pid!, 'SIGKILL') } catch { /* gone */ } }, waitForExit: () => done }
  },
}
