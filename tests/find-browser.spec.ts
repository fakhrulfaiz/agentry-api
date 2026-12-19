import { describe, expect, it } from 'vitest'
import { findBrowser } from '../src/browser/find-browser.ts'

const has = (...paths: string[]) => (path: string) => paths.includes(path)
const EDGE = 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe'
const CHROME = 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe'

describe('findBrowser', () => {
  it('prefers Edge on win32 and falls back to Chrome', () => {
    expect(findBrowser('win32', {}, has(EDGE, CHROME))).toEqual({ path: EDGE, kind: 'edge' })
    expect(findBrowser('win32', {}, has(CHROME))).toEqual({ path: CHROME, kind: 'chrome' })
    expect(findBrowser('win32', { LOCALAPPDATA: 'C:\\Users\\u\\AppData\\Local' }, has('C:\\Users\\u\\AppData\\Local\\Google\\Chrome\\Application\\chrome.exe'))).toMatchObject({ kind: 'chrome' })
    expect(findBrowser('win32', { 'ProgramFiles(x86)': 'D:\\PF86' }, has('D:\\PF86\\Microsoft\\Edge\\Application\\msedge.exe'))).toMatchObject({ kind: 'edge' })
  })

  it('returns undefined with no browser', () => {
    expect(findBrowser('win32', {}, () => false)).toBeUndefined()
    expect(findBrowser('linux', { PATH: '/usr/bin:/bin' }, () => false)).toBeUndefined()
    expect(findBrowser('darwin', {}, () => false)).toBeUndefined()
  })

  it('finds app bundles on macOS and names on the person\'s PATH on Linux', () => {
    expect(findBrowser('darwin', {}, has('/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge'))).toMatchObject({ kind: 'edge' })
    expect(findBrowser('linux', { PATH: '/opt/bin:/usr/bin' }, has('/usr/bin/chromium'))).toEqual({ path: '/usr/bin/chromium', kind: 'chromium' })
    expect(findBrowser('linux', { PATH: '/usr/bin' }, has('/usr/bin/chromium', '/usr/bin/google-chrome'))).toMatchObject({ kind: 'chrome' })
  })
})
