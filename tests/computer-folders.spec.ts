/** The folder tools of a chat: who is asked, whose folders are there, and that nothing newer is written over. */
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { beforeEach, describe, expect, it } from 'vitest'
import { forgetFolderAnswers, mountFolders, type FoldersDeps } from '../src/computers/folders.ts'
import type { Ask, DirectComputers } from '../src/computers/direct.ts'
import { localWorkspace } from '../src/mount-convert-file.ts'

const json = (value: unknown, status = 200) => ({ status, body: (async function* () { yield Buffer.from(JSON.stringify(value)) })() })

function setup(change: Partial<FoldersDeps> & { answer?: string; write?: boolean } = {}) {
  const files: Record<string, { version: string; text: string }> = { 'a.txt': { version: 'v1', text: 'one\ntwo' }, 'sub/b.csv': { version: 'v1', text: 'x,y' } }
  const asked: string[] = []
  const did: string[] = []
  const computer = (owner: string) => ({ key: `key-${owner}`, owner, name: `${owner} PC`, models: [], known: [], folders: [{ id: 'f1', name: 'Reports', write: change.write ?? true }] })
  const computers = {
    all: (owner: string) => [computer('ann'), computer('bob')].filter(one => one.owner === owner), isLive: () => true,
    ask: async (key: string, what: Extract<Ask, { do: 'folder' }>) => {
      did.push(`${key} ${what.action} ${String(what.args['path'])}`)
      const path = String(what.args['path'])
      if (what.action === 'list') return json({ entries: Object.keys(files).filter(name => path === '' || name.startsWith(`${path}/`)).map(name => ({ path: name, size: 1 })), more: false })
      const file = files[path]
      if (what.action === 'read') return file === undefined ? json({ error: { message: 'There is no such file.' } }, 404) : { status: 200, body: (async function* () { yield Buffer.from(`${JSON.stringify({ version: file.version })}\n${file.text}`) })() }
      if ((file?.version ?? null) !== what.args['version']) return json({ error: { message: 'The file was changed since it was read. Read it again.' } }, 409)
      files[path] = { version: `${file?.version ?? 'v'}+`, text: Buffer.from(String(what.args['content']), 'base64').toString() }
      return json({ version: files[path].version })
    },
  } as unknown as DirectComputers
  const cwd = mkdtempSync(join(tmpdir(), 'agentry-folders-'))
  const tools = new Map<string, (args: unknown) => Promise<unknown>>()
  mountFolders({ tools: { register: (tool: { name: string; execute(args: unknown): Promise<unknown> }) => { tools.set(tool.name, args => tool.execute(args)) } }, get: () => undefined } as never, {
    owner: 'ann', sessionId: 's1', mayWrite: true, unattended: false, computers, workspace: localWorkspace(cwd),
    approve: async (_id, request) => { asked.push(request.prompt); return (change.answer ?? 'allowed-once') as never }, ...change,
  })
  return { files, asked, did, cwd, names: [...tools.keys()], call: (name: string, args: unknown = {}) => tools.get(name)!(args) }
}

describe('folders of a person\'s computer', () => {
  beforeEach(() => { forgetFolderAnswers() })

  it('shows only their own, asks once in a chat, and refuses everything after a no', async () => {
    const t = setup()
    expect(await t.call('folder_list')).toEqual({ folders: [{ folder: 'Reports', computer: 'ann PC', may_change: true }] })
    expect(t.asked).toEqual([])
    expect(await t.call('folder_read', { folder: 'Reports', path: 'a.txt' })).toBe('one\ntwo')
    await t.call('folder_search', { folder: 'reports', query: 'x' }).catch(() => undefined)
    expect(t.asked).toEqual(['Use the folder "Reports" on ann PC in this chat, also to change files'])
    expect(t.did.every(line => line.startsWith('key-ann '))).toBe(true)
    forgetFolderAnswers()
    const no = setup({ answer: 'rejected' })
    await expect(no.call('folder_read', { folder: 'Reports', path: 'a.txt' })).rejects.toThrow('did not let you')
    expect(no.did).toEqual([])
  })

  it('writes only what it has read, and not over a newer file', async () => {
    const t = setup()
    await expect(t.call('folder_write', { folder: 'Reports', path: 'a.txt', content: 'mine' })).rejects.toThrow('changed')
    await t.call('folder_read', { folder: 'Reports', path: 'a.txt' })
    await t.call('folder_write', { folder: 'Reports', path: 'a.txt', content: 'mine' })
    await t.call('folder_write', { folder: 'Reports', path: 'a.txt', content: 'mine 2' })
    t.files['a.txt'] = { version: 'person', text: 'theirs' }
    await expect(t.call('folder_write', { folder: 'Reports', path: 'a.txt', content: 'mine 3' })).rejects.toThrow('changed')
    expect(t.files['a.txt'].text).toBe('theirs')
    await expect(setup({ write: false }).call('folder_write', { folder: 'Reports', path: 'n.txt', content: '' })).rejects.toThrow('reading only')
    expect(setup({ mayWrite: false }).names).toEqual(['folder_list', 'folder_search', 'folder_read', 'folder_copy'])
  })

  it('copies files to the workspace, and saves them back after a yes to the list', async () => {
    const t = setup()
    expect(await t.call('folder_copy', { folder: 'Reports', paths: ['sub', 'a.txt', 'gone.txt'] })).toEqual({ copied: 2, to: 'Reports', left_out: [{ path: 'gone.txt', why: 'There is no such file.' }] })
    expect(readFileSync(join(t.cwd, 'Reports/sub/b.csv'), 'utf8')).toBe('x,y')
    writeFileSync(join(t.cwd, 'Reports/a.txt'), 'made here')
    writeFileSync(join(t.cwd, 'chart.png'), 'png')
    expect(await t.call('folder_save', { folder: 'Reports', files: [{ from: 'Reports/a.txt', to: 'a.txt' }, { from: 'chart.png', to: 'out/chart.png' }] })).toEqual({ saved: 2 })
    expect(t.asked.at(-1)).toBe('Save to "Reports" on ann PC: a.txt (changed), out/chart.png (new)')
    expect(t.files['out/chart.png']?.text).toBe('png')
    for (const to of ['../x', '/tmp/x']) await expect(t.call('folder_copy', { folder: 'Reports', paths: ['a.txt'], to })).rejects.toThrow('inside this chat')
    await expect(t.call('folder_save', { folder: 'Reports', files: [{ from: '/etc/hostname', to: 'h' }] })).rejects.toThrow('could not be read')
  })
})
