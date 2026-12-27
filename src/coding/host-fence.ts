/**
 * The fence around Claude Code and Codex on "This computer". Both have one of their own, and it is better than one put
 * around the whole program from outside: the program keeps its own state and sign-in, and a command that must go past the
 * fence can be asked about instead of failing.
 *
 * - Claude Code: its Bash sandbox (Linux and macOS): commands write only in the chat's folder and cannot read the private
 *   paths; its file tools are refused them by a rule (every platform), and already ask before a change outside the folder.
 *   It needs bubblewrap and socat on Linux; without them commands run as before, each one asked about ({@link fenceState}).
 * - Codex: a permission profile over its own `:workspace`: the same fence as `--sandbox workspace-write`, with the private
 *   paths closed. Used when its version knows profiles and the person's settings do not name the older mode, which would win.
 */
import { execFile } from 'node:child_process'
import { readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { hostProcessEnv } from '../local/host-env.ts'
import { isUnder, privatePaths, type PrivatePath } from '../local/private-paths.ts'
import type { CodingToolId } from './adapter.ts'
import { tomlString } from './screen.ts'

/** What a run adds to the program's arguments. `codex` replaces `--sandbox workspace-write`. */
export interface HostFence {
  settings?: Record<string, unknown>
  codex?: string[]
}

/** Name of our profile in Codex's settings, for the one run. */
const PROFILE = 'agentry'
/** The first Codex that knows permission profiles. */
const PROFILES_SINCE = [0, 138] as const

/** A path as Claude Code's rules write an absolute one: `//home/u/.ssh`, `//c/Users/u/.ssh`. */
export const rulePath = (path: string, platform: NodeJS.Platform): string =>
  platform === 'win32' ? `//${path.replace(/^([A-Za-z]):/u, (_, drive: string) => drive.toLowerCase()).replaceAll('\\', '/')}` : `/${path}`

export function claudeFence(hidden: readonly PrivatePath[], platform: NodeJS.Platform): HostFence {
  const deny = hidden.flatMap(({ path, directory }) => [`Read(${rulePath(path, platform)})`, ...(directory ? [`Read(${rulePath(path, platform)}/**)`] : [])])
  return { settings: { ...(platform === 'win32' ? {} : { sandbox: { enabled: true } }), ...(deny.length === 0 ? {} : { permissions: { deny } }) } }
}

/** @returns `undefined` when this Codex must keep its older mode. */
export function codexFence(hidden: readonly PrivatePath[], platform: NodeJS.Platform, version: string, settings: readonly string[]): HostFence | undefined {
  const found = /(\d+)\.(\d+)/u.exec(version)
  if (platform === 'win32' || found === null) return undefined
  if (Number(found[1]) === PROFILES_SINCE[0] && Number(found[2]) < PROFILES_SINCE[1]) return undefined
  if (settings.some(text => /^\s*(?:sandbox_mode\s*=|\[sandbox_workspace_write\]|sandbox_workspace_write\b)/mu.test(text))) return undefined
  return { codex: [
    '-c', `default_permissions=${tomlString(PROFILE)}`,
    '-c', `permissions.${PROFILE}.extends=":workspace"`,
    ...(hidden.length === 0 ? [] : ['-c', `permissions.${PROFILE}.filesystem={${hidden.map(({ path }) => `${tomlString(path)}="deny"`).join(',')}}`]),
  ] }
}

const run = (path: string, args: readonly string[], env: Record<string, string>): Promise<{ ok: boolean; out: string }> => new Promise((resolve) => {
  execFile(path, [...args], { env, timeout: 10_000, windowsHide: true }, (error, stdout) => { resolve({ ok: error === null, out: String(stdout) }) })
})

const versions = new Map<string, string>()
async function versionOf(path: string, env: Record<string, string>): Promise<string> {
  const key = `${path} ${String(statSync(path, { throwIfNoEntry: false })?.mtimeMs)}`
  const known = versions.get(key)
  if (known !== undefined) return known
  const { ok, out } = await run(path, ['--version'], env)
  if (ok) versions.set(key, out)
  return ok ? out : ''
}
const read = (path: string): string => { try { return readFileSync(path, 'utf8') } catch { return '' } }

/** The fence for one run of `tool`, from what is on this machine now. */
export async function hostFence(input: { tool: CodingToolId; path: string; workspace: string; platform: NodeJS.Platform; source: Record<string, string | undefined> }): Promise<HostFence | undefined> {
  // A chat whose folder the person chose inside one of them still works there.
  const hidden = privatePaths({ source: input.source }).filter(entry => !isUnder(input.workspace, entry.path, input.platform))
  if (input.tool === 'claude-code') return claudeFence(hidden, input.platform)
  if (input.tool !== 'codex' || input.platform === 'win32') return undefined
  const env = hostProcessEnv(input.platform, input.source)
  return codexFence(hidden, input.platform, await versionOf(input.path, env), [read(join(env['HOME'] ?? '', '.codex', 'config.toml')), read(join(input.workspace, '.codex', 'config.toml'))])
}

/** Whether Claude Code's commands are fenced here: `needs` names what is missing on Linux; `blocked` means that the system does not let bubblewrap start. */
export interface FenceState { on: boolean; needs?: string[]; blocked?: true }

export async function fenceState(deps: { platform: NodeJS.Platform; find(program: string): string | undefined; works(bwrap: string): Promise<boolean> }): Promise<FenceState> {
  if (deps.platform === 'darwin') return { on: true }
  if (deps.platform !== 'linux') return { on: false }
  const bwrap = deps.find('bwrap')
  const needs = [...(bwrap === undefined ? ['bubblewrap'] : []), ...(deps.find('socat') === undefined ? ['socat'] : [])]
  if (needs.length > 0) return { on: false, needs }
  return await deps.works(bwrap!) ? { on: true } : { on: false, blocked: true }
}

/** Whether bubblewrap can make its namespaces (Ubuntu's AppArmor stops it by default). */
export const bwrapWorks = async (path: string): Promise<boolean> => (await run(path, ['--ro-bind', '/', '/', '--unshare-net', '--unshare-pid', 'true'], {})).ok
