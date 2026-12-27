/** Files that go into a chat's folder: never out of it through a link, and never refused because another one is written too. */
import { mkdirSync, mkdtempSync, realpathSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { insideFolder } from '../src/files/inside.ts'
import { localWorkspace } from '../src/mount-convert-file.ts'

const folder = (): string => realpathSync(mkdtempSync(join(tmpdir(), 'agentry-inside-')))

it('takes several files into the same new folder at once', async () => {
  const names = ['New/a.txt', 'New/s/b.txt', 'New/s/t/c.txt', 'New/s/t/u/d.txt', 'New/v/e.txt', 'New/f.txt']
  for (let n = 0; n < 100; n++) {
    const workspace = localWorkspace(folder())
    await Promise.all(names.map(name => workspace.put(name, Buffer.from('x'))))
  }
}, 20_000)

it('does not follow a link out of the folder, also one that leads to nothing yet', async () => {
  const cwd = folder(), other = folder()
  symlinkSync(other, join(cwd, 'out'))
  symlinkSync(join(other, 'not-yet'), join(cwd, 'nothing'))
  mkdirSync(join(cwd, 'real'))
  symlinkSync(join(cwd, 'real'), join(cwd, 'in'))
  for (const path of ['../x', '/etc/hosts', 'out', 'out/a', 'out/new/a', 'nothing', 'nothing/a']) expect(await insideFolder(cwd, path), path).toBeUndefined()
  for (const path of ['a', 'new/deep/a', 'in/a', '..a', 'real']) expect(await insideFolder(cwd, path), path).toBe(join(cwd, path))
})
