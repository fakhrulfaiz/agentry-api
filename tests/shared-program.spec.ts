/** Claude Code in a sandbox: the copy its machine shares comes before a download of its own. */
import { existsSync, mkdtempSync, readlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { preflight, type SubprocessService } from '../src/coding/run.ts'
import { localSubprocess } from './support/local-subprocess.ts'

it('links the shared program, and installs one when there is none or the sandbox does not see it', async () => {
  const start = async (shared: (() => Promise<string | undefined>) | undefined) => {
    const home = mkdtempSync(join(tmpdir(), 'home-'))
    writeFileSync(join(home, '.profile'), 'export PATH="$HOME/.local/bin:$PATH"\n')
    const subprocess: SubprocessService = { spawn: spec => localSubprocess.spawn({ ...spec, env: { ...spec.env, HOME: home } }) }
    const note = await preflight(subprocess, { name: 'Try', command: 'claude-try', npmPackage: 'none', version: '1.0.0', install: 'mkdir -p "$HOME/.local/bin" && touch "$HOME/installed"', cwd: home, hasToken: true, ...(shared === undefined ? {} : { shared }) })
    const link = join(home, '.local/bin/claude-try')
    return { note, installed: existsSync(join(home, 'installed')), link: existsSync(link) ? readlinkSync(link) : undefined }
  }
  expect(await start(async () => process.execPath)).toEqual({ note: undefined, installed: false, link: process.execPath })
  for (const shared of [undefined, async () => undefined, async () => '/opt/agentry/brains/not-here', async () => { throw new Error('older service') }]) {
    expect(await start(shared)).toMatchObject({ note: expect.stringContaining('was installed first') as string, installed: true, link: undefined })
  }
})
