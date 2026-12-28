/** The changes recorder on a sandbox target, against a fake envd exec and against a local `sh`. */
import { describe, expect, it, vi } from 'vitest'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ChangesRecorder, type ChangesRecorderDeps } from '../src/history/changes-recorder.ts'
import { sandboxShadow, shadowDir, snapshotScript, type SandboxTarget } from '../src/history/sandbox-changes.ts'

const T1 = 'a'.repeat(40)
const T2 = 'b'.repeat(40)

function fakeTarget(trees: string[], numstat = '2\t1\tsrc/a.ts\0-\t-\tlogo.png\0', diff = '@@ -1,2 +1,3 @@\n a\n-b\n+B\n+c\n') {
  const scripts: string[] = []
  const exec = vi.fn<SandboxTarget['exec']>(async (script) => {
    scripts.push(script)
    if (script.endsWith('git write-tree')) return { code: 0, stdout: `${trees.shift() ?? T2}\n`, stderr: '' }
    if (script.includes("'--numstat'")) return { code: 0, stdout: numstat, stderr: '' }
    if (script.includes("git 'diff' ")) return { code: 0, stdout: diff, stderr: '' }
    if (script.includes("'ls-files'") || script.includes("'--raw'")) return { code: 0, stdout: '', stderr: '' }
    return { code: 1, stdout: '', stderr: 'unexpected' }
  })
  return { target: { dir: '/workspace', exec }, scripts, exec }
}

const recorder = (target: SandboxTarget | undefined, more: Partial<ChangesRecorderDeps> = {}): ChangesRecorder => new ChangesRecorder({
  target: async id => target === undefined ? undefined : sandboxShadow(id, target, 'env_1'),
  warn: vi.fn(),
  ...more,
})
const summaryOf = async (rec: ChangesRecorder, session: string, turn: string) => (await rec.turn(session, turn))?.summary

describe('ChangesRecorder in a sandbox', () => {
  it('snapshots at start and end, lists changed files and serves a diff', async () => {
    const { target, scripts } = fakeTarget([T1, T2])
    const rec = recorder(target)
    rec.start('sess_1', 'turn_3')
    rec.end('sess_1')
    expect(await summaryOf(rec, 'sess_1', 'turn_3')).toEqual({
      turn: 1, total: 2, added: 2, deleted: 1,
      files: [
        { path: 'logo.png', display: 'logo.png', added: 0, deleted: 0, binary: true },
        { path: 'src/a.ts', display: 'src/a.ts', added: 2, deleted: 1 },
      ],
    })
    expect(scripts[0]).toContain(`git init -q --bare '${shadowDir('sess_1')}'`)
    expect(scripts[0]).toContain("GIT_WORK_TREE='/workspace'")
    expect(scripts.join('\n')).toContain(`git 'diff-tree' '-r' '-z' '--numstat' '--no-renames' '${T1}' '${T2}'`)
    expect((await rec.list('sess_1')).map(entry => entry.turnId)).toEqual(['turn_3'])

    const diff = await rec.diff('sess_1', 'turn_3', 1, new AbortController().signal)
    expect(diff).toEqual({ kind: 'text', path: 'src/a.ts', display: 'src/a.ts', before: true, after: true, coarse: false, hunks: [{ oldStart: 1, oldLines: 2, newStart: 1, newLines: 3, lines: [' a', '-b', '+B', '+c'] }] })
    expect(scripts.at(-1)).toContain(`git 'diff' '--no-color' '--no-ext-diff' '--no-textconv' '--no-renames' '-U3' '${T1}' '${T2}' '--' 'src/a.ts'`)
    expect(await rec.diff('sess_1', 'turn_3', 0, new AbortController().signal)).toMatchObject({ kind: 'binary' })
    expect(await rec.diff('sess_1', 'turn_3', 9, new AbortController().signal)).toBeUndefined()
  })

  it('keeps nothing when the trees match, and ignores sessions that are not on a sandbox', async () => {
    const { target } = fakeTarget([T1, T1])
    const rec = recorder(target)
    rec.start('s', 'turn_1')
    rec.end('s')
    expect(await summaryOf(rec, 's', 'turn_1')).toBeUndefined()

    const none = recorder(undefined)
    none.start('local', 'turn_1')
    none.end('local')
    expect(await none.list('local')).toEqual([])
  })

  it('logs one line and records nothing when git fails', async () => {
    const warn = vi.fn()
    const exec = vi.fn<SandboxTarget['exec']>(async () => ({ code: 127, stdout: '', stderr: 'git: not found' }))
    const rec = recorder({ dir: '/workspace', exec }, { warn })
    rec.start('s', 'turn_1')
    rec.end('s')
    expect(await summaryOf(rec, 's', 'turn_1')).toBeUndefined()
    expect(warn).toHaveBeenCalledTimes(1)
    expect(warn.mock.calls[0]![0]).toContain('git: not found')
  })

  it('serves oversized for a large diff and nothing once the snapshots are gone', async () => {
    const { target, exec } = fakeTarget([T1, T2], '1\t0\tbig.txt\0', `@@ -1 +1 @@\n+${'x'.repeat(100)}\n`)
    const rec = recorder(target, { maxDiffBytes: 50 })
    rec.start('s', 'turn_1')
    rec.end('s')
    expect(await rec.diff('s', 'turn_1', 0, new AbortController().signal)).toMatchObject({ kind: 'oversized' })
    exec.mockResolvedValueOnce({ code: 128, stdout: '', stderr: 'bad object' })
    expect(await rec.diff('s', 'turn_1', 0, new AbortController().signal)).toBeUndefined()
  })
})

describe('snapshotScript with a real git', () => {
  it('leaves the .browser folder out of the snapshot but keeps normal files', () => {
    const dir = mkdtempSync(join(tmpdir(), 'chg-ws-'))
    const sessionId = `sess_excl_${String(process.pid)}`
    try {
      writeFileSync(join(dir, 'report.md'), 'x\n')
      mkdirSync(join(dir, '.browser'))
      writeFileSync(join(dir, '.browser', 'x.md'), 'snapshot\n')
      const run = (): string => execFileSync('bash', ['-c', snapshotScript(sessionId, dir)], { encoding: 'utf8' }).trim()
      const tree = run()
      const files = execFileSync('bash', ['-c', `export GIT_DIR='${shadowDir(sessionId)}'; git ls-tree -r --name-only ${tree}`], { encoding: 'utf8' }).trim().split('\n')
      expect(files).toEqual(['report.md'])
      // A shadow repository from before the exclusion gets it on the next snapshot.
      writeFileSync(join(shadowDir(sessionId), 'info', 'exclude'), 'node_modules/\n')
      expect(run()).toBe(tree)
    } finally {
      rmSync(dir, { recursive: true, force: true })
      rmSync(shadowDir(sessionId), { recursive: true, force: true })
    }
  })
})
