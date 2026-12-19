import { describe, expect, it } from 'vitest'
import { hostProcessEnv } from '../src/local/host-env.ts'

describe('the environment of a process on This computer', () => {
  it('is built from an allow-list: no Agentry, DSH, model or vault value gets in', () => {
    const env = hostProcessEnv('linux', { AGENTRY_HOST_PATH: '/real/bin', AGENTRY_HOST_HOME: '/home/u', SHELL: '/bin/zsh', AGENTRY_SECRETS_KEY: 's', DEEPSEEK_API_KEY: 'k', DSH_HOME: '/d', VAULT_X: 'v', LANG: 'C.UTF-8' })
    expect(env).toEqual({ PATH: '/real/bin', HOME: '/home/u', SHELL: '/bin/zsh', LANG: 'C.UTF-8', TERM: 'xterm-256color' })
  })

  it('refuses a secret-looking name from the caller', () => {
    for (const name of ['AGENTRY_X', 'DSH_X', 'OPENAI_API_KEY', 'GH_TOKEN', 'DB_PASSWORD']) expect(() => hostProcessEnv('linux', {}, { [name]: 'v' })).toThrow(/refusing/u)
    expect(hostProcessEnv('linux', {}, { ELECTRON_RUN_AS_NODE: '1' })['ELECTRON_RUN_AS_NODE']).toBe('1')
  })

  it('on Windows takes the session values the desktop copies, and only the known names', () => {
    const system = JSON.stringify({ SystemDrive: 'C:', ProgramFiles: 'C:\\Program Files', 'ProgramFiles(x86)': 'C:\\Program Files (x86)', PSModulePath: 'C:\\ps', DEEPSEEK_API_KEY: 'leak', AGENTRY_SECRETS_KEY: 'leak' })
    const env = hostProcessEnv('win32', { AGENTRY_HOST_PATH: 'C:\\Windows\\System32', AGENTRY_HOST_HOME: 'C:\\Users\\U', AGENTRY_HOST_APPDATA: 'C:\\R', AGENTRY_HOST_LOCALAPPDATA: 'C:\\L', AGENTRY_HOST_SYSTEM: system, SystemRoot: 'C:\\Windows' })
    expect(env).toEqual({ PATH: 'C:\\Windows\\System32', SystemRoot: 'C:\\Windows', USERPROFILE: 'C:\\Users\\U', HOME: 'C:\\Users\\U', APPDATA: 'C:\\R', LOCALAPPDATA: 'C:\\L', SystemDrive: 'C:', ProgramFiles: 'C:\\Program Files', 'ProgramFiles(x86)': 'C:\\Program Files (x86)', PSModulePath: 'C:\\ps' })
    expect(hostProcessEnv('win32', { AGENTRY_HOST_SYSTEM: '{broken' })).toEqual({})
  })
})
