/**
 * The owner's git name and email for coding runs: the four variables reach the tool's process only when set, they win
 * over a repository's own identity (a real `git commit`), and what is stored is checked.
 */
import { execFileSync } from 'node:child_process'
import { chmodSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { checkGitIdentity, gitEnv } from '../src/coding/git-identity.ts'
import { setCodingHost } from '../src/coding/host.ts'
import { codingProvider, release, reserve } from '../src/coding/run.ts'
import { localSubprocess as subprocess } from './support/local-subprocess.ts'
import { hostWith } from './support/coding-host.ts'

describe('checkGitIdentity', () => {
  const ok = (value: unknown) => checkGitIdentity(value)
  it('trims and accepts a normal identity', () => {
    expect(ok({ name: '  Ada Lovelace ', email: ' ada@example.com ' })).toEqual({ ok: true, identity: { name: 'Ada Lovelace', email: 'ada@example.com' } })
  })
  it.each([
    [{ name: '', email: 'a@b.co' }],
    [{ name: '   ', email: 'a@b.co' }],
    [{ name: 'x'.repeat(101), email: 'a@b.co' }],
    [{ name: 'Ada <ada>', email: 'a@b.co' }],
    [{ name: 'Ada\nLovelace', email: 'a@b.co' }],
    [{ name: 'Ada', email: 'not an email' }],
    [{ name: 'Ada', email: 'a@b' }],
    [{ name: 'Ada', email: `${'x'.repeat(250)}@b.co` }],
    [{ name: 'Ada', email: 'Ada <a@b.co>' }],
    [{ name: 'Ada' }],
    [{ email: 'a@b.co' }],
    [{ name: 5, email: 'a@b.co' }],
    ['Ada <a@b.co>'],
    [[]],
  ])('refuses %j', (value) => {
    expect(ok(value).ok).toBe(false)
  })
  it('sets four variables, or none', () => {
    expect(gitEnv({ name: 'Ada', email: 'a@b.co' })).toEqual({ GIT_AUTHOR_NAME: 'Ada', GIT_AUTHOR_EMAIL: 'a@b.co', GIT_COMMITTER_NAME: 'Ada', GIT_COMMITTER_EMAIL: 'a@b.co' })
    expect(gitEnv(undefined)).toEqual({})
    expect(gitEnv(null)).toEqual({})
  })
})

/** A "claude" that commits in its working directory, the way a coding tool would. */
const FAKE_CLI = `#!/bin/bash
cat >/dev/null
git commit --allow-empty -q -m "from the tool" >&2 || exit 1
echo '{"type":"system","subtype":"init","session_id":"s"}'
echo '{"type":"result","subtype":"success","is_error":false,"result":"done","session_id":"s"}'
`

let dir: string
let repo: string

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'coding-git-'))
  repo = join(dir, 'repo')
  mkdirSync(repo)
  const script = join(dir, 'claude')
  writeFileSync(script, FAKE_CLI)
  chmodSync(script, 0o755)
  process.env['AGENTRY_CLAUDE_CODE_COMMAND'] = script
  const git = (...args: string[]) => execFileSync('git', args, { cwd: repo, stdio: 'ignore' })
  git('init', '-q')
  git('config', 'user.name', 'Repo Owner')
  git('config', 'user.email', 'repo@owner.test')
})

afterEach(() => {
  setCodingHost(undefined)
  release('sbx_1')
  delete process.env['AGENTRY_CLAUDE_CODE_COMMAND']
})

async function runCommit(identity: { name: string; email: string } | undefined): Promise<string> {
  setCodingHost(hostWith({ credential: async () => 'tok', gitIdentity: async () => identity }))
  reserve('sbx_1', { tool: 'claude-code' })
  const provider = codingProvider({ name: 'coding-sbx_1', owner: 'o1', sandboxId: 'sbx_1', subprocess, logger: { warn: vi.fn() } })
  const run = await provider.start!({ cwd: repo, signal: new AbortController().signal, prompt: [{ type: 'text', text: 'commit' }], parent: { session: { id: 'sess_a' } } } as never)
  await run.result
  return execFileSync('git', ['log', '-1', '--format=%an|%ae|%cn|%ce'], { cwd: repo, encoding: 'utf8' }).trim()
}

describe('a coding run commits as the owner', () => {
  it('uses the owner\'s name and email for author and committer, over the repository\'s own', async () => {
    expect(await runCommit({ name: 'Ada Lovelace', email: 'ada@example.com' })).toBe('Ada Lovelace|ada@example.com|Ada Lovelace|ada@example.com')
  })
  it('changes nothing when none is set', async () => {
    expect(await runCommit(undefined)).toBe('Repo Owner|repo@owner.test|Repo Owner|repo@owner.test')
  })
})
