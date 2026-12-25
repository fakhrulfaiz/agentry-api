import { describe, expect, it } from 'vitest'
import { checkFolder, type FolderCheckInput } from '../src/local/folders.ts'

const win = (path: string, extra: Partial<FolderCheckInput> = {}) => checkFolder({
  path, platform: 'win32', dataDir: 'C:\\Users\\u\\AppData\\Roaming\\Agentry', home: 'C:\\Users\\u', exists: () => true, writable: () => true, ...extra,
})
const posix = (path: string, extra: Partial<FolderCheckInput> = {}) => checkFolder({
  path, platform: 'linux', dataDir: '/home/u/.config/Agentry', home: '/home/u', exists: () => true, writable: () => true, ...extra,
})

describe('checkFolder', () => {
  it('refuses a drive root, the home folder, system folders and the data folder family on Windows', () => {
    expect(win('C:\\')).toEqual({ ok: false, reason: 'root' })
    expect(win('D:\\')).toEqual({ ok: false, reason: 'root' })
    expect(win('D:')).toMatchObject({ ok: false })
    expect(win('C:\\Users\\u')).toEqual({ ok: false, reason: 'home' })
    expect(win('C:\\Windows')).toEqual({ ok: false, reason: 'system' })
    expect(win('C:\\Windows\\System32')).toEqual({ ok: false, reason: 'system' })
    expect(win('C:\\Program Files')).toEqual({ ok: false, reason: 'system' })
    expect(win('C:\\Program Files (x86)\\App')).toEqual({ ok: false, reason: 'system' })
    expect(win('C:\\Users\\u\\AppData\\Roaming\\Agentry')).toEqual({ ok: false, reason: 'data' })
    expect(win('C:\\Users\\u\\AppData\\Roaming\\Agentry\\data')).toEqual({ ok: false, reason: 'data' })
    expect(win('C:\\Users\\u\\AppData\\Roaming')).toEqual({ ok: false, reason: 'data' })
    expect(win('\\\\srv\\share')).toEqual({ ok: false, reason: 'root' })
  })

  it('refuses a drive root, the home folder, system folders and the data folder family on Linux and macOS', () => {
    expect(posix('/')).toEqual({ ok: false, reason: 'root' })
    expect(posix('/home/u')).toEqual({ ok: false, reason: 'home' })
    expect(posix('/home')).toEqual({ ok: false, reason: 'home' })
    for (const system of ['/usr', '/usr/local', '/etc', '/bin', '/sbin', '/System', '/Library/Foo']) expect(posix(system)).toEqual({ ok: false, reason: 'system' })
    expect(posix('/home/u/.config/Agentry')).toEqual({ ok: false, reason: 'data' })
    expect(posix('/home/u/.config/Agentry/data')).toEqual({ ok: false, reason: 'data' })
    expect(posix('/home/u/.config')).toEqual({ ok: false, reason: 'data' })
  })

  it('accepts ordinary folders', () => {
    expect(win('D:\\code\\app')).toEqual({ ok: true, path: 'D:\\code\\app' })
    expect(win('C:\\Users\\u\\Documents\\proj')).toEqual({ ok: true, path: 'C:\\Users\\u\\Documents\\proj' })
    expect(posix('/home/u/proj')).toEqual({ ok: true, path: '/home/u/proj' })
    expect(posix('/srv/work')).toEqual({ ok: true, path: '/srv/work' })
  })

  it('treats win32 case and trailing-separator forms as the same folder', () => {
    expect(win('c:\\')).toEqual({ ok: false, reason: 'root' })
    expect(win('c:\\users\\U\\')).toEqual({ ok: false, reason: 'home' })
    expect(win('C:/Users/u/')).toEqual({ ok: false, reason: 'home' })
    expect(win('c:\\WINDOWS\\')).toEqual({ ok: false, reason: 'system' })
    expect(win('C:\\users\\u\\appdata\\roaming\\agentry\\')).toEqual({ ok: false, reason: 'data' })
    expect(win('d:\\Code\\App\\')).toEqual({ ok: true, path: 'd:\\Code\\App' })
    // POSIX stays case sensitive.
    expect(posix('/HOME/u')).toEqual({ ok: true, path: '/HOME/u' })
  })

  it('refuses relative, device and dot-dot forms and a missing or read-only folder', () => {
    expect(posix('proj')).toEqual({ ok: false, reason: 'relative' })
    expect(win('proj')).toEqual({ ok: false, reason: 'relative' })
    expect(win('\\\\?\\C:\\proj')).toEqual({ ok: false, reason: 'relative' })
    // `..` is resolved before the rules apply.
    expect(posix('/home/u/proj/../../..')).toEqual({ ok: false, reason: 'root' })
    expect(posix('/home/u/proj', { exists: () => false })).toEqual({ ok: false, reason: 'missing' })
    expect(posix('/home/u/proj', { writable: () => false })).toEqual({ ok: false, reason: 'readonly' })
  })

  it('judges the real folder behind a link too', () => {
    const real = (path: string) => (path === '/home/u/proj/link' ? '/etc' : path)
    expect(posix('/home/u/proj/link', { realpath: real })).toEqual({ ok: false, reason: 'system' })
    const intoData = (path: string) => (path === '/home/u/link' ? '/home/u/.config/Agentry/data' : path)
    expect(posix('/home/u/link', { realpath: intoData })).toEqual({ ok: false, reason: 'data' })
  })
})
