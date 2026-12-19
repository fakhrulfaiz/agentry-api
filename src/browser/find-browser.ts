/** Which installed browser "This computer" can use. The person's own Edge or Chrome; Playwright's bundled browsers are not assumed. */
import { delimiter, posix, win32 } from 'node:path'

export type FoundBrowser = { path: string; kind: 'edge' | 'chrome' | 'chromium' }

const LINUX_NAMES: Array<[string, FoundBrowser['kind']]> = [
  ['google-chrome', 'chrome'], ['google-chrome-stable', 'chrome'], ['microsoft-edge', 'edge'], ['microsoft-edge-stable', 'edge'], ['chromium', 'chromium'], ['chromium-browser', 'chromium'],
]

/**
 * @param platform - the machine's platform.
 * @param env - `PATH` (the person's), and on Windows `ProgramFiles`, `ProgramFiles(x86)` and `LOCALAPPDATA` when known.
 * @param exists - whether a file exists.
 * @returns the first browser found: Edge, then Chrome on Windows (Edge is always there); Chrome, Edge, Chromium elsewhere.
 */
export function findBrowser(platform: NodeJS.Platform, env: Record<string, string | undefined>, exists: (path: string) => boolean): FoundBrowser | undefined {
  const candidates: Array<[string, FoundBrowser['kind']]> = []
  if (platform === 'win32') {
    const roots = [env['ProgramFiles(x86)'] ?? 'C:\\Program Files (x86)', env['ProgramFiles'] ?? 'C:\\Program Files', env['LOCALAPPDATA']].filter((root): root is string => typeof root === 'string' && root !== '')
    for (const root of roots) candidates.push([win32.join(root, 'Microsoft', 'Edge', 'Application', 'msedge.exe'), 'edge'])
    for (const root of roots) candidates.push([win32.join(root, 'Google', 'Chrome', 'Application', 'chrome.exe'), 'chrome'])
  } else if (platform === 'darwin') {
    candidates.push(
      ['/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', 'chrome'],
      ['/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge', 'edge'],
      ['/Applications/Chromium.app/Contents/MacOS/Chromium', 'chromium'],
    )
  } else {
    const dirs = (env['PATH'] ?? '').split(delimiter).filter(dir => dir !== '')
    for (const [name, kind] of LINUX_NAMES) for (const dir of dirs) candidates.push([posix.join(dir, name), kind])
  }
  const found = candidates.find(([path]) => exists(path))
  return found === undefined ? undefined : { path: found[0], kind: found[1] }
}
