/** A project's instructions and files: who may read them, what a chat is told, and the copy in a sandbox. */
import { localWorkspace } from '../src/mount-convert-file.ts'
import { mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { SandboxApi } from '@agentry/sandbox/client'
import type { Context } from '@deepseek-ai/cordis'
import { ownerId } from '../src/auth/authenticator.ts'
import { decideRequest, describeRequest } from '../src/approvals/levels.ts'
import { roomArguments } from '../src/coding/room.ts'
import { ProjectContext } from '../src/project-context.ts'
import { PROJECT_FILE_COUNT, ProjectFiles } from '../src/project-files.ts'
import { createProject } from '../src/projects.ts'
import { MemoryStore } from './support/memory-store.ts'

const ALICE = ownerId('alice')
let root: string
let files: ProjectFiles
beforeEach(async () => { root = await mkdtemp(join(tmpdir(), 'project-files-')); files = new ProjectFiles(root) })
afterEach(async () => { await rm(root, { recursive: true, force: true }) })
const text = (value: string) => new TextEncoder().encode(value)

/** A sandbox's files, and how often one was written. */
function sandbox() {
  const there = new Map<string, { bytes: Uint8Array; at: number }>()
  const seen = { writes: 0, asleep: false }
  const api = { envd: () => ({
    userHeaders: () => ({}),
    async writeFile(path: string, bytes: Uint8Array, user: string) { if (seen.asleep) throw new Error('not running'); expect(user).toBe('root'); there.set(path, { bytes, at: Date.now() + 1000 }); seen.writes += 1 },
    filesystem: {
      async listDir({ path }: { path: string }) { return { entries: [...there].filter(([one]) => one.startsWith(`${path}/`)).map(([one, file]) => ({ name: one.slice(path.length + 1), size: BigInt(file.bytes.byteLength), modifiedTime: { seconds: BigInt(Math.ceil(file.at / 1000)) } })) } },
      async remove({ path }: { path: string }) { there.delete(path) },
    },
  }) } as unknown as SandboxApi
  return { api, there, seen }
}

it('keeps a taken name unless it is replaced, and never leaves the folder', async () => {
  await files.put(ALICE, 'proj_1', '../../notes.md', text('one'), false)
  expect(await files.list(ALICE, 'proj_1')).toMatchObject([{ name: 'notes.md', bytes: 3 }])
  await expect(files.put(ALICE, 'proj_1', 'notes.md', text('two'), false)).rejects.toMatchObject({ status: 409, code: 'file_exists' })
  expect(await readFile(join(files.dir(ALICE, 'proj_1'), 'notes.md'), 'utf8')).toBe('one')
  await files.put(ALICE, 'proj_1', 'notes.md', text('two'), true)
  expect(await readFile(join(files.dir(ALICE, 'proj_1'), 'notes.md'), 'utf8')).toBe('two')
  // A link a chat with full access put there hands out nothing.
  await writeFile(join(root, 'secret'), 'x')
  await symlink(join(root, 'secret'), join(files.dir(ALICE, 'proj_1'), 'link.txt'))
  expect((await files.list(ALICE, 'proj_1')).map(file => file.name)).toEqual(['notes.md'])
  for (const name of ['link.txt', '../proj_1/notes.md', '..']) await expect(files.open(ALICE, 'proj_1', name)).rejects.toMatchObject({ status: 404 })
  expect(await files.list(ownerId('bob'), 'proj_1')).toEqual([])
  await Promise.all(Array.from({ length: PROJECT_FILE_COUNT - 1 }, (_, n) => writeFile(join(files.dir(ALICE, 'proj_1'), `f${String(n)}`), '')))
  await expect(files.put(ALICE, 'proj_1', 'more', text(''), false)).rejects.toMatchObject({ code: 'project_full' })
})

it('tells a chat its project as it is now, and gives its sandbox only what changed', async () => {
  const store = new MemoryStore()
  await store.ensureOwner(ALICE)
  const project = await createProject(store, ALICE, { name: 'Book', instructions: 'Write in Malay.' })
  const { api, there, seen } = sandbox()
  const warned: string[] = []
  const context = new ProjectContext({ store: () => store, files, sandbox: () => api, warn: message => { warned.push(message) } })
  const sections: Array<{ text: () => string }> = []
  const agentCtx = { get: () => ({}), systemPrompt: { section: (one: { text: () => string }) => { sections.push(one) } } } as unknown as Context
  const chat = { owner: ALICE, sessionId: 'sess_1', projectId: project.id, sandboxId: 'sbx_1' }
  await context.mount(agentCtx, chat)
  expect(sections[0]!.text()).toMatch(/project "Book"[^]*Write in Malay\./u)

  await files.put(ALICE, project.id, 'a.txt', text('a'), false)
  await files.put(ALICE, project.id, 'b.txt', text('b'), false)
  await context.refresh(chat)
  expect(sections[0]!.text()).toContain(`/project-files/${project.id}`)
  expect(sections[0]!.text()).toContain('- a.txt (1 B)')
  expect([...there.keys()]).toEqual([`/project-files/${project.id}/a.txt`, `/project-files/${project.id}/b.txt`])
  await files.remove(ALICE, project.id, 'a.txt')
  await files.put(ALICE, project.id, 'b.txt', text('new'), true)
  await context.refresh(chat)
  expect([...there].map(([path, file]) => [path.split('/').at(-1), new TextDecoder().decode(file.bytes)])).toEqual([['b.txt', 'new']])
  expect(seen.writes).toBe(3)
  // A server that was started again looks at what is there and sends nothing twice.
  await new ProjectFiles(root).copyInto(api, 'sbx_1', ALICE, project.id)
  expect(seen.writes).toBe(3)

  // A sandbox that sleeps does not stop the message, and has the file when it starts.
  seen.asleep = true
  await files.put(ALICE, project.id, 'c.txt', text('c'), false)
  await context.refresh(chat)
  expect(warned).toHaveLength(1)
  seen.asleep = false
  await context.sandboxStarted('sbx_1')
  expect(there.has(`/project-files/${project.id}/c.txt`)).toBe(true)

  await context.refresh({ ...chat, projectId: null })
  expect(sections[0]!.text()).toBe('')
})

it('asks before a chat replaces a file, also when it may edit by itself', () => {
  const info = (args?: unknown) => describeRequest({ toolName: 'project_file_save' }, args === undefined ? undefined : { name: 'project_file_save', arguments: args }, 'mcp__composio__')
  const decide = (level: 'ask' | 'edits' | 'full', args?: unknown) => decideRequest({ level, alwaysAllow: ['tool:project_file_save'].filter(() => level === 'edits'), info: info(args) })
  expect(decide('ask', { path: 'a' })).toBeUndefined()
  expect(decide('edits', { path: 'a' })).toBeDefined()
  expect(decide('edits', { path: 'a', replace: true })).toBeUndefined()
  expect(decide('edits')).toBeUndefined()
  expect(decide('full', { path: 'a', replace: true })).toBe('level')
})

it('lets Claude Code in its locked room read the project and not change it', () => {
  const args = roomArguments({ state: '/s', workspace: '/w', readable: '/p', programs: {} }, '/w')
  expect(args.join(' ')).toContain('--ro-bind-try /p /p')
})

describe('the file an agent names', () => {
  it('is read by its full path too, but only inside the chat\'s folder', async () => {
    const cwd = await mkdtemp(join(tmpdir(), 'chat-'))
    await writeFile(join(cwd, 'summary.md'), 'teal')
    const { read } = localWorkspace(cwd)
    expect(Buffer.from(await read(join(cwd, 'summary.md'))).toString()).toBe('teal')
    expect(Buffer.from(await read('summary.md')).toString()).toBe('teal')
    await expect(read('/etc/hostname')).rejects.toThrow()
    await expect(read(`${cwd}-other/summary.md`)).rejects.toThrow()
    await rm(cwd, { recursive: true })
  })
})
