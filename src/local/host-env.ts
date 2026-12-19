/**
 * The environment of a process the API starts on the person's machine for a chat on "This computer" (the browser, a
 * terminal, a coding tool). It is built from an allow-list, never from `process.env`: no Agentry key, vault secret, model
 * key or DSH setting reaches it. The desktop shell hands the API the person's real `PATH` and home folder as
 * `AGENTRY_HOST_PATH` and `AGENTRY_HOST_HOME` (the API itself runs with a private home), which is what lets the
 * person's own installed tools and their own sign-in be found.
 */

/** Names copied from the API's environment when present (operating-system essentials, no secrets). */
/** What a Windows program needs to start that the desktop shell copies from the person's session (`AGENTRY_HOST_SYSTEM`, a JSON object). */
export const WINDOWS_SYSTEM = ['SystemDrive', 'SystemRoot', 'windir', 'ComSpec', 'PATHEXT', 'TEMP', 'TMP', 'USERNAME', 'USERDOMAIN', 'USERDOMAIN_ROAMINGPROFILE', 'COMPUTERNAME', 'LOGONSERVER', 'HOMEDRIVE', 'HOMEPATH', 'ALLUSERSPROFILE', 'PUBLIC', 'PSModulePath', 'ProgramFiles', 'ProgramFiles(x86)', 'ProgramW6432', 'ProgramData', 'CommonProgramFiles', 'CommonProgramFiles(x86)', 'CommonProgramW6432', 'OS', 'NUMBER_OF_PROCESSORS', 'PROCESSOR_ARCHITECTURE', 'PROCESSOR_IDENTIFIER', 'PROCESSOR_LEVEL', 'PROCESSOR_REVISION', 'DriverData']
const WINDOWS_KEEP = ['SystemRoot', 'windir', 'ComSpec', 'PATHEXT', 'TEMP', 'TMP', 'ProgramFiles', 'ProgramFiles(x86)', 'ProgramW6432', 'ProgramData', 'NUMBER_OF_PROCESSORS', 'PROCESSOR_ARCHITECTURE']
const POSIX_KEEP = ['LANG', 'LC_ALL', 'TMPDIR', 'SHELL', 'USER', 'LOGNAME']

/**
 * @param platform - the machine's platform.
 * @param source - where the values come from (the API's own environment; tests pass a fake).
 * @param extra - values the caller adds on top (a tool's own variables). Names that look like secrets are refused.
 */
export function hostProcessEnv(platform: NodeJS.Platform, source: Record<string, string | undefined>, extra: Record<string, string> = {}): Record<string, string> {
  const env: Record<string, string> = {}
  const put = (name: string, value: string | undefined): void => { if (typeof value === 'string' && value !== '') env[name] = value }
  const home = source['AGENTRY_HOST_HOME']
  put('PATH', source['AGENTRY_HOST_PATH'] ?? source['PATH'])
  if (platform === 'win32') {
    for (const name of WINDOWS_KEEP) put(name, source[name])
    for (const [name, value] of Object.entries(systemValues(source['AGENTRY_HOST_SYSTEM']))) put(name, value)
    put('USERPROFILE', home)
    put('HOME', home)
    put('APPDATA', source['AGENTRY_HOST_APPDATA'])
    put('LOCALAPPDATA', source['AGENTRY_HOST_LOCALAPPDATA'])
  } else {
    for (const name of POSIX_KEEP) put(name, source[name])
    put('HOME', home)
    put('TERM', source['TERM'] ?? 'xterm-256color')
  }
  for (const [name, value] of Object.entries(extra)) {
    if (SECRET_NAME.test(name)) throw new Error(`refusing to pass ${name} to a process on this computer`)
    env[name] = value
  }
  return env
}

/** Names that carry a credential or an Agentry/DSH setting. */
const SECRET_NAME = /(?:^AGENTRY_|^DSH_|KEY|TOKEN|SECRET|PASSWORD|CREDENTIAL)/iu

/** The names in {@link WINDOWS_SYSTEM} found in the desktop shell's JSON; anything else, or a broken value, is ignored. */
function systemValues(json: string | undefined): Record<string, string> {
  if (json === undefined || json === '') return {}
  try {
    const parsed = JSON.parse(json) as unknown
    if (typeof parsed !== 'object' || parsed === null) return {}
    const out: Record<string, string> = {}
    for (const name of WINDOWS_SYSTEM) {
      const value = (parsed as Record<string, unknown>)[name]
      if (typeof value === 'string') out[name] = value
    }
    return out
  } catch {
    return {}
  }
}
