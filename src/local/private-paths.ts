/**
 * What no agent, bot or agent's program reads on the person's machine without being let out of the fence first: keys and
 * sign-ins, browser profiles, and Agentry's own data (its key, its database, its chats). One list for every fence:
 * bots' shells and the ACP agents (`private-sandbox.ts`), the file tools (`private-fs.ts`), Claude Code and Codex
 * (`coding/host-fence.ts`). What everyday commands need stays readable, as in Claude Code's own list: npm, git over
 * HTTPS, the GitHub CLI, Docker and Kubernetes.
 */
import { realpathSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { posix, win32 } from 'node:path'

type Source = Record<string, string | undefined>

/** Sign-ins of clouds and agents. An agent's own program may need them to reach its model, so it keeps them (`readable`). */
const SIGN_INS = [
  '.aws', '.azure', '.config/gcloud',
  '.claude/.credentials.json', '.codex/auth.json', '.gemini/oauth_creds.json', '.local/share/opencode/auth.json',
]
const KEYS = ['.ssh', '.gnupg', '.okta', '.vault-token', '.terraformrc', '.terraform.d/credentials.tfrc.json', '.config/op', '.password-store']
const LINUX = [
  '.local/share/keyrings', '.mozilla', '.thunderbird', 'snap/firefox', 'snap/chromium',
  ...['google-chrome', 'google-chrome-beta', 'chromium', 'BraveSoftware', 'microsoft-edge', 'vivaldi', 'opera'].map(name => `.config/${name}`),
  ...['org.mozilla.firefox', 'org.mozilla.Thunderbird', 'com.google.Chrome', 'org.chromium.Chromium', 'com.brave.Browser', 'com.microsoft.Edge'].map(name => `.var/app/${name}`),
]
const MAC = [
  'Library/Keychains', 'Library/Cookies', 'Library/Safari', 'Library/Mail', 'Library/Messages',
  ...['Google/Chrome', 'Chromium', 'BraveSoftware', 'Microsoft Edge', 'Firefox', 'Vivaldi', 'com.operasoftware.Opera'].map(name => `Library/Application Support/${name}`),
]
const WINDOWS = [
  ...['Google/Chrome/User Data', 'Chromium/User Data', 'BraveSoftware/Brave-Browser/User Data', 'Microsoft/Edge/User Data', 'Vivaldi/User Data', 'Microsoft/Credentials', 'Microsoft/Vault'].map(name => `AppData/Local/${name}`),
  ...['Mozilla/Firefox', 'Thunderbird', 'Opera Software', 'Microsoft/Credentials', 'Microsoft/Protect', 'Microsoft/Vault'].map(name => `AppData/Roaming/${name}`),
]
/** In the desktop app's folder: keys, database, sign-ins of its windows and of the bots' browsers. Not the chats' folders, uploads or skills. */
const APP = ['data', 'secrets', 'web-data', 'link', 'hosted-sandboxes', 'browser', 'logs', 'Local State', 'Cookies', 'Network', 'Local Storage', 'Session Storage', 'IndexedDB', 'Partitions']
/** In DSH's home: its credentials, every chat's log and the search index with their texts. */
const DSH = ['.credentials.yaml', 'sessions', 'storages', 'storages-before-0.4', 'cache/session-search', 'agentry', 'agent-dock-agents.json', 'agentry-composio-relay']

/** The whole list for a machine, whether or not it exists there. `AGENTRY_PRIVATE_PATHS` (separated like PATH) adds to it. */
export function privateCandidates(source: Source = process.env, platform: NodeJS.Platform = process.platform): { paths: string[]; signIns: string[] } {
  const api = platform === 'win32' ? win32 : posix
  const text = (name: string): string | undefined => source[name]?.trim() || undefined
  const home = text('AGENTRY_HOST_HOME') ?? homedir()
  const under = (root: string | undefined, names: readonly string[]): string[] => root === undefined || !api.isAbsolute(root) ? [] : names.map(name => api.join(root, name))
  const database = text('AGENTRY_DATABASE_FILE')
  const dshHome = text('DSH_HOME') ?? api.join(homedir(), '.dsh')
  const file = database === undefined ? undefined : api.isAbsolute(database) ? database : api.join(dshHome, database)
  const signIns = under(home, SIGN_INS)
  return {
    signIns,
    paths: [...new Set([
      ...under(home, KEYS), ...signIns,
      ...under(home, platform === 'win32' ? WINDOWS : platform === 'darwin' ? MAC : LINUX),
      ...under(text('AGENTRY_APP_DATA_DIR'), APP),
      // The person may have a DeepSeek Harness of their own beside Agentry's.
      ...under(dshHome, DSH), ...under(api.join(home, '.dsh'), DSH),
      // DSH reads its own names from this file, so the server's keys may be in it.
      ...under(text('DSH_ROOT'), ['.env']),
      ...(file === undefined ? [] : [file, `${file}-wal`, `${file}-shm`, ...under(api.dirname(file), ['local-key', 'secrets-key', 'session-secret'])]),
      ...(text('AGENTRY_PRIVATE_PATHS')?.split(platform === 'win32' ? ';' : ':').map(path => path.trim()).filter(path => api.isAbsolute(path)) ?? []),
    ])],
  }
}

export interface PrivatePath { path: string; directory: boolean }

/** Whether `path` is `root` or below it, as the platform compares names. */
export function isUnder(path: string, root: string, platform: NodeJS.Platform = process.platform): boolean {
  const api = platform === 'win32' ? win32 : posix
  const fold = (value: string): string => platform === 'win32' || platform === 'darwin' ? value.toLowerCase() : value
  const rel = api.relative(fold(root), fold(path))
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${api.sep}`) && !api.isAbsolute(rel))
}

/**
 * The list as it is on this machine now: only what exists, links followed, nothing twice.
 * @param options.readable - folders the program keeps (its own state): what is at or inside one is left out.
 * @param options.signIns - false leaves out {@link SIGN_INS}.
 */
export function privatePaths(options: { readable?: readonly string[]; signIns?: boolean; source?: Source } = {}): PrivatePath[] {
  const { paths, signIns } = privateCandidates(options.source)
  const found = new Map<string, PrivatePath>()
  for (const candidate of paths) {
    if (options.signIns === false && signIns.includes(candidate)) continue
    try {
      const path = realpathSync.native(candidate)
      if (options.readable?.some(root => isUnder(path, root)) === true) continue
      found.set(path, { path, directory: statSync(path).isDirectory() })
    } catch { /* not on this machine */ }
  }
  return [...found.values()].filter(entry => ![...found.values()].some(other => other.path !== entry.path && other.directory && isUnder(entry.path, other.path)))
}
