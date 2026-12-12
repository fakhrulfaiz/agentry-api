/**
 * The agent's Agentry skills for a coding tool: what is in the folder before the CLI starts, that a skill turned off is
 * gone on the next run, that nothing lands in the workspace or the user's own `~/.claude`, and that a path leaving a
 * skill folder is refused. Real shell steps and a fake CLI (a Node script) that reports what it finds.
 */
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createSavedAgent } from '../src/agent-service.ts'
import { ownerId } from '../src/auth/authenticator.ts'
import { setCodingHost } from '../src/coding/host.ts'
import { codingProvider, release, reserve } from '../src/coding/run.ts'
import { enabledSkillFolders } from '../src/coding/skill-folders.ts'
import { isInside, readSkillFiles, type SkillFolder } from '../src/coding/skills.ts'
import { hostWith } from './support/coding-host.ts'
import { localSubprocess } from './support/local-subprocess.ts'
import { MemoryStore } from './support/memory-store.ts'

/** Reports argv and, for the folder `--plugin-dir` names, every file in it with its text, at the moment the CLI starts. */
const FAKE_CLI = `
const fs = require('fs'), path = require('path')
let stdin = ''
process.stdin.on('data', (c) => { stdin += c })
process.stdin.on('end', () => {
  const argv = process.argv.slice(2)
  const at = argv.indexOf('--plugin-dir')
  const tree = {}
  const walk = (dir, rel) => { for (const name of fs.readdirSync(dir)) { const p = path.join(dir, name); const r = rel ? rel + '/' + name : name; if (fs.statSync(p).isDirectory()) walk(p, r); else tree[r] = fs.readFileSync(p, 'utf8') } }
  if (at >= 0) walk(argv[at + 1], '')
  fs.appendFileSync(process.env.FAKE_OUT, JSON.stringify({ argv, tree }) + '\\n')
  process.stdout.write(JSON.stringify({ type: 'system', subtype: 'init', session_id: 's' }) + '\\n')
  process.stdout.write(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: 'ok', session_id: 's' }) + '\\n')
})
`

let dir: string
let home: string
let work: string
let outFile: string
let oldHome: string | undefined
const warn = vi.fn()

/** A skill folder on the "host" (which here is the same machine as the sandbox). */
function skill(name: string, files: Record<string, string>, base = join(dir, 'host-skills')): SkillFolder {
  const folder = join(base, name)
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(join(folder, path, '..'), { recursive: true })
    writeFileSync(join(folder, path), text)
  }
  return { name, dir: folder, read: () => readSkillFiles(folder) }
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'coding-skills-'))
  home = join(dir, 'home')
  work = join(dir, 'work')
  mkdirSync(home)
  mkdirSync(work)
  outFile = join(dir, 'out.jsonl')
  const script = join(dir, 'claude')
  writeFileSync(script, `#!${process.execPath}\n${FAKE_CLI}`)
  chmodSync(script, 0o755)
  oldHome = process.env['HOME']
  process.env['HOME'] = home
  process.env['AGENTRY_CLAUDE_CODE_COMMAND'] = script
  process.env['FAKE_OUT'] = outFile
  warn.mockClear()
})

afterEach(() => {
  setCodingHost(undefined)
  release('sbx_1')
  if (oldHome === undefined) delete process.env['HOME']
  else process.env['HOME'] = oldHome
  delete process.env['AGENTRY_CLAUDE_CODE_COMMAND']
  delete process.env['FAKE_OUT']
})

const seen = (): Array<{ argv: string[]; tree: Record<string, string> }> => readFileSync(outFile, 'utf8').trim().split('\n').map(line => JSON.parse(line) as { argv: string[]; tree: Record<string, string> })

/** One run with these skills; answers what the host was asked for. */
async function run(folders: SkillFolder[], caller = 'sess_a'): Promise<Array<unknown[]>> {
  const asked: Array<unknown[]> = []
  setCodingHost(hostWith({ credential: async () => 'tok', skills: async (...args) => { asked.push(args); return folders } }))
  reserve('sbx_1', { tool: 'claude-code' })
  const provider = codingProvider({ name: 'coding-sbx_1', owner: 'o1', sandboxId: 'sbx_1', subprocess: localSubprocess, logger: { warn } })
  const started = await provider.start!({ cwd: work, signal: new AbortController().signal, prompt: [{ type: 'text', text: 'go' }], parent: { session: { id: caller } } } as never)
  await started.result
  return asked
}

describe('skills in the tool\'s folder', () => {
  it('has the enabled skills, with their files, before the CLI starts; nothing in the workspace or ~/.claude', async () => {
    const body = '---\nname: deploy\ndescription: Deploys.\n---\nSECRET-SKILL-BODY\n'
    const asked = await run([skill('deploy', { 'SKILL.md': body, 'scripts/go.sh': 'echo go\n' }), skill('review', { 'SKILL.md': '---\nname: review\ndescription: r\n---\n' })], 'helper_1')
    const [call] = seen()
    const flag = call!.argv.indexOf('--plugin-dir')
    expect(flag).toBeGreaterThanOrEqual(0)
    const folder = call!.argv[flag + 1]!
    expect(folder).toBe(join(home, '.agentry/coding/claude-code/skills-plugin'))
    expect(call!.tree['skills/deploy/SKILL.md']).toBe(body)
    expect(call!.tree['skills/deploy/scripts/go.sh']).toBe('echo go\n')
    expect(Object.keys(call!.tree)).toEqual(expect.arrayContaining(['skills/review/SKILL.md', '.claude-plugin/plugin.json']))
    expect(JSON.parse(call!.tree['.claude-plugin/plugin.json']!)).toMatchObject({ name: 'agentry-skills' })
    // The skill text is a file for the tool: never in argv.
    expect(call!.argv.join(' ')).not.toContain('SECRET-SKILL-BODY')
    expect(readdirSync(work)).toEqual([])
    expect(existsSync(join(home, '.claude'))).toBe(false)
    // The host is asked for the owner, the chat and the caller.
    // (The test host's rootSession is the identity, so the chat and the caller are the same id here.)
    expect(asked).toEqual([['o1', 'helper_1', 'helper_1']])
  })

  it('rebuilds the folder on every run, so a skill turned off is gone', async () => {
    const a = skill('alpha', { 'SKILL.md': 'a' })
    const b = skill('beta', { 'SKILL.md': 'b' })
    await run([a, b])
    await run([a])
    const [first, second] = seen()
    expect(Object.keys(first!.tree).filter(path => path.startsWith('skills/')).sort()).toEqual(['skills/alpha/SKILL.md', 'skills/beta/SKILL.md'])
    expect(Object.keys(second!.tree).filter(path => path.startsWith('skills/'))).toEqual(['skills/alpha/SKILL.md'])
  })

  it('passes no folder when no skill is enabled, and empties the old one', async () => {
    await run([skill('alpha', { 'SKILL.md': 'a' })])
    await run([])
    expect(seen()[1]!.argv).not.toContain('--plugin-dir')
    expect(existsSync(join(home, '.agentry/coding/claude-code/skills-plugin/skills'))).toBe(false)
  })

  it('writes a skill the sandbox does not hold from the host\'s files, through stdin', async () => {
    const elsewhere = skill('fresh', { 'SKILL.md': 'FRESH', 'notes/a.md': 'note' })
    const absent: SkillFolder = { name: 'fresh', dir: join(dir, 'not-in-the-sandbox', 'fresh'), read: elsewhere.read }
    await run([absent])
    expect(seen()[0]!.tree).toMatchObject({ 'skills/fresh/SKILL.md': 'FRESH', 'skills/fresh/notes/a.md': 'note' })
  })
})

describe('a skill that cannot be placed', () => {
  it('refuses a name or a path that leaves the skill folder, and the run goes on', async () => {
    const good = skill('good', { 'SKILL.md': 'g' })
    const traversal: SkillFolder = { name: '../x', dir: join(dir, 'host-skills', 'good'), read: good.read }
    const dotdot: SkillFolder = { name: 'sneaky', dir: join(dir, 'nowhere', 'sneaky'), read: async () => [{ path: '../escape.txt', bytes: Buffer.from('no') }, { path: 'SKILL.md', bytes: Buffer.from('s') }] }
    await run([traversal, dotdot, good])
    const [call] = seen()
    expect(Object.keys(call!.tree).filter(path => path.startsWith('skills/'))).toEqual(['skills/good/SKILL.md'])
    expect(existsSync(join(home, '.agentry/coding/claude-code/skills-plugin/skills/escape.txt'))).toBe(false)
    expect(existsSync(join(home, '.agentry/coding/claude-code/escape.txt'))).toBe(false)
    const said = warn.mock.calls.map(args => String(args[0])).join('\n')
    expect(said).toContain('sneaky skipped')
    expect(said).toContain('(invalid name) skipped')
  })

  it('refuses a link inside a skill folder, in the sandbox copy and in the host read', async () => {
    const linked = skill('linked', { 'SKILL.md': 'l' })
    writeFileSync(join(dir, 'outside.txt'), 'outside')
    symlinkSync(join(dir, 'outside.txt'), join(linked.dir, 'leak.txt'))
    await expect(readSkillFiles(linked.dir)).rejects.toThrow(/link/u)
    await run([linked, skill('fine', { 'SKILL.md': 'f' })])
    expect(Object.keys(seen()[0]!.tree).filter(path => path.startsWith('skills/'))).toEqual(['skills/fine/SKILL.md'])
    expect(warn.mock.calls.map(args => String(args[0])).join('\n')).toContain('linked skipped')
  })

  it('skips a skill that cannot be read with a warning that carries no skill text, and finishes the run', async () => {
    const broken: SkillFolder = { name: 'broken', dir: join(dir, 'gone', 'broken'), read: async () => { throw new Error('boom') } }
    await run([broken, skill('ok', { 'SKILL.md': 'fine' })])
    expect(Object.keys(seen()[0]!.tree).filter(path => path.startsWith('skills/'))).toEqual(['skills/ok/SKILL.md'])
    expect(warn.mock.calls.map(args => String(args[0])).join('\n')).toContain('broken skipped: boom')
  })

  it('knows which relative paths stay inside', () => {
    expect(['a', 'a/b.md', 'SKILL.md'].every(isInside)).toBe(true)
    expect(['../x', 'a/../b', '/etc/passwd', '', 'a//b', 'a\\b'].some(isInside)).toBe(false)
  })
})

describe('which skills the agent has enabled', () => {
  it('follows the chat\'s own rule: a skill the agent turned off is not offered', async () => {
    const store = new MemoryStore()
    const owner = ownerId('alice')
    await store.ensureOwner(owner)
    const builtins = [{ name: 'create-agent', description: 'd', dir: '/b/create-agent' }, { name: 'research', description: 'd', dir: '/b/research' }]
    const some = await createSavedAgent(store, owner, { model: 'deepseek-chat', name: 'A', description: 'a', skills: { builtin: ['research'], library: [] } })
    const none = await createSavedAgent(store, owner, { model: 'deepseek-chat', name: 'B', description: 'b', skills: { builtin: [], library: [] } })
    const all = await createSavedAgent(store, owner, { model: 'deepseek-chat', name: 'C', description: 'c' })
    const names = async (agentId: string | undefined): Promise<string[]> => (await enabledSkillFolders({ store, owner, agentId, builtins, root: '/skills' })).map(folder => folder.name)
    expect(await names(some.id)).toEqual(['research'])
    expect(await names(none.id)).toEqual([])
    expect(await names(all.id)).toEqual(['create-agent', 'research'])
    // The default chat (no saved agent) uses the default set.
    expect(await names(undefined)).toEqual(['create-agent', 'research'])
    expect(await names('agent_unknown')).toEqual(['create-agent', 'research'])
  })
})
