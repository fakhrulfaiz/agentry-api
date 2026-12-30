/** The chat's skills and typed `/` commands for an agent on this computer, and the person's own skills for the library. */
import { EventEmitter } from 'node:events'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { Context } from '@deepseek-ai/cordis'
import { ownerId } from '../src/auth/authenticator.ts'
import type { CodingToolId } from '../src/coding/adapter.ts'
import { setCodingHost } from '../src/coding/host.ts'
import { hostCodingTargets, type HostSpawn } from '../src/coding/host-target.ts'
import { readSkillFiles, type SkillFolder } from '../src/coding/skills.ts'
import { DelegationLedger } from '../src/delegation/ledger.ts'
import { ComputerSkills } from '../src/skills/computer-skills.ts'
import { hostWith } from './support/coding-host.ts'

let dir: string
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'host-skills-')) })
afterEach(() => { setCodingHost(undefined); rmSync(dir, { recursive: true, force: true }) })

function skill(base: string, name: string): SkillFolder {
  const folder = join(dir, base, name)
  mkdirSync(join(folder, 'scripts'), { recursive: true })
  writeFileSync(join(folder, 'SKILL.md'), `---\nname: ${name}\ndescription: About ${name}\n---\nBODY OF ${name}\n`)
  writeFileSync(join(folder, 'scripts', 'run.sh'), 'echo hi\n')
  return { name, dir: folder, read: () => readSkillFiles(folder) }
}

/** Runs `task` with a program that only says it is done, and gives back its arguments and what it was sent. */
async function run(tool: CodingToolId, task: string, skills: SkillFolder[]): Promise<{ args: readonly string[]; sent: string }> {
  let args: readonly string[] = []
  let sent = ''
  const spawn: HostSpawn = (_path, given) => {
    args = given
    const child = new EventEmitter() as EventEmitter & Record<string, unknown>
    const stdin = new PassThrough(); const stdout = new PassThrough(); const stderr = new PassThrough()
    Object.assign(child, { stdin, stdout, stderr, pid: 1, kill: () => { child.emit('exit', null) } })
    stdin.on('data', (chunk) => { sent += String(chunk) })
    stdin.on('end', () => {
      if (tool === 'claude-code') stdout.write('{"type":"system","subtype":"compact_boundary"}\n{"type":"result","subtype":"success","is_error":false,"result":""}\n')
      stdout.end(); stderr.end(); setTimeout(() => child.emit('exit', 0), 5)
    })
    return child as never
  }
  setCodingHost(hostWith({ tools: ['claude-code', 'codex'], skills: async () => skills, hostSkills: { root: join(dir, 'placed'), warn: () => undefined } }))
  const [target] = hostCodingTargets({
    owner: ownerId('local'), workspace: join(dir, 'work'), delegation: undefined, tools: [{ tool, name: tool, path: '/c', signedIn: true }], wait: true, canAsk: false,
    agentCtx: { get: () => undefined } as unknown as Context, ledger: new DelegationLedger(), platform: 'linux', source: { PATH: '/usr/bin', AGENTRY_HOST_HOME: '/home/u' }, spawn,
  })
  const started = await target!.start({ task, exec: { agent: { session: { id: 'sess_a' } }, signal: new AbortController().signal } as never })
  if (task === '/compact') expect(started.answer).toContain('summarized')
  return { args, sent }
}

describe('skills of a chat for an agent on this computer', () => {
  it('Claude Code loads them as a plugin from Agentry\'s own folder; one turned off is gone the next time', async () => {
    const both = [skill('library', 'tidy'), skill('library', 'other')]
    const { args, sent } = await run('claude-code', '/tidy my list', both)
    const at = join(dir, 'placed', 'sess_a')
    expect(args.slice(-2)).toEqual(['--plugin-dir', at])
    expect(sent).toBe('/tidy my list')
    expect(readFileSync(join(at, 'skills', 'tidy', 'SKILL.md'), 'utf8')).toContain('BODY OF tidy')
    expect(existsSync(join(at, 'skills', 'tidy', 'scripts', 'run.sh'))).toBe(true)
    expect(JSON.parse(readFileSync(join(at, '.claude-plugin', 'plugin.json'), 'utf8'))).toMatchObject({ name: 'agentry-skills' })
    await run('claude-code', '/compact', both.slice(1))
    expect(existsSync(join(at, 'skills', 'tidy'))).toBe(false)
    expect((await run('claude-code', 'hello', [])).args).not.toContain('--plugin-dir')
  })

  it('/plan is Claude Code\'s plan mode, for that message', async () => {
    const { args, sent } = await run('claude-code', '/plan a new page', [])
    expect(args[args.indexOf('--permission-mode') + 1]).toBe('plan')
    expect(sent).toBe('a new page')
  })

  it('another program is told which there are and where, and what a typed name means', async () => {
    const { args, sent } = await run('codex', '/tidy my list', [skill('library', 'tidy')])
    const file = join(dir, 'placed', 'sess_a', 'skills', 'tidy', 'SKILL.md')
    expect(args.join(' ')).not.toContain('placed')
    expect(sent).toContain(`- tidy: About tidy (${file})`)
    expect(sent).toMatch(/Use the skill "tidy": read .*SKILL\.md first and follow it\.\n\nmy list$/u)
  })
})

describe('the person\'s own skills on this computer', () => {
  it('are listed from the folders of their agents and read whole, also through a link; the rest is left out', async () => {
    skill('.claude/skills', 'mine')
    skill('repo', 'linked')
    symlinkSync(join(dir, 'repo', 'linked'), join(dir, '.claude/skills', 'linked'))
    skill('.agents/skills', 'mine')
    mkdirSync(join(dir, '.codex/skills', 'empty'), { recursive: true })
    const computer = new ComputerSkills(() => dir)
    expect(await computer.list()).toEqual([
      { name: 'linked', description: 'About linked', folder: '~/.claude/skills' },
      { name: 'mine', description: 'About mine', folder: '~/.claude/skills' },
    ])
    expect((await computer.read('linked', new Set()))!.files.map(file => file.path)).toEqual(['SKILL.md', 'scripts/run.sh'])
    expect(await computer.read('../mine', new Set())).toBeUndefined()
    await expect(computer.read('mine', new Set(['mine']))).rejects.toThrow()
  })
})
